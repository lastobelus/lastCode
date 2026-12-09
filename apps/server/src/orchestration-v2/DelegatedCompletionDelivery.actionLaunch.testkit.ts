import * as ActionResume from "../actionResume/ActionResume.ts";
import { assert } from "@effect/vitest";
import { CommandId, EventId, MessageId, RunAttemptId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import { type ActionSource } from "./DelegatedCompletionDelivery.actionSource.testkit.ts";
import { type ActionTerminal } from "./DelegatedCompletionDelivery.actionTerminal.testkit.ts";
import { modelSelection } from "./DelegatedCompletionDelivery.layers.testkit.ts";
import { hasActionOwner } from "./DelegatedCompletionDelivery.actionScenarios.testkit.ts";
import { cancelActionTask } from "./DelegatedCompletionDelivery.actionCancellation.testkit.ts";
import {
  archiveActionThread,
  discardInterruptedAction,
} from "./DelegatedCompletionDelivery.actionEndings.testkit.ts";
import { runActionContinuation } from "./DelegatedCompletionDelivery.actionContinuation.testkit.ts";

export type ActionService = ActionResume.ActionResume["Service"];
export type ActionState = Effect.Success<ReturnType<ActionService["runProjectActionAndResume"]>>;

export const exerciseAction = (fixture: ActionSource, terminal: ActionTerminal) =>
  Effect.gen(function* () {
    const { scenario, childThreadId, source, taskId } = fixture;
    const actions = yield* ActionResume.ActionResume;
    if (scenario.ending === "independent")
      return yield* launchIndependentAction(fixture, terminal, actions);
    assert.equal(
      (yield* Effect.result(
        actions.runProjectActionAndResume(
          { threadId: childThreadId, providerInstanceId: modelSelection.instanceId },
          "check",
        ),
      ))._tag,
      "Failure",
    );
    assert.equal(
      (yield* Effect.result(
        actions.runProjectActionAndResume(
          {
            threadId: childThreadId,
            providerInstanceId: modelSelection.instanceId,
            source: { runId: source.id, attemptId: RunAttemptId.make("stale-attempt") },
          },
          "check",
        ),
      ))._tag,
      "Failure",
    );
    assert.equal(terminal.actionRunId, "");

    const launch = actions.runProjectActionAndResume(
      {
        threadId: childThreadId,
        providerInstanceId: modelSelection.instanceId,
        source: { runId: source.id, attemptId: source.activeAttemptId! },
      },
      "check",
    );
    if (scenario.ending === "reservation-failure")
      return yield* assertReservationFailure(fixture, terminal, launch);
    if (!hasActionOwner(scenario)) {
      yield* launch.pipe(Effect.flip);
      assert.equal(terminal.actionRunId, "");
      return;
    }
    const action = yield* launch;
    assert.equal(action.owner?.taskId, taskId);
    if (scenario.ending === "stop-before-write")
      return yield* stopBeforeWriting(fixture, terminal, actions, action);
    yield* finishActionSource(fixture, terminal);
    switch (scenario.ending) {
      case "task-cancel":
        return yield* cancelActionTask(fixture, terminal, actions, action);
      case "archive":
        return yield* archiveActionThread(fixture, terminal, actions, action);
      case "discard":
        return yield* discardInterruptedAction(fixture, terminal, actions, action);
      case "shutdown":
        return;
      default:
        return yield* runActionContinuation(fixture, terminal, actions, action);
    }
  });

const launchIndependentAction = (
  fixture: ActionSource,
  terminal: ActionTerminal,
  actions: ActionService,
) =>
  Effect.gen(function* () {
    const { childThreadId, source } = fixture;
    const { written } = terminal;
    const independent = yield* actions.runProjectActionAndResume(
      {
        threadId: childThreadId,
        providerInstanceId: modelSelection.instanceId,
        source: { runId: source.id, attemptId: source.activeAttemptId! },
      },
      "check",
    );
    assert.isUndefined(independent.owner);
    yield* Deferred.await(written);
  });

const assertReservationFailure = (
  fixture: ActionSource,
  terminal: ActionTerminal,
  launch: ReturnType<ActionService["runProjectActionAndResume"]>,
) =>
  Effect.gen(function* () {
    const { store, childThreadId, orchestrator, source } = fixture;
    yield* launch.pipe(Effect.flip);
    assert.equal((yield* store.get(childThreadId, terminal.reservationRunId))._tag, "None");
    assert.equal(terminal.actionRunId, "");
    assert.deepEqual(
      (yield* orchestrator.getThreadProjection(childThreadId)).runs.find(
        (run) => run.id === source.id,
      )?.actionObligations ?? [],
      [],
    );
  });

const stopBeforeWriting = (
  fixture: ActionSource,
  terminal: ActionTerminal,
  actions: ActionService,
  action: ActionState,
) =>
  Effect.gen(function* () {
    const { orchestrator, round, childThreadId, source } = fixture;
    const { emitTerminal, terminalClosed } = terminal;
    yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make(`action-stop-${round}`),
      threadId: childThreadId,
    });
    yield* emitTerminal({
      type: "output",
      threadId: childThreadId,
      terminalId: action.terminalId,
      data: "\x1b[?2004h",
    });
    yield* Deferred.await(terminalClosed);
    assert.isFalse(terminal.commandWritten);
    yield* actions.retryPendingFollowUps;
    assert.equal(
      (yield* orchestrator.getThreadProjection(childThreadId)).runs.find(
        (run) => run.id === source.id,
      )?.actionObligations?.[0]?.state,
      "disposed",
    );
  });

