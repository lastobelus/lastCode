import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE lastcode_thread_launch_cancellations (
      thread_id TEXT PRIMARY KEY NOT NULL,
      command_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      environment_id TEXT NOT NULL
    )
  `;
  // Every creation route appends this event before projecting the thread or enqueueing work.
  yield* sql`
    CREATE TRIGGER lastcode_thread_launch_cancellation_guard
    BEFORE INSERT ON orchestration_events
    WHEN NEW.aggregate_kind = 'thread' AND NEW.event_type = 'thread.created'
      AND EXISTS (
        SELECT 1 FROM lastcode_thread_launch_cancellations WHERE thread_id = NEW.stream_id
      )
    BEGIN
      SELECT RAISE(ABORT, 'Thread launch was cancelled.');
    END
  `;
});
