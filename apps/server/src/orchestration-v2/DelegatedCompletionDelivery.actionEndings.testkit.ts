import * as ActionResume from "../actionResume/ActionResume.ts";
import { assert } from "@effect/vitest";
import { CommandId, MessageId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Deferred from "effect/Deferred";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { type ActionSource } from "./DelegatedCompletionDelivery.actionSource.testkit.ts";
import { type ActionTerminal } from "./DelegatedCompletionDelivery.actionTerminal.testkit.ts";
import {
  type ActionService,
  type ActionState,
} from "./DelegatedCompletionDelivery.actionLaunch.testkit.ts";

export const archiveActionThread = (
  fixture: ActionSource,
  terminal: ActionTerminal,
  actions: ActionService,
  action: ActionState,
) =>
  Effect.gen(function* () {
    const {
      scenario,
      round,
      orchestrator,
      threads,
      childThreadId,
      store,
      parentThreadId,
      taskId,
      source,
      first,
    } = fixture;
    const { terminalClosed, emitTerminal } = terminal;
    yield* orchestrator.dispatch({
      type: "thread.archive",
      commandId: CommandId.make(`action-archive-${round}`),
      threadId: childThreadId,
      childDisposition: "stop_and_archive",
      expectedChildThreadIds: [],
    });
    yield* threads.executeArchive({
      threadId: childThreadId,
      requestId: CommandId.make(`action-archive-${round}`),
    });
    yield* Deferred.await(terminalClosed);
    const archived = yield* orchestrator.getThreadProjection(childThreadId);
    assert.isNotNull(archived.thread.archivedAt);
    const retained = Option.getOrThrow(yield* store.get(childThreadId, action.runId)).state;
    assert.equal(retained.outcome, "cancelled_by_archive");
    assert.equal(retained.delivery, "disposed");
    yield* orchestrator.recoverDelegatedTasks;
    const parent = yield* orchestrator.getThreadProjection(parentThreadId);
    const task = parent.subagents.find((row) => row.id === taskId)!;
    assert.equal(task.status, "interrupted");
    assert.equal(task.result, "Child task ended with status interrupted.");
    assert.equal(archived.runs.find((run) => run.id === source.id)?.status, "interrupted");
    assert.equal(
      archived.runs.find((run) => run.id === source.id)?.actionObligations?.[0]?.state,
      "disposed",
    );
    if (scenario.owner === "later")
      assert.equal(parent.subagents.find((row) => row.id === first.id)?.status, "completed");
    yield* emitTerminal({
      type: "exited",
      threadId: childThreadId,
      terminalId: action.terminalId,
      exitCode: 0,
      exitSignal: null,
    });
    yield* actions.retryPendingFollowUps;
    yield* orchestrator.recoverDelegatedTasks;
    assert.deepEqual(
      (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
        (row) => row.id === taskId,
      ),
      task,
    );
    assert.isFalse(
      (yield* orchestrator.getThreadProjection(childThreadId)).runs.some(
        (run) => run.userMessageId === MessageId.make(`action-resume:${action.runId}:follow-up`),
      ),
    );
  });

export const discardInterruptedAction = (
  fixture: ActionSource,
  terminal: ActionTerminal,
  actions: ActionService,
  action: ActionState,
) =>
  Effect.gen(function* () {
    const {
      scenario,
      round,
      sink,
      orchestrator,
      childThreadId,
      remote,
      selector,
      parentThreadId,
      taskId,
      first,
      source,
    } = fixture;
    const { dependencies } = terminal;
    const afterSequence = yield* sink.latestSequence();
    yield* Effect.scoped(
      Effect.gen(function* () {
        const recovered = yield* ActionResume.ActionResume;
        yield* sink.stream({ afterSequence, eventType: "thread.metadata-updated" }).pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "thread.metadata-updated" &&
              stored.event.threadId === childThreadId &&
              stored.event.payload.actionResume?.delivery === "available",
          ),
          Stream.take(1),
          Stream.runDrain,
        );
        yield* recovered.discardInterrupted(childThreadId);
        yield* recovered.discardInterrupted(childThreadId).pipe(Effect.flip);
      }).pipe(Effect.provide(Layer.fresh(ActionResume.layer).pipe(Layer.provide(dependencies)))),
    );
    yield* orchestrator.recoverDelegatedTasks;
    if (remote) {
      yield* orchestrator.dispatch({
        type: "remote_delegation.settle",
        commandId: CommandId.make(`discard-settle-${round}`),
        threadId: childThreadId,
        delegation: selector,
        linkSessionId: "test-peer",
      });
      const association = (yield* orchestrator.getThreadProjection(childThreadId)).thread
        .remoteDelegations?.[0];
      assert.equal(association?.stage, "settled");
      assert.equal(association?.finalRun?.status, "interrupted");
    } else {
      const task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
        (row) => row.id === taskId,
      )!;
      assert.equal(task.status, "interrupted");
      assert.equal(task.result, "Child task ended with status interrupted.");
      if (scenario.owner === "later")
        assert.equal(
          (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
            (row) => row.id === first.id,
          )?.status,
          "completed",
        );
    }
    assert.equal(
      (yield* orchestrator.getThreadProjection(childThreadId)).runs.find(
        (row) => row.id === source.id,
      )?.status,
      "interrupted",
    );
    yield* actions.retryPendingFollowUps;
    assert.isFalse(
      (yield* orchestrator.getThreadProjection(childThreadId)).runs.some(
        (row) => row.userMessageId === MessageId.make(`action-resume:${action.runId}:follow-up`),
      ),
    );
  });

