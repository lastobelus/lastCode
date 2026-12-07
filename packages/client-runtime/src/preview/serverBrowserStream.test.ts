import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { PreviewViewerAppearance } from "@t3tools/contracts";

import {
  createPreviewStreamClient,
  previewStreamControlLabel,
  type PreviewStreamControl,
} from "./serverBrowserStream.ts";

class FakeSocket extends EventTarget {
  static readonly OPEN = 1;
  static current: FakeSocket;
  readyState = 1;
  binaryType = "";
  readonly sent: string[] = [];
  readonly url: string;
  constructor(url: string) {
    super();
    this.url = url;
    FakeSocket.current = this;
  }
  send(value: string) {
    this.sent.push(value);
  }
  close() {
    this.readyState = 3;
  }
  message(data: unknown) {
    this.dispatchEvent(new MessageEvent("message", { data }));
  }
  control(value: PreviewStreamControl) {
    this.message(JSON.stringify({ type: "control", ...value }));
  }
}

const target = {
  access: {
    httpBase: "http://preview.test/api/preview-stream",
    wsBase: "ws://preview.test/api/preview-stream",
    query: {},
    credentials: true,
  },
  threadId: "thread",
  tabId: "tab",
  maxWidth: 800,
  maxHeight: 600,
};

describe("preview stream control", () => {
  beforeEach(() => vi.stubGlobal("WebSocket", FakeSocket));
  afterEach(() => vi.unstubAllGlobals());
  const connect = () => {
    const onFrame = vi.fn();
    const onControl = vi.fn();
    const client = createPreviewStreamClient(target, {
      onFrame,
      onControl,
      onViewport: vi.fn(),
      onConnectedChange: vi.fn(),
      onUnauthorized: vi.fn(),
    });
    return { client, socket: FakeSocket.current, onFrame, onControl };
  };
  const agent: PreviewStreamControl = {
    canOperate: true,
    controller: "agent",
    generation: 1,
    dialog: null,
  };

  it("reports the latest appearance on connect and updates it in place without claiming control", async () => {
    vi.useFakeTimers();
    let currentAppearance: PreviewViewerAppearance = "light";
    const listeners = new Set<() => void>();
    const setAppearance = (appearance: PreviewViewerAppearance) => {
      currentAppearance = appearance;
      for (const listener of listeners) listener();
    };
    const client = createPreviewStreamClient(
      {
        ...target,
        interactive: false,
        appearance: {
          current: () => currentAppearance,
          subscribe: (listener) => {
            listeners.add(listener);
            return () => {
              listeners.delete(listener);
            };
          },
        },
      },
      {
        onFrame: vi.fn(),
        onViewport: vi.fn(),
        onConnectedChange: vi.fn(),
        onUnauthorized: vi.fn(),
      },
    );
    try {
      const socket = FakeSocket.current;
      expect(new URL(socket.url).searchParams.get("appearance")).toBe("light");
      socket.readyState = 0;
      setAppearance("dark");
      expect(socket.sent).toEqual([]);
      socket.readyState = FakeSocket.OPEN;
      socket.dispatchEvent(new Event("open"));
      setAppearance("light");
      setAppearance("light");
      expect(FakeSocket.current).toBe(socket);
      expect(socket.sent.map((message) => JSON.parse(message))).toEqual([
        { type: "appearance", appearance: "dark" },
        { type: "appearance", appearance: "light" },
      ]);

      socket.close();
      socket.dispatchEvent(new Event("close"));
      setAppearance("dark");
      await vi.advanceTimersByTimeAsync(500);
      expect(FakeSocket.current).not.toBe(socket);
      expect(new URL(FakeSocket.current.url).searchParams.get("appearance")).toBe("dark");
    } finally {
      client.stop();
      vi.useRealTimers();
    }
    expect(listeners.size).toBe(0);
  });

  it("forwards only recognized thread links from the authenticated Browser stream", () => {
    const onThreadLink = vi.fn();
    const onThreadLinkIntent = vi.fn();
    const client = createPreviewStreamClient(target, {
      onFrame: vi.fn(),
      onViewport: vi.fn(),
      onConnectedChange: vi.fn(),
      onUnauthorized: vi.fn(),
      onThreadLink,
      onThreadLinkIntent,
    });
    for (const href of ["https://app.t3.codes/settings", "t3-thread://v2/environment/%ZZ", 42])
      FakeSocket.current.message(JSON.stringify({ type: "threadLink", href }));
    expect(onThreadLink).not.toHaveBeenCalled();
    FakeSocket.current.message(
      JSON.stringify({ type: "threadLink", href: "t3-thread://v2/linked/thread" }),
    );
    expect(onThreadLink).toHaveBeenCalledExactlyOnceWith("t3-thread://v2/linked/thread");
    const href = "t3-thread://v2/linked/new-thread";
    FakeSocket.current.message(JSON.stringify({ type: "threadLinkIntent", href }));
    expect(onThreadLinkIntent).not.toHaveBeenCalled();
    for (const state of ["pending", "cancelled"]) {
      const intent = { id: "click", inputAt: 40, state };
      FakeSocket.current.message(JSON.stringify({ type: "threadLinkIntent", href, intent }));
      expect(onThreadLinkIntent).toHaveBeenLastCalledWith({ href, intent });
    }
    expect(onThreadLink).toHaveBeenCalledTimes(1);
    client.stop();
  });

  it("keeps read-only frames flowing while refusing takeover and every mutation", () => {
    const { client, socket, onFrame } = connect();
    socket.control({ ...agent, canOperate: false });
    const frame = new ArrayBuffer(3);
    socket.message(frame);
    expect(onFrame).toHaveBeenCalledWith(frame);
    expect(client.send({ type: "takeControl" })).toBe(false);
    expect(client.send({ type: "resize", width: 390, height: 844 })).toBe(false);
    expect(client.send({ type: "reload" })).toBe(false);
    expect(socket.sent).toEqual(['{"type":"ack"}']);
    client.stop();
  });

  it("revokes input immediately on release and exposes pending dialog state", () => {
    const { client, socket, onControl } = connect();
    const owned = {
      ...agent,
      controller: "you" as const,
      dialog: { type: "prompt", message: "Name?", defaultValue: "initial" },
    };
    socket.control(owned);
    expect(onControl).toHaveBeenLastCalledWith(owned);
    expect(client.send({ type: "dialog", accept: true, promptText: "answer" })).toBe(true);
    expect(client.send({ type: "releaseControl" })).toBe(true);
    socket.control({ ...agent, generation: 2 });
    expect(client.send({ type: "text", text: "late input" })).toBe(false);
    expect(client.send({ type: "dialog", accept: false })).toBe(false);
    client.stop();
  });

  it("waits for takeover readiness while allowing cancellation and dialog replies", () => {
    const { client, socket, onControl } = connect();
    const pending: PreviewStreamControl = { ...agent, controller: "taking-control" };
    socket.control(pending);
    expect(onControl).toHaveBeenLastCalledWith(pending);
    expect(previewStreamControlLabel(pending)).toBe("Taking control…");
    expect(client.send({ type: "takeControl" })).toBe(false);
    expect(client.send({ type: "text", text: "too early" })).toBe(false);
    expect(client.send({ type: "resize", width: 390, height: 844 })).toBe(false);
    expect(client.send({ type: "dialog", accept: true })).toBe(true);
    expect(client.send({ type: "releaseControl" })).toBe(true);
    socket.control({ ...pending, controller: "you" });
    expect(client.send({ type: "text", text: "ready" })).toBe(true);
    client.stop();
  });
});

describe("preview stream downloads", () => {
  beforeEach(() => vi.stubGlobal("WebSocket", FakeSocket));
  afterEach(() => vi.unstubAllGlobals());

  it("offers a download at a URL carrying the stream's ticket", () => {
    const onDownload = vi.fn();
    createPreviewStreamClient(
      {
        ...target,
        access: { ...target.access, query: { wsTicket: "ticket" }, credentials: false },
      },
      {
        onFrame: vi.fn(),
        onDownload,
        onViewport: vi.fn(),
        onConnectedChange: vi.fn(),
        onUnauthorized: vi.fn(),
      },
    );
    FakeSocket.current.message(
      JSON.stringify({ type: "download", id: "d1", fileName: "a b.csv", sizeBytes: 3 }),
    );
    expect(onDownload).toHaveBeenCalledExactlyOnceWith({
      fileName: "a b.csv",
      sizeBytes: 3,
      url: "http://preview.test/api/preview-stream/download?threadId=thread&tabId=tab&id=d1&wsTicket=ticket",
    });
  });
});
