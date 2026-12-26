import * as DocumentText from "../provider/DocumentText.ts";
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
import { ChatAttachmentId, type ChatAttachment } from "@t3tools/contracts/chatAttachment";
import {
  EnvironmentId,
  NodeId,
  CommandId,
  MessageId,
  ProjectId,
  RuntimeRequestId,
  ScheduledTaskId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ComposerContextId } from "@t3tools/contracts/composerContext";
import { GitCommandError } from "@t3tools/contracts/git";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import type { ServerProvider } from "@t3tools/contracts/server";
import { VcsProcessExitError } from "@t3tools/contracts/vcs";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as SqlClient from "effect/sql/SqlClient";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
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
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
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
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const projectId = ProjectId.make("project:launch-test");
const otherProjectId = ProjectId.make("project:launch-other");
const dispatchIntakeCommand = (
  command: Parameters<typeof ThreadMessageIntake.dispatchCommand>[0],
) => ThreadMessageIntake.dispatchCommand(command, { managesProviders: true });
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
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("provider execution is disabled in launch tests"),
} as ProviderAdapter.ProviderAdapter["Service"];

interface HarnessOptions {
  readonly databaseLayer?: NonNullable<
    Parameters<typeof ProviderReplayHarness.layerWithRegistry>[2]
  >["databaseLayer"];
  readonly closeTerminal?: TerminalManager.TerminalManager["Service"]["close"];
  readonly adapters?: ReadonlyArray<ProviderAdapter.ProviderAdapter["Service"]>;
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
  const layerDatabase = options.databaseLayer ?? SqlitePersistence.layerMemory;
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
      finishClone: () => Effect.die("unused"),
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
      topologyRevision: Effect.succeed(0),
    }),
    Layer.mock(GitWorkflow.GitWorkflowService)({
      repositoryRoot: () => Effect.succeed(project.workspaceRoot),
      prepareWorktreeCheckout: () => Effect.succeed(Effect.succeed(null)),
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
        layerOrchestrator,
        layerExternalServices,
        layerReceipts,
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
  const layerTitleRegeneration = Layer.fresh(ThreadTitleRegeneration.layer).pipe(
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
    ).pipe(Layer.provideMerge(NodeCrypto.layer)),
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
        const send = threads.dispatch({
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
        const refused = yield* Effect.flip(send);
        assert.equal(refused._tag, "OrchestratorCommandRejectedError");
        assert.deepEqual(
          (yield* threads.getThreadProjection(launched.threadId)).thread.emptyWorkspacePreparation,
          preparation,
        );
        yield* threads.dispatch({
          type: "prepared-run.acknowledge",
          commandId: CommandId.make(`${commandId}:acknowledge-before-message`),
          threadId: launched.threadId,
          runId: null,
          failureCommandId: preparation.failureCommandId,
        });
        yield* send;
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
      if (outcome === "exhausted") {
        const refused = yield* threads
          .dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`${commandId}:supersede`),
            threadId: launched.threadId,
            messageId: MessageId.make(`${commandId}:supersede`),
            text: "Continue here",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
            dispatchMode: { type: "start_immediately" },
          })
          .pipe(Effect.flip);
        assert.equal(refused._tag, "OrchestratorCommandRejectedError");
        const after = yield* threads.getThreadProjection(launched.threadId);
        assert.deepEqual(
          after.thread.emptyWorkspacePreparation,
          final.thread.emptyWorkspacePreparation,
        );
        assert.isDefined(preparationFailure(after));
        assert.isEmpty(after.runs);
        assert.isEmpty(after.messages);
        yield* launches.retryPreparationAutomatically(retry);
        assert.equal(fetchAttempts.count, 3);
      } else if (outcome === "remote-exhausted" || outcome === "acknowledge") {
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
            // A first message can take ownership once asynchronous setup releases the workspace.
            async: response === "message",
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
          yield* tracker.awaitWorkspaceRelease(launched.threadId);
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

it.effect("finishes an empty worktree launch retried after a server restart", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "empty-worktree-restart-" });
    const databaseLayer = SqlitePersistence.layerFromPath(
      path.join(directory, "statev2.sqlite"),
    ).pipe(Layer.provide(NodeServices.layer));
    const setupStarted = yield* Deferred.make<void>();
    const beforeRestart = makeHarness({
      databaseLayer,
      runSetup: ({ worktreePath }) =>
        Effect.succeed({
          status: "started",
          scriptId: "prepare",
          scriptName: "Prepare",
          scriptCommand: "node setup.cjs",
          terminalId: "prepare-terminal",
          cwd: worktreePath,
          async: false,
          completion: Deferred.succeed(setupStarted, undefined).pipe(Effect.andThen(Effect.never)),
        }),
    });
    const input = {
      ...launchInput({
        command: "command:launch:empty-worktree-restart",
        thread: "thread:launch:empty-worktree-restart",
        workspace: { type: "worktree", baseRef: "main", branch: "feature/restart" },
      }),
      createdBy: "agent" as const,
      creationSource: "mcp" as const,
    };
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      yield* launches.launch(input);
      yield* Deferred.await(setupStarted);
    }).pipe(Effect.provide(beforeRestart.layer));

    const afterRestart = makeHarness({ databaseLayer });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const retry = yield* launches.launch(input);
      assert.equal(retry.threadId, input.threadId);
      yield* tracker.awaitWorkspaceRelease(retry.threadId);
      const { thread } = yield* threads.getThreadProjection(retry.threadId);
      assert.equal(
        thread.worktreePath,
        "/repo-worktrees/feature",
        JSON.stringify({
          claim: thread.emptyWorkspacePreparationClaim,
          failure: thread.emptyWorkspacePreparation,
        }),
      );
    }).pipe(Effect.provide(afterRestart.layer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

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
        ...launches,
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
    const file = {
      type: "file" as const,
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
    const sendAttachments = yield* ThreadMessageIntake.makeAttachmentSender;
    const send = sendAttachments({
      retryable: true,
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
    const acceptedFiles = yield* claimedFiles;
    assert.equal(acceptedFiles.length, 4);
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

    // Another client can close a question or delete the thread while the file uploads.
    yield* dispatchIntakeCommand({
      type: "runtime-request.respond",
      commandId: CommandId.make("intake-late-answer"),
      threadId: input.threadId,
      requestId: RuntimeRequestId.make("closed-question"),
      answers: { q: ["See file"] },
      attachmentsByQuestionId: { q: [file] },
    }).pipe(Effect.flip);
    yield* threads.dispatch({
      type: "thread.delete",
      commandId: CommandId.make("intake-delete"),
      threadId: input.threadId,
    });
    yield* dispatchIntakeCommand({
      type: "message.dispatch",
      commandId: CommandId.make("intake-late-send"),
      threadId: input.threadId,
      messageId: MessageId.make("intake-late"),
      text: "See file",
      attachments: [file],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "user",
      creationSource: "web",
    }).pipe(Effect.flip);
    assert.sameMembers(yield* claimedFiles, acceptedFiles);
    assert.deepEqual(yield* fs.readFile(filePath), new Uint8Array([5, 6, 7, 8]));
  }).pipe(Effect.provide(Layer.mergeAll(harness.layer, layerFiles)));
});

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
      yield* tracker.stream({ threadId: launched.threadId }).pipe(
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
