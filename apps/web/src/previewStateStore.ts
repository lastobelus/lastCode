import { stripPreviewBootstrapTokenFromUrl } from "@t3tools/shared/remote";
import { useAtomValue } from "@effect/atom-react";
import {
  parseScopedThreadKey,
  scopeThreadRef,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import { type EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { DesktopPreviewColorScheme, DesktopPreviewFavicon } from "@t3tools/contracts/ipc";
import type {
  PreviewEvent,
  PreviewListResult,
  PreviewOpenInput,
  PreviewSessionSnapshot,
} from "@t3tools/contracts/preview";
import * as Atom from "effect/reactivity/Atom";

import { PREVIEW_RECENT_URL_LIMIT } from "./components/preview/previewConstants";
import { appAtomRegistry } from "./rpc/atomRegistry";
import { updateHandoffBrowserTitle } from "./handoffs/handoffsStore";
import { useRightPanelStore } from "./rightPanelStore";
import { randomUUID } from "./lib/utils";

const openFocusClientId = randomUUID();

/** Foreground requests reserve their selection order before recovery or RPC work starts. */
export function capturePreviewOpenFocus(
  ref: ScopedThreadRef,
  background = false,
): NonNullable<PreviewOpenInput["focus"]> {
  const panel = useRightPanelStore.getState();
  return {
    clientId: openFocusClientId,
    userActionRevision: background
      ? panel.getUserActionRevision(ref)
      : panel.recordSelectionIntent(ref),
  };
}

export interface DesktopPreviewOverlay {
  hasWebContents: boolean;
  navStatus: PreviewSessionSnapshot["navStatus"];
  canGoBack: boolean;
  canGoForward: boolean;
  loading: boolean;
  zoomFactor: number;
  pictureInPicture: boolean;
  colorScheme: DesktopPreviewColorScheme;
  audioMuted: boolean;
  audible: boolean;
  controller: "human" | "agent" | "none";
  viewerSize: { readonly width: number; readonly height: number } | null;
  favicon: DesktopPreviewFavicon | null;
}

export interface ThreadPreviewState {
  snapshot: PreviewSessionSnapshot | null;
  sessions: Record<string, PreviewSessionSnapshot>;
  /** Tabs intentionally closed by this client. Stale list snapshots must not resurrect them. */
  suppressedTabIds: ReadonlySet<string>;
  /** Tabs this client is closing whose page stays mounted until the server confirms. */
  closingTabIds: ReadonlySet<string>;
  /** Creation focus already applied, or superseded by an explicit selection. */
  handledOpenTabIds: ReadonlySet<string>;
  activeTabId: string | null;
  desktopOverlay: DesktopPreviewOverlay | null;
  desktopByTabId: Record<string, DesktopPreviewOverlay>;
  recentlySeenUrls: string[];
  listLoaded: boolean;
  serverEpoch: string | null;
  serverRevision: number;
  liveServerRevision: number;
  liveRevealRequest: Extract<PreviewEvent, { type: "navigated" }> | null;
}

const EMPTY_THREAD_PREVIEW_STATE: ThreadPreviewState = Object.freeze({
  snapshot: null,
  sessions: {},
  suppressedTabIds: new Set<string>(),
  closingTabIds: new Set<string>(),
  handledOpenTabIds: new Set<string>(),
  activeTabId: null,
  desktopOverlay: null,
  desktopByTabId: {},
  recentlySeenUrls: [] as string[],
  listLoaded: false,
  serverEpoch: null,
  serverRevision: 0,
  liveServerRevision: -1,
  liveRevealRequest: null,
});

const emptyPreviewStateAtom = Atom.make<ThreadPreviewState>(EMPTY_THREAD_PREVIEW_STATE).pipe(
  Atom.withLabel("preview:empty-thread"),
);

export const previewStateAtom = Atom.family((threadKey: string) =>
  Atom.make<ThreadPreviewState>(EMPTY_THREAD_PREVIEW_STATE).pipe(
    Atom.keepAlive,
    Atom.withLabel(`preview:thread:${threadKey}`),
  ),
);

// Only Electron needs this cross-thread index; separate it to avoid unrelated preview subscriptions.
interface ActivePreviewThreadIndex {
  readonly keys: ReadonlySet<string>;
}

const activePreviewThreadKeysAtom = Atom.make<ActivePreviewThreadIndex>({
  keys: new Set<string>(),
}).pipe(Atom.keepAlive, Atom.withLabel("preview:active-thread-keys"));

const activePreviewSessionsAtom = Atom.make((get) => {
  const byThreadKey: Record<string, ThreadPreviewState> = {};
  for (const threadKey of get(activePreviewThreadKeysAtom).keys) {
    const state = get(previewStateAtom(threadKey));
    if (Object.keys(state.sessions).length > 0) {
      byThreadKey[threadKey] = state;
    }
  }
  return byThreadKey;
}).pipe(Atom.withLabel("preview:active-sessions"));

/**
 * Every thread whose preview state has been written. Panel tabs and the mini
 * player follow those threads' states from a store this one cannot import
 * (rightPanelStore -> closedViewStore -> lib/utils -> composerDraftStore ->
 * previewStateStore is a cycle), so they subscribe through this index.
 */
export const previewThreadRefsAtom = Atom.make<ReadonlyMap<string, ScopedThreadRef>>(
  new Map(),
).pipe(Atom.keepAlive, Atom.withLabel("preview:thread-refs"));
const previewServerEpochs = new Map<EnvironmentId, string>();
const retiredPreviewServerEpochs = new Map<EnvironmentId, Set<string>>();

function syncActivePreviewThread(threadKey: string, state: ThreadPreviewState): void {
  const active = Object.keys(state.sessions).length > 0;
  appAtomRegistry.update(activePreviewThreadKeysAtom, (current) => {
    if (current.keys.has(threadKey) === active) return current;
    const next = new Set(current.keys);
    if (active) next.add(threadKey);
    else next.delete(threadKey);
    return { keys: next };
  });
}

function updateThreadPreviewState(
  ref: ScopedThreadRef,
  update: (current: ThreadPreviewState) => ThreadPreviewState,
): void {
  const threadKey = scopedThreadKey(ref);
  // Indexed before the write so a new thread's subscribers see this change.
  appAtomRegistry.update(previewThreadRefsAtom, (refs) =>
    refs.has(threadKey) ? refs : new Map(refs).set(threadKey, ref),
  );
  const atom = previewStateAtom(threadKey);
  let nextState = appAtomRegistry.get(atom);
  const previousSessions = nextState.sessions;
  const changed = appAtomRegistry.modify(atom, (current) => {
    nextState = update(current);
    return [nextState !== current, nextState];
  });
  if (!changed) return;
  for (const [tabId, snapshot] of Object.entries(nextState.sessions)) {
    const previous = previousSessions[tabId];
    if (previous === snapshot || previous?.navStatus === snapshot.navStatus) continue;
    if (snapshot.navStatus._tag === "Success" && snapshot.navStatus.title) {
      updateHandoffBrowserTitle(ref, tabId, snapshot.navStatus.title, snapshot.navStatus.url);
    }
  }
  syncActivePreviewThread(threadKey, nextState);
}

const dedupeRecentUrls = (existing: string[], url: string): string[] => {
  try {
    url = stripPreviewBootstrapTokenFromUrl(new URL(url)).href;
  } catch {
    /* Relative input is normalized by navigation. */
  }
  const next = [url, ...existing.filter((entry) => entry !== url)];
  return next.slice(0, PREVIEW_RECENT_URL_LIMIT);
};

const rememberSnapshotUrl = (
  recentlySeenUrls: string[],
  snapshot: PreviewSessionSnapshot,
): string[] =>
  snapshot.navStatus._tag === "Idle"
    ? recentlySeenUrls
    : dedupeRecentUrls(recentlySeenUrls, snapshot.navStatus.url);

const latestSnapshot = (
  sessions: Record<string, PreviewSessionSnapshot>,
): PreviewSessionSnapshot | null =>
  Object.values(sessions)
    .toSorted((a, b) => a.updatedAt.localeCompare(b.updatedAt))
    .at(-1) ?? null;

const removeSession = (current: ThreadPreviewState, tabId: string): ThreadPreviewState => {
  const closingTabIds = withoutTabId(current.closingTabIds, tabId);
  if (!current.sessions[tabId]) {
    return closingTabIds === current.closingTabIds ? current : { ...current, closingTabIds };
  }
  const { [tabId]: _closed, ...sessions } = current.sessions;
  const { [tabId]: _desktop, ...desktopByTabId } = current.desktopByTabId;
  const openerTabId = current.sessions[tabId].openerTabId;
  const nextSnapshot = (openerTabId && sessions[openerTabId]) || latestSnapshot(sessions);
  const activeTabId =
    current.activeTabId === tabId ? (nextSnapshot?.tabId ?? null) : current.activeTabId;
  const snapshot = activeTabId ? (sessions[activeTabId] ?? nextSnapshot) : nextSnapshot;
  return {
    ...current,
    sessions,
    closingTabIds,
    handledOpenTabIds: withoutTabId(current.handledOpenTabIds, tabId),
    desktopByTabId,
    activeTabId: snapshot?.tabId ?? null,
    snapshot,
    desktopOverlay: snapshot ? (desktopByTabId[snapshot.tabId] ?? null) : null,
  };
};

export function useThreadPreviewState(ref: ScopedThreadRef | null | undefined): ThreadPreviewState {
  const atom = ref ? previewStateAtom(scopedThreadKey(ref)) : emptyPreviewStateAtom;
  return useAtomValue(atom);
}

export function useActivePreviewSessions(): Record<string, ThreadPreviewState> {
  return useAtomValue(activePreviewSessionsAtom);
}

export function readActivePreviewSessions(): Record<string, ThreadPreviewState> {
  return appAtomRegistry.get(activePreviewSessionsAtom);
}

export function readThreadPreviewState(ref: ScopedThreadRef): ThreadPreviewState {
  return appAtomRegistry.get(previewStateAtom(scopedThreadKey(ref)));
}

/** A restarted primary server no longer owns the desktop pages from its previous epoch. */
export function resetPreviewServerEpoch(
  environmentId: EnvironmentId,
  serverEpoch: string,
): ScopedThreadRef[] {
  if (isRetiredPreviewServerEpoch(environmentId, serverEpoch)) return [];
  const retired = retiredPreviewServerEpochs.get(environmentId) ?? new Set<string>();
  const previousEpoch = previewServerEpochs.get(environmentId);
  if (previousEpoch !== undefined && previousEpoch !== serverEpoch) retired.add(previousEpoch);
  previewServerEpochs.set(environmentId, serverEpoch);
  retiredPreviewServerEpochs.set(environmentId, retired);
  const reset: ScopedThreadRef[] = [];
  for (const threadKey of appAtomRegistry.get(previewThreadRefsAtom).keys()) {
    const ref = parseScopedThreadKey(threadKey);
    if (!ref || ref.environmentId !== environmentId) continue;
    const current = readThreadPreviewState(ref);
    if (current.serverEpoch === null || current.serverEpoch === serverEpoch) continue;
    retired.add(current.serverEpoch);
    updateThreadPreviewState(ref, () => ({
      ...EMPTY_THREAD_PREVIEW_STATE,
      serverEpoch,
      recentlySeenUrls: current.recentlySeenUrls,
    }));
    reset.push(ref);
  }
  return reset;
}

/** Retired primary-server responses cannot recreate native pages after a restart. */
export function isRetiredPreviewServerEpoch(
  environmentId: EnvironmentId,
  serverEpoch: string,
): boolean {
  return retiredPreviewServerEpochs.get(environmentId)?.has(serverEpoch) ?? false;
}

/** Automation tabs stay hidden until revealed; user background tabs remain visible. */
export function hiddenPreviewTabIds(
  sessions: Readonly<Record<string, PreviewSessionSnapshot>>,
  closingTabIds?: ReadonlySet<string>,
): Set<string> {
  const hidden = new Set(closingTabIds);
  for (const session of Object.values(sessions)) {
    if (session.runtime === "server" && session.reveal === false) hidden.add(session.tabId);
  }
  return hidden;
}

function applyOpenedFocus(
  current: ThreadPreviewState,
  event: Extract<PreviewEvent, { type: "opened" }>,
  superseded: boolean,
): ThreadPreviewState {
  const snapshot = current.sessions[event.tabId];
  if (!snapshot || current.handledOpenTabIds.has(event.tabId)) return current;
  const handledOpenTabIds = new Set(current.handledOpenTabIds).add(event.tabId);
  if (
    superseded ||
    event.background === true ||
    event.snapshot.reveal === false ||
    current.closingTabIds.has(event.tabId)
  ) {
    return { ...current, handledOpenTabIds };
  }
  return {
    ...current,
    handledOpenTabIds,
    activeTabId: event.tabId,
    snapshot,
    desktopOverlay: current.desktopByTabId[event.tabId] ?? null,
  };
}

export function applyPreviewServerEvent(
  ref: ScopedThreadRef,
  event: PreviewEvent,
  options: { replay?: boolean } = {},
): void {
  const previous = readThreadPreviewState(ref);
  const focusSuperseded =
    event.type === "opened" &&
    event.focus?.clientId === openFocusClientId &&
    event.focus.userActionRevision !== useRightPanelStore.getState().getUserActionRevision(ref);
  updateThreadPreviewState(ref, (state) => {
    const current =
      !options.replay &&
      event.type === "navigated" &&
      event.reveal === true &&
      !state.suppressedTabIds.has(event.tabId) &&
      (state.serverEpoch === null || event.serverEpoch === state.serverEpoch) &&
      (event.revision >= state.serverRevision || state.sessions[event.tabId])
        ? { ...state, liveRevealRequest: event }
        : state;
    if (current.serverEpoch !== null && event.serverEpoch !== current.serverEpoch) return current;
    // A list may hydrate a new tab before its live creation event. Consume
    // that focus once, while retaining newer metadata and revision ordering.
    // A cached mount replay carries metadata only, leaving pending RPC focus intact.
    if (event.revision < current.serverRevision) {
      return event.type === "opened" && !options.replay
        ? applyOpenedFocus(current, event, focusSuperseded)
        : current;
    }
    const next = (() => {
      switch (event.type) {
        case "opened":
        case "navigated":
        case "resized": {
          const snapshot = event.snapshot;
          if (current.suppressedTabIds.has(snapshot.tabId)) return current;
          const recentlySeenUrls =
            snapshot.navStatus._tag === "Idle"
              ? current.recentlySeenUrls
              : dedupeRecentUrls(current.recentlySeenUrls, snapshot.navStatus.url);
          const sessions = { ...current.sessions, [snapshot.tabId]: snapshot };
          const activeTabId = current.activeTabId;
          const activeSnapshot = sessions[activeTabId ?? snapshot.tabId] ?? snapshot;
          const updated = {
            ...current,
            sessions,
            activeTabId: activeTabId ?? snapshot.tabId,
            snapshot: activeSnapshot,
            desktopOverlay: current.desktopByTabId[activeSnapshot.tabId] ?? null,
            recentlySeenUrls,
          };
          return event.type === "opened" && !options.replay
            ? applyOpenedFocus(updated, event, focusSuperseded)
            : updated;
        }
        case "failed": {
          const existing = current.sessions[event.tabId];
          if (!existing) return current;
          const failedSnapshot = {
            ...existing,
            navStatus: {
              _tag: "LoadFailed" as const,
              url: event.url,
              title: event.title,
              code: event.code,
              description: event.description,
              ...(event.download === undefined ? {} : { download: event.download }),
            },
            canGoBack: event.canGoBack ?? existing.canGoBack,
            canGoForward: event.canGoForward ?? existing.canGoForward,
            updatedAt: event.createdAt,
          };
          const sessions = { ...current.sessions, [event.tabId]: failedSnapshot };
          return {
            ...current,
            sessions,
            snapshot: current.activeTabId === event.tabId ? failedSnapshot : current.snapshot,
          };
        }
        case "closed": {
          const closed = removeSession(current, event.tabId);
          if (!closed.suppressedTabIds.has(event.tabId)) return closed;
          const suppressedTabIds = new Set(closed.suppressedTabIds);
          suppressedTabIds.delete(event.tabId);
          return { ...closed, suppressedTabIds };
        }
      }
    })();
    const liveServerRevision = options.replay ? current.liveServerRevision : event.revision;
    return next.serverRevision === event.revision &&
      next.serverEpoch === event.serverEpoch &&
      next.liveServerRevision === liveServerRevision
      ? next
      : {
          ...next,
          serverEpoch: event.serverEpoch,
          serverRevision: event.revision,
          liveServerRevision,
        };
  });
  const state = readThreadPreviewState(ref);
  if (
    event.type === "opened" &&
    !focusSuperseded &&
    !previous.handledOpenTabIds.has(event.tabId) &&
    state.handledOpenTabIds.has(event.tabId) &&
    event.background !== true &&
    event.snapshot.reveal !== false &&
    !state.closingTabIds.has(event.tabId) &&
    state.activeTabId === event.tabId
  ) {
    // PreviewPanel renders the right-panel surface's resource. Apply creation
    // focus here once; delayed React reconciliation must not replay it over a
    // later file, terminal, or browser selection.
    const panel = useRightPanelStore.getState();
    // Another client's accepted foreground open is a newer selection intent
    // here too. Local requests already recorded their intent before recovery.
    if (event.focus?.clientId !== openFocusClientId) panel.recordSelectionIntent(ref);
    panel.reconcileBrowserSurfaces(
      ref,
      Object.keys(state.sessions),
      hiddenPreviewTabIds(state.sessions, state.closingTabIds),
      undefined,
      event.tabId,
    );
  }
}

export function applyPreviewServerSnapshot(
  ref: ScopedThreadRef,
  snapshot: PreviewSessionSnapshot | null,
): void {
  updateThreadPreviewState(ref, (current) => {
    if (!snapshot && current.snapshot === null) return current;
    if (!snapshot) {
      return {
        ...current,
        snapshot: null,
        sessions: {},
        closingTabIds: new Set<string>(),
        handledOpenTabIds: new Set<string>(),
        activeTabId: null,
        desktopOverlay: null,
        desktopByTabId: {},
      };
    }
    if (current.suppressedTabIds.has(snapshot.tabId)) return current;
    const existing = current.sessions[snapshot.tabId];
    if (existing && existing.updatedAt > snapshot.updatedAt) return current;
    const recentlySeenUrls = rememberSnapshotUrl(current.recentlySeenUrls, snapshot);
    return {
      ...current,
      snapshot,
      sessions: { ...current.sessions, [snapshot.tabId]: snapshot },
      // An RPC reply applies only this tab's focus; other listed tabs can
      // still have live creation events pending.
      handledOpenTabIds: new Set(current.handledOpenTabIds).add(snapshot.tabId),
      activeTabId: snapshot.tabId,
      desktopOverlay: current.desktopByTabId[snapshot.tabId] ?? null,
      recentlySeenUrls,
    };
  });
}

/** Updates background tabs without focusing them; superseded opens also consume their creation intent. */
export function updatePreviewServerSnapshot(
  ref: ScopedThreadRef,
  snapshot: PreviewSessionSnapshot,
  options: { consumeOpenFocus?: boolean } = {},
): void {
  updateThreadPreviewState(ref, (current) => {
    if (current.suppressedTabIds.has(snapshot.tabId)) return current;
    const handledOpenTabIds =
      options.consumeOpenFocus && !current.handledOpenTabIds.has(snapshot.tabId)
        ? new Set(current.handledOpenTabIds).add(snapshot.tabId)
        : current.handledOpenTabIds;
    const existing = current.sessions[snapshot.tabId];
    if (existing && existing.updatedAt > snapshot.updatedAt) {
      return handledOpenTabIds === current.handledOpenTabIds
        ? current
        : { ...current, handledOpenTabIds };
    }
    const sessions = { ...current.sessions, [snapshot.tabId]: snapshot };
    const activeTabId =
      current.activeTabId && sessions[current.activeTabId] ? current.activeTabId : snapshot.tabId;
    const activeSnapshot = sessions[activeTabId] ?? snapshot;
    return {
      ...current,
      sessions,
      handledOpenTabIds,
      activeTabId,
      snapshot: activeSnapshot,
      desktopOverlay: current.desktopByTabId[activeTabId] ?? null,
      recentlySeenUrls: rememberSnapshotUrl(current.recentlySeenUrls, snapshot),
    };
  });
}

/** Reconcile one environment; return false if an event overtook its first authoritative list. */
export function reconcilePreviewEnvironmentSessions(
  environmentId: EnvironmentId,
  result: PreviewListResult,
): boolean {
  if (isRetiredPreviewServerEpoch(environmentId, result.serverEpoch)) return true;
  const sessionsByThread = new Map<ThreadId, PreviewSessionSnapshot[]>();
  for (const threadKey of appAtomRegistry.get(previewThreadRefsAtom).keys()) {
    const ref = parseScopedThreadKey(threadKey);
    if (ref?.environmentId === environmentId) sessionsByThread.set(ref.threadId, []);
  }
  for (const snapshot of result.sessions) {
    const threadId = ThreadId.make(snapshot.threadId);
    const sessions = sessionsByThread.get(threadId) ?? [];
    sessions.push(snapshot);
    sessionsByThread.set(threadId, sessions);
  }
  let listLoaded = true;
  for (const [threadId, sessions] of sessionsByThread) {
    const ref = scopeThreadRef(environmentId, threadId);
    reconcilePreviewServerSessions(ref, {
      ...result,
      sessions,
    });
    if (!readThreadPreviewState(ref).listLoaded) listLoaded = false;
  }
  return listLoaded;
}

export function reconcilePreviewServerSessions(
  ref: ScopedThreadRef,
  result: PreviewListResult,
): void {
  if (isRetiredPreviewServerEpoch(ref.environmentId, result.serverEpoch)) return;
  updateThreadPreviewState(ref, (current) => {
    const sameServer = current.serverEpoch === result.serverEpoch;
    if (sameServer && result.revision < current.serverRevision) {
      return current;
    }
    const snapshots = result.sessions;
    const sessions: Record<string, PreviewSessionSnapshot> = {};
    const currentSuppressedTabIds = sameServer ? current.suppressedTabIds : new Set<string>();
    let recentlySeenUrls = current.recentlySeenUrls;
    for (const snapshot of snapshots) {
      if (currentSuppressedTabIds.has(snapshot.tabId)) continue;
      const existing = sameServer ? current.sessions[snapshot.tabId] : undefined;
      const next = existing && existing.updatedAt > snapshot.updatedAt ? existing : snapshot;
      sessions[next.tabId] = next;
      recentlySeenUrls = rememberSnapshotUrl(recentlySeenUrls, next);
    }

    const openerTabId =
      sameServer && current.activeTabId
        ? current.sessions[current.activeTabId]?.openerTabId
        : undefined;
    const fallback = (openerTabId && sessions[openerTabId]) || latestSnapshot(sessions);
    const activeTabId =
      current.activeTabId && sessions[current.activeTabId]
        ? current.activeTabId
        : (fallback?.tabId ?? null);
    const snapshot = activeTabId ? (sessions[activeTabId] ?? null) : null;
    const desktopByTabId = sameServer
      ? Object.fromEntries(
          Object.entries(current.desktopByTabId).filter(([tabId]) => sessions[tabId] !== undefined),
        )
      : {};
    const suppressedTabIds = new Set(
      [...currentSuppressedTabIds].filter((tabId) =>
        snapshots.some((snapshot) => snapshot.tabId === tabId),
      ),
    );
    const closingTabIds = new Set(
      [...(sameServer || current.serverEpoch === null ? current.closingTabIds : [])].filter(
        (tabId) => sessions[tabId] !== undefined,
      ),
    );
    const handledOpenTabIds = new Set(
      [...(sameServer || current.serverEpoch === null ? current.handledOpenTabIds : [])].filter(
        (tabId) => sessions[tabId] !== undefined,
      ),
    );
    const desktopOverlay = activeTabId ? (desktopByTabId[activeTabId] ?? null) : null;
    if (
      sameServer &&
      current.listLoaded &&
      current.serverRevision === result.revision &&
      current.activeTabId === activeTabId &&
      current.snapshot === snapshot &&
      current.desktopOverlay === desktopOverlay &&
      current.recentlySeenUrls === recentlySeenUrls &&
      haveSameValues(current.sessions, sessions) &&
      haveSameValues(current.desktopByTabId, desktopByTabId) &&
      current.suppressedTabIds.size === suppressedTabIds.size &&
      current.closingTabIds.size === closingTabIds.size &&
      current.handledOpenTabIds.size === handledOpenTabIds.size
    ) {
      return current;
    }
    return {
      ...current,
      sessions,
      suppressedTabIds,
      closingTabIds,
      handledOpenTabIds,
      activeTabId,
      snapshot,
      desktopByTabId,
      desktopOverlay,
      recentlySeenUrls,
      listLoaded: true,
      serverEpoch: result.serverEpoch,
      serverRevision: result.revision,
    };
  });
}

function haveSameValues<T>(left: Record<string, T>, right: Record<string, T>): boolean {
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every((key) => left[key] === right[key]);
}

function sameDesktopNavStatus(
  previous: DesktopPreviewOverlay["navStatus"],
  next: DesktopPreviewOverlay["navStatus"],
): boolean {
  if (previous._tag === "Idle" || next._tag === "Idle") return previous._tag === next._tag;
  return (
    previous._tag === next._tag &&
    previous.url === next.url &&
    previous.title === next.title &&
    (previous._tag !== "LoadFailed" ||
      next._tag !== "LoadFailed" ||
      (previous.code === next.code && previous.description === next.description))
  );
}

function isPreviewStateEqual(
  previous: DesktopPreviewOverlay | null,
  next: DesktopPreviewOverlay | null,
) {
  return (
    previous === next ||
    (previous !== null &&
      next !== null &&
      previous.hasWebContents === next.hasWebContents &&
      sameDesktopNavStatus(previous.navStatus, next.navStatus) &&
      previous.canGoBack === next.canGoBack &&
      previous.canGoForward === next.canGoForward &&
      previous.loading === next.loading &&
      previous.zoomFactor === next.zoomFactor &&
      previous.pictureInPicture === next.pictureInPicture &&
      previous.colorScheme === next.colorScheme &&
      previous.audioMuted === next.audioMuted &&
      previous.audible === next.audible &&
      previous.controller === next.controller &&
      previous.viewerSize?.width === next.viewerSize?.width &&
      previous.viewerSize?.height === next.viewerSize?.height &&
      previous.favicon?.dataUrl === next.favicon?.dataUrl &&
      previous.favicon?.pageUrl === next.favicon?.pageUrl &&
      previous.favicon?.capturedAt === next.favicon?.capturedAt)
  );
}

// A new Electron tab is Idle until its first URL commits, while the server already has it Loading.
export function previewNavStatus(
  snapshot: PreviewSessionSnapshot | null,
  overlay: DesktopPreviewOverlay | null,
): PreviewSessionSnapshot["navStatus"] {
  if (snapshot?.runtime !== "server" && overlay && overlay.navStatus._tag !== "Idle") {
    return overlay.navStatus;
  }
  return snapshot?.navStatus ?? { _tag: "Idle" };
}

export function applyPreviewDesktopState(
  ref: ScopedThreadRef,
  tabId: string,
  overlay: DesktopPreviewOverlay | null,
): void {
  updateThreadPreviewState(ref, (current) => {
    if (isPreviewStateEqual(current.desktopByTabId[tabId] ?? null, overlay)) {
      return current;
    }
    const desktopByTabId = { ...current.desktopByTabId };
    if (overlay) desktopByTabId[tabId] = overlay;
    else delete desktopByTabId[tabId];
    return {
      ...current,
      desktopByTabId,
      desktopOverlay: current.activeTabId === tabId ? overlay : current.desktopOverlay,
    };
  });
}

export function beginPreviewSessionClose(ref: ScopedThreadRef, tabId: string): string | undefined {
  let fallbackTabId: string | undefined;
  updateThreadPreviewState(ref, (current) => {
    const suppressedTabIds = new Set(current.suppressedTabIds);
    suppressedTabIds.add(tabId);
    const next = removeSession(current, tabId);
    if (current.activeTabId === tabId) fallbackTabId = next.snapshot?.tabId;
    return {
      ...next,
      suppressedTabIds,
    };
  });
  return fallbackTabId;
}

/** Marks a tab as closing while its session, and so its page, stays until the server confirms. */
export function markPreviewSessionClosing(ref: ScopedThreadRef, tabId: string): void {
  updateThreadPreviewState(ref, (current) => {
    if (current.closingTabIds.has(tabId)) return current;
    return { ...current, closingTabIds: new Set(current.closingTabIds).add(tabId) };
  });
}

function withoutTabId(tabIds: ReadonlySet<string>, tabId: string): ReadonlySet<string> {
  if (!tabIds.has(tabId)) return tabIds;
  const next = new Set(tabIds);
  next.delete(tabId);
  return next;
}

export function cancelPreviewSessionClose(
  ref: ScopedThreadRef,
  snapshot: PreviewSessionSnapshot | null,
  tabId: string,
  fallbackTabId?: string,
): void {
  updateThreadPreviewState(ref, (current) => {
    if (current.closingTabIds.has(tabId)) {
      return { ...current, closingTabIds: withoutTabId(current.closingTabIds, tabId) };
    }
    if (!current.suppressedTabIds.has(tabId)) return current;
    const suppressedTabIds = new Set(current.suppressedTabIds);
    suppressedTabIds.delete(tabId);
    if (!snapshot) {
      return { ...current, suppressedTabIds };
    }
    // Only undo the selection made by this close. The user may have switched tabs meanwhile.
    const active =
      current.activeTabId === fallbackTabId ? snapshot : (current.snapshot ?? snapshot);
    return {
      ...current,
      snapshot: active,
      sessions: { ...current.sessions, [snapshot.tabId]: snapshot },
      suppressedTabIds,
      activeTabId: active.tabId,
      desktopOverlay: current.desktopByTabId[active.tabId] ?? null,
      recentlySeenUrls: rememberSnapshotUrl(current.recentlySeenUrls, snapshot),
    };
  });
}

export function setActivePreviewTab(
  ref: ScopedThreadRef,
  tabId: string,
  options: { consumeOpenFocus?: boolean } = {},
): void {
  updateThreadPreviewState(ref, (current) => {
    const snapshot = current.sessions[tabId];
    if (!snapshot) return current;
    const handledOpenTabIds =
      options.consumeOpenFocus === false
        ? current.handledOpenTabIds
        : new Set([...current.handledOpenTabIds, ...Object.keys(current.sessions)]);
    if (
      current.activeTabId === tabId &&
      handledOpenTabIds.size === current.handledOpenTabIds.size
    ) {
      return current;
    }
    return {
      ...current,
      handledOpenTabIds,
      activeTabId: tabId,
      snapshot,
      desktopOverlay: current.desktopByTabId[tabId] ?? null,
    };
  });
}

/** Runs once the tab is known; popup opened events can arrive after their announcing stream. */
export function whenPreviewTabKnown(
  ref: ScopedThreadRef,
  tabId: string,
  action: () => void,
  timeoutMs = 5_000,
): () => void {
  const atom = previewStateAtom(scopedThreadKey(ref));
  if (appAtomRegistry.get(atom).sessions[tabId]) {
    action();
    return () => {};
  }
  const stop = () => {
    clearTimeout(timer);
    unsubscribe();
  };
  const unsubscribe = appAtomRegistry.subscribe(atom, (state) => {
    if (!state.sessions[tabId]) return;
    stop();
    action();
  });
  const timer = setTimeout(stop, timeoutMs);
  return stop;
}

export function rememberPreviewUrl(ref: ScopedThreadRef, url: string): void {
  if (url.trim().length === 0) return;
  updateThreadPreviewState(ref, (current) => ({
    ...current,
    recentlySeenUrls: dedupeRecentUrls(current.recentlySeenUrls, url),
  }));
}

export function isPreviewSupportedInRuntime(): boolean {
  if (typeof window === "undefined") return false;
  return Boolean(window.desktopBridge?.preview);
}

/** Releases desktop-host pages as well as local session state. */
export function clearThreadPreviewState(ref: ScopedThreadRef): void {
  updateThreadPreviewState(ref, (current) =>
    Object.keys(current.sessions).length === 0 ? current : EMPTY_THREAD_PREVIEW_STATE,
  );
}

export function resetPreviewStateForTests(): void {
  for (const threadKey of appAtomRegistry.get(previewThreadRefsAtom).keys()) {
    appAtomRegistry.set(previewStateAtom(threadKey), EMPTY_THREAD_PREVIEW_STATE);
  }
  appAtomRegistry.set(previewThreadRefsAtom, new Map());
  previewServerEpochs.clear();
  retiredPreviewServerEpochs.clear();
  appAtomRegistry.set(activePreviewThreadKeysAtom, { keys: new Set<string>() });
}

export const __testing = {
  EMPTY_THREAD_PREVIEW_STATE,
  RECENT_URL_LIMIT: PREVIEW_RECENT_URL_LIMIT,
};
