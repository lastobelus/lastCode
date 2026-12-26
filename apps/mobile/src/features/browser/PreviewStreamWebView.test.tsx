import { act, useImperativeHandle, useState, type ReactNode, type Ref } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PreviewViewerAppearance } from "@t3tools/contracts/preview";

const harness = vi.hoisted(() => ({
  appearance: "light" as PreviewViewerAppearance,
  mounted: 0,
  source: null as { html: string } | null,
  injectJavaScript: vi.fn(),
  access: { httpBase: "https://example.test", wsBase: "wss://example.test", query: {} },
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  View: ({ children }: { children?: ReactNode }) => children,
  Pressable: () => null,
  TextInput: () => null,
}));
vi.mock("react-native-webview", () => ({
  WebView: ({ ref, source }: { ref: Ref<object>; source: { html: string } }) => {
    useState(() => harness.mounted++);
    useImperativeHandle(ref, () => ({ injectJavaScript: harness.injectJavaScript }), []);
    harness.source = source;
    return null;
  },
}));
vi.mock("@t3tools/mobile-preview-stream", () => ({ default: "" }));
vi.mock("@legendapp/list/react-native", () => ({ LegendList: () => null }));
vi.mock("expo-clipboard", () => ({}));
vi.mock("../../components/ui/AppText", () => ({ AppText: () => null }));
vi.mock("../../components/ui/Button", () => ({ Button: () => null }));
vi.mock("../../components/ui/AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
vi.mock("../../components/ui/Dialog", () => ({}));
vi.mock("../../components/ui/ListChoiceRow", () => ({ ListChoiceRow: () => null }));
vi.mock("../../components/ui/Sheet", () => ({ Sheet: () => null }));
vi.mock("../../components/PdfPreview", () => ({ PdfPreview: () => null }));
vi.mock("../../lib/attachmentDownload", () => ({}));
vi.mock("../../lib/composerImages", () => ({ removeDocumentPickerCacheFiles: vi.fn() }));
vi.mock("../../lib/foreground-handoff", () => ({}));
vi.mock("../../state/atom-registry", () => ({}));
vi.mock("../../state/threads", () => ({}));
vi.mock("../../state/preview", () => ({
  usePreviewStreamAccess: () => ({ access: harness.access }),
}));
vi.mock("../threads/useOpenLinkedThread", () => ({ useOpenLinkedThread: () => vi.fn() }));
vi.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ themeAppearance: harness.appearance }),
}));

import { PreviewStreamWebView } from "./PreviewStreamWebView";

it("updates the appearance and background without reloading the WebView", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(document.createElement("div"));
  await using _root = { [Symbol.asyncDispose]: () => act(async () => root.unmount()) };
  const render = (background: string) =>
    act(async () =>
      root.render(
        <PreviewStreamWebView
          environmentId={EnvironmentId.make("environment")}
          threadId="thread"
          tabId="tab"
          interactive
          background={background}
        />,
      ),
    );
  await render("#fff");
  const initialSource = harness.source;
  expect(initialSource?.html).toContain('"appearance":"light"');

  harness.appearance = "dark";
  await render("#222");

  expect(harness.mounted).toBe(1);
  expect(harness.source).toBe(initialSource);
  expect(harness.injectJavaScript).toHaveBeenLastCalledWith(
    'window.T3PreviewStream?.updateAppearance("dark","#222"); true;',
  );
});
