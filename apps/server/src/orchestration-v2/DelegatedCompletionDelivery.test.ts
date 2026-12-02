import * as Exit from "effect/Exit";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as OrchestratorMcp from "../mcp/OrchestratorMcpService.ts";
import * as ThreadReadBroker from "../mcp/ThreadReadBroker.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as ThreadLaunch from "./ThreadLaunchService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as CommandReceipts from "./CommandReceiptStore.ts";
import * as ActionResume from "../actionResume/ActionResume.ts";
import * as ActionRunStore from "../actionResume/ActionRunStore.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as WorkspaceAcquisitionTestkit from "../workspace/WorkspaceAcquisition.testkit.ts";
import * as SuspensionRegistryTestkit from "../workspace/WorktreeSuspensionRegistry.testkit.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { EnvironmentId, type TerminalEvent } from "@t3tools/contracts";
import { ACTION_RUN_ID_ENV } from "@t3tools/shared/actionResumeProtocol";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as UpdateDrainAdmissionTestkit from "../updateDrain/UpdateDrainAdmission.testkit.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it, vi } from "@effect/vitest";
import {
  CheckpointId,
  CommandId,
  EventId,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2Run,
  ProjectId,
  SourceControlProviderKind,
  PullRequestOperationError,
  type PullRequestDetail,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  RunAttemptId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { makePausedEnvironment } from "./EnvironmentAutomation.testkit.ts";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Option from "effect/Option";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as McpSessionRegistryTestkit from "../mcp/McpSessionRegistry.testkit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as ModelManifest from "../provider/ModelManifest.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as PullRequestWatchReactor from "./PullRequestWatchReactor.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ProjectionReplay from "./testkit/ProjectionReplay.ts";
import * as EventStore from "./EventStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderRuntimeRecovery from "./ProviderRuntimeRecoveryService.ts";
import { continueRestartedRun } from "./RestartContinuation.ts";
import * as RuntimeLayer from "./runtimeLayer.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import { limitRecoveryCommand } from "./UsageLimitRecoveryWorker.ts";
import * as ProviderTurnStartServiceTestkit from "./ProviderTurnStartService.testkit.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { PROVIDER_STOP_REASON_SIGNAL } from "@t3tools/provider-core/server/subagentProjection";
import * as ProviderContinuationService from "./ProviderContinuationService.ts";

const layerPlatformTest = Layer.merge(
  Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
  Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
    resolveLink: () => Effect.die("unused title link"),
  }),
);

const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-orchestration-v2-delegated-completion-",
});

const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;

const layerVcsDriverRegistryTest = VcsDriverRegistry.layer.pipe(
  Layer.provide(VcsProcess.layer),
  Layer.provide(layerServerConfig),
  Layer.provide(layerPlatformTest),
);

const layerCheckpointStoreTest = CheckpointStore.layer.pipe(
  Layer.provide(layerVcsDriverRegistryTest),
);

const driver = ProviderDriverKind.make("codex");
const orchestrationAdapter = {
  instanceId: modelSelection.instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("sessions are not used by delegated completion tests"),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const providerInstance = {
  instanceId: modelSelection.instanceId,
  driverKind: driver,
  continuationIdentity: {
    driverKind: driver,
    continuationKey: "codex:test",
  },
  displayName: "Codex test",
  enabled: true,
  snapshot: { getSnapshot: Effect.succeed({}) } as unknown as ProviderInstance["snapshot"],
  orchestrationAdapter,
  textGeneration: {} as ProviderInstance["textGeneration"],
} satisfies ProviderInstance;

const layerTestProviderInstanceRegistry = Layer.merge(
  ModelManifest.layerTest,
  Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
    getInstance: (instanceId) =>
      Effect.succeed(instanceId === providerInstance.instanceId ? providerInstance : undefined),
    listInstances: Effect.succeed([providerInstance]),
    listUnavailable: Effect.succeed([]),
    streamChanges: Stream.empty,
    subscribeChanges: Effect.never,
  }),
);

const layerTest = Layer.mergeAll(
  ActionRunStore.layer,
  ProjectionStore.layer,
  ProjectionReplay.layer.pipe(Layer.provide(Layer.merge(EventStore.layer, ProjectionStore.layer))),
  EffectOutbox.layer,
  CommandReceipts.layer,
  ProjectStore.layer,
  RuntimeLayer.layer,
  RuntimeLayer.layerEventSink,
  ThreadCommandExecutor.layer,
  EffectOutbox.layer,
).pipe(
  Layer.provideMerge(Layer.merge(RuntimeLayer.layerProjectService, WorktreeSetupTracker.layer)),
  Layer.provide(
    Layer.mock(WorkspacePaths.WorkspacePaths)({
      normalizeWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot),
    }),
  ),
  Layer.provide(ProviderTurnStartServiceTestkit.layer),
  Layer.provide(
    Layer.succeed(ProjectEnrichmentService.ProjectEnrichmentService, {
      peek: () =>
        Effect.succeed({
          repositoryIdentity: null,
          faviconPath: null,
          repositoryIdentityResolved: false,
        }),
      request: () => Effect.void,
      readRepositoryIdentity: () => Effect.succeed(null),
      getAvailable: () =>
        Effect.succeed({
          repositoryIdentity: null,
          faviconPath: null,
          repositoryIdentityResolved: false,
        }),
      invalidate: () => Effect.void,
      refreshRepositoryIdentity: () => Effect.void,
      subscribeChanges: Effect.never,
    }),
  ),
  Layer.provide(
    Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(EnvironmentId.make("local-test")),
    }),
  ),
  Layer.provide(McpSessionRegistryTestkit.layer),
  Layer.provide(McpProviderSessions.layer),
  Layer.provideMerge(UpdateDrainAdmissionTestkit.layerOpen),
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(layerCheckpointStoreTest),
  Layer.provide(layerServerConfig),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provide(layerTestProviderInstanceRegistry),
  Layer.provide(ProviderInstallationGate.layer),
  Layer.provide(SuspensionRegistryTestkit.layer),
  Layer.provideMerge(layerPlatformTest),
);

// ProviderContinuationService consumes the orchestrator's continuation queue, as in production.
const layerContinuationWorkerTest = ProviderContinuationService.layer.pipe(
  Layer.provide(Layer.merge(ProviderContinuationRequests.layer, IdAllocator.layer)),
  Layer.provideMerge(layerTest),
);

const seedParentWithTerminalTask = (input: {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly runId: RunId;
  readonly rootNodeId: NodeId;
  readonly taskId: NodeId;
  readonly deliveryState: "pending" | "delivered" | "claimed" | "acknowledged" | "disposed";
  readonly completionWake?: "always" | "settled_only";
  readonly deliveryTaskIds?: ReadonlyArray<NodeId>;
  readonly parentRunStatus?: "running" | "completed" | "rolled_back";
  readonly siblingTasks?: ReadonlyArray<{
    readonly id: NodeId;
    readonly deliveryState: "delivered" | "claimed";
  }>;
  readonly now: DateTime.Utc;
}) =>
  Effect.gen(function* () {
    const projects = yield* ProjectService.ProjectService;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const providerThreadId = ProviderThreadId.make(
      `provider-thread:${String(input.threadId).replace("thread:", "")}`,
    );

    yield* projects.create({
      commandId: CommandId.make(`command:seed-project:${input.threadId}`),
      projectId: input.projectId,
      title: "Delegated completion delivery",
      workspaceRoot: `/workspace/${input.projectId}`,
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
            status: input.parentRunStatus ?? "running",
            requestedAt: input.now,
            startedAt: input.now,
            completedAt: (input.parentRunStatus ?? "running") === "running" ? null : input.now,
            checkpointId: null,
            contextHandoffId: null,
            delegatedCompletion: {
              disposition: "open",
              nextGeneration: 2,
              delivery:
                input.deliveryTaskIds === undefined
                  ? null
                  : {
                      generation: 1,
                      messageId: MessageId.make(`message:delegated-delivery:${input.threadId}`),
                      taskIds: input.deliveryTaskIds,
                    },
            },
          },
        },
        ...[
          { id: input.taskId, deliveryState: input.deliveryState },
          ...(input.siblingTasks ?? []),
        ].map((task) => ({
          id: EventId.make(`event:seed-task:${input.threadId}:${task.id}`),
          type: "subagent.updated" as const,
          threadId: input.threadId,
          runId: input.runId,
          nodeId: task.id,
          driver,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: input.now,
          payload: {
            id: task.id,
            threadId: input.threadId,
            runId: input.runId,
            parentNodeId: input.rootNodeId,
            origin: "app_owned" as const,
            createdBy: "agent" as const,
            driver,
            providerInstanceId: modelSelection.instanceId,
            providerThreadId: null,
            childThreadId: null,
            nativeTaskRef: null,
            prompt: "Inspect the delivered ownership edge.",
            title: null,
            model: null,
            completionWake: input.completionWake ?? "settled_only",
            completionDelivery: {
              state: task.deliveryState,
              observedByRunId: task.deliveryState === "acknowledged" ? input.runId : null,
            },
            status: "completed" as const,
            result: "child finished",
            startedAt: input.now,
            completedAt: input.now,
            updatedAt: input.now,
          },
        })),
      ],
    });
  });

it.layer(layerTest)("delegated completion delivery repairs", (it) => {
  it.effect.each([
    // The delivery run has ended, but the successor delivery is not claimed yet.
    { name: "reserved", reserved: true, held: ["subagent"], parentRunStatus: "completed" as const },
    // No delivery will claim it, so it must not hold the parent forever.
    { name: "unreserved", reserved: false, held: [], parentRunStatus: "completed" as const },
    // A checkpoint rollback hides the run's items but keeps its cohort open, and a later run settles.
    { name: "rolled back", reserved: true, held: [], parentRunStatus: "rolled_back" as const },
  ])(
    "holds an idle parent on a pending finished task only while $name",
    ({ name, reserved, held, parentRunStatus }) =>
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
      }),
  );
  it.effect(
    "interrupting a completion wake disposes both cohorts without reviving them on late results",
    () =>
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
      }),
  );

  it.effect("acceptance batches pending siblings without acknowledging their results", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("mailbox-batch");
      const runId = RunId.make("mailbox-parent");
      const taskId = NodeId.make("mailbox-first");
      const messageId = MessageId.make(`message:delegated-delivery:${threadId}`);
      yield* seedParentWithTerminalTask({
        threadId,
        runId,
        projectId: ProjectId.make("mailbox-project"),
        rootNodeId: NodeId.make("mailbox-root"),
        taskId,
        deliveryState: "claimed",
        completionWake: "always",
        deliveryTaskIds: [taskId],
        now,
      });
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const task = projection.subagents[0]!;
      const pendingIds = [NodeId.make("mailbox-second"), NodeId.make("mailbox-third")];
      yield* sink.write({
        events: [
          {
            id: EventId.make("mailbox-message"),
            type: "message.updated",
            threadId,
            runId,
            occurredAt: now,
            payload: {
              id: messageId,
              threadId,
              runId,
              nodeId: task.parentNodeId,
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
          ...pendingIds.map((id) => ({
            id: EventId.make(`event:${id}`),
            type: "subagent.updated" as const,
            threadId,
            runId,
            nodeId: id,
            occurredAt: now,
            payload: {
              ...task,
              id,
              completionDelivery: { state: "pending" as const, observedByRunId: null },
            },
          })),
        ],
      });
      // The dispatch also offers the next wake after its commit; only the acceptance's own reads count.
      const acceptReads: string[] = [];
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (time, exit) => {
            end(time, exit);
            const query = span.attributes.get("db.query.text");
            let parent = Option.getOrUndefined(span.parent);
            while (
              parent?._tag === "Span" &&
              parent.name !== "orchestrationV2.notificationAccepted"
            ) {
              parent = Option.getOrUndefined(parent.parent);
            }
            if (typeof query === "string" && parent !== undefined) acceptReads.push(query);
          };
          return span;
        },
      });
      yield* orchestrator
        .dispatch({
          type: "notification.delivery.accept",
          commandId: CommandId.make("accept-first"),
          threadId,
          messageId,
        })
        .pipe(Effect.withTracer(tracer));
      const projectionReads = acceptReads.filter((query) =>
        query.includes("FROM orchestration_v2_projection_"),
      );
      assert.isNotEmpty(projectionReads);
      for (const query of projectionReads) {
        assert.notMatch(
          query,
          /FROM orchestration_v2_projection_(nodes|turn_items|run_attempts)\b/,
        );
        if (query.includes("FROM orchestration_v2_projection_messages")) {
          assert.isTrue(query.includes("message_id IN") || query.includes("COUNT(*)"), query);
        }
        if (/SELECT payload_json\s+FROM orchestration_v2_projection_runs\b/.test(query)) {
          assert.include(query, "run_id IN");
        }
      }
      const accepted = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(
        accepted.subagents.find((row) => row.id === taskId)?.completionDelivery?.state,
        "delivered",
      );
      const cohort = accepted.runs.find((row) => row.id === runId)?.delegatedCompletion;
      assert.deepEqual(cohort?.delivery?.taskIds, pendingIds);
      assert.equal(cohort?.delivery?.generation, 2);
      for (const id of pendingIds) {
        assert.deepEqual(accepted.subagents.find((row) => row.id === id)?.completionDelivery, {
          state: "claimed",
          observedByRunId: null,
        });
      }
      yield* orchestrator.dispatch({
        type: "notification.delivery.accept",
        commandId: CommandId.make("repeat-old-acceptance"),
        threadId,
        messageId,
      });
      const duplicate = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(duplicate.runs.find((row) => row.id === runId)?.delegatedCompletion, cohort);
    }),
  );

  it.effect("acceptance batches a settled_only sibling once its spawning run ended", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("mailbox-mixed");
      const runId = RunId.make("mailbox-mixed-parent");
      const taskId = NodeId.make("mailbox-mixed-always");
      const siblingId = NodeId.make("mailbox-mixed-settled-only");
      const messageId = MessageId.make(`message:delegated-delivery:${threadId}`);
      yield* seedParentWithTerminalTask({
        threadId,
        runId,
        projectId: ProjectId.make("mailbox-mixed-project"),
        rootNodeId: NodeId.make("mailbox-mixed-root"),
        taskId,
        deliveryState: "claimed",
        completionWake: "always",
        deliveryTaskIds: [taskId],
        now,
      });
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const task = projection.subagents[0]!;
      const spawningRun = projection.runs.find((row) => row.id === runId)!;
      yield* sink.write({
        events: [
          {
            ...runEvent({ threadId, runId, ordinal: 1, status: "cancelled", now }),
            payload: { ...spawningRun, status: "cancelled" as const, completedAt: now },
          },
          runEvent({
            threadId,
            runId: RunId.make("mailbox-mixed-continuation"),
            ordinal: 2,
            status: "running",
            now,
          }),
          {
            id: EventId.make("mailbox-mixed-message"),
            type: "message.updated",
            threadId,
            runId,
            occurredAt: now,
            payload: {
              id: messageId,
              threadId,
              runId,
              nodeId: task.parentNodeId,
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
          {
            id: EventId.make(`event:${siblingId}`),
            type: "subagent.updated" as const,
            threadId,
            runId,
            nodeId: siblingId,
            occurredAt: now,
            payload: {
              ...task,
              id: siblingId,
              completionWake: "settled_only" as const,
              completionDelivery: { state: "pending" as const, observedByRunId: null },
            },
          },
        ],
      });
      yield* orchestrator.dispatch({
        type: "notification.delivery.accept",
        commandId: CommandId.make("accept-mixed"),
        threadId,
        messageId,
      });
      const accepted = yield* orchestrator.getThreadProjection(threadId);
      const cohort = accepted.runs.find((row) => row.id === runId)?.delegatedCompletion;
      assert.deepEqual(cohort?.delivery?.taskIds, [siblingId]);
      assert.equal(
        accepted.subagents.find((row) => row.id === siblingId)?.completionDelivery?.state,
        "claimed",
      );
    }),
  );

  it.effect("builds completion text and metadata from the same live cohort", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:delegated-delivery-live-cohort");
      const projectId = ProjectId.make("project:delegated-delivery-live-cohort");
      const runId = RunId.make("run:delegated-delivery-live-cohort");
      const rootNodeId = NodeId.make("node:delegated-delivery-live-cohort-root");
      const firstTaskId = NodeId.make("node:delegated-delivery-live-cohort-first");
      const secondTaskId = NodeId.make("node:delegated-delivery-live-cohort-second");
      const messageId = MessageId.make(`message:delegated-delivery:${threadId}`);

      yield* seedParentWithTerminalTask({
        threadId,
        projectId,
        runId,
        rootNodeId,
        taskId: firstTaskId,
        deliveryState: "claimed",
        completionWake: "always",
        deliveryTaskIds: [firstTaskId, secondTaskId],
        now,
      });

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:delegated-delivery-live-cohort"),
        threadId,
        messageId,
        text: `Delegated task ${firstTaskId} reached a terminal state.`,
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
        delegatedCompletion: {
          parentRunId: runId,
          generation: 1,
          taskIds: [firstTaskId],
        },
      });

      const projection = yield* orchestrator.getThreadProjection(threadId);
      const message = projection.messages.find((candidate) => candidate.id === messageId);
      assert.deepEqual(message?.delegatedCompletion?.taskIds, [firstTaskId, secondTaskId]);
      assert.include(message?.text ?? "", String(firstTaskId));
      assert.include(message?.text ?? "", String(secondTaskId));
      assert.include(message?.text ?? "", "task_status");
      assert.include(message?.text ?? "", "child finished");
    }),
  );

  it.effect("counts already delivered siblings in the completion notice", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:delegated-delivery-notice-count");
      const runId = RunId.make("run:delegated-delivery-notice-count");
      const firstTaskId = NodeId.make("node:delegated-delivery-notice-count-first");
      const secondTaskId = NodeId.make("node:delegated-delivery-notice-count-second");

      yield* seedParentWithTerminalTask({
        threadId,
        projectId: ProjectId.make("project:delegated-delivery-notice-count"),
        runId,
        rootNodeId: NodeId.make("node:delegated-delivery-notice-count-root"),
        taskId: firstTaskId,
        deliveryState: "claimed",
        completionWake: "always",
        deliveryTaskIds: [firstTaskId, secondTaskId],
        parentRunStatus: "completed",
        siblingTasks: [
          { id: secondTaskId, deliveryState: "claimed" },
          {
            id: NodeId.make("node:delegated-delivery-notice-count-earlier"),
            deliveryState: "delivered",
          },
        ],
        now,
      });

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:delegated-delivery-notice-count"),
        threadId,
        messageId: MessageId.make(`message:delegated-delivery:${threadId}`),
        text: "Delegated tasks reached a terminal state.",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
        delegatedCompletion: { parentRunId: runId, generation: 1, taskIds: [firstTaskId] },
      });

      const projection = yield* orchestrator.getThreadProjection(threadId);
      const notice = projection.turnItems.find((item) => item.type === "notification");
      assert.match(
        notice?.type === "notification" ? notice.summary : "",
        /^2 of 3 delegated tasks finished:/,
      );
    }),
  );

  it.effect.each([
    { name: "no result is waiting", delivery: "none", compacts: true },
    { name: "a result is waiting to be sent", delivery: "pending", compacts: false },
    { name: "a result was just sent", delivery: "sent", compacts: false },
  ] as const)("compacts before the cache expires only when $name", ({ delivery, compacts }) =>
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
    }),
  );

  it.effect.each([
    {
      name: "oversized UTF-8 result",
      first: "界".repeat(6_000),
      second: "small result",
      inlineFirst: false,
      inlineSecond: true,
    },
    {
      name: "combined results",
      first: "a".repeat(10_000),
      second: "b".repeat(10_000),
      inlineFirst: true,
      inlineSecond: false,
    },
  ])("uses task_status for $name beyond the inline budget", (testCase) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make(`thread:inline-budget:${testCase.name}`);
      const runId = RunId.make(`run:inline-budget:${testCase.name}`);
      const firstTaskId = NodeId.make(`node:inline-first:${testCase.name}`);
      const secondTaskId = NodeId.make(`node:inline-second:${testCase.name}`);
      const messageId = MessageId.make(`message:delegated-delivery:${threadId}`);
      yield* seedParentWithTerminalTask({
        threadId,
        projectId: ProjectId.make(`project:inline-budget:${testCase.name}`),
        runId,
        rootNodeId: NodeId.make(`node:inline-budget:${testCase.name}`),
        taskId: firstTaskId,
        deliveryState: "claimed",
        completionWake: "always",
        deliveryTaskIds: [firstTaskId, secondTaskId],
        now,
      });
      const parent = yield* orchestrator.getThreadProjection(threadId);
      const task = parent.subagents[0]!;
      yield* sink.write({
        events: [
          { id: firstTaskId, result: testCase.first, status: "failed" as const },
          { id: secondTaskId, result: testCase.second, status: "cancelled" as const },
        ].map(({ id, result, status }) => ({
          id: EventId.make(`event:inline-budget:${id}`),
          type: "subagent.updated" as const,
          threadId,
          runId,
          nodeId: id,
          occurredAt: now,
          payload: {
            ...task,
            id,
            result,
            status,
            title: "Inspect regression",
            childThreadId: ThreadId.make(`thread:inline-budget-child:${id}`),
          },
        })),
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`command:inline-budget:${testCase.name}`),
        threadId,
        messageId,
        text: "Delegated tasks completed.",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
        delegatedCompletion: {
          parentRunId: runId,
          generation: 1,
          taskIds: [firstTaskId, secondTaskId],
        },
      });
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const message = projection.messages.find((candidate) => candidate.id === messageId)!;
      assert.equal(message.text.includes(testCase.first), testCase.inlineFirst);
      assert.equal(message.text.includes(testCase.second), testCase.inlineSecond);
      const deferredTaskId = testCase.inlineFirst ? secondTaskId : firstTaskId;
      assert.include(
        message.text,
        `Delegated task ${deferredTaskId} (Inspect regression) in child thread thread:inline-budget-child:${deferredTaskId} [${testCase.inlineFirst ? "cancelled" : "failed"}]`,
      );
      assert.include(message.text, `Use task_status with taskId ${deferredTaskId}`);
      assert.deepEqual(message.delegatedCompletion?.taskIds, [firstTaskId, secondTaskId]);
      assert.equal(
        projection.subagents.find((candidate) => candidate.id === deferredTaskId)?.result,
        testCase.inlineFirst ? testCase.second : testCase.first,
      );
    }),
  );

  it.effect("does not re-offer when wake-policy upgrades after delivered ownership settled", () =>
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
    }),
  );

  it.effect(
    "treats repeated acknowledge and dispose with distinct command IDs as successful no-ops",
    () =>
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
          (stored) =>
            stored.event.type === "subagent.updated" && stored.event.payload.id === taskId,
        );
        const secondAckTask = secondAck.storedEvents.find(
          (stored) =>
            stored.event.type === "subagent.updated" && stored.event.payload.id === taskId,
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
        assert.deepEqual(
          secondAckTask.event.payload.updatedAt,
          firstAckTask.event.payload.updatedAt,
        );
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
          (stored) =>
            stored.event.type === "subagent.updated" && stored.event.payload.id === taskId,
        );
        const secondDisposeTask = secondDispose.storedEvents.find(
          (stored) =>
            stored.event.type === "subagent.updated" && stored.event.payload.id === taskId,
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
      }),
  );

  it.effect("acknowledging a queued wake's results rewrites it, then cancels it", () =>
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
      assert.equal(
        cancelled.nodes.find((node) => node.id === wake.rootNodeId)?.status,
        "cancelled",
      );
      assert.isNull(cancelled.runs.find((run) => run.id === runId)?.delegatedCompletion?.delivery);
    }),
  );

  it.effect.each([
    { command: "acknowledge", before: "running", after: "failed", capture: false },
    { command: "acknowledge", before: "waiting", after: "completed", capture: true },
    { command: "accept", before: "waiting", after: "completed", capture: true },
    { command: "wake-policy", before: "running", after: "completed", capture: true },
  ] as const)(
    "keeps a $after run that settled between $command's read and commit",
    ({ command, before, after, capture }) =>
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
      }),
  );
});

