import type {
  LastCodeOpenDocketAskId,
  LastCodeOpenDocketChange,
  LastCodeOpenDocketState,
  LastCodeOpenDocketSummary,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

export const OPEN_LIMIT = 12;
export const isOpen = (state: LastCodeOpenDocketState) =>
  state === "draft" || state === "ready" || state === "waiting";

export interface Ask extends LastCodeOpenDocketSummary {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly detail: string;
  readonly unblocks: string | null;
  readonly asStated: string | null;
  readonly detectedText: string | null;
}
export type Delivery = "started" | "queued" | "steered" | "restarted";
export interface Change extends LastCodeOpenDocketChange {
  readonly askId: LastCodeOpenDocketAskId;
  readonly notificationText: string | null;
  readonly delivery: Delivery | null;
  readonly correctsVersion: number | null;
}

type AskRow = Omit<Ask, "blocking"> & { readonly blocking: number };

export function summary(ask: Ask): LastCodeOpenDocketSummary {
  const { id, version, state, blocking, source, title, createdAt, updatedAt } = ask;
  return { id, version, state, blocking, source, title, createdAt, updatedAt };
}

export const makeStore = (sql: SqlClient.SqlClient) => {
  const asks = sql`lastcode_open_docket_asks`;
  const changes = sql`lastcode_open_docket_changes`;
  const openStates = sql`('draft', 'ready', 'waiting')`;
  const askFields = sql`
    a.id, a.thread_id AS "threadId", a.run_id AS "runId", a.version, a.state, a.title, a.detail,
    a.unblocks, a.as_stated AS "asStated", a.detected_text AS "detectedText", a.blocking, a.source,
    a.created_at AS "createdAt", a.updated_at AS "updatedAt"
  `;
  const changeFields = sql`
    ask_id AS "askId", version, actor, kind, previous_state AS "previousState",
    message_id AS "messageId", note, created_at AS "createdAt", notification,
    notification_text AS "notificationText", delivery, corrects_version AS "correctsVersion"
  `;
  const notificationFailed = sql`
    COALESCE((
      SELECT c.notification FROM ${changes} c
      WHERE c.ask_id = a.id AND c.notification IN ('sent', 'not-delivered')
        AND (c.corrects_version IS NULL OR EXISTS (
          SELECT 1 FROM ${changes} original WHERE original.ask_id = c.ask_id
            AND original.version = c.corrects_version AND original.notification = 'sent'
        ))
      ORDER BY c.version DESC LIMIT 1
    ) = 'not-delivered', 0)
  `;
  const decodeAsk = (row: AskRow): Ask => ({ ...row, blocking: row.blocking === 1 });

  return {
    get: (id: LastCodeOpenDocketAskId) =>
      sql<AskRow>`SELECT ${askFields} FROM ${asks} a WHERE a.id = ${id}`.pipe(
        Effect.map((rows) => (rows[0] === undefined ? undefined : decodeAsk(rows[0]))),
      ),
    listOpen: (threadId: ThreadId) =>
      sql<AskRow>`
        SELECT ${askFields} FROM ${asks} a
        WHERE a.thread_id = ${threadId} AND a.state IN ${openStates}
        ORDER BY a.created_at, a.id
      `.pipe(Effect.map((rows) => rows.map(decodeAsk))),
    snapshot: (threadId: ThreadId) =>
      sql<AskRow & { readonly lastChange: string | null }>`
        WITH latest AS (
          SELECT MAX(updated_at) AS "lastChange" FROM ${asks} WHERE thread_id = ${threadId}
        )
        SELECT latest."lastChange", ${askFields}
        FROM latest LEFT JOIN ${asks} a
          ON a.thread_id = ${threadId} AND a.state IN ${openStates}
        ORDER BY a.created_at, a.id
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.map((rows) => ({
          lastChange: rows[0]?.lastChange ?? null,
          asks: rows.flatMap((row) => (row.id === null ? [] : [decodeAsk(row)])),
        })),
      ),
    listClosed: (threadId: ThreadId) =>
      sql<AskRow & { readonly notificationFailed: number }>`
        SELECT ${askFields}, ${notificationFailed} AS "notificationFailed"
        FROM ${asks} a
        WHERE a.thread_id = ${threadId} AND a.state NOT IN ${openStates}
        ORDER BY a.updated_at DESC, a.id DESC LIMIT 50
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.map((rows) =>
          rows.map((row) => ({
            ...summary(decodeAsk(row)),
            notificationFailed: row.notificationFailed === 1,
          })),
        ),
      ),
    listing: (threadId: ThreadId) =>
      sql<
        AskRow & {
          readonly closedCount: number;
          readonly historyRevision: string;
          readonly revision: number;
          readonly failures: number;
          readonly notificationFailed: number;
        }
      >`
        WITH thread_asks AS (
          SELECT id, state, version FROM ${asks} WHERE thread_id = ${threadId}
        ), counts AS (
          SELECT COUNT(*) FILTER (WHERE state NOT IN ${openStates}) AS "closedCount",
            COALESCE(SUM(version), 0) AS versions
          FROM thread_asks
        ), failures AS (
          SELECT COUNT(*) AS count FROM thread_asks a WHERE ${notificationFailed}
        ), settlements AS (
          SELECT COUNT(*) AS count FROM thread_asks a JOIN ${changes} c ON c.ask_id = a.id
          WHERE c.notification IN ('sent', 'not-delivered')
        )
        SELECT counts."closedCount", counts.versions AS revision,
          counts.versions || ':' || settlements.count AS "historyRevision",
          failures.count AS failures,
          ${askFields}, ${notificationFailed} AS "notificationFailed"
        FROM counts CROSS JOIN failures CROSS JOIN settlements
        LEFT JOIN ${asks} a
          ON a.thread_id = ${threadId} AND a.state IN ${openStates}
        ORDER BY a.created_at, a.id
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.map((rows) => ({
          closedCount: rows[0]?.closedCount ?? 0,
          revision: rows[0]?.revision ?? 0,
          historyRevision: rows[0]?.historyRevision ?? "0:0",
          hasUndeliveredNotice: (rows[0]?.failures ?? 0) > 0,
          asks: rows.flatMap((row) =>
            row.id === null
              ? []
              : [
                  {
                    ...summary(decodeAsk(row)),
                    notificationFailed: row.notificationFailed === 1,
                  },
                ],
          ),
        })),
      ),
    insert: (ask: Ask) => sql`
      INSERT INTO ${asks}
        (id, thread_id, run_id, version, state, title, detail, unblocks, as_stated, detected_text,
         blocking, source, created_at, updated_at)
      VALUES (
        ${ask.id}, ${ask.threadId}, ${ask.runId}, ${ask.version}, ${ask.state}, ${ask.title},
        ${ask.detail}, ${ask.unblocks}, ${ask.asStated}, ${ask.detectedText}, ${Number(ask.blocking)},
        ${ask.source}, ${ask.createdAt}, ${ask.updatedAt}
      )
    `,
    update: (ask: Ask) => sql`
      UPDATE ${asks}
      SET version = ${ask.version}, state = ${ask.state}, title = ${ask.title},
        detail = ${ask.detail}, unblocks = ${ask.unblocks}, as_stated = ${ask.asStated},
        blocking = ${Number(ask.blocking)}, updated_at = ${ask.updatedAt}
      WHERE id = ${ask.id}
    `,
    record: (change: Change) => sql`
      INSERT INTO ${changes}
        (ask_id, version, actor, kind, previous_state, message_id, note, created_at,
         notification, notification_text, delivery, corrects_version)
      VALUES (
        ${change.askId}, ${change.version}, ${change.actor}, ${change.kind}, ${change.previousState},
        ${change.messageId}, ${change.note}, ${change.createdAt}, ${change.notification},
        ${change.notificationText}, ${change.delivery}, ${change.correctsVersion}
      )
    `,
    changes: (id: LastCodeOpenDocketAskId) =>
      sql<Change>`SELECT ${changeFields} FROM ${changes} WHERE ask_id = ${id} ORDER BY version`,
    change: (id: LastCodeOpenDocketAskId, version: number) =>
      sql<Change>`
        SELECT ${changeFields} FROM ${changes} WHERE ask_id = ${id} AND version = ${version}
      `.pipe(Effect.map((rows) => rows[0])),
    noticeIds: (threadId?: ThreadId) =>
      sql<{ id: LastCodeOpenDocketAskId }>`
        SELECT DISTINCT c.ask_id AS id FROM ${changes} c JOIN ${asks} a ON a.id = c.ask_id
        WHERE c.notification = 'owed' ${threadId === undefined ? sql`` : sql`AND a.thread_id = ${threadId}`}
      `.pipe(NodeSqliteClient.readOnly),
    owed: (id: LastCodeOpenDocketAskId) =>
      sql<Change>`
        SELECT ${changeFields} FROM ${changes}
        WHERE ask_id = ${id} AND notification = 'owed' ORDER BY version
      `.pipe(NodeSqliteClient.readOnly),
    finishNotice: (change: Change, delivery: Delivery | null) => sql`
      UPDATE ${changes}
      SET notification = ${delivery === null ? "not-delivered" : "sent"}, delivery = ${delivery}
      WHERE ask_id = ${change.askId} AND version = ${change.version} AND notification = 'owed'
    `,
    clearNotice: (change: Change) => sql`
      UPDATE ${changes} SET notification = NULL
      WHERE ask_id = ${change.askId} AND version = ${change.version} AND notification = 'owed'
    `,
    detectorMatches: (threadId: ThreadId) =>
      sql<{ title: string; asStated: string | null; detectedText: string | null }>`
        SELECT title, as_stated AS "asStated", detected_text AS "detectedText"
        FROM ${asks} WHERE thread_id = ${threadId}
      `,
    deleteThread: (threadId: ThreadId) => sql`DELETE FROM ${asks} WHERE thread_id = ${threadId}`,
    cleanupDeleted: sql`
      DELETE FROM ${asks}
      WHERE EXISTS (
        SELECT 1 FROM orchestration_v2_projection_threads t
        WHERE t.thread_id = ${asks}.thread_id AND t.deleted_at IS NOT NULL
      )
    `,
  };
};
