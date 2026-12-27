import { TurnItemId, RuntimeRequestId, MessageId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import {
  deriveTimelineEntriesFromVisibleTurnItems,
  deriveTimelineEntriesFromVisibleTurnItemsWithState,
  type TimelineEntry,
} from "../../session-logic";
import { makeStreamingWorkTimelineFixture, withStreamedText } from "../../test-fixtures";
import { describe, expect, it } from "vite-plus/test";
import {
  computeStableMessagesTimelineRows,
  deriveMessagesTimelineRows,
  deriveMessagesTimelineRowsWithState,
  type MessagesTimelineRow,
} from "./MessagesTimeline.logic";
import {
  isLiveAssistantRow,
  streamingMessageProjectionFixture,
  updateStreamingAssistantText,
} from "./MessagesTimelineStreamingTestKit";

it("keeps the latest stable rows when a text change is followed by a reorder", () => {
  const row = (
    id: string,
    text: string,
  ): Extract<MessagesTimelineRow, { kind: "sent-message" }> => ({
    kind: "sent-message",
    id,
    text,
    createdAt: "2026-01-01T00:00:00Z",
  });
  const first = row("a", "one");
  const initial = computeStableMessagesTimelineRows([first, row("b", "two")], {
    result: [],
    byId: new Map(),
  });
  const latest = row("b", "updated");
  const changed = computeStableMessagesTimelineRows([first, latest], initial);
  expect(changed.byId).toBe(initial.byId);
  const moved = computeStableMessagesTimelineRows([{ ...latest }, { ...first }], changed);
  expect(moved.result[0]).toBe(latest);
  expect(moved.result[1]).toBe(first);
  expect(computeStableMessagesTimelineRows([{ ...first }], moved).result[0]).toBe(first);
});

type ThinkingSource = ReturnType<typeof makeStreamingWorkTimelineFixture>;

interface StreamingThinkingScenario {
  running: boolean;
  openGroup?: boolean;
  laterToolStatus?: "running" | "completed";
  toolCallVisibility?: "hideAll";
}

function thinkingScenarioItems(source: ThinkingSource, scenario: StreamingThinkingScenario) {
  const tool = source.visibleTurnItems.find((row) => row.item.id === "live-work")!;
  const status = scenario.laterToolStatus;
  if (status) {
    const laterTool = {
      ...tool,
      position: source.visibleTurnItems.length,
      sourceItemId: TurnItemId.make("live-later-tool"),
      item: {
        ...tool.item,
        id: TurnItemId.make("live-later-tool"),
        ordinal: 8,
        status,
        ...(status === "running" ? { completedAt: null } : {}),
      },
    };
    return [...source.visibleTurnItems, laterTool];
  }
  if (scenario.running) return source.visibleTurnItems;
  // In a settled group, the thought's text becomes the group summary.
  return source.visibleTurnItems.filter((row) => row !== tool);
}

function thinkingRowsInput(
  source: ThinkingSource,
  { running, toolCallVisibility }: StreamingThinkingScenario,
) {
  return (
    timelineEntries: ReadonlyArray<TimelineEntry>,
    expandedWorkGroupIds?: ReadonlySet<string>,
  ) => ({
    timelineEntries,
    latestRun: {
      runId: source.runId,
      status: running ? ("running" as const) : ("completed" as const),
      startedAt: source.time(5),
      completedAt: running ? null : source.time(40),
    },
    runningRunId: running ? source.runId : null,
    isWorking: running,
    activeTurnStartedAt: source.time(5),
    turnDiffSummaries: [],
    supportsConversationRollback: true,
    ...(expandedWorkGroupIds ? { expandedWorkGroupIds } : {}),
    ...(running ? {} : { expandedRunIds: new Set([source.runId]) }),
    ...(toolCallVisibility ? { toolCallVisibility } : {}),
  });
}

function expandedLiveGroup(
  scenario: StreamingThinkingScenario,
  row: MessagesTimelineRow | undefined,
) {
  return scenario.openGroup && row?.kind === "work-live" ? new Set([row.groupId]) : undefined;
}

function workGroupHoldsItem(row: MessagesTimelineRow, itemId: TurnItemId) {
  if (row.kind !== "work" && row.kind !== "work-live") return false;
  return row.groupedEntries.some((entry) => entry.id === itemId);
}

function expectOtherRowsToStay(
  before: ReadonlyArray<MessagesTimelineRow>,
  after: ReadonlyArray<MessagesTimelineRow>,
  streamingItemId: TurnItemId,
) {
  for (const [index, row] of before.entries()) {
    if (!workGroupHoldsItem(row, streamingItemId)) expect(after[index]).toBe(row);
  }
}

describe("streaming v2 row projection", () => {
  it.each([
    ["", "Now visible"],
    [" \n", "Now visible"],
    ["Visible", ""],
    ["", " \t\n"],
    ["Visible", "★ Insight\nKeep these line breaks"],
  ])("keeps row parity and history identity from %j to %j", (before, after) => {
    const initial = streamingMessageProjectionFixture(before);
    const previous = deriveMessagesTimelineRowsWithState({
      ...initial.input,
      availableRevertTurnCounts: new Map([[null, 0]]),
      pendingApprovalRequestIds: new Set<RuntimeRequestId>(),
    });
    Object.freeze(previous.rows);
    for (const row of previous.rows) Object.freeze(row);
    const timelineInput = {
      ...initial.timelineInput,
      visibleTurnItems: updateStreamingAssistantText(initial.visibleTurnItems, after),
    };
    const timeline = deriveTimelineEntriesFromVisibleTurnItemsWithState(
      timelineInput,
      initial.timeline,
    );
    const input = {
      ...initial.input,
      timelineEntries: timeline.entries,
      latestRun: { ...initial.input.latestRun },
      turnDiffSummaries: initial.input.turnDiffSummaries.map((summary) => ({ ...summary })),
      availableRevertTurnCounts: new Map([[null, 0]]),
      pendingApprovalRequestIds: new Set<RuntimeRequestId>(),
    };
    const next = deriveMessagesTimelineRowsWithState(input, previous);
    expect(next.rows).toEqual(
      deriveMessagesTimelineRows({
        ...input,
        timelineEntries: deriveTimelineEntriesFromVisibleTurnItems(timelineInput),
      }),
    );
    for (const [index, row] of previous.rows.entries()) {
      if (isLiveAssistantRow(row)) {
        expect(next.rows[index]).toMatchObject({ message: { text: after } });
        expect(next.rows[index]).toHaveProperty(
          "projectedItem",
          timelineInput.visibleTurnItems.at(-1),
        );
        expect(row.message.text).toBe(before);
      } else {
        expect(next.rows[index]).toBe(row);
      }
    }
  });

  it("rebuilds for completion, late failure, metadata, expansion, and older history", () => {
    const initial = streamingMessageProjectionFixture("Partial");
    let timeline = initial.timeline;
    let timelineInput = initial.timelineInput;
    let input: Parameters<typeof deriveMessagesTimelineRows>[0] = initial.input;
    let projection = deriveMessagesTimelineRowsWithState(input);
    const check = (changes: Partial<typeof input> = {}) => {
      const previous = projection;
      timeline = deriveTimelineEntriesFromVisibleTurnItemsWithState(timelineInput, timeline);
      input = { ...input, ...changes, timelineEntries: timeline.entries };
      projection = deriveMessagesTimelineRowsWithState(input, previous);
      expect(projection.rows).toEqual(
        deriveMessagesTimelineRows({
          ...input,
          timelineEntries: deriveTimelineEntriesFromVisibleTurnItems(timelineInput),
        }),
      );
      expect(previous.rows).toEqual(deriveMessagesTimelineRows(previous.input));
    };
    timelineInput = {
      ...timelineInput,
      visibleTurnItems: timelineInput.visibleTurnItems.map((row) =>
        row.item.type === "assistant_message" && row.item.streaming
          ? {
              ...row,
              item: {
                ...row.item,
                streaming: false,
                status: "completed",
                text: "Complete",
                updatedAt: DateTime.makeUnsafe(initial.time(9)),
              },
            }
          : row,
      ),
    };
    check({
      latestRun: { ...initial.input.latestRun, status: "completed", completedAt: initial.time(9) },
      runningRunId: null,
      isWorking: false,
    });
    const lateFailure = initial.visibleTurnItems[1]!;
    timelineInput = {
      ...timelineInput,
      visibleTurnItems: [
        ...timelineInput.visibleTurnItems,
        {
          ...lateFailure,
          position: 6,
          sourceItemId: TurnItemId.make("late-failure"),
          item: {
            ...lateFailure.item,
            id: TurnItemId.make("late-failure"),
            runId: initial.runId,
            ordinal: 10,
            startedAt: DateTime.makeUnsafe(initial.time(10)),
          },
        },
      ],
    };
    check();
    timelineInput = {
      ...timelineInput,
      visibleTurnItems: timelineInput.visibleTurnItems.map((row) =>
        row.item.type === "assistant_message" && row.item.messageId === "live-assistant"
          ? {
              ...row,
              item: {
                ...row.item,
                text: "Corrected final text",
                updatedAt: DateTime.makeUnsafe(initial.time(11)),
              },
            }
          : row,
      ),
    };
    check();
    check({
      latestRun: {
        ...initial.input.latestRun,
        status: "interrupted",
        completedAt: initial.time(12),
      },
    });
    check({ expandedRunIds: new Set([initial.historyRunId, initial.runId]) });
    const group = projection.rows.find((row) => row.kind === "work-toggle");
    check({ expandedWorkGroupIds: new Set(group ? [group.groupId] : []) });
    const first = initial.visibleTurnItems[0]!;
    if (first.item.type !== "user_message") throw new Error("Expected user fixture");
    timelineInput = {
      ...timelineInput,
      visibleTurnItems: [
        {
          ...first,
          sourceItemId: TurnItemId.make("older-user-item"),
          item: {
            ...first.item,
            id: TurnItemId.make("older-user-item"),
            messageId: MessageId.make("older-user"),
            startedAt: DateTime.makeUnsafe(initial.time(-60)),
          },
        },
        ...timelineInput.visibleTurnItems,
      ].map((row, position) => ({ ...row, position })),
    };
    check();
    check({ supportsConversationRollback: false });
    check({
      turnDiffSummaries: initial.input.turnDiffSummaries.map((summary) => ({
        ...summary,
        status: "stale" as const,
      })),
    });
  });

  it.each(["reasoning", "proposed_plan"] as const)(
    "keeps every row not holding streaming %s text when it changes",
    (kind) => {
      const source = makeStreamingWorkTimelineFixture(kind);
      const rowsInput = (timelineEntries: ReadonlyArray<TimelineEntry>) => ({
        timelineEntries,
        latestRun: {
          runId: source.runId,
          status: "running" as const,
          startedAt: source.time(5),
          completedAt: null,
        },
        runningRunId: source.runId,
        isWorking: true,
        activeTurnStartedAt: source.time(5),
        turnDiffSummaries: [],
        supportsConversationRollback: true,
      });
      let timelineInput = {
        visibleTurnItems: withStreamedText(
          source.visibleTurnItems,
          source.streamingItemId,
          "Let",
          source.time(20),
        ),
        optimisticMessages: [],
      };
      let timeline = deriveTimelineEntriesFromVisibleTurnItemsWithState(timelineInput);
      let projection = deriveMessagesTimelineRowsWithState(rowsInput(timeline.entries));
      for (const [step, text] of ["Let me", "Let me check the tests"].entries()) {
        timelineInput = {
          visibleTurnItems: withStreamedText(
            timelineInput.visibleTurnItems,
            source.streamingItemId,
            text,
            source.time(21 + step),
          ),
          optimisticMessages: [],
        };
        const previous = projection;
        timeline = deriveTimelineEntriesFromVisibleTurnItemsWithState(timelineInput, timeline);
        projection = deriveMessagesTimelineRowsWithState(rowsInput(timeline.entries), previous);
        expect(projection.rows).toEqual(
          deriveMessagesTimelineRows(
            rowsInput(deriveTimelineEntriesFromVisibleTurnItems(timelineInput)),
          ),
        );
        expect(projection.rows).toHaveLength(previous.rows.length);
        for (const [index, row] of previous.rows.entries()) {
          const holdsItem =
            row.id === source.streamingItemId || workGroupHoldsItem(row, source.streamingItemId);
          if (!holdsItem) expect(projection.rows[index]).toBe(row);
        }
      }
    },
  );

  it.each(["reasoning", "proposed_plan"] as const)(
    "matches a full derivation when streaming %s text turns blank or completes",
    (kind) => {
      const source = makeStreamingWorkTimelineFixture(kind);
      const rowsInput = (timelineEntries: ReadonlyArray<TimelineEntry>) => ({
        timelineEntries,
        latestRun: {
          runId: source.runId,
          status: "running" as const,
          startedAt: source.time(5),
          completedAt: null,
        },
        runningRunId: source.runId,
        isWorking: true,
        activeTurnStartedAt: source.time(5),
        turnDiffSummaries: [],
        supportsConversationRollback: true,
      });
      let visibleTurnItems = source.visibleTurnItems;
      let timeline = deriveTimelineEntriesFromVisibleTurnItemsWithState({
        visibleTurnItems,
        optimisticMessages: [],
      });
      let projection = deriveMessagesTimelineRowsWithState(rowsInput(timeline.entries));
      const steps = [
        ...["Let", " ", "Let me"].map(
          (text, step) => (rows: typeof visibleTurnItems) =>
            withStreamedText(rows, source.streamingItemId, text, source.time(20 + step)),
        ),
        (rows: typeof visibleTurnItems) =>
          rows.map((row) =>
            row.item.id === source.streamingItemId &&
            (row.item.type === "reasoning" || row.item.type === "proposed_plan")
              ? {
                  ...row,
                  item: {
                    ...row.item,
                    status: "completed" as const,
                    streaming: false,
                    completedAt: DateTime.makeUnsafe(source.time(30)),
                    updatedAt: DateTime.makeUnsafe(source.time(30)),
                  },
                }
              : row,
          ),
      ];
      for (const step of steps) {
        visibleTurnItems = step(visibleTurnItems);
        const timelineInput = { visibleTurnItems, optimisticMessages: [] };
        timeline = deriveTimelineEntriesFromVisibleTurnItemsWithState(timelineInput, timeline);
        expect(timeline.entries).toEqual(deriveTimelineEntriesFromVisibleTurnItems(timelineInput));
        projection = deriveMessagesTimelineRowsWithState(rowsInput(timeline.entries), projection);
        expect(projection.rows).toEqual(
          deriveMessagesTimelineRows(
            rowsInput(deriveTimelineEntriesFromVisibleTurnItems(timelineInput)),
          ),
        );
      }
    },
  );

  it.each([
    ["expanded live group", { running: true, openGroup: true }],
    [
      "expanded live group followed by a hidden tool",
      {
        running: true,
        openGroup: true,
        laterToolStatus: "completed",
        toolCallVisibility: "hideAll",
      },
    ],
    ["thinking superseded by a running tool", { running: true, laterToolStatus: "running" }],
    ["settled turn", { running: false }],
  ] satisfies ReadonlyArray<[string, StreamingThinkingScenario]>)(
    "matches a full derivation when streaming thinking sits in a %s",
    (_scenario, scenario) => {
      const source = makeStreamingWorkTimelineFixture("reasoning");
      let visibleTurnItems = withStreamedText(
        thinkingScenarioItems(source, scenario),
        source.streamingItemId,
        "Let",
        source.time(20),
      );
      const rowsInput = thinkingRowsInput(source, scenario);
      let timeline = deriveTimelineEntriesFromVisibleTurnItemsWithState({
        visibleTurnItems,
        optimisticMessages: [],
      });
      const liveRow = deriveMessagesTimelineRows(rowsInput(timeline.entries)).find(
        (row) => row.kind === "work-live",
      );
      const expanded = expandedLiveGroup(scenario, liveRow);
      let projection = deriveMessagesTimelineRowsWithState(rowsInput(timeline.entries, expanded));
      for (const [step, text] of ["Let me", "Let me check the tests"].entries()) {
        visibleTurnItems = withStreamedText(
          visibleTurnItems,
          source.streamingItemId,
          text,
          source.time(21 + step),
        );
        const timelineInput = { visibleTurnItems, optimisticMessages: [] };
        const previous = projection;
        timeline = deriveTimelineEntriesFromVisibleTurnItemsWithState(timelineInput, timeline);
        projection = deriveMessagesTimelineRowsWithState(
          rowsInput(timeline.entries, expanded),
          previous,
        );
        expect(projection.rows).toEqual(
          deriveMessagesTimelineRows(
            rowsInput(deriveTimelineEntriesFromVisibleTurnItems(timelineInput), expanded),
          ),
        );
        if (scenario.running) {
          expectOtherRowsToStay(previous.rows, projection.rows, source.streamingItemId);
        }
      }
    },
  );
});
