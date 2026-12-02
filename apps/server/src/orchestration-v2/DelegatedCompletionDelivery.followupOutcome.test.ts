import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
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

const outcomes = [
  "completed",
  "failed",
  "interrupted",
  "restarted",
  "stopped",
  "overlapping",
  "after-cancel",
  "cancelled",
  "cancelled-before-start",
] as const;

const deliverIndependentFollowupOutcome = (outcome: (typeof outcomes)[number]) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
    const now = yield* DateTime.now;
    const parentThreadId = ThreadId.make(`thread:followup-${outcome}`);
    const projectId = ProjectId.make(`project:followup-${outcome}`);
    const parentRunId = RunId.make(`run:followup-${outcome}`);
    const rootNodeId = NodeId.make(`node:followup-${outcome}`);
    yield* seedParentWithTerminalTask({
      threadId: parentThreadId,
      projectId,
      runId: parentRunId,
      rootNodeId,
      taskId: NodeId.make(`node:seed-${outcome}`),
      deliveryState: "acknowledged",
      now,
    });
    const child = yield* seedRestartCancelledChild({
      parentThreadId,
      projectId,
      parentRunId,
      rootNodeId,
      name: `followup-child-${outcome}`,
      completionWake: "always",
      continuationPending: false,
      runStatus: "completed",
      now,
    });
    yield* orchestrator.recoverDelegatedTasks;
    let firstWake = yield* requests.take;
    while (firstWake.threadId !== parentThreadId) firstWake = yield* requests.take;
    assert.equal(firstWake.delegatedCompletion?.parentRunId, parentRunId);
    yield* orchestrator.dispatch({
      type: "delegated_task.completion-delivery.acknowledge",
      commandId: CommandId.make(`command:followup-ack-${outcome}`),
      parentThreadId,
      taskId: child.taskId,
      observedByRunId: parentRunId,
    });
    if (outcome === "after-cancel") {
      // A follow-up is its own task, even after task_cancel reached the original.
      const settled = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
        (task) => task.id === child.taskId,
      )!;
      // The follow-up starts in the same millisecond the cancel was recorded.
      yield* eventSink.write({
        commandId: reconcileCommandId("followup-original-cancelled"),
        events: [
          {
            id: EventId.make("event:followup-original-cancelled"),
            type: "subagent.updated",
            threadId: parentThreadId,
            nodeId: settled.id,
            occurredAt: now,
            payload: { ...settled, cancelledRunId: child.childRunId },
          },
        ],
      });
    }
    const original = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
      (task) => task.id === child.taskId,
    )!;
    const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs.find(
      (run) => run.id === parentRunId,
    )!;
    yield* eventSink.write({
      commandId: reconcileCommandId(`followup-parent-finished-${outcome}`),
      events: [
        {
          id: EventId.make(`event:followup-parent-finished-${outcome}`),
          type: "run.updated",
          threadId: parentThreadId,
          runId: parentRunId,
          occurredAt: now,
          payload: { ...parentRun, status: "completed", completedAt: now },
        },
      ],
    });
    const messageId = MessageId.make(`message:followup-${outcome}`);
    if (outcome === "cancelled-before-start") {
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
    }
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      createdBy: outcome === "failed" ? "user" : "agent",
      creationSource: outcome === "failed" ? "web" : "mcp",
      commandId: CommandId.make(`command:followup-send-${outcome}`),
      threadId: child.childThreadId,
      // `t3 thread send` and unscoped MCP sessions carry no sender thread.
      ...(outcome === "completed" ? {} : { senderThreadId: parentThreadId }),
      messageId,
      text: "Check the same work again.",
      attachments: [],
      dispatchMode: {
        type: outcome === "cancelled-before-start" ? "queue_after_active" : "start_immediately",
      },
    });
    const childProjection = yield* orchestrator.getThreadProjection(child.childThreadId);
    let run = childProjection.runs.find((row) => row.userMessageId === messageId)!;
    assert.isDefined(run.delegatedTaskId);
    const workingParent = yield* orchestrator.getShellSnapshot();
    const backgroundTask = workingParent.threads
      .find((thread) => thread.id === parentThreadId)
      ?.pendingBackgroundTasks?.find((task) => task.kind === "subagent");
    assert.equal(backgroundTask?.childThreadId, child.childThreadId);
    if (outcome === "overlapping") {
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "agent",
        creationSource: "mcp",
        commandId: CommandId.make("command:overlapping-followup"),
        threadId: child.childThreadId,
        senderThreadId: parentThreadId,
        messageId: MessageId.make("message:overlapping-followup"),
        text: "Keep working on another follow-up.",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
      });
    }
    if (outcome === "restarted") {
      const cut = { ...run, status: "cancelled" as const, startedAt: now, completedAt: now };
      yield* eventSink.writeWithEffects({
        commandId: reconcileCommandId("followup-restart-cut"),
        events: [
          {
            id: EventId.make("event:followup-restart-cut"),
            type: "run.updated",
            threadId: child.childThreadId,
            runId: run.id,
            occurredAt: now,
            payload: cut,
          },
        ],
        effects: [
          {
            id: `effect:restart-continuation:${run.id}`,
            commandId: reconcileCommandId("followup-restart-cut"),
            threadId: child.childThreadId,
            request: { type: "provider-runtime.continue", sourceRunId: run.id },
          },
        ],
      });
      yield* orchestrator.recoverDelegatedTasks;
      assert.isNull(
        (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
          (task) => task.id === run.delegatedTaskId,
        )!.result,
      );
      const continuationMessageId = MessageId.make("message:followup-restart-continuation");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "agent",
        creationSource: "server",
        commandId: CommandId.make("command:followup-restart-continuation"),
        threadId: child.childThreadId,
        restartContinuationOfRunId: run.id,
        messageId: continuationMessageId,
        text: "Continue where you left off.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      const continuation = (yield* orchestrator.getThreadProjection(child.childThreadId)).runs.find(
        (row) => row.userMessageId === continuationMessageId,
      )!;
      assert.equal(continuation.delegatedTaskId, run.delegatedTaskId);
      run = continuation;
    }
    if (outcome === "stopped") {
      yield* orchestrator.dispatch({
        type: "thread.stop",
        threadId: parentThreadId,
        commandId: CommandId.make(`command:followup-stop-${outcome}`),
      });
    }
    if (outcome === "cancelled") {
      // task_cancel reaches the follow-up after its turn ended, while background work runs.
      yield* eventSink.write({
        commandId: reconcileCommandId("followup-waiting"),
        events: [
          {
            id: EventId.make("event:followup-waiting"),
            type: "run.updated",
            threadId: child.childThreadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "waiting", startedAt: now },
          },
        ],
      });
      yield* orchestrator.cancelDelegatedTask({
        parentThreadId,
        taskId: run.delegatedTaskId!,
        command: {
          type: "thread.stop",
          commandId: CommandId.make(`cancel-followup-${outcome}`),
          threadId: child.childThreadId,
          stopDelegatedTasks: false,
        },
        stopDescendants: () => Effect.void,
      });
    }
    if (outcome === "cancelled-before-start") {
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
    } else {
      yield* eventSink.write({
        commandId: reconcileCommandId(`followup-finish-${outcome}`),
        events: [
          {
            id: EventId.make(`event:followup-question-${outcome}`),
            type: "runtime-request.updated",
            threadId: child.childThreadId,
            runId: run.id,
            occurredAt: now,
            payload: {
              id: RuntimeRequestId.make(`request:followup-${outcome}`),
              nodeId: run.rootNodeId!,
              providerTurnId: null,
              nativeRequestRef: null,
              kind: "user_input",
              status: "pending",
              responseCapability: { type: "message" },
              createdAt: now,
              resolvedAt: null,
            },
          },
          {
            id: EventId.make(`event:followup-finish-${outcome}`),
            type: "run.updated",
            threadId: child.childThreadId,
            runId: run.id,
            occurredAt: now,
            payload: {
              ...run,
              status:
                outcome === "stopped"
                  ? "interrupted"
                  : outcome === "restarted" ||
                      outcome === "overlapping" ||
                      outcome === "after-cancel" ||
                      outcome === "cancelled"
                    ? "completed"
                    : outcome,
              startedAt: now,
              completedAt: now,
            },
          },
        ],
      });
    }
    yield* orchestrator.recoverDelegatedTasks;
    // Only an interrupted or cancelled follow-up ends its question, even after the original
    // was cancelled.
    const ended = outcome === "stopped" || outcome === "interrupted" || outcome === "cancelled";
    const { runtimeRequests } = yield* orchestrator.getThreadProjection(child.childThreadId);
    if (outcome !== "cancelled-before-start")
      assert.equal(runtimeRequests[0]?.status, ended ? "resolved" : "pending");
    const finished = yield* orchestrator.getThreadProjection(parentThreadId);
    assert.deepEqual(
      finished.subagents.find((task) => task.id === child.taskId),
      original,
    );
    const followup = finished.subagents.find((task) => task.id === run.delegatedTaskId)!;
    if (outcome === "cancelled-before-start") {
      assert.deepEqual(
        (yield* orchestrator.getThreadProjection(child.childThreadId)).providerThreads.find(
          (thread) => thread.id === run.providerThreadId,
        )?.pendingBackgroundTasks,
        [{ taskId: "unrelated-background", kind: "command" }],
      );
    }
    if (outcome === "overlapping") {
      const later = finished.subagents.find(
        (task) =>
          task.childThreadId === child.childThreadId &&
          task.id !== child.taskId &&
          task.id !== followup.id,
      )!;
      assert.equal(later.status, "pending");
      assert.isNull(later.result);
    }
    assert.equal(
      followup.status,
      outcome === "cancelled-before-start"
        ? "cancelled"
        : outcome === "stopped" || outcome === "cancelled"
          ? "interrupted"
          : outcome === "restarted" || outcome === "overlapping" || outcome === "after-cancel"
            ? "completed"
            : outcome,
    );
    assert.equal(
      followup.completionDelivery?.state,
      outcome === "stopped" || outcome === "cancelled" ? "disposed" : "claimed",
    );
    assert.equal(followup.cancelledRunId, outcome === "cancelled" ? run.id : undefined);
    if (outcome !== "stopped" && outcome !== "cancelled") {
      let wake = yield* requests.take;
      while (
        wake.threadId !== parentThreadId ||
        wake.delegatedCompletion?.messageId === firstWake.delegatedCompletion?.messageId
      ) {
        wake = yield* requests.take;
      }
      assert.equal(wake.delegatedCompletion?.parentRunId, parentRunId);
      assert.notEqual(
        wake.delegatedCompletion?.messageId,
        firstWake.delegatedCompletion?.messageId,
      );
    }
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
    if (outcome === "completed") {
      const automaticMessageId = MessageId.make("message:followup-automatic-wake");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "agent",
        creationSource: "server",
        commandId: CommandId.make("command:followup-automatic-wake"),
        threadId: child.childThreadId,
        messageId: automaticMessageId,
        text: "A monitor reported new output.",
        attachments: [],
        notification: {
          source: { kind: "monitor" },
          outcome: "updated",
          summary: "Monitor updated",
        },
        dispatchMode: { type: "queue_after_active" },
      });
      const automatic = (yield* orchestrator.getThreadProjection(child.childThreadId)).runs.find(
        (run) => run.userMessageId === automaticMessageId,
      )!;
      assert.isUndefined(automatic.delegatedTaskId);
      yield* eventSink.write({
        commandId: reconcileCommandId("followup-automatic-finished"),
        events: [
          {
            id: EventId.make("event:followup-automatic-finished"),
            type: "run.updated",
            threadId: child.childThreadId,
            runId: automatic.id,
            occurredAt: now,
            payload: { ...automatic, status: "completed", startedAt: now, completedAt: now },
          },
        ],
      });
      yield* orchestrator.recoverDelegatedTasks;
      const afterAutomatic = yield* orchestrator.getThreadProjection(parentThreadId);
      assert.deepEqual(afterAutomatic.subagents, recovered.subagents);
      assert.equal(afterAutomatic.contextTransfers.length, recovered.contextTransfers.length);
      const control = yield* seedRestartCancelledChild({
        parentThreadId,
        projectId,
        parentRunId,
        rootNodeId,
        name: "followup-control-child",
        completionWake: "always",
        continuationPending: false,
        runStatus: "completed",
        now,
      });
      yield* orchestrator.recoverDelegatedTasks;
      const afterControl = yield* orchestrator.getThreadProjection(parentThreadId);
      assert.equal(
        afterControl.subagents.find((task) => task.id === control.taskId)?.completionDelivery
          ?.state,
        "claimed",
      );
      assert.equal(
        afterControl.contextTransfers.filter(
          (transfer) =>
            transfer.type === "subagent_result" &&
            transfer.sourceThreadId === control.childThreadId,
        ).length,
        1,
      );
    }
  });

it.layer(layerFollowupTest)("subagent follow-ups", (it) => {
  it.effect.each(outcomes)(
    "delivers a %s follow-up independently of the original task",
    deliverIndependentFollowupOutcome,
  );
});
