import * as Exit from "effect/Exit";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import { EnvironmentId } from "@t3tools/contracts";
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
import * as Tracer from "effect/Tracer";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import {
  seedParentWithTerminalTask,
  runEvent,
  delegateChild,
  seedRestartCancelledChild,
  reconcileCommandId,
} from "./DelegatedCompletionDelivery.fixtures.testkit.ts";
import { layerFollowupTest } from "./DelegatedCompletionDelivery.layers.testkit.ts";

const waitForEachFinishedTaskWake = () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:wake-handoff-parent");
    const projectId = ProjectId.make("project:wake-handoff");
    const runId = RunId.make("run:wake-handoff-parent");
    const rootNodeId = NodeId.make("node:wake-handoff-parent-root");
    yield* seedParentWithTerminalTask({
      threadId,
      projectId,
      runId,
      rootNodeId,
      taskId: NodeId.make("node:wake-handoff-seed"),
      deliveryState: "acknowledged",
      parentRunStatus: "completed",
      now,
    });
    const roster = Effect.map(orchestrator.getThreadShell(threadId), (shell) =>
      (
        shell?.pendingBackgroundTasks?.map((task) =>
          task.kind === "subagent" ? task.childThreadId : task.kind,
        ) ?? []
      ).toSorted(),
    );
    const complete = (run: OrchestrationV2Run) =>
      sink.write({
        events: [
          {
            ...runEvent({
              threadId: run.threadId,
              runId: run.id,
              ordinal: run.ordinal,
              status: "completed",
              now,
            }),
            payload: { ...run, status: "completed" as const, completedAt: now },
          },
        ],
      });
    // Returns the roster read after the child's result commits and before its wake run
    // exists, then runs that wake the way the continuation worker does.
    const finish = Effect.fn(function* (child: Effect.Success<ReturnType<typeof delegateChild>>) {
      yield* complete(child.run);
      let wake = yield* requests.take;
      while (wake.threadId !== threadId) wake = yield* requests.take;
      const delivery = wake.delegatedCompletion!;
      assert.equal((yield* orchestrator.getThreadShell(threadId))?.status, "completed");
      const held = yield* roster;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`command:${delivery.messageId}`),
        threadId,
        messageId: delivery.messageId,
        text: "Delegated task finished.",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
        delegatedCompletion: {
          parentRunId: delivery.parentRunId,
          generation: delivery.generation,
          taskIds: [child.task.id],
        },
      });
      const wakeRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.userMessageId === delivery.messageId,
      )!;
      const afterSequence = yield* sink.latestSequence();
      yield* complete(wakeRun);
      yield* sink.stream({ afterSequence, eventType: "subagent.updated" }).pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === "subagent.updated" &&
            stored.event.payload.id === child.task.id &&
            stored.event.payload.completionDelivery?.state === "delivered",
        ),
        Stream.take(1),
        Stream.runDrain,
      );
      return held;
    });
    const child = (name: string) =>
      delegateChild({
        threadId,
        projectId,
        runId,
        rootNodeId,
        name: `wake-handoff-${name}`,
        turnItem: true,
        now,
      });

    const first = yield* child("first");
    const second = yield* child("second");
    assert.deepEqual(yield* finish(first), [first.childThreadId, second.childThreadId]);
    assert.deepEqual(yield* roster, [second.childThreadId]);
    // The spawning run already has a newer run, so the hold must key on the open delivery.
    assert.deepEqual(yield* finish(second), [second.childThreadId]);
    assert.deepEqual(yield* roster, []);
  });

