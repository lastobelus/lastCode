import { describe, expect, it } from "vite-plus/test";
import { RunId } from "@t3tools/contracts";
import {
  deriveMessagesTimelineRows,
  timelineTurnFoldRunIdsByEntryId,
} from "./MessagesTimeline.logic";
import { timelineMessage, timelineWork } from "./MessagesTimelineTestKit";

function settledTurnWithCommentaryAndWork() {
  return [
    timelineMessage({
      id: "user-entry",
      messageId: "user-1",
      createdAt: "2026-01-01T00:00:00Z",
      role: "user" as const,
      text: "Build it",
      runId: null,
    }),
    timelineMessage({
      id: "assistant-thought-entry",
      messageId: "assistant-thought",
      createdAt: "2026-01-01T00:00:05Z",
      role: "assistant" as const,
      text: "Looking around first.",
      runId: "turn-1" as never,
      updatedAt: "2026-01-01T00:00:06Z",
    }),
    timelineWork({
      id: "work-entry-1",
      entryId: "work-1",
      createdAt: "2026-01-01T00:00:08Z",
      runId: "turn-1" as never,
      label: "Ran command",
      tone: "tool" as const,
    }),
    timelineWork({
      id: "provider-recovered-entry",
      entryId: "provider-recovered",
      createdAt: "2026-01-01T00:00:09Z",
      runId: "turn-1" as never,
      label: "Provider recovered (2/5 retries)",
      tone: "info" as const,
      itemType: "error" as const,
      toolLifecycleStatus: "completed" as const,
    }),
    {
      id: "thread-created-entry",
      kind: "event" as const,
      createdAt: "2026-01-01T00:00:10Z",
      projectedItem: {
        item: {
          type: "thread_created",
        },
      } as never,
    },
    timelineMessage({
      id: "assistant-final-entry",
      messageId: "assistant-final",
      createdAt: "2026-01-01T00:00:20Z",
      role: "assistant" as const,
      text: "Done",
      runId: "turn-1" as never,
      updatedAt: "2026-01-01T00:00:22Z",
    }),
  ];
}

