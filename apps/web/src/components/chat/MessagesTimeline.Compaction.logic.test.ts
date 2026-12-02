import {
  TurnItemId,
  RuntimeRequestId,
  type OrchestrationV2ProjectedTurnItem,
  RunId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { deriveTimelineEntriesFromVisibleTurnItems } from "../../session-logic";
import { makeStreamingTimelineFixture } from "../../test-fixtures";
import { describe, expect, it } from "vite-plus/test";
import {
  computeStableMessagesTimelineRows,
  deriveMessagesTimelineRows,
  type MessagesTimelineRow,
} from "./MessagesTimeline.logic";

function compactionTriggerFixture() {
  const fixture = makeStreamingTimelineFixture();
  const [history0, history1, history2, liveUser, , liveAssistant] = fixture.visibleTurnItems;
  if (liveUser?.item.type !== "user_message" || liveAssistant?.item.type !== "assistant_message")
    throw new Error("Expected live fixture items");
  const compactPrompt = (idleCompaction: "beforeCacheExpires" | "onReturn" | undefined) => ({
    ...liveUser,
    item: { ...liveUser.item, text: "/compact", idleCompaction },
  });
  const compaction = {
    ...liveAssistant,
    item: {
      ...liveAssistant.item,
      type: "compaction" as const,
      driver: null,
      beforeTokenCount: 899_000,
    },
  };
  const rowsFor = ({
    visibleTurnItems,
    isWorking = true,
  }: {
    visibleTurnItems: OrchestrationV2ProjectedTurnItem[];
    isWorking?: boolean;
  }) =>
    deriveMessagesTimelineRows({
      timelineEntries: deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: [history0!, history1!, history2!, ...visibleTurnItems],
        optimisticMessages: [],
      }),
      isWorking,
      runningRunId: fixture.runId,
      latestRun: {
        runId: fixture.runId,
        status: isWorking ? "running" : "completed",
        startedAt: fixture.time(5),
        completedAt: isWorking ? null : fixture.time(9),
      },
      activeTurnStartedAt: fixture.time(5),
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });
  const continuedAssistant = {
    ...liveAssistant,
    item: { ...liveAssistant.item, id: TurnItemId.make("continued") },
  };
  return { compactPrompt, compaction, continuedAssistant, rowsFor };
}

function afterHistory(rows: ReadonlyArray<MessagesTimelineRow>) {
  return rows.slice(rows.findIndex((row) => row.id.includes("history-assistant")) + 1);
}

function expectDistinctCompactionRetries(
  { rowsFor, compaction }: ReturnType<typeof compactionTriggerFixture>,
  prompt: ReturnType<ReturnType<typeof compactionTriggerFixture>["compactPrompt"]>,
) {
  const retries = rowsFor({
    visibleTurnItems: [
      prompt,
      {
        ...compaction,
        item: { ...compaction.item, status: "failed", summary: "retry needed" },
      },
      {
        ...compaction,
        item: {
          ...compaction.item,
          id: TurnItemId.make("retry-compaction"),
          status: "completed",
        },
      },
    ],
    isWorking: false,
  }).filter((row) => row.kind === "context-compaction");
  expect(retries).toHaveLength(2);
  expect(retries[0]).toMatchObject({ failed: true, failure: "retry needed" });
  expect(new Set(retries.map((row) => row.id)).size).toBe(2);
  const stable = computeStableMessagesTimelineRows(retries, { result: [], byId: new Map() });
  expect(computeStableMessagesTimelineRows(retries, stable).result).toEqual(retries);
}

