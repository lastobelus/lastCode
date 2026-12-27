import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import {
  seedParentWithTerminalTask,
  seedRestartCancelledChild,
  reconcileCommandId,
} from "./DelegatedCompletionDelivery.fixtures.testkit.ts";
import { layerFollowupTest } from "./DelegatedCompletionDelivery.layers.testkit.ts";

const deliverCancelledFollowupBeforeStart = () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
    const takeWake = requests.take.pipe(
      Effect.map(({ request, release }) => {
        release();
        return request;
      }),
    );
    const now = yield* DateTime.now;
    const parentThreadId = ThreadId.make("thread:followup-cancelled-before-start");
    const projectId = ProjectId.make("project:followup-cancelled-before-start");
    const parentRunId = RunId.make("run:followup-cancelled-before-start");
    const rootNodeId = NodeId.make("node:followup-cancelled-before-start");
    yield* seedParentWithTerminalTask({
      threadId: parentThreadId,
      projectId,
      runId: parentRunId,
      rootNodeId,
      taskId: NodeId.make("node:seed-cancelled-before-start"),
      deliveryState: "acknowledged",
      now,
    });
    const child = yield* seedRestartCancelledChild({
      parentThreadId,
      projectId,
      parentRunId,
      rootNodeId,
      name: "followup-child-cancelled-before-start",
      completionWake: "always",
      continuationPending: false,
      runStatus: "completed",
      now,
    });
    yield* orchestrator.recoverDelegatedTasks;
    let firstWake = yield* takeWake;
    while (firstWake.threadId !== parentThreadId) firstWake = yield* takeWake;
    assert.equal(firstWake.delegatedCompletion?.parentRunId, parentRunId);
    yield* orchestrator.dispatch({
      type: "delegated_task.completion-delivery.acknowledge",
      commandId: CommandId.make("command:followup-ack-cancelled-before-start"),
      parentThreadId,
      taskId: child.taskId,
      observedByRunId: parentRunId,
    });
    const original = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
      (task) => task.id === child.taskId,
    )!;
    const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs.find(
      (run) => run.id === parentRunId,
    )!;
    yield* eventSink.write({
      commandId: reconcileCommandId("followup-parent-finished-cancelled-before-start"),
      events: [
        {
          id: EventId.make("event:followup-parent-finished-cancelled-before-start"),
          type: "run.updated",
          threadId: parentThreadId,
          runId: parentRunId,
          occurredAt: now,
          payload: { ...parentRun, status: "completed", completedAt: now },
        },
      ],
    });
    const messageId = MessageId.make("message:followup-cancelled-before-start");
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make("command:followup-unrelated-active"),
      threadId: child.childThreadId,
      messageId: MessageId.make("message:followup-unrelated-active"),
      text: "Unrelated active work.",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      createdBy: "agent",
      creationSource: "mcp",
      commandId: CommandId.make("command:followup-send-cancelled-before-start"),
      threadId: child.childThreadId,
      senderThreadId: parentThreadId,
      messageId,
      text: "Check the same work again.",
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
    });
    const childProjection = yield* orchestrator.getThreadProjection(child.childThreadId);
    const run = childProjection.runs.find((row) => row.userMessageId === messageId)!;
    assert.isDefined(run.delegatedTaskId);
    const workingParent = yield* orchestrator.getShellSnapshot();
    const backgroundTask = workingParent.threads
      .find((thread) => thread.id === parentThreadId)
      ?.pendingBackgroundTasks?.find((task) => task.kind === "subagent");
    assert.equal(backgroundTask?.childThreadId, child.childThreadId);
    assert.equal(run.status, "queued");
    assert.isNull(run.startedAt);
    const providerThread = childProjection.providerThreads.find(
      (thread) => thread.id === run.providerThreadId,
    )!;
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("event:followup-unrelated-background"),
          type: "provider-thread.updated",
          threadId: child.childThreadId,
          occurredAt: now,
          payload: {
            ...providerThread,
            pendingBackgroundTasks: [{ taskId: "unrelated-background", kind: "command" }],
          },
        },
      ],
    });
    yield* orchestrator.dispatch({
      type: "queued-run.cancel",
      commandId: CommandId.make("command:followup-cancel-queued"),
      threadId: child.childThreadId,
      runId: run.id,
    });
    assert.isNull(
      (yield* orchestrator.getThreadProjection(child.childThreadId)).runs.find(
        (row) => row.id === run.id,
      )?.startedAt,
    );
    yield* orchestrator.recoverDelegatedTasks;
    const finished = yield* orchestrator.getThreadProjection(parentThreadId);
    assert.deepEqual(
      finished.subagents.find((task) => task.id === child.taskId),
      original,
    );
    const followup = finished.subagents.find((task) => task.id === run.delegatedTaskId)!;
    assert.deepEqual(
      (yield* orchestrator.getThreadProjection(child.childThreadId)).providerThreads.find(
        (thread) => thread.id === run.providerThreadId,
      )?.pendingBackgroundTasks,
      [{ taskId: "unrelated-background", kind: "command" }],
    );
    assert.equal(followup.status, "cancelled");
    assert.equal(followup.completionDelivery?.state, "claimed");
    assert.isUndefined(followup.cancelledRunId);
    let wake = yield* takeWake;
    while (
      wake.threadId !== parentThreadId ||
      wake.delegatedCompletion?.messageId === firstWake.delegatedCompletion?.messageId
    ) {
      wake = yield* takeWake;
    }
    assert.equal(wake.delegatedCompletion?.parentRunId, parentRunId);
    assert.notEqual(wake.delegatedCompletion?.messageId, firstWake.delegatedCompletion?.messageId);
    assert.equal(
      finished.contextTransfers.filter(
        (transfer) =>
          transfer.type === "subagent_result" && transfer.sourceThreadId === child.childThreadId,
      ).length,
      2,
    );
    yield* orchestrator.recoverDelegatedTasks;
    const recovered = yield* orchestrator.getThreadProjection(parentThreadId);
    assert.equal(recovered.contextTransfers.length, finished.contextTransfers.length);
  });

it.layer(layerFollowupTest)("subagent follow-ups", (it) => {
  it.effect(
    "delivers a cancelled-before-start follow-up independently of the original task",
    deliverCancelledFollowupBeforeStart,
  );
});
