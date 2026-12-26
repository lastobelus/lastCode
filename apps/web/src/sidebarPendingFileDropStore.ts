import { create } from "zustand";
import type { HistoryState, RouterHistory } from "@tanstack/react-router";

import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import type { ComposerThreadTarget } from "./composerDraftStore";
import { onNavigationBlocked } from "./lib/navigationBlockers";

declare module "@tanstack/react-router" {
  interface HistoryState {
    sidebarFileDropId?: string;
  }
}

let nextFileDropNavigationId = 0;

/** Compare both ids; scopedThreadKey can collide when ids contain colons. */
export function isSameFileDropTarget(a: ComposerThreadTarget, b: ComposerThreadTarget): boolean {
  if (typeof a === "string" || typeof b === "string") return a === b;
  return a.environmentId === b.environmentId && a.threadId === b.threadId;
}

export interface SidebarPendingFileDrop {
  id: string;
  target: ComposerThreadTarget;
  files: File[];
}

interface SidebarPendingFileDropStoreState {
  pending: SidebarPendingFileDrop[];
  queuePendingFileDrop: (entry: Omit<SidebarPendingFileDrop, "id">) => string;
  clearPendingFileDrop: (id: string) => void;
  clearPendingFileDropsForThread: (threadRef: ScopedThreadRef) => void;
  consumePendingFileDrop: (target: ComposerThreadTarget) => File[] | null;
}

let nextPendingFileDropId = 0;

export const useSidebarPendingFileDropStore = create<SidebarPendingFileDropStoreState>()(
  (set, get) => ({
    pending: [],
    queuePendingFileDrop: (entry) => {
      const id = `sidebar-file-drop-${(nextPendingFileDropId += 1)}`;
      set((state) => ({ pending: [...state.pending, { ...entry, id }] }));
      return id;
    },
    clearPendingFileDrop: (id) => {
      set((state) => ({ pending: state.pending.filter((drop) => drop.id !== id) }));
    },
    clearPendingFileDropsForThread: (threadRef) => {
      set((state) => ({
        pending: state.pending.filter((drop) => !isSameFileDropTarget(drop.target, threadRef)),
      }));
    },
    consumePendingFileDrop: (target) => {
      const matches = get().pending.filter((drop) => isSameFileDropTarget(drop.target, target));
      if (matches.length === 0) {
        return null;
      }
      const matchedIds = new Set(matches.map((drop) => drop.id));
      set((state) => ({ pending: state.pending.filter((drop) => !matchedIds.has(drop.id)) }));
      return matches.flatMap((drop) => drop.files);
    },
  }),
);

export async function queueSidebarFileDrop(
  router: {
    readonly history: RouterHistory;
    readonly state: { readonly location: { readonly pathname: string } };
  },
  targetPathname: string,
  target: ComposerThreadTarget,
  files: File[],
  navigate: (state: HistoryState) => Promise<void>,
): Promise<void> {
  const drops = useSidebarPendingFileDropStore.getState();
  if (targetPathname === router.state.location.pathname) {
    drops.queuePendingFileDrop({ target, files });
    return;
  }

  // Hand files to the composer only when this drop's own history entry commits. TanStack
  // can settle the navigation early or leave it pending when a blocker declines the push.
  const navigationId = `sidebar-file-drop-${(nextFileDropNavigationId += 1)}`;
  const settled = Promise.withResolvers<void>();
  let queuedId: string | null = null;
  const unsubscribeCommit = router.history.subscribe(({ location }) => {
    if (location.state.sidebarFileDropId !== navigationId) return;
    if (queuedId === null) queuedId = drops.queuePendingFileDrop({ target, files });
    settled.resolve();
  });
  const unsubscribeBlocked = onNavigationBlocked(router.history, (state) => {
    if (state.sidebarFileDropId === navigationId) settled.resolve();
  });
  navigate({ sidebarFileDropId: navigationId }).catch(() => {
    if (queuedId !== null) drops.clearPendingFileDrop(queuedId);
    settled.resolve();
  });
  await settled.promise;
  unsubscribeCommit();
  unsubscribeBlocked();
}
