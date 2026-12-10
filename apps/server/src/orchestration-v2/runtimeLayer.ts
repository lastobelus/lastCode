import * as WorktreeBranchSync from "./WorktreeBranchSync.ts";
import * as GuestShareService from "../guest/GuestShareService.ts";
import * as EnvironmentPause from "../environment/EnvironmentPause.ts";
import * as EnvironmentPauseStore from "../environment/EnvironmentPauseStore.ts";
import * as UsageLimitRecoveryWorker from "./UsageLimitRecoveryWorker.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as OwnerActivity from "../background/OwnerActivity.ts";
import * as OwnerRestarts from "../background/OwnerRestarts.ts";
import * as Layer from "effect/Layer";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ProjectRootGuard from "../vcs/ProjectRootGuard.ts";
import * as Effect from "effect/Effect";
import * as OrchestrationCommandReceipts from "../persistence/OrchestrationCommandReceipts.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import * as OpenDocketModelContext from "../openDocket/OpenDocketModelContext.ts";
import * as PreviewAgentActivity from "../preview/PreviewAgentActivity.ts";
import * as McpAppRequests from "../mcpApps/McpAppRequests.ts";
import * as McpSignInNotices from "../mcp/McpSignInNotices.ts";
import * as McpSignIn from "../mcpApps/McpSignIn.ts";
import * as ProviderSessionRuntime from "../persistence/ProviderSessionRuntime.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as ProviderAuthService from "../provider/ProviderAuthService.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as AgentSessionImporter from "../project/AgentSessionImporter.ts";
import * as AgentSessionScanner from "../project/AgentSessionScanner.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ThreadWorkspaceService from "../project/ThreadWorkspaceService.ts";
import * as CheckpointCaptureService from "./CheckpointCaptureService.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as CheckpointRollbackService from "./CheckpointRollbackService.ts";
import * as CommandPolicy from "./CommandPolicy.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as ContextHandoffService from "./ContextHandoffService.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as ThreadViewers from "./ThreadViewers.ts";
import * as EventStore from "./EventStore.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as LegacyV1ThreadImporter from "./legacy/LegacyV1ThreadImporter.ts";
import { ArchiveTemporaryProjects } from "./LastCodeArchiveTemporaryProjects.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ProviderContinuationService from "./ProviderContinuationService.ts";
import * as ThreadTitleRegenerationService from "./ThreadTitleRegenerationService.ts";
import * as IncomingMessageSummaryService from "./IncomingMessageSummaryService.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as CommandOutputHub from "./CommandOutputHub.ts";
import * as ProviderRuntimeRecoveryService from "./ProviderRuntimeRecoveryService.ts";
import * as ProviderSwitchService from "./ProviderSwitchService.ts";
import * as ProviderTurnControlService from "./ProviderTurnControlService.ts";
import * as ProviderTurnStartService from "./ProviderTurnStartService.ts";
import { layerThreadWorktreeRestore } from "../workspace/restoreMissingWorktree.ts";
import * as RunExecutionService from "./RunExecutionService.ts";
import * as RunFinalizationService from "./RunFinalizationService.ts";
import * as ResourceCleanupService from "./ResourceCleanupService.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as RuntimeRequestService from "./RuntimeRequestService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as WorkflowRuntime from "../workflows/WorkflowRuntime.ts";
import * as ThreadIssueService from "./ThreadIssueService.ts";
import * as ThreadImportService from "./ThreadImportService.ts";
import * as ThreadLaunchService from "./ThreadLaunchService.ts";
import * as ThreadForkService from "./ThreadForkService.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as FeedbackStore from "../feedback/FeedbackStore.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as UpdateDrain from "../updateDrain/UpdateDrain.ts";
import * as UpdateDrainAdmission from "../updateDrain/UpdateDrainAdmission.ts";
import * as ThreadWait from "../threadTools/ThreadWait.ts";
import * as ActionResume from "../actionResume/ActionResume.ts";
import * as ActionRunStore from "../actionResume/ActionRunStore.ts";
import * as UpdateDrainRepositoryPersistence from "../persistence/UpdateDrainRepository.ts";
import * as WorktreeCleanupService from "./WorktreeCleanupService.ts";
import * as ThreadRecovery from "./ThreadRecoveryService.ts";
import * as ThreadRecoveryRepair from "./ThreadRecoveryRepairService.ts";

