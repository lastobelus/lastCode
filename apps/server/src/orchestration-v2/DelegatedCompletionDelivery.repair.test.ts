import { assert, it, vi } from "@effect/vitest";
import {
  CheckpointId,
  CommandId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2Run,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import {
  seedParentWithTerminalTask,
  subagentTurnItemEvent,
  runEvent,
} from "./DelegatedCompletionDelivery.fixtures.testkit.ts";
import { modelSelection, layerTest } from "./DelegatedCompletionDelivery.layers.testkit.ts";

const holdParentWhileDeliveryIsReservedCases = [
  // The delivery run has ended, but the successor delivery is not claimed yet.
  { name: "reserved", reserved: true, held: ["subagent"], parentRunStatus: "completed" as const },
  // No delivery will claim it, so it must not hold the parent forever.
  { name: "unreserved", reserved: false, held: [], parentRunStatus: "completed" as const },
  // A checkpoint rollback hides the run's items but keeps its cohort open, and a later run settles.
  { name: "rolled back", reserved: true, held: [], parentRunStatus: "rolled_back" as const },
];

const holdParentWhileDeliveryIsReserved = ({
  name,
  reserved,
  held,
  parentRunStatus,
}: (typeof holdParentWhileDeliveryIsReservedCases)[number]) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make(`thread:wake-handoff-successor-${name}`);
    const runId = RunId.make(`run:wake-handoff-successor-${name}`);
    const deliveredTaskId = NodeId.make(`node:wake-handoff-successor-${name}-delivered`);
    const taskId = NodeId.make(`node:wake-handoff-successor-${name}-pending`);
    yield* seedParentWithTerminalTask({
      threadId,
      projectId: ProjectId.make(`project:wake-handoff-successor-${name}`),
      runId,
      rootNodeId: NodeId.make(`node:wake-handoff-successor-${name}-root`),
      taskId,
      deliveryState: "pending",
      ...(reserved ? { deliveryTaskIds: [deliveredTaskId] } : {}),
      siblingTasks: [{ id: deliveredTaskId, deliveryState: "delivered" }],
      parentRunStatus,
      completionWake: "always",
      now,
    });
    yield* sink.write({
      events: [
        subagentTurnItemEvent({
          threadId,
          runId,
          taskId,
          childThreadId: null,
          status: "completed",
          now,
        }),
        ...(parentRunStatus === "rolled_back"
          ? [
              runEvent({
                threadId,
                runId: RunId.make(`${runId}-later`),
                ordinal: 2,
                status: "completed",
                now,
              }),
            ]
          : []),
      ],
    });
    const shell = yield* orchestrator.getThreadShell(threadId);
    assert.equal(shell?.status, "completed");
    assert.deepEqual(
      shell?.pendingBackgroundTasks?.map((task) => task.kind),
      held,
    );
  });

