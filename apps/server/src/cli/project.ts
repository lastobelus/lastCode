import {
  AuthStandardClientScopes,
  CommandId,
  EnvironmentHttpCommonError,
  EnvironmentRequestInvalidError,
  PROJECT_TRACKED_FOLDERS_MAX,
  type ProjectMutation,
  type ProjectSnapshot,
  ProjectId,
  ProjectScript,
} from "@t3tools/contracts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { normalizeFileMetadataPath } from "@t3tools/shared/path";
import { T3ProjectFileFromJson } from "@t3tools/shared/t3ProjectFile";
import * as Console from "effect/Console";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import { Argument, Command, Flag, GlobalFlag } from "effect/cli";
import { HttpClient, HttpClientError } from "effect/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";

import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as UpdateDrainRepository from "../persistence/UpdateDrainRepository.ts";
import * as ProcessRunner from "../processRunner.ts";
import type * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { graphemePrefix } from "@t3tools/shared/graphemes";
import { projectMutationOperation } from "../project/ProjectMutation.ts";
import * as T3ProjectFileLoader from "../project/T3ProjectFileLoader.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerOwnerLease from "../serverOwnerLease.ts";
import * as ServerOwnership from "../serverOwnership.ts";
import {
  clearPersistedServerRuntimeState,
  isProcessAlive,
  readLiveServerRuntimeState,
  readPersistedServerRuntimeState,
} from "../serverRuntimeState.ts";
import * as UpdateDrain from "../updateDrain/UpdateDrain.ts";
import * as UpdateDrainAdmission from "../updateDrain/UpdateDrainAdmission.ts";
import { discoverFolders, mergeProjectFolders } from "../workspace/WorkspaceFolders.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as WorktreeSuspensionRegistry from "../workspace/WorktreeSuspensionRegistry.ts";
import { type CliAuthLocationFlags, projectLocationFlags, resolveCliAuthConfig } from "./config.ts";
import {
  ManagedProjectActionState,
  ProjectActionReconciliationError,
  prepareManagedProjectActionPendingState,
  markManagedProjectActionPendingStateApplied,
  reconcileProjectActions,
  resolveManagedProjectActionPendingState,
} from "./projectActionReconciliation.ts";
import * as RunningServer from "./runningServer.ts";
import { projectIconCommand } from "./projectIcon.ts";

type ProjectMutationTarget = {
  readonly id: ProjectId;
  readonly title: string;
  readonly workspaceRoot: string;
};

type ProjectCliDispatchCommand = ProjectMutation;

const isEnvironmentHttpCommonError = Schema.is(EnvironmentHttpCommonError);
const isEnvironmentRequestInvalidError = Schema.is(EnvironmentRequestInvalidError);
const isProjectServiceNotEmptyError = Schema.is(ProjectService.ProjectNotEmptyError);
const isRunningServerTransportError = Schema.is(
  Schema.Union([
    RunningServer.RunningServerUnreachableError,
    RunningServer.RunningServerNoReplyError,
  ]),
);

export class ProjectCommandIdGenerationError extends Schema.TaggedError<ProjectCommandIdGenerationError>()(
  "ProjectCommandIdGenerationError",
  {
    operation: Schema.Literal("generateProjectCommandId"),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Failed to generate a project command identifier.";
  }
}

export class ProjectLiveServerDeclaredResponseError extends Schema.TaggedError<ProjectLiveServerDeclaredResponseError>()(
  "ProjectLiveServerDeclaredResponseError",
  {
    operation: Schema.Literal("callLiveServer"),
    code: Schema.String,
    traceId: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Server request failed (${this.code}, trace ${this.traceId}).`;
  }
}

export class ProjectLiveServerUndeclaredStatusError extends Schema.TaggedError<ProjectLiveServerUndeclaredStatusError>()(
  "ProjectLiveServerUndeclaredStatusError",
  {
    operation: Schema.Literal("callLiveServer"),
    status: Schema.Int,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Server request failed with undeclared status ${this.status}.`;
  }
}

export class ProjectLiveServerRequestError extends Schema.TaggedError<ProjectLiveServerRequestError>()(
  "ProjectLiveServerRequestError",
  {
    operation: Schema.Literal("callLiveServer"),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    if (isRunningServerTransportError(this.cause)) {
      return this.cause.message;
    }
    return "Failed to call the running server.";
  }
}

export class ProjectOfflineOwnershipError extends Schema.TaggedError<ProjectOfflineOwnershipError>()(
  "ProjectOfflineOwnershipError",
  { message: Schema.String },
) {}

export class ProjectTitleEmptyError extends Schema.TaggedError<ProjectTitleEmptyError>()(
  "ProjectTitleEmptyError",
  {
    operation: Schema.Literal("validateProjectTitle"),
    title: Schema.String,
  },
) {
  override get message(): string {
    return "Project title cannot be empty.";
  }
}

