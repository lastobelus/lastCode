import { ThreadId, type WorktreeSetupSnapshot } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import {
  computeStableMessagesTimelineRows,
  deriveMessagesTimelineRows,
  type MessagesTimelineRow,
  type MessagesTimelineRowsInput,
} from "./MessagesTimeline.logic";
import { timelineMessage } from "./MessagesTimelineTestKit";

function setupSnapshot({
  phase,
  endedAt,
}: Pick<WorktreeSetupSnapshot, "phase" | "endedAt">): WorktreeSetupSnapshot {
  return {
    threadId: ThreadId.make("thread-setup"),
    phase,
    startedAt: "2026-01-01T00:00:00Z",
    endedAt,
    branch: "feature",
    baseRef: "main",
    worktreePath: null,
    setupScript: null,
    stages: [],
    error: null,
    sequence: 3,
  };
}

function setupTimelineRows({
  timelineEntries,
  worktreeSetup,
  latestRun,
}: Pick<MessagesTimelineRowsInput, "timelineEntries" | "worktreeSetup" | "latestRun">) {
  return deriveMessagesTimelineRows({
    timelineEntries,
    ...(latestRun === undefined ? {} : { latestRun }),
    isWorking: true,
    activeTurnStartedAt: "2026-01-01T00:00:00Z",
    turnDiffSummaries: [],
    supportsConversationRollback: false,
    ...(worktreeSetup === undefined ? {} : { worktreeSetup }),
  });
}

