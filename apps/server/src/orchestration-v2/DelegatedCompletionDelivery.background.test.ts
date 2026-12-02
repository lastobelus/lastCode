import * as Exit from "effect/Exit";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import { assert, it, vi } from "@effect/vitest";
import {
  CheckpointId,
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import {
  seedParentWithTerminalTask,
  seedRestartCancelledChild,
  reconcileCommandId,
  runEvent,
} from "./DelegatedCompletionDelivery.fixtures.testkit.ts";
import {
  driver,
  modelSelection,
  layerFollowupTest,
} from "./DelegatedCompletionDelivery.layers.testkit.ts";

const deliverBackgroundCommandWakeCases = [
  "live",
  "checkpoint-retry",
  "checkpoint-offer-retry",
] as const;

const deliverBackgroundCommandWake = (
  delivery: (typeof deliverBackgroundCommandWakeCases)[number],
) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
    const now = yield* DateTime.now;
    const parentThreadId = ThreadId.make(`thread:background-wake-parent-${delivery}`);
    const projectId = ProjectId.make(`project:background-wake-${delivery}`);
    const parentRunId = RunId.make(`run:background-wake-parent-${delivery}`);
    const rootNodeId = NodeId.make(`node:background-wake-parent-${delivery}`);
    yield* seedParentWithTerminalTask({
      threadId: parentThreadId,
      projectId,
      runId: parentRunId,
      rootNodeId,
      taskId: NodeId.make(`node:background-wake-seed-${delivery}`),
      deliveryState: "acknowledged",
      now,
    });
    const child = yield* seedRestartCancelledChild({
      parentThreadId,
      projectId,
      parentRunId,
      rootNodeId,
      name: `background-wake-child-${delivery}`,
      completionWake: "always",
      continuationPending: false,
      runStatus: "completed",
      now,
    });
    yield* orchestrator.recoverDelegatedTasks;
    let firstWake = yield* requests.take;
    while (firstWake.threadId !== parentThreadId) firstWake = yield* requests.take;
    yield* orchestrator.dispatch({
      type: "delegated_task.completion-delivery.acknowledge",
      commandId: CommandId.make(`command:background-wake-ack-${delivery}`),
      parentThreadId,
      taskId: child.taskId,
      observedByRunId: parentRunId,
    });
    const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs.find(
      (run) => run.id === parentRunId,
    )!;
    yield* eventSink.write({
      commandId: reconcileCommandId(`background-wake-parent-finished-${delivery}`),
      events: [
        {
          id: EventId.make(`event:background-wake-parent-finished-${delivery}`),
          type: "run.updated",
          threadId: parentThreadId,
          runId: parentRunId,
          occurredAt: now,
          payload: { ...parentRun, status: "completed", completedAt: now },
        },
      ],
    });

    // The shape ProviderContinuationService dispatches when the provider
    // reports a background command (wire kind `background_command`) ended.
    const wakeMessageId = MessageId.make(`message:background-wake-${delivery}`);
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      createdBy: "agent",
      creationSource: "provider",
      commandId:
        delivery === "live"
          ? CommandId.make(`command:background-wake-${delivery}`)
          : reconcileCommandId(`background-wake-${delivery}`),
      threadId: child.childThreadId,
      messageId: wakeMessageId,
      text: "Background activity updated",
      // A monitor that ends is finished work too; only its per-line updates are progress.
      notification:
        delivery === "live"
          ? {
              source: { kind: "monitor" },
              outcome: "completed",
              summary: 'Monitor "sleep 60" finished',
            }
          : {
              source: { kind: "command" },
              outcome: "completed",
              summary: 'Command "sleep 60" finished',
            },
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
    });
    const childProjection = yield* orchestrator.getThreadProjection(child.childThreadId);
    const run = childProjection.runs.find((row) => row.userMessageId === wakeMessageId)!;
    const scopeId = childProjection.nodes.find(
      (node) => node.id === run.rootNodeId,
    )!.checkpointScopeId!;
    const commandId =
      delivery === "live"
        ? CommandId.make(`command:background-wake-finished-${delivery}`)
        : reconcileCommandId(`background-wake-finished-${delivery}`);
    if (delivery !== "live") {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      yield* outbox.cancelUnsettled({
        threadId: child.childThreadId,
        effectTypes: ["provider-turn.start"],
        reason: "The turn already finished before its checkpoint retry.",
      });
    }
    const afterSequence = yield* eventSink.latestSequence();
    assert.isDefined(run.delegatedTaskId);
    yield* eventSink.writeWithEffects({
      commandId,
      effects:
        delivery === "live"
          ? []
          : [
              {
                id: `effect:background-wake-checkpoint-retry-${delivery}`,
                commandId,
                threadId: child.childThreadId,
                request: { type: "checkpoint.capture", runId: run.id, scopeId },
              },
            ],
      events: [
        {
          id: EventId.make(`event:background-wake-result-${delivery}`),
          type: "message.updated",
          threadId: child.childThreadId,
          runId: run.id,
          occurredAt: now,
          payload: {
            id: MessageId.make(`message:background-wake-result-${delivery}`),
            threadId: child.childThreadId,
            runId: run.id,
            nodeId: null,
            role: "assistant",
            text: "The background command finished cleanly.",
            attachments: [],
            streaming: false,
            createdBy: "agent",
            creationSource: "server",
            createdAt: now,
            updatedAt: now,
          },
        },
        {
          id: EventId.make(`event:background-wake-finished-${delivery}`),
          type: "run.updated",
          threadId: child.childThreadId,
          runId: run.id,
          occurredAt: now,
          payload: {
            ...run,
            status: "completed",
            startedAt: now,
            completedAt: now,
            checkpointId:
              delivery === "live"
                ? null
                : CheckpointId.make(`checkpoint:background-wake-${delivery}`),
          },
        },
      ],
    });
    if (delivery !== "live") {
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      if (delivery === "checkpoint-offer-retry") {
        using offer = vi
          .spyOn(requests, "offer")
          .mockImplementationOnce(() => Effect.die("wake offer failed"));
        const first = yield* Effect.exit(orchestrator.recoverDelegatedTask(child.childThreadId));
        assert.isTrue(Exit.isFailure(first));
        const committed = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
          (task) => task.id === run.delegatedTaskId,
        )!;
        assert.equal(committed.result, "The background command finished cleanly.");
        yield* worker.drain();
        assert.lengthOf(offer.mock.calls, 2);
      } else {
        yield* worker.drain();
      }
    } else {
      yield* eventSink.stream({ afterSequence, eventType: "subagent.updated" }).pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === "subagent.updated" &&
            stored.event.payload.id === run.delegatedTaskId &&
            stored.event.payload.status === "completed",
        ),
        Stream.take(1),
        Stream.runDrain,
      );
    }
    const completed = yield* orchestrator.getThreadProjection(parentThreadId);
    const followup = completed.subagents.find((task) => task.id === run.delegatedTaskId)!;
    assert.lengthOf(
      completed.contextTransfers.filter(
        (transfer) =>
          transfer.type === "subagent_result" && transfer.sourceThreadId === child.childThreadId,
      ),
      2,
    );
    assert.equal(followup.status, "completed");
    assert.equal(followup.result, "The background command finished cleanly.");
    assert.equal(followup.completionDelivery?.state, "claimed");
    let wake = yield* requests.take;
    while (
      wake.threadId !== parentThreadId ||
      wake.delegatedCompletion?.messageId === firstWake.delegatedCompletion?.messageId
    ) {
      wake = yield* requests.take;
    }
    assert.equal(wake.delegatedCompletion?.parentRunId, parentRunId);
  });

