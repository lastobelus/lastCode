import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import type { ClientActivityReportInput, OwnerActivityError } from "@t3tools/contracts/background";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import migration from "./OwnerActivityMigration.ts";
import ownerRestartsMigration from "./OwnerRestartsMigration.ts";
import * as OwnerActivity from "./OwnerActivity.ts";

const SESSION = AuthSessionId.make("owner-session");
const OTHER_SESSION = AuthSessionId.make("other-owner-session");
const MINUTE_MS = 60_000;
const START_MS = 300_000;
const databaseLayer = Layer.merge(
  Layer.effectDiscard(migration.pipe(Effect.andThen(ownerRestartsMigration))).pipe(
    Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
  ),
  NodeCrypto.layer,
);
const testLayer = OwnerActivity.layer.pipe(Layer.provideMerge(databaseLayer));

function heartbeat(
  instanceId: string,
  interactionSequence: number,
  coverageUnknown = false,
  generation = 1,
): ClientActivityReportInput {
  return {
    clientId: instanceId,
    clientKind: "web",
    visible: true,
    focused: true,
    recentlyInteracted: true,
    scopes: [],
    ttlMs: 120_000,
    // Client time and client TTL play no part in the owner's quiet window.
    observedAt: DateTime.makeUnsafe(0),
    ownerActivity: { instanceId, generation, interactionSequence, coverageUnknown },
  };
}

const advanceWithHeartbeats = Effect.fnUntraced(function* (
  durationMs: number,
  report: Effect.Effect<void, OwnerActivityError>,
) {
  for (let elapsedMs = 0; elapsedMs < durationMs; elapsedMs += 25_000) {
    yield* TestClock.adjust(Math.min(25_000, durationMs - elapsedMs));
    yield* report;
  }
});

