import { createBrowserThreadLinkNavigation } from "@t3tools/shared/server/threadLinkGesture";

type Send = (
  method: string,
  params?: Record<string, unknown>,
  sessionId?: string,
) => Promise<unknown>;
type Open = Parameters<typeof createBrowserThreadLinkNavigation>[0];
type Declined = Parameters<typeof createBrowserThreadLinkNavigation>[2];

export function createNativeThreadLinkNavigation(
  open: Open,
  declined: Declined,
  canOpen: () => boolean,
) {
  const world = "t3-native-thread-link-activation";
  const root = createBrowserThreadLinkNavigation(open, world, declined);
  const frames = new Map<string, ReturnType<typeof createBrowserThreadLinkNavigation>>();
  const attachedFrames = new Set<string>();
  let send: Send | undefined;
  const cancelPending = () => {
    root.cancelPending();
    for (const frame of frames.values()) frame.cancelPending();
  };
  const installFrame = (sessionId: string) => {
    if (!send || !canOpen() || frames.has(sessionId)) return;
    const command = send;
    // Standalone Electron keeps sandboxed iframes in their own debugger
    // sessions. Only the explicit exact-target intent is added to these frames.
    const frame = createBrowserThreadLinkNavigation((href, kind, intentId) => {
      if (intentId) return open(href, kind, intentId);
    }, world);
    frames.set(sessionId, frame);
    void frame
      .install((method, params) => command(method, params, sessionId))
      .catch(() => {
        frames.delete(sessionId);
      });
  };
  return {
    cancelPending,
    async install(command: Send) {
      send = command;
      cancelPending();
      await root.install(command);
      if (!canOpen()) return;
      for (const sessionId of attachedFrames) installFrame(sessionId);
      await command("Target.setAutoAttach", {
        autoAttach: true,
        waitForDebuggerOnStart: false,
        flatten: true,
        filter: [{ type: "iframe" }, { exclude: true }],
      });
    },
    receive(method: string, params: unknown, sessionId?: string) {
      if (method === "Target.attachedToTarget") {
        const attached = params as { sessionId: string; targetInfo?: { type?: string } };
        if (attached.targetInfo?.type === "iframe") {
          attachedFrames.add(attached.sessionId);
          installFrame(attached.sessionId);
        }
      } else if (method === "Target.detachedFromTarget") {
        const detached = (params as { sessionId: string }).sessionId;
        attachedFrames.delete(detached);
        frames.get(detached)?.cancelPending();
        frames.delete(detached);
      }
      const navigation = sessionId ? frames.get(sessionId) : root;
      const activity = navigation?.receive(method, params);
      if (activity === "activation" || (!sessionId && activity === "documentChanged"))
        cancelPending();
    },
  };
}
