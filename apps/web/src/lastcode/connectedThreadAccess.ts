import { useAtomValue } from "@effect/atom-react";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentSummaries } from "~/state/presentation";
import { readEnvironmentScope, useEnvironmentScope } from "~/state/session";

export function canReadConnectedThread(environmentId: EnvironmentId): boolean {
  return (
    appAtomRegistry.get(environmentSummaries.connectedEnvironmentIdsAtom).includes(environmentId) &&
    readEnvironmentScope(environmentId, AuthOrchestrationReadScope)
  );
}

export function useCanReadConnectedThread(environmentId: EnvironmentId | null) {
  const connected = useAtomValue(
    environmentSummaries.connectedEnvironmentIdsAtom,
    (ids) => environmentId !== null && ids.includes(environmentId),
  );
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  return connected && canRead;
}