const interruptBothDeliveryCohorts = () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("stop-wake-parent");
    const originRunId = RunId.make("stop-wake-origin");
    const incomingTaskId = NodeId.make("stop-wake-incoming");
    yield* seedParentWithTerminalTask({
      threadId,
      projectId: ProjectId.make("stop-wake-project"),
      runId: originRunId,
      rootNodeId: NodeId.make("stop-wake-origin-root"),
      taskId: incomingTaskId,
      deliveryState: "claimed",
      deliveryTaskIds: [incomingTaskId],
      completionWake: "always",
      now,
    });
    const origin = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
    yield* sink.write({
      events: [
        {
          ...runEvent({ threadId, runId: originRunId, ordinal: 1, status: "completed", now }),
          payload: { ...origin, status: "completed", completedAt: now },
        },
      ],
    });
    const delivery = origin.delegatedCompletion!.delivery!;
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      createdBy: "agent",
      creationSource: "server",
      commandId: CommandId.make("stop-wake-start"),
      threadId,
      messageId: delivery.messageId,
      text: "Delegated task completed",
      attachments: [],
      modelSelection,
      dispatchMode: { type: "queue_after_active" },
      delegatedCompletion: {
        parentRunId: originRunId,
        generation: delivery.generation,
        taskIds: delivery.taskIds,
      },
    });
    yield* orchestrator.resumeQueuedRuns;
    const wake = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
      (run) => run.userMessageId === delivery.messageId,
    )!;
    yield* orchestrator.dispatch({
      type: "delegated_task.request",
      createdBy: "agent",
      creationSource: "mcp",
      commandId: CommandId.make("stop-wake-delegate"),
      parentThreadId: threadId,
      parentRunId: wake.id,
      parentNodeId: wake.rootNodeId!,
      task: "Do the next round",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      completionWake: "always",
    });
    const delegated = (yield* orchestrator.getThreadProjection(threadId)).subagents.find(
      (task) => task.runId === wake.id,
    )!;
    yield* orchestrator.dispatch({
      type: "run.interrupt",
      commandId: CommandId.make("stop-wake-interrupt"),
      threadId,
      runId: wake.id,
    });
    const stopped = yield* orchestrator.getThreadProjection(threadId);
    for (const runId of [originRunId, wake.id]) {
      const run = stopped.runs.find((row) => row.id === runId)!;
      assert.equal(run.delegatedCompletion?.disposition, "stopped");
      assert.isNull(run.delegatedCompletion?.delivery);
    }
    assert.equal(stopped.runs.find((run) => run.id === wake.id)?.status, "interrupted");
    for (const taskId of [incomingTaskId, delegated.id]) {
      assert.equal(
        stopped.subagents.find((task) => task.id === taskId)?.completionDelivery?.state,
        "disposed",
      );
    }
    assert.equal(
      stopped.subagents.find((task) => task.id === incomingTaskId)?.result,
      "child finished",
    );

    yield* orchestrator.dispatch({
      type: "message.dispatch",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make("stop-wake-newer-work"),
      threadId,
      messageId: MessageId.make("stop-wake-newer-work"),
      text: "Start unrelated work",
      attachments: [],
      modelSelection,
      dispatchMode: { type: "queue_after_active" },
    });
    yield* orchestrator.resumeQueuedRuns;
    const newer = yield* orchestrator.getThreadProjection(threadId);
    assert.equal(newer.runs.at(-1)?.status, "starting");

    const childThreadId = delegated.childThreadId!;
    const childRun = (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]!;
    const afterSequence = yield* sink.latestSequence();
    yield* sink.write({
      events: [
        {
          ...runEvent({
            threadId: childThreadId,
            runId: childRun.id,
            ordinal: childRun.ordinal,
            status: "completed",
            now,
          }),
          payload: { ...childRun, status: "completed", completedAt: now },
        },
      ],
    });
    yield* sink.stream({ afterSequence, eventType: "subagent.updated" }).pipe(
      Stream.filter(
        (stored) =>
          stored.event.type === "subagent.updated" &&
          stored.event.payload.id === delegated.id &&
          stored.event.payload.status === "completed",
      ),
      Stream.take(1),
      Stream.runDrain,
    );
    const finished = yield* orchestrator.getThreadProjection(threadId);
    const lateTask = finished.subagents.find((task) => task.id === delegated.id)!;
    assert.equal(lateTask.status, "completed");
    assert.isNotNull(lateTask.result);
    assert.equal(lateTask.completionDelivery?.state, "disposed");
    assert.deepEqual(finished.runs, newer.runs);
    assert.deepEqual(finished.messages, newer.messages);
  });

const compactIdleParentWithoutPendingDeliveryCases = [
  { name: "no result is waiting", delivery: "none", compacts: true },
  { name: "a result is waiting to be sent", delivery: "pending", compacts: false },
  { name: "a result was just sent", delivery: "sent", compacts: false },
] as const;

