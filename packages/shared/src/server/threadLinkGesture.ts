// @effect-diagnostics cryptoRandomUUID:off -- CDP callbacks run outside the Effect runtime.
import { parseThreadLinkHref, THREAD_LINK_PROTOCOL } from "../threadLinks.ts";

type Send = (method: string, params?: Record<string, unknown>) => Promise<unknown>;
export interface BrowserThreadLinkClick {
  readonly id: string;
  readonly inputAt: number;
}

export function matchesThreadLinkPopup(announced: string | undefined, url: string) {
  return (
    announced !== undefined &&
    (announced === url ||
      (announced.startsWith(`${THREAD_LINK_PROTOCOL}:`) && [":", "", "about:blank"].includes(url)))
  );
}

export function createBrowserThreadLinkNavigation(
  open: (
    href: string,
    kind: "navigation" | "window",
    click?: BrowserThreadLinkClick,
  ) => void | (() => void),
  world = "t3-thread-link-activation",
  declined: (href: string, kind: "navigation" | "window") => void = () => {},
) {
  let mainFrameId: string | undefined;
  let scriptId: string | undefined;
  const activeFrames = new Map<string, number | undefined>();
  const contexts = new Map<number, string>();
  let pending: { frameId: string; cancel: () => void } | undefined;
  const cancelPending = () => {
    const current = pending;
    pending = undefined;
    current?.cancel();
  };
  return {
    cancelPending,
    get active() {
      return activeFrames.size > 0;
    },
    async install(command: Send) {
      cancelPending();
      const send = command;
      const tree = (await send("Page.getFrameTree")) as { frameTree: { frame: { id: string } } };
      mainFrameId = tree.frameTree.frame.id;
      await send("Runtime.enable");
      await send("Runtime.addBinding", {
        name: "t3ThreadLinkGesture",
        executionContextName: world,
      });
      await send("Page.enable");
      // External protocols consume activation before the navigation event reaches the host.
      if (scriptId)
        await send("Page.removeScriptToEvaluateOnNewDocument", { identifier: scriptId });
      const script = await send("Page.addScriptToEvaluateOnNewDocument", {
        worldName: world,
        runImmediately: true,
        source: `if (!globalThis.t3ThreadLinkGestureInstalled) {
        globalThis.t3ThreadLinkGestureInstalled = true;
        for (const name of ["click", "auxclick", "keydown"]) {
          addEventListener(name, (event) => {
            if (!event.isTrusted || !navigator.userActivation.isActive) return;
            t3ThreadLinkGesture("active:" + (performance.timeOrigin + event.timeStamp));
            setTimeout(() => t3ThreadLinkGesture("inactive"), 0);
          }, true);
        }}`,
      });
      scriptId = (script as { identifier?: string }).identifier;
    },
    receive(method: string, params: unknown) {
      if (method === "Runtime.executionContextsCleared") {
        cancelPending();
        contexts.clear();
        activeFrames.clear();
        return "documentChanged";
      } else if (method === "Runtime.executionContextCreated") {
        const { context } = params as {
          context: { name: string; id: number; auxData?: { frameId?: string } };
        };
        if (context.name === world && context.auxData?.frameId)
          contexts.set(context.id, context.auxData.frameId);
      } else if (method === "Runtime.executionContextDestroyed") {
        const { executionContextId } = params as { executionContextId: number };
        const frameId = contexts.get(executionContextId);
        if (frameId === pending?.frameId) cancelPending();
        if (frameId) activeFrames.delete(frameId);
        contexts.delete(executionContextId);
        if (frameId !== undefined && frameId === mainFrameId) return "documentChanged";
      } else if (method === "Runtime.bindingCalled") {
        const { name, payload, executionContextId } = params as {
          name: string;
          payload: string;
          executionContextId: number;
        };
        const frameId = contexts.get(executionContextId);
        if (name !== "t3ThreadLinkGesture" || frameId === undefined) return;
        if (payload.startsWith("active:") || payload === "active") {
          cancelPending();
          const inputAt = Number(payload.slice("active:".length));
          activeFrames.set(frameId, inputAt > 0 && Number.isFinite(inputAt) ? inputAt : undefined);
          return "activation";
        } else activeFrames.delete(frameId);
      } else if (method === "Page.windowOpen") {
        const { url, userGesture, windowName, windowFeatures } = params as {
          url: string;
          userGesture: boolean;
          windowName?: string;
          windowFeatures?: string[];
        };
        if (!parseThreadLinkHref(url)) return;
        if (windowName === "t3-wait-for-thread") {
          const active = activeFrames.entries().next().value;
          // The named invocation only reserves one exact native destination during
          // the original event. The page never supplies a completion message.
          if (
            userGesture &&
            activeFrames.size === 1 &&
            active?.[1] !== undefined &&
            windowFeatures?.includes("noopener") &&
            url.startsWith(`${THREAD_LINK_PROTOCOL}://v2/`)
          ) {
            const [frameId, inputAt] = active;
            activeFrames.delete(frameId);
            const cancel = open(url, "window", { id: crypto.randomUUID(), inputAt });
            if (cancel) pending = { frameId, cancel };
          }
          return;
        }
        if (userGesture && activeFrames.size > 0) open(url, "window");
        else declined(url, "window");
      } else if (method === "Page.navigatedWithinDocument") {
        const { frameId } = params as { frameId: string };
        if (frameId === mainFrameId || frameId === pending?.frameId) cancelPending();
        if (frameId === mainFrameId) return "documentChanged";
      } else if (method === "Page.frameRequestedNavigation") {
        const { frameId, disposition, url } = params as {
          frameId: string;
          disposition: string;
          url: string;
        };
        if (frameId === mainFrameId || frameId === pending?.frameId) cancelPending();
        if (frameId !== mainFrameId || disposition !== "currentTab") return;
        if (parseThreadLinkHref(url)) {
          if (activeFrames.size > 0) open(url, "navigation");
          else declined(url, "navigation");
        }
        return "documentChanged";
      }
    },
  };
}
