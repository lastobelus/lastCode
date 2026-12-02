import { assert, it } from "@effect/vitest";
import { CommandId, EventId, NodeId, ProjectId, RunId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import {
  seedParentWithTerminalTask,
  runEvent,
} from "./DelegatedCompletionDelivery.fixtures.testkit.ts";
import {
  modelSelection,
  layerContinuationWorkerTest,
} from "./DelegatedCompletionDelivery.layers.testkit.ts";

const queueCompletionWakeBesideRunningSibling = (key: string) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make(`${key}-parent`);
    const originRunId = RunId.make(`${key}-origin`);
    const originRootId = NodeId.make(`${key}-origin-root`);
    const incomingTaskId = NodeId.make(`${key}-incoming`);
    yield* seedParentWithTerminalTask({
      threadId,
      projectId: ProjectId.make(`${key}-project`),
      runId: originRunId,
      rootNodeId: originRootId,
      taskId: incomingTaskId,
      deliveryState: "claimed",
      deliveryTaskIds: [incomingTaskId],
      completionWake: "always",
      now,
    });
    yield* sink.write({
      events: [
        {
          id: EventId.make(`event:${key}-origin-root`),
          type: "node.updated",
          threadId,
          runId: originRunId,
          nodeId: originRootId,
          occurredAt: now,
          payload: {
            id: originRootId,
            threadId,
            runId: originRunId,
            parentNodeId: null,
            rootNodeId: originRootId,
            kind: "root_turn",
            status: "running",
            countsForRun: true,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: now,
            completedAt: null,
          },
        },
      ],
    });
    yield* orchestrator.dispatch({
      type: "delegated_task.request",
      createdBy: "agent",
      creationSource: "mcp",
      commandId: CommandId.make(`${key}-sibling`),
      parentThreadId: threadId,
      parentRunId: originRunId,
      parentNodeId: originRootId,
      task: "Keep working",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      completionWake: "always",
    });
    const seeded = yield* orchestrator.getThreadProjection(threadId);
    const origin = seeded.runs.find((run) => run.id === originRunId)!;
    const sibling = seeded.subagents.find((task) => task.id !== incomingTaskId)!;
    // The coordinator finished its spawning turn but is busy with another run, so the wake queues.
    yield* sink.write({
      events: [
        {
          ...runEvent({ threadId, runId: originRunId, ordinal: 1, status: "completed", now }),
          payload: { ...origin, status: "completed", completedAt: now },
        },
        runEvent({
          threadId,
          runId: RunId.make(`${key}-busy`),
          ordinal: 2,
          status: "running",
          now,
        }),
      ],
    });
    const delivery = origin.delegatedCompletion!.delivery!;
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      createdBy: "agent",
      creationSource: "server",
      commandId: CommandId.make(`${key}-wake`),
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
    const wake = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
      (run) => run.userMessageId === delivery.messageId,
    )!;
    assert.equal(wake.status, "queued");
    const completeSibling = Effect.gen(function* () {
      const childRun = (yield* orchestrator.getThreadProjection(sibling.childThreadId!)).runs[0]!;
      const afterSequence = yield* sink.latestSequence();
      yield* sink.write({
        events: [
          {
            ...runEvent({
              threadId: sibling.childThreadId!,
              runId: childRun.id,
              ordinal: childRun.ordinal,
              status: "completed",
              now,
            }),
            payload: { ...childRun, status: "completed", completedAt: now },
          },
        ],
      });
      return afterSequence;
    });
    return {
      orchestrator,
      sink,
      now,
      threadId,
      originRunId,
      incomingTaskId,
      sibling,
      delivery,
      wake,
      completeSibling,
    };
  });

const resolveInterruptedWakeWithSiblingsCases = [
  { name: "an interrupt keeps", holdQueue: false, siblingFinishesFirst: false },
  { name: "Stop disposes", holdQueue: true, siblingFinishesFirst: false },
  { name: "an interrupt reserves", holdQueue: false, siblingFinishesFirst: true },
];