const reconcileCommandId = (name: string) => CommandId.make(`command:runtime-reconcile:${name}`);

const parentProviderThreadId = (threadId: ThreadId) =>
  ProviderThreadId.make(`provider-thread:${String(threadId).replace("thread:", "")}`);

const runEvent = (input: {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly ordinal: number;
  readonly status: OrchestrationV2Run["status"];
  readonly now: DateTime.Utc;
  readonly providerThreadId?: ProviderThreadId;
  readonly userMessageId?: MessageId;
  readonly delegatedCompletion?: OrchestrationV2Run["delegatedCompletion"];
}) => ({
  id: EventId.make(`event:${input.runId}:${input.status}`),
  type: "run.updated" as const,
  threadId: input.threadId,
  runId: input.runId,
  providerInstanceId: modelSelection.instanceId,
  occurredAt: input.now,
  payload: {
    id: input.runId,
    threadId: input.threadId,
    ordinal: input.ordinal,
    providerInstanceId: modelSelection.instanceId,
    modelSelection,
    providerThreadId: input.providerThreadId ?? null,
    userMessageId: input.userMessageId ?? MessageId.make(`message:${input.runId}`),
    rootNodeId: null,
    activeAttemptId: null,
    status: input.status,
    requestedAt: input.now,
    startedAt: input.now,
    completedAt: input.status === "running" ? null : input.now,
    checkpointId: null,
    contextHandoffId: null,
    ...(input.delegatedCompletion === undefined
      ? {}
      : { delegatedCompletion: input.delegatedCompletion }),
  },
});

const subagentTurnItemEvent = (input: {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly taskId: NodeId;
  readonly childThreadId: ThreadId | null;
  readonly status: "running" | "completed";
  readonly now: DateTime.Utc;
}) => ({
  id: EventId.make(`event:${input.taskId}:turn-item:${input.status}`),
  type: "turn-item.updated" as const,
  threadId: input.threadId,
  runId: input.runId,
  nodeId: input.taskId,
  driver,
  occurredAt: input.now,
  payload: {
    id: TurnItemId.make(`turn-item:${input.taskId}`),
    threadId: input.threadId,
    runId: input.runId,
    nodeId: input.taskId,
    providerThreadId: parentProviderThreadId(input.threadId),
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: input.status,
    title: "Review the diff",
    startedAt: input.now,
    completedAt: input.status === "running" ? null : input.now,
    updatedAt: input.now,
    type: "subagent" as const,
    subagentId: input.taskId,
    origin: "app_owned" as const,
    driver,
    providerInstanceId: modelSelection.instanceId,
    childThreadId: input.childThreadId,
    prompt: "Review the diff.",
    result: input.status === "running" ? null : "child finished",
  },
});

// A delegated child with a running task on the parent and a running run of its own.
const delegateChild = (input: {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly runId: RunId;
  readonly rootNodeId: NodeId;
  readonly name: string;
  readonly turnItem?: boolean;
  readonly now: DateTime.Utc;
}) =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const taskId = NodeId.make(`node:${input.name}`);
    const childThreadId = ThreadId.make(`thread:${input.name}`);
    const run = runEvent({
      threadId: childThreadId,
      runId: RunId.make(`run:${input.name}`),
      ordinal: 1,
      status: "running",
      now: input.now,
    });
    yield* sink.write({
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
              parentThreadId: input.threadId,
              relationshipToParent: "subagent",
              rootThreadId: input.threadId,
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
          threadId: input.threadId,
          runId: input.runId,
          nodeId: taskId,
          driver,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: input.now,
          payload: {
            id: taskId,
            threadId: input.threadId,
            runId: input.runId,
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
        ...(input.turnItem === true
          ? [
              subagentTurnItemEvent({
                threadId: input.threadId,
                runId: input.runId,
                taskId,
                childThreadId,
                status: "running",
                now: input.now,
              }),
            ]
          : []),
        run,
      ],
    });
    return { task: { id: taskId }, childThreadId, run: run.payload };
  });

const seedRestartCancelledChild = (input: {
  readonly parentThreadId: ThreadId;
  readonly projectId: ProjectId;
  readonly parentRunId: RunId;
  readonly rootNodeId: NodeId;
  readonly name: string;
  readonly completionWake: "always" | "settled_only";
  readonly continuationPending: boolean;
  readonly runStatus?: "cancelled" | "completed" | "interrupted";
  readonly lostWork?: OrchestrationV2Run["restartCancelledBackgroundWork"];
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
            completionWake: input.completionWake,
            status: "running",
            result: null,
            startedAt: input.now,
            completedAt: null,
            updatedAt: input.now,
          },
        },
      ],
    });
    const childRun = runEvent({
      threadId: childThreadId,
      runId: childRunId,
      ordinal: 1,
      status: input.runStatus ?? "cancelled",
      now: input.now,
    });
    yield* eventSink.writeWithEffects({
      commandId: reconcileCommandId(input.name),
      events: [
        input.lostWork === undefined
          ? childRun
          : {
              ...childRun,
              payload: { ...childRun.payload, restartCancelledBackgroundWork: input.lostWork },
            },
      ],
      effects: input.continuationPending
        ? [
            {
              id: `effect:restart-continuation:${childRunId}`,
              commandId: reconcileCommandId(input.name),
              threadId: childThreadId,
              request: { type: "provider-runtime.continue", sourceRunId: childRunId },
            },
          ]
        : [],
    });
    return { taskId, childThreadId, childRunId };
  });

// Parent spawned two always-wake tasks: the incoming one's completion wake is queued behind a busy
// run while the sibling's child run is still going.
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

it.layer(layerContinuationWorkerTest)("interrupted completion wakes", (it) => {
  it.effect.each([
    { name: "an interrupt keeps", holdQueue: false, siblingFinishesFirst: false },
    { name: "Stop disposes", holdQueue: true, siblingFinishesFirst: false },
    { name: "an interrupt reserves", holdQueue: false, siblingFinishesFirst: true },
  ])("$name a completion wake's other siblings", ({ holdQueue, siblingFinishesFirst }) =>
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
    }),
  );

  it.effect("cancelling a queued completion wake keeps its other siblings", () =>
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
    }),
  );

  it.effect("settling with a queued completion wake disposes its running siblings", () =>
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
          event.type === "run.updated" && event.payload.id === wake.id
            ? [event.payload.status]
            : [],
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
        afterLateResult.runs.find((run) => run.id === originRunId)?.delegatedCompletion
          ?.disposition,
        "disposed",
      );
      assert.equal(afterLateResult.thread.settledOverride, "settled");
    }),
  );
});

