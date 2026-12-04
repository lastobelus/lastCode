import * as DocumentText from "../provider/DocumentText.ts";
import { ThreadReadAuthorization } from "./ThreadReadAuthorization.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ServerConfig from "../config.ts";
import { createPendingAttachmentId, resolveAttachmentPath } from "../attachmentStore.ts";
import * as ThreadMessageIntake from "./ThreadMessageIntake.ts";
import { assert, it, vi } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  ChatAttachmentId,
  EnvironmentId,
  NodeId,
  ComposerContextId,
  type ChatAttachment,
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  GitCommandError,
  MessageId,
  RunId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  OrchestrationV2ThreadProjectionJson,
  type OrchestrationV2ThreadProjection,
  ScheduledTaskId,
  RunAttemptId,
  type ServerProvider,
  ThreadId,
  TextGenerationError,
  ServerSettingsError,
  VcsProcessExitError,
  UpdateDrainRequestId,
  UpdateDrainTargetVersion,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ScheduledTasks from "../scheduledTasks/ScheduledTaskService.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { ClaudeProviderCapabilitiesV2 } from "./Adapters/ClaudeAdapterV2.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import {
  approveLayoutCommands,
  layerTaskFoldersWithGit,
  type TaskFoldersTestState,
} from "../workspace/TaskFolders.testkit.ts";
import * as ThreadLaunch from "./ThreadLaunchService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ThreadRecoveryRepair from "./ThreadRecoveryRepairService.ts";
import * as ThreadRecovery from "./ThreadRecoveryService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ThreadTitleRegeneration from "./ThreadTitleRegenerationService.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as UpdateDrainRepository from "../persistence/UpdateDrainRepository.ts";
import * as UpdateDrain from "../updateDrain/UpdateDrain.ts";
import * as UpdateDrainAdmission from "../updateDrain/UpdateDrainAdmission.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as AcpRegistrySessions from "../provider/AcpRegistrySessions.ts";
import * as AcpRegistryRuntimeCoordinator from "@t3tools/provider-acp-registry/server/AcpRegistryRuntimeCoordinator";
import * as AgentSessionImporter from "../project/AgentSessionImporter.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";

const isThreadManagementProviderInstanceDisabledError = Schema.is(
  ThreadManagement.ThreadManagementProviderInstanceDisabledError,
);

const projectId = ProjectId.make("project:launch-test");
const otherProjectId = ProjectId.make("project:launch-other");
const encodeThreadProjection = Schema.encodeEffect(OrchestrationV2ThreadProjectionJson);
const dispatchIntakeCommand = (
  command: Parameters<typeof ThreadMessageIntake.dispatchCommand>[0],
) => ThreadMessageIntake.dispatchCommand(command, { managesProviders: true });
const isThreadLaunchError = Schema.is(ThreadLaunch.ThreadLaunchError);
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.1-codex",
} as const;
const project = {
  id: projectId,
  title: "Project",
  workspaceRoot: "/repo",
  repositoryIdentity: null,
  faviconPath: null,
  defaultModelSelection: modelSelection,
  defaultThreadEnvMode: null,
  scripts: [],
  trackedFolders: [],
  pinnedAt: null,
  archivedAt: null,
  createdAt: "2026-06-20T00:00:00.000Z",
  updatedAt: "2026-06-20T00:00:00.000Z",
  deletedAt: null,
} as const;

const otherProject = {
  ...project,
  id: otherProjectId,
  title: "Other",
  workspaceRoot: "/other-repo",
} as const;

const adapter = {
  instanceId: modelSelection.instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("provider execution is disabled in launch tests"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

const claudeModelSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-opus-5-5",
} as const;
const claudeAdapter = {
  instanceId: claudeModelSelection.instanceId,
  driver: ProviderDriverKind.make("claudeAgent"),
  getCapabilities: () => Effect.succeed(ClaudeProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("provider execution is disabled in launch tests"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

interface HarnessOptions {
  readonly closeTerminal?: TerminalManager.TerminalManager["Service"]["close"];
  readonly adapters?: ReadonlyArray<ProviderAdapter.ProviderAdapterV2["Service"]>;
  readonly withUpdateDrain?: boolean;
  readonly managedFolders?: Layer.Layer<ManagedProjectFolders.ManagedProjectFolders>;
  /** Defaults to a project that tracks no repository, so worktrees are single checkouts. */
  readonly taskFolders?: Layer.Layer<TaskFolders.TaskFolders>;
  readonly createWorktree?: GitWorkflow.GitWorkflowService["Service"]["createWorktree"];
  readonly removeWorktree?: GitWorkflow.GitWorkflowService["Service"]["removeWorktree"];
  readonly fetchWorktreeBaseCommit?: GitWorkflow.GitWorkflowService["Service"]["fetchWorktreeBaseCommit"];
  readonly remoteExists?: GitWorkflow.GitWorkflowService["Service"]["remoteExists"];
  readonly hasCommit?: GitWorkflow.GitWorkflowService["Service"]["hasCommit"];
  readonly renameBranch?: GitWorkflow.GitWorkflowService["Service"]["renameBranch"];
  readonly runSetup?: ProjectSetupScriptRunner.ProjectSetupScriptRunner["Service"]["runForThread"];
  readonly generateTitle?: TextGeneration.TextGeneration["Service"]["generateThreadTitle"];
  readonly generateBranchName?: TextGeneration.TextGeneration["Service"]["generateBranchName"];
  readonly serverSettings?: Parameters<typeof ServerSettings.layerTest>[0];
  readonly getLaunchSettings?: ServerSettings.ServerSettingsService["Service"]["getSettings"];
  readonly providers?: ReadonlyArray<ServerProvider>;
  readonly git?: Partial<GitWorkflow.GitWorkflowService["Service"]>;
  readonly dispatch?: (
    command: Parameters<ThreadManagement.ThreadManagementService["Service"]["dispatch"]>[0],
    dispatch: ThreadManagement.ThreadManagementService["Service"]["dispatch"],
  ) => ReturnType<ThreadManagement.ThreadManagementService["Service"]["dispatch"]>;
  readonly isGitRepository?: CheckpointStore.CheckpointStore["Service"]["isGitRepository"];
}

function makeHarness(options: HarnessOptions = {}) {
  const layerDatabase = SqlitePersistence.layerMemory;
  const admissionLayer = UpdateDrainAdmission.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        ProjectionStore.layer.pipe(
          Layer.provide(NodeCrypto.layerDigest),
          Layer.provide(layerDatabase),
        ),
        EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
        UpdateDrain.layer.pipe(
          Layer.provide(UpdateDrainRepository.layer),
          Layer.provide(layerDatabase),
        ),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
          pendingExecution: Effect.succeed([]),
        }),
        Layer.mock(TerminalManager.TerminalManager)({ refreshMetadata: Effect.succeed([]) }),
      ),
    ),
    Layer.orDie,
  );
  const layerServerSettings = ServerSettings.layerTest(options.serverSettings);
  const layerRegistry = ProviderAdapterRegistry.layerFromAdapters(options.adapters ?? [adapter]);
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: "thread-launch" },
    layerRegistry,
    {
      databaseLayer: layerDatabase,
      serverSettingsLayer: layerServerSettings,
      runEffectWorker: false,
      ...(options.withUpdateDrain ? { admissionLayer } : {}),
    },
  );
  const layerReceipts = CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase));
  const layerThreadManagement = ThreadManagement.layer.pipe(
    Layer.provide(layerOrchestrator),
    Layer.provide(layerServerSettings),
    Layer.provide(layerReceipts),
  );
  const layerOutbox = EffectOutbox.layer.pipe(Layer.provide(layerDatabase));
  const createWorktree = vi.fn(
    options.createWorktree ??
      ((input) =>
        Effect.succeed({
          worktree: { path: "/repo-worktrees/feature", refName: input.newRefName, headSha: "abc" },
        } as never)),
  );
  const renameBranch = vi.fn(
    options.renameBranch ?? ((input) => Effect.succeed({ branch: input.newBranch })),
  );
  const removeWorktree = vi.fn(
    options.removeWorktree ??
      ((_input: Parameters<GitWorkflow.GitWorkflowService["Service"]["removeWorktree"]>[0]) =>
        Effect.void),
  );
  const deleteLocalBranch = vi.fn(
    (_input: Parameters<GitWorkflow.GitWorkflowService["Service"]["deleteLocalBranch"]>[0]) =>
      Effect.void,
  );
  const runSetup = vi.fn(
    options.runSetup ?? (() => Effect.succeed({ status: "no-script" as const })),
  );
  const closeTerminal = vi.fn(options.closeTerminal ?? (() => Effect.void));
  const generateBranchName = vi.fn(
    options.generateBranchName ?? (() => Effect.succeed({ branch: "generated-branch" })),
  );
  const generateThreadTitle = vi.fn(
    options.generateTitle ?? (() => Effect.succeed({ title: "Generated title" })),
  );
  const layerExternalServices = Layer.mergeAll(
    WorktreeSetupTracker.layer,
    Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({ get: () => Effect.succeed(null) }),
    Layer.mock(TerminalManager.TerminalManager)({ close: closeTerminal }),
    Layer.mock(CheckpointStore.CheckpointStore)({
      isGitRepository: options.isGitRepository ?? (() => Effect.succeed(true)),
    }),
    Layer.succeed(ProjectService.ProjectService, {
      create: () => Effect.die("unused"),
      bootstrap: () => Effect.die("unused"),
      update: () => Effect.die("unused"),
      delete: () => Effect.die("unused"),
      listPage: () => Effect.die("unused"),
      listTemporaryOwnedBy: () => Effect.die("unused"),
      reconcileScripts: () => Effect.die("unused reconcileScripts"),
      getById: (id) =>
        Effect.succeed(
          id === projectId
            ? Option.some(project)
            : id === otherProjectId
              ? Option.some(otherProject)
              : Option.none(),
        ),
      getByWorkspaceRoot: () => Effect.succeedSome(project),
      workspaceScanDirectory: () => Effect.die("unused"),
      snapshot: Effect.die("unused"),
      getShell: () => Effect.die("unused"),
      listShells: () => Effect.die("unused"),
    }),
    Layer.mock(GitWorkflow.GitWorkflowService)({
      repositoryRoot: () => Effect.succeed(project.workspaceRoot),
      createWorktree,
      renameBranch,
      fetchWorktreeBaseCommit:
        options.fetchWorktreeBaseCommit ??
        (() => Effect.succeed({ commitSha: "remote-main-sha", remoteRefName: "origin/main" })),
      hasCommit: options.hasCommit ?? (() => Effect.succeed(false)),
      currentBranch: () => Effect.succeed(null),
      resolveWorktreeBaseRemote: () => Effect.succeed({ remoteName: "origin", branchName: "main" }),
      resolvePrimaryRemoteName: () => Effect.succeed("origin"),
      resolveDefaultBranchName: () => Effect.succeed("main"),
      remoteExists: options.remoteExists ?? (() => Effect.succeed(true)),
      remoteBranchExists: () => Effect.succeed(true),
      listLocalBranchNames: () => Effect.succeed([]),
      removeWorktree,
      deleteLocalBranch,
      ...options.git,
    }),
    Layer.succeed(ProjectSetupScriptRunner.ProjectSetupScriptRunner, {
      runForThread: runSetup,
    }),
    Layer.mock(TextGeneration.TextGeneration)({
      generateThreadTitle,
      generateBranchName,
    }),
    layerServerSettings,
    ProviderRegistryMock.layer(options.providers),
    options.taskFolders ??
      Layer.mock(TaskFolders.TaskFolders)({ plan: () => Effect.succeed(null) }),
    options.managedFolders ??
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/projects",
        isScratchProject: () => Effect.succeed(false),
        folderForThread: () => Effect.succeedNone,
      }),
  );
  const interceptDispatch = options.dispatch;
  const layerLaunchThreads =
    interceptDispatch === undefined
      ? layerThreadManagement
      : Layer.effect(
          ThreadManagement.ThreadManagementService,
          Effect.gen(function* () {
            const threads = yield* ThreadManagement.ThreadManagementService;
            return ThreadManagement.ThreadManagementService.of({
              ...threads,
              dispatch: (command) => interceptDispatch(command, threads.dispatch),
            });
          }),
        ).pipe(Layer.provide(layerThreadManagement));
  const layerLaunch = ThreadLaunch.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerExternalServices,
        layerReceipts,
        layerOrchestrator,
        ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer), Layer.provide(layerDatabase)),
        NodeServices.layer,
        // The replay harness also supplies ThreadManagement and would shadow the dispatch fixture.
        layerLaunchThreads,
        IdAllocator.layer,
        options.getLaunchSettings === undefined
          ? Layer.empty
          : Layer.mock(ServerSettings.ServerSettingsService)({
              getSettings: options.getLaunchSettings,
            }),
      ),
    ),
  );
  const layerProjectedProjects = Layer.mock(ProjectStore.ProjectStoreV2)({
    get: (requestedProjectId) =>
      Effect.succeed(
        requestedProjectId === projectId
          ? Option.some({
              projectId,
              title: project.title,
              workspaceRoot: project.workspaceRoot,
              defaultModelSelection: project.defaultModelSelection,
              defaultThreadEnvMode: null,
              hasCustomTitle: false,
              autoPull: false,
              faviconPath: null,
              projectIcon: null,
              scripts: project.scripts,
              trackedFolders: [],
              pinnedAt: null,
              archivedAt: null,
              createdAt: project.createdAt,
              updatedAt: project.updatedAt,
              deletedAt: project.deletedAt,
            })
          : Option.none(),
      ),
  });
  const layerTitleRegeneration = ThreadTitleRegeneration.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerThreadManagement,
        layerProjectedProjects,
        layerExternalServices,
        NodeServices.layer,
      ),
    ),
  );
  return {
    layer: Layer.mergeAll(
      layerLaunch,
      layerRegistry,
      layerOrchestrator,
      layerThreadManagement,
      layerTitleRegeneration,
      layerProjectedProjects,
      layerOutbox,
      layerReceipts,
      ThreadCommandExecutor.layer,
      layerDatabase,
      layerExternalServices,
    ),
    admissionLayer,
    createWorktree,
    removeWorktree,
    deleteLocalBranch,
    renameBranch,
    generateBranchName,
    generateThreadTitle,
    runSetup,
    closeTerminal,
  };
}

function launchInput(input: {
  readonly command: string;
  readonly thread: string;
  readonly message?: string;
  readonly workspace?: ThreadLaunch.ThreadLaunchWorkspaceStrategy;
}) {
  return {
    commandId: CommandId.make(input.command),
    threadId: ThreadId.make(input.thread),
    projectId,
    title: "New thread",
    modelSelection,
    runtimeMode: "full-access" as const,
    interactionMode: "default" as const,
    workspaceStrategy: input.workspace ?? { type: "root" as const },
    ...(input.message === undefined
      ? {}
      : {
          initialMessage: {
            messageId: MessageId.make(`${input.message}:id`),
            text: input.message,
            attachments: [],
          },
        }),
    createdBy: "user" as const,
    creationSource: "web" as const,
  };
}

const forkSideChat = (
  threads: ThreadManagement.ThreadManagementService["Service"],
  sourceThreadId: ThreadId,
  suffix: string,
) => {
  const targetThreadId = ThreadId.make(`thread:side-chat:${suffix}`);
  return threads
    .dispatch({
      type: "thread.fork",
      commandId: CommandId.make(`fork:side-chat:${suffix}`),
      sourceThreadId,
      targetThreadId,
      sourcePoint: { type: "latest_stable" },
      sideChat: true,
      createdBy: "user",
      creationSource: "web",
    })
    .pipe(Effect.as(targetThreadId));
};

// These recovery fixtures retain the separate claim/message boundary of an interrupted launch.
function useSeparateInitialMessage(threads: ThreadManagement.ThreadManagementService["Service"]) {
  const dispatchLaunch = threads.dispatchLaunch;
  return vi.spyOn(threads, "dispatchLaunch").mockImplementation((input) => {
    if (input.claim.type !== "thread.create") return dispatchLaunch(input);
    const { initialMessage: _initialMessage, ...claim } = input.claim;
    return dispatchLaunch({ ...input, claim });
  });
}

it.effect("authorizes an allocated first message before its run is committed", () => {
  const harness = makeHarness();
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const { threadId: suppliedThreadId, ...input } = launchInput({
      command: "authorize-generated-first-message",
      thread: "unused-supplied-thread",
    });
    let authorized: { threadId: ThreadId; messageId: MessageId } | undefined;
    const launched = yield* launches
      .launch({
        ...input,
        initialMessage: { text: "First message", attachments: [] },
      })
      .pipe(
        Effect.provideService(ThreadReadAuthorization, {
          authorize: (threadId, messageId) =>
            Effect.gen(function* () {
              const shell = yield* threads.getThreadShell(threadId);
              const before =
                shell === null ? { runs: [] } : yield* threads.getThreadRecords(threadId, ["runs"]);
              assert.isFalse(before.runs.some((run) => run.userMessageId === messageId));
              authorized = { threadId, messageId };
            }).pipe(Effect.orDie),
        }),
      );
    assert.isDefined(authorized);
    assert.notEqual(launched.threadId, suppliedThreadId);
    assert.equal(authorized?.threadId, launched.threadId);
    assert.equal(launched.projection.runs[0]?.userMessageId, authorized?.messageId);
  }).pipe(Effect.provide(harness.layer));
});

const launchDrainId = UpdateDrainRequestId.make("launch:drain");
const startLaunchDrain = Effect.gen(function* () {
  const admission = yield* UpdateDrainAdmission.UpdateDrainAdmission;
  yield* admission.dispatch({
    type: "update-drain.start",
    commandId: CommandId.make("launch:start-drain"),
    requestId: launchDrainId,
    targetVersion: UpdateDrainTargetVersion.make("1.2.3"),
    createdAt: DateTime.formatIso(yield* DateTime.now),
  });
});
const awaitLaunchCommand = (commandId: CommandId) =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    yield* threads.streamStoredEvents.pipe(
      Stream.filter((stored) => stored.commandId === commandId),
      Stream.take(1),
      Stream.runDrain,
    );
  });

it.effect(
  "finishes accepted workspace preparation during drain without reopening user rebinding",
  () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const harness = makeHarness({
        withUpdateDrain: true,
        createWorktree: (input) =>
          Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as({
              worktree: {
                path: "/repo-worktrees/accepted",
                refName: input.newRefName,
                headSha: "abc",
              },
            } as never),
          ),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const admission = yield* UpdateDrainAdmission.UpdateDrainAdmission;
        const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
        const input = launchInput({
          command: "launch:accepted",
          thread: "thread:accepted",
          message: "Prepare",
          workspace: { type: "worktree", baseRef: "main", branch: "feature" },
        });
        yield* launches.launch(input);
        yield* Deferred.await(entered);
        yield* startLaunchDrain;
        assert.equal(
          (yield* admission.claimActivation({ requestId: launchDrainId }).pipe(Effect.result))._tag,
          "Failure",
        );
        const rebind = {
          type: "thread.metadata.update" as const,
          commandId: CommandId.make("launch:user-rebind"),
          threadId: input.threadId,
          worktreePath: "/other-worktree",
        };
        assert.equal((yield* threads.dispatch(rebind).pipe(Effect.result))._tag, "Failure");
        assert.isTrue(Option.isNone(yield* receipts.getByCommandId(rebind.commandId)));
        yield* Deferred.succeed(release, undefined);
        yield* awaitLaunchCommand(CommandId.make(`${input.commandId}:release`));
        const projection = yield* threads.getThreadProjection(input.threadId);
        assert.equal(projection.thread.worktreePath, "/repo-worktrees/accepted");
        assert.equal(projection.runs[0]?.status, "starting");
        assert.lengthOf(harness.removeWorktree.mock.calls, 0);
        assert.isTrue(
          Option.isSome(
            yield* receipts.getByCommandId(CommandId.make(`${input.commandId}:workspace`)),
          ),
        );
      }).pipe(
        Effect.ensuring(Deferred.succeed(release, undefined)),
        Effect.provide(Layer.merge(harness.layer, harness.admissionLayer)),
      );
    }),
);

it.effect(
  "records an accepted branch rename after claim only when its plan schedules no cleanup",
  () =>
    Effect.gen(function* () {
      const harness = makeHarness({ withUpdateDrain: true });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const admission = yield* UpdateDrainAdmission.UpdateDrainAdmission;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const git = yield* GitWorkflow.GitWorkflowService;
        const input = launchInput({
          command: "launch:rename",
          thread: "thread:rename",
          message: "Prepare",
          workspace: { type: "worktree", baseRef: "main", branch: "feature" },
        });
        yield* launches.launch(input);
        yield* awaitLaunchCommand(CommandId.make(`${input.commandId}:release`));
        const projection = yield* threads.getThreadProjection(input.threadId);
        // Automatic naming now completes before run release; model only its late bookkeeping here.
        const renamed = yield* git.renameBranch({
          cwd: "/repo-worktrees/feature",
          oldBranch: "feature",
          newBranch: "renamed",
        });
        yield* threads.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("launch:stop"),
          threadId: input.threadId,
        });
        yield* startLaunchDrain;
        yield* admission.claimActivation({ requestId: launchDrainId });
        const rebind = {
          type: "thread.metadata.update" as const,
          commandId: CommandId.make("launch:claimed-user-rebind"),
          threadId: input.threadId,
          worktreePath: "/repo-worktrees/feature",
        };
        assert.equal((yield* threads.dispatch(rebind).pipe(Effect.result))._tag, "Failure");
        const renamedId = CommandId.make(`${input.commandId}:branch-rename`);
        yield* threads.dispatch({
          type: "thread.workspace.complete",
          commandId: renamedId,
          threadId: input.threadId,
          requestId: input.commandId,
          runId: projection.runs[0]!.id,
          branch: renamed.branch,
          worktreePath: "/repo-worktrees/feature",
          expectedBranch: "feature",
          expectedWorktreePath: "/repo-worktrees/feature",
        });
        yield* awaitLaunchCommand(renamedId);
        assert.equal((yield* threads.getThreadProjection(input.threadId)).thread.branch, "renamed");
        assert.deepEqual(yield* outbox.listByCommandId(renamedId), []);
        assert.equal(harness.renameBranch.mock.calls[0]?.[0]?.newBranch, "renamed");
      }).pipe(Effect.provide(Layer.merge(harness.layer, harness.admissionLayer)));
    }),
);

it.effect.each(["source", "run", "workspace", "cancel", "archive", "deleted"] as const)(
  "refuses an accepted preparation completion with stale %s ownership",
  (stale) =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const harness = makeHarness({
        withUpdateDrain: true,
        createWorktree: () =>
          Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.andThen(Effect.die("test keeps provisioning held")),
          ),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
        const input = launchInput({
          command: "launch:stale",
          thread: "thread:stale",
          message: "Prepare",
          workspace: { type: "worktree", baseRef: "main", branch: "feature" },
        });
        yield* launches.launch(input);
        yield* Deferred.await(entered);
        const runId = (yield* threads.getThreadProjection(input.threadId)).runs[0]!.id;
        if (stale === "cancel")
          yield* threads.dispatch({
            type: "thread.stop",
            commandId: CommandId.make("launch:cancel"),
            threadId: input.threadId,
          });
        if (stale === "deleted")
          yield* threads.dispatch({
            type: "thread.delete",
            commandId: CommandId.make("launch:delete"),
            threadId: input.threadId,
          });
        if (stale === "archive") {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          yield* orchestrator.dispatch({
            type: "thread.stop",
            commandId: CommandId.make("launch:archive-stop"),
            threadId: input.threadId,
          });
          const archived = yield* orchestrator.dispatch({
            type: "thread.archive",
            commandId: CommandId.make("launch:archive"),
            threadId: input.threadId,
            childDisposition: "stop_and_archive",
            expectedChildThreadIds: [],
          });
          assert.isTrue(
            archived.storedEvents.some(
              (stored) =>
                stored.commandId === CommandId.make("launch:archive") &&
                stored.event.type === "thread.metadata-updated" &&
                stored.event.payload.archivePending?.commandId ===
                  CommandId.make("launch:archive") &&
                stored.event.payload.archivePending.status === "stopping",
            ),
          );
          assert.equal(
            (yield* threads.getThreadProjection(input.threadId)).thread.archivePending?.status,
            "stopping",
          );
          assert.equal(
            Option.getOrThrow(yield* receipts.getByCommandId(CommandId.make("launch:archive")))
              .status,
            "accepted",
          );
        }
        yield* startLaunchDrain;
        const completion = {
          type: "thread.workspace.complete" as const,
          commandId: CommandId.make("launch:stale-completion"),
          threadId: input.threadId,
          requestId: stale === "source" ? CommandId.make("unaccepted:source") : input.commandId,
          runId: stale === "run" ? RunId.make("wrong:run") : runId,
          expectedWorktreePath: stale === "workspace" ? "/wrong-worktree" : null,
          worktreePath: "/repo-worktrees/stale",
          branch: "feature",
        };
        const result = yield* threads.dispatch(completion).pipe(Effect.result);
        assert.equal(result._tag, "Failure");
        if (stale === "archive") {
          if (result._tag === "Failure")
            assert.equal(result.failure._tag, "OrchestratorThreadArchivingError");
          assert.isTrue(Option.isNone(yield* receipts.getByCommandId(completion.commandId)));
        }
        assert.isNull((yield* threads.getThreadProjection(input.threadId)).thread.worktreePath);
        yield* Deferred.succeed(release, undefined);
      }).pipe(
        Effect.ensuring(Deferred.succeed(release, undefined)),
        Effect.provide(Layer.merge(harness.layer, harness.admissionLayer)),
      );
    }),
);

it.effect(
  "refuses an empty-thread workspace binding after claim and cleans the abandoned worktree",
  () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const removed = yield* Deferred.make<void>();
      const harness = makeHarness({
        withUpdateDrain: true,
        createWorktree: (input) =>
          Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as({
              worktree: {
                path: "/repo-worktrees/abandoned",
                refName: input.newRefName,
                headSha: "abc",
              },
            } as never),
          ),
        removeWorktree: () => Deferred.succeed(removed, undefined).pipe(Effect.asVoid),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const admission = yield* UpdateDrainAdmission.UpdateDrainAdmission;
        const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const input = launchInput({
          command: "launch:empty",
          thread: "thread:empty",
          workspace: { type: "worktree", baseRef: "main", branch: "feature" },
        });
        yield* launches.launch(input);
        yield* Deferred.await(entered);
        yield* startLaunchDrain;
        yield* admission.claimActivation({ requestId: launchDrainId });
        yield* Deferred.succeed(release, undefined);
        yield* Deferred.await(removed);
        const completionId = CommandId.make(`${input.commandId}:workspace`);
        assert.isNull((yield* threads.getThreadProjection(input.threadId)).thread.worktreePath);
        assert.isTrue(Option.isNone(yield* receipts.getByCommandId(completionId)));
        assert.deepEqual(yield* outbox.listByCommandId(completionId), []);
        assert.equal(harness.removeWorktree.mock.calls[0]?.[0]?.path, "/repo-worktrees/abandoned");
      }).pipe(
        Effect.ensuring(Deferred.succeed(release, undefined)),
        Effect.provide(Layer.merge(harness.layer, harness.admissionLayer)),
      );
    }),
);

it.effect.each(
  (["new", "existing"] as const).flatMap((target) =>
    (["user", "agent"] as const).map((createdBy) => ({ target, createdBy })),
  ),
)(
  "attributes $createdBy-configured automations in $target threads without changing their prompt",
  ({ target, createdBy }) => {
    const harness = makeHarness();
    const layerScheduledTasks = ScheduledTasks.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          harness.layer,
          NodeCrypto.layer,
          Scheduler.layer,
          Layer.mock(SecretRequests.SecretRequests)({}),
          ManagedPolicy.layerTest(),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        ),
      ),
    );
    return Effect.gen(function* () {
      const tasks = yield* ScheduledTasks.ScheduledTaskService;
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const existing =
        target === "existing"
          ? yield* launches.launch(
              launchInput({ command: "command:existing", thread: "thread:existing" }),
            )
          : null;
      const { task } = yield* tasks.upsert({
        id: ScheduledTaskId.make("scheduled-task:attribution"),
        title: "Daily audit",
        prompt: "Audit performance and crashes.",
        enabled: false,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId,
        threadId: existing?.threadId ?? null,
        workspaceStrategy: { type: "root" },
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        createdBy,
        creationSource: createdBy === "agent" ? "mcp" : "web",
      });
      const result = yield* tasks.runNow({ id: task.id });
      assert.equal(result.task.lastRunStatus, "succeeded");
      const projectThreads = yield* threads.listProjectThreads({
        projectId,
        includeSubagents: false,
      });
      const thread =
        projectThreads.find((candidate) => candidate.id === existing?.threadId) ??
        projectThreads[0];
      assert.isDefined(thread);
      assert.equal(result.threadId, thread!.id);
      const projection = yield* threads.getThreadProjection(thread!.id);
      const wire = yield* encodeThreadProjection(projection);
      assert.equal(wire.messages[0]?.text, task.prompt);
      assert.equal(wire.messages[0]?.scheduledTaskId, task.id);
      assert.equal(wire.messages[0]?.createdBy, createdBy);
      const turnItem = wire.turnItems.find(
        (item): item is Extract<typeof item, { type: "user_message" }> =>
          item.type === "user_message",
      );
      assert.equal(turnItem?.text, task.prompt);
      assert.equal(turnItem?.scheduledTaskId, task.id);
    }).pipe(Effect.provide(Layer.mergeAll(harness.layer, layerScheduledTasks)));
  },
);

it.effect(
  "returns no dispatched thread when sending an automation to a missing thread fails",
  () => {
    const harness = makeHarness();
    const layerScheduledTasks = ScheduledTasks.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          harness.layer,
          NodeCrypto.layer,
          Scheduler.layer,
          Layer.mock(SecretRequests.SecretRequests)({}),
          ManagedPolicy.layerTest(),
        ),
      ),
    );
    return Effect.gen(function* () {
      const tasks = yield* ScheduledTasks.ScheduledTaskService;
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const { threadId } = yield* launches.launch(
        launchInput({ command: "command:missing", thread: "thread:missing" }),
      );
      const { task } = yield* tasks.upsert({
        title: "Daily audit",
        prompt: "Audit performance and crashes.",
        enabled: false,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId,
        threadId,
        workspaceStrategy: { type: "root" },
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        createdBy: "user",
        creationSource: "web",
      });
      yield* threads.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("command:missing:delete"),
        threadId,
      });
      const result = yield* tasks.runNow({ id: task.id });
      assert.equal(result.task.lastRunStatus, "failed");
      assert.isNull(result.threadId);
      assert.equal(result.task.threadId, threadId);
    }).pipe(Effect.provide(Layer.mergeAll(harness.layer, layerScheduledTasks)));
  },
);

it.effect("leaves delegated tasks and workflow agent steps out of the top-level list", () => {
  const harness = makeHarness();
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    yield* launches.launch(
      launchInput({ command: "command:top-level", thread: "thread:top-level" }),
    );
    const delegated = yield* launches.launch({
      ...launchInput({ command: "command:delegated", thread: "thread:delegated" }),
      createdBy: "agent",
      creationSource: "mcp",
      linkOrigin: { sessionId: "mcp-session:linked", label: "Linked laptop" },
      delegatedFrom: {
        environmentId: EnvironmentId.make("environment:linked"),
        threadId: ThreadId.make("thread:remote-parent"),
        title: "Remote parent",
      },
    });
    const workflowStep = yield* launches.launch({
      ...launchInput({ command: "command:workflow-step", thread: "thread:workflow-step" }),
      createdBy: "system",
      creationSource: "server",
      workflowRun: {
        environmentId: EnvironmentId.make("environment:local"),
        runId: "run:1",
        workflow: "review",
        step: "agent",
      },
    });
    const listed = yield* threads.listProjectThreads({ projectId, includeSubagents: false });
    assert.deepEqual(
      listed.map((thread) => thread.id),
      [ThreadId.make("thread:top-level")],
    );
    const all = yield* threads.listProjectThreads({ projectId, includeSubagents: true });
    assert.includeMembers(
      all.map((thread) => thread.id),
      [delegated.threadId, workflowStep.threadId],
    );
  }).pipe(Effect.provide(harness.layer));
});