const waitForNestedSubagentInFollowup = () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const parentThreadId = ThreadId.make("thread:followup-grandchild-parent");
    const projectId = ProjectId.make("project:followup-grandchild");
    const parentRunId = RunId.make("run:followup-grandchild-parent");
    const rootNodeId = NodeId.make("node:followup-grandchild-parent");
    yield* seedParentWithTerminalTask({
      threadId: parentThreadId,
      projectId,
      runId: parentRunId,
      rootNodeId,
      taskId: NodeId.make("node:followup-grandchild-seed"),
      deliveryState: "acknowledged",
      now,
    });
    const child = yield* seedRestartCancelledChild({
      parentThreadId,
      projectId,
      parentRunId,
      rootNodeId,
      name: "followup-grandchild-child",
      completionWake: "always",
      continuationPending: false,
      runStatus: "completed",
      now,
    });
    yield* orchestrator.recoverDelegatedTasks;
    assert.equal(
      (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
        (task) => task.id === child.taskId,
      )?.status,
      "completed",
    );

    const followupMessageId = MessageId.make("message:followup-grandchild-send");
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      createdBy: "agent",
      creationSource: "mcp",
      commandId: CommandId.make("command:followup-grandchild-send"),
      threadId: child.childThreadId,
      senderThreadId: parentThreadId,
      messageId: followupMessageId,
      text: "Now delegate the next step.",
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
    });
    const followupRun = (yield* orchestrator.getThreadProjection(child.childThreadId)).runs.find(
      (run) => run.userMessageId === followupMessageId,
    )!;
    assert.isDefined(followupRun.delegatedTaskId);
    const followupTaskId = followupRun.delegatedTaskId!;

    const grandchildId = NodeId.make("node:followup-grandchild-grandchild");
    const grandchild = {
      id: grandchildId,
      threadId: child.childThreadId,
      runId: followupRun.id,
      parentNodeId: NodeId.make("node:followup-grandchild-child-root"),
      origin: "app_owned" as const,
      createdBy: "agent" as const,
      driver,
      providerInstanceId: modelSelection.instanceId,
      providerThreadId: null,
      childThreadId: ThreadId.make("thread:followup-grandchild-grandchild"),
      nativeTaskRef: null,
      prompt: "Do the next step.",
      title: null,
      model: null,
      completionWake: "always" as const,
      status: "running" as const,
      result: null,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
    };
    yield* eventSink.write({
      commandId: reconcileCommandId("followup-grandchild-turn-ended"),
      events: [
        {
          id: EventId.make("event:followup-grandchild-started"),
          type: "subagent.updated",
          threadId: child.childThreadId,
          runId: followupRun.id,
          nodeId: grandchildId,
          driver,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: now,
          payload: grandchild,
        },
        {
          id: EventId.make("event:followup-grandchild-run-completed"),
          type: "run.updated",
          threadId: child.childThreadId,
          runId: followupRun.id,
          occurredAt: now,
          payload: { ...followupRun, status: "completed", startedAt: now, completedAt: now },
        },
      ],
    });
    yield* orchestrator.recoverDelegatedTasks;

    const waiting = yield* orchestrator.getThreadProjection(parentThreadId);
    const heldFollowup = waiting.subagents.find((task) => task.id === followupTaskId);
    assert.isNull(
      heldFollowup?.result ?? null,
      "the follow-up closed while the child's own subagent was still running",
    );
    assert.equal(heldFollowup?.status, "running");
    assert.equal(
      waiting.contextTransfers.filter(
        (transfer) =>
          transfer.type === "subagent_result" && transfer.sourceThreadId === child.childThreadId,
      ).length,
      1,
    );

    // Another turn in the child does not release the hold while the grandchild runs.
    for (const status of ["running", "completed"] as const) {
      yield* eventSink.write({
        commandId: reconcileCommandId(`followup-grandchild-user-${status}`),
        events: [
          runEvent({
            threadId: child.childThreadId,
            runId: RunId.make("run:followup-grandchild-user"),
            ordinal: followupRun.ordinal + 1,
            status,
            now,
          }),
        ],
      });
      yield* orchestrator.recoverDelegatedTasks;
      assert.isNull(
        (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
          (task) => task.id === followupTaskId,
        )?.result ?? null,
        `the follow-up closed while another child run was ${status}`,
      );
    }

    // The grandchild's completion wakes the child in a run without a delegatedTaskId.
    const wakeRunId = RunId.make("run:followup-grandchild-wake");
    const wakeRun = (status: "running" | "completed") =>
      runEvent({
        threadId: child.childThreadId,
        runId: wakeRunId,
        ordinal: followupRun.ordinal + 2,
        status,
        now,
      });
    yield* eventSink.write({
      commandId: reconcileCommandId("followup-grandchild-settled"),
      events: [
        {
          id: EventId.make("event:followup-grandchild-completed"),
          type: "subagent.updated",
          threadId: child.childThreadId,
          runId: followupRun.id,
          nodeId: grandchildId,
          driver,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: now,
          payload: {
            ...grandchild,
            status: "completed",
            result: "grandchild finished",
            completionDelivery: { state: "acknowledged", observedByRunId: wakeRunId },
            completedAt: now,
          },
        },
        {
          id: EventId.make("event:followup-grandchild-wake-message"),
          type: "message.updated",
          threadId: child.childThreadId,
          runId: wakeRunId,
          occurredAt: now,
          payload: {
            id: MessageId.make(`message:${wakeRunId}`),
            threadId: child.childThreadId,
            runId: wakeRunId,
            nodeId: null,
            role: "user",
            text: "Delegated task finished.",
            attachments: [],
            streaming: false,
            createdBy: "agent",
            creationSource: "server",
            delegatedCompletion: {
              parentRunId: followupRun.id,
              generation: 1,
              taskIds: [grandchildId],
            },
            createdAt: now,
            updatedAt: now,
          },
        },
        wakeRun("running"),
      ],
    });
    yield* orchestrator.recoverDelegatedTasks;
    const waking = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
      (task) => task.id === followupTaskId,
    );
    assert.isNull(waking?.result ?? null, "the follow-up closed before the child's wake ended");

    yield* eventSink.write({
      commandId: reconcileCommandId("followup-grandchild-wake-finished"),
      events: [
        {
          id: EventId.make("event:followup-grandchild-wake-result"),
          type: "message.updated",
          threadId: child.childThreadId,
          runId: wakeRunId,
          occurredAt: now,
          payload: {
            id: MessageId.make("message:followup-grandchild-wake-result"),
            threadId: child.childThreadId,
            runId: wakeRunId,
            nodeId: null,
            role: "assistant",
            text: "The grandchild finished the next step.",
            attachments: [],
            streaming: false,
            createdBy: "agent",
            creationSource: "server",
            createdAt: now,
            updatedAt: now,
          },
        },
        wakeRun("completed"),
      ],
    });
    yield* orchestrator.recoverDelegatedTasks;
    const settled = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
      (task) => task.id === followupTaskId,
    );
    assert.equal(settled?.status, "completed");
    assert.equal(settled?.result, "The grandchild finished the next step.");
  });

