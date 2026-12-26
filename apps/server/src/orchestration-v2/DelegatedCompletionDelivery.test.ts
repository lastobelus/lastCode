import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { Quiescence } from "@t3tools/shared/Quiescence";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as Calls from "../../testkit/story/Calls.ts";
import * as StubAdapter from "../../testkit/story/StubAdapter.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };

const seedParentWithTerminalTask = (input: {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly runId: RunId;
  readonly rootNodeId: NodeId;
  readonly taskId: NodeId;
  readonly now: DateTime.Utc;
}) =>
  Effect.gen(function* () {
    const projects = yield* ProjectStore.ProjectStoreV2;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const providerThreadId = ProviderThreadId.make(
      `provider-thread:${String(input.threadId).replace("thread:", "")}`,
    );

    const at = DateTime.formatIso(input.now);
    yield* projects.apply({
      aggregateKind: "project",
      aggregateId: input.projectId,
      sequence: 1,
      occurredAt: at,
      eventId: EventId.make(`project:${input.projectId}`),
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId: input.projectId,
        title: "Delegated completion delivery",
        workspaceRoot: `/workspace/${input.projectId}`,
        defaultModelSelection: null,
        scripts: [],
        createdAt: at,
        updatedAt: at,
      },
    });

    yield* orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`command:seed-create:${input.threadId}`),
      threadId: input.threadId,
      projectId: input.projectId,
      title: "Delegated completion delivery",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });

    yield* eventSink.write({
      commandId: CommandId.make(`command:seed-projection:${input.threadId}`),
      events: [
        {
          id: EventId.make(`event:seed-provider-thread:${input.threadId}`),
          type: "provider-thread.updated",
          threadId: input.threadId,
          driver,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: input.now,
          payload: {
            id: providerThreadId,
            driver,
            providerInstanceId: modelSelection.instanceId,
            providerSessionId: null,
            appThreadId: input.threadId,
            ownerNodeId: input.rootNodeId,
            nativeThreadRef: {
              driver,
              nativeId: `native:${input.threadId}`,
              strength: "strong",
            },
            nativeConversationHeadRef: null,
            status: "active",
            firstRunOrdinal: 1,
            lastRunOrdinal: 1,
            handoffIds: [],
            forkedFrom: null,
            createdAt: input.now,
            updatedAt: input.now,
          },
        },
        {
          id: EventId.make(`event:seed-run:${input.threadId}`),
          type: "run.updated",
          threadId: input.threadId,
          runId: input.runId,
          nodeId: input.rootNodeId,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: input.now,
          payload: {
            id: input.runId,
            threadId: input.threadId,
            ordinal: 1,
            providerInstanceId: modelSelection.instanceId,
            modelSelection,
            providerThreadId,
            userMessageId: MessageId.make(`message:seed-user:${input.threadId}`),
            rootNodeId: input.rootNodeId,
            activeAttemptId: null,
            status: "running",
            requestedAt: input.now,
            startedAt: input.now,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
            delegatedCompletion: {
              disposition: "open",
              nextGeneration: 2,
              delivery: null,
            },
          },
        },
        {
          id: EventId.make(`event:seed-task:${input.threadId}:${input.taskId}`),
          type: "subagent.updated",
          threadId: input.threadId,
          runId: input.runId,
          nodeId: input.taskId,
          driver,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: input.now,
          payload: {
            id: input.taskId,
            threadId: input.threadId,
            runId: input.runId,
            parentNodeId: input.rootNodeId,
            origin: "app_owned",
            createdBy: "agent",
            driver,
            providerInstanceId: modelSelection.instanceId,
            providerThreadId: null,
            childThreadId: null,
            nativeTaskRef: null,
            prompt: "Inspect the delivered ownership edge.",
            title: null,
            model: null,
            completionWake: "settled_only",
            completionDelivery: {
              state: "acknowledged",
              observedByRunId: input.runId,
            },
            status: "completed",
            result: "child finished",
            startedAt: input.now,
            completedAt: input.now,
            updatedAt: input.now,
          },
        },
      ],
    });
  });