describe("deriveMessagesTimelineRows", () => {
  it("rewinds the first visible run to thread start after a rewind", () => {
    const checkpoint = {
      runId: "turn-1" as never,
      completedAt: "2026-01-01T00:00:30Z",
      assistantMessageId: "assistant-1" as never,
      checkpointTurnCount: 2,
      checkpointRef: "checkpoint-1" as never,
      status: "ready" as const,
      files: [{ path: "src/index.ts", kind: "modified", additions: 3, deletions: 1 }],
    };

    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        timelineMessage({
          id: "user-entry",
          messageId: "user-1",
          createdAt: "2026-01-01T00:00:00Z",
          role: "user",
          text: "Do the thing",
          runId: "turn-1" as never,
          inputIntent: "turn_start",
        }),
        timelineMessage({
          id: "assistant-entry",
          messageId: "assistant-1",
          createdAt: "2026-01-01T00:00:20Z",
          role: "assistant",
          text: "Done",
          runId: "turn-1" as never,
          updatedAt: "2026-01-01T00:00:30Z",
        }),
      ],
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaries: [checkpoint],
      supportsConversationRollback: true,
      threadStartCheckpointAvailable: true,
    });

    const userRow = rows.find(
      (row): row is Extract<(typeof rows)[number], { kind: "message" }> =>
        row.kind === "message" && row.message.role === "user",
    );
    expect(userRow?.revertTurnCount).toBe(0);
  });

  it("folds the first assistant message and settled work before the terminal response", () => {
    const timelineEntries = [
      timelineMessage({
        id: "user-entry",
        messageId: "user-1",
        createdAt: "2026-01-01T00:00:00Z",
        role: "user" as const,
        text: "Build it",
        runId: null,
      }),
      timelineMessage({
        id: "assistant-first-entry",
        messageId: "assistant-first",
        createdAt: "2026-01-01T00:00:05Z",
        role: "assistant" as const,
        text: "Synthetic deployment checklist\n1. Confirm the deployment is ready.",
        runId: "turn-1" as never,
        updatedAt: "2026-01-01T00:00:06Z",
      }),
      timelineWork({
        id: "work-entry-1",
        entryId: "work-1",
        createdAt: "2026-01-01T00:00:08Z",
        runId: "turn-1" as never,
        label: "Ran command",
        tone: "tool" as const,
      }),
      timelineMessage({
        id: "assistant-final-entry",
        messageId: "assistant-final",
        createdAt: "2026-01-01T00:00:20Z",
        role: "assistant" as const,
        text: "Done",
        runId: "turn-1" as never,
        updatedAt: "2026-01-01T00:00:22Z",
      }),
    ];

    const collapsedRows = deriveMessagesTimelineRows({
      timelineEntries,
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    const foldRow = collapsedRows.find(
      (row): row is Extract<(typeof collapsedRows)[number], { kind: "turn-fold" }> =>
        row.kind === "turn-fold",
    );
    expect(foldRow?.runId).toBe("turn-1");
    expect(foldRow?.expanded).toBe(false);
    expect(foldRow?.label).toBe("Worked for 22s");
    expect(collapsedRows.map((row) => row.id)).toEqual([
      "user-entry",
      "turn-fold:turn-1",
      "assistant-final-entry",
    ]);

    const expandedRows = deriveMessagesTimelineRows({
      timelineEntries,
      expandedRunIds: new Set(["turn-1" as never]),
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    expect(expandedRows.map((row) => row.id)).toEqual([
      "user-entry",
      "turn-fold:turn-1",
      "assistant-first-entry",
      "work-entry-1",
      "assistant-final-entry",
    ]);
    expect(
      expandedRows.find((row) => row.kind === "turn-fold" && row.expanded === true),
    ).toBeDefined();
  });

  it.each([1, 2, 3])("folds %i completed activities after the terminal response", (count) => {
    const runId = RunId.make("turn-1");
    const timelineEntries = [
      timelineWork({
        id: "work-entry-before-text",
        entryId: "work-before-text",
        createdAt: "2026-01-01T00:00:01Z",
        runId,
        label: "Status updated",
        tone: "info" as const,
      }),
      timelineMessage({
        id: "assistant-final-entry",
        messageId: "assistant-final",
        createdAt: "2026-01-01T00:00:05Z",
        role: "assistant" as const,
        text: "CI is re-running. Waiting.",
        runId,
        updatedAt: "2026-01-01T00:00:06Z",
      }),
      ...Array.from({ length: count }, (_, index) =>
        timelineWork({
          id: `work-entry-after-text-${index}`,
          entryId: `work-after-text-${index}`,
          createdAt: `2026-01-01T00:00:0${index + 7}Z`,
          runId,
          label: "Ran command",
          tone: "tool" as const,
          itemType: "command_execution" as const,
          toolLifecycleStatus: "completed" as const,
        }),
      ),
    ];

    const input = {
      latestRun: {
        runId,
        status: "completed" as const,
        startedAt: "2026-01-01T00:00:00Z",
        completedAt: "2026-01-01T00:00:10Z",
      },
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    };
    const rows = deriveMessagesTimelineRows({ ...input, timelineEntries });

    expect(rows.map((row) => row.id)).toEqual(["turn-fold:turn-1", "assistant-final-entry"]);
    const expanded = deriveMessagesTimelineRows({
      ...input,
      timelineEntries,
      expandedRunIds: new Set([runId]),
    });
    expect(
      expanded.some(
        (row) =>
          row.id === "work-entry-after-text-0" ||
          (row.kind === "work-toggle" &&
            row.id === "work-toggle:work-entry-after-text-0" &&
            row.hiddenCount === count),
      ),
    ).toBe(true);

    const failedEntries = timelineEntries.map((entry) =>
      entry.kind === "work" && entry.id === "work-entry-after-text-0"
        ? { ...entry, entry: { ...entry.entry, toolLifecycleStatus: "failed" as const } }
        : entry,
    );
    const failedRows = deriveMessagesTimelineRows({ ...input, timelineEntries: failedEntries });
    expect(failedRows.some((row) => row.id === "work-entry-after-text-0")).toBe(true);

    const pendingEntries = timelineEntries.map((entry) =>
      entry.kind === "work" && entry.id === "work-entry-after-text-0"
        ? { ...entry, entry: { ...entry.entry, toolLifecycleStatus: "inProgress" as const } }
        : entry,
    );
    const pendingRows = deriveMessagesTimelineRows({
      ...input,
      timelineEntries: pendingEntries,
      latestRun: { ...input.latestRun, status: "running", completedAt: null },
      isWorking: true,
      activeTurnStartedAt: input.latestRun.startedAt,
    });
    expect(
      pendingRows.some((row) => row.kind === "work-live" && row.entry.id === "work-after-text-0"),
    ).toBe(true);
  });

  it("uses latest-turn timings and the stopped label for an interrupted latest turn", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        timelineWork({
          id: "work-entry-1",
          entryId: "work-1",
          createdAt: "2026-01-01T00:00:05Z",
          runId: "turn-1" as never,
          label: "Ran command",
          tone: "tool" as const,
        }),
      ],
      latestRun: {
        runId: "turn-1" as never,
        status: "interrupted",
        startedAt: "2026-01-01T00:00:00Z",
        completedAt: "2026-01-01T00:00:47Z",
      },
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    expect(rows).toEqual([
      expect.objectContaining({
        kind: "turn-fold",
        runId: "turn-1",
        label: "You stopped after 47s",
        expanded: false,
      }),
    ]);
  });

  it("keeps the previous turn folded while a newly sent message awaits its turn", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        timelineWork({
          id: "work-entry-1",
          entryId: "work-1",
          createdAt: "2026-01-01T00:00:05Z",
          runId: "turn-1" as never,
          label: "Ran command",
          tone: "tool" as const,
        }),
        timelineMessage({
          id: "assistant-final-entry",
          messageId: "assistant-final",
          createdAt: "2026-01-01T00:00:20Z",
          role: "assistant",
          text: "Done",
          runId: "turn-1" as never,
          updatedAt: "2026-01-01T00:00:22Z",
        }),
        timelineMessage({
          id: "user-followup-entry",
          messageId: "user-followup",
          createdAt: "2026-01-01T00:01:00Z",
          role: "user",
          text: "yooo",
          runId: null,
        }),
      ],
      latestRun: {
        runId: "turn-1" as never,
        status: "completed",
        startedAt: "2026-01-01T00:00:00Z",
        completedAt: "2026-01-01T00:00:22Z",
      },
      isWorking: true,
      activeTurnStartedAt: "2026-01-01T00:01:00Z",
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    expect(rows.map((row) => row.id)).toEqual([
      "turn-fold:turn-1",
      "assistant-final-entry",
      "user-followup-entry",
      "working-indicator-row",
      "live-activity-row",
    ]);
    const finalRow = rows.find((row) => row.id === "assistant-final-entry");
    expect(finalRow?.kind === "message" && finalRow.showAssistantMeta).toBe(true);
    expect(rows.at(-1)).toMatchObject({ kind: "thinking" });
  });

  it("keeps imported V1 turns folded once the thread's first V2 run starts", () => {
    const at = (second: number) => `2026-01-01T00:00:${String(second).padStart(2, "0")}Z`;
    const message = (
      id: string,
      role: "user" | "assistant",
      second: number,
      runId: string | null = null,
    ) =>
      timelineMessage({
        id,
        createdAt: at(second),
        role,
        runId: runId as never,
      });
    const rows = (tail: ReadonlyArray<ReturnType<typeof message>>) =>
      deriveMessagesTimelineRows({
        timelineEntries: [
          message("imported-prompt", "user", 0),
          message("imported-update", "assistant", 4),
          timelineWork({
            id: "imported-command",
            createdAt: at(5),
            runId: null,
            label: "Ran git",
            command: "git status",
            requestKind: "command",
            tone: "tool" as const,
            toolLifecycleStatus: "completed" as const,
          }),
          message("imported-answer", "assistant", 8),
          ...tail,
        ],
        latestRun: {
          runId: "run-1" as never,
          status: "running",
          startedAt: at(20),
          completedAt: null,
        },
        isWorking: true,
        activeTurnStartedAt: at(20),
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      }).map((row) =>
        row.kind === "message" ? `${row.message.role}:${row.message.id}` : row.kind,
      );

    expect(rows([message("new-prompt", "user", 20, "run-1")]).slice(0, 4)).toEqual([
      "user:imported-prompt",
      "turn-fold",
      "assistant:imported-answer",
      "user:new-prompt",
    ]);
    const withoutPrompt = rows([]);
    expect(withoutPrompt).toContain("turn-fold");
    expect(withoutPrompt).not.toContain("assistant:imported-update");

    const timelineEntries = [
      message("imported-prompt", "user", 0),
      message("imported-update", "assistant", 4),
      message("imported-answer", "assistant", 8),
    ];
    const foldInput = { timelineEntries, latestRun: null, isWorking: false };
    const foldRunIds = timelineTurnFoldRunIdsByEntryId(foldInput);
    const foldRunId = foldRunIds.get("imported-update") ?? null;
    expect(foldRunId).not.toBeNull();
    const foldRow = deriveMessagesTimelineRows({
      ...foldInput,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    }).find((row) => row.kind === "turn-fold");
    expect(foldRow?.kind === "turn-fold" ? foldRow.runId : null).toBe(foldRunId);
    expect(foldRunIds.get("imported-answer") ?? null).toBeNull();
    const expanded = deriveMessagesTimelineRows({
      ...foldInput,
      expandedRunIds: new Set([foldRunId!]),
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });
    expect(
      expanded.some((row) => row.kind === "message" && row.message.id === "imported-update"),
    ).toBe(true);
  });
});

