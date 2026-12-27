import { reconcileAuthorityFence, verifyAuthorityFence } from "../threadReadAuthority/Schema.ts";
import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import {
  BUILD_MIGRATION_HEAD,
  checkMigrations,
  migrationManifest,
  runMigrations,
} from "./Migrations.ts";
import {
  isLegacyLastCodeMigrationHistory,
  unrecognizedLegacyLastCodeMigration,
} from "./LegacyMigrationHistories.ts";
import { legacyUpstreamMigrationEntries } from "./LegacyUpstreamMigrations.ts";
import {
  lastcodeMigrationEntries,
  lastcodeMigrationManifest,
  runLastCodeMigrations,
} from "./LastCodeMigrations.ts";
import { reconcileV2PreviewMigration } from "./reconcileV2PreviewMigration.ts";

export class MigrationHistoryError extends Schema.TaggedError<MigrationHistoryError>()(
  "MigrationHistoryError",
  { message: Schema.String },
) {}

const invalid = (detail: string) =>
  new MigrationHistoryError({
    message: `Database migration history cannot be converted safely: ${detail}. Restore a database backup or contact support with the migration ledger and schema; do not delete migration records.`,
  });

type LedgerRow = {
  readonly migration_id: number;
  readonly name: string;
  readonly created_at: string;
};

// These migrations change data, so a recorded identity must never be replayed.
const dataMigrations = new Set([
  "ClearAutomaticProjectModelDefaults",
  "RepairAutomaticSettlementTimestamps",
  "ProjectionThreadAnnotation",
  "UpdateDrain",
  "UpdateDrainClaim",
  "ProjectionTurnRequestCorrelations",
]);

const verifyLedger = Effect.fn("verifyMigrationLedger")(function* (
  table: string,
  manifest: ReadonlyArray<readonly [number, string]>,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows =
    yield* sql<LedgerRow>`SELECT migration_id, name, created_at FROM ${sql(table)} ORDER BY migration_id`;
  for (const [index, row] of rows.entries()) {
    if (manifest[index]?.[0] !== row.migration_id || manifest[index]?.[1] !== row.name) {
      return yield* invalid(
        `${table} contains an unknown or non-contiguous identity ${row.migration_id}_${row.name}`,
      );
    }
  }
  return rows;
});

