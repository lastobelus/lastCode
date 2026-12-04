import {
  type OrchestrationV2ProjectedTurnItem,
  ThreadId,
  RuntimeRequestId,
  MessageId,
  RunId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { deriveTimelineEntriesFromVisibleTurnItems, type TimelineEntry } from "../../session-logic";
import { makeStreamingTimelineFixture } from "../../test-fixtures";
import { describe, expect, it } from "vite-plus/test";
import {
  deriveMessagesTimelineRows,
  liveAnswerPreview,
  workEntryDisplayLabel,
  workEntryReadOutput,
} from "./MessagesTimeline.logic";
import {
  completedTurnItemBuilder,
  localTurnItems,
  timelineMessage,
  timelineWork,
  rowsForTurnItems,
} from "./MessagesTimelineTestKit";

function viewedImagesTurn() {
  const threadId = ThreadId.make("viewed-images-thread");
  const runId = RunId.make("viewed-images-run");
  const at = (second: number) =>
    DateTime.makeUnsafe(new Date(Date.UTC(2026, 10, 4, 12, 0, second)).toISOString());
  const base = completedTurnItemBuilder({ threadId, runId, at });
  const read = ({
    id,
    ordinal,
    filePath,
    status = "completed",
  }: {
    id: string;
    ordinal: number;
    filePath: string;
    status?: "completed" | "failed";
  }) => ({
    ...base({ id: id, ordinal: ordinal }),
    status,
    type: "dynamic_tool" as const,
    toolName: "Read",
    // Claude and ACP adapters tag reads of image files even when the read fails.
    ...(filePath.endsWith(".png") ? { viewedImagePath: filePath } : {}),
    input: { file_path: filePath },
    ...(status === "failed" ? { output: "Error: File does not exist." } : {}),
  });
  const items = (settled: boolean) =>
    localTurnItems(threadId, [
      {
        ...base({ id: "prompt", ordinal: 0 }),
        type: "user_message" as const,
        messageId: MessageId.make("prompt"),
        text: "Show me the mockups",
        attachments: [],
        inputIntent: "turn_start" as const,
        createdBy: "user" as const,
        creationSource: "web" as const,
      },
      read({ id: "read-sidebar", ordinal: 1, filePath: "/repo/docs/sidebar.png" }),
      read({ id: "read-notes", ordinal: 2, filePath: "/repo/docs/notes.md" }),
      read({
        id: "read-missing",
        ordinal: 3,
        filePath: "/repo/docs/missing.png",
        status: "failed",
      }),
      read({ id: "read-sidebar-again", ordinal: 4, filePath: "/repo/docs/sidebar.png" }),
      read({ id: "read-topbar", ordinal: 5, filePath: "/repo/docs/topbar.png" }),
      settled
        ? {
            ...base({ id: "answer", ordinal: 6 }),
            type: "assistant_message" as const,
            messageId: MessageId.make("answer"),
            text: "Here are both layouts",
            streaming: false,
          }
        : {
            ...base({ id: "ask-again", ordinal: 6 }),
            status: "waiting" as const,
            completedAt: null,
            type: "user_input_request" as const,
            requestId: RuntimeRequestId.make("layout-question"),
            questions: [],
          },
    ]);
  const viewedImages = (settled: boolean, expandedRunIds?: ReadonlySet<RunId>) => {
    const rows = rowsForTurnItems({
      runId,
      visibleTurnItems: items(settled),
      startedAt: DateTime.formatIso(at(0)),
      completedAt: settled ? DateTime.formatIso(at(5)) : null,
      expandedRunIds,
    });
    return rows.flatMap((row, index) =>
      row.kind === "viewed-images"
        ? [{ after: rows[index - 1]?.kind, paths: row.images.map(({ path }) => path) }]
        : [],
    );
  };
  return { runId, viewedImages };
}

describe("deriveMessagesTimelineRows", () => {
  it("recovers the failed Sky call stored as a generic js integration", () => {
    const fixture = makeStreamingTimelineFixture();
    const source = fixture.visibleTurnItems.find((row) => row.item.type === "dynamic_tool")!;
    if (source.item.type !== "dynamic_tool") throw new Error("Expected tool fixture");
    const item = {
      ...source.item,
      type: "dynamic_tool" as const,
      status: "failed" as const,
      title: "js",
      toolName: "node_repl.js",
      toolSource: { key: "mcp:node_repl", name: "node repl", kind: "integration" as const },
      input: {
        title: "Restrict the breakpoint to Git actions",
        code: "await sky.type_text({app:'T3 Code (Nightly)',text:'debug(ga.run)'});",
      },
    };
    const entries = deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: [{ ...source, item }],
      optimisticMessages: [],
    });
    const entry = entries.find((row) => row.kind === "work");
    expect(entry?.kind === "work" && workEntryDisplayLabel(entry.entry, undefined)).toBe(
      "Restrict the breakpoint to Git actions",
    );
    expect(entry?.kind === "work" && entry.entry).toMatchObject({
      toolSurface: "computer",
      toolSource: { key: "computer-use", kind: "computer" },
    });
  });

  it("shows images the agent viewed outside their collapsed tool group", () => {
    const { runId, viewedImages } = viewedImagesTurn();
    const paths = ["/repo/docs/sidebar.png", "/repo/docs/topbar.png"];

    expect(viewedImages(false)).toEqual([{ after: "work-live", paths }]);
    // A settled turn's fold keeps hiding its work, images included, until it is opened.
    expect(viewedImages(true)).toEqual([]);
    expect(viewedImages(true, new Set([runId]))).toEqual([{ after: "work-toggle", paths }]);
  });

  it.each([
    ["the later success is hidden", ["failed", "completed", "info"], false],
    ["the later success is visible", ["failed", "info", "completed"], false],
    ["an error-toned entry recovers", ["error", "info", "completed"], false],
    ["the final failure is hidden", ["completed", "failed", "info"], true],
    ["the final failure is visible", ["failed", "info", "failed"], true],
    ["the only failure is visible", ["completed", "info", "failed"], true],
  ] as const)(
    "uses the final tool call for mixed work groups when %s",
    (_, statuses, hasFailure) => {
      const timelineEntries = statuses.map((status, index) => {
        const id = `work-${index}`;
        const createdAt = `2026-01-01T00:00:0${index}Z`;

        return {
          id: `work-entry-${index}`,
          kind: "work" as const,
          createdAt,
          entry:
            status === "info"
              ? { id, createdAt, label: "Status updated", tone: "info" as const }
              : status === "error"
                ? { id, createdAt, label: "Command failed", tone: "error" as const }
                : {
                    id,
                    createdAt,
                    label: "Ran command",
                    tone: "tool" as const,
                    toolLifecycleStatus: status,
                  },
        };
      });

      const rows = deriveMessagesTimelineRows({
        timelineEntries,
        isWorking: false,
        activeTurnStartedAt: null,
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });

      expect(rows.find((row) => row.kind === "work-toggle")).toMatchObject({
        hiddenCount: statuses.some((status) => status === "error") ? 2 : 3,
        summary: statuses.some((status) => status === "error")
          ? "Received 1 update and used 1 tool"
          : "Used 2 tools and received 1 update",
        hasFailure,
      });
      if (statuses.some((status) => status === "error")) {
        expect(rows[0]).toMatchObject({
          kind: "work",
          groupedEntries: [{ tone: "error", label: "Command failed" }],
        });
      }
    },
  );
});