it.effect("runs a thread-bound automation on the provider the thread uses now", () => {
  const harness = makeHarness({ adapters: [adapter, claudeAdapter] });
  const layerScheduledTasks = ScheduledTasks.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        harness.layer,
        NodeCrypto.layer,
        Scheduler.layer,
        Layer.mock(SecretRequests.SecretRequests)({}),
        ManagedPolicy.layerTest(),
      ),
    ),
  );
  return Effect.gen(function* () {
    const tasks = yield* ScheduledTasks.ScheduledTaskService;
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const launched = yield* launches.launch(
      launchInput({ command: "command:switched", thread: "thread:switched" }),
    );
    const { task } = yield* tasks.upsert({
      id: ScheduledTaskId.make("scheduled-task:switched"),
      title: "Hourly check",
      prompt: "Check on the delegated workers.",
      enabled: false,
      schedule: { type: "interval", everyMs: 3_600_000 },
      projectId,
      threadId: launched.threadId,
      workspaceStrategy: { type: "root" },
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      createdBy: "agent",
      creationSource: "mcp",
    });
    yield* threads.dispatch({
      type: "thread.model-selection.set",
      commandId: CommandId.make("command:switch-selection"),
      threadId: launched.threadId,
      modelSelection: claudeModelSelection,
    });

    const result = yield* tasks.runNow({ id: task.id });
    assert.equal(result.task.lastRunStatus, "succeeded");
    const projection = yield* threads.getThreadProjection(launched.threadId);
    const message = projection.messages.find((item) => item.scheduledTaskId === task.id);
    const run = projection.runs.find((item) => item.id === message?.runId);
    assert.deepStrictEqual(run?.modelSelection, claudeModelSelection);
    assert.deepStrictEqual(projection.thread.modelSelection, claudeModelSelection);
  }).pipe(Effect.provide(Layer.mergeAll(harness.layer, layerScheduledTasks)));
});

it.effect("retains automation and sender attribution while a message waits in the queue", () => {
  const harness = makeHarness({ runSetup: () => Effect.never });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const launched = yield* launches.launch(
      launchInput({
        command: "command:automation:queue",
        thread: "thread:automation:queue",
        message: "First message",
        workspace: { type: "worktree", baseRef: "main" },
      }),
    );
    const scheduledTaskId = ScheduledTaskId.make("scheduled-task:queued");
    const senderThreadId = ThreadId.make("thread:agent-sender");
    yield* threads.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create:agent-sender"),
      threadId: senderThreadId,
      projectId,
      title: "Agent sender",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    const queued = yield* threads.sendToThread({
      projectId,
      commandId: CommandId.make("command:automation:queued"),
      threadId: launched.threadId,
      messageId: MessageId.make("message:automation:queued"),
      scheduledTaskId,
      senderThreadId,
      text: "Run the audit",
      attachments: [],
      mode: "queue",
      createdBy: "agent",
      creationSource: "mcp",
    });
    assert.equal(queued.delivery, "queued");
    const projection = yield* threads.getThreadProjection(launched.threadId);
    const message = projection.messages.find((item) => item.id === queued.message.id);
    assert.equal(message?.scheduledTaskId, scheduledTaskId);
    assert.equal(message?.senderThreadId, senderThreadId);
    assert.equal(message?.text, "Run the audit");
    // A fresh send queues instead of steering, so it needs no steerable run.
    const fresh = yield* threads.sendToThread({
      projectId,
      commandId: CommandId.make("command:automation:queued-fresh"),
      threadId: launched.threadId,
      messageId: MessageId.make("message:automation:queued-fresh"),
      text: "Start over",
      attachments: [],
      mode: "steer",
      freshContext: true,
      createdBy: "agent",
      creationSource: "mcp",
    });
    assert.equal(fresh.delivery, "queued");
    assert.isTrue(fresh.run.freshContext);
  }).pipe(Effect.provide(harness.layer));
});

it.effect("a run asked for a result stores what its agent submits once it fits the schema", () => {
  const harness = makeHarness({ runSetup: () => Effect.never });
  const outputSchema = {
    type: "object",
    properties: { verdict: { enum: ["merge", "fix-first"] } },
    required: ["verdict"],
  };
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const input = launchInput({
      command: "command:output:launch",
      thread: "thread:output",
      message: "Review it",
      workspace: { type: "worktree", baseRef: "main" },
    });
    const launched = yield* launches.launch({
      ...input,
      initialMessage: { ...input.initialMessage!, outputSchema },
    });
    const submit = (command: string, json: string) =>
      threads.submitRunOutput({
        threadId: launched.threadId,
        commandId: CommandId.make(command),
        json,
      });

    const rejected = yield* submit("command:output:bad", '{"verdict":"maybe"}').pipe(Effect.flip);
    assert.equal(rejected._tag, "ThreadManagementRunOutputRejectedError");
    // What did not fit is kept as the cause, for the agent that wrote it and nobody's logs.
    assert.equal(rejected.message, "The result does not match the schema.");
    assert.include(
      String((rejected as { cause?: { message?: string } }).cause?.message),
      "verdict",
    );
    const unparsed = yield* submit("command:output:text", "merge").pipe(Effect.flip);
    assert.include(unparsed.message, "not valid JSON");

    const accepted = yield* submit("command:output:good", '{"verdict":"merge","note":"kept"}');
    const stored = (yield* threads.getThreadProjection(launched.threadId)).runs.find(
      (run) => run.id === accepted.runId,
    );
    assert.deepStrictEqual(stored?.outputSchema, outputSchema);
    // Kept as submitted, including what the schema does not name.
    assert.deepStrictEqual(stored?.output?.value, { verdict: "merge", note: "kept" });

    // Asking for a result never joins the running turn, and a plain turn has nothing to submit to.
    const next = yield* threads.sendToThread({
      projectId,
      commandId: CommandId.make("command:output:next"),
      threadId: launched.threadId,
      messageId: MessageId.make("message:output:next"),
      text: "Review it again",
      attachments: [],
      mode: "steer",
      outputSchema,
      createdBy: "agent",
      creationSource: "mcp",
    });
    assert.equal(next.delivery, "queued");
    assert.deepStrictEqual(next.run.outputSchema, outputSchema);
    assert.isUndefined(next.run.output);
    const unusable = yield* threads
      .sendToThread({
        projectId,
        commandId: CommandId.make("command:output:unusable"),
        threadId: launched.threadId,
        messageId: MessageId.make("message:output:unusable"),
        text: "Review it again",
        attachments: [],
        mode: "queue",
        outputSchema: { $ref: "#/$defs/Missing" },
        createdBy: "agent",
        creationSource: "mcp",
      })
      .pipe(Effect.result);
    assert.isTrue(Result.isFailure(unusable));
  }).pipe(Effect.provide(harness.layer));
});

it.effect("a run that was not asked for a result rejects a submission", () => {
  const harness = makeHarness({ runSetup: () => Effect.never });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const launched = yield* launches.launch(
      launchInput({
        command: "command:no-output:launch",
        thread: "thread:no-output",
        message: "Just talk",
        workspace: { type: "worktree", baseRef: "main" },
      }),
    );
    const rejected = yield* threads
      .submitRunOutput({
        threadId: launched.threadId,
        commandId: CommandId.make("command:no-output:submit"),
        json: "{}",
      })
      .pipe(Effect.flip);
    assert.include(rejected.message, "not asked for a result");
  }).pipe(Effect.provide(harness.layer));
});

it.effect("provisions independent launches concurrently instead of behind a global semaphore", () =>
  Effect.gen(function* () {
    const setupCount = yield* Ref.make(0);
    const bothEntered = yield* Deferred.make<void>();
    const allowSetup = yield* Deferred.make<void>();
    const harness = makeHarness({
      runSetup: () =>
        Ref.updateAndGet(setupCount, (count) => count + 1).pipe(
          Effect.tap((count) =>
            count === 2 ? Deferred.succeed(bothEntered, undefined) : Effect.void,
          ),
          Effect.andThen(Deferred.await(allowSetup)),
          Effect.as({ status: "no-script" as const }),
        ),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const results = yield* Effect.all(
        [
          launches.launch(
            launchInput({
              command: "command:launch:concurrent-a",
              thread: "thread:launch:concurrent-a",
              message: "First",
              workspace: { type: "worktree", baseRef: "main" },
            }),
          ),
          launches.launch(
            launchInput({
              command: "command:launch:concurrent-b",
              thread: "thread:launch:concurrent-b",
              message: "Second",
              workspace: { type: "worktree", baseRef: "main" },
            }),
          ),
        ],
        { concurrency: "unbounded" },
      );
      assert.deepEqual(
        results.map((result) => result.projection.runs[0]?.status),
        ["preparing", "preparing"],
      );
      yield* Deferred.await(bothEntered);
      assert.equal(yield* Ref.get(setupCount), 2);
      yield* Deferred.succeed(allowSetup, undefined);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect.each([" /COMPACT "])(
  "uses the first conversation message for a title after %s",
  (nativeCommand) =>
    Effect.gen(function* () {
      const harness = makeHarness();
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const launched = yield* launches.launch({
          ...launchInput({
            command: "compact-title",
            thread: "compact-title-thread",
            message: nativeCommand,
          }),
          generateTitle: true,
        });
        assert.isUndefined(
          (yield* threads.getThreadProjection(launched.threadId)).thread.titleRegeneration,
        );
        assert.isNull((yield* threads.getThreadProjection(launched.threadId)).thread.lastVisitedAt);
        assert.isFalse(
          (yield* outbox.listByCommandId(CommandId.make("compact-title"))).some(
            (effect) => effect.request.type === "thread-title.generate",
          ),
        );
        const commandId = CommandId.make("compact-title-conversation");
        const messageId = MessageId.make("compact-title-conversation-message");
        yield* threads.dispatch({
          type: "message.dispatch",
          commandId,
          threadId: launched.threadId,
          messageId,
          createdBy: "user",
          creationSource: "web",
          text: "Fix the failing parser",
          attachments: [],
          dispatchMode: { type: "defer_start" },
        });
        assert.equal(
          (yield* threads.getThreadProjection(launched.threadId)).thread.titleRegeneration
            ?.requestId,
          commandId,
        );
        assert.deepEqual(
          (yield* outbox.listByCommandId(commandId))
            .filter((effect) => effect.request.type === "thread-title.generate")
            .map((effect) => effect.request),
          [{ type: "thread-title.generate", kind: { type: "initial", messageId } }],
        );
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect("keeps native maintenance commands out of steering and restart messages", () =>
  Effect.gen(function* () {
    const harness = makeHarness();
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      for (const scenario of [
        {
          name: "compact-steer",
          first: "Fix the parser",
          next: " /COMPACT ",
          mode: "steer_active",
        },
        {
          name: "compact-restart",
          first: "Fix the parser",
          next: "/compact",
          mode: "restart_active",
        },
        {
          name: "logout-steer",
          first: "Fix the parser",
          next: "/logout",
          mode: "steer_active",
        },
        {
          name: "logout-restart",
          first: "Fix the parser",
          next: "/logout",
          mode: "restart_active",
        },
        {
          name: "steer-logout",
          first: "/logout",
          next: "Continue with the parser",
          mode: "steer_active",
        },
        {
          name: "steer-compaction",
          first: "/compact",
          next: "Continue with the parser",
          mode: "steer_active",
        },
      ] as const) {
        const launched = yield* launches.launch(
          launchInput({
            command: `${scenario.name}:launch`,
            thread: scenario.name,
            message: scenario.first,
          }),
        );
        const before = yield* threads.getThreadProjection(launched.threadId);
        const targetRun = before.runs[0];
        if (targetRun === undefined) return yield* Effect.die("Launch must create a run");
        const commandId = CommandId.make(`${scenario.name}:message`);
        const dispatch = threads.dispatch({
          type: "message.dispatch",
          commandId,
          threadId: launched.threadId,
          messageId: MessageId.make(`${scenario.name}:message`),
          createdBy: "user",
          creationSource: "web",
          text: scenario.next,
          attachments: [],
          dispatchMode: { type: scenario.mode, targetRunId: targetRun.id },
        });
        if (scenario.mode === "steer_active") {
          yield* dispatch;
          const queued = (yield* threads.getThreadProjection(launched.threadId)).runs[1];
          assert.equal(queued?.status, "queued");
          assert.equal(queued?.userMessageId, MessageId.make(`${scenario.name}:message`));
          continue;
        }
        const failure = yield* dispatch.pipe(Effect.flip);
        assert.include(
          String(failure.cause).toLowerCase(),
          scenario.name.includes("logout") ? "sign" : "context compaction",
        );
        const after = yield* threads.getThreadProjection(launched.threadId);
        assert.deepEqual(after.messages, before.messages);
        assert.deepEqual(after.thread.titleRegeneration, before.thread.titleRegeneration);
        assert.deepEqual(yield* outbox.listByCommandId(commandId), []);
      }
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("arms durable title generation after accepting the first message", () =>
  Effect.gen(function* () {
    const harness = makeHarness({
      generateTitle: (input) =>
        Effect.succeed({
          title: input.previousTitle === undefined ? "Generated title" : "Regenerated title",
        }),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const titleRegeneration = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
      const input = {
        ...launchInput({
          command: "command:launch:title-generation",
          thread: "thread:launch:title-generation",
          message: "Generate my title",
        }),
        title: "Generate my title",
        generateTitle: true,
      };
      const launched = yield* launches.launch(input);
      const generationCommandId = input.commandId;

      const projection = yield* threads.getThreadProjection(launched.threadId);
      assert.equal(projection.thread.title, "Generate my title");
      assert.equal(projection.thread.titleRegeneration?.requestId, generationCommandId);
      assert.deepEqual(
        (yield* outbox.listByCommandId(generationCommandId)).map((effect) => effect.request),
        [
          {
            type: "thread-title.generate",
            kind: { type: "initial", messageId: MessageId.make("Generate my title:id") },
          },
        ],
      );
      yield* titleRegeneration.execute({
        threadId: launched.threadId,
        requestId: generationCommandId,
        kind: { type: "initial", messageId: MessageId.make("Generate my title:id") },
      });
      const generated = yield* threads.getThreadProjection(launched.threadId);
      assert.equal(generated.thread.title, "Generated title");
      assert.deepEqual(
        harness.generateThreadTitle.mock.calls[0]?.[0]?.modelSelection,
        DEFAULT_SERVER_SETTINGS.textGenerationModelSelection,
      );

      const manualRequestId = CommandId.make("command:title-generation:manual");
      yield* threads.dispatch({
        type: "thread.metadata.update",
        commandId: manualRequestId,
        threadId: launched.threadId,
        regenerateTitle: true,
      });
      assert.deepEqual(
        (yield* outbox.listByCommandId(manualRequestId)).map((effect) => effect.request),
        [{ type: "thread-title.generate", kind: { type: "regenerate" } }],
      );
      yield* titleRegeneration.execute({
        threadId: launched.threadId,
        requestId: manualRequestId,
        kind: { type: "regenerate" },
      });
      const regenerated = yield* threads.getThreadProjection(launched.threadId);
      assert.equal(regenerated.thread.title, "Regenerated title");
      assert.equal(
        harness.generateThreadTitle.mock.calls[1]?.[0]?.previousTitle,
        "Generated title",
      );

      yield* threads.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("command:title-generation:user-rename"),
        threadId: launched.threadId,
        title: "Keep my title",
      });
      const renamed = yield* threads.getThreadProjection(launched.threadId);
      yield* TestClock.adjust(Duration.seconds(1));
      yield* threads.dispatch({
        type: "thread.title.regeneration.complete",
        commandId: CommandId.make("command:title-generation:stale-completion"),
        threadId: launched.threadId,
        requestId: generationCommandId,
        title: "Stale generated title",
      });
      const afterStaleCompletion = yield* threads.getThreadProjection(launched.threadId);
      assert.equal(afterStaleCompletion.thread.title, "Keep my title");
      assert.equal(
        DateTime.toEpochMillis(afterStaleCompletion.thread.updatedAt),
        DateTime.toEpochMillis(renamed.thread.updatedAt),
      );
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("a rejected initial message leaves no title change and no new thread", () =>
  Effect.gen(function* () {
    const harness = makeHarness({ adapters: [adapter, claudeAdapter] });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const threadId = ThreadId.make("thread:launch:reused-title-failure");
      yield* threads.dispatch({
        type: "thread.create",
        commandId: CommandId.make("command:launch:reused-title-failure:create"),
        threadId,
        projectId,
        title: "Original title",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });

      const commandId = CommandId.make("command:launch:reused-title-failure");
      const failed = yield* launches
        .launch({
          ...launchInput({
            command: commandId,
            thread: threadId,
            message: "Generate a provisional title",
          }),
          reuseExistingThread: true,
          title: "Generate a provisional title",
          generateTitle: true,
          modelSelection: {
            instanceId: ProviderInstanceId.make("missing-provider"),
            model: "missing-model",
          },
        })
        .pipe(Effect.exit);

      assert.isTrue(Exit.isFailure(failed));
      const projection = yield* threads.getThreadProjection(threadId);
      assert.equal(projection.thread.title, "Original title");
      assert.isUndefined(projection.thread.titleRegeneration);
      assert.isEmpty(projection.messages);
      assert.isEmpty(yield* outbox.listByCommandId(CommandId.make(`${commandId}:initial-message`)));

      // The orchestrator refuses this goal command, after the launch's own checks pass.
      const newThreadId = ThreadId.make("thread:launch:rejected-new-thread");
      const rejected = yield* launches
        .launch({
          ...launchInput({
            command: "command:launch:rejected-new-thread",
            thread: newThreadId,
            message: "/goal pause",
          }),
          modelSelection: claudeModelSelection,
        })
        .pipe(Effect.flip);
      if (rejected._tag !== "ThreadLaunchError") {
        assert.fail(`expected ThreadLaunchError, got ${rejected._tag}`);
      }
      assert.equal(rejected.operation, "create-thread");
      assert.isNull(yield* threads.getThreadShell(newThreadId));
    }).pipe(Effect.provide(harness.layer));
  }),
);

// Stands `projectId` in for a plain folder, not a Git repository, so Git fails
// there with the error a real one raises. It is the Scratch project unless
// `scratch` is false.
function scratchHarness({ scratch = true }: { readonly scratch?: boolean } = {}) {
  const claimed: Array<ThreadId> = [];
  const scratchRoot = project.workspaceRoot;
  const notARepository = (operation: string, cwd: string) =>
    new GitCommandError({
      operation,
      command: "vcs-route",
      cwd,
      detail: "Failed to resolve the VCS driver for this Git command.",
    });
  const harness = makeHarness({
    managedFolders: Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
      namedProjectsRoot: "/projects",
      isScratchProject: (id) => Effect.succeed(scratch && id === projectId),
      folderForThread: (input) =>
        Effect.sync(() => {
          if (!scratch || input.projectId !== projectId) return Option.none();
          claimed.push(input.threadId);
          return Option.some(`/scratch/folder-${claimed.length}`);
        }),
    }),
    git: { repositoryRoot: (cwd) => Effect.succeed(cwd === scratchRoot ? null : cwd) },
    // The other project is a repository Git cannot read, which must not count as none.
    isGitRepository: (cwd) =>
      cwd === scratchRoot
        ? Effect.succeed(false)
        : Effect.fail(
            new VcsProcessExitError({
              operation: "GitVcsDriver.probeWorkTree",
              command: "git rev-parse",
              cwd,
              exitCode: 128,
              detail: "fatal: bad config line 1",
            }),
          ),
    remoteExists: (input) =>
      input.cwd === scratchRoot
        ? Effect.fail(notARepository("GitWorkflowService.remoteExists", input.cwd))
        : Effect.succeed(true),
    createWorktree: (input) =>
      input.cwd === scratchRoot
        ? Effect.fail(notARepository("GitWorkflowService.createWorktree", input.cwd))
        : Effect.succeed({
            worktree: {
              path: "/other-repo-worktrees/feature",
              refName: input.newRefName,
              headSha: "abc",
            },
          } as never),
  });
  const layerScheduledTasks = ScheduledTasks.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        harness.layer,
        NodeCrypto.layer,
        Scheduler.layer,
        Layer.mock(SecretRequests.SecretRequests)({}),
        ManagedPolicy.layerTest(),
      ),
    ),
  );
  return {
    ...harness,
    claimed,
    layer: Layer.mergeAll(harness.layer, layerScheduledTasks),
  };
}

const worktreeStrategy = { type: "worktree", baseRef: "main", startFromOrigin: true } as const;

/** Settles once preparation releases the run, or fails it. */
const preparationSettled = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    yield* threads.streamStoredEventsFrom({ threadId }).pipe(
      Stream.filter(
        (stored) =>
          stored.event.type === "run.updated" &&
          (stored.commandId?.endsWith(":release") === true ||
            stored.event.payload.status === "failed"),
      ),
      Stream.runHead,
    );
    return yield* threads.getThreadProjection(threadId);
  });

it.effect.each([
  { prefix: "my-prefix", collision: null, expected: /^my-prefix\/[0-9a-f]{8}$/ },
  { prefix: "my-prefix", collision: "my-prefix", expected: /^my-prefix-[0-9a-f]{8}$/ },
  { prefix: "team/topic", collision: "team", expected: /^team-topic-[0-9a-f]{8}$/ },
])("keeps prefix '$prefix' with collision '$collision' when naming fails", (scenario) =>
  Effect.gen(function* () {
    const namingAttempted = yield* Deferred.make<void>();
    const harness = makeHarness({
      serverSettings: {
        branchNamePrefix: "global-prefix",
        projectSettingsOverrides: {
          [projectId]: { branchNamingMode: "static", branchNamePrefix: scenario.prefix },
        },
      },
      hasCommit: ({ refName }) => Effect.succeed(refName === `refs/heads/${scenario.collision}`),
      generateBranchName: () =>
        Deferred.succeed(namingAttempted, undefined).pipe(
          Effect.andThen(
            Effect.fail(
              new TextGenerationError({ operation: "generateBranchName", detail: "Unavailable" }),
            ),
          ),
        ),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const launched = yield* launches.launch(
        launchInput({
          command: "prefix-launch",
          thread: "prefix-thread",
          message: "Fix the parser",
          workspace: { type: "worktree", baseRef: "main" },
        }),
      );
      const projection = yield* preparationSettled(launched.threadId);
      assert.match(projection.thread.branch!, scenario.expected);
      yield* Deferred.await(namingAttempted);
      assert.equal(projection.runs[0]?.status, "starting");
      assert.equal(harness.createWorktree.mock.calls[0]?.[0]?.newRefName, projection.thread.branch);
      assert.equal(harness.renameBranch.mock.calls.length, 0);
      assert.isFalse(projection.turnItems.some((item) => item.type === "error"));
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect(
  "starts a worktree with the default temporary name when settings secrets cannot be read",
  () => {
    const harness = makeHarness({
      getLaunchSettings: Effect.fail(
        new ServerSettingsError({ settingsPath: "/settings.json", operation: "read-secret" }),
      ),
    });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const launched = yield* launches.launch(
        launchInput({
          command: "settings-fallback",
          thread: "settings-fallback-thread",
          message: "Fix the parser",
          workspace: { type: "worktree", baseRef: "main" },
        }),
      );
      const projection = yield* preparationSettled(launched.threadId);
      assert.equal(projection.runs[0]?.status, "starting");
      assert.match(projection.thread.branch!, /^t3\/[0-9a-f]{8}$/);
      assert.equal(harness.createWorktree.mock.calls[0]?.[0]?.newRefName, projection.thread.branch);
      assert.equal(harness.runSetup.mock.calls.length, 1);
      assert.equal(harness.renameBranch.mock.calls.length, 0);
      assert.isFalse(projection.turnItems.some((item) => item.type === "error"));
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect("renames a temporary branch with a configured prefix when generation succeeds", () => {
  const harness = makeHarness({
    serverSettings: { branchNamingMode: "static", branchNamePrefix: "my-prefix" },
    generateBranchName: () => Effect.succeed({ branch: "my-prefix/fix-parser" }),
  });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const launched = yield* launches.launch(
      launchInput({
        command: "prefix-rename",
        thread: "prefix-rename-thread",
        message: "Fix the parser",
        workspace: { type: "worktree", baseRef: "main" },
      }),
    );
    yield* threads.streamStoredEventsFrom({ threadId: launched.threadId }).pipe(
      Stream.filter((stored) => stored.commandId === "prefix-rename:branch-rename"),
      Stream.runHead,
    );
    const projection = yield* threads.getThreadProjection(launched.threadId);
    assert.equal(projection.thread.branch, "my-prefix/fix-parser");
    assert.match(
      harness.renameBranch.mock.calls[0]?.[0]?.oldBranch ?? "",
      /^my-prefix\/[0-9a-f]{8}$/,
    );
  }).pipe(Effect.provide(harness.layer));
});

function scheduledTaskInput(id: string, targetProjectId: ProjectId) {
  return {
    id: ScheduledTaskId.make(id),
    title: "Daily summary",
    prompt: "Summarize the day.",
    enabled: false,
    schedule: { type: "interval" as const, everyMs: 60_000 },
    projectId: targetProjectId,
    threadId: null,
    workspaceStrategy: worktreeStrategy,
    modelSelection,
    runtimeMode: "full-access" as const,
    interactionMode: "default" as const,
  };
}

it.effect("records the checkout's branch on a root launch that names none", () => {
  const harness = makeHarness({
    git: { currentBranch: () => Effect.succeed("fix/checkout-total") },
  });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const launched = yield* launches.launch(
      launchInput({ command: "command:launch:root-branch", thread: "thread:launch:root-branch" }),
    );
    const threads = yield* ThreadManagement.ThreadManagementService;
    const { thread } = yield* threads.getThreadProjection(launched.threadId);
    assert.equal(thread.branch, "fix/checkout-total");
  }).pipe(Effect.provide(harness.layer));
});

it.effect("launches a worktree request for Scratch at the root, in its own folder", () => {
  const harness = scratchHarness();
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    yield* launches.checkWorktreeBase({ projectId, workspaceStrategy: worktreeStrategy });
    const launched = yield* launches.launch(
      launchInput({
        command: "command:launch:scratch-worktree",
        thread: "thread:launch:scratch-worktree",
        message: "Tidy my notes",
        workspace: worktreeStrategy,
      }),
    );
    const scratch = yield* preparationSettled(launched.threadId);
    assert.equal(scratch.thread.worktreePath, "/scratch/folder-1");
    // Released past preparation; provider execution is disabled here.
    assert.equal(scratch.runs[0]?.status, "starting");
    assert.deepEqual(scratch.runs[0]?.workspacePreparation, {
      type: "existing_worktree",
      worktreePath: "/scratch/folder-1",
    });
    assert.equal(harness.runSetup.mock.calls[0]?.[0]?.worktreePath, "/scratch/folder-1");
    assert.equal(harness.createWorktree.mock.calls.length, 0);

    // A Git project still gets the worktree it asked for.
    const other = yield* launches.launch({
      ...launchInput({
        command: "command:launch:git-worktree",
        thread: "thread:launch:git-worktree",
        message: "Build the feature",
        workspace: worktreeStrategy,
      }),
      projectId: otherProjectId,
    });
    const git = yield* preparationSettled(other.threadId);
    assert.equal(git.runs[0]?.status, "starting");
    assert.equal(git.runs[0]?.workspacePreparation?.type, "worktree");
    assert.equal(git.thread.worktreePath, "/other-repo-worktrees/feature");
    assert.equal(harness.createWorktree.mock.calls[0]?.[0]?.cwd, "/other-repo");
    assert.deepEqual(harness.claimed, [launched.threadId]);
  }).pipe(Effect.provide(harness.layer));
});

it.effect.each([true, false])(
  "stores a non-Git scheduled task at the root and keeps worktrees elsewhere (Scratch: %s)",
  (scratch) => {
    const harness = scratchHarness({ scratch });
    return Effect.gen(function* () {
      const tasks = yield* ScheduledTasks.ScheduledTaskService;
      const plain = yield* tasks.upsert(
        scheduledTaskInput("scheduled-task:plain-upsert", projectId),
      );
      assert.deepEqual(plain.task.workspaceStrategy, { type: "root" });
      const git = yield* tasks.upsert(
        scheduledTaskInput("scheduled-task:git-upsert", otherProjectId),
      );
      assert.deepEqual(git.task.workspaceStrategy, worktreeStrategy);
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect("runs a Scratch scheduled task saved with a worktree in its own folder", () => {
  const harness = scratchHarness();
  return Effect.gen(function* () {
    const tasks = yield* ScheduledTasks.ScheduledTaskService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const sql = yield* SqlClient.SqlClient;
    const { task } = yield* tasks.upsert(
      scheduledTaskInput("scheduled-task:scratch-stored", projectId),
    );
    // Tasks saved before Scratch was coerced still hold a worktree strategy.
    yield* sql`
      UPDATE scheduled_tasks
      SET workspace_strategy_json = ${JSON.stringify(worktreeStrategy)}
      WHERE task_id = ${task.id}
    `;
    const ran = yield* tasks.runNow({ id: task.id });
    assert.equal(ran.task.lastRunStatus, "succeeded");
    const [thread] = yield* threads.listProjectThreads({ projectId, includeSubagents: false });
    assert.isDefined(thread);
    const shell = yield* threads.getThreadShell(thread!.id);
    assert.equal(shell?.scheduledTaskOrigin, task.id);
    assert.isNull(shell?.groupedUnderThreadId);
    const projection = yield* preparationSettled(thread!.id);
    assert.equal(projection.thread.scheduledTaskOrigin, task.id);
    assert.equal(projection.runs[0]?.status, "starting");
    assert.equal(projection.thread.worktreePath, "/scratch/folder-1");
    assert.deepEqual(projection.runs[0]?.workspacePreparation, {
      type: "existing_worktree",
      worktreePath: "/scratch/folder-1",
    });
    assert.equal(harness.runSetup.mock.calls[0]?.[0]?.worktreePath, "/scratch/folder-1");
    assert.equal(harness.createWorktree.mock.calls.length, 0);
  }).pipe(Effect.provide(harness.layer));
});

it.effect.each([
  {
    name: "an existing worktree",
    workspace: { type: "existing_worktree", worktreePath: "/wt/task" },
    expected: "task-branch",
  },
  {
    name: "a worktree whose branch lookup fails",
    workspace: { type: "existing_worktree", worktreePath: "/wt/broken" },
    expected: null,
  },
] as const)("a launch in $name that names no branch records branch $expected", (testCase) => {
  const harness = makeHarness({
    git: {
      currentBranch: (cwd) =>
        testCase.expected === null
          ? Effect.fail(
              new GitCommandError({
                operation: "GitWorkflowService.currentBranch",
                command: "git symbolic-ref",
                cwd,
                detail: "Failed to read the checked-out branch.",
              }),
            )
          : Effect.succeed(cwd === "/wt/task" ? "task-branch" : null),
    },
  });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const launched = yield* launches.launch(
      launchInput({
        command: "command:launch:checkout-branch",
        thread: "thread:launch:checkout-branch",
        message: "Adopt the task",
        workspace: testCase.workspace,
      }),
    );
    const projection = yield* preparationSettled(launched.threadId);
    assert.equal(projection.runs[0]?.status, "starting");
    assert.equal(projection.thread.branch, testCase.expected);
  }).pipe(Effect.provide(harness.layer));
});

it.effect.each(["stable", "upstream/release"])(
  "launches from %s with the fetched commit and remote PR base",
  (baseRef) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const git = yield* GitVcsDriver.GitVcsDriver;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "launch-remote-base-" });
      const cwd = `${directory}/repo`;
      const remote = `${directory}/remote.git`;
      const worktreePath = `${directory}/worktree`;
      yield* fs.makeDirectory(cwd);
      const command = (at: string, args: string[]) =>
        git.execute({ operation: "launch-test", cwd: at, args });
      yield* command(cwd, ["init", "-b", "stable"]);
      yield* command(cwd, ["config", "user.name", "Test"]);
      yield* command(cwd, ["config", "user.email", "test@example.test"]);
      yield* command(cwd, ["commit", "--allow-empty", "-m", "initial"]);
      const localHead = (yield* command(cwd, ["rev-parse", "HEAD"])).stdout.trim();
      yield* command(cwd, ["init", "--bare", remote]);
      yield* command(cwd, ["remote", "add", "upstream", remote]);
      yield* command(cwd, ["push", "-u", "upstream", "stable:release"]);
      yield* command(cwd, ["commit", "--allow-empty", "-m", "remote advance"]);
      yield* command(cwd, ["push", "upstream", "stable:release"]);
      const remoteHead = (yield* command(cwd, ["rev-parse", "HEAD"])).stdout.trim();
      yield* command(cwd, ["reset", "--hard", localHead]);
      yield* command(cwd, ["update-ref", "-d", "refs/remotes/upstream/release"]);

      const setupStarted = yield* Deferred.make<void>();
      const harness = makeHarness({
        hasCommit: ({ refName }) =>
          command(cwd, ["rev-parse", "--verify", `${refName}^{commit}`]).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          ),
        git: {
          resolveWorktreeBaseRemote: (input) => git.resolveWorktreeBaseRemote({ ...input, cwd }),
          hasRefNamed: () => Effect.succeed(false),
          listLocalBranchNames: () => git.listLocalBranchNames(cwd),
        },
        fetchWorktreeBaseCommit: (input) => git.fetchWorktreeBaseCommit({ ...input, cwd }),
        createWorktree: (input, options) =>
          git.createWorktree({ ...input, cwd, path: worktreePath }, options),
        runSetup: () =>
          Deferred.succeed(setupStarted, undefined).pipe(
            Effect.as({ status: "no-script" as const }),
          ),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const workspace = {
          type: "worktree" as const,
          baseRef,
          branch: "feature",
          startFromOrigin: true,
        };
        yield* launches.checkWorktreeBase({ projectId, workspaceStrategy: workspace });
        const launched = yield* launches.launch(
          launchInput({
            command: "command:launch:remote-base",
            thread: "thread:launch:remote-base",
            workspace,
          }),
        );
        yield* Deferred.await(setupStarted);
        const projection = yield* threads.getThreadProjection(launched.threadId);
        assert.equal(projection.thread.worktreePath, worktreePath);
        assert.equal(
          (yield* command(worktreePath, ["rev-parse", "HEAD"])).stdout.trim(),
          remoteHead,
        );
        const preview = yield* git.getReviewDiffPreview({ cwd: worktreePath });
        const comparisonBase = preview.sources.find(
          (source) => source.kind === "branch-range",
        )!.baseRef;
        assert.equal(
          (yield* command(worktreePath, ["rev-parse", `${comparisonBase}^{commit}`])).stdout.trim(),
          remoteHead,
        );
      }).pipe(Effect.provide(harness.layer));
    }).pipe(
      Effect.provide(
        GitVcsDriver.layer.pipe(
          Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "launch-remote-git-" })),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
);

const withRealGitRepo = <A, E, R>(
  run: (repo: {
    readonly directory: string;
    readonly cwd: string;
    readonly worktreePath: string;
    readonly command: (
      at: string,
      args: string[],
    ) => ReturnType<GitVcsDriver.GitVcsDriver["Service"]["execute"]>;
    readonly harness: (options?: HarnessOptions) => ReturnType<typeof makeHarness>;
  }) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "launch-base-fallback-" });
    const cwd = `${directory}/repo`;
    const worktreePath = `${directory}/worktree`;
    yield* fs.makeDirectory(cwd);
    const command = (at: string, args: string[]) =>
      git.execute({ operation: "launch-test", cwd: at, args });
    yield* command(cwd, ["init", "-b", "beta"]);
    yield* command(cwd, ["config", "user.name", "Test"]);
    yield* command(cwd, ["config", "user.email", "test@example.test"]);
    const harness = (options: HarnessOptions = {}) =>
      makeHarness({
        hasCommit: ({ refName }) =>
          command(cwd, ["rev-parse", "--verify", `${refName}^{commit}`]).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          ),
        fetchWorktreeBaseCommit: (input) => git.fetchWorktreeBaseCommit({ ...input, cwd }),
        createWorktree: (input, progress) =>
          git.createWorktree({ ...input, cwd, path: worktreePath }, progress),
        ...options,
        git: {
          resolveWorktreeBaseRemote: (input) => git.resolveWorktreeBaseRemote({ ...input, cwd }),
          resolvePrimaryRemoteName: () => git.resolvePrimaryRemoteName(cwd),
          resolveDefaultBranchName: (_cwd, remoteName) =>
            git.resolveDefaultBranchName(cwd, remoteName),
          currentBranch: () =>
            command(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]).pipe(
              Effect.map((result) => result.stdout.trim() || null),
              Effect.orElseSucceed(() => null),
            ),
          hasRefNamed: () => Effect.succeed(false),
          ...options.git,
        },
      });
    return yield* run({ directory, cwd, worktreePath, command, harness });
  }).pipe(
    Effect.provide(
      GitVcsDriver.layer.pipe(
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "launch-base-git-" })),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  );

