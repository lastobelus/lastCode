import { describe, expect, it } from "vite-plus/test";

import { workspaceFileKinds } from "./workspaceFileKinds";

describe("workspaceFileKinds", () => {
  it("treats a missing path as plain source", () => {
    expect(workspaceFileKinds(null)).toMatchObject({
      isAssetPreview: false,
      isPreviewOnly: false,
      canPreview: false,
      delimiter: null,
    });
  });

  it.each([
    ["clip.mp4", { isVideo: true, isPreviewOnly: true, isAssetPreview: true }],
    ["song.mp3", { isAudio: true, isPreviewOnly: true, isAssetPreview: true }],
    ["book.epub", { isEpub: true, isPreviewOnly: true, isAssetPreview: true }],
    ["page.html", { isBrowser: true, isPreviewOnly: false, isAssetPreview: true }],
    ["photo #1.png", { isImage: true, isPreviewOnly: false, isAssetPreview: true }],
  ])("previews %s from an asset URL", (path, expected) => {
    expect(workspaceFileKinds(path)).toMatchObject({ ...expected, canPreview: true });
  });

  it.each([
    ["README.markdown", { isMarkdown: true, delimiter: null }],
    ["data.csv", { isMarkdown: false, delimiter: "," }],
    ["data.tsv", { isMarkdown: false, delimiter: "\t" }],
  ])("previews %s from its text", (path, expected) => {
    expect(workspaceFileKinds(path)).toMatchObject({
      ...expected,
      isAssetPreview: false,
      canPreview: true,
    });
  });

  it("has no preview for source code", () => {
    expect(workspaceFileKinds("src/index.ts")).toMatchObject({
      isAssetPreview: false,
      canPreview: false,
      delimiter: null,
    });
  });
});
