import {
  ThreadId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  TurnItemId,
  type OrchestrationV2TurnItem,
  MessageId,
  RunId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { deriveTimelineEntriesFromVisibleTurnItems } from "../../session-logic";
import { describe, expect, it } from "vite-plus/test";
import { deriveMessagesTimelineRows, type MessagesTimelineRow } from "./MessagesTimeline.logic";
import { completedTurnItemBuilder, localTurnItems } from "./MessagesTimelineTestKit";

function runlessSubagentTurns() {
  const threadId = ThreadId.make("subagent-child");
  const rootNodeId = NodeId.make("task-root");
  const at = (second: number) =>
    DateTime.makeUnsafe(new Date(Date.UTC(2026, 8, 25, 22, 51, second)).toISOString());
  const base = completedTurnItemBuilder({ threadId, runId: null, nodeId: rootNodeId, at });
  const prompt = ({ id, ordinal, second }: { id: string; ordinal: number; second: number }) => ({
    ...base({ id: id, ordinal: ordinal, second: second }),
    type: "user_message" as const,
    messageId: MessageId.make(id),
    text: `Prompt ${id}`,
    attachments: [],
    inputIntent: "turn_start" as const,
    createdBy: "agent" as const,
    creationSource: "provider" as const,
  });
  const answer = ({ id, ordinal, second }: { id: string; ordinal: number; second: number }) => ({
    ...base({ id: id, ordinal: ordinal, second: second }),
    type: "assistant_message" as const,
    messageId: MessageId.make(id),
    text: `Answer ${id}`,
    streaming: false,
  });
  type ResumeState = "running" | "completed" | "failed";
  const items = (resume: ResumeState) =>
    localTurnItems(threadId, [
      prompt({ id: "launch", ordinal: 1, second: 0 }),
      {
        ...base({ id: "launch-ls", ordinal: 2, second: 4 }),
        type: "command_execution" as const,
        input: "ls src",
      },
      {
        ...base({ id: "launch-thinking", ordinal: 3, second: 8 }),
        type: "reasoning" as const,
        title: "Thinking",
        text: "Not there.",
        streaming: false,
      },
      answer({ id: "launch-answer", ordinal: 4, second: 8 }),
      prompt({ id: "resume", ordinal: 5, second: 72 }),
      {
        ...base({ id: "resume-ls", ordinal: 6, second: 77 }),
        type: "command_execution" as const,
        input: "ls src",
        status: resume === "running" ? ("running" as const) : ("completed" as const),
        completedAt: resume === "running" ? null : at(77),
      },
      ...(resume === "failed"
        ? [
            {
              ...base({ id: "resume-error", ordinal: 7, second: 80 }),
              type: "error" as const,
              status: "failed" as const,
              failure: {
                class: "provider_error" as const,
                message: "Subagent failed",
                code: null,
                retryable: null,
              },
            },
          ]
        : []),
      ...(resume === "running" ? [] : [answer({ id: "resume-answer", ordinal: 8, second: 80 })]),
    ]);
  const rows = (input: {
    resume: ResumeState;
    working: boolean;
    expandedRunIds?: ReadonlySet<RunId>;
  }) =>
    deriveMessagesTimelineRows({
      timelineEntries: deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: items(input.resume),
        optimisticMessages: [],
      }),
      latestRun: null,
      isWorking: input.working,
      runlessWorkActive: input.working,
      ...(input.expandedRunIds === undefined ? {} : { expandedRunIds: input.expandedRunIds }),
      activeTurnStartedAt: input.working ? DateTime.formatIso(at(72)) : null,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });
  const shape = (timeline: ReadonlyArray<MessagesTimelineRow>) =>
    timeline.map((row) =>
      row.kind === "turn-fold"
        ? `fold:${row.label}`
        : row.kind === "message"
          ? `${row.message.role}:${row.message.id}`
          : row.kind,
    );
  return { rows, shape };
}