const launchFromBase = (harness: ReturnType<typeof makeHarness>, baseRef: string) =>
  Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const launched = yield* launches.launch(
      launchInput({
        command: "command:launch:base-fallback",
        thread: "thread:launch:base-fallback",
        message: "Build the feature",
        workspace: { type: "worktree", baseRef, branch: "feature", startFromOrigin: true },
      }),
    );
    const projection = yield* preparationSettled(launched.threadId);
    assert.equal(projection.runs[0]?.status, "starting");
  }).pipe(Effect.provide(harness.layer));

it.effect("re-bases a stored base that no longer exists on the remote default branch", () =>
  withRealGitRepo(({ directory, cwd, worktreePath, command, harness }) =>
    Effect.gen(function* () {
      const remote = `${directory}/remote.git`;
      yield* command(cwd, ["commit", "--allow-empty", "-m", "initial"]);
      yield* command(cwd, ["init", "--bare", remote]);
      yield* command(cwd, ["remote", "add", "origin", remote]);
      yield* command(cwd, ["push", "-u", "origin", "beta"]);
      yield* command(cwd, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/beta"]);
      const remoteHead = (yield* command(cwd, ["rev-parse", "beta"])).stdout.trim();
      yield* command(cwd, ["checkout", "--detach"]);
      yield* command(cwd, ["commit", "--allow-empty", "-m", "local only"]);

      // Tasks saved before the base followed the default branch still record "main".
      yield* launchFromBase(harness(), "main");
      assert.equal((yield* command(worktreePath, ["rev-parse", "HEAD"])).stdout.trim(), remoteHead);
    }),
  ),
);

it.effect("keeps a `:/` commit-search base instead of re-basing", () =>
  withRealGitRepo(({ cwd, worktreePath, command, harness }) =>
    Effect.gen(function* () {
      yield* command(cwd, ["commit", "--allow-empty", "-m", "searched base"]);
      const searchedHead = (yield* command(cwd, ["rev-parse", "HEAD"])).stdout.trim();
      yield* command(cwd, ["commit", "--allow-empty", "-m", "later work"]);

      yield* launchFromBase(harness(), ":/searched");
      assert.equal(
        (yield* command(worktreePath, ["rev-parse", "HEAD"])).stdout.trim(),
        searchedHead,
      );
    }),
  ),
);

it.effect("discards an exact-base flag supplied in an in-process launch", () => {
  const harness = makeHarness({
    hasCommit: () => Effect.succeed(true),
    git: { fetchExactWorktreeBase: () => Effect.die("Public launch requested an exact fetch") },
  });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const workspace = { type: "worktree", baseRef: "local-topic" } as const;
    const legacyWorkspace = { ...workspace, requireExactBase: true };
    const launched = yield* launches.launch(
      launchInput({
        command: "public-launch-extra-field",
        thread: "public-launch-extra-field",
        message: "Continue local work",
        workspace: legacyWorkspace,
      }),
    );
    assert.deepEqual(launched.projection.runs[0]?.workspacePreparation, workspace);
    const prepared = yield* preparationSettled(launched.threadId);
    assert.equal(prepared.runs[0]?.status, "starting");
  }).pipe(Effect.provide(harness.layer));
});

it.effect("skips a stale tracking ref when the remote reports the base branch is gone", () =>
  withRealGitRepo(({ cwd, worktreePath, command, harness }) =>
    Effect.gen(function* () {
      yield* command(cwd, ["commit", "--allow-empty", "-m", "stale point"]);
      const staleHead = (yield* command(cwd, ["rev-parse", "HEAD"])).stdout.trim();
      yield* command(cwd, ["commit", "--allow-empty", "-m", "current work"]);
      const betaHead = (yield* command(cwd, ["rev-parse", "HEAD"])).stdout.trim();
      // The deleted remote branch leaves its tracking ref (and origin/HEAD) behind.
      yield* command(cwd, ["update-ref", "refs/remotes/origin/gone", staleHead]);
      yield* command(cwd, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/gone"]);

      yield* launchFromBase(
        harness({
          // A completed fetch that found no branch, as when the branch was deleted.
          fetchWorktreeBaseCommit: () => Effect.succeed(null),
          git: { resolvePrimaryRemoteName: () => Effect.succeed("origin") },
        }),
        "main",
      );
      assert.equal((yield* command(worktreePath, ["rev-parse", "HEAD"])).stdout.trim(), betaHead);
    }),
  ),
);

it.effect("fetches the origin base from the remote it already resolved", () => {
  let fetchInput: Deferred.Deferred<unknown> | null = null;
  const harness = makeHarness({
    fetchWorktreeBaseCommit: (input) => Deferred.succeed(fetchInput!, input).pipe(Effect.as(null)),
  });
  return Effect.gen(function* () {
    fetchInput = yield* Deferred.make<unknown>();
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    yield* launches.launch(
      launchInput({
        command: "command:launch:resolved-remote",
        thread: "thread:launch:resolved-remote",
        workspace: { type: "worktree", baseRef: "main", startFromOrigin: true },
      }),
    );
    assert.deepEqual(yield* Deferred.await(fetchInput), {
      cwd: project.workspaceRoot,
      refName: "main",
      remote: { remoteName: "origin", branchName: "main" },
    });
  }).pipe(Effect.provide(harness.layer));
});

it.effect("shows the fetch diagnosis when preparing a worktree from origin fails", () => {
  const detail =
    "Git could not authenticate with the remote. Check Git credentials or SSH access on the server, then retry.";
  const harness = makeHarness({
    fetchWorktreeBaseCommit: () =>
      Effect.fail(
        new GitCommandError({
          operation: "GitVcsDriver.fetchRemote",
          command: "git",
          cwd: project.workspaceRoot,
          detail,
          exitCode: 128,
        }),
      ),
  });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const launched = yield* launches.launch(
      launchInput({
        command: "command:launch:fetch-failure",
        thread: "thread:launch:fetch-failure",
        message: "Start from origin",
        workspace: { type: "worktree", baseRef: "main", startFromOrigin: true },
      }),
    );
    yield* threads.streamStoredEventsFrom({ threadId: launched.threadId }).pipe(
      Stream.filter(
        (stored) => stored.event.type === "run.updated" && stored.event.payload.status === "failed",
      ),
      Stream.runHead,
    );
    const projection = yield* threads.getThreadProjection(launched.threadId);
    assert.equal(projection.messages[0]?.text, "Start from origin");
    assert.equal(projection.runs[0]?.status, "failed");
    assert.equal(projection.thread.worktreePath, null);
    assert.equal(
      projection.turnItems.find((item) => item.type === "command_execution")?.status,
      "failed",
    );
    assert.include(
      projection.turnItems.find((item) => item.type === "error")?.failure.message ?? "",
      detail,
    );
    assert.equal(harness.createWorktree.mock.calls.length, 0);
    assert.equal(harness.runSetup.mock.calls.length, 0);
  }).pipe(Effect.provide(harness.layer));
});

it.effect("names the missing base branch when a worktree cannot be created from it", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "launch-missing-base-" });
    const cwd = `${directory}/repo`;
    const remote = `${directory}/remote.git`;
    yield* fs.makeDirectory(cwd);
    const command = (at: string, args: string[]) =>
      git.execute({ operation: "launch-test", cwd: at, args });
    yield* command(cwd, ["init", "-b", "dev"]);
    yield* command(cwd, ["config", "user.name", "Test"]);
    yield* command(cwd, ["config", "user.email", "test@example.test"]);
    yield* command(cwd, ["commit", "--allow-empty", "-m", "initial"]);
    yield* command(cwd, ["init", "--bare", remote]);
    yield* command(cwd, ["remote", "add", "origin", remote]);
    yield* command(cwd, ["push", "-u", "origin", "dev"]);

    const harness = makeHarness({
      git: {
        resolveWorktreeBaseRemote: (input) => git.resolveWorktreeBaseRemote({ ...input, cwd }),
      },
      fetchWorktreeBaseCommit: (input) => git.fetchWorktreeBaseCommit({ ...input, cwd }),
      createWorktree: (input, options) =>
        git.createWorktree({ ...input, cwd, path: `${directory}/worktree` }, options),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const launched = yield* launches.launch(
        launchInput({
          command: "command:launch:missing-base",
          thread: "thread:launch:missing-base",
          message: "Start from master",
          workspace: { type: "worktree", baseRef: "master", startFromOrigin: true },
        }),
      );
      yield* threads.streamStoredEventsFrom({ threadId: launched.threadId }).pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === "run.updated" && stored.event.payload.status === "failed",
        ),
        Stream.runHead,
      );
      const projection = yield* threads.getThreadProjection(launched.threadId);
      assert.equal(projection.runs[0]?.status, "failed");
      assert.include(
        projection.turnItems.find((item) => item.type === "error")?.failure.message ?? "",
        `Base ref "master" does not resolve to a commit in project "Project" (/repo).`,
      );
    }).pipe(Effect.provide(harness.layer));
  }).pipe(
    Effect.provide(
      GitVcsDriver.layer.pipe(
        Layer.provide(
          ServerConfig.layerTest(process.cwd(), { prefix: "launch-missing-base-git-" }),
        ),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);

const fetchTimeout = () =>
  new GitCommandError({
    operation: "GitVcsDriver.fetchRemote",
    command: "git",
    cwd: project.workspaceRoot,
    reason: "timed_out",
    detail: "Git command timed out.",
  });

/** Fails the first `timeouts` worktree fetches with a timeout, then succeeds. */
function timeoutHarness(timeouts: number) {
  const fetchAttempts = { count: 0 };
  const harness = makeHarness({
    fetchWorktreeBaseCommit: () =>
      fetchAttempts.count++ < timeouts
        ? Effect.fail(fetchTimeout())
        : Effect.succeed({ commitSha: "remote-main-sha", remoteRefName: "origin/main" }),
  });
  return { harness, fetchAttempts };
}

/** Settles when preparation after `afterSequence` releases the run or fails it. */
const preparationSettledAfter = (threadId: ThreadId, afterSequence: number) =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    yield* threads.streamStoredEventsFrom({ threadId, afterSequence }).pipe(
      Stream.filter(
        (stored) =>
          stored.event.type === "run.updated" &&
          (stored.commandId?.endsWith(":release") === true ||
            stored.event.payload.status === "failed"),
      ),
      Stream.runHead,
    );
    return yield* threads.getThreadProjection(threadId);
  });

const preparationFailure = (projection: OrchestrationV2ThreadProjection) => {
  const item = projection.turnItems.find(
    (candidate) => candidate.type === "error" && candidate.status === "failed",
  );
  return item?.type === "error" ? item : undefined;
};

/** Launches a worktree thread whose fetch times out twice and returns the scheduled retry. */
const launchTimedOutPreparation = (name: string) =>
  Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const commandId = `command:launch:${name}`;
    const launched = yield* launches.launch(
      launchInput({
        command: commandId,
        thread: `thread:launch:${name}`,
        message: "Start from origin",
        workspace: worktreeStrategy,
      }),
    );
    const failed = yield* preparationSettled(launched.threadId);
    const [effect] = yield* outbox.listByCommandId(CommandId.make(`${commandId}:fail`));
    return { launched, failed, effect, runId: launched.projection.runs[0]!.id };
  });

it.effect("retries a timed-out worktree fetch once before showing a failure", () => {
  const { harness, fetchAttempts } = timeoutHarness(1);
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const launched = yield* launches.launch(
      launchInput({
        command: "command:launch:fetch-timeout-once",
        thread: "thread:launch:fetch-timeout-once",
        message: "Start from origin",
        workspace: worktreeStrategy,
      }),
    );
    const projection = yield* preparationSettled(launched.threadId);
    assert.equal(fetchAttempts.count, 2);
    assert.equal(projection.runs[0]?.status, "starting");
    assert.isUndefined(preparationFailure(projection));
  }).pipe(Effect.provide(harness.layer));
});

it.effect("preserves a legacy empty claim's exact base through manual and automatic retry", () => {
  const workspaceStrategy = {
    type: "worktree",
    baseRef: "a".repeat(40),
    requireExactBase: true,
  } as const;
  const exactFetch = vi.fn<GitWorkflow.GitWorkflowService["Service"]["fetchExactWorktreeBase"]>(
    ({ commit }) =>
      commit === workspaceStrategy.baseRef ? Effect.void : Effect.die("Wrong pinned commit"),
  );
  exactFetch.mockImplementationOnce(() => Effect.fail(fetchTimeout()));
  const harness = makeHarness({
    hasCommit: ({ refName }) => Effect.succeed(refName === "main" || refName === "origin/main"),
    git: { fetchExactWorktreeBase: exactFetch },
  });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const request = launchInput({ command: "legacy-empty-launch", thread: "legacy-empty" });
    const { threadId } = yield* launches.launch(request);
    const claimCommandId = CommandId.make(`${request.commandId}:claim`);
    const failureCommandId = CommandId.make(`${request.commandId}:interrupted`);
    yield* threads.dispatch({
      type: "workspace-preparation.claim",
      commandId: claimCommandId,
      requestId: request.commandId,
      threadId,
      runId: null,
      workspaceStrategy,
    });
    yield* threads.dispatch({
      type: "thread.preparation.fail",
      commandId: failureCommandId,
      requestId: request.commandId,
      threadId,
      claimCommandId,
      workspaceStrategy,
      resetAt: null,
      failure: makeProviderFailure({
        cause: "Restarted",
        message: "Workspace preparation was interrupted.",
        class: "validation_error",
        retryable: false,
      }),
    });
    const afterSequence = yield* threads.getThreadEventSequence(threadId);
    yield* launches.retryPreparation({
      commandId: CommandId.make("retry-legacy-empty"),
      threadId,
      runId: null,
      failureCommandId,
    });
    yield* threads.streamStoredEventsFrom({ threadId, afterSequence }).pipe(
      Stream.filter(
        ({ event }) =>
          event.type === "thread.metadata-updated" &&
          event.payload.emptyWorkspacePreparation?.state === "pending",
      ),
      Stream.runHead,
    );
    const pending = (yield* threads.getThreadProjection(threadId)).thread
      .emptyWorkspacePreparation!;
    assert.deepEqual(pending.workspaceStrategy, workspaceStrategy);
    yield* TestClock.adjust(Duration.minutes(5));
    yield* launches.retryPreparationAutomatically({
      threadId,
      runId: null,
      failureCommandId: pending.failureCommandId,
      resetAt: pending.resetAt!,
    });
    const final = yield* threads.getThreadProjection(threadId);
    assert.equal(exactFetch.mock.calls.length, 2);
    assert.equal(final.thread.emptyWorkspacePreparation?.state, "failed");
    assert.include(final.thread.emptyWorkspacePreparation?.failure.message, "exact worktree base");
    assert.lengthOf(harness.createWorktree.mock.calls, 0);
  }).pipe(Effect.provide(harness.layer));
});

it.effect.each([
  "immediate",
  "success",
  "exhausted",
  "acknowledge",
  "stop",
  "settle",
  "rebind",
  "branch",
  "recovery",
  "message",
  "remote-success",
  "remote-exhausted",
] as const)("bounds fetch retries for an empty launch (%s)", (outcome) => {
  const succeeds = outcome === "success" || outcome === "remote-success";
  const exhausts = outcome === "exhausted" || outcome === "remote-exhausted";
  const { harness, fetchAttempts } = timeoutHarness(
    outcome === "immediate" ? 1 : exhausts ? Number.POSITIVE_INFINITY : 2,
  );
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const started = yield* Deferred.make<Fiber.Fiber<unknown, unknown>>();
    const begin = tracker.begin;
    const spy = vi
      .spyOn(tracker, "begin")
      .mockImplementation((input) =>
        begin(input).pipe(
          Effect.andThen(
            input.fiber === null
              ? Effect.die("Missing preparation fiber")
              : Deferred.succeed(started, input.fiber),
          ),
          Effect.asVoid,
        ),
      );
    yield* Effect.gen(function* () {
      const commandId = CommandId.make(`command:empty-fetch:${outcome}`);
      const launched = yield* launches.launch({
        ...launchInput({
          command: commandId,
          thread: `thread:empty-fetch:${outcome}`,
          workspace: worktreeStrategy,
        }),
        ...(outcome.startsWith("remote-")
          ? {
              createdBy: "agent" as const,
              creationSource: "mcp" as const,
              linkOrigin: {
                sessionId: "peer-session",
                label: "Peer",
                access: "full-access" as const,
              },
              remoteDelegation: {
                parentEnvironmentId: EnvironmentId.make("source-environment"),
                parentThreadId: ThreadId.make("foreign-parent"),
                sourceTaskId: NodeId.make("foreign-task"),
                delegationId: `owned-${outcome}`,
                linkSessionId: "peer-session",
                stage: "prepared" as const,
              },
            }
          : {}),
      });
      yield* Fiber.await(yield* Deferred.await(started));
      const effects = yield* outbox.listByCommandId(CommandId.make(`${commandId}:fail`));
      assert.equal(fetchAttempts.count, 2);
      const failed = yield* threads.getThreadProjection(launched.threadId);
      assert.isEmpty(failed.runs);
      assert.isEmpty(failed.messages);
      if (outcome === "immediate") {
        assert.isEmpty(effects);
        assert.isNotNull(failed.thread.worktreePath);
        return;
      }
      assert.lengthOf(effects, 1);
      assert.equal(effects[0]?.request.type, "prepared-run.auto-retry");
      const preparation = failed.thread.emptyWorkspacePreparation!;
      assert.equal(preparation.state, "pending");
      assert.equal(
        (yield* threads.getThreadShell(launched.threadId))?.lastErrorCode,
        "workspace_preparation_failed",
      );
      const retry = {
        threadId: launched.threadId,
        runId: null,
        resetAt: preparation.resetAt!,
        failureCommandId: preparation.failureCommandId,
      };
      if (outcome === "acknowledge") {
        yield* threads.dispatch({
          type: "prepared-run.acknowledge",
          commandId: CommandId.make(`${commandId}:stale`),
          threadId: launched.threadId,
          runId: null,
          failureCommandId: CommandId.make("stale-failure"),
        });
        assert.equal(
          (yield* threads.getThreadProjection(launched.threadId)).thread.emptyWorkspacePreparation
            ?.state,
          "pending",
        );
        yield* threads.dispatch({
          type: "prepared-run.acknowledge",
          commandId: CommandId.make(`${commandId}:ack`),
          threadId: launched.threadId,
          runId: null,
          failureCommandId: preparation.failureCommandId,
        });
      } else if (outcome === "message") {
        yield* threads.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`${commandId}:message`),
          threadId: launched.threadId,
          messageId: MessageId.make(`${commandId}:message`),
          text: "Continue here",
          attachments: [],
          createdBy: "agent",
          creationSource: "mcp",
          dispatchMode: { type: "start_immediately" },
        });
      } else if (outcome === "stop" || outcome === "settle") {
        yield* threads.dispatch({
          type: outcome === "stop" ? "thread.stop" : "thread.settle",
          commandId: CommandId.make(`${commandId}:response`),
          threadId: launched.threadId,
        });
        if (outcome === "settle")
          yield* threads.dispatch({
            type: "thread.unsettle",
            reason: "user",
            commandId: CommandId.make(`${commandId}:reopen`),
            threadId: launched.threadId,
          });
      } else if (outcome === "branch") {
        for (const branch of ["changed", null])
          yield* threads.dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make(`${commandId}:${branch}`),
            threadId: launched.threadId,
            branch,
          });
      } else if (outcome === "rebind") {
        yield* threads.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(`${commandId}:bind`),
          threadId: launched.threadId,
          worktreePath: "/worktrees/changed",
          branch: "changed",
        });
        yield* threads.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(`${commandId}:unbind`),
          threadId: launched.threadId,
          worktreePath: null,
          branch: null,
        });
      }
      yield* TestClock.adjust(Duration.minutes(5));
      if (outcome === "recovery")
        yield* threads.dispatch({
          type: "thread.preparation.retry",
          automaticRetry: true,
          commandId: CommandId.make(
            `command:prepared-run.auto-retry:${preparation.failureCommandId}`,
          ),
          threadId: launched.threadId,
          failureCommandId: preparation.failureCommandId,
        });
      yield* launches.retryPreparationAutomatically(retry);
      yield* launches.retryPreparationAutomatically(retry);
      const final = yield* threads.getThreadProjection(launched.threadId);
      if (outcome !== "message") {
        assert.isEmpty(final.runs);
        assert.isEmpty(final.messages);
      }
      assert.equal(fetchAttempts.count, succeeds || exhausts ? 3 : 2);
      if (succeeds) {
        assert.isNotNull(final.thread.worktreePath);
        assert.isUndefined(final.thread.emptyWorkspacePreparation);
      } else if (exhausts || outcome === "recovery") {
        assert.equal(final.thread.emptyWorkspacePreparation?.state, "failed");
        assert.isFalse(final.thread.emptyWorkspacePreparation?.failure.retryable);
      } else if (outcome === "message") assert.isUndefined(final.thread.emptyWorkspacePreparation);
      else assert.equal(final.thread.emptyWorkspacePreparation?.state, "acknowledged");
      if (exhausts || outcome === "acknowledge") {
        yield* threads.dispatch(
          outcome === "remote-exhausted"
            ? {
                type: "remote_delegation.activate",
                commandId: CommandId.make(`${commandId}:supersede`),
                threadId: launched.threadId,
                delegation: final.thread.remoteDelegations![0]!,
                linkSessionId: "peer-session",
                messageId: MessageId.make(`${commandId}:supersede`),
                text: "Continue here",
              }
            : {
                type: "message.dispatch",
                commandId: CommandId.make(`${commandId}:supersede`),
                threadId: launched.threadId,
                messageId: MessageId.make(`${commandId}:supersede`),
                text: "Continue here",
                attachments: [],
                createdBy: "user",
                creationSource: "web",
                dispatchMode: { type: "start_immediately" },
              },
        );
        const active = yield* threads.getThreadProjection(launched.threadId);
        assert.isUndefined(active.thread.emptyWorkspacePreparation);
        assert.isDefined(preparationFailure(active));
        assert.isNull((yield* threads.getThreadShell(launched.threadId))?.lastError);
        yield* launches.retryPreparationAutomatically(retry);
        assert.equal(fetchAttempts.count, exhausts ? 3 : 2);
      }
    }).pipe(Effect.ensuring(Effect.sync(() => spy.mockRestore())));
  }).pipe(Effect.provide(harness.layer));
});