export const assertStoppedBeforeActionResult = (
  fixture: ActionSource,
  terminal: ActionTerminal,
  actions: ActionService,
  action: ActionState,
  continued: ActionProjection,
) =>
  Effect.gen(function* () {
    const { scenario, orchestrator, childThreadId, store, parentThreadId, taskId, source, first } =
      fixture;
    assert.isFalse(
      continued.runs.some(
        (run) => run.userMessageId === MessageId.make(`action-resume:${action.runId}:follow-up`),
      ),
    );
    assert.equal(
      continued.runs.find((run) => run.id === source.id)?.actionObligations?.[0]?.state,
      "disposed",
    );
    yield* orchestrator.recoverDelegatedTasks;
    yield* actions.retryPendingFollowUps;
    const retained = yield* store.get(childThreadId, action.runId);
    assert.equal(retained._tag === "Some" ? retained.value.state.delivery : null, "disposed");
    const stoppedTask = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
      (task) => task.id === taskId,
    )!;
    assert.equal(stoppedTask.status, "interrupted");
    assert.equal(stoppedTask.result, "Child task ended with status interrupted.");
    if (scenario.owner === "later")
      assert.equal(
        (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
          (task) => task.id === first.id,
        )?.status,
        "completed",
      );
  });

export const assertActionShutdown = (fixture: ActionSource, terminal: ActionTerminal) =>
  Effect.gen(function* () {
    const {
      scenario,
      round,
      store,
      childThreadId,
      orchestrator,
      remote,
      selector,
      parentThreadId,
      taskId,
      first,
      source,
    } = fixture;
    const { actionRunId } = terminal;
    const retained = Option.getOrThrow(yield* store.get(childThreadId, actionRunId)).state;
    assert.equal(retained.outcome, "cancelled_by_shutdown");
    assert.equal(retained.delivery, "disposed");
    yield* orchestrator.recoverDelegatedTasks;
    if (remote) {
      yield* orchestrator.dispatch({
        type: "remote_delegation.settle",
        commandId: CommandId.make(`shutdown-settle-${round}`),
        threadId: childThreadId,
        delegation: selector,
        linkSessionId: "test-peer",
      });
      assert.equal(
        (yield* orchestrator.getThreadProjection(childThreadId)).thread.remoteDelegations?.[0]
          ?.finalRun?.status,
        "interrupted",
      );
    } else {
      const parent = yield* orchestrator.getThreadProjection(parentThreadId);
      const task = parent.subagents.find((row) => row.id === taskId)!;
      assert.equal(task.status, "interrupted");
      assert.equal(task.result, "Child task ended with status interrupted.");
      if (scenario.owner === "later")
        assert.equal(parent.subagents.find((row) => row.id === first.id)?.status, "completed");
    }
    const ended = yield* orchestrator.getThreadProjection(childThreadId);
    const sourceRun = ended.runs.find((run) => run.id === source.id)!;
    assert.equal(sourceRun.status, "interrupted");
    assert.equal(sourceRun.actionObligations?.[0]?.state, "disposed");
    assert.isFalse(
      ended.runs.some(
        (run) => run.userMessageId === MessageId.make(`action-resume:${actionRunId}:follow-up`),
      ),
    );
  });

export type ActionProjection = Effect.Success<
  ReturnType<ActionSource["orchestrator"]["getThreadProjection"]>
>;
