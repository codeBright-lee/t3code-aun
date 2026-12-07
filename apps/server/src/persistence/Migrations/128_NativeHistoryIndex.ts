import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_turn_items_native_history_idx
    ON orchestration_v2_projection_turn_items(thread_id, ordinal / 1000000)
    WHERE run_id IS NULL AND provider_thread_id IS NOT NULL
      AND json_valid(payload_json)
      AND json_extract(payload_json, '$.nativeItemRef') IS NOT NULL
  `;
});
