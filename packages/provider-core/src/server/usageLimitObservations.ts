// @effect-diagnostics-next-line nodeBuiltinImport:off -- Account keys are derived in synchronous snapshot merges.
import * as NodeCrypto from "node:crypto";
import type {
  ServerProvider,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts";
import { preserveUsageWindowReset } from "@t3tools/shared/usageLimits";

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

export function withNativeUsageAccount(
  provider: ServerProvider,
  usage: ServerProviderUsageLimits,
): ServerProviderUsageLimits {
  const accountKey = nativeUsageReportAccount(provider);
  return accountKey && accountKey !== usage.accountKey ? { ...usage, accountKey } : usage;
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
  if (published.accountKey && probed.accountKey && published.accountKey !== probed.accountKey) {
    // An email-only reading cannot prove it measured the newly reported workspace.
    return probed;
  }
  const accountKey = probed.accountKey ?? published.accountKey;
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
    if (!window.instanceLocal && Date.parse(observedAt) > probeTime) {
      windows.set(window.id, { ...window, observedAt });
    }
  }
  const newest =
    Date.parse(published.checkedAt) > probeTime ? published.checkedAt : probed.checkedAt;
  return {
    ...probed,
    checkedAt: newest,
    windows: [...windows.values()].map((window) =>
      !window.observedAt && newest !== probed.checkedAt
        ? { ...window, observedAt: probed.checkedAt }
        : window,
    ),
    ...(newest !== probed.checkedAt ? { lastFullCheckedAt: probed.checkedAt } : {}),
    ...(accountKey ? { accountKey } : {}),
  };
}
