import { useAtomValue } from "@effect/atom-react";
import { createOpenDocketAtoms } from "@t3tools/client-runtime/state/lastcode-open-docket";
import { AuthOrchestrationReadScope, type ScopedThreadRef } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { connectionAtomRuntime } from "~/connection/runtime";
import { useEnvironmentScope } from "~/state/session";

export const openDocketAtoms = createOpenDocketAtoms(connectionAtomRuntime);

const noListing = Atom.make(null);

export function useOpenDocketListing(thread: ScopedThreadRef | null) {
  const canRead = useEnvironmentScope(thread?.environmentId ?? null, AuthOrchestrationReadScope);
  const result = useAtomValue(
    thread !== null && canRead
      ? openDocketAtoms.open({
          environmentId: thread.environmentId,
          input: { threadId: thread.threadId },
        })
      : noListing,
  );
  return result !== null && AsyncResult.isSuccess(result) ? result.value : null;
}
