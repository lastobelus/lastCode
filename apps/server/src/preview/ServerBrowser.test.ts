import * as NodeEvents from "node:events";
import * as NodeVM from "node:vm";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Playwright download mocks perform real file operations outside the Effect runtime.
import * as NodeFSP from "node:fs/promises";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { it } from "@effect/vitest";
import {
  EnvironmentId,
  DesktopBrowserTransportError,
  PreviewTabId,
  ProviderInstanceId,
  ThreadId,
  type PreviewAutomationLoadError,
  type PreviewAutomationResizeResult,
  type PreviewAutomationSnapshot,
  type PreviewAutomationStatus,
  type DesktopBrowserCommand,
  type PreviewViewportSetting,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { chromium, type BrowserContext, type Page } from "playwright-core";
import { beforeEach, expect, vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Broker from "../mcp/PreviewAutomationBroker.ts";
import * as DesktopChannel from "./DesktopBrowserChannel.ts";
import * as Manager from "./Manager.ts";
import * as PreviewAgentActivity from "./PreviewAgentActivity.ts";
import * as ServerBrowser from "./ServerBrowser.ts";
import * as ServerBrowserContexts from "./ServerBrowserContexts.ts";
import * as ServerBrowserPage from "./ServerBrowserPage.ts";
import * as PreviewBrowser from "./PreviewBrowser.ts";
import { SessionControl } from "./SessionControl.ts";

vi.mock("./ServerBrowserContexts.ts", () => ({
  presentAsChrome: async () => {},
  ServerBrowserContexts: class {
    private readonly onClose: ((context: BrowserContext) => void) | undefined;
    constructor(options: { onContextClose?: (context: BrowserContext) => void }) {
      this.onClose = options.onContextClose;
    }
    async contextFor(profileId: string, isolationKey?: string) {
      if (realContextOverride) return realContextOverride;
      contextRequests.push({ profileId, isolated: isolationKey !== undefined });
      if (contextFailure) throw contextFailure;
      await contextGate?.promise;
      const context = makeContext(this.onClose);
      const setupFailure = pageSetupFailure;
      if (setupFailure) {
        context.newCDPSession = async () => {
          throw setupFailure;
        };
      }
      contexts.push(context);
      return context as unknown as BrowserContext;
    }
    async scratchPage() {
      if (encoderPageOverride) return encoderPageOverride;
      const page = makeEncoderPage();
      encoderPages.push(page);
      if (encoderSetupGate) {
        const evaluate = page.evaluate.getMockImplementation()!;
        page.evaluate.mockImplementation(async (...args) => {
          recordingStageEntered?.resolve();
          await encoderSetupGate?.promise;
          return evaluate(...args);
        });
      }
      if (encoderAcquireGate) recordingStageEntered?.resolve();
      await encoderAcquireGate?.promise;
      return page as unknown as Page;
    }
    async connectDesktopPage(endpoint: string) {
      const context = makeContext(undefined, desktopPageUrl);
      context.page.viewportSize.mockReturnValue(null);
      await desktopPageSetup?.(context, endpoint);
      context.page.emulateMedia.mockImplementation(async () => {
        nativeRenderingEntered?.resolve();
        await nativeRenderingGate?.promise;
      });
      const browser = { close: vi.fn(async () => {}) };
      desktopConnections.push({ endpoint, context, browser });
      desktopConnectionStarted?.resolve();
      await desktopConnectionGate?.promise;
      return { browser, page: context.page as unknown as Page };
    }
    async close() {
      for (const context of contexts) await context.close();
    }
  },
}));

function makeFrame() {
  const frame = {
    copy: "",
    detached: false,
    isDetached: () => frame.detached,
    recording: Promise.withResolvers<void>(),
  };
  return frame;
}

const PNG_HEADER = (() => {
  const header = Buffer.alloc(24);
  header.write("IHDR", 12);
  header.writeUInt32BE(1280, 16);
  header.writeUInt32BE(800, 20);
  return header.toString("base64");
})();

const makeJpeg = (width: number, height: number) => {
  const bytes = Buffer.alloc(17);
  bytes.writeUInt16BE(0xffd8, 0);
  bytes.writeUInt16BE(0xffc0, 2);
  bytes.writeUInt16BE(11, 4);
  bytes[6] = 8;
  bytes.writeUInt16BE(height, 7);
  bytes.writeUInt16BE(width, 9);
  bytes[11] = 1;
  bytes.writeUInt16BE(0xffd9, 15);
  return bytes.toString("base64");
};

function makeSession(
  frame: ReturnType<typeof makeFrame> | undefined,
  viewport: { width: number; height: number },
) {
  const events = new NodeEvents.EventEmitter();
  return {
    on: vi.fn((name: string, callback: (...args: unknown[]) => void) => events.on(name, callback)),
    emit: (name: string, ...args: unknown[]) => events.emit(name, ...args),
    emitAsync: (name: string, ...args: unknown[]) =>
      Promise.all(events.listeners(name).map((listener) => listener(...args))),
    detach: vi.fn(async () => {}),
    send: vi.fn(async (method: string, input?: unknown): Promise<Record<string, unknown>> => {
      if (method === "Fetch.enable" && initialAuthChallenge) {
        events.emit("Fetch.authRequired", initialAuthChallenge);
      }
      if (method === "Page.getNavigationHistory") return { currentIndex: 0, entries: [{}] };
      if (method === "Page.getLayoutMetrics") return { cssVisualViewport: { pageX: 0, pageY: 0 } };
      if (method === "Page.captureScreenshot") {
        if ((input as { format: string }).format === "jpeg" && heldStill) await heldStill();
        // A snapshot sizes its screenshot from the PNG header; viewers get JPEG frames as-is.
        return { data: (input as { format: string }).format === "png" ? PNG_HEADER : "ZnJhbWU=" };
      }
      // Snapshots shrink their screenshot in the page; the header stands in for the result.
      if (method === "Runtime.callFunctionOn") return { result: { value: PNG_HEADER } };
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main" } } };
      if (method === "Page.createIsolatedWorld") {
        const worldContexts: Record<string, number> = {
          "t3-preview-viewport": 9,
          "t3-preview-title": 11,
          "t3-preview": 1,
        };
        return {
          executionContextId: worldContexts[(input as { worldName: string }).worldName] ?? 7,
        };
      }
      // A title watch settles only when the document's title changes.
      if (method === "Runtime.evaluate" && (input as { contextId?: number }).contextId === 11)
        return new Promise(() => {});
      if (method === "Runtime.evaluate" && (input as { contextId?: number }).contextId === 1) {
        return { result: { value: [] } };
      }
      if (method === "Page.addScriptToEvaluateOnNewDocument") frame?.recording.resolve();
      // The recorder drops its last copy on every copy or cut key it sees.
      if (
        method === "Input.dispatchKeyEvent" &&
        ["copy", "cut"].includes((input as { commands?: Array<string> }).commands?.[0] ?? "")
      ) {
        if (focusedFrame) focusedFrame.copy = keyCopy;
        else pageCopy = keyCopy;
      }
      if (
        method === "Runtime.evaluate" &&
        String((input as { expression?: string })?.expression).includes("devicePixelRatio")
      ) {
        return { result: { value: { ratio: 1, width: 1280, height: 800 } } };
      }
      if (method === "Runtime.evaluate" && (input as { contextId?: number }).contextId === 7) {
        const value = frame ? frame.copy : pageCopy;
        if (frame) frame.copy = "";
        else pageCopy = "";
        return { result: { value } };
      }
      if (method === "Runtime.evaluate" && (input as { contextId?: number }).contextId === 9)
        return desktopSizeAnswer?.() ?? { result: { value: { ...viewport } } };
      return { result: { value: "evaluated" } };
    }),
  };
}

function fileChooserElement(accept: string) {
  return {
    getAttribute: async () => accept,
    evaluate: (probe: (element: { ownerDocument: unknown }) => boolean) =>
      Promise.resolve(
        probe({
          ownerDocument: (globalThis as typeof globalThis & { document?: unknown }).document,
        }),
      ),
  };
}

function makeContext(onClose?: (context: BrowserContext) => void, initialUrl = "about:blank") {
  const events = new NodeEvents.EventEmitter();
  const nativeFileChooser = vi.fn();
  const setChooserFiles = vi.fn(async (_files: unknown) => {});
  const sessions: ReturnType<typeof makeSession>[] = [];
  let url = initialUrl;
  let viewport: ReturnType<Page["viewportSize"]> = { width: 1280, height: 800 };
  const cssViewport = { width: 1920, height: 1080 };
  let closed = false;
  let contextClosed = false;
  const page = {
    on: (name: string, callback: (...args: unknown[]) => void) => events.on(name, callback),
    once: (name: string, callback: (...args: unknown[]) => void) => events.once(name, callback),
    off: (name: string, callback: (...args: unknown[]) => void) => events.off(name, callback),
    emit: (name: string, ...args: unknown[]) => events.emit(name, ...args),
    nativeFileChooser,
    setChooserFiles,
    openFileChooser: () => {
      if (
        !events.emit("filechooser", {
          isMultiple: () => false,
          element: () => fileChooserElement(".csv"),
          setFiles: setChooserFiles,
        })
      ) {
        nativeFileChooser();
      }
    },
    emitAsync: (name: string, ...args: unknown[]) =>
      Promise.all(events.listeners(name).map((listener) => listener(...args))),
    setDefaultTimeout: vi.fn(),
    setDefaultNavigationTimeout: vi.fn(),
    context: () => context,
    mainFrame: () => page,
    frames: () => [page],
    url: () => url,
    commit: (next: string) => {
      url = next;
    },
    title: vi.fn(async () => "test page"),
    viewportSize: vi.fn(() => viewport),
    setViewportSize: vi.fn(async (size: typeof viewport) => {
      viewport = size;
    }),
    goto: vi.fn(async (next: string, _options?: { timeout?: number; waitUntil?: string }) => {
      const pending = initialNavigation;
      initialNavigation = null;
      await pending?.();
      url = next;
      events.emit("load");
    }),
    goBack: vi.fn(async () => {}),
    goForward: vi.fn(async () => {}),
    reload: vi.fn(async () => {}),
    emulateMedia: vi.fn(async () => {}),
    waitForLoadState: vi.fn(async (_state?: string, _options?: { timeout?: number }) => {}),
    evaluate: vi.fn(async (expression?: unknown) =>
      expression === "document.readyState"
        ? "complete"
        : {
            url,
            title: "test page",
            loading: false,
            visibleText: "delete",
          },
    ),
    ariaSnapshot: vi.fn(async () => '- button "delete" [ref=e1]'),
    locator: vi.fn((): unknown => {
      throw new Error("Unexpected locator action");
    }),
    isClosed: () => closed,
    // Models Playwright: unload handlers always run, but `beforeunload` only with
    // `runBeforeUnload`, and a guarding page stays open behind a `beforeunload` dialog.
    beforeUnload: "none" as "none" | "listen" | "guard",
    unloadEvents: [] as string[],
    beforeUnloadDialog: null as null | {
      accept: ReturnType<typeof vi.fn>;
      dismiss: ReturnType<typeof vi.fn>;
    },
    // Set to hold the page open after `beforeunload` until resolved, as Playwright's
    // `runBeforeUnload` close resolves before the page actually closes.
    unloadGate: null as PromiseWithResolvers<void> | null,
    removed: false,
    pagehideBinding: null as (() => void) | null,
    pagehideWatched: Promise.withResolvers<void>(),
    exposeFunction: vi.fn(async (_name: string, callback: () => void) => {
      page.pagehideBinding = callback;
      page.pagehideWatched.resolve();
    }),
    close: vi.fn(async (options?: { runBeforeUnload?: boolean }) => {
      if (closed) return;
      const finish = () => {
        if (closed || page.removed) return;
        page.unloadEvents.push("pagehide");
        page.pagehideBinding?.();
        page.unloadEvents.push("visibilitychange");
        closed = true;
        events.emit("close");
      };
      if (!options?.runBeforeUnload || page.beforeUnload === "none") return finish();
      page.unloadEvents.push("beforeunload");
      if (page.beforeUnload === "listen" && page.unloadGate) {
        void page.unloadGate.promise.then(finish);
        return;
      }
      if (page.beforeUnload === "listen") return finish();
      const dialog = {
        type: () => "beforeunload",
        message: () => "",
        defaultValue: () => "",
        accept: vi.fn(async () => finish()),
        dismiss: vi.fn(async () => {}),
      };
      page.beforeUnloadDialog = dialog;
      events.emit("dialog", dialog);
    }),
  };
  const context = {
    page,
    sessions,
    cssViewport,
    newPage: async () => page as unknown as Page,
    grantPermissions: vi.fn(async () => {}),
    newCDPSession: async (target: unknown) => {
      const session = makeSession(
        target === page ? undefined : (target as ReturnType<typeof makeFrame>),
        cssViewport,
      );
      sessions.push(session);
      if (recordingCdpGate) recordingStageEntered?.resolve();
      await recordingCdpGate?.promise;
      return session;
    },
    closing: Promise.withResolvers<void>(),
    close: vi.fn(async () => {
      if (contextClosed) return;
      contextClosed = true;
      context.closing.resolve();
      await page.close();
      onClose?.(context as unknown as BrowserContext);
    }),
  };
  return context;
}

// Runs the real encoder script against fake canvas and MediaRecorder globals.
function makeEncoderPage() {
  let paintedFrame = "";
  const canvas = {
    width: 0,
    height: 0,
    getContext: () => ({
      drawImage(bitmap: { pixels: string }) {
        paintedFrame = bitmap.pixels;
      },
      fillRect() {},
    }),
    captureStream: (frameRate?: number) => ({
      frameRate,
      getTracks: () => [],
      getVideoTracks: () => [{ requestFrame() {} }],
    }),
  };
  const video = {
    play: async () => {},
    pause() {},
    requestVideoFrameCallback: (callback: () => void) => queueMicrotask(callback),
  };
  class FakeMediaRecorder {
    static isTypeSupported = (type: string) => type === "video/webm";
    mimeType = "video/webm";
    state = "inactive";
    onstart: (() => void) | null = null;
    onstop: (() => void) | null = null;
    ondataavailable: ((event: { data: Blob }) => void) | null = null;
    readonly stream: { frameRate?: number };
    constructor(stream: { frameRate?: number }, options: { videoBitsPerSecond: number }) {
      this.stream = stream;
      encoderStreams.push({
        frameRate: stream.frameRate,
        bitsPerSecond: options.videoBitsPerSecond,
      });
    }
    start() {
      this.state = "recording";
      this.onstart?.();
    }
    stop() {
      this.state = "inactive";
      this.ondataavailable?.({ data: new Blob([paintedFrame]) });
      this.onstop?.();
    }
  }
  const sandbox: Record<string, unknown> = {
    document: { createElement: (tag: string) => (tag === "video" ? video : canvas) },
    Path2D: function Path2D() {},
    MediaRecorder: FakeMediaRecorder,
    createImageBitmap: async (blob: Blob) => {
      await decodeGate?.promise;
      return { width: 1280, height: 800, pixels: await blob.text(), close() {} };
    },
    atob,
    btoa,
    Blob,
    performance,
    setInterval,
    clearInterval,
  };
  sandbox.window = sandbox;
  const context = NodeVM.createContext(sandbox);
  return {
    ...makeContext().page,
    evaluate: vi.fn(async (script: string | ((arg: unknown) => unknown), arg?: unknown) =>
      typeof script === "string"
        ? NodeVM.runInContext(script, context)
        : NodeVM.runInContext(`(${script.toString()})`, context)(arg),
    ),
  };
}

const contexts: ReturnType<typeof makeContext>[] = [];
let encoderPageOverride: Page | undefined;
let realContextOverride: BrowserContext | undefined;
const encoderStreams: Array<{ frameRate: number | undefined; bitsPerSecond: number }> = [];
let decodeGate: PromiseWithResolvers<void> | null = null;
const contextRequests: Array<{ profileId: string; isolated: boolean }> = [];
let contextGate: PromiseWithResolvers<void> | null = null;
let heldStill: (() => Promise<void>) | null = null;
let pageCopy = "";
let keyCopy = "";
let focusedFrame: ReturnType<typeof makeFrame> | null = null;
let contextFailure: Error | null = null;
let pageSetupFailure: Error | null = null;
let initialNavigation: (() => Promise<void>) | null = null;
let initialAuthChallenge: typeof basicChallenge | null = null;
let desktopRendersNext = false;
let desktopPageUrl = "about:blank";
let desktopConnectionGate: PromiseWithResolvers<void> | null = null;
let desktopConnectionStarted: PromiseWithResolvers<void> | null = null;
/** Replaces the answer to the desktop page's size reads. */
let desktopSizeAnswer: (() => Promise<Record<string, unknown>>) | null = null;
let localDesktopAvailable = false;
let remoteUrlAvailable = true;
let remoteUrlGate: ReturnType<typeof Promise.withResolvers<void>> | null = null;
let remoteUrlEntered: ReturnType<typeof Promise.withResolvers<void>> | null = null;
let encoderAcquireGate: ReturnType<typeof Promise.withResolvers<void>> | null = null;
let encoderSetupGate: ReturnType<typeof Promise.withResolvers<void>> | null = null;
let recordingCdpGate: ReturnType<typeof Promise.withResolvers<void>> | null = null;
let recordingStageEntered: ReturnType<typeof Promise.withResolvers<void>> | null = null;
const encoderPages: Array<ReturnType<typeof makeEncoderPage>> = [];
let profileCatalogue: {
  desktopHostId: string;
  profiles: Array<{ id: string; name: string; kind: "persistent" }>;
  defaultProfileId: string;
} | null = null;
const desktopDetaches = new NodeEvents.EventEmitter();
let desktopDetachReady = Promise.withResolvers<void>();
let desktopReleased = Promise.withResolvers<void>();
const desktopTabs = new Set<string>();
const desktopRenders = (tabId: string) => {
  if (desktopRendersNext) {
    desktopRendersNext = false;
    desktopTabs.add(tabId);
  }
  return desktopTabs.has(tabId);
};
/** When set, a desktop that has not attached a tab waits for it the way the real channel does. */
let desktopAttachesLate = false;
let desktopAttachWaiting = Promise.withResolvers<void>();
const shownDesktopTabs = new (class extends Set<string> {
  override add(tabId: string) {
    super.add(tabId);
    desktopDetaches.emit("shown", tabId);
    return this;
  }
})();
const releasedDesktopTabs: Array<string> = [];
const desktopViewerSizes: Array<string | null> = [];
const desktopViewerSizeOffers = new NodeEvents.EventEmitter();
let desktopViewportFixture: {
  host: string;
  fixed: { width: number; height: number } | null;
} | null = null;
const desktopLoadFailures = new Map<string, PreviewAutomationLoadError>();
const desktopTurns = new NodeEvents.EventEmitter();
const desktopConnections: Array<{
  endpoint: string;
  context: ReturnType<typeof makeContext>;
  browser: { close: ReturnType<typeof vi.fn> };
}> = [];
let desktopPageSetup:
  | ((context: ReturnType<typeof makeContext>, endpoint: string) => Promise<void>)
  | null = null;
const presentedDesktopTabs = new Set<string>();
const desktopPresentations = new NodeEvents.EventEmitter();
const desktopPopupEvents = new NodeEvents.EventEmitter();
let nativePopupCreatedSeen: PromiseWithResolvers<void> | null = null;
let nativePopupClosedSeen: PromiseWithResolvers<void> | null = null;
let nativePopupCloseAttempted: PromiseWithResolvers<void> | null = null;
let desktopPopupHostConnected = true;
let nativePopupCloseFailure: "close-canceled" | null = null;
let nativeCloseChannel: DesktopChannel.DesktopBrowserChannel["Service"] | null = null;
let nativeCloseRejected: PromiseWithResolvers<void> | null = null;
const nativePopupPresence = new Map<string, boolean>();
let nativePopupProbeUnavailable = false;
let nativePopupProbeEntered: PromiseWithResolvers<void> | null = null;
let nativePopupProbeGate: PromiseWithResolvers<void> | null = null;
let nativePopupProbeProcessed: PromiseWithResolvers<void> | null = null;
const nativePopupProbes: Array<DesktopChannel.DesktopTabKey & { popupId: string }> = [];
let nativeCloseProcessed: PromiseWithResolvers<void> | null = null;
let nativeNavigationReported: {
  status: "Success" | "Loading" | "LoadFailed";
  completed: PromiseWithResolvers<void>;
} | null = null;
const popupBindings: Array<{
  threadId: string;
  tabId: string;
  desktopHostId?: string | undefined;
  popupId: string;
  openerTabId: string;
}> = [];
const popupClosures: Array<{ threadId: string; tabId: string; popupId: string }> = [];
const nativePopupEvents = <T>(name: string) =>
  Stream.callback<T>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const listener = (event: T) => Queue.offerUnsafe(queue, event);
        desktopPopupEvents.on(name, listener);
        return listener;
      }),
      (listener) => Effect.sync(() => desktopPopupEvents.off(name, listener)),
    ),
  );
let nativeRenderingGate: PromiseWithResolvers<void> | null = null;
let nativeRenderingEntered: PromiseWithResolvers<void> | null = null;
let nativePresentationProcessed: PromiseWithResolvers<void> | null = null;
let surfaceFailure: DesktopBrowserTransportError | null = null;
const surfaceCalls: Array<{
  tabId: string;
  leaseId: string;
  action: "acquire" | "release";
  viewport?: PreviewViewportSetting;
}> = [];
const testThread = {
  threadId: ThreadId.make("browser-test-thread"),
  providerSessionId: "agent-a",
  providerInstanceId: ProviderInstanceId.make("codex"),
};
const scope = {
  environmentId: EnvironmentId.make("browser-test-environment"),
  thread: testThread,
  client: undefined,
  requestNamespace: "browser-test",
  capabilities: new Set(["preview"] as const),
  issuedAt: 1,
};
const asSession = (providerSessionId: string) => ({
  ...scope,
  thread: { ...testThread, providerSessionId },
});
const dependencies = Layer.mergeAll(
  Broker.layer,
  Manager.layer,
  Layer.succeed(ServerEnvironment.ServerEnvironment, {
    getEnvironmentId: Effect.succeed(scope.environmentId),
    getDescriptor: Effect.die("unused descriptor"),
  }),
  Layer.succeed(PreviewBrowser.PreviewBrowser, {
    executable: Effect.die("mock Chromium does not need an executable"),
    installed: Effect.die("mock Chromium does not need an executable"),
  }),
  Layer.succeed(DesktopChannel.DesktopBrowserChannel, {
    available: true,
    getProfiles: () => Effect.sync(() => profileCatalogue),
    resolveUrl: (input) =>
      Effect.promise(async () => {
        remoteUrlEntered?.resolve();
        await remoteUrlGate?.promise;
        return remoteUrlAvailable
          ? input.url.replace("localhost", "environment.example.test")
          : null;
      }),
    subscribeCommands: () => Stream.empty,
    connectedHosts: nativePopupEvents<string>("host-connected"),
    receiveEvent: () => Effect.void,
    awaitAttached: (key, timeout) =>
      !desktopAttachesLate || desktopRenders(key.tabId)
        ? Effect.sync(() => desktopRenders(key.tabId))
        : Effect.raceFirst(
            Stream.callback<string>((queue) =>
              Effect.acquireRelease(
                Effect.sync(() => {
                  const onAttach = (attached: { tabId: string }) =>
                    Queue.offerUnsafe(queue, attached.tabId);
                  desktopDetaches.on("attach", onAttach);
                  return onAttach;
                }),
                (onAttach) => Effect.sync(() => desktopDetaches.off("attach", onAttach)),
              ),
            ).pipe(
              Stream.filter((tabId) => tabId === key.tabId),
              Stream.runHead,
              Effect.as(true),
            ),
            Effect.sync(() => desktopAttachWaiting.resolve()).pipe(
              Effect.andThen(Effect.sleep(timeout)),
              Effect.as(false),
            ),
          ),
    detached: Stream.callback<{ threadId: string; tabId: string }>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const onDetach = (key: { threadId: string; tabId: string }) =>
            Queue.offerUnsafe(queue, key);
          desktopDetaches.on("detach", onDetach);
          desktopDetachReady.resolve();
          return onDetach;
        }),
        (onDetach) => Effect.sync(() => desktopDetaches.off("detach", onDetach)),
      ),
    ),
    attached: Stream.callback<{ threadId: string; tabId: string }>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const onAttach = (key: { threadId: string; tabId: string }) =>
            Queue.offerUnsafe(queue, key);
          desktopDetaches.on("attach", onAttach);
          return onAttach;
        }),
        (onAttach) => Effect.sync(() => desktopDetaches.off("attach", onAttach)),
      ),
    ),
    isAttached: (key) => Effect.sync(() => desktopRenders(key.tabId)),
    isShown: (key) => shownDesktopTabs.has(key.tabId),
    awaitShown: (key, timeout) =>
      shownDesktopTabs.has(key.tabId)
        ? Effect.succeed(true)
        : Effect.callback<boolean>((resume) => {
            const onShown = (tabId: string) => {
              if (tabId === key.tabId) resume(Effect.succeed(true));
            };
            desktopDetaches.on("shown", onShown);
            return Effect.sync(() => desktopDetaches.off("shown", onShown));
          }).pipe(Effect.timeoutOrElse({ duration: timeout, orElse: () => Effect.succeed(false) })),
    loadFailure: (key) => desktopLoadFailures.get(key.tabId),
    isPresented: (key) => presentedDesktopTabs.has(key.tabId),
    awaitPresented: (key, timeout) =>
      Effect.callback<boolean>((resume) => {
        const onPresentation = (event: DesktopChannel.DesktopTabKey) => {
          if (
            event.threadId !== key.threadId ||
            event.tabId !== key.tabId ||
            (event.desktopHostId ?? "local") !== (key.desktopHostId ?? "local") ||
            !presentedDesktopTabs.has(key.tabId)
          )
            return;
          desktopPresentations.off("presentation", onPresentation);
          resume(Effect.succeed(true));
        };
        desktopPresentations.on("presentation", onPresentation);
        onPresentation(key);
        return Effect.sync(() => desktopPresentations.off("presentation", onPresentation));
      }).pipe(Effect.timeoutOrElse({ duration: timeout, orElse: () => Effect.succeed(false) })),
    popups: nativePopupEvents<DesktopChannel.DesktopTabKey & { popupId: string; url: string }>(
      "created",
    ).pipe(Stream.tap(() => Effect.sync(() => nativePopupCreatedSeen?.resolve()))),
    closedPopups: nativePopupEvents<DesktopChannel.DesktopTabKey & { popupId: string }>(
      "closed",
    ).pipe(Stream.tap(() => Effect.sync(() => nativePopupClosedSeen?.resolve()))),
    probePopup: (key, popupId) =>
      Effect.suspend(() => {
        nativePopupProbes.push({ ...key, popupId });
        if (nativeCloseChannel) return nativeCloseChannel.probePopup(key, popupId);
        return Effect.promise(async () => {
          nativePopupProbeEntered?.resolve();
          await nativePopupProbeGate?.promise;
          return nativePopupPresence.get(popupId) ?? true;
        }).pipe(
          Effect.flatMap((present) =>
            nativePopupProbeUnavailable
              ? Effect.fail(new DesktopBrowserTransportError({ reason: "host-unavailable" }))
              : Effect.succeed(present),
          ),
          Effect.ensuring(Effect.sync(() => nativePopupProbeProcessed?.resolve())),
        );
      }),
    bindPopup: (key, input) =>
      Effect.sync(() => {
        popupBindings.push({ ...key, ...input });
        desktopTabs.add(key.tabId);
      }),
    closePopup: (key, popupId) =>
      Effect.suspend(() => {
        nativePopupCloseAttempted?.resolve();
        if (nativeCloseChannel) return nativeCloseChannel.closePopup(key, popupId);
        if (!desktopPopupHostConnected)
          return Effect.fail(new DesktopBrowserTransportError({ reason: "host-unavailable" }));
        popupClosures.push({ threadId: key.threadId, tabId: key.tabId, popupId });
        if (nativePopupCloseFailure)
          return Effect.fail(new DesktopBrowserTransportError({ reason: nativePopupCloseFailure }));
        desktopPopupEvents.emit("closed", { ...key, popupId });
        return Effect.void;
      }),
    presentations: Stream.callback<{ threadId: string; tabId: string; desktopHostId: string }>(
      (queue) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            const listener = (key: { threadId: string; tabId: string; desktopHostId: string }) =>
              Queue.offerUnsafe(queue, key);
            desktopPresentations.on("presentation", listener);
            return listener;
          }),
          (listener) => Effect.sync(() => desktopPresentations.off("presentation", listener)),
        ),
    ).pipe(Stream.tap(() => Effect.sync(() => nativePresentationProcessed?.resolve()))),
    surface: (key, input) =>
      Effect.sync(() => {
        surfaceCalls.push({ tabId: key.tabId, ...input });
        if (input.action === "release") return null;
        if (input.viewport && input.viewport._tag !== "fill") {
          return { width: input.viewport.width, height: input.viewport.height };
        }
        return { width: 1280, height: 800 };
      }).pipe(
        Effect.flatMap((viewport) =>
          input.action === "acquire" && surfaceFailure
            ? Effect.fail(surfaceFailure)
            : Effect.succeed(viewport),
        ),
      ),
    endpoint: (key) =>
      Effect.acquireRelease(Effect.succeed(`ws://desktop/${key.tabId}`), () =>
        Effect.sync(() => {
          releasedDesktopTabs.push(key.tabId);
          desktopDetaches.emit("release", key.tabId);
          desktopReleased.resolve();
        }),
      ),
    pointer: () => Effect.void,
    viewerSize: (key, size) =>
      Effect.promise(async () => {
        desktopViewerSizes.push(size && `${size.width}x${size.height}`);
        desktopViewerSizeOffers.emit("offer");
        const fixture = desktopViewportFixture;
        if (fixture === null || (key.desktopHostId ?? "local") !== fixture.host) return;
        const desktop = desktopConnections.find(
          ({ endpoint }) => endpoint === `ws://desktop/${key.tabId}`,
        );
        if (!desktop) return;
        const { context } = desktop;
        Object.assign(context.cssViewport, fixture.fixed ?? size ?? { width: 1280, height: 800 });
        await context.sessions[0]?.emitAsync("Page.frameResized");
      }),
    turn: (threadId, active) => Effect.sync(() => desktopTurns.emit("turn", threadId, active)),
  }),
  PreviewAgentActivity.layer,
).pipe(
  Layer.provideMerge(
    Layer.effect(
      ServerConfig.ServerConfig,
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        return {
          ...config,
          get desktopBrowserFd() {
            return desktopRendersNext || localDesktopAvailable ? 4 : undefined;
          },
          get desktopBrowserControlFd() {
            return desktopRendersNext || localDesktopAvailable ? 5 : undefined;
          },
        };
      }),
    ).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-server-browser-" }))),
  ),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);
