import type { OrchestrationV2DomainEvent } from "@t3tools/contracts";
import { collectComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import { makeStore } from "./OpenDocketStore.ts";

class OpenDocketReplyChanged extends Schema.TaggedError<
  OpenDocketReplyChanged,
  { readonly brand: unique symbol }
>()("OpenDocketReplyChanged", { message: Schema.String }) {}

export const admitOpenDocketReplies = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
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
    const replies = (event.payload.context?.records ?? []).filter((record) => "ask" in record);
    if (replies.length === 0) continue;
    const references = new Set(
      collectComposerContextReferences(event.payload.text).map((reference) => reference.contextId),
    );
    for (const { ask, contextId } of replies) {
      if (!references.has(contextId)) continue;
      const current = yield* makeStore(sql).replyStatus(ask);
      if (current.version === ask.confirmedVersion) continue;
      if (!current.open || current.version !== ask.askVersion)
        return yield* new OpenDocketReplyChanged({
          message: "This ask changed or closed while you were replying.",
        });
    }
  }
});