const resolveInterruptedWakeWithSiblings = ({
  holdQueue,
  siblingFinishesFirst,
}: (typeof resolveInterruptedWakeWithSiblingsCases)[number]) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const key = holdQueue
      ? "sibling-stop"
      : siblingFinishesFirst
        ? "sibling-finished-interrupt"
        : "sibling-interrupt";
    const threadId = ThreadId.make(`${key}-parent`);
    const originRunId = RunId.make(`${key}-origin`);
    const incomingTaskId = NodeId.make(`${key}-incoming`);
    yield* seedParentWithTerminalTask({
      threadId,
      projectId: ProjectId.make(`${key}-project`),
      runId: originRunId,
      rootNodeId: NodeId.make(`${key}-origin-root`),
      taskId: incomingTaskId,
      deliveryState: "claimed",
      deliveryTaskIds: [incomingTaskId],
      completionWake: "always",
      now,
    });
    const originRootId = NodeId.make(`${key}-origin-root`);
    yield* sink.write({
      events: [
        {
          id: EventId.make(`event:${key}-origin-root`),
          type: "node.updated",
          threadId,
          runId: originRunId,
          nodeId: originRootId,
          occurredAt: now,
          payload: {
            id: originRootId,
            threadId,
            runId: originRunId,
            parentNodeId: null,
            rootNodeId: originRootId,
            kind: "root_turn",
            status: "running",
            countsForRun: true,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: now,
            completedAt: null,
          },
        },
      ],
    });
    yield* orchestrator.dispatch({
      type: "delegated_task.request",
      createdBy: "agent",
      creationSource: "mcp",
      commandId: CommandId.make(`${key}-sibling`),
      parentThreadId: threadId,
      parentRunId: originRunId,
      parentNodeId: originRootId,
      task: "Keep working",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      completionWake: "always",
    });
    const seeded = yield* orchestrator.getThreadProjection(threadId);
    const origin = seeded.runs.find((run) => run.id === originRunId)!;
    const sibling = seeded.subagents.find((task) => task.id !== incomingTaskId)!;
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
      commandId: CommandId.make(`${key}-wake`),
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
    const childRun = (yield* orchestrator.getThreadProjection(sibling.childThreadId!)).runs[0]!;
    const completeSibling = Effect.gen(function* () {
      const afterSequence = yield* sink.latestSequence();
      yield* sink.write({
        events: [
          {
            ...runEvent({
              threadId: sibling.childThreadId!,
              runId: childRun.id,
              ordinal: childRun.ordinal,
              status: "completed",
              now,
            }),
            payload: { ...childRun, status: "completed", completedAt: now },
          },
        ],
      });
      return yield* sink.stream({ afterSequence, eventType: "subagent.updated" }).pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === "subagent.updated" &&
            stored.event.payload.id === sibling.id &&
            stored.event.payload.status === "completed",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.as(afterSequence),
      );
    });
    if (siblingFinishesFirst) {
      yield* completeSibling;
      assert.equal(
        (yield* orchestrator.getThreadProjection(threadId)).subagents.find(
          (task) => task.id === sibling.id,
        )?.completionDelivery?.state,
        "pending",
      );
    }
    const beforeInterrupt = yield* sink.latestSequence();
    const interrupted = yield* orchestrator.dispatch({
      type: "run.interrupt",
      commandId: CommandId.make(`${key}-interrupt`),
      threadId,
      runId: wake.id,
      ...(holdQueue ? { holdQueue } : {}),
    });
    // The wake's terminal may claim the sibling right after commit, so read what the interrupt
    // itself wrote rather than a later projection.
    const interruptDelivery = new Map(
      interrupted.storedEvents.flatMap(({ event }) =>
        event.type === "subagent.updated"
          ? [[event.payload.id, event.payload.completionDelivery?.state] as const]
          : [],
      ),
    );
    const interruptCohort = interrupted.storedEvents.flatMap(({ event }) =>
      event.type === "run.updated" && event.payload.id === originRunId
        ? [event.payload.delegatedCompletion]
        : [],
    );
    assert.equal(interruptDelivery.get(incomingTaskId), "disposed");
    assert.equal(interruptCohort.at(-1)?.disposition, holdQueue ? "stopped" : "open");
    if (holdQueue) {
      assert.equal(interruptDelivery.get(sibling.id), "disposed");
      return;
    }
    assert.isFalse(interruptDelivery.has(sibling.id));

    const afterSequence = siblingFinishesFirst ? beforeInterrupt : yield* completeSibling;
    // The wake's terminal, or the sibling's own completion, reserves the successor.
    yield* sink.stream({ afterSequence, eventType: "subagent.updated" }).pipe(
      Stream.filter(
        (stored) =>
          stored.event.type === "subagent.updated" &&
          stored.event.payload.id === sibling.id &&
          stored.event.payload.completionDelivery?.state === "claimed",
      ),
      Stream.take(1),
      Stream.runDrain,
    );
    const woken = yield* orchestrator.getThreadProjection(threadId);
    const successor = woken.runs.find((run) => run.id === originRunId)?.delegatedCompletion
      ?.delivery;
    assert.equal(successor?.generation, delivery.generation + 1);
    assert.deepEqual(successor?.taskIds, [sibling.id]);
    assert.notEqual(successor?.messageId, delivery.messageId);

    // ProviderContinuationService consumes the claim's offer and dispatches the successor.
    yield* sink.stream({ afterSequence, eventType: "message.updated" }).pipe(
      Stream.filter(
        (stored) =>
          stored.event.type === "message.updated" &&
          stored.event.payload.id === successor!.messageId,
      ),
      Stream.take(1),
      Stream.runDrain,
    );
    // Repeated recovery re-offers every open delivery; none may wake the parent twice.
    yield* orchestrator.resumeQueuedRuns;
    yield* orchestrator.recoverDelegatedTasks;
    yield* orchestrator.recoverDelegatedTasks;
    yield* orchestrator.resumeQueuedRuns;
    const delivered = yield* orchestrator.getThreadProjection(threadId);
    const cohort = delivered.runs.find((run) => run.id === originRunId)?.delegatedCompletion;
    assert.equal(cohort?.disposition, "open");
    assert.equal(cohort?.nextGeneration, delivery.generation + 2);
    assert.deepEqual(cohort?.delivery, successor);
    assert.deepEqual(
      delivered.messages
        .filter((message) => message.delegatedCompletion?.parentRunId === originRunId)
        .map((message) => [message.id, message.delegatedCompletion]),
      [
        [
          delivery.messageId,
          {
            parentRunId: originRunId,
            generation: delivery.generation,
            taskIds: [incomingTaskId],
          },
        ],
        [
          successor!.messageId,
          { parentRunId: originRunId, generation: successor!.generation, taskIds: [sibling.id] },
        ],
      ],
    );
    const successorRuns = delivered.runs.filter(
      (run) => run.userMessageId === successor!.messageId,
    );
    assert.equal(successorRuns.length, 1);
    assert.equal(successorRuns[0]?.status, "starting");
    assert.equal(
      delivered.subagents.find((task) => task.id === sibling.id)?.completionDelivery?.state,
      "claimed",
    );
  });