it.effect.each(["pending", "acknowledged"] as const)(
  "accepts the first message in a new worktree after an empty failure is %s",
  (state) => {
    const { harness, fetchAttempts } = timeoutHarness(Number.POSITIVE_INFINITY);
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const input = launchInput({
        command: `empty:combined:${state}`,
        thread: `thread:empty:combined:${state}`,
        workspace: worktreeStrategy,
      });
      const launched = yield* launches.launch(input);
      yield* threads.streamStoredEventsFrom({ threadId: launched.threadId }).pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === "turn-item.updated" && stored.event.payload.type === "error",
        ),
        Stream.runHead,
      );
      const failed = (yield* threads.getThreadProjection(launched.threadId)).thread
        .emptyWorkspacePreparation!;
      if (state === "acknowledged")
        yield* threads.dispatch({
          type: "prepared-run.acknowledge",
          commandId: CommandId.make(`${input.commandId}:ack`),
          threadId: launched.threadId,
          runId: null,
          failureCommandId: failed.failureCommandId,
        });
      yield* launches.launch({
        ...launchInput({
          command: `${input.commandId}:message`,
          thread: launched.threadId,
          message: "Continue in a worktree",
          workspace: worktreeStrategy,
        }),
        reuseExistingThread: true,
      });
      const next = yield* preparationSettled(launched.threadId);
      assert.equal(next.messages.length, 1);
      assert.equal(next.runs.length, 1);
      assert.isUndefined(next.thread.emptyWorkspacePreparation);
      assert.equal(fetchAttempts.count, 4);
      yield* TestClock.adjust(Duration.minutes(5));
      yield* launches.retryPreparationAutomatically({
        threadId: launched.threadId,
        runId: null,
        resetAt: failed.resetAt!,
        failureCommandId: failed.failureCommandId,
      });
      assert.equal(fetchAttempts.count, 4);
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect.each(["pending", "acknowledged", "exhausted", "recovery"] as const)(
  "starts a fresh manual empty preparation budget from %s",
  (state) => {
    const { harness, fetchAttempts } = timeoutHarness(Number.POSITIVE_INFINITY);
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const commandId = CommandId.make(`empty:manual:${state}`);
      const launched = yield* launches.launch(
        launchInput({
          command: commandId,
          thread: `thread:${commandId}`,
          workspace: worktreeStrategy,
        }),
      );
      yield* threads.streamStoredEventsFrom({ threadId: launched.threadId }).pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === "turn-item.updated" && stored.event.payload.type === "error",
        ),
        Stream.runHead,
      );
      const initial = (yield* threads.getThreadProjection(launched.threadId)).thread
        .emptyWorkspacePreparation!;
      const oldRetry = {
        threadId: launched.threadId,
        runId: null,
        resetAt: initial.resetAt!,
        failureCommandId: initial.failureCommandId,
      };
      if (state === "acknowledged")
        yield* threads.dispatch({
          type: "prepared-run.acknowledge",
          commandId: CommandId.make(`${commandId}:ack`),
          threadId: launched.threadId,
          runId: null,
          failureCommandId: initial.failureCommandId,
        });
      if (state === "exhausted" || state === "recovery") {
        yield* TestClock.adjust(Duration.minutes(5));
        if (state === "recovery")
          yield* threads.dispatch({
            type: "thread.preparation.retry",
            automaticRetry: true,
            commandId: CommandId.make(
              `command:prepared-run.auto-retry:${initial.failureCommandId}`,
            ),
            threadId: launched.threadId,
            failureCommandId: initial.failureCommandId,
          });
        yield* launches.retryPreparationAutomatically(oldRetry);
      }
      const before = fetchAttempts.count;
      const afterSequence = yield* threads.getThreadEventSequence(launched.threadId);
      const manual = {
        commandId: CommandId.make(`${commandId}:retry`),
        threadId: launched.threadId,
        runId: null,
        failureCommandId: initial.failureCommandId,
      };
      yield* launches.retryPreparation(manual);
      yield* threads.streamStoredEventsFrom({ threadId: launched.threadId, afterSequence }).pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === "turn-item.updated" &&
            stored.event.payload.type === "error" &&
            stored.event.payload.status === "failed",
        ),
        Stream.runHead,
      );
      const retried = yield* threads.getThreadProjection(launched.threadId);
      assert.equal(fetchAttempts.count, before + 2);
      assert.isEmpty(retried.messages);
      assert.isEmpty(retried.runs);
      const pending = retried.thread.emptyWorkspacePreparation!;
      assert.equal(pending.state, "pending");
      assert.notEqual(pending.failureCommandId, initial.failureCommandId);
      yield* launches.retryPreparation(manual);
      yield* launches.retryPreparation({
        ...manual,
        commandId: CommandId.make(`${commandId}:stale`),
      });
      yield* launches.retryPreparationAutomatically(oldRetry);
      assert.equal(fetchAttempts.count, before + 2);
      yield* TestClock.adjust(Duration.minutes(5));
      const retry = {
        ...oldRetry,
        resetAt: pending.resetAt!,
        failureCommandId: pending.failureCommandId,
      };
      yield* launches.retryPreparationAutomatically(retry);
      yield* launches.retryPreparationAutomatically(retry);
      assert.equal(fetchAttempts.count, before + 3);
      assert.equal(
        (yield* threads.getThreadProjection(launched.threadId)).thread.emptyWorkspacePreparation
          ?.state,
        "failed",
      );
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect.each(["authentication", "checkout"] as const)(
  "persists an empty launch failure after a recovered timeout (%s)",
  (failure) => {
    let fetches = 0;
    const harness = makeHarness({
      fetchWorktreeBaseCommit: () => {
        fetches++;
        return fetches === 1
          ? Effect.fail(fetchTimeout())
          : failure === "authentication"
            ? Effect.fail(
                new GitCommandError({
                  operation: "GitVcsDriver.fetchRemote",
                  command: "git",
                  cwd: "/repo",
                  reason: "authentication_failed",
                  detail: "Authentication failed.",
                  exitCode: 128,
                }),
              )
            : Effect.succeed({ commitSha: "remote-main-sha", remoteRefName: "origin/main" });
      },
      createWorktree: () =>
        Effect.fail(
          new GitCommandError({
            operation: "GitVcsDriver.createWorktree",
            command: "git",
            cwd: "/repo",
            detail: "Checkout failed.",
            exitCode: 1,
          }),
        ),
    });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const started = yield* Deferred.make<Fiber.Fiber<unknown, unknown>>();
      const begin = tracker.begin;
      using _spy = vi
        .spyOn(tracker, "begin")
        .mockImplementation((input) =>
          begin(input).pipe(Effect.tap(() => Deferred.succeed(started, input.fiber!))),
        );
      const commandId = CommandId.make(`empty:failure:${failure}`);
      const launched = yield* launches.launch(
        launchInput({
          command: commandId,
          thread: `thread:${commandId}`,
          workspace: worktreeStrategy,
        }),
      );
      yield* Fiber.await(yield* Deferred.await(started));
      const failed = yield* threads.getThreadProjection(launched.threadId);
      assert.equal(fetches, 2);
      assert.equal(failed.thread.emptyWorkspacePreparation?.state, "failed");
      assert.equal(
        (yield* threads.getThreadShell(launched.threadId))?.lastErrorCode,
        "workspace_preparation_failed",
      );
      assert.isDefined(preparationFailure(failed));
      assert.isEmpty(yield* outbox.listByCommandId(CommandId.make(`${commandId}:fail`)));
      assert.isEmpty(failed.runs);
      assert.isEmpty(failed.messages);
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect("records empty launch ownership atomically before a response can arrive", () => {
  const { harness, fetchAttempts } = timeoutHarness(Number.POSITIVE_INFINITY);
  return Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const dispatch = threads.dispatch;
    const commandId = CommandId.make("empty:atomic-claim");
    using _dispatch = vi.spyOn(threads, "dispatch").mockImplementation((command, options) =>
      dispatch(command, options).pipe(
        Effect.tap((result) =>
          Effect.gen(function* () {
            if (command.commandId !== commandId || command.type !== "thread.create") return;
            const created = result.storedEvents.findLast(
              (stored) =>
                stored.event.type === "thread.metadata-updated" ||
                stored.event.type === "thread.created",
            )!.event;
            assert.isTrue(
              created.type === "thread.created" || created.type === "thread.metadata-updated",
            );
            if (created.type === "thread.created" || created.type === "thread.metadata-updated")
              assert.equal(created.payload.emptyWorkspacePreparationClaim?.requestId, commandId);
            yield* dispatch({
              type: "thread.stop",
              commandId: CommandId.make(`${commandId}:stop`),
              threadId: command.threadId,
            });
          }),
        ),
      ),
    );
    const launched = yield* launches.launch(
      launchInput({
        command: commandId,
        thread: "thread:empty-atomic-claim",
        workspace: worktreeStrategy,
      }),
    );
    assert.isUndefined(launched.projection.thread.emptyWorkspacePreparationClaim);
    assert.equal(fetchAttempts.count, 0);
  }).pipe(Effect.provide(harness.layer));
});

it.effect.each([
  { preparation: "initial", response: "message" },
  { preparation: "initial", response: "stop" },
  { preparation: "initial", response: "cancel" },
  { preparation: "final", response: "message" },
  { preparation: "final", response: "stop" },
  { preparation: "final", response: "cancel" },
] as const)(
  "preserves only adopted empty worktrees during $preparation setup ($response)",
  ({ preparation, response }) =>
    Effect.gen(function* () {
      const setupEntered = yield* Deferred.make<Fiber.Fiber<unknown, unknown>>();
      let fetches = 0;
      const harness = makeHarness({
        fetchWorktreeBaseCommit: () =>
          preparation === "final" && fetches++ < 2
            ? Effect.fail(fetchTimeout())
            : Effect.succeed({ commitSha: "remote-main-sha", remoteRefName: "origin/main" }),
        runSetup: () =>
          Effect.succeed({
            status: "started" as const,
            async: false,
            scriptId: "setup",
            scriptName: "Setup",
            scriptCommand: "vp install",
            terminalId: "setup",
            cwd: "/repo-worktrees/feature",
            completion: Effect.gen(function* () {
              yield* Deferred.succeed(setupEntered, yield* Effect.fiber);
              return yield* Effect.never;
            }),
          }),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
        const initialStarted = yield* Deferred.make<Fiber.Fiber<unknown, unknown>>();
        const begin = tracker.begin;
        using _begin = vi
          .spyOn(tracker, "begin")
          .mockImplementation((input) =>
            begin(input).pipe(Effect.tap(() => Deferred.succeed(initialStarted, input.fiber!))),
          );
        const commandId = CommandId.make(`empty:setup:${preparation}:${response}`);
        const launched = yield* launches.launch(
          launchInput({
            command: commandId,
            thread: `thread:${commandId}`,
            workspace: worktreeStrategy,
          }),
        );
        if (preparation === "final") {
          yield* Fiber.await(yield* Deferred.await(initialStarted));
          const failed = (yield* threads.getThreadProjection(launched.threadId)).thread
            .emptyWorkspacePreparation!;
          yield* TestClock.adjust(Duration.minutes(5));
          yield* launches
            .retryPreparationAutomatically({
              threadId: launched.threadId,
              runId: null,
              resetAt: failed.resetAt!,
              failureCommandId: failed.failureCommandId,
            })
            .pipe(Effect.forkChild());
        }
        const setupFiber = yield* Deferred.await(setupEntered);
        const recorded = yield* threads.getThreadProjection(launched.threadId);
        assert.equal(recorded.thread.worktreePath, "/repo-worktrees/feature");
        assert.isEmpty(recorded.runs);
        if (response === "message") {
          yield* threads.sendToThread({
            commandId: CommandId.make(`${commandId}:message`),
            projectId,
            threadId: launched.threadId,
            messageId: MessageId.make(`${commandId}:message`),
            text: "Continue here",
            attachments: [],
            createdBy: "agent",
            creationSource: "mcp",
            mode: "auto",
          });
        } else if (response === "stop") {
          yield* threads.dispatch({
            type: "thread.stop",
            commandId: CommandId.make(`${commandId}:stop`),
            threadId: launched.threadId,
          });
        } else assert.isTrue(yield* tracker.cancel(launched.threadId));
        yield* Fiber.await(setupFiber);
        const final = yield* threads.getThreadProjection(launched.threadId);
        if (response === "message") {
          assert.lengthOf(final.runs, 1);
          assert.equal(final.thread.worktreePath, recorded.thread.worktreePath);
          assert.equal(final.thread.branch, recorded.thread.branch);
          assert.isEmpty(harness.removeWorktree.mock.calls);
          assert.isEmpty(harness.deleteLocalBranch.mock.calls);
        } else {
          assert.isEmpty(final.runs);
          assert.isNull(final.thread.worktreePath);
          assert.isNull(final.thread.branch);
          assert.lengthOf(harness.removeWorktree.mock.calls, 1);
          assert.equal(
            harness.removeWorktree.mock.calls[0]?.[0].path,
            recorded.thread.worktreePath,
          );
          assert.equal(
            harness.deleteLocalBranch.mock.calls[0]?.[0].refName,
            recorded.thread.branch,
          );
        }
        assert.isUndefined(final.thread.emptyWorkspacePreparationClaim);
        if (preparation === "final") assert.equal(fetches, 3);
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect.each(["stop", "settle", "rebind", "refresh", "branch", "automatic-base"] as const)(
  "invalidates an empty launch during its initial fetch (%s)",
  (response) =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<Fiber.Fiber<unknown, unknown>>();
      const release = yield* Deferred.make<void>();
      let fetches = 0;
      const harness = makeHarness({
        fetchWorktreeBaseCommit: () =>
          Effect.gen(function* () {
            fetches++;
            yield* Deferred.succeed(entered, yield* Effect.fiber);
            yield* Deferred.await(release);
            return yield* fetchTimeout();
          }),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const commandId = CommandId.make(`empty:initial-response:${response}`);
        const launched = yield* launches.launch(
          launchInput({
            command: commandId,
            thread: `thread:${commandId}`,
            workspace: worktreeStrategy,
          }),
        );
        const fiber = yield* Deferred.await(entered);
        assert.isDefined(
          (yield* threads.getThreadProjection(launched.threadId)).thread
            .emptyWorkspacePreparationClaim,
        );
        if (response === "automatic-base") {
          const error = yield* threads
            .dispatch({
              type: "thread.metadata.update",
              commandId: CommandId.make(`${commandId}:automatic`),
              threadId: launched.threadId,
              branch: "main",
              worktreePath: null,
              expectedEmpty: true,
            })
            .pipe(Effect.flip);
          assert.equal(error._tag, "OrchestratorDispatchError");
        } else if (response === "branch") {
          for (const branch of ["changed", null])
            yield* threads.dispatch({
              type: "thread.metadata.update",
              commandId: CommandId.make(`${commandId}:${branch}`),
              threadId: launched.threadId,
              branch,
            });
        } else if (response === "refresh") {
          yield* threads.dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make(`${commandId}:refresh`),
            threadId: launched.threadId,
            worktreePath: null,
            branch: launched.projection.thread.branch,
          });
        } else if (response === "rebind") {
          for (const worktreePath of ["/worktrees/changed", null])
            yield* threads.dispatch({
              type: "thread.metadata.update",
              commandId: CommandId.make(`${commandId}:${worktreePath}`),
              threadId: launched.threadId,
              worktreePath,
            });
        } else {
          yield* threads.dispatch({
            type: response === "stop" ? "thread.stop" : "thread.settle",
            commandId: CommandId.make(`${commandId}:response`),
            threadId: launched.threadId,
          });
          if (response === "settle")
            yield* threads.dispatch({
              type: "thread.unsettle",
              reason: "user",
              commandId: CommandId.make(`${commandId}:reopen`),
              threadId: launched.threadId,
            });
        }
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.await(fiber);
        const continues = response === "refresh" || response === "automatic-base";
        assert.equal(fetches, continues ? 2 : 1);
        const effects = yield* outbox.listByCommandId(CommandId.make(`${commandId}:fail`));
        assert.equal(effects.length, continues ? 1 : 0);
        const preparation = (yield* threads.getThreadProjection(launched.threadId)).thread
          .emptyWorkspacePreparation;
        if (continues) assert.equal(preparation?.state, "pending");
        else assert.isUndefined(preparation);
        assert.isEmpty(harness.createWorktree.mock.calls);
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect.each([false, true])(
  "does not replenish an initial fetch claim when failure persistence is interrupted (message: %s)",
  (withMessage) => {
    const { harness, fetchAttempts } = timeoutHarness(Number.POSITIVE_INFINITY);
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const started = yield* Deferred.make<Fiber.Fiber<unknown, unknown>>();
      const begin = tracker.begin;
      using _begin = vi
        .spyOn(tracker, "begin")
        .mockImplementation((input) =>
          begin(input).pipe(Effect.tap(() => Deferred.succeed(started, input.fiber!))),
        );
      const dispatch = threads.dispatch;
      // Ordinary storage errors keep the first preparation alive while persistence retries.
      const fail = vi
        .spyOn(threads, "dispatch")
        .mockImplementation((command, options) =>
          command.type === "prepared-run.fail" || command.type === "thread.preparation.fail"
            ? Effect.interrupt
            : dispatch(command, options),
        );
      const input = launchInput({
        command: "initial:claim",
        thread: "thread:initial:claim",
        ...(withMessage ? { message: "Prepare" } : {}),
        workspace: worktreeStrategy,
      });
      yield* Effect.gen(function* () {
        const launched = yield* launches.launch(input);
        yield* Fiber.await(yield* Deferred.await(started));
        assert.equal(fetchAttempts.count, 2);
        const current = yield* threads.getThreadProjection(launched.threadId);
        assert.isDefined(
          withMessage
            ? current.runs[0]?.workspacePreparationClaim
            : current.thread.emptyWorkspacePreparationClaim,
        );
        fail.mockRestore();
        yield* Effect.gen(function* () {
          const recovered = yield* ThreadLaunch.ThreadLaunchService;
          yield* recovered.launch(input);
          yield* threads.streamStoredEventsFrom({ threadId: launched.threadId }).pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "turn-item.updated" && stored.event.payload.type === "error",
            ),
            Stream.runHead,
          );
          const failed = yield* threads.getThreadProjection(launched.threadId);
          assert.equal(fetchAttempts.count, 2);
          if (withMessage) assert.equal(failed.runs[0]?.status, "failed");
          else assert.equal(failed.thread.emptyWorkspacePreparation?.state, "failed");
          assert.isUndefined(failed.runs[0]?.workspacePreparationRetry);
        }).pipe(
          Effect.provide(
            ThreadLaunch.layer.pipe(
              Layer.provide(Layer.mergeAll(IdAllocator.layer, NodeServices.layer)),
            ),
          ),
        );
      }).pipe(Effect.ensuring(Effect.sync(() => fail.mockRestore())));
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect("does not retry a fetch that fails for another reason", () => {
  let fetchAttempts = 0;
  const harness = makeHarness({
    fetchWorktreeBaseCommit: () => {
      fetchAttempts++;
      return Effect.fail(
        new GitCommandError({
          operation: "GitVcsDriver.fetchRemote",
          command: "git",
          cwd: project.workspaceRoot,
          reason: "authentication_failed",
          detail: "Git could not authenticate with the remote.",
          exitCode: 128,
        }),
      );
    },
  });
  return Effect.gen(function* () {
    const { failed, effect } = yield* launchTimedOutPreparation("fetch-auth-failure");
    assert.equal(fetchAttempts, 1);
    assert.equal(failed.runs[0]?.status, "failed");
    assert.isNull(preparationFailure(failed)?.failure.resetAt ?? null);
    assert.isUndefined(effect);
  }).pipe(Effect.provide(harness.layer));
});

it.effect("does not schedule an automatic retry for a generic retryable preparation failure", () =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>();
    const harness = makeHarness({
      fetchWorktreeBaseCommit: () =>
        Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const launched = yield* launches.launch(
        launchInput({
          command: "command:generic-retryable-failure",
          thread: "thread:generic-retryable-failure",
          message: "Start from origin",
          workspace: worktreeStrategy,
        }),
      );
      yield* Deferred.await(entered);
      const commandId = CommandId.make("command:generic-retryable-failure:fail");
      const resetAt = DateTime.formatIso(DateTime.add(yield* DateTime.now, { minutes: 5 }));
      yield* threads.dispatch({
        type: "prepared-run.fail",
        commandId,
        threadId: launched.threadId,
        runId: launched.projection.runs[0]!.id,
        failure: {
          ...makeProviderFailure({ cause: "other", class: "validation_error", retryable: true }),
          resetAt,
        },
      });
      assert.isEmpty(yield* outbox.listByCommandId(commandId));
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("retries two timed-out fetches once more five minutes after the failure", () => {
  const { harness, fetchAttempts } = timeoutHarness(2);
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const { launched, failed, effect, runId } =
      yield* launchTimedOutPreparation("fetch-timeout-delayed");
    assert.equal(fetchAttempts.count, 2);
    assert.equal(failed.runs[0]?.status, "failed");
    const failure = preparationFailure(failed)!;
    assert.isTrue(failure.failure.retryable);
    const failedAt = failure.completedAt!;
    assert.equal(
      failure.failure.resetAt,
      DateTime.formatIso(DateTime.add(failedAt, { minutes: 5 })),
    );
    assert.deepEqual(effect?.request, {
      type: "prepared-run.auto-retry",
      runId,
      resetAt: failure.failure.resetAt!,
    });
    assert.equal(effect?.availableAt, failure.failure.resetAt);

    yield* TestClock.adjust(Duration.minutes(5));
    const afterSequence = yield* threads.getThreadEventSequence(launched.threadId);
    yield* launches.retryPreparationAutomatically({
      threadId: launched.threadId,
      runId,
      resetAt: failure.failure.resetAt!,
      failureCommandId: effect!.commandId,
    });
    const projection = yield* preparationSettledAfter(launched.threadId, afterSequence);
    assert.equal(fetchAttempts.count, 3);
    assert.equal(projection.runs[0]?.status, "starting");
  }).pipe(Effect.provide(harness.layer));
});

it.effect.each(["cancel", "exhaust", "disabled"] as const)(
  "keeps a delegated task owned while its final fetch retry is pending (%s)",
  (outcome) => {
    const { harness, fetchAttempts } = timeoutHarness(Number.POSITIVE_INFINITY);
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parent = yield* launches.launch(
        launchInput({
          command: "command:delegate-retry-parent",
          thread: "thread:delegate-retry-parent",
          message: "Delegate work",
        }),
      );
      const parentRun = parent.projection.runs[0]!;
      const commandId = CommandId.make("command:delegate-retry-child");
      yield* orchestrator.dispatch({
        type: "delegated_task.request",
        commandId,
        parentThreadId: parent.threadId,
        parentRunId: parentRun.id,
        parentNodeId: parentRun.rootNodeId!,
        task: "Do the work",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        workspaceStrategy: worktreeStrategy,
        createdBy: "agent",
        creationSource: "mcp",
      });
      const task = (yield* threads.getThreadProjection(parent.threadId)).subagents[0]!;
      const childId = task.childThreadId!;
      const childRun = (yield* threads.getThreadProjection(childId)).runs[0]!;
      yield* launches.prepareRun({ commandId, threadId: childId, runId: childRun.id });
      const failed = yield* preparationSettled(childId);
      const resetAt = preparationFailure(failed)!.failure.resetAt!;
      const failureCommandId = failed.runs[0]!.workspacePreparationRetry!.failureCommandId;
      yield* threads.recoverDelegatedTask(childId, { sourceRunId: childRun.id });
      const held = (yield* threads.getThreadProjection(parent.threadId)).subagents[0]!;
      assert.isNull(held.result);
      assert.equal(childRun.delegatedTaskId, task.id);
      assert.isTrue(yield* threads.delegatedTaskResultPending(childId, task.id));
      if (outcome === "cancel") {
        yield* orchestrator.cancelDelegatedTask({
          parentThreadId: parent.threadId,
          taskId: task.id,
          command: {
            type: "thread.stop",
            commandId: CommandId.make("command:delegate-retry-stop"),
            threadId: childId,
          },
          stopDescendants: () => Effect.void,
        });
        const cancelled = (yield* threads.getThreadProjection(parent.threadId)).subagents[0]!;
        assert.equal(cancelled.cancelledRunId, childRun.id);
        assert.equal(cancelled.status, "cancelled");
      }
      if (outcome === "disabled") {
        yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
          projectSettingsOverrides: {
            [projectId]: { providerInstances: { [modelSelection.instanceId]: { enabled: false } } },
          },
        });
      }
      yield* TestClock.adjust(Duration.minutes(5));
      yield* launches.retryPreparationAutomatically({
        threadId: childId,
        runId: childRun.id,
        resetAt,
        failureCommandId,
      });
      if (outcome === "cancel") {
        assert.equal(fetchAttempts.count, 2);
      } else {
        assert.equal(fetchAttempts.count, outcome === "disabled" ? 2 : 3);
        if (outcome === "disabled") {
          const terminal = yield* threads.getThreadProjection(childId);
          assert.isUndefined(terminal.runs[0]?.workspacePreparationRetry);
          assert.include(preparationFailure(terminal)?.failure.message ?? "", "disabled");
        }
        yield* threads.recoverDelegatedTask(childId, { sourceRunId: childRun.id });
        const finished = (yield* threads.getThreadProjection(parent.threadId)).subagents[0]!;
        assert.equal(finished.status, "failed");
        assert.isNotNull(finished.result);
      }
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect("cancels a delegated task while its final fetch is running", () =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>();
    let attempts = 0;
    const harness = makeHarness({
      fetchWorktreeBaseCommit: () =>
        ++attempts <= 2
          ? Effect.fail(fetchTimeout())
          : Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parent = yield* launches.launch(
        launchInput({
          command: "command:delegate-running-parent",
          thread: "thread:delegate-running-parent",
          message: "Delegate work",
        }),
      );
      const parentRun = parent.projection.runs[0]!;
      const commandId = CommandId.make("command:delegate-running-child");
      yield* orchestrator.dispatch({
        type: "delegated_task.request",
        commandId,
        parentThreadId: parent.threadId,
        parentRunId: parentRun.id,
        parentNodeId: parentRun.rootNodeId!,
        task: "Do the work",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        workspaceStrategy: worktreeStrategy,
        createdBy: "agent",
        creationSource: "mcp",
      });
      const task = (yield* threads.getThreadProjection(parent.threadId)).subagents[0]!;
      const childId = task.childThreadId!;
      const childRun = (yield* threads.getThreadProjection(childId)).runs[0]!;
      yield* launches.prepareRun({ commandId, threadId: childId, runId: childRun.id });
      const failed = yield* preparationSettled(childId);
      const resetAt = preparationFailure(failed)!.failure.resetAt!;
      const failureCommandId = failed.runs[0]!.workspacePreparationRetry!.failureCommandId;
      yield* TestClock.adjust(Duration.minutes(5));
      const retry = yield* launches
        .retryPreparationAutomatically({
          threadId: childId,
          runId: childRun.id,
          resetAt,
          failureCommandId,
        })
        .pipe(Effect.forkChild());
      yield* Deferred.await(entered);
      yield* orchestrator.cancelDelegatedTask({
        parentThreadId: parent.threadId,
        taskId: task.id,
        command: {
          type: "thread.stop",
          commandId: CommandId.make("command:delegate-running-stop"),
          threadId: childId,
        },
        stopDescendants: () => Effect.void,
      });
      yield* Fiber.await(retry);
      const cancelled = (yield* threads.getThreadProjection(parent.threadId)).subagents[0]!;
      assert.equal(cancelled.status, "interrupted");
      assert.equal(cancelled.cancelledRunId, childRun.id);
      assert.equal(attempts, 3);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect(
  "keeps launch and prepare replays from starting another fetch during the final retry",
  () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      let attempts = 0;
      const harness = makeHarness({
        fetchWorktreeBaseCommit: () => {
          attempts++;
          return attempts <= 2
            ? Effect.fail(fetchTimeout())
            : Deferred.succeed(entered, undefined).pipe(
                Effect.andThen(Deferred.await(finish)),
                Effect.as({ commitSha: "remote-main-sha", remoteRefName: "origin/main" }),
              );
        },
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const input = launchInput({
          command: "command:launch:fetch-replay-in-flight",
          thread: "thread:launch:fetch-replay-in-flight",
          message: "Start from origin",
          workspace: worktreeStrategy,
        });
        const launched = yield* launches.launch(input);
        const failed = yield* preparationSettled(launched.threadId);
        const runId = launched.projection.runs[0]!.id;
        const resetAt = preparationFailure(failed)!.failure.resetAt!;
        const failureCommandId = failed.runs[0]!.workspacePreparationRetry!.failureCommandId;
        yield* TestClock.adjust(Duration.minutes(5));
        const sequence = yield* threads.getThreadEventSequence(launched.threadId);
        const retryFiber = yield* launches
          .retryPreparationAutomatically({
            threadId: launched.threadId,
            runId,
            resetAt,
            failureCommandId,
          })
          .pipe(Effect.forkChild());
        yield* Deferred.await(entered);
        yield* launches.launch(input);
        yield* launches.prepareRun({
          commandId: input.commandId,
          threadId: launched.threadId,
          runId,
        });
        assert.equal(attempts, 3);
        yield* Deferred.succeed(finish, undefined);
        yield* Fiber.join(retryFiber);
        const released = yield* preparationSettledAfter(launched.threadId, sequence);
        assert.equal(released.runs[0]?.status, "starting");
        assert.equal(attempts, 3);
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect("reports an interrupted automatic retry whose claim survived process loss", () => {
  const { harness, fetchAttempts } = timeoutHarness(2);
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const { launched, failed, runId } = yield* launchTimedOutPreparation("fetch-claimed-restart");
    const resetAt = preparationFailure(failed)!.failure.resetAt!;
    const failureCommandId = failed.runs[0]!.workspacePreparationRetry!.failureCommandId;
    yield* TestClock.adjust(Duration.minutes(5));
    yield* threads.dispatch({
      type: "prepared-run.retry",
      commandId: CommandId.make(`command:prepared-run.auto-retry:${failureCommandId}`),
      threadId: launched.threadId,
      runId,
      automaticRetry: { resetAt, failureCommandId },
    });
    yield* launches.retryPreparationAutomatically({
      threadId: launched.threadId,
      runId,
      resetAt,
      failureCommandId,
    });
    const interrupted = yield* threads.getThreadProjection(launched.threadId);
    assert.equal(interrupted.runs[0]?.status, "failed");
    assert.isFalse(preparationFailure(interrupted)?.failure.retryable);
    assert.include(preparationFailure(interrupted)?.failure.message ?? "", "interrupted");
    assert.equal(fetchAttempts.count, 2);
  }).pipe(Effect.provide(harness.layer));
});

it.effect("keeps a transient retry failure pending until the worker exhausts it", () => {
  const { harness, fetchAttempts } = timeoutHarness(2);
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const { launched, failed, runId } = yield* launchTimedOutPreparation("retry-exhaustion");
    const pending = failed.runs[0]!.workspacePreparationRetry!;
    const dispatch = threads.dispatch;
    const spy = vi.spyOn(threads, "dispatch").mockImplementation((command, options) =>
      command.type === "prepared-run.retry" && command.automaticRetry !== undefined
        ? Effect.fail(
            new Orchestrator.OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause: "injected transient failure",
            }),
          )
        : dispatch(command, options),
    );
    yield* Effect.gen(function* () {
      yield* TestClock.adjust(Duration.minutes(5));
      const retry = {
        threadId: launched.threadId,
        runId,
        resetAt: pending.resetAt,
        failureCommandId: pending.failureCommandId,
      };
      yield* launches.retryPreparationAutomatically(retry).pipe(Effect.flip);
      assert.equal(
        (yield* threads.getThreadProjection(launched.threadId)).runs[0]?.workspacePreparationRetry
          ?.state,
        "pending",
      );
      yield* launches.retryPreparationAutomatically({ ...retry, finalAttempt: true });
      const terminal = yield* threads.getThreadProjection(launched.threadId);
      assert.isUndefined(terminal.runs[0]?.workspacePreparationRetry);
      assert.include(preparationFailure(terminal)?.failure.message ?? "", "Failed to dispatch");
      assert.equal(fetchAttempts.count, 2);
    }).pipe(Effect.ensuring(Effect.sync(() => spy.mockRestore())));
  }).pipe(Effect.provide(harness.layer));
});

it.effect("reports failure to persist the final retry rather than acknowledging it", () => {
  const { harness } = timeoutHarness(Number.POSITIVE_INFINITY);
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const { launched, failed, runId } = yield* launchTimedOutPreparation("fetch-persist-failure");
    const resetAt = preparationFailure(failed)!.failure.resetAt!;
    const failureCommandId = failed.runs[0]!.workspacePreparationRetry!.failureCommandId;
    const dispatch = threads.dispatch;
    const spy = vi.spyOn(threads, "dispatch").mockImplementation((command, options) =>
      command.type === "prepared-run.fail"
        ? Effect.fail(
            new Orchestrator.OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause: "injected persistence failure",
            }),
          )
        : dispatch(command, options),
    );
    yield* Effect.gen(function* () {
      yield* TestClock.adjust(Duration.minutes(5));
      const error = yield* launches
        .retryPreparationAutomatically({
          threadId: launched.threadId,
          runId,
          resetAt,
          failureCommandId,
        })
        .pipe(Effect.flip);
      assert.equal(error._tag, "OrchestratorDispatchError");
    }).pipe(Effect.ensuring(Effect.sync(() => spy.mockRestore())));
  }).pipe(Effect.provide(harness.layer));
});

it.effect("stops after the delayed fetch retry also times out, even when it replays", () => {
  const { harness, fetchAttempts } = timeoutHarness(Number.POSITIVE_INFINITY);
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const { launched, failed, runId } = yield* launchTimedOutPreparation("fetch-timeout-exhausted");
    const resetAt = preparationFailure(failed)!.failure.resetAt!;
    const failureCommandId = failed.runs[0]!.workspacePreparationRetry!.failureCommandId;
    yield* TestClock.adjust(Duration.minutes(5));
    const retry = { threadId: launched.threadId, runId, resetAt, failureCommandId };
    const afterSequence = yield* threads.getThreadEventSequence(launched.threadId);
    yield* launches.retryPreparationAutomatically(retry);
    const exhausted = yield* preparationSettledAfter(launched.threadId, afterSequence);
    assert.equal(fetchAttempts.count, 3);
    assert.equal(exhausted.runs[0]?.status, "failed");
    const finalFailure = preparationFailure(exhausted)!;
    assert.isFalse(finalFailure.failure.retryable);
    assert.isNull(finalFailure.failure.resetAt ?? null);
    assert.lengthOf(
      yield* outbox.listByCommandId(
        CommandId.make(`command:prepared-run.auto-retry:${failureCommandId}:fail`),
      ),
      0,
    );

    // A worker that loses its process after the retry ran replays the same effect.
    yield* launches.retryPreparationAutomatically(retry);
    assert.equal(fetchAttempts.count, 3);
    assert.equal((yield* threads.getThreadProjection(launched.threadId)).runs[0]?.status, "failed");
  }).pipe(Effect.provide(harness.layer));
});

it.effect.each(["message", "stop", "settle"] as const)(
  "skips the delayed fetch retry after the user responds with a %s",
  (response) => {
    const { harness, fetchAttempts } = timeoutHarness(2);
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const { launched, failed, runId } = yield* launchTimedOutPreparation(
        `fetch-timeout-${response}`,
      );
      const resetAt = preparationFailure(failed)!.failure.resetAt!;
      const failureCommandId = failed.runs[0]!.workspacePreparationRetry!.failureCommandId;
      yield* TestClock.adjust(Duration.minutes(1));
      const commandId = CommandId.make(`command:launch:fetch-timeout-${response}:response`);
      yield* threads.dispatch(
        response === "message"
          ? {
              type: "message.dispatch",
              commandId,
              threadId: launched.threadId,
              messageId: MessageId.make(`message:launch:fetch-timeout-${response}`),
              createdBy: "user",
              creationSource: "web",
              text: "Never mind, I'll fix the remote first.",
              attachments: [],
              dispatchMode: { type: "queue_after_active" },
            }
          : response === "stop"
            ? { type: "thread.stop", commandId, threadId: launched.threadId }
            : { type: "thread.settle", commandId, threadId: launched.threadId },
      );
      yield* TestClock.adjust(Duration.minutes(4));
      yield* launches.retryPreparationAutomatically({
        threadId: launched.threadId,
        runId,
        resetAt,
        failureCommandId,
      });
      assert.equal(fetchAttempts.count, 2);
      assert.equal(
        (yield* threads.getThreadProjection(launched.threadId)).runs[0]?.status,
        "failed",
      );
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect.each(["settle", "archive"] as const)(
  "does not revive a pending retry after %s is reversed",
  (response) => {
    const { harness, fetchAttempts } = timeoutHarness(2);
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const { launched, failed, runId } = yield* launchTimedOutPreparation(`reversed-${response}`);
      const resetAt = preparationFailure(failed)!.failure.resetAt!;
      const failureCommandId = failed.runs[0]!.workspacePreparationRetry!.failureCommandId;
      yield* TestClock.adjust(Duration.minutes(1));
      const commandId = CommandId.make(`command:reversed-${response}`);
      if (response === "settle") {
        yield* threads.dispatch({ type: "thread.settle", commandId, threadId: launched.threadId });
      } else {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        yield* orchestrator.dispatch({
          type: "thread.archive",
          commandId,
          threadId: launched.threadId,
        });
        if ((yield* threads.getThreadProjection(launched.threadId)).thread.archivePending != null) {
          yield* threads.executeArchive({ threadId: launched.threadId, requestId: commandId });
        }
      }
      yield* threads.dispatch(
        response === "settle"
          ? {
              type: "thread.unsettle",
              reason: "user",
              commandId: CommandId.make(`command:reversed-${response}:undo`),
              threadId: launched.threadId,
            }
          : {
              type: "thread.unarchive",
              commandId: CommandId.make(`command:reversed-${response}:undo`),
              threadId: launched.threadId,
            },
      );
      yield* TestClock.adjust(Duration.minutes(4));
      const beforeRetry = yield* threads.getThreadEventSequence(launched.threadId);
      yield* launches.retryPreparationAutomatically({
        threadId: launched.threadId,
        runId,
        resetAt,
        failureCommandId,
      });
      if ((yield* threads.getThreadProjection(launched.threadId)).runs[0]?.status === "preparing") {
        yield* preparationSettledAfter(launched.threadId, beforeRetry);
      }
      assert.equal(fetchAttempts.count, 2);
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect("rechecks the retry after a user response races its dispatch", () =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>();
    const proceed = yield* Deferred.make<void>();
    const { harness, fetchAttempts } = timeoutHarness(2);
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const { launched, failed, runId } = yield* launchTimedOutPreparation("retry-response-race");
      const resetAt = preparationFailure(failed)!.failure.resetAt!;
      const failureCommandId = failed.runs[0]!.workspacePreparationRetry!.failureCommandId;
      const dispatch = threads.dispatch;
      const spy = vi
        .spyOn(threads, "dispatch")
        .mockImplementation((command, options) =>
          command.type === "prepared-run.retry" && command.automaticRetry !== undefined
            ? Deferred.succeed(entered, undefined).pipe(
                Effect.andThen(Deferred.await(proceed)),
                Effect.andThen(dispatch(command, options)),
              )
            : dispatch(command, options),
        );
      yield* Effect.gen(function* () {
        yield* TestClock.adjust(Duration.minutes(5));
        const retry = yield* launches
          .retryPreparationAutomatically({
            threadId: launched.threadId,
            runId,
            resetAt,
            failureCommandId,
          })
          .pipe(Effect.forkChild());
        yield* Deferred.await(entered);
        yield* threads.dispatch({
          type: "thread.settle",
          commandId: CommandId.make("command:retry-response-race:settle"),
          threadId: launched.threadId,
        });
        yield* Deferred.succeed(proceed, undefined);
        yield* Fiber.join(retry);
        assert.equal(fetchAttempts.count, 2);
      }).pipe(Effect.ensuring(Effect.sync(() => spy.mockRestore())));
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect.each([false, true])(
  "does not revive a pending retry after a workspace is bound and unbound (branch only: %s)",
  (branchOnly) => {
    const { harness, fetchAttempts } = timeoutHarness(2);
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const { launched, failed, runId } =
        yield* launchTimedOutPreparation("retry-workspace-changed");
      const resetAt = preparationFailure(failed)!.failure.resetAt!;
      const failureCommandId = failed.runs[0]!.workspacePreparationRetry!.failureCommandId;
      yield* threads.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("command:retry-workspace-bind"),
        threadId: launched.threadId,
        ...(branchOnly ? {} : { worktreePath: "/worktrees/changed" }),
        branch: "changed",
      });
      yield* threads.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("command:retry-workspace-unbind"),
        threadId: launched.threadId,
        ...(branchOnly ? {} : { worktreePath: null }),
        branch: null,
      });
      yield* TestClock.adjust(Duration.minutes(5));
      yield* launches.retryPreparationAutomatically({
        threadId: launched.threadId,
        runId,
        resetAt,
        failureCommandId,
      });
      assert.equal(fetchAttempts.count, 2);
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect.each(["progress", "release"] as const)(
  "records a visible failure when background preparation %s dispatch fails",
  (phase) => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const dispatch = threads.dispatch;
      const spy = vi.spyOn(threads, "dispatch").mockImplementation((command, options) => {
        const reject =
          phase === "release"
            ? command.type === "prepared-run.release"
            : command.type === "prepared-run.progress" && command.phase === "setup";
        return reject
          ? Effect.fail(
              new Orchestrator.OrchestratorDispatchError({
                commandId: command.commandId,
                commandType: command.type,
                cause: "injected dispatch failure",
              }),
            )
          : dispatch(command, options);
      });
      yield* Effect.gen(function* () {
        const launched = yield* launches.launch(
          launchInput({
            command: `command:background-${phase}`,
            thread: `thread:background-${phase}`,
            message: "Start",
            workspace: worktreeStrategy,
          }),
        );
        const failed = yield* preparationSettled(launched.threadId);
        assert.equal(failed.runs[0]?.status, "failed");
        assert.isDefined(preparationFailure(failed));
      }).pipe(Effect.ensuring(Effect.sync(() => spy.mockRestore())));
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect("hands an accepted manual retry the reservation after the failed fiber exits", () =>
  Effect.gen(function* () {
    const committed = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const { harness, fetchAttempts } = timeoutHarness(2);
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const dispatch = threads.dispatch;
      const spy = vi.spyOn(threads, "dispatch").mockImplementation((command, options) =>
        command.type === "prepared-run.fail" && command.commandId === "command:handoff:fail"
          ? dispatch(command, options).pipe(
              Effect.tap(() => Deferred.succeed(committed, undefined)),
              Effect.tap(() => Deferred.await(release)),
            )
          : dispatch(command, options),
      );
      yield* Effect.gen(function* () {
        const launched = yield* launches.launch(
          launchInput({
            command: "command:handoff",
            thread: "thread:handoff",
            message: "Start from origin",
            workspace: worktreeStrategy,
          }),
        );
        yield* Deferred.await(committed);
        const runId = launched.projection.runs[0]!.id;
        const sequence = yield* threads.getThreadEventSequence(launched.threadId);
        const retry = yield* launches
          .retryPreparation({
            commandId: CommandId.make("command:handoff:retry"),
            threadId: launched.threadId,
            runId,
          })
          .pipe(Effect.forkChild());
        yield* threads
          .streamStoredEventsFrom({ threadId: launched.threadId, afterSequence: sequence })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "run.updated" && stored.event.payload.status === "preparing",
            ),
            Stream.runHead,
          );
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(retry);
        const result = yield* preparationSettledAfter(launched.threadId, sequence);
        assert.equal(result.runs[0]?.status, "starting");
        assert.equal(fetchAttempts.count, 3);
      }).pipe(Effect.ensuring(Effect.sync(() => spy.mockRestore())));
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("acknowledges only the matching workspace preparation failure", () => {
  const { harness, fetchAttempts } = timeoutHarness(4);
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const { launched, failed, runId } = yield* launchTimedOutPreparation("acknowledge-retry");
    const oldFailure = failed.runs[0]!.workspacePreparationRetry!.failureCommandId;
    const sequence = yield* threads.getThreadEventSequence(launched.threadId);
    yield* launches.retryPreparation({
      commandId: CommandId.make("command:acknowledge-retry:manual"),
      threadId: launched.threadId,
      runId,
    });
    const next = yield* preparationSettledAfter(launched.threadId, sequence);
    const pending = next.runs[0]!.workspacePreparationRetry!;
    yield* threads.dispatch({
      type: "prepared-run.acknowledge",
      commandId: CommandId.make("command:acknowledge-old"),
      threadId: launched.threadId,
      runId,
      failureCommandId: oldFailure,
    });
    assert.equal(
      (yield* threads.getThreadProjection(launched.threadId)).runs[0]?.workspacePreparationRetry
        ?.failureCommandId,
      pending.failureCommandId,
    );
    yield* threads.dispatch({
      type: "prepared-run.acknowledge",
      commandId: CommandId.make("command:acknowledge-current"),
      threadId: launched.threadId,
      runId,
      failureCommandId: pending.failureCommandId,
    });
    assert.equal(
      (yield* threads.getThreadProjection(launched.threadId)).runs[0]?.workspacePreparationRetry
        ?.state,
      "acknowledged",
    );
    yield* TestClock.adjust(Duration.minutes(5));
    yield* launches.retryPreparationAutomatically({
      threadId: launched.threadId,
      runId,
      resetAt: pending.resetAt,
      failureCommandId: pending.failureCommandId,
    });
    assert.equal(fetchAttempts.count, 4);
  }).pipe(Effect.provide(harness.layer));
});

it.effect("does not let an older stop suppress the next manual retry sequence", () => {
  const { harness, fetchAttempts } = timeoutHarness(4);
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const { launched, failed, runId } = yield* launchTimedOutPreparation("fetch-stop-then-retry");
    const firstFailureCommandId = failed.runs[0]!.workspacePreparationRetry!.failureCommandId;
    yield* threads.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("command:fetch-stop-then-retry:stop"),
      threadId: launched.threadId,
    });
    let sequence = yield* threads.getThreadEventSequence(launched.threadId);
    yield* launches.retryPreparation({
      commandId: CommandId.make("command:fetch-stop-then-retry:manual"),
      threadId: launched.threadId,
      runId,
    });
    const failedAgain = yield* preparationSettledAfter(launched.threadId, sequence);
    const resetAt = preparationFailure(failedAgain)!.failure.resetAt!;
    const failureCommandId = failedAgain.runs[0]!.workspacePreparationRetry!.failureCommandId;
    assert.equal(fetchAttempts.count, 4);
    yield* TestClock.adjust(Duration.minutes(5));
    yield* launches.retryPreparationAutomatically({
      threadId: launched.threadId,
      runId,
      resetAt,
      failureCommandId: firstFailureCommandId,
    });
    assert.equal(fetchAttempts.count, 4);
    sequence = yield* threads.getThreadEventSequence(launched.threadId);
    yield* launches.retryPreparationAutomatically({
      threadId: launched.threadId,
      runId,
      resetAt,
      failureCommandId,
    });
    const released = yield* preparationSettledAfter(launched.threadId, sequence);
    assert.equal(released.runs[0]?.status, "starting");
    assert.equal(fetchAttempts.count, 5);
  }).pipe(Effect.provide(harness.layer));
});

