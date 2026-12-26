// oxlint-disable effecttsgo/node-builtin-import -- Names download files on the shared disk.
/** The manager owns the single debugger attachment; the relay shares it. */
import {
  DEFAULT_BROWSER_PROFILE_ID,
  resolveBrowserProfiles,
} from "@t3tools/contracts/browserProfile";
import {
  DESKTOP_BROWSER_DOWNLOAD_MAX_BYTES,
  DESKTOP_BROWSER_DOWNLOAD_CHUNK_BYTES,
  DesktopBrowserCommand,
  DesktopBrowserTransportError,
  DesktopBrowserEvent,
  type DesktopBrowserSurfaceRequest,
  type DesktopBrowserSurfaceResponse,
  type DesktopBrowserEvent as DesktopBrowserEventType,
} from "@t3tools/contracts/desktopBrowser";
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
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as DesktopClientSettings from "../settings/DesktopClientSettings.ts";
import { DESKTOP_BROWSER_SURFACE_REQUEST_CHANNEL } from "../ipc/channels.ts";

import { createCdpRelayConnection, type CdpRelayConnection } from "./CdpRelay.ts";
import { holdBackgroundThrottlingOff } from "../window/backgroundThrottling.ts";
import {
  type FrameDetachWatch,
  type PointerRoute,
  routeKeysToFrame,
  routeMouseToFrame,
  sendPageCommand,
} from "./GuestInput.ts";

const encodeEvent = Schema.encodeSync(Schema.fromJsonString(DesktopBrowserEvent));
const decodeCommand = Schema.decodeUnknownOption(Schema.fromJsonString(DesktopBrowserCommand));
const lineEncoder = new TextEncoder();
const AGENT_INPUT_COMMAND =
  /"method":"(?:Input\.|Page\.navigate"|Runtime\.(?:evaluate|callFunctionOn)")/;
/** The same commands as above, by method, for the relay's sends. */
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
/** Well inside the server's 10 s DESKTOP_ATTACH_TIMEOUT, for a first page that never reports it is up. */
const FIRST_PAGE_TIMEOUT = "5 seconds";
const DOWNLOAD_COPY_TIMEOUT = "30 seconds";
const ERR_ABORTED = -3;

const BOUNDED_SURFACE_COMMANDS = new Set([
  "Page.captureScreenshot",
  "Page.getLayoutMetrics",
  "DOMSnapshot.captureSnapshot",
  "Page.startScreencast",
  "Page.stopScreencast",
]);

class DesktopBrowserCommandError extends Schema.TaggedError<DesktopBrowserCommandError>()(
  "DesktopBrowserCommandError",
  {
    method: Schema.String,
    reason: Schema.Literals(["command-failed", "timeout"]),
    timeoutMs: Schema.Number,
    cause: Schema.Defect(),
  },
) {
  override get message() {
    return this.reason === "timeout"
      ? `Desktop browser ${this.method} exceeded its ${this.timeoutMs}ms deadline.`
      : `Desktop browser ${this.method} failed: ${this.cause instanceof Error ? this.cause.message : String(this.cause)}`;
  }
}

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

type DownloadCopy = (source: string, fileName: string) => Effect.Effect<void>;

interface AttachedTab {
  readonly key: DesktopBrowserTabKey;
  readonly debuggee: DesktopBrowserTabDebugger;
  readonly runtimeTabId: string;
  readonly popup: NativePopup | undefined;
  readonly surfaceLeases: Map<string, number | null>;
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
  /** Screenshots Chromium was sent and has not answered; each keeps its wake lock until then. */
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
}

interface NativePopup {
  readonly id: string;
  readonly source: DesktopBrowserTabKey;
  readonly window: Electron.BrowserWindow;
  readonly contents: Electron.WebContents;
  readonly release: () => void;
  boundKey: DesktopBrowserTabKey | undefined;
  closeRequest: { readonly requestId: string; canceled: boolean } | undefined;
}

