// @effect-diagnostics nodeBuiltinImport:off - Stands in for an Electron debugger.
import { describe, expect, it, vi } from "@effect/vitest";
import {
  DesktopBrowserEvent,
  type DesktopBrowserRendererRequest,
  type DesktopBrowserSurfaceRequest,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Logger from "effect/Logger";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as NodeEvents from "node:events";
import * as NodeFSP from "node:fs/promises";

import * as DesktopClientSettings from "../settings/DesktopClientSettings.ts";
import * as DesktopBrowserHost from "./DesktopBrowserHost.ts";
import { resolvePartitionScope } from "./BrowserProfileScope.ts";

const profileResolver = (environmentId: string) => (profileId: string) =>
  Effect.succeed(resolvePartitionScope(environmentId, profileId, "primary-environment"));

const decodeEvent = Schema.decodeUnknownSync(Schema.fromJsonString(DesktopBrowserEvent));
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeCdpReply = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ id: Schema.Number })),
);
const decodeCdpError = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({ error: Schema.optional(Schema.Struct({ message: Schema.String })) }),
  ),
);
const decodeCdpMessage = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.optional(Schema.Number),
      method: Schema.optional(Schema.String),
      sessionId: Schema.optional(Schema.String),
    }),
  ),
);
const decodeCdpTargetsReply = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.Number,
      result: Schema.Struct({
        targetInfos: Schema.Array(Schema.Struct({ targetId: Schema.String, url: Schema.String })),
      }),
    }),
  ),
);
const key = { threadId: "thread-1", tabId: "tab-1" };

/** A host whose client already draws `key` at full detail, so its screenshots go out at once. */
const makeDrawnHost = Effect.tap(DesktopBrowserHost.make, (host) =>
  Effect.sync(() => host.setCaptureDrawn(key, true)),
);
/** Sends a page command whose id the fake debugger records as it receives it. */
const command = (
  host: DesktopBrowserHost.DesktopBrowserHost["Service"],
  id: number,
  method: string,
) =>
  host.handleCommandLine(
    encodeJson({
      type: "cdp",
      ...key,
      message: encodeJson({ id, method, params: { id }, sessionId: "t3-preview-page" }),
    }),
  );

const makePresentationWindow = (initialVisible = true) => {
  const events = new NodeEvents.EventEmitter();
  let visible = initialVisible;
  let minimized = false;
  let destroyed = false;
  const window = Object.assign(events, {
    isDestroyed: () => destroyed,
    isVisible: () => visible,
    isMinimized: () => minimized,
    webContents: { id: 77 },
  });
  return {
    window: window as unknown as Electron.BrowserWindow,
    show: () => {
      visible = true;
      events.emit("show");
    },
    hide: () => {
      visible = false;
      events.emit("hide");
    },
    minimize: () => {
      minimized = true;
      events.emit("minimize");
    },
    restore: () => {
      minimized = false;
      events.emit("restore");
    },
    close: () => {
      destroyed = true;
      events.emit("closed");
    },
  };
};

const makeRenderingContents = (initial = true) => {
  let throttled = initial;
  let destroyed = false;
  const throttleChanges: boolean[] = [];
  return {
    isDestroyed: () => destroyed,
    destroy: () => {
      destroyed = true;
    },
    getBackgroundThrottling: () => throttled,
    setBackgroundThrottling: (enabled: boolean) => {
      throttleChanges.push(enabled);
      throttled = enabled;
    },
    throttleChanges,
  };
};

const makeDebuggee = (
  options: {
    readonly deferFocus?: boolean;
    /** The guest is still loading its first page. */
    readonly loading?: boolean;
    /** Like a guest of a hidden window: it answers a capture only once Electron captures it. */
    readonly drawsOnlyWhenCaptured?: () => boolean;
    /** Electron's capture of this guest never settles. */
    readonly capturesStall?: () => boolean;
    readonly onLifecycle?: (state: string) => void;
    readonly refuse?: (method: string, sessionId: string | undefined) => boolean;
    /** Answers a command at once with this value, unless it returns undefined. */
    readonly answer?: (method: string, sessionId: string | undefined) => unknown;
  } = {},
) => {
  const emitter = new NodeEvents.EventEmitter();
  const pending: Array<() => void> = [];
  const focusChanges: Array<() => void> = [];
  const sent: Array<unknown> = [];
  const methods: Array<string> = [];
  const sessionIds: Array<string | undefined> = [];
  const rejects: Array<() => void> = [];
  const sendWaiters: Array<() => void> = [];
  const focusEmulation: Array<boolean> = [];
  const debuggee = Object.assign(emitter, {
    sendCommand: (
      method: string,
      params?: { id?: number; enabled?: boolean; state?: string; filter?: unknown },
      sessionId?: string,
    ) =>
      new Promise((resolve, reject) => {
        if (options.refuse?.(method, sessionId)) {
          reject(new Error("Refused"));
          return;
        }
        if (method === "Page.getFrameTree") {
          resolve({ frameTree: { frame: { id: "main" } } });
          return;
        }
        if (method === "Target.setAutoAttach" && params?.filter !== undefined) {
          resolve({});
          return;
        }
        if (
          [
            "Runtime.enable",
            "Runtime.disable",
            "Runtime.addBinding",
            "Page.enable",
            "Page.addScriptToEvaluateOnNewDocument",
            "Page.removeScriptToEvaluateOnNewDocument",
          ].includes(method)
        ) {
          resolve({});
          return;
        }
        if (method === "Target.getTargetInfo") {
          resolve({ targetInfo: { targetId: "GUEST" } });
          return;
        }
        if (method === "Emulation.setFocusEmulationEnabled") {
          focusEmulation.push(params?.enabled === true);
          if (options.deferFocus) focusChanges.push(() => resolve({}));
          else resolve({});
          return;
        }
        const answer = options.answer?.(method, sessionId);
        if (answer !== undefined) {
          resolve(answer);
          return;
        }
        if (method === "Page.setWebLifecycleState") {
          if (params?.state) options.onLifecycle?.(params.state);
          resolve({});
          return;
        }
        sent.push(params?.id);
        methods.push(method);
        sessionIds.push(sessionId);
        rejects.push(() => reject(new Error("Refused")));
        pending.push(() => resolve({ method }));
        sendWaiters.shift()?.();
      }),
  });
  let nativeCaptures = 0;
  const surfaceRequests: DesktopBrowserSurfaceRequest[] = [];
  const hostContents = {
    ...makeRenderingContents(),
    id: 77,
    send: (_channel: string, request: DesktopBrowserSurfaceRequest) => {
      surfaceRequests.push(request);
    },
  };
  const webContents = Object.assign(new NodeEvents.EventEmitter(), {
    ...makeRenderingContents(),
    hostWebContents: hostContents,
    capturePage: () => {
      nativeCaptures += 1;
      if (options.capturesStall?.()) return new Promise(() => {});
      if (options.drawsOnlyWhenCaptured?.()) pending.splice(0).forEach((resolve) => resolve());
      return Promise.resolve({});
    },
    getURL: () => "http://localhost/",
    getTitle: () => "Page",
    getUserAgent: () => "Electron",
    isLoadingMainFrame: () => options.loading === true,
  });
  return {
    surfaceRequests,
    hostContents,
    webContents,
    tab: {
      webContents: webContents as unknown as Electron.WebContents,
      debugger: debuggee as unknown as Electron.Debugger,
    },
    emit: (method: string, params: unknown) => emitter.emit("message", {}, method, params, ""),
    navigate: () => webContents.emit("did-navigate"),
    domReady: () => webContents.emit("dom-ready"),
    destroy: () => webContents.destroy(),
    failLoad: (code: number) =>
      webContents.emit("did-fail-load", {}, code, "Failed", "http://localhost/", true),
    /** Ids of the commands the debugger received, in order. */
    sent,
    /** Methods of the same commands, in order. */
    methods,
    /** Sessions of the same commands, in order; undefined for the page. */
    sessionIds,
    /** Refuses the pending command the debugger received with this id. */
    refuse: (id: number) => rejects[sent.indexOf(id)]?.(),
    focusEmulation,
    nativeCaptures: () => nativeCaptures,
    nextSend: () => new Promise<void>((resolve) => sendWaiters.push(resolve)),
    release: () => pending.splice(0).forEach((resolve) => resolve()),
    releaseFirst: () => pending.shift()?.(),
    settleFocus: () => focusChanges.splice(0).forEach((resolve) => resolve()),
  };
};

/** Commands wait behind a focus emulation change; it settles within a macrotask. */
// oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- a zero-delay macrotask boundary, not a wait for time
const settle = Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));

it.effect("opens a thread from a standalone native tab without a server relay", () =>
  Effect.gen(function* () {
    const host = yield* DesktopBrowserHost.make.pipe(
      Effect.provide(DesktopClientSettings.layerTest()),
    );
    const debuggee = makeDebuggee();
    const send = vi.spyOn(debuggee.hostContents, "send");
    host.attach(key, debuggee.tab, "native-thread-link");
    debuggee.emit("Page.windowOpen", { url: "t3-thread://v2/linked/thread", userGesture: false });
    debuggee.emit("Page.windowOpen", { url: "https://app.t3.codes/settings", userGesture: true });
    debuggee.emit("Page.windowOpen", { url: "t3-thread://v2/linked/thread", userGesture: true });
    expect(send).not.toHaveBeenCalled();
    debuggee.emit("Runtime.executionContextCreated", {
      context: { id: 1, name: "t3-native-thread-link-activation", auxData: { frameId: "main" } },
    });
    debuggee.emit("Runtime.bindingCalled", {
      name: "t3ThreadLinkGesture",
      executionContextId: 1,
      payload: "active",
    });
    debuggee.emit("Page.windowOpen", { url: "t3-thread://v2/linked/thread", userGesture: true });
    expect(send).toHaveBeenCalledExactlyOnceWith("desktop:browser:event", {
      desktopHostId: "local",
      event: {
        type: "threadLink",
        threadId: key.threadId,
        tabId: key.tabId,
        href: "t3-thread://v2/linked/thread",
      },
    });
  }).pipe(Effect.scoped),
);

it.effect("resumes declined standalone hosted links and intercepts only accepted popups", () =>
  Effect.gen(function* () {
    const host = yield* DesktopBrowserHost.make.pipe(
      Effect.provide(DesktopClientSettings.layerTest()),
    );
    const debuggee = makeDebuggee();
    const loadURL = vi.fn(async () => {});
    Object.assign(debuggee.webContents, { loadURL });
    const send = vi.spyOn(debuggee.hostContents, "send");
    host.attach(key, debuggee.tab, "declined-thread-link");
    yield* settle;
    const href = "https://app.t3.codes/threads/linked/thread";
    debuggee.emit("Page.frameRequestedNavigation", {
      frameId: "main",
      disposition: "currentTab",
      url: href,
    });
    expect(loadURL).toHaveBeenCalledExactlyOnceWith(href);
    expect(send).not.toHaveBeenCalled();
    debuggee.emit("Page.windowOpen", { url: href, userGesture: false });
    const declined = makePopup();
    host.registerPopup(key, declined.window, href);
    expect(declined.window.isDestroyed()).toBe(false);
    debuggee.emit("Runtime.executionContextCreated", {
      context: { id: 1, name: "t3-native-thread-link-activation", auxData: { frameId: "main" } },
    });
    debuggee.emit("Runtime.bindingCalled", {
      name: "t3ThreadLinkGesture",
      executionContextId: 1,
      payload: "active",
    });
    debuggee.emit("Page.windowOpen", { url: href, userGesture: true });
    const accepted = makePopup();
    host.registerPopup(key, accepted.window, href);
    expect(accepted.window.isDestroyed()).toBe(true);
    expect(send).toHaveBeenCalledOnce();
  }).pipe(Effect.scoped),
);

it.effect.each([
  { destroyed: "guest", visible: true },
  { destroyed: "guest", visible: false },
  { destroyed: "host", visible: true },
  { destroyed: "host", visible: false },
])("ignores destroyed $destroyed during queued browser shutdown (visible: $visible)", (input) =>
  Effect.gen(function* () {
    const host = yield* DesktopBrowserHost.make.pipe(
      Effect.provide(DesktopClientSettings.layerTest()),
    );
    const main = makePresentationWindow(input.visible);
    const debuggee = makeDebuggee();
    let destroyedReads = 0;
    Object.defineProperty(debuggee.webContents, "hostWebContents", {
      get: () => {
        if (debuggee.webContents.isDestroyed()) {
          destroyedReads++;
          throw new TypeError("Object has been destroyed");
        }
        return debuggee.hostContents;
      },
    });
    Object.defineProperty(debuggee.hostContents, "id", {
      get: () => {
        if (debuggee.hostContents.isDestroyed()) {
          destroyedReads++;
          throw new TypeError("Object has been destroyed");
        }
        return 77;
      },
    });
    host.setMainWindow(main.window);
    host.setPresentation(
      { runtimeTabId: "runtime-shutdown", presented: true, rendering: true },
      77,
    );
    const queued: Array<() => void> = [];
    {
      using _queue = vi
        .spyOn(globalThis, "queueMicrotask")
        .mockImplementation((task) => queued.push(task));
      host.attach(key, debuggee.tab, "runtime-shutdown");
    }
    expect(queued).toHaveLength(1);
    (input.destroyed === "guest" ? debuggee.webContents : debuggee.hostContents).destroy();
    expect(() => queued[0]!()).not.toThrow();
    expect(() => main.close()).not.toThrow();
    expect(() =>
      host.setPresentation({ runtimeTabId: "runtime-shutdown", presented: false }, 77),
    ).not.toThrow();
    yield* host.handleCommandLine(
      encodeJson({
        type: "surface",
        ...key,
        requestId: "late-capture",
        leaseId: "late",
        action: "acquire",
      }),
    );
    yield* settle;
    expect(destroyedReads).toBe(0);
    host.detach(key);
  }).pipe(Effect.scoped),
);

it.effect("discards queued browser lifetime synchronization after its scope closes", () =>
  Effect.gen(function* () {
    const queued: Array<() => void> = [];
    let nativeReads = 0;
    yield* Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make.pipe(
        Effect.provide(DesktopClientSettings.layerTest()),
      );
      const debuggee = makeDebuggee();
      Object.defineProperty(debuggee.webContents, "hostWebContents", {
        get: () => {
          nativeReads++;
          return debuggee.hostContents;
        },
      });
      using _queue = vi
        .spyOn(globalThis, "queueMicrotask")
        .mockImplementation((task) => queued.push(task));
      host.attach(key, debuggee.tab, "runtime-shutdown");
    }).pipe(Effect.scoped);
    expect(queued).toHaveLength(1);
    const before = nativeReads;
    queued[0]!();
    yield* settle;
    expect(nativeReads).toBe(before);
  }),
);

it.effect(
  "shares one 32-page native budget across remote and local renderer tabs, protecting viewers and rendering",
  () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make.pipe(
        Effect.provide(DesktopClientSettings.layerTest()),
      );
      const main = makePresentationWindow();
      const requests: DesktopBrowserRendererRequest[] = [];
      Object.assign(main.window.webContents, {
        send: (_channel: string, request: DesktopBrowserRendererRequest) => requests.push(request),
      });
      host.setMainWindow(main.window);
      for (const id of ["local", "remote-a", "remote-b"])
        yield* host.bindEnvironment(id, `environment-${id}`, profileResolver(`environment-${id}`));
      const keys = Array.from({ length: 33 }, (_, index) => ({
        threadId: "shared-thread-id",
        tabId: `tab-${index}`,
        desktopHostId: ["remote-a", "remote-b", "local"][index % 3]!,
      }));
      for (let index = 0; index < 32; index++) {
        const runtimeTabId = `runtime-${index}`;
        const key = keys[index]!;
        host.setPresentation({ runtimeTabId, presented: index > 1, rendering: index === 1 }, 77);
        expect(host.reserveTab(runtimeTabId, key)).toBe(true);
        host.attach(key, makeDebuggee().tab, runtimeTabId);
      }
      expect(host.reserveTab("runtime-32", keys[32]!)).toBe(true);
      expect(requests).toEqual([
        {
          ...keys[0]!,
          environmentId: "environment-remote-a",
          action: "unload",
        },
      ]);
      host.setPresentation({ runtimeTabId: "runtime-32", presented: true }, 77);
      host.attach(keys[32]!, makeDebuggee().tab, "runtime-32");
      expect(host.reserveTab("over-capacity", { ...key, tabId: "overflow" })).toBe(false);
      // Returning to a saved target reuses the same budget and evicts only an inactive page.
      host.setPresentation({ runtimeTabId: "runtime-2", presented: false }, 77);
      expect(host.reserveTab("runtime-0", keys[0]!)).toBe(true);
      host.setPresentation({ runtimeTabId: "runtime-0", presented: true }, 77);
      host.attach(keys[0]!, makeDebuggee().tab, "runtime-0");
      expect(requests.map((request) => request.tabId)).toEqual(["tab-0", "tab-2"]);
      expect(host.reserveTab("still-over-capacity", { ...key, tabId: "overflow" })).toBe(false);
    }),
);

it.effect(
  "freezes remote renderer tabs, keeps recording/automation warm, and unloads after 24 inactive hours",
  () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make.pipe(
        Effect.provide(DesktopClientSettings.layerTest()),
      );
      const main = makePresentationWindow();
      const requests = yield* Queue.unbounded<DesktopBrowserRendererRequest>();
      const lifecycle = yield* Queue.unbounded<string>();
      Object.assign(main.window.webContents, {
        send: (_channel: string, request: DesktopBrowserRendererRequest) =>
          Queue.offerUnsafe(requests, request),
      });
      host.setMainWindow(main.window);
      yield* host.bindEnvironment(
        "remote",
        "remote-environment",
        profileResolver("remote-environment"),
      );
      const remoteKey = { ...key, desktopHostId: "remote" };
      const guest = () =>
        makeDebuggee({ onLifecycle: (state) => Queue.offerUnsafe(lifecycle, state) });
      expect(host.reserveTab("remote-runtime", remoteKey)).toBe(true);
      host.attach(remoteKey, guest().tab, "remote-runtime");
      expect(yield* Queue.take(lifecycle)).toBe("frozen");
      yield* TestClock.adjust("23 hours");
      expect(yield* Queue.clear(requests)).toEqual([]);
      host.setPresentation(
        { runtimeTabId: "remote-runtime", presented: false, rendering: true },
        77,
      );
      expect(yield* Queue.take(lifecycle)).toBe("active");
      yield* TestClock.adjust("25 hours");
      expect(yield* Queue.clear(requests)).toEqual([]);
      host.setPresentation(
        { runtimeTabId: "remote-runtime", presented: false, rendering: false },
        77,
      );
      expect(yield* Queue.take(lifecycle)).toBe("frozen");
      yield* TestClock.adjust("24 hours");
      expect(yield* Queue.take(requests)).toEqual({
        ...remoteKey,
        environmentId: "remote-environment",
        action: "unload",
      });
      expect(host.reserveTab("remote-runtime", remoteKey)).toBe(true);
      host.setPresentation({ runtimeTabId: "remote-runtime", presented: true }, 77);
      host.attach(remoteKey, guest().tab, "remote-runtime");
      expect(yield* Queue.take(lifecycle)).toBe("active");
    }),
);

const makePopup = (initialVisible = true, initiallyAttached = false) => {
  const events = new NodeEvents.EventEmitter();
  const debuggee = new NodeEvents.EventEmitter();
  let attached = initiallyAttached;
  let attachCount = 0;
  let closeCount = 0;
  let destroyed = false;
  let visible = initialVisible;
  let minimized = false;
  const rendering = makeRenderingContents();
  const debuggerApi = Object.assign(debuggee, {
    isAttached: () => attached,
    attach: () => {
      attachCount += 1;
      attached = true;
    },
    detach: () => {
      attached = false;
      debuggee.emit("detach", {}, "target_closed");
    },
    sendCommand: async (method: string) =>
      method === "Target.getTargetInfo" ? { targetInfo: { targetId: "CHILD" } } : {},
  });
  const contents = Object.assign(new NodeEvents.EventEmitter(), {
    ...rendering,
    isDestroyed: () => destroyed,
    debugger: debuggerApi,
    isLoadingMainFrame: () => false,
    getURL: () => "https://popup.example/",
    getTitle: () => "Child page",
    getUserAgent: () => "Electron",
  });
  const window = Object.assign(events, {
    webContents: contents,
    isDestroyed: () => destroyed,
    isVisible: () => visible,
    isMinimized: () => minimized,
    getContentSize: () => [640, 480],
    close: () => {
      closeCount += 1;
      events.emit("close", { defaultPrevented: false });
      destroyed = true;
      events.emit("closed");
    },
    destroy: () => {
      closeCount += 1;
      destroyed = true;
      events.emit("closed");
    },
  });
  return {
    window: window as unknown as Electron.BrowserWindow,
    contents,
    attachCount: () => attachCount,
    closeCount: () => closeCount,
    show: () => {
      visible = true;
      events.emit("show");
    },
    hide: () => {
      visible = false;
      events.emit("hide");
    },
    minimize: () => {
      minimized = true;
      events.emit("minimize");
    },
    restore: () => {
      minimized = false;
      events.emit("restore");
    },
  };
};

const makeRoot = () => {
  const root = makePopup(false);
  let size = [390, 844];
  Object.assign(root.window, {
    isFocused: () => false,
    isFocusable: () => false,
    loadURL: async () => undefined,
    setContentSize: (width: number, height: number) => {
      size = [width, height];
    },
    getContentSize: () => size,
  });
  let zoomFactor = 1;
  let windowOpenHandler:
    | ((details: Electron.HandlerDetails) => Electron.WindowOpenHandlerResponse)
    | undefined;
  const contents = Object.assign(root.contents, {
    setWindowOpenHandler: (handler: typeof windowOpenHandler) => {
      windowOpenHandler = handler;
    },
    setZoomFactor: (value: number) => {
      zoomFactor = value;
    },
    getZoomFactor: () => zoomFactor,
  });
  return {
    ...root,
    contents,
    openWindow: (details: Electron.HandlerDetails) => windowOpenHandler?.(details),
  };
};

it.effect(
  "unloads an idle native root without reporting a deliberate close, and protects active rendering",
  () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make.pipe(
        Effect.provide(DesktopClientSettings.layerTest()),
      );
      const events = yield* Queue.unbounded<DesktopBrowserEvent>();
      yield* host.remoteEvents.pipe(
        Stream.runForEach(({ event }) => Queue.offer(events, event)),
        Effect.forkScoped({ startImmediately: true }),
      );
      const root = makeRoot();
      host.setRootFactory(() => Effect.succeed(root.window));
      yield* host.bindEnvironment("host-a", "environment-a", profileResolver("environment-a"));
      yield* host.handleRemoteCommand({
        desktopHostId: "host-a",
        command: {
          type: "createRoot",
          ...key,
          serverEpoch: "epoch",
          requestId: "create",
          profileId: "default",
          url: "https://example.test/",
        },
      });
      expect((yield* Queue.take(events)).type).toBe("attached");
      const created = yield* Queue.take(events);
      if (created.type !== "rootCreated" || created.rootId === null)
        throw new Error("Expected root creation");
      const identity = {
        ...key,
        rootId: created.rootId,
        requestId: "create",
        profileId: "default",
      };
      yield* host.handleRemoteCommand({
        desktopHostId: "host-a",
        command: { type: "acceptRoot", ...identity },
      });
      yield* host.handleRemoteCommand({
        desktopHostId: "host-a",
        command: { type: "publishRoot", ...identity },
      });
      yield* Queue.clear(events);
      yield* host.handleRemoteCommand({
        desktopHostId: "host-a",
        command: {
          type: "surface",
          ...key,
          action: "acquire",
          requestId: "render",
          leaseId: "active",
        },
      });
      expect((yield* Queue.take(events)).type).toBe("surfaceReady");
      yield* TestClock.adjust("25 hours");
      expect(root.window.isDestroyed()).toBe(false);
      yield* host.handleRemoteCommand({
        desktopHostId: "host-a",
        command: {
          type: "surface",
          ...key,
          action: "release",
          requestId: "release",
          leaseId: "active",
        },
      });
      yield* Queue.take(events);
      yield* TestClock.adjust("24 hours");
      expect(yield* Queue.take(events)).toEqual({
        type: "dormant",
        ...key,
        rootId: created.rootId,
      });
      expect((yield* Queue.take(events)).type).toBe("detached");
      expect(root.window.isDestroyed()).toBe(true);
      expect(yield* Queue.clear(events)).toEqual([]);
    }),
);

