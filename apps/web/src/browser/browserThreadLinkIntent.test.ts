import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PreviewSessionSnapshot } from "@t3tools/contracts/preview";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type * as Atom from "effect/reactivity/Atom";
import { expect, it, vi } from "vite-plus/test";

import { previewStateAtom } from "~/previewStateStore";
import type { AppRouter } from "~/router";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentThreadShells } from "~/state/threads";
import {
  getLastAppInputAt,
  handleBrowserThreadLinkIntent,
  trackBrowserThreadLinkInput,
} from "./browserThreadLinkIntent";

vi.mock("~/state/threads", async () => {
  const { Atom } = await import("effect/reactivity");
  const shells = Atom.family((_key: string) => Atom.make<object | null>(null));
  return {
    environmentThreadShells: {
      threadShellAtom: (ref: ScopedThreadRef) => shells(JSON.stringify(ref)),
    },
  };
});

const environmentId = EnvironmentId.make("local");
const source = { threadId: ThreadId.make("source"), tabId: "browser" };
const ref = { environmentId: EnvironmentId.make("target"), threadId: ThreadId.make("new-thread") };
const href = "t3-thread://v2/target/new-thread";
const ready = { connectionPhase: "connected", deletedAt: null, archivedAt: null };
const timeOrigin = 1_000_000;
const inputAt = timeOrigin + 100;

function setup() {
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible" }));
  vi.stubGlobal("performance", { timeOrigin, now: () => 100 });
  const history = new EventTarget();
  const stream = new AbortController();
  const navigate = vi.fn();
  const router = {
    history: {
      location: { pathname: "/local/source" },
      subscribe(callback: () => void) {
        history.addEventListener("change", callback);
        return () => history.removeEventListener("change", callback);
      },
    },
    navigate,
    routesById: {},
    buildLocation: vi.fn(() => ({ pathname: "/target/new-thread" })),
    matchRoutes: vi.fn(() => [{ routeId: "/_chat/$environmentId/$threadId", params: ref }]),
  } as unknown as AppRouter;
  const preview = previewStateAtom(scopedThreadKey({ environmentId, threadId: source.threadId }));
  appAtomRegistry.update(preview, (state) => ({
    ...state,
    activeTabId: source.tabId,
    sessions: { [source.tabId]: { tabId: source.tabId } as PreviewSessionSnapshot },
  }));
  const shell = (thread: ScopedThreadRef) =>
    environmentThreadShells.threadShellAtom(thread) as unknown as Atom.Writable<
      typeof ready | null
    >;
  const setReady = (thread: ScopedThreadRef = ref) => appAtomRegistry.set(shell(thread), ready);
  appAtomRegistry.set(shell(ref), null);
  const sourceShell = shell({ environmentId, threadId: source.threadId });
  appAtomRegistry.set(sourceShell, ready);
  return {
    navigate,
    history,
    stream,
    setReady,
    disconnectSource: () =>
      appAtomRegistry.set(sourceShell, { ...ready, connectionPhase: "disconnected" }),
    arm: (clickAt = inputAt) =>
      handleBrowserThreadLinkIntent(
        router,
        href,
        environmentId,
        { id: "click", inputAt: clickAt, state: "pending" },
        { ...source, signal: stream.signal },
      ),
    cancel: (id = "click") =>
      handleBrowserThreadLinkIntent(
        router,
        href,
        environmentId,
        { id, inputAt: 0, state: "cancelled" },
        source,
      ),
  };
}

it("opens only the exact new thread on its authenticated environment", () => {
  const { arm, cancel, navigate, setReady } = setup();
  try {
    arm();
    cancel("a different click");
    setReady({ ...ref, environmentId });
    setReady({ ...ref, threadId: ThreadId.make("other-thread") });
    expect(navigate).not.toHaveBeenCalled();
    setReady();
    expect(navigate).toHaveBeenCalledExactlyOnceWith({
      to: "/$environmentId/$threadId",
      params: ref,
    });
  } finally {
    cancel();
    vi.unstubAllGlobals();
  }
});

it.each(["pointerdown", "blur"])("ignores an intent delivered after %s", (eventType) => {
  const { arm, cancel, navigate, setReady } = setup();
  const stopTracking = trackBrowserThreadLinkInput();
  try {
    const clickAt = inputAt - 1;
    // Node EventTarget does not receive trusted browser events.
    const event = new Event(eventType);
    Object.defineProperties(event, { isTrusted: { value: true }, timeStamp: { value: 100 } });
    window.dispatchEvent(event);
    expect(getLastAppInputAt()).toBeGreaterThan(clickAt);
    arm(clickAt);
    setReady();
    expect(navigate).not.toHaveBeenCalled();
  } finally {
    stopTracking();
    cancel();
    vi.unstubAllGlobals();
  }
});

it.each(["expiry", "cancelled click", "route change", "stream loss", "source disconnect"])(
  "drops the open on %s",
  (reason) => {
    vi.useFakeTimers();
    const { arm, cancel, history, navigate, setReady, stream, disconnectSource } = setup();
    try {
      arm();
      if (reason === "expiry") vi.advanceTimersByTime(30_000);
      if (reason === "cancelled click") cancel();
      if (reason === "route change") history.dispatchEvent(new Event("change"));
      if (reason === "stream loss") stream.abort();
      if (reason === "source disconnect") disconnectSource();
      setReady();
      expect(navigate).not.toHaveBeenCalled();
    } finally {
      cancel();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  },
);
