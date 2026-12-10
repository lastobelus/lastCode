import {
  LastCodeOpenDocketReply,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import { collectComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import type { ProjectionStoreV2Shape } from "../orchestration-v2/ProjectionStore.ts";
import { makeStore } from "./OpenDocketStore.ts";

class OpenDocketReplyChanged extends Schema.TaggedError<
  OpenDocketReplyChanged,
  { readonly brand: unique symbol }
>()("OpenDocketReplyChanged", { message: Schema.String }) {}

const sameReply = Schema.toEquivalence(LastCodeOpenDocketReply);

function referencedAskReplies(message: OrchestrationV2ConversationMessage) {
  const replies = (message.context?.records ?? []).filter((record) => "ask" in record);
  if (replies.length === 0) return replies;
  const references = new Set(
    collectComposerContextReferences(message.text).map((reference) => reference.contextId),
  );
  return replies.filter(({ contextId }) => references.has(contextId));
}

export const admitOpenDocketReplies = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  readMessages: ProjectionStoreV2Shape["getMessagesById"],
  input: {
    readonly commandType: string;
    readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
  },
) {
  if (
    input.commandType !== "message.dispatch" &&
    input.commandType !== "queued-run.edit" &&
    input.commandType !== "thread.create"
  )
    return;

  for (const event of input.events) {
    if (event.type !== "message.updated" || event.payload.role !== "user") continue;
    const replies = referencedAskReplies(event.payload);
    if (replies.length === 0) continue;
    const store = makeStore(sql);
    const messageId = event.payload.id;
    const previous =
      input.commandType === "queued-run.edit"
        ? (yield* readMessages(event.threadId, [messageId])).get(messageId)
        : undefined;
    const admittedReplies = previous === undefined ? [] : referencedAskReplies(previous);
    for (const { ask, contextId } of replies) {
      // An edit can keep a reply that the server already accepted with the queued message.
      if (
        admittedReplies.some(
          (record) => record.contextId === contextId && sameReply(record.ask, ask),
        )
      )
        continue;
      const current = yield* store.replyStatus(ask);
      if (current.version === ask.confirmedVersion) continue;
      if (!current.open || current.version !== ask.askVersion)
        return yield* new OpenDocketReplyChanged({
          message: "This ask changed or closed while you were replying.",
        });
    }
  }
});