it.effect.each([false, true])(
  "a published root retains its target on unexpected loss but honors an explicit window close (%s)",
  (explicit) =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make.pipe(
        Effect.provide(DesktopClientSettings.layerTest()),
      );
      const events = yield* Queue.unbounded<DesktopBrowserEvent>();
      yield* host.remoteEvents.pipe(
        Stream.runForEach(({ event }) => Queue.offer(events, event)),
        Effect.forkScoped({ startImmediately: true }),
      );
      const root = makeRoot();
      host.setRootFactory(() => Effect.succeed(root.window));
      yield* host.bindEnvironment("host-a", "environment-a", profileResolver("environment-a"));
      yield* host.handleRemoteCommand({
        desktopHostId: "host-a",
        command: {
          type: "createRoot",
          ...key,
          serverEpoch: "epoch",
          requestId: "create",
          profileId: "default",
          url: "https://example.test/saved",
        },
      });
      yield* Queue.take(events);
      const created = yield* Queue.take(events);
      if (created.type !== "rootCreated" || created.rootId === null)
        throw new Error("Expected root creation");
      const identity = {
        ...key,
        rootId: created.rootId,
        requestId: "create",
        profileId: "default",
      };
      yield* host.handleRemoteCommand({
        desktopHostId: "host-a",
        command: { type: "acceptRoot", ...identity },
      });
      yield* host.handleRemoteCommand({
        desktopHostId: "host-a",
        command: { type: "publishRoot", ...identity },
      });
      yield* Queue.clear(events);
      if (explicit) root.window.close();
      else root.contents.debugger.detach();
      expect((yield* Queue.take(events)).type).toBe("detached");
      expect(yield* Queue.take(events)).toEqual({
        type: explicit ? "rootClosed" : "dormant",
        ...key,
        rootId: created.rootId,
      });
      expect(root.window.isDestroyed()).toBe(true);
      expect(yield* Queue.clear(events)).toEqual([]);
    }),
);

it.effect.each([false, true])(
  "a popup retains its target on unexpected loss but honors an explicit window close (%s)",
  (explicit) =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make.pipe(
        Effect.provide(DesktopClientSettings.layerTest()),
      );
      const events = yield* Queue.unbounded<DesktopBrowserEvent>();
      yield* host.remoteEvents.pipe(
        Stream.runForEach(({ event }) => Queue.offer(events, event)),
        Effect.forkScoped({ startImmediately: true }),
      );
      const source = { ...key, desktopHostId: "host-a" };
      host.attach(source, makeDebuggee().tab, "source");
      yield* Queue.take(events);
      const popup = makePopup();
      host.registerPopup(source, popup.window);
      const created = yield* Queue.take(events);
      if (created.type !== "popupCreated") throw new Error("Expected popup creation");
      if (explicit) popup.window.close();
      else popup.contents.debugger.detach();
      expect(yield* Queue.take(events)).toEqual({
        type: explicit ? "popupClosed" : "dormant",
        ...key,
        popupId: created.popupId,
      });
    }),
);

it.effect("waits for a frozen guest to thaw before acknowledging its rendering surface", () =>
  Effect.gen(function* () {
    const host = yield* DesktopBrowserHost.make.pipe(
      Effect.provide(DesktopClientSettings.layerTest()),
    );
    const debuggee = makeDebuggee();
    const thawed = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const states: string[] = [];
    debuggee.tab.debugger.sendCommand = async (method, params) => {
      if (method === "Page.setWebLifecycleState") {
        states.push(params.state);
        if (params.state === "active") {
          entered.resolve();
          await thawed.promise;
        }
      }
      return {};
    };
    host.attach({ ...key, desktopHostId: "host-a" }, debuggee.tab, "runtime");
    const rendering = yield* host
      .handleRemoteCommand({
        desktopHostId: "host-a",
        command: {
          type: "surface",
          ...key,
          requestId: "render",
          leaseId: "active",
          action: "acquire",
        },
      })
      .pipe(Effect.forkScoped);
    yield* Effect.promise(() => entered.promise);
    expect(debuggee.surfaceRequests).toEqual([]);
    thawed.resolve();
    yield* Fiber.join(rendering);
    expect(debuggee.surfaceRequests).toHaveLength(1);
    expect(states.at(-1)).toBe("active");
  }),
);

it.effect.each(["release", "timeout"] as const)(
  "does not send an acquisition after its thaw wait ends by %s",
  (outcome) =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make.pipe(
        Effect.provide(DesktopClientSettings.layerTest()),
      );
      const debuggee = makeDebuggee();
      const thawing = Promise.withResolvers<void>();
      const thawed = Promise.withResolvers<void>();
      yield* Effect.addFinalizer(() => Effect.sync(() => thawed.resolve()));
      debuggee.tab.debugger.sendCommand = async (method, params) => {
        if (method === "Page.setWebLifecycleState" && params?.state === "active") {
          thawing.resolve();
          await thawed.promise;
        }
        return {};
      };
      const desktopHostId = "host-a";
      host.attach({ ...key, desktopHostId }, debuggee.tab, "runtime");
      const surface = (action: "acquire" | "release") =>
        host.handleRemoteCommand({
          desktopHostId,
          command: { type: "surface", ...key, requestId: action, leaseId: "test-lease", action },
        });
      const acquire = yield* surface("acquire").pipe(Effect.forkScoped);
      yield* Effect.promise(() => thawing.promise);
      if (outcome === "release") {
        yield* surface("release");
      } else {
        yield* TestClock.adjust(2_500);
        yield* Fiber.join(acquire);
      }
      thawed.resolve();
      yield* Fiber.join(acquire);
      expect(debuggee.surfaceRequests.map(({ action }) => action)).toEqual(
        outcome === "release" ? ["release"] : [],
      );
      expect(debuggee.webContents.throttleChanges).toEqual([false, true]);
      expect(debuggee.hostContents.throttleChanges).toEqual([false, true]);
    }),
);

it.effect.each(["foreground-tab", "background-tab"] as const)(
  "%s navigation creates and registers a hidden child without replacing its native opener",
  (disposition) =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make.pipe(
        Effect.provide(DesktopClientSettings.layerTest()),
      );
      const events = yield* Queue.unbounded<DesktopBrowserEvent>();
      yield* host.remoteEvents.pipe(
        Stream.runForEach(({ event }) => Queue.offer(events, event)),
        Effect.forkScoped({ startImmediately: true }),
      );
      const root = makeRoot();
      const navigations: string[] = [];
      Object.assign(root.contents, { loadURL: async (url: string) => navigations.push(url) });
      host.setRootFactory(() => Effect.succeed(root.window));
      yield* host.bindEnvironment("host-a", "environment-a", profileResolver("environment-a"));
      yield* host.handleRemoteCommand({
        desktopHostId: "host-a",
        command: {
          type: "createRoot",
          ...key,
          serverEpoch: "epoch-a",
          requestId: "create",
          profileId: "default",
          url: "about:blank",
        },
      });
      yield* Queue.take(events);
      expect((yield* Queue.take(events)).type).toBe("rootCreated");
      expect(
        root.openWindow({
          url: "https://child.example/",
          frameName: "",
          features: "",
          referrer: { url: "", policy: "default" },
          disposition,
        }),
      ).toMatchObject({
        action: "allow",
        overrideBrowserWindowOptions: { show: false, focusable: false },
      });
      const child = makeRoot();
      Object.assign(child.contents, { setIgnoreMenuShortcuts: () => undefined });
      root.contents.emit("did-create-window", child.window, { url: child.contents.getURL() });
      const createdChild = yield* Queue.take(events);
      if (createdChild.type !== "popupCreated") throw new Error("Expected child popup");
      expect(createdChild).toMatchObject({ ...key });
      expect(navigations).toEqual([]);
      expect(root.window.isDestroyed()).toBe(false);
      expect(child.attachCount()).toBe(1);
      expect(child.window.isVisible()).toBe(false);
      expect(child.window.isFocusable()).toBe(false);
      const childKey = { ...key, tabId: "child-tab" };
      yield* host.handleRemoteCommand({
        desktopHostId: "host-a",
        command: {
          type: "bindPopup",
          ...childKey,
          openerTabId: key.tabId,
          popupId: createdChild.popupId,
        },
      });
      expect((yield* Queue.take(events)).type).toBe("attached");
      expect(
        child.openWindow({
          url: "about:blank",
          frameName: "",
          features: "",
          referrer: { url: "", policy: "default" },
          disposition: "new-window",
        }),
      ).toMatchObject({
        action: "allow",
        overrideBrowserWindowOptions: { show: false, focusable: false },
      });
      const grandchild = makeRoot();
      Object.assign(grandchild.contents, { setIgnoreMenuShortcuts: () => undefined });
      child.contents.emit("did-create-window", grandchild.window, {
        url: grandchild.contents.getURL(),
      });
      expect(yield* Queue.take(events)).toMatchObject({ type: "popupCreated", ...childKey });
      expect(grandchild.attachCount()).toBe(1);
    }),
);

/** Observes actual attempt retirement without adding a production diagnostics API. */
const observeCreationRecords = (marker: string) =>
  Effect.gen(function* () {
    const settlements: string[] = [];
    let awaiting: ((value: string) => void) | undefined;
    const settled = Effect.callback<string>((resume) => {
      const value = settlements.shift();
      if (value !== undefined) {
        resume(Effect.succeed(value));
        return;
      }
      const notify = (value: string) => resume(Effect.succeed(value));
      awaiting = notify;
      return Effect.sync(() => {
        if (awaiting === notify) awaiting = undefined;
      });
    });
    const pendingMaps = new Set<Map<unknown, unknown>>();
    const cancellationSets = new Set<Set<unknown>>();
    const deleting: string[] = [];
    const set = Map.prototype.set;
    const deleteMap = Map.prototype.delete;
    const add = Set.prototype.add;
    const deleteSet = Set.prototype.delete;
    const matches = (value: unknown): value is string =>
      typeof value === "string" && value.startsWith("[") && value.includes(marker);
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        // eslint-disable-next-line no-extend-native -- Scoped collection observation, restored on exit.
        Map.prototype.set = function (this: Map<unknown, unknown>, key: unknown, value: unknown) {
          if (matches(key)) pendingMaps.add(this);
          return set.call(this, key, value);
        };
        // eslint-disable-next-line no-extend-native -- Observe the creation finalizer's pending deletion.
        Map.prototype.delete = function (this: Map<unknown, unknown>, key: unknown) {
          const deleted = deleteMap.call(this, key);
          if (deleted && pendingMaps.has(this) && matches(key)) deleting.push(key);
          return deleted;
        };
        // eslint-disable-next-line no-extend-native -- Observe cancellation records only for this fixture.
        Set.prototype.add = function (this: Set<unknown>, value: unknown) {
          if (matches(value)) cancellationSets.add(this);
          return add.call(this, value);
        };
        // eslint-disable-next-line no-extend-native -- The final cancellation deletion marks settlement.
        Set.prototype.delete = function (this: Set<unknown>, value: unknown) {
          const deleted = deleteSet.call(this, value);
          if (matches(value)) {
            const index = deleting.indexOf(value);
            if (index !== -1) {
              deleting.splice(index, 1);
              if (awaiting) {
                const notify = awaiting;
                awaiting = undefined;
                notify(value);
              } else settlements.push(value);
            }
          }
          return deleted;
        };
      }),
      () =>
        Effect.sync(() => {
          // eslint-disable-next-line no-extend-native -- Restore all original collection methods.
          Map.prototype.set = set;
          // eslint-disable-next-line no-extend-native -- Restore all original collection methods.
          Map.prototype.delete = deleteMap;
          // eslint-disable-next-line no-extend-native -- Restore all original collection methods.
          Set.prototype.add = add;
          // eslint-disable-next-line no-extend-native -- Restore all original collection methods.
          Set.prototype.delete = deleteSet;
        }),
    );
    return {
      pending: () => [...pendingMaps].flatMap((records) => [...records.keys()].filter(matches)),
      canceled: () => [...cancellationSets].flatMap((records) => [...records].filter(matches)),
      settled,
    };
  });

it.effect.each(["local", "remote"] as const)(
  "%s serial transport handles profiles, existing-tab CDP and cancellation during root creation",
  (transport) =>
    Effect.gen(function* () {
      const marker = `serial-root-${transport}`;
      const records = yield* observeCreationRecords(marker);
      const host = yield* DesktopBrowserHost.make.pipe(
        Effect.provide(DesktopClientSettings.layerTest()),
      );
      const desktopHostId = transport === "local" ? "local" : "host-a";
      const events = yield* Queue.unbounded<DesktopBrowserEvent>();
      yield* (
        transport === "local"
          ? host.events.pipe(Stream.map((line) => decodeEvent(new TextDecoder().decode(line))))
          : host.remoteEvents.pipe(Stream.map(({ event }) => event))
      ).pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* host.bindEnvironment(desktopHostId, "environment-a", profileResolver("environment-a"));
      const debuggee = makeDebuggee();
      debuggee.tab.debugger.sendCommand = async (method) => ({ method });
      host.attach({ ...key, desktopHostId }, debuggee.tab, "existing-runtime");
      expect((yield* Queue.take(events)).type).toBe("attached");
      const entered = yield* Deferred.make<void>();
      const returned = yield* Deferred.make<Electron.BrowserWindow>();
      const factorySettled = yield* Deferred.make<void>();
      const root = makeRoot();
      host.setRootFactory(() =>
        Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Deferred.await(returned)),
          Effect.ensuring(Deferred.succeed(factorySettled, undefined)),
        ),
      );
      type Command = Parameters<typeof host.handleRemoteCommand>[0]["command"];
      const commands = yield* Queue.unbounded<Command>();
      const input = Stream.fromQueue(commands).pipe(Stream.take(4));
      // Match each production transport's sequential command consumer.
      const consumer = yield* (
        transport === "local"
          ? input.pipe(Stream.runForEach((command) => host.handleCommandLine(encodeJson(command))))
          : input.pipe(
              Stream.mapEffect((command) => host.handleRemoteCommand({ desktopHostId, command })),
              Stream.runDrain,
            )
      ).pipe(Effect.forkScoped({ startImmediately: true }));
      const attempt = { ...key, tabId: "slow-root", requestId: marker, profileId: "default" };
      yield* Queue.offer(commands, {
        type: "createRoot",
        ...attempt,
        serverEpoch: "epoch-a",
        url: "about:blank",
      });
      yield* Deferred.await(entered);
      expect(records.pending()).toHaveLength(1);
      yield* Queue.offer(commands, { type: "profiles", requestId: "profiles" });
      yield* Queue.offer(commands, {
        type: "cdp",
        ...key,
        message: encodeJson({
          id: 1,
          method: "Page.getLayoutMetrics",
          sessionId: "t3-preview-page",
        }),
      });
      yield* Queue.offer(commands, { type: "cancelRootCreation", ...attempt });
      const replies = [
        yield* Queue.take(events),
        yield* Queue.take(events),
        yield* Queue.take(events),
      ];
      expect(replies.find((event) => event.type === "profiles")).toMatchObject({
        requestId: "profiles",
        supportsNativeRoots: true,
      });
      const cdp = replies.find((event) => event.type === "cdp");
      if (cdp?.type !== "cdp") throw new Error("Expected existing-tab CDP reply");
      expect(decodeCdpReply(cdp.message).id).toBe(1);
      expect(replies.find((event) => event.type === "rootCreated")).toMatchObject({
        ...attempt,
        rootId: null,
      });
      yield* Fiber.join(consumer);
      expect(yield* Deferred.isDone(factorySettled)).toBe(false);
      expect(root.window.isDestroyed()).toBe(false);
      expect(records.pending()).toHaveLength(1);
      expect(records.canceled()).toHaveLength(1);
      yield* Deferred.succeed(returned, root.window);
      yield* Deferred.await(factorySettled);
      yield* records.settled;
      expect(root.window.isDestroyed()).toBe(true);
      expect(root.attachCount()).toBe(0);
      expect(records.pending()).toHaveLength(0);
      expect(records.canceled()).toHaveLength(0);
      expect(yield* Queue.size(events)).toBe(0);
    }),
);

it.effect.each([
  ["epoch-a", true],
  ["epoch-b", true],
  ["epoch-a", false],
] as const)(
  "reconciles an in-flight root against owner epoch and inventory %s before its factory returns",
  ([serverEpoch, retained]) =>
    Effect.gen(function* () {
      const survives = serverEpoch === "epoch-a" && retained;
      const marker = `pending-epoch-${serverEpoch}-${retained}`;
      const records = yield* observeCreationRecords(marker);
      const host = yield* DesktopBrowserHost.make.pipe(
        Effect.provide(DesktopClientSettings.layerTest()),
      );
      const main = makePresentationWindow();
      host.setMainWindow(main.window);
      const events = yield* Queue.unbounded<DesktopBrowserEvent>();
      yield* host.remoteEvents.pipe(
        Stream.runForEach(({ event }) => Queue.offer(events, event)),
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* host.bindEnvironment("host-a", "environment-a", profileResolver("environment-a"));
      const entered = yield* Deferred.make<void>();
      const returned = yield* Deferred.make<Electron.BrowserWindow>();
      const root = makeRoot();
      host.setRootFactory(() =>
        Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(returned))),
      );
      yield* host.handleRemoteCommand({
        desktopHostId: "host-a",
        command: {
          type: "createRoot",
          ...key,
          serverEpoch: "epoch-a",
          requestId: marker,
          profileId: "default",
          url: "about:blank",
        },
      });
      yield* Deferred.await(entered);
      // Another desktop's restart cannot cancel this pending window.
      yield* host.handleRemoteCommand({
        desktopHostId: "host-b",
        command: { type: "reconcileRoots", serverEpoch: "epoch-b", retainedRootRequestIds: [] },
      });
      expect(records.canceled()).toHaveLength(0);
      yield* host.handleRemoteCommand({
        desktopHostId: "host-a",
        command: {
          type: "reconcileRoots",
          serverEpoch,
          retainedRootRequestIds: retained ? [marker] : [],
        },
      });
      expect(records.pending()).toHaveLength(1);
      expect(records.canceled()).toHaveLength(survives ? 0 : 1);
      expect(main.window.isDestroyed()).toBe(false);
      yield* Deferred.succeed(returned, root.window);
      yield* records.settled;
      expect(records.pending()).toHaveLength(0);
      expect(records.canceled()).toHaveLength(0);
      expect(root.window.isDestroyed()).toBe(!survives);
      expect(root.attachCount()).toBe(survives ? 1 : 0);
      if (survives) {
        expect((yield* Queue.take(events)).type).toBe("attached");
        expect(yield* Queue.take(events)).toMatchObject({
          type: "rootCreated",
          requestId: marker,
          rootId: expect.any(String),
        });
      }
      expect(yield* Queue.size(events)).toBe(0);
    }),
);

it.effect(
  "keeps native root profile/environment ownership fixed across simultaneous transports",
  () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make.pipe(
        Effect.provide(DesktopClientSettings.layerTest()),
      );
      const events = yield* Queue.unbounded<{
        desktopHostId: string;
        event: DesktopBrowserEvent;
      }>();
      yield* host.remoteEvents.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped({ startImmediately: true }),
      );
      const created: Array<{ environmentId: string; profileId: string }> = [];
      const windows: Array<ReturnType<typeof makeRoot>> = [];
      host.setRootFactory((input) =>
        Effect.sync(() => {
          created.push({ environmentId: input.environmentId, profileId: input.profileId });
          const root = makeRoot();
          windows.push(root);
          return root.window;
        }),
      );
      for (const [desktopHostId, environmentId] of [
        ["host-a", "environment-a"],
        ["host-b", "environment-b"],
      ]) {
        yield* host.bindEnvironment(
          desktopHostId!,
          environmentId!,
          profileResolver(environmentId!),
        );
        yield* host.handleRemoteCommand({
          desktopHostId: desktopHostId!,
          command: {
            type: "createRoot",
            serverEpoch: "server-epoch-a",
            ...key,
            requestId: "create",
            profileId: "default",
            url: "https://fixture.example/",
          },
        });
        expect((yield* Queue.take(events)).event.type).toBe("attached");
        const acknowledged = yield* Queue.take(events);
        expect(acknowledged.desktopHostId).toBe(desktopHostId);
        expect(acknowledged.event.type).toBe("rootCreated");
        if (acknowledged.event.type !== "rootCreated") throw new Error("Expected root identity");
        expect(acknowledged.event.rootId).not.toBeNull();
        const rootId = acknowledged.event.rootId!;
        yield* host.handleRemoteCommand({
          desktopHostId: desktopHostId!,
          command: {
            type: "createRoot",
            serverEpoch: "server-epoch-a",
            ...key,
            requestId: "create",
            profileId: "default",
            url: "https://fixture.example/",
          },
        });
        expect((yield* Queue.take(events)).event).toMatchObject({ type: "rootCreated", rootId });
        yield* host.handleRemoteCommand({
          desktopHostId: desktopHostId!,
          command: {
            type: "createRoot",
            serverEpoch: "server-epoch-a",
            ...key,
            requestId: "retry",
            profileId: "default",
            url: "https://fixture.example/",
          },
        });
        expect((yield* Queue.take(events)).event).toMatchObject({
          type: "rootCreated",
          rootId: null,
        });
        yield* host.handleRemoteCommand({
          desktopHostId: desktopHostId!,
          command: { type: "cancelRootCreation", ...key, requestId: "retry", profileId: "default" },
        });
        expect((yield* Queue.take(events)).event).toMatchObject({
          type: "rootCreated",
          rootId: null,
        });
        expect(windows.at(-1)!.window.isDestroyed()).toBe(false);
        const rebound = yield* host
          .bindEnvironment(
            desktopHostId!,
            "another-environment",
            profileResolver("another-environment"),
          )
          .pipe(Effect.flip);
        expect(rebound.reason).toBe("host-unavailable");
      }
      expect(created).toEqual([
        { environmentId: "environment-a", profileId: "default" },
        { environmentId: "environment-b", profileId: "default" },
      ]);
      expect(windows).toHaveLength(2);
    }),
);

it.effect("discards a published offline root only for its exact desktop, tab and identity", () =>
  Effect.gen(function* () {
    const host = yield* DesktopBrowserHost.make.pipe(
      Effect.provide(DesktopClientSettings.layerTest()),
    );
    const events = yield* Queue.unbounded<DesktopBrowserEvent>();
    yield* host.remoteEvents.pipe(
      Stream.runForEach(({ event }) => Queue.offer(events, event)),
      Effect.forkScoped({ startImmediately: true }),
    );
    const root = makeRoot();
    host.setRootFactory(() => Effect.succeed(root.window));
    yield* host.bindEnvironment("host-a", "environment-a", profileResolver("environment-a"));
    const send = (
      command: Parameters<typeof host.handleRemoteCommand>[0]["command"],
      desktopHostId = "host-a",
    ) => host.handleRemoteCommand({ desktopHostId, command });
    yield* send({
      type: "createRoot",
      serverEpoch: "server-epoch-a",
      ...key,
      requestId: "create",
      profileId: "default",
      url: "about:blank",
    });
    yield* Queue.take(events);
    const created = yield* Queue.take(events);
    if (created.type !== "rootCreated" || created.rootId === null) throw new Error("Expected root");
    const attempt = { ...key, rootId: created.rootId, requestId: "create", profileId: "default" };
    yield* send({ type: "acceptRoot", ...attempt });
    yield* Queue.take(events);
    yield* send({ type: "publishRoot", ...attempt });
    yield* send({ type: "discardRoot", ...key, rootId: created.rootId }, "host-b");
    yield* send({ type: "discardRoot", ...key, tabId: "other-tab", rootId: created.rootId });
    yield* send({ type: "discardRoot", ...key, rootId: "other-root" });
    expect(root.window.isDestroyed()).toBe(false);
    // A disconnected tab's explicit retirement is destruction, not a vetoable close.
    root.window.close = () => undefined;
    yield* send({ type: "discardRoot", ...key, rootId: created.rootId });
    expect(root.window.isDestroyed()).toBe(true);
    expect(root.closeCount()).toBe(1);
  }),
);