export class ProjectIdentifierEmptyError extends Schema.TaggedError<ProjectIdentifierEmptyError>()(
  "ProjectIdentifierEmptyError",
  {
    operation: Schema.Literal("resolveProjectTarget"),
    identifier: Schema.String,
  },
) {
  override get message(): string {
    return "Project identifier cannot be empty.";
  }
}

export class ProjectNotFoundError extends Schema.TaggedError<ProjectNotFoundError>()(
  "ProjectNotFoundError",
  {
    operation: Schema.Literal("resolveProjectTarget"),
    identifier: Schema.String,
    normalizedWorkspaceRoot: Schema.optional(Schema.String),
    activeProjectCount: Schema.Number,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `No active project found for '${this.identifier}'.`;
  }
}

export class ProjectAmbiguousError extends Schema.TaggedError<ProjectAmbiguousError>()(
  "ProjectAmbiguousError",
  {
    operation: Schema.Literal("resolveProjectTarget"),
    identifier: Schema.String,
    workspaceRoots: Schema.Array(Schema.String),
  },
) {
  override get message(): string {
    return `'${this.identifier}' matches several projects (${this.workspaceRoots.join(", ")}). Use a project id or one of those paths.`;
  }
}

export class ProjectAlreadyExistsError extends Schema.TaggedError<ProjectAlreadyExistsError>()(
  "ProjectAlreadyExistsError",
  {
    operation: Schema.Literal("addProject"),
    projectId: ProjectId,
    workspaceRoot: Schema.String,
  },
) {
  override get message(): string {
    return `An active project already exists for '${this.workspaceRoot}'.`;
  }
}

export class ProjectTooManyTrackedFoldersError extends Schema.TaggedError<ProjectTooManyTrackedFoldersError>()(
  "ProjectTooManyTrackedFoldersError",
  {
    operation: Schema.Literal("addProject"),
    count: Schema.Number,
    max: Schema.Number,
  },
) {
  override get message(): string {
    return `--track names ${this.count} folders, but a project tracks at most ${this.max}.`;
  }
}

export class ProjectTrackedFolderEmptyError extends Schema.TaggedError<ProjectTrackedFolderEmptyError>()(
  "ProjectTrackedFolderEmptyError",
  { operation: Schema.Literal("addProject") },
) {
  override get message(): string {
    return "--track folder path cannot be empty.";
  }
}

export class ProjectNotEmptyError extends Schema.TaggedError<ProjectNotEmptyError>()(
  "ProjectNotEmptyError",
  {
    operation: Schema.Literal("removeProject"),
    projectId: ProjectId,
    title: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Project ${this.projectId} (${this.title}) is not empty. Pass --force to remove it and its threads.`;
  }
}

export class ProjectPathEmptyError extends Schema.TaggedError<ProjectPathEmptyError>()(
  "ProjectPathEmptyError",
  { operation: Schema.Literal("addProject") },
) {
  override get message(): string {
    return "Project path cannot be empty.";
  }
}

export class ProjectPathTrailingWhitespaceError extends Schema.TaggedError<ProjectPathTrailingWhitespaceError>()(
  "ProjectPathTrailingWhitespaceError",
  { operation: Schema.Literal("addProject") },
) {
  override get message(): string {
    return "Project paths cannot end in whitespace. Rename the folder before adding it.";
  }
}

export class ProjectActionReconcileFileError extends Schema.TaggedError<ProjectActionReconcileFileError>()(
  "ProjectActionReconcileFileError",
  {
    operation: Schema.Literals([
      "read_source",
      "decode_source",
      "read_state",
      "decode_state",
      "write_state",
    ]),
    filePath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to ${this.operation.replaceAll("_", " ")} at ${this.filePath}.`;
  }
}

export const ProjectCommandError = Schema.Union([
  ProjectCommandIdGenerationError,
  ProjectLiveServerDeclaredResponseError,
  ProjectLiveServerUndeclaredStatusError,
  ProjectLiveServerRequestError,
  ProjectTitleEmptyError,
  ProjectIdentifierEmptyError,
  ProjectNotFoundError,
  ProjectAmbiguousError,
  ProjectAlreadyExistsError,
  ProjectTooManyTrackedFoldersError,
  ProjectTrackedFolderEmptyError,
  ProjectNotEmptyError,
  ProjectPathEmptyError,
  ProjectPathTrailingWhitespaceError,
  ProjectActionReconcileFileError,
  ProjectActionReconciliationError,
]);
export type ProjectCommandError = typeof ProjectCommandError.Type;