describe("deriveMessagesTimelineRows", () => {
  it("folds each run of a provider-native subagent thread like a normal turn", () => {
    const { rows, shape } = runlessSubagentTurns();

    const settled = rows({ resume: "completed", working: false });
    expect(shape(settled)).toEqual([
      "user:launch",
      "fold:Worked for 8s",
      "assistant:launch-answer",
      "user:resume",
      "fold:Worked for 8s",
      "assistant:resume-answer",
    ]);

    const launchFold = settled.find((row) => row.kind === "turn-fold");
    if (launchFold?.kind !== "turn-fold") throw new Error("Expected the launch fold");
    const expanded = rows({
      resume: "completed",
      working: false,
      expandedRunIds: new Set([launchFold.runId]),
    });
    expect(shape(expanded)).toEqual([
      "user:launch",
      "fold:Worked for 8s",
      "work-toggle",
      "assistant:launch-answer",
      "user:resume",
      "fold:Worked for 8s",
      "assistant:resume-answer",
    ]);

    expect(shape(rows({ resume: "running", working: true }))).toEqual([
      "user:launch",
      "fold:Worked for 8s",
      "assistant:launch-answer",
      "user:resume",
      "working",
      "work-live",
    ]);

    expect(shape(rows({ resume: "failed", working: false }))).toEqual([
      "user:launch",
      "fold:Worked for 8s",
      "assistant:launch-answer",
      "user:resume",
      "work",
      "work",
      "assistant:resume-answer",
    ]);
  });
});

describe("subagent continued by a later turn", () => {
  const threadId = ThreadId.make("parent-thread");
  const run1 = RunId.make("run-1");
  const run2 = RunId.make("run-2");
  const at = (second: number) =>
    DateTime.makeUnsafe(`2026-10-09T10:00:${String(second).padStart(2, "0")}Z`);
  const base = (id: string, runId: RunId, ordinal: number, second: number) => ({
    id: TurnItemId.make(id),
    threadId,
    runId,
    nodeId: null,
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
  const user = (id: string, runId: RunId, ordinal: number, second: number) => ({
    ...base(id, runId, ordinal, second),
    type: "user_message" as const,
    messageId: MessageId.make(id),
    createdBy: "user" as const,
    creationSource: "web" as const,
    inputIntent: "turn_start" as const,
    text: `Prompt ${id}`,
    attachments: [],
  });
  const assistant = (id: string, runId: RunId, ordinal: number, second: number) => ({
    ...base(id, runId, ordinal, second),
    type: "assistant_message" as const,
    messageId: MessageId.make(id),
    text: `Answer ${id}`,
    streaming: false,
  });
  const reasoning = (id: string, runId: RunId, ordinal: number, second: number) => ({
    ...base(id, runId, ordinal, second),
    type: "reasoning" as const,
    text: "Thinking",
    streaming: false,
  });
  const items: OrchestrationV2TurnItem[] = [
    user("prompt-1", run1, 1_000_001, 0),
    reasoning("reasoning-1", run1, 1_000_002, 1),
    {
      ...base("subagent", run2, 1_000_003, 2),
      completedAt: at(40),
      updatedAt: at(40),
      type: "subagent",
      subagentId: NodeId.make("subagent"),
      origin: "provider_native",
      driver: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      childThreadId: null,
      prompt: "Research the bug",
      result: "Found it",
    },
    assistant("answer-1", run1, 1_000_004, 3),
    user("prompt-2", run2, 2_000_001, 30),
    reasoning("reasoning-2", run2, 2_000_002, 31),
    assistant("answer-2", run2, 2_000_003, 32),
    {
      ...base("send-message", run2, 2_000_004, 33),
      type: "dynamic_tool",
      toolName: "SendMessage",
      input: { to: "subagent" },
      output: "Sent",
    },
    assistant("closing-2", run2, 2_000_005, 41),
  ];

  it("keeps each turn's fold between its own prompt and answer", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: items.map((item) => ({
          position: item.ordinal,
          visibility: "local",
          sourceThreadId: threadId,
          sourceItemId: item.id,
          item,
        })),
        optimisticMessages: [],
      }),
      latestRun: {
        runId: run2,
        status: "completed",
        startedAt: DateTime.formatIso(at(30)),
        completedAt: DateTime.formatIso(at(41)),
      },
      isWorking: false,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });
    expect(rows.map((row) => row.id)).toEqual([
      "prompt-1",
      `turn-fold:${run1}`,
      "answer-1",
      "prompt-2",
      `turn-fold:${run2}`,
      "closing-2",
    ]);
  });
});
