import { useAtomValue } from "@effect/atom-react";
import {
  parseScopedThreadKey,
  scopedThreadKey,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { type EnvironmentId, type ScopedThreadRef, type ThreadId } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import * as Option from "effect/Option";
import { createContext } from "react";
import { create } from "zustand";
import { environmentCatalog } from "~/connection/catalog";
import { useLastCodeSidebarRoute } from "~/components/sidebar/useLastCodeSidebarRoute";
import { serverEnvironment } from "~/state/server";
import { environmentSnapshotAtom } from "~/state/shell";
import { environmentThreadShells, threadFamilies } from "~/state/threads";
import { openDocketAtoms } from "../openDocketAtoms";

export const useReadyAsksFilter = create<{ active: boolean; setActive: (active: boolean) => void }>(
  (set) => ({
    active: false,
    setActive: (active) => set({ active }),
  }),
);

export type ReadyMatches = ReadonlySet<string> | null;
export const ReadyMatchesContext = createContext<ReadyMatches>(null);

export function readyAsksAreComplete(
  known: boolean,
  matches: readonly ScopedThreadRef[],
  resolve: (ref: ScopedThreadRef) => { archivedAt: string | null; deletedAt: string | null } | null,
) {
  return (
    known &&
    matches.every((ref) => {
      const shell = resolve(ref);
      return shell !== null && shell.archivedAt === null && shell.deletedAt === null;
    })
  );
}

export function matchesReadyAsks(
  matches: ReadyMatches,
  thread: { readonly id: ThreadId; readonly environmentId: ScopedThreadRef["environmentId"] },
) {
  return (
    matches === null ||
    matches.has(scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)))
  );
}

export function readyThreadIsVisible(
  thread: Pick<EnvironmentThreadShell, "archivedAt" | "deletedAt" | "source"> | null,
  active: boolean,
  hiddenTags: readonly string[] | null,
  hiddenByAnnotation: boolean,
) {
  if (thread === null || thread.archivedAt !== null || thread.deletedAt !== null) return false;
  if (active) return true;
  return !hiddenByAnnotation && !thread.source.tags?.some((tag) => hiddenTags?.includes(tag));
}

const readyPopulation = Atom.make((get) => {
  const catalog = get(environmentCatalog.catalogValueAtom);
  const counts = new Map<string, number>();
  let known = catalog.isReady;
  for (const environmentId of catalog.entries.keys()) {
    const ready = get(openDocketAtoms.ready(environmentId));
    if (ready === null) {
      known = false;
      continue;
    }
    for (const [threadId, count] of ready) {
      counts.set(scopedThreadKey(scopeThreadRef(environmentId, threadId)), count);
    }
  }
  return { known, counts };
}).pipe(Atom.setIdleTTL(0));

const readyKeys = Atom.make((get) => {
  const { counts } = get(readyPopulation);
  const previous = Option.getOrUndefined(get.self<ReadonlySet<string>>());
  if (previous?.size === counts.size && [...counts.keys()].every((key) => previous.has(key))) {
    return previous;
  }
  return new Set(counts.keys());
}).pipe(Atom.setIdleTTL(0));

const readyThreadRefs = Atom.make((get) =>
  [...get(readyKeys)].flatMap((key) => {
    const ref = parseScopedThreadKey(key);
    return ref === null ? [] : [ref];
  }),
).pipe(Atom.setIdleTTL(0));

const visibleReadyKeys = Atom.family((activeKey: string | null) =>
  Atom.make((get) => {
    const visibleKeys = new Set<string>();
    for (const ref of get(readyThreadRefs)) {
      const key = scopedThreadKey(ref);
      const shell = get(environmentThreadShells.threadShellAtom(ref));
      if (
        readyThreadIsVisible(
          shell,
          key === activeKey,
          get(serverEnvironment.hiddenThreadTagsAtom(ref.environmentId)),
          get(environmentThreadShells.annotationHiddenThreadKeysAtom).has(key),
        )
      )
        visibleKeys.add(key);
    }
    const previous = Option.getOrUndefined(get.self<ReadonlySet<string>>());
    return previous?.size === visibleKeys.size && [...visibleKeys].every((key) => previous.has(key))
      ? previous
      : visibleKeys;
  }).pipe(Atom.setIdleTTL(0)),
);

const unfiltered = Atom.make(null);

export function useReadyMatches() {
  const active = useReadyAsksFilter((state) => state.active);
  const { routeThreadKey } = useLastCodeSidebarRoute();
  return useAtomValue(active ? visibleReadyKeys(routeThreadKey) : unfiltered);
}

const nativeShellIds = Atom.family((id: EnvironmentId) => {
  const threads = Atom.map(environmentSnapshotAtom(id), (snapshot) => snapshot?.threads);
  return Atom.map(threads, (rows) => new Set(rows?.map((thread) => thread.id)));
});

export const missingReadyThreadRefs = Atom.make((get) => {
  const missing = get(readyThreadRefs).filter(
    ({ environmentId, threadId }) => !get(nativeShellIds(environmentId)).has(threadId),
  );
  const previous = Option.getOrUndefined(get.self<ReadonlyArray<ScopedThreadRef>>());
  return previous?.length === missing.length &&
    missing.every((ref, index) => ref === previous[index])
    ? previous
    : missing;
}).pipe(Atom.setIdleTTL(0));

export const readyAsksComplete = Atom.make((get) =>
  readyAsksAreComplete(get(readyPopulation).known, get(readyThreadRefs), (ref) =>
    get(environmentThreadShells.threadShellAtom(ref)),
  ),
).pipe(Atom.setIdleTTL(0));

const readyAsksTotal = Atom.family((activeKey: string | null) =>
  Atom.make((get) => {
    const { counts } = get(readyPopulation);
    return [...get(visibleReadyKeys(activeKey))].reduce(
      (total, key) => total + (counts.get(key) ?? 0),
      0,
    );
  }).pipe(Atom.setIdleTTL(0)),
);

export function useReadyAsksTotal() {
  const { routeThreadKey } = useLastCodeSidebarRoute();
  return useAtomValue(readyAsksTotal(routeThreadKey));
}

const readyShellRows = Atom.family((key: string) => {
  const ref = parseScopedThreadKey(key);
  return Atom.make((get) => {
    if (ref === null) return [];
    const result = get(threadFamilies.familyAtom(ref.environmentId, ref.threadId));
    if (!AsyncResult.isSuccess(result)) return [];
    const { snapshotSequence, threads } = result.value;
    const thread = threads.find((row) => row.id === ref.threadId);
    return thread === undefined ? [] : [{ snapshotSequence, threads: [thread] }];
  }).pipe(Atom.setIdleTTL(0));
});

export const mountReadyThreadShell = Atom.family((key: string) =>
  Atom.make((get) => {
    const ref = parseScopedThreadKey(key);
    if (ref !== null) {
      get.addFinalizer(
        threadFamilies.mountRows(
          get.registry,
          ref.environmentId,
          `ready-asks:${key}`,
          readyShellRows(key),
        ),
      );
    }
    return null;
  }).pipe(Atom.setIdleTTL(0)),
);