const observedManager = Layer.effect(
  Manager.PreviewManager,
  Effect.gen(function* () {
    const manager = yield* Manager.PreviewManager;
    return {
      ...manager,
      resize: (input) =>
        Effect.suspend(() => {
          if (desktopViewportFixture !== null) {
            const setting = input.viewport;
            desktopViewportFixture.fixed = setting._tag === "freeform" ? setting : null;
          }
          return manager.resize(input);
        }),
      close: (input: Parameters<typeof manager.close>[0]) =>
        manager
          .close(input)
          .pipe(Effect.tapError(() => Effect.sync(() => nativeCloseRejected?.resolve()))),
      reportStatus: (input: Parameters<typeof manager.reportStatus>[0]) =>
        manager.reportStatus(input).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              if (input.navStatus._tag === nativeNavigationReported?.status)
                nativeNavigationReported.completed.resolve();
            }),
          ),
        ),
      nativeClosedConfirmed: (input: Parameters<typeof manager.nativeClosedConfirmed>[0]) =>
        manager
          .nativeClosedConfirmed(input)
          .pipe(Effect.tap(() => Effect.sync(() => nativeCloseProcessed?.resolve()))),
    };
  }),
).pipe(Layer.provideMerge(dependencies));
const layer = ServerBrowser.layer.pipe(Layer.provideMerge(observedManager));
const ready = Effect.gen(function* () {
  const browser = yield* ServerBrowser.ServerBrowser;
  const broker = yield* Broker.PreviewAutomationBroker;
  yield* Effect.yieldNow;
  const opened = yield* broker.invoke<PreviewAutomationStatus>({
    scope,
    operation: "open",
    input: { reuseExistingTab: false, show: false },
  });
  const tabId = PreviewTabId.make(opened.tabId!);
  return { browser, broker, tabId, opened };
});
const viewerInput = (tabId: string, canOperate: boolean) => ({
  threadId: scope.thread.threadId,
  tabId,
  canOperate,
  maxWidth: 1280,
  maxHeight: 800,
  quality: 70,
});
/** Fills a viewer's output with frames; resolves once every one of them is acknowledged. */
const stallViewer = (viewer: ServerBrowser.ServerBrowserViewer) => {
  const output = viewer.output as unknown as Queue.Queue<ServerBrowser.ServerBrowserViewerOutput>;
  const acked = Promise.withResolvers<void>();
  let unacked = 0;
  const ack = Effect.sync(() => {
    if (--unacked === 0) acked.resolve();
  });
  while (Queue.offerUnsafe(output, { _tag: "frame", data: Buffer.alloc(0), ack })) unacked++;
  return Effect.promise(() => acked.promise);
};
const viewportSizes = (items: ReadonlyArray<ServerBrowser.ServerBrowserViewerOutput>) =>
  items.flatMap((item) => (item._tag === "viewport" ? [`${item.width}x${item.height}`] : []));
const openDesktopViewer = Effect.gen(function* () {
  const browser = yield* ServerBrowser.ServerBrowser;
  const manager = yield* Manager.PreviewManager;
  desktopRendersNext = true;
  const { tabId } = yield* manager.open({ threadId: scope.thread.threadId, runtime: "server" });
  const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
  const context = desktopConnections[0]!.context;
  const cdp = context.sessions[0]!;
  const resize = (width: number, height: number) => {
    Object.assign(context.cssViewport, { width, height });
    return Effect.promise(() => cdp.emitAsync("Page.frameResized"));
  };
  return { tabId, viewer, context, cdp, resize };
});

beforeEach(() => {
  surfaceCalls.length = 0;
  surfaceFailure = null;
  remoteUrlGate = null;
  remoteUrlEntered = null;
  encoderAcquireGate = null;
  encoderSetupGate = null;
  recordingCdpGate = null;
  recordingStageEntered = null;
  encoderPages.length = 0;
  contexts.length = 0;
  encoderPageOverride = undefined;
  realContextOverride = undefined;
  encoderStreams.length = 0;
  decodeGate = null;
  contextRequests.length = 0;
  contextGate = null;
  heldStill = null;
  contextFailure = null;
  pageSetupFailure = null;
  initialNavigation = null;
  initialAuthChallenge = null;
  pageCopy = "";
  keyCopy = "";
  focusedFrame = null;
  desktopTabs.clear();
  shownDesktopTabs.clear();
  desktopLoadFailures.clear();
  presentedDesktopTabs.clear();
  nativeRenderingGate = null;
  nativeRenderingEntered = null;
  nativePresentationProcessed = null;
  desktopRendersNext = false;
  desktopAttachesLate = false;
  desktopAttachWaiting = Promise.withResolvers<void>();
  desktopPageUrl = "about:blank";
  desktopConnectionGate = null;
  desktopConnectionStarted = null;
  desktopSizeAnswer = null;
  desktopDetachReady = Promise.withResolvers<void>();
  desktopReleased = Promise.withResolvers<void>();
  localDesktopAvailable = false;
  profileCatalogue = null;
  remoteUrlAvailable = true;
  releasedDesktopTabs.length = 0;
  desktopViewerSizes.length = 0;
  desktopViewportFixture = null;
  desktopConnections.length = 0;
  desktopPageSetup = null;
  popupBindings.length = 0;
  popupClosures.length = 0;
  nativePopupCreatedSeen = null;
  nativePopupClosedSeen = null;
  nativePopupCloseAttempted = null;
  desktopPopupHostConnected = true;
  nativePopupCloseFailure = null;
  nativeCloseChannel = null;
  nativeCloseRejected = null;
  nativePopupPresence.clear();
  nativePopupProbeUnavailable = false;
  nativePopupProbeEntered = null;
  nativePopupProbeGate = null;
  nativePopupProbeProcessed = null;
  nativePopupProbes.length = 0;
  nativeCloseProcessed = null;
  nativeNavigationReported = null;
});

it.effect("preview_open reports its navigation timeout instead of the request budget", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const manager = yield* Manager.PreviewManager;
      initialNavigation = async () => {
        throw Object.assign(new Error("page.goto: Timeout 15000ms exceeded."), {
          name: "TimeoutError",
        });
      };

      const error = yield* broker
        .invoke<PreviewAutomationStatus>({
          scope,
          operation: "open",
          input: {
            url: "http://localhost:1337/",
            reuseExistingTab: false,
            show: false,
          },
        })
        .pipe(Effect.flip);

      expect(error).toMatchObject({
        _tag: "PreviewAutomationTimeoutError",
        timeoutMs: 15_000,
      });
      expect(error.message).toBe("Preview automation open timed out after 15000ms.");
      // The failed open returned no tabId, so its tab must not linger and block later opens.
      const { sessions } = yield* manager.list({ threadId: scope.thread.threadId });
      expect(sessions.map((session) => session.tabId)).toEqual([tabId]);
      expect(contexts[1]!.page.close).toHaveBeenCalled();
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect.each([{ renderer: "idle", title: "Heavy page" }])(
  "navigate returns the committed page while its load event is still pending ($renderer renderer)",
  ({ renderer, title }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { broker, tabId } = yield* ready;
        const page = contexts[0]!.page;
        const titleRequested = Promise.withResolvers<void>();
        // A busy main thread never answers title(); drive its native deadline explicitly.
        page.title.mockImplementation(() => {
          titleRequested.resolve();
          return renderer === "busy"
            ? new Promise<string>(() => {})
            : Promise.resolve("Heavy page");
        });
        const heavy = "http://localhost:5173/heavy";
        const timedOut = (method: string, timeout: number | undefined) =>
          Object.assign(new Error(`${method}: Timeout ${timeout}ms exceeded.`), {
            name: "TimeoutError",
          });
        // The document commits and parses, but a stalled subresource holds back `load`.
        page.goto.mockImplementation(async (next, options) => {
          page.commit(next);
          page.emit("request", {
            url: () => next,
            isNavigationRequest: () => true,
            frame: () => page,
          });
          if (options?.waitUntil === "load") throw timedOut("page.goto", options.timeout);
        });
        page.waitForLoadState.mockImplementation(async (state, options) => {
          if (state === undefined || state === "load") {
            throw timedOut("page.waitForLoadState", options?.timeout);
          }
        });

        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const result = yield* broker
          .invoke<PreviewAutomationStatus>({
            scope,
            tabId,
            operation: "navigate",
            input: { url: heavy, timeoutMs: 4_000 },
          })
          .pipe(Effect.forkScoped);
        const titleRead = yield* Effect.raceFirst(
          Effect.promise(() => titleRequested.promise).pipe(Effect.as(true)),
          Fiber.await(result).pipe(Effect.as(false)),
        );
        if (titleRead && renderer === "busy") {
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(250));
        }
        const status = yield* Fiber.join(result);

        expect(status).toMatchObject({ url: heavy, title, loading: true });
      }),
    ).pipe(Effect.ensuring(Effect.sync(() => vi.useRealTimers())), Effect.provide(layer)),
);

it.effect.each([
  { name: "an agent navigate", message: null },
  { name: "a viewer Reload", message: { type: "reload" } },
])("$name stops a page script that never yields before it navigates", ({ message }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, broker, tabId } = yield* ready;
      const viewer = message ? yield* browser.attachViewer(viewerInput(tabId, true)) : null;
      if (viewer) yield* viewer.input({ type: "takeControl" });
      const { page, sessions } = contexts[0]!;
      // As in Chrome: the hung renderer answers nothing, and a terminate reaches it only while
      // no navigation is pending.
      let stopped = false;
      const probed = Promise.withResolvers<void>();
      const navigatedAfterStop: Array<boolean> = [];
      for (const cdp of sessions) {
        const send = cdp.send.getMockImplementation()!;
        cdp.send.mockImplementation((method, input) => {
          if (
            method === "Runtime.evaluate" &&
            (input as { expression: string }).expression === "0"
          ) {
            probed.resolve();
            return new Promise(() => {});
          }
          if (method === "Runtime.terminateExecution") stopped = true;
          if (method === "Page.reload") navigatedAfterStop.push(stopped);
          return send(method, input);
        });
      }
      const goto = page.goto.getMockImplementation()!;
      page.goto.mockImplementation(async (next, options) => {
        navigatedAfterStop.push(stopped);
        return goto(next, options);
      });
      for (const method of ["goBack", "goForward", "reload"] as const) {
        page[method].mockImplementation(async () => {
          navigatedAfterStop.push(stopped);
        });
      }

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const result = yield* (
        viewer
          ? viewer.input(message)
          : broker.invoke<PreviewAutomationStatus>({
              scope,
              tabId,
              operation: "navigate",
              input: { url: "http://localhost:5173/next", timeoutMs: 5_000 },
            })
      ).pipe(Effect.forkScoped);
      const probing = yield* Effect.raceFirst(
        Effect.promise(() => probed.promise).pipe(Effect.as(true)),
        Fiber.await(result).pipe(Effect.as(false)),
      );
      if (probing) yield* Effect.promise(() => vi.advanceTimersByTimeAsync(1_000));
      yield* Fiber.join(result);

      expect(navigatedAfterStop).toEqual([true]);
    }),
  ).pipe(Effect.ensuring(Effect.sync(() => vi.useRealTimers())), Effect.provide(layer)),
);

it.live("navigate fails when the page never commits within its timeout", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      contexts[0]!.page.goto.mockImplementation(async () => {
        throw Object.assign(new Error("page.goto: Timeout 4000ms exceeded."), {
          name: "TimeoutError",
        });
      });

      const error = yield* broker
        .invoke<PreviewAutomationStatus>({
          scope,
          tabId,
          operation: "navigate",
          input: { url: "http://10.255.255.1/", timeoutMs: 4_000 },
        })
        .pipe(Effect.flip);

      expect(error).toMatchObject({ _tag: "PreviewAutomationTimeoutError", timeoutMs: 4_000 });
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("a tab the desktop does not draw is marked headless, so the desktop streams it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const manager = yield* Manager.PreviewManager;
      desktopRendersNext = true;
      const desktopTab = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "open",
        input: { reuseExistingTab: false, show: false },
      });
      const { sessions } = yield* manager.list({ threadId: scope.thread.threadId });
      const headlessOf = (id: string | null) =>
        sessions.find((session) => session.tabId === id)?.headless;

      expect(headlessOf(tabId)).toBe(true);
      expect(headlessOf(desktopTab.tabId)).toBeUndefined();
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect(
  "a headless tab warns about the missing desktop profile when a desktop is connected",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { broker, tabId, opened } = yield* ready;
        desktopRendersNext = true;
        const desktopTab = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          operation: "open",
          input: { reuseExistingTab: false, show: false },
        });
        const headlessTab = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          tabId,
          operation: "status",
          input: {},
        });

        expect(opened).toMatchObject({
          profileWarning: expect.stringContaining("no T3 Code window"),
          nativePresented: false,
          streamViewers: 0,
          revealRequested: false,
        });
        expect(headlessTab.profileWarning).toContain("no T3 Code window");
        expect(desktopTab.profileWarning).toBeUndefined();

        const events = yield* (yield* Manager.PreviewManager).subscribeEvents;
        contexts[0]!.page.emit("popup", makeContext().page);
        let event = yield* PubSub.take(events);
        while (event.type !== "opened") event = yield* PubSub.take(events);
        const popup = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          tabId: event.snapshot.tabId,
          operation: "status",
          input: {},
        });
        expect(popup.profileWarning).toContain("no T3 Code window");
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect("a server started without the desktop browser channel marks its tabs headless", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const manager = yield* Manager.PreviewManager;
      const { sessions } = yield* manager.list({ threadId: scope.thread.threadId });
      const status = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "status",
        input: {},
      });

      expect(sessions.find((session) => session.tabId === tabId)?.headless).toBe(true);
      expect(status.profileWarning).toBeUndefined();
    }),
  ).pipe(
    // A WSL-only desktop starts its backend without the browser fds.
    Effect.provide(
      ServerBrowser.layer.pipe(
        Layer.provide(DesktopChannel.layer),
        Layer.provideMerge(dependencies),
      ),
    ),
  ),
);

