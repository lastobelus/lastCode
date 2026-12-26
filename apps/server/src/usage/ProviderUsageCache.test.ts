import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { describe, it, assert } from "@effect/vitest";
import { usageAccountKey } from "@t3tools/provider-core/server/usageLimitObservations";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ProviderUsageCache from "./ProviderUsageCache.ts";

describe("ProviderUsageCache", () => {
  it.effect(
    "retains the original account when a provider switches away and a return probe fails",
    () =>
      Effect.gen(function* () {
        const instanceId = ProviderInstanceId.make("claude");
        const checkedAt = "2026-11-15T10:00:00.000Z";
        const driver = ProviderDriverKind.make("claudeAgent");
        const usage = {
          checkedAt,
          windows: [{ id: "five_hour", kind: "session", label: "Session", usedPercent: 40 }],
        } as const;
        const provider = (email: string): ServerProvider => ({
          instanceId,
          driver,
          enabled: true,
          installed: true,
          version: "1.0.0",
          status: "ready",
          auth: { status: "authenticated", email },
          models: [],
          skills: [],
          slashCommands: [],
          checkedAt,
          usageLimits: { ...usage, accountKey: usageAccountKey(driver, { email }) },
        });
        const first = provider("first@example.com");
        const second = provider("second@example.com");
        const providers = yield* Ref.make<ReadonlyArray<ServerProvider>>([first]);
        const registry = Layer.effect(
          ProviderRegistry.ProviderRegistry,
          Effect.map(ProviderRegistry.ProviderRegistry, (mock) => ({
            ...mock,
            getProviders: Ref.get(providers),
          })),
        ).pipe(Layer.provide(ProviderRegistryMock.layer()));
        yield* Effect.gen(function* () {
          const cache = yield* ProviderUsageCache.ProviderUsageCache;
          yield* Ref.set(providers, [second]);
          assert.strictEqual(
            (yield* cache.read(instanceId))?.limits?.accountKey,
            second.usageLimits?.accountKey,
          );
          yield* Ref.set(providers, [
            {
              ...first,
              usageLimits: {
                checkedAt: "2026-11-15T10:05:00.000Z",
                windows: [],
                unavailable: { reason: "probeFailed" },
              },
            },
          ]);
          assert.deepStrictEqual((yield* cache.read(instanceId))?.limits, {
            ...first.usageLimits!,
            lastProbeFailedAt: "2026-11-15T10:05:00.000Z",
          });
        }).pipe(Effect.provide(ProviderUsageCache.layer.pipe(Layer.provide(registry))));
      }),
  );
});
