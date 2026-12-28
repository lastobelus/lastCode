import { ThreadId, NodeId, MessageId, RunId } from "@t3tools/contracts/baseSchemas";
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
      "fold:Worked for 8s",
      "work",
      "assistant:resume-answer",
    ]);
  });
});