/** Names a server's error answer; unanswered requests pass through for `changeState`. */
function projectCommandErrorFromServerAnswer<E>(cause: E) {
  if (isEnvironmentHttpCommonError(cause)) {
    return new ProjectLiveServerDeclaredResponseError({
      operation: "callLiveServer",
      code: cause.code,
      traceId: cause.traceId,
      cause,
    });
  }
  if (HttpClientError.isHttpClientError(cause) && cause.response !== undefined) {
    return new ProjectLiveServerUndeclaredStatusError({
      operation: "callLiveServer",
      status: cause.response.status,
      cause,
    });
  }
  return cause;
}

const projectCommandUuid = SecureRandom.SecureRandom.pipe(
  Effect.flatMap((random) => random.uuidV4()),
  Effect.mapError(
    (cause) =>
      new ProjectCommandIdGenerationError({
        operation: "generateProjectCommandId",
        cause,
      }),
  ),
);

const makeProjectCliRuntimeLayer = (layerProjectService: typeof RuntimeLayer.layerProjectService) =>
  layerProjectService.pipe(
    Layer.provide(
      UpdateDrainAdmission.layerOffline.pipe(
        Layer.provide(UpdateDrain.layer.pipe(Layer.provide(UpdateDrainRepository.layer))),
      ),
    ),
    Layer.provideMerge(ProjectEnrichmentService.layer),
    Layer.provideMerge(RepositoryIdentityResolver.layer),
    Layer.provideMerge(
      ProjectFaviconResolver.layer.pipe(
        Layer.provide(WorkspacePaths.layer),
        Layer.provide(T3ProjectFileLoader.layer),
      ),
    ),
    Layer.provideMerge(WorkspacePaths.layer),
    Layer.provideMerge(WorktreeSuspensionRegistry.layer),
    Layer.provideMerge(
      ServerSettings.layer.pipe(
        Layer.provide(Layer.merge(ServerSecretStore.layer, ManagedPolicy.layer)),
      ),
    ),
    // Built after acquireServerOwnership; layerCliConfig would contend with this process's own lock.
    Layer.provideMerge(SqlitePersistence.layerConfig),
  );

const normalizeWorkspaceRootForProjectCommand = Effect.fn(
  "normalizeWorkspaceRootForProjectCommand",
)(function* (workspaceRoot: string) {
  const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
  let input = workspaceRoot;
  if (input !== input.trimStart()) {
    const path = yield* Path.Path;
    const home = yield* HostProcess.HomeDirectory;
    if (path.parse(expandHomePath(input.trim(), home)).root !== "") {
      input = input.trimStart();
    }
  }
  // Windows drops trailing ASCII spaces, but a non-breaking space can name a different folder.
  if (yield* HostProcess.isWindows) {
    input = input.replace(/[ \t\n\v\f\r]+$/, "");
  }
  return yield* workspacePaths.normalizeWorkspaceRoot(input);
});

// An exact match wins; otherwise Windows paths match in any letter case, as the server does.
const findByWorkspaceRoot = <P extends { readonly workspaceRoot: string }>(
  projects: ReadonlyArray<P>,
  workspaceRoot: string,
) =>
  projects.find((project) => project.workspaceRoot === workspaceRoot) ??
  projects.find(
    (project) =>
      normalizeFileMetadataPath(project.workspaceRoot) === normalizeFileMetadataPath(workspaceRoot),
  );

const resolveProjectTitle = Effect.fn("resolveProjectTitle")(function* (
  workspaceRoot: string,
  explicitTitle?: string,
) {
  if (explicitTitle !== undefined) {
    const trimmed = explicitTitle.trim();
    if (trimmed.length > 0) {
      return trimmed;
    }
    return yield* new ProjectTitleEmptyError({
      operation: "validateProjectTitle",
      title: explicitTitle,
    });
  }

  const path = yield* Path.Path;
  const basename = path.basename(workspaceRoot).trim();
  return basename.length > 0 ? basename : "project";
});

