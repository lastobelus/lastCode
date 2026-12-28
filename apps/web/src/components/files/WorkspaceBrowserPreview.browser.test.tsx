import { render, type Screen } from "../../../test/render";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ComponentProps } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import type { AssetUrlState } from "~/assets/assetUrls";

import { WorkspaceBrowserPreview } from "./FilePreviewPanel";

const { useAssetUrlState, refresh } = vi.hoisted(() => ({
  useAssetUrlState: vi.fn<typeof import("~/assets/assetUrls").useAssetUrlState>(),
  refresh: vi.fn<() => Promise<string | null>>(),
}));
vi.mock(import("~/assets/assetUrls"), async (original) => ({
  ...(await original()),
  useAssetUrlState,
  useAssetUrlRefresh: () => refresh,
}));

const environmentId = EnvironmentId.make("test-environment");
const props = {
  environmentId,
  threadRef: { environmentId, threadId: ThreadId.make("test-thread") },
  draft: false,
  absolutePath: "/workspace/report.html",
  workspaceRoot: "/workspace",
  title: "report.html",
  workspaceMutationId: null,
};

function preview(overrides: Partial<ComponentProps<typeof WorkspaceBrowserPreview>> = {}) {
  return (
    <WorkspaceBrowserPreview
      key={overrides.absolutePath ?? props.absolutePath}
      {...props}
      {...overrides}
    />
  );
}

function grant(signature: string, options: { readonly waiting?: boolean } = {}): AssetUrlState {
  return {
    _tag: "Success",
    url: `data:text/html,report?signature=${signature}`,
    expiresAt: Number.MAX_SAFE_INTEGER,
    fileRevision: "one",
    ...options,
  };
}

function shownFrame(screen: Screen) {
  return screen.container.querySelector<HTMLIFrameElement>('iframe:not([aria-hidden="true"])');
}

function setup() {
  useAssetUrlState.mockReset().mockReturnValue(grant("original"));
  refresh.mockReset().mockResolvedValue(null);
}

