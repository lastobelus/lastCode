import { describe, expect, it } from "@effect/vitest";
import {
  DesktopBrowserEvent,
  type DesktopBrowserSurfaceRequest,
} from "@t3tools/contracts/desktopBrowser";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as NodeEvents from "node:events";
import * as NodeFSP from "node:fs/promises";
import { vi } from "vite-plus/test";

import * as DesktopClientSettings from "../settings/DesktopClientSettings.ts";
import * as DesktopBrowserHost from "./DesktopBrowserHost.ts";

const decodeEvent = Schema.decodeUnknownSync(Schema.fromJsonString(DesktopBrowserEvent));
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeCdpReply = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ id: Schema.Number })),
);
const decodeScreenshotReply = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({ id: Schema.Number, result: Schema.Struct({ data: Schema.String }) }),
  ),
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
  const window = Object.assign(events, {
    isDestroyed: () => false,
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
  const focusEmulationCalls: Array<{
    readonly enabled: boolean;
    readonly sessionId: string | undefined;
  }> = [];
  const debuggee = Object.assign(emitter, {
    sendCommand: (
      method: string,
      params?: { id?: number; enabled?: boolean },
      sessionId?: string,
    ) =>
      new Promise((resolve, reject) => {
        if (options.refuse?.(method, sessionId)) {
          reject(new Error("Refused"));
          return;
        }
        if (method === "Runtime.disable") {
          resolve({});
          return;
        }
        if (method === "Target.getTargetInfo") {
          resolve({ targetInfo: { targetId: "GUEST" } });
          return;
        }
        if (method === "Emulation.setFocusEmulationEnabled") {
          focusEmulation.push(params?.enabled === true);
          focusEmulationCalls.push({ enabled: params?.enabled === true, sessionId });
          if (options.deferFocus) focusChanges.push(() => resolve({}));
          else resolve({});
          return;
        }
        const answer = options.answer?.(method, sessionId);
        if (answer !== undefined) {
          resolve(answer);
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
  let reloads = 0;
  const surfaceRequests: DesktopBrowserSurfaceRequest[] = [];
  const hostContents = {
    ...makeRenderingContents(),
    id: 77,
    send: (_channel: string, request: DesktopBrowserSurfaceRequest) => {
      surfaceRequests.push(request);
    },
  };
  const webContents = Object.assign(new NodeEvents.EventEmitter(), {
    reload: () => {
      reloads += 1;
    },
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
    reloads: () => reloads,
    /** The page's unsaved-changes guard blocks an unload, as Electron reports it; true if let through. */
    blockUnload: () => {
      let prevented = false;
      emitter.emit("message", {}, "Page.javascriptDialogOpening", { type: "beforeunload" }, "");
      webContents.emit("will-prevent-unload", {
        defaultPrevented: false,
        preventDefault: () => {
          prevented = true;
        },
      });
      emitter.emit("message", {}, "Page.javascriptDialogClosed", { result: prevented }, "");
      return prevented;
    },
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
    focusEmulationCalls,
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
        expect((yield* Queue.take(events)).event).toMatchObject({ type: "popupClosed" });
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
        type: "popupClosed",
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
          event: typeof DesktopBrowserEvent.Type;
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
          event: typeof DesktopBrowserEvent.Type;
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

  it.effect(
    "reports visible slots across late attachment and reconnect without treating capture as visible",
    () =>
      Effect.gen(function* () {
        const host = yield* DesktopBrowserHost.make.pipe(
          Effect.provide(DesktopClientSettings.layerTest()),
        );
        const events = yield* Queue.unbounded<{
          desktopHostId: string;
          event: typeof DesktopBrowserEvent.Type;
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
          event: typeof DesktopBrowserEvent.Type;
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
    "re-sends shown and recording to a backend that starts later and when a tab attaches again",
    () =>
      Effect.gen(function* () {
        const host = yield* makeDrawnHost.pipe(Effect.provide(DesktopClientSettings.layerTest()));
        host.attach(key, makeDebuggee().tab, key.tabId);
        host.setShown(key, false);
        host.setRecording(key, true);
        const reader = yield* takeEvents(host, 8).pipe(Effect.forkScoped);

        yield* Effect.yieldNow;
        host.detach(key);
        host.attach(key, makeDebuggee().tab, key.tabId);
        host.setRecording(key, false);

        expect(yield* Fiber.join(reader)).toEqual([
          { type: "attached", ...key, supportsNativeSurface: true },
          { type: "shown", ...key, shown: false },
          { type: "recording", ...key, recording: true },
          { type: "detached", ...key },
          { type: "attached", ...key, supportsNativeSurface: true },
          { type: "shown", ...key, shown: false },
          { type: "recording", ...key, recording: true },
          { type: "recording", ...key, recording: false },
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
        host.attach(key, makeDebuggee().tab, "runtime-local");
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

  it.effect("flattens PNG screenshots onto white and leaves JPEG ones alone", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost.pipe(Effect.provide(DesktopClientSettings.layerTest()));
      const debuggee = makeDebuggee({
        answer: (method) =>
          method === "Page.captureScreenshot" ? { data: "captured" } : undefined,
      });
      host.attach(
        key,
        { ...debuggee.tab, flattenScreenshot: (data) => `flattened ${data}` },
        "runtime-local",
      );
      const reader = yield* host.events.pipe(
        Stream.map((line) => decodeEvent(new TextDecoder().decode(line))),
        Stream.filter((event) => event.type === "cdp"),
        Stream.take(3),
        Stream.runCollect,
        Effect.forkScoped,
      );

      yield* Effect.yieldNow;
      const screenshot = (id: number, params: Record<string, unknown>) =>
        host.handleCommandLine(
          encodeJson({
            type: "cdp",
            ...key,
            message: encodeJson({
              id,
              method: "Page.captureScreenshot",
              params,
              sessionId: "t3-preview-page",
            }),
          }),
        );
      yield* screenshot(1, { format: "png" });
      yield* screenshot(2, {});
      yield* screenshot(3, { format: "jpeg", quality: 80 });
      const replies = (yield* Fiber.join(reader)).map((event) =>
        decodeScreenshotReply((event as { message: string }).message),
      );

      expect(replies).toEqual([
        { id: 1, result: { data: "flattened captured" } },
        { id: 2, result: { data: "flattened captured" } },
        { id: 3, result: { data: "captured" } },
      ]);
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

  // regression: #51945 Playwright's setup of an iframe that went away kept capturing for days
  it.effect("stops prodding for a command sent to a frame that detached unanswered", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost.pipe(Effect.provide(DesktopClientSettings.layerTest()));
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab, "runtime-local");
      yield* watchReplies(host);
      debuggee.emit("Target.attachedToTarget", {
        sessionId: "FRAME-SESSION",
        targetInfo: { targetId: "FRAME", type: "iframe" },
      });

      // No agent turn is running: Playwright sets up each new frame on its own.
      yield* host.handleCommandLine(
        encodeJson({
          type: "cdp",
          ...key,
          message: encodeJson({
            id: 1,
            method: "Runtime.runIfWaitingForDebugger",
            params: { id: 1 },
            sessionId: "FRAME-SESSION",
          }),
        }),
      );
      yield* settle;
      expect(debuggee.sessionIds).toEqual(["FRAME-SESSION"]);
      debuggee.emit("Target.detachedFromTarget", { sessionId: "FRAME-SESSION" });
      yield* TestClock.adjust("10 seconds");
      const afterDetach = debuggee.nativeCaptures();

      yield* TestClock.adjust("1 hour");
      expect(debuggee.nativeCaptures()).toBe(afterDetach);
    }).pipe(Effect.scoped),
  );

  // Each focus hold re-took Chromium's "Capturing" wake lock, so an idle page kept the display on.
  it.effect("leaves an idle guest unfocused while Playwright sets up targets the page starts", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost.pipe(Effect.provide(DesktopClientSettings.layerTest()));
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab, "runtime-local");
      yield* watchReplies(host);
      const send = (id: number, method: string, sessionId: string) =>
        host.handleCommandLine(
          encodeJson({
            type: "cdp",
            ...key,
            message: encodeJson({ id, method, params: { id }, sessionId }),
          }),
        );

      // What Playwright sends, outside any turn, for a worker the page starts...
      debuggee.emit("Target.attachedToTarget", {
        sessionId: "WORKER-SESSION",
        targetInfo: { targetId: "WORKER", type: "worker" },
      });
      yield* send(1, "Runtime.enable", "WORKER-SESSION");
      yield* send(2, "Network.enable", "WORKER-SESSION");
      yield* send(3, "Runtime.runIfWaitingForDebugger", "WORKER-SESSION");
      yield* send(4, "Target.setAutoAttach", "WORKER-SESSION");
      // ...and for a target it does not drive, such as a service worker.
      yield* send(5, "Runtime.runIfWaitingForDebugger", "SERVICE-WORKER-SESSION");
      yield* send(6, "Target.detachFromTarget", "t3-preview-page");
      yield* settle;
      expect(debuggee.sent).toEqual([1, 2, 3, 4, 5, 6]);

      yield* TestClock.adjust("1 hour");
      expect(debuggee.focusEmulation).toEqual([]);
      expect(debuggee.nativeCaptures()).toBe(0);

      yield* command(host, 7, "Runtime.evaluate");
      yield* settle;
      expect(debuggee.focusEmulation).toEqual([true]);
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

  it.effect("keeps a streamed guest focused until its screencast ends", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost.pipe(Effect.provide(DesktopClientSettings.layerTest()));
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab, "runtime-local");

      yield* command(host, 1, "Page.startScreencast");
      yield* settle;
      debuggee.release();
      yield* settle;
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

  // regression: #44003 agent typing into a cross-site iframe field was refused while the preview was unfocused
  it.effect("types into the cross-site frame holding an unfocused guest's focus", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost.pipe(Effect.provide(DesktopClientSettings.layerTest()));
      // The page's focus is an iframe whose document it cannot read; that frame focuses a field.
      const debuggee = makeDebuggee({
        answer: (method, sessionId) => {
          if (method === "Runtime.evaluate") {
            return sessionId === undefined
              ? { result: { type: "object", objectId: "FOCUSED-IFRAME" } }
              : { result: { type: "object", subtype: "null", value: null } };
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
      expect(debuggee.focusEmulationCalls).toContainEqual({
        enabled: true,
        sessionId: undefined,
      });
      expect(debuggee.focusEmulationCalls).toContainEqual({
        enabled: true,
        sessionId: "FRAME-SESSION",
      });
    }).pipe(Effect.scoped),
  );

  it.effect(
    "emulates focus in a late cross-site frame without holding the page behind its reply",
    () =>
      Effect.gen(function* () {
        const host = yield* makeDrawnHost;
        const debuggee = makeDebuggee({ deferFocus: true });
        host.attach(key, debuggee.tab);

        yield* command(host, 1, "DOM.enable");
        yield* settle;
        debuggee.settleFocus();
        yield* settle;

        debuggee.emit("Target.attachedToTarget", {
          sessionId: "LATE-FRAME-SESSION",
          targetInfo: { targetId: "LATE-FRAME", type: "iframe" },
        });
        debuggee.emit("Target.detachedFromTarget", { sessionId: "LATE-FRAME-SESSION" });
        yield* settle;
        yield* command(host, 2, "DOM.getDocument");
        yield* settle;

        expect(debuggee.focusEmulationCalls).toContainEqual({
          enabled: true,
          sessionId: "LATE-FRAME-SESSION",
        });
        expect(debuggee.sent).toContain(2);
      }).pipe(Effect.scoped),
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
    }),
  );

  // regression: #47934 a page script the agent still awaits lost its download to the user
  it.effect("keeps a download with the agent while its slow page script is still running", () =>
    Effect.gen(function* () {
      using now = vi.spyOn(performance, "now").mockReturnValue(10_000);
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const replies = yield* watchReplies(host);

      const sent = debuggee.nextSend();
      yield* command(host, 1, "Runtime.evaluate");
      yield* Effect.promise(() => sent);
      now.mockReturnValue(16_000);
      expect(host.humanStartedDownload(debuggee.tab.webContents)).toBe(false);

      debuggee.release();
      expect(yield* Queue.take(replies)).toBe(1);
      expect(host.humanStartedDownload(debuggee.tab.webContents)).toBe(false);
    }),
  );

  it.effect("keeps downloads with the agent after its script returned, until a person acts", () =>
    Effect.gen(function* () {
      let time = 10_000;
      using _now = vi.spyOn(performance, "now").mockImplementation(() => time);
      const host = yield* makeDrawnHost;
      const { webContents } = makeDebuggee().tab;
      const press = (type: string) => webContents.emit("before-mouse-event" as never, {}, { type });
      const debuggee = makeDebuggee({
        answer: (method) => (method === "Input.dispatchMouseEvent" ? undefined : {}),
      });
      const tab = { ...debuggee.tab, webContents };
      host.attach(key, tab);
      const replies = yield* watchReplies(host);
      const run = (method: string, params: Record<string, unknown>) =>
        Effect.gen(function* () {
          const sent = method === "Input.dispatchMouseEvent" ? debuggee.nextSend() : null;
          yield* host.handleCommandLine(
            encodeJson({
              type: "cdp",
              ...key,
              message: encodeJson({ id: 1, method, params, sessionId: "t3-preview-page" }),
            }),
          );
          if (sent) {
            yield* Effect.promise(() => sent);
            // Over a rounded cross-site frame Electron reports the press only after the send returns.
            press("mouseDown");
            debuggee.release();
          }
          yield* Queue.take(replies);
          time += 60_000;
          return host.humanStartedDownload(webContents);
        });
      const script = { expression: "0", awaitPromise: true, returnByValue: true };
      const read = { expression: "0", returnByValue: true };

      expect(yield* run("Runtime.evaluate", read), "the server's own read").toBe(true);
      expect(yield* run("Runtime.evaluate", { ...read, contextId: 7 })).toBe(true);
      expect(yield* run("Runtime.evaluate", script)).toBe(false);
      press("mouseMove");
      expect(host.humanStartedDownload(webContents), "a pointer passing over").toBe(false);
      press("mouseDown");
      expect(host.humanStartedDownload(webContents), "a person's press").toBe(true);

      const agentPress = { type: "mousePressed", x: 1, y: 1 };
      expect(yield* run("Input.dispatchMouseEvent", agentPress)).toBe(false);
      press("mouseDown");
      expect(host.humanStartedDownload(webContents), "a press after the agent's").toBe(true);
      expect(yield* run("Input.dispatchMouseEvent", agentPress)).toBe(false);
      host.personTookPage(webContents);
      expect(host.humanStartedDownload(webContents), "the window's own toolbar").toBe(true);
    }),
  );

  const startNavigation =
    (isSameDocument: boolean) => (debuggee: ReturnType<typeof makeDebuggee>) =>
      debuggee.tab.webContents.emit("did-start-navigation", { isMainFrame: true, isSameDocument });
  it.effect.each([
    {
      name: "a new document starts loading",
      before: () => {},
      during: startNavigation(false),
      delivered: [],
    },
    {
      name: "the loading document commits",
      before: startNavigation(false),
      during: (debuggee: ReturnType<typeof makeDebuggee>) => debuggee.navigate(),
      delivered: [],
    },
    {
      name: "the page changes its own history",
      before: () => {},
      during: startNavigation(true),
      delivered: ["Input.dispatchMouseEvent"],
    },
  ])(
    "drops a press waiting on host composition only if the guest leaves its document: $name",
    ({ before, during, delivered }) =>
      Effect.gen(function* () {
        const host = yield* makeDrawnHost;
        const dispatched: Array<string> = [];
        const debuggee = makeDebuggee({
          answer: (method) => {
            if (!method.startsWith("Input.")) return undefined;
            dispatched.push(method);
            return {};
          },
        });
        const started = Promise.withResolvers<void>();
        const finished = Promise.withResolvers<void>();
        Object.assign(debuggee.tab.webContents, {
          hostWebContents: {
            isDestroyed: () => false,
            executeJavaScript: () => {
              started.resolve();
              return finished.promise;
            },
          },
        });
        host.attach(key, debuggee.tab);
        const replies = yield* watchReplies(host);
        before(debuggee);
        const message = {
          id: 1,
          method: "Input.dispatchMouseEvent",
          sessionId: "t3-preview-page",
          params: { type: "mousePressed" },
        };
        yield* host.handleCommandLine(
          encodeJson({ type: "cdp", ...key, message: encodeJson(message) }),
        );
        yield* Effect.promise(() => started.promise);
        during(debuggee);
        finished.resolve();
        expect(yield* Queue.take(replies)).toBe(1);
        expect(dispatched).toEqual(delivered);
      }).pipe(Effect.scoped),
  );

  it.effect("relays no input to a guest while the person at its window annotates it", () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make.pipe(
        Effect.provide(DesktopClientSettings.layerTest()),
      );
      const debuggee = makeDebuggee();
      let annotating = true;
      host.attach(key, { ...debuggee.tab, annotating: () => annotating }, "runtime-local");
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

  it.effect(
    "lets a viewer answer the dialog of a reload the page's unsaved-changes guard blocks",
    () =>
      Effect.gen(function* () {
        const host = yield* DesktopBrowserHost.make;
        const debuggee = makeDebuggee();
        host.attach(key, debuggee.tab);
        const dialogEvents: Array<string> = [];
        yield* host.events.pipe(
          Stream.map((line) => decodeEvent(new TextDecoder().decode(line))),
          Stream.runForEach((event) =>
            Effect.sync(() => {
              if (event.type !== "cdp") return;
              const { method, sessionId } = decodeCdpMessage(event.message);
              if (method?.includes("Dialog") && sessionId === "t3-preview-page") {
                dialogEvents.push(method.slice("Page.javascriptDialog".length));
              }
            }),
          ),
          Effect.forkScoped,
        );
        yield* Effect.yieldNow;
        const raw = (message: Record<string, unknown>) =>
          host.handleCommandLine(encodeJson({ type: "cdp", ...key, message: encodeJson(message) }));
        yield* raw({ id: 1, method: "Target.setAutoAttach", params: {} });
        yield* raw({ id: 2, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
        yield* settle;
        // A streamed viewer reloads on its own session; the dialog is answered on the page's.
        const reload = (id: number) =>
          raw({ id, method: "Page.reload", params: {}, sessionId: "t3-preview-page-1" });
        const answer = (id: number, accept: boolean) =>
          raw({
            id,
            method: "Page.handleJavaScriptDialog",
            params: { accept },
            sessionId: "t3-preview-page",
          });

        // Electron closes the dialog at once; the server must still see it open.
        yield* reload(10);
        yield* settle;
        expect(debuggee.blockUnload()).toBe(false);
        expect(dialogEvents).toEqual(["Opening"]);

        // Stay: the dialog closes and the page is left alone.
        yield* answer(11, false);
        yield* settle;
        expect(dialogEvents).toEqual(["Opening", "Closed"]);
        expect(debuggee.reloads()).toBe(1);

        // Leave: the reload is sent again and passes the guard without a second dialog.
        yield* reload(20);
        yield* settle;
        expect(debuggee.blockUnload()).toBe(false);
        yield* answer(21, true);
        yield* settle;
        expect(dialogEvents).toEqual(["Opening", "Closed", "Opening", "Closed"]);
        expect(debuggee.reloads()).toBe(3);
        expect(debuggee.blockUnload()).toBe(true);
        expect(dialogEvents).toHaveLength(4);

        // An unload no server command asked for stays blocked, and its dialog closes as before.
        expect(debuggee.blockUnload()).toBe(false);
        expect(dialogEvents.slice(4)).toEqual(["Opening", "Closed"]);
        expect(debuggee.methods).not.toContain("Page.handleJavaScriptDialog");
      }).pipe(Effect.scoped),
  );
});

describe("remote desktop browser host", () => {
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
      yield* Effect.promise(() => new Promise((resolve) => setImmediate(resolve)));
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