const findActiveProjectTarget = Effect.fn("findActiveProjectTarget")(function* (input: {
  readonly snapshot: ProjectSnapshot;
  readonly identifier: string;
}) {
  const trimmedIdentifier = input.identifier.trim();
  if (trimmedIdentifier.length === 0) {
    return yield* new ProjectIdentifierEmptyError({
      operation: "resolveProjectTarget",
      identifier: input.identifier,
    });
  }

  const activeProjects = input.snapshot.projects.filter((project) => project.deletedAt === null);
  const exactIdMatch = activeProjects.find((project) => project.id === trimmedIdentifier);
  if (exactIdMatch) {
    return {
      id: exactIdMatch.id,
      title: exactIdMatch.title,
      workspaceRoot: exactIdMatch.workspaceRoot,
    } satisfies ProjectMutationTarget;
  }

  const normalizedWorkspaceRootResult = yield* Effect.result(
    normalizeWorkspaceRootForProjectCommand(input.identifier),
  );
  // A stored workspace path still identifies its project after the directory is gone, so a
  // relative or trailing-slash path resolves the same way it would while the directory exists.
  const normalizedWorkspaceRoot =
    normalizedWorkspaceRootResult._tag === "Success"
      ? normalizedWorkspaceRootResult.success
      : normalizedWorkspaceRootResult.failure.normalizedWorkspaceRoot;

  // Stored roots are trimmed and the Windows comparison trims too, so a root ending in
  // whitespace (also from resolving `.`) would match its sibling; only the real path can tell.
  const exactWorkspaceMatch =
    normalizedWorkspaceRoot === normalizedWorkspaceRoot.trimEnd()
      ? findByWorkspaceRoot(activeProjects, normalizedWorkspaceRoot)
      : undefined;

  // Stored roots keep the path the project was added with, which may pass through a
  // symlink (macOS /tmp), while a shell inside it reports the real folder for `.`.
  const fileSystem = yield* FileSystem.FileSystem;
  const realPath = (value: string) =>
    fileSystem.realPath(value).pipe(Effect.orElseSucceed(() => value));
  let resolved = exactWorkspaceMatch;
  if (resolved === undefined) {
    const entry = yield* fileSystem.lstat(normalizedWorkspaceRoot).pipe(Effect.option);
    // A separately named symlink must be registered under its own path.
    if (Option.isSome(entry) && entry.value.type !== "SymbolicLink") {
      const target = yield* realPath(normalizedWorkspaceRoot);
      const matches = yield* Effect.filter(activeProjects, (project) =>
        realPath(project.workspaceRoot).pipe(Effect.map((root) => root === target)),
      );
      if (matches.length > 1) {
        return yield* new ProjectAmbiguousError({
          operation: "resolveProjectTarget",
          identifier: trimmedIdentifier,
          workspaceRoots: matches.map((project) => project.workspaceRoot),
        });
      }
      resolved = matches[0];
    }
  }
  if (!resolved) {
    return yield* new ProjectNotFoundError({
      operation: "resolveProjectTarget",
      identifier: input.identifier,
      activeProjectCount: activeProjects.length,
      normalizedWorkspaceRoot,
      ...(normalizedWorkspaceRootResult._tag === "Failure"
        ? { cause: normalizedWorkspaceRootResult.failure }
        : {}),
    });
  }

  return {
    id: resolved.id,
    title: resolved.title,
    workspaceRoot: resolved.workspaceRoot,
  } satisfies ProjectMutationTarget;
});

const PROJECT_CLI_LIVE_SERVER_REQUEST_TIMEOUT = Duration.seconds(10);
const needsOfflineOwnership = Symbol("needsOfflineOwnership");

