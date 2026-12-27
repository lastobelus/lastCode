import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { nativeQuotaRefreshTargets } from "@t3tools/shared/usageLimits";
import * as Atom from "effect/reactivity/Atom";

import { runAtomCommand } from "./runtime.ts";
import type { createServerEnvironmentAtoms } from "./server.ts";

export function makeMissingLimitsRefresh(
  server: Pick<ReturnType<typeof createServerEnvironmentAtoms>, "refreshProviders">,
) {
  // Keep each request mounted independently so a sibling's response cannot trigger a retry.
  const account = Atom.family((id: string) => {
    const [environmentId, instanceId] = JSON.parse(id) as [EnvironmentId, ProviderInstanceId];
    return Atom.make((get) => {
      return runAtomCommand(
        get.registry,
        server.refreshProviders,
        { environmentId, input: { limitsOnly: true, instanceId } },
        { reportFailure: false },
      );
    }).pipe(Atom.withRefresh("5 minutes"), Atom.setIdleTTL(0));
  });
  const selection = Atom.family((key: string) =>
    Atom.make((get) => {
      for (const id of JSON.parse(key) as string[]) get(account(id));
    }),
  );
  return (targets: ReturnType<typeof nativeQuotaRefreshTargets>) =>
    selection(
      JSON.stringify(
        targets
          .filter((target) => target.needsReading)
          .map((target) => target.id)
          .sort(),
      ),
    );
}
