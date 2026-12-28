import { CommandId, ProjectId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import {
  isListedThreadLineage,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import {
  PROJECT_TRACKED_FOLDERS_MAX,
  type Project,
  type ProjectCreatePayload,
  type ProjectTrackedFolder,
  type ProjectUpdatePayload,
  type ProjectSnapshot,
  type ProjectScript,
} from "@t3tools/contracts/project";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Clock from "effect/Clock";
import { isWslSharePath, normalizeProjectPathForComparison } from "@t3tools/shared/path";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { withCommandMetrics } from "../observability/Metrics.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as LegacyV1ThreadImporter from "../orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import {
  decodeProjectCommandRejection,
  encodeProjectCommandRejection,
  planProjectCommand,
  type ProjectCommand,
} from "../orchestration-v2/ProjectCommands.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import { planThreadDeletion } from "../orchestration-v2/ThreadDeletion.ts";
import { deletedProjectOverridePatch } from "../provider/ProjectSettingsOverrideSweep.ts";
import { makeIsManagedWorktreePath } from "../worktreesDirectory.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProjectEnrichmentService from "./ProjectEnrichmentService.ts";
import { makeIsWorktreeContainer } from "./worktreeContainer.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";
import {
  discoverFolders,
  mergeProjectFolders,
  projectFolders,
  sameProjectFolders,
} from "../workspace/WorkspaceFolders.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { UpdateDrainAdmission } from "../updateDrain/UpdateDrainAdmission.ts";
import { getInteractiveThreadParentThreadId } from "@t3tools/contracts/threadArchive";
import type {
  ProjectRegistration,
  ThreadOwner,
} from "@t3tools/contracts/projectRegistration.lastcode";
import type { SavedWorkspaceDisposition } from "@t3tools/contracts/workspaceLifecycle";
import { WorktreeSuspensionRequestError } from "@t3tools/contracts/worktreeSuspensionRpc";
import * as Ref from "effect/Ref";
import {
  isGroupedCreatorThread,
  releaseCreatorGrouping,
} from "../orchestration-v2/CreatorGrouping.ts";
import {
  DispatchModeLimit,
  exceededDispatchModeLimit,
} from "../orchestration-v2/DispatchModeLimit.ts";
import {
  guardWrappedProjectRemoval,
  WrappedProjectChanged,
  type WrappedProjectDeletion,
} from "../orchestration-v2/LastCodeArchiveTemporaryProjects.ts";
import * as AutoPullStatus from "./AutoPullStatus.ts";
import { projectRegistrationView, temporaryProjectsOwnedBy } from "./projectRegistration.ts";
import * as WorkspaceLifecycle from "../workspace/WorkspaceLifecycle.ts";
import * as ProjectRootGuard from "../vcs/ProjectRootGuard.ts";
import { canonicalProjectRoot, withProjectRootLease } from "../workspace/projectRootLease.ts";
import * as SuspensionRegistry from "../workspace/WorktreeSuspensionRegistry.ts";

const isWorktreeSuspensionRequestError = Schema.is(WorktreeSuspensionRequestError);

export interface ProjectCreateInput extends ProjectCreatePayload {
  readonly commandId: CommandId;
  readonly projectId: ProjectId;
}

export interface ProjectUpdateInput extends ProjectUpdatePayload {
  readonly expectedMissingWorkspaceRoot?: string;
  /** Threads working in a folder under the old root continue in the same folder under the new one. */
  readonly moveThreadFolders?: boolean;
  readonly commandId: CommandId;
  readonly projectId: ProjectId;
  /** Added to, and removed by path from, the list the project has when the update commits. */
  readonly trackFolders?: ReadonlyArray<ProjectTrackedFolder> | undefined;
  readonly untrackFolders?: ReadonlyArray<string> | undefined;
}

export interface ProjectBootstrapInput extends ProjectCreateInput {}

export interface ProjectDeleteInput {
  readonly commandId: CommandId;
  readonly projectId: ProjectId;
  readonly force?: boolean;
  readonly expectedThreadIds?: ReadonlyArray<ThreadId>;
  readonly snapshotSequence?: number;
  readonly wrappedProject?: WrappedProjectDeletion;
  readonly savedWorkspace?: SavedWorkspaceDisposition;
}

export class ProjectNotFoundError extends Schema.TaggedError<ProjectNotFoundError>()(
  "ProjectNotFoundError",
  { projectId: ProjectId },
) {
  override get message(): string {
    return `Project ${this.projectId} was not found.`;
  }
}

export class ProjectConflictError extends Schema.TaggedError<ProjectConflictError>()(
  "ProjectConflictError",
  {
    projectId: ProjectId,
    workspaceRoot: Schema.String,
    conflictingProjectId: ProjectId,
  },
) {
  override get message(): string {
    return `Workspace ${this.workspaceRoot} already belongs to project ${this.conflictingProjectId}.`;
  }
}

export class ProjectNotEmptyError extends Schema.TaggedError<ProjectNotEmptyError>()(
  "ProjectNotEmptyError",
  { projectId: ProjectId },
) {
  override get message(): string {
    return `Project ${this.projectId} is not empty.`;
  }
}

/** A change the project's rules refuse, such as an invalid script ID: the caller's input is wrong, nothing failed. */
export class ProjectInvalidError extends Schema.TaggedError<ProjectInvalidError>()(
  "ProjectInvalidError",
  { projectId: ProjectId, detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

export class ProjectOperationError extends Schema.TaggedError<ProjectOperationError>()(
  "ProjectOperationError",
  {
    operation: Schema.Literals([
      "normalize-workspace",
      "read-project",
      "list-projects",
      "list-threads",
      "delete-thread",
      "delete-project-settings",
      "dispatch-project-command",
      "saved-workspace-lifecycle",
    ]),
    projectId: Schema.optional(ProjectId),
    workspaceRoot: Schema.optional(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    if (this.operation === "saved-workspace-lifecycle")
      return "Saved workspace data changed or is protected. Review the saved-data choice before deleting this project.";
    if (this.operation === "delete-project-settings")
      return `Project deletion committed, but settings cleanup failed${this.projectId === undefined ? "" : ` for ${this.projectId}`}. Retry using the original command ID to finish cleanup.`;
    return `Project operation '${this.operation}' failed${this.projectId === undefined ? "" : ` for ${this.projectId}`}.`;
  }
}

export type ProjectServiceError =
  | WrappedProjectChanged
  | ProjectNotFoundError
  | ProjectConflictError
  | ProjectNotEmptyError
  | ProjectInvalidError
  | ProjectOperationError;

interface ProjectPageBounds {
  readonly cursor: number;
  readonly limit: number;
}

interface ProjectPage {
  readonly projects: ReadonlyArray<Project>;
  readonly nextCursor: number | null;
}

export class ProjectService extends Context.Service<
  ProjectService,
  {
    readonly create: (
      input: ProjectCreateInput,
      registration?: ProjectRegistration,
    ) => Effect.Effect<Project, ProjectServiceError>;
    readonly bootstrap: (
      input: ProjectBootstrapInput,
    ) => Effect.Effect<
      { readonly project: Project; readonly created: boolean },
      ProjectServiceError
    >;
    readonly update: (input: ProjectUpdateInput) => Effect.Effect<Project, ProjectServiceError>;
    /**
     * Settles a freshly cloned project on its folder: `subdirectory` when the checkout has it,
     * the checkout itself otherwise.
     */
    readonly finishClone: (input: {
      readonly projectId: ProjectId;
      readonly workspaceRoot: string;
      readonly subdirectory: string | null;
    }) => Effect.Effect<Project, ProjectServiceError>;
    readonly reconcileScripts: (input: {
      readonly commandId: CommandId;
      readonly projectId: ProjectId;
      readonly expectedScripts: ReadonlyArray<ProjectScript>;
      readonly scripts: ReadonlyArray<ProjectScript>;
    }) => Effect.Effect<Project, ProjectServiceError>;
    readonly delete: (
      input: ProjectDeleteInput,
      onCommitted?: Effect.Effect<void>,
    ) => Effect.Effect<Project, ProjectServiceError>;
    readonly getById: (
      projectId: ProjectId,
      options?: { readonly includeDeleted?: boolean },
    ) => Effect.Effect<Option.Option<Project>, ProjectOperationError>;
    readonly getByWorkspaceRoot: (
      workspaceRoot: string,
      options?: { readonly includeDeleted?: boolean },
    ) => Effect.Effect<Option.Option<Project>, ProjectOperationError>;
    /**
     * Where to scan `cwd`'s workspace inventory. A thread's removed managed worktree scans its
     * project, which turn start recreates the worktree from; anything else, or a failure, is `cwd`.
     */
    readonly workspaceScanDirectory: (cwd: string) => Effect.Effect<string>;
    readonly snapshot: Effect.Effect<ProjectSnapshot, ProjectOperationError>;
    /**
     * A page of active projects in creation order, each with its repository
     * identity resolved, so a caller can match projects by repository.
     */
    readonly listPage: (
      input: ProjectPageBounds,
    ) => Effect.Effect<ProjectPage, ProjectOperationError>;
    /** Active temporary projects registered by this exact environment and thread. */
    readonly listTemporaryOwnedBy: (
      owner: ThreadOwner,
      page?: ProjectPageBounds,
    ) => Effect.Effect<ProjectPage, ProjectOperationError>;
    readonly getShell: (
      projectId: ProjectId,
    ) => Effect.Effect<Option.Option<OrchestrationProjectShell>, ProjectOperationError>;
    readonly listShells: (options?: {
      readonly projectIds?: ReadonlyArray<ProjectId>;
    }) => Effect.Effect<ReadonlyArray<OrchestrationProjectShell>, ProjectOperationError>;
    /** Monotonic counter bumped whenever projects or their workspace/tracked folders change. */
    readonly topologyRevision: Effect.Effect<number>;
  }
>()("t3/project/ProjectService") {}

const FOLDER_SYNC_INTERVAL_MS = 30_000;

export const make = Effect.gen(function* () {
  const projects = yield* ProjectStore.ProjectStoreV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const admission = yield* UpdateDrainAdmission;
  const projectEnrichment = yield* ProjectEnrichmentService.ProjectEnrichmentService;
  const autoPullStatus = yield* AutoPullStatus.AutoPullStatus;
  const rootGuard = yield* ProjectRootGuard.ProjectRootGuard;
  const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
  const suspensionRegistry = yield* SuspensionRegistry.WorktreeSuspensionRegistry;
  const threadProjections = yield* ProjectionStore.ProjectionStoreV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const legacyImporter = yield* LegacyV1ThreadImporter.LegacyV1ThreadImporter;
  const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const isManagedWorktreePath = yield* makeIsManagedWorktreePath;
  const isWorktreeContainer = yield* makeIsWorktreeContainer.pipe(
    Effect.provide(ProcessRunner.layer),
  );
  const scope = yield* Effect.scope;
  const workspaceLifecycle = yield* Effect.serviceOption(WorkspaceLifecycle.WorkspaceLifecycle);
  // Commands for one project run in order. Commands that claim a workspace root
  // also hold that root, so two projects cannot both claim it.
  const projectLocks = yield* KeyedLock.make<ProjectId>();
  const workspaceLocks = yield* KeyedLock.make<string>();
  let topologyRevision = 0;

  const toProject = (
    row: ProjectStore.ProjectRow,
    enrichment: ProjectEnrichmentService.ProjectEnrichment | null,
  ): Project => ({
    id: row.projectId,
    title: row.title,
    workspaceRoot: row.workspaceRoot,
    repositoryIdentity: enrichment?.repositoryIdentity ?? null,
    faviconPath: row.faviconPath ?? enrichment?.faviconPath ?? null,
    defaultModelSelection: row.defaultModelSelection,
    defaultThreadEnvMode: row.defaultThreadEnvMode,
    autoPull: row.autoPull,
    projectIcon: row.projectIcon,
    scripts: row.scripts,
    trackedFolders: row.trackedFolders,
    pinnedAt: row.pinnedAt,
    archivedAt: row.archivedAt,
    ...projectRegistrationView(row.registration),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    deletedAt: row.deletedAt,
  });

  // Clients read `trackedFolders` off the project, so the stored list is brought back in step
  // with the disk when a project is read, at most this often. Server work reads the disk itself.
  const folderSyncDue = new Map<ProjectId, number>();
  const scanningRoots = new Set<string>();
  // A snapshot forks one sync per project. Run them one at a time to bound filesystem work.
  const folderScans = yield* Semaphore.make(1);
  const syncFolders = Effect.fn("ProjectService.syncFolders")(function* (
    row: ProjectStore.ProjectRow,
  ) {
    const now = yield* Clock.currentTimeMillis;
    // A pending filesystem read can outlive the refresh interval and still hold a libuv worker.
    if ((folderSyncDue.get(row.projectId) ?? 0) > now || scanningRoots.has(row.workspaceRoot))
      return;
    scanningRoots.add(row.workspaceRoot);
    folderSyncDue.set(row.projectId, now + FOLDER_SYNC_INTERVAL_MS);
    const discovered = yield* discoverFolders(row.workspaceRoot).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      folderScans.withPermits(1),
      Effect.ensuring(Effect.sync(() => scanningRoots.delete(row.workspaceRoot))),
    );
    if (sameProjectFolders(mergeProjectFolders(discovered, row.trackedFolders), row.trackedFolders))
      return;
    const command = {
      type: "project.meta.update",
      commandId: CommandId.make(`project-folders:${row.projectId}:${now}`),
      projectId: row.projectId,
    } as const;
    // `row` was read before the scan: an update since then may have added or removed a folder.
    yield* commit(command, (current) => {
      if (current?.deletedAt !== null || current.workspaceRoot !== row.workspaceRoot)
        return Effect.succeed(null);
      const trackedFolders = mergeProjectFolders(discovered, current.trackedFolders);
      return Effect.succeed(
        sameProjectFolders(trackedFolders, current.trackedFolders)
          ? null
          : { ...command, trackedFolders },
      );
    });
  });

  const hydrate = Effect.fn("ProjectService.hydrate")(function* (row: ProjectStore.ProjectRow) {
    if (row.deletedAt === null) {
      yield* syncFolders(row).pipe(Effect.ignoreCause({ log: true }), Effect.forkIn(scope));
    }
    const enrichment =
      row.deletedAt === null
        ? yield* projectEnrichment.getAvailable(row.workspaceRoot)
        : yield* projectEnrichment.peek(row.workspaceRoot);
    return {
      ...toProject(row, enrichment),
      autoPullStatus: yield* autoPullStatus.get(row.workspaceRoot),
    };
  });

  const readRow = (projectId: ProjectId, options?: { readonly includeDeleted?: boolean }) =>
    projects
      .get(projectId, options)
      .pipe(
        Effect.mapError(
          (cause) => new ProjectOperationError({ operation: "read-project", projectId, cause }),
        ),
      );

  const normalizeWorkspaceRoot = (input: {
    readonly projectId?: ProjectId;
    readonly workspaceRoot: string;
    readonly createIfMissing?: boolean;
  }) =>
    workspacePaths
      // Project roots are stored trimmed (TrimmedNonEmptyString), so lookups and creates must match.
      .normalizeWorkspaceRoot(input.workspaceRoot.trim(), {
        createIfMissing: input.createIfMissing ?? false,
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new ProjectOperationError({
              operation: "normalize-workspace",
              ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
              workspaceRoot: input.workspaceRoot,
              cause,
            }),
        ),
      );

  const rejectWorktreeContainer = Effect.fn("ProjectService.rejectWorktreeContainer")(function* (
    projectId: ProjectId,
    workspaceRoot: string,
  ) {
    if (!(yield* isWorktreeContainer(workspaceRoot))) return;
    return yield* new ProjectInvalidError({
      projectId,
      detail: `${workspaceRoot} holds a repository's worktrees but is not a checkout itself. Add one of its worktrees as the project instead.`,
    });
  });
  // A folder may be missing from disk: it shows as missing until it is restored or removed.
  const withDiscovered = (workspaceRoot: string, added: ReadonlyArray<ProjectTrackedFolder>) =>
    projectFolders({ workspaceRoot, trackedFolders: added }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );

  const normalizeTrackedFolders = Effect.fn("ProjectService.normalizeTrackedFolders")(function* (
    projectId: ProjectId,
    workspaceRoot: string,
    folders: ReadonlyArray<ProjectTrackedFolder>,
    known: ReadonlyArray<ProjectTrackedFolder> = [],
  ) {
    const invalid = (detail: string) => Effect.fail(new ProjectInvalidError({ projectId, detail }));
    const realPath = (target: string) =>
      fileSystem.realPath(target).pipe(Effect.orElseSucceed(() => target));
    // Compared by what a symlink points at, so an alias cannot pass for another folder.
    const realRoot = yield* realPath(workspaceRoot);
    const normalized: Array<ProjectTrackedFolder> = [];
    const seen = new Set<string>();
    // The server finds the repositories inside the project folder itself; callers add the rest.
    for (const folder of folders.filter((entry) => entry.discovered !== true)) {
      if (!path.isAbsolute(folder.path)) {
        return yield* invalid(`Tracked folder '${folder.path}' must be an absolute path.`);
      }
      const folderPath = path.resolve(folder.path);
      const real = yield* realPath(folderPath);
      if (isWithinRoot(path, workspaceRoot, folderPath) || isWithinRoot(path, realRoot, real)) {
        return yield* invalid(
          folderPath === workspaceRoot || real === realRoot
            ? "The project's own folder is always part of it; track other folders."
            : `Tracked folder '${folderPath}' contains the project's own folder.`,
        );
      }
      if (seen.has(real)) {
        return yield* invalid(`Tracked folder '${folderPath}' is listed twice.`);
      }
      seen.add(real);
      normalized.push({ path: folderPath, name: folder.name });
    }
    if (normalized.length > PROJECT_TRACKED_FOLDERS_MAX) {
      return yield* invalid(
        `A project tracks at most ${PROJECT_TRACKED_FOLDERS_MAX} added folders; ${normalized.length} were given.`,
      );
    }
    // Only a folder being added has to be there: one already tracked may have gone missing since.
    return yield* Effect.forEach(
      normalized.filter((folder) => !known.some((existing) => existing.path === folder.path)),
      (folder) =>
        fileSystem.stat(folder.path).pipe(
          Effect.map((info) => info.type === "Directory"),
          Effect.orElseSucceed(() => false),
          Effect.flatMap((isFolder) =>
            isFolder ? Effect.void : invalid(`'${folder.path}' is not a folder on this machine.`),
          ),
        ),
      { discard: true },
    ).pipe(Effect.andThen(withDiscovered(workspaceRoot, normalized)));
  });

  // Git for Windows can't trust an index written inside the distro and rereads every file across the
  // share, so git status can hit its timeout. Checked before normalizing, which already stats the share.
  const rejectWslSharePath = Effect.fn("ProjectService.rejectWslSharePath")(function* (
    projectId: ProjectId,
    workspaceRoot: string,
  ) {
    if (!isWslSharePath(workspaceRoot) || !(yield* HostProcess.isWindows)) return;
    return yield* new ProjectInvalidError({
      projectId,
      detail: `${workspaceRoot.trim()} is inside WSL. Add it to the WSL backend instead of the Windows one.`,
    });
  });

  const commit = Effect.fn("ProjectService.commit")(function* (
    initial: ProjectCommand,
    // Decides the command from the row as it is under the project's lock; null commits nothing.
    // It must keep the command's type and workspace root, which pick the locks.
    refine?: (
      current: ProjectStore.ProjectRow | undefined,
    ) => Effect.Effect<ProjectCommand | null, ProjectServiceError>,
    // Runs under the same lock just before the command first commits; a failure commits nothing,
    // so a retry runs it again, while a retry of a committed command skips it.
    beforeCommit?: Effect.Effect<void, ProjectOperationError>,
  ) {
    const { projectId } = initial;
    const dispatchError = (cause: unknown) =>
      new ProjectOperationError({ operation: "dispatch-project-command", projectId, cause });
    const workspaceRoot = "workspaceRoot" in initial ? initial.workspaceRoot : undefined;
    const planAndCommit = Effect.gen(function* () {
      const project = Option.getOrUndefined(yield* readRow(projectId, { includeDeleted: true }));
      let command = initial;
      if (refine !== undefined) {
        const refined = yield* Effect.exit(refine(project));
        if (Exit.isFailure(refined)) return { refused: refined.cause };
        if (refined.value === null) return null;
        command = refined.value;
      }
      const workspaceOwner =
        workspaceRoot === undefined
          ? undefined
          : Option.getOrUndefined(
              yield* projects
                .findActiveByWorkspaceRoot(workspaceRoot)
                .pipe(Effect.mapError(dispatchError)),
            );
      const now = yield* DateTime.now;
      const eventId = yield* idAllocator.allocate
        .event({ commandId: command.commandId })
        .pipe(Effect.mapError(dispatchError));
      const planned = planProjectCommand({
        command,
        state: { project, workspaceOwner },
        eventId,
        now,
      });
      if (Result.isSuccess(planned)) {
        const { receipt } = yield* Effect.uninterruptible(
          Effect.gen(function* () {
            const committedCommand = yield* eventSink.commitProjectCommand({
              commandId: command.commandId,
              projectId,
              commandType: command.type,
              acceptedAt: now,
              event: planned.success,
              ...(beforeCommit === undefined ? {} : { beforeCommit }),
            });
            if (
              committedCommand.committed &&
              (planned.success.type === "project.created" ||
                planned.success.type === "project.deleted" ||
                planned.success.payload.workspaceRoot !== undefined ||
                planned.success.payload.trackedFolders !== undefined)
            ) {
              topologyRevision += 1;
            }
            return committedCommand;
          }),
        );
        return { receipt };
      }
      const receipt = yield* eventSink.commitRejectedProjectCommand({
        commandId: command.commandId,
        projectId,
        commandType: command.type,
        rejectedAt: now,
        error: encodeProjectCommandRejection(planned.failure),
      });
      return { receipt };
    });
    const outcome = yield* projectLocks
      .withLock(
        projectId,
        workspaceRoot === undefined
          ? planAndCommit
          : workspaceLocks.withLock(
              normalizeProjectPathForComparison(workspaceRoot),
              planAndCommit,
            ),
      )
      .pipe(Effect.mapError(dispatchError));
    if (outcome === null) return;
    if ("refused" in outcome) return yield* Effect.failCause(outcome.refused);
    const { receipt } = outcome;
    if (receipt.projectId !== projectId || receipt.commandType !== initial.type) {
      return yield* dispatchError(
        `Command ${initial.commandId} was already used by ${receipt.commandType} for ${receipt.projectId}.`,
      );
    }
    // Retries re-plan against their own effects; the first receipt determines the outcome.
    if (receipt.status === "accepted") return;
    const rejection = Option.getOrUndefined(decodeProjectCommandRejection(receipt.error));
    switch (rejection?._tag) {
      case "ProjectWorkspaceConflictError":
        return yield* new ProjectConflictError({
          projectId,
          workspaceRoot: rejection.workspaceRoot,
          conflictingProjectId: rejection.conflictingProjectId,
        });
      case "ProjectCommandMissingProjectError":
        return yield* new ProjectNotFoundError({ projectId });
      case "ProjectCommandInvariantError":
        return yield* new ProjectInvalidError({ projectId, detail: rejection.detail });
      default:
        return yield* dispatchError(
          rejection ?? receipt.error ?? "The command was previously rejected.",
        );
    }
  }, withCommandMetrics);

  const readCommitted = Effect.fn("ProjectService.readCommitted")(function* (projectId: ProjectId) {
    const row = yield* readRow(projectId, { includeDeleted: true });
    if (Option.isNone(row)) {
      return yield* new ProjectOperationError({
        operation: "read-project",
        projectId,
        cause: "The accepted project command did not produce a project row.",
      });
    }
    return yield* hydrate(row.value);
  });

  const getById: ProjectService["Service"]["getById"] = Effect.fn("ProjectService.getById")(
    function* (projectId, options) {
      const row = yield* readRow(projectId, options);
      return Option.isNone(row) ? Option.none() : Option.some(yield* hydrate(row.value));
    },
  );

  const workspaceScanDirectory = Effect.fn("ProjectService.workspaceScanDirectory")(
    function* (cwd: string) {
      if (yield* fileSystem.exists(cwd).pipe(Effect.orElseSucceed(() => true))) return cwd;
      if (!(yield* isManagedWorktreePath(cwd))) return cwd;
      const snapshot = yield* Effect.flatten(
        threadProjections.readShellSnapshot({ worktreePath: cwd }),
      );
      const thread = [...snapshot.threads, ...snapshot.archivedThreads].find(
        (candidate) => candidate.branch !== null,
      );
      if (thread === undefined) return cwd;
      return Option.getOrUndefined(yield* readRow(thread.projectId))?.workspaceRoot ?? cwd;
    },
    (effect, cwd) => Effect.orElseSucceed(effect, () => cwd),
  );

  const getByWorkspaceRoot: ProjectService["Service"]["getByWorkspaceRoot"] = Effect.fn(
    "ProjectService.getByWorkspaceRoot",
  )(function* (workspaceRoot, options) {
    const normalized = yield* normalizeWorkspaceRoot({ workspaceRoot });
    const row = yield* (
      options?.includeDeleted === true
        ? projects
            .list({ includeDeleted: true })
            .pipe(
              Effect.map((rows) =>
                Option.fromUndefinedOr(
                  rows.find((row) => row.workspaceRoot === normalized) ??
                    rows.find(
                      (row) =>
                        normalizeProjectPathForComparison(row.workspaceRoot) ===
                        normalizeProjectPathForComparison(normalized),
                    ),
                ),
              ),
            )
        : projects.findActiveByWorkspaceRoot(normalized)
    ).pipe(
      Effect.mapError((cause) => new ProjectOperationError({ operation: "list-projects", cause })),
    );
    return Option.isNone(row) ? Option.none() : Option.some(yield* hydrate(row.value));
  });

  // Once project settings are folded, project defaults resolve from Settings only, where the app's editor saves them.
  const saveProjectSettings = (
    projectId: ProjectId,
    input: Pick<
      ProjectUpdateInput,
      "scripts" | "defaultModelSelection" | "defaultThreadEnvMode" | "autoPull"
    >,
  ) =>
    input.scripts === undefined &&
    input.defaultModelSelection === undefined &&
    input.defaultThreadEnvMode === undefined &&
    input.autoPull === undefined
      ? Effect.void
      : (() => {
          const patch = {
            ...(input.scripts === undefined ? {} : { defaultProjectScripts: input.scripts }),
            ...(input.defaultModelSelection == null
              ? {}
              : { defaultModelSelection: input.defaultModelSelection }),
            ...(input.defaultThreadEnvMode == null
              ? {}
              : { defaultThreadEnvMode: input.defaultThreadEnvMode }),
            ...(input.autoPull === undefined ? {} : { defaultAutoPull: input.autoPull }),
          };
          return settings
            .updateProjectSettingsOverrides(
              projectId,
              (current) => {
                const entry = { ...current, ...patch };
                // A cleared project default inherits the machine's setting again.
                if (input.defaultModelSelection === null) delete entry.defaultModelSelection;
                if (input.defaultThreadEnvMode === null) delete entry.defaultThreadEnvMode;
                return entry;
              },
              patch,
            )
            .pipe(
              Effect.asVoid,
              Effect.mapError(
                (cause) =>
                  new ProjectOperationError({
                    operation: "dispatch-project-command",
                    projectId,
                    cause,
                  }),
              ),
            );
        })();

  const guardRecoveryDestination = Effect.fn("ProjectService.guardRecoveryDestination")(function* (
    projectId: ProjectId,
    workspaceRoot: string,
  ) {
    const protection = yield* suspensionRegistry.recoveryDestinationProtection(workspaceRoot).pipe(
      Effect.mapError(
        (cause) =>
          new ProjectOperationError({
            operation: "normalize-workspace",
            projectId,
            workspaceRoot,
            cause,
          }),
      ),
    );
    if (protection !== null)
      return yield* new ProjectInvalidError({ projectId, detail: protection });
  });

  const create: ProjectService["Service"]["create"] = Effect.fn("ProjectService.create")(
    function* (input, registration) {
      yield* rejectWslSharePath(input.projectId, input.workspaceRoot);
      const workspaceRoot = yield* withProjectRootLease(
        Effect.gen(function* () {
          let root: string;
          if (input.createWorkspaceRootIfMissing) {
            const existing = yield* workspacePaths
              .normalizeWorkspaceRoot(input.workspaceRoot)
              .pipe(Effect.result);
            if (Result.isSuccess(existing)) {
              root = existing.success;
            } else if (existing.failure._tag === "WorkspaceRootNotExistsError") {
              const candidate = existing.failure.normalizedWorkspaceRoot;
              const protect = (value: string) =>
                suspensionRegistry.automaticProtection(value).pipe(
                  Effect.mapError(
                    (cause) =>
                      new ProjectOperationError({
                        operation: "normalize-workspace",
                        projectId: input.projectId,
                        workspaceRoot: input.workspaceRoot,
                        cause,
                      }),
                  ),
                );
              const resolved = yield* canonicalProjectRoot(candidate).pipe(
                Effect.mapError(
                  (cause) =>
                    new ProjectOperationError({
                      operation: "normalize-workspace",
                      projectId: input.projectId,
                      workspaceRoot: input.workspaceRoot,
                      cause,
                    }),
                ),
              );
              const protection = (yield* protect(candidate)) ?? (yield* protect(resolved));
              if (protection !== null)
                return yield* new ProjectInvalidError({
                  projectId: input.projectId,
                  detail: protection,
                });
              root = yield* normalizeWorkspaceRoot({
                projectId: input.projectId,
                workspaceRoot: input.workspaceRoot,
                createIfMissing: true,
              });
            } else {
              return yield* new ProjectOperationError({
                operation: "normalize-workspace",
                projectId: input.projectId,
                workspaceRoot: input.workspaceRoot,
                cause: existing.failure,
              });
            }
          } else {
            root = yield* normalizeWorkspaceRoot({
              projectId: input.projectId,
              workspaceRoot: input.workspaceRoot,
            });
          }
          yield* rejectWorktreeContainer(input.projectId, root);
          yield* guardRecoveryDestination(input.projectId, root);
          const trackedFolders = yield* normalizeTrackedFolders(
            input.projectId,
            root,
            input.trackedFolders ?? [],
          );
          yield* commit(
            {
              type: "project.create",
              commandId: input.commandId,
              projectId: input.projectId,
              title: input.title,
              workspaceRoot: root,
              ...(registration === undefined ? {} : { registration }),
              ...(input.defaultModelSelection === undefined
                ? {}
                : { defaultModelSelection: input.defaultModelSelection }),
              ...(input.scripts === undefined ? {} : { scripts: input.scripts }),
              trackedFolders,
            },
            undefined,
            saveProjectSettings(input.projectId, {
              scripts: input.scripts,
              defaultModelSelection: input.defaultModelSelection,
            }),
          );
          return root;
        }),
      );
      yield* rootGuard.protect(workspaceRoot);
      yield* projectEnrichment.invalidate([workspaceRoot]);
      return yield* readCommitted(input.projectId);
    },
  );

  const moveThreadFolders = Effect.fn("ProjectService.moveThreadFolders")(
    function* (projectId: ProjectId, previousRoot: string, workspaceRoot: string) {
      const snapshot = yield* threadProjections.getShellSnapshot({ projectId });
      yield* Effect.forEach(
        [...snapshot.threads, ...snapshot.archivedThreads],
        ({ id: threadId }) =>
          threadCommands.withLock(
            threadId,
            Effect.gen(function* () {
              const thread = yield* threadProjections.getThread(threadId);
              if (
                thread.projectId !== projectId ||
                thread.worktreePath === null ||
                !isWithinRoot(path, thread.worktreePath, previousRoot)
              )
                return;
              yield* eventSink.write({
                events: [
                  {
                    id: yield* idAllocator.allocate.event({ threadId }),
                    type: "thread.metadata-updated",
                    threadId,
                    occurredAt: yield* DateTime.now,
                    payload: {
                      ...thread,
                      worktreePath: path.join(
                        workspaceRoot,
                        path.relative(previousRoot, thread.worktreePath),
                      ),
                    },
                  },
                ],
              });
            }),
          ),
        { discard: true },
      );
    },
    (effect, projectId) =>
      Effect.mapError(
        effect,
        (cause) =>
          new ProjectOperationError({ operation: "dispatch-project-command", projectId, cause }),
      ),
  );

  const update: ProjectService["Service"]["update"] = Effect.fn("ProjectService.update")(
    function* (input) {
      const run = Effect.gen(function* () {
        const existing = yield* readRow(input.projectId);
        if (Option.isNone(existing)) {
          return yield* new ProjectNotFoundError({ projectId: input.projectId });
        }
        const previousRoot = existing.value.workspaceRoot;
        if (input.workspaceRoot !== undefined && input.workspaceRoot !== previousRoot) {
          yield* rejectWslSharePath(input.projectId, input.workspaceRoot);
        }
        const workspaceRoot =
          input.workspaceRoot === undefined
            ? previousRoot
            : yield* normalizeWorkspaceRoot({
                projectId: input.projectId,
                workspaceRoot: input.workspaceRoot,
              });
        if (workspaceRoot !== previousRoot) {
          yield* rejectWorktreeContainer(input.projectId, workspaceRoot);
          yield* guardRecoveryDestination(input.projectId, workspaceRoot);
        }
        const command = {
          type: "project.meta.update",
          commandId: input.commandId,
          projectId: input.projectId,
          ...(input.title === undefined ? {} : { title: input.title }),
          ...(workspaceRoot === previousRoot ? {} : { workspaceRoot }),
          ...(input.defaultModelSelection === undefined
            ? {}
            : { defaultModelSelection: input.defaultModelSelection }),
          ...(input.autoPull === undefined ? {} : { autoPull: input.autoPull }),
          ...(input.projectIcon === undefined ? {} : { projectIcon: input.projectIcon }),
          ...(input.faviconPath === undefined ? {} : { faviconPath: input.faviconPath }),
          ...(input.defaultThreadEnvMode === undefined
            ? {}
            : { defaultThreadEnvMode: input.defaultThreadEnvMode }),
          ...(input.scripts === undefined ? {} : { scripts: input.scripts }),
          ...(input.pinned === undefined ? {} : { pinned: input.pinned }),
          ...(input.archived === undefined ? {} : { archived: input.archived }),
          ...(input.keepTemporary === undefined ? {} : { keepTemporary: input.keepTemporary }),
        } as const;
        // Checked against the row under the lock: an update that ran meanwhile may have moved the
        // project's folder or changed what it tracks.
        yield* commit(
          command,
          Effect.fnUntraced(function* (current) {
            if (current === undefined || current.deletedAt !== null) return command;
            if (input.expectedMissingWorkspaceRoot !== undefined) {
              const root = yield* fileSystem.stat(current.workspaceRoot).pipe(
                Effect.map((stat) => (stat.type === "Directory" ? "present" : "missing")),
                Effect.catch((error) =>
                  Effect.succeed(
                    WorkspacePaths.isUnreachableFolder(error) ? "missing" : "unreadable",
                  ),
                ),
              );
              if (root === "unreadable") {
                return yield* new ProjectInvalidError({
                  projectId: input.projectId,
                  detail: `Could not check the project directory: ${current.workspaceRoot}`,
                });
              }
              if (
                current.workspaceRoot !== input.expectedMissingWorkspaceRoot ||
                root === "present"
              ) {
                return yield* new ProjectInvalidError({
                  projectId: input.projectId,
                  detail: "The project directory is available. Reopen the thread and try again.",
                });
              }
            }
            const root = command.workspaceRoot ?? current.workspaceRoot;
            // Moving the project's folder re-checks the folders it keeps tracking.
            const untracked = new Set(
              (input.untrackFolders ?? []).map((entry) => path.resolve(entry)),
            );
            const tracking = input.trackFolders ?? [];
            if (
              input.trackedFolders === undefined &&
              untracked.size === 0 &&
              tracking.length === 0 &&
              root === current.workspaceRoot
            )
              return command;
            const listed: ReadonlyArray<ProjectTrackedFolder> =
              input.trackedFolders ?? current.trackedFolders;
            const kept = listed.filter(
              (folder) => folder.discovered !== true && !untracked.has(path.resolve(folder.path)),
            );
            const trackedFolders = yield* normalizeTrackedFolders(
              input.projectId,
              root,
              [
                ...kept,
                ...tracking.filter(
                  (folder) =>
                    !kept.some((entry) => path.resolve(entry.path) === path.resolve(folder.path)),
                ),
              ],
              current.trackedFolders,
            );
            return { ...command, trackedFolders };
          }),
          // Once the root change is accepted, move threads first so a partial move can be retried.
          (workspaceRoot !== previousRoot && input.moveThreadFolders === true
            ? moveThreadFolders(input.projectId, previousRoot, workspaceRoot)
            : Effect.void
          ).pipe(Effect.andThen(saveProjectSettings(input.projectId, input))),
        );
        if (workspaceRoot !== previousRoot) {
          yield* rootGuard.protect(workspaceRoot);
        }
        if (workspaceRoot !== previousRoot || input.faviconPath !== undefined) {
          yield* projectEnrichment.invalidate([previousRoot, workspaceRoot]);
        }
        return yield* readCommitted(input.projectId);
      });
      const update = input.keepTemporary === true ? threadCommands.withPersistenceLock(run) : run;
      return yield* input.workspaceRoot === undefined ? update : withProjectRootLease(update);
    },
  );

  const finishClone: ProjectService["Service"]["finishClone"] = Effect.fn(
    "ProjectService.finishClone",
  )(function* (input) {
    const nested =
      input.subdirectory === null ? null : path.join(input.workspaceRoot, input.subdirectory);
    const inside =
      nested !== null &&
      isWithinRoot(path, nested, input.workspaceRoot) &&
      (yield* fileSystem.stat(nested).pipe(
        Effect.map((stat) => stat.type === "Directory"),
        Effect.orElseSucceed(() => false),
      ));
    const workspaceRoot = inside ? nested : input.workspaceRoot;
    yield* projectEnrichment.refreshRepositoryIdentity(workspaceRoot);
    const project = yield* update({
      commandId: CommandId.make(`project-clone-done:${input.projectId}`),
      projectId: input.projectId,
      workspaceRoot,
    });
    // The folder was empty when the project was created, so the cached
    // enrichment says "no repository" and clients cannot group it yet.
    yield* projectEnrichment.invalidate([workspaceRoot]);
    yield* projectEnrichment.request(workspaceRoot);
    return project;
  });

  const reconcileScripts: ProjectService["Service"]["reconcileScripts"] = Effect.fn(
    "ProjectService.reconcileScripts",
  )(function* (input) {
    yield* commit({ type: "project.scripts.reconcile", ...input });
    return yield* readCommitted(input.projectId);
  });

  const bootstrap: ProjectService["Service"]["bootstrap"] = Effect.fn("ProjectService.bootstrap")(
    function* (input) {
      const existing = yield* getByWorkspaceRoot(input.workspaceRoot);
      if (Option.isSome(existing)) return { project: existing.value, created: false };
      return { project: yield* create(input), created: true };
    },
  );

  const deleteChildThread = Effect.fn("ProjectService.deleteChildThread")(function* (
    input: ProjectDeleteInput,
    threadId: ThreadId,
  ) {
    // Project deletion already holds persistence. Take the creator and every
    // ordinary grouped conversation in the same order as thread lifecycle commands.
    while (true) {
      const groupedIds = yield* threadProjections.getGroupedCreatorThreadIds([threadId]);
      const paths = yield* Effect.forEach([...new Set([threadId, ...groupedIds])], (id) =>
        Effect.gen(function* () {
          const path: ThreadId[] = [];
          let ancestor: ThreadId | null = id;
          while (ancestor !== null) {
            path.unshift(ancestor);
            const thread: OrchestrationV2ThreadShell | null =
              yield* threadProjections.getThreadShell(ancestor);
            ancestor = thread?.lineage.parentThreadId ?? null;
          }
          return { id, path };
        }),
      );
      const ids = paths
        .toSorted((left, right) => {
          for (let index = 0; index < Math.min(left.path.length, right.path.length); index++) {
            const a = left.path[index]!;
            const b = right.path[index]!;
            if (a !== b) return a < b ? -1 : 1;
          }
          return left.path.length - right.path.length;
        })
        .map(({ id }) => id);
      const completed = yield* ids.reduceRight(
        (effect, id) => threadCommands.withLock(id, effect),
        Effect.gen(function* () {
          yield* legacyImporter.ensureTranscript(threadId);
          const projection = yield* threadProjections.getThreadRecords(
            threadId,
            [
              "runs",
              "attempts",
              "nodes",
              "providerTurns",
              "runtimeRequests",
              "subagents",
              "providerSessions",
              "providerThreads",
            ],
            // The plan cancels only active runs' work, so finished runs' history stays unread.
            { recentCommandRuns: { keepRunIds: [] }, runtimeRequestStatuses: ["pending"] },
          );
          if (
            projection.thread.deletedAt !== null ||
            projection.thread.projectId !== input.projectId
          )
            return true;
          const currentGroupedIds = yield* threadProjections.getGroupedCreatorThreadIds([threadId]);
          // A creator-linked conversation can arrive while these locks are acquired.
          // Release the locks and collect again before planning any changes.
          if (currentGroupedIds.some((id) => !ids.includes(id))) return false;
          const grouped = (yield* Effect.forEach(currentGroupedIds, (id) =>
            threadProjections.getThread(id),
          )).filter(
            (thread) =>
              thread.id !== threadId &&
              getInteractiveThreadParentThreadId(thread) === threadId &&
              isGroupedCreatorThread(thread),
          );
          const limit = yield* DispatchModeLimit;
          if (limit !== undefined) {
            for (const thread of [projection.thread, ...grouped]) {
              const mode = exceededDispatchModeLimit(limit, thread);
              if (mode === undefined) continue;
              if (limit.refused !== undefined)
                yield* Ref.set(limit.refused, {
                  threadId: thread.id,
                  mode,
                  runtimeMode: thread.runtimeMode,
                  interactionMode: thread.interactionMode,
                });
              return yield* Effect.fail(
                `Thread '${thread.id}' exceeds the permitted ${mode} mode for project deletion.`,
              );
            }
          }
          const command = {
            type: "thread.delete" as const,
            commandId: CommandId.make(`${input.commandId}:delete-thread:${threadId}`),
            threadId,
          };
          const now = yield* DateTime.now;
          const plan = yield* planThreadDeletion({
            command,
            projection,
            attachmentIds: yield* threadProjections.getThreadAttachmentIds(threadId),
            now,
            idAllocator,
          });
          const releases = yield* Effect.forEach(grouped, (thread) =>
            Effect.gen(function* () {
              return {
                id: yield* idAllocator.allocate.event({
                  threadId: thread.id,
                  commandId: command.commandId,
                }),
                type: "thread.metadata-updated" as const,
                threadId: thread.id,
                occurredAt: now,
                payload: releaseCreatorGrouping(thread),
              };
            }),
          );
          const committed = yield* eventSink.commitCommand({
            commandId: command.commandId,
            commandType: command.type,
            threadId,
            acceptedAt: now,
            events: [...plan.events, ...releases],
            effects: plan.effects,
            cancelUnsettledEffects: {
              effectTypes: ["provider-runtime.continue", "thread-title.generate"],
              reason: "Thread deleted.",
            },
          });
          if (
            committed.receipt.threadId !== command.threadId ||
            committed.receipt.commandType !== command.type
          ) {
            return yield* Effect.fail(
              "The thread deletion command ID belongs to a different command.",
            );
          }
          if (committed.receipt.status === "rejected") {
            return yield* Effect.fail(
              committed.receipt.error ?? "Thread deletion was previously rejected.",
            );
          }
          return true;
        }),
      );
      if (completed) return;
    }
  });

  const deleteChildThreads = Effect.fn("ProjectService.deleteChildThreads")(function* (
    input: ProjectDeleteInput,
  ) {
    const { projectId } = input;
    yield* legacyImporter.reconcileShells.pipe(
      Effect.mapError(
        (cause) => new ProjectOperationError({ operation: "list-threads", projectId, cause }),
      ),
    );
    // The V2 shell is the only record of which threads are live.
    const snapshot = yield* threadProjections
      .getShellSnapshot({ projectId })
      .pipe(
        Effect.mapError(
          (cause) => new ProjectOperationError({ operation: "list-threads", projectId, cause }),
        ),
      );
    // Newest first: a source deleted while its fork lives keeps the pages that fork shows.
    const projectThreads = [...snapshot.threads, ...snapshot.archivedThreads].sort(
      (a, b) => DateTime.toEpochMillis(b.createdAt) - DateTime.toEpochMillis(a.createdAt),
    );
    if (input.wrappedProject !== undefined)
      yield* guardWrappedProjectRemoval(
        threadProjections,
        projectId,
        projectThreads,
        input.wrappedProject,
      ).pipe(
        Effect.mapError((cause) =>
          cause._tag === "WrappedProjectChanged"
            ? cause
            : new ProjectOperationError({ operation: "list-threads", projectId, cause }),
        ),
      );
    if (projectThreads.length > 0 && input.force !== true) {
      return yield* new ProjectNotEmptyError({ projectId });
    }
    // A thread the client did not list was either counted unloaded at its snapshot or changed since.
    // Subagent and side-chat threads are left out: clients neither hold nor count them.
    if (input.expectedThreadIds !== undefined && input.snapshotSequence !== undefined) {
      const expected = new Set(input.expectedThreadIds);
      for (const thread of snapshot.threads) {
        if (expected.has(thread.id) || !isListedThreadLineage(thread.lineage)) continue;
        const sequence = yield* eventSink
          .latestSequence({ threadId: thread.id })
          .pipe(
            Effect.mapError(
              (cause) => new ProjectOperationError({ operation: "list-threads", projectId, cause }),
            ),
          );
        if (sequence > input.snapshotSequence) {
          return yield* new ProjectInvalidError({
            projectId,
            detail:
              "The project has new threads since removal was confirmed. Review them and try again.",
          });
        }
      }
    }
    const persistent = projectThreads.find((thread) => thread.persistent === true);
    if (persistent !== undefined)
      return yield* new ProjectOperationError({
        operation: "delete-thread",
        projectId,
        cause: `Persistent thread '${persistent.id}' must be released before deleting its project.`,
      });
    const unresolvedArchive = projectThreads.find((thread) => thread.archivePending != null);
    if (unresolvedArchive !== undefined)
      return yield* new ProjectOperationError({
        operation: "delete-thread",
        projectId,
        cause:
          unresolvedArchive.archivePending?.status === "failed"
            ? "This thread is part of a failed archive, so retry or dismiss that archive before deleting the thread."
            : "A conversation in this family is still stopping before archive. Wait for its archive to finish.",
      });
    const unfinishedCleanup = (yield* threadProjections.getWorktreeCleanupThreads.pipe(
      Effect.mapError(
        (cause) => new ProjectOperationError({ operation: "list-threads", projectId, cause }),
      ),
    )).find((thread) => thread.projectId === projectId);
    if (unfinishedCleanup !== undefined)
      return yield* new ProjectOperationError({
        operation: "delete-thread",
        projectId,
        cause: `Thread '${unfinishedCleanup.id}' has unfinished worktree cleanup. Retry or abandon it before deleting the project.`,
      });
    // Delete children durably before the project so a failed cascade can be retried.
    yield* Effect.forEach(
      projectThreads,
      (thread) =>
        deleteChildThread(input, thread.id).pipe(
          Effect.mapError(
            (cause) => new ProjectOperationError({ operation: "delete-thread", projectId, cause }),
          ),
        ),
      { concurrency: 1, discard: true },
    );
  });

  const deleteProject: ProjectService["Service"]["delete"] = Effect.fn("ProjectService.delete")(
    function* (input, onCommitted = Effect.void) {
      const operation = Effect.gen(function* () {
        const { projectId } = input;
        const workspaceRoot = yield* threadCommands.withDeletionLock(
          threadCommands.withPersistenceLock(
            Effect.gen(function* () {
              // Read deleted rows so retries replay receipts and other command ids fail as not found.
              const existing = yield* readRow(projectId, { includeDeleted: true });
              if (Option.isNone(existing)) {
                return yield* new ProjectNotFoundError({ projectId });
              }

              if (existing.value.deletedAt === null) {
                if (
                  input.wrappedProject !== undefined &&
                  temporaryProjectsOwnedBy([existing.value], input.wrappedProject.owner).length ===
                    0
                )
                  return yield* new WrappedProjectChanged({ projectId });
                yield* deleteChildThreads(input);
              }
              yield* commit({ type: "project.delete", commandId: input.commandId, projectId });
              return existing.value.workspaceRoot;
            }),
          ),
        );
        // Clone creation acquires persistence while holding the tracker lock.
        // Release persistence before caller-owned cleanup takes that lock.
        yield* onCommitted;
        yield* projectEnrichment.invalidate([workspaceRoot]);
        // Remove provider overrides and access grants; receipt replay retries interrupted cleanup.
        yield* settings.getSettings.pipe(
          Effect.flatMap(({ projectSettingsOverrides }) =>
            settings.updateSettings({
              projectSettingsOverrides: {
                [projectId]: deletedProjectOverridePatch(projectSettingsOverrides[projectId]),
              },
            }),
          ),
          Effect.retry({ times: 2 }),
          Effect.mapError(
            (cause) =>
              new ProjectOperationError({
                operation: "delete-project-settings",
                projectId,
                cause,
              }),
          ),
        );
        return yield* readCommitted(projectId);
      });
      // Completed receipt replay has no child cleanup to admit. Fresh cascades
      // take admission before persistence and child locks, just like thread.delete.
      const existing = yield* readRow(input.projectId, { includeDeleted: true });
      const lifecycleOperation = Option.isSome(workspaceLifecycle)
        ? workspaceLifecycle.value
            .run(
              {
                operation: "delete",
                target: { kind: "project", projectId: input.projectId },
                commandId: input.commandId,
                ...(input.savedWorkspace === undefined
                  ? {}
                  : { savedWorkspace: input.savedWorkspace }),
              },
              operation,
            )
            .pipe(
              Effect.mapError((cause) =>
                isWorktreeSuspensionRequestError(cause)
                  ? new ProjectOperationError({
                      operation: "saved-workspace-lifecycle",
                      projectId: input.projectId,
                      cause,
                    })
                  : cause,
              ),
            )
        : input.savedWorkspace?.mode === "discard"
          ? Effect.fail(
              new ProjectOperationError({
                operation: "saved-workspace-lifecycle",
                projectId: input.projectId,
                cause: new WorktreeSuspensionRequestError({
                  reason: "unavailable",
                  message: "Saved workspace disposal is unavailable.",
                }),
              }),
            )
          : operation;
      if (Option.isSome(existing) && existing.value.deletedAt !== null)
        return yield* lifecycleOperation;
      return yield* admission.admit("thread-delete", lifecycleOperation).pipe(
        Effect.catchTags({
          UpdateDrainAdmissionError: Effect.fn("ProjectService.deleteThread.admissionRefused")(
            function* (cause) {
              // An original delete may have committed while this duplicate waited
              // behind it and the drain. Commit validates the replay under its locks.
              const recorded = yield* readRow(input.projectId, { includeDeleted: true });
              if (Option.isSome(recorded) && recorded.value.deletedAt !== null)
                return yield* lifecycleOperation;
              return yield* cause;
            },
          ),
        }),
        Effect.mapError((cause) =>
          cause._tag === "UpdateDrainAdmissionError" || cause._tag === "UpdateDrainError"
            ? new ProjectOperationError({
                operation: "delete-thread",
                projectId: input.projectId,
                cause,
              })
            : cause,
        ),
      );
    },
  );

  const enrichShell = (shell: OrchestrationProjectShell) =>
    projectEnrichment.getAvailable(shell.workspaceRoot).pipe(
      Effect.map((enrichment) => ({
        ...shell,
        repositoryIdentity: enrichment.repositoryIdentity,
      })),
    );

  const getShell: ProjectService["Service"]["getShell"] = Effect.fn("ProjectService.getShell")(
    function* (projectId) {
      const shell = yield* projects
        .getShell(projectId)
        .pipe(
          Effect.mapError(
            (cause) => new ProjectOperationError({ operation: "read-project", projectId, cause }),
          ),
        );
      return Option.isNone(shell) ? shell : Option.some(yield* enrichShell(shell.value));
    },
  );

  const listShells: ProjectService["Service"]["listShells"] = Effect.fn(
    "ProjectService.listShells",
  )(function* (options) {
    const shells = yield* projects
      .listShells(options)
      .pipe(
        Effect.mapError(
          (cause) => new ProjectOperationError({ operation: "list-projects", cause }),
        ),
      );
    return yield* Effect.forEach(shells, enrichShell, { concurrency: 16 });
  });

  const listRows = (options?: Parameters<typeof projects.list>[0]) =>
    projects
      .list(options)
      .pipe(
        Effect.mapError(
          (cause) => new ProjectOperationError({ operation: "list-projects", cause }),
        ),
      );

  const snapshot = Effect.gen(function* () {
    const rows = yield* listRows();
    const hydrated = yield* Effect.forEach(rows, hydrate, { concurrency: 8 });
    return {
      projects: hydrated,
      updatedAt: DateTime.formatIso(yield* DateTime.now),
    } satisfies ProjectSnapshot;
  });

  const pageOfRows = Effect.fn("ProjectService.pageOfRows")(function* (
    rows: ReadonlyArray<ProjectStore.ProjectRow>,
    { cursor, limit }: ProjectPageBounds,
  ) {
    const projects = yield* Effect.forEach(
      rows.slice(0, limit),
      (row) =>
        // Catalog lookups should not schedule a folder scan for every project.
        projectEnrichment.getAvailable(row.workspaceRoot).pipe(
          Effect.zipWith(autoPullStatus.get(row.workspaceRoot), (enrichment, status) => ({
            ...toProject(row, enrichment),
            autoPullStatus: status,
          })),
          Effect.filterOrElse(
            (project) => project.repositoryIdentity !== null,
            (project) =>
              projectEnrichment
                .readRepositoryIdentity(project.workspaceRoot)
                .pipe(Effect.map((repositoryIdentity) => ({ ...project, repositoryIdentity }))),
          ),
        ),
      { concurrency: 8 },
    );
    return { projects, nextCursor: rows.length > limit ? cursor + limit : null };
  });

  const listPage: ProjectService["Service"]["listPage"] = (page) =>
    listRows({ page: { cursor: page.cursor, limit: page.limit + 1 } }).pipe(
      Effect.flatMap((rows) => pageOfRows(rows, page)),
    );

  const listTemporaryOwnedBy: ProjectService["Service"]["listTemporaryOwnedBy"] = (owner, page) =>
    listRows().pipe(
      Effect.map((rows) => temporaryProjectsOwnedBy(rows, owner)),
      Effect.flatMap((rows) => {
        const bounds = page ?? { cursor: 0, limit: rows.length };
        return pageOfRows(rows.slice(bounds.cursor, bounds.cursor + bounds.limit + 1), bounds);
      }),
    );

  return ProjectService.of({
    create,
    bootstrap,
    update,
    finishClone,
    reconcileScripts,
    delete: deleteProject,
    getById,
    getByWorkspaceRoot,
    workspaceScanDirectory,
    snapshot,
    listPage,
    listTemporaryOwnedBy,
    getShell,
    listShells,
    topologyRevision: Effect.sync(() => topologyRevision),
  });
});

export const layer = Layer.effect(ProjectService, make).pipe(
  Layer.provide(ThreadCommandExecutor.layer),
);