const runProjectMutation = Effect.fn("runProjectMutation")(function* (
  flags: CliAuthLocationFlags,
  run: (input: {
    readonly snapshot: ProjectSnapshot;
    readonly mode: "live" | "offline";
    readonly dispatch: (
      command: ProjectCliDispatchCommand,
    ) => Effect.Effect<void, Error, FileSystem.FileSystem | HttpClient.HttpClient | Path.Path>;
  }) => Effect.Effect<
    string,
    Error,
    | SecureRandom.SecureRandom
    | FileSystem.FileSystem
    | HttpClient.HttpClient
    | Path.Path
    | WorkspacePaths.WorkspacePaths
  >,
) {
  const logLevel = yield* GlobalFlag.LogLevel;
  const config = yield* resolveCliAuthConfig(flags, logLevel);
  const minimumLogLevel = config.logLevel;

  // The CLI auth layer opens the database. Initialize it only for a live target.
  const running = yield* readLiveServerRuntimeState(config.serverRuntimeStatePath);
  if (Option.isSome(running)) {
    const liveOutput = yield* RunningServer.changeState({
      scopes: AuthStandardClientScopes,
      viaServer: Effect.fn("project.viaServer")(function* (client) {
        const snapshot = yield* client.projects
          .snapshot({ headers: {} })
          .pipe(Effect.timeout(PROJECT_CLI_LIVE_SERVER_REQUEST_TIMEOUT));
        return yield* run({
          snapshot,
          dispatch: (command) =>
            client.projects.mutate({ headers: {}, payload: command }).pipe(
              Effect.timeout(PROJECT_CLI_LIVE_SERVER_REQUEST_TIMEOUT),
              Effect.mapError((cause) => {
                // Reconciliation can already have created the project and written its journal.
                if (
                  command.type === "project.scripts.reconcile" &&
                  HttpClientError.isHttpClientError(cause) &&
                  cause.response === undefined
                ) {
                  return new ProjectLiveServerRequestError({ operation: "callLiveServer", cause });
                }
                return cause;
              }),
              Effect.asVoid,
            ),
          mode: "live",
        });
      }, Effect.mapError(projectCommandErrorFromServerAnswer)),
      // Hand off without clearing the runtime record or opening the local project layer.
      locally: Effect.fail(needsOfflineOwnership),
    }).pipe(
      Effect.asSome,
      Effect.catchIf(
        (cause) => cause === needsOfflineOwnership,
        () => Effect.succeed(Option.none<string>()),
      ),
      Effect.mapError((cause) =>
        isRunningServerTransportError(cause)
          ? new ProjectLiveServerRequestError({ operation: "callLiveServer", cause })
          : cause,
      ),
      Effect.provide(
        Layer.mergeAll(EnvironmentAuth.layerRuntime, WorkspacePaths.layer).pipe(
          Layer.provideMerge(ServerConfig.layer(config)),
          Layer.provide(Layer.succeed(References.MinimumLogLevel, minimumLogLevel)),
        ),
      ),
    );
    if (Option.isSome(liveOutput)) return yield* Console.log(liveOutput.value);
  }

  // Before ownership and clearing, so a failed import leaves server state alone.
  const { layerProjectService } = yield* Effect.promise(
    () => import("../orchestration-v2/runtimeLayer.ts"),
  );
  return yield* Effect.acquireUseRelease(
    ServerOwnerLease.acquireServerOwnerLease(config.stateDir),
    (lease) =>
      Effect.gen(function* () {
        // Hold both server ownership mechanisms before opening the offline database.
        yield* ServerOwnership.acquireServerOwnership(config.serverRuntimeStatePath);
        const current = yield* readPersistedServerRuntimeState(config.serverRuntimeStatePath);
        if (Option.isSome(current)) {
          if (isProcessAlive(current.value.pid)) {
            return yield* new ProjectOfflineOwnershipError({
              message: "The recorded server is still running; reconnect before changing projects.",
            });
          }
          yield* clearPersistedServerRuntimeState(config.serverRuntimeStatePath);
        }
        const layerOfflineRuntime = makeProjectCliRuntimeLayer(layerProjectService).pipe(
          Layer.provide(ServerConfig.layer(config)),
          Layer.provide(Layer.succeed(References.MinimumLogLevel, minimumLogLevel)),
        );
        // The lease outlives construction, commands, and release of this layer's SQL scope.
        yield* Effect.gen(function* () {
          const projects = yield* ProjectService.ProjectService;
          const output = yield* run({
            snapshot: yield* projects.snapshot,
            dispatch: (command) =>
              command.type === "project.delete" && lease.endpoint === "unmanaged"
                ? Effect.fail(
                    new ProjectOfflineOwnershipError({
                      message:
                        "Offline project deletion requires exclusive server ownership, which is unavailable on this platform. Connect to the running server to delete the project.",
                    }),
                  )
                : projectMutationOperation(projects, command).pipe(Effect.asVoid),
            mode: "offline",
          });
          yield* Console.log(output);
        }).pipe(Effect.provide(layerOfflineRuntime));
      }).pipe(Effect.scoped, Effect.provide(ProcessRunner.layer)),
    (lease) => lease.release,
  ).pipe(Effect.provide(WorkspacePaths.layer));
});

