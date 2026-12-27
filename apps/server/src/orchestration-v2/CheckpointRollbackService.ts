import {
  CheckpointId,
  CheckpointScopeId,
  ProviderThreadId,
  ThreadId,
  type CommandId,
} from "@t3tools/contracts/baseSchemas";
import {
  isIntermediateCheckpointBaseline,
  latestProviderTurnForAttempt,
  repositoryRewindCheckpoint,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import { VcsProcessExitError } from "@t3tools/contracts/vcs";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import type * as ServerConfig from "../config.ts";
import type * as ServerSettings from "../serverSettings.ts";
import { makeIsManagedWorktreePath } from "../worktreesDirectory.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import {
  withCheckpointRestoreReservation,
  withWorkspaceLease,
} from "../workspace/workspaceLease.ts";
import * as WorkspaceAcquisition from "../workspace/WorkspaceAcquisition.ts";
import {
  isCheckpointRestoreIsolated,
  SHARED_WORKSPACE_RESTORE_MESSAGE,
} from "./CheckpointRestoreSafety.ts";
import { CheckpointRestoreError, CheckpointServiceV2 } from "./CheckpointService.ts";
import { EventSinkV2 } from "./EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { type ProjectionCheckpointRollbackContext, ProjectionStoreV2 } from "./ProjectionStore.ts";
import { GIT_INDEX_LOCKED_DETAIL } from "../vcs/VcsProcess.ts";
import * as ProjectStore from "./ProjectStore.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { ProviderSessionManagerV2 } from "./ProviderSessionManager.ts";
import { RuntimePolicyAboveCeilingError, RuntimePolicyV2 } from "./RuntimePolicy.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";

export const ROLLBACK_FAILED_MESSAGE =
  "The provider could not roll back this conversation. Try again; if it keeps failing, check the provider and server logs.";

function rollbackModelSelection(context: ProjectionCheckpointRollbackContext) {
  const providerInstanceId = context.providerThread?.providerInstanceId;
  if (providerInstanceId === context.thread.modelSelection.instanceId) {
    return context.thread.modelSelection;
  }
  const session = context.providerSession;
  return (
    context.retainedModelSelection ??
    (providerInstanceId !== undefined && session?.model != null
      ? { instanceId: providerInstanceId, model: session.model }
      : undefined)
  );
}

export class CheckpointRollbackExecutionError extends Schema.TaggedError<CheckpointRollbackExecutionError>()(
  "CheckpointRollbackExecutionError",
  {
    reason: Schema.Literals([
      "rollback-target-invalid",
      "active-provider-changed",
      "provider-turn-unavailable",
      "unexpected-failure",
      "shared-workspace",
    ]),
    threadId: ThreadId,
    providerThreadId: ProviderThreadId,
    checkpointId: CheckpointId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "rollback-target-invalid":
        return `Rollback target ${this.checkpointId} for provider thread ${this.providerThreadId} on thread ${this.threadId} is incomplete or invalid.`;
      case "active-provider-changed":
        return `Active provider changed before rollback target ${this.checkpointId} could execute on thread ${this.threadId}.`;
      case "provider-turn-unavailable":
        return `Provider turn for rollback target ${this.checkpointId} is unavailable on provider thread ${this.providerThreadId}.`;
      case "shared-workspace":
        return SHARED_WORKSPACE_RESTORE_MESSAGE;
      case "unexpected-failure":
        return ROLLBACK_FAILED_MESSAGE;
    }
  }
}

const isCheckpointRollbackExecutionError = Schema.is(CheckpointRollbackExecutionError);
const isVcsProcessExitError = Schema.is(VcsProcessExitError);
const isCheckpointRestoreError = Schema.is(CheckpointRestoreError);
const isRuntimePolicyAboveCeilingError = Schema.is(RuntimePolicyAboveCeilingError);

/**
 * The message clients see when a rollback fails. Only a held Git index lock
 * gets its own explanation; other reasons carry internal ids or raw Git
 * output, so they fall back to the generic message.
 */
