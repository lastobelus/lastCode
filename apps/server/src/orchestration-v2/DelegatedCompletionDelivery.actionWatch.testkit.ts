import { assert } from "@effect/vitest";
import { CommandId, EventId, MessageId, type OrchestrationV2Run, RunId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Orchestrator from "./Orchestrator.ts";
import {
  type ActionSource,
  type ActionEventWriteError,
  type ActionProjectionError,
  type ActionRecoveryError,
} from "./DelegatedCompletionDelivery.actionSource.testkit.ts";
import { type ActionTerminal } from "./DelegatedCompletionDelivery.actionTerminal.testkit.ts";
import { type ActionService } from "./DelegatedCompletionDelivery.actionLaunch.testkit.ts";
import { modelSelection } from "./DelegatedCompletionDelivery.layers.testkit.ts";

export const runActionWatchContinuation = (
  fixture: ActionSource,
  terminal: ActionTerminal,
  actions: ActionService,
  continuation: OrchestrationV2Run,
) =>
  Effect.gen(function* () {
    const { orchestrator, sink, now, childThreadId, parentThreadId, taskId } = fixture;
    const startRun = (run: OrchestrationV2Run, suffix: string) =>
      Effect.gen(function* () {
        const attempt = (yield* orchestrator.getThreadProjection(childThreadId)).attempts.find(
          (row) => row.id === run.activeAttemptId,
        )!;
        yield* sink.write({
          events: [
            {
              id: EventId.make(`combined-live-${suffix}`),
              type: "run.updated",
              threadId: childThreadId,
              runId: run.id,
              occurredAt: now,
              payload: { ...run, status: "running", startedAt: now },
            },
            {
              id: EventId.make(`combined-attempt-${suffix}`),
              type: "run-attempt.updated",
              threadId: childThreadId,
              runId: run.id,
              occurredAt: now,
              payload: { ...attempt, status: "running", startedAt: now },
            },
          ],
        });
      });
    const finishRun = (runId: RunId, suffix: string) =>
      Effect.gen(function* () {
        const run = (yield* orchestrator.getThreadProjection(childThreadId)).runs.find(
          (row) => row.id === runId,
        )!;
        yield* sink.write({
          events: [
            {
              id: EventId.make(`combined-finish-${suffix}`),
              type: "run.updated",
              threadId: childThreadId,
              runId,
              occurredAt: now,
              payload: { ...run, status: "completed", completedAt: now },
            },
          ],
        });
      });
    yield* startRun(continuation, "first-action");
    const key = { host: "github.com", repository: "example/project", number: 1 };
    const { watch, wake } = yield* deliverActionWatch(fixture, continuation, key, finishRun);

    const secondContinuation = yield* runWatchAction(
      fixture,
      terminal,
      actions,
      wake,
      startRun,
      finishRun,
    );

    yield* startRun(secondContinuation, "second-action");
    const secondSource = {
      runId: secondContinuation.id,
      attemptId: secondContinuation.activeAttemptId!,
    };
    yield* orchestrator
      .dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make("combined-rearm"),
        threadId: childThreadId,
        ...key,
        watching: true,
        quietTimeoutMinutes: 1,
      })
      .pipe(Effect.provideService(Orchestrator.PullRequestWatchSourceAuthorization, secondSource));
    assert.equal(
      (yield* orchestrator.getThreadProjection(childThreadId)).thread.pullRequests![0]!.watch
        ?.generation,
      watch.generation,
    );
    yield* orchestrator
      .dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make("combined-unwatch"),
        threadId: childThreadId,
        ...key,
        watching: false,
      })
      .pipe(Effect.provideService(Orchestrator.PullRequestWatchSourceAuthorization, secondSource));
    const stopping = yield* orchestrator.getThreadProjection(childThreadId);
    assert.equal(stopping.runs.find((row) => row.id === secondContinuation.id)?.status, "running");
    assert.equal(
      stopping.runs.find((row) => row.id === continuation.id)?.pullRequestWatchObligations?.[0]
        ?.state,
      "disposed",
    );
    yield* finishRun(secondContinuation.id, "second-action");
    yield* orchestrator.recoverDelegatedTasks;
    const final = yield* orchestrator.getThreadProjection(parentThreadId);
    assert.equal(final.subagents.find((row) => row.id === taskId)?.status, "completed");
    assert.lengthOf(
      final.subagents.filter((row) => row.childThreadId === childThreadId),
      1,
    );
    assert.lengthOf(
      final.contextTransfers.filter(
        (row) => row.type === "subagent_result" && row.sourcePoint.runId === secondContinuation.id,
      ),
      1,
    );
  });

