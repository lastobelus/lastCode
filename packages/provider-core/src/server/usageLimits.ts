import type {
  ProviderUsageLimitsUpdate,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts";
import { preserveUsageWindowReset } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { reconcileUsageProbe, windowObservedAt } from "./usageLimitObservations.ts";

const WINDOW_KIND_ORDER: Record<ServerProviderUsageWindow["kind"], number> = {
  session: 0,
  weekly: 1,
  monthly: 2,
  other: 3,
};

export function clampPercent(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : 0;
}

function sortWindows(
  windows: Iterable<ServerProviderUsageWindow>,
): ReadonlyArray<ServerProviderUsageWindow> {
  return [...windows].toSorted(
    (left, right) =>
      WINDOW_KIND_ORDER[left.kind] - WINDOW_KIND_ORDER[right.kind] ||
      left.id.localeCompare(right.id),
  );
}

export function makeUsageLimits(input: {
  readonly checkedAt: string;
  readonly windows: Iterable<ServerProviderUsageWindow>;
}): ServerProviderUsageLimits {
  return { checkedAt: input.checkedAt, windows: sortWindows(input.windows) };
}

export function makeUnavailableUsageLimits(input: {
  readonly checkedAt: string;
  readonly reason: "unsupported" | "probeFailed";
  readonly message?: string;
}): ServerProviderUsageLimits {
  return {
    checkedAt: input.checkedAt,
    windows: [],
    unavailable: {
      reason: input.reason,
      ...(input.message ? { message: input.message } : {}),
    },
  };
}

export function applyUsageLimitsUpdate(input: {
  readonly previous: ServerProviderUsageLimits | undefined;
  readonly update: ProviderUsageLimitsUpdate;
  readonly checkedAt: string;
  readonly measured?: boolean | undefined;
}): ServerProviderUsageLimits | undefined {
  const { previous, update } = input;
  if (
    update.windows.length === 0 ||
    previous?.needsUsageAccess ||
    previous?.unavailable?.reason === "unsupported"
  ) {
    return previous;
  }
  const merged = new Map(
    previous?.windows.map((window) => [
      window.id,
      { ...window, observedAt: windowObservedAt(window, previous.checkedAt) },
    ]),
  );
  // Codex repeats unchanged limits on token ticks; avoid allocating snapshots for no-ops.
  let changed = false;
  for (const window of update.windows) {
    const existing = merged.get(window.id);
    if (existing && Date.parse(existing.observedAt) > Date.parse(input.checkedAt)) continue;
    const next: ServerProviderUsageWindow = {
      ...preserveUsageWindowReset(window, existing, input.checkedAt),
      usedPercent: clampPercent(window.usedPercent),
      ...(window.windowDurationMins === undefined && existing?.windowDurationMins !== undefined
        ? { windowDurationMins: existing.windowDurationMins }
        : {}),
    };
    if (
      existing === undefined ||
      !usageWindowEquals(existing, next) ||
      (input.measured && Date.parse(existing.observedAt) < Date.parse(input.checkedAt))
    ) {
      merged.set(window.id, { ...next, observedAt: input.checkedAt });
      changed = true;
    }
  }
  if (!changed && previous !== undefined) {
    return previous;
  }
  const hasLocalMeasurement = update.windows.some((window) => window.instanceLocal);
  const unavailable = hasLocalMeasurement
    ? undefined
    : previous === undefined
      ? { reason: "probeFailed" as const }
      : previous.unavailable;
  const failure =
    previous?.lastProbeFailedAt ??
    (previous?.unavailable?.reason === "probeFailed" ? previous.checkedAt : undefined);
  return {
    ...makeUsageLimits({
      checkedAt:
        previous && Date.parse(previous.checkedAt) > Date.parse(input.checkedAt)
          ? previous.checkedAt
          : input.checkedAt,
      windows: merged.values(),
    }),
    ...(previous &&
    !previous.unavailable &&
    !previous.windows.every((window) => window.instanceLocal)
      ? { lastFullCheckedAt: previous.lastFullCheckedAt ?? previous.checkedAt }
      : {}),
    ...(previous?.accountKey ? { accountKey: previous.accountKey } : {}),
    ...(failure ? { lastProbeFailedAt: failure } : {}),
    ...(previous?.resetCredits !== undefined ? { resetCredits: previous.resetCredits } : {}),
    ...(previous?.zeroSpendCap ? { zeroSpendCap: true } : {}),
    ...(unavailable !== undefined ? { unavailable } : {}),
  };
}

function usageWindowEquals(a: ServerProviderUsageWindow, b: ServerProviderUsageWindow): boolean {
  return (
    a.id === b.id &&
    a.kind === b.kind &&
    a.label === b.label &&
    a.usedPercent === b.usedPercent &&
    (a.modelIds === b.modelIds ||
      (a.modelIds !== undefined &&
        b.modelIds !== undefined &&
        a.modelIds.length === b.modelIds.length &&
        a.modelIds.every((id, index) => id === b.modelIds?.[index]))) &&
    (a.providerIds === b.providerIds ||
      (a.providerIds !== undefined &&
        b.providerIds !== undefined &&
        a.providerIds.length === b.providerIds.length &&
        a.providerIds.every((id, index) => id === b.providerIds?.[index]))) &&
    a.resetsAt === b.resetsAt &&
    a.instanceLocal === b.instanceLocal &&
    a.notStarted === b.notStarted &&
    a.windowDurationMins === b.windowDurationMins
  );
}

export function resolveUsageLimitsAfterProbe(input: {
  readonly published: ServerProviderUsageLimits | undefined;
  readonly probed: ServerProviderUsageLimits | undefined;
}): ServerProviderUsageLimits | undefined {
  const { published, probed } = input;
  if (probed?.unavailable?.reason === "probeFailed" && published && !published.unavailable) {
    if (published.accountKey && probed.accountKey && published.accountKey !== probed.accountKey) {
      return probed;
    }
    if (
      Date.parse(published.lastProbeFailedAt ?? published.checkedAt) > Date.parse(probed.checkedAt)
    ) {
      return published;
    }
    return { ...published, lastProbeFailedAt: probed.checkedAt };
  }
  if (
    published &&
    probed &&
    published.unavailable?.reason !== "unsupported" &&
    !probed.unavailable &&
    !probed.needsUsageAccess
  ) {
    return reconcileUsageProbe(published, probed);
  }
  return probed;
}

/** What a provider reports when its limits need the user's usage access first. */
const needsUsageAccessLimits: Effect.Effect<ServerProviderUsageLimits> = Effect.map(
  DateTime.now,
  (now) => ({ checkedAt: DateTime.formatIso(now), windows: [], needsUsageAccess: true }),
);

/** Runs a limits read that opens the provider's own sign-in files only once the user allows usage access. */
export const withUsageAccess = <E, R>(
  usageAccess: Effect.Effect<boolean>,
  read: Effect.Effect<ServerProviderUsageLimits, E, R>,
): Effect.Effect<ServerProviderUsageLimits, E, R> =>
  Effect.flatMap(usageAccess, (allowed) => (allowed ? read : needsUsageAccessLimits));
