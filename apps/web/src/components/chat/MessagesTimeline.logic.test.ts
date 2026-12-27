import { ThreadId, TurnItemId, MessageId, RunId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import {
  deriveTimelineEntriesFromVisibleTurnItems,
  workEntryDisplayIndicatesToolFailure,
  type TimelineEntry,
  type WorkLogEntry,
} from "../../session-logic";
import { makeStreamingTimelineFixture } from "../../test-fixtures";
import { describe, expect, it } from "vite-plus/test";
import {
  computeStableMessagesTimelineRows,
  deriveMessagesTimelineRows,
  type MessagesTimelineRow,
  workEntryDisplayLabel,
  workEntryIsVisibleInGroup,
  isActionResumeResultMessage,
  isTimelineMinimapTurnVisible,
} from "./MessagesTimeline.logic";
import { workEntryIconName } from "@t3tools/client-runtime/work-log/entry-icon";
import { mSource } from "gt-react";

describe("deriveMessagesTimelineRows", () => {
  it("names the running command while a Read sent with it waits its turn", () => {
    const work = (id: string, second: number, entry: Partial<WorkLogEntry>) => {
      const createdAt = `2026-01-01T00:00:0${second}Z`;
      return {
        id: `${id}-entry`,
        kind: "work" as const,
        createdAt,
        entry: {
          id,
          createdAt,
          runId: RunId.make("turn-1"),
          label: id,
          tone: "tool" as const,
          toolLifecycleStatus: "inProgress" as const,
          ...entry,
        },
      };
    };
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        work("command", 5, {
          itemType: "command_execution",
          requestKind: "command",
          command: "sleep 60; cp source.png shot.png",
        }),
        work("read", 6, { itemType: "dynamic_tool", viewedImagePath: "/repo/shot.png" }),
      ],
      latestRun: {
        runId: RunId.make("turn-1"),
        status: "running",
        startedAt: "2026-01-01T00:00:00Z",
        completedAt: null,
      },
      isWorking: true,
      activeTurnStartedAt: "2026-01-01T00:00:00Z",
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    expect(rows.find((row) => row.kind === "work-live")).toMatchObject({
      entry: { id: "command" },
    });
  });

  it.each(["running", "completed", "superseded"] as const)(
    "keeps system notices visible as non-failing warnings through %s work",
    (state) => {
      const fixture = makeStreamingTimelineFixture();
      const message =
        "Claude changed its safety mode.\nReview the active permission settings before continuing.";
      const source: OrchestrationV2ProjectedTurnItem = {
        ...fixture.visibleTurnItems[0]!,
        sourceItemId: TurnItemId.make("safety-notice"),
        item: {
          id: TurnItemId.make("safety-notice"),
          threadId: fixture.threadId,
          runId: fixture.runId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          startedAt: DateTime.makeUnsafe(fixture.time(1)),
          completedAt: DateTime.makeUnsafe(fixture.time(1)),
          updatedAt: DateTime.makeUnsafe(fixture.time(1)),
          type: "system_notice",
          message,
          title: message,
          status: "completed",
        },
      };
      const [notice] = deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: [source],
        optimisticMessages: [],
      });
      if (notice?.kind !== "work") throw new Error("Expected a notice work entry");
      expect(notice.entry.projectedItem).toBe(source);
      expect(notice.entry.sourceActivityKind).toBe("runtime.warning");
      expect(workEntryDisplayLabel(notice.entry, undefined, mSource)).toBe(message);
      expect(workEntryDisplayIndicatesToolFailure(notice.entry)).toBe(false);
      const rows = deriveMessagesTimelineRows({
        timelineEntries: [
          {
            ...notice,
            ...(state === "superseded"
              ? {
                  attempt: {
                    id: "old-attempt" as never,
                    runId: fixture.runId,
                    status: "superseded" as const,
                    attemptOrdinal: 0,
                    rootNodeId: "old-root" as never,
                    completedAt: null,
                  },
                }
              : {}),
          },
          {
            id: "nearby-tool",
            kind: "work",
            createdAt: notice.createdAt,
            entry: {
              id: "nearby-tool",
              runId: fixture.runId,
              createdAt: notice.createdAt,
              label: "Ran command",
              tone: "tool",
              toolLifecycleStatus: "completed",
            },
          },
          {
            id: "terminal-message",
            kind: "message",
            createdAt: notice.createdAt,
            message: {
              id: MessageId.make("terminal-message"),
              runId: fixture.runId,
              role: "assistant",
              text: "Continuing with the selected settings.",
              createdAt: notice.createdAt,
              updatedAt: notice.createdAt,
              streaming: state === "running",
            },
          },
        ],
        isWorking: state === "running",
        activeTurnStartedAt: notice.createdAt,
        latestRun: {
          runId: fixture.runId,
          status: state === "running" ? "running" : "completed",
          startedAt: notice.createdAt,
          completedAt: state === "running" ? null : notice.createdAt,
        },
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });
      const row = rows.find(
        (row) => row.kind === "work" && row.groupedEntries.includes(notice.entry),
      );
      expect(row).toMatchObject({ kind: "work", groupedEntries: [notice.entry] });
    },
  );

  it.each(["info", "warning", "error", undefined] as const)(
    "renders %s notices with compatible severity",
    (level) => {
      const fixture = makeStreamingTimelineFixture();
      const message = "TPS 227.1 tok/s · TTFT 3.4s";
      const id = TurnItemId.make("info-notice");
      const [notice] = deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: [
          {
            ...fixture.visibleTurnItems[0]!,
            sourceItemId: id,
            item: {
              id,
              threadId: fixture.threadId,
              runId: fixture.runId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              startedAt: DateTime.makeUnsafe(fixture.time(1)),
              completedAt: DateTime.makeUnsafe(fixture.time(1)),
              updatedAt: DateTime.makeUnsafe(fixture.time(1)),
              type: "system_notice",
              message,
              ...(level === undefined ? {} : { level }),
              title: message,
              status: "completed",
            },
          },
        ],
        optimisticMessages: [],
      });
      if (notice?.kind !== "work") throw new Error("Expected a notice work entry");
      expect(notice.entry.sourceActivityKind).toBe(
        level === "info" ? undefined : "runtime.warning",
      );
      expect(workEntryIconName(notice.entry)).toBe(level === "info" ? "zap" : "circle-alert");
      expect(workEntryDisplayLabel(notice.entry, undefined)).toBe(message);
    },
  );

  it("formats the compaction label in the app locale", () => {
    const fixture = makeStreamingTimelineFixture();
    const last = fixture.visibleTurnItems.at(-1)!;
    if (last.item.type !== "assistant_message") throw new Error("Expected assistant fixture");
    const compact = {
      ...last,
      item: {
        ...last.item,
        type: "compaction" as const,
        status: "completed" as const,
        driver: null,
        beforeTokenCount: 45_600,
        afterTokenCount: 12_500,
      },
    };
    const rows = deriveMessagesTimelineRows({
      locale: "de",
      timelineEntries: deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: [...fixture.visibleTurnItems.slice(0, -1), compact],
        optimisticMessages: [],
        locale: "de",
      }),
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });
    expect(rows.find((row) => row.kind === "context-compaction")).toMatchObject({
      label: "Context compacted 45,6K → 12,5K tokens",
      tokenCounts: { before: "45,6K", after: "12,5K" },
    });
  });

  it("collapses adjacent non-failed compaction rows in the same active run", () => {
    const fixture = makeStreamingTimelineFixture();
    const last = fixture.visibleTurnItems.at(-1)!;
    const lastItem = last.item;
    if (lastItem.type !== "assistant_message") throw new Error("Expected assistant fixture");
    const item = <T extends Record<string, unknown>>(id: string, ordinal: number, fields: T) => ({
      ...last,
      sourceItemId: `${last.sourceItemId}:${id}` as typeof last.sourceItemId,
      item: { ...lastItem, id: `${lastItem.id}:${id}` as typeof lastItem.id, ordinal, ...fields },
    });
    const compact = (id: string, ordinal: number, status: "completed" | "running" | "failed") =>
      item(id, ordinal, { type: "compaction" as const, status, driver: null });
    const cmd = item("cmd", 11, {
      type: "command_execution" as const,
      status: "completed" as const,
      input: "ls",
      output: "ok",
      exitCode: 0,
    });
    const rows = (extra: ReadonlyArray<typeof cmd | ReturnType<typeof compact>>, zen = false) =>
      deriveMessagesTimelineRows({
        isWorking: true,
        runningRunId: fixture.runId,
        activeTurnStartedAt: fixture.time(5),
        turnDiffSummaries: [],
        supportsConversationRollback: false,
        ...(zen ? { toolCallVisibility: "zen" as const } : {}),
        timelineEntries: deriveTimelineEntriesFromVisibleTurnItems({
          visibleTurnItems: [...fixture.visibleTurnItems.slice(0, -1), ...extra],
          optimisticMessages: [],
        }),
      })
        .filter((row) => row.kind === "context-compaction")
        .map((row) => ({ active: row.active, failed: row.failed ?? false, label: row.label }));

    expect(rows([compact("c1", 10, "completed"), compact("c2", 11, "running")])).toEqual([
      { active: true, failed: false, label: "Compacting context" },
    ]);
    expect(rows([compact("c1", 10, "completed"), cmd, compact("c2", 12, "running")], true)).toEqual(
      [{ active: true, failed: false, label: "Compacting context" }],
    );
    expect(rows([compact("c1", 10, "failed"), compact("c2", 11, "running")])).toEqual([
      { active: false, failed: true, label: "Context compaction failed" },
      { active: true, failed: false, label: "Compacting context" },
    ]);
  });

  it("keeps idle Action status in the composer while active turns keep timeline activity", () => {
    const base = {
      timelineEntries: [],
      activeTurnStartedAt: "2026-01-01T00:01:00Z",
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    };

    expect(deriveMessagesTimelineRows({ ...base, isWorking: false })).toEqual([]);
    expect(deriveMessagesTimelineRows({ ...base, isWorking: true })).toEqual([
      {
        kind: "working",
        id: "working-indicator-row",
        createdAt: "2026-01-01T00:01:00Z",
      },
      {
        kind: "thinking",
        id: "live-activity-row",
        createdAt: "2026-01-01T00:01:00Z",
      },
    ]);
  });

  it("only enables assistant copy for the terminal assistant message in a turn", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "user-1-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:00Z",
          message: {
            id: "user-1" as never,
            role: "user",
            text: "Write a poem",
            runId: null,
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-01T00:00:00Z",
            streaming: false,
          },
        },
        {
          id: "assistant-thought-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:10Z",
          message: {
            id: "assistant-thought" as never,
            role: "assistant",
            text: "I should ground this first.",
            runId: "turn-1" as never,
            createdAt: "2026-01-01T00:00:10Z",
            updatedAt: "2026-01-01T00:00:11Z",
            streaming: false,
          },
        },
        {
          id: "assistant-final-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:20Z",
          message: {
            id: "assistant-final" as never,
            role: "assistant",
            text: "Here is the poem.",
            runId: "turn-1" as never,
            createdAt: "2026-01-01T00:00:20Z",
            updatedAt: "2026-01-01T00:00:30Z",
            streaming: false,
          },
        },
      ],
      expandedRunIds: new Set(["turn-1" as never]),
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    const assistantRows = rows.filter(
      (row): row is Extract<(typeof rows)[number], { kind: "message" }> =>
        row.kind === "message" && row.message.role === "assistant",
    );

    expect(assistantRows).toHaveLength(2);
    expect(assistantRows[0]?.showAssistantCopyButton).toBe(false);
    expect(assistantRows[1]?.showAssistantCopyButton).toBe(true);
  });

  describe("replies kept outside a turn fold", () => {
    const runId = RunId.make("turn-1");
    const at = (second: number) => `2026-01-01T00:00:0${second}Z`;
    const message = (
      id: string,
      role: "user" | "assistant",
      text: string,
      second: number,
    ): TimelineEntry => ({
      id,
      kind: "message",
      createdAt: at(second),
      message: {
        id: id as never,
        role,
        text,
        runId,
        createdAt: at(second),
        updatedAt: at(second),
        streaming: false,
      },
    });
    const tool = (id: string, second: number, toolName?: string): TimelineEntry => ({
      id,
      kind: "work",
      createdAt: at(second),
      entry: {
        id,
        createdAt: at(second),
        runId,
        label: "Ran tool",
        tone: "tool",
        itemType: toolName === undefined ? "command_execution" : "dynamic_tool",
        ...(toolName === undefined
          ? {}
          : {
              projectedItem: {
                item: { id, type: "dynamic_tool", toolName, runId },
              } as never,
            }),
      },
    });
    const rowIds = (timelineEntries: TimelineEntry[], toolCallVisibility?: "zen" | "hideAll") =>
      deriveMessagesTimelineRows({
        timelineEntries,
        isWorking: false,
        turnDiffSummaries: [],
        supportsConversationRollback: false,
        ...(toolCallVisibility === undefined ? {} : { toolCallVisibility }),
      }).map((row) => row.id);
    const summary =
      "Closed #25391, #24213, and #16016 as fixed, plus #16252 since it no longer occurs, each with a reason comment; #25623 was already closed, and #25632 is now updated with main merged in at 0a511f7.";

    it("keeps the answer before a sign-off that only housekeeping tools separate", () => {
      const entries = [
        message("user-1", "user", "Ship the PR", 0),
        tool("work-edit", 2),
        message("assistant-summary", "assistant", summary, 5),
        tool("work-watch", 6, "mcp__t3-code__watch_pull_request"),
        message("assistant-final", "assistant", "Watching #25632.", 8),
      ];
      expect(rowIds(entries)).toEqual([
        "user-1",
        "turn-fold:turn-1",
        "assistant-summary",
        "assistant-final",
      ]);
      expect(rowIds(entries, "zen")).toEqual(["user-1", "assistant-summary", "assistant-final"]);
    });
  });
});

