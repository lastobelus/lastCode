import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId, MessageId, ScheduledTaskId, ThreadId } from "@t3tools/contracts";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import {
  ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
  formatComposerContextReference,
  toComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import { resolveIncomingMessagePreview } from "@t3tools/client-runtime/user-message";
import type { MessagesTimelineRow } from "./MessagesTimeline.logic";
import {
  deriveTimelineMinimapItems,
  resolveTimelineMinimapPreview,
  timelineMinimapPreviewUsesFullText,
} from "./timelineMinimapItems";
import type { ChatMessage } from "../../types";

describe("deriveTimelineMinimapItems", () => {
  it.each(["", "Ultrathink:\n"])(
    "omits bootstrap text from the minimap label and tooltip (%j)",
    (prefix) => {
      const at = "2026-10-01T00:00:00Z";
      const items = deriveTimelineMinimapItems([
        {
          kind: "message",
          id: "image-only",
          createdAt: at,
          showAssistantMeta: false,
          showAssistantCopyButton: false,
          assistantCopyStreaming: false,
          message: {
            id: MessageId.make("image-only"),
            role: "user",
            text: prefix + ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
            runId: null,
            streaming: false,
            createdAt: at,
            updatedAt: at,
          },
        },
      ]);
      expect(items).toEqual([
        {
          id: "image-only",
          messageId: MessageId.make("image-only"),
          rowIndex: 0,
          userText: "",
          assistantText: null,
          isIncoming: false,
          summaryPending: false,
          isSummary: false,
          isShortOriginal: false,
        },
      ]);
      expect(resolveTimelineMinimapPreview(items[0]!)?.userText).toBeNull();
    },
  );
});
function rows(
  entries: ReadonlyArray<readonly ["user" | "assistant", string]>,
): MessagesTimelineRow[] {
  const messages: ChatMessage[] = entries.map(([role, text], index) => ({
    id: MessageId.make(`message-${index}`),
    role,
    text,
    streaming: false,
    runId: null,
    createdAt: new Date(index * 1000).toISOString(),
    updatedAt: new Date(index * 1000).toISOString(),
  }));
  return messages.map((message) => ({
    kind: "message",
    id: message.id,
    createdAt: message.createdAt,
    message,
    showAssistantMeta: false,
    showAssistantCopyButton: false,
    assistantCopyStreaming: false,
  }));
}

describe("timeline minimap previews", () => {
  it("uses the same complete incoming summary as the bubble without changing turn order", () => {
    const source = rows([
      ["user", '{"request":"Check the current work and continue when ready"}'],
      ["assistant", "All checks passed."],
      ["user", "My next question"],
    ]);
    const incoming = source[0];
    if (incoming?.kind !== "message") throw new Error("Missing incoming row");
    incoming.message = {
      ...incoming.message,
      createdBy: "agent",
      incomingSummary: { status: "ready", text: "Check the current work and continue when ready." },
    };
    const items = deriveTimelineMinimapItems(source);
    expect(items.map((item) => item.isIncoming)).toEqual([true, false]);
    expect(resolveTimelineMinimapPreview(items[0]!)?.userText).toBe(
      resolveIncomingMessagePreview(incoming.message).previewText,
    );
    expect(items[0]?.assistantText).toBe("All checks passed.");
    expect(items[0]?.messageId).toBe(incoming.message.id);
  });

  it("keeps pending automation on its original first line and short incoming text verbatim", () => {
    const source = rows([
      ["user", "Inspect status first.\nContinue with the permitted repairs."],
      ["user", "Already done."],
    ]);
    const pending = source[0];
    const short = source[1];
    if (pending?.kind !== "message" || short?.kind !== "message") throw new Error("Missing rows");
    pending.message = {
      ...pending.message,
      scheduledTaskId: ScheduledTaskId.make("task-example"),
      incomingSummary: { status: "pending" },
    };
    short.message = { ...short.message, createdBy: "agent" };
    const items = deriveTimelineMinimapItems(source);
    expect(resolveTimelineMinimapPreview(items[0]!)?.userText).toBe("Inspect status first.");
    expect(items[0]?.summaryPending).toBe(true);
    expect(resolveTimelineMinimapPreview(items[1]!)?.userText).toBe("Already done.");
  });

  it("keeps unattributed JSON human and uses the first line after a summary failure", () => {
    const source = rows([
      ["user", '{"request":"Human JSON"}'],
      ["user", "First line\nSecond line"],
    ]);
    const failed = source[1];
    if (failed?.kind !== "message") throw new Error("Missing failed row");
    failed.message = {
      ...failed.message,
      createdBy: "agent",
      incomingSummary: { status: "failed" },
    };
    const items = deriveTimelineMinimapItems(source);
    expect(items[0]?.isIncoming).toBe(false);
    expect(items[0]?.userText).toBe('{"request":"Human JSON"}');
    expect(resolveTimelineMinimapPreview(items[1]!)?.userText).toBe("First line");
    expect(items[1]?.summaryPending).toBe(false);
  });

  it("wraps ready summaries and short originals while raw fallback previews stay bounded", () => {
    const raw = JSON.stringify({ request: "Inspect status. ".repeat(40) });
    const source = rows([
      ["user", raw],
      ["user", raw],
      ["user", raw],
      ["user", "Done."],
      ["user", "First line\nLong original continues here."],
    ]);
    const states = [
      undefined,
      { status: "failed" as const },
      { status: "ready" as const, text: "Inspect status and continue authorized work." },
      undefined,
      { status: "pending" as const },
    ];
    for (const [index, row] of source.entries()) {
      if (row.kind !== "message") continue;
      row.message = { ...row.message, createdBy: "agent", incomingSummary: states[index] };
    }
    const items = deriveTimelineMinimapItems(source);
    expect(items.map(timelineMinimapPreviewUsesFullText)).toEqual([
      false,
      false,
      true,
      true,
      false,
    ]);
    expect(items.map((item) => item.isSummary)).toEqual([false, false, true, false, false]);
    expect(items[2]?.userText).toBe("Inspect status and continue authorized work.");
    expect(items[0]?.userText).toBe(raw);
  });
});

describe("resolveTimelineMinimapPreview", () => {
  it("previews a thread autolink as prose, not its URL", () => {
    const preview = resolveTimelineMinimapPreview({
      id: "turn-1",
      messageId: MessageId.make("turn-1"),
      isIncoming: false,
      summaryPending: false,
      isSummary: false,
      isShortOriginal: false,
      rowIndex: 0,
      userText: null,
      assistantText:
        "Started <t3-thread://v2/env-1/thread-1> and [Fix CI](t3-thread://v2/env-1/t2).",
    });
    expect(preview?.assistantText).toBe("Started a thread and Fix CI.");
  });

  it("previews a quote, a context chip and a file link in the user's message as their text", () => {
    const quote = serializeAssistantCitation({
      version: 1,
      environmentId: EnvironmentId.make("env-1"),
      threadId: ThreadId.make("thread-1"),
      messageId: MessageId.make("assistant-1"),
      text: "The cache misses on a cold start.",
      start: 0,
      end: 33,
      prefix: "",
      suffix: "",
    });
    const file = formatComposerContextReference({
      kind: "file",
      contextId: toComposerContextId("readme"),
      label: "README.md",
    });
    const preview = resolveTimelineMinimapPreview({
      id: "turn-1",
      messageId: MessageId.make("turn-1"),
      isIncoming: false,
      summaryPending: false,
      isSummary: false,
      isShortOriginal: false,
      rowIndex: 0,
      userText: `${quote}\nWhere do ${file} and [math.ts](src/math.ts) cover this?`,
      assistantText: null,
    });
    expect(preview?.userText).toBe(
      "The cache misses on a cold start. Where do README.md and math.ts cover this?",
    );
  });

  it("runs a tight list item's inline text together, as in a paragraph", () => {
    const preview = resolveTimelineMinimapPreview({
      id: "turn-1",
      messageId: MessageId.make("turn-1"),
      isIncoming: false,
      summaryPending: false,
      isSummary: false,
      isShortOriginal: false,
      rowIndex: 0,
      userText: null,
      assistantText:
        "Done:\n\n- **Cache**: warm on start.\n- Run `vp test`, then [ship](https://example.com/ship).",
    });
    expect(preview?.assistantText).toBe("Done: Cache: warm on start. Run vp test, then ship.");
    const nested = resolveTimelineMinimapPreview({
      id: "turn-1",
      messageId: MessageId.make("turn-1"),
      isIncoming: false,
      summaryPending: false,
      isSummary: false,
      isShortOriginal: false,
      rowIndex: 0,
      userText: null,
      assistantText: "- **One**\n  - two\n\n  three\n- ```\n  four\n  ```",
    });
    expect(nested?.assistantText).toBe("One two three four");
  });

  it("leaves footnote markers and the footnote list out of the preview", () => {
    const preview = resolveTimelineMinimapPreview({
      id: "turn-1",
      messageId: MessageId.make("turn-1"),
      isIncoming: false,
      summaryPending: false,
      isSummary: false,
      isShortOriginal: false,
      rowIndex: 0,
      userText: null,
      assistantText: "Checked the cache first[^1] and it was stale.\n\n[^1]: Redis TTL is 60s.",
    });
    expect(preview?.assistantText).toBe("Checked the cache first and it was stale.");
  });

  it("does not split a surrogate pair at the preview slice boundary", () => {
    const linkStart = "[Build log](https://example.com/builds/1042/log?sig=";
    const linkEnd = ") ";
    const pad = "a".repeat(1_499 - linkStart.length - linkEnd.length);
    const preview = resolveTimelineMinimapPreview({
      id: "turn-1",
      messageId: MessageId.make("turn-1"),
      isIncoming: false,
      summaryPending: false,
      isSummary: false,
      isShortOriginal: false,
      rowIndex: 0,
      userText: `${linkStart}${pad}${linkEnd}🎉 the release build passed`,
      assistantText: null,
    });
    expect(preview?.userText).toBe("Build log");
  });

  it("keeps angle-bracket text literal in user messages while preserving thread autolinks", () => {
    const preview = resolveTimelineMinimapPreview({
      id: "turn-1",
      messageId: MessageId.make("turn-1"),
      isIncoming: false,
      summaryPending: false,
      isSummary: false,
      isShortOriginal: false,
      rowIndex: 0,
      userText:
        "Fix <Button> focus and Promise<string> handling in <t3-thread://v2/env-1/thread-1>",
      assistantText: null,
    });
    expect(preview?.userText).toBe("Fix <Button> focus and Promise<string> handling in a thread");
  });
});