const compactIdleParentWithoutPendingDelivery = ({
  delivery,
  compacts,
}: (typeof compactIdleParentWithoutPendingDeliveryCases)[number]) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make(`thread:idle-compaction-delivery-${delivery}`);
    const runId = RunId.make(`run:idle-compaction-delivery-${delivery}`);
    const taskId = NodeId.make(`node:idle-compaction-delivery-${delivery}-task`);

    yield* seedParentWithTerminalTask({
      threadId,
      projectId: ProjectId.make(`project:idle-compaction-delivery-${delivery}`),
      runId,
      rootNodeId: NodeId.make(`node:idle-compaction-delivery-${delivery}-root`),
      taskId,
      deliveryState: delivery === "none" ? "delivered" : "claimed",
      completionWake: "always",
      parentRunStatus: "completed",
      ...(delivery === "none" ? {} : { deliveryTaskIds: [taskId] }),
      now,
    });
    if (delivery === "sent") {
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`command:idle-compaction-delivery-${delivery}`),
        threadId,
        messageId: MessageId.make(`message:delegated-delivery:${threadId}`),
        text: `Delegated task ${taskId} reached a terminal state.`,
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
        delegatedCompletion: { parentRunId: runId, generation: 1, taskIds: [taskId] },
      });
    }

    const compactionId = MessageId.make(`idle-compact:${threadId}:${runId}`);
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`server:idle-compact:${threadId}:${runId}`),
      threadId,
      messageId: compactionId,
      text: "/compact",
      attachments: [],
      createdBy: "agent",
      creationSource: "server",
      idleCompaction: "beforeCacheExpires",
      dispatchMode: { type: "start_immediately" },
    });

    const projection = yield* orchestrator.getThreadProjection(threadId);
    assert.equal(
      projection.messages.some((message) => message.id === compactionId),
      compacts,
    );
  });

const upgradeWakePolicyAfterDeliverySettles = () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:delegated-delivery-a1");
    const projectId = ProjectId.make("project:delegated-delivery-a1");
    const runId = RunId.make("run:delegated-delivery-a1");
    const rootNodeId = NodeId.make("node:delegated-delivery-a1-root");
    const taskId = NodeId.make("node:delegated-delivery-a1-task");

    yield* seedParentWithTerminalTask({
      threadId,
      projectId,
      runId,
      rootNodeId,
      taskId,
      deliveryState: "delivered",
      completionWake: "settled_only",
      now,
    });

    const upgrade = yield* orchestrator.dispatch({
      type: "delegated_task.wake-policy",
      commandId: CommandId.make("command:delegated-delivery-a1:wake-policy"),
      parentThreadId: threadId,
      taskId,
      completionWake: "always",
    });

    const projection = yield* orchestrator.getThreadProjection(threadId);
    const task = projection.subagents.find((candidate) => candidate.id === taskId);
    const parentRun = projection.runs.find((candidate) => candidate.id === runId);

    assert.equal(task?.completionWake, "always");
    assert.deepEqual(task?.completionDelivery, {
      state: "delivered",
      observedByRunId: null,
    });
    assert.deepEqual(parentRun?.delegatedCompletion, {
      disposition: "open",
      nextGeneration: 2,
      delivery: null,
    });
    assert.isFalse(
      upgrade.storedEvents.some(
        (stored) =>
          stored.event.type === "subagent.updated" &&
          stored.event.payload.id === taskId &&
          stored.event.payload.completionDelivery?.state === "claimed",
      ),
    );
    assert.isFalse(
      upgrade.storedEvents.some(
        (stored) =>
          stored.event.type === "run.updated" &&
          stored.event.payload.id === runId &&
          stored.event.payload.delegatedCompletion?.delivery !== null &&
          stored.event.payload.delegatedCompletion?.delivery !== undefined,
      ),
    );
  });

