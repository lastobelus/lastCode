import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { sideThreadKindOf } from "@t3tools/client-runtime/side-thread";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { formatSubagentDisplayTitle } from "@t3tools/client-runtime/state/subagent-display";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useEffect } from "react";
import type { RightPanelSurface } from "~/rightPanelStore";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useAnyEnvironmentHiding, useQuietThreadShell } from "~/state/entities";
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

export function usePanelThreadTab(ref: ScopedThreadRef | null, ordinaryOnly = false) {
  const shell = useQuietThreadShell(ref);
  const fallback = usePanelThreadIdentity(ref);
  const visibility = usePanelThreadVisibility(ref, shell !== null);
  const thread = shell ?? fallback;
  const kind = sideThreadKindOf(thread);
  const isSubagent = kind === "subagent" || kind === "provider-subagent";
  if (
    thread === null ||
    (ordinaryOnly && (kind !== null || shell?.deletedAt != null)) ||
    (kind === null && visibility !== "visible")
  ) {
    return { shell: null, isSubagent: false, title: null };
  }
  return {
    shell,
    isSubagent,
    title: isSubagent ? formatSubagentDisplayTitle(thread.title) : thread.title,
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
