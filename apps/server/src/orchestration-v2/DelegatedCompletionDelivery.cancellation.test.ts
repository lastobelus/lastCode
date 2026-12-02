import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderRuntimeRecovery from "./ProviderRuntimeRecoveryService.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { PROVIDER_STOP_REASON_SIGNAL } from "@t3tools/provider-core/server/subagentProjection";
import {
  seedParentWithTerminalTask,
  seedRestartCancelledChild,
  runEvent,
  reconcileCommandId,
} from "./DelegatedCompletionDelivery.fixtures.testkit.ts";
import { modelSelection, layerTest } from "./DelegatedCompletionDelivery.layers.testkit.ts";

const stopWaitingWorktreeRetryOnce = () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
    const parentThreadId = ThreadId.make("thread:cancel-retry-parent");
    const projectId = ProjectId.make("project:cancel-retry");
    const parentRunId = RunId.make("run:cancel-retry-parent");
    const rootNodeId = NodeId.make("node:cancel-retry-parent-root");
    const now = yield* DateTime.now;
    yield* seedParentWithTerminalTask({
      threadId: parentThreadId,
      projectId,
      runId: parentRunId,
      rootNodeId,
      taskId: NodeId.make("node:cancel-retry-settled-task"),
      deliveryState: "delivered",
      now,
    });
    const child = yield* seedRestartCancelledChild({
      parentThreadId,
      projectId,
      parentRunId,
      rootNodeId,
      name: "cancel-retry-child",
      completionWake: "always",
      continuationPending: false,
      runStatus: "interrupted",
      now,
    });
    const cancel = orchestrator.cancelDelegatedTask({
      parentThreadId,
      taskId: child.taskId,
      command: {
        type: "thread.stop",
        commandId: CommandId.make("command:cancel-retry-child"),
        threadId: child.childThreadId,
        stopDelegatedTasks: false,
      },
      stopDescendants: () => Effect.void,
    });
    const waitingRetry = yield* tracker.trackWorkspaceRetry(child.childThreadId);
    yield* cancel;
    assert.isTrue(yield* waitingRetry.isStopped);

    const laterRetry = yield* tracker.trackWorkspaceRetry(child.childThreadId);
    yield* cancel;
    assert.isFalse(yield* laterRetry.isStopped);
  });

const preserveCompletedChildResultOnCancel = () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:cancel-finished-parent");
    const projectId = ProjectId.make("project:cancel-finished-parent");
    const runId = RunId.make("run:cancel-finished-parent");
    const rootNodeId = NodeId.make("node:cancel-finished-parent-root");
    yield* seedParentWithTerminalTask({
      threadId,
      projectId,
      runId,
      rootNodeId,
      taskId: NodeId.make("node:cancel-finished-parent-settled"),
      deliveryState: "delivered",
      now,
    });
    // The child run finished, but its parent row has not been finalized yet.
    const child = yield* seedRestartCancelledChild({
      parentThreadId: threadId,
      projectId,
      parentRunId: runId,
      rootNodeId,
      name: "cancel-finished-child",
      completionWake: "always",
      continuationPending: false,
      runStatus: "completed",
      now,
    });
    const stopReason = "sessionStart hook (user): Plugin guard blocked this session.";
    yield* recordCompletedProviderStop(child, { rootNodeId, now, stopReason });
    yield* orchestrator.cancelDelegatedTask({
      parentThreadId: threadId,
      taskId: child.taskId,
      command: {
        type: "thread.stop",
        commandId: CommandId.make("cancel-finished-child"),
        threadId: child.childThreadId,
        stopDelegatedTasks: false,
      },
      stopDescendants: () => Effect.void,
    });
    const task = (yield* orchestrator.getThreadProjection(threadId)).subagents.find(
      (row) => row.id === child.taskId,
    );
    assert.equal(task?.status, "completed");
    assert.equal(
      task?.result,
      `Child task completed without an assistant result.\n\n${stopReason}`,
    );
    assert.isUndefined(task?.cancelledRunId);

    yield* preserveInterruptedChildResultOnCancel(
      { threadId, projectId, runId, rootNodeId, now },
      stopReason,
    );
  });

