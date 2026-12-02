import { expect, it, vi } from "vite-plus/test";
import { createNativeThreadLinkNavigation } from "./NativeThreadLinkNavigation.ts";

it("cancels a frame's pending thread open when the parent leaves its document", async () => {
  const cancel = vi.fn();
  const open = vi.fn(() => cancel);
  const navigation = createNativeThreadLinkNavigation(open, undefined, () => true);
  const injected = Promise.withResolvers<void>();
  await navigation.install(async (method, _params, sessionId) => {
    if (method === "Page.getFrameTree")
      return { frameTree: { frame: { id: sessionId ? "sandboxed-frame" : "main" } } };
    if (sessionId && method === "Page.addScriptToEvaluateOnNewDocument") injected.resolve();
    return {};
  });
  navigation.receive("Target.attachedToTarget", {
    sessionId: "frame-session",
    targetInfo: { type: "iframe" },
  });
  await injected.promise;
  navigation.receive(
    "Runtime.executionContextCreated",
    {
      context: {
        id: 1,
        name: "t3-native-thread-link-activation",
        auxData: { frameId: "sandboxed-frame" },
      },
    },
    "frame-session",
  );
  navigation.receive(
    "Runtime.bindingCalled",
    { executionContextId: 1, name: "t3ThreadLinkGesture", payload: "active:123" },
    "frame-session",
  );
  const href = "t3-thread://v2/example-environment/exact-thread";
  const popup = {
    url: href,
    windowName: "t3-wait-for-thread",
    windowFeatures: ["noopener"],
    userGesture: true,
  };
  navigation.receive("Page.windowOpen", popup);
  expect(open).not.toHaveBeenCalled();
  navigation.receive("Page.windowOpen", popup, "frame-session");
  expect(open).toHaveBeenCalledExactlyOnceWith(href, "window", {
    id: expect.any(String),
    inputAt: 123,
  });
  navigation.receive("Page.navigatedWithinDocument", { frameId: "main" });
  expect(cancel).not.toHaveBeenCalled();
  navigation.receive("Runtime.executionContextsCleared", {});
  expect(cancel).toHaveBeenCalledOnce();
});