it.effect(
  "cancels only its in-flight root creation without announcing or retaining a late window",
  () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make.pipe(
        Effect.provide(DesktopClientSettings.layerTest()),
      );
      const events = yield* Queue.unbounded<DesktopBrowserEvent>();
      yield* host.remoteEvents.pipe(
        Stream.runForEach(({ event }) => Queue.offer(events, event)),
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* host.bindEnvironment("host-a", "environment-a", profileResolver("environment-a"));
      const entered = yield* Deferred.make<void>();
      const created = yield* Deferred.make<Electron.BrowserWindow>();
      host.setRootFactory(() =>
        Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(created))),
      );
      const root = makeRoot();
      const closed = Promise.withResolvers<void>();
      root.window.once("closed", () => closed.resolve());
      yield* host.handleRemoteCommand({
        desktopHostId: "host-a",
        command: {
          type: "createRoot",
          serverEpoch: "server-epoch-a",
          ...key,
          requestId: "create",
          profileId: "default",
          url: "https://fixture.example/",
        },
      });
      yield* Deferred.await(entered);
      yield* host.handleRemoteCommand({
        desktopHostId: "host-a",
        command: { type: "cancelRootCreation", ...key, requestId: "create", profileId: "default" },
      });
      expect(yield* Queue.take(events)).toMatchObject({ type: "rootCreated", rootId: null });
      yield* Deferred.succeed(created, root.window);
      yield* Effect.promise(() => closed.promise);
      expect(root.window.isDestroyed()).toBe(true);
      expect(root.attachCount()).toBe(0);
      expect(yield* Queue.size(events)).toBe(0);
    }),
);

it.effect(
  "retires cancellation records after late creation settles or a completed root is destroyed",
  () =>
    Effect.gen(function* () {
      const marker = "cancellation-retirement";
      const records = yield* observeCreationRecords(marker);
      const host = yield* DesktopBrowserHost.make.pipe(
        Effect.provide(DesktopClientSettings.layerTest()),
      );
      yield* host.bindEnvironment("host-a", "environment-a", profileResolver("environment-a"));
      const events = yield* Queue.unbounded<DesktopBrowserEvent>();
      yield* host.remoteEvents.pipe(
        Stream.runForEach(({ event }) => Queue.offer(events, event)),
        Effect.forkScoped({ startImmediately: true }),
      );
      const send = (command: Parameters<typeof host.handleRemoteCommand>[0]["command"]) =>
        host.handleRemoteCommand({ desktopHostId: "host-a", command });
      for (const [index, mode] of ["cancel", "disconnect"].entries()) {
        const entered = yield* Deferred.make<void>();
        const returned = yield* Deferred.make<Electron.BrowserWindow>();
        const root = makeRoot();
        host.setRootFactory(() =>
          Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(returned))),
        );
        const attempt = { ...key, requestId: `${marker}-${index}`, profileId: "default" };
        yield* send({
          type: "createRoot",
          ...attempt,
          serverEpoch: "epoch-a",
          url: "about:blank",
        });
        yield* Deferred.await(entered);
        yield* send(
          mode === "cancel" ? { type: "cancelRootCreation", ...attempt } : { type: "disconnect" },
        );
        if (mode === "cancel") yield* Queue.take(events);
        expect(records.pending()).toHaveLength(1);
        expect(records.canceled()).toHaveLength(1);
        yield* Deferred.succeed(returned, root.window);
        yield* records.settled;
        expect(root.window.isDestroyed()).toBe(true);
        expect(root.attachCount()).toBe(0);
        expect(records.pending()).toHaveLength(0);
        expect(records.canceled()).toHaveLength(0);
        // A repeated cancellation acknowledgment has no late creation left to guard.
        yield* send({ type: "cancelRootCreation", ...attempt });
        yield* Queue.take(events);
        expect(records.canceled()).toHaveLength(0);
      }
      for (const mode of ["cancel", "disconnect"]) {
        const root = makeRoot();
        const attempt = { ...key, requestId: `${marker}-${mode}-completed`, profileId: "default" };
        host.setRootFactory(() => Effect.succeed(root.window));
        yield* send({ type: "createRoot", ...attempt, serverEpoch: "epoch-a", url: "about:blank" });
        expect((yield* Queue.take(events)).type).toBe("attached");
        expect((yield* Queue.take(events)).type).toBe("rootCreated");
        yield* records.settled;
        yield* send(
          mode === "cancel" ? { type: "cancelRootCreation", ...attempt } : { type: "disconnect" },
        );
        expect((yield* Queue.take(events)).type).toBe("detached");
        expect((yield* Queue.take(events)).type).toBe("rootClosed");
        if (mode === "cancel") yield* Queue.take(events);
        expect(root.window.isDestroyed()).toBe(true);
        expect(records.pending()).toHaveLength(0);
        expect(records.canceled()).toHaveLength(0);
      }
    }),
);

it.effect.each(["created", "accepted", "published"] as const)(
  "disconnect and stale creation cancellation respect native root ownership (%s)",
  (stage) =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make.pipe(
        Effect.provide(DesktopClientSettings.layerTest()),
      );
      const events = yield* Queue.unbounded<DesktopBrowserEvent>();
      yield* host.remoteEvents.pipe(
        Stream.runForEach(({ event }) => Queue.offer(events, event)),
        Effect.forkScoped({ startImmediately: true }),
      );
      const root = makeRoot();
      host.setRootFactory(() => Effect.succeed(root.window));
      yield* host.bindEnvironment("host-a", "environment-a", profileResolver("environment-a"));
      const send = (command: Parameters<typeof host.handleRemoteCommand>[0]["command"]) =>
        host.handleRemoteCommand({ desktopHostId: "host-a", command });
      yield* send({
        type: "createRoot",
        serverEpoch: "server-epoch-a",
        ...key,
        requestId: "create",
        profileId: "default",
        url: "about:blank",
      });
      yield* Queue.take(events);
      const created = yield* Queue.take(events);
      if (created.type !== "rootCreated" || created.rootId === null)
        throw new Error("Expected root");
      const attempt = { ...key, rootId: created.rootId, requestId: "create", profileId: "default" };
      yield* send({ type: "acceptRoot", ...attempt, profileId: "different-profile" });
      expect(yield* Queue.take(events)).toMatchObject({ type: "rootAccepted", accepted: false });
      if (stage !== "created") {
        yield* send({ type: "acceptRoot", ...attempt });
        expect(yield* Queue.take(events)).toMatchObject({ type: "rootAccepted", accepted: true });
      }
      if (stage === "published") yield* send({ type: "publishRoot", ...attempt });
      yield* send({ type: "disconnect" });
      expect(root.window.isDestroyed()).toBe(stage === "created");
      if (stage !== "created") {
        yield* send({ type: "announce" });
        expect(yield* Queue.take(events)).toMatchObject({
          type: "attached",
          ...key,
          supportsNativeSurface: true,
        });
        yield* send({
          type: "reconcileRoots",
          serverEpoch: "server-epoch-a",
          retainedRootRequestIds: ["create"],
        });
        expect(root.window.isDestroyed()).toBe(false);
      }
      yield* send({
        type: "cancelRootCreation",
        ...key,
        requestId: "create",
        profileId: "default",
      });
      expect(root.window.isDestroyed()).toBe(stage !== "published");
      if (stage === "published") {
        yield* send({ type: "acceptRoot", ...attempt });
        expect(yield* Queue.take(events)).toMatchObject({ type: "rootAccepted", accepted: true });
      }
    }),
);

it.effect(
  "same-epoch reconnect destroys omitted roots and preserves retained and foreign roots",
  () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make.pipe(
        Effect.provide(DesktopClientSettings.layerTest()),
      );
      const events = yield* Queue.unbounded<{
        desktopHostId: string;
        event: DesktopBrowserEvent;
      }>();
      yield* host.remoteEvents.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped({ startImmediately: true }),
      );
      const roots: Array<ReturnType<typeof makeRoot>> = [];
      host.setRootFactory(() =>
        Effect.sync(() => {
          const root = makeRoot();
          roots.push(root);
          return root.window;
        }),
      );
      const definitions = [
        { desktopHostId: "host-a", tabId: "discarded", requestId: "discarded-request" },
        { desktopHostId: "host-a", tabId: "retained", requestId: "retained-request" },
        { desktopHostId: "host-b", tabId: "foreign", requestId: "discarded-request" },
      ];
      for (const { desktopHostId, tabId, requestId } of definitions) {
        yield* host.bindEnvironment(desktopHostId, desktopHostId, profileResolver(desktopHostId));
        const send = (command: Parameters<typeof host.handleRemoteCommand>[0]["command"]) =>
          host.handleRemoteCommand({ desktopHostId, command });
        yield* send({
          type: "createRoot",
          ...key,
          tabId,
          requestId,
          profileId: "default",
          serverEpoch: "same-epoch",
          url: "about:blank",
        });
        yield* Queue.take(events);
        const created = (yield* Queue.take(events)).event;
        if (created.type !== "rootCreated" || created.rootId === null)
          throw new Error("Expected native root");
        const attempt = { ...key, tabId, requestId, rootId: created.rootId, profileId: "default" };
        yield* send({ type: "acceptRoot", ...attempt });
        yield* Queue.take(events);
        yield* send({ type: "publishRoot", ...attempt });
        yield* send({ type: "disconnect" });
      }
      yield* TestClock.adjust("23 hours");
      yield* host.handleRemoteCommand({
        desktopHostId: "host-a",
        command: {
          type: "reconcileRoots",
          serverEpoch: "same-epoch",
          retainedRootRequestIds: ["retained-request"],
        },
      });
      expect(roots.map((root) => root.window.isDestroyed())).toEqual([true, false, false]);
      expect((yield* Queue.take(events)).event).toMatchObject({
        type: "detached",
        tabId: "discarded",
      });
      expect(yield* Queue.take(events)).toMatchObject({
        desktopHostId: "host-a",
        event: { type: "rootClosed", tabId: "discarded" },
      });
      expect(yield* Queue.size(events)).toBe(0);
    }),
);

it.effect.each(["host-a", "host-b"])(
  "a new owner epoch destroys stale roots only on that host (%s)",
  (restartedHost) =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make.pipe(
        Effect.provide(DesktopClientSettings.layerTest()),
      );
      const events = yield* Queue.unbounded<{
        desktopHostId: string;
        event: DesktopBrowserEvent;
      }>();
      yield* host.remoteEvents.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped({ startImmediately: true }),
      );
      const windows = new Map<string, ReturnType<typeof makeRoot>>();
      const identities = new Map<string, string>();
      host.setRootFactory(({ environmentId }) =>
        Effect.sync(() => {
          const root = makeRoot();
          windows.set(environmentId, root);
          return root.window;
        }),
      );
      for (const desktopHostId of ["host-a", "host-b"]) {
        yield* host.bindEnvironment(desktopHostId, desktopHostId, profileResolver(desktopHostId));
        const send = (command: Parameters<typeof host.handleRemoteCommand>[0]["command"]) =>
          host.handleRemoteCommand({ desktopHostId, command });
        yield* send({
          type: "createRoot",
          ...key,
          serverEpoch: `epoch:${desktopHostId}`,
          requestId: "create",
          profileId: "default",
          url: "about:blank",
        });
        yield* Queue.take(events);
        const created = (yield* Queue.take(events)).event;
        if (created.type !== "rootCreated" || created.rootId === null)
          throw new Error("Expected root");
        identities.set(desktopHostId, created.rootId);
        const attempt = {
          ...key,
          rootId: created.rootId,
          requestId: "create",
          profileId: "default",
        };
        yield* send({ type: "acceptRoot", ...attempt });
        yield* Queue.take(events);
        yield* send({ type: "publishRoot", ...attempt });
        yield* send({ type: "disconnect" });
        yield* send({ type: "announce" });
        expect((yield* Queue.take(events)).event.type).toBe("attached");
        yield* send({
          type: "reconcileRoots",
          serverEpoch: `epoch:${desktopHostId}`,
          retainedRootRequestIds: ["create"],
        });
        expect(windows.get(desktopHostId)!.window.isDestroyed()).toBe(false);
      }
      yield* host.handleRemoteCommand({
        desktopHostId: restartedHost,
        command: {
          type: "reconcileRoots",
          serverEpoch: "replacement-server-epoch",
          retainedRootRequestIds: [],
        },
      });
      expect((yield* Queue.take(events)).event.type).toBe("detached");
      expect(yield* Queue.take(events)).toEqual({
        desktopHostId: restartedHost,
        event: { type: "rootClosed", ...key, rootId: identities.get(restartedHost)! },
      });
      for (const [desktopHostId, root] of windows)
        expect(root.window.isDestroyed()).toBe(desktopHostId === restartedHost);
      yield* host.handleRemoteCommand({
        desktopHostId: restartedHost,
        command: { type: "announce" },
      });
      expect(yield* Queue.size(events)).toBe(0);
    }),
);

it.effect("root presence survives transport disconnect and detects an ordinary lost close", () =>
  Effect.gen(function* () {
    const host = yield* DesktopBrowserHost.make.pipe(
      Effect.provide(DesktopClientSettings.layerTest()),
    );
    const events = yield* Queue.unbounded<DesktopBrowserEvent>();
    yield* host.remoteEvents.pipe(
      Stream.runForEach(({ event }) => Queue.offer(events, event)),
      Effect.forkScoped({ startImmediately: true }),
    );
    const root = makeRoot();
    host.setRootFactory(() => Effect.succeed(root.window));
    yield* host.bindEnvironment("host-a", "environment-a", profileResolver("environment-a"));
    const send = (command: Parameters<typeof host.handleRemoteCommand>[0]["command"]) =>
      host.handleRemoteCommand({ desktopHostId: "host-a", command });
    yield* send({
      type: "createRoot",
      ...key,
      serverEpoch: "server-epoch-a",
      requestId: "create",
      profileId: "default",
      url: "about:blank",
    });
    yield* Queue.take(events);
    const created = yield* Queue.take(events);
    if (created.type !== "rootCreated" || created.rootId === null) throw new Error("Expected root");
    const attempt = { ...key, rootId: created.rootId, requestId: "create", profileId: "default" };
    yield* send({ type: "acceptRoot", ...attempt });
    yield* Queue.take(events);
    yield* send({ type: "publishRoot", ...attempt });
    yield* send({ type: "disconnect" });
    const probe = {
      type: "probeRoot" as const,
      ...key,
      rootId: created.rootId,
      requestId: "probe",
    };
    yield* host.handleRemoteCommand({ desktopHostId: "other-host", command: probe });
    yield* send({ ...probe, threadId: "other-thread" });
    yield* send({ ...probe, tabId: "other-tab" });
    expect(yield* Queue.size(events)).toBe(0);
    yield* send(probe);
    expect(yield* Queue.take(events)).toEqual({
      type: "rootPresence",
      ...key,
      rootId: created.rootId,
      requestId: "probe",
      present: true,
    });
    expect(root.closeCount()).toBe(0);
    root.window.close();
    expect((yield* Queue.take(events)).type).toBe("detached");
    expect((yield* Queue.take(events)).type).toBe("rootClosed");
    yield* send({ ...probe, requestId: "after-offline-close" });
    expect(yield* Queue.take(events)).toEqual({
      type: "rootPresence",
      ...key,
      rootId: created.rootId,
      requestId: "after-offline-close",
      present: false,
    });
    expect(root.closeCount()).toBe(1);
  }),
);

it.effect("main-window closure destroys published automation roots and their children only", () =>
  Effect.gen(function* () {
    const host = yield* DesktopBrowserHost.make.pipe(
      Effect.provide(DesktopClientSettings.layerTest()),
    );
    const events = yield* Queue.unbounded<DesktopBrowserEvent>();
    yield* host.remoteEvents.pipe(
      Stream.runForEach(({ event }) => Queue.offer(events, event)),
      Effect.forkScoped({ startImmediately: true }),
    );
    const main = makePresentationWindow();
    host.setMainWindow(main.window);
    const root = makeRoot();
    host.setRootFactory(() => Effect.succeed(root.window));
    yield* host.bindEnvironment("host-a", "environment-a", profileResolver("environment-a"));
    const send = (command: Parameters<typeof host.handleRemoteCommand>[0]["command"]) =>
      host.handleRemoteCommand({ desktopHostId: "host-a", command });
    yield* send({
      type: "createRoot",
      ...key,
      serverEpoch: "server-epoch-a",
      requestId: "create",
      profileId: "default",
      url: "about:blank",
    });
    yield* Queue.take(events);
    const created = yield* Queue.take(events);
    if (created.type !== "rootCreated" || created.rootId === null) throw new Error("Expected root");
    const attempt = { ...key, rootId: created.rootId, requestId: "create", profileId: "default" };
    yield* send({ type: "acceptRoot", ...attempt });
    yield* Queue.take(events);
    yield* send({ type: "publishRoot", ...attempt });
    const child = makeRoot();
    Object.assign(child.contents, { setIgnoreMenuShortcuts: () => undefined });
    root.contents.emit("did-create-window", child.window, { url: child.contents.getURL() });
    expect((yield* Queue.take(events)).type).toBe("popupCreated");
    const sharedKey = { ...key, tabId: "human-tab", desktopHostId: "host-a" };
    host.attach(sharedKey, makeDebuggee().tab, "human-runtime");
    yield* Queue.take(events);
    const humanPopup = makePopup();
    host.registerPopup(sharedKey, humanPopup.window);
    yield* Queue.take(events);

    main.hide();
    main.minimize();
    main.restore();
    yield* send({ type: "disconnect" });
    expect(root.window.isDestroyed()).toBe(false);
    expect(child.window.isDestroyed()).toBe(false);
    main.close();
    expect(root.window.isDestroyed()).toBe(true);
    expect(child.window.isDestroyed()).toBe(true);
    expect(humanPopup.window.isDestroyed()).toBe(false);
    const closed = [
      yield* Queue.take(events),
      yield* Queue.take(events),
      yield* Queue.take(events),
    ];
    expect(closed.map((event) => event.type).sort()).toEqual(["detached", "dormant", "dormant"]);
    // A child delivered after owner closure is destroyed before registration.
    const lateChild = makeRoot();
    root.contents.emit("did-create-window", lateChild.window, { url: lateChild.contents.getURL() });
    expect(lateChild.window.isDestroyed()).toBe(true);
    expect(lateChild.attachCount()).toBe(0);
  }),
);

it.effect.each(["factory", "navigation"] as const)(
  "main-window closure discards in-flight %s and queued root creations across replacement",
  (stage) =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make.pipe(
        Effect.provide(DesktopClientSettings.layerTest()),
      );
      const events = yield* Queue.unbounded<DesktopBrowserEvent>();
      yield* host.remoteEvents.pipe(
        Stream.runForEach(({ event }) => Queue.offer(events, event)),
        Effect.forkScoped({ startImmediately: true }),
      );
      const main = makePresentationWindow();
      host.setMainWindow(main.window);
      yield* host.bindEnvironment("host-a", "environment-a", profileResolver("environment-a"));
      const entered = yield* Deferred.make<void>();
      const returned = yield* Deferred.make<Electron.BrowserWindow>();
      const loadEntered = Promise.withResolvers<void>();
      const loadCompleted = Promise.withResolvers<void>();
      const root = makeRoot();
      let factoryCalls = 0;
      let loads = 0;
      Object.assign(root.window, {
        loadURL: () => {
          loads += 1;
          loadEntered.resolve();
          return loadCompleted.promise;
        },
      });
      host.setRootFactory(() => {
        factoryCalls += 1;
        return stage === "factory"
          ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(returned)))
          : Effect.succeed(root.window);
      });
      const create = (tabId: string) =>
        host.handleRemoteCommand({
          desktopHostId: "host-a",
          command: {
            type: "createRoot",
            ...key,
            tabId,
            serverEpoch: "server-epoch-a",
            requestId: `create-${tabId}`,
            profileId: "default",
            url: "about:blank",
          },
        });
      yield* create("first");
      yield* stage === "factory"
        ? Deferred.await(entered)
        : Effect.promise(() => loadEntered.promise);
      yield* create("queued");
      main.close();
      host.setMainWindow(makePresentationWindow().window);
      yield* Deferred.succeed(returned, root.window);
      loadCompleted.resolve();
      for (let index = 0; index < 2; index += 1)
        expect(yield* Queue.take(events)).toMatchObject({
          type: "rootCreated",
          rootId: null,
          reason: "guest-unavailable",
        });
      expect(root.window.isDestroyed()).toBe(true);
      expect(root.attachCount()).toBe(0);
      expect(factoryCalls).toBe(1);
      expect(loads).toBe(stage === "factory" ? 0 : 1);
    }),
);

it.effect(
  "native root leases apply fill size and native zoom while preserving fixed settings and release",
  () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make.pipe(
        Effect.provide(DesktopClientSettings.layerTest()),
      );
      const events = yield* Queue.unbounded<DesktopBrowserEvent>();
      yield* host.remoteEvents.pipe(
        Stream.runForEach(({ event }) => Queue.offer(events, event)),
        Effect.forkScoped({ startImmediately: true }),
      );
      const root = makeRoot();
      host.setRootFactory(() => Effect.succeed(root.window));
      yield* host.bindEnvironment("host-a", "environment-a", profileResolver("environment-a"));
      const send = (command: Parameters<typeof host.handleRemoteCommand>[0]["command"]) =>
        host.handleRemoteCommand({ desktopHostId: "host-a", command });
      yield* send({
        type: "createRoot",
        ...key,
        serverEpoch: "epoch-a",
        requestId: "create",
        profileId: "default",
        url: "about:blank",
      });
      yield* Queue.take(events);
      yield* Queue.take(events);
      const render = {
        type: "surface" as const,
        ...key,
        requestId: "render",
        leaseId: "viewer",
        action: "acquire" as const,
        viewport: { _tag: "fill" as const },
        viewportSize: { width: 720, height: 480 },
        zoomFactor: 1.25 as const,
      };
      yield* send(render);
      expect(yield* Queue.take(events)).toMatchObject({
        type: "surfaceReady",
        viewport: { width: 720, height: 480 },
      });
      expect(root.window.getContentSize()).toEqual([720, 480]);
      expect(root.contents.getZoomFactor()).toBe(1.25);
      expect(root.window.isVisible()).toBe(false);
      expect(root.window.isFocused()).toBe(false);
      yield* send({
        ...render,
        action: "release",
        viewportSize: { width: 999, height: 999 },
        zoomFactor: 0.5,
      });
      yield* Queue.take(events);
      expect(root.window.getContentSize()).toEqual([720, 480]);
      expect(root.contents.getZoomFactor()).toBe(1.25);
      yield* send({
        ...render,
        viewport: { _tag: "freeform", width: 390, height: 844 },
        zoomFactor: 1,
      });
      expect(yield* Queue.take(events)).toMatchObject({
        type: "surfaceReady",
        viewport: { width: 390, height: 844 },
      });
      expect(root.contents.getZoomFactor()).toBe(1);
    }),
);

it.effect("disconnect retires pending native creation before its factory returns", () =>
  Effect.gen(function* () {
    const host = yield* DesktopBrowserHost.make.pipe(
      Effect.provide(DesktopClientSettings.layerTest()),
    );
    const entered = yield* Deferred.make<void>();
    const returned = yield* Deferred.make<Electron.BrowserWindow>();
    const root = makeRoot();
    const closed = Promise.withResolvers<void>();
    root.window.once("closed", () => closed.resolve());
    host.setRootFactory(() =>
      Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(returned))),
    );
    yield* host.bindEnvironment("host-a", "environment-a", profileResolver("environment-a"));
    yield* host.handleRemoteCommand({
      desktopHostId: "host-a",
      command: {
        type: "createRoot",
        serverEpoch: "server-epoch-a",
        ...key,
        requestId: "create",
        profileId: "default",
        url: "about:blank",
      },
    });
    yield* Deferred.await(entered);
    yield* host.handleRemoteCommand({ desktopHostId: "host-a", command: { type: "disconnect" } });
    yield* Deferred.succeed(returned, root.window);
    yield* Effect.promise(() => closed.promise);
    expect(root.window.isDestroyed()).toBe(true);
    expect(root.attachCount()).toBe(0);
  }),
);

it.effect.each(["Input.insertText", "Input.dispatchKeyEvent"])(
  "relays remote viewer keyboard input to its shared guest (%s)",
  (method) =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make.pipe(
        Effect.provide(DesktopClientSettings.layerTest()),
      );
      const events = yield* Queue.unbounded<DesktopBrowserEvent>();
      yield* host.remoteEvents.pipe(
        Stream.runForEach(({ event }) => Queue.offer(events, event)),
        Effect.forkScoped({ startImmediately: true }),
      );
      const debuggee = makeDebuggee();
      const commands: Array<{ method: string; params: unknown; sessionId: string | undefined }> =
        [];
      // CDP keyboard forwarding requires the guest to own keyboard focus.
      Object.assign(debuggee.webContents, { focusedFrame: {} });
      debuggee.tab.debugger.sendCommand = async (method, params, sessionId) => {
        commands.push({ method, params, sessionId });
        return { method };
      };
      host.attach({ ...key, desktopHostId: "host-a" }, debuggee.tab, "shared-guest");
      yield* Queue.take(events);
      const params =
        method === "Input.insertText" ? { text: "viewer text" } : { type: "keyDown", key: "a" };
      yield* host.handleRemoteCommand({
        desktopHostId: "host-a",
        command: {
          type: "cdp",
          ...key,
          message: JSON.stringify({ id: 1, method, sessionId: "t3-preview-page", params }),
        },
      });
      const event = yield* Queue.take(events);
      if (event.type !== "cdp") throw new Error("Expected keyboard response");
      expect(JSON.parse(event.message)).toMatchObject({ id: 1, result: { method } });
      expect(commands.filter((command) => command.method.startsWith("Input."))).toEqual([
        { method, params, sessionId: undefined },
      ]);
    }),
);