const deliverReportWhenTrailingRunHasNoText = () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:silent-queued-parent");
    const projectId = ProjectId.make("project:silent-queued-parent");
    const runId = RunId.make("run:silent-queued-parent");
    const rootNodeId = NodeId.make("node:silent-queued-parent-root");
    yield* seedParentWithTerminalTask({
      threadId,
      projectId,
      runId,
      rootNodeId,
      taskId: NodeId.make("node:silent-queued-parent-settled"),
      deliveryState: "delivered",
      now,
    });
    const child = yield* seedRestartCancelledChild({
      parentThreadId: threadId,
      projectId,
      parentRunId: runId,
      rootNodeId,
      name: "silent-queued-child",
      completionWake: "always",
      continuationPending: false,
      runStatus: "completed",
      now,
    });
    yield* eventSink.write({
      commandId: CommandId.make("command:silent-queued-child:queued"),
      events: [
        {
          id: EventId.make("event:silent-queued-child:report"),
          type: "message.updated",
          threadId: child.childThreadId,
          runId: child.childRunId,
          occurredAt: now,
          payload: {
            id: MessageId.make("message:silent-queued-child:report"),
            threadId: child.childThreadId,
            runId: child.childRunId,
            nodeId: null,
            role: "assistant",
            text: "REPORT-OK",
            attachments: [],
            streaming: false,
            createdBy: "agent",
            creationSource: "server",
            createdAt: now,
            updatedAt: now,
          },
        },
        runEvent({
          threadId: child.childThreadId,
          runId: RunId.make("run:silent-queued-child:2"),
          ordinal: 2,
          status: "completed",
          now,
        }),
      ],
    });
    yield* orchestrator.recoverDelegatedTask(child.childThreadId);
    const task = (yield* orchestrator.getThreadProjection(threadId)).subagents.find(
      (row) => row.id === child.taskId,
    );
    assert.equal(task?.status, "completed");
    assert.equal(task?.result, "REPORT-OK");
  });

const settleCancelledChildWithHeldWakes = () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:held-wake-parent");
    const projectId = ProjectId.make("project:held-wake-parent");
    const runId = RunId.make("run:held-wake-parent");
    const rootNodeId = NodeId.make("node:held-wake-parent-root");
    yield* seedParentWithTerminalTask({
      threadId,
      projectId,
      runId,
      rootNodeId,
      taskId: NodeId.make("node:held-wake-parent-settled"),
      deliveryState: "delivered",
      now,
    });
    const child = yield* seedRestartCancelledChild({
      parentThreadId: threadId,
      projectId,
      parentRunId: runId,
      rootNodeId,
      name: "held-wake-child",
      completionWake: "always",
      continuationPending: false,
      now,
    });
    const held = runEvent({
      threadId: child.childThreadId,
      runId: RunId.make("run:held-wake-child:2"),
      ordinal: 2,
      status: "queued",
      now,
    });
    yield* eventSink.write({
      commandId: CommandId.make("command:held-wake-child:held"),
      events: [
        {
          ...held,
          payload: { ...held.payload, startedAt: null, completedAt: null, queueHeld: true },
        },
      ],
    });

    yield* orchestrator.recoverDelegatedTasks;

    const recovered = yield* orchestrator.getThreadProjection(threadId);
    const task = recovered.subagents.find((row) => row.id === child.taskId);
    assert.equal(task?.status, "cancelled");
    assert.isNotNull(task?.result ?? null);
    assert.isTrue(
      recovered.contextTransfers.some(
        (transfer) =>
          transfer.type === "subagent_result" && transfer.sourceThreadId === child.childThreadId,
      ),
    );
    assert.isFalse(yield* orchestrator.delegatedTaskResultPending(child.childThreadId));
    const childProjection = yield* orchestrator.getThreadProjection(child.childThreadId);
    assert.deepEqual(
      childProjection.runs.map((run) => [run.status, run.queueHeld ?? false]),
      [
        ["cancelled", false],
        ["queued", true],
      ],
    );
  });

