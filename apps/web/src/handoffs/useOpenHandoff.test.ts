import {
  HostedPreviewUrlTooLongError,
  type PreparedHostedPreview,
} from "@t3tools/client-runtime/preview-hosting";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ChatFileAttachment } from "@t3tools/contracts/chatAttachment";
import type { PreviewSessionSnapshot } from "@t3tools/contracts/preview";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Cause from "effect/Cause";
import { openHandoff } from "./useOpenHandoff";
import {
  recordHandoff,
  readThreadHandoffs,
  rememberHandoffBrowser,
  handoffBrowserTarget,
  useHandoffsStore,
} from "./handoffsStore";
import { selectThreadRightPanelState, useRightPanelStore } from "~/rightPanelStore";
import {
  applyPreviewServerSnapshot,
  resetPreviewStateForTests,
  readThreadPreviewState,
} from "~/previewStateStore";
import { AuthFilesystemReadScope } from "@t3tools/contracts/auth";
import { toastManager } from "~/components/ui/toast";

const filesystem = vi.hoisted(() => ({ readScope: vi.fn() }));

vi.mock("~/state/entities", () => ({
  readThreadShell: () => ({ projectId: "project", worktreePath: "/workspace" }),
  readProjects: () => [],
  readEnvironmentSupportsServerBrowser: () => true,
  readEnvironmentHasLocalDesktopBrowser: () => true,
}));
vi.mock("~/state/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/session")>()),
  readEnvironmentScope: filesystem.readScope,
  readPreparedConnection: () => ({
    httpBaseUrl: "https://environment.example",
    target: {
      _tag: "PrimaryConnectionTarget",
      httpBaseUrl: "https://environment.example",
    },
  }),
}));
vi.mock("~/components/ui/toast", () => ({
  stackedThreadToast: (input: unknown) => input,
  toastManager: { add: vi.fn() },
}));
vi.mock("~/browser/browserDefaults", () => ({
  resolveBrowserDefaults: async () => ({
    profileId: "default",
    viewport: { _tag: "freeform", width: 800, height: 600 },
  }),
}));

const native = vi.hoisted(() => ({
  bridge: null as null | { navigate: ReturnType<typeof vi.fn> },
  ensure: vi.fn<(tabId: string) => Promise<void>>(),
}));
vi.mock("~/browser/desktopBrowserDemand", () => ({ ensureDesktopBrowserTab: native.ensure }));
vi.mock("~/components/preview/previewBridge", () => ({
  get previewBridge() {
    return native.bridge;
  },
}));
vi.mock("~/env", () => ({
  get isElectron() {
    return native.bridge !== null;
  },
}));
vi.mock("~/state/primaryEnvironment", async () => {
  const { Atom } = await import("effect/reactivity");
  const environmentIdAtom = Atom.make(EnvironmentId.make("env"));
  return { primaryEnvironmentIdAtom: environmentIdAtom, localEnvironmentIdAtom: environmentIdAtom };
});

const hosting = vi.hoisted(() => ({
  prepare: vi.fn(async (_ref: unknown, url: string): Promise<PreparedHostedPreview> => ({
    url,
    managed: false,
    restored: false,
  })),
}));
const refresh = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("~/browser/hostedPreviewRefresh", () => ({ requestHostedPreviewRefresh: refresh.request }));
vi.mock("~/components/preview/previewHostingRecovery", () => ({
  prepareHostedPreview: hosting.prepare,
}));

const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };
const snapshot = (url: string, tabId = "tab"): PreviewSessionSnapshot => ({
  threadId: ref.threadId,
  tabId,
  ...(native.bridge === null ? { runtime: "server" as const, backingPage: "server" as const } : {}),
  navStatus: { _tag: "Loading", url, title: "" },
  canGoBack: false,
  canGoForward: false,
  updatedAt: "2026-09-11T00:00:00Z",
});
type Operations = Parameters<typeof openHandoff>[2];
const operations = () => ({
  openPreview: vi.fn<Operations["openPreview"]>(async () =>
    AsyncResult.success(snapshot("https://example.com/")),
  ),
  createAssetUrl: vi.fn<Operations["createAssetUrl"]>(async () =>
    AsyncResult.success({ relativeUrl: "/api/assets/fresh", expiresAt: 12345 }),
  ),
});
const panel = () => selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ref);
beforeEach(() => {
  filesystem.readScope.mockReset().mockReturnValue(true);
  vi.mocked(toastManager.add).mockClear();
  native.bridge = null;
  native.ensure.mockReset().mockResolvedValue(undefined);
  refresh.request.mockClear();
  hosting.prepare.mockReset();
  hosting.prepare.mockImplementation(async (_ref, url) => ({
    url,
    managed: false,
    restored: false,
  }));
  resetPreviewStateForTests();
  useRightPanelStore.setState({ byThreadKey: {}, userActionRevisionByThreadKey: {} });
  useHandoffsStore.setState({ byThreadKey: {} });
});

