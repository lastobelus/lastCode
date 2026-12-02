import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as ServerSettings from "../serverSettings.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import { continueRestartedRun } from "./RestartContinuation.ts";
import {
  seedParentWithTerminalTask,
  seedRestartCancelledChild,
  runEvent,
  reconcileCommandId,
  parentProviderThreadId,
  delegateChild,
} from "./DelegatedCompletionDelivery.fixtures.testkit.ts";
import { driver, modelSelection, layerTest } from "./DelegatedCompletionDelivery.layers.testkit.ts";

type RestartChild = Effect.Success<ReturnType<typeof seedRestartCancelledChild>>;
type RestartParent = {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly runId: RunId;
  readonly rootNodeId: NodeId;
  readonly now: DateTime.Utc;
};

const queueRecoveredResultWithoutConversationHandoffCases = [
  { name: "releases", key: "", pendingBackgroundTasks: [], released: true },
  {
    name: "keeps while an unawaited background command runs",
    key: "-background",
    pendingBackgroundTasks: [{ taskId: "dev-server", kind: "command" as const }],
    released: false,
  },
];

const queueRecoveredResultWithoutConversationHandoff = ({
  key,
  pendingBackgroundTasks,
  released,
}: (typeof queueRecoveredResultWithoutConversationHandoffCases)[number]) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make(`thread:result-message${key}-parent`);
    const projectId = ProjectId.make(`project:result-message${key}`);
    const runId = RunId.make(`run:result-message${key}-parent`);
    const rootNodeId = NodeId.make(`node:result-message${key}-parent`);
    yield* seedParentWithTerminalTask({
      threadId,
      projectId,
      runId,
      rootNodeId,
      taskId: NodeId.make(`node:result-message${key}-seed`),
      deliveryState: "acknowledged",
      now,
    });
    const child = yield* seedRestartCancelledChild({
      parentThreadId: threadId,
      projectId,
      parentRunId: runId,
      rootNodeId,
      name: `result-message${key}-child`,
      completionWake: "always",
      continuationPending: false,
      runStatus: "completed",
      now,
    });
    const parent = yield* orchestrator.getThreadProjection(threadId);
    const childProjection = yield* orchestrator.getThreadProjection(child.childThreadId);
    const providerThreadId = ProviderThreadId.make(`provider-thread:result-message${key}-child`);
    yield* eventSink.write({
      commandId: CommandId.make(`command:result-message${key}-child-provider`),
      events: [
        {
          id: EventId.make(`event:result-message${key}-child-session`),
          type: "provider-session.attached",
          threadId: child.childThreadId,
          occurredAt: now,
          payload: {
            id: ProviderSessionId.make(`provider-session:result-message${key}-child`),
            driver,
            providerInstanceId: modelSelection.instanceId,
            status: "ready",
            cwd: "/repo",
            model: modelSelection.model,
            capabilities: {
              ...CodexProviderCapabilitiesV2,
              sessions: {
                ...CodexProviderCapabilitiesV2.sessions,
                supportsMultipleProviderThreadsPerSession: false,
              },
            },
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
        },
        {
          id: EventId.make(`event:result-message${key}-child-provider`),
          type: "provider-thread.updated",
          threadId: child.childThreadId,
          occurredAt: now,
          payload: {
            ...parent.providerThreads[0]!,
            id: providerThreadId,
            appThreadId: child.childThreadId,
            pendingBackgroundTasks,
          },
        },
        {
          id: EventId.make(`event:result-message${key}-child-run`),
          type: "run.updated",
          threadId: child.childThreadId,
          runId: child.childRunId,
          occurredAt: now,
          payload: { ...childProjection.runs[0]!, providerThreadId },
        },
      ],
    });

    yield* orchestrator.recoverDelegatedTasks;
    const recovered = yield* orchestrator.getThreadProjection(threadId);
    const task = recovered.subagents.find((candidate) => candidate.id === child.taskId)!;
    assert.equal(task.status, "completed");
    assert.isNotNull(task.result);
    assert.isEmpty(recovered.contextHandoffs);
    assert.equal(recovered.contextTransfers.length, 1);
    // A one-process-per-thread child releases its process once its result is recorded,
    // unless background work it did not await would die with it.
    assert.equal(
      (yield* orchestrator.getThreadProjection(child.childThreadId)).providerSessions.length,
      released ? 0 : 1,
    );

    const delivery = recovered.runs.find((candidate) => candidate.id === runId)!
      .delegatedCompletion!.delivery!;
    const messageId = delivery.messageId;
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`command:result-message${key}-delivery`),
      threadId,
      messageId,
      text: "Delegated task finished.",
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
      delegatedCompletion: {
        parentRunId: runId,
        generation: delivery.generation,
        taskIds: [child.taskId],
      },
    });
    const queued = yield* orchestrator.getThreadProjection(threadId);
    assert.include(
      queued.messages.find((message) => message.id === messageId)?.text ?? "",
      task.result!,
    );
  });