export const layerEventInfrastructure = Layer.mergeAll(
  OrchestrationEventStore.layer,
  OrchestrationCommandReceipts.layer,
);

const layerWorkspaceFoldersProvided = WorkspaceFolders.layer.pipe(
  Layer.provide(Layer.mergeAll(ProjectStore.layer, TaskFolderStore.layer, GitVcsDriver.layer)),
);

const layerRuntimePolicyProvided = RuntimePolicy.layerFromProjectStore.pipe(
  Layer.provide(layerWorkspaceFoldersProvided),
  Layer.provide(ProjectStore.layer),
);

const layerEventStoreProvided = EventStore.layerFromOrchestrationEventStore.pipe(
  Layer.provide(layerEventInfrastructure),
);
const layerCommandReceiptStoreProvided = CommandReceiptStore.layerFromApplicationReceipts.pipe(
  Layer.provide(layerEventInfrastructure),
);

const layerStores = Layer.mergeAll(
  layerEventInfrastructure,
  layerEventStoreProvided,
  ProjectionStore.layer,
  ProjectStore.layer,
  layerCommandReceiptStoreProvided,
  EffectOutbox.layer,
  TurnItemPositionStore.layer,
);

// The server provides this same layer to thread subscriptions; memoized, they share one registry.
export const layerEventSink = EventSink.layerFromStores.pipe(
  Layer.provide(Layer.merge(layerStores, ThreadViewers.layer)),
);
const layerProjectionMaintenanceProvided = ProjectionMaintenance.layer.pipe(
  Layer.provide(layerStores),
);
const layerThreadWaitProvided = ThreadWait.layer.pipe(
  Layer.provide(Layer.merge(ProjectionStore.layer, layerEventSink)),
);

const layerLegacyV1ThreadImporterProvided = LegacyV1ThreadImporter.layer.pipe(
  Layer.provide(layerEventSink),
);

export const layerProjectService = ProjectService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      ProjectStore.layer,
      ProjectionStore.layer,
      layerEventSink,
      IdAllocator.layer,
      ThreadCommandExecutor.layer,
      layerLegacyV1ThreadImporterProvided,
      ProjectRootGuard.layer.pipe(Layer.provide(GitVcsDriver.layer)),
    ),
  ),
);

const layerProviderEventIngestorProvided = ProviderEventIngestor.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerEventSink,
      IdAllocator.layer,
      ProjectionStore.layer,
      ThreadCommandExecutor.layer,
      GitVcsDriver.layer,
    ),
  ),
);

const layerCheckpointServiceProvided = CheckpointService.layer.pipe(
  Layer.provide(Layer.merge(IdAllocator.layer, layerWorkspaceFoldersProvided)),
);
const layerContextHandoffServiceProvided = ContextHandoffService.layer.pipe(
  Layer.provide(IdAllocator.layer),
);

const layerProviderSwitchServiceProvided = ProviderSwitchService.layer.pipe(
  Layer.provide(ProviderAdapterRegistry.layerFromProviderInstanceRegistry),
);

const layerCommandOutputHubProvided = CommandOutputHub.layer.pipe(
  Layer.provide(Layer.merge(layerEventSink, ProjectionStore.layer)),
);

const layerProviderSessionManagerProvided = ProviderSessionManager.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerCommandOutputHubProvided,
      ProviderAdapterRegistry.layerFromProviderInstanceRegistry,
      layerEventSink,
      IdAllocator.layer,
      layerProviderEventIngestorProvided,
      ProjectionStore.layer,
      ProviderInstallationGate.layer,
      ThreadCommandExecutor.layer,
      ProjectStore.layer,
    ),
  ),
);

