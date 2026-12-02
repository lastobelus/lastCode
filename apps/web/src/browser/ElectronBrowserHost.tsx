import { useConnectedEnvironmentIds } from "~/state/environments";
import { DesktopCdpRelay } from "./DesktopCdpRelay";

import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  AuthPreviewOperateScope,
  type DesktopPreviewBridge,
  type DesktopPreviewOpenLinkEvent,
  type EnvironmentId,
  type DesktopBrowserEvent,
  type PreviewThreadLinkIntent,
  type DesktopBrowserRendererRequest,
  FILL_PREVIEW_VIEWPORT,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-react";
import { type ComponentProps, useEffect, useEffectEvent, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";

import { primaryEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { toastManager } from "~/components/ui/toast";

import { isElectron } from "~/env";
import { m } from "~/i18n/messages";
import { randomUUID } from "~/lib/utils";
import { useClientSettingsHydrated } from "~/hooks/useSettings";
import { useDesktopHostedPreviewSessions } from "~/components/preview/usePreviewSession";
import {
  readActivePreviewSessions,
  type ThreadPreviewState,
  useActivePreviewSessions,
} from "~/previewStateStore";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { previewEnvironment } from "~/state/preview";
import { readPreviewTunnelUrl } from "~/state/previewTunnel";
import { environmentSession, useEnvironmentScope } from "~/state/session";
import { environmentCatalog } from "~/connection/catalog";
import { useAtomCommand } from "~/state/use-atom-command";
import { useEnvironmentHasLocalDesktopBrowser } from "~/state/entities";

import { readPreviewAnnotationTheme } from "./annotationTheme";
import { useBrowserDefaults } from "./browserDefaults";
import { useBrowserPointerStore } from "./browserPointerStore";
import { HostedBrowserWebview } from "./HostedBrowserWebview";
import { openUrlInPreview } from "./openFileInPreview";
import { rendersServerTabNatively } from "./previewRuntime";
import { previewRuntimeTabId } from "./previewRuntimeTabId";
import { useDesktopBrowserSessions } from "./useDesktopBrowserSessions";
import { acquireBrowserSurfaceActivity, useBrowserSurfaceStore } from "./browserSurfaceStore";
import { useActiveBrowserRecordingTabIds } from "./browserRecording";
import { prepareHostedPreview } from "~/components/preview/previewHostingRecovery";
import { hostedPreviewNavigationUrl } from "@t3tools/client-runtime/preview-hosting";
import { stripPreviewBootstrapTokenFromUrl } from "@t3tools/shared/remote";
import { withDesktopTab } from "./desktopTabLifetime";
import { getDesktopBrowserHostId } from "./desktopBrowserTransport";
import type { BrowserThreadLinkSource } from "./browserThreadLinkIntent";
import {
  ensureDesktopBrowserTab,
  registerDesktopBrowserDemand,
  markDesktopBrowserTabUnavailable,
} from "./desktopBrowserDemand";

function reportLinkOpenFailure(cause: unknown) {
  toastManager.add({
    type: "error",
    title: m(msg("Could not open the link in the browser")),
    description: cause instanceof Error ? cause.message : undefined,
  });
}

function canonicalBrowserDestination(url: string | null): string | null {
  if (url === null) return null;
  try {
    return stripPreviewBootstrapTokenFromUrl(new URL(url)).href;
  } catch {
    return url;
  }
}

/** Every session this window renders as a hosted webview, in a fixed (non-display) order. */
function hostedBrowserSessions(
  previewByThreadKey: Record<string, ThreadPreviewState>,
  primaryEnvironmentId: EnvironmentId | null,
) {
  const activeSessions = Object.entries(previewByThreadKey).flatMap(([threadKey, previewState]) => {
    const threadRef = parseScopedThreadKey(threadKey);
    return threadRef
      ? Object.values(previewState.sessions)
          .filter(
            (snapshot) =>
              snapshot.runtime !== "server" ||
              rendersServerTabNatively(threadRef.environmentId, primaryEnvironmentId, snapshot),
          )
          .map((snapshot) => ({
            threadRef,
            snapshot,
            runtimeTabId: previewRuntimeTabId(threadRef, previewState.serverEpoch, snapshot.tabId),
            pictureInPicture:
              previewState.desktopByTabId[snapshot.tabId]?.pictureInPicture ?? false,
            zoomFactor: previewState.desktopByTabId[snapshot.tabId]?.zoomFactor ?? 1,
            desktopHostId:
              snapshot.desktopHostId ??
              (threadRef.environmentId === primaryEnvironmentId
                ? "local"
                : getDesktopBrowserHostId(threadRef.environmentId)),
          }))
      : [];
  });
  // Electron destroys a moved webview's guest, so the render order must not follow the server's
  // updatedAt order. Any fixed order works; this one is not a display order.
  return activeSessions.toSorted((left, right) =>
    left.runtimeTabId < right.runtimeTabId ? -1 : left.runtimeTabId > right.runtimeTabId ? 1 : 0,
  );
}

function startAnnotationThemeSync(preview: DesktopPreviewBridge): () => void {
  let lastSerializedTheme = "";
  const syncTheme = () => {
    const theme = readPreviewAnnotationTheme();
    const serializedTheme = JSON.stringify(theme);
    if (serializedTheme === lastSerializedTheme) return;
    lastSerializedTheme = serializedTheme;
    void preview.setAnnotationTheme(theme).catch(() => {
      lastSerializedTheme = "";
    });
  };
  // App services start before the first paint, when the theme styles may not be applied yet.
  const frameId = window.requestAnimationFrame(syncTheme);
  const observer = new MutationObserver(syncTheme);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["class", "style"],
  });
  const headObserver = new MutationObserver(syncTheme);
  headObserver.observe(document.head, {
    childList: true,
    subtree: true,
    characterData: true,
  });
  return () => {
    window.cancelAnimationFrame(frameId);
    observer.disconnect();
    headObserver.disconnect();
  };
}

