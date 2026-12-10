import type { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import { makeStore } from "./OpenDocketStore.ts";

export const layer = Layer.effect(
  McpAppModelContext.McpAppModelContext,
  Effect.gen(function* () {
    const base = yield* McpAppModelContext.McpAppModelContext;
    const store = makeStore(yield* SqlClient.SqlClient);

    const forThread = Effect.fn("OpenDocketModelContext.forThread")(function* (threadId: ThreadId) {
      const entries = yield* base.forThread(threadId);
      const { asks, lastChange } = yield* store
        .snapshot(threadId)
        .pipe(
          Effect.mapError((cause) => new McpAppModelContext.McpAppModelContextError({ cause })),
        );
      if (lastChange === null) return entries;

      const lines = asks.map(({ id, state, blocking, createdAt, title, requestLink }) =>
        [
          id,
          state,
          ...(blocking ? ["blocking"] : []),
          createdAt.slice(0, 10),
          title,
          ...(requestLink === null
            ? []
            : [
                requestLink.requests?.length &&
                requestLink.requests.every(
                  ({ status }) => status === "pending" || status === "answered",
                )
                  ? "(linked; closes when its request is answered)"
                  : "(linked request not pending: check it, update or resolve)",
              ]),
          ...(state === "draft"
            ? ["(from your repeated report text: keep, rewrite or drop with t3_ask)"]
            : []),
        ].join(" "),
      );
      return [
        ...entries,
        {
          itemId: "open_docket",
          server: "T3 Code",
          tool: "t3_ask",
          text:
            lines.length === 0
              ? "No open asks."
              : [
                  "This thread's open asks, which the owner already sees above the composer:",
                  ...lines,
                ].join("\n"),
          updatedAt: lastChange,
        },
      ];
    });

    return McpAppModelContext.McpAppModelContext.of({ set: base.set, forThread });
  }),
);
