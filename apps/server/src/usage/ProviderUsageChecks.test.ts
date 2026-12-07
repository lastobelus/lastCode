import { assert, describe, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageWindow,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ProviderUsageCache from "./ProviderUsageCache.ts";
import * as ProviderUsageChecks from "./ProviderUsageChecks.ts";
import { markLocalQuotaLogin } from "./localQuotaLogin.ts";

const checkedAt = "2026-11-15T10:00:00.000Z";
const resetsAt = "2026-11-15T15:00:00.000Z";
const first = ProviderInstanceId.make("claude-first");
const second = ProviderInstanceId.make("claude-second");
const session: ServerProviderUsageWindow = {
  id: "five_hour",
  kind: "session",
  label: "Session",
  usedPercent: 50,
  resetsAt,
  windowDurationMins: 300,
};

const provider = (
  instanceId: ProviderInstanceId,
  windows: readonly ServerProviderUsageWindow[],
): ServerProvider => ({
  instanceId,
  driver: ProviderDriverKind.make("claudeAgent"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated", email: `${instanceId}@example.com` },
  models: [
    {
      slug: "sample-model",
      name: "Sample model",
      isCustom: false,
      isDefault: true,
      capabilities: null,
    },
  ],
  skills: [],
  slashCommands: [],
  checkedAt,
  usageLimits: { accountKey: instanceId, checkedAt, windows },
});

describe("provider usage checks", () => {
  it.effect("honors a cold Antigravity quota failure until that login changes", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(checkedAt));
      const cold: ServerProvider = {
        ...provider(first, []),
        driver: ProviderDriverKind.make("antigravity"),
        auth: markLocalQuotaLogin({ status: "unknown", type: "oauth-personal" }),
        usageLimits: undefined,
      };
      const providers = yield* Ref.make<readonly ServerProvider[]>([cold]);
      const hits = yield* Ref.make(0);
      const registry = Layer.effect(
        ProviderRegistry.ProviderRegistry,
        Effect.map(ProviderRegistry.ProviderRegistry, (mock) => ({
          ...mock,
          getProviders: Ref.get(providers),
          refreshUsageLimits: () => Ref.update(hits, (count) => count + 1),
        })),
      ).pipe(Layer.provide(ProviderRegistryMock.layer()));
      yield* Effect.gen(function* () {
        const quota = yield* ProviderUsageChecks.ProviderUsageChecks;
        const bound = yield* quota.bindRun(first);
        assert.isDefined(bound);
        const ready = {
          ...cold,
          auth: markLocalQuotaLogin({ status: "authenticated", type: "oauth-personal" }, cold.auth),
        };
        yield* Ref.set(providers, [ready]);
        const model = "sample-model";
        yield* bound!({ selection: { instanceId: first, model }, resetsAt });
        const request = { instanceId: first, model, minimumRemainingPercent: 10 };
        assert.strictEqual((yield* quota.check(request, 3)).answer, "no");
        assert.isDefined((yield* quota.cached(first))?.modelConstraint(model));
        assert.strictEqual(yield* Ref.get(hits), 0);

        const denied: ServerProvider = {
          ...ready,
          usageLimits: { checkedAt, windows: [], needsUsageAccess: true },
        };
        yield* Ref.set(providers, [denied]);
        assert.strictEqual((yield* quota.check(request, 3)).answer, "no");
        assert.strictEqual(yield* Ref.get(hits), 0);

        yield* Ref.set(providers, [{ ...ready, auth: markLocalQuotaLogin({ ...ready.auth }) }]);
        yield* bound!({ selection: { instanceId: first, model }, resetsAt });
        assert.isUndefined((yield* quota.cached(first))?.modelConstraint(model));
        assert.strictEqual((yield* quota.check(request, 3)).answer, "unknown");
        assert.strictEqual(yield* Ref.get(hits), 1);

        const newLogin = (yield* Ref.get(providers))[0]!;
        const newBound = yield* quota.bindRun(first);
        yield* newBound!({ selection: { instanceId: first, model }, resetsAt });
        yield* Ref.set(providers, [{ ...denied, auth: newLogin.auth }]);
        yield* TestClock.setTime(Date.parse(resetsAt));
        assert.strictEqual((yield* quota.check(request, 3)).reason, "unavailable");
        assert.strictEqual(yield* Ref.get(hits), 1);
      }).pipe(
        Effect.provide(
          ProviderUsageChecks.layer.pipe(
            Layer.provide(ProviderUsageCache.layer),
            Layer.provide(registry),
          ),
        ),
      );
    }),
  );

  it.effect("requires a model when the instance has no default and usage is model-scoped", () => {
    const snapshot = provider(first, [
      session,
      { ...session, id: "seven_day_sample_model", kind: "weekly", usedPercent: 100 },
    ]);
    const registry = ProviderRegistryMock.layer([
      {
        ...snapshot,
        models: [
          { slug: "sample-model", name: "Sample", isCustom: false, capabilities: null },
          { slug: "other-model", name: "Other", isCustom: false, capabilities: null },
        ],
      },
    ]);
    return Effect.gen(function* () {
      const quota = yield* ProviderUsageChecks.ProviderUsageChecks;
      const ask = { instanceId: first, minimumRemainingPercent: 25 };
      yield* TestClock.setTime(Date.parse(checkedAt));
      assert.strictEqual((yield* quota.check(ask, 3)).reason, "modelRequired");
      assert.strictEqual((yield* quota.check({ ...ask, model: "sample-model" }, 3)).answer, "no");
      assert.strictEqual((yield* quota.check({ ...ask, model: "other-model" }, 3)).answer, "yes");
    }).pipe(
      Effect.provide(
        ProviderUsageChecks.layer.pipe(
          Layer.provide(ProviderUsageCache.layer),
          Layer.provide(registry),
        ),
      ),
    );
  });

  it.effect("shares exhaustion for the same account and clears it on an observed reset", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(checkedAt));
      const peerId = ProviderInstanceId.make("claude-same-account");
      const weekly: ServerProviderUsageWindow = {
        ...session,
        id: "seven_day",
        kind: "weekly",
        windowDurationMins: 10080,
        resetsAt: "2026-11-21T10:00:00.000Z",
      };
      const monthly: ServerProviderUsageWindow = {
        ...session,
        id: "monthly_spend",
        kind: "monthly",
        windowDurationMins: 43200,
        resetsAt: undefined,
      };
      const original = provider(first, [session, weekly, monthly]);
      const sibling = { ...original, instanceId: peerId };
      const other = provider(second, [weekly]);
      const providers = yield* Ref.make<readonly ServerProvider[]>([original, sibling, other]);
      const registry = Layer.effect(
        ProviderRegistry.ProviderRegistry,
        Effect.map(ProviderRegistry.ProviderRegistry, (mock) => ({
          ...mock,
          getProviders: Ref.get(providers),
        })),
      ).pipe(Layer.provide(ProviderRegistryMock.layer()));
      yield* Effect.gen(function* () {
        const quota = yield* ProviderUsageChecks.ProviderUsageChecks;
        const ask = { instanceId: peerId, minimumRemainingPercent: 25 };
        const model = "sample-model";
        const report = yield* quota.bindRun(first);
        assert.isDefined(report);
        yield* report!({ selection: { instanceId: first, model }, resetsAt });
        assert.strictEqual((yield* quota.check(ask, 3)).answer, "no");
        assert.strictEqual(
          (yield* quota.cached(peerId))?.modelConstraint(model),
          `Usage limit reached until ${resetsAt}`,
        );
        assert.strictEqual((yield* quota.check({ ...ask, instanceId: second }, 3)).answer, "yes");
        yield* TestClock.adjust("1 minute");
        yield* Ref.set(providers, [
          {
            ...original,
            usageLimits: {
              accountKey: first,
              checkedAt: "2026-11-15T10:01:00.000Z",
              lastFullCheckedAt: checkedAt,
              windows: [
                { ...session, usedPercent: 0, notStarted: true, resetsAt: undefined },
                { ...weekly, observedAt: checkedAt },
                { ...monthly, observedAt: checkedAt },
              ],
            },
          },
          sibling,
          other,
        ]);
        assert.strictEqual((yield* quota.check(ask, 3)).answer, "yes");
        assert.isUndefined((yield* quota.cached(peerId))?.modelConstraint(model));

        const reportUnidentified = yield* quota.bindRun(second);
        const unidentifiedReset = "2026-11-15T16:00:00.000Z";
        yield* reportUnidentified!({
          selection: { instanceId: second, model },
          resetsAt: unidentifiedReset,
        });
        yield* TestClock.adjust("1 minute");
        yield* Ref.update(providers, (current) => [
          ...current.filter((entry) => entry.instanceId !== second),
          {
            ...other,
            usageLimits: {
              accountKey: second,
              checkedAt: "2026-11-15T10:02:00.000Z",
              windows: [{ ...weekly, usedPercent: 0, resetsAt: "2026-11-22T10:00:00.000Z" }],
            },
          },
        ]);
        assert.strictEqual(
          (yield* quota.check({ ...ask, instanceId: second }, 3)).resetsAt,
          unidentifiedReset,
        );
      }).pipe(
        Effect.provide(
          ProviderUsageChecks.layer.pipe(
            Layer.provide(ProviderUsageCache.layer),
            Layer.provide(registry),
          ),
        ),
      );
    }),
  );

  it.effect.each([
    {
      name: "shares one targeted refresh after cached answers expire",
      exhaustedDuringProbe: false,
    },
    {
      name: "reports an accepted failure that arrived during a targeted probe",
      exhaustedDuringProbe: true,
    },
  ])("$name", ({ exhaustedDuringProbe }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(checkedAt));
      const starting = [
        provider(first, [session]),
        provider(second, [{ ...session, usedPercent: 100 }]),
      ];
      const providers = yield* Ref.make<readonly ServerProvider[]>(starting);
      const hits = yield* Ref.make<readonly (ProviderInstanceId | undefined)[]>([]);
      const started = yield* Deferred.make<void>();
      const response = yield* Deferred.make<void>();
      const registry = Layer.effect(
        ProviderRegistry.ProviderRegistry,
        Effect.map(ProviderRegistry.ProviderRegistry, (mock) => ({
          ...mock,
          getProviders: Ref.get(providers),
          refreshUsageLimits: (instanceId?: ProviderInstanceId) =>
            Ref.update(hits, (current) => [...current, instanceId]).pipe(
              Effect.andThen(Deferred.succeed(started, undefined)),
              Effect.andThen(Deferred.await(response)),
              Effect.andThen(
                Ref.set(providers, [
                  {
                    ...starting[0]!,
                    usageLimits: {
                      accountKey: first,
                      checkedAt: "2026-11-15T10:25:00.001Z",
                      windows: [{ ...session, usedPercent: 70 }],
                    },
                  },
                  starting[1]!,
                ]),
              ),
            ),
        })),
      ).pipe(Layer.provide(ProviderRegistryMock.layer()));
      const layers = ProviderUsageChecks.layer.pipe(
        Layer.provide(ProviderUsageCache.layer),
        Layer.provide(registry),
      );
      yield* Effect.gen(function* () {
        const quota = yield* ProviderUsageChecks.ProviderUsageChecks;
        const ask = { instanceId: first, minimumRemainingPercent: 25 };
        assert.strictEqual((yield* quota.cached(first))?.usage.state, "fresh");
        assert.strictEqual((yield* quota.check(ask, 3)).answer, "yes");
        assert.strictEqual(
          (yield* quota.check({ ...ask, instanceId: second }, 3)).resetsAt,
          resetsAt,
        );
        yield* TestClock.adjust("25 minutes");
        assert.strictEqual((yield* quota.check(ask, 3)).answer, "yes");
        assert.deepStrictEqual(yield* Ref.get(hits), []);

        yield* TestClock.adjust("1 millis");
        const one = yield* quota.check(ask, 3).pipe(Effect.forkChild);
        yield* Deferred.await(started);
        const other = yield* quota.check(ask, 3).pipe(Effect.forkChild);
        if (exhaustedDuringProbe) {
          const report = yield* quota.bindRun(first);
          yield* report!({ selection: { instanceId: first, model: "sample-model" }, resetsAt });
        }
        yield* Deferred.succeed(response, undefined);
        const expected = exhaustedDuringProbe ? "no" : "yes";
        assert.strictEqual((yield* Fiber.join(one)).answer, expected);
        assert.strictEqual((yield* Fiber.join(other)).answer, expected);
        assert.deepStrictEqual(yield* Ref.get(hits), [first]);
      }).pipe(Effect.provide(layers));
    }),
  );
});
