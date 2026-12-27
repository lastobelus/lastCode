import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { sideThreadKindOf } from "@t3tools/client-runtime/side-thread";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg, type M } from "gt-react";
import { useRightPanelStore } from "~/rightPanelStore";
import type { AppRouter } from "~/router";
import { readThreadShell } from "~/state/entities";
import { readEnvironmentScope } from "~/state/session";
import { isThreadRoutePathname, resolveThreadRouteTarget } from "~/threadRoutes";
import { canReadConnectedThread } from "./connectedThreadAccess";
import { readPanelThreadTagHidden } from "./panelThreadIdentity";

export const OPEN_SIDEBAR_THREAD_IN_PANEL = "open-sidebar-thread-in-panel";

export function readSidebarThreadPaneHost(
  router: AppRouter,
  threadRef: ScopedThreadRef,
): ScopedThreadRef | null {
  const target = resolveThreadRouteTarget(router.state.matches.at(-1)?.params ?? {});
  if (target?.kind !== "server") return null;
  const hostRef = target.threadRef;
  const sameEnvironment = hostRef.environmentId === threadRef.environmentId;
  if (
    (sameEnvironment && hostRef.threadId === threadRef.threadId) ||
    !isThreadRoutePathname(router.latestLocation.pathname, hostRef) ||
    !(sameEnvironment
      ? readEnvironmentScope(threadRef.environmentId, AuthOrchestrationReadScope)
      : canReadConnectedThread(threadRef.environmentId))
  ) {
    return null;
  }
  const host = readThreadShell(hostRef);
  const thread = readThreadShell(threadRef);
  return host &&
    !host.deletedAt &&
    thread &&
    !thread.deletedAt &&
    !thread.worktreeCleanup &&
    !readPanelThreadTagHidden(threadRef) &&
    sideThreadKindOf(thread) === null
    ? hostRef
    : null;
}

export function sidebarThreadPaneMenuItem(
  router: AppRouter,
  hostRef: ScopedThreadRef | null,
  threadRef: ScopedThreadRef,
  m: M,
) {
  return hostRef && isCurrentHost(router, hostRef, threadRef)
    ? [{ id: OPEN_SIDEBAR_THREAD_IN_PANEL, label: m(msg("Open in side panel")) }]
    : [];
}

export function openSidebarThreadPane(
  router: AppRouter,
  hostRef: ScopedThreadRef | null,
  threadRef: ScopedThreadRef,
): boolean {
  if (!hostRef || !isCurrentHost(router, hostRef, threadRef)) return false;
  const panels = useRightPanelStore.getState();
  if (hostRef.environmentId === threadRef.environmentId) {
    panels.openThread(hostRef, threadRef.threadId);
  } else {
    panels.openConnectedThread(hostRef, threadRef);
  }
  return true;
}

function isCurrentHost(router: AppRouter, hostRef: ScopedThreadRef, threadRef: ScopedThreadRef) {
  const current = readSidebarThreadPaneHost(router, threadRef);
  return current !== null && scopedThreadKey(current) === scopedThreadKey(hostRef);
}