const holdRestartCancelledChildForContinuation = () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:restart-parent");
    const projectId = ProjectId.make("project:restart-parent");
    const runId = RunId.make("run:restart-parent");
    const rootNodeId = NodeId.make("node:restart-parent-root");
    yield* seedParentWithTerminalTask({
      threadId,
      projectId,
      runId,
      rootNodeId,
      taskId: NodeId.make("node:restart-parent-settled"),
      deliveryState: "delivered",
      now,
    });
    const child = (
      name: string,
      continuationPending: boolean,
      runStatus?: "cancelled" | "completed",
    ) =>
      seedRestartCancelledChild({
        parentThreadId: threadId,
        projectId,
        parentRunId: runId,
        rootNodeId,
        name,
        completionWake: "always",
        continuationPending,
        ...(runStatus === undefined ? {} : { runStatus }),
        now,
      });
    const resumed = yield* child("restart-resumed-child", true);
    const stopped = yield* child("restart-stopped-child", false);
    const backgrounded = yield* child("restart-backgrounded-child", true, "completed");
    const recut = yield* child("restart-recut-child", false);
    yield* seedRecutContinuation(recut, now);

    yield* orchestrator.recoverDelegatedTasks;

    const recovered = yield* orchestrator.getThreadProjection(threadId);
    const task = (id: NodeId) => recovered.subagents.find((row) => row.id === id);
    assert.equal(task(stopped.taskId)?.status, "cancelled");
    assert.equal(task(stopped.taskId)?.completionDelivery?.state, "claimed");
    assert.equal(task(resumed.taskId)?.status, "running");
    assert.isNull(task(resumed.taskId)?.result ?? null);
    assert.equal(task(backgrounded.taskId)?.status, "running");
    assert.isNull(task(backgrounded.taskId)?.result ?? null);
    assert.equal(task(recut.taskId)?.status, "running");
    assert.isTrue(yield* orchestrator.delegatedTaskResultPending(recut.childThreadId));
    assert.isTrue(yield* orchestrator.delegatedTaskResultPending(resumed.childThreadId));
    assert.isFalse(yield* orchestrator.delegatedTaskResultPending(stopped.childThreadId));
    yield* orchestrator.recoverDelegatedTask(recut.childThreadId, {
      sourceRunId: recut.childRunId,
    });
    const replayed = yield* orchestrator.getThreadProjection(threadId);
    assert.equal(replayed.subagents.find((row) => row.id === recut.taskId)?.status, "running");
    yield* eventSink.write({
      commandId: CommandId.make("command:restart-stopped-child:resumed"),
      events: [
        runEvent({
          threadId: stopped.childThreadId,
          runId: RunId.make("run:restart-stopped-child:2"),
          ordinal: 2,
          status: "running",
          now,
        }),
      ],
    });
    assert.isTrue(yield* orchestrator.delegatedTaskResultPending(stopped.childThreadId));
    assert.isFalse(
      recovered.contextTransfers.some(
        (transfer) => transfer.sourceThreadId === resumed.childThreadId,
      ),
    );

    yield* finishResumedChild(threadId, resumed, now);
  });

