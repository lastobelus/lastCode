import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE owner_restarts (
      id TEXT PRIMARY KEY,
      source_thread_id TEXT NOT NULL,
      target_thread_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      title TEXT NOT NULL,
      prompt TEXT NOT NULL,
      launch_json TEXT NOT NULL,
      required_instances_json TEXT NOT NULL,
      requested_at_ms INTEGER NOT NULL,
      approved_revision INTEGER,
      generation INTEGER NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('waiting', 'approved', 'cancelled', 'launched', 'failed'))
    )
  `;
  yield* sql`
    CREATE UNIQUE INDEX owner_restarts_pending_thread
    ON owner_restarts(source_thread_id) WHERE state IN ('waiting', 'approved')
  `;
});
