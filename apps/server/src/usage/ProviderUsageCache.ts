import {
  PEER_USAGE_VERSION,
  type PeerUsageAccount,
  type PeerUsageObservation,
  type PeerUsageReading,
} from "@t3tools/contracts/peerUsage";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";
import {
  mergeAccountUsageWindows,
  usageAccountKey,
} from "@t3tools/provider-core/server/usageLimitObservations";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import {
  fullUsageTime,
  localPeerObservation,
  peerUsageLimits,
  sameUsageAccount,
  shareableUsageAccount,
} from "./peerUsageObservation.ts";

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

function withPeerUsage(
  provider: ServerProvider,
  local: ServerProviderUsageLimits | undefined,
  peers: ReadonlyMap<string, PeerUsageObservation>,
): ServerProviderUsageLimits | undefined {
  const account = shareableUsageAccount(provider);
  if (!account) return local;
  const peer = peers.get(account.accountKey);
  const matchingLocal = local?.accountKey === account.accountKey ? local : undefined;
  if (
    !peer ||
    !sameUsageAccount(account, peer.account) ||
    Date.parse(peer.checkedAt) <= fullUsageTime(matchingLocal)
  ) {
    return local;
  }
  const shared = peerUsageLimits(peer);
  const merged = matchingLocal ? mergeAccountUsageWindows(shared, matchingLocal) : shared;
  return {
    ...merged,
    ...(matchingLocal?.resetCredits ? { resetCredits: matchingLocal.resetCredits } : {}),
    ...(matchingLocal?.zeroSpendCap ? { zeroSpendCap: true } : {}),
    ...(local?.lastProbeFailedAt && Date.parse(local.lastProbeFailedAt) > Date.parse(peer.checkedAt)
      ? { lastProbeFailedAt: local.lastProbeFailedAt }
      : {}),
  };
}

export class ProviderUsageCache extends Context.Service<
  ProviderUsageCache,
  {
    readonly read: (instanceId: ProviderInstanceId) => Effect.Effect<
      | {
          readonly provider: ServerProvider;
          readonly limits: ServerProviderUsageLimits | undefined;
          /** A peer's probe does not start this server's provider cooldown. */
          readonly localLimits: ServerProviderUsageLimits | undefined;
        }
      | undefined
    >;
    readonly project: (
      providers: ReadonlyArray<ServerProvider>,
    ) => Effect.Effect<ReadonlyArray<ServerProvider>>;
    readonly streamChanges: Stream.Stream<ReadonlyArray<ServerProvider>>;
    readonly readForPeer: (account: PeerUsageAccount) => Effect.Effect<PeerUsageReading | null>;
    readonly receive: (observation: PeerUsageObservation) => Effect.Effect<void>;
  }
>()("t3/usage/ProviderUsageCache") {}

const make = Effect.gen(function* () {
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const accounts = yield* Ref.make<ReadonlyMap<string, ServerProviderUsageLimits>>(new Map());
  const peers = yield* Ref.make<ReadonlyMap<string, PeerUsageObservation>>(new Map());
  const sharedChanges = yield* PubSub.sliding<void>(1);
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
    const shared = yield* Ref.get(peers);
    return providers.map((provider) => {
      const usageLimits = withPeerUsage(provider, displayLimits(provider, cached), shared);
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
    const localLimits = displayLimits(provider, cached);
    return {
      provider,
      localLimits,
      limits: withPeerUsage(provider, localLimits, yield* Ref.get(peers)),
    };
  });
  const readForPeer = Effect.fn("ProviderUsageCache.readForPeer")(function* (
    account: PeerUsageAccount,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const providers = yield* registry.getProviders;
    let matched = false;
    let newest: PeerUsageObservation | null = null;
    for (const provider of providers) {
      const local = shareableUsageAccount(provider);
      if (!local || !sameUsageAccount(account, local)) continue;
      matched = true;
      const observation = localPeerObservation(provider, now);
      if (
        observation &&
        (!newest || Date.parse(observation.checkedAt) > Date.parse(newest.checkedAt))
      ) {
        newest = observation;
      }
    }
    return matched
      ? ({ version: PEER_USAGE_VERSION, account, observation: newest } satisfies PeerUsageReading)
      : null;
  });
  const receive = Effect.fn("ProviderUsageCache.receive")(function* (
    observation: PeerUsageObservation,
  ) {
    const observedAt = Date.parse(observation.checkedAt);
    if (!Number.isFinite(observedAt) || observedAt > (yield* Clock.currentTimeMillis)) return;
    const { account } = observation;
    const providers = yield* registry.getProviders;
    const eligible = providers.some((provider) => {
      const local = shareableUsageAccount(provider);
      return local !== undefined && sameUsageAccount(local, account);
    });
    if (!eligible) return;
    const cached = yield* Ref.updateAndGet(accounts, (previous) =>
      observeAccounts(previous, providers),
    );
    if (observedAt <= fullUsageTime(cached.get(account.accountKey))) return;
    const changed = yield* Ref.modify(peers, (previous) => {
      const last = previous.get(account.accountKey);
      if (last && observedAt <= Date.parse(last.checkedAt)) return [false, previous] as const;
      return [true, new Map(previous).set(account.accountKey, observation)] as const;
    });
    if (changed) yield* PubSub.publish(sharedChanges, undefined);
  });
  const streamChanges = Stream.merge(
    registry.streamChanges,
    Stream.fromPubSub(sharedChanges).pipe(Stream.mapEffect(() => registry.getProviders)),
  );
  return ProviderUsageCache.of({ read, project, readForPeer, receive, streamChanges });
});

export const layer = Layer.effect(ProviderUsageCache, make);