it.effect.each(["window", "unload"] as const)(
  "reports a canceled native popup close and leaves its window live (%s)",
  (veto) =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make.pipe(
        Effect.provide(DesktopClientSettings.layerTest()),
      );
      const events = yield* Queue.unbounded<{
        desktopHostId: string;
        event: DesktopBrowserEvent;
      }>();
      yield* host.remoteEvents.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped({ startImmediately: true }),
      );
      const source = { ...key, desktopHostId: "remote-a" };
      host.attach(source, makeDebuggee().tab, "source-runtime");
      yield* Queue.take(events);
      const popup = makePopup(false);
      host.registerPopup(source, popup.window);
      const created = (yield* Queue.take(events)).event;
      if (created.type !== "popupCreated") throw new Error("Expected native popup.");
      const actualClose = popup.window.close;
      popup.window.close = () => {
        if (veto === "unload")
          popup.contents.emit("will-prevent-unload", { defaultPrevented: false });
        else popup.window.emit("close", { defaultPrevented: true });
      };
      const close = {
        type: "closePopup" as const,
        requestId: "close-veto",
        ...key,
        popupId: created.popupId,
      };
      yield* host.handleRemoteCommand({ desktopHostId: "remote-a", command: close });
      expect((yield* Queue.take(events)).event).toEqual({
        type: "popupCloseCanceled",
        requestId: close.requestId,
        ...key,
        popupId: created.popupId,
      });
      expect(popup.window.isDestroyed()).toBe(false);
      popup.window.close = actualClose;
      yield* host.handleRemoteCommand({
        desktopHostId: "remote-a",
        command: { ...close, requestId: "close-final" },
      });
      expect((yield* Queue.take(events)).event).toEqual({
        type: "popupClosed",
        ...key,
        popupId: created.popupId,
      });
      expect(popup.window.isDestroyed()).toBe(true);
    }),
);

it.effect(
  "replays a lost close cancellation after reconnect without closing the user's retained window",
  () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make.pipe(
        Effect.provide(DesktopClientSettings.layerTest()),
      );
      const events = yield* Queue.unbounded<{
        desktopHostId: string;
        event: DesktopBrowserEvent;
      }>();
      yield* host.remoteEvents.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped({ startImmediately: true }),
      );
      const source = { ...key, desktopHostId: "remote-a" };
      host.attach(source, makeDebuggee().tab, "source-runtime");
      yield* Queue.take(events);
      const popup = makePopup(false);
      host.registerPopup(source, popup.window);
      const created = (yield* Queue.take(events)).event;
      if (created.type !== "popupCreated") throw new Error("Expected native popup.");
      const close = {
        type: "closePopup" as const,
        requestId: "close-kept-window",
        ...key,
        popupId: created.popupId,
      };
      const actualClose = popup.window.close;
      let closeCalls = 0;
      popup.window.close = () => {
        closeCalls += 1;
      };
      yield* host.handleRemoteCommand({ desktopHostId: "remote-a", command: close });
      yield* host.handleRemoteCommand({ desktopHostId: "remote-a", command: close });
      expect(closeCalls).toBe(1);
      yield* host.handleRemoteCommand({
        desktopHostId: "remote-a",
        command: { type: "disconnect" },
      });
      popup.contents.emit("will-prevent-unload", { defaultPrevented: false });
      // This event never reaches the disconnected server.
      expect((yield* Queue.take(events)).event).toEqual({
        type: "popupCloseCanceled",
        ...key,
        popupId: created.popupId,
        requestId: close.requestId,
      });
      popup.window.close = () => {
        closeCalls += 1;
        actualClose();
      };
      yield* host.handleRemoteCommand({ desktopHostId: "remote-a", command: { type: "announce" } });
      expect((yield* Queue.take(events)).event).toMatchObject({ type: "attached", ...key });
      expect((yield* Queue.take(events)).event).toEqual(created);
      yield* host.handleRemoteCommand({
        desktopHostId: "remote-a",
        command: {
          type: "probePopup",
          ...key,
          popupId: created.popupId,
          requestId: "kept-window-presence",
        },
      });
      expect((yield* Queue.take(events)).event).toEqual({
        type: "popupPresence",
        ...key,
        popupId: created.popupId,
        requestId: "kept-window-presence",
        present: true,
      });
      for (const foreign of [
        { desktopHostId: "remote-b", tabId: key.tabId, threadId: key.threadId },
        { desktopHostId: "remote-a", tabId: "foreign-tab", threadId: key.threadId },
        { desktopHostId: "remote-a", tabId: key.tabId, threadId: "foreign-thread" },
      ]) {
        const { desktopHostId, ...foreignKey } = foreign;
        yield* host.handleRemoteCommand({ desktopHostId, command: { ...close, ...foreignKey } });
        yield* host.handleRemoteCommand({
          desktopHostId,
          command: { ...close, ...foreignKey, requestId: "foreign-new-close" },
        });
      }
      yield* host.handleRemoteCommand({ desktopHostId: "remote-a", command: close });
      expect((yield* Queue.take(events)).event).toEqual({
        type: "popupCloseCanceled",
        ...key,
        popupId: created.popupId,
        requestId: close.requestId,
      });
      expect(closeCalls).toBe(1);
      expect(popup.window.isDestroyed()).toBe(false);
      yield* host.handleRemoteCommand({
        desktopHostId: "remote-a",
        command: { ...close, requestId: "deliberate-fresh-close" },
      });
      expect((yield* Queue.take(events)).event).toEqual({
        type: "popupClosed",
        ...key,
        popupId: created.popupId,
      });
      expect(closeCalls).toBe(2);
      expect(popup.window.isDestroyed()).toBe(true);
    }),
);

const takeEvents = (host: DesktopBrowserHost.DesktopBrowserHost["Service"], count: number) =>
  host.events.pipe(
    Stream.take(count),
    Stream.runCollect,
    Effect.map((lines) => lines.map((line) => decodeEvent(new TextDecoder().decode(line)))),
  );

/**
 * Ids of the replies the host sends, in order. A screenshot's reply leaves after its turn
 * has passed on, so by then the next waiting screenshot, if any, has been sent. Subscribe
 * before sending commands: a new subscriber releases the tab's relay. Screencast frames
 * go to `frames` by the session they were sent to.
 */
const watchReplies = (
  host: DesktopBrowserHost.DesktopBrowserHost["Service"],
  frames: Array<string | undefined> = [],
  downloads: string[] = [],
) =>
  Effect.gen(function* () {
    const replies = yield* Queue.unbounded<number>();
    yield* host.events.pipe(
      Stream.map((line) => decodeEvent(new TextDecoder().decode(line))),
      Stream.runForEach((event) => {
        if (event.type !== "cdp") return Effect.void;
        const { id, method, sessionId } = decodeCdpMessage(event.message);
        if (id !== undefined) return Queue.offer(replies, id);
        if (method === "Page.screencastFrame") frames.push(sessionId);
        if (method === "Browser.downloadProgress") downloads.push(event.message);
        return Effect.void;
      }),
      Effect.forkScoped,
    );
    yield* Effect.yieldNow;
    return replies;
  });

const enableDownloadEvents = (
  host: DesktopBrowserHost.DesktopBrowserHost["Service"],
  replies: Queue.Queue<number>,
) =>
  Effect.gen(function* () {
    for (const [id, method, params] of [
      [1, "Target.setAutoAttach", {}],
      [
        2,
        "Browser.setDownloadBehavior",
        { behavior: "allowAndName", downloadPath: "/srv/downloads", eventsEnabled: true },
      ],
    ] as const) {
      yield* host.handleCommandLine(
        encodeJson({ type: "cdp", ...key, message: encodeJson({ id, method, params }) }),
      );
      expect(yield* Queue.take(replies)).toBe(id);
    }
  });

/** Whether the client should paint the guest, each time that changes. */
const watchPainting = (host: DesktopBrowserHost.DesktopBrowserHost["Service"]) =>
  Effect.gen(function* () {
    const painting: Array<boolean> = [];
    yield* host.painting.pipe(
      Stream.runForEach(({ active }) => Effect.sync(() => painting.push(active))),
      Effect.forkScoped,
    );
    yield* Effect.yieldNow;
    return painting;
  });

/** The viewer sizes the host hands the renderer, each time one changes. */
const watchViewerSizes = (host: DesktopBrowserHost.DesktopBrowserHost["Service"]) =>
  Effect.gen(function* () {
    const sizes: Array<string | null> = [];
    yield* host.viewerSizes.pipe(
      Stream.runForEach(({ size }) =>
        Effect.sync(() => sizes.push(size && `${size.width}x${size.height}`)),
      ),
      Effect.forkScoped,
    );
    yield* Effect.yieldNow;
    return sizes;
  });

