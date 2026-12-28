import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";
import { resolveThreadFeedMarkdownEmbed } from "./threadFeedMarkdownEmbed";

const thread = {
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread"),
  workspaceRoot: "/repo",
};

describe("feed markdown embeds", () => {
  it.each([
    ["./video.mp4", "video"],
    ["./audio.mp3", "audio"],
    ["./document.pdf", "link"],
    ["./table.csv", "link"],
    ["./script.ts:10", "link"],
    ["./image.png", "workspace-image"],
    ["javascript:alert(1)", "unavailable"],
  ])("classifies %s as %s", (href, kind) => {
    expect(resolveThreadFeedMarkdownEmbed(href, thread)).toMatchObject({ kind });
  });

  it("keeps the authored source key while normalizing a direct SVG URI", () => {
    const href = "//cdn.example.com/icon.SVG?version=1";
    expect(resolveThreadFeedMarkdownEmbed(href, thread)).toMatchObject({
      kind: "direct",
      uri: "https:" + href,
      sourceKey: href,
      format: "svg",
    });
  });
});
