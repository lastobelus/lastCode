import {
  ThreadId,
  TurnItemId,
  RuntimeRequestId,
  MessageId,
  RunId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { deriveTimelineEntriesFromVisibleTurnItems } from "../../session-logic";
import { makeStreamingTimelineFixture } from "../../test-fixtures";
import { describe, expect, it } from "vite-plus/test";
import { deriveMessagesTimelineRows, type MessagesTimelineRow } from "./MessagesTimeline.logic";
import {
  completedTurnItemBuilder,
  localTurnItems,
  rowsForTurnItems,
} from "./MessagesTimelineTestKit";

function answeredQuestionTurn() {
  const threadId = ThreadId.make("answered-question-thread");
  const runId = RunId.make("answered-question-run");
  const requestId = RuntimeRequestId.make("scope-question");
  const at = (second: number) =>
    DateTime.makeUnsafe(new Date(Date.UTC(2026, 9, 17, 12, 0, second)).toISOString());
  const base = completedTurnItemBuilder({ threadId, runId, at });
  const command = (id: string, ordinal: number, second: number) => ({
    ...base({ id: id, ordinal: ordinal, second: second }),
    type: "command_execution" as const,
    input: `cat ${id}`,
  });
  const items = (settled: boolean) =>
    localTurnItems(threadId, [
      {
        ...base({ id: "prompt", ordinal: 0, second: 0 }),
        type: "user_message" as const,
        messageId: MessageId.make("prompt"),
        text: "Pick a repository",
        attachments: [],
        inputIntent: "turn_start" as const,
        createdBy: "user" as const,
        creationSource: "web" as const,
      },
      command("before", 1, 1),
      {
        ...base({ id: "question", ordinal: 2, second: 2 }),
        type: "user_input_request" as const,
        requestId,
        questions: [],
        questionAnswer: {
          requestId,
          questionTextById: { scope: "Which repository?" },
          answers: { scope: "The private one" },
          attachmentsByQuestionId: {},
        },
      },
      command("after", 3, 3),
      settled
        ? {
            ...base({ id: "answer", ordinal: 4, second: 5 }),
            type: "assistant_message" as const,
            messageId: MessageId.make("answer"),
            text: "Done",
            streaming: false,
          }
        : { ...command("running", 4, 4), status: "running" as const, completedAt: null },
    ]);
  const rows = (settled: boolean, expandedRunIds?: ReadonlySet<RunId>) =>
    rowsForTurnItems({
      runId,
      visibleTurnItems: items(settled),
      startedAt: DateTime.formatIso(at(0)),
      completedAt: settled ? DateTime.formatIso(at(5)) : null,
      expandedRunIds,
    });
  const shape = (timeline: ReadonlyArray<MessagesTimelineRow>) =>
    timeline.map((row) =>
      row.kind === "turn-fold"
        ? "fold"
        : row.kind === "message"
          ? `${row.message.role}:${row.message.id}`
          : row.kind === "work" || row.kind === "work-live"
            ? `${row.kind}:${row.groupedEntries.map((entry) => entry.id).join(" + ")}`
            : row.kind,
    );
  return { runId, rows, shape };
}

describe("deriveMessagesTimelineRows", () => {
  it.each(["waiting", "completed"] as const)(
    "groups approval and user-input requests with commands without expanding them when %s",
    (status) => {
      const fixture = makeStreamingTimelineFixture();
      const source = fixture.visibleTurnItems[0]!;
      const common = {
        ...source.item,
        threadId: fixture.threadId,
        runId: fixture.runId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        status,
      };
      const items: OrchestrationV2ProjectedTurnItem["item"][] = [
        {
          ...common,
          id: TurnItemId.make("command"),
          type: "command_execution",
          input: "pwd",
          output: "",
        },
        {
          ...common,
          id: TurnItemId.make("approval"),
          type: "approval_request",
          requestId: RuntimeRequestId.make("approval-request"),
          requestKind: "command",
          prompt: "Allow pwd?",
        },
        {
          ...common,
          id: TurnItemId.make("input"),
          type: "user_input_request",
          requestId: RuntimeRequestId.make("input-request"),
          questions: [],
        },
      ];
      const entries = deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: items.map((item, position) => ({
          ...source,
          item,
          position,
          sourceItemId: item.id,
        })),
        optimisticMessages: [],
      });
      expect(entries.map((entry) => entry.kind)).toEqual(["work", "work", "work"]);
      const rows = deriveMessagesTimelineRows({
        timelineEntries: entries,
        isWorking: status === "waiting",
        runningRunId: fixture.runId,
        activeTurnStartedAt: fixture.time(0),
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });
      const workRows = rows.filter((row) => row.kind === "work-toggle" || row.kind === "work-live");
      expect(workRows).toHaveLength(1);
      expect(workRows[0]).toMatchObject({ expanded: false });
      const expandedRows = deriveMessagesTimelineRows({
        timelineEntries: entries,
        isWorking: status === "waiting",
        runningRunId: fixture.runId,
        activeTurnStartedAt: fixture.time(0),
        turnDiffSummaries: [],
        supportsConversationRollback: false,
        expandedWorkGroupIds: new Set([workRows[0]!.groupId]),
      });
      const expanded = expandedRows.find((row) => row.kind === "work" && row.isExpandedToolGroup);
      expect(
        expanded?.kind === "work" && expanded.groupedEntries.map((entry) => entry.itemType),
      ).toEqual(["command_execution", "approval_request", "user_input_request"]);
      expect(rows.some((row) => row.kind === "event")).toBe(false);
      expect(workRows[0]).not.toMatchObject({ expanded: true });
      expect(workRows[0]).not.toMatchObject({ isExpandedToolGroup: true });
      const pendingRows = deriveMessagesTimelineRows({
        timelineEntries: entries,
        pendingApprovalRequestIds: new Set([RuntimeRequestId.make("approval-request")]),
        isWorking: status === "waiting",
        runningRunId: fixture.runId,
        activeTurnStartedAt: fixture.time(0),
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });
      expect(pendingRows.filter((row) => row.kind === "work")).toContainEqual(
        expect.objectContaining({
          groupedEntries: [expect.objectContaining({ itemType: "approval_request" })],
          isExpandedToolGroup: false,
        }),
      );
      expect(
        pendingRows
          .filter((row) => row.kind === "work-live")
          .flatMap((row) => row.groupedEntries)
          .some((entry) => entry.itemType === "approval_request"),
      ).toBe(false);
      const approvalOnlyRows = deriveMessagesTimelineRows({
        timelineEntries: entries.slice(1, 2),
        pendingApprovalRequestIds: new Set([RuntimeRequestId.make("approval-request")]),
        isWorking: status === "waiting",
        runningRunId: fixture.runId,
        activeTurnStartedAt: fixture.time(0),
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });
      expect(approvalOnlyRows.some((row) => row.kind === "thinking")).toBe(false);
    },
  );

  it("keeps answered questions in their own row outside tool groups and turn folds", () => {
    const { runId, rows, shape } = answeredQuestionTurn();

    expect(shape(rows(true))).toEqual(["user:prompt", "fold", "work:question", "assistant:answer"]);
    expect(shape(rows(true, new Set([runId])))).toEqual([
      "user:prompt",
      "fold",
      "work:before",
      "work:question",
      "work:after",
      "assistant:answer",
    ]);
    expect(shape(rows(false))).toEqual([
      "user:prompt",
      "working",
      "work:before",
      "work:question",
      "work-live:after + running",
    ]);
  });
});