const settleChildWhoseContinuationDeclines = () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:restart-declined-parent");
    const projectId = ProjectId.make("project:restart-declined-parent");
    const runId = RunId.make("run:restart-declined-parent");
    const rootNodeId = NodeId.make("node:restart-declined-parent-root");
    yield* seedParentWithTerminalTask({
      threadId,
      projectId,
      runId,
      rootNodeId,
      taskId: NodeId.make("node:restart-declined-parent-settled"),
      deliveryState: "delivered",
      now,
    });
    const child = yield* seedRestartCancelledChild({
      parentThreadId: threadId,
      projectId,
      parentRunId: runId,
      rootNodeId,
      name: "restart-declined-child",
      completionWake: "always",
      continuationPending: true,
      now,
    });
    yield* orchestrator.recoverDelegatedTasks;
    const held = yield* orchestrator.getThreadProjection(threadId);
    assert.equal(held.subagents.find((row) => row.id === child.taskId)?.status, "running");

    yield* continueRestartedRun({
      threadId: child.childThreadId,
      sourceRunId: child.childRunId,
    }).pipe(Effect.provide(ServerSettings.layerTest({ continueThreadsAfterServerUpdate: false })));

    const settled = yield* orchestrator.getThreadProjection(threadId);
    const task = settled.subagents.find((row) => row.id === child.taskId);
    assert.equal(task?.status, "cancelled");
    assert.equal(task?.completionDelivery?.state, "claimed");

    yield* skipContinuationAfterParentStop({ threadId, projectId, runId, rootNodeId, now });
  });

const reportInterruptedChildMonitor = () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:restart-monitor-parent");
    const projectId = ProjectId.make("project:restart-monitor-parent");
    const runId = RunId.make("run:restart-monitor-parent");
    const rootNodeId = NodeId.make("node:restart-monitor-parent-root");
    yield* seedParentWithTerminalTask({
      threadId,
      projectId,
      runId,
      rootNodeId,
      taskId: NodeId.make("node:restart-monitor-parent-settled"),
      deliveryState: "delivered",
      now,
    });
    const child = yield* seedRestartCancelledChild({
      parentThreadId: threadId,
      projectId,
      parentRunId: runId,
      rootNodeId,
      name: "restart-monitor-child",
      completionWake: "always",
      continuationPending: true,
      runStatus: "completed",
      lostWork: [{ kind: "monitor", label: "Gate attempt 9", awaited: true }],
      now,
    });
    yield* orchestrator.recoverDelegatedTasks;
    const held = yield* orchestrator.getThreadProjection(threadId);
    assert.equal(held.subagents.find((row) => row.id === child.taskId)?.status, "running");

    yield* continueRestartedRun({
      threadId: child.childThreadId,
      sourceRunId: child.childRunId,
    }).pipe(Effect.provide(ServerSettings.layerTest({ continueThreadsAfterServerUpdate: false })));

    const settled = yield* orchestrator.getThreadProjection(threadId);
    const task = settled.subagents.find((row) => row.id === child.taskId);
    assert.equal(task?.status, "interrupted");
    assert.equal(task?.result, "Child task ended with status interrupted.");
    assert.equal(task?.completionDelivery?.state, "claimed");
  });

// Background launches report their command finished at once; only the roster tracks the work.
const seedStoppedChild = (
  parent: RestartParent & { stoppedAt: DateTime.Utc },
  name: string,
  parentStopped: boolean,
  reachedTurn: boolean,
) =>
  Effect.gen(function* () {
    const { threadId, projectId, runId, rootNodeId, now, stoppedAt } = parent;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const child = yield* seedRestartCancelledChild({
      parentThreadId: threadId,
      projectId,
      parentRunId: runId,
      rootNodeId,
      name,
      completionWake: "always",
      continuationPending: false,
      runStatus: "completed",
      now,
    });
    const item = {
      threadId: child.childThreadId,
      runId: child.childRunId,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
    };
    const scope = {
      type: "turn-item.updated" as const,
      threadId: child.childThreadId,
      runId: child.childRunId,
      providerInstanceId: modelSelection.instanceId,
    };
    yield* eventSink.write({
      commandId: CommandId.make(`command:${name}:stop`),
      events: [
        {
          ...scope,
          id: EventId.make(`event:${name}:command`),
          occurredAt: now,
          payload: {
            ...item,
            id: TurnItemId.make(`turn-item:${name}:command`),
            type: "command_execution",
            ordinal: 1,
            status: "completed",
            title: "Run build",
            input: "./build.sh",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
          },
        },
        {
          ...scope,
          id: EventId.make(`event:${name}:interrupt-request`),
          occurredAt: stoppedAt,
          payload: {
            ...item,
            id: TurnItemId.make(`turn-item:${name}:interrupt-request`),
            // Stop interrupting background work names its provider turn; an idle run's marker does not.
            providerTurnId: reachedTurn ? ProviderTurnId.make(`provider-turn:${name}`) : null,
            type: "run_interrupt_request",
            ordinal: 2,
            status: "completed",
            title: "Interrupt requested",
            startedAt: stoppedAt,
            completedAt: stoppedAt,
            updatedAt: stoppedAt,
            message: "Stopped by user",
          },
        },
      ],
    });
    if (parentStopped) {
      const task = (yield* orchestrator.getThreadProjection(threadId)).subagents.find(
        (row) => row.id === child.taskId,
      )!;
      yield* eventSink.write({
        commandId: CommandId.make(`command:${name}:parent-stop`),
        events: [
          {
            id: EventId.make(`event:${name}:disposed`),
            type: "subagent.updated",
            threadId,
            runId,
            nodeId: task.id,
            driver,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: stoppedAt,
            payload: {
              ...task,
              completionDelivery: { state: "disposed", observedByRunId: null },
              updatedAt: stoppedAt,
            },
          },
        ],
      });
    }
    return child;
  });