it.effect("lets a manual retry supersede the pending delayed fetch retry", () => {
  const { harness, fetchAttempts } = timeoutHarness(2);
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const { launched, failed, runId } = yield* launchTimedOutPreparation("fetch-timeout-manual");
    const resetAt = preparationFailure(failed)!.failure.resetAt!;
    const failureCommandId = failed.runs[0]!.workspacePreparationRetry!.failureCommandId;
    yield* TestClock.adjust(Duration.minutes(1));
    const afterSequence = yield* threads.getThreadEventSequence(launched.threadId);
    yield* launches.retryPreparation({
      commandId: CommandId.make("command:launch:fetch-timeout-manual:retry"),
      threadId: launched.threadId,
      runId,
    });
    const released = yield* preparationSettledAfter(launched.threadId, afterSequence);
    assert.equal(released.runs[0]?.status, "starting");
    assert.equal(fetchAttempts.count, 3);

    yield* TestClock.adjust(Duration.minutes(4));
    const beforeDelayed = yield* threads.getThreadEventSequence(launched.threadId);
    yield* launches.retryPreparationAutomatically({
      threadId: launched.threadId,
      runId,
      resetAt,
      failureCommandId,
    });
    assert.equal(fetchAttempts.count, 3);
    assert.equal(yield* threads.getThreadEventSequence(launched.threadId), beforeDelayed);
  }).pipe(Effect.provide(harness.layer));
});

it.effect("rejects a preparation retry after the project disables its provider", () => {
  let fetchAttempts = 0;
  const harness = makeHarness({
    fetchWorktreeBaseCommit: () =>
      fetchAttempts++ === 0
        ? Effect.fail(
            new GitCommandError({
              operation: "GitVcsDriver.fetchRemote",
              command: "git",
              cwd: project.workspaceRoot,
              detail: "Git could not reach the remote.",
              exitCode: 128,
            }),
          )
        : Effect.succeed({ commitSha: "remote-main-sha", remoteRefName: "origin/main" }),
  });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const settings = yield* ServerSettings.ServerSettingsService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const launched = yield* launches.launch(
      launchInput({
        command: "command:launch:disabled-preparation-retry",
        thread: "thread:launch:disabled-preparation-retry",
        message: "Start from origin",
        workspace: { type: "worktree", baseRef: "main", startFromOrigin: true },
      }),
    );
    yield* preparationSettled(launched.threadId);
    yield* settings.updateSettings({
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [modelSelection.instanceId]: { enabled: false } } },
      },
    });

    const error = yield* launches
      .retryPreparation({
        commandId: CommandId.make("command:launch:disabled-preparation-retry:retry"),
        threadId: launched.threadId,
        runId: launched.projection.runs[0]!.id,
      })
      .pipe(Effect.flip);

    assert.equal(error._tag, "ThreadManagementProviderInstanceDisabledError");
    assert.equal((yield* threads.getThreadProjection(launched.threadId)).runs[0]?.status, "failed");
    assert.equal(fetchAttempts, 1);
  }).pipe(Effect.provide(harness.layer));
});

it.effect("does not release a prepared run after the project disables its provider", () => {
  return Effect.gen(function* () {
    const setupEntered = yield* Deferred.make<void>();
    const allowSetup = yield* Deferred.make<void>();
    const harness = makeHarness({
      runSetup: () =>
        Deferred.succeed(setupEntered, undefined).pipe(
          Effect.andThen(Deferred.await(allowSetup)),
          Effect.as({ status: "no-script" as const }),
        ),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const settings = yield* ServerSettings.ServerSettingsService;
      const launched = yield* launches.launch(
        launchInput({
          command: "command:launch:disable-during-preparation",
          thread: "thread:launch:disable-during-preparation",
          message: "Prepare a worktree",
          workspace: { type: "worktree", baseRef: "main" },
        }),
      );
      yield* Deferred.await(setupEntered);
      yield* settings.updateSettings({
        projectSettingsOverrides: {
          [projectId]: { providerInstances: { [modelSelection.instanceId]: { enabled: false } } },
        },
      });
      yield* Deferred.succeed(allowSetup, undefined);
      const projection = yield* preparationSettled(launched.threadId);
      assert.equal(projection.runs[0]?.status, "failed");
      const effects = yield* (yield* EffectOutbox.EffectOutboxV2).listByCommandId(
        CommandId.make("command:launch:disable-during-preparation:release"),
      );
      assert.isFalse(
        effects.some(
          (effect) =>
            effect.request.type === "provider-turn.start" &&
            effect.request.runId === launched.projection.runs[0]?.id,
        ),
      );
    }).pipe(Effect.provide(harness.layer));
  });
});