const convertLegacyHistory = Effect.fn("convertLegacyMigrationHistory")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql<{
    name: string;
    sql: string;
  }>`SELECT name, sql FROM sqlite_master WHERE type = 'table'`;
  const hasTable = (name: string) => tables.some((table) => table.name === name);
  if (!hasTable("effect_sql_migrations")) {
    if (
      hasTable("lastcode_sql_migrations") ||
      hasTable("lastcode_legacy_sql_migrations") ||
      hasTable("projection_threads")
    ) {
      return yield* invalid("the upstream ledger is missing");
    }
    return;
  }
  if (hasTable("lastcode_sql_migrations")) {
    yield* verifyLedger("effect_sql_migrations", migrationManifest);
    yield* verifyLedger("lastcode_sql_migrations", lastcodeMigrationManifest);
    return;
  }
  if (hasTable("lastcode_legacy_sql_migrations")) {
    return yield* invalid("a legacy archive exists without the LastCode ledger");
  }
  const rows =
    yield* sql<LedgerRow>`SELECT migration_id, name, created_at FROM effect_sql_migrations ORDER BY migration_id`;
  const isUpstream = rows.every(
    (row, index) =>
      migrationManifest[index]?.[0] === row.migration_id &&
      migrationManifest[index]?.[1] === row.name,
  );
  if (isUpstream) {
    const downstreamColumns = yield* sql<{
      name: string;
    }>`SELECT name FROM pragma_table_info('projection_threads')
      WHERE name IN ('annotation_json', 'latest_user_message_id', 'worktree_cleanup_json', 'persistent', 'attention_json')
      UNION ALL SELECT name FROM pragma_table_info('projection_thread_messages') WHERE name = 'source_thread_id'`;
    if (
      downstreamColumns.length > 0 ||
      hasTable("update_drain_events") ||
      hasTable("update_drain_command_receipts") ||
      hasTable("projection_turn_request_correlations") ||
      hasTable("projection_turn_assistant_finalizations")
    ) {
      return yield* invalid(
        "LastCode schema exists without its migration ledger or a recognized mixed history",
      );
    }
    return;
  }

  const unrecognized = unrecognizedLegacyLastCodeMigration(
    rows.map(({ migration_id, name }) => ({ id: migration_id, name })),
  );
  if (unrecognized !== undefined) {
    return yield* invalid(`unrecognized identity ${unrecognized.id}_${unrecognized.name}`);
  }
  const completed = new Set(rows.map((row) => row.name));
  const columns = new Map<string, Set<string>>();
  for (const table of ["projection_threads", "projection_projects", "projection_thread_messages"]) {
    const info = yield* sql<{ name: string }>`SELECT name FROM pragma_table_info(${table})`;
    columns.set(table, new Set(info.map((column) => column.name)));
  }
  for (const [table, expected] of [
    [
      "projection_threads",
      {
        annotation_json: "TEXT",
        latest_user_message_id: "TEXT",
        worktree_cleanup_json: "TEXT",
        linked_pull_request_json: "TEXT",
        unsettled_at: "TEXT",
        persistent: "INTEGER",
        attention_json: "TEXT",
        branch_pull_request_json: "TEXT",
        active_order_key: "TEXT",
      },
    ],
    ["projection_projects", { project_icon_json: "TEXT", auto_pull: "INTEGER" }],
    ["projection_thread_messages", { source_thread_id: "TEXT" }],
  ] as const) {
    const info = yield* sql<{
      name: string;
      type: string;
    }>`SELECT name, type FROM pragma_table_info(${table})`;
    for (const [column, type] of Object.entries(expected)) {
      const existing = info.find((entry) => entry.name === column);
      if (existing && existing.type.toUpperCase() !== type)
        return yield* invalid(`${table}.${column} has incompatible type ${existing.type}`);
    }
  }
  const hasColumn = (table: string, column: string) => columns.get(table)?.has(column) === true;
  if (completed.has("ProjectionThreadAnnotation")) {
    for (const column of ["annotation_json", "latest_user_message_id"]) {
      if (!hasColumn("projection_threads", column))
        return yield* invalid(`recorded annotation migration is missing ${column}`);
    }
  } else if (
    hasColumn("projection_threads", "annotation_json") ||
    hasColumn("projection_threads", "latest_user_message_id")
  ) {
    return yield* invalid("annotation columns exist without a recorded annotation migration");
  }
  for (const [name, required] of [
    ["UpdateDrain", ["update_drain_events", "update_drain_command_receipts"]],
    [
      "ProjectionTurnRequestCorrelations",
      ["projection_turn_request_correlations", "projection_turn_assistant_finalizations"],
    ],
  ] as const) {
    const present = required.filter(hasTable);
    if (
      (completed.has(name) && present.length !== required.length) ||
      (!completed.has(name) && present.length > 0)
    ) {
      return yield* invalid(`${name} tables disagree with the recorded history`);
    }
  }
  for (const [table, expected] of [
    [
      "update_drain_events",
      [
        "sequence",
        "event_id",
        "event_type",
        "command_id",
        "occurred_at",
        "request_id",
        "target_version",
        "status",
      ],
    ],
    [
      "update_drain_command_receipts",
      [
        "command_id",
        "command_type",
        "request_id",
        "target_version",
        "accepted_at",
        "result_sequence",
        "status",
        "error_reason",
        "error",
      ],
    ],
    [
      "projection_turn_request_correlations",
      ["thread_id", "message_id", "turn_id", "state", "requested_at", "resolved_at"],
    ],
    ["projection_turn_assistant_finalizations", ["thread_id", "turn_id", "finalized_at"]],
  ] as const) {
    if (!hasTable(table)) continue;
    const info = yield* sql<{ name: string }>`SELECT name FROM pragma_table_info(${table})`;
    for (const column of expected) {
      if (!info.some((entry) => entry.name === column))
        return yield* invalid(`${table} is missing ${column}`);
    }
  }
  if (completed.has("UpdateDrainClaim") && !completed.has("UpdateDrain"))
    return yield* invalid("drain claim has no drain migration");
  if (completed.has("UpdateDrain")) {
    const claims = [
      ["update_drain_events", "update-drain.claimed"],
      ["update_drain_command_receipts", "update-drain.claim"],
    ] as const;
    for (const [table, claim] of claims) {
      const supportsClaim =
        tables.find((entry) => entry.name === table)?.sql.includes(`'${claim}'`) === true;
      if (supportsClaim !== completed.has("UpdateDrainClaim"))
        return yield* invalid(`${table} claim constraint disagrees with the ledger`);
    }
  }

  // The immutable archive is also the conversion marker. All repairs, both
  // replacement ledgers and this archive commit together in the outer transaction.
  yield* sql`ALTER TABLE effect_sql_migrations RENAME TO lastcode_legacy_sql_migrations`;
  for (const table of ["effect_sql_migrations", "lastcode_sql_migrations"]) {
    yield* sql`CREATE TABLE ${sql(table)} (migration_id integer PRIMARY KEY NOT NULL, created_at datetime NOT NULL DEFAULT current_timestamp, name VARCHAR(255) NOT NULL)`;
  }
  // Reconcile only the LastCode migrations present when the ledgers split.
  // Later migrations run after upstream upgrades, so they can depend on V2 schema.
  const legacyLastcodeMigrations = lastcodeMigrationEntries.filter(([id]) => id <= 11);
  for (const [table, entries] of [
    ["effect_sql_migrations", legacyUpstreamMigrationEntries],
    ["lastcode_sql_migrations", legacyLastcodeMigrations],
  ] as const) {
    for (const [id, name, migration] of entries) {
      // IDs 1..41 never collided. Schema-only migrations are idempotent and
      // reconcile the actual columns, including the repair-58/branch-PR collision.
      const old = rows.find((row) => row.name === name);
      if (!(table === "effect_sql_migrations" && id < 42) && !(old && dataMigrations.has(name))) {
        yield* migration;
      }
      yield* sql`INSERT INTO ${sql(table)} (migration_id, name, created_at) VALUES (${id}, ${name}, COALESCE(${old?.created_at ?? null}, current_timestamp))`;
    }
  }
});