const holdFollowupDuringRecovery = () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:held-followup-parent");
    const projectId = ProjectId.make("project:held-followup");
    const runId = RunId.make("run:held-followup-parent");
    const rootNodeId = NodeId.make("node:held-followup-parent");
    yield* seedParentWithTerminalTask({
      threadId,
      projectId,
      runId,
      rootNodeId,
      taskId: NodeId.make("node:held-followup-seed"),
      deliveryState: "delivered",
      now,
    });
    const child = yield* seedRestartCancelledChild({
      parentThreadId: threadId,
      projectId,
      parentRunId: runId,
      rootNodeId,
      name: "held-followup-child",
      completionWake: "always",
      continuationPending: false,
      now,
    });
    yield* orchestrator.recoverDelegatedTasks;
    const parent = yield* orchestrator.getThreadProjection(threadId);
    const original = parent.subagents.find((task) => task.id === child.taskId)!;
    const taskId = NodeId.make("node:held-followup");
    const held = runEvent({
      threadId: child.childThreadId,
      runId: RunId.make("run:held-followup"),
      ordinal: 2,
      status: "queued",
      now,
    });
    yield* sink.write({
      commandId: reconcileCommandId("held-followup"),
      events: [
        {
          ...held,
          payload: {
            ...held.payload,
            delegatedTaskId: taskId,
            startedAt: null,
            completedAt: null,
            queueHeld: false,
          },
        },
        {
          id: EventId.make("event:held-followup-task"),
          type: "subagent.updated",
          threadId,
          runId,
          nodeId: taskId,
          occurredAt: now,
          payload: {
            ...original,
            id: taskId,
            status: "pending",
            result: null,
            completedAt: null,
            completionDelivery: { state: "pending", observedByRunId: null },
          },
        },
      ],
    });

    yield* reconcileUntilFollowupIsIdle(taskId);

    const recovered = yield* orchestrator.getThreadProjection(threadId);
    assert.equal(recovered.subagents.find((task) => task.id === taskId)?.status, "idle");
    const queued = (yield* orchestrator.getThreadProjection(child.childThreadId)).runs.at(-1)!;
    assert.equal(queued.status, "queued");
    assert.isTrue(queued.queueHeld);
  });

const settleFailedChildWithHeldWakes = () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:failed-hold-parent");
    const projectId = ProjectId.make("project:failed-hold-parent");
    const runId = RunId.make("run:failed-hold-parent");
    const rootNodeId = NodeId.make("node:failed-hold-parent-root");
    yield* seedParentWithTerminalTask({
      threadId,
      projectId,
      runId,
      rootNodeId,
      taskId: NodeId.make("node:failed-hold-parent-settled"),
      deliveryState: "delivered",
      now,
    });
    const child = yield* seedRestartCancelledChild({
      parentThreadId: threadId,
      projectId,
      parentRunId: runId,
      rootNodeId,
      name: "failed-hold-child",
      completionWake: "always",
      continuationPending: false,
      now,
    });
    const activeRun = runEvent({
      threadId: child.childThreadId,
      runId: RunId.make("run:failed-hold-child:2"),
      ordinal: 2,
      status: "running",
      now,
    });
    const queued = runEvent({
      threadId: child.childThreadId,
      runId: RunId.make("run:failed-hold-child:3"),
      ordinal: 3,
      status: "queued",
      now,
    });
    yield* eventSink.write({
      commandId: CommandId.make("command:failed-hold-child:resumed"),
      events: [
        activeRun,
        { ...queued, payload: { ...queued.payload, startedAt: null, completedAt: null } },
      ],
    });
    const afterSequence = yield* eventSink.latestSequence();
    yield* failResumedRun(child.childThreadId, activeRun, now);

    const settled = yield* eventSink.stream({ afterSequence, eventType: "subagent.updated" }).pipe(
      Stream.filter(
        (stored) =>
          stored.event.type === "subagent.updated" && stored.event.payload.id === child.taskId,
      ),
      Stream.take(1),
      Stream.runHead,
    );
    assert.isTrue(settled._tag === "Some");
    const recovered = yield* orchestrator.getThreadProjection(threadId);
    assert.equal(recovered.subagents.find((row) => row.id === child.taskId)?.status, "failed");
    const childProjection = yield* orchestrator.getThreadProjection(child.childThreadId);
    assert.deepEqual(
      childProjection.runs.map((run) => [run.status, run.queueHeld ?? false]),
      [
        ["cancelled", false],
        ["failed", false],
        ["queued", true],
      ],
    );
  });

const preserveInterruptedChildResultOnCancel = (
  parent: {
    threadId: ThreadId;
    projectId: ProjectId;
    runId: RunId;
    rootNodeId: NodeId;
    now: DateTime.Utc;
  },
  stopReason: string,
) =>
  Effect.gen(function* () {
    const { threadId, projectId, runId, rootNodeId, now } = parent;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    // Codex 0.169 reports a hook-stopped turn as interrupted; its reason is the interrupt result.
    const interrupted = yield* seedRestartCancelledChild({
      parentThreadId: threadId,
      projectId,
      parentRunId: runId,
      rootNodeId,
      name: "cancel-finished-interrupted-child",
      completionWake: "always",
      continuationPending: false,
      runStatus: "interrupted",
      now,
    });
    yield* eventSink.write({
      commandId: CommandId.make("command:cancel-finished-interrupted-child:result"),
      events: [
        {
          id: EventId.make("event:cancel-finished-interrupted-child:result"),
          type: "turn-item.updated",
          threadId: interrupted.childThreadId,
          runId: interrupted.childRunId,
          nodeId: rootNodeId,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: now,
          payload: {
            id: IdAllocator.derive.runSignalTurnItem({
              runId: interrupted.childRunId,
              signal: "interrupt-result",
            }),
            type: "run_interrupt_result",
            threadId: interrupted.childThreadId,
            runId: interrupted.childRunId,
            nodeId: rootNodeId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 98,
            status: "interrupted",
            title: "Interrupted",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            message: stopReason,
          },
        },
      ],
    });
    yield* orchestrator.cancelDelegatedTask({
      parentThreadId: threadId,
      taskId: interrupted.taskId,
      command: {
        type: "thread.stop",
        commandId: CommandId.make("cancel-finished-interrupted-child"),
        threadId: interrupted.childThreadId,
        stopDelegatedTasks: false,
      },
      stopDescendants: () => Effect.void,
    });
    const interruptedTask = (yield* orchestrator.getThreadProjection(threadId)).subagents.find(
      (row) => row.id === interrupted.taskId,
    );
    assert.equal(
      interruptedTask?.result,
      `Child task ended with status interrupted.\n\n${stopReason}`,
    );
  });