it.live.each([
  {
    method: "goto" as const,
    message: { type: "navigate", url: "http://localhost:5173/next" },
    handoff: "release",
  },
  { method: "goBack" as const, message: { type: "history", delta: -1 }, handoff: "release" },
  { method: "goForward" as const, message: { type: "history", delta: 1 }, handoff: "release" },
  { method: "reload" as const, message: { type: "reload" }, handoff: "release" },
  {
    method: "goto" as const,
    message: { type: "navigate", url: "http://localhost:5173/next" },
    handoff: "disconnect",
  },
])(
  "$handoff waits for viewer $method to commit before agent actions",
  ({ method, message, handoff }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { browser, broker, tabId } = yield* ready;
        const viewerScope = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(viewerScope, Exit.void));
        const viewer = yield* browser
          .attachViewer(viewerInput(tabId, true))
          .pipe(Effect.provideService(Scope.Scope, viewerScope));
        yield* viewer.input({ type: "takeControl" });
        yield* viewer.input({ type: "key", action: "down", key: "Shift", code: "ShiftLeft" });
        yield* viewer.input({ type: "mouse", action: "down", button: "left", x: 10, y: 20 });
        const started = Promise.withResolvers<void>();
        const committed = Promise.withResolvers<void>();
        const events: string[] = [];
        contexts[0]!.page[method].mockImplementationOnce(async () => {
          started.resolve();
          await committed.promise;
          events.push("navigation committed");
        });
        const navigate = yield* viewer.input(message).pipe(Effect.forkScoped);
        yield* Effect.promise(() => started.promise);
        const releasing = yield* (
          handoff === "disconnect"
            ? Scope.close(viewerScope, Exit.void)
            : viewer.input({ type: "releaseControl" })
        ).pipe(Effect.forkScoped);
        yield* Effect.addFinalizer(() => Effect.sync(() => committed.resolve()));
        // Drain runnable promise work while the navigation gate remains closed.
        yield* Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));
        const status = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          tabId,
          operation: "status",
          input: {},
        });
        expect(status.control?.owner).toBe("agent");
        const cdp = contexts[0]!.sessions[0]!;
        const send = cdp.send.getMockImplementation()!;
        cdp.send.mockImplementation(async (operation, input) => {
          if (operation === "Runtime.evaluate") events.push("agent acted");
          return send(operation, input);
        });
        const resumed = yield* broker
          .invoke({
            scope,
            tabId,
            operation: "evaluate",
            input: { expression: "resumed()" },
          })
          .pipe(Effect.forkScoped);
        yield* Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));
        expect(events).toEqual([]);
        committed.resolve();
        yield* Fiber.join(navigate);
        yield* Fiber.join(releasing);
        yield* Fiber.join(resumed);
        expect(events).toEqual(["navigation committed", "agent acted"]);
        const inputSession = contexts[0]!.sessions.at(-1)!;
        expect(inputSession.send).toHaveBeenCalledWith("Input.dispatchKeyEvent", {
          type: "keyUp",
          key: "Shift",
          code: "ShiftLeft",
        });
        expect(inputSession.send).toHaveBeenCalledWith("Input.dispatchMouseEvent", {
          type: "mouseReleased",
          button: "left",
          x: 10,
          y: 20,
          buttons: 0,
          clickCount: 1,
        });
        const calls = contexts[0]!.page[method].mock.calls;
        expect(calls[0]?.at(-1)).toMatchObject({ waitUntil: "commit", timeout: 15_000 });
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect.each([
  {
    method: "goto" as const,
    message: { type: "navigate", url: "http://10.255.255.1/" },
    abortEvent: "before",
  },
])("viewer $method Stop settles ($abortEvent, blank=$blank)", (testCase) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { method, message, abortEvent } = testCase;
      const blank = "blank" in testCase;
      const { browser, broker, tabId } = yield* ready;
      const manager = yield* Manager.PreviewManager;
      const events = yield* manager.subscribeEvents;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* viewer.input({ type: "takeControl" });
      const started = Promise.withResolvers<void>();
      const committed = Promise.withResolvers<void>();
      const page = contexts[0]!.page;
      page[method].mockImplementationOnce(() => {
        started.resolve();
        return committed.promise;
      });
      const navigation = yield* viewer.input(message).pipe(Effect.forkScoped);
      yield* Effect.promise(() => started.promise);
      const cdp = contexts[0]!.sessions.at(-1)!;
      const send = cdp.send.getMockImplementation()!;
      const request = {
        url: () => "https://example.com/pending",
        method: () => "GET",
        isNavigationRequest: () => true,
        frame: () => page,
        failure: () => ({ errorText: "net::ERR_ABORTED" }),
      };
      const typed = Promise.withResolvers<void>();
      let cancelled = false;
      cdp.send.mockImplementation(async (operation, input) => {
        if (operation === "Input.insertText") typed.resolve();
        if (operation === "Page.stopLoading") {
          cancelled = true;
          committed.reject(new Error("net::ERR_ABORTED"));
          if (abortEvent === "before") page.emit("requestfailed", request);
        }
        return send(operation, input);
      });
      const correction = yield* Effect.gen(function* () {
        if (!blank) yield* viewer.input({ type: "navigate", url: "http://localhost:5173/fixed" });
        yield* viewer.input({ type: "text", text: "hello" });
      }).pipe(Effect.forkScoped);
      yield* Effect.addFinalizer(() => Effect.sync(() => committed.resolve()));
      // The text reaches the page while the first navigation is still uncommitted.
      yield* Effect.promise(() => typed.promise);
      expect(page.goto).toHaveBeenLastCalledWith(
        blank ? "http://10.255.255.1/" : "http://localhost:5173/fixed",
        expect.objectContaining({ waitUntil: "commit" }),
      );
      expect(contexts[0]!.sessions.at(-1)!.send).toHaveBeenCalledWith("Input.insertText", {
        text: "hello",
      });
      page.emit("request", request);
      let loadingEvent = yield* PubSub.take(events);
      while (
        loadingEvent.type !== "navigated" ||
        loadingEvent.snapshot.navStatus._tag !== "Loading"
      ) {
        loadingEvent = yield* PubSub.take(events);
      }
      const reader = yield* browser.attachViewer(viewerInput(tabId, false));
      yield* reader.input({ type: "stopLoading" });
      expect(cancelled).toBe(false);
      if (abortEvent === "none" && !blank) committed.resolve();
      yield* viewer.input({ type: "stopLoading" });
      expect(cancelled).toBe(true);
      using timeout = vi.spyOn(globalThis, "setTimeout");
      if (abortEvent === "after") page.emit("requestfailed", request);
      expect(timeout).not.toHaveBeenCalledWith(expect.any(Function), 5_000);
      const status = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "status",
        input: {},
      });
      expect(status.loading).toBe(false);
      const expectedStatus = blank ? "Idle" : "Success";
      let settled = yield* PubSub.take(events);
      while (settled.type !== "navigated" || settled.snapshot.navStatus._tag !== expectedStatus) {
        settled = yield* PubSub.take(events);
      }
      if (blank) {
        const { sessions } = yield* manager.list({ threadId: scope.thread.threadId });
        expect(sessions.find((session) => session.tabId === tabId)?.navStatus).toEqual({
          _tag: "Idle",
        });
      }
      if (settled.snapshot.navStatus._tag === "Success")
        expect(settled.snapshot.navStatus.url).toBe("http://localhost:5173/fixed");
      expect(page[method]).toHaveBeenCalledTimes(method === "goto" && !blank ? 2 : 1);
      yield* viewer.input({ type: "releaseControl" });
      yield* Fiber.join(navigation);
      yield* Fiber.join(correction);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect.each([{ truncated: false }])(
  "saves a large recording as a binary download and removes its staged file (truncated: $truncated)",
  ({ truncated }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { broker, tabId } = yield* ready;
        const fs = yield* FileSystem.FileSystem;
        const bytes = 8 * 1024 * 1024;
        const payload = Buffer.alloc(bytes, 0x5a);
        let stagedPath: string | undefined;
        const download = Promise.withResolvers<{ saveAs: (path: string) => Promise<void> }>();
        const sandbox = NodeVM.createContext({
          __t3Recorder: {
            frame: async () => true,
            stop: async () => ({ mimeType: "video/webm", count: 1, bytes }),
            chunk: async () => {
              throw new Error("Large recording used Base64 export");
            },
            download: () =>
              download.resolve({
                saveAs: async (path) => {
                  stagedPath = path;
                  await NodeFSP.writeFile(path, truncated ? payload.subarray(1) : payload);
                },
              }),
          },
        });
        encoderPageOverride = {
          ...makeContext().page,
          evaluate: async (script: string | ((arg: unknown) => unknown), arg?: unknown) =>
            typeof script === "function"
              ? NodeVM.runInContext(`(${script.toString()})`, sandbox)(arg)
              : undefined,
          waitForEvent: () => download.promise,
        } as unknown as Page;

        yield* broker.invoke({ scope, tabId, operation: "recordingStart", input: {} });
        const stop = broker.invoke<{ path: string; sizeBytes: number }>({
          scope,
          tabId,
          operation: "recordingStop",
          input: {},
        });
        if (truncated) {
          expect(yield* stop.pipe(Effect.flip)).toMatchObject({
            _tag: "PreviewAutomationExecutionError",
          });
        } else {
          const artifact = yield* stop;
          expect(artifact.sizeBytes).toBe(bytes);
          expect(Buffer.from(yield* fs.readFile(artifact.path)).equals(payload)).toBe(true);
        }
        expect(stagedPath).toBeDefined();
        expect(yield* fs.exists(stagedPath!)).toBe(false);
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect.each([{ refreshFails: false, expected: "final frame" }])(
  "saves the last page state when stopping a recording ($refreshFails)",
  ({ refreshFails, expected }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { broker, tabId } = yield* ready;
        const fs = yield* FileSystem.FileSystem;
        yield* broker.invoke({ scope, tabId, operation: "recordingStart", input: {} });

        const cdp = contexts[0]!.sessions[0]!;
        const send = cdp.send.getMockImplementation()!;
        cdp.send.mockImplementation((method, input) => {
          if (method !== "Page.captureScreenshot") return send(method, input);
          return refreshFails
            ? Promise.reject(new Error("Page cannot capture a frame"))
            : Promise.resolve({ data: Buffer.from("final frame").toString("base64") });
        });
        const artifact = yield* broker.invoke<{ path: string }>({
          scope,
          tabId,
          operation: "recordingStop",
          input: {},
        });
        expect(yield* fs.readFileString(artifact.path)).toBe(expected);
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect("queued input expires but recording stop drains after navigation", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const page = contexts[0]!.page;
      const closed = Promise.withResolvers<void>();
      const encoder = {
        evaluate: vi
          .fn()
          .mockResolvedValueOnce(undefined)
          .mockResolvedValueOnce(true)
          .mockResolvedValueOnce(true)
          .mockResolvedValueOnce({ mimeType: "video/webm", count: 1, bytes: 5 })
          .mockResolvedValueOnce("ZnJhbWU="),
        close: vi.fn(async () => closed.resolve()),
      };
      const scratchPage = vi
        .spyOn(ServerBrowserContexts.ServerBrowserContexts.prototype, "scratchPage")
        .mockResolvedValue(encoder as unknown as Page);
      yield* Effect.addFinalizer(() => Effect.sync(() => scratchPage.mockRestore()));
      expect(
        yield* broker.invoke({ scope, tabId, operation: "recordingStart", input: {} }),
      ).toMatchObject({ recording: true });
      const session = contexts[0]!.sessions.at(-1)!;
      expect(session.send).toHaveBeenCalledWith("Page.startScreencast", expect.anything());

      // Keep the dispatch deadline live: interruption must also be checked at the native seam.
      using _dispatchClock = vi.spyOn(performance, "now").mockReturnValue(0);
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      yield* Effect.addFinalizer(() => Effect.sync(() => release.resolve()));
      page.goto.mockImplementationOnce(async () => {
        started.resolve();
        await release.promise;
      });
      const navigation = yield* broker
        .invoke({
          scope,
          tabId,
          operation: "navigate",
          input: { url: "https://example.test/pending" },
          timeoutMs: 5000,
        })
        .pipe(Effect.forkScoped);
      yield* Effect.promise(() => started.promise);
      const expiredInput = yield* broker
        .invoke<void>({
          scope,
          tabId,
          operation: "press",
          input: { key: "Enter" },
          timeoutMs: 1000,
        })
        .pipe(Effect.flip, Effect.forkScoped);
      const stop = yield* broker
        .invoke({
          scope,
          tabId,
          operation: "recordingStop",
          input: {},
          timeoutMs: 1000,
        })
        .pipe(Effect.flip, Effect.forkScoped);
      // Status marks delivery while navigation retains the serial action queue.
      yield* broker.invoke({ scope, tabId, operation: "status", input: {} });
      yield* TestClock.adjust(1000);
      expect(yield* Fiber.join(stop)).toMatchObject({ _tag: "PreviewAutomationTimeoutError" });
      expect(yield* Fiber.join(expiredInput)).toMatchObject({
        _tag: "PreviewAutomationTimeoutError",
      });
      expect(session.detach).not.toHaveBeenCalled();
      expect(encoder.close).not.toHaveBeenCalled();
      release.resolve();
      yield* Fiber.join(navigation);
      yield* Effect.promise(() => closed.promise);
      expect(session.detach).toHaveBeenCalled();
      expect(encoder.close).toHaveBeenCalledOnce();
      expect(page.keyboard.press).not.toHaveBeenCalled();
      yield* broker.invoke({ scope, tabId, operation: "press", input: { key: "Enter" } });
      expect(page.keyboard.press).toHaveBeenCalledExactlyOnceWith("Enter");
      const stopped = yield* broker
        .invoke<void>({ scope, tabId, operation: "recordingStop", input: {} })
        .pipe(Effect.flip);
      expect(stopped).toMatchObject({
        _tag: "PreviewAutomationExecutionError",
        cause: { _tag: "PreviewAutomationRecordingNotActiveError" },
      });
    }),
  ).pipe(Effect.provide(layer)),
);

it.live.each(
  [false, true].flatMap((native) =>
    [
      { method: "goto" as const, message: { type: "navigate", url: "http://10.255.255.1/" } },
      { method: "goBack" as const, message: { type: "history", delta: -1 } },
      { method: "goForward" as const, message: { type: "history", delta: 1 } },
      { method: "reload" as const, message: { type: "reload" } },
    ].map((navigation) => ({ ...navigation, native })),
  ),
)(
  "a viewer $method that never commits does not hold back the viewer's next input (native: $native)",
  ({ method, message, native }) =>
    Effect.scoped(
      Effect.gen(function* () {
        desktopRendersNext = native;
        const { browser, tabId } = yield* ready;
        const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
        yield* viewer.input({ type: "takeControl" });
        const context = native ? desktopConnections[0]!.context : contexts[0]!;
        const hung = Promise.withResolvers<void>();
        context.page[method].mockImplementationOnce(() => hung.promise);
        yield* Effect.addFinalizer(() => Effect.sync(() => hung.resolve()));
        yield* viewer.input(message);
        yield* viewer.input({ type: "navigate", url: "http://localhost:5173/fixed" });
        yield* viewer.input({ type: "text", text: "hello" });
        expect(context.page.goto).toHaveBeenLastCalledWith(
          "http://localhost:5173/fixed",
          expect.objectContaining({ waitUntil: "commit" }),
        );
        expect(context.sessions.at(-1)!.send).toHaveBeenCalledWith("Input.insertText", {
          text: "hello",
        });
        if (native) {
          // Viewer navigation keeps the existing native lease until the viewer disconnects.
          expect(surfaceCalls.map((call) => call.action)).toEqual([
            "acquire",
            "release",
            "acquire",
          ]);
          expect(releasedDesktopTabs).toEqual([]);
        }
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect("enforces provider ownership and explicit targets when a session has multiple tabs", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const foreign = yield* broker
        .invoke<void>({
          scope: asSession("agent-b"),
          tabId,
          operation: "navigate",
          input: { url: "http://localhost:5173/foreign" },
        })
        .pipe(Effect.flip);
      expect(foreign).toMatchObject({
        _tag: "PreviewAutomationControlInterruptedError",
        reason: "agentMismatch",
      });
      expect(contexts[0]!.page.goto).not.toHaveBeenCalledWith(
        "http://localhost:5173/foreign",
        expect.anything(),
      );
      yield* broker.invoke<PreviewAutomationSnapshot>({
        scope: asSession("agent-b"),
        tabId,
        operation: "snapshot",
        input: {},
      });
      const foreignEvaluate = yield* broker
        .invoke<void>({
          scope: asSession("agent-b"),
          tabId,
          operation: "evaluate",
          input: { expression: "read()" },
        })
        .pipe(Effect.flip);
      expect(foreignEvaluate).toMatchObject({
        _tag: "PreviewAutomationControlInterruptedError",
        reason: "agentMismatch",
      });
      yield* broker.invoke({
        scope,
        operation: "open",
        input: { reuseExistingTab: false, show: false },
      });
      const ambiguous = yield* broker
        .invoke<void>({ scope, operation: "evaluate", input: { expression: "ambiguous()" } })
        .pipe(Effect.flip);
      expect(ambiguous).toMatchObject({
        _tag: "PreviewAutomationControlInterruptedError",
        reason: "tabRequired",
      });
      const ambiguousStop = yield* broker
        .invoke<void>({ scope, operation: "recordingStop", input: {} })
        .pipe(Effect.flip);
      expect(ambiguousStop).toMatchObject({
        _tag: "PreviewAutomationControlInterruptedError",
        reason: "tabRequired",
      });
      const explicitStop = yield* broker
        .invoke<void>({ scope, tabId, operation: "recordingStop", input: {} })
        .pipe(Effect.flip);
      expect(explicitStop).toMatchObject({
        _tag: "PreviewAutomationExecutionError",
        cause: { _tag: "PreviewAutomationRecordingNotActiveError" },
      });
      const result = yield* broker.invoke({
        scope,
        tabId,
        operation: "evaluate",
        input: { expression: "owned()" },
      });
      expect(result).toBe("evaluated");
      expect(contexts).toHaveLength(2);

      const manager = yield* Manager.PreviewManager;
      const unclaimed = yield* manager.open({
        threadId: scope.thread.threadId,
        runtime: "server",
      });
      const closeUnclaimed = yield* broker
        .invoke<void>({
          scope,
          tabId: PreviewTabId.make(unclaimed.tabId),
          operation: "close",
          input: {},
        })
        .pipe(Effect.flip);
      expect(closeUnclaimed).toMatchObject({
        _tag: "PreviewAutomationControlInterruptedError",
        reason: "unclaimedTab",
      });
      expect(closeUnclaimed.message).toBe(
        "This tab has no agent owner. Ask the user to close it in the browser panel.",
      );
      expect((yield* manager.list({ threadId: scope.thread.threadId })).sessions).toContainEqual(
        expect.objectContaining({ tabId: unclaimed.tabId }),
      );
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("drops duplicate screencast frames while still acking Chromium", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, false));
      const session = contexts[0]!.sessions.at(-1)!;
      yield* Stream.fromQueue(viewer.output).pipe(
        Stream.filter((item) => item._tag === "frame"),
        Stream.runHead,
      );
      yield* Queue.clear(viewer.output);
      session.send.mockClear();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));

      const frameA = Buffer.from("frame-A").toString("base64");
      const frameB = Buffer.from("frame-B").toString("base64");
      session.emit("Page.screencastFrame", { data: frameA, sessionId: 1, metadata: {} });
      session.emit("Page.screencastFrame", { data: frameA, sessionId: 2, metadata: {} });
      session.emit("Page.screencastFrame", { data: frameB, sessionId: 3, metadata: {} });

      const delivered = (yield* Queue.takeAll(viewer.output)).filter(
        (item) => item._tag === "frame",
      );
      expect(delivered.map((item) => item.data.toString())).toEqual(["frame-A", "frame-B"]);
      for (const item of delivered) yield* Effect.forkScoped(item.ack);
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(100));
      const ackedIds = session.send.mock.calls
        .filter(([method]) => method === "Page.screencastFrameAck")
        .map(([, payload]) => (payload as { sessionId: number }).sessionId);
      expect(ackedIds.toSorted((a, b) => a - b)).toEqual([1, 2, 3]);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("sends a settle still when a duplicate frame overlaps an in-flight frame", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, false));
      const session = contexts[0]!.sessions.at(-1)!;
      yield* Stream.fromQueue(viewer.output).pipe(
        Stream.filter((item) => item._tag === "frame"),
        Stream.runHead,
      );
      yield* Queue.clear(viewer.output);
      session.send.mockClear();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));

      // Frame 1 stays unacked, so Chromium may drop the changed frame after the duplicate.
      const green = Buffer.from("green").toString("base64");
      session.emit("Page.screencastFrame", { data: green, sessionId: 1, metadata: {} });
      session.emit("Page.screencastFrame", { data: green, sessionId: 2, metadata: {} });
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(205));

      expect(session.send.mock.calls.some(([method]) => method === "Page.captureScreenshot")).toBe(
        true,
      );
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("caps oversized viewer stills to the viewer's negotiated bounds without clip scale", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const oversized = makeJpeg(2560, 1600);
      const shrunk = makeJpeg(1280, 800);
      const context = contexts[0]!;
      const originalNewCdp = context.newCDPSession.bind(context);
      let viewerCdp: ReturnType<typeof makeSession> | undefined;
      context.newCDPSession = async (target) => {
        const cdp = await originalNewCdp(target);
        viewerCdp = cdp;
        const baseSend = cdp.send.getMockImplementation()!;
        cdp.send.mockImplementation(async (method, input) => {
          if (
            method === "Page.captureScreenshot" &&
            (input as { format?: string })?.format === "jpeg"
          ) {
            return { data: oversized };
          }
          if (method === "Runtime.callFunctionOn") {
            return { result: { value: shrunk } };
          }
          return baseSend(method, input);
        });
        return cdp;
      };

      const viewer = yield* browser.attachViewer({
        ...viewerInput(tabId, false),
        maxWidth: 1280,
        maxHeight: 800,
        quality: 70,
      });
      const frame = yield* Stream.fromQueue(viewer.output).pipe(
        Stream.filter((item) => item._tag === "frame"),
        Stream.runHead,
      );
      expect(Option.isSome(frame)).toBe(true);
      if (Option.isSome(frame)) {
        expect(Buffer.from(frame.value.data).equals(Buffer.from(shrunk, "base64"))).toBe(true);
      }
      expect(viewerCdp).toBeDefined();
      const captureCall = viewerCdp!.send.mock.calls.find(
        ([method]) => method === "Page.captureScreenshot",
      );
      expect(captureCall?.[1]).not.toHaveProperty("clip");
      expect(viewerCdp!.send).toHaveBeenCalledWith(
        "Runtime.callFunctionOn",
        expect.objectContaining({
          arguments: [
            { value: oversized },
            { value: "image/jpeg" },
            { value: 1280 },
            { value: 800 },
            { value: 0.7 },
          ],
        }),
      );
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect(
  "downscales sustained non-scroll high-FPS motion and restores crisp quality on settle",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { browser, tabId } = yield* ready;
        const viewer = yield* browser.attachViewer(viewerInput(tabId, false));
        const session = contexts[0]!.sessions.at(-1)!;
        yield* Stream.fromQueue(viewer.output).pipe(
          Stream.filter((item) => item._tag === "frame"),
          Stream.runHead,
        );
        session.send.mockClear();
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
        yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));

        for (const sessionId of [1, 2, 3, 4]) {
          session.emit("Page.screencastFrame", {
            data: Buffer.from(`anim-${sessionId}`).toString("base64"),
            sessionId,
            metadata: {},
          });
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(33));
        }

        const screencastCalls = () =>
          session.send.mock.calls
            .filter(([method]) => method === "Page.startScreencast")
            .map(([, params]) => params);
        expect(screencastCalls()).toContainEqual({
          format: "jpeg",
          quality: 50,
          maxWidth: 640,
          maxHeight: 400,
        });

        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(205));
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(1));
        expect(screencastCalls().at(-1)).toEqual({
          format: "jpeg",
          quality: 70,
          maxWidth: 1280,
          maxHeight: 800,
        });
        expect(
          session.send.mock.calls.some(([method]) => method === "Page.captureScreenshot"),
        ).toBe(true);
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect("pushes a crisp still when motion exits on slowdown and the page goes idle", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, false));
      const session = contexts[0]!.sessions.at(-1)!;
      yield* Stream.fromQueue(viewer.output).pipe(
        Stream.filter((item) => item._tag === "frame"),
        Stream.runHead,
      );
      yield* Queue.clear(viewer.output);
      session.send.mockClear();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));

      const emitAndAck = Effect.fnUntraced(function* (sessionId: number, advanceMs: number) {
        session.emit("Page.screencastFrame", {
          data: Buffer.from(`slowdown-${sessionId}`).toString("base64"),
          sessionId,
          metadata: {},
        });
        const item = yield* Stream.fromQueue(viewer.output).pipe(
          Stream.filter((entry) => entry._tag === "frame"),
          Stream.runHead,
        );
        if (Option.isSome(item)) yield* Effect.forkScoped(item.value.ack);
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(advanceMs));
      });

      // Enter downscaled motion with zero frames in flight so mayHaveDropped stays false.
      yield* emitAndAck(1, 35);
      yield* emitAndAck(2, 35);
      yield* emitAndAck(3, 190);
      yield* emitAndAck(4, 190);
      const screencastCalls = () =>
        session.send.mock.calls
          .filter(([method]) => method === "Page.startScreencast")
          .map(([, params]) => params);
      expect(screencastCalls()).toContainEqual({
        format: "jpeg",
        quality: 50,
        maxWidth: 640,
        maxHeight: 400,
      });

      // Frame 5 arrives as motion slows (<= 2 frames in window), restoring scale=1 while still delivering a 0.5x frame.
      yield* emitAndAck(5, 1);
      expect(screencastCalls().at(-1)).toEqual({
        format: "jpeg",
        quality: 70,
        maxWidth: 1280,
        maxHeight: 800,
      });
      expect(session.send.mock.calls.some(([method]) => method === "Page.captureScreenshot")).toBe(
        false,
      );

      // Page goes idle after frame 5: settle must still capture a crisp still.
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(205));
      expect(session.send.mock.calls.some(([method]) => method === "Page.captureScreenshot")).toBe(
        true,
      );
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("falls back to the unshrunk still when isolated-world shrinking stalls", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const oversized = makeJpeg(2560, 1600);
      const context = contexts[0]!;
      const originalNewCdp = context.newCDPSession.bind(context);
      context.newCDPSession = async (target) => {
        const cdp = await originalNewCdp(target);
        const baseSend = cdp.send.getMockImplementation()!;
        cdp.send.mockImplementation(async (method, input) => {
          if (
            method === "Page.captureScreenshot" &&
            (input as { format?: string })?.format === "jpeg"
          ) {
            return { data: oversized };
          }
          if (method === "Runtime.callFunctionOn") {
            return await new Promise<never>(() => {});
          }
          return baseSend(method, input);
        });
        return cdp;
      };

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));

      const viewer = yield* browser.attachViewer({
        ...viewerInput(tabId, false),
        maxWidth: 1280,
        maxHeight: 800,
        quality: 70,
      });
      const frameFiber = yield* Stream.fromQueue(viewer.output).pipe(
        Stream.filter((item) => item._tag === "frame"),
        Stream.runHead,
        Effect.forkScoped,
      );
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(1));
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(505));
      const frame = yield* Fiber.join(frameFiber);
      expect(Option.isSome(frame)).toBe(true);
      if (Option.isSome(frame)) {
        expect(Buffer.from(frame.value.data).equals(Buffer.from(oversized, "base64"))).toBe(true);
      }
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("skips isolated-world still shrinking while a JavaScript dialog is open", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const oversized = makeJpeg(2560, 1600);
      const context = contexts[0]!;
      context.page.emit("dialog", {
        type: () => "alert",
        message: () => "blocked",
        defaultValue: () => "",
        accept: vi.fn(async () => {}),
        dismiss: vi.fn(async () => {}),
      });
      const originalNewCdp = context.newCDPSession.bind(context);
      let viewerCdp: ReturnType<typeof makeSession> | undefined;
      context.newCDPSession = async (target) => {
        const cdp = await originalNewCdp(target);
        viewerCdp = cdp;
        const baseSend = cdp.send.getMockImplementation()!;
        cdp.send.mockImplementation(async (method, input) => {
          if (
            method === "Page.captureScreenshot" &&
            (input as { format?: string })?.format === "jpeg"
          ) {
            return { data: oversized };
          }
          if (method === "Runtime.callFunctionOn") {
            return await new Promise<never>(() => {});
          }
          return baseSend(method, input);
        });
        return cdp;
      };

      const viewer = yield* browser.attachViewer({
        ...viewerInput(tabId, false),
        maxWidth: 1280,
        maxHeight: 800,
        quality: 70,
      });
      const frame = yield* Stream.fromQueue(viewer.output).pipe(
        Stream.filter((item) => item._tag === "frame"),
        Stream.runHead,
      );
      expect(Option.isSome(frame)).toBe(true);
      if (Option.isSome(frame)) {
        expect(Buffer.from(frame.value.data).equals(Buffer.from(oversized, "base64"))).toBe(true);
      }
      expect(
        viewerCdp?.send.mock.calls.some(([method]) => method === "Runtime.callFunctionOn"),
      ).toBe(false);
    }),
  ).pipe(Effect.provide(layer)),
);
it.effect(
  "bounds still shrink wait to the remaining viewer deadline so a slow capture is not dropped",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { browser, tabId } = yield* ready;
        const oversized = makeJpeg(2560, 1600);
        const captureEntered = Promise.withResolvers<void>();
        const finishCapture = Promise.withResolvers<void>();
        yield* Effect.addFinalizer(() => Effect.sync(() => finishCapture.resolve()));
        const context = contexts[0]!;
        const originalNewCdp = context.newCDPSession.bind(context);
        context.newCDPSession = async (target) => {
          const cdp = await originalNewCdp(target);
          const baseSend = cdp.send.getMockImplementation()!;
          cdp.send.mockImplementation(async (method, input) => {
            if (
              method === "Page.captureScreenshot" &&
              (input as { format?: string })?.format === "jpeg"
            ) {
              captureEntered.resolve();
              await finishCapture.promise;
              return { data: oversized };
            }
            if (method === "Runtime.callFunctionOn") {
              return await new Promise<never>(() => {});
            }
            return baseSend(method, input);
          });
          return cdp;
        };

        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
        vi.setSystemTime(100_000);
        yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));

        const viewer = yield* browser.attachViewer({
          ...viewerInput(tabId, false),
          maxWidth: 1280,
          maxHeight: 800,
          quality: 70,
        });
        const frameFiber = yield* Stream.fromQueue(viewer.output).pipe(
          Stream.filter((item) => item._tag === "frame"),
          Stream.runHead,
          Effect.forkScoped,
        );
        yield* Effect.promise(() => captureEntered.promise);
        // Capture completes at 1700ms; only 300ms remain before the 2000ms viewer deadline.
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(1_700));
        // A backward wall-clock step must not inflate the remaining monotonic shrink budget.
        vi.setSystemTime(95_000);
        finishCapture.resolve();
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(299));
        expect(frameFiber.pollUnsafe()).toBeUndefined();
        // At 2000ms the shrink fallback resolves with the original JPEG instead of dropping the frame.
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(1));
        const frame = yield* Fiber.join(frameFiber);
        expect(Option.isSome(frame)).toBe(true);
        if (Option.isSome(frame)) {
          expect(Buffer.from(frame.value.data).equals(Buffer.from(oversized, "base64"))).toBe(true);
        }
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect("discards a stale initial still that finishes after a newer live screencast frame", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, broker, tabId } = yield* ready;
      const oversized = makeJpeg(2560, 1600);
      const staleStill = makeJpeg(1280, 800);
      const liveFrame = Buffer.from("newer-live-frame").toString("base64");
      const shrinkEntered = Promise.withResolvers<void>();
      const finishShrink = Promise.withResolvers<{ result: { value: string } }>();
      const stillCaptureCompleted = yield* Deferred.make<void>();
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => finishShrink.resolve({ result: { value: staleStill } })),
      );
      const originalCaptureViewport = ServerBrowserPage.captureViewport;
      const captureSpy = vi
        .spyOn(ServerBrowserPage, "captureViewport")
        .mockImplementation((...args) => {
          const promise = originalCaptureViewport(...args);
          if (args[1].format === "jpeg") {
            return promise.finally(() => {
              Deferred.doneUnsafe(stillCaptureCompleted, Exit.void);
            });
          }
          return promise;
        });
      yield* Effect.addFinalizer(() => Effect.sync(() => captureSpy.mockRestore()));
      const context = contexts[0]!;
      const originalNewCdp = context.newCDPSession.bind(context);
      let viewerCdp: ReturnType<typeof makeSession> | undefined;
      context.newCDPSession = async (target) => {
        const cdp = await originalNewCdp(target);
        viewerCdp = cdp;
        const baseSend = cdp.send.getMockImplementation()!;
        cdp.send.mockImplementation(async (method, input) => {
          if (
            method === "Page.captureScreenshot" &&
            (input as { format?: string })?.format === "jpeg"
          ) {
            return { data: oversized };
          }
          if (method === "Runtime.callFunctionOn") {
            shrinkEntered.resolve();
            return await finishShrink.promise;
          }
          return baseSend(method, input);
        });
        return cdp;
      };

      const viewer = yield* browser.attachViewer({
        ...viewerInput(tabId, false),
        maxWidth: 1280,
        maxHeight: 800,
        quality: 70,
      });
      yield* Effect.promise(() => shrinkEntered.promise);

      viewerCdp!.emit("Page.screencastFrame", { data: liveFrame, sessionId: 1, metadata: {} });
      const firstFrame = yield* Stream.fromQueue(viewer.output).pipe(
        Stream.filter((item) => item._tag === "frame"),
        Stream.runHead,
      );
      expect(Option.isSome(firstFrame)).toBe(true);
      if (Option.isSome(firstFrame)) {
        expect(firstFrame.value.data.toString()).toBe("newer-live-frame");
      }

      // Let the older still finish shrinking, then wait for its capture path and the tab capture
      // lock to drain before inspecting the queue.
      finishShrink.resolve({ result: { value: staleStill } });
      yield* Deferred.await(stillCaptureCompleted);
      yield* broker.invoke({ scope, tabId, operation: "snapshot", input: {} });
      const extraFrames = (yield* Queue.clear(viewer.output)).filter(
        (item) => item._tag === "frame",
      );
      expect(extraFrames).toEqual([]);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect.each(["offer-failure", "compaction"] as const)(
  "recovers with a current still when the first live frame is dropped during initial still capture (%s)",
  (dropMode) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { browser, tabId } = yield* ready;
        const oversized = makeJpeg(2560, 1600);
        const staleStill = makeJpeg(1280, 800);
        const recoveredStill = makeJpeg(1278, 800);
        const liveFrame = Buffer.from("dropped-first-live-frame").toString("base64");
        const shrinkEntered = Promise.withResolvers<void>();
        const finishShrink = Promise.withResolvers<{ result: { value: string } }>();
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => finishShrink.resolve({ result: { value: staleStill } })),
        );
        let captures = 0;
        const context = contexts[0]!;
        const originalNewCdp = context.newCDPSession.bind(context);
        let viewerCdp: ReturnType<typeof makeSession> | undefined;
        context.newCDPSession = async (target) => {
          const cdp = await originalNewCdp(target);
          viewerCdp = cdp;
          const baseSend = cdp.send.getMockImplementation()!;
          cdp.send.mockImplementation(async (method, input) => {
            if (
              method === "Page.captureScreenshot" &&
              (input as { format?: string })?.format === "jpeg"
            ) {
              captures += 1;
              return { data: captures === 1 ? oversized : recoveredStill };
            }
            if (method === "Runtime.callFunctionOn") {
              shrinkEntered.resolve();
              return await finishShrink.promise;
            }
            return baseSend(method, input);
          });
          return cdp;
        };

        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
        yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));

        const viewer = yield* browser.attachViewer({
          ...viewerInput(tabId, true),
          maxWidth: 1280,
          maxHeight: 800,
          quality: 70,
        });
        yield* Effect.promise(() => shrinkEntered.promise);
        yield* Queue.clear(viewer.output);
        const output = viewer.output as Queue.Queue<ServerBrowser.ServerBrowserViewerOutput>;

        if (dropMode === "offer-failure") {
          let idx = 0;
          while (Queue.offerUnsafe(output, { _tag: "clipboard", text: `fill-${idx}` })) idx += 1;
          viewerCdp!.emit("Page.screencastFrame", { data: liveFrame, sessionId: 1, metadata: {} });
          const drained = (yield* Queue.clear(viewer.output)).filter(
            (item) => item._tag === "frame",
          );
          expect(drained).toEqual([]);
        } else {
          viewerCdp!.emit("Page.screencastFrame", { data: liveFrame, sessionId: 1, metadata: {} });
          let idx = 0;
          while (Queue.offerUnsafe(output, { _tag: "clipboard", text: `fill-${idx}` })) idx += 1;
          // Trigger synchronous queue compaction on the full backlog, dropping the queued live frame.
          yield* viewer.input({ type: "takeControl" });
          const drained = (yield* Queue.clear(viewer.output)).filter(
            (item) => item._tag === "frame",
          );
          expect(drained).toEqual([]);
        }

        // The stale initial still finishes and is discarded; settle must deliver a recovery still.
        finishShrink.resolve({ result: { value: staleStill } });
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(205));
        const recovered = yield* Stream.fromQueue(viewer.output).pipe(
          Stream.filter((item) => item._tag === "frame"),
          Stream.runHead,
        );
        expect(captures).toBe(2);
        expect(Option.isSome(recovered)).toBe(true);
        if (Option.isSome(recovered)) {
          expect(
            Buffer.from(recovered.value.data).equals(Buffer.from(recoveredStill, "base64")),
          ).toBe(true);
        }
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect(
  "pauses screencast frames while keeping an idle headless agent tab protected from idle sweep",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
        yield* Effect.addFinalizer(() => Effect.sync(() => now.mockRestore()));
        const { browser, broker, tabId } = yield* ready;
        const viewerScope = yield* Scope.fork(yield* Effect.scope);
        const viewer = yield* browser
          .attachViewer({ ...viewerInput(tabId, false), paused: true })
          .pipe(Scope.provide(viewerScope));
        const viewerCdp = contexts[0]!.sessions.at(-1)!;
        expect(viewerCdp.send).not.toHaveBeenCalledWith("Page.startScreencast", expect.anything());
        expect((yield* Queue.clear(viewer.output)).filter((item) => item._tag === "frame")).toEqual(
          [],
        );

        // Late CDP screencast frames while paused are acked without queueing frames to the viewer.
        viewerCdp.emit("Page.screencastFrame", {
          data: Buffer.from("paused-frame").toString("base64"),
          sessionId: 1,
          metadata: {},
        });
        expect(viewerCdp.send).toHaveBeenCalledWith("Page.screencastFrameAck", { sessionId: 1 });
        expect((yield* Queue.clear(viewer.output)).filter((item) => item._tag === "frame")).toEqual(
          [],
        );

        // Snapshots must not resume screencast for a paused viewer.
        yield* broker.invoke({ scope, tabId, operation: "snapshot", input: {} });
        expect(viewerCdp.send).not.toHaveBeenCalledWith("Page.startScreencast", expect.anything());

        // Even well past the 30-minute idle cutoff, the paused viewer protects the headless tab.
        now.mockReturnValue(31 * 60 * 1000 + 1_000);
        yield* TestClock.adjust("2 minutes");
        const alive = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          tabId,
          operation: "status",
          input: {},
        });
        expect(alive.available).toBe(true);
        expect(alive.tabId).toBe(tabId);

        // Resuming restarts screencast and delivers a fresh still frame.
        yield* viewer.setPaused(false);
        expect(viewerCdp.send).toHaveBeenCalledWith("Page.startScreencast", expect.anything());
        const resumedFrame = yield* Stream.fromQueue(viewer.output).pipe(
          Stream.filter((item) => item._tag === "frame"),
          Stream.runHead,
        );
        expect(Option.isSome(resumedFrame)).toBe(true);

        // Pausing again stops screencast and suppresses subsequent frames.
        viewerCdp.send.mockClear();
        yield* viewer.setPaused(true);
        expect(viewerCdp.send).toHaveBeenCalledWith("Page.stopScreencast");
        viewerCdp.emit("Page.screencastFrame", {
          data: Buffer.from("paused-again").toString("base64"),
          sessionId: 2,
          metadata: {},
        });
        expect((yield* Queue.clear(viewer.output)).filter((item) => item._tag === "frame")).toEqual(
          [],
        );

        // Once the viewer actually detaches, the next idle sweep drops the idle headless tab.
        yield* Scope.close(viewerScope, Exit.void);
        now.mockReturnValue(62 * 60 * 1000 + 1_000);
        yield* TestClock.adjust("2 minutes");
        expect(
          yield* browser.attachViewer(viewerInput(tabId, false)).pipe(Effect.flip),
        ).toMatchObject({ _tag: "ServerBrowserTabNotFoundError" });
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect(
  "pausing a controlling viewer releases held keys and mouse buttons in order while keeping control",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { browser, broker, tabId } = yield* ready;
        const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
        yield* viewer.input({ type: "takeControl" });
        yield* viewer.input({ type: "resize", width: 1000, height: 700 });
        yield* Queue.clear(viewer.output);

        const session = contexts[0]!.sessions.at(-1)!;
        const send = session.send.getMockImplementation()!;
        const started = Promise.withResolvers<void>();
        const finish = Promise.withResolvers<void>();
        yield* Effect.addFinalizer(() => Effect.sync(() => finish.resolve()));
        session.send.mockClear();
        let holdFirstMove = true;
        session.send.mockImplementation(async (method, input) => {
          if (
            holdFirstMove &&
            method === "Input.dispatchMouseEvent" &&
            (input as { type?: string } | undefined)?.type === "mouseMoved"
          ) {
            holdFirstMove = false;
            started.resolve();
            await finish.promise;
          }
          return send(method, input);
        });

        const running = yield* viewer
          .input({ type: "mouse", action: "move", x: 10, y: 20, button: "none", buttons: 0 })
          .pipe(Effect.forkScoped({ startImmediately: true }));
        yield* Effect.promise(() => started.promise);

        const mouseDown = yield* viewer
          .input({ type: "mouse", action: "down", x: 40, y: 50, button: "left", buttons: 1 })
          .pipe(Effect.forkScoped({ startImmediately: true }));
        const keyDown = yield* viewer
          .input({ type: "key", action: "down", key: "Shift", code: "ShiftLeft" })
          .pipe(Effect.forkScoped({ startImmediately: true }));
        const pausing = yield* viewer
          .setPaused(true)
          .pipe(Effect.forkScoped({ startImmediately: true }));

        finish.resolve();
        yield* Effect.forEach([running, mouseDown, keyDown, pausing], Fiber.join);

        const dispatched = session.send.mock.calls.flatMap(([method, input]) =>
          method.startsWith("Input.") ? [input] : [],
        );
        expect(dispatched).toEqual([
          expect.objectContaining({ type: "mouseMoved", x: 10, y: 20 }),
          expect.objectContaining({
            type: "mousePressed",
            button: "left",
            x: 40,
            y: 50,
            buttons: 1,
          }),
          expect.objectContaining({ type: "rawKeyDown", key: "Shift", code: "ShiftLeft" }),
          { type: "keyUp", key: "Shift", code: "ShiftLeft" },
          {
            type: "mouseReleased",
            button: "left",
            x: 40,
            y: 50,
            buttons: 0,
            clickCount: 1,
          },
        ]);
        expect(session.send).toHaveBeenCalledWith("Page.stopScreencast");

        // Pausing keeps the viewer attached and preserves its control ownership.
        const controlEvents = (yield* Queue.clear(viewer.output)).filter(
          (item) => item._tag === "control",
        );
        expect(controlEvents).toEqual([]);
        const blocked = yield* broker
          .invoke<void>({ scope, tabId, operation: "press", input: { key: "Enter" } })
          .pipe(Effect.flip);
        expect(blocked).toMatchObject({
          _tag: "PreviewAutomationControlInterruptedError",
          reason: "humanControl",
        });

        // Resuming keeps control and requested viewport size; pausing after explicit release is idempotent.
        yield* viewer.setPaused(false);
        yield* viewer.input({
          type: "viewport",
          setting: { _tag: "freeform", width: 390, height: 844 },
        });
        yield* viewer.input({ type: "viewport", setting: { _tag: "fill" } });
        expect(contexts[0]!.page.viewportSize()).toEqual({ width: 1000, height: 700 });

        yield* viewer.input({ type: "key", action: "down", key: "Control", code: "ControlLeft" });
        yield* viewer.input({ type: "key", action: "up", key: "Control", code: "ControlLeft" });
        yield* viewer.input({
          type: "mouse",
          action: "down",
          x: 60,
          y: 70,
          button: "right",
          buttons: 2,
        });
        yield* viewer.input({
          type: "mouse",
          action: "up",
          x: 60,
          y: 70,
          button: "right",
          buttons: 0,
        });

        session.send.mockClear();
        yield* viewer.setPaused(true);
        expect(session.send.mock.calls.filter(([method]) => method.startsWith("Input."))).toEqual(
          [],
        );

        // Releasing control later must not re-emit already released keys or buttons.
        yield* viewer.input({ type: "releaseControl" });
        expect(session.send.mock.calls.filter(([method]) => method.startsWith("Input."))).toEqual(
          [],
        );
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect.each(["before-settle", "after-settle"] as const)(
  "discards a stale settle still after a newer live frame and requests a fresh crisp still (%s)",
  (completionTiming) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { browser, tabId } = yield* ready;
        const oversized1 = makeJpeg(2560, 1600);
        const oversized2 = makeJpeg(2560, 1602);
        const staleCrisp = makeJpeg(1280, 800);
        const freshCrisp = makeJpeg(1280, 801);
        const firstShrinkEntered = Promise.withResolvers<void>();
        const finishFirstShrink = Promise.withResolvers<{ result: { value: string } }>();
        const firstCaptureCompleted = yield* Deferred.make<void>();
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => finishFirstShrink.resolve({ result: { value: staleCrisp } })),
        );
        let settleCaptures = 0;
        let interceptSettle = false;
        const originalCaptureViewport = ServerBrowserPage.captureViewport;
        const captureSpy = vi
          .spyOn(ServerBrowserPage, "captureViewport")
          .mockImplementation((...args) => {
            const promise = originalCaptureViewport(...args);
            if (interceptSettle && settleCaptures === 1) {
              return promise.finally(() => {
                Deferred.doneUnsafe(firstCaptureCompleted, Exit.void);
              });
            }
            return promise;
          });
        yield* Effect.addFinalizer(() => Effect.sync(() => captureSpy.mockRestore()));
        const context = contexts[0]!;
        const originalNewCdp = context.newCDPSession.bind(context);
        let viewerCdp: ReturnType<typeof makeSession> | undefined;
        context.newCDPSession = async (target) => {
          const cdp = await originalNewCdp(target);
          viewerCdp = cdp;
          const baseSend = cdp.send.getMockImplementation()!;
          cdp.send.mockImplementation(async (method, input) => {
            if (
              interceptSettle &&
              method === "Page.captureScreenshot" &&
              (input as { format?: string })?.format === "jpeg"
            ) {
              settleCaptures += 1;
              return { data: settleCaptures === 1 ? oversized1 : oversized2 };
            }
            if (interceptSettle && method === "Runtime.callFunctionOn") {
              if (settleCaptures === 1) {
                firstShrinkEntered.resolve();
                return await finishFirstShrink.promise;
              }
              return { result: { value: freshCrisp } };
            }
            return baseSend(method, input);
          });
          return cdp;
        };

        const viewer = yield* browser.attachViewer({
          ...viewerInput(tabId, false),
          maxWidth: 1280,
          maxHeight: 800,
          quality: 70,
        });
        yield* Stream.fromQueue(viewer.output).pipe(
          Stream.filter((item) => item._tag === "frame"),
          Stream.runHead,
        );
        yield* Queue.clear(viewer.output);
        interceptSettle = true;

        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
        yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));

        const emitAndAck = Effect.fnUntraced(function* (id: number, label: string) {
          viewerCdp!.emit("Page.screencastFrame", {
            data: Buffer.from(label).toString("base64"),
            sessionId: id,
            metadata: {},
          });
          const item = yield* Stream.fromQueue(viewer.output).pipe(
            Stream.filter((entry) => entry._tag === "frame"),
            Stream.runHead,
          );
          if (Option.isSome(item)) yield* Effect.forkScoped(item.value.ack);
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(40));
          return item;
        });

        // 4 rapid frames enter motion mode so settle will capture a crisp still.
        for (let id = 1; id <= 4; id += 1) {
          yield* emitAndAck(id, `motion-${id}`);
        }
        // Settle timer fires and begins the first crisp-recovery capture (blocked in shrink).
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(205));
        yield* Effect.promise(() => firstShrinkEntered.promise);
        expect(settleCaptures).toBe(1);

        // A newer live frame arrives while the settle still is still shrinking.
        const newerLive = yield* emitAndAck(5, "newer-live-after-settle");
        expect(Option.isSome(newerLive)).toBe(true);

        if (completionTiming === "after-settle") {
          // Settle timer after newerLive fires early while the stale capture is still running.
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(205));
          expect(settleCaptures).toBe(1);
        }

        // The older settle still completes now and must be discarded (not overwrite newerLive).
        finishFirstShrink.resolve({ result: { value: staleCrisp } });
        yield* Deferred.await(firstCaptureCompleted);

        if (completionTiming === "before-settle") {
          expect(settleCaptures).toBe(1);
          // Once the settle window after newerLive elapses, a fresh crisp still is captured and pushed.
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(205));
        }

        const recovered = yield* Stream.fromQueue(viewer.output).pipe(
          Stream.filter((item) => item._tag === "frame"),
          Stream.runHead,
        );
        expect(settleCaptures).toBe(2);
        expect(Option.isSome(recovered)).toBe(true);
        if (Option.isSome(recovered)) {
          expect(Buffer.from(recovered.value.data).equals(Buffer.from(freshCrisp, "base64"))).toBe(
            true,
          );
        }
      }),
    ).pipe(Effect.provide(layer)),
);
it.effect(
  "discards an in-flight settle still when a duplicate live frame arrives before capture finishes",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { browser, broker, tabId } = yield* ready;
        const firstLive = makeJpeg(1276, 800);
        const queuedLive = makeJpeg(1280, 800);
        const staleStill = makeJpeg(1278, 800);
        const firstCaptureEntered = Promise.withResolvers<void>();
        const finishFirstCapture = Promise.withResolvers<{ data: string }>();
        const firstCaptureCompleted = yield* Deferred.make<void>();
        const secondCaptureCompleted = yield* Deferred.make<void>();
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => finishFirstCapture.resolve({ data: staleStill })),
        );
        let settleCaptures = 0;
        let interceptSettle = false;
        let viewerCdp: ReturnType<typeof makeSession> | undefined;
        const originalCaptureViewport = ServerBrowserPage.captureViewport;
        const captureSpy = vi
          .spyOn(ServerBrowserPage, "captureViewport")
          .mockImplementation((...args) => {
            const previousCaptures = settleCaptures;
            const promise = originalCaptureViewport(...args);
            if (interceptSettle && settleCaptures > previousCaptures) {
              const captureNumber = settleCaptures;
              return promise.finally(() => {
                if (captureNumber === 1) {
                  Deferred.doneUnsafe(firstCaptureCompleted, Exit.void);
                } else if (captureNumber === 2) {
                  Deferred.doneUnsafe(secondCaptureCompleted, Exit.void);
                }
              });
            }
            return promise;
          });
        yield* Effect.addFinalizer(() => Effect.sync(() => captureSpy.mockRestore()));
        const context = contexts[0]!;
        const originalNewCdp = context.newCDPSession.bind(context);
        context.newCDPSession = async (target) => {
          const cdp = await originalNewCdp(target);
          viewerCdp = cdp;
          const baseSend = cdp.send.getMockImplementation()!;
          cdp.send.mockImplementation(async (method, input) => {
            if (
              interceptSettle &&
              method === "Page.captureScreenshot" &&
              (input as { format?: string })?.format === "jpeg"
            ) {
              settleCaptures += 1;
              if (settleCaptures === 1) {
                firstCaptureEntered.resolve();
                return await finishFirstCapture.promise;
              }
              return { data: queuedLive };
            }
            return baseSend(method, input);
          });
          return cdp;
        };

        const viewer = yield* browser.attachViewer({
          ...viewerInput(tabId, false),
          maxWidth: 1280,
          maxHeight: 800,
          quality: 70,
        });
        yield* Stream.fromQueue(viewer.output).pipe(
          Stream.filter((item) => item._tag === "frame"),
          Stream.runHead,
        );
        yield* Queue.clear(viewer.output);
        interceptSettle = true;

        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
        yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));

        // Overlapping frames set mayHaveDropped so settle runs a recovery still after queuedLive.
        viewerCdp!.emit("Page.screencastFrame", { data: firstLive, sessionId: 1, metadata: {} });
        viewerCdp!.emit("Page.screencastFrame", { data: queuedLive, sessionId: 2, metadata: {} });
        const delivered = (yield* Queue.takeAll(viewer.output)).filter(
          (item) => item._tag === "frame",
        );
        expect(delivered).toHaveLength(2);
        for (const item of delivered) yield* Effect.forkScoped(item.ack);

        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(205));
        yield* Effect.promise(() => firstCaptureEntered.promise);
        expect(settleCaptures).toBe(1);

        // The page returns to queuedLive while the older settle capture is still in flight.
        viewerCdp!.emit("Page.screencastFrame", { data: queuedLive, sessionId: 3, metadata: {} });
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(40));
        expect(viewerCdp!.send).toHaveBeenCalledWith("Page.screencastFrameAck", { sessionId: 3 });

        finishFirstCapture.resolve({ data: staleStill });
        yield* Deferred.await(firstCaptureCompleted);
        yield* broker.invoke({ scope, tabId, operation: "snapshot", input: {} });
        const framesAfterFirst = (yield* Queue.clear(viewer.output)).filter(
          (item) => item._tag === "frame",
        );
        expect(framesAfterFirst).toEqual([]);
        expect(settleCaptures).toBe(1);

        // Additional duplicate frames stay debounced behind the settle timer instead of spinning capture retries.
        for (let sessionId = 4; sessionId <= 13; sessionId += 1) {
          viewerCdp!.emit("Page.screencastFrame", {
            data: queuedLive,
            sessionId,
            metadata: {},
          });
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(50));
        }
        expect(settleCaptures).toBe(1);

        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(205));
        yield* Deferred.await(secondCaptureCompleted);
        yield* broker.invoke({ scope, tabId, operation: "snapshot", input: {} });
        expect(settleCaptures).toBe(2);
        const framesAfterSecond = (yield* Queue.clear(viewer.output)).filter(
          (item) => item._tag === "frame",
        );
        expect(framesAfterSecond).toEqual([]);
      }),
    ).pipe(Effect.provide(layer)),
);
it.effect(
  "streams to a read-only viewer without allowing takeover, input, or viewport changes",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { browser, tabId } = yield* ready;
        const viewer = yield* browser.attachViewer(viewerInput(tabId, false));
        const page = contexts[0]!.page;
        page.setViewportSize.mockClear();
        const session = contexts[0]!.sessions.at(-1)!;
        session.send.mockClear();
        for (const message of [
          { type: "takeControl" },
          { type: "key", action: "down", key: "a", text: "a" },
          { type: "resize", width: 390, height: 844 },
          { type: "viewport", setting: { _tag: "freeform", width: 390, height: 844 } },
        ])
          yield* viewer.input(message);
        expect(page.setViewportSize).not.toHaveBeenCalled();
        expect(session.send.mock.calls.some(([method]) => method.startsWith("Input."))).toBe(false);
        const outputs = yield* Stream.fromQueue(viewer.output).pipe(
          Stream.takeUntil((output) => output._tag === "frame"),
          Stream.runCollect,
        );
        expect(outputs).toContainEqual(
          expect.objectContaining({ _tag: "frame", data: Buffer.from("frame") }),
        );
        expect(outputs).toContainEqual(expect.objectContaining({ _tag: "viewport" }));
        expect(outputs).toContainEqual(
          expect.objectContaining({ _tag: "control", canOperate: false, controller: "agent" }),
        );
        const operator = yield* browser.attachViewer(viewerInput(tabId, true));
        yield* operator.input({ type: "takeControl" });
        yield* operator.input({ type: "text", text: "typed" });
        yield* operator.input({ type: "resize", width: 390, height: 844 });
        expect(contexts[0]!.sessions.at(-1)!.send).toHaveBeenCalledWith("Input.insertText", {
          text: "typed",
        });
        expect(page.setViewportSize).toHaveBeenCalledWith({ width: 390, height: 844 });
        yield* operator.input({ type: "releaseControl" });
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect.each([
  { kind: "viewer", lateAnswer: false },
  { kind: "viewer", lateAnswer: true },
  { kind: "recording", lateAnswer: true },
  { kind: "recording", lateAnswer: false },
] as const)(
  "a $kind does not block snapshots after a stalled stop, with late answer: $lateAnswer",
  ({ kind, lateAnswer }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { browser, broker, tabId } = yield* ready;
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));
        const viewerScope = yield* Scope.fork(yield* Effect.scope);
        const encoder = makeEncoderPage();
        if (kind === "viewer") {
          yield* browser.attachViewer(viewerInput(tabId, false)).pipe(Scope.provide(viewerScope));
        } else {
          encoderPageOverride = encoder as unknown as Page;
          yield* broker.invoke({ scope, tabId, operation: "recordingStart", input: {} });
          encoderPageOverride = undefined;
        }
        const session = contexts[0]!.sessions.at(-1)!;
        // Keep the stop unanswered through both handoff deadlines. It either
        // answers while still attached or stays stalled until after detach.
        const stalled = Promise.withResolvers<Record<string, unknown>>();
        yield* Effect.addFinalizer(() => Effect.sync(() => stalled.resolve({})));
        const stops = yield* Queue.unbounded<void>();
        const resumes = yield* Queue.unbounded<void>();
        const send = session.send.getMockImplementation()!;
        let stalling = true;
        let stopPending = false;
        let startsBeforeStop = 0;
        session.send.mockImplementation((method, input) => {
          if (method === "Page.stopScreencast" && stalling) {
            stalling = false;
            stopPending = true;
            Queue.offerUnsafe(stops, undefined);
            return stalled.promise.finally(() => {
              stopPending = false;
            });
          }
          if (method === "Page.startScreencast") {
            if (stopPending) startsBeforeStop++;
            Queue.offerUnsafe(resumes, undefined);
          }
          return send(method, input);
        });
        const captures = () =>
          contexts[0]!.sessions.flatMap((item) =>
            item.send.mock.calls.filter(
              ([method, input]) =>
                method === "Page.captureScreenshot" &&
                (input as { format: string }).format === "png",
            ),
          ).length;
        const snapshot = broker.invoke<PreviewAutomationSnapshot>({
          scope,
          tabId,
          operation: "snapshot",
          input: {},
        });
        const first = yield* snapshot.pipe(Effect.forkScoped);
        yield* Queue.take(stops);
        expect(captures()).toBe(0);
        // The pause gives up on the stalled session and the snapshot captures without it.
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(2_000));
        expect(captures()).toBe(1);
        // Its resume waits behind the stalled stop and gives up too, releasing the tab.
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(2_000));
        expect((yield* Fiber.join(first)).accessibilityTree).toEqual(expect.any(String));
        expect(startsBeforeStop).toBe(0);
        expect(yield* Queue.size(resumes)).toBe(0);
        if (lateAnswer) {
          stalled.resolve({});
          yield* Queue.take(resumes);
          // Recovery needs no additional clock advance, and the next snapshot
          // leaves the same session streaming again.
          expect((yield* snapshot).accessibilityTree).toEqual(expect.any(String));
          expect(
            session.send.mock.calls
              .filter(
                ([method]) => method === "Page.stopScreencast" || method === "Page.startScreencast",
              )
              .at(-1)?.[0],
          ).toBe("Page.startScreencast");
          expect(startsBeforeStop).toBe(0);
        } else if (kind === "recording") {
          // Even cleanup acknowledgements may stall. Retiring the recording
          // must release the capture lock before any of these promises answer.
          // Let the pre-fix path finish cleanly if a failed assertion releases the stop.
          encoder.evaluate.mockResolvedValue({ mimeType: null, count: 0, bytes: 0 });
          session.detach.mockImplementation(() => stalled.promise.then(() => {}));
          encoder.close.mockImplementation(() => stalled.promise.then(() => {}));
          const started = yield* Queue.unbounded<void>();
          const agent = SessionControl.prototype.agent;
          using _started = vi.spyOn(SessionControl.prototype, "agent").mockImplementation(function <
            A,
          >(this: SessionControl, agentId: string, run: () => Promise<A>, deadlineMs?: number) {
            const invoke = agent.bind(this);
            return invoke(
              agentId,
              () => {
                const result = run();
                Queue.offerUnsafe(started, undefined);
                return result;
              },
              deadlineMs,
            );
          });
          const stopping = yield* broker
            .invoke<void>({
              scope,
              tabId,
              operation: "recordingStop",
              input: {},
            })
            .pipe(Effect.flip, Effect.forkScoped);
          yield* Queue.take(started);
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(2_000));
          expect(session.detach).toHaveBeenCalledTimes(1);
          expect(encoder.close).toHaveBeenCalledTimes(1);
          const queued = yield* snapshot.pipe(Effect.forkScoped);
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(2_000));
          expect(yield* Fiber.join(stopping)).toMatchObject({
            _tag: "PreviewAutomationExecutionError",
            cause: {
              _tag: "PreviewAutomationExecutionError",
              message: "The recording's screencast stop timed out; the recording was discarded.",
            },
          });
          expect((yield* Fiber.join(queued)).accessibilityTree).toEqual(expect.any(String));
          expect(captures()).toBe(2);
          const retry = yield* broker
            .invoke<void>({
              scope,
              tabId,
              operation: "recordingStop",
              input: {},
            })
            .pipe(Effect.flip);
          expect(retry).toMatchObject({
            _tag: "PreviewAutomationExecutionError",
            cause: { _tag: "PreviewAutomationRecordingNotActiveError" },
          });
          stalled.resolve({});
          yield* broker.invoke({ scope, tabId, operation: "recordingStart", input: {} });
          // Late answers from the retired recording cannot restart its session.
          expect(yield* Queue.size(resumes)).toBe(0);
          return;
        }
        yield* Scope.close(viewerScope, Exit.void);
        expect((yield* snapshot).accessibilityTree).toEqual(expect.any(String));
        expect(captures()).toBe(lateAnswer ? 3 : 2);
      }),
    ).pipe(Effect.provide(layer)),
);

