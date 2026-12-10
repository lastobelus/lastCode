import { assert } from "@effect/vitest";
import { CommandId, EventId, MessageId, NodeId, type OrchestrationV2Run } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { type ActionSource } from "./DelegatedCompletionDelivery.actionSource.testkit.ts";
import { type ActionTerminal } from "./DelegatedCompletionDelivery.actionTerminal.testkit.ts";
import {
  type ActionService,
  type ActionState,
} from "./DelegatedCompletionDelivery.actionLaunch.testkit.ts";
import {
  assertStoppedBeforeActionResult,
  type ActionProjection,
} from "./DelegatedCompletionDelivery.actionEndings.testkit.ts";
import { runActionWatchContinuation } from "./DelegatedCompletionDelivery.actionWatch.testkit.ts";

export const runActionContinuation = (
  fixture: ActionSource,
  terminal: ActionTerminal,
  actions: ActionService,
  action: ActionState,
) =>
  Effect.gen(function* () {
    const { scenario, round, orchestrator, childThreadId, remote, selector, taskId } = fixture;
    const { emitTerminal } = terminal;
    if (scenario.ending === "stop-before") {
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make(`action-stop-${round}`),
        threadId: childThreadId,
      });
    }
    if (scenario.ending === "stop-after" || scenario.ending === "held") {
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`action-blocker-${round}`),
        threadId: childThreadId,
        messageId: MessageId.make(`action-blocker-${round}`),
        text: "Unrelated work",
        attachments: [],
        createdBy: "system",
        creationSource: "server",
        dispatchMode: { type: "start_immediately" },
      });
    }
    yield* emitTerminal({
      type: "exited",
      threadId: childThreadId,
      terminalId: action.terminalId,
      exitCode: 0,
      exitSignal: null,
    });
    yield* actions.retryPendingFollowUps;
    const continued = yield* orchestrator.getThreadProjection(childThreadId);
    if (scenario.ending === "stop-before")
      return yield* assertStoppedBeforeActionResult(fixture, terminal, actions, action, continued);
    const continuation = continued.runs.find(
      (run) => run.userMessageId === MessageId.make(`action-resume:${action.runId}:follow-up`),
    )!;
    if (remote) {
      assert.deepEqual(continuation.remoteDelegation, selector);
      assert.isUndefined(continuation.delegatedTaskId);
    } else assert.equal(continuation.delegatedTaskId, taskId);
    if (scenario.ending === "watch")
      return yield* runActionWatchContinuation(fixture, terminal, actions, continuation);
    yield* assertActionContinuationLink(fixture, actions, continued, continuation);
    if (scenario.ending === "held") return yield* holdActionContinuation(fixture, continuation);
    if (scenario.ending === "stop-after")
      return yield* stopQueuedActionContinuation(fixture, actions, continuation);
    yield* finishActionContinuation(fixture, continuation);
  });

const assertActionContinuationLink = (
  fixture: ActionSource,
  actions: ActionService,
  continued: ActionProjection,
  continuation: OrchestrationV2Run,
) =>
  Effect.gen(function* () {
    const { source, orchestrator, childThreadId } = fixture;
    assert.equal(
      continued.runs.find((run) => run.id === source.id)?.actionObligations?.[0]?.continuationRunId,
      continuation.id,
    );
    yield* actions.retryPendingFollowUps;
    assert.lengthOf(
      (yield* orchestrator.getThreadProjection(childThreadId)).runs,
      continued.runs.length,
    );
  });

const holdActionContinuation = (fixture: ActionSource, continuation: OrchestrationV2Run) =>
  Effect.gen(function* () {
    const { round, sink, childThreadId, now, taskId, orchestrator } = fixture;
    const afterSequence = yield* sink.latestSequence();
    yield* sink.write({
      events: [
        {
          id: EventId.make(`owned-held-${round}`),
          type: "run.updated",
          threadId: childThreadId,
          runId: continuation.id,
          occurredAt: now,
          payload: { ...continuation, queueHeld: true },
        },
      ],
    });
    const update = yield* sink.stream({ afterSequence, eventType: "subagent.updated" }).pipe(
      Stream.filter(
        (stored) =>
          stored.event.type === "subagent.updated" &&
          stored.event.payload.id === taskId &&
          ["idle", "waiting"].includes(stored.event.payload.status),
      ),
      Stream.take(1),
      Stream.runCollect,
    );
    assert.equal(
      update[0]?.event.type === "subagent.updated" ? update[0].event.payload.status : null,
      "waiting",
    );
    assert.isTrue(yield* orchestrator.delegatedTaskResultPending(childThreadId, taskId));
  });

