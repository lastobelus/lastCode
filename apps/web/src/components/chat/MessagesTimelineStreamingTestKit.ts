import { CheckpointRef, MessageId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { deriveTimelineEntriesFromVisibleTurnItemsWithState } from "../../session-logic";
import { makeStreamingTimelineFixture } from "../../test-fixtures";
import type { TurnDiffSummary } from "../../types";
import type { MessagesTimelineRow, MessagesTimelineRowsInput } from "./MessagesTimeline.logic";

export function streamingMessageProjectionFixture(text = "") {
  const source = makeStreamingTimelineFixture(text);
  const timelineInput = { visibleTurnItems: source.visibleTurnItems, optimisticMessages: [] };
  const timeline = deriveTimelineEntriesFromVisibleTurnItemsWithState(timelineInput);
  const input = {
    timelineEntries: timeline.entries,
    latestRun: {
      runId: source.runId,
      status: "running" as const,
      startedAt: source.time(5),
      completedAt: null,
    },
    runningRunId: source.runId,
    isWorking: true,
    activeTurnStartedAt: source.time(5),
    turnDiffSummaries: [
      {
        runId: source.historyRunId,
        checkpointTurnCount: 1,
        checkpointRef: CheckpointRef.make("refs/t3/checkpoints/history"),
        status: "ready",
        files: [],
        assistantMessageId: MessageId.make("history-assistant"),
        completedAt: source.time(4),
      },
    ] satisfies ReadonlyArray<TurnDiffSummary>,
    supportsConversationRollback: true,
  } satisfies MessagesTimelineRowsInput;
  return { ...source, timelineInput, timeline, input };
}

export function updateStreamingAssistantText(
  items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
  text: string,
) {
  return items.map((row) =>
    row.item.type === "assistant_message" && row.item.streaming
      ? {
          ...row,
          item: { ...row.item, text, updatedAt: DateTime.makeUnsafe("2026-09-04T00:00:08.000Z") },
        }
      : row,
  );
}

export function isLiveAssistantRow(
  row: MessagesTimelineRow,
): row is Extract<MessagesTimelineRow, { kind: "message" | "assistant-meta" }> {
  return (
    (row.kind === "message" || row.kind === "assistant-meta") && row.message.id === "live-assistant"
  );
}
