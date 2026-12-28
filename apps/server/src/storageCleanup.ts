// oxlint-disable effecttsgo/node-builtin-import -- The directory walk needs Dirents and review IDs use synchronous hashes.
import * as NodeFSP from "node:fs/promises";
import * as NodeCrypto from "node:crypto";
import {
  legacyBuildActivity,
  generatedBuildActivity,
  generatedBuildReviewProtection,
} from "@t3tools/shared/generatedBuildOwnership";
import {
  CheckpointScopeId,
  trimAsciiWhitespace,
  type ProjectId,
  type ProviderSessionId,
  type ThreadId,
  CommandId,
} from "@t3tools/contracts/baseSchemas";
import { GitCommandError } from "@t3tools/contracts/git";
import {
  OrchestrationV2AppThreadJson,
  OrchestrationV2ProviderSessionJson,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import {
  StorageCleanupReportEntry,
  type ServerSettings,
  type ServerSettingsError,
  type WorktreeCleanupRules,
  type StorageCleanupReport,
} from "@t3tools/contracts/settings";
import type { TaskFolder } from "@t3tools/contracts/workspaceFolders";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import {
  BUILD_REVIEW_PAGE_SIZE,
  BuildReviewError,
  type BuildReviewPreview,
  type BuildReviewPreviewInput,
  type BuildReviewSelectionResult,
  type BuildReviewSelectInput,
  type BuildReviewTarget,
  type BuildReviewTargetsInput,
} from "@t3tools/contracts/generatedBuildReview";
import { usageLimitNoticeResetAt } from "@t3tools/shared/orchestrationV2ThreadError";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { unquoteGitPatchPath } from "@t3tools/shared/gitPatchPath";
import { resolveWorktreeCleanup } from "@t3tools/shared/projectSettings";
import { resolveWorktreeT3Home } from "@t3tools/shared/devHome";
import { makeDrainableWorker, type DrainableWorker } from "@t3tools/shared/DrainableWorker";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Layer from "effect/Layer";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import type * as PlatformError from "effect/PlatformError";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as ServerConfig from "./config.ts";
import * as GitManager from "./git/GitManager.ts";
import * as GitWorkflowService from "./git/GitWorkflowService.ts";
import * as WorktreeCleanup from "./orchestration-v2/WorktreeCleanupService.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import { scratchFolderRoot } from "./project/ManagedProjectFolders.ts";
import * as Orchestrator from "./orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "./orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "./orchestration-v2/ProviderSessionManager.ts";
import { checkpointRefForScopeOrdinal } from "./orchestration-v2/CheckpointService.ts";
import { providerThreadLogPath } from "./provider/EventNdjsonLogger.ts";
import * as PendingSettleScripts from "./orchestration-v2/PendingSettleScripts.ts";
import * as ThreadCommandExecutor from "./orchestration-v2/ThreadCommandExecutor.ts";
import { threadHasQueuedTurnStart } from "./orchestration-v2/ThreadSettlementService.ts";
import { MAX_OVERDUE_ARM_MS } from "./orchestration-v2/usageLimitRecovery.ts";
import * as WorktreeBranchSync from "./orchestration-v2/WorktreeBranchSync.ts";
import { forkParked } from "./serverActivation.ts";
import * as Settings from "./serverSettings.ts";
import * as TerminalManager from "./terminal/Manager.ts";
import { isFilesystemRoot, managedWorktreesDirectories } from "./worktreesDirectory.ts";
import * as PreviewHosting from "./preview/Hosting.ts";
import * as CheckpointCaptureIndex from "./vcs/checkpointCaptureIndex.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import { isNonRepositoryGitStderr } from "./vcs/GitVcsDriverCore.ts";
import {
  isLinkedWorktree,
  linkedAdminDir,
  PAUSED_OPERATION_STATES,
  REMOVAL_MARK,
  removeLinkedWorktree,
  undoStoppedRemoval,
  WORKTREE_REMOVE_TIMEOUT_MS,
} from "./vcs/worktreeRemoval.ts";
import * as TaskFolders from "./workspace/TaskFolders.ts";
import { withWorkspaceLease } from "./workspace/workspaceLease.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { isNetworkPath, isWslSharePath } from "@t3tools/shared/path";
import * as GeneratedDependencies from "./workspace/GeneratedDependencies.ts";
import * as GeneratedBuilds from "./workspace/GeneratedBuilds.ts";
import * as WorktreeConsumers from "./workspace/WorktreeConsumers.ts";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import { isOwnedSubagentThread } from "@t3tools/contracts/threadArchive";
import { WORKSPACE_REVIEW_REQUIRED_PREFIX } from "@t3tools/shared/worktreeSuspension";
import * as Duration from "effect/Duration";
import * as Queue from "effect/Queue";
import { isRegenerableIgnoredPath } from "@t3tools/shared/regenerableIgnoredPath";
import { physicalCleanupFileSystem } from "./workspace/physicalCleanupFileSystem.ts";
import { WorktreeSuspension } from "./workspace/WorktreeSuspension.ts";
import { WorktreeSuspensionRegistry } from "./workspace/WorktreeSuspensionRegistry.ts";
import { canonicalProjectRoot, withProjectRootLease } from "./workspace/projectRootLease.ts";
import { isDisposableFinderMetadata } from "./workspace/disposableFinderMetadata.ts";
import {
  BACKUP_RETRY_DELAY,
  cleanupSweepGroup,
  mergeSweepRequests,
  runCleanupTimer,
  TimeMachineBackupStatus,
  type AutomaticSweepRequest,
  type ScheduledSweepGroup,
} from "./storageCleanupSchedule.ts";

const decodeCleanupThread = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2AppThreadJson),
);
const decodeCleanupSession = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2ProviderSessionJson),
);
const decodeWorktreeLeftovers = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Array(Schema.Struct({ adminDir: Schema.String, entry: StorageCleanupReportEntry })),
  ),
);
// pnpm 11 writes this file as JSON, older versions as YAML.
const decodePnpmModulesManifest = Schema.decodeUnknownEffect(
  Schema.Struct({
    storeDir: Schema.String,
    virtualStoreDir: Schema.optional(Schema.String),
  }),
);
const encodeAuditRecord = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const encodeReviewContext = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const isBuildReviewError = Schema.is(BuildReviewError);

class PnpmModulesManifestParseError extends Schema.TaggedError<PnpmModulesManifestParseError>()(
  "PnpmModulesManifestParseError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not parse the pnpm modules manifest.";
  }
}

class WorktreeDirectoryReadError extends Schema.TaggedError<WorktreeDirectoryReadError>()(
  "WorktreeDirectoryReadError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not read a worktree directory.";
  }
}

const DAY_MS = 86_400_000;
const formatDays = (count: number | null) => (count === 1 ? "1 day" : `${count} days`);
// Give settle scripts time to open terminals that protect the worktree.
const SETTLE_SCRIPT_GRACE_MS = 60_000;
// Worktree creation can precede its thread row, including review-guide checkouts.
const ORPHAN_WORKTREE_GRACE_MS = 60 * 60 * 1_000;

const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const REPORT_ENTRY_LIMIT = 200;
const WORKTREE_BYTES_ENTRY_LIMIT = 2_000_000;
const isGitCommandError = Schema.is(GitCommandError);
const errorCode = (error: PlatformError.PlatformError) =>
  error.cause instanceof Error && "code" in error.cause ? error.cause.code : undefined;

type CleanupWorkingEntry = {
  -readonly [Key in keyof StorageCleanupReportEntry]: StorageCleanupReportEntry[Key];
};

type AutomaticOutputWork = {
  readonly paths: ReadonlySet<string> | null;
};

type OwnershipScope = {
  readonly cwd: string;
  readonly projectId: ProjectId;
  readonly branch: string | null;
  readonly branches?: ReadonlyArray<string | null>;
  readonly threads: ReadonlyArray<
    Pick<OrchestrationV2ThreadShell, "id" | "projectId" | "branch" | "worktreePath">
  >;
  readonly projects: ReadonlyArray<{ readonly id: ProjectId; readonly workspaceRoot: string }>;
};

function cleanupFailureReason(error: { readonly message: string }) {
  return isGitCommandError(error)
    ? `${error.command}: ${error.detail.split(/\r?\n/)[0]}${error.reason ? ` (${error.reason})` : ""}`
    : (error.message.split(/\r?\n/)[0] ?? error.message);
}

function reclaimableFileBytes(stat: FileSystem.File.Info) {
  // Removing a shared hardlink leaves its blocks allocated.
  if (Option.getOrElse(stat.nlink, () => 1n) !== 1n) return 0;
  return Option.match(stat.blocks, {
    onNone: () => Number(stat.size),
    onSome: (blocks) => Number(blocks * 512n),
  });
}

const worktreeCleanupEnabled = (rules: WorktreeCleanupRules) =>
  rules.worktreeAfterDays !== null ||
  rules.worktreeSettledAfterDays !== null ||
  rules.worktreeOnMerge ||
  rules.worktreeOnDelete ||
  rules.worktreeUnchanged;

function anyWorktreePolicy(
  settings: ServerSettings,
  predicate: (rules: WorktreeCleanupRules) => boolean,
): boolean {
  return (
    predicate(resolveWorktreeCleanup(settings, null)) ||
    Object.keys(settings.projectSettingsOverrides).some((projectId) =>
      predicate(resolveWorktreeCleanup(settings, projectId as ProjectId)),
    )
  );
}

function sameProjectWorktreePolicies(left: ServerSettings, right: ServerSettings): boolean {
  return [
    ...new Set([
      ...Object.keys(left.projectSettingsOverrides),
      ...Object.keys(right.projectSettingsOverrides),
    ]),
  ].every(
    (projectId) =>
      Equal.equals(
        left.projectSettingsOverrides[projectId as ProjectId]?.worktreeCleanup,
        right.projectSettingsOverrides[projectId as ProjectId]?.worktreeCleanup,
      ) &&
      Equal.equals(
        left.projectSettingsOverrides[projectId as ProjectId]?.worktreeSuspension,
        right.projectSettingsOverrides[projectId as ProjectId]?.worktreeSuspension,
      ),
  );
}

type LimitRecoverySettings = Pick<
  ServerSettings,
  "autoResumeLimitedThreads" | "snoozeLimitedThreads"
>;

export function storageCleanupThreadIdle(
  thread: OrchestrationV2ThreadShell,
  now: number,
  settings: LimitRecoverySettings,
): boolean {
  return thread.worktreePath !== null && threadIdle(thread, now, settings);
}

function threadIdle(
  thread: OrchestrationV2ThreadShell,
  now: number,
  settings: LimitRecoverySettings,
): boolean {
  return (
    thread.activeRunId === null &&
    (thread.status === "idle" ||
      thread.status === "completed" ||
      thread.status === "interrupted" ||
      thread.status === "failed" ||
      thread.status === "cancelled" ||
      thread.status === "rolled_back") &&
    (thread.pendingBackgroundTasks?.length ?? 0) === 0 &&
    thread.pendingRuntimeRequest === null &&
    !threadHasQueuedTurnStart(thread, now) &&
    !heldForLimitRecovery(thread, now, settings)
  );
}

// A run held for its usage-limit reset has its work still ahead of it, and a
// fresh worktree would otherwise look unchanged and be removed before it runs.
function heldForLimitRecovery(
  thread: OrchestrationV2ThreadShell,
  now: number,
  settings: LimitRecoverySettings,
): boolean {
  if (
    thread.status !== "failed" ||
    thread.lastErrorClass !== "usage_limit" ||
    thread.archivedAt !== null ||
    thread.settledOverride === "settled"
  )
    return false;
  const stoppedAtMs = DateTime.toEpochMillis(
    thread.latestRunCompletedAt ?? thread.latestRunRequestedAt ?? thread.updatedAt,
  );
  const recovery = thread.limitRecovery;
  // A refused continuation's armed retry stands in for a missing or expired reset.
  const resetAt = usageLimitNoticeResetAt({
    runId: thread.latestRunId,
    resetAt: thread.usageLimitResetAt,
    stoppedAtMs,
    recovery,
    snoozedUntilMs: thread.snoozedUntil ? DateTime.toEpochMillis(thread.snoozedUntil) : null,
    nowMs: now,
  });
  if (!resetAt) return false;
  const resetMs = Date.parse(resetAt);
  if (recovery?.runId === thread.latestRunId && recovery.resetAt === resetAt)
    // An auto-resume holds until its continuation replaces the failed run.
    return recovery.autoResume || (recovery.snooze === true && resetMs > now);
  // The recovery worker arms this failure on a later tick; hold it until then.
  // Like the worker, skip a reset that had already passed when the run ended
  // or that is too overdue to arm.
  if (!Number.isFinite(resetMs) || resetMs <= stoppedAtMs || now - resetMs > MAX_OVERDUE_ARM_MS)
    return false;
  return settings.autoResumeLimitedThreads || (settings.snoozeLimitedThreads && resetMs > now);
}

/** PR metadata refreshes must not reset the inactivity clock. */
function storageCleanupActivityAt(thread: OrchestrationV2ThreadShell): number {
  return Math.max(
    ...[
      thread.createdAt,
      thread.latestUserMessageAt,
      thread.latestRunRequestedAt,
      thread.latestRunStartedAt,
      thread.latestRunCompletedAt,
    ].flatMap((value) => (value == null ? [] : [DateTime.toEpochMillis(value)])),
  );
}

/** Only a complete subagent or side chat chain within this worktree shares ownership. */
function worktreeOwner<T extends Pick<OrchestrationV2ThreadShell, "id" | "lineage">>(
  threads: ReadonlyArray<T>,
) {
  if (threads.length === 1) return threads[0];
  const byId = new Map(threads.map((thread) => [thread.id, thread]));
  const tops = threads.filter((thread) => !byId.has(thread.lineage.parentThreadId!));
  if (tops.length !== 1) return undefined;
  const owner = tops[0]!;
  for (const thread of threads) {
    let current = thread;
    const seen = new Set<string>();
    while (current.id !== owner.id) {
      if (
        seen.has(current.id) ||
        (!isOwnedSubagentThread(current) && current.lineage.sideChat !== true) ||
        current.lineage.rootThreadId !== owner.lineage.rootThreadId
      )
        return undefined;
      seen.add(current.id);
      const parent = byId.get(current.lineage.parentThreadId!);
      if (parent === undefined) return undefined;
      current = parent;
    }
  }
  return owner;
}

function worktreeSettlementChain(
  thread: OrchestrationV2ThreadShell,
  byId: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>,
  now: number,
  settings: LimitRecoverySettings,
) {
  const chain = [thread];
  let current = thread;
  while (current.settledAt === null) {
    if (
      !isOwnedSubagentThread(current) ||
      current.settledOverride === "active" ||
      current.pinnedAt != null
    )
      return [];
    const parent = byId.get(current.lineage.parentThreadId!);
    if (
      parent === undefined ||
      chain.some((member) => member.id === parent.id) ||
      parent.projectId !== thread.projectId ||
      parent.lineage.rootThreadId !== thread.lineage.rootThreadId ||
      !threadIdle(parent, now, settings)
    )
      return [];
    chain.push(parent);
    current = parent;
  }
  return chain;
}

/** Squash/rebase merges require the merged PR to name this exact head commit. */
export function storageCleanupPullRequestMerged(
  pullRequest: Pick<
    GitManager.GitBranchPullRequest,
    "state" | "headRef" | "baseRef" | "headSha"
  > | null,
  worktree: {
    readonly branch: string;
    readonly defaultBranch: string;
    readonly headSha: string;
    readonly integrated: boolean;
    /** T3 checked this pull request out onto the branch, under a fork-safe name. */
    readonly checkedOut?: boolean;
  },
): boolean {
  return (
    pullRequest?.state === "merged" &&
    (worktree.integrated ||
      ((pullRequest.headRef === worktree.branch || worktree.checkedOut === true) &&
        pullRequest.baseRef === worktree.defaultBranch &&
        pullRequest.headSha === worktree.headSha))
  );
}

/** Deleted threads have no shell activity summary; deletion and later events reset retention. */
export function storageCleanupDeletedActivityAt(
  thread: { readonly deletedAt: DateTime.Utc | null; readonly updatedAt: DateTime.Utc },
  latestEventAt: string | null,
): number | null {
  if (thread.deletedAt === null) return null;
  const eventAt = latestEventAt === null ? 0 : Date.parse(latestEventAt);
  if (!Number.isFinite(eventAt)) return null;
  return Math.max(
    DateTime.toEpochMillis(thread.deletedAt),
    DateTime.toEpochMillis(thread.updatedAt),
    eventAt,
  );
}

type BuildReviewRequest = {
  readonly input: BuildReviewTargetsInput | BuildReviewPreviewInput | BuildReviewSelectInput;
  readonly candidates: Array<{ target: BuildReviewTarget; entry: CleanupWorkingEntry }>;
  result?: BuildReviewPreview | BuildReviewSelectionResult;
};

export class StorageCleanup extends Context.Service<
  StorageCleanup,
  {
    readonly buildReviewTargets: (
      input: BuildReviewTargetsInput,
    ) => Effect.Effect<readonly BuildReviewTarget[], BuildReviewError>;
    readonly previewBuildReview: (
      input: BuildReviewPreviewInput,
    ) => Effect.Effect<BuildReviewPreview, BuildReviewError>;
    readonly selectBuildReview: (
      input: BuildReviewSelectInput,
    ) => Effect.Effect<BuildReviewSelectionResult, BuildReviewError>;
    readonly runNow: Effect.Effect<StorageCleanupReport, ServerSettingsError>;
    readonly latestReport: Effect.Effect<StorageCleanupReport | null>;
    readonly reports: Stream.Stream<StorageCleanupReport | null>;
    readonly drain: Effect.Effect<void>;
  }
>()("t3/storageCleanup") {}

/** Wait before the first automatic sweep. Launch already does heavy Git work, and relaunching must not restart a full sweep. */
export class FirstAutomaticSweepDelay extends Context.Reference<Duration.Duration | null>(
  "t3/storageCleanup/FirstAutomaticSweepDelay",
  { defaultValue: () => null },
) {}