it.effect(
  "starts off and records only fresh sequence advances in coalesced server-time buckets",
  () =>
    Effect.gen(function* () {
      const activity = yield* OwnerActivity.OwnerActivity;
      yield* TestClock.setTime(START_MS);
      expect(yield* activity.collectionGeneration()).toBeNull();
      yield* activity.report(SESSION, "connection-a", heartbeat("a", 5));
      expect(yield* activity.read()).toMatchObject({
        lastActivityMs: null,
        revision: 0,
        instances: [],
        bucketStartsMs: [],
      });
      const enabled = yield* activity.configure({ action: "enable" });
      yield* activity.report(SESSION, "connection-a", heartbeat("a", 0));
      yield* activity.report(SESSION, "connection-a", heartbeat("a", 0));
      expect((yield* activity.read()).lastActivityMs).toBeNull();
      yield* TestClock.adjust(25_000);
      yield* activity.report(SESSION, "connection-a", heartbeat("a", 1));
      yield* activity.report(SESSION, "connection-b", heartbeat("b", 0));
      yield* TestClock.adjust(500);
      yield* activity.report(SESSION, "connection-b", heartbeat("b", 1));
      const current = yield* activity.read();
      expect(current).toEqual({
        enabled: true,
        generation: enabled.generation,
        lastActivityMs: START_MS + 25_500,
        revision: enabled.revision + 2,
        coverageUnknown: false,
        instances: [
          { instanceId: "a", clientKind: "web", covered: true, coverageSinceMs: START_MS },
          { instanceId: "b", clientKind: "web", covered: true, coverageSinceMs: START_MS + 25_000 },
        ],
        bucketStartsMs: [START_MS],
      });
      const { bucketStartsMs: _buckets, ...status } = current;
      expect(yield* activity.collectionGeneration()).toBe(enabled.generation);
      expect(yield* activity.status()).toEqual(status);
      const disabled = yield* activity.configure({ action: "disable" });
      expect(disabled).toMatchObject({
        enabled: false,
        lastActivityMs: current.lastActivityMs,
        bucketStartsMs: [START_MS],
      });
      expect(disabled.generation).toBeGreaterThan(enabled.generation);
      yield* activity.report(SESSION, "connection-a", heartbeat("a", 7));
      const reenabled = yield* activity.configure({ action: "enable" });
      yield* activity.report(SESSION, "connection-a", heartbeat("a", 7));
      expect((yield* activity.read()).lastActivityMs).toBe(current.lastActivityMs);
      expect(yield* activity.canProceed(["a"], 0, enabled.generation)).toBe(false);
      expect(reenabled.generation).toBeGreaterThan(disabled.generation);
    }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "requires every named participant and restarts continuous coverage on connection changes",
  () =>
    Effect.gen(function* () {
      const activity = yield* OwnerActivity.OwnerActivity;
      yield* TestClock.setTime(START_MS);
      const { generation } = yield* activity.configure({ action: "enable" });
      const reportA = activity.report(SESSION, "connection-a", heartbeat("a", 0));
      const reportB = activity.report(SESSION, "connection-b", heartbeat("b", 0));
      const canProceed = activity.canProceed(["a", "b"], START_MS, generation);
      yield* reportA;
      yield* advanceWithHeartbeats(29 * MINUTE_MS, reportA);
      expect(yield* activity.canProceed(["a"], START_MS, generation)).toBe(false);
      yield* advanceWithHeartbeats(MINUTE_MS, reportA);
      expect(yield* activity.canProceed(["a"], START_MS, generation)).toBe(true);
      expect(yield* activity.canProceed(["a"], START_MS + 1, generation)).toBe(false);
      expect(yield* activity.canProceed([], START_MS, generation)).toBe(false);
      expect(yield* canProceed).toBe(false);

      yield* reportB;
      yield* advanceWithHeartbeats(30 * MINUTE_MS, reportA.pipe(Effect.andThen(reportB)));
      expect(yield* canProceed).toBe(true);
      yield* activity.disconnect("connection-a");
      expect(yield* canProceed).toBe(false);
      expect((yield* activity.read()).instances.map(({ instanceId }) => instanceId)).toEqual(["b"]);
      const reconnectAt = yield* Clock.currentTimeMillis;
      const reconnected = activity.report(SESSION, "connection-a2", heartbeat("a", 0));
      yield* reconnected;
      yield* activity.disconnect("connection-a");
      expect((yield* activity.read()).instances[0]).toMatchObject({
        covered: true,
        coverageSinceMs: reconnectAt,
      });

      const both = reconnected.pipe(Effect.andThen(reportB));
      yield* advanceWithHeartbeats(30 * MINUTE_MS - 1, both);
      expect(yield* canProceed).toBe(false);
      yield* advanceWithHeartbeats(1, both);
      expect(yield* canProceed).toBe(true);

      yield* TestClock.adjust(45_000);
      expect(yield* canProceed).toBe(false);
      expect((yield* activity.read()).instances).toEqual([]);
      yield* both;
      expect(yield* canProceed).toBe(false);
      expect((yield* activity.read()).instances[0]?.coverageSinceMs).toBe(
        reconnectAt + 30 * MINUTE_MS + 45_000,
      );
    }).pipe(Effect.provide(testLayer)),
);

it.effect("treats unknown coverage and active legacy sessions as gaps", () =>
  Effect.gen(function* () {
    const activity = yield* OwnerActivity.OwnerActivity;
    yield* TestClock.setTime(START_MS);
    const { generation } = yield* activity.configure({ action: "enable" });
    const report = activity.report(SESSION, "connection-a", heartbeat("a", 0));
    const canProceed = activity.canProceed(["a"], START_MS, generation);
    yield* report;
    yield* advanceWithHeartbeats(30 * MINUTE_MS, report);
    expect(yield* canProceed).toBe(true);

    const { ownerActivity: _marker, ...legacy } = heartbeat("legacy", 0);
    yield* activity.report(OTHER_SESSION, "legacy-connection", legacy);
    expect((yield* activity.read()).coverageUnknown).toBe(true);
    expect(yield* canProceed).toBe(false);
    yield* advanceWithHeartbeats(45_000, report);
    expect((yield* activity.read()).coverageUnknown).toBe(false);
    expect(yield* canProceed).toBe(false);
    yield* advanceWithHeartbeats(30 * MINUTE_MS - 1, report);
    expect(yield* canProceed).toBe(false);
    yield* advanceWithHeartbeats(1, report);
    expect(yield* canProceed).toBe(true);

    yield* activity.report(SESSION, "connection-a", heartbeat("a", 0, true));
    expect((yield* activity.read()).instances[0]).toMatchObject({
      covered: false,
      coverageSinceMs: null,
    });
    expect(yield* canProceed).toBe(false);
    yield* report;
    expect(yield* canProceed).toBe(false);
    expect((yield* activity.read()).lastActivityMs).toBeNull();
    yield* advanceWithHeartbeats(30 * MINUTE_MS + 45_000, report);
    expect(yield* canProceed).toBe(true);

    const { ownerActivity: _current, ...missingMarker } = heartbeat("a", 0);
    yield* activity.report(SESSION, "connection-a", {
      ...missingMarker,
      visible: false,
      focused: false,
    });
    expect((yield* activity.read()).coverageUnknown).toBe(true);
    expect(yield* canProceed).toBe(false);
    yield* report;
    expect(yield* canProceed).toBe(false);
  }).pipe(Effect.provide(testLayer)),
);

it.effect.each(["mobile", "desktop-renderer", "web"] as const)(
  "holds a desktop-only wait when an enrolled %s reconnects and reports without a marker",
  (clientKind) =>
    Effect.gen(function* () {
      const activity = yield* OwnerActivity.OwnerActivity;
      yield* TestClock.setTime(START_MS);
      const { generation } = yield* activity.configure({ action: "enable" });
      const desktopReport = activity.report(SESSION, "desktop-connection", {
        ...heartbeat("desktop", 0),
        clientKind: "desktop-renderer",
      });
      const canProceed = activity.canProceed(["desktop"], START_MS, generation);
      yield* desktopReport;
      yield* advanceWithHeartbeats(30 * MINUTE_MS, desktopReport);
      expect(yield* canProceed).toBe(true);

      const { ownerActivity: marker, ...presence } = heartbeat("other", 0, true);
      const hiddenClient = {
        ...presence,
        clientKind,
        visible: false,
        focused: false,
        recentlyInteracted: false,
        appState: "background",
      } as const;
      yield* activity.report(OTHER_SESSION, "other-connection", hiddenClient);
      expect(yield* canProceed).toBe(true);

      yield* activity.report(OTHER_SESSION, "other-connection", {
        ...hiddenClient,
        ownerActivity: marker!,
      });
      expect(yield* canProceed).toBe(true);

      yield* activity.disconnect("other-connection");
      // The presence request succeeds on a replacement connection after the consent probe times out.
      yield* activity.report(OTHER_SESSION, "replacement-connection", hiddenClient);
      expect((yield* activity.status()).coverageUnknown).toBe(true);
      expect(yield* canProceed).toBe(false);
      yield* advanceWithHeartbeats(30 * MINUTE_MS + 44_999, desktopReport);
      expect(yield* canProceed).toBe(false);
      yield* advanceWithHeartbeats(1, desktopReport);
      expect(yield* canProceed).toBe(true);
    }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "holds quiet waits for detached desktop uncertainty while the main window is hidden",
  () =>
    Effect.gen(function* () {
      const activity = yield* OwnerActivity.OwnerActivity;
      yield* TestClock.setTime(START_MS);
      const { generation } = yield* activity.configure({ action: "enable" });
      const report = activity.report(SESSION, "connection-a", heartbeat("a", 0));
      const canProceed = activity.canProceed(["a"], START_MS, generation);
      yield* report;
      yield* advanceWithHeartbeats(30 * MINUTE_MS, report);
      expect(yield* canProceed).toBe(true);

      const hiddenDesktop = {
        ...heartbeat("desktop", 0, true),
        clientKind: "desktop-renderer",
        visible: false,
        focused: false,
        recentlyInteracted: false,
      } as const;
      yield* activity.report(SESSION, "desktop-connection", hiddenDesktop);
      expect((yield* activity.status()).coverageUnknown).toBe(false);
      expect(yield* canProceed).toBe(true);

      yield* activity.report(SESSION, "desktop-connection", {
        ...hiddenDesktop,
        ownerActivity: {
          instanceId: "desktop",
          generation,
          interactionSequence: 0,
          coverageUnknownWhileHidden: true,
        },
      });
      expect(yield* activity.status()).toMatchObject({
        coverageUnknown: true,
        instances: [
          { instanceId: "a", covered: true },
          { instanceId: "desktop", covered: false },
        ],
      });
      expect(yield* canProceed).toBe(false);
      yield* activity.disconnect("desktop-connection");
      expect((yield* activity.status()).coverageUnknown).toBe(true);
      yield* advanceWithHeartbeats(30 * MINUTE_MS + 44_999, report);
      expect(yield* canProceed).toBe(false);
      yield* advanceWithHeartbeats(1, report);
      expect(yield* canProceed).toBe(true);
    }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "makes a new source's first positive marker delay a quiet wait without writing history",
  () =>
    Effect.gen(function* () {
      const activity = yield* OwnerActivity.OwnerActivity;
      yield* TestClock.setTime(START_MS);
      const { generation, revision } = yield* activity.configure({ action: "enable" });
      const report = activity.report(SESSION, "connection-a", heartbeat("a", 0));
      const canProceed = activity.canProceed(["a"], START_MS, generation);
      yield* report;
      yield* advanceWithHeartbeats(30 * MINUTE_MS, report);
      expect(yield* canProceed).toBe(true);

      yield* activity.report(OTHER_SESSION, "connection-b", heartbeat("b", 1));
      expect(yield* canProceed).toBe(false);
      expect(yield* activity.read()).toMatchObject({
        lastActivityMs: null,
        revision: revision + 1,
        bucketStartsMs: [],
      });

      yield* advanceWithHeartbeats(30 * MINUTE_MS, report);
      yield* activity.report(OTHER_SESSION, "connection-b", heartbeat("b", 1));
      expect(yield* canProceed).toBe(true);
    }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "preserves history and sequence baselines across a new boot without carrying leases over",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(START_MS);
      const first = yield* OwnerActivity.OwnerActivity.pipe(Effect.provide(OwnerActivity.layer));
      const { generation } = yield* first.configure({ action: "enable" });
      yield* first.report(SESSION, "connection-a", heartbeat("a", 0));
      yield* first.report(SESSION, "connection-a", heartbeat("a", 1));
      yield* advanceWithHeartbeats(
        30 * MINUTE_MS,
        first.report(SESSION, "connection-a", heartbeat("a", 1)),
      );
      expect(yield* first.canProceed(["a"], START_MS, generation)).toBe(true);

      const next = yield* OwnerActivity.OwnerActivity.pipe(Effect.provide(OwnerActivity.layer));
      expect(yield* next.read()).toMatchObject({
        lastActivityMs: START_MS,
        bucketStartsMs: [START_MS],
        instances: [],
      });
      expect(yield* next.canProceed(["a"], START_MS, generation)).toBe(false);
      yield* next.report(SESSION, "connection-a", heartbeat("a", 1));
      expect((yield* next.read()).lastActivityMs).toBe(START_MS);
      expect(yield* next.canProceed(["a"], START_MS, generation)).toBe(false);
    }).pipe(Effect.provide(databaseLayer)),
);

it.effect("clears history and rejects interaction markers from the previous collection", () =>
  Effect.gen(function* () {
    const activity = yield* OwnerActivity.OwnerActivity;
    yield* TestClock.setTime(START_MS);
    const enabled = yield* activity.configure({ action: "enable" });
    yield* activity.report(SESSION, "connection-a", heartbeat("a", 0));
    yield* activity.report(SESSION, "connection-a", heartbeat("a", 5));
    yield* activity.report(OTHER_SESSION, "other-connection", heartbeat("a", 100));
    expect((yield* activity.read()).revision).toBe(enabled.revision + 1);
    expect((yield* activity.read()).coverageUnknown).toBe(true);

    const cleared = yield* activity.configure({ action: "clear" });
    expect(cleared).toMatchObject({ enabled: true, lastActivityMs: null, bucketStartsMs: [] });
    expect(cleared.generation).toBeGreaterThan(enabled.generation);
    yield* TestClock.adjust(30 * 24 * 60 * MINUTE_MS);
    yield* activity.prune();
    yield* TestClock.adjust(1);
    yield* activity.report(SESSION, "connection-a", heartbeat("a", 2));
    yield* activity.report(SESSION, "connection-a", heartbeat("a", 5));
    expect((yield* activity.read()).lastActivityMs).toBeNull();
    yield* activity.report(SESSION, "connection-a", heartbeat("a", 0, false, cleared.generation));
    yield* activity.report(SESSION, "connection-a", heartbeat("a", 1, false, cleared.generation));
    expect((yield* activity.read()).lastActivityMs).toBe(yield* Clock.currentTimeMillis);
  }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "cancels pending restarts and erases their payloads when collection is disabled or cleared",
  () =>
    Effect.gen(function* () {
      const activity = yield* OwnerActivity.OwnerActivity;
      const sql = yield* SqlClient.SqlClient;
      for (const action of ["disable", "clear"] as const) {
        const { generation } = yield* activity.configure({ action: "enable" });
        for (const state of ["waiting", "approved", "launched"]) {
          yield* sql`
          INSERT INTO owner_restarts VALUES (
            ${state}, ${state}, 'target', 'project', 'replacement', 'private prompt', '{}',
            '[]', 0, 0, ${generation}, ${state}
          )
        `;
        }
        yield* activity.configure({ action });
        expect(
          yield* sql`SELECT state, prompt, launch_json FROM owner_restarts ORDER BY id`,
        ).toEqual([
          { state: "cancelled", prompt: "", launch_json: "" },
          { state: "launched", prompt: "private prompt", launch_json: "{}" },
          { state: "cancelled", prompt: "", launch_json: "" },
        ]);
        yield* sql`DELETE FROM owner_restarts`;
      }
    }).pipe(Effect.provide(testLayer)),
);

it.effect("checks the clock and same-transaction activity when authorizing a wait", () =>
  Effect.gen(function* () {
    const activity = yield* OwnerActivity.OwnerActivity;
    const sql = yield* SqlClient.SqlClient;
    yield* TestClock.setTime(START_MS);
    const { generation } = yield* activity.configure({ action: "enable" });
    const report = activity.report(SESSION, "connection-a", heartbeat("a", 0));
    const guard = activity.canProceed(["a"], START_MS, generation);
    yield* report;
    yield* advanceWithHeartbeats(30 * MINUTE_MS, report);
    expect(yield* guard).toBe(true);
    expect(
      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            expect(yield* guard).toBe(true);
            yield* activity.report(OTHER_SESSION, "connection-b", heartbeat("b", 0));
            yield* activity.report(OTHER_SESSION, "connection-b", heartbeat("b", 1));
            expect((yield* activity.read()).lastActivityMs).toBe(yield* Clock.currentTimeMillis);
            expect(yield* guard).toBe(false);
            return yield* Effect.fail("abort transaction");
          }),
        )
        .pipe(Effect.flip),
    ).toBe("abort transaction");
    expect(yield* guard).toBe(true);
    yield* activity.report(OTHER_SESSION, "connection-b", heartbeat("b", 0));
    yield* activity.report(OTHER_SESSION, "connection-b", heartbeat("b", 1));
    expect(yield* guard).toBe(false);
    yield* advanceWithHeartbeats(30 * MINUTE_MS, report);
    expect(yield* guard).toBe(true);
  }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "prunes old history and stale sources while disabled, preserving current connections",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* TestClock.setTime(START_MS);
      const previousBoot = yield* OwnerActivity.OwnerActivity.pipe(
        Effect.provide(OwnerActivity.layer),
      );
      yield* previousBoot.configure({ action: "enable" });
      yield* previousBoot.report(SESSION, "old-connection", heartbeat("previous-boot", 0));

      const activity = yield* OwnerActivity.OwnerActivity.pipe(Effect.provide(OwnerActivity.layer));
      yield* activity.configure({ action: "enable" });
      yield* activity.report(SESSION, "connection-a", heartbeat("connected", 0));
      yield* activity.report(SESSION, "connection-a", heartbeat("connected", 1));
      yield* activity.report(SESSION, "connection-b", heartbeat("disconnected", 0));
      yield* activity.disconnect("connection-b");
      yield* activity.configure({ action: "disable" });

      yield* TestClock.adjust(30 * 24 * 60 * MINUTE_MS + 5 * MINUTE_MS);
      expect(yield* activity.read()).toMatchObject({
        enabled: false,
        lastActivityMs: START_MS,
        bucketStartsMs: [],
      });
      expect(yield* sql`SELECT start_ms FROM owner_activity_buckets`).toEqual([
        { start_ms: START_MS },
      ]);
      yield* activity.prune();
      expect(yield* sql`SELECT start_ms FROM owner_activity_buckets`).toEqual([]);
      expect(yield* sql`SELECT instance_id FROM owner_activity_sources`).toEqual([
        { instance_id: "connected" },
      ]);

      const { generation } = yield* activity.configure({ action: "enable" });
      const report = activity.report(
        SESSION,
        "connection-a",
        heartbeat("connected", 0, false, generation),
      );
      yield* report;
      const requestedAt = yield* Clock.currentTimeMillis;
      yield* advanceWithHeartbeats(30 * MINUTE_MS, report);
      yield* activity.prune();
      expect(yield* activity.canProceed(["connected"], requestedAt, generation)).toBe(true);
    }).pipe(Effect.provide(databaseLayer)),
);
