import { useAtomValue } from "@effect/atom-react";
import {
  parseScopedThreadKey,
  scopedThreadKey,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { threadFamilyRead } from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadFamily } from "@t3tools/contracts/orchestrationV2";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { createContext } from "react";
import { create } from "zustand";
import { environmentCatalog } from "~/connection/catalog";
import { environmentShell, environmentSnapshotAtom } from "~/state/shell";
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

const isOpenThread = (thread: Pick<EnvironmentThreadShell, "archivedAt" | "deletedAt"> | null) =>
  thread !== null && thread.archivedAt === null && thread.deletedAt === null;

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

const visibleReadyKeys = Atom.make((get) => {
  const visibleKeys = new Set<string>();
  for (const ref of get(readyThreadRefs)) {
    if (isOpenThread(get(environmentThreadShells.threadShellAtom(ref))))
      visibleKeys.add(scopedThreadKey(ref));
  }
  const previous = Option.getOrUndefined(get.self<ReadonlySet<string>>());
  return previous?.size === visibleKeys.size && [...visibleKeys].every((key) => previous.has(key))
    ? previous
    : visibleKeys;
}).pipe(Atom.setIdleTTL(0));

const unfiltered = Atom.make(null);

export function useReadyMatches() {
  const active = useReadyAsksFilter((state) => state.active);
  return useAtomValue(active ? visibleReadyKeys : unfiltered);
}

const nativeShellIds = Atom.family((id: EnvironmentId) => {
  const threads = Atom.map(environmentSnapshotAtom(id), (snapshot) => snapshot?.threads);
  return Atom.map(threads, (rows) => new Set(rows?.map((thread) => thread.id)));
});