const repeatAcknowledgeAndDispose = () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:delegated-delivery-a2");
    const projectId = ProjectId.make("project:delegated-delivery-a2");
    const runId = RunId.make("run:delegated-delivery-a2");
    const rootNodeId = NodeId.make("node:delegated-delivery-a2-root");
    const taskId = NodeId.make("node:delegated-delivery-a2-task");

    yield* seedParentWithTerminalTask({
      threadId,
      projectId,
      runId,
      rootNodeId,
      taskId,
      deliveryState: "delivered",
      completionWake: "always",
      now,
    });

    const firstAck = yield* orchestrator.dispatch({
      type: "delegated_task.completion-delivery.acknowledge",
      commandId: CommandId.make("command:delegated-delivery-a2:ack-task-status"),
      parentThreadId: threadId,
      taskId,
      observedByRunId: runId,
    });
    const secondAck = yield* orchestrator.dispatch({
      type: "delegated_task.completion-delivery.acknowledge",
      commandId: CommandId.make("command:delegated-delivery-a2:ack-thread-read"),
      parentThreadId: threadId,
      taskId,
      observedByRunId: runId,
    });

    const firstAckTask = firstAck.storedEvents.find(
      (stored) => stored.event.type === "subagent.updated" && stored.event.payload.id === taskId,
    );
    const secondAckTask = secondAck.storedEvents.find(
      (stored) => stored.event.type === "subagent.updated" && stored.event.payload.id === taskId,
    );
    assert.isDefined(firstAckTask);
    assert.isDefined(secondAckTask);
    if (
      firstAckTask?.event.type !== "subagent.updated" ||
      secondAckTask?.event.type !== "subagent.updated"
    ) {
      return yield* Effect.die(new Error("Acknowledge events missing."));
    }
    assert.equal(firstAckTask.event.payload.completionDelivery?.state, "acknowledged");
    assert.equal(secondAckTask.event.payload.completionDelivery?.state, "acknowledged");
    assert.deepEqual(
      secondAckTask.event.payload.completionDelivery,
      firstAckTask.event.payload.completionDelivery,
    );
    assert.deepEqual(secondAckTask.event.payload.updatedAt, firstAckTask.event.payload.updatedAt);
    assert.equal(secondAck.storedEvents.length, 1);

    const afterAck = yield* orchestrator.getThreadProjection(threadId);
    assert.deepEqual(
      afterAck.subagents.find((candidate) => candidate.id === taskId)?.completionDelivery,
      {
        state: "acknowledged",
        observedByRunId: runId,
      },
    );

    const firstDispose = yield* orchestrator.dispatch({
      type: "delegated_task.completion-delivery.dispose",
      commandId: CommandId.make("command:delegated-delivery-a2:dispose-task-status"),
      parentThreadId: threadId,
      taskId,
    });
    const secondDispose = yield* orchestrator.dispatch({
      type: "delegated_task.completion-delivery.dispose",
      commandId: CommandId.make("command:delegated-delivery-a2:dispose-thread-read"),
      parentThreadId: threadId,
      taskId,
    });

    const firstDisposeTask = firstDispose.storedEvents.find(
      (stored) => stored.event.type === "subagent.updated" && stored.event.payload.id === taskId,
    );
    const secondDisposeTask = secondDispose.storedEvents.find(
      (stored) => stored.event.type === "subagent.updated" && stored.event.payload.id === taskId,
    );
    assert.isDefined(firstDisposeTask);
    assert.isDefined(secondDisposeTask);
    if (
      firstDisposeTask?.event.type !== "subagent.updated" ||
      secondDisposeTask?.event.type !== "subagent.updated"
    ) {
      return yield* Effect.die(new Error("Dispose events missing."));
    }
    assert.equal(firstDisposeTask.event.payload.completionDelivery?.state, "disposed");
    assert.equal(secondDisposeTask.event.payload.completionDelivery?.state, "disposed");
    assert.deepEqual(
      secondDisposeTask.event.payload.completionDelivery,
      firstDisposeTask.event.payload.completionDelivery,
    );
    assert.equal(secondDispose.storedEvents.length, 1);

    const afterDispose = yield* orchestrator.getThreadProjection(threadId);
    assert.deepEqual(
      afterDispose.subagents.find((candidate) => candidate.id === taskId)?.completionDelivery,
      {
        state: "disposed",
        observedByRunId: null,
      },
    );

    const acknowledgeAfterDispose = yield* orchestrator.dispatch({
      type: "delegated_task.completion-delivery.acknowledge",
      commandId: CommandId.make("command:delegated-delivery-a2:ack-after-dispose"),
      parentThreadId: threadId,
      taskId,
      observedByRunId: runId,
    });
    const acknowledgedTask = acknowledgeAfterDispose.storedEvents.find(
      (stored) => stored.event.type === "subagent.updated",
    );
    if (acknowledgedTask?.event.type !== "subagent.updated") {
      return yield* Effect.die(new Error("Acknowledge-after-dispose event missing."));
    }
    assert.deepEqual(acknowledgedTask.event.payload.completionDelivery, {
      state: "disposed",
      observedByRunId: null,
    });
    assert.equal(acknowledgeAfterDispose.storedEvents.length, 1);

    const afterStaleAcknowledge = yield* orchestrator.getThreadProjection(threadId);
    assert.deepEqual(
      afterStaleAcknowledge.subagents.find((candidate) => candidate.id === taskId)
        ?.completionDelivery,
      {
        state: "disposed",
        observedByRunId: null,
      },
    );
  });

