import type {
  ProviderInstanceId,
  ServerProvider,
  ServerProviderUsageLimits,
} from "@t3tools/contracts";
import {
  mergeAccountUsageWindows,
  usageAccountKey,
} from "@t3tools/provider-core/server/usageLimitObservations";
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
        (provider.driver === "antigravity" ||
        (provider.usageLimits && !provider.usageLimits.unavailable)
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
    if (!key || reading?.accountKey !== key || reading.windows.length === 0) continue;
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

function displayLimits(
  provider: ServerProvider,
  accounts: ReadonlyMap<string, ServerProviderUsageLimits>,
): ServerProviderUsageLimits | undefined {
  const key = verifiedUsageKey(provider);
  const reading = key ? accounts.get(key) : undefined;
  if (!reading) return provider.usageLimits;
  const local = provider.usageLimits;
  const failedAt =
    local?.lastProbeFailedAt ??
    (local?.unavailable?.reason === "probeFailed" && local.windows.length === 0
      ? local.checkedAt
      : undefined);
  return {
    ...reading,
    ...(failedAt ? { lastProbeFailedAt: failedAt } : {}),
    ...(local?.resetCredits ? { resetCredits: local.resetCredits } : {}),
  };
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
    readonly project: (
      providers: ReadonlyArray<ServerProvider>,
    ) => Effect.Effect<ReadonlyArray<ServerProvider>>;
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
  const project = Effect.fn("ProviderUsageCache.project")(function* (
    providers: ReadonlyArray<ServerProvider>,
  ) {
    const cached = yield* Ref.updateAndGet(accounts, (previous) =>
      observeAccounts(previous, providers),
    );
    return providers.map((provider) => {
      const usageLimits = displayLimits(provider, cached);
      return usageLimits === provider.usageLimits ? provider : { ...provider, usageLimits };
    });
  });
  const read = Effect.fn("ProviderUsageCache.read")(function* (instanceId: ProviderInstanceId) {
    const providers = yield* registry.getProviders;
    const provider = providers.find((entry) => entry.instanceId === instanceId);
    if (!provider) return undefined;
    const cached = yield* Ref.updateAndGet(accounts, (previous) =>
      observeAccounts(previous, providers),
    );
    return { provider, limits: displayLimits(provider, cached) };
  });
  return ProviderUsageCache.of({ read, project });
});

export const layer = Layer.effect(ProviderUsageCache, make);
