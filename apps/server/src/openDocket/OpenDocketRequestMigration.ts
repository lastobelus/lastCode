import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE lastcode_open_docket_asks ADD COLUMN request_link TEXT`;
  yield* sql`ALTER TABLE lastcode_open_docket_changes ADD COLUMN request_answers TEXT`;
  yield* sql`
    CREATE INDEX lastcode_open_docket_request_target
    ON lastcode_open_docket_asks(json_extract(request_link, '$.threadId'))
    WHERE request_link IS NOT NULL AND state IN ('draft', 'ready', 'waiting')
  `;
});