const seedCompletedChild = (input: {
  readonly parentThreadId: ThreadId;
  readonly projectId: ProjectId;
  readonly parentRunId: RunId;
  readonly rootNodeId: NodeId;
  readonly name: string;
  readonly now: DateTime.Utc;
}) =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const taskId = NodeId.make(`node:${input.name}`);
    const childThreadId = ThreadId.make(`thread:${input.name}`);
    const childRunId = RunId.make(`run:${input.name}:1`);
    yield* eventSink.write({
      commandId: CommandId.make(`command:seed-child:${input.name}`),
      events: [
        {
          id: EventId.make(`event:${input.name}:thread`),
          type: "thread.created",
          threadId: childThreadId,
          occurredAt: input.now,
          payload: {
            createdBy: "agent",
            creationSource: "server",
            id: childThreadId,
            projectId: input.projectId,
            title: input.name,
            providerInstanceId: modelSelection.instanceId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: {
              parentThreadId: input.parentThreadId,
              relationshipToParent: "subagent",
              rootThreadId: input.parentThreadId,
            },
            forkedFrom: { type: "node", nodeId: taskId },
            createdAt: input.now,
            updatedAt: input.now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
        },
        {
          id: EventId.make(`event:${input.name}:task`),
          type: "subagent.updated",
          threadId: input.parentThreadId,
          runId: input.parentRunId,
          nodeId: taskId,
          driver,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: input.now,
          payload: {
            id: taskId,
            threadId: input.parentThreadId,
            runId: input.parentRunId,
            parentNodeId: input.rootNodeId,
            origin: "app_owned",
            createdBy: "agent",
            driver,
            providerInstanceId: modelSelection.instanceId,
            providerThreadId: null,
            childThreadId,
            nativeTaskRef: null,
            prompt: `Run ${input.name}.`,
            title: null,
            model: null,
            completionWake: "always",
            status: "running",
            result: null,
            startedAt: input.now,
            completedAt: null,
            updatedAt: input.now,
          },
        },
      ],
    });
    yield* eventSink.write({
      commandId: CommandId.make(`command:runtime-reconcile:${input.name}`),
      events: [
        {
          id: EventId.make(`event:${childRunId}:completed`),
          type: "run.updated",
          threadId: childThreadId,
          runId: childRunId,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: input.now,
          payload: {
            id: childRunId,
            threadId: childThreadId,
            ordinal: 1,
            providerInstanceId: modelSelection.instanceId,
            modelSelection,
            providerThreadId: null,
            userMessageId: MessageId.make(`message:${childRunId}`),
            rootNodeId: null,
            activeAttemptId: null,
            status: "completed",
            requestedAt: input.now,
            startedAt: input.now,
            completedAt: input.now,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
      ],
    });
    return { taskId, childThreadId };
  });

it.effect("delivers a background command's wake result to the parent exactly once", () =>
  Effect.gen(function* () {
    const adapter = StubAdapter.make({
      key: "codex",
      config: {},
      calls: Calls.make(yield* Quiescence),
      turns: new Map(),
    });
    // Capture the offers while the test dispatches the continuations itself.
    const offers =
      yield* Queue.unbounded<ProviderContinuationRequests.ProviderContinuationRequest>();
    const continuationRequests = Layer.succeed(
      ProviderContinuationRequests.ProviderContinuationRequests,
      {
        offer: (request) => Queue.offer(offers, request).pipe(Effect.asVoid),
        take: Effect.never,
      },
    );
    const layerDatabase = SqlitePersistence.layerMemory;
    const layer = Layer.merge(
      ProviderReplayHarness.layerWithRegistry(
        { name: "delegated-background-wake" },
        ProviderAdapterRegistry.layerSingle(adapter),
        { databaseLayer: layerDatabase, runEffectWorker: false, continuationRequests },
      ),
      ProjectStore.layer.pipe(Layer.provide(layerDatabase)),
    );

    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const takeWake = Queue.take(offers);
      const now = yield* DateTime.now;
      const parentThreadId = ThreadId.make("thread:background-wake-parent-active");
      const projectId = ProjectId.make("project:background-wake-active");
      const parentRunId = RunId.make("run:background-wake-parent-active");
      const rootNodeId = NodeId.make("node:background-wake-parent-active");
      yield* seedParentWithTerminalTask({
        threadId: parentThreadId,
        projectId,
        runId: parentRunId,
        rootNodeId,
        taskId: NodeId.make("node:background-wake-seed-active"),
        now,
      });
      const child = yield* seedCompletedChild({
        parentThreadId,
        projectId,
        parentRunId,
        rootNodeId,
        name: "background-wake-child-active",
        now,
      });
      yield* orchestrator.recoverDelegatedTasks;
      let firstWake = yield* takeWake;
      while (firstWake.threadId !== parentThreadId) firstWake = yield* takeWake;
      yield* orchestrator.dispatch({
        type: "delegated_task.completion-delivery.acknowledge",
        commandId: CommandId.make("command:background-wake-ack-active"),
        parentThreadId,
        taskId: child.taskId,
        observedByRunId: parentRunId,
      });
      const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs.find(
        (run) => run.id === parentRunId,
      )!;
      yield* eventSink.write({
        commandId: CommandId.make(
          "command:runtime-reconcile:background-wake-parent-finished-active",
        ),
        events: [
          {
            id: EventId.make("event:background-wake-parent-finished-active"),
            type: "run.updated",
            threadId: parentThreadId,
            runId: parentRunId,
            occurredAt: now,
            payload: { ...parentRun, status: "completed", completedAt: now },
          },
        ],
      });

      const wakeMessageId = MessageId.make("message:background-wake-active");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "agent",
        creationSource: "provider",
        commandId: CommandId.make("command:background-wake-active"),
        threadId: child.childThreadId,
        messageId: wakeMessageId,
        text: "Background activity updated",
        notification: {
          source: { kind: "command" },
          outcome: "completed",
          summary: 'Command "build" finished',
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
      });
      const run = (yield* orchestrator.getThreadProjection(child.childThreadId)).runs.find(
        (row) => row.userMessageId === wakeMessageId,
      )!;
      assert.isDefined(run.delegatedTaskId);
      yield* eventSink.write({
        commandId: CommandId.make("command:runtime-reconcile:background-wake-finished-active"),
        events: [
          {
            id: EventId.make("event:background-wake-result-active"),
            type: "message.updated",
            threadId: child.childThreadId,
            runId: run.id,
            occurredAt: now,
            payload: {
              id: MessageId.make("message:background-wake-result-active"),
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
            id: EventId.make("event:background-wake-finished-active"),
            type: "run.updated",
            threadId: child.childThreadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "completed", startedAt: now, completedAt: now },
          },
        ],
      });
      yield* orchestrator.recoverDelegatedTasks;
      const followup = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
        (task) => task.id === run.delegatedTaskId,
      )!;
      assert.equal(followup.status, "completed");
      assert.equal(followup.result, "The background command finished cleanly.");
      assert.equal(followup.completionDelivery?.state, "claimed");
      let wake = yield* takeWake;
      while (
        wake.threadId !== parentThreadId ||
        wake.delegatedCompletion?.messageId === firstWake.delegatedCompletion?.messageId
      ) {
        wake = yield* takeWake;
      }
      assert.equal(wake.delegatedCompletion?.parentRunId, parentRunId);
      const delivered = yield* orchestrator.getThreadProjection(parentThreadId);
      const delivery = delivered.runs.find((row) => row.id === parentRunId)!.delegatedCompletion!
        .delivery!;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "agent",
        creationSource: "server",
        commandId: CommandId.make("command:background-wake-delivery-active"),
        threadId: parentThreadId,
        messageId: delivery.messageId,
        text: "Child background work finished",
        attachments: [],
        delegatedCompletion: {
          parentRunId,
          generation: delivery.generation,
          taskIds: delivery.taskIds,
        },
        dispatchMode: { type: "queue_after_active" },
      });
      yield* orchestrator.recoverDelegatedTasks;
      yield* orchestrator.recoverDelegatedTasks;
      const recovered = yield* orchestrator.getThreadProjection(parentThreadId);
      assert.equal(recovered.subagents.filter((task) => task.id === run.delegatedTaskId).length, 1);
      assert.equal(
        recovered.contextTransfers.filter(
          (transfer) =>
            transfer.type === "subagent_result" && transfer.sourceThreadId === child.childThreadId,
        ).length,
        2,
      );
      assert.equal(
        recovered.runs.filter((row) => row.userMessageId === delivery.messageId).length,
        1,
      );
    }).pipe(Effect.provide(layer));
  }),
);
