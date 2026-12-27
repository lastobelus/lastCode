import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { isNativeQuotaRefreshTarget } from "@t3tools/shared/usageLimits";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { runAtomCommand } from "./runtime.ts";
import type { createServerEnvironmentAtoms } from "./server.ts";

export function makeSubscriptionWidgetQuotaRefresh(
  registry: AtomRegistry.AtomRegistry,
  server: Pick<
    ReturnType<typeof createServerEnvironmentAtoms>,
    "providersValueAtom" | "refreshProviders"
  >,
  environments: Atom.Atom<ReadonlyMap<EnvironmentId, { connection: { phase: string } }>>,
  shellSettled: (environmentId: EnvironmentId) => Atom.Atom<boolean>,
) {
  const targetsAtom = Atom.make((get) => {
    const targets = new Map<
      string,
      { environmentId: EnvironmentId; instanceId: ProviderInstanceId }
    >();
    for (const [environmentId, { connection }] of get(environments)) {
      // On cold start, wait for the thread list so quota reads cannot compete with it.
      if (connection.phase !== "connected" || !get(shellSettled(environmentId))) continue;
      const providers = get(server.providersValueAtom(environmentId)) ?? [];
      for (const provider of providers) {
        if (
          (provider.driver === "codex" || provider.driver === "claudeAgent") &&
          isNativeQuotaRefreshTarget(provider)
        ) {
          const { instanceId } = provider;
          targets.set(JSON.stringify([environmentId, instanceId]), { environmentId, instanceId });
        }
      }
    }
    return targets;
  }).pipe((atom) =>
    Atom.withEquality(
      atom,
      (previous, next) =>
        previous.size === next.size && [...previous.keys()].every((key) => next.has(key)),
    ),
  );
  return {
    getTargets: () => [...registry.get(targetsAtom).keys()],
    subscribeTargets: (onChange: () => void) =>
      registry.subscribe(targetsAtom, onChange, { immediate: true }),
    refreshTarget: async (id: string) => {
      const target = registry.get(targetsAtom).get(id);
      if (target === undefined) return;
      const { environmentId, instanceId } = target;
      await runAtomCommand(
        registry,
        server.refreshProviders,
        { environmentId, input: { instanceId, limitsOnly: true } },
        { reportFailure: false },
      );
    },
  };
}
