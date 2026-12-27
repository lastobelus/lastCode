import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE lastcode_open_docket_asks (
      id TEXT PRIMARY KEY NOT NULL,
      thread_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      state TEXT NOT NULL,
      title TEXT NOT NULL,
      detail TEXT NOT NULL,
      unblocks TEXT,
      as_stated TEXT,
      detected_text TEXT,
      blocking INTEGER NOT NULL,
      source TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX lastcode_open_docket_asks_thread_state
    ON lastcode_open_docket_asks(thread_id, state, updated_at)
  `;
  yield* sql`
    CREATE TABLE lastcode_open_docket_changes (
      ask_id TEXT NOT NULL REFERENCES lastcode_open_docket_asks(id) ON DELETE CASCADE,
      version INTEGER NOT NULL,
      actor TEXT NOT NULL,
      kind TEXT NOT NULL,
      previous_state TEXT,
      message_id TEXT,
      note TEXT,
      created_at TEXT NOT NULL,
      notification TEXT,
      notification_text TEXT,
      delivery TEXT,
      corrects_version INTEGER,
      PRIMARY KEY(ask_id, version)
    )
  `;
  yield* sql`
    CREATE INDEX lastcode_open_docket_owed
    ON lastcode_open_docket_changes(ask_id, version) WHERE notification = 'owed'
  `;
});
