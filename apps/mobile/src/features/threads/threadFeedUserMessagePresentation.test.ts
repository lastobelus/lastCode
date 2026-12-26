import { CommandId, EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { resolveUserMessagePresentation } from "@t3tools/client-runtime/user-message";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { appendPendingThreadMessages } from "./pending-thread-feed";
import { isFreshTimestamp, userMessageAttachments } from "./threadFeedUserMessagePresentation";

function pendingPhoto() {
  const row = appendPendingThreadMessages(
    [],
    [],
    [
      {
        environmentId: EnvironmentId.make("environment"),
        threadId: ThreadId.make("thread"),
        messageId: MessageId.make("message"),
        commandId: CommandId.make("command"),
        text: "",
        createdAt: "2025-01-01T00:00:00Z",
        attachments: [
          {
            id: "photo",
            type: "image",
            name: "photo.png",
            mimeType: "image/png",
            sizeBytes: 24,
            previewUri: "file:///photo.png",
          },
        ],
      },
    ],
  )[0];
  if (row?.type !== "message") throw new Error("Expected a pending message");
  return row;
}

describe("feed message presentation", () => {
  afterEach(() => vi.useRealTimers());

  it("replays the entrance only during the fresh timestamp window", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2025-01-01T00:00:03Z"));
    expect(isFreshTimestamp("2025-01-01T00:00:00.001Z")).toBe(true);
    expect(isFreshTimestamp("2025-01-01T00:00:00Z")).toBe(false);
    expect(isFreshTimestamp("invalid")).toBe(false);
  });

  it("shows an image-only pending prompt without an empty bubble", () => {
    const row = pendingPhoto();
    const result = userMessageAttachments(row, {
      presentation: resolveUserMessagePresentation(row.message),
      attachments: [],
      incoming: false,
      folded: false,
    });
    expect(result.pendingMedia.map(({ id }) => id)).toEqual(["photo"]);
    expect(result.pendingBubbleAttachments).toEqual([]);
    expect(result.hasBubble).toBe(false);
  });

  it("retains the bubble and inline attachments for incoming and folded prompts", () => {
    const row = pendingPhoto();
    const presentation = resolveUserMessagePresentation(row.message);
    for (const flags of [
      { incoming: true, folded: false },
      { incoming: false, folded: true },
    ]) {
      const result = userMessageAttachments(row, { presentation, attachments: [], ...flags });
      expect(result.pendingMedia).toEqual([]);
      expect(result.pendingBubbleAttachments.map(({ id }) => id)).toEqual(["photo"]);
      expect(result.hasBubble).toBe(true);
    }
  });
});
