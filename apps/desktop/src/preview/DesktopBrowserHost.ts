// oxlint-disable effecttsgo/node-builtin-import -- Names download files on the shared disk.
import { matchesThreadLinkPopup } from "@t3tools/shared/server/threadLinkGesture";
import { parseThreadLinkHref } from "@t3tools/shared/threadLinks";
/** The manager owns the single debugger attachment; the relay shares it. */
import {
  DEFAULT_BROWSER_PROFILE_ID,
  resolveBrowserProfiles,
} from "@t3tools/contracts/browserProfile";
import {
  DESKTOP_BROWSER_DOWNLOAD_MAX_BYTES,
  DESKTOP_BROWSER_DOWNLOAD_CHUNK_BYTES,
  type DesktopBrowserCommand,
  DesktopBrowserTransportError,
  type DesktopBrowserEvent,
  type DesktopBrowserSurfaceRequest,
  type DesktopBrowserSurfaceResponse,
  type DesktopBrowserPresentationInput,
  type DesktopBrowserRendererRequest,
} from "@t3tools/contracts/desktopBrowser";
import type { PreviewThreadLinkIntent, PreviewViewportSetting } from "@t3tools/contracts/preview";
import type { PreviewAutomationLoadError } from "@t3tools/contracts/previewAutomation";
import * as Context from "effect/Context";
import * as Clock from "effect/Clock";
import * as NodePath from "node:path";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodeCrypto from "node:crypto";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import { createNativeBrowserLifetime } from "./NativeBrowserLifetime.ts";
import { createNativeThreadLinkNavigation } from "./NativeThreadLinkNavigation.ts";
import * as Semaphore from "effect/Semaphore";

import * as DesktopClientSettings from "../settings/DesktopClientSettings.ts";
import type { resolvePartitionScope } from "./BrowserProfileScope.ts";
import { makeBoundedSurfaceCommand } from "./BrowserSurfaceCommandDeadline.ts";
import {
  DESKTOP_BROWSER_EVENT_CHANNEL,
  DESKTOP_BROWSER_SURFACE_REQUEST_CHANNEL,
  DESKTOP_BROWSER_RENDERER_REQUEST_CHANNEL,
} from "../ipc/channels.ts";

import { createCdpRelayConnection, type CdpRelayConnection } from "./CdpRelay.ts";
import { holdBackgroundThrottlingOff } from "../window/backgroundThrottling.ts";
import {
  browserTabEventKey,
  createDesktopBrowserEnvironmentBindings,
  createDesktopBrowserTransport,
  recordCdpInput,
  type ResolveDesktopBrowserProfile,
} from "./DesktopBrowserTransport.ts";
import {
  type FrameDetachWatch,
  type PointerRoute,
  routeKeysToFrame,
  routeMouseToFrame,
  sendPageCommand,
} from "./GuestInput.ts";

/** Agent commands, by method, for the relay's sends. */
const AGENT_INPUT_METHOD = /^(?:Input\.|Page\.navigate$|Runtime\.(?:evaluate|callFunctionOn)$)/;
const AGENT_INPUT_WINDOW_MS = 5_000;
/** A viewer's pointer travelling over the stream activates nothing on the page. */
const POINTER_TRAVEL = new Set<unknown>(["mouseMoved", "mouseWheel"]);
const LOCAL_PRESS = new Set<string>(["mouseDown", "keyDown", "touchStart"]);
/** The relayed input Electron reports as one of those. */
const RELAYED_PRESS = new Set<unknown>(["mousePressed", "keyDown", "rawKeyDown", "touchStart"]);
/**
 * Commands that can leave work running in the page. The server's own reads run in a world of
 * their own or fetch a plain value, and Playwright's calls look the same whoever they are for.
 */
const claimsPage = (method: string, params: Record<string, unknown>) =>
  method.startsWith("Input.") ||
  method === "Page.navigate" ||
  (method === "Runtime.evaluate" &&
    params["contextId"] === undefined &&
    (params["awaitPromise"] !== undefined || params["returnByValue"] !== true));
/** Page-level commands whose navigation a page can block with an unsaved-changes guard. */
const LEAVE_METHODS = new Set(["Page.navigate", "Page.navigateToHistoryEntry", "Page.reload"]);
const ANNOTATING_MESSAGE =
  "This page is being annotated in the desktop app. Input resumes when the annotation ends.";
const FOCUS_IDLE = "5 seconds";
/** How long a screenshot waits for the client to draw its guest at full detail. */
const CAPTURE_DRAW_WAIT = "1 second";
/** Most waits settle within a frame or two of this, so a quick one is never prodded. */
const PAINT_NUDGE_FIRST_MS = 250;
/** A long wait, such as a page awaiting a timer, is prodded less often as it goes on. */
const PAINT_NUDGE_LONGEST_MS = 2_000;
/** Electron's capture has no deadline and a cold guest can stall one, so a second may follow. */
const PAINT_NUDGE_IN_FLIGHT = 2;
/** Well inside the server's attachment deadline, for a first page that never reports it is up. */
const FIRST_PAGE_TIMEOUT = "5 seconds";
const DOWNLOAD_COPY_TIMEOUT = "30 seconds";
const ERR_ABORTED = -3;
const SURFACE_LAYOUT_TIMEOUT_MS = 2_500;

export interface DesktopBrowserTabKey {
  readonly threadId: string;
  readonly tabId: string;
  readonly desktopHostId?: string | undefined;
}

export interface DesktopBrowserTabDebugger {
  readonly webContents: Electron.WebContents;
  readonly debugger: Electron.Debugger;
  /** Runs after the server clears the tab's cookies, so state kept beside them goes too. */
  readonly cookiesCleared?: () => Promise<void>;
  /** Whether the person at this window is annotating the page, whose overlay is theirs alone. */
  readonly annotating?: () => boolean;
  /** Paints a base64 PNG's transparent pixels white. */
  readonly flattenScreenshot?: (pngBase64: string) => string;
}

const keyOf = ({ threadId, tabId, desktopHostId = "local" }: DesktopBrowserTabKey) =>
  JSON.stringify([desktopHostId, threadId, tabId]);

const trackFrameSession = (
  tab: {
    readonly frameSessions: Map<string, string>;
    readonly frameDetachListeners: Map<string, Set<() => void>>;
  },
  method: string,
  params: unknown,
): string | undefined => {
  if (method === "Target.attachedToTarget") {
    const { sessionId, targetInfo } = params as {
      readonly sessionId?: string;
      readonly targetInfo?: { readonly targetId?: string; readonly type?: string };
    };
    if (targetInfo?.type === "iframe" && targetInfo.targetId && sessionId) {
      tab.frameSessions.set(targetInfo.targetId, sessionId);
      return sessionId;
    }
  } else if (method === "Target.detachedFromTarget") {
    const { sessionId } = params as { readonly sessionId?: string };
    for (const [frameId, frameSession] of tab.frameSessions) {
      if (frameSession === sessionId) tab.frameSessions.delete(frameId);
    }
    if (sessionId === undefined) return undefined;
    const listeners = tab.frameDetachListeners.get(sessionId);
    tab.frameDetachListeners.delete(sessionId);
    for (const listener of listeners ?? []) listener();
  }
  return undefined;
};

/**
 * A worker has no frame to wait on, and target bookkeeping never waits on one. Playwright sets up
 * every worker a page starts, and once a screenshot has taken Chromium's capture wake lock, each
 * focus hold takes it again, so holding focus for these kept the display awake beside idle pages.
 */
const mayWaitOnFrame = (
  frameSessions: ReadonlyMap<string, string>,
  method: string,
  sessionId: string | undefined,
) =>
  !method.startsWith("Target.") &&
  (sessionId === undefined || [...frameSessions.values()].includes(sessionId));

const watchFrameDetach =
  (tab: {
    readonly frameSessions: Map<string, string>;
    readonly frameDetachListeners: Map<string, Set<() => void>>;
  }): FrameDetachWatch =>
  (sessionId, listener) => {
    if (![...tab.frameSessions.values()].includes(sessionId)) {
      listener();
      return () => {};
    }
    const listeners = tab.frameDetachListeners.get(sessionId) ?? new Set();
    tab.frameDetachListeners.set(sessionId, listeners);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0 && tab.frameDetachListeners.get(sessionId) === listeners) {
        tab.frameDetachListeners.delete(sessionId);
      }
    };
  };

const liveHostWebContents = (guest: Electron.WebContents) => {
  if (guest.isDestroyed()) return undefined;
  const host = guest.hostWebContents;
  return host && !host.isDestroyed() ? host : undefined;
};

type DownloadCopy = (source: string, fileName: string) => Effect.Effect<void>;

interface AttachedTab {
  readonly key: DesktopBrowserTabKey;
  readonly debuggee: DesktopBrowserTabDebugger;
  readonly runtimeTabId: string;
  readonly popup: NativePopup | undefined;
  readonly surfaceLeases: Map<string, { readonly deadline: number | null }>;
  readonly renderingLeases: Map<string, () => void>;
  relay: CdpRelayConnection | null;
  navigation: number;
  screenshotTurn: object | null;
  /** Each keeps the guest painting while whoever queued it still waits, and focused while `held`. */
  readonly waitingScreenshots: Array<{
    readonly start: () => void;
    readonly live: () => boolean;
    held: boolean;
  }>;
  presented: boolean;
  rendering: boolean;
  lifecycle: Promise<void>;
  frozen: boolean | undefined;
  downloadDirectory: string | null;
  pendingDownloadGuid: string | null;
  readonly downloadCompletions: Map<string, (() => void) | null>;
  agentInputAt: number;
  /** When the agent last drove the page with no person's input through a viewer since. */
  agentLedAt: number;
  /** The agent drove the page and no person has since, so what it still does is the agent's. */
  agentOwnsPage: boolean;
  /**
   * Relayed presses sent and not answered. Electron reports each as a press before its answer,
   * but over some cross-site frames, such as a rounded one, only after the send has returned.
   */
  relayedPresses: number;
  readonly onLocalInput: (event: Electron.Event, input: { readonly type: string }) => void;
  focusEmulated: boolean;
  focusChange: Promise<void> | null;
  /** The server's streamed viewer size, which the renderer gives the webview while it hides it. */
  viewerSize: { readonly width: number; readonly height: number } | null;
  focusUses: number;
  /**
   * Each pending command, by the extra session waiting on it (the main connection's have none)
   * and the target session it was sent to.
   */
  readonly focusPending: Map<
    object,
    { readonly owner: string | undefined; readonly sessionId: string | undefined }
  >;
  /** Screenshots taking their turn, including readiness waits; each keeps painting until settled. */
  readonly capturing: Set<object>;
  /** Each wait on the guest's next frame, as whether it still waits; the guest is prodded until none do. */
  readonly frameWaits: Set<() => boolean>;
  /** Sessions of the guest's cross-site frames that Chromium attached, by frame id. */
  readonly frameSessions: Map<string, string>;
  /** Input sent to a frame session, waiting to learn if the frame detaches first. */
  readonly frameDetachListeners: Map<string, Set<() => void>>;
  nudging: Fiber.Fiber<void> | null;
  /** A wait outlasted its first nudge, so the guest is painted and unthrottled like a capture. */
  frameStalled: boolean;
  /** Whether the client keeps the guest painting, as published on `painting`. */
  painting: boolean;
  /**
   * Driven by the agent since its thread's last turn ended or the guest last throttled. A
   * turn's start can reach us after its first command, so this holds focus once it does.
   */
  agentUsed: boolean;
  focusReleasing: boolean;
  /** The sessions sharing the guest's one Chromium screencast; it stops with the last of them. */
  readonly screencasts: Map<string | undefined, { started: boolean; pending: number }>;
  remoteDownloadDirectory: Promise<string> | null;
  readonly onMessage: (
    event: Electron.Event,
    method: string,
    params: unknown,
    sessionId: string,
  ) => void;
  readonly onNewDocument: () => void;
  /**
   * The server's last command that leaves the page. Electron answers a page's unsaved-changes
   * guard before the server can, so a `blocked` one keeps the server's dialog open and is sent
   * again, `approved`, when that dialog is accepted.
   */
  leave: {
    readonly method: string;
    readonly params: Record<string, unknown>;
    state: "sent" | "blocked" | "approved";
  } | null;
  readonly onPreventUnload: (event: Electron.Event) => void;
  readonly onNavigationStarted: (
    event: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>,
  ) => void;
  /** Stops waiting for the first page; set until the tab is announced. */
  stopWaiting: (() => void) | null;
  readonly restoreThreadLinks: () => Promise<void>;
  readonly cancelThreadLink: () => void;
  threadLinkWindow: string | undefined;
}

interface NativePopup {
  readonly kind: "popup" | "root";
  readonly creation:
    | {
        readonly profileId: string;
        readonly environmentId: string;
        readonly serverEpoch: string;
        readonly url: string;
        readonly requestId: string;
        // Cancellation ends when the server commits tab ownership; no page backing ever migrates.
        stage: "created" | "accepted" | "published";
      }
    | undefined;
  readonly id: string;
  readonly source: DesktopBrowserTabKey;
  readonly window: Electron.BrowserWindow;
  readonly contents: Electron.WebContents;
  readonly release: () => void;
  lifecycle: Promise<void>;
  frozen: boolean | undefined;
  boundKey: DesktopBrowserTabKey | undefined;
  closing: boolean;
  closeRequest: { readonly requestId: string; canceled: boolean } | undefined;
}