describe("DesktopBrowserHost", () => {
  it.effect.each(["unbound", "bound"] as const)(
    "probes an actual hidden %s popup before its reconnect announcement without changing it",
    (binding) =>
      Effect.gen(function* () {
        const host = yield* DesktopBrowserHost.make.pipe(
          Effect.provide(DesktopClientSettings.layerTest()),
        );
        const events = yield* Queue.unbounded<{
          desktopHostId: string;
          event: DesktopBrowserEvent;
        }>();
        yield* host.remoteEvents.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped({ startImmediately: true }),
        );
        const source = { ...key, desktopHostId: "remote-a" };
        host.attach(source, makeDebuggee().tab, "source-runtime");
        yield* Queue.take(events);
        const popup = makePopup(false);
        host.registerPopup(source, popup.window);
        const created = (yield* Queue.take(events)).event;
        if (created.type !== "popupCreated") throw new Error("Expected native popup.");
        if (binding === "bound") {
          yield* host.handleRemoteCommand({
            desktopHostId: "remote-a",
            command: {
              type: "bindPopup",
              threadId: key.threadId,
              tabId: "child-tab",
              openerTabId: key.tabId,
              popupId: created.popupId,
            },
          });
          yield* Queue.take(events);
        }
        yield* host.handleRemoteCommand({
          desktopHostId: "remote-a",
          command: { type: "disconnect" },
        });
        const probe = {
          type: "probePopup" as const,
          ...key,
          popupId: created.popupId,
          requestId: "before-announcement",
        };
        for (const foreign of [
          { desktopHostId: "remote-b", tabId: key.tabId, threadId: key.threadId },
          { desktopHostId: "remote-a", tabId: "foreign-tab", threadId: key.threadId },
          { desktopHostId: "remote-a", tabId: key.tabId, threadId: "foreign-thread" },
        ]) {
          const { desktopHostId, ...foreignKey } = foreign;
          yield* host.handleRemoteCommand({
            desktopHostId,
            command: { ...probe, ...foreignKey, requestId: "foreign-probe" },
          });
        }
        yield* host.handleRemoteCommand({ desktopHostId: "remote-a", command: probe });
        expect(yield* Queue.take(events)).toEqual({
          desktopHostId: "remote-a",
          event: {
            type: "popupPresence",
            ...key,
            popupId: created.popupId,
            requestId: probe.requestId,
            present: true,
          },
        });
        expect(popup.window.isDestroyed()).toBe(false);
        expect(popup.window.isVisible()).toBe(false);
        expect(popup.closeCount()).toBe(0);
        expect(popup.attachCount()).toBe(1);
        yield* host.handleRemoteCommand({
          desktopHostId: "remote-a",
          command: { type: "announce" },
        });
        expect((yield* Queue.take(events)).event).toMatchObject({ type: "attached", ...key });
        if (binding === "bound")
          expect((yield* Queue.take(events)).event).toMatchObject({
            type: "attached",
            tabId: "child-tab",
          });
        expect((yield* Queue.take(events)).event).toEqual({
          ...created,
          ...(binding === "bound" ? { boundTabId: "child-tab" } : {}),
        });
        yield* host.handleRemoteCommand({
          desktopHostId: "remote-a",
          command: { ...probe, requestId: "after-announcement" },
        });
        expect((yield* Queue.take(events)).event).toMatchObject({
          type: "popupPresence",
          requestId: "after-announcement",
          present: true,
        });
        expect(popup.closeCount()).toBe(0);
        expect(popup.attachCount()).toBe(1);
      }),
  );

  it.effect.each(["closed", "withdrawn"] as const)(
    "probes a %s popup as absent without closing or reattaching any window",
    (withdrawal) =>
      Effect.gen(function* () {
        const host = yield* DesktopBrowserHost.make.pipe(
          Effect.provide(DesktopClientSettings.layerTest()),
        );
        const events = yield* Queue.unbounded<{
          desktopHostId: string;
          event: DesktopBrowserEvent;
        }>();
        yield* host.remoteEvents.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped({ startImmediately: true }),
        );
        host.attach({ ...key, desktopHostId: "remote-a" }, makeDebuggee().tab, "source-runtime");
        yield* Queue.take(events);
        const popup = makePopup(false);
        host.registerPopup({ ...key, desktopHostId: "remote-a" }, popup.window);
        const created = (yield* Queue.take(events)).event;
        if (created.type !== "popupCreated") throw new Error("Expected native popup.");
        yield* host.handleRemoteCommand({
          desktopHostId: "remote-a",
          command: { type: "disconnect" },
        });
        if (withdrawal === "closed") popup.window.close();
        else popup.contents.debugger.detach();
        // The ordinary native close/withdrawal notification was lost offline.
        expect((yield* Queue.take(events)).event).toMatchObject({
          type: withdrawal === "closed" ? "popupClosed" : "dormant",
        });
        const closesBeforeProbe = popup.closeCount();
        for (const popupId of [created.popupId, "unknown-popup"]) {
          const requestId = `presence:${popupId}`;
          yield* host.handleRemoteCommand({
            desktopHostId: "remote-a",
            command: { type: "probePopup", ...key, popupId, requestId },
          });
          expect((yield* Queue.take(events)).event).toEqual({
            type: "popupPresence",
            ...key,
            popupId,
            requestId,
            present: false,
          });
        }
        expect(popup.closeCount()).toBe(closesBeforeProbe);
        expect(popup.attachCount()).toBe(1);
        expect(popup.window.isDestroyed()).toBe(withdrawal === "closed");
      }),
  );

  it.effect("withdraws a popup whose debugger is lost without closing its native window", () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make.pipe(
        Effect.provide(DesktopClientSettings.layerTest()),
      );
      const remoteKey = { ...key, desktopHostId: "remote-a" };
      const events = yield* Queue.unbounded<{
        desktopHostId: string;
        event: DesktopBrowserEvent;
      }>();
      yield* host.remoteEvents.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped({ startImmediately: true }),
      );
      host.attach(remoteKey, makeDebuggee().tab, "runtime-a");
      yield* Queue.take(events);
      const popup = makePopup(false);
      host.registerPopup(remoteKey, popup.window);
      const created = (yield* Queue.take(events)).event;
      if (created.type !== "popupCreated") throw new Error("Missing popup registration.");
      const boundKey = { threadId: key.threadId, tabId: "child-tab" };
      yield* host.handleRemoteCommand({
        desktopHostId: "remote-a",
        command: {
          type: "bindPopup",
          ...boundKey,
          openerTabId: key.tabId,
          popupId: created.popupId,
        },
      });
      yield* Queue.take(events);
      yield* host.handleRemoteCommand({
        desktopHostId: "remote-a",
        command: {
          type: "surface",
          ...boundKey,
          requestId: "capture",
          leaseId: "capture",
          action: "acquire",
        },
      });
      yield* Queue.take(events);
      popup.contents.debugger.detach();
      expect((yield* Queue.take(events)).event).toEqual({
        type: "dormant",
        ...key,
        popupId: created.popupId,
      });
      expect((yield* Queue.take(events)).event).toEqual({ type: "detached", ...boundKey });
      expect(popup.window.isDestroyed()).toBe(false);
      expect(popup.contents.throttleChanges).toEqual([false, true]);
      yield* host.handleRemoteCommand({ desktopHostId: "remote-a", command: { type: "announce" } });
      expect((yield* Queue.take(events)).event).toMatchObject({ type: "attached", ...key });
      yield* host.handleRemoteCommand({
        desktopHostId: "remote-a",
        command: {
          type: "surface",
          ...boundKey,
          requestId: "after-detach",
          leaseId: "capture",
          action: "acquire",
        },
      });
      expect((yield* Queue.take(events)).event).toMatchObject({
        type: "surfaceReady",
        requestId: "after-detach",
        viewport: null,
        reason: "guest-unavailable",
      });
    }),
  );

  it.effect(
    "binds an actual popup once, samples its own visibility, and retains it across reconnect",
    () =>
      Effect.gen(function* () {
        const host = yield* DesktopBrowserHost.make.pipe(
          Effect.provide(DesktopClientSettings.layerTest()),
        );
        const events = yield* Queue.unbounded<{
          desktopHostId: string;
          event: DesktopBrowserEvent;
        }>();
        yield* host.remoteEvents.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped({ startImmediately: true }),
        );
        const remoteKey = { ...key, desktopHostId: "remote-a" };
        host.attach(remoteKey, makeDebuggee().tab, "runtime-a");
        yield* Queue.take(events);
        const popup = makePopup(false);
        host.registerPopup(remoteKey, popup.window);
        const created = (yield* Queue.take(events)).event;
        expect(created).toMatchObject({
          type: "popupCreated",
          ...key,
          url: "https://popup.example/",
        });
        if (created.type !== "popupCreated") throw new Error("Missing popup registration.");
        host.registerPopup(remoteKey, popup.window);
        expect(popup.attachCount()).toBe(1);
        const boundKey = { threadId: key.threadId, tabId: "child-tab" };
        const bind = {
          type: "bindPopup" as const,
          ...boundKey,
          openerTabId: key.tabId,
          popupId: created.popupId,
        };
        yield* host.handleRemoteCommand({ desktopHostId: "remote-a", command: bind });
        expect((yield* Queue.take(events)).event).toEqual({
          type: "attached",
          ...boundKey,
          supportsNativeSurface: true,
        });
        yield* host.handleRemoteCommand({ desktopHostId: "remote-a", command: bind });
        expect(popup.attachCount()).toBe(1);
        yield* host.handleRemoteCommand({
          desktopHostId: "remote-a",
          command: {
            type: "cdp",
            ...boundKey,
            message: encodeJson({ id: 1, method: "Target.getTargets" }),
          },
        });
        const reply = (yield* Queue.take(events)).event;
        expect(reply.type).toBe("cdp");
        if (reply.type !== "cdp") throw new Error("Missing popup CDP response.");
        expect(decodeCdpTargetsReply(reply.message)).toEqual({
          id: 1,
          result: { targetInfos: [{ targetId: "CHILD", url: "https://popup.example/" }] },
        });
        host.setMainWindow(makePresentationWindow().window);
        host.setPresentation({ runtimeTabId: `popup:${created.popupId}`, presented: true }, 77);
        yield* host.handleRemoteCommand({
          desktopHostId: "remote-a",
          command: {
            type: "surface",
            ...boundKey,
            requestId: "capture",
            leaseId: "capture",
            action: "acquire",
          },
        });
        expect((yield* Queue.take(events)).event).toEqual({
          type: "surfaceReady",
          ...boundKey,
          requestId: "capture",
          viewport: { width: 640, height: 480 },
        });
        expect(popup.contents.throttleChanges).toEqual([false]);
        yield* host.handleRemoteCommand({
          desktopHostId: "remote-a",
          command: {
            type: "surface",
            ...boundKey,
            requestId: "capture-2",
            leaseId: "capture-2",
            action: "acquire",
          },
        });
        expect((yield* Queue.take(events)).event).toMatchObject({
          type: "surfaceReady",
          requestId: "capture-2",
        });
        yield* host.handleRemoteCommand({
          desktopHostId: "remote-a",
          command: {
            type: "surface",
            ...boundKey,
            requestId: "release-1",
            leaseId: "capture",
            action: "release",
          },
        });
        expect((yield* Queue.take(events)).event).toMatchObject({
          type: "surfaceReady",
          requestId: "release-1",
        });
        expect(popup.contents.throttleChanges).toEqual([false]);
        popup.show();
        expect((yield* Queue.take(events)).event).toMatchObject({
          ...boundKey,
          type: "presentation",
          presented: true,
        });
        popup.hide();
        expect((yield* Queue.take(events)).event).toMatchObject({ ...boundKey, presented: false });
        popup.show();
        expect((yield* Queue.take(events)).event).toMatchObject({ presented: true });
        popup.minimize();
        expect((yield* Queue.take(events)).event).toMatchObject({ presented: false });
        popup.restore();
        expect((yield* Queue.take(events)).event).toMatchObject({ presented: true });
        yield* host.handleRemoteCommand({
          desktopHostId: "remote-a",
          command: { type: "release", ...boundKey },
        });
        expect(popup.contents.throttleChanges).toEqual([false, true]);
        expect(popup.window.isDestroyed()).toBe(false);
        yield* host.handleRemoteCommand({
          desktopHostId: "remote-a",
          command: {
            type: "surface",
            ...boundKey,
            requestId: "disconnect-capture",
            leaseId: "disconnect",
            action: "acquire",
          },
        });
        yield* Queue.take(events);
        yield* host.handleRemoteCommand({
          desktopHostId: "remote-a",
          command: { type: "disconnect" },
        });
        expect(popup.contents.throttleChanges).toEqual([false, true, false, true]);
        yield* host.handleRemoteCommand({
          desktopHostId: "remote-a",
          command: { type: "announce" },
        });
        const announcements = [
          (yield* Queue.take(events)).event,
          (yield* Queue.take(events)).event,
        ];
        expect(announcements).toContainEqual({
          type: "attached",
          ...boundKey,
          supportsNativeSurface: true,
          presented: true,
        });
        expect((yield* Queue.take(events)).event).toEqual({
          ...created,
          boundTabId: boundKey.tabId,
        });
        expect(popup.attachCount()).toBe(1);
        yield* host.handleRemoteCommand({
          desktopHostId: "remote-a",
          command: {
            type: "closePopup",
            requestId: "close-popup",
            ...key,
            popupId: created.popupId,
          },
        });
        expect((yield* Queue.take(events)).event).toEqual({
          type: "presentation",
          ...boundKey,
          presented: false,
        });
        expect((yield* Queue.take(events)).event).toEqual({
          type: "popupClosed",
          ...key,
          popupId: created.popupId,
        });
        expect((yield* Queue.take(events)).event).toEqual({ type: "detached", ...boundKey });
      }),
  );

  it.effect(
    "rejects foreign popup owners and existing debugger attachments, and reannounces unbound children",
    () =>
      Effect.gen(function* () {
        const host = yield* DesktopBrowserHost.make.pipe(
          Effect.provide(DesktopClientSettings.layerTest()),
        );
        const remoteKey = { ...key, desktopHostId: "remote-a" };
        const events = yield* Queue.unbounded<{
          desktopHostId: string;
          event: DesktopBrowserEvent;
        }>();
        yield* host.remoteEvents.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped({ startImmediately: true }),
        );
        host.attach(remoteKey, makeDebuggee().tab, "runtime-a");
        yield* Queue.take(events);
        const taken = makePopup(true, true);
        host.registerPopup(remoteKey, taken.window);
        expect(taken.attachCount()).toBe(0);
        const popup = makePopup();
        host.registerPopup(remoteKey, popup.window);
        const created = (yield* Queue.take(events)).event;
        if (created.type !== "popupCreated") throw new Error("Missing popup registration.");
        for (const owner of ["remote-b", "remote-a"]) {
          yield* host.handleRemoteCommand({
            desktopHostId: owner,
            command: {
              type: "bindPopup",
              threadId: key.threadId,
              tabId: "child-tab",
              openerTabId: owner === "remote-a" ? "wrong-tab" : key.tabId,
              popupId: created.popupId,
            },
          });
          yield* host.handleRemoteCommand({
            desktopHostId: owner,
            command: {
              type: "closePopup",
              requestId: "close-foreign",
              threadId: key.threadId,
              tabId: owner === "remote-a" ? "wrong-tab" : key.tabId,
              popupId: created.popupId,
            },
          });
        }
        expect(popup.window.isDestroyed()).toBe(false);
        yield* host.handleRemoteCommand({
          desktopHostId: "remote-a",
          command: { type: "announce" },
        });
        expect((yield* Queue.take(events)).event.type).toBe("attached");
        expect((yield* Queue.take(events)).event).toEqual(created);
        yield* host.handleRemoteCommand({
          desktopHostId: "remote-a",
          command: {
            type: "closePopup",
            requestId: "close-popup",
            ...key,
            popupId: created.popupId,
          },
        });
        expect((yield* Queue.take(events)).event).toEqual({
          type: "popupClosed",
          ...key,
          popupId: created.popupId,
        });
        expect(popup.window.isDestroyed()).toBe(true);
        // Its first close acknowledgement may have been sent while disconnected.
        // A retry confirms absence without recreating a window or debugger.
        yield* host.handleRemoteCommand({
          desktopHostId: "remote-a",
          command: {
            type: "closePopup",
            requestId: "close-popup",
            ...key,
            popupId: created.popupId,
          },
        });
        expect((yield* Queue.take(events)).event).toEqual({
          type: "popupClosed",
          ...key,
          popupId: created.popupId,
        });
        expect(popup.attachCount()).toBe(1);
      }),
  );

  it.effect("reports hidden recording activity without claiming that its window is presented", () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make.pipe(
        Effect.provide(DesktopClientSettings.layerTest()),
      );
      const events = yield* Queue.unbounded<DesktopBrowserEvent>();
      yield* host.remoteEvents.pipe(
        Stream.runForEach(({ event }) => Queue.offer(events, event)),
        Effect.forkScoped({ startImmediately: true }),
      );
      const debuggee = makeDebuggee();
      host.setMainWindow(makePresentationWindow(false).window);
      host.attach({ ...key, desktopHostId: "remote-a" }, debuggee.tab, "runtime-a");
      expect(yield* Queue.take(events)).toEqual({
        type: "attached",
        ...key,
        supportsNativeSurface: true,
      });
      host.setPresentation({ runtimeTabId: "runtime-a", presented: false, rendering: true }, 77);
      expect(yield* Queue.take(events)).toEqual({ type: "rendering", ...key, active: true });
      yield* host.handleRemoteCommand({ desktopHostId: "remote-a", command: { type: "announce" } });
      expect(yield* Queue.take(events)).toEqual({
        type: "attached",
        ...key,
        supportsNativeSurface: true,
        rendering: true,
      });
      host.setPresentation({ runtimeTabId: "runtime-a", presented: false, rendering: false }, 77);
      expect(yield* Queue.take(events)).toEqual({ type: "rendering", ...key, active: false });
      expect(yield* Queue.size(events)).toBe(0);
    }),
  );

  it.effect(
    "reports visible slots across late attachment and reconnect without treating capture as visible",
    () =>
      Effect.gen(function* () {
        const host = yield* DesktopBrowserHost.make.pipe(
          Effect.provide(DesktopClientSettings.layerTest()),
        );
        const events = yield* Queue.unbounded<{
          desktopHostId: string;
          event: DesktopBrowserEvent;
        }>();
        yield* host.remoteEvents.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped({ startImmediately: true }),
        );
        const debuggee = makeDebuggee();
        const remoteKey = { ...key, desktopHostId: "remote-a" };
        host.setMainWindow(makePresentationWindow().window);
        host.setPresentation({ runtimeTabId: "runtime-a", presented: true }, 77);
        host.attach(remoteKey, debuggee.tab, "runtime-a");
        expect((yield* Queue.take(events)).event).toMatchObject({
          type: "attached",
          presented: true,
        });
        host.setPresentation({ runtimeTabId: "runtime-a", presented: false }, 78);
        yield* host.handleRemoteCommand({
          desktopHostId: "remote-a",
          command: { type: "announce" },
        });
        expect((yield* Queue.take(events)).event).toMatchObject({
          type: "attached",
          presented: true,
        });
        host.setPresentation({ runtimeTabId: "runtime-a", presented: false }, 77);
        expect((yield* Queue.take(events)).event).toEqual({
          type: "presentation",
          ...key,
          presented: false,
        });
        yield* host.handleRemoteCommand({
          desktopHostId: "remote-a",
          command: {
            type: "surface",
            ...key,
            requestId: "capture",
            leaseId: "qa",
            action: "acquire",
          },
        });
        host.surfaceResponse(
          {
            requestId: debuggee.surfaceRequests[0]!.requestId,
            viewport: { width: 1280, height: 800 },
          },
          77,
        );
        expect((yield* Queue.take(events)).event.type).toBe("surfaceReady");
        yield* host.handleRemoteCommand({
          desktopHostId: "remote-a",
          command: { type: "announce" },
        });
        expect((yield* Queue.take(events)).event).toEqual({
          type: "attached",
          ...key,
          supportsNativeSurface: true,
        });
      }),
  );

  it.effect(
    "native window hide/show controls PiP and main-slot visibility without closing either",
    () =>
      Effect.gen(function* () {
        const host = yield* DesktopBrowserHost.make.pipe(
          Effect.provide(DesktopClientSettings.layerTest()),
        );
        const events = yield* Queue.unbounded<{
          desktopHostId: string;
          event: DesktopBrowserEvent;
        }>();
        yield* host.remoteEvents.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped({ startImmediately: true }),
        );
        const main = makePresentationWindow(false);
        const pip = makePresentationWindow(false);
        host.setMainWindow(main.window);
        host.attach({ ...key, desktopHostId: "remote-a" }, makeDebuggee().tab, "runtime-a");
        expect((yield* Queue.take(events)).event).toMatchObject({ type: "attached" });
        host.setPictureInPictureWindow("runtime-a", pip.window);
        pip.show();
        expect((yield* Queue.take(events)).event).toMatchObject({
          type: "presentation",
          presented: true,
        });
        // macOS Hide hides the windows while keeping the PiP session open.
        pip.hide();
        expect((yield* Queue.take(events)).event).toMatchObject({
          type: "presentation",
          presented: false,
        });
        pip.show();
        expect((yield* Queue.take(events)).event).toMatchObject({ presented: true });
        main.show();
        pip.hide();
        // An open main window with no selected Browser slot is still invisible.
        expect((yield* Queue.take(events)).event).toMatchObject({ presented: false });
        host.setPresentation({ runtimeTabId: "runtime-a", presented: true }, 77);
        expect((yield* Queue.take(events)).event).toMatchObject({ presented: true });
        main.hide();
        expect((yield* Queue.take(events)).event).toMatchObject({ presented: false });
        main.show();
        expect((yield* Queue.take(events)).event).toMatchObject({ presented: true });
        main.minimize();
        expect((yield* Queue.take(events)).event).toMatchObject({ presented: false });
        main.restore();
        expect((yield* Queue.take(events)).event).toMatchObject({ presented: true });
        host.setPictureInPictureWindow("runtime-a", null);
      }),
  );

  it.effect("announces tabs already attached to a backend that starts later", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost.pipe(Effect.provide(DesktopClientSettings.layerTest()));
      host.attach(key, makeDebuggee().tab, "runtime-local");
      expect(yield* takeEvents(host, 1)).toEqual([
        { type: "attached", ...key, supportsNativeSurface: true },
      ]);
      expect(yield* takeEvents(host, 1)).toEqual([
        { type: "attached", ...key, supportsNativeSurface: true },
      ]);
    }),
  );

  it.effect("announces a guest still loading its first page only once that page is up", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost.pipe(Effect.provide(DesktopClientSettings.layerTest()));
      const loading = makeDebuggee({ loading: true });
      const other = { ...key, tabId: "tab-2" };
      const reader = yield* takeEvents(host, 3).pipe(Effect.forkScoped);

      yield* Effect.yieldNow;
      host.attach(key, loading.tab, key.tabId);
      host.setShown(key, true);
      host.attach(other, makeDebuggee().tab, other.tabId);
      loading.domReady();

      expect(yield* Fiber.join(reader)).toEqual([
        { type: "attached", ...other, supportsNativeSurface: true },
        { type: "attached", ...key, supportsNativeSurface: true },
        { type: "shown", ...key, shown: true },
      ]);
    }),
  );

  it.effect(
    "keeps a loading guest unannounced across a replaced navigation and a new backend",
    () =>
      Effect.gen(function* () {
        const host = yield* makeDrawnHost.pipe(Effect.provide(DesktopClientSettings.layerTest()));
        const loading = makeDebuggee({ loading: true });
        const other = { ...key, tabId: "tab-2" };
        host.attach(key, loading.tab, key.tabId);
        loading.failLoad(-3);
        const reader = yield* takeEvents(host, 2).pipe(Effect.forkScoped);

        yield* Effect.yieldNow;
        host.attach(other, makeDebuggee().tab, other.tabId);
        loading.domReady();

        expect(yield* Fiber.join(reader)).toEqual([
          { type: "attached", ...other, supportsNativeSurface: true },
          { type: "attached", ...key, supportsNativeSurface: true },
        ]);
      }),
  );

  it.effect(
    "announces a first page that never comes up, but never a tab closed or destroyed first",
    () =>
      Effect.gen(function* () {
        const host = yield* makeDrawnHost.pipe(Effect.provide(DesktopClientSettings.layerTest()));
        const closed = { ...key, tabId: "tab-2" };
        const destroyed = { ...key, tabId: "tab-3" };
        const destroyedGuest = makeDebuggee({ loading: true });
        const reader = yield* takeEvents(host, 1).pipe(Effect.forkScoped);

        yield* Effect.yieldNow;
        host.attach(closed, makeDebuggee({ loading: true }).tab, closed.tabId);
        host.detach(closed);
        host.attach(destroyed, destroyedGuest.tab, destroyed.tabId);
        destroyedGuest.destroy();
        host.attach(key, makeDebuggee({ loading: true }).tab, key.tabId);
        yield* TestClock.adjust("5 seconds");

        expect(yield* Fiber.join(reader)).toEqual([
          { type: "attached", ...key, supportsNativeSurface: true },
        ]);
      }),
  );

  it.effect("re-sends shown to a backend that starts later and when a tab attaches again", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost.pipe(Effect.provide(DesktopClientSettings.layerTest()));
      host.attach(key, makeDebuggee().tab, "runtime-tab");
      host.setShown(key, true);
      const reader = yield* takeEvents(host, 5).pipe(Effect.forkScoped);

      yield* Effect.yieldNow;
      host.detach(key);
      host.attach(key, makeDebuggee().tab, "runtime-tab");

      expect(yield* Fiber.join(reader)).toEqual([
        { type: "attached", ...key, supportsNativeSurface: true },
        { type: "shown", ...key, shown: true },
        { type: "detached", ...key },
        { type: "attached", ...key, supportsNativeSurface: true },
        { type: "shown", ...key, shown: true },
      ]);
    }),
  );

  it.effect("replays an explicit hidden report before announcing another tab", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost.pipe(Effect.provide(DesktopClientSettings.layerTest()));
      const other = { ...key, tabId: "tab-2" };
      host.setShown(key, false);
      host.attach(key, makeDebuggee().tab, "runtime-tab");
      host.setShown(other, true);
      host.attach(other, makeDebuggee().tab, "runtime-other");

      expect(yield* takeEvents(host, 3)).toEqual([
        { type: "attached", ...key, supportsNativeSurface: true },
        { type: "shown", ...key, shown: false },
        { type: "attached", ...other, supportsNativeSurface: true },
      ]);
    }),
  );

  it.effect(
    "hands the renderer the viewer size until the server lets go, exits, or the guest goes",
    () =>
      Effect.gen(function* () {
        const host = yield* DesktopBrowserHost.make.pipe(
          Effect.provide(DesktopClientSettings.layerTest()),
        );
        const sizes = yield* watchViewerSizes(host);
        const backend = yield* host.events.pipe(Stream.runDrain, Effect.forkScoped);
        yield* Effect.yieldNow;
        host.attach(key, makeDebuggee().tab, "runtime-tab");
        const viewerSize = (size: { width: number; height: number } | null) =>
          host.handleCommandLine(encodeJson({ type: "viewerSize", ...key, size }));

        yield* viewerSize({ width: 1200, height: 900 });
        yield* viewerSize({ width: 1200, height: 900 });
        yield* viewerSize({ width: 1000, height: 700 });
        yield* host.handleCommandLine(encodeJson({ type: "release", ...key }));
        yield* viewerSize({ width: 800, height: 600 });
        yield* Fiber.interrupt(backend);
        yield* viewerSize({ width: 700, height: 500 });
        host.detach(key);
        yield* Effect.yieldNow;

        expect(sizes).toEqual(["1200x900", "1000x700", null, "800x600", null, "700x500", null]);
      }),
  );

  it.effect("drops replies from a relay the server released", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost.pipe(Effect.provide(DesktopClientSettings.layerTest()));
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab, "runtime-local");
      const reader = yield* takeEvents(host, 2).pipe(Effect.forkScoped);

      yield* Effect.yieldNow;
      const command = (id: number, method: string) =>
        host.handleCommandLine(
          encodeJson({
            type: "cdp",
            ...key,
            message: encodeJson({ id, method, sessionId: "t3-preview-page" }),
          }),
        );
      yield* command(1, "Page.captureScreenshot");
      yield* host.handleCommandLine(encodeJson({ type: "release", ...key }));
      yield* command(2, "DOM.enable");
      yield* settle;
      debuggee.release();
      const [, reply] = yield* Fiber.join(reader);

      expect(reply).toMatchObject({ type: "cdp" });
      expect(decodeCdpReply((reply as { message: string }).message).id).toBe(2);
    }),
  );

  it.effect("sends a page one screenshot at a time", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost.pipe(Effect.provide(DesktopClientSettings.layerTest()));
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab, "runtime-local");
      const replies = yield* watchReplies(host);

      yield* command(host, 1, "Page.captureScreenshot");
      yield* command(host, 2, "Page.captureScreenshot");
      yield* command(host, 3, "DOM.enable");
      yield* settle;
      expect(debuggee.sent).toEqual([1, 3]);

      debuggee.releaseFirst();
      expect(yield* Queue.take(replies)).toBe(1);
      expect(debuggee.sent).toEqual([1, 3, 2]);
    }),
  );

  it.effect(
    "sends a screenshot once the client draws the guest at full detail, or soon after",
    () =>
      Effect.gen(function* () {
        const host = yield* DesktopBrowserHost.make.pipe(
          Effect.provide(DesktopClientSettings.layerTest()),
        );
        const debuggee = makeDebuggee();
        host.attach(key, debuggee.tab, "runtime-local");
        const replies = yield* watchReplies(host);

        yield* command(host, 1, "Page.captureScreenshot");
        yield* settle;
        expect(debuggee.sent).toEqual([]);
        host.setCaptureDrawn(key, true);
        yield* settle;
        expect(debuggee.sent).toEqual([1]);
        debuggee.releaseFirst();
        expect(yield* Queue.take(replies)).toBe(1);

        // A client that never draws, such as a hidden window, only delays the capture.
        host.setCaptureDrawn(key, false);
        yield* command(host, 2, "Page.captureScreenshot");
        yield* settle;
        expect(debuggee.sent).toEqual([1]);
        yield* TestClock.adjust("1 second");
        yield* settle;
        expect(debuggee.sent).toEqual([1, 2]);
      }).pipe(Effect.scoped),
  );

  it.effect("prods a guest its window stopped drawing until what waits on it settles", () =>
    Effect.gen(function* () {
      let drawsWhenCaptured = true;
      let capturesStall = false;
      const host = yield* makeDrawnHost.pipe(Effect.provide(DesktopClientSettings.layerTest()));
      const debuggee = makeDebuggee({
        drawsOnlyWhenCaptured: () => drawsWhenCaptured,
        capturesStall: () => capturesStall,
      });
      host.attach(key, debuggee.tab, "runtime-local");
      const replies = yield* watchReplies(host);
      const painting = yield* watchPainting(host);

      yield* command(host, 1, "Page.captureScreenshot");
      yield* settle;
      expect(debuggee.sent).toEqual([1]);
      yield* TestClock.adjust("250 millis");
      expect(yield* Queue.take(replies)).toBe(1);
      expect(debuggee.nativeCaptures()).toBe(1);

      // A wait that settles within a frame is never prodded.
      yield* command(host, 3, "Page.captureScreenshot");
      yield* settle;
      debuggee.releaseFirst();
      expect(yield* Queue.take(replies)).toBe(3);
      yield* TestClock.adjust("1 second");
      expect(debuggee.nativeCaptures()).toBe(1);

      // A long wait is prodded less often as it goes on, once per tick though it holds focus too.
      drawsWhenCaptured = false;
      yield* command(host, 4, "Page.captureScreenshot");
      yield* settle;
      for (const [wait, prods] of [
        ["250 millis", 2],
        ["500 millis", 3],
        ["1 second", 4],
        ["2 seconds", 5],
        ["2 seconds", 6],
      ] as const) {
        yield* TestClock.adjust(wait);
        expect(debuggee.nativeCaptures()).toBe(prods);
      }
      debuggee.releaseFirst();
      expect(yield* Queue.take(replies)).toBe(4);
      yield* TestClock.adjust("10 seconds");
      expect(debuggee.nativeCaptures()).toBe(6);

      // A command that outlasts its first prod is painted like a capture, which also unthrottles it.
      // A wait the agent's turn gave up on is no longer prodded.
      yield* command(host, 5, "Runtime.evaluate");
      yield* settle;
      painting.length = 0;
      yield* TestClock.adjust("250 millis");
      expect(debuggee.nativeCaptures()).toBe(7);
      expect(painting).toEqual([true]);
      yield* host.handleCommandLine(
        encodeJson({ type: "turn", threadId: key.threadId, active: false }),
      );
      yield* TestClock.adjust("10 seconds");
      expect(debuggee.nativeCaptures()).toBe(7);
      expect(painting).toEqual([true, false]);
      debuggee.releaseFirst();
      expect(yield* Queue.take(replies)).toBe(5);

      // Captures Electron never settles pile up no further than two.
      capturesStall = true;
      yield* command(host, 6, "Runtime.evaluate");
      yield* settle;
      yield* TestClock.adjust("10 seconds");
      expect(debuggee.nativeCaptures()).toBe(9);
      debuggee.releaseFirst();
      expect(yield* Queue.take(replies)).toBe(6);
      // Even across a reattach of the same guest, as when DevTools closes.
      host.detach(key);
      host.attach(key, debuggee.tab, "runtime-local");
      const reattached = yield* watchReplies(host);
      yield* command(host, 7, "Runtime.evaluate");
      yield* settle;
      yield* TestClock.adjust("10 seconds");
      expect(debuggee.nativeCaptures()).toBe(9);
      debuggee.releaseFirst();
      expect(yield* Queue.take(reattached)).toBe(7);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps timed-out native captures serialized and drops expired queued captures", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost.pipe(Effect.provide(DesktopClientSettings.layerTest()));
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab, "runtime-local");
      const replies = yield* watchReplies(host);

      yield* command(host, 1, "Page.captureScreenshot");
      yield* command(host, 2, "Page.captureScreenshot");
      yield* TestClock.adjust(8000);
      const timedOut = [yield* Queue.take(replies), yield* Queue.take(replies)];
      expect(timedOut.toSorted()).toEqual([1, 2]);
      yield* command(host, 3, "Page.captureScreenshot");
      expect(debuggee.sent).toEqual([1]);

      const sent = debuggee.nextSend();
      debuggee.releaseFirst();
      yield* Effect.promise(() => sent);
      expect(debuggee.sent).toEqual([1, 3]);
      debuggee.releaseFirst();
      expect(yield* Queue.take(replies)).toBe(3);
    }).pipe(Effect.scoped),
  );

  it.effect("stops waiting on a screenshot the page navigated away from", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost.pipe(Effect.provide(DesktopClientSettings.layerTest()));
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab, "runtime-local");
      const replies = yield* watchReplies(host);

      yield* command(host, 1, "Page.captureScreenshot");
      yield* command(host, 2, "Page.captureScreenshot");
      yield* command(host, 3, "Page.captureScreenshot");
      yield* settle;
      const sent = debuggee.nextSend();
      debuggee.navigate();
      yield* Effect.promise(() => sent);
      expect(debuggee.sent).toEqual([1, 2]);

      // The superseded screenshot answering late must not start a third beside the second.
      debuggee.releaseFirst();
      expect(yield* Queue.take(replies)).toBe(1);
      expect(debuggee.sent).toEqual([1, 2]);

      debuggee.releaseFirst();
      expect(yield* Queue.take(replies)).toBe(2);
      expect(debuggee.sent).toEqual([1, 2, 3]);
    }),
  );

  it.effect("drops screenshots a released relay left waiting", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost.pipe(Effect.provide(DesktopClientSettings.layerTest()));
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab, "runtime-local");

      yield* command(host, 1, "Page.captureScreenshot");
      yield* command(host, 2, "Page.captureScreenshot");
      yield* settle;
      yield* host.handleCommandLine(encodeJson({ type: "release", ...key }));
      yield* command(host, 3, "Page.captureScreenshot");
      expect(debuggee.sent).toEqual([1]);

      const sent = debuggee.nextSend();
      debuggee.release();
      yield* Effect.promise(() => sent);
      expect(debuggee.sent).toEqual([1, 3]);
    }),
  );

  it.effect("emulates focus while the server drives a guest, then lets a hidden one throttle", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost.pipe(Effect.provide(DesktopClientSettings.layerTest()));
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab, "runtime-local");

      yield* command(host, 1, "DOM.enable");
      yield* settle;
      expect(debuggee.focusEmulation).toEqual([true]);
      expect(debuggee.sent).toEqual([1]);
      debuggee.release();
      yield* settle;

      yield* TestClock.adjust("4 seconds");
      yield* command(host, 2, "Input.dispatchMouseEvent");
      yield* settle;
      debuggee.release();
      yield* settle;
      yield* TestClock.adjust("4 seconds");
      expect(debuggee.focusEmulation).toEqual([true]);

      yield* TestClock.adjust("10 seconds");
      expect(debuggee.focusEmulation).toEqual([true, false]);

      yield* command(host, 3, "Page.captureScreenshot");
      yield* settle;
      expect(debuggee.focusEmulation).toEqual([true, false, true]);
      expect(debuggee.sent).toEqual([1, 2, 3]);
    }),
  );

  it.effect("keeps a guest focused while a command it is running is still pending", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost.pipe(Effect.provide(DesktopClientSettings.layerTest()));
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab, "runtime-local");
      const replies = yield* watchReplies(host);

      // An evaluation awaiting the page's next frame, which a throttled guest never paints.
      yield* command(host, 1, "Runtime.evaluate");
      yield* settle;
      expect(debuggee.sent).toEqual([1]);
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true]);

      debuggee.release();
      expect(yield* Queue.take(replies)).toBe(1);
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true, false]);
    }),
  );

  it.effect("lets a guest throttle once Chromium can no longer answer its pending command", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost.pipe(Effect.provide(DesktopClientSettings.layerTest()));
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab, "runtime-local");

      yield* command(host, 1, "Runtime.evaluate");
      yield* settle;
      yield* host.handleCommandLine(encodeJson({ type: "release", ...key }));
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true, false]);

      // A command the old document never answers.
      yield* command(host, 2, "Page.captureScreenshot");
      yield* settle;
      expect(debuggee.sent).toEqual([1, 2]);
      debuggee.navigate();
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true, false, true, false]);
    }),
  );

  it.effect("keeps a guest focused for the screenshot a navigation lets start", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost.pipe(Effect.provide(DesktopClientSettings.layerTest()));
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab, "runtime-local");

      yield* command(host, 1, "Page.captureScreenshot");
      yield* command(host, 2, "Page.captureScreenshot");
      yield* settle;
      const sent = debuggee.nextSend();
      debuggee.navigate();
      yield* Effect.promise(() => sent);
      expect(debuggee.sent).toEqual([1, 2]);
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true]);
    }),
  );

  it.effect("never sends a screenshot a navigation superseded while focus was changing", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost.pipe(Effect.provide(DesktopClientSettings.layerTest()));
      const debuggee = makeDebuggee({ deferFocus: true });
      host.attach(key, debuggee.tab, "runtime-local");

      yield* command(host, 1, "Page.captureScreenshot");
      yield* command(host, 2, "Page.captureScreenshot");
      yield* settle;
      debuggee.navigate();
      debuggee.settleFocus();
      yield* settle;
      // Two captures in flight would undo the one-at-a-time guard.
      expect(debuggee.sent).toEqual([2]);
    }),
  );

  it.effect("keeps a guest focused when its turn starts after the agent's first command", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost.pipe(Effect.provide(DesktopClientSettings.layerTest()));
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab, "runtime-local");
      const turn = (active: boolean) =>
        host.handleCommandLine(encodeJson({ type: "turn", threadId: key.threadId, active }));

      yield* command(host, 1, "Input.dispatchKeyEvent");
      yield* settle;
      yield* turn(true);
      debuggee.release();
      yield* settle;
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true]);

      yield* turn(false);
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true, false]);
    }),
  );

  it.effect("lets a guest throttle through a turn that only sent it housekeeping", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost.pipe(Effect.provide(DesktopClientSettings.layerTest()));
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab, "runtime-local");
      yield* host.handleCommandLine(
        encodeJson({ type: "turn", threadId: key.threadId, active: true }),
      );

      // Playwright re-enabling a domain after a reload is not the agent using the tab.
      yield* command(host, 1, "Runtime.enable");
      yield* settle;
      // The relay resets Runtime before a connection's first enable: answer the disable, then the enable.
      debuggee.release();
      yield* settle;
      debuggee.release();
      yield* settle;
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true, false]);

      yield* command(host, 2, "Runtime.evaluate");
      yield* settle;
      debuggee.release();
      yield* settle;
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true, false, true]);
    }),
  );

  it.effect("keeps a guest the agent used focused through its turn's pauses", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost.pipe(Effect.provide(DesktopClientSettings.layerTest()));
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab, "runtime-local");
      const turn = (active: boolean) =>
        host.handleCommandLine(encodeJson({ type: "turn", threadId: key.threadId, active }));

      yield* turn(true);
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([]);

      yield* command(host, 1, "Input.dispatchKeyEvent");
      yield* settle;
      debuggee.release();
      yield* settle;
      // The model thinks between steps; a focus-sensitive menu must not blur meanwhile.
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true]);

      yield* turn(false);
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true, false]);
    }),
  );

  it.effect(
    "ends a command's hold with the turn that sent it, even if Chromium never answers",
    () =>
      Effect.gen(function* () {
        const host = yield* makeDrawnHost.pipe(Effect.provide(DesktopClientSettings.layerTest()));
        const debuggee = makeDebuggee();
        host.attach(key, debuggee.tab, "runtime-local");
        yield* host.handleCommandLine(
          encodeJson({ type: "turn", threadId: key.threadId, active: true }),
        );

        // A screenshot of a hidden guest the server already gave up on.
        yield* command(host, 1, "Page.captureScreenshot");
        yield* settle;
        expect(debuggee.sent).toEqual([1]);
        yield* host.handleCommandLine(
          encodeJson({ type: "turn", threadId: key.threadId, active: false }),
        );
        yield* TestClock.adjust("1 minute");
        expect(debuggee.focusEmulation).toEqual([true, false]);
      }),
  );

  it.effect("ends the agent's own session's holds with its turn, but not a viewer's stream", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost.pipe(Effect.provide(DesktopClientSettings.layerTest()));
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab, "runtime-local");
      const replies = yield* watchReplies(host);
      const raw = (message: Record<string, unknown>) =>
        host.handleCommandLine(encodeJson({ type: "cdp", ...key, message: encodeJson(message) }));
      const turn = (active: boolean) =>
        host.handleCommandLine(encodeJson({ type: "turn", threadId: key.threadId, active }));

      // The server's own CDP session, evaluating a promise that never settles.
      yield* turn(true);
      yield* raw({ id: 1, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      expect(yield* Queue.take(replies)).toBe(1);
      yield* raw({ id: 2, method: "Runtime.evaluate", sessionId: "t3-preview-page-1" });
      yield* settle;
      yield* turn(false);
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true, false]);

      // A viewer streaming the guest keeps it focused through a turn's end.
      yield* turn(true);
      yield* raw({ id: 3, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      expect(yield* Queue.take(replies)).toBe(3);
      yield* raw({ id: 4, method: "Page.startScreencast", sessionId: "t3-preview-page-2" });
      yield* settle;
      yield* turn(false);
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true, false, true]);
    }),
  );

  it.effect("paints for a screenshot queued behind one its viewer abandoned mid-capture", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost.pipe(Effect.provide(DesktopClientSettings.layerTest()));
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab, "runtime-local");
      const replies = yield* watchReplies(host);
      const painting = yield* watchPainting(host);
      const raw = (message: Record<string, unknown>) =>
        host.handleCommandLine(encodeJson({ type: "cdp", ...key, message: encodeJson(message) }));

      yield* raw({ id: 1, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      expect(yield* Queue.take(replies)).toBe(1);
      yield* raw({ id: 2, method: "Page.captureScreenshot", sessionId: "t3-preview-page-1" });
      yield* settle;
      yield* raw({
        id: 3,
        method: "Target.detachFromTarget",
        params: { sessionId: "t3-preview-page-1" },
      });
      expect(yield* Queue.take(replies)).toBe(3);
      expect(painting).toEqual([true]);

      // The agent's screenshot waits its turn; painting lets the abandoned one finish first.
      yield* command(host, 4, "Page.captureScreenshot");
      yield* settle;
      expect(painting).toEqual([true]);
      debuggee.release();
      expect(yield* Queue.take(replies)).toBe(2);
      yield* settle;
      expect(debuggee.sent).toEqual([undefined, 4]);
      expect(painting).toEqual([true]);
      debuggee.release();
      expect(yield* Queue.take(replies)).toBe(4);
      yield* settle;
      expect(painting).toEqual([true, false]);
    }),
  );

  it.effect("stops painting for a queued screenshot once its session detaches", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost.pipe(Effect.provide(DesktopClientSettings.layerTest()));
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab, "runtime-local");
      const replies = yield* watchReplies(host);
      const painting = yield* watchPainting(host);
      const raw = (message: Record<string, unknown>) =>
        host.handleCommandLine(encodeJson({ type: "cdp", ...key, message: encodeJson(message) }));
      const turn = (active: boolean) =>
        host.handleCommandLine(encodeJson({ type: "turn", threadId: key.threadId, active }));

      // The agent's screenshot is abandoned at turn end; a viewer's waits behind it, then leaves.
      yield* turn(true);
      yield* command(host, 1, "Page.captureScreenshot");
      yield* settle;
      yield* turn(false);
      yield* raw({ id: 2, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      expect(yield* Queue.take(replies)).toBe(2);
      yield* raw({ id: 3, method: "Page.captureScreenshot", sessionId: "t3-preview-page-1" });
      yield* settle;
      expect(painting).toEqual([true]);
      yield* raw({
        id: 4,
        method: "Target.detachFromTarget",
        params: { sessionId: "t3-preview-page-1" },
      });
      expect(yield* Queue.take(replies)).toBe(4);

      // The agent's answers late; the viewer's is dropped unsent, so nothing is left to paint.
      debuggee.release();
      yield* settle;
      expect(debuggee.sent).toEqual([1]);
      expect(painting).toEqual([true, false]);
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true, false]);
    }),
  );

  it.effect("never sends a screenshot whose session detached while focus was changing", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost.pipe(Effect.provide(DesktopClientSettings.layerTest()));
      const debuggee = makeDebuggee({ deferFocus: true });
      host.attach(key, debuggee.tab, "runtime-local");
      const replies = yield* watchReplies(host);
      const raw = (message: Record<string, unknown>) =>
        host.handleCommandLine(encodeJson({ type: "cdp", ...key, message: encodeJson(message) }));

      yield* raw({ id: 1, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      expect(yield* Queue.take(replies)).toBe(1);
      yield* raw({ id: 2, method: "Page.captureScreenshot", sessionId: "t3-preview-page-1" });
      yield* raw({
        id: 3,
        method: "Target.detachFromTarget",
        params: { sessionId: "t3-preview-page-1" },
      });
      expect(yield* Queue.take(replies)).toBe(3);
      debuggee.settleFocus();
      yield* settle;
      expect(debuggee.sent).toEqual([]);
    }),
  );

  it.effect("holds no focus for a screenshot still queued when the agent's turn ends", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost.pipe(Effect.provide(DesktopClientSettings.layerTest()));
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab, "runtime-local");
      const painting = yield* watchPainting(host);
      const turn = (active: boolean) =>
        host.handleCommandLine(encodeJson({ type: "turn", threadId: key.threadId, active }));

      yield* turn(true);
      yield* command(host, 1, "Page.captureScreenshot");
      yield* command(host, 2, "Page.captureScreenshot");
      yield* settle;
      yield* turn(false);
      yield* settle;
      expect(painting).toEqual([true]);

      // The first answers late; the second still goes in turn, painting but holding no focus.
      debuggee.releaseFirst();
      yield* settle;
      expect(debuggee.sent).toEqual([1, 2]);
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true, false]);
      expect(painting).toEqual([true]);
      debuggee.release();
      yield* settle;
      expect(painting).toEqual([true, false]);
    }),
  );

  it.effect("lets a guest throttle when Chromium refuses a viewer's screencast", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost.pipe(Effect.provide(DesktopClientSettings.layerTest()));
      const debuggee = makeDebuggee({ refuse: (method) => method === "Page.startScreencast" });
      host.attach(key, debuggee.tab, "runtime-local");
      const replies = yield* watchReplies(host);
      const painting = yield* watchPainting(host);
      const raw = (message: Record<string, unknown>) =>
        host.handleCommandLine(encodeJson({ type: "cdp", ...key, message: encodeJson(message) }));

      yield* raw({ id: 1, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      expect(yield* Queue.take(replies)).toBe(1);
      yield* raw({ id: 2, method: "Page.startScreencast", sessionId: "t3-preview-page-1" });
      expect(yield* Queue.take(replies)).toBe(2);
      yield* settle;
      expect(painting).toEqual([true, false]);
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true, false]);
    }),
  );

  it.effect("lets a guest throttle after a person's input through a viewer that then closed", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost.pipe(Effect.provide(DesktopClientSettings.layerTest()));
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab, "runtime-local");
      const replies = yield* watchReplies(host);
      const raw = (message: Record<string, unknown>) =>
        host.handleCommandLine(encodeJson({ type: "cdp", ...key, message: encodeJson(message) }));

      yield* host.handleCommandLine(
        encodeJson({ type: "turn", threadId: key.threadId, active: true }),
      );
      yield* raw({ id: 1, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      expect(yield* Queue.take(replies)).toBe(1);
      yield* raw({ id: 2, method: "Page.startScreencast", sessionId: "t3-preview-page-1" });
      yield* raw({ id: 3, method: "Input.dispatchMouseEvent", sessionId: "t3-preview-page-1" });
      yield* settle;
      debuggee.release();
      yield* raw({
        id: 4,
        method: "Target.detachFromTarget",
        params: { sessionId: "t3-preview-page-1" },
      });
      yield* settle;
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true, false]);
    }),
  );

  it.effect("keeps a page's screencast when a child session's screencast is refused", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost.pipe(Effect.provide(DesktopClientSettings.layerTest()));
      const debuggee = makeDebuggee({
        refuse: (method, sessionId) => method === "Page.startScreencast" && sessionId !== undefined,
      });
      host.attach(key, debuggee.tab, "runtime-local");
      const replies = yield* watchReplies(host);
      const raw = (message: Record<string, unknown>) =>
        host.handleCommandLine(encodeJson({ type: "cdp", ...key, message: encodeJson(message) }));

      yield* command(host, 1, "Page.startScreencast");
      yield* settle;
      debuggee.release();
      expect(yield* Queue.take(replies)).toBe(1);
      yield* raw({ id: 2, method: "Page.startScreencast", sessionId: "child-frame" });
      expect(yield* Queue.take(replies)).toBe(2);
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true]);
    }),
  );

  it.effect("ignores a screencast that arrives on a session after it detached", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost.pipe(Effect.provide(DesktopClientSettings.layerTest()));
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab, "runtime-local");
      const replies = yield* watchReplies(host);
      const raw = (message: Record<string, unknown>) =>
        host.handleCommandLine(encodeJson({ type: "cdp", ...key, message: encodeJson(message) }));

      yield* raw({ id: 1, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      expect(yield* Queue.take(replies)).toBe(1);
      yield* raw({
        id: 2,
        method: "Target.detachFromTarget",
        params: { sessionId: "t3-preview-page-1" },
      });
      expect(yield* Queue.take(replies)).toBe(2);
      yield* raw({ id: 3, method: "Page.startScreencast", sessionId: "t3-preview-page-1" });
      yield* settle;
      debuggee.release();
      yield* settle;
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true, false]);
    }),
  );

  it.effect("lets a guest throttle once the session waiting on its command detaches", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost.pipe(Effect.provide(DesktopClientSettings.layerTest()));
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab, "runtime-local");
      const replies = yield* watchReplies(host);
      const raw = (message: Record<string, unknown>) =>
        host.handleCommandLine(encodeJson({ type: "cdp", ...key, message: encodeJson(message) }));

      // A viewer's own CDP session, closed while its still of a hidden guest is pending.
      yield* raw({ id: 1, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      expect(yield* Queue.take(replies)).toBe(1);
      yield* raw({ id: 2, method: "Page.captureScreenshot", sessionId: "t3-preview-page-1" });
      yield* settle;
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true]);

      yield* raw({
        id: 3,
        method: "Target.detachFromTarget",
        params: { sessionId: "t3-preview-page-1" },
      });
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true, false]);
    }),
  );

  it.effect("never sends a screenshot queued by a session that has since detached", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost.pipe(Effect.provide(DesktopClientSettings.layerTest()));
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab, "runtime-local");
      const replies = yield* watchReplies(host);
      const raw = (message: Record<string, unknown>) =>
        host.handleCommandLine(encodeJson({ type: "cdp", ...key, message: encodeJson(message) }));

      yield* raw({ id: 1, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      expect(yield* Queue.take(replies)).toBe(1);
      yield* command(host, 2, "Page.captureScreenshot");
      yield* raw({ id: 3, method: "Page.captureScreenshot", sessionId: "t3-preview-page-1" });
      yield* raw({
        id: 4,
        method: "Target.detachFromTarget",
        params: { sessionId: "t3-preview-page-1" },
      });
      yield* settle;
      debuggee.release();
      expect(yield* Queue.take(replies)).toBe(4);
      // The dropped screenshot's error reply leaves as the first frees its turn.
      expect([yield* Queue.take(replies), yield* Queue.take(replies)]).toEqual([3, 2]);
      yield* settle;
      expect(debuggee.sent).toEqual([2]);

      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true, false]);
    }),
  );

  it.effect("keeps a streamed guest focused until its screencast ends", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost.pipe(Effect.provide(DesktopClientSettings.layerTest()));
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab, "runtime-local");

      yield* command(host, 1, "Page.startScreencast");
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true]);

      yield* command(host, 2, "Page.stopScreencast");
      yield* settle;
      debuggee.release();
      yield* settle;
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true, false]);

      // A viewer whose connection went away without stopping its screencast.
      yield* command(host, 3, "Page.startScreencast");
      yield* settle;
      debuggee.release();
      yield* settle;
      yield* TestClock.adjust("1 minute");
      yield* host.handleCommandLine(encodeJson({ type: "release", ...key }));
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true, false, true, false]);
    }),
  );

  it.effect("keeps a guest focused while any of its screencasts runs", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost.pipe(Effect.provide(DesktopClientSettings.layerTest()));
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab, "runtime-local");
      const replies = yield* watchReplies(host);
      const raw = (message: Record<string, unknown>) =>
        host.handleCommandLine(encodeJson({ type: "cdp", ...key, message: encodeJson(message) }));

      // Two viewers, or a viewer and a recording, each on its own session.
      yield* raw({ id: 1, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      yield* raw({ id: 2, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      expect([yield* Queue.take(replies), yield* Queue.take(replies)]).toEqual([1, 2]);
      yield* raw({ id: 3, method: "Page.startScreencast", sessionId: "t3-preview-page-1" });
      yield* raw({ id: 4, method: "Page.startScreencast", sessionId: "t3-preview-page-2" });
      yield* raw({ id: 5, method: "Page.stopScreencast", sessionId: "t3-preview-page-1" });
      yield* settle;
      debuggee.release();
      yield* settle;
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true]);

      yield* raw({
        id: 6,
        method: "Target.detachFromTarget",
        params: { sessionId: "t3-preview-page-2" },
      });
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true, false]);
    }),
  );

  it.effect("finds the frame under the mouse only on a guest the window does not show", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost.pipe(Effect.provide(DesktopClientSettings.layerTest()));
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab, "runtime-local");
      const move = (id: number) =>
        host.handleCommandLine(
          encodeJson({
            type: "cdp",
            ...key,
            message: encodeJson({
              id,
              method: "Input.dispatchMouseEvent",
              params: { id, type: "mouseMoved", x: 5, y: 5 },
              sessionId: "t3-preview-page",
            }),
          }),
        );

      // No cross-site frame is attached yet.
      yield* move(1);
      yield* settle;
      expect(debuggee.methods).toEqual(["Input.dispatchMouseEvent"]);
      debuggee.release();

      debuggee.emit("Target.attachedToTarget", {
        sessionId: "FRAME-SESSION",
        targetInfo: { targetId: "FRAME", type: "iframe" },
      });
      yield* move(2);
      yield* settle;
      expect(debuggee.methods.at(-1)).toBe("Page.getLayoutMetrics");
      // A lookup that fails leaves the event on the page.
      debuggee.releaseFirst();
      yield* settle;
      expect(debuggee.methods.at(-1)).toBe("Input.dispatchMouseEvent");
      debuggee.release();

      host.setShown(key, true);
      yield* move(3);
      yield* settle;
      debuggee.release();
      host.setShown(key, false);
      debuggee.emit("Target.detachedFromTarget", { sessionId: "FRAME-SESSION" });
      yield* move(4);
      yield* settle;
      expect(debuggee.methods.slice(-2)).toEqual([
        "Input.dispatchMouseEvent",
        "Input.dispatchMouseEvent",
      ]);
      expect(debuggee.methods.filter((method) => method === "Page.getLayoutMetrics")).toHaveLength(
        1,
      );
    }),
  );

  // regression: #44003 agent typing into a cross-site iframe field was refused while the preview was unfocused
  it.effect("types into the cross-site frame holding an unfocused guest's focus", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost.pipe(Effect.provide(DesktopClientSettings.layerTest()));
      // The page's focus is an iframe whose document it cannot read; that frame focuses a field.
      const debuggee = makeDebuggee({
        answer: (method, sessionId) => {
          if (method === "Runtime.evaluate") {
            return sessionId === undefined
              ? { result: { type: "object", value: false, objectId: "FOCUSED-IFRAME" } }
              : { result: { type: "undefined" } };
          }
          if (method === "DOM.describeNode") return { node: { frameId: "FRAME" } };
          if (method === "Runtime.releaseObject") return {};
          return undefined;
        },
      });
      host.attach(key, debuggee.tab, "runtime-local");
      const errors: Array<string> = [];
      yield* host.events.pipe(
        Stream.map((line) => decodeEvent(new TextDecoder().decode(line))),
        Stream.runForEach((event) =>
          Effect.sync(() => {
            if (event.type !== "cdp") return;
            const { error } = decodeCdpError(event.message);
            if (error) errors.push(error.message);
          }),
        ),
        Effect.forkScoped,
      );
      yield* Effect.yieldNow;
      debuggee.emit("Target.attachedToTarget", {
        sessionId: "FRAME-SESSION",
        targetInfo: { targetId: "FRAME", type: "iframe" },
      });

      yield* command(host, 1, "Input.insertText");
      yield* settle;
      debuggee.release();
      yield* settle;

      expect(errors).toEqual([]);
      expect(debuggee.methods).toContain("Input.insertText");
      expect(debuggee.sessionIds[debuggee.methods.indexOf("Input.insertText")]).toBe(
        "FRAME-SESSION",
      );
    }).pipe(Effect.scoped),
  );

  it.effect("fails mouse input whose frame detaches before taking it, then moves on", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost.pipe(Effect.provide(DesktopClientSettings.layerTest()));
      const lookup: Record<string, unknown> = {
        "Page.getLayoutMetrics": { cssLayoutViewport: { pageX: 0, pageY: 0 } },
        "DOM.getNodeForLocation": { backendNodeId: 1 },
        "DOM.describeNode": { node: { frameId: "FRAME" } },
        "DOM.getBoxModel": { model: { content: [0, 0, 100, 0, 100, 100, 0, 100] } },
      };
      const debuggee = makeDebuggee({ answer: (method) => lookup[method] });
      // An unfocused guest saves and restores embedder focus around the routed press.
      Object.assign(debuggee.hostContents, { executeJavaScript: async () => undefined });
      host.attach(key, debuggee.tab, "runtime-local");
      const errors: Array<string> = [];
      yield* host.events.pipe(
        Stream.map((line) => decodeEvent(new TextDecoder().decode(line))),
        Stream.runForEach((event) =>
          Effect.sync(() => {
            if (event.type !== "cdp") return;
            const { error } = decodeCdpError(event.message);
            if (error) errors.push(error.message);
          }),
        ),
        Effect.forkScoped,
      );
      yield* Effect.yieldNow;
      const mouse = (id: number, type: string) =>
        host.handleCommandLine(
          encodeJson({
            type: "cdp",
            ...key,
            message: encodeJson({
              id,
              method: "Input.dispatchMouseEvent",
              params: { id, type, x: 5, y: 5 },
              sessionId: "t3-preview-page",
            }),
          }),
        );

      debuggee.emit("Target.attachedToTarget", {
        sessionId: "FRAME-SESSION",
        targetInfo: { targetId: "FRAME", type: "iframe" },
      });
      yield* mouse(1, "mousePressed");
      yield* settle;
      expect(debuggee.sessionIds).toEqual(["FRAME-SESSION"]);

      // Chromium never acknowledges input on a frame that detaches first.
      debuggee.emit("Target.detachedFromTarget", { sessionId: "FRAME-SESSION" });
      yield* settle;
      expect(errors).toEqual([expect.stringContaining("went away before it took this input")]);
      yield* mouse(2, "mouseReleased");
      yield* settle;
      expect(debuggee.sessionIds).toEqual(["FRAME-SESSION", undefined]);
    }),
  );

  it.effect("paints a hidden guest only while the screenshot it is taking is pending", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost.pipe(Effect.provide(DesktopClientSettings.layerTest()));
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab, "runtime-local");
      const painting = yield* watchPainting(host);

      yield* command(host, 1, "DOM.enable");
      yield* settle;
      expect(painting).toEqual([]);

      yield* command(host, 2, "Page.captureScreenshot");
      yield* command(host, 3, "Page.captureScreenshot");
      yield* settle;
      expect(painting).toEqual([true]);

      // The first answers once the guest paints; the queued one then takes its turn.
      debuggee.release();
      yield* settle;
      expect(debuggee.sent).toEqual([1, 2, 3]);
      debuggee.release();
      yield* settle;
      expect(painting).toEqual([true, false]);
    }),
  );

  it.effect("stops painting for a screenshot Chromium never answers once its document goes", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost.pipe(Effect.provide(DesktopClientSettings.layerTest()));
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab, "runtime-local");
      const painting = yield* watchPainting(host);
      const turn = (active: boolean) =>
        host.handleCommandLine(encodeJson({ type: "turn", threadId: key.threadId, active }));

      // The server gave up on it, and the agent's turn ends; Chromium still holds the capture.
      yield* turn(true);
      yield* command(host, 1, "Page.captureScreenshot");
      yield* settle;
      yield* turn(false);
      yield* settle;
      expect(painting).toEqual([true]);

      // The page loads a new document, which also frees the screenshot turn.
      debuggee.navigate();
      expect(painting).toEqual([true, false]);
      yield* command(host, 2, "Page.captureScreenshot");
      yield* settle;
      debuggee.navigate();
      yield* settle;
      expect(painting).toEqual([true, false, true, false]);

      // The server releases the relay; Chromium still holds the capture.
      yield* command(host, 3, "Page.captureScreenshot");
      yield* settle;
      yield* host.handleCommandLine(encodeJson({ type: "release", ...key }));
      yield* settle;
      expect(painting).toEqual([true, false, true, false, true]);

      // The guest detaches; a replacement starts with no screenshot pending.
      const replacement = makeDebuggee();
      host.attach(key, replacement.tab, "runtime-local");
      expect(painting).toEqual([true, false, true, false, true, false]);
      yield* command(host, 4, "Page.captureScreenshot");
      yield* settle;
      host.detach(key);
      yield* settle;
      expect(painting).toEqual([true, false, true, false, true, false, true, false]);
    }),
  );

  it.effect("paints a streamed guest until its last screencast ends", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost.pipe(Effect.provide(DesktopClientSettings.layerTest()));
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab, "runtime-local");
      const replies = yield* watchReplies(host);
      const painting = yield* watchPainting(host);
      const raw = (message: Record<string, unknown>) =>
        host.handleCommandLine(encodeJson({ type: "cdp", ...key, message: encodeJson(message) }));

      yield* raw({ id: 1, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      yield* raw({ id: 2, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      expect([yield* Queue.take(replies), yield* Queue.take(replies)]).toEqual([1, 2]);
      yield* raw({ id: 3, method: "Page.startScreencast", sessionId: "t3-preview-page-1" });
      yield* raw({ id: 4, method: "Page.startScreencast", sessionId: "t3-preview-page-2" });
      yield* raw({ id: 5, method: "Page.stopScreencast", sessionId: "t3-preview-page-1" });
      yield* settle;
      debuggee.release();
      yield* settle;
      expect(painting).toEqual([true]);

      yield* raw({
        id: 6,
        method: "Target.detachFromTarget",
        params: { sessionId: "t3-preview-page-2" },
      });
      yield* settle;
      expect(painting).toEqual([true, false]);
    }),
  );

  it.effect("keeps a guest's one screencast running until its last streaming session stops", () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make.pipe(
        Effect.provide(DesktopClientSettings.layerTest()),
      );
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab, "runtime-local");
      const frames: Array<string | undefined> = [];
      const replies = yield* watchReplies(host, frames);
      const raw = (message: Record<string, unknown>) =>
        host.handleCommandLine(encodeJson({ type: "cdp", ...key, message: encodeJson(message) }));
      const nativeStops = () =>
        debuggee.methods.filter((method) => method === "Page.stopScreencast").length;

      // A viewer and a recording share Chromium's single screencast for the guest.
      yield* raw({ id: 0, method: "Target.setAutoAttach", params: { autoAttach: true } });
      expect(yield* Queue.take(replies)).toBe(0);
      yield* raw({ id: 1, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      yield* raw({ id: 2, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      expect([yield* Queue.take(replies), yield* Queue.take(replies)]).toEqual([1, 2]);
      yield* raw({ id: 3, method: "Page.startScreencast", sessionId: "t3-preview-page-1" });
      yield* raw({ id: 4, method: "Page.startScreencast", sessionId: "t3-preview-page-2" });
      yield* settle;
      debuggee.release();
      yield* raw({ id: 5, method: "Page.stopScreencast", sessionId: "t3-preview-page-1" });
      yield* settle;
      expect(nativeStops(), "stopped the screencast another session still streams").toBe(0);
      debuggee.emit("Page.screencastFrame", { data: "frame", sessionId: 1 });
      yield* settle;
      expect(frames, "sent a stopped or idle session the screencast's frames").toEqual([
        "t3-preview-page-2",
      ]);

      yield* raw({ id: 6, method: "Page.stopScreencast", sessionId: "t3-preview-page-2" });
      yield* settle;
      expect(nativeStops()).toBe(1);
    }),
  );

  it.effect("keeps a session's screencast when another of its starts is refused", () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make.pipe(
        Effect.provide(DesktopClientSettings.layerTest()),
      );
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab, "runtime-local");
      const frames: Array<string | undefined> = [];
      const replies = yield* watchReplies(host, frames);
      const raw = (message: Record<string, unknown>) =>
        host.handleCommandLine(encodeJson({ type: "cdp", ...key, message: encodeJson(message) }));

      yield* raw({ id: 0, method: "Target.setAutoAttach", params: { autoAttach: true } });
      expect(yield* Queue.take(replies)).toBe(0);
      yield* raw({ id: 1, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      expect(yield* Queue.take(replies)).toBe(1);
      yield* raw({
        id: 2,
        method: "Page.startScreencast",
        params: { id: 2 },
        sessionId: "t3-preview-page-1",
      });
      yield* raw({
        id: 3,
        method: "Page.startScreencast",
        params: { id: 3 },
        sessionId: "t3-preview-page-1",
      });
      yield* settle;
      debuggee.refuse(2);
      debuggee.release();
      expect([yield* Queue.take(replies), yield* Queue.take(replies)].toSorted()).toEqual([2, 3]);
      yield* settle;
      expect(debuggee.methods).not.toContain("Page.stopScreencast");
      debuggee.emit("Page.screencastFrame", { data: "frame", sessionId: 1 });
      yield* settle;
      expect(frames).toContain("t3-preview-page-1");

      // A refused replacement leaves the session's running stream, shared with another session.
      yield* raw({ id: 4, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      expect(yield* Queue.take(replies)).toBe(4);
      yield* raw({
        id: 5,
        method: "Page.startScreencast",
        params: { id: 5 },
        sessionId: "t3-preview-page-2",
      });
      yield* raw({
        id: 6,
        method: "Page.startScreencast",
        params: { id: 6 },
        sessionId: "t3-preview-page-1",
      });
      yield* settle;
      debuggee.refuse(6);
      debuggee.release();
      expect([yield* Queue.take(replies), yield* Queue.take(replies)].toSorted()).toEqual([5, 6]);
      yield* raw({
        id: 7,
        method: "Page.screencastFrameAck",
        params: { sessionId: 1 },
        sessionId: "t3-preview-page-1",
      });
      expect(yield* Queue.take(replies)).toBe(7);
      yield* settle;
      frames.length = 0;
      debuggee.emit("Page.screencastFrame", { data: "frame", sessionId: 2 });
      yield* settle;
      expect(frames).toEqual(["t3-preview-page-1", "t3-preview-page-2"]);
    }),
  );

  it.effect("stops a guest's screencast once its last streaming session detaches", () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make.pipe(
        Effect.provide(DesktopClientSettings.layerTest()),
      );
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab, "runtime-local");
      const replies = yield* watchReplies(host);
      const raw = (message: Record<string, unknown>) =>
        host.handleCommandLine(encodeJson({ type: "cdp", ...key, message: encodeJson(message) }));
      const nativeStops = () =>
        debuggee.methods.filter((method) => method === "Page.stopScreencast").length;

      yield* raw({ id: 1, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      yield* raw({ id: 2, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      expect([yield* Queue.take(replies), yield* Queue.take(replies)]).toEqual([1, 2]);
      yield* raw({ id: 3, method: "Page.startScreencast", sessionId: "t3-preview-page-1" });
      yield* raw({ id: 4, method: "Page.startScreencast", sessionId: "t3-preview-page-2" });
      yield* settle;
      debuggee.release();
      // Streamers go without stopping, such as viewers that closed.
      yield* raw({
        id: 5,
        method: "Target.detachFromTarget",
        params: { sessionId: "t3-preview-page-1" },
      });
      yield* settle;
      expect(nativeStops(), "stopped the screencast another session still streams").toBe(0);
      yield* raw({
        id: 6,
        method: "Target.detachFromTarget",
        params: { sessionId: "t3-preview-page-2" },
      });
      const answered = [];
      for (let reply = 0; reply < 4; reply++) answered.push(yield* Queue.take(replies));
      expect(answered.toSorted()).toEqual([3, 4, 5, 6]);
      yield* settle;
      expect(nativeStops()).toBe(1);
    }),
  );

  it.effect("stops a screencast whose start lands after its session detached", () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make.pipe(
        Effect.provide(DesktopClientSettings.layerTest()),
      );
      const debuggee = makeDebuggee({ deferFocus: true });
      host.attach(key, debuggee.tab, "runtime-local");
      const replies = yield* watchReplies(host);
      const raw = (message: Record<string, unknown>) =>
        host.handleCommandLine(encodeJson({ type: "cdp", ...key, message: encodeJson(message) }));

      yield* raw({ id: 1, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      expect(yield* Queue.take(replies)).toBe(1);
      // The start waits on focus emulation while the viewer closes.
      yield* raw({ id: 2, method: "Page.startScreencast", sessionId: "t3-preview-page-1" });
      yield* raw({
        id: 3,
        method: "Target.detachFromTarget",
        params: { sessionId: "t3-preview-page-1" },
      });
      expect(yield* Queue.take(replies)).toBe(3);
      debuggee.settleFocus();
      yield* settle;
      debuggee.release();
      expect(yield* Queue.take(replies)).toBe(2);
      yield* settle;
      expect(debuggee.methods.at(-1), "left the late screencast running").toBe(
        "Page.stopScreencast",
      );
    }),
  );

  it.effect("saves a server tab's download under its CDP guid where the server asked", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost.pipe(Effect.provide(DesktopClientSettings.layerTest()));
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab, "runtime-local");
      const replies = yield* watchReplies(host);
      const paths: Array<string> = [];
      const item = {
        setSavePath: (path: string) => void paths.push(path),
      } as unknown as Electron.DownloadItem;

      expect(host.placeDownload(debuggee.tab.webContents, item)).toBe(false);
      const sent = debuggee.nextSend();
      yield* host.handleCommandLine(
        encodeJson({
          type: "cdp",
          ...key,
          message: encodeJson({
            id: 1,
            method: "Browser.setDownloadBehavior",
            params: { behavior: "allowAndName", downloadPath: "/srv/downloads" },
          }),
        }),
      );
      yield* Effect.promise(() => sent);
      debuggee.release();
      expect(yield* Queue.take(replies)).toBe(1);
      debuggee.emit("Page.downloadWillBegin", { guid: "guid-1", suggestedFilename: "r.csv" });
      expect(host.placeDownload(makeDebuggee().tab.webContents, item)).toBe(false);
      expect(host.placeDownload(debuggee.tab.webContents, item)).toBe(true);
      expect(paths).toEqual(["/srv/downloads/guid-1"]);
      expect(host.placeDownload(debuggee.tab.webContents, item)).toBe(false);
    }),
  );

  it.effect.each(["CDP", "Electron"])(
    "forwards a human download only after its copy finishes when %s completes first",
    (first) =>
      Effect.gen(function* () {
        const host = yield* makeDrawnHost.pipe(Effect.provide(DesktopClientSettings.layerTest()));
        const debuggee = makeDebuggee({ answer: () => ({}) });
        host.attach(key, debuggee.tab, "runtime-local");
        const downloads: string[] = [];
        const replies = yield* watchReplies(host, [], downloads);
        yield* enableDownloadEvents(host, replies);

        const copied = yield* Deferred.make<void>();
        let savePath = "";
        const item = Object.assign(new NodeEvents.EventEmitter(), {
          setSavePath: (path: string) => {
            savePath = path;
          },
          getSavePath: () => savePath,
          getFilename: () => "r.csv",
        });
        debuggee.emit("Page.downloadWillBegin", { guid: "human" });
        expect(
          host.placeDownload(
            debuggee.tab.webContents,
            item as unknown as Electron.DownloadItem,
            (source, name) => {
              expect([source, name]).toEqual(["/srv/downloads/human", "r.csv"]);
              return Deferred.await(copied);
            },
          ),
        ).toBe(true);

        const completed = { guid: "human", state: "completed" };
        if (first === "Electron") item.emit("done", {}, "completed");
        debuggee.emit("Page.downloadProgress", completed);
        yield* settle;
        expect(downloads, "Playwright can delete the staged download before the copy").toEqual([]);
        if (first === "CDP") item.emit("done", {}, "completed");

        // Other downloads can complete even while this copy is waiting.
        const agent = { guid: "agent", state: "completed" };
        debuggee.emit("Page.downloadWillBegin", { guid: "agent" });
        expect(
          host.placeDownload(debuggee.tab.webContents, item as unknown as Electron.DownloadItem),
        ).toBe(true);
        debuggee.emit("Page.downloadProgress", agent);
        const progress = (params: typeof completed) =>
          encodeJson({ method: "Browser.downloadProgress", params });
        yield* settle;
        expect(downloads).toEqual([progress(agent)]);
        yield* Deferred.succeed(copied, undefined);
        yield* settle;
        expect(downloads).toEqual([progress(agent), progress(completed)]);
        yield* TestClock.adjust("30 seconds");
        expect(downloads).toEqual([progress(agent), progress(completed)]);
      }),
  );

  it.effect("forwards a held completion once when the copy outlasts 30 seconds", () => {
    const warnings: unknown[] = [];
    return Effect.gen(function* () {
      const host = yield* makeDrawnHost.pipe(Effect.provide(DesktopClientSettings.layerTest()));
      const debuggee = makeDebuggee({ answer: () => ({}) });
      host.attach(key, debuggee.tab, "runtime-local");
      const downloads: string[] = [];
      const replies = yield* watchReplies(host, [], downloads);
      yield* enableDownloadEvents(host, replies);

      const copied = yield* Deferred.make<void>();
      let copyFinished = false;
      const item = Object.assign(new NodeEvents.EventEmitter(), {
        setSavePath: () => {},
        getSavePath: () => "/srv/downloads/human",
        getFilename: () => "r.csv",
      });
      debuggee.emit("Page.downloadWillBegin", { guid: "human" });
      expect(
        host.placeDownload(debuggee.tab.webContents, item as unknown as Electron.DownloadItem, () =>
          Deferred.await(copied).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                copyFinished = true;
              }),
            ),
          ),
        ),
      ).toBe(true);
      const params = { guid: "human", state: "completed" };
      debuggee.emit("Page.downloadProgress", params);
      item.emit("done", {}, "completed");
      yield* TestClock.adjust("29999 millis");
      expect(downloads).toEqual([]);
      expect(warnings).toEqual([]);

      yield* TestClock.adjust("1 millis");
      const completion = encodeJson({ method: "Browser.downloadProgress", params });
      expect(downloads).toEqual([completion]);
      expect(warnings).toHaveLength(1);
      expect(copyFinished).toBe(false);

      yield* Deferred.succeed(copied, undefined);
      yield* settle;
      expect(copyFinished).toBe(true);
      expect(downloads).toEqual([completion]);
      expect(warnings).toHaveLength(1);
    }).pipe(
      Effect.provide(
        Logger.layer(
          [
            Logger.make(({ logLevel, message }) => {
              if (logLevel === "Warn") warnings.push(message);
            }),
          ],
          { mergeWithExisting: false },
        ),
      ),
    );
  });

  it.effect("tells a download the person clicked from one the agent's input started", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost.pipe(Effect.provide(DesktopClientSettings.layerTest()));
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab, "runtime-download");
      yield* host.handleCommandLine(
        encodeJson({
          type: "cdp",
          ...key,
          message: encodeJson({ id: 1, method: "DOM.getDocument", params: {} }),
        }),
      );
      expect(host.humanStartedDownload(debuggee.tab.webContents)).toBe(true);
      yield* host.handleCommandLine(
        encodeJson({
          type: "cdp",
          ...key,
          message: encodeJson({
            id: 2,
            method: "Input.dispatchMouseEvent",
            params: { type: "mousePressed", x: 1, y: 1 },
          }),
        }),
      );
      expect(host.humanStartedDownload(debuggee.tab.webContents)).toBe(false);
      // A viewer action takes attribution back immediately, even after agent input.
      yield* host.handleCommandLine(
        encodeJson({
          type: "cdp",
          ...key,
          inputSource: "viewer",
          message: encodeJson({ id: 3, method: "Input.insertText", params: { text: "viewer" } }),
        }),
      );
      expect(host.humanStartedDownload(debuggee.tab.webContents)).toBe(true);
      yield* host.handleCommandLine(
        encodeJson({
          type: "cdp",
          ...key,
          message: encodeJson({ id: 4, method: "Input.insertText", params: { text: "agent" } }),
        }),
      );
      expect(host.humanStartedDownload(debuggee.tab.webContents)).toBe(false);
    }),
  );

  it.effect("stops crediting the agent once a person acts through a viewer", () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make.pipe(
        Effect.provide(DesktopClientSettings.layerTest()),
      );
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab, "runtime-viewer");
      const replies = yield* watchReplies(host);
      const raw = (message: Record<string, unknown>) =>
        host.handleCommandLine(encodeJson({ type: "cdp", ...key, message: encodeJson(message) }));
      const viewer = (id: number, method: string, type: string) =>
        raw({ id, method, params: { type }, sessionId: "t3-preview-page-1" });
      const led = () => host.agentLedPage(debuggee.tab.webContents);

      yield* command(host, 1, "DOM.getDocument");
      expect(led()).toBe(false);
      yield* raw({ id: 2, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      expect(yield* Queue.take(replies)).toBe(2);
      yield* raw({ id: 3, method: "Page.startScreencast", sessionId: "t3-preview-page-1" });

      for (const [method, type] of [
        ["Input.dispatchKeyEvent", "rawKeyDown"],
        ["Input.dispatchMouseEvent", "mousePressed"],
        ["Input.dispatchTouchEvent", "touchStart"],
      ] as const) {
        yield* command(host, 4, "Runtime.evaluate");
        expect(led()).toBe(true);
        // The viewer's pointer only passes over the page the agent drives.
        yield* viewer(5, "Input.dispatchMouseEvent", "mouseMoved");
        yield* viewer(6, "Input.dispatchMouseEvent", "mouseWheel");
        expect(led()).toBe(true);
        yield* viewer(7, method, type);
        expect(led()).toBe(false);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("relays no input to a guest while the person at its window annotates it", () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make.pipe(
        Effect.provide(DesktopClientSettings.layerTest()),
      );
      const debuggee = makeDebuggee();
      let annotating = true;
      host.attach(key, { ...debuggee.tab, annotating: () => annotating }, "runtime-annotation");
      const refusals: Array<number> = [];
      yield* host.events.pipe(
        Stream.map((line) => decodeEvent(new TextDecoder().decode(line))),
        Stream.runForEach((event) =>
          Effect.sync(() => {
            if (event.type !== "cdp") return;
            const { id } = decodeCdpMessage(event.message);
            const { error } = decodeCdpError(event.message);
            if (id !== undefined && error?.message.includes("annotat")) refusals.push(id);
          }),
        ),
        Effect.forkScoped,
      );
      yield* Effect.yieldNow;
      const raw = (message: Record<string, unknown>) =>
        host.handleCommandLine(encodeJson({ type: "cdp", ...key, message: encodeJson(message) }));
      yield* raw({ id: 1, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      yield* settle;

      // A viewer's own session and the page's, as a person and an agent send them.
      yield* raw({
        id: 10,
        method: "Input.dispatchKeyEvent",
        params: { id: 10, type: "rawKeyDown" },
        sessionId: "t3-preview-page-1",
      });
      yield* command(host, 11, "Input.insertText");
      yield* command(host, 12, "Input.dispatchKeyEvent");
      yield* settle;
      expect(debuggee.methods).toEqual([]);
      expect(refusals).toEqual([10, 11, 12]);

      // The page stays readable meanwhile, and input resumes once the annotation ends.
      yield* command(host, 20, "DOM.getDocument");
      yield* settle;
      expect(debuggee.methods).toEqual(["DOM.getDocument"]);
      annotating = false;
      yield* command(host, 21, "Input.insertText");
      yield* settle;
      expect(debuggee.methods).toHaveLength(2);
      expect(refusals).toEqual([10, 11, 12]);
    }).pipe(Effect.scoped),
  );

  it.effect("relays no input that was still waiting when the annotation started", () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make.pipe(
        Effect.provide(DesktopClientSettings.layerTest()),
      );
      const debuggee = makeDebuggee({ deferFocus: true });
      let annotating = false;
      host.attach(key, { ...debuggee.tab, annotating: () => annotating }, "runtime-annotation");
      const refusals: Array<number> = [];
      yield* host.events.pipe(
        Stream.map((line) => decodeEvent(new TextDecoder().decode(line))),
        Stream.runForEach((event) =>
          Effect.sync(() => {
            if (event.type !== "cdp") return;
            const { id } = decodeCdpMessage(event.message);
            const { error } = decodeCdpError(event.message);
            if (id !== undefined && error?.message.includes("annotat")) refusals.push(id);
          }),
        ),
        Effect.forkScoped,
      );
      yield* Effect.yieldNow;

      // Waiting for the guest to take focus.
      yield* command(host, 1, "Input.dispatchMouseEvent");
      yield* settle;
      expect(debuggee.methods).toEqual([]);
      annotating = true;
      debuggee.settleFocus();
      yield* settle;
      expect(debuggee.methods).toEqual([]);
      expect(refusals).toEqual([1]);

      // Waiting behind an earlier pointer event the guest has not answered.
      annotating = false;
      yield* command(host, 2, "Input.dispatchMouseEvent");
      yield* command(host, 3, "Input.dispatchMouseEvent");
      yield* settle;
      expect(debuggee.sent).toEqual([2]);
      annotating = true;
      debuggee.release();
      yield* settle;
      expect(debuggee.sent).toEqual([2]);
      expect(refusals).toEqual([1, 3]);
    }).pipe(Effect.scoped),
  );

  it.effect("detaches only the tab whose CDP event is too large to relay", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost.pipe(Effect.provide(DesktopClientSettings.layerTest()));
      const firstOptions = { deferFocus: false };
      const tabs = [makeDebuggee(firstOptions), makeDebuggee()];
      const send = vi.spyOn(tabs[0]!.tab.debugger, "sendCommand");
      const keys = [key, { threadId: "thread-2", tabId: "tab-2" }];
      const events = yield* Queue.unbounded<DesktopBrowserEvent>();
      yield* host.events.pipe(
        Stream.runForEach((line) =>
          Queue.offer(events, decodeEvent(new TextDecoder().decode(line))),
        ),
        Effect.forkScoped({ startImmediately: true }),
      );
      for (const [index, tabKey] of keys.entries()) {
        host.attach(tabKey, tabs[index]!.tab, `runtime-${index}`);
        expect(yield* Queue.take(events)).toEqual({
          type: "attached",
          ...tabKey,
          supportsNativeSurface: true,
        });
        yield* host.handleCommandLine(
          encodeJson({
            type: "cdp",
            ...tabKey,
            message: encodeJson({ id: 1, method: "Target.setAutoAttach" }),
          }),
        );
        // The command's reply and the page announcement.
        yield* Queue.takeN(events, 2);
      }

      yield* TestClock.adjust("10 seconds");
      tabs[0]!.focusEmulation.length = 0;
      firstOptions.deferFocus = true;

      yield* host.handleCommandLine(
        encodeJson({
          type: "cdp",
          ...key,
          message: encodeJson({
            id: 2,
            method: "Target.setAutoAttach",
            params: { autoAttach: true, waitForDebuggerOnStart: true, flatten: true },
            sessionId: "t3-preview-page",
          }),
        }),
      );
      yield* command(host, 3, "Page.startScreencast");
      tabs[0]!.emit("Runtime.consoleAPICalled", {
        args: Array(2048).fill("x".repeat(40 * 1024)),
      });
      tabs[1]!.emit("Page.loadEventFired", { timestamp: 1 });
      const [detached, next] = yield* Queue.takeN(events, 2);

      if (detached?.type !== "detached") throw new Error("Expected detached tab event");
      const { type, threadId, tabId } = detached;
      expect({ type, threadId, tabId }).toEqual({ type: "detached", ...key });
      expect(send).toHaveBeenCalledWith("Target.setAutoAttach", {
        autoAttach: false,
        waitForDebuggerOnStart: false,
        flatten: true,
      });
      tabs[0]!.settleFocus();
      yield* settle;
      expect(send).not.toHaveBeenCalledWith("Target.setAutoAttach", {
        autoAttach: true,
        waitForDebuggerOnStart: true,
        flatten: true,
      });
      expect(send).toHaveBeenCalledWith("Page.stopScreencast");
      expect(tabs[0]!.focusEmulation).toEqual([true, false]);
      expect(next).toMatchObject({ type: "cdp", ...keys[1] });
      expect(JSON.parse((next as { message: string }).message)).toMatchObject({
        method: "Page.loadEventFired",
      });
    }),
  );
});