describe("v2 run and attempt history", () => {
  it("folds settled-turn commentary and work behind a Worked-for row", () => {
    const timelineEntries = settledTurnWithCommentaryAndWork();

    const collapsedRows = deriveMessagesTimelineRows({
      timelineEntries,
      isWorking: false,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    const foldRow = collapsedRows.find(
      (row): row is Extract<(typeof collapsedRows)[number], { kind: "turn-fold" }> =>
        row.kind === "turn-fold",
    );
    expect(foldRow?.runId).toBe("turn-1");
    expect(foldRow?.expanded).toBe(false);
    expect(foldRow?.label).toBe("Worked for 22s");
    expect(collapsedRows.map((row) => row.id)).toEqual([
      "user-entry",
      "turn-fold:turn-1",
      "thread-created-entry",
      "assistant-final-entry",
    ]);

    const expandedRows = deriveMessagesTimelineRows({
      timelineEntries,
      expandedRunIds: new Set(["turn-1" as never]),
      isWorking: false,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    expect(expandedRows.map((row) => row.id)).toEqual([
      "user-entry",
      "turn-fold:turn-1",
      "assistant-thought-entry",
      "work-toggle:work-entry-1",
      "thread-created-entry",
      "assistant-final-entry",
    ]);
    expect(
      expandedRows.find((row) => row.kind === "turn-fold" && row.expanded === true),
    ).toBeDefined();
    const openedActivity = deriveMessagesTimelineRows({
      timelineEntries,
      expandedRunIds: new Set(["turn-1" as never]),
      expandedWorkGroupIds: new Set(["work-group:work-entry-1"]),
      isWorking: false,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });
    const expandedWork = openedActivity.find((row) => row.kind === "work");
    expect(expandedWork?.kind === "work" ? expandedWork.groupedEntries : []).toEqual([
      expect.objectContaining({ id: "work-1" }),
      expect.objectContaining({ id: "provider-recovered" }),
    ]);
  });
});

it.each([true, false])(
  "keeps completed responses folded across notification wakes, working=%s",
  (isWorking) => {
    const time = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
    const work = (id: string, run: string, second: number, notification = false) => ({
      kind: "work" as const,
      id,
      createdAt: time(second),
      entry: {
        id,
        runId: RunId.make(run),
        createdAt: time(second),
        label: id,
        tone: "info" as const,
        ...(notification ? { itemType: "notification" as const } : {}),
      },
    });
    const answer = (id: string, run: string, second: number) =>
      timelineMessage({
        id,
        messageId: id,
        createdAt: time(second),
        role: "assistant" as const,
        text: id,
        runId: RunId.make(run),
      });
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        work("launch-tools", "initial", 1),
        answer("launched", "initial", 5),
        work("notification-a", "wake-a", 20, true),
        work("read-a", "wake-a", 21),
        answer("ack-a", "wake-a", 25),
        work("notification-b", "wake-b", 40, true),
        work("read-b", "wake-b", 41),
        ...(!isWorking ? [answer("ack-b", "wake-b", 45)] : []),
      ],
      latestRun: {
        runId: RunId.make("wake-b"),
        status: isWorking ? "running" : "completed",
        startedAt: time(40),
        completedAt: isWorking ? null : time(45),
      },
      isWorking,
      activeTurnStartedAt: time(40),
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });
    const ids = rows.map((row) => row.id);
    expect(ids).toContain("turn-fold:initial");
    expect(ids).not.toContain("launch-tools");
    expect(ids).toContain("turn-fold:wake-a");
    expect(ids.indexOf("notification-a")).toBeLessThan(ids.indexOf("turn-fold:wake-a"));
    expect(ids.indexOf("turn-fold:wake-a")).toBeLessThan(ids.indexOf("ack-a"));
    const boundary = isWorking ? "working-indicator-row" : "turn-fold:wake-b";
    expect(ids).toContain(boundary);
    expect(ids.indexOf("notification-b")).toBeLessThan(ids.indexOf(boundary));
    if (isWorking) expect(rows.find((row) => row.id === boundary)?.createdAt).toBe(time(40));
  },
);
