import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { sideThreadKindOf } from "@t3tools/client-runtime/side-thread";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import {
  threadRuntimeIsActive,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { formatSubagentDisplayTitle } from "@t3tools/client-runtime/state/subagent-display";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";
import { useEffect } from "react";
import type { RightPanelSurface } from "~/rightPanelStore";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useAnyEnvironmentHiding, useQuietThreadShellSelector } from "~/state/entities";
import { environmentThreadShells } from "~/state/threads";
import { useCanReadConnectedThread } from "./connectedThreadAccess";

type ThreadIdentity = NonNullable<Parameters<typeof sideThreadKindOf>[0]> & {
  readonly title: string;
};

const emptyIdentity = Atom.make<ThreadIdentity | null>(null);
const identityAtom = Atom.family((key: string) =>
  Atom.make<ThreadIdentity | null>(null).pipe(
    Atom.setIdleTTL(60_000),
    Atom.withLabel(`sidebar-panel-thread-identity:${key}`),
  ),
);

export function usePanelThreadIdentity(ref: ScopedThreadRef | null) {
  return useAtomValue(ref === null ? emptyIdentity : identityAtom(scopedThreadKey(ref)));
}

export function readPanelThreadTagHidden(ref: ScopedThreadRef): boolean {
  return appAtomRegistry.get(environmentThreadShells.hiddenThreadKeysAtom).has(threadKey(ref));
}

export function usePanelThreadVisibility(ref: ScopedThreadRef | null, listed: boolean) {
  const key = ref === null ? null : threadKey(ref);
  const hidden = useAtomValue(
    environmentThreadShells.hiddenThreadKeysAtom,
    (keys) => key !== null && keys.has(key),
  );
  const hiding = useAnyEnvironmentHiding();
  if (hidden) return "hidden";
  return ref !== null && !listed && hiding ? "unlisted" : "visible";
}

/** What a side chat tab's dot shows and its title's accessible name says. */
function selectTabState(
  shell: EnvironmentThreadShell | null,
): "needs approval" | "needs input" | "running" | null {
  if (shell === null) return null;
  if (shell.hasPendingApprovals || shell.pendingSubagentRequest === "approval") {
    return "needs approval";
  }
  if (shell.hasPendingUserInput || shell.pendingSubagentRequest === "user_input") {
    return "needs input";
  }
  return threadRuntimeIsActive(shell.runtime) ? "running" : null;
}

const selectTabTitle = (shell: EnvironmentThreadShell | null) => shell?.title ?? null;
const selectTabDeleted = (shell: EnvironmentThreadShell | null) => shell?.deletedAt != null;

export function usePanelThreadTab(ref: ScopedThreadRef | null, ordinaryOnly = false) {
  const shellTitle = useQuietThreadShellSelector(ref, selectTabTitle);
  const shellKind = useQuietThreadShellSelector(ref, sideThreadKindOf);
  const deleted = useQuietThreadShellSelector(ref, selectTabDeleted);
  const status = useQuietThreadShellSelector(ref, selectTabState);
  const fallback = usePanelThreadIdentity(ref);
  const visibility = usePanelThreadVisibility(ref, shellTitle !== null);
  const title = shellTitle ?? fallback?.title ?? null;
  const kind = shellTitle === null ? sideThreadKindOf(fallback) : shellKind;
  const isSubagent = kind === "subagent" || kind === "provider-subagent";
  if (
    title === null ||
    (ordinaryOnly && (kind !== null || deleted)) ||
    (kind === null && visibility !== "visible")
  ) {
    return { status: null, isSubagent: false, title: null };
  }
  return {
    status,
    isSubagent,
    title: isSubagent ? formatSubagentDisplayTitle(title) : title,
  };
}

export function usePanelThreadSurfaceTab(
  surface: RightPanelSurface,
  hostEnvironmentId: EnvironmentId | null,
) {
  const target = surface.kind === "connected-thread" ? surface.target : null;
  const canRead = useCanReadConnectedThread(target?.environmentId ?? null);
  const ref =
    surface.kind === "thread" && hostEnvironmentId !== null
      ? scopeThreadRef(hostEnvironmentId, surface.threadId)
      : canRead
        ? target
        : null;
  return usePanelThreadTab(ref, target !== null);
}

export function readPanelThreadKind(ref: ScopedThreadRef) {
  return sideThreadKindOf(appAtomRegistry.get(identityAtom(scopedThreadKey(ref))));
}

export function usePublishPanelThreadIdentity(
  ref: ScopedThreadRef,
  thread: ThreadIdentity | null | undefined,
) {
  const key = scopedThreadKey(ref);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes off-shell thread metadata to the tab and focus handlers without keeping the conversation subscription open
  useEffect(() => {
    if (thread === undefined) return;
    appAtomRegistry.set(
      identityAtom(key),
      thread === null
        ? null
        : {
            title: thread.title,
            lineage: thread.lineage,
            ...(thread.creationSource === undefined
              ? {}
              : { creationSource: thread.creationSource }),
          },
    );
  }, [key, thread]);
}