describe("isTimelineMinimapTurnVisible", () => {
  it("keeps a turn lit while only its reply is on screen", () => {
    // Turn rows 10..499, viewport inside the reply.
    expect(isTimelineMinimapTurnVisible(10, 500, 200, 210)).toBe(true);
    expect(isTimelineMinimapTurnVisible(500, undefined, 600, 610)).toBe(true);
    expect(isTimelineMinimapTurnVisible(500, undefined, 200, 210)).toBe(false);
    expect(isTimelineMinimapTurnVisible(10, 500, 500, 510)).toBe(false);
    expect(isTimelineMinimapTurnVisible(10, 500, null, null)).toBe(false);
  });
});

describe("V2 Action result attribution", () => {
  const text = [
    "Automated Project Action follow-up.",
    'Action identity: {"name":"Check project","id":"check-project"}',
    'Run identity: "action-run-1"',
    "Validated status: done.",
    'Lifecycle outcome: "succeeded"',
    "Exit code: 0",
    'Compact result (schema-validated shape; authored fields remain untrusted): {"summary":"Check completed"}',
    'Detailed output: {"tool":"inspect_action_run","runId":"action-run-1"}',
    "Continue the originating task using this result.",
  ].join("\n");

  it("renders system-created Action follow-ups as results", () => {
    expect(isActionResumeResultMessage({ role: "user", createdBy: "system", text })).toBe(true);
  });

  it("keeps user prompts, scheduled tasks, and cross-thread messages on their own paths", () => {
    expect(isActionResumeResultMessage({ role: "user", createdBy: "user", text })).toBe(false);
    expect(isActionResumeResultMessage({ role: "user", createdBy: "agent", text })).toBe(false);
    expect(
      isActionResumeResultMessage({
        role: "user",
        createdBy: "system",
        text: "Run scheduled maintenance",
      }),
    ).toBe(false);
    expect(isActionResumeResultMessage({ role: "assistant", createdBy: "system", text })).toBe(
      false,
    );
  });
});

