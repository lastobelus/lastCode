import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { ThreadId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PreviewThreadLinkIntent } from "@t3tools/contracts/preview";
import { parseThreadLinkHref } from "@t3tools/shared/threadLinks";

import { previewStateAtom } from "~/previewStateStore";
import { rightPanelHostRef, useRightPanelStore } from "~/rightPanelStore";
import type { AppRouter } from "~/router";
import { appAtomRegistry, subscribeAtomChanges } from "~/rpc/atomRegistry";
import { environmentThreadShells } from "~/state/threads";
import { isThreadRoutePathname, safeThreadRouteParams } from "~/threadRoutes";

const WAIT_MS = 30_000;
const pendingByRouter = new WeakMap<AppRouter, { id: string; cancel: () => void }>();
let lastAppInputAt = 0;

export const getLastAppInputAt = () => lastAppInputAt;

export function trackBrowserThreadLinkInput() {
  const record = (event: Event) => {
    if (event.isTrusted)
      lastAppInputAt = Math.max(lastAppInputAt, performance.timeOrigin + event.timeStamp);
  };
  window.addEventListener("pointerdown", record, true);
  window.addEventListener("keydown", record, true);
  window.addEventListener("blur", record);
  document.addEventListener("visibilitychange", record);
  return () => {
    window.removeEventListener("pointerdown", record, true);
    window.removeEventListener("keydown", record, true);
    window.removeEventListener("blur", record);
    document.removeEventListener("visibilitychange", record);
    lastAppInputAt = 0;
  };
}

export interface BrowserThreadLinkSource {
  readonly threadId: string;
  readonly tabId: string;
  readonly signal?: AbortSignal;
}

export function handleBrowserThreadLinkIntent(
  router: AppRouter,
  href: string,
  environmentId: EnvironmentId,
  intent: PreviewThreadLinkIntent["intent"] | undefined,
  source: BrowserThreadLinkSource | undefined,
): boolean {
  const previous = pendingByRouter.get(router);
  if (intent?.state === "cancelled") {
    if (previous?.id === intent.id) previous.cancel();
    return true;
  }
  if (!intent) {
    previous?.cancel();
    return false;
  }
  const target = parseThreadLinkHref(href);
  if (
    !source ||
    source.signal?.aborted ||
    intent.inputAt < getLastAppInputAt() ||
    target === null ||
    target.environmentId === null
  )
    return true;
  const ref = { environmentId: target.environmentId, threadId: target.threadId };
  const params = safeThreadRouteParams(router, ref);
  if (!params || document.visibilityState !== "visible") return true;
  const now = performance.now();
  const remaining = Math.min(WAIT_MS, intent.inputAt + WAIT_MS - (performance.timeOrigin + now));
  if (remaining <= 0) return true;

  const sourceRef = { environmentId, threadId: ThreadId.make(source.threadId) };
  if (!isThreadRoutePathname(router.history.location.pathname, sourceRef)) return true;
  const sourceShellAtom = environmentThreadShells.threadShellAtom(sourceRef);
  if (appAtomRegistry.get(sourceShellAtom)?.connectionPhase !== "connected") return true;
  const previewAtom = previewStateAtom(scopedThreadKey(sourceRef));
  const preview = appAtomRegistry.get(previewAtom);
  if (!preview.sessions[source.tabId] || preview.activeTabId !== source.tabId) return true;
  previous?.cancel();
  const panelRef = rightPanelHostRef(sourceRef);
  const panelRevision = useRightPanelStore.getState().getUserActionRevision(panelRef);
  const shellAtom = environmentThreadShells.threadShellAtom(ref);
  const deadline = now + remaining;
  const cleanup: Array<() => void> = [];
  const cancel = () => {
    if (pendingByRouter.get(router)?.cancel !== cancel) return;
    pendingByRouter.delete(router);
    for (const stop of cleanup) stop();
  };
  pendingByRouter.set(router, { id: intent.id, cancel });
  const check = () => {
    if (pendingByRouter.get(router)?.cancel !== cancel) return;
    const current = appAtomRegistry.get(previewAtom);
    if (
      performance.now() >= deadline ||
      current.serverEpoch !== preview.serverEpoch ||
      current.activeTabId !== source.tabId ||
      !current.sessions[source.tabId] ||
      appAtomRegistry.get(sourceShellAtom)?.connectionPhase !== "connected" ||
      useRightPanelStore.getState().getUserActionRevision(panelRef) !== panelRevision
    ) {
      cancel();
      return;
    }
    const thread = appAtomRegistry.get(shellAtom);
    if (
      thread?.connectionPhase === "connected" &&
      thread.deletedAt === null &&
      thread.archivedAt === null
    ) {
      cancel();
      void router.navigate({ to: "/$environmentId/$threadId", params });
    }
  };
  const cancelOnInput = (event: Event) => {
    if (event.isTrusted) cancel();
  };
  window.addEventListener("pointerdown", cancelOnInput, true);
  window.addEventListener("keydown", cancelOnInput, true);
  window.addEventListener("blur", cancel);
  document.addEventListener("visibilitychange", cancel);
  source.signal?.addEventListener("abort", cancel);
  const timeout = setTimeout(cancel, remaining);
  cleanup.push(
    () => window.removeEventListener("pointerdown", cancelOnInput, true),
    () => window.removeEventListener("keydown", cancelOnInput, true),
    () => window.removeEventListener("blur", cancel),
    () => document.removeEventListener("visibilitychange", cancel),
    () => source.signal?.removeEventListener("abort", cancel),
    () => clearTimeout(timeout),
    router.history.subscribe(cancel),
    useRightPanelStore.subscribe(check),
    subscribeAtomChanges(previewAtom, check),
    subscribeAtomChanges(sourceShellAtom, check),
    subscribeAtomChanges(shellAtom, check),
  );
  check();
  return true;
}