function openLinkInPreview({ tabId, url, background }: DesktopPreviewOpenLinkEvent): void {
  const source = hostedBrowserSessions(
    readActivePreviewSessions(),
    appAtomRegistry.get(primaryEnvironmentIdAtom),
  ).find((session) => session.runtimeTabId === tabId);
  if (!source) return;
  void openUrlInPreview({
    threadRef: source.threadRef,
    url,
    openPreview: (input) => runAtomCommand(appAtomRegistry, previewEnvironment.open, input),
    profileId: source.snapshot.profileId,
    sourceTabId: source.snapshot.tabId,
    background,
  })
    .then((result) => {
      if (result._tag === "Failure" && !Cause.hasInterruptsOnly(result.cause)) {
        reportLinkOpenFailure(Cause.squash(result.cause));
      }
    })
    .catch(reportLinkOpenFailure);
}

/** App-lifetime listeners for the desktop preview bridge: annotation theme, agent pointer, links. */
export function startElectronBrowserHost(): () => void {
  const preview = window.desktopBridge?.preview;
  if (!preview) return () => {};
  const disposers = [
    startAnnotationThemeSync(preview),
    preview.onPointerEvent((event) => {
      useBrowserPointerStore.getState().apply(event);
    }),
    preview.onOpenLink(openLinkInPreview),
    preview.onTunnelAccessRequest(({ requestId, environmentId }) => {
      void readPreviewTunnelUrl(environmentId).then((url) =>
        preview.resolveTunnelAccess(requestId, url),
      );
    }),
  ];
  return () => {
    for (const dispose of disposers) dispose();
  };
}