it("keeps compacted reasoning entries visible in work groups when textOmitted is set", () => {
  const threadId = ThreadId.make("thread-reasoning-visible");
  const now = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
  const item: OrchestrationV2TurnItem = {
    id: TurnItemId.make("reasoning-omitted"),
    threadId,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "completed",
    title: null,
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    type: "reasoning",
    text: "",
    textOmitted: true,
    streaming: false,
  };
  const projected: OrchestrationV2ProjectedTurnItem = {
    position: 0,
    visibility: "local",
    sourceThreadId: threadId,
    sourceItemId: item.id,
    item,
  };
  expect(
    workEntryIsVisibleInGroup({
      id: String(item.id),
      createdAt: "2026-06-20T00:00:00.000Z",
      label: "Thinking",
      tone: "thinking",
      itemType: "reasoning",
      projectedItem: projected,
    }),
  ).toBe(true);
});

it.each([false, true])(
  "folds settled subagent wakes into the response that launched them, working=%s",
  (isWorking) => {
    const time = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
    const work = (
      id: string,
      run: string,
      second: number,
      notice?: "delegated_task" | "monitor",
    ) => ({
      kind: "work" as const,
      id,
      createdAt: time(second),
      entry: {
        id,
        runId: RunId.make(run),
        createdAt: time(second),
        label: id,
        tone: "info" as const,
        ...(notice
          ? {
              itemType: "notification" as const,
              projectedItem: {
                item: {
                  type: "notification",
                  source: notice === "monitor" ? { kind: notice } : { kind: notice, taskIds: [id] },
                  outcome: "completed",
                },
              } as never,
            }
          : {}),
      },
    });
    const answer = (id: string, run: string, second: number) => ({
      kind: "message" as const,
      id,
      createdAt: time(second),
      message: {
        id: MessageId.make(id),
        role: "assistant" as const,
        text: id,
        runId: RunId.make(run),
        createdAt: time(second),
        updatedAt: time(second),
        streaming: false,
      },
    });
    const present = (intervening: TimelineEntry[] = [], foldBackgroundUpdates = false) =>
      deriveMessagesTimelineRows({
        foldBackgroundUpdates,
        timelineEntries: [
          work("launch-tools", "initial", 1),
          ...["wake-a", "wake-b"].map((subagentId) => ({
            kind: "event" as const,
            id: `child-${subagentId}`,
            createdAt: time(2),
            projectedItem: {
              item: { type: "subagent", runId: "initial", subagentId, status: "completed" },
            } as never,
          })),
          answer("launched", "initial", 5),
          work("wake-a", "wake-a", 20, "delegated_task"),
          work("monitor-notice", "wake-a", 21, "monitor"),
          work("read-a", "wake-a", 22),
          answer("ack-a", "wake-a", 25),
          ...intervening,
          work("wake-b", "wake-b", 40, "delegated_task"),
          work("read-b", "wake-b", 41),
          ...(!isWorking ? [answer("summary", "wake-b", 45)] : []),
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
    const rows = present();
    const ids = rows.map((row) => row.id);
    expect(ids.filter((id) => id.startsWith("turn-fold:"))).toEqual(["turn-fold:initial"]);
    expect(ids).toContain("monitor-notice");
    for (const hidden of ["launch-tools", "launched", "wake-a", "read-a"]) {
      expect(ids).not.toContain(hidden);
    }
    if (isWorking) {
      // The wake still answering stays itemized; the reply before it stays in view.
      expect(ids).toContain("ack-a");
      expect(ids).toContain("wake-b");
    } else {
      expect(ids).not.toContain("ack-a");
      expect(ids).not.toContain("wake-b");
      expect(ids).toContain("summary");
      expect(rows.find((row) => row.id === "turn-fold:initial")).toMatchObject({
        label: "Worked for 14s",
      });
      const intervening = answer("question", "other", 30);
      const separated = present([
        { ...intervening, message: { ...intervening.message, role: "user" } },
        answer("unrelated", "other", 31),
      ]).map((row) => row.id);
      expect(separated).toContain("unrelated");
      expect(separated).toContain("summary");
    }

    const watch = [work("watch", "watch", 28, "monitor"), answer("watch-update", "watch", 29)];
    expect(present(watch).map((row) => row.id)).toEqual(
      expect.arrayContaining(["watch", "watch-update"]),
    );
    // With the Labs toggle on, pull request updates join too, and only replaced ones fold.
    const folded = present(watch, true).map((row) => row.id);
    expect(folded.filter((id) => id.startsWith("turn-fold:"))).toEqual(["turn-fold:initial"]);
    expect(folded).toContain("launched");
    expect(folded).toContain(isWorking ? "watch-update" : "summary");
    for (const hidden of ["ack-a", "watch", ...(isWorking ? [] : ["watch-update"])]) {
      expect(folded).not.toContain(hidden);
    }
  },
);

it.each([
  ["before", 2],
  ["after", 10],
])("keeps a long answer visible when a delegated task's row lands %s it", (_, childSecond) => {
  const time = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
  const work = (id: string, run: string, second: number, wake = false): TimelineEntry => ({
    kind: "work",
    id,
    createdAt: time(second),
    entry: {
      id,
      runId: RunId.make(run),
      createdAt: time(second),
      label: id,
      tone: "info",
      ...(wake
        ? {
            itemType: "notification" as const,
            projectedItem: {
              item: {
                type: "notification",
                source: { kind: "delegated_task", taskIds: ["review"] },
                outcome: "completed",
              },
            } as never,
          }
        : {}),
    },
  });
  const answer = (id: string, run: string, second: number, text: string): TimelineEntry => ({
    kind: "message",
    id,
    createdAt: time(second),
    message: {
      id: MessageId.make(id),
      role: "assistant",
      text,
      runId: RunId.make(run),
      createdAt: time(second),
      updatedAt: time(second),
      streaming: false,
    },
  });
  const child: TimelineEntry = {
    kind: "event",
    id: "child-review",
    createdAt: time(childSecond),
    projectedItem: {
      item: { type: "subagent", runId: "initial", subagentId: "review", status: "completed" },
    } as never,
  };
  const ids = deriveMessagesTimelineRows({
    timelineEntries: [
      work("delegate", "initial", 1),
      ...(childSecond < 5 ? [child] : []),
      answer(
        "summary",
        "initial",
        5,
        "### What changes for US tenants\n\n- Calling hours now have a default window.\n- Launches refuse to start without a valid timezone.\n- Sports drops the old regional copy.",
      ),
      ...(childSecond > 5 ? [child] : []),
      work("review", "wake", 20, true),
      work("check-size", "wake", 21),
      work("read-logs", "wake", 22),
      answer("status", "wake", 25, "The review approved the PR. Checking the test logs now."),
    ],
    latestRun: {
      runId: RunId.make("wake"),
      status: "completed",
      startedAt: time(20),
      completedAt: time(25),
    },
    isWorking: false,
    activeTurnStartedAt: null,
    turnDiffSummaries: [],
    supportsConversationRollback: false,
  }).map((row) => row.id);
  expect(ids).toContain("summary");
  expect(ids).toContain("status");
  expect(ids).not.toContain("read-logs");
});

it("leaves the idle gap before a delegated task wakes the thread out of the worked time", () => {
  const at = (hour: number, second: number) =>
    new Date(Date.UTC(2026, 0, 1, hour, 0, second)).toISOString();
  const entry = (id: string, run: string, createdAt: string, wake = false): TimelineEntry => ({
    kind: "work",
    id,
    createdAt,
    entry: {
      id,
      runId: RunId.make(run),
      createdAt,
      label: id,
      tone: "info",
      ...(wake
        ? {
            itemType: "notification",
            projectedItem: {
              item: {
                type: "notification",
                source: { kind: "delegated_task", taskIds: ["task"] },
                outcome: "completed",
              },
            } as never,
          }
        : {}),
    },
  });
  const answer = (id: string, run: string, createdAt: string): TimelineEntry => ({
    kind: "message",
    id,
    createdAt,
    message: {
      id: MessageId.make(id),
      role: "assistant",
      text: id,
      runId: RunId.make(run),
      createdAt,
      updatedAt: createdAt,
      streaming: false,
    },
  });
  const rows = deriveMessagesTimelineRows({
    timelineEntries: [
      entry("launch-tools", "launch", at(0, 1)),
      {
        kind: "event",
        id: "child-task",
        createdAt: at(0, 2),
        projectedItem: {
          item: { type: "subagent", runId: "launch", subagentId: "task", status: "completed" },
        } as never,
      },
      answer("launched", "launch", at(0, 5)),
      // The child finishes a day later and wakes the parent.
      entry("wake", "wake", at(24, 20), true),
      entry("read", "wake", at(24, 22)),
      answer("summary", "wake", at(24, 25)),
    ],
    latestRun: {
      runId: RunId.make("wake"),
      status: "completed",
      startedAt: at(24, 20),
      completedAt: at(24, 25),
    },
    isWorking: false,
    activeTurnStartedAt: null,
    turnDiffSummaries: [],
    supportsConversationRollback: false,
  });
  const fold = rows.find((row) => row.id === "turn-fold:launch");
  expect(fold).toBeDefined();
  // About 9s of work across the two runs, not the 24h between them.
  expect(fold).toMatchObject({ label: expect.not.stringMatching(/\d+h/) });
});

it("keeps a rebuilt work row without rereading its shared entries", () => {
  let toolDataReads = 0;
  const base: WorkLogEntry = {
    id: "tool",
    createdAt: "2026-01-01T00:00:00Z",
    label: "Ran a command",
    tone: "tool",
  };
  const entry = Object.defineProperty(base, "toolData", {
    enumerable: true,
    get: () => {
      toolDataReads += 1;
      return { output: "done" };
    },
  });
  const row = (): Extract<MessagesTimelineRow, { kind: "work" }> => ({
    kind: "work",
    id: "work",
    createdAt: "2026-01-01T00:00:00Z",
    groupedEntries: [entry],
    isExpandedToolGroup: false,
  });
  const first = row();
  const previous = computeStableMessagesTimelineRows([first], { result: [], byId: new Map() });
  const next = computeStableMessagesTimelineRows([row()], previous);
  expect(next.result[0]).toBe(first);
  expect(toolDataReads).toBe(0);
});