export class DesktopBrowserHost extends Context.Service<
  DesktopBrowserHost,
  {
    readonly events: Stream.Stream<Uint8Array>;
    readonly remoteEvents: Stream.Stream<{
      readonly desktopHostId: string;
      readonly event: DesktopBrowserEvent;
    }>;
    readonly handleRemoteCommand: (input: {
      readonly desktopHostId: string;
      readonly command: DesktopBrowserCommand;
    }) => Effect.Effect<void>;
    readonly handleCommandLine: (line: string) => Effect.Effect<void>;
    readonly bindEnvironment: (
      desktopHostId: string,
      environmentId: string,
      resolveProfile: ResolveDesktopBrowserProfile,
    ) => Effect.Effect<void, DesktopBrowserTransportError>;
    readonly setRootFactory: (
      create: (input: {
        readonly environmentId: string;
        readonly profileId: string;
        readonly partition: ReturnType<typeof resolvePartitionScope>;
        readonly viewport?: PreviewViewportSetting;
      }) => Effect.Effect<Electron.BrowserWindow, DesktopBrowserTransportError>,
    ) => void;
    readonly attach: (
      key: DesktopBrowserTabKey,
      debuggee: DesktopBrowserTabDebugger,
      runtimeTabId: string,
    ) => void;
    readonly reserveTab: (runtimeTabId: string, key: DesktopBrowserTabKey) => boolean;
    readonly releaseReservation: (runtimeTabId: string) => void;
    /** Registers only the actual child window delivered by Electron's did-create-window. */
    readonly registerPopup: (
      source: DesktopBrowserTabKey,
      window: Electron.BrowserWindow,
      url?: string,
    ) => void;
    readonly surfaceResponse: (response: DesktopBrowserSurfaceResponse, senderId: number) => void;
    readonly setPresentation: (input: DesktopBrowserPresentationInput, senderId: number) => void;
    readonly setMainWindow: (window: Electron.BrowserWindow) => void;
    readonly setPictureInPictureWindow: (
      runtimeTabId: string,
      window: Electron.BrowserWindow | null,
    ) => void;
    /** Shares the preview manager's base policy with temporary automation rendering leases. */
    readonly setBackgroundThrottling: (contents: Electron.WebContents, enabled: boolean) => void;
    readonly detach: (key: DesktopBrowserTabKey) => void;
    readonly loadFailed: (key: DesktopBrowserTabKey, failure: PreviewAutomationLoadError) => void;
    readonly isShown: (key: DesktopBrowserTabKey) => boolean;
    readonly setShown: (key: DesktopBrowserTabKey, shown: boolean | undefined) => void;
    readonly setRecording: (key: DesktopBrowserTabKey, recording: boolean) => void;
    /** Whether the client draws the guest at full detail while it is captured. */
    readonly setCaptureDrawn: (key: DesktopBrowserTabKey, drawn: boolean | undefined) => void;
    readonly humanStartedDownload: (source: Electron.WebContents) => boolean;
    /** A person used this window's own controls, such as the address bar, on the page. */
    readonly personTookPage: (source: Electron.WebContents) => void;
    /** Whether what the page does now follows the agent's input, not a viewer's. */
    readonly agentLedPage: (source: Electron.WebContents) => boolean;
    readonly placeDownload: (
      source: Electron.WebContents,
      item: Electron.DownloadItem,
      copy?: DownloadCopy,
    ) => boolean;
    readonly pointers: Stream.Stream<{
      readonly key: DesktopBrowserTabKey;
      readonly phase: "move" | "click";
      readonly x: number;
      readonly y: number;
    }>;
    /** Whether a guest needs its frames painted while the panel hides it. */
    readonly painting: Stream.Stream<{
      readonly key: DesktopBrowserTabKey;
      readonly active: boolean;
    }>;
    readonly viewerSizes: Stream.Stream<{
      readonly key: DesktopBrowserTabKey;
      readonly size: { readonly width: number; readonly height: number } | null;
    }>;
  }
>()("@t3tools/desktop/preview/DesktopBrowserHost") {}