it.layer(Layer.merge(layerTest, ProviderContinuationRequests.layer))(
  "subagent follow-ups",
  (it) => {
    it.effect("keeps an idle parent waiting until each finished task's wake is dispatched", () =>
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
        const finish = Effect.fn(function* (
          child: Effect.Success<ReturnType<typeof delegateChild>>,
        ) {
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
      }),
    );

    it.effect("a late unobserved read wakes a pending result without restarting", () =>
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
      }),
    );

    it.effect("recovers a reserved delivery without loading conversation history", () =>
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
      }),
    );
    it.effect.each(["local", "remote", "remote-disposed"] as const)(
      "keeps checkpoint completion and %s ownership through a nested wake",
      (ownership) =>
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
          assert.deepEqual(committedParentRun?.delegatedCompletion?.delivery?.taskIds, [
            child.taskId,
          ]);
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
          const deliveryRun = delivered.runs.find(
            (run) => run.userMessageId === delivery.messageId,
          );
          assert.isDefined(deliveryRun);
          assert.notEqual(deliveryRun?.status, "queued");
          if (ownership === "local")
            assert.equal(deliveryRun?.delegatedTaskId, waiting.delegatedTaskId);
          else {
            assert.deepEqual(deliveryRun?.remoteDelegation, selector);
            assert.isUndefined(deliveryRun?.delegatedTaskId);
          }
        }),
    );
    it.effect("pauses queued follow-up cards and resumes them", () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const parentThreadId = ThreadId.make("thread:held-followup-parent");
        const projectId = ProjectId.make("project:held-followup");
        const parentRunId = RunId.make("run:held-followup-parent");
        const rootNodeId = NodeId.make("node:held-followup-parent");
        yield* seedParentWithTerminalTask({
          threadId: parentThreadId,
          projectId,
          runId: parentRunId,
          rootNodeId,
          taskId: NodeId.make("node:held-followup-seed"),
          deliveryState: "acknowledged",
          now,
        });
        const child = yield* seedRestartCancelledChild({
          parentThreadId,
          projectId,
          parentRunId,
          rootNodeId,
          name: "held-followup-child",
          completionWake: "always",
          continuationPending: false,
          runStatus: "completed",
          now,
        });
        yield* orchestrator.recoverDelegatedTasks;
        const send = (name: string) =>
          orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "agent",
            creationSource: "mcp",
            commandId: CommandId.make(`command:held-followup:${name}`),
            threadId: child.childThreadId,
            senderThreadId: parentThreadId,
            messageId: MessageId.make(`message:held-followup:${name}`),
            text: name,
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
          });
        yield* send("active");
        yield* send("queued");
        const before = yield* orchestrator.getThreadProjection(child.childThreadId);
        const active = before.runs.find((run) => run.ordinal === 2)!;
        const queued = before.runs.find((run) => run.ordinal === 3)!;
        assert.equal(queued.status, "queued");
        const waitForStatus = (afterSequence: number, status: string) =>
          eventSink.stream({ afterSequence, eventType: "subagent.updated" }).pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "subagent.updated" &&
                stored.event.payload.id === queued.delegatedTaskId &&
                stored.event.payload.status === status,
            ),
            Stream.take(1),
            Stream.runHead,
          );
        const afterSequence = yield* eventSink.latestSequence();
        yield* orchestrator.dispatch({
          type: "thread.stop",
          threadId: child.childThreadId,
          commandId: CommandId.make("command:held-followup:stop"),
        });
        yield* waitForStatus(afterSequence, "idle");
        const paused = yield* orchestrator.getThreadProjection(parentThreadId);
        const task = paused.subagents.find((row) => row.id === queued.delegatedTaskId)!;
        assert.equal(task.status, "idle");
        assert.isNull(task.result);
        assert.equal(paused.nodes.find((row) => row.id === task.id)?.status, "idle");
        assert.equal(
          paused.turnItems.find((row) => row.type === "subagent" && row.subagentId === task.id)
            ?.status,
          "idle",
        );
        const endedSequence = yield* eventSink.latestSequence();
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("event:held-followup-active-ended"),
              type: "run.updated",
              threadId: child.childThreadId,
              runId: active.id,
              occurredAt: now,
              payload: { ...active, status: "interrupted", startedAt: now, completedAt: now },
            },
          ],
        });
        const activeTask = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
          (row) => row.id === active.delegatedTaskId,
        )!;
        if (activeTask.result === null) {
          yield* eventSink
            .stream({ afterSequence: endedSequence, eventType: "subagent.updated" })
            .pipe(
              Stream.filter(
                (stored) =>
                  stored.event.type === "subagent.updated" &&
                  stored.event.payload.id === active.delegatedTaskId &&
                  stored.event.payload.status === "interrupted",
              ),
              Stream.take(1),
              Stream.runHead,
            );
        }
        const shell = (yield* orchestrator.getShellSnapshot()).threads.find(
          (row) => row.id === parentThreadId,
        )!;
        assert.isFalse((shell.pendingBackgroundTasks ?? []).some((row) => row.taskId === task.id));
        const resumeSequence = yield* eventSink.latestSequence();
        yield* orchestrator.dispatch({
          type: "queue.resume",
          threadId: child.childThreadId,
          commandId: CommandId.make("command:held-followup:resume"),
        });
        yield* waitForStatus(resumeSequence, "running");
        const resumed = yield* orchestrator.getThreadProjection(parentThreadId);
        assert.equal(resumed.subagents.find((row) => row.id === task.id)?.status, "running");
        assert.isNull(resumed.subagents.find((row) => row.id === task.id)?.result);

        const started = (yield* orchestrator.getThreadProjection(child.childThreadId)).runs.find(
          (run) => run.id === queued.id,
        )!;
        const waitingSequence = yield* eventSink.latestSequence();
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("event:held-followup-waiting"),
              type: "run.updated",
              threadId: child.childThreadId,
              runId: started.id,
              occurredAt: now,
              payload: { ...started, status: "waiting" },
            },
          ],
        });
        yield* waitForStatus(waitingSequence, "waiting");
        const waiting = yield* orchestrator.getThreadProjection(parentThreadId);
        assert.equal(waiting.subagents.find((row) => row.id === task.id)?.status, "waiting");
        assert.equal(waiting.nodes.find((row) => row.id === task.id)?.status, "waiting");
      }),
    );

    it.effect("checkpoint retry releases a pending sibling after its wake offer failed", () =>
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
        const run = started.runs.find(
          (candidate) => candidate.userMessageId === delivery.messageId,
        )!;
        const scopeId = started.nodes.find(
          (node) => node.id === run.rootNodeId,
        )!.checkpointScopeId!;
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
      }),
    );

    it.effect.each(["live", "checkpoint-retry", "checkpoint-offer-retry"] as const)(
      "delivers the run a background command's wake starts after the original result (%s)",
      (delivery) =>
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
              const first = yield* Effect.exit(
                orchestrator.recoverDelegatedTask(child.childThreadId),
              );
              assert.isTrue(Exit.isFailure(first));
              const committed = (yield* orchestrator.getThreadProjection(
                parentThreadId,
              )).subagents.find((task) => task.id === run.delegatedTaskId)!;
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
                transfer.type === "subagent_result" &&
                transfer.sourceThreadId === child.childThreadId,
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
        }),
    );

    // The child's follow-up run sends `t3_thread_send` to its own thread before it ends.
    const startSelfQueuedFollowup = (name: string) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        const now = yield* DateTime.now;
        const parentThreadId = ThreadId.make(`thread:${name}-parent`);
        const projectId = ProjectId.make(`project:${name}`);
        const parentRunId = RunId.make(`run:${name}-parent`);
        const rootNodeId = NodeId.make(`node:${name}-parent`);
        yield* seedParentWithTerminalTask({
          threadId: parentThreadId,
          projectId,
          runId: parentRunId,
          rootNodeId,
          taskId: NodeId.make(`node:${name}-seed`),
          deliveryState: "acknowledged",
          now,
        });
        const child = yield* seedRestartCancelledChild({
          parentThreadId,
          projectId,
          parentRunId,
          rootNodeId,
          name: `${name}-child`,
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
          commandId: CommandId.make(`command:${name}-ack`),
          parentThreadId,
          taskId: child.taskId,
          observedByRunId: parentRunId,
        });
        const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs.find(
          (run) => run.id === parentRunId,
        )!;
        yield* eventSink.write({
          commandId: reconcileCommandId(`${name}-parent-finished`),
          events: [
            {
              id: EventId.make(`event:${name}-parent-finished`),
              type: "run.updated",
              threadId: parentThreadId,
              runId: parentRunId,
              occurredAt: now,
              payload: { ...parentRun, status: "completed", completedAt: now },
            },
          ],
        });
        const followupMessageId = MessageId.make(`message:${name}`);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "agent",
          creationSource: "mcp",
          commandId: CommandId.make(`command:${name}`),
          threadId: child.childThreadId,
          senderThreadId: parentThreadId,
          messageId: followupMessageId,
          text: "Check the same work again.",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });
        const queuedRun = (yield* orchestrator.getThreadProjection(child.childThreadId)).runs.find(
          (row) => row.userMessageId === followupMessageId,
        )!;
        const followupTaskId = queuedRun.delegatedTaskId;
        assert.isDefined(followupTaskId);
        const followupRun = { ...queuedRun, status: "running" as const, startedAt: now };
        yield* eventSink.write({
          commandId: reconcileCommandId(`${name}-running`),
          events: [
            {
              id: EventId.make(`event:${name}-running`),
              type: "run.updated",
              threadId: child.childThreadId,
              runId: followupRun.id,
              occurredAt: now,
              payload: followupRun,
            },
          ],
        });
        const selfQueuedMessageId = MessageId.make(`message:${name}-self-send`);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "agent",
          creationSource: "mcp",
          commandId: CommandId.make(`command:${name}-self-send`),
          threadId: child.childThreadId,
          senderThreadId: child.childThreadId,
          messageId: selfQueuedMessageId,
          text: "Finish the work after this turn.",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
        });
        const selfQueuedRun = (yield* orchestrator.getThreadProjection(
          child.childThreadId,
        )).runs.find((row) => row.userMessageId === selfQueuedMessageId)!;
        assert.equal(selfQueuedRun.status, "queued");
        const finishRun = (step: string, run: OrchestrationV2Run, text: string) =>
          eventSink.write({
            commandId: reconcileCommandId(`${name}-${step}`),
            events: [
              {
                id: EventId.make(`event:${name}-${step}:result`),
                type: "message.updated",
                threadId: child.childThreadId,
                runId: run.id,
                occurredAt: now,
                payload: {
                  id: MessageId.make(`message:${name}-${step}:result`),
                  threadId: child.childThreadId,
                  runId: run.id,
                  nodeId: null,
                  role: "assistant",
                  text,
                  attachments: [],
                  streaming: false,
                  createdBy: "agent",
                  creationSource: "server",
                  createdAt: now,
                  updatedAt: now,
                },
              },
              {
                id: EventId.make(`event:${name}-${step}:finished`),
                type: "run.updated",
                threadId: child.childThreadId,
                runId: run.id,
                occurredAt: now,
                payload: { ...run, status: "completed", startedAt: now, completedAt: now },
              },
            ],
          });
        const removeSelfQueuedRun = orchestrator.dispatch({
          type: "queued-run.cancel",
          commandId: CommandId.make(`command:${name}-remove-self-send`),
          threadId: child.childThreadId,
          runId: selfQueuedRun.id,
        });
        const readFollowup = Effect.gen(function* () {
          yield* orchestrator.recoverDelegatedTasks;
          return (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
            (task) => task.id === followupTaskId,
          )!;
        });
        return {
          parentThreadId,
          parentRunId,
          childThreadId: child.childThreadId,
          firstWake,
          followupRun,
          selfQueuedRun,
          finishRun,
          removeSelfQueuedRun,
          readFollowup,
        };
      });

    it.effect("holds a follow-up open while the child's own subagent still runs", () =>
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
        const followupRun = (yield* orchestrator.getThreadProjection(
          child.childThreadId,
        )).runs.find((run) => run.userMessageId === followupMessageId)!;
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
              transfer.type === "subagent_result" &&
              transfer.sourceThreadId === child.childThreadId,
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
      }),
    );

    it.effect.each(["woken", "cancelled"] as const)(
      "holds a follow-up open while the child's awaited background command runs (%s)",
      (ending) =>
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
          const followupRun = (yield* orchestrator.getThreadProjection(
            child.childThreadId,
          )).runs.find((run) => run.userMessageId === followupMessageId)!;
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
            const stopped = (yield* orchestrator.getThreadProjection(
              parentThreadId,
            )).subagents.find((task) => task.id === followupTaskId);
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
        }),
    );

    it.effect("settles a follow-up whose own run started no background work", () =>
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
        const followupRun = (yield* orchestrator.getThreadProjection(
          child.childThreadId,
        )).runs.find((run) => run.userMessageId === followupMessageId)!;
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
      }),
    );

    it.effect("tracks a user's follow-up but not the compaction sent ahead of it", () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const now = yield* DateTime.now;
        const parentThreadId = ThreadId.make("thread:followup-compact-parent");
        const projectId = ProjectId.make("project:followup-compact");
        const parentRunId = RunId.make("run:followup-compact-parent");
        const rootNodeId = NodeId.make("node:followup-compact-parent");
        yield* seedParentWithTerminalTask({
          threadId: parentThreadId,
          projectId,
          runId: parentRunId,
          rootNodeId,
          taskId: NodeId.make("node:followup-compact-seed"),
          deliveryState: "acknowledged",
          now,
        });
        const child = yield* seedRestartCancelledChild({
          parentThreadId,
          projectId,
          parentRunId,
          rootNodeId,
          name: "followup-compact-child",
          completionWake: "always",
          continuationPending: false,
          runStatus: "completed",
          now,
        });
        yield* orchestrator.recoverDelegatedTasks;
        const tasksBefore = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents
          .length;

        const send = (name: string, text: string) =>
          orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`command:followup-compact-${name}`),
            threadId: child.childThreadId,
            messageId: MessageId.make(`message:followup-compact-${name}`),
            text,
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
          });
        yield* send("compact", "/compact");
        yield* send("ask", "Write the next packet.");

        const runs = (yield* orchestrator.getThreadProjection(child.childThreadId)).runs;
        const runOf = (name: string) =>
          runs.find((run) => run.userMessageId === `message:followup-compact-${name}`);
        assert.isDefined(runOf("compact"));
        assert.isUndefined(runOf("compact")?.delegatedTaskId);
        assert.isDefined(runOf("ask")?.delegatedTaskId);
        assert.equal(
          (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.length,
          tasksBefore + 1,
        );
      }),
    );

    it.effect("tracks a run a sibling's send starts on a finished child as the parent's work", () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const now = yield* DateTime.now;
        const parentThreadId = ThreadId.make("thread:followup-sibling-parent");
        const projectId = ProjectId.make("project:followup-sibling");
        const parentRunId = RunId.make("run:followup-sibling-parent");
        const rootNodeId = NodeId.make("node:followup-sibling-parent");
        yield* seedParentWithTerminalTask({
          threadId: parentThreadId,
          projectId,
          runId: parentRunId,
          rootNodeId,
          taskId: NodeId.make("node:followup-sibling-seed"),
          deliveryState: "acknowledged",
          now,
        });
        const child = yield* seedRestartCancelledChild({
          parentThreadId,
          projectId,
          parentRunId,
          rootNodeId,
          name: "followup-sibling-child",
          completionWake: "always",
          continuationPending: false,
          runStatus: "completed",
          now,
        });
        yield* orchestrator.recoverDelegatedTasks;
        const sibling = yield* delegateChild({
          threadId: parentThreadId,
          projectId,
          runId: parentRunId,
          rootNodeId,
          name: "followup-sibling-other-child",
          now,
        });
        const tasksBefore = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents
          .length;

        const messageId = MessageId.make("message:followup-sibling-send");
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "agent",
          creationSource: "mcp",
          commandId: CommandId.make("command:followup-sibling-send"),
          threadId: child.childThreadId,
          senderThreadId: sibling.childThreadId,
          messageId,
          text: "Sleep for a while, then report.",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
        });

        const run = (yield* orchestrator.getThreadProjection(child.childThreadId)).runs.find(
          (row) => row.userMessageId === messageId,
        );
        assert.isDefined(run?.delegatedTaskId);
        const tasks = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents;
        assert.equal(tasks.length, tasksBefore + 1);
        assert.isNull(tasks.find((task) => task.id === run?.delegatedTaskId)?.result);
      }),
    );

    it.effect("settles a follow-up when its own work ends while another's still runs", () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const parentThreadId = ThreadId.make("thread:followup-own-work-parent");
        const projectId = ProjectId.make("project:followup-own-work");
        const parentRunId = RunId.make("run:followup-own-work-parent");
        const rootNodeId = NodeId.make("node:followup-own-work-parent");
        yield* seedParentWithTerminalTask({
          threadId: parentThreadId,
          projectId,
          runId: parentRunId,
          rootNodeId,
          taskId: NodeId.make("node:followup-own-work-seed"),
          deliveryState: "acknowledged",
          now,
        });
        const child = yield* seedRestartCancelledChild({
          parentThreadId,
          projectId,
          parentRunId,
          rootNodeId,
          name: "followup-own-work-child",
          completionWake: "always",
          continuationPending: false,
          runStatus: "completed",
          now,
        });
        yield* orchestrator.recoverDelegatedTasks;
        const parent = yield* orchestrator.getThreadProjection(parentThreadId);
        const childProviderThread = {
          ...parent.providerThreads[0]!,
          id: ProviderThreadId.make("provider-thread:followup-own-work-child"),
          appThreadId: child.childThreadId,
        };
        const awaited = (taskId: string) => ({
          taskId,
          kind: "command" as const,
          awaited: true as const,
        });
        const roster = (name: string, runId: RunId, tasks: ReadonlyArray<string>) => ({
          id: EventId.make(`event:followup-own-work-roster-${name}`),
          type: "provider-thread.updated" as const,
          threadId: child.childThreadId,
          runId,
          driver,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: now,
          payload: { ...childProviderThread, pendingBackgroundTasks: tasks.map(awaited) },
        });
        const settledTask = (taskId: NodeId, afterSequence: number) =>
          eventSink.stream({ afterSequence, eventType: "subagent.updated" }).pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "subagent.updated" &&
                stored.event.payload.id === taskId &&
                stored.event.payload.status === "completed",
            ),
            Stream.take(1),
            Stream.runDrain,
          );
        const send = (name: string) =>
          Effect.gen(function* () {
            const messageId = MessageId.make(`message:followup-own-work-send-${name}`);
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "agent",
              creationSource: "mcp",
              commandId: CommandId.make(`command:followup-own-work-send-${name}`),
              threadId: child.childThreadId,
              senderThreadId: parentThreadId,
              messageId,
              text: `Start build ${name} in the background and wait on it.`,
              attachments: [],
              dispatchMode: { type: "queue_after_active" },
            });
            return (yield* orchestrator.getThreadProjection(child.childThreadId)).runs.find(
              (run) => run.userMessageId === messageId,
            )!;
          });

        // Follow-up A starts awaited build a, answers and ends its turn.
        const runA = yield* send("a");
        yield* eventSink.write({
          commandId: reconcileCommandId("followup-own-work-a-ended"),
          events: [
            roster("a", runA.id, ["a"]),
            {
              id: EventId.make("event:followup-own-work-a-answer"),
              type: "message.updated",
              threadId: child.childThreadId,
              runId: runA.id,
              occurredAt: now,
              payload: {
                id: MessageId.make("message:followup-own-work-a-answer"),
                threadId: child.childThreadId,
                runId: runA.id,
                nodeId: null,
                role: "assistant",
                text: "A-DONE",
                attachments: [],
                streaming: false,
                createdBy: "agent",
                creationSource: "server",
                createdAt: now,
                updatedAt: now,
              },
            },
            {
              id: EventId.make("event:followup-own-work-a-completed"),
              type: "run.updated",
              threadId: child.childThreadId,
              runId: runA.id,
              occurredAt: now,
              payload: { ...runA, status: "completed", startedAt: now, completedAt: now },
            },
          ],
        });
        yield* orchestrator.recoverDelegatedTasks;

        // Follow-up B starts awaited build b and is still running.
        const runB = yield* send("b");
        yield* eventSink.write({
          commandId: reconcileCommandId("followup-own-work-b-started"),
          events: [
            {
              id: EventId.make("event:followup-own-work-b-running"),
              type: "run.updated",
              threadId: child.childThreadId,
              runId: runB.id,
              occurredAt: now,
              payload: { ...runB, status: "running", startedAt: now },
            },
            roster("ab", runB.id, ["a", "b"]),
          ],
        });
        // Run updates react in order, so the barrier settling means B's start was handled too.
        const barrier = yield* seedRestartCancelledChild({
          parentThreadId,
          projectId,
          parentRunId,
          rootNodeId,
          name: "followup-own-work-barrier",
          completionWake: "always",
          continuationPending: false,
          runStatus: "completed",
          now,
        });
        const beforeBarrier = yield* eventSink.latestSequence();
        yield* eventSink.write({
          events: [
            {
              ...runEvent({
                threadId: barrier.childThreadId,
                runId: barrier.childRunId,
                ordinal: 1,
                status: "completed",
                now,
              }),
              id: EventId.make("event:followup-own-work-barrier-ended"),
            },
          ],
        });
        yield* settledTask(barrier.taskId, beforeBarrier);
        assert.equal(
          (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
            (task) => task.id === runA.delegatedTaskId,
          )?.status,
          "running",
        );

        // Build a ends; the roster still holds b, and no run update follows.
        const beforeSettle = yield* eventSink.latestSequence();
        yield* eventSink.write({
          commandId: reconcileCommandId("followup-own-work-a-settled"),
          events: [roster("b", runB.id, ["b"])],
        });
        yield* settledTask(runA.delegatedTaskId!, beforeSettle);
        const tasks = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents;
        assert.equal(tasks.find((task) => task.id === runA.delegatedTaskId)?.result, "A-DONE");
        assert.equal(tasks.find((task) => task.id === runB.delegatedTaskId)?.status, "running");
      }),
    );

    it.effect("gives a wake to the follow-up whose run started the work, not a later one", () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const parentThreadId = ThreadId.make("thread:followup-wake-owner-parent");
        const projectId = ProjectId.make("project:followup-wake-owner");
        const parentRunId = RunId.make("run:followup-wake-owner-parent");
        const rootNodeId = NodeId.make("node:followup-wake-owner-parent");
        yield* seedParentWithTerminalTask({
          threadId: parentThreadId,
          projectId,
          runId: parentRunId,
          rootNodeId,
          taskId: NodeId.make("node:followup-wake-owner-seed"),
          deliveryState: "acknowledged",
          now,
        });
        const child = yield* seedRestartCancelledChild({
          parentThreadId,
          projectId,
          parentRunId,
          rootNodeId,
          name: "followup-wake-owner-child",
          completionWake: "always",
          continuationPending: false,
          runStatus: "completed",
          now,
        });
        yield* orchestrator.recoverDelegatedTasks;
        const parent = yield* orchestrator.getThreadProjection(parentThreadId);
        const childProviderThread = {
          ...parent.providerThreads[0]!,
          id: ProviderThreadId.make("provider-thread:followup-wake-owner-child"),
          appThreadId: child.childThreadId,
        };
        const roster = (name: string, runId: RunId, tasks: ReadonlyArray<string>) => ({
          id: EventId.make(`event:followup-wake-owner-roster-${name}`),
          type: "provider-thread.updated" as const,
          threadId: child.childThreadId,
          runId,
          driver,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: now,
          payload: {
            ...childProviderThread,
            pendingBackgroundTasks: tasks.map((taskId) => ({
              taskId,
              kind: "command" as const,
              awaited: true as const,
            })),
          },
        });
        const send = (name: string, text: string) =>
          Effect.gen(function* () {
            const messageId = MessageId.make(`message:followup-wake-owner-send-${name}`);
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "agent",
              creationSource: "mcp",
              commandId: CommandId.make(`command:followup-wake-owner-send-${name}`),
              threadId: child.childThreadId,
              senderThreadId: parentThreadId,
              messageId,
              text,
              attachments: [],
              dispatchMode: { type: "queue_after_active" },
            });
            return (yield* orchestrator.getThreadProjection(child.childThreadId)).runs.find(
              (run) => run.userMessageId === messageId,
            )!;
          });
        const answerAndEnd = (name: string, run: OrchestrationV2Run, text: string) => [
          {
            id: EventId.make(`event:followup-wake-owner-answer-${name}`),
            type: "message.updated" as const,
            threadId: child.childThreadId,
            runId: run.id,
            occurredAt: now,
            payload: {
              id: MessageId.make(`message:followup-wake-owner-answer-${name}`),
              threadId: child.childThreadId,
              runId: run.id,
              nodeId: null,
              role: "assistant" as const,
              text,
              attachments: [],
              streaming: false,
              createdBy: "agent" as const,
              creationSource: "server" as const,
              createdAt: now,
              updatedAt: now,
            },
          },
          {
            id: EventId.make(`event:followup-wake-owner-completed-${name}`),
            type: "run.updated" as const,
            threadId: child.childThreadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "completed" as const, startedAt: now, completedAt: now },
          },
        ];

        // Follow-up A starts an awaited build, replies with a progress note and ends its turn.
        const runA = yield* send("a", "Start the build in the background and report when done.");
        yield* eventSink.write({
          commandId: reconcileCommandId("followup-wake-owner-a-ended"),
          events: [roster("a", runA.id, ["build"]), ...answerAndEnd("a", runA, "STARTED")],
        });
        yield* orchestrator.recoverDelegatedTasks;

        // Follow-up B answers while A's build still runs.
        const runB = yield* send("b", "Reply with exactly NOTED.");
        yield* eventSink.write({
          commandId: reconcileCommandId("followup-wake-owner-b-ended"),
          events: [roster("b", runB.id, ["build"]), ...answerAndEnd("b", runB, "NOTED")],
        });
        yield* orchestrator.recoverDelegatedTasks;
        const beforeWake = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents;
        assert.equal(beforeWake.find((task) => task.id === runB.delegatedTaskId)?.result, "NOTED");
        assert.equal(
          beforeWake.find((task) => task.id === runA.delegatedTaskId)?.status,
          "running",
        );

        // The build finishes and wakes the child, which writes A's final report.
        const wakeMessageId = MessageId.make("message:followup-wake-owner-wake");
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "agent",
          creationSource: "server",
          commandId: CommandId.make("command:followup-wake-owner-wake"),
          threadId: child.childThreadId,
          messageId: wakeMessageId,
          text: "Background activity updated",
          notification: {
            source: { kind: "command" },
            outcome: "completed",
            summary: 'Command "sleep 120" finished',
          },
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
        });
        const wakeRun = (yield* orchestrator.getThreadProjection(child.childThreadId)).runs.find(
          (run) => run.userMessageId === wakeMessageId,
        )!;
        assert.equal(wakeRun.delegatedTaskId, runA.delegatedTaskId);
        yield* eventSink.write({
          commandId: reconcileCommandId("followup-wake-owner-wake-ended"),
          events: [
            roster("settled", wakeRun.id, []),
            ...answerAndEnd("wake", wakeRun, "FINAL REPORT: BUILD-DONE"),
          ],
        });
        yield* orchestrator.recoverDelegatedTasks;

        const childTasks = (yield* orchestrator.getThreadProjection(
          parentThreadId,
        )).subagents.filter((task) => task.childThreadId === child.childThreadId);
        assert.deepEqual(
          childTasks.map((task) => task.id).toSorted(),
          [child.taskId, runA.delegatedTaskId!, runB.delegatedTaskId!].toSorted(),
        );
        const followupA = childTasks.find((task) => task.id === runA.delegatedTaskId);
        assert.equal(followupA?.result, "FINAL REPORT: BUILD-DONE");
      }),
    );

    it.effect("waits for a run the follow-up's child queued on its own thread", () =>
      Effect.gen(function* () {
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        const followup = yield* startSelfQueuedFollowup("self-queued-followup");
        yield* followup.finishRun("handoff", followup.followupRun, "HANDOFF-C");
        const waiting = yield* followup.readFollowup;
        assert.isNull(
          waiting.result,
          "the follow-up task settled on its handoff turn while the run its child queued was pending",
        );
        assert.notEqual(waiting.status, "completed");

        yield* followup.finishRun("final", followup.selfQueuedRun, "FINAL-D");
        const finished = yield* followup.readFollowup;
        assert.equal(finished.status, "completed");
        assert.equal(finished.result, "FINAL-D");
        assert.equal(finished.completionDelivery?.state, "claimed");
        let wake = yield* requests.take;
        while (
          wake.threadId !== followup.parentThreadId ||
          wake.delegatedCompletion?.messageId === followup.firstWake.delegatedCompletion?.messageId
        ) {
          wake = yield* requests.take;
        }
        assert.equal(wake.delegatedCompletion?.parentRunId, followup.parentRunId);
      }),
    );

    it.effect("keeps a follow-up running when the run its child queued is removed early", () =>
      Effect.gen(function* () {
        const followup = yield* startSelfQueuedFollowup("self-queued-removed-early-followup");
        yield* followup.removeSelfQueuedRun;
        const running = yield* followup.readFollowup;
        assert.isNull(running.result);
        assert.equal(running.status, "running");

        yield* followup.finishRun("handoff", followup.followupRun, "HANDOFF-C");
        const finished = yield* followup.readFollowup;
        assert.equal(finished.status, "completed");
        assert.equal(finished.result, "HANDOFF-C");
      }),
    );

    it.effect.each(["removed", "held"] as const)(
      "settles a follow-up on its last turn when the run it queued is %s",
      (ending) =>
        Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const now = yield* DateTime.now;
          const followup = yield* startSelfQueuedFollowup(`self-queued-${ending}-followup`);
          if (ending === "held") {
            yield* eventSink.write({
              commandId: reconcileCommandId("self-queued-held-followup-hold"),
              events: [
                {
                  id: EventId.make("event:self-queued-held-followup-hold"),
                  type: "run.updated",
                  threadId: followup.childThreadId,
                  runId: followup.selfQueuedRun.id,
                  occurredAt: now,
                  payload: { ...followup.selfQueuedRun, queueHeld: true },
                },
              ],
            });
          }
          yield* followup.finishRun("handoff", followup.followupRun, "HANDOFF-C");
          if (ending === "removed") yield* followup.removeSelfQueuedRun;
          const finished = yield* followup.readFollowup;
          assert.equal(finished.status, "completed");
          assert.equal(finished.result, "HANDOFF-C");
        }),
    );

    it.effect("waits for every run its child queued when a later one is moved ahead", () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const followup = yield* startSelfQueuedFollowup("self-queued-reordered-followup");
        const laterMessageId = MessageId.make("message:self-queued-reordered-followup-later");
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "agent",
          creationSource: "mcp",
          commandId: CommandId.make("command:self-queued-reordered-followup-later"),
          threadId: followup.childThreadId,
          senderThreadId: followup.childThreadId,
          messageId: laterMessageId,
          text: "Do this part first.",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
        });
        const later = (yield* orchestrator.getThreadProjection(followup.childThreadId)).runs.find(
          (run) => run.userMessageId === laterMessageId,
        )!;
        yield* orchestrator.dispatch({
          type: "queued-run.reorder",
          commandId: CommandId.make("command:self-queued-reordered-followup-reorder"),
          threadId: followup.childThreadId,
          runId: later.id,
          beforeRunId: followup.selfQueuedRun.id,
        });
        assert.equal((yield* followup.readFollowup).status, "running");
        yield* followup.finishRun("handoff", followup.followupRun, "HANDOFF-C");
        yield* followup.finishRun("later", later, "PART-ONE");
        const waiting = yield* followup.readFollowup;
        assert.isNull(waiting.result, "the follow-up settled while an earlier queued run waited");

        // Promotion moves a queued run after the runs that started ahead of it.
        const promoted = { ...followup.selfQueuedRun, ordinal: later.ordinal + 1 };
        yield* followup.finishRun("final", promoted, "FINAL-D");
        const finished = yield* followup.readFollowup;
        assert.equal(finished.status, "completed");
        assert.equal(finished.result, "FINAL-D");
      }),
    );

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
    it.effect.each(outcomes)(
      "delivers a %s follow-up independently of the original task",
      (outcome) =>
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
            const settled = (yield* orchestrator.getThreadProjection(
              parentThreadId,
            )).subagents.find((task) => task.id === child.taskId)!;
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
              type:
                outcome === "cancelled-before-start" ? "queue_after_active" : "start_immediately",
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
            const continuation = (yield* orchestrator.getThreadProjection(
              child.childThreadId,
            )).runs.find((row) => row.userMessageId === continuationMessageId)!;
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
          const ended =
            outcome === "stopped" || outcome === "interrupted" || outcome === "cancelled";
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
                transfer.type === "subagent_result" &&
                transfer.sourceThreadId === child.childThreadId,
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
            const automatic = (yield* orchestrator.getThreadProjection(
              child.childThreadId,
            )).runs.find((run) => run.userMessageId === automaticMessageId)!;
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
        }),
    );

    it.effect("tracks a child's usage-limit auto-resume as a follow-up", () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const parentThreadId = ThreadId.make("thread:limit-resume-parent");
        const projectId = ProjectId.make("project:limit-resume");
        const parentRunId = RunId.make("run:limit-resume-parent");
        const rootNodeId = NodeId.make("node:limit-resume-parent");
        yield* seedParentWithTerminalTask({
          threadId: parentThreadId,
          projectId,
          runId: parentRunId,
          rootNodeId,
          taskId: NodeId.make("node:limit-resume-seed"),
          deliveryState: "acknowledged",
          now,
        });
        const child = yield* seedRestartCancelledChild({
          parentThreadId,
          projectId,
          parentRunId,
          rootNodeId,
          name: "limit-resume-child",
          completionWake: "always",
          continuationPending: false,
          runStatus: "completed",
          now,
        });
        const childRun = (yield* orchestrator.getThreadProjection(child.childThreadId)).runs[0]!;
        yield* eventSink.write({
          commandId: reconcileCommandId("limit-resume-child-limited"),
          events: [
            {
              id: EventId.make("event:limit-resume-child-failed"),
              type: "run.updated",
              threadId: child.childThreadId,
              runId: childRun.id,
              occurredAt: now,
              payload: { ...childRun, status: "failed", completedAt: now },
            },
            {
              id: EventId.make("event:limit-resume-child-error"),
              type: "turn-item.updated",
              threadId: child.childThreadId,
              occurredAt: now,
              payload: {
                id: TurnItemId.make("turn-item:limit-resume-child-error"),
                type: "error",
                threadId: child.childThreadId,
                runId: childRun.id,
                nodeId: childRun.rootNodeId,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 1,
                status: "failed",
                title: "Usage limit reached",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                failure: {
                  class: "usage_limit",
                  message: "Plan limit reached.",
                  code: "usageLimitExceeded",
                  retryable: null,
                  resetAt: DateTime.formatIso(DateTime.add(now, { minutes: 1 })),
                },
              },
            },
          ],
        });
        yield* orchestrator.recoverDelegatedTasks;
        const childShell = Effect.map(orchestrator.getShellSnapshot(), (snapshot) =>
          snapshot.threads.find((thread) => thread.id === child.childThreadId),
        );
        const arm = limitRecoveryCommand((yield* childShell)!, true, DateTime.toEpochMillis(now));
        assert(arm?.type === "thread.metadata.update" && arm.limitRecovery != null);
        yield* orchestrator.autoArmLimitRecovery({
          commandId: arm.commandId,
          threadId: arm.threadId,
          limitRecovery: arm.limitRecovery,
        });
        yield* TestClock.adjust("1 minute");
        const resume = limitRecoveryCommand(
          (yield* childShell)!,
          true,
          DateTime.toEpochMillis(yield* DateTime.now),
        );
        assert(resume?.type === "message.dispatch");
        yield* orchestrator.dispatch(resume);

        const resumed = (yield* orchestrator.getThreadProjection(child.childThreadId)).runs.find(
          (run) => run.userMessageId === resume.messageId,
        );
        assert.isDefined(resumed?.delegatedTaskId);
        const followup = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
          (task) => task.id === resumed?.delegatedTaskId,
        );
        assert.equal(followup?.childThreadId, child.childThreadId);
        assert.isNull(followup?.result);
      }),
    );

    it.effect("serializes a recovered child answer with its parent and tracks the follow-up", () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        // Participant locks sort by id; block on the parent before acquiring the child.
        const parentThreadId = ThreadId.make("thread:question-answer-0-parent");
        const projectId = ProjectId.make("project:question-answer");
        const parentRunId = RunId.make("run:question-answer-parent");
        const rootNodeId = NodeId.make("node:question-answer-parent");
        yield* seedParentWithTerminalTask({
          threadId: parentThreadId,
          projectId,
          runId: parentRunId,
          rootNodeId,
          taskId: NodeId.make("node:question-answer-seed"),
          deliveryState: "acknowledged",
          now,
        });
        const child = yield* seedRestartCancelledChild({
          parentThreadId,
          projectId,
          parentRunId,
          rootNodeId,
          name: "question-answer-child",
          completionWake: "always",
          continuationPending: false,
          now,
        });
        // The cancelled result is published before anyone answers the question.
        yield* orchestrator.recoverDelegatedTasks;
        assert.isNotNull(
          (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
            (task) => task.id === child.taskId,
          )?.result,
        );
        const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs.find(
          (run) => run.id === parentRunId,
        )!;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("event:question-answer-parent-completed"),
              type: "run.updated",
              threadId: parentThreadId,
              runId: parentRunId,
              occurredAt: now,
              payload: { ...parentRun, status: "completed", completedAt: now },
            },
          ],
        });
        const requestId = RuntimeRequestId.make("request:question-answer");
        const nodeId = NodeId.make("node:question-answer-request");
        yield* eventSink.write({
          commandId: CommandId.make("command:seed-question-answer"),
          events: [
            {
              id: EventId.make("event:question-answer-request"),
              type: "runtime-request.updated",
              threadId: child.childThreadId,
              nodeId,
              occurredAt: now,
              payload: {
                id: requestId,
                nodeId,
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
              id: EventId.make("event:question-answer-item"),
              type: "turn-item.updated",
              threadId: child.childThreadId,
              nodeId,
              occurredAt: now,
              payload: {
                id: TurnItemId.make("turn-item:question-answer"),
                type: "user_input_request",
                threadId: child.childThreadId,
                runId: child.childRunId,
                nodeId,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 0,
                status: "waiting",
                title: null,
                startedAt: now,
                completedAt: null,
                updatedAt: now,
                requestId,
                questions: [
                  { id: "color", header: "Color", question: "Which color?", options: [] },
                ],
              },
            },
          ],
        });

        const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
        const parentHeld = yield* Deferred.make<void>();
        const releaseParent = yield* Deferred.make<void>();
        const answerWaiting = yield* Deferred.make<void>();
        const withLock = executor.withLock;
        const parentMutation = yield* withLock(
          parentThreadId,
          Deferred.succeed(parentHeld, undefined).pipe(
            Effect.andThen(Deferred.await(releaseParent)),
          ),
        ).pipe(Effect.forkScoped({ startImmediately: true }));
        yield* Deferred.await(parentHeld);
        const observeLock: ThreadCommandExecutor.ThreadCommandExecutor["Service"]["withLock"] = (
          key,
          effect,
        ) =>
          key === parentThreadId
            ? Deferred.succeed(answerWaiting, undefined).pipe(Effect.andThen(withLock(key, effect)))
            : withLock(key, effect);
        const spy = vi.spyOn(executor, "withLock").mockImplementation(observeLock);
        yield* Effect.gen(function* () {
          const answer = yield* orchestrator
            .dispatch({
              type: "runtime-request.respond",
              commandId: CommandId.make("command:question-answer"),
              threadId: child.childThreadId,
              requestId,
              answers: { color: "Blue" },
            })
            .pipe(Effect.forkScoped({ startImmediately: true }));
          yield* Effect.raceFirst(Deferred.await(answerWaiting), Fiber.join(answer));
          const waiting = yield* orchestrator.getThreadProjection(child.childThreadId);
          assert.equal(
            waiting.runtimeRequests.find((row) => row.id === requestId)?.status,
            "pending",
          );
          assert.isFalse((yield* executor.activeKeys).includes(child.childThreadId));
          yield* Deferred.succeed(releaseParent, undefined);
          yield* Fiber.join(parentMutation);
          yield* Fiber.join(answer);
        }).pipe(Effect.ensuring(Effect.sync(() => spy.mockRestore())));

        const answerRun = (yield* orchestrator.getThreadProjection(child.childThreadId)).runs.find(
          (run) => run.userMessageId === MessageId.make(`async-answer:${requestId}`),
        );
        assert.isDefined(answerRun?.delegatedTaskId);
        const followup = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
          (task) => task.id === answerRun?.delegatedTaskId,
        );
        assert.equal(followup?.childThreadId, child.childThreadId);
        assert.isNull(followup?.result);
        assert.isTrue(
          (yield* orchestrator.getThreadShell(parentThreadId))?.pendingBackgroundTasks?.some(
            (task) => task.kind === "subagent" && task.childThreadId === child.childThreadId,
          ),
        );
      }),
    );
  },
);

