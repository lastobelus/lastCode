import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import { environmentCatalog } from "../connection/catalog";
import { isAppActive, subscribeAppState } from "../lib/appState";
import { appAtomRegistry } from "../state/atom-registry";
import { environmentPresentations } from "../state/presentation";
import { serverEnvironment } from "../state/server";
import { environmentShell } from "../state/shell";
import { installGatedSubscriptionUsageRefresh } from "./subscriptionUsageWidgetGate";
import { subscriptionUsageWidgetPresence } from "./subscriptionUsageWidgetPresence";
import { makeSubscriptionWidgetQuotaRefresh } from "@t3tools/client-runtime/state/lastcode-subscription-widget-quota";

// A shell that failed never goes live, and its environment still needs fresh quotas.
const shellSettledAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const shell = get(environmentShell.stateValueAtom(environmentId));
    return shell.status === "live" || Option.isSome(shell.error);
  }),
);

const quotaRefresh = makeSubscriptionWidgetQuotaRefresh(
  appAtomRegistry,
  serverEnvironment,
  environmentPresentations.presentationsAtom,
  shellSettledAtom,
);

/**
 * App-lifetime worker that keeps provider quotas fresh for the usage widget:
 * on resume, on every connection change, and on a fixed interval while active
 * and a SubscriptionUsage home-screen widget is installed.
 */
export function installSubscriptionUsageRefresh(): () => void {
  return installGatedSubscriptionUsageRefresh({
    isAppActive,
    isCatalogReady: () => appAtomRegistry.get(environmentCatalog.catalogValueAtom).isReady,
    getRefreshableEnvironments: quotaRefresh.getTargets,
    refreshEnvironment: quotaRefresh.refreshTarget,
    subscribeCatalog: (onChange) =>
      appAtomRegistry.subscribe(environmentCatalog.catalogValueAtom, onChange),
    subscribeEnvironments: quotaRefresh.subscribeTargets,
    subscribeAppState,
    widgetPresence: subscriptionUsageWidgetPresence,
  });
}
