import type { ServerProvider } from "@t3tools/contracts/server";
import type {
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
  UsageCheckResult,
  UsageWindowReading,
} from "@t3tools/contracts/providerUsageLimits";
import { windowObservedAt } from "@t3tools/provider-core/server/usageLimitObservations";

import { windowLimitsModel } from "@t3tools/shared/usageLimits";

const MINUTE_MS = 60_000;
export const USAGE_PROBE_FLOOR_MS = 5 * MINUTE_MS;

function cadence(window: ServerProviderUsageWindow): number {
  return window.kind === "weekly" || window.kind === "monthly"
    ? 60 * MINUTE_MS
    : USAGE_PROBE_FLOOR_MS;
}

export function applicableUsageWindows(
  provider: ServerProvider,
  limits: ServerProviderUsageLimits,
  model: string | null,
): readonly ServerProviderUsageWindow[] {
  const hasCodexPlanWindows = limits.windows.some(
    (window) => window.id === "primary" || window.id === "secondary",
  );
  const family = model?.match(/^(gemini|claude|gpt)-/)?.[1];
  return limits.windows.filter((window) => {
    if (window.modelIds && (!model || !window.modelIds.includes(model))) return false;
    if (window.providerIds && (!model || !window.providerIds.includes(model.split("/")[0] ?? ""))) {
      return false;
    }
    switch (provider.driver) {
      case "antigravity": {
        const group = window.id.match(/^(gemini|3p)-/)?.[1];
        return !group || (family !== undefined && (group === "gemini") === (family === "gemini"));
      }
      case "claudeAgent":
        return windowLimitsModel(window, model);
      case "codex":
        return window.id !== "individual" || !hasCodexPlanWindows;
      default:
        return true;
    }
  });
}

export function usageWindowReading(
  window: ServerProviderUsageWindow,
  limits: ServerProviderUsageLimits,
  now: number,
): UsageWindowReading {
  const checkedAt = windowObservedAt(window, limits.checkedAt);
  const limitAt = window.resetsAt ? Date.parse(window.resetsAt) : Infinity;
  return {
    id: window.id,
    kind: window.kind,
    usedPercent: window.usedPercent,
    resetsAt: window.resetsAt ?? null,
    checkedAt,
    ...(window.notStarted ? { notStarted: true } : {}),
    ...(window.windowDurationMins !== undefined ? { durationMins: window.windowDurationMins } : {}),
    state: now >= limitAt || now >= Date.parse(checkedAt) + cadence(window) ? "stale" : "fresh",
  };
}

interface WindowVerdict {
  readonly answer: UsageCheckResult["answer"];
  readonly window: UsageWindowReading;
  readonly bound: number | null;
  readonly dueAt: number;
}

function assessWindow(
  window: ServerProviderUsageWindow,
  limits: ServerProviderUsageLimits,
  requested: number,
  pace: number,
  now: number,
): WindowVerdict {
  const reading = usageWindowReading(window, limits, now);
  const observed = Date.parse(reading.checkedAt);
  const knownReset = window.resetsAt ? Date.parse(window.resetsAt) : null;
  const duration = (window.windowDurationMins ?? 0) * MINUTE_MS;
  const end = knownReset ?? observed + (duration || cadence(window));
  const ceiling = 100 - requested;
  if (now >= end) return { answer: "unknown", window: reading, bound: null, dueAt: now };
  if (window.usedPercent > ceiling) {
    const retryAt = knownReset ?? Math.min(end, observed + cadence(window));
    return now < retryAt
      ? { answer: "no", window: reading, bound: window.usedPercent, dueAt: retryAt }
      : { answer: "unknown", window: reading, bound: null, dueAt: now };
  }

  const rate = duration > 0 ? (pace * 100) / duration : null;
  const elapsed = Math.max(0, now - observed);
  const bound =
    rate === null
      ? elapsed === 0
        ? window.usedPercent
        : null
      : Math.min(100, window.usedPercent + rate * elapsed);
  const crossing =
    rate === null ? observed + 1 : Math.floor(observed + (ceiling - window.usedPercent) / rate) + 1;
  return {
    answer: bound !== null && bound <= ceiling ? "yes" : "unknown",
    window: reading,
    bound,
    dueAt: Math.min(end, crossing),
  };
}

export function assessUsage(
  provider: ServerProvider,
  limits: ServerProviderUsageLimits | undefined,
  model: string | null,
  requested: number,
  pace: number,
  now: number,
): WindowVerdict | undefined {
  if (!limits) return undefined;
  const evaluations = applicableUsageWindows(provider, limits, model).map((window) =>
    assessWindow(window, limits, requested, pace, now),
  );
  const no = evaluations.filter((entry) => entry.answer === "no").sort((a, b) => b.dueAt - a.dueAt);
  if (no[0]) return no[0];
  const unknown = evaluations.find((entry) => entry.answer === "unknown");
  if (unknown) return unknown;
  // Partial push data can prove exhaustion, but absence of undisclosed windows cannot prove yes.
  if (limits.unavailable) return undefined;
  return evaluations.reduce<WindowVerdict | undefined>(
    (earliest, entry) => (!earliest || entry.dueAt < earliest.dueAt ? entry : earliest),
    undefined,
  );
}

export function nextQuotaDisplayRead(
  limits: ServerProviderUsageLimits | undefined,
  now: number,
): number {
  // Session updates can carry recent windows before the first complete account read.
  if (!limits?.windows.length || limits.unavailable?.reason === "probeFailed") return now;
  return Math.min(
    ...limits.windows.map((window) => {
      const checkedAt = Date.parse(windowObservedAt(window, limits.checkedAt));
      const reset = window.resetsAt ? Date.parse(window.resetsAt) : Infinity;
      return Math.min(reset, checkedAt + cadence(window));
    }),
  );
}
