import type { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import {
  type ClientActivityReportInput,
  type ClientKind,
  type OwnerActivityConfigureInput,
  OwnerActivityError,
  type OwnerActivitySnapshot,
  type OwnerActivityStatus,
} from "@t3tools/contracts/background";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as Scheduler from "../scheduling/Scheduler.ts";

const LEASE_TTL_MS = 45_000;
const QUIET_WINDOW_MS = 30 * 60_000;
const BUCKET_MS = 5 * 60_000;
const RETENTION_MS = 30 * 24 * 60 * 60_000;

interface StateRow {
  readonly enabled: number;
  readonly generation: number;
  readonly last_activity_ms: number | null;
  readonly uncertain_through_ms: number | null;
  readonly revision: number;
}

interface SourceRow {
  readonly instance_id: string;
  readonly client_id: string;
  readonly client_kind: ClientKind;
  readonly session_id: AuthSessionId;
  readonly connection_id: string | null;
  readonly boot_id: string;
  readonly generation: number;
  readonly sequence: number;
  readonly coverage_since_ms: number | null;
  readonly observed_ms: number;
}

export class OwnerActivity extends Context.Service<
  OwnerActivity,
  {
    readonly report: (
      sessionId: AuthSessionId,
      connectionId: string,
      input: ClientActivityReportInput,
    ) => Effect.Effect<void, OwnerActivityError>;
    readonly disconnect: (connectionId: string) => Effect.Effect<void, OwnerActivityError>;
    readonly collectionGeneration: () => Effect.Effect<number | null, OwnerActivityError>;
    readonly status: () => Effect.Effect<OwnerActivityStatus, OwnerActivityError>;
    readonly read: () => Effect.Effect<OwnerActivitySnapshot, OwnerActivityError>;
    readonly prune: () => Effect.Effect<void, OwnerActivityError>;
    readonly configure: (
      input: OwnerActivityConfigureInput,
    ) => Effect.Effect<OwnerActivitySnapshot, OwnerActivityError>;
    readonly canProceed: (
      requiredInstances: readonly string[],
      requestedAtMs: number,
      generation: number,
    ) => Effect.Effect<boolean, OwnerActivityError>;
  }
>()("t3/background/OwnerActivity") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const bootId = yield* random.uuidV4();

  // These queries share the enclosing operation's span and SQL transaction.
  const readState = Effect.fnUntraced(function* () {
    const [state] = yield* sql<StateRow>`
      SELECT enabled, generation, last_activity_ms, uncertain_through_ms, revision
      FROM owner_activity_state WHERE id = 1
    `;
    return yield* Effect.fromNullishOr(state);
  });

  const isFresh = (source: SourceRow, now: number) =>
    source.boot_id === bootId &&
    source.connection_id !== null &&
    source.observed_ms <= now &&
    source.observed_ms > now - LEASE_TTL_MS;

  const readCoverage = Effect.fnUntraced(function* (generation: number, now: number) {
    const sources = yield* sql<SourceRow>`
      SELECT * FROM owner_activity_sources
      WHERE generation = ${generation} AND boot_id = ${bootId} AND connection_id IS NOT NULL
        AND observed_ms > ${now - LEASE_TTL_MS} AND observed_ms <= ${now}
      ORDER BY instance_id
    `;
    return sources.map((source) => ({
      instanceId: source.instance_id,
      clientKind: source.client_kind,
      covered: source.coverage_since_ms !== null,
      coverageSinceMs: source.coverage_since_ms,
    }));
  });

  const readStatus = Effect.fnUntraced(function* (now: number) {
    const state = yield* readState();
    const enabled = state.enabled === 1;
    return {
      enabled,
      generation: state.generation,
      lastActivityMs: state.last_activity_ms,
      revision: state.revision,
      coverageUnknown:
        enabled && state.uncertain_through_ms !== null && state.uncertain_through_ms > now,
      instances: enabled ? yield* readCoverage(state.generation, now) : [],
    };
  });

  const readSnapshot = Effect.fnUntraced(function* (now: number) {
    const status = yield* readStatus(now);
    const buckets = yield* sql<{ readonly start_ms: number }>`
      SELECT start_ms FROM owner_activity_buckets WHERE start_ms >= ${now - RETENTION_MS}
      ORDER BY start_ms
    `;
    return {
      ...status,
      bucketStartsMs: buckets.map((bucket) => bucket.start_ms),
    };
  });

  const markUncertainThrough = (throughMs: number) =>
    sql`
      UPDATE owner_activity_state
      SET uncertain_through_ms = max(coalesce(uncertain_through_ms, ${throughMs}), ${throughMs})
      WHERE id = 1
    `;

  // An unobserved interval matters even when a different instance is named in a wait.
  const setUnknown = Effect.fnUntraced(function* (
    input: ClientActivityReportInput,
    now: number,
    unknown: boolean,
    unknownWhileHidden = input.ownerActivity?.coverageUnknownWhileHidden === true,
  ) {
    const foreground =
      input.appState === "active" || (input.visible && (input.focused || input.recentlyInteracted));
    if (unknown && (foreground || unknownWhileHidden)) {
      // A silent or disconnected source cannot attest to the interval it missed.
      // Use the lease expiration as a conservative end of that gap.
      yield* markUncertainThrough(now + LEASE_TTL_MS);
    }
  });

  // EventSink can call these reads inside its own transaction. Reuse that
  // connection and take a transaction only for a standalone multi-query read.
  const inReadTransaction = <A, E>(work: Effect.Effect<A, E>) =>
    Effect.serviceOption(sql.transactionService).pipe(
      Effect.flatMap((current) => (Option.isSome(current) ? work : sql.withTransaction(work))),
    );

  const report: OwnerActivity["Service"]["report"] = Effect.fn("OwnerActivity.report")(
    function* (sessionId, connectionId, input) {
      const state = yield* readState();
      if (state.enabled === 0) return;
      const now = yield* Clock.currentTimeMillis;
      const marker = input.ownerActivity;
      if (marker?.generation !== state.generation) {
        yield* sql`
          UPDATE owner_activity_sources SET connection_id = NULL, coverage_since_ms = NULL
          WHERE connection_id = ${connectionId} AND client_id = ${input.clientId}
            AND session_id = ${sessionId} AND boot_id = ${bootId}
        `;
        // A failed consent query can strip a known gap even when presence arrives.
        // Enrollment survives reconnects, unlike the connection's coverage lease.
        const [enrollment] = yield* sql`
          SELECT 1 FROM owner_activity_sources
          WHERE client_id = ${input.clientId} AND client_kind = ${input.clientKind}
            AND session_id = ${sessionId} AND generation = ${state.generation}
          LIMIT 1
        `;
        yield* setUnknown(input, now, true, enrollment !== undefined);
        return;
      }

      const [previous] = yield* sql<SourceRow>`
        SELECT * FROM owner_activity_sources WHERE instance_id = ${marker.instanceId}
      `;
      if (
        previous !== undefined &&
        previous.session_id !== sessionId &&
        previous.generation === state.generation &&
        isFresh(previous, now)
      ) {
        // A different authenticated session cannot claim a live instance.
        yield* setUnknown(input, now, true);
        return;
      }

      const previousSequence = previous?.generation === state.generation ? previous.sequence : 0;
      const regressed = marker.interactionSequence < previousSequence;
      const unknown =
        marker.coverageUnknown === true || marker.coverageUnknownWhileHidden === true || regressed;
      const continuous =
        previous !== undefined &&
        previous.session_id === sessionId &&
        previous.connection_id === connectionId &&
        previous.client_id === input.clientId &&
        previous.client_kind === input.clientKind &&
        previous.generation === state.generation &&
        isFresh(previous, now);
      const coverageSinceMs = unknown
        ? null
        : continuous
          ? (previous.coverage_since_ms ?? now)
          : now;

      // One reporter can replace its instance on an open socket. Its old
      // instance no longer covers the wait, even before the old lease expires.
      yield* sql`
        UPDATE owner_activity_sources SET connection_id = NULL, coverage_since_ms = NULL
        WHERE connection_id = ${connectionId} AND client_id = ${input.clientId}
          AND session_id = ${sessionId} AND boot_id = ${bootId}
          AND instance_id <> ${marker.instanceId}
      `;
      yield* sql`
        INSERT INTO owner_activity_sources (
          instance_id, client_id, client_kind, session_id, connection_id, boot_id, generation,
          sequence, coverage_since_ms, observed_ms
        )
        VALUES (
          ${marker.instanceId}, ${input.clientId}, ${input.clientKind}, ${sessionId},
          ${connectionId}, ${bootId}, ${state.generation}, ${marker.interactionSequence},
          ${coverageSinceMs}, ${now}
        )
        ON CONFLICT (instance_id) DO UPDATE SET
          client_id = excluded.client_id, client_kind = excluded.client_kind,
          session_id = excluded.session_id, connection_id = excluded.connection_id,
          boot_id = excluded.boot_id, generation = excluded.generation,
          sequence = ${Math.max(previousSequence, marker.interactionSequence)},
          coverage_since_ms = excluded.coverage_since_ms, observed_ms = excluded.observed_ms
      `;
      yield* setUnknown(input, now, unknown);

      if (marker.interactionSequence <= previousSequence) return;

      // A first positive marker may include input from before enrollment or
      // clear. It prevents a quiet-window decision without adding history.
      if (previous?.session_id !== sessionId || previous.generation !== state.generation) {
        yield* sql`
          UPDATE owner_activity_state
          SET uncertain_through_ms = max(coalesce(uncertain_through_ms, ${now}), ${now}),
              revision = revision + 1
          WHERE id = 1
        `;
      } else {
        yield* sql`
          UPDATE owner_activity_state
          SET last_activity_ms = max(coalesce(last_activity_ms, ${now}), ${now}),
              revision = revision + 1
          WHERE id = 1
        `;
        yield* sql`
          INSERT OR IGNORE INTO owner_activity_buckets (start_ms)
          VALUES (${Math.floor(now / BUCKET_MS) * BUCKET_MS})
        `;
      }
    },
    sql.withTransaction,
    Effect.mapError((cause) => new OwnerActivityError({ operation: "report", cause })),
  );

  const disconnect: OwnerActivity["Service"]["disconnect"] = Effect.fn("OwnerActivity.disconnect")(
    function* (connectionId) {
      yield* sql`
        UPDATE owner_activity_sources SET connection_id = NULL, coverage_since_ms = NULL
        WHERE connection_id = ${connectionId} AND boot_id = ${bootId}
      `;
    },
    sql.withTransaction,
    Effect.mapError((cause) => new OwnerActivityError({ operation: "disconnect", cause })),
  );

  const collectionGeneration: OwnerActivity["Service"]["collectionGeneration"] = Effect.fn(
    "OwnerActivity.collectionGeneration",
  )(
    function* () {
      const [state] = yield* sql<Pick<StateRow, "enabled" | "generation">>`
          SELECT enabled, generation FROM owner_activity_state WHERE id = 1
        `;
      return state?.enabled === 1 ? state.generation : null;
    },
    Effect.mapError(
      (cause) => new OwnerActivityError({ operation: "collectionGeneration", cause }),
    ),
  );

  const status: OwnerActivity["Service"]["status"] = Effect.fn("OwnerActivity.status")(
    function* () {
      return yield* readStatus(yield* Clock.currentTimeMillis);
    },
    inReadTransaction,
    Effect.mapError((cause) => new OwnerActivityError({ operation: "status", cause })),
  );

  const read: OwnerActivity["Service"]["read"] = Effect.fn("OwnerActivity.read")(
    function* () {
      return yield* readSnapshot(yield* Clock.currentTimeMillis);
    },
    inReadTransaction,
    Effect.mapError((cause) => new OwnerActivityError({ operation: "read", cause })),
  );

  const prune: OwnerActivity["Service"]["prune"] = Effect.fn("OwnerActivity.prune")(
    function* () {
      const now = yield* Clock.currentTimeMillis;
      yield* sql`DELETE FROM owner_activity_buckets WHERE start_ms < ${now - RETENTION_MS}`;
      yield* sql`
        DELETE FROM owner_activity_sources
        WHERE observed_ms < ${now - RETENTION_MS} AND (connection_id IS NULL OR boot_id <> ${bootId})
      `;
    },
    sql.withTransaction,
    Effect.mapError((cause) => new OwnerActivityError({ operation: "prune", cause })),
  );

  const configure: OwnerActivity["Service"]["configure"] = Effect.fn("OwnerActivity.configure")(
    function* ({ action }) {
      const now = yield* Clock.currentTimeMillis;
      const state = yield* readState();
      const clear = action === "clear";
      const enabled = clear ? state.enabled : Number(action === "enable");
      if (clear || enabled !== state.enabled) {
        yield* sql`
          UPDATE owner_activity_state
          SET enabled = ${enabled}, generation = generation + 1,
              last_activity_ms = ${clear ? null : state.last_activity_ms},
              uncertain_through_ms = NULL, revision = revision + 1
          WHERE id = 1
        `;
      }
      if (clear || enabled === 0) {
        yield* sql`
          UPDATE owner_restarts SET state = 'cancelled', prompt = '', launch_json = ''
          WHERE state IN ('waiting', 'approved')
        `;
      }
      if (clear) {
        yield* sql`DELETE FROM owner_activity_buckets`;
        yield* sql`DELETE FROM owner_activity_sources`;
      }
      return yield* readSnapshot(now);
    },
    sql.withTransaction,
    Effect.mapError((cause) => new OwnerActivityError({ operation: "configure", cause })),
  );

  const canProceed: OwnerActivity["Service"]["canProceed"] = Effect.fn("OwnerActivity.canProceed")(
    function* (requiredInstances, requestedAtMs, generation) {
      const now = yield* Clock.currentTimeMillis;
      const cutoff = now - QUIET_WINDOW_MS;
      const state = yield* readState();
      if (
        state.enabled === 0 ||
        state.generation !== generation ||
        requiredInstances.length === 0 ||
        !Number.isFinite(requestedAtMs) ||
        requestedAtMs > cutoff ||
        (state.last_activity_ms !== null && state.last_activity_ms > cutoff) ||
        (state.uncertain_through_ms !== null && state.uncertain_through_ms > cutoff)
      ) {
        return false;
      }
      const instances = yield* readCoverage(generation, now);
      const coveredInstances = new Set(
        instances
          .filter(({ coverageSinceMs }) => coverageSinceMs !== null && coverageSinceMs <= cutoff)
          .map(({ instanceId }) => instanceId),
      );
      return requiredInstances.every((instanceId) => coveredInstances.has(instanceId));
    },
    inReadTransaction,
    Effect.mapError((cause) => new OwnerActivityError({ operation: "canProceed", cause })),
  );

  return OwnerActivity.of({
    report,
    disconnect,
    collectionGeneration,
    status,
    read,
    prune,
    configure,
    canProceed,
  });
});

export const layer = Layer.effect(OwnerActivity, make);

export const layerRetention = Layer.effectDiscard(
  Effect.gen(function* () {
    const activity = yield* OwnerActivity;
    const scheduler = yield* Scheduler.Scheduler;
    const prune = yield* activity.prune().pipe(
      Effect.tapError((error) => Effect.logWarning(error.message)),
      Effect.cachedWithTTL((exit) => (Exit.isSuccess(exit) ? "1 hour" : "1 minute")),
    );
    yield* scheduler.register("owner-activity-retention", prune.pipe(Effect.ignore), {
      runWhilePaused: true,
    });
  }),
);