// Share the admission lock between orchestration and maintenance RPCs.
export const layerUpdateDrainAdmission = UpdateDrainAdmission.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      EffectOutbox.layer,
      ProjectionStore.layer,
      layerProviderSessionManagerProvided,
      UpdateDrain.layer.pipe(Layer.provide(UpdateDrainRepositoryPersistence.layer)),
    ),
  ),
);
const layerProviderAuthServiceProvided = ProviderAuthService.layer.pipe(
  Layer.provide(Layer.merge(ProjectionStore.layer, layerProviderSessionManagerProvided)),
);

const layerThreadRecoveryProvided = ThreadRecovery.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      ProjectionStore.layer,
      layerEventSink,
      IdAllocator.layer,
      ThreadCommandExecutor.layer,
    ),
  ),
);

const layerRunExecutionServiceProvided = RunExecutionService.layer.pipe(
  Layer.provide(OpenDocketModelContext.layer),
  Layer.provide(
    Layer.mergeAll(
      McpAppModelContext.layer,
      PreviewAgentActivity.layer,
      layerCheckpointServiceProvided,
      layerEventSink,
      IdAllocator.layer,
      layerProviderEventIngestorProvided,
      TurnItemPositionStore.layer,
      ThreadCommandExecutor.layer,
      layerThreadRecoveryProvided,
      ProjectionStore.layer,
    ),
  ),
);

const layerProviderTurnStartServiceProvided = ProviderTurnStartService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerContextHandoffServiceProvided,
      layerEventSink,
      IdAllocator.layer,
      ProjectionStore.layer,
      layerProviderSessionManagerProvided,
      layerProviderAuthServiceProvided,
      layerRunExecutionServiceProvided,
      layerRuntimePolicyProvided,
      TurnItemPositionStore.layer,
      layerThreadWorktreeRestore,
    ),
  ),
);

const layerProviderTurnControlServiceProvided = ProviderTurnControlService.layer.pipe(
  Layer.provide(OpenDocketModelContext.layer),
  Layer.provide(
    Layer.mergeAll(
      layerEventSink,
      McpAppModelContext.layer,
      ProjectionStore.layer,
      layerProviderSessionManagerProvided,
    ),
  ),
);
const layerRuntimeRequestServiceProvided = RuntimeRequestService.layer.pipe(
  Layer.provide(Layer.merge(ProjectionStore.layer, layerProviderSessionManagerProvided)),
);
const layerCheckpointRollbackServiceProvided = CheckpointRollbackService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      ProjectStore.layer,
      layerCheckpointServiceProvided,
      layerEventSink,
      IdAllocator.layer,
      ProjectionStore.layer,
      layerProviderSessionManagerProvided,
      ThreadCommandExecutor.layer,
      layerRuntimePolicyProvided,
    ),
  ),
);
const layerCheckpointCaptureServiceProvided = CheckpointCaptureService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerCheckpointServiceProvided,
      layerEventSink,
      IdAllocator.layer,
      ProjectionStore.layer,
      ThreadCommandExecutor.layer,
    ),
  ),
);
const layerRunFinalizationServiceProvided = RunFinalizationService.layer.pipe(
  Layer.provide(Layer.merge(layerCheckpointCaptureServiceProvided, ProjectionStore.layer)),
);

const layerOrchestratorProvided = Orchestrator.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerCheckpointServiceProvided,
      CommandPolicy.layer,
      layerStores,
      layerEventSink,
      layerCommandReceiptStoreProvided,
      layerContextHandoffServiceProvided,
      IdAllocator.layer,
      ProjectStore.layer,
      TaskFolderStore.layer,
      ProviderAdapterRegistry.layerFromProviderInstanceRegistry,
      // Reuse the continuation worker's layer reference so memoization shares one request queue.
      ProviderContinuationRequests.layer,
      layerProviderEventIngestorProvided,
      layerRuntimePolicyProvided,
      layerProviderSessionManagerProvided,
      layerProviderSwitchServiceProvided,
      layerRunExecutionServiceProvided,
      ThreadForkService.layer,
    ),
  ),
);