const waitForBackgroundCommandInFollowupCases = ["woken", "cancelled"] as const;

const waitForBackgroundCommandInFollowup = (
  ending: (typeof waitForBackgroundCommandInFollowupCases)[number],
) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const parentThreadId = ThreadId.make(`thread:followup-command-parent-${ending}`);
    const projectId = ProjectId.make(`project:followup-command-${ending}`);
    const parentRunId = RunId.make(`run:followup-command-parent-${ending}`);
    const rootNodeId = NodeId.make(`node:followup-command-parent-${ending}`);
    yield* seedParentWithTerminalTask({
      threadId: parentThreadId,
      projectId,
      runId: parentRunId,
      rootNodeId,
      taskId: NodeId.make(`node:followup-command-seed-${ending}`),
      deliveryState: "acknowledged",
      now,
    });
    const child = yield* seedRestartCancelledChild({
      parentThreadId,
      projectId,
      parentRunId,
      rootNodeId,
      name: `followup-command-child-${ending}`,
      completionWake: "always",
      continuationPending: false,
      runStatus: "completed",
      now,
    });
    yield* orchestrator.recoverDelegatedTasks;

    const followupMessageId = MessageId.make(`message:followup-command-send-${ending}`);
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      createdBy: "agent",
      creationSource: "mcp",
      commandId: CommandId.make(`command:followup-command-send-${ending}`),
      threadId: child.childThreadId,
      senderThreadId: parentThreadId,
      messageId: followupMessageId,
      text: "Start the check in the background, wait on it, and reply when it ends.",
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
    });
    const followupRun = (yield* orchestrator.getThreadProjection(child.childThreadId)).runs.find(
      (run) => run.userMessageId === followupMessageId,
    )!;
    const followupTaskId = followupRun.delegatedTaskId!;
    const parent = yield* orchestrator.getThreadProjection(parentThreadId);

    // The child awaits a background command, replies with an interim note and ends its turn.
    yield* eventSink.write({
      commandId: reconcileCommandId(`followup-command-turn-ended-${ending}`),
      events: [
        {
          id: EventId.make(`event:followup-command-awaited-${ending}`),
          type: "provider-thread.updated",
          threadId: child.childThreadId,
          runId: followupRun.id,
          driver,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: now,
          payload: {
            ...parent.providerThreads[0]!,
            id: ProviderThreadId.make(`provider-thread:followup-command-child-${ending}`),
            appThreadId: child.childThreadId,
            pendingBackgroundTasks: [
              { taskId: "sleep-90", kind: "command" as const, awaited: true as const },
            ],
          },
        },
        {
          id: EventId.make(`event:followup-command-interim-${ending}`),
          type: "message.updated",
          threadId: child.childThreadId,
          runId: followupRun.id,
          occurredAt: now,
          payload: {
            id: MessageId.make(`message:followup-command-interim-${ending}`),
            threadId: child.childThreadId,
            runId: followupRun.id,
            nodeId: null,
            role: "assistant",
            text: "INTERIM",
            attachments: [],
            streaming: false,
            createdBy: "agent",
            creationSource: "server",
            createdAt: now,
            updatedAt: now,
          },
        },
        {
          id: EventId.make(`event:followup-command-run-completed-${ending}`),
          type: "run.updated",
          threadId: child.childThreadId,
          runId: followupRun.id,
          occurredAt: now,
          payload: { ...followupRun, status: "completed", startedAt: now, completedAt: now },
        },
      ],
    });
    yield* orchestrator.recoverDelegatedTasks;

    const held = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
      (task) => task.id === followupTaskId,
    );
    assert.isNull(
      held?.result ?? null,
      "the follow-up closed with its interim reply while the awaited command still ran",
    );
    assert.equal(held?.status, "running");

    if (ending === "cancelled") {
      yield* orchestrator.cancelDelegatedTask({
        parentThreadId,
        taskId: followupTaskId,
        command: {
          type: "thread.stop",
          commandId: CommandId.make(`command:followup-command-cancel-${ending}`),
          threadId: child.childThreadId,
          stopDelegatedTasks: false,
        },
        stopDescendants: () => Effect.void,
      });
      yield* eventSink.write({
        commandId: reconcileCommandId(`followup-command-stopped-${ending}`),
        events: [
          {
            id: EventId.make(`event:followup-command-stopped-${ending}`),
            type: "provider-thread.updated",
            threadId: child.childThreadId,
            driver,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: now,
            payload: {
              ...parent.providerThreads[0]!,
              id: ProviderThreadId.make(`provider-thread:followup-command-child-${ending}`),
              appThreadId: child.childThreadId,
              pendingBackgroundTasks: [],
            },
          },
        ],
      });
      yield* orchestrator.recoverDelegatedTasks;
      const stopped = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
        (task) => task.id === followupTaskId,
      );
      assert.equal(stopped?.cancelledRunId, followupRun.id);
      assert.equal(stopped?.status, "interrupted");
      return;
    }

    // The finished command wakes the child; that turn continues the same follow-up.
    const wakeMessageId = MessageId.make(`message:followup-command-wake-${ending}`);
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      createdBy: "agent",
      creationSource: "server",
      commandId: CommandId.make(`command:followup-command-wake-${ending}`),
      threadId: child.childThreadId,
      messageId: wakeMessageId,
      text: "Background activity updated",
      notification: {
        source: { kind: "command" },
        outcome: "completed",
        summary: 'Command "sleep 90" finished',
      },
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
    });
    const wakeRun = (yield* orchestrator.getThreadProjection(child.childThreadId)).runs.find(
      (run) => run.userMessageId === wakeMessageId,
    )!;
    assert.equal(wakeRun.delegatedTaskId, followupTaskId);
    yield* eventSink.write({
      commandId: reconcileCommandId(`followup-command-wake-ended-${ending}`),
      events: [
        {
          id: EventId.make(`event:followup-command-settled-${ending}`),
          type: "provider-thread.updated",
          threadId: child.childThreadId,
          driver,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: now,
          payload: {
            ...parent.providerThreads[0]!,
            id: ProviderThreadId.make(`provider-thread:followup-command-child-${ending}`),
            appThreadId: child.childThreadId,
            pendingBackgroundTasks: [],
          },
        },
        {
          id: EventId.make(`event:followup-command-final-${ending}`),
          type: "message.updated",
          threadId: child.childThreadId,
          runId: wakeRun.id,
          occurredAt: now,
          payload: {
            id: MessageId.make(`message:followup-command-final-${ending}`),
            threadId: child.childThreadId,
            runId: wakeRun.id,
            nodeId: null,
            role: "assistant",
            text: "FINAL CHECK-OK",
            attachments: [],
            streaming: false,
            createdBy: "agent",
            creationSource: "server",
            createdAt: now,
            updatedAt: now,
          },
        },
        {
          id: EventId.make(`event:followup-command-wake-completed-${ending}`),
          type: "run.updated",
          threadId: child.childThreadId,
          runId: wakeRun.id,
          occurredAt: now,
          payload: { ...wakeRun, status: "completed", startedAt: now, completedAt: now },
        },
      ],
    });
    yield* orchestrator.recoverDelegatedTasks;

    const finished = yield* orchestrator.getThreadProjection(parentThreadId);
    const childTasks = finished.subagents.filter(
      (task) => task.childThreadId === child.childThreadId,
    );
    assert.deepEqual(
      childTasks.map((task) => task.id).toSorted(),
      [child.taskId, followupTaskId].toSorted(),
    );
    const followup = childTasks.find((task) => task.id === followupTaskId);
    assert.equal(followup?.status, "completed");
    assert.equal(followup?.result, "FINAL CHECK-OK");
  });