it("shows a lone read relative to the workspace", () => {
  const rows = deriveMessagesTimelineRows({
    timelineEntries: [
      {
        id: "read-entry",
        kind: "work",
        createdAt: "2026-01-01T00:00:01Z",
        entry: {
          id: "read",
          createdAt: "2026-01-01T00:00:01Z",
          label: "Read /repo/package.json",
          tone: "tool",
          itemType: "dynamic_tool",
          toolTitle: "Read",
          toolData: { toolName: "Read", input: { path: "/repo/package.json" } },
          toolLifecycleStatus: "completed",
        },
      },
    ],
    isWorking: false,
    turnDiffSummaries: [],
    supportsConversationRollback: false,
  });
  const row = rows.find((candidate) => candidate.kind === "work");
  expect(
    row?.kind === "work" &&
      (row.displayLabel ?? workEntryDisplayLabel(row.groupedEntries[0]!, "/repo")),
  ).toBe("Read repo/package.json");
});

describe("workEntryReadOutput", () => {
  it("joins relative paths to the workspace root but keeps home paths as written", () => {
    expect(
      workEntryReadOutput(
        { changedFiles: ["src/app.ts", "~/.claude/CLAUDE.md", "~\\.gitconfig"] },
        "/workspace/t3code",
      ),
    ).toBe("/workspace/t3code/src/app.ts\n~/.claude/CLAUDE.md\n~/.gitconfig");
  });
});