it.effect.each(["fails", "is interrupted", "is stopped again during retry"] as const)(
  "holds the queue until retry when workspace preparation %s",
  (ending) =>
    Effect.gen(function* () {
      const fetchEntered = yield* Deferred.make<void>();
      const allowFetch = yield* Deferred.make<void>();
      let fetchFailures = 1;
      const harness = makeHarness({
        fetchWorktreeBaseCommit: () =>
          fetchFailures-- <= 0
            ? Effect.succeed({ commitSha: "remote-main-sha", remoteRefName: "origin/main" })
            : Deferred.succeed(fetchEntered, undefined).pipe(
                Effect.andThen(Deferred.await(allowFetch)),
                Effect.andThen(
                  Effect.fail(
                    new GitCommandError({
                      operation: "GitVcsDriver.fetchRemote",
                      command: "git",
                      cwd: project.workspaceRoot,
                      detail: "Git could not reach the remote.",
                      exitCode: 128,
                    }),
                  ),
                ),
              ),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const launched = yield* launches.launch(
          launchInput({
            command: `command:launch:queued-setup-${ending}`,
            thread: `thread:launch:queued-setup-${ending}`,
            message: "First message",
            workspace: { type: "worktree", baseRef: "main", startFromOrigin: true },
          }),
        );
        yield* Deferred.await(fetchEntered);
        const queued = yield* threads.sendToThread({
          projectId,
          commandId: CommandId.make(`command:launch:queued-setup-${ending}:follow-up`),
          threadId: launched.threadId,
          messageId: MessageId.make(`message:launch:queued-setup-${ending}:follow-up`),
          text: "Sent during setup",
          attachments: [],
          mode: "queue",
          createdBy: "user",
          creationSource: "web",
        });
        assert.equal(queued.delivery, "queued");
        if (ending === "fails") {
          yield* Deferred.succeed(allowFetch, undefined);
        } else {
          yield* threads.dispatch({
            type: "run.interrupt",
            commandId: CommandId.make("command:launch:queued-setup-interrupt"),
            threadId: launched.threadId,
            runId: launched.projection.runs[0]!.id,
          });
        }

        yield* threads.streamStoredEventsFrom({ threadId: launched.threadId }).pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "run.updated" && stored.event.payload.queueHeld === true,
          ),
          Stream.runHead,
        );
        const projection = yield* threads.getThreadProjection(launched.threadId);
        assert.equal(projection.runs.at(-1)?.status, "queued");
        assert.equal(projection.thread.worktreePath, null);

        const firstRunId = launched.projection.runs[0]!.id;
        if (ending === "is stopped again during retry") {
          const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
          const releaseCleanup = yield* tracker.holdWorkspace(launched.threadId);
          const retry = yield* launches
            .retryPreparation({
              commandId: CommandId.make("command:launch:queued-setup-stopped-retry"),
              threadId: launched.threadId,
              runId: firstRunId,
            })
            .pipe(Effect.flip, Effect.forkScoped({ startImmediately: true }));
          yield* threads.dispatch({
            type: "thread.stop",
            commandId: CommandId.make("command:launch:queued-setup-second-stop"),
            threadId: launched.threadId,
          });
          const rejected = yield* Fiber.join(retry);
          yield* releaseCleanup;
          assert.include(String(rejected.cause), "Workspace preparation retry was stopped");
          const stopped = yield* threads.getThreadProjection(launched.threadId);
          assert.equal(stopped.runs[0]?.status, "interrupted");
          assert.isTrue(stopped.runs.at(-1)?.queueHeld);
        }
        yield* launches.retryPreparation({
          commandId: CommandId.make("command:launch:queued-setup-retry"),
          threadId: launched.threadId,
          runId: firstRunId,
        });
        yield* threads.streamStoredEventsFrom({ threadId: launched.threadId }).pipe(
          Stream.filter(
            (stored) =>
              stored.commandId === "command:launch:queued-setup-retry:release" &&
              stored.event.type === "run.updated" &&
              stored.event.payload.id === firstRunId &&
              stored.event.payload.status === "starting",
          ),
          Stream.runHead,
        );
        const retried = yield* threads.getThreadProjection(launched.threadId);
        assert.isNotNull(retried.thread.worktreePath);
        assert.equal(retried.runs[0]?.id, firstRunId);
        assert.equal(retried.runs.at(-1)?.queueHeld, false);
        const shell = yield* threads.getShellSnapshot({ threadIds: [launched.threadId] });
        assert.isFalse(shell.threads[0]?.latestRunStopRequested);
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect.each(["departing", "departed"] as const)("keeps setup stopped when %s", (state) =>
  Effect.gen(function* () {
    const fetchEntered = yield* Deferred.make<void>();
    const harness = makeHarness({
      fetchWorktreeBaseCommit: () =>
        Deferred.succeed(fetchEntered, undefined).pipe(Effect.andThen(Effect.never)),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const { threadId, projection } = yield* launches.launch(
        launchInput({
          command: "command:launch:moved-setup",
          thread: "thread:launch:moved-setup",
          message: "First message",
          workspace: { type: "worktree", baseRef: "main", startFromOrigin: true },
        }),
      );
      const runId = projection.runs[0]!.id;
      yield* Deferred.await(fetchEntered);
      yield* threads.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("command:moved-setup:stop"),
        threadId,
      });
      yield* threads.dispatch({
        type: "thread.handoff.update",
        threadId,
        commandId: CommandId.make("command:moved-setup:handoff"),
        expected: null,
        handoff: {
          handoffId: "test-move",
          environmentId: EnvironmentId.make("box"),
          label: "Box",
          ...(state === "departed"
            ? { state, threadId: ThreadId.make("thread:destination") }
            : { state, projectId }),
        },
      });

      const error = yield* launches
        .retryPreparation({
          commandId: CommandId.make("command:moved-setup:retry"),
          threadId,
          runId,
        })
        .pipe(Effect.flip);
      const { runs } = yield* threads.getThreadRecords(threadId, ["runs"]);
      assert.equal(runs[0]?.status, "interrupted");
      assert.equal(error._tag, "OrchestratorThreadMovedError");
      assert.include(error, { state, label: "Box" });
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("returns from prepareRun without retrying a scheduling failure", () =>
  Effect.gen(function* () {
    const rejected = yield* Deferred.make<void>();
    let rejectedWrites = 0;
    const harness = makeHarness({
      dispatch: (command, dispatch) =>
        command.type !== "prepared-run.fail"
          ? dispatch(command)
          : Effect.suspend(() => {
              rejectedWrites += 1;
              return Deferred.succeed(rejected, undefined).pipe(
                Effect.andThen(Effect.die("SQLITE_FULL: database or disk is full")),
              );
            }),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      yield* launches.prepareRun({
        commandId: CommandId.make("command:prepare:missing-thread"),
        threadId: ThreadId.make("thread:prepare:missing-thread"),
        runId: RunId.make("run:prepare:missing-thread"),
      });
      yield* Deferred.await(rejected);
      yield* TestClock.adjust("1 second");
      assert.equal(rejectedWrites, 1);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("fails a run whose preparation failure could not be stored until storage recovers", () =>
  Effect.gen(function* () {
    const storageFull = yield* Deferred.make<void>();
    let rejectedWrites = 0;
    let preparations = 0;
    const harness = makeHarness({
      fetchWorktreeBaseCommit: () =>
        Effect.sync(() => preparations++).pipe(
          Effect.andThen(
            Effect.fail(
              new GitCommandError({
                operation: "GitVcsDriver.fetchRemote",
                command: "git",
                cwd: project.workspaceRoot,
                detail: "Git could not reach the remote.",
                exitCode: 128,
              }),
            ),
          ),
        ),
      dispatch: (command, dispatch) =>
        command.type !== "prepared-run.fail"
          ? dispatch(command)
          : Effect.suspend(() => {
              if (rejectedWrites >= 2) return dispatch(command);
              rejectedWrites += 1;
              return Deferred.succeed(storageFull, undefined).pipe(
                Effect.andThen(
                  Effect.fail(
                    new Orchestrator.OrchestratorDispatchError({
                      commandId: command.commandId,
                      commandType: command.type,
                      cause: new Error("SQLITE_FULL: database or disk is full"),
                    }),
                  ),
                ),
              );
            }),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const input = launchInput({
        command: "command:launch:storage-full",
        thread: "thread:launch:storage-full",
        message: "First message",
        workspace: { type: "worktree", baseRef: "main", startFromOrigin: true },
      });
      const launched = yield* launches.launch(input);
      yield* Deferred.await(storageFull);
      yield* TestClock.adjust("0 seconds");
      yield* launches.launch(input);
      yield* TestClock.adjust("0 seconds");
      assert.equal(preparations, 1);
      yield* TestClock.adjust("1 second");
      yield* threads.streamStoredEventsFrom({ threadId: launched.threadId }).pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === "run.updated" && stored.event.payload.status === "failed",
        ),
        Stream.runHead,
      );
      assert.equal(rejectedWrites, 2);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect.each(["failed", "interrupted"] as const)(
  "holds every message that arrives after the setup %s without a worktree",
  (ending) => {
    let fetchEntered: Deferred.Deferred<void> | null = null;
    const harness = makeHarness({
      fetchWorktreeBaseCommit: () =>
        ending === "interrupted"
          ? Deferred.succeed(fetchEntered!, undefined).pipe(Effect.andThen(Effect.never))
          : Effect.fail(
              new GitCommandError({
                operation: "GitVcsDriver.fetchRemote",
                command: "git",
                cwd: project.workspaceRoot,
                detail: "Git could not reach the remote.",
                exitCode: 128,
              }),
            ),
    });
    return Effect.gen(function* () {
      fetchEntered = yield* Deferred.make<void>();
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const launched = yield* launches.launch(
        launchInput({
          command: `command:launch:late-queued-follow-up-${ending}`,
          thread: `thread:launch:late-queued-follow-up-${ending}`,
          message: "First message",
          workspace: { type: "worktree", baseRef: "main", startFromOrigin: true },
        }),
      );
      if (ending === "interrupted") {
        yield* Deferred.await(fetchEntered);
        yield* threads.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("command:launch:late-queued-follow-up:interrupt"),
          threadId: launched.threadId,
          runId: launched.projection.runs[0]!.id,
        });
      }
      yield* threads.streamStoredEventsFrom({ threadId: launched.threadId }).pipe(
        Stream.filter(
          (stored) => stored.event.type === "run.updated" && stored.event.payload.status === ending,
        ),
        Stream.runHead,
      );

      const queued = yield* threads.sendToThread({
        projectId,
        commandId: CommandId.make(`command:launch:late-queued-follow-up-${ending}:send`),
        threadId: launched.threadId,
        messageId: MessageId.make(`message:launch:late-queued-follow-up-${ending}:send`),
        text: "Sent during setup",
        attachments: [],
        mode: "queue",
        createdBy: "user",
        creationSource: "web",
      });
      assert.equal(queued.delivery, "queued");
      const projection = yield* threads.getThreadProjection(launched.threadId);
      const held = projection.runs.at(-1)!;
      assert.equal(held.status, "queued");
      assert.equal(held.queueHeld, true);

      // A message sent fresh after the setup ended waits behind it too, rather
      // than starting in the project checkout with no worktree.
      const sentAfter = yield* threads.sendToThread({
        projectId,
        commandId: CommandId.make(`command:launch:late-queued-follow-up-${ending}:start`),
        threadId: launched.threadId,
        messageId: MessageId.make(`message:launch:late-queued-follow-up-${ending}:start`),
        text: "Sent after setup",
        attachments: [],
        mode: "auto",
        createdBy: "user",
        creationSource: "web",
      });
      assert.equal(sentAfter.delivery, "queued");
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`command:launch:late-queued-follow-up-${ending}:wake`),
        threadId: launched.threadId,
        messageId: MessageId.make(`message:launch:late-queued-follow-up-${ending}:wake`),
        text: "Background task completed.",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "provider",
      });
      const wake = (yield* threads.getThreadProjection(launched.threadId)).runs.at(-1)!;
      assert.equal(wake.status, "queued");
      assert.isTrue(wake.queueHeld);

      const sentAgain = yield* threads.sendToThread({
        projectId,
        commandId: CommandId.make(`command:launch:late-queued-follow-up-${ending}:again`),
        threadId: launched.threadId,
        messageId: MessageId.make(`message:launch:late-queued-follow-up-${ending}:again`),
        text: "Sent after that",
        attachments: [],
        mode: "auto",
        createdBy: "user",
        creationSource: "web",
      });
      assert.equal(sentAgain.delivery, "queued");
      const after = yield* threads.getThreadProjection(launched.threadId);
      assert.isTrue(after.runs.find((run) => run.id === held.id)?.queueHeld);
      assert.deepStrictEqual(
        after.runs.slice(1).map((run) => [run.status, run.queueHeld === true]),
        [
          ["queued", true],
          ["queued", true],
          ["queued", true],
          ["queued", true],
        ],
      );
      assert.equal(after.thread.worktreePath, null);
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect("replays a server-allocated launch", () =>
  Effect.gen(function* () {
    const setupEntered = yield* Deferred.make<void>();
    const allowSetup = yield* Deferred.make<void>();
    const harness = makeHarness({
      runSetup: () =>
        Deferred.succeed(setupEntered, undefined).pipe(
          Effect.andThen(Deferred.await(allowSetup)),
          Effect.as({ status: "no-script" as const }),
        ),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const { threadId: _unusedThreadId, ...rest } = launchInput({
        command: "command:launch:allocated-retry",
        thread: "unused",
        message: "Only once",
        workspace: { type: "worktree", baseRef: "main" },
      });
      const first = yield* launches.launch(rest);
      // One commit holds the thread and its first run, so no client sees the thread idle between.
      const launchCommits = yield* threads
        .streamStoredEventsFrom({ threadId: first.threadId })
        .pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "thread.created" || stored.event.type === "run.created",
          ),
          Stream.take(2),
          Stream.runCollect,
        );
      assert.deepEqual(
        Array.from(launchCommits, (stored) => stored.commandId),
        [rest.commandId, rest.commandId],
      );
      yield* Deferred.await(setupEntered);
      const retry = yield* launches.launch(rest);
      assert.equal(first.threadId, retry.threadId);
      assert.isFalse(first.resumed);
      assert.isTrue(retry.resumed);
      // Clients drop their pending copy once the thread reaches the message's commit.
      assert.isNumber(first.sequence);
      assert.equal(retry.sequence, first.sequence);
      assert.equal(harness.runSetup.mock.calls.length, 1);
      assert.equal(retry.projection.messages.length, 1);
      assert.equal(retry.projection.runs.length, 1);
      assert.equal(retry.projection.messages[0]?.id, first.projection.messages[0]?.id);
      assert.equal(retry.projection.runs[0]?.id, first.projection.runs[0]?.id);
      yield* Deferred.succeed(allowSetup, undefined);
      yield* threads.streamStoredEventsFrom({ threadId: first.threadId }).pipe(
        Stream.filter(
          (stored) =>
            stored.commandId === CommandId.make(`${rest.commandId}:release`) &&
            stored.event.type === "run.updated",
        ),
        Stream.runHead,
      );
      const settled = yield* launches.launch(rest);
      assert.equal(settled.threadId, first.threadId);
      assert.isTrue(settled.resumed);
      assert.equal(settled.projection.messages[0]?.id, first.projection.messages[0]?.id);
      assert.equal(settled.projection.runs[0]?.id, first.projection.runs[0]?.id);
      assert.equal(harness.runSetup.mock.calls.length, 1);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("replays an accepted launch after the project disables the instance", () => {
  const harness = makeHarness();
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const settings = yield* ServerSettings.ServerSettingsService;
    const input = launchInput({
      command: "command:launch:retry-after-disable",
      thread: "thread:launch:retry-after-disable",
      message: "Hello",
    });
    const first = yield* launches.launch(input);

    yield* settings.updateSettings({
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [modelSelection.instanceId]: { enabled: false } } },
      },
    });

    const retry = yield* launches.launch(input);
    assert.equal(retry.threadId, first.threadId);
    assert.isTrue(retry.resumed);

    const fresh = yield* launches
      .launch(
        launchInput({
          command: "command:launch:fresh-after-disable",
          thread: "thread:launch:fresh-after-disable",
          message: "Hello",
        }),
      )
      .pipe(Effect.flip);
    if (fresh._tag !== "ThreadManagementProviderInstanceDisabledError") {
      assert.fail(`expected ThreadManagementProviderInstanceDisabledError, got ${fresh._tag}`);
    }
  }).pipe(Effect.provide(harness.layer));
});

it.effect("an agent's launch never starts work above the modes it asks for", () => {
  const harness = makeHarness();
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    // The first launch, at full access, creates the thread without a message.
    const created = yield* launches.launch(
      launchInput({ command: "command:launch:narrowed-retry", thread: "thread:narrowed" }),
    );
    // The same key comes back from a narrower agent, now carrying a message,
    // as a retry or a concurrent launch that lost the create would.
    const failed = yield* launches
      .launch({
        ...launchInput({
          command: "command:launch:narrowed-retry",
          thread: "thread:narrowed",
          message: "Run this",
        }),
        runtimeMode: "approval-required",
        interactionMode: "plan",
        createdBy: "agent",
        creationSource: "mcp",
      })
      .pipe(Effect.flip);
    if (failed._tag !== "ThreadLaunchError") {
      assert.fail(`expected ThreadLaunchError, got ${failed._tag}`);
    }
    assert.equal(failed.operation, "dispatch-message");
    const projection = yield* threads.getThreadProjection(created.threadId);
    assert.equal(projection.runs.length, 0);
    assert.equal(projection.messages.length, 0);
  }).pipe(Effect.provide(harness.layer));
});

it.effect(
  "refuses a pending initial message after an accepted claim's instance is disabled",
  () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const settings = yield* ServerSettings.ServerSettingsService;
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      const input = launchInput({
        command: "command:launch:partial-claim-after-disable",
        thread: "thread:launch:partial-claim-after-disable",
        message: "Pending initial message",
      });
      const messageCommandId = CommandId.make(`${input.commandId}:initial-message`);
      // Model an interrupted launch whose create committed before message acceptance.
      yield* threads.dispatch({
        type: "thread.create",
        commandId: input.commandId,
        threadId: input.threadId,
        projectId,
        title: input.title,
        modelSelection,
        runtimeMode: input.runtimeMode,
        interactionMode: input.interactionMode,
        branch: null,
        worktreePath: null,
        createdBy: input.createdBy,
        creationSource: input.creationSource,
      });
      assert.equal(
        Option.getOrThrow(yield* receipts.getByCommandId(input.commandId)).status,
        "accepted",
      );
      assert.isTrue(Option.isNone(yield* receipts.getByCommandId(messageCommandId)));
      yield* settings.updateSettings({
        projectSettingsOverrides: {
          [projectId]: { providerInstances: { [modelSelection.instanceId]: { enabled: false } } },
        },
      });

      const failed = yield* launches.launch(input).pipe(Effect.flip);
      if (failed._tag !== "ThreadLaunchError") {
        assert.fail(`expected ThreadLaunchError, got ${failed._tag}`);
      }
      assert.equal(failed.operation, "dispatch-message");
      assert.isTrue(isThreadManagementProviderInstanceDisabledError(failed.cause));
      assert.isTrue(Option.isNone(yield* receipts.getByCommandId(messageCommandId)));
      const projection = yield* threads.getThreadProjection(input.threadId);
      assert.lengthOf(projection.messages, 0);
      assert.lengthOf(projection.runs, 0);
      assert.equal(harness.runSetup.mock.calls.length, 0);
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect("rejects a server-allocated launch replay with a mismatching thread id", () => {
  const harness = makeHarness();
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const { threadId: _unusedThreadId, ...rest } = launchInput({
      command: "command:launch:allocated-mismatch",
      thread: "unused",
      message: "Mismatch",
    });
    const first = yield* launches.launch(rest);
    const failed = yield* launches
      .launch({
        ...rest,
        threadId: ThreadId.make("thread:launch:allocated-mismatch"),
      })
      .pipe(Effect.flip);
    assert.notEqual(first.threadId, ThreadId.make("thread:launch:allocated-mismatch"));
    if (failed._tag !== "ThreadLaunchError") {
      assert.fail(`expected ThreadLaunchError, got ${failed._tag}`);
    }
    assert.equal(failed.operation, "create-thread");
    assert.include(String(failed.cause), "cannot be replayed");
  }).pipe(Effect.provide(harness.layer));
});

it.effect("does not treat an unrelated accepted command receipt as a launch", () => {
  const harness = makeHarness();
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const threadId = ThreadId.make("thread:launch:unrelated-receipt");
    yield* threads.dispatch({
      type: "thread.create",
      commandId: CommandId.make("command:launch:unrelated-receipt:create"),
      threadId,
      projectId,
      title: "Existing",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* threads.dispatch({
      type: "thread.metadata.update",
      commandId: CommandId.make("command:launch:unrelated-receipt"),
      threadId,
      expectedEmpty: true,
    });
    const { threadId: _unusedThreadId, ...rest } = launchInput({
      command: "command:launch:unrelated-receipt",
      thread: "unused",
      message: "Should not become a launch",
    });
    const failed = yield* launches.launch(rest).pipe(Effect.flip);
    if (failed._tag !== "ThreadLaunchError") {
      assert.fail(`expected ThreadLaunchError, got ${failed._tag}`);
    }
    assert.equal(failed.operation, "create-thread");
    assert.include(String(failed.cause), "cannot be replayed");
    const projection = yield* threads.getThreadProjection(threadId);
    assert.equal(projection.messages.length, 0);
    assert.equal(projection.runs.length, 0);
  }).pipe(Effect.provide(harness.layer));
});

it.effect("bounds concurrent first launches to one thread per command", () =>
  Effect.gen(function* () {
    const setupEntered = yield* Deferred.make<void>();
    const allowSetup = yield* Deferred.make<void>();
    const harness = makeHarness({
      runSetup: () =>
        Deferred.succeed(setupEntered, undefined).pipe(
          Effect.andThen(Deferred.await(allowSetup)),
          Effect.as({ status: "no-script" as const }),
        ),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const { threadId: _unusedThreadId, ...rest } = launchInput({
        command: "command:launch:concurrent-allocated",
        thread: "unused",
        message: "Race me",
        workspace: { type: "worktree", baseRef: "main" },
      });
      const results = yield* Effect.all(
        [launches.launch(rest).pipe(Effect.exit), launches.launch(rest).pipe(Effect.exit)],
        { concurrency: "unbounded" },
      );
      const winner = results.find(Exit.isSuccess);
      assert.isDefined(winner);
      const threadId = winner!.value.threadId;
      for (const result of results) {
        if (Exit.isSuccess(result)) {
          assert.equal(result.value.threadId, threadId);
          continue;
        }
        const error = Cause.findErrorOption(result.cause).pipe(Option.getOrThrow);
        if (error._tag !== "ThreadLaunchError") {
          assert.fail(`expected ThreadLaunchError, got ${error._tag}`);
        }
        assert.equal(error.operation, "create-thread");
        assert.include(String(error.cause), "cannot be replayed");
        const retried = yield* launches.launch(rest);
        assert.equal(retried.threadId, threadId);
      }
      const projectThreads = yield* threads.listProjectThreads({
        projectId,
        includeSubagents: false,
      });
      assert.equal(projectThreads.length, 1);
      const projection = yield* threads.getThreadProjection(threadId);
      assert.equal(projection.messages.length, 1);
      assert.equal(projection.runs.length, 1);
      yield* Deferred.await(setupEntered);
      assert.equal(harness.runSetup.mock.calls.length, 1);
      yield* Deferred.succeed(allowSetup, undefined);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("keeps a losing allocated launch from rejecting the winner's initial message", () => {
  const harness = makeHarness({ runSetup: () => Effect.never });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
    const { threadId: _unusedThreadId, ...input } = launchInput({
      command: "command:launch:claim-race",
      thread: "unused",
      message: "Race the initial message",
    });
    const firstClaimPlanned = yield* Deferred.make<void>();
    const secondLaunchQueued = yield* Deferred.make<void>();
    const winnerCommitted = yield* Deferred.make<void>();
    const allowWinnerMessage = yield* Deferred.make<void>();
    const commitCommand = eventSink.commitCommand;
    const withPersistenceLock = executor.withPersistenceLock;
    let claimPlanned = false;
    const dispatchSpy = useSeparateInitialMessage(threads);
    const commitSpy = vi.spyOn(eventSink, "commitCommand").mockImplementation((command) =>
      command.commandId !== input.commandId
        ? commitCommand(command)
        : Effect.gen(function* () {
            claimPlanned = true;
            yield* Deferred.succeed(firstClaimPlanned, undefined);
            yield* Deferred.await(secondLaunchQueued);
            const committed = yield* commitCommand(command);
            yield* Deferred.succeed(winnerCommitted, undefined);
            yield* Deferred.await(allowWinnerMessage);
            return committed;
          }),
    );
    const observeLock: ThreadCommandExecutor.ThreadCommandExecutor["Service"]["withPersistenceLock"] =
      (effect) =>
        claimPlanned
          ? Deferred.succeed(secondLaunchQueued, undefined).pipe(
              Effect.andThen(withPersistenceLock(effect)),
            )
          : withPersistenceLock(effect);
    const lockSpy = vi.spyOn(executor, "withPersistenceLock").mockImplementation(observeLock);
    yield* Effect.gen(function* () {
      const winner = yield* launches.launch(input).pipe(Effect.forkChild());
      yield* Deferred.await(firstClaimPlanned);
      const loserFiber = yield* launches.launch(input).pipe(Effect.flip, Effect.forkChild());
      yield* Deferred.await(winnerCommitted);
      const messageCommandId = CommandId.make(`${input.commandId}:initial-message`);
      assert.isTrue(Option.isNone(yield* receipts.getByCommandId(messageCommandId)));
      yield* Deferred.succeed(allowWinnerMessage, undefined);
      const loser = yield* Fiber.join(loserFiber);
      assert.ok(isThreadLaunchError(loser));
      assert.equal(loser.operation, "create-thread");
      assert.include(String(loser.cause), "cannot be replayed");
      const launched = yield* Fiber.join(winner);
      assert.lengthOf(launched.projection.messages, 1);
      const replayed = yield* launches.launch(input);
      assert.equal(replayed.threadId, launched.threadId);
      assert.isTrue(replayed.resumed);
      assert.lengthOf(replayed.projection.messages, 1);
      assert.lengthOf(replayed.projection.runs, 1);
      assert.lengthOf(yield* threads.listProjectThreads({ projectId, includeSubagents: false }), 1);
      assert.equal(
        Option.getOrThrow(yield* receipts.getByCommandId(messageCommandId)).status,
        "accepted",
      );
    }).pipe(
      Effect.ensuring(Deferred.succeed(allowWinnerMessage, undefined)),
      Effect.ensuring(
        Effect.sync(() => {
          commitSpy.mockRestore();
          lockSpy.mockRestore();
          dispatchSpy.mockRestore();
        }),
      ),
    );
  }).pipe(Effect.provide(harness.layer));
});

it.effect("does not let a failing same-command caller strand a concurrent durable launch", () =>
  Effect.gen(function* () {
    const setupEntered = yield* Deferred.make<void>();
    const allowSetup = yield* Deferred.make<void>();
    const harness = makeHarness({
      runSetup: () =>
        Deferred.succeed(setupEntered, undefined).pipe(
          Effect.andThen(Deferred.await(allowSetup)),
          Effect.as({ status: "no-script" as const }),
        ),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const command = "command:launch:failed-owner-race";
      const [failed, launched] = yield* Effect.all(
        [
          launches
            .launch({
              ...launchInput({
                command,
                thread: "thread:launch:failed-owner-race",
                message: "This invalid reuse fails",
                workspace: { type: "worktree", baseRef: "main" },
              }),
              reuseExistingThread: true,
            })
            .pipe(Effect.exit),
          launches.launch(
            launchInput({
              command,
              thread: "thread:launch:successful-peer",
              message: "This peer persists",
              workspace: { type: "worktree", baseRef: "main" },
            }),
          ),
        ],
        { concurrency: "unbounded" },
      );
      assert.isTrue(Exit.isFailure(failed));
      assert.equal(launched.projection.runs[0]?.status, "preparing");
      const entered = yield* Deferred.await(setupEntered).pipe(
        Effect.timeoutOption(Duration.seconds(2)),
      );
      assert.isTrue(Option.isSome(entered));
      assert.equal(harness.runSetup.mock.calls.length, 1);
      yield* Deferred.succeed(allowSetup, undefined);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("reports one concurrent same-command launch as new and the rest as resumed", () =>
  Effect.gen(function* () {
    // Both launches read no receipt before either one claims the thread.
    const arrived = yield* Ref.make(0);
    const bothRead = yield* Deferred.make<void>();
    const harness = makeHarness({
      managedFolders: Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/projects",
        isScratchProject: () => Effect.succeed(false),
        folderForThread: () =>
          Ref.updateAndGet(arrived, (count) => count + 1).pipe(
            Effect.tap((count) =>
              count === 2 ? Deferred.succeed(bothRead, undefined) : Effect.void,
            ),
            Effect.andThen(Deferred.await(bothRead)),
            Effect.as(Option.none()),
          ),
      }),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const input = launchInput({
        command: "command:launch:concurrent-resumed",
        thread: "thread:launch:concurrent-resumed",
      });
      const results = yield* Effect.all([launches.launch(input), launches.launch(input)], {
        concurrency: "unbounded",
      });
      assert.deepEqual(results.map((result) => result.resumed).sort(), [false, true]);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect(
  "does not report a retry as resumed when the earlier attempt only claimed the thread",
  () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const input = launchInput({
          command: "command:launch:claimed-only",
          thread: "thread:launch:claimed-only",
          message: "Counted once",
        });
        yield* threads.dispatch({
          type: "thread.create",
          commandId: input.commandId,
          threadId: input.threadId,
          projectId: input.projectId,
          title: input.title,
          modelSelection: input.modelSelection,
          runtimeMode: input.runtimeMode,
          interactionMode: input.interactionMode,
          branch: null,
          worktreePath: null,
          createdBy: input.createdBy,
          creationSource: input.creationSource,
        });
        const retried = yield* launches.launch(input);
        assert.isFalse(retried.resumed);
        assert.isTrue((yield* launches.launch(input)).resumed);
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect(
  "schedules an accepted preparing message exactly once, from its accepted worktree base",
  () =>
    Effect.gen(function* () {
      const setupEntered = yield* Deferred.make<void>();
      const allowSetup = yield* Deferred.make<void>();
      const fetched: Array<string> = [];
      const harness = makeHarness({
        fetchWorktreeBaseCommit: ({ refName }) =>
          Effect.sync(() => {
            fetched.push(refName);
            return null;
          }),
        hasCommit: ({ refName }) => Effect.succeed(refName === "main"),
        runSetup: () =>
          Deferred.succeed(setupEntered, undefined).pipe(
            Effect.andThen(Deferred.await(allowSetup)),
            Effect.as({ status: "no-script" as const }),
          ),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const input = launchInput({
          command: "command:launch:accepted-before-fork",
          thread: "thread:launch:accepted-before-fork",
          message: "Resume preparation",
          workspace: { type: "worktree", baseRef: "main" },
        });
        const messageId = MessageId.make("message:launch:accepted-before-fork");

        yield* threads.dispatch({
          type: "thread.create",
          commandId: input.commandId,
          threadId: input.threadId,
          projectId: input.projectId,
          title: input.title,
          modelSelection: input.modelSelection,
          runtimeMode: input.runtimeMode,
          interactionMode: input.interactionMode,
          branch: null,
          worktreePath: null,
          createdBy: input.createdBy,
          creationSource: input.creationSource,
        });
        yield* threads.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`${input.commandId}:initial-message`),
          threadId: input.threadId,
          messageId,
          text: "Resume preparation",
          attachments: [],
          modelSelection: input.modelSelection,
          dispatchMode: {
            type: "defer_start",
            workspaceStrategy: { type: "worktree", baseRef: "main", startFromOrigin: true },
          },
          createdBy: input.createdBy,
          creationSource: input.creationSource,
        });
        const preparing = yield* threads.getThreadProjection(input.threadId);
        assert.equal(preparing.runs[0]?.status, "preparing");

        const [first, second] = yield* Effect.all(
          [launches.launch(input), launches.launch(input)],
          {
            concurrency: "unbounded",
          },
        );
        yield* Deferred.await(setupEntered);
        assert.isTrue(first.resumed);
        assert.isTrue(second.resumed);
        assert.equal(harness.runSetup.mock.calls.length, 1);
        assert.deepEqual(fetched, ["main"]);
        yield* Deferred.succeed(allowSetup, undefined);
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect("prepares a launch whose caller goes away after its first message commits", () =>
  Effect.gen(function* () {
    const messageCommitted = yield* Deferred.make<void>();
    const finishDispatch = yield* Deferred.make<void>();
    const setupEntered = yield* Deferred.make<void>();
    const harness = makeHarness({
      runSetup: () =>
        Deferred.succeed(setupEntered, undefined).pipe(Effect.as({ status: "no-script" as const })),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const dispatchLaunch = threads.dispatchLaunch;
      const dispatchSpy = vi
        .spyOn(threads, "dispatchLaunch")
        .mockImplementation((input) =>
          dispatchLaunch(input).pipe(
            Effect.tap(({ initialMessage }) =>
              initialMessage.storedEvents.some((stored) => stored.event.type === "run.created")
                ? Deferred.succeed(messageCommitted, undefined).pipe(
                    Effect.andThen(Deferred.await(finishDispatch)),
                  )
                : Effect.void,
            ),
          ),
        );
      yield* Effect.gen(function* () {
        const launch = yield* Effect.forkChild(
          launches.launch(
            launchInput({
              command: "command:launch:caller-gone",
              thread: "thread:launch:caller-gone",
              message: "Prepare without the caller",
              workspace: { type: "worktree", baseRef: "main" },
            }),
          ),
        );
        yield* Deferred.await(messageCommitted);
        yield* Effect.sync(() => launch.interruptUnsafe());
        yield* Deferred.succeed(finishDispatch, undefined);
        yield* Fiber.await(launch);
        yield* Deferred.await(setupEntered);
      }).pipe(
        Effect.ensuring(
          Deferred.succeed(finishDispatch, undefined).pipe(
            Effect.andThen(Effect.sync(() => dispatchSpy.mockRestore())),
          ),
        ),
      );
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("creates a strong provider-thread mapping for an imported native session", () => {
  const harness = makeHarness();
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const input = {
      ...launchInput({
        command: "command:launch:imported-native-session",
        thread: "thread:launch:imported-native-session",
      }),
      importedNativeThread: {
        ref: {
          driver: ProviderDriverKind.make("codex"),
          nativeId: "native-session-42",
          strength: "strong" as const,
        },
        metadata: {
          title: "Native session",
          updatedAt: "2026-08-23T00:00:00Z",
        },
      },
    };

    const launched = yield* launches.launch(input);

    assert.deepInclude(launched.projection.providerThreads[0], {
      id: IdAllocator.deriveProviderThread({
        driver: input.importedNativeThread.ref.driver,
        providerInstanceId: modelSelection.instanceId,
        nativeThreadId: input.importedNativeThread.ref.nativeId,
      }),
      driver: input.importedNativeThread.ref.driver,
      providerInstanceId: modelSelection.instanceId,
      appThreadId: input.threadId,
      nativeThreadRef: input.importedNativeThread.ref,
      status: "not_loaded",
      nativeMetadata: input.importedNativeThread.metadata,
    });
    assert.equal(
      launched.projection.thread.activeProviderThreadId,
      launched.projection.providerThreads[0]?.id,
    );
  }).pipe(Effect.provide(harness.layer));
});

it.effect("imports a native ACP session again after its T3 thread is deleted", () => {
  const instanceId = ProviderInstanceId.make("acpRegistry");
  const driver = ProviderDriverKind.make("acpRegistry");
  const harness = makeHarness({
    adapters: [{ ...adapter, instanceId, driver }],
    serverSettings: { providerInstances: { [instanceId]: { driver, enabled: true } } },
  });
  const instance = {
    driverKind: driver,
    snapshot: { getSnapshot: Effect.succeed({ nativeSessions: { canLoad: true } }) },
    acpSessionManagement: {},
  } as unknown as ProviderInstance;
  const importLayer = AcpRegistrySessions.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        harness.layer,
        NodeCrypto.layer,
        Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
          getInstance: () => Effect.succeed(instance),
        }),
        Layer.mock(AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator)({
          withSessionMutation: (effect) => effect,
        }),
        Layer.mock(ServerRuntimeStartup.ServerRuntimeStartup)({
          enqueueCommand: (effect) => effect,
        }),
        Layer.mock(AgentSessionImporter.AgentSessionImporter)({
          importNativeHistory: () => Effect.succeed(1),
        }),
      ),
    ),
  );

  return Effect.gen(function* () {
    const sessions = yield* AcpRegistrySessions.AcpRegistrySessions;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const input = { projectId, instanceId, sessionId: "native-session-kept-after-delete" };
    const first = yield* sessions.importSession(input);
    yield* threads.dispatch({
      type: "thread.delete",
      commandId: CommandId.make("command:delete-imported-session"),
      threadId: first.threadId,
    });
    assert.isNull(yield* threads.getThreadShell(first.threadId));
    assert.isNull(yield* sessions.findOwner({ driver, instanceId, sessionId: input.sessionId }));

    const second = yield* sessions.importSession(input).pipe(
      Effect.match({
        onFailure: (error) => error.message,
        onSuccess: (result) => result.imported,
      }),
    );
    assert.strictEqual(second, true);
  }).pipe(Effect.provide(importLayer));
});

it.effect("does not report a native ACP session as imported when its history read fails", () => {
  const instanceId = ProviderInstanceId.make("acpRegistry");
  const driver = ProviderDriverKind.make("acpRegistry");
  const harness = makeHarness({
    adapters: [{ ...adapter, instanceId, driver }],
    serverSettings: { providerInstances: { [instanceId]: { driver, enabled: true } } },
  });
  const instance = {
    driverKind: driver,
    snapshot: { getSnapshot: Effect.succeed({ nativeSessions: { canLoad: true } }) },
    acpSessionManagement: {},
  } as unknown as ProviderInstance;
  const importLayer = AcpRegistrySessions.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        harness.layer,
        NodeCrypto.layer,
        Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
          getInstance: () => Effect.succeed(instance),
        }),
        Layer.mock(AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator)({
          withSessionMutation: (effect) => effect,
        }),
        Layer.mock(ServerRuntimeStartup.ServerRuntimeStartup)({
          enqueueCommand: (effect) => effect,
        }),
        Layer.mock(AgentSessionImporter.AgentSessionImporter)({
          importNativeHistory: () =>
            Effect.fail(new Cause.TimeoutError("History temporarily unavailable")),
        }),
      ),
    ),
  );

  return Effect.gen(function* () {
    const sessions = yield* AcpRegistrySessions.AcpRegistrySessions;
    const sessionId = "native-session-unreadable-history";
    const failedImportThreadId = sessions.importSession({ projectId, instanceId, sessionId }).pipe(
      Effect.flip,
      Effect.map((error) => (error._tag === "AcpRegistryOperationError" ? error.threadId : null)),
    );
    const launched = yield* failedImportThreadId;
    const owner = yield* sessions.findOwner({ driver, instanceId, sessionId });
    // The thread owns the session, so the client must know it to block deletion.
    assert.isNotNull(owner);
    assert.strictEqual(launched, owner);
    assert.strictEqual(yield* failedImportThreadId, owner);
  }).pipe(Effect.provide(importLayer));
});

it.effect("shared intake preserves durable attachment bytes after a lost launch result", () => {
  const harness = makeHarness();
  const layerFiles = ServerConfig.layerTest(process.cwd(), { prefix: "t3-message-intake-" }).pipe(
    Layer.provideMerge(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
  );
  return Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const pendingId = createPendingAttachmentId();
    assert.isNotNull(pendingId);
    const attachment: ChatAttachment = {
      type: "image",
      id: ChatAttachmentId.make(pendingId),
      name: "image.png",
      mimeType: "image/png",
      sizeBytes: 4,
    };
    const pendingPath = resolveAttachmentPath({
      attachmentsDir: config.attachmentsDir,
      attachment,
    });
    assert.isNotNull(pendingPath);
    yield* fs.makeDirectory(config.attachmentsDir, { recursive: true });
    yield* fs.writeFile(pendingPath, new Uint8Array([1, 2, 3, 4]));
    const input = {
      ...launchInput({ command: "intake-launch", thread: "intake-thread" }),
      initialMessage: {
        messageId: MessageId.make("intake-first"),
        text: "First [file](t3-context://v1/file/intake-file)",
        context: {
          version: 1 as const,
          records: [
            {
              version: 1 as const,
              contextId: ComposerContextId.make("intake-file"),
              kind: "file" as const,
              label: attachment.name,
              attachmentId: attachment.id,
              name: attachment.name,
              mimeType: attachment.mimeType,
              sizeBytes: attachment.sizeBytes,
            },
          ],
        },
        attachments: [attachment],
      },
    };
    const failed = yield* ThreadMessageIntake.launchThread(input).pipe(
      Effect.provideService(ThreadLaunch.ThreadLaunchService, {
        launch: (request) =>
          launches.launch(request).pipe(
            Effect.andThen(
              new ThreadLaunch.ThreadLaunchError({
                operation: "create-thread",
                commandId: request.commandId,
                projectId,
                cause: "lost result after acceptance",
              }),
            ),
          ),
        checkWorktreeBase: launches.checkWorktreeBase,
        isNonGitProject: launches.isNonGitProject,
        childWorktreeRepositories: launches.childWorktreeRepositories,
        resolveClientWorkspaceStrategy: launches.resolveClientWorkspaceStrategy,
        retryPreparation: launches.retryPreparation,
        prepareRun: launches.prepareRun,
        retryPreparationAutomatically: launches.retryPreparationAutomatically,
      }),
      Effect.flip,
    );
    assert.equal(failed._tag, "ThreadLaunchError");
    const accepted = yield* threads.getThreadProjection(input.threadId);
    const stored = accepted.messages.find(
      (message) => message.id === input.initialMessage.messageId,
    );
    assert.isDefined(stored);
    assert.notEqual(stored.attachments[0]?.id, attachment.id);
    const record = stored.context?.records[0];
    assert.isDefined(record);
    assert.equal((record as { attachmentId: string }).attachmentId, stored.attachments[0]?.id);
    const userItem = accepted.turnItems.find(
      (item) => item.type === "user_message" && item.messageId === stored.id,
    );
    assert.ok(userItem?.type === "user_message");
    assert.deepEqual(userItem.context, stored.context);
    const storedPath = resolveAttachmentPath({
      attachmentsDir: config.attachmentsDir,
      attachment: stored.attachments[0]!,
    });
    assert.isNotNull(storedPath);
    assert.deepEqual(yield* fs.readFile(storedPath), new Uint8Array([1, 2, 3, 4]));
    assert.deepEqual(yield* fs.readFile(pendingPath), new Uint8Array([1, 2, 3, 4]));

    const replayed = yield* ThreadMessageIntake.launchThread(input);
    assert.equal(replayed.projection.messages[0]?.id, stored.id);
    assert.deepEqual(replayed.projection.messages[0]?.attachments, stored.attachments);
    const claimedFiles = Effect.map(fs.readDirectory(config.attachmentsDir), (files) =>
      files.filter((name) => !name.startsWith("pending-")),
    );
    assert.equal((yield* claimedFiles).length, 1);

    const duplicate = yield* ThreadMessageIntake.launchThread({
      ...input,
      commandId: CommandId.make("intake-duplicate-create"),
      initialMessage: { ...input.initialMessage, messageId: MessageId.make("intake-duplicate") },
    }).pipe(Effect.result);
    assert.ok(Result.isFailure(duplicate));
    assert.ok(duplicate.failure._tag === "ThreadLaunchError");
    assert.equal(duplicate.failure.operation, "create-thread");
    assert.propertyVal(duplicate.failure.cause, "_tag", "OrchestratorThreadAlreadyExistsError");
    assert.equal((yield* claimedFiles).length, 1);
    assert.deepEqual(yield* fs.readFile(storedPath), new Uint8Array([1, 2, 3, 4]));
    assert.deepEqual(yield* fs.readFile(pendingPath), new Uint8Array([1, 2, 3, 4]));

    const missingProject = yield* ThreadMessageIntake.launchThread({
      ...input,
      commandId: CommandId.make("intake-no-project"),
      projectId: ProjectId.make("missing-project"),
    }).pipe(Effect.flip);
    assert.equal(missingProject._tag, "ThreadLaunchError");
    assert.equal((yield* claimedFiles).length, 1);
    const missingThread = yield* dispatchIntakeCommand({
      type: "message.dispatch",
      commandId: CommandId.make("intake-no-thread"),
      threadId: ThreadId.make("missing-thread"),
      messageId: MessageId.make("intake-missing"),
      text: "Missing",
      attachments: [attachment],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    }).pipe(Effect.flip);
    assert.equal(missingThread._tag, "OrchestratorProjectionError");
    assert.equal((yield* claimedFiles).length, 1);

    const dispatch = dispatchIntakeCommand({
      type: "message.dispatch",
      commandId: CommandId.make("intake-dispatch"),
      threadId: input.threadId,
      messageId: MessageId.make("intake-second"),
      text: "Second",
      attachments: [attachment],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "user",
      creationSource: "web",
    });
    yield* dispatch;
    yield* dispatch;
    const queuedProjection = yield* threads.getThreadProjection(input.threadId);
    const queuedRun = queuedProjection.runs.find(
      (run) => run.userMessageId === MessageId.make("intake-second"),
    );
    assert.isDefined(queuedRun);
    assert.equal(queuedRun.status, "queued");
    const queuedMessage = queuedProjection.messages.find(
      (message) => message.id === queuedRun.userMessageId,
    );
    assert.isDefined(queuedMessage);
    const file: ChatAttachment = {
      type: "file",
      id: ChatAttachmentId.make(createPendingAttachmentId("pdf")),
      name: "queued.pdf",
      mimeType: "application/pdf",
      sizeBytes: 4,
    };
    const filePath = resolveAttachmentPath({
      attachmentsDir: config.attachmentsDir,
      attachment: file,
    });
    assert.isNotNull(filePath);
    yield* fs.writeFile(filePath, new Uint8Array([5, 6, 7, 8]));
    const edit = dispatchIntakeCommand({
      type: "queued-run.edit",
      commandId: CommandId.make("intake-edit"),
      threadId: input.threadId,
      runId: queuedRun.id,
      text: "Edited with a file",
      attachments: [...queuedMessage.attachments, file],
    });
    yield* edit;
    yield* edit;
    const editedProjection = yield* threads.getThreadProjection(input.threadId);
    const editedMessage = editedProjection.messages.find(
      (message) => message.id === queuedRun.userMessageId,
    );
    assert.isDefined(editedMessage);
    assert.equal(editedMessage.attachments.length, 2);
    assert.deepEqual(editedMessage.attachments[0], queuedMessage.attachments[0]);
    assert.notEqual(editedMessage.attachments[1]?.id, file.id);
    const durableFilePath = resolveAttachmentPath({
      attachmentsDir: config.attachmentsDir,
      attachment: editedMessage.attachments[1]!,
    });
    assert.isNotNull(durableFilePath);
    assert.deepEqual(yield* fs.readFile(durableFilePath), new Uint8Array([5, 6, 7, 8]));
    assert.deepEqual(yield* fs.readFile(filePath), new Uint8Array([5, 6, 7, 8]));
    const beforeRejectedEdit = (yield* claimedFiles).length;
    const rejectedEdit = yield* dispatchIntakeCommand({
      type: "queued-run.edit",
      commandId: CommandId.make("intake-edit-rejected"),
      threadId: input.threadId,
      runId: queuedRun.id,
      text: "",
      attachments: [file],
    }).pipe(Effect.flip);
    assert.equal(rejectedEdit._tag, "OrchestratorCommandRejectedError");
    assert.equal((yield* claimedFiles).length, beforeRejectedEdit);
    assert.deepEqual(yield* fs.readFile(filePath), new Uint8Array([5, 6, 7, 8]));
    const send = ThreadMessageIntake.sendToThread({
      commandId: CommandId.make("intake-send"),
      projectId,
      threadId: input.threadId,
      messageId: MessageId.make("intake-third"),
      text: "Third",
      attachments: [attachment],
      mode: "queue",
      createdBy: "agent",
      creationSource: "mcp",
    });
    yield* send;
    yield* send;
    assert.equal((yield* claimedFiles).length, 4);
    const final = yield* threads.getThreadProjection(input.threadId);
    assert.equal(final.messages.length, 3);
    for (const message of final.messages) {
      const path = resolveAttachmentPath({
        attachmentsDir: config.attachmentsDir,
        attachment: message.attachments[0]!,
      });
      assert.isNotNull(path);
      assert.deepEqual(yield* fs.readFile(path), new Uint8Array([1, 2, 3, 4]));
    }
  }).pipe(Effect.provide(Layer.mergeAll(harness.layer, layerFiles)));
});

it.effect("cancels tracked setup before provider work is released", () =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>();
    const renamed = yield* Deferred.make<void>();
    const harness = makeHarness({
      renameBranch: (input) =>
        Deferred.succeed(renamed, undefined).pipe(Effect.as({ branch: input.newBranch })),
      runSetup: () =>
        Deferred.await(renamed).pipe(
          Effect.andThen(Deferred.succeed(entered, undefined)),
          Effect.andThen(Effect.never),
        ),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const input = launchInput({
        command: "launch:cancel-tracked",
        thread: "thread:cancel-tracked",
        message: "Start",
        workspace: { type: "worktree", baseRef: "main" },
      });
      const launched = yield* launches.launch(input);
      yield* Deferred.await(entered);
      assert.equal((yield* tracker.get(launched.threadId))?.phase, "running");
      assert.isTrue(yield* tracker.cancel(launched.threadId));
      assert.equal((yield* tracker.get(launched.threadId))?.phase, "cancelled");
      const projection = yield* threads.getThreadProjection(launched.threadId);
      assert.equal(projection.runs[0]?.status, "failed");
      assert.isNull(projection.thread.worktreePath);
      assert.deepEqual(harness.deleteLocalBranch.mock.calls[0]?.[0], {
        cwd: "/repo",
        refName: "generated-branch",
        force: true,
      });
      assert.isEmpty(yield* outbox.listByCommandId(CommandId.make(`${input.commandId}:release`)));
    }).pipe(Effect.provide(harness.layer));
  }),
);

// A project whose approved layout command leaves a line in `ran` each time it runs.
const withLayoutProject = <A, E>(
  test: (context: {
    readonly ran: Effect.Effect<string>;
    readonly harness: ReturnType<typeof makeHarness>;
  }) => Effect.Effect<A, E, Layer.Success<ReturnType<typeof makeHarness>["layer"]>>,
  options: Omit<HarnessOptions, "taskFolders"> = {},
) => {
  const state: TaskFoldersTestState = { workspaceRoot: "/unset", trackedFolders: [], thread: null };
  const layerGit = GitVcsDriver.layer.pipe(
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-launch-layout-" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const layerTaskFolders = layerTaskFoldersWithGit(state).pipe(
    Layer.provide(layerGit),
    Layer.orDie,
  );
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const tmp = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-launch-layout-" }),
    );
    const shop = path.join(tmp, "shop");
    const ran = path.join(tmp, "ran");
    yield* fileSystem.makeDirectory(shop);
    for (const args of [
      ["init", "-b", "main"],
      ["config", "user.email", "launch@example.test"],
      ["config", "user.name", "Launch"],
      ["commit", "--allow-empty", "-m", "initial"],
    ]) {
      yield* git.execute({ operation: "launch-test", cwd: shop, args });
    }
    yield* fileSystem.writeFileString(
      path.join(shop, "t3.json"),
      JSON.stringify({
        worktreeLayout: {
          create: `echo create >> "${ran}" && git worktree add -q -b "$T3_WORKTREE_BRANCH" "$T3_WORKTREE_PROJECT_PATH"`,
        },
      }),
    );
    state.workspaceRoot = shop;
    yield* Effect.gen(function* () {
      yield* approveLayoutCommands;
      // The one service the approval was recorded with, not a second one with its own records.
      const harness = makeHarness({
        ...options,
        taskFolders: Layer.succeed(TaskFolders.TaskFolders, yield* TaskFolders.TaskFolders),
      });
      return yield* test({
        ran: fileSystem.readFileString(ran).pipe(Effect.orElseSucceed(() => "")),
        harness,
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(layerTaskFolders));
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, layerGit)), Effect.scoped);
};

it.live(
  "a thread started through a link below full access gets no worktree from a project's layout command",
  () =>
    withLayoutProject(({ ran }) =>
      Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const launch = Effect.fnUntraced(function* (
          name: string,
          access: "full-access" | "auto-accept-edits",
        ) {
          const launched = yield* launches.launch({
            ...launchInput({
              command: `launch:${name}`,
              thread: `thread:${name}`,
              message: "Start",
              workspace: { type: "worktree", baseRef: "main", branch: `feature/${name}` },
            }),
            createdBy: "agent",
            creationSource: "mcp",
            linkOrigin: { sessionId: "mcp-session:linked", label: "Linked laptop", access },
          });
          return yield* preparationSettled(launched.threadId);
        });

        const limited = yield* launch("limited", "auto-accept-edits");
        assert.equal(limited.runs[0]?.status, "failed");
        assert.isNull(limited.thread.worktreePath);
        assert.equal(yield* ran, "");

        // Preparing the same run again reads the link from the thread, not from a request.
        const threads = yield* ThreadManagement.ThreadManagementService;
        yield* launches.retryPreparation({
          commandId: CommandId.make("launch:limited:retry"),
          threadId: limited.thread.id,
          runId: limited.runs[0]!.id,
        });
        yield* threads.streamStoredEventsFrom({ threadId: limited.thread.id }).pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "run.updated" &&
              (stored.commandId?.endsWith(":release") === true ||
                stored.event.payload.status === "failed"),
          ),
          Stream.take(2),
          Stream.runDrain,
        );
        assert.equal(yield* ran, "");

        // A first message sent into an empty thread the link started names no link; the
        // thread's own link still decides.
        const emptyThreadId = ThreadId.make("thread:limited-empty");
        yield* threads.dispatch({
          type: "thread.create",
          commandId: CommandId.make("launch:limited-empty:create"),
          threadId: emptyThreadId,
          projectId,
          title: "Linked",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "agent",
          creationSource: "mcp",
          linkOrigin: {
            sessionId: "mcp-session:linked",
            label: "Linked laptop",
            access: "auto-accept-edits",
          },
        });
        yield* launches.launch({
          ...launchInput({
            command: "launch:limited-empty",
            thread: emptyThreadId,
            message: "Start",
            workspace: { type: "worktree", baseRef: "main", branch: "feature/limited-empty" },
          }),
          reuseExistingThread: true,
        });
        const reused = yield* preparationSettled(emptyThreadId);
        assert.equal(reused.runs[0]?.status, "failed");
        assert.isNull(reused.thread.worktreePath);
        assert.equal(yield* ran, "");

        const full = yield* launch("full", "full-access");
        assert.equal(full.runs[0]?.status, "starting");
        assert.equal(yield* ran, "create\n");
      }),
    ),
);

it.live(
  "an agent's launch runs a project's approved layout command only when the thread that asked is in Full access",
  () =>
    withLayoutProject(({ ran }) =>
      Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const asker = Effect.fnUntraced(function* (
          name: string,
          runtimeMode: "full-access" | "auto",
        ) {
          const threadId = ThreadId.make(`thread:asker-${name}`);
          yield* threads.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`asker:${name}`),
            threadId,
            projectId,
            title: "Asker",
            modelSelection,
            runtimeMode,
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
          return threadId;
        });
        const launch = Effect.fnUntraced(function* (
          name: string,
          runtimeMode: "full-access" | "auto",
          senderThreadId?: ThreadId,
        ) {
          const input = launchInput({
            command: `launch:${name}`,
            thread: `thread:${name}`,
            message: "Start",
            workspace: { type: "worktree", baseRef: "main", branch: `feature/${name}` },
          });
          const launched = yield* launches.launch({
            ...input,
            runtimeMode,
            initialMessage: {
              ...input.initialMessage!,
              ...(senderThreadId === undefined ? {} : { senderThreadId }),
            },
            createdBy: "agent",
            creationSource: "mcp",
          });
          return yield* preparationSettled(launched.threadId);
        });

        // No thread asked, so the new thread's own modes stand in for whoever did.
        const unnamed = yield* launch("unnamed", "auto");
        assert.equal(unnamed.runs[0]?.status, "failed");
        assert.isNull(unnamed.thread.worktreePath);
        assert.equal(yield* ran, "");

        // The thread that asked decides, whatever modes it gave the new one.
        const below = yield* launch("below", "full-access", yield* asker("below", "auto"));
        assert.equal(below.runs[0]?.status, "failed");
        assert.equal(yield* ran, "");

        // Preparing the run again is still that thread's request.
        yield* launches.retryPreparation({
          commandId: CommandId.make("launch:below:retry"),
          threadId: below.thread.id,
          runId: below.runs[0]!.id,
        });
        yield* threads.streamStoredEventsFrom({ threadId: below.thread.id }).pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "run.updated" &&
              (stored.commandId?.endsWith(":release") === true ||
                stored.event.payload.status === "failed"),
          ),
          Stream.take(2),
          Stream.runDrain,
        );
        assert.equal(yield* ran, "");

        // Dispatch refuses an inactive sender before it prepares a worktree.
        const gone = yield* launch("gone", "full-access", ThreadId.make("thread:asker-gone")).pipe(
          Effect.flip,
        );
        if (gone._tag !== "ThreadLaunchError") {
          assert.fail(`expected ThreadLaunchError, got ${gone._tag}`);
        }
        assert.equal(gone.operation, "dispatch-message");
        assert.equal(yield* ran, "");

        // A Full access thread may start a narrower one in a worktree.
        const above = yield* launch("above", "auto", yield* asker("above", "full-access"));
        assert.equal(above.runs[0]?.status, "starting");
        assert.equal(yield* ran, "create\n");
      }),
    ),
);

it.live("a repeated launch is prepared for the thread that asked for the accepted one", () =>
  withLayoutProject(({ ran }) =>
    Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const asker = Effect.fnUntraced(function* (
        name: string,
        runtimeMode: "full-access" | "auto",
      ) {
        const threadId = ThreadId.make(`thread:asker-${name}`);
        yield* threads.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`asker:${name}`),
          threadId,
          projectId,
          title: "Asker",
          modelSelection,
          runtimeMode,
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        return threadId;
      });
      const below = yield* asker("below", "auto");
      const above = yield* asker("above", "full-access");
      const input = launchInput({
        command: "launch:repeated",
        thread: "thread:repeated",
        message: "Start",
        workspace: { type: "worktree", baseRef: "main", branch: "feature/repeated" },
      });
      // The launch as it was accepted, its run still waiting to be prepared: what a
      // server that stopped before preparing it holds when it starts again.
      yield* threads.dispatch({
        type: "thread.create",
        commandId: input.commandId,
        threadId: input.threadId,
        projectId,
        title: input.title,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: "feature/repeated",
        worktreePath: null,
        createdBy: "agent",
        creationSource: "mcp",
        initialMessage: {
          ...input.initialMessage!,
          senderThreadId: below,
          workspaceStrategy: input.workspaceStrategy,
        },
      });

      const repeated = yield* launches.launch({
        ...input,
        initialMessage: { ...input.initialMessage!, senderThreadId: above },
        createdBy: "agent",
        creationSource: "mcp",
      });
      assert.isTrue(repeated.resumed);

      const settled = yield* preparationSettled(repeated.threadId);
      assert.equal(settled.messages[0]?.senderThreadId, below);
      assert.equal(settled.runs[0]?.status, "failed");
      assert.isNull(settled.thread.worktreePath);
      assert.equal(yield* ran, "");
    }),
  ),
);