// One scanner serves the wizard's scan and imports, so imports can reuse its candidates.
const layerAgentSessionScannerProvided = AgentSessionScanner.layer.pipe(
  Layer.provide(ProviderSessionRuntime.layer),
);
const layerAgentSessionImporterProvided = AgentSessionImporter.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerAgentSessionScannerProvided,
      layerProjectService,
      layerOrchestratorProvided,
      layerEventSink,
      IdAllocator.layer,
      ProviderSessionRuntime.layer,
      ProviderAdapterRegistry.layerFromProviderInstanceRegistry,
      ThreadCommandExecutor.layer,
      layerProjectionMaintenanceProvided,
    ),
  ),
);

const layerThreadManagementProvided = ThreadManagementService.layerWithLegacyImporter.pipe(
  Layer.provide(
    Layer.mergeAll(
      ProjectionStore.layer,
      EffectOutbox.layer,
      layerOrchestratorProvided,
      layerLegacyV1ThreadImporterProvided,
      layerCommandReceiptStoreProvided,
      layerProviderSessionManagerProvided,
      layerThreadWorktreeRestore,
      layerThreadRecoveryProvided,
    ),
  ),
);
const layerActionResumeProvided = ActionResume.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerThreadManagementProvided,
      ProjectStore.layer,
      layerCommandReceiptStoreProvided,
      ActionRunStore.layer,
      GitVcsDriver.layer,
    ),
  ),
  Layer.provide(layerUpdateDrainAdmission),
);
const layerWorktreeCleanupProvided = WorktreeCleanupService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerThreadManagementProvided,
      ProjectionStore.layer,
      ProjectStore.layer,
      layerProviderSessionManagerProvided,
      layerLegacyV1ThreadImporterProvided,
      layerEventInfrastructure,
    ),
  ),
);
const layerWorktreeCleanupWorkerProvided = Layer.effectDiscard(
  Effect.flatMap(WorktreeCleanupService.WorktreeCleanupService, (service) => service.start()),
).pipe(Layer.provideMerge(layerWorktreeCleanupProvided));
export const layerProjectSetupScriptRunner = ProjectSetupScriptRunner.layer.pipe(
  Layer.provide(layerProjectService),
  // Whether a thread came from a linked environment, which skips setup.
  Layer.provide(ProjectionStore.layer),
  Layer.provide(layerUpdateDrainAdmission),
);
const layerManagedProjectFoldersProvided = ManagedProjectFolders.layer.pipe(
  Layer.provide(layerProjectService),
);
const layerThreadLaunchProvided = ThreadLaunchService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerProjectSetupScriptRunner,
      layerManagedProjectFoldersProvided,
      layerThreadManagementProvided,
      layerCommandReceiptStoreProvided,
      layerEventSink,
      ProjectionStore.layer,
      IdAllocator.layer,
    ).pipe(Layer.provideMerge(layerProjectService)),
  ),
);
const layerThreadImportProvided = ThreadImportService.layer.pipe(
  Layer.provide(Layer.merge(layerEventSink, layerThreadManagementProvided)),
);
const layerWorkflowsProvided = WorkflowRuntime.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerThreadLaunchProvided,
      layerThreadManagementProvided,
      ThreadIssueService.layer.pipe(Layer.provide(layerOrchestratorProvided)),
    ).pipe(Layer.provideMerge(layerProjectService)),
  ),
  // Layers memoize by reference, so these are the links Settings and agents use.
  Layer.provide(PeerMcpClient.layer.pipe(Layer.provideMerge(PeerLinks.layer))),
);
const layerSecretRequestsProvided = SecretRequests.layer.pipe(
  Layer.provide(layerThreadManagementProvided),
);
// Cards are shown from /mcp and answered over WebSocket; one instance serializes both.
const layerFeedbackStoreProvided = FeedbackStore.layer.pipe(
  Layer.provide(layerThreadManagementProvided),
);
const layerThreadRecoveryRepairProvided = ThreadRecoveryRepair.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerThreadManagementProvided,
      ProjectionStore.layer,
      layerCommandReceiptStoreProvided,
      ProjectStore.layer,
      layerThreadLaunchProvided,
      layerThreadRecoveryProvided,
    ),
  ),
);