const reportChildStoppedByParent = () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const now = yield* DateTime.now;
    const stoppedAt = DateTime.add(now, { seconds: 10 });
    const threadId = ThreadId.make("thread:stop-background-parent");
    const projectId = ProjectId.make("project:stop-background-parent");
    const runId = RunId.make("run:stop-background-parent");
    const rootNodeId = NodeId.make("node:stop-background-parent-root");
    yield* seedParentWithTerminalTask({
      threadId,
      projectId,
      runId,
      rootNodeId,
      taskId: NodeId.make("node:stop-background-parent-settled"),
      deliveryState: "delivered",
      now,
    });
    const parent = { threadId, projectId, runId, rootNodeId, now, stoppedAt };
    const cut = yield* seedStoppedChild(parent, "stop-background-cut", true, true);
    const idle = yield* seedStoppedChild(parent, "stop-background-idle", true, false);
    const finished = yield* seedStoppedChild(parent, "stop-background-finished", false, true);

    yield* orchestrator.recoverDelegatedTasks;

    const settled = yield* orchestrator.getThreadProjection(threadId);
    const statusOf = (taskId: NodeId) => settled.subagents.find((row) => row.id === taskId)?.status;
    assert.equal(statusOf(cut.taskId), "interrupted");
    assert.equal(statusOf(idle.taskId), "completed");
    assert.equal(statusOf(finished.taskId), "completed");
  });

const seedCutCompletionDelivery = (now: DateTime.Utc, name: string, continuationPending: boolean) =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const threadId = ThreadId.make(`thread:${name}`);
    const runId = RunId.make(`run:${name}`);
    const taskId = NodeId.make(`node:${name}-task`);
    const messageId = MessageId.make(`message:delegated-delivery:${threadId}`);
    const deliveryRunId = RunId.make(`run:${name}:delivery`);
    yield* seedParentWithTerminalTask({
      threadId,
      projectId: ProjectId.make(`project:${name}`),
      runId,
      rootNodeId: NodeId.make(`node:${name}-root`),
      taskId,
      deliveryState: "claimed",
      completionWake: "always",
      deliveryTaskIds: [taskId],
      now,
    });
    yield* eventSink.writeWithEffects({
      commandId: reconcileCommandId(name),
      events: [
        {
          id: EventId.make(`event:${name}:delivery-message`),
          type: "message.updated",
          threadId,
          runId: deliveryRunId,
          occurredAt: now,
          payload: {
            id: messageId,
            threadId,
            runId: deliveryRunId,
            nodeId: null,
            role: "user",
            text: `Delegated task ${taskId} reached a terminal state.`,
            attachments: [],
            streaming: false,
            createdBy: "agent",
            creationSource: "server",
            createdAt: now,
            updatedAt: now,
            delegatedCompletion: { parentRunId: runId, generation: 1, taskIds: [taskId] },
          },
        },
        runEvent({
          threadId,
          runId: deliveryRunId,
          ordinal: 2,
          status: "cancelled",
          now,
          providerThreadId: parentProviderThreadId(threadId),
          userMessageId: messageId,
        }),
      ],
      effects: continuationPending
        ? [
            {
              id: `effect:restart-continuation:${deliveryRunId}`,
              commandId: reconcileCommandId(name),
              threadId,
              request: { type: "provider-runtime.continue", sourceRunId: deliveryRunId },
            },
          ]
        : [],
    });
    return { threadId, runId, taskId };
  });