const finishActionSource = (fixture: ActionSource, terminal: ActionTerminal) =>
  Effect.gen(function* () {
    const { scenario, round, sink, childThreadId, source, now, orchestrator } = fixture;
    const { written } = terminal;
    yield* Deferred.await(written);
    yield* sink.write({
      events: [
        ...(scenario.ending === "task-cancel" ||
        scenario.ending === "discard" ||
        scenario.ending === "stop-before" ||
        scenario.ending === "shutdown" ||
        scenario.ending === "archive"
          ? [
              {
                id: EventId.make(`action-wait-message-${round}`),
                type: "message.updated" as const,
                threadId: childThreadId,
                runId: source.id,
                occurredAt: now,
                payload: {
                  id: MessageId.make(`action-wait-message-${round}`),
                  threadId: childThreadId,
                  runId: source.id,
                  nodeId: null,
                  role: "assistant" as const,
                  text: "Waiting for the Action",
                  attachments: [],
                  streaming: false,
                  createdBy: "agent" as const,
                  creationSource: "server" as const,
                  createdAt: now,
                  updatedAt: now,
                },
              },
            ]
          : []),
        {
          id: EventId.make(`action-intermediate-end-${round}`),
          type: "run.updated",
          threadId: childThreadId,
          runId: source.id,
          occurredAt: now,
          payload: {
            ...(yield* orchestrator.getThreadProjection(childThreadId)).runs.find(
              (run) => run.id === source.id,
            )!,
            status: scenario.ending === "provider-loss" ? "cancelled" : "completed",
            completedAt: now,
          },
        },
      ],
    });
    yield* orchestrator.recoverDelegatedTasks;
    yield* assertActionSourceStillWaiting(fixture);
  });

const assertActionSourceStillWaiting = (fixture: ActionSource) =>
  Effect.gen(function* () {
    const { remote, orchestrator, round, childThreadId, selector, taskId, parentThreadId } =
      fixture;
    if (remote) {
      yield* orchestrator.dispatch({
        type: "remote_delegation.settle",
        commandId: CommandId.make(`remote-wait-${round}`),
        threadId: childThreadId,
        delegation: selector,
        linkSessionId: "test-peer",
      });
      assert.equal(
        (yield* orchestrator.getThreadProjection(childThreadId)).thread.remoteDelegations?.[0]
          ?.stage,
        "active",
      );
    } else {
      assert.isTrue(yield* orchestrator.delegatedTaskResultPending(childThreadId, taskId));
      assert.isNull(
        (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
          (task) => task.id === taskId,
        )!.result,
      );
    }
  });