const make = Effect.gen(function* () {
  const savedWorkspaces = yield* WorktreeSuspension;
  const suspensionRegistry = yield* WorktreeSuspensionRegistry;
  const unavailableWorkspaceAuthority =
    "Saved workspace authority could not be verified; files were retained.";
  const savedWorkspaceProtection = Effect.fn("StorageCleanup.savedWorkspaceProtection")(
    (workspacePath: string, resource: "worktree" | "dependencies" = "worktree") =>
      suspensionRegistry
        .automaticProtection(workspacePath, resource)
        .pipe(Effect.orElseSucceed(() => unavailableWorkspaceAuthority)),
  );
  const dependenciesRemoved = Effect.fn("StorageCleanup.dependenciesRemoved")(
    (workspacePath: string) =>
      suspensionRegistry.dependenciesRemoved(workspacePath).pipe(
        Effect.catchTags({
          SuspensionRegistryError: (error) =>
            Effect.logWarning("Dependency cleanup could not enable a saved-workspace retry.", {
              operation: error.operation,
            }),
        }),
      ),
  );
  const config = yield* ServerConfig.ServerConfig;
  const settingsService = yield* Settings.ServerSettingsService;
  const projectStore = yield* ProjectStore.ProjectStoreV2;
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const worktreeCleanup = yield* WorktreeCleanup.WorktreeCleanupService;
  const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const sql = yield* SqlClient.SqlClient;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const gitManager = yield* GitManager.GitManager;
  const gitWorkflow = yield* GitWorkflowService.GitWorkflowService;
  const reconcileBranch = yield* WorktreeBranchSync.makeReconcile;
  const terminals = yield* TerminalManager.TerminalManager;
  const pendingSettleScripts = yield* PendingSettleScripts.PendingSettleScripts;
  const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  const previewHosting = yield* PreviewHosting.PreviewHosting;
  const fileSystem = yield* FileSystem.FileSystem;
  const fs: FileSystem.FileSystem = {
    ...fileSystem,
    ...physicalCleanupFileSystem(fileSystem),
  };
  const path = yield* Path.Path;
  const taskFolders = yield* TaskFolders.TaskFolders;
  const auditPath = path.join(config.logsDir, "storage-cleanup.audit.ndjson");
  const auditFileLimit = 512 * 1024;
  const auditSemaphore = yield* Semaphore.make(1);
  const audit = (record: Record<string, unknown>) =>
    auditSemaphore.withPermits(1)(
      Effect.gen(function* () {
        yield* fs.makeDirectory(config.logsDir, { recursive: true });
        const current = yield* fs.stat(auditPath).pipe(Effect.option);
        if (Option.isSome(current) && Number(current.value.size) >= auditFileLimit) {
          const previous = `${auditPath}.1`;
          yield* fs.remove(previous, { force: true });
          yield* fs.rename(auditPath, previous);
        }
        const line = yield* encodeAuditRecord(record);
        yield* fs.writeFileString(auditPath, `${line}\n`, { flag: "a" });
        return true;
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("storage cleanup audit write failed", {
            error: cleanupFailureReason(error),
          }).pipe(Effect.as(false)),
        ),
      ),
    );
  const dependencies = yield* GeneratedDependencies.GeneratedDependencies.pipe(
    Effect.provide(GeneratedDependencies.layer),
  );
  const builds = yield* GeneratedBuilds.GeneratedBuilds.pipe(Effect.provide(GeneratedBuilds.layer));
  const processPaths = yield* WorktreeConsumers.ProcessPaths;
  const buildInput = (input: GeneratedBuilds.BuildInput): GeneratedBuilds.BuildInput => ({
    ...input,
    processPaths,
  });
  const orphanSizes = new Map<string, number | null>();

  const platform = yield* HostProcess.Platform;
  const isWindows = platform === "win32";
  // Node's callback realpath lstats every ancestor on each call; on Linux the native one does
  // a single lookup. Other platforms keep the adapter, whose case handling the walk relies on.
  const canonicalDirectory = (target: string) =>
    platform === "linux"
      ? Effect.tryPromise({
          try: () => NodeFSP.realpath(target),
          catch: (cause) => new WorktreeDirectoryReadError({ cause }),
        }).pipe(Effect.catch(() => fs.realPath(target)))
      : fs.realPath(target);
  const pathKey = (target: string) => {
    const resolved = path.resolve(target);
    return isWindows ? resolved.toLowerCase() : resolved;
  };
  const insideKey = (rootKey: string, targetKey: string) =>
    targetKey.length > rootKey.length &&
    targetKey.startsWith(rootKey) &&
    (rootKey.endsWith(path.sep) || targetKey[rootKey.length] === path.sep);
  const inside = (root: string, target: string) => insideKey(pathKey(root), pathKey(target));
  // Most stored worktree paths are long gone, and off Windows realPath lstats every ancestor
  // before it fails, so one lookup settles those first. Untraced: it runs for every thread.
  const realPathIfPresent = Effect.fnUntraced(function* (target: string) {
    if (!(yield* fs.exists(target).pipe(Effect.orElseSucceed(() => true)))) return null;
    return yield* fs.realPath(target).pipe(Effect.orElseSucceed(() => target));
  });
  // pnpm imports packages by clone or reflink when its store shares a device
  // with the worktree. Those files have one link but share blocks with the
  // store, so removing them frees almost nothing. A store on another device
  // forces real copies, which still count.
  const sharedPnpmVirtualStore = Effect.fnUntraced(
    function* (root: string) {
      const nodeModules = path.join(root, "node_modules");
      const text = yield* fs.readFileString(path.join(nodeModules, ".modules.yaml"));
      const { parse: parseYaml } = yield* Effect.promise(() => import("yaml"));
      const manifest = yield* decodePnpmModulesManifest(
        yield* Effect.try({
          try: () => parseYaml(text),
          catch: (cause) => new PnpmModulesManifestParseError({ cause }),
        }),
      );
      // An agent can write this manifest, and statting a network path makes
      // Windows sign in to its host with the user's NTLM credentials.
      if (isNetworkPath(manifest.storeDir) || isNetworkPath(manifest.virtualStoreDir ?? "")) {
        return null;
      }
      const virtualStore = path.resolve(nodeModules, manifest.virtualStoreDir ?? ".pnpm");
      const [store, virtual] = yield* Effect.all([
        fs.stat(manifest.storeDir),
        fs.stat(virtualStore),
      ]);
      return store.dev === virtual.dev ? virtualStore : null;
    },
    Effect.orElseSucceed(() => null),
  );

  const measureWorktree = Effect.fn("storageCleanup.measureWorktree")(
    function* (
      worktreePath: string,
      inspectRepositories: boolean | "plain-folder" = false,
      /** Relative paths of checkouts inspected and measured on their own; the walk skips them. */
      nestedCheckouts: ReadonlySet<string> = new Set(),
    ) {
      const root = yield* fs.realPath(worktreePath);
      const skipped = yield* sharedPnpmVirtualStore(root);
      // Cleanup re-walks a worktree it kept on every sweep, so traces need to say which check kept it.
      const incomplete = (cause: string) =>
        Effect.as(Effect.annotateCurrentSpan({ "storage_cleanup.keep_cause": cause }), {
          bytes: null,
          reason: "worktree could not be fully inspected",
        });
      // A plain folder is not a checkout, so a repository at its root counts like one below it.
      const repositories = new Set(inspectRepositories === "plain-folder" ? [] : [pathKey(root)]);
      const ownCheckouts = new Set(
        Array.from(nestedCheckouts, (checkout) => pathKey(path.join(root, checkout))),
      );
      const moduleStores: string[] = [];
      if (inspectRepositories === true && (yield* fs.exists(path.join(root, ".gitmodules")))) {
        const submodules = yield* git.execute({
          operation: "StorageCleanup.nestedRepositories",
          cwd: root,
          args: [
            "submodule",
            "foreach",
            "--recursive",
            "--quiet",
            'printf "%s\\0" "$toplevel/$sm_path"',
          ],
          maxOutputBytes: 64 * 1024,
          appendTruncationMarker: true,
        });
        if (submodules.stdoutTruncated || submodules.stderrTruncated)
          return yield* incomplete("submodule_list_truncated");
        for (const submodule of submodules.stdout.split("\0").filter(Boolean)) {
          repositories.add(pathKey(path.resolve(submodule)));
          repositories.add(pathKey(path.resolve(submodule, ".git")));
          moduleStores.push(pathKey(path.resolve(submodule, ".git", "modules")));
        }
      }
      // Git status omits ignored repositories, and worktree remove deletes them.
      // Registered submodules have their own recursive safety checks.
      const isNestedRepository = (target: string, names: ReadonlyArray<string>) => {
        const key = pathKey(target);
        if (
          repositories.has(key) ||
          moduleStores.some((store) => key === store || inside(store, key))
        )
          return false;
        const markers = new Set(names.map((name) => name.toLowerCase()));
        return (
          markers.has(".git") ||
          (markers.has("head") && markers.has("objects") && markers.has("refs"))
        );
      };
      // A gitfile whose target is missing holds no repository data. An unreadable one counts.
      // Parsed and joined as Git does: only trailing CR/LF is stripped, and `..` is left to the
      // kernel so a symlinked parent resolves the same way.
      const isDanglingGitfile = Effect.fn("storageCleanup.isDanglingGitfile")(
        function* (directory: string, name: string) {
          const gitPath = path.join(directory, name);
          if ((yield* fs.lstat(gitPath)).type !== "File") return false;
          const contents = (yield* fs.readFileString(gitPath)).replace(/[\r\n]+$/u, "");
          if (!contents.startsWith("gitdir: ") || contents.length === 8) return false;
          const gitDir = contents.slice(8);
          // Statting a network path makes Windows sign in to its host with the user's credentials.
          if (isNetworkPath(gitDir)) return false;
          return !(yield* fs.exists(path.isAbsolute(gitDir) ? gitDir : `${directory}/${gitDir}`));
        },
        Effect.orElseSucceed(() => false),
      );
      // A bare-repository layout committed by the checkout (a test fixture) is its tracked content.
      // Asked from the parent: Git run inside the folder would open it as the repository.
      const isTrackedBareFixture = Effect.fn("storageCleanup.isTrackedBareFixture")(
        function* (directory: string, names: ReadonlyArray<string>) {
          if (inspectRepositories !== true) return false;
          if (names.some((name) => name.toLowerCase() === ".git")) return false;
          const markers = names.filter((name) =>
            ["head", "objects", "refs"].includes(name.toLowerCase()),
          );
          const folder = path.basename(directory);
          const result = yield* git.execute({
            operation: "StorageCleanup.trackedBareFixture",
            cwd: path.dirname(directory),
            args: [
              "--literal-pathspecs",
              "ls-files",
              "-z",
              "--",
              ...markers.map((marker) => `${folder}/${marker}`),
            ],
            maxOutputBytes: 64 * 1024,
          });
          const tracked = result.stdout.split("\0").filter(Boolean);
          // Without exclude rules this lists ignored files too: a local ref or object Git status hides.
          const untracked = yield* git.execute({
            operation: "StorageCleanup.trackedBareFixture",
            cwd: path.dirname(directory),
            args: ["--literal-pathspecs", "ls-files", "-z", "--others", "--", folder],
            maxOutputBytes: 1024,
          });
          if (untracked.stdout.length > 0) return false;
          return markers.every((marker) =>
            tracked.some(
              (file) => file === `${folder}/${marker}` || file.startsWith(`${folder}/${marker}/`),
            ),
          );
        },
        Effect.orElseSucceed(() => false),
      );
      const pending = [root];
      let entries = 1;
      let directories = 1;
      let bytes = 0;
      let bytesExceeded = false;
      const readDirectoriesOnly = (target: string) =>
        Effect.tryPromise({
          try: () => NodeFSP.readdir(target, { withFileTypes: true }),
          catch: (cause) => new WorktreeDirectoryReadError({ cause }),
        }).pipe(
          Effect.map((dirents) => ({
            target,
            bytes: 0,
            names: dirents.map((entry) => entry.name),
            children: dirents.filter((entry) => entry.isDirectory()).map((entry) => entry.name),
            directoriesOnly: true,
          })),
        );
      // Untraced: this runs once per entry, and a worktree can hold millions.
      const inspect = Effect.fnUntraced(function* (target: string) {
        const empty = { target, bytes: 0, names: [], children: [], directoriesOnly: false };
        const inStore = skipped !== null && (target === skipped || inside(skipped, target));
        if (inStore && !inspectRepositories) return empty;
        const stat = yield* fs.lstat(target);
        if (stat.type === "SymbolicLink") return empty;
        if (stat.type === "Directory") {
          // Only directories are walked further, so only they need the symlinked-parent check.
          if ((yield* canonicalDirectory(target)) !== target) return null;
          if (!inStore && !bytesExceeded) {
            const names = yield* fs.readDirectory(target);
            return { target, bytes: 0, names, children: names, directoriesOnly: false };
          }
          // Excluded from reclaimed bytes; only walk its directories for nested-repo safety.
          return yield* readDirectoriesOnly(target);
        }
        if (bytesExceeded || stat.type !== "File") return empty;
        return { ...empty, bytes: reclaimableFileBytes(stat) };
      });
      // Inspections that look for nested repositories stop at the first one, so they take eight paths at a time.
      const batchSize = inspectRepositories ? 8 : 128;
      while (pending.length > 0) {
        const targets = pending.splice(-batchSize);
        const inspected: Array<Effect.Success<ReturnType<typeof inspect>>> = [];
        const queue = targets.entries();
        // A few workers share the batch, so one slow path does not idle the rest or fork per path.
        const worker = Effect.gen(function* () {
          for (const [index, target] of queue) inspected[index] = yield* inspect(target);
        });
        yield* Effect.all(
          Array.from({ length: Math.min(8, targets.length) }, () => worker),
          {
            concurrency: "unbounded",
            discard: true,
          },
        );
        for (const result of inspected) {
          if (result === null) return yield* incomplete("symlinked_directory");
          if (inspectRepositories && isNestedRepository(result.target, result.names)) {
            const names = yield* Effect.filter(result.names, (name) =>
              name.toLowerCase() === ".git"
                ? Effect.map(isDanglingGitfile(result.target, name), (dangling) => !dangling)
                : Effect.succeed(true),
            );
            if (
              isNestedRepository(result.target, names) &&
              !(yield* isTrackedBareFixture(result.target, names))
            ) {
              yield* Effect.annotateCurrentSpan({
                "storage_cleanup.keep_cause": "nested_repository",
                "storage_cleanup.nested_repository": path.relative(root, result.target),
              });
              return { bytes: null, reason: "contains a nested Git repository" };
            }
          }
          let children = result.children;
          if (!bytesExceeded) {
            bytes += result.bytes;
            entries += result.names.length;
            if (entries > WORKTREE_BYTES_ENTRY_LIMIT) {
              bytesExceeded = true;
              if (!inspectRepositories) return { bytes: null, reason: null };
            }
          }
          if (bytesExceeded) {
            if (!result.directoriesOnly && children.length > 0) {
              children = (yield* readDirectoriesOnly(result.target)).children;
            }
            directories += children.length;
            if (directories > WORKTREE_BYTES_ENTRY_LIMIT)
              return yield* incomplete("directory_limit");
          }
          for (const name of children) {
            const child = path.join(result.target, name);
            if (!inside(root, child)) return yield* incomplete("outside_worktree");
            if (ownCheckouts.size === 0 || !ownCheckouts.has(pathKey(child))) pending.push(child);
          }
        }
      }
      return { bytes: bytesExceeded ? null : bytes, reason: null };
    },
    // No time limit: the entry cap bounds the walk, and a removal that timed out would
    // repeat the whole walk on every sweep without ever deleting the worktree.
    Effect.catch(() =>
      Effect.as(Effect.annotateCurrentSpan({ "storage_cleanup.keep_cause": "error" }), {
        bytes: null,
        reason: "worktree could not be fully inspected",
      }),
    ),
  );
  // For walks under a workspace lease, which provider startup waits on, or repeated under one.
  const measureWorktreeBounded = (...args: Parameters<typeof measureWorktree>) =>
    measureWorktree(...args).pipe(
      Effect.timeoutOrElse({
        duration: "30 seconds",
        orElse: () =>
          Effect.succeed({ bytes: null, reason: "worktree could not be fully inspected" }),
      }),
    );

  const previewsProtectingWorktrees = Effect.fn("StorageCleanup.previewsProtectingWorktrees")(
    function* () {
      // If lease state cannot be trusted, preserve worktrees rather than risk
      // deleting the source of a preview that may still be running.
      return yield* previewHosting.protectedWorkspacePaths().pipe(Effect.orElseSucceed(() => null));
    },
  );
  const previewUsesWorktree = (
    worktreePath: string,
    protectedPaths: ReadonlyArray<string> | null,
  ) =>
    protectedPaths === null ||
    protectedPaths.some((candidate) => {
      const resolved = path.resolve(candidate);
      return resolved === worktreePath || inside(worktreePath, resolved);
    });

  // Include archived owners for disposal policy; keep the full snapshot on the
  // reader worker and use narrow projection reads for per-worktree rechecks.
  const readThreads = Effect.fn("StorageCleanup.readThreads")(function* () {
    const snapshot = yield* projections.getShellSnapshot().pipe(NodeSqliteClient.readOnly);
    const projects = yield* projectStore.listShells();
    return { projects, threads: [...snapshot.threads, ...snapshot.archivedThreads] };
  });

  const canonicalWorkspacePath = Effect.fnUntraced(function* (cwd: string) {
    const resolved = path.resolve(cwd);
    if (isWslSharePath(cwd)) return resolved;
    return yield* fs.realPath(resolved).pipe(Effect.orElseSucceed(() => resolved));
  });

  const makeProviderSessionGuard = Effect.fn("StorageCleanup.makeProviderSessionGuard")(
    function* () {
      const providerEventsSince = Effect.fnUntraced(function* (sequence: number) {
        const changed = yield* sql`
          SELECT 1 FROM orchestration_events
          WHERE sequence > ${sequence} AND event_type LIKE 'provider-session.%'
          LIMIT 1
        `;
        return changed.length > 0;
      });
      const capture = Effect.fn("StorageCleanup.captureProviderProtection")(function* () {
        const runtimeRevision = yield* providerSessions.ownershipRevision;
        const runtimeWorkspaces = yield* providerSessions.workspaceOwnership;
        const sequence = yield* readApplicationSequence();
        const rows = yield* sql<{ payload_json: string }>`
          SELECT payload_json FROM orchestration_v2_projection_provider_sessions
        `;
        const sessions = yield* Effect.forEach(rows, (row) =>
          decodeCleanupSession(row.payload_json),
        );
        // Persisted ready/running rows can outlive the process. Conversely, a
        // stopped/error row can still own a runtime while its scope is closing.
        const protectedSessions = (yield* Effect.forEach(sessions, (session) =>
          providerSessions.isLive(session.id).pipe(Effect.map((live) => (live ? session : null))),
        )).filter((session) => session !== null);
        const sessionIds = new Set(protectedSessions.map((session) => session.id));
        const bindings =
          sessionIds.size === 0
            ? []
            : yield* sql<{ provider_session_id: ProviderSessionId; thread_id: ThreadId }>`
              SELECT provider_session_id, thread_id FROM orchestration_v2_projection_provider_session_bindings
              WHERE provider_session_id IN ${sql.in([...sessionIds])}
            `;
        // Shared sessions retain their first cwd, so index every live attachment too.
        const protectedThreads = new Set([
          ...runtimeWorkspaces.flatMap((workspace) => workspace.threadIds),
          ...bindings
            .filter((binding) => sessionIds.has(binding.provider_session_id))
            .map((binding) => binding.thread_id),
        ]);
        const protectedAncestors = new Set<string>();
        // Runtime ownership also covers failed attachment persistence and
        // replacement closes whose durable row still names an older cwd.
        for (const workspace of [...runtimeWorkspaces, ...protectedSessions]) {
          for (const cwd of new Set([
            path.resolve(workspace.cwd),
            yield* canonicalWorkspacePath(workspace.cwd),
          ])) {
            let ancestor = cwd;
            while (true) {
              protectedAncestors.add(pathKey(ancestor));
              const parent = path.dirname(ancestor);
              if (parent === ancestor) break;
              ancestor = parent;
            }
          }
        }
        // Never use mixed runtime, cwd and binding observations. One unstable
        // read keeps this candidate; the next check can capture fresh state.
        if (
          (yield* providerEventsSince(sequence)) ||
          (yield* providerSessions.ownershipRevision) !== runtimeRevision
        )
          return null;
        return { runtimeRevision, sequence, protectedThreads, protectedAncestors };
      });
      let snapshot = yield* capture();
      return Effect.fn("StorageCleanup.hasLiveProviderSession")(function* (
        worktreePath: string,
        threadId?: ThreadId,
        check: "current" | "inventory" = "current",
      ) {
        // Dependency cohorts call this guard concurrently; each check keeps
        // its own snapshot while a sibling may refresh the shared cache.
        let current = snapshot;
        if (current === null) {
          snapshot = yield* capture();
          return true;
        }
        // Inventory can defer a deletion or pass it on to the fresh guard. The
        // same durable snapshot is sufficient for this first look at each path.
        if (
          (check === "current" && (yield* providerEventsSince(current.sequence))) ||
          (yield* providerSessions.ownershipRevision) !== current.runtimeRevision
        ) {
          current = yield* capture();
          snapshot = current;
        }
        // Startup holds the candidate's workspace lease through durable
        // attachment. Unrelated session activity refreshes this index rather
        // than protecting every worktree for the remainder of the sweep.
        return (
          current === null ||
          (threadId !== undefined && current.protectedThreads.has(threadId)) ||
          current.protectedAncestors.has(pathKey(worktreePath))
        );
      });
    },
  );

  // Local threads under another project need not have a worktreePath of their own.
  const containsProjectRoot = Effect.fn("StorageCleanup.containsProjectRoot")(function* (
    worktreePaths: ReadonlyArray<string>,
    projects: ReadonlyArray<{ readonly workspaceRoot: string }>,
    cachedRealPaths?: Map<string, string>,
  ) {
    const worktreeKeys = worktreePaths.map(pathKey);
    const contains = (projectPath: string) => {
      const projectKey = pathKey(projectPath);
      return worktreeKeys.some(
        (worktreeKey) => projectKey === worktreeKey || insideKey(worktreeKey, projectKey),
      );
    };
    for (const project of projects) {
      const projectPath = path.resolve(project.workspaceRoot);
      if (contains(projectPath)) return true;
      // Touching a WSL share from Windows goes through WSL, and opens its install prompt once WSL is removed.
      if (isWslSharePath(project.workspaceRoot)) continue;
      let realPath = cachedRealPaths?.get(projectPath);
      if (realPath === undefined) {
        realPath = yield* canonicalProjectRoot(projectPath);
        cachedRealPaths?.set(projectPath, realPath);
      }
      if (contains(realPath)) return true;
    }
    return false;
  });

  // Matches orchestration_v2_projection_threads_worktree_path_idx (migration 089).
  const readRecordedWorktreePaths = () =>
    sql<{ worktreePath: string }>`
      SELECT DISTINCT
        CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.worktreePath') END
          AS "worktreePath"
      FROM orchestration_v2_projection_threads
      WHERE CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.worktreePath') END
        IS NOT NULL
    `.pipe(NodeSqliteClient.readOnly);

  const reportOrphanWorktrees = Effect.fn("StorageCleanup.reportOrphanWorktrees")(function* (
    roots: ReadonlyArray<string>,
    projects: ReadonlyArray<{ readonly workspaceRoot: string }>,
    entries: StorageCleanupReportEntry[],
    scratchRoot: string | null,
    trigger: StorageCleanupReport["trigger"],
    registeredByRoot: ReadonlyMap<string, ReadonlyArray<string>>,
  ) {
    const rows = yield* readRecordedWorktreePaths();
    const referenced = new Set<string>();
    yield* Effect.forEach(
      rows,
      Effect.fnUntraced(function* (row) {
        const resolved = path.resolve(row.worktreePath);
        referenced.add(pathKey(resolved));
        if (isWslSharePath(row.worktreePath)) return;
        const realPath = yield* realPathIfPresent(resolved);
        if (realPath !== null) referenced.add(pathKey(realPath));
      }),
      { concurrency: 8, discard: true },
    );
    const referencedAncestors = new Set<string>();
    const scannedRoots = scratchRoot === null ? roots : [...roots, scratchRoot];
    for (let ancestor of referenced) {
      while (scannedRoots.some((root) => inside(root, ancestor))) {
        ancestor = pathKey(path.dirname(ancestor));
        referencedAncestors.add(ancestor);
      }
    }
    const resolvedProjects = yield* Effect.forEach(
      yield* Effect.filter(
        projects.filter((project) => !isWslSharePath(project.workspaceRoot)),
        (project) =>
          fs.exists(path.resolve(project.workspaceRoot)).pipe(Effect.orElseSucceed(() => true)),
      ),
      (project) => {
        const resolved = path.resolve(project.workspaceRoot);
        return fs.realPath(resolved).pipe(
          Effect.orElseSucceed(() => resolved),
          Effect.map((realPath) => ({ resolved, realPath })),
        );
      },
    );
    const projectRoots = resolvedProjects.flatMap(({ resolved, realPath }) => [resolved, realPath]);
    const inProject = (target: string, managedRoot: string) =>
      projectRoots.some(
        (root) =>
          !inside(root, managedRoot) && (pathKey(root) === pathKey(target) || inside(root, target)),
      );
    // The scratch root is itself a project, so its folders skip the project check.
    const directories = Effect.fnUntraced(function* (parent: string, managedRoot: string | null) {
      const skipped = (target: string) => managedRoot !== null && inProject(target, managedRoot);
      if (skipped(parent)) return [];
      const result: string[] = [];
      for (const { name, type } of yield* fs
        .readDirectoryEntries(parent)
        .pipe(Effect.orElseSucceed(() => []))) {
        if (type !== "Directory" && type !== "Unknown") continue;
        const target = path.join(parent, name);
        if (!inside(parent, target) || skipped(target)) continue;
        const directory = yield* Effect.gen(function* () {
          if (pathKey(yield* fs.realPath(target)) !== pathKey(target)) return false;
          return (yield* fs.stat(target)).type === "Directory";
        }).pipe(Effect.orElseSucceed(() => false));
        if (directory) result.push(target);
      }
      return result;
    });
    const now = yield* Clock.currentTimeMillis;
    const reported = new Map<string, { path: string; reason: string }>();
    const report = Effect.fnUntraced(
      function* (worktreePath: string, scratch = false) {
        const key = pathKey(worktreePath);
        if (
          reported.has(key) ||
          referenced.has(key) ||
          referencedAncestors.has(key) ||
          projectRoots.some((root) => pathKey(root) === key || inside(worktreePath, root))
        )
          return;
        const modified = Option.getOrNull((yield* fs.stat(worktreePath)).mtime);
        if (modified !== null && modified.getTime() > now - ORPHAN_WORKTREE_GRACE_MS) return;
        const gitPath = path.join(worktreePath, ".git");
        const linked = (yield* fs.exists(gitPath)) && (yield* isLinkedWorktree(worktreePath));
        reported.set(key, {
          path: worktreePath,
          reason: linked
            ? "No thread uses this worktree"
            : scratch
              ? "No thread uses this folder"
              : "No thread uses this folder, and it isn't a git worktree",
        });
      },
      Effect.orElseSucceed(() => undefined),
    );
    // Git runs with safe.bareRepository=explicit, so a project without a `.git` entry at its
    // root or any ancestor cannot list worktrees and only records not_a_repository failures.
    const gitRepositoryRoot = Effect.fnUntraced(function* (root: string) {
      let current = path.resolve(root);
      while (true) {
        if (yield* fs.exists(path.join(current, ".git")).pipe(Effect.orElseSucceed(() => false))) {
          return current;
        }
        const parent = path.dirname(current);
        if (parent === current) return null;
        current = parent;
      }
    });
    // Linked worktrees can sit deeper inside a plain folder, like <repository>/replay/<n>. Ask
    // the projects' Git for them rather than walking folders that may hold large non-git trees.
    const steps: Array<
      { readonly target: string } | { readonly folder: string; readonly managedRoot: string }
    > = [];
    const plainFolders: string[] = [];
    for (const root of roots) {
      // Worktrees can be <root>/<repository>/<branch> or explicitly <root>/<name>.
      for (const projectDirectory of yield* directories(root, root)) {
        yield* Effect.gen(function* () {
          if (referenced.has(pathKey(projectDirectory))) return;
          const gitPath = path.join(projectDirectory, ".git");
          if (yield* fs.exists(gitPath)) {
            if (yield* isLinkedWorktree(projectDirectory)) steps.push({ target: projectDirectory });
            return;
          }
          for (const folder of yield* directories(projectDirectory, root)) {
            if (yield* fs.exists(path.join(folder, ".git"))) {
              steps.push({ target: folder });
              continue;
            }
            plainFolders.push(folder);
            steps.push({ folder, managedRoot: root });
          }
        }).pipe(Effect.orElseSucceed(() => undefined));
      }
    }
    // Only registrations inside a plain folder can matter, so Git probes just those.
    let registered: ReadonlyArray<string> = [];
    if (plainFolders.length > 0) {
      const gitRoots = new Map<string, string>();
      for (const { realPath } of resolvedProjects) {
        const gitRoot = yield* gitRepositoryRoot(realPath);
        if (gitRoot === null) continue;
        const key = pathKey(gitRoot);
        if (!gitRoots.has(key)) gitRoots.set(key, realPath);
      }
      const inPlainFolder = (worktree: string) =>
        plainFolders.some((folder) => inside(folder, worktree));
      registered = (yield* Effect.forEach(gitRoots.values(), (root) => {
        const paths = registeredByRoot.get(pathKey(root));
        return paths === undefined
          ? git
              .listWorktreePaths(root, inPlainFolder)
              .pipe(Effect.orElseSucceed((): string[] => []))
          : Effect.succeed(paths.filter(inPlainFolder));
      })).flat();
    }
    for (const step of steps) {
      if ("target" in step) {
        yield* report(step.target);
        continue;
      }
      // Locked registrations outlive their directory, whose path may since hold something else.
      const nested = yield* Effect.filter(
        registered.filter(
          (worktree) => inside(step.folder, worktree) && !inProject(worktree, step.managedRoot),
        ),
        (worktree) =>
          Effect.gen(function* () {
            if (pathKey(yield* fs.realPath(worktree)) !== pathKey(worktree)) return false;
            return yield* isLinkedWorktree(worktree);
          }).pipe(Effect.orElseSucceed(() => false)),
      );
      for (const target of nested.length > 0 ? nested : [step.folder]) yield* report(target);
    }
    if (scratchRoot !== null)
      for (const folder of yield* directories(scratchRoot, null)) yield* report(folder, true);

    // Discovery runs git probes, so the measurement budget starts after it.
    const measurementDeadline = (yield* Clock.currentTimeMillis) + 30_000;
    // Give the first new folder a full walk so every sweep can make progress.
    let firstMeasurement = true;
    const refresh = trigger === "manual" ? [...orphanSizes] : [];
    for (const [key, { path }] of reported) {
      if (orphanSizes.has(key)) continue;
      const remaining = measurementDeadline - (yield* Clock.currentTimeMillis);
      if (!firstMeasurement && remaining <= 0) break;
      const measured = yield* firstMeasurement
        ? measureWorktreeBounded(path).pipe(Effect.asSome)
        : measureWorktree(path).pipe(Effect.timeoutOption(remaining));
      firstMeasurement = false;
      if (Option.isSome(measured)) orphanSizes.set(key, measured.value.bytes);
    }
    for (const [key, bytes] of refresh) {
      const orphan = reported.get(key);
      if (orphan === undefined || bytes === null) continue;
      const remaining = measurementDeadline - (yield* Clock.currentTimeMillis);
      if (remaining <= 0) break;
      const measured = yield* measureWorktree(orphan.path).pipe(Effect.timeoutOption(remaining));
      // A slow or failed refresh moves to the end too, so it cannot starve the next orphan.
      orphanSizes.delete(key);
      orphanSizes.set(key, Option.getOrUndefined(measured)?.bytes ?? bytes);
    }
    for (const [key, orphan] of reported) {
      entries.push({
        ...orphan,
        kind: "worktree",
        outcome: "kept",
        projectPath: null,
        threadId: null,
        threadTitle: null,
        bytes: orphanSizes.get(key) ?? null,
        files: null,
      });
    }
    for (const key of orphanSizes.keys()) {
      if (!reported.has(key)) orphanSizes.delete(key);
    }
  });

  // Reftable repositories store a single stopped pick or revert as a ref, with no file.
  const pausedOperationRef = Effect.fn("StorageCleanup.pausedOperationRef")(function* (
    cwd: string,
    repositoryArgs: ReadonlyArray<string> = [],
  ) {
    for (const ref of ["CHERRY_PICK_HEAD", "REVERT_HEAD"]) {
      const result = yield* git.execute({
        operation: "StorageCleanup.pausedOperationRef",
        cwd,
        args: [...repositoryArgs, "show-ref", "--exists", ref],
        allowNonZeroExit: true,
      });
      // Exit code 2 means the ref is missing. Keep the worktree on any other failure.
      if (result.exitCode !== 2) return true;
    }
    return false;
  });

  // Use two small Git reads: statusDetailsLocal also diffs and counts for every worktree.
  // Task-folder checkouts pass undefined to accept any branch: no thread branch follows them,
  // and removal keeps branches. "detached" is a detached HEAD on no branch, which only a merged
  // pull request can hold: `mergedHead` is the commit one was found to hold.
  const branchChanged = Effect.fn("StorageCleanup.branchChanged")(function* (
    cwd: string,
    branch: string | null | undefined,
    mergedHead?: string,
  ) {
    const failure = (detail: string) =>
      new GitCommandError({
        operation: "StorageCleanup.branchChanged",
        command: "git",
        cwd,
        detail,
      });
    // Return null for missing/non-repository cwd; force untranslated git diagnostics for matching.
    const read = Effect.fnUntraced(function* (args: string[], allowedExitCode?: number) {
      const result = yield* git
        .execute({
          operation: "StorageCleanup.branchChanged",
          cwd,
          args,
          env: { LC_ALL: "C" },
          allowNonZeroExit: true,
        })
        .pipe(
          Effect.catch((error) =>
            Effect.flatMap(fs.exists(cwd), (exists) =>
              exists ? Effect.fail(error) : Effect.succeed(null),
            ),
          ),
        );
      if (result === null) return null;
      if (result.exitCode === 0 || result.exitCode === allowedExitCode) return result;
      if (isNonRepositoryGitStderr(result.stderr)) return null;
      return yield* failure(
        result.stderr.trim().split(/\r?\n/)[0]?.slice(0, 1000) || "command failed",
      );
    });
    const paths = yield* read([
      "rev-parse",
      "--git-path",
      "index",
      "--git-path",
      "reftable",
      ...PAUSED_OPERATION_STATES.flatMap((name) => ["--git-path", name]),
    ]);
    if (paths === null) return true;
    const [index, reftable, ...states] = paths.stdout.trimEnd().split(/\r?\n/);
    if (!index || !reftable || states.length !== PAUSED_OPERATION_STATES.length) return true;
    if (yield* fs.exists(`${path.resolve(cwd, index)}.lock`))
      return yield* failure(
        "Git index is locked. Status will resume when the index lock is removed.",
      );
    for (const state of states) {
      if (yield* fs.exists(path.resolve(cwd, state))) return true;
    }
    if ((yield* fs.exists(path.resolve(cwd, reftable))) && (yield* pausedOperationRef(cwd)))
      return true;
    // Detached HEAD exits 1; full refs avoid shortening when a tag shares the branch name.
    const head = yield* read(["symbolic-ref", "--quiet", "HEAD"], 1);
    if (head === null) return true;
    // Removal keeps branches but drops a detached HEAD, so only commits held elsewhere are safe.
    if (head.exitCode !== 0) {
      const unreachable = yield* read([
        "rev-list",
        "--max-count=1",
        "HEAD",
        "--not",
        "--branches",
        "--remotes",
      ]);
      if (unreachable === null) return true;
      // The first commit listed is HEAD itself: a reachable HEAD has no unreachable ancestor.
      const detachedHead = unreachable.stdout.trim();
      return detachedHead !== "" && detachedHead !== mergedHead && "detached";
    }
    const ref = trimAsciiWhitespace(head.stdout);
    const name = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : null;
    if (branch !== undefined && name !== branch) return true;
    // A deleted branch ref leaves HEAD unborn: nothing can resolve its commit.
    const born = yield* read(["rev-parse", "--verify", "--quiet", ref], 1);
    if (born === null) return true;
    return born.exitCode === 0 ? false : "unborn";
  });

  // Nothing watches an idle worktree, so its threads still record the branch it left.
  // Record the checked-out one so the next sweep can apply the rules to it.
  const followBranch = Effect.fn("StorageCleanup.followBranch")(
    function* (worktreePath: string) {
      const cwd = yield* fs.realPath(worktreePath);
      const protectedReason = yield* savedWorkspaceProtection(cwd);
      if (protectedReason !== null) return protectedReason;
      yield* reconcileBranch({ cwd, refName: yield* gitWorkflow.currentBranch(cwd) });
      return null;
    },
    (effect, worktreePath) =>
      withWorkspaceLease(worktreePath, effect).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Failed to reconcile worktree branch", {
            cwd: worktreePath,
            cause,
          }).pipe(Effect.as(null)),
        ),
      ),
  );

  type Gitlink = { readonly repository: string; readonly file: string };

  // Git status and non-forced worktree removal both skip assume-unchanged and skip-worktree files.
  const hiddenTrackedChange = Effect.fn("StorageCleanup.hiddenTrackedChange")(function* (
    cwd: string,
    gitlinks?: Gitlink[],
  ) {
    const inspect = (args: string[], stdin?: string) =>
      git.execute({
        operation: "StorageCleanup.hiddenTrackedChanges",
        cwd,
        args,
        ...(stdin === undefined ? {} : { stdin }),
        maxOutputBytes: 1024 * 1024,
      });
    const sparse = yield* inspect([
      "config",
      "--type=bool",
      "--default=false",
      "core.sparseCheckout",
    ]);
    // Sparse checkouts flag every file outside the cone; Git 2.37+ unflags those it finds on disk.
    const hiddenTag = sparse.stdout.trim() === "true" ? /^[a-z]$/ : /^(?:S|[a-z])$/;
    const flagged: Array<{ readonly mode: string; readonly id: string; readonly file: string }> =
      [];
    let overflow: string | null = null;
    yield* git.execute({
      operation: "StorageCleanup.hiddenTrackedChanges",
      cwd,
      args: ["-c", "core.quotePath=false", "ls-files", "-s", "-v"],
      maxOutputBytes: 64 * 1024,
      appendTruncationMarker: true,
      keepLineCallbacksAfterTruncation: true,
      progress: {
        onStdoutLine: (line) =>
          Effect.sync(() => {
            const match = /^(\S) (\d+) ([0-9a-f]+) \d\t(.*)$/s.exec(line);
            if (match === null) return;
            if (match[2] === "160000") {
              if (!gitlinks) return;
              const file = match[4]!;
              if (gitlinks.length >= 10_000) overflow = "submodule inspection exceeded the limit";
              else
                gitlinks.push({
                  repository: cwd,
                  file: file.startsWith('"') ? unquoteGitPatchPath(file) : file,
                });
              return;
            }
            if (!hiddenTag.test(match[1]!)) return;
            if (flagged.length < 10_000)
              flagged.push({ mode: match[2]!, id: match[3]!, file: match[4]! });
            else overflow = "hidden tracked files exceed the inspection limit";
          }),
      },
    });
    if (overflow !== null) return overflow;
    const reason = (file: string) => `has uncommitted changes hidden from git status (${file})`;
    // Quoted names (control characters, quotes, backslashes) and names that are not valid UTF-8
    // decode to text that is not the path on disk.
    const unreadable = flagged.find(({ file }) => file.startsWith('"') || file.includes("\uFFFD"));
    if (unreadable !== undefined) return reason(unreadable.file);
    const onDisk = yield* Effect.forEach(
      flagged,
      (entry) => {
        const file = path.join(cwd, entry.file);
        return fs.readLink(file).pipe(
          Effect.map((target) => ({ ...entry, type: "SymbolicLink", target })),
          Effect.catchIf(
            (error) => errorCode(error) === "EINVAL",
            () => fs.stat(file).pipe(Effect.map((info) => ({ ...entry, type: info.type }))),
          ),
          Effect.catchIf(
            (error) => errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR",
            () => Effect.succeed(null),
          ),
        );
      },
      { concurrency: 16 },
    );
    const files: Array<{ readonly id: string; readonly file: string }> = [];
    // Without core.symlinks a tracked link is a regular file holding its target, compared unfiltered.
    const linkFiles: typeof files = [];
    for (const entry of onDisk) {
      if (entry === null) continue;
      if (entry.type === "File") (entry.mode === "120000" ? linkFiles : files).push(entry);
      else if (!("target" in entry) || entry.mode !== "120000") return reason(entry.file);
      // Hashing a link's path would hash the file it points to.
      else if (
        (yield* inspect(["hash-object", "--stdin"], entry.target)).stdout.trim() !== entry.id
      )
        return reason(entry.file);
    }
    const hashPaths = (entries: ReadonlyArray<{ readonly file: string }>, flags: string[]) =>
      entries.length === 0
        ? Effect.succeed([])
        : inspect(
            ["hash-object", ...flags, "--stdin-paths"],
            entries.map(({ file }) => `${file}\n`).join(""),
          ).pipe(Effect.map((result) => result.stdout.split("\n")));
    const worktreeIds = yield* hashPaths(files, []);
    const linkIds = yield* hashPaths(linkFiles, ["--no-filters"]);
    const changed =
      files.find(({ id }, i) => worktreeIds[i] !== id) ??
      linkFiles.find(({ id }, i) => linkIds[i] !== id);
    return changed === undefined ? null : reason(changed.file);
  });

  // A worktree can outlive its project moving to another clone. Git removes a
  // worktree through the repository that registered it, not through the
  // project's current checkout, so resolve the owning repository first.
  const worktreeRepository = Effect.fn("StorageCleanup.worktreeRepository")(function* (
    worktreePath: string,
  ) {
    const commonDir = yield* git.execute({
      operation: "StorageCleanup.worktreeRepository",
      cwd: worktreePath,
      args: ["rev-parse", "--git-common-dir"],
    });
    const resolved = path.resolve(worktreePath, commonDir.stdout.trim());
    return path.basename(resolved) === ".git" ? path.dirname(resolved) : resolved;
  });

  const cleanupHead = Effect.fn("StorageCleanup.cleanupHead")(function* (
    cwd: string,
    recordedBranch: string | null = null,
    allowDetachedMergeProof = false,
  ) {
    const paths = yield* git.execute({
      operation: "StorageCleanup.cleanupHead",
      cwd,
      args: [
        "rev-parse",
        "--git-path",
        "index",
        "--git-path",
        "reftable",
        ...PAUSED_OPERATION_STATES.flatMap((name) => ["--git-path", name]),
      ],
    });
    const [index, reftable, ...statePaths] = paths.stdout.trimEnd().split(/\r?\n/);
    if (
      paths.stdoutTruncated ||
      paths.stderrTruncated ||
      !index ||
      !reftable ||
      statePaths.length !== PAUSED_OPERATION_STATES.length
    )
      return null;
    if (yield* fs.exists(`${path.resolve(cwd, index)}.lock`))
      return yield* new GitCommandError({
        operation: "StorageCleanup.cleanupHead",
        command: "git",
        cwd,
        detail: "Git index is locked. Status will resume when the index lock is removed.",
      });
    for (const state of statePaths) {
      if (state === "" || (yield* fs.exists(path.resolve(cwd, state)))) return null;
    }
    if ((yield* fs.exists(path.resolve(cwd, reftable))) && (yield* pausedOperationRef(cwd)))
      return null;
    const ref = yield* git.execute({
      operation: "StorageCleanup.cleanupHead",
      cwd,
      args: ["symbolic-ref", "--quiet", "HEAD"],
      allowNonZeroExit: true,
    });
    const head = yield* git.execute({
      operation: "StorageCleanup.cleanupHead",
      cwd,
      args: ["rev-parse", "HEAD"],
      allowNonZeroExit: true,
    });
    const symbolicRef = trimAsciiWhitespace(ref.stdout);
    // An ambiguous HEAD can resolve successfully but cannot authorize removal.
    if (
      ref.stdoutTruncated ||
      ref.stderrTruncated ||
      head.stdoutTruncated ||
      head.stderrTruncated ||
      head.stderr.trim() !== "" ||
      (ref.exitCode !== 0 && ref.exitCode !== 1) ||
      head.exitCode !== 0 ||
      !/^[a-f0-9]{40,64}$/.test(head.stdout.trim()) ||
      (ref.exitCode === 0 && !symbolicRef.startsWith("refs/heads/"))
    )
      return null;
    const commitSha = head.stdout.trim();
    const detached = ref.exitCode === 1;
    if (!detached) {
      const branch = symbolicRef.slice("refs/heads/".length);
      return { branch: branch.startsWith("(") ? null : branch, commitSha, detached };
    }

    const unreachable = yield* git.execute({
      operation: "StorageCleanup.cleanupHead",
      cwd,
      args: ["rev-list", "--max-count=1", commitSha, "--not", "--branches", "--remotes"],
    });
    if (
      unreachable.stdoutTruncated ||
      unreachable.stderrTruncated ||
      (unreachable.stdout.trim() && !allowDetachedMergeProof)
    )
      return null;

    // An owner can resume at the same commit when its saved branch still points here.
    if (recordedBranch !== null && !recordedBranch.startsWith("(")) {
      const saved = yield* git.execute({
        operation: "StorageCleanup.cleanupHead",
        cwd,
        args: ["rev-parse", "--verify", `refs/heads/${recordedBranch}`],
        allowNonZeroExit: true,
      });
      if (
        saved.exitCode === 0 &&
        !saved.stdoutTruncated &&
        !saved.stderrTruncated &&
        saved.stderr.trim() === "" &&
        saved.stdout.trim() === commitSha
      )
        return { branch: recordedBranch, commitSha, detached };
    }
    return { branch: null, commitSha, detached };
  });

  // A stale record is disposable only when no old local ref survives and an
  // existing remote-tracking ref contains this exact HEAD. Never fetch for proof.
  const staleBranchesSafe = Effect.fn("StorageCleanup.staleBranchesSafe")(function* (
    cwd: string,
    recorded: ReadonlyArray<string | null>,
    head: { branch: string | null; commitSha: string },
    clean = false,
    mergedHead?: string,
  ) {
    if (head.branch !== null && recorded.every((branch) => branch === head.branch)) return true;
    const stale = [
      ...new Set(
        recorded.filter((branch): branch is string => branch !== null && branch !== head.branch),
      ),
    ];
    const read = (args: string[]) =>
      git.execute({
        operation: "StorageCleanup.staleBranches",
        cwd,
        args,
        maxOutputBytes: 64 * 1024,
      });
    if (!clean) {
      const status = yield* read([
        "status",
        "--porcelain=v1",
        "-z",
        "--ignore-submodules=none",
        "--untracked-files=all",
      ]);
      if (
        status.exitCode !== 0 ||
        status.stdoutTruncated ||
        status.stderrTruncated ||
        status.stdout !== ""
      )
        return false;
    }
    if (stale.length > 0) {
      const refs = yield* read([
        "for-each-ref",
        "--format=%(refname)",
        ...stale.map((branch) => `refs/heads/${branch}`),
      ]);
      if (
        refs.exitCode !== 0 ||
        refs.stdoutTruncated ||
        refs.stderrTruncated ||
        refs.stdout
          .split(/\r?\n/)
          .some((ref) => stale.some((branch) => ref === `refs/heads/${branch}`))
      )
        return false;
    }
    if (mergedHead === head.commitSha) return true;
    const remote = yield* read([
      "for-each-ref",
      "--contains",
      head.commitSha,
      "--count=1",
      "--format=%(refname)",
      "refs/remotes",
    ]);
    return (
      remote.exitCode === 0 &&
      !remote.stdoutTruncated &&
      !remote.stderrTruncated &&
      remote.stdout.trim().startsWith("refs/remotes/")
    );
  });

  const localChangesReason = Effect.fn("StorageCleanup.localChangesReason")(function* (
    cwd: string,
    worktreeRoot = cwd,
    /** Paths of checkouts inspected on their own; a gitlink there may differ only on disk. */
    nestedCheckouts: ReadonlySet<string> = new Set(),
    phase: "teardown" | "remove" = "remove",
    /** Reuse the streamed index listing when submodule inspection follows. */
    gitlinks?: Gitlink[],
  ) {
    if (generatedBuildReviewProtection(cwd)) return "reviewed build content protects this worktree";
    const status = yield* git.execute({
      operation: "StorageCleanup.localChanges",
      cwd,
      args: ["status", "--porcelain=v1", "-z", "--ignore-submodules=none", "--untracked-files=all"],
      maxOutputBytes: 64 * 1024,
      appendTruncationMarker: true,
    });
    if (status.stdoutTruncated) return "local files exceed the inspection limit";
    const records = status.stdout.split("\0").filter(Boolean);
    let count = 0;
    for (let i = 0; i < records.length; i++) {
      const record = records[i]!;
      if (record[0] === " " && nestedCheckouts.has(record.slice(3))) continue;
      count++;
      if (/^[RC]|^.[RC]/.test(record)) i++;
    }
    if (count > 0) return `has uncommitted changes (${count} ${count === 1 ? "file" : "files"})`;
    const hidden = yield* hiddenTrackedChange(cwd, gitlinks);
    if (hidden !== null) return hidden;
    // Only the ignored roots recognized by the cleanup policy may be discarded.
    const relativeCwd = path.relative(worktreeRoot, cwd);
    const separateCheckouts = phase === "teardown" ? [...nestedCheckouts] : [];
    const file = yield* Effect.scoped(
      Effect.gen(function* () {
        const found = yield* Deferred.make<string | null, GitCommandError>();
        const fiber = yield* git
          .execute({
            operation: "StorageCleanup.ignoredFiles",
            cwd,
            // Matching reports the ignored root itself, even below untracked parent folders.
            args: [
              "-c",
              "core.quotePath=false",
              "status",
              "--porcelain=v1",
              "--ignore-submodules=all",
              "--untracked-files=normal",
              "--ignored=matching",
            ],
            maxOutputBytes: 64 * 1024,
            appendTruncationMarker: true,
            keepLineCallbacksAfterTruncation: true,
            progress: {
              // Untraced because Git can return many ignored entries for one scan.
              onStdoutLine: Effect.fnUntraced(function* (line: string) {
                if (!line.startsWith("!! ")) return;
                const token = line.slice(3);
                const entry = token.startsWith('"') ? unquoteGitPatchPath(token) : token;
                if (entry === "") return;
                if (!entry.includes("\uFFFD")) {
                  // Teardown inspects each nested checkout separately. Removal must
                  // account for files that later appear under the same path.
                  if (separateCheckouts.some((checkout) => entry.startsWith(checkout + "/")))
                    return;
                  // Submodule .t3 folders are outside the worktree's seeded development state.
                  const relativePath = relativeCwd === "" ? entry : `${relativeCwd}/${entry}`;
                  if (isRegenerableIgnoredPath(relativePath)) return;
                  if (
                    yield* isDisposableFinderMetadata(path.join(cwd, entry)).pipe(
                      Effect.provideService(FileSystem.FileSystem, fs),
                      Effect.provideService(Path.Path, path),
                    )
                  )
                    return;
                }
                yield* Deferred.succeed(found, entry);
              }),
            },
          })
          .pipe(
            Effect.onExit((exit) =>
              Exit.isSuccess(exit)
                ? Deferred.succeed(found, null)
                : Deferred.failCause(found, exit.cause),
            ),
            Effect.forkScoped,
          );
        const firstIgnored = yield* Deferred.await(found);
        yield* Fiber.interrupt(fiber);
        return firstIgnored;
      }),
    );
    return file === null ? null : `has ignored files (${file})`;
  });

  // Git removes a worktree whose nested checkout's gitlink is gone only with force. Force only
  // then: status cannot see files inside any other gitlink directory.
  const nestedGitlinksOnly = Effect.fn("StorageCleanup.nestedGitlinksOnly")(function* (
    cwd: string,
    nestedCheckouts: ReadonlySet<string>,
  ) {
    if (nestedCheckouts.size === 0) return false;
    const index = yield* git.execute({
      operation: "StorageCleanup.nestedGitlinks",
      cwd,
      args: ["ls-files", "--stage", "-z"],
      maxOutputBytes: 16 * 1024 * 1024,
      appendTruncationMarker: true,
    });
    if (index.stdoutTruncated) return false;
    let nested = false;
    for (const entry of index.stdout.split("\0")) {
      if (!entry.startsWith("160000 ")) continue;
      const file = entry.slice(entry.indexOf("\t") + 1);
      if (nestedCheckouts.has(file)) nested = true;
      else if (yield* fs.exists(path.join(cwd, file))) return false;
    }
    return nested;
  });

  const submoduleRemoval = Effect.fn("StorageCleanup.submoduleRemoval")(
    function* (cwd: string, gitlinks: Gitlink[], nestedCheckouts?: ReadonlySet<string>) {
      const inspect = (args: string[]) =>
        git.execute({
          operation: "StorageCleanup.submodules",
          cwd,
          args,
          maxOutputBytes: 64 * 1024,
          appendTruncationMarker: true,
        });
      const admin = yield* inspect(["rev-parse", "--absolute-git-dir"]);
      if (admin.stdoutTruncated || admin.stderrTruncated)
        return { force: false, reason: "submodule inspection exceeded the limit" };
      const modules = path.join(admin.stdout.replace(/\n$/, ""), "modules");
      const stored = yield* fs.exists(modules);
      let paths: string[] = [];
      if (stored || (yield* fs.exists(path.join(cwd, ".gitmodules")))) {
        const populated = yield* inspect([
          "submodule",
          "foreach",
          "--recursive",
          "--quiet",
          'printf "%s\\0" "$toplevel/$sm_path"',
        ]);
        if (populated.stdoutTruncated || populated.stderrTruncated)
          return { force: false, reason: "submodule inspection exceeded the limit" };
        paths = populated.stdout.split("\0").filter(Boolean);
      } else if (gitlinks.length === 0) {
        return { force: false, reason: null };
      }
      const pending = [modules];
      for (const submodule of paths) {
        const directory = yield* inspect(["-C", submodule, "rev-parse", "--absolute-git-dir"]);
        if (directory.stdoutTruncated || directory.stderrTruncated)
          return { force: false, reason: "submodule inspection exceeded the limit" };
        pending.push(directory.stdout.replace(/\n$/, ""));
      }
      const visited = new Set<string>();
      while (pending.length > 0) {
        const directory = pending.pop()!;
        if (!(yield* fs.exists(directory))) continue;
        const canonical = yield* fs.realPath(directory);
        if (visited.has(canonical)) continue;
        visited.add(canonical);
        if (visited.size > 10_000)
          return { force: false, reason: "submodule inspection exceeded the limit" };
        if ((yield* fs.stat(directory)).type !== "Directory")
          return { force: false, reason: "submodule repository could not be inspected" };
        if (yield* fs.exists(path.join(directory, "HEAD"))) {
          const unpushed = yield* inspect([
            "--git-dir",
            directory,
            "--work-tree",
            cwd,
            "rev-list",
            "--max-count=1",
            "HEAD",
            // Checkpoint refs hold workspace snapshots, not commits a user could lose.
            "--exclude=refs/t3/*",
            "--all",
            "--reflog",
            "--not",
            "--remotes",
          ]);
          if (unpushed.stdoutTruncated || unpushed.stderrTruncated)
            return { force: false, reason: "submodule inspection exceeded the limit" };
          if (unpushed.stdout.trim() !== "")
            return { force: false, reason: "submodule has commits not on a remote-tracking ref" };
          for (const state of PAUSED_OPERATION_STATES) {
            if (yield* fs.exists(path.join(directory, state)))
              return { force: false, reason: "submodule has a git operation in progress" };
          }
          if (
            (yield* fs.exists(path.join(directory, "reftable"))) &&
            (yield* pausedOperationRef(cwd, ["--git-dir", directory, "--work-tree", cwd]))
          )
            return { force: false, reason: "submodule has a git operation in progress" };
          pending.push(path.join(directory, "modules"));
        } else {
          for (const name of yield* fs.readDirectory(directory))
            pending.push(path.join(directory, name));
        }
      }
      // Check files after walking stored history to shorten the gap before forced removal.
      for (const submodule of paths) {
        const changes = yield* localChangesReason(submodule, cwd, undefined, "remove", gitlinks);
        if (changes !== null) return { force: false, reason: `submodule ${changes}` };
      }
      const force = stored || paths.length > 0;
      if (gitlinks.length > 0) {
        const root = yield* fs.realPath(cwd);
        // Status and foreach omit files in gitlinks that were never initialized or were deinitialized.
        const populatedPaths = new Set(paths.map(pathKey));
        const unchecked: string[] = [];
        for (const { repository, file } of gitlinks) {
          const submodule = path.resolve(repository === cwd ? root : repository, file);
          if (file.includes("\uFFFD") || !inside(root, submodule))
            return { force: false, reason: "submodules could not be inspected" };
          if (repository === cwd && nestedCheckouts?.has(file)) continue;
          if (!populatedPaths.has(pathKey(submodule)) && (yield* fs.exists(submodule)))
            unchecked.push(submodule);
        }
        let inspected = unchecked.length;
        while (unchecked.length > 0) {
          if (inspected > 10_000)
            return { force: false, reason: "submodule inspection exceeded the limit" };
          const target = unchecked.pop()!;
          if (
            (yield* fs.realPath(target)) !== path.resolve(target) ||
            (yield* fs.stat(target)).type !== "Directory"
          )
            return { force: false, reason: "submodule has local files" };
          const names = yield* fs.readDirectory(target);
          inspected += names.length;
          for (const name of names) unchecked.push(path.join(target, name));
        }
      }
      return { force, reason: null };
    },
    Effect.orElseSucceed(() => ({ force: false, reason: "submodules could not be inspected" })),
  );

  const cleanupGit = Effect.fn("StorageCleanup.cleanupGit")(function* (
    args: ReadonlyArray<string>,
    cwd: string,
  ) {
    const result = yield* git.execute({
      operation: "StorageCleanup.cleanupGit",
      cwd,
      args,
      allowNonZeroExit: true,
      timeoutMs: WORKTREE_REMOVE_TIMEOUT_MS,
      appendTruncationMarker: true,
    });
    if (result.exitCode !== 0)
      return yield* new GitCommandError({
        operation: "StorageCleanup.cleanupGit",
        command: "git worktree remove",
        cwd,
        detail: result.stderr.trim().split(/\r?\n/)[0]?.slice(0, 1000) || "command failed",
      });
  });

  // Git deletes a checkout before its metadata under `<repository>/.git/worktrees`. When the
  // metadata then cannot be deleted, no checkout is left for a sweep to find and Git may no longer
  // list the worktree, so the leftover is written down here and retried until it is gone.
  const leftoversPath = path.join(config.stateDir, "storage-cleanup-leftovers.json");
  // Only a missing file is empty: an unreadable one may hold records a write would replace.
  const readLeftovers = fs.readFileString(leftoversPath).pipe(
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed("[]")),
    Effect.flatMap(decodeWorktreeLeftovers),
  );
  const writeLeftovers = (
    leftovers: ReadonlyArray<{
      readonly adminDir: string;
      readonly entry: StorageCleanupReportEntry;
    }>,
  ) =>
    leftovers.length === 0
      ? fs.remove(leftoversPath, { force: true })
      : writeFileStringAtomically({
          filePath: leftoversPath,
          contents: `${JSON.stringify(leftovers, null, 2)}\n`,
        });
  const worktreeAdminDir = Effect.fn("StorageCleanup.worktreeAdminDir")(function* (
    worktreePath: string,
  ) {
    const gitDir = yield* git.execute({
      operation: "StorageCleanup.worktreeAdminDir",
      cwd: worktreePath,
      args: ["rev-parse", "--absolute-git-dir"],
    });
    return gitDir.stdout.trim();
  });
  const noteLeftover = Effect.fn("StorageCleanup.noteLeftover")(
    function* (adminDir: string, entry: StorageCleanupReportEntry) {
      if (entry.path === null || path.basename(path.dirname(adminDir)) !== "worktrees") return;
      // A removal Git refused keeps its checkout, and the next sweep looks at it again.
      if (yield* fs.exists(entry.path).pipe(Effect.orElseSucceed(() => true))) return;
      if (!(yield* fs.exists(adminDir).pipe(Effect.orElseSucceed(() => true)))) return;
      const others = (yield* readLeftovers).filter((leftover) => leftover.adminDir !== adminDir);
      yield* writeLeftovers([...others, { adminDir, entry }]);
    },
    Effect.catch((error) =>
      Effect.logWarning("storage cleanup could not record leftover git metadata", { error }),
    ),
  );
  const removeLeftover = Effect.fn("StorageCleanup.removeLeftover")(function* (adminDir: string) {
    // Pruning by hand frees the name, and a worktree recreated since may have taken it.
    const gitFile = yield* fs.readFileString(path.join(adminDir, "gitdir")).pipe(
      Effect.map((gitdir) => path.resolve(adminDir, gitdir.trim())),
      Effect.option,
    );
    if (Option.isSome(gitFile) && (yield* fs.exists(gitFile.value))) {
      const current = yield* worktreeAdminDir(path.dirname(gitFile.value));
      if ((yield* fs.realPath(current)) === (yield* fs.realPath(adminDir))) return false;
    }
    yield* fs.remove(adminDir, { recursive: true });
    return true;
  });
  const retryLeftovers = Effect.fn("StorageCleanup.retryLeftovers")(function* (
    entries: StorageCleanupReportEntry[],
  ) {
    const leftovers = yield* readLeftovers;
    const remaining: Array<(typeof leftovers)[number]> = [];
    for (const leftover of leftovers) {
      const { adminDir, entry } = leftover;
      if (!(yield* fs.exists(adminDir).pipe(Effect.orElseSucceed(() => true)))) continue;
      const failure = yield* removeLeftover(adminDir).pipe(
        Effect.map((removed) => {
          if (removed)
            entries.push({
              ...entry,
              outcome: "removed",
              reason: "Deleted git metadata an earlier cleanup left behind",
            });
          return null;
        }),
        Effect.catch((error) => Effect.succeed(error)),
      );
      if (failure === null) continue;
      remaining.push(leftover);
      entries.push({
        ...entry,
        outcome: "failed",
        reason: `Git metadata at ${adminDir} could not be deleted: ${cleanupFailureReason(failure)}`,
      });
      yield* Effect.logWarning("storage cleanup failed for leftover git metadata", {
        threadId: entry.threadId,
        error: failure,
      });
    }
    if (remaining.length !== leftovers.length)
      yield* writeLeftovers(remaining).pipe(
        Effect.catch((error) =>
          Effect.logWarning("storage cleanup could not update leftover git metadata", { error }),
        ),
      );
  });

  const dependencyCleanupEnabled = (rules: WorktreeCleanupRules) =>
    rules.worktreeDependenciesAfterDays !== null;

  const managedRoots = Effect.fn("StorageCleanup.managedRoots")(function* (
    settings: ServerSettings,
  ) {
    const roots: Array<string> = [];
    // A git worktree's dev home is seeded from real data, so its threads and any
    // copied settings can point at the developer's real worktrees.
    const isWorktreeDevHome =
      (yield* resolveWorktreeT3Home(config.baseDir).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      )) === path.resolve(config.baseDir);
    for (const directory of isWorktreeDevHome
      ? [config.worktreesDir]
      : managedWorktreesDirectories(
          settings,
          config.worktreesDir,
          path,
          yield* HostProcess.HomeDirectory,
        )) {
      const root = yield* fs.exists(directory).pipe(
        Effect.flatMap((exists) => (exists ? fs.realPath(directory) : Effect.succeed(null))),
        Effect.orElseSucceed(() => null),
      );
      if (root !== null && !isFilesystemRoot(root, path)) roots.push(root);
    }
    return roots;
  });

  const readApplicationSequence = Effect.fn("StorageCleanup.readApplicationSequence")(function* () {
    const rows = yield* sql<{ sequence: number }>`
        SELECT COALESCE(MAX(sequence), 0) AS sequence FROM orchestration_events
      `;
    return rows[0]!.sequence;
  });

  const ownershipChangedSince = Effect.fn("StorageCleanup.ownershipChangedSince")(function* (
    sequence: number,
    scope?: OwnershipScope,
  ) {
    if (scope !== undefined) {
      // Visit receipts and PR link events cannot change ownership and carry no
      // checkout fields. Keep all observed ownership transitions from the other
      // events, including a new owner that moves away before the final check.
      const rows = yield* sql<{
        kind: string;
        id: string;
        worktreePath: string | null;
        projectId: string | null;
        branch: string | null;
        pathType: string | null;
        branchType: string | null;
      }>`
        SELECT DISTINCT aggregate_kind AS kind, stream_id AS id,
          CASE WHEN aggregate_kind = 'thread' THEN json_extract(payload_json, '$.worktreePath') END AS "worktreePath",
          CASE WHEN aggregate_kind = 'thread' THEN json_extract(payload_json, '$.projectId') END AS "projectId",
          CASE WHEN aggregate_kind = 'thread' THEN json_extract(payload_json, '$.branch') END AS branch,
          CASE WHEN aggregate_kind = 'thread' THEN json_type(payload_json, '$.worktreePath') END AS "pathType",
          CASE WHEN aggregate_kind = 'thread' THEN json_type(payload_json, '$.branch') END AS "branchType"
        FROM orchestration_events
        WHERE sequence > ${sequence}
          AND (aggregate_kind = 'project' OR event_type LIKE 'thread.%')
          AND event_type NOT IN ('thread.pull-request-link-updated', 'thread.visit-recorded')
        LIMIT 1001
      `;
      if (rows.length > 1000) return true;
      if (rows.some((row) => row.kind === "project")) {
        const current = yield* projectStore.listShells();
        // Structural project changes can introduce a competing repository
        // mapping even when the new root is elsewhere. Cosmetic edits cannot.
        if (
          current.length !== scope.projects.length ||
          current.some((project) => {
            const initial = scope.projects.find((entry) => entry.id === project.id);
            return (
              initial === undefined ||
              path.resolve(initial.workspaceRoot) !== path.resolve(project.workspaceRoot)
            );
          })
        )
          return true;
      }
      const initial = new Map(scope.threads.map((thread) => [String(thread.id), thread]));
      for (const row of rows) {
        if (row.kind !== "thread") continue;
        if (
          (row.pathType !== "text" && row.pathType !== "null") ||
          (row.branchType !== "text" && row.branchType !== "null") ||
          typeof row.projectId !== "string"
        )
          return true;
        const before = initial.get(row.id);
        if (
          before !== undefined &&
          before.worktreePath === row.worktreePath &&
          before.projectId === row.projectId &&
          before.branch === row.branch
        )
          continue;
        // Ownerless cleanup also requires that no thread history claims this
        // project/branch, even if that thread records a different checkout.
        if (
          row.branch !== null &&
          row.projectId === scope.projectId &&
          [scope.branch, ...(scope.branches ?? [])].includes(row.branch)
        )
          return true;
        for (const recordedPath of [before?.worktreePath, row.worktreePath]) {
          if (recordedPath == null) continue;
          const resolved = path.resolve(recordedPath);
          const canonical = yield* fs.realPath(resolved).pipe(
            Effect.catchIf(
              (error) =>
                error.cause instanceof Error &&
                "code" in error.cause &&
                error.cause.code === "ENOENT",
              () => Effect.succeed(resolved),
            ),
            Effect.orElseSucceed(() => null),
          );
          if (
            canonical === null ||
            canonical === scope.cwd ||
            inside(scope.cwd, canonical) ||
            inside(canonical, scope.cwd)
          )
            return true;
        }
      }
      return false;
    }
    // The informational orphan audit has no candidate-specific snapshot.
    const rows = yield* sql`
      SELECT 1 FROM orchestration_events
      WHERE sequence > ${sequence}
        AND (aggregate_kind = 'project' OR event_type LIKE 'thread.%')
      LIMIT 1
    `;
    return rows.length > 0;
  });

  const readDeletedDependencyCandidates = Effect.fn(
    "StorageCleanup.readDeletedDependencyCandidates",
  )(function* (threadId?: ThreadId) {
    const rows = yield* sql<{
      payload_json: string;
      workspaceRoot: string;
      latestEventAt: string | null;
    }>`
        SELECT t.payload_json, p.workspace_root AS "workspaceRoot",
          (SELECT MAX(e.occurred_at) FROM orchestration_events e
            WHERE e.aggregate_kind = 'thread' AND e.stream_id = t.thread_id
              AND e.application_event_version = 2) AS "latestEventAt"
        FROM orchestration_v2_projection_threads t
        JOIN projection_projects p ON p.project_id = t.project_id
        WHERE t.deleted_at IS NOT NULL
          ${threadId === undefined ? sql`` : sql`AND t.thread_id = ${threadId}`}
      `;
    return yield* Effect.forEach(rows, (row) =>
      decodeCleanupThread(row.payload_json).pipe(
        Effect.map((thread) => ({
          ...thread,
          workspaceRoot: row.workspaceRoot,
          dependencyActivityAt: storageCleanupDeletedActivityAt(thread, row.latestEventAt),
        })),
      ),
    );
  });

  const hasPendingWorkspaceWork = Effect.fn("StorageCleanup.hasPendingWorkspaceWork")(function* (
    threadId: ThreadId,
  ) {
    // Shells omit some delegated/background state, and deleted threads omit
    // the shell entirely. Check the durable records as well as live sessions.
    const rows = yield* sql`
        SELECT 1 FROM orchestration_v2_projection_runs
          WHERE thread_id = ${threadId} AND status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
        UNION ALL
        SELECT 1 FROM orchestration_v2_projection_subagents
          WHERE (thread_id = ${threadId} OR child_thread_id = ${threadId})
            AND status IN ('pending', 'running', 'waiting')
        UNION ALL
        SELECT 1 FROM orchestration_v2_projection_runtime_requests
          WHERE thread_id = ${threadId} AND status = 'pending'
        UNION ALL
        SELECT 1 FROM orchestration_v2_projection_provider_threads
          WHERE thread_id = ${threadId} AND (
            status = 'active' OR NOT json_valid(payload_json) OR
            CASE WHEN json_valid(payload_json)
              THEN json_array_length(payload_json, '$.pendingBackgroundTasks') > 0 ELSE 1 END
          )
        LIMIT 1
      `;
    return rows.length > 0;
  });

  const dependencyEstimates = new WeakMap<StorageCleanupReportEntry, number>();
  const cleanDisposableOutputs = Effect.fn("StorageCleanup.cleanDisposableOutputs")(function* (
    serverSettings: ServerSettings,
    now: number,
    entries: CleanupWorkingEntry[],
    resource: "dependencies" | "generated-builds",
    observationProcessPaths: Effect.Effect<ReadonlyArray<string> | null>,
    observationTargets: WorktreeConsumers.TargetObservation,
    review?: BuildReviewRequest,
    automaticWork?: AutomaticOutputWork,
  ) {
    yield* Effect.annotateCurrentSpan("storage_cleanup.resource", resource);
    const generatedBuilds = resource === "generated-builds";
    const protectionResource = generatedBuilds ? "worktree" : "dependencies";
    const protectionInventory = yield* Effect.cached(suspensionRegistry.snapshotWorktreeProtection);
    const readWorkspaceProtection = (workspacePath: string) =>
      savedWorkspaceProtection(workspacePath, protectionResource);
    // Screening can retain candidates. Removal checks still read current authority under the lease.
    const screenWorkspaceProtection =
      generatedBuilds && (review !== undefined || !automaticWork)
        ? readWorkspaceProtection
        : (workspacePath: string) =>
            protectionInventory.pipe(
              Effect.flatMap((protect) => protect(workspacePath, protectionResource)),
              Effect.orElseSucceed(() => unavailableWorkspaceAuthority),
            );
    const outputPath = (cwd: string) => (generatedBuilds ? cwd : path.join(cwd, "node_modules"));
    const outputExists = Effect.fnUntraced(function* (cwd: string) {
      const exists = yield* fs.exists(cwd).pipe(
        Effect.catchIf(
          (error) => errorCode(error) === "ENOTDIR",
          () => Effect.succeed(false),
        ),
      );
      if (!exists) return false;
      return generatedBuilds ? yield* builds.hasOutputs(cwd) : yield* fs.exists(outputPath(cwd));
    });
    let observationUnavailable = false;
    const processObservation = observationProcessPaths.pipe(
      Effect.tap((paths) =>
        Effect.sync(() => {
          observationUnavailable = paths === null;
        }),
      ),
    );
    const observe = Effect.fnUntraced(function* (
      input: { managedWorktreesRoot: string; repositoryRoot: string; worktreePath: string },
      time: number,
      used = false,
      persist = true,
      skipRecentWithinRetentionDays?: number,
      checkProtection: typeof readWorkspaceProtection = readWorkspaceProtection,
    ) {
      if (yield* checkProtection(input.worktreePath)) return null;
      if (generatedBuilds)
        return yield* builds.observe(
          buildInput(input),
          time,
          used,
          persist,
          processObservation,
          persist ? observationTargets : undefined,
        );
      return yield* dependencies.observe(
        input,
        time,
        used,
        persist,
        processObservation,
        persist ? observationTargets : undefined,
        skipRecentWithinRetentionDays,
      );
    });
    const unrecognizedReason = () =>
      observationUnavailable
        ? "Process file-consumer observation is unavailable"
        : generatedBuilds
          ? "No verified compiler emissions; legacy build outputs need exact-file review"
          : "No dependency install could be safely recognized";
    const metadataOnly = !review && !anyWorktreePolicy(serverSettings, dependencyCleanupEnabled);
    if (metadataOnly && !generatedBuilds) {
      entries.push({
        kind: "worktree",
        worktreeResource: resource,
        outcome: "kept",
        reason: "Dependency cleanup policy is disabled",
        path: null,
        projectPath: null,
        threadId: null,
        threadTitle: null,
        bytes: null,
        files: null,
      });
      return;
    }
    const roots = yield* managedRoots(serverSettings);
    if (roots.length === 0) return;
    const locationsUnchanged = (settings: ServerSettings) =>
      settings.worktreesDirectory === serverSettings.worktreesDirectory &&
      Equal.equals(
        settings.previousWorktreesDirectories,
        serverSettings.previousWorktreesDirectories,
      );
    const processCwds = metadataOnly
      ? null
      : yield* dependencies.processWorkingDirectories.pipe(
          Effect.flatMap((cwds) =>
            cwds === null ? Effect.succeed(null) : Effect.forEach(cwds, canonicalWorkspacePath),
          ),
        );
    const hasLiveProviderSession = metadataOnly
      ? () => Effect.succeed(true)
      : yield* makeProviderSessionGuard();
    const sequence = yield* readApplicationSequence();
    const snapshot = yield* readThreads();
    const canonicalPaths = new Map<string, string>();
    const resolveOwnerPath = Effect.fnUntraced(function* (recordedPath: string) {
      const resolved = path.resolve(recordedPath);
      const cached = canonicalPaths.get(resolved);
      if (cached !== undefined) return cached;
      const canonical = yield* canonicalWorkspacePath(resolved);
      canonicalPaths.set(resolved, canonical);
      return canonical;
    });
    const pathIdentityUnchanged = Effect.fnUntraced(function* (
      recordedPath: string,
      canonicalPath: string,
    ) {
      // Parent aliases are supported; the worktree itself must remain a real
      // directory at the same canonical location throughout deletion.
      const leafIsLink = yield* fs.readLink(recordedPath).pipe(
        Effect.as(true),
        Effect.catchIf(
          (error) =>
            error.cause instanceof Error && "code" in error.cause && error.cause.code === "EINVAL",
          () => Effect.succeed(false),
        ),
        Effect.orElseSucceed(() => true),
      );
      return (
        !leafIsLink &&
        (yield* fs.realPath(recordedPath).pipe(Effect.orElseSucceed(() => null))) === canonicalPath
      );
    });
    const terminalUsesDependencies = Effect.fnUntraced(function* (
      canonicalPath: string,
      recordedPath: string,
    ) {
      const activeTerminals = (yield* terminals.listMetadata).filter(
        (terminal) => terminal.status === "starting" || terminal.status === "running",
      );
      if (
        [canonicalPath, recordedPath].some((worktreePath) =>
          activeTerminals.some(
            (terminal) =>
              (terminal.worktreePath !== null &&
                pathKey(terminal.worktreePath) === pathKey(worktreePath)) ||
              pathKey(terminal.cwd) === pathKey(worktreePath) ||
              inside(worktreePath, terminal.cwd),
          ),
        )
      )
        return true;
      for (const terminal of activeTerminals) {
        const cwd = yield* canonicalWorkspacePath(terminal.cwd);
        if (cwd === canonicalPath || inside(canonicalPath, cwd)) return true;
        if (
          terminal.worktreePath !== null &&
          (yield* canonicalWorkspacePath(terminal.worktreePath)) === canonicalPath
        )
          return true;
      }
      return false;
    });
    const previewUsesDependencies = Effect.fnUntraced(function* (
      canonicalPath: string,
      recordedPath: string,
    ) {
      const protectedPaths = yield* previewsProtectingWorktrees();
      if (
        previewUsesWorktree(canonicalPath, protectedPaths) ||
        previewUsesWorktree(recordedPath, protectedPaths)
      )
        return true;
      for (const candidate of protectedPaths ?? []) {
        const cwd = yield* canonicalWorkspacePath(candidate);
        if (cwd === canonicalPath || inside(canonicalPath, cwd)) return true;
      }
      return false;
    });
    const liveOwners = yield* Effect.forEach(
      snapshot.threads.filter(
        (thread) => thread.worktreePath !== null && thread.deletedAt === null,
      ),
      (thread) =>
        Effect.gen(function* () {
          const recordedWorktreePath = path.resolve(thread.worktreePath!);
          return {
            ...thread,
            recordedWorktreePath,
            cleanupPath: yield* resolveOwnerPath(recordedWorktreePath),
          };
        }),
    );
    const deletedOwners = yield* Effect.forEach(
      (yield* readDeletedDependencyCandidates()).filter((thread) => thread.worktreePath !== null),
      (thread) =>
        Effect.gen(function* () {
          const recordedWorktreePath = path.resolve(thread.worktreePath!);
          return {
            ...thread,
            recordedWorktreePath,
            cleanupPath: yield* resolveOwnerPath(recordedWorktreePath),
          };
        }),
    );
    const groups = Map.groupBy(
      // Deleted shells can remain visible during cleanup; use their durable
      // deletion activity and outbox guards through the deleted-candidate path.
      liveOwners,
      (thread) => thread.cleanupPath,
    );
    const deletedGroups = Map.groupBy(deletedOwners, (thread) => thread.cleanupPath);
    const dependencyActivityByPath = new Map<
      string,
      { lastUsedAt: number; renewed: boolean; protectedReason: string | null } | null
    >();
    const observeOwnedActivity = Effect.gen(function* () {
      for (const [cwd, owners] of Map.groupBy(
        [...liveOwners, ...deletedOwners],
        (owner) => owner.cleanupPath,
      )) {
        const owner = owners[0]!;
        const days = resolveWorktreeCleanup(
          serverSettings,
          owner.projectId,
        ).worktreeDependenciesAfterDays;
        if (
          (automaticWork?.paths != null && !automaticWork.paths.has(cwd)) ||
          owners.length !== 1 ||
          owner.archivedAt !== null ||
          owner.worktreePath === null ||
          days === null ||
          !(yield* outputExists(cwd))
        )
          continue;
        const root = roots.find((root) => inside(root, cwd));
        const project =
          "workspaceRoot" in owner
            ? { workspaceRoot: owner.workspaceRoot }
            : snapshot.projects.find((project) => project.id === owner.projectId);
        if (root === undefined || project === undefined) continue;
        const protectedReason =
          processCwds === null
            ? "Could not check running processes safely"
            : processCwds.some((processCwd) => processCwd === cwd || inside(cwd, processCwd))
              ? "A running process is using this worktree"
              : (yield* terminalUsesDependencies(cwd, owner.recordedWorktreePath))
                ? "A terminal is still using this worktree"
                : (yield* previewUsesDependencies(cwd, owner.recordedWorktreePath))
                  ? "A preview is using this worktree, or preview ownership could not be checked"
                  : (yield* hasLiveProviderSession(
                        cwd,
                        owner.id,
                        generatedBuilds ? "current" : "inventory",
                      ))
                    ? "A provider session is still open"
                    : null;
        const activity = yield* observe(
          { managedWorktreesRoot: root, worktreePath: cwd, repositoryRoot: project.workspaceRoot },
          now,
          processCwds?.some(
            (processCwd) =>
              processCwd === path.join(cwd, "node_modules") ||
              inside(path.join(cwd, "node_modules"), processCwd),
          ) ?? false,
          true,
          automaticWork !== undefined ? days : undefined,
          screenWorkspaceProtection,
        ).pipe(Effect.orElseSucceed(() => null));
        dependencyActivityByPath.set(
          cwd,
          activity === null ? null : { ...activity, protectedReason },
        );
      }
    });
    const reports = new Map<string, CleanupWorkingEntry>();
    const noteCandidate = (
      thread: Pick<OrchestrationV2ThreadShell, "id" | "title">,
      worktreePath: string,
      projectPath: string | null,
    ) => {
      const entry: CleanupWorkingEntry = {
        kind: "worktree",
        worktreeResource: resource,
        outcome: "kept",
        reason: "A final safety check prevented dependency removal",
        path: outputPath(worktreePath),
        projectPath,
        threadId: thread.id,
        threadTitle: thread.title,
        bytes: null,
        files: null,
      };
      entries.push(entry);
      reports.set(worktreePath, entry);
      return entry;
    };
    const readRegistered = Effect.fn("StorageCleanup.registeredDependencies")(function* (
      repositoryRoot: string,
    ) {
      const result = yield* git.execute({
        operation: "StorageCleanup.registeredDependencies",
        cwd: repositoryRoot,
        args: ["worktree", "list", "--porcelain", "-z"],
        maxOutputBytes: 1024 * 1024,
      });
      if (result.stdoutTruncated || result.stderrTruncated) return null;
      return result.stdout.split("\0\0").flatMap((block) => {
        const fields = block.split("\0");
        const location = fields.find((field) => field.startsWith("worktree "))?.slice(9);
        const branch = fields.find((field) => field.startsWith("branch refs/heads/"))?.slice(18);
        return location ? [{ recordedPath: path.resolve(location), branch: branch ?? null }] : [];
      });
    });
    const readProjectRepositories = Effect.fn("StorageCleanup.projectRepositories")(function* (
      projects: typeof snapshot.projects = snapshot.projects,
    ) {
      return yield* Effect.forEach(projects, (project) =>
        Effect.gen(function* () {
          if (isWslSharePath(project.workspaceRoot))
            return { project, commonDirectory: null, uncertain: false };
          const result = yield* git.execute({
            operation: "StorageCleanup.projectRepository",
            cwd: project.workspaceRoot,
            args: ["rev-parse", "--path-format=absolute", "--git-common-dir"],
            allowNonZeroExit: true,
            env: { LC_ALL: "C" },
            maxOutputBytes: 64 * 1024,
          });
          if (
            result.exitCode !== 0 &&
            !result.stdoutTruncated &&
            !result.stderrTruncated &&
            result.stderr.toLowerCase().includes("not a git repository")
          )
            return { project, commonDirectory: null, uncertain: false };
          const value = result.stdout.trim();
          if (
            result.exitCode !== 0 ||
            result.stdoutTruncated ||
            result.stderrTruncated ||
            !path.isAbsolute(value) ||
            value.includes("\n")
          )
            return { project, commonDirectory: null, uncertain: true };
          return { project, commonDirectory: yield* fs.realPath(value), uncertain: false };
        }).pipe(Effect.orElseSucceed(() => ({ project, commonDirectory: null, uncertain: true }))),
      );
    });
    const projectRepositories = yield* readProjectRepositories();
    const registered = (yield* Effect.forEach(projectRepositories, ({ project, commonDirectory }) =>
      commonDirectory === null
        ? Effect.succeed([])
        : readRegistered(project.workspaceRoot).pipe(
            Effect.flatMap((worktrees) =>
              Effect.forEach(worktrees ?? [], (worktree) =>
                Effect.gen(function* () {
                  return {
                    ...worktree,
                    project,
                    commonDirectory,
                    cwd: yield* resolveOwnerPath(worktree.recordedPath),
                  };
                }),
              ),
            ),
            Effect.orElseSucceed(() => []),
          ),
    )).flat();
    const registeredGroups = Map.groupBy(registered, (entry) => entry.cwd);
    yield* observeOwnedActivity;
    // Include durable deleted records even when their project no longer exists.
    const durableOwners = yield* sql<{
      payload_json: string;
    }>`SELECT payload_json FROM orchestration_v2_projection_threads`;
    const historicalOwners = yield* Effect.forEach(durableOwners, (row) =>
      decodeCleanupThread(row.payload_json),
    );
    const legacyOwners = yield* worktreeCleanup.historicalWorktreeOwners;
    const ownershipThreads = [...historicalOwners, ...snapshot.threads, ...deletedOwners];
    const workspaceOwnershipChanged = (
      cwd: string,
      projectId: ProjectId,
      branch: string | null,
      branches?: ReadonlyArray<string | null>,
    ) =>
      ownershipChangedSince(sequence, {
        cwd,
        projectId,
        branch,
        ...(branches === undefined ? {} : { branches }),
        threads: ownershipThreads,
        projects: snapshot.projects,
      });
    const reviewContext = (
      projectId: ProjectId,
      cwd: string,
      recordedPath: string,
      branch: string | null,
      owners: readonly unknown[],
    ) => {
      const commonDirectory = projectRepositories.find(
        (entry) => entry.project.id === projectId,
      )?.commonDirectory;
      return encodeReviewContext({
        projectId,
        cwd,
        recordedPath,
        branch,
        owners,
        repository: commonDirectory,
        repositoryProjectIds: projectRepositories
          .filter((entry) => entry.commonDirectory === commonDirectory)
          .map((entry) => entry.project.id)
          .sort(),
        repositoryMappingUncertain: projectRepositories.some((entry) => entry.uncertain),
        projectRoot: snapshot.projects.find((entry) => entry.id === projectId)?.workspaceRoot,
        roots,
        policy: resolveWorktreeCleanup(serverSettings, projectId).worktreeDependenciesAfterDays,
      });
    };
    const observeReviewContext = (
      input: GeneratedBuilds.BuildInput,
      recordedPath: string,
      contextKey: string,
    ) => {
      if (!generatedBuilds) return Effect.succeed(true);
      return [...new Set([input.worktreePath, recordedPath])].sort().reduceRight(
        (effect, cwd) => withWorkspaceLease(cwd, effect),
        builds.validateReviewContext(input, contextKey).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        ),
      );
    };
    const registerReview = Effect.fn("StorageCleanup.registerBuildReview")(function* (
      input: GeneratedBuilds.BuildInput,
      projectId: ProjectId,
      branch: string | null,
      archived: boolean,
      entry: CleanupWorkingEntry,
    ) {
      if (
        !review ||
        ("projectId" in review.input &&
          review.input.projectId !== undefined &&
          review.input.projectId !== projectId)
      )
        return;
      const project = snapshot.projects.find((candidate) => candidate.id === projectId);
      if (!project) return;
      const found = yield* builds.roots(input).pipe(Effect.orElseSucceed(() => []));
      const days = resolveWorktreeCleanup(serverSettings, projectId).worktreeDependenciesAfterDays;
      for (const root of found) {
        const compiler = yield* Effect.try({
          try: () => generatedBuildActivity(input.worktreePath, root),
          catch: () => true,
        }).pipe(Effect.orElseSucceed(() => true));
        if (compiler !== null) continue;
        const clock = yield* Effect.try({
          try: () => legacyBuildActivity(input.worktreePath, root),
          catch: () => null,
        }).pipe(Effect.orElseSucceed(() => null));
        const id = NodeCrypto.createHash("sha256")
          .update([projectId, input.worktreePath, root].join("\0"))
          .digest("hex");
        review.candidates.push({
          entry,
          target: {
            id,
            label: `${branch ?? path.basename(input.worktreePath)} · ${root}`,
            projectId,
            projectName: project.title || path.basename(project.workspaceRoot),
            worktreePath: input.worktreePath,
            root,
            branch,
            archived,
            delayDays: days,
            eligibleAt:
              days === null
                ? null
                : archived
                  ? 0
                  : clock === null
                    ? null
                    : clock.lastUsedAt + days * DAY_MS,
            protectedReason: entry.reason,
          },
        });
      }
    });
    const performReview = Effect.fn("StorageCleanup.performBuildReview")(function* (
      input: GeneratedBuilds.BuildInput,
      contextKey: string,
      canReview: Effect.Effect<boolean>,
    ) {
      if (!review) return;
      for (const candidate of review.candidates.filter(
        (item) => item.target.worktreePath === input.worktreePath,
      )) {
        const targeted = "targetId" in review.input;
        if (targeted && review.input.targetId !== candidate.target.id) continue;
        if (!targeted && !(yield* canReview)) return;
        if (
          !targeted &&
          !(yield* builds.canReview(buildInput(input), candidate.target.root, now, canReview))
        ) {
          candidate.entry.reason =
            "Build review is protected by current files, consumers, or workspace activity.";
          continue;
        }
        const activity = yield* Effect.try({
          try: () => legacyBuildActivity(input.worktreePath, candidate.target.root),
          catch: () => null,
        }).pipe(Effect.orElseSucceed(() => null));
        candidate.target = {
          ...candidate.target,
          protectedReason: null,
          eligibleAt:
            candidate.target.delayDays === null || activity === null
              ? null
              : candidate.target.archived
                ? 0
                : activity.lastUsedAt + candidate.target.delayDays * DAY_MS,
        };
        if (!("targetId" in review.input) || review.input.targetId !== candidate.target.id)
          continue;
        const root = candidate.target.root;
        if ("previewToken" in review.input) {
          const saved = yield* builds.select(
            buildInput(input),
            root,
            now,
            contextKey,
            review.input.previewToken,
            review.input.paths,
            canReview,
          );
          review.result = {
            selectedCount: new Set(review.input.paths).size,
            eligibleAt: candidate.target.archived
              ? 0
              : saved.lastUsedAt + candidate.target.delayDays! * DAY_MS,
            message:
              review.input.paths.length === 0
                ? "Selection cleared; this build remains protected."
                : "Selected unchanged files will be removed after the configured inactivity period.",
          };
        } else {
          const preview = yield* builds.preview(
            buildInput(input),
            root,
            now,
            contextKey,
            canReview,
          );
          const offset = review.input.offset ?? 0;
          review.result = {
            target: {
              ...candidate.target,
              eligibleAt: candidate.target.archived
                ? 0
                : preview.lastUsedAt + candidate.target.delayDays! * DAY_MS,
            },
            token: preview.token,
            files: preview.files
              .slice(offset, offset + BUILD_REVIEW_PAGE_SIZE)
              .map(({ path, size, bytes, selectable, reason }) => ({
                path,
                size,
                bytes,
                selectable,
                reason,
              })),
            offset,
            totalFiles: preview.files.length,
            totalBytes: preview.bytes,
            totalSize: preview.size,
            selectedPaths: preview.selectedPaths,
          };
        }
      }
    });
    const knownPaths = new Set([...groups.keys(), ...deletedGroups.keys()]);
    for (const owner of [
      ...historicalOwners.map((thread) => thread.worktreePath),
      ...legacyOwners.map((thread) => thread.worktreePath),
    ]) {
      if (owner !== null) knownPaths.add(yield* resolveOwnerPath(owner));
    }
    // The managed layout is root/repository/worktree. Unknown repositories never
    // receive an inactivity record or automatic deletion authority.
    for (const root of metadataOnly || automaticWork?.paths != null ? [] : roots) {
      const pending = [{ directory: root, depth: 0 }];
      let visited = 0;
      while (pending.length > 0 && visited < 1000) {
        const { directory, depth } = pending.pop()!;
        visited++;
        if (directory !== root && (yield* fs.exists(path.join(directory, ".git")))) {
          if (
            !knownPaths.has(directory) &&
            !registeredGroups.has(directory) &&
            (yield* outputExists(directory))
          )
            entries.push({
              kind: "worktree",
              worktreeResource: resource,
              outcome: "kept",
              reason: "Could not verify a current repository and project mapping",
              path: outputPath(directory),
              projectPath: null,
              threadId: null,
              threadTitle: null,
              bytes: null,
              files: null,
            });
          continue;
        }
        if (depth === 2) continue;
        const names = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => []));
        for (const name of names) {
          if (name.startsWith(".") || name === "node_modules") continue;
          const child = path.join(directory, name);
          const canonical = yield* fs.realPath(child).pipe(Effect.orElseSucceed(() => null));
          // Never follow candidate or intermediate links, including aliases into another root.
          if (canonical !== child) continue;
          const stat = yield* fs.stat(child).pipe(Effect.orElseSucceed(() => null));
          if (stat?.type === "Directory") pending.push({ directory: child, depth: depth + 1 });
        }
      }
      if (pending.length > 0)
        entries.push({
          kind: "worktree",
          worktreeResource: resource,
          outcome: "kept",
          reason: "Some dependency locations exceeded the discovery limit and were kept",
          path: root,
          projectPath: null,
          threadId: null,
          threadTitle: null,
          bytes: null,
          files: null,
        });
    }
    for (const [cwd, mappings] of registeredGroups) {
      if (automaticWork?.paths != null && !automaticWork.paths.has(cwd)) continue;
      if (knownPaths.has(cwd) || !(yield* outputExists(cwd))) continue;
      const entry: CleanupWorkingEntry = {
        kind: "worktree",
        worktreeResource: resource,
        outcome: "kept",
        reason: "Ownerless install is not yet eligible",
        path: outputPath(cwd),
        projectPath: mappings[0]!.project.workspaceRoot,
        threadId: null,
        threadTitle: null,
        bytes: null,
        files: null,
      };
      entries.push(entry);
      const savedProtection = yield* screenWorkspaceProtection(cwd);
      if (savedProtection !== null) {
        entry.reason = savedProtection;
        continue;
      }
      const candidate = mappings[0]!;
      const { project, branch, recordedPath } = candidate;
      const reviewRoot = roots.find((root) => inside(root, cwd));
      if (reviewRoot !== undefined)
        yield* registerReview(
          {
            managedWorktreesRoot: reviewRoot,
            worktreePath: cwd,
            repositoryRoot: project.workspaceRoot,
          },
          project.id,
          branch,
          false,
          entry,
        );
      const contextKey = reviewContext(project.id, cwd, recordedPath, branch, []);
      if (
        reviewRoot !== undefined &&
        !(yield* observeReviewContext(
          {
            managedWorktreesRoot: reviewRoot,
            worktreePath: cwd,
            repositoryRoot: project.workspaceRoot,
          },
          recordedPath,
          contextKey,
        ))
      ) {
        entry.reason = "Build review context could not be verified; files were retained.";
        continue;
      }
      const days = resolveWorktreeCleanup(serverSettings, project.id).worktreeDependenciesAfterDays;
      if (days === null) {
        entry.reason = "Project dependency cleanup is off";
        continue;
      }
      if (projectRepositories.some((repository) => repository.uncertain)) {
        entry.reason = "Could not verify repository ownership for every current project";
        continue;
      }
      if (
        mappings.length !== 1 ||
        projectRepositories.filter(
          (repository) => repository.commonDirectory === candidate.commonDirectory,
        ).length !== 1
      ) {
        entry.reason = "Repository belongs to more than one project";
        continue;
      }
      if (
        branch !== null &&
        ([...snapshot.threads, ...historicalOwners].some(
          (owner) => owner.projectId === project.id && owner.branch === branch,
        ) ||
          legacyOwners.some((owner) => owner.projectId === project.id && owner.branch === branch))
      ) {
        entry.reason = "Thread history still names this branch";
        continue;
      }
      const managedWorktreesRoot = roots.find((root) => inside(root, cwd));
      if (managedWorktreesRoot === undefined) {
        entry.reason = "Worktree is outside the configured cleanup locations";
        continue;
      }
      const input = {
        managedWorktreesRoot,
        worktreePath: cwd,
        repositoryRoot: project.workspaceRoot,
      };
      const keep = (reason: string) => {
        entry.reason = reason;
        return false;
      };
      const cleanOwnerless = Effect.gen(function* () {
        const consumerReason = Effect.fnUntraced(function* (
          checkProtection: typeof readWorkspaceProtection = readWorkspaceProtection,
        ) {
          const savedProtection = yield* checkProtection(cwd);
          if (savedProtection !== null) return savedProtection;
          if (processCwds === null) return "Could not check running processes safely";
          if (processCwds.some((processCwd) => processCwd === cwd || inside(cwd, processCwd)))
            return "A running process is using this worktree";
          if (yield* terminalUsesDependencies(cwd, recordedPath))
            return "A terminal is still using this worktree";
          if (yield* previewUsesDependencies(cwd, recordedPath))
            return "A preview is using this worktree, or preview ownership could not be checked";
          if (yield* hasLiveProviderSession(cwd)) return "A provider session is still open";
          if (yield* containsProjectRoot([cwd], yield* projectStore.listShells()))
            return "A project uses this worktree as its main workspace";
          return null;
        });
        const protectedReason = yield* consumerReason(screenWorkspaceProtection);
        const observation = yield* observe(
          input,
          now,
          processCwds?.some(
            (processCwd) =>
              processCwd === path.join(cwd, "node_modules") ||
              inside(path.join(cwd, "node_modules"), processCwd),
          ) ?? false,
          true,
          automaticWork !== undefined ? days : undefined,
          screenWorkspaceProtection,
        );
        if (protectedReason !== null) return keep(protectedReason);
        if (observation === null) return keep(unrecognizedReason());
        if (!review && observation.lastUsedAt >= now - days * DAY_MS) {
          return keep(
            observation.renewed
              ? "Started a full inactivity period for this recognized install"
              : "Dependencies were prepared or used within the inactivity period",
          );
        }
        const revalidate = Effect.fnUntraced(function* () {
          const current = yield* settingsService.getSettings;
          if (
            !locationsUnchanged(current) ||
            resolveWorktreeCleanup(current, project.id).worktreeDependenciesAfterDays !== days
          )
            return keep("Dependency cleanup policy or locations changed");
          if (yield* workspaceOwnershipChanged(cwd, project.id, branch))
            return keep("Workspace ownership changed during cleanup");
          if (!(yield* pathIdentityUnchanged(recordedPath, cwd)))
            return keep("Worktree path is a symlink or its location changed");
          if (yield* branchChanged(cwd, branch)) return keep("Repository or branch changed");
          const currentRepositories = yield* readProjectRepositories(
            yield* projectStore.listShells(),
          );
          if (
            currentRepositories.some((repository) => repository.uncertain) ||
            currentRepositories.filter(
              (repository) => repository.commonDirectory === candidate.commonDirectory,
            ).length !== 1
          )
            return keep("Repository and project mapping could not be verified uniquely");
          const registration = yield* readRegistered(project.workspaceRoot);
          if (
            registration === null ||
            !registration.some(
              (worktree) => worktree.recordedPath === recordedPath && worktree.branch === branch,
            )
          )
            return keep("Worktree registration changed or could not be verified");
          const reason = yield* consumerReason();
          if (reason !== null) return keep(reason);
          const latest = yield* observe(input, now, false, false);
          return (
            latest !== null &&
            !latest.renewed &&
            (generatedBuilds || latest.lastUsedAt === observation.lastUsedAt) &&
            !(yield* workspaceOwnershipChanged(cwd, project.id, branch)) &&
            resolveWorktreeCleanup(yield* settingsService.getSettings, project.id)
              .worktreeDependenciesAfterDays === days
          );
        });
        if (!(yield* revalidate())) return false;
        const canRemove = revalidate();
        if (review) {
          yield* performReview(
            input,
            contextKey,
            canRemove.pipe(Effect.orElseSucceed(() => false)),
          );
          return false;
        }
        if (generatedBuilds) {
          const removed = yield* withProjectRootLease(
            builds.remove(buildInput(input), now, days, false, canRemove, canRemove, contextKey),
          );
          entry.reason = removed.reason;
          if (removed.failed) entry.outcome = "failed";
          if (removed.files > 0)
            Object.assign(entry, {
              outcome: removed.failed ? "failed" : "removed",
              bytes: removed.bytes,
              files: removed.files,
            });
          return removed.files > 0;
        }
        if (generatedBuildReviewProtection(cwd, "node_modules"))
          return keep("Reviewed build content protects these dependencies.");
        const inspection = yield* dependencies.inspect(input);
        if (inspection === null)
          return keep("No dependency install could be safely recognized and measured");
        dependencyEstimates.set(entry, inspection.estimatedReclaimedBytes);
        const removed = yield* withProjectRootLease(
          dependencies.removeBatch(
            [{ inspection, canRemove, isStillEligible: canRemove }],
            (_inspection, decision) =>
              Effect.sync(() => {
                const genericRefusal =
                  decision.outcome === "kept" &&
                  decision.reason === "Worktree ownership or cleanup eligibility changed";
                Object.assign(entry, {
                  outcome: decision.outcome,
                  reason: genericRefusal ? entry.reason : decision.reason,
                  bytes: decision.outcome === "removed" ? inspection.estimatedReclaimedBytes : null,
                });
              }).pipe(
                Effect.andThen(
                  decision.outcome === "removed" ? dependenciesRemoved(cwd) : Effect.void,
                ),
              ),
          ),
        );
        if (removed.length > 0) {
          entry.outcome = "removed";
          entry.bytes = removed[0]!.estimatedReclaimedBytes;
          entry.reason = "Removed inactive ownerless dependencies; reclaimed size is estimated";
          return true;
        }
        return false;
      }).pipe(
        Effect.catch((error) =>
          Effect.sync(() => {
            entry.outcome = "failed";
            return keep(cleanupFailureReason(error));
          }),
        ),
      );
      const leasedPaths = [...new Set([cwd, recordedPath])].sort();
      yield* leasedPaths.reduceRight(
        (effect, target) => withWorkspaceLease(target, effect),
        cleanOwnerless,
      );
    }
    const candidates = [
      ...Map.groupBy([...liveOwners, ...deletedOwners], (owner) => owner.cleanupPath).values(),
    ].map((owners) => ({
      owners,
      thread:
        owners.find(
          (owner) =>
            resolveWorktreeCleanup(serverSettings, owner.projectId)
              .worktreeDependenciesAfterDays !== null,
        ) ?? owners[0]!,
    }));
    const eligible = (yield* Effect.forEach(candidates, ({ thread, owners }) =>
      Effect.gen(function* () {
        if (automaticWork?.paths != null && !automaticWork.paths.has(thread.cleanupPath)) return [];
        const days = resolveWorktreeCleanup(
          serverSettings,
          thread.projectId,
        ).worktreeDependenciesAfterDays;
        const outputPresent =
          !generatedBuilds && days !== null ? yield* outputExists(thread.cleanupPath) : undefined;
        if (outputPresent === false) return [];
        const savedProtection = yield* screenWorkspaceProtection(thread.cleanupPath);
        if (savedProtection !== null) {
          if (outputPresent ?? (yield* outputExists(thread.cleanupPath)))
            noteCandidate(
              thread,
              thread.cleanupPath,
              "workspaceRoot" in thread
                ? thread.workspaceRoot
                : (snapshot.projects.find((project) => project.id === thread.projectId)
                    ?.workspaceRoot ?? null),
            ).reason = savedProtection;
          return [];
        }
        const contextKey = reviewContext(
          thread.projectId,
          thread.cleanupPath,
          thread.recordedWorktreePath,
          thread.branch,
          owners
            .map((owner) => [
              owner.id,
              owner.projectId,
              owner.branch,
              owner.worktreePath,
              owner.archivedAt,
              resolveWorktreeCleanup(serverSettings, owner.projectId).worktreeDependenciesAfterDays,
            ])
            .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
        );
        if (
          (review || generatedBuilds) &&
          thread.worktreePath !== null &&
          (yield* outputExists(thread.cleanupPath))
        ) {
          const managedWorktreesRoot = roots.find((root) => inside(root, thread.cleanupPath));
          const repositoryRoot =
            "workspaceRoot" in thread
              ? thread.workspaceRoot
              : snapshot.projects.find((project) => project.id === thread.projectId)?.workspaceRoot;
          if (managedWorktreesRoot && repositoryRoot) {
            const entry = noteCandidate(thread, thread.cleanupPath, repositoryRoot);
            yield* registerReview(
              { managedWorktreesRoot, repositoryRoot, worktreePath: thread.cleanupPath },
              thread.projectId,
              thread.branch,
              owners.every((owner) => owner.archivedAt !== null),
              entry,
            );
            if (
              !(yield* observeReviewContext(
                { managedWorktreesRoot, repositoryRoot, worktreePath: thread.cleanupPath },
                thread.recordedWorktreePath,
                contextKey,
              ))
            ) {
              entry.reason = "Build review context could not be verified; files were retained.";
              return [];
            }
            if (days === null) entry.reason = "Project dependency cleanup is off";
          }
        }
        if (days === null || thread.worktreePath === null) return [];
        const deleted = "dependencyActivityAt" in thread;
        const activityAt = deleted ? thread.dependencyActivityAt : storageCleanupActivityAt(thread);
        const worktreePath = thread.cleanupPath;
        const recordedWorktreePath = thread.recordedWorktreePath;
        if (generatedBuilds && !(yield* outputExists(worktreePath))) return [];
        const entry =
          reports.get(worktreePath) ??
          noteCandidate(
            thread,
            worktreePath,
            "workspaceRoot" in thread
              ? thread.workspaceRoot
              : (snapshot.projects.find((project) => project.id === thread.projectId)
                  ?.workspaceRoot ?? null),
          );
        const keep = (reason: string) => {
          Object.assign(entry, { reason });
          return [];
        };
        const archived = owners.every((owner) => owner.archivedAt !== null);
        if (
          owners.some(
            (owner) =>
              resolveWorktreeCleanup(serverSettings, owner.projectId)
                .worktreeDependenciesAfterDays === null,
          )
        )
          return keep("An owning project's dependency cleanup policy is off");
        if (owners.length > 1 && !archived)
          return keep("An unarchived thread still shares this worktree");
        const ownerIds = new Set(owners.map((owner) => owner.id));
        for (const historical of [
          ...historicalOwners.map((owner) => ({ id: owner.id, path: owner.worktreePath })),
          ...legacyOwners.map((owner) => ({ id: owner.threadId, path: owner.worktreePath })),
        ]) {
          if (
            historical.path !== null &&
            !ownerIds.has(historical.id as ThreadId) &&
            (yield* resolveOwnerPath(historical.path)) === worktreePath
          )
            return keep("A historical owner's policy or archival state could not be verified");
        }
        if (activityAt === null) return keep("Could not verify the last thread activity");
        if (!(yield* pathIdentityUnchanged(recordedWorktreePath, worktreePath)))
          return keep("Worktree path is a symlink or its location changed");
        const managedWorktreesRoot = roots.find((root) => inside(root, worktreePath));
        if (managedWorktreesRoot === undefined)
          return keep("Worktree is outside the configured cleanup locations");
        // Dependency candidates get a fresh ownership check under the workspace
        // lease after the observation and inactivity checks have passed.
        if (
          generatedBuilds &&
          (yield* workspaceOwnershipChanged(worktreePath, thread.projectId, thread.branch))
        )
          return keep("Workspace ownership changed during cleanup");
        if (processCwds === null) return keep("Could not check running processes safely");
        if (!deleted && !storageCleanupThreadIdle(thread, now, serverSettings))
          return keep("Thread still has active or pending work");
        if (
          processCwds.some(
            (cwd) => path.resolve(cwd) === worktreePath || inside(worktreePath, path.resolve(cwd)),
          )
        )
          return keep("A running process is using this worktree");
        const project = deleted
          ? { workspaceRoot: thread.workspaceRoot }
          : snapshot.projects.find((entry) => entry.id === thread.projectId);
        if (project === undefined) return keep("Project is no longer available");
        const repository = projectRepositories.find(
          (repository) => repository.project.id === thread.projectId,
        );
        if (repository?.commonDirectory == null)
          return keep("Repository and project mapping could not be verified");
        if (!archived) {
          const dependencyActivity = dependencyActivityByPath.get(worktreePath) ?? null;
          if (dependencyActivity === null) return keep(unrecognizedReason());
          if (dependencyActivity.protectedReason !== null)
            return keep(dependencyActivity.protectedReason);
          if (!review && dependencyActivity.lastUsedAt >= now - days * DAY_MS)
            return keep(
              dependencyActivity.renewed
                ? "Started a full inactivity period for this recognized install"
                : "Dependencies were prepared or used within the inactivity period",
            );
        }
        if (yield* terminalUsesDependencies(worktreePath, recordedWorktreePath))
          return keep("A terminal is still using this worktree");
        return [
          {
            thread,
            owners,
            archived,
            days,
            deleted,
            activityAt,
            worktreePath,
            recordedWorktreePath,
            managedWorktreesRoot,
            project,
            contextKey,
          },
        ];
      }),
    )).flat();
    const batchSize =
      automaticWork === undefined ? GeneratedDependencies.MAX_DEPENDENCY_REMOVAL_BATCH_SIZE : 1;
    for (let offset = 0; offset < eligible.length; offset += batchSize) {
      const group = eligible.slice(offset, offset + batchSize);
      const removeGroup = Effect.gen(function* () {
        const prepared = (yield* Effect.forEach(
          group,
          ({
            thread,
            owners,
            archived,
            days,
            deleted,
            activityAt,
            worktreePath,
            recordedWorktreePath,
            managedWorktreesRoot,
            project,
            contextKey,
          }) =>
            Effect.gen(function* () {
              const entry = reports.get(worktreePath)!;
              const keep = (reason: string) => {
                Object.assign(entry, { reason });
                return false;
              };
              const allOwnerPoliciesUnchanged = (currentSettings: ServerSettings) =>
                owners.every((owner) => {
                  const initial = resolveWorktreeCleanup(
                    serverSettings,
                    owner.projectId,
                  ).worktreeDependenciesAfterDays;
                  return (
                    initial !== null &&
                    resolveWorktreeCleanup(currentSettings, owner.projectId)
                      .worktreeDependenciesAfterDays === initial
                  );
                });
              const familyStillIdle = Effect.fnUntraced(function* () {
                for (const owner of owners) {
                  const initialDays = resolveWorktreeCleanup(
                    serverSettings,
                    owner.projectId,
                  ).worktreeDependenciesAfterDays;
                  if (
                    initialDays === null ||
                    resolveWorktreeCleanup(yield* settingsService.getSettings, owner.projectId)
                      .worktreeDependenciesAfterDays !== initialDays
                  )
                    return keep("An owning project's dependency cleanup policy changed or is off");
                  if (yield* hasLiveProviderSession(worktreePath, owner.id))
                    return keep("A provider session is still open");
                  if (owner.id === thread.id) continue;
                  if (!(yield* pathIdentityUnchanged(owner.recordedWorktreePath, worktreePath)))
                    return keep("Shared worktree identity or branch changed");
                  const latest = yield* projections.getThreadShell(owner.id);
                  if ("dependencyActivityAt" in owner) {
                    const rows = yield* readDeletedDependencyCandidates(owner.id);
                    if (latest !== null && latest.deletedAt === null)
                      return keep("A shared owner was restored");
                    if (
                      rows.length !== 1 ||
                      rows[0]!.worktreePath === null ||
                      (yield* canonicalWorkspacePath(rows[0]!.worktreePath)) !== worktreePath ||
                      rows[0]!.branch !== owner.branch ||
                      rows[0]!.projectId !== owner.projectId ||
                      rows[0]!.archivedAt === null ||
                      rows[0]!.dependencyActivityAt !== owner.dependencyActivityAt
                    )
                      return keep("Shared owner activity or archival state changed");
                    const pending =
                      yield* sql`SELECT 1 FROM orchestration_v2_effect_outbox WHERE thread_id = ${owner.id} AND status NOT IN ('succeeded', 'cancelled') LIMIT 1`;
                    if (pending.length > 0) return keep("A shared owner still has pending work");
                  } else if (
                    latest === null ||
                    latest.deletedAt !== null ||
                    latest.archivedAt === null ||
                    latest.worktreePath === null ||
                    (yield* canonicalWorkspacePath(latest.worktreePath)) !== worktreePath ||
                    latest.branch !== owner.branch ||
                    latest.projectId !== owner.projectId ||
                    !storageCleanupThreadIdle(latest, now, serverSettings) ||
                    storageCleanupActivityAt(latest) !== storageCleanupActivityAt(owner)
                  )
                    return keep("A shared owner is unarchived, active, or changed");
                  if (yield* hasPendingWorkspaceWork(owner.id))
                    return keep("A shared owner still has active or pending work");
                  const ownerProject =
                    "workspaceRoot" in owner
                      ? { workspaceRoot: owner.workspaceRoot }
                      : snapshot.projects.find((candidate) => candidate.id === owner.projectId);
                  if (
                    ownerProject === undefined ||
                    (yield* containsProjectRoot([worktreePath], [ownerProject]))
                  )
                    return keep("A shared owner's project could not be verified safely");
                  if (
                    !(
                      owner.projectId === thread.projectId &&
                      path.resolve(ownerProject.workspaceRoot) ===
                        path.resolve(project.workspaceRoot)
                    ) &&
                    (yield* observe(
                      {
                        managedWorktreesRoot,
                        worktreePath,
                        repositoryRoot: ownerProject.workspaceRoot,
                      },
                      now,
                      false,
                      false,
                    )) === null
                  )
                    return keep(
                      generatedBuilds
                        ? unrecognizedReason()
                        : "Shared owners do not map to the same recognized repository",
                    );
                }
                return (
                  allOwnerPoliciesUnchanged(yield* settingsService.getSettings) ||
                  keep("An owning project's dependency cleanup policy changed or is off")
                );
              });
              const candidateStillIdle = Effect.fn("StorageCleanup.dependencyCandidateStillIdle")(
                function* (actualBranch: string | null = thread.branch) {
                  const savedProtection = yield* savedWorkspaceProtection(
                    worktreePath,
                    protectionResource,
                  );
                  if (savedProtection !== null) return keep(savedProtection);
                  if (!archived) {
                    const dependencyActivity = yield* observe(
                      { managedWorktreesRoot, worktreePath, repositoryRoot: project.workspaceRoot },
                      now,
                      false,
                      false,
                    );
                    if (
                      dependencyActivity === null ||
                      dependencyActivity.renewed ||
                      (!review && dependencyActivity.lastUsedAt >= now - days * DAY_MS)
                    )
                      return keep("Dependency installation or use changed during cleanup");
                  }
                  if (!(yield* familyStillIdle())) return false;
                  const currentSettings = yield* settingsService.getSettings;
                  if (!locationsUnchanged(currentSettings))
                    return keep("Worktree cleanup locations changed");
                  const currentDays = resolveWorktreeCleanup(
                    currentSettings,
                    thread.projectId,
                  ).worktreeDependenciesAfterDays;
                  if (currentDays !== days) return keep("Dependency cleanup policy changed");
                  if (!(yield* pathIdentityUnchanged(recordedWorktreePath, worktreePath)))
                    return keep("Worktree path is a symlink or its location changed");
                  if (yield* terminalUsesDependencies(worktreePath, recordedWorktreePath))
                    return keep("A terminal is still using this worktree");
                  if (
                    yield* workspaceOwnershipChanged(
                      worktreePath,
                      thread.projectId,
                      actualBranch,
                      owners.map((owner) => owner.branch),
                    )
                  )
                    return keep("Workspace ownership changed during cleanup");
                  if (
                    yield* containsProjectRoot(
                      [worktreePath],
                      [project, ...(yield* projectStore.listShells())],
                    )
                  )
                    return keep("A project uses this worktree as its main workspace");
                  if (yield* previewUsesDependencies(worktreePath, recordedWorktreePath))
                    return keep(
                      "A preview is using this worktree, or preview ownership could not be checked",
                    );
                  const latest = yield* projections.getThreadShell(thread.id);
                  if (deleted) {
                    if (latest !== null && latest.deletedAt === null)
                      return keep("Thread was restored during cleanup");
                    const rows = yield* readDeletedDependencyCandidates(thread.id);
                    if (
                      rows.length !== 1 ||
                      rows[0]!.id !== thread.id ||
                      rows[0]!.worktreePath === null ||
                      path.resolve(rows[0]!.worktreePath) !== recordedWorktreePath ||
                      rows[0]!.branch !== thread.branch ||
                      rows[0]!.projectId !== thread.projectId ||
                      path.resolve(rows[0]!.workspaceRoot) !==
                        path.resolve(project.workspaceRoot) ||
                      rows[0]!.dependencyActivityAt !== activityAt ||
                      !Equal.equals(rows[0]!.archivedAt, thread.archivedAt)
                    )
                      return false;
                    const pending = yield* sql`
              SELECT 1 FROM orchestration_v2_effect_outbox
              WHERE thread_id = ${thread.id} AND status NOT IN ('succeeded', 'cancelled') LIMIT 1
            `;
                    if (pending.length > 0) return keep("Thread still has pending work");
                  } else if (
                    latest === null ||
                    latest.deletedAt !== null ||
                    latest.id !== thread.id ||
                    latest.worktreePath === null ||
                    path.resolve(latest.worktreePath) !== recordedWorktreePath ||
                    latest.branch !== thread.branch ||
                    latest.projectId !== thread.projectId ||
                    !Equal.equals(latest.archivedAt, thread.archivedAt) ||
                    !storageCleanupThreadIdle(latest, now, currentSettings) ||
                    storageCleanupActivityAt(latest) !== activityAt
                  )
                    return false;
                  if (yield* hasPendingWorkspaceWork(thread.id))
                    return keep("Thread still has active or pending work");
                  return (
                    !(yield* terminalUsesDependencies(worktreePath, recordedWorktreePath)) &&
                    !(yield* workspaceOwnershipChanged(
                      worktreePath,
                      thread.projectId,
                      actualBranch,
                      owners.map((owner) => owner.branch),
                    )) &&
                    allOwnerPoliciesUnchanged(yield* settingsService.getSettings)
                  );
                },
              );
              let actualBranch = thread.branch;
              let capturedHead: string | null = null;
              const revalidateGit = Effect.fn("StorageCleanup.revalidateDependencyGit")(
                function* () {
                  const status = yield* cleanupHead(worktreePath);
                  if (
                    status === null ||
                    (capturedHead !== null &&
                      (status.commitSha !== capturedHead || status.branch !== actualBranch)) ||
                    !(yield* staleBranchesSafe(
                      worktreePath,
                      owners.map((owner) => owner.branch),
                      status,
                    ))
                  )
                    return keep("Repository or branch changed");
                  actualBranch = status.branch;
                  capturedHead = status.commitSha;
                  return true;
                },
              );
              const revalidate = Effect.fn("StorageCleanup.revalidateDependencies")(function* () {
                // For dependencies, read policy and thread activity once after Git.
                if (generatedBuilds && !(yield* candidateStillIdle())) return false;
                if (yield* hasLiveProviderSession(worktreePath, thread.id))
                  return keep("A provider session is still open");
                if (!(yield* revalidateGit())) return false;
                // Re-read policy, activity, roots, leases and durable pending state
                // after Git/session calls as well as after dependency inspection.
                return (
                  (yield* candidateStillIdle(actualBranch)) &&
                  !(yield* hasLiveProviderSession(worktreePath, thread.id))
                );
              });
              if (!(yield* revalidate())) return null;
              let eligibilitySequence: number | null = null;
              const canRemove = Effect.gen(function* () {
                eligibilitySequence = yield* readApplicationSequence();
                return yield* revalidate();
              });
              const isStillEligible = Effect.gen(function* () {
                if (!(yield* revalidateGit())) return false;
                if (!(yield* candidateStillIdle(actualBranch))) return false;
                if (
                  eligibilitySequence === null ||
                  (yield* terminalUsesDependencies(worktreePath, recordedWorktreePath)) ||
                  !(yield* pathIdentityUnchanged(recordedWorktreePath, worktreePath))
                )
                  return false;
                const currentSettings = yield* settingsService.getSettings;
                if (!locationsUnchanged(currentSettings))
                  return keep("Worktree cleanup locations changed");
                if (
                  resolveWorktreeCleanup(currentSettings, thread.projectId)
                    .worktreeDependenciesAfterDays !== days
                )
                  return false;
                if (
                  yield* workspaceOwnershipChanged(
                    worktreePath,
                    thread.projectId,
                    actualBranch,
                    owners.map((owner) => owner.branch),
                  )
                )
                  return keep("Workspace ownership changed during cleanup");
                // Siblings and mount inventory may take time. Late runtime or
                // core mutations for any known owner invalidate prepared state;
                // visits, PR refreshes and other bookkeeping cannot change it.
                const changed = yield* sql`
                  SELECT 1 FROM orchestration_events
                  WHERE sequence > ${eligibilitySequence}
                    AND aggregate_kind = 'thread'
                    AND stream_id IN ${sql.in(owners.map((owner) => owner.id))}
                    AND event_type NOT IN (
                      'thread.visited', 'thread.marked-unread',
                      'thread.pull-request-link-updated', 'thread.pull-request-synced',
                      'thread.attention-set', 'thread.attention-cleared',
                      'thread.pinned', 'thread.unpinned',
                      'thread.pin-reordered', 'thread.active-reordered'
                    )
                  LIMIT 1
                `;
                if (changed.length > 0 || (yield* hasPendingWorkspaceWork(thread.id))) return false;
                if (deleted) {
                  const pending = yield* sql`
                    SELECT 1 FROM orchestration_v2_effect_outbox
                    WHERE thread_id = ${thread.id} AND status NOT IN ('succeeded', 'cancelled')
                    LIMIT 1
                  `;
                  if (pending.length > 0) return false;
                }
                if (yield* previewUsesDependencies(worktreePath, recordedWorktreePath))
                  return false;
                if (yield* hasLiveProviderSession(worktreePath, thread.id)) return false;
                // The verified checkout can differ from the branch recorded by its owners.
                if (yield* branchChanged(worktreePath, actualBranch))
                  return keep("Repository or branch changed");
                return (
                  !(yield* terminalUsesDependencies(worktreePath, recordedWorktreePath)) &&
                  allOwnerPoliciesUnchanged(yield* settingsService.getSettings)
                );
              });
              if (review) {
                yield* performReview(
                  { managedWorktreesRoot, worktreePath, repositoryRoot: project.workspaceRoot },
                  contextKey,
                  canRemove.pipe(Effect.orElseSucceed(() => false)),
                );
                return null;
              }
              if (generatedBuilds) {
                const removed = yield* withProjectRootLease(
                  builds.remove(
                    buildInput({
                      managedWorktreesRoot,
                      worktreePath,
                      repositoryRoot: project.workspaceRoot,
                    }),
                    now,
                    days,
                    archived,
                    canRemove,
                    isStillEligible,
                    contextKey,
                  ),
                );
                entry.reason = removed.reason;
                if (removed.failed) entry.outcome = "failed";
                if (removed.files > 0)
                  Object.assign(entry, {
                    outcome: removed.failed ? "failed" : "removed",
                    bytes: removed.bytes,
                    files: removed.files,
                  });
                return null;
              }
              if (generatedBuildReviewProtection(worktreePath, "node_modules")) {
                keep("Reviewed build content protects these dependencies.");
                return null;
              }
              const inspection = yield* dependencies.inspect({
                managedWorktreesRoot,
                worktreePath,
                repositoryRoot: project.workspaceRoot,
              });
              if (inspection === null) {
                keep("No dependency install could be safely recognized and measured");
                return null;
              }
              return {
                inspection,
                canRemove,
                isStillEligible,
                threadId: thread.id,
              };
            }).pipe(
              Effect.catch((error) => {
                Object.assign(reports.get(worktreePath)!, {
                  outcome: "failed",
                  reason: cleanupFailureReason(error),
                });
                return Effect.logDebug("storage cleanup skipped dependencies", {
                  threadId: thread.id,
                  error,
                }).pipe(Effect.as(null));
              }),
            ),
          { concurrency: group.length },
        )).filter((entry) => entry !== null);
        const removedEntries = yield* withProjectRootLease(
          dependencies.removeBatch(prepared, (inspection, decision) =>
            Effect.sync(() => {
              const entry = reports.get(inspection.worktreePath)!;
              dependencyEstimates.set(entry, inspection.estimatedReclaimedBytes);
              const genericRefusal =
                decision.outcome === "kept" &&
                decision.reason === "Worktree ownership or cleanup eligibility changed";
              Object.assign(entry, {
                outcome: decision.outcome,
                reason:
                  genericRefusal &&
                  entry.reason !== "A final safety check prevented dependency removal"
                    ? entry.reason
                    : decision.reason,
                bytes: decision.outcome === "removed" ? inspection.estimatedReclaimedBytes : null,
              });
            }).pipe(
              Effect.andThen(
                decision.outcome === "removed"
                  ? dependenciesRemoved(inspection.worktreePath)
                  : Effect.void,
              ),
            ),
          ),
        );
        for (const removed of removedEntries) {
          Object.assign(reports.get(removed.worktreePath)!, {
            outcome: "removed",
            reason: `Removed ${removed.packageManager} dependencies; reclaimed size is estimated`,
            bytes: removed.estimatedReclaimedBytes,
          });
          yield* Effect.logInfo("storage cleanup removed dependency install", {
            threadId: prepared.find(
              (entry) => entry.inspection.dependencyPath === removed.dependencyPath,
            )!.threadId,
            packageManager: removed.packageManager,
            estimatedReclaimedBytes: removed.estimatedReclaimedBytes,
          });
        }
      });
      // Ordered group leases exclude startup throughout inspection and removal.
      const paths = [
        ...new Set(
          group.flatMap((entry) => [
            entry.worktreePath,
            ...entry.owners.map((owner) => owner.recordedWorktreePath),
          ]),
        ),
      ].sort();
      yield* paths.reduceRight((effect, cwd) => withWorkspaceLease(cwd, effect), removeGroup);
    }
  });

  const cleanWorktrees = Effect.fn("StorageCleanup.cleanWorktrees")(function* (
    serverSettings: ServerSettings,
    now: number,
    entries: CleanupWorkingEntry[],
    runId: string,
    trigger: StorageCleanupReport["trigger"],
    automaticWork?: AutomaticOutputWork,
  ) {
    if (!anyWorktreePolicy(serverSettings, worktreeCleanupEnabled))
      return { waiting: false, kept: [] };
    let waiting = false;
    const kept: string[] = [];
    const roots = yield* managedRoots(serverSettings);
    const scratchRoot = scratchFolderRoot(config.baseDir, path);
    const realScratchRoot = yield* fs.realPath(scratchRoot).pipe(Effect.orElseSucceed(() => null));
    // Nothing can bring a scratch folder's files back, so these hold whatever the retention says.
    let cachedScheduledThreadIds: ReadonlySet<string> | undefined;
    const readScheduledThreadIds = Effect.fn("StorageCleanup.readScheduledThreadIds")(function* () {
      const scheduled = yield* sql<{ threadId: string }>`
        SELECT thread_id AS "threadId" FROM scheduled_tasks
        WHERE enabled = 1 AND thread_id IS NOT NULL
      `.pipe(NodeSqliteClient.readOnly);
      return new Set(scheduled.map((task) => task.threadId));
    });
    const scratchKeepReason = Effect.fn("StorageCleanup.scratchKeepReason")(function* (
      folder: string,
      threadIds: ReadonlyArray<string>,
      rules: WorktreeCleanupRules,
      fresh = true,
    ) {
      const realParent = yield* fs.realPath(path.dirname(folder));
      if ((yield* fs.realPath(folder)) !== path.join(realParent, path.basename(folder)))
        return "folder is a symbolic link";
      // Every file here is untracked, and only "tracked-changes" lets cleanup delete those.
      if (rules.worktreeKeepWhen !== "tracked-changes") {
        const file = (yield* fs.readDirectory(folder)).find((name) => name !== "node_modules");
        if (file !== undefined) return `has local files (${file})`;
      }
      // Each run of a scheduled task works on what its earlier runs left in the folder.
      const scheduledIds = fresh
        ? yield* readScheduledThreadIds()
        : (cachedScheduledThreadIds ??= yield* readScheduledThreadIds());
      if (threadIds.some((threadId) => scheduledIds.has(threadId)))
        return "thread has a scheduled task";
      return null;
    });
    const worktreePathReason = Effect.fn("StorageCleanup.worktreePathReason")(function* (
      worktreePath: string,
    ) {
      // Allow symlinked parents, never a symlinked worktree directory.
      const realPath = yield* fs.realPath(worktreePath);
      const realParent = yield* fs.realPath(path.dirname(worktreePath));
      if (realPath !== path.join(realParent, path.basename(worktreePath)))
        return "worktree is a symbolic link";
      if (!roots.some((root) => inside(root, realPath)))
        return "outside the managed worktree folder";
      const metadataLink = yield* fs.readLink(path.join(worktreePath, ".git")).pipe(
        Effect.as(true),
        Effect.catchIf(
          (error) =>
            error.cause instanceof Error &&
            "code" in error.cause &&
            (error.cause.code === "EINVAL" || error.cause.code === "ENOENT"),
          () => Effect.succeed(false),
        ),
      );
      const linked = yield* isLinkedWorktree(worktreePath).pipe(
        Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(false)),
      );
      if (
        metadataLink &&
        (!linked || (yield* fs.stat(path.join(worktreePath, ".git"))).type !== "Directory")
      )
        return "worktree metadata is a symbolic link";
      if (!linked) return "not a linked worktree";
      return null;
    });
    // The project checkout passed the rule at `projectHead`; any other checkout's commits must
    // be on a remote or on its repository's own branch, or removing it loses them.
    const unshippedReason = Effect.fn("StorageCleanup.unshippedReason")(function* (
      taskFolder: TaskFolder,
      checkout: { readonly worktreePath: string; readonly repositoryPath: string },
      projectHead: string,
      trackedHeads: ReadonlyMap<string, string> | null,
    ) {
      const checkoutHead = (yield* git.resolveCommit({
        cwd: checkout.worktreePath,
        revision: "HEAD",
      })).commitSha;
      // A merged pull request vouches for one commit only; a later one may be pushed but unmerged.
      const checkedHead =
        checkout.worktreePath === taskFolder.projectPath
          ? projectHead
          : trackedHeads?.get(checkout.worktreePath);
      if (checkedHead !== undefined)
        return checkoutHead === checkedHead ? null : "commit changed since check";
      const pushed = yield* git.execute({
        operation: "StorageCleanup.checkoutPushed",
        cwd: checkout.worktreePath,
        args: [
          "for-each-ref",
          "--count=1",
          "--format=%(refname)",
          "--contains",
          checkoutHead,
          "refs/remotes",
        ],
      });
      if (pushed.stdout.trim() !== "") return null;
      const merged = yield* git.execute({
        operation: "StorageCleanup.checkoutMerged",
        cwd: checkout.repositoryPath,
        args: ["merge-base", "--is-ancestor", checkoutHead, "HEAD"],
        allowNonZeroExit: true,
      });
      return merged.exitCode === 0 ? null : "has commits that are not merged or pushed";
    });
    // The checks a single worktree passes before removal, for one checkout of a task folder.
    const inspectCheckout = Effect.fn("StorageCleanup.inspectCheckout")(
      function* (
        checkoutPath: string,
        phase: "teardown" | "remove",
        settingsChanged: Effect.Effect<boolean, ServerSettingsError>,
        nestedCheckouts: ReadonlySet<string> = new Set(),
        mergedHead?: string,
      ) {
        const gitlinks: Gitlink[] = [];
        const reason =
          (yield* worktreePathReason(checkoutPath)) ??
          ((yield* branchChanged(checkoutPath, undefined, mergedHead))
            ? "repository or branch changed"
            : null);
        if (reason !== null) return { keep: reason, force: false, bytes: null };
        // Missing files from a stopped removal would count as local changes.
        const adminDir = Option.getOrNull(yield* linkedAdminDir(checkoutPath));
        if (adminDir !== null) yield* undoStoppedRemoval(checkoutPath, adminDir);
        const changes = yield* localChangesReason(
          checkoutPath,
          checkoutPath,
          nestedCheckouts,
          phase,
          gitlinks,
        );
        if (changes !== null) return { keep: changes, force: false, bytes: null };
        const { bytes, reason: measureReason } = yield* measureWorktreeBounded(
          checkoutPath,
          true,
          phase === "teardown" ? nestedCheckouts : undefined,
        );
        if (measureReason !== null) return { keep: measureReason, force: false, bytes };
        if (yield* settingsChanged)
          return { keep: "settings changed since check", force: false, bytes };
        // Before anything is deleted: a submodule may be the reason this checkout stays whole.
        const submodules = yield* submoduleRemoval(
          checkoutPath,
          gitlinks,
          phase === "teardown" ? nestedCheckouts : undefined,
        );
        if (submodules.reason !== null)
          return { keep: submodules.reason, force: submodules.force, bytes };
        const force =
          submodules.force || (yield* nestedGitlinksOnly(checkoutPath, nestedCheckouts));
        return {
          keep: yield* localChangesReason(checkoutPath, checkoutPath, nestedCheckouts, phase),
          force,
          bytes,
        };
      },
      Effect.catch((error) =>
        Effect.succeed({ keep: cleanupFailureReason(error), force: false, bytes: null }),
      ),
    );
    // Screening can reuse path observations across owners. Removal checks resolve paths again.
    const canonicalPaths = new Map<string, string>();
    const missingPaths = new Set<string>();
    const canonicalForScreening = Effect.fnUntraced(function* (target: string) {
      const resolved = path.resolve(target);
      if (isWslSharePath(target)) return resolved;
      const cached = canonicalPaths.get(resolved);
      if (cached !== undefined) return cached;
      const realPath = yield* realPathIfPresent(resolved);
      if (realPath === null) missingPaths.add(resolved);
      const canonical = realPath ?? resolved;
      canonicalPaths.set(resolved, canonical);
      return canonical;
    });
    const deletedRows = yield* sql<{ payload_json: string; workspaceRoot: string }>`
          SELECT t.payload_json, p.workspace_root AS "workspaceRoot"
          FROM orchestration_v2_projection_threads t
            INDEXED BY orchestration_v2_projection_threads_deleted_worktree_idx
          JOIN projection_projects p ON p.project_id = t.project_id
          WHERE t.deleted_at IS NOT NULL
            AND CASE WHEN json_valid(t.payload_json)
              THEN json_extract(t.payload_json, '$.worktreePath') END IS NOT NULL
        `.pipe(NodeSqliteClient.readOnly);
    // Without a branch, only a direct child of the project's own scratch root is attributable.
    const deletedThreads = yield* Effect.filter(
      yield* Effect.forEach(deletedRows, (row) =>
        decodeCleanupThread(row.payload_json).pipe(
          Effect.map((thread) => ({ ...thread, workspaceRoot: row.workspaceRoot })),
        ),
      ),
      (thread) =>
        Effect.gen(function* () {
          if (thread.worktreePath === null) return false;
          if (thread.branch !== null) return true;
          if (
            realScratchRoot === null ||
            path.resolve(thread.workspaceRoot) !== scratchRoot ||
            path.dirname(path.resolve(thread.worktreePath)) !== scratchRoot
          )
            return false;
          const worktreeKey = yield* canonicalForScreening(thread.worktreePath);
          return pathKey(path.dirname(worktreeKey)) === pathKey(realScratchRoot);
        }),
    );
    const snapshot = yield* readThreads();
    const threadsById = new Map(snapshot.threads.map((thread) => [thread.id, thread]));
    const projectsById = new Map(snapshot.projects.map((entry) => [entry.id, entry]));
    const previewLeases = yield* previewsProtectingWorktrees();
    if (previewLeases === null) return { waiting: true, kept };
    const worktreeProtectionInventory = yield* Effect.cached(
      suspensionRegistry.snapshotWorktreeProtection,
    );
    const screenSavedWorkspace = Effect.fn("StorageCleanup.screenSavedWorkspace")(function* (
      workspacePath: string,
    ) {
      const observed = yield* worktreeProtectionInventory.pipe(
        Effect.flatMap((protect) => protect(workspacePath)),
        Effect.option,
      );
      return Option.isSome(observed) && observed.value === null
        ? null
        : yield* savedWorkspaceProtection(workspacePath);
    });
    // Failures are cached too, so one broken repository costs one fetch per sweep.
    const refreshedDefaultRefs = new Map<string, Map<string, Exit.Exit<void, GitCommandError>>>();
    const defaultBranches = new Map<string, string | null>();
    // Pre-lease screening caches project realPaths per sweep; under-lease checks always resolve afresh.
    const projectRealPaths = new Map<string, string>();
    const resolveDefaultBranch = Effect.fnUntraced(function* (
      repositoryCwd: string,
      remote: string,
    ) {
      const defaultBranchKey = `${repositoryCwd}\0${remote}`;
      let branch = defaultBranches.get(defaultBranchKey);
      if (branch !== undefined) return branch;
      branch = yield* git.resolveDefaultBranchName(repositoryCwd, remote);
      // Without a local HEAD ref, only the remote can identify its default;
      // a conventional name may be a feature branch.
      if (branch === null) {
        branch = yield* git
          .execute({
            operation: "StorageCleanup.resolveDefaultBranch",
            cwd: repositoryCwd,
            args: ["ls-remote", "--symref", "--", remote, "HEAD"],
            timeoutMs: 20_000,
          })
          .pipe(
            Effect.map(
              (result) => /^ref: refs\/heads\/(.+)\tHEAD\r?$/m.exec(result.stdout)?.[1] ?? null,
            ),
            Effect.orElseSucceed(() => null),
          );
      }
      defaultBranches.set(defaultBranchKey, branch);
      return branch;
    });
    const occupiesKey = (
      worktreeKeys: ReadonlyArray<string>,
      targetKey: string,
      canonicalKey: string,
    ) => {
      for (const worktreeKey of worktreeKeys) {
        if (
          targetKey === worktreeKey ||
          canonicalKey === worktreeKey ||
          insideKey(worktreeKey, targetKey) ||
          insideKey(worktreeKey, canonicalKey)
        )
          return true;
      }
      return false;
    };
    // A cwd in a deleted folder cannot be resolved, so stored spellings are compared too.
    const occupies = Effect.fnUntraced(function* (
      worktreePaths: ReadonlyArray<string>,
      target: string,
    ) {
      const worktreeKeys = worktreePaths.map(pathKey);
      const targetKey = pathKey(target);
      if (occupiesKey(worktreeKeys, targetKey, targetKey)) return true;
      return occupiesKey(worktreeKeys, targetKey, pathKey(yield* canonicalWorkspacePath(target)));
    });
    const hasWorktreeTerminal = Effect.fnUntraced(function* (worktreePaths: ReadonlyArray<string>) {
      for (const terminal of yield* terminals.listMetadata) {
        if (terminal.status !== "starting" && terminal.status !== "running") continue;
        if (
          (terminal.worktreePath !== null &&
            (yield* occupies(worktreePaths, terminal.worktreePath))) ||
          (yield* occupies(worktreePaths, terminal.cwd))
        )
          return true;
      }
      return false;
    });
    const readActiveSessions = Effect.fn("StorageCleanup.readActiveSessions")(function* () {
      const sessionRows = yield* sql<{ payload_json: string }>`
        SELECT payload_json FROM orchestration_v2_projection_provider_sessions
        WHERE rowid IN (
          SELECT rowid FROM orchestration_v2_projection_provider_sessions
            INDEXED BY orchestration_v2_projection_provider_sessions_instance_status_idx
          WHERE status <> 'stopped'
        )
      `.pipe(NodeSqliteClient.readOnly);
      return yield* Effect.forEach(sessionRows, (row) => decodeCleanupSession(row.payload_json));
    });
    let sweepSessions: Effect.Success<ReturnType<typeof readActiveSessions>> | undefined;
    const sequence = yield* readApplicationSequence();
    const ownedPaths = yield* Effect.forEach(
      [...snapshot.threads.filter((thread) => thread.worktreePath !== null), ...deletedThreads],
      (thread) =>
        Effect.gen(function* () {
          return {
            thread,
            recordedPath: path.resolve(thread.worktreePath!),
            canonicalPath: yield* canonicalForScreening(thread.worktreePath!),
          };
        }),
      { concurrency: 8 },
    );
    const livePaths = ownedPaths.filter((owner) => !("workspaceRoot" in owner.thread));
    const groups = Map.groupBy(ownedPaths, (owner) => owner.canonicalPath);
    const candidates = [...groups.values()];
    const historicalRows = yield* sql<{ threadId: ThreadId; worktreePath: string | null }>`
      SELECT thread_id AS "threadId", json_extract(payload_json, '$.worktreePath') AS "worktreePath"
      FROM orchestration_v2_projection_threads
    `;
    const legacyRows = yield* worktreeCleanup.historicalWorktreeOwners;
    const historicalOwners = new Map<string, Set<string>>();
    for (const owner of [...historicalRows, ...legacyRows]) {
      if (owner.worktreePath === null) continue;
      const cwd = yield* canonicalForScreening(owner.worktreePath);
      let ids = historicalOwners.get(cwd);
      if (ids === undefined) historicalOwners.set(cwd, (ids = new Set()));
      ids.add(owner.threadId);
    }
    let sweepProviderGuard: Effect.Success<ReturnType<typeof makeProviderSessionGuard>> | undefined;
    for (const owners of candidates) {
      if (automaticWork?.paths != null && !automaticWork.paths.has(owners[0]!.canonicalPath))
        continue;
      const group = owners.flatMap((owner) =>
        "workspaceRoot" in owner.thread ? [] : [owner.thread],
      );
      const familyRoot = worktreeOwner(owners.map((owner) => owner.thread));
      const familyOwner =
        familyRoot !== undefined &&
        (!("workspaceRoot" in familyRoot) ||
          resolveWorktreeCleanup(serverSettings, familyRoot.projectId).worktreeOnDelete)
          ? familyRoot
          : familyRoot !== undefined
            ? worktreeOwner(group)
            : undefined;
      const thread =
        familyOwner ??
        (
          owners.find((owner) =>
            worktreeCleanupEnabled(resolveWorktreeCleanup(serverSettings, owner.thread.projectId)),
          ) ?? owners[0]!
        ).thread;
      const settings = resolveWorktreeCleanup(serverSettings, thread.projectId);
      if (!worktreeCleanupEnabled(settings) || isWslSharePath(thread.worktreePath!)) continue;
      const worktreePath = owners[0]!.canonicalPath;
      const liveOwners = owners.filter((owner) => !("workspaceRoot" in owner.thread));
      const ownerIds = new Set<string>(owners.map((owner) => owner.thread.id));
      const unresolvedHistoricalOwner = [...(historicalOwners.get(worktreePath) ?? [])].some(
        (id) => !ownerIds.has(id),
      );
      const worktreePaths = [
        ...new Set([worktreePath, ...owners.map((owner) => owner.recordedPath)]),
      ];
      // No project threads have no branch; their folders sit directly in the scratch root.
      const scratch =
        thread.branch === null &&
        realScratchRoot !== null &&
        pathKey(path.dirname(worktreePath)) === pathKey(realScratchRoot);
      const activityAt = Math.max(...group.map(storageCleanupActivityAt));
      const deleted = "workspaceRoot" in thread;
      const settlementChain = deleted
        ? []
        : worktreeSettlementChain(thread, threadsById, now, serverSettings);
      const settledThread = settlementChain.at(-1);
      const project = deleted
        ? { workspaceRoot: thread.workspaceRoot }
        : projectsById.get(thread.projectId);
      const entry: CleanupWorkingEntry = {
        kind: "worktree",
        outcome: "kept",
        reason: "",
        path: worktreePath,
        projectPath: project?.workspaceRoot ?? null,
        threadId: thread.id,
        threadTitle: thread.title,
        bytes: null,
        files: null,
      };
      const keep = (reason: string) => {
        if (deleted && settings.worktreeOnDelete) kept.push(worktreePath);
        entries.push({
          ...entry,
          outcome: reason.startsWith(WORKSPACE_REVIEW_REQUIRED_PREFIX) ? "failed" : "kept",
          reason: sentence(reason),
        });
      };
      // Reasons a provider session stop or finished deletion work can clear.
      const waitForStop = (reason: string) => {
        if (deleted && settings.worktreeOnDelete) waiting = true;
        return reason;
      };
      const decisionStart = entries.length;
      const allArchived = owners.every((owner) => owner.thread.archivedAt !== null);
      const policiesUnchanged = (current: ServerSettings) =>
        current.autoResumeLimitedThreads === serverSettings.autoResumeLimitedThreads &&
        current.snoozeLimitedThreads === serverSettings.snoozeLimitedThreads &&
        current.worktreesDirectory === serverSettings.worktreesDirectory &&
        Equal.equals(
          current.previousWorktreesDirectories,
          serverSettings.previousWorktreesDirectories,
        ) &&
        owners.every((owner) =>
          Equal.equals(
            resolveWorktreeCleanup(current, owner.thread.projectId),
            resolveWorktreeCleanup(serverSettings, owner.thread.projectId),
          ),
        );
      let repositoryIdentity: { worktree: string; project: string } | undefined;
      const sameRepository = Effect.fnUntraced(function* () {
        if (project === undefined) return false;
        const common = yield* git.execute({
          operation: "StorageCleanup.worktreeRepository",
          cwd: worktreePath,
          args: ["rev-parse", "--path-format=absolute", "--git-common-dir"],
          maxOutputBytes: 64 * 1024,
          allowNonZeroExit: true,
        });
        const expected = yield* git.execute({
          operation: "StorageCleanup.worktreeRepository",
          cwd: project.workspaceRoot,
          args: ["rev-parse", "--path-format=absolute", "--git-common-dir"],
          maxOutputBytes: 64 * 1024,
          allowNonZeroExit: true,
        });
        if (
          common.exitCode !== 0 ||
          expected.exitCode !== 0 ||
          common.stdoutTruncated ||
          expected.stdoutTruncated ||
          common.stderrTruncated ||
          expected.stderrTruncated
        )
          return false;
        const actualPath = common.stdout.trim();
        const expectedPath = expected.stdout.trim();
        if (
          !path.isAbsolute(actualPath) ||
          !path.isAbsolute(expectedPath) ||
          actualPath.includes("\n") ||
          expectedPath.includes("\n")
        )
          return false;
        const actualCommon = yield* fs.realPath(actualPath);
        const projectCommon = yield* fs.realPath(expectedPath);
        // A project can move clones; neither repository may change during this sweep.
        if (
          repositoryIdentity !== undefined &&
          (repositoryIdentity.worktree !== actualCommon ||
            repositoryIdentity.project !== projectCommon)
        )
          return false;
        let mappings = 0;
        let projectPresent = false;
        for (const currentProject of yield* projectStore.listShells()) {
          if (isWslSharePath(currentProject.workspaceRoot)) continue;
          if (currentProject.id !== thread.projectId) continue;
          const repository = yield* git.execute({
            operation: "StorageCleanup.worktreeRepository",
            cwd: currentProject.workspaceRoot,
            args: ["rev-parse", "--path-format=absolute", "--git-common-dir"],
            allowNonZeroExit: true,
            env: { LC_ALL: "C" },
            maxOutputBytes: 64 * 1024,
          });
          if (
            repository.exitCode !== 0 &&
            !repository.stdoutTruncated &&
            !repository.stderrTruncated &&
            repository.stderr.toLowerCase().includes("not a git repository")
          )
            continue;
          const commonPath = repository.stdout.trim();
          if (
            repository.exitCode !== 0 ||
            repository.stdoutTruncated ||
            repository.stderrTruncated ||
            !path.isAbsolute(commonPath) ||
            commonPath.includes("\n")
          )
            return false;
          const currentCommon = yield* fs.realPath(commonPath);
          if (
            currentProject.id === thread.projectId &&
            path.resolve(currentProject.workspaceRoot) === path.resolve(project.workspaceRoot)
          )
            projectPresent = currentCommon === projectCommon;
          if (currentCommon === actualCommon) {
            if (
              currentProject.id !== thread.projectId ||
              path.resolve(currentProject.workspaceRoot) !== path.resolve(project.workspaceRoot)
            )
              return false;
            mappings++;
          }
        }
        if (!projectPresent || mappings !== (actualCommon === projectCommon ? 1 : 0)) return false;
        repositoryIdentity = { worktree: actualCommon, project: projectCommon };
        return true;
      });
      yield* Effect.gen(function* () {
        const taskFolder = yield* taskFolders.find(worktreePath);
        // Terminals, sessions and project folders anywhere in a task folder protect all of it.
        const guardedPath = taskFolder?.root ?? worktreePath;
        if (missingPaths.has(guardedPath)) return;
        const guardedPaths =
          taskFolder === null
            ? worktreePaths
            : [
                ...new Set([
                  ...worktreePaths,
                  guardedPath,
                  yield* canonicalWorkspacePath(guardedPath),
                ]),
              ];
        const exists = yield* fs.exists(guardedPath).pipe(
          // A stored path under a regular file cannot exist, but access() fails with ENOTDIR.
          Effect.catchIf(
            (error) =>
              error.cause instanceof Error &&
              "code" in error.cause &&
              error.cause.code === "ENOTDIR",
            () => Effect.succeed(false),
          ),
        );
        // Threads bound to another checkout or a subdirectory inside the removed folder share it.
        const guardedKeys = guardedPaths.map(pathKey);
        const checkoutKey = pathKey(worktreePath);
        const threadsElsewhereInFolder = (
          paths: ReadonlyArray<{ readonly recordedPath: string; readonly canonicalPath: string }>,
        ) => {
          let count = 0;
          for (const { recordedPath, canonicalPath } of paths) {
            const canonicalKey = pathKey(canonicalPath);
            if (
              canonicalKey !== checkoutKey &&
              occupiesKey(guardedKeys, pathKey(recordedPath), canonicalKey)
            )
              count++;
          }
          return count;
        };
        if (!exists) return;
        const savedProtection = scratch
          ? yield* savedWorkspaceProtection(worktreePath)
          : yield* screenSavedWorkspace(worktreePath);
        if (savedProtection !== null) return keep(savedProtection);
        const preserveScratch =
          scratch &&
          project !== undefined &&
          path.resolve(project.workspaceRoot) === scratchRoot &&
          owners.some((owner) => path.dirname(owner.recordedPath) === scratchRoot) &&
          (deleted || allArchived || settledThread === undefined);
        if (preserveScratch) {
          const scratchActivityAt = Math.max(
            ...owners.map(({ thread: owner }) =>
              "workspaceRoot" in owner
                ? (storageCleanupDeletedActivityAt(owner, null) ?? now)
                : Math.max(
                    storageCleanupActivityAt(owner),
                    owner.archivedAt === null ? 0 : DateTime.toEpochMillis(owner.archivedAt),
                  ),
            ),
          );
          // Re-run the same eligibility proof at every preservation/removal boundary.
          // Saving publishes its own summary, so compare activity and ownership fields,
          // rather than treating that expected publication as new user activity.
          const scratchBlocked = Effect.fnUntraced(
            function* (physicalPath = worktreePath) {
              if (!policiesUnchanged(yield* settingsService.getSettings))
                return "scratch workspace cleanup settings changed";
              if (
                owners.some(
                  (owner) =>
                    resolveWorktreeCleanup(serverSettings, owner.thread.projectId)
                      .worktreeAfterDays === null,
                )
              )
                return "scratch workspace cleanup is disabled for an owner";
              if (
                owners.some(
                  (owner) => owner.thread.archivedAt === null && owner.thread.deletedAt === null,
                )
              )
                return "scratch workspace belongs to a thread that is not archived or deleted";
              if (yield* fs.exists(path.join(physicalPath, ".git")))
                return "scratch workspace contains Git metadata";
              const unverifiedUse = yield* suspensionRegistry.unverifiedUse([
                worktreePath,
                ...owners.map((owner) => owner.recordedPath),
              ]);
              const savedActivityAt = Math.max(
                0,
                unverifiedUse === null ? 0 : Date.parse(unverifiedUse),
                ...(yield* suspensionRegistry.list)
                  .flatMap((record) =>
                    record.kind === "scratch" &&
                    !record.detached &&
                    [record.path, ...record.aliases].includes(worktreePath)
                      ? [record.lastWorkspaceUseAt, record.summary.lastRestoredAt]
                      : [],
                  )
                  .filter((value): value is string => value != null)
                  .map((value) => Date.parse(value)),
              );
              if (
                owners.some(
                  (owner) =>
                    Math.max(scratchActivityAt, savedActivityAt) >=
                    now -
                      resolveWorktreeCleanup(serverSettings, owner.thread.projectId)
                        .worktreeAfterDays! *
                        DAY_MS,
                )
              )
                return "scratch workspace is still within the inactivity limit";
              const realRoot = yield* fs.realPath(scratchRoot);
              if (
                realRoot !== path.join(yield* fs.realPath(config.baseDir), "scratch") ||
                path.dirname(worktreePath) !== realRoot
              )
                return "scratch workspace is outside the managed scratch folder or is a symbolic link";
              for (const owner of owners) {
                if (
                  owner.thread.branch !== null ||
                  owner.thread.projectId !== thread.projectId ||
                  (physicalPath === worktreePath &&
                    (yield* fs.realPath(owner.recordedPath)) !== worktreePath) ||
                  (physicalPath !== worktreePath && (yield* fs.exists(owner.recordedPath))) ||
                  path.join(
                    yield* fs.realPath(path.dirname(owner.recordedPath)),
                    path.basename(owner.recordedPath),
                  ) !== worktreePath
                )
                  return "scratch workspace ownership or location is ambiguous";
                if (
                  !("workspaceRoot" in owner.thread) &&
                  !storageCleanupThreadIdle(owner.thread, now, serverSettings)
                )
                  return "scratch workspace owner is running or has pending work";
                if (pendingSettleScripts.has(owner.thread.id))
                  return waitForStop("settle script is queued");
                if (yield* hasPendingWorkspaceWork(owner.thread.id))
                  return "scratch workspace owner has pending workspace work";
                const current = yield* projections.getThreadShell(owner.thread.id);
                if ("workspaceRoot" in owner.thread) {
                  if (current !== null) return "scratch workspace owner changed since check";
                  const pending = yield* sql<{ status: string }>`
                  SELECT status FROM orchestration_v2_effect_outbox
                  WHERE thread_id = ${owner.thread.id} AND status NOT IN ('succeeded', 'cancelled')
                `.pipe(NodeSqliteClient.readOnly);
                  if (pending.length > 0) return "scratch workspace deletion is still pending";
                } else if (
                  current === null ||
                  !storageCleanupThreadIdle(current, now, serverSettings) ||
                  current.worktreePath !== owner.thread.worktreePath ||
                  current.branch !== null ||
                  current.projectId !== owner.thread.projectId ||
                  !Equal.equals(current.archivedAt, owner.thread.archivedAt) ||
                  storageCleanupActivityAt(current) !== storageCleanupActivityAt(owner.thread)
                )
                  return "scratch workspace owner changed since check";
                const providerGuard = (sweepProviderGuard ??= yield* makeProviderSessionGuard());
                if (yield* providerGuard(worktreePath, owner.thread.id))
                  return "scratch workspace has a live provider session";
                if (yield* hasWorktreeTerminal([owner.recordedPath]))
                  return "scratch workspace has an open terminal";
              }
              if (
                unresolvedHistoricalOwner ||
                (yield* ownershipChangedSince(sequence, {
                  cwd: worktreePath,
                  projectId: thread.projectId,
                  branch: null,
                  threads: [...snapshot.threads, ...deletedThreads],
                  projects: snapshot.projects,
                }))
              )
                return "scratch workspace ownership changed since check";
              if (yield* containsProjectRoot([physicalPath], yield* projectStore.listShells()))
                return "scratch workspace contains a project checkout";
              const protectedPaths = yield* previewsProtectingWorktrees();
              if (
                previewUsesWorktree(worktreePath, protectedPaths) ||
                previewUsesWorktree(physicalPath, protectedPaths)
              )
                return "preview is still using the scratch workspace";
              if (yield* hasWorktreeTerminal([worktreePath, physicalPath]))
                return "scratch workspace has an open terminal";
              return yield* WorktreeConsumers.worktreeConsumerReason(physicalPath);
            },
            Effect.orElseSucceed(
              () => "scratch workspace safety checks could not be verified; files were retained",
            ),
          );
          const blocked = yield* scratchBlocked();
          if (blocked !== null) return keep(blocked);
          const removed = yield* savedWorkspaces.suspendScratch({
            path: worktreePath,
            owners: owners.map((owner) => owner.thread),
            recheck: scratchBlocked,
          });
          entries.push({
            ...entry,
            outcome: "removed",
            reason:
              "Scratch workspace has no Git history, so a copy was saved before removal. Restore it from Saved Workspaces.",
            // Preserved payload size is not a measure of reclaimed disk space.
            bytes: null,
            files: removed.files,
          });
          return;
        }
        if (
          deleted &&
          !settings.worktreeOnDelete &&
          !(allArchived && settings.worktreeAfterDays !== null)
        )
          return keep("no rules apply");
        if (
          owners.some(
            (owner) =>
              !worktreeCleanupEnabled(
                resolveWorktreeCleanup(serverSettings, owner.thread.projectId),
              ),
          )
        )
          return keep("whole-worktree cleanup is off for an owner");
        if (unresolvedHistoricalOwner)
          return keep("historical thread ownership could not be resolved");
        const elsewhere = threadsElsewhereInFolder(livePaths);
        if (elsewhere > 0 || (owners.length > 1 && !allArchived && familyOwner === undefined))
          return keep(`shared by ${owners.length + elsewhere} threads`);
        if (owners.some((owner) => owner.thread.projectId !== thread.projectId))
          return keep("shared repository or project ownership is ambiguous");
        if (project === undefined) return keep("project is unavailable");
        for (const owner of owners) {
          if (
            !("workspaceRoot" in owner.thread) &&
            !storageCleanupThreadIdle(owner.thread, now, serverSettings)
          )
            return keep(waitForStop("thread is running or has pending work"));
          if (yield* hasPendingWorkspaceWork(owner.thread.id))
            return keep(waitForStop("thread has pending workspace work"));
        }
        if (thread.branch === null && !scratch && !allArchived) return keep("thread has no branch");
        if (yield* hasWorktreeTerminal(guardedPaths)) return keep(waitForStop("open terminal"));
        if (owners.some(({ thread: owner }) => pendingSettleScripts.has(owner.id)))
          return keep(waitForStop("settle script is queued"));
        if (
          [...group, ...settlementChain.slice(1)].some(
            (member) =>
              member.settledAt !== null &&
              now - Math.max(DateTime.toEpochMillis(member.updatedAt), activityAt) <
                SETTLE_SCRIPT_GRACE_MS,
          )
        )
          return keep(waitForStop("settled moments ago"));
        const old =
          !deleted &&
          settings.worktreeAfterDays !== null &&
          activityAt < now - settings.worktreeAfterDays * DAY_MS;
        const settledFor =
          settledThread?.settledAt == null
            ? null
            : now - Math.max(DateTime.toEpochMillis(settledThread.settledAt), activityAt);
        const settledDays = settledFor === null ? null : Math.floor(settledFor / DAY_MS);
        const settled =
          settledFor !== null &&
          settings.worktreeSettledAfterDays !== null &&
          settledFor >= settings.worktreeSettledAfterDays * DAY_MS;
        // A worktree is unchanged before its first commit, so only finished threads qualify.
        const unchangedApplies =
          settings.worktreeUnchanged && (settledThread !== undefined || thread.archivedAt !== null);
        const archived = allArchived && settings.worktreeAfterDays !== null;
        let eligible = archived || deleted || old || settled;
        let removalReason = archived
          ? "all thread owners are archived"
          : deleted
            ? "thread was deleted"
            : old
              ? `inactive for ${formatDays(Math.floor((now - activityAt) / DAY_MS))}`
              : `settled for ${formatDays(settledDays)}`;
        const notDueReason =
          !deleted && settings.worktreeAfterDays !== null
            ? `inactive for ${Math.floor((now - activityAt) / DAY_MS)} of ${formatDays(settings.worktreeAfterDays)}`
            : settings.worktreeSettledAfterDays !== null
              ? settledFor === null
                ? "not settled"
                : `settled for ${settledDays} of ${formatDays(settings.worktreeSettledAfterDays)}`
              : settings.worktreeOnMerge
                ? "not merged"
                : unchangedApplies
                  ? "has commits beyond the default branch"
                  : settings.worktreeUnchanged
                    ? "not settled"
                    : "no rules apply";
        // The merge and unchanged rules read Git, which a scratch folder does not have.
        if (scratch && !eligible)
          return keep(
            settings.worktreeAfterDays !== null || settings.worktreeSettledAfterDays !== null
              ? notDueReason
              : "no rules apply",
          );
        // Only Git-based rules can make a not-yet-due worktree eligible, so skip Git otherwise.
        if (!eligible && !unchangedApplies && !settings.worktreeOnMerge) return keep(notDueReason);
        const recordedBranches = owners.map((owner) => owner.thread.branch);
        // Screening can reuse sweep observations. Under the workspace leases, re-read before removal.
        const blockedSinceCheck = Effect.fnUntraced(function* (
          fresh: boolean,
          checkedBranch = thread.branch,
        ) {
          const savedProtection =
            fresh || scratch
              ? yield* savedWorkspaceProtection(worktreePath)
              : yield* screenSavedWorkspace(worktreePath);
          if (savedProtection !== null) return savedProtection;
          if (generatedBuildReviewProtection(worktreePath))
            return "reviewed build content protects this worktree";
          const latestProjects = fresh ? yield* projectStore.listShells() : snapshot.projects;
          if (!policiesUnchanged(yield* settingsService.getSettings))
            return "settings changed since check";
          if (
            yield* ownershipChangedSince(sequence, {
              cwd: worktreePath,
              projectId: thread.projectId,
              branch: checkedBranch,
              branches: recordedBranches,
              threads: [...snapshot.threads, ...deletedThreads],
              projects: snapshot.projects,
            })
          )
            return "thread or project ownership changed since check";
          if (
            yield* containsProjectRoot(
              guardedPaths,
              [project, ...latestProjects],
              fresh ? undefined : projectRealPaths,
            )
          )
            return "contains a project checkout";
          const latestPreviewLeases = fresh ? yield* previewsProtectingWorktrees() : previewLeases;
          if (guardedPaths.some((cwd) => previewUsesWorktree(cwd, latestPreviewLeases)))
            return "preview is still using the worktree";
          if (yield* hasWorktreeTerminal(guardedPaths)) return waitForStop("open terminal");
          if (owners.some(({ thread: owner }) => pendingSettleScripts.has(owner.id)))
            return waitForStop("settle script is queued");
          if (fresh) {
            const bindings = yield* projections.getThreadWorktreePaths({ includeArchived: true });
            const latestBindings = yield* Effect.forEach(bindings, (binding) =>
              canonicalWorkspacePath(binding.worktreePath).pipe(
                Effect.map((canonicalPath) => ({
                  threadId: binding.threadId,
                  canonicalPath,
                  recordedPath: binding.worktreePath,
                })),
              ),
            );
            const latestElsewhere = threadsElsewhereInFolder(latestBindings);
            if (latestElsewhere > 0) return `shared by ${owners.length + latestElsewhere} threads`;
            const latestPaths = latestBindings
              .filter((binding) => pathKey(binding.canonicalPath) === pathKey(worktreePath))
              .map((binding) => binding.threadId);
            if (latestPaths.some((id) => pendingSettleScripts.has(id)))
              return waitForStop("settle script is queued");
            const latest = (yield* Effect.forEach(
              [...new Set([...latestPaths, ...liveOwners.map((owner) => owner.thread.id)])],
              (id) => projections.getThreadShell(id),
              { concurrency: 8 },
            )).filter((entry) => entry !== null);
            const latestKeys = new Map(
              yield* Effect.forEach(latest, (shell) =>
                (shell.worktreePath === null
                  ? Effect.succeed<string | null>(null)
                  : canonicalWorkspacePath(shell.worktreePath).pipe(Effect.map(pathKey))
                ).pipe(Effect.map((key) => [shell.id, key] as const)),
              ),
            );
            const latestOwner = worktreeOwner(deleted ? [thread, ...latest] : latest);
            if (
              (familyOwner !== undefined &&
                (latestOwner?.id !== familyOwner.id ||
                  latestOwner?.branch !== familyOwner.branch)) ||
              latest.length !== liveOwners.length ||
              liveOwners.some((owner) => {
                const current = latest.find((entry) => entry.id === owner.thread.id);
                return (
                  current === undefined ||
                  !storageCleanupThreadIdle(current, now, serverSettings) ||
                  current.branch !== owner.thread.branch ||
                  current.projectId !== owner.thread.projectId ||
                  !Equal.equals(current.archivedAt, owner.thread.archivedAt) ||
                  (current.settledAt !== null &&
                    !Equal.equals(current.updatedAt, owner.thread.updatedAt)) ||
                  !Equal.equals(current.settledAt, owner.thread.settledAt) ||
                  current.worktreePath !== owner.thread.worktreePath ||
                  latestKeys.get(current.id) !== pathKey(worktreePath) ||
                  storageCleanupActivityAt(current) !==
                    storageCleanupActivityAt(owner.thread as OrchestrationV2ThreadShell)
                );
              })
            )
              return waitForStop("thread activity or shared worktree changed since check");
            if (settlementChain.length > 1) {
              const ancestors = yield* Effect.forEach(
                settlementChain.slice(1),
                (ancestor) => projections.getThreadShell(ancestor.id),
                { concurrency: 8 },
              );
              const latestSettlement = worktreeSettlementChain(
                latest.find((shell) => shell.id === thread.id)!,
                new Map(
                  [...latest, ...ancestors.filter((ancestor) => ancestor !== null)].map(
                    (ancestor) => [ancestor.id, ancestor],
                  ),
                ),
                now,
                serverSettings,
              ).at(-1);
              if (
                latestSettlement?.id !== settledThread?.id ||
                !Equal.equals(latestSettlement?.settledAt, settledThread?.settledAt) ||
                !Equal.equals(latestSettlement?.updatedAt, settledThread?.updatedAt)
              )
                return "parent settlement changed since check";
            }
          }
          for (const owner of owners) {
            if (yield* hasPendingWorkspaceWork(owner.thread.id))
              return waitForStop("thread has pending workspace work");
            if ("workspaceRoot" in owner.thread) {
              // Failed effects keep the checkout, but only pending effects can wake cleanup.
              const pending = yield* sql<{ status: string }>`
                SELECT status FROM orchestration_v2_effect_outbox
                WHERE thread_id = ${owner.thread.id} AND status NOT IN ('succeeded', 'cancelled')
              `.pipe(NodeSqliteClient.readOnly);
              if (pending.some((row) => row.status !== "failed"))
                return waitForStop("thread deletion is still pending");
              if (pending.length > 0) return "thread deletion is still pending";
            }
          }
          // Sessions can outlive their run and can be shared across app threads.
          const sessions = fresh
            ? yield* readActiveSessions()
            : (sweepSessions ??= yield* readActiveSessions());
          // Ready persisted sessions may have released their runtime; only live sessions protect the path.
          for (const session of sessions) {
            if (
              (yield* occupies(guardedPaths, session.cwd)) &&
              (yield* providerSessions.isLive(session.id))
            )
              return waitForStop("provider session is still open");
          }
          const consumerRoot =
            taskFolder === null ? worktreePath : yield* canonicalWorkspacePath(guardedPath);
          const providerGuard = (sweepProviderGuard ??= yield* makeProviderSessionGuard());
          for (const owner of owners) {
            if (yield* providerGuard(consumerRoot, owner.thread.id))
              return waitForStop("provider session is still open");
            if (yield* hasWorktreeTerminal([owner.recordedPath]))
              return waitForStop("open terminal");
            if ((yield* canonicalWorkspacePath(owner.recordedPath)) !== worktreePath)
              return "worktree location changed";
            if (scratch) {
              const realParent = yield* fs.realPath(path.dirname(owner.recordedPath));
              if (worktreePath !== path.join(realParent, path.basename(owner.recordedPath)))
                return "folder is a symbolic link";
            }
          }
          return yield* fresh
            ? WorktreeConsumers.worktreeConsumerReason(consumerRoot)
            : WorktreeConsumers.screenWorktreeConsumerReason(consumerRoot);
        });
        const settingsChangedSinceCheck = settingsService.getSettings.pipe(
          Effect.map((current) => !policiesUnchanged(current)),
        );
        if (scratch) {
          for (const owner of owners) {
            const realParent = yield* fs.realPath(path.dirname(owner.recordedPath));
            if (worktreePath !== path.join(realParent, path.basename(owner.recordedPath)))
              return keep("folder is a symbolic link");
          }
          const threadIds = owners.map((owner) => owner.thread.id);
          const blocked =
            (yield* scratchKeepReason(worktreePath, threadIds, settings, false)) ??
            (yield* blockedSinceCheck(false));
          if (blocked !== null) return keep(blocked);
          const inspection = yield* measureWorktreeBounded(worktreePath, "plain-folder");
          if (inspection.reason !== null) return keep(inspection.reason);
          return yield* Effect.gen(function* () {
            // Walked again under the lease: a repository deleted with the folder is gone for good.
            const finalInspection = yield* measureWorktreeBounded(worktreePath, "plain-folder");
            if (finalInspection.reason !== null) return keep(finalInspection.reason);
            // The walk takes time, so the cheap checks run last, right before removal.
            const blockedWhileMeasuring =
              (yield* scratchKeepReason(worktreePath, threadIds, settings, true)) ??
              (yield* blockedSinceCheck(true));
            if (blockedWhileMeasuring !== null) return keep(blockedWhileMeasuring);
            if (yield* settingsChangedSinceCheck) return keep("settings changed since check");
            yield* fs.remove(worktreePath, { recursive: true });
            entries.push({
              ...entry,
              outcome: "removed",
              reason: sentence(removalReason),
              bytes: inspection.bytes,
            });
            // The stored path stays so the next turn recreates the folder, empty.
            yield* Effect.logInfo("storage cleanup removed scratch folder", {
              threadId: thread.id,
            });
          }).pipe((effect) =>
            [...new Set(worktreePaths)]
              .sort()
              .reduceRight((leased, cwd) => withWorkspaceLease(cwd, leased), effect),
          );
        }
        if (guardedPaths.some((cwd) => previewUsesWorktree(cwd, previewLeases)))
          return keep("preview is still using the worktree");
        // `projectHead` is the project checkout's commit the merge or unchanged rule passed; null
        // when age, settling or deletion removes the folder whatever its commits. `mergedHead` is
        // set when that commit is on no branch and a merged pull request holds it. `trackedHeads`
        // are the tracked checkouts' commits whose merged pull requests passed the merge rule.
        const removeTaskFolder = Effect.fnUntraced(function* (
          taskFolder: TaskFolder,
          projectHead: string | null,
          mergedHead?: string,
          trackedHeads: ReadonlyMap<string, string> | null = null,
          checkedBranch = thread.branch,
        ) {
          const blockedTaskFolder = yield* blockedSinceCheck(false, checkedBranch);
          if (blockedTaskFolder !== null) return keep(blockedTaskFolder);
          return yield* Effect.gen(function* () {
            const blockedSinceLease = yield* blockedSinceCheck(true, checkedBranch);
            if (blockedSinceLease !== null) return keep(blockedSinceLease);
            if (yield* settingsChangedSinceCheck) return keep("settings changed since check");
            const checkoutBytes = new Map<string, number | null>();
            const adminDirs = new Map<string, string>();
            // Each checkout passes the checks a single worktree does, or it stays.
            const result = yield* taskFolders.remove({
              root: taskFolder.root,
              force: false,
              forget: deleted,
              projectCommands: owners.every(
                ({ thread }) =>
                  TaskFolders.projectCommandsForLink(thread.linkOrigin) === "permitted",
              )
                ? "permitted"
                : "request-not-permitted",
              inspect: (checkout, phase) =>
                worktreeAdminDir(checkout.worktreePath).pipe(
                  Effect.map((adminDir) => adminDirs.set(checkout.worktreePath, adminDir)),
                  Effect.ignore,
                  Effect.andThen(
                    inspectCheckout(
                      checkout.worktreePath,
                      phase,
                      settingsChangedSinceCheck,
                      // Teardown inspects every checkout; removal processes nested checkouts first.
                      new Set(
                        taskFolder.repositories
                          .filter((nested) => inside(checkout.worktreePath, nested.worktreePath))
                          .map((nested) =>
                            path
                              .relative(checkout.worktreePath, nested.worktreePath)
                              .split(path.sep)
                              .join("/"),
                          ),
                      ),
                      checkout.worktreePath === taskFolder.projectPath ? mergedHead : undefined,
                    ),
                  ),
                  Effect.flatMap(({ keep, force, bytes }) =>
                    Effect.gen(function* () {
                      checkoutBytes.set(checkout.worktreePath, bytes);
                      if (keep !== null) return { keep, force };
                      const blocked = yield* blockedSinceCheck(true, checkedBranch);
                      if (blocked !== null) return { keep: blocked, force: false };
                      // Measuring and inspecting the checkout can take time. Confirm the
                      // commit is still safe to remove while holding the workspace leases.
                      if (projectHead !== null) {
                        const unshipped = yield* unshippedReason(
                          taskFolder,
                          checkout,
                          projectHead,
                          trackedHeads,
                        );
                        if (unshipped !== null) return { keep: unshipped, force: false };
                      }
                      if (yield* settingsChangedSinceCheck)
                        return { keep: "settings changed since check", force: false };
                      return { keep: null, force };
                    }),
                  ),
                  Effect.catch((error) =>
                    Effect.succeed({ keep: cleanupFailureReason(error), force: false }),
                  ),
                  Effect.provideService(FileSystem.FileSystem, fs),
                  Effect.provideService(Path.Path, path),
                ),
            });
            for (const removedPath of result.removed)
              entries.push({
                ...entry,
                path: removedPath,
                outcome: "removed",
                reason: sentence(removalReason),
                bytes: checkoutBytes.get(removedPath) ?? null,
              });
            for (const keptCheckout of result.kept) {
              entries.push({
                ...entry,
                path: keptCheckout.path,
                reason: sentence(keptCheckout.reason),
              });
              const adminDir = adminDirs.get(keptCheckout.path);
              if (adminDir !== undefined)
                yield* noteLeftover(adminDir, { ...entry, path: keptCheckout.path });
            }
            if (result.kept.length > 0 && deleted && settings.worktreeOnDelete)
              kept.push(worktreePath);
            yield* gitManager.invalidateStatus(project.workspaceRoot);
            yield* Effect.logInfo("storage cleanup removed task folder", {
              threadId: thread.id,
              removed: result.removed.length,
              kept: result.kept.length,
            });
          }).pipe((effect) =>
            [...new Set([...worktreePaths, path.resolve(taskFolder.projectPath)])]
              .sort()
              .reduceRight(
                (leased, cwd) => withWorkspaceLease(cwd, leased),
                withProjectRootLease(effect),
              ),
          );
        });
        if (taskFolder !== null && eligible) return yield* removeTaskFolder(taskFolder, null);
        // The merge and unchanged rules read the thread's branch in the project checkout.
        if (taskFolder !== null) {
          if (!taskFolder.projectIsWorktree) return keep(notDueReason);
          // Only the task folder's root was checked above; its checkout may already be gone.
          if (!(yield* fs.exists(worktreePath))) return;
          if ((yield* canonicalWorkspacePath(taskFolder.projectPath)) !== worktreePath)
            return keep(notDueReason);
        }
        const pathReason = yield* worktreePathReason(worktreePath);
        if (pathReason !== null) return keep(pathReason);
        if (
          yield* containsProjectRoot(
            worktreePaths,
            [project, ...snapshot.projects],
            projectRealPaths,
          )
        )
          return keep("contains a project checkout");
        // Moving a project breaks its worktrees' Git link, which would read as a changed branch.
        if (!eligible && !(yield* fs.exists(path.resolve(project.workspaceRoot))))
          return keep("project folder is missing");
        for (const owner of owners) {
          if (
            (yield* fs.realPath(owner.recordedPath)) !== worktreePath ||
            (yield* fs.realPath(path.dirname(owner.recordedPath))).concat(
              path.sep,
              path.basename(owner.recordedPath),
            ) !== worktreePath
          )
            return keep("worktree path is a symlink or its location changed");
        }
        if (!(yield* sameRepository())) return keep("repository and project mapping changed");
        const recordedBranch = recordedBranches.every((branch) => branch === thread.branch)
          ? thread.branch
          : null;
        const head = yield* cleanupHead(
          worktreePath,
          recordedBranch,
          !eligible && settings.worktreeOnMerge,
        );
        if (head === null) {
          const changed = yield* branchChanged(worktreePath, thread.branch);
          return keep(
            changed === "unborn" ? "branch ref is missing" : "repository or branch changed",
          );
        }
        // Check stale refs without status here. The file proof runs only for an eligible checkout.
        const detached =
          head.detached && head.branch === null && !eligible && settings.worktreeOnMerge;
        if (!detached && !(yield* staleBranchesSafe(worktreePath, recordedBranches, head, true))) {
          if (!deleted && (yield* branchChanged(worktreePath, thread.branch))) {
            const protectedReason = yield* followBranch(worktreePath);
            if (protectedReason !== null) return keep(protectedReason);
          }
          return keep("repository or branch changed");
        }
        const keepNotDue = (reason: string) => Effect.sync(() => keep(reason));
        let trackedHeads: ReadonlyMap<string, string> | null = null;
        if (!eligible) {
          const repositoryCwd = path.resolve(project.workspaceRoot);
          const remotes = yield* git.execute({
            operation: "StorageCleanup.listRemotes",
            cwd: repositoryCwd,
            args: ["remote"],
          });
          const remote =
            remotes.stdout.trim() === ""
              ? null
              : yield* git.resolvePrimaryRemoteName(repositoryCwd);
          let branch: string | null | undefined;
          let defaultRef: string;
          // The project checkout has nothing of its own to ship and no pull request to wait for.
          let trackedPullRequests = false;
          if (remote === null) {
            if (!unchangedApplies)
              return yield* keepNotDue(
                settings.worktreeUnchanged
                  ? notDueReason
                  : "no remote is configured for merged-worktree cleanup",
              );
            const projectHead = yield* git.execute({
              operation: "StorageCleanup.resolveProjectBranch",
              cwd: repositoryCwd,
              args: ["symbolic-ref", "--quiet", "HEAD"],
              allowNonZeroExit: true,
            });
            if (projectHead.exitCode !== 0)
              return yield* keepNotDue("project branch is unavailable");
            defaultRef = trimAsciiWhitespace(projectHead.stdout);
            branch = defaultRef.slice("refs/heads/".length);
          } else {
            branch = yield* resolveDefaultBranch(repositoryCwd, remote);
            if (branch === null) return yield* keepNotDue("default branch is unavailable");
            defaultRef = `refs/remotes/${remote}/${branch}`;
            const refreshed =
              refreshedDefaultRefs.get(repositoryCwd) ??
              new Map<string, Exit.Exit<void, GitCommandError>>();
            let refresh = refreshed.get(defaultRef);
            if (refresh === undefined) {
              // A fetch can make another checkout eligible by advancing the shared ref.
              const protectedReason = yield* savedWorkspaceProtection(worktreePath);
              if (protectedReason !== null) return keep(protectedReason);
              refresh = yield* Effect.exit(
                git.fetchRemoteTrackingBranch({
                  cwd: repositoryCwd,
                  remoteName: remote,
                  remoteBranch: branch,
                }),
              );
              refreshed.set(defaultRef, refresh);
              refreshedDefaultRefs.set(repositoryCwd, refreshed);
            }
            yield* refresh;
          }
          const base = yield* git.resolveCommit({
            cwd: worktreePath,
            revision: defaultRef,
          });
          const ancestor = yield* git.execute({
            operation: "StorageCleanup.integratedBranch",
            cwd: worktreePath,
            args: ["merge-base", "--is-ancestor", head.commitSha, base.commitSha],
            allowNonZeroExit: true,
          });
          // A rebase or cherry-pick land rewrites SHAs; patch-equivalent commits still count.
          // Merge commits have no patch id, so `--cherry-pick` never drops them.
          const integrated =
            ancestor.exitCode === 0 ||
            (yield* git
              .execute({
                operation: "StorageCleanup.integratedPatches",
                cwd: worktreePath,
                args: [
                  "rev-list",
                  "--cherry-pick",
                  "--right-only",
                  `${base.commitSha}...${head.commitSha}`,
                ],
                allowNonZeroExit: true,
                appendTruncationMarker: true,
              })
              .pipe(
                Effect.map(
                  (result) =>
                    result.exitCode === 0 &&
                    !result.stdoutTruncated &&
                    trimAsciiWhitespace(result.stdout) === "",
                ),
              ));
          eligible = !detached && integrated && unchangedApplies;
          if (eligible)
            removalReason =
              remote === null
                ? "no commits beyond the project branch"
                : "no commits beyond the default branch";
          // A subagent's isolated branch ships through its parent's pull request or a direct
          // merge, never a pull request of its own, so a finished one counts once on the default.
          const subagentFinished =
            settings.worktreeOnMerge &&
            thread.lineage.relationshipToParent === "subagent" &&
            settledThread !== undefined;
          if (!eligible && !detached && integrated && remote !== null && subagentFinished) {
            eligible = true;
            removalReason = "work is on the default branch";
          }
          const restoredReview =
            !eligible &&
            settings.worktreeOnMerge &&
            head.branch === `lastcode/recovery/${head.commitSha}`;
          if ((detached || restoredReview) && remote !== null) {
            // An exact merged-PR head remains the proof after a recovery branch is recorded.
            const pullRequest = yield* gitManager.commitPullRequest({
              cwd: worktreePath,
              commit: head.commitSha,
            });
            eligible = storageCleanupPullRequestMerged(pullRequest, {
              branch: pullRequest?.headRef ?? "",
              defaultBranch: branch,
              headSha: head.commitSha,
              integrated: false,
            });
            if (eligible) removalReason = "pull request was merged";
          } else if (
            !eligible &&
            remote !== null &&
            settings.worktreeOnMerge &&
            !head.detached &&
            head.branch !== null
          ) {
            const pullRequest = yield* gitManager.branchPullRequest(
              { cwd: worktreePath, branch: head.branch },
              { refresh: true, retryFailure: trigger === "manual", includeHeadRepository: true },
            );
            const checkedOut =
              pullRequest?.state === "merged" &&
              pullRequest.headRef !== head.branch &&
              (yield* gitManager.checkedOutPullRequest({
                cwd: worktreePath,
                branch: head.branch,
                url: pullRequest.url,
              }));
            eligible = storageCleanupPullRequestMerged(pullRequest, {
              branch: head.branch,
              defaultBranch: branch,
              headSha: head.commitSha,
              integrated,
              checkedOut,
            });
            if (eligible) removalReason = "pull request was merged";
            trackedPullRequests = !eligible && pullRequest === null && integrated;
          }
          // A task's pull request can be in a tracked repository while the project checkout has
          // no commits. Each tracked checkout with a pull request needs it merged at its HEAD.
          if (trackedPullRequests && thread.branch !== null && taskFolder !== null) {
            const merged = new Map<string, string>();
            let unmerged = false;
            for (const checkout of taskFolder.repositories) {
              if (!(yield* fs.exists(checkout.worktreePath))) continue;
              const checkoutRemotes = yield* git.execute({
                operation: "StorageCleanup.listRemotes",
                cwd: checkout.worktreePath,
                args: ["remote"],
              });
              if (checkoutRemotes.stdout.trim() === "") continue;
              unmerged = (yield* branchChanged(checkout.worktreePath, thread.branch)) !== false;
              if (unmerged) break;
              // Read before the lookup, so a commit made during it cannot pass as the merged one.
              const checkoutHead = (yield* git.resolveCommit({
                cwd: checkout.worktreePath,
                revision: "HEAD",
              })).commitSha;
              const pullRequest = yield* gitManager.branchPullRequest(
                { cwd: checkout.worktreePath, branch: thread.branch },
                { refresh: true, retryFailure: trigger === "manual", includeHeadRepository: true },
              );
              if (pullRequest === null) continue;
              const checkoutDefault =
                pullRequest.state === "merged"
                  ? yield* resolveDefaultBranch(
                      checkout.repositoryPath,
                      yield* git.resolvePrimaryRemoteName(checkout.repositoryPath),
                    )
                  : null;
              unmerged =
                checkoutDefault === null ||
                !storageCleanupPullRequestMerged(pullRequest, {
                  branch: thread.branch,
                  defaultBranch: checkoutDefault,
                  headSha: checkoutHead,
                  integrated: false,
                });
              if (unmerged) break;
              merged.set(checkout.worktreePath, checkoutHead);
            }
            if (!unmerged && merged.size > 0) {
              eligible = true;
              removalReason = "pull request was merged";
              trackedHeads = merged;
            }
          }
          // Squash and rebase merges leave a subagent's commits off the default branch, so
          // its work counts as shipped when a parent's merged pull request head contains it.
          if (!eligible && !detached && subagentFinished && remote !== null) {
            const seen = new Set<string>([thread.id]);
            let child: Pick<OrchestrationV2ThreadShell, "lineage"> = thread;
            while (!eligible && child.lineage.relationshipToParent === "subagent") {
              const parent = threadsById.get(child.lineage.parentThreadId!);
              if (parent === undefined || seen.has(parent.id)) break;
              seen.add(parent.id);
              child = parent;
              if (parent.branch === null || parent.branch === thread.branch) continue;
              const pullRequest = yield* gitManager.branchPullRequest(
                { cwd: worktreePath, branch: parent.branch },
                { refresh: true, retryFailure: trigger === "manual", includeHeadRepository: true },
              );
              const headSha = pullRequest?.headSha;
              if (
                pullRequest?.state !== "merged" ||
                pullRequest.baseRef !== branch ||
                typeof headSha !== "string" ||
                !/^[0-9a-f]{40,64}$/i.test(headSha)
              )
                continue;
              const shipped = yield* git.execute({
                operation: "StorageCleanup.shippedThroughParent",
                cwd: worktreePath,
                args: ["merge-base", "--is-ancestor", head.commitSha, headSha],
                allowNonZeroExit: true,
              });
              eligible = shipped.exitCode === 0;
              if (eligible) removalReason = "parent's pull request was merged";
            }
          }
          if (!eligible && remote === null)
            return yield* keepNotDue(
              integrated ? notDueReason : "has commits beyond the project branch",
            );
        }
        if (!eligible) return yield* keepNotDue(notDueReason);
        const mergedHead = detached ? head.commitSha : undefined;
        if (taskFolder !== null)
          return yield* removeTaskFolder(
            taskFolder,
            head.commitSha,
            mergedHead,
            trackedHeads,
            head.branch,
          );
        // Use the sweep inventory before the file inspection. Recheck under the workspace lease.
        const blocked = yield* blockedSinceCheck(false, head.branch);
        if (blocked !== null) return keep(blocked);
        // Its missing files would count as local changes and keep it forever.
        const stoppedAdminDir = Option.getOrNull(yield* linkedAdminDir(worktreePath));
        if (
          stoppedAdminDir !== null &&
          (yield* fs.exists(path.join(stoppedAdminDir, REMOVAL_MARK)))
        )
          yield* withWorkspaceLease(
            worktreePath,
            undoStoppedRemoval(worktreePath, stoppedAdminDir),
          );
        // Inspect before the lease; provider startup must not wait for directory traversal.
        const inspection = yield* measureWorktree(worktreePath, true);
        if (inspection.reason !== null) return keep(inspection.reason);
        const bytes = inspection.bytes;
        // One status check covers the owners of this checkout. Preserve a kept decision
        // for each deleted thread whose deletion policy requested cleanup.
        const changes = yield* localChangesReason(worktreePath);
        if (changes !== null) {
          for (const { thread: owner } of owners) {
            if (owner.id === thread.id || !("workspaceRoot" in owner)) continue;
            if (!resolveWorktreeCleanup(serverSettings, owner.projectId).worktreeOnDelete) continue;
            entries.push({
              ...entry,
              threadId: owner.id,
              threadTitle: owner.title,
              reason: sentence(changes),
            });
          }
          if (!deleted && (yield* branchChanged(worktreePath, thread.branch))) {
            const protectedReason = yield* followBranch(worktreePath);
            if (protectedReason !== null) return keep(protectedReason);
          }
          return keep(changes);
        }
        yield* Effect.gen(function* () {
          const pathReason = yield* worktreePathReason(worktreePath);
          if (pathReason !== null) return keep(pathReason);
          const blockedWhileMeasuring = yield* blockedSinceCheck(true, head.branch);
          if (blockedWhileMeasuring !== null) return keep(blockedWhileMeasuring);
          const gitlinks: Gitlink[] = [];
          const finalChanges = yield* localChangesReason(
            worktreePath,
            undefined,
            undefined,
            "remove",
            gitlinks,
          );
          if (finalChanges !== null) return keep(finalChanges);
          if (yield* settingsChangedSinceCheck) return keep("settings changed since check");
          const submodules = yield* submoduleRemoval(worktreePath, gitlinks);
          if (submodules.reason !== null) return keep(submodules.reason);
          return yield* withProjectRootLease(
            Effect.gen(function* () {
              if (!(yield* sameRepository())) return keep("repository and project mapping changed");
              const repository = yield* worktreeRepository(worktreePath);
              const adminDir = yield* worktreeAdminDir(worktreePath);
              const finalBlocked = yield* blockedSinceCheck(true, head.branch);
              if (finalBlocked !== null) return keep(finalBlocked);
              const finalHead = yield* cleanupHead(
                worktreePath,
                recordedBranch,
                mergedHead !== undefined,
              );
              if (
                finalHead === null ||
                finalHead.branch !== head.branch ||
                finalHead.commitSha !== head.commitSha ||
                finalHead.detached !== head.detached ||
                !(yield* staleBranchesSafe(
                  worktreePath,
                  recordedBranches,
                  finalHead,
                  true,
                  mergedHead,
                ))
              )
                return keep("repository or stale branch safety changed since check");
              const finalFiles = yield* localChangesReason(worktreePath);
              if (finalFiles !== null) return keep(finalFiles);
              // Read settings after all awaited guards, including every shared owner.
              if (yield* settingsChangedSinceCheck) return keep("settings changed since check");
              if (
                liveOwners.some(
                  (owner) => head.branch === null || owner.thread.branch !== head.branch,
                )
              ) {
                let restoreBranch = head.branch;
                if (restoreBranch === null) {
                  restoreBranch = `lastcode/recovery/${head.commitSha}`;
                  // Git creates this ref exclusively. An existing branch, even at
                  // the same commit, is someone else's recovery target.
                  const attached = yield* git.execute({
                    operation: "StorageCleanup.recoveryBranch",
                    cwd: worktreePath,
                    args: ["switch", "-c", restoreBranch],
                    allowNonZeroExit: true,
                  });
                  if (
                    attached.exitCode !== 0 ||
                    attached.stdoutTruncated ||
                    attached.stderrTruncated
                  )
                    return keep("a restore branch could not be created safely");
                  const recoveryHead = yield* cleanupHead(worktreePath);
                  if (
                    recoveryHead === null ||
                    recoveryHead.branch !== restoreBranch ||
                    recoveryHead.commitSha !== head.commitSha ||
                    !(yield* staleBranchesSafe(
                      worktreePath,
                      recordedBranches,
                      recoveryHead,
                      false,
                      mergedHead,
                    ))
                  )
                    return keep("restore branch safety changed since check");
                }
                for (const owner of liveOwners) {
                  if (owner.thread.branch === restoreBranch) continue;
                  const recorded = yield* engine
                    .dispatch({
                      type: "thread.metadata.update",
                      commandId: CommandId.make(yield* randomUuidV4),
                      threadId: owner.thread.id,
                      branch: restoreBranch,
                      expectedBranch: owner.thread.branch,
                      expectedWorktreePath: owner.thread.worktreePath,
                      expectedProjectId: owner.thread.projectId,
                    })
                    .pipe(
                      Effect.as(true),
                      Effect.orElseSucceed(() => false),
                    );
                  if (!recorded)
                    return keep("the restore branch could not be recorded for every owner");
                }
                // Metadata changed the ownership snapshots. A fresh sweep must
                // validate them before this checkout can be removed.
                return keep("restore branches recorded; waiting for a fresh cleanup check");
              }
              // Ordinary removals let Git reject late changes. Submodules require force
              // after the recursive history and file checks; unknown files are never cleaned.
              yield* removeLinkedWorktree({
                operation: "StorageCleanup.cleanupGit",
                cwd: repository,
                worktreePath,
                force: submodules.force,
                execute: git.execute,
                run: cleanupGit,
              }).pipe(
                Effect.tapError(() => noteLeftover(adminDir, entry)),
                Effect.provideService(FileSystem.FileSystem, fileSystem),
                Effect.provideService(Path.Path, path),
              );
              entries.push({
                ...entry,
                outcome: "removed",
                reason: sentence(removalReason),
                bytes,
              });
              yield* gitManager.invalidateStatus(project.workspaceRoot);
              // Preserve branch/path so ProviderTurnStartService can recreate the checkout on resume.
              yield* Effect.logInfo("storage cleanup removed worktree", { threadId: thread.id });
            }),
          );
        }).pipe((effect) =>
          [...worktreePaths]
            .sort()
            .reduceRight((leased, cwd) => withWorkspaceLease(cwd, leased), effect),
        );
      }).pipe(
        Effect.catch((error) =>
          Effect.gen(function* () {
            entries.push({
              ...entry,
              outcome: "failed",
              reason: cleanupFailureReason(error),
            });
            if (deleted && settings.worktreeOnDelete) kept.push(worktreePath);
            yield* Effect.logWarning("storage cleanup failed for worktree", {
              threadId: thread.id,
              error,
            });
          }),
        ),
      );
      for (const decision of entries.slice(decisionStart))
        yield* audit({ event: "worktree-decision", runId, ...decision });
    }
    return { waiting, kept };
  });

  const reportUnownedWorktrees = Effect.fn("StorageCleanup.reportUnownedWorktrees")(function* (
    entries: CleanupWorkingEntry[],
    runId: string,
    trigger: StorageCleanupReport["trigger"],
  ) {
    const seenWorktrees = new Set<string>();
    const worktrees: string[] = [];
    const managedRoots: string[] = [];
    const recordInventoryFailure = Effect.fn("StorageCleanup.recordInventoryFailure")(function* (
      failedPath: string,
      error: { readonly message: string },
    ) {
      const entry: CleanupWorkingEntry = {
        kind: "worktree",
        outcome: "failed",
        reason: cleanupFailureReason(error),
        path: failedPath,
        projectPath: null,
        threadId: null,
        threadTitle: null,
        bytes: null,
        files: null,
      };
      entries.push(entry);
      yield* audit({ event: "worktree-inventory-failed", runId, ...entry });
      yield* Effect.logWarning("could not inspect registered worktrees for cleanup audit", {
        error: entry.reason,
      });
    });
    const captureInventory = <A, E>(effect: Effect.Effect<A, E>) =>
      effect.pipe(
        Effect.map((value) => ({ value })),
        Effect.catch((error) => Effect.succeed({ error })),
      );
    for (const directory of managedWorktreesDirectories(
      yield* settingsService.getSettings,
      config.worktreesDir,
      path,
      yield* HostProcess.HomeDirectory,
    )) {
      const exists = yield* captureInventory(fs.exists(directory));
      if ("error" in exists) {
        yield* recordInventoryFailure(directory, exists.error);
        continue;
      }
      if (!exists.value) continue;
      const resolvedRoot = yield* captureInventory(fs.realPath(directory));
      if ("error" in resolvedRoot) {
        yield* recordInventoryFailure(directory, resolvedRoot.error);
        continue;
      }
      const root = resolvedRoot.value;
      if (root !== null && !isFilesystemRoot(root, path)) managedRoots.push(root);
    }
    if (managedRoots.length === 0) return;
    const seenProjectRoots = new Set<string>();
    const seenRepositories = new Set<string>();
    const registeredByRoot = new Map<string, ReadonlyArray<string>>();
    for (const project of yield* projectStore.listShells()) {
      if (isWslSharePath(project.workspaceRoot)) continue;
      const root = path.resolve(project.workspaceRoot);
      if (seenProjectRoots.has(root)) continue;
      seenProjectRoots.add(root);
      const identity = yield* captureInventory(
        git.execute({
          operation: "StorageCleanup.inventoryRepository",
          cwd: root,
          args: ["rev-parse", "--git-common-dir"],
          env: { LC_ALL: "C" },
          allowNonZeroExit: true,
          timeoutMs: 5_000,
          maxOutputBytes: 4_096,
        }),
      );
      if ("error" in identity) {
        // A moved project has no checkout to inventory at its recorded path.
        if (!(yield* fs.exists(root).pipe(Effect.orElseSucceed(() => true)))) continue;
        yield* recordInventoryFailure(root, identity.error);
        continue;
      }
      const result = identity.value;
      if (result.exitCode !== 0) {
        if (result.stderr.toLowerCase().includes("not a git repository")) continue;
        yield* recordInventoryFailure(
          root,
          new GitCommandError({
            operation: "StorageCleanup.inventoryRepository",
            command: "git rev-parse --git-common-dir",
            cwd: root,
            detail: result.stderr.trim().split(/\r?\n/)[0] || `exited ${result.exitCode}`,
          }),
        );
        continue;
      }
      const commonDir = result.stdout.trim();
      if (result.stdoutTruncated || commonDir === "" || commonDir.includes("\n")) {
        yield* recordInventoryFailure(
          root,
          new GitCommandError({
            operation: "StorageCleanup.inventoryRepository",
            command: "git rev-parse --git-common-dir",
            cwd: root,
            detail: result.stdoutTruncated
              ? "successful Git identity output was truncated"
              : "successful Git identity output was empty or malformed",
          }),
        );
        continue;
      }
      const repositoryResult = yield* captureInventory(fs.realPath(path.resolve(root, commonDir)));
      if ("error" in repositoryResult) {
        yield* recordInventoryFailure(root, repositoryResult.error);
        continue;
      }
      const repository = repositoryResult.value;
      if (repository === null || seenRepositories.has(repository)) continue;
      seenRepositories.add(repository);
      const paths = yield* git.listWorktreePaths(root).pipe(
        Effect.tap((paths) =>
          Effect.map(canonicalProjectRoot(root), (resolved) =>
            registeredByRoot.set(pathKey(resolved), paths),
          ),
        ),
        Effect.catch((error) =>
          Effect.gen(function* () {
            yield* recordInventoryFailure(root, error);
            return [] as string[];
          }),
        ),
      );
      for (const candidate of paths) {
        const worktreePath = path.resolve(candidate);
        if (!managedRoots.some((managedRoot) => inside(managedRoot, worktreePath))) continue;
        if (seenWorktrees.has(worktreePath)) continue;
        seenWorktrees.add(worktreePath);
        worktrees.push(worktreePath);
      }
    }

    // Inventory may take long enough for thread ownership to change. Capture it
    // afterward, and defer labels if ownership moves while alias paths resolve.
    const ownershipSequence = yield* readApplicationSequence();
    const snapshot = yield* readThreads();
    const deleted = yield* readDeletedDependencyCandidates();
    const recordedPaths = yield* readRecordedWorktreePaths();
    const owned = new Set<string>();
    for (const thread of [...snapshot.threads, ...deleted, ...recordedPaths]) {
      if (thread.worktreePath === null) continue;
      const worktreePath = path.resolve(thread.worktreePath);
      const canonicalPath = yield* fs
        .realPath(worktreePath)
        .pipe(Effect.orElseSucceed(() => worktreePath));
      owned.add(canonicalPath);
    }
    if (yield* ownershipChangedSince(ownershipSequence)) {
      yield* audit({
        event: "unowned-worktree-inventory-deferred",
        runId,
        reason: "thread ownership changed while resolving known worktree paths",
        candidateCount: worktrees.length,
      });
      return;
    }
    const scratchRoot = yield* fs
      .realPath(scratchFolderRoot(config.baseDir, path))
      .pipe(Effect.orElseSucceed(() => null));
    const orphanStart = entries.length;
    yield* reportOrphanWorktrees(
      managedRoots,
      yield* projectStore.list({ includeDeleted: true }),
      entries,
      scratchRoot,
      trigger,
      registeredByRoot,
    );
    for (const worktreePath of worktrees) {
      if (owned.has(worktreePath)) continue;
      const measured = entries.slice(orphanStart).find((entry) => entry.path === worktreePath);
      const entry: CleanupWorkingEntry = measured ?? {
        kind: "worktree",
        outcome: "kept",
        reason: "No owning thread; retained for review",
        path: worktreePath,
        projectPath: null,
        threadId: null,
        threadTitle: null,
        bytes: null,
        files: null,
      };
      if (measured === undefined) entries.push(entry);
      yield* audit({ event: "unowned-worktree", runId, ...entry });
    }
  });

  type Owner = { threadId: ThreadId; parentThreadId: ThreadId | null };
  // Re-import takes the same thread lock. Follow-up commands lock parents before children.
  const withOwnerLocks = <A, E, R>(owners: Owner[], effect: Effect.Effect<A, E, R>) => {
    const pending = new Map(owners.map((owner) => [owner.threadId, owner]));
    const ordered: ThreadId[] = [];
    for (const id of [...pending.keys()].sort()) {
      const chain: ThreadId[] = [];
      let owner = pending.get(id);
      while (owner) {
        pending.delete(owner.threadId);
        chain.push(owner.threadId);
        owner = owner.parentThreadId === null ? undefined : pending.get(owner.parentThreadId);
      }
      ordered.push(...chain.reverse());
    }
    return ordered.reduceRight((locked, id) => threadCommands.withLock(id, locked), effect);
  };

  // A deleted thread's base provider log is never rotated, so only its tombstone marks it as expired.
  const deletedThreadProviderLogs = Effect.fn("StorageCleanup.deletedThreadProviderLogs")(
    function* (logsRoot: string) {
      const rows = yield* sql<Owner & { deleted: number }>`
        SELECT thread_id AS "threadId", 0 AS deleted, NULL AS "parentThreadId"
        FROM orchestration_v2_projection_threads
          INDEXED BY orchestration_v2_projection_threads_project_settled_idx
        WHERE deleted_at IS NULL
        UNION ALL
        SELECT thread_id, 1, CASE WHEN json_valid(payload_json)
          THEN json_extract(payload_json, '$.lineage.parentThreadId') END
        FROM orchestration_v2_projection_threads
          INDEXED BY orchestration_v2_projection_threads_deleted_idx
        WHERE deleted_at IS NOT NULL
      `.pipe(NodeSqliteClient.readOnly);
      const relative = (threadId: string) =>
        path.relative(logsRoot, providerThreadLogPath(config.providerEventLogPath, threadId));
      // Thread ids that normalize to the same file name keep it while any of them is live.
      const live = new Set(rows.filter((row) => !row.deleted).map((row) => relative(row.threadId)));
      return Map.groupBy(
        rows.filter((row) => row.deleted && !live.has(relative(row.threadId))),
        (row) => relative(row.threadId),
      );
    },
  );

  const cleanFiles = Effect.fn("StorageCleanup.cleanFiles")(function* (
    root: string,
    days: number | null,
    now: number,
    rotatedLogs: boolean,
    removed: { files: number; bytes: number },
  ) {
    if (days === null || !(yield* fs.exists(root))) return removed;
    const deletedThreadLogs = rotatedLogs ? yield* deletedThreadProviderLogs(root) : undefined;
    const expiredLogs: string[] = [];
    const logOwners = new Map<ThreadId, Owner>();
    // A symlinked parent (a linked T3 home) is fine; a symlinked folder is not.
    const realRoot = yield* fs.realPath(root);
    const realParent = yield* fs.realPath(path.dirname(root));
    if (realRoot !== path.join(realParent, path.basename(root))) return removed;
    const expired = (stat: FileSystem.File.Info) =>
      Option.exists(stat.mtime, (modified) => modified.getTime() < now - days * DAY_MS);
    const remove = Effect.fn("StorageCleanup.removeFile")(function* (
      target: string,
      stat: FileSystem.File.Info,
    ) {
      const current = (yield* settingsService.getSettings).storageCleanup;
      if ((rotatedLogs ? current.logsAfterDays : current.browserArtifactsAfterDays) !== days)
        return false;
      yield* fs.remove(target);
      removed.files++;
      removed.bytes += reclaimableFileBytes(stat);
      return true;
    });
    const visit = Effect.fn("StorageCleanup.visitFiles")(function* (
      directory: string,
    ): Effect.fn.Return<void, PlatformError.PlatformError | ServerSettingsError> {
      for (const { name, type } of yield* fs.readDirectoryEntries(directory)) {
        const target = path.join(directory, name);
        if (!inside(realRoot, target)) continue;
        const owners = deletedThreadLogs?.get(path.relative(realRoot, target));
        const eligibleFile =
          !rotatedLogs || /\.(?:log|ndjson)\.\d+$/.test(name) || owners !== undefined;
        if (type === "SymbolicLink" || (type === "File" && !eligibleFile)) continue;
        const stat = yield* fs.lstat(target);
        if (stat.type === "SymbolicLink") continue;
        if ((yield* fs.realPath(target)) !== target) continue;
        if (stat.type === "Directory" && rotatedLogs) {
          yield* visit(target);
        } else if (stat.type === "File" && eligibleFile && expired(stat)) {
          if (owners) {
            expiredLogs.push(target);
            for (const owner of owners) logOwners.set(owner.threadId, owner);
          } else if (!(yield* remove(target, stat))) return;
        }
      }
    });
    yield* visit(realRoot);
    if (expiredLogs.length > 0) {
      yield* withOwnerLocks(
        [...logOwners.values()],
        Effect.gen(function* () {
          const current = yield* deletedThreadProviderLogs(root);
          for (const target of expiredLogs) {
            // Leave newly colliding owners for the next sweep unless we locked them all.
            const owners = current.get(path.relative(realRoot, target));
            if (!owners?.every((owner) => logOwners.has(owner.threadId))) continue;
            const stat = yield* fs
              .lstat(target)
              .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)));
            if (stat?.type !== "File" || !expired(stat)) continue;
            const real = yield* fs
              .realPath(target)
              .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)));
            if (real === target && !(yield* remove(target, stat))) return;
          }
        }),
      );
    }
    return removed;
  });

  const reportRef = yield* SubscriptionRef.make<StorageCleanupReport | null>(null);
  // Rows leave in short transactions so a large backlog never holds the writer for long.
  const CHECKPOINT_ROW_BATCH_SIZE = 50;
  const cleanCheckpointRefs = Effect.fn("StorageCleanup.cleanCheckpointRefs")(function* () {
    // Forks display their source history even after its thread is deleted. Keep
    // that ancestry, including deleted intermediate forks and archived children.
    const candidates = sql<{
      threadId: ThreadId;
      parentThreadId: ThreadId | null;
      deletedAt: string;
      worktreePath: string | null;
      workspaceRoot: string | null;
      scopeId: string | null;
      cwd: string | null;
      repositoryScope: number | null;
    }>`
      WITH RECURSIVE retained_checkpoint_threads(thread_id) AS MATERIALIZED (
        -- Only deleted threads are cleaned, so seed from what live run forks show.
        SELECT CASE WHEN json_valid(payload_json)
          THEN json_extract(payload_json, '$.forkedFrom.threadId') END
        FROM orchestration_v2_projection_threads
        WHERE deleted_at IS NULL
          AND (CASE WHEN json_valid(payload_json)
            THEN json_extract(payload_json, '$.forkedFrom.type') END) = 'run'
        UNION
        SELECT CASE WHEN json_valid(t.payload_json)
          THEN CASE WHEN json_extract(t.payload_json, '$.forkedFrom.type') = 'run'
            THEN json_extract(t.payload_json, '$.forkedFrom.threadId') END
          -- A damaged fork row no longer names its source, but the transfer that made the fork does.
          ELSE (
            SELECT transfer.source_thread_id
            FROM orchestration_v2_projection_context_transfers AS transfer
            WHERE transfer.type = 'fork' AND transfer.target_thread_id = t.thread_id
          ) END
        FROM orchestration_v2_projection_threads t
        JOIN retained_checkpoint_threads retained ON retained.thread_id = t.thread_id
      )
      SELECT t.thread_id AS "threadId", t.deleted_at AS "deletedAt",
        json_extract(t.payload_json, '$.lineage.parentThreadId') AS "parentThreadId",
        json_extract(t.payload_json, '$.worktreePath') AS "worktreePath",
        p.workspace_root AS "workspaceRoot", s.scope_id AS "scopeId",
        json_extract(s.payload_json, '$.cwd') AS cwd,
        json_type(s.payload_json, '$.repositoryPath') = 'text' AS "repositoryScope"
      FROM orchestration_v2_projection_threads t
      LEFT JOIN projection_projects p ON p.project_id = t.project_id
      LEFT JOIN orchestration_v2_projection_checkpoint_scopes s
        ON s.thread_id = t.thread_id AND json_valid(s.payload_json)
      WHERE t.deleted_at IS NOT NULL
        -- One unreadable row must not fail the sweep for every other deleted thread.
        AND json_valid(t.payload_json)
        AND t.thread_id NOT IN (
          SELECT thread_id FROM retained_checkpoint_threads WHERE thread_id IS NOT NULL
        )
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_effect_outbox e
          WHERE e.thread_id = t.thread_id AND e.status IN ('pending', 'running')
        )
    `.pipe(NodeSqliteClient.readOnly);
    const rows = yield* candidates;
    const deletedAt = new Map(rows.map((row) => [row.threadId, row.deletedAt]));
    const stillEligible = candidates.pipe(
      Effect.map((current) => {
        const ids = new Set<ThreadId>();
        for (const row of current) {
          if (deletedAt.get(row.threadId) === row.deletedAt) ids.add(row.threadId);
        }
        return ids;
      }),
    );
    const targets = new Map<string, Set<string>>();
    // A scope's rows are the only record of its ref prefix, so they go only once a complete
    // listing of the repository holding its refs has been cleaned. Git answers from an enclosing
    // repository when a nested one is gone, so that repository must be the checkout rooted at
    // the scope's cwd or, for a thread worktree that no longer exists, at the project's.
    const ownerByPrefix = new Map<string, Owner>();
    const ownerByScope = new Map<string, Owner>();
    const scopeIdByPrefix = new Map<string, string>();
    const checkouts = new Map<string, Array<{ scopeId: string; removedWorktree: string | null }>>();
    const cleanedScopeIds = new Set<string>();
    for (const row of rows) {
      // Derive ownership from tombstones, never from absence in this database:
      // another T3 home can own refs in the same Git repository.
      const prefixes = [`refs/t3/checkpoints/${Base64Url.encode(row.threadId)}/turn/`];
      if (row.scopeId !== null) {
        prefixes.push(
          (yield* checkpointRefForScopeOrdinal({
            scopeId: CheckpointScopeId.make(row.scopeId),
            ordinalWithinScope: 0,
          })).slice(0, -1),
        );
        scopeIdByPrefix.set(prefixes[1]!, row.scopeId);
        ownerByScope.set(row.scopeId, row);
        if (row.cwd !== null && !isWslSharePath(row.cwd)) {
          const scopeCwd = path.resolve(row.cwd);
          const own = checkouts.get(scopeCwd) ?? [];
          own.push({ scopeId: row.scopeId, removedWorktree: null });
          checkouts.set(scopeCwd, own);
          if (
            !row.repositoryScope &&
            row.worktreePath !== null &&
            row.workspaceRoot !== null &&
            !isWslSharePath(row.workspaceRoot) &&
            path.resolve(row.worktreePath) === scopeCwd
          ) {
            const root = path.resolve(row.workspaceRoot);
            const shared = checkouts.get(root) ?? [];
            shared.push({ scopeId: row.scopeId, removedWorktree: scopeCwd });
            checkouts.set(root, shared);
          }
        }
      }
      for (const prefix of prefixes) ownerByPrefix.set(prefix, row);
      // A worktree may already be gone; its refs live in the shared repository.
      for (const cwd of [row.cwd, row.worktreePath, row.workspaceRoot]) {
        if (cwd === null || isWslSharePath(cwd)) continue;
        const key = path.resolve(cwd);
        const owned = targets.get(key) ?? new Set<string>();
        for (const prefix of prefixes) owned.add(prefix);
        targets.set(key, owned);
      }
    }
    const repositories = new Map<
      string,
      { cwd: string; prefixes: Set<string>; scopeIds: Set<string> }
    >();
    for (const [cwd, prefixes] of targets) {
      yield* Effect.gen(function* () {
        if (!(yield* fs.exists(cwd))) return;
        const result = yield* git.execute({
          operation: "StorageCleanup.checkpointRepository",
          cwd,
          args: ["rev-parse", "--path-format=absolute", "--git-common-dir"],
          allowNonZeroExit: true,
        });
        if (result.exitCode !== 0) return;
        const commonDir = yield* fs.realPath(result.stdout.trim());
        const repository = repositories.get(commonDir) ?? {
          cwd,
          prefixes: new Set<string>(),
          scopeIds: new Set<string>(),
        };
        for (const prefix of prefixes) repository.prefixes.add(prefix);
        repositories.set(commonDir, repository);
        const scopes = checkouts.get(cwd);
        if (scopes === undefined) return;
        const root = yield* git.execute({
          operation: "StorageCleanup.checkpointCheckoutRoot",
          cwd,
          args: ["rev-parse", "--path-format=absolute", "--show-toplevel"],
          allowNonZeroExit: true,
        });
        if (root.exitCode !== 0 || root.stdoutTruncated) return;
        if ((yield* fs.realPath(root.stdout.trim())) !== (yield* fs.realPath(cwd))) return;
        for (const { scopeId, removedWorktree } of scopes) {
          if (removedWorktree === null || !(yield* fs.exists(removedWorktree)))
            repository.scopeIds.add(scopeId);
        }
      }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("checkpoint repository inspection failed", { cause }),
        ),
      );
    }
    for (const [commonDir, { cwd, prefixes, scopeIds }] of repositories) {
      // Small sets of deleted scopes need not enumerate active threads' refs.
      // For large sets, retain the single broad query rather than spawning
      // multiple Git processes or building an unbounded command line.
      const patterns =
        prefixes.size <= 64
          ? [...prefixes].map((prefix) => prefix.slice(0, -1))
          : ["refs/t3/checkpoints/", "refs/t3/orchestration-v2/checkpoints/"];
      // Live threads' refs can outgrow any output cap, so keep only owned refs as lines arrive.
      const ownedRefs: string[] = [];
      const result = yield* git
        .execute({
          operation: "StorageCleanup.listCheckpointRefs",
          cwd,
          args: ["for-each-ref", "--format=%(refname)", ...patterns],
          appendTruncationMarker: true,
          keepLineCallbacksAfterTruncation: true,
          progress: {
            onStdoutLine: (ref) => {
              if (prefixes.has(ref.slice(0, ref.lastIndexOf("/") + 1))) ownedRefs.push(ref);
              return Effect.void;
            },
          },
        })
        .pipe(
          Effect.catch((cause) => Effect.logWarning("checkpoint ref cleanup failed", { cause })),
        );
      if (!result) continue;
      const owners = [...prefixes].map((prefix) => ownerByPrefix.get(prefix)!);
      yield* Effect.gen(function* () {
        const current = yield* stillEligible;
        for (const prefix of prefixes) {
          if (!current.has(ownerByPrefix.get(prefix)!.threadId)) prefixes.delete(prefix);
        }
        yield* CheckpointCaptureIndex.removeForScopes(fs, path, commonDir, prefixes);
        const refs = ownedRefs.filter((ref) => {
          const ordinalStart = ref.lastIndexOf("/") + 1;
          return (
            prefixes.has(ref.slice(0, ordinalStart)) &&
            (/^(0|[1-9]\d*)$/.test(ref.slice(ordinalStart)) ||
              (scopeIdByPrefix.has(ref.slice(0, ordinalStart)) &&
                /^[1-9]\d*-(?:refused-)?start$/.test(ref.slice(ordinalStart))))
          );
        });
        if (refs.length > 0) {
          yield* git.execute({
            operation: "StorageCleanup.deleteCheckpointRefs",
            cwd,
            // Remove a symbolic checkpoint itself, never its branch/tag target.
            args: ["-c", "core.hooksPath=/dev/null", "update-ref", "--no-deref", "-z", "--stdin"],
            stdin: refs.map((ref) => `delete ${ref}\0\0`).join(""),
          });
          yield* Effect.logInfo("storage cleanup removed checkpoint refs", {
            refCount: refs.length,
          });
        }
        for (const scopeId of scopeIds) {
          if (current.has(ownerByScope.get(scopeId)!.threadId)) cleanedScopeIds.add(scopeId);
        }
        // Refs found here prove this repository held the scope, wherever its cwd sat in it.
        for (const ref of refs) {
          const scopeId = scopeIdByPrefix.get(ref.slice(0, ref.lastIndexOf("/") + 1));
          if (scopeId !== undefined) cleanedScopeIds.add(scopeId);
        }
      }).pipe(
        (effect) => withOwnerLocks(owners, effect),
        Effect.catch((cause) => Effect.logWarning("checkpoint ref cleanup failed", { cause })),
      );
    }
    if (cleanedScopeIds.size === 0) return;
    const scopes = [...cleanedScopeIds];
    yield* withOwnerLocks(
      scopes.map((scope) => ownerByScope.get(scope)!),
      Effect.flatMap(stillEligible, (current) =>
        deleteCheckpointRows(
          scopes.filter((scope) => current.has(ownerByScope.get(scope)!.threadId)),
        ),
      ),
    );
  });
  const deleteCheckpointRows = Effect.fn("StorageCleanup.deleteCheckpointRows")(function* (
    cleaned: string[],
  ) {
    for (let start = 0; start < cleaned.length; start += CHECKPOINT_ROW_BATCH_SIZE) {
      const batch = cleaned.slice(start, start + CHECKPOINT_ROW_BATCH_SIZE);
      const stillDeleted = (table: string) => sql`EXISTS (
        SELECT 1 FROM orchestration_v2_projection_threads t
        WHERE t.thread_id = ${sql(table)}.thread_id AND t.deleted_at IS NOT NULL
      )`;
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`
            DELETE FROM orchestration_v2_projection_checkpoints
            WHERE ${sql.in("scope_id", batch)}
              AND ${stillDeleted("orchestration_v2_projection_checkpoints")}
          `;
          yield* sql`
            DELETE FROM orchestration_v2_projection_checkpoint_scopes
            WHERE ${sql.in("scope_id", batch)}
              AND ${stillDeleted("orchestration_v2_projection_checkpoint_scopes")}
          `;
        }),
      );
      yield* Effect.yieldNow;
    }
  });
  // Only deleted threads' worktrees wait on session stops: any stop while one waits, or a stop inside one kept for another reason.
  // A deletion stays pending until a sweep that started after it finishes.
  let deletedWorktreeWaits = false;
  let keptDeletedWorktrees: ReadonlyArray<string> = [];
  let deletions = 0;
  let sweptDeletions = 0;
  let sweepSequence = 0;
  let nextScheduledGroup: ScheduledSweepGroup = "outputs";
  const sweep = Effect.fn("StorageCleanup.sweep")(function* (
    trigger: StorageCleanupReport["trigger"],
    automaticRequest?: AutomaticSweepRequest,
  ) {
    const deletionsAtStart = deletions;
    const now = yield* Clock.currentTimeMillis;
    const serverSettings = yield* settingsService.getSettings;
    const settings = serverSettings.storageCleanup;
    const runId = `${now}-${++sweepSequence}`;
    const entries: CleanupWorkingEntry[] = [];
    const scheduled = automaticRequest?.scheduled === true;
    const scheduledGroup = cleanupSweepGroup(
      automaticRequest,
      serverSettings.storageCleanupSchedule.alternateGroups,
      nextScheduledGroup,
    );
    const runOutputs = scheduledGroup !== "housekeeping";
    const runHousekeeping = scheduledGroup !== "outputs";
    const automaticWork: AutomaticOutputWork | undefined =
      trigger === "automatic"
        ? {
            paths:
              automaticRequest?.full === true || scheduled
                ? null
                : new Set(
                    yield* Effect.forEach(
                      automaticRequest?.targetPaths ?? [],
                      canonicalWorkspacePath,
                    ),
                  ),
          }
        : undefined;
    const worktreeConsumers = yield* WorktreeConsumers.makeSweepWorktreeConsumers(
      automaticWork?.paths?.size,
    );
    // One lazy observation for both resource passes; retain the original array's
    // native identity metadata. Final removal scans remain independent and fresh.
    const {
      paths: observationProcessPaths,
      targets: observationTargets,
      annotate: annotateInventory,
    } = yield* WorktreeConsumers.makeSweepObservation(processPaths, worktreeConsumers.inventory);
    yield* audit({
      event: "sweep-start",
      runId,
      trigger,
      group: scheduledGroup,
      startedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
      settings,
    });
    yield* cleanCheckpointRefs().pipe(
      Effect.catch((cause) => Effect.logWarning("checkpoint ref cleanup failed", { cause })),
      Effect.when(Effect.succeed(runHousekeeping)),
    );
    yield* retryLeftovers(entries).pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          entries.push({
            kind: "worktree",
            outcome: "failed",
            reason: `Could not read the record of leftover git metadata: ${cleanupFailureReason(error)}`,
            path: leftoversPath,
            projectPath: null,
            threadId: null,
            threadTitle: null,
            bytes: null,
            files: null,
          });
          yield* Effect.logWarning("storage cleanup could not read leftover git metadata", {
            error,
          });
        }),
      ),
      Effect.when(Effect.succeed(runHousekeeping)),
    );
    yield* cleanDisposableOutputs(
      serverSettings,
      now,
      entries,
      "dependencies",
      observationProcessPaths,
      observationTargets,
      undefined,
      automaticWork,
    ).pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          const entry: CleanupWorkingEntry = {
            kind: "worktree",
            worktreeResource: "dependencies",
            outcome: "failed",
            reason: cleanupFailureReason(error),
            path: null,
            projectPath: null,
            threadId: null,
            threadTitle: null,
            bytes: null,
            files: null,
          };
          entries.push(entry);
          yield* audit({ event: "dependency-cleanup-failed", runId, ...entry });
          yield* Effect.logWarning("dependency cleanup failed", { error });
        }),
      ),
      Effect.when(Effect.succeed(runOutputs)),
    );
    yield* cleanDisposableOutputs(
      serverSettings,
      now,
      entries,
      "generated-builds",
      observationProcessPaths,
      observationTargets,
      undefined,
      automaticWork,
    ).pipe(
      Effect.catch((error) =>
        Effect.sync(() =>
          entries.push({
            kind: "worktree",
            worktreeResource: "generated-builds",
            outcome: "failed",
            reason: cleanupFailureReason(error),
            path: null,
            projectPath: null,
            threadId: null,
            threadTitle: null,
            bytes: null,
            files: null,
          }),
        ),
      ),
      Effect.when(Effect.succeed(runOutputs)),
    );
    const deletedWorktrees = yield* cleanWorktrees(
      serverSettings,
      now,
      entries,
      runId,
      trigger,
      automaticWork,
    ).pipe(
      worktreeConsumers.provide,
      Effect.catch((error) =>
        Effect.gen(function* () {
          const entry: CleanupWorkingEntry = {
            kind: "worktree",
            outcome: "failed",
            reason: cleanupFailureReason(error),
            path: null,
            projectPath: null,
            threadId: null,
            threadTitle: null,
            bytes: null,
            files: null,
          };
          entries.push(entry);
          yield* audit({ event: "worktree-cleanup-failed", runId, ...entry });
          yield* Effect.logWarning("worktree cleanup failed", { error });
          return { waiting: true, kept: [] };
        }),
      ),
      Effect.when(Effect.succeed(runHousekeeping)),
    );
    // A targeted pass cannot replace retry knowledge for other deleted worktrees.
    if (Option.isSome(deletedWorktrees) && automaticWork?.paths == null) {
      deletedWorktreeWaits = deletedWorktrees.value.waiting;
      keptDeletedWorktrees = deletedWorktrees.value.kept;
      sweptDeletions = deletionsAtStart;
    }
    if (runHousekeeping && (trigger === "manual" || automaticRequest?.full === true || scheduled))
      yield* savedWorkspaces.sweep.pipe(worktreeConsumers.provide);
    if (
      runHousekeeping &&
      automaticWork?.paths == null &&
      (trigger === "manual" ||
        anyWorktreePolicy(
          serverSettings,
          (rules) => worktreeCleanupEnabled(rules) || dependencyCleanupEnabled(rules),
        ))
    ) {
      yield* reportUnownedWorktrees(entries, runId, trigger).pipe(
        Effect.catch((error) =>
          Effect.gen(function* () {
            const entry: CleanupWorkingEntry = {
              kind: "worktree",
              outcome: "failed",
              reason: cleanupFailureReason(error),
              path: null,
              projectPath: null,
              threadId: null,
              threadTitle: null,
              bytes: null,
              files: null,
            };
            entries.push(entry);
            yield* audit({ event: "worktree-ownership-audit-failed", runId, ...entry });
            yield* Effect.logWarning("worktree ownership audit failed", { error });
          }),
        ),
      );
    }
    for (const category of [
      {
        kind: "browser-artifacts" as const,
        root: config.browserArtifactsDir,
        days: settings.browserArtifactsAfterDays,
        label: "browser artifacts",
        singularLabel: "browser artifact",
      },
      {
        kind: "logs" as const,
        root: config.logsDir,
        days: settings.logsAfterDays,
        label: "rotated logs",
        singularLabel: "rotated log",
      },
    ]) {
      if (!runHousekeeping || category.days === null || automaticWork?.paths != null) continue;
      const removed = { files: 0, bytes: 0 };
      yield* cleanFiles(category.root, category.days, now, category.kind === "logs", removed).pipe(
        Effect.map(({ files, bytes }) =>
          entries.push({
            kind: category.kind,
            outcome: files > 0 ? "removed" : "kept",
            reason:
              files === 0
                ? "No expired files"
                : `Removed ${files} ${files === 1 ? category.singularLabel : category.label}`,
            path: null,
            projectPath: null,
            threadId: null,
            threadTitle: null,
            bytes: files > 0 ? bytes : null,
            files: files > 0 ? files : null,
          }),
        ),
        Effect.catch((error) =>
          Effect.gen(function* () {
            const entry: CleanupWorkingEntry = {
              kind: category.kind,
              outcome: "failed",
              reason: cleanupFailureReason(error),
              path: null,
              projectPath: null,
              threadId: null,
              threadTitle: null,
              bytes: removed.files > 0 ? removed.bytes : null,
              files: removed.files > 0 ? removed.files : null,
            };
            entries.push(entry);
            yield* audit({ event: "file-cleanup-failed", runId, ...entry });
            yield* Effect.logWarning("storage file cleanup failed", { kind: category.kind, error });
          }),
        ),
      );
    }
    const counts = { removed: 0, kept: 0, failed: 0 };
    let bytesFreed = 0;
    for (const entry of entries) {
      // Keep the original report kind vocabulary. Older clients ignore the open
      // detail field and still receive an explicit description of the resource.
      if (entry.worktreeResource === "dependencies") entry.reason = `Dependencies: ${entry.reason}`;
      if (entry.worktreeResource === "generated-builds")
        entry.reason = `Build outputs: ${entry.reason}`;
      if (
        entry.worktreeResource === "dependencies" ||
        entry.worktreeResource === "generated-builds"
      ) {
        yield* audit({
          event: "candidate",
          runId,
          ...entry,
          estimatedReclaimedBytes: dependencyEstimates.get(entry) ?? entry.bytes,
        });
      }
      counts[entry.outcome]++;
      bytesFreed += entry.bytesFreed ?? (entry.outcome === "kept" ? 0 : (entry.bytes ?? 0));
    }
    const priority = (entry: StorageCleanupReportEntry) =>
      entry.outcome === "failed"
        ? 0
        : entry.outcome === "removed" || entry.bytesFreed !== undefined
          ? 1
          : entry.kind === "worktree" &&
              entry.worktreeResource === undefined &&
              entry.threadId === null
            ? 2
            : entry.path === null
              ? 4
              : 3;
    const latestReport: StorageCleanupReport = {
      trigger,
      startedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
      finishedAt: DateTime.formatIso(yield* DateTime.now),
      entries: entries.sort((a, b) => priority(a) - priority(b)).slice(0, REPORT_ENTRY_LIMIT),
      counts,
      bytesFreed,
      omittedCount: Math.max(0, entries.length - REPORT_ENTRY_LIMIT),
    };
    yield* audit({
      event: "sweep-finish",
      runId,
      trigger,
      startedAt: latestReport.startedAt,
      finishedAt: latestReport.finishedAt,
      counts,
      bytesFreed,
      omittedCount: latestReport.omittedCount,
    });
    yield* SubscriptionRef.set(reportRef, latestReport);
    yield* annotateInventory;
    if (scheduledGroup !== "all")
      nextScheduledGroup = scheduledGroup === "outputs" ? "housekeeping" : "outputs";
    return latestReport;
  });
  const automaticSweepState = yield* Ref.make<
    "idle" | "queued" | "running" | "followup" | "backup"
  >("idle");
  const backupRetries = yield* Queue.sliding<void>(1);
  const timeMachineStatus = yield* TimeMachineBackupStatus;
  const emptyAutomaticRequest: AutomaticSweepRequest = {
    full: false,
    scheduled: false,
    targetPaths: [],
  };
  const pendingAutomaticRequest = yield* Ref.make(emptyAutomaticRequest);
  const automaticSweep = Effect.gen(function* () {
    yield* Ref.set(automaticSweepState, "running");
    const request = yield* Ref.getAndSet(pendingAutomaticRequest, emptyAutomaticRequest);
    const { storageCleanupSchedule } = yield* settingsService.getSettings;
    if (storageCleanupSchedule.deferDuringTimeMachine) {
      const status = yield* timeMachineStatus;
      if (status !== "idle") {
        yield* Ref.update(pendingAutomaticRequest, (pending) =>
          mergeSweepRequests(pending, request),
        );
        yield* Ref.set(automaticSweepState, "backup");
        yield* Queue.offer(backupRetries, undefined);
        yield* Effect.logDebug("Automatic cleanup deferred for Time Machine", { status });
        return;
      }
    }
    yield* sweep("automatic", request);
  });
  const worker: DrainableWorker<
    Deferred.Deferred<StorageCleanupReport, ServerSettingsError> | undefined
  > = yield* makeDrainableWorker(
    (completion: Deferred.Deferred<StorageCleanupReport, ServerSettingsError> | undefined) =>
      completion === undefined
        ? automaticSweep.pipe(
            Effect.catchCause((cause) => Effect.logWarning("storage cleanup failed", { cause })),
            Effect.ensuring(
              Ref.modify(automaticSweepState, (state) =>
                state === "followup"
                  ? [true, "queued" as const]
                  : [false, state === "backup" ? state : ("idle" as const)],
              ).pipe(Effect.flatMap((again) => (again ? worker.enqueue(undefined) : Effect.void))),
            ),
          )
        : sweep("manual").pipe(
            Effect.exit,
            Effect.flatMap((exit) => Deferred.done(completion, exit)),
            Effect.asVoid,
          ),
  );
  const requestSweep = Effect.fn("StorageCleanup.requestSweep")(function* (
    followup: boolean,
    request: Partial<AutomaticSweepRequest>,
  ) {
    yield* Ref.update(pendingAutomaticRequest, (pending) => mergeSweepRequests(pending, request));
    const enqueue = yield* Ref.modify(automaticSweepState, (state) =>
      state === "idle"
        ? [true, "queued" as const]
        : [
            false,
            (followup || request.full === true || request.scheduled === true) && state === "running"
              ? ("followup" as const)
              : state,
          ],
    );
    if (enqueue) yield* worker.enqueue(undefined);
  }, Effect.uninterruptible);
  const runNow = Effect.gen(function* () {
    const completion = yield* Deferred.make<StorageCleanupReport, ServerSettingsError>();
    yield* worker.enqueue(completion);
    return yield* Deferred.await(completion);
  });

  const reviewBuilds = Effect.fn("StorageCleanup.reviewBuilds")(function* (
    input: BuildReviewRequest["input"],
  ) {
    const now = yield* Clock.currentTimeMillis;
    const review: BuildReviewRequest = { input, candidates: [] };
    const entries: CleanupWorkingEntry[] = [];
    yield* cleanDisposableOutputs(
      yield* settingsService.getSettings,
      now,
      entries,
      "generated-builds",
      processPaths,
      WorktreeConsumers.createTargetObservation(),
      review,
    );
    const targets = review.candidates.map(({ target, entry }) => ({
      ...target,
      protectedReason: target.protectedReason === null ? null : entry.reason,
    }));
    if (!("targetId" in input)) return { targets, result: review.result };
    if (!review.result) {
      const target = targets.find((candidate) => candidate.id === input.targetId);
      return yield* new BuildReviewError({
        message:
          target?.protectedReason ??
          "This build target changed or is no longer available. Refresh the target list.",
      });
    }
    return { targets, result: review.result };
  });
  const mapReviewError = (cause: unknown) =>
    isBuildReviewError(cause)
      ? cause
      : new BuildReviewError({
          message:
            "Build review could not verify current files, activity, or workspace ownership. Refresh and try again.",
        });
  const buildReviewTargets = (input: BuildReviewTargetsInput) =>
    reviewBuilds(input).pipe(
      Effect.map(({ targets }) => targets),
      Effect.mapError(mapReviewError),
    );
  const previewBuildReview = (input: BuildReviewPreviewInput) =>
    reviewBuilds(input).pipe(
      Effect.flatMap(({ result }) =>
        result && "files" in result
          ? Effect.succeed(result)
          : Effect.fail(new BuildReviewError({ message: "Build preview is unavailable." })),
      ),
      Effect.mapError(mapReviewError),
    );
  const selectBuildReview = (input: BuildReviewSelectInput) =>
    reviewBuilds(input).pipe(
      Effect.flatMap(({ result }) =>
        result && "selectedCount" in result
          ? Effect.succeed(result)
          : Effect.fail(new BuildReviewError({ message: "Build selection could not be saved." })),
      ),
      Effect.mapError(mapReviewError),
    );

  const start = Effect.fn("StorageCleanup.start")(function* () {
    const changes = yield* settingsService.subscribeChanges;
    const events = engine.streamReactorEvents("lifecycle");
    let lastSettings = yield* settingsService.getSettings.pipe(Effect.orDie);
    const interval = () => Duration.minutes(lastSettings.storageCleanupSchedule.intervalMinutes);
    const intervalChanges = yield* Queue.sliding<void>(1);
    const firstSweepDelay = yield* FirstAutomaticSweepDelay;
    yield* forkParked(
      runCleanupTimer(
        firstSweepDelay ?? interval(),
        interval,
        intervalChanges,
        requestSweep(false, { scheduled: true }).pipe(Effect.andThen(worker.drain)),
      ),
    );
    yield* forkParked(
      Queue.take(backupRetries).pipe(
        Effect.andThen(Effect.sleep(BACKUP_RETRY_DELAY)),
        Effect.andThen(
          Ref.modify(automaticSweepState, (state) =>
            state === "backup" ? [true, "queued" as const] : [false, state],
          ),
        ),
        Effect.flatMap((retry) => (retry ? worker.enqueue(undefined) : Effect.void)),
        Effect.forever,
      ),
    );
    yield* forkParked(
      Stream.runForEach(changes, (settings) =>
        Effect.gen(function* () {
          const previous = lastSettings;
          lastSettings = settings;
          if (
            settings.storageCleanupSchedule.intervalMinutes !==
            previous.storageCleanupSchedule.intervalMinutes
          )
            yield* Queue.offer(intervalChanges, undefined);
          if (
            !Equal.equals(settings.storageCleanup, previous.storageCleanup) ||
            !Equal.equals(settings.worktreeCleanup, previous.worktreeCleanup) ||
            !Equal.equals(settings.worktreeSuspension, previous.worktreeSuspension) ||
            !sameProjectWorktreePolicies(settings, previous)
          )
            yield* requestSweep(true, { full: true });
        }),
      ),
    );
    yield* forkParked(
      Stream.runForEach(events, (event) =>
        settingsService.getSettings.pipe(
          Effect.flatMap((currentSettings) => {
            if (event.type === "thread.deleted") {
              deletions++;
              return requestSweep(
                true,
                event.payload.worktreePath === null
                  ? { full: true }
                  : { targetPaths: [event.payload.worktreePath] },
              );
            }
            if (
              event.type !== "provider-session.updated" ||
              (event.payload.status !== "stopped" && event.payload.status !== "error") ||
              !anyWorktreePolicy(
                currentSettings,
                (rules) => rules.worktreeOnDelete || dependencyCleanupEnabled(rules),
              )
            )
              return Effect.void;
            if (!deletedWorktreeWaits && deletions === sweptDeletions) {
              const cwd = pathKey(event.payload.cwd);
              if (
                !keptDeletedWorktrees.some(
                  (worktreePath) => pathKey(worktreePath) === cwd || inside(worktreePath, cwd),
                )
              )
                return Effect.void;
            }
            return event.payload.status === "error"
              ? providerSessions
                  .isLive(event.payload.id)
                  .pipe(
                    Effect.flatMap((live) =>
                      live ? Effect.void : requestSweep(true, { full: true }),
                    ),
                  )
              : requestSweep(true, { full: true });
          }),
        ),
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Storage cleanup event stream failed", { cause }),
        ),
      ),
    );
  });
  yield* start();
  return StorageCleanup.of({
    buildReviewTargets,
    previewBuildReview,
    selectBuildReview,
    runNow,
    latestReport: SubscriptionRef.get(reportRef),
    reports: SubscriptionRef.changes(reportRef),
    drain: worker.drain,
  });
});

export const layer = Layer.effect(StorageCleanup, make);