export class DesktopBrowserHost extends Context.Service<
  DesktopBrowserHost,
  {
    readonly events: Stream.Stream<Uint8Array>;
    readonly remoteEvents: Stream.Stream<{
      readonly desktopHostId: string;
      readonly event: DesktopBrowserEventType;
    }>;
    readonly handleRemoteCommand: (input: {
      readonly desktopHostId: string;
      readonly command: DesktopBrowserCommand;
    }) => Effect.Effect<void>;
    readonly handleCommandLine: (line: string) => Effect.Effect<void>;
    readonly attach: (
      key: DesktopBrowserTabKey,
      debuggee: DesktopBrowserTabDebugger,
      runtimeTabId: string,
    ) => void;
    /** Registers only the actual child window delivered by Electron's did-create-window. */
    readonly registerPopup: (source: DesktopBrowserTabKey, window: Electron.BrowserWindow) => void;
    readonly surfaceResponse: (response: DesktopBrowserSurfaceResponse, senderId: number) => void;
    readonly setPresentation: (
      input: { readonly runtimeTabId: string; readonly presented: boolean },
      senderId: number,
    ) => void;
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
    event: DesktopBrowserEventType;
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
  const context = yield* Effect.context<never>();
  const runFork = Effect.runForkWith(context);
  const runPromise = Effect.runPromiseWith(context);
  /** Native capture and stream commands must settle before the server releases their surface. */
  const sendBoundedSurfaceCommand = <T>(
    tab: AttachedTab,
    method: string,
    send: (signal?: AbortSignal) => Promise<T>,
  ): Promise<T> => {
    if (!BOUNDED_SURFACE_COMMANDS.has(method)) return send();
    const deadlines = [...tab.surfaceLeases.values()].filter((deadline) => deadline !== null);
    const remainingMs = Math.max(
      0,
      Math.min(8000, ...deadlines.map((deadline) => deadline - now())),
    );
    // Leave the relay time to report failure before the server's request deadline releases the surface.
    const timeoutMs =
      deadlines.length === 0
        ? remainingMs
        : Math.max(0, remainingMs - Math.min(25, remainingMs / 10));
    const timeout = () =>
      Effect.fail(
        new DesktopBrowserCommandError({ method, reason: "timeout", cause: null, timeoutMs }),
      );
    return runPromise(
      timeoutMs <= 0
        ? timeout()
        : Effect.tryPromise({
            try: (signal) => send(signal),
            catch: (cause) =>
              new DesktopBrowserCommandError({
                method,
                reason: "command-failed",
                cause,
                timeoutMs,
              }),
          }).pipe(
            Effect.timeoutOrElse({
              duration: timeoutMs,
              orElse: timeout,
            }),
          ),
    );
  };
  const tabs = new Map<string, AttachedTab>();
  /** Threads whose agent turn runs, by the server's account. */
  const agentTurns = new Map<string, Set<string>>();
  // Visibility can arrive before attachment and must survive debugger detachment.
  const shownTabs = new Map<string, boolean>();
  const recordingTabs = new Set<string>();
  const isShown = (key: DesktopBrowserTabKey) => shownTabs.get(keyOf(key)) === true;
  const drawnTabs = new Set<string>();
  const drawWaiters = new Map<string, Set<() => void>>();
  const popups = new Map<string, NativePopup>();
  const presentedSlots = new Map<string, number>();
  const emit = (event: DesktopBrowserEventType, desktopHostId = "local") =>
    runFork(PubSub.publish(outbox, { desktopHostId, event }));
  const announcement = (tab: AttachedTab): ReadonlyArray<DesktopBrowserEventType> => {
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
      },
      ...(shown === undefined ? [] : [{ type: "shown" as const, threadId, tabId, shown }]),
      ...(recordingTabs.has(id)
        ? [{ type: "recording" as const, threadId, tabId, recording: true }]
        : []),
    ];
  };
  let mainWindow: Electron.BrowserWindow | null = null;
  let releaseMainWindow: (() => void) | undefined;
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
      : nativePresented(tab.runtimeTabId, tab.debuggee.webContents.hostWebContents?.id);
    if (tab.presented === presented) return;
    tab.presented = presented;
    emit(
      { type: "presentation", threadId: tab.key.threadId, tabId: tab.key.tabId, presented },
      tab.key.desktopHostId,
    );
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
      releaseMainWindow?.();
      for (const entry of pictureInPictureWindows.values()) entry.release();
      for (const popup of popups.values()) {
        if (popup.boundKey) detach(popup.boundKey);
        popup.release();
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
    const host = guest.hostWebContents;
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
    const host = tab.debuggee.webContents.hostWebContents;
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
    tab.relay = null;
    tab.downloadCompletions.clear();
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

  const relayFor = (tab: AttachedTab) => {
    if (tab.relay) return tab.relay;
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
          let localParams = params;
          if (
            tab.key.desktopHostId &&
            tab.key.desktopHostId !== "local" &&
            method === "Browser.setDownloadBehavior"
          ) {
            if (typeof params.downloadPath === "string" && params.behavior !== "deny") {
              tab.remoteDownloadDirectory ??= NodeFSP.mkdtemp(
                NodePath.join(NodeOS.tmpdir(), "t3-browser-download-"),
              );
              const directory = await tab.remoteDownloadDirectory;
              tab.downloadDirectory = directory;
              localParams = { ...params, downloadPath: directory };
            }
          }
          if (annotated(method)) return Promise.reject(new Error(ANNOTATING_MESSAGE));
          return sendBoundedSurfaceCommand(tab, method, (signal) => {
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
              const stale = () => tab.relay !== relay || (current !== undefined && !current());
              const sendUnlessStale = async () => {
                signal?.throwIfAborted();
                return stale()
                  ? Promise.reject(new Error("The page this screenshot was for has moved on."))
                  : send(method, localParams, sessionId, received, owner);
              };
              const run = () => {
                signal?.throwIfAborted();
                return current === undefined || stale()
                  ? sendUnlessStale()
                  : paintUntilAnswered(tab, sendUnlessStale);
              };
              return change === null ? run() : change.then(run);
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
        setDownloadDirectory: (directory) => {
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

  const transferDownload = (tab: AttachedTab, guid: unknown, relay: CdpRelayConnection | null) =>
    Effect.gen(function* () {
      const directory = tab.downloadDirectory;
      if (!directory || typeof guid !== "string" || !/^[a-zA-Z0-9-]{1,128}$/.test(guid)) {
        return yield* Effect.fail(
          new DesktopBrowserTransportError({ reason: "download-transfer-failed" }),
        );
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
        return yield* Effect.fail(
          new DesktopBrowserTransportError({ reason: "download-transfer-failed" }),
        );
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
          return yield* Effect.fail(
            new DesktopBrowserTransportError({ reason: "download-transfer-failed" }),
          );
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
    }).pipe(Effect.scoped);

  const detach = (key: DesktopBrowserTabKey) => {
    const id = keyOf(key);
    const tab = tabs.get(id);
    if (!tab) return;
    clearSurfaceLeases(tab);
    tabs.delete(id);
    const announced = tab.stopWaiting === null;
    tab.stopWaiting?.();
    tab.relay = null;
    tab.downloadCompletions.clear();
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
    if (announced)
      emit({ type: "detached", threadId: key.threadId, tabId: key.tabId }, key.desktopHostId);
  };

  const attach = (
    key: DesktopBrowserTabKey,
    debuggee: DesktopBrowserTabDebugger,
    runtimeTabId: string,
    popup?: NativePopup,
  ) => {
    const id = keyOf(key);
    if (tabs.get(id)?.debuggee.webContents === debuggee.webContents) return;
    detach(key);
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
        : nativePresented(runtimeTabId, debuggee.webContents.hostWebContents?.id),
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
      onMessage: (_event, method, params, sessionId) => {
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
    tabs.set(id, tab);
    debuggee.debugger.on("message", tab.onMessage);
    debuggee.webContents.on("before-mouse-event", tab.onLocalInput);
    debuggee.webContents.on("before-input-event", tab.onLocalInput);
    // The two above miss touch, and this one misses cross-site frames.
    debuggee.webContents.on("input-event", tab.onLocalInput);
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
      emit({ type: "shown", threadId: key.threadId, tabId: key.tabId, shown }, key.desktopHostId);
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

  const registerPopup = (source: DesktopBrowserTabKey, window: Electron.BrowserWindow) => {
    if (!tabs.has(keyOf(source)) || window.isDestroyed()) return;
    const contents = window.webContents;
    if (contents.isDestroyed()) return;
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
    const cleanup = () => {
      if (popups.get(id) !== popup) return;
      popups.delete(id);
      emit(
        { type: "popupClosed", threadId: source.threadId, tabId: source.tabId, popupId: id },
        source.desktopHostId,
      );
      if (popup.boundKey) detach(popup.boundKey);
      popup.release();
    };
    const changed = () => {
      const tab = popup.boundKey ? tabs.get(keyOf(popup.boundKey)) : undefined;
      if (tab) updatePresentation(tab);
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
      emit(
        {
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
      const requestId = popup.closeRequest?.requestId;
      queueMicrotask(() => {
        if (event.defaultPrevented) canceled(requestId);
      });
    };
    const unloadPrevented = (event: Electron.Event) => {
      const requestId = popup.closeRequest?.requestId;
      queueMicrotask(() => {
        // Electron reverses preventDefault here: it permits the unload.
        if (!event.defaultPrevented) canceled(requestId);
      });
    };
    const stopObserving = observeWindow(window, changed);
    const popup: NativePopup = {
      id,
      source: { ...source },
      window,
      contents,
      boundKey: undefined,
      closeRequest: undefined,
      release: () => {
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
    window.on("closed", cleanup);
    window.on("close", windowClosing);
    contents.on("destroyed", cleanup);
    contents.on("will-prevent-unload", unloadPrevented);
    debuggee.on("detach", cleanup);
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
  };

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
      if (command.type === "resolveUrl") return Effect.void;
      if (command.type === "announce") return announceAll(desktopHostId);
      if (command.type === "disconnect") {
        agentTurns.delete(desktopHostId);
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
          Effect.flatMap((profiles) =>
            PubSub.publish(outbox, {
              desktopHostId,
              event: { type: "profiles", requestId, profiles },
            }),
          ),
          Effect.asVoid,
        );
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
      if (command.type === "bindPopup" || command.type === "closePopup") {
        const popup = popups.get(command.popupId);
        const source = {
          threadId: command.threadId,
          tabId: command.type === "bindPopup" ? command.openerTabId : command.tabId,
          desktopHostId,
        };
        if (!popup && command.type === "closePopup") {
          // A close acknowledgement can be lost while the owner is offline.
          // Repeated close confirms the registration is already withdrawn.
          emit(
            {
              type: "popupClosed",
              threadId: source.threadId,
              tabId: source.tabId,
              popupId: command.popupId,
            },
            desktopHostId,
          );
          return Effect.void;
        }
        if (
          !popup ||
          keyOf(popup.source) !== keyOf(source) ||
          popup.window.isDestroyed() ||
          popup.contents.isDestroyed() ||
          !popup.contents.debugger.isAttached()
        )
          return Effect.void;
        if (command.type === "closePopup") {
          if (popup.closeRequest?.requestId === command.requestId) {
            if (popup.closeRequest.canceled)
              emit(
                {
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
              {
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
        if (!tab) {
          emit(
            {
              type: "surfaceReady",
              threadId: command.threadId,
              tabId: command.tabId,
              requestId: command.requestId,
              viewport: null,
              reason: "guest-unavailable",
            },
            desktopHostId,
          );
          return Effect.void;
        }
        cancelSurfaceRequests(tab, command.leaseId);
        if (command.action === "release") {
          releaseSurfaceLease(tab, command.leaseId);
        } else {
          if (!tab.renderingLeases.has(command.leaseId)) {
            const release = acquireRendering(tab);
            if (!release) {
              emit(
                {
                  type: "surfaceReady",
                  threadId: command.threadId,
                  tabId: command.tabId,
                  requestId: command.requestId,
                  viewport: null,
                  reason: "guest-unavailable",
                },
                desktopHostId,
              );
              return Effect.void;
            }
            tab.renderingLeases.set(command.leaseId, release);
          }
          tab.surfaceLeases.set(
            command.leaseId,
            command.timeoutMs === undefined ? null : now() + command.timeoutMs,
          );
        }
        if (tab.popup) {
          let viewport: DesktopBrowserSurfaceResponse["viewport"] = null;
          try {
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
          return Effect.void;
        }
        // Renderer request IDs belong to this process, avoiding collisions between backends.
        const requestId = `surface:${++nextSurfaceRequest}`;
        const request = { ...command, requestId, runtimeTabId: tab.runtimeTabId };
        const timer = runFork(
          Effect.sleep(2500).pipe(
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
          senderId: tab.debuggee.webContents.hostWebContents?.id ?? -1,
          timer,
        });
        if (!sendSurface(tab, request))
          finishSurface(requestId, {
            requestId,
            viewport: null,
            reason: "guest-unavailable",
          });
        return Effect.void;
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
      if (AGENT_INPUT_COMMAND.test(command.message)) tab.agentInputAt = performance.now();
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
          if ((popup.source.desktopHostId ?? "local") !== desktopHostId) continue;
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

  return DesktopBrowserHost.of({
    pointers: Stream.fromPubSub(pointers),
    painting: Stream.fromPubSub(painting),
    viewerSizes: Stream.fromPubSub(viewerSizes),
    // Subscribes before announcing, so no attach falls between the two.
    events: Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(outbox);
        yield* announceAll("local");
        return Stream.fromSubscription(subscription);
      }),
    ).pipe(
      Stream.filter((entry) => entry.desktopHostId === "local"),
      Stream.map(({ event }) => lineEncoder.encode(`${encodeEvent(event)}\n`)),
      Stream.ensuring(
        Effect.sync(() => {
          for (const tab of tabs.values()) {
            if ((tab.key.desktopHostId ?? "local") === "local") setViewerSize(tab, null);
          }
        }),
      ),
    ),
    remoteEvents: Stream.fromPubSub(outbox).pipe(
      Stream.filter((entry) => entry.desktopHostId !== "local"),
    ),
    handleRemoteCommand: ({ desktopHostId, command }) =>
      desktopHostId === "local" ? Effect.void : handleCommand(command, desktopHostId),
    handleCommandLine: (line) => {
      const decoded = decodeCommand(line);
      return Option.isSome(decoded) ? handleCommand(decoded.value) : Effect.void;
    },
    attach,
    registerPopup,
    setPresentation: (input, senderId) => {
      const tab = [...tabs.values()].find((tab) => tab.runtimeTabId === input.runtimeTabId);
      if (tab && (tab.popup || tab.debuggee.webContents.hostWebContents?.id !== senderId)) return;
      // Registration and relay attachment are asynchronous. Retain the slot
      // state so an attach cannot lose a presentation reported before it.
      if (input.presented) presentedSlots.set(input.runtimeTabId, senderId);
      else if (presentedSlots.get(input.runtimeTabId) === senderId)
        presentedSlots.delete(input.runtimeTabId);
      if (!tab) return;
      updatePresentation(tab);
    },
    setMainWindow: (window) => {
      if (mainWindow === window) return;
      releaseMainWindow?.();
      mainWindow = window;
      const changed = () => {
        for (const tab of tabs.values()) updatePresentation(tab);
      };
      releaseMainWindow = observeWindow(window, changed);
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