const wakePendingTaskOnLateRead = () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:late-read-live");
    const runId = RunId.make("run:late-read-live");
    const taskId = NodeId.make("task:late-read-live");
    yield* seedParentWithTerminalTask({
      threadId,
      projectId: ProjectId.make("project:late-read-live"),
      runId,
      rootNodeId: NodeId.make("root:late-read-live"),
      taskId,
      deliveryState: "pending",
      now,
    });
    const acknowledge = (key: string) =>
      orchestrator.dispatch({
        type: "delegated_task.completion-delivery.acknowledge",
        commandId: CommandId.make(`command:late-read-live:${key}`),
        parentThreadId: threadId,
        taskId,
        observedByRunId: null,
      });
    const before = yield* orchestrator.getThreadProjection(threadId);
    const liveRead = yield* acknowledge("live");
    assert.lengthOf(liveRead.storedEvents, 0);
    const parent = before.runs.find((run) => run.id === runId)!;
    yield* sink.write({
      events: [
        {
          id: EventId.make("event:late-read-live:parent-ended"),
          type: "run.updated",
          threadId,
          runId,
          occurredAt: now,
          payload: { ...parent, status: "completed", completedAt: now },
        },
      ],
    });
    yield* acknowledge("ended");
    const wake = yield* requests.take;
    assert.equal(wake.threadId, threadId);
    assert.equal(wake.delegatedCompletion?.parentRunId, runId);
    const after = yield* orchestrator.getThreadProjection(threadId);
    assert.equal(
      after.subagents.find((task) => task.id === taskId)?.completionDelivery?.state,
      "claimed",
    );
    assert.deepEqual(
      after.runs.find((run) => run.id === runId)?.delegatedCompletion?.delivery?.taskIds,
      [taskId],
    );
    const repeated = yield* acknowledge("repeated");
    assert.lengthOf(repeated.storedEvents, 0);
    assert.deepEqual(yield* orchestrator.getThreadProjection(threadId), after);
    yield* orchestrator.dispatch({
      type: "delegated_task.completion-delivery.dispose",
      commandId: CommandId.make("command:late-read-live:dispose"),
      parentThreadId: threadId,
      taskId,
    });
  });

const recoverReservedDelivery = () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:bounded-delivery-recovery");
    const runId = RunId.make("run:bounded-delivery-recovery");
    const taskId = NodeId.make("task:bounded-delivery-recovery");
    yield* seedParentWithTerminalTask({
      threadId,
      runId,
      taskId,
      projectId: ProjectId.make("project:bounded-delivery-recovery"),
      rootNodeId: NodeId.make("node:bounded-delivery-recovery"),
      deliveryState: "claimed",
      deliveryTaskIds: [taskId],
      completionWake: "always",
      now,
    });
    for (const suffix of ["first", "second"]) {
      yield* sink.write({
        events: [
          {
            id: EventId.make(`event:bounded-delivery-history:${suffix}`),
            type: "message.updated",
            threadId,
            occurredAt: now,
            payload: {
              id: MessageId.make(`message:bounded-delivery-history:${suffix}`),
              threadId,
              runId: null,
              nodeId: null,
              createdBy: "user",
              creationSource: "web",
              role: "user",
              text: "Unrelated historical input",
              attachments: [],
              streaming: false,
              createdAt: now,
              updatedAt: now,
            },
          },
        ],
      });
    }
    const statements: string[] = [];
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        const end = span.end.bind(span);
        span.end = (time, exit) => {
          end(time, exit);
          const query = span.attributes.get("db.query.text");
          if (typeof query === "string") statements.push(query);
        };
        return span;
      },
    });
    yield* orchestrator.recoverDelegatedTasks.pipe(Effect.withTracer(tracer));
    assert.isFalse(statements.some((query) => query.includes("MIN(ordinal)")));
    const messageReads = statements.filter((query) =>
      query.includes("FROM orchestration_v2_projection_messages"),
    );
    assert.isNotEmpty(messageReads);
    assert.isTrue(messageReads.every((query) => query.includes("message_id IN")));
    const wake = yield* requests.take;
    assert.equal(wake.delegatedCompletion?.parentRunId, runId);
  });

const keepOwnershipThroughNestedCheckpointWakeCases = [
  "local",
  "remote",
  "remote-disposed",
] as const;

