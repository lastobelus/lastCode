import { describe, expect, it } from "vite-plus/test";
import {
  EnvironmentId,
  MessageId,
  ThreadId,
  ScheduledTaskId,
} from "@t3tools/contracts/baseSchemas";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import {
  formatComposerContextReference,
  toComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import {
  markdownPlainText,
  resolveTimelineMinimapPreview,
  deriveTimelineMinimapItems,
  timelineMinimapPreviewUsesFullText,
} from "./timelineMinimapItems";
import { resolveIncomingMessagePreview } from "@t3tools/client-runtime/user-message";
import type { MessagesTimelineRow } from "./MessagesTimeline.logic";
import type { ChatMessage } from "../../types";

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
  const plainItem = {
    id: "turn-1",
    messageId: MessageId.make("turn-1"),
    rowIndex: 0,
    isIncoming: false,
    summaryPending: false,
    isSummary: false,
    isShortOriginal: false,
  };

  it("previews a quote, a context chip and a file link in the user's message as their text", () => {
    const quote = serializeAssistantCitation({
      version: 1,
      environmentId: EnvironmentId.make("env-1"),
      threadId: ThreadId.make("thread-1"),
      messageId: MessageId.make("assistant-1"),
      text: "Array[int](0) misses on a cold start.",
      start: 0,
      end: 37,
      prefix: "",
      suffix: "",
      comment: "why *twice*?",
    });
    const file = formatComposerContextReference({
      kind: "file",
      contextId: toComposerContextId("init"),
      label: "__init__.py",
    });
    const preview = resolveTimelineMinimapPreview({
      id: "turn-1",
      messageId: MessageId.make("turn-1"),
      isIncoming: false,
      summaryPending: false,
      isSummary: false,
      isShortOriginal: false,
      rowIndex: 0,
      userText: `${quote}\nWhere do ${file} and [math.ts](src/math.ts) cover this **now**?`,
      assistantText: null,
    });
    expect(preview?.userText).toBe(
      "Array[int](0) misses on a cold start. Comment: why *twice*? Where do __init__.py and math.ts cover this now?",
    );
  });
  it("keeps single tildes as the user message bubble shows them", () => {
    const preview = resolveTimelineMinimapPreview({
      id: "turn-1",
      messageId: MessageId.make("turn-1"),
      isIncoming: false,
      summaryPending: false,
      isSummary: false,
      isShortOriginal: false,
      rowIndex: 0,
      userText: "Deploy takes 2~3 days, review 4~5 days",
      assistantText: null,
    });
    expect(preview?.userText).toBe("Deploy takes 2~3 days, review 4~5 days");
  });
  it("leaves out a GitHub alert marker the message shows as the callout's label", () => {
    const preview = resolveTimelineMinimapPreview({
      ...plainItem,
      userText: "> [!NOTE]\n> Run the tests first.",
      assistantText: "Done.\n\n> [!warning]\n> The cache is cold.\n\n> [!TIP] Keep this.",
    });
    expect(preview?.userText).toBe("Run the tests first.");
    expect(preview?.assistantText).toBe("Done. The cache is cold. [!TIP] Keep this.");
    expect(markdownPlainText("> \\[!NOTE\\]\n> Literal.")).toBe("[!NOTE] Literal.");
  });
  it("runs the text inside inline HTML together, as the reply shows it", () => {
    const preview = resolveTimelineMinimapPreview({
      ...plainItem,
      userText: null,
      assistantText: "Press <kbd><kbd>Ctrl</kbd>+<kbd>C</kbd></kbd>, then <b>`vp test`.</b>",
    });
    expect(preview?.assistantText).toBe("Press Ctrl+C, then vp test.");
  });
  it("previews Codex citations, follow-ups and templates as the chip and label they show", () => {
    const preview = resolveTimelineMinimapPreview({
      ...plainItem,
      userText:
        'Is <div class="x"> in :codex-file-citation{path="/repo/src/app.ts" line_range_start="12"} or `:codex-file-citation{path="/a.ts"}`?',
      assistantText:
        'See :codex-file-citation{path="/repo/src/app.ts" line_range_start="12"} and :codex-followup[**run** `vp test`]{prompt="Run the tests"}.\n\n::artifact-template{skill_name="artifact-template-hello-world" skill_directory="/skills/hello" display_name="Hello World" artifact_kind="document"}',
    });
    expect(preview?.userText).toBe(
      'Is <div class="x"> in app.ts or :codex-file-citation{path="/a.ts"}?',
    );
    expect(preview?.assistantText).toBe(
      "See app.ts and run vp test. Hello World (Document template)",
    );
  });

  it("runs the text inside u, mark and small together, as the reply shows it", () => {
    const preview = resolveTimelineMinimapPreview({
      ...plainItem,
      userText: null,
      assistantText: "<mark>**Note**: run</mark> <u>`vp test`.</u> <small>See *docs*.</small>",
    });
    expect(preview?.assistantText).toBe("Note: run vp test. See docs.");
  });

  it("runs the text inside a details summary together, as the reply shows it", () => {
    const preview = resolveTimelineMinimapPreview({
      ...plainItem,
      userText: null,
      assistantText:
        "<details>\n<summary>Test output (<code>vp test</code>)</summary>\n\nAll 12 tests passed.\n\n</details>",
    });
    expect(preview?.assistantText).toBe("Test output (vp test) All 12 tests passed.");
  });

  it("runs the text inside a definition list's terms and details together", () => {
    const preview = resolveTimelineMinimapPreview({
      ...plainItem,
      userText: null,
      assistantText:
        "<dl>\n<dt><code>--force</code>:</dt>\n<dd>Skips the <b>check</b>.</dd>\n</dl>",
    });
    expect(preview?.assistantText).toBe("--force: Skips the check.");
  });

  it("keeps raised and lowered numbers apart from the digits before them", () => {
    const preview = resolveTimelineMinimapPreview({
      ...plainItem,
      userText: null,
      assistantText: "Capacity is 10<sup>6</sup> rows of H<sub>2</sub>O, decay 10<sup>-3</sup>",
    });
    expect(preview?.assistantText).toBe("Capacity is 10⁶ rows of H₂O, decay 10⁻³");
  });

  it("keeps paragraphs inside a definition's details apart", () => {
    const preview = resolveTimelineMinimapPreview({
      ...plainItem,
      userText: null,
      assistantText: "<dl><dt>Term</dt><dd><p>One.</p><p>Two.</p></dd></dl>",
    });
    expect(preview?.assistantText).toBe("Term One. Two.");
  });

  it("keeps task list markers, as copied text does", () => {
    const preview = resolveTimelineMinimapPreview({
      ...plainItem,
      userText: "- [x] Ship it\n- [ ] Tell people",
      assistantText: "- [x] Tests\n\n- [ ] Docs",
    });
    expect(preview?.userText).toBe("[x] Ship it [ ] Tell people");
    expect(preview?.assistantText).toBe("[x] Tests [ ] Docs");
  });

  it("keeps adjacent badge labels apart, linked or not", () => {
    const preview = resolveTimelineMinimapPreview({
      ...plainItem,
      userText: null,
      assistantText:
        "[![build](https://x/b.svg)](https://x/ci)[![coverage](https://x/c.svg)](https://x/cov)![](https://x/e.svg)![license](https://x/l.svg)",
    });
    expect(preview?.assistantText).toBe("build coverage license");
  });
});