describe("remote desktop browser host", () => {
  it.effect("viewer input changes download attribution only for its exact desktop owner", () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make.pipe(
        Effect.provide(DesktopClientSettings.layerTest()),
      );
      const local = makeDebuggee();
      const remote = makeDebuggee();
      host.attach(key, local.tab, "runtime-local");
      host.attach({ ...key, desktopHostId: "host-a" }, remote.tab, "runtime-remote");
      const message = encodeJson({ id: 1, method: "Input.insertText", params: { text: "input" } });
      yield* host.handleCommandLine(encodeJson({ type: "cdp", ...key, message }));
      yield* host.handleRemoteCommand({
        desktopHostId: "host-a",
        command: { type: "cdp", ...key, message },
      });
      expect(host.humanStartedDownload(local.tab.webContents)).toBe(false);
      expect(host.humanStartedDownload(remote.tab.webContents)).toBe(false);
      yield* host.handleRemoteCommand({
        desktopHostId: "host-b",
        command: { type: "cdp", ...key, message, inputSource: "viewer" },
      });
      expect(host.humanStartedDownload(remote.tab.webContents)).toBe(false);
      yield* host.handleRemoteCommand({
        desktopHostId: "host-a",
        command: { type: "cdp", ...key, message, inputSource: "viewer" },
      });
      expect(host.humanStartedDownload(remote.tab.webContents)).toBe(true);
      expect(host.humanStartedDownload(local.tab.webContents)).toBe(false);
    }),
  );

  it.effect("isolates native tab commands and announcements by desktop host", () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make.pipe(
        Effect.provide(DesktopClientSettings.layerTest()),
      );
      const events = yield* Queue.unbounded<{
        desktopHostId: string;
        event: DesktopBrowserEvent;
      }>();
      yield* host.remoteEvents.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped({ startImmediately: true }),
      );
      const pull = yield* Stream.toPull(Stream.fromQueue(events));
      // Start the subscriber immediately, before publishing any native event.
      const remoteKey = { ...key, desktopHostId: "remote-a" };
      host.attach(remoteKey, makeDebuggee().tab, "runtime-remote");
      yield* host.handleRemoteCommand({ desktopHostId: "remote-a", command: { type: "announce" } });
      expect(
        (yield* pull).every(
          (event) =>
            event.desktopHostId === "remote-a" &&
            event.event.type === "attached" &&
            event.event.supportsNativeSurface === true,
        ),
      ).toBe(true);
      // Local FD announcements must never expose a remote environment's tabs.
      host.attach(key, makeDebuggee().tab, "runtime-local");
      expect(yield* takeEvents(host, 1)).toEqual([
        { type: "attached", ...key, supportsNativeSurface: true },
      ]);
      yield* host.handleRemoteCommand({
        desktopHostId: "remote-a",
        command: { type: "profiles", requestId: "profiles-a" },
      });
      const profileEvent = (yield* pull).find((entry) => entry.event.type === "profiles");
      expect(profileEvent).toMatchObject({
        desktopHostId: "remote-a",
        event: {
          type: "profiles",
          requestId: "profiles-a",
          profiles: { defaultProfileId: "default" },
          supportsNativeRoots: true,
        },
      });
    }).pipe(Effect.scoped),
  );
});

