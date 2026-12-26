import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { refreshUsageLimits, makeMissingLimitsRefresh } from "@t3tools/client-runtime/state/usage";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { serverEnvironment } from "../../state/server.ts";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";

/**
 * Whether the last finished limits refresh for an environment failed. Not kept
 * alive: the limits view mounts it, and leaving the view forgets old failures.
 */
const limitsRefreshFailedAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(false).pipe(Atom.withLabel(`nitro:limits-refresh-failed:${environmentId}`)),
);

export async function refreshEnvironmentLimits(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  options: { readonly automatic?: boolean; readonly instanceId?: ProviderInstanceId } = {},
): Promise<void> {
  const refresh = () =>
    runAtomCommand(
      registry,
      serverEnvironment.refreshProviders,
      {
        environmentId,
        input: {
          limitsOnly: true,
          fresh: options.automatic !== true,
          ...(options.instanceId ? { instanceId: options.instanceId } : {}),
        },
      },
      { reportFailure: false },
    );
  const result = options.instanceId
    ? await refresh()
    : await refreshUsageLimits(environmentId, refresh, options.automatic);
  if (result === undefined) return;
  registry.set(limitsRefreshFailedAtom(environmentId), result._tag === "Failure");
}

export const limitsAutoRefreshSetAtom = makeMissingLimitsRefresh(serverEnvironment);

export function environmentIdsKey(environmentIds: Iterable<EnvironmentId>): string {
  return [...environmentIds].sort().join(",");
}

function splitEnvironmentIds(key: string): EnvironmentId[] {
  return key === "" ? [] : key.split(",").map((id) => EnvironmentId.make(id));
}

export const limitsRefreshFailuresAtom = Atom.family((environmentIds: string) =>
  Atom.make((get) =>
    splitEnvironmentIds(environmentIds).filter((environmentId) =>
      get(limitsRefreshFailedAtom(environmentId)),
    ),
  ),
);