it.live.each(
  ["headless", "local", "host-a"].flatMap((host) =>
    [false, true].map((fixed) => ({ host, fixed })),
  ),
)(
  "viewer disconnect restores connected fill sizes without changing fixed sizes ($host, $fixed)",
  ({ host, fixed }) =>
    Effect.scoped(
      Effect.gen(function* () {
        if (host !== "headless") {
          desktopViewportFixture = { host, fixed: null };
          profileCatalogue = {
            desktopHostId: host,
            profiles: [{ id: "default", name: "Default", kind: "persistent" }],
            defaultProfileId: "default",
          };
          desktopRendersNext = true;
        }
        const { browser, broker, tabId } = yield* ready;
        const firstScope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
          Scope.close(scope, Exit.void),
        );
        const first = yield* browser
          .attachViewer(viewerInput(tabId, true))
          .pipe(Effect.provideService(Scope.Scope, firstScope));
        yield* first.input({ type: "takeControl" });
        yield* first.input({ type: "resize", width: 640, height: 480 });
        if (fixed)
          yield* first.input({
            type: "viewport",
            setting: { _tag: "freeform", width: 390, height: 844 },
          });
        yield* first.input({ type: "releaseControl" });
        const latestScope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
          Scope.close(scope, Exit.void),
        );
        const latest = yield* browser
          .attachViewer(viewerInput(tabId, true))
          .pipe(Effect.provideService(Scope.Scope, latestScope));
        yield* latest.input({ type: "takeControl" });
        yield* latest.input({ type: "resize", width: 1200, height: 720 });
        const status = () =>
          broker.invoke<PreviewAutomationStatus>({ scope, tabId, operation: "status", input: {} });
        expect((yield* status()).viewport).toEqual(
          fixed ? { width: 390, height: 844 } : { width: 1200, height: 720 },
        );
        yield* Queue.takeAll(first.output);
        yield* Scope.close(latestScope, Exit.void);
        const remainingSize = fixed ? { width: 390, height: 844 } : { width: 640, height: 480 };
        expect((yield* status()).viewport).toEqual(remainingSize);
        if (!fixed)
          expect(yield* Queue.takeAll(first.output)).toContainEqual({
            _tag: "viewport",
            ...remainingSize,
          });
        yield* Scope.close(firstScope, Exit.void);
        expect((yield* status()).viewport).toEqual(
          fixed ? { width: 390, height: 844 } : { width: 1280, height: 800 },
        );
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect(
  "takeover waits for the running agent and revokes snapshot refs before returning control",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { browser, broker, tabId } = yield* ready;
        const snapshot = yield* broker.invoke<PreviewAutomationSnapshot>({
          scope,
          tabId,
          operation: "snapshot",
          input: {},
        });
        const ref = /\[ref=([^\]]+)\]/.exec(String(snapshot.accessibilityTree))![1]!;
        const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
        const started = Promise.withResolvers<void>();
        const finish = Promise.withResolvers<Record<string, unknown>>();
        const session = contexts[0]!.sessions[0]!;
        session.send.mockImplementationOnce(async () => {
          started.resolve();
          return finish.promise;
        });
        const running = yield* broker
          .invoke({ scope, tabId, operation: "evaluate", input: { expression: "pending()" } })
          .pipe(Effect.forkScoped);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => finish.resolve({ result: { value: "finished" } })),
        );
        yield* Effect.promise(() => started.promise);
        const takeover = yield* viewer.input({ type: "takeControl" }).pipe(Effect.forkScoped);
        let control = yield* Queue.take(viewer.output);
        while (control._tag !== "control" || control.controller !== "you") {
          control = yield* Queue.take(viewer.output);
        }
        const rejected = yield* broker
          .invoke<void>({ scope, tabId, operation: "evaluate", input: { expression: "racing()" } })
          .pipe(Effect.flip);
        expect(rejected).toMatchObject({
          _tag: "PreviewAutomationControlInterruptedError",
          reason: "humanControl",
        });
        finish.resolve({ result: { value: "finished" } });
        expect(yield* Fiber.join(running)).toBe("finished");
        yield* Fiber.join(takeover);
        const status = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          tabId,
          operation: "status",
          input: {},
        });
        expect(status.control).toMatchObject({ owner: "human", ownedByCaller: true });
        const observed = yield* broker.invoke<PreviewAutomationSnapshot>({
          scope,
          tabId,
          operation: "snapshot",
          input: {},
        });
        const observedRef = /\[ref=([^\]]+)\]/.exec(String(observed.accessibilityTree))![1]!;
        yield* viewer.input({ type: "releaseControl" });
        for (const staleRef of [ref, observedRef]) {
          const stale = yield* broker
            .invoke<void>({
              scope,
              tabId,
              operation: "click",
              input: { locator: `aria-ref=${staleRef}` },
            })
            .pipe(Effect.flip);
          expect(stale._tag).toBe("PreviewAutomationInvalidSelectorError");
        }
        expect(contexts[0]!.page.locator).not.toHaveBeenCalled();
        expect(
          yield* broker.invoke({
            scope,
            tabId,
            operation: "evaluate",
            input: { expression: "resumed()" },
          }),
        ).toBe("evaluated");
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect("reports a pending dialog without evaluating the page and resolves it explicitly", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const page = contexts[0]!.page;
      yield* broker.invoke({
        scope,
        tabId,
        operation: "navigate",
        input: { url: "http://localhost:5173" },
      });
      const started = Promise.withResolvers<void>();
      const resolvedEvaluation = Promise.withResolvers<Record<string, unknown>>();
      const session = contexts[0]!.sessions[0]!;
      const send = session.send.getMockImplementation()!;
      session.send.mockImplementation(async (method, input) => {
        if (method !== "Runtime.evaluate") return send(method, input);
        started.resolve();
        return resolvedEvaluation.promise;
      });
      const blockedAction = yield* broker
        .invoke({
          scope,
          tabId,
          operation: "evaluate",
          input: { expression: 'confirm("Delete row?")' },
        })
        .pipe(Effect.forkScoped);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => resolvedEvaluation.resolve({ result: { value: true } })),
      );
      yield* Effect.promise(() => started.promise);
      // The 4,000-character cap falls between the halves of the emoji, and of the flag.
      const message = `Delete row?${" ".repeat(3_988)}😀`;
      const defaultValue = `Delete row?${" ".repeat(3_987)}🇺🇸`;
      const dialog = {
        type: () => "confirm",
        message: () => message,
        defaultValue: () => defaultValue,
        accept: vi.fn(async () => {
          resolvedEvaluation.resolve({ result: { value: true } });
        }),
        dismiss: vi.fn(async () => {}),
      };
      page.emit("dialog", dialog);
      page.title.mockClear();
      const status = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "status",
        input: {},
      });
      expect(status.dialog).toMatchObject({
        type: "confirm",
        message: message.slice(0, 3_999),
        defaultValue: defaultValue.slice(0, 3_998),
      });
      expect(page.title).not.toHaveBeenCalled();
      expect(dialog.dismiss).not.toHaveBeenCalled();
      const reuse = yield* broker
        .invoke<void>({
          scope,
          tabId,
          operation: "open",
          input: { url: "http://localhost:5173/other" },
        })
        .pipe(Effect.flip);
      expect(reuse).toMatchObject({
        _tag: "PreviewAutomationControlInterruptedError",
        reason: "dialogPending",
      });
      expect(page.goto).toHaveBeenCalledTimes(1);
      yield* broker.invoke({ scope, tabId, operation: "dialog", input: { accept: true } });
      expect(yield* Fiber.join(blockedAction)).toBe(true);
      expect(dialog.accept).toHaveBeenCalledTimes(1);
      const resolved = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "status",
        input: {},
      });
      expect(resolved.dialog).toBeNull();
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect(
  "assigns a stable dialogId across reconnects for a pending JS prompt and a new dialogId for the next prompt",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { browser, broker, tabId } = yield* ready;
        const page = contexts[0]!.page;
        const openPrompt = () => ({
          type: () => "prompt",
          message: () => "Enter token",
          defaultValue: () => "initial",
          accept: vi.fn(async () => {}),
          dismiss: vi.fn(async () => {}),
        });
        const firstDialog = openPrompt();
        page.emit("dialog", firstDialog);

        const readControlDialogId = Effect.fnUntraced(function* () {
          const viewerScope = yield* Scope.fork(yield* Effect.scope);
          const viewer = yield* browser
            .attachViewer(viewerInput(tabId, false))
            .pipe(Scope.provide(viewerScope));
          const control = yield* Stream.fromQueue(viewer.output).pipe(
            Stream.filter((item) => item._tag === "control"),
            Stream.runHead,
          );
          yield* Scope.close(viewerScope, Exit.void);
          expect(Option.isSome(control)).toBe(true);
          return Option.isSome(control) ? control.value.dialog?.dialogId : undefined;
        });

        const firstId = yield* readControlDialogId();
        const reconnectedId = yield* readControlDialogId();
        expect(firstId).toBeTypeOf("string");
        expect(reconnectedId).toBe(firstId);

        yield* broker.invoke({ scope, tabId, operation: "dialog", input: { accept: false } });
        page.emit("dialog", openPrompt());

        const secondId = yield* readControlDialogId();
        expect(secondId).toBeTypeOf("string");
        expect(secondId).not.toBe(firstId);
      }),
    ).pipe(Effect.provide(layer)),
);