it.layer(layerTest)("delegated tasks across a server restart", (it) => {
  it.effect.each([
    { name: "releases", key: "", pendingBackgroundTasks: [], released: true },
    {
      name: "keeps while an unawaited background command runs",
      key: "-background",
      pendingBackgroundTasks: [{ taskId: "dev-server", kind: "command" as const }],
      released: false,
    },
  ])(
    "queues a child result without creating a provider history handoff and $name its process",
    ({ key, pendingBackgroundTasks, released }) =>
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
        const providerThreadId = ProviderThreadId.make(
          `provider-thread:result-message${key}-child`,
        );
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
      }),
  );

  it.effect("holds a restart-cancelled child for its continuation's result", () =>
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
      const settled = yield* eventSink
        .stream({ afterSequence, eventType: "subagent.updated" })
        .pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "subagent.updated" &&
              stored.event.payload.id === resumed.taskId,
          ),
          Stream.take(1),
          Stream.runHead,
        );
      assert.isTrue(settled._tag === "Some");
      const finished = yield* orchestrator.getThreadProjection(threadId);
      const finishedTask = finished.subagents.find((row) => row.id === resumed.taskId);
      assert.equal(finishedTask?.status, "completed");
      assert.equal(finishedTask?.result, "Finished after the restart.");
    }),
  );

  it.effect("settles a restart-cancelled child whose continuation declines to start", () =>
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
      }).pipe(
        Effect.provide(ServerSettings.layerTest({ continueThreadsAfterServerUpdate: false })),
      );

      const settled = yield* orchestrator.getThreadProjection(threadId);
      const task = settled.subagents.find((row) => row.id === child.taskId);
      assert.equal(task?.status, "cancelled");
      assert.equal(task?.completionDelivery?.state, "claimed");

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
    }),
  );

  it.effect("reports a child whose monitor the restart cut as interrupted, not completed", () =>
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
      }).pipe(
        Effect.provide(ServerSettings.layerTest({ continueThreadsAfterServerUpdate: false })),
      );

      const settled = yield* orchestrator.getThreadProjection(threadId);
      const task = settled.subagents.find((row) => row.id === child.taskId);
      assert.equal(task?.status, "interrupted");
      assert.equal(task?.result, "Child task ended with status interrupted.");
      assert.equal(task?.completionDelivery?.state, "claimed");
    }),
  );

  // regression: #34401 a parent's Stop killed a child's background build but its task read completed
  it.effect("reports a child its parent's Stop reached as interrupted", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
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
      // Background launches report their command finished at once; only the roster tracks the work.
      const seedStoppedChild = (name: string, parentStopped: boolean, reachedTurn: boolean) =>
        Effect.gen(function* () {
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
      const cut = yield* seedStoppedChild("stop-background-cut", true, true);
      const idle = yield* seedStoppedChild("stop-background-idle", true, false);
      const finished = yield* seedStoppedChild("stop-background-finished", false, true);

      yield* orchestrator.recoverDelegatedTasks;

      const settled = yield* orchestrator.getThreadProjection(threadId);
      const statusOf = (taskId: NodeId) =>
        settled.subagents.find((row) => row.id === taskId)?.status;
      assert.equal(statusOf(cut.taskId), "interrupted");
      assert.equal(statusOf(idle.taskId), "completed");
      assert.equal(statusOf(finished.taskId), "completed");
    }),
  );

  it.effect("cancelling a delegated task stops its waiting worktree retry once", () =>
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
    }),
  );

  it.effect("cancelling a task whose child already finished keeps its completed result", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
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
    }),
  );

  it.effect("delivers the child's report when a run queued behind it ends without text", () =>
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
    }),
  );

  // Running does not prove prompt consumption in Claude; re-offer cut deliveries even when resuming the turn.
  it.effect("re-offers a cut delivery even when a continuation resumes its turn", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const seed = (name: string, continuationPending: boolean) =>
        Effect.gen(function* () {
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
      const cut = yield* seed("delivery-cut", false);
      const resumed = yield* seed("delivery-resumed", true);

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
    }),
  );

  it.effect("settles a cancelled child whose held wakes wait behind it", () =>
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
    }),
  );

  it.effect("holding a follow-up during runtime recovery makes its parent task idle", () =>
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

      const recovered = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(recovered.subagents.find((task) => task.id === taskId)?.status, "idle");
      const queued = (yield* orchestrator.getThreadProjection(child.childThreadId)).runs.at(-1)!;
      assert.equal(queued.status, "queued");
      assert.isTrue(queued.queueHeld);
    }),
  );

  it.effect("settles a child whose provider failure holds its queued wakes", () =>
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
      const errorItemId = TurnItemId.make("turn-item:failed-hold-child:error");
      yield* eventSink.write({
        commandId: CommandId.make("command:failed-hold-child:failed"),
        events: [
          {
            id: EventId.make("event:failed-hold-child:error"),
            type: "turn-item.updated",
            threadId: child.childThreadId,
            runId: activeRun.runId,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: now,
            payload: {
              id: errorItemId,
              type: "error",
              threadId: child.childThreadId,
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

      const settled = yield* eventSink
        .stream({ afterSequence, eventType: "subagent.updated" })
        .pipe(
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
    }),
  );

  it.effect(
    "recovers an unpublished child failure after its completion delivery was disposed",
    () =>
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
      }),
  );

  it.effect.each([false, true])(
    "wakes the parent for a settled_only result with a running continuation: %s",
    (runningContinuation) =>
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
      }),
  );

  it.effect.each([
    "original",
    "original-watch",
    "later",
    "original-race-queued-task-cancel",
    "original-race-starting-task-cancel",
    "original-before-read-queued-task-cancel",
    "original-before-read-starting-task-cancel",
    "original-task-cancel",
    "later-task-cancel",
    "original-stop-before",
    "later-stop-before",
    "original-stop-after",
    "later-stop-after",
    "original-stop-before-write",
    "later-stop-before-write",
    "original-reservation-failure",
    "later-reservation-failure",
    "remote",
    "remote-reservation-failure",
    "remote-disposed",
    "remote-settled",
    "remote-independent",
    "original-discard",
    "later-discard",
    "remote-discard",
    "original-archive",
    "later-archive",
    "original-shutdown",
    "later-shutdown",
    "remote-shutdown",
    "original-provider-loss",
    "later-provider-loss",
    "original-held",
    "later-held",
    "original-nested",
    "later-nested",
  ] as const)("keeps the %s task open across a real Action launch and result", (round) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const store = yield* ActionRunStore.ActionRunStore;
      const projects = yield* ProjectService.ProjectService;
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const parentThreadId = ThreadId.make(`action-parent-${round}`);
      const threads = yield* ThreadManagement.ThreadManagementService;
      const projectId = ProjectId.make(`action-project-${round}`);
      const parentRunId = RunId.make(`action-parent-run-${round}`);
      const rootNodeId = NodeId.make(`action-root-${round}`);
      yield* seedParentWithTerminalTask({
        threadId: parentThreadId,
        projectId,
        runId: parentRunId,
        rootNodeId,
        taskId: NodeId.make(`action-seed-${round}`),
        deliveryState: "acknowledged",
        now,
      });
      yield* projects.update({
        commandId: CommandId.make(`action-project-update-${round}`),
        projectId,
        scripts: [
          {
            id: "check",
            name: "Check",
            command: "true",
            icon: "test",
            runOnWorktreeCreate: false,
            allowAgentResume: true,
          },
        ],
      });
      yield* sink.write({
        events: [
          {
            id: EventId.make(`action-parent-node-${round}`),
            type: "node.updated",
            threadId: parentThreadId,
            runId: parentRunId,
            occurredAt: now,
            payload: {
              id: rootNodeId,
              threadId: parentThreadId,
              runId: parentRunId,
              parentNodeId: null,
              rootNodeId,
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
        commandId: CommandId.make(`action-delegate-${round}`),
        parentThreadId,
        parentRunId,
        parentNodeId: rootNodeId,
        task: "Perform the check",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "always",
      });
      const first = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
        (task) => task.childThreadId !== null,
      )!;
      const childThreadId = first.childThreadId!;
      let child = yield* orchestrator.getThreadProjection(childThreadId);
      if (round.startsWith("later")) {
        yield* sink.write({
          events: [
            {
              id: EventId.make(`action-first-end-${round}`),
              type: "run.updated",
              threadId: childThreadId,
              runId: child.runs[0]!.id,
              occurredAt: now,
              payload: { ...child.runs[0]!, status: "completed", completedAt: now },
            },
          ],
        });
        yield* orchestrator.recoverDelegatedTasks;
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`action-later-${round}`),
          threadId: childThreadId,
          senderThreadId: parentThreadId,
          messageId: MessageId.make(`action-later-${round}`),
          text: "Check again",
          attachments: [],
          createdBy: "agent",
          creationSource: "mcp",
          dispatchMode: { type: "start_immediately" },
        });
        child = yield* orchestrator.getThreadProjection(childThreadId);
      }
      const remote = round.startsWith("remote");
      const selector = {
        parentEnvironmentId: EnvironmentId.make("foreign-environment"),
        parentThreadId: ThreadId.make(`foreign-parent-${round}`),
        sourceTaskId: NodeId.make(`foreign-task-${round}`),
        delegationId: `delegation-${round}`,
      };
      if (remote) {
        yield* sink.write({
          events: [
            {
              id: EventId.make(`remote-child-${round}`),
              type: "thread.metadata-updated",
              threadId: childThreadId,
              occurredAt: now,
              payload: {
                ...child.thread,
                lineage: {
                  parentThreadId: null,
                  relationshipToParent: null,
                  rootThreadId: childThreadId,
                  ...(round === "remote-independent" ? { independent: true } : {}),
                },
                linkOrigin: { sessionId: "test-peer", label: "test peer", access: "full-access" },
                remoteDelegations: [
                  {
                    ...selector,
                    linkSessionId: "test-peer",
                    stage:
                      round === "remote-disposed"
                        ? "disposed"
                        : round === "remote-settled"
                          ? "settled"
                          : "active",
                  },
                ],
              },
            },
            {
              id: EventId.make(`local-owner-release-${round}`),
              type: "subagent.updated",
              threadId: parentThreadId,
              occurredAt: now,
              payload: { ...first, ownershipReleased: true },
            },
          ],
        });
        child = yield* orchestrator.getThreadProjection(childThreadId);
      }
      const source = {
        ...child.runs.toSorted((a, b) => b.ordinal - a.ordinal)[0]!,
        ...(remote ? { delegatedTaskId: undefined, remoteDelegation: selector } : {}),
        status: "running" as const,
        startedAt: now,
      };
      const attempt = child.attempts.find((row) => row.id === source.activeAttemptId)!;
      yield* sink.write({
        events: [
          {
            id: EventId.make(`action-source-start-${round}`),
            type: "run.updated",
            threadId: childThreadId,
            runId: source.id,
            occurredAt: now,
            payload: source,
          },
          {
            id: EventId.make(`action-attempt-start-${round}`),
            type: "run-attempt.updated",
            threadId: childThreadId,
            runId: source.id,
            occurredAt: now,
            payload: { ...attempt, status: "running", startedAt: now },
          },
        ],
      });
      const taskId = remote ? selector.sourceTaskId : source.delegatedTaskId!;
      const listeners = new Set<(event: TerminalEvent) => Effect.Effect<void>>();
      const emitTerminal = (event: TerminalEvent) =>
        Effect.forEach([...listeners], (listener) => listener(event), { discard: true });
      const written = yield* Deferred.make<void>();
      const terminalClosed = yield* Deferred.make<void>();
      let commandWritten = false;
      let actionRunId = "";
      let reservationRunId = "";
      let reservationSourceRunId = source.id;
      const dependencies = Layer.mergeAll(
        Layer.mock(GitVcsDriver.GitVcsDriver)({}),
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: orchestrator.getThreadShell,
          getThreadRecords: orchestrator.getThreadRecords,
          ensureLegacyTranscript: () => Effect.void,
          dispatch: orchestrator.dispatch,
          streamDomainEvents: orchestrator.streamDomainEvents,
          withActionObligation: orchestrator.withActionObligation,
          reserveActionObligation: (input) =>
            orchestrator.reserveActionObligation({
              ...input,
              persistOwner: (owner) => {
                reservationRunId = input.actionRunId;
                reservationSourceRunId = input.source.runId;
                return input.persistOwner(owner).pipe(
                  Effect.andThen(
                    round.endsWith("reservation-failure")
                      ? Effect.fail(
                          new Orchestrator.OrchestratorProjectionError({
                            threadId: childThreadId,
                            cause: "Interrupted reservation after retaining its owner.",
                          }),
                        )
                      : Effect.void,
                  ),
                );
              },
            }),
          disposeActionObligation: orchestrator.disposeActionObligation,
        }),
        Layer.mock(TerminalManager.TerminalManager)({
          subscribe: (listener) =>
            Effect.sync(() => {
              listeners.add(listener);
              return () => listeners.delete(listener);
            }),
          open: (input) =>
            Effect.gen(function* () {
              actionRunId = input.env![ACTION_RUN_ID_ENV]!;
              const persisted = yield* orchestrator.getThreadProjection(childThreadId);
              if (
                round !== "remote-disposed" &&
                round !== "remote-settled" &&
                round !== "remote-independent"
              )
                assert.isTrue(
                  persisted.runs
                    .find((run) => run.id === reservationSourceRunId)
                    ?.actionObligations?.some(
                      (row) => row.actionRunId === actionRunId && row.state === "waiting",
                    ),
                );
              if (
                round !== "remote-disposed" &&
                round !== "remote-settled" &&
                round !== "remote-independent"
              )
                assert.equal((yield* store.get(childThreadId, actionRunId))._tag, "Some");
              if (!round.endsWith("stop-before-write"))
                yield* emitTerminal({
                  type: "output",
                  threadId: childThreadId,
                  terminalId: input.terminalId!,
                  data: "\x1b[?2004h",
                });
              return {
                status: "running",
                shellFamily: "posix",
                pid: 100,
                history: "",
              } as TerminalManager.OpenTerminalSessionSnapshot;
            }).pipe(Effect.orDie),
          write: (input) =>
            Effect.gen(function* () {
              commandWritten = true;
              yield* emitTerminal({
                type: "output",
                threadId: childThreadId,
                terminalId: input.terminalId!,
                data: ActionResume.actionOutputMarker(actionRunId, "start"),
              }).pipe(Effect.andThen(Deferred.succeed(written, undefined)));
            }),
          hasForegroundSubprocess: () => Effect.succeed(true),
          history: () => Effect.succeed(""),
          close: () => Deferred.succeed(terminalClosed, undefined).pipe(Effect.asVoid),
        }),
        WorkspaceAcquisitionTestkit.layer,
        ProviderRegistryMock.layer([{ instanceId: modelSelection.instanceId, driver } as never]),
      );
      yield* Effect.gen(function* () {
        const actions = yield* ActionResume.ActionResume;
        if (round === "remote-independent") {
          const independent = yield* actions.runProjectActionAndResume(
            {
              threadId: childThreadId,
              providerInstanceId: modelSelection.instanceId,
              source: { runId: source.id, attemptId: source.activeAttemptId! },
            },
            "check",
          );
          assert.isUndefined(independent.owner);
          yield* Deferred.await(written);
          return;
        }
        assert.equal(
          (yield* Effect.result(
            actions.runProjectActionAndResume(
              { threadId: childThreadId, providerInstanceId: modelSelection.instanceId },
              "check",
            ),
          ))._tag,
          "Failure",
        );
        assert.equal(
          (yield* Effect.result(
            actions.runProjectActionAndResume(
              {
                threadId: childThreadId,
                providerInstanceId: modelSelection.instanceId,
                source: { runId: source.id, attemptId: RunAttemptId.make("stale-attempt") },
              },
              "check",
            ),
          ))._tag,
          "Failure",
        );
        assert.equal(actionRunId, "");

        const launch = actions.runProjectActionAndResume(
          {
            threadId: childThreadId,
            providerInstanceId: modelSelection.instanceId,
            source: { runId: source.id, attemptId: source.activeAttemptId! },
          },
          "check",
        );
        if (round.endsWith("reservation-failure")) {
          yield* launch.pipe(Effect.flip);
          assert.equal((yield* store.get(childThreadId, reservationRunId))._tag, "None");
          assert.equal(actionRunId, "");
          assert.deepEqual(
            (yield* orchestrator.getThreadProjection(childThreadId)).runs.find(
              (run) => run.id === source.id,
            )?.actionObligations ?? [],
            [],
          );
          return;
        }
        if (round === "remote-disposed" || round === "remote-settled") {
          yield* launch.pipe(Effect.flip);
          assert.equal(actionRunId, "");
          return;
        }
        const action = yield* launch;
        assert.equal(action.owner?.taskId, taskId);
        if (round.endsWith("stop-before-write")) {
          yield* orchestrator.dispatch({
            type: "thread.stop",
            commandId: CommandId.make(`action-stop-${round}`),
            threadId: childThreadId,
          });
          yield* emitTerminal({
            type: "output",
            threadId: childThreadId,
            terminalId: action.terminalId,
            data: "\x1b[?2004h",
          });
          yield* Deferred.await(terminalClosed);
          assert.isFalse(commandWritten);
          yield* actions.retryPendingFollowUps;
          assert.equal(
            (yield* orchestrator.getThreadProjection(childThreadId)).runs.find(
              (run) => run.id === source.id,
            )?.actionObligations?.[0]?.state,
            "disposed",
          );
          return;
        }
        yield* Deferred.await(written);
        yield* sink.write({
          events: [
            ...(round.endsWith("task-cancel") ||
            round.endsWith("discard") ||
            round.endsWith("stop-before") ||
            round.endsWith("shutdown") ||
            round.endsWith("archive")
              ? [
                  {
                    id: EventId.make(`action-wait-message-${round}`),
                    type: "message.updated" as const,
                    threadId: childThreadId,
                    runId: source.id,
                    occurredAt: now,
                    payload: {
                      id: MessageId.make(`action-wait-message-${round}`),
                      threadId: childThreadId,
                      runId: source.id,
                      nodeId: null,
                      role: "assistant" as const,
                      text: "Waiting for the Action",
                      attachments: [],
                      streaming: false,
                      createdBy: "agent" as const,
                      creationSource: "server" as const,
                      createdAt: now,
                      updatedAt: now,
                    },
                  },
                ]
              : []),
            {
              id: EventId.make(`action-intermediate-end-${round}`),
              type: "run.updated",
              threadId: childThreadId,
              runId: source.id,
              occurredAt: now,
              payload: {
                ...(yield* orchestrator.getThreadProjection(childThreadId)).runs.find(
                  (run) => run.id === source.id,
                )!,
                status: round.endsWith("provider-loss") ? "cancelled" : "completed",
                completedAt: now,
              },
            },
          ],
        });
        yield* orchestrator.recoverDelegatedTasks;
        if (remote) {
          yield* orchestrator.dispatch({
            type: "remote_delegation.settle",
            commandId: CommandId.make(`remote-wait-${round}`),
            threadId: childThreadId,
            delegation: selector,
            linkSessionId: "test-peer",
          });
          assert.equal(
            (yield* orchestrator.getThreadProjection(childThreadId)).thread.remoteDelegations?.[0]
              ?.stage,
            "active",
          );
        } else {
          assert.isTrue(yield* orchestrator.delegatedTaskResultPending(childThreadId, taskId));
          assert.isNull(
            (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
              (task) => task.id === taskId,
            )!.result,
          );
        }
        if (round.endsWith("task-cancel")) {
          const unrelatedId = RunId.make(`unrelated-${round}`);
          const beforeRead = round.includes("before-read-");
          const race = round.includes("race-") || beforeRead;
          const seedUnrelated = sink.write({
            events: [
              runEvent({
                threadId: childThreadId,
                runId: unrelatedId,
                ordinal: source.ordinal + 10,
                status: "running",
                now,
                providerThreadId: source.providerThreadId!,
              }),
            ],
          });
          if (!race) yield* seedUnrelated;
          let before = yield* orchestrator.getThreadProjection(childThreadId);
          const parentBefore = yield* orchestrator.getThreadProjection(parentThreadId);
          const stop = {
            type: "subagent.stop" as const,
            commandId: CommandId.make(`task-cancel-${round}`),
            threadId: parentThreadId,
            runId: parentRunId,
            subagentId: taskId,
          };
          if (race) {
            const transfer = Effect.gen(function* () {
              assert.equal(
                (yield* orchestrator.getThreadProjection(childThreadId)).runs.find(
                  (run) => run.id === source.id,
                )?.actionObligations?.[0]?.state,
                "waiting",
              );
              if (round.includes("queued")) yield* seedUnrelated;
              yield* emitTerminal({
                type: "exited",
                threadId: childThreadId,
                terminalId: action.terminalId,
                exitCode: 0,
                exitSignal: null,
              });
              yield* actions.retryPendingFollowUps;
              const transferred = yield* orchestrator.getThreadProjection(childThreadId);
              const continuation = transferred.runs.find(
                (run) =>
                  run.userMessageId === MessageId.make(`action-resume:${action.runId}:follow-up`),
              )!;
              assert.equal(continuation.status, round.includes("queued") ? "queued" : "starting");
              assert.equal(continuation.delegatedTaskId, taskId);
              if (round.includes("starting")) yield* seedUnrelated;
              before = yield* orchestrator.getThreadProjection(childThreadId);
            });
            if (beforeRead) yield* transfer;
            const mcpThreads = Layer.mock(ThreadManagement.ThreadManagementService)({
              listAppOwnedChildThreadIds: orchestrator.listAppOwnedChildThreadIds,
              getThreadShell: orchestrator.getThreadShell,
              getThreadRecords: orchestrator.getThreadRecords,
              delegatedTaskResultPending: orchestrator.delegatedTaskResultPending,
              dispatch: (command) =>
                Effect.gen(function* () {
                  assert.notEqual(
                    command.type,
                    "thread.stop",
                    "Task-specific cancellation must not stop the whole child.",
                  );
                  if (command.type === "subagent.stop" && !beforeRead) yield* transfer;
                  return yield* orchestrator.dispatch(command);
                }).pipe(Effect.orDie),
            });
            yield* Effect.gen(function* () {
              const mcp = yield* OrchestratorMcp.OrchestratorMcpService;
              const result = yield* mcp.cancelTask(
                {
                  environmentId: EnvironmentId.make("test-environment"),
                  requestNamespace: `cancel-${round}`,
                  thread: {
                    threadId: parentThreadId,
                    providerSessionId: "test-session",
                    providerInstanceId: modelSelection.instanceId,
                  },
                  client: undefined,
                  capabilities: new Set(["orchestration"]),
                  issuedAt: 1,
                },
                { taskId, clientRequestId: `cancel-${round}` },
              );
              assert.equal(result.status, "cancel_requested");
              const repeated = yield* mcp.cancelTask(
                {
                  environmentId: EnvironmentId.make("test-environment"),
                  requestNamespace: `cancel-${round}`,
                  thread: {
                    threadId: parentThreadId,
                    providerSessionId: "test-session",
                    providerInstanceId: modelSelection.instanceId,
                  },
                  client: undefined,
                  capabilities: new Set(["orchestration"]),
                  issuedAt: 1,
                },
                { taskId, clientRequestId: `cancel-${round}` },
              );
              assert.equal(repeated.status, "cancelled");
            }).pipe(
              Effect.provide(
                OrchestratorMcp.layer.pipe(
                  Layer.provide(
                    Layer.mergeAll(
                      mcpThreads,
                      Layer.succeed(ActionResume.ActionResume, actions),
                      Layer.mock(ThreadReadBroker.ThreadReadBroker)({
                        forSession: () => ({ authorize: () => Effect.undefined }),
                      }),
                      Layer.mock(PeerForwarding.PeerForwarding)({}),
                      Layer.mock(PeerLinks.PeerLinks)({ get: () => Effect.succeedNone }),
                      Layer.mock(RemoteDelegation.RemoteDelegation)({}),
                      Layer.mock(ThreadLaunch.ThreadLaunchService)({}),
                      Layer.mock(GitVcsDriver.GitVcsDriver)({}),
                      Layer.mock(ProviderRegistry.ProviderRegistry)({}),
                      Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({}),
                      Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
                      Layer.mock(SecretRequests.SecretRequests)({}),
                    ),
                  ),
                ),
              ),
            );
          } else yield* orchestrator.dispatch(stop);
          const cancelled = yield* orchestrator.getThreadProjection(parentThreadId);
          const task = cancelled.subagents.find((row) => row.id === taskId)!;
          assert.equal(task.status, "cancelled");
          assert.equal(task.result, "Child task ended with status cancelled.");
          assert.equal(task.completionDelivery?.state, "disposed");
          const ended = yield* orchestrator.getThreadProjection(childThreadId);
          assert.equal(
            ended.runs.find((run) => run.id === source.id)?.actionObligations?.[0]?.state,
            "disposed",
          );
          assert.equal(ended.runs.find((run) => run.id === source.id)?.status, "cancelled");
          assert.deepEqual(
            ended.runs.find((run) => run.id === unrelatedId),
            before.runs.find((run) => run.id === unrelatedId),
          );
          if (round.startsWith("later")) {
            assert.deepEqual(
              cancelled.subagents.find((row) => row.id === first.id),
              parentBefore.subagents.find((row) => row.id === first.id),
            );
          }
          yield* emitTerminal({
            type: "exited",
            threadId: childThreadId,
            terminalId: action.terminalId,
            exitCode: 0,
            exitSignal: null,
          });
          yield* actions.retryPendingFollowUps;
          yield* orchestrator.recoverDelegatedTasks;
          const recovered = yield* orchestrator.getThreadProjection(parentThreadId);
          assert.deepEqual(
            recovered.subagents.find((row) => row.id === taskId),
            task,
          );
          assert.equal(
            (yield* orchestrator.getThreadProjection(childThreadId)).runs.some(
              (run) =>
                run.userMessageId === MessageId.make(`action-resume:${action.runId}:follow-up`),
            ),
            race,
          );
          if (race) {
            const continuation = ended.runs.find(
              (run) =>
                run.userMessageId === MessageId.make(`action-resume:${action.runId}:follow-up`),
            )!;
            assert.include(["cancelled", "interrupted"], continuation.status);
          }
          assert.equal(
            Option.getOrThrow(yield* store.get(childThreadId, action.runId)).state.delivery,
            race ? "delivered" : "disposed",
          );
          return;
        }
        if (round.endsWith("archive")) {
          yield* orchestrator.dispatch({
            type: "thread.archive",
            commandId: CommandId.make(`action-archive-${round}`),
            threadId: childThreadId,
            childDisposition: "stop_and_archive",
            expectedChildThreadIds: [],
          });
          yield* threads.executeArchive({
            threadId: childThreadId,
            requestId: CommandId.make(`action-archive-${round}`),
          });
          yield* Deferred.await(terminalClosed);
          const archived = yield* orchestrator.getThreadProjection(childThreadId);
          assert.isNotNull(archived.thread.archivedAt);
          const retained = Option.getOrThrow(yield* store.get(childThreadId, action.runId)).state;
          assert.equal(retained.outcome, "cancelled_by_archive");
          assert.equal(retained.delivery, "disposed");
          yield* orchestrator.recoverDelegatedTasks;
          const parent = yield* orchestrator.getThreadProjection(parentThreadId);
          const task = parent.subagents.find((row) => row.id === taskId)!;
          assert.equal(task.status, "interrupted");
          assert.equal(task.result, "Child task ended with status interrupted.");
          assert.equal(archived.runs.find((run) => run.id === source.id)?.status, "interrupted");
          assert.equal(
            archived.runs.find((run) => run.id === source.id)?.actionObligations?.[0]?.state,
            "disposed",
          );
          if (round.startsWith("later"))
            assert.equal(parent.subagents.find((row) => row.id === first.id)?.status, "completed");
          yield* emitTerminal({
            type: "exited",
            threadId: childThreadId,
            terminalId: action.terminalId,
            exitCode: 0,
            exitSignal: null,
          });
          yield* actions.retryPendingFollowUps;
          yield* orchestrator.recoverDelegatedTasks;
          assert.deepEqual(
            (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
              (row) => row.id === taskId,
            ),
            task,
          );
          assert.isFalse(
            (yield* orchestrator.getThreadProjection(childThreadId)).runs.some(
              (run) =>
                run.userMessageId === MessageId.make(`action-resume:${action.runId}:follow-up`),
            ),
          );
          return;
        }
        if (round.endsWith("shutdown")) return;
        if (round.endsWith("discard")) {
          const afterSequence = yield* sink.latestSequence();
          yield* Effect.scoped(
            Effect.gen(function* () {
              const recovered = yield* ActionResume.ActionResume;
              yield* sink.stream({ afterSequence, eventType: "thread.metadata-updated" }).pipe(
                Stream.filter(
                  (stored) =>
                    stored.event.type === "thread.metadata-updated" &&
                    stored.event.threadId === childThreadId &&
                    stored.event.payload.actionResume?.delivery === "available",
                ),
                Stream.take(1),
                Stream.runDrain,
              );
              yield* recovered.discardInterrupted(childThreadId);
              yield* recovered.discardInterrupted(childThreadId).pipe(Effect.flip);
            }).pipe(
              Effect.provide(Layer.fresh(ActionResume.layer).pipe(Layer.provide(dependencies))),
            ),
          );
          yield* orchestrator.recoverDelegatedTasks;
          if (remote) {
            yield* orchestrator.dispatch({
              type: "remote_delegation.settle",
              commandId: CommandId.make(`discard-settle-${round}`),
              threadId: childThreadId,
              delegation: selector,
              linkSessionId: "test-peer",
            });
            const association = (yield* orchestrator.getThreadProjection(childThreadId)).thread
              .remoteDelegations?.[0];
            assert.equal(association?.stage, "settled");
            assert.equal(association?.finalRun?.status, "interrupted");
          } else {
            const task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
              (row) => row.id === taskId,
            )!;
            assert.equal(task.status, "interrupted");
            assert.equal(task.result, "Child task ended with status interrupted.");
            if (round.startsWith("later"))
              assert.equal(
                (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
                  (row) => row.id === first.id,
                )?.status,
                "completed",
              );
          }
          assert.equal(
            (yield* orchestrator.getThreadProjection(childThreadId)).runs.find(
              (row) => row.id === source.id,
            )?.status,
            "interrupted",
          );
          yield* actions.retryPendingFollowUps;
          assert.isFalse(
            (yield* orchestrator.getThreadProjection(childThreadId)).runs.some(
              (row) =>
                row.userMessageId === MessageId.make(`action-resume:${action.runId}:follow-up`),
            ),
          );
          return;
        }
        if (round.endsWith("stop-before")) {
          yield* orchestrator.dispatch({
            type: "thread.stop",
            commandId: CommandId.make(`action-stop-${round}`),
            threadId: childThreadId,
          });
        }
        if (round.endsWith("stop-after") || round.endsWith("held")) {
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
        if (round.endsWith("stop-before")) {
          assert.isFalse(
            continued.runs.some(
              (run) =>
                run.userMessageId === MessageId.make(`action-resume:${action.runId}:follow-up`),
            ),
          );
          assert.equal(
            continued.runs.find((run) => run.id === source.id)?.actionObligations?.[0]?.state,
            "disposed",
          );
          yield* orchestrator.recoverDelegatedTasks;
          yield* actions.retryPendingFollowUps;
          const retained = yield* store.get(childThreadId, action.runId);
          assert.equal(retained._tag === "Some" ? retained.value.state.delivery : null, "disposed");
          const stoppedTask = (yield* orchestrator.getThreadProjection(
            parentThreadId,
          )).subagents.find((task) => task.id === taskId)!;
          assert.equal(stoppedTask.status, "interrupted");
          assert.equal(stoppedTask.result, "Child task ended with status interrupted.");
          if (round.startsWith("later"))
            assert.equal(
              (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
                (task) => task.id === first.id,
              )?.status,
              "completed",
            );
          return;
        }
        const continuation = continued.runs.find(
          (run) => run.userMessageId === MessageId.make(`action-resume:${action.runId}:follow-up`),
        )!;
        if (remote) {
          assert.deepEqual(continuation.remoteDelegation, selector);
          assert.isUndefined(continuation.delegatedTaskId);
        } else assert.equal(continuation.delegatedTaskId, taskId);
        if (round === "original-watch") {
          const startRun = (run: OrchestrationV2Run, suffix: string) =>
            Effect.gen(function* () {
              const attempt = (yield* orchestrator.getThreadProjection(
                childThreadId,
              )).attempts.find((row) => row.id === run.activeAttemptId)!;
              yield* sink.write({
                events: [
                  {
                    id: EventId.make(`combined-live-${suffix}`),
                    type: "run.updated",
                    threadId: childThreadId,
                    runId: run.id,
                    occurredAt: now,
                    payload: { ...run, status: "running", startedAt: now },
                  },
                  {
                    id: EventId.make(`combined-attempt-${suffix}`),
                    type: "run-attempt.updated",
                    threadId: childThreadId,
                    runId: run.id,
                    occurredAt: now,
                    payload: { ...attempt, status: "running", startedAt: now },
                  },
                ],
              });
            });
          const finishRun = (runId: RunId, suffix: string) =>
            Effect.gen(function* () {
              const run = (yield* orchestrator.getThreadProjection(childThreadId)).runs.find(
                (row) => row.id === runId,
              )!;
              yield* sink.write({
                events: [
                  {
                    id: EventId.make(`combined-finish-${suffix}`),
                    type: "run.updated",
                    threadId: childThreadId,
                    runId,
                    occurredAt: now,
                    payload: { ...run, status: "completed", completedAt: now },
                  },
                ],
              });
            });
          yield* startRun(continuation, "first-action");
          const key = { host: "github.com", repository: "example/project", number: 1 };
          yield* orchestrator
            .dispatch({
              type: "thread.pull-request.watch",
              commandId: CommandId.make("combined-register"),
              threadId: childThreadId,
              ...key,
              watching: true,
              quietTimeoutMinutes: null,
              link: { url: "https://github.com/example/project/pull/1", source: "agent" },
            })
            .pipe(
              Effect.provideService(Orchestrator.PullRequestWatchSourceAuthorization, {
                runId: continuation.id,
                attemptId: continuation.activeAttemptId!,
              }),
            );
          const watch = (yield* orchestrator.getThreadProjection(childThreadId)).thread
            .pullRequests![0]!.watch!;
          yield* finishRun(continuation.id, "first-action");
          yield* orchestrator.recoverDelegatedTasks;
          assert.isNull(
            (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
              (row) => row.id === taskId,
            )?.result,
          );
          const eventId = MessageId.make("combined-watch-update");
          yield* orchestrator.dispatch({
            type: "thread.pull-request-watch.sync",
            commandId: CommandId.make("combined-update"),
            threadId: childThreadId,
            ...key,
            generation: watch.generation,
            startedAt: watch.startedAt,
            watch: { ...watch, headSha: "new-head" },
            wake: {
              messageId: eventId,
              text: "Checks changed; run the authorized check.",
              notification: {
                source: { kind: "monitor" },
                outcome: "updated",
                summary: "Checks changed",
              },
            },
          });
          yield* orchestrator
            .dispatch({
              type: "thread.pull-request-watch.deliver",
              commandId: CommandId.make("combined-deliver"),
              threadId: childThreadId,
              generation: watch.generation!,
              messageId: eventId,
            })
            .pipe(
              Effect.provideService(
                Orchestrator.PullRequestWatchDeliveryAuthorization,
                watch.generation!,
              ),
            );
          const wake = (yield* orchestrator.getThreadProjection(childThreadId)).runs.find(
            (row) => row.userMessageId === eventId,
          )!;
          assert.equal(
            (yield* Effect.result(
              orchestrator.dispatch({
                type: "thread.pull-request-watch.sync",
                commandId: CommandId.make("combined-stale-host-response"),
                threadId: childThreadId,
                ...key,
                generation: watch.generation,
                expectedWatch: watch,
                startedAt: watch.startedAt,
                watch: { ...watch, headSha: "new-head" },
                wake: {
                  messageId: MessageId.make("duplicate-host-event"),
                  text: "Duplicate of the same host response",
                  notification: {
                    source: { kind: "monitor" },
                    outcome: "updated",
                    summary: "Duplicate",
                  },
                },
              }),
            ))._tag,
            "Failure",
          );
          yield* startRun(wake, "watch");
          const second = yield* actions.runProjectActionAndResume(
            {
              threadId: childThreadId,
              providerInstanceId: modelSelection.instanceId,
              source: { runId: wake.id, attemptId: wake.activeAttemptId! },
            },
            "check",
          );
          assert.equal(second.owner?.taskId, taskId);
          assert.equal(second.owner?.sourceRunId, wake.id);
          yield* finishRun(wake.id, "watch");
          yield* orchestrator.recoverDelegatedTasks;
          assert.isNull(
            (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
              (row) => row.id === taskId,
            )?.result,
          );
          yield* emitTerminal({
            type: "exited",
            threadId: childThreadId,
            terminalId: second.terminalId,
            exitCode: 0,
            exitSignal: null,
          });
          yield* actions.retryPendingFollowUps;
          const secondContinuation = (yield* orchestrator.getThreadProjection(
            childThreadId,
          )).runs.find(
            (row) =>
              row.userMessageId === MessageId.make(`action-resume:${second.runId}:follow-up`),
          )!;
          assert.equal(secondContinuation.delegatedTaskId, taskId);
          yield* startRun(secondContinuation, "second-action");
          const secondSource = {
            runId: secondContinuation.id,
            attemptId: secondContinuation.activeAttemptId!,
          };
          yield* orchestrator
            .dispatch({
              type: "thread.pull-request.watch",
              commandId: CommandId.make("combined-rearm"),
              threadId: childThreadId,
              ...key,
              watching: true,
              quietTimeoutMinutes: 1,
            })
            .pipe(
              Effect.provideService(Orchestrator.PullRequestWatchSourceAuthorization, secondSource),
            );
          assert.equal(
            (yield* orchestrator.getThreadProjection(childThreadId)).thread.pullRequests![0]!.watch
              ?.generation,
            watch.generation,
          );
          yield* orchestrator
            .dispatch({
              type: "thread.pull-request.watch",
              commandId: CommandId.make("combined-unwatch"),
              threadId: childThreadId,
              ...key,
              watching: false,
            })
            .pipe(
              Effect.provideService(Orchestrator.PullRequestWatchSourceAuthorization, secondSource),
            );
          const stopping = yield* orchestrator.getThreadProjection(childThreadId);
          assert.equal(
            stopping.runs.find((row) => row.id === secondContinuation.id)?.status,
            "running",
          );
          assert.equal(
            stopping.runs.find((row) => row.id === continuation.id)
              ?.pullRequestWatchObligations?.[0]?.state,
            "disposed",
          );
          yield* finishRun(secondContinuation.id, "second-action");
          yield* orchestrator.recoverDelegatedTasks;
          const final = yield* orchestrator.getThreadProjection(parentThreadId);
          assert.equal(final.subagents.find((row) => row.id === taskId)?.status, "completed");
          assert.lengthOf(
            final.subagents.filter((row) => row.childThreadId === childThreadId),
            1,
          );
          assert.lengthOf(
            final.contextTransfers.filter(
              (row) =>
                row.type === "subagent_result" && row.sourcePoint.runId === secondContinuation.id,
            ),
            1,
          );
          return;
        }
        assert.equal(
          continued.runs.find((run) => run.id === source.id)?.actionObligations?.[0]
            ?.continuationRunId,
          continuation.id,
        );
        yield* actions.retryPendingFollowUps;
        assert.lengthOf(
          (yield* orchestrator.getThreadProjection(childThreadId)).runs,
          continued.runs.length,
        );
        if (round.endsWith("held")) {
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
          return;
        }
        if (round.endsWith("stop-after")) {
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
          return;
        }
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
        if (round.endsWith("nested"))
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
        if (round.endsWith("nested")) {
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
      }).pipe(Effect.provide(ActionResume.layer.pipe(Layer.provide(dependencies))), Effect.scoped);
      if (round.endsWith("shutdown")) {
        const retained = Option.getOrThrow(yield* store.get(childThreadId, actionRunId)).state;
        assert.equal(retained.outcome, "cancelled_by_shutdown");
        assert.equal(retained.delivery, "disposed");
        yield* orchestrator.recoverDelegatedTasks;
        if (remote) {
          yield* orchestrator.dispatch({
            type: "remote_delegation.settle",
            commandId: CommandId.make(`shutdown-settle-${round}`),
            threadId: childThreadId,
            delegation: selector,
            linkSessionId: "test-peer",
          });
          assert.equal(
            (yield* orchestrator.getThreadProjection(childThreadId)).thread.remoteDelegations?.[0]
              ?.finalRun?.status,
            "interrupted",
          );
        } else {
          const parent = yield* orchestrator.getThreadProjection(parentThreadId);
          const task = parent.subagents.find((row) => row.id === taskId)!;
          assert.equal(task.status, "interrupted");
          assert.equal(task.result, "Child task ended with status interrupted.");
          if (round.startsWith("later"))
            assert.equal(parent.subagents.find((row) => row.id === first.id)?.status, "completed");
        }
        const ended = yield* orchestrator.getThreadProjection(childThreadId);
        const sourceRun = ended.runs.find((run) => run.id === source.id)!;
        assert.equal(sourceRun.status, "interrupted");
        assert.equal(sourceRun.actionObligations?.[0]?.state, "disposed");
        assert.isFalse(
          ended.runs.some(
            (run) => run.userMessageId === MessageId.make(`action-resume:${actionRunId}:follow-up`),
          ),
        );
      }
    }),
  );

  it.effect.each(["a background command", "a nested subagent"] as const)(
    "finalizes a child whose run ended before %s settled",
    (blocker) =>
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
      }),
  );
});

