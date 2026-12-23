import { useAtomValue } from "@effect/atom-react";
import { getThreadListOrderedSection } from "@t3tools/client-runtime/state/thread-list";
import { createPendingThreadOrderHold } from "@t3tools/client-runtime/state/thread-order-hold";
import { Atom } from "effect/reactivity";
import { filterLastCodeAnnotationThreadRows } from "../features/threads/lastCodeAnnotationThreadLists";
import type { PendingThreadOrder } from "../features/threads/threadOrder";

import { appAtomRegistry } from "./atom-registry";
import { environmentServerConfigsAtom } from "./server";
import { steadyAnnotationHiddenThreadKeysAtom, steadyNavigationThreadShellsAtom } from "./threads";
import { queuedThreadKeysAtom } from "./use-thread-outbox";

export const threadArrangementOpenAtom = Atom.make(false).pipe(Atom.keepAlive);

export const threadDropBusyAtom = Atom.make(false).pipe(Atom.keepAlive);

const retainedThreadKeyAtom = Atom.make<string | null>(null);

const orderCandidatesAtom = Atom.make((get) =>
  filterLastCodeAnnotationThreadRows(
    get(steadyNavigationThreadShellsAtom),
    get(steadyAnnotationHiddenThreadKeysAtom),
    get(retainedThreadKeyAtom),
  ),
);

const hold = createPendingThreadOrderHold({
  registry: appAtomRegistry,
  threadsAtom: orderCandidatesAtom,
  orderedSection: getThreadListOrderedSection,
  serverConfigsAtom: environmentServerConfigsAtom,
  queuedThreadKeysAtom,
  label: "mobile:pending-thread-order",
});

export const { pendingThreadOrderAtom, getPendingThreadOrder } = hold;

export function beginPendingThreadOrder(
  pending: PendingThreadOrder,
  retainedThreadKey: string | null = null,
) {
  appAtomRegistry.set(retainedThreadKeyAtom, retainedThreadKey);
  return hold.beginPendingThreadOrder(pending);
}

export function usePendingThreadOrder() {
  return useAtomValue(pendingThreadOrderAtom);
}