const projectAddCommand = Command.make("add", {
  ...projectLocationFlags,
  workspaceRoot: Argument.String("path").pipe(
    Argument.withDescription("Workspace root to add as a project."),
  ),
  title: Flag.String("title").pipe(Flag.withDescription("Optional project title."), Flag.optional),
  track: Flag.String("track").pipe(
    Flag.withDescription(
      "A folder outside the path that the project also works in. Repositories inside the path are found on their own. Repeat for more.",
    ),
    Flag.atLeast(0),
  ),
}).pipe(
  Command.withDescription("Add a project."),
  Command.withHandler((flags) => {
    // path.resolve("") is the current folder, which the user did not name.
    if (flags.workspaceRoot.trim().length === 0) {
      return Effect.fail(new ProjectPathEmptyError({ operation: "addProject" }));
    }
    if (flags.track.some((folder) => folder.trim().length === 0)) {
      return Effect.fail(new ProjectTrackedFolderEmptyError({ operation: "addProject" }));
    }
    return runProjectMutation(
      flags,
      Effect.fn("projectAddMutation")(function* ({
        snapshot,
        dispatch,
      }: {
        readonly snapshot: ProjectSnapshot;
        readonly dispatch: (
          command: ProjectCliDispatchCommand,
        ) => Effect.Effect<void, Error, FileSystem.FileSystem | HttpClient.HttpClient | Path.Path>;
      }) {
        const workspaceRoot = yield* normalizeWorkspaceRootForProjectCommand(flags.workspaceRoot);
        // Stored project roots are trimmed, so saving this path could register its sibling.
        if (workspaceRoot !== workspaceRoot.trimEnd()) {
          return yield* new ProjectPathTrailingWhitespaceError({ operation: "addProject" });
        }
        const existingProject = findByWorkspaceRoot(
          snapshot.projects.filter((project) => project.deletedAt === null),
          workspaceRoot,
        );
        const path = yield* Path.Path;
        const home = yield* HostProcess.HomeDirectory;
        const named = flags.track
          .map((folder) => {
            const resolved = path.resolve(expandHomePath(folder, home));
            const name = (path.basename(resolved) || resolved).trim() || "folder";
            return {
              path: resolved,
              name: graphemePrefix(name, 128).trim(),
            };
          })
          .filter(
            (folder, index, all) => all.findIndex((other) => other.path === folder.path) === index,
          );
        // Re-adding an archived project's folder restores it, matching the clients.
        if (existingProject?.archivedAt != null) {
          const title = Option.isSome(flags.title)
            ? yield* resolveProjectTitle(workspaceRoot, flags.title.value)
            : undefined;
          // An update replaces the whole list of added folders.
          const kept = (existingProject.trackedFolders ?? [])
            .filter((folder) => folder.discovered !== true)
            .map((folder) => ({ path: folder.path, name: folder.name }));
          const added = named.filter(
            (folder) => !kept.some((existing) => existing.path === folder.path),
          );
          if (kept.length + added.length > PROJECT_TRACKED_FOLDERS_MAX) {
            return yield* new ProjectTooManyTrackedFoldersError({
              operation: "addProject",
              count: kept.length + added.length,
              max: PROJECT_TRACKED_FOLDERS_MAX,
            });
          }
          yield* dispatch({
            type: "project.update",
            commandId: CommandId.make(yield* projectCommandUuid),
            projectId: existingProject.id,
            archived: false,
            ...(title === undefined ? {} : { title }),
            ...(added.length === 0 ? {} : { trackedFolders: [...kept, ...added] }),
          });
          const unarchived = `Unarchived project ${existingProject.id} (${title ?? existingProject.title}) at ${workspaceRoot}.`;
          return added.length === 0
            ? unarchived
            : `${unarchived} It now also covers ${added.length} more ${added.length === 1 ? "folder" : "folders"}.`;
        }
        if (existingProject) {
          return yield* new ProjectAlreadyExistsError({
            operation: "addProject",
            projectId: existingProject.id,
            workspaceRoot,
          });
        }

        const title = yield* resolveProjectTitle(workspaceRoot, Option.getOrUndefined(flags.title));
        // Found here, not by a running server: this command runs on the server's machine.
        const found = yield* discoverFolders(workspaceRoot);
        if (named.length > PROJECT_TRACKED_FOLDERS_MAX) {
          return yield* new ProjectTooManyTrackedFoldersError({
            operation: "addProject",
            count: named.length,
            max: PROJECT_TRACKED_FOLDERS_MAX,
          });
        }
        const trackedFolders = mergeProjectFolders(found, named);
        const projectId = ProjectId.make(yield* projectCommandUuid);
        yield* dispatch({
          type: "project.create",
          commandId: CommandId.make(yield* projectCommandUuid),
          projectId,
          title,
          workspaceRoot,
          ...(trackedFolders.length === 0 ? {} : { trackedFolders }),
        });
        const added = `Added project ${projectId} (${title}) at ${workspaceRoot}.`;
        if (trackedFolders.length > 0) {
          return `${added} It also covers ${trackedFolders.length} other ${trackedFolders.length === 1 ? "folder" : "folders"}.`;
        }
        return added;
      }),
    );
  }),
);