const layerScheduledTaskProvided = ScheduledTaskService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerThreadLaunchProvided,
      layerThreadManagementProvided,
      layerManagedProjectFoldersProvided,
      layerSecretRequestsProvided,
    ),
  ),
);
const layerThreadWorkspaceServiceProvided = ThreadWorkspaceService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerManagedProjectFoldersProvided,
      layerThreadManagementProvided,
      layerScheduledTaskProvided,
    ).pipe(Layer.provideMerge(layerProjectService)),
  ),
);
const layerProviderContinuationWorkerProvided = ProviderContinuationService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      ProviderContinuationRequests.layer,
      layerThreadManagementProvided,
      IdAllocator.layer,
    ),
  ),
);
const layerThreadTitleRegenerationProvided = ThreadTitleRegenerationService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerThreadManagementProvided,
      ProjectStore.layer,
      TextGeneration.layer.pipe(Layer.provide(ProviderInstallationGate.layer)),
    ),
  ),
);
const layerIncomingMessageSummaryProvided = IncomingMessageSummaryService.layer.pipe(
  Layer.provide(Layer.mergeAll(layerThreadManagementProvided, TextGeneration.layer)),
);
const layerEffectExecutorProvided = EffectWorker.layerExecutor.pipe(
  Layer.provide(
    Layer.mergeAll(
      EffectOutbox.layer,
      layerRunFinalizationServiceProvided,
      layerCheckpointRollbackServiceProvided,
      layerProviderSessionManagerProvided,
      layerProviderTurnControlServiceProvided,
      layerProviderTurnStartServiceProvided,
      layerRuntimeRequestServiceProvided,
      layerThreadTitleRegenerationProvided,
      layerIncomingMessageSummaryProvided,
      layerThreadManagementProvided,
      ProjectionStore.layer,
      layerProjectionMaintenanceProvided,
    ),
  ),
);
const layerEffectWorkerProvided = EffectWorker.layer.pipe(
  Layer.provide(Layer.merge(layerStores, layerEffectExecutorProvided)),
);
const layerProviderRuntimeRecoveryProvided = ProviderRuntimeRecoveryService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerEffectWorkerProvided,
      layerStores,
      layerEventSink,
      IdAllocator.layer,
      ProjectionStore.layer,
    ),
  ),
);

const layerMcpAppRequestsProvided = McpAppRequests.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      McpAppModelContext.layer,
      layerOrchestratorProvided,
      layerThreadManagementProvided,
      layerProviderSessionManagerProvided,
    ),
  ),
);

const layerMcpSignInProvided = McpSignIn.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerThreadManagementProvided,
      layerProviderSessionManagerProvided,
      ProjectionStore.layer,
      McpSignInNotices.layer.pipe(
        Layer.provide(Layer.mergeAll(ProjectionStore.layer, layerEventSink, IdAllocator.layer)),
      ),
    ),
  ),
);

export const layer = Layer.mergeAll(
  layerCommandOutputHubProvided,
  layerThreadRecoveryProvided,
  layerEventSink,
  layerOrchestratorProvided,
  layerMcpAppRequestsProvided,
  layerMcpSignInProvided,
  layerThreadManagementProvided,
  layerEffectWorkerProvided,
  layerProviderSessionManagerProvided,
  layerProviderAuthServiceProvided,
  layerProviderRuntimeRecoveryProvided,
  layerProjectionMaintenanceProvided,
  layerLegacyV1ThreadImporterProvided,
);