it.effect.each(["agent", "human"] as const)(
  "transfers native remote downloads as bytes before reporting CDP completion (%s)",
  (initiator) =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make.pipe(
        Effect.provide(DesktopClientSettings.layerTest()),
      );
      const emitter = new NodeEvents.EventEmitter();
      const debuggee = Object.assign(emitter, {
        sendCommand: async (method: string) =>
          method === "Target.getTargetInfo" ? { targetInfo: { targetId: "GUEST" } } : {},
      });
      const webContents = Object.assign(new NodeEvents.EventEmitter(), {
        ...makeRenderingContents(),
        getURL: () => "https://example.com/",
        getTitle: () => "Download",
        getUserAgent: () => "Electron",
        isLoadingMainFrame: () => false,
      }) as unknown as Electron.WebContents;
      const desktopHostId = "remote-download-host";
      const remoteKey = { ...key, desktopHostId };
      const events = yield* Queue.unbounded<{
        desktopHostId: string;
        event: DesktopBrowserEvent;
      }>();
      yield* host.remoteEvents.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped({ startImmediately: true }),
      );
      const pull = yield* Stream.toPull(Stream.fromQueue(events));
      host.attach(
        remoteKey,
        { webContents, debugger: debuggee as unknown as Electron.Debugger },
        "runtime-remote",
      );
      yield* pull;
      const send = (id: number, method: string, params: Record<string, unknown>) =>
        host.handleRemoteCommand({
          desktopHostId,
          command: { type: "cdp", ...key, message: encodeJson({ id, method, params }) },
        });
      yield* send(1, "Target.setAutoAttach", {});
      const untilReply = (id: number) =>
        Effect.gen(function* () {
          let replied = false;
          while (!replied) {
            for (const { event } of yield* pull) {
              if (event.type === "cdp" && event.message.includes(`"id":${id}`)) replied = true;
            }
          }
        });
      yield* untilReply(1);
      yield* send(2, "Browser.setDownloadBehavior", {
        behavior: "allowAndName",
        downloadPath: "/remote-environment/downloads",
        eventsEnabled: true,
      });
      yield* untilReply(2);
      emitter.emit("message", {}, "Page.downloadWillBegin", { guid: "download-1" }, "");
      let savePath = "";
      let copiedBytes: Buffer | undefined;
      const item = Object.assign(new NodeEvents.EventEmitter(), {
        setSavePath: (path: string) => {
          savePath = path;
        },
        getSavePath: () => savePath,
        getFilename: () => "report.bin",
      });
      expect(
        host.placeDownload(
          webContents,
          item as unknown as Electron.DownloadItem,
          initiator === "human"
            ? (path) =>
                Effect.promise(() => NodeFSP.readFile(path)).pipe(
                  Effect.map((bytes) => {
                    copiedBytes = bytes;
                  }),
                )
            : undefined,
        ),
      ).toBe(true);
      expect(savePath.startsWith("/remote-environment/")).toBe(false);
      yield* Effect.promise(() => NodeFSP.writeFile(savePath, Buffer.from([0, 255, 128, 42])));
      emitter.emit(
        "message",
        {},
        "Page.downloadProgress",
        { guid: "download-1", state: "completed" },
        "",
      );
      if (initiator === "human") item.emit("done", {}, "completed");
      const transferred: number[] = [];
      let completed = false;
      while (!completed) {
        for (const { event } of yield* pull) {
          if (event.type === "download") {
            expect(event.offset).toBe(transferred.length);
            transferred.push(...Buffer.from(event.data, "base64"));
          }
          if (event.type === "cdp" && event.message.includes('"state":"completed"')) {
            expect(transferred).toEqual([0, 255, 128, 42]);
            if (initiator === "human") expect(copiedBytes).toEqual(Buffer.from(transferred));
            completed = true;
          }
        }
      }
      host.detach(remoteKey);
    }).pipe(Effect.scoped),
);