const rewriteThenCancelQueuedWake = () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("queued-wake-ack-parent");
    const runId = RunId.make("queued-wake-ack-origin");
    const taskId = NodeId.make("queued-wake-ack-first");
    const siblingId = NodeId.make("queued-wake-ack-sibling");
    yield* seedParentWithTerminalTask({
      threadId,
      projectId: ProjectId.make("queued-wake-ack-project"),
      runId,
      rootNodeId: NodeId.make("queued-wake-ack-root"),
      taskId,
      deliveryState: "claimed",
      deliveryTaskIds: [taskId, siblingId],
      siblingTasks: [{ id: siblingId, deliveryState: "claimed" }],
      completionWake: "always",
      now,
    });
    const delivery = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!
      .delegatedCompletion!.delivery!;
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      createdBy: "agent",
      creationSource: "server",
      commandId: CommandId.make("queued-wake-ack-wake"),
      threadId,
      messageId: delivery.messageId,
      text: "Delegated tasks completed",
      attachments: [],
      modelSelection,
      dispatchMode: { type: "queue_after_active" },
      delegatedCompletion: {
        parentRunId: runId,
        generation: delivery.generation,
        taskIds: delivery.taskIds,
      },
    });
    const acknowledge = (id: NodeId) =>
      orchestrator.dispatch({
        type: "delegated_task.completion-delivery.acknowledge",
        commandId: CommandId.make(`queued-wake-ack:${id}`),
        parentThreadId: threadId,
        taskId: id,
        observedByRunId: runId,
      });

    yield* acknowledge(taskId);
    const rewritten = yield* orchestrator.getThreadProjection(threadId);
    const wake = rewritten.runs.find((run) => run.userMessageId === delivery.messageId)!;
    assert.equal(wake.status, "queued");
    const message = rewritten.messages.find((row) => row.id === delivery.messageId);
    assert.deepEqual(message?.delegatedCompletion?.taskIds, [siblingId]);
    assert.equal(message?.text, `Delegated task ${siblingId} [completed]:\nchild finished`);

    yield* acknowledge(siblingId);
    const cancelled = yield* orchestrator.getThreadProjection(threadId);
    assert.equal(cancelled.runs.find((run) => run.id === wake.id)?.status, "cancelled");
    assert.equal(cancelled.nodes.find((node) => node.id === wake.rootNodeId)?.status, "cancelled");
    assert.isNull(cancelled.runs.find((run) => run.id === runId)?.delegatedCompletion?.delivery);
  });

const preserveRunSettledDuringDeliveryCommandCases = [
  { command: "acknowledge", before: "running", after: "failed", capture: false },
  { command: "acknowledge", before: "waiting", after: "completed", capture: true },
  { command: "accept", before: "waiting", after: "completed", capture: true },
  { command: "wake-policy", before: "running", after: "completed", capture: true },
] as const;

