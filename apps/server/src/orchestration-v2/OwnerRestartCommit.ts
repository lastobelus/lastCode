import type { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ServerCommand,
} from "@t3tools/contracts/orchestrationV2";
import type { OwnerRestartError } from "@t3tools/contracts/ownerRestart";
import type { ServerSettingsError } from "@t3tools/contracts/settings";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

/** Set by the restart scheduler only. The check participates in the launch transaction. */
export const OwnerRestartCommit = Context.Reference<
  | {
      readonly commandId: CommandId;
      readonly threadId: ThreadId;
      readonly withProviderPolicy: <A, E, R>(
        commit: Effect.Effect<A, E, R>,
      ) => Effect.Effect<A, E | OwnerRestartError | ServerSettingsError, R>;
      readonly consume: Effect.Effect<boolean, unknown>;
    }
  | undefined
>("t3/orchestration-v2/OwnerRestartCommit", { defaultValue: () => undefined });

const OwnerReplyCommand = Context.Reference<CommandId | undefined>(
  "t3/orchestration-v2/OwnerReplyCommand",
  { defaultValue: () => undefined },
);

export const withOwnerReply =
  (command: OrchestrationV2ServerCommand, owner: boolean) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    owner &&
    (command.type === "message.dispatch" ||
      command.type === "runtime-request.respond" ||
      command.type === "secret_request.record" ||
      command.type === "feedback_request.record")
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
        (event.type === "runtime-request.updated" && event.payload.status === "resolved") ||
        (event.type === "turn-item.updated" &&
          ((event.payload.type === "secret_request" &&
            (event.payload.secretStatus === "declined" ||
              event.payload.secretStatus === "saved")) ||
            (event.payload.type === "feedback_request" &&
              event.payload.feedbackStatus !== "pending")))),
  );
  if (!replied) return;
  // The decision survives transcript compaction and automation pauses.
  yield* sql`
    UPDATE owner_restarts SET state = 'cancelled', prompt = '', launch_json = ''
    WHERE source_thread_id = ${command.threadId} AND state IN ('waiting', 'approved')
  `;
});
