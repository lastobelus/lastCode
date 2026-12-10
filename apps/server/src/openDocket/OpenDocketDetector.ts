import type { MessageId, RunId, ThreadId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import { forkParked } from "../serverActivation.ts";
import * as OpenDocket from "./OpenDocket.ts";
import { closingItems, normalizeClosingItem } from "./OpenDocketReportText.ts";

interface Report {
  readonly runId: RunId;
  readonly ordinal: number;
  readonly messageId: MessageId | null;
  readonly text: string | null;
  readonly finishedAt: string | null;
}

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const docket = yield* OpenDocket.OpenDocket;
  const candidateItems = sql`
    SELECT 1 FROM orchestration_v2_projection_turn_items item
    WHERE item.run_id = candidate.run_id AND item.type = 'assistant_message'
      AND json_extract(item.payload_json, '$.messageId') = candidate.message_id
  `;
  const settledFinal = sql`EXISTS (
    ${candidateItems} AND json_extract(item.payload_json, '$.phase') = 'final_answer'
      AND json_extract(item.payload_json, '$.streaming') = 0
  )`;

  const previousReports = (threadId: ThreadId, ordinal: number, limit: number) =>
    sql<Report>`
    SELECT run.run_id AS "runId", run.ordinal, message.message_id AS "messageId",
      json_extract(message.payload_json, '$.text') AS text, message.updated_at AS "finishedAt"
    FROM (
      SELECT run_id, ordinal FROM orchestration_v2_projection_runs
      WHERE thread_id = ${threadId} AND ordinal <= ${ordinal} AND status = 'completed'
      ORDER BY ordinal DESC LIMIT ${limit}
    ) run
    LEFT JOIN orchestration_v2_projection_messages message ON message.message_id = (
      SELECT candidate.message_id FROM orchestration_v2_projection_messages candidate
      WHERE candidate.run_id = run.run_id AND candidate.role = 'assistant'
        AND candidate.streaming = 0
        AND (${settledFinal} OR NOT EXISTS (
          ${candidateItems} AND json_extract(item.payload_json, '$.phase') IS NOT NULL
        ))
      ORDER BY ${settledFinal} DESC, candidate.created_at DESC, candidate.message_id DESC
      LIMIT 1
    )
    ORDER BY run.ordinal DESC
  `.pipe(NodeSqliteClient.readOnly);

  const ownerSpokeBetween = (threadId: ThreadId, earlier: Report, later: Report) =>
    sql<{ spoke: number }>`
    SELECT EXISTS (
      SELECT 1 FROM orchestration_v2_projection_messages message
      LEFT JOIN orchestration_v2_projection_runs member ON member.run_id = message.run_id
      WHERE message.thread_id = ${threadId} AND message.role = 'user'
        AND (message.created_at, message.message_id) < (${later.finishedAt}, ${later.messageId})
        AND (
          (member.ordinal > ${earlier.ordinal} AND member.ordinal <= ${later.ordinal}
            AND member.status NOT IN ('cancelled', 'queued', 'rolled_back'))
          OR (
            (member.ordinal IS NULL OR member.ordinal <= ${earlier.ordinal})
            AND (message.created_at, message.message_id) > (${earlier.finishedAt}, ${earlier.messageId})
          )
        )
        AND json_extract(message.payload_json, '$.createdBy') = 'user'
        AND json_extract(message.payload_json, '$.creationSource') IN ('web', 'mobile')
        AND json_extract(message.payload_json, '$.senderThreadId') IS NULL
        AND json_extract(message.payload_json, '$.linkedSender') IS NULL
        AND json_extract(message.payload_json, '$.scheduledTaskId') IS NULL
        AND json_extract(message.payload_json, '$.delegatedCompletion') IS NULL
        AND json_extract(message.payload_json, '$.notification') IS NULL
    ) AS spoke
  `.pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) => rows[0]?.spoke === 1),
    );

  const items = (report: Report) =>
    new Map(closingItems(report.text ?? "").map((item) => [normalizeClosingItem(item), item]));

  return Effect.fn("OpenDocketDetector.onCompletedRun")(function* (
    threadId: ThreadId,
    runId: RunId,
    ordinal: number,
  ) {
    const [current, previous] = yield* previousReports(threadId, ordinal, 2);
    if (current?.runId !== runId || current.messageId === null || previous?.messageId == null)
      return;
    const previousItems = items(previous);
    const matches = Array.from(items(current)).filter(
      ([key]) => key !== "" && previousItems.has(key),
    );
    if (matches.length === 0 || (yield* ownerSpokeBetween(threadId, previous, current))) return;
    const keys = yield* docket.newDraftItems(
      threadId,
      matches.map(([key]) => key),
    );
    const repeated = matches.filter(([key]) => keys.has(key));
    if (repeated.length === 0) return;

    const origins = new Map(repeated.map(([key]) => [key, previous]));
    let stillRepeating = new Set(origins.keys());
    let later = previous;
    while (stillRepeating.size > 0) {
      const [earlier] = yield* previousReports(threadId, later.ordinal - 1, 1);
      if (earlier?.messageId == null) break;
      const earlierItems = items(earlier);
      stillRepeating = new Set([...stillRepeating].filter((key) => earlierItems.has(key)));
      if (stillRepeating.size === 0 || (yield* ownerSpokeBetween(threadId, earlier, later))) break;
      for (const key of stillRepeating) origins.set(key, earlier);
      later = earlier;
    }

    for (const [key, item] of repeated) {
      const origin = origins.get(key);
      if (origin?.messageId == null) continue;
      yield* docket.draft({ threadId, runId: origin.runId, messageId: origin.messageId, item });
    }
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const detect = yield* make;
    let cursor = yield* sink.latestSequence();
    yield* forkParked(
      Effect.suspend(() =>
        sink.stream({ afterSequence: cursor, eventType: "run.updated" }).pipe(
          Stream.runForEach(({ event, sequence }) =>
            Effect.gen(function* () {
              if (event.type === "run.updated" && event.payload.status === "completed") {
                yield* detect(event.threadId, event.payload.id, event.payload.ordinal);
              }
              cursor = sequence;
            }),
          ),
        ),
      ).pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("Open ask repeat detection failed.", { cause }),
        ),
        Effect.retry({ schedule: Schedule.spaced("5 seconds") }),
      ),
    );
  }),
).pipe(Layer.provideMerge(OpenDocket.layer));