it("keeps the working header in place across worktree setup handoff", () => {
  const snapshot = setupSnapshot({ phase: "running", endedAt: null });
  const userEntry = timelineMessage({
    id: "user-entry",
    messageId: "user-1",
    createdAt: "2026-01-01T00:00:00Z",
    role: "user",
    text: "Build it",
    runId: null,
  });
  const assistantEntry = timelineMessage({
    id: "assistant-entry",
    messageId: "assistant-1",
    createdAt: "2026-01-01T00:00:30Z",
    role: "assistant",
    text: "On it",
    runId: "turn-1" as never,
    streaming: true,
  });
  const withoutMessages = setupTimelineRows({
    timelineEntries: [],
    worktreeSetup: snapshot,
  });
  expect(withoutMessages).toEqual([
    { kind: "working", id: "working-indicator-row", createdAt: snapshot.startedAt },
    {
      kind: "worktree-setup",
      id: "worktree-setup-row",
      createdAt: "2026-01-01T00:00:00Z",
      snapshot,
      embedded: false,
    },
  ]);

  const withMessages = setupTimelineRows({
    timelineEntries: [userEntry, assistantEntry],
    worktreeSetup: { ...snapshot, phase: "failed" },
  });
  expect(withMessages.map((row) => row.kind)).toEqual([
    "message",
    "worktree-setup",
    "working",
    "message",
  ]);

  const stage = (id: "agent" | "setup-script", status: "done" | "running") => ({
    id,
    status,
    startedAt: "2026-01-01T00:00:10Z",
    endedAt: status === "done" ? "2026-01-01T00:00:11Z" : null,
    percent: null,
    detail: null,
    tail: [],
  });
  const asyncSnapshot: WorktreeSetupSnapshot = {
    ...snapshot,
    stages: [stage("setup-script", "running"), stage("agent", "done")],
  };
  const liveTurn = {
    runId: "turn-1" as never,
    status: "running",
    startedAt: "2026-01-01T00:00:11Z",
    completedAt: null,
  } as const;
  const asyncRows = setupTimelineRows({
    timelineEntries: [userEntry],
    latestRun: liveTurn,
    worktreeSetup: asyncSnapshot,
  });
  expect(asyncRows.map((row) => row.kind)).toEqual(["message", "working", "thinking"]);
  const endedTurnRows = deriveMessagesTimelineRows({
    timelineEntries: [userEntry],
    latestRun: { ...liveTurn, status: "completed", completedAt: "2026-01-01T00:00:20Z" },
    isWorking: false,
    activeTurnStartedAt: null,
    turnDiffSummaries: [],
    supportsConversationRollback: false,
    worktreeSetup: asyncSnapshot,
  });
  expect(endedTurnRows.map((row) => row.kind)).toEqual(["message", "worktree-setup"]);
  expect(endedTurnRows[1]).toMatchObject({ snapshot: asyncSnapshot, embedded: true });

  const zenAnsweredRows = deriveMessagesTimelineRows({
    timelineEntries: [
      userEntry,
      { ...assistantEntry, message: { ...assistantEntry.message, streaming: false } },
    ],
    latestRun: { ...liveTurn, turnEnded: true },
    isWorking: true,
    activeTurnStartedAt: "2026-01-01T00:00:00Z",
    turnDiffSummaries: [],
    supportsConversationRollback: false,
    toolCallVisibility: "zen",
    worktreeSetup: asyncSnapshot,
  });
  expect(zenAnsweredRows.map((row) => row.kind)).toEqual(["message", "worktree-setup", "message"]);

  const handoffRows = setupTimelineRows({
    timelineEntries: [userEntry],
    worktreeSetup: asyncSnapshot,
  });
  expect(handoffRows.map((row) => row.kind)).toEqual(["message", "working", "worktree-setup"]);
  expect(handoffRows[2]).toMatchObject({ kind: "worktree-setup", embedded: false });

  const settledRows = setupTimelineRows({
    timelineEntries: [userEntry],
    worktreeSetup: {
      ...snapshot,
      phase: "done",
      stages: [stage("setup-script", "done"), stage("agent", "done")],
    },
  });
  expect(settledRows.map((row) => row.kind)).toEqual(["message", "working", "worktree-setup"]);

  const finishedRows = setupTimelineRows({
    timelineEntries: [userEntry],
    latestRun: liveTurn,
    worktreeSetup: {
      ...asyncSnapshot,
      stages: [stage("setup-script", "done"), stage("agent", "done")],
    },
  });
  expect(finishedRows.map((row) => row.kind)).toEqual(["message", "working", "thinking"]);

  const followUpEntry = {
    ...userEntry,
    id: "follow-up-entry",
    createdAt: "2026-01-01T00:01:00Z",
    message: { ...userEntry.message, id: "user-2" as never, createdAt: "2026-01-01T00:01:00Z" },
  } as const;
  const followUpReply = {
    ...assistantEntry,
    id: "reply-2",
    createdAt: "2026-01-01T00:01:20Z",
    message: {
      ...assistantEntry.message,
      id: "assistant-2" as never,
      runId: "turn-2" as never,
      createdAt: "2026-01-01T00:01:20Z",
      streaming: false,
    },
  } as const;
  const settledSetupRows = (endedAt: string) =>
    deriveMessagesTimelineRows({
      timelineEntries: [userEntry, assistantEntry, followUpEntry, followUpReply],
      latestRun: {
        runId: "turn-2" as never,
        status: "completed",
        startedAt: "2026-01-01T00:01:10Z",
        completedAt: "2026-01-01T00:01:30Z",
      },
      isWorking: false,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
      worktreeSetup: {
        ...snapshot,
        phase: "done",
        endedAt,
        stages: [{ ...stage("setup-script", "done"), status: "failed" }, stage("agent", "done")],
      },
    }).flatMap((row): string[] =>
      row.kind === "message" ? [row.message.id] : row.kind === "worktree-setup" ? [row.kind] : [],
    );
  expect(settledSetupRows("2026-01-01T00:02:00Z")).toEqual([
    "user-1",
    "assistant-1",
    "user-2",
    "assistant-2",
    "worktree-setup",
  ]);
  expect(settledSetupRows("2026-01-01T00:00:40Z")).toEqual([
    "user-1",
    "worktree-setup",
    "assistant-1",
    "user-2",
    "assistant-2",
  ]);
});

it("updates cached rows whose spacing or setup handoff changed without new content", () => {
  const working: MessagesTimelineRow = {
    kind: "working",
    id: "working",
    createdAt: "2026-01-01T00:00:00Z",
    continuesWorkLog: true,
  };
  const snapshot = setupSnapshot({ phase: "failed", endedAt: "2026-01-01T00:01:00Z" });
  const setup: MessagesTimelineRow = {
    kind: "worktree-setup",
    id: "setup",
    createdAt: snapshot.startedAt,
    snapshot,
    embedded: false,
  };
  const cached = computeStableMessagesTimelineRows([setup, working], {
    result: [],
    byId: new Map(),
  });
  const { continuesWorkLog: _continued, ...settledWorking } = working;
  const next = computeStableMessagesTimelineRows(
    [{ ...setup, embedded: true }, settledWorking],
    cached,
  );
  expect(next.result).toEqual([{ ...setup, embedded: true }, settledWorking]);
});