export const make = Effect.gen(function* () {
  const clientSettings = yield* DesktopClientSettings.DesktopClientSettings;
  const clock = yield* Clock.Clock;
  const now = () => Number(clock.monotonicTimeNanosUnsafe()) / 1_000_000;
  const outbox = yield* PubSub.unbounded<{
    desktopHostId: string;
    event: DesktopBrowserEvent;
  }>();
  const pointers = yield* PubSub.sliding<{
    readonly key: DesktopBrowserTabKey;
    readonly phase: "move" | "click";
    readonly x: number;
    readonly y: number;
  }>(16);
  const painting = yield* PubSub.unbounded<{
    readonly key: DesktopBrowserTabKey;
    readonly active: boolean;
  }>();
  const viewerSizes = yield* PubSub.unbounded<{
    readonly key: DesktopBrowserTabKey;
    readonly size: { readonly width: number; readonly height: number } | null;
  }>();
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  const tabs = new Map<string, AttachedTab>();
  let disposed = false;
  /** Threads whose agent turn runs, by the server's account. */
  const agentTurns = new Map<string, Set<string>>();
  // Visibility can arrive before attachment and must survive debugger detachment.
  const shownTabs = new Map<string, boolean>();
  const recordingTabs = new Set<string>();
  const isShown = (key: DesktopBrowserTabKey) => shownTabs.get(keyOf(key)) === true;
  const drawnTabs = new Set<string>();
  const drawWaiters = new Map<string, Set<() => void>>();
  const popups = new Map<string, NativePopup>();
  const environmentBindings = createDesktopBrowserEnvironmentBindings();
  let createRootWindow: Parameters<DesktopBrowserHost["Service"]["setRootFactory"]>[0] | undefined;
  const rootCreationLock = yield* Semaphore.make(1);
  const canceledCreations = new Set<string>();
  const pendingRootCreations = new Map<
    string,
    DesktopBrowserTabKey & { readonly serverEpoch: string; readonly requestId: string }
  >();
  const creationKey = (key: DesktopBrowserTabKey, requestId: string, profileId: string) =>
    JSON.stringify([keyOf(key), requestId, profileId]);
  const presentedSlots = new Map<string, number>();
  const renderingSlots = new Map<string, number>();
  const emit = (event: DesktopBrowserEvent, desktopHostId = "local") =>
    runFork(PubSub.publish(outbox, { desktopHostId, event }));
  const announcement = (tab: AttachedTab): ReadonlyArray<DesktopBrowserEvent> => {
    const { threadId, tabId } = tab.key;
    const id = keyOf(tab.key);
    const shown = shownTabs.get(id);
    return [
      {
        type: "attached",
        threadId,
        tabId,
        supportsNativeSurface: true,
        ...(tab.presented ? { presented: true } : {}),
        ...(tab.rendering ? { rendering: true } : {}),
      },
      ...(shown === undefined ? [] : [{ type: "shown" as const, threadId, tabId, shown }]),
      ...(recordingTabs.has(id)
        ? [{ type: "recording" as const, threadId, tabId, recording: true }]
        : []),
    ];
  };
  let mainWindow: Electron.BrowserWindow | null = null;
  const sendThreadLink = (
    key: DesktopBrowserTabKey,
    href: string,
    intent?: PreviewThreadLinkIntent["intent"],
  ) => {
    const tab = tabs.get(keyOf(key));
    if (!tab) return false;
    const renderer =
      liveHostWebContents(tab.debuggee.webContents) ??
      (mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents : undefined);
    const link = { threadId: key.threadId, tabId: key.tabId, href };
    renderer?.send(DESKTOP_BROWSER_EVENT_CHANNEL, {
      desktopHostId: key.desktopHostId ?? "local",
      event: intent
        ? { type: "threadLinkIntent", ...link, intent }
        : { type: "threadLink", ...link },
    });
    return renderer !== undefined;
  };
  const sendRendererRequest = (key: DesktopBrowserTabKey, action: "wake" | "unload") => {
    const desktopHostId = key.desktopHostId ?? "local";
    const binding = environmentBindings.get(desktopHostId);
    if (!binding || !mainWindow || mainWindow.isDestroyed()) return;
    const request: DesktopBrowserRendererRequest = {
      threadId: key.threadId,
      tabId: key.tabId,
      environmentId: binding.environmentId,
      desktopHostId,
      action,
    };
    mainWindow.webContents.send(DESKTOP_BROWSER_RENDERER_REQUEST_CHANNEL, request);
  };
  let residentIds: ReadonlySet<string> = new Set();
  const pendingSlots = new Map<string, DesktopBrowserTabKey>();
  const unboundPopups = new Map<string, NativePopup>();
  const lifetime = createNativeBrowserLifetime({
    now,
    schedule: (delayMs, task) => {
      const fiber = runFork(Effect.sleep(delayMs).pipe(Effect.andThen(Effect.sync(task))));
      return () => {
        runFork(Fiber.interrupt(fiber));
      };
    },
    changed: (next) => {
      const removed = [...residentIds].filter((id) => !next.has(id));
      residentIds = next;
      for (const id of removed) {
        const tab = tabs.get(id);
        if (!tab) {
          const reservation = [...pendingSlots].find(([, key]) => keyOf(key) === id);
          const popup = reservation ? unboundPopups.get(reservation[0]) : undefined;
          if (popup) {
            popups.delete(popup.id);
            popup.release();
            emit(
              {
                type: "dormant",
                threadId: popup.source.threadId,
                tabId: popup.source.tabId,
                popupId: popup.id,
              },
              popup.source.desktopHostId,
            );
            if (!popup.window.isDestroyed()) popup.window.destroy();
          }
          continue;
        }
        const popup = tab.popup;
        // Policy unloading retires Chromium, never the saved preview. Detach the
        // destructive native-close listeners before destroying an owned window.
        emit(
          {
            type: "dormant",
            threadId: tab.key.threadId,
            tabId: tab.key.tabId,
            ...(popup?.kind === "root" ? { rootId: popup.id } : {}),
            ...(popup?.kind === "popup" ? { popupId: popup.id } : {}),
          },
          tab.key.desktopHostId,
        );
        if (popup) {
          popups.delete(popup.id);
          popup.release();
        } else sendRendererRequest(tab.key, "unload");
        detach(tab.key);
        if (popup && !popup.window.isDestroyed()) popup.window.destroy();
      }
    },
  });
  let releaseMainWindow: (() => void) | undefined;
  const makeAutomationLifetime = () => ({
    closed: false,
    windows: new Set<Electron.BrowserWindow>(),
  });
  let automationLifetime = makeAutomationLifetime();
  const closeAutomationLifetime = (lifetime: ReturnType<typeof makeAutomationLifetime>) => {
    lifetime.closed = true;
    for (const window of lifetime.windows) {
      if (!window.isDestroyed()) window.destroy();
    }
    lifetime.windows.clear();
  };
  const ownAutomationWindow = (
    lifetime: ReturnType<typeof makeAutomationLifetime>,
    window: Electron.BrowserWindow,
  ) => {
    if (lifetime.closed) {
      if (!window.isDestroyed()) window.destroy();
      return false;
    }
    lifetime.windows.add(window);
    window.once("closed", () => lifetime.windows.delete(window));
    return true;
  };
  const pictureInPictureWindows = new Map<
    string,
    { window: Electron.BrowserWindow; release: () => void }
  >();
  const windowVisible = (window: Electron.BrowserWindow | null | undefined) =>
    window !== null &&
    window !== undefined &&
    !window.isDestroyed() &&
    window.isVisible() &&
    !window.isMinimized();
  const nativePresented = (runtimeTabId: string, senderId: number | undefined) =>
    (senderId !== undefined &&
      mainWindow !== null &&
      windowVisible(mainWindow) &&
      mainWindow.webContents.id === senderId &&
      presentedSlots.get(runtimeTabId) === senderId) ||
    windowVisible(pictureInPictureWindows.get(runtimeTabId)?.window);
  const updatePresentation = (tab: AttachedTab) => {
    const presented = tab.popup
      ? windowVisible(tab.popup.window)
      : nativePresented(tab.runtimeTabId, liveHostWebContents(tab.debuggee.webContents)?.id);
    if (tab.presented === presented) {
      syncNativeLifetime();
      return;
    }
    tab.presented = presented;
    emit(
      { type: "presentation", threadId: tab.key.threadId, tabId: tab.key.tabId, presented },
      tab.key.desktopHostId,
    );
    syncNativeLifetime();
  };
  const rendererRenderingActive = (tab: AttachedTab) =>
    renderingSlots.get(tab.runtimeTabId) === liveHostWebContents(tab.debuggee.webContents)?.id &&
    renderingSlots.has(tab.runtimeTabId);
  const renderingActive = (tab: AttachedTab) =>
    tab.presented ||
    tab.focusEmulated ||
    tab.painting ||
    tab.renderingLeases.size > 0 ||
    rendererRenderingActive(tab) ||
    (tab.popup?.creation !== undefined && tab.popup.creation.stage !== "published");
  const syncNativeLifetime = () => {
    if (disposed) return;
    const pendingIds = [...pendingSlots.values()].map(keyOf);
    const demanded = new Set<string>(
      [...pendingSlots]
        .filter(
          ([slot]) => !unboundPopups.has(slot) || windowVisible(unboundPopups.get(slot)?.window),
        )
        .map(([, key]) => keyOf(key)),
    );
    for (const [id, tab] of tabs) {
      if (tab.debuggee.webContents.isDestroyed()) continue;
      const active = renderingActive(tab);
      // Server surface leases already protect their process through the server's activity owner.
      const rendererActive = rendererRenderingActive(tab);
      if (tab.rendering !== rendererActive) {
        tab.rendering = rendererActive;
        emit(
          {
            type: "rendering",
            threadId: tab.key.threadId,
            tabId: tab.key.tabId,
            active: rendererActive,
          },
          tab.key.desktopHostId,
        );
      }
      if (active) demanded.add(id);
      const update = tab.lifecycle.then(async () => {
        if (disposed || tabs.get(id) !== tab || tab.debuggee.webContents.isDestroyed()) return;
        const frozen = !renderingActive(tab);
        if (tab.frozen === frozen) return;
        await tab.debuggee.debugger.sendCommand("Page.setWebLifecycleState", {
          state: frozen ? "frozen" : "active",
        });
        tab.frozen = frozen;
      });
      tab.lifecycle = update.catch(() => undefined);
    }
    for (const popup of unboundPopups.values()) {
      popup.lifecycle = popup.lifecycle
        .then(async () => {
          if (disposed) return;
          const frozen = !windowVisible(popup.window);
          if (popup.boundKey || popup.contents.isDestroyed() || popup.frozen === frozen) return;
          await popup.contents.debugger.sendCommand("Page.setWebLifecycleState", {
            state: frozen ? "frozen" : "active",
          });
          popup.frozen = frozen;
        })
        .catch(() => undefined);
    }
    // New attachments were created by actual viewer or automation demand.
    // Admit them once even when their first presentation update is still in flight.
    for (const id of tabs.keys()) if (!residentIds.has(id)) demanded.add(id);
    lifetime.update(new Set([...tabs.keys(), ...pendingIds]), demanded);
  };
  const reserveTab = (runtimeTabId: string, key: DesktopBrowserTabKey) => {
    syncNativeLifetime();
    if (!lifetime.reserve(keyOf(key))) return false;
    pendingSlots.set(runtimeTabId, key);
    syncNativeLifetime();
    return true;
  };
  const releaseReservation = (runtimeTabId: string) => {
    pendingSlots.delete(runtimeTabId);
    unboundPopups.delete(runtimeTabId);
    scheduleNativeLifetime();
  };
  let syncQueued = false;
  const scheduleNativeLifetime = () => {
    if (disposed || syncQueued) return;
    syncQueued = true;
    queueMicrotask(() => {
      syncQueued = false;
      syncNativeLifetime();
    });
  };
  const observeWindow = (window: Electron.BrowserWindow, changed: () => void) => {
    window.on("show", changed);
    window.on("hide", changed);
    window.on("minimize", changed);
    window.on("restore", changed);
    window.on("closed", changed);
    return () => {
      window.off("show", changed);
      window.off("hide", changed);
      window.off("minimize", changed);
      window.off("restore", changed);
      window.off("closed", changed);
    };
  };
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      disposed = true;
      releaseMainWindow?.();
      lifetime.dispose();
      closeAutomationLifetime(automationLifetime);
      for (const entry of pictureInPictureWindows.values()) entry.release();
      for (const popup of popups.values()) {
        if (popup.boundKey) detach(popup.boundKey);
        popup.release();
        if (popup.kind === "root" && !popup.window.isDestroyed()) popup.window.destroy();
      }
      popups.clear();
    }),
  );
  const unthrottledContents = new Map<Electron.WebContents, number>();
  const setBackgroundThrottling = (contents: Electron.WebContents, enabled: boolean) =>
    holdBackgroundThrottlingOff(contents, "frame-capture", !enabled);
  const acquireUnthrottledContents = (contents: Electron.WebContents) => {
    if (contents.isDestroyed()) throw new Error("Browser rendering guest is unavailable.");
    const references = unthrottledContents.get(contents) ?? 0;
    if (references === 0) holdBackgroundThrottlingOff(contents, "browser-rendering", true);
    unthrottledContents.set(contents, references + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const remaining = (unthrottledContents.get(contents) ?? 1) - 1;
      if (remaining > 0) {
        unthrottledContents.set(contents, remaining);
        return;
      }
      unthrottledContents.delete(contents);
      try {
        holdBackgroundThrottlingOff(contents, "browser-rendering", false);
      } catch (cause) {
        runFork(Effect.logWarning("Failed to restore browser surface throttling.", { cause }));
      }
    };
  };
  const acquireRendering = (tab: AttachedTab) => {
    const guest = tab.debuggee.webContents;
    const host = liveHostWebContents(guest);
    if (guest.isDestroyed() || (!tab.popup && (!host || host.isDestroyed()))) return null;
    const releases: Array<() => void> = [];
    try {
      for (const contents of new Set(tab.popup ? [guest] : [host!, guest]))
        releases.push(acquireUnthrottledContents(contents));
      return () => {
        for (const release of releases.toReversed()) release();
      };
    } catch {
      for (const release of releases.toReversed()) release();
      return null;
    }
  };
  const releaseSurfaceLease = (tab: AttachedTab, leaseId: string) => {
    tab.surfaceLeases.delete(leaseId);
    tab.renderingLeases.get(leaseId)?.();
    tab.renderingLeases.delete(leaseId);
    scheduleNativeLifetime();
  };
  let nextSurfaceRequest = 0;
  const pendingSurfaces = new Map<
    string,
    {
      readonly tab: AttachedTab;
      readonly request: DesktopBrowserSurfaceRequest;
      readonly serverRequestId: string;
      readonly senderId: number;
      readonly timer: Fiber.Fiber<void>;
    }
  >();
  const sendSurface = (tab: AttachedTab, request: DesktopBrowserSurfaceRequest) => {
    if (tab.popup) return false;
    const host = liveHostWebContents(tab.debuggee.webContents);
    if (!host || host.isDestroyed()) return false;
    try {
      host.send(DESKTOP_BROWSER_SURFACE_REQUEST_CHANNEL, request);
      return true;
    } catch {
      return false;
    }
  };
  const finishSurface = (requestId: string, response: DesktopBrowserSurfaceResponse) => {
    const pending = pendingSurfaces.get(requestId);
    if (!pending) return;
    pendingSurfaces.delete(requestId);
    runFork(Fiber.interrupt(pending.timer));
    const { tab, request } = pending;
    if (tabs.get(keyOf(tab.key)) !== tab) return;
    if (request.action === "acquire" && response.viewport === null) {
      releaseSurfaceLease(tab, request.leaseId);
      sendSurface(tab, { ...request, action: "release" });
    }
    emit(
      {
        ...response,
        type: "surfaceReady",
        threadId: tab.key.threadId,
        tabId: tab.key.tabId,
        requestId: pending.serverRequestId,
      },
      tab.key.desktopHostId,
    );
  };
  const cancelSurfaceRequests = (tab: AttachedTab, leaseId?: string) => {
    for (const [id, pending] of pendingSurfaces) {
      if (pending.tab !== tab || (leaseId !== undefined && pending.request.leaseId !== leaseId))
        continue;
      pendingSurfaces.delete(id);
      runFork(Fiber.interrupt(pending.timer));
    }
  };
  const clearSurfaceLeases = (tab: AttachedTab) => {
    cancelSurfaceRequests(tab);
    for (const leaseId of tab.surfaceLeases.keys()) {
      sendSurface(tab, {
        type: "surface",
        ...tab.key,
        runtimeTabId: tab.runtimeTabId,
        requestId: `surface-cleanup:${++nextSurfaceRequest}`,
        leaseId,
        action: "release",
      });
      releaseSurfaceLease(tab, leaseId);
    }
    tab.surfaceLeases.clear();
  };
  const surfaceResponse = (response: DesktopBrowserSurfaceResponse, senderId: number) => {
    const pending = pendingSurfaces.get(response.requestId);
    if (!pending || pending.senderId !== senderId) return;
    finishSurface(response.requestId, response);
  };

  const nextScreenshot = (tab: AttachedTab) => {
    tab.screenshotTurn = null;
    tab.waitingScreenshots.shift()?.start();
    releaseFocusWhenIdle(tab);
    syncPainting(tab);
  };

  /**
   * Chromium below 157 crashes the whole app when a guest's renderer exits with a
   * screenshot copy in flight (crbug.com/567321049). Overlapping screenshots make that
   * far likelier, and one the server gave up on stays pending in Chromium, so each guest
   * gets one at a time. One whose relay or session has since gone is dropped unsent.
   */
  const takeScreenshot = (
    tab: AttachedTab,
    relay: CdpRelayConnection,
    ownerLive: () => boolean,
    /** Sends only while `current` holds; holds focus only while `held`. */
    capture: (current: () => boolean, held: boolean) => Promise<unknown>,
    signal: AbortSignal | undefined,
  ) =>
    new Promise<unknown>((resolve, reject) => {
      const live = () => tab.relay === relay && ownerLive();
      const waiting = {
        start: () => {
          if (!live()) {
            reject(new Error("The preview connection that asked for this screenshot closed."));
            nextScreenshot(tab);
            return;
          }
          if (signal?.aborted) {
            reject(new Error("The preview screenshot deadline expired while waiting."));
            nextScreenshot(tab);
            return;
          }
          const turn = {};
          tab.screenshotTurn = turn;
          capture(() => tab.screenshotTurn === turn && live(), waiting.held)
            .finally(() => {
              if (tab.screenshotTurn === turn) nextScreenshot(tab);
            })
            .then(resolve, reject);
        },
        live,
        held: true,
      };
      if (tab.screenshotTurn === null) waiting.start();
      else {
        // The one ahead may be abandoned mid-capture; it needs frames to finish and free its turn.
        tab.waitingScreenshots.push(waiting);
        setFocusEmulation(tab, true);
        syncPainting(tab);
      }
    });

  // Cross-site frames run their own FocusController and need the emulation too. A frame can detach
  // without answering, so its reply must not gate the relay; its session keeps the order anyway.
  const emulateFrameFocus = (tab: AttachedTab, sessionId: string, enabled: boolean) =>
    void tab.debuggee.debugger
      .sendCommand("Emulation.setFocusEmulationEnabled", { enabled }, sessionId)
      .catch(() => undefined);

  /**
   * Chromium counts a focus-emulated guest as captured, so a guest the panel hides would
   * never throttle. Without it, a hidden guest paints no frames and focus() fires no focus
   * events, so the guest is emulated focused while the server drives it or streams it.
   */
  const setFocusEmulation = (tab: AttachedTab, enabled: boolean) => {
    if (tab.focusEmulated === enabled) return;
    tab.focusEmulated = enabled;
    for (const sessionId of tab.frameSessions.values()) emulateFrameFocus(tab, sessionId, enabled);
    syncNativeLifetime();
    // A guest that refuses it, or a debugger already gone, behaves as unfocused.
    const change: Promise<void> = tab.debuggee.debugger
      .sendCommand("Emulation.setFocusEmulationEnabled", { enabled })
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        if (tab.focusChange === change) tab.focusChange = null;
      });
    tab.focusChange = change;
  };

  // Emulating the size through the debugger lays the page out but leaves the guest's surface, and
  // so every screencast frame, at the webview's own box. The renderer has to resize that box.
  const setViewerSize = (
    tab: AttachedTab,
    size: { readonly width: number; readonly height: number } | null,
  ) => {
    if (size?.width === tab.viewerSize?.width && size?.height === tab.viewerSize?.height) return;
    tab.viewerSize = size;
    runFork(PubSub.publish(viewerSizes, { key: tab.key, size }));
  };

  const waitingHolds = (tab: AttachedTab) =>
    tab.waitingScreenshots.some((waiting) => waiting.held && waiting.live());

  const releaseFocusWhenIdle = (tab: AttachedTab) => {
    if (tab.focusReleasing) return;
    tab.focusReleasing = true;
    runFork(
      Effect.gen(function* () {
        let uses: number;
        do {
          uses = tab.focusUses;
          yield* Effect.sleep(FOCUS_IDLE);
        } while (uses !== tab.focusUses);
        tab.focusReleasing = false;
        // The last pending command to settle starts another idle wait.
        if (tab.focusPending.size > 0 || tab.screencasts.size > 0 || waitingHolds(tab)) {
          return;
        }
        // The agent pauses to think between steps; its tab stays focused until the turn ends.
        if (
          tab.agentUsed &&
          agentTurns.get(tab.key.desktopHostId ?? "local")?.has(tab.key.threadId)
        )
          return;
        tab.agentUsed = false;
        if (tabs.get(keyOf(tab.key)) === tab) setFocusEmulation(tab, false);
      }),
    );
  };

  /**
   * Electron composites no offscreen guest, so a screenshot, screencast or stalled command waits for a frame
   * that never comes. The client paints the guest behind the app while one is pending; the
   * capture then finishes on its own, and the guest goes back offscreen once none is.
   */
  const syncPainting = (tab: AttachedTab) => {
    const active =
      tabs.get(keyOf(tab.key)) === tab &&
      (tab.screencasts.size > 0 ||
        tab.capturing.size > 0 ||
        tab.frameStalled ||
        tab.waitingScreenshots.some((waiting) => waiting.live()));
    if (tab.painting === active) return;
    tab.painting = active;
    // A screenshot can still need frames after its focus hold is released.
    syncNativeLifetime();
    runFork(PubSub.publish(painting, { key: tab.key, active }));
  };

  /** By guest rather than attachment, since reopening DevTools reattaches the same guest. */
  const nativeCaptures = new WeakMap<Electron.WebContents, number>();
  const startNudging = (tab: AttachedTab) => {
    tab.nudging ??= runFork(nudgePaint(tab, PAINT_NUDGE_FIRST_MS));
  };

  const endNudging = (tab: AttachedTab) => {
    tab.nudging = null;
    if (!tab.frameStalled) return;
    tab.frameStalled = false;
    syncPainting(tab);
  };

  /**
   * A hidden, minimized or covered window (which Electron reports as visible) stops drawing its
   * guest, so a wait on its next frame never ends. Electron's own capture still draws one.
   */
  const nudgePaint = (tab: AttachedTab, delayMs: number): Effect.Effect<void> =>
    Effect.sleep(delayMs).pipe(
      Effect.andThen(
        Effect.suspend(() => {
          const { webContents } = tab.debuggee;
          for (const waits of tab.frameWaits) if (!waits()) tab.frameWaits.delete(waits);
          if (
            tab.frameWaits.size === 0 ||
            tabs.get(keyOf(tab.key)) !== tab ||
            webContents.isDestroyed()
          ) {
            endNudging(tab);
            return Effect.void;
          }
          // On Windows a hidden window's throttled guest draws nothing, and capturePage cannot wake it.
          if (!tab.frameStalled) {
            tab.frameStalled = true;
            syncPainting(tab);
          }
          const inFlight = nativeCaptures.get(webContents) ?? 0;
          if (inFlight < PAINT_NUDGE_IN_FLIGHT) {
            nativeCaptures.set(webContents, inFlight + 1);
            const settled = () => {
              nativeCaptures.set(webContents, (nativeCaptures.get(webContents) ?? 1) - 1);
            };
            webContents.capturePage().then(settled, settled);
          }
          return nudgePaint(tab, Math.min(delayMs * 2, PAINT_NUDGE_LONGEST_MS));
        }),
      ),
    );

  /** Prods the guest while `work` is pending and `waits` holds; one loop serves all of a tab's waits. */
  const nudgedUntilSettled = <A>(
    tab: AttachedTab,
    waits: () => boolean,
    work: () => Promise<A>,
  ) => {
    tab.frameWaits.add(waits);
    startNudging(tab);
    return work().finally(() => {
      tab.frameWaits.delete(waits);
      if (tab.frameWaits.size > 0 || tab.nudging === null) return;
      runFork(Fiber.interrupt(tab.nudging));
      endNudging(tab);
    });
  };

  /** A command may wait on the page's next frame, so the guest stays focused until it settles. */
  const holdFocus = <A>(
    tab: AttachedTab,
    owner: string | undefined,
    sessionId: string | undefined,
    work: () => Promise<A>,
  ) => {
    const pending = {};
    tab.focusPending.set(pending, { owner, sessionId });
    tab.focusUses += 1;
    setFocusEmulation(tab, true);
    releaseFocusWhenIdle(tab);
    // Dropping the hold, at a turn's end or a new document, stops the prods too.
    return nudgedUntilSettled(tab, () => tab.focusPending.has(pending), work).finally(() => {
      if (!tab.focusPending.delete(pending)) return;
      tab.focusUses += 1;
      releaseFocusWhenIdle(tab);
    });
  };

  /**
   * A scaled guest rasters at its on-screen size until the client draws it at full detail,
   * and a screenshot taken before that copies the blurred frame. A client that cannot draw
   * (a hidden window, say) only delays the capture.
   */
  const whenDrawn = (tab: AttachedTab) =>
    new Promise<void>((resolve) => {
      const id = keyOf(tab.key);
      const waiters = drawWaiters.get(id) ?? new Set();
      drawWaiters.set(id, waiters);
      const done = () => {
        waiters.delete(done);
        if (waiters.size === 0 && drawWaiters.get(id) === waiters) drawWaiters.delete(id);
        resolve();
      };
      waiters.add(done);
      runFork(Effect.sleep(CAPTURE_DRAW_WAIT).pipe(Effect.andThen(Effect.sync(done))));
    });

  /** Chromium answers a capture, and frees its wake lock, only once the guest paints a frame. */
  const paintUntilAnswered = <A>(tab: AttachedTab, send: () => Promise<A>) => {
    const sent = {};
    tab.capturing.add(sent);
    syncPainting(tab);
    const sendNudged = () => nudgedUntilSettled(tab, () => tab.capturing.has(sent), send);
    // Sent at once when already drawn, so it keeps its place among the commands after it.
    return (drawnTabs.has(keyOf(tab.key)) ? sendNudged() : whenDrawn(tab).then(sendNudged)).finally(
      () => {
        tab.capturing.delete(sent);
        syncPainting(tab);
      },
    );
  };

  /**
   * Chromium can leave a command unanswered, so the screenshot guard's release points
   * also end every focus hold: a released relay has no one waiting, and a new document
   * answers nothing pending from the old one. A released relay's screencast has no viewer.
   */
  const dropFocusHolds = (tab: AttachedTab) => {
    tab.focusPending.clear();
    releaseFocusWhenIdle(tab);
    syncPainting(tab);
  };

  const dropRelay = (tab: AttachedTab) => {
    const hadRelay = tab.relay !== null;
    tab.relay = null;
    tab.downloadCompletions.clear();
    if (hadRelay && !tab.debuggee.webContents.isDestroyed())
      void tab.restoreThreadLinks().catch(() => undefined);
    tab.screencasts.clear();
    tab.agentUsed = false;
    setViewerSize(tab, null);
    dropFocusHolds(tab);
  };

  /** An owner that leaves without stopping would otherwise keep the screencast running unseen. */
  const leaveScreencast = (tab: AttachedTab, owner: string | undefined) => {
    if (!tab.screencasts.delete(owner) || tab.screencasts.size > 0) return;
    void tab.debuggee.debugger.sendCommand("Page.stopScreencast").catch(() => {});
  };

  /** A detached session, such as a closed viewer, waits on nothing it sent. */
  const dropSessionHolds = (tab: AttachedTab, owner: string) => {
    leaveScreencast(tab, owner);
    for (const [pending, holder] of tab.focusPending) {
      if (holder.owner === owner) tab.focusPending.delete(pending);
    }
    releaseFocusWhenIdle(tab);
    syncPainting(tab);
  };

  /** Electron never answers a command sent to a target that went away, such as a removed iframe. */
  const dropTargetHolds = (tab: AttachedTab, sessionId: string) => {
    for (const [pending, holder] of tab.focusPending) {
      if (holder.sessionId === sessionId) tab.focusPending.delete(pending);
    }
    releaseFocusWhenIdle(tab);
  };

  /**
   * A command the server stopped waiting on, such as a timed-out screenshot or evaluation,
   * may never settle; the turn's end ends every focus hold. The agent also sends on its own extra
   * session, so this cannot spare other sessions; a viewer's screencast still holds.
   */
  const endAgentTurn = (threadId: string, desktopHostId: string) => {
    agentTurns.get(desktopHostId)?.delete(threadId);
    for (const tab of tabs.values()) {
      if (tab.key.threadId !== threadId || (tab.key.desktopHostId ?? "local") !== desktopHostId)
        continue;
      tab.agentUsed = false;
      // Still sent in turn, so the queue keeps moving, but no longer kept focused.
      for (const waiting of tab.waitingScreenshots) waiting.held = false;
      dropFocusHolds(tab);
    }
  };

  const sendBoundedSurfaceCommand = yield* makeBoundedSurfaceCommand(now);
  const relayFor = (tab: AttachedTab) => {
    if (tab.relay) return tab.relay;
    tab.cancelThreadLink();
    const { webContents, debugger: debuggee, cookiesCleared } = tab.debuggee;
    const routeHidden = routeMouseToFrame(debuggee, tab.frameSessions, watchFrameDetach(tab));
    const routeKeys = routeKeysToFrame(debuggee, tab.frameSessions, watchFrameDetach(tab));
    // Read when the pointer queue reaches the event: a guest the window shows routes its own input.
    const routeMouse: PointerRoute = (params) =>
      isShown(tab.key) ? Promise.resolve(null) : routeHidden(params);
    // The annotation overlay lives in the guest and takes any input sent there as the
    // person's at this window, so relayed input waits until they finish.
    const annotated = (method: string) =>
      method.startsWith("Input.") && tab.debuggee.annotating?.() === true;
    // JPEG has no alpha, so Chromium has already turned transparent pixels black there.
    const flattenScreenshot = (result: unknown, params: Record<string, unknown>) => {
      const flatten = tab.debuggee.flattenScreenshot;
      const data = (result as { readonly data?: unknown } | null)?.data;
      if (!flatten || (params["format"] ?? "png") !== "png" || typeof data !== "string") {
        return result;
      }
      return { ...(result as object), data: flatten(data) };
    };
    const send = async (
      method: string,
      params: Record<string, unknown>,
      sessionId?: string,
      received?: () => void,
      owner?: string,
    ) => {
      const navigation = tab.navigation;
      // A press can wait for host composition while the document or the requesting session
      // changes. Its release still belongs to the delivered press, so only presses check the page.
      const press = params["type"] === "mousePressed" || params["type"] === "touchStart";
      const checkInput = () => {
        if (annotated(method)) throw new Error(ANNOTATING_MESSAGE);
        if (
          method.startsWith("Input.") &&
          (tab.relay !== relay ||
            (press && tab.navigation !== navigation) ||
            (owner !== undefined && detachedOwners.has(owner)))
        ) {
          throw new Error(
            "The preview changed before it took this input. Check the page before retrying.",
          );
        }
      };
      let pressSent = false;
      const beforeDispatch = () => {
        checkInput();
        if (fromAgent(owner) && claimsPage(method, params)) tab.agentOwnsPage = true;
        if (pressSent || !method.startsWith("Input.") || !RELAYED_PRESS.has(params["type"])) return;
        pressSent = true;
        tab.relayedPresses += 1;
      };
      // Pointer input can wait its turn, and a person's press until then is still theirs.
      if (method === "Input.dispatchMouseEvent" || method === "Input.dispatchTouchEvent")
        checkInput();
      else beforeDispatch();
      if (sessionId === undefined) {
        const blocked = tab.leave?.state === "blocked" ? tab.leave : null;
        if (blocked && method === "Page.handleJavaScriptDialog") {
          const accept = params["accept"] === true;
          if (accept) blocked.state = "approved";
          else tab.leave = null;
          tab.relay?.event("Page.javascriptDialogClosed", { result: accept, userInput: "" }, "");
          if (accept) {
            void sendPageCommand(webContents, debuggee, blocked.method, blocked.params).catch(
              () => {
                if (tab.leave === blocked) tab.leave = null;
              },
            );
          }
          return {};
        }
        if (LEAVE_METHODS.has(method)) tab.leave = { method, params, state: "sent" };
      }
      const result = await (method === "Page.getFrameTree" && received !== undefined
        ? debuggee.sendCommand(method, params, sessionId).then((result) => {
            received();
            return result;
          })
        : sendPageCommand(
            webContents,
            debuggee,
            method,
            params,
            sessionId,
            routeMouse,
            beforeDispatch,
            routeKeys,
          ).finally(() => {
            if (pressSent) tab.relayedPresses -= 1;
          }));
      if (method === "Network.clearBrowserCookies") await cookiesCleared?.();
      return result;
    };
    const detachedOwners = new Set<string>();
    /** Viewers and recordings stream; the agent's own sessions never do. */
    const streamingOwners = new Set<string>();
    const fromAgent = (owner: string | undefined) =>
      owner === undefined || !streamingOwners.has(owner);
    const relay: CdpRelayConnection = createCdpRelayConnection(
      {
        send: async (method, params, sessionId, owner, received) => {
          if (annotated(method)) return Promise.reject(new Error(ANNOTATING_MESSAGE));
          return sendBoundedSurfaceCommand(tab.surfaceLeases, method, (signal) => {
            // A child session's screencast is not the page's, such as a late one on a detached session.
            const stream =
              sessionId === undefined && method === "Page.startScreencast"
                ? (tab.screencasts.get(owner) ?? { started: false, pending: 0 })
                : undefined;
            if (stream) {
              stream.pending += 1;
              tab.screencasts.set(owner, stream);
              if (owner !== undefined) streamingOwners.add(owner);
              syncPainting(tab);
            } else if (sessionId === undefined && method === "Page.stopScreencast") {
              tab.screencasts.delete(owner);
              syncPainting(tab);
              if (tab.screencasts.size > 0) return Promise.resolve({});
            }
            // A person's input through a viewer, or Playwright's own housekeeping, is not the agent's.
            if (AGENT_INPUT_METHOD.test(method)) {
              if (fromAgent(owner)) {
                tab.agentUsed = true;
                tab.agentLedAt = performance.now();
              } else if (method.startsWith("Input.") && !POINTER_TRAVEL.has(params["type"])) {
                tab.agentLedAt = Number.NEGATIVE_INFINITY;
                tab.agentOwnsPage = false;
              }
            }
            // Waits for focus emulation; insertText and other non-CDP input would not queue behind it.
            const forward = async (current?: () => boolean) => {
              const change = tab.focusChange;
              const run = () => {
                signal?.throwIfAborted();
                return tab.relay !== relay || (current !== undefined && !current())
                  ? Promise.reject(new Error("The page this screenshot was for has moved on."))
                  : send(method, params, sessionId, received, owner);
              };
              const ready = () => Promise.all([tab.lifecycle, change]).then(run);
              return current === undefined ? ready() : paintUntilAnswered(tab, ready);
            };
            return method === "Page.captureScreenshot"
              ? takeScreenshot(
                  tab,
                  relay,
                  () => owner === undefined || !detachedOwners.has(owner),
                  (current, held) =>
                    held
                      ? holdFocus(tab, owner, sessionId, () => forward(current))
                      : forward(current),
                  signal,
                ).then((result) => flattenScreenshot(result, params))
              : method === "Page.startScreencast"
                ? holdFocus(tab, owner, sessionId, forward).then(
                    (result) => {
                      if (stream) {
                        stream.pending -= 1;
                        stream.started = true;
                        // A detach's stop can overtake a start still waiting on focus; nobody owns it now.
                        if (tab.screencasts.get(owner) !== stream && tab.screencasts.size === 0) {
                          void debuggee.sendCommand("Page.stopScreencast").catch(() => {});
                        }
                      }
                      return result;
                    },
                    (cause: unknown) => {
                      if (stream) stream.pending -= 1;
                      // A viewer can outlive a refused start; its running or pending stream still holds it.
                      if (
                        stream &&
                        !stream.started &&
                        stream.pending === 0 &&
                        tab.relay === relay &&
                        tab.screencasts.get(owner) === stream
                      ) {
                        leaveScreencast(tab, owner);
                      }
                      releaseFocusWhenIdle(tab);
                      syncPainting(tab);
                      throw cause;
                    },
                  )
                : mayWaitOnFrame(tab.frameSessions, method, sessionId)
                  ? holdFocus(tab, owner, sessionId, forward)
                  : forward();
          });
        },
        sessionDetached: (owner) => {
          detachedOwners.add(owner);
          dropSessionHolds(tab, owner);
        },
        receivesScreencast: (owner) => tab.screencasts.has(owner),
        ackScreencastFrame: (frameId) =>
          void debuggee
            .sendCommand("Page.screencastFrameAck", { sessionId: frameId })
            .catch(() => {}),
        targetId: () =>
          debuggee
            .sendCommand("Target.getTargetInfo")
            .then((result: { targetInfo: { targetId: string } }) => result.targetInfo.targetId),
        url: () => webContents.getURL(),
        title: () => webContents.getTitle(),
        userAgent: () => webContents.getUserAgent(),
        setDownloadDirectory: async (directory) => {
          if (directory !== null && tab.key.desktopHostId && tab.key.desktopHostId !== "local") {
            tab.remoteDownloadDirectory ??= NodeFSP.mkdtemp(
              NodePath.join(NodeOS.tmpdir(), "t3-browser-download-"),
            );
            directory = await tab.remoteDownloadDirectory;
          }
          tab.downloadDirectory = directory;
        },
      },
      (message) => {
        if (tab.relay === relay && tabs.get(keyOf(tab.key)) === tab) {
          emit(
            { type: "cdp", threadId: tab.key.threadId, tabId: tab.key.tabId, message },
            tab.key.desktopHostId,
          );
        }
      },
      // Announcing the tab again would reconnect Playwright, and the page could
      // replay the same oversized event, so the tab stays detached.
      () => {
        if (tab.relay !== relay || tabs.get(keyOf(tab.key)) !== tab) return;
        // Disabling auto-attach detaches child sessions and releases their debugger pauses.
        void debuggee
          .sendCommand("Target.setAutoAttach", {
            autoAttach: false,
            waitForDebuggerOnStart: false,
            flatten: true,
          })
          .catch(() => {});
        if (tab.screencasts.size > 0) {
          void debuggee.sendCommand("Page.stopScreencast").catch(() => {});
        }
        setFocusEmulation(tab, false);
        detach(tab.key);
      },
    );
    tab.relay = relay;
    return relay;
  };

  // CDP supplies the path before this runs; otherwise Electron opens a Save dialog.
  const placeDownload = (
    source: Electron.WebContents,
    item: Electron.DownloadItem,
    copy?: DownloadCopy,
  ) => {
    const tab = [...tabs.values()].find(
      (candidate) => candidate.debuggee.webContents === source && candidate.downloadDirectory,
    );
    const guid = tab?.pendingDownloadGuid;
    if (!tab?.downloadDirectory || !guid) return false;
    item.setSavePath(NodePath.join(tab.downloadDirectory, guid));
    tab.pendingDownloadGuid = null;
    if (copy) {
      tab.downloadCompletions.set(guid, null);
      const release = () => {
        const forward = tab.downloadCompletions.get(guid);
        tab.downloadCompletions.delete(guid);
        forward?.();
      };
      item.once("done", (_event, state) => {
        if (state !== "completed") return release();
        runFork(
          Effect.gen(function* () {
            const copying = yield* Effect.forkDetach(copy(item.getSavePath(), item.getFilename()));
            const copied = yield* Effect.timeoutOption(Fiber.await(copying), DOWNLOAD_COPY_TIMEOUT);
            if (Option.isNone(copied)) {
              yield* Effect.logWarning("preview download copy still pending after 30 seconds");
            }
          }).pipe(Effect.ensuring(Effect.sync(release))),
        );
      });
    }
    return true;
  };

  const transferDownload = Effect.fn("DesktopBrowserHost.transferDownload")(function* (
    tab: AttachedTab,
    guid: unknown,
    relay: CdpRelayConnection | null,
  ) {
    const directory = tab.downloadDirectory;
    if (!directory || typeof guid !== "string" || !/^[a-zA-Z0-9-]{1,128}$/.test(guid)) {
      return yield* new DesktopBrowserTransportError({ reason: "download-transfer-failed" });
    }
    const path = NodePath.join(directory, guid);
    const file = yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: () => NodeFSP.open(path, "r"),
        catch: () => new DesktopBrowserTransportError({ reason: "download-transfer-failed" }),
      }),
      (file) => Effect.promise(() => file.close().catch(() => undefined)),
    );
    const stat = yield* Effect.tryPromise({
      try: () => file.stat(),
      catch: () => new DesktopBrowserTransportError({ reason: "download-transfer-failed" }),
    });
    if (stat.size > DESKTOP_BROWSER_DOWNLOAD_MAX_BYTES)
      return yield* new DesktopBrowserTransportError({ reason: "download-transfer-failed" });
    const buffer = Buffer.alloc(DESKTOP_BROWSER_DOWNLOAD_CHUNK_BYTES);
    let offset = 0;
    do {
      const { bytesRead } = yield* Effect.tryPromise({
        try: () => file.read(buffer, 0, buffer.length, offset),
        catch: () => new DesktopBrowserTransportError({ reason: "download-transfer-failed" }),
      });
      if (
        offset + bytesRead > DESKTOP_BROWSER_DOWNLOAD_MAX_BYTES ||
        tabs.get(keyOf(tab.key)) !== tab ||
        tab.relay !== relay ||
        (bytesRead === 0 && offset < stat.size)
      ) {
        return yield* new DesktopBrowserTransportError({ reason: "download-transfer-failed" });
      }
      yield* PubSub.publish(outbox, {
        desktopHostId: tab.key.desktopHostId!,
        event: {
          type: "download",
          threadId: tab.key.threadId,
          tabId: tab.key.tabId,
          guid,
          offset,
          data: buffer.subarray(0, bytesRead).toString("base64"),
          done: offset + bytesRead >= stat.size,
        },
      });
      offset += bytesRead;
      if (bytesRead === 0) break;
    } while (offset < stat.size);
    yield* Effect.tryPromise({
      try: () => NodeFSP.rm(path, { force: true }),
      catch: () => new DesktopBrowserTransportError({ reason: "download-transfer-failed" }),
    });
  }, Effect.scoped);

  const detach = (key: DesktopBrowserTabKey) => {
    const id = keyOf(key);
    const tab = tabs.get(id);
    if (!tab) return;
    tab.cancelThreadLink();
    tabs.delete(id);
    const announced = tab.stopWaiting === null;
    tab.stopWaiting?.();
    tab.relay = null;
    tab.downloadCompletions.clear();
    clearSurfaceLeases(tab);
    scheduleNativeLifetime();
    if (tab.remoteDownloadDirectory) {
      void tab.remoteDownloadDirectory
        .then((directory) => NodeFSP.rm(directory, { recursive: true, force: true }))
        .catch(() => undefined);
    }
    tab.debuggee.debugger.off("message", tab.onMessage);
    tab.debuggee.webContents.off("before-mouse-event", tab.onLocalInput);
    tab.debuggee.webContents.off("before-input-event", tab.onLocalInput);
    tab.debuggee.webContents.off("input-event", tab.onLocalInput);
    tab.debuggee.webContents.off("did-navigate", tab.onNewDocument);
    tab.debuggee.webContents.off("will-prevent-unload", tab.onPreventUnload);
    tab.debuggee.webContents.off("did-start-navigation", tab.onNavigationStarted);
    // Input routed to a frame would wait for a detach event the tab no longer hears.
    const listeners = [...tab.frameDetachListeners.values()].flatMap((set) => [...set]);
    tab.frameDetachListeners.clear();
    // A route resolved after this would find no session and go to the page.
    tab.frameSessions.clear();
    for (const listener of listeners) listener();
    syncPainting(tab);
    setViewerSize(tab, null);
    if (announced) emit({ type: "detached", ...browserTabEventKey(key) }, key.desktopHostId);
  };

  const attach = (
    key: DesktopBrowserTabKey,
    debuggee: DesktopBrowserTabDebugger,
    runtimeTabId: string,
    popup?: NativePopup,
  ) => {
    const id = keyOf(key);
    const existing = tabs.get(id);
    if (existing?.debuggee.webContents === debuggee.webContents) return;
    if (existing?.popup?.kind === "root" && existing.popup !== popup) return;
    detach(key);
    const resumeDeclined = (href: string, kind: "navigation" | "window") => {
      if (
        tabs.get(id) === tab &&
        tab.relay === null &&
        kind === "navigation" &&
        href.startsWith("https:")
      )
        void debuggee.webContents.loadURL(href).catch(() => undefined);
    };
    const navigation = createNativeThreadLinkNavigation(
      (href, kind, click) => {
        if (tabs.get(id) !== tab || tab.relay !== null) return;
        if (!sendThreadLink(key, href, click && { ...click, state: "pending" })) {
          resumeDeclined(href, kind);
          return;
        }
        if (kind === "window") tab.threadLinkWindow = href;
        if (click) {
          return () => {
            if (tabs.get(id) === tab) sendThreadLink(key, href, { ...click, state: "cancelled" });
          };
        }
      },
      resumeDeclined,
      () => tabs.get(id) === tab && tab.relay === null,
    );
    const tab: AttachedTab = {
      key,
      debuggee,
      runtimeTabId,
      popup,
      surfaceLeases: new Map(),
      renderingLeases: new Map(),
      relay: null,
      navigation: 0,
      screenshotTurn: null,
      waitingScreenshots: [],
      presented: popup
        ? windowVisible(popup.window)
        : nativePresented(runtimeTabId, liveHostWebContents(debuggee.webContents)?.id),
      rendering: false,
      lifecycle: popup?.lifecycle ?? Promise.resolve(),
      frozen: popup?.frozen,
      downloadDirectory: null,
      pendingDownloadGuid: null,
      downloadCompletions: new Map(),
      agentInputAt: Number.NEGATIVE_INFINITY,
      agentLedAt: Number.NEGATIVE_INFINITY,
      agentOwnsPage: false,
      relayedPresses: 0,
      onLocalInput: (_event, input) => {
        if (LOCAL_PRESS.has(input.type) && tab.relayedPresses === 0) tab.agentOwnsPage = false;
      },
      focusEmulated: false,
      focusChange: null,
      viewerSize: null,
      focusUses: 0,
      focusPending: new Map(),
      capturing: new Set(),
      frameWaits: new Set(),
      frameSessions: new Map(),
      frameDetachListeners: new Map(),
      nudging: null,
      frameStalled: false,
      painting: false,
      agentUsed: false,
      focusReleasing: false,
      screencasts: new Map(),
      remoteDownloadDirectory: null,
      threadLinkWindow: undefined,
      cancelThreadLink: navigation.cancelPending,
      restoreThreadLinks: () =>
        navigation.install((method, params, sessionId) =>
          debuggee.debugger.sendCommand(method, params, sessionId),
        ),
      onMessage: (_event, method, params, sessionId) => {
        if (!sessionId && method === "Page.windowOpen") tab.threadLinkWindow = undefined;
        navigation.receive(method, params, sessionId);
        if (method === "Page.downloadWillBegin") {
          const guid = (params as { guid?: unknown } | undefined)?.guid;
          tab.pendingDownloadGuid = typeof guid === "string" ? guid : null;
        }
        if (method === "Page.javascriptDialogOpening") {
          // Any other dialog replaces the guard's at the server.
          if ((params as { type?: unknown } | undefined)?.type !== "beforeunload") tab.leave = null;
          else if (tab.leave?.state === "approved") return;
        }
        if (method === "Page.javascriptDialogClosed") {
          if (tab.leave?.state === "blocked") return;
          if (tab.leave?.state === "approved") {
            tab.leave = null;
            return;
          }
        }
        const attachedFrameSession = trackFrameSession(tab, method, params);
        if (attachedFrameSession !== undefined && tab.focusEmulated) {
          emulateFrameFocus(tab, attachedFrameSession, true);
        }
        if (method === "Target.detachedFromTarget") {
          const detached = (params as { readonly sessionId?: unknown } | undefined)?.sessionId;
          if (typeof detached === "string") dropTargetHolds(tab, detached);
        }
        const relay = tab.relay;
        const progress = params as { guid?: unknown; state?: unknown } | undefined;
        if (
          relay &&
          (method === "Page.downloadProgress" || method === "Browser.downloadProgress") &&
          progress?.state === "completed"
        ) {
          const { guid } = progress;
          const forward = () => {
            if (!tab.key.desktopHostId || tab.key.desktopHostId === "local") {
              relay.event(method, params, sessionId);
              return;
            }
            runFork(
              transferDownload(tab, guid, relay).pipe(
                Effect.match({
                  onFailure: () => {
                    if (tab.relay === relay)
                      relay.event(method, { ...(params as object), state: "canceled" }, sessionId);
                  },
                  onSuccess: () => {
                    if (tab.relay === relay) relay.event(method, params, sessionId);
                  },
                }),
              ),
            );
          };
          // Playwright can delete the shared file on completion. Remote transfer removes its staging copy.
          if (typeof guid === "string" && tab.downloadCompletions.has(guid)) {
            tab.downloadCompletions.set(guid, forward);
          } else {
            forward();
          }
          return;
        }
        relay?.event(method, params, sessionId);
      },
      leave: null,
      onPreventUnload: (event) => {
        if (tab.leave?.state === "approved") event.preventDefault();
        // A choice made at this window may already have let the page go.
        else if (tab.leave?.state === "sent" && !event.defaultPrevented)
          tab.leave.state = "blocked";
      },
      onNavigationStarted: (event) => {
        if (!event.isMainFrame) return;
        if (!event.isSameDocument) tab.navigation++;
        if (tab.leave === null) return;
        if (tab.leave.state === "blocked") {
          if (event.isSameDocument) return;
          tab.relay?.event("Page.javascriptDialogClosed", { result: true, userInput: "" }, "");
        }
        tab.leave = null;
      },
      // A screenshot pending when the page loads a new document, a reload included, can
      // stay unanswered. A crashed page lands here once it reloads, well after its renderer died.
      onNewDocument: () => {
        // Before the next screenshot starts, so its own holds survive.
        tab.capturing.clear();
        dropFocusHolds(tab);
        // A press taken after the navigation started still aimed at the document it replaced.
        tab.navigation++;
        if (tab.screenshotTurn !== null) nextScreenshot(tab);
      },
      stopWaiting: null,
    };
    tab.rendering = rendererRenderingActive(tab);
    tabs.set(id, tab);
    for (const [slot, pending] of pendingSlots)
      if (keyOf(pending) === id) pendingSlots.delete(slot);
    syncNativeLifetime();
    scheduleNativeLifetime();
    debuggee.debugger.on("message", tab.onMessage);
    debuggee.webContents.on("before-mouse-event", tab.onLocalInput);
    debuggee.webContents.on("before-input-event", tab.onLocalInput);
    // The two above miss touch, and this one misses cross-site frames.
    debuggee.webContents.on("input-event", tab.onLocalInput);
    void tab.restoreThreadLinks().catch(() => undefined);
    debuggee.webContents.on("did-navigate", tab.onNewDocument);
    debuggee.webContents.on("will-prevent-unload", tab.onPreventUnload);
    debuggee.webContents.on("did-start-navigation", tab.onNavigationStarted);
    const announce = () => {
      for (const event of announcement(tab)) emit(event, key.desktopHostId);
    };
    if (!debuggee.webContents.isLoadingMainFrame()) {
      announce();
      return;
    }
    // Electron does not pause a guest for the debugger, so Playwright connecting during its first
    // commit builds its utility world in the discarded document and every wait on it hangs.
    const { webContents } = debuggee;
    // ERR_ABORTED is a newer navigation replacing this one, whose commit is still to come.
    const onFailLoad = (
      _event: Electron.Event,
      code: number,
      _description: string,
      _url: string,
      isMainFrame: boolean,
    ) => {
      if (isMainFrame && code !== ERR_ABORTED) ready();
    };
    const ready = () => {
      if (tab.stopWaiting === null) return;
      // The manager's cleanup for a destroyed guest can still be queued behind another tab's attach.
      if (webContents.isDestroyed()) return detach(key);
      tab.stopWaiting();
      announce();
    };
    const timeout = runFork(
      Effect.sleep(FIRST_PAGE_TIMEOUT).pipe(Effect.andThen(Effect.sync(ready))),
    );
    tab.stopWaiting = () => {
      tab.stopWaiting = null;
      webContents.off("dom-ready", ready);
      webContents.off("did-stop-loading", ready);
      webContents.off("did-fail-load", onFailLoad);
      runFork(Fiber.interrupt(timeout));
    };
    webContents.on("dom-ready", ready);
    webContents.on("did-stop-loading", ready);
    webContents.on("did-fail-load", onFailLoad);
  };

  const setShown = (key: DesktopBrowserTabKey, shown: boolean | undefined) => {
    const id = keyOf(key);
    if (shown === undefined) {
      shownTabs.delete(id);
      return;
    }
    if (shownTabs.get(id) === shown) return;
    shownTabs.set(id, shown);
    if (tabs.get(id)?.stopWaiting === null)
      emit({ type: "shown", ...browserTabEventKey(key), shown }, key.desktopHostId);
  };

  const setRecording = (key: DesktopBrowserTabKey, recording: boolean) => {
    const id = keyOf(key);
    if (recordingTabs.has(id) === recording) return;
    if (recording) recordingTabs.add(id);
    else recordingTabs.delete(id);
    if (tabs.get(id)?.stopWaiting === null)
      emit(
        { type: "recording", threadId: key.threadId, tabId: key.tabId, recording },
        key.desktopHostId,
      );
  };

  const setCaptureDrawn = (key: DesktopBrowserTabKey, drawn: boolean | undefined) => {
    const id = keyOf(key);
    if (!drawn) {
      drawnTabs.delete(id);
      return;
    }
    drawnTabs.add(id);
    for (const done of drawWaiters.get(id) ?? []) done();
    drawWaiters.delete(id);
  };

  const loadFailed: DesktopBrowserHost["Service"]["loadFailed"] = (key, failure) => {
    if (tabs.has(keyOf(key)))
      emit(
        { type: "loadFailed", threadId: key.threadId, tabId: key.tabId, ...failure },
        key.desktopHostId,
      );
  };

  const registerNativePage = (
    source: DesktopBrowserTabKey,
    window: Electron.BrowserWindow,
    creation?: NonNullable<NativePopup["creation"]>,
    requestedUrl?: string,
  ) => {
    if ((!creation && !tabs.has(keyOf(source))) || window.isDestroyed()) return;
    const contents = window.webContents;
    if (contents.isDestroyed()) return;
    const opener = tabs.get(keyOf(source));
    if (
      !creation &&
      matchesThreadLinkPopup(opener?.threadLinkWindow, requestedUrl ?? contents.getURL())
    ) {
      if (opener) opener.threadLinkWindow = undefined;
      window.destroy();
      return;
    }
    if ([...popups.values()].some((popup) => popup.contents === contents)) return;
    const debuggee = contents.debugger;
    // Do not take over a debugger owned by DevTools or another controller.
    if (debuggee.isAttached()) return;
    try {
      debuggee.attach("1.3");
    } catch {
      return;
    }
    const id = NodeCrypto.randomUUID();
    if (!creation && !reserveTab(`popup:${id}`, { ...source, tabId: `popup:${id}` })) {
      debuggee.detach();
      if (!window.isDestroyed()) window.destroy();
      return;
    }
    const cleanup = () => {
      if (popups.get(id) !== popup) return;
      const deliberate =
        popup.closing || (popup.closeRequest !== undefined && !popup.closeRequest.canceled);
      const retain =
        !deliberate && (popup.kind === "popup" || popup.creation?.stage === "published");
      popups.delete(id);
      if (popup.kind === "root") {
        if (popup.boundKey) detach(popup.boundKey);
        popup.release();
        // A debugger detach can precede BrowserWindow's closed event. This hidden
        // window belongs to automation, so confirm its destruction before acknowledging close.
        if (!window.isDestroyed()) window.destroy();
      }
      emit(
        retain
          ? {
              type: "dormant",
              threadId: source.threadId,
              tabId: source.tabId,
              ...(popup.kind === "root" ? { rootId: id } : { popupId: id }),
            }
          : popup.kind === "root"
            ? { type: "rootClosed", threadId: source.threadId, tabId: source.tabId, rootId: id }
            : { type: "popupClosed", threadId: source.threadId, tabId: source.tabId, popupId: id },
        source.desktopHostId,
      );
      if (popup.kind === "popup") {
        if (popup.boundKey) detach(popup.boundKey);
        popup.release();
      }
    };
    const changed = () => {
      const tab = popup.boundKey ? tabs.get(keyOf(popup.boundKey)) : undefined;
      if (tab) updatePresentation(tab);
      else syncNativeLifetime();
    };
    const canceled = (requestId: string | undefined) => {
      const request = popup.closeRequest;
      if (
        !request ||
        request.requestId !== requestId ||
        request.canceled ||
        popups.get(id) !== popup
      )
        return;
      request.canceled = true;
      popup.closing = false;
      emit(
        popup.kind === "root"
          ? {
              type: "rootCloseCanceled",
              threadId: source.threadId,
              tabId: source.tabId,
              rootId: id,
              requestId: request.requestId,
            }
          : {
              type: "popupCloseCanceled",
              threadId: source.threadId,
              tabId: source.tabId,
              popupId: id,
              requestId: request.requestId,
            },
        source.desktopHostId,
      );
    };
    const windowClosing = (event: Electron.Event) => {
      popup.closing = true;
      const requestId = popup.closeRequest?.requestId;
      queueMicrotask(() => {
        if (event.defaultPrevented) {
          popup.closing = false;
          canceled(requestId);
        }
      });
    };
    const unloadPrevented = (event: Electron.Event) => {
      const requestId = popup.closeRequest?.requestId;
      queueMicrotask(() => {
        // Electron reverses preventDefault here: it permits the unload.
        if (!event.defaultPrevented) {
          popup.closing = false;
          canceled(requestId);
        }
      });
    };
    const stopObserving = observeWindow(window, changed);
    const popup: NativePopup = {
      kind: creation ? "root" : "popup",
      creation,
      id,
      source: { ...source },
      window,
      contents,
      boundKey: creation ? source : undefined,
      closeRequest: undefined,
      closing: false,
      lifecycle: Promise.resolve(),
      frozen: undefined,
      release: () => {
        releaseReservation(`popup:${id}`);
        stopObserving();
        window.off("closed", cleanup);
        window.off("close", windowClosing);
        contents.off("destroyed", cleanup);
        contents.off("will-prevent-unload", unloadPrevented);
        debuggee.off("detach", cleanup);
        if (!contents.isDestroyed() && debuggee.isAttached()) debuggee.detach();
      },
    };
    popups.set(id, popup);
    if (!creation) unboundPopups.set(`popup:${id}`, popup);
    scheduleNativeLifetime();
    window.on("closed", cleanup);
    window.on("close", windowClosing);
    contents.on("destroyed", cleanup);
    contents.on("will-prevent-unload", unloadPrevented);
    debuggee.on("detach", cleanup);
    if (!creation)
      emit(
        {
          type: "popupCreated",
          threadId: source.threadId,
          tabId: source.tabId,
          popupId: id,
          url: contents.getURL(),
        },
        source.desktopHostId,
      );
    return popup;
  };
  const registerPopup = (
    source: DesktopBrowserTabKey,
    window: Electron.BrowserWindow,
    url?: string,
  ) => {
    registerNativePage(source, window, undefined, url);
  };
  const discardNativePage = (page: NativePopup) => {
    page.closing = true;
    if (!page.window.isDestroyed()) page.window.destroy();
  };

  const configureAutomationPage = (
    page: NativePopup,
    lifetime: ReturnType<typeof makeAutomationLifetime>,
  ) => {
    page.contents.on("will-frame-navigate", (event) => {
      if (event.isMainFrame && parseThreadLinkHref(event.url)) event.preventDefault();
    });
    page.contents.setWindowOpenHandler((details) => {
      const threadLink = parseThreadLinkHref(details.url);
      if (threadLink && !details.url.startsWith("https:")) return { action: "deny" };
      // Auth callers may obtain their URL after creating a blank child with an opener.
      try {
        if (
          details.url === "" ||
          details.url === "about:blank" ||
          threadLink ||
          (["new-window", "foreground-tab", "background-tab"].includes(details.disposition) &&
            ["https:", "http:"].includes(new URL(details.url).protocol))
        )
          return {
            action: "allow",
            overrideBrowserWindowOptions: {
              show: false,
              focusable: false,
              skipTaskbar: true,
              webPreferences: {
                contextIsolation: true,
                nodeIntegration: false,
                sandbox: true,
              },
            },
          };
      } catch {
        /* Invalid native navigation is rejected below. */
      }
      void page.contents.loadURL(details.url).catch(() => undefined);
      return { action: "deny" };
    });
    page.contents.on("did-create-window", (child, details) => {
      if (!ownAutomationWindow(lifetime, child)) return;
      child.webContents.setIgnoreMenuShortcuts(true);
      const registered = registerNativePage(
        page.boundKey ?? page.source,
        child,
        undefined,
        details.url,
      );
      if (registered) configureAutomationPage(registered, lifetime);
      else if (!child.isDestroyed()) child.destroy();
    });
  };

  const createRoot = (
    command: Extract<DesktopBrowserCommand, { type: "createRoot" }>,
    desktopHostId: string,
  ) =>
    Effect.suspend(() => {
      // Capture the owner before waiting on profile resolution or window creation.
      // A replacement main window must not adopt an old owner's late result.
      const lifetime = automationLifetime;
      const key = { threadId: command.threadId, tabId: command.tabId, desktopHostId };
      const attempt = creationKey(key, command.requestId, command.profileId);
      pendingRootCreations.set(attempt, {
        ...key,
        serverEpoch: command.serverEpoch,
        requestId: command.requestId,
      });
      return rootCreationLock
        .withPermits(1)(
          Effect.gen(function* () {
            const binding = environmentBindings.get(desktopHostId);
            const respond = (
              rootId: string | null,
              reason?: "guest-unavailable" | "profile-unavailable",
            ) =>
              emit(
                {
                  type: "rootCreated",
                  ...key,
                  requestId: command.requestId,
                  profileId: command.profileId,
                  rootId,
                  ...(reason ? { reason } : {}),
                },
                desktopHostId,
              );
            if (canceledCreations.has(attempt)) return;
            if (lifetime.closed || !binding || !createRootWindow) {
              respond(null, "guest-unavailable");
              return;
            }
            const { environmentId, resolveProfile } = binding;
            const existing = tabs.get(keyOf(key));
            if (existing) {
              const root = existing.popup;
              const matches =
                root?.kind === "root" &&
                root.creation?.environmentId === environmentId &&
                root.creation.profileId === command.profileId &&
                root.creation.serverEpoch === command.serverEpoch &&
                root.creation.url === command.url &&
                root.creation.requestId === command.requestId;
              respond(matches ? root.id : null, matches ? undefined : "guest-unavailable");
              return;
            }
            const settings = yield* clientSettings.get.pipe(Effect.option);
            if (Option.isNone(settings)) {
              respond(null, "profile-unavailable");
              return;
            }
            const profiles = resolveBrowserProfiles(
              Option.getOrUndefined(settings.value)?.browserProfiles ?? [],
            );
            if (!profiles.some((profile) => profile.id === command.profileId)) {
              respond(null, "profile-unavailable");
              return;
            }
            const partition = yield* resolveProfile(command.profileId).pipe(Effect.option);
            if (Option.isNone(partition)) {
              respond(null, "profile-unavailable");
              return;
            }
            if (lifetime.closed) {
              respond(null, "guest-unavailable");
              return;
            }
            if (!reserveTab(`root-reservation:${attempt}`, key)) {
              respond(null, "guest-unavailable");
              return;
            }
            let window: Electron.BrowserWindow | undefined;
            const created = yield* createRootWindow({
              environmentId,
              profileId: command.profileId,
              partition: partition.value,
              ...(command.viewport ? { viewport: command.viewport } : {}),
            }).pipe(
              Effect.flatMap((value) => {
                window = value;
                if (!ownAutomationWindow(lifetime, value))
                  return Effect.fail(
                    new DesktopBrowserTransportError({ reason: "host-unavailable" }),
                  );
                return Effect.tryPromise({
                  try: () => value.loadURL("about:blank"),
                  catch: () => new DesktopBrowserTransportError({ reason: "guest-unavailable" }),
                });
              }),
              Effect.option,
            );
            if (Option.isNone(created) || canceledCreations.has(attempt) || lifetime.closed) {
              if (window && !window.isDestroyed()) window.destroy();
              if (!canceledCreations.has(attempt)) respond(null, "guest-unavailable");
              return;
            }
            if (
              !window ||
              window.isDestroyed() ||
              window.isVisible() ||
              window.isFocused() ||
              window.isFocusable()
            ) {
              if (window && !window.isDestroyed()) window.destroy();
              respond(null, "guest-unavailable");
              return;
            }
            const root = registerNativePage(key, window, {
              environmentId,
              serverEpoch: command.serverEpoch,
              profileId: command.profileId,
              url: command.url,
              requestId: command.requestId,
              stage: "created",
            });
            if (!root) {
              window.destroy();
              respond(null, "guest-unavailable");
              return;
            }
            attach(
              key,
              { webContents: root.contents, debugger: root.contents.debugger },
              `root:${root.id}`,
              root,
            );
            configureAutomationPage(root, lifetime);
            respond(root.id);
          }),
        )
        .pipe(
          Effect.ensuring(
            Effect.sync(() => {
              pendingRootCreations.delete(attempt);
              releaseReservation(`root-reservation:${attempt}`);
              canceledCreations.delete(attempt);
            }),
          ),
        );
    });

  const handleCommand = (command: DesktopBrowserCommand, desktopHostId = "local") =>
    Effect.suspend(() => {
      if (command.type === "turn") {
        if (command.active) {
          const turns = agentTurns.get(desktopHostId) ?? new Set<string>();
          turns.add(command.threadId);
          agentTurns.set(desktopHostId, turns);
        } else endAgentTurn(command.threadId, desktopHostId);
        return Effect.void;
      }
      if (command.type === "wake") {
        sendRendererRequest({ ...command, desktopHostId }, "wake");
        return Effect.void;
      }
      if (command.type === "resolveUrl") return Effect.void;
      if (command.type === "createRoot") {
        // Register the attempt before the next serial command can cancel it.
        // Completion is acknowledged by rootCreated, not by command dispatch.
        runFork(createRoot(command, desktopHostId));
        return Effect.void;
      }
      if (command.type === "acceptRoot" || command.type === "publishRoot") {
        const key = { threadId: command.threadId, tabId: command.tabId, desktopHostId };
        const root = tabs.get(keyOf(key))?.popup;
        const matches =
          root?.kind === "root" &&
          root.id === command.rootId &&
          root.creation?.requestId === command.requestId &&
          root.creation.profileId === command.profileId &&
          !canceledCreations.has(creationKey(key, command.requestId, command.profileId)) &&
          !root.window.isDestroyed();
        if (matches && root.creation) {
          if (command.type === "acceptRoot" && root.creation.stage === "created")
            root.creation.stage = "accepted";
          if (command.type === "publishRoot" && root.creation.stage === "accepted")
            root.creation.stage = "published";
          scheduleNativeLifetime();
        }
        if (command.type === "acceptRoot")
          emit(
            {
              type: "rootAccepted",
              ...key,
              rootId: command.rootId,
              requestId: command.requestId,
              profileId: command.profileId,
              accepted: matches,
            },
            desktopHostId,
          );
        return Effect.void;
      }
      if (command.type === "cancelRootCreation") {
        const key = { threadId: command.threadId, tabId: command.tabId, desktopHostId };
        const root = tabs.get(keyOf(key))?.popup;
        if (
          root?.kind === "root" &&
          root.creation?.requestId === command.requestId &&
          root.creation.profileId === command.profileId &&
          root.creation.stage === "published"
        )
          return Effect.void;
        const attempt = creationKey(key, command.requestId, command.profileId);
        // Only an in-flight creation can still return a window after this acknowledgment.
        if (pendingRootCreations.has(attempt)) canceledCreations.add(attempt);
        if (
          root?.kind === "root" &&
          root.creation?.requestId === command.requestId &&
          root.creation.profileId === command.profileId &&
          root.creation.stage !== "published" &&
          !root.window.isDestroyed()
        )
          discardNativePage(root);
        emit(
          {
            type: "rootCreated",
            ...key,
            requestId: command.requestId,
            profileId: command.profileId,
            rootId: null,
            reason: "guest-unavailable",
          },
          desktopHostId,
        );
        return Effect.void;
      }
      if (command.type === "discardRoot") {
        const key = { threadId: command.threadId, tabId: command.tabId, desktopHostId };
        const root = popups.get(command.rootId);
        if (
          root?.kind === "root" &&
          keyOf(root.source) === keyOf(key) &&
          !root.window.isDestroyed()
        )
          discardNativePage(root);
        else emit({ type: "rootClosed", ...key, rootId: command.rootId }, desktopHostId);
        return Effect.void;
      }
      if (command.type === "reconcileRoots") {
        const retained = new Set(command.retainedRootRequestIds);
        for (const [attempt, key] of pendingRootCreations)
          if (
            (key.desktopHostId ?? "local") === desktopHostId &&
            (key.serverEpoch !== command.serverEpoch || !retained.has(key.requestId))
          )
            canceledCreations.add(attempt);
        for (const root of popups.values())
          if (
            root.kind === "root" &&
            (root.source.desktopHostId ?? "local") === desktopHostId &&
            (root.creation === undefined ||
              root.creation.serverEpoch !== command.serverEpoch ||
              !retained.has(root.creation.requestId)) &&
            !root.window.isDestroyed()
          )
            discardNativePage(root);
        return Effect.void;
      }
      if (command.type === "announce") return announceAll(desktopHostId);
      if (command.type === "disconnect") {
        agentTurns.delete(desktopHostId);
        for (const [attempt, key] of pendingRootCreations)
          if ((key.desktopHostId ?? "local") === desktopHostId) canceledCreations.add(attempt);
        for (const root of popups.values())
          if (
            root.kind === "root" &&
            (root.source.desktopHostId ?? "local") === desktopHostId &&
            root.creation?.stage === "created" &&
            !root.window.isDestroyed()
          ) {
            discardNativePage(root);
          }
        for (const tab of tabs.values()) {
          if ((tab.key.desktopHostId ?? "local") !== desktopHostId) continue;
          clearSurfaceLeases(tab);
          dropRelay(tab);
          tab.downloadDirectory = null;
          tab.pendingDownloadGuid = null;
          const directory = tab.remoteDownloadDirectory;
          tab.remoteDownloadDirectory = null;
          if (directory)
            void directory
              .then((path) => NodeFSP.rm(path, { recursive: true, force: true }))
              .catch(() => undefined);
        }
        return Effect.void;
      }
      if (command.type === "threadLink" || command.type === "threadLinkIntent") {
        if (parseThreadLinkHref(command.href))
          sendThreadLink(
            { ...command, desktopHostId },
            command.href,
            command.type === "threadLinkIntent" ? command.intent : undefined,
          );
        return Effect.void;
      }
      if (command.type === "profiles") {
        const requestId = command.requestId;
        return clientSettings.get.pipe(
          Effect.map((settings) => {
            const value = Option.getOrUndefined(settings);
            const profiles = resolveBrowserProfiles(value?.browserProfiles ?? []);
            const defaultProfileId =
              profiles.find(
                (profile) =>
                  profile.id === value?.browserDefaultProfileId && profile.kind !== "incognito",
              )?.id ?? DEFAULT_BROWSER_PROFILE_ID;
            return { profiles, defaultProfileId };
          }),
          Effect.orElseSucceed(() => null),
          // Read warnings may contain profile data. The marker executes after
          // the read, outside its logging scope, and records availability only.
          Effect.tap((profiles) =>
            Effect.void.pipe(
              Effect.withSpan("desktop.browser.readProfileSettings", {
                attributes: { requestId, desktopHostId, available: profiles !== null },
              }),
            ),
          ),
          Effect.flatMap((profiles) =>
            PubSub.publish(outbox, {
              desktopHostId,
              event: { type: "profiles", requestId, profiles, supportsNativeRoots: true },
            }).pipe(
              Effect.withSpan("desktop.browser.publishProfiles", {
                attributes: { requestId, desktopHostId, available: profiles !== null },
              }),
            ),
          ),
          Effect.asVoid,
        );
      }
      if (command.type === "probeRoot") {
        const root = popups.get(command.rootId);
        const source = { threadId: command.threadId, tabId: command.tabId, desktopHostId };
        if (root && (root.kind !== "root" || keyOf(root.source) !== keyOf(source)))
          return Effect.void;
        emit(
          {
            type: "rootPresence",
            threadId: command.threadId,
            tabId: command.tabId,
            rootId: command.rootId,
            requestId: command.requestId,
            present:
              root !== undefined && !root.window.isDestroyed() && !root.contents.isDestroyed(),
          },
          desktopHostId,
        );
        return Effect.void;
      }
      if (command.type === "probePopup") {
        const popup = popups.get(command.popupId);
        const source = { threadId: command.threadId, tabId: command.tabId, desktopHostId };
        if (popup && keyOf(popup.source) !== keyOf(source)) return Effect.void;
        emit(
          {
            type: "popupPresence",
            threadId: command.threadId,
            tabId: command.tabId,
            popupId: command.popupId,
            requestId: command.requestId,
            present:
              popup !== undefined &&
              !popup.window.isDestroyed() &&
              !popup.contents.isDestroyed() &&
              popup.contents.debugger.isAttached(),
          },
          desktopHostId,
        );
        return Effect.void;
      }
      if (
        command.type === "bindPopup" ||
        command.type === "closePopup" ||
        command.type === "closeRoot"
      ) {
        const nativeId = command.type === "closeRoot" ? command.rootId : command.popupId;
        const popup = popups.get(nativeId);
        const source = {
          threadId: command.threadId,
          tabId: command.type === "bindPopup" ? command.openerTabId : command.tabId,
          desktopHostId,
        };
        if (!popup && command.type !== "bindPopup") {
          // A close acknowledgement can be lost while the owner is offline.
          // Repeated close confirms the registration is already withdrawn.
          emit(
            command.type === "closeRoot"
              ? {
                  type: "rootClosed",
                  threadId: source.threadId,
                  tabId: source.tabId,
                  rootId: nativeId,
                }
              : {
                  type: "popupClosed",
                  threadId: source.threadId,
                  tabId: source.tabId,
                  popupId: nativeId,
                },
            desktopHostId,
          );
          return Effect.void;
        }
        if (
          !popup ||
          popup.kind !== (command.type === "closeRoot" ? "root" : "popup") ||
          keyOf(popup.source) !== keyOf(source) ||
          popup.window.isDestroyed() ||
          popup.contents.isDestroyed() ||
          !popup.contents.debugger.isAttached()
        )
          return Effect.void;
        if (command.type !== "bindPopup") {
          if (popup.closeRequest?.requestId === command.requestId) {
            if (popup.closeRequest.canceled)
              emit(
                command.type === "closeRoot"
                  ? {
                      type: "rootCloseCanceled",
                      threadId: source.threadId,
                      tabId: source.tabId,
                      rootId: popup.id,
                      requestId: command.requestId,
                    }
                  : {
                      type: "popupCloseCanceled",
                      threadId: source.threadId,
                      tabId: source.tabId,
                      popupId: popup.id,
                      requestId: command.requestId,
                    },
                desktopHostId,
              );
            return Effect.void;
          }
          if (popup.closeRequest && !popup.closeRequest.canceled) return Effect.void;
          // A retry replays its outcome; only a fresh request can ask the user again.
          const request = { requestId: command.requestId, canceled: false };
          popup.closeRequest = request;
          try {
            popup.window.close();
          } catch {
            request.canceled = true;
            emit(
              command.type === "closeRoot"
                ? {
                    type: "rootCloseCanceled",
                    threadId: source.threadId,
                    tabId: source.tabId,
                    rootId: popup.id,
                    requestId: command.requestId,
                  }
                : {
                    type: "popupCloseCanceled",
                    threadId: source.threadId,
                    tabId: source.tabId,
                    popupId: popup.id,
                    requestId: command.requestId,
                  },
              desktopHostId,
            );
          }
          return Effect.void;
        }
        const key = { threadId: command.threadId, tabId: command.tabId, desktopHostId };
        if (keyOf(key) === keyOf(source)) return Effect.void;
        if (popup.boundKey && keyOf(popup.boundKey) !== keyOf(key)) return Effect.void;
        const existing = tabs.get(keyOf(key));
        if (existing && existing.popup !== popup) return Effect.void;
        releaseReservation(`popup:${popup.id}`);
        syncNativeLifetime();
        if (!reserveTab(`popup-bind:${popup.id}`, key)) return Effect.void;
        popup.boundKey = key;
        attach(
          key,
          { webContents: popup.contents, debugger: popup.contents.debugger },
          `popup:${popup.id}`,
          popup,
        );
        return Effect.void;
      }
      const tab = tabs.get(keyOf({ ...command, desktopHostId }));
      if (command.type === "surface") {
        const unavailable = (reason: "guest-unavailable" | "layout-timeout") =>
          emit(
            {
              type: "surfaceReady",
              threadId: command.threadId,
              tabId: command.tabId,
              requestId: command.requestId,
              viewport: null,
              reason,
            },
            desktopHostId,
          );
        if (!tab) {
          unavailable("guest-unavailable");
          return Effect.void;
        }
        const lease =
          command.action === "acquire"
            ? { deadline: command.timeoutMs === undefined ? null : now() + command.timeoutMs }
            : undefined;
        cancelSurfaceRequests(tab, command.leaseId);
        if (lease === undefined) {
          releaseSurfaceLease(tab, command.leaseId);
        } else {
          if (!tab.renderingLeases.has(command.leaseId)) {
            const release = acquireRendering(tab);
            if (!release) {
              unavailable("guest-unavailable");
              return Effect.void;
            }
            tab.renderingLeases.set(command.leaseId, release);
          }
          tab.surfaceLeases.set(command.leaseId, lease);
          syncNativeLifetime();
        }
        const layoutDeadline = Math.min(
          now() + SURFACE_LAYOUT_TIMEOUT_MS,
          lease?.deadline ?? Infinity,
        );
        const layoutRemaining = () => Math.max(0, layoutDeadline - now());
        const thaw =
          lease === undefined
            ? Effect.succeed(true)
            : Effect.promise(() => tab.lifecycle).pipe(
                Effect.timeoutOption(layoutRemaining()),
                Effect.map(Option.isSome),
              );
        return thaw.pipe(
          Effect.andThen((thawed) =>
            Effect.sync(() => {
              // Release, replacement and disconnect can overtake an acquisition waiting to thaw.
              if (
                tabs.get(keyOf(tab.key)) !== tab ||
                tab.surfaceLeases.get(command.leaseId) !== lease
              )
                return;
              const remaining = layoutRemaining();
              if (lease !== undefined && (!thawed || remaining === 0 || tab.frozen !== false)) {
                releaseSurfaceLease(tab, command.leaseId);
                unavailable(!thawed || remaining === 0 ? "layout-timeout" : "guest-unavailable");
                return;
              }
              if (tab.popup) {
                let viewport: DesktopBrowserSurfaceResponse["viewport"] = null;
                try {
                  if (tab.popup.kind === "root" && command.action === "acquire") {
                    const size =
                      command.viewport && command.viewport._tag !== "fill"
                        ? command.viewport
                        : command.viewportSize;
                    if (size) tab.popup.window.setContentSize(size.width, size.height);
                    if (command.zoomFactor !== undefined)
                      tab.popup.contents.setZoomFactor(command.zoomFactor);
                  }
                  const [width, height] = tab.popup.window.getContentSize();
                  if (
                    !tab.popup.window.isDestroyed() &&
                    width !== undefined &&
                    height !== undefined &&
                    width > 0 &&
                    height > 0
                  )
                    viewport = { width, height };
                } catch {
                  // The popup can close between the command and sampling its bounds.
                }
                if (viewport === null) releaseSurfaceLease(tab, command.leaseId);
                emit(
                  {
                    type: "surfaceReady",
                    threadId: command.threadId,
                    tabId: command.tabId,
                    requestId: command.requestId,
                    viewport,
                    ...(viewport === null ? { reason: "guest-unavailable" as const } : {}),
                  },
                  desktopHostId,
                );
                return;
              }
              // Renderer request IDs belong to this process, avoiding collisions between backends.
              const requestId = `surface:${++nextSurfaceRequest}`;
              const request = { ...command, requestId, runtimeTabId: tab.runtimeTabId };
              const timer = runFork(
                Effect.sleep(remaining).pipe(
                  Effect.andThen(() =>
                    Effect.sync(() =>
                      finishSurface(requestId, {
                        requestId,
                        viewport: null,
                        reason: "layout-timeout",
                      }),
                    ),
                  ),
                ),
              );
              pendingSurfaces.set(requestId, {
                tab,
                request,
                serverRequestId: command.requestId,
                senderId: liveHostWebContents(tab.debuggee.webContents)?.id ?? -1,
                timer,
              });
              if (!sendSurface(tab, request))
                finishSurface(requestId, {
                  requestId,
                  viewport: null,
                  reason: "guest-unavailable",
                });
              return;
            }),
          ),
        );
      }
      if (!tab) return Effect.void;
      if (command.type === "pointer") {
        const { threadId, tabId, phase, x, y } = command;
        runFork(PubSub.publish(pointers, { key: { threadId, tabId, desktopHostId }, phase, x, y }));
        return Effect.void;
      }
      if (command.type === "release") {
        clearSurfaceLeases(tab);
        dropRelay(tab);
        return Effect.void;
      }
      if (command.type === "viewerSize") {
        setViewerSize(tab, command.size);
        return Effect.void;
      }
      recordCdpInput(tab, command);
      relayFor(tab).receive(command.message);
      return Effect.void;
    });

  const humanStartedDownload = (source: Electron.WebContents) => {
    const tab = [...tabs.values()].find((candidate) => candidate.debuggee.webContents === source);
    return (
      tab !== undefined &&
      !tab.agentOwnsPage &&
      performance.now() - tab.agentInputAt > AGENT_INPUT_WINDOW_MS
    );
  };

  const personTookPage = (source: Electron.WebContents) => {
    const tab = [...tabs.values()].find((candidate) => candidate.debuggee.webContents === source);
    if (tab) tab.agentOwnsPage = false;
  };

  const agentLedPage = (source: Electron.WebContents) => {
    const tab = [...tabs.values()].find((candidate) => candidate.debuggee.webContents === source);
    return tab !== undefined && performance.now() - tab.agentLedAt <= AGENT_INPUT_WINDOW_MS;
  };

  const announceAll = (desktopHostId: string) =>
    Effect.suspend(() =>
      Effect.gen(function* () {
        agentTurns.delete(desktopHostId);
        yield* Effect.forEach(
          [...tabs.values()].filter((tab) => (tab.key.desktopHostId ?? "local") === desktopHostId),
          (tab) => {
            clearSurfaceLeases(tab);
            dropRelay(tab);
            // Announced once its first page is up.
            if (tab.stopWaiting !== null) return Effect.void;
            return PubSub.publishAll(
              outbox,
              announcement(tab).map((event) => ({ desktopHostId, event })),
            );
          },
          { discard: true },
        );
        for (const popup of popups.values()) {
          if ((popup.source.desktopHostId ?? "local") !== desktopHostId || popup.kind === "root")
            continue;
          yield* PubSub.publish(outbox, {
            desktopHostId,
            event: {
              type: "popupCreated",
              threadId: popup.source.threadId,
              tabId: popup.source.tabId,
              popupId: popup.id,
              ...(popup.boundKey === undefined ? {} : { boundTabId: popup.boundKey.tabId }),
              url: popup.contents.getURL(),
            },
          });
        }
      }),
    );

  const transport = createDesktopBrowserTransport(outbox, announceAll("local"), handleCommand);

  return DesktopBrowserHost.of({
    pointers: Stream.fromPubSub(pointers),
    painting: Stream.fromPubSub(painting),
    viewerSizes: Stream.fromPubSub(viewerSizes),
    bindEnvironment: environmentBindings.bindEnvironment,
    setRootFactory: (create) => {
      createRootWindow = create;
    },
    ...transport,
    events: transport.events.pipe(
      Stream.ensuring(
        Effect.sync(() => {
          for (const tab of tabs.values()) {
            if ((tab.key.desktopHostId ?? "local") === "local") setViewerSize(tab, null);
          }
        }),
      ),
    ),
    attach,
    reserveTab,
    releaseReservation,
    registerPopup,
    setPresentation: (input, senderId) => {
      const tab = [...tabs.values()].find((tab) => tab.runtimeTabId === input.runtimeTabId);
      if (tab && (tab.popup || liveHostWebContents(tab.debuggee.webContents)?.id !== senderId))
        return;
      // Registration and relay attachment are asynchronous. Retain the slot
      // state so an attach cannot lose a presentation reported before it.
      if (input.presented) presentedSlots.set(input.runtimeTabId, senderId);
      else if (presentedSlots.get(input.runtimeTabId) === senderId)
        presentedSlots.delete(input.runtimeTabId);
      if (input.rendering) renderingSlots.set(input.runtimeTabId, senderId);
      else if (renderingSlots.get(input.runtimeTabId) === senderId)
        renderingSlots.delete(input.runtimeTabId);
      if (!tab) return;
      updatePresentation(tab);
    },
    setMainWindow: (window) => {
      if (mainWindow === window) return;
      releaseMainWindow?.();
      if (mainWindow !== null) {
        closeAutomationLifetime(automationLifetime);
        automationLifetime = makeAutomationLifetime();
      }
      mainWindow = window;
      const lifetime = automationLifetime;
      const changed = () => {
        for (const tab of tabs.values()) updatePresentation(tab);
      };
      const closed = () => closeAutomationLifetime(lifetime);
      window.on("closed", closed);
      const stopObserving = observeWindow(window, changed);
      releaseMainWindow = () => {
        stopObserving();
        window.off("closed", closed);
      };
      if (window.isDestroyed()) closed();
      changed();
    },
    setPictureInPictureWindow: (runtimeTabId, window) => {
      const previous = pictureInPictureWindows.get(runtimeTabId);
      if (previous?.window === window) return;
      previous?.release();
      pictureInPictureWindows.delete(runtimeTabId);
      const changed = () => {
        const tab = [...tabs.values()].find((tab) => tab.runtimeTabId === runtimeTabId);
        if (tab) updatePresentation(tab);
      };
      if (window)
        pictureInPictureWindows.set(runtimeTabId, {
          window,
          release: observeWindow(window, changed),
        });
      changed();
    },
    surfaceResponse,
    setBackgroundThrottling,
    detach,
    loadFailed,
    isShown,
    setShown,
    setRecording,
    setCaptureDrawn,
    placeDownload,
    humanStartedDownload,
    personTookPage,
    agentLedPage,
  });
});

export const layer = Layer.effect(DesktopBrowserHost, make);