const basicChallenge = {
  requestId: "auth-1",
  frameId: "main",
  resourceType: "Document",
  request: { url: "http://localhost:18914/", method: "GET", headers: {} },
  authChallenge: {
    source: "Server",
    origin: "http://localhost:18914",
    scheme: "basic",
    realm: "test",
  },
};

it.effect("an HTTP Basic challenge asks for credentials and sends them to Chromium", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, browser, tabId } = yield* ready;
      const page = contexts[0]!.page;
      const session = contexts[0]!.sessions[0]!;
      // Without handleAuthRequests, Chromium renders the 401 body and never asks.
      expect(session.send).toHaveBeenCalledWith(
        "Fetch.enable",
        expect.objectContaining({ handleAuthRequests: true }),
      );
      const signedIn = Promise.withResolvers<void>();
      yield* Effect.addFinalizer(() => Effect.sync(() => signedIn.resolve()));
      // Chromium holds the navigation until the challenge is answered.
      page.goto.mockImplementationOnce(async () => {
        session.emit("Fetch.authRequired", basicChallenge);
        await signedIn.promise;
      });
      yield* broker.invoke({
        scope,
        tabId,
        operation: "navigate",
        input: { url: "http://localhost:18914/" },
      });
      const pending = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "status",
        input: {},
      });
      expect(pending.dialog).toMatchObject({
        type: "auth",
        message: "http://localhost:18914 asks you to sign in. It says: test",
      });
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* viewer.input({ type: "takeControl" });
      expect(pending.dialog?.authChallengeId).toBeTypeOf("string");
      yield* viewer.input({ type: "dialog", accept: false, authChallengeId: "stale" });
      expect(session.send).not.toHaveBeenCalledWith("Fetch.continueWithAuth", expect.anything());
      yield* viewer.input({
        type: "dialog",
        accept: true,
        authChallengeId: pending.dialog?.authChallengeId,
        username: "tester",
        password: "hunter2",
      });
      expect(session.send).toHaveBeenCalledWith("Fetch.continueWithAuth", {
        requestId: "auth-1",
        authChallengeResponse: {
          response: "ProvideCredentials",
          username: "tester",
          password: "hunter2",
        },
      });
      expect(yield* Queue.clear(viewer.output)).toContainEqual(
        expect.objectContaining({ _tag: "control", dialog: null }),
      );
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("closing a tab with an unsaved-changes guard still closes it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const browser = yield* ServerBrowser.ServerBrowser;
      const broker = yield* Broker.PreviewAutomationBroker;
      yield* Effect.yieldNow;
      // A profile context is shared, so closing the tab cannot fall back to closing its context.
      const reportProfiles = yield* browser.profileReporter;
      yield* reportProfiles({
        profiles: [{ id: "profile-work", name: "Work", kind: "persistent" }],
        defaultProfileId: "profile-work",
      });
      const opened = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "open",
        input: { reuseExistingTab: false, show: false, profileId: "profile-work" },
      });
      const tabId = PreviewTabId.make(opened.tabId!);
      expect(contextRequests).toEqual([{ profileId: "profile-work", isolated: false }]);
      const page = contexts[0]!.page;
      page.beforeUnload = "guard";
      yield* broker.invoke({ scope, tabId, operation: "close", input: {} });
      // The mock raises the dialog inside `close`, so an unanswered guard leaves the page open here.
      expect(page.beforeUnloadDialog).not.toBeNull();
      expect(page.beforeUnloadDialog!.accept).toHaveBeenCalledTimes(1);
      expect(page.isClosed()).toBe(true);
      expect(page.unloadEvents).toEqual(["beforeunload", "pagehide", "visibilitychange"]);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live.each([false, true])(
  "a popup keeps its agent, profile, and opener page (native: %s)",
  (native) =>
    Effect.scoped(
      Effect.gen(function* () {
        if (native) {
          profileCatalogue = {
            desktopHostId: "local",
            profiles: [
              { id: "work", name: "Work", kind: "persistent" },
              { id: "personal", name: "Personal", kind: "persistent" },
            ],
            defaultProfileId: "work",
          };
          desktopRendersNext = true;
        }
        const { broker, tabId } = yield* ready;
        const opener = native ? desktopConnections[0]!.context.page : contexts[0]!.page;
        const popup = makeContext();
        const manager = yield* Manager.PreviewManager;
        const events = yield* manager.subscribeEvents;
        const popupSource = {
          threadId: scope.thread.threadId,
          tabId,
          desktopHostId: "local",
          popupId: "popup-native",
          url: "https://signin.example.test/",
        };
        if (native) desktopPopupEvents.emit("created", popupSource);
        else opener.emit("popup", popup.page);
        const openedEvent = Option.getOrThrow(
          yield* Stream.fromSubscription(events).pipe(
            Stream.filter((event) => event.type === "opened" && event.tabId !== tabId),
            Stream.runHead,
          ),
        );
        const sessions = (yield* manager.list({ threadId: scope.thread.threadId })).sessions;
        if (openedEvent.type !== "opened") throw new Error("Expected popup opening");
        const popupTab = openedEvent.snapshot;
        expect(popupTab).toMatchObject({
          automationOwner: sessions.find((session) => session.tabId === tabId)!.automationOwner,
          reveal: false,
          backingPage: native ? "desktop-popup" : "server",
          ...(native ? { profileId: "work", desktopHostId: "local" } : {}),
        });
        expect(
          yield* broker.invoke({
            scope,
            tabId: popupTab.tabId,
            operation: "evaluate",
            input: { expression: "window.opener !== null" },
          }),
        ).toBe("evaluated");
        const actualPopup = native ? desktopConnections[1]!.context : popup;
        expect(actualPopup.sessions[0]!.send).toHaveBeenCalledWith(
          "Runtime.evaluate",
          expect.objectContaining({ expression: "window.opener !== null" }),
        );
        const foreign = yield* broker
          .invoke<void>({
            scope: asSession("agent-b"),
            tabId: popupTab.tabId,
            operation: "evaluate",
            input: { expression: "foreign()" },
          })
          .pipe(Effect.flip);
        expect(foreign).toMatchObject({
          _tag: "PreviewAutomationControlInterruptedError",
          reason: "agentMismatch",
        });
        expect(contexts).toHaveLength(native ? 0 : 1);
        expect(desktopConnections).toHaveLength(native ? 2 : 0);
        if (native) {
          expect(popupBindings).toEqual([
            {
              threadId: scope.thread.threadId,
              tabId: popupTab.tabId,
              desktopHostId: "local",
              popupId: "popup-native",
              openerTabId: tabId,
            },
          ]);
          expect(popupTab.desktopPopupId).toBe("popup-native");
          presentedDesktopTabs.add(popupTab.tabId);
          const shown = yield* broker.invoke<PreviewAutomationStatus>({
            scope,
            tabId: popupTab.tabId,
            operation: "status",
            input: {},
          });
          expect(shown).toMatchObject({ visible: true, nativePresented: true, streamViewers: 0 });
          presentedDesktopTabs.delete(popupTab.tabId);
          const hidden = yield* broker.invoke<PreviewAutomationStatus>({
            scope,
            tabId: popupTab.tabId,
            operation: "status",
            input: {},
          });
          expect(hidden).toMatchObject({ visible: false, nativePresented: false });
          const viewer = yield* (yield* ServerBrowser.ServerBrowser).attachViewer(
            viewerInput(popupTab.tabId, false),
          );
          desktopDetaches.emit("detach", {
            threadId: scope.thread.threadId,
            tabId: popupTab.tabId,
          });
          let ending = yield* Queue.take(viewer.output);
          while (ending._tag !== "reconnect") ending = yield* Queue.take(viewer.output);
          presentedDesktopTabs.add(popupTab.tabId);
          yield* (yield* ServerBrowser.ServerBrowser).attachViewer(
            viewerInput(popupTab.tabId, false),
          );
          const reconnected = yield* broker.invoke<PreviewAutomationStatus>({
            scope,
            tabId: popupTab.tabId,
            operation: "status",
            input: {},
          });
          expect(reconnected.nativePresented).toBe(true);
          expect(popupBindings).toHaveLength(1);
          expect(desktopConnections).toHaveLength(3);
          // A repeated announcement must not create a second server tab or root relay.
          desktopPopupEvents.emit("created", popupSource);
        }
        const status = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          tabId,
          operation: "status",
          input: {},
        });
        expect(status.tabs).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ tabId }),
            expect.objectContaining({ tabId: popupTab.tabId, openerTabId: tabId }),
          ]),
        );
        expect(opener.goto).not.toHaveBeenCalled();
        expect(opener.close).not.toHaveBeenCalled();
        expect(actualPopup.page.goto).not.toHaveBeenCalled();
        // The page the popup script holds is the tab, so closing it ends the tab.
        const closing = yield* manager.subscribeEvents;
        if (native) desktopPopupEvents.emit("closed", popupSource);
        else yield* Effect.promise(() => popup.page.close());
        yield* Stream.fromSubscription(closing).pipe(
          Stream.filter((event) => event.type === "closed" && event.tabId === popupTab.tabId),
          Stream.runHead,
        );
        const afterPopupClose = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          tabId,
          operation: "status",
          input: {},
        });
        expect(afterPopupClose.tabs).toEqual([expect.objectContaining({ tabId })]);
        expect((yield* manager.list({ threadId: scope.thread.threadId })).sessions).toHaveLength(1);
        expect(opener.close).not.toHaveBeenCalled();
        if (native) expect(popupClosures).toEqual([]);
      }),
    ).pipe(Effect.provide(layer)),
);