const settleFollowupWithoutItsOwnBackgroundWork = () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const parentThreadId = ThreadId.make("thread:followup-earlier-work-parent");
    const projectId = ProjectId.make("project:followup-earlier-work");
    const parentRunId = RunId.make("run:followup-earlier-work-parent");
    const rootNodeId = NodeId.make("node:followup-earlier-work-parent");
    yield* seedParentWithTerminalTask({
      threadId: parentThreadId,
      projectId,
      runId: parentRunId,
      rootNodeId,
      taskId: NodeId.make("node:followup-earlier-work-seed"),
      deliveryState: "acknowledged",
      now,
    });
    const child = yield* seedRestartCancelledChild({
      parentThreadId,
      projectId,
      parentRunId,
      rootNodeId,
      name: "followup-earlier-work-child",
      completionWake: "always",
      continuationPending: false,
      runStatus: "completed",
      now,
    });
    yield* orchestrator.recoverDelegatedTasks;
    const parent = yield* orchestrator.getThreadProjection(parentThreadId);
    const childProviderThread = {
      ...parent.providerThreads[0]!,
      id: ProviderThreadId.make("provider-thread:followup-earlier-work-child"),
      appThreadId: child.childThreadId,
    };

    // An earlier run of the child left an awaited build running.
    yield* eventSink.write({
      commandId: reconcileCommandId("followup-earlier-work-build"),
      events: [
        {
          id: EventId.make("event:followup-earlier-work-build"),
          type: "provider-thread.updated",
          threadId: child.childThreadId,
          runId: child.childRunId,
          driver,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: now,
          payload: {
            ...childProviderThread,
            pendingBackgroundTasks: [
              { taskId: "build", kind: "command" as const, awaited: true as const },
            ],
          },
        },
      ],
    });

    const followupMessageId = MessageId.make("message:followup-earlier-work-send");
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      createdBy: "agent",
      creationSource: "mcp",
      commandId: CommandId.make("command:followup-earlier-work-send"),
      threadId: child.childThreadId,
      senderThreadId: parentThreadId,
      messageId: followupMessageId,
      text: "Reply with exactly PONG.",
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
    });
    const followupRun = (yield* orchestrator.getThreadProjection(child.childThreadId)).runs.find(
      (run) => run.userMessageId === followupMessageId,
    )!;
    const followupTaskId = followupRun.delegatedTaskId!;

    // The follow-up's run answers and ends without starting any background work.
    yield* eventSink.write({
      commandId: reconcileCommandId("followup-earlier-work-answered"),
      events: [
        // The provider resends its whole roster during the follow-up's run.
        {
          id: EventId.make("event:followup-earlier-work-roster"),
          type: "provider-thread.updated",
          threadId: child.childThreadId,
          runId: followupRun.id,
          driver,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: now,
          payload: {
            ...childProviderThread,
            pendingBackgroundTasks: [
              { taskId: "build", kind: "command" as const, awaited: true as const },
            ],
          },
        },
        {
          id: EventId.make("event:followup-earlier-work-answer"),
          type: "message.updated",
          threadId: child.childThreadId,
          runId: followupRun.id,
          occurredAt: now,
          payload: {
            id: MessageId.make("message:followup-earlier-work-answer"),
            threadId: child.childThreadId,
            runId: followupRun.id,
            nodeId: null,
            role: "assistant",
            text: "PONG",
            attachments: [],
            streaming: false,
            createdBy: "agent",
            creationSource: "server",
            createdAt: now,
            updatedAt: now,
          },
        },
        {
          id: EventId.make("event:followup-earlier-work-run-completed"),
          type: "run.updated",
          threadId: child.childThreadId,
          runId: followupRun.id,
          occurredAt: now,
          payload: { ...followupRun, status: "completed", startedAt: now, completedAt: now },
        },
      ],
    });
    yield* orchestrator.recoverDelegatedTasks;

    const followup = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
      (task) => task.id === followupTaskId,
    );
    assert.equal(followup?.status, "completed");
    assert.equal(followup?.result, "PONG");
  });

it.layer(layerFollowupTest)("subagent follow-ups", (it) => {
  it.effect.each(deliverBackgroundCommandWakeCases)(
    "delivers the run a background command's wake starts after the original result (%s)",
    deliverBackgroundCommandWake,
  );
  it.effect(
    "holds a follow-up open while the child's own subagent still runs",
    waitForNestedSubagentInFollowup,
  );
  it.effect.each(waitForBackgroundCommandInFollowupCases)(
    "holds a follow-up open while the child's awaited background command runs (%s)",
    waitForBackgroundCommandInFollowup,
  );
  it.effect(
    "settles a follow-up whose own run started no background work",
    settleFollowupWithoutItsOwnBackgroundWork,
  );
});