const deliverActionWatch = (
  fixture: ActionSource,
  continuation: OrchestrationV2Run,
  key: { host: string; repository: string; number: number },
  finishRun: FinishWatchRun,
) =>
  Effect.gen(function* () {
    const { orchestrator, childThreadId, parentThreadId, taskId } = fixture;
    yield* orchestrator
      .dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make("combined-register"),
        threadId: childThreadId,
        ...key,
        watching: true,
        quietTimeoutMinutes: null,
        link: { url: "https://github.com/example/project/pull/1", source: "agent" },
      })
      .pipe(
        Effect.provideService(Orchestrator.PullRequestWatchSourceAuthorization, {
          runId: continuation.id,
          attemptId: continuation.activeAttemptId!,
        }),
      );
    const watch = (yield* orchestrator.getThreadProjection(childThreadId)).thread.pullRequests![0]!
      .watch!;
    yield* finishRun(continuation.id, "first-action");
    yield* orchestrator.recoverDelegatedTasks;
    assert.isNull(
      (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
        (row) => row.id === taskId,
      )?.result,
    );
    const eventId = MessageId.make("combined-watch-update");
    yield* orchestrator.dispatch({
      type: "thread.pull-request-watch.sync",
      commandId: CommandId.make("combined-update"),
      threadId: childThreadId,
      ...key,
      generation: watch.generation,
      startedAt: watch.startedAt,
      watch: { ...watch, headSha: "new-head" },
      wake: {
        messageId: eventId,
        text: "Checks changed; run the authorized check.",
        notification: {
          source: { kind: "monitor" },
          outcome: "updated",
          summary: "Checks changed",
        },
      },
    });
    yield* orchestrator
      .dispatch({
        type: "thread.pull-request-watch.deliver",
        commandId: CommandId.make("combined-deliver"),
        threadId: childThreadId,
        generation: watch.generation!,
        messageId: eventId,
      })
      .pipe(
        Effect.provideService(
          Orchestrator.PullRequestWatchDeliveryAuthorization,
          watch.generation!,
        ),
      );
    const wake = (yield* orchestrator.getThreadProjection(childThreadId)).runs.find(
      (row) => row.userMessageId === eventId,
    )!;
    assert.equal(
      (yield* Effect.result(
        orchestrator.dispatch({
          type: "thread.pull-request-watch.sync",
          commandId: CommandId.make("combined-stale-host-response"),
          threadId: childThreadId,
          ...key,
          generation: watch.generation,
          expectedWatch: watch,
          startedAt: watch.startedAt,
          watch: { ...watch, headSha: "new-head" },
          wake: {
            messageId: MessageId.make("duplicate-host-event"),
            text: "Duplicate of the same host response",
            notification: {
              source: { kind: "monitor" },
              outcome: "updated",
              summary: "Duplicate",
            },
          },
        }),
      ))._tag,
      "Failure",
    );
    return { watch, wake };
  });

const runWatchAction = (
  fixture: ActionSource,
  terminal: ActionTerminal,
  actions: ActionService,
  wake: OrchestrationV2Run,
  startRun: StartWatchRun,
  finishRun: FinishWatchRun,
) =>
  Effect.gen(function* () {
    const { orchestrator, childThreadId, parentThreadId, taskId } = fixture;
    const { emitTerminal } = terminal;
    yield* startRun(wake, "watch");
    const second = yield* actions.runProjectActionAndResume(
      {
        threadId: childThreadId,
        providerInstanceId: modelSelection.instanceId,
        source: { runId: wake.id, attemptId: wake.activeAttemptId! },
      },
      "check",
    );
    assert.equal(second.owner?.taskId, taskId);
    assert.equal(second.owner?.sourceRunId, wake.id);
    yield* finishRun(wake.id, "watch");
    yield* orchestrator.recoverDelegatedTasks;
    assert.isNull(
      (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
        (row) => row.id === taskId,
      )?.result,
    );
    yield* emitTerminal({
      type: "exited",
      threadId: childThreadId,
      terminalId: second.terminalId,
      exitCode: 0,
      exitSignal: null,
    });
    yield* actions.retryPendingFollowUps;
    const secondContinuation = (yield* orchestrator.getThreadProjection(childThreadId)).runs.find(
      (row) => row.userMessageId === MessageId.make(`action-resume:${second.runId}:follow-up`),
    )!;
    assert.equal(secondContinuation.delegatedTaskId, taskId);
    return secondContinuation;
  });

type FinishWatchRun = (
  runId: RunId,
  suffix: string,
) => Effect.Effect<void, ActionEventWriteError | ActionProjectionError | ActionRecoveryError>;
type StartWatchRun = (
  run: OrchestrationV2Run,
  suffix: string,
) => Effect.Effect<void, ActionEventWriteError | ActionProjectionError>;