const cancelQueuedWakeWithSiblings = () =>
  Effect.gen(function* () {
    const {
      orchestrator,
      sink,
      threadId,
      originRunId,
      incomingTaskId,
      sibling,
      delivery,
      wake,
      completeSibling,
    } = yield* queueCompletionWakeBesideRunningSibling("sibling-queued-cancel");
    const cancelled = yield* orchestrator.dispatch({
      type: "queued-run.cancel",
      commandId: CommandId.make("sibling-queued-cancel-cancel"),
      threadId,
      runId: wake.id,
    });
    const cancelDelivery = new Map(
      cancelled.storedEvents.flatMap(({ event }) =>
        event.type === "subagent.updated"
          ? [[event.payload.id, event.payload.completionDelivery?.state] as const]
          : [],
      ),
    );
    assert.equal(cancelDelivery.get(incomingTaskId), "disposed");
    assert.notEqual(
      cancelDelivery.get(sibling.id),
      "disposed",
      "cancelling the wake must not dispose a still-running sibling it did not carry",
    );
    const afterCancel = yield* orchestrator.getThreadProjection(threadId);
    assert.equal(
      afterCancel.runs.find((run) => run.id === originRunId)?.delegatedCompletion?.disposition,
      "open",
    );

    const afterSequence = yield* completeSibling;
    yield* sink.stream({ afterSequence, eventType: "subagent.updated" }).pipe(
      Stream.filter(
        (stored) =>
          stored.event.type === "subagent.updated" &&
          stored.event.payload.id === sibling.id &&
          stored.event.payload.completionDelivery?.state === "claimed",
      ),
      Stream.take(1),
      Stream.runDrain,
    );
    const successor = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
      (run) => run.id === originRunId,
    )?.delegatedCompletion?.delivery;
    assert.deepEqual(successor?.taskIds, [sibling.id]);
    assert.notEqual(successor?.messageId, delivery.messageId);
  });