const failResumedRun = (
  childThreadId: ThreadId,
  activeRun: ReturnType<typeof runEvent>,
  now: DateTime.Utc,
) =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const errorItemId = TurnItemId.make("turn-item:failed-hold-child:error");
    yield* eventSink.write({
      commandId: CommandId.make("command:failed-hold-child:failed"),
      events: [
        {
          id: EventId.make("event:failed-hold-child:error"),
          type: "turn-item.updated",
          threadId: childThreadId,
          runId: activeRun.runId,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: now,
          payload: {
            id: errorItemId,
            type: "error",
            threadId: childThreadId,
            runId: activeRun.runId,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "failed",
            title: "Provider failure",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            failure: {
              class: "provider_error",
              message: "Provider failed.",
              code: "provider_failed",
              retryable: null,
            },
          },
        },
        {
          ...activeRun,
          id: EventId.make("event:failed-hold-child:failed"),
          payload: { ...activeRun.payload, status: "failed", completedAt: now },
        },
      ],
    });
  });

const recordCompletedProviderStop = (
  child: Effect.Success<ReturnType<typeof seedRestartCancelledChild>>,
  input: { rootNodeId: NodeId; now: DateTime.Utc; stopReason: string },
) =>
  Effect.gen(function* () {
    const { rootNodeId, now, stopReason } = input;
    const eventSink = yield* EventSink.EventSinkV2;
    yield* eventSink.write({
      commandId: CommandId.make("command:cancel-finished-child:stop-reason"),
      events: [
        {
          id: EventId.make("event:cancel-finished-child:stop-reason"),
          type: "turn-item.updated",
          threadId: child.childThreadId,
          runId: child.childRunId,
          nodeId: rootNodeId,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: now,
          payload: {
            id: IdAllocator.derive.runSignalTurnItem({
              runId: child.childRunId,
              signal: PROVIDER_STOP_REASON_SIGNAL,
            }),
            type: "system_notice",
            level: "warning",
            threadId: child.childThreadId,
            runId: child.childRunId,
            nodeId: rootNodeId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 98,
            status: "completed",
            title: "Stopped by the provider",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            message: stopReason,
          },
        },
      ],
    });
  });

const reconcileUntilFollowupIsIdle = (taskId: NodeId) =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const afterSequence = yield* sink.latestSequence();
    yield* (yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService).reconcile("startup");
    yield* sink.stream({ afterSequence, eventType: "subagent.updated" }).pipe(
      Stream.filter(
        (stored) =>
          stored.event.type === "subagent.updated" &&
          stored.event.payload.id === taskId &&
          stored.event.payload.status === "idle",
      ),
      Stream.take(1),
      Stream.runDrain,
    );
  });

it.layer(layerTest)("delegated tasks across a server restart", (it) => {
  it.effect(
    "cancelling a delegated task stops its waiting worktree retry once",
    stopWaitingWorktreeRetryOnce,
  );
  it.effect(
    "cancelling a task whose child already finished keeps its completed result",
    preserveCompletedChildResultOnCancel,
  );
  it.effect(
    "delivers the child's report when a run queued behind it ends without text",
    deliverReportWhenTrailingRunHasNoText,
  );
  it.effect(
    "settles a cancelled child whose held wakes wait behind it",
    settleCancelledChildWithHeldWakes,
  );
  it.effect(
    "holding a follow-up during runtime recovery makes its parent task idle",
    holdFollowupDuringRecovery,
  );
  it.effect(
    "settles a child whose provider failure holds its queued wakes",
    settleFailedChildWithHeldWakes,
  );
});