const keepOwnershipThroughNestedCheckpointWake = (
  ownership: (typeof keepOwnershipThroughNestedCheckpointWakeCases)[number],
) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make(`thread:completion-capture-race-${ownership}`);
    const projectId = ProjectId.make(`project:completion-capture-race-${ownership}`);
    const runId = RunId.make(`run:completion-capture-race-${ownership}`);
    const rootNodeId = NodeId.make(`node:completion-capture-race-${ownership}`);
    const checkpointId = CheckpointId.make(`checkpoint:completion-capture-race-${ownership}`);
    yield* seedParentWithTerminalTask({
      threadId,
      projectId,
      runId,
      rootNodeId,
      taskId: NodeId.make(`node:completion-capture-seed-${ownership}`),
      deliveryState: "acknowledged",
      now,
    });
    const parent = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
    const selector = {
      parentEnvironmentId: EnvironmentId.make("environment:remote-parent"),
      parentThreadId: ThreadId.make("thread:remote-parent"),
      sourceTaskId: NodeId.make(`remote-task-${ownership}`),
      delegationId: `remote-delegation-${ownership}`,
    };
    const waiting = {
      ...parent,
      status: "waiting" as const,
      ...(ownership === "local"
        ? { delegatedTaskId: NodeId.make("outer-local-task") }
        : { remoteDelegation: selector }),
    };
    if (ownership !== "local") {
      const thread = (yield* orchestrator.getThreadProjection(threadId)).thread;
      yield* sink.write({
        events: [
          {
            id: EventId.make(`remote-owner-${ownership}`),
            type: "thread.metadata-updated",
            threadId,
            occurredAt: now,
            payload: {
              ...thread,
              linkOrigin: { sessionId: "remote-session", label: "Peer" },
              remoteDelegations: [
                { ...selector, linkSessionId: "remote-session", stage: "active" },
              ],
            },
          },
        ],
      });
    }
    yield* sink.write({
      events: [
        {
          id: EventId.make(`event:completion-capture-waiting-${ownership}`),
          type: "run.updated",
          threadId,
          runId,
          occurredAt: now,
          payload: waiting,
        },
      ],
    });
    const child = yield* seedRestartCancelledChild({
      parentThreadId: threadId,
      projectId,
      parentRunId: runId,
      rootNodeId,
      name: `completion-capture-child-${ownership}`,
      completionWake: "always",
      continuationPending: false,
      runStatus: "completed",
      now,
    });
    const write = sink.writeWithEffects;
    let captured = false;
    const committedParentRuns: Array<OrchestrationV2Run> = [];
    yield* Effect.acquireUseRelease(
      Effect.sync(() =>
        vi.spyOn(sink, "writeWithEffects").mockImplementation((input) =>
          Effect.gen(function* () {
            if (
              !captured &&
              input.events.some(
                (event) =>
                  event.type === "run.updated" &&
                  event.payload.id === runId &&
                  event.payload.delegatedCompletion?.delivery != null,
              )
            ) {
              captured = true;
              // Commit capture after finalize planned its stale waiting snapshot.
              const { delegatedCompletion: _cohort, ...captureRun } = waiting;
              yield* sink.commitCommand({
                commandId: CommandId.make(`command:completion-capture-race-${ownership}`),
                threadId,
                commandType: "checkpoint.capture",
                acceptedAt: now,
                effects: [],
                events: [
                  {
                    id: EventId.make(`event:completion-capture-completed-${ownership}`),
                    type: "run.updated",
                    threadId,
                    runId,
                    occurredAt: now,
                    payload: {
                      ...captureRun,
                      status: "completed",
                      completedAt: now,
                      checkpointId,
                    },
                  },
                ],
              });
            }
            const stored = yield* write(input);
            for (const { event } of stored) {
              if (event.type === "run.updated" && event.payload.id === runId) {
                committedParentRuns.push(event.payload);
              }
            }
            return stored;
          }),
        ),
      ),
      () => orchestrator.recoverDelegatedTasks,
      (spy) => Effect.sync(() => spy.mockRestore()),
    );
    assert.isTrue(captured);
    assert.equal(committedParentRuns.length, 1);
    const committedParentRun = committedParentRuns[0];
    assert.equal(committedParentRun?.status, "completed");
    assert.deepEqual(committedParentRun?.completedAt, now);
    assert.equal(committedParentRun?.checkpointId, checkpointId);
    assert.deepEqual(committedParentRun?.delegatedCompletion?.delivery?.taskIds, [child.taskId]);
    const finished = yield* orchestrator.getThreadProjection(threadId);
    const completed = finished.runs.find((run) => run.id === runId)!;
    assert.equal(completed.status, "completed");
    assert.deepEqual(completed.completedAt, now);
    assert.equal(completed.checkpointId, checkpointId);
    assert.deepEqual(completed.delegatedCompletion?.delivery?.taskIds, [child.taskId]);
    let wake = yield* requests.take;
    while (wake.delegatedCompletion?.parentRunId !== runId) wake = yield* requests.take;
    assert.equal(wake.delegatedCompletion?.parentRunId, runId);
    const delivery = completed.delegatedCompletion!.delivery!;
    if (ownership === "remote-disposed") {
      const thread = (yield* orchestrator.getThreadProjection(threadId)).thread;
      yield* sink.write({
        events: [
          {
            id: EventId.make("dispose-nested-owner"),
            type: "thread.metadata-updated",
            threadId,
            occurredAt: now,
            payload: {
              ...thread,
              remoteDelegations: thread.remoteDelegations!.map((row) => ({
                ...row,
                stage: "disposed" as const,
              })),
            },
          },
        ],
      });
    }
    const sent = yield* Effect.result(
      orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "agent",
        creationSource: "server",
        commandId: CommandId.make(`command:completion-capture-delivery-${ownership}`),
        threadId,
        messageId: delivery.messageId,
        text: "Child finished",
        attachments: [],
        delegatedCompletion: {
          parentRunId: runId,
          generation: delivery.generation,
          taskIds: delivery.taskIds,
        },
        dispatchMode: { type: "queue_after_active" },
      }),
    );
    if (ownership === "remote-disposed") {
      assert.equal(sent._tag, "Failure");
      assert.isFalse(
        (yield* orchestrator.getThreadProjection(threadId)).runs.some(
          (run) => run.userMessageId === delivery.messageId,
        ),
      );
      return;
    }
    assert.equal(sent._tag, "Success");
    const delivered = yield* orchestrator.getThreadProjection(threadId);
    const deliveryRun = delivered.runs.find((run) => run.userMessageId === delivery.messageId);
    assert.isDefined(deliveryRun);
    assert.notEqual(deliveryRun?.status, "queued");
    if (ownership === "local") assert.equal(deliveryRun?.delegatedTaskId, waiting.delegatedTaskId);
    else {
      assert.deepEqual(deliveryRun?.remoteDelegation, selector);
      assert.isUndefined(deliveryRun?.delegatedTaskId);
    }
  });