describe("workspace document reading session", () => {
  it("loads a draft document from its workspace before its thread exists on the server", async () => {
    setup();
    useAssetUrlState.mockImplementation((_environmentId, resource) =>
      resource?._tag === "draft-workspace-file" ? grant("draft") : { _tag: "Failure" },
    );

    await using screen = await render(preview({ draft: true }));

    expect(useAssetUrlState).toHaveBeenLastCalledWith(
      environmentId,
      { _tag: "draft-workspace-file", cwd: props.workspaceRoot, path: props.absolutePath },
      null,
    );
    expect(shownFrame(screen)!.src).toContain("signature=draft");
    expect(screen.container.querySelectorAll('[role="alert"]')).toHaveLength(0);
  });

  it("keeps the same mounted document through surrounding thread updates", async () => {
    setup();
    await using screen = await render(preview());
    const frame = shownFrame(screen)!;

    useAssetUrlState.mockReturnValue(grant("renewed"));
    await screen.rerender(
      preview({ workspaceMutationId: "command", threadRef: { ...props.threadRef } }),
    );

    expect(shownFrame(screen)).toBe(frame);
    expect(frame.src).toContain("signature=original");
    expect(refresh).not.toHaveBeenCalled();
  });

  it("keeps the loaded document while disconnected and uses the latest grant on reconnect", async () => {
    setup();
    await using screen = await render(preview());
    const frame = shownFrame(screen)!;
    useAssetUrlState.mockReturnValue({ _tag: "Loading" });
    await screen.rerender(preview());
    expect(shownFrame(screen)).toBe(frame);

    useAssetUrlState.mockReturnValue(grant("recovered"));
    await screen.rerender(preview());
    const recovered = await vi.waitFor(() => {
      const current = shownFrame(screen);
      expect(current).not.toBeNull();
      expect(current).not.toBe(frame);
      return current!;
    });
    expect(recovered.src).toContain("signature=recovered");
    expect(refresh).not.toHaveBeenCalled();
  });

  it("recovers an initially offline document when authorization becomes available", async () => {
    setup();
    useAssetUrlState.mockReturnValue({ _tag: "Failure" });
    await using screen = await render(preview());
    expect(shownFrame(screen)).toBeNull();
    expect(screen.container.querySelector('[role="alert"]')).not.toBeNull();

    useAssetUrlState.mockReturnValue(grant("recovered"));
    await screen.rerender(preview());
    expect(shownFrame(screen)!.src).toContain("signature=recovered");
    expect(screen.container.querySelectorAll('[role="alert"]')).toHaveLength(0);
  });

  it("completes an interrupted explicit reload when the asset query reconnects", async () => {
    setup();
    await using screen = await render(preview());
    const original = shownFrame(screen)!;
    const reload = preview({ refreshRevision: 1 });

    useAssetUrlState.mockReturnValue(grant("original", { waiting: true }));
    await screen.rerender(reload);
    expect(shownFrame(screen)).toBe(original);
    expect(screen.container.querySelectorAll("iframe")).toHaveLength(1);
    expect(useAssetUrlState).toHaveBeenLastCalledWith(
      environmentId,
      expect.anything(),
      "refresh:1",
    );

    useAssetUrlState.mockReturnValue({ _tag: "Loading" });
    await screen.rerender(preview({ refreshRevision: 1 }));
    expect(shownFrame(screen)).toBe(original);
    expect(screen.container.querySelectorAll("iframe")).toHaveLength(1);

    useAssetUrlState.mockReturnValue(grant("recovered"));
    await screen.rerender(preview({ refreshRevision: 1 }));
    const frame = await vi.waitFor(() => {
      const current = shownFrame(screen);
      expect(current).not.toBeNull();
      expect(current).not.toBe(original);
      return current!;
    });
    expect(new URL(frame.src).searchParams.get("signature")).toBe("recovered");
    expect(new URL(frame.src).searchParams.get("preview-revision")).toBe("1");
  });

  it("cache-busts an explicit reload when authorization returns the same URL", async () => {
    setup();
    await using screen = await render(preview());
    const frame = shownFrame(screen)!;

    await screen.rerender(preview({ refreshRevision: 1 }));

    const reloaded = await vi.waitFor(() => {
      const current = shownFrame(screen);
      expect(current).not.toBeNull();
      expect(current).not.toBe(frame);
      return current!;
    });
    expect(new URL(reloaded.src).searchParams.get("signature")).toBe("original");
    expect(new URL(reloaded.src).searchParams.get("preview-revision")).toBe("1");
    expect(useAssetUrlState).toHaveBeenLastCalledWith(
      environmentId,
      expect.anything(),
      "refresh:1",
    );
  });

  it("keeps the readable document on an offline renewal failure and accepts another reload", async () => {
    setup();
    const grants = new Map<string | null, AssetUrlState>([
      [null, grant("original")],
      ["refresh:1", { _tag: "Failure" }],
      ["refresh:2", grant("recovered")],
    ]);
    useAssetUrlState.mockImplementation((_environmentId, _resource, revision) =>
      grants.get(revision ?? null)!,
    );
    await using screen = await render(preview());
    const frame = shownFrame(screen)!;
    await screen.rerender(preview({ refreshRevision: 1 }));
    expect(shownFrame(screen)).toBe(frame);
    expect(screen.container.querySelectorAll("iframe")).toHaveLength(1);
    expect(frame.src).toContain("preview-revision=0");

    await screen.rerender(preview({ refreshRevision: 2 }));
    const recovered = await vi.waitFor(() => {
      const current = shownFrame(screen);
      expect(current).not.toBeNull();
      expect(current).not.toBe(frame);
      return current!;
    });
    expect(recovered.src).toContain("signature=recovered");
    expect(recovered.src).toContain("preview-revision=2");

    grants.set("refresh:1", grant("obsolete"));
    await screen.rerender(preview({ refreshRevision: 2 }));
    expect(shownFrame(screen)).toBe(recovered);
    expect(recovered.src).toContain("signature=recovered");
  });

  it("discards an obsolete authorization when switching document identity", async () => {
    setup();
    let original: AssetUrlState = { _tag: "Loading" };
    const otherPath = "/workspace/other.html";
    useAssetUrlState.mockImplementation((_environmentId, resource) =>
      resource && "path" in resource && resource.path === otherPath
        ? { _tag: "Success", url: "data:text/html,/other.html", expiresAt: Number.MAX_SAFE_INTEGER }
        : original,
    );
    await using screen = await render(preview());
    expect(shownFrame(screen)).toBeNull();

    await screen.rerender(preview({ absolutePath: otherPath }));
    const frame = shownFrame(screen)!;
    original = grant("obsolete");
    await screen.rerender(preview({ absolutePath: otherPath }));
    expect(shownFrame(screen)).toBe(frame);
    expect(frame.src).toContain("/other.html");
  });
});
