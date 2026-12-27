import {
  PEER_USAGE_VERSION,
  PeerUsageAccount,
  PeerUsageObservation,
} from "@t3tools/contracts/peerUsage";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";
import {
  nativeUsageReportAccount,
  readLocalUsageProbe,
} from "@t3tools/provider-core/server/usageLimitObservations";
import { isNativeQuotaRefreshTarget } from "@t3tools/shared/usageLimits";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const decodeAccount = Schema.decodeUnknownOption(PeerUsageAccount);
const decodeObservation = Schema.decodeUnknownOption(PeerUsageObservation);

export function shareableUsageAccount(provider: ServerProvider): PeerUsageAccount | undefined {
  if (!isNativeQuotaRefreshTarget(provider)) return undefined;
  const accountKey =
    provider.driver === "antigravity"
      ? provider.usageLimits?.accountKey
      : nativeUsageReportAccount(provider);
  if (provider.usageLimits?.accountKey && provider.usageLimits.accountKey !== accountKey) {
    return undefined;
  }
  return Option.getOrUndefined(decodeAccount({ driver: provider.driver, accountKey }));
}

export function sameUsageAccount(a: PeerUsageAccount, b: PeerUsageAccount): boolean {
  return a.driver === b.driver && a.accountKey === b.accountKey;
}

export function localPeerObservation(
  provider: ServerProvider,
  now: number,
): PeerUsageObservation | undefined {
  const account = shareableUsageAccount(provider);
  const probe = readLocalUsageProbe(provider.usageLimits);
  if (!account || account.accountKey !== probe?.accountKey || Date.parse(probe.checkedAt) > now) {
    return undefined;
  }
  return Option.getOrUndefined(
    decodeObservation({
      version: PEER_USAGE_VERSION,
      account,
      checkedAt: probe.checkedAt,
      windows: probe.windows,
    }),
  );
}

export function peerUsageLimits(observation: PeerUsageObservation): ServerProviderUsageLimits {
  return {
    accountKey: observation.account.accountKey,
    checkedAt: observation.checkedAt,
    windows: observation.windows,
  };
}

export function fullUsageTime(limits: ServerProviderUsageLimits | undefined): number {
  return limits && !limits.unavailable
    ? Date.parse(limits.lastFullCheckedAt ?? limits.checkedAt)
    : -Infinity;
}