export function ElectronBrowserHost({
  onThreadLink,
}: {
  readonly onThreadLink: (
    href: string,
    environmentId: EnvironmentId,
    intent?: PreviewThreadLinkIntent["intent"],
    source?: BrowserThreadLinkSource,
  ) => void;
}) {
  const previewByThreadKey = useActivePreviewSessions();
  const primaryEnvironmentId = useAtomValue(primaryEnvironmentIdAtom);
  useDesktopHostedPreviewSessions(primaryEnvironmentId);
  useDesktopBrowserSessions(primaryEnvironmentId);
  const hasLocalDesktopBrowser = useEnvironmentHasLocalDesktopBrowser(primaryEnvironmentId);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Binds the native browser bridge to the connected local environment so native tabs use its identity.
  useEffect(() => {
    if (
      primaryEnvironmentId === null ||
      hasLocalDesktopBrowser !== true ||
      !window.desktopBridge?.preview
    )
      return;
    void window.desktopBridge.preview
      .bindBrowserEnvironment({
        desktopHostId: "local",
        environmentId: primaryEnvironmentId,
      })
      .catch((cause) => console.error("Native browser environment binding failed", cause));
  }, [primaryEnvironmentId, hasLocalDesktopBrowser]);
  const connectedEnvironmentIds = useConnectedEnvironmentIds();
  const threadLinkOpened = useEffectEvent(
    (
      desktopHostId: string,
      event: Extract<DesktopBrowserEvent, { type: "threadLink" | "threadLinkIntent" }>,
    ) => {
      const environmentId =
        desktopHostId === "local"
          ? primaryEnvironmentId
          : connectedEnvironmentIds.find((id) => getDesktopBrowserHostId(id) === desktopHostId);
      if (environmentId)
        onThreadLink(
          event.href,
          environmentId,
          event.type === "threadLinkIntent" ? event.intent : undefined,
          event,
        );
    },
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Receives native Browser link gestures from the owning desktop channel.
  useEffect(
    () =>
      window.desktopBridge?.preview?.onBrowserEvent((input) => {
        if (input.event.type === "threadLink" || input.event.type === "threadLinkIntent")
          threadLinkOpened(input.desktopHostId, input.event);
      }),
    [],
  );
  const sessions = hostedBrowserSessions(previewByThreadKey, primaryEnvironmentId);
  const visibleTabIds = useBrowserSurfaceStore(
    useShallow((state) =>
      Object.entries(state.byTabId)
        .filter(([, surface]) => surface.visible && surface.rect !== null)
        .map(([id]) => id),
    ),
  );
  const activeTabIds = useBrowserSurfaceStore(
    useShallow((state) => Object.keys(state.activityByTabId)),
  );
  const recordingTabIds = useActiveBrowserRecordingTabIds();
  const [windowVisible, setWindowVisible] = useState(() => document.visibilityState === "visible");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Tracks document visibility events so hidden windows release visible-surface browser demand.
  useEffect(() => {
    const changed = () => setWindowVisible(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", changed);
    return () => document.removeEventListener("visibilitychange", changed);
  }, []);
  const [mountedTabIds, setMountedTabIds] = useState<ReadonlySet<string>>(() => new Set());
  const [generations, setGenerations] = useState<ReadonlyMap<string, number>>(() => new Map());
  const [requestedSources, setRequestedSources] = useState<
    ReadonlyMap<string, { readonly url: string; readonly previousUrl: string | null }>
  >(() => new Map());
  const demandRegistrations = useRef(new Map<string, () => void>());
  const requestGuest = useEffectEvent((id: string, url?: string) => {
    const release = acquireBrowserSurfaceActivity(id);
    if (url !== undefined) {
      const session = sessions.find((candidate) => candidate.runtimeTabId === id);
      const previousUrl =
        session?.snapshot.navStatus._tag === "Idle"
          ? null
          : (session?.snapshot.navStatus.url ?? null);
      setRequestedSources((previous) => new Map(previous).set(id, { url, previousUrl }));
    }
    setGenerations((previous) => new Map(previous).set(id, (previous.get(id) ?? 0) + 1));
    setMountedTabIds((previous) => new Set(previous).add(id));
    return release;
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keeps the imperative desktop browser demand registry registered for the currently hosted sessions.
  useEffect(() => {
    const current = demandRegistrations.current;
    const ids = new Set(sessions.map((session) => session.runtimeTabId));
    for (const [id, dispose] of current)
      if (!ids.has(id)) {
        dispose();
        current.delete(id);
      }
    for (const id of ids)
      if (!current.has(id))
        current.set(
          id,
          registerDesktopBrowserDemand(id, (url) => requestGuest(id, url)),
        );
  }, [sessions]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Retires temporary native guest navigation sources once canonical browser navigation acknowledges a new destination.
  useEffect(() => {
    const obsolete = [...requestedSources].filter(([id, requested]) => {
      const session = sessions.find((candidate) => candidate.runtimeTabId === id);
      const url =
        session?.snapshot.navStatus._tag === "Idle"
          ? null
          : (session?.snapshot.navStatus.url ?? null);
      return !session || url !== requested.previousUrl;
    });
    if (obsolete.length === 0) return;
    // oxlint-disable-next-line react/set-state-in-effect -- Canonical navigation commits retire the temporary cold-navigation destination.
    setRequestedSources((current) => {
      const next = new Map(current);
      for (const [id] of obsolete) next.delete(id);
      return next;
    });
  }, [sessions, requestedSources]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Releases all desktop browser demand registry entries when this host unmounts.
  useEffect(() => {
    const current = demandRegistrations.current;
    return () => {
      for (const dispose of current.values()) dispose();
      current.clear();
    };
  }, []);
  const [wakeRequests, setWakeRequests] = useState<
    ReadonlyMap<string, DesktopBrowserRendererRequest>
  >(() => new Map());
  const wakeTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const receiveRendererRequest = useEffectEvent((request: DesktopBrowserRendererRequest) => {
    const key = JSON.stringify([request.environmentId, request.threadId, request.tabId]);
    const matches = sessions.filter(
      (session) =>
        session.threadRef.environmentId === request.environmentId &&
        session.threadRef.threadId === request.threadId &&
        session.snapshot.tabId === request.tabId &&
        session.desktopHostId === request.desktopHostId,
    );
    if (request.action === "unload") {
      for (const session of matches) markDesktopBrowserTabUnavailable(session.runtimeTabId);
      setMountedTabIds(
        (current) =>
          new Set(
            [...current].filter((id) => !matches.some((session) => session.runtimeTabId === id)),
          ),
      );
      return;
    }
    clearTimeout(wakeTimers.current.get(key));
    setWakeRequests((current) => new Map(current).set(key, request));
    wakeTimers.current.set(
      key,
      setTimeout(() => {
        wakeTimers.current.delete(key);
        setWakeRequests((current) => {
          const next = new Map(current);
          next.delete(key);
          return next;
        });
      }, 45_000),
    );
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Subscribes to native renderer requests and releases their outstanding wake timers on unmount.
  useEffect(() => {
    const unsubscribe =
      window.desktopBridge?.preview?.onBrowserRendererRequest?.(receiveRendererRequest);
    const timers = wakeTimers.current;
    return () => {
      unsubscribe?.();
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    };
  }, []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Wakes native browser tabs when a renderer request matches a currently hosted session.
  useEffect(() => {
    const matches = sessions.filter((session) => {
      const request = wakeRequests.get(
        JSON.stringify([
          session.threadRef.environmentId,
          session.threadRef.threadId,
          session.snapshot.tabId,
        ]),
      );
      return request && session.desktopHostId === request.desktopHostId;
    });
    for (const session of matches)
      void ensureDesktopBrowserTab(session.runtimeTabId).catch(reportLinkOpenFailure);
  }, [sessions, wakeRequests]);
  const demandedTabIds = new Set([
    ...(windowVisible ? visibleTabIds : []),
    ...activeTabIds,
    ...recordingTabIds,
    ...sessions
      .filter((session) => session.pictureInPicture)
      .map((session) => session.runtimeTabId),
  ]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Admits demanded Electron guests to the mounted DOM cache while retaining inactive guests until their sessions close.
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- Surface leases admit guests to the external Electron cache; inactive guests retain their DOM.
    setMountedTabIds((current) => {
      const next = new Set(
        sessions
          .filter(
            (session) =>
              current.has(session.runtimeTabId) || demandedTabIds.has(session.runtimeTabId),
          )
          .map((session) => session.runtimeTabId),
      );
      return next.size === current.size && [...next].every((id) => current.has(id))
        ? current
        : next;
    });
  }, [sessions, demandedTabIds]);

  if (!isElectron) return null;
  return (
    <div className="contents" data-electron-browser-host>
      <DesktopCdpRelay />
      {sessions.map(
        ({ threadRef, snapshot, runtimeTabId, pictureInPicture, zoomFactor, desktopHostId }) => {
          if (!mountedTabIds.has(runtimeTabId)) return null;
          const canonicalUrl = snapshot.navStatus._tag === "Idle" ? null : snapshot.navStatus.url;
          const requested = requestedSources.get(runtimeTabId);
          const url = requested?.previousUrl === canonicalUrl ? requested.url : canonicalUrl;
          return (
            <AuthorizedBrowserWebview
              key={`${runtimeTabId}:${generations.get(runtimeTabId) ?? 0}`}
              threadRef={threadRef}
              tabId={snapshot.tabId}
              runtimeTabId={runtimeTabId}
              initialUrl={url}
              viewport={snapshot.viewport ?? FILL_PREVIEW_VIEWPORT}
              pictureInPicture={pictureInPicture}
              profileId={snapshot.profileId}
              zoomFactor={zoomFactor}
              serverDriven={snapshot.runtime === "server"}
              desktopHostId={desktopHostId}
              demanded={demandedTabIds.has(runtimeTabId)}
              {...(snapshot.runtime === "server"
                ? {
                    serverRendering: {
                      colorScheme: snapshot.colorScheme ?? "system",
                      zoomFactor: snapshot.zoomFactor ?? 1,
                    },
                  }
                : {})}
            />
          );
        },
      )}
    </div>
  );
}

function AuthorizedBrowserWebview(
  props: ComponentProps<typeof HostedBrowserWebview> & { readonly demanded: boolean },
) {
  const canOperatePreview = useEnvironmentScope(
    props.threadRef.environmentId,
    AuthPreviewOperateScope,
  );
  const profileId = useTabProfileId(props.profileId);
  return canOperatePreview ? <PreparedBrowserWebview {...props} profileId={profileId} /> : null;
}

function PreparedBrowserWebview({
  demanded,
  ...props
}: ComponentProps<typeof HostedBrowserWebview> & { readonly demanded: boolean }) {
  const connection = Option.getOrNull(
    AsyncResult.value(useAtomValue(environmentCatalog.stateAtom(props.threadRef.environmentId))),
  );
  const connectionGeneration = connection?.phase === "connected" ? connection.generation : null;
  const config = useAtomValue(
    environmentSession.initialConfigValueAtom(props.threadRef.environmentId),
  );
  const configReady = config !== null;
  const supportsActivity = config?.environment.capabilities.previewHostingActivity === true;
  const setHostingActivity = useAtomCommand(previewEnvironment.hostingActivity, {
    reportFailure: false,
  });
  const updateActivity = useEffectEvent(
    async (command: Parameters<typeof setHostingActivity>[0]) => {
      const result = await setHostingActivity(command);
      if (result._tag === "Failure") throw squashAtomCommandFailure(result);
    },
  );
  const [source, setSource] = useState<{
    readonly url: string | null;
    readonly destination: string | null;
    readonly runId: string | undefined;
  } | null>(null);
  const prepare = useEffectEvent(async (url: string | null) => {
    const destination = canonicalBrowserDestination(url);
    if (url === null)
      return {
        url: null,
        destination,
        restarted: false,
        runId: undefined,
        cold: source === null,
        sameUrl: true,
      };
    const prepared = await prepareHostedPreview(
      props.threadRef,
      url,
      source === null ? "navigation" : "resource",
    );
    // A canonical navigation has already loaded its new destination. Only a return to the
    // document whose run we observed needs a reload when another observer restarted it.
    const restarted =
      prepared.runId !== undefined && source?.destination === destination
        ? prepared.runId !== source.runId
        : prepared.restarted === true;
    const navigation =
      source !== null && restarted
        ? await prepareHostedPreview(props.threadRef, url, "navigation")
        : prepared;
    const navigationUrl = hostedPreviewNavigationUrl(navigation);
    return {
      url: navigationUrl,
      destination,
      restarted,
      runId: navigation.runId,
      cold: source === null,
      sameUrl: navigationUrl === url,
    };
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Holds server hosting activity for the connected mounted guest and prepares or reloads its native navigation destination.
  useEffect(() => {
    if (!demanded || connectionGeneration === null || !configReady) return;
    let disposed = false;
    const command = {
      environmentId: props.threadRef.environmentId,
      input: {
        activityId: randomUUID(),
        threadId: props.threadRef.threadId,
        url: props.initialUrl ?? "about:blank",
        active: true,
      },
    };
    const acknowledged = supportsActivity ? updateActivity(command) : Promise.resolve();
    void acknowledged
      .then(() => (disposed ? undefined : prepare(props.initialUrl)))
      .then((prepared) => {
        if (disposed || prepared === undefined) return;
        const nextSource = {
          url: prepared.url,
          destination: prepared.destination,
          runId: prepared.runId,
        };
        if (!prepared.cold && prepared.restarted && prepared.url !== null) {
          const bridge = window.desktopBridge?.preview;
          if (bridge)
            withDesktopTab(props.runtimeTabId, async () => {
              if (disposed) return;
              if (prepared.sameUrl) await bridge.refresh(props.runtimeTabId);
              else await bridge.navigate(props.runtimeTabId, prepared.url!);
              if (!disposed) setSource(nextSource);
            });
        } else setSource(nextSource);
      })
      .catch((cause) => {
        if (disposed) return;
        markDesktopBrowserTabUnavailable(props.runtimeTabId, cause);
        reportLinkOpenFailure(cause);
      });
    return () => {
      disposed = true;
      if (!supportsActivity) return;
      void acknowledged
        .then(() => {
          const current = Option.getOrNull(
            AsyncResult.value(
              appAtomRegistry.get(environmentCatalog.stateAtom(command.environmentId)),
            ),
          );
          // Disconnect releases this connection's declarations on the server. A late ACK must
          // never send its release through a replacement connection.
          if (current?.phase === "connected" && current.generation === connectionGeneration)
            return updateActivity({ ...command, input: { ...command.input, active: false } });
        })
        .catch(() => undefined);
    };
  }, [
    demanded,
    connectionGeneration,
    configReady,
    supportsActivity,
    props.runtimeTabId,
    props.initialUrl,
    props.threadRef.environmentId,
    props.threadRef.threadId,
  ]);
  return source === null ? null : <HostedBrowserWebview {...props} initialUrl={source.url} />;
}

// Latch after hydration: Electron fixes the partition when the guest attaches.
function useTabProfileId(profileId: string | undefined): string | undefined {
  const hydrated = useClientSettingsHydrated();
  const defaultProfileId = useBrowserDefaults().profileId;
  const [fallback, setFallback] = useState<string | undefined>(undefined);
  if (profileId === undefined && hydrated && fallback === undefined) {
    setFallback(defaultProfileId);
  }
  return profileId ?? fallback;
}