function toolVisibilityTurn() {
  const runId = RunId.make("turn-1");
  const at = (second: number) => `2026-01-01T00:00:${String(second).padStart(2, "0")}Z`;
  const message = ({
    id,
    role,
    second,
    inputIntent,
  }: {
    id: string;
    role: "user" | "assistant";
    second: number;
    inputIntent?: "steer";
  }) =>
    timelineMessage({
      id,
      role,
      createdAt: at(second),
      runId: role === "user" ? null : runId,
      ...(inputIntent ? { inputIntent } : {}),
    });
  const command = ({
    id,
    status,
    second,
  }: {
    id: string;
    status: "completed" | "failed";
    second: number;
  }) =>
    timelineWork({
      id,
      createdAt: at(second),
      runId,
      label: "Ran command",
      tone: "tool",
      itemType: "command_execution",
      toolLifecycleStatus: status,
    });
  const running = { runId, status: "running" as const, startedAt: at(0), completedAt: null };
  const ended = { ...running, turnEnded: true };
  const rows = (
    timelineEntries: ReadonlyArray<TimelineEntry>,
    toolCallVisibility: "showAll" | "hideSuccessful" | "hideAll" | "zen",
    latestRun?: typeof ended | typeof running,
    expandRun = true,
  ) =>
    deriveMessagesTimelineRows({
      timelineEntries,
      expandedRunIds: expandRun ? new Set([runId]) : new Set(),
      isWorking: latestRun !== undefined,
      ...(latestRun ? { latestRun } : {}),
      turnDiffSummaries: [],
      supportsConversationRollback: false,
      toolCallVisibility,
    }).map((row) => row.id);

  const retryNotice = timelineWork({
    id: "retry-notice",
    createdAt: at(10),
    runId,
    label: "Scheduled retry",
    tone: "info",
    itemType: "error",
    toolLifecycleStatus: "completed",
    projectedItem: {
      item: {
        type: "error",
        status: "completed",
        failure: { code: "codexModelProviderRateLimited" },
        retry: { attempt: 1, maxAttempts: 5, retryDelayMs: 540_000 },
      },
    } as OrchestrationV2ProjectedTurnItem,
  });
  const wake = timelineWork({
    id: "wake",
    createdAt: at(30),
    runId: RunId.make("wake"),
    label: "Task finished",
    tone: "info",
    itemType: "notification",
  });
  const user = message({ id: "user", role: "user", second: 0 });
  const step = message({ id: "step", role: "assistant", second: 5 });
  const passed = command({ id: "passed", status: "completed", second: 8 });
  const failed = command({ id: "failed", status: "failed", second: 9 });
  const final = message({ id: "final", role: "assistant", second: 20 });
  return {
    running,
    ended,
    user,
    step,
    passed,
    failed,
    final,
    retryNotice,
    wake,
    rows,
    command,
    message,
  };
}

describe("v2 run and attempt history", () => {
  it("hides tool calls or everything but the final answer", () => {
    const {
      running,
      ended,
      user,
      step,
      passed,
      failed,
      final,
      retryNotice,
      wake,
      rows,
      command,
      message,
    } = toolVisibilityTurn();
    const turn = [user, step, passed, failed, final];
    expect(rows(turn, "hideSuccessful")).toEqual([
      "user",
      "turn-fold:turn-1",
      "step",
      "failed",
      "final",
    ]);
    expect(rows([user, failed, final], "hideAll")).toEqual(["user", "final"]);
    expect(rows(turn, "zen")).toEqual(["user", "final"]);
    expect(rows([user, retryNotice, final], "zen")).toEqual(["user", "retry-notice", "final"]);
    const retryTurn = [
      user,
      step,
      passed,
      retryNotice,
      command({ id: "next", status: "completed", second: 11 }),
    ];
    expect(rows(retryTurn, "showAll", running)).toContain("retry-notice");
    expect(rows([...retryTurn, final], "showAll", undefined, false)).toContain("retry-notice");
    const [steer, answer] = [
      message({ id: "steer", role: "user", second: 4, inputIntent: "steer" }),
      message({ id: "answer", role: "assistant", second: 7 }),
    ];
    expect(rows([user, steer, answer, final], "zen")).toEqual(["user", "steer", "answer", "final"]);
    expect(rows([user, steer, step, passed, final], "zen")).toEqual(["user", "steer", "final"]);
    expect(rows([user, steer, answer, step], "zen", running)).toEqual([
      "user",
      "working-indicator-row",
      "steer",
      "answer",
      "live-activity-row",
    ]);
    expect(rows([user, step, passed], "zen", running)).toEqual([
      "user",
      "working-indicator-row",
      "live-activity-row",
    ]);
    expect(liveAnswerPreview([user, step, passed])).toBe("step");
    expect(rows(turn, "zen", ended)).toEqual(["user", "final"]);
    const followUp = message({ id: "follow-up", role: "user", second: 30 });
    expect(rows([...turn, followUp], "zen", ended)).toEqual([
      "user",
      "final",
      "follow-up",
      "working-indicator-row",
    ]);
    expect(rows([user, final, wake], "zen", { ...running, runId: RunId.make("wake") })).toEqual([
      "user",
      "final",
      "wake",
      "working-indicator-row",
      "live-activity-row",
    ]);
  });
});