const reofferCutDeliveryAfterResuming = () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const now = yield* DateTime.now;
    const cut = yield* seedCutCompletionDelivery(now, "delivery-cut", false);
    const resumed = yield* seedCutCompletionDelivery(now, "delivery-resumed", true);

    yield* orchestrator.recoverDelegatedTasks;

    for (const seeded of [cut, resumed]) {
      const projection = yield* orchestrator.getThreadProjection(seeded.threadId);
      assert.deepEqual(
        projection.subagents.find((row) => row.id === seeded.taskId)?.completionDelivery?.state,
        "claimed",
      );
      const delivery = projection.runs.find((row) => row.id === seeded.runId)?.delegatedCompletion
        ?.delivery;
      assert.equal(delivery?.generation, 2);
      assert.deepEqual(delivery?.taskIds, [seeded.taskId]);
    }
  });

const recoverUnpublishedDisposedFailure = () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:unpublished-failure-parent");
    const projectId = ProjectId.make("project:unpublished-failure-parent");
    const runId = RunId.make("run:unpublished-failure-parent");
    const rootNodeId = NodeId.make("node:unpublished-failure-parent-root");
    yield* seedParentWithTerminalTask({
      threadId,
      projectId,
      runId,
      rootNodeId,
      taskId: NodeId.make("node:unpublished-failure-parent-settled"),
      deliveryState: "delivered",
      now,
    });
    const child = yield* seedRestartCancelledChild({
      parentThreadId: threadId,
      projectId,
      parentRunId: runId,
      rootNodeId,
      name: "unpublished-failure-child",
      completionWake: "always",
      continuationPending: false,
      now,
    });
    // Skip the live terminal listener to model a committed failure whose
    // publication was interrupted. task_cancel then disposed its delivery.
    yield* eventSink.write({
      commandId: reconcileCommandId("unpublished-failure"),
      events: [
        runEvent({
          threadId: child.childThreadId,
          runId: child.childRunId,
          ordinal: 1,
          status: "failed",
          now,
        }),
      ],
    });
    yield* orchestrator.dispatch({
      type: "delegated_task.completion-delivery.dispose",
      commandId: CommandId.make("command:unpublished-failure-dispose"),
      parentThreadId: threadId,
      taskId: child.taskId,
    });
    yield* orchestrator.recoverDelegatedTasks;
    const recovered = yield* orchestrator.getThreadProjection(threadId);
    const task = recovered.subagents.find((row) => row.id === child.taskId);
    assert.equal(task?.status, "failed");
    assert.equal(task?.result, "Child task ended with status failed.");
    assert.equal(task?.completionDelivery?.state, "disposed");
    assert.lengthOf(recovered.runs, 1);
    assert.lengthOf(
      recovered.contextTransfers.filter((transfer) => transfer.type === "subagent_result"),
      1,
    );
    yield* orchestrator.recoverDelegatedTasks;
    assert.deepEqual(yield* orchestrator.getThreadProjection(threadId), recovered);
  });

const wakeSettledOnlyResultAlongsideContinuationCases = [false, true];