describe("deriveMessagesTimelineRows", () => {
  it.each([false, true])(
    "gives live compaction the activity slot and restores Thinking (runless: %s)",
    (runless) => {
      const fixture = makeStreamingTimelineFixture();
      const last = fixture.visibleTurnItems.at(-1)!;
      if (last.item.type !== "assistant_message") throw new Error("Expected assistant fixture");
      const compact = {
        ...last,
        item: {
          ...last.item,
          type: "compaction" as const,
          status: "running" as const,
          driver: null,
          beforeTokenCount: 899_000,
        },
      };
      const input = {
        isWorking: true,
        runningRunId: fixture.runId,
        activeTurnStartedAt: fixture.time(5),
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      };
      const runningEntries = deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: [...fixture.visibleTurnItems.slice(0, -1), compact],
        optimisticMessages: [],
      });
      const runningRows = deriveMessagesTimelineRows({
        ...input,
        runningRunId: runless ? null : fixture.runId,
        runlessWorkActive: runless,
        timelineEntries: runless
          ? runningEntries.map((entry) =>
              entry.kind === "work" ? { ...entry, entry: { ...entry.entry, runId: null } } : entry,
            )
          : runningEntries,
      });
      expect(runningRows.find((row) => row.kind === "context-compaction")).toMatchObject({
        active: true,
        label: "Compacting context",
      });
      expect(runningRows.some((row) => row.kind === "thinking")).toBe(false);

      const completedRows = deriveMessagesTimelineRows({
        ...input,
        timelineEntries: deriveTimelineEntriesFromVisibleTurnItems({
          visibleTurnItems: [
            ...fixture.visibleTurnItems.slice(0, -1),
            {
              ...compact,
              item: { ...compact.item, status: "completed", afterTokenCount: 19_000 },
            },
          ],
          optimisticMessages: [],
        }),
      });
      expect(completedRows.find((row) => row.kind === "context-compaction")).toMatchObject({
        active: false,
        label: "Context compacted 899K → 19K tokens",
        tokenCounts: { before: "899K", after: "19K" },
      });
      expect(completedRows.at(-1)?.kind).toBe("thinking");

      const settledRows = deriveMessagesTimelineRows({
        ...input,
        isWorking: false,
        timelineEntries: runningEntries,
      });
      expect(settledRows.find((row) => row.kind === "context-compaction")).toMatchObject({
        active: false,
      });
      const stable = computeStableMessagesTimelineRows(runningRows, {
        result: [],
        byId: new Map(),
      });
      expect(computeStableMessagesTimelineRows(settledRows, stable).result).toEqual(settledRows);
    },
  );

  it("shows each compaction trigger as one live status, then a reasoned token divider", () => {
    const fixture = compactionTriggerFixture();
    const { compactPrompt, compaction, continuedAssistant, rowsFor } = fixture;

    // Only compacting on return holds a sent message back, so only it speaks through the working
    // row; the others keep their live divider.
    for (const [reason, live, title] of [
      [
        "beforeCacheExpires",
        {
          kind: "context-compaction",
          active: true,
          label: "Compacting before the cache expires…",
        },
        "Auto-compacted before cache expiry",
      ],
      ["onReturn", { kind: "working", compacting: true }, "Context compacted before sending"],
      [undefined, { kind: "context-compaction", active: true }, undefined],
    ] as const) {
      const prompt = compactPrompt(reason);
      for (const rows of [
        rowsFor({ visibleTurnItems: [prompt] }),
        rowsFor({ visibleTurnItems: [prompt, compaction] }),
      ]) {
        const liveRows = afterHistory(rows);
        expect(liveRows).toMatchObject([live]);
      }
      const terminalCompaction = {
        ...compaction,
        item: { ...compaction.item, status: "completed" as const, afterTokenCount: 19_000 },
      };
      const completed = rowsFor({
        visibleTurnItems: [prompt, terminalCompaction],
        isWorking: false,
      });
      const liveRows = afterHistory(completed);
      expect(liveRows).toMatchObject([
        {
          kind: "context-compaction",
          active: false,
          tokenCounts: { before: "899K", after: "19K" },
        },
      ]);
      expect(liveRows[0]?.kind === "context-compaction" ? liveRows[0].title : null).toBe(title);
      const finishingRows = rowsFor({ visibleTurnItems: [prompt, terminalCompaction] });
      const finishingLiveRows = afterHistory(finishingRows);
      expect(finishingLiveRows).toEqual(liveRows);
      const continuingRows = rowsFor({
        visibleTurnItems: [prompt, terminalCompaction, continuedAssistant],
      });
      expect(continuingRows.filter((row) => row.kind === "context-compaction")).toHaveLength(1);
      expect(continuingRows.filter((row) => row.kind === "working")).toMatchObject([
        { kind: "working" },
      ]);
      expect(continuingRows.some((row) => row.kind === "working" && row.compacting)).toBe(false);
      expectDistinctCompactionRetries(fixture, prompt);
    }
  });

  it.each(["/compact", "Continue"])(
    "keeps a completed compaction divider visible while other settled work folds for %s",
    (promptText) => {
      const fixture = makeStreamingTimelineFixture();
      const [, , , liveUser, liveWork, liveAssistant] = fixture.visibleTurnItems;
      if (
        liveUser?.item.type !== "user_message" ||
        liveAssistant?.item.type !== "assistant_message" ||
        !liveWork
      )
        throw new Error("Expected live fixture items");
      const rows = deriveMessagesTimelineRows({
        timelineEntries: deriveTimelineEntriesFromVisibleTurnItems({
          visibleTurnItems: [
            { ...liveUser, item: { ...liveUser.item, text: promptText } },
            liveWork,
            {
              ...liveAssistant,
              item: {
                ...liveAssistant.item,
                type: "compaction",
                driver: null,
                status: "completed",
                beforeTokenCount: 100_000,
                afterTokenCount: 20_000,
              },
            },
          ],
          optimisticMessages: [],
        }),
        isWorking: false,
        latestRun: {
          runId: fixture.runId,
          status: "completed",
          startedAt: fixture.time(5),
          completedAt: fixture.time(8),
        },
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });
      expect(rows.filter((row) => row.kind === "turn-fold")).toHaveLength(1);
      expect(rows.some((row) => row.kind === "work")).toBe(false);
      expect(rows.filter((row) => row.kind === "context-compaction")).toMatchObject([
        { active: false, tokenCounts: { before: "100K", after: "20K" } },
      ]);
      if (promptText === "/compact") {
        expect(rows.some((row) => row.kind === "message")).toBe(false);
      }
    },
  );

  it("keeps only the latest compaction divider visible when a turn that compacted twice folds", () => {
    const fixture = makeStreamingTimelineFixture();
    const [, , , liveUser, liveWork, liveAssistant] = fixture.visibleTurnItems;
    if (liveUser?.item.type !== "user_message" || liveAssistant?.item.type !== "assistant_message")
      throw new Error("Expected live fixture items");
    if (!liveWork) throw new Error("Expected live work");
    const assistantItem = liveAssistant.item;
    const compaction = ({
      id,
      position,
      before,
      after,
    }: {
      id: string;
      position: number;
      before: number;
      after: number;
    }) => ({
      ...liveAssistant,
      position,
      sourceItemId: TurnItemId.make(id),
      item: {
        ...assistantItem,
        id: TurnItemId.make(id),
        type: "compaction" as const,
        driver: null,
        status: "completed" as const,
        beforeTokenCount: before,
        afterTokenCount: after,
      },
    });
    const timelineEntries = deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: [
        liveUser,
        compaction({ id: "first-compaction", position: 4, before: 100_000, after: 20_000 }),
        { ...liveWork, position: 5 },
        compaction({ id: "second-compaction", position: 6, before: 90_000, after: 30_000 }),
      ],
      optimisticMessages: [],
    });
    const rowsFor = (expandedRunIds?: ReadonlySet<RunId>) =>
      deriveMessagesTimelineRows({
        timelineEntries,
        isWorking: false,
        latestRun: {
          runId: fixture.runId,
          status: "completed",
          startedAt: fixture.time(5),
          completedAt: fixture.time(8),
        },
        turnDiffSummaries: [],
        supportsConversationRollback: false,
        ...(expandedRunIds ? { expandedRunIds } : {}),
      });
    const collapsed = rowsFor();
    expect(collapsed.filter((row) => row.kind === "turn-fold")).toHaveLength(1);
    expect(collapsed.some((row) => row.kind === "work")).toBe(false);
    expect(collapsed.filter((row) => row.kind === "context-compaction")).toMatchObject([
      { tokenCounts: { before: "90K", after: "30K" } },
    ]);
    const expanded = rowsFor(new Set([fixture.runId]));
    expect(expanded.filter((row) => row.kind === "context-compaction")).toMatchObject([
      { tokenCounts: { before: "100K", after: "20K" } },
      { tokenCounts: { before: "90K", after: "30K" } },
    ]);
  });

  it("folds an answered compact-on-return question into its compaction row", () => {
    const fixture = makeStreamingTimelineFixture();
    const [history0, history1, history2, liveUser, liveWork, liveAssistant] =
      fixture.visibleTurnItems;
    if (liveWork?.item.type !== "dynamic_tool" || liveAssistant?.item.type !== "assistant_message")
      throw new Error("Expected live fixture items");
    const { toolName: _toolName, input: _input, output: _output, ...workBase } = liveWork.item;
    const question =
      "This session is 1h 5m old and uses 412,000 tokens. Compact it before continuing?";
    const requestId = RuntimeRequestId.make("resume-compaction");
    const answered = {
      ...liveWork,
      item: {
        ...workBase,
        type: "user_input_request" as const,
        requestId,
        questions: [],
        questionAnswer: {
          requestId,
          questionTextById: { resume: question },
          answers: { resume: "Compact and continue" },
          attachmentsByQuestionId: {},
        },
      },
    };
    const assistantItem = liveAssistant.item;
    // The answer can come long after the turn starts; the row times the compaction itself.
    const compactionStartedAt = DateTime.makeUnsafe(fixture.time(65));
    const compactionAt = (status: "running" | "completed") => ({
      ...liveAssistant,
      item: {
        ...assistantItem,
        type: "compaction" as const,
        status,
        driver: null,
        startedAt: compactionStartedAt,
      },
    });
    const rowsFor = (status: "running" | "completed", laterCompaction = false) =>
      deriveMessagesTimelineRows({
        timelineEntries: deriveTimelineEntriesFromVisibleTurnItems({
          visibleTurnItems: [
            history0!,
            history1!,
            history2!,
            liveUser!,
            answered,
            compactionAt(laterCompaction ? "completed" : status),
            ...(laterCompaction
              ? [
                  {
                    ...compactionAt(status),
                    item: {
                      ...compactionAt(status).item,
                      id: TurnItemId.make("later-compaction"),
                    },
                  },
                ]
              : []),
          ],
          optimisticMessages: [],
        }),
        isWorking: status === "running",
        runningRunId: fixture.runId,
        activeTurnStartedAt: fixture.time(5),
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });
    const liveRows = (status: "running" | "completed") => {
      const rows = rowsFor(status);
      return rows.slice(rows.findIndex((row) => row.id.includes("live-user")) + 1);
    };
    expect(liveRows("running")).toMatchObject([
      { kind: "working", compacting: true, createdAt: DateTime.formatIso(compactionStartedAt) },
    ]);
    expect(liveRows("completed")).toMatchObject([
      { kind: "context-compaction", title: "Context compacted after 1h 5m idle" },
    ]);
    const laterRows = rowsFor("running", true);
    const dividers = laterRows.filter((row) => row.kind === "context-compaction");
    expect(dividers).toHaveLength(2);
    expect(dividers[0]).toMatchObject({
      title: "Context compacted after 1h 5m idle",
      active: false,
    });
    expect(dividers[1]).toMatchObject({ active: true });
    expect(dividers[1]).not.toHaveProperty("title");
    expect(laterRows.some((row) => row.kind === "working" && row.compacting !== undefined)).toBe(
      false,
    );
  });

  it("shows a skipped compaction as stopped, without a separate interrupted divider", () => {
    const fixture = makeStreamingTimelineFixture();
    const [history0, history1, history2, liveUser, , liveAssistant] = fixture.visibleTurnItems;
    if (liveUser?.item.type !== "user_message" || liveAssistant?.item.type !== "assistant_message")
      throw new Error("Expected live fixture items");
    const prompt = {
      ...liveUser,
      item: { ...liveUser.item, text: "/compact", idleCompaction: "onReturn" as const },
    };
    const compaction = {
      ...liveAssistant,
      item: {
        ...liveAssistant.item,
        type: "compaction" as const,
        status: "interrupted" as const,
        driver: null,
      },
    };
    const interruptResult = {
      ...liveAssistant,
      item: {
        ...liveAssistant.item,
        id: TurnItemId.make("interrupt-result"),
        type: "run_interrupt_result" as const,
        status: "interrupted" as const,
        message: "Skipped compaction to send a queued message",
      },
    };
    const liveRowsFor = (visibleTurnItems: OrchestrationV2ProjectedTurnItem[]) => {
      const rows = deriveMessagesTimelineRows({
        timelineEntries: deriveTimelineEntriesFromVisibleTurnItems({
          visibleTurnItems: [history0!, history1!, history2!, ...visibleTurnItems],
          optimisticMessages: [],
        }),
        isWorking: false,
        latestRun: {
          runId: fixture.runId,
          status: "interrupted",
          startedAt: fixture.time(5),
          completedAt: fixture.time(9),
        },
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });
      return rows.slice(rows.findIndex((row) => row.id.includes("history-assistant")) + 1);
    };

    expect(liveRowsFor([prompt, compaction, interruptResult])).toMatchObject([
      { kind: "context-compaction", label: "Context compaction stopped" },
    ]);
    // Stopped before the provider started: no compaction row says so, so the interrupt stays.
    expect(liveRowsFor([prompt, interruptResult]).map((row) => row.id)).toContain(
      "interrupt-result",
    );
  });
});