const stopQueuedActionContinuation = (
  fixture: ActionSource,
  actions: ActionService,
  continuation: OrchestrationV2Run,
) =>
  Effect.gen(function* () {
    const { round, orchestrator, childThreadId } = fixture;
    assert.equal(continuation.status, "queued");
    yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make(`action-stop-${round}`),
      threadId: childThreadId,
    });
    yield* actions.retryPendingFollowUps;
    yield* orchestrator.dispatch({
      type: "queue.resume",
      commandId: CommandId.make(`action-resume-queue-${round}`),
      threadId: childThreadId,
    });
    yield* orchestrator.recoverDelegatedTasks;
    assert.equal(
      (yield* orchestrator.getThreadProjection(childThreadId)).runs.find(
        (run) => run.id === continuation.id,
      )?.status,
      "cancelled",
    );
  });

const finishActionContinuation = (fixture: ActionSource, continuation: OrchestrationV2Run) =>
  Effect.gen(function* () {
    const {
      scenario,
      round,
      first,
      childThreadId,
      now,
      sink,
      orchestrator,
      taskId,
      parentThreadId,
    } = fixture;
    const nested = {
      ...first,
      id: NodeId.make(`nested-after-action-${round}`),
      threadId: childThreadId,
      runId: continuation.id,
      parentNodeId: continuation.rootNodeId!,
      origin: "provider_native" as const,
      childThreadId: null,
      status: "running" as const,
      result: null,
      completedAt: null,
    };
    if (scenario.ending === "nested")
      yield* sink.write({
        events: [
          {
            id: EventId.make(`nested-start-${round}`),
            type: "subagent.updated",
            threadId: childThreadId,
            runId: continuation.id,
            nodeId: nested.id,
            occurredAt: now,
            payload: nested,
          },
        ],
      });
    yield* sink.write({
      events: [
        {
          id: EventId.make(`action-final-end-${round}`),
          type: "run.updated",
          threadId: childThreadId,
          runId: continuation.id,
          occurredAt: now,
          payload: { ...continuation, status: "completed", startedAt: now, completedAt: now },
        },
      ],
    });
    if (scenario.ending === "nested") {
      yield* orchestrator.recoverDelegatedTasks;
      assert.isTrue(yield* orchestrator.delegatedTaskResultPending(childThreadId, taskId));
      assert.isNull(
        (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
          (task) => task.id === taskId,
        )!.result,
      );
      yield* sink.write({
        events: [
          {
            id: EventId.make(`nested-end-${round}`),
            type: "subagent.updated",
            threadId: childThreadId,
            runId: continuation.id,
            nodeId: nested.id,
            occurredAt: now,
            payload: {
              ...nested,
              status: "completed",
              result: "Nested work finished",
              completedAt: now,
            },
          },
        ],
      });
    }
    yield* assertFinalActionResult(fixture, continuation);
  });

const assertFinalActionResult = (fixture: ActionSource, continuation: OrchestrationV2Run) =>
  Effect.gen(function* () {
    const { round, orchestrator, childThreadId, taskId, parentThreadId, remote, selector } =
      fixture;
    if (remote) {
      yield* orchestrator.dispatch({
        type: "remote_delegation.settle",
        commandId: CommandId.make(`remote-final-${round}`),
        threadId: childThreadId,
        delegation: selector,
        linkSessionId: "test-peer",
      });
      const association = (yield* orchestrator.getThreadProjection(childThreadId)).thread
        .remoteDelegations?.[0];
      assert.equal(association?.stage, "settled");
      assert.equal(association?.finalRun?.runId, continuation.id);
      return;
    }
    yield* orchestrator.recoverDelegatedTasks;
    assert.equal(
      (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
        (task) => task.id === taskId,
      )?.status,
      "completed",
    );
    const finalized = yield* orchestrator.getThreadProjection(parentThreadId);
    assert.lengthOf(
      finalized.contextTransfers.filter(
        (transfer) =>
          transfer.type === "subagent_result" && transfer.sourcePoint.runId === continuation.id,
      ),
      1,
    );
    yield* orchestrator.recoverDelegatedTasks;
    const recovered = yield* orchestrator.getThreadProjection(parentThreadId);
    assert.deepEqual(
      recovered.subagents.find((task) => task.id === taskId),
      finalized.subagents.find((task) => task.id === taskId),
    );
    assert.lengthOf(
      recovered.contextTransfers.filter(
        (transfer) =>
          transfer.type === "subagent_result" && transfer.sourcePoint.runId === continuation.id,
      ),
      1,
    );
  });