it.live("an unbound native popup reconnects its retained opener without a pending tab", () =>
  Effect.scoped(
    Effect.gen(function* () {
      profileCatalogue = {
        desktopHostId: "host-a",
        profiles: [{ id: "work", name: "Work", kind: "persistent" }],
        defaultProfileId: "work",
      };
      desktopRendersNext = true;
      const { browser, broker, tabId } = yield* ready;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, false));
      desktopDetaches.emit("detach", {
        threadId: scope.thread.threadId,
        tabId,
        desktopHostId: "host-a",
      });
      let ending = yield* Queue.take(viewer.output);
      while (ending._tag !== "reconnect") ending = yield* Queue.take(viewer.output);
      const manager = yield* Manager.PreviewManager;
      const events = yield* manager.subscribeEvents;
      desktopPopupEvents.emit("created", {
        threadId: scope.thread.threadId,
        tabId,
        desktopHostId: "host-a",
        popupId: "unbound-after-disconnect",
        url: "https://signin.example.test/",
      });
      const event = Option.getOrThrow(
        yield* Stream.fromSubscription(events).pipe(
          Stream.filter((event) => event.type === "opened" && event.tabId !== tabId),
          Stream.runHead,
        ),
      );
      if (event.type !== "opened") throw new Error("Expected native popup opening");
      expect(event.snapshot).toMatchObject({
        backingPage: "desktop-popup",
        desktopHostId: "host-a",
        profileId: "work",
        automationOwner: `${scope.environmentId}\u0000agent-a`,
      });
      yield* broker.invoke({
        scope,
        tabId: event.tabId,
        operation: "evaluate",
        input: { expression: "window.opener !== null" },
      });
      expect(desktopConnections).toHaveLength(3);
      expect(contexts).toEqual([]);
      expect(popupClosures).toEqual([]);
      expect(popupBindings).toEqual([
        expect.objectContaining({ desktopHostId: "host-a", openerTabId: tabId }),
      ]);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("failed native popup closes retain their session and retry after reconnect", () =>
  Effect.scoped(
    Effect.gen(function* () {
      desktopRendersNext = true;
      const { broker, tabId } = yield* ready;
      const manager = yield* Manager.PreviewManager;
      const events = yield* manager.subscribeEvents;
      const source = {
        threadId: scope.thread.threadId,
        tabId,
        desktopHostId: "local",
        popupId: "close-after-reconnect",
        url: "https://signin.example.test/",
      };
      desktopPopupEvents.emit("created", source);
      const event = Option.getOrThrow(
        yield* Stream.fromSubscription(events).pipe(
          Stream.filter((event) => event.type === "opened" && event.tabId !== tabId),
          Stream.runHead,
        ),
      );
      if (event.type !== "opened") throw new Error("Expected native popup opening");
      yield* broker.invoke({
        scope,
        tabId: event.tabId,
        operation: "evaluate",
        input: { expression: "window.opener !== null" },
      });
      desktopPopupHostConnected = false;
      nativePopupCloseAttempted = Promise.withResolvers<void>();
      const disconnected = yield* manager
        .close({ threadId: scope.thread.threadId, tabId: event.tabId })
        .pipe(Effect.flip);
      expect(disconnected).toMatchObject({
        _tag: "PreviewNativeCloseError",
        reason: "unavailable",
      });
      yield* Effect.promise(() => nativePopupCloseAttempted!.promise);
      expect(popupClosures).toEqual([]);
      expect((yield* manager.list({ threadId: scope.thread.threadId })).sessions).toHaveLength(2);
      // The same authenticated source announces its still-living window on reconnect.
      desktopPopupHostConnected = true;
      nativePopupCloseFailure = "close-canceled";
      nativePopupCloseAttempted = Promise.withResolvers<void>();
      desktopPopupEvents.emit("created", source);
      yield* Effect.promise(() => nativePopupCloseAttempted!.promise);
      expect(popupClosures).toEqual([
        { threadId: scope.thread.threadId, tabId, popupId: source.popupId },
      ]);
      // A canceled close is reported to its caller and leaves the agent able to use the popup.
      desktopConnections[1]!.context.page.emit("dialog", {
        type: () => "beforeunload",
        message: () => "Leave this page?",
        defaultValue: () => "",
      });
      const canceled = yield* broker
        .invoke<void>({ scope, tabId: event.tabId, operation: "close", input: {} })
        .pipe(Effect.flip);
      expect(canceled._tag).toBe("PreviewAutomationExecutionError");
      const retainedStatus = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId: event.tabId,
        operation: "status",
        input: {},
      });
      expect(retainedStatus.dialog).toBeNull();
      expect((yield* manager.list({ threadId: scope.thread.threadId })).sessions).toHaveLength(2);
      expect(
        yield* broker.invoke({
          scope,
          tabId: event.tabId,
          operation: "evaluate",
          input: { expression: "stillOpen()" },
        }),
      ).toBe("evaluated");
      // The eventual actual close removes the session rather than creating another tab.
      nativePopupCloseFailure = null;
      const closing = yield* manager.subscribeEvents;
      nativeCloseProcessed = Promise.withResolvers<void>();
      nativePopupCloseAttempted = Promise.withResolvers<void>();
      yield* manager.close({ threadId: scope.thread.threadId, tabId: event.tabId });
      yield* Stream.fromSubscription(closing).pipe(
        Stream.filter((closed) => closed.type === "closed" && closed.tabId === event.tabId),
        Stream.runHead,
      );
      yield* Effect.promise(() => nativeCloseProcessed!.promise);
      expect(popupClosures).toHaveLength(3);
      expect(popupBindings).toHaveLength(1);
      expect((yield* manager.list({ threadId: scope.thread.threadId })).sessions).toHaveLength(1);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a native veto lost offline clears pending close intent without replacing its popup", () =>
  Effect.scoped(
    Effect.gen(function* () {
      profileCatalogue = {
        desktopHostId: "host-a",
        profiles: [{ id: "work", name: "Work", kind: "persistent" }],
        defaultProfileId: "work",
      };
      desktopRendersNext = true;
      const { broker, tabId } = yield* ready;
      const manager = yield* Manager.PreviewManager;
      const events = yield* manager.subscribeEvents;
      const source = {
        threadId: scope.thread.threadId,
        tabId,
        desktopHostId: "host-a",
        popupId: "veto-offline",
        url: "https://signin.example.test/",
      };
      desktopPopupEvents.emit("created", source);
      const event = Option.getOrThrow(
        yield* Stream.fromSubscription(events).pipe(
          Stream.filter((event) => event.type === "opened" && event.tabId !== tabId),
          Stream.runHead,
        ),
      );
      if (event.type !== "opened") throw new Error("Expected native popup");
      yield* broker.invoke<void>({
        scope,
        tabId: event.tabId,
        operation: "evaluate",
        input: { expression: "popupReady()" },
      });
      const context = yield* Layer.build(
        DesktopChannel.layer.pipe(
          Layer.provide(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-native-veto-channel-" }),
          ),
        ),
      );
      const channel = Context.get(context, DesktopChannel.DesktopBrowserChannel);
      nativeCloseChannel = channel;
      const connect = (owner: string) =>
        Effect.gen(function* () {
          const commands = yield* Queue.unbounded<DesktopBrowserCommand>();
          const fiber = yield* channel.subscribeCommands(owner, "host-a").pipe(
            Stream.runForEach((command) => Queue.offer(commands, command)),
            Effect.forkScoped,
          );
          expect(yield* Queue.take(commands)).toEqual({ type: "announce" });
          return { commands, fiber };
        });
      const first = yield* connect("socket-a");
      const closing = yield* manager
        .close({ threadId: scope.thread.threadId, tabId: event.tabId })
        .pipe(Effect.flip, Effect.forkScoped);
      const original = yield* Queue.take(first.commands);
      if (original.type !== "closePopup") throw new Error("Expected native close");
      // The host vetoed the received request, but disconnected before reporting its result.
      yield* Fiber.interrupt(first.fiber);
      expect((yield* Fiber.join(closing))._tag).toBe("PreviewNativeCloseError");
      const reconnected = yield* connect("socket-b");
      nativeCloseRejected = Promise.withResolvers<void>();
      desktopPopupEvents.emit("host-connected", "host-a");
      const probe = yield* Queue.take(reconnected.commands);
      if (probe.type !== "probePopup") throw new Error("Expected native presence probe");
      yield* channel.receiveEvent("socket-b", "host-a", {
        type: "popupPresence",
        ...source,
        requestId: probe.requestId,
        present: true,
      });
      expect(yield* Queue.take(reconnected.commands)).toEqual(original);
      yield* channel.receiveEvent("socket-b", "host-a", {
        type: "popupCloseCanceled",
        ...source,
        requestId: original.requestId,
      });
      yield* Effect.promise(() => nativeCloseRejected!.promise);
      const sessions = (yield* manager.list({ threadId: scope.thread.threadId })).sessions;
      expect(sessions.find((session) => session.tabId === event.tabId)).toMatchObject({
        tabId: event.tabId,
        backingPage: "desktop-popup",
        desktopHostId: "host-a",
        profileId: "work",
        automationOwner: event.snapshot.automationOwner,
      });
      expect(
        yield* broker.invoke({
          scope,
          tabId: event.tabId,
          operation: "evaluate",
          input: { expression: "stillOpen()" },
        }),
      ).toBe("evaluated");
      // Re-announcement is processed by the popup stream; its following owned popup proves completion.
      nativePopupCloseAttempted = Promise.withResolvers<void>();
      nativePopupCreatedSeen = Promise.withResolvers<void>();
      desktopPopupEvents.emit("created", source);
      yield* Effect.promise(() => nativePopupCreatedSeen!.promise);
      desktopPopupEvents.emit("created", { ...source, popupId: "next-owned-popup" });
      yield* Stream.fromSubscription(events).pipe(
        Stream.filter(
          (opened) =>
            opened.type === "opened" && opened.tabId !== event.tabId && opened.tabId !== tabId,
        ),
        Stream.runHead,
      );
      expect(yield* Queue.size(reconnected.commands)).toBe(0);
      expect(popupBindings.filter((binding) => binding.popupId === source.popupId)).toHaveLength(1);
      const explicit = yield* manager
        .close({ threadId: scope.thread.threadId, tabId: event.tabId })
        .pipe(Effect.forkScoped);
      const fresh = yield* Queue.take(reconnected.commands);
      if (fresh.type !== "closePopup") throw new Error("Expected deliberate close");
      expect(fresh.requestId).not.toBe(original.requestId);
      yield* channel.receiveEvent("socket-b", "host-a", { type: "popupClosed", ...source });
      yield* Fiber.join(explicit);
      desktopPopupEvents.emit("closed", source);
      expect(
        (yield* manager.list({ threadId: scope.thread.threadId })).sessions.some(
          (session) => session.tabId === event.tabId,
        ),
      ).toBe(false);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live.each(["absent", "present", "unavailable"] as const)(
  "reconnect reconciles a retained unannounced popup without closing other identities (%s)",
  (presence) =>
    Effect.scoped(
      Effect.gen(function* () {
        profileCatalogue = {
          desktopHostId: "host-a",
          profiles: [{ id: "work", name: "Work", kind: "persistent" }],
          defaultProfileId: "work",
        };
        desktopRendersNext = true;
        const { broker, tabId } = yield* ready;
        const manager = yield* Manager.PreviewManager;
        const events = yield* manager.subscribeEvents;
        const source = {
          threadId: scope.thread.threadId,
          tabId,
          desktopHostId: "host-a",
          popupId: "ordinary-offline-close",
          url: "https://signin.example.test/",
        };
        desktopPopupEvents.emit("created", source);
        const opened = Option.getOrThrow(
          yield* Stream.fromSubscription(events).pipe(
            Stream.filter((event) => event.type === "opened" && event.tabId !== tabId),
            Stream.runHead,
          ),
        );
        if (opened.type !== "opened") throw new Error("Expected native popup");
        yield* broker.invoke<void>({
          scope,
          tabId: opened.tabId,
          operation: "evaluate",
          input: { expression: "ready()" },
        });
        // No close was requested. The native window may have disappeared offline without an event.
        nativePopupPresence.set(source.popupId, presence !== "absent");
        nativePopupProbeUnavailable = presence === "unavailable";
        nativePopupProbeEntered = Promise.withResolvers<void>();
        nativePopupProbeProcessed = Promise.withResolvers<void>();
        nativePopupProbeGate = Promise.withResolvers<void>();
        yield* Effect.addFinalizer(() => Effect.sync(() => nativePopupProbeGate?.resolve()));
        desktopPopupEvents.emit("host-connected", "other-host");
        desktopPopupEvents.emit("host-connected", "host-a");
        yield* Effect.promise(() => nativePopupProbeEntered!.promise);
        expect(nativePopupProbes).toEqual([
          expect.objectContaining({
            threadId: source.threadId,
            tabId: source.tabId,
            desktopHostId: source.desktopHostId,
            popupId: source.popupId,
          }),
        ]);
        // A distinct popup announced during this probe is outside its captured identity.
        desktopPopupEvents.emit("created", { ...source, popupId: "new-during-probe" });
        const fresh = Option.getOrThrow(
          yield* Stream.fromSubscription(events).pipe(
            Stream.filter(
              (event) =>
                event.type === "opened" && event.tabId !== tabId && event.tabId !== opened.tabId,
            ),
            Stream.runHead,
          ),
        );
        if (fresh.type !== "opened") throw new Error("Expected newly announced popup");
        yield* broker.invoke<void>({
          scope,
          tabId: fresh.tabId,
          operation: "evaluate",
          input: { expression: "ready()" },
        });
        nativeCloseProcessed = Promise.withResolvers<void>();
        nativePopupProbeGate.resolve();
        yield* Effect.promise(() =>
          presence === "absent"
            ? nativeCloseProcessed!.promise
            : nativePopupProbeProcessed!.promise,
        );
        const sessions = (yield* manager.list({ threadId: scope.thread.threadId })).sessions;
        expect(sessions.some((session) => session.tabId === opened.tabId)).toBe(
          presence !== "absent",
        );
        expect(sessions.find((session) => session.tabId === fresh.tabId)).toMatchObject({
          profileId: "work",
          automationOwner: opened.snapshot.automationOwner,
        });
        expect(popupClosures).toEqual([]);
        expect(nativePopupProbes).toHaveLength(1);
      }),
    ).pipe(Effect.provide(layer)),
);

it.live("host reconnect resolves a pending popup close without a live popup announcement", () =>
  Effect.scoped(
    Effect.gen(function* () {
      desktopRendersNext = true;
      const { broker, tabId } = yield* ready;
      const manager = yield* Manager.PreviewManager;
      const events = yield* manager.subscribeEvents;
      const source = {
        threadId: scope.thread.threadId,
        tabId,
        desktopHostId: "local",
        popupId: "gone-while-offline",
        url: "https://signin.example.test/",
      };
      desktopPopupEvents.emit("created", source);
      const event = Option.getOrThrow(
        yield* Stream.fromSubscription(events).pipe(
          Stream.filter((event) => event.type === "opened" && event.tabId !== tabId),
          Stream.runHead,
        ),
      );
      yield* broker.invoke<void>({
        scope,
        tabId: event.tabId,
        operation: "evaluate",
        input: { expression: "popupReady()" },
      });
      desktopPopupHostConnected = false;
      const unavailable = yield* manager
        .close({ threadId: scope.thread.threadId, tabId: event.tabId })
        .pipe(Effect.flip);
      expect(unavailable._tag).toBe("PreviewNativeCloseError");
      expect((yield* manager.list({ threadId: scope.thread.threadId })).sessions).toHaveLength(2);
      // The window closed offline. Reconnect sends no popupCreated or attached child.
      desktopTabs.delete(event.tabId);
      nativePopupPresence.set(source.popupId, false);
      desktopPopupHostConnected = true;
      nativeCloseProcessed = Promise.withResolvers<void>();
      desktopPopupEvents.emit("host-connected", "local");
      yield* Effect.promise(() => nativeCloseProcessed!.promise);
      expect((yield* manager.list({ threadId: scope.thread.threadId })).sessions).toHaveLength(1);
      expect(popupBindings).toHaveLength(1);
      expect(popupClosures).toEqual([]);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a native popup loaded before attachment publishes its current navigation", () =>
  Effect.scoped(
    Effect.gen(function* () {
      desktopRendersNext = true;
      const { tabId } = yield* ready;
      const manager = yield* Manager.PreviewManager;
      const events = yield* manager.subscribeEvents;
      const url = "https://signin.example.test/completed";
      desktopPageSetup = async (context) => {
        await context.page.goto(url);
      };
      desktopPopupEvents.emit("created", {
        threadId: scope.thread.threadId,
        tabId,
        desktopHostId: "local",
        popupId: "already-loaded",
        url,
      });
      const loaded = Option.getOrThrow(
        yield* Stream.fromSubscription(events).pipe(
          Stream.filter(
            (event) =>
              event.type === "navigated" &&
              event.tabId !== tabId &&
              event.snapshot.navStatus._tag === "Success",
          ),
          Stream.runHead,
        ),
      );
      if (loaded.type !== "navigated") throw new Error("Expected current navigation");
      expect(loaded.snapshot.navStatus).toEqual({ _tag: "Success", url, title: "test page" });
      expect(desktopConnections[1]!.context.page.goto).toHaveBeenCalledTimes(1);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live.each(["Loading", "LoadFailed"] as const)(
  "sampling an attached popup does not overwrite intervening %s navigation",
  (nextStatus) =>
    Effect.scoped(
      Effect.gen(function* () {
        desktopRendersNext = true;
        const { tabId } = yield* ready;
        const manager = yield* Manager.PreviewManager;
        const events = yield* manager.subscribeEvents;
        const titleEntered = Promise.withResolvers<void>();
        const titleRelease = Promise.withResolvers<string>();
        yield* Effect.addFinalizer(() => Effect.sync(() => titleRelease.resolve("test page")));
        const url = "https://signin.example.test/";
        desktopPageSetup = async (context) => {
          await context.page.goto(url);
          context.page.title.mockImplementation(async () => {
            titleEntered.resolve();
            return titleRelease.promise;
          });
        };
        desktopPopupEvents.emit("created", {
          threadId: scope.thread.threadId,
          tabId,
          desktopHostId: "local",
          popupId: "navigation-during-sample",
          url,
        });
        yield* Effect.promise(() => titleEntered.promise);
        const page = desktopConnections[1]!.context.page;
        nativeNavigationReported = { status: nextStatus, completed: Promise.withResolvers<void>() };
        const request = {
          isNavigationRequest: () => true,
          frame: () => page,
          url: () => url,
          method: () => "GET",
          failure: () => ({ errorText: "net::ERR_CONNECTION_REFUSED" }),
        };
        page.emit(nextStatus === "Loading" ? "request" : "requestfailed", request);
        titleRelease.resolve("stale title");
        const changed = Option.getOrThrow(
          yield* Stream.fromSubscription(events).pipe(
            Stream.filter(
              (event) =>
                event.tabId !== tabId &&
                (nextStatus === "LoadFailed"
                  ? event.type === "failed"
                  : event.type === "navigated" && event.snapshot.navStatus._tag === nextStatus),
            ),
            Stream.runHead,
          ),
        );
        yield* Effect.promise(() => nativeNavigationReported!.completed.promise);
        expect(changed.type).toBe(nextStatus === "LoadFailed" ? "failed" : "navigated");
        const session = (yield* manager.list({ threadId: scope.thread.threadId })).sessions.find(
          (session) => session.tabId !== tabId,
        );
        expect(session?.navStatus._tag).toBe(nextStatus);
        // The error page's subsequent load must keep the failed status too.
        if (nextStatus === "LoadFailed") {
          page.emit("load");
          yield* Effect.promise(() => page.title.mock.results.at(-1)!.value);
          expect(
            (yield* manager.list({ threadId: scope.thread.threadId })).sessions.find(
              (session) => session.tabId !== tabId,
            )?.navStatus._tag,
          ).toBe("LoadFailed");
        }
      }),
    ).pipe(Effect.provide(layer)),
);

it.live("a native popup closed during opener reconnect never creates a phantom tab", () =>
  Effect.scoped(
    Effect.gen(function* () {
      desktopRendersNext = true;
      const { browser, broker, tabId } = yield* ready;
      yield* broker.invoke<void>({
        scope,
        tabId,
        operation: "setColorScheme",
        input: { colorScheme: "dark" },
      });
      const viewer = yield* browser.attachViewer(viewerInput(tabId, false));
      desktopDetaches.emit("detach", { threadId: scope.thread.threadId, tabId });
      let ending = yield* Queue.take(viewer.output);
      while (ending._tag !== "reconnect") ending = yield* Queue.take(viewer.output);
      nativeRenderingGate = Promise.withResolvers<void>();
      nativeRenderingEntered = Promise.withResolvers<void>();
      yield* Effect.addFinalizer(() => Effect.sync(() => nativeRenderingGate?.resolve()));
      const connecting = yield* Effect.scoped(browser.attachViewer(viewerInput(tabId, false))).pipe(
        Effect.forkScoped,
      );
      yield* Effect.promise(() => nativeRenderingEntered!.promise);
      const source = {
        threadId: scope.thread.threadId,
        tabId,
        desktopHostId: "local",
        popupId: "closed-before-source",
        url: "https://signin.example.test/",
      };
      nativePopupCreatedSeen = Promise.withResolvers<void>();
      desktopPopupEvents.emit("created", source);
      yield* Effect.promise(() => nativePopupCreatedSeen!.promise);
      nativePopupClosedSeen = Promise.withResolvers<void>();
      desktopPopupEvents.emit("closed", source);
      yield* Effect.promise(() => nativePopupClosedSeen!.promise);
      nativeRenderingGate.resolve();
      yield* Fiber.join(connecting);
      const status = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "status",
        input: {},
      });
      expect(status.tabs).toEqual([expect.objectContaining({ tabId })]);
      expect(popupBindings).toEqual([]);
      expect(popupClosures).toEqual([]);
      const manager = yield* Manager.PreviewManager;
      expect((yield* manager.list({ threadId: scope.thread.threadId })).sessions).toHaveLength(1);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("a request whose frame is not available yet is not a main navigation", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const page = contexts[0]!.page;
      const frameless = {
        url: () => "https://example.com/early",
        method: () => "GET",
        isNavigationRequest: () => true,
        frame: () => {
          throw new Error("Frame for this navigation request is not available");
        },
        failure: () => ({ errorText: "net::ERR_CONNECTION_REFUSED" }),
      };
      expect(() => page.emit("request", frameless)).not.toThrow();
      const statusAfterRequest = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "status",
        input: {},
      });
      expect(statusAfterRequest.loading).toBe(false);
      expect(() => page.emit("requestfailed", frameless)).not.toThrow();
      const status = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "status",
        input: {},
      });
      expect(status.loading).toBe(false);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect.each([
  {
    name: "hover burst before a click",
    inputs: [
      ...Array.from({ length: 120 }, (_, x) => ({
        type: "mouse",
        action: "move",
        x,
        buttons: 0,
        button: "none",
      })),
      { type: "mouse", action: "down", x: 119, buttons: 1, button: "left" },
      { type: "mouse", action: "up", x: 119, buttons: 0, button: "left" },
    ],
    expected: [
      { type: "mouseMoved", x: -1 },
      { type: "mouseMoved", x: 119 },
      { type: "mousePressed", x: 119 },
      { type: "mouseReleased", x: 119 },
    ],
  },
  {
    name: "wheel burst before a click",
    inputs: [
      ...Array.from({ length: 120 }, () => ({
        type: "wheel",
        x: 100,
        y: 200,
        deltaX: 0,
        deltaY: 12,
      })),
      { type: "mouse", action: "down", x: 100, buttons: 1, button: "left" },
      { type: "mouse", action: "up", x: 100, buttons: 0, button: "left" },
    ],
    expected: [
      { type: "mouseMoved", x: -1 },
      { type: "mouseWheel", x: 100, y: 200, deltaX: 0, deltaY: 1440 },
      { type: "mousePressed", x: 100 },
      { type: "mouseReleased", x: 100 },
    ],
  },
  {
    name: "modifier changes and drag points",
    inputs: [
      { type: "mouse", action: "move", x: 1, buttons: 0, button: "none" },
      { type: "mouse", action: "move", x: 2, buttons: 0, button: "none", modifiers: 2 },
      { type: "mouse", action: "move", x: 3, buttons: 0, button: "none", modifiers: 2 },
      { type: "mouse", action: "down", x: 3, buttons: 1, button: "left" },
      { type: "mouse", action: "move", x: 4, buttons: 1, button: "left" },
      { type: "mouse", action: "move", x: 5, buttons: 1, button: "left" },
      { type: "mouse", action: "up", x: 5, buttons: 0, button: "left" },
    ],
    expected: [
      { type: "mouseMoved", x: -1 },
      { type: "mouseMoved", x: 1, modifiers: 0 },
      { type: "mouseMoved", x: 3, modifiers: 2 },
      { type: "mousePressed", x: 3 },
      { type: "mouseMoved", x: 4 },
      { type: "mouseMoved", x: 5 },
      { type: "mouseReleased", x: 5 },
    ],
  },
])("orders streamed input correctly for $name", (testCase) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* viewer.input({ type: "takeControl" });
      const session = contexts[0]!.sessions.at(-1)!;
      const send = session.send.getMockImplementation()!;
      const started = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      yield* Effect.addFinalizer(() => Effect.sync(() => finish.resolve()));
      session.send.mockClear();
      session.send.mockImplementationOnce(async (method, input) => {
        started.resolve();
        await finish.promise;
        return send(method, input);
      });
      const running = yield* viewer
        .input({ type: "mouse", action: "move", x: -1, button: "none", buttons: 0 })
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Effect.promise(() => started.promise);
      const waiting = yield* Effect.forEach(testCase.inputs, (input) =>
        viewer.input(input).pipe(Effect.forkScoped({ startImmediately: true })),
      );
      finish.resolve();
      yield* Effect.forEach([running, ...waiting], Fiber.join);
      const dispatched = session.send.mock.calls.flatMap(([method, input]) =>
        method.startsWith("Input.") ? [input] : [],
      );
      expect(dispatched).toHaveLength(testCase.expected.length);
      expect(dispatched).toMatchObject(testCase.expected);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("only the controlling viewer's copy and cut keys reach its clipboard", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const watcher = yield* browser.attachViewer(viewerInput(tabId, false));
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* viewer.input({ type: "takeControl" });
      const clipboard = (queue: typeof viewer.output) =>
        Queue.clear(queue).pipe(
          Effect.map((items) => items.filter((item) => item._tag === "clipboard")),
        );
      pageCopy = "unprompted";
      yield* viewer.input({ type: "mouse", action: "move", x: 10, y: 10 });
      yield* viewer.input({ type: "wheel", x: 10, y: 10, deltaY: 40 });
      yield* viewer.input({ type: "key", action: "down", key: "v", code: "KeyV", modifiers: 4 });
      yield* viewer.input({ type: "unknown" });
      expect(yield* clipboard(viewer.output)).toEqual([]);
      keyCopy = "copied";
      yield* viewer.input({ type: "key", action: "down", key: "c", code: "KeyC", modifiers: 4 });
      const cdp = contexts[0]!.sessions.at(-1)!;
      expect(cdp.send).toHaveBeenCalledWith(
        "Input.dispatchKeyEvent",
        expect.objectContaining({ key: "c", commands: ["copy"] }),
      );
      expect(yield* clipboard(viewer.output)).toEqual([{ _tag: "clipboard", text: "copied" }]);
      keyCopy = "cut";
      yield* viewer.input({ type: "key", action: "down", key: "x", code: "KeyX", modifiers: 2 });
      expect(yield* clipboard(viewer.output)).toEqual([{ _tag: "clipboard", text: "cut" }]);
      pageCopy = "left over";
      keyCopy = "";
      yield* viewer.input({ type: "key", action: "down", key: "c", code: "KeyC", modifiers: 4 });
      expect(yield* clipboard(viewer.output)).toEqual([]);
      expect(yield* clipboard(watcher.output)).toEqual([]);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect.each([false])(
  "a page download is saved, offered to the controller, and listed for the agent (delete fails: %s)",
  (deleteFails) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { browser, broker, tabId } = yield* ready;
        const page = contexts[0]!.page;
        const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
        yield* viewer.input({ type: "takeControl" });
        yield* Queue.clear(viewer.output);
        const fs = yield* FileSystem.FileSystem;
        const original = `${yield* fs.makeTempDirectoryScoped()}/chromium-download`;
        yield* fs.writeFileString(original, "a,b");
        const released = Promise.withResolvers<void>();
        page.emit("download", {
          failure: async () => null,
          delete: async () => {
            try {
              if (deleteFails) throw new Error("context closed");
              await NodeFSP.rm(original);
            } finally {
              released.resolve();
            }
          },
          saveAs: (path: string) => NodeFSP.copyFile(original, path),
          suggestedFilename: () => "report.csv",
          url: () => 'data:text/csv;charset="a,b",a b\'c',
        });
        let offered = yield* Queue.take(viewer.output);
        while (offered._tag !== "download") offered = yield* Queue.take(viewer.output);
        expect(offered).toMatchObject({ _tag: "download", fileName: "report.csv", sizeBytes: 3 });
        yield* Effect.promise(() => released.promise);
        expect(yield* fs.exists(original)).toBe(deleteFails);
        const file = yield* browser.openDownload({
          threadId: scope.thread.threadId,
          tabId,
          downloadId: offered.id,
        });
        expect(Option.isSome(file) && file.value.fileName).toBe("report.csv");
        expect(yield* fs.readFileString(Option.getOrThrow(file).path)).toBe("a,b");
        if ((yield* HostProcess.Platform) !== "win32") {
          expect((yield* fs.stat(Option.getOrThrow(file).path)).mode & 0o777).toBe(0o600);
        }
        const status = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          tabId,
          operation: "status",
          input: {},
        });
        expect(status.downloads).toEqual([
          expect.objectContaining({
            fileName: "report.csv",
            sizeBytes: 3,
            url: "data:text/csv,…",
          }),
        ]);
        expect(
          Option.isNone(
            yield* browser.openDownload({
              threadId: scope.thread.threadId,
              tabId,
              downloadId: "guess",
            }),
          ),
        ).toBe(true);
        if ((yield* HostProcess.Platform) !== "win32") {
          const folder = (yield* Path.Path).dirname(Option.getOrThrow(file).path);
          yield* fs.chmod(folder, 0o755);
          page.emit("download", {
            failure: async () => null,
            delete: async () => {},
            saveAs: (path: string) => NodeFSP.writeFile(path, "c"),
            suggestedFilename: () => "again.csv",
            url: () => "https://example.test/again.csv",
          });
          let again = yield* Queue.take(viewer.output);
          while (again._tag !== "download") again = yield* Queue.take(viewer.output);
          expect((yield* fs.stat(folder)).mode & 0o777).toBe(0o700);
        }
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect("a tab showing a data: page reports its URL without the content", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const sibling = yield* broker.invoke<PreviewAutomationStatus>({
        scope: asSession("agent-b"),
        operation: "open",
        input: { reuseExistingTab: false, show: false },
      });
      yield* Effect.promise(() => contexts[1]!.page.goto("data:text/html,<p>SIBLING-SECRET</p>"));
      const manager = yield* Manager.PreviewManager;
      const events = yield* manager.subscribeEvents;
      yield* Effect.promise(() => contexts[0]!.page.goto("data:text/html,<p>SECRET-KEY</p>"));
      let event = yield* PubSub.take(events);
      while (
        event.type !== "navigated" ||
        event.tabId !== tabId ||
        event.snapshot.navStatus._tag !== "Success"
      ) {
        event = yield* PubSub.take(events);
      }
      const status = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "status",
        input: {},
      });
      expect(event.snapshot.navStatus).toMatchObject({ url: "data:text/html,…" });
      expect(status.url).toBe("data:text/html,…");
      expect(status.tabs?.find((entry) => entry.tabId === tabId)?.url).toBe("data:text/html,…");
      expect(status.tabs?.find((entry) => entry.tabId === sibling.tabId)?.url).toBe(
        "data:text/html,…",
      );
      expect(JSON.stringify([event, status])).not.toContain("SECRET-KEY");
      expect(JSON.stringify([event, status])).not.toContain("SIBLING-SECRET");
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("a restarted server removes the previous run's downloads and keeps its profiles", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const previousTab = path.join(stateDir, "server-browser", "downloads", "previous-tab");
      const profile = path.join(stateDir, "server-browser", "profiles", "default");
      yield* fs.makeDirectory(previousTab, { recursive: true });
      yield* fs.makeDirectory(profile, { recursive: true });
      yield* fs.writeFileString(path.join(previousTab, "report.csv"), "a,b");
      yield* fs.writeFileString(path.join(profile, "Preferences"), "{}");

      yield* Layer.build(ServerBrowser.layer);

      expect(yield* fs.exists(previousTab)).toBe(false);
      expect(yield* fs.readFileString(path.join(profile, "Preferences"))).toBe("{}");
    }),
  ).pipe(Effect.provide(dependencies)),
);

it.effect("a page's file picker goes to the controller and takes its uploaded files", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const page = contexts[0]!.page;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* viewer.input({ type: "takeControl" });
      const setFiles = vi.fn(async (_files: unknown) => {});
      page.emit("filechooser", {
        isMultiple: () => false,
        element: () => fileChooserElement(".csv"),
        setFiles,
      });
      let offered = yield* Queue.take(viewer.output);
      while (offered._tag !== "fileChooser") offered = yield* Queue.take(viewer.output);
      expect(offered).toMatchObject({ multiple: false, accept: ".csv" });
      const file = (name: string) => ({ name, mimeType: "text/csv", buffer: Buffer.from(name) });
      const answer = (chooserId: string) =>
        browser.answerFileChooser({
          threadId: scope.thread.threadId,
          tabId,
          chooserId,
          files: [file("a.csv"), file("b.csv")],
        });
      expect(yield* answer("other")).toBe(false);
      expect(yield* answer(offered.id)).toBe(true);
      expect(setFiles).toHaveBeenCalledExactlyOnceWith([file("a.csv")]);
      let closed = yield* Queue.take(viewer.output);
      while (closed._tag !== "fileChooserClosed") closed = yield* Queue.take(viewer.output);
      expect(closed.id).toBe(offered.id);
      expect(yield* answer(offered.id)).toBe(false);
    }),
  ).pipe(Effect.provide(layer)),
);

/** A controlling viewer on a real Chromium page; `click` presses and releases at a point. */
const realSelectPage = (html: string) =>
  Effect.gen(function* () {
    const chromiumBrowser = yield* Effect.acquireRelease(
      Effect.promise(() => chromium.launch({ headless: true })),
      (launched) => Effect.promise(() => launched.close()),
    );
    const context = yield* Effect.promise(() => chromiumBrowser.newContext());
    realContextOverride = context;
    const { browser, tabId } = yield* ready;
    const page = context.pages()[0]!;
    yield* Effect.promise(() => page.setContent(html));
    const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
    yield* viewer.input({ type: "takeControl" });
    yield* Queue.clear(viewer.output);
    const click = (x: number, y: number, modifiers = 0) =>
      Effect.gen(function* () {
        const press = { type: "mouse", button: "left", x, y, clickCount: 1, modifiers };
        yield* viewer.input({ ...press, action: "down", buttons: 1 });
        yield* viewer.input({ ...press, action: "up", buttons: 0 });
      });
    const output = (tag: string) =>
      Queue.clear(viewer.output).pipe(
        Effect.map((items) => items.filter((item) => (item as { _tag: string })._tag === tag)),
      ) as Effect.Effect<Array<{ _tag: string; id: string; options?: unknown }>>;
    const evaluate = (expression: string) => Effect.promise(() => page.evaluate(expression));
    return { page, viewer, click, output, evaluate };
  });

it.live("a click on a native select offers its options to the viewer and takes its choice", () =>
  Effect.scoped(
    Effect.gen(function* () {
      // Chromium draws the select popup outside the page, so the screencast never shows it.
      const { viewer, click, output, evaluate } = yield* realSelectPage(
        `<select style="position: absolute; left: 40px; top: 60px; width: 200px; height: 30px">
          <option>One</option><option disabled>Two</option><option selected>Three</option>
          <option>${"a".repeat(149)}😀</option>
        </select>
        <script>
          for (const type of ["input", "change"])
            document.querySelector("select").addEventListener(type, () => {
              document.body.dataset.events = (document.body.dataset.events ?? "") + type + " ";
            });
        </script>`,
      );
      yield* click(140, 75);
      const offers = yield* output("selectMenu");
      expect(offers, "the viewer is offered the select's options").toEqual([
        {
          _tag: "selectMenu",
          id: expect.any(String),
          options: [
            { label: "One", disabled: false },
            { label: "Two", disabled: true },
            { label: "Three", disabled: false },
            { label: "a".repeat(149), disabled: false },
          ],
          selectedIndex: 2,
          x: 40,
          y: 60,
          width: 200,
          height: 30,
        },
      ]);
      expect(
        yield* evaluate(`document.querySelector("select").matches(":open")`),
        "the native picker stays closed",
      ).toBe(false);
      const chosen = () =>
        evaluate(
          `({ value: document.querySelector("select").value, events: document.body.dataset.events ?? "" })`,
        );
      yield* viewer.input({ type: "selectMenu", id: "unknown", index: 0 });
      expect(yield* chosen()).toEqual({ value: "Three", events: "" });
      yield* viewer.input({ type: "selectMenu", id: offers[0]!.id, index: 0 });
      expect(yield* chosen()).toEqual({ value: "One", events: "input change " });
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("a desktop tab reports the size the desktop draws after a resize", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker } = yield* ready;
      const manager = yield* Manager.PreviewManager;
      const failReads = () => Promise.reject(new Error("Cannot find context with specified id"));
      desktopSizeAnswer = failReads;
      desktopRendersNext = true;
      const opened = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "open",
        input: { reuseExistingTab: false, show: false },
      });
      const tabId = PreviewTabId.make(opened.tabId!);
      const { context } = desktopConnections.at(-1)!;
      const cdp = context.sessions[0]!;
      const events = yield* manager.subscribeEvents;
      const status = broker
        .invoke<PreviewAutomationStatus>({ scope, tabId, operation: "status", input: {} })
        .pipe(Effect.map((result) => result.viewport));
      // The desktop draws the new size once the session update reaches it.
      const resize = (input: Record<string, unknown>, width: number, height: number) =>
        Effect.gen(function* () {
          const result = yield* broker
            .invoke<PreviewAutomationResizeResult>({ scope, tabId, operation: "resize", input })
            .pipe(Effect.forkScoped);
          let event = yield* PubSub.take(events);
          while (event.type !== "resized" || event.tabId !== tabId) {
            event = yield* PubSub.take(events);
          }
          Object.assign(context.cssViewport, { width, height });
          yield* Effect.promise(() => cdp.emitAsync("Page.frameResized"));
          return (yield* Fiber.join(result)).viewport;
        });

      // A size no read measured after the resize is unknown, never a default or the last one.
      expect(
        yield* resize({ mode: "freeform", width: 900, height: 600 }, 900, 600),
      ).toBeUndefined();
      // A hidden guest takes the new size only while the desktop paints it, which a capture asks for.
      expect(cdp.send).toHaveBeenCalledWith(
        "Page.captureScreenshot",
        expect.objectContaining({ clip: expect.anything() }),
      );
      desktopSizeAnswer = null;
      expect(yield* resize({ mode: "freeform", width: 1280, height: 760 }, 1280, 760)).toEqual({
        width: 1280,
        height: 760,
      });
      desktopSizeAnswer = failReads;
      expect(yield* status).toEqual({ width: 1280, height: 760 });
      expect(
        yield* resize({ mode: "freeform", width: 1000, height: 700 }, 1000, 700),
      ).toBeUndefined();
      desktopSizeAnswer = null;
      // A page can keep another size than the fixed one asked for; both report the page's.
      expect(yield* resize({ mode: "freeform", width: 844, height: 390 }, 560, 760)).toEqual({
        width: 560,
        height: 760,
      });
      expect(yield* status).toEqual({ width: 560, height: 760 });
      const unpainted = Promise.withResolvers<void>();
      heldStill = () => unpainted.promise;
      // Fill asks for no size, so a page that keeps its size without a resize is not undrawn.
      const kept = yield* broker
        .invoke<PreviewAutomationResizeResult>({
          scope,
          tabId,
          operation: "resize",
          input: { mode: "fill" },
        })
        .pipe(Effect.forkScoped);
      let keptEvent = yield* PubSub.take(events);
      while (keptEvent.type !== "resized" || keptEvent.tabId !== tabId) {
        keptEvent = yield* PubSub.take(events);
      }
      yield* TestClock.adjust("1 second");
      expect((yield* Fiber.join(kept)).viewport).toEqual({ width: 560, height: 760 });
      // A desktop that never draws the new size, such as a minimized window, fails the resize.
      const undrawn = yield* broker
        .invoke<PreviewAutomationResizeResult>({
          scope,
          tabId,
          operation: "resize",
          input: { mode: "freeform", width: 1440, height: 900 },
        })
        .pipe(Effect.exit, Effect.forkScoped);
      let undrawnEvent = yield* PubSub.take(events);
      while (undrawnEvent.type !== "resized" || undrawnEvent.tabId !== tabId) {
        undrawnEvent = yield* PubSub.take(events);
      }
      yield* TestClock.adjust("1 second");
      expect(Exit.isFailure(yield* Fiber.join(undrawn))).toBe(true);
      // The same size again still waits for a draw rather than reporting the old size.
      const retried = yield* broker
        .invoke<PreviewAutomationResizeResult>({
          scope,
          tabId,
          operation: "resize",
          input: { mode: "freeform", width: 1440, height: 900 },
        })
        .pipe(Effect.exit, Effect.forkScoped);
      let retriedEvent = yield* PubSub.take(events);
      while (retriedEvent.type !== "resized" || retriedEvent.tabId !== tabId) {
        retriedEvent = yield* PubSub.take(events);
      }
      yield* TestClock.adjust("1 second");
      expect(Exit.isFailure(yield* Fiber.join(retried))).toBe(true);
      heldStill = null;
      unpainted.resolve();
      expect(yield* resize({ mode: "fill" }, 1234, 700)).toEqual({ width: 1234, height: 700 });
      // No page resize or load since that read, so status answers without reading again.
      let reads = 0;
      desktopSizeAnswer = async () => {
        reads += 1;
        return { result: { value: { width: 1, height: 1 } } };
      };
      expect(yield* status).toEqual({ width: 1234, height: 700 });
      expect(reads).toBe(0);
      // A status during a read waits for it rather than answer the size before it.
      const pending = yield* Queue.unbounded<PromiseWithResolvers<Record<string, unknown>>>();
      const heldAnswer = () => {
        const read = Promise.withResolvers<Record<string, unknown>>();
        Queue.offerUnsafe(pending, read);
        return read.promise;
      };
      desktopSizeAnswer = heldAnswer;
      const answer = (width: number, height: number) => ({ result: { value: { width, height } } });
      const refill = broker
        .invoke<PreviewAutomationResizeResult>({
          scope,
          tabId,
          operation: "resize",
          input: { mode: "fill" },
        })
        .pipe(
          Effect.map((result) => result.viewport),
          Effect.forkScoped,
        );
      // Status reads the URL just before it picks the size.
      const url = context.page.url();
      using urlRead = vi.spyOn(context.page, "url");
      const startStatus = Effect.gen(function* () {
        const started = Promise.withResolvers<void>();
        urlRead.mockImplementationOnce(() => {
          started.resolve();
          return url;
        });
        const fiber = yield* Effect.forkScoped(status);
        yield* Effect.promise(() => started.promise);
        return fiber;
      });
      const filled = yield* refill;
      const read = yield* Queue.take(pending);
      const during = yield* startStatus;
      read.resolve(answer(1100, 650));
      expect(yield* Fiber.join(during)).toEqual({ width: 1100, height: 650 });
      expect(yield* Fiber.join(filled)).toEqual({ width: 1100, height: 650 });
      // A page resize during that read makes its answer old: status reads again, and the
      // resize result has no size.
      const outdated = yield* refill;
      const oldRead = yield* Queue.take(pending);
      const later = yield* startStatus;
      yield* Effect.promise(() => cdp.emitAsync("Page.frameResized"));
      desktopSizeAnswer = async () => answer(1000, 600);
      oldRead.resolve(answer(1100, 650));
      expect(yield* Fiber.join(later)).toEqual({ width: 1000, height: 600 });
      expect(yield* Fiber.join(outdated)).toBeUndefined();
      // So does a load during that read, which may have measured the page before it.
      desktopSizeAnswer = heldAnswer;
      const reloaded = yield* refill;
      const pageRead = yield* Queue.take(pending);
      const navigated = yield* startStatus;
      yield* Effect.promise(() => cdp.emitAsync("Page.loadEventFired"));
      desktopSizeAnswer = async () => answer(900, 560);
      pageRead.resolve(answer(1000, 600));
      expect(yield* Fiber.join(navigated)).toEqual({ width: 900, height: 560 });
      expect(yield* Fiber.join(reloaded)).toBeUndefined();
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("a stalled desktop viewer still gets its size, control and reconnect", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { tabId, viewer, context, resize } = yield* openDesktopViewer;
      const output =
        viewer.output as unknown as Queue.Queue<ServerBrowser.ServerBrowserViewerOutput>;
      // Ready once the sizes measured on attach and on a first resize both arrived.
      yield* resize(1920, 1080);
      expect(viewportSizes(yield* Queue.takeAll(viewer.output))).toEqual([
        "1920x1080",
        "1920x1080",
      ]);
      yield* Effect.promise(() => desktopDetachReady.promise);
      yield* viewer.input({ type: "takeControl" });
      context.page.emit("filechooser", {
        isMultiple: () => false,
        element: () => fileChooserElement(".csv"),
        setFiles: vi.fn(async () => {}),
      });
      let chooser = yield* Queue.take(viewer.output);
      while (chooser._tag !== "fileChooser") chooser = yield* Queue.take(viewer.output);
      yield* Queue.clear(viewer.output);
      // A resize compacts a full backlog but keeps control, the open picker and
      // one-time notifications in order.
      yield* viewer.input({ type: "takeControl" });
      const notifications: Array<ServerBrowser.ServerBrowserViewerOutput> = [
        { _tag: "fileChooserClosed", id: "chooser-0" },
        { _tag: "popup", tabId: "popup-1" },
        { _tag: "download", id: "download-1", fileName: "report.csv", sizeBytes: 3 },
        { _tag: "clipboard", text: "copied" },
      ];
      for (const item of notifications) Queue.offerUnsafe(output, item);
      let acked = stallViewer(viewer);
      yield* resize(1000, 600);
      expect(yield* Queue.takeAll(viewer.output)).toEqual([
        chooser,
        ...notifications,
        expect.objectContaining({ _tag: "control", controller: "you" }),
        { _tag: "viewport", width: 1000, height: 600 },
      ]);
      yield* acked;
      // A control change keeps only the newest size.
      yield* resize(900, 500);
      yield* resize(1200, 700);
      acked = stallViewer(viewer);
      yield* viewer.input({ type: "releaseControl" });
      expect(yield* Queue.takeAll(viewer.output)).toEqual([
        expect.objectContaining({ _tag: "control", controller: "unclaimed" }),
        { _tag: "viewport", width: 1200, height: 700 },
      ]);
      yield* acked;
      // Notifications that no longer fit go oldest first, never the size.
      let copies = 0;
      while (Queue.offerUnsafe(output, { _tag: "clipboard", text: `copy ${copies}` })) copies++;
      yield* resize(1000, 600);
      const compacted = yield* Queue.takeAll(viewer.output);
      expect(compacted.at(0)).toEqual({ _tag: "clipboard", text: "copy 1" });
      expect(compacted.at(-1)).toEqual({ _tag: "viewport", width: 1000, height: 600 });
      // The desktop takes the page back; a resize after it cannot bury the reconnect.
      acked = stallViewer(viewer);
      desktopDetaches.emit("detach", { threadId: scope.thread.threadId, tabId });
      yield* Effect.promise(() => desktopReleased.promise);
      yield* resize(1000, 600);
      expect(yield* Queue.takeAll(viewer.output)).toEqual([{ _tag: "reconnect" }]);
      yield* acked;
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("the tab the desktop shows is visible and picked for agents without a tab", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* Broker.PreviewAutomationBroker;
      const manager = yield* Manager.PreviewManager;
      yield* ServerBrowser.ServerBrowser;
      yield* Effect.yieldNow;
      const openDesktopTab = Effect.fn("openDesktopTab")(function* (url: string) {
        desktopRendersNext = true;
        const opened = yield* manager.open({
          threadId: scope.thread.threadId,
          url,
          runtime: "server",
        });
        const tabId = PreviewTabId.make(opened.tabId);
        yield* broker.invoke({ scope, tabId, operation: "status", input: {} });
        return tabId;
      });
      const recentTab = yield* openDesktopTab("http://localhost:5173/recent");
      const shownTab = yield* openDesktopTab("http://localhost:5173/shown");
      // Opened first and used last, so recency or insertion order alone picks it.
      yield* broker.invoke({ scope, tabId: recentTab, operation: "status", input: {} });

      shownDesktopTabs.add(shownTab);
      presentedDesktopTabs.add(shownTab);
      const status = yield* broker.invoke<PreviewAutomationStatus>({
        scope: asSession("agent-b"),
        operation: "status",
        input: {},
      });
      expect(status).toMatchObject({
        tabId: shownTab,
        visible: true,
        tabs: [
          expect.objectContaining({ tabId: recentTab, visible: false }),
          expect.objectContaining({ tabId: shownTab, visible: true }),
        ],
      });
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("an idle native popup stays open until deliberately closed", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const initial = 1_000_000;
      const clock = vi.spyOn(Date, "now").mockReturnValue(initial);
      yield* Effect.addFinalizer(() => Effect.sync(() => clock.mockRestore()));
      desktopRendersNext = true;
      const { browser, broker, tabId } = yield* ready;
      // Native popup lifetime follows its desktop window, even without a streamed viewer.
      yield* browser.attachViewer(viewerInput(tabId, false));
      const manager = yield* Manager.PreviewManager;
      const events = yield* manager.subscribeEvents;
      const source = {
        threadId: scope.thread.threadId,
        tabId,
        desktopHostId: "local",
        popupId: "idle-popup",
        url: "https://signin.example.test/",
      };
      desktopPopupEvents.emit("created", source);
      const popup = Option.getOrThrow(
        yield* Stream.fromSubscription(events).pipe(
          Stream.filter((event) => event.type === "opened" && event.tabId !== tabId),
          Stream.runHead,
        ),
      );
      yield* broker.invoke<void>({
        scope,
        tabId: popup.tabId,
        operation: "evaluate",
        input: { expression: "ready()" },
      });
      const expired = initial + 31 * 60_000;
      clock.mockReturnValue(expired);
      yield* TestClock.adjust("1 minute");
      expect(popupClosures).toHaveLength(0);
      expect(
        yield* broker.invoke({
          scope,
          tabId: popup.tabId,
          operation: "evaluate",
          input: { expression: "stillOpen()" },
        }),
      ).toBe("evaluated");
      yield* broker.invoke<void>({ scope, tabId: popup.tabId, operation: "close", input: {} });
      expect(popupClosures).toHaveLength(1);
      expect(
        (yield* manager.list({ threadId: scope.thread.threadId })).sessions.some(
          (session) => session.tabId === popup.tabId,
        ),
      ).toBe(false);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect.each(["layout-timeout", "surface-unsupported"] as const)(
  "reports native %s without dispatching the page mutation or evicting the host",
  (reason) =>
    Effect.scoped(
      Effect.gen(function* () {
        desktopRendersNext = true;
        const { broker, tabId } = yield* ready;
        surfaceCalls.length = 0;
        surfaceFailure = new DesktopBrowserTransportError({ reason });
        const error = yield* broker
          .invoke<void>({ scope, tabId, operation: "click", input: { locator: "button" } })
          .pipe(Effect.flip);
        expect(error).toMatchObject({
          _tag: "PreviewAutomationRemoteUnavailableError",
          cause: { detail: { reason } },
        });
        expect(desktopConnections[0]!.context.page.locator).not.toHaveBeenCalled();
        expect(surfaceCalls.map((call) => call.action)).toEqual(["acquire", "release"]);
        surfaceFailure = null;
        expect(
          yield* broker.invoke({ scope, tabId, operation: "evaluate", input: { expression: "1" } }),
        ).toBe("evaluated");
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect.each(["encoder acquisition", "encoder setup", "CDP acquisition"] as const)(
  "a canceled recording %s releases its queue and disposes late resources",
  (stage) =>
    Effect.scoped(
      Effect.gen(function* () {
        desktopRendersNext = true;
        const { broker, tabId } = yield* ready;
        surfaceCalls.length = 0;
        const gate = Promise.withResolvers<void>();
        if (stage === "encoder acquisition") encoderAcquireGate = gate;
        if (stage === "encoder setup") encoderSetupGate = gate;
        if (stage === "CDP acquisition") recordingCdpGate = gate;
        recordingStageEntered = Promise.withResolvers<void>();
        const started = yield* broker
          .invoke<void>({ scope, tabId, operation: "recordingStart", input: {}, timeoutMs: 200 })
          .pipe(Effect.flip, Effect.forkScoped);
        yield* Effect.promise(() => recordingStageEntered!.promise);
        const disposed = Promise.withResolvers<void>();
        const lateResource =
          stage === "CDP acquisition"
            ? desktopConnections[0]!.context.sessions.at(-1)!.detach
            : encoderPages[0]!.close;
        lateResource.mockImplementation(async () => {
          disposed.resolve();
        });
        yield* Effect.addFinalizer(() => Effect.sync(() => gate.resolve()));
        const recordingLease = surfaceCalls[1]!.leaseId;
        yield* TestClock.adjust(180);
        expect(yield* Fiber.join(started)).toMatchObject({ _tag: "PreviewAutomationTimeoutError" });
        // Neither control nor capture waits for the resource that has not answered.
        const snapshot = yield* broker.invoke<PreviewAutomationSnapshot>({
          scope,
          tabId,
          operation: "snapshot",
          input: { includeImage: false },
        });
        expect(snapshot.title).toBe("test page");
        expect(
          surfaceCalls.filter((call) => call.leaseId === recordingLease).map((call) => call.action),
        ).toEqual(["acquire", "release"]);
        gate.resolve();
        yield* Effect.promise(() => disposed.promise);
        expect(
          desktopConnections[0]!.context.sessions.some((session) =>
            session.send.mock.calls.some(([method]) => method === "Page.startScreencast"),
          ),
        ).toBe(false);
        const stopped = yield* broker
          .invoke<void>({ scope, tabId, operation: "recordingStop", input: {} })
          .pipe(Effect.flip);
        expect(stopped).toMatchObject({
          _tag: "PreviewAutomationExecutionError",
          cause: { _tag: "PreviewAutomationRecordingNotActiveError" },
        });
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect("a canceled recording stop closes its encoder without pinning subsequent captures", () =>
  Effect.scoped(
    Effect.gen(function* () {
      desktopRendersNext = true;
      const { broker, tabId } = yield* ready;
      yield* broker.invoke({ scope, tabId, operation: "recordingStart", input: {} });
      const encoder = encoderPages[0]!;
      const entered = Promise.withResolvers<void>();
      const stalled = Promise.withResolvers<never>();
      encoder.evaluate.mockImplementationOnce(async () => {
        entered.resolve();
        return stalled.promise;
      });
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => stalled.reject(new Error("late encoder reply"))),
      );
      const stopping = yield* broker
        .invoke<void>({ scope, tabId, operation: "recordingStop", input: {}, timeoutMs: 200 })
        .pipe(Effect.flip, Effect.forkScoped);
      yield* Effect.promise(() => entered.promise);
      yield* TestClock.adjust(180);
      expect(yield* Fiber.join(stopping)).toMatchObject({ _tag: "PreviewAutomationTimeoutError" });
      const snapshot = yield* broker.invoke<PreviewAutomationSnapshot>({
        scope,
        tabId,
        operation: "snapshot",
        input: {},
      });
      expect(snapshot.screenshot).toBeDefined();
      expect(encoder.close).toHaveBeenCalled();
      const stopped = yield* broker
        .invoke<void>({ scope, tabId, operation: "recordingStop", input: {} })
        .pipe(Effect.flip);
      expect(stopped).toMatchObject({
        _tag: "PreviewAutomationExecutionError",
        cause: { _tag: "PreviewAutomationRecordingNotActiveError" },
      });
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("a canceled snapshot pause cannot pin the viewer or tab queue", () =>
  Effect.scoped(
    Effect.gen(function* () {
      desktopRendersNext = true;
      const { broker, browser, tabId } = yield* ready;
      yield* browser.attachViewer(viewerInput(tabId, false));
      const session = desktopConnections[0]!.context.sessions.at(-1)!;
      const send = session.send.getMockImplementation()!;
      const entered = Promise.withResolvers<void>();
      const stalled = Promise.withResolvers<Record<string, unknown>>();
      let stalledOnce = false;
      session.send.mockImplementation(async (method, input) => {
        if (method === "Page.stopScreencast" && !stalledOnce) {
          stalledOnce = true;
          entered.resolve();
          return stalled.promise;
        }
        return send(method, input);
      });
      yield* Effect.addFinalizer(() => Effect.sync(() => stalled.resolve({})));
      const snapshot = yield* broker
        .invoke<PreviewAutomationSnapshot>({
          scope,
          tabId,
          operation: "snapshot",
          input: {},
          timeoutMs: 200,
        })
        .pipe(Effect.flip, Effect.forkScoped);
      yield* Effect.promise(() => entered.promise);
      yield* TestClock.adjust(180);
      expect(yield* Fiber.join(snapshot)).toMatchObject({ _tag: "PreviewAutomationTimeoutError" });
      // Resume resets its parameter queue while the abandoned stop still has no reply.
      const fresh = yield* broker.invoke<PreviewAutomationSnapshot>({
        scope,
        tabId,
        operation: "snapshot",
        input: {},
      });
      expect(fresh.screenshot).toBeDefined();
      expect(session.send).toHaveBeenCalledWith("Page.startScreencast", expect.anything());
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("a canceled remote URL resolution never dispatches delayed navigation", () =>
  Effect.scoped(
    Effect.gen(function* () {
      profileCatalogue = {
        desktopHostId: "remote-desktop",
        profiles: [{ id: "work", name: "Work", kind: "persistent" }],
        defaultProfileId: "work",
      };
      desktopRendersNext = true;
      const { broker, tabId } = yield* ready;
      remoteUrlGate = Promise.withResolvers<void>();
      remoteUrlEntered = Promise.withResolvers<void>();
      const gate = remoteUrlGate;
      yield* Effect.addFinalizer(() => Effect.sync(() => gate.resolve()));
      const navigating = yield* broker
        .invoke<void>({
          scope,
          tabId,
          operation: "navigate",
          input: { url: "http://localhost:3000/late" },
          timeoutMs: 200,
        })
        .pipe(Effect.flip, Effect.forkScoped);
      yield* Effect.promise(() => remoteUrlEntered!.promise);
      yield* TestClock.adjust(180);
      expect(yield* Fiber.join(navigating)).toMatchObject({
        _tag: "PreviewAutomationTimeoutError",
      });
      expect(
        yield* broker.invoke({ scope, tabId, operation: "evaluate", input: { expression: "1" } }),
      ).toBe("evaluated");
      gate.resolve();
      yield* broker.invoke({ scope, tabId, operation: "evaluate", input: { expression: "2" } });
      expect(desktopConnections[0]!.context.page.goto).not.toHaveBeenCalled();
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("keeps a native recording surface acquired until its tab closes", () =>
  Effect.scoped(
    Effect.gen(function* () {
      desktopRendersNext = true;
      const { broker, tabId } = yield* ready;
      surfaceCalls.length = 0;
      yield* broker.invoke({ scope, tabId, operation: "recordingStart", input: {} });
      expect(surfaceCalls.map((call) => call.action)).toEqual(["acquire", "acquire", "release"]);
      const recordingLease = surfaceCalls[1]!.leaseId;
      expect(recordingLease).not.toBe(surfaceCalls[0]!.leaseId);
      expect(surfaceCalls.filter((call) => call.leaseId === recordingLease)).toHaveLength(1);
      yield* broker.invoke({ scope, tabId, operation: "close", input: {} });
      expect(
        surfaceCalls.filter((call) => call.leaseId === recordingLease).map((call) => call.action),
      ).toEqual(["acquire", "release"]);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("keeps a native viewer paintable for its scoped lifetime", () =>
  Effect.scoped(
    Effect.gen(function* () {
      desktopRendersNext = true;
      const { browser, tabId } = yield* ready;
      surfaceCalls.length = 0;
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* browser.attachViewer(viewerInput(tabId, false));
          expect(surfaceCalls.map((call) => call.action)).toEqual(["acquire"]);
        }),
      );
      expect(surfaceCalls.map((call) => call.action)).toEqual(["acquire", "release"]);
      expect(surfaceCalls[0]!.leaseId).toBe(surfaceCalls[1]!.leaseId);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("keeps a background native tab paintable through snapshot and geometry actions", () =>
  Effect.scoped(
    Effect.gen(function* () {
      desktopRendersNext = true;
      const { broker, tabId } = yield* ready;
      const page = desktopConnections[0]!.context.page;
      surfaceCalls.length = 0;
      page.locator.mockReturnValueOnce({
        scrollIntoViewIfNeeded: async () => {},
        boundingBox: async () => ({ x: 20, y: 20, width: 80, height: 30 }),
        click: async () => {},
      } as never);
      yield* broker.invoke({ scope, tabId, operation: "click", input: { locator: "button" } });
      yield* broker.invoke({ scope, tabId, operation: "snapshot", input: {} });
      expect(surfaceCalls.map((call) => call.action)).toEqual([
        "acquire",
        "release",
        "acquire",
        "release",
      ]);
      expect(surfaceCalls[0]!.leaseId).toBe(surfaceCalls[1]!.leaseId);
      expect(surfaceCalls[2]!.leaseId).toBe(surfaceCalls[3]!.leaseId);
      expect(surfaceCalls[0]!.leaseId).not.toBe(surfaceCalls[2]!.leaseId);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("reports the native renderer's applied resize instead of a fallback viewport", () =>
  Effect.scoped(
    Effect.gen(function* () {
      desktopRendersNext = true;
      const { broker, tabId } = yield* ready;
      const manager = yield* Manager.PreviewManager;
      const events = yield* manager.subscribeEvents;
      desktopSizeAnswer = async () => ({ result: { value: { width: 390, height: 844 } } });
      const resizing = yield* broker
        .invoke<{ viewport: { width: number; height: number } }>({
          scope,
          tabId,
          operation: "resize",
          input: { width: 390, height: 844 },
        })
        .pipe(Effect.forkScoped);
      let event = yield* PubSub.take(events);
      while (event.type !== "resized" || event.tabId !== tabId) event = yield* PubSub.take(events);
      yield* Effect.promise(() =>
        desktopConnections[0]!.context.sessions[0]!.emitAsync("Page.frameResized"),
      );
      const resized = yield* Fiber.join(resizing);
      expect(resized.viewport).toEqual({ width: 390, height: 844 });
      expect(desktopConnections[0]!.context.page.setViewportSize).not.toHaveBeenCalled();
      expect(surfaceCalls.find((call) => call.viewport)).toMatchObject({
        action: "acquire",
        viewport: { _tag: "freeform", width: 390, height: 844 },
      });
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("a timed-out native snapshot preserves its connection and leaves both tabs usable", () =>
  Effect.scoped(
    Effect.gen(function* () {
      desktopRendersNext = true;
      const { broker, tabId } = yield* ready;
      desktopRendersNext = true;
      const second = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "open",
        input: { reuseExistingTab: false, show: false },
      });
      const entered = Promise.withResolvers<void>();
      const stalled = Promise.withResolvers<Record<string, unknown>>();
      yield* Effect.addFinalizer(() => Effect.sync(() => stalled.resolve({ data: "late" })));
      const session = desktopConnections[0]!.context.sessions[0]!;
      const send = session.send.getMockImplementation()!;
      session.send.mockImplementation(async (method, input) => {
        if (method === "Page.captureScreenshot") {
          entered.resolve();
          return stalled.promise;
        }
        return send(method, input);
      });
      const snapshot = yield* broker
        .invoke<PreviewAutomationSnapshot>({
          scope,
          tabId,
          operation: "snapshot",
          input: {},
          timeoutMs: 200,
        })
        .pipe(Effect.flip, Effect.forkScoped);
      yield* Effect.promise(() => entered.promise);
      yield* TestClock.adjust(180);
      expect(yield* Fiber.join(snapshot)).toMatchObject({
        _tag: "PreviewAutomationTimeoutError",
      });
      expect(releasedDesktopTabs).toEqual([]);
      expect(
        yield* broker.invoke({
          scope,
          tabId: PreviewTabId.make(second.tabId!),
          operation: "evaluate",
          input: { expression: "1" },
        }),
      ).toBe("evaluated");
      // A failed read releases the queue without replacing either native guest.
      expect(
        yield* broker.invoke({ scope, tabId, operation: "evaluate", input: { expression: "2" } }),
      ).toBe("evaluated");
      expect(desktopConnections).toHaveLength(2);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect(
  "agents read a human's tab with no arguments and act on it only while nobody drives",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const browser = yield* ServerBrowser.ServerBrowser;
        const broker = yield* Broker.PreviewAutomationBroker;
        const manager = yield* Manager.PreviewManager;
        yield* Effect.yieldNow;
        const opened = yield* manager.open({
          threadId: scope.thread.threadId,
          url: "http://localhost:5173/mine",
          runtime: "server",
        });
        const tabId = PreviewTabId.make(opened.tabId);
        const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
        const status = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          operation: "status",
          input: {},
        });
        expect(status).toMatchObject({
          tabId,
          control: { owner: "human", ownedByCaller: false },
        });
        expect(status.tabs).toEqual([
          expect.objectContaining({ tabId, owner: "human", ownedByCaller: false, visible: true }),
        ]);
        const evaluated = yield* broker
          .invoke<void>({ scope, operation: "evaluate", input: { expression: "read()" } })
          .pipe(Effect.flip);
        expect(evaluated).toMatchObject({
          _tag: "PreviewAutomationControlInterruptedError",
          reason: "humanControl",
        });
        yield* broker.invoke<PreviewAutomationSnapshot>({
          scope,
          tabId,
          operation: "snapshot",
          input: {},
        });
        const refused = yield* broker
          .invoke<void>({
            scope,
            tabId,
            operation: "navigate",
            input: { url: "http://localhost:5173/agent" },
          })
          .pipe(Effect.flip);
        expect(refused).toMatchObject({
          _tag: "PreviewAutomationControlInterruptedError",
          reason: "humanControl",
        });
        yield* viewer.input({ type: "releaseControl" });
        const released = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          tabId,
          operation: "status",
          input: {},
        });
        expect(released.control).toMatchObject({ owner: "unclaimed", ownedByCaller: false });
        yield* broker.invoke({
          scope,
          tabId,
          operation: "navigate",
          input: { url: "http://localhost:5173/agent" },
        });
        expect(contexts[0]!.page.goto).toHaveBeenCalledWith(
          "http://localhost:5173/agent",
          expect.anything(),
        );
        yield* viewer.input({ type: "takeControl" });
        const retaken = yield* broker
          .invoke<void>({ scope, tabId, operation: "press", input: { key: "Enter" } })
          .pipe(Effect.flip);
        expect(retaken).toMatchObject({ reason: "humanControl" });
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect("preview_open reports a tab it shows as visible once the client attaches", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const browser = yield* ServerBrowser.ServerBrowser;
      const broker = yield* Broker.PreviewAutomationBroker;
      const manager = yield* Manager.PreviewManager;
      const events = yield* manager.subscribeEvents;
      yield* Effect.yieldNow;
      // Like a real client, the stream attaches asynchronously after the reveal request arrives.
      yield* Effect.gen(function* () {
        let event;
        do event = yield* PubSub.take(events);
        while (event.type !== "navigated" || !event.snapshot.revealRequest);
        yield* browser.attachViewer(viewerInput(event.tabId, false)).pipe(Effect.forkScoped);
      }).pipe(Effect.forkScoped);

      const opened = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "open",
        input: { reuseExistingTab: false, open: true },
      });

      expect(opened.visible).toBe(true);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("browser automation stays available without an open tab", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const emptyScope = {
        ...scope,
        thread: { ...scope.thread, threadId: ThreadId.make("empty-browser-thread") },
      };
      const empty = yield* broker.invoke<PreviewAutomationStatus>({
        scope: emptyScope,
        operation: "status",
        input: {},
      });
      expect(empty).toMatchObject({ available: true, visible: false, tabId: null });
      yield* broker.invoke({ scope, tabId, operation: "close", input: {} });
      const closed = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "status",
        input: {},
      });
      expect(closed).toMatchObject({ available: true, visible: false, tabId: null });
      expect(contexts).toHaveLength(1);
      const reopened = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "open",
        input: { open: false },
      });
      expect(reopened.available).toBe(true);
      expect(reopened.tabId).not.toBeNull();
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("a session's own tab stays its default while other sessions' tabs are listed", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const other = yield* broker.invoke<PreviewAutomationStatus>({
        scope: asSession("agent-b"),
        operation: "open",
        input: { reuseExistingTab: false, show: false },
      });
      const status = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "status",
        input: {},
      });
      expect(status.tabId).toBe(tabId);
      expect(status.tabs).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ tabId, owner: "agent", ownedByCaller: true }),
          expect.objectContaining({ tabId: other.tabId, owner: "agent", ownedByCaller: false }),
        ]),
      );
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect(
  "preview_open picks a reported profile by id or name and defaults to the reported one",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const browser = yield* ServerBrowser.ServerBrowser;
        const broker = yield* Broker.PreviewAutomationBroker;
        const manager = yield* Manager.PreviewManager;
        yield* Effect.yieldNow;
        const reportProfiles = yield* browser.profileReporter;
        yield* reportProfiles({
          profiles: [{ id: "profile-work", name: "Work", kind: "persistent" }],
          defaultProfileId: "profile-work",
        });
        const openWith = (profileId?: string) =>
          broker.invoke<PreviewAutomationStatus>({
            scope,
            operation: "open",
            input: {
              reuseExistingTab: false,
              show: false,
              ...(profileId === undefined ? {} : { profileId }),
            },
          });
        const byDefault = yield* openWith();
        const byName = yield* openWith("WORK");
        const byId = yield* openWith("incognito");
        const { sessions } = yield* manager.list({ threadId: scope.thread.threadId });
        const profileOf = (tabId: string | null) =>
          sessions.find((session) => session.tabId === tabId)?.profileId;
        expect(profileOf(byDefault.tabId)).toBe("profile-work");
        expect(profileOf(byName.tabId)).toBe("profile-work");
        expect(profileOf(byId.tabId)).toBe("incognito");
        expect(contextRequests).toEqual([
          { profileId: "profile-work", isolated: false },
          { profileId: "profile-work", isolated: false },
          { profileId: "incognito", isolated: true },
        ]);
        expect(byDefault).toMatchObject({
          defaultProfileId: "profile-work",
          profiles: [
            { id: "default", name: "Default" },
            { id: "incognito", name: "Incognito", incognito: true },
            { id: "profile-work", name: "Work" },
          ],
        });
        const unknown = yield* openWith("Personal").pipe(Effect.flip);
        expect(unknown).toMatchObject({
          _tag: "PreviewAutomationExecutionError",
          reason:
            'No browser profile is named "Personal". Use one of: Default (id default), Incognito (id incognito), Work (id profile-work).',
        });
      }),
    ).pipe(Effect.provide(layer)),
);

// Holds the next profile save at its temp-file cleanup, after the rename, until released.
const gateSaveCleanup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const cleanupStarted = yield* Deferred.make<void>();
  const releaseCleanup = yield* Deferred.make<void>();
  let paused = false;
  return {
    cleanupStarted,
    releaseCleanup,
    pauseNext: () => {
      paused = true;
    },
    fs: FileSystem.FileSystem.of({
      ...fs,
      remove: (target, options) =>
        fs.remove(target, options).pipe(
          Effect.tap(() => {
            if (!paused) return Effect.void;
            paused = false;
            return Deferred.succeed(cleanupStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseCleanup)),
            );
          }),
        ),
    }),
  };
});

it.effect(
  "an agent opens a reported profile after a restart, before any client reports again",
  () =>
    Effect.gen(function* () {
      const gate = yield* gateSaveCleanup;
      const persistent = (name: string) =>
        ({ id: `profile-${name.toLowerCase()}`, name, kind: "persistent" }) as const;
      // Together the two clients report more profiles than one report may hold.
      const fromA = [
        persistent("Work"),
        ...Array.from({ length: 12 }, (_, n) => persistent(`A${n}`)),
      ];
      const fromB = [
        persistent("Shared"),
        ...Array.from({ length: 12 }, (_, n) => persistent(`B${n}`)),
      ];
      yield* Effect.gen(function* () {
        const browser = yield* ServerBrowser.ServerBrowser;
        const clientA = yield* Scope.make();
        const reportFromA = yield* browser.profileReporter.pipe(
          Effect.provideService(Scope.Scope, clientA),
        );
        const reportFromB = yield* browser.profileReporter;
        const reportFromC = yield* browser.profileReporter;
        yield* reportFromA({ profiles: fromA, defaultProfileId: "profile-work" });
        gate.pauseNext();
        const savingB = yield* reportFromB({
          profiles: fromB,
          defaultProfileId: "profile-shared",
        }).pipe(Effect.forkScoped({ startImmediately: true }));
        // A save that ends without reaching the gate fails the test instead of hanging it.
        yield* Effect.raceFirst(
          Deferred.await(gate.cleanupStarted),
          Fiber.join(savingB).pipe(
            Effect.andThen(Effect.die("save finished before the cleanup gate")),
          ),
        );
        // C's save waits behind B's while the client that reported Work disconnects, as at shutdown.
        const savingC = yield* reportFromC({
          profiles: [],
          defaultProfileId: "profile-shared",
        }).pipe(Effect.forkScoped({ startImmediately: true }));
        yield* Scope.close(clientA, Exit.void);
        yield* Deferred.succeed(gate.releaseCleanup, undefined);
        yield* Fiber.join(savingB);
        yield* Fiber.join(savingC);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.fresh(ServerBrowser.layer).pipe(
            Layer.provide(Layer.succeed(FileSystem.FileSystem, gate.fs)),
          ),
        ),
      );

      const restarted = yield* Effect.gen(function* () {
        const broker = yield* Broker.PreviewAutomationBroker;
        yield* ServerBrowser.ServerBrowser;
        yield* Effect.yieldNow;
        return yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          operation: "open",
          input: { reuseExistingTab: false, show: false, profileId: "Work" },
        });
      }).pipe(Effect.provide(Layer.fresh(ServerBrowser.layer)));

      expect(contextRequests).toEqual([{ profileId: "profile-work", isolated: false }]);
      expect(restarted.tabs).toMatchObject([{ profileId: "profile-work" }]);
      expect(restarted).toMatchObject({
        defaultProfileId: "profile-shared",
        profiles: [
          { id: "default", name: "Default" },
          { id: "incognito", name: "Incognito", incognito: true },
          ...[...fromA, ...fromB].map(({ id, name }) => ({ id, name })),
        ],
      });
    }).pipe(Effect.provide(dependencies)),
);

it.effect("failed session and browser launches release capacity, as does closing a tab", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const manager = yield* Manager.PreviewManager;
      const open = broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "open",
        input: { reuseExistingTab: false, show: false },
      });
      for (let count = 1; count < 7; count++) yield* open;
      const failSession = vi
        .spyOn(manager, "open")
        .mockImplementationOnce(() => Effect.die(new Error("session creation failed")));
      yield* Effect.addFinalizer(() => Effect.sync(() => failSession.mockRestore()));
      expect(yield* open.pipe(Effect.result)).toMatchObject({ _tag: "Failure" });
      failSession.mockRestore();
      const events = yield* manager.subscribeEvents;
      contextFailure = new Error("Chromium launch failed");
      expect(yield* open.pipe(Effect.result)).toMatchObject({ _tag: "Failure" });
      let failedSession = yield* PubSub.take(events);
      while (failedSession.type !== "opened") failedSession = yield* PubSub.take(events);
      // A failed launch must not leave a session a viewer can relaunch past the budget.
      expect((yield* manager.list({ threadId: scope.thread.threadId })).sessions).toHaveLength(7);
      contextFailure = null;
      pageSetupFailure = new Error("Target page, context or browser has been closed");
      expect(yield* open.pipe(Effect.result)).toMatchObject({ _tag: "Failure" });
      pageSetupFailure = null;
      // Setup that fails after the page exists must not leave the page or its context open.
      expect(contexts.at(-1)!.close).toHaveBeenCalled();
      expect(contexts.at(-1)!.page.isClosed()).toBe(true);
      expect((yield* manager.list({ threadId: scope.thread.threadId })).sessions).toHaveLength(7);
      expect((yield* open).available).toBe(true);
      expect(yield* open.pipe(Effect.flip)).toMatchObject({ reason: "tabLimit" });
      expect(
        yield* broker
          .invoke<PreviewAutomationStatus>({
            scope,
            tabId: PreviewTabId.make(failedSession.tabId),
            operation: "open",
            input: { show: false },
          })
          .pipe(Effect.flip),
      ).toMatchObject({ _tag: "PreviewAutomationTabNotFoundError" });
      const browser = yield* ServerBrowser.ServerBrowser;
      expect(
        yield* browser.attachViewer(viewerInput(failedSession.tabId, false)).pipe(Effect.flip),
      ).toMatchObject({ _tag: "ServerBrowserTabNotFoundError" });
      yield* broker.invoke({ scope, tabId, operation: "close", input: {} });
      expect((yield* open).available).toBe(true);
      const status = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "status",
        input: {},
      });
      expect(status.tabs).toHaveLength(8);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("a full server takes back the slot of the longest idle agent tab nobody views", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* Broker.PreviewAutomationBroker;
      const manager = yield* Manager.PreviewManager;
      yield* ServerBrowser.ServerBrowser;
      yield* Effect.yieldNow;
      const now = vi.spyOn(Date, "now").mockReturnValue(0);
      yield* Effect.addFinalizer(() => Effect.sync(() => now.mockRestore()));
      const open = (providerSessionId: string) => {
        desktopRendersNext = true;
        return broker.invoke<PreviewAutomationStatus>({
          scope: asSession(providerSessionId),
          operation: "open",
          input: { reuseExistingTab: false, open: false },
        });
      };
      const opened: Array<string> = [];
      for (let index = 0; index < 32; index++) {
        now.mockReturnValue(index);
        opened.push((yield* open(`agent-${Math.floor(index / 8)}`)).tabId!);
      }

      now.mockReturnValue(100);
      yield* broker.invoke<PreviewAutomationStatus>({
        scope: asSession("agent-observer"),
        operation: "status",
        tabId: PreviewTabId.make(opened[0]!),
        input: {},
      });

      // Inside the idle window every desktop tab keeps its slot.
      now.mockReturnValue(29 * 60 * 1000);
      expect(yield* open("agent-new").pipe(Effect.flip)).toMatchObject({ reason: "tabLimit" });
      expect(releasedDesktopTabs).toEqual([]);

      now.mockReturnValue(31 * 60 * 1000);
      // A session at its own limit couldn't use a freed slot, so nothing closes for it.
      expect(yield* open("agent-3").pipe(Effect.flip)).toMatchObject({ reason: "tabLimit" });
      expect(releasedDesktopTabs).toEqual([]);
      // Tabs a desktop window shows keep their slots however long they sit idle.
      for (const tabId of opened) shownDesktopTabs.add(tabId);
      expect(yield* open("agent-new").pipe(Effect.flip)).toMatchObject({ reason: "tabLimit" });
      expect(releasedDesktopTabs).toEqual([]);
      shownDesktopTabs.clear();
      shownDesktopTabs.add(opened[1]!);
      desktopConnections[2]!.context.page.beforeUnload = "listen";
      const events = yield* manager.subscribeEvents;
      const releases = yield* Queue.unbounded<string>();
      const recordRelease = (tabId: string) => Queue.offerUnsafe(releases, tabId);
      desktopDetaches.on("release", recordRelease);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => desktopDetaches.off("release", recordRelease)),
      );
      const fresh = yield* open("agent-new");
      expect(fresh.tabId).toBeDefined();
      expect(yield* Queue.take(releases)).toBe(opened[2]);
      expect(desktopConnections[2]!.context.page.unloadEvents).toEqual([
        "beforeunload",
        "pagehide",
        "visibilitychange",
      ]);
      yield* Stream.fromSubscription(events).pipe(
        Stream.filter((event) => event.type === "closed" && event.tabId === opened[2]),
        Stream.runHead,
      );
      expect(releasedDesktopTabs).toEqual([opened[2]]);
      const { sessions } = yield* manager.list({ threadId: scope.thread.threadId });
      expect(sessions.map((session) => session.tabId).toSorted()).toEqual(
        [...opened.filter((tabId) => tabId !== opened[2]), fresh.tabId!].toSorted(),
      );

      // A second open must reclaim a different tab while the first page is unloading.
      const closingPage = desktopConnections[3]!.context.page;
      closingPage.beforeUnload = "listen";
      closingPage.unloadGate = Promise.withResolvers<void>();
      const closeRequests = yield* Queue.unbounded<void>();
      const close = manager.close;
      const closeSpy = vi
        .spyOn(manager, "close")
        .mockImplementation((input) =>
          Queue.offer(closeRequests, undefined).pipe(Effect.andThen(close(input))),
        );
      yield* Effect.addFinalizer(() => Effect.sync(() => closeSpy.mockRestore()));
      const firstOpen = yield* open("agent-concurrent").pipe(Effect.forkScoped);
      yield* Queue.take(closeRequests);
      yield* Effect.promise(() => closingPage.pagehideWatched.promise);
      const secondOpen = yield* open("agent-concurrent").pipe(Effect.forkScoped);
      yield* Queue.take(closeRequests);
      closingPage.unloadGate.resolve();
      const concurrent = yield* Effect.all([Fiber.join(firstOpen), Fiber.join(secondOpen)]);
      expect(concurrent.every((status) => status.available)).toBe(true);
      const remaining = (yield* manager.list({ threadId: scope.thread.threadId })).sessions;
      expect(remaining).toHaveLength(32);
      const closedBeforeReturn = yield* Deferred.make<void>();
      const finishClose = yield* Deferred.make<void>();
      let heldClose = false;
      closeSpy.mockImplementation((input) => {
        const hold = !heldClose;
        heldClose = true;
        return close(input).pipe(
          Effect.andThen(
            hold
              ? Deferred.succeed(closedBeforeReturn, undefined).pipe(
                  Effect.andThen(Deferred.await(finishClose)),
                )
              : Effect.void,
          ),
        );
      });
      const reclaimingOpen = yield* open("agent-reclaiming").pipe(Effect.forkScoped);
      yield* Deferred.await(closedBeforeReturn);
      const takingFreedSlot = yield* open("agent-taking-free-slot");
      expect(takingFreedSlot.available).toBe(true);
      yield* Deferred.succeed(finishClose, undefined);
      expect((yield* Fiber.join(reclaimingOpen)).available).toBe(true);
      expect((yield* manager.list({ threadId: scope.thread.threadId })).sessions).toHaveLength(32);
      expect(remaining.some((session) => session.tabId === opened[3])).toBe(false);
      expect(remaining.some((session) => session.tabId === opened[4])).toBe(false);
    }),
  ).pipe(Effect.provide(layer)),
);

const certificateError = {
  url: "https://device.local/",
  code: -202,
  description: "ERR_CERT_AUTHORITY_INVALID",
};
const dataUrl = `data:text/html,${"PAYLOAD".repeat(300)}`;

it.effect("reports why a page failed to load while the tab shows the error page", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const page = contexts[0]!.page;
      const request = {
        url: () => certificateError.url,
        method: () => "GET",
        isNavigationRequest: () => true,
        frame: () => page,
        failure: () => ({ errorText: "net::ERR_CERT_AUTHORITY_INVALID" }),
      };
      const status = () =>
        broker.invoke<PreviewAutomationStatus>({ scope, tabId, operation: "status", input: {} });
      const snapshot = () =>
        broker.invoke<PreviewAutomationSnapshot>({
          scope,
          tabId,
          operation: "snapshot",
          input: {},
        });
      expect(yield* status()).not.toHaveProperty("loadError");
      expect(yield* snapshot()).not.toHaveProperty("loadError");
      page.emit("request", request);
      page.emit("requestfailed", request);
      page.url = () => "chrome-error://chromewebdata/";
      expect(yield* status()).toMatchObject({
        url: certificateError.url,
        loadError: certificateError,
      });
      expect(yield* snapshot()).toMatchObject({
        url: certificateError.url,
        loadError: certificateError,
      });

      const subframeRequest = {
        ...request,
        url: () => "https://frame.local/",
        frame: () => ({}),
      };
      page.emit("request", subframeRequest);
      page.emit("requestfailed", subframeRequest);
      expect(yield* status()).toMatchObject({
        url: certificateError.url,
        loadError: certificateError,
      });

      // Clearing must happen before the next navigation replaces the error page.
      page.emit("request", { ...request, url: () => "https://device.local/login" });
      expect(yield* status()).not.toHaveProperty("loadError");
      expect(yield* snapshot()).not.toHaveProperty("loadError");

      const dataRequest = { ...request, url: () => dataUrl };
      page.emit("request", dataRequest);
      page.emit("requestfailed", dataRequest);
      expect((yield* status()).loadError?.url).toBe("data:text/html,…");
      initialNavigation = async () => {
        page.emit("request", request);
        page.emit("requestfailed", request);
      };
      const error = yield* broker
        .invoke<PreviewAutomationStatus>({
          scope,
          tabId,
          operation: "navigate",
          input: { url: certificateError.url },
        })
        .pipe(Effect.flip);
      expect(error).toMatchObject({
        _tag: "PreviewAutomationExecutionError",
        reason: `Navigation to ${certificateError.url} failed: ${certificateError.description}`,
      });
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("preview_open rejects a desktop navigation that failed before automation attached", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const manager = yield* Manager.PreviewManager;
      const channel = yield* DesktopChannel.DesktopBrowserChannel;
      desktopRendersNext = true;
      desktopPageUrl = "chrome-error://chromewebdata/";
      const failure = {
        ...certificateError,
        url: "https://user:secret@device.local/?token=private#fragment",
      };
      using _failure = vi.spyOn(channel, "loadFailure").mockReturnValue(failure);
      const error = yield* broker
        .invoke<PreviewAutomationStatus>({
          scope,
          operation: "open",
          input: { url: failure.url, reuseExistingTab: false, open: false },
        })
        .pipe(Effect.flip);
      expect(error).toMatchObject({
        _tag: "PreviewAutomationExecutionError",
        reason: `Navigation to ${certificateError.url} failed: ${certificateError.description}`,
      });
      expect(JSON.stringify(error)).not.toMatch(/secret|private|fragment/);
      const { sessions } = yield* manager.list({ threadId: scope.thread.threadId });
      expect(sessions.map((session) => session.tabId)).toEqual([tabId]);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("a popup opens in its opener's appearance and names its opener", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const browser = yield* ServerBrowser.ServerBrowser;
      const manager = yield* Manager.PreviewManager;
      yield* Effect.yieldNow;
      const opened = yield* manager.open({
        threadId: scope.thread.threadId,
        runtime: "server",
        colorScheme: "dark",
      });
      yield* browser.attachViewer(viewerInput(opened.tabId, true));
      const events = yield* manager.subscribeEvents;
      contexts[0]!.page.emit("popup", makeContext().page);
      let event = yield* PubSub.take(events);
      while (event.type !== "opened") event = yield* PubSub.take(events);
      expect(event.snapshot.colorScheme).toBe("dark");
      expect(event.snapshot.openerTabId).toBe(opened.tabId);
    }),
  ).pipe(Effect.provide(layer)),
);
it.live.each([
  {
    name: "desktop at display ratio 1.5",
    desktop: true,
    page: { ratio: 1.5, width: 1280, height: 800, zoom: 1 },
    scrollY: 0,
    size: { width: 1280, height: 800 },
    clipY: 0,
  },
  {
    name: "desktop resized to a phone",
    desktop: true,
    page: { ratio: 1, width: 390, height: 844, zoom: 1 },
    scrollY: 0,
    size: { width: 390, height: 844 },
    clipY: undefined,
  },
  {
    name: "desktop zoom changes during a scrolled snapshot",
    desktop: true,
    page: { ratio: 3, width: 640, height: 400, zoom: 2 },
    scrollY: 100,
    size: { width: 1280, height: 800 },
    clipY: 200,
  },
  {
    name: "headless",
    desktop: false,
    page: { ratio: 2, width: 1280, height: 800, zoom: 1 },
    scrollY: 0,
    size: { width: 640, height: 400 },
    clipY: 0,
  },
])("snapshot captures the page's own viewport: $name", ({ desktop, page, scrollY, size, clipY }) =>
  Effect.scoped(
    Effect.gen(function* () {
      desktopRendersNext = desktop;
      const { browser, broker, tabId } = yield* ready;
      yield* browser.attachViewer(viewerInput(tabId, false));
      const context = desktop ? desktopConnections[0]!.context : contexts[0]!;
      const display = desktop ? page.ratio / page.zoom : 1;
      let zoom = 1;
      const clips: Array<{ y: number } | undefined> = [];
      let metricsReads = 0;
      for (const session of context.sessions) {
        const send = session.send.getMockImplementation()!;
        session.send.mockImplementation(async (method, input) => {
          if (
            method === "Runtime.evaluate" &&
            String((input as { expression?: string })?.expression).includes("devicePixelRatio")
          ) {
            metricsReads += 1;
            const value = {
              ratio: page.ratio * (zoom / page.zoom),
              width: page.width * (page.zoom / zoom),
              height: page.height * (page.zoom / zoom),
            };
            // Desktop zoom applies after this renderer read, before the next layout reply.
            zoom = page.zoom;
            return { result: { value } };
          }
          if (method === "Page.getLayoutMetrics") {
            return { cssVisualViewport: { pageX: 0, pageY: scrollY, zoom } };
          }
          if (method === "Page.captureScreenshot") {
            const clip = (
              input as { clip?: { y: number; width: number; height: number; scale: number } }
            )?.clip;
            clips.push(clip);
            const header = Buffer.alloc(24);
            header.write("IHDR", 12);
            header.writeUInt32BE(
              Math.round((clip ? clip.width * clip.scale : page.width * page.zoom) * display),
              16,
            );
            header.writeUInt32BE(
              Math.round((clip ? clip.height * clip.scale : page.height * page.zoom) * display),
              20,
            );
            return { data: header.toString("base64") };
          }
          return send(method, input);
        });
      }
      const result = yield* broker.invoke<PreviewAutomationSnapshot>({
        scope,
        tabId,
        operation: "snapshot",
        input: {},
      });
      const png = Buffer.from(result.screenshot!.data, "base64");
      expect(result.screenshot).toMatchObject(size);
      expect({ width: png.readUInt32BE(16), height: png.readUInt32BE(20) }).toEqual(size);
      expect(clips.map((clip) => clip?.y)).toEqual([clipY]);
      if (!desktop) expect(metricsReads).toBe(0);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live.each([true, false])(
  "reconciles native presentation changed during reconnect setup (initially presented: %s)",
  (initiallyPresented) =>
    Effect.scoped(
      Effect.gen(function* () {
        desktopRendersNext = true;
        const { browser, broker, tabId } = yield* ready;
        yield* broker.invoke({
          scope,
          tabId,
          operation: "setColorScheme",
          input: { colorScheme: "dark" },
        });
        const viewer = yield* browser.attachViewer(viewerInput(tabId, false));
        while (desktopDetaches.listenerCount("detach") === 0) yield* Effect.yieldNow;
        desktopDetaches.emit("detach", { threadId: scope.thread.threadId, tabId });
        let end = yield* Queue.take(viewer.output);
        while (end._tag !== "reconnect") end = yield* Queue.take(viewer.output);
        if (initiallyPresented) presentedDesktopTabs.add(tabId);
        nativeRenderingGate = Promise.withResolvers<void>();
        nativeRenderingEntered = Promise.withResolvers<void>();
        const connecting = yield* Effect.scoped(
          browser.attachViewer(viewerInput(tabId, false)),
        ).pipe(Effect.forkScoped);
        yield* Effect.promise(() => nativeRenderingEntered!.promise);
        // The new tab is not registered while emulateMedia is pending. Wait
        // until its presentation update has actually reached the subscriber.
        nativePresentationProcessed = Promise.withResolvers<void>();
        if (initiallyPresented) presentedDesktopTabs.delete(tabId);
        else presentedDesktopTabs.add(tabId);
        desktopPresentations.emit("presentation", {
          threadId: scope.thread.threadId,
          tabId,
          desktopHostId: "local",
        });
        yield* Effect.promise(() => nativePresentationProcessed!.promise);
        nativeRenderingGate.resolve();
        yield* Fiber.join(connecting);
        const status = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          tabId,
          operation: "status",
          input: {},
        });
        expect(status).toMatchObject({
          nativePresented: !initiallyPresented,
          visible: !initiallyPresented,
          streamViewers: 0,
        });
        expect(desktopConnections).toHaveLength(2);
        expect(contexts).toHaveLength(0);
      }),
    ).pipe(Effect.provide(layer)),
);

it.live(
  "uses the configured desktop profile and rejects explicit profile changes on the same tab",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        profileCatalogue = {
          desktopHostId: "local",
          profiles: [
            { id: "work", name: "Work", kind: "persistent" },
            { id: "personal", name: "Personal", kind: "persistent" },
          ],
          defaultProfileId: "work",
        };
        desktopRendersNext = true;
        const { broker, tabId } = yield* ready;
        const current = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          tabId,
          operation: "status",
          input: {},
        });
        expect(current).toMatchObject({ profileId: "work", profileName: "Work" });
        expect(contexts).toHaveLength(0);
        expect(desktopConnections).toHaveLength(1);
        const mismatch = yield* broker
          .invoke<void>({
            scope,
            tabId,
            operation: "openWithProfile",
            input: { profileName: "Personal" },
          })
          .pipe(Effect.flip);
        expect(mismatch).toMatchObject({
          _tag: "PreviewAutomationProfileError",
          reason: "tab-mismatch",
        });
        desktopRendersNext = true;
        const fresh = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          operation: "openWithProfile",
          input: { profileName: "Personal", show: false },
        });
        expect(fresh).toMatchObject({ profileId: "personal", profileName: "Personal" });
        expect(fresh.tabId).not.toBe(tabId);
        expect(desktopConnections).toHaveLength(2);
      }),
    ).pipe(Effect.provide(layer)),
);

it.live("fails explicit missing and ambiguous profiles without opening another cookie jar", () =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* ServerBrowser.ServerBrowser;
      const broker = yield* Broker.PreviewAutomationBroker;
      yield* Effect.yieldNow;
      profileCatalogue = {
        desktopHostId: "local",
        profiles: [
          { id: "work", name: "Work", kind: "persistent" },
          { id: "work-2", name: "Work", kind: "persistent" },
        ],
        defaultProfileId: "work",
      };
      for (const [profileName, reason] of [
        ["Missing", "unknown"],
        ["Work", "ambiguous"],
      ] as const) {
        const failure = yield* broker
          .invoke<void>({ scope, operation: "openWithProfile", input: { profileName } })
          .pipe(Effect.flip);
        expect(failure).toMatchObject({ _tag: "PreviewAutomationProfileError", reason });
      }
      expect(contexts).toHaveLength(0);
      expect(desktopConnections).toHaveLength(0);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("never substitutes a headless page when the selected desktop does not attach", () =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* ServerBrowser.ServerBrowser;
      const broker = yield* Broker.PreviewAutomationBroker;
      yield* Effect.yieldNow;
      profileCatalogue = {
        desktopHostId: "local",
        profiles: [{ id: "work", name: "Work", kind: "persistent" }],
        defaultProfileId: "work",
      };
      yield* broker
        .invoke<void>({
          scope,
          operation: "openWithProfile",
          input: { profileId: "work", show: false },
        })
        .pipe(Effect.flip);
      expect(contexts).toHaveLength(0);
      expect(desktopConnections).toHaveLength(0);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("catalogue timeout and late desktop attachment keep the original native page choice", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const browser = yield* ServerBrowser.ServerBrowser;
      const manager = yield* Manager.PreviewManager;
      const broker = yield* Broker.PreviewAutomationBroker;
      yield* Effect.yieldNow;
      localDesktopAvailable = true;
      profileCatalogue = null;
      yield* broker
        .invoke<void>({ scope, operation: "open", input: { reuseExistingTab: false, show: false } })
        .pipe(Effect.flip);
      const { sessions } = yield* manager.list({ threadId: scope.thread.threadId });
      expect(sessions).toHaveLength(1);
      expect(sessions[0]).toMatchObject({ backingPage: "desktop", desktopHostId: "local" });
      expect(contexts).toHaveLength(0);
      expect(desktopConnections).toHaveLength(0);
      desktopTabs.add(sessions[0]!.tabId);
      yield* browser.attachViewer(viewerInput(sessions[0]!.tabId, false));
      expect(desktopConnections).toHaveLength(1);
      expect(contexts).toHaveLength(0);
      expect((yield* manager.list({ threadId: scope.thread.threadId })).sessions[0]).toMatchObject({
        backingPage: "desktop",
        desktopHostId: "local",
      });
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a headless page never becomes a native page when a desktop attaches later", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, broker, tabId } = yield* ready;
      const manager = yield* Manager.PreviewManager;
      expect(
        (yield* manager.list({ threadId: scope.thread.threadId })).sessions[0]?.backingPage,
      ).toBe("server");
      localDesktopAvailable = true;
      desktopTabs.add(tabId);
      yield* browser.attachViewer(viewerInput(tabId, false));
      yield* broker.invoke<void>({
        scope,
        tabId,
        operation: "open",
        input: { url: "https://headless.example/test", show: false },
      });
      expect(contexts).toHaveLength(1);
      expect(contexts[0]!.page.goto).toHaveBeenCalledWith(
        "https://headless.example/test",
        expect.anything(),
      );
      expect(desktopConnections).toHaveLength(0);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live(
  "visibility distinguishes native presentation, streamed viewers, and a pending reveal",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        desktopRendersNext = true;
        const { browser, broker, tabId } = yield* ready;
        const status = () =>
          broker.invoke<PreviewAutomationStatus>({ scope, tabId, operation: "status", input: {} });
        const revealed = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          tabId,
          operation: "open",
          input: { open: true },
        });
        expect(revealed).toMatchObject({
          available: true,
          visible: false,
          nativePresented: false,
          streamViewers: 0,
          revealRequested: true,
        });
        expect(revealed.notVisibleReason).toContain("browser panel");
        while (desktopPresentations.listenerCount("presentation") === 0) yield* Effect.yieldNow;
        presentedDesktopTabs.add(tabId);
        desktopPresentations.emit("presentation", {
          threadId: scope.thread.threadId,
          tabId,
          desktopHostId: "local",
        });
        yield* Effect.yieldNow;
        const presented = yield* status();
        expect(presented.notVisibleReason).toBeUndefined();
        expect(presented).toMatchObject({
          visible: true,
          nativePresented: true,
          streamViewers: 0,
          revealRequested: false,
        });
        presentedDesktopTabs.delete(tabId);
        desktopPresentations.emit("presentation", {
          threadId: scope.thread.threadId,
          tabId,
          desktopHostId: "local",
        });
        yield* Effect.yieldNow;
        expect(yield* status()).toMatchObject({ visible: false, nativePresented: false });
        yield* browser.attachViewer(viewerInput(tabId, false));
        expect(yield* status()).toMatchObject({
          visible: true,
          nativePresented: false,
          streamViewers: 1,
        });
      }),
    ).pipe(Effect.provide(layer)),
);

it.live(
  "uploads environment file bytes to a remote desktop profile without passing host paths",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        profileCatalogue = {
          desktopHostId: "remote-desktop",
          profiles: [{ id: "work", name: "Work", kind: "persistent" }],
          defaultProfileId: "work",
        };
        desktopRendersNext = true;
        const { broker, tabId } = yield* ready;
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const path = `${config.stateDir}/remote-upload.txt`;
        yield* fs.writeFileString(path, "environment file contents");
        const setInputFiles = vi.fn(async () => {});
        desktopConnections[0]!.context.page.locator.mockReturnValue({ setInputFiles } as never);
        yield* broker.invoke<void>({
          scope,
          tabId,
          operation: "upload",
          input: { paths: [path], locator: "input[type=file]" },
        });
        expect(setInputFiles).toHaveBeenCalledWith(
          [
            {
              name: "remote-upload.txt",
              mimeType: "text/plain",
              buffer: Buffer.from("environment file contents"),
            },
          ],
          expect.anything(),
        );
      }),
    ).pipe(Effect.provide(layer)),
);

it.live("resolves remote environment URLs for explicit profile opens and later navigation", () =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* ServerBrowser.ServerBrowser;
      const broker = yield* Broker.PreviewAutomationBroker;
      yield* Effect.yieldNow;
      profileCatalogue = {
        desktopHostId: "remote-desktop",
        profiles: [{ id: "work", name: "Work", kind: "persistent" }],
        defaultProfileId: "work",
      };
      desktopRendersNext = true;
      const opened = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "openWithProfile",
        input: { profileName: "Work", url: "http://localhost:5173/start?x=1#section", show: false },
      });
      const page = desktopConnections[0]!.context.page;
      const manager = yield* Manager.PreviewManager;
      const initial = (yield* manager.list({ threadId: scope.thread.threadId })).sessions.find(
        (session) => session.tabId === opened.tabId,
      );
      // The desktop loads the initial URL from the session snapshot itself.
      expect(initial).toMatchObject({
        desktopHostId: "remote-desktop",
        profileId: "work",
        navStatus: {
          _tag: "Loading",
          url: "http://environment.example.test:5173/start?x=1#section",
        },
      });
      expect(page.goto).not.toHaveBeenCalled();
      yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId: opened.tabId!,
        operation: "navigate",
        input: { target: { kind: "environment-port", port: 3000, path: "/next?x=2#target" } },
      });
      expect(page.goto).toHaveBeenLastCalledWith(
        "http://environment.example.test:3000/next?x=2#target",
        expect.anything(),
      );
      const navigationCount = page.goto.mock.calls.length;
      remoteUrlAvailable = false;
      const failure = yield* broker
        .invoke<void>({
          scope,
          tabId: opened.tabId!,
          operation: "navigate",
          input: { url: "http://localhost:5173/wrong-machine" },
        })
        .pipe(Effect.flip);
      expect(failure).toMatchObject({ _tag: "PreviewAutomationRemoteUnavailableError" });
      expect(page.goto).toHaveBeenCalledTimes(navigationCount);
      expect(contexts).toHaveLength(0);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("does not open a remote profile when the environment URL cannot be resolved", () =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* ServerBrowser.ServerBrowser;
      const broker = yield* Broker.PreviewAutomationBroker;
      yield* Effect.yieldNow;
      profileCatalogue = {
        desktopHostId: "remote-desktop",
        profiles: [{ id: "work", name: "Work", kind: "persistent" }],
        defaultProfileId: "work",
      };
      remoteUrlAvailable = false;
      const failure = yield* broker
        .invoke<void>({
          scope,
          operation: "openWithProfile",
          input: { profileName: "Work", url: "http://localhost:5173/", show: false },
        })
        .pipe(Effect.flip);
      expect(failure).toMatchObject({ _tag: "PreviewAutomationRemoteUnavailableError" });
      expect(contexts).toHaveLength(0);
      expect(desktopConnections).toHaveLength(0);
      const manager = yield* Manager.PreviewManager;
      expect((yield* manager.list({ threadId: scope.thread.threadId })).sessions).toEqual([]);
    }),
  ).pipe(Effect.provide(layer)),
);