const settleParentWithQueuedWake = () =>
  Effect.gen(function* () {
    const { orchestrator, sink, now, threadId, originRunId, sibling, wake, completeSibling } =
      yield* queueCompletionWakeBesideRunningSibling("sibling-settle");
    const busy = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
      (run) => run.status === "running",
    )!;
    yield* sink.write({
      events: [
        {
          ...runEvent({
            threadId,
            runId: busy.id,
            ordinal: busy.ordinal,
            status: "cancelled",
            now,
          }),
          payload: { ...busy, status: "cancelled", completedAt: now },
        },
        {
          ...runEvent({ threadId, runId: wake.id, ordinal: wake.ordinal, status: "queued", now }),
          payload: { ...wake, queueHeld: true },
        },
      ],
    });

    const settled = yield* orchestrator.dispatch({
      type: "thread.settle",
      commandId: CommandId.make("sibling-settle-settle"),
      threadId,
    });
    assert.deepEqual(
      settled.storedEvents.flatMap(({ event }) =>
        event.type === "run.updated" && event.payload.id === wake.id ? [event.payload.status] : [],
      ),
      ["cancelled"],
    );
    const afterSettle = yield* orchestrator.getThreadProjection(threadId);
    assert.equal(
      afterSettle.subagents.find((task) => task.id === sibling.id)?.completionDelivery?.state,
      "disposed",
    );

    const afterSequence = yield* completeSibling;
    yield* sink.stream({ afterSequence, eventType: "subagent.updated" }).pipe(
      Stream.filter(
        (stored) =>
          stored.event.type === "subagent.updated" &&
          stored.event.payload.id === sibling.id &&
          stored.event.payload.status === "completed",
      ),
      Stream.take(1),
      Stream.runDrain,
    );
    const afterLateResult = yield* orchestrator.getThreadProjection(threadId);
    assert.equal(
      afterLateResult.subagents.find((task) => task.id === sibling.id)?.completionDelivery?.state,
      "disposed",
    );
    assert.deepEqual(
      afterLateResult.runs.map((run) => run.id),
      afterSettle.runs.map((run) => run.id),
    );
    assert.equal(
      afterLateResult.runs.find((run) => run.id === originRunId)?.delegatedCompletion?.disposition,
      "disposed",
    );
    assert.equal(afterLateResult.thread.settledOverride, "settled");
  });

it.layer(layerContinuationWorkerTest)("interrupted completion wakes", (it) => {
  it.effect.each(resolveInterruptedWakeWithSiblingsCases)(
    "$name a completion wake's other siblings",
    resolveInterruptedWakeWithSiblings,
  );
  it.effect(
    "cancelling a queued completion wake keeps its other siblings",
    cancelQueuedWakeWithSiblings,
  );
  it.effect(
    "settling with a queued completion wake disposes its running siblings",
    settleParentWithQueuedWake,
  );
});