const missingReadyThreadRefs = Atom.make((get) => {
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

export const readyAsksTotal = Atom.make((get) =>
  [...get(readyPopulation).counts.values()].reduce((total, count) => total + count, 0),
).pipe(Atom.setIdleTTL(0));

export const missingReadyThreadEnvironments = Atom.make((get) => {
  const ids = [...new Set(get(missingReadyThreadRefs).map(({ environmentId }) => environmentId))];
  const previous = Option.getOrUndefined(get.self<readonly EnvironmentId[]>());
  return previous?.length === ids.length && ids.every((id, index) => id === previous[index])
    ? previous
    : ids;
}).pipe(Atom.setIdleTTL(0));

export function collectReadyFamilies(
  missingIds: readonly ThreadId[],
  previousReads: ReadonlySet<ThreadId>,
  read: (id: ThreadId) => AsyncResult.AsyncResult<OrchestrationV2ThreadFamily, unknown>,
  allowNewRead = true,
) {
  const remaining = new Set(missingIds);
  const queried = new Set<ThreadId>();
  const failed: ThreadId[] = [];
  const rows: OrchestrationV2ThreadFamily[] = [];
  let pending = false;
  // Keep prior reads mounted during a retry. Start one new family read at a time in this environment.
  for (const id of new Set([...previousReads, ...missingIds])) {
    if (!remaining.has(id) || ((!allowNewRead || pending) && !previousReads.has(id))) continue;
    queried.add(id);
    const result = read(id);
    const status = threadFamilyRead(result);
    pending ||= status === "pending";
    if (status === "failed") failed.push(id);
    if (AsyncResult.isSuccess(result)) {
      const { snapshotSequence, threads } = result.value;
      const matching = threads.filter((thread) => remaining.delete(thread.id));
      if (matching.length > 0) rows.push({ snapshotSequence, threads: matching });
    }
  }
  return { queried, pending, failed: failed.filter((id) => remaining.has(id)), rows };
}

const readyShellGeneration = Atom.family((environmentId: EnvironmentId) =>
  Atom.map(
    environmentShell.stateAtom(environmentId),
    (state) => AsyncResult.getOrElse(state, () => null)?.generation ?? 0,
  ),
);

type ReadyFamilyReads = ReturnType<typeof collectReadyFamilies> & { generation: number };
type ReadyFamilyEnvironments = ReadonlyMap<EnvironmentId, ReadyFamilyReads>;
const emptyReadyReads: ReadonlySet<ThreadId> = new Set();
const maxConcurrentFamilyReads = 4;

export function collectReadyFamilyEnvironments(
  environments: ReadonlyMap<EnvironmentId, { generation: number; ids: readonly ThreadId[] }>,
  previous: ReadyFamilyEnvironments,
  read: (
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ) => AsyncResult.AsyncResult<OrchestrationV2ThreadFamily, unknown>,
) {
  const pendingEnvironments = [...previous]
    .filter(([, result]) => result.pending)
    .map(([id]) => id);
  const results = new Map<EnvironmentId, ReadyFamilyReads>();
  let pending = 0;
  // Account for reads already in flight before starting work in the other environments.
  for (const id of new Set([...pendingEnvironments, ...environments.keys()])) {
    const environment = environments.get(id);
    if (environment === undefined) continue;
    const prior = previous.get(id);
    const { generation, ids } = environment;
    const result = collectReadyFamilies(
      ids,
      prior?.generation === generation ? prior.queried : emptyReadyReads,
      (threadId) => read(id, threadId),
      pending < maxConcurrentFamilyReads,
    );
    results.set(id, { ...result, generation });
    if (result.pending) pending += 1;
  }
  return { results, pending };
}

const readyShellFamilies = Atom.make((get) => {
  const previous = Option.getOrUndefined(
    get.self<ReturnType<typeof collectReadyFamilyEnvironments>>(),
  );
  const environments = new Map<EnvironmentId, { generation: number; ids: ThreadId[] }>();
  for (const { environmentId, threadId } of get(missingReadyThreadRefs)) {
    const entry = environments.get(environmentId);
    if (entry === undefined) {
      environments.set(environmentId, {
        generation: get(readyShellGeneration(environmentId)),
        ids: [threadId],
      });
    } else {
      entry.ids.push(threadId);
    }
  }
  return collectReadyFamilyEnvironments(
    environments,
    previous?.results ?? new Map(),
    (environmentId, threadId) => get(threadFamilies.familyAtom(environmentId, threadId)),
  );
}).pipe(Atom.setIdleTTL(0));

const emptyReadyFamilyRows: readonly OrchestrationV2ThreadFamily[] = [];
const readyShellRows = Atom.family((environmentId: EnvironmentId) =>
  Atom.map(
    readyShellFamilies,
    (result) => result.results.get(environmentId)?.rows ?? emptyReadyFamilyRows,
  ).pipe(Atom.setIdleTTL(0)),
);

export const mountReadyThreadShells = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    get.addFinalizer(
      threadFamilies.mountRows(
        get.registry,
        environmentId,
        "ready-asks",
        readyShellRows(environmentId),
      ),
    );
    return null;
  }).pipe(Atom.setIdleTTL(0)),
);

/** Reopening the filter retries failed reads. Keep them behind the first pass and one at a time. */
export const retryReadyThreadShells = Atom.make((get) => {
  const { registry } = get;
  const { results } = get.once(readyShellFamilies);
  return Effect.gen(function* () {
    for (const [environmentId, { failed }] of results) {
      for (const id of failed) {
        const ready = yield* AtomRegistry.toStream(registry, readyShellFamilies).pipe(
          Stream.filter((result) => result.pending === 0),
          Stream.runHead,
        );
        if (
          !Option.exists(
            ready,
            (result) => result.results.get(environmentId)?.failed.includes(id) === true,
          )
        )
          continue;
        threadFamilies.refresh(registry, environmentId, id);
        yield* AtomRegistry.getResult(registry, threadFamilies.familyAtom(environmentId, id), {
          suspendOnWaiting: true,
        }).pipe(Effect.ignore);
      }
    }
  });
}).pipe(Atom.setIdleTTL(0));