const retryPendingSiblingWake = () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:checkpoint-own-delivery");
    const originRunId = RunId.make("run:checkpoint-own-delivery:origin");
    const firstId = NodeId.make("node:checkpoint-own-delivery:first");
    const siblingId = NodeId.make("node:checkpoint-own-delivery:sibling");
    yield* seedParentWithTerminalTask({
      threadId,
      projectId: ProjectId.make("project:checkpoint-own-delivery"),
      runId: originRunId,
      rootNodeId: NodeId.make("node:checkpoint-own-delivery:root"),
      taskId: firstId,
      deliveryState: "claimed",
      deliveryTaskIds: [firstId],
      parentRunStatus: "completed",
      now,
    });
    const original = yield* orchestrator.getThreadProjection(threadId);
    const first = original.subagents.find((task) => task.id === firstId)!;
    const delivery = original.runs.find((run) => run.id === originRunId)!.delegatedCompletion!
      .delivery!;
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      createdBy: "agent",
      creationSource: "server",
      commandId: reconcileCommandId("checkpoint-own-delivery-wake"),
      threadId,
      messageId: delivery.messageId,
      text: "First result",
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      delegatedCompletion: {
        parentRunId: originRunId,
        generation: delivery.generation,
        taskIds: delivery.taskIds,
      },
    });
    const started = yield* orchestrator.getThreadProjection(threadId);
    const run = started.runs.find((candidate) => candidate.userMessageId === delivery.messageId)!;
    const scopeId = started.nodes.find((node) => node.id === run.rootNodeId)!.checkpointScopeId!;
    yield* outbox.cancelUnsettled({
      threadId,
      effectTypes: ["provider-turn.start"],
      reason: "The delivery turn already completed.",
    });
    const commandId = reconcileCommandId("checkpoint-own-delivery-finished");
    yield* sink.writeWithEffects({
      commandId,
      events: [
        {
          id: EventId.make("event:checkpoint-own-delivery:sibling"),
          type: "subagent.updated",
          threadId,
          runId: originRunId,
          nodeId: siblingId,
          occurredAt: now,
          payload: {
            ...first,
            id: siblingId,
            completionDelivery: { state: "pending", observedByRunId: null },
          },
        },
        {
          id: EventId.make("event:checkpoint-own-delivery:finished"),
          type: "run.updated",
          threadId,
          runId: run.id,
          occurredAt: now,
          payload: {
            ...run,
            status: "completed",
            startedAt: now,
            completedAt: now,
            checkpointId: CheckpointId.make("checkpoint:own-delivery"),
          },
        },
      ],
      effects: [
        {
          id: "effect:checkpoint-own-delivery",
          commandId,
          threadId,
          request: { type: "checkpoint.capture", runId: run.id, scopeId },
        },
      ],
    });
    using offer = vi
      .spyOn(requests, "offer")
      .mockImplementationOnce(() => Effect.die("successor wake offer failed"));
    const firstAttempt = yield* Effect.exit(
      orchestrator.recoverDelegatedTask(threadId, { completedRunId: run.id }),
    );
    assert.isTrue(Exit.isFailure(firstAttempt));
    const reserved = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
      (candidate) => candidate.id === originRunId,
    )!.delegatedCompletion!.delivery!;
    assert.deepEqual(reserved.taskIds, [siblingId]);
    yield* worker.drain();
    assert.lengthOf(offer.mock.calls, 2);
    const completed = yield* orchestrator.getThreadProjection(threadId);
    assert.equal(
      completed.subagents.find((task) => task.id === firstId)?.completionDelivery?.state,
      "delivered",
    );
    assert.equal(
      completed.subagents.find((task) => task.id === siblingId)?.completionDelivery?.state,
      "claimed",
    );
    assert.deepEqual(
      completed.runs.find((candidate) => candidate.id === originRunId)?.delegatedCompletion
        ?.delivery?.taskIds,
      [siblingId],
    );
    let wake = yield* requests.take;
    while (wake.threadId !== threadId) wake = yield* requests.take;
    assert.equal(wake.delegatedCompletion?.generation, delivery.generation + 1);
  });

it.layer(layerFollowupTest)("subagent follow-ups", (it) => {
  it.effect(
    "keeps an idle parent waiting until each finished task's wake is dispatched",
    waitForEachFinishedTaskWake,
  );
  it.effect(
    "a late unobserved read wakes a pending result without restarting",
    wakePendingTaskOnLateRead,
  );
  it.effect(
    "recovers a reserved delivery without loading conversation history",
    recoverReservedDelivery,
  );
  it.effect.each(keepOwnershipThroughNestedCheckpointWakeCases)(
    "keeps checkpoint completion and %s ownership through a nested wake",
    keepOwnershipThroughNestedCheckpointWake,
  );
  it.effect(
    "checkpoint retry releases a pending sibling after its wake offer failed",
    retryPendingSiblingWake,
  );
});
