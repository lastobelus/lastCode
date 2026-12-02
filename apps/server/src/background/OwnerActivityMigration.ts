import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE owner_activity_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      enabled INTEGER NOT NULL,
      generation INTEGER NOT NULL,
      last_activity_ms INTEGER,
      uncertain_through_ms INTEGER,
      revision INTEGER NOT NULL
    )
  `;
  yield* sql`
    INSERT INTO owner_activity_state (id, enabled, generation, revision) VALUES (1, 0, 0, 0)
  `;
  yield* sql`
    CREATE TABLE owner_activity_sources (
      instance_id TEXT PRIMARY KEY,
      client_id TEXT NOT NULL,
      client_kind TEXT NOT NULL,
      session_id TEXT NOT NULL,
      connection_id TEXT,
      boot_id TEXT NOT NULL,
      generation INTEGER NOT NULL,
      sequence INTEGER NOT NULL,
      coverage_since_ms INTEGER,
      observed_ms INTEGER NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX owner_activity_sources_connection
    ON owner_activity_sources (connection_id, client_id)
  `;
  yield* sql`
    CREATE TABLE owner_activity_buckets (
      start_ms INTEGER PRIMARY KEY
    )
  `;
});