it.effect("acknowledges the owning renderer's local layout without blocking native commands", () =>
  Effect.gen(function* () {
    const host = yield* DesktopBrowserHost.make.pipe(
      Effect.provide(DesktopClientSettings.layerTest()),
    );
    const debuggee = makeDebuggee();
    host.attach(key, debuggee.tab, "local-runtime-tab");
    const reader = yield* takeEvents(host, 2).pipe(Effect.forkScoped);
    yield* Effect.yieldNow;
    yield* host.handleCommandLine(
      encodeJson({
        type: "surface",
        ...key,
        requestId: "server-acquire",
        leaseId: "lease-1",
        action: "acquire",
      }),
    );
    const request = debuggee.surfaceRequests[0]!;
    expect(request.runtimeTabId).toBe("local-runtime-tab");
    host.surfaceResponse(
      { requestId: request.requestId, viewport: { width: 800, height: 600 } },
      12,
    );
    host.surfaceResponse(
      { requestId: request.requestId, viewport: { width: 800, height: 600 } },
      77,
    );
    expect((yield* Fiber.join(reader))[1]).toEqual({
      type: "surfaceReady",
      ...key,
      requestId: "server-acquire",
      viewport: { width: 800, height: 600 },
    });
    yield* host.handleCommandLine(encodeJson({ type: "release", ...key }));
    expect(debuggee.surfaceRequests.at(-1)).toMatchObject({
      action: "release",
      leaseId: "lease-1",
    });
  }).pipe(Effect.scoped),
);

it.effect(
  "isolates colliding remote request IDs and fences released or replaced surface leases",
  () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make.pipe(
        Effect.provide(DesktopClientSettings.layerTest()),
      );
      const events = yield* Queue.unbounded<{
        desktopHostId: string;
        event: DesktopBrowserEvent;
      }>();
      yield* host.remoteEvents.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped({ startImmediately: true }),
      );
      const first = makeDebuggee();
      const second = makeDebuggee();
      const send = (desktopHostId: string, action: "acquire" | "release", leaseId = "lease-1") =>
        host.handleRemoteCommand({
          desktopHostId,
          command: { type: "surface", ...key, requestId: "same-server-request", leaseId, action },
        });
      host.attach({ ...key, desktopHostId: "remote-a" }, first.tab, "runtime-a");
      host.attach({ ...key, desktopHostId: "remote-b" }, second.tab, "runtime-b");
      yield* Queue.take(events);
      yield* Queue.take(events);
      yield* send("remote-a", "acquire");
      yield* send("remote-b", "acquire");
      expect(first.surfaceRequests[0]!.requestId).not.toBe(second.surfaceRequests[0]!.requestId);
      yield* send("remote-a", "release");
      host.surfaceResponse(
        { requestId: first.surfaceRequests[0]!.requestId, viewport: { width: 800, height: 600 } },
        77,
      );
      host.detach({ ...key, desktopHostId: "remote-b" });
      yield* Queue.take(events);
      host.attach({ ...key, desktopHostId: "remote-b" }, second.tab, "runtime-b-next");
      yield* Queue.take(events);
      host.surfaceResponse(
        { requestId: second.surfaceRequests[0]!.requestId, viewport: { width: 800, height: 600 } },
        77,
      );
      yield* send("remote-b", "acquire", "lease-2");
      const newest = second.surfaceRequests.at(-1)!;
      host.surfaceResponse(
        { requestId: newest.requestId, viewport: { width: 1280, height: 800 } },
        77,
      );
      expect(yield* Queue.take(events)).toEqual({
        desktopHostId: "remote-b",
        event: {
          type: "surfaceReady",
          ...key,
          requestId: "same-server-request",
          viewport: { width: 1280, height: 800 },
        },
      });
      yield* host.handleRemoteCommand({
        desktopHostId: "remote-b",
        command: { type: "disconnect" },
      });
      expect(second.surfaceRequests.at(-1)).toMatchObject({
        action: "release",
        leaseId: "lease-2",
      });
      host.surfaceResponse(
        { requestId: first.surfaceRequests.at(-1)!.requestId, viewport: null },
        77,
      );
    }).pipe(Effect.scoped),
);

it.effect("times out renderer readiness and relinquishes the exact activity lease", () =>
  Effect.gen(function* () {
    const host = yield* DesktopBrowserHost.make.pipe(
      Effect.provide(DesktopClientSettings.layerTest()),
    );
    const debuggee = makeDebuggee();
    host.attach(key, debuggee.tab, "runtime-tab");
    const reader = yield* takeEvents(host, 2).pipe(Effect.forkScoped);
    yield* Effect.yieldNow;
    yield* host.handleCommandLine(
      encodeJson({
        type: "surface",
        ...key,
        requestId: "readiness-timeout",
        leaseId: "timeout-lease",
        action: "acquire",
      }),
    );
    yield* TestClock.adjust(2500);
    expect((yield* Fiber.join(reader))[1]).toEqual({
      type: "surfaceReady",
      ...key,
      requestId: "readiness-timeout",
      viewport: null,
      reason: "layout-timeout",
    });
    expect(debuggee.surfaceRequests.at(-1)).toMatchObject({
      action: "release",
      leaseId: "timeout-lease",
    });
  }).pipe(Effect.scoped),
);

it.effect.each(["Page.captureScreenshot", "Page.startScreencast", "Page.stopScreencast"])(
  "bounds stalled %s, preserves long evaluation, and drops the late reply",
  (method) =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost.pipe(Effect.provide(DesktopClientSettings.layerTest()));
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab, "runtime-tab");
      const events = yield* Queue.unbounded<DesktopBrowserEvent>();
      yield* host.events.pipe(
        Stream.runForEach((line) =>
          Queue.offer(events, decodeEvent(new TextDecoder().decode(line))),
        ),
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* Queue.take(events);
      const send = (id: number, method: string) =>
        host.handleCommandLine(
          encodeJson({
            type: "cdp",
            ...key,
            message: encodeJson({ id, method, sessionId: "t3-preview-page" }),
          }),
        );
      yield* send(1, method);
      yield* send(2, "Runtime.evaluate");
      yield* TestClock.adjust(8000);
      const timeout = yield* Queue.take(events);
      expect(timeout).toMatchObject({ type: "cdp" });
      expect(JSON.parse((timeout as { message: string }).message)).toMatchObject({
        id: 1,
        error: { message: expect.stringContaining("8000ms deadline") },
      });
      const sent = debuggee.nextSend();
      yield* send(3, "DOM.enable");
      yield* Effect.promise(() => sent);
      debuggee.release();
      const remaining = [yield* Queue.take(events), yield* Queue.take(events)];
      expect(
        remaining.map((event) => JSON.parse((event as { message: string }).message).id),
      ).toEqual([2, 3]);
      yield* TestClock.adjust("0 millis");
      expect(yield* Queue.size(events)).toBe(0);
    }).pipe(Effect.scoped),
);

it.effect.each(["Page.captureScreenshot", "Page.startScreencast", "Page.stopScreencast"])(
  "settles %s before a short leased deadline and refreshes reused lease budgets",
  (method) =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost.pipe(Effect.provide(DesktopClientSettings.layerTest()));
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab, "runtime-tab");
      const events = yield* Queue.unbounded<DesktopBrowserEvent>();
      yield* host.events.pipe(
        Stream.runForEach((line) =>
          Queue.offer(events, decodeEvent(new TextDecoder().decode(line))),
        ),
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* Queue.take(events);
      const acquire = (timeoutMs: number) =>
        host.handleCommandLine(
          encodeJson({
            type: "surface",
            ...key,
            requestId: "short-read",
            leaseId: "short-read-lease",
            action: "acquire",
            timeoutMs,
          }),
        );
      yield* acquire(100);
      const ready = debuggee.surfaceRequests.at(-1)!;
      host.surfaceResponse(
        { requestId: ready.requestId, viewport: { width: 800, height: 600 } },
        77,
      );
      yield* Queue.take(events);
      const send = (id: number, method: string) =>
        host.handleCommandLine(
          encodeJson({
            type: "cdp",
            ...key,
            message: encodeJson({ id, method, sessionId: "t3-preview-page" }),
          }),
        );
      yield* send(1, method);
      yield* send(2, "Runtime.evaluate");
      yield* TestClock.adjust(90);
      const failed = yield* Queue.take(events);
      expect(JSON.parse((failed as { message: string }).message)).toMatchObject({
        id: 1,
        error: { message: expect.stringContaining("90ms deadline") },
      });
      // Reusing a lease replaces its old budget; the previous deadline must not poison later capture.
      yield* acquire(1000);
      const reacquired = debuggee.surfaceRequests.at(-1)!;
      host.surfaceResponse(
        { requestId: reacquired.requestId, viewport: { width: 800, height: 600 } },
        77,
      );
      yield* Queue.take(events);
      yield* send(3, method);
      yield* TestClock.adjust(20);
      const nextCapture = method === "Page.captureScreenshot" ? debuggee.nextSend() : null;
      debuggee.release();
      if (nextCapture) {
        yield* Effect.promise(() => nextCapture);
        debuggee.release();
      }
      const remaining = [yield* Queue.take(events), yield* Queue.take(events)];
      expect(
        remaining.map((event) => JSON.parse((event as { message: string }).message).id),
      ).toEqual([2, 3]);
      yield* host.handleCommandLine(encodeJson({ type: "release", ...key }));
      yield* send(4, method);
      yield* TestClock.adjust(110);
      debuggee.release();
      const unrestricted = yield* Queue.take(events);
      expect(JSON.parse((unrestricted as { message: string }).message)).toMatchObject({
        id: 4,
        result: { method },
      });
    }).pipe(Effect.scoped),
);

it.effect(
  "retains an indefinite recording surface beyond eight seconds while each capture remains bounded",
  () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost.pipe(Effect.provide(DesktopClientSettings.layerTest()));
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab, "runtime-recording");
      const events = yield* Queue.unbounded<DesktopBrowserEvent>();
      yield* host.events.pipe(
        Stream.runForEach((line) =>
          Queue.offer(events, decodeEvent(new TextDecoder().decode(line))),
        ),
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* Queue.take(events);
      yield* host.handleCommandLine(
        encodeJson({
          type: "surface",
          ...key,
          requestId: "recording-start",
          leaseId: "recording-lease",
          action: "acquire",
        }),
      );
      const ready = debuggee.surfaceRequests.at(-1)!;
      host.surfaceResponse(
        { requestId: ready.requestId, viewport: { width: 800, height: 600 } },
        77,
      );
      yield* Queue.take(events);
      yield* TestClock.adjust(9000);
      expect(debuggee.surfaceRequests.at(-1)!.action).toBe("acquire");
      yield* host.handleCommandLine(
        encodeJson({
          type: "cdp",
          ...key,
          message: encodeJson({
            id: 1,
            method: "Page.captureScreenshot",
            sessionId: "t3-preview-page",
          }),
        }),
      );
      yield* TestClock.adjust(8000);
      const failed = yield* Queue.take(events);
      expect(JSON.parse((failed as { message: string }).message)).toMatchObject({
        id: 1,
        error: { message: expect.stringContaining("8000ms deadline") },
      });
      expect(debuggee.surfaceRequests.at(-1)!.action).toBe("acquire");
      yield* host.handleCommandLine(
        encodeJson({
          type: "surface",
          ...key,
          requestId: "recording-stop",
          leaseId: "recording-lease",
          action: "release",
        }),
      );
      const stopped = debuggee.surfaceRequests.at(-1)!;
      expect(stopped).toMatchObject({ action: "release", leaseId: "recording-lease" });
      host.surfaceResponse({ requestId: stopped.requestId, viewport: null }, 77);
      expect(yield* Queue.take(events)).toMatchObject({
        type: "surfaceReady",
        requestId: "recording-stop",
      });
    }).pipe(Effect.scoped),
);

it.effect("shares host rendering between tabs and restores each exact prior throttle policy", () =>
  Effect.gen(function* () {
    const host = yield* DesktopBrowserHost.make.pipe(
      Effect.provide(DesktopClientSettings.layerTest()),
    );
    const first = makeDebuggee();
    const second = makeDebuggee();
    second.webContents.hostWebContents = first.hostContents;
    second.webContents.setBackgroundThrottling(false);
    second.webContents.throttleChanges.length = 0;
    const secondKey = { ...key, tabId: "tab-2" };
    host.attach(key, first.tab, "runtime-1");
    host.attach(secondKey, second.tab, "runtime-2");
    const surface = (tabKey: typeof key, action: "acquire" | "release", leaseId: string) =>
      host.handleCommandLine(
        encodeJson({ type: "surface", ...tabKey, requestId: leaseId + action, leaseId, action }),
      );
    yield* surface(key, "acquire", "lease-1");
    yield* surface(secondKey, "acquire", "lease-2");
    expect(first.hostContents.throttleChanges).toEqual([false]);
    expect(first.webContents.throttleChanges).toEqual([false]);
    expect(second.webContents.throttleChanges).toEqual([false]);
    yield* surface(key, "release", "lease-1");
    expect(first.hostContents.getBackgroundThrottling()).toBe(false);
    expect(first.webContents.getBackgroundThrottling()).toBe(true);
    yield* surface(secondKey, "release", "lease-2");
    expect(first.hostContents.throttleChanges).toEqual([false, true]);
    expect(second.webContents.throttleChanges).toEqual([false, false]);
    host.detach(key);
    host.detach(secondKey);
  }).pipe(Effect.scoped),
);

it.effect(
  "defers the preview manager's throttle restoration until automation releases host and guest",
  () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make.pipe(
        Effect.provide(DesktopClientSettings.layerTest()),
      );
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab, "runtime-tab");
      yield* host.handleCommandLine(
        encodeJson({
          type: "surface",
          ...key,
          requestId: "acquire",
          leaseId: "lease",
          action: "acquire",
        }),
      );
      host.setBackgroundThrottling(debuggee.hostContents as unknown as Electron.WebContents, false);
      host.setBackgroundThrottling(debuggee.tab.webContents, false);
      // Recording stops while automation still needs host requestAnimationFrame and guest compositing.
      host.setBackgroundThrottling(debuggee.hostContents as unknown as Electron.WebContents, true);
      host.setBackgroundThrottling(debuggee.tab.webContents, true);
      expect(debuggee.hostContents.getBackgroundThrottling()).toBe(false);
      expect(debuggee.webContents.getBackgroundThrottling()).toBe(false);
      yield* host.handleCommandLine(encodeJson({ type: "release", ...key }));
      expect(debuggee.hostContents.getBackgroundThrottling()).toBe(true);
      expect(debuggee.webContents.getBackgroundThrottling()).toBe(true);
      // A recording started during automation must remain unthrottled after automation finishes.
      yield* host.handleCommandLine(
        encodeJson({
          type: "surface",
          ...key,
          requestId: "acquire-2",
          leaseId: "lease-2",
          action: "acquire",
        }),
      );
      host.setBackgroundThrottling(debuggee.hostContents as unknown as Electron.WebContents, false);
      host.setBackgroundThrottling(debuggee.tab.webContents, false);
      yield* host.handleCommandLine(encodeJson({ type: "release", ...key }));
      expect(debuggee.hostContents.getBackgroundThrottling()).toBe(false);
      expect(debuggee.webContents.getBackgroundThrottling()).toBe(false);
      host.detach(key);
    }).pipe(Effect.scoped),
);

it.effect("cleans host rendering after a missing guest and refuses unavailable acquires", () =>
  Effect.gen(function* () {
    const host = yield* DesktopBrowserHost.make.pipe(
      Effect.provide(DesktopClientSettings.layerTest()),
    );
    const debuggee = makeDebuggee();
    host.attach(key, debuggee.tab, "runtime-tab");
    const events = yield* Queue.unbounded<DesktopBrowserEvent>();
    yield* host.events.pipe(
      Stream.runForEach((line) => Queue.offer(events, decodeEvent(new TextDecoder().decode(line)))),
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* Queue.take(events);
    yield* host.handleCommandLine(
      encodeJson({
        type: "surface",
        ...key,
        requestId: "acquire",
        leaseId: "lease",
        action: "acquire",
      }),
    );
    debuggee.webContents.destroy();
    host.detach(key);
    expect(debuggee.hostContents.getBackgroundThrottling()).toBe(true);
    expect(debuggee.webContents.throttleChanges).toEqual([false]);
    yield* Queue.take(events);
    host.attach(key, debuggee.tab, "runtime-tab-next");
    yield* Queue.take(events);
    yield* host.handleCommandLine(
      encodeJson({
        type: "surface",
        ...key,
        requestId: "missing-guest",
        leaseId: "lease-next",
        action: "acquire",
      }),
    );
    expect(yield* Queue.take(events)).toMatchObject({
      type: "surfaceReady",
      requestId: "missing-guest",
      reason: "guest-unavailable",
    });
    expect(debuggee.hostContents.throttleChanges).toEqual([false, true]);
  }).pipe(Effect.scoped),
);

it.effect(
  "restores native thread-link gestures after a relay resets Runtime and releases the tab",
  () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make.pipe(
        Effect.provide(DesktopClientSettings.layerTest()),
      );
      const debuggee = makeDebuggee();
      const initial = Promise.withResolvers<void>();
      const restored = Promise.withResolvers<void>();
      const runtimeReset = Promise.withResolvers<void>();
      let installs = 0;
      const original = debuggee.tab.debugger.sendCommand.bind(debuggee.tab.debugger);
      const protocol = vi
        .spyOn(debuggee.tab.debugger, "sendCommand")
        .mockImplementation(async (method, params, sessionId) => {
          const pending = original(method, params, sessionId);
          if (method === "Runtime.disable") {
            runtimeReset.resolve();
            debuggee.release();
          }
          const result = await pending;
          if (method === "Page.addScriptToEvaluateOnNewDocument") {
            installs += 1;
            (installs === 1 ? initial : restored).resolve();
          }
          return result;
        });
      const send = vi.spyOn(debuggee.hostContents, "send");
      host.attach(key, debuggee.tab, "restored-thread-link");
      yield* Effect.promise(() => initial.promise);
      yield* host.handleCommandLine(
        JSON.stringify({
          type: "cdp",
          ...key,
          message: JSON.stringify({ id: 1, method: "Target.setAutoAttach", params: {} }),
        }),
      );
      yield* Effect.promise(() => runtimeReset.promise);
      yield* host.handleCommandLine(JSON.stringify({ type: "release", ...key }));
      yield* Effect.promise(() => restored.promise);
      expect(protocol.mock.calls.some(([method]) => method === "Runtime.disable")).toBe(true);
      debuggee.emit("Runtime.executionContextCreated", {
        context: { id: 1, name: "t3-native-thread-link-activation", auxData: { frameId: "main" } },
      });
      debuggee.emit("Runtime.bindingCalled", {
        name: "t3ThreadLinkGesture",
        executionContextId: 1,
        payload: "active",
      });
      debuggee.emit("Page.windowOpen", { url: "t3-thread://v2/local/restored", userGesture: true });
      expect(send).toHaveBeenCalledWith(
        "desktop:browser:event",
        expect.objectContaining({
          event: expect.objectContaining({ href: "t3-thread://v2/local/restored" }),
        }),
      );
    }).pipe(Effect.scoped),
);