const wakeSettledOnlyResultAlongsideContinuation = (
  runningContinuation: (typeof wakeSettledOnlyResultAlongsideContinuationCases)[number],
) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const suffix = runningContinuation ? "running" : "idle";
    const threadId = ThreadId.make(`thread:settled-only-restart-${suffix}`);
    const projectId = ProjectId.make(`project:settled-only-restart-${suffix}`);
    const runId = RunId.make(`run:settled-only-restart-${suffix}`);
    const rootNodeId = NodeId.make(`node:settled-only-restart-root-${suffix}`);
    yield* seedParentWithTerminalTask({
      threadId,
      projectId,
      runId,
      rootNodeId,
      taskId: NodeId.make(`node:settled-only-restart-settled-${suffix}`),
      deliveryState: "delivered",
      now,
    });
    yield* eventSink.write({
      commandId: reconcileCommandId(`settled-only-restart-${suffix}`),
      events: [
        runEvent({
          threadId,
          runId,
          ordinal: 1,
          status: "cancelled",
          now,
          providerThreadId: parentProviderThreadId(threadId),
          userMessageId: MessageId.make(`message:seed-user:${threadId}`),
          delegatedCompletion: { disposition: "open", nextGeneration: 2, delivery: null },
        }),
        ...(runningContinuation
          ? [
              runEvent({
                threadId,
                runId: RunId.make(`run:settled-only-restart:continuation-${suffix}`),
                ordinal: 2,
                status: "running",
                now,
                providerThreadId: parentProviderThreadId(threadId),
              }),
            ]
          : []),
      ],
    });
    const child = yield* seedRestartCancelledChild({
      parentThreadId: threadId,
      projectId,
      parentRunId: runId,
      rootNodeId,
      name: `settled-only-restart-child-${suffix}`,
      completionWake: "settled_only",
      continuationPending: false,
      now,
    });

    yield* orchestrator.dispatch({
      type: "delegated_task.completion-delivery.acknowledge",
      commandId: CommandId.make(`command:settled-only-late-read-${suffix}`),
      parentThreadId: threadId,
      taskId: child.taskId,
      observedByRunId: null,
    });
    yield* orchestrator.recoverDelegatedTasks;

    const projection = yield* orchestrator.getThreadProjection(threadId);
    assert.equal(
      projection.subagents.find((row) => row.id === child.taskId)?.completionDelivery?.state,
      "claimed",
    );
    assert.deepEqual(
      projection.runs.find((row) => row.id === runId)?.delegatedCompletion?.delivery?.taskIds,
      [child.taskId],
    );
  });

const finalizeChildAfterOutstandingWorkSettlesCases = [
  "a background command",
  "a nested subagent",
] as const;