export function rollbackFailureClientMessage(error: CheckpointRollbackExecutionError): string {
  if (isRuntimePolicyAboveCeilingError(error.cause)) return error.cause.message;
  const restoreCause = isCheckpointRestoreError(error.cause) ? error.cause.cause : undefined;
  return isVcsProcessExitError(restoreCause) && restoreCause.detail === GIT_INDEX_LOCKED_DETAIL
    ? GIT_INDEX_LOCKED_DETAIL
    : ROLLBACK_FAILED_MESSAGE;
}

export interface CheckpointRollbackServiceV2Shape {
  readonly execute: (input: {
    readonly threadId: ThreadId;
    readonly providerThreadId: ProviderThreadId;
    readonly checkpointId: CheckpointId;
    readonly scopeId: CheckpointScopeId;
    readonly restoreFiles?: boolean;
    /** The rewind command: names the request when repositories are reported as left unrestored. */
    readonly requestId?: CommandId;
  }) => Effect.Effect<void, CheckpointRollbackExecutionError>;
}

export class CheckpointRollbackServiceV2 extends Context.Service<
  CheckpointRollbackServiceV2,
  CheckpointRollbackServiceV2Shape
>()("t3/orchestration-v2/CheckpointRollbackService/CheckpointRollbackServiceV2") {}

export const layer: Layer.Layer<
  CheckpointRollbackServiceV2,
  never,
  | CheckpointServiceV2
  | GitWorkflowService.GitWorkflowService
  | EventSinkV2
  | IdAllocator.IdAllocatorV2
  | ProjectionStoreV2
  | ProviderSessionManagerV2
  | RuntimePolicyV2
  | FileSystem.FileSystem
  | Path.Path
  | ProjectStore.ProjectStoreV2
  | ServerConfig.ServerConfig
  | ServerSettings.ServerSettingsService
  | TaskFolders.TaskFolders
  | ThreadCommandExecutor.ThreadCommandExecutor
  | WorkspaceAcquisition.WorkspaceAcquisition
