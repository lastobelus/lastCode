import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { observeDependencyActivity } from "@t3tools/shared/dependencyActivity";
import {
  createGeneratedBuildStage,
  generatedBuildActivity,
  observeLegacyBuild,
  recordGeneratedBuildUse,
} from "@t3tools/shared/generatedBuildOwnership";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import type * as Digest from "effect/crypto/Digest";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Path from "effect/Path";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
import * as Sqlite from "./persistence/Sqlite.ts";
import { checkpointRefForScopeOrdinal } from "./orchestration-v2/CheckpointService.ts";
import * as SqlError from "effect/sql/SqlError";
import {
  CheckpointScopeId,
  EnvironmentId,
  EventId,
  ProjectId,
  ProviderSessionId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { GitCommandError } from "@t3tools/contracts/git";
import {
  OrchestrationV2AppThreadJson,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderSessionJson,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  DEFAULT_SERVER_SETTINGS,
  StorageCleanupReport,
  type ServerSettings,
  type WorktreeKeepWhen,
  type StorageCleanupSettings,
} from "@t3tools/contracts/settings";
import type { TerminalSummary } from "@t3tools/contracts/terminal";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { ServerEnvironmentIdentity } from "./environment/ServerEnvironment.ts";
import * as ServerConfig from "./config.ts";
import * as StorageCleanup from "./storageCleanup.ts";
import { BACKUP_RETRY_DELAY, TimeMachineBackupStatus } from "./storageCleanupSchedule.ts";
import * as CheckpointCaptureIndex from "./vcs/checkpointCaptureIndex.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import * as TaskFolders from "./workspace/TaskFolders.ts";
import { approveLayoutCommands, layerTaskFoldersWithGit } from "./workspace/TaskFolders.testkit.ts";
import * as VcsProcess from "./vcs/VcsProcess.ts";
import * as PreviewHosting from "./preview/Hosting.ts";
import * as ProviderSessionManager from "./orchestration-v2/ProviderSessionManager.ts";
import * as GitManager from "./git/GitManager.ts";
import * as GitWorkflowService from "./git/GitWorkflowService.ts";
import * as Settings from "./serverSettings.ts";
import * as PendingSettleScripts from "./orchestration-v2/PendingSettleScripts.ts";
import * as ThreadCommandExecutor from "./orchestration-v2/ThreadCommandExecutor.ts";
import * as ProjectionStore from "./orchestration-v2/ProjectionStore.ts";
import * as WorktreeCleanup from "./orchestration-v2/WorktreeCleanupService.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as Orchestrator from "./orchestration-v2/Orchestrator.ts";
import * as ThreadManagement from "./orchestration-v2/ThreadManagementService.ts";
import * as TerminalManager from "./terminal/Manager.ts";
import { ServerActivation } from "./serverActivation.ts";
import { withTurnStartLease } from "./workspace/workspaceLease.ts";
import { afterAll, describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Inject native deletion failures and verify the allocated-byte estimate.
import * as NodeFSP from "node:fs/promises";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- The suite owns the pristine repository until its final cleanup.
import * as NodeFS from "node:fs";
import * as GeneratedDependencies from "./workspace/GeneratedDependencies.ts";
import * as DependencyMounts from "./workspace/DependencyMounts.ts";
import * as WorktreeConsumers from "./workspace/WorktreeConsumers.ts";
import * as SuspensionTestkit from "./workspace/WorktreeSuspension.testkit.ts";
import * as SuspensionRegistry from "./workspace/WorktreeSuspensionRegistry.ts";
import * as Suspension from "./workspace/WorktreeSuspension.ts";
import * as Acquisition from "./workspace/WorkspaceAcquisition.ts";
import * as WorkspaceLifecycle from "./workspace/WorkspaceLifecycle.ts";
import * as CommandReceipts from "./orchestration-v2/CommandReceiptStore.ts";
import * as ManagedFolders from "./project/ManagedProjectFolders.ts";
import { withProjectRootLease } from "./workspace/projectRootLease.ts";
import * as DateTime from "effect/DateTime";
import {
  storageCleanupDeletedActivityAt,
  storageCleanupPullRequestMerged,
  storageCleanupThreadIdle,
} from "./storageCleanup.ts";
import { CodexProviderCapabilities } from "./orchestration-v2/Adapters/CodexAdapterSupport.ts";

vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof NodeFSP>();
  return { ...original, rm: vi.fn(original.rm) };
});

const NOW_MS = Date.parse("2026-06-10T12:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1_000;
const decodeCleanupReport = Schema.decodeSync(StorageCleanupReport);
const decodeFullThread = Schema.decodeUnknownSync(OrchestrationV2AppThreadJson);
const encodeFullThread = Schema.encodeSync(Schema.fromJsonString(OrchestrationV2AppThreadJson));
const encodeCleanupReport = Schema.encodeSync(StorageCleanupReport);
const decodeLegacyCleanupReport = Schema.decodeUnknownSync(
  Schema.Struct({
    ...StorageCleanupReport.fields,
    entries: Schema.Array(
      Schema.Struct({
        kind: Schema.Literals(["worktree", "browser-artifacts", "logs"]),
        outcome: Schema.Literals(["removed", "kept", "failed"]),
        reason: Schema.String,
        path: Schema.NullOr(Schema.String),
        threadId: Schema.NullOr(ThreadId),
        threadTitle: Schema.NullOr(Schema.String),
        bytes: Schema.NullOr(Schema.Number),
        files: Schema.NullOr(Schema.Number),
      }),
    ),
  }),
);
const decodeHistoricalReport = Schema.decodeSync(
  Schema.Struct({
    trigger: Schema.Literals(["automatic", "manual"]),
    startedAt: Schema.String,
    finishedAt: Schema.String,
    entries: Schema.Array(
      Schema.Struct({
        kind: Schema.Literals(["worktree", "browser-artifacts", "logs"]),
        outcome: Schema.Literals(["removed", "kept", "failed"]),
        reason: Schema.String,
        path: Schema.NullOr(Schema.String),
        threadId: Schema.NullOr(Schema.String),
        threadTitle: Schema.NullOr(Schema.String),
      }),
    ),
    counts: Schema.Struct({ removed: Schema.Number, kept: Schema.Number, failed: Schema.Number }),
    omittedCount: Schema.Number,
  }),
);

function at(offsetMs: number): DateTime.Utc {
  return DateTime.makeUnsafe(NOW_MS + offsetMs);
}

function shell(overrides: Partial<OrchestrationV2ThreadShell> = {}): OrchestrationV2ThreadShell {
  return {
    id: ThreadId.make("thread-1"),
    projectId: ProjectId.make("project-1"),
    title: "Thread",
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      rootThreadId: ThreadId.make("thread-1"),
      parentThreadId: null,
      relationshipToParent: null,
    },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    activeRunId: null,
    latestVisibleMessage: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    lastVisitedAt: null,
    deletedAt: null,
    branch: null,
    linkedPullRequest: null,
    status: "idle",
    activityRunStatus: null,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    latestRunId: null,
    latestRunRequestedAt: null,
    latestRunStartedAt: null,
    latestRunCompletedAt: null,
    latestUserMessageAt: null,
    createdAt: at(-30 * DAY_MS),
    updatedAt: at(-10 * DAY_MS),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    ...overrides,
  };
}

describe("V2 storage cleanup eligibility", () => {
  const candidate = () => shell({ branch: "feature", worktreePath: "/worktrees/feature" });

  it("allows an idle worktree and rejects the project checkout", () => {
    expect(storageCleanupThreadIdle(candidate(), NOW_MS, DEFAULT_SERVER_SETTINGS)).toBe(true);
    expect(storageCleanupThreadIdle(shell(), NOW_MS, DEFAULT_SERVER_SETTINGS)).toBe(false);
  });

  it.each(["running"] as const)("retains a worktree while its thread is %s", (status) => {
    expect(
      storageCleanupThreadIdle(candidateWithStatus(status), NOW_MS, DEFAULT_SERVER_SETTINGS),
    ).toBe(false);
  });

  it.each(["completed"] as const)("retains %s while background work is pending", (status) => {
    expect(
      storageCleanupThreadIdle(
        {
          ...candidateWithStatus(status),
          pendingBackgroundTasks: [{ taskId: "task-1", kind: "command" }],
        },
        NOW_MS,
        DEFAULT_SERVER_SETTINGS,
      ),
    ).toBe(false);
  });

  it.each(["completed"] as const)("retains %s while a runtime request is pending", (status) => {
    expect(
      storageCleanupThreadIdle(
        {
          ...candidateWithStatus(status),
          pendingRuntimeRequest: {
            id: RuntimeRequestId.make("request-1"),
            kind: "command",
            createdAt: at(0),
          },
        },
        NOW_MS,
        DEFAULT_SERVER_SETTINGS,
      ),
    ).toBe(false);
  });

  it("retains an active run even if the shell status is idle", () => {
    expect(
      storageCleanupThreadIdle(
        { ...candidate(), activeRunId: RunId.make("run") },
        NOW_MS,
        DEFAULT_SERVER_SETTINGS,
      ),
    ).toBe(false);
  });

  it("retains a queued prompt before the new run has been projected", () => {
    expect(
      storageCleanupThreadIdle(
        { ...candidate(), latestUserMessageAt: at(-1_000) },
        NOW_MS,
        DEFAULT_SERVER_SETTINGS,
      ),
    ).toBe(false);
  });

  it.each([
    { name: "snoozed until a future reset", snooze: true, resetIn: DAY_MS, idle: false },
    { name: "set to auto-resume", autoResume: true, resetIn: DAY_MS, idle: false },
    { name: "with recovery turned off", resetIn: DAY_MS, idle: true },
    { name: "auto-resuming after the reset", autoResume: true, resetIn: -1_000, idle: false },
    { name: "snoozed past its reset", snooze: true, resetIn: -1_000, idle: true },
    {
      name: "settled with an auto-resume pending",
      autoResume: true,
      settled: true,
      resetIn: -1_000,
      idle: true,
    },
    { name: "not yet armed by the recovery worker", armed: false, resetIn: DAY_MS, idle: false },
    {
      name: "not yet armed, auto-resume after reset",
      armed: false,
      autoResumeSetting: true,
      resetIn: -1_000,
      idle: false,
    },
    {
      name: "never armed because its reset is days overdue",
      armed: false,
      autoResumeSetting: true,
      resetIn: -5 * DAY_MS,
      idle: true,
    },
    {
      name: "not armed with recovery settings off",
      armed: false,
      settingsOff: true,
      resetIn: DAY_MS,
      idle: true,
    },
    ...(["missing", "expired"] as const).flatMap((providerReset) => [
      {
        name: `with the provider reset ${providerReset} and an armed retry`,
        providerReset,
        autoResume: true,
        resetIn: 120_000,
        idle: false,
      },
      {
        name: `with the provider reset ${providerReset} and a cancelled retry`,
        providerReset,
        resetIn: 120_000,
        idle: true,
      },
    ]),
  ])(
    "treats a usage-limited thread $name as idle: $idle",
    ({
      autoResume = false,
      snooze = false,
      armed = true,
      autoResumeSetting = false,
      settled,
      settingsOff,
      providerReset,
      resetIn,
      idle,
    }: {
      autoResume?: boolean;
      snooze?: boolean;
      armed?: boolean;
      autoResumeSetting?: boolean;
      settled?: boolean;
      settingsOff?: boolean;
      providerReset?: "missing" | "expired";
      resetIn: number;
      idle: boolean;
    }) => {
      const runId = RunId.make("run-1");
      const resetAt = DateTime.formatIso(at(resetIn));
      expect(
        storageCleanupThreadIdle(
          {
            ...candidateWithStatus("failed"),
            latestRunId: runId,
            lastErrorClass: "usage_limit",
            usageLimitResetAt:
              providerReset === "missing"
                ? null
                : providerReset === "expired"
                  ? DateTime.formatIso(at(-11 * DAY_MS))
                  : resetAt,
            settledOverride: settled ? "settled" : null,
            limitRecovery: armed ? { runId, resetAt, autoResume, snooze } : null,
          },
          NOW_MS,
          { autoResumeLimitedThreads: autoResumeSetting, snoozeLimitedThreads: !settingsOff },
        ),
      ).toBe(idle);
    },
  );

  it("uses deletion and later durable events as the deleted-thread inactivity boundary", () => {
    const thread = { deletedAt: at(-10 * DAY_MS), updatedAt: at(-12 * DAY_MS) };
    expect(storageCleanupDeletedActivityAt(thread, null)).toBe(NOW_MS - 10 * DAY_MS);
    expect(storageCleanupDeletedActivityAt(thread, DateTime.formatIso(at(-DAY_MS)))).toBe(
      NOW_MS - DAY_MS,
    );
    expect(storageCleanupDeletedActivityAt({ ...thread, deletedAt: null }, null)).toBeNull();
    expect(storageCleanupDeletedActivityAt(thread, "invalid")).toBeNull();
  });

  function candidateWithStatus(status: OrchestrationV2ThreadShell["status"]) {
    return { ...candidate(), status };
  }
});

describe("merged pull request cleanup", () => {
  const HEAD_SHA = "a".repeat(40);
  const integrated = {
    branch: "feature",
    defaultBranch: "main",
    headSha: HEAD_SHA,
    integrated: true,
  };
  const squashed = { ...integrated, integrated: false };
  const pullRequest = (
    overrides: Partial<NonNullable<Parameters<typeof storageCleanupPullRequestMerged>[0]>> = {},
  ) => ({
    state: "merged" as const,
    headRef: "feature",
    baseRef: "main",
    headSha: HEAD_SHA,
    ...overrides,
  });

  it("removes a worktree whose head reached the default branch through a merged pull request", () => {
    expect(storageCleanupPullRequestMerged(pullRequest({ headSha: null }), integrated)).toBe(true);
  });

  it("removes a squash-merged worktree when the pull request names its exact head", () => {
    expect(storageCleanupPullRequestMerged(pullRequest(), squashed)).toBe(true);
  });

  it("removes a squash-merged fork pull request T3 checked out under its own branch name", () => {
    expect(
      storageCleanupPullRequestMerged(pullRequest({ headRef: "contributor/fix" }), {
        ...squashed,
        branch: "t3code/pr-7/contributor/fix",
        checkedOut: true,
      }),
    ).toBe(true);
  });

  it.each([
    ["has a later commit than the merged head", { headSha: "c".repeat(40) }],
    ["was merged into a release branch", { baseRef: "release" }],
    ["belongs to a different branch", { headRef: "other" }],
    ["is still open", { state: "open" }],
  ] as const)("keeps a squash worktree whose pull request %s", (_name, overrides) => {
    expect(storageCleanupPullRequestMerged(pullRequest(overrides), squashed)).toBe(false);
  });

  it("keeps a worktree with no pull request, or one that is not merged", () => {
    expect(storageCleanupPullRequestMerged(null, squashed)).toBe(false);
    expect(storageCleanupPullRequestMerged(null, integrated)).toBe(false);
    expect(storageCleanupPullRequestMerged(pullRequest({ state: "open" }), integrated)).toBe(false);
  });
});

const allocatedBytes = (fs: FileSystem.FileSystem, file: string) =>
  fs.stat(file).pipe(
    Effect.map((stat) =>
      Option.getOrElse(
        Option.map(stat.blocks, (blocks) => Number(blocks) * 512),
        () => Number(stat.size),
      ),
    ),
  );

const projectShells = (roots: ReadonlyArray<string>) =>
  roots.map((workspaceRoot, index) => ({
    id: ProjectId.make(`project-${index + 1}`),
    workspaceRoot,
  }));

let repositoryTemplate: string | undefined;

afterAll(() => {
  if (repositoryTemplate) NodeFS.rmSync(repositoryTemplate, { recursive: true, force: true });
});

const cleanupFixture = (
  storageCleanup: StorageCleanupSettings = {
    ...DEFAULT_SERVER_SETTINGS.storageCleanup,
    worktreeAfterDays: 8,
    worktreeOnDelete: true,
  },
  eventSql?: SqlClient.SqlClient,
  logsDir?: string,
  registry?: SuspensionRegistry.WorktreeSuspensionRegistry["Service"],
  // Most tests exercise the sweep itself, so they start it on activation.
  firstSweepDelay: Duration.Duration | null = Duration.zero,
  realSuspension = false,
  worktreeDevHome = false,
  sqlOverride?: SqlClient.SqlClient | { readonly orphanPaths: SqlClient.SqlClient },
  projectionOverride?: Pick<
    ProjectionStore.ProjectionStoreV2["Service"],
    "getShellSnapshot" | "getThreadShell"
  > &
    Partial<Pick<ProjectionStore.ProjectionStoreV2["Service"], "getThreadWorktreePaths">>,
) =>
  Effect.gen(function* () {
    const fixtureNow = yield* Clock.currentTimeMillis;
    const fs = yield* FileSystem.FileSystem;
    const initialConfig = yield* ServerConfig.ServerConfig;
    // macOS temporary directories can be reached through /var's symlink. Use
    // canonical roots so these tests exercise cleanup rather than its link guard.
    const fixtureRoot = yield* fs.makeTempDirectory({
      directory: yield* fs.realPath(initialConfig.baseDir),
      prefix: "fixture-",
    });
    const baseDir = worktreeDevHome ? `${fixtureRoot}/.t3` : fixtureRoot;
    if (worktreeDevHome) {
      yield* fs.writeFileString(`${fixtureRoot}/.git`, "gitdir: /repo/.git/worktrees/dev\n");
      yield* fs.makeDirectory(baseDir);
    }
    const config = {
      ...initialConfig,
      baseDir,
      ...(yield* ServerConfig.deriveServerPaths(baseDir, undefined)),
      ...(logsDir === undefined ? {} : { logsDir }),
    };
    yield* fs.makeDirectory(config.logsDir, { recursive: true });
    const git = yield* GitVcsDriver.GitVcsDriver;
    const repo = yield* fs
      .makeTempDirectoryScoped({ prefix: "cleanup-repo-" })
      .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
    // GitCommandError keeps stderr out of its message; a setup step that fails names Git's reason.
    const command = (cwd: string, args: string[]) =>
      git.execute({ operation: "cleanup-test", cwd, args, allowNonZeroExit: true }).pipe(
        Effect.filterOrFail(
          (result) => result.exitCode === 0,
          (result) =>
            new GitCommandError({
              operation: "cleanup-test",
              command: `git ${args.join(" ")}`,
              cwd,
              detail: `exit ${result.exitCode}: ${result.stderr}`,
            }),
        ),
      );
    if (!repositoryTemplate) {
      const template = yield* fs.makeTempDirectory({ prefix: "cleanup-repo-template-" });
      yield* Effect.gen(function* () {
        yield* command(template, ["init", "-b", "main"]);
        yield* fs.writeFileString(
          `${template}/.git/config`,
          "\n[user]\n\temail = cleanup@example.test\n\tname = Cleanup test\n[core]\n\texcludesFile = /dev/null\n\thooksPath = /dev/null\n",
          { flag: "a" },
        );
        yield* fs.writeFileString(`${template}/tracked.txt`, "original\n");
        yield* fs.writeFileString(
          `${template}/.gitignore`,
          ".env\ndist/\nnode_modules/\n.t3/\ntarget/\n",
        );
        yield* command(template, ["add", "."]);
        yield* command(template, ["commit", "-m", "initial"]);
      }).pipe(
        Effect.onError(() =>
          fs.remove(template, { recursive: true, force: true }).pipe(Effect.orDie),
        ),
      );
      repositoryTemplate = template;
    }
    yield* fs.copy(repositoryTemplate, repo);
    const globalExcludes = `${baseDir}/empty-global-excludes`;
    yield* fs.writeFileString(globalExcludes, "");
    yield* command(repo, ["config", "core.excludesFile", globalExcludes]);
    yield* fs.makeDirectory(config.worktreesDir, { recursive: true });
    let worktree = `${config.worktreesDir}/feature`;
    yield* command(repo, ["worktree", "add", "-b", "feature", worktree]);
    const seedAgedDependencyUse = Effect.gen(function* () {
      const location = yield* command(worktree, ["rev-parse", "--absolute-git-dir"]);
      yield* Effect.sync(() =>
        observeDependencyActivity(location.stdout.trim(), worktree, NOW_MS - 30 * DAY_MS, true),
      );
    });
    let settings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      storageCleanup,
    };
    let threads = [shell({ branch: "feature", worktreePath: worktree })];
    let deletedThreads: OrchestrationV2ThreadShell[] = [];
    const findProjectedThread = (threadId: ThreadId) =>
      Effect.sync(
        () => [...threads, ...deletedThreads].find((thread) => thread.id === threadId) ?? null,
      );
    let storedWorktreePaths = [worktree];
    let historicalOwners: Array<{
      threadId: string;
      projectId: string;
      branch: string | null;
      worktreePath: string | null;
    }> = [];
    let failHistoricalOwners = false;
    let projectRoots: Array<{ id: ProjectId; workspaceRoot: string; deletedAt?: DateTime.Utc }> = [
      { id: ProjectId.make("project-1"), workspaceRoot: repo },
    ];
    const activeProjectRoots = () =>
      projectRoots.filter((project) => project.deletedAt === undefined);
    let editBeforeRemoval = false;
    let pendingSettleThreadIds: ReadonlyArray<string> = [];
    let beforeWorktreeRemoval: Effect.Effect<void> | null = null;
    let onDependencyInspection: (() => void) | null = null;
    let onWorktreeInventory: (() => void) | null = null;
    let worktreeInventoryCalls = 0;
    let failManagedRootCanonicalization = false;
    let failNextGitInventory = false;
    let inventoryIdentityMode:
      | "command-error"
      | "malformed"
      | "missing-git-dir"
      | "not-git"
      | null = null;
    let failProjectInventory = false;
    const activation = yield* Deferred.make<void>();
    let failDependencyRead = false;
    let failWorktreeRead = false;
    let failEligibilityRevalidation = false;
    let deletedDependencyRows: Array<{
      payload_json: string;
      workspaceRoot: string;
      latestEventAt: string | null;
    }> = [];
    let openSessionCwd: string | null = null;
    let sessionLive = true;
    let sessionLiveChecks = 0;
    let runtimeOnlySession = false;
    let onLiveCheck: Effect.Effect<void> = Effect.void;
    let outboxStatus: string | null = null;
    let scheduledThreadIds: string[] = [];
    let branchPullRequests: Record<string, GitManager.GitBranchPullRequest> = {};
    let duringPullRequestLookup: (cwd: string) => Effect.Effect<unknown> = () => Effect.void;
    let unpersistedWorkspace: { cwd: string; threadIds: ThreadId[] } | null = null;
    let sessionStatus: OrchestrationV2ProviderSessionJson["status"] = "ready";
    let sessionBindings: ThreadId[] = [];
    let providerEventSequence = 0;
    let onSessionLiveRead: (() => void) | null = null;
    let fullStatusCalls = 0;
    let statusCommands = 0;
    let unscopedRefReads = 0;
    let staleProofs = 0;
    let rejectMetadataUpdates = false;
    const metadataCommands: Array<
      Parameters<Orchestrator.OrchestratorV2["Service"]["dispatch"]>[0]
    > = [];
    const dispatchMetadata = Effect.fn("test.storageCleanup.dispatchMetadata")(function* (
      command: OrchestrationV2ServerCommand,
    ) {
      metadataCommands.push(command);
      if (command.type !== "thread.metadata.update") throw new Error("Unexpected cleanup command");
      const owner = threads.find((thread) => thread.id === command.threadId);
      if (
        rejectMetadataUpdates ||
        owner === undefined ||
        owner.branch !== command.expectedBranch ||
        owner.worktreePath !== command.expectedWorktreePath ||
        (command.expectedProjectId !== undefined && owner.projectId !== command.expectedProjectId)
      )
        return yield* new Orchestrator.OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "Owner changed",
        });
      threads = threads.map((thread) =>
        thread.id === command.threadId ? { ...thread, branch: command.branch ?? null } : thread,
      );
      return { sequence: 0, storedEvents: [] };
    });
    const prLookups: string[] = [];
    let mergedPrHead: string | null = null;
    let gitInspections = 0;
    const worktreeListCalls: Array<{
      cwd: string;
      include: ((worktree: string) => boolean) | undefined;
    }> = [];
    let snapshotReads = 0;
    let terminals: TerminalSummary[] = [];
    const upsertTerminal = (terminal: TerminalSummary) =>
      Effect.sync(() => {
        terminals = [
          ...terminals.filter(
            (entry) =>
              entry.threadId !== terminal.threadId || entry.terminalId !== terminal.terminalId,
          ),
          terminal,
        ];
      });
    let taskFolders: Pick<TaskFolders.TaskFolders["Service"], "find" | "remove"> = {
      find: () => Effect.succeed(null),
      remove: () => Effect.succeed({ removed: [], kept: [] }),
    };
    let events: Stream.Stream<OrchestrationV2DomainEvent> = Stream.empty;
    const threadCommands = yield* ThreadCommandExecutor.make;
    let previewPaths: ReadonlyArray<string> = [];
    let ownershipRevision = 0;
    let suspensionSweeps = 0;
    let dependencyInspectionHook: Effect.Effect<void> | null = null;
    let dependencyInspectionOperation = "GeneratedDependencies.inspect";
    const resourceGitCalls: Array<{ operation: string; cwd: string }> = [];
    const unavailableDependencyRoots = new Set<string>();
    const savedWorkspaceProtection = new Map<string, string | "unavailable">();
    const protectionResult = (reason: string) =>
      reason === "unavailable"
        ? Effect.fail(new SuspensionRegistry.SuspensionRegistryError({ operation: "read" }))
        : Effect.succeed(reason);
    let onScratchBoundary: ((phase: string) => void) | undefined;
    const settingsChanges = yield* Queue.unbounded<{
      settings: typeof settings;
      handled: Deferred.Deferred<void>;
    }>();
    const suspensionTestkit = SuspensionTestkit.layerWith(
      (workspacePath, resource) =>
        Effect.suspend(() => {
          const reason = savedWorkspaceProtection.get(workspacePath);
          return reason === undefined
            ? (registry?.automaticProtection(workspacePath, resource) ?? Effect.succeed(null))
            : protectionResult(reason);
        }),
      Effect.sync(() => {
        suspensionSweeps++;
      }),
      {
        unverifiedUse: () => Effect.succeed(null),
        ...registry,
        snapshotWorktreeProtection: (
          registry?.snapshotWorktreeProtection ?? Effect.succeed(() => Effect.succeed(null))
        ).pipe(
          Effect.map((protect) => {
            const snapshot = new Map(savedWorkspaceProtection);
            return (workspacePath: string, resource?: "worktree" | "dependencies") => {
              const reason = snapshot.get(workspacePath);
              return reason === undefined
                ? protect(workspacePath, resource)
                : protectionResult(reason);
            };
          }),
        ),
      },
    );
    const scratchServices = StorageCleanup.layer.pipe(
      Layer.provideMerge(
        Layer.effect(
          Suspension.WorktreeSuspension,
          Suspension.makeWithStoreOptions({
            onBoundary: async (phase) => onScratchBoundary?.(phase),
          }),
        ).pipe(
          Layer.provideMerge(SuspensionRegistry.layer),
          Layer.provide(
            Layer.succeed(ServerEnvironmentIdentity, {
              getEnvironmentId: Effect.succeed(EnvironmentId.make("test-environment")),
            }),
          ),
          Layer.provideMerge(Acquisition.layer),
          Layer.provide(WorkspaceLifecycle.layer),
          Layer.provide(
            Layer.mock(ManagedFolders.ManagedProjectFolders)({
              namedProjectsRoot: `${config.baseDir}/projects`,
            }),
          ),
          Layer.provide(Layer.mock(CommandReceipts.CommandReceiptStoreV2)({})),
        ),
      ),
    );
    const services: Layer.Layer<
      Layer.Success<typeof scratchServices>,
      Layer.Error<typeof scratchServices>,
      Layer.Services<typeof scratchServices>
    > = realSuspension
      ? scratchServices
      : StorageCleanup.layer.pipe(
          Layer.provideMerge(suspensionTestkit),
          Layer.provideMerge(Acquisition.layer),
        );
    const context = yield* Layer.build(services).pipe(
      Effect.provide(
        Layer.merge(
          suspensionTestkit,
          Layer.mock(WorktreeCleanup.WorktreeCleanupService)({
            historicalWorktreeOwners: Effect.suspend(() =>
              failHistoricalOwners
                ? Effect.fail(
                    new WorktreeCleanup.WorktreeCleanupError({
                      threadId: ThreadId.make("cleanup-owner-scan"),
                      cause: new Error("Historical owner inventory unavailable"),
                    }),
                  )
                : Effect.succeed(historicalOwners),
            ),
          }),
        ),
      ),
      Effect.provideService(ServerConfig.ServerConfig, config),
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        realPath: (target: string) =>
          failManagedRootCanonicalization && target === config.worktreesDir
            ? fs.realPath(`${target}/unavailable-canonicalization-fixture`)
            : fs.realPath(target),
      }),
      Effect.provideService(GitVcsDriver.GitVcsDriver, {
        ...git,
        execute: (input) =>
          Effect.gen(function* () {
            if (input.args[0] === "status") statusCommands++;
            if (
              input.operation === "StorageCleanup.staleBranches" &&
              input.args.includes("--contains")
            )
              staleProofs++;
            if (
              input.operation === "StorageCleanup.staleBranches" &&
              input.args[0] === "for-each-ref" &&
              input.args.length === 2
            )
              unscopedRefReads++;
            // Repository inventories are independent of checkout eligibility checks.
            if (
              ![
                "StorageCleanup.inventoryRepository",
                "StorageCleanup.projectRepository",
                "StorageCleanup.registeredDependencies",
              ].includes(input.operation)
            )
              gitInspections++;
            if (
              input.operation.startsWith("GeneratedDependencies.") ||
              input.operation === "GeneratedBuilds.recognize"
            )
              resourceGitCalls.push({ operation: input.operation, cwd: input.cwd });
            if (
              input.operation === "GeneratedDependencies.observe" &&
              unavailableDependencyRoots.has(input.cwd)
            )
              return yield* new GitCommandError({
                operation: input.operation,
                command: "git rev-parse",
                cwd: input.cwd,
                detail: "Fixture dependency observation unavailable",
              });
            if (
              input.operation === dependencyInspectionOperation &&
              dependencyInspectionHook !== null
            ) {
              const hook = dependencyInspectionHook;
              dependencyInspectionHook = null;
              yield* hook;
            }
            // Inject files after cleanup's inspections; inventory also uses --porcelain.
            if (
              editBeforeRemoval &&
              input.operation === "StorageCleanup.cleanupGit" &&
              input.args.includes("--porcelain")
            ) {
              editBeforeRemoval = false;
              yield* fs.writeFileString(`${worktree}/notes.txt`, "untracked\n");
              yield* fs.writeFileString(`${worktree}/.env`, "ignored\n");
              yield* fs.writeFileString(`${worktree}/tracked.txt`, "late edit\n");
            }
            if (
              beforeWorktreeRemoval !== null &&
              input.operation === "StorageCleanup.cleanupGit" &&
              input.args.includes("remove")
            ) {
              const hook = beforeWorktreeRemoval;
              beforeWorktreeRemoval = null;
              yield* hook;
            }
            if (input.operation === "GeneratedDependencies.inspect" && onDependencyInspection) {
              const callback = onDependencyInspection;
              onDependencyInspection = null;
              callback();
            }
            if (input.operation === "StorageCleanup.inventoryRepository" && inventoryIdentityMode) {
              const mode = inventoryIdentityMode;
              inventoryIdentityMode = null;
              if (mode === "command-error")
                return yield* new GitCommandError({
                  operation: input.operation,
                  command: "git rev-parse --git-common-dir",
                  cwd: input.cwd,
                  detail: "Fixture Git identity execution failure",
                });
              if (mode === "malformed")
                return {
                  exitCode: 0,
                  stdout: "",
                  stderr: "",
                  stdoutTruncated: false,
                  stderrTruncated: false,
                };
              if (mode === "missing-git-dir")
                return {
                  exitCode: 0,
                  stdout: "missing-git-dir",
                  stderr: "",
                  stdoutTruncated: false,
                  stderrTruncated: false,
                };
              if (mode === "not-git")
                return {
                  exitCode: 128,
                  stdout: "",
                  stderr: "fatal: not a git repository (or any parent up to mount point)",
                  stdoutTruncated: false,
                  stderrTruncated: false,
                };
            }
            return yield* git.execute(input);
          }),
        statusDetailsLocal: (...args) => {
          fullStatusCalls++;
          return git.statusDetailsLocal(...args);
        },
        listWorktreePaths: (cwd, include) => {
          worktreeListCalls.push({ cwd, include });
          const inventory = failNextGitInventory
            ? Effect.sync(() => {
                failNextGitInventory = false;
              }).pipe(
                Effect.flatMap(() =>
                  Effect.fail(
                    new GitCommandError({
                      operation: "listWorktreePaths",
                      command: "git worktree list",
                      cwd,
                      detail: "Fixture Git inventory failure",
                    }),
                  ),
                ),
              )
            : git.listWorktreePaths(cwd, include);
          return inventory.pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                worktreeInventoryCalls++;
                const callback = onWorktreeInventory;
                onWorktreeInventory = null;
                callback?.();
              }),
            ),
          );
        },
      }),
      Effect.provideService(Settings.ServerSettingsService, {
        getSettings: Effect.sync(() => settings),
        subscribeChanges: Effect.succeed(
          Stream.fromQueue(settingsChanges).pipe(
            Stream.flatMap(({ settings, handled }) =>
              Stream.make(settings).pipe(
                Stream.concat(
                  Stream.fromEffect(Deferred.succeed(handled, undefined)).pipe(Stream.drain),
                ),
              ),
            ),
          ),
        ),
      } as unknown as Settings.ServerSettingsService["Service"]),
      Effect.provideService(ProjectStore.ProjectStoreV2, {
        get: (id: ProjectId) =>
          Effect.sync(() =>
            Option.map(
              Option.fromUndefinedOr(projectRoots.find((entry) => entry.id === id)),
              (entry) => ({
                projectId: entry.id,
                workspaceRoot: entry.workspaceRoot,
              }),
            ),
          ),
        list: (options?: { readonly includeDeleted?: boolean }) =>
          Effect.sync(() => (options?.includeDeleted ? projectRoots : activeProjectRoots())),
        listShells: () =>
          failProjectInventory
            ? Effect.fail(
                new ProjectStore.ProjectStoreV2Error({
                  operation: "listShells",
                  cause: new Error("Fixture project inventory failure"),
                }),
              )
            : Effect.sync(activeProjectRoots),
      } as unknown as ProjectStore.ProjectStoreV2["Service"]),
      Effect.provideService(ProjectionStore.ProjectionStoreV2, {
        getShellSnapshot: (input?: { location?: string }) =>
          Effect.sync(() => {
            snapshotReads++;
            const active = (thread: OrchestrationV2ThreadShell) =>
              thread.archivedAt === null ||
              (thread.deletedAt !== null && thread.worktreeCleanup != null);
            const visible = threads.filter(
              (thread) =>
                (thread.deletedAt === null || thread.worktreeCleanup != null) &&
                (input?.location === "active"
                  ? active(thread)
                  : input?.location === "archive"
                    ? !active(thread)
                    : true),
            );
            return {
              threads: visible.filter(active),
              archivedThreads: visible.filter((thread) => !active(thread)),
            };
          }),
        getThreadWorktreePaths: (input?: { includeArchived?: boolean }) =>
          Effect.sync(() =>
            threads.flatMap((thread) =>
              thread.deletedAt === null &&
              (input?.includeArchived === true || thread.archivedAt === null) &&
              thread.worktreePath !== null
                ? [{ threadId: thread.id, worktreePath: thread.worktreePath }]
                : [],
            ),
          ),
        getThreadShell: (threadId: ThreadId) =>
          Effect.sync(
            () =>
              threads.find((thread) => thread.id === threadId && thread.deletedAt === null) ?? null,
          ),
        findThread: findProjectedThread,
        getThread: (threadId: ThreadId) =>
          findProjectedThread(threadId).pipe(
            Effect.filterOrFail(
              (thread) => thread !== null,
              () => new ProjectionStore.ProjectionStoreThreadNotFoundError({ threadId }),
            ),
          ),
        ...projectionOverride,
      } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
      Effect.provideService(ThreadManagement.ThreadManagementService, {
        getShellSnapshot: (input?: { threadIds?: ReadonlyArray<ThreadId> }) =>
          Effect.sync(() => ({
            threads: threads.filter((thread) => input?.threadIds?.includes(thread.id) ?? true),
            archivedThreads: [],
          })),
        dispatch: dispatchMetadata,
      } as unknown as ThreadManagement.ThreadManagementService["Service"]),
      Effect.provideService(GitWorkflowService.GitWorkflowService, {
        currentBranch: (cwd: string) =>
          command(cwd, ["branch", "--show-current"]).pipe(
            Effect.map((result) => result.stdout.trim() || null),
          ),
      } as unknown as GitWorkflowService.GitWorkflowService["Service"]),
      Effect.provideService(Orchestrator.OrchestratorV2, {
        streamReactorEvents: () => Stream.suspend(() => events),
        dispatch: dispatchMetadata,
        transitionWorktreeSuspension: (
          input: import("@t3tools/contracts/worktreeSuspension").WorktreeSuspensionTransitionInput,
        ) =>
          Effect.sync(() => {
            threads = threads.map((thread) =>
              input.expectedOwners.some((owner) => owner.threadId === thread.id)
                ? {
                    ...thread,
                    worktreeSuspension: input.next,
                    ...input.workspace,
                  }
                : thread,
            );
          }),
      } as unknown as Orchestrator.OrchestratorV2["Service"]),
      Effect.provideService(
        SqlClient.SqlClient,
        typeof sqlOverride === "function"
          ? sqlOverride
          : (Object.assign(
              (strings: TemplateStringsArray, ...values: unknown[]) => {
                const query = strings.join("");
                if (
                  sqlOverride !== undefined &&
                  query.includes("SELECT DISTINCT") &&
                  query.includes('AS "worktreePath"')
                ) {
                  return sqlOverride.orphanPaths(strings, ...values);
                }
                if (query.includes("retained_checkpoint_threads")) return Effect.succeed([]);
                if (
                  eventSql !== undefined &&
                  query.includes("FROM orchestration_events") &&
                  !query.includes("FROM orchestration_v2_projection_threads")
                )
                  return eventSql(strings, ...values);
                if (
                  failDependencyRead &&
                  query.includes("FROM orchestration_v2_projection_threads t")
                ) {
                  failDependencyRead = false;
                  return Effect.fail(
                    new SqlError.SqlError({
                      reason: new SqlError.SqlSyntaxError({
                        cause: new Error("Fixture dependency query failure"),
                        message: "Fixture dependency query failure",
                      }),
                    }),
                  );
                }
                if (
                  failWorktreeRead &&
                  query.includes("WHERE t.deleted_at IS NOT NULL") &&
                  !query.includes('AS "latestEventAt"')
                ) {
                  failWorktreeRead = false;
                  return Effect.fail(
                    new SqlError.SqlError({
                      reason: new SqlError.SqlSyntaxError({
                        cause: new Error("Fixture worktree query failure"),
                        message: "Fixture worktree query failure",
                      }),
                    }),
                  );
                }
                if (
                  failEligibilityRevalidation &&
                  query.includes("stream_id IN") &&
                  query.includes("event_type NOT IN (")
                ) {
                  failEligibilityRevalidation = false;
                  return Effect.fail(
                    new SqlError.SqlError({
                      reason: new SqlError.SqlSyntaxError({
                        cause: new Error("Fixture eligibility revalidation failure"),
                        message: "Failed to execute statement",
                      }),
                    }),
                  );
                }
                return Effect.sync(() => {
                  if (query.includes("scheduled_tasks"))
                    return scheduledThreadIds.map((threadId) => ({ threadId }));
                  if (outboxStatus !== null && query.includes("orchestration_v2_effect_outbox"))
                    return [{ status: outboxStatus }];
                  if (query.includes("COALESCE(MAX(sequence)"))
                    return [{ sequence: providerEventSequence }];
                  if (query.includes("event_type LIKE 'provider-session.%'"))
                    return providerEventSequence > Number(values[0]) ? [{ changed: 1 }] : [];
                  if (query.includes("projection_provider_session_bindings"))
                    return sessionBindings.map((thread_id) => ({
                      provider_session_id: "session-1",
                      thread_id,
                    }));
                  if (query.includes("SELECT t.payload_json, p.workspace_root"))
                    return query.includes('AS "latestEventAt"')
                      ? deletedDependencyRows
                      : [
                          ...deletedDependencyRows,
                          ...deletedThreads.map((thread) => ({
                            payload_json: JSON.stringify(thread),
                            workspaceRoot:
                              projectRoots.find((project) => project.id === thread.projectId)
                                ?.workspaceRoot ?? repo,
                          })),
                        ];
                  if (query.includes('AS "threadId"') && query.includes('AS "worktreePath"'))
                    return threads.map((thread) => ({
                      threadId: thread.id,
                      worktreePath: thread.worktreePath,
                    }));
                  if (query.includes('AS "worktreePath"'))
                    return [
                      ...threads.flatMap((thread) => thread.worktreePath ?? []),
                      ...storedWorktreePaths,
                    ].map((worktreePath) => ({ worktreePath }));
                  return openSessionCwd !== null && query.includes("projection_provider_sessions")
                    ? [
                        {
                          payload_json: JSON.stringify({
                            id: "session-1",
                            driver: "codex",
                            providerInstanceId: "codex",
                            status: sessionStatus,
                            cwd: openSessionCwd,
                            model: null,
                            capabilities: CodexProviderCapabilities,
                            createdAt: "2026-06-01T12:00:00.000Z",
                            updatedAt: "2026-06-01T12:00:00.000Z",
                            lastError: null,
                          }),
                        },
                      ]
                    : [];
                });
              },
              { in: eventSql?.in ?? ((values: ReadonlyArray<unknown>) => values) },
            ) as unknown as SqlClient.SqlClient),
      ),
      Effect.provideService(ProviderSessionManager.ProviderSessionManagerV2, {
        ownershipRevision: Effect.sync(() => ownershipRevision),
        workspaceOwnership: Effect.sync(() =>
          unpersistedWorkspace !== null
            ? [unpersistedWorkspace]
            : openSessionCwd !== null && sessionLive
              ? [{ cwd: openSessionCwd, threadIds: sessionBindings }]
              : [],
        ),
        isLive: () =>
          Effect.sync(() => {
            sessionLiveChecks++;
            const live = (openSessionCwd !== null || runtimeOnlySession) && sessionLive;
            const callback = onSessionLiveRead;
            onSessionLiveRead = null;
            callback?.();
            return live;
          }).pipe(Effect.tap(() => Effect.suspend(() => onLiveCheck))),
      } as unknown as ProviderSessionManager.ProviderSessionManagerV2["Service"]),
      Effect.provideService(PreviewHosting.PreviewHosting, {
        protectedWorkspacePaths: () => Effect.sync(() => previewPaths),
      } as unknown as PreviewHosting.PreviewHosting["Service"]),
      Effect.provideService(GitManager.GitManager, {
        invalidateStatus: () => Effect.void,
        branchPullRequest: ({ cwd, branch }: { cwd: string; branch: string }) =>
          Effect.andThen(
            duringPullRequestLookup(cwd),
            Effect.sync(() => {
              prLookups.push(branch);
              return (
                branchPullRequests[`${cwd}#${branch}`] ??
                branchPullRequests[branch] ??
                (mergedPrHead === null
                  ? null
                  : { state: "merged", headRef: branch, baseRef: "main", headSha: mergedPrHead })
              );
            }),
          ),
        checkedOutPullRequest: () => Effect.succeed(false),
        commitPullRequest: (input: { commit: string }) =>
          Effect.sync(
            () =>
              Object.values(branchPullRequests).find(
                (pullRequest) => pullRequest.headSha === input.commit,
              ) ?? null,
          ),
      } as unknown as GitManager.GitManager["Service"]),
      Effect.provideService(TerminalManager.TerminalManager, {
        listMetadata: Effect.sync(() => terminals),
        refreshMetadata: Effect.sync(() => terminals),
      } as unknown as TerminalManager.TerminalManager["Service"]),
      Effect.provideService(PendingSettleScripts.PendingSettleScripts, {
        has: (threadId) => pendingSettleThreadIds.includes(threadId),
        isQueued: () => false,
        track: () => (effect) => effect,
        unstarted: [],
        enqueue: () => Effect.succeed(false),
        settle: () => Effect.void,
        isPersisted: () => Effect.succeed(false),
      }),
      Effect.provideService(ThreadCommandExecutor.ThreadCommandExecutor, threadCommands),
      Effect.provideService(ServerActivation, Deferred.await(activation)),
      Effect.provideService(TaskFolders.TaskFolders, {
        find: (target: string) => taskFolders.find(target),
        remove: (input: Parameters<TaskFolders.TaskFolders["Service"]["remove"]>[0]) =>
          taskFolders.remove(input),
      } as unknown as TaskFolders.TaskFolders["Service"]),
      Effect.provideService(StorageCleanup.FirstAutomaticSweepDelay, firstSweepDelay),
    );
    return {
      protectSavedWorkspace: (workspacePath: string, reason: string) => {
        savedWorkspaceProtection.set(workspacePath, reason);
      },
      failSavedWorkspaceAuthority: (workspacePath: string) => {
        savedWorkspaceProtection.set(workspacePath, "unavailable");
      },
      setHistoricalOwners: (owners: typeof historicalOwners) => {
        historicalOwners = owners;
      },
      failHistoricalOwners: () => {
        failHistoricalOwners = true;
      },
      service: Context.get(context, StorageCleanup.StorageCleanup),
      setTaskFolders: (service: typeof taskFolders) => {
        taskFolders = service;
      },
      savedWorkspaces: realSuspension ? Context.get(context, Suspension.WorktreeSuspension) : null,
      savedWorkspaceRegistry: realSuspension
        ? Context.get(context, SuspensionRegistry.WorktreeSuspensionRegistry)
        : null,
      acquisition: realSuspension ? Context.get(context, Acquisition.WorkspaceAcquisition) : null,
      onScratchBoundary: (callback: (phase: string) => void) => {
        onScratchBoundary = callback;
      },
      resourceGitCalls,
      metadataCommands,
      staleProofs: () => staleProofs,
      getThreads: () => threads,
      rejectMetadataUpdates: () => {
        rejectMetadataUpdates = true;
      },
      prLookups,
      setMergedPrHead: (head: string) => {
        mergedPrHead = head;
      },
      failDependencyObservation: (cwd: string) => unavailableDependencyRoots.add(cwd),
      publishSettings: (next: typeof settings) =>
        Effect.gen(function* () {
          settings = next;
          const handled = yield* Deferred.make<void>();
          yield* Queue.offer(settingsChanges, { settings: next, handled });
          yield* Deferred.await(handled);
        }),
      get settings() {
        return settings;
      },
      activate: (domainEvents: Stream.Stream<OrchestrationV2DomainEvent> = events) => {
        events = domainEvents;
        return Deferred.succeed(activation, undefined);
      },
      worktreeInventoryCalls: () => worktreeInventoryCalls,
      suspensionSweeps: () => suspensionSweeps,
      now: fixtureNow,
      seedAgedDependencyUse,
      at: (offset: number) => DateTime.makeUnsafe(fixtureNow + offset),
      setPreviewPaths: (paths: ReadonlyArray<string>) => {
        previewPaths = paths;
      },
      acquireProviderOwnership: () => {
        openSessionCwd = worktree;
        sessionLive = true;
        ownershipRevision++;
      },
      protectUnpersistedWorkspace: () => {
        unpersistedWorkspace = { cwd: worktree, threadIds: [ThreadId.make("thread-1")] };
        ownershipRevision++;
      },
      publishProviderChange: () => {
        providerEventSequence++;
        ownershipRevision++;
      },
      setRuntimeOnlySession: () => {
        runtimeOnlySession = true;
      },
      sessionLiveChecks: () => sessionLiveChecks,
      setSessionLive: (live: boolean) => {
        sessionLive = live;
      },
      setSessionStatus: (status: typeof sessionStatus) => {
        sessionStatus = status;
      },
      setSessionBindings: (bindings: ThreadId[]) => {
        sessionBindings = bindings;
      },
      onSessionLiveRead: (callback: () => void) => {
        onSessionLiveRead = callback;
      },
      setTerminals: (next: TerminalSummary[]) =>
        Effect.sync(() => {
          terminals = next;
        }),
      editBeforeRemoval: () => {
        editBeforeRemoval = true;
      },
      setPendingSettleScripts: (threadIds: ReadonlyArray<string>) => {
        pendingSettleThreadIds = threadIds;
      },
      onBeforeWorktreeRemoval: (hook: Effect.Effect<void>) => {
        beforeWorktreeRemoval = hook;
      },
      fs,
      get worktree() {
        return worktree;
      },
      repo,
      config,
      command,
      enableDependencies: Effect.gen(function* () {
        yield* fs.writeFileString(
          `${worktree}/package.json`,
          '{"name":"cleanup-fixture","private":true}\n',
        );
        yield* fs.writeFileString(`${worktree}/package-lock.json`, "{}\n");
        yield* command(worktree, ["add", "package.json", "package-lock.json"]);
        yield* command(worktree, ["commit", "-m", "add package"]);
        yield* fs.makeDirectory(`${worktree}/node_modules/package`, { recursive: true });
        yield* fs.writeFileString(`${worktree}/node_modules/.package-lock.json`, "{}\n");
        yield* fs.writeFileString(
          `${worktree}/node_modules/package/index.js`,
          "module.exports = 1;\n",
        );
        yield* seedAgedDependencyUse;
        settings = {
          ...settings,
          storageCleanup: {
            ...settings.storageCleanup,
            worktreeAfterDays: null,
            worktreeOnDelete: false,
            worktreeDependenciesAfterDays: 8,
          },
        };
      }),
      moveDependencies: (
        location: "configured" | "previous",
        removeDefault = false,
        aliasParent = false,
      ) =>
        Effect.gen(function* () {
          const directory = `${baseDir}/alternate-worktrees`;
          const moved = `${directory}/feature`;
          yield* fs.makeDirectory(directory, { recursive: true });
          yield* command(repo, ["worktree", "move", worktree, moved]);
          worktree = moved;
          const cleanupDirectory = aliasParent ? `${baseDir}/aliased-worktrees` : directory;
          if (aliasParent) {
            yield* fs.symlink(directory, cleanupDirectory);
            worktree = `${cleanupDirectory}/feature`;
          }
          threads = threads.map((thread) => ({ ...thread, worktreePath: worktree }));
          settings = {
            ...settings,
            ...(location === "configured"
              ? { worktreesDirectory: cleanupDirectory }
              : { previousWorktreesDirectories: [cleanupDirectory] }),
          };
          if (removeDefault) yield* fs.remove(config.worktreesDir, { recursive: true });
          // Moving the checkout changes its usage identity; guard tests need an aged observation at the final location.
          yield* seedAgedDependencyUse;
          return { canonicalPath: moved, recordedPath: worktree, cleanupDirectory };
        }),
      onDependencyInspection: (
        hook: Effect.Effect<void>,
        operation = "GeneratedDependencies.inspect",
      ) => {
        dependencyInspectionHook = hook;
        dependencyInspectionOperation = operation;
      },
      setTerminalCwd: (cwd: string) =>
        upsertTerminal({
          threadId: "unrelated-terminal",
          terminalId: "terminal-1",
          cwd,
          worktreePath: null,
          status: "starting",
          pid: null,
          exitCode: null,
          exitSignal: null,
          hasRunningSubprocess: false,
          label: "Shell",
          updatedAt: "2026-06-10T12:00:00.000Z",
        }),
      enableFiles: () => {
        settings = {
          ...settings,
          storageCleanup: {
            ...settings.storageCleanup,
            browserArtifactsAfterDays: 8,
            logsAfterDays: 8,
          },
        };
      },
      setPolicy: (worktreeKeepWhen: WorktreeKeepWhen) => {
        settings = {
          ...settings,
          storageCleanup: { ...settings.storageCleanup, worktreeKeepWhen },
        };
      },
      setDependencyPolicy: (days: number | null) => {
        settings = {
          ...settings,
          storageCleanup: { ...settings.storageCleanup, worktreeDependenciesAfterDays: days },
        };
      },
      setRetention: (worktreeAfterDays: number | null) => {
        settings = {
          ...settings,
          storageCleanup: { ...settings.storageCleanup, worktreeAfterDays },
        };
      },
      setDependencyRetention: (days: number | null) => {
        settings = {
          ...settings,
          storageCleanup: {
            ...settings.storageCleanup,
            worktreeAfterDays: null,
            worktreeOnDelete: false,
            worktreeDependenciesAfterDays: days,
          },
        };
      },
      setProjectDependencyRetention: (projectId: ProjectId, days: number | null) => {
        settings = {
          ...settings,
          projectSettingsOverrides: {
            ...settings.projectSettingsOverrides,
            [projectId]: {
              worktreeCleanup: {
                mode: "custom",
                rules: { worktreeDependenciesAfterDays: days, worktreeAfterDays: null },
              },
            },
          },
        };
      },
      setProjectWholeCleanupOff: (projectId: ProjectId) => {
        settings = {
          ...settings,
          projectSettingsOverrides: {
            ...settings.projectSettingsOverrides,
            [projectId]: { worktreeCleanup: { mode: "off" } },
          },
        };
      },
      disable: () => {
        settings = {
          ...settings,
          storageCleanup: {
            ...settings.storageCleanup,
            worktreeAfterDays: null,
            worktreeOnDelete: false,
          },
        };
      },
      setThreads: (next: typeof threads) => {
        threads = next;
      },
      setDuringPullRequestLookup: (next: typeof duringPullRequestLookup) => {
        duringPullRequestLookup = next;
      },
      setBranchPullRequests: (next: typeof branchPullRequests) => {
        branchPullRequests = next;
      },
      threadBranches: () => threads.map((thread) => thread.branch),
      setOnLiveCheck: (hook: Effect.Effect<void>) => {
        onLiveCheck = hook;
      },
      setOutboxStatus: (status: string | null) => {
        outboxStatus = status;
      },
      setScheduledThreadIds: (next: string[]) => {
        scheduledThreadIds = next;
      },
      setDeletedThreads: (next: OrchestrationV2ThreadShell[]) => {
        deletedThreads = next;
      },
      setStoredWorktreePaths: (paths: string[]) => {
        storedWorktreePaths = paths;
      },
      setProjectRoots: (next: typeof projectRoots) => {
        projectRoots = next;
      },
      addThreadOnDependencyInspection: (thread: OrchestrationV2ThreadShell) => {
        onDependencyInspection = () => {
          threads = [...threads, thread];
        };
      },
      addThreadOnWorktreeInventory: (thread: OrchestrationV2ThreadShell) => {
        onWorktreeInventory = () => {
          threads = [...threads, thread];
        };
      },
      failNextDependencyRead: () => {
        failDependencyRead = true;
      },
      failNextWorktreeRead: () => {
        failWorktreeRead = true;
      },
      failNextGitInventory: () => {
        failNextGitInventory = true;
      },
      setInventoryIdentityMode: (mode: typeof inventoryIdentityMode) => {
        inventoryIdentityMode = mode;
      },
      failProjectInventory: () => {
        failProjectInventory = true;
      },
      failManagedRootCanonicalization: () => {
        failManagedRootCanonicalization = true;
      },
      failEligibilityRevalidation: () => {
        failEligibilityRevalidation = true;
      },
      setDeletedDependencyRows: (rows: typeof deletedDependencyRows) => {
        deletedDependencyRows = rows;
      },
      setProjectWorktreeCleanupOff: (projectId: ProjectId) => {
        settings = {
          ...settings,
          projectSettingsOverrides: {
            ...settings.projectSettingsOverrides,
            [projectId]: { worktreeCleanup: { mode: "off" } },
          },
        };
      },
      setManagedWorktreeDirectories: (current: string, previous: ReadonlyArray<string>) => {
        settings = {
          ...settings,
          worktreesDirectory: current,
          previousWorktreesDirectories: previous,
        };
      },
      setOpenSessionCwd: (cwd: string | null) => {
        openSessionCwd = cwd;
      },
      openTerminal: (paths: { cwd: string; worktreePath: string | null }) =>
        upsertTerminal({
          threadId: "thread-1",
          terminalId: "terminal-1",
          status: "running",
          pid: 1,
          exitCode: null,
          exitSignal: null,
          hasRunningSubprocess: false,
          label: "Terminal",
          updatedAt: "2026-06-10T12:00:00.000Z",
          ...paths,
        }),
      setSettings: (next: Partial<typeof settings>) => {
        settings = { ...settings, ...next };
      },
      gitInspections: () => gitInspections,
      worktreeListCalls: () => [...worktreeListCalls],
      statusCommands: () => statusCommands,
      snapshotReads: () => snapshotReads,
      fullStatusCalls: () => fullStatusCalls,
      unscopedRefReads: () => unscopedRefReads,
    };
  });
/** The fixture, with the size walk of its worktree held until `resume` succeeds. */
const pausedMeasurementFixture = (
  storageCleanup?: StorageCleanupSettings,
  eventSql?: SqlClient.SqlClient,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const measuring = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    let measuredPath: string | undefined;
    const fixture = yield* cleanupFixture(storageCleanup, eventSql).pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        readDirectory: (directory, options) =>
          Effect.gen(function* () {
            if (directory === measuredPath) {
              yield* Deferred.succeed(measuring, undefined);
              yield* Deferred.await(resume);
            }
            return yield* fs.readDirectory(directory, options);
          }),
      }),
    );
    measuredPath = yield* fs.realPath(fixture.worktree);
    return { ...fixture, measuring, resume };
  });
/** Model files large enough to qualify for upstream's kept-worktree reclamation. */
const withBigFiles = Effect.fnUntraced(function* <A, E, R>(effect: Effect.Effect<A, E, R>) {
  const fs = yield* FileSystem.FileSystem;
  return yield* effect.pipe(
    Effect.provideService(FileSystem.FileSystem, {
      ...fs,
      lstat: (target) =>
        target.endsWith("big.bin")
          ? fs
              .lstat(target)
              .pipe(Effect.map((info) => ({ ...info, blocks: Option.some(131_072n) })))
          : fs.lstat(target),
    }),
  );
});
const cleanupTestLayer = GitVcsDriver.layer.pipe(
  Layer.provide(VcsProcess.layer),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "storage-cleanup-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);
const annexWorktree = Effect.fnUntraced(function* (
  fixture: Effect.Success<ReturnType<typeof cleanupFixture>>,
  worktree: string,
) {
  const adminDir = (yield* fixture.command(worktree, ["rev-parse", "--absolute-git-dir"])).stdout;
  yield* fixture.fs.remove(`${worktree}/.git`);
  yield* fixture.fs.symlink(adminDir.trim(), `${worktree}/.git`);
});

const runCleanupTest = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    | FileSystem.FileSystem
    | Digest.Digest
    | SecureRandom.SecureRandom
    | ServerConfig.ServerConfig
    | GitVcsDriver.GitVcsDriver
    | Path.Path
    | ChildProcessSpawner.ChildProcessSpawner
    | Scope.Scope
  >,
) =>
  effect.pipe(
    // Context.Reference falls back to the real host inventory. Keep this test
    // default outside the fixture so individual tests can override it.
    Effect.provideService(GeneratedDependencies.ProcessWorkingDirectories, Effect.succeed([])),
    Effect.provideService(WorktreeConsumers.ProcessPaths, Effect.succeed([])),
    Effect.provideService(DependencyMounts.MountPoints, Effect.succeed([])),
    Effect.provide(cleanupTestLayer),
    Effect.scoped,
  );

const legacyCheckpointRef = (threadId: string, turn: number) =>
  `refs/t3/checkpoints/${Base64Url.encode(threadId)}/turn/${turn}`;

const allowMalformedThreadPayload = Effect.fn("test.allowMalformedThreadPayload")(function* (
  sql: SqlClient.SqlClient,
) {
  // Simulate a damaged row that these LastCode lineage indexes would reject on write.
  yield* sql`DROP INDEX orchestration_v2_projection_threads_grouped_creator_idx`;
  yield* sql`DROP INDEX orchestration_v2_projection_threads_owned_parent_idx`;
  yield* sql`DROP INDEX orchestration_v2_projection_threads_interactive_parent_idx`;
});

const checkpointCleanupFixture = Effect.fn("test.checkpointCleanupFixture")(function* (
  sqlOverride?: SqlClient.SqlClient,
  storageCleanup: StorageCleanupSettings = DEFAULT_SERVER_SETTINGS.storageCleanup,
) {
  const sql = yield* SqlClient.SqlClient;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const fixture = yield* cleanupFixture(
    storageCleanup,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    sqlOverride ?? sql,
  );
  const { repo, worktree, command } = fixture;
  const timestamp = DateTime.formatIso(at(0));
  yield* sql`INSERT INTO projection_projects ${sql.insert({
    project_id: "project-1",
    title: "Checkpoint cleanup",
    workspace_root: repo,
    scripts_json: "[]",
    created_at: timestamp,
    updated_at: timestamp,
    deleted_at: timestamp,
  })}`;
  const addThread = Effect.fn("test.addCheckpointThread")(function* (
    id: string,
    options: { deleted?: boolean; archived?: boolean; source?: string; legacyOnly?: boolean } = {},
  ) {
    const scopeId = CheckpointScopeId.make(`scope:${id}`);
    yield* sql`INSERT INTO orchestration_v2_projection_threads ${sql.insert({
      thread_id: id,
      project_id: "project-1",
      title: id,
      default_provider: "codex",
      runtime_mode: "full-access",
      interaction_mode: "default",
      created_at: timestamp,
      updated_at: timestamp,
      archived_at: options.archived ? timestamp : null,
      deleted_at: options.deleted ? timestamp : null,
      payload_json: JSON.stringify({
        worktreePath: worktree,
        forkedFrom: options.source ? { type: "run", threadId: options.source } : null,
      }),
    })}`;
    if (!options.legacyOnly)
      yield* sql`INSERT INTO orchestration_v2_projection_checkpoint_scopes ${sql.insert({
        scope_id: scopeId,
        thread_id: id,
        node_id: `node:${id}`,
        kind: "root_run",
        ordinal_within_parent: 0,
        advances_app_run_count: 1,
        created_at: timestamp,
        payload_json: JSON.stringify({ cwd: worktree }),
      })}`;
    const refs: string[] = options.legacyOnly
      ? [legacyCheckpointRef(id, 0)]
      : [
          yield* checkpointRefForScopeOrdinal({ scopeId, ordinalWithinScope: 0 }),
          yield* checkpointRefForScopeOrdinal({ scopeId, ordinalWithinScope: 1 }),
          `${yield* checkpointRefForScopeOrdinal({ scopeId, ordinalWithinScope: 2 })}-start`,
          `${yield* checkpointRefForScopeOrdinal({ scopeId, ordinalWithinScope: 3 })}-refused-start`,
          legacyCheckpointRef(id, 0),
        ];
    for (const ref of refs) yield* command(repo, ["update-ref", ref, "HEAD"]);
    return refs;
  });
  const listRefs = () =>
    git
      .execute({
        operation: "cleanup-test.list-checkpoints",
        cwd: repo,
        args: ["for-each-ref", "--format=%(refname)", "refs/t3/"],
        maxOutputBytes: 16 * 1024 * 1024,
      })
      .pipe(Effect.map(({ stdout }) => stdout.trim().split("\n").filter(Boolean).sort()));
  return { ...fixture, sql, addThread, listRefs };
});

describe("checkpoint ref cleanup", () => {
  it.live("prunes refs owned by deleted threads after their worktree is removed", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, repo, worktree, command, addThread, listRefs } =
          yield* checkpointCleanupFixture();
        const deleted = yield* addThread("deleted", { deleted: true });
        yield* addThread("imported-deleted", { deleted: true, legacyOnly: true });
        const active = yield* addThread("active");
        const retained = [
          ...active,
          ...(yield* addThread("archived", { archived: true })),
          legacyCheckpointRef("unknown-owner", 0),
        ];
        const fs = yield* FileSystem.FileSystem;
        const indexRoot = CheckpointCaptureIndex.storeRoot(yield* Path.Path, `${repo}/.git`);
        const captureIndexOf = (ref: string) =>
          `${indexRoot}/${CheckpointCaptureIndex.scopeDirectoryPrefix(ref.slice(0, ref.lastIndexOf("/") + 1))}cwd`;
        for (const ref of [deleted.at(-1)!, active.at(-1)!]) {
          yield* fs.makeDirectory(captureIndexOf(ref), { recursive: true });
        }
        yield* command(repo, ["update-ref", retained.at(-1)!, "HEAD"]);
        yield* command(repo, ["pack-refs", "--all"]);
        yield* command(repo, ["worktree", "remove", worktree]);
        const hooks = `${repo}/.git/hooks`;
        yield* fs.makeDirectory(hooks, { recursive: true });
        yield* fs.writeFileString(
          `${hooks}/reference-transaction`,
          `#!/bin/sh\ntouch '${repo}/.git/hook-ran'\n`,
        );
        yield* fs.chmod(`${hooks}/reference-transaction`, 0o755);
        yield* command(repo, ["config", "core.hooksPath", hooks]);
        yield* service.runNow;
        expect(yield* listRefs()).toEqual(retained.sort());
        expect(yield* fs.exists(`${repo}/.git/hook-ran`)).toBe(false);
        // A deleted thread's capture index goes with its refs; a live thread keeps its own.
        expect(yield* fs.exists(captureIndexOf(deleted.at(-1)!))).toBe(false);
        expect(yield* fs.exists(captureIndexOf(active.at(-1)!))).toBe(true);
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live("keeps deleted fork ancestry while a live or archived descendant needs it", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, sql, addThread, listRefs } = yield* checkpointCleanupFixture();
        const root = yield* addThread("root", { deleted: true });
        const intermediate = yield* addThread("intermediate", { deleted: true, source: "root" });
        const child = yield* addThread("child", { archived: true, source: "intermediate" });
        yield* service.runNow;
        expect(yield* listRefs()).toEqual([...root, ...intermediate, ...child].sort());
        // A damaged fork row no longer names its source, but its transfer does.
        yield* sql`INSERT INTO orchestration_v2_projection_context_transfers ${sql.insert({
          context_transfer_id: "transfer:intermediate",
          source_thread_id: "root",
          target_thread_id: "intermediate",
          type: "fork",
          status: "consumed",
          updated_at: DateTime.formatIso(at(0)),
          payload_json: "{}",
        })}`;
        yield* allowMalformedThreadPayload(sql);
        yield* sql`UPDATE orchestration_v2_projection_threads
          SET payload_json = '!' || payload_json WHERE thread_id = 'intermediate'`;
        yield* service.runNow;
        expect(yield* listRefs()).toEqual([...root, ...intermediate, ...child].sort());
        yield* sql`UPDATE orchestration_v2_projection_threads
          SET payload_json = substr(payload_json, 2) WHERE thread_id = 'intermediate'`;
        yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = 'deleted' WHERE thread_id = 'child'`;
        yield* service.runNow;
        expect(yield* listRefs()).toEqual([]);
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live("removes a deleted thread's checkpoint rows once its refs are gone", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, sql, addThread } = yield* checkpointCleanupFixture();
        const ids = ["deleted", "deleted-ancestor", "fork", "active"] as const;
        yield* addThread("deleted", { deleted: true });
        yield* addThread("deleted-ancestor", { deleted: true });
        yield* addThread("fork", { source: "deleted-ancestor" });
        yield* addThread("active");
        for (const id of ids) {
          yield* sql`INSERT INTO orchestration_v2_projection_checkpoints ${sql.insert({
            checkpoint_id: `checkpoint:${id}`,
            thread_id: id,
            scope_id: `scope:${id}`,
            node_id: `node:${id}`,
            ordinal_within_scope: 0,
            status: "ready",
            captured_at: DateTime.formatIso(at(0)),
            payload_json: "{}",
          })}`;
        }
        yield* service.runNow;
        const remaining = (table: "checkpoints" | "checkpoint_scopes") =>
          sql<{ readonly threadId: string }>`
            SELECT DISTINCT thread_id AS "threadId"
            FROM ${sql(`orchestration_v2_projection_${table}`)}
            ORDER BY thread_id
          `.pipe(Effect.map((rows) => rows.map((row) => row.threadId)));
        const kept = ["active", "deleted-ancestor", "fork"];
        expect(yield* remaining("checkpoints")).toEqual(kept);
        expect(yield* remaining("checkpoint_scopes")).toEqual(kept);
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live("keeps a deinitialized submodule's scope until its refs can be listed", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, sql, fs, repo, command, addThread } = yield* checkpointCleanupFixture();
        const source = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-submodule-" });
        yield* command(source, ["clone", "--no-hardlinks", repo, "."]);
        const fileProtocol = ["-c", "protocol.file.allow=always"];
        yield* command(repo, [...fileProtocol, "submodule", "add", source, "nested"]);
        yield* command(repo, ["commit", "-m", "add submodule"]);
        const nested = `${repo}/nested`;
        const scopeId = CheckpointScopeId.make("scope:nested");
        const ref = yield* checkpointRefForScopeOrdinal({ scopeId, ordinalWithinScope: 0 });
        yield* command(nested, ["update-ref", ref, "HEAD"]);
        yield* addThread("deleted", { deleted: true, legacyOnly: true });
        yield* sql`INSERT INTO orchestration_v2_projection_checkpoint_scopes ${sql.insert({
          scope_id: scopeId,
          thread_id: "deleted",
          node_id: "node:nested",
          kind: "manual",
          ordinal_within_parent: 0,
          advances_app_run_count: 0,
          created_at: DateTime.formatIso(at(0)),
          payload_json: JSON.stringify({ cwd: nested, repositoryPath: nested }),
        })}`;
        const scopes = sql<{ readonly scopeId: string }>`
          SELECT scope_id AS "scopeId" FROM orchestration_v2_projection_checkpoint_scopes
        `.pipe(Effect.map((rows) => rows.map((row) => row.scopeId)));
        // Git now answers from the parent repository, which holds none of the scope's refs.
        yield* command(repo, ["submodule", "deinit", "-f", "nested"]);
        yield* service.runNow;
        expect(yield* scopes).toEqual([scopeId]);
        yield* command(repo, [...fileProtocol, "submodule", "update", "--init", "nested"]);
        expect((yield* command(nested, ["for-each-ref", "refs/t3/"])).stdout).toContain(ref);
        yield* service.runNow;
        expect((yield* command(nested, ["for-each-ref", "refs/t3/"])).stdout).toBe("");
        expect(yield* scopes).toEqual([]);
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live(
    "prunes many deleted threads' refs in a repository whose ref listing exceeds the output limit",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, repo, command, addThread, sql } = yield* checkpointCleanupFixture();
          const deletedPrefixes: string[] = [];
          for (let i = 0; i < 33; i++) {
            const [firstRef] = yield* addThread(`deleted-${i}`, { deleted: true });
            deletedPrefixes.push(firstRef!.slice(0, firstRef!.lastIndexOf("/")));
          }
          const head = (yield* command(repo, ["rev-parse", "HEAD"])).stdout.trim();
          const livePrefix = (yield* checkpointRefForScopeOrdinal({
            scopeId: CheckpointScopeId.make("scope:live"),
            ordinalWithinScope: 0,
          })).slice(0, -1);
          yield* command(repo, ["pack-refs", "--all"]);
          const packedRefs = `${repo}/.git/packed-refs`;
          const packed = (yield* fs.readFileString(packedRefs)).replace(/^#.*\n/, "");
          const live = Array.from({ length: 250_000 }, (_, n) => `${head} ${livePrefix}${n}\n`);
          yield* fs.writeFileString(packedRefs, packed + live.join(""));
          yield* service.runNow;
          const left = yield* command(repo, [
            "for-each-ref",
            "refs/t3/checkpoints/",
            ...deletedPrefixes,
          ]);
          expect(left.stdout).toBe("");
          expect(
            yield* sql`SELECT scope_id FROM orchestration_v2_projection_checkpoint_scopes`,
          ).toEqual([]);
        }).pipe(Effect.provide(Sqlite.layerMemory)),
      ),
  );

  it.live("plans the retained ancestry once and probes deleted threads by key", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const statements: Array<Statement.Statement<unknown>> = [];
        const { service, addThread, listRefs } = yield* checkpointCleanupFixture(
          new Proxy(sql, {
            apply(target, thisArg, args) {
              const statement = Reflect.apply(target, thisArg, args);
              if (Array.isArray(args[0])) statements.push(statement);
              return statement;
            },
          }),
        );
        yield* addThread("root", { deleted: true });
        yield* addThread("intermediate", { deleted: true, source: "root" });
        yield* addThread("child", { source: "intermediate" });
        yield* addThread("deleted", { deleted: true });
        yield* service.runNow;
        expect(yield* listRefs()).not.toHaveLength(0);
        const planOf = (match: (text: string) => boolean) => {
          const statement = statements.find((candidate) => match(candidate.compile()[0]));
          expect(statement).toBeDefined();
          const [text, params] = statement!.compile();
          return sql
            .unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${text}`, params)
            .pipe(Effect.map((rows) => rows.map((row) => row.detail).join("\n")));
        };
        // A correlated CO-ROUTINE re-runs the recursive CTE once per deleted thread.
        const candidates = yield* planOf((text) => text.includes("retained_checkpoint_threads"));
        expect(candidates).not.toContain("CO-ROUTINE retained_checkpoint_threads");
        // A bare SCAN reads every live thread to find the few deleted ones.
        expect(candidates).not.toMatch(/^SCAN t$/m);
        const batchDelete = yield* planOf((text) =>
          text.includes("DELETE FROM orchestration_v2_projection_checkpoint_scopes"),
        );
        expect(batchDelete).not.toMatch(/SCAN orchestration_v2_projection_threads/);
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live("reads only deleted threads that still have a worktree, by index", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const statements: Array<Statement.Statement<unknown>> = [];
        const { service, addThread } = yield* checkpointCleanupFixture(
          new Proxy(sql, {
            apply(target, thisArg, args) {
              const statement = Reflect.apply(target, thisArg, args);
              if (Array.isArray(args[0])) statements.push(statement);
              return statement;
            },
          }),
          { ...DEFAULT_SERVER_SETTINGS.storageCleanup, worktreeOnDelete: true },
        );
        yield* addThread("active");
        yield* addThread("deleted", { deleted: true });
        yield* service.runNow;
        const statement = statements.find((candidate) => {
          const text = candidate.compile()[0];
          return (
            /SELECT t\.payload_json, p\.workspace_root AS "workspaceRoot"\s+FROM/.test(text) &&
            text.includes("t.deleted_at IS NOT NULL")
          );
        });
        expect(statement).toBeDefined();
        const [text, params] = statement!.compile();
        const plan = yield* sql
          .unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${text}`, params)
          .pipe(Effect.map((rows) => rows.map((row) => row.detail)));
        expect(plan.join("\n")).toContain(
          "USING INDEX orchestration_v2_projection_threads_deleted_worktree_idx",
        );
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live.each(["threads", "checkpoint_scopes"] as const)(
    "cleans other deleted threads when a deleted thread's %s row is damaged",
    (table) =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, sql, addThread, listRefs } = yield* checkpointCleanupFixture();
          const damaged = yield* addThread("damaged", { deleted: true });
          const deleted = yield* addThread("deleted", { deleted: true });
          const active = yield* addThread("active");
          if (table === "threads") yield* allowMalformedThreadPayload(sql);
          yield* sql`UPDATE ${sql(`orchestration_v2_projection_${table}`)}
            SET payload_json = '' WHERE thread_id = 'damaged'`;
          yield* service.runNow;
          // Whether the damaged thread's own refs go is left open.
          const left = (yield* listRefs()).filter((ref) => !damaged.includes(ref));
          expect(left.filter((ref) => deleted.includes(ref))).toEqual([]);
          expect(left).toEqual(active.toSorted());
          expect(
            yield* sql`SELECT scope_id FROM orchestration_v2_projection_checkpoint_scopes
              WHERE thread_id = 'deleted'`,
          ).toEqual([]);
        }).pipe(Effect.provide(Sqlite.layerMemory)),
      ),
  );

  it.live("cleans many deleted checkpoint scopes without removing live refs", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, addThread, listRefs } = yield* checkpointCleanupFixture();
        const retained = yield* addThread("active");
        // Each deleted thread has two owned ref prefixes; exceed the targeted query limit.
        for (let index = 0; index < 33; index++) {
          yield* addThread(`deleted-${index}`, { deleted: true });
        }
        yield* service.runNow;
        expect(yield* listRefs()).toEqual(retained.toSorted());
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );
});

it.live.each(["repository", "uppercase", "bare"] as const)(
  "keeps a worktree holding an ignored nested %s",
  (kind) =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, repo, worktree, command, setPolicy } = yield* cleanupFixture();
        setPolicy("tracked-changes");
        const nested = `${worktree}/dist/nested`;
        if (kind === "uppercase") {
          yield* command(repo, ["worktree", "add", "-b", "nested", nested]);
        } else {
          yield* command(repo, [
            "clone",
            "--no-hardlinks",
            ...(kind === "bare" ? ["--bare"] : []),
            repo,
            nested,
          ]);
        }
        if (kind === "uppercase") yield* fs.rename(`${nested}/.git`, `${nested}/.GIT`);
        yield* fs.writeFileString(`${nested}/uncommitted.txt`, "irreplaceable work\n");
        expect((yield* command(worktree, ["status", "--porcelain"])).stdout).toBe("");
        const report = yield* service.runNow;
        expect(report.entries.find((entry) => entry.path === worktree)).toMatchObject({
          outcome: "kept",
          reason: "Contains a nested Git repository",
        });
        expect(yield* fs.readFileString(`${nested}/uncommitted.txt`)).toBe("irreplaceable work\n");
        expect(
          (yield* command(nested, [
            ...(kind === "uppercase"
              ? [
                  `--git-dir=${(yield* fs.readFileString(`${nested}/.GIT`)).trim().slice(8)}`,
                  "--work-tree=.",
                ]
              : []),
            "-c",
            "safe.bareRepository=all",
            "rev-parse",
            "--is-bare-repository",
          ])).stdout.trim(),
        ).toBe(String(kind === "bare"));
      }),
    ),
);

it.live("removes a clean worktree whose bare-repository fixture is tracked by the parent", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { service, fs, repo, worktree, command, setPolicy } = yield* cleanupFixture();
      setPolicy("tracked-changes");
      const fixture = `${repo}/test/data/gitdata`;
      yield* fs.makeDirectory(`${fixture}/objects/pack`, { recursive: true });
      yield* fs.makeDirectory(`${fixture}/refs/heads`, { recursive: true });
      yield* fs.writeFileString(`${fixture}/HEAD`, "ref: refs/heads/main\n");
      yield* fs.writeFileString(`${fixture}/objects/pack/fixture.pack`, "pack\n");
      yield* fs.writeFileString(`${fixture}/refs/heads/main`, "0".repeat(40) + "\n");
      yield* command(repo, ["add", "test"]);
      yield* command(repo, ["commit", "-m", "add bare repository test fixture"]);
      yield* command(worktree, ["merge", "--ff-only", "main"]);
      expect((yield* command(worktree, ["status", "--porcelain"])).stdout).toBe("");
      const report = yield* service.runNow;
      expect(report.entries.find((entry) => entry.path === worktree)).toMatchObject({
        outcome: "removed",
      });
    }),
  ),
);

it.live(
  "keeps a worktree whose tracked bare-repository fixture holds ignored refs and objects",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, repo, worktree, command, setPolicy } = yield* cleanupFixture();
        setPolicy("tracked-changes");
        const fixture = `${repo}/test/data/gitdata`;
        yield* fs.makeDirectory(`${fixture}/objects/pack`, { recursive: true });
        yield* fs.makeDirectory(`${fixture}/refs/heads`, { recursive: true });
        yield* fs.writeFileString(`${fixture}/HEAD`, "ref: refs/heads/main\n");
        yield* fs.writeFileString(`${fixture}/objects/pack/fixture.pack`, "pack\n");
        yield* fs.writeFileString(`${fixture}/refs/heads/main`, "0".repeat(40) + "\n");
        yield* fs.writeFileString(`${fixture}/.gitignore`, "/objects/\n/refs/\n");
        yield* command(repo, ["add", "--force", "test"]);
        yield* command(repo, ["commit", "-m", "add bare repository test fixture"]);
        yield* command(worktree, ["merge", "--ff-only", "main"]);
        const local = `${worktree}/test/data/gitdata`;
        yield* fs.makeDirectory(`${local}/objects/ab`, { recursive: true });
        yield* fs.writeFileString(`${local}/objects/ab/cdef`, "only copy of a commit\n");
        yield* fs.writeFileString(`${local}/refs/heads/private`, "a".repeat(40) + "\n");
        expect((yield* command(worktree, ["status", "--porcelain"])).stdout).toBe("");
        const report = yield* service.runNow;
        expect(report.entries.find((entry) => entry.path === worktree)).toMatchObject({
          outcome: "kept",
          reason: "Contains a nested Git repository",
        });
        expect(yield* fs.readFileString(`${local}/refs/heads/private`)).toBe("a".repeat(40) + "\n");
      }),
    ),
);

const submoduleCleanupFixture = () =>
  Effect.gen(function* () {
    const fixture = yield* cleanupFixture();
    const { command, repo, worktree } = fixture;
    const submodule = `${worktree}/module`;
    const child = `${submodule}/child`;
    for (const [cwd, name] of [
      [worktree, "module"],
      [submodule, "child"],
    ] as const) {
      yield* command(cwd, ["-c", "protocol.file.allow=always", "submodule", "add", repo, name]);
      yield* command(`${cwd}/${name}`, ["config", "user.name", "Cleanup test"]);
      yield* command(`${cwd}/${name}`, ["config", "user.email", "cleanup@example.test"]);
    }
    const recordSubmodules = () =>
      Effect.gen(function* () {
        yield* command(submodule, ["commit", "-am", "record child"]);
        yield* command(submodule, ["push", "origin", "HEAD:submodule"]);
        yield* command(worktree, ["commit", "-am", "record module"]);
      });
    yield* recordSubmodules();
    return { ...fixture, submodule, child, recordSubmodules };
  });

it.live("removes a task folder's clean worktrees and keeps the one with uncommitted work", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { service, fs, repo, config, command, setTaskFolders, setThreads, setPolicy } =
        yield* cleanupFixture();
      const git = yield* GitVcsDriver.GitVcsDriver;
      let lockedCheckout: string | undefined;
      const trackedRepository = Effect.fnUntraced(function* (name: string) {
        const folder = `${repo}/dist/${name}`;
        yield* fs.makeDirectory(folder, { recursive: true });
        yield* command(folder, ["init", "-b", "main"]);
        yield* command(folder, ["config", "user.email", "cleanup@example.test"]);
        yield* command(folder, ["config", "user.name", "Cleanup test"]);
        yield* fs.writeFileString(`${folder}/tracked.txt`, "original\n");
        yield* command(folder, ["add", "."]);
        yield* command(folder, ["commit", "-m", "initial"]);
        return { name, path: folder };
      });
      const api = yield* trackedRepository("api");
      const web = yield* trackedRepository("web");
      const context = yield* Layer.build(
        layerTaskFoldersWithGit({
          refreshIndexBeforeReturning: true,
          workspaceRoot: repo,
          trackedFolders: [api, web],
          thread: null,
        }).pipe(
          Layer.provide(NodeCrypto.layer),
          Layer.provide(Layer.succeed(ServerConfig.ServerConfig, config)),
          Layer.provide(
            Layer.succeed(GitVcsDriver.GitVcsDriver, {
              ...git,
              removeWorktree: (input) =>
                Effect.gen(function* () {
                  if (input.path === lockedCheckout)
                    yield* fs
                      .writeFileString(`${input.path}/notes.txt`, "untracked\n")
                      .pipe(Effect.orDie);
                  return yield* git.removeWorktree(input);
                }),
            }),
          ),
        ),
      );
      const taskFolders = Context.get(context, TaskFolders.TaskFolders);
      const plan = yield* taskFolders.plan({ projectId: ProjectId.make("project-1") });
      const { taskFolder } = yield* taskFolders.create({
        plan: plan!,
        branch: "task",
        projectStart: { refName: "main", baseRefName: "main" },
        startFromOrigin: false,
        projectCommands: "permitted",
      });
      const root = taskFolder.root;
      setTaskFolders(taskFolders);
      setThreads([
        shell({ branch: "task", worktreePath: root }),
        shell({
          id: ThreadId.make("thread-recent-checkout"),
          branch: "task",
          worktreePath: `${root}/dist/api`,
          lineage: {
            rootThreadId: ThreadId.make("thread-recent-checkout"),
            parentThreadId: null,
            relationshipToParent: null,
          },
          createdAt: at(-DAY_MS),
          updatedAt: at(-DAY_MS),
        }),
      ]);
      const shared = yield* service.runNow;
      expect(shared.entries.find((entry) => entry.path === root)).toMatchObject({
        outcome: "kept",
        reason: "Shared by 2 threads",
      });
      expect(yield* fs.exists(`${root}/dist/api/tracked.txt`)).toBe(true);

      // A nested worktree's uncommitted work must survive its thread's cleanup.
      yield* fs.writeFileString(`${root}/dist/api/tracked.txt`, "uncommitted\n");
      yield* fs.writeFileString(`${api.path}/.git/info/exclude`, "node_modules/\n");
      yield* fs.makeDirectory(`${root}/dist/api/node_modules`);
      yield* fs.writeFileString(`${root}/dist/api/node_modules/big.bin`, "package\n");
      setTaskFolders(taskFolders);
      setThreads([shell({ branch: "task", worktreePath: root })]);

      const report = yield* service.runNow;

      expect(
        report.entries
          .filter((entry) => entry.path?.startsWith(root))
          .map(({ path, outcome, reason }) => ({ path, outcome, reason }))
          .toSorted((left, right) => left.path!.localeCompare(right.path!)),
      ).toEqual([
        { path: root, outcome: "kept", reason: "Holds a repository that was kept" },
        {
          path: `${root}/dist/api`,
          outcome: "kept",
          reason: "Has uncommitted changes (1 file)",
        },
        { path: `${root}/dist/web`, outcome: "removed", reason: expect.any(String) },
      ]);
      expect(
        report.entries.find((entry) => entry.path === `${root}/dist/web`)?.bytes,
      ).toBeGreaterThan(0);
      expect(yield* fs.readFileString(`${root}/dist/api/tracked.txt`)).toBe("uncommitted\n");
      expect(yield* fs.readFileString(`${root}/dist/api/node_modules/big.bin`)).toBe("package\n");
      yield* fs.remove(`${root}/dist/api/node_modules`, { recursive: true });
      expect(yield* fs.exists(`${root}/dist/web`)).toBe(false);
      // The thread is alive, so the record keeps the whole layout for when it resumes.
      expect((yield* taskFolders.find(root))?.repositories).toHaveLength(2);

      const checkout = `${root}/dist/api`;
      yield* command(checkout, ["checkout", "--", "tracked.txt"]);
      setPolicy("tracked-changes");
      yield* command(api.path, ["worktree", "lock", checkout]);
      // The file arrives after cleanup's local-content check and before Git refuses removal.
      lockedCheckout = checkout;
      const locked = yield* service.runNow;
      expect(locked.entries.find((entry) => entry.path === checkout)).toMatchObject({
        outcome: "kept",
        reason: expect.stringContaining("locked working tree"),
      });
      expect(yield* fs.readFileString(`${checkout}/notes.txt`)).toBe("untracked\n");
      lockedCheckout = undefined;
      yield* fs.remove(`${checkout}/notes.txt`);
      yield* command(api.path, ["worktree", "unlock", checkout]);

      // Git deletes the checkout, then fails on metadata it cannot delete.
      const adminDir = (yield* command(checkout, [
        "rev-parse",
        "--absolute-git-dir",
      ])).stdout.trim();
      const stuck = `${adminDir}/scratch`;
      yield* fs.makeDirectory(stuck);
      yield* fs.writeFileString(`${stuck}/f`, "x\n");
      yield* fs.chmod(stuck, 0o555);
      yield* Effect.addFinalizer(() => fs.chmod(stuck, 0o755).pipe(Effect.ignore));
      const second = yield* service.runNow;

      expect(second.entries.filter((entry) => entry.path?.startsWith(root))).toEqual(
        [`${root}/dist/api`, root].map((path) =>
          expect.objectContaining({ path, outcome: "kept" }),
        ),
      );
      expect(yield* fs.exists(`${root}/dist/api`)).toBe(false);
      // The checkout is gone, so the folder goes and only the record keeps the metadata in view.
      expect(
        (yield* service.runNow).entries.filter((entry) => entry.path?.startsWith(root)),
      ).toEqual(
        [
          { path: `${root}/dist/api`, outcome: "failed" },
          { path: root, outcome: "removed" },
        ].map((entry) => expect.objectContaining(entry)),
      );
      expect(yield* fs.exists(root)).toBe(false);
      yield* fs.chmod(stuck, 0o755);
      expect((yield* service.runNow).entries).toEqual([
        expect.objectContaining({
          path: `${root}/dist/api`,
          outcome: "removed",
          reason: "Deleted git metadata an earlier cleanup left behind",
        }),
        dependencyCleanupDisabled,
      ]);
      expect(yield* fs.exists(adminDir)).toBe(false);
      expect(yield* fs.readFileString(`${api.path}/tracked.txt`)).toBe("original\n");
    }),
  ),
);

it.live.each([
  {
    name: "removes a task folder whose thread's pull request was merged",
    trackedCommit: false,
    outcome: "removed",
  },
  {
    name: "keeps a merged task folder whose tracked checkout has an unpushed commit",
    trackedCommit: true,
    outcome: "kept",
  },
  {
    name: "removes a task folder detached at the head of a squash-merged pull request with its branch deleted",
    trackedCommit: false,
    detachedReview: true,
    outcome: "removed",
  },
] as const)("$name", ({ trackedCommit, outcome, ...row }) =>
  runCleanupTest(
    Effect.gen(function* () {
      const {
        service,
        fs,
        repo,
        config,
        command,
        setTaskFolders,
        setThreads,
        setBranchPullRequests,
      } = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeOnMerge: true,
        worktreeOnDelete: true,
        worktreeAfterDays: null,
        worktreeSettledAfterDays: null,
      });
      const remote = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-remote-" });
      yield* command(remote, ["init", "--bare", "-b", "main"]);
      yield* command(repo, ["remote", "add", "origin", remote]);
      yield* command(repo, ["push", "origin", "main"]);
      const folder = `${repo}/dist/api`;
      yield* fs.makeDirectory(folder, { recursive: true });
      yield* command(folder, ["init", "-b", "main"]);
      yield* command(folder, ["config", "user.email", "cleanup@example.test"]);
      yield* command(folder, ["config", "user.name", "Cleanup test"]);
      yield* fs.writeFileString(`${folder}/tracked.txt`, "original\n");
      yield* command(folder, ["add", "."]);
      yield* command(folder, ["commit", "-m", "initial"]);
      const context = yield* Layer.build(
        layerTaskFoldersWithGit({
          refreshIndexBeforeReturning: true,
          workspaceRoot: repo,
          trackedFolders: [{ name: "api", path: folder }],
          thread: null,
        }).pipe(
          Layer.provide(NodeCrypto.layer),
          Layer.provide(Layer.succeed(ServerConfig.ServerConfig, config)),
        ),
      );
      const taskFolders = Context.get(context, TaskFolders.TaskFolders);
      const plan = yield* taskFolders.plan({ projectId: ProjectId.make("project-1") });
      const { taskFolder } = yield* taskFolders.create({
        plan: plan!,
        branch: "task",
        projectStart: { refName: "main", baseRefName: "main" },
        startFromOrigin: false,
        projectCommands: "permitted",
      });
      const root = taskFolder.root;
      const projectCheckout = taskFolder.projectPath;
      if (trackedCommit) {
        const trackedCheckout = taskFolder.repositories[0]!.worktreePath;
        yield* fs.writeFileString(`${trackedCheckout}/tracked.txt`, "unpushed\n");
        yield* command(trackedCheckout, ["commit", "-am", "unpushed"]);
        // Whole-checkout cleanup does not authorize removing this checkout's install.
        yield* fs.writeFileString(`${folder}/.git/info/exclude`, "node_modules/\n");
        yield* fs.makeDirectory(`${trackedCheckout}/node_modules`);
        yield* fs.writeFileString(`${trackedCheckout}/node_modules/big.bin`, "package\n");
        yield* fs.writeFileString(`${trackedCheckout}/notes.txt`, "local\n");
      }
      // The project's branch was pushed, reviewed and merged.
      yield* fs.writeFileString(`${projectCheckout}/tracked.txt`, "shipped\n");
      yield* command(projectCheckout, ["commit", "-am", "ship"]);
      yield* command(projectCheckout, ["push", "origin", "task"]);
      const headSha = (yield* command(repo, ["rev-parse", "task"])).stdout.trim();
      const detachedReview = "detachedReview" in row;
      if (detachedReview) {
        // The files are already at the PR head. Detach without taking the index lock.
        yield* command(projectCheckout, ["update-ref", "--no-deref", "HEAD", headSha]);
        yield* command(repo, ["merge", "--squash", "task"]);
        yield* command(repo, ["commit", "-m", "squash pull request"]);
        yield* command(repo, ["branch", "-D", "task"]);
        yield* command(repo, ["push", "origin", "--delete", "task"]);
      } else {
        yield* command(repo, ["merge", "--no-ff", "-m", "merge pull request", "task"]);
      }
      yield* command(repo, ["push", "origin", "main"]);
      setBranchPullRequests({
        task: {
          number: 7,
          title: "Task",
          url: "https://github.com/example/repo/pull/7",
          baseRef: "main",
          headRef: "task",
          headSha,
          state: "merged",
          repositoryKey: null,
          updatedAt: "2026-06-08T12:00:00.000Z",
        } as GitManager.GitBranchPullRequest,
      });
      setTaskFolders(taskFolders);
      setThreads([
        shell({
          branch: detachedReview ? "t3/review-task" : "task",
          worktreePath: projectCheckout,
          status: "completed",
          createdAt: at(-3 * DAY_MS),
          latestRunCompletedAt: at(-2 * DAY_MS),
          updatedAt: at(-2 * DAY_MS),
        }),
      ]);

      const report = yield* service.runNow;

      expect(
        report.entries.find((entry) => entry.path === root),
        report.entries.map((entry) => entry.reason).join("; "),
      ).toMatchObject({ outcome });
      expect(yield* fs.exists(root)).toBe(outcome === "kept");
      if (trackedCommit)
        expect(yield* fs.exists(`${root}/dist/api/node_modules/big.bin`)).toBe(true);
    }),
  ),
);

it.live.each([
  {
    name: "removes a task folder whose pull request merged in a tracked repository",
    advances: false,
  },
  {
    name: "keeps a task folder whose tracked checkout gains a pushed commit during the lookup",
    advances: true,
  },
])("$name", ({ advances }) =>
  runCleanupTest(
    Effect.gen(function* () {
      const {
        service,
        fs,
        repo,
        config,
        command,
        setTaskFolders,
        setThreads,
        setBranchPullRequests,
        setDuringPullRequestLookup,
      } = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeOnMerge: true,
        worktreeOnDelete: true,
        worktreeUnchanged: false,
        worktreeAfterDays: null,
        worktreeSettledAfterDays: null,
      });
      const remote = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-remote-" });
      yield* command(remote, ["init", "--bare", "-b", "main"]);
      yield* command(repo, ["remote", "add", "origin", remote]);
      yield* command(repo, ["push", "origin", "main"]);
      const trackedRemote = yield* fs.makeTempDirectoryScoped({
        prefix: "cleanup-tracked-remote-",
      });
      yield* command(trackedRemote, ["init", "--bare", "-b", "main"]);
      const folder = `${repo}/dist/api`;
      yield* fs.makeDirectory(folder, { recursive: true });
      yield* command(folder, ["init", "-b", "main"]);
      yield* command(folder, ["config", "user.email", "cleanup@example.test"]);
      yield* command(folder, ["config", "user.name", "Cleanup test"]);
      yield* fs.writeFileString(`${folder}/tracked.txt`, "original\n");
      yield* command(folder, ["add", "."]);
      yield* command(folder, ["commit", "-m", "initial"]);
      yield* command(folder, ["remote", "add", "origin", trackedRemote]);
      yield* command(folder, ["push", "origin", "main"]);
      const context = yield* Layer.build(
        layerTaskFoldersWithGit({
          refreshIndexBeforeReturning: true,
          workspaceRoot: repo,
          trackedFolders: [{ name: "api", path: folder }],
          thread: null,
        }).pipe(
          Layer.provide(NodeCrypto.layer),
          Layer.provide(Layer.succeed(ServerConfig.ServerConfig, config)),
        ),
      );
      const taskFolders = Context.get(context, TaskFolders.TaskFolders);
      const plan = yield* taskFolders.plan({ projectId: ProjectId.make("project-1") });
      const { taskFolder } = yield* taskFolders.create({
        plan: plan!,
        branch: "task",
        projectStart: { refName: "main", baseRefName: "main" },
        startFromOrigin: false,
        projectCommands: "permitted",
      });
      const root = taskFolder.root;
      const projectCheckout = taskFolder.projectPath;
      const trackedCheckout = taskFolder.repositories[0]!.worktreePath;
      // Only the tracked repository's branch was pushed, reviewed and merged.
      yield* fs.writeFileString(`${trackedCheckout}/tracked.txt`, "shipped\n");
      yield* command(trackedCheckout, ["commit", "-am", "ship"]);
      yield* command(trackedCheckout, ["push", "origin", "task"]);
      const headSha = (yield* command(trackedCheckout, ["rev-parse", "HEAD"])).stdout.trim();
      yield* command(folder, ["fetch", "origin"]);
      yield* command(folder, ["merge", "--no-ff", "-m", "merge pull request", "origin/task"]);
      yield* command(folder, ["push", "origin", "main"]);
      yield* command(trackedCheckout, ["fetch", "origin"]);
      // The pull request lives in the tracked repository, so only its checkout finds it.
      setBranchPullRequests({
        [`${trackedCheckout}#task`]: {
          number: 7,
          title: "Task",
          url: "https://github.com/example/api/pull/7",
          baseRef: "main",
          headRef: "task",
          headSha,
          state: "merged",
          repositoryKey: null,
          updatedAt: "2026-06-08T12:00:00.000Z",
        } as GitManager.GitBranchPullRequest,
      });
      setTaskFolders(taskFolders);
      setThreads([
        shell({
          branch: "task",
          worktreePath: projectCheckout,
          status: "completed",
          createdAt: at(-3 * DAY_MS),
          latestRunCompletedAt: at(-2 * DAY_MS),
          updatedAt: at(-2 * DAY_MS),
        }),
      ]);

      // An outside Git client commits and pushes to the branch after the pull request merged.
      if (advances)
        setDuringPullRequestLookup((cwd) =>
          cwd === trackedCheckout
            ? Effect.gen(function* () {
                yield* fs.writeFileString(`${trackedCheckout}/tracked.txt`, "unmerged\n");
                yield* command(trackedCheckout, ["commit", "-am", "later"]);
                yield* command(trackedCheckout, ["push", "origin", "task"]);
              }).pipe(Effect.orDie)
            : Effect.void,
        );

      const report = yield* service.runNow;

      if (advances) {
        expect(report.entries.find((entry) => entry.path === trackedCheckout)).toMatchObject({
          outcome: "kept",
          reason: "Commit changed since check",
        });
        expect(yield* fs.exists(trackedCheckout)).toBe(true);
        return;
      }
      expect(report.entries.find((entry) => entry.path === root)).toMatchObject({
        outcome: "removed",
      });
      expect(yield* fs.exists(root)).toBe(false);
    }),
  ),
);

const mergedTaskFolderWithNestedCheckout = (
  unregisteredGitlinkFiles: boolean,
  withTeardown?: "gitlink" | "ignored checkout",
  deleteWhileEdited = false,
) =>
  runCleanupTest(
    Effect.gen(function* () {
      const ignoredNestedCheckout = withTeardown === "ignored checkout";
      const {
        service,
        fs,
        repo,
        config,
        command,
        setTaskFolders,
        setThreads,
        setDeletedThreads,
        setBranchPullRequests,
      } = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        ...(ignoredNestedCheckout ? { worktreeKeepWhen: "tracked-changes" } : {}),
        worktreeOnMerge: true,
        worktreeOnDelete: true,
        worktreeAfterDays: null,
        worktreeSettledAfterDays: null,
      });
      const remote = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-remote-" });
      yield* command(remote, ["init", "--bare", "-b", "main"]);
      yield* command(repo, ["remote", "add", "origin", remote]);
      const folder = `${repo}/nested`;
      yield* fs.makeDirectory(folder, { recursive: true });
      yield* command(folder, ["init", "-b", "main"]);
      yield* command(folder, ["config", "user.email", "cleanup@example.test"]);
      yield* command(folder, ["config", "user.name", "Cleanup test"]);
      yield* fs.writeFileString(`${folder}/tracked.txt`, "original\n");
      if (ignoredNestedCheckout) yield* fs.writeFileString(`${folder}/.gitignore`, "/.DS_Store\n");
      yield* command(folder, ["add", "."]);
      yield* command(folder, ["commit", "-m", "initial"]);
      if (ignoredNestedCheckout) {
        yield* fs.writeFileString(`${repo}/.gitignore`, "/nested/\n");
        yield* command(repo, ["add", ".gitignore"]);
      } else {
        // An embedded repository added without a .gitmodules entry is recorded as a gitlink.
        yield* command(repo, ["add", "nested"]);
      }
      if (unregisteredGitlinkFiles) {
        const commit = (yield* command(folder, ["rev-parse", "HEAD"])).stdout.trim();
        yield* command(repo, ["update-index", "--add", "--cacheinfo", `160000,${commit},other`]);
      }
      if (withTeardown) {
        yield* fs.writeFileString(
          `${repo}/layout.cjs`,
          `const { execFileSync } = require("node:child_process");
const { statSync, unlinkSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const { T3_WORKTREE_PROJECT_PATH: project, T3_WORKTREE_BRANCH: branch } = process.env;
const nested = join(project, "nested");
const [operation, requiredFile] = process.argv.slice(2);
if (operation === "create") {
  execFileSync("git", ["worktree", "add", "-b", branch, project, "main"]);
  execFileSync("git", ["-C", "nested", "worktree", "add", "-b", branch, nested, "main"]);
  writeFileSync("task-cache", "");
} else {
  statSync(join(nested, requiredFile));
  unlinkSync("task-cache");
}`,
        );
        yield* fs.writeFileString(
          `${repo}/t3.json`,
          JSON.stringify({
            worktreeLayout: {
              create: "node layout.cjs create",
              remove: `node layout.cjs remove ${ignoredNestedCheckout ? ".DS_Store" : "tracked.txt"}`,
            },
          }),
        );
        yield* command(repo, ["add", "t3.json", "layout.cjs"]);
      }
      yield* command(repo, ["commit", "-m", "configure nested checkout"]);
      yield* command(repo, ["push", "origin", "main"]);
      const context = yield* Layer.build(
        layerTaskFoldersWithGit({
          refreshIndexBeforeReturning: true,
          workspaceRoot: repo,
          trackedFolders: [{ name: "nested", path: folder }],
          thread: null,
        }).pipe(
          Layer.provide(NodeCrypto.layer),
          Layer.provide(Layer.succeed(ServerConfig.ServerConfig, config)),
        ),
      );
      if (withTeardown) yield* Effect.provideContext(approveLayoutCommands, context);
      const taskFolders = Context.get(context, TaskFolders.TaskFolders);
      const plan = yield* taskFolders.plan({ projectId: ProjectId.make("project-1") });
      const { taskFolder } = yield* taskFolders.create({
        plan: plan!,
        branch: "task",
        projectStart: { refName: "main", baseRefName: "main" },
        startFromOrigin: false,
        projectCommands: "permitted",
      });
      const root = taskFolder.root;
      const projectCheckout = taskFolder.projectPath;
      if (withTeardown) expect(yield* fs.exists(`${repo}/task-cache`)).toBe(true);
      // Finder metadata is disposable, but still has to be present when teardown runs.
      if (ignoredNestedCheckout)
        yield* fs.writeFileString(`${projectCheckout}/nested/.DS_Store`, "");
      // Git status cannot see files inside a gitlink directory without its own repository.
      if (unregisteredGitlinkFiles)
        yield* fs.writeFileString(`${projectCheckout}/other/precious.txt`, "local\n");
      if (deleteWhileEdited) {
        setTaskFolders(taskFolders);
        setThreads([]);
        setDeletedThreads([
          shell({ branch: "task", worktreePath: projectCheckout, deletedAt: at(-DAY_MS) }),
        ]);
        yield* fs.writeFileString(`${projectCheckout}/tracked.txt`, "uncommitted\n");
        yield* service.runNow;
        expect(yield* fs.readFileString(`${projectCheckout}/tracked.txt`)).toBe("uncommitted\n");
        expect(yield* fs.exists(`${projectCheckout}/nested`)).toBe(false);

        yield* command(projectCheckout, ["restore", "tracked.txt"]);
        yield* service.runNow;
        expect(yield* fs.exists(root)).toBe(false);
        return;
      }
      yield* fs.writeFileString(`${projectCheckout}/tracked.txt`, "shipped\n");
      yield* command(projectCheckout, ["commit", "-m", "ship", "--", "tracked.txt"]);
      yield* command(projectCheckout, ["push", "origin", "task"]);
      yield* command(repo, ["merge", "--no-ff", "-m", "merge pull request", "task"]);
      yield* command(repo, ["push", "origin", "main"]);
      setBranchPullRequests({
        task: {
          number: 7,
          title: "Task",
          url: "https://github.com/example/repo/pull/7",
          baseRef: "main",
          headRef: "task",
          headSha: (yield* command(repo, ["rev-parse", "task"])).stdout.trim(),
          state: "merged",
          repositoryKey: null,
          updatedAt: "2026-06-08T12:00:00.000Z",
        } as GitManager.GitBranchPullRequest,
      });
      setTaskFolders(taskFolders);
      setThreads([
        shell({
          branch: "task",
          worktreePath: projectCheckout,
          status: "completed",
          createdAt: at(-3 * DAY_MS),
          latestRunCompletedAt: at(-2 * DAY_MS),
          updatedAt: at(-2 * DAY_MS),
        }),
      ]);

      const report = yield* service.runNow;

      if (withTeardown) expect(yield* fs.exists(`${repo}/task-cache`)).toBe(false);
      if (unregisteredGitlinkFiles) {
        expect(report.entries.find((entry) => entry.path === root)).toMatchObject({
          outcome: "kept",
        });
        expect(yield* fs.exists(`${projectCheckout}/other/precious.txt`)).toBe(true);
        return;
      }
      expect(report.entries.find((entry) => entry.path === root)).toMatchObject({
        outcome: "removed",
      });
      expect(yield* fs.exists(root)).toBe(false);
    }),
  );

it.live(
  "removes a merged task folder whose outer repository records a tracked folder as a gitlink",
  () => mergedTaskFolderWithNestedCheckout(false),
);

it.live(
  "keeps a merged task folder whose checkout has files inside another repository's gitlink",
  () => mergedTaskFolderWithNestedCheckout(true),
);

it.live.each(["gitlink", "ignored checkout"] as const)(
  "runs the approved layout teardown before removing a merged nested checkout (%s)",
  (layout) => mergedTaskFolderWithNestedCheckout(false, layout),
);

it.live("finishes deleting a task folder after edits in the outer checkout are reverted", () =>
  mergedTaskFolderWithNestedCheckout(false, undefined, true),
);

it.live.each(["with", "without"])(
  "keeps files inside an uninitialized gitlink %s .gitmodules",
  (declaration) =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, command } = yield* cleanupFixture();
        const commit = (yield* command(worktree, ["rev-parse", "HEAD"])).stdout.trim();
        if (declaration === "with") {
          yield* fs.writeFileString(
            `${worktree}/.gitmodules`,
            '[submodule "lib"]\n\tpath = lib\n\turl = ../lib\n',
          );
          yield* command(worktree, ["add", ".gitmodules"]);
        }
        yield* command(worktree, ["update-index", "--add", "--cacheinfo", `160000,${commit},lib`]);
        yield* command(worktree, ["commit", "-m", "record gitlink"]);
        yield* fs.makeDirectory(`${worktree}/lib`);
        const notes = `${worktree}/lib/notes.txt`;
        yield* fs.writeFileString(notes, "local work\n");
        expect((yield* command(worktree, ["status", "--porcelain"])).stdout).toBe("");

        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept" });
        expect(yield* fs.readFileString(notes)).toBe("local work\n");
        yield* fs.remove(notes);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "removed" });
        expect(yield* fs.exists(worktree)).toBe(false);
      }),
    ),
);

it.live("removes clean submodules recursively, including deinitialized repositories", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const git = yield* GitVcsDriver.GitVcsDriver;
      let editedDuringClean = false;
      const { service, repo, worktree, submodule, command, recordSubmodules, setPolicy } =
        yield* submoduleCleanupFixture().pipe(
          Effect.provideService(GitVcsDriver.GitVcsDriver, {
            ...git,
            execute: (input) =>
              git.execute(input).pipe(
                Effect.tap(() => {
                  if (input.args[0] !== "clean") return Effect.void;
                  editedDuringClean = true;
                  return fs.writeFileString(`${input.cwd}/tracked.txt`, "late edit\n");
                }),
              ),
          }),
        );
      setPolicy("tracked-changes");
      yield* command(submodule, [
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        repo,
        "stored",
      ]);
      const legacy = `${worktree}/legacy`;
      yield* command(repo, ["clone", "--no-hardlinks", repo, legacy]);
      yield* command(worktree, ["submodule", "add", repo, "legacy"]);
      expect((yield* fs.stat(`${legacy}/.git`)).type).toBe("Directory");
      yield* command(legacy, [
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        repo,
        "child",
      ]);
      yield* command(legacy, [
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        repo,
        "stored",
      ]);
      yield* command(legacy, [
        "-c",
        "user.name=Cleanup test",
        "-c",
        "user.email=cleanup@example.test",
        "commit",
        "-am",
        "record legacy children",
      ]);
      yield* command(legacy, ["push", "origin", "HEAD:legacy"]);
      yield* command(legacy, ["submodule", "deinit", "stored"]);
      yield* recordSubmodules();
      yield* command(submodule, ["submodule", "deinit", "stored"]);
      const checkpoint = (yield* command(submodule, [
        "commit-tree",
        "HEAD^{tree}",
        "-p",
        "HEAD",
        "-m",
        "checkpoint",
      ])).stdout.trim();
      yield* command(submodule, [
        "update-ref",
        "refs/t3/orchestration-v2/checkpoints/test",
        checkpoint,
      ]);
      const admin = (yield* command(worktree, ["rev-parse", "--absolute-git-dir"])).stdout.trim();
      // Add local files after recording the submodule commits so the first sweep has to keep them.
      yield* fs.writeFileString(`${worktree}/notes.txt`, "untracked\n");
      yield* fs.writeFileString(`${worktree}/.env`, "ignored\n");
      expect(checkoutEntries(yield* service.runNow)[0]).toMatchObject({ outcome: "kept" });
      expect(yield* fs.readFileString(`${worktree}/notes.txt`)).toBe("untracked\n");
      expect(yield* fs.readFileString(`${worktree}/.env`)).toBe("ignored\n");
      yield* fs.remove(`${worktree}/notes.txt`);
      yield* fs.remove(`${worktree}/.env`);
      const report = yield* service.runNow;
      expect(editedDuringClean).toBe(false);
      expect(report.entries.find((entry) => entry.path === worktree)).toMatchObject({
        outcome: "removed",
      });
      expect(report.counts).toEqual({ removed: 1, kept: 1, failed: 0 });
      expect(report.entries).toContainEqual(
        expect.objectContaining({
          worktreeResource: "dependencies",
          outcome: "kept",
          reason: "Dependencies: Dependency cleanup policy is disabled",
        }),
      );
      expect(yield* fs.exists(worktree)).toBe(false);
      expect(yield* fs.exists(admin)).toBe(false);
    }),
  ),
);

it.live("keeps nested submodule files protected by the current keep rule", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { service, fs, worktree, submodule, child, command, setPolicy } =
        yield* submoduleCleanupFixture();
      setPolicy("tracked-changes");
      yield* fs.writeFileString(`${child}/tracked.txt`, "local edit\n");
      expect(
        (yield* service.runNow).entries.find((entry) => entry.path === worktree),
      ).toMatchObject({ outcome: "kept" });
      expect(yield* fs.readFileString(`${child}/tracked.txt`)).toBe("local edit\n");
      const pause = ["-c", "sequence.editor=echo break >", "rebase", "--autostash", "-i", "HEAD"];
      yield* command(child, pause);
      expect((yield* command(child, ["status", "--porcelain"])).stdout).toBe("");
      expect(
        (yield* service.runNow).entries.find((entry) => entry.path === worktree),
      ).toMatchObject({ outcome: "kept", reason: expect.stringContaining("in progress") });
      yield* command(child, ["rebase", "--abort"]);
      expect(yield* fs.readFileString(`${child}/tracked.txt`)).toBe("local edit\n");
      yield* fs.writeFileString(`${child}/tracked.txt`, "original\n");
      setPolicy("any-local-files");
      yield* fs.writeFileString(`${child}/.env`, "local secret\n");
      expect(
        (yield* service.runNow).entries.find((entry) => entry.path === worktree),
      ).toMatchObject({ outcome: "kept" });
      expect(yield* fs.readFileString(`${child}/.env`)).toBe("local secret\n");

      yield* fs.remove(`${child}/.env`);
      for (const repository of [submodule, child]) {
        yield* fs.makeDirectory(`${repository}/.t3`);
        yield* fs.writeFileString(`${repository}/.t3/notes.txt`, "retained submodule state\n");
        expect(
          (yield* service.runNow).entries.find((entry) => entry.path === worktree),
        ).toMatchObject({ outcome: "kept" });
        expect(yield* fs.readFileString(`${repository}/.t3/notes.txt`)).toBe(
          "retained submodule state\n",
        );
        yield* fs.remove(`${repository}/.t3`, { recursive: true });
      }
      yield* command(submodule, ["submodule", "deinit", "child"]);
      yield* fs.writeFileString(`${child}/.env`, "secret after deinit\n");
      const report = yield* service.runNow;
      expect({
        outcome: report.entries.find((entry) => entry.path === worktree)?.outcome,
        contents: (yield* fs.exists(`${child}/.env`))
          ? yield* fs.readFileString(`${child}/.env`)
          : null,
      }).toEqual({ outcome: "kept", contents: "secret after deinit\n" });
      setPolicy("tracked-changes");
      expect(
        (yield* service.runNow).entries.find((entry) => entry.path === worktree),
      ).toMatchObject({ outcome: "kept" });
      expect(yield* fs.readFileString(`${child}/.env`)).toBe("secret after deinit\n");

      yield* fs.remove(`${child}/.env`);
      setPolicy("uncommitted-changes");
      yield* fs.writeFileString(`${child}/notes.txt`, "notes after deinit\n");
      const untrackedReport = yield* service.runNow;
      expect({
        outcome: untrackedReport.entries.find((entry) => entry.path === worktree)?.outcome,
        contents: (yield* fs.exists(`${child}/notes.txt`))
          ? yield* fs.readFileString(`${child}/notes.txt`)
          : null,
      }).toEqual({ outcome: "kept", contents: "notes after deinit\n" });
    }),
  ),
);

it.live("keeps unpushed submodule history after checkout and deinitialization", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { service, fs, worktree, submodule, child, command, recordSubmodules } =
        yield* submoduleCleanupFixture();
      yield* command(child, ["checkout", "-b", "local-only"]);
      yield* fs.writeFileString(`${child}/tracked.txt`, "unpublished work\n");
      yield* command(child, ["commit", "-am", "local work"]);
      const local = (yield* command(child, ["rev-parse", "HEAD"])).stdout.trim();
      yield* recordSubmodules();
      expect(
        (yield* service.runNow).entries.find((entry) => entry.path === worktree),
      ).toMatchObject({ outcome: "kept", reason: expect.stringContaining("remote-tracking") });
      expect(yield* fs.readFileString(`${child}/tracked.txt`)).toBe("unpublished work\n");

      yield* command(child, ["checkout", "main"]);
      yield* recordSubmodules();
      expect(
        (yield* service.runNow).entries.find((entry) => entry.path === worktree),
      ).toMatchObject({ outcome: "kept", reason: expect.stringContaining("remote-tracking") });
      const childGit = (yield* command(child, ["rev-parse", "--absolute-git-dir"])).stdout.trim();
      yield* command(submodule, ["submodule", "deinit", "child"]);
      expect(
        (yield* service.runNow).entries.find((entry) => entry.path === worktree),
      ).toMatchObject({ outcome: "kept", reason: expect.stringContaining("remote-tracking") });
      expect(
        (yield* command(worktree, [
          "--git-dir",
          childGit,
          "rev-parse",
          "refs/heads/local-only",
        ])).stdout.trim(),
      ).toBe(local);
      expect(
        (yield* command(worktree, ["--git-dir", childGit, "show", "local-only:tracked.txt"]))
          .stdout,
      ).toBe("unpublished work\n");
      yield* command(worktree, ["--git-dir", childGit, "branch", "-D", "local-only"]);
      expect(
        (yield* service.runNow).entries.find((entry) => entry.path === worktree),
      ).toMatchObject({ outcome: "kept", reason: expect.stringContaining("remote-tracking") });
      expect(
        (yield* command(worktree, ["--git-dir", childGit, "show", `${local}:tracked.txt`])).stdout,
      ).toBe("unpublished work\n");
    }),
  ),
);

const cleanupEventSql = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE orchestration_events (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    aggregate_kind TEXT NOT NULL,
    stream_id TEXT NOT NULL,
    event_type TEXT NOT NULL,
    payload_json TEXT NOT NULL
  )`;
  const append = (type: string, payload: unknown, streamId = "thread-1", kind = "thread") =>
    sql`INSERT INTO orchestration_events (aggregate_kind, stream_id, event_type, payload_json)
      VALUES (${kind}, ${streamId}, ${type}, ${JSON.stringify(payload)})`.pipe(Effect.asVoid);
  return { sql, append };
});

describe("cleanup ownership event revalidation", () => {
  it.live.each([
    "owner visit",
    "owner metadata",
    "unrelated visit",
    "unrelated PR link",
    "unrelated metadata",
    "unrelated creation",
    "new owner",
    "aliased owner",
    "moved owner",
    "owner active",
    "owner unarchived",
    "project metadata",
    "project root",
    "project root without event",
    "project addition",
  ] as const)("revalidates dependency ownership after %s", (change) =>
    runCleanupTest(
      Effect.gen(function* () {
        const { sql, append } = yield* cleanupEventSql;
        const fixture = yield* cleanupFixture(undefined, sql);
        yield* fixture.enableDependencies;
        const owner = shell({
          branch: "feature",
          worktreePath: fixture.worktree,
          archivedAt: at(-30 * DAY_MS),
        });
        const other = shell({
          id: ThreadId.make("other-thread"),
          branch: "other-feature",
          worktreePath: `${fixture.repo}/other-checkout`,
        });
        fixture.setThreads(change === "moved owner" ? [owner, other] : [owner]);
        let aliasedPath = fixture.worktree;
        if (change === "aliased owner") {
          const alias = `${fixture.config.baseDir}/worktree-alias`;
          yield* fixture.fs.symlink(fixture.config.worktreesDir, alias);
          aliasedPath = `${alias}/feature`;
        }
        fixture.onDependencyInspection(
          Effect.gen(function* () {
            if (change.startsWith("project")) {
              const roots = projectShells(
                change === "project addition"
                  ? [fixture.repo, fixture.repo]
                  : [change.startsWith("project root") ? fixture.worktree : fixture.repo],
              );
              fixture.setProjectRoots(roots);
              if (change !== "project root without event")
                yield* append("project.updated", roots[0], "project-1", "project");
              return;
            }
            if (change === "unrelated PR link") {
              yield* append(
                "thread.pull-request-link-updated",
                { host: "github.com", repository: "example/project", number: 1 },
                other.id,
              );
              return;
            }
            const next =
              change === "owner active"
                ? { ...owner, status: "running" as const }
                : change === "owner unarchived"
                  ? { ...owner, archivedAt: null }
                  : change === "new owner" || change === "aliased owner" || change === "moved owner"
                    ? { ...other, worktreePath: aliasedPath }
                    : change === "owner visit" || change === "owner metadata"
                      ? owner
                      : other;
            if (change === "owner active" || change === "owner unarchived")
              fixture.setThreads([next]);
            else if (
              ["new owner", "aliased owner", "moved owner", "unrelated creation"].includes(change)
            )
              fixture.setThreads([owner, next]);
            const eventType = change.includes("visit")
              ? "thread.visited"
              : change === "new owner" ||
                  change === "aliased owner" ||
                  change === "unrelated creation"
                ? "thread.created"
                : "thread.metadata-updated";
            yield* append(eventType, next, next.id);
          }).pipe(Effect.orDie),
        );
        const report = yield* fixture.service.runNow;
        const kept = [
          "new owner",
          "aliased owner",
          "moved owner",
          "owner active",
          "owner unarchived",
          "project root",
          "project root without event",
          "project addition",
        ].includes(change);
        expect(
          report.entries.filter((entry) => entry.worktreeResource === "dependencies"),
        ).toMatchObject([{ outcome: kept ? "kept" : "removed" }]);
        expect(yield* fixture.fs.exists(`${fixture.worktree}/node_modules`)).toBe(kept);
        expect(report.counts.failed).toBe(0);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
    ),
  );

  it.live.each(["project root", "workspace hold"] as const)(
    "keeps ownerless dependencies after a late %s",
    (change) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          yield* fixture.enableDependencies;
          fixture.setThreads([]);
          let changed = false;
          fixture.onDependencyInspection(
            Effect.sync(() => {
              if (change === "workspace hold")
                fixture.protectSavedWorkspace(fixture.worktree, "Keep workspace is enabled.");
              else fixture.setProjectRoots(projectShells([fixture.repo, fixture.worktree]));
              changed = true;
            }),
          );
          const report = yield* fixture.service.runNow;
          expect(changed).toBe(true);
          expect(
            report.entries.filter((entry) => entry.worktreeResource === "dependencies"),
          ).toMatchObject([{ outcome: "kept" }]);
          expect(yield* fixture.fs.exists(`${fixture.worktree}/node_modules`)).toBe(true);
        }),
      ),
  );

  it.live("keeps ownerless dependencies when new thread history names their branch", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { sql, append } = yield* cleanupEventSql;
        const fixture = yield* cleanupFixture(undefined, sql);
        yield* fixture.enableDependencies;
        fixture.setThreads([]);
        fixture.onDependencyInspection(
          Effect.gen(function* () {
            const owner = shell({ branch: "feature", worktreePath: `${fixture.repo}/elsewhere` });
            fixture.setThreads([owner]);
            yield* append("thread.created", owner);
          }).pipe(Effect.orDie),
        );
        const report = yield* fixture.service.runNow;
        expect(
          report.entries.filter((entry) => entry.worktreeResource === "dependencies"),
        ).toMatchObject([{ outcome: "kept" }]);
        expect(yield* fixture.fs.exists(`${fixture.worktree}/node_modules`)).toBe(true);
        expect(report.counts.failed).toBe(0);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
    ),
  );

  it.live.each(["owner visit", "owner unarchived", "workspace hold"] as const)(
    "revalidates dependency eligibility after late %s in native removal",
    (change) =>
      runCleanupTest(
        Effect.gen(function* () {
          const { sql, append } = yield* cleanupEventSql;
          let captures = 0;
          let injected = false;
          let inject: Effect.Effect<void> = Effect.void;
          const fixture = yield* cleanupFixture(undefined, sql).pipe(
            Effect.provideService(
              WorktreeConsumers.ProcessPaths,
              Effect.gen(function* () {
                captures++;
                // The third native capture follows canRemove's sequence capture
                // and precedes a final isStillEligible callback.
                if (captures === 3) {
                  yield* inject;
                  injected = true;
                }
                return [];
              }),
            ),
          );
          yield* fixture.enableDependencies;
          const owner = shell({
            branch: "feature",
            worktreePath: fixture.worktree,
            archivedAt: at(-30 * DAY_MS),
          });
          fixture.setThreads([owner]);
          inject = Effect.gen(function* () {
            if (change === "workspace hold") {
              fixture.protectSavedWorkspace(fixture.worktree, "Keep workspace is enabled.");
              return;
            }
            const latest = change === "owner unarchived" ? { ...owner, archivedAt: null } : owner;
            fixture.setThreads([latest]);
            yield* append(
              change === "owner visit" ? "thread.visited" : "thread.metadata-updated",
              latest,
              owner.id,
            );
          }).pipe(Effect.orDie);
          const report = yield* fixture.service.runNow;
          expect(injected).toBe(true);
          expect(
            report.entries.filter((entry) => entry.worktreeResource === "dependencies"),
          ).toMatchObject([{ outcome: change === "owner visit" ? "removed" : "kept" }]);
          expect(yield* fixture.fs.exists(`${fixture.worktree}/node_modules`)).toBe(
            change !== "owner visit",
          );
          expect(report.counts.failed).toBe(0);
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
      ),
  );

  it.live.each(["unrelated visit", "new owner", "temporary owner"] as const)(
    "revalidates whole-checkout ownership after %s during measurement",
    (change) =>
      runCleanupTest(
        Effect.gen(function* () {
          const { sql, append } = yield* cleanupEventSql;
          const fixture = yield* pausedMeasurementFixture(undefined, sql);
          const owner = shell({ branch: "feature", worktreePath: fixture.worktree });
          const other = shell({
            id: ThreadId.make("other-thread"),
            branch: "other-feature",
            worktreePath: fixture.worktree,
          });
          const run = yield* Effect.forkChild(fixture.service.runNow);
          yield* Deferred.await(fixture.measuring);
          yield* append(
            "thread.visit-recorded",
            { lastVisitedAt: DateTime.formatIso(fixture.at(0)) },
            "visitor-thread",
          );
          if (change === "new owner") fixture.setThreads([owner, other]);
          if (change !== "unrelated visit") yield* append("thread.created", other, other.id);
          if (change === "temporary owner") {
            const moved = { ...other, worktreePath: `${fixture.repo}/elsewhere` };
            yield* append("thread.metadata-updated", moved, moved.id);
            fixture.setThreads([owner, moved]);
          }
          yield* Deferred.succeed(fixture.resume, undefined);
          const report = yield* Fiber.join(run);
          const kept = change !== "unrelated visit";
          expect(checkoutEntries(report)[0]).toMatchObject(
            kept
              ? { outcome: "kept", reason: "Thread or project ownership changed since check" }
              : { outcome: "removed" },
          );
          expect(yield* fixture.fs.exists(fixture.worktree)).toBe(kept);
          expect(report.counts.failed).toBe(0);
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
      ),
  );

  it.live.each(["unrelated visit", "new owner"] as const)(
    "revalidates generated-build ownership after %s",
    (change) =>
      runCleanupTest(
        Effect.gen(function* () {
          const { sql, append } = yield* cleanupEventSql;
          let outputDirectory = "";
          let inject: Effect.Effect<void> | null = null;
          let observations = 0;
          const fixture = yield* cleanupFixture(undefined, sql).pipe(
            Effect.provideService(
              WorktreeConsumers.ProcessPaths,
              Effect.gen(function* () {
                observations++;
                if (observations === 2 && inject !== null) {
                  const event = inject;
                  inject = null;
                  yield* event;
                }
                return [];
              }),
            ),
          );
          fixture.setDependencyRetention(3);
          yield* seedCompilerOutput(fixture, "apps/web/dist", fixture.now - 4 * DAY_MS);
          outputDirectory = `${fixture.worktree}/apps/web/dist`;
          const owner = shell({ branch: "feature", worktreePath: fixture.worktree });
          const other = shell({
            id: ThreadId.make("other-thread"),
            branch: "other-feature",
            worktreePath: change === "new owner" ? fixture.worktree : `${fixture.repo}/elsewhere`,
          });
          inject = Effect.gen(function* () {
            if (change === "new owner") fixture.setThreads([owner, other]);
            yield* append(
              change === "new owner" ? "thread.created" : "thread.visited",
              other,
              other.id,
            );
          }).pipe(Effect.orDie);
          const report = yield* fixture.service.runNow;
          expect(inject).toBeNull();
          expect(
            report.entries.filter((entry) => entry.worktreeResource === "generated-builds"),
          ).toMatchObject([{ outcome: change === "new owner" ? "kept" : "removed" }]);
          expect(yield* fixture.fs.exists(`${outputDirectory}/assets/emitted.bin`)).toBe(
            change === "new owner",
          );
          expect(report.counts.failed).toBe(0);
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
      ),
  );
});

describe("renamed branch cleanup", () => {
  it.live.each(["named", "detached", "null"] as const)(
    "preserves a durable restore target before removing %s HEAD",
    (state) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          yield* fixture.command(fixture.worktree, ["commit", "--allow-empty", "-m", "owner tip"]);
          const tip = (yield* fixture.command(fixture.worktree, [
            "rev-parse",
            "HEAD",
          ])).stdout.trim();
          yield* fixture.command(fixture.worktree, ["branch", "-m", "renamed"]);
          yield* fixture.command(fixture.worktree, [
            "update-ref",
            "refs/remotes/origin/renamed",
            tip,
          ]);
          if (state !== "named") {
            yield* fixture.command(fixture.worktree, ["checkout", "--detach"]);
            yield* fixture.command(fixture.worktree, ["branch", "-D", "renamed"]);
          }
          const owners = [
            shell({
              branch: state === "null" ? null : "feature",
              worktreePath: fixture.worktree,
              archivedAt: fixture.at(-1),
            }),
            shell({
              id: ThreadId.make("archived-owner"),
              branch: "feature",
              worktreePath: fixture.worktree,
              archivedAt: fixture.at(-1),
            }),
          ];
          fixture.setThreads(owners);
          expect(checkoutEntries(yield* fixture.service.runNow)[0]).toMatchObject({
            outcome: "kept",
          });
          const target = state === "named" ? "renamed" : `lastcode/recovery/${tip}`;
          expect(fixture.metadataCommands).toEqual(
            owners.map((owner) =>
              expect.objectContaining({
                type: "thread.metadata.update",
                threadId: owner.id,
                branch: target,
                expectedBranch: owner.branch,
                expectedWorktreePath: fixture.worktree,
                expectedProjectId: owner.projectId,
              }),
            ),
          );
          expect(fixture.getThreads().map((owner) => owner.branch)).toEqual([target, target]);
          expect(checkoutEntries(yield* fixture.service.runNow)[0]).toMatchObject({
            outcome: "removed",
          });
          for (const owner of fixture.getThreads()) {
            yield* fixture.command(fixture.repo, [
              "worktree",
              "add",
              fixture.worktree,
              owner.branch!,
            ]);
            expect(
              (yield* fixture.command(fixture.worktree, ["rev-parse", "HEAD"])).stdout.trim(),
            ).toBe(tip);
            yield* fixture.command(fixture.repo, ["worktree", "remove", fixture.worktree]);
          }
        }),
      ),
  );

  it.live.each(["rejected-command", "existing-recovery-ref"] as const)(
    "retains the checkout when restore repair has %s",
    (failure) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          yield* fixture.command(fixture.worktree, ["commit", "--allow-empty", "-m", "owner tip"]);
          const tip = (yield* fixture.command(fixture.worktree, [
            "rev-parse",
            "HEAD",
          ])).stdout.trim();
          yield* fixture.command(fixture.worktree, ["branch", "-m", "renamed"]);
          yield* fixture.command(fixture.worktree, [
            "update-ref",
            "refs/remotes/origin/renamed",
            tip,
          ]);
          fixture.setThreads([
            shell({
              branch: "feature",
              worktreePath: fixture.worktree,
              archivedAt: fixture.at(-1),
            }),
          ]);
          if (failure === "rejected-command") fixture.rejectMetadataUpdates();
          else {
            yield* fixture.command(fixture.worktree, ["checkout", "--detach"]);
            yield* fixture.command(fixture.worktree, ["branch", "-D", "renamed"]);
            yield* fixture.command(fixture.repo, ["branch", `lastcode/recovery/${tip}`, "main"]);
          }
          expect(checkoutEntries(yield* fixture.service.runNow)[0]).toMatchObject({
            outcome: "kept",
          });
          expect(fixture.getThreads()[0]?.branch).toBe("feature");
          expect(
            (yield* fixture.command(fixture.worktree, ["rev-parse", "HEAD"])).stdout.trim(),
          ).toBe(tip);
          if (failure === "existing-recovery-ref") {
            expect(fixture.metadataCommands).toEqual([]);
            expect(
              (yield* fixture.command(fixture.repo, [
                "rev-parse",
                `refs/heads/lastcode/recovery/${tip}`,
              ])).stdout.trim(),
            ).not.toBe(tip);
          }
        }),
      ),
  );

  it.live.each(["dependencies", "builds"] as const)(
    "repeats Git proof after canRemove for %s",
    (resource) =>
      runCleanupTest(
        Effect.gen(function* () {
          for (const mutation of ["dirty", "old-ref", "head", "branch", "remote"] as const) {
            let mutate: Effect.Effect<void> = Effect.void;
            let changed = false;
            let fixture: Effect.Success<ReturnType<typeof cleanupFixture>>;
            const mutateAfterCanRemove = Effect.suspend(() =>
              fixture !== undefined && fixture.staleProofs() >= 2 && !changed
                ? Effect.gen(function* () {
                    changed = true;
                    yield* mutate;
                    return [];
                  })
                : Effect.succeed([]),
            );
            fixture = yield* cleanupFixture().pipe(
              Effect.provideService(
                DependencyMounts.MountPoints,
                resource === "dependencies" ? mutateAfterCanRemove : Effect.succeed([]),
              ),
              Effect.provideService(
                WorktreeConsumers.ProcessPaths,
                resource === "builds" ? mutateAfterCanRemove : Effect.succeed([]),
              ),
            );
            if (resource === "dependencies") yield* fixture.enableDependencies;
            else {
              fixture.setDependencyRetention(3);
              yield* seedCompilerOutput(fixture, "apps/web/dist", fixture.now - 4 * DAY_MS);
            }
            fixture.setThreads([
              shell({
                branch: "feature",
                worktreePath: fixture.worktree,
                archivedAt: fixture.at(-1),
              }),
            ]);
            yield* fixture.command(fixture.worktree, ["branch", "-m", "renamed"]);
            yield* fixture.command(fixture.worktree, [
              "update-ref",
              "refs/remotes/origin/renamed",
              "HEAD",
            ]);
            mutate = Effect.gen(function* () {
              if (mutation === "dirty")
                yield* fixture.fs.writeFileString(`${fixture.worktree}/tracked.txt`, "late edit");
              if (mutation === "old-ref")
                yield* fixture.command(fixture.worktree, ["branch", "feature"]);
              if (mutation === "head")
                yield* fixture.command(fixture.worktree, [
                  "commit",
                  "--allow-empty",
                  "-m",
                  "late commit",
                ]);
              if (mutation === "branch")
                yield* fixture.command(fixture.worktree, ["branch", "-m", "other"]);
              if (mutation === "remote")
                yield* fixture.command(fixture.worktree, [
                  "update-ref",
                  "-d",
                  "refs/remotes/origin/renamed",
                ]);
            }).pipe(Effect.orDie);
            const report = yield* fixture.service.runNow;
            expect(changed, mutation).toBe(true);
            expect(
              report.entries.filter(
                (entry) =>
                  entry.worktreeResource ===
                  (resource === "builds" ? "generated-builds" : "dependencies"),
              ),
              mutation,
            ).toMatchObject([{ outcome: "kept" }]);
            expect(
              yield* fixture.fs.exists(
                `${fixture.worktree}/${resource === "builds" ? "apps/web/dist" : "node_modules"}`,
              ),
              mutation,
            ).toBe(true);
          }
        }),
      ),
  );

  it.live("looks up the actual renamed branch for squash-merged cleanup", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeAfterDays: null,
          worktreeOnMerge: true,
        });
        const remote = `${fixture.config.baseDir}/remote.git`;
        yield* fixture.command(fixture.repo, ["clone", "--bare", fixture.repo, remote]);
        yield* fixture.command(fixture.repo, ["remote", "add", "origin", remote]);
        yield* fixture.command(fixture.repo, ["fetch", "origin"]);
        yield* fixture.command(fixture.repo, [
          "symbolic-ref",
          "refs/remotes/origin/HEAD",
          "refs/remotes/origin/main",
        ]);
        yield* fixture.command(fixture.worktree, [
          "commit",
          "--allow-empty",
          "-m",
          "feature commit",
        ]);
        yield* fixture.command(fixture.worktree, ["branch", "-m", "renamed"]);
        yield* fixture.command(fixture.worktree, ["push", "origin", "renamed"]);
        fixture.setMergedPrHead(
          (yield* fixture.command(fixture.worktree, ["rev-parse", "HEAD"])).stdout.trim(),
        );
        expect(checkoutEntries(yield* fixture.service.runNow)[0]).toMatchObject({
          outcome: "kept",
        });
        expect(checkoutEntries(yield* fixture.service.runNow)[0]).toMatchObject({
          outcome: "removed",
        });
        expect(fixture.prLookups).toEqual(["renamed", "renamed"]);
      }),
    ),
  );

  it.live.each(["worktree", "dependencies", "builds"] as const)(
    "rechecks old refs before removing renamed %s",
    (resource) =>
      runCleanupTest(
        Effect.gen(function* () {
          const measurement = resource === "worktree" ? yield* pausedMeasurementFixture() : null;
          const fixture = measurement ?? (yield* cleanupFixture());
          if (resource === "dependencies") yield* fixture.enableDependencies;
          if (resource === "builds") {
            fixture.setDependencyRetention(3);
            yield* seedCompilerOutput(fixture, "apps/web/dist", fixture.now - 4 * DAY_MS);
          }
          yield* fixture.command(fixture.worktree, ["branch", "-m", "renamed"]);
          yield* fixture.command(fixture.worktree, [
            "update-ref",
            "refs/remotes/origin/renamed",
            "HEAD",
          ]);
          const restoreOldRef = fixture
            .command(fixture.worktree, ["branch", "feature"])
            .pipe(Effect.asVoid, Effect.orDie);
          if (resource !== "worktree")
            fixture.onDependencyInspection(
              restoreOldRef,
              resource === "builds" ? "GeneratedBuilds.recognize" : "GeneratedDependencies.inspect",
            );
          const run = yield* Effect.forkChild(fixture.service.runNow);
          if (measurement !== null) {
            yield* Deferred.await(measurement.measuring);
            yield* restoreOldRef;
            yield* Deferred.succeed(measurement.resume, undefined);
          }
          const report = yield* Fiber.join(run);
          const entries =
            resource === "worktree"
              ? checkoutEntries(report)
              : report.entries.filter(
                  (entry) =>
                    entry.worktreeResource ===
                    (resource === "builds" ? "generated-builds" : "dependencies"),
                );
          expect(entries).toMatchObject([{ outcome: "kept" }]);
          expect(
            yield* fixture.fs.exists(
              resource === "worktree"
                ? fixture.worktree
                : `${fixture.worktree}/${resource === "builds" ? "apps/web/dist" : "node_modules"}`,
            ),
          ).toBe(true);
        }),
      ),
  );

  it.live.each(["worktree", "dependencies", "builds"] as const)(
    "retains renamed %s when a new current-branch historical claim arrives",
    (resource) =>
      runCleanupTest(
        Effect.gen(function* () {
          const { sql, append } = yield* cleanupEventSql;
          const fixture = yield* cleanupFixture(undefined, sql);
          if (resource === "dependencies") yield* fixture.enableDependencies;
          if (resource === "builds") {
            fixture.setDependencyRetention(3);
            yield* seedCompilerOutput(fixture, "apps/web/dist", fixture.now - 4 * DAY_MS);
          }
          yield* fixture.command(fixture.worktree, ["branch", "-m", "renamed"]);
          yield* fixture.command(fixture.worktree, [
            "update-ref",
            "refs/remotes/origin/renamed",
            "HEAD",
          ]);
          const claim = shell({
            id: ThreadId.make("new-owner"),
            branch: "renamed",
            worktreePath: `${fixture.repo}/elsewhere`,
          });
          const claimEvent = append("thread.created", claim, claim.id).pipe(Effect.orDie);
          fixture.onDependencyInspection(
            claimEvent,
            resource === "worktree"
              ? "StorageCleanup.localChanges"
              : resource === "builds"
                ? "GeneratedBuilds.recognize"
                : "GeneratedDependencies.inspect",
          );
          const report = yield* fixture.service.runNow;
          const entries =
            resource === "worktree"
              ? checkoutEntries(report)
              : report.entries.filter(
                  (entry) =>
                    entry.worktreeResource ===
                    (resource === "builds" ? "generated-builds" : "dependencies"),
                );
          expect(entries).toMatchObject([{ outcome: "kept" }]);
          expect(
            yield* fixture.fs.exists(
              resource === "worktree"
                ? fixture.worktree
                : `${fixture.worktree}/${resource === "builds" ? "apps/web/dist" : "node_modules"}`,
            ),
          ).toBe(true);
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
      ),
  );

  it.live.each(
    (["worktree", "dependencies", "builds"] as const).flatMap((resource) =>
      (
        [
          "pushed",
          "detached",
          "nested-ref",
          "null-named",
          "null-detached",
          "null-detached-dirty",
          "null-detached-unpushed",
          "null-detached-missing-remote",
          "missing-remote",
          "old-ref",
          "dirty",
          "unpushed",
        ] as const
      ).map((state) => ({
        resource,
        state,
      })),
    ),
  )("checks mixed-family $resource on $state renamed HEAD", ({ resource, state }) =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        if (resource === "dependencies") yield* fixture.enableDependencies;
        if (resource === "builds") {
          fixture.setDependencyRetention(3);
          yield* seedCompilerOutput(fixture, "apps/web/dist", fixture.now - 4 * DAY_MS);
        }
        yield* fixture.command(fixture.worktree, ["branch", "-m", "renamed"]);
        yield* fixture.command(fixture.worktree, [
          "update-ref",
          "refs/remotes/origin/renamed",
          "HEAD",
        ]);
        const nullRecords = state.startsWith("null-");
        const removable = [
          "pushed",
          "detached",
          "nested-ref",
          "null-named",
          "null-detached",
        ].includes(state);
        if (state === "detached" || state.startsWith("null-detached")) {
          yield* fixture.command(fixture.worktree, ["checkout", "--detach"]);
          yield* fixture.command(fixture.worktree, ["branch", "-D", "renamed"]);
        }
        if (state === "nested-ref")
          yield* fixture.command(fixture.worktree, ["branch", "feature/nested"]);
        if (state === "missing-remote" || state === "null-detached-missing-remote")
          yield* fixture.command(fixture.worktree, [
            "update-ref",
            "-d",
            "refs/remotes/origin/renamed",
          ]);
        if (state === "old-ref") yield* fixture.command(fixture.worktree, ["branch", "feature"]);
        if (
          ["dirty", "unpushed", "null-detached-dirty", "null-detached-unpushed"].includes(state)
        ) {
          yield* fixture.fs.writeFileString(`${fixture.worktree}/tracked.txt`, "new work\n");
          if (state === "unpushed" || state === "null-detached-unpushed")
            yield* fixture.command(fixture.worktree, ["commit", "-am", "unpushed"]);
        }
        const root = shell({
          branch: nullRecords ? null : "renamed",
          worktreePath: fixture.worktree,
          archivedAt: fixture.at(-1),
        });
        fixture.setThreads([
          root,
          ...Array.from({ length: 24 }, (_, index) =>
            shell({
              id: ThreadId.make(`family-${index}`),
              branch: nullRecords ? null : index < 15 ? "feature" : "renamed",
              worktreePath: fixture.worktree,
              archivedAt: resource === "worktree" && state === "pushed" ? null : fixture.at(-1),
              lineage: {
                parentThreadId: index < 19 ? root.id : ThreadId.make("family-18"),
                rootThreadId: root.id,
                relationshipToParent: index === 18 ? "fork" : "subagent",
                ...(index === 18 ? { sideChat: true } : {}),
              },
            }),
          ),
        ]);
        let report = yield* fixture.service.runNow;
        if (resource === "worktree" && removable) {
          expect(checkoutEntries(report)[0]).toMatchObject({ outcome: "kept" });
          report = yield* fixture.service.runNow;
        }
        const entries =
          resource === "worktree"
            ? checkoutEntries(report)
            : report.entries.filter(
                (entry) =>
                  entry.worktreeResource ===
                  (resource === "builds" ? "generated-builds" : "dependencies"),
              );
        expect(entries).toMatchObject([
          {
            outcome: removable ? "removed" : "kept",
          },
        ]);
        expect(
          yield* fixture.fs.exists(
            resource === "worktree"
              ? fixture.worktree
              : `${fixture.worktree}/${resource === "builds" ? "apps/web/dist" : "node_modules"}`,
          ),
        ).toBe(!removable);
        expect(fixture.unscopedRefReads()).toBe(0);
      }),
    ),
  );
});

describe("subagent worktree ownership", () => {
  it.effect.each([
    "child",
    "grandchild",
    "immediate",
    "active-parent",
    "recent-settle",
    "settle-grace",
    "recent-child-activity",
    "running-child",
    "pending-child",
    "running-parent",
    "pending-parent",
    "unsettled-child",
    "pinned-child",
    "released-child",
    "fork",
    "missing-parent",
    "cycle",
  ] as const)("checks isolated subagent settlement (%s)", (scenario) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeSettledAfterDays: scenario === "immediate" ? 0 : 8,
      });
      const root = shell({
        settledAt:
          scenario === "active-parent"
            ? null
            : scenario === "recent-settle" || scenario === "settle-grace"
              ? at(-30_000)
              : scenario === "immediate"
                ? at(-120_000)
                : at(-20 * DAY_MS),
        settledOverride: scenario === "active-parent" ? null : "settled",
        updatedAt: scenario === "settle-grace" ? at(-30_000) : at(-10 * DAY_MS),
      });
      const child = shell({
        id: ThreadId.make("child"),
        branch: "feature",
        worktreePath: fixture.worktree,
        lineage: {
          parentThreadId:
            scenario === "missing-parent"
              ? ThreadId.make("missing")
              : scenario === "cycle"
                ? ThreadId.make("child")
                : ["grandchild", "running-parent", "pending-parent"].includes(scenario)
                  ? ThreadId.make("middle")
                  : root.id,
          rootThreadId: root.id,
          relationshipToParent: scenario === "fork" ? "fork" : "subagent",
          ...(scenario === "released-child" ? { independent: true } : {}),
        },
        status: scenario === "running-child" ? "running" : "completed",
        pendingBackgroundTasks:
          scenario === "pending-child" ? [{ taskId: "task", kind: "command" }] : [],
        latestRunCompletedAt: scenario === "recent-child-activity" ? at(-2 * DAY_MS) : null,
        settledOverride: scenario === "unsettled-child" ? "active" : null,
        pinnedAt: scenario === "pinned-child" ? at(-DAY_MS) : null,
      });
      const middle = shell({
        id: ThreadId.make("middle"),
        status: scenario === "running-parent" ? "running" : "idle",
        pendingBackgroundTasks:
          scenario === "pending-parent" ? [{ taskId: "task", kind: "command" }] : [],
        lineage: {
          parentThreadId: root.id,
          rootThreadId: root.id,
          relationshipToParent: "subagent",
        },
      });
      fixture.setThreads([child, middle, root]);
      const report = yield* fixture.service.runNow;
      const removed = ["child", "grandchild", "immediate"].includes(scenario);
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(!removed);
      expect(checkoutEntries(report)[0]).toMatchObject({
        threadId: child.id,
        outcome: removed ? "removed" : "kept",
        reason: removed
          ? scenario === "immediate"
            ? "Settled for 0 days"
            : "Settled for 20 days"
          : scenario === "settle-grace"
            ? "Settled moments ago"
            : scenario === "recent-settle"
              ? "Settled for 0 of 8 days"
              : scenario === "recent-child-activity"
                ? "Settled for 2 of 8 days"
                : scenario === "running-child" || scenario === "pending-child"
                  ? "Thread is running or has pending work"
                  : "Not settled",
      });
    }).pipe(runCleanupTest),
  );

  it.effect.each(["merge", "squash"] as const)(
    "removes an isolated subagent worktree whose branch reached the default branch through its parent's merged pull request (%s)",
    (strategy) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeOnMerge: true,
          worktreeOnDelete: true,
          worktreeAfterDays: 30,
        });
        const { repo, worktree, command, fs } = fixture;
        const remote = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-remote-" });
        yield* command(remote, ["init", "--bare", "-b", "main"]);
        yield* command(repo, ["remote", "add", "origin", remote]);
        yield* command(repo, ["push", "origin", "main"]);
        yield* fs.writeFileString(`${worktree}/tracked.txt`, "subagent work\n");
        yield* command(worktree, ["commit", "-am", "subagent work"]);
        // The parent merges the subagent's branch into its own and ships one pull request.
        yield* command(repo, ["branch", "parent-branch", "main"]);
        yield* command(repo, ["checkout", "parent-branch"]);
        yield* command(repo, ["merge", "--no-ff", "-m", "merge subagent", "feature"]);
        yield* command(repo, ["checkout", "main"]);
        if (strategy === "merge") {
          yield* command(repo, [
            "merge",
            "--no-ff",
            "-m",
            "merge parent pull request",
            "parent-branch",
          ]);
        } else {
          yield* command(repo, ["merge", "--squash", "parent-branch"]);
          yield* command(repo, ["commit", "-m", "squash parent pull request"]);
        }
        yield* command(repo, ["push", "origin", "main"]);
        const parentHead = (yield* command(repo, ["rev-parse", "parent-branch"])).stdout.trim();
        fixture.setBranchPullRequests({
          "parent-branch": {
            number: 7,
            title: "Parent work",
            url: "https://github.com/example/repo/pull/7",
            baseRef: "main",
            headRef: "parent-branch",
            headSha: parentHead,
            state: "merged",
            repositoryKey: null,
            updatedAt: "2026-06-08T12:00:00.000Z",
          } as GitManager.GitBranchPullRequest,
        });
        const parent = shell({
          branch: "parent-branch",
          status: "completed",
          settledAt: at(-DAY_MS),
          createdAt: at(-3 * DAY_MS),
          updatedAt: at(-DAY_MS),
        });
        const child = shell({
          id: ThreadId.make("child"),
          branch: "feature",
          worktreePath: worktree,
          status: "completed",
          createdAt: at(-3 * DAY_MS),
          latestRunCompletedAt: at(-2 * DAY_MS),
          updatedAt: at(-2 * DAY_MS),
          lineage: {
            parentThreadId: parent.id,
            rootThreadId: parent.id,
            relationshipToParent: "subagent",
          },
        });
        fixture.setThreads([child, parent]);

        const report = yield* fixture.service.runNow;
        expect(report.entries.find((entry) => entry.threadId === child.id)).toMatchObject({
          outcome: "removed",
        });
        expect(yield* fs.exists(worktree)).toBe(false);
      }).pipe(runCleanupTest),
  );

  it.effect(
    "removes a detached review worktree whose commit is the head of a squash-merged pull request with its branch deleted",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeOnMerge: true,
          worktreeOnDelete: true,
          worktreeAfterDays: 30,
        }).pipe(Effect.provideService(WorktreeConsumers.ProcessPaths, Effect.succeed([])));
        const { repo, worktree, command, fs } = fixture;
        const remote = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-remote-" });
        yield* command(remote, ["init", "--bare", "-b", "main"]);
        yield* command(repo, ["remote", "add", "origin", remote]);
        yield* command(repo, ["push", "origin", "main"]);
        // Someone else's pull request branch, with two commits so the squash has its own patch id.
        yield* command(repo, ["branch", "pr-branch", "main"]);
        yield* command(repo, ["checkout", "pr-branch"]);
        yield* fs.writeFileString(`${repo}/tracked.txt`, "first\n");
        yield* command(repo, ["commit", "-am", "first"]);
        yield* fs.writeFileString(`${repo}/tracked.txt`, "second\n");
        yield* command(repo, ["commit", "-am", "second"]);
        yield* command(repo, ["push", "origin", "pr-branch"]);
        const prHead = (yield* command(repo, ["rev-parse", "pr-branch"])).stdout.trim();
        // The review worktree checks out the pull request head detached.
        yield* command(worktree, ["checkout", "--detach", prHead]);
        yield* command(repo, ["checkout", "main"]);
        yield* command(repo, ["branch", "-D", "feature"]);
        yield* command(repo, ["merge", "--squash", "pr-branch"]);
        yield* command(repo, ["commit", "-m", "squash pull request"]);
        yield* command(repo, ["push", "origin", "main"]);
        yield* command(repo, ["branch", "-D", "pr-branch"]);
        yield* command(repo, ["push", "origin", "--delete", "pr-branch"]);
        yield* command(repo, ["fetch", "--prune", "origin"]);
        fixture.setBranchPullRequests({
          "pr-branch": {
            number: 7,
            title: "Reviewed work",
            url: "https://github.com/example/repo/pull/7",
            baseRef: "main",
            headRef: "pr-branch",
            headSha: prHead,
            state: "merged",
            repositoryKey: null,
            updatedAt: "2026-06-08T12:00:00.000Z",
          } as GitManager.GitBranchPullRequest,
        });
        fixture.setThreads([
          shell({
            branch: "t3/review-pr-branch",
            worktreePath: worktree,
            status: "completed",
            settledAt: at(-DAY_MS),
            createdAt: at(-3 * DAY_MS),
            updatedAt: at(-DAY_MS),
          }),
        ]);

        const first = yield* fixture.service.runNow;
        expect(first.entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Restore branches recorded; waiting for a fresh cleanup check",
        });
        expect(yield* fs.exists(worktree)).toBe(true);
        const report = yield* fixture.service.runNow;
        expect(report.entries[0], report.entries[0]?.reason).toMatchObject({ outcome: "removed" });
        expect(yield* fs.exists(worktree)).toBe(false);
      }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect.each([
    "parent-unsettled",
    "parent-resettled",
    "child-unsettled",
    "intermediate-running",
    "intermediate-pending",
  ] as const)("cancels inherited settlement during measurement (%s)", (change) =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* pausedMeasurementFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeSettledAfterDays: 0,
        });
        const root = shell({ settledAt: at(-20 * DAY_MS), settledOverride: "settled" });
        const middle = shell({
          id: ThreadId.make("middle"),
          lineage: {
            parentThreadId: root.id,
            rootThreadId: root.id,
            relationshipToParent: "subagent",
          },
        });
        const child = shell({
          id: ThreadId.make("child"),
          branch: "feature",
          worktreePath: fixture.worktree,
          lineage: {
            parentThreadId: middle.id,
            rootThreadId: root.id,
            relationshipToParent: "subagent",
          },
        });
        fixture.setThreads([child, middle, root]);
        const run = yield* fixture.service.runNow.pipe(Effect.forkChild);
        yield* Deferred.await(fixture.measuring);
        fixture.setThreads([
          { ...child, settledOverride: change === "child-unsettled" ? "active" : null },
          {
            ...middle,
            status: change === "intermediate-running" ? "running" : "idle",
            pendingBackgroundTasks:
              change === "intermediate-pending" ? [{ taskId: "task", kind: "command" }] : [],
          },
          change === "child-unsettled" || change.startsWith("intermediate-")
            ? root
            : {
                ...root,
                settledAt: change === "parent-resettled" ? at(0) : null,
                settledOverride: change === "parent-resettled" ? "settled" : "active",
                updatedAt: at(0),
              },
        ]);
        yield* Deferred.succeed(fixture.resume, undefined);
        expect(checkoutEntries(yield* Fiber.join(run))[0]).toMatchObject({
          outcome: "kept",
          reason: "Parent settlement changed since check",
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
      }),
    ),
  );

  it.effect.each([
    "idle",
    "grandchild",
    "branchless",
    "branchless-running",
    "null-branch",
    "stale-branch",
    "isolated-owner",
    "fork-owner",
    "missing-parent",
    "cycle",
    "two-tops",
    "wrong-root",
    "released-child",
    "running",
    "pending",
    "unrelated",
    "fork",
    "side-chat",
    "recent-activity",
    "recent-inactive",
    "recent-grace",
    "recent-settle",
    "child-settled-now",
    "child-settled-only",
  ] as const)("checks the whole owner group (%s)", (scenario) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture();
      fixture.setSettings({
        storageCleanup: {
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeSettledAfterDays: scenario === "recent-inactive" ? null : 8,
          worktreeAfterDays: scenario === "recent-inactive" ? 8 : null,
        },
      });
      const root = shell({
        branch: ["branchless", "branchless-running"].includes(scenario) ? null : "feature",
        worktreePath: fixture.worktree,
        settledAt: scenario === "child-settled-only" ? null : at(-20 * DAY_MS),
        ...(scenario === "isolated-owner" || scenario === "fork-owner"
          ? {
              lineage: {
                parentThreadId: ThreadId.make("ancestor"),
                rootThreadId: ThreadId.make("ancestor"),
                relationshipToParent:
                  scenario === "fork-owner" ? ("fork" as const) : ("subagent" as const),
              },
            }
          : {}),
      });
      const child = shell({
        id: ThreadId.make("child"),
        branch:
          scenario === "null-branch"
            ? null
            : scenario === "stale-branch"
              ? "t3/15a6e5ae"
              : "feature",
        worktreePath: fixture.worktree,
        lineage: {
          parentThreadId:
            scenario === "missing-parent"
              ? ThreadId.make("missing")
              : scenario === "cycle"
                ? ThreadId.make("child")
                : scenario === "two-tops"
                  ? null
                  : root.id,
          rootThreadId:
            scenario === "wrong-root" ? ThreadId.make("other-root") : root.lineage.rootThreadId,
          relationshipToParent:
            scenario === "fork" || scenario === "side-chat"
              ? "fork"
              : scenario === "unrelated"
                ? null
                : "subagent",
          ...(scenario === "side-chat" ? { sideChat: true } : {}),
          ...(scenario === "released-child" ? { independent: true } : {}),
        },
        status: ["running", "branchless-running"].includes(scenario) ? "running" : "completed",
        pendingBackgroundTasks: scenario === "pending" ? [{ taskId: "task", kind: "command" }] : [],
        latestRunCompletedAt:
          scenario === "recent-activity" || scenario === "recent-inactive"
            ? at(-2 * DAY_MS)
            : scenario === "recent-grace"
              ? at(-30_000)
              : null,
        settledAt: scenario === "child-settled-only" ? at(-20 * DAY_MS) : null,
      });
      const grandchild = {
        ...child,
        id: ThreadId.make("grandchild"),
        lineage: { ...child.lineage, parentThreadId: child.id },
      };
      fixture.setThreads(
        scenario === "grandchild"
          ? [grandchild, child, root]
          : scenario === "isolated-owner" || scenario === "fork-owner"
            ? [child, root, shell({ id: ThreadId.make("ancestor") })]
            : [child, root],
      );
      if (scenario === "recent-settle" || scenario === "child-settled-now")
        fixture.setThreads([
          {
            ...child,
            settledAt: scenario === "recent-settle" ? at(0) : at(-20 * DAY_MS),
            updatedAt: at(0),
          },
          root,
        ]);
      const report = yield* fixture.service.runNow;
      const removed = ["idle", "grandchild", "isolated-owner", "fork-owner", "side-chat"].includes(
        scenario,
      );
      const shared = [
        "unrelated",
        "fork",
        "missing-parent",
        "cycle",
        "two-tops",
        "wrong-root",
        "released-child",
      ].includes(scenario);
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(!removed);
      expect(checkoutEntries(report)[0]).toMatchObject({
        threadId: shared ? child.id : root.id,
        outcome: removed ? "removed" : "kept",
        reason: removed
          ? "Settled for 20 days"
          : ["running", "pending", "branchless-running"].includes(scenario)
            ? "Thread is running or has pending work"
            : shared
              ? "Shared by 2 threads"
              : scenario === "null-branch" || scenario === "stale-branch"
                ? "Repository or branch changed"
                : scenario === "recent-activity"
                  ? "Settled for 2 of 8 days"
                  : scenario === "recent-inactive"
                    ? "Inactive for 2 of 8 days"
                    : ["recent-grace", "recent-settle", "child-settled-now"].includes(scenario)
                      ? "Settled moments ago"
                      : scenario === "branchless"
                        ? "Thread has no branch"
                        : "Not settled",
      });
    }).pipe(runCleanupTest),
  );

  it.effect.each([
    "running",
    "pending",
    "activity",
    "unrelated",
    "settled",
    "resettled",
    "null-branch",
    "stale-branch",
  ] as const)("cancels removal when a child changes during measurement (%s)", (change) =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* pausedMeasurementFixture();
        const root = shell({ branch: "feature", worktreePath: fixture.worktree });
        const child = {
          ...root,
          id: ThreadId.make("child"),
          settledAt: change === "resettled" ? at(-20 * DAY_MS) : null,
          lineage: {
            parentThreadId: root.id,
            rootThreadId: root.id,
            relationshipToParent: "subagent" as const,
          },
        };
        fixture.setThreads([child, root]);
        const run = yield* fixture.service.runNow.pipe(Effect.forkChild);
        yield* Deferred.await(fixture.measuring);
        fixture.setThreads([
          root,
          {
            ...child,
            branch:
              change === "null-branch"
                ? null
                : change === "stale-branch"
                  ? "t3/15a6e5ae"
                  : child.branch,
            settledAt: change === "settled" ? at(-20 * DAY_MS) : child.settledAt,
            updatedAt: change === "settled" || change === "resettled" ? at(0) : child.updatedAt,
            status: change === "running" ? "running" : "idle",
            pendingBackgroundTasks:
              change === "pending" ? [{ taskId: "task", kind: "command" }] : [],
            latestRunCompletedAt: change === "activity" ? at(-DAY_MS) : null,
          },
          ...(change === "unrelated" ? [shell({ ...root, id: ThreadId.make("other") })] : []),
        ]);
        yield* Deferred.succeed(fixture.resume, undefined);
        expect(checkoutEntries(yield* Fiber.join(run))[0]).toMatchObject({
          outcome: "kept",
          reason: "Thread activity or shared worktree changed since check",
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
      }),
    ),
  );
});

describe("deleted thread worktrees", () => {
  const parent = (worktreePath: string) =>
    shell({ branch: "feature", worktreePath, deletedAt: at(-DAY_MS) });
  // Deleting the parent leaves its native subagent thread in the projection.
  const subagent = (
    owner: OrchestrationV2ThreadShell,
    overrides: Partial<OrchestrationV2ThreadShell> = {},
  ) =>
    shell({
      id: ThreadId.make("child"),
      title: "Subagent",
      branch: "feature",
      worktreePath: owner.worktreePath,
      status: "completed",
      createdBy: "agent",
      creationSource: "provider",
      lineage: {
        rootThreadId: owner.id,
        parentThreadId: owner.id,
        relationshipToParent: "subagent",
      },
      ...overrides,
    });

  it.effect.each([
    "no subagents",
    "native subagent",
    "renamed",
    "detached",
    "a live thread in a subdirectory",
  ] as const)("cleans up a deleted thread's worktree with %s", (scenario) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeAfterDays: null,
        worktreeOnDelete: true,
      });
      const owner = parent(fixture.worktree);
      fixture.setDeletedThreads([owner]);
      const shared = scenario === "a live thread in a subdirectory";
      if (shared) {
        const checkoutPath = `${fixture.worktree}/packages/app`;
        yield* fixture.fs.makeDirectory(checkoutPath, { recursive: true });
        yield* fixture.fs.writeFileString(`${checkoutPath}/app.txt`, "app\n");
        yield* fixture.command(fixture.worktree, ["add", "packages/app"]);
        yield* fixture.command(fixture.worktree, ["commit", "-m", "add app"]);
        const id = ThreadId.make("subdirectory-thread");
        fixture.setThreads([
          shell({
            id,
            worktreePath: checkoutPath,
            lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
          }),
        ]);
      } else {
        fixture.setThreads(scenario === "native subagent" ? [subagent(owner)] : []);
      }
      if (scenario === "renamed" || scenario === "detached") {
        yield* fixture.command(fixture.worktree, ["branch", "-m", "renamed"]);
        yield* fixture.command(fixture.worktree, [
          "update-ref",
          "refs/remotes/origin/renamed",
          "HEAD",
        ]);
        if (scenario === "detached") {
          yield* fixture.command(fixture.worktree, ["checkout", "--detach"]);
          yield* fixture.command(fixture.worktree, ["branch", "-D", "renamed"]);
        }
      }
      const report = yield* fixture.service.runNow;
      expect(fixture.metadataCommands).toEqual([]);
      expect(report.entries.find((entry) => entry.threadId === owner.id)).toMatchObject({
        outcome: shared ? "kept" : "removed",
        reason: shared ? "Shared by 2 threads" : "Thread was deleted",
      });
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(shared);
    }).pipe(runCleanupTest),
  );

  it.effect("inspects a dirty worktree shared by deleted threads once per sweep", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture();
      const owner = parent(fixture.worktree);
      fixture.setThreads([]);
      fixture.setDeletedThreads([owner, subagent(owner, { deletedAt: at(-DAY_MS) })]);
      yield* fixture.fs.writeFileString(`${fixture.worktree}/tracked.txt`, "uncommitted\n");

      const report = yield* fixture.service.runNow;
      expect(fixture.statusCommands()).toBe(1);
      expect(report.entries.filter((entry) => entry.path === fixture.worktree)).toMatchObject([
        { outcome: "kept", reason: "Has uncommitted changes (1 file)" },
        { outcome: "kept", reason: "Has uncommitted changes (1 file)" },
      ]);

      yield* fixture.command(fixture.worktree, ["restore", "tracked.txt"]);
      yield* fixture.service.runNow;
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
    }).pipe(runCleanupTest),
  );

  // Releases one stopped-session event after the startup sweep and returns the snapshot reads it caused.
  const stopSessionAfterStartupSweep = (
    fixture: Effect.Success<ReturnType<typeof cleanupFixture>>,
    threadId: ThreadId,
    beforeStop: Effect.Effect<void> = Effect.void,
    cwd = fixture.worktree,
  ) =>
    Effect.gen(function* () {
      const startupSwept = yield* Deferred.make<void>();
      const delivered = yield* Deferred.make<void>();
      const stopped: OrchestrationV2DomainEvent = {
        id: EventId.make("event:session-stopped"),
        type: "provider-session.updated",
        threadId,
        occurredAt: at(0),
        payload: {
          id: ProviderSessionId.make("session-1"),
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          status: "stopped",
          cwd,
          model: null,
          capabilities: CodexProviderCapabilities,
          createdAt: at(-DAY_MS),
          updatedAt: at(0),
          lastError: null,
        },
      };
      yield* fixture.activate(
        Stream.fromEffect(Deferred.await(startupSwept)).pipe(
          Stream.flatMap(() => Stream.make(stopped)),
          Stream.concat(
            Stream.fromEffect(Deferred.succeed(delivered, undefined)).pipe(Stream.drain),
          ),
        ),
      );
      yield* fixture.service.reports.pipe(
        Stream.filter((report) => report !== null),
        Stream.take(1),
        Stream.runDrain,
      );
      yield* fixture.service.drain;
      yield* beforeStop;
      const readsBefore = fixture.snapshotReads();
      yield* Deferred.succeed(startupSwept, undefined);
      yield* Deferred.await(delivered);
      yield* fixture.service.drain;
      return fixture.snapshotReads() - readsBefore;
    });

  it.effect("does not sweep when a live thread's session stops and no deleted worktree waits", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture();
      const reads = yield* stopSessionAfterStartupSweep(fixture, ThreadId.make("thread-1"));
      expect(reads, "a live thread's stopped session re-read every thread").toBe(0);
    }).pipe(runCleanupTest),
  );

  it.effect("removes a deleted No project thread's scratch folder", () =>
    Effect.gen(function* () {
      const fixture = yield* scratchCleanupFixture(true);
      const folder = fixture.scratch;
      fixture.setStoredWorktreePaths([]);
      fixture.setThreads([]);
      fixture.setDeletedThreads([
        { ...fixture.owner, deletedAt: at(-10 * DAY_MS), updatedAt: at(-10 * DAY_MS) },
      ]);
      fixture.setRetention(null);
      expect(checkoutEntries(yield* fixture.service.runNow)).toEqual([
        expect.objectContaining({
          path: folder,
          outcome: "kept",
          reason: "Scratch workspace cleanup is disabled for an owner",
        }),
      ]);
      expect(yield* fixture.fs.readFileString(`${folder}/notes.txt`)).toBe("keep these notes\n");

      fixture.setRetention(8);
      const report = yield* fixture.service.runNow;
      expect(checkoutEntries(report)).toEqual([
        expect.objectContaining({ path: folder, outcome: "removed" }),
      ]);
      expect(yield* fixture.fs.exists(folder)).toBe(false);
    }).pipe(runCleanupTest),
  );

  it.effect("removes a deleted thread's worktree once its session stops", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeAfterDays: null,
        worktreeOnDelete: true,
      });
      const owner = parent(fixture.worktree);
      fixture.setDeletedThreads([owner]);
      fixture.setThreads([]);
      fixture.setOpenSessionCwd(fixture.worktree);
      const reads = yield* stopSessionAfterStartupSweep(
        fixture,
        owner.id,
        Effect.sync(() => fixture.setSessionLive(false)),
      );
      expect(reads).toBeGreaterThan(0);
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
    }).pipe(runCleanupTest),
  );

  it.effect("waits out the settle grace of a subagent that just settled", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeAfterDays: null,
        worktreeOnDelete: true,
      });
      const owner = parent(fixture.worktree);
      fixture.setDeletedThreads([owner]);
      fixture.setThreads([subagent(owner, { settledAt: at(0), updatedAt: at(0) })]);
      const report = yield* fixture.service.runNow;
      expect(checkoutEntries(report)[0]).toMatchObject({
        threadId: owner.id,
        outcome: "kept",
        reason: "Settled moments ago",
      });
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
    }).pipe(runCleanupTest),
  );
});

describe("orphan worktree reports", () => {
  const filesystemOrphanEntries = (report: StorageCleanupReport) =>
    report.entries.filter((entry) => entry.reason.startsWith("No thread uses"));

  it.live.each(["active", "deleted"] as const)(
    "reports a linked worktree inside a plain folder when its project is %s",
    (projectState) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          fixture.setThreads([]);
          if (projectState === "deleted") {
            fixture.setProjectRoots([
              { id: ProjectId.make("project-1"), workspaceRoot: fixture.repo, deletedAt: at(0) },
            ]);
          }
          const replay = `${fixture.config.worktreesDir}/repository/replay`;
          const nested = `${replay}/1376`;
          yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "nested", nested]);
          for (const folder of [nested, replay]) yield* fixture.fs.utimes(folder, 1, 1);
          const report = yield* fixture.service.runNow;
          expect(checkoutEntries(report).map(({ path, reason }) => ({ path, reason }))).toEqual([
            { path: nested, reason: "No thread uses this worktree" },
          ]);
          const calls = fixture.worktreeListCalls();
          expect(calls).toHaveLength(1);
          const include = calls[0]?.include;
          if (projectState === "active") {
            expect(include).toBeUndefined();
          } else {
            expect(include?.(nested)).toBe(true);
            expect(include?.(fixture.worktree)).toBe(false);
          }
        }),
      ),
  );

  it.live.each(["nested", "direct", "annexed"] as const)(
    "reports a linked orphan's size without removing its files (%s)",
    (location) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          fixture.setThreads([]);
          const orphan = `${fixture.config.worktreesDir}/${location === "nested" ? "repository/" : ""}orphan`;
          yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "orphan", orphan]);
          if (location === "annexed") yield* annexWorktree(fixture, orphan);
          const sizes = yield* Effect.forEach(
            // Links are not measured, and the annexed `.git` is one.
            (yield* fixture.fs.readDirectory(orphan)).filter(
              (name) => location !== "annexed" || name !== ".git",
            ),
            (name) => allocatedBytes(fixture.fs, `${orphan}/${name}`),
          );
          const outside = yield* fixture.fs.makeTempDirectoryScoped();
          yield* fixture.fs.writeFileString(`${outside}/external`, "outside data");
          yield* fixture.fs.symlink(outside, `${orphan}/linked-directory`);
          yield* fixture.fs.symlink(`${outside}/missing`, `${orphan}/dangling-link`);
          yield* fixture.fs.utimes(orphan, 1, 1);
          const report = yield* fixture.service.runNow;
          expect(filesystemOrphanEntries(report)).toEqual([
            {
              kind: "worktree",
              outcome: "kept",
              reason: "No thread uses this worktree",
              path: orphan,
              projectPath: null,
              threadId: null,
              threadTitle: null,
              bytes: sizes.reduce((sum, size) => sum + size, 0),
              files: null,
            },
          ]);
          expect(report.bytesFreed).toBe(0);
          expect(yield* fixture.fs.readFileString(`${orphan}/tracked.txt`)).toBe("original\n");
          expect(yield* fixture.fs.readFileString(`${outside}/external`)).toBe("outside data");
          expect(
            (yield* fixture.command(orphan, ["rev-parse", "--is-inside-work-tree"])).stdout.trim(),
          ).toBe("true");
        }),
      ),
  );

  it.live("uses the worktree-path index and tolerates malformed payloads", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        let query = "";
        const fixture = yield* cleanupFixture(
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          {
            orphanPaths: new Proxy(sql, {
              apply(target, thisArg, args) {
                query = args[0].join("");
                return Reflect.apply(target, thisArg, args);
              },
            }),
          },
        );
        // The report still queries the production table and the worktree-path index.
        yield* allowMalformedThreadPayload(sql);
        const timestamp = DateTime.formatIso(at(0));
        for (const [id, payload] of [
          ["referenced", JSON.stringify({ worktreePath: fixture.worktree })],
          ["malformed", "{not-json"],
        ] as const) {
          yield* sql`
            INSERT INTO orchestration_v2_projection_threads
              (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
               created_at, updated_at, archived_at, payload_json)
            VALUES (${id}, 'project-1', ${id}, 'codex', 'full-access', 'default',
                    ${timestamp}, ${timestamp}, ${timestamp}, ${payload})
          `;
        }
        fixture.setThreads([]);
        yield* fixture.fs.utimes(fixture.worktree, 1, 1);
        const orphan = `${fixture.config.worktreesDir}/repository/orphan`;
        yield* fixture.fs.makeDirectory(orphan, { recursive: true });
        yield* fixture.fs.utimes(orphan, 1, 1);
        const report = yield* fixture.service.runNow;
        expect(report.counts.failed).toBe(0);
        expect(
          report.entries
            .filter(
              (entry) =>
                entry.kind === "worktree" && entry.threadId === null && entry.path !== null,
            )
            .map((entry) => entry.path),
        ).toEqual([orphan]);
        expect(query).not.toBe("");
        const plan = yield* sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`);
        const details = plan.map((row) => row.detail).join("\n");
        expect(details).toContain(
          "USING COVERING INDEX orchestration_v2_projection_threads_worktree_path_idx",
        );
        expect(details).not.toContain("TEMP B-TREE");
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live.each([
    { home: "an installed", worktreeHome: false, customFolderOutcome: "removed" },
    { home: "a git worktree's dev", worktreeHome: true, customFolderOutcome: "kept" },
  ] as const)(
    "on $home home, a custom worktrees folder ends $customFolderOutcome",
    ({ worktreeHome, customFolderOutcome }) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const fixture = yield* cleanupFixture(
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            worktreeHome,
          );
          const customFolder = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-real-worktrees-" }),
          );
          const realWorktree = `${customFolder}/seeded`;
          yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "seeded", realWorktree]);
          fixture.setSettings({ worktreesDirectory: customFolder });
          fixture.setThreads([
            shell({ branch: "feature", worktreePath: fixture.worktree }),
            shell({
              id: ThreadId.make("seeded"),
              lineage: {
                rootThreadId: ThreadId.make("seeded"),
                parentThreadId: null,
                relationshipToParent: null,
              },
              branch: "seeded",
              worktreePath: realWorktree,
            }),
          ]);

          const { entries } = yield* fixture.service.runNow;

          expect(entries.find((entry) => entry.path === realWorktree)?.outcome).toBe(
            customFolderOutcome,
          );
          expect(yield* fs.exists(realWorktree)).toBe(customFolderOutcome === "kept");
          expect(yield* fs.exists(fixture.worktree)).toBe(false);
        }),
      ),
  );
});

const dependencyCleanupDisabled = expect.objectContaining({
  kind: "worktree",
  worktreeResource: "dependencies",
  outcome: "kept",
  reason: "Dependencies: Dependency cleanup policy is disabled",
  path: null,
});

const checkoutEntries = (report: StorageCleanupReport) =>
  report.entries.filter(
    (entry) => entry.kind === "worktree" && entry.worktreeResource === undefined,
  );

it.live("shares worktree screening reads across a cleanup pass", () => {
  const spans: Tracer.Span[] = [];
  const tracer = Tracer.make({
    span(options) {
      const span = new Tracer.NativeSpan(options);
      let parent = Option.getOrUndefined(span.parent);
      while (parent?._tag === "Span" && parent.name !== "StorageCleanup.cleanWorktrees") {
        parent = Option.getOrUndefined(parent.parent);
      }
      if (parent?._tag === "Span") spans.push(span);
      return span;
    },
  });
  return runCleanupTest(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const registry = yield* SuspensionRegistry.WorktreeSuspensionRegistry.pipe(
        Effect.provide(SuspensionRegistry.layer),
      );
      let captures = 0;
      const fixture = yield* cleanupFixture(
        undefined,
        undefined,
        undefined,
        registry,
        undefined,
        undefined,
        undefined,
        sql,
        projections,
      ).pipe(
        Effect.provideService(
          WorktreeConsumers.ProcessPaths,
          Effect.sync(() => {
            captures++;
            return [];
          }),
        ),
      );
      const projectId = ProjectId.make("project-1");
      yield* sql`INSERT INTO projection_projects ${sql.insert({
        project_id: projectId,
        title: "Worktree screening",
        workspace_root: fixture.repo,
        scripts_json: "[]",
        created_at: DateTime.formatIso(at(0)),
        updated_at: DateTime.formatIso(at(0)),
      })}`;
      const workspaceCount = 4;
      for (let index = 0; index < workspaceCount; index++) {
        const branch = index === 0 ? "feature" : `screening-${index}`;
        const worktreePath = `${fixture.config.worktreesDir}/${branch}`;
        if (index > 0)
          yield* fixture.command(fixture.repo, ["worktree", "add", "-b", branch, worktreePath]);
        yield* fixture.fs.writeFileString(`${worktreePath}/tracked.txt`, "local work\n");
        const threadId = ThreadId.make(`screening-owner-${index}`);
        const createdAt = fixture.at(-30 * DAY_MS);
        const thread = shell({
          id: threadId,
          projectId,
          branch,
          worktreePath,
          createdAt,
          updatedAt: createdAt,
        });
        yield* projections.apply({
          id: EventId.make(`screening-owner-created-${index}`),
          type: "thread.created",
          threadId,
          occurredAt: createdAt,
          payload: { ...thread, lastVisitedAt: thread.lastVisitedAt ?? null },
        });
      }
      const report = yield* fixture.service.runNow;
      const entries = checkoutEntries(report).filter((entry) => entry.threadId !== null);
      expect(entries).toHaveLength(workspaceCount);
      expect(entries.map((entry) => entry.outcome)).toEqual(Array(workspaceCount).fill("kept"));
      const count = (name: string) => spans.filter((span) => span.name === name).length;
      const counts = {
        registryReads: count("WorktreeSuspensionRegistry.read"),
        ownerSnapshots: count("StorageCleanup.readThreads"),
        ownerPathQueries: spans.filter(
          (span) =>
            span.name === "sqlite" &&
            String(span.attributes.get("db.query.text")).includes(
              "INDEXED BY orchestration_v2_projection_threads_worktree_lookup_idx",
            ),
        ).length,
        captures,
        measurements: count("storageCleanup.measureWorktree"),
        statements: count("sqlite"),
        transactions: count("sql.transaction"),
      };
      const evidence = JSON.stringify(counts);
      expect(counts, evidence).toMatchObject({
        ownerSnapshots: 1,
        // Screening reuses the owner snapshot; only removal under the leases reads bindings again.
        ownerPathQueries: 0,
        captures: 1,
        measurements: workspaceCount,
      });
      expect(counts.registryReads, evidence).toBeLessThanOrEqual(1);
      expect(counts.statements, evidence).toBeLessThanOrEqual(51);
      expect(counts.transactions, evidence).toBeLessThanOrEqual(5);
      const consumerCheck = "WorktreeConsumers.worktreeConsumerReason";
      const measurement = "storageCleanup.measureWorktree";
      expect(
        spans
          .filter((span) => span.name === consumerCheck || span.name === measurement)
          .map((span) => span.name),
      ).toEqual(Array.from({ length: workspaceCount }, () => [consumerCheck, measurement]).flat());
    }).pipe(
      Effect.provide(ProjectionStore.layer.pipe(Layer.provideMerge(Sqlite.layerMemory))),
      Effect.withTracer(tracer),
    ),
  );
});

describe("provider protection during storage cleanup", () => {
  it.live.each(["stopped", "error"] as const)(
    "keeps an unfinished runtime close even when the durable session is %s",
    (status) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          fixture.setOpenSessionCwd(fixture.repo);
          fixture.setSessionBindings([ThreadId.make("thread-1")]);
          fixture.setSessionStatus(status);
          fixture.setSessionLive(true);
          const report = yield* fixture.service.runNow;
          expect(checkoutEntries(report)[0]).toMatchObject({
            outcome: "kept",
            reason: "Provider session is still open",
          });
          expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
        }),
      ),
  );

  it.live.each(["missing", "older cwd"] as const)(
    "keeps runtime ownership when its durable row is %s",
    (row) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          if (row === "older cwd") fixture.setOpenSessionCwd(fixture.repo);
          fixture.protectUnpersistedWorkspace();
          const report = yield* fixture.service.runNow;
          expect(checkoutEntries(report)[0]).toMatchObject({
            outcome: "kept",
            reason: "Provider session is still open",
          });
          expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
        }),
      ),
  );

  it.live("ignores a stale ready projection without a live runtime", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.setOpenSessionCwd(fixture.worktree);
        fixture.setSessionLive(false);
        const report = yield* fixture.service.runNow;
        expect(report.counts).toEqual({ removed: 1, kept: 1, failed: 0 });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
      }),
    ),
  );

  it.live("refreshes unrelated provider activity while measuring an idle worktree", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        let onMeasurement: (() => void) | null = null;
        let measuredPath: string | null = null;
        const fixture = yield* cleanupFixture().pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readDirectory: (directory, options) =>
              Effect.gen(function* () {
                if (directory === measuredPath) {
                  onMeasurement?.();
                  onMeasurement = null;
                }
                return yield* fs.readDirectory(directory, options);
              }),
          }),
        );
        fixture.setOpenSessionCwd(fixture.repo);
        measuredPath = yield* fs.realPath(fixture.worktree);
        onMeasurement = fixture.publishProviderChange;
        const report = yield* fixture.service.runNow;
        expect(report.counts).toEqual({ removed: 1, kept: 1, failed: 0 });
        expect(yield* fs.exists(fixture.worktree)).toBe(false);
      }),
    ),
  );

  it.live.each(["binding", "cwd"] as const)(
    "keeps a worktree when a provider %s changes during protection capture",
    (owner) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          fixture.setOpenSessionCwd(fixture.repo);
          fixture.onSessionLiveRead(() => {
            if (owner === "binding") fixture.setSessionBindings([ThreadId.make("thread-1")]);
            else fixture.setOpenSessionCwd(fixture.worktree);
            fixture.publishProviderChange();
          });
          const report = yield* fixture.service.runNow;
          expect(checkoutEntries(report)[0]).toMatchObject({
            outcome: "kept",
            reason: "Provider session is still open",
          });
          expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
        }),
      ),
  );
});

describe("dependency cleanup reports", () => {
  it.live("cleans enabled dependencies beside an unreadable install with cleanup off", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        let unreadableInstall: string | undefined;
        const fixture = yield* cleanupFixture().pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            exists: (path) =>
              path === unreadableInstall
                ? Effect.fail(
                    PlatformError.systemError({
                      module: "FileSystem",
                      method: "access",
                      pathOrDescriptor: path,
                      _tag: "PermissionDenied",
                    }),
                  )
                : fs.exists(path),
          }),
        );
        yield* fixture.enableDependencies;
        const disabled = `${fixture.config.baseDir}/disabled-checkout`;
        unreadableInstall = `${disabled}/node_modules`;
        yield* fs.makeDirectory(unreadableInstall, { recursive: true });
        const projects = projectShells([
          fixture.repo,
          `${fixture.config.baseDir}/disabled-project`,
        ]);
        yield* fs.makeDirectory(projects[1]!.workspaceRoot);
        fixture.setProjectRoots(projects);
        fixture.setProjectWorktreeCleanupOff(projects[1]!.id);
        fixture.setThreads([
          shell({ branch: "feature", worktreePath: fixture.worktree }),
          shell({
            id: ThreadId.make("disabled-owner"),
            projectId: projects[1]!.id,
            branch: "disabled-feature",
            worktreePath: disabled,
          }),
        ]);
        const report = yield* fixture.service.runNow;
        expect(
          report.entries.filter((entry) => entry.worktreeResource === "dependencies"),
        ).toMatchObject([{ path: `${fixture.worktree}/node_modules`, outcome: "removed" }]);
        expect(yield* fs.exists(`${fixture.worktree}/node_modules`)).toBe(false);
        expect(yield* fs.exists(unreadableInstall)).toBe(true);
      }),
    ),
  );

  it.live.each(["dependencies", "worktree"] as const)(
    "cleans an owned %s when an unrelated project directory is unavailable",
    (resource) =>
      runCleanupTest(
        isolatedDependencies(
          Effect.gen(function* () {
            const fixture = yield* cleanupFixture();
            if (resource === "dependencies") yield* fixture.enableDependencies;
            fixture.setProjectRoots(
              projectShells([fixture.repo, `${fixture.config.baseDir}/missing-project`]),
            );
            fixture.setThreads([
              shell({
                branch: "feature",
                worktreePath: fixture.worktree,
                archivedAt: fixture.at(-DAY_MS),
              }),
            ]);
            const report = yield* fixture.service.runNow;
            const target =
              resource === "dependencies" ? `${fixture.worktree}/node_modules` : fixture.worktree;
            expect(report.entries.find((entry) => entry.path === target)).toMatchObject({
              outcome: "removed",
            });
            expect(yield* fixture.fs.exists(target)).toBe(false);
          }),
        ),
      ),
  );

  it.live.each(["dependencies", "worktree"] as const)(
    "keeps an owned %s when a project root cannot be resolved",
    (resource) =>
      runCleanupTest(
        isolatedDependencies(
          Effect.gen(function* () {
            const fixture = yield* cleanupFixture();
            if (resource === "dependencies") yield* fixture.enableDependencies;
            const loop = `${fixture.config.baseDir}/unresolved-project`;
            yield* fixture.fs.symlink(loop, loop);
            fixture.setProjectRoots(projectShells([fixture.repo, loop]));
            fixture.setThreads([
              shell({
                branch: "feature",
                worktreePath: fixture.worktree,
                archivedAt: fixture.at(-DAY_MS),
              }),
            ]);
            yield* fixture.service.runNow;
            const target =
              resource === "dependencies" ? `${fixture.worktree}/node_modules` : fixture.worktree;
            expect(yield* fixture.fs.exists(target)).toBe(true);
          }),
        ),
      ),
  );
  it.live.each(["dependencies", "worktree"] as const)(
    "serializes a project-root claim with %s removal",
    (resource) =>
      runCleanupTest(
        isolatedDependencies(
          Effect.gen(function* () {
            const fixture = yield* cleanupFixture();
            if (resource === "dependencies") yield* fixture.enableDependencies;
            fixture.setThreads([
              shell({
                branch: "feature",
                worktreePath: fixture.worktree,
                archivedAt: fixture.at(-DAY_MS),
              }),
            ]);
            const scope = yield* Effect.scope;
            const completed = yield* Deferred.make<boolean>();
            let entered = false;
            const claim = Effect.gen(function* () {
              yield* Effect.forkIn(
                withProjectRootLease(
                  Effect.gen(function* () {
                    entered = true;
                    const exists = yield* fixture.fs.exists(fixture.worktree);
                    if (exists)
                      fixture.setProjectRoots(projectShells([fixture.repo, fixture.worktree]));
                    yield* Deferred.succeed(completed, exists);
                  }),
                ),
                scope,
                { startImmediately: true },
              );
              expect(entered).toBe(resource === "dependencies");
            });
            if (resource === "dependencies") fixture.onDependencyInspection(claim);
            else fixture.onBeforeWorktreeRemoval(claim);
            const report = yield* fixture.service.runNow;
            expect(
              report.entries.find(
                (entry) =>
                  entry.path ===
                  (resource === "dependencies"
                    ? `${fixture.worktree}/node_modules`
                    : fixture.worktree),
              ),
            ).toMatchObject({ outcome: resource === "dependencies" ? "kept" : "removed" });
            expect(yield* Deferred.await(completed)).toBe(resource === "dependencies");
          }),
        ),
      ),
  );

  it.live("cleans owned dependencies beside a separately registered linked worktree", () =>
    runCleanupTest(
      isolatedDependencies(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          yield* fixture.enableDependencies;
          const registered = `${fixture.config.worktreesDir}/registered-project`;
          yield* fixture.command(fixture.repo, [
            "worktree",
            "add",
            "-b",
            "registered",
            registered,
            "feature",
          ]);
          yield* fixture.fs.makeDirectory(`${registered}/node_modules`, { recursive: true });
          yield* fixture.fs.writeFileString(
            `${registered}/node_modules/.package-lock.json`,
            "{}\n",
          );
          fixture.setProjectRoots(projectShells([fixture.repo, registered]));
          fixture.setThreads([
            shell({
              branch: "feature",
              worktreePath: fixture.worktree,
              archivedAt: fixture.at(-DAY_MS),
            }),
            shell({
              id: ThreadId.make("registered-owner"),
              projectId: ProjectId.make("project-2"),
              branch: "registered",
              worktreePath: registered,
              archivedAt: fixture.at(-DAY_MS),
            }),
          ]);
          const report = yield* fixture.service.runNow;
          expect(
            report.entries.find((entry) => entry.path === `${fixture.worktree}/node_modules`),
          ).toMatchObject({ outcome: "removed" });
          expect(yield* fixture.fs.exists(`${fixture.worktree}/node_modules`)).toBe(false);
          expect(yield* fixture.fs.exists(`${registered}/node_modules`)).toBe(true);
        }),
      ),
    ),
  );

  it.live.each(["owned", "ownerless"] as const)(
    "remembers installed-file consumers with cwd elsewhere for %s dependencies",
    (ownership) =>
      runCleanupTest(
        Effect.gen(function* () {
          let paths: readonly string[] = [];
          const fixture = yield* cleanupFixture().pipe(
            Effect.provideService(
              WorktreeConsumers.ProcessPaths,
              Effect.sync(() => paths),
            ),
            Effect.provideService(
              GeneratedDependencies.ProcessWorkingDirectories,
              Effect.succeed([]),
            ),
          );
          yield* fixture.enableDependencies;
          if (ownership === "ownerless") fixture.setThreads([]);
          paths = [`${fixture.worktree}/node_modules/package/index.js`];
          const first = yield* fixture.service.runNow;
          expect(
            first.entries.filter((entry) => entry.worktreeResource === "dependencies"),
          ).toMatchObject([{ outcome: "kept" }]);
          const location = yield* fixture.command(fixture.worktree, [
            "rev-parse",
            "--absolute-git-dir",
          ]);
          const activity = yield* Effect.sync(() =>
            observeDependencyActivity(
              location.stdout.trim(),
              fixture.worktree,
              fixture.now,
              false,
              false,
            ),
          );
          expect(activity.lastUsedAt).toBeGreaterThanOrEqual(fixture.now);
          paths = [];
          const afterExit = yield* fixture.service.runNow;
          expect(
            afterExit.entries.filter((entry) => entry.worktreeResource === "dependencies"),
          ).toMatchObject([{ outcome: "kept" }]);
          expect(
            yield* fixture.fs.exists(`${fixture.worktree}/node_modules/package/index.js`),
          ).toBe(true);
        }),
      ),
  );

  it.live.each(["configured", "previous"] as const)(
    "removes dependencies through a symlinked parent in the %s location",
    (location) =>
      runCleanupTest(
        isolatedDependencies(
          Effect.gen(function* () {
            const fixture = yield* cleanupFixture();
            yield* fixture.enableDependencies;
            const paths = yield* fixture.moveDependencies(location, false, true);
            const report = yield* fixture.service.runNow;
            expect(report.entries[0]).toMatchObject({
              kind: "worktree",
              worktreeResource: "dependencies",
              outcome: "removed",
              path: `${paths.canonicalPath}/node_modules`,
            });
            expect(yield* fixture.fs.exists(`${paths.recordedPath}/node_modules`)).toBe(false);
            expect(yield* fixture.fs.exists(`${paths.recordedPath}/tracked.txt`)).toBe(true);
          }),
        ),
      ),
  );

  it.live("refuses a symlinked worktree leaf", () =>
    runCleanupTest(
      isolatedDependencies(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          yield* fixture.enableDependencies;
          const alias = `${fixture.config.worktreesDir}/linked-feature`;
          yield* fixture.fs.symlink(fixture.worktree, alias);
          fixture.setThreads([shell({ branch: "feature", worktreePath: alias })]);
          const report = yield* fixture.service.runNow;
          expect(report.entries[0]).toMatchObject({
            outcome: "kept",
            reason: "Dependencies: Worktree path is a symlink or its location changed",
          });
          expect(yield* fixture.fs.exists(`${fixture.worktree}/node_modules`)).toBe(true);
        }),
      ),
    ),
  );

  it.live("keeps a worktree shared by canonical and aliased owners", () =>
    runCleanupTest(
      isolatedDependencies(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          yield* fixture.enableDependencies;
          const paths = yield* fixture.moveDependencies("configured", false, true);
          fixture.setThreads([
            shell({ branch: "feature", worktreePath: paths.recordedPath }),
            shell({
              id: ThreadId.make("other"),
              branch: "feature",
              worktreePath: paths.canonicalPath,
            }),
          ]);
          const report = yield* fixture.service.runNow;
          expect(report.entries).toMatchObject([
            {
              outcome: "kept",
              reason: "Dependencies: An unarchived thread still shares this worktree",
            },
          ]);
          expect(yield* fixture.fs.exists(`${paths.canonicalPath}/node_modules`)).toBe(true);
        }),
      ),
    ),
  );

  it.live.each(["terminal", "provider", "preview", "process"] as const)(
    "keeps dependencies protected by an aliased %s workspace",
    (owner) =>
      runCleanupTest(
        Effect.gen(function* () {
          let processCwds: string[] = [];
          const fixture = yield* cleanupFixture().pipe(
            Effect.provideService(
              GeneratedDependencies.ProcessWorkingDirectories,
              Effect.sync(() => processCwds),
            ),
            Effect.provideService(DependencyMounts.MountPoints, Effect.succeed([])),
          );
          yield* fixture.enableDependencies;
          const paths = yield* fixture.moveDependencies("configured", false, true);
          // The candidate uses the real path while its owner uses the parent alias.
          fixture.setThreads([shell({ branch: "feature", worktreePath: paths.canonicalPath })]);
          if (owner === "terminal") yield* fixture.setTerminalCwd(paths.recordedPath);
          else if (owner === "provider") fixture.setOpenSessionCwd(paths.recordedPath);
          else if (owner === "preview") fixture.setPreviewPaths([paths.recordedPath]);
          else processCwds = [paths.recordedPath];
          const report = yield* fixture.service.runNow;
          expect(report.counts).toEqual({ removed: 0, kept: 1, failed: 0 });
          expect(report.entries[0]?.reason.toLowerCase()).toContain(
            owner === "provider" ? "provider session" : owner,
          );
          expect(yield* fixture.fs.exists(`${paths.canonicalPath}/node_modules`)).toBe(true);
        }),
      ),
  );

  it.live("keeps dependencies when a parent alias retargets during inspection", () =>
    runCleanupTest(
      isolatedDependencies(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          yield* fixture.enableDependencies;
          const paths = yield* fixture.moveDependencies("configured", false, true);
          const replacement = yield* fixture.fs.makeTempDirectoryScoped();
          yield* fixture.fs.makeDirectory(`${replacement}/feature`);
          fixture.onDependencyInspection(
            Effect.gen(function* () {
              yield* fixture.fs.remove(paths.cleanupDirectory);
              yield* fixture.fs.symlink(replacement, paths.cleanupDirectory);
            }).pipe(Effect.orDie),
          );
          const report = yield* fixture.service.runNow;
          expect(report.entries[0]).toMatchObject({
            outcome: "kept",
            reason: "Dependencies: Worktree path is a symlink or its location changed",
          });
          expect(yield* fixture.fs.exists(`${paths.canonicalPath}/node_modules`)).toBe(true);
        }),
      ),
    ),
  );

  it.live.each([
    ["configured", false],
    ["previous", false],
    ["configured", true],
  ] as const)(
    "removes dependencies in the %s location with missing default %s",
    ([location, missing]) =>
      runCleanupTest(
        isolatedDependencies(
          Effect.gen(function* () {
            const fixture = yield* cleanupFixture();
            yield* fixture.enableDependencies;
            yield* fixture.moveDependencies(location, missing);
            const report = yield* fixture.service.runNow;
            expect(report.entries[0]).toMatchObject({
              kind: "worktree",
              worktreeResource: "dependencies",
              outcome: "removed",
              path: `${fixture.worktree}/node_modules`,
            });
            expect(yield* fixture.fs.exists(`${fixture.worktree}/node_modules`)).toBe(false);
            expect(yield* fixture.fs.exists(`${fixture.worktree}/tracked.txt`)).toBe(true);
          }),
        ),
      ),
  );
  const isolatedDependencies = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(GeneratedDependencies.ProcessWorkingDirectories, Effect.succeed([])),
      Effect.provideService(DependencyMounts.MountPoints, Effect.succeed([])),
    );

  it.live.each(["path", "branch", "unavailable"] as const)(
    "protects historical ownership through the cleanup boundary: %s",
    (mode) =>
      runCleanupTest(
        isolatedDependencies(
          Effect.gen(function* () {
            const fixture = yield* cleanupFixture();
            yield* fixture.enableDependencies;
            if (mode === "unavailable") fixture.failHistoricalOwners();
            else
              fixture.setHistoricalOwners([
                {
                  threadId: "unresolved-legacy-owner",
                  projectId: mode === "branch" ? "project-1" : "missing-project",
                  branch: mode === "branch" ? "feature" : null,
                  worktreePath: mode === "path" ? fixture.worktree : null,
                },
              ]);
            if (mode === "branch") fixture.setThreads([]);
            const report = yield* fixture.service.runNow;
            expect(yield* fixture.fs.exists(`${fixture.worktree}/node_modules`)).toBe(true);
            expect(report.counts.removed).toBe(0);
            expect(
              report.entries.some((entry) =>
                mode === "unavailable"
                  ? entry.outcome === "failed"
                  : entry.reason.includes(
                      mode === "branch" ? "history still names" : "historical owner",
                    ),
              ),
            ).toBe(true);
          }),
        ),
      ),
  );

  it.live("counts removed dependency installs and their allocated-byte estimate", () =>
    runCleanupTest(
      isolatedDependencies(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          yield* fixture.enableDependencies;
          const dependencyPath = `${fixture.worktree}/node_modules`;
          const sizes = yield* Effect.forEach(
            [
              dependencyPath,
              `${dependencyPath}/.package-lock.json`,
              `${dependencyPath}/package`,
              `${dependencyPath}/package/index.js`,
            ],
            (file) => Effect.promise(() => NodeFSP.lstat(file)),
            { concurrency: 4 },
          );
          const estimatedBytes = sizes.reduce((bytes, stat) => bytes + stat.blocks * 512, 0);
          const report = yield* fixture.service.runNow;
          expect(report.counts).toEqual({ removed: 1, kept: 0, failed: 0 });
          expect(report.entries).toMatchObject([
            {
              kind: "worktree",
              worktreeResource: "dependencies",
              outcome: "removed",
              path: dependencyPath,
              threadId: "thread-1",
              threadTitle: "Thread",
              bytes: estimatedBytes,
              files: null,
            },
          ]);
          expect(report.bytesFreed).toBe(estimatedBytes);
          expect(report.entries[0]?.reason).toContain("estimated");
          const legacyReport = decodeLegacyCleanupReport(encodeCleanupReport(report));
          expect(legacyReport.entries[0]).toMatchObject({
            kind: "worktree",
            path: dependencyPath,
            reason: expect.stringMatching(/^Dependencies:/),
            bytes: estimatedBytes,
          });
          expect(legacyReport.entries[0]).not.toHaveProperty("worktreeResource");
          expect(yield* fixture.fs.exists(dependencyPath)).toBe(false);
          expect(yield* fixture.fs.exists(`${fixture.worktree}/tracked.txt`)).toBe(true);
          expect((yield* fixture.service.runNow).entries).toEqual([]);
        }),
      ),
    ),
  );

  it.live("reports a native dependency deletion failure instead of a removal", () =>
    runCleanupTest(
      isolatedDependencies(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          yield* fixture.enableDependencies;
          vi.mocked(NodeFSP.rm).mockRejectedValueOnce(new Error("test deletion denied"));
          const report = yield* fixture.service.runNow;
          expect(report.counts).toEqual({ removed: 0, kept: 0, failed: 1 });
          expect(report.entries[0]).toMatchObject({
            kind: "worktree",
            worktreeResource: "dependencies",
            outcome: "failed",
            bytes: null,
          });
          expect(report.entries[0]?.reason).toContain("test deletion denied");
          expect(report.bytesFreed).toBe(0);
          expect(yield* fixture.fs.exists(`${fixture.worktree}/node_modules`)).toBe(true);
        }),
      ),
    ),
  );

  it.live("explains when an old install is protected by a preview", () =>
    runCleanupTest(
      isolatedDependencies(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          yield* fixture.enableDependencies;
          fixture.setPreviewPaths([fixture.worktree]);
          const report = yield* fixture.service.runNow;
          expect(report.counts).toEqual({ removed: 0, kept: 1, failed: 0 });
          expect(report.entries[0]).toMatchObject({
            kind: "worktree",
            worktreeResource: "dependencies",
            outcome: "kept",
            bytes: null,
            reason:
              "Dependencies: A preview is using this worktree, or preview ownership could not be checked",
          });
          expect(report.bytesFreed).toBe(0);
          expect(yield* fixture.fs.exists(`${fixture.worktree}/node_modules`)).toBe(true);
        }),
      ),
    ),
  );

  it.live("reports a final process-inventory refusal as kept", () =>
    runCleanupTest(
      Effect.gen(function* () {
        let inventories = 0;
        const fixture = yield* cleanupFixture().pipe(
          Effect.provideService(
            GeneratedDependencies.ProcessWorkingDirectories,
            Effect.sync(() => (++inventories === 1 ? [] : null)),
          ),
          Effect.provideService(DependencyMounts.MountPoints, Effect.succeed([])),
        );
        yield* fixture.enableDependencies;
        const report = yield* fixture.service.runNow;
        expect(report.counts).toEqual({ removed: 0, kept: 1, failed: 0 });
        expect(report.entries[0]).toMatchObject({
          kind: "worktree",
          worktreeResource: "dependencies",
          outcome: "kept",
          bytes: null,
          reason: "Dependencies: Active process inspection is unavailable",
        });
        expect(report.bytesFreed).toBe(0);
        expect(yield* fixture.fs.exists(`${fixture.worktree}/node_modules`)).toBe(true);
      }),
    ),
  );
});

const scratchCleanupFixture = (realSuspension = false) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW_MS);
    const fixture = yield* cleanupFixture(
      undefined,
      undefined,
      undefined,
      undefined,
      Duration.zero,
      realSuspension,
    );
    const scratchRoot = `${fixture.config.baseDir}/scratch`;
    const scratch = `${scratchRoot}/2026-06-01-notes`;
    yield* fixture.fs.makeDirectory(scratch, { recursive: true });
    yield* fixture.fs.writeFileString(`${scratch}/notes.txt`, "keep these notes\n");
    const owner = shell({ worktreePath: scratch, archivedAt: at(-10 * DAY_MS) });
    fixture.setThreads([owner]);
    fixture.setProjectRoots([{ id: owner.projectId, workspaceRoot: scratchRoot }]);
    return { ...fixture, scratchRoot, scratch, owner };
  });

describe("scratch workspace cleanup", () => {
  it.effect.each([false, true])(
    "keeps deleted branchless Git threads outside scratch cleanup (overlapping root: %s)",
    (overlap) =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fixture = yield* cleanupFixture(
            undefined,
            undefined,
            undefined,
            undefined,
            Duration.zero,
            true,
          );
          const worktree = overlap ? `${fixture.config.baseDir}/scratch/topic` : fixture.worktree;
          if (overlap) {
            yield* fixture.fs.makeDirectory(`${fixture.config.baseDir}/scratch`);
            yield* fixture.command(fixture.repo, ["worktree", "move", fixture.worktree, worktree]);
            fixture.setManagedWorktreeDirectories(fixture.config.baseDir, []);
          }
          fixture.setThreads([]);
          fixture.setDeletedThreads([
            shell({ branch: null, worktreePath: worktree, deletedAt: at(-10 * DAY_MS) }),
          ]);
          const report = yield* fixture.service.runNow;
          expect(
            report.entries
              .filter((entry) => entry.path === worktree)
              .every((entry) => entry.outcome === "kept"),
          ).toBe(true);
          expect(yield* fixture.fs.exists(worktree)).toBe(true);
        }),
      ),
  );

  it.effect.each(["use", "restore", "unverified use"] as const)(
    "keeps scratch after recent workspace %s until the inactivity limit passes",
    (activity) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* scratchCleanupFixture(true);
          if (activity === "restore") yield* fixture.service.runNow;
          if (activity === "unverified use")
            yield* fixture.savedWorkspaceRegistry!.recordUnverifiedUse(
              fixture.scratch,
              DateTime.formatIso(at(0)),
            );
          else
            yield* fixture.acquisition!.acquire({
              path: fixture.scratch,
              threadId: fixture.owner.id,
              purpose: "editor",
            });
          const report = yield* fixture.service.runNow;
          expect(report.entries).toContainEqual(
            expect.objectContaining({
              path: fixture.scratch,
              outcome: "kept",
              reason: "Scratch workspace is still within the inactivity limit",
            }),
          );
          expect(yield* fixture.fs.readFileString(`${fixture.scratch}/notes.txt`)).toBe(
            "keep these notes\n",
          );
          yield* TestClock.adjust("9 days");
          expect((yield* fixture.service.runNow).entries).toContainEqual(
            expect.objectContaining({ path: fixture.scratch, outcome: "removed" }),
          );
        }),
      ),
  );

  it.effect("identifies an idle scratch folder without reporting it as running", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture();
        const scratch = `${fixture.config.baseDir}/scratch/2026-06-01-notes`;
        yield* fixture.fs.makeDirectory(scratch, { recursive: true });
        yield* fixture.fs.writeFileString(`${scratch}/notes.txt`, "keep these notes\n");
        const owner = shell({ worktreePath: scratch });
        fixture.setThreads([owner]);
        fixture.setProjectRoots([
          { id: owner.projectId, workspaceRoot: `${fixture.config.baseDir}/scratch` },
        ]);
        const report = yield* fixture.service.runNow;
        expect(report.entries).toContainEqual(
          expect.objectContaining({
            path: scratch,
            outcome: "kept",
            reason: "Scratch workspace belongs to a thread that is not archived or deleted",
          }),
        );
        expect(yield* fixture.fs.readFileString(`${scratch}/notes.txt`)).toBe("keep these notes\n");
      }),
    ),
  );

  it.effect.each(["archived", "deleted"] as const)(
    "saves and removes an old %s scratch workspace through the real recovery service",
    (state) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* scratchCleanupFixture(true);
          if (state === "deleted") {
            fixture.setThreads([]);
            fixture.setDeletedThreads([
              { ...fixture.owner, deletedAt: at(-10 * DAY_MS), updatedAt: at(-10 * DAY_MS) },
            ]);
          }
          const report = yield* fixture.service.runNow;
          expect(report.entries).toContainEqual(
            expect.objectContaining({
              path: fixture.scratch,
              outcome: "removed",
              bytes: null,
              reason:
                "Scratch workspace has no Git history, so a copy was saved before removal. Restore it from Saved Workspaces.",
            }),
          );
          expect(yield* fixture.fs.exists(fixture.scratch)).toBe(false);
          const saved = yield* fixture.savedWorkspaces!.list({}, { allowOrphans: true });
          expect(saved.entries).toMatchObject([
            { kind: "scratch", state: "suspended", head: null, ownerThreadIds: [fixture.owner.id] },
          ]);
          if (state === "archived") {
            expect(
              yield* fixture.acquisition!.acquire({
                path: `${fixture.scratch}/notes.txt`,
                threadId: fixture.owner.id,
                purpose: "file-write",
              }),
            ).toMatchObject({ path: `${fixture.scratch}/notes.txt`, restored: true, branch: null });
            expect(yield* fixture.fs.readFileString(`${fixture.scratch}/notes.txt`)).toBe(
              "keep these notes\n",
            );
          }
        }),
      ),
  );

  it.effect.each([
    "under the limit",
    "recent archive",
    "active",
    "preview",
    "process",
    "terminal",
    "provider",
    "shared active owner",
    "symlink",
    "outside root",
    "pending work",
    "disabled",
    "Git metadata",
  ] as const)("keeps scratch contents with %s", (scenario) =>
    runCleanupTest(
      Effect.gen(function* () {
        let processPaths: string[] = [];
        const fixture = yield* scratchCleanupFixture(scenario === "Git metadata").pipe(
          Effect.provideService(
            WorktreeConsumers.ProcessPaths,
            Effect.sync(() => processPaths),
          ),
        );
        let owner = fixture.owner;
        if (scenario === "Git metadata") yield* fixture.fs.makeDirectory(`${fixture.scratch}/.git`);
        if (scenario === "under the limit") owner = { ...owner, latestUserMessageAt: at(-DAY_MS) };
        if (scenario === "recent archive") owner = { ...owner, archivedAt: at(-DAY_MS) };
        if (scenario === "active")
          owner = { ...owner, activeRunId: RunId.make("active-scratch"), status: "running" };
        if (scenario === "preview") fixture.setPreviewPaths([fixture.scratch]);
        if (scenario === "terminal") yield* fixture.setTerminalCwd(fixture.scratch);
        if (scenario === "provider") fixture.setOpenSessionCwd(fixture.scratch);
        if (scenario === "pending work")
          owner = {
            ...owner,
            pendingBackgroundTasks: [{ taskId: "pending-scratch", kind: "command" }],
          };
        if (scenario === "process") processPaths = [`${fixture.scratch}/notes.txt`];
        if (scenario === "disabled") fixture.setRetention(null);
        let retained = fixture.scratch;
        if (scenario === "symlink") {
          retained = `${fixture.config.baseDir}/kept-scratch`;
          yield* fixture.fs.rename(fixture.scratch, retained);
          yield* fixture.fs.symlink(retained, fixture.scratch);
        }
        if (scenario === "outside root") {
          retained = `${fixture.config.baseDir}/outside-scratch`;
          yield* fixture.fs.rename(fixture.scratch, retained);
          owner = { ...owner, worktreePath: retained };
        }
        fixture.setThreads([
          owner,
          ...(scenario === "shared active owner"
            ? [
                shell({
                  id: ThreadId.make("scratch-other-owner"),
                  worktreePath: fixture.scratch,
                  status: "running",
                  archivedAt: at(-10 * DAY_MS),
                }),
              ]
            : []),
        ]);
        const report = yield* fixture.service.runNow;
        expect(report.entries).toContainEqual(
          expect.objectContaining({ path: retained, outcome: "kept" }),
        );
        expect(report.entries.some((entry) => entry.outcome === "failed")).toBe(false);
        if (scenario === "Git metadata")
          expect(yield* fixture.savedWorkspaceRegistry!.list).toEqual([]);
        expect(yield* fixture.fs.readFileString(`${retained}/notes.txt`)).toBe(
          "keep these notes\n",
        );
      }),
    ),
  );

  it.effect("keeps scratch files when activity starts after their saved copy is captured", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* scratchCleanupFixture(true);
        fixture.onScratchBoundary((phase) => {
          if (phase === "verifying")
            fixture.setThreads([
              { ...fixture.owner, status: "running", activeRunId: RunId.make("late-run") },
            ]);
        });
        const report = yield* fixture.service.runNow;
        expect(report.entries).toContainEqual(
          expect.objectContaining({ path: fixture.scratch, outcome: "failed" }),
        );
        expect(yield* fixture.fs.readFileString(`${fixture.scratch}/notes.txt`)).toBe(
          "keep these notes\n",
        );
      }),
    ),
  );
});

const seedCompilerOutput = Effect.fnUntraced(function* (
  fixture: Effect.Success<ReturnType<typeof cleanupFixture>>,
  root: string,
  usedAt: number,
) {
  const configRoot = root.startsWith("apps/")
    ? root.split("/").slice(0, 2).join("/")
    : "native/resource-monitor";
  yield* fixture.fs.makeDirectory(`${fixture.worktree}/${configRoot}`, { recursive: true });
  const sources = root.startsWith("apps/")
    ? [
        ["package.json", '{"name":"generic-app"}\n'],
        ["vite.config.ts", 'export default { build: { outDir: "dist" } };\n'],
      ]
    : [
        ["Cargo.toml", '[package]\nname = "generic-monitor"\nversion = "0.1.0"\n'],
        ["Cargo.lock", "version = 4\n"],
      ];
  for (const [file, content] of sources)
    yield* fixture.fs.writeFileString(`${fixture.worktree}/${configRoot}/${file}`, content!);
  yield* fixture.command(fixture.worktree, ["add", configRoot]);
  yield* fixture.command(fixture.worktree, [
    "commit",
    "--allow-empty",
    "-m",
    "generic compiler sources",
  ]);
  const stage = yield* Effect.sync(() => createGeneratedBuildStage(fixture.worktree, root)!);
  yield* fixture.fs.makeDirectory(`${stage.directory}/assets`);
  yield* fixture.fs.writeFileString(
    `${stage.directory}/assets/emitted.bin`,
    "compiler-emitted bytes\n",
  );
  yield* Effect.sync(() => stage.publish(usedAt));
});

const seedObservationResources = Effect.fnUntraced(function* (
  fixture: Effect.Success<ReturnType<typeof cleanupFixture>>,
) {
  yield* fixture.enableDependencies;
  fixture.setDependencyRetention(14);
  yield* seedCompilerOutput(fixture, "apps/web/dist", fixture.now - 4 * DAY_MS);
  yield* seedCompilerOutput(fixture, "apps/server/dist", fixture.now - 4 * DAY_MS);
  const other = `${fixture.config.worktreesDir}/observation-other`;
  yield* fixture.command(fixture.repo, [
    "worktree",
    "add",
    "-b",
    "observation-other",
    other,
    "feature",
  ]);
  yield* fixture.fs.makeDirectory(`${other}/node_modules/package`, { recursive: true });
  yield* fixture.fs.writeFileString(`${other}/node_modules/.package-lock.json`, "{}\n");
  yield* fixture.fs.writeFileString(
    `${other}/node_modules/package/index.js`,
    "module.exports = 2;\n",
  );
  yield* seedCompilerOutput(
    { ...fixture, worktree: other },
    "native/resource-monitor/target/debug",
    fixture.now - 4 * DAY_MS,
  );
  for (const cwd of [fixture.worktree, other]) {
    const location = yield* fixture.command(cwd, ["rev-parse", "--absolute-git-dir"]);
    yield* Effect.sync(() =>
      observeDependencyActivity(location.stdout.trim(), cwd, fixture.now - 4 * DAY_MS, true),
    );
  }
  return other;
});

const disposableEntries = (report: StorageCleanupReport) =>
  report.entries.filter(
    (entry) =>
      entry.worktreeResource === "dependencies" || entry.worktreeResource === "generated-builds",
  );

describe("saved workspace retention across cleanup resources", () => {
  it.live.each([
    ["Workspace needs review: unrepresentable filename at /workspace/bad-name", true],
    ["Workspace needs review: unsupported Git index extension at /workspace/.git/index", true],
    ["Workspace needs review: external hardlink at /workspace/linked.txt", true],
    ["Workspace needs review: unsupported hardlink at /workspace/linked.txt", true],
    ["Workspace needs review: preservation limit at /workspace/large.bin", true],
    ["Workspace kept: file changed during capture at /workspace/changing.txt", false],
    ["Workspace kept: file changed after capture at /workspace/changing.txt", false],
  ] as const)(
    "reports the stable save failure category while protecting sibling resources: %s",
    ([reason, needsReview]) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          yield* fixture.enableDependencies;
          fixture.setDependencyRetention(3);
          fixture.setRetention(8);
          yield* seedCompilerOutput(fixture, "apps/web/dist", fixture.now - 4 * DAY_MS);
          fixture.protectSavedWorkspace(fixture.worktree, reason);
          const report = yield* fixture.service.runNow;
          const checkout = report.entries.find(
            (entry) => entry.path === fixture.worktree && entry.worktreeResource === undefined,
          );
          expect(checkout).toMatchObject({ outcome: needsReview ? "failed" : "kept", reason });
          expect(report.counts.failed).toBe(needsReview ? 1 : 0);
          expect(disposableEntries(report)).toHaveLength(2);
          expect(disposableEntries(report).every((entry) => entry.outcome === "kept")).toBe(true);
          expect(yield* fixture.fs.exists(`${fixture.worktree}/node_modules`)).toBe(true);
          expect(yield* fixture.fs.exists(`${fixture.worktree}/apps/web/dist`)).toBe(true);
          expect(yield* fixture.fs.readFileString(`${fixture.worktree}/tracked.txt`)).toBe(
            "original\n",
          );
          const firstDisposable = report.entries.findIndex(
            (entry) => entry.worktreeResource !== undefined,
          );
          expect(firstDisposable).toBeGreaterThanOrEqual(0);
          expect(report.entries.indexOf(checkout!) < firstDisposable).toBe(needsReview);
        }),
      ),
  );

  it.live.each(["removed", "recent", "failed"] as const)(
    "permits an automatic capture retry only after dependencies are %s",
    (outcome) =>
      runCleanupTest(
        Effect.gen(function* () {
          const registry = yield* SuspensionRegistry.WorktreeSuspensionRegistry.pipe(
            Effect.provide(SuspensionRegistry.layer),
          );
          const fixture = yield* cleanupFixture(undefined, undefined, undefined, registry);
          yield* fixture.enableDependencies;
          fixture.setDependencyRetention(3);
          yield* seedCompilerOutput(fixture, "apps/web/dist", fixture.now - 4 * DAY_MS);
          const failed: SuspensionRegistry.CheckoutAuthority = {
            checkoutId: "failed-checkout",
            repositoryRoot: fixture.repo,
            path: fixture.worktree,
            aliases: [fixture.worktree],
            owners: [
              {
                threadId: ThreadId.make("thread-1"),
                projectId: ProjectId.make("project-1"),
                worktreePath: fixture.worktree,
                branch: "feature",
                generation: null,
              },
            ],
            summary: {
              checkoutId: "failed-checkout",
              generation: 0,
              state: "active",
              snapshotId: null,
              lastRestoredAt: null,
              keepWorkspace: false,
            },
            history: [],
            blockedReason: "Workspace kept: a file exceeds the preservation limit.",
            captureFailure: {
              operationId: "failed-capture",
              reason: "Workspace kept: a file exceeds the preservation limit.",
            },
            lastWorkspaceUseAt: DateTime.formatIso(fixture.at(-30 * DAY_MS)),
          };
          yield* registry.put(failed, null);
          if (outcome === "recent") {
            const location = yield* fixture.command(fixture.worktree, [
              "rev-parse",
              "--absolute-git-dir",
            ]);
            yield* Effect.sync(() =>
              observeDependencyActivity(
                location.stdout.trim(),
                fixture.worktree,
                fixture.now,
                true,
              ),
            );
          }
          using _removalFailure =
            outcome === "failed"
              ? vi.spyOn(NodeFSP, "rm").mockRejectedValueOnce(new Error("fixture removal failed"))
              : undefined;
          const report = yield* fixture.service.runNow;
          expect(disposableEntries(report)).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                worktreeResource: "dependencies",
                outcome:
                  outcome === "removed" ? "removed" : outcome === "recent" ? "kept" : "failed",
              }),
              expect.objectContaining({
                worktreeResource: "generated-builds",
                outcome: "kept",
                reason: expect.stringContaining(failed.captureFailure!.reason),
              }),
            ]),
          );
          expect(yield* fixture.fs.exists(`${fixture.worktree}/node_modules`)).toBe(
            outcome !== "removed",
          );
          expect(yield* fixture.fs.readFileString(`${fixture.worktree}/tracked.txt`)).toBe(
            "original\n",
          );
          expect(
            yield* fixture.fs.readFileString(
              `${fixture.worktree}/apps/web/dist/assets/emitted.bin`,
            ),
          ).toBe("compiler-emitted bytes\n");
          expect(yield* registry.list).toEqual([
            {
              ...failed,
              captureFailure: {
                ...failed.captureFailure!,
                ...(outcome === "removed" ? { retryOnce: true } : {}),
              },
            },
          ]);
          expect(yield* registry.automaticProtection(fixture.worktree)).toBe(
            failed.captureFailure!.reason,
          );
        }),
      ),
  );

  it.live.each([
    ["held", "owned"],
    ["saved operation", "ownerless"],
    ["unavailable authority", "deleted"],
  ] as const)(
    "retains dependencies and verified builds with %s and %s ownership",
    ([protection, ownership]) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          yield* fixture.enableDependencies;
          fixture.setDependencyRetention(3);
          yield* seedCompilerOutput(fixture, "apps/web/dist", fixture.now - 4 * DAY_MS);
          if (ownership !== "owned") fixture.setThreads([]);
          if (ownership === "deleted") {
            const deleted = shell({
              branch: "feature",
              worktreePath: fixture.worktree,
              createdAt: fixture.at(-40 * DAY_MS),
              updatedAt: fixture.at(-30 * DAY_MS),
              deletedAt: fixture.at(-30 * DAY_MS),
            });
            fixture.setDeletedDependencyRows([
              {
                payload_json: encodeFullThread(
                  decodeFullThread({
                    ...deleted,
                    createdAt: DateTime.formatIso(deleted.createdAt),
                    updatedAt: DateTime.formatIso(deleted.updatedAt),
                    deletedAt: DateTime.formatIso(deleted.deletedAt!),
                  }),
                ),
                workspaceRoot: fixture.repo,
                latestEventAt: null,
              },
            ]);
          }
          const reason =
            protection === "held"
              ? "Keep workspace is enabled."
              : protection === "saved operation"
                ? "The workspace is protected by a saved-workspace operation."
                : "Saved workspace authority could not be verified; files were retained.";
          if (protection === "unavailable authority")
            fixture.failSavedWorkspaceAuthority(fixture.worktree);
          else fixture.protectSavedWorkspace(fixture.worktree, reason);
          const report = yield* fixture.service.runNow;
          expect(disposableEntries(report)).toHaveLength(2);
          expect(disposableEntries(report)).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                worktreeResource: "dependencies",
                outcome: "kept",
                reason: expect.stringContaining(reason),
              }),
              expect.objectContaining({
                worktreeResource: "generated-builds",
                outcome: "kept",
                reason: expect.stringContaining(reason),
              }),
            ]),
          );
          expect(
            yield* fixture.fs.readFileString(`${fixture.worktree}/node_modules/package/index.js`),
          ).toBe("module.exports = 1;\n");
          expect(
            yield* fixture.fs.readFileString(
              `${fixture.worktree}/apps/web/dist/assets/emitted.bin`,
            ),
          ).toBe("compiler-emitted bytes\n");
          expect(yield* fixture.fs.readFileString(`${fixture.worktree}/tracked.txt`)).toBe(
            "original\n",
          );
          expect(report.bytesFreed).toBe(0);
        }),
      ),
  );

  it.live.each(["held", "unavailable authority"] as const)(
    "keeps %s resources while reclaiming a healthy sibling",
    (protection) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          const sibling = yield* seedObservationResources(fixture);
          fixture.setDependencyRetention(3);
          if (protection === "held")
            fixture.protectSavedWorkspace(fixture.worktree, "Keep workspace is enabled.");
          else fixture.failSavedWorkspaceAuthority(fixture.worktree);
          const report = yield* fixture.service.runNow;
          const retained = disposableEntries(report).filter((entry) =>
            entry.path?.startsWith(fixture.worktree),
          );
          expect(retained).toHaveLength(2);
          expect(retained.every((entry) => entry.outcome === "kept")).toBe(true);
          expect(
            disposableEntries(report).filter((entry) => entry.path?.startsWith(sibling)),
          ).toMatchObject([{ outcome: "removed" }, { outcome: "removed" }]);
          expect(
            yield* fixture.fs.exists(`${fixture.worktree}/node_modules/package/index.js`),
          ).toBe(true);
          expect(
            yield* fixture.fs.exists(`${fixture.worktree}/apps/web/dist/assets/emitted.bin`),
          ).toBe(true);
          expect(yield* fixture.fs.exists(`${sibling}/node_modules`)).toBe(false);
          expect(
            yield* fixture.fs.exists(
              `${sibling}/native/resource-monitor/target/debug/assets/emitted.bin`,
            ),
          ).toBe(false);
        }),
      ),
  );

  it.live.each(["held", "saved operation", "unavailable authority"] as const)(
    "keeps whole source for %s",
    (protection) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          const reason =
            protection === "held"
              ? "Keep workspace is enabled."
              : protection === "saved operation"
                ? "The workspace is protected by a saved-workspace operation."
                : "Saved workspace authority could not be verified; files were retained.";
          if (protection === "unavailable authority")
            fixture.failSavedWorkspaceAuthority(fixture.worktree);
          else fixture.protectSavedWorkspace(fixture.worktree, reason);
          const report = yield* fixture.service.runNow;
          expect(checkoutEntries(report)).toContainEqual(
            expect.objectContaining({
              path: fixture.worktree,
              outcome: "kept",
              reason: expect.stringContaining(reason),
            }),
          );
          expect(yield* fixture.fs.readFileString(`${fixture.worktree}/tracked.txt`)).toBe(
            "original\n",
          );
        }),
      ),
  );

  it.live("rechecks saved workspace protection after whole-source measurement", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* pausedMeasurementFixture();
        const run = yield* fixture.service.runNow.pipe(Effect.forkChild);
        yield* Deferred.await(fixture.measuring);
        fixture.protectSavedWorkspace(fixture.worktree, "Keep workspace is enabled.");
        yield* Deferred.succeed(fixture.resume, undefined);
        const report = yield* Fiber.join(run);
        expect(checkoutEntries(report)).toContainEqual(
          expect.objectContaining({
            outcome: "kept",
            reason: expect.stringContaining("Keep workspace is enabled."),
          }),
        );
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
      }),
    ),
  );
});

describe("automatic cleanup churn", () => {
  it.effect("changes the running timer and alternates the periodic cleanup groups", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture(
          {
            ...DEFAULT_SERVER_SETTINGS.storageCleanup,
            worktreeDependenciesAfterDays: 8,
            logsAfterDays: 8,
          },
          undefined,
          undefined,
          undefined,
          null,
        );
        yield* fixture.enableDependencies;
        const reports = yield* Queue.unbounded<StorageCleanupReport>();
        yield* fixture.service.reports.pipe(
          Stream.filter(
            (report): report is StorageCleanupReport => report?.trigger === "automatic",
          ),
          Stream.runForEach((report) => Queue.offer(reports, report)),
          Effect.forkScoped,
        );
        yield* fixture.activate();
        yield* fixture.publishSettings({
          ...fixture.settings,
          storageCleanupSchedule: {
            intervalMinutes: 10,
            alternateGroups: true,
            deferDuringTimeMachine: false,
          },
        });
        yield* TestClock.adjust("9 minutes");
        expect(yield* fixture.service.latestReport).toBeNull();
        yield* TestClock.adjust("1 minute");
        const outputs = yield* Queue.take(reports);
        yield* fixture.service.drain;
        expect(outputs.entries.some((entry) => entry.worktreeResource === "dependencies")).toBe(
          true,
        );
        expect(outputs.entries.some((entry) => entry.kind === "logs")).toBe(false);
        expect(fixture.suspensionSweeps()).toBe(0);
        yield* TestClock.adjust("10 minutes");
        const housekeeping = yield* Queue.take(reports);
        yield* fixture.service.drain;
        expect(housekeeping.entries.some((entry) => entry.kind === "logs")).toBe(true);
        expect(
          housekeeping.entries.some((entry) => entry.worktreeResource === "dependencies"),
        ).toBe(false);
        expect(fixture.suspensionSweeps()).toBe(1);
      }),
    ),
  );

  it.effect("defers automatic cleanup for backup and runs the same group after the backup", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        let backupRunning = true;
        const probes = yield* Queue.unbounded<void>();
        const fixture = yield* cleanupFixture().pipe(
          Effect.provideService(
            TimeMachineBackupStatus,
            Effect.gen(function* () {
              yield* Queue.offer(probes, undefined);
              return backupRunning ? "running" : "idle";
            }),
          ),
        );
        fixture.setSettings({
          storageCleanupSchedule: {
            intervalMinutes: 60,
            alternateGroups: true,
            deferDuringTimeMachine: true,
          },
        });
        const reports = yield* Queue.unbounded<StorageCleanupReport>();
        yield* fixture.service.reports.pipe(
          Stream.filter(
            (report): report is StorageCleanupReport => report?.trigger === "automatic",
          ),
          Stream.runForEach((report) => Queue.offer(reports, report)),
          Effect.forkScoped,
        );
        yield* fixture.activate();
        yield* Queue.take(probes);
        yield* fixture.service.drain;
        expect(yield* fixture.service.latestReport).toBeNull();
        expect((yield* fixture.service.runNow).trigger).toBe("manual");
        expect(fixture.suspensionSweeps()).toBe(1);
        backupRunning = false;
        yield* TestClock.adjust(BACKUP_RETRY_DELAY);
        yield* Queue.take(probes);
        expect((yield* Queue.take(reports)).trigger).toBe("automatic");
        expect(fixture.suspensionSweeps()).toBe(1);
      }),
    ),
  );

  it.live("does not start another pass for provider updates after cleanup becomes idle", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        yield* fixture.enableDependencies;
        fixture.setDependencyRetention(90);
        const send = yield* Deferred.make<void>();
        const handled = yield* Deferred.make<void>();
        yield* fixture.activate(
          Stream.fromEffect(Deferred.await(send)).pipe(
            Stream.flatMap(() =>
              Stream.make({
                id: EventId.make("unrelated-provider-stop"),
                threadId: ThreadId.make("unrelated-thread"),
                occurredAt: fixture.at(0),
                type: "provider-session.updated" as const,
                payload: {
                  id: ProviderSessionId.make("unrelated-session"),
                  driver: ProviderDriverKind.make("codex"),
                  providerInstanceId: ProviderInstanceId.make("codex"),
                  status: "stopped" as const,
                  cwd: fixture.repo,
                  model: null,
                  capabilities: CodexProviderCapabilities,
                  createdAt: fixture.at(0),
                  updatedAt: fixture.at(0),
                  lastError: null,
                },
              }),
            ),
            Stream.ensuring(Deferred.succeed(handled, undefined)),
          ),
        );
        yield* fixture.service.reports.pipe(
          Stream.filter((report) => report !== null),
          Stream.take(1),
          Stream.runDrain,
        );
        yield* fixture.service.drain;
        const calls = fixture.resourceGitCalls.length;
        yield* Deferred.succeed(send, undefined);
        yield* Deferred.await(handled);
        yield* fixture.service.drain;
        expect(fixture.resourceGitCalls).toHaveLength(calls);
        const audit = yield* fixture.fs.readFileString(
          `${fixture.config.logsDir}/storage-cleanup.audit.ndjson`,
        );
        expect(
          audit.split("\n").filter((line) => line.includes('"event":"sweep-finish"')),
        ).toHaveLength(1);
        expect(fixture.suspensionSweeps()).toBe(1);
      }),
    ),
  );

  it.live.each(["provider burst", "settings burst", "deletion burst", "manual request"] as const)(
    "coalesces a %s while an automatic pass is running",
    (change) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          yield* fixture.enableDependencies;
          fixture.setDependencyRetention(90);
          const location = yield* fixture.command(fixture.worktree, [
            "rev-parse",
            "--absolute-git-dir",
          ]);
          observeDependencyActivity(
            location.stdout.trim(),
            fixture.worktree,
            fixture.now - 4 * DAY_MS,
            true,
          );
          const inspecting = yield* Deferred.make<void>();
          const resume = yield* Deferred.make<void>();
          const sendEvents = yield* Deferred.make<void>();
          const eventsHandled = yield* Deferred.make<void>();
          fixture.onDependencyInspection(
            Deferred.succeed(inspecting, undefined).pipe(Effect.andThen(Deferred.await(resume))),
            "GeneratedDependencies.observe",
          );
          const events = Array.from({ length: 12 }, (_, index): OrchestrationV2DomainEvent => {
            const base = {
              id: EventId.make(`cleanup-burst-${index}`),
              threadId: ThreadId.make("thread-1"),
              occurredAt: fixture.at(index),
            };
            return change === "deletion burst"
              ? ({
                  ...base,
                  type: "thread.deleted",
                  payload: {
                    ...shell({ worktreePath: fixture.worktree }),
                    deletedAt: fixture.at(index),
                  },
                } as OrchestrationV2DomainEvent)
              : {
                  ...base,
                  type: "provider-session.updated",
                  payload: {
                    id: ProviderSessionId.make("cleanup-session"),
                    driver: ProviderDriverKind.make("codex"),
                    providerInstanceId: ProviderInstanceId.make("codex"),
                    status: index % 2 === 0 ? "stopped" : "error",
                    cwd: fixture.worktree,
                    model: null,
                    capabilities: CodexProviderCapabilities,
                    createdAt: fixture.at(0),
                    updatedAt: fixture.at(index),
                    lastError: null,
                  },
                };
          });
          yield* fixture.activate(
            Stream.fromEffect(Deferred.await(sendEvents)).pipe(
              Stream.flatMap(() => Stream.fromIterable(events)),
              Stream.concat(
                Stream.fromEffect(Deferred.succeed(eventsHandled, undefined)).pipe(Stream.drain),
              ),
            ),
          );
          yield* Deferred.await(inspecting);
          yield* Deferred.succeed(sendEvents, undefined);
          yield* Deferred.await(eventsHandled);
          if (change === "settings burst") {
            for (const days of [80, 70, 60]) {
              yield* fixture.publishSettings({
                ...fixture.settings,
                storageCleanup: {
                  ...fixture.settings.storageCleanup,
                  worktreeDependenciesAfterDays: days,
                },
              });
            }
          }
          const manual =
            change === "manual request" ? yield* Effect.forkChild(fixture.service.runNow) : null;
          yield* Deferred.succeed(resume, undefined);
          if (manual !== null) expect((yield* Fiber.join(manual)).trigger).toBe("manual");
          yield* fixture.service.drain;
          const audit = yield* fixture.fs.readFileString(
            `${fixture.config.logsDir}/storage-cleanup.audit.ndjson`,
          );
          const finishes = audit
            .split("\n")
            .filter((line) => line.includes('"event":"sweep-finish"'));
          expect(finishes.filter((line) => line.includes('"trigger":"automatic"'))).toHaveLength(
            change === "settings burst" || change === "deletion burst" ? 2 : 1,
          );
          expect(finishes.filter((line) => line.includes('"trigger":"manual"'))).toHaveLength(
            change === "manual request" ? 1 : 0,
          );
          expect(fixture.suspensionSweeps()).toBe(
            change === "settings burst" || change === "manual request" ? 2 : 1,
          );
          expect(
            yield* fixture.fs.exists(`${fixture.worktree}/node_modules/package/index.js`),
          ).toBe(true);
        }),
      ),
  );

  it.effect("targets deletion cleanup without rechecking unrelated worktrees", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fs = yield* FileSystem.FileSystem;
        const directories: string[] = [];
        const fixture = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeAfterDays: null,
          worktreeOnDelete: true,
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readDirectory: (directory, options) => {
              directories.push(directory);
              return fs.readDirectory(directory, options);
            },
          }),
        );
        yield* fixture.enableDependencies;
        fixture.setSettings({
          storageCleanup: { ...fixture.settings.storageCleanup, worktreeOnDelete: true },
        });
        const owners = [shell({ worktreePath: fixture.worktree, branch: "feature" })];
        for (let index = 0; index < 7; index++) {
          const branch = index === 6 ? "zz-deletion-target" : `priority-${index}`;
          const worktreePath = `${fixture.config.worktreesDir}/${branch}`;
          yield* fixture.command(fixture.repo, ["worktree", "add", "-b", branch, worktreePath]);
          owners.push(shell({ id: ThreadId.make(branch), branch, worktreePath }));
        }
        fixture.setThreads(owners);
        fixture.setStoredWorktreePaths(owners.map((owner) => owner.worktreePath!));
        const target = owners.at(-1)!;
        const deleted = { ...target, deletedAt: fixture.at(0) };
        const sendDeletion = yield* Deferred.make<void>();
        const reports = yield* Queue.unbounded<StorageCleanupReport>();
        yield* fixture.service.reports.pipe(
          Stream.filter((report): report is StorageCleanupReport => report !== null),
          Stream.runForEach((report) => Queue.offer(reports, report)),
          Effect.forkScoped,
        );
        yield* fixture.activate(
          Stream.fromEffect(Deferred.await(sendDeletion)).pipe(
            Stream.flatMap(() =>
              Stream.make({
                id: EventId.make("priority-deletion"),
                type: "thread.deleted" as const,
                threadId: target.id,
                occurredAt: fixture.at(0),
                payload: deleted,
              } as OrchestrationV2DomainEvent),
            ),
          ),
        );
        const initial = yield* Queue.take(reports);
        yield* fixture.service.drain;
        expect(checkoutEntries(initial)).toContainEqual(
          expect.objectContaining({
            path: target.worktreePath,
            outcome: "kept",
          }),
        );
        fixture.setThreads(owners.filter((owner) => owner.id !== target.id));
        fixture.setDeletedThreads([deleted]);
        expect(directories).toContain(fixture.config.worktreesDir);
        directories.length = 0;
        yield* Deferred.succeed(sendDeletion, undefined);
        const report = yield* Queue.take(reports);
        yield* fixture.service.drain;
        expect(checkoutEntries(report)).toContainEqual(
          expect.objectContaining({
            path: target.worktreePath,
            outcome: "removed",
            reason: "Thread was deleted",
          }),
        );
        expect(yield* fixture.fs.exists(target.worktreePath!)).toBe(false);
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
        expect(checkoutEntries(report)).toHaveLength(1);
        expect(fixture.suspensionSweeps()).toBe(1);
        expect(directories).not.toContain(fixture.config.worktreesDir);
        expect(directories).not.toContain(fixture.worktree);
      }),
    ),
  );

  it.effect.each(["kept", "unavailable"] as const)(
    "inspects every distinct automatic root once despite %s roots and retains fresh manual checks",
    (outcome) =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fixture = yield* cleanupFixture();
          yield* fixture.enableDependencies;
          fixture.setDependencyRetention(90);
          const roots = [fixture.worktree];
          yield* seedCompilerOutput(fixture, "apps/web/dist", fixture.now - 4 * DAY_MS);
          for (let index = 1; index < 7; index++) {
            const cwd = `${fixture.config.worktreesDir}/bounded-${index}`;
            yield* fixture.command(fixture.repo, [
              "worktree",
              "add",
              "-b",
              `bounded-${index}`,
              cwd,
              "feature",
            ]);
            yield* fixture.fs.makeDirectory(`${cwd}/node_modules/package`, { recursive: true });
            yield* fixture.fs.writeFileString(`${cwd}/node_modules/.package-lock.json`, "{}\n");
            yield* fixture.fs.writeFileString(
              `${cwd}/node_modules/package/index.js`,
              "module.exports = 1;\n",
            );
            yield* seedCompilerOutput(
              { ...fixture, worktree: cwd },
              "apps/web/dist",
              fixture.now - 4 * DAY_MS,
            );
            const location = yield* fixture.command(cwd, ["rev-parse", "--absolute-git-dir"]);
            observeDependencyActivity(location.stdout.trim(), cwd, fixture.now - 4 * DAY_MS, true);
            roots.push(cwd);
          }
          const alias = `${fixture.config.baseDir}/bounded-alias`;
          yield* fixture.fs.symlink(fixture.config.worktreesDir, alias);
          fixture.setThreads(
            roots.map((worktreePath, index) =>
              shell({
                id: ThreadId.make(`bounded-owner-${index}`),
                branch: index === 0 ? "feature" : `bounded-${index}`,
                worktreePath: index === 2 ? `${alias}/bounded-2` : worktreePath,
              }),
            ),
          );
          fixture.setStoredWorktreePaths(roots);
          if (outcome === "unavailable") fixture.failDependencyObservation(roots[1]!);
          const reports = yield* Queue.unbounded<StorageCleanupReport>();
          yield* fixture.service.reports.pipe(
            Stream.filter((report): report is StorageCleanupReport => report !== null),
            Stream.runForEach((report) => Queue.offer(reports, report)),
            Effect.forkScoped,
          );
          const observedRoots = () =>
            new Set(
              fixture.resourceGitCalls
                .filter(
                  (call) =>
                    call.operation === "GeneratedDependencies.observe" && roots.includes(call.cwd),
                )
                .map((call) => call.cwd),
            );
          yield* fixture.activate();
          yield* Queue.take(reports);
          yield* fixture.service.drain;
          const first = observedRoots();
          expect(first).toEqual(new Set(roots));
          expect(first.has(roots[1]!)).toBe(true);
          const firstBuildRoots = new Set(
            fixture.resourceGitCalls
              .filter(
                (call) =>
                  call.operation === "GeneratedBuilds.recognize" && roots.includes(call.cwd),
              )
              .map((call) => call.cwd),
          );
          expect(firstBuildRoots).toEqual(first);
          fixture.resourceGitCalls.length = 0;
          yield* TestClock.adjust("1 hour");
          yield* Queue.take(reports);
          yield* fixture.service.drain;
          const second = observedRoots();
          expect(second).toEqual(new Set(roots));
          expect(second.has(roots[1]!)).toBe(true);
          expect(new Set([...first, ...second])).toEqual(new Set(roots));
          fixture.resourceGitCalls.length = 0;
          const manual = yield* fixture.service.runNow;
          expect(observedRoots()).toEqual(new Set(roots));
          expect(disposableEntries(manual)).toHaveLength(roots.length * 2);
          expect(disposableEntries(manual).every((entry) => entry.outcome === "kept")).toBe(true);
        }),
      ),
  );
});

describe("one initial process observation per storage sweep", () => {
  it.live(
    "shares one observation across owned and ownerless installs and emitted roots, resetting each sweep",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          let captures = 0;
          const fixture = yield* cleanupFixture().pipe(
            Effect.provideService(
              WorktreeConsumers.ProcessPaths,
              Effect.sync(() => {
                captures++;
                return [];
              }),
            ),
          );
          const other = yield* seedObservationResources(fixture);
          for (const expectedCaptures of [1, 2]) {
            const report = yield* fixture.service.runNow;
            expect(disposableEntries(report)).toHaveLength(4);
            expect(disposableEntries(report).every((entry) => entry.outcome === "kept")).toBe(true);
            expect(captures).toBe(expectedCaptures);
          }
          const automatic = yield* fixture.service.reports.pipe(
            Stream.filter((report) => report?.trigger === "automatic"),
            Stream.take(1),
            Stream.runCollect,
            Effect.forkScoped,
          );
          yield* fixture.activate();
          const [report] = yield* Fiber.join(automatic);
          expect(report?.trigger).toBe("automatic");
          expect(disposableEntries(report!)).toHaveLength(4);
          expect(disposableEntries(report!).every((entry) => entry.outcome === "kept")).toBe(true);
          expect(captures).toBe(3);
          for (const cwd of [fixture.worktree, other])
            expect(yield* fixture.fs.exists(`${cwd}/node_modules/package/index.js`)).toBe(true);
          expect(
            yield* fixture.fs.exists(`${fixture.worktree}/apps/web/dist/assets/emitted.bin`),
          ).toBe(true);
          expect(
            yield* fixture.fs.exists(`${fixture.worktree}/apps/server/dist/assets/emitted.bin`),
          ).toBe(true);
          expect(
            yield* fixture.fs.exists(
              `${other}/native/resource-monitor/target/debug/assets/emitted.bin`,
            ),
          ).toBe(true);
        }),
      ),
  );
  it.live.each(["off", "no recognized work"] as const)(
    "does not capture an initial inventory for %s",
    (mode) =>
      runCleanupTest(
        Effect.gen(function* () {
          let captures = 0;
          const fixture = yield* cleanupFixture().pipe(
            Effect.provideService(
              WorktreeConsumers.ProcessPaths,
              Effect.sync(() => {
                captures++;
                return [];
              }),
            ),
          );
          if (mode === "off") {
            yield* seedObservationResources(fixture);
            fixture.setDependencyRetention(null);
          } else fixture.setDependencyRetention(14);
          yield* fixture.service.runNow;
          expect(captures).toBe(0);
          expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
        }),
      ),
  );
  it.live("shares unavailable evidence without candidate fallback or renewal", () =>
    runCleanupTest(
      Effect.gen(function* () {
        let captures = 0;
        const fixture = yield* cleanupFixture().pipe(
          Effect.provideService(
            WorktreeConsumers.ProcessPaths,
            Effect.sync(() => {
              captures++;
              return captures === 1 ? null : [];
            }),
          ),
        );
        const other = yield* seedObservationResources(fixture);
        fixture.setDependencyRetention(3);
        const report = yield* fixture.service.runNow;
        expect(disposableEntries(report)).toHaveLength(4);
        expect(disposableEntries(report).every((entry) => entry.outcome === "kept")).toBe(true);
        expect(
          disposableEntries(report).every((entry) =>
            entry.reason.includes("Process file-consumer observation is unavailable"),
          ),
        ).toBe(true);
        expect(report.bytesFreed).toBe(0);
        expect(captures).toBe(1);
        for (const cwd of [fixture.worktree, other]) {
          expect(yield* fixture.fs.exists(`${cwd}/node_modules/package/index.js`)).toBe(true);
          const location = yield* fixture.command(cwd, ["rev-parse", "--absolute-git-dir"]);
          expect(
            yield* Effect.sync(
              () =>
                observeDependencyActivity(location.stdout.trim(), cwd, fixture.now, false, false)
                  .lastUsedAt,
            ),
          ).toBe(fixture.now - 4 * DAY_MS);
        }
        expect(
          yield* Effect.sync(
            () => generatedBuildActivity(fixture.worktree, "apps/web/dist")?.lastUsedAt,
          ),
        ).toBe(fixture.now - 4 * DAY_MS);
        expect(
          yield* fixture.fs.exists(
            `${other}/native/resource-monitor/target/debug/assets/emitted.bin`,
          ),
        ).toBe(true);
      }),
    ),
  );
  it.live.each([
    ["dependencies", "consumer"],
    ["dependencies", "usage mutation"],
    ["generated-builds", "consumer"],
    ["generated-builds", "usage mutation"],
  ] as const)("keeps %s after a late %s with independent final observation", ([resource, change]) =>
    runCleanupTest(
      Effect.gen(function* () {
        let captures = 0;
        let output = "";
        let renew = () => {};
        const fixture = yield* cleanupFixture().pipe(
          Effect.provideService(
            WorktreeConsumers.ProcessPaths,
            Effect.sync(() => {
              captures++;
              if (captures !== 2) return [];
              if (change === "consumer") return [output];
              renew();
              return [];
            }),
          ),
        );
        if (resource === "dependencies") {
          yield* fixture.enableDependencies;
          fixture.setDependencyRetention(3);
          output = `${fixture.worktree}/node_modules/package/index.js`;
          const location = yield* fixture.command(fixture.worktree, [
            "rev-parse",
            "--absolute-git-dir",
          ]);
          renew = () => {
            observeDependencyActivity(location.stdout.trim(), fixture.worktree, fixture.now, true);
          };
        } else {
          fixture.setDependencyRetention(3);
          yield* seedCompilerOutput(fixture, "apps/web/dist", fixture.now - 4 * DAY_MS);
          output = `${fixture.worktree}/apps/web/dist/assets/emitted.bin`;
          renew = () => recordGeneratedBuildUse(fixture.worktree, "apps/web/dist", fixture.now);
        }
        const report = yield* fixture.service.runNow;
        expect(report.entries.filter((entry) => entry.worktreeResource === resource)).toMatchObject(
          [{ outcome: "kept" }],
        );
        expect(captures).toBeGreaterThanOrEqual(2);
        expect(yield* fixture.fs.exists(output)).toBe(true);
        if (resource === "dependencies") {
          const location = yield* fixture.command(fixture.worktree, [
            "rev-parse",
            "--absolute-git-dir",
          ]);
          expect(
            yield* Effect.sync(
              () =>
                observeDependencyActivity(
                  location.stdout.trim(),
                  fixture.worktree,
                  fixture.now,
                  false,
                  false,
                ).lastUsedAt,
            ),
          ).toBeGreaterThanOrEqual(fixture.now);
        } else
          expect(
            yield* Effect.sync(
              () => generatedBuildActivity(fixture.worktree, "apps/web/dist")?.lastUsedAt,
            ),
          ).toBeGreaterThanOrEqual(fixture.now);
        const beforeNextSweep = captures;
        expect(
          (yield* fixture.service.runNow).entries.filter(
            (entry) => entry.worktreeResource === resource,
          ),
        ).toMatchObject([{ outcome: "kept" }]);
        expect(captures).toBe(beforeNextSweep + 1);
        expect(yield* fixture.fs.exists(output)).toBe(true);
      }),
    ),
  );
});

it.live.each([
  ["dependencies", "merge", 3],
  ["dependencies", "branch switch", 3],
  ["generated-builds", "merge", 2],
  ["generated-builds", "branch switch", 2],
] as const)(
  "keeps %s when a %s starts during final inspection",
  ([resource, change, beforeGuard]) =>
    runCleanupTest(
      Effect.gen(function* () {
        let captures = 0;
        let changeRepository: Effect.Effect<unknown> = Effect.void;
        const fixture = yield* cleanupFixture().pipe(
          Effect.provideService(
            WorktreeConsumers.ProcessPaths,
            Effect.suspend(() =>
              ++captures === beforeGuard
                ? changeRepository.pipe(Effect.as([]))
                : Effect.succeed([]),
            ),
          ),
        );
        const { service, fs, repo, worktree, command } = fixture;
        if (resource === "dependencies") yield* fixture.enableDependencies;
        else yield* seedCompilerOutput(fixture, "apps/web/dist", fixture.now - 4 * DAY_MS);
        fixture.setDependencyRetention(3);
        yield* fs.writeFileString(`${worktree}/tracked.txt`, "local edit\n");
        if (change === "merge") {
          yield* command(repo, ["commit", "--allow-empty", "-m", "main moved"]);
          changeRepository = command(worktree, ["merge", "--no-ff", "--no-commit", "main"]).pipe(
            Effect.orDie,
          );
        } else changeRepository = command(worktree, ["switch", "-c", "other"]).pipe(Effect.orDie);

        const report = yield* service.runNow;
        expect(captures).toBeGreaterThanOrEqual(beforeGuard);
        expect(report.entries.filter((entry) => entry.worktreeResource === resource)).toMatchObject(
          [{ outcome: "kept" }],
        );
        const output =
          resource === "dependencies"
            ? "node_modules/package/index.js"
            : "apps/web/dist/assets/emitted.bin";
        expect(yield* fs.exists(`${worktree}/${output}`)).toBe(true);
        expect(yield* fs.readFileString(`${worktree}/tracked.txt`)).toBe("local edit\n");
      }),
    ),
);

it.effect.each([
  [2, false],
  [4, false],
  [2, true],
] as const)(
  "bounds automatic build screening and revalidation with %s recent worktrees (unavailable: %s)",
  ([recentCount, unavailable]) => {
    const spans: Tracer.Span[] = [];
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    const buildPassRegistryReads = () => {
      const buildPass = spans.find(
        (span) =>
          span.name === "StorageCleanup.cleanDisposableOutputs" &&
          span.attributes.get("storage_cleanup.resource") === "generated-builds",
      );
      let screening = 0;
      const liveByPath = new Map<string, number>();
      for (const span of spans) {
        if (span.name !== "WorktreeSuspensionRegistry.read") continue;
        let snapshot = false;
        let workspacePath: unknown;
        let parent = Option.getOrUndefined(span.parent);
        while (parent?._tag === "Span") {
          if (parent.name === "WorktreeSuspensionRegistry.snapshotWorktreeProtection") {
            snapshot = true;
          }
          if (parent.name === "StorageCleanup.savedWorkspaceProtection") {
            workspacePath = parent.attributes.get("test.workspacePath");
          }
          if (parent === buildPass) {
            if (snapshot) screening++;
            else {
              if (typeof workspacePath !== "string") throw new Error("Missing live read workspace");
              liveByPath.set(workspacePath, (liveByPath.get(workspacePath) ?? 0) + 1);
            }
            break;
          }
          parent = Option.getOrUndefined(parent.parent);
        }
      }
      return { screening, liveByPath };
    };
    return runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const registry = yield* SuspensionRegistry.WorktreeSuspensionRegistry.pipe(
          Effect.provide(SuspensionRegistry.layer),
        );
        const fixture = yield* cleanupFixture(
          DEFAULT_SERVER_SETTINGS.storageCleanup,
          undefined,
          undefined,
          {
            ...registry,
            automaticProtection: (workspacePath, resource) =>
              Effect.annotateCurrentSpan("test.workspacePath", workspacePath).pipe(
                Effect.andThen(registry.automaticProtection(workspacePath, resource)),
              ),
          },
        ).pipe(Effect.provideService(WorktreeConsumers.ProcessPaths, Effect.succeed([])));
        fixture.setDependencyRetention(3);
        const root = "apps/web/dist";
        const owned = fixture.worktree;
        const ownerless = `${fixture.config.worktreesDir}/aged-ownerless-build`;
        const addWorktree = (branch: string, worktree: string) =>
          fixture.command(fixture.repo, ["worktree", "add", "-b", branch, worktree, "feature"]);
        const agedAt = fixture.now - 4 * DAY_MS;
        yield* seedCompilerOutput(fixture, root, agedAt);
        yield* addWorktree("aged-ownerless-build", ownerless);
        yield* seedCompilerOutput({ ...fixture, worktree: ownerless }, root, agedAt);
        const owner = shell({ branch: "feature", worktreePath: owned });
        const threads = [owner];
        const recent = [];
        for (let index = 0; index < recentCount; index++) {
          const branch = `quiet-build-${index}`;
          const worktree = `${fixture.config.worktreesDir}/${branch}`;
          yield* addWorktree(branch, worktree);
          yield* seedCompilerOutput({ ...fixture, worktree }, root, fixture.now);
          const threadId = index % 2 === 0 ? ThreadId.make(branch) : null;
          if (threadId !== null) {
            threads.push(shell({ id: threadId, branch, worktreePath: worktree }));
          }
          recent.push({ path: worktree, threadId });
        }
        fixture.setThreads(threads);
        if (unavailable) {
          yield* fixture.fs.makeDirectory(registry.root, { recursive: true, mode: 0o700 });
          yield* fixture.fs.writeFileString(`${registry.root}/authority.json`, "invalid catalog", {
            mode: 0o600,
          });
        }

        yield* fixture.activate();
        const [report] = yield* fixture.service.reports.pipe(
          Stream.filter((report) => report?.trigger === "automatic"),
          Stream.take(1),
          Stream.runCollect,
        );
        yield* fixture.service.drain;
        const builds = disposableEntries(report!).filter(
          (entry) => entry.worktreeResource === "generated-builds",
        );
        const expected = [
          { path: owned, threadId: owner.id, outcome: unavailable ? "kept" : "removed" },
          { path: ownerless, threadId: null, outcome: unavailable ? "kept" : "removed" },
          ...recent.map((entry) => ({ ...entry, outcome: "kept" })),
        ];
        expect(builds).toHaveLength(expected.length);
        for (const { path, threadId, outcome } of expected) {
          expect(builds.find((entry) => entry.path === path)).toMatchObject({ threadId, outcome });
          expect(yield* fixture.fs.exists(`${path}/${root}/assets/emitted.bin`)).toBe(
            outcome === "kept",
          );
        }
        if (unavailable)
          expect(
            builds.every((entry) => entry.reason?.includes("authority could not be verified")),
          ).toBe(true);
        // Up-front, pre-removal and final gates read 4 + 4 + 2 times for an owned build
        // and 2 + 2 + 2 times for an ownerless build.
        expect(buildPassRegistryReads()).toEqual({
          screening: 1,
          liveByPath: new Map(
            unavailable
              ? []
              : [
                  [owned, 10],
                  [ownerless, 6],
                ],
          ),
        });

        for (const pass of [fixture.service.runNow, fixture.service.buildReviewTargets({})]) {
          spans.length = 0;
          yield* pass;
          const { screening, liveByPath } = buildPassRegistryReads();
          expect(screening).toBe(0);
          for (const { path } of recent) expect(liveByPath.get(path)).toBeGreaterThan(0);
        }
      }).pipe(Effect.withTracer(tracer)),
    );
  },
);

it.effect("rechecks a hold added after automatic generated-build screening", () =>
  runCleanupTest(
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const registry = yield* SuspensionRegistry.WorktreeSuspensionRegistry.pipe(
        Effect.provide(SuspensionRegistry.layer),
      );
      const hold = "Keep workspace is enabled.";
      let addHold: (() => void) | undefined;
      let held = false;
      const fixture = yield* cleanupFixture(
        DEFAULT_SERVER_SETTINGS.storageCleanup,
        undefined,
        undefined,
        {
          ...registry,
          snapshotWorktreeProtection: registry.snapshotWorktreeProtection.pipe(
            Effect.map(
              (protect) => (worktreePath, resource) =>
                Effect.suspend(() => {
                  if (resource === "worktree" && !held) {
                    held = true;
                    addHold?.();
                  }
                  return protect(worktreePath, resource);
                }),
            ),
          ),
        },
      );
      addHold = () => fixture.protectSavedWorkspace(fixture.worktree, hold);
      fixture.setDependencyRetention(3);
      const root = "apps/web/dist";
      yield* seedCompilerOutput(fixture, root, fixture.now - 4 * DAY_MS);
      yield* fixture.activate();
      const [report] = yield* fixture.service.reports.pipe(
        Stream.filter((report) => report?.trigger === "automatic"),
        Stream.take(1),
        Stream.runCollect,
      );
      yield* fixture.service.drain;
      expect(held).toBe(true);
      expect(
        disposableEntries(report!).filter((entry) => entry.worktreeResource === "generated-builds"),
      ).toMatchObject([{ outcome: "kept", reason: expect.stringContaining(hold) }]);
      expect(yield* fixture.fs.exists(`${fixture.worktree}/${root}/assets/emitted.bin`)).toBe(true);
    }),
  ),
);

it.effect("bounds SQL and registry reads in quiet dependency sweeps", () => {
  const outputPasses: Tracer.Span[] = [];
  const dependencySpans: Tracer.Span[] = [];
  const tracer = Tracer.make({
    span(options) {
      const span = new Tracer.NativeSpan(options);
      if (span.name === "StorageCleanup.cleanDisposableOutputs") outputPasses.push(span);
      let parent = Option.getOrUndefined(span.parent);
      while (parent?._tag === "Span" && parent.name !== "StorageCleanup.cleanDisposableOutputs") {
        parent = Option.getOrUndefined(parent.parent);
      }
      if (parent !== undefined && parent === outputPasses[0]) dependencySpans.push(span);
      return span;
    },
  });
  return runCleanupTest(
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const sql = yield* SqlClient.SqlClient;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const registry = yield* SuspensionRegistry.WorktreeSuspensionRegistry.pipe(
        Effect.provide(SuspensionRegistry.layer),
      );
      let mountInspectionAvailable = false;
      const fixture = yield* cleanupFixture(
        undefined,
        undefined,
        undefined,
        registry,
        undefined,
        undefined,
        undefined,
        sql,
        projections,
      ).pipe(
        Effect.provideService(
          DependencyMounts.MountPoints,
          Effect.sync(() => (mountInspectionAvailable ? [] : null)),
        ),
      );
      yield* fixture.enableDependencies;
      const workspaceCount = 12;
      const installCount = 7;
      const oldInstallCount = 2;
      const installPaths: string[] = [];
      const projectId = ProjectId.make("project-1");
      yield* sql`INSERT INTO projection_projects ${sql.insert({
        project_id: projectId,
        title: "Cleanup query test",
        workspace_root: fixture.repo,
        scripts_json: "[]",
        created_at: DateTime.formatIso(at(0)),
        updated_at: DateTime.formatIso(at(0)),
      })}`;
      for (let index = 0; index < workspaceCount; index++) {
        const branch = index === 0 ? "feature" : `quiet-${index}`;
        const cwd = `${fixture.config.worktreesDir}/${branch}`;
        if (index > 0) {
          yield* fixture.command(fixture.repo, ["worktree", "add", "-b", branch, cwd, "feature"]);
        }
        if (index < installCount) {
          installPaths.push(`${cwd}/node_modules`);
          yield* fixture.fs.makeDirectory(`${cwd}/node_modules/package`, { recursive: true });
          yield* fixture.fs.writeFileString(`${cwd}/node_modules/.package-lock.json`, "{}\n");
          yield* fixture.fs.writeFileString(`${cwd}/node_modules/package/index.js`, "export {};\n");
          const location = yield* fixture.command(cwd, ["rev-parse", "--absolute-git-dir"]);
          observeDependencyActivity(
            location.stdout.trim(),
            cwd,
            NOW_MS - (index < oldInstallCount ? 30 : 4) * DAY_MS,
            true,
          );
        }
        if (index === installCount - 1) continue;
        const threadId = ThreadId.make(`quiet-owner-${index}`);
        const thread = shell({ id: threadId, projectId, branch, worktreePath: cwd });
        yield* projections.apply({
          id: EventId.make(`quiet-owner-created-${index}`),
          type: "thread.created",
          threadId,
          occurredAt: at(-30 * DAY_MS),
          payload: { ...thread, lastVisitedAt: thread.lastVisitedAt ?? null },
        });
      }
      const reports = yield* Queue.unbounded<StorageCleanupReport>();
      yield* fixture.service.reports.pipe(
        Stream.filter((report): report is StorageCleanupReport => report?.trigger === "automatic"),
        Stream.runForEach((report) => Queue.offer(reports, report)),
        Effect.forkScoped,
      );
      yield* fixture.activate();
      const measurements = [];
      for (let sweep = 0; sweep < 2; sweep++) {
        const report = yield* Queue.take(reports);
        yield* fixture.service.drain;
        const dependencies = disposableEntries(report).filter(
          (entry) => entry.worktreeResource === "dependencies",
        );
        expect(dependencies).toHaveLength(installCount);
        expect(dependencies).toContainEqual(
          expect.objectContaining({
            path: installPaths.at(-1),
            threadId: null,
            outcome: "kept",
            reason: expect.stringContaining("inactivity period"),
          }),
        );
        expect(
          dependencies.filter((entry) => entry.reason?.includes("inactivity period")),
        ).toHaveLength(installCount - oldInstallCount);
        expect(
          dependencies.filter((entry) => entry.reason?.includes("safely recognized and measured")),
        ).toHaveLength(oldInstallCount);
        expect(dependencies.every((entry) => entry.outcome === "kept")).toBe(true);
        const spansNamed = (name: string) =>
          dependencySpans.filter((span) => span.name === name).length;
        const statements = dependencySpans.filter((span) => span.name === "sqlite");
        expect(
          statements.some((span) =>
            String(span.attributes.get("db.query.text")).includes(
              "SELECT payload_json FROM orchestration_v2_projection_provider_sessions",
            ),
          ),
        ).toBe(true);
        const providerEventReads = statements.filter((span) =>
          String(span.attributes.get("db.query.text")).includes(
            "event_type LIKE 'provider-session.%'",
          ),
        ).length;
        const ownershipEventReads = statements.filter((span) =>
          String(span.attributes.get("db.query.text")).includes(
            "SELECT DISTINCT aggregate_kind AS kind",
          ),
        ).length;
        measurements.push({
          statements: statements.length,
          transactions: spansNamed("sql.transaction"),
          begin: spansNamed("BEGIN"),
          commit: spansNamed("COMMIT"),
          providerChecks: spansNamed("StorageCleanup.hasLiveProviderSession"),
          savedWorkspaceChecks: spansNamed("StorageCleanup.savedWorkspaceProtection"),
          registryReads: spansNamed("WorktreeSuspensionRegistry.read"),
          registrySnapshots: spansNamed("WorktreeSuspensionRegistry.snapshotWorktreeProtection"),
          providerEventReads,
          ownershipEventReads,
        });
        if (sweep === 0) {
          outputPasses.length = 0;
          dependencySpans.length = 0;
          yield* TestClock.adjust("1 hour");
        }
      }
      for (const counts of measurements) {
        expect(counts.registrySnapshots, JSON.stringify(measurements)).toBe(1);
        expect(counts.registryReads, JSON.stringify(measurements)).toBeLessThanOrEqual(
          1 + 2 * oldInstallCount,
        );
        // The ownerless install needs one current provider-session query.
        expect(counts.statements, JSON.stringify(measurements)).toBeLessThanOrEqual(32);
        expect(counts.transactions).toBeLessThanOrEqual(1 + oldInstallCount);
        expect(counts.providerEventReads).toBeLessThanOrEqual(2 + 3 * oldInstallCount);
        expect(counts.ownershipEventReads).toBeLessThanOrEqual(2 * oldInstallCount);
        expect(counts.savedWorkspaceChecks).toBeLessThanOrEqual(2 * oldInstallCount);
      }
      mountInspectionAvailable = true;
      const manual = yield* fixture.service.runNow;
      const installs = disposableEntries(manual).filter(
        (entry) => entry.worktreeResource === "dependencies",
      );
      expect(
        installs
          .filter((entry) => entry.outcome === "removed")
          .map((entry) => entry.path)
          .sort(),
      ).toEqual(installPaths.slice(0, oldInstallCount).sort());
      for (const target of installPaths.slice(oldInstallCount)) {
        expect(yield* fixture.fs.exists(target)).toBe(true);
      }
    }).pipe(
      Effect.provide(ProjectionStore.layer.pipe(Layer.provideMerge(Sqlite.layerMemory))),
      Effect.withTracer(tracer),
    ),
  );
});

describe("verified build sweep shares the dependency rule", () => {
  it.live(
    "service-generated build reports remain readable by the historical three-kind client",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          fixture.setDependencyRetention(3);
          yield* seedCompilerOutput(fixture, "apps/web/dist", fixture.now - 4 * DAY_MS);
          const report = yield* fixture.service.runNow;
          const historical = decodeHistoricalReport(report);
          expect(historical.counts).toEqual(report.counts);
          expect(historical.entries).toMatchObject([
            {
              kind: "worktree",
              outcome: "removed",
              reason: expect.stringContaining("Build outputs:"),
            },
          ]);
          expect(report.entries[0]?.worktreeResource).toBe("generated-builds");
        }),
      ),
  );
  it("new report decoding accepts missing and unknown open resource details", () => {
    const report = {
      trigger: "manual",
      startedAt: "2026-06-10T12:00:00.000Z",
      finishedAt: "2026-06-10T12:00:01.000Z",
      entries: [
        {
          kind: "worktree",
          outcome: "kept",
          reason: "Retained worktree resource",
          path: null,
          threadId: null,
          threadTitle: null,
        },
      ],
      counts: { removed: 0, kept: 1, failed: 0 },
      omittedCount: 0,
    } as const;
    expect(decodeCleanupReport(report).entries[0]?.worktreeResource).toBeUndefined();
    expect(
      decodeCleanupReport({
        ...report,
        entries: [{ ...report.entries[0], worktreeResource: "future-resource" }],
      }).entries[0]?.worktreeResource,
    ).toBe("future-resource");
  });
  it.live(
    "reclaims verified ownerless output using its actual clock, then protects regenerated output and Off",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          fixture.setDependencyRetention(3);
          yield* seedCompilerOutput(fixture, "apps/web/dist", fixture.now - 4 * DAY_MS);
          fixture.setThreads([]);
          expect(
            (yield* fixture.service.runNow).entries.filter(
              (entry) => entry.worktreeResource === "generated-builds",
            ),
          ).toMatchObject([{ outcome: "removed" }]);
          yield* seedCompilerOutput(fixture, "apps/web/dist", fixture.now);
          expect(
            (yield* fixture.service.runNow).entries.filter(
              (entry) => entry.worktreeResource === "generated-builds",
            ),
          ).toMatchObject([{ outcome: "kept" }]);
          fixture.setProjectWholeCleanupOff(ProjectId.make("project-1"));
          expect(
            (yield* fixture.service.runNow).entries.filter(
              (entry) => entry.worktreeResource === "generated-builds",
            ),
          ).toMatchObject([{ outcome: "kept", reason: expect.stringContaining("off") }]);
          expect(
            yield* fixture.fs.exists(`${fixture.worktree}/apps/web/dist/assets/emitted.bin`),
          ).toBe(true);
        }),
      ),
  );
  it.live(
    "handles shared archived output deliberately and protects an Off or unarchived sibling",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          fixture.setDependencyRetention(14);
          yield* seedCompilerOutput(fixture, "apps/web/dist", fixture.now);
          const first = shell({
            branch: "feature",
            worktreePath: fixture.worktree,
            archivedAt: fixture.at(-1),
          });
          const sibling = shell({
            id: ThreadId.make("sibling"),
            branch: "feature",
            worktreePath: fixture.worktree,
            archivedAt: fixture.at(-1),
          });
          fixture.setThreads([first, { ...sibling, archivedAt: null }]);
          expect(
            (yield* fixture.service.runNow).entries.filter(
              (entry) => entry.worktreeResource === "generated-builds",
            ),
          ).toMatchObject([{ outcome: "kept", reason: expect.stringContaining("unarchived") }]);
          const offProject = ProjectId.make("off-owner");
          fixture.setProjectWholeCleanupOff(offProject);
          fixture.setThreads([first, { ...sibling, projectId: offProject }]);
          expect(
            (yield* fixture.service.runNow).entries.filter(
              (entry) => entry.worktreeResource === "generated-builds",
            ),
          ).toMatchObject([{ outcome: "kept", reason: expect.stringContaining("off") }]);
          fixture.setThreads([first, sibling]);
          expect(
            (yield* fixture.service.runNow).entries.filter(
              (entry) => entry.worktreeResource === "generated-builds",
            ),
          ).toMatchObject([{ outcome: "removed" }]);
          expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
        }),
      ),
  );
  it.live.each(["apps/web/dist", "apps/server/dist", "native/resource-monitor/target/debug"])(
    "removes archived verified %s immediately while retaining additions and source",
    (root) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          fixture.setDependencyRetention(90);
          fixture.setThreads([
            shell({
              branch: "feature",
              worktreePath: fixture.worktree,
              archivedAt: fixture.at(-1),
              latestUserMessageAt: fixture.at(-1),
              latestRunCompletedAt: fixture.at(-1),
              latestRunId: RunId.make("completed-administrative-run"),
            }),
          ]);
          yield* seedCompilerOutput(fixture, root, fixture.now);
          yield* fixture.fs.writeFileString(
            `${fixture.worktree}/${root}/retained-note.txt`,
            "unique notes\n",
          );
          const report = yield* fixture.service.runNow;
          expect(
            report.entries.filter((entry) => entry.worktreeResource === "generated-builds"),
          ).toMatchObject([{ outcome: "removed", files: 1 }]);
          expect(yield* fixture.fs.exists(`${fixture.worktree}/${root}/assets/emitted.bin`)).toBe(
            false,
          );
          expect(
            yield* fixture.fs.readFileString(`${fixture.worktree}/${root}/retained-note.txt`),
          ).toBe("unique notes\n");
          expect(yield* fixture.fs.exists(`${fixture.worktree}/tracked.txt`)).toBe(true);
        }),
      ),
  );
  it.live.each([
    [3, 4, "removed"],
    [14, 4, "kept"],
  ] as const)(
    "uses configured dependency delay %s for outputs idle %s days",
    ([days, idleDays, outcome]) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          fixture.setDependencyRetention(days);
          yield* seedCompilerOutput(fixture, "apps/web/dist", fixture.now - idleDays * DAY_MS);
          const report = yield* fixture.service.runNow;
          expect(
            report.entries.filter((entry) => entry.worktreeResource === "generated-builds"),
          ).toMatchObject([{ outcome }]);
          expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
        }),
      ),
  );
  it.live(
    "inherits the environment delay, respects project Custom and Off, and retains legacy outputs",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          fixture.setDependencyRetention(3);
          yield* seedCompilerOutput(fixture, "apps/web/dist", fixture.now - 4 * DAY_MS);
          fixture.setProjectDependencyRetention(ProjectId.make("project-1"), 14);
          expect(
            (yield* fixture.service.runNow).entries.filter(
              (entry) => entry.worktreeResource === "generated-builds",
            ),
          ).toMatchObject([{ outcome: "kept" }]);
          fixture.setProjectWholeCleanupOff(ProjectId.make("project-1"));
          expect(
            (yield* fixture.service.runNow).entries.filter(
              (entry) => entry.worktreeResource === "generated-builds",
            ),
          ).toMatchObject([{ outcome: "kept", reason: expect.stringContaining("off") }]);
          expect(
            yield* fixture.fs.exists(`${fixture.worktree}/apps/web/dist/assets/emitted.bin`),
          ).toBe(true);
          // A different fixture establishes a legacy root without compiler provenance.
          const legacy = yield* cleanupFixture();
          legacy.setDependencyRetention(3);
          legacy.setThreads([
            shell({ branch: "feature", worktreePath: legacy.worktree, archivedAt: legacy.at(-1) }),
          ]);
          yield* legacy.fs.makeDirectory(`${legacy.worktree}/apps/web/dist`, { recursive: true });
          yield* legacy.fs.writeFileString(
            `${legacy.worktree}/apps/web/package.json`,
            '{"name":"generic-legacy-app"}\n',
          );
          yield* legacy.fs.writeFileString(
            `${legacy.worktree}/apps/web/vite.config.ts`,
            'export default { build: { outDir: "dist" } };\n',
          );
          yield* legacy.command(legacy.worktree, [
            "add",
            "apps/web/package.json",
            "apps/web/vite.config.ts",
          ]);
          yield* legacy.command(legacy.worktree, ["commit", "-m", "generic legacy build sources"]);
          yield* legacy.fs.writeFileString(
            `${legacy.worktree}/apps/web/dist/unknown.bin`,
            "retained legacy output\n",
          );
          const report = yield* legacy.service.runNow;
          expect(
            report.entries.filter((entry) => entry.worktreeResource === "generated-builds"),
          ).toMatchObject([{ outcome: "kept", reason: expect.stringContaining("review") }]);
          expect(yield* legacy.fs.exists(`${legacy.worktree}/apps/web/dist/unknown.bin`)).toBe(
            true,
          );
        }),
      ),
  );

  it.live.each([["win32", "cwd"]] as const)(
    "matches a terminal at the worktree root with host casing rules (%s, %s)",
    ([platform, field]) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture().pipe(
            Effect.provideService(HostProcess.Platform, platform),
          );
          const upper = fixture.worktree.toUpperCase();
          yield* fixture.openTerminal(
            field === "cwd"
              ? { cwd: upper, worktreePath: null }
              : { cwd: fixture.repo, worktreePath: upper },
          );
          const report = yield* fixture.service.runNow;
          expect(checkoutEntries(report)[0]).toMatchObject(
            platform === "win32"
              ? { outcome: "kept", reason: "Open terminal" }
              : { outcome: "removed" },
          );
        }),
      ),
  );

  it.live("keeps a worktree while its thread's settle script is queued", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.setPendingSettleScripts([shell().id]);
        expect(checkoutEntries(yield* fixture.service.runNow)[0]).toMatchObject({
          outcome: "kept",
          reason: "Settle script is queued",
        });
        fixture.setPendingSettleScripts([]);
        expect(checkoutEntries(yield* fixture.service.runNow)[0]).toMatchObject({
          outcome: "removed",
        });
      }),
    ),
  );

  it.live("status-only activity does not renew build use but genuine output consumers do", () =>
    runCleanupTest(
      Effect.gen(function* () {
        let paths: readonly string[] = [];
        const fixture = yield* cleanupFixture().pipe(
          Effect.provideService(
            WorktreeConsumers.ProcessPaths,
            Effect.sync(() => paths),
          ),
        );
        fixture.setDependencyRetention(3);
        yield* seedCompilerOutput(fixture, "apps/web/dist", fixture.now - 4 * DAY_MS);
        fixture.setThreads([
          shell({
            branch: "feature",
            worktreePath: fixture.worktree,
            latestUserMessageAt: fixture.at(-1),
            latestRunCompletedAt: fixture.at(-1),
            latestRunId: RunId.make("completed-administrative-run"),
          }),
        ]);
        paths = [`${fixture.worktree}/apps/web/dist/assets/emitted.bin`];
        expect(
          (yield* fixture.service.runNow).entries.filter(
            (entry) => entry.worktreeResource === "generated-builds",
          ),
        ).toMatchObject([{ outcome: "kept" }]);
        expect(
          yield* Effect.sync(
            () => generatedBuildActivity(fixture.worktree, "apps/web/dist")?.lastUsedAt,
          ),
        ).toBeGreaterThan(fixture.now - 4 * DAY_MS);
        paths = [];
        expect(
          (yield* fixture.service.runNow).entries.filter(
            (entry) => entry.worktreeResource === "generated-builds",
          ),
        ).toMatchObject([{ outcome: "kept" }]);
        const statusOnly = yield* cleanupFixture();
        statusOnly.setDependencyRetention(3);
        yield* seedCompilerOutput(statusOnly, "apps/web/dist", statusOnly.now - 4 * DAY_MS);
        statusOnly.setThreads([
          shell({
            branch: "feature",
            worktreePath: statusOnly.worktree,
            latestUserMessageAt: statusOnly.at(-1),
            latestRunCompletedAt: statusOnly.at(-1),
            latestRunId: RunId.make("completed-administrative-run"),
          }),
        ]);
        expect(
          (yield* statusOnly.service.runNow).entries.filter(
            (entry) => entry.worktreeResource === "generated-builds",
          ),
        ).toMatchObject([{ outcome: "removed" }]);
      }),
    ),
  );
});

describe("storage cleanup reports and local file policies", () => {
  it.effect.each([true, false])(
    "sweeps on runtime retirement rather than live error metadata, worktreeOnDelete=%s",
    (worktreeOnDelete) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture({
            ...DEFAULT_SERVER_SETTINGS.storageCleanup,
            worktreeAfterDays: 8,
            worktreeOnDelete,
          });
          fixture.setRuntimeOnlySession();
          fixture.setThreads([]);
          fixture.setDeletedThreads([
            shell({ branch: "feature", worktreePath: fixture.worktree, deletedAt: at(0) }),
          ]);
          yield* fixture.fs.writeFileString(`${fixture.worktree}/tracked.txt`, "agent edit\n");
          const events = yield* Queue.unbounded<{
            readonly event: OrchestrationV2DomainEvent;
            readonly processed: Deferred.Deferred<void>;
          }>();
          yield* fixture.activate(
            Stream.fromQueue(events).pipe(
              Stream.flatMap(({ event, processed }) =>
                Stream.succeed(event).pipe(
                  Stream.concat(
                    // The next pull acknowledges that the listener handled this event.
                    Stream.fromEffect(Deferred.succeed(processed, undefined)).pipe(Stream.drain),
                  ),
                ),
              ),
            ),
          );
          yield* fixture.service.reports.pipe(
            Stream.filter((report) => report !== null),
            Stream.take(1),
            Stream.runDrain,
          );
          yield* fixture.service.drain;
          const startupReads = fixture.snapshotReads();
          const publish = Effect.fn("StorageCleanupTest.publish")(function* (
            event: OrchestrationV2DomainEvent,
          ) {
            const processed = yield* Deferred.make<void>();
            yield* Queue.offer(events, { event, processed });
            yield* Deferred.await(processed);
            yield* fixture.service.drain;
          });
          const sessionUpdated = (
            status: "ready" | "error" | "stopped",
            text: string,
          ): OrchestrationV2DomainEvent => ({
            id: EventId.make(`event:session:${status}:${text}`),
            type: "provider-session.updated",
            threadId: ThreadId.make("thread-1"),
            occurredAt: at(0),
            payload: {
              id: ProviderSessionId.make("session-1"),
              driver: ProviderDriverKind.make("pi"),
              providerInstanceId: ProviderInstanceId.make("pi"),
              status,
              cwd: fixture.worktree,
              model: null,
              capabilities: CodexProviderCapabilities,
              extensionStatuses: text === "" ? [] : [{ key: "watch", text }],
              createdAt: at(-DAY_MS),
              updatedAt: at(0),
              lastError: status === "error" ? "Rate limited" : null,
            },
          });
          yield* publish(sessionUpdated("ready", "Watching"));
          expect(fixture.snapshotReads()).toBe(startupReads);
          expect(fixture.sessionLiveChecks()).toBe(0);
          for (let index = 0; index < 5; index++) {
            yield* publish(sessionUpdated("error", `Watching ${index} files`));
            expect(fixture.snapshotReads()).toBe(startupReads);
          }
          expect(fixture.sessionLiveChecks()).toBe(worktreeOnDelete ? 5 : 0);

          // Release removes the live entry before publishing its final error update.
          fixture.setSessionLive(false);
          yield* publish(sessionUpdated("error", ""));
          expect(fixture.snapshotReads()).toBe(startupReads + 3 * Number(worktreeOnDelete));
          expect(fixture.sessionLiveChecks()).toBe(worktreeOnDelete ? 6 : 0);

          yield* publish(sessionUpdated("stopped", ""));
          expect(fixture.snapshotReads()).toBe(startupReads + 6 * Number(worktreeOnDelete));
          expect(fixture.sessionLiveChecks()).toBe(worktreeOnDelete ? 6 : 0);

          fixture.setSessionLive(true);
          yield* publish({
            id: EventId.make("event:thread:deleted"),
            type: "thread.deleted",
            threadId: ThreadId.make("thread-1"),
            occurredAt: at(0),
            payload: { ...shell({ deletedAt: at(0) }), lastVisitedAt: null },
          });
          // Deletion also sweeps checkpoint refs when worktree removal is disabled.
          expect(fixture.snapshotReads()).toBe(startupReads + 6 * Number(worktreeOnDelete) + 3);
          expect(fixture.sessionLiveChecks()).toBe(worktreeOnDelete ? 6 : 0);
        }),
      ),
  );
  it.effect("automatically removes an eligible archived thread checkout an hour after launch", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture(
          undefined,
          undefined,
          undefined,
          undefined,
          yield* StorageCleanup.FirstAutomaticSweepDelay,
        );
        fixture.setThreads([
          shell({
            branch: "feature",
            worktreePath: fixture.worktree,
            archivedAt: at(-DAY_MS),
          }),
        ]);
        yield* fixture.activate(Stream.empty);
        yield* TestClock.adjust("59 minutes");
        yield* fixture.service.drain;
        expect(yield* fixture.service.latestReport).toBeNull();
        expect(fixture.worktreeInventoryCalls()).toBe(0);
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
        yield* TestClock.adjust("1 minute");
        const [report] = yield* fixture.service.reports.pipe(
          Stream.filter((report) => report !== null),
          Stream.take(1),
          Stream.runCollect,
        );
        yield* fixture.service.drain;
        expect(report).toMatchObject({
          trigger: "automatic",
          counts: { removed: 1, kept: 1, failed: 0 },
        });
        expect(checkoutEntries(report!)).toMatchObject([
          {
            threadId: "thread-1",
            path: fixture.worktree,
            outcome: "removed",
            reason: "All thread owners are archived",
          },
        ]);
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
      }),
    ),
  );
  it.effect(
    "keeps a worktree another thread reaches through a destination retargeted into it",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fixture = yield* cleanupFixture();
          const outside = `${fixture.worktree.slice(0, fixture.worktree.lastIndexOf("/", fixture.worktree.lastIndexOf("/") - 1))}/outside`;
          const destination = `${outside}/destination`;
          const alias = `${outside}/alias`;
          yield* fixture.fs.makeDirectory(destination, { recursive: true });
          yield* fixture.fs.symlink(destination, alias);
          yield* fixture.fs.makeDirectory(`${fixture.worktree}/src`);
          fixture.setThreads([
            shell({ branch: "feature", worktreePath: fixture.worktree, archivedAt: at(-DAY_MS) }),
            shell({
              id: ThreadId.make("thread-2"),
              lineage: {
                rootThreadId: ThreadId.make("thread-2"),
                parentThreadId: null,
                relationshipToParent: null,
              },
              worktreePath: alias,
            }),
          ]);
          let retargeted = false;
          // After the sweep resolved the alias, its destination becomes a link into the worktree.
          fixture.setTaskFolders({
            find: () =>
              Effect.gen(function* () {
                if (!retargeted) {
                  retargeted = true;
                  yield* fixture.fs.rename(destination, `${outside}/moved`);
                  yield* fixture.fs.symlink(`${fixture.worktree}/src`, destination);
                }
                return null;
              }).pipe(Effect.orDie),
            remove: () => Effect.succeed({ removed: [], kept: [] }),
          });
          const report = yield* fixture.service.runNow;
          expect(report.entries.find((entry) => entry.threadId === "thread-1")).toMatchObject({
            outcome: "kept",
            reason: "Shared by 2 threads",
          });
          expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
        }),
      ),
  );
  it.effect(
    "keeps a scratch folder when a project root symlink is retargeted into it before final removal",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fixture = yield* cleanupFixture();
          const scratchRoot = `${fixture.config.baseDir}/scratch`;
          const folder = `${scratchRoot}/quiet-otter`;
          const nestedProject = `${folder}/project`;
          const outside = `${fixture.config.baseDir}/outside-project`;
          const projectLink = `${fixture.config.baseDir}/linked-project`;
          yield* fixture.fs.makeDirectory(nestedProject, { recursive: true });
          yield* fixture.fs.makeDirectory(outside, { recursive: true });
          yield* fixture.fs.symlink(outside, projectLink);
          fixture.setProjectRoots(projectShells([scratchRoot, projectLink]));
          fixture.setStoredWorktreePaths([]);
          fixture.setPolicy("tracked-changes");
          fixture.setThreads([
            shell({ worktreePath: folder, settledAt: at(-20 * DAY_MS), status: "completed" }),
          ]);
          fixture.setOpenSessionCwd(folder);
          fixture.setSessionLive(false);
          let retargeted = false;
          // Retarget after pre-lease screening cached `projectLink -> outside`, before the leased check.
          fixture.setOnLiveCheck(
            Effect.gen(function* () {
              if (retargeted) return;
              retargeted = true;
              yield* fixture.fs.remove(projectLink);
              yield* fixture.fs.symlink(nestedProject, projectLink);
            }).pipe(Effect.orDie),
          );
          const report = yield* fixture.service.runNow;
          expect(report.entries).toEqual([
            expect.objectContaining({
              path: folder,
              outcome: "kept",
              reason: "Contains a project checkout",
            }),
            dependencyCleanupDisabled,
          ]);
          expect(yield* fixture.fs.exists(nestedProject)).toBe(true);
        }),
      ),
  );
  it.effect("removes an idle No project thread's scratch folder past the retention", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture();
        const scratchRoot = `${fixture.config.baseDir}/scratch`;
        const folder = `${scratchRoot}/quiet-otter`;
        yield* fixture.fs.makeDirectory(folder, { recursive: true });
        yield* fixture.fs.writeFileString(`${folder}/notes.md`, "scratch\n");
        fixture.setProjectRoots(projectShells([scratchRoot]));
        fixture.setStoredWorktreePaths([]);
        // Only this rule lets cleanup delete untracked files, which is all a scratch folder has.
        fixture.setPolicy("tracked-changes");
        fixture.setThreads([
          shell({ worktreePath: folder, settledAt: at(-20 * DAY_MS), status: "completed" }),
        ]);
        const report = yield* fixture.service.runNow;
        expect(checkoutEntries(report)).toEqual([
          expect.objectContaining({ path: folder, outcome: "removed" }),
        ]);
        expect(yield* fixture.fs.exists(folder)).toBe(false);
      }),
    ),
  );
  it.effect.each([
    {
      name: "a Git repository in a subfolder",
      policy: "tracked-changes",
      repository: "clone/.git",
      reason: "Contains a nested Git repository",
    },
    { name: "files under the default keep rule", reason: "Has local files (notes.md)" },
    {
      name: "a scheduled task",
      policy: "tracked-changes",
      scheduled: true,
      reason: "Thread has a scheduled task",
    },
  ] as const)(
    "keeps an idle No project thread's scratch folder with $name",
    ({
      policy,
      repository,
      scheduled,
      reason,
    }: {
      readonly policy?: WorktreeKeepWhen;
      readonly repository?: string;
      readonly scheduled?: boolean;
      readonly reason: string;
    }) =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fixture = yield* cleanupFixture();
          const scratchRoot = `${fixture.config.baseDir}/scratch`;
          const folder = `${scratchRoot}/quiet-otter`;
          yield* fixture.fs.makeDirectory(
            repository === undefined ? folder : `${folder}/${repository}`,
            { recursive: true },
          );
          yield* fixture.fs.writeFileString(`${folder}/notes.md`, "scratch\n");
          // No thread owns this one, so it is listed and never removed.
          const leftover = `${scratchRoot}/leftover`;
          yield* fixture.fs.makeDirectory(leftover);
          yield* fixture.fs.utimes(leftover, 1, 1);
          fixture.setProjectRoots(projectShells([scratchRoot]));
          fixture.setStoredWorktreePaths([]);
          if (policy !== undefined) fixture.setPolicy(policy);
          if (scheduled) fixture.setScheduledThreadIds(["thread-1"]);
          fixture.setThreads([
            shell({ worktreePath: folder, settledAt: at(-20 * DAY_MS), status: "completed" }),
          ]);
          const report = yield* fixture.service.runNow;
          expect(
            checkoutEntries(report).map(({ path, outcome, reason }) => ({ path, outcome, reason })),
          ).toEqual([
            { path: leftover, outcome: "kept", reason: "No thread uses this folder" },
            { path: folder, outcome: "kept", reason },
          ]);
          expect(yield* fixture.fs.exists(`${folder}/notes.md`)).toBe(true);
        }),
      ),
  );
  it.effect("keeps a thread's worktree folder that lost its .git link", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture();
        fixture.setThreads([
          shell({ branch: "feature", worktreePath: fixture.worktree, archivedAt: at(-DAY_MS) }),
        ]);
        yield* fixture.fs.remove(`${fixture.worktree}/.git`);
        yield* fixture.fs.makeDirectory(`${fixture.worktree}/node_modules`);
        const report = yield* fixture.service.runNow;
        expect(checkoutEntries(report)).toEqual([
          expect.objectContaining({ path: fixture.worktree, outcome: "kept" }),
        ]);
        expect(yield* fixture.fs.exists(`${fixture.worktree}/node_modules`)).toBe(true);
      }),
    ),
  );
  it.live.each([
    ["before-check", "stored"],
    ["while-measuring", "stored"],
    ["before-check", "symlinked parent"],
    ["while-measuring", "symlinked parent"],
  ] as const)(
    "keeps a worktree protected by a missing project root (%s, %s spelling)",
    ([timing, spelling]) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* pausedMeasurementFixture();
          let worktree = fixture.worktree;
          if (spelling === "symlinked parent") {
            const linkedParent = `${yield* fixture.fs.makeTempDirectoryScoped({ prefix: "cleanup-link-" })}/worktrees`;
            yield* fixture.fs.symlink(fixture.config.worktreesDir, linkedParent);
            worktree = `${linkedParent}/feature`;
            fixture.setThreads([shell({ branch: "feature", worktreePath: worktree })]);
          }
          if (timing === "before-check")
            fixture.setProjectRoots(projectShells([fixture.repo, `${worktree}/removed-checkout`]));
          const cleanup = yield* fixture.service.runNow.pipe(Effect.forkChild);
          if (timing === "while-measuring") {
            yield* Deferred.await(fixture.measuring);
            fixture.setProjectRoots(projectShells([fixture.repo, `${worktree}/removed-checkout`]));
          }
          yield* Deferred.succeed(fixture.resume, undefined);
          const report = yield* Fiber.join(cleanup);
          expect(report.entries.find((entry) => entry.path === fixture.worktree)).toMatchObject({
            outcome: "kept",
            reason: "Contains a project checkout",
          });
          expect(yield* fixture.fs.readFileString(`${fixture.worktree}/tracked.txt`)).toBe(
            "original\n",
          );
        }),
      ),
  );

  // An agent can write this manifest. Statting its store sent the Windows
  // user's NTLM credentials to attacker.test during a background sweep.
  it.live.each([
    { storeDir: "\\\\attacker.test\\s" },
    { storeDir: "/local/store", virtualStoreDir: "//attacker.test/s" },
  ])("never stats a network pnpm store %o", (manifest) =>
    runCleanupTest(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const statted: Array<string> = [];
        const { service, worktree, command } = yield* cleanupFixture().pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            stat: (target) => {
              statted.push(target);
              return fs.stat(target);
            },
          }),
        );
        yield* fs.makeDirectory(`${worktree}/node_modules`);
        yield* fs.writeFileString(
          `${worktree}/node_modules/.modules.yaml`,
          JSON.stringify(manifest),
        );
        yield* command(worktree, ["add", "-f", "node_modules"]);
        yield* command(worktree, ["commit", "-m", "record pnpm manifest fixture"]);
        expect(checkoutEntries(yield* service.runNow)[0]).toMatchObject({ outcome: "removed" });
        expect(statted.filter((target) => target.includes("attacker.test"))).toEqual([]);
      }),
    ),
  );
  it.live("never probes a WSL share", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const git = yield* GitVcsDriver.GitVcsDriver;
        const sql = yield* SqlClient.SqlClient;
        const wslRoot = "\\\\wsl.localhost\\Ubuntu\\home\\dev\\app";
        const probed: Array<string> = [];
        const probe = <A>(target: string, result: A) =>
          Effect.sync(() => {
            probed.push(target);
            return result;
          });
        const { service, repo, setProjectRoots } = yield* cleanupFixture(undefined, sql).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            exists: (target) =>
              target.includes("wsl.localhost") ? probe(target, false) : fs.exists(target),
            realPath: (target) =>
              target.includes("wsl.localhost") ? probe(target, target) : fs.realPath(target),
          }),
          Effect.provideService(GitVcsDriver.GitVcsDriver, {
            ...git,
            execute: (input) =>
              input.cwd.includes("wsl.localhost")
                ? Effect.die(new Error("Storage cleanup tried to run Git in a WSL share"))
                : git.execute(input),
          }),
        );
        setProjectRoots(projectShells([repo, wslRoot]));
        const timestamp = DateTime.formatIso(at(0));
        yield* sql`INSERT INTO projection_projects ${sql.insert({
          project_id: "project-wsl",
          title: "app",
          workspace_root: wslRoot,
          scripts_json: "[]",
          created_at: timestamp,
          updated_at: timestamp,
          deleted_at: timestamp,
        })}`;
        yield* sql`INSERT INTO orchestration_v2_projection_threads ${sql.insert({
          thread_id: "thread-wsl",
          project_id: "project-wsl",
          title: "app",
          default_provider: "codex",
          runtime_mode: "full-access",
          interaction_mode: "default",
          created_at: timestamp,
          updated_at: timestamp,
          deleted_at: timestamp,
          payload_json: JSON.stringify(
            shell({
              id: ThreadId.make("thread-wsl"),
              branch: "wsl-feature",
              worktreePath: `${wslRoot}-worktree`,
            }),
          ),
        })}`;
        yield* sql`INSERT INTO orchestration_v2_projection_provider_sessions ${sql.insert({
          provider_session_id: "session-wsl",
          provider: "codex",
          status: "error",
          updated_at: timestamp,
          payload_json: JSON.stringify({
            id: "session-wsl",
            driver: "codex",
            providerInstanceId: "codex",
            status: "error",
            cwd: wslRoot,
            model: null,
            capabilities: CodexProviderCapabilities,
            createdAt: timestamp,
            updatedAt: timestamp,
            lastError: null,
          }),
        })}`;
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "removed" });
        expect(probed).toEqual([]);
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );
  it.effect.each([
    { days: 8, reason: "Inactive for 1 of 8 days" },
    { days: 1, reason: "Inactive for 1 of 1 day" },
    { days: null, reason: "No rules apply" },
  ])("keeps an ineligible age/delete-only worktree without Git ($days)", ({ days, reason }) =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeAfterDays: days,
          worktreeOnDelete: true,
        });
        fixture.setThreads([
          shell({
            branch: "feature",
            worktreePath: fixture.worktree,
            latestUserMessageAt: at(-DAY_MS),
          }),
        ]);
        yield* fixture.fs.writeFileString(`${fixture.worktree}/tracked.txt`, "local edit\n");
        const report = yield* fixture.service.runNow;
        expect(checkoutEntries(report)[0]).toMatchObject({
          outcome: "kept",
          reason,
          bytes: null,
        });
        expect(fixture.gitInspections()).toBe(0);
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
      }),
    ),
  );
  it.live("lets a turn acquire the checkout during accounting and protects its new activity", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* pausedMeasurementFixture();
        const cleanup = yield* fixture.service.runNow.pipe(Effect.forkChild);
        yield* Deferred.await(fixture.measuring);
        yield* withTurnStartLease(
          fixture.worktree,
          Effect.sync(() => {
            fixture.setThreads([
              shell({
                branch: "feature",
                worktreePath: fixture.worktree,
                status: "running",
              }),
            ]);
          }),
        );
        yield* Deferred.succeed(fixture.resume, undefined);
        const report = yield* Fiber.join(cleanup);
        expect(checkoutEntries(report)[0]).toMatchObject({
          outcome: "kept",
          reason: "Thread activity or shared worktree changed since check",
          bytes: null,
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
      }),
    ),
  );
  it.live("keeps a worktree when the inspection cannot read its directories", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { service, worktree } = yield* cleanupFixture().pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readDirectory: (directory) => fs.readDirectory(`${directory}/missing-directory`),
          }),
        );
        const report = yield* service.runNow;
        expect(checkoutEntries(report)[0]).toMatchObject({
          outcome: "kept",
          reason: "Worktree could not be fully inspected",
          bytes: null,
          files: null,
        });
        expect(report.bytesFreed).toBe(0);
        expect(yield* fs.exists(worktree)).toBe(true);
      }),
    ),
  );
  it.effect("removes an eligible worktree whose ignored files take over 30 seconds to walk", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fs = yield* FileSystem.FileSystem;
        const walking = yield* Deferred.make<void>();
        let slowPath: string | undefined;
        // Stands in for a flat Bun or npm node_modules with hundreds of thousands of files.
        const fixture = yield* cleanupFixture().pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            lstat: (target) =>
              Effect.gen(function* () {
                if (target === slowPath) {
                  yield* Deferred.succeed(walking, undefined);
                  yield* Effect.sleep("31 seconds");
                }
                return yield* fs.lstat(target);
              }),
          }),
        );
        yield* fs.makeDirectory(`${fixture.worktree}/node_modules/pkg`, { recursive: true });
        yield* fs.writeFileString(`${fixture.worktree}/node_modules/pkg/index.js`, "export {};\n");
        slowPath = `${yield* fs.realPath(fixture.worktree)}/node_modules`;
        const run = yield* fixture.service.runNow.pipe(Effect.forkChild);
        yield* Deferred.await(walking);
        yield* TestClock.adjust("31 seconds");
        expect((yield* Fiber.join(run)).entries[0]).toMatchObject({ outcome: "removed" });
        expect(yield* fs.exists(fixture.worktree)).toBe(false);
      }),
    ),
  );
  it.effect.each([
    [
      "another thread starts using it",
      (worktree: string) => [
        shell({ branch: "feature", worktreePath: worktree }),
        shell({ id: ThreadId.make("thread-2"), branch: "feature", worktreePath: worktree }),
      ],
    ],
  ] as const)("keeps a worktree when %s during size measurement", ([, threadsWhileMeasuring]) =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* pausedMeasurementFixture();
        const { fs, repo, worktree } = fixture;
        fixture.setPolicy("tracked-changes");
        yield* fs.writeFileString(`${repo}/.git/info/exclude`, ".DS_Store\n");
        const metadata = `${worktree}/.DS_Store`;
        yield* fs.writeFileString(metadata, "Finder metadata");
        const cleanup = yield* fixture.service.runNow.pipe(Effect.forkChild);
        yield* Deferred.await(fixture.measuring);
        fixture.setThreads(threadsWhileMeasuring(worktree));
        yield* Deferred.succeed(fixture.resume, undefined);
        const report = yield* Fiber.join(cleanup);
        expect(checkoutEntries(report)[0]).toMatchObject({
          outcome: "kept",
          reason: "Thread activity or shared worktree changed since check",
          bytes: null,
        });
        expect(report.bytesFreed).toBe(0);
        expect(yield* fs.exists(worktree)).toBe(true);
        expect(yield* fs.readFileString(metadata)).toBe("Finder metadata");
      }),
    ),
  );
  it.live("reclaims a clean archived checkout immediately and preserves its branch history", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.setRetention(90);
        fixture.setThreads([
          shell({
            branch: "feature",
            worktreePath: fixture.worktree,
            archivedAt: fixture.at(-1),
            createdAt: fixture.at(-1),
            latestUserMessageAt: fixture.at(-1),
            latestRunCompletedAt: fixture.at(-1),
            latestRunId: RunId.make("completed-administrative-run"),
          }),
        ]);
        yield* fixture.fs.writeFileString(
          `${fixture.worktree}/tracked.txt`,
          "unique branch work\n",
        );
        yield* fixture.command(fixture.worktree, ["add", "tracked.txt"]);
        yield* fixture.command(fixture.worktree, ["commit", "-m", "unique work remains on branch"]);
        const before = (yield* fixture.command(fixture.repo, ["rev-parse", "refs/heads/feature"]))
          .stdout;
        const checkpoint = "refs/t3/orchestration-v2/checkpoints/generic-checkpoint";
        yield* fixture.command(fixture.repo, ["update-ref", checkpoint, before.trim()]);
        const report = yield* fixture.service.runNow;
        expect(checkoutEntries(report)[0]).toMatchObject({
          outcome: "removed",
          reason: "All thread owners are archived",
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
        expect(
          (yield* fixture.command(fixture.repo, ["rev-parse", "refs/heads/feature"])).stdout,
        ).toBe(before);
        expect((yield* fixture.command(fixture.repo, ["rev-parse", checkpoint])).stdout).toBe(
          before,
        );
      }),
    ),
  );
  it.live("reclaims an archived checkout containing only ignored Finder metadata", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.setThreads([
          shell({ branch: "feature", worktreePath: fixture.worktree, archivedAt: fixture.at(-1) }),
        ]);
        yield* fixture.fs.makeDirectory(`${fixture.worktree}/assets`);
        yield* fixture.fs.writeFileString(`${fixture.worktree}/assets/tracked.txt`, "source\n");
        yield* fixture.command(fixture.worktree, ["add", "assets/tracked.txt"]);
        yield* fixture.command(fixture.worktree, ["commit", "-m", "record nested source"]);
        yield* fixture.fs.writeFileString(`${fixture.repo}/.git/info/exclude`, ".DS_Store\n");
        for (const relative of [".DS_Store", "assets/.DS_Store"])
          yield* fixture.fs.writeFileString(`${fixture.worktree}/${relative}`, "Finder metadata");
        const before = (yield* fixture.command(fixture.repo, ["rev-parse", "refs/heads/feature"]))
          .stdout;

        expect(checkoutEntries(yield* fixture.service.runNow)[0]).toMatchObject({
          outcome: "removed",
          reason: "All thread owners are archived",
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
        expect(
          (yield* fixture.command(fixture.repo, ["rev-parse", "refs/heads/feature"])).stdout,
        ).toBe(before);
      }),
    ),
  );
  it.live.each([".env", ".DS_Store.backup"])(
    "preserves ignored %s alongside Finder metadata",
    (relative) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          yield* fixture.fs.writeFileString(`${fixture.repo}/.git/info/exclude`, ".DS_Store*\n");
          yield* fixture.fs.writeFileString(`${fixture.worktree}/.DS_Store`, "Finder metadata");
          yield* fixture.fs.writeFileString(`${fixture.worktree}/${relative}`, "retained bytes");
          expect(checkoutEntries(yield* fixture.service.runNow)[0]).toMatchObject({
            outcome: "kept",
          });
          expect(yield* fixture.fs.readFileString(`${fixture.worktree}/${relative}`)).toBe(
            "retained bytes",
          );
        }),
      ),
  );
  it.live.each(["directory", "symlink", "tracked-edit"] as const)(
    "preserves a %s named .DS_Store",
    (kind) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          yield* fixture.fs.writeFileString(`${fixture.repo}/.git/info/exclude`, ".DS_Store\n");
          const target = `${fixture.worktree}/.DS_Store`;
          const outside = `${fixture.repo}/retained.txt`;
          yield* fixture.fs.writeFileString(outside, "outside bytes");
          if (kind === "directory") {
            yield* fixture.fs.makeDirectory(target);
            yield* fixture.fs.writeFileString(`${target}/notes.txt`, "retained bytes");
          } else if (kind === "symlink") {
            yield* fixture.fs.symlink(outside, target);
          } else {
            yield* fixture.fs.writeFileString(target, "tracked metadata");
            yield* fixture.command(fixture.worktree, ["add", "-f", ".DS_Store"]);
            yield* fixture.command(fixture.worktree, ["commit", "-m", "track named file"]);
            yield* fixture.fs.writeFileString(target, "retained edit");
          }
          expect(checkoutEntries(yield* fixture.service.runNow)[0]).toMatchObject({
            outcome: "kept",
          });
          expect(yield* fixture.fs.exists(target)).toBe(true);
          expect(yield* fixture.fs.readFileString(outside)).toBe("outside bytes");
          if (kind === "directory")
            expect(yield* fixture.fs.readFileString(`${target}/notes.txt`)).toBe("retained bytes");
          if (kind === "symlink") expect(yield* fixture.fs.readLink(target)).toBe(outside);
          if (kind === "tracked-edit")
            expect(yield* fixture.fs.readFileString(target)).toBe("retained edit");
        }),
      ),
  );
  it.live.each([3, 90])(
    "keeps a recent unarchived checkout for its configured %s day delay",
    (days) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          fixture.setRetention(days);
          fixture.setThreads([
            shell({
              branch: "feature",
              worktreePath: fixture.worktree,
              latestUserMessageAt: fixture.at(-DAY_MS),
            }),
          ]);
          expect(checkoutEntries(yield* fixture.service.runNow)[0]).toMatchObject({
            outcome: "kept",
          });
          expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
        }),
      ),
  );
  it.live("reclaims shared archived families but preserves an Off or unarchived owner", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        const first = shell({
          branch: "feature",
          worktreePath: fixture.worktree,
          archivedAt: fixture.at(-1),
        });
        const sibling = shell({
          id: ThreadId.make("sibling"),
          branch: "feature",
          worktreePath: fixture.worktree,
          archivedAt: fixture.at(-1),
        });
        fixture.setThreads([first, { ...sibling, archivedAt: null }]);
        expect(checkoutEntries(yield* fixture.service.runNow)[0]?.reason).toBe(
          "Shared by 2 threads",
        );
        const otherProject = ProjectId.make("off-owner-project");
        fixture.setProjectWholeCleanupOff(otherProject);
        fixture.setThreads([first, { ...sibling, projectId: otherProject }]);
        expect(checkoutEntries(yield* fixture.service.runNow)[0]?.reason).toBe(
          "Whole-worktree cleanup is off for an owner",
        );
        fixture.setThreads([first, sibling]);
        expect(checkoutEntries(yield* fixture.service.runNow)[0]).toMatchObject({
          outcome: "removed",
        });
      }),
    ),
  );
  it.live("cleans an owned checkout beside a separately registered linked worktree", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        const registered = `${fixture.config.worktreesDir}/registered-project`;
        yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "registered", registered]);
        fixture.setProjectRoots(projectShells([fixture.repo, registered]));
        fixture.setThreads([
          shell({
            branch: "feature",
            worktreePath: fixture.worktree,
            archivedAt: fixture.at(-DAY_MS),
          }),
          shell({
            id: ThreadId.make("registered-owner"),
            projectId: ProjectId.make("project-2"),
            branch: "registered",
            worktreePath: registered,
            archivedAt: fixture.at(-DAY_MS),
          }),
        ]);
        const report = yield* fixture.service.runNow;
        expect(
          checkoutEntries(report).find((entry) => entry.path === fixture.worktree),
        ).toMatchObject({
          outcome: "removed",
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
        expect(yield* fixture.fs.exists(registered)).toBe(true);
      }),
    ),
  );
  it.live("protects an archived checkout used through an open output path with cwd elsewhere", () =>
    runCleanupTest(
      Effect.gen(function* () {
        let processPaths: readonly string[] = [];
        const fixture = yield* cleanupFixture().pipe(
          Effect.provideService(
            WorktreeConsumers.ProcessPaths,
            Effect.sync(() => processPaths),
          ),
        );
        fixture.setThreads([
          shell({ branch: "feature", worktreePath: fixture.worktree, archivedAt: fixture.at(-1) }),
        ]);
        processPaths = [`${fixture.worktree}/dist/bin.mjs`];
        const report = yield* fixture.service.runNow;
        expect(checkoutEntries(report)[0]?.reason).toContain("process is using a file");
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
        processPaths = [];
        expect(checkoutEntries(yield* fixture.service.runNow)[0]).toMatchObject({
          outcome: "removed",
        });
      }),
    ),
  );
  it.live("protects unknown ignored additions made while measuring a clean archived checkout", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        let measuredRoot: string | undefined;
        let additionWritten = false;
        const fixture = yield* cleanupFixture().pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readDirectory: (directory, options) =>
              Effect.gen(function* () {
                if (directory === measuredRoot && !additionWritten) {
                  additionWritten = true;
                  yield* fs.makeDirectory(`${directory}/.codex`, { recursive: true });
                  yield* fs.writeFileString(
                    `${directory}/.codex/retained-notes.txt`,
                    "new unique notes\n",
                  );
                }
                return yield* fs.readDirectory(directory, options);
              }),
          }),
        );
        measuredRoot = yield* fs.realPath(fixture.worktree);
        yield* fs.writeFileString(`${fixture.repo}/.git/info/exclude`, ".codex/\n");
        fixture.setThreads([
          shell({ branch: "feature", worktreePath: fixture.worktree, archivedAt: fixture.at(-1) }),
        ]);
        expect(checkoutEntries(yield* fixture.service.runNow)[0]).toMatchObject({
          outcome: "kept",
          bytes: null,
        });
        expect(yield* fs.readFileString(`${fixture.worktree}/.codex/retained-notes.txt`)).toBe(
          "new unique notes\n",
        );
      }),
    ),
  );
  it.live.each([
    { relative: "node_modules/package/index.js", disposable: true },
    { relative: "apps/desktop/node_modules/package/index.js", disposable: true },
    { relative: ".generated/types.ts", disposable: true },
    { relative: ".vite-hooks/_/pre-commit", disposable: true },
    { relative: "apps/web/dist/index.js", disposable: true },
    { relative: "prototype/example/dist/index.js", disposable: true },
    { relative: "apps/web/tsconfig.tsbuildinfo", disposable: true },
    { relative: "apps/marketing/.astro/types.d.ts", disposable: true },
    { relative: "apps/web/.tanstack/cache.json", disposable: true },
    { relative: "apps/desktop/dist-electron/boot.cjs", disposable: true },
    { relative: ".t3/userdata/statev2.sqlite", disposable: true },
    { relative: ".env.local", disposable: false },
    { relative: ".codex/config.toml", disposable: false },
    { relative: "prototype/example/.local/notes.txt", disposable: false },
    { relative: "research/retained.txt", disposable: false },
    { relative: "tmp/notes.txt", disposable: false },
    { relative: "build/notes.txt", disposable: true },
    { relative: "prototype/example/_build/dev/output.beam", disposable: true },
    { relative: "target", disposable: false },
    { relative: "build", disposable: false },
    { relative: "_build", disposable: false },
    { relative: "dist/source.js.orig", disposable: false },
    { relative: "native/resource-monitor/target/debug/binary", disposable: true },
    { relative: ".codex/node_modules/notes.txt", disposable: false },
    { relative: "prototype/example/.local/dist/notes.txt", disposable: false },
  ])("classifies ignored $relative for whole-worktree removal", ({ relative, disposable }) =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.setPolicy("tracked-changes");
        fixture.setThreads([
          shell({
            branch: "feature",
            worktreePath: fixture.worktree,
            archivedAt: fixture.at(-1),
          }),
        ]);
        yield* fixture.fs.writeFileString(
          `${fixture.repo}/.git/info/exclude`,
          ".generated/\n*.tsbuildinfo\n.astro/\n.tanstack/\ndist-electron/\nbuild\ntarget\n_build\n.env*\n.codex/\n.local/\nresearch/\ntmp/\n",
        );
        if (relative === ".vite-hooks/_/pre-commit") {
          yield* fixture.fs.makeDirectory(`${fixture.worktree}/.vite-hooks/_`, { recursive: true });
          yield* fixture.fs.writeFileString(
            `${fixture.worktree}/.vite-hooks/pre-commit`,
            "tracked hook\n",
          );
          yield* fixture.command(fixture.worktree, ["add", ".vite-hooks/pre-commit"]);
          yield* fixture.command(fixture.worktree, ["commit", "-m", "record hook source"]);
          yield* fixture.fs.writeFileString(`${fixture.worktree}/.vite-hooks/_/.gitignore`, "*\n");
        }
        if (relative === "dist/source.js.orig") {
          yield* fixture.fs.makeDirectory(`${fixture.worktree}/dist`);
          yield* fixture.fs.writeFileString(
            `${fixture.worktree}/dist/source.js`,
            "tracked output\n",
          );
          yield* fixture.command(fixture.worktree, ["add", "-f", "dist/source.js"]);
          yield* fixture.command(fixture.worktree, ["commit", "-m", "record tracked output"]);
        }
        yield* fixture.fs.makeDirectory(
          `${fixture.worktree}/${relative.split("/").slice(0, -1).join("/")}`,
          { recursive: true },
        );
        yield* fixture.fs.writeFileString(
          `${fixture.worktree}/${relative}`,
          "unique retained bytes\n",
        );
        const report = yield* fixture.service.runNow;
        expect(checkoutEntries(report)[0]).toMatchObject({
          outcome: disposable ? "removed" : "kept",
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(!disposable);
        if (!disposable) {
          expect(checkoutEntries(report)[0]).toMatchObject({ bytes: null });
          expect(checkoutEntries(report)[0]?.reason).toContain("Has ignored files");
          expect(yield* fixture.fs.readFileString(`${fixture.worktree}/${relative}`)).toBe(
            "unique retained bytes\n",
          );
        }
      }),
    ),
  );
  it.live.each([
    {
      title: "removes ignored installs without following their links",
      relative: "node_modules",
      disposable: true,
    },
    {
      title: "preserves unrecognized ignored installs without following their links",
      relative: ".codex/node_modules",
      disposable: false,
    },
  ])("$title", ({ relative, disposable }) =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, setPolicy } = yield* cleanupFixture();
        setPolicy("tracked-changes");
        const sizes = yield* Effect.forEach(yield* fs.readDirectory(worktree), (name) =>
          fs.stat(`${worktree}/${name}`).pipe(Effect.map((stat) => Number(stat.size))),
        );
        const outside = yield* fs.makeTempDirectoryScoped();
        const install = `${worktree}/${relative}`;
        yield* fs.writeFileString(`${outside}/external`, "must not count");
        yield* fs.makeDirectory(`${install}/nested`, { recursive: true });
        yield* fs.writeFileString(`${install}/nested/file`, "count me");
        yield* fs.symlink(outside, `${install}/directory-link`);
        yield* fs.symlink(`${outside}/external`, `${install}/file-link`);
        yield* fs.symlink(`${outside}/missing`, `${install}/dangling-link`);
        const report = yield* service.runNow;
        expect(sizes.length).toBeGreaterThan(0);
        if (disposable) {
          expect(checkoutEntries(report)[0]).toMatchObject({ outcome: "removed" });
          expect(yield* fs.exists(worktree)).toBe(false);
        } else {
          expect(checkoutEntries(report)[0]).toMatchObject({
            outcome: "kept",
            bytes: null,
            files: null,
          });
          expect(checkoutEntries(report)[0]?.reason).toContain(`ignored files (${relative}/)`);
          expect(report.bytesFreed).toBe(0);
          expect(yield* fs.exists(`${install}/nested/file`)).toBe(true);
        }
        expect(yield* fs.readFileString(`${outside}/external`)).toBe("must not count");
      }),
    ),
  );
  it.live("keeps a worktree when measuring its size cannot inspect directories", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { service, worktree } = yield* cleanupFixture().pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readDirectory: (directory) => fs.readDirectory(`${directory}/missing-directory`),
          }),
        );
        const report = yield* service.runNow;
        expect(checkoutEntries(report)[0]).toMatchObject({
          outcome: "kept",
          reason: "Worktree could not be fully inspected",
          bytes: null,
          files: null,
        });
        expect(report.bytesFreed).toBe(0);
        expect(yield* fs.exists(worktree)).toBe(true);
      }),
    ),
  );
  it.live.each([
    ["thread", "Thread activity or shared worktree changed since check"],
    ["preview", "Preview is still using the worktree"],
    ["provider", "Provider session is still open"],
  ] as const)("keeps a worktree when %s ownership changes during measurement", ([owner, reason]) =>
    runCleanupTest(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const measuring = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        let measuredPath: string | undefined;
        const fixture = yield* cleanupFixture().pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readDirectory: (directory) =>
              Effect.gen(function* () {
                if (directory === measuredPath) {
                  yield* Deferred.succeed(measuring, undefined);
                  yield* Deferred.await(resume);
                }
                return yield* fs.readDirectory(directory);
              }),
          }),
        );
        measuredPath = yield* fs.realPath(fixture.worktree);
        fixture.setPolicy("tracked-changes");
        const cleanup = yield* fixture.service.runNow.pipe(Effect.forkChild);
        yield* Deferred.await(measuring);
        if (owner === "thread")
          fixture.setThreads([
            shell({ branch: "feature", worktreePath: fixture.worktree, status: "running" }),
          ]);
        else if (owner === "preview") fixture.setPreviewPaths([fixture.worktree]);
        else fixture.acquireProviderOwnership();
        yield* Deferred.succeed(resume, undefined);
        const report = yield* Fiber.join(cleanup);
        expect(checkoutEntries(report)[0]).toMatchObject({
          outcome: "kept",
          reason,
          bytes: null,
        });
        expect(report.bytesFreed).toBe(0);
        expect(yield* fs.exists(fixture.worktree)).toBe(true);
      }),
    ),
  );
  it.live("follows a branch switched while nothing watched the worktree", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, worktree, command, threadBranches } = yield* cleanupFixture();
        yield* command(worktree, ["switch", "-c", "renamed"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Repository or branch changed",
        });
        expect(threadBranches()).toEqual(["renamed"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "removed" });
      }),
    ),
  );
  it.live("removes a worktree whose earlier removal was stopped while it moved files", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, command } = yield* cleanupFixture();
        const adminDir = (yield* command(worktree, [
          "rev-parse",
          "--absolute-git-dir",
        ])).stdout.trim();
        const aside = `${worktree}.removing-abc123`;
        yield* fs.makeDirectory(aside);
        yield* fs.rename(`${worktree}/tracked.txt`, `${aside}/tracked.txt`);
        yield* fs.writeFileString(`${adminDir}/t3-removing`, aside);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "removed" });
        expect(yield* fs.exists(worktree)).toBe(false);
        expect(yield* fs.exists(aside)).toBe(false);
      }),
    ),
  );
  it.live("keeps a branch binding when saved-workspace authority changes during measurement", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* pausedMeasurementFixture();
        const sweep = yield* fixture.service.runNow.pipe(Effect.forkChild);
        yield* Deferred.await(fixture.measuring);
        yield* fixture.command(fixture.worktree, ["switch", "-c", "renamed"]);
        yield* fixture.fs.writeFileString(`${fixture.worktree}/tracked.txt`, "local work\n");
        fixture.protectSavedWorkspace(
          fixture.worktree,
          "The workspace is protected by a saved-workspace operation.",
        );
        yield* Deferred.succeed(fixture.resume, undefined);
        const report = yield* Fiber.join(sweep);
        expect(fixture.threadBranches()).toEqual(["feature"]);
        expect(fixture.metadataCommands).toEqual([]);
        expect(checkoutEntries(report)[0]).toMatchObject({
          outcome: "kept",
          reason: "The workspace is protected by a saved-workspace operation.",
        });
      }),
    ),
  );
  it.live("does not measure a worktree kept for an open provider session", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const walked: Array<string> = [];
        const fixture = yield* cleanupFixture().pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readDirectory: (directory, options) => {
              walked.push(directory);
              return fs.readDirectory(directory, options);
            },
          }),
        );
        const root = yield* fs.realPath(fixture.worktree);
        fixture.setOpenSessionCwd(fixture.worktree);
        const kept = yield* fixture.service.runNow;
        expect(checkoutEntries(kept)[0]).toMatchObject({
          outcome: "kept",
          reason: "Provider session is still open",
          bytes: null,
        });
        expect(walked.filter((directory) => directory.startsWith(root))).toEqual([]);
        fixture.setOpenSessionCwd(null);
        const removed = yield* fixture.service.runNow;
        expect(checkoutEntries(removed)[0]).toMatchObject({ outcome: "removed" });
        expect(checkoutEntries(removed)[0]?.bytes).toBeGreaterThan(0);
        expect(walked).toContain(root);
      }),
    ),
  );
  it.live("keeps a branch's merge autostash when git status is clean", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, repo, worktree, command } = yield* cleanupFixture();
        yield* command(repo, ["commit", "--allow-empty", "-m", "topic"]);
        yield* fs.writeFileString(`${worktree}/tracked.txt`, "local edit\n");
        yield* command(worktree, ["merge", "--autostash", "--no-ff", "--no-commit", "main"]);
        expect((yield* command(worktree, ["status", "--porcelain"])).stdout).toBe("");
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept" });
        yield* command(worktree, ["merge", "--abort"]);
        expect(yield* fs.readFileString(`${worktree}/tracked.txt`)).toBe("local edit\n");
      }),
    ),
  );
  it.live("compares the checked-out branch without a full status", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const {
          service,
          fs,
          repo,
          worktree,
          command,
          fullStatusCalls,
          threadBranches,
          setThreads,
        } = yield* cleanupFixture();
        const changed = { outcome: "kept", reason: "Repository or branch changed" };
        // A branch that has no commit yet is still a different branch.
        yield* command(worktree, ["switch", "--orphan", "other"]);
        expect(checkoutEntries(yield* service.runNow)[0]).toMatchObject(changed);
        // Status output reserves a leading "(" for a detached HEAD.
        yield* command(worktree, ["switch", "-c", "(feature)", "feature"]);
        setThreads([shell({ branch: "(feature)", worktreePath: worktree })]);
        expect(checkoutEntries(yield* service.runNow)[0]).toMatchObject(changed);
        setThreads([shell({ branch: "feature", worktreePath: worktree })]);
        yield* command(worktree, ["tag", "feature", "feature"]);
        // Newer Git refuses to create a tag named HEAD, but still reads one.
        yield* command(worktree, ["update-ref", "refs/tags/HEAD", "refs/heads/feature"]);
        yield* command(worktree, ["switch", "feature"]);
        expect(checkoutEntries(yield* service.runNow)[0]).toMatchObject(changed);
        expect(threadBranches()).toEqual(["feature"]);
        yield* command(worktree, ["update-ref", "-d", "refs/tags/HEAD"]);
        const index = (yield* command(worktree, ["rev-parse", "--git-path", "index"])).stdout;
        yield* fs.writeFileString(`${index.trim()}.lock`, "");
        const locked = checkoutEntries(yield* service.runNow)[0];
        expect(locked).toMatchObject({
          outcome: "failed",
          projectPath: repo,
          path: worktree,
          threadId: "thread-1",
          threadTitle: "Thread",
        });
        expect(locked?.reason).toContain("Git index is locked");
        expect(yield* fs.readFileString(`${worktree}/tracked.txt`)).toBe("original\n");
        yield* fs.remove(`${index.trim()}.lock`);
        const gitFile = yield* fs.readFileString(`${worktree}/.git`);
        yield* fs.writeFileString(`${worktree}/.git`, "gitdir: /missing-git-directory\n");
        expect(checkoutEntries(yield* service.runNow)[0]).toMatchObject({
          outcome: "kept",
          reason: "Repository and project mapping changed",
        });
        yield* fs.writeFileString(`${worktree}/.git`, gitFile);
        expect(checkoutEntries(yield* service.runNow)[0]).toMatchObject({ outcome: "removed" });
        expect(fullStatusCalls()).toBe(0);
      }),
    ),
  );
  it.live("removes a clean detached worktree only when every commit is on a branch", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, command } = yield* cleanupFixture();
        yield* command(worktree, ["checkout", "--detach"]);
        yield* fs.writeFileString(`${worktree}/tracked.txt`, "unpushed\n");
        yield* command(worktree, ["commit", "-am", "unpushed"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept" });
        yield* command(worktree, ["checkout", "--detach", "main"]);
        yield* command(worktree, ["-c", "sequence.editor=echo break >>", "rebase", "-i", "--root"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept" });
        yield* command(worktree, ["rebase", "--abort"]);
        yield* command(worktree, ["checkout", "-b", "topic", "main"]);
        yield* command(worktree, ["commit", "--allow-empty", "-m", "topic"]);
        yield* command(worktree, ["checkout", "--detach", "main"]);
        yield* fs.writeFileString(`${worktree}/tracked.txt`, "autostashed\n");
        yield* command(worktree, ["merge", "--autostash", "--no-ff", "--no-commit", "topic"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept" });
        yield* command(worktree, ["merge", "--abort"]);
        expect(yield* fs.readFileString(`${worktree}/tracked.txt`)).toBe("autostashed\n");
        yield* command(worktree, ["checkout", "--", "tracked.txt"]);
        yield* command(worktree, ["bisect", "start"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept" });
        yield* command(worktree, ["bisect", "reset"]);
        // Picking a commit the branch already has stops with nothing to commit.
        yield* Effect.flip(command(worktree, ["cherry-pick", "main"]));
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept" });
        yield* command(worktree, ["cherry-pick", "--abort"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "removed" });
      }),
    ),
  );
  it.live.each([["with its Git link broken"], ["with its Git link repaired"]] as const)(
    "keeps a worktree %s when its project folder was moved",
    ([state]) =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, repo, worktree, command } = yield* cleanupFixture({
            ...DEFAULT_SERVER_SETTINGS.storageCleanup,
            worktreeOnMerge: true,
            worktreeAfterDays: null,
          });
          const moved = `${yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-moved-" })}/repo`;
          yield* fs.rename(repo, moved);
          if (state === "with its Git link repaired")
            yield* command(moved, ["worktree", "repair", worktree]);
          expect((yield* service.runNow).entries[0]).toMatchObject({
            kind: "worktree",
            outcome: "kept",
            reason: "Project folder is missing",
          });
          expect(yield* fs.exists(worktree)).toBe(true);
        }),
      ),
  );
  it.live("keeps a worktree whose branch ref was deleted instead of failing", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, repo, worktree, command } = yield* cleanupFixture();
        yield* command(repo, ["update-ref", "-d", "refs/heads/feature"]);
        expect((yield* command(worktree, ["symbolic-ref", "HEAD"])).stdout.trim()).toBe(
          "refs/heads/feature",
        );
        expect((yield* service.runNow).entries[0]).toMatchObject({
          kind: "worktree",
          outcome: "kept",
        });
      }),
    ),
  );
  it.each([undefined, "dependencies", "future-resource"])(
    "decodes omitted and unfamiliar worktree resource detail: %s",
    (resource) => {
      const report = decodeCleanupReport({
        trigger: "manual",
        startedAt: "2026-06-10T12:00:00.000Z",
        finishedAt: "2026-06-10T12:00:01.000Z",
        entries: [
          {
            kind: "worktree",
            ...(resource === undefined ? {} : { worktreeResource: resource }),
            outcome: "kept",
            reason: "Retained worktree content",
            path: null,
            threadId: null,
            threadTitle: null,
          },
        ],
        counts: { removed: 0, kept: 1, failed: 0 },
        omittedCount: 0,
      });
      expect(report.entries[0]?.worktreeResource).toBe(resource);
      expect(decodeLegacyCleanupReport(encodeCleanupReport(report)).counts).toEqual(report.counts);
    },
  );
  it.live("retains clean archived source when an unresolved historical owner claims its path", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.setThreads([
          shell({ branch: "feature", worktreePath: fixture.worktree, archivedAt: fixture.at(-1) }),
        ]);
        fixture.setHistoricalOwners([
          {
            threadId: "unresolved-legacy-owner",
            projectId: "missing-project",
            branch: null,
            worktreePath: fixture.worktree,
          },
        ]);
        const report = yield* fixture.service.runNow;
        expect(report.entries).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              outcome: "kept",
              reason: expect.stringContaining("Historical thread ownership"),
            }),
          ]),
        );
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
        expect(
          (yield* fixture.command(fixture.repo, ["show-ref", "--verify", "refs/heads/feature"]))
            .exitCode,
        ).toBe(0);
      }),
    ),
  );

  // Whole-worktree cleanup preserves unknown files even when Git ignores them.
  it.live.each([
    ["any-local-files", ".env", "kept"],
    ["uncommitted-changes", ".env", "kept"],
    ["uncommitted-changes", "notes.txt", "kept"],
    ["tracked-changes", "notes.txt", "kept"],
    ["tracked-changes", "tracked.txt", "kept"],
  ] as const)("applies %j", ([policy, file, outcome]) =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, setPolicy } = yield* cleanupFixture();
        setPolicy(policy);
        expect(yield* service.latestReport).toBeNull();
        yield* fs.writeFileString(`${worktree}/${file}`, "local data\n");
        const report = yield* service.runNow;
        yield* service.drain;
        expect(report.trigger).toBe("manual");
        expect(
          report.entries.filter(
            (entry) => entry.kind === "worktree" && entry.worktreeResource === undefined,
          ),
        ).toMatchObject([
          {
            outcome,
            path: worktree,
            threadId: "thread-1",
            threadTitle: "Thread",
            bytes: null,
            files: null,
          },
        ]);
        expect(report.bytesFreed).toBe(0);
        expect(yield* fs.exists(worktree)).toBe(outcome === "kept");
        expect(yield* service.latestReport).toEqual(report);
        if (outcome === "kept")
          expect(checkoutEntries(report)[0]?.reason).toContain(
            file === ".env" ? "ignored files (.env)" : "uncommitted changes (1 file)",
          );
      }),
    ),
  );
  it.effect.each([
    ["unchanged", "removed", "No commits beyond the project branch"],
    ["unmerged", "kept", "Has commits beyond the project branch"],
    ["detached", "kept", "Project branch is unavailable"],
    ["merged-only", "kept", "No remote is configured for merged-worktree cleanup"],
  ] as const)("cleans archived local-only worktrees: %s", ([state, outcome, reason]) =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const { service, fs, repo, worktree, command, setThreads, statusCommands } =
          yield* cleanupFixture({
            ...DEFAULT_SERVER_SETTINGS.storageCleanup,
            worktreeUnchanged: state !== "merged-only",
            worktreeOnMerge: true,
          });
        yield* command(repo, ["branch", "-m", "main", "trunk"]);
        setThreads([shell({ branch: "feature", worktreePath: worktree, archivedAt: at(-DAY_MS) })]);
        if (state === "unmerged") {
          yield* fs.writeFileString(`${worktree}/tracked.txt`, "unmerged work\n");
          yield* command(worktree, ["commit", "-am", "unmerged work"]);
        }
        if (state === "detached") yield* command(repo, ["checkout", "--detach"]);

        const report = yield* service.runNow;
        expect(checkoutEntries(report)[0]).toMatchObject({ outcome, reason });
        expect(yield* fs.exists(worktree)).toBe(outcome === "kept");
        // A full status walks the whole checkout; only a removable worktree pays for it.
        if (outcome === "kept") expect(statusCommands()).toBe(0);
        expect(
          (yield* command(repo, ["show-ref", "--verify", "refs/heads/feature"])).stdout,
        ).not.toBe("");
      }),
    ),
  );
  it.effect.each(["thread", "subagent"] as const)(
    "removes a settled %s worktree whose commits landed on the default branch by cherry-pick",
    (kind) =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fixture = yield* cleanupFixture({
            ...DEFAULT_SERVER_SETTINGS.storageCleanup,
            worktreeOnMerge: true,
            worktreeUnchanged: true,
            worktreeAfterDays: null,
          });
          const { repo, worktree, command, fs } = fixture;
          const remote = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-remote-" });
          yield* command(remote, ["init", "--bare", "-b", "main"]);
          yield* command(repo, ["remote", "add", "origin", remote]);
          yield* fs.writeFileString(`${repo}/other.txt`, "someone else's work\n");
          yield* command(repo, ["add", "other.txt"]);
          yield* command(repo, ["commit", "-m", "other work"]);
          yield* command(repo, ["push", "origin", "main"]);
          yield* fs.writeFileString(`${worktree}/tracked.txt`, "landed work\n");
          yield* command(worktree, ["commit", "-am", "landed work"]);
          yield* command(repo, ["cherry-pick", "feature"]);
          yield* command(repo, ["push", "origin", "main"]);
          expect((yield* command(worktree, ["cherry", "origin/main", "HEAD"])).stdout).toMatch(
            /^- /,
          );
          const parent = shell({
            branch: "parent-branch",
            status: "completed",
            settledAt: at(-DAY_MS),
          });
          const thread = shell({
            id: ThreadId.make("landed"),
            branch: "feature",
            worktreePath: worktree,
            status: "completed",
            settledAt: at(-DAY_MS),
            ...(kind === "subagent"
              ? {
                  lineage: {
                    parentThreadId: parent.id,
                    rootThreadId: parent.id,
                    relationshipToParent: "subagent" as const,
                  },
                }
              : {}),
          });
          fixture.setThreads(kind === "subagent" ? [thread, parent] : [thread]);

          const report = yield* fixture.service.runNow;
          expect(report.entries.find((entry) => entry.threadId === thread.id)).toMatchObject({
            outcome: "removed",
          });
          expect(yield* fs.exists(worktree)).toBe(false);
        }),
      ),
  );
  it.live("keeps an unsettled new thread's unchanged worktree after its first turn", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, setThreads } = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeSettledAfterDays: 11,
          worktreeOnMerge: true,
          worktreeUnchanged: true,
        });
        const now = yield* DateTime.now;
        const minutesAgo = (minutes: number) => DateTime.subtract(now, { minutes });
        const thread = shell({
          branch: "feature",
          worktreePath: worktree,
          status: "completed",
          createdAt: minutesAgo(40),
          latestUserMessageAt: minutesAgo(40),
          latestRunRequestedAt: minutesAgo(40),
          latestRunStartedAt: minutesAgo(40),
          latestRunCompletedAt: minutesAgo(20),
          updatedAt: minutesAgo(20),
        });
        setThreads([thread]);

        const report = yield* service.runNow;
        expect(report.entries[0]).toMatchObject({ outcome: "kept" });
        expect(yield* fs.exists(worktree)).toBe(true);

        setThreads([{ ...thread, settledAt: minutesAgo(10), updatedAt: minutesAgo(10) }]);
        const settled = yield* service.runNow;
        expect(settled.entries[0]).toMatchObject({
          outcome: "removed",
          reason: "No commits beyond the project branch",
        });
      }),
    ),
  );
  it.live(
    "keeps the tracking ref and a stale checkout when the fetch candidate gains protection",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture({
            ...DEFAULT_SERVER_SETTINGS.storageCleanup,
            worktreeUnchanged: true,
            worktreeOnDelete: true,
          });
          const { service, fs, repo, worktree, command } = fixture;
          const remote = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-remote-" });
          yield* command(remote, ["init", "--bare", "-b", "main"]);
          yield* command(repo, ["remote", "add", "origin", remote]);
          yield* command(repo, ["push", "origin", "main"]);
          yield* command(repo, ["remote", "set-head", "origin", "main"]);
          const trackingRef = "refs/remotes/origin/main";
          const original = (yield* command(repo, ["rev-parse", trackingRef])).stdout.trim();

          const branch = "retained-feature";
          const retained = `${worktree}-retained`;
          yield* command(repo, ["worktree", "add", "-b", branch, retained]);
          yield* fs.writeFileString(`${retained}/tracked.txt`, "later commit\n");
          yield* command(retained, ["commit", "-am", "later commit"]);
          yield* command(retained, ["push", "origin", "HEAD:main"]);
          yield* command(retained, ["switch", "--detach"]);
          yield* command(repo, ["branch", "-D", branch]);
          yield* command(repo, ["update-ref", trackingRef, original]);
          fixture.setThreads([
            shell({ branch: "feature", worktreePath: worktree, archivedAt: at(-DAY_MS) }),
          ]);
          fixture.setDeletedThreads([
            shell({
              id: ThreadId.make("retained-owner"),
              branch,
              worktreePath: retained,
              deletedAt: at(-DAY_MS),
            }),
          ]);
          fixture.onDependencyInspection(
            Effect.sync(() =>
              fixture.protectSavedWorkspace(worktree, "Keep workspace is enabled."),
            ),
            "StorageCleanup.listRemotes",
          );

          const report = yield* service.runNow;
          expect(yield* fs.exists(retained)).toBe(true);
          expect((yield* command(repo, ["rev-parse", trackingRef])).stdout.trim()).toBe(original);
          expect(checkoutEntries(report)).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                path: worktree,
                outcome: "kept",
                reason: "Keep workspace is enabled.",
              }),
              expect.objectContaining({
                path: retained,
                outcome: "kept",
                reason: "Repository or branch changed",
              }),
            ]),
          );
        }),
      ),
  );
  it.live("keeps all files when a late tracked edit blocks removal", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, setPolicy, editBeforeRemoval } = yield* cleanupFixture();
        setPolicy("tracked-changes");
        editBeforeRemoval();
        const report = yield* service.runNow;
        expect(checkoutEntries(report)[0]).toMatchObject({
          outcome: "failed",
          bytes: null,
          files: null,
        });
        expect(report.bytesFreed).toBe(0);
        expect(checkoutEntries(report)[0]?.reason).toContain(
          "contains modified or untracked files",
        );
        expect(yield* fs.readFileString(`${worktree}/tracked.txt`)).toBe("late edit\n");
        expect(yield* fs.readFileString(`${worktree}/notes.txt`)).toBe("untracked\n");
        expect(yield* fs.readFileString(`${worktree}/.env`)).toBe("ignored\n");
      }),
    ),
  );
  it.live("keeps staged edits in tracked-only mode", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, setPolicy, command } = yield* cleanupFixture();
        setPolicy("tracked-changes");
        yield* fs.writeFileString(`${worktree}/tracked.txt`, "staged\n");
        yield* command(worktree, ["add", "tracked.txt"]);
        expect(checkoutEntries(yield* service.runNow)[0]).toMatchObject({
          outcome: "kept",
          reason: "Has uncommitted changes (1 file)",
        });
        expect(yield* fs.exists(worktree)).toBe(true);
      }),
    ),
  );
  it.live.each(["--assume-unchanged", "--skip-worktree"] as const)(
    "keeps tracked edits that git status hides (%s)",
    (flag) =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, worktree, command } = yield* cleanupFixture();
          yield* command(worktree, ["update-index", flag, "tracked.txt"]);
          yield* fs.writeFileString(`${worktree}/tracked.txt`, "hidden edit\n");
          expect(checkoutEntries(yield* service.runNow)[0]).toMatchObject({ outcome: "kept" });
          expect(yield* fs.readFileString(`${worktree}/tracked.txt`)).toBe("hidden edit\n");
        }),
      ),
  );
  it.live(
    "reports shared and running worktrees but omits disabled rules and missing directories",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          const { service, fs, worktree, setThreads } = fixture;
          setThreads([shell({ branch: "feature", worktreePath: worktree, status: "running" })]);
          expect(checkoutEntries(yield* service.runNow)[0]?.reason).toContain("Thread is running");
          setThreads([
            shell({ branch: "feature", worktreePath: worktree }),
            shell({ id: ThreadId.make("thread-2"), branch: "feature", worktreePath: worktree }),
          ]);
          expect(checkoutEntries(yield* service.runNow)[0]?.reason).toBe("Shared by 2 threads");
          setThreads([
            shell({ branch: "feature", worktreePath: worktree }),
            shell({
              id: ThreadId.make("thread-2"),
              branch: "feature",
              worktreePath: worktree,
              archivedAt: at(-DAY_MS),
            }),
          ]);
          expect(checkoutEntries(yield* service.runNow)[0]?.reason).toBe("Shared by 2 threads");
          expect(yield* fs.exists(worktree)).toBe(true);
          const audit = yield* fs.readFileString(
            `${fixture.config.logsDir}/storage-cleanup.audit.ndjson`,
          );
          expect(audit).toContain('"event":"worktree-decision"');
          expect(audit).toContain('"reason":"Shared by 2 threads"');
          fixture.disable();
          expect(
            (yield* service.runNow).entries.filter(
              (entry) => entry.kind === "worktree" && entry.worktreeResource !== "dependencies",
            ),
          ).toEqual([]);
          yield* fs.remove(worktree, { recursive: true });
          expect(
            (yield* service.runNow).entries.filter(
              (entry) => entry.kind === "worktree" && entry.worktreeResource === undefined,
            ),
          ).toEqual([]);
        }),
      ),
  );
  it.live("persists sweep and dependency decision records in the local audit file", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.disable();
        fixture.setDependencyPolicy(8);
        yield* fixture.fs.makeDirectory(`${fixture.worktree}/node_modules`, { recursive: true });
        const report = yield* fixture.service.runNow;
        expect(report.entries).toContainEqual(
          expect.objectContaining({
            kind: "worktree",
            worktreeResource: "dependencies",
            outcome: "kept",
            reason: "Dependencies: No dependency install could be safely recognized",
          }),
        );
        const audit = yield* fixture.fs.readFileString(
          `${fixture.config.logsDir}/storage-cleanup.audit.ndjson`,
        );
        expect(audit).toContain('"event":"sweep-start"');
        expect(audit).toContain('"event":"sweep-finish"');
        expect(audit).toContain('"event":"candidate"');
        expect(audit).toContain('"trigger":"manual"');
      }),
    ),
  );
  it.live("removes a supported old dependency install and reports estimated bytes", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.disable();
        fixture.setDependencyPolicy(8);
        yield* fixture.fs.writeFileString(
          `${fixture.worktree}/package.json`,
          '{"name":"fixture","version":"1.0.0"}',
        );
        yield* fixture.fs.writeFileString(
          `${fixture.worktree}/package-lock.json`,
          '{"name":"fixture","version":"1.0.0","lockfileVersion":3,"packages":{"":{"name":"fixture","version":"1.0.0"}}}',
        );
        yield* fixture.command(fixture.worktree, [
          "add",
          ".gitignore",
          "package.json",
          "package-lock.json",
        ]);
        yield* fixture.command(fixture.worktree, ["commit", "-m", "add dependency markers"]);
        yield* fixture.fs.makeDirectory(`${fixture.worktree}/node_modules`, { recursive: true });
        yield* fixture.fs.writeFileString(
          `${fixture.worktree}/node_modules/.package-lock.json`,
          '{"name":"fixture","lockfileVersion":3,"packages":{}}',
        );
        yield* fixture.seedAgedDependencyUse;
        const report = yield* fixture.service.runNow;
        expect(report.entries).toContainEqual(
          expect.objectContaining({
            kind: "worktree",
            worktreeResource: "dependencies",
            outcome: "removed",
            reason: "Dependencies: Removed npm dependencies; reclaimed size is estimated",
            path: `${fixture.worktree}/node_modules`,
            bytes: expect.any(Number),
          }),
        );
        expect(yield* fixture.fs.exists(`${fixture.worktree}/node_modules`)).toBe(false);
        const audit = yield* fixture.fs.readFileString(
          `${fixture.config.logsDir}/storage-cleanup.audit.ndjson`,
        );
        expect(audit).toContain('"event":"candidate"');
        expect(audit).toContain('"outcome":"removed"');
      }),
    ),
  );
  it.live("reports revalidation query failures and retains dependency installs", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.disable();
        fixture.setDependencyPolicy(8);
        yield* fixture.fs.writeFileString(
          `${fixture.worktree}/package.json`,
          '{"name":"fixture","version":"1.0.0"}',
        );
        yield* fixture.fs.writeFileString(
          `${fixture.worktree}/package-lock.json`,
          '{"name":"fixture","version":"1.0.0","lockfileVersion":3,"packages":{"":{"name":"fixture","version":"1.0.0"}}}',
        );
        yield* fixture.command(fixture.worktree, [
          "add",
          ".gitignore",
          "package.json",
          "package-lock.json",
        ]);
        yield* fixture.command(fixture.worktree, ["commit", "-m", "add dependency markers"]);
        yield* fixture.fs.makeDirectory(`${fixture.worktree}/node_modules`, { recursive: true });
        yield* fixture.fs.writeFileString(
          `${fixture.worktree}/node_modules/.package-lock.json`,
          '{"name":"fixture","lockfileVersion":3,"packages":{}}',
        );
        fixture.failEligibilityRevalidation();
        yield* fixture.seedAgedDependencyUse;
        const report = yield* fixture.service.runNow;
        const detail = "Fixture eligibility revalidation failure";
        const failed = report.entries.find(
          (entry) =>
            entry.kind === "worktree" &&
            entry.worktreeResource === "dependencies" &&
            entry.outcome === "failed",
        );
        expect(failed?.reason).toContain(detail);
        expect(report.counts.failed).toBe(1);
        expect(yield* fixture.fs.exists(`${fixture.worktree}/node_modules`)).toBe(true);
        const auditText = yield* fixture.fs.readFileString(
          `${fixture.config.logsDir}/storage-cleanup.audit.ndjson`,
        );
        expect(auditText).toContain('"event":"candidate"');
        expect(auditText).toContain('"outcome":"failed"');
        expect(auditText).toContain(detail);
      }),
    ),
  );
  it.live("does not report dependency cleanup after its worktree was removed", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.setDependencyPolicy(8);

        const report = yield* fixture.service.runNow;
        expect(report.entries).toContainEqual(
          expect.objectContaining({
            kind: "worktree",
            outcome: "removed",
            path: fixture.worktree,
          }),
        );
        expect(report.counts).toEqual({ removed: 1, kept: 0, failed: 0 });
        expect(
          report.entries.filter(
            (entry) => entry.kind === "worktree" && entry.worktreeResource === "dependencies",
          ),
        ).toEqual([]);
        const auditText = yield* fixture.fs.readFileString(
          `${fixture.config.logsDir}/storage-cleanup.audit.ndjson`,
        );
        const auditRecords = auditText
          .trim()
          .split("\n")
          .map(
            (line) =>
              JSON.parse(line) as {
                event?: string;
                kind?: string;
                worktreeResource?: string;
              },
          );
        expect(
          auditRecords.filter(
            (record) =>
              record.event === "candidate" &&
              record.kind === "worktree" &&
              record.worktreeResource === "dependencies",
          ),
        ).toEqual([]);
      }),
    ),
  );
  it.live("does not report deleted threads with disabled dependency cleanup", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.disable();
        fixture.setDependencyPolicy(8);
        const disabledProjectId = ProjectId.make("disabled-dependency-project");
        const deletedThread = shell({
          id: ThreadId.make("deleted-disabled-dependency"),
          projectId: disabledProjectId,
          branch: "feature",
          worktreePath: fixture.worktree,
          createdAt: at(-40 * DAY_MS),
          updatedAt: at(-30 * DAY_MS),
          deletedAt: at(-30 * DAY_MS),
        });
        const payload = encodeFullThread(
          decodeFullThread({
            ...deletedThread,
            createdAt: DateTime.formatIso(deletedThread.createdAt),
            updatedAt: DateTime.formatIso(deletedThread.updatedAt),
            deletedAt: DateTime.formatIso(deletedThread.deletedAt!),
          }),
        );
        fixture.setThreads([]);
        fixture.setProjectWorktreeCleanupOff(disabledProjectId);
        fixture.setDeletedDependencyRows([
          { payload_json: payload, workspaceRoot: fixture.repo, latestEventAt: null },
        ]);

        const report = yield* fixture.service.runNow;
        expect(
          report.entries.some(
            (entry) =>
              entry.kind === "worktree" &&
              entry.worktreeResource === "dependencies" &&
              entry.threadId === deletedThread.id &&
              entry.path === `${fixture.worktree}/node_modules`,
          ),
        ).toBe(false);
        const auditText = yield* fixture.fs.readFileString(
          `${fixture.config.logsDir}/storage-cleanup.audit.ndjson`,
        );
        expect(auditText).not.toContain(String(deletedThread.id));
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
      }),
    ),
  );
  it.live("reports a preview-protected dependency candidate once", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.disable();
        fixture.setDependencyPolicy(8);
        fixture.setPreviewPaths([fixture.worktree]);
        yield* fixture.fs.writeFileString(
          `${fixture.worktree}/package.json`,
          '{"name":"fixture","version":"1.0.0"}',
        );
        yield* fixture.fs.writeFileString(
          `${fixture.worktree}/package-lock.json`,
          '{"name":"fixture","version":"1.0.0","lockfileVersion":3,"packages":{"":{"name":"fixture","version":"1.0.0"}}}',
        );
        yield* fixture.command(fixture.worktree, [
          "add",
          ".gitignore",
          "package.json",
          "package-lock.json",
        ]);
        yield* fixture.command(fixture.worktree, ["commit", "-m", "add dependency markers"]);
        yield* fixture.fs.makeDirectory(`${fixture.worktree}/node_modules`, { recursive: true });
        yield* fixture.fs.writeFileString(
          `${fixture.worktree}/node_modules/.package-lock.json`,
          '{"name":"fixture","lockfileVersion":3,"packages":{}}',
        );

        const report = yield* fixture.service.runNow;
        const dependencyEntries = report.entries.filter(
          (entry) => entry.kind === "worktree" && entry.worktreeResource === "dependencies",
        );
        expect(dependencyEntries).toHaveLength(1);
        expect(dependencyEntries[0]).toMatchObject({
          outcome: "kept",
          reason:
            "Dependencies: A preview is using this worktree, or preview ownership could not be checked",
          path: `${fixture.worktree}/node_modules`,
        });
        expect(yield* fixture.fs.exists(`${fixture.worktree}/node_modules`)).toBe(true);
      }),
    ),
  );
  it.live.each(["environment", "project"] as const)(
    "runs the existing cleanup worker after a %s suspension policy change",
    (scope) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          fixture.disable();
          const reports = yield* Queue.unbounded<StorageCleanupReport>();
          yield* fixture.service.reports.pipe(
            Stream.filter((report): report is StorageCleanupReport => report !== null),
            Stream.runForEach((report) => Queue.offer(reports, report)),
            Effect.forkScoped,
          );
          yield* fixture.activate();
          expect((yield* Queue.take(reports)).trigger).toBe("automatic");
          const policy = {
            mode: "custom" as const,
            afterDays: 3,
            scopes: { subagents: true, untouchedChildren: false, otherThreads: false },
          };
          const settings = fixture.settings;
          yield* fixture.publishSettings({
            ...settings,
            ...(scope === "environment"
              ? { worktreeSuspension: policy }
              : {
                  projectSettingsOverrides: {
                    ...settings.projectSettingsOverrides,
                    [ProjectId.make("project-1")]: { worktreeSuspension: policy },
                  },
                }),
          });
          expect((yield* Queue.take(reports)).trigger).toBe("automatic");
          expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
        }),
      ),
  );
  it.live("skips disabled automatic Git inventories while retaining manual discovery", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.disable();
        const orphan = `${fixture.config.worktreesDir}/manual-only-orphan`;
        yield* fixture.command(fixture.repo, ["worktree", "add", "--detach", orphan, "HEAD"]);
        const automatic = yield* fixture.service.reports.pipe(
          Stream.filter((report) => report?.trigger === "automatic"),
          Stream.take(1),
          Stream.runCollect,
          Effect.forkScoped,
        );
        yield* fixture.activate();
        const [automaticReport] = yield* Fiber.join(automatic);
        expect(automaticReport?.trigger).toBe("automatic");
        expect(fixture.worktreeInventoryCalls()).toBe(0);
        expect(automaticReport?.entries.some((entry) => entry.path === orphan)).toBe(false);

        const manual = yield* fixture.service.runNow;
        expect(fixture.worktreeInventoryCalls()).toBe(1);
        expect(manual.entries).toContainEqual(
          expect.objectContaining({
            path: orphan,
            reason: "No owning thread; retained for review",
          }),
        );
        expect(yield* fixture.fs.exists(orphan)).toBe(true);
      }),
    ),
  );
  it.live("inventories automatic runs when dependency cleanup is enabled", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.disable();
        fixture.setDependencyPolicy(8);
        const orphan = `${fixture.config.worktreesDir}/automatic-orphan`;
        yield* fixture.command(fixture.repo, ["worktree", "add", "--detach", orphan, "HEAD"]);
        const automatic = yield* fixture.service.reports.pipe(
          Stream.filter((report) => report?.trigger === "automatic"),
          Stream.take(1),
          Stream.runCollect,
          Effect.forkScoped,
        );
        yield* fixture.activate();
        const [report] = yield* Fiber.join(automatic);
        expect(fixture.worktreeInventoryCalls()).toBe(1);
        expect(report?.entries).toContainEqual(
          expect.objectContaining({
            path: orphan,
            reason: "No owning thread; retained for review",
          }),
        );
        expect(yield* fixture.fs.exists(orphan)).toBe(true);
      }),
    ),
  );
  it.live("reports and retains a registered worktree without a thread owner", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        const orphan = `${fixture.config.worktreesDir}/orphan`;
        yield* fixture.command(fixture.repo, ["worktree", "add", "--detach", orphan, "HEAD"]);
        const report = yield* fixture.service.runNow;
        expect(report.entries).toContainEqual(
          expect.objectContaining({
            kind: "worktree",
            outcome: "kept",
            path: orphan,
            reason: "No owning thread; retained for review",
            threadId: null,
          }),
        );
        expect(yield* fixture.fs.exists(orphan)).toBe(true);
      }),
    ),
  );
  it.live("matches registered worktrees under a symlinked managed root", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.disable();
        const realRoot = `${fixture.config.baseDir}/real-worktrees`;
        const linkedRoot = `${fixture.config.baseDir}/linked-worktrees`;
        const orphan = `${realRoot}/orphan`;
        const ownedViaAlias = `${linkedRoot}/owned`;
        const canonicalOwnedPath = `${realRoot}/owned`;
        yield* fixture.fs.makeDirectory(realRoot, { recursive: true });
        yield* fixture.fs.symlink(realRoot, linkedRoot);
        fixture.setManagedWorktreeDirectories(linkedRoot, []);
        yield* fixture.command(fixture.repo, ["worktree", "add", "--detach", orphan, "HEAD"]);
        yield* fixture.command(fixture.repo, [
          "worktree",
          "add",
          "--detach",
          ownedViaAlias,
          "HEAD",
        ]);
        fixture.setThreads([
          shell({ branch: "feature", worktreePath: fixture.worktree }),
          shell({ id: ThreadId.make("symlink-owner"), worktreePath: ownedViaAlias }),
        ]);

        const report = yield* fixture.service.runNow;
        expect(report.entries).toContainEqual(
          expect.objectContaining({
            kind: "worktree",
            outcome: "kept",
            path: orphan,
            reason: "No owning thread; retained for review",
          }),
        );
        expect(
          report.entries.some(
            (entry) =>
              entry.path === canonicalOwnedPath &&
              entry.reason === "No owning thread; retained for review",
          ),
        ).toBe(false);
        expect(yield* fixture.fs.exists(orphan)).toBe(true);
        expect(yield* fixture.fs.exists(canonicalOwnedPath)).toBe(true);
      }),
    ),
  );
  it.live("uses fresh thread ownership after dependency inspection before orphan inventory", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.disable();
        fixture.setDependencyPolicy(8);
        const newlyOwned = `${fixture.config.worktreesDir}/newly-owned`;
        yield* fixture.command(fixture.repo, ["worktree", "add", "--detach", newlyOwned, "HEAD"]);
        fixture.addThreadOnDependencyInspection(
          shell({
            id: ThreadId.make("new-owner"),
            branch: "main",
            worktreePath: newlyOwned,
          }),
        );
        yield* fixture.fs.writeFileString(
          `${fixture.worktree}/package.json`,
          '{"name":"fixture","version":"1.0.0"}',
        );
        yield* fixture.fs.writeFileString(
          `${fixture.worktree}/package-lock.json`,
          '{"name":"fixture","version":"1.0.0","lockfileVersion":3,"packages":{"":{"name":"fixture","version":"1.0.0"}}}',
        );
        yield* fixture.command(fixture.worktree, [
          "add",
          ".gitignore",
          "package.json",
          "package-lock.json",
        ]);
        yield* fixture.command(fixture.worktree, ["commit", "-m", "add dependency markers"]);
        yield* fixture.fs.makeDirectory(`${fixture.worktree}/node_modules`, { recursive: true });
        yield* fixture.fs.writeFileString(
          `${fixture.worktree}/node_modules/.package-lock.json`,
          '{"name":"fixture","lockfileVersion":3,"packages":{}}',
        );

        yield* fixture.seedAgedDependencyUse;
        const report = yield* fixture.service.runNow;
        expect(
          report.entries.filter(
            (entry) =>
              entry.path === newlyOwned && entry.reason === "No owning thread; retained for review",
          ),
        ).toEqual([]);
        expect(yield* fixture.fs.exists(newlyOwned)).toBe(true);
      }),
    ),
  );
  it.live("does not label a worktree unowned when ownership appears during Git inventory", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.disable();
        const ownedDuringInventory = `${fixture.config.worktreesDir}/owned-during-inventory`;
        yield* fixture.command(fixture.repo, [
          "worktree",
          "add",
          "--detach",
          ownedDuringInventory,
          "HEAD",
        ]);
        fixture.addThreadOnWorktreeInventory(
          shell({
            id: ThreadId.make("inventory-owner"),
            branch: "main",
            worktreePath: ownedDuringInventory,
          }),
        );

        const report = yield* fixture.service.runNow;
        expect(
          report.entries.some(
            (entry) =>
              entry.path === ownedDuringInventory &&
              entry.reason === "No owning thread; retained for review",
          ),
        ).toBe(false);
        const auditText = yield* fixture.fs.readFileString(
          `${fixture.config.logsDir}/storage-cleanup.audit.ndjson`,
        );
        const auditRecords = auditText
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { event?: string; path?: string });
        expect(
          auditRecords.some(
            (record) => record.event === "unowned-worktree" && record.path === ownedDuringInventory,
          ),
        ).toBe(false);
        expect(yield* fixture.fs.exists(ownedDuringInventory)).toBe(true);
      }),
    ),
  );
  it.live(
    "finds retained worktrees across configured roots once when projects share a repository",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          fixture.disable();
          const current = `${fixture.config.baseDir}/configured-worktrees`;
          const previous = `${fixture.config.baseDir}/previous-worktrees`;
          const first = `${current}/orphan-one`;
          const second = `${previous}/orphan-two`;
          yield* fixture.fs.makeDirectory(current, { recursive: true });
          yield* fixture.fs.makeDirectory(previous, { recursive: true });
          yield* fixture.fs.makeDirectory(`${fixture.repo}/nested-project`, { recursive: true });
          fixture.setManagedWorktreeDirectories(current, [previous]);
          fixture.setProjectRoots([
            { id: ProjectId.make("project-1"), workspaceRoot: fixture.repo },
            { id: ProjectId.make("project-2"), workspaceRoot: `${fixture.repo}/nested-project` },
          ]);
          yield* fixture.command(fixture.repo, ["worktree", "add", "--detach", first, "HEAD"]);
          yield* fixture.command(fixture.repo, ["worktree", "add", "--detach", second, "HEAD"]);

          const report = yield* fixture.service.runNow;
          const orphanEntries = report.entries.filter(
            (entry) => entry.reason === "No owning thread; retained for review",
          );
          expect(orphanEntries.map((entry) => entry.path).sort()).toEqual([first, second].sort());
          expect(fixture.worktreeInventoryCalls()).toBe(1);
          expect(yield* fixture.fs.exists(first)).toBe(true);
          expect(yield* fixture.fs.exists(second)).toBe(true);
        }),
      ),
  );
  it.live("keeps concurrent dependency audit writes valid across rotation", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.disable();
        fixture.setDependencyPolicy(8);
        const worktrees = Array.from(
          { length: 4 },
          (_, index) => `${fixture.config.worktreesDir}/dependency-${index}`,
        );
        yield* Effect.forEach(worktrees, (worktree, index) =>
          fixture.command(fixture.repo, ["worktree", "add", "-b", `dependency-${index}`, worktree]),
        );
        fixture.setThreads(
          worktrees.map((worktree, index) =>
            shell({
              id: ThreadId.make(`dependency-thread-${index}`),
              branch: `dependency-${index}`,
              worktreePath: worktree,
            }),
          ),
        );
        yield* Effect.forEach(worktrees, (worktree) =>
          fixture.fs.makeDirectory(`${worktree}/node_modules`, { recursive: true }),
        );
        const auditPath = `${fixture.config.logsDir}/storage-cleanup.audit.ndjson`;
        yield* fixture.fs.writeFileString(
          auditPath,
          `${JSON.stringify({ event: "padding", value: "x".repeat(512 * 1024 - 600) })}\n`,
        );

        yield* fixture.service.runNow;
        const files = [auditPath, `${auditPath}.1`];
        const records = yield* Effect.forEach(files, (file) =>
          fixture.fs.readFileString(file).pipe(
            Effect.map((contents) =>
              contents
                .trim()
                .split("\n")
                .filter(Boolean)
                .map((line) => JSON.parse(line) as { event?: string }),
            ),
            Effect.orElseSucceed(() => [] as Array<{ event?: string }>),
          ),
        );
        expect(records.flat().filter((record) => record.event === "candidate")).toHaveLength(4);
      }),
    ),
  );
  it.live("continues cleanup when the durable audit destination cannot be created", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const fixture = yield* cleanupFixture().pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            writeFileString: (target, contents, options) =>
              target.endsWith("storage-cleanup.audit.ndjson")
                ? fs.writeFileString(`${target}/child`, contents, options)
                : fs.writeFileString(target, contents, options),
          }),
        );
        const report = yield* fixture.service.runNow;
        expect(report.entries).toContainEqual(
          expect.objectContaining({ kind: "worktree", outcome: "removed" }),
        );
        expect(
          yield* fixture.fs.exists(`${fixture.config.logsDir}/storage-cleanup.audit.ndjson`),
        ).toBe(false);
      }),
    ),
  );
  it.live("reports and audits a dependency inventory failure while continuing file cleanup", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.disable();
        fixture.setDependencyPolicy(8);
        fixture.enableFiles();
        fixture.failNextDependencyRead();

        const report = yield* fixture.service.runNow;
        expect(report.entries).toContainEqual(
          expect.objectContaining({
            kind: "worktree",
            worktreeResource: "dependencies",
            outcome: "failed",
            reason: expect.stringContaining("Fixture dependency query failure"),
            path: null,
            threadId: null,
            threadTitle: null,
          }),
        );
        expect(report.counts.failed).toBe(1);
        expect(report.entries.some((entry) => entry.kind === "browser-artifacts")).toBe(true);
        expect(report.entries.some((entry) => entry.kind === "logs")).toBe(true);

        const auditText = yield* fixture.fs.readFileString(
          `${fixture.config.logsDir}/storage-cleanup.audit.ndjson`,
        );
        expect(auditText).toContain('"event":"dependency-cleanup-failed"');
        expect(auditText).toContain('"worktreeResource":"dependencies"');
        expect(auditText).toContain('"Fixture dependency query failure"');
      }),
    ),
  );
  it.live("reports and audits a Git inventory failure without labeling paths unowned", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.failNextGitInventory();
        const report = yield* fixture.service.runNow;
        const failed = report.entries.find(
          (entry) => entry.kind === "worktree" && entry.outcome === "failed",
        );
        expect(failed).toMatchObject({
          outcome: "failed",
          reason: expect.stringContaining("Fixture Git inventory failure"),
          path: fixture.repo,
        });
        expect(report.counts.failed).toBeGreaterThanOrEqual(1);
        expect(report.entries).not.toContainEqual(
          expect.objectContaining({ reason: "No owning thread; retained for review" }),
        );
        const auditText = yield* fixture.fs.readFileString(
          `${fixture.config.logsDir}/storage-cleanup.audit.ndjson`,
        );
        expect(auditText).toContain('"event":"worktree-inventory-failed"');
        expect(auditText).toContain('"reason":"git worktree list: Fixture Git inventory failure"');
      }),
    ),
  );
  it.live(
    "reports repository identity and canonical path failures but ignores non-Git projects",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          fixture.disable();
          for (const [mode, expectedReason] of [
            ["command-error", "Fixture Git identity execution failure"],
            ["malformed", "successful Git identity output was empty or malformed"],
            ["missing-git-dir", "FileSystem.realPath"],
          ] as const) {
            fixture.setInventoryIdentityMode(mode);
            const report = yield* fixture.service.runNow;
            expect(report.entries).toContainEqual(
              expect.objectContaining({
                kind: "worktree",
                outcome: "failed",
                path: fixture.repo,
                reason: expect.stringContaining(expectedReason),
              }),
            );
            const auditText = yield* fixture.fs.readFileString(
              `${fixture.config.logsDir}/storage-cleanup.audit.ndjson`,
            );
            expect(auditText).toContain('"event":"worktree-inventory-failed"');
            expect(auditText).toContain(expectedReason);
          }

          fixture.setInventoryIdentityMode("not-git");
          const auditBefore = yield* fixture.fs.readFileString(
            `${fixture.config.logsDir}/storage-cleanup.audit.ndjson`,
          );
          const report = yield* fixture.service.runNow;
          expect(report.entries).not.toContainEqual(
            expect.objectContaining({
              kind: "worktree",
              outcome: "failed",
              path: fixture.repo,
            }),
          );
          const auditText = yield* fixture.fs.readFileString(
            `${fixture.config.logsDir}/storage-cleanup.audit.ndjson`,
          );
          expect(auditText.match(/"event":"worktree-inventory-failed"/g)?.length).toBe(
            auditBefore.match(/"event":"worktree-inventory-failed"/g)?.length,
          );
        }),
      ),
  );
  it.live("audits managed worktree root canonicalization failures", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.disable();
        fixture.failManagedRootCanonicalization();
        const report = yield* fixture.service.runNow;
        expect(report.entries).toContainEqual(
          expect.objectContaining({
            kind: "worktree",
            outcome: "failed",
            path: fixture.config.worktreesDir,
            reason: expect.stringContaining("FileSystem.realPath"),
          }),
        );
        expect(report.counts.failed).toBe(1);
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
        const auditText = yield* fixture.fs.readFileString(
          `${fixture.config.logsDir}/storage-cleanup.audit.ndjson`,
        );
        expect(auditText).toContain('"event":"worktree-inventory-failed"');
        expect(auditText).toContain("FileSystem.realPath (");
      }),
    ),
  );
  it.live(
    "reports and audits outer worktree inventory failures while continuing file cleanup",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          fixture.failProjectInventory();
          fixture.enableFiles();
          const report = yield* fixture.service.runNow;
          expect(report.entries).toContainEqual(
            expect.objectContaining({
              kind: "worktree",
              outcome: "failed",
              reason: "Project store operation 'listShells' failed.",
            }),
          );
          expect(report.counts.failed).toBeGreaterThanOrEqual(1);
          expect(report.entries.some((entry) => entry.kind === "browser-artifacts")).toBe(true);
          expect(report.entries.some((entry) => entry.kind === "logs")).toBe(true);
          const auditText = yield* fixture.fs.readFileString(
            `${fixture.config.logsDir}/storage-cleanup.audit.ndjson`,
          );
          expect(auditText).toContain('"event":"worktree-ownership-audit-failed"');
          expect(auditText).toContain("Project store operation 'listShells' failed.");
        }),
      ),
  );
  it.live("aggregates expired artifacts and rotated logs while retaining current logs", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, config, enableFiles, disable } = yield* cleanupFixture();
        disable();
        enableFiles();
        yield* fs.makeDirectory(config.browserArtifactsDir, { recursive: true });
        yield* fs.makeDirectory(config.logsDir, { recursive: true });
        const screenshot = `${config.browserArtifactsDir}/one.png`;
        const video = `${config.browserArtifactsDir}/two.webm`;
        const currentLog = `${config.logsDir}/server.log`;
        const rotatedLog = `${currentLog}.1`;
        yield* fs.writeFileString(screenshot, "capture");
        yield* fs.writeFileString(video, "start");
        yield* fs.truncate(video, 1024 * 1024);
        yield* fs.writeFileString(currentLog, "current");
        yield* fs.writeFileString(rotatedLog, "log");
        yield* fs.link(currentLog, `${currentLog}.2`);
        for (const file of [screenshot, video, currentLog, rotatedLog]) {
          yield* fs.utimes(file, 1, 1);
        }
        const artifactBytes =
          (yield* allocatedBytes(fs, screenshot)) + (yield* allocatedBytes(fs, video));
        const logBytes = yield* allocatedBytes(fs, rotatedLog);
        const report = yield* service.runNow;
        expect(
          report.entries.filter(
            (entry) => entry.kind === "browser-artifacts" || entry.kind === "logs",
          ),
        ).toMatchObject([
          {
            kind: "browser-artifacts",
            outcome: "removed",
            reason: "Removed 2 browser artifacts",
            bytes: artifactBytes,
            files: 2,
          },
          {
            kind: "logs",
            outcome: "removed",
            reason: "Removed 2 rotated logs",
            bytes: logBytes,
            files: 2,
          },
        ]);
        expect(report.bytesFreed).toBe(artifactBytes + logBytes);
        expect(yield* fs.readDirectory(config.browserArtifactsDir)).toEqual([]);
        expect(yield* fs.readFileString(currentLog)).toBe("current");
        expect(yield* fs.exists(rotatedLog)).toBe(false);
        expect(yield* fs.exists(`${currentLog}.2`)).toBe(false);
      }),
    ),
  );
  it.live.each([
    { linked: "home", outcome: "removed", reason: "Removed 1 rotated log" },
    { linked: "logs folder", outcome: "kept", reason: "No expired files" },
  ] as const)(
    "rotated logs behind a symlinked $linked are $outcome",
    ({ linked, outcome, reason }) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const disk = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
          yield* fs.makeDirectory(`${disk}/real/logs`, { recursive: true });
          if (linked === "home") {
            yield* fs.symlink(`${disk}/real`, `${disk}/home`);
          } else {
            yield* fs.makeDirectory(`${disk}/home`);
            yield* fs.symlink(`${disk}/real/logs`, `${disk}/home/logs`);
          }
          yield* fs.writeFileString(`${disk}/real/logs/server.log.1`, "log");
          yield* fs.utimes(`${disk}/real/logs/server.log.1`, 1, 1);
          const { service, enableFiles, disable } = yield* cleanupFixture(
            undefined,
            undefined,
            `${disk}/home/logs`,
          );
          disable();
          enableFiles();
          const report = yield* service.runNow;
          expect(report.entries.filter((entry) => entry.kind === "logs")).toMatchObject([
            { outcome, reason },
          ]);
          expect(yield* fs.exists(`${disk}/real/logs/server.log.1`)).toBe(outcome === "kept");
        }),
      ),
  );
  it.live("reports git failures without aborting the remaining categories", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        const { service, worktree, command, enableFiles } = fixture;
        enableFiles();
        yield* command(worktree, ["worktree", "lock", worktree]);
        const report = yield* service.runNow;
        expect(checkoutEntries(report)[0]).toMatchObject({ outcome: "failed" });
        expect(checkoutEntries(report)[0]?.reason).toContain("git worktree remove: fatal:");
        expect(report.entries.map((entry) => entry.kind)).toEqual([
          "worktree",
          "worktree",
          "browser-artifacts",
          "logs",
        ]);
        const auditText = yield* fixture.fs.readFileString(
          `${fixture.config.logsDir}/storage-cleanup.audit.ndjson`,
        );
        expect(auditText).toContain('"event":"worktree-decision"');
        expect(auditText).toContain("cannot remove a locked working tree");
      }),
    ),
  );
  it.live("audits top-level worktree cleanup failures and continues file cleanup", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.failNextWorktreeRead();
        fixture.enableFiles();
        const report = yield* fixture.service.runNow;
        expect(report.entries).toContainEqual(
          expect.objectContaining({
            kind: "worktree",
            outcome: "failed",
            reason: expect.stringContaining("Fixture worktree query failure"),
          }),
        );
        expect(report.counts.failed).toBe(1);
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
        expect(report.entries.some((entry) => entry.kind === "browser-artifacts")).toBe(true);
        expect(report.entries.some((entry) => entry.kind === "logs")).toBe(true);
        const auditText = yield* fixture.fs.readFileString(
          `${fixture.config.logsDir}/storage-cleanup.audit.ndjson`,
        );
        expect(auditText).toContain('"event":"worktree-cleanup-failed"');
        expect(auditText).toContain('"Fixture worktree query failure"');
      }),
    ),
  );
  it.live("reports and audits file cleanup failures while continuing other categories", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.disable();
        fixture.enableFiles();
        yield* fixture.fs.makeDirectory(fixture.config.browserArtifactsDir, { recursive: true });
        yield* fixture.fs.remove(fixture.config.browserArtifactsDir, { recursive: true });
        yield* fixture.fs.writeFileString(fixture.config.browserArtifactsDir, "not a directory");

        const report = yield* fixture.service.runNow;
        const failed = report.entries.find(
          (entry) => entry.kind === "browser-artifacts" && entry.outcome === "failed",
        );
        expect(failed?.reason).toEqual(expect.any(String));
        expect(report.counts.failed).toBe(1);
        expect(report.entries.some((entry) => entry.kind === "logs")).toBe(true);
        const auditText = yield* fixture.fs.readFileString(
          `${fixture.config.logsDir}/storage-cleanup.audit.ndjson`,
        );
        expect(auditText).toContain('"event":"file-cleanup-failed"');
        expect(auditText).toContain('"kind":"browser-artifacts"');
        expect(auditText).toContain(JSON.stringify(failed?.reason));
      }),
    ),
  );
  it.live.each([130, 1_450])(
    "keeps a tracked-changes worktree when %i long paths exceed the status capture limit",
    (fileCount) =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, worktree, command, setPolicy } = yield* cleanupFixture();
          setPolicy("tracked-changes");
          // A tracked sibling makes normal status list each untracked path individually.
          const deepDir = [
            "deep",
            "a".repeat(180),
            "b".repeat(180),
            "c".repeat(180),
            "d".repeat(180),
          ].join("/");
          yield* fs.makeDirectory(`${worktree}/${deepDir}`, { recursive: true });
          yield* fs.writeFileString(`${worktree}/${deepDir}/keep.txt`, "tracked\n");
          yield* command(worktree, ["add", `${deepDir}/keep.txt`]);
          yield* command(worktree, ["commit", "-m", "add deep tracked dir"]);
          const files = Array.from(
            { length: fileCount },
            (_, index) => `${worktree}/${deepDir}/untracked-${String(index).padStart(4, "0")}.tmp`,
          );
          yield* Effect.forEach(files, (file) => fs.writeFileString(file, "local work\n"), {
            concurrency: 32,
          });
          expect(checkoutEntries(yield* service.runNow)[0]).toMatchObject({
            outcome: "kept",
            reason: "Local files exceed the inspection limit",
          });
          expect(yield* fs.exists(worktree)).toBe(true);
          expect(yield* fs.readFileString(files.at(-1)!)).toBe("local work\n");
          expect(yield* fs.readDirectory(`${worktree}/${deepDir}`)).toHaveLength(files.length + 1);
          yield* Effect.forEach(files, (file) => fs.remove(file), { concurrency: 32 });
          const report = yield* service.runNow;
          expect(checkoutEntries(report)[0]).toMatchObject({ outcome: "removed" });
          expect(yield* fs.exists(worktree)).toBe(false);
        }),
      ),
  );
  it.live.each(["Finder metadata", "node_modules"] as const)(
    "streams past 64 KiB of ignored %s and preserves a later file in a quoted path",
    (kind) =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, repo, worktree, command, setPolicy } = yield* cleanupFixture();
          const platform = yield* HostProcess.Platform;
          setPolicy("any-local-files");
          yield* fs.writeFileString(`${repo}/.git/info/exclude`, ".DS_Store\n");
          const base = ["pkgs", "a".repeat(180), "b".repeat(180), "c".repeat(180)].join("/");
          const packageNames = [
            ...Array.from({ length: 130 }, (_, index) => `pkg-${String(index).padStart(3, "0")}`),
            ...(platform === "win32" ? [] : ['pkg-z"quoted"']),
          ];
          yield* Effect.forEach(
            packageNames,
            (name) =>
              Effect.gen(function* () {
                const pkgDir = `${worktree}/${base}/${name}`;
                yield* fs.makeDirectory(pkgDir, { recursive: true });
                yield* fs.writeFileString(`${pkgDir}/keep.txt`, "tracked\n");
                if (kind === "node_modules") {
                  yield* fs.makeDirectory(`${pkgDir}/node_modules`);
                  yield* fs.writeFileString(`${pkgDir}/node_modules/index.js`, "export {};\n");
                } else {
                  yield* fs.writeFileString(`${pkgDir}/.DS_Store`, "Finder metadata");
                }
              }),
            { concurrency: 16 },
          );
          yield* command(worktree, ["add", "pkgs"]);
          yield* command(worktree, ["commit", "-m", "add workspace packages"]);

          const ignoredRelPath =
            platform === "win32" ? `${base}/pkg-129/.env` : `${base}/pkg-z"quoted"/.env`;
          yield* fs.writeFileString(`${worktree}/${ignoredRelPath}`, "SECRET=1\n");
          const kept = yield* service.runNow;
          expect(checkoutEntries(kept)[0]).toMatchObject({
            outcome: "kept",
            reason: `Has ignored files (${ignoredRelPath})`,
          });

          expect(yield* fs.readFileString(`${worktree}/${ignoredRelPath}`)).toBe("SECRET=1\n");
          // Recognized installs may be discarded, but installs under .codex are protected.
          const privateRoots = packageNames.map((name) => `${worktree}/${base}/${name}/.codex`);
          yield* Effect.forEach(
            privateRoots,
            (root) =>
              fs
                .makeDirectory(`${root}/node_modules`, { recursive: true })
                .pipe(
                  Effect.andThen(
                    fs.writeFileString(`${root}/node_modules/index.js`, "export {};\n"),
                  ),
                ),
            { concurrency: 16 },
          );
          yield* fs.remove(`${worktree}/${ignoredRelPath}`);
          const keptInstall = checkoutEntries(yield* service.runNow)[0];
          expect(keptInstall).toMatchObject({
            outcome: "kept",
            reason: expect.stringContaining("/node_modules"),
          });
          expect(yield* fs.readFileString(`${privateRoots.at(-1)}/node_modules/index.js`)).toBe(
            "export {};\n",
          );
          yield* Effect.forEach(privateRoots, (root) => fs.remove(root, { recursive: true }), {
            concurrency: 16,
          });
          const removed = yield* service.runNow;
          expect(checkoutEntries(removed)[0]).toMatchObject({ outcome: "removed" });
          expect(yield* fs.exists(worktree)).toBe(false);
        }),
      ),
  );
  it.live(
    "removes a clean worktree past the byte-count entry limit while still catching nested repositories",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          let hugeCacheDir: string | undefined;
          const { service, worktree, command, setPolicy } = yield* cleanupFixture().pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              readDirectory: (directory, options) =>
                directory === hugeCacheDir
                  ? Effect.succeed(Array.from({ length: 2_000_001 }, () => "entry"))
                  : fs.readDirectory(directory, options),
            }),
          );
          setPolicy("tracked-changes");
          const realWorktree = yield* fs.realPath(worktree);
          hugeCacheDir = `${realWorktree}/dist/cache`;
          yield* fs.makeDirectory(`${hugeCacheDir}/nested`, { recursive: true });
          yield* command(`${hugeCacheDir}/nested`, ["init", "-b", "main"]);

          const kept = yield* service.runNow;
          expect(kept.entries[0]).toMatchObject({
            outcome: "kept",
            reason: "Contains a nested Git repository",
          });
          expect(yield* fs.exists(worktree)).toBe(true);

          yield* fs.remove(`${hugeCacheDir}/nested/.git`, { recursive: true });
          const removed = yield* service.runNow;
          expect(removed.entries[0]).toMatchObject({ outcome: "removed", bytes: null });
          expect(yield* fs.exists(worktree)).toBe(false);
        }),
      ),
  );
  it.live(
    "reports submodule inspection truncation cleanly instead of throwing on output overflow",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const git = yield* GitVcsDriver.GitVcsDriver;
          const { service, worktree } = yield* submoduleCleanupFixture().pipe(
            Effect.provideService(GitVcsDriver.GitVcsDriver, {
              ...git,
              execute: (input) =>
                input.operation === "StorageCleanup.submodules" && input.args[0] === "submodule"
                  ? git.execute({
                      ...input,
                      args: [
                        "submodule",
                        "foreach",
                        "--recursive",
                        "--quiet",
                        `printf "%s%070000d\\0" "$toplevel/$sm_path" 0`,
                      ],
                    })
                  : git.execute(input),
            }),
          );
          const report = yield* service.runNow;
          expect(report.entries.find((entry) => entry.path === worktree)).toMatchObject({
            outcome: "kept",
            reason: "Submodule inspection exceeded the limit",
          });
        }),
      ),
  );
});

it.live("a due checkout with local changes cannot bypass its disabled output policy", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const fixture = yield* cleanupFixture().pipe(withBigFiles);
      const { service, fs, worktree } = fixture;
      fixture.setDependencyPolicy(null);
      yield* fs.writeFileString(`${worktree}/tracked.txt`, "local edit\n");
      yield* fs.makeDirectory(`${worktree}/node_modules`);
      yield* fs.writeFileString(`${worktree}/node_modules/big.bin`, "package\n");
      yield* fs.makeDirectory(`${worktree}/target`);
      yield* fs.writeFileString(
        `${worktree}/target/CACHEDIR.TAG`,
        "Signature: 8a477f597d28d172789f06886806bc55\n",
      );
      yield* fs.writeFileString(`${worktree}/target/big.bin`, "build\n");

      const report = yield* service.runNow;

      expect(checkoutEntries(report)[0]).toMatchObject({ outcome: "kept", bytes: null });
      expect(report.bytesFreed).toBe(0);
      expect(yield* fs.readFileString(`${worktree}/tracked.txt`)).toBe("local edit\n");
      expect(yield* fs.readFileString(`${worktree}/node_modules/big.bin`)).toBe("package\n");
      expect(yield* fs.readFileString(`${worktree}/target/big.bin`)).toBe("build\n");
    }),
  ),
);

describe("settled worktree rechecks", () => {
  it.effect.each(["autoResumeLimitedThreads"] as const)(
    "keeps a usage-limited checkout when %s is enabled during measurement",
    (preference) =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fixture = yield* pausedMeasurementFixture();
          fixture.setSettings({ autoResumeLimitedThreads: false, snoozeLimitedThreads: false });
          fixture.setThreads([
            shell({
              branch: "feature",
              worktreePath: fixture.worktree,
              status: "failed",
              latestRunId: RunId.make("limited-run"),
              lastErrorClass: "usage_limit",
              usageLimitResetAt: DateTime.formatIso(at(DAY_MS)),
            }),
          ]);
          const run = yield* fixture.service.runNow.pipe(Effect.forkChild);
          yield* Deferred.await(fixture.measuring);
          fixture.setSettings({ [preference]: true });
          yield* Deferred.succeed(fixture.resume, undefined);
          const report = yield* Fiber.join(run);
          expect(checkoutEntries(report)[0]).toMatchObject({
            outcome: "kept",
            reason: "Settings changed since check",
          });
          expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
        }),
      ),
  );
  it.effect.each([
    { access: undefined, expected: "request-not-permitted" },
    { access: "full-access", expected: "permitted" },
  ] as const)(
    "uses every shared task-folder owner's layout command grant ($expected)",
    ({ access, expected }) =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fixture = yield* cleanupFixture();
          const local = shell({
            branch: "feature",
            worktreePath: fixture.worktree,
            archivedAt: at(-1),
          });
          const linkedId = ThreadId.make("linked-owner");
          const linked = shell({
            ...local,
            id: linkedId,
            lineage: { ...local.lineage, rootThreadId: linkedId },
            linkOrigin: {
              sessionId: "linked-session",
              label: "Linked environment",
              ...(access === undefined ? {} : { access }),
            },
          });
          fixture.setThreads([local, linked]);
          const grants: TaskFolders.ProjectCommandsNow[] = [];
          fixture.setTaskFolders({
            find: () =>
              Effect.succeed({
                root: fixture.worktree,
                projectId: local.projectId,
                projectRoot: fixture.repo,
                anchor: fixture.repo,
                projectPath: fixture.worktree,
                projectIsWorktree: true,
                repositories: [],
              }),
            remove: ({ projectCommands }) =>
              Effect.sync(() => {
                grants.push(projectCommands);
                return { removed: [], kept: [] };
              }),
          });
          yield* fixture.service.runNow;
          expect(grants).toEqual([expected]);
        }),
      ),
  );

  it.effect.each([{ settledAt: null }])(
    "keeps a checkout changed during measurement (%j)",
    (change) =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fixture = yield* pausedMeasurementFixture();
          const thread = shell({
            branch: "feature",
            worktreePath: fixture.worktree,
            settledAt: at(0),
          });
          fixture.setSettings({
            storageCleanup: {
              ...DEFAULT_SERVER_SETTINGS.storageCleanup,
              worktreeSettledAfterDays: 0,
            },
          });
          fixture.setThreads([thread]);
          const run = yield* fixture.service.runNow.pipe(Effect.forkChild);
          yield* Deferred.await(fixture.measuring);
          fixture.setThreads([{ ...thread, ...change }]);
          yield* Deferred.succeed(fixture.resume, undefined);
          const report = yield* Fiber.join(run);
          expect(checkoutEntries(report)[0]?.reason).toBe(
            "Thread activity or shared worktree changed since check",
          );
          expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
        }),
      ),
  );
});

const seedLegacyReviewOutput = Effect.fn("test.seedLegacyReviewOutput")(function* (
  fixture: Effect.Success<ReturnType<typeof cleanupFixture>>,
  app = "web",
) {
  const source = `${fixture.worktree}/apps/${app}`;
  yield* fixture.fs.makeDirectory(source, { recursive: true });
  yield* fixture.fs.writeFileString(`${source}/package.json`, '{"name":"generic-app"}');
  yield* fixture.fs.writeFileString(`${source}/vite.config.ts`, "export default {};\n");
  yield* fixture.command(fixture.worktree, ["add", `apps/${app}`]);
  yield* fixture.command(fixture.worktree, ["commit", "-m", "generic build sources"]);
  yield* fixture.fs.makeDirectory(`${source}/dist`);
  yield* fixture.fs.writeFileString(`${source}/dist/old.js`, "old generated bytes");
  yield* fixture.fs.writeFileString(`${source}/dist/notes.txt`, "retain this note");
});

describe("legacy build review service", () => {
  it.live(
    "lists ownerless builds and starts the configured delay without backdating old files",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          fixture.setDependencyRetention(3);
          fixture.setThreads([]);
          yield* seedLegacyReviewOutput(fixture);
          const targets = yield* fixture.service.buildReviewTargets({});
          expect(targets).toHaveLength(1);
          expect(targets[0]).toMatchObject({
            root: "apps/web/dist",
            archived: false,
            delayDays: 3,
            protectedReason: null,
          });
          expect(targets[0]!.eligibleAt).toBeGreaterThanOrEqual(fixture.now + 3 * DAY_MS);
          const preview = yield* fixture.service.previewBuildReview({ targetId: targets[0]!.id });
          expect(preview.selectedPaths).toEqual([]);
          const saved = yield* fixture.service.selectBuildReview({
            targetId: targets[0]!.id,
            previewToken: preview.token,
            paths: ["old.js"],
          });
          expect(saved.selectedCount).toBe(1);
          const report = yield* fixture.service.runNow;
          expect(
            report.entries.filter((entry) => entry.worktreeResource === "generated-builds"),
          ).toMatchObject([{ outcome: "kept" }]);
          expect(yield* fixture.fs.exists(`${fixture.worktree}/apps/web/dist/old.js`)).toBe(true);
        }),
      ),
  );

  it.live(
    "reclaims only approved aged ownerless files and retains protection after consumption",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          fixture.setDependencyRetention(3);
          fixture.setThreads([]);
          yield* seedLegacyReviewOutput(fixture);
          yield* Effect.sync(() =>
            observeLegacyBuild(fixture.worktree, "apps/web/dist", fixture.now - 4 * DAY_MS),
          );
          const [target] = yield* fixture.service.buildReviewTargets({});
          const preview = yield* fixture.service.previewBuildReview({ targetId: target!.id });
          yield* fixture.service.selectBuildReview({
            targetId: target!.id,
            previewToken: preview.token,
            paths: ["old.js"],
          });
          const report = yield* fixture.service.runNow;
          expect(
            report.entries.filter((entry) => entry.worktreeResource === "generated-builds"),
          ).toMatchObject([{ outcome: "removed", files: 1 }]);
          expect(
            yield* fixture.fs.readFileString(`${fixture.worktree}/apps/web/dist/notes.txt`),
          ).toBe("retain this note");
          yield* fixture.fs.writeFileString(
            `${fixture.worktree}/apps/web/dist/old.js`,
            "recreated bytes",
          );
          expect(
            (yield* fixture.service.runNow).entries.filter(
              (entry) => entry.worktreeResource === "generated-builds",
            ),
          ).toMatchObject([{ outcome: "kept" }]);
          expect(yield* fixture.fs.exists(`${fixture.worktree}/apps/web/dist/old.js`)).toBe(true);
        }),
      ),
  );

  it.live.each(["off", "ambiguous", "provider", "consumer"] as const)(
    "retains %s ownerless protection during review",
    (mode) =>
      runCleanupTest(
        Effect.gen(function* () {
          let paths: readonly string[] = [];
          const fixture = yield* cleanupFixture().pipe(
            Effect.provideService(
              WorktreeConsumers.ProcessPaths,
              Effect.sync(() => paths),
            ),
          );
          fixture.setDependencyRetention(3);
          fixture.setThreads([]);
          yield* seedLegacyReviewOutput(fixture);
          if (mode === "off") fixture.setDependencyRetention(null);
          if (mode === "ambiguous")
            fixture.setProjectRoots(projectShells([fixture.repo, fixture.repo]));
          if (mode === "provider") fixture.setOpenSessionCwd(fixture.worktree);
          if (mode === "consumer") paths = [`${fixture.worktree}/apps/web/dist/old.js`];
          const [target] = yield* fixture.service.buildReviewTargets({});
          expect(target?.protectedReason).toBeTruthy();
          const preview = yield* fixture.service
            .previewBuildReview({ targetId: target!.id })
            .pipe(Effect.result);
          expect(preview._tag).toBe("Failure");
          expect(yield* fixture.fs.exists(`${fixture.worktree}/apps/web/dist/old.js`)).toBe(true);
        }),
      ),
  );

  it.live("archived owners remove reviewed files immediately and protect the whole checkout", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.setDependencyRetention(90);
        const owner = shell({
          branch: "feature",
          worktreePath: fixture.worktree,
          archivedAt: fixture.at(-1),
        });
        fixture.setThreads([owner]);
        yield* seedLegacyReviewOutput(fixture);
        const [target] = yield* fixture.service.buildReviewTargets({});
        expect(target?.archived).toBe(true);
        const preview = yield* fixture.service.previewBuildReview({ targetId: target!.id });
        yield* fixture.service.selectBuildReview({
          targetId: target!.id,
          previewToken: preview.token,
          paths: ["old.js"],
        });
        fixture.setThreads([
          {
            ...owner,
            updatedAt: fixture.at(1),
            lastVisitedAt: fixture.at(1),
            latestUserMessageAt: fixture.at(1),
            latestRunCompletedAt: fixture.at(2),
            latestRunId: RunId.make("finished-status-request"),
          },
        ]);
        expect(
          (yield* fixture.service.runNow).entries.filter(
            (entry) => entry.worktreeResource === "generated-builds",
          ),
        ).toMatchObject([{ outcome: "removed", files: 1 }]);
        expect(
          yield* fixture.fs.readFileString(`${fixture.worktree}/apps/web/dist/notes.txt`),
        ).toBe("retain this note");
        yield* fixture.fs.remove(`${fixture.worktree}/apps/web/dist`, { recursive: true });
        fixture.setRetention(1);
        fixture.setPolicy("tracked-changes");
        yield* fixture.service.runNow;
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
      }),
    ),
  );

  it.live("changed ownership or policy invalidates the preview without granting authority", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.setDependencyRetention(3);
        fixture.setThreads([]);
        yield* seedLegacyReviewOutput(fixture);
        const [target] = yield* fixture.service.buildReviewTargets({});
        const preview = yield* fixture.service.previewBuildReview({ targetId: target!.id });
        fixture.setThreads([shell({ branch: "feature", worktreePath: fixture.worktree })]);
        const result = yield* fixture.service
          .selectBuildReview({
            targetId: target!.id,
            previewToken: preview.token,
            paths: ["old.js"],
          })
          .pipe(Effect.result);
        expect(result._tag).toBe("Failure");
        expect(yield* fixture.fs.exists(`${fixture.worktree}/apps/web/dist/old.js`)).toBe(true);
      }),
    ),
  );
});

it.live.each(["longer delay", "Off review", "competing mapping"] as const)(
  "observed %s permanently revokes legacy selection before policy early exits",
  (change) =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.setDependencyRetention(3);
        fixture.setThreads([]);
        yield* seedLegacyReviewOutput(fixture);
        yield* Effect.sync(() =>
          observeLegacyBuild(fixture.worktree, "apps/web/dist", fixture.now - 4 * DAY_MS),
        );
        const [target] = yield* fixture.service.buildReviewTargets({});
        const preview = yield* fixture.service.previewBuildReview({ targetId: target!.id });
        yield* fixture.service.selectBuildReview({
          targetId: target!.id,
          previewToken: preview.token,
          paths: ["old.js"],
        });
        if (change === "longer delay") {
          fixture.setDependencyRetention(30);
          yield* fixture.service.runNow;
        } else if (change === "competing mapping") {
          fixture.setProjectRoots(projectShells([fixture.repo, fixture.repo]));
          yield* fixture.service.runNow;
          fixture.setProjectRoots(projectShells([fixture.repo]));
        } else {
          fixture.setDependencyRetention(null);
          const [protectedTarget] = yield* fixture.service.buildReviewTargets({});
          expect(protectedTarget?.protectedReason).toContain("off");
        }
        fixture.setDependencyRetention(3);
        const report = yield* fixture.service.runNow;
        expect(
          report.entries.filter((entry) => entry.worktreeResource === "generated-builds"),
        ).toMatchObject([{ outcome: "kept" }]);
        expect(yield* fixture.fs.readFileString(`${fixture.worktree}/apps/web/dist/old.js`)).toBe(
          "old generated bytes",
        );
        expect(
          yield* fixture.fs.readFileString(`${fixture.worktree}/apps/web/dist/notes.txt`),
        ).toBe("retain this note");
        const refreshed = yield* fixture.service.previewBuildReview({ targetId: target!.id });
        expect(refreshed.selectedPaths).toEqual([]);
      }),
    ),
);

it.live(
  "targeted build preview skips sibling preflight and retains the selected final consumer guard",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        let captures = 0;
        let finalConsumerCapture = -1;
        let selectedOutput = "";
        const fixture = yield* cleanupFixture().pipe(
          Effect.provideService(
            WorktreeConsumers.ProcessPaths,
            Effect.sync(() => {
              captures++;
              return captures === finalConsumerCapture ? [selectedOutput] : [];
            }),
          ),
        );
        fixture.setDependencyRetention(3);
        fixture.setThreads([]);
        yield* seedLegacyReviewOutput(fixture);
        selectedOutput = `${fixture.worktree}/apps/web/dist/old.js`;
        const [target] = yield* fixture.service.buildReviewTargets({});
        captures = 0;
        yield* fixture.service.previewBuildReview({ targetId: target!.id });
        const capturesWithoutSibling = captures;
        expect(capturesWithoutSibling).toBeGreaterThan(1);
        yield* seedLegacyReviewOutput(fixture, "server");
        captures = 0;
        yield* fixture.service.previewBuildReview({ targetId: target!.id });
        expect(captures).toBe(capturesWithoutSibling);
        captures = 0;
        finalConsumerCapture = capturesWithoutSibling;
        const refused = yield* fixture.service
          .previewBuildReview({ targetId: target!.id })
          .pipe(Effect.result);
        expect(refused._tag).toBe("Failure");
        expect(yield* fixture.fs.readFileString(selectedOutput)).toBe("old generated bytes");
        expect(
          yield* fixture.fs.readFileString(`${fixture.worktree}/apps/server/dist/old.js`),
        ).toBe("old generated bytes");
      }),
    ),
);

it.live(
  "all-Off cleanup revokes the only project's prior build consent without process capture",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        let fileCaptures = 0;
        let cwdCaptures = 0;
        let providerCaptures = 0;
        const fixture = yield* cleanupFixture().pipe(
          Effect.provideService(
            WorktreeConsumers.ProcessPaths,
            Effect.sync(() => {
              fileCaptures++;
              return [];
            }),
          ),
          Effect.provideService(
            GeneratedDependencies.ProcessWorkingDirectories,
            Effect.sync(() => {
              cwdCaptures++;
              return [];
            }),
          ),
        );
        const projectId = ProjectId.make("project-1");
        fixture.setDependencyRetention(null);
        fixture.setProjectDependencyRetention(projectId, 3);
        fixture.setThreads([]);
        yield* seedLegacyReviewOutput(fixture);
        yield* Effect.sync(() =>
          observeLegacyBuild(fixture.worktree, "apps/web/dist", fixture.now - 4 * DAY_MS),
        );
        const [target] = yield* fixture.service.buildReviewTargets({});
        const preview = yield* fixture.service.previewBuildReview({ targetId: target!.id });
        yield* fixture.service.selectBuildReview({
          targetId: target!.id,
          previewToken: preview.token,
          paths: ["old.js"],
        });
        fixture.setProjectWholeCleanupOff(projectId);
        fixture.setOpenSessionCwd(fixture.repo);
        fixture.onSessionLiveRead(() => {
          providerCaptures++;
        });
        fileCaptures = 0;
        cwdCaptures = 0;
        yield* fixture.service.runNow;
        expect(fileCaptures).toBe(0);
        expect(cwdCaptures).toBe(0);
        expect(providerCaptures).toBe(0);
        fixture.setProjectDependencyRetention(projectId, 3);
        const report = yield* fixture.service.runNow;
        expect(
          report.entries.filter((entry) => entry.worktreeResource === "generated-builds"),
        ).toMatchObject([{ outcome: "kept" }]);
        expect(yield* fixture.fs.readFileString(`${fixture.worktree}/apps/web/dist/old.js`)).toBe(
          "old generated bytes",
        );
        expect(
          yield* fixture.fs.readFileString(`${fixture.worktree}/apps/web/dist/notes.txt`),
        ).toBe("retain this note");
        expect(
          (yield* fixture.service.previewBuildReview({ targetId: target!.id })).selectedPaths,
        ).toEqual([]);
      }),
    ),
);