const finalizeChildAfterOutstandingWorkSettles = (
  blocker: (typeof finalizeChildAfterOutstandingWorkSettlesCases)[number],
) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const key = blocker === "a background command" ? "command" : "nested";
    const threadId = ThreadId.make(`late-settle-parent-${key}`);
    const runId = RunId.make(`late-settle-parent-run-${key}`);
    const rootNodeId = NodeId.make(`late-settle-parent-root-${key}`);
    yield* seedParentWithTerminalTask({
      threadId,
      projectId: ProjectId.make(`late-settle-project-${key}`),
      runId,
      rootNodeId,
      taskId: NodeId.make(`late-settle-seed-task-${key}`),
      deliveryState: "acknowledged",
      now,
    });
    const delegate = (name: string) =>
      delegateChild({
        threadId,
        projectId: ProjectId.make(`late-settle-project-${key}`),
        runId,
        rootNodeId,
        name: `late-settle-${key}-${name}`,
        now,
      });
    const settled = (taskId: NodeId, afterSequence: number) =>
      sink.stream({ afterSequence, eventType: "subagent.updated" }).pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === "subagent.updated" &&
            stored.event.payload.id === taskId &&
            stored.event.payload.status === "completed",
        ),
        Stream.take(1),
        Stream.runDrain,
      );
    const blocked = yield* delegate("blocked");
    const barrier = yield* delegate("barrier");
    const providerThread = {
      id: ProviderThreadId.make(`provider-thread:late-settle-child-${key}`),
      driver,
      providerInstanceId: modelSelection.instanceId,
      providerSessionId: null,
      appThreadId: blocked.childThreadId,
      ownerNodeId: null,
      nativeThreadRef: null,
      nativeConversationHeadRef: null,
      status: "idle" as const,
      firstRunOrdinal: 1,
      lastRunOrdinal: 1,
      handoffIds: [],
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
    };
    const nested = {
      id: NodeId.make(`late-settle-nested-${key}`),
      threadId: blocked.childThreadId,
      runId: blocked.run.id,
      parentNodeId: NodeId.make(`late-settle-child-root-${key}`),
      origin: "provider_native" as const,
      createdBy: "agent" as const,
      driver,
      providerInstanceId: modelSelection.instanceId,
      providerThreadId: null,
      childThreadId: null,
      nativeTaskRef: null,
      prompt: "Nested work",
      title: null,
      model: null,
      status: "running" as const,
      result: null,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
    };
    const blockerEvent = (open: boolean) =>
      blocker === "a background command"
        ? {
            id: EventId.make(`event:late-settle-roster-${key}-${open}`),
            type: "provider-thread.updated" as const,
            threadId: blocked.childThreadId,
            driver,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: now,
            payload: {
              ...providerThread,
              pendingBackgroundTasks: [
                ...(open
                  ? [{ taskId: "sleep-900", kind: "command" as const, awaited: true as const }]
                  : []),
                { taskId: "log-watcher", kind: "monitor" as const },
              ],
            },
          }
        : {
            id: EventId.make(`event:late-settle-nested-${key}-${open}`),
            type: "subagent.updated" as const,
            threadId: blocked.childThreadId,
            runId: blocked.run.id,
            nodeId: nested.id,
            driver,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: now,
            payload: open
              ? nested
              : { ...nested, status: "completed" as const, result: "done", completedAt: now },
          };
    const ended = (child: typeof blocked) => ({
      ...runEvent({
        threadId: child.childThreadId,
        runId: child.run.id,
        ordinal: child.run.ordinal,
        status: "completed",
        now,
      }),
      payload: { ...child.run, status: "completed" as const, startedAt: now, completedAt: now },
    });

    const beforeEnd = yield* sink.latestSequence();
    yield* sink.write({ events: [blockerEvent(true)] });
    yield* sink.write({ events: [ended(blocked)] });
    yield* sink.write({ events: [ended(barrier)] });
    // Run updates are handled in order, so the barrier settling means the blocked child's
    // run end was handled too, while its work still ran.
    yield* settled(barrier.task.id, beforeEnd);
    assert.equal(
      (yield* orchestrator.getThreadProjection(threadId)).subagents.find(
        (task) => task.id === blocked.task.id,
      )?.status,
      "running",
    );

    const beforeSettle = yield* sink.latestSequence();
    yield* sink.write({ events: [blockerEvent(false)] });
    yield* settled(blocked.task.id, beforeSettle);
    const finished = (yield* orchestrator.getThreadProjection(threadId)).subagents.find(
      (task) => task.id === blocked.task.id,
    );
    assert.equal(finished?.status, "completed");
    assert.notEqual(finished?.completionDelivery?.state, "disposed");
  });

const seedRecutContinuation = (recut: RestartChild, now: DateTime.Utc) =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const recutContinuationId = RunId.make("run:restart-recut-child:2");
    const recutCommandId = CommandId.make("command:restart-recut-child:reconcile");
    const recutRun = runEvent({
      threadId: recut.childThreadId,
      runId: recutContinuationId,
      ordinal: 2,
      status: "cancelled",
      now,
    });
    yield* eventSink.writeWithEffects({
      commandId: recutCommandId,
      events: [
        {
          ...recutRun,
          payload: {
            ...recutRun.payload,
            startedAt: null,
            restartContinuationOfRunId: recut.childRunId,
          },
        },
      ],
      effects: [
        {
          id: `effect:restart-continuation:${recutContinuationId}`,
          commandId: recutCommandId,
          threadId: recut.childThreadId,
          request: { type: "provider-runtime.continue", sourceRunId: recutContinuationId },
        },
      ],
    });
  });