const layerEnvironmentPauseProvided = EnvironmentPause.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      EnvironmentPauseStore.layer,
      layerThreadManagementProvided,
      ProjectionStore.layer,
      EffectOutbox.layer,
      layerProviderSessionManagerProvided,
    ),
  ),
);

const layerEnvironmentAutomationResume = Layer.effectDiscard(
  Effect.gen(function* () {
    const scheduler = yield* Scheduler.Scheduler;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const actions = yield* ActionResume.ActionResume;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const pause = yield* EnvironmentPause.EnvironmentPause;
    // Delivery ordering must settle even while automatic admission is closed.
    // Its failures cannot prevent the independent release of admitted work.
    yield* scheduler.register("environment-pause-delivery", pause.continueResume, {
      runWhilePaused: true,
    });
    yield* scheduler.register(
      "environment-pause-resume",
      Effect.gen(function* () {
        yield* actions.retryPendingFollowUps;
        yield* orchestrator.resumeQueuedRuns;
        yield* outbox.notifyAvailable();
      }),
    );
  }),
).pipe(
  Layer.provide(
    Layer.mergeAll(
      layerOrchestratorProvided,
      layerActionResumeProvided,
      EffectOutbox.layer,
      layerEnvironmentPauseProvided,
    ),
  ),
);

export const layerProduction = Layer.mergeAll(
  WorktreeBranchSync.layer.pipe(
    Layer.provide(Layer.merge(layerThreadManagementProvided, ProjectionStore.layer)),
  ),
  layerEnvironmentAutomationResume,
  layerEnvironmentPauseProvided,
  layerThreadRecoveryRepairProvided,
  layerThreadWaitProvided,
  layerActionResumeProvided,
  layerWorktreeCleanupWorkerProvided,
  // The effect executor runs delayed workspace preparation retries through thread launches.
  layer.pipe(Layer.provide(layerThreadLaunchProvided)),
  layerManagedProjectFoldersProvided,
  layerThreadLaunchProvided,
  layerThreadImportProvided,
  layerScheduledTaskProvided,
  OwnerRestarts.layer.pipe(Layer.provide(layerThreadManagementProvided)),
  OwnerActivity.layerRetention,
  layerWorkflowsProvided,
  layerThreadWorkspaceServiceProvided,
  layerSecretRequestsProvided,
  layerFeedbackStoreProvided,
  GuestShareService.layer.pipe(
    Layer.provide(Layer.merge(layerOrchestratorProvided, layerCommandOutputHubProvided)),
  ),
  UsageLimitRecoveryWorker.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        ProjectionStore.layer,
        layerThreadManagementProvided,
        layerOrchestratorProvided,
      ),
    ),
  ),
  layerProviderContinuationWorkerProvided,
  layerAgentSessionScannerProvided,
  layerAgentSessionImporterProvided,
  // Terminal launch restores through it, so turn start still runs setup.
  layerThreadWorktreeRestore,
  EffectOutbox.layerPruneWorker.pipe(Layer.provide(EffectOutbox.layer)),
).pipe(
  Layer.provideMerge(layerUpdateDrainAdmission),
  Layer.provide(ResourceCleanupService.layer.pipe(Layer.provide(layerScheduledTaskProvided))),
  Layer.provide(Layer.effect(ArchiveTemporaryProjects, ProjectService.ProjectService)),
  Layer.provideMerge(layerProjectService),
  Layer.provide(Scheduler.layer),
  Layer.provideMerge(OwnerActivity.layer),
  Layer.provideMerge(EnvironmentPauseStore.layer),
  Layer.provideMerge(layerEventInfrastructure),
);
