import type {
  ProviderUsageLimitsUpdate,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { planUsageWindows } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import {
  preserveUsageWindowReset,
  reconcileUsageProbe,
  retainLocalUsageProbe,
  windowObservedAt,
} from "./usageLimitObservations.ts";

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

// A token tick advances the display timestamp for the whole snapshot. Keep
// the actual probe and window times server-side, including across metadata refreshes.
const probes = new WeakMap<
  ServerProviderUsageLimits["windows"],
  ServerProviderUsageLimits | null
>();
const updateTimes = new WeakMap<ServerProviderUsageWindow, string>();
// A usage or health check can omit the workspace id. Its windows are fresh, but
// the retained id still dates from the last probe that supplied it.
const retainedWorkspaceTime = new WeakMap<ServerProviderUsageLimits["windows"], string>();
// A fallback credential can report its own limits after a workspace confirmed no budgets.
export const workspaceUsage = new WeakMap<ServerProviderUsageLimits, ServerProviderUsageLimits>();

export type UsageReport = ServerProvider & { readonly partial?: boolean };

// A probe can confirm a streamed refill without changing any displayed field.
export function usageProbeTime(provider: ServerProvider, field: "usage" | "workspace" = "usage") {
  const limits = provider.usageLimits;
  if (!limits) return;
  const original = probes.get(limits.windows);
  const probe = original === undefined ? limits : original;
  if (!probe) return;
  return field === "workspace"
    ? (retainedWorkspaceTime.get(probe.windows) ?? probe.checkedAt)
    : probe.checkedAt;
}

export function usageReports(provider: ServerProvider): UsageReport[] {
  const limits = provider.usageLimits;
  if (!limits) return [provider];
  const probe = probes.get(limits.windows);
  if (probe === undefined) return [provider];
  const reports: UsageReport[] = probe ? [{ ...provider, usageLimits: probe }] : [];
  for (const [checkedAt, windows] of Map.groupBy(
    planUsageWindows(provider.driver, limits.windows),
    (w) => updateTimes.get(w),
  )) {
    if (checkedAt && (!probe || checkedAt > probe.checkedAt))
      reports.push({ ...provider, partial: true, usageLimits: { checkedAt, windows } });
  }
  return reports;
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
      window.observedAt !== undefined
        ? window
        : { ...window, observedAt: windowObservedAt(window, previous.checkedAt) },
    ]),
  );
  // Codex repeats unchanged limits on token ticks; avoid allocating snapshots for no-ops.
  let changed = false;
  for (const window of update.windows) {
    const existing = merged.get(window.id);
    const observedAt = existing?.observedAt ?? previous?.checkedAt ?? input.checkedAt;
    if (existing && Date.parse(observedAt) > Date.parse(input.checkedAt)) continue;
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
      (input.measured && Date.parse(observedAt) < Date.parse(input.checkedAt))
    ) {
      const observed = { ...next, observedAt: input.checkedAt };
      updateTimes.set(observed, input.checkedAt);
      merged.set(window.id, observed);
      changed = true;
    }
  }
  if (!changed && previous !== undefined) {
    return previous;
  }
  const unavailable =
    previous === undefined ? { reason: "probeFailed" as const } : previous.unavailable;
  const failure =
    previous?.lastProbeFailedAt ??
    (previous?.unavailable?.reason === "probeFailed" ? previous.checkedAt : undefined);
  const limits = retainLocalUsageProbe(
    {
      ...makeUsageLimits({
        checkedAt:
          previous && Date.parse(previous.checkedAt) > Date.parse(input.checkedAt)
            ? previous.checkedAt
            : input.checkedAt,
        windows: merged.values(),
      }),
      ...(previous && !previous.unavailable
        ? { lastFullCheckedAt: previous.lastFullCheckedAt ?? previous.checkedAt }
        : {}),
      ...(previous?.accountKey ? { accountKey: previous.accountKey } : {}),
      ...(failure ? { lastProbeFailedAt: failure } : {}),
      ...(previous?.resetCredits !== undefined ? { resetCredits: previous.resetCredits } : {}),
      ...(previous?.zeroSpendCap ? { zeroSpendCap: true } : {}),
      ...(unavailable !== undefined ? { unavailable } : {}),
    },
    previous,
  );
  const probe = previous && probes.get(previous.windows);
  probes.set(limits.windows, probe === undefined ? (previous ?? null) : probe);
  return limits;
}

function usageWindowEquals(a: ServerProviderUsageWindow, b: ServerProviderUsageWindow): boolean {
  return (
    a.id === b.id &&
    a.kind === b.kind &&
    a.label === b.label &&
    a.usedPercent === b.usedPercent &&
    a.overageAllowed === b.overageAllowed &&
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
    a.notStarted === b.notStarted &&
    a.windowDurationMins === b.windowDurationMins
  );
}

export function resolveUsageLimitsAfterProbe(input: {
  readonly published: ServerProviderUsageLimits | undefined;
  readonly probed: ServerProviderUsageLimits | undefined;
  readonly retainedWorkspace?: ServerProvider | undefined;
}): ServerProviderUsageLimits | undefined {
  const { published, probed, retainedWorkspace } = input;
  if (probed && retainedWorkspace?.auth.workspaceId) {
    retainedWorkspaceTime.set(
      probed.windows,
      usageProbeTime(retainedWorkspace, "workspace") ?? retainedWorkspace.checkedAt,
    );
  }
  if (probed?.unavailable?.reason === "probeFailed" && published && !published.unavailable) {
    if (published.accountKey && probed.accountKey && published.accountKey !== probed.accountKey) {
      return probed;
    }
    if (
      Date.parse(published.lastProbeFailedAt ?? published.checkedAt) > Date.parse(probed.checkedAt)
    ) {
      return published;
    }
    return retainLocalUsageProbe({ ...published, lastProbeFailedAt: probed.checkedAt }, published);
  }
  if (!published) return probed;
  const previous = probes.get(published.windows);
  if (
    published.unavailable &&
    (published.unavailable.reason !== "probeFailed" || previous === undefined)
  )
    return probed;
  if (probed?.unavailable?.reason === "probeFailed") return published;
  if (probed && !probed.unavailable && !probed.needsUsageAccess) {
    const reconciled = reconcileUsageProbe(published, probed);
    if (reconciled !== published && reconciled !== probed) {
      probes.set(reconciled.windows, probed);
      for (const window of reconciled.windows) {
        if (window.observedAt && Date.parse(window.observedAt) > Date.parse(probed.checkedAt)) {
          updateTimes.set(window, window.observedAt);
        }
      }
    }
    return reconciled;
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