const preserveRunSettledDuringDeliveryCommand = ({
  command,
  before,
  after,
  capture,
}: (typeof preserveRunSettledDuringDeliveryCommandCases)[number]) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const race = `${command}-settle-race-${after}`;
    const threadId = ThreadId.make(`thread:${race}`);
    const runId = RunId.make(`run:${race}`);
    const taskId = NodeId.make(`node:${race}-task`);
    const checkpointId = CheckpointId.make(`checkpoint:${race}`);
    const messageId = MessageId.make(`message:delegated-delivery:${threadId}`);
    const commandType = {
      acknowledge: "delegated_task.completion-delivery.acknowledge",
      accept: "notification.delivery.accept",
      "wake-policy": "delegated_task.wake-policy",
    }[command];
    yield* seedParentWithTerminalTask({
      threadId,
      projectId: ProjectId.make(`project:${race}`),
      runId,
      rootNodeId: NodeId.make(`node:${race}-root`),
      taskId,
      ...(command === "wake-policy"
        ? { deliveryState: "pending" }
        : { deliveryState: "claimed", deliveryTaskIds: [taskId] }),
      now,
    });
    const parent = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
    yield* sink.write({
      events: [
        {
          id: EventId.make(`event:${race}-before`),
          type: "run.updated",
          threadId,
          runId,
          occurredAt: now,
          payload: { ...parent, status: before },
        },
        {
          id: EventId.make(`event:${race}-message`),
          type: "message.updated",
          threadId,
          runId,
          occurredAt: now,
          payload: {
            id: messageId,
            threadId,
            runId,
            nodeId: parent.rootNodeId,
            role: "user",
            text: "Background task finished",
            attachments: [],
            streaming: false,
            createdBy: "agent",
            creationSource: "server",
            createdAt: now,
            updatedAt: now,
            delegatedCompletion: { parentRunId: runId, generation: 1, taskIds: [taskId] },
          },
        },
      ],
    });
    const { delegatedCompletion: _cohort, ...settledRun } = parent;
    const commit = sink.commitCommand;
    let settled = false;
    let planned: OrchestrationV2Run["delegatedCompletion"];
    yield* Effect.acquireUseRelease(
      Effect.sync(() =>
        vi.spyOn(sink, "commitCommand").mockImplementation((input) =>
          Effect.gen(function* () {
            if (!settled && input.commandType === commandType) {
              settled = true;
              const plannedRun = input.events.find((event) => event.type === "run.updated");
              planned =
                plannedRun?.type === "run.updated"
                  ? plannedRun.payload.delegatedCompletion
                  : undefined;
              // The provider turn ends (or its checkpoint lands) after the command read the run.
              yield* commit({
                commandId: CommandId.make(`command:${race}`),
                threadId,
                commandType: capture ? "checkpoint.capture" : "provider.event",
                acceptedAt: now,
                effects: [],
                events: [
                  {
                    id: EventId.make(`event:${race}-settled`),
                    type: "run.updated",
                    threadId,
                    runId,
                    occurredAt: now,
                    payload: {
                      ...settledRun,
                      status: after,
                      completedAt: now,
                      checkpointId: capture ? checkpointId : null,
                    },
                  },
                ],
              });
            }
            return yield* commit(input);
          }),
        ),
      ),
      () =>
        orchestrator.dispatch(
          command === "accept"
            ? {
                type: "notification.delivery.accept",
                commandId: CommandId.make(`command:${race}:accept`),
                threadId,
                messageId,
              }
            : command === "wake-policy"
              ? {
                  type: "delegated_task.wake-policy",
                  commandId: CommandId.make(`command:${race}:wake-policy`),
                  parentThreadId: threadId,
                  taskId,
                  completionWake: "always",
                }
              : {
                  type: "delegated_task.completion-delivery.acknowledge",
                  commandId: CommandId.make(`command:${race}:task-status`),
                  parentThreadId: threadId,
                  taskId,
                  observedByRunId: runId,
                },
        ),
      (spy) => Effect.sync(() => spy.mockRestore()),
    );
    assert.isTrue(settled);
    const finished = yield* orchestrator.getThreadProjection(threadId);
    assert.equal(
      finished.subagents.find((row) => row.id === taskId)?.completionDelivery?.state,
      { acknowledge: "acknowledged", accept: "delivered", "wake-policy": "claimed" }[command],
    );
    const run = finished.runs.find((candidate) => candidate.id === runId)!;
    assert.deepEqual(
      {
        status: run.status,
        completedAt: run.completedAt,
        checkpointId: run.checkpointId,
        delegatedCompletion: run.delegatedCompletion,
      },
      {
        status: after,
        completedAt: now,
        checkpointId: capture ? checkpointId : null,
        delegatedCompletion: planned,
      },
    );
  });

it.layer(layerTest)("delegated completion delivery repairs", (it) => {
  it.effect.each(holdParentWhileDeliveryIsReservedCases)(
    "holds an idle parent on a pending finished task only while $name",
    holdParentWhileDeliveryIsReserved,
  );
  it.effect(
    "interrupting a completion wake disposes both cohorts without reviving them on late results",
    interruptBothDeliveryCohorts,
  );
  it.effect.each(compactIdleParentWithoutPendingDeliveryCases)(
    "compacts before the cache expires only when $name",
    compactIdleParentWithoutPendingDelivery,
  );
  it.effect(
    "does not re-offer when wake-policy upgrades after delivered ownership settled",
    upgradeWakePolicyAfterDeliverySettles,
  );
  it.effect(
    "treats repeated acknowledge and dispose with distinct command IDs as successful no-ops",
    repeatAcknowledgeAndDispose,
  );
  it.effect(
    "acknowledging a queued wake's results rewrites it, then cancels it",
    rewriteThenCancelQueuedWake,
  );
  it.effect.each(preserveRunSettledDuringDeliveryCommandCases)(
    "keeps a $after run that settled between $command's read and commit",
    preserveRunSettledDuringDeliveryCommand,
  );
});
