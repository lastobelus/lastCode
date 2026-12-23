import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_provider_threads_owed_results_idx
    ON orchestration_v2_projection_provider_threads(thread_id)
    WHERE CASE WHEN json_valid(payload_json)
      THEN json_array_length(payload_json, '$.owedBackgroundResults') > 0
      ELSE 0 END
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_threads_recovery_claim_idx
    ON orchestration_v2_projection_threads(thread_id)
    WHERE CASE WHEN json_valid(payload_json)
      THEN json_extract(payload_json, '$.recovery.status') IN ('suspect', 'stale', 'recovering')
        OR json_extract(payload_json, '$.emptyWorkspacePreparationClaim') IS NOT NULL
      ELSE 0 END
  `;
});
