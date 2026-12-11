import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import { ServerProviderUsageWindow } from "./providerUsageLimits.ts";

export const PEER_USAGE_ROUTE = "/api/peer-link/provider-usage";
export const PEER_USAGE_VERSION = 1;

const timestamp = Schema.String.check(
  Schema.makeFilter((value) => {
    const parsed = DateTime.make(value);
    return parsed._tag === "Some" && DateTime.formatIso(parsed.value) === value;
  }),
);

export const PeerUsageAccount = Schema.Struct({
  driver: Schema.Literals(["codex", "claudeAgent", "antigravity"]),
  accountKey: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
});
export type PeerUsageAccount = typeof PeerUsageAccount.Type;

const usageFields = ServerProviderUsageWindow.fields;
const window = Schema.Struct({
  id: usageFields.id,
  kind: usageFields.kind,
  label: usageFields.label,
  usedPercent: usageFields.usedPercent,
  modelIds: usageFields.modelIds,
  providerIds: usageFields.providerIds,
  windowDurationMins: usageFields.windowDurationMins,
  notStarted: usageFields.notStarted,
  resetsAt: Schema.optional(timestamp),
});

export const PeerUsageObservation = Schema.Struct({
  version: Schema.Literal(PEER_USAGE_VERSION),
  account: PeerUsageAccount,
  checkedAt: timestamp,
  windows: Schema.Array(window).check(
    Schema.makeFilter(
      (windows) =>
        windows.length > 0 && new Set(windows.map(({ id }) => id)).size === windows.length,
    ),
  ),
});
export type PeerUsageObservation = typeof PeerUsageObservation.Type;

export const PeerUsageRequest = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("read"),
    version: Schema.Literal(PEER_USAGE_VERSION),
    account: PeerUsageAccount,
  }),
  Schema.Struct({ type: Schema.Literal("publish"), observation: PeerUsageObservation }),
]);
export type PeerUsageRequest = typeof PeerUsageRequest.Type;

export const PeerUsageReading = Schema.Struct({
  version: Schema.Literal(PEER_USAGE_VERSION),
  account: PeerUsageAccount,
  observation: Schema.NullOr(PeerUsageObservation),
});
export type PeerUsageReading = typeof PeerUsageReading.Type;

export const PeerUsageResponse = Schema.NullOr(PeerUsageReading);
