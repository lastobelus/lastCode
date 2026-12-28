// oxlint-disable-next-line effecttsgo/node-builtin-import -- Account keys are derived in synchronous snapshot merges.
import * as NodeCrypto from "node:crypto";
import type { ServerProvider } from "@t3tools/contracts/server";
import type {
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts/providerUsageLimits";

const LocalUsageProbe = Symbol("LocalUsageProbe");
type LocalUsageProbe = Pick<ServerProviderUsageLimits, "checkedAt" | "windows"> & {
  readonly accountKey: string;
};

export function readLocalUsageProbe(
  limits: ServerProviderUsageLimits | undefined,
): LocalUsageProbe | undefined {
  return (
    limits as (ServerProviderUsageLimits & { [LocalUsageProbe]?: LocalUsageProbe }) | undefined
  )?.[LocalUsageProbe];
}

function withLocalUsageProbe(
  limits: ServerProviderUsageLimits,
  probe: LocalUsageProbe | undefined,
): ServerProviderUsageLimits {
  // Only live probe results carry provenance. It must not survive serialization or projection.
  return probe ? Object.defineProperty(limits, LocalUsageProbe, { value: probe }) : limits;
}

export function recordLocalUsageProbe(
  limits: ServerProviderUsageLimits,
  accountKey: string,
): ServerProviderUsageLimits {
  const { checkedAt, windows } = limits;
  return withLocalUsageProbe(
    { ...limits, accountKey },
    limits.unavailable || limits.needsUsageAccess || windows.length === 0
      ? undefined
      : { accountKey, checkedAt, windows },
  );
}

export function retainLocalUsageProbe(
  limits: ServerProviderUsageLimits,
  source: ServerProviderUsageLimits | undefined,
): ServerProviderUsageLimits {
  return withLocalUsageProbe(limits, readLocalUsageProbe(source));
}

export function usageAccountKey(
  driver: string,
  identity: { readonly email?: string | undefined; readonly workspaceId?: string | undefined },
): string | undefined {
  const email = identity.email?.trim().toLowerCase();
  const workspace = identity.workspaceId?.trim();
  const account = driver === "codex" ? workspace || email : email;
  if (!account) return undefined;
  const scope = driver === "claudeAgent" ? (workspace ?? "") : "";
  return NodeCrypto.createHash("sha256")
    .update(JSON.stringify([driver, account, scope]))
    .digest("hex");
}

export function bindUsageProbeAccount(
  provider: ServerProvider,
  usage: ServerProviderUsageLimits,
  observedIdentity: Parameters<typeof usageAccountKey>[1] | undefined,
): ServerProviderUsageLimits {
  if (provider.driver !== "codex" && provider.driver !== "claudeAgent") return usage;
  const expected = nativeUsageReportAccount(provider);
  const observed = observedIdentity && usageAccountKey(provider.driver, observedIdentity);
  if (observed && observed === expected) return recordLocalUsageProbe(usage, observed);
  const { accountKey: _unverified, ...snapshot } = usage;
  return snapshot;
}

export function nativeUsageReportAccount(provider: ServerProvider): string | undefined {
  return provider.auth.status === "authenticated" &&
    !provider.auth.endpoint &&
    (provider.driver === "codex" || provider.driver === "claudeAgent")
    ? usageAccountKey(provider.driver, provider.auth)
    : undefined;
}

export function windowObservedAt(
  window: ServerProviderUsageWindow,
  snapshotCheckedAt: string,
): string {
  return window.observedAt ?? snapshotCheckedAt;
}

export function reconcileUsageProbe(
  published: ServerProviderUsageLimits,
  probed: ServerProviderUsageLimits,
): ServerProviderUsageLimits {
  if (published.accountKey !== probed.accountKey) {
    // An email-only reading cannot prove it measured the newly reported workspace.
    return probed;
  }
  const accountKey = probed.accountKey;
  const lastFullCheck = published.lastFullCheckedAt ?? published.checkedAt;
  if (!published.unavailable && Date.parse(lastFullCheck) > Date.parse(probed.checkedAt)) {
    return published;
  }
  const previous = new Map(published.windows.map((window) => [window.id, window]));
  const probeTime = Date.parse(probed.checkedAt);
  const windows = new Map(
    probed.windows.map((window) => [
      window.id,
      preserveUsageWindowReset(window, previous.get(window.id), probed.checkedAt),
    ]),
  );
  for (const window of published.windows) {
    const observedAt = windowObservedAt(window, published.checkedAt);
    if (Date.parse(observedAt) > probeTime) {
      windows.set(window.id, { ...window, observedAt });
    }
  }
  const newest =
    Date.parse(published.checkedAt) > probeTime ? published.checkedAt : probed.checkedAt;
  return retainLocalUsageProbe(
    {
      ...probed,
      checkedAt: newest,
      windows: [...windows.values()].map((window) =>
        !window.observedAt && newest !== probed.checkedAt
          ? { ...window, observedAt: probed.checkedAt }
          : window,
      ),
      ...(newest !== probed.checkedAt ? { lastFullCheckedAt: probed.checkedAt } : {}),
      ...(accountKey ? { accountKey } : {}),
    },
    probed,
  );
}

export function preserveUsageWindowReset(
  next: ServerProviderUsageWindow,
  previous: ServerProviderUsageWindow | undefined,
  observedAt: string,
): ServerProviderUsageWindow {
  return !next.notStarted &&
    next.kind === previous?.kind &&
    (next.windowDurationMins === undefined ||
      previous.windowDurationMins === undefined ||
      next.windowDurationMins === previous.windowDurationMins) &&
    next.resetsAt === undefined &&
    previous.resetsAt !== undefined &&
    Date.parse(previous.resetsAt) > Date.parse(observedAt)
    ? { ...next, resetsAt: previous.resetsAt }
    : next;
}

export function mergeAccountUsageWindows(
  preferred: ServerProviderUsageLimits,
  other: ServerProviderUsageLimits,
): ServerProviderUsageLimits {
  if (!preferred.accountKey || preferred.accountKey !== other.accountKey) return preferred;
  const fullCheck = (limits: ServerProviderUsageLimits) =>
    limits.lastFullCheckedAt ?? limits.checkedAt;
  const [baseline, secondary] =
    !other.unavailable && Date.parse(fullCheck(other)) > Date.parse(fullCheck(preferred))
      ? [other, preferred]
      : [preferred, other];
  const checkedAt =
    Date.parse(baseline.checkedAt) > Date.parse(secondary.checkedAt)
      ? baseline.checkedAt
      : secondary.checkedAt;
  const windows = new Map(
    baseline.windows.map((window) => [
      window.id,
      { ...window, observedAt: window.observedAt ?? baseline.checkedAt },
    ]),
  );
  for (const window of secondary.windows) {
    const observedAt = window.observedAt ?? secondary.checkedAt;
    const existing = windows.get(window.id);
    if (Date.parse(observedAt) > Date.parse(existing?.observedAt ?? fullCheck(baseline))) {
      windows.set(window.id, {
        ...preserveUsageWindowReset(window, existing, observedAt),
        observedAt,
      });
    } else if (existing) {
      windows.set(window.id, {
        ...preserveUsageWindowReset(existing, window, existing.observedAt),
        observedAt: existing.observedAt,
      });
    }
  }
  return {
    ...preferred,
    checkedAt,
    lastFullCheckedAt: fullCheck(baseline),
    windows: Array.from(windows.values()),
  };
}
