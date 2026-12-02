import type {
  CommandId,
  OrchestrationV2Command,
  OrchestrationV2DomainEvent,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

/** Set by the restart scheduler only. The check participates in the launch transaction. */
export const OwnerRestartCommit = Context.Reference<
  | {
      readonly commandId: CommandId;
      readonly threadId: ThreadId;
      readonly consume: Effect.Effect<boolean, unknown>;
    }
  | undefined
>("t3/orchestration-v2/OwnerRestartCommit", { defaultValue: () => undefined });

const OwnerReplyCommand = Context.Reference<CommandId | undefined>(
  "t3/orchestration-v2/OwnerReplyCommand",
  { defaultValue: () => undefined },
);

export const withOwnerReply =
  (command: OrchestrationV2Command, owner: boolean) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    owner && (command.type === "message.dispatch" || command.type === "runtime-request.respond")
      ? Effect.provideService(effect, OwnerReplyCommand, command.commandId)
      : effect;

export const cancelRestartsOnOwnerReply = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  command: { readonly commandId: CommandId; readonly threadId: ThreadId },
  events: ReadonlyArray<OrchestrationV2DomainEvent>,
) {
  if ((yield* OwnerReplyCommand) !== command.commandId) return;
  const replied = events.some(
    (event) =>
      event.threadId === command.threadId &&
      ((event.type === "message.updated" &&
        event.payload.role === "user" &&
        event.payload.createdBy === "user" &&
        event.payload.scheduledTaskId === undefined &&
        event.payload.senderThreadId === undefined) ||
        (event.type === "runtime-request.updated" && event.payload.status === "resolved")),
  );
  if (!replied) return;
  // The decision survives transcript compaction and automation pauses.
  yield* sql`
    UPDATE owner_restarts SET state = 'cancelled', prompt = '', launch_json = ''
    WHERE source_thread_id = ${command.threadId} AND state IN ('waiting', 'approved')
  `;
});
