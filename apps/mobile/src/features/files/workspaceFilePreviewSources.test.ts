import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { workspaceFileKinds } from "./workspaceFileKinds";
import {
  revisionedPreviewUri,
  workspaceMediaActionsSource,
  workspaceVideoPreviewSource,
} from "./workspaceFilePreviewSources";

const environmentId = EnvironmentId.make("env");
const threadId = ThreadId.make("thread");

function target(relativePath: string, overrides: { readonly threadId?: ThreadId | null } = {}) {
  return {
    environmentId,
    threadId: overrides.threadId === undefined ? threadId : overrides.threadId,
    cwd: "/repo",
    relativePath,
    resource: { _tag: "media-file", threadId, path: `/repo/${relativePath}` } as const,
    kinds: workspaceFileKinds(relativePath),
  };
}

describe("workspaceMediaActionsSource", () => {
  it("offers media actions for an image with its MIME type and thread", () => {
    expect(workspaceMediaActionsSource(target("shots/a.png"))).toMatchObject({
      name: "a.png",
      mimeType: "image/png",
      environmentId,
      threadId,
      resource: { _tag: "media-file", path: "/repo/shots/a.png" },
    });
  });

  it("leaves the thread out for a draft", () => {
    const source = workspaceMediaActionsSource(target("clip.mp4", { threadId: null }));
    expect(source).toBeDefined();
    expect(source).not.toHaveProperty("threadId");
  });

  it("offers no media actions for other files or without a resource", () => {
    expect(workspaceMediaActionsSource(target("song.mp3"))).toBeUndefined();
    expect(workspaceMediaActionsSource({ ...target("a.png"), resource: null })).toBeUndefined();
    expect(
      workspaceMediaActionsSource({ ...target("a.png"), environmentId: null }),
    ).toBeUndefined();
  });
});

describe("workspaceVideoPreviewSource", () => {
  it("plays a media file through its asset resource", () => {
    const clip = target("clip.mov");
    const actions = workspaceMediaActionsSource(clip);
    expect(workspaceVideoPreviewSource(clip, actions)).toEqual({
      type: "media",
      environmentId,
      resource: clip.resource,
      name: "clip.mov",
      mimeType: "video/quicktime",
      actionsSource: actions,
    });
  });

  it("needs a media or draft workspace resource", () => {
    const clip = target("clip.mp4");
    expect(
      workspaceVideoPreviewSource(
        { ...clip, resource: { _tag: "workspace-file", threadId, path: "/repo/clip.mp4" } },
        undefined,
      ),
    ).toBeNull();
    expect(workspaceVideoPreviewSource({ ...clip, relativePath: null }, undefined)).toBeNull();
  });
});

describe("revisionedPreviewUri", () => {
  it("keeps the first load's URI unchanged", () => {
    expect(revisionedPreviewUri("https://env.test/a.png", 0)).toBe("https://env.test/a.png");
    expect(revisionedPreviewUri(null, 2)).toBeNull();
  });

  it("appends the revision as a query parameter", () => {
    expect(revisionedPreviewUri("https://env.test/a.png", 2)).toBe(
      "https://env.test/a.png?revision=2",
    );
    expect(revisionedPreviewUri("https://env.test/a.png?t=1", 3)).toBe(
      "https://env.test/a.png?t=1&revision=3",
    );
  });
});