it.live(
  "an agent's launch leaves a project's layout command unrun when the thread that asked leaves Full access before the worktree is made",
  () => {
    // Runs once the launch is being prepared, before its worktree is made.
    let whilePreparing: Effect.Effect<void> = Effect.void;
    return withLayoutProject(
      ({ ran }) =>
        Effect.gen(function* () {
          const launches = yield* ThreadLaunch.ThreadLaunchService;
          const threads = yield* ThreadManagement.ThreadManagementService;
          const askerId = ThreadId.make("thread:asker");
          yield* threads.dispatch({
            type: "thread.create",
            commandId: CommandId.make("asker:create"),
            threadId: askerId,
            projectId,
            title: "Asker",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
          whilePreparing = threads
            .dispatch({
              type: "thread.runtime-mode.set",
              commandId: CommandId.make("asker:lower"),
              threadId: askerId,
              runtimeMode: "auto",
            })
            .pipe(Effect.orDie);
          const input = launchInput({
            command: "launch:lowered",
            thread: "thread:lowered",
            message: "Start",
            workspace: { type: "worktree", baseRef: "main", branch: "feature/lowered" },
          });
          const launched = yield* launches.launch({
            ...input,
            initialMessage: { ...input.initialMessage!, senderThreadId: askerId },
            createdBy: "agent",
            creationSource: "mcp",
          });

          const settled = yield* preparationSettled(launched.threadId);
          assert.equal(settled.runs[0]?.status, "failed");
          assert.isNull(settled.thread.worktreePath);
          assert.equal(yield* ran, "");
        }),
      { hasCommit: () => Effect.suspend(() => whilePreparing).pipe(Effect.as(false)) },
    );
  },
);

it.effect(
  "an agent's launch leaves the project's setup script unrun when its thread leaves Full access while the worktree is made",
  () => {
    let whileCreating: Effect.Effect<void> = Effect.void;
    const harness = makeHarness({
      createWorktree: (input) =>
        Effect.suspend(() => whileCreating).pipe(
          Effect.as({
            worktree: {
              path: "/repo-worktrees/feature",
              refName: input.newRefName,
              headSha: "abc",
            },
          } as never),
        ),
    });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const input = launchInput({
        command: "launch:lowered",
        thread: "thread:lowered",
        message: "Start",
        workspace: { type: "worktree", baseRef: "main", branch: "feature/lowered" },
      });
      whileCreating = threads
        .dispatch({
          type: "thread.runtime-mode.set",
          commandId: CommandId.make("launch:lowered:lower"),
          threadId: input.threadId,
          runtimeMode: "approval-required",
        })
        .pipe(Effect.orDie);
      const launched = yield* launches.launch({
        ...input,
        createdBy: "agent",
        creationSource: "mcp",
      });

      yield* preparationSettled(launched.threadId);
      assert.equal(
        (yield* tracker.get(launched.threadId))?.stages.find((stage) => stage.id === "setup-script")
          ?.status,
        "skipped",
      );
      assert.equal(harness.runSetup.mock.calls.length, 0);
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect(
  "an agent's launch from a thread below Full access leaves the project's setup script unrun",
  () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const launch = Effect.fnUntraced(function* (
        name: string,
        runtimeMode: "full-access" | "approval-required",
      ) {
        const launched = yield* launches.launch({
          ...launchInput({
            command: `launch:${name}`,
            thread: `thread:${name}`,
            message: "Start",
            workspace: { type: "worktree", baseRef: "main", branch: `feature/${name}` },
          }),
          runtimeMode,
          createdBy: "agent",
          creationSource: "mcp",
        });
        yield* preparationSettled(launched.threadId);
        return (yield* tracker.get(launched.threadId))?.stages.find(
          (stage) => stage.id === "setup-script",
        )?.status;
      });

      assert.equal(yield* launch("supervised", "approval-required"), "skipped");
      assert.equal(harness.runSetup.mock.calls.length, 0);

      yield* launch("full", "full-access");
      assert.equal(harness.runSetup.mock.calls.length, 1);
    }).pipe(Effect.provide(harness.layer));
  },
);

const concurrentTaskFolderUses = [
  "side chat",
  "side chat without a run",
  "independent launch",
] as const;

it.live.each(concurrentTaskFolderUses)("cancels task folder setup with %s", (concurrent) => {
  const state: TaskFoldersTestState = { workspaceRoot: "/unset", trackedFolders: [], thread: null };
  const layerGit = GitVcsDriver.layer.pipe(
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-launch-folders-" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const layerTaskFolders = layerTaskFoldersWithGit(state).pipe(
    Layer.provide(layerGit),
    Layer.orDie,
  );
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const run = (cwd: string, ...args: ReadonlyArray<string>) =>
      git
        .execute({ operation: "launch-test", cwd, args })
        .pipe(Effect.map((result) => result.stdout.trim()));
    // A project folder that is not a repository, holding two that are.
    const shop = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-launch-folders-" }),
    );
    const repositories = [path.join(shop, "api"), path.join(shop, "web")];
    for (const folder of repositories) {
      yield* fileSystem.makeDirectory(folder);
      yield* run(folder, "init", "-b", "main");
      yield* run(folder, "config", "user.email", "launch@example.test");
      yield* run(folder, "config", "user.name", "Launch");
      yield* fileSystem.writeFileString(path.join(folder, "README.md"), "start\n");
      yield* run(folder, "add", ".");
      yield* run(folder, "commit", "-m", "initial");
    }
    state.workspaceRoot = shop;
    state.trackedFolders = repositories.map((folder) => ({
      path: folder,
      name: path.basename(folder),
    }));
    const entered = yield* Deferred.make<void>();
    const parentId = ThreadId.make("thread:task-folder");
    const harness = makeHarness({
      taskFolders: layerTaskFolders,
      runSetup: ({ threadId }) =>
        threadId === parentId
          ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never))
          : Effect.succeed({ status: "no-script" }),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const taskFolders = yield* TaskFolders.TaskFolders;
      const launched = yield* launches.launch(
        launchInput({
          command: "launch:task-folder",
          thread: parentId,
          ...(concurrent === "side chat without a run" ? {} : { message: "Start" }),
          workspace: { type: "worktree", baseRef: "main", branch: "feature/launch" },
        }),
      );
      yield* Deferred.await(entered);

      const { thread, runs } = yield* threads.getThreadProjection(launched.threadId);
      if (concurrent === "side chat without a run") {
        assert.isEmpty(runs);
      } else {
        assert.equal(runs[0]?.status, "preparing");
        assert.equal(runs[0]?.workspacePreparation?.type, "worktree");
      }
      const taskFolder = yield* taskFolders.find(thread.worktreePath!);
      assert.equal(thread.worktreePath, taskFolder?.projectPath);
      assert.equal(thread.branch, "feature/launch");
      assert.sameMembers(
        taskFolder!.repositories.map((repository) => repository.repositoryPath),
        repositories,
      );
      for (const repository of taskFolder!.repositories) {
        assert.equal(
          yield* run(repository.worktreePath, "symbolic-ref", "--short", "HEAD"),
          "feature/launch",
        );
      }
      const stages = (yield* tracker.get(launched.threadId))!.stages;
      assert.deepEqual(
        stages.map((stage) => [stage.id, stage.status]),
        [
          ["fetch", "skipped"],
          ["checkout", "done"],
          ["submodules", "skipped"],
          ["setup-script", "running"],
          ["agent", "pending"],
        ],
      );
      assert.match(stages[1]?.detail ?? "", /\(2 of 2\)$/);

      if (concurrent === "independent launch") {
        const checkoutPath = taskFolder!.repositories[0]!.worktreePath;
        const sentinel = path.join(checkoutPath, "sentinel.txt");
        const shared = yield* launches.launch(
          launchInput({
            command: "launch:existing-checkout",
            thread: "thread:existing-checkout",
            workspace: { type: "existing_worktree", worktreePath: checkoutPath },
          }),
        );
        assert.equal(shared.projection.thread.worktreePath, checkoutPath);
        yield* fileSystem.writeFileString(sentinel, "edit");
        assert.isTrue(yield* tracker.cancel(launched.threadId));
        assert.equal(yield* fileSystem.readFileString(sentinel), "edit");
        assert.equal((yield* taskFolders.find(taskFolder!.root))?.root, taskFolder!.root);
        assert.equal(
          (yield* threads.getThreadProjection(launched.threadId)).thread.worktreePath,
          taskFolder!.projectPath,
        );
        const sideChatId = yield* forkSideChat(threads, launched.threadId, "after-cancellation");
        assert.equal(
          (yield* threads.getThreadProjection(sideChatId)).thread.worktreePath,
          taskFolder!.projectPath,
        );
        return;
      }
      const refused = yield* forkSideChat(threads, launched.threadId, "during-setup").pipe(
        Effect.flip,
      );
      assert.equal(refused._tag, "OrchestratorDispatchError");
      assert.isTrue(yield* tracker.cancel(launched.threadId));

      assert.isNull((yield* threads.getThreadProjection(launched.threadId)).thread.worktreePath);
      assert.isNull(yield* taskFolders.find(taskFolder!.root));
      assert.isFalse(yield* fileSystem.exists(taskFolder!.root));
      for (const folder of repositories) {
        assert.equal(yield* run(folder, "branch", "--list", "feature/launch"), "");
        assert.notInclude(yield* run(folder, "worktree", "list", "--porcelain"), taskFolder!.root);
      }
    }).pipe(Effect.provide(harness.layer));
  }).pipe(Effect.provide(layerGit), Effect.scoped);
});

