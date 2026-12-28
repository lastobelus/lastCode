import {
  OrchestrationV2TurnItemJson,
  type OrchestrationV2LastUserMessageTarget,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { isLastUserMessageCandidate } from "@t3tools/shared/lastUserMessage";
import { isOrchestrationV2TurnItemVisible } from "@t3tools/shared/orchestrationV2Timeline";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

interface CandidateRow {
  readonly turn_item_id: string;
  readonly ordinal: number;
  readonly payload_json: string;
  readonly run_status: OrchestrationV2Run["status"] | null;
  readonly cancelled_run_started_at: string | null;
}

const decodeTurnItem = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2TurnItemJson),
);
const asyncAnswerPrefix = "async-answer:";

const isFoldedAnswer = (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  item: Extract<OrchestrationV2TurnItem, { type: "user_message" }>,
) => {
  if (!item.messageId.startsWith(asyncAnswerPrefix)) return Effect.succeed(false);
  const requestId = item.messageId.slice(asyncAnswerPrefix.length);
  return sql`
    SELECT 1
    FROM orchestration_v2_projection_turn_items AS question
    LEFT JOIN orchestration_v2_projection_runtime_requests AS request
      ON request.runtime_request_id = ${requestId} AND request.thread_id = question.thread_id
    WHERE question.thread_id = ${threadId}
      AND question.run_id IS ${item.runId}
      AND question.type = 'user_input_request'
      AND json_valid(question.payload_json)
      AND (json_extract(question.payload_json, '$.questionAnswer.requestId') = ${requestId}
        OR (json_extract(question.payload_json, '$.requestId') = ${requestId}
          AND request.kind = 'user_input' AND request.status = 'resolved'
          AND CASE WHEN json_valid(request.payload_json)
            THEN json_type(request.payload_json, '$.answers') = 'object' ELSE 0 END))
    LIMIT 1
  `.pipe(Effect.map((rows) => rows.length > 0));
};

export const readLastUserMessageTarget = Effect.fn("ProjectionStore.readLastUserMessageTarget")(
  function* (sql: SqlClient.SqlClient, threadId: ThreadId) {
    let previous: CandidateRow | undefined;
    while (true) {
      // The predicate matches the LastCode partial index, including the guard for old payloads.
      const rows: ReadonlyArray<CandidateRow> = yield* sql<CandidateRow>`
        SELECT item.turn_item_id, item.ordinal, item.payload_json, run.status AS run_status,
          CASE WHEN run.status = 'cancelled' AND json_valid(run.payload_json)
            THEN json_extract(run.payload_json, '$.startedAt') END AS cancelled_run_started_at
        FROM orchestration_v2_projection_turn_items AS item
          INDEXED BY orchestration_v2_projection_turn_items_last_user_message_idx
        LEFT JOIN orchestration_v2_projection_runs AS run
          ON run.run_id = item.run_id AND run.thread_id = item.thread_id
        WHERE item.thread_id = ${threadId} AND item.type = 'user_message'
          AND json_valid(item.payload_json)
          AND json_extract(item.payload_json, '$.createdBy') = 'user'
          ${
            previous === undefined
              ? sql``
              : sql`AND (item.ordinal, item.turn_item_id) < (${previous.ordinal}, ${previous.turn_item_id})`
          }
        ORDER BY item.ordinal DESC, item.turn_item_id DESC
        LIMIT 1
      `;
      const row = rows[0];
      if (row === undefined) return null;
      previous = row;
      const item = yield* decodeTurnItem(row.payload_json);
      if (item.type !== "user_message" || !isLastUserMessageCandidate(item)) continue;
      const runs =
        item.runId === null || row.run_status === null
          ? []
          : [
              {
                id: item.runId,
                status: row.run_status,
                startedAt:
                  row.cancelled_run_started_at === null
                    ? null
                    : DateTime.makeUnsafe(row.cancelled_run_started_at),
              },
            ];
      if (!isOrchestrationV2TurnItemVisible({ item, runs, attempts: [], items: [] })) continue;
      if (yield* isFoldedAnswer(sql, threadId, item)) continue;
      return {
        messageId: item.messageId,
        sourceItemId: row.turn_item_id,
        ordinal: row.ordinal,
      } satisfies OrchestrationV2LastUserMessageTarget;
    }
  },
);