const finishResumedChild = (threadId: ThreadId, resumed: RestartChild, now: DateTime.Utc) =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const afterSequence = yield* eventSink.latestSequence();
    const continuationRunId = RunId.make("run:restart-resumed-child:2");
    yield* eventSink.write({
      commandId: CommandId.make("command:restart-resumed-child:completed"),
      events: [
        {
          id: EventId.make("event:restart-resumed-child:result"),
          type: "message.updated",
          threadId: resumed.childThreadId,
          runId: continuationRunId,
          occurredAt: now,
          payload: {
            id: MessageId.make("message:restart-resumed-child:result"),
            threadId: resumed.childThreadId,
            runId: continuationRunId,
            nodeId: null,
            role: "assistant",
            text: "Finished after the restart.",
            attachments: [],
            streaming: false,
            createdBy: "agent",
            creationSource: "server",
            createdAt: now,
            updatedAt: now,
          },
        },
        runEvent({
          threadId: resumed.childThreadId,
          runId: continuationRunId,
          ordinal: 2,
          status: "completed",
          now,
        }),
      ],
    });
    const settled = yield* eventSink.stream({ afterSequence, eventType: "subagent.updated" }).pipe(
      Stream.filter(
        (stored) =>
          stored.event.type === "subagent.updated" && stored.event.payload.id === resumed.taskId,
      ),
      Stream.take(1),
      Stream.runHead,
    );
    assert.isTrue(settled._tag === "Some");
    const finished = yield* orchestrator.getThreadProjection(threadId);
    const finishedTask = finished.subagents.find((row) => row.id === resumed.taskId);
    assert.equal(finishedTask?.status, "completed");
    assert.equal(finishedTask?.result, "Finished after the restart.");
  });

const skipContinuationAfterParentStop = (parent: RestartParent) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const { threadId, projectId, runId, rootNodeId, now } = parent;
    // The parent's Stop committed, but the restart cut the effect that stops its children.
    const stoppedChild = yield* seedRestartCancelledChild({
      parentThreadId: threadId,
      projectId,
      parentRunId: runId,
      rootNodeId,
      name: "restart-parent-stopped-child",
      completionWake: "always",
      continuationPending: true,
      now,
    });
    yield* (yield* EventSink.EventSinkV2).write({
      commandId: CommandId.make("command:restart-declined-parent:stop"),
      events: [
        {
          id: EventId.make("event:restart-declined-parent:interrupt-request"),
          type: "turn-item.updated",
          threadId,
          runId,
          nodeId: rootNodeId,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: now,
          payload: {
            id: TurnItemId.make("turn-item:restart-declined-parent:interrupt-request"),
            type: "run_interrupt_request",
            threadId,
            runId,
            nodeId: rootNodeId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 90,
            status: "completed",
            title: "Interrupt requested",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            message: "Stopped by user",
          },
        },
      ],
    });
    yield* continueRestartedRun({
      threadId: stoppedChild.childThreadId,
      sourceRunId: stoppedChild.childRunId,
    }).pipe(Effect.provide(ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true })));
    const afterStop = yield* orchestrator.getThreadProjection(threadId);
    assert.equal(
      afterStop.subagents.find((row) => row.id === stoppedChild.taskId)?.status,
      "cancelled",
    );
    assert.deepEqual(
      (yield* orchestrator.getThreadProjection(stoppedChild.childThreadId)).runs.map(
        (run) => run.id,
      ),
      [stoppedChild.childRunId],
    );
  });

it.layer(layerTest)("delegated tasks across a server restart", (it) => {
  it.effect.each(queueRecoveredResultWithoutConversationHandoffCases)(
    "queues a child result without creating a provider history handoff and $name its process",
    queueRecoveredResultWithoutConversationHandoff,
  );
  it.effect(
    "holds a restart-cancelled child for its continuation's result",
    holdRestartCancelledChildForContinuation,
  );
  it.effect(
    "settles a restart-cancelled child whose continuation declines to start",
    settleChildWhoseContinuationDeclines,
  );
  it.effect(
    "reports a child whose monitor the restart cut as interrupted, not completed",
    reportInterruptedChildMonitor,
  );
  it.effect("reports a child its parent's Stop reached as interrupted", reportChildStoppedByParent);
  it.effect(
    "re-offers a cut delivery even when a continuation resumes its turn",
    reofferCutDeliveryAfterResuming,
  );
  it.effect(
    "recovers an unpublished child failure after its completion delivery was disposed",
    recoverUnpublishedDisposedFailure,
  );
  it.effect.each(wakeSettledOnlyResultAlongsideContinuationCases)(
    "wakes the parent for a settled_only result with a running continuation: %s",
    wakeSettledOnlyResultAlongsideContinuation,
  );
  it.effect.each(finalizeChildAfterOutstandingWorkSettlesCases)(
    "finalizes a child whose run ended before %s settled",
    finalizeChildAfterOutstandingWorkSettles,
  );
});
