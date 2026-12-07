import type {
  ProviderInstanceId,
  ServerProvider,
  ServerProviderUsageLimits,
} from "@t3tools/contracts";
import { usageAccountKey } from "@t3tools/provider-core/server/usageLimitObservations";
import { mergeAccountUsageWindows } from "@t3tools/shared/usageLimits";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";

function hasNativeUsage(provider: ServerProvider): boolean {
  return (
    provider.enabled &&
    provider.installed &&
    provider.auth.status === "authenticated" &&
    provider.auth.endpoint === undefined &&
    (provider.driver === "codex" ||
      provider.driver === "claudeAgent" ||
      provider.driver === "antigravity")
  );
}

function verifiedUsageKey(provider: ServerProvider): string | undefined {
  return hasNativeUsage(provider) &&
    provider.usageLimits?.needsUsageAccess !== true &&
    provider.usageLimits?.unavailable?.reason !== "unsupported"
    ? (provider.usageLimits?.accountKey ??
        (provider.driver === "antigravity"
          ? undefined
          : usageAccountKey(provider.driver, provider.auth)))
    : undefined;
}

function observeAccounts(
  previous: ReadonlyMap<string, ServerProviderUsageLimits>,
  providers: ReadonlyArray<ServerProvider>,
): ReadonlyMap<string, ServerProviderUsageLimits> {
  const next = new Map(previous);
  for (const provider of providers) {
    const key = verifiedUsageKey(provider);
    const reading = provider.usageLimits;
    if (
      !key ||
      reading?.accountKey !== key ||
      reading.windows.length === 0 ||
      reading.windows.some((window) => window.instanceLocal)
    )
      continue;
    const last = next.get(key);
    const { resetCredits: _credits, lastProbeFailedAt: _failure, ...observation } = reading;
    if (!last) {
      next.set(key, observation);
      continue;
    }
    const newFull =
      !observation.unavailable &&
      (last.unavailable || Date.parse(observation.checkedAt) >= Date.parse(last.checkedAt));
    next.set(
      key,
      newFull
        ? mergeAccountUsageWindows(observation, last)
        : mergeAccountUsageWindows(last, observation),
    );
  }
  return next;
}

export class ProviderUsageCache extends Context.Service<
  ProviderUsageCache,
  {
    readonly read: (instanceId: ProviderInstanceId) => Effect.Effect<
      | {
          readonly provider: ServerProvider;
          readonly limits: ServerProviderUsageLimits | undefined;
        }
      | undefined
    >;
  }
>()("t3/usage/ProviderUsageCache") {}

const make = Effect.gen(function* () {
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const accounts = yield* Ref.make<ReadonlyMap<string, ServerProviderUsageLimits>>(new Map());
  const ingest = (providers: ReadonlyArray<ServerProvider>) =>
    Ref.update(accounts, (previous) => observeAccounts(previous, providers));
  yield* registry.streamChanges.pipe(
    Stream.runForEach(ingest),
    Effect.forkScoped({ startImmediately: true }),
  );
  yield* registry.getProviders.pipe(Effect.flatMap(ingest));
  const read = Effect.fn("ProviderUsageCache.read")(function* (instanceId: ProviderInstanceId) {
    const providers = yield* registry.getProviders;
    const provider = providers.find((entry) => entry.instanceId === instanceId);
    if (!provider) return undefined;
    const cached = yield* Ref.updateAndGet(accounts, (previous) =>
      observeAccounts(previous, providers),
    );
    const key = verifiedUsageKey(provider);
    const reading = key ? cached.get(key) : undefined;
    if (!reading) {
      const limits = provider.usageLimits;
      return {
        provider,
        limits: limits && {
          ...limits,
          windows: limits.windows.filter((window) => !window.instanceLocal),
          ...(limits.windows.some((window) => window.instanceLocal)
            ? { unavailable: { reason: "probeFailed" as const } }
            : {}),
        },
      };
    }
    const local = provider.usageLimits;
    const failedAt =
      local?.lastProbeFailedAt ??
      (local?.unavailable?.reason === "probeFailed" && local.windows.length === 0
        ? local.checkedAt
        : undefined);
    return {
      provider,
      limits: {
        ...reading,
        ...(failedAt ? { lastProbeFailedAt: failedAt } : {}),
        ...(local?.resetCredits ? { resetCredits: local.resetCredits } : {}),
      },
    };
  });
  return ProviderUsageCache.of({ read });
});

export const layer = Layer.effect(ProviderUsageCache, make);
