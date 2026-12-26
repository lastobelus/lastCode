import {
  MessageId,
  TurnItemId,
  type NodeId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import type * as DateTime from "effect/DateTime";
import {
  deriveTimelineEntriesFromVisibleTurnItems,
  type TimelineEntry,
  type WorkLogEntry,
} from "../../session-logic";
import { deriveMessagesTimelineRows } from "./MessagesTimeline.logic";

type MessageEntry = Extract<TimelineEntry, { kind: "message" }>;
type WorkEntry = Extract<TimelineEntry, { kind: "work" }>;

export function timelineMessage({
  id,
  messageId = id,
  createdAt,
  updatedAt = createdAt,
  streaming = false,
  role,
  text = messageId,
  runId,
  inputIntent,
  ...entry
}: Omit<MessageEntry, "kind" | "message"> & {
  messageId?: string;
  updatedAt?: string;
  streaming?: boolean;
  role: MessageEntry["message"]["role"];
  text?: string;
  runId: RunId | null;
  inputIntent?: MessageEntry["message"]["inputIntent"];
}): MessageEntry {
  return {
    ...entry,
    id,
    kind: "message",
    createdAt,
    message: {
      id: MessageId.make(messageId),
      role,
      text,
      runId,
      createdAt,
      updatedAt,
      streaming,
      ...(inputIntent === undefined ? {} : { inputIntent }),
    },
  };
}

export function timelineWork({
  id,
  entryId = id,
  createdAt,
  attempt,
  ...work
}: Omit<WorkLogEntry, "id" | "createdAt"> & {
  id: string;
  entryId?: string;
  createdAt: string;
  attempt?: WorkEntry["attempt"];
}): WorkEntry {
  return {
    id,
    kind: "work",
    createdAt,
    ...(attempt === undefined ? {} : { attempt }),
    entry: { ...work, id: entryId, createdAt },
  };
}

export function completedTurnItemBuilder({
  threadId,
  runId,
  nodeId,
  at,
}: {
  threadId: ThreadId;
  runId: RunId | null;
  nodeId?: NodeId;
  at: (second: number) => DateTime.Utc;
}) {
  return ({ id, ordinal, second = ordinal }: { id: string; ordinal: number; second?: number }) => ({
    id: TurnItemId.make(id),
    threadId,
    runId,
    nodeId: nodeId ?? null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status: "completed" as const,
    title: null,
    startedAt: at(second),
    completedAt: at(second),
    updatedAt: at(second),
  });
}

export function localTurnItems(threadId: ThreadId, items: ReadonlyArray<OrchestrationV2TurnItem>) {
  return items.map((item, position) => ({
    position,
    visibility: "local" as const,
    sourceThreadId: threadId,
    sourceItemId: item.id,
    item,
  }));
}

export function rowsForTurnItems({
  runId,
  visibleTurnItems,
  startedAt,
  completedAt,
  expandedRunIds,
}: {
  runId: RunId;
  visibleTurnItems: ReturnType<typeof localTurnItems>;
  startedAt: string;
  completedAt: string | null;
  expandedRunIds?: ReadonlySet<RunId> | undefined;
}) {
  const isWorking = completedAt === null;
  return deriveMessagesTimelineRows({
    timelineEntries: deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems,
      optimisticMessages: [],
    }),
    latestRun: { runId, status: isWorking ? "running" : "completed", startedAt, completedAt },
    runningRunId: isWorking ? runId : null,
    isWorking,
    activeTurnStartedAt: isWorking ? startedAt : null,
    ...(expandedRunIds === undefined ? {} : { expandedRunIds }),
    turnDiffSummaries: [],
    supportsConversationRollback: false,
  });
}
