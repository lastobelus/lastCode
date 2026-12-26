import { describe, expect, it, vi } from "vite-plus/test";
import {
  resolveThreadFeedFileLink,
  resolvedFileChipClipboardPath,
} from "./threadFeedFileLinkResolution";

function fixture() {
  const roots = new Map<string, string[]>();
  const controller = new AbortController();
  const metadata = new Map<string, { kind: string } | null>();
  const searchRoot = vi.fn(async (root: string) => ({
    root,
    entries: (roots.get(root) ?? []).map((path) => ({ path, kind: "file" as const })),
  }));
  const metadataOf = vi.fn(async (path: string) => metadata.get(path));
  const otherProjectRoots = vi.fn(() => ["/other"]);
  const agentRoots = vi.fn(() => ["/agent", "/earlier"]);
  const delegateRoots = vi.fn(() => ["/delegate"]);
  const input = {
    workspaceRoot: "/repo",
    linkPath: "story.ts",
    path: "/repo/story.ts",
    signal: controller.signal,
    hasReadScope: () => true,
    lookup: { searchRoot, metadataOf, otherProjectRoots, agentRoots, delegateRoots },
  };
  return { roots, metadata, controller, input };
}

describe("feed file links", () => {
  it("keeps exact links and inaccessible workspaces out of the search", async () => {
    const { input } = fixture();
    expect(await resolveThreadFeedFileLink({ ...input, linkPath: "./story.ts" })).toBe("story.ts");
    expect(await resolveThreadFeedFileLink({ ...input, hasReadScope: () => false })).toBe(
      "story.ts",
    );
    expect(input.lookup.searchRoot).not.toHaveBeenCalled();
  });

  it("looks for an explicit ./ path in agent checkouts without searching by basename", async () => {
    const { input, metadata } = fixture();
    metadata.set("/repo/story.ts", null);
    metadata.set("/delegate/story.ts", { kind: "file" });
    const exact = { ...input, linkPath: "./story.ts" };
    expect(await resolveThreadFeedFileLink(exact)).toBe("/delegate/story.ts");
    expect(input.lookup.searchRoot).not.toHaveBeenCalled();
    input.lookup.delegateRoots.mockClear();
    metadata.set("/agent/story.ts", { kind: "file" });
    expect(await resolveThreadFeedFileLink(exact)).toBe("/agent/story.ts");
    expect(input.lookup.delegateRoots).not.toHaveBeenCalled();
  });

  it("takes a unique basename match in the thread's workspace before consulting other roots", async () => {
    const { input, roots, metadata } = fixture();
    roots.set("/repo", ["src/story.ts"]);
    metadata.set("/repo/story.ts", null);
    expect(await resolveThreadFeedFileLink(input)).toBe("src/story.ts");
    expect(input.lookup.otherProjectRoots).not.toHaveBeenCalled();
    expect(input.lookup.agentRoots).not.toHaveBeenCalled();
  });

  it("leaves a thread-local directory in place even when the workspace has a basename match", async () => {
    const { input, roots, metadata } = fixture();
    roots.set("/repo", ["src/story.ts"]);
    metadata.set("/repo/story.ts", { kind: "directory" });
    expect(await resolveThreadFeedFileLink(input)).toBe("story.ts");
  });

  it("uses another project's file only when the original path is confirmed missing", async () => {
    const { input, roots, metadata } = fixture();
    roots.set("/other", ["lib/story.ts"]);
    expect(await resolveThreadFeedFileLink(input)).toBe("story.ts");
    metadata.set("/repo/story.ts", { kind: "file" });
    expect(await resolveThreadFeedFileLink(input)).toBe("story.ts");
    metadata.set("/repo/story.ts", null);
    expect(await resolveThreadFeedFileLink(input)).toBe("/other/lib/story.ts");
  });

  it("uses recent agent working directories and prefers a literal file over a basename search", async () => {
    const { input, roots, metadata } = fixture();
    roots.set("/agent", ["lib/story.ts"]);
    metadata.set("/repo/story.ts", null);
    metadata.set("/earlier/story.ts", { kind: "file" });
    expect(await resolveThreadFeedFileLink(input)).toBe("/earlier/story.ts");
    metadata.delete("/earlier/story.ts");
    expect(await resolveThreadFeedFileLink(input)).toBe("/agent/lib/story.ts");
  });

  it("skips agent and metadata lookup after cancellation", async () => {
    const { input, controller } = fixture();
    input.lookup.searchRoot.mockImplementationOnce(async (root) => {
      controller.abort();
      return { root, entries: [] };
    });
    expect(await resolveThreadFeedFileLink(input)).toBe("story.ts");
    expect(input.lookup.agentRoots).not.toHaveBeenCalled();
    expect(input.lookup.metadataOf).not.toHaveBeenCalled();
  });

  it("falls back to the authored relative path if the search rejects", async () => {
    const { input } = fixture();
    input.lookup.searchRoot.mockRejectedValueOnce(new Error("search failed"));
    expect(await resolveThreadFeedFileLink(input)).toBe("story.ts");
  });

  it("copies the resolved path and preserves the available relative option", () => {
    const target = { fullPath: "/repo/story.ts", relativePath: "story.ts" };
    expect(resolvedFileChipClipboardPath(target, "/repo", "src/story.ts", "copy-full-path")).toBe(
      "/repo/src/story.ts",
    );
    expect(
      resolvedFileChipClipboardPath(target, "/repo", "src/story.ts", "copy-relative-path"),
    ).toBe("src/story.ts");
    expect(
      resolvedFileChipClipboardPath(target, "/repo", "/other/story.ts", "copy-relative-path"),
    ).toBe("story.ts");
  });
});