export class DatabaseSchemaMismatchError extends Schema.TaggedError<DatabaseSchemaMismatchError>()(
  "DatabaseSchemaMismatchError",
  { message: Schema.String },
) {}

/** Fails unless both ledgers record exactly this build's migrations, and never writes. */
export const verifyDatabaseMigrations = Effect.fn("verifyDatabaseMigrations")(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const [table, manifest] of [
    ["effect_sql_migrations", migrationManifest],
    ["lastcode_sql_migrations", lastcodeMigrationManifest],
  ] as const) {
    const mismatch = () =>
      new DatabaseSchemaMismatchError({
        message: `This build's migration history does not match ${table}. Only the server that owns this database migrates it; use that installation's own CLI.`,
      });
    const exists = yield* sql`SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ${table}`;
    if (exists.length === 0) return yield* mismatch();
    const rows = yield* verifyLedger(table, manifest).pipe(
      Effect.catchTags({ MigrationHistoryError: () => Effect.fail(mismatch()) }),
    );
    if (rows.length !== manifest.length) return yield* mismatch();
  }
});

export const checkDatabaseMigrations = Effect.fn("checkDatabaseMigrations")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const ledgers = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_schema WHERE type = 'table'
      AND name IN ('effect_sql_migrations', 'lastcode_sql_migrations')
  `;
  const hasLastCodeLedger = ledgers.some(({ name }) => name === "lastcode_sql_migrations");
  if (!hasLastCodeLedger && ledgers.some(({ name }) => name === "effect_sql_migrations")) {
    const recorded = yield* sql<{ readonly id: number; readonly name: string }>`
      SELECT migration_id AS id, name FROM effect_sql_migrations ORDER BY migration_id
    `;
    // The owner verifies the schema and converts a recognized mixed ledger under a lock.
    if (isLegacyLastCodeMigrationHistory(recorded)) return false;
  }
  const upstream = yield* checkMigrations();
  if (!hasLastCodeLedger) return false;
  if (upstream.latest === 0) return yield* invalid("the upstream ledger is missing");
  if (!upstream.preview) yield* verifyLedger("effect_sql_migrations", migrationManifest);
  const lastcode = yield* verifyLedger("lastcode_sql_migrations", lastcodeMigrationManifest);
  return (
    !upstream.preview &&
    upstream.latest === BUILD_MIGRATION_HEAD &&
    lastcode.length === lastcodeMigrationManifest.length
  );
});

// Closing a writer can checkpoint a WAL left by a crashed server, even without a single write.
export const checkDatabaseFile = Effect.fn("checkDatabaseFile")(function* (
  filename: string,
  options?: {
    readonly writerWorker?: boolean;
    readonly sqliteClientLayer?: typeof NodeSqliteClient.layer;
  },
) {
  const clientLayer = options?.sqliteClientLayer ?? NodeSqliteClient.layer;
  yield* checkDatabaseMigrations().pipe(
    Effect.provide(
      clientLayer({
        ...(options?.writerWorker === undefined ? {} : { writerWorker: options.writerWorker }),
        filename,
        readonly: true,
      }),
    ),
    Effect.catchTags({
      MigrationHistoryError: ({ message }) =>
        Effect.fail(new Migrator.MigrationError({ kind: "BadState", message })),
    }),
  );
});

/** Server and snapshot tools use this entrypoint; upstream keeps its own runner. */
export const runDatabaseMigrations = Effect.fn("runDatabaseMigrations")(function* (
  options: { readonly authorityFence?: "verify" | "repair" } = {},
) {
  const sql = yield* SqlClient.SqlClient;
  const previews = yield* sql.withTransaction(
    Effect.gen(function* () {
      const previews = yield* reconcileV2PreviewMigration();
      yield* convertLegacyHistory();
      return previews;
    }),
  );
  // Keep upstream's per-migration commits so an interrupted index build can resume.
  const upstream = yield* runMigrations();
  const lastcode = yield* sql.withTransaction(
    Effect.gen(function* () {
      const migrations = yield* runLastCodeMigrations();
      if (options.authorityFence === "verify") {
        if (!(yield* verifyAuthorityFence()))
          return yield* invalid("the thread read authority fence requires offline repair");
      } else yield* reconcileAuthorityFence();
      return migrations;
    }),
  );
  return [...previews, ...upstream, ...lastcode];
});