it.effect(
  "deletes a claimed worktree's branch when setup is cancelled before checkout returns",
  () =>
    Effect.gen(function* () {
      const claimed = yield* Deferred.make<void>();
      const harness = makeHarness({
        createWorktree: (_input, options) =>
          (options?.progress?.onWorktreeClaimed?.("/repo-worktrees/feature") ?? Effect.void).pipe(
            Effect.andThen(Deferred.succeed(claimed, undefined)),
            Effect.andThen(Effect.never),
          ),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
        const launched = yield* launches.launch(
          launchInput({
            command: "launch:cancel-claimed",
            thread: "thread:cancel-claimed",
            message: "Start",
            workspace: { type: "worktree", baseRef: "main" },
          }),
        );
        yield* Deferred.await(claimed);
        assert.isTrue(yield* tracker.cancel(launched.threadId));
        assert.equal(harness.removeWorktree.mock.calls[0]?.[0].path, "/repo-worktrees/feature");
        assert.equal(
          harness.deleteLocalBranch.mock.calls[0]?.[0].refName,
          harness.createWorktree.mock.calls[0]?.[0].newRefName,
        );
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect("stops an in-flight branch rename when tracked setup is cancelled", () =>
  Effect.gen(function* () {
    const setupEntered = yield* Deferred.make<void>();
    const branchNameStarted = yield* Deferred.make<void>();
    const allowBranchName = yield* Deferred.make<void>();
    const branchNameInterrupted = yield* Deferred.make<void>();
    const renameAttempted = yield* Deferred.make<void>();
    const harness = makeHarness({
      renameBranch: (input) =>
        Deferred.succeed(renameAttempted, undefined).pipe(Effect.as({ branch: input.newBranch })),
      runSetup: () => Deferred.succeed(setupEntered, undefined).pipe(Effect.andThen(Effect.never)),
      generateBranchName: () =>
        Deferred.succeed(branchNameStarted, undefined).pipe(
          Effect.andThen(Deferred.await(allowBranchName)),
          Effect.as({ branch: "generated-branch" }),
          Effect.onInterrupt(() => Deferred.succeed(branchNameInterrupted, undefined)),
        ),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const launched = yield* launches.launch(
        launchInput({
          command: "launch:cancel-renaming",
          thread: "thread:cancel-renaming",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main" },
        }),
      );
      yield* Deferred.await(setupEntered);
      yield* Deferred.await(branchNameStarted);
      assert.isTrue(yield* tracker.cancel(launched.threadId));
      yield* Deferred.succeed(allowBranchName, undefined);
      yield* Effect.raceFirst(
        Deferred.await(branchNameInterrupted),
        Deferred.await(renameAttempted),
      );
      assert.isTrue(
        yield* Deferred.isDone(branchNameInterrupted),
        "the cancelled setup's branch rename kept running",
      );
      assert.equal(harness.renameBranch.mock.calls.length, 0);
      assert.isNull((yield* threads.getThreadProjection(launched.threadId)).thread.worktreePath);
      assert.equal(
        harness.deleteLocalBranch.mock.calls[0]?.[0].refName,
        harness.createWorktree.mock.calls[0]?.[0].newRefName,
      );
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("starts the agent of a new worktree thread only after its branch is renamed", () =>
  Effect.gen(function* () {
    const branchNameStarted = yield* Deferred.make<void>();
    const allowBranchName = yield* Deferred.make<void>();
    const releasedAtRename = yield* Deferred.make<boolean>();
    let releaseEffects: Effect.Effect<ReadonlyArray<unknown>> = Effect.succeed([]);
    const harness = makeHarness({
      generateBranchName: () =>
        Deferred.succeed(branchNameStarted, undefined).pipe(
          Effect.andThen(Deferred.await(allowBranchName)),
          Effect.as({ branch: "generated-branch" }),
        ),
      renameBranch: (input) =>
        Effect.suspend(() => releaseEffects).pipe(
          Effect.flatMap((effects) => Deferred.succeed(releasedAtRename, effects.length > 0)),
          Effect.as({ branch: input.newBranch }),
        ),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const input = launchInput({
        command: "launch:release-after-rename",
        thread: "thread:release-after-rename",
        message: "Start",
        workspace: { type: "worktree", baseRef: "main" },
      });
      releaseEffects = outbox
        .listByCommandId(CommandId.make(`${input.commandId}:release`))
        .pipe(Effect.orDie);
      const launched = yield* launches.launch(input);
      yield* Deferred.await(branchNameStarted);
      yield* tracker.stream(launched.threadId).pipe(
        Stream.filter(
          (snapshot) =>
            snapshot?.stages.some(
              (stage) => stage.id === "setup-script" && stage.status === "skipped",
            ) === true,
        ),
        Stream.runHead,
      );
      yield* Deferred.succeed(allowBranchName, undefined);
      assert.isFalse(
        yield* Deferred.await(releasedAtRename),
        "the agent's run was released while its branch still had the temporary name",
      );
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("names a new worktree thread's branch while its worktree is being created", () =>
  Effect.gen(function* () {
    const branchNameStarted = yield* Deferred.make<void>();
    const renamedTo = yield* Deferred.make<string>();
    const harness = makeHarness({
      generateBranchName: () =>
        Deferred.succeed(branchNameStarted, undefined).pipe(
          Effect.as({ branch: "generated-branch" }),
        ),
      createWorktree: (input) =>
        Deferred.await(branchNameStarted).pipe(
          Effect.as({
            worktree: {
              path: "/repo-worktrees/feature",
              refName: input.newRefName,
              headSha: "abc",
            },
          } as never),
        ),
      renameBranch: (input) =>
        Deferred.succeed(renamedTo, input.newBranch).pipe(Effect.as({ branch: input.newBranch })),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      yield* launches.launch(
        launchInput({
          command: "launch:name-during-checkout",
          thread: "thread:name-during-checkout",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main" },
        }),
      );
      assert.equal(yield* Deferred.await(renamedTo), "generated-branch");
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("tells the thread when its worktree branch could not be renamed", () =>
  Effect.gen(function* () {
    const harness = makeHarness({
      generateBranchName: () =>
        Effect.fail(
          new TextGenerationError({
            operation: "generateBranchName",
            detail: "Failed to spawn Codex CLI process",
          }),
        ),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const launched = yield* launches.launch(
        launchInput({
          command: "launch:rename-fails",
          thread: "thread:rename-fails",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main" },
        }),
      );
      yield* tracker.stream(launched.threadId).pipe(
        Stream.filter((snapshot) => snapshot?.phase === "done"),
        Stream.runHead,
      );
      const projection = yield* threads.getThreadProjection(launched.threadId);
      const notice = projection.turnItems.find((item) => item.type === "system_notice");
      assert.equal(notice?.type === "system_notice" ? notice.runId : null, projection.runs[0]?.id);
      assert.include(
        notice?.type === "system_notice" ? notice.message : "",
        `stays ${projection.thread.branch}. Text generation failed in generateBranchName: Failed to spawn Codex CLI process`,
      );
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("starts the agent on the temporary branch when branch naming hangs", () =>
  Effect.gen(function* () {
    const branchNameStarted = yield* Deferred.make<void>();
    const harness = makeHarness({
      // A rate-limited provider retries until the CLI's own timeout, minutes later.
      generateBranchName: () =>
        Deferred.succeed(branchNameStarted, undefined).pipe(Effect.andThen(Effect.never)),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const launched = yield* launches.launch(
        launchInput({
          command: "launch:rename-hangs",
          thread: "thread:rename-hangs",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main" },
        }),
      );
      yield* Deferred.await(branchNameStarted);
      yield* TestClock.adjust("20 seconds");
      yield* tracker.stream(launched.threadId).pipe(
        Stream.filter((snapshot) => snapshot?.phase === "done"),
        Stream.runHead,
      );
      assert.equal(harness.renameBranch.mock.calls.length, 0);
      const projection = yield* threads.getThreadProjection(launched.threadId);
      const notice = projection.turnItems.find((item) => item.type === "system_notice");
      assert.include(
        notice?.type === "system_notice" ? notice.message : "",
        `stays ${projection.thread.branch}. Text generation failed in generateBranchName: Timed out after 20 seconds.`,
      );
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("reports submodule downloads as their own setup step", () =>
  Effect.gen(function* () {
    const progressReady =
      yield* Deferred.make<
        NonNullable<
          NonNullable<
            Parameters<GitWorkflow.GitWorkflowService["Service"]["createWorktree"]>[1]
          >["progress"]
        >
      >();
    const release = yield* Deferred.make<void>();
    const harness = makeHarness({
      createWorktree: (input, options) =>
        Deferred.succeed(progressReady, options?.progress ?? {}).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.as({
            worktree: {
              path: "/repo-worktrees/feature",
              refName: input.newRefName,
              headSha: "abc",
            },
          } as never),
        ),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const launched = yield* launches.launch(
        launchInput({
          command: "launch:submodule-progress",
          thread: "thread:submodule-progress",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main" },
        }),
      );
      const stage = (id: string) =>
        tracker
          .get(launched.threadId)
          .pipe(Effect.map((snapshot) => snapshot?.stages.find((entry) => entry.id === id)));
      const progress = yield* Deferred.await(progressReady);
      const line = (text: string) => progress.onSubmoduleLine?.(text) ?? Effect.void;

      yield* progress.onSubmodulesStarted?.() ?? Effect.void;
      yield* line("Receiving objects:  20% (2/10), 4.00 MiB | 1.50 MiB/s");
      yield* line("Receiving objects:  30% (3/10), 6.00 MiB | 1.50 MiB/s");
      assert.equal((yield* stage("checkout"))?.status, "done");
      assert.deepInclude(yield* stage("submodules"), {
        status: "running",
        detail: "Receiving objects: 20% (2/10), 4.00 MiB | 1.50 MiB/s",
      });

      yield* TestClock.adjust("1 second");
      yield* line("Receiving objects:  60% (6/10), 12.00 MiB | 1.50 MiB/s");
      assert.equal(
        (yield* stage("submodules"))?.detail,
        "Receiving objects: 60% (6/10), 12.00 MiB | 1.50 MiB/s",
      );

      yield* line("Submodule path 'vendor/o'hare': checked out 'abc'");
      yield* progress.onSubmodulesFinished?.({ ok: true, detail: null }) ?? Effect.void;
      yield* Deferred.succeed(release, undefined);
      yield* tracker.stream(launched.threadId).pipe(
        Stream.filter((snapshot) => snapshot?.phase !== "running"),
        Stream.runHead,
      );
      assert.deepInclude(yield* stage("submodules"), {
        status: "done",
        detail: "vendor/o'hare",
      });
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("stops an in-flight branch rename before removing a cancelled setup worktree", () =>
  Effect.gen(function* () {
    const setupEntered = yield* Deferred.make<void>();
    const renameEntered = yield* Deferred.make<void>();
    const renameStopped = yield* Deferred.make<void>();
    const harness = makeHarness({
      runSetup: () => Deferred.succeed(setupEntered, undefined).pipe(Effect.andThen(Effect.never)),
      renameBranch: () =>
        Deferred.succeed(renameEntered, undefined).pipe(
          // This synthetic wait must accept cancellation inside the branch bookkeeping mask.
          Effect.andThen(Effect.never.pipe(Effect.interruptible)),
          Effect.onInterrupt(() => Deferred.succeed(renameStopped, undefined)),
        ),
      removeWorktree: () =>
        Effect.gen(function* () {
          assert.isTrue(yield* Deferred.isDone(renameStopped));
        }),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const input = launchInput({
        command: "launch:cancel-renaming",
        thread: "thread:cancel-renaming",
        message: "Start",
        workspace: { type: "worktree", baseRef: "main" },
      });
      const launched = yield* launches.launch(input);
      yield* Deferred.await(setupEntered);
      yield* Deferred.await(renameEntered);
      assert.isTrue(yield* tracker.cancel(launched.threadId));
      assert.isTrue(yield* Deferred.isDone(renameStopped));
      const projection = yield* threads.getThreadProjection(launched.threadId);
      assert.equal(projection.runs[0]?.status, "failed");
      assert.isNull(projection.thread.worktreePath);
      assert.isNull(projection.thread.branch);
      assert.equal(harness.removeWorktree.mock.calls.length, 1);
      assert.isEmpty(yield* outbox.listByCommandId(CommandId.make(`${input.commandId}:release`)));
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect.each([0, 1])("releases an async setup before its completion with exit %s", (exitCode) =>
  Effect.gen(function* () {
    const completion = yield* Deferred.make<{ exitCode: number | null; durationMs: number }>();
    const harness = makeHarness({
      runSetup: () =>
        Effect.succeed({
          status: "started" as const,
          async: true,
          scriptId: "setup",
          scriptName: "Setup",
          scriptCommand: "vp install",
          terminalId: "setup",
          cwd: "/repo-worktrees/feature",
          completion: Deferred.await(completion),
        }),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const launched = yield* launches.launch(
        launchInput({
          command: `command:launch:async-${exitCode}`,
          thread: `thread:launch:async-${exitCode}`,
          message: "Start during setup",
          workspace: { type: "worktree", baseRef: "main" },
        }),
      );
      yield* tracker.stream(launched.threadId).pipe(
        Stream.filter(
          (snapshot) =>
            snapshot?.stages.some((stage) => stage.id === "agent" && stage.status === "done") ===
            true,
        ),
        Stream.runHead,
      );
      const running = yield* threads.getThreadProjection(launched.threadId);
      assert.equal(running.runs[0]?.status, "starting");
      assert.equal((yield* tracker.get(launched.threadId))?.phase, "running");
      const sideChatId = yield* forkSideChat(threads, launched.threadId, "released-async-setup");
      assert.equal(
        (yield* threads.getThreadProjection(sideChatId)).thread.worktreePath,
        running.thread.worktreePath,
      );
      yield* Deferred.succeed(completion, { exitCode, durationMs: 1 });
      yield* tracker.stream(launched.threadId).pipe(
        Stream.filter((snapshot) => snapshot?.phase === "done"),
        Stream.runHead,
      );
      const settled = yield* tracker.get(launched.threadId);
      assert.equal(
        settled?.stages.find((stage) => stage.id === "setup-script")?.status,
        exitCode === 0 ? "done" : "failed",
      );
      assert.deepInclude(
        settled?.stages.find((stage) => stage.id === "submodules"),
        { status: "skipped", detail: "none" },
      );
      assert.equal(
        (yield* threads.getThreadProjection(launched.threadId)).runs[0]?.status,
        "starting",
      );
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("shows an async setup as done while the agent still waits for its branch name", () =>
  Effect.gen(function* () {
    const branchNameStarted = yield* Deferred.make<void>();
    const allowBranchName = yield* Deferred.make<void>();
    const harness = makeHarness({
      runSetup: () =>
        Effect.succeed({
          status: "started" as const,
          async: true,
          scriptId: "setup",
          scriptName: "Setup",
          scriptCommand: "vp install",
          terminalId: "setup",
          cwd: "/repo-worktrees/feature",
          completion: Effect.succeed({ exitCode: 0, durationMs: 1 }),
        }),
      generateBranchName: () =>
        Deferred.succeed(branchNameStarted, undefined).pipe(
          Effect.andThen(Deferred.await(allowBranchName)),
          Effect.as({ branch: "generated-branch" }),
        ),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const launched = yield* launches.launch(
        launchInput({
          command: "launch:async-setup-before-name",
          thread: "thread:async-setup-before-name",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main" },
        }),
      );
      yield* Deferred.await(branchNameStarted);
      const snapshot = yield* tracker.stream(launched.threadId).pipe(
        Stream.filter(
          (current) =>
            current?.stages.some(
              (stage) =>
                (stage.id === "setup-script" &&
                  (stage.status === "done" || stage.status === "failed")) ||
                (stage.id === "agent" && stage.status === "done"),
            ) === true,
        ),
        Stream.runHead,
      );
      const stages = Option.getOrUndefined(snapshot)?.stages ?? [];
      const setupStage = stages.find((stage) => stage.id === "setup-script");
      assert.equal(setupStage?.status, "done");
      assert.isNotNull(setupStage?.endedAt ?? null);
      assert.notEqual(stages.find((stage) => stage.id === "agent")?.status, "done");
      yield* Deferred.succeed(allowBranchName, undefined);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect.each(["origin/master", ":/initial"])(
  "refuses a worktree in a non-Git project before checking base %s",
  (baseRef) =>
    Effect.gen(function* () {
      const harness = makeHarness({
        git: { repositoryRoot: () => Effect.succeed(null) },
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const result = yield* launches
          .checkWorktreeBase({
            projectId,
            workspaceStrategy: { type: "worktree", baseRef, startFromOrigin: true },
          })
          .pipe(Effect.result);
        assert.isTrue(Result.isFailure(result));
        if (Result.isFailure(result)) {
          assert.instanceOf(result.failure, ThreadLaunch.ThreadLaunchNotRepositoryError);
          assert.deepInclude(result.failure, {
            projectId,
            projectTitle: project.title,
            workspaceRoot: project.workspaceRoot,
          });
        }
        yield* launches.checkWorktreeBase({ projectId, workspaceStrategy: { type: "root" } });
        yield* launches.checkWorktreeBase({
          projectId,
          workspaceStrategy: { type: "existing_worktree", worktreePath: "/existing-worktree" },
        });
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect("runs a person's worktree request in a plain folder with nothing to check out", () =>
  Effect.gen(function* () {
    const harness = makeHarness({
      isGitRepository: (cwd) => Effect.succeed(cwd !== project.workspaceRoot),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const worktree = { type: "worktree", baseRef: "HEAD" } as const;
      assert.deepEqual(
        yield* launches.resolveClientWorkspaceStrategy({ projectId, workspaceStrategy: worktree }),
        { type: "root" },
      );
      // A repository keeps its worktree, and naming repositories still goes through the checks.
      assert.deepEqual(
        yield* launches.resolveClientWorkspaceStrategy({
          projectId: otherProjectId,
          workspaceStrategy: worktree,
        }),
        worktree,
      );
      const chosen = { ...worktree, repositories: [{ path: "/repo/api" }] };
      assert.deepEqual(
        yield* launches.resolveClientWorkspaceStrategy({ projectId, workspaceStrategy: chosen }),
        chosen,
      );
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect(
  "gives a worktree child the repositories of its parent's task folder, or refuses none",
  () =>
    Effect.gen(function* () {
      const plans: Array<ReadonlyArray<{ readonly path: string }> | undefined> = [];
      const planOf = (repositories: ReadonlyArray<string>) => ({
        projectId,
        projectRoot: project.workspaceRoot,
        projectIsRepository: false,
        anchor: project.workspaceRoot,
        repositories: repositories.map((path) => ({ name: path, path })),
        trackedRepositories: Array.from({ length: 9 }, (_, index) => `/repo/r${index}`),
        laysOutFolder: false,
      });
      const harness = makeHarness({
        taskFolders: Layer.mock(TaskFolders.TaskFolders)({
          find: (target) =>
            Effect.succeed(
              target === "/task/repo"
                ? {
                    root: "/task",
                    projectId,
                    projectRoot: project.workspaceRoot,
                    anchor: "/",
                    projectPath: "/task/repo",
                    projectIsWorktree: false,
                    repositories: [
                      { repositoryPath: "/repo/r1", worktreePath: "/task/repo/r1", name: "r1" },
                    ],
                  }
                : null,
            ),
          plan: (input) =>
            Effect.sync(() => {
              plans.push(input.repositories);
              return planOf((input.repositories ?? []).map((repository) => repository.path));
            }),
        }),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        assert.deepEqual(
          yield* launches.childWorktreeRepositories({
            projectId,
            parentWorktreePath: "/task/repo",
          }),
          [{ path: "/repo/r1" }],
        );
        // Nine repositories are more than the default takes, so a parent outside a task folder gets an error.
        const refused = yield* launches
          .childWorktreeRepositories({ projectId, parentWorktreePath: null })
          .pipe(Effect.flip);
        assert.include(refused.detail, "9 repositories");
        assert.deepEqual(plans, [[{ path: "/repo/r1" }], undefined]);
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect("leaves uncertain Git detection failures to workspace preparation", () =>
  Effect.gen(function* () {
    const harness = makeHarness({
      git: {
        repositoryRoot: () =>
          Effect.fail(
            new GitCommandError({
              operation: "detect-repository",
              command: "git",
              cwd: project.workspaceRoot,
              detail: "Detection failed.",
            }),
          ),
      },
      hasCommit: () => Effect.succeed(true),
    });
    yield* ThreadLaunch.ThreadLaunchService.pipe(
      Effect.flatMap((launches) =>
        launches.checkWorktreeBase({ projectId, workspaceStrategy: worktreeStrategy }),
      ),
      Effect.provide(harness.layer),
    );
  }),
);

it.effect.each([
  { name: "is missing", baseRef: "t3/renamed", startFromOrigin: false, origin: true },
  {
    name: "has no origin to come from",
    baseRef: "t3/renamed",
    startFromOrigin: true,
    origin: false,
  },
  {
    name: "was deleted on its remote",
    baseRef: "origin/development",
    startFromOrigin: true,
    origin: true,
  },
  {
    name: "is a previous checkout there never was",
    baseRef: "-",
    startFromOrigin: false,
    origin: true,
  },
])("refuses a new worktree whose base ref $name", (testCase) =>
  Effect.gen(function* () {
    const harness = makeHarness({
      hasCommit: ({ refName }) => Effect.succeed(refName === "HEAD"),
      fetchWorktreeBaseCommit: () => Effect.succeed(null),
      git: {
        resolveWorktreeBaseRemote: () =>
          Effect.succeed(testCase.origin ? { remoteName: "origin", branchName: "main" } : null),
        hasRefNamed: () => Effect.succeed(false),
      },
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const error = yield* launches
        .checkWorktreeBase({
          projectId,
          workspaceStrategy: {
            type: "worktree",
            baseRef: testCase.baseRef,
            startFromOrigin: testCase.startFromOrigin,
          },
        })
        .pipe(Effect.flip);
      assert.deepInclude(error, {
        _tag: "ThreadLaunchBaseRefError",
        projectId,
        baseRef: testCase.baseRef,
      });
      assert.equal(
        error.message,
        `Base ref "${testCase.baseRef}" does not resolve to a commit in project "Project" (/repo).`,
      );
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("refuses a new worktree whose explicit branch already exists", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "launch-branch-exists-" });
    const cwd = `${directory}/repo`;
    const temporaryBranch = "t3code/0b5e7a1c-3f2d-4e8a-9b6c-1d2e3f4a5b6c";
    yield* fs.makeDirectory(cwd);
    const command = (args: string[]) => git.execute({ operation: "launch-test", cwd, args });
    yield* command(["init", "-b", "main"]);
    yield* command(["config", "user.name", "Test"]);
    yield* command(["config", "user.email", "test@example.test"]);
    yield* command(["commit", "--allow-empty", "-m", "initial"]);
    yield* command(["branch", "feature/idle"]);
    yield* command(["branch", temporaryBranch]);
    // Resolves as `refs/heads/feature/tagged` although no such branch exists.
    yield* command(["tag", "refs/heads/feature/tagged"]);
    yield* command(["worktree", "add", "-b", "feature/taken", `${directory}/taken`]);
    const harness = makeHarness({
      hasCommit: ({ refName }) =>
        command(["rev-parse", "--verify", `${refName}^{commit}`]).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        ),
      git: { listLocalBranchNames: () => git.listLocalBranchNames(cwd) },
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const check = (branch: string, baseRef = "main") =>
        launches
          .checkWorktreeBase({
            projectId,
            workspaceStrategy: { type: "worktree", baseRef, branch },
          })
          .pipe(
            Effect.match({
              onSuccess: () => [branch, "accepted"],
              onFailure: (error) => [branch, error._tag],
            }),
          );
      assert.deepEqual(
        yield* Effect.forEach(
          ["feature/idle", "feature/taken", temporaryBranch, "feature/fresh", "feature/tagged"],
          (branch) => check(branch),
        ),
        [
          ["feature/idle", "ThreadLaunchBranchExistsError"],
          ["feature/taken", "ThreadLaunchBranchExistsError"],
          [temporaryBranch, "ThreadLaunchBranchExistsError"],
          ["feature/fresh", "accepted"],
          ["feature/tagged", "accepted"],
        ],
      );
      // A `:/text` base skips the base check but not the branch check.
      assert.deepEqual(yield* check("feature/taken", ":/initial"), [
        "feature/taken",
        "ThreadLaunchBranchExistsError",
      ]);
    }).pipe(Effect.provide(harness.layer));
  }).pipe(
    Effect.provide(
      GitVcsDriver.layer.pipe(
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "launch-branch-exists-" })),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);

it.effect.each([
  { requested: "werkstatt/baseline", blocking: "werkstatt" },
  { requested: "foo", blocking: "foo/bar" },
])("refuses a new worktree branch $requested that collides with branch $blocking", (testCase) =>
  Effect.gen(function* () {
    const harness = makeHarness({
      hasCommit: () => Effect.succeed(true),
      git: { listLocalBranchNames: () => Effect.succeed(["main", "werkstatt", "foo/bar"]) },
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const workspace = { type: "worktree" as const, baseRef: "main", branch: testCase.requested };
      const commandId = CommandId.make("launch:branch-conflict");
      const check = (branch: string) =>
        launches.checkWorktreeBase({
          commandId,
          projectId,
          workspaceStrategy: { ...workspace, branch },
        });
      yield* check("werkstatt-baseline");
      const error = yield* check(testCase.requested).pipe(Effect.flip);
      assert.deepInclude(error, {
        _tag: "ThreadLaunchBranchConflictError",
        branch: testCase.requested,
        conflictingBranch: testCase.blocking,
      });
      yield* launches.launch(
        launchInput({ command: commandId, thread: "thread:branch-conflict", workspace }),
      );
      yield* check(testCase.requested);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("replays an accepted send after the project disables the instance", () => {
  const harness = makeHarness();
  const layerFiles = ServerConfig.layerTest(process.cwd(), { prefix: "t3-send-retry-" }).pipe(
    Layer.provideMerge(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
  );
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const settings = yield* ServerSettings.ServerSettingsService;
    const created = yield* launches.launch(
      launchInput({
        command: "command:send:retry-setup",
        thread: "thread:send:retry-after-disable",
      }),
    );

    const sendInput = {
      commandId: CommandId.make("command:send:retry-after-disable"),
      projectId,
      threadId: created.threadId,
      messageId: MessageId.make("message:send:retry-after-disable"),
      text: "Hello again",
      attachments: [],
      mode: "auto" as const,
      createdBy: "user" as const,
      creationSource: "web" as const,
    };
    const first = yield* ThreadMessageIntake.sendToThread(sendInput);

    yield* settings.updateSettings({
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [modelSelection.instanceId]: { enabled: false } } },
      },
    });

    const retry = yield* ThreadMessageIntake.sendToThread(sendInput);
    assert.equal(retry.message.id, first.message.id);

    const fresh = yield* ThreadMessageIntake.sendToThread({
      ...sendInput,
      commandId: CommandId.make("command:send:fresh-after-disable"),
      messageId: MessageId.make("message:send:fresh-after-disable"),
    }).pipe(Effect.flip);
    if (fresh._tag !== "ThreadManagementProviderInstanceDisabledError") {
      assert.fail(`expected ThreadManagementProviderInstanceDisabledError, got ${fresh._tag}`);
    }
  }).pipe(Effect.provide(Layer.mergeAll(harness.layer, layerFiles)));
});

it.effect(
  "records creator provenance without an opening message and preserves it when reusing a thread",
  () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const creator = yield* launches.launch(
        launchInput({ command: "creator:create-origin", thread: "creator:origin" }),
      );
      const input = {
        ...launchInput({ command: "creator:create-ordinary", thread: "creator:ordinary" }),
        createdBy: "agent" as const,
        creationSource: "mcp" as const,
        creatorThreadId: creator.threadId,
        groupThread: true as const,
      };
      const launched = yield* launches.launch(input);
      assert.equal(launched.projection.thread.creatorThreadId, creator.threadId);
      assert.equal(launched.projection.thread.creatorGrouping, "grouped");
      assert.equal(launched.projection.messages.length, 0);
      assert.isTrue(launched.projection.thread.groupThread);
      assert.equal(launched.projection.thread.lineage.parentThreadId, null);
      const retry = yield* launches.launch(input);
      assert.equal(retry.projection.thread.creatorThreadId, creator.threadId);
      assert.isTrue(retry.projection.thread.groupThread);
      const reused = yield* launches.launch({
        ...input,
        commandId: CommandId.make("creator:reuse"),
        reuseExistingThread: true,
        creatorThreadId: ThreadId.make("creator:unrelated"),
      });
      assert.equal(reused.projection.thread.creatorThreadId, creator.threadId);
      assert.equal(
        (yield* threads.getThreadShell(launched.threadId))?.creatorThreadId,
        creator.threadId,
      );

      const sent = yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("creator:start-group"),
        threadId: launched.threadId,
        messageId: MessageId.make("creator:first-message"),
        text: "Start work",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const lastEvent = sent.storedEvents.at(-1)?.event;
      if (lastEvent?.type !== "thread.metadata-updated") {
        return assert.fail("Expected the first send to commit the cleared thread state");
      }
      assert.isUndefined(lastEvent.payload.groupThread);
      const used = yield* threads.getThreadProjection(launched.threadId);
      assert.isNotNull(lastEvent.payload.activeProviderThreadId);
      assert.equal(lastEvent.payload.activeProviderThreadId, used.thread.activeProviderThreadId);
      assert.isUndefined((yield* threads.getThreadShell(launched.threadId))?.groupThread);
      assert.isUndefined((yield* launches.launch(input)).projection.thread.groupThread);
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect(
  "launches a user-requested repair through real orchestration and retains its incident link",
  () => {
    const harness = makeHarness({ runSetup: () => Effect.never });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const source = yield* launches.launch(
        launchInput({ command: "repair-source-create", thread: "repair-source" }),
      );
      const incident = {
        threadId: source.threadId,
        runId: RunId.make("failed-run"),
        attemptId: RunAttemptId.make("failed-attempt"),
      };
      let repairThreadId: ThreadId | undefined;
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      const repair = ThreadRecoveryRepair.layer.pipe(
        Layer.provide(ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest))),
        Layer.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            dispatch: threads.dispatch,
            getThreadShell: (id) =>
              threads.getThreadShell(id).pipe(
                Effect.map((shell) =>
                  shell === null || id !== source.threadId
                    ? shell
                    : {
                        ...shell,
                        recovery: {
                          runId: incident.runId,
                          attemptId: incident.attemptId,
                          status: "failed" as const,
                          detail: "The provider completion could not be saved.",
                          updatedAt: shell.updatedAt,
                          ...(repairThreadId === undefined ? {} : { repairThreadId }),
                        },
                      },
                ),
              ),
          }),
        ),
        Layer.provide(
          Layer.mock(ThreadRecovery.ThreadRecoveryService)({
            withRepairableIncident: (identity, effect) =>
              effect((id) =>
                Effect.gen(function* () {
                  repairThreadId = id;
                  yield* receipts.insertIfAbsent({
                    commandId: ThreadRecovery.repairAcceptanceCommandId(id),
                    threadId: id,
                    commandType: "thread.recovery-repair.accept",
                    acceptedAt: source.projection.thread.createdAt,
                    resultSequence: 1,
                    status: "accepted",
                    error: null,
                  });
                }).pipe(
                  Effect.mapError(
                    (cause) =>
                      new ThreadRecovery.ThreadRecoveryError({
                        threadId: identity.threadId,
                        cause,
                      }),
                  ),
                ),
              ),
          }),
        ),
      );
      const result = yield* Effect.gen(function* () {
        const service = yield* ThreadRecoveryRepair.ThreadRecoveryRepairService;
        const first = yield* service.launch(incident);
        assert.deepStrictEqual(yield* service.launch(incident), first);
        return first;
      }).pipe(Effect.provide(repair));
      const projection = yield* threads.getThreadProjection(result.threadId);
      assert.equal(projection.thread.createdBy, "user");
      assert.isUndefined(projection.thread.creatorThreadId);
      assert.isNull(projection.thread.lineage.parentThreadId);
      assert.equal(repairThreadId, result.threadId);
      assert.lengthOf(projection.messages, 1);
      assert.include(projection.messages[0]!.text, `Target thread: ${source.threadId}`);
      assert.include(projection.messages[0]!.text, `Target run: ${incident.runId}`);
      assert.include(projection.messages[0]!.text, `Target attempt: ${incident.attemptId}`);
      assert.lengthOf(projection.runs, 1);
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect(
  "creates a prepared remote destination in the same durable receipt without starting a run",
  () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      const association = {
        parentEnvironmentId: EnvironmentId.make("source-environment"),
        parentThreadId: ThreadId.make("foreign-parent"),
        sourceTaskId: NodeId.make("foreign-task"),
        delegationId: "owned-launch",
        linkSessionId: "peer-session",
        stage: "prepared" as const,
      };
      const input = {
        ...launchInput({ command: "atomic-remote-prepare", thread: "remote-prepared" }),
        linkOrigin: { sessionId: "peer-session", label: "Peer", access: "full-access" as const },
        remoteDelegation: association,
      };
      const launched = yield* launches.launch(input);
      const replay = yield* launches.launch(input);
      assert.equal(replay.threadId, launched.threadId);
      assert.deepEqual(launched.projection.thread.remoteDelegations, [association]);
      assert.deepEqual(launched.projection.runs, []);
      const receipt = yield* receipts.getByCommandId(input.commandId);
      assert.isTrue(Option.isSome(receipt));
      const events = yield* threads
        .streamStoredEventsFrom({ threadId: launched.threadId, afterSequence: 0 })
        .pipe(Stream.take(2), Stream.runCollect);
      assert.deepEqual(
        events.map((stored) => stored.commandId),
        [input.commandId, input.commandId],
      );
      assert.deepEqual(
        events.map((stored) => stored.event.type),
        ["thread.created", "thread.metadata-updated"],
      );
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect.each(["available", "missing", "manual retry", "automatic retry"])(
  "preserves an isolated task's exact worktree base (%s)",
  (base) =>
    withRealGitRepo(({ cwd, worktreePath, command, harness }) =>
      Effect.gen(function* () {
        yield* command(cwd, ["commit", "--allow-empty", "-m", "parent base"]);
        const parentCommit = (yield* command(cwd, ["rev-parse", "HEAD"])).stdout.trim();
        yield* command(cwd, ["commit", "--allow-empty", "-m", "destination root advance"]);
        const destinationCommit = (yield* command(cwd, ["rev-parse", "HEAD"])).stdout.trim();
        const worktreeBaseCommit = base === "available" ? parentCommit : "a".repeat(40);
        const retry = base === "manual retry" || base === "automatic retry";
        const exactFetches: string[] = [];
        const fetchStarted = yield* Deferred.make<string>();
        const releaseFetch = yield* Deferred.make<void>();
        const services = harness({
          git: {
            fetchExactWorktreeBase: ({ commit }) => {
              exactFetches.push(commit);
              const shouldTimeout = retry && exactFetches.length === 1;
              return Deferred.succeed(fetchStarted, commit).pipe(
                Effect.andThen(Deferred.await(releaseFetch)),
                Effect.andThen(shouldTimeout ? Effect.fail(fetchTimeout()) : Effect.void),
              );
            },
          },
        });
        yield* Effect.gen(function* () {
          const launches = yield* ThreadLaunch.ThreadLaunchService;
          const threads = yield* ThreadManagement.ThreadManagementService;
          const selector = {
            parentEnvironmentId: EnvironmentId.make("source-environment"),
            parentThreadId: ThreadId.make("remote-parent"),
            sourceTaskId: NodeId.make("isolated-task"),
            delegationId: "isolated-launch",
          };
          const linkSessionId = "peer-session";
          const launched = yield* launches.launch({
            ...launchInput({ command: "prepare-isolated-task", thread: "remote-isolated" }),
            linkOrigin: { sessionId: linkSessionId, label: "Peer", access: "full-access" },
            remoteDelegation: {
              ...selector,
              linkSessionId,
              stage: "prepared",
              worktreeBaseCommit,
            },
          });
          const { threadId } = launched;
          const commandId = CommandId.make("activate-isolated-task");
          yield* threads.dispatch({
            type: "remote_delegation.activate",
            commandId,
            threadId,
            delegation: selector,
            linkSessionId,
            messageId: MessageId.make("isolated-task-prompt"),
            text: "Run in the isolated checkout.",
          });
          const awaitingWorktree = yield* threads.getThreadProjection(threadId);
          const run = awaitingWorktree.runs[0]!;
          assert.equal(run.status, "preparing");
          assert.deepEqual(run.remoteDelegation, selector);
          assert.deepEqual(run.workspacePreparation, {
            type: "worktree",
            baseRef: worktreeBaseCommit,
            startFromOrigin: false,
          });
          assert.isNull(awaitingWorktree.thread.worktreePath);
          yield* launches.prepareRun({ commandId, threadId, runId: run.id });
          assert.equal(yield* Deferred.await(fetchStarted), worktreeBaseCommit);
          // The peer can return its activation receipt while the destination's
          // durable worktree preparation outlasts T3 Connect's idle limit.
          yield* TestClock.adjust(Duration.seconds(101));
          const stillPreparing = yield* threads.getThreadProjection(threadId);
          assert.equal(stillPreparing.runs[0]?.status, "preparing");
          assert.isNull(stillPreparing.thread.worktreePath);
          yield* Deferred.succeed(releaseFetch, undefined);
          let prepared = yield* preparationSettled(threadId);
          if (retry) {
            const pending = prepared.runs[0]?.workspacePreparationRetry;
            if (pending === undefined)
              return assert.fail("Expected the exact base fetch to time out");
            const afterSequence = yield* threads.getThreadEventSequence(threadId);
            if (base === "manual retry") {
              yield* launches.retryPreparation({
                commandId: CommandId.make("retry-isolated-task"),
                threadId,
                runId: run.id,
              });
            } else {
              yield* TestClock.adjust(Duration.minutes(5));
              yield* launches.retryPreparationAutomatically({
                threadId,
                runId: run.id,
                resetAt: pending.resetAt,
                failureCommandId: pending.failureCommandId,
              });
            }
            prepared = yield* preparationSettledAfter(threadId, afterSequence);
            assert.deepEqual(exactFetches, [worktreeBaseCommit, worktreeBaseCommit]);
          }
          if (base !== "available") {
            assert.equal(prepared.runs[0]?.status, "failed");
            assert.isNull(prepared.thread.worktreePath);
            assert.include(
              preparationFailure(prepared)?.failure.message ?? "",
              "exact worktree base",
            );
            assert.lengthOf(services.createWorktree.mock.calls, 0);
          } else {
            assert.equal(
              prepared.runs[0]?.status,
              "starting",
              preparationFailure(prepared)?.failure.message,
            );
            assert.equal(prepared.thread.worktreePath, worktreePath);
            assert.equal(
              (yield* command(worktreePath, ["rev-parse", "HEAD"])).stdout.trim(),
              parentCommit,
            );
            assert.equal(
              (yield* command(cwd, ["rev-parse", "HEAD"])).stdout.trim(),
              destinationCommit,
            );
          }
        }).pipe(Effect.provide(services.layer));
      }),
    ),
);