it.layer(layerTest)("owned pull request watch continuations", (it) => {
  const drainWatchDelivery = (childThreadId: ThreadId) =>
    Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const enqueue = outbox.enqueue;
      // These tests finish the wake by writing its run update. Keep real watch
      // delivery, with provider startup out of the fixture's nonexistent workspace.
      using _providerStart = vi
        .spyOn(outbox, "enqueue")
        .mockImplementation((effects) =>
          enqueue(
            effects.filter(
              (effect) =>
                effect.threadId !== childThreadId || effect.request.type !== "provider-turn.start",
            ),
          ),
        );
      yield* worker.drain();
    });

  const seed = (name: string) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const parentThreadId = ThreadId.make(`watch-parent-${name}`);
      const parentRunId = RunId.make(`watch-parent-run-${name}`);
      const rootNodeId = NodeId.make(`watch-root-${name}`);
      const projectId = ProjectId.make(`watch-project-${name}`);
      yield* seedParentWithTerminalTask({
        threadId: parentThreadId,
        projectId,
        runId: parentRunId,
        rootNodeId,
        taskId: NodeId.make(`watch-seed-${name}`),
        deliveryState: "acknowledged",
        now,
      });
      yield* sink.write({
        events: [
          {
            id: EventId.make(`watch-root-${name}`),
            type: "node.updated",
            threadId: parentThreadId,
            runId: parentRunId,
            occurredAt: now,
            payload: {
              id: rootNodeId,
              threadId: parentThreadId,
              runId: parentRunId,
              parentNodeId: null,
              rootNodeId,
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
        commandId: CommandId.make(`watch-delegate-${name}`),
        parentThreadId,
        parentRunId,
        parentNodeId: rootNodeId,
        task: "Finish the pull request",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "always",
        createdBy: "agent",
        creationSource: "mcp",
      });
      let task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
        (row) => row.childThreadId !== null,
      )!;
      const firstTaskId = task.id;
      const childThreadId = task.childThreadId!;
      let child = yield* orchestrator.getThreadProjection(childThreadId);
      if (name.startsWith("later-")) {
        yield* sink.write({
          events: [
            {
              id: EventId.make(`watch-first-finish-${name}`),
              type: "run.updated",
              threadId: childThreadId,
              runId: child.runs[0]!.id,
              occurredAt: now,
              payload: { ...child.runs[0]!, status: "completed", completedAt: now },
            },
          ],
        });
        yield* orchestrator.recoverDelegatedTasks;
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`watch-later-${name}`),
          threadId: childThreadId,
          senderThreadId: parentThreadId,
          messageId: MessageId.make(`watch-later-${name}`),
          text: "Finish the next review round",
          attachments: [],
          createdBy: "agent",
          creationSource: "mcp",
          dispatchMode: { type: "start_immediately" },
        });
        child = yield* orchestrator.getThreadProjection(childThreadId);
        const next = child.runs.toSorted((a, b) => b.ordinal - a.ordinal)[0]!;
        task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
          (row) => row.id === next.delegatedTaskId,
        )!;
      }
      const source = {
        ...child.runs.toSorted((a, b) => b.ordinal - a.ordinal)[0]!,
        status: "running" as const,
        startedAt: now,
      };
      const attempt = child.attempts.find((row) => row.id === source.activeAttemptId)!;
      yield* sink.write({
        events: [
          {
            id: EventId.make(`watch-start-${name}`),
            type: "run.updated",
            threadId: childThreadId,
            runId: source.id,
            occurredAt: now,
            payload: source,
          },
          {
            id: EventId.make(`watch-attempt-${name}`),
            type: "run-attempt.updated",
            threadId: childThreadId,
            runId: source.id,
            occurredAt: now,
            payload: { ...attempt, status: "running", startedAt: now },
          },
        ],
      });
      const execution = { runId: source.id, attemptId: source.activeAttemptId! };
      const key = { host: "github.com", repository: "example/project", number: 1 };
      const register = (number: number, suffix: string) =>
        orchestrator
          .dispatch({
            type: "thread.pull-request.watch",
            commandId: CommandId.make(`watch-register-${name}-${suffix}`),
            threadId: childThreadId,
            ...key,
            number,
            watching: true,
            quietTimeoutMinutes: null,
            link: { url: `https://github.com/example/project/pull/${number}`, source: "agent" },
          })
          .pipe(Effect.provideService(Orchestrator.PullRequestWatchSourceAuthorization, execution));
      const finish = (run: OrchestrationV2Run, suffix: string) =>
        sink.write({
          events: [
            {
              id: EventId.make(`watch-finish-${name}-${suffix}`),
              type: "run.updated",
              threadId: childThreadId,
              runId: run.id,
              occurredAt: now,
              payload: { ...run, status: "completed", completedAt: now },
            },
          ],
        });
      return {
        orchestrator,
        sink,
        now,
        firstTaskId,
        projectId,
        parentThreadId,
        childThreadId,
        source,
        task,
        execution,
        key,
        register,
        finish,
      };
    });

  it.effect.each([
    "terminal",
    "later-terminal",
    "later-task-cancel",
    "external-unwatch",
    "unlink",
    "stack-dismiss",
    "replace",
    "owner-unwatch",
    "settle",
    "stop",
    "task-cancel",
    "archive",
    "delete",
  ] as const)("retains exact Task ownership through %s", (ending) =>
    Effect.gen(function* () {
      const operation = ending.replace(/^later-/, "");
      const f = yield* seed(ending);
      const { orchestrator, childThreadId, parentThreadId, source, task, execution, key, now } = f;
      assert.equal(
        (yield* Effect.result(
          orchestrator.dispatch({
            type: "thread.pull-request.watch",
            commandId: CommandId.make(`forged-${ending}`),
            threadId: childThreadId,
            ...key,
            watching: true,
            link: { url: "https://github.com/example/project/pull/1", source: "agent" },
          }),
        ))._tag,
        "Failure",
      );
      if (ending === "terminal")
        assert.equal(
          (yield* Effect.result(
            orchestrator
              .dispatch({
                type: "thread.pull-request.watch",
                commandId: CommandId.make("owned-watch-missing-link"),
                threadId: childThreadId,
                ...key,
                watching: true,
              })
              .pipe(
                Effect.provideService(Orchestrator.PullRequestWatchSourceAuthorization, execution),
              ),
          ))._tag,
          "Failure",
        );
      yield* f.register(1, "one");
      yield* f.register(2, "two");
      yield* f.register(1, "again");
      let child = yield* orchestrator.getThreadProjection(childThreadId);
      const savedSource = child.runs.find((row) => row.id === source.id)!;
      assert.lengthOf(savedSource.pullRequestWatchObligations!, 2);
      const watch = child.thread.pullRequests!.find((row) => row.number === 1)!.watch!;
      const otherGeneration = child.thread.pullRequests!.find((row) => row.number === 2)!.watch!
        .generation!;
      if (operation === "owner-unwatch") {
        yield* orchestrator
          .dispatch({
            type: "thread.pull-request.watch",
            commandId: CommandId.make(`owner-stop-${ending}`),
            threadId: childThreadId,
            ...key,
            watching: false,
          })
          .pipe(Effect.provideService(Orchestrator.PullRequestWatchSourceAuthorization, execution));
        child = yield* orchestrator.getThreadProjection(childThreadId);
        assert.equal(child.runs.find((row) => row.id === source.id)?.status, "running");
        assert.equal(
          child.runs.find((row) => row.id === source.id)?.pullRequestWatchObligations?.[0]?.state,
          "disposed",
        );
        assert.isDefined(child.thread.pullRequests!.find((row) => row.number === 2)?.watch);
        yield* f.register(1, "replacement");
        const replacement = (yield* orchestrator.getThreadProjection(
          childThreadId,
        )).thread.pullRequests!.find((row) => row.number === 1)!.watch!;
        assert.notEqual(replacement.generation, watch.generation);
        assert.equal(
          (yield* Effect.result(
            orchestrator.dispatch({
              type: "thread.pull-request-watch.sync",
              commandId: CommandId.make(`stale-${ending}`),
              threadId: childThreadId,
              ...key,
              generation: watch.generation,
              startedAt: watch.startedAt,
              watch,
            }),
          ))._tag,
          "Failure",
        );
        return;
      }
      yield* f.finish(savedSource, "source");
      yield* orchestrator.recoverDelegatedTasks;
      assert.isNull(
        (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
          (row) => row.id === task.id,
        )?.result,
      );
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      assert.isTrue(yield* projections.hasOutstandingOwnedWork(childThreadId));
      const eventId = MessageId.make(`watch-event-${ending}`);
      if (operation === "terminal") {
        yield* orchestrator.dispatch({
          type: "thread.pull-request-watch.sync",
          commandId: CommandId.make(`reserve-${ending}`),
          threadId: childThreadId,
          ...key,
          startedAt: watch.startedAt,
          generation: watch.generation,
          watch: null,
          wake: {
            messageId: eventId,
            text: "PR merged; read review remains addressed.",
            notification: { source: { kind: "monitor" }, outcome: "updated", summary: "Merged" },
          },
        });
      } else if (operation === "external-unwatch") {
        yield* orchestrator.dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make(`end-${ending}`),
          threadId: childThreadId,
          ...key,
          watching: false,
        });
      } else if (operation === "unlink" || operation === "stack-dismiss") {
        if (operation === "stack-dismiss") {
          child = yield* orchestrator.getThreadProjection(childThreadId);
          yield* f.sink.write({
            events: [
              {
                id: EventId.make(`stack-${ending}`),
                type: "thread.metadata-updated",
                threadId: childThreadId,
                occurredAt: now,
                payload: {
                  ...child.thread,
                  pullRequests: child.thread.pullRequests!.map((row) =>
                    row.number === 1 ? { ...row, source: "stack" as const } : row,
                  ),
                },
              },
            ],
          });
        }
        yield* orchestrator.dispatch({
          type: "thread.pull-request.unlink",
          commandId: CommandId.make(`end-${ending}`),
          threadId: childThreadId,
          ...key,
        });
      } else if (operation === "replace") {
        yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(`legacy-${ending}`),
          threadId: childThreadId,
          linkedPullRequest: {
            projectId: f.projectId,
            repository: key.repository,
            number: 1,
            url: "https://github.com/example/project/pull/1",
          },
        });
        const snapshot = yield* orchestrator.getPullRequestSnapshot({ threadId: childThreadId });
        const current = snapshot.threads[0]!;
        yield* orchestrator.dispatch({
          type: "thread.pull-request.sync",
          commandId: CommandId.make(`end-${ending}`),
          threadId: childThreadId,
          projectId: current.projectId,
          snapshotSequence: snapshot.snapshotSequence,
          expected: {
            workspaceRoot: `/workspace/${current.projectId}`,
            branch: current.branch,
            worktreePath: current.worktreePath,
            linkedPullRequest: current.linkedPullRequest ?? null,
            branchPullRequest: current.branchPullRequest ?? null,
          },
          branchPullRequest: null,
          linkedPullRequest: {
            projectId: f.projectId,
            repository: key.repository,
            number: 3,
            url: "https://github.com/example/project/pull/3",
          },
        });
      } else if (operation === "task-cancel") {
        yield* orchestrator.dispatch({
          type: "subagent.stop",
          commandId: CommandId.make(`end-${ending}`),
          threadId: parentThreadId,
          runId: task.runId!,
          subagentId: task.id,
        });
      } else if (operation === "stop") {
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make(`end-${ending}`),
          threadId: childThreadId,
          stopDelegatedTasks: false,
          reason: "user",
        });
      } else {
        yield* orchestrator.dispatch({
          type:
            operation === "settle"
              ? "thread.settle"
              : operation === "archive"
                ? "thread.archive"
                : "thread.delete",
          ...(operation === "archive" ? { childDisposition: "stop_and_archive" as const } : {}),
          commandId: CommandId.make(`end-${ending}`),
          threadId: childThreadId,
        });
      }
      child = yield* orchestrator.getThreadProjection(childThreadId);
      const obligation = child.runs
        .find((row) => row.id === source.id)!
        .pullRequestWatchObligations!.find((row) => row.generation === watch.generation)!;
      const disposes = ["settle", "stop", "task-cancel", "archive", "delete"].includes(operation);
      if (disposes) {
        assert.equal(obligation.state, "disposed");
        assert.isUndefined(obligation.pending);
        yield* orchestrator.recoverDelegatedTasks;
        const finished = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
          (row) => row.id === task.id,
        )!;
        assert.notEqual(finished.status, "completed");
        return;
      }
      assert.equal(obligation.state, "terminal-pending");
      assert.isDefined(obligation.pending);
      assert.equal(
        (yield* Effect.result(
          orchestrator.dispatch({
            type: "thread.pull-request-watch.sync",
            commandId: CommandId.make(`old-response-${ending}`),
            threadId: childThreadId,
            ...key,
            startedAt: watch.startedAt,
            generation: watch.generation,
            watch: { ...watch, headSha: "obsolete-response" },
          }),
        ))._tag,
        "Failure",
      );
      assert.isTrue(
        child.thread.pullRequests?.some((row) => row.watch?.generation === otherGeneration),
      );
      assert.isFalse(
        child.runs.some((row) => row.pullRequestWatchContinuation?.generation === watch.generation),
      );
      const messageId = obligation.pending!.messageId;
      const deliver = (suffix: string) =>
        orchestrator
          .dispatch({
            type: "thread.pull-request-watch.deliver",
            commandId: CommandId.make(`deliver-${ending}-${suffix}`),
            threadId: childThreadId,
            generation: watch.generation!,
            messageId,
          })
          .pipe(
            Effect.provideService(
              Orchestrator.PullRequestWatchDeliveryAuthorization,
              watch.generation!,
            ),
          );
      assert.equal(
        (yield* Effect.result(
          orchestrator.dispatch({
            type: "thread.pull-request-watch.deliver",
            commandId: CommandId.make(`forged-delivery-${ending}`),
            threadId: childThreadId,
            generation: watch.generation!,
            messageId,
          }),
        ))._tag,
        "Failure",
      );
      yield* deliver("first");
      yield* deliver("duplicate");
      child = yield* orchestrator.getThreadProjection(childThreadId);
      const continuations = child.runs.filter(
        (row) => row.pullRequestWatchContinuation?.generation === watch.generation,
      );
      assert.lengthOf(continuations, 1);
      assert.equal(continuations[0]!.delegatedTaskId, task.id);
      assert.equal(continuations[0]!.userMessageId, messageId);
      assert.lengthOf(
        (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.filter(
          (row) => row.childThreadId === childThreadId,
        ),
        ending.startsWith("later-") ? 2 : 1,
      );
      yield* orchestrator.recoverDelegatedTasks;
      assert.isNull(
        (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
          (row) => row.id === task.id,
        )?.result,
      );
      const continuation = continuations[0]!;
      yield* f.sink.write({
        events: [
          {
            id: EventId.make(`wake-running-${ending}`),
            type: "run.updated",
            threadId: childThreadId,
            runId: continuation.id,
            occurredAt: now,
            payload: { ...continuation, status: "running", startedAt: now },
          },
        ],
      });
      yield* orchestrator
        .dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make(`stop-other-${ending}`),
          threadId: childThreadId,
          ...key,
          number: 2,
          watching: false,
        })
        .pipe(
          Effect.provideService(Orchestrator.PullRequestWatchSourceAuthorization, {
            runId: continuation.id,
            attemptId: continuation.activeAttemptId!,
          }),
        );
      child = yield* orchestrator.getThreadProjection(childThreadId);
      yield* f.finish(
        child.runs.find((row) => row.id === continuation.id)!,
        "wake",
      );
      yield* orchestrator.recoverDelegatedTasks;
      assert.equal(
        (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
          (row) => row.id === task.id,
        )?.status,
        "completed",
      );
      if (ending.startsWith("later-"))
        assert.equal(
          (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
            (row) => row.id === f.firstTaskId,
          )?.status,
          "completed",
        );
      yield* orchestrator.recoverDelegatedTasks;
      assert.lengthOf(
        (yield* orchestrator.getThreadProjection(parentThreadId)).contextTransfers.filter(
          (row) => row.type === "subagent_result" && row.sourcePoint.runId === continuation.id,
        ),
        1,
      );
    }),
  );
  it.effect(
    "replays the saved terminal event after rejected admission and a reactor restart without reading the host",
    () =>
      Effect.gen(function* () {
        const f = yield* seed("recovery");
        yield* f.register(1, "one");
        const child = yield* f.orchestrator.getThreadProjection(f.childThreadId);
        const source = child.runs.find((row) => row.id === f.source.id)!;
        const watch = child.thread.pullRequests![0]!.watch!;
        yield* f.finish(source, "source");
        const eventId = MessageId.make("watch-stable-terminal-message");
        yield* f.orchestrator.dispatch({
          type: "thread.pull-request-watch.sync",
          commandId: CommandId.make("watch-reserve-terminal"),
          threadId: f.childThreadId,
          ...f.key,
          generation: watch.generation,
          startedAt: watch.startedAt,
          watch: null,
          wake: {
            messageId: eventId,
            text: "The host read failed; preserve this exact final payload.",
            notification: {
              source: { kind: "monitor" },
              outcome: "failed",
              summary: "Stopped after failed host reads",
            },
          },
        });
        const saved = (yield* f.orchestrator.getThreadProjection(f.childThreadId)).runs.find(
          (row) => row.id === source.id,
        )!.pullRequestWatchObligations![0]!;
        const commit = f.sink.commitCommand;
        {
          using _failure = vi.spyOn(f.sink, "commitCommand").mockImplementation((input) =>
            input.commandType === "thread.pull-request-watch.deliver"
              ? Effect.fail(
                  new EventSink.EventSinkWriteError({
                    eventCount: input.events.length,
                    commandId: input.commandId,
                    cause: "Simulated admission interruption",
                  }),
                )
              : commit(input),
          );
          assert.equal(
            (yield* Effect.result(
              f.orchestrator
                .dispatch({
                  type: "thread.pull-request-watch.deliver",
                  commandId: CommandId.make("watch-first-failed-admission"),
                  threadId: f.childThreadId,
                  generation: watch.generation!,
                  messageId: eventId,
                })
                .pipe(
                  Effect.provideService(
                    Orchestrator.PullRequestWatchDeliveryAuthorization,
                    watch.generation!,
                  ),
                ),
            ))._tag,
            "Failure",
          );
        }
        yield* f.orchestrator.recoverDelegatedTasks;
        assert.isNull(
          (yield* f.orchestrator.getThreadProjection(f.parentThreadId)).subagents.find(
            (row) => row.id === f.task.id,
          )?.result,
        );
        assert.deepEqual(
          (yield* f.orchestrator.getThreadProjection(f.childThreadId)).runs.find(
            (row) => row.id === source.id,
          )!.pullRequestWatchObligations![0],
          saved,
        );
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        yield* outbox.cancelUnsettled({
          threadId: f.childThreadId,
          effectTypes: ["pull-request-watch.deliver"],
          reason: "Simulated exhausted delivery before restart",
        });
        const replay = yield* ProjectionReplay.ProjectionReplay;
        assert.isTrue((yield* replay.rebuild).valid);
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        assert.deepEqual(
          (yield* projections.getPendingPullRequestWatchDeliveries).filter(
            (row) => row.threadId === f.childThreadId,
          ),
          [{ threadId: f.childThreadId, generation: watch.generation, messageId: eventId }],
        );
        const reactor = yield* PullRequestWatchReactor.make.pipe(
          Effect.provide(
            Layer.mock(PullRequestService.PullRequestService)({
              detail: () => Effect.die("Terminal replay must not reread the host"),
              activity: () => Effect.die("Terminal replay must not reread activity"),
            }),
          ),
        );
        yield* reactor.sweep;
        yield* reactor.sweep;
        const continued = yield* f.orchestrator.getThreadProjection(f.childThreadId);
        const wakes = continued.runs.filter((row) => row.userMessageId === eventId);
        assert.lengthOf(wakes, 1);
        assert.equal(wakes[0]!.delegatedTaskId, f.task.id);
        assert.equal(
          continued.messages.find((row) => row.id === eventId)?.text,
          saved.pending!.text,
        );
        assert.isUndefined(
          continued.runs.find((row) => row.id === source.id)?.pullRequestWatchObligations?.[0]
            ?.pending,
        );
        yield* f.finish(wakes[0]!, "wake");
        yield* f.orchestrator.recoverDelegatedTasks;
        assert.equal(
          (yield* f.orchestrator.getThreadProjection(f.parentThreadId)).subagents.find(
            (row) => row.id === f.task.id,
          )?.status,
          "completed",
        );
      }),
  );

  it.effect(
    "retains an earlier pending update and a racing final event, including cancellation before the final wake starts",
    () =>
      Effect.gen(function* () {
        const f = yield* seed("pending-race");
        yield* f.register(1, "one");
        const child = yield* f.orchestrator.getThreadProjection(f.childThreadId);
        const source = child.runs.find((row) => row.id === f.source.id)!;
        const watch = child.thread.pullRequests![0]!.watch!;
        yield* f.finish(source, "source");
        const first = MessageId.make("watch-pending-update");
        yield* f.orchestrator.dispatch({
          type: "thread.pull-request-watch.sync",
          commandId: CommandId.make("watch-pending-sync"),
          threadId: f.childThreadId,
          ...f.key,
          generation: watch.generation,
          startedAt: watch.startedAt,
          watch: { ...watch, headSha: "changed-head" },
          wake: {
            messageId: first,
            text: "Head changed; checks pending.",
            notification: {
              source: { kind: "monitor" },
              outcome: "updated",
              summary: "Head changed",
            },
          },
        });
        yield* f.orchestrator.dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make("watch-pending-end"),
          threadId: f.childThreadId,
          ...f.key,
          watching: false,
        });
        let retained = (yield* f.orchestrator.getThreadProjection(f.childThreadId)).runs.find(
          (row) => row.id === source.id,
        )!.pullRequestWatchObligations![0]!;
        assert.equal(retained.pending?.messageId, first);
        assert.isDefined(retained.terminalEvent);
        const final = retained.terminalEvent!.messageId;
        const deliver = (id: MessageId, suffix: string) =>
          f.orchestrator
            .dispatch({
              type: "thread.pull-request-watch.deliver",
              commandId: CommandId.make(`watch-pending-deliver-${suffix}`),
              threadId: f.childThreadId,
              generation: watch.generation!,
              messageId: id,
            })
            .pipe(
              Effect.provideService(
                Orchestrator.PullRequestWatchDeliveryAuthorization,
                watch.generation!,
              ),
            );
        yield* deliver(first, "update");
        retained = (yield* f.orchestrator.getThreadProjection(f.childThreadId)).runs.find(
          (row) => row.id === source.id,
        )!.pullRequestWatchObligations![0]!;
        assert.equal(retained.pending?.messageId, final);
        assert.isUndefined(retained.terminalEvent);
        yield* deliver(final, "final");
        let after = yield* f.orchestrator.getThreadProjection(f.childThreadId);
        const last = after.runs.find((row) => row.userMessageId === final)!;
        assert.equal(last.status, "queued");
        yield* f.orchestrator.dispatch({
          type: "queued-run.cancel",
          commandId: CommandId.make("watch-pending-cancel-final"),
          threadId: f.childThreadId,
          runId: last.id,
        });
        after = yield* f.orchestrator.getThreadProjection(f.childThreadId);
        const firstRun = after.runs.find((row) => row.userMessageId === first)!;
        yield* f.finish(firstRun, "late-checkpoint");
        yield* f.orchestrator.recoverDelegatedTasks;
        const parent = yield* f.orchestrator.getThreadProjection(f.parentThreadId);
        assert.equal(parent.subagents.find((row) => row.id === f.task.id)?.status, "cancelled");
        assert.notEqual(
          parent.subagents.find((row) => row.id === f.task.id)?.result,
          "Head changed; checks pending.",
        );
      }),
  );

  it.effect.each(["paused", "held"] as const)(
    "keeps a %s automatic watch wake outstanding without starting it",
    (barrier) =>
      Effect.gen(function* () {
        const pause = yield* makePausedEnvironment;
        if (barrier === "held") yield* Ref.set(pause.state, null);
        yield* Effect.gen(function* () {
          const f = yield* seed(`barrier-${barrier}`);
          yield* f.register(1, "one");
          const before = yield* f.orchestrator.getThreadProjection(f.childThreadId);
          const source = before.runs.find((row) => row.id === f.source.id)!;
          const watch = before.thread.pullRequests![0]!.watch!;
          yield* f.finish(source, "source");
          const {
            delegatedTaskId: _task,
            pullRequestWatchObligations: _watches,
            ...unrelatedSource
          } = source;
          const held = {
            ...unrelatedSource,
            id: RunId.make(`unrelated-held-${barrier}`),
            ordinal: 2,
            status: "queued" as const,
            queueHeld: true,
            userMessageId: MessageId.make(`unrelated-held-${barrier}`),
            startedAt: null,
          };
          if (barrier === "held")
            yield* f.sink.write({
              events: [
                {
                  id: EventId.make(`unrelated-held-${barrier}`),
                  type: "run.updated",
                  threadId: f.childThreadId,
                  runId: held.id,
                  occurredAt: f.now,
                  payload: held,
                },
              ],
            });
          const messageId = MessageId.make(`barrier-final-${barrier}`);
          yield* f.orchestrator.dispatch({
            type: "thread.pull-request-watch.sync",
            commandId: CommandId.make(`barrier-reserve-${barrier}`),
            threadId: f.childThreadId,
            ...f.key,
            generation: watch.generation,
            startedAt: watch.startedAt,
            watch: null,
            wake: {
              messageId,
              text: "PR closed without merge.",
              notification: { source: { kind: "monitor" }, outcome: "updated", summary: "Closed" },
            },
          });
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          yield* worker.drain();
          const continued = yield* f.orchestrator.getThreadProjection(f.childThreadId);
          const wake = continued.runs.find((row) => row.userMessageId === messageId)!;
          assert.equal(wake.status, "queued");
          assert.isNull(wake.startedAt);
          assert.equal(wake.delegatedTaskId, f.task.id);
          if (barrier === "held") assert.isTrue(wake.queueHeld);
          yield* f.orchestrator.recoverDelegatedTasks;
          assert.isNull(
            (yield* f.orchestrator.getThreadProjection(f.parentThreadId)).subagents.find(
              (row) => row.id === f.task.id,
            )?.result,
          );
          yield* f.orchestrator.dispatch({
            type: "subagent.stop",
            commandId: CommandId.make(`barrier-cancel-${barrier}`),
            threadId: f.parentThreadId,
            runId: f.task.runId!,
            subagentId: f.task.id,
          });
          const ended = yield* f.orchestrator.getThreadProjection(f.childThreadId);
          assert.include(
            ["cancelled", "interrupted"],
            ended.runs.find((row) => row.id === wake.id)?.status,
          );
          if (barrier === "held")
            assert.deepEqual(
              ended.runs.find((row) => row.id === held.id),
              held,
            );
          yield* worker.drain();
          assert.lengthOf(
            (yield* f.orchestrator.getThreadProjection(f.childThreadId)).runs.filter(
              (row) => row.userMessageId === messageId,
            ),
            1,
          );
        }).pipe(Effect.provide(Layer.fresh(layerTest).pipe(Layer.provide(pause.layer))));
      }),
  );

  it.effect.each(["complete", "disposed"] as const)(
    "preserves remote source-task association until %s",
    (ending) =>
      Effect.gen(function* () {
        const f = yield* seed(`remote-${ending}`);
        const child = yield* f.orchestrator.getThreadProjection(f.childThreadId);
        const selector = {
          parentEnvironmentId: EnvironmentId.make("remote-parent-environment"),
          parentThreadId: ThreadId.make(`remote-parent-${ending}`),
          sourceTaskId: NodeId.make(`remote-task-${ending}`),
          delegationId: `remote-watch-${ending}`,
        };
        const { delegatedTaskId: _task, ...sourceFields } = child.runs.find(
          (row) => row.id === f.source.id,
        )!;
        const source = { ...sourceFields, remoteDelegation: selector };
        yield* f.sink.write({
          events: [
            {
              id: EventId.make(`remote-thread-${ending}`),
              type: "thread.metadata-updated",
              threadId: f.childThreadId,
              occurredAt: f.now,
              payload: {
                ...child.thread,
                lineage: {
                  parentThreadId: null,
                  relationshipToParent: null,
                  rootThreadId: f.childThreadId,
                },
                linkOrigin: {
                  sessionId: "remote-watch-peer",
                  label: "Remote peer",
                  access: "full-access",
                },
                remoteDelegations: [
                  { ...selector, linkSessionId: "remote-watch-peer", stage: "active" },
                ],
              },
            },
            {
              id: EventId.make(`remote-source-${ending}`),
              type: "run.updated",
              threadId: f.childThreadId,
              runId: source.id,
              occurredAt: f.now,
              payload: source,
            },
            {
              id: EventId.make(`remote-release-${ending}`),
              type: "subagent.updated",
              threadId: f.parentThreadId,
              occurredAt: f.now,
              payload: { ...f.task, ownershipReleased: true },
            },
          ],
        });
        yield* f.register(1, "one");
        const registered = yield* f.orchestrator.getThreadProjection(f.childThreadId);
        const watch = registered.thread.pullRequests![0]!.watch!;
        if (ending === "disposed")
          yield* f.orchestrator.reserveActionObligation({
            threadId: f.childThreadId,
            source: f.execution,
            actionRunId: "remote-mixed-action",
            persistOwner: () => Effect.void,
          });
        yield* f.finish(
          (yield* f.orchestrator.getThreadProjection(f.childThreadId)).runs.find(
            (row) => row.id === source.id,
          )!,
          "source",
        );
        if (ending === "disposed") {
          yield* f.orchestrator.dispatch({
            type: "remote_delegation.dispose",
            commandId: CommandId.make("remote-watch-dispose"),
            threadId: f.childThreadId,
            delegation: selector,
            linkSessionId: "remote-watch-peer",
          });
          const disposed = yield* f.orchestrator.getThreadProjection(f.childThreadId);
          assert.equal(
            disposed.runs.find((row) => row.id === source.id)?.pullRequestWatchObligations?.[0]
              ?.state,
            "disposed",
          );
          assert.equal(
            disposed.runs.find((row) => row.id === source.id)?.actionObligations?.[0]?.state,
            "disposed",
          );
          assert.isUndefined(disposed.thread.pullRequests![0]!.watch);
          return;
        }
        const messageId = MessageId.make("remote-watch-final");
        yield* f.orchestrator.dispatch({
          type: "thread.pull-request-watch.sync",
          commandId: CommandId.make("remote-watch-reserve"),
          threadId: f.childThreadId,
          ...f.key,
          generation: watch.generation,
          startedAt: watch.startedAt,
          watch: null,
          wake: {
            messageId,
            text: "Remote PR merged.",
            notification: { source: { kind: "monitor" }, outcome: "updated", summary: "Merged" },
          },
        });
        yield* drainWatchDelivery(f.childThreadId);
        const continued = yield* f.orchestrator.getThreadProjection(f.childThreadId);
        const wake = continued.runs.find((row) => row.userMessageId === messageId)!;
        assert.deepEqual(wake.remoteDelegation, selector);
        assert.isUndefined(wake.delegatedTaskId);
        yield* f.orchestrator.dispatch({
          type: "remote_delegation.settle",
          commandId: CommandId.make("remote-watch-early-settle"),
          threadId: f.childThreadId,
          delegation: selector,
          linkSessionId: "remote-watch-peer",
        });
        assert.equal(
          (yield* f.orchestrator.getThreadProjection(f.childThreadId)).thread.remoteDelegations?.[0]
            ?.stage,
          "active",
        );
        yield* f.finish(wake, "wake");
        yield* f.orchestrator.dispatch({
          type: "remote_delegation.settle",
          commandId: CommandId.make("remote-watch-final-settle"),
          threadId: f.childThreadId,
          delegation: selector,
          linkSessionId: "remote-watch-peer",
        });
        const final = (yield* f.orchestrator.getThreadProjection(f.childThreadId)).thread
          .remoteDelegations?.[0];
        assert.equal(final?.stage, "settled");
        assert.equal(final?.finalRun?.runId, wake.id);
      }),
  );
  it.effect.each(["merged", "closed", "comment-limit", "quiet", "unreadable-merged"] as const)(
    "processes an owned reactor %s event",
    (ending) =>
      Effect.gen(function* () {
        const f = yield* seed(`reactor-${ending}`);
        yield* f.register(1, "one");
        let child = yield* f.orchestrator.getThreadProjection(f.childThreadId);
        const initial = child.thread.pullRequests![0]!.watch!;
        const watch = {
          ...initial,
          headSha: "current-head",
          passed: true,
          passedChecks: ["lint"],
          wakes: ending === "comment-limit" ? 9 : 0,
          ...(ending === "quiet"
            ? {
                quietDeadline: {
                  timeoutMinutes: 1,
                  dueAt: DateTime.formatIso(DateTime.subtract(f.now, { minutes: 1 })),
                },
              }
            : {}),
        };
        yield* f.orchestrator.dispatch({
          type: "thread.pull-request-watch.sync",
          commandId: CommandId.make(`reactor-baseline-${ending}`),
          threadId: f.childThreadId,
          ...f.key,
          generation: watch.generation,
          startedAt: watch.startedAt,
          watch,
        });
        if (ending === "merged" || ending === "unreadable-merged")
          yield* f.orchestrator.dispatch({
            type: "thread.pull-request-link.sync",
            commandId: CommandId.make(`reactor-snapshot-${ending}`),
            threadId: f.childThreadId,
            ...f.key,
            snapshot: {
              state: "merged",
              title: "Watched PR",
              headBranch: "feature",
              baseBranch: "main",
              isDraft: false,
              updatedAt: null,
              syncedAt: DateTime.formatIso(f.now),
            },
            stack: null,
          });
        child = yield* f.orchestrator.getThreadProjection(f.childThreadId);
        yield* f.finish(
          child.runs.find((row) => row.id === f.source.id)!,
          "source",
        );
        const detail: PullRequestDetail = {
          provider: SourceControlProviderKind.make("github"),
          capabilities: {
            diff: true,
            comment: true,
            actions: [],
            mergeMethods: [],
            search: false,
            checksAlwaysReport: true,
            review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
            reviewers: { request: false, listCandidates: false },
          },
          viewerPermissions: {
            actions: [],
            comment: true,
            resolve: true,
            verdicts: [],
            requestReviewers: false,
          },
          projectId: f.projectId,
          projectTitle: "Watch",
          workspaceRoot: "/workspace/example",
          repository: f.key.repository,
          number: 1,
          title: "Watched PR",
          body: "",
          url: "https://github.com/example/project/pull/1",
          author: { login: "author", name: null, avatarUrl: null },
          state: ending === "merged" ? "merged" : ending === "closed" ? "closed" : "open",
          isDraft: false,
          mergeability: "mergeable",
          additions: 1,
          deletions: 0,
          changedFiles: 1,
          headBranch: "feature",
          headSha: "current-head",
          baseBranch: "main",
          createdAt: DateTime.formatIso(f.now),
          updatedAt: DateTime.formatIso(f.now),
          mergedAt: null,
          closedAt: null,
          reviewers: [],
          labels: [],
          checks: [{ name: "lint", status: "success", description: null, url: null }],
          mergeCapabilities: { merge: true, squash: true, rebase: true },
          viewer: "author",
        };
        let reads = 0;
        const reactor = yield* PullRequestWatchReactor.make.pipe(
          Effect.provide(
            Layer.mock(PullRequestService.PullRequestService)({
              watchFingerprint: () => Effect.succeed(null),
              detail: () => {
                reads += 1;
                return ending === "unreadable-merged"
                  ? Effect.fail(
                      new PullRequestOperationError({
                        operation: "getChangeRequest",
                        detail: "Host read failed",
                      }),
                    )
                  : Effect.succeed(detail);
              },
              activity: () =>
                Effect.succeed({
                  comments:
                    ending === "quiet" || ending === "unreadable-merged"
                      ? []
                      : [
                          {
                            id: "actual-review",
                            kind: "issue-comment",
                            author: { login: "reviewer", name: null, avatarUrl: null },
                            body: "Read this actual terminal review",
                            createdAt: DateTime.formatIso(DateTime.add(f.now, { seconds: 1 })),
                            url: null,
                            path: null,
                            reviewState: null,
                          },
                        ],
                  commentCount: 1,
                  commentsTruncated: false,
                  reviewThreads: [],
                  commits: [],
                }),
            }),
          ),
        );
        for (let pass = 0; pass < (ending === "unreadable-merged" ? 8 : 1); pass++)
          yield* reactor.sweep;
        const reserved = yield* f.orchestrator.getThreadProjection(f.childThreadId);
        const obligation = reserved.runs.find((row) => row.id === f.source.id)!
          .pullRequestWatchObligations![0]!;
        assert.equal(obligation.state, ending === "quiet" ? "active" : "terminal-pending");
        assert.isDefined(obligation.pending);
        if (ending === "merged" || ending === "closed" || ending === "comment-limit")
          assert.include(obligation.pending!.text, "Read this actual terminal review");
        if (ending === "merged" || ending === "closed") {
          assert.include(obligation.pending!.text, "stopped watching");
          assert.notInclude(obligation.pending!.text, "stays linked and watched");
          assert.notInclude(obligation.pending!.text, "is watching for you");
          assert.notInclude(obligation.pending!.text, "wakes you on the next change");
        }
        if (ending === "unreadable-merged") {
          assert.include(obligation.pending!.text, "merged");
          assert.include(obligation.pending!.text, "latest comments and reviews were not read");
        }
        assert.equal(reads, ending === "unreadable-merged" ? 8 : 1);
        yield* f.orchestrator.recoverDelegatedTasks;
        assert.isNull(
          (yield* f.orchestrator.getThreadProjection(f.parentThreadId)).subagents.find(
            (row) => row.id === f.task.id,
          )?.result,
        );
        yield* drainWatchDelivery(f.childThreadId);
        const continued = yield* f.orchestrator.getThreadProjection(f.childThreadId);
        const wake = continued.runs.find(
          (row) => row.userMessageId === obligation.pending!.messageId,
        )!;
        assert.equal(wake.delegatedTaskId, f.task.id);
        if (ending === "quiet") {
          assert.equal(continued.thread.pullRequests![0]!.watch?.generation, initial.generation);
          yield* f.orchestrator.dispatch({
            type: "thread.stop",
            commandId: CommandId.make("reactor-stop-quiet"),
            threadId: f.childThreadId,
            stopDelegatedTasks: false,
          });
        } else {
          assert.isUndefined(continued.thread.pullRequests![0]!.watch);
          yield* f.finish(wake, "wake");
          yield* f.orchestrator.recoverDelegatedTasks;
          assert.equal(
            (yield* f.orchestrator.getThreadProjection(f.parentThreadId)).subagents.find(
              (row) => row.id === f.task.id,
            )?.status,
            "completed",
          );
        }
      }).pipe(Effect.provide(Layer.fresh(layerTest))),
  );
});