const projectRemoveCommand = Command.make("remove", {
  ...projectLocationFlags,
  project: Argument.String("project").pipe(
    Argument.withDescription("Project id or workspace root to remove."),
  ),
  force: Flag.Boolean("force").pipe(
    Flag.withDescription("Delete the project and all of its threads."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription("Remove a project."),
  Command.withHandler((flags) =>
    runProjectMutation(
      flags,
      Effect.fn("projectRemoveMutation")(function* ({
        snapshot,
        dispatch,
      }: {
        readonly snapshot: ProjectSnapshot;
        readonly dispatch: (
          command: ProjectCliDispatchCommand,
        ) => Effect.Effect<void, Error, FileSystem.FileSystem | HttpClient.HttpClient | Path.Path>;
      }) {
        const project = yield* findActiveProjectTarget({
          snapshot,
          identifier: flags.project,
        });
        yield* dispatch({
          type: "project.delete",
          commandId: CommandId.make(yield* projectCommandUuid),
          projectId: project.id,
          force: flags.force,
        }).pipe(
          Effect.catchIf(
            (cause) =>
              isProjectServiceNotEmptyError(cause) ||
              (isEnvironmentRequestInvalidError(cause) && cause.reason === "project_not_empty"),
            (cause) =>
              Effect.fail(
                new ProjectNotEmptyError({
                  operation: "removeProject",
                  projectId: project.id,
                  title: project.title,
                  cause,
                }),
              ),
          ),
        );
        return `Removed project ${project.id} (${project.title}).`;
      }),
    ),
  ),
);

const projectRenameCommand = Command.make("rename", {
  ...projectLocationFlags,
  project: Argument.String("project").pipe(
    Argument.withDescription("Project id or workspace root to rename."),
  ),
  title: Argument.String("title").pipe(Argument.withDescription("New project title.")),
}).pipe(
  Command.withDescription("Rename a project."),
  Command.withHandler((flags) =>
    runProjectMutation(
      flags,
      Effect.fn("projectRenameMutation")(function* ({
        snapshot,
        dispatch,
      }: {
        readonly snapshot: ProjectSnapshot;
        readonly dispatch: (
          command: ProjectCliDispatchCommand,
        ) => Effect.Effect<void, Error, FileSystem.FileSystem | HttpClient.HttpClient | Path.Path>;
      }) {
        const project = yield* findActiveProjectTarget({
          snapshot,
          identifier: flags.project,
        });
        const nextTitle = yield* resolveProjectTitle(project.workspaceRoot, flags.title);
        if (nextTitle === project.title) {
          return `Project ${project.id} is already named ${nextTitle}.`;
        }

        yield* dispatch({
          type: "project.update",
          commandId: CommandId.make(yield* projectCommandUuid),
          projectId: project.id,
          title: nextTitle,
        });
        return `Renamed project ${project.id} to ${nextTitle}.`;
      }),
    ),
  ),
);

const decodeT3ProjectFile = Schema.decodeUnknownEffect(T3ProjectFileFromJson);
const decodeManagedProjectActionState = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ManagedProjectActionState),
);
const encodeManagedProjectActionState = Schema.encodeSync(
  Schema.fromJsonString(ManagedProjectActionState),
);
const encodeProjectScripts = Schema.encodeSync(Schema.fromJsonString(Schema.Array(ProjectScript)));
const encodeUnknownJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const readManagedProjectActionState = Effect.fn("readManagedProjectActionState")(function* (
  stateFile: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const raw = yield* fs.readFileString(stateFile).pipe(
    Effect.matchEffect({
      onFailure: (cause) =>
        cause.reason._tag === "NotFound"
          ? Effect.succeed(Option.none<string>())
          : Effect.fail(
              new ProjectActionReconcileFileError({
                operation: "read_state",
                filePath: stateFile,
                cause,
              }),
            ),
      onSuccess: (contents) => Effect.succeedSome(contents),
    }),
  );
  if (Option.isNone(raw)) return Option.none<ManagedProjectActionState>();
  return Option.some(
    yield* decodeManagedProjectActionState(raw.value).pipe(
      Effect.mapError(
        (cause) =>
          new ProjectActionReconcileFileError({
            operation: "decode_state",
            filePath: stateFile,
            cause,
          }),
      ),
    ),
  );
});

const projectReconcileActionsCommand = Command.make("reconcile-actions", {
  ...projectLocationFlags,
  project: Argument.String("project").pipe(
    Argument.withDescription("Project id or workspace root to reconcile."),
  ),
  sourceFile: Flag.String("source-file").pipe(
    Flag.withDescription("Absolute path to the checked-in t3.json source."),
  ),
  stateFile: Flag.String("state-file").pipe(
    Flag.withDescription("Absolute environment-local ownership state path."),
  ),
  createIfMissing: Flag.Boolean("create-if-missing").pipe(
    Flag.withDescription("Create the project before reconciling when it is not yet registered."),
    Flag.withDefault(false),
  ),
  trustedSourceIds: Flag.String("trusted-source-ids").pipe(
    Flag.withDescription("Comma-separated checked-in Action ids granted agent resume."),
    Flag.optional,
  ),
}).pipe(
  Command.withDescription("Reconcile managed checked-in Project Actions."),
  Command.withHandler((flags) =>
    runProjectMutation(
      flags,
      Effect.fn("projectReconcileActionsMutation")(function* ({ snapshot, dispatch, mode }) {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        if (!path.isAbsolute(flags.sourceFile) || !path.isAbsolute(flags.stateFile)) {
          return yield* new ProjectActionReconcileFileError({
            operation: "read_source",
            filePath: !path.isAbsolute(flags.sourceFile) ? flags.sourceFile : flags.stateFile,
            cause: new Error("Managed Project Action paths must be absolute."),
          });
        }

        const sourceRaw = yield* fs.readFileString(flags.sourceFile).pipe(
          Effect.mapError(
            (cause) =>
              new ProjectActionReconcileFileError({
                operation: "read_source",
                filePath: flags.sourceFile,
                cause,
              }),
          ),
        );
        const source = yield* decodeT3ProjectFile(sourceRaw).pipe(
          Effect.mapError(
            (cause) =>
              new ProjectActionReconcileFileError({
                operation: "decode_source",
                filePath: flags.sourceFile,
                cause,
              }),
          ),
        );
        const persistedState = yield* readManagedProjectActionState(flags.stateFile);
        const trustedSourceIds = new Set(
          (Option.getOrUndefined(flags.trustedSourceIds) ?? "")
            .split(",")
            .map((value) => value.trim())
            .filter(Boolean),
        );

        const target = yield* Effect.result(
          findActiveProjectTarget({ snapshot, identifier: flags.project }),
        );
        let projectId: ProjectId;
        let projectTitle: string;
        let projectWorkspaceRoot: string;
        let currentScripts: ReadonlyArray<ProjectScript>;
        let projectCreated = false;
        if (target._tag === "Success") {
          const project = snapshot.projects.find((entry) => entry.id === target.success.id);
          if (project === undefined) {
            return yield* new ProjectNotFoundError({
              operation: "resolveProjectTarget",
              identifier: flags.project,
              activeProjectCount: snapshot.projects.length,
            });
          }
          projectId = project.id;
          projectTitle = project.title;
          projectWorkspaceRoot = project.workspaceRoot;
          currentScripts = project.scripts;
        } else if (target.failure._tag === "ProjectNotFoundError" && flags.createIfMissing) {
          projectWorkspaceRoot = yield* normalizeWorkspaceRootForProjectCommand(flags.project);
          projectTitle = yield* resolveProjectTitle(projectWorkspaceRoot);
          projectId = ProjectId.make(yield* projectCommandUuid);
          currentScripts = [];
          projectCreated = true;
        } else {
          return yield* target.failure;
        }

        const previousState = Option.map(persistedState, (state) =>
          resolveManagedProjectActionPendingState({ state, currentScripts }),
        );

        const reconciled = yield* reconcileProjectActions({
          projectWorkspaceRoot,
          currentScripts,
          declarations: source.scripts ?? [],
          ...(Option.isSome(previousState) ? { previousState: previousState.value } : {}),
          trustedSourceIds,
        });
        const scriptsChanged =
          encodeProjectScripts(currentScripts) !== encodeProjectScripts(reconciled.scripts);

        if (projectCreated) {
          yield* dispatch({
            type: "project.create",
            commandId: CommandId.make(yield* projectCommandUuid),
            projectId,
            title: projectTitle,
            workspaceRoot: projectWorkspaceRoot,
          });
        }

        if (scriptsChanged) {
          const pendingState = prepareManagedProjectActionPendingState({
            projectWorkspaceRoot,
            ...(Option.isSome(previousState) ? { previousState: previousState.value } : {}),
            nextScripts: reconciled.scripts,
            nextState: reconciled.state,
          });
          yield* writeFileStringAtomically({
            filePath: flags.stateFile,
            contents: `${encodeManagedProjectActionState(pendingState)}\n`,
          }).pipe(
            Effect.mapError(
              (cause) =>
                new ProjectActionReconcileFileError({
                  operation: "write_state",
                  filePath: flags.stateFile,
                  cause,
                }),
            ),
          );
          yield* dispatch({
            type: "project.scripts.reconcile",
            commandId: CommandId.make(yield* projectCommandUuid),
            projectId,
            expectedScripts: Array.from(currentScripts),
            scripts: Array.from(reconciled.scripts),
          });
          const appliedState = markManagedProjectActionPendingStateApplied(pendingState);
          yield* writeFileStringAtomically({
            filePath: flags.stateFile,
            contents: `${encodeManagedProjectActionState(appliedState)}\n`,
          }).pipe(
            Effect.mapError(
              (cause) =>
                new ProjectActionReconcileFileError({
                  operation: "write_state",
                  filePath: flags.stateFile,
                  cause,
                }),
            ),
          );
        }

        const encodedState = `${encodeManagedProjectActionState(reconciled.state)}\n`;
        const previousEncoded = Option.isSome(persistedState)
          ? `${encodeManagedProjectActionState(persistedState.value)}\n`
          : null;
        if (encodedState !== previousEncoded) {
          yield* writeFileStringAtomically({
            filePath: flags.stateFile,
            contents: encodedState,
          }).pipe(
            Effect.mapError(
              (cause) =>
                new ProjectActionReconcileFileError({
                  operation: "write_state",
                  filePath: flags.stateFile,
                  cause,
                }),
            ),
          );
        }

        return encodeUnknownJson({
          mode,
          projectId,
          projectCreated,
          scriptsChanged,
          ...reconciled.report,
        });
      }),
    ).pipe(
      // Include layer initialization so migration logs cannot corrupt the JSON result.
      Effect.provideService(Logger.LogToStderr, true),
    ),
  ),
);

export const projectCommand = Command.make("project").pipe(
  Command.withDescription("Manage projects."),
  Command.withSubcommands([
    projectAddCommand,
    projectRemoveCommand,
    projectRenameCommand,
    projectReconcileActionsCommand,
    projectIconCommand,
  ]),
);