> = Layer.effect(
  CheckpointRollbackServiceV2,
  Effect.gen(function* () {
    const workspaceAcquisition = yield* WorkspaceAcquisition.WorkspaceAcquisition;
    const checkpoints = yield* CheckpointServiceV2;
    const gitWorkflow = yield* GitWorkflowService.GitWorkflowService;
    const eventSink = yield* EventSinkV2;
    const ids = yield* IdAllocator.IdAllocatorV2;
    const projections = yield* ProjectionStoreV2;
    const sessions = yield* ProviderSessionManagerV2;
    const runtimePolicy = yield* RuntimePolicyV2;
    const fileSystem = yield* FileSystem.FileSystem;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const path = yield* Path.Path;
    const taskFolders = yield* TaskFolders.TaskFolders;
    const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;
    const isManagedWorktreePath = yield* makeIsManagedWorktreePath;

    // Merges `from` into `to` by renaming; an entry `to` already has stays as it is there.
    const moveMissingEntries = Effect.fn("orchestrationV2.checkpointRollback.moveMissingEntries")(
      function* (from: string, to: string) {
        const pending = [{ from, to }];
        for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
          for (const { name, type } of yield* fileSystem.readDirectoryEntries(next.from)) {
            const source = path.join(next.from, name);
            const target = path.join(next.to, name);
            if (!(yield* fileSystem.exists(target))) {
              yield* fileSystem.rename(source, target);
            } else if (
              (type === "Directory" || type === "Unknown") &&
              (yield* fileSystem.lstat(source)).type === "Directory" &&
              (yield* fileSystem.lstat(target)).type === "Directory"
            ) {
              pending.push({ from: source, to: target });
            }
          }
        }
      },
    );

    type RollbackInput = Parameters<CheckpointRollbackServiceV2Shape["execute"]>[0];
    const readRollbackContext = (input: RollbackInput) =>
      projections.getCheckpointRollbackContext(input.threadId, input);

    const execute = Effect.fn("orchestrationV2.checkpointRollback.execute")(function* (
      input: RollbackInput,
      current: ProjectionCheckpointRollbackContext,
      acquisition?: {
        readonly originalPath: string;
        readonly workspace: WorkspaceAcquisition.AcquiredWorkspace;
      },
    ) {
      // A leftover folder set aside for a new checkout, kept until the session opens: the
      // provider can still change (reconcile) until then, and any failure puts the folder back.
      let setAside: { readonly worktreePath: string; readonly aside: string } | undefined;
      yield* Effect.addFinalizer(() => {
        if (setAside === undefined) return Effect.void;
        const { worktreePath, aside } = setAside;
        return fileSystem.remove(worktreePath, { recursive: true, force: true }).pipe(
          Effect.andThen(fileSystem.rename(path.join(aside, "folder"), worktreePath)),
          Effect.andThen(fileSystem.remove(aside, { recursive: true, force: true })),
          Effect.catchCause((cause) =>
            Effect.logWarning("Edit from here left a worktree folder set aside", {
              worktreePath,
              setAside: path.join(aside, "folder"),
              cause,
            }),
          ),
        );
      });
      if (current.thread.deletedAt !== null) return;
      if (current.hasActiveRun === true) {
        return yield* new CheckpointRollbackExecutionError({
          reason: "rollback-target-invalid",
          threadId: input.threadId,
          providerThreadId: input.providerThreadId,
          checkpointId: input.checkpointId,
        });
      }
      const relativeScope =
        current.scope === undefined || acquisition === undefined
          ? null
          : path.relative(acquisition.originalPath, current.scope.cwd);
      const context =
        acquisition?.workspace.restored && current.thread.worktreePath !== null
          ? {
              ...current,
              thread: {
                ...current.thread,
                worktreePath: acquisition.workspace.path,
                branch: acquisition.workspace.branch,
              },
              scope:
                current.scope !== undefined &&
                relativeScope !== null &&
                relativeScope !== ".." &&
                !relativeScope.startsWith(`..${path.sep}`) &&
                !path.isAbsolute(relativeScope)
                  ? {
                      ...current.scope,
                      cwd: path.resolve(acquisition.workspace.path, relativeScope),
                    }
                  : current.scope,
            }
          : current;
      const { providerThread, checkpoint, scope, targetAttempt, runsToRollback } = context;
      const restoreFiles = input.restoreFiles !== false;
      const { worktreePath, branch } = context.thread;
      const taskFolder = worktreePath === null ? null : yield* taskFolders.find(worktreePath);
      // A linked project folder is not a repository: it has no snapshot, by design.
      const linkedProjectFolder = taskFolder !== null && !taskFolder.projectIsWorktree;
      const invalidTarget = () =>
        new CheckpointRollbackExecutionError({
          reason: "rollback-target-invalid",
          threadId: input.threadId,
          providerThreadId: input.providerThreadId,
          checkpointId: input.checkpointId,
        });
      if (
        providerThread === undefined ||
        providerThread.providerSessionId === null ||
        checkpoint === undefined ||
        scope === undefined ||
        // A repository's checkpoints follow the thread's; they are not a place to rewind to.
        typeof scope.repositoryPath === "string" ||
        checkpoint.scopeId !== scope.id ||
        // Missing or failed snapshots support conversation rewind; missing ones also restoring a
        // task folder's repositories.
        (checkpoint.status !== "ready" &&
          !(checkpoint.status === "error" && !restoreFiles) &&
          !(checkpoint.status === "missing" && (!restoreFiles || linkedProjectFolder)))
      ) {
        return yield* invalidTarget();
      }
      if (providerThread.id !== context.thread.activeProviderThreadId) {
        return yield* new CheckpointRollbackExecutionError({
          reason: "active-provider-changed",
          threadId: input.threadId,
          providerThreadId: input.providerThreadId,
          checkpointId: input.checkpointId,
        });
      }
      const modelSelection = rollbackModelSelection(context);
      if (modelSelection === undefined) return yield* invalidTarget();

      const intermediateBaseline = isIntermediateCheckpointBaseline(checkpoint);
      const rewindHandoff = context.rewindHandoff;
      if (intermediateBaseline && (restoreFiles || rewindHandoff?.delivery?.status !== "inline")) {
        return yield* invalidTarget();
      }
      const targetOrdinal = checkpoint.appRunOrdinal ?? checkpoint.ordinalWithinScope;
      let rollbackTarget: ProviderAdapter.ProviderAdapterRollbackTarget;
      if (targetOrdinal === 0 || intermediateBaseline) {
        rollbackTarget = {
          type: "thread_start",
          checkpointId: checkpoint.id,
          appRunOrdinal: 0,
        };
      } else {
        const targetTurn =
          latestProviderTurnForAttempt(context.providerTurns, targetAttempt?.id) ??
          context.providerTurns.find((turn) => turn.id === targetAttempt?.providerTurnId);
        if (
          targetAttempt === undefined ||
          targetTurn === undefined ||
          targetTurn.providerThreadId !== providerThread.id
        ) {
          return yield* new CheckpointRollbackExecutionError({
            reason: "provider-turn-unavailable",
            threadId: input.threadId,
            providerThreadId: input.providerThreadId,
            checkpointId: input.checkpointId,
          });
        }
        const { attempt } = yield* projections.getProviderControlContext(input.threadId, {
          providerThreadId: providerThread.id,
          providerTurnId: targetTurn.id,
          attemptId: targetAttempt.id,
        });
        const message =
          attempt === undefined
            ? undefined
            : yield* projections.getRunMessage(input.threadId, attempt.runId);
        rollbackTarget = {
          type: "provider_turn",
          checkpointId: checkpoint.id,
          appRunOrdinal: targetOrdinal,
          providerTurn: targetTurn,
          ...(message === undefined ? {} : { message }),
        };
      }

      const isolated = isCheckpointRestoreIsolated(context.thread, scope, taskFolder, {
        fileSystem,
        projections,
        projects,
        path,
      });
      const sharedWorkspace = () =>
        new CheckpointRollbackExecutionError({
          reason: "shared-workspace",
          threadId: input.threadId,
          providerThreadId: input.providerThreadId,
          checkpointId: input.checkpointId,
        });

      const expectedDriver = providerThread.nativeThreadRef?.driver ?? providerThread.driver;
      // Recreating a checkout renames and removes files, so a provider that cannot open
      // this thread (a retired adapter, or its instance id now another driver's) stops first.
      const ensureProviderCanOpen = sessions.checkCompatible({
        providerSessionId: providerThread.providerSessionId,
        instanceId: providerThread.providerInstanceId,
        expectedDriver,
      });

      if (taskFolder !== null && branch != null) {
        yield* ensureProviderCanOpen;
        // Cleanup can remove any of the folder's checkouts; the linked project folder has none.
        yield* taskFolders.restore({
          taskFolder,
          branch,
          projectCommands: TaskFolders.projectCommandsForLink(context.thread.linkOrigin),
          recreate: (checkout) =>
            gitWorkflow
              .pruneWorktrees({
                cwd: checkout.repositoryPath,
                path: checkout.worktreePath,
                branch,
              })
              .pipe(
                Effect.andThen(
                  gitWorkflow.createWorktree(
                    { cwd: checkout.repositoryPath, refName: branch, path: checkout.worktreePath },
                    // The restore that follows needs index.lock.
                    { refreshIndexBeforeReturning: true },
                  ),
                ),
              ),
        });
      } else if (worktreePath != null && branch != null) {
        // Recreated only where the server would have made it, as turn start does.
        // A failed removal can leave the folder without its checkout; only a file restore replaces it.
        const leftover =
          restoreFiles &&
          (yield* fileSystem.exists(worktreePath)) &&
          !(yield* fileSystem.exists(path.join(worktreePath, ".git")));
        if (
          (leftover || !(yield* fileSystem.exists(worktreePath))) &&
          (yield* isManagedWorktreePath(worktreePath))
        ) {
          yield* ensureProviderCanOpen;
          if (acquisition?.workspace.restored)
            return yield* new CheckpointRollbackExecutionError({
              reason: "unexpected-failure",
              threadId: input.threadId,
              providerThreadId: input.providerThreadId,
              checkpointId: input.checkpointId,
              cause: new WorkspaceAcquisition.WorkspaceUnavailableError({ reason: "blocked" }),
            });
          const project = yield* projects.get(context.thread.projectId);
          if (Option.isSome(project)) {
            const recreate = gitWorkflow
              .pruneWorktrees({ cwd: project.value.workspaceRoot, path: worktreePath, branch })
              .pipe(
                Effect.andThen(
                  gitWorkflow.createWorktree(
                    { cwd: project.value.workspaceRoot, refName: branch, path: worktreePath },
                    { refreshIndexBeforeReturning: true },
                  ),
                ),
              );
            if (leftover) {
              if (!(yield* isolated)) return yield* sharedWorkspace();
              yield* Effect.uninterruptible(
                Effect.gen(function* () {
                  const aside = yield* fileSystem.makeTempDirectory({
                    directory: path.dirname(worktreePath),
                    prefix: ".t3-replaced-",
                  });
                  yield* fileSystem.rename(worktreePath, path.join(aside, "folder"));
                  setAside = { worktreePath, aside };
                }),
              );
              yield* recreate;
            } else {
              yield* recreate;
            }
          }
        }
      }

      if (restoreFiles && !(yield* isolated)) return yield* sharedWorkspace();

      // Before the provider conversation changes: a rewind with nothing to restore is refused.
      const readable =
        restoreFiles && taskFolder !== null
          ? yield* checkpoints.repositoryScopesIfReadable({
              rootScope: scope,
              projectId: context.thread.projectId,
              worktreePath,
            })
          : [];
      // Unknown repositories are not "none": the rewind would leave their changes unmentioned.
      if (readable === null) {
        return yield* new CheckpointRollbackExecutionError({
          reason: "unexpected-failure",
          threadId: input.threadId,
          providerThreadId: input.providerThreadId,
          checkpointId: input.checkpointId,
          cause: new Error("The thread's repositories could not be read."),
        });
      }
      const repositories = readable;
      const recorded =
        repositories.length === 0
          ? []
          : (yield* projections.getCheckpointContext(input.threadId)).checkpoints;
      const repositoryTargets = repositories.flatMap((repository) => {
        const target = repositoryRewindCheckpoint(
          recorded.filter((candidate) => candidate.scopeId === repository.id),
          targetOrdinal,
        );
        return target === null ? [] : [{ scope: repository, checkpoint: target }];
      });
      // Changed by a discarded run, with no snapshot of how it was before: left as it is.
      const unrestorable = repositories.filter(
        (repository) =>
          !repositoryTargets.some((target) => target.scope.id === repository.id) &&
          recorded.some(
            (candidate) =>
              candidate.scopeId === repository.id &&
              candidate.ordinalWithinScope > targetOrdinal &&
              candidate.status !== "stale" &&
              (candidate.status === "ready" || candidate.runId !== null),
          ),
      );
      if (unrestorable.length > 0) {
        yield* Effect.logWarning("Edit from here cannot restore repositories without a snapshot", {
          threadId: input.threadId,
          repositories: unrestorable.map((repository) => repository.cwd),
        });
      }
      const restoreTargets = [
        ...(checkpoint.status === "ready" ? [{ scope, checkpoint }] : []),
        ...repositoryTargets,
      ];
      if (restoreFiles && restoreTargets.length === 0) return yield* invalidTarget();

      // Rolled-back turns remain in audit history but no longer exist in the provider conversation.
      const rolledBackAttemptIds = new Set(context.rolledBackAttemptIds);
      const providerThreadTurns = context.providerTurns.filter(
        (turn) =>
          turn.providerThreadId === providerThread.id &&
          (turn.runAttemptId === null || !rolledBackAttemptIds.has(turn.runAttemptId)),
      );

      // A first prompt stopped before the provider started left no native conversation to rewind.
      const providerNeverStarted =
        providerThread.nativeThreadRef?.nativeId == null && providerThreadTurns.length === 0;

      const existingSession = context.providerSession;
      // Non-truncating providers (ACP) discard the native session instead of rewriting it, so
      // rollback never needs to cold-spawn or reload the outgoing process.
      const nonTruncatingProvider =
        existingSession?.capabilities.threads.canRollbackThread === true &&
        existingSession.capabilities.checkpointing.providerCanRollbackConversation === false;
      let session: ProviderAdapter.ProviderAdapterSessionRuntime | undefined;
      if (nonTruncatingProvider) {
        yield* ensureProviderCanOpen;
        session = Option.getOrUndefined(yield* sessions.get(providerThread.providerSessionId));
      } else {
        const resolvedRuntimePolicy = yield* runtimePolicy.resolve({
          thread: context.thread,
          modelSelection,
        });
        session = yield* sessions.open({
          threadId: input.threadId,
          providerSessionId: providerThread.providerSessionId,
          modelSelection,
          runtimePolicy: resolvedRuntimePolicy,
          expectedDriver,
          ...(existingSession === undefined ? {} : { resumeFromSession: existingSession }),
          ...(providerThread.nativeThreadRef?.nativeId == null
            ? {}
            : { initialNativeThreadId: providerThread.nativeThreadRef.nativeId }),
          ...(providerThread.nativeMetadata?.itemIdentityVersion === undefined
            ? {}
            : {
                initialProviderItemIdentityVersion:
                  providerThread.nativeMetadata.itemIdentityVersion,
              }),
        });
      }
      if (setAside !== undefined) {
        const { aside } = setAside;
        const recreated = setAside.worktreePath;
        setAside = undefined;
        // The restore below resets tracked and untracked files, so ignored ones such as
        // .env.local survive as in any file rewind; a failed move keeps the set-aside copy.
        yield* moveMissingEntries(path.join(aside, "folder"), recreated).pipe(
          Effect.andThen(fileSystem.remove(aside, { recursive: true, force: true })),
          Effect.catchCause((cause) =>
            Effect.logWarning("Edit from here left a worktree folder set aside", {
              worktreePath,
              setAside: path.join(aside, "folder"),
              cause,
            }),
          ),
        );
      }

      const clearedNonTruncatingThread = () => {
        const { deliveredInstructions: _discarded, ...nativeMetadata } =
          providerThread.nativeMetadata ?? {};
        return {
          providerThread: {
            ...providerThread,
            nativeThreadRef: null,
            nativeConversationHeadRef: null,
            ...(providerThread.nativeMetadata === null ? {} : { nativeMetadata }),
            status: "not_loaded" as const,
          },
        };
      };
      const nothingToDiscard = runsToRollback.length === 0;
      // Work an earlier rewind to this point left running could overwrite the restored files.
      const endsKeptWork =
        nothingToDiscard && restoreFiles && providerThread.rollbackKeptBackgroundWork === true;
      const snapshot =
        (nothingToDiscard && !endsKeptWork) || providerNeverStarted
          ? { providerThread }
          : session === undefined
            ? clearedNonTruncatingThread()
            : yield* session.rollbackThread({
                providerThread,
                target: rollbackTarget,
                providerThreadTurns,
                restoreFiles,
              });
      if (restoreFiles) {
        yield* checkpoints.restore({ targets: restoreTargets, scopes: [scope, ...repositories] });
      }
      // Lock against full-row thread writes that could restore the old native session after rollback.
      const committed = yield* threadCommands.withLock(
        input.threadId,
        Effect.gen(function* () {
          // A concurrent checkpoint.capture can commit between the initial load and this lock.
          const freshContext = yield* projections.getCheckpointRollbackContext(
            input.threadId,
            input,
          );
          if (freshContext.thread.deletedAt !== null) return null;
          // The saved model is for the next turn and can belong to a different provider.
          if (
            freshContext.providerThread === undefined ||
            freshContext.providerThread.id !== freshContext.thread.activeProviderThreadId
          ) {
            return yield* new CheckpointRollbackExecutionError({
              reason: "active-provider-changed",
              threadId: input.threadId,
              providerThreadId: input.providerThreadId,
              checkpointId: input.checkpointId,
            });
          }
          const now = yield* DateTime.now;
          const makeEvent = <Event extends OrchestrationV2DomainEvent>(event: Omit<Event, "id">) =>
            Effect.map(
              ids.allocate.event({ threadId: event.threadId }),
              (id) =>
                ({
                  ...event,
                  id,
                }) as Event,
            );
          const events: Array<OrchestrationV2DomainEvent> = [];
          // First, so a client that sees the runs rolled back already knows what was left.
          if (input.requestId !== undefined && unrestorable.length > 0) {
            events.push(
              yield* makeEvent({
                type: "thread.metadata-updated",
                threadId: input.threadId,
                providerInstanceId: freshContext.thread.providerInstanceId,
                occurredAt: now,
                payload: {
                  ...freshContext.thread,
                  rollbackUnrestored: {
                    requestId: input.requestId,
                    repositories: unrestorable.map(
                      (repository) => repository.label ?? path.basename(repository.cwd),
                    ),
                  },
                  updatedAt: now,
                },
              }),
            );
          }
          events.push(
            yield* makeEvent({
              type: "provider-thread.updated",
              threadId: input.threadId,
              driver: providerThread.driver,
              providerInstanceId: providerThread.providerInstanceId,
              occurredAt: now,
              payload: {
                ...snapshot.providerThread,
                // A rewind can replace the native session. Queued and starting runs still point at this row.
                id: providerThread.id,
                createdAt: providerThread.createdAt,
                // Usage measured before the rewind counts discarded turns; the kept turns' reports remain.
                contextUsage: null,
                ...(intermediateBaseline
                  ? { firstRunOrdinal: providerThread.firstRunOrdinal }
                  : {}),
                lastRunOrdinal: targetOrdinal === 0 ? null : targetOrdinal,
                updatedAt: now,
              },
            }),
          );
          const freshRewindHandoff = freshContext.rewindHandoff;
          const handoffsToClear = [
            ...(freshRewindHandoff === undefined ? [] : [freshRewindHandoff]),
            ...(freshContext.discardedInlineHandoffs ?? []).filter(
              (candidate) => candidate.id !== freshRewindHandoff?.id,
            ),
          ];
          for (const discarded of handoffsToClear) {
            // Inline history was part of the discarded prompt, even if the native session kept its id.
            const { delivery: _discarded, ...handoff } = discarded;
            events.push(
              yield* makeEvent({
                type: "context-handoff.updated",
                threadId: input.threadId,
                providerInstanceId: providerThread.providerInstanceId,
                occurredAt: now,
                payload: {
                  ...handoff,
                  toProviderThreadId: providerThread.id,
                  updatedAt: now,
                },
              }),
            );
          }
          for (const staleCheckpoint of freshContext.staleCheckpoints) {
            events.push(
              yield* makeEvent({
                type: "checkpoint.captured",
                threadId: input.threadId,
                ...(staleCheckpoint.runId === null ? {} : { runId: staleCheckpoint.runId }),
                nodeId: staleCheckpoint.nodeId,
                providerInstanceId: providerThread.providerInstanceId,
                occurredAt: now,
                payload: { ...staleCheckpoint, status: "stale" },
              }),
            );
          }
          // Every reader skips superseded plans, so the discarded turn's tasks and plan stop showing.
          for (const plan of freshContext.discardedPlans ?? []) {
            events.push(
              yield* makeEvent({
                type: "plan.updated",
                threadId: input.threadId,
                ...(plan.runId === null ? {} : { runId: plan.runId }),
                nodeId: plan.nodeId,
                providerInstanceId: providerThread.providerInstanceId,
                occurredAt: now,
                payload: { ...plan, status: "superseded" },
              }),
            );
          }
          const rootNodesById = new Map(freshContext.rootNodes.map((node) => [node.id, node]));
          for (const run of freshContext.runsToRollback) {
            const rootNode =
              run.rootNodeId === null ? undefined : rootNodesById.get(run.rootNodeId);
            events.push(
              yield* makeEvent({
                type: "run.updated",
                threadId: input.threadId,
                runId: run.id,
                ...(rootNode === undefined ? {} : { nodeId: rootNode.id }),
                providerInstanceId: run.providerInstanceId,
                occurredAt: now,
                payload: { ...run, status: "rolled_back", completedAt: now },
              }),
            );
            if (rootNode !== undefined) {
              events.push(
                yield* makeEvent({
                  type: "node.updated",
                  threadId: input.threadId,
                  runId: run.id,
                  nodeId: rootNode.id,
                  providerInstanceId: run.providerInstanceId,
                  occurredAt: now,
                  payload: { ...rootNode, status: "rolled_back", completedAt: now },
                }),
              );
            }
          }
          yield* eventSink.write({ events });
          return freshContext;
        }),
      );
      if (committed === null) return;

      // After the rewind commits: these wait on the folder's lock, which a turn-end capture can
      // hold until its Git timeout. Still before this effect ends, so the next turn's baseline
      // is taken after them. Run root and repository cleanup concurrently to shorten the lock hold.
      const staleScopeCheckpoints = committed.staleCheckpoints.filter(
        (stale) => stale.scopeId === scope.id && stale.status !== "missing",
      );
      yield* Effect.all(
        [
          staleScopeCheckpoints.length > 0
            ? checkpoints.deleteStaleRefs({ scope, checkpoints: staleScopeCheckpoints }).pipe(
                Effect.catch((cause) =>
                  Effect.logWarning("Edit from here kept stale checkpoint refs", {
                    threadId: input.threadId,
                    cause,
                  }),
                ),
              )
            : Effect.void,
          checkpoints.discardRepositorySnapshots({
            rootScope: scope,
            thread: committed.thread,
            ordinals: committed.runsToRollback.map((run) => run.ordinal),
          }),
        ],
        { concurrency: 2, discard: true },
      );
    }, Effect.scoped);

    return CheckpointRollbackServiceV2.of({
      // The inner execute owns the rollback span; this wrapper selects the workspace lease.
      execute: Effect.fnUntraced(
        function* (input) {
          // Storage cleanup removes worktrees under the same lease.
          const thread = yield* projections.getThread(input.threadId);
          if (thread.deletedAt !== null) return;
          const project =
            thread.worktreePath === null
              ? Option.getOrUndefined(yield* projects.get(thread.projectId))
              : undefined;
          const workspacePath = thread.worktreePath ?? project?.workspaceRoot;
          const rollback =
            workspacePath === undefined
              ? readRollbackContext(input).pipe(
                  Effect.flatMap((current) => execute(input, current)),
                )
              : withWorkspaceLease(
                  path.resolve(workspacePath),
                  Effect.gen(function* () {
                    if ((yield* projections.getThread(input.threadId)).deletedAt !== null) return;
                    const current = yield* readRollbackContext(input);
                    if (current.thread.deletedAt !== null) return;
                    const { providerThread, checkpoint, scope } = current;
                    // Acquiring a suspended workspace can restore files before the provider opens.
                    const canOpenTarget =
                      providerThread?.providerSessionId != null &&
                      providerThread.id === current.thread.activeProviderThreadId &&
                      rollbackModelSelection(current) !== undefined &&
                      scope !== undefined &&
                      typeof scope.repositoryPath !== "string" &&
                      checkpoint !== undefined &&
                      checkpoint.scopeId === scope.id &&
                      (checkpoint.status === "ready" ||
                        checkpoint.status === "missing" ||
                        (checkpoint.status === "error" && input.restoreFiles === false));
                    if (current.hasActiveRun === true || !canOpenTarget) {
                      return yield* execute(input, current);
                    }
                    yield* sessions.checkCompatible({
                      providerSessionId: providerThread.providerSessionId,
                      instanceId: providerThread.providerInstanceId,
                      expectedDriver:
                        providerThread.nativeThreadRef?.driver ?? providerThread.driver,
                    });
                    const acquired = yield* workspaceAcquisition.acquire({
                      path: workspacePath,
                      threadId: input.threadId,
                      purpose: "checkpoint",
                    });
                    yield* withWorkspaceLease(
                      acquired.path,
                      Effect.gen(function* () {
                        const context = yield* readRollbackContext(input);
                        yield* execute(input, context, {
                          originalPath: workspacePath,
                          workspace: acquired,
                        });
                      }),
                    );
                  }),
                );
          // Conversation-only rewinds do not reserve a file restore against turn starts.
          yield* input.restoreFiles === false || thread.worktreePath === null
            ? rollback
            : withCheckpointRestoreReservation(
                fileSystem,
                path,
                path.resolve(thread.worktreePath),
                rollback,
              );
        },
        (effect, input) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isCheckpointRollbackExecutionError(cause)
                ? cause
                : new CheckpointRollbackExecutionError({
                    reason: "unexpected-failure",
                    threadId: input.threadId,
                    providerThreadId: input.providerThreadId,
                    checkpointId: input.checkpointId,
                    cause,
                  }),
            ),
          ),
      ),
    });
  }),
);