describe("opening a saved handoff", () => {
  it("reuses a relative file tab and preserves the full list", async () => {
    const ops = operations();
    useRightPanelStore.getState().open(ref, "handoffs");
    useRightPanelStore.getState().openFile(ref, "src/main.ts");
    const entry = recordHandoff(ref, { kind: "file", path: "/workspace/src/main.ts", line: 17 });
    await openHandoff(ref, entry, ops);
    expect(panel().surfaces).toHaveLength(2);
    expect(panel().activeSurfaceId).toBe("file:src/main.ts");
    expect(panel().surfaces.find((surface) => surface.kind === "file")).toMatchObject({
      revealLine: 17,
    });
    expect(ops.createAssetUrl).not.toHaveBeenCalled();
    expect(ops.openPreview).not.toHaveBeenCalled();
    expect(readThreadHandoffs(ref)[0]?.sequence).toBe(entry.sequence + 1);
  });
  it("refreshes HTML authorization before opening the normal file pane", async () => {
    const ops = operations();
    const entry = recordHandoff(ref, { kind: "file", path: "/workspace/mockup.html" });
    await openHandoff(ref, entry, ops);
    expect(ops.createAssetUrl).toHaveBeenCalledWith({
      environmentId: ref.environmentId,
      input: {
        resource: {
          _tag: "workspace-file",
          threadId: ref.threadId,
          path: "/workspace/mockup.html",
        },
      },
    });
    expect(panel().activeSurfaceId).toBe("file:mockup.html");
    expect(ops.openPreview).not.toHaveBeenCalled();
  });
  it("renews an expired known browser file in the same tab", async () => {
    const ops = operations();
    const oldUrl = "https://environment.example/api/assets/expired";
    const entry = recordHandoff(ref, { kind: "file", path: "/workspace/mockup.html" });
    applyPreviewServerSnapshot(ref, snapshot(oldUrl));
    rememberHandoffBrowser(ref, "tab", entry.target, oldUrl);
    await openHandoff(ref, entry, ops);
    expect(refresh.request).toHaveBeenCalledWith(
      ref,
      "tab",
      "https://environment.example/api/assets/fresh",
    );
    expect(panel().activeSurfaceId).toBe("browser:tab");
    expect(ops.openPreview).not.toHaveBeenCalled();
    expect(readThreadHandoffs(ref)).toHaveLength(1);
  });
  it.each(["/workspace/report.html", "/tmp/report.pdf"])(
    "renews conversation access to %s on the destination environment",
    async (path) => {
      filesystem.readScope.mockReturnValue(false);
      const destinationRef = {
        environmentId: EnvironmentId.make("destination-env"),
        threadId: ThreadId.make("destination-thread"),
      };
      const ops = operations();
      const oldUrl = "https://environment.example/api/assets/expired";
      const entry = recordHandoff(destinationRef, { kind: "file", path });
      applyPreviewServerSnapshot(destinationRef, {
        ...snapshot(oldUrl),
        threadId: destinationRef.threadId,
      });
      rememberHandoffBrowser(destinationRef, "tab", entry.target, oldUrl);

      await openHandoff(destinationRef, entry, ops);
      expect(filesystem.readScope).toHaveBeenCalledExactlyOnceWith(
        destinationRef.environmentId,
        AuthFilesystemReadScope,
      );
      expect(ops.createAssetUrl).toHaveBeenCalledExactlyOnceWith({
        environmentId: destinationRef.environmentId,
        input: {
          resource: {
            _tag: "media-file",
            threadId: destinationRef.threadId,
            path,
            linkedThreadFile: true,
          },
        },
      });
      expect(refresh.request).toHaveBeenCalledExactlyOnceWith(
        destinationRef,
        "tab",
        "https://environment.example/api/assets/fresh",
      );
      expect(handoffBrowserTarget(destinationRef, "tab")).toEqual({
        target: entry.target,
        url: "https://environment.example/api/assets/fresh",
      });
      expect(
        selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, destinationRef)
          .activeSurfaceId,
      ).toBe("browser:tab");
      expect(ops.openPreview).not.toHaveBeenCalled();
      expect(toastManager.add).not.toHaveBeenCalled();
    },
  );
  it("keeps an expired browser capability unused when fresh conversation access is denied", async () => {
    filesystem.readScope.mockReturnValue(false);
    const ops = operations();
    ops.createAssetUrl.mockResolvedValueOnce(
      AsyncResult.failure(Cause.fail(new Error("The file is no longer published"))),
    );
    const path = "/workspace/revoked.html";
    const oldUrl = "https://environment.example/api/assets/expired";
    const entry = recordHandoff(ref, { kind: "file", path });
    applyPreviewServerSnapshot(ref, snapshot(oldUrl));
    rememberHandoffBrowser(ref, "tab", entry.target, oldUrl);

    await openHandoff(ref, entry, ops);
    expect(ops.createAssetUrl).toHaveBeenCalledExactlyOnceWith({
      environmentId: ref.environmentId,
      input: {
        resource: { _tag: "media-file", threadId: ref.threadId, path, linkedThreadFile: true },
      },
    });
    expect(ops.openPreview).not.toHaveBeenCalled();
    expect(refresh.request).not.toHaveBeenCalled();
    expect(panel().surfaces).toEqual([]);
    expect(readThreadHandoffs(ref)).toEqual([entry]);
    expect(handoffBrowserTarget(ref, "tab")).toEqual({ target: entry.target, url: oldUrl });
    expect(toastManager.add).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Unable to open handoff",
        description: "The file is no longer published",
      }),
    );
  });
  it("renews a native browser through the desktop bridge", async () => {
    const ops = operations();
    native.bridge = { navigate: vi.fn(async () => undefined) };
    const oldUrl = "https://environment.example/api/assets/expired";
    const entry = recordHandoff(ref, { kind: "file", path: "/workspace/mockup.html" });
    applyPreviewServerSnapshot(ref, snapshot(oldUrl));
    rememberHandoffBrowser(ref, "tab", entry.target, oldUrl);
    await openHandoff(ref, entry, ops);
    expect(native.bridge.navigate).toHaveBeenCalledWith(
      JSON.stringify([ref.environmentId, ref.threadId, null, "tab"]),
      "https://environment.example/api/assets/fresh",
    );
    expect(panel().activeSurfaceId).toBe("browser:tab");
  });
  it("enriches completed page titles without capturing navigation or changing recency", () => {
    const url = "https://example.com/page";
    const entry = recordHandoff(ref, { kind: "url", url });
    rememberHandoffBrowser(ref, "tab", entry.target, url);
    applyPreviewServerSnapshot(ref, {
      ...snapshot(url),
      navStatus: { _tag: "Loading", url, title: "Previous page" },
    });
    expect(readThreadHandoffs(ref)).toEqual([entry]);
    applyPreviewServerSnapshot(ref, {
      ...snapshot(url),
      navStatus: { _tag: "Success", url, title: "New page" },
    });
    expect(readThreadHandoffs(ref)).toEqual([{ ...entry, title: "New page" }]);
    applyPreviewServerSnapshot(ref, {
      ...snapshot("https://elsewhere.example/"),
      navStatus: { _tag: "Success", url: "https://elsewhere.example/", title: "Other" },
    });
    expect(readThreadHandoffs(ref)).toEqual([{ ...entry, title: "New page" }]);
    applyPreviewServerSnapshot(ref, null);
  });
  it("does not hijack a file browser tab after it navigates away", async () => {
    const ops = operations();
    const entry = recordHandoff(ref, { kind: "file", path: "/workspace/mockup.html" });
    rememberHandoffBrowser(ref, "tab", entry.target, "https://environment.example/api/assets/old");
    applyPreviewServerSnapshot(ref, snapshot("https://elsewhere.example/"));
    await openHandoff(ref, entry, ops);
    expect(panel().activeSurfaceId).toBe("file:mockup.html");
  });
  it("reuses an exact URL tab without making asset requests", async () => {
    const ops = operations();
    const entry = recordHandoff(ref, { kind: "url", url: "http://localhost:8123/page?q=1#x" });
    applyPreviewServerSnapshot(ref, snapshot(entry.target.kind === "url" ? entry.target.url : ""));
    await openHandoff(ref, entry, ops);
    expect(panel().activeSurfaceId).toBe("browser:tab");
    expect(ops.openPreview).not.toHaveBeenCalled();
    expect(ops.createAssetUrl).not.toHaveBeenCalled();
  });
  it("opens and reopens a remote managed app at its loopback origin after its tab disappears", async () => {
    const remote = { ...ref, environmentId: EnvironmentId.make("remote-environment") };
    const ops = operations();
    const url = "http://workstation.example:8123/app/a%2Fb?q=1#section";
    const localUrl = "http://127.0.0.1:8123/app/a%2Fb?q=1#section";
    native.bridge = { navigate: vi.fn(async () => undefined) };
    hosting.prepare.mockResolvedValue({ url, localUrl, managed: true, restored: true });
    let sequence = 0;
    ops.openPreview.mockImplementation(async ({ input }) =>
      AsyncResult.success({
        ...snapshot(input.url ?? "", `managed-${++sequence}`),
        runtime: "server",
        backingPage: "server",
        profileId: input.profileId,
      }),
    );
    const entry = recordHandoff(remote, { kind: "url", url });

    await openHandoff(remote, entry, ops);
    expect(ops.openPreview.mock.calls[0]?.[0]).toMatchObject({
      environmentId: remote.environmentId,
      input: { url: localUrl, runtime: "server", browserHost: "environment" },
    });
    expect(handoffBrowserTarget(remote, "managed-1")?.url).toBe(localUrl);
    // A healthy environment-backed tab matches even though the saved URL uses another host.
    await openHandoff(remote, entry, ops);
    expect(ops.openPreview).toHaveBeenCalledTimes(1);

    applyPreviewServerSnapshot(remote, null);
    await openHandoff(remote, entry, ops);
    expect(ops.openPreview).toHaveBeenCalledTimes(2);
    expect(ops.openPreview.mock.calls[1]?.[0].input).toMatchObject({
      url: localUrl,
      runtime: "server",
      browserHost: "environment",
    });
    expect(native.bridge.navigate).not.toHaveBeenCalled();
    expect(readThreadHandoffs(remote)).toHaveLength(1);
  });
  it("leaves a failed desktop app tab intact and opens its handoff in the owning environment", async () => {
    const remote = { ...ref, environmentId: EnvironmentId.make("remote-environment") };
    const ops = operations();
    const url = "http://workstation.example:8123/app?q=1#section";
    const localUrl = "http://127.0.0.1:8123/app?q=1#section";
    native.bridge = { navigate: vi.fn(async () => undefined) };
    hosting.prepare.mockResolvedValue({ url, localUrl, managed: true, restored: true });
    const entry = recordHandoff(remote, { kind: "url", url });
    const failed: PreviewSessionSnapshot = {
      ...snapshot(url, "desktop-tab"),
      profileId: "default",
      runtime: "server",
      backingPage: "desktop",
      desktopHostId: "local",
      navStatus: { _tag: "LoadFailed", url, title: "", code: -102, description: "Unreachable" },
    };
    applyPreviewServerSnapshot(remote, failed);
    rememberHandoffBrowser(remote, failed.tabId, entry.target, url);
    ops.openPreview.mockImplementation(async ({ input }) =>
      AsyncResult.success({
        ...snapshot(input.url ?? "", "environment-tab"),
        runtime: "server",
        backingPage: "server",
      }),
    );

    await openHandoff(remote, entry, ops);
    expect(ops.openPreview.mock.calls[0]?.[0].input).toMatchObject({
      url: localUrl,
      runtime: "server",
      browserHost: "environment",
    });
    expect(native.bridge.navigate).not.toHaveBeenCalled();
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, remote)
        .activeSurfaceId,
    ).toBe("browser:environment-tab");
    expect(readThreadPreviewState(remote).sessions[failed.tabId]).toEqual(failed);
    await openHandoff(remote, entry, ops);
    expect(ops.openPreview).toHaveBeenCalledTimes(1);
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, remote)
        .activeSurfaceId,
    ).toBe("browser:environment-tab");
  });

  it.each(["server", "desktop"] as const)(
    "restores a local managed handoff in its retained %s tab",
    async (backingPage) => {
      const ops = operations();
      const url = "http://127.0.0.1:8123/app";
      native.bridge = { navigate: vi.fn(async () => undefined) };
      hosting.prepare.mockResolvedValue({
        url,
        localUrl: url,
        managed: true,
        restored: true,
        restarted: true,
      });
      const entry = recordHandoff(ref, { kind: "url", url });
      applyPreviewServerSnapshot(ref, {
        ...snapshot(url),
        profileId: "default",
        runtime: "server",
        backingPage,
        ...(backingPage === "desktop" ? { desktopHostId: "local" } : {}),
      });
      await openHandoff(ref, entry, ops);
      expect(ops.openPreview).not.toHaveBeenCalled();
      expect(panel().activeSurfaceId).toBe("browser:tab");
      if (backingPage === "desktop")
        expect(native.bridge.navigate).toHaveBeenCalledWith(expect.any(String), url);
      else expect(refresh.request).toHaveBeenCalledWith(ref, "tab", url);
    },
  );

  it("keeps a managed handoff in its existing named desktop profile", async () => {
    const ops = operations();
    const url = "http://workstation.example:8123/account";
    native.bridge = { navigate: vi.fn(async () => undefined) };
    hosting.prepare.mockResolvedValue({
      url,
      localUrl: "http://127.0.0.1:8123/account",
      managed: true,
      restored: true,
    });
    const entry = recordHandoff(ref, { kind: "url", url });
    applyPreviewServerSnapshot(ref, {
      ...snapshot(url),
      profileId: "work-account",
      runtime: "server",
      backingPage: "desktop",
      desktopHostId: "local",
    });
    await openHandoff(ref, entry, ops);
    expect(ops.openPreview).not.toHaveBeenCalled();
    expect(native.bridge.navigate).not.toHaveBeenCalled();
    expect(panel().activeSurfaceId).toBe("browser:tab");
  });
  it.each(["url", "file"] as const)(
    "restores an unloaded native %s handoff before navigating the retained tab",
    async (kind) => {
      const ops = operations();
      const url = "http://workstation.example:8123/account";
      let finishRestore!: () => void;
      const restored = new Promise<void>((resolve) => (finishRestore = resolve));
      let restorationAttempted!: () => void;
      const attempted = new Promise<void>((resolve) => (restorationAttempted = resolve));
      native.ensure.mockImplementationOnce(() => {
        restorationAttempted();
        return restored;
      });
      native.bridge = { navigate: vi.fn(async () => restorationAttempted()) };
      hosting.prepare.mockResolvedValue({ url, managed: true, restored: true, restarted: true });
      const entry = recordHandoff(
        ref,
        kind === "url" ? { kind: "url", url } : { kind: "file", path: "/workspace/report.html" },
      );
      const retained: PreviewSessionSnapshot = {
        ...snapshot(url),
        profileId: "work-account",
        runtime: "server",
        backingPage: "desktop",
        desktopHostId: "local",
      };
      applyPreviewServerSnapshot(ref, retained);
      rememberHandoffBrowser(ref, "tab", entry.target, url);
      const opening = openHandoff(ref, entry, ops);
      await attempted;
      expect(native.bridge.navigate).not.toHaveBeenCalled();
      expect(panel().surfaces).toEqual([]);
      finishRestore();
      await opening;
      const destination = kind === "url" ? url : "https://environment.example/api/assets/fresh";
      expect(native.bridge.navigate).toHaveBeenCalledExactlyOnceWith(
        JSON.stringify([ref.environmentId, ref.threadId, null, "tab"]),
        destination,
      );
      expect(readThreadPreviewState(ref).sessions.tab?.profileId).toBe("work-account");
      expect(ops.openPreview).not.toHaveBeenCalled();
      expect(panel().activeSurfaceId).toBe("browser:tab");
      expect(toastManager.add).not.toHaveBeenCalled();
    },
  );
  it("keeps a failed native restoration available for retry without navigating or selecting it", async () => {
    const ops = operations();
    const url = "http://localhost:8123/account";
    native.bridge = { navigate: vi.fn(async () => undefined) };
    native.ensure.mockRejectedValueOnce(new Error("Restoration failed"));
    hosting.prepare.mockResolvedValue({ url, managed: true, restored: true, restarted: true });
    const entry = recordHandoff(ref, { kind: "url", url });
    const retained: PreviewSessionSnapshot = { ...snapshot(url), profileId: "work-account" };
    applyPreviewServerSnapshot(ref, retained);
    await openHandoff(ref, entry, ops);
    expect(native.bridge.navigate).not.toHaveBeenCalled();
    expect(panel().surfaces).toEqual([]);
    expect(readThreadPreviewState(ref).sessions.tab).toEqual(retained);
    expect(readThreadHandoffs(ref)[0]?.sequence).toBe(entry.sequence);
    expect(toastManager.add).toHaveBeenCalledWith(
      expect.objectContaining({ description: "Restoration failed" }),
    );
  });
  it("reopens a healthy managed server form without navigating or creating another tab", async () => {
    const ops = operations();
    const authoredUrl = "http://localhost:8123/form";
    const destinationUrl = "http://environment.example:8123/form";
    native.bridge = { navigate: vi.fn(async () => undefined) };
    hosting.prepare.mockResolvedValue({ url: destinationUrl, managed: true, restored: false });
    const entry = recordHandoff(ref, { kind: "url", url: authoredUrl });
    const healthy: PreviewSessionSnapshot = {
      ...snapshot(authoredUrl),
      runtime: "server",
      backingPage: "desktop",
      desktopHostId: "another-desktop",
      navStatus: { _tag: "Success", url: authoredUrl, title: "Unsaved form" },
    };
    applyPreviewServerSnapshot(ref, healthy);
    await openHandoff(ref, entry, ops);
    expect(hosting.prepare).toHaveBeenCalledExactlyOnceWith(ref, authoredUrl, "resource");
    expect(native.bridge.navigate).not.toHaveBeenCalled();
    expect(ops.openPreview).not.toHaveBeenCalled();
    expect(refresh.request).not.toHaveBeenCalled();
    expect(panel().activeSurfaceId).toBe("browser:tab");
    expect(panel().surfaces).toHaveLength(1);
    expect(handoffBrowserTarget(ref, "tab")?.url).toBe(authoredUrl);
  });
  it.each(["restarted", "failed"])(
    "queues a %s remote server handoff for its existing viewer without a duplicate tab",
    async (reason) => {
      const ops = operations();
      const authoredUrl = "http://localhost:8123/form";
      const destinationUrl = "http://environment.example:8123/form";
      native.bridge = { navigate: vi.fn(async () => undefined) };
      hosting.prepare.mockResolvedValue({
        url: destinationUrl,
        managed: true,
        restored: true,
        ...(reason === "restarted" ? { restarted: true } : {}),
      });
      const entry = recordHandoff(ref, { kind: "url", url: authoredUrl });
      applyPreviewServerSnapshot(ref, {
        ...snapshot(authoredUrl),
        runtime: "server",
        backingPage: "desktop",
        desktopHostId: "another-desktop",
        navStatus:
          reason === "restarted"
            ? { _tag: "Success", url: authoredUrl, title: "Cached form" }
            : {
                _tag: "LoadFailed",
                url: authoredUrl,
                title: "",
                code: -102,
                description: "Server stopped",
              },
      });
      await openHandoff(ref, entry, ops);
      expect(hosting.prepare).toHaveBeenCalledExactlyOnceWith(ref, authoredUrl, "resource");
      expect(refresh.request).toHaveBeenCalledExactlyOnceWith(ref, "tab", authoredUrl);
      expect(native.bridge.navigate).not.toHaveBeenCalled();
      expect(ops.openPreview).not.toHaveBeenCalled();
      expect(panel().activeSurfaceId).toBe("browser:tab");
      expect(panel().surfaces).toHaveLength(1);
      expect(readThreadHandoffs(ref)).toHaveLength(1);
    },
  );
  it("retries a server tab rendered by this desktop through its native bridge", async () => {
    const ops = operations();
    const url = "http://localhost:8123/form";
    native.bridge = { navigate: vi.fn(async () => undefined) };
    const entry = recordHandoff(ref, { kind: "url", url });
    applyPreviewServerSnapshot(ref, {
      ...snapshot(url),
      runtime: "server",
      backingPage: "desktop",
      desktopHostId: "local",
      navStatus: { _tag: "LoadFailed", url, title: "", code: -102, description: "Stopped" },
    });
    await openHandoff(ref, entry, ops);
    expect(native.bridge.navigate).toHaveBeenCalledExactlyOnceWith(
      JSON.stringify([ref.environmentId, ref.threadId, null, "tab"]),
      url,
    );
    expect(refresh.request).not.toHaveBeenCalled();
    expect(ops.openPreview).not.toHaveBeenCalled();
  });
  it.each(["server", undefined] as const)(
    "keeps a failed handoff on its streamed channel with backing page %s",
    async (backingPage) => {
      const ops = operations();
      const url = "http://localhost:8123/form";
      native.bridge = { navigate: vi.fn(async () => undefined) };
      const entry = recordHandoff(ref, { kind: "url", url });
      applyPreviewServerSnapshot(ref, {
        ...snapshot(url),
        runtime: "server",
        ...(backingPage === undefined ? {} : { backingPage }),
        desktopHostId: "local",
        navStatus: { _tag: "LoadFailed", url, title: "", code: -102, description: "Stopped" },
      });
      await openHandoff(ref, entry, ops);
      expect(refresh.request).toHaveBeenCalledExactlyOnceWith(ref, "tab", url);
      expect(native.bridge.navigate).not.toHaveBeenCalled();
      expect(ops.openPreview).not.toHaveBeenCalled();
      expect(panel().activeSurfaceId).toBe("browser:tab");
      expect(panel().surfaces).toHaveLength(1);
    },
  );
  it("reuses and titles an origin URL normalized by the browser", async () => {
    const ops = operations();
    const entry = recordHandoff(ref, { kind: "url", url: "https://example.com" });
    rememberHandoffBrowser(ref, "tab", entry.target, "https://example.com");
    applyPreviewServerSnapshot(ref, {
      ...snapshot("https://example.com/"),
      navStatus: { _tag: "Success", url: "https://example.com/", title: "Example" },
    });
    expect(readThreadHandoffs(ref)[0]?.title).toBe("Example");
    await openHandoff(ref, entry, ops);
    expect(panel().activeSurfaceId).toBe("browser:tab");
    expect(ops.openPreview).not.toHaveBeenCalled();
  });
  it("retries a failed URL in its existing tab", async () => {
    const ops = operations();
    const url = "https://example.com/recovered";
    const entry = recordHandoff(ref, { kind: "url", url });
    applyPreviewServerSnapshot(ref, {
      ...snapshot(url),
      navStatus: {
        _tag: "LoadFailed",
        url,
        title: "",
        code: -102,
        description: "Server unavailable",
      },
    });
    await openHandoff(ref, entry, ops);
    expect(refresh.request).toHaveBeenCalledWith(ref, "tab", url);
    expect(panel().activeSurfaceId).toBe("browser:tab");
    expect(ops.openPreview).not.toHaveBeenCalled();
    expect(readThreadHandoffs(ref)).toHaveLength(1);
  });
  it.each(["web", "desktop"])(
    "reopens a recovered remote handoff in the same %s tab",
    async (client) => {
      const ops = operations();
      const authoredUrl = "http://localhost:8123/page?q=1#x";
      const destinationUrl = "http://environment.example:8123/page?q=1#x";
      const recoveredSnapshot = (url: string): PreviewSessionSnapshot => ({
        ...snapshot(url),
        runtime: "server",
        backingPage: client === "desktop" ? "desktop" : "server",
        ...(client === "desktop" ? { desktopHostId: "local" } : {}),
      });
      hosting.prepare.mockResolvedValue({ url: destinationUrl, managed: true, restored: true });
      ops.openPreview.mockImplementation(async ({ input }) =>
        AsyncResult.success(recoveredSnapshot(input.url ?? "")),
      );
      if (client === "desktop") native.bridge = { navigate: vi.fn(async () => undefined) };
      const entry = recordHandoff(ref, { kind: "url", url: authoredUrl });
      await openHandoff(ref, entry, ops);
      expect(ops.openPreview).toHaveBeenCalledTimes(1);
      expect(handoffBrowserTarget(ref, "tab")).toEqual({
        target: entry.target,
        url: client === "desktop" ? destinationUrl : authoredUrl,
      });
      applyPreviewServerSnapshot(ref, {
        ...recoveredSnapshot(destinationUrl),
        navStatus: {
          _tag: "LoadFailed",
          url: destinationUrl,
          title: "",
          code: -102,
          description: "Server stopped",
        },
      });
      await openHandoff(ref, entry, ops);
      expect(hosting.prepare).toHaveBeenCalledTimes(client === "desktop" ? 4 : 3);
      expect(ops.openPreview).toHaveBeenCalledTimes(1);
      expect(panel().activeSurfaceId).toBe("browser:tab");
      expect(panel().surfaces).toHaveLength(1);
      if (client === "desktop") {
        expect(ops.openPreview).toHaveBeenCalledWith(
          expect.objectContaining({
            input: expect.objectContaining({ runtime: "server", desktopHostId: "local" }),
          }),
        );
        expect(native.bridge?.navigate).toHaveBeenCalledWith(
          JSON.stringify([ref.environmentId, ref.threadId, null, "tab"]),
          destinationUrl,
        );
        expect(refresh.request).not.toHaveBeenCalled();
      } else {
        expect(refresh.request).toHaveBeenCalledExactlyOnceWith(ref, "tab", authoredUrl);
      }
      expect(readThreadHandoffs(ref)).toHaveLength(1);
      expect(readThreadHandoffs(ref)[0]?.target).toEqual(entry.target);
    },
  );
  it("matches a remote destination before looking for its existing tab", async () => {
    const ops = operations();
    const destinationUrl = "http://environment.example:8123/page";
    hosting.prepare.mockResolvedValue({ url: destinationUrl, managed: true, restored: true });
    const entry = recordHandoff(ref, { kind: "url", url: "http://localhost:8123/page" });
    // An older tab can lack provenance or have the original authored URL as its binding.
    applyPreviewServerSnapshot(ref, snapshot(destinationUrl));
    rememberHandoffBrowser(ref, "tab", entry.target, "http://localhost:8123/page");
    await openHandoff(ref, entry, ops);
    expect(ops.openPreview).not.toHaveBeenCalled();
    expect(handoffBrowserTarget(ref, "tab")?.url).toBe(destinationUrl);
    expect(panel().activeSurfaceId).toBe("browser:tab");
  });
  it("does not hijack a remote handoff tab that navigated away during recovery", async () => {
    const ops = operations();
    const destinationUrl = "http://environment.example:8123/page";
    let completeRecovery!: (value: { url: string; managed: boolean; restored: boolean }) => void;
    hosting.prepare.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          completeRecovery = resolve;
        }),
    );
    const entry = recordHandoff(ref, { kind: "url", url: "http://localhost:8123/page" });
    applyPreviewServerSnapshot(ref, snapshot(destinationUrl));
    rememberHandoffBrowser(ref, "tab", entry.target, destinationUrl);
    const opening = openHandoff(ref, entry, ops);
    applyPreviewServerSnapshot(ref, snapshot("https://elsewhere.example/"));
    completeRecovery({ url: destinationUrl, managed: true, restored: true });
    await opening;
    expect(ops.openPreview).toHaveBeenCalledTimes(1);
  });
  it("preserves a newer native navigation while handoff navigation access is prepared", async () => {
    const ops = operations();
    native.bridge = { navigate: vi.fn(async () => undefined) };
    const url = "http://localhost:8123/form";
    let resolveNavigation!: (value: PreparedHostedPreview) => void;
    const navigation = new Promise<PreparedHostedPreview>((resolve) => {
      resolveNavigation = resolve;
    });
    let navigationStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      navigationStarted = resolve;
    });
    hosting.prepare
      .mockResolvedValueOnce({ url, managed: true, restored: true, restarted: true })
      .mockImplementationOnce(() => {
        navigationStarted();
        return navigation;
      });
    const entry = recordHandoff(ref, { kind: "url", url });
    applyPreviewServerSnapshot(ref, snapshot(url));
    const opening = openHandoff(ref, entry, ops);
    await started;
    applyPreviewServerSnapshot(ref, snapshot("https://elsewhere.example/"));
    resolveNavigation({ url, managed: true, restored: true });
    await opening;
    expect(native.bridge.navigate).not.toHaveBeenCalled();
    expect(ops.openPreview).not.toHaveBeenCalled();
    expect(refresh.request).not.toHaveBeenCalled();
    expect(panel().surfaces).toEqual([]);
    expect(readThreadHandoffs(ref)[0]?.sequence).toBe(entry.sequence);
  });
  it("does not open or navigate a handoff when its prepared destination exceeds the limit", async () => {
    const ops = operations();
    const entry = recordHandoff(ref, { kind: "url", url: "http://localhost:8123/long" });
    hosting.prepare.mockRejectedValue(new HostedPreviewUrlTooLongError());
    await openHandoff(ref, entry, ops);
    expect(ops.openPreview).not.toHaveBeenCalled();
    expect(panel().surfaces).toEqual([]);
    expect(readThreadHandoffs(ref)).toEqual([entry]);
  });
  it("opens unknown URLs unchanged without inferring an asset identity", async () => {
    const ops = operations();
    const entry = recordHandoff(ref, {
      kind: "url",
      url: "https://environment.example/api/assets/unknown?x=1",
    });
    await openHandoff(ref, entry, ops);
    expect(ops.openPreview.mock.calls[0]?.[0]).toMatchObject({
      input: { url: "https://environment.example/api/assets/unknown?x=1" },
    });
    expect(ops.createAssetUrl).not.toHaveBeenCalled();
  });
  it("retains PR pane routing", async () => {
    const ops = operations();
    const entry = recordHandoff(ref, {
      kind: "pull-request",
      projectId: "project",
      repository: "org/repo",
      number: 12,
    });
    await openHandoff(ref, entry, ops);
    expect(panel().surfaces[0]).toMatchObject({
      kind: "pull-request",
      repository: "org/repo",
      number: 12,
    });
    expect(ops.openPreview).not.toHaveBeenCalled();
  });
  it.each([true, false])(
    "opens attachments by identity with filesystem access %s",
    async (canReadFiles) => {
      filesystem.readScope.mockReturnValue(canReadFiles);
      const ops = operations();
      const attachment = {
        id: "attachment",
        name: "report.pdf",
        mimeType: "application/pdf",
        sizeBytes: 100,
        type: "file",
      } as ChatFileAttachment;
      const entry = recordHandoff(ref, { kind: "attachment", attachment });
      await openHandoff(ref, entry, ops);
      expect(panel().surfaces[0]).toMatchObject({ kind: "file", attachment });
      expect(ops.createAssetUrl.mock.calls[0]?.[0]).toMatchObject({
        input: { resource: { _tag: "attachment", attachmentId: "attachment" } },
      });
    },
  );
  it("keeps missing files available for retry without moving recency", async () => {
    const ops = {
      ...operations(),
      createAssetUrl: vi.fn<Operations["createAssetUrl"]>(async () =>
        AsyncResult.failure(Cause.fail(new Error("File not found"))),
      ),
    };
    const entry = recordHandoff(ref, { kind: "file", path: "/workspace/missing.html" });
    await openHandoff(ref, entry, ops);
    expect(panel().surfaces).toEqual([]);
    expect(readThreadHandoffs(ref)).toEqual([entry]);
    expect(ops.openPreview).not.toHaveBeenCalled();
  });
});
