import { CommandId } from "@t3tools/contracts";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ServerCommand,
  OrchestrationV2ThreadProjection,
  ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import type { PendingOrchestrationEffectV2 } from "./EffectOutbox.ts";
import type {
  OrchestratorDispatchError,
  OrchestratorProjectionError,
  OrchestratorV2Error,
} from "./Orchestrator.ts";
import * as ProjectStore from "./ProjectStore.ts";
import { ProjectionStoreV2 } from "./ProjectionStore.ts";
import { planThreadDeletion } from "./ThreadDeletion.ts";
import * as WorktreeCleanupPolicy from "./WorktreeCleanupPolicy.ts";

type DeleteCommand = Extract<OrchestrationV2ServerCommand, { readonly type: "thread.delete" }>;
type EventBuffer = Ref.Ref<Array<OrchestrationV2DomainEvent>>;
type EffectBuffer = Ref.Ref<Array<PendingOrchestrationEffectV2>>;

export const makeThreadFamilyDeletion = Effect.fn("ThreadFamilyDeletion.make")(function* (ports: {
  readonly OrchestratorDispatchError: typeof OrchestratorDispatchError;
  readonly OrchestratorProjectionError: typeof OrchestratorProjectionError;
  readonly mapDispatchError: (
    command: DeleteCommand,
  ) => <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, OrchestratorDispatchError, R>;
  readonly ownedThreadFamily: (
    command: DeleteCommand,
  ) => Effect.Effect<ReadonlyArray<ThreadId>, OrchestratorDispatchError>;
  readonly disposeOwnedWatches: (
    command: DeleteCommand,
    threadId: ThreadId,
    events: EventBuffer,
    reason: "lifecycle",
  ) => Effect.Effect<void, OrchestratorV2Error>;
  readonly getProjectionWithPendingEvents: (
    threadId: ThreadId,
    events: EventBuffer,
  ) => Effect.Effect<OrchestrationV2ThreadProjection, OrchestratorProjectionError>;
}) {
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const projectionStore = yield* ProjectionStoreV2;
  const {
    OrchestratorDispatchError,
    OrchestratorProjectionError,
    mapDispatchError,
    ownedThreadFamily,
    disposeOwnedWatches,
    getProjectionWithPendingEvents,
  } = ports;

  // The dispatcher holds the family locks and commits the complete plan and receipt.
  return Effect.fnUntraced(function* (
    command: DeleteCommand,
    sideChatIds: ReadonlyArray<ThreadId>,
    events: EventBuffer,
    effects: EffectBuffer,
  ) {
    // A message committed since the client checked keeps the thread.
    if (command.onlyIfUnused === true) {
      const usage = yield* projectionStore
        .getThreadRecords(command.threadId, ["runs", "messages"])
        .pipe(mapDispatchError(command));
      if (usage.runs.length > 0 || usage.messages.length > 0) {
        return { events: [], effects: [] };
      }
    }
    const projection = yield* projectionStore
      .getThreadRecords(command.threadId, [
        "runs",
        "attempts",
        "nodes",
        "runtimeRequests",
        "subagents",
        "providerSessions",
        "providerThreads",
      ])
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
        ),
      );
    if (projection.thread.persistent === true) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} is persistent. Disable or replace its protection before deleting it.`,
      });
    }
    const familyIds = new Set([...(yield* ownedThreadFamily(command)), ...sideChatIds]);
    const now = yield* DateTime.now;
    let worktreeCleanup = projection.thread.worktreeCleanup ?? null;
    if (command.deleteWorktree === true && projection.thread.deletedAt === null) {
      const project = yield* projects
        .get(projection.thread.projectId)
        .pipe(mapDispatchError(command));
      if (Option.isNone(project)) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "The thread project is missing.",
        });
      }
      const shell = yield* projectionStore.getShellSnapshot().pipe(mapDispatchError(command));
      const activeProjects = yield* projects.list().pipe(mapDispatchError(command));
      const planned = WorktreeCleanupPolicy.planDeletionWorktreeCleanup({
        thread: projection.thread,
        deleteWorktree: true,
        ...(command.repositoryKey === undefined ? {} : { repositoryKey: command.repositoryKey }),
        repositoryRoot: project.value.workspaceRoot,
        projects: activeProjects.map((project) => ({
          id: project.projectId,
          workspaceRoot: project.workspaceRoot,
        })),
        activeThreads: [...shell.threads, ...shell.archivedThreads].filter(
          (thread) => thread.id === command.threadId || !familyIds.has(thread.id),
        ),
        cleanupOwners: (yield* projectionStore.getWorktreeCleanupThreads.pipe(
          mapDispatchError(command),
        )).map((thread) => ({
          id: thread.id,
          worktreeCleanup: thread.worktreeCleanup ?? null,
        })),
        now: DateTime.formatIso(now),
      });
      if (Result.isFailure(planned)) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: planned.failure,
        });
      }
      worktreeCleanup = planned.success;
    }
    yield* disposeOwnedWatches(command, command.threadId, events, "lifecycle");
    const watchProjection = yield* getProjectionWithPendingEvents(command.threadId, events).pipe(
      mapDispatchError(command),
    );
    const deletion = yield* mapDispatchError(command)(
      planThreadDeletion({
        command,
        projection: {
          ...watchProjection,
          thread: { ...watchProjection.thread, worktreeCleanup },
        },
        attachmentIds: yield* projectionStore
          .getThreadAttachmentIds(command.threadId)
          .pipe(mapDispatchError(command)),
        now,
        idAllocator,
      }),
    );
    const familyEvents = [...deletion.events];
    const familyEffects = [...deletion.effects];
    for (const threadId of familyIds) {
      if (threadId === command.threadId) continue;
      const child = yield* projectionStore
        .getThreadRecords(threadId, [
          "runs",
          "attempts",
          "nodes",
          "runtimeRequests",
          "subagents",
          "providerSessions",
          "providerThreads",
        ])
        .pipe(mapDispatchError(command));
      if (child.thread.deletedAt !== null) continue;
      if (child.thread.persistent === true) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Thread ${threadId} is persistent. Disable its protection before deleting its parent.`,
        });
      }
      yield* disposeOwnedWatches(command, threadId, events, "lifecycle");
      const watchChild = yield* getProjectionWithPendingEvents(threadId, events).pipe(
        mapDispatchError(command),
      );
      const childDeletion = yield* planThreadDeletion({
        command: {
          type: "thread.delete",
          commandId: CommandId.make(
            `${command.commandId}:${sideChatIds.includes(threadId) ? "side-chat" : "owned"}:${threadId}`,
          ),
          threadId,
        },
        projection: watchChild,
        attachmentIds: yield* projectionStore
          .getThreadAttachmentIds(threadId)
          .pipe(mapDispatchError(command)),
        now,
        idAllocator,
      }).pipe(mapDispatchError(command));
      familyEvents.push(...childDeletion.events);
      familyEffects.push(...childDeletion.effects);
    }
    return {
      events: [...(yield* Ref.get(events)), ...familyEvents],
      effects: [...(yield* Ref.get(effects)), ...familyEffects],
      // A continuation would hold off the purge, and a late title would bring text back.
      cancelUnsettledEffects: {
        // A start still opening its session must not attach after deletion detached the thread.
        effectTypes: [
          "provider-runtime.continue",
          "thread-title.generate",
          "provider-turn.start",
          "provider-turn.restart",
        ] as const,
        threadIds: familyEvents
          .filter((event) => event.type === "thread.deleted")
          .map((event) => event.threadId),
        reason: "Thread deleted.",
      },
    };
  });
});
