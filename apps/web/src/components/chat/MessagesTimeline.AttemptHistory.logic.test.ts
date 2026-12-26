import { NodeId, RunAttemptId, RunId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import type { TimelineEntry } from "../../session-logic";
import { describe, expect, it } from "vite-plus/test";
import { deriveMessagesTimelineRows } from "./MessagesTimeline.logic";
import { timelineMessage, timelineWork } from "./MessagesTimelineTestKit";

function supersededRunHistory() {
  const runId = "run-steered" as never;
  const supersededAttemptId = "attempt-1" as never;
  const activeAttemptId = "attempt-2" as never;
  const supersededAttempt = {
    id: supersededAttemptId,
    runId,
    attemptOrdinal: 1,
    rootNodeId: "node-attempt-1" as never,
    status: "superseded" as const,
    completedAt: null,
  };
  const activeAttempt = {
    id: activeAttemptId,
    runId,
    attemptOrdinal: 2,
    rootNodeId: "node-attempt-2" as never,
    status: "running" as const,
    completedAt: null,
  };
  const timelineEntries = [
    {
      id: "context-handoff-entry",
      kind: "event" as const,
      createdAt: "2026-01-01T00:00:00Z",
      attempt: supersededAttempt,
      projectedItem: {
        item: { type: "handoff", runId },
      } as never,
    },
    {
      ...timelineMessage({
        id: "initial-user-entry",
        messageId: "initial-user",
        createdAt: "2026-01-01T00:00:00Z",
        role: "user" as const,
        text: "Build it",
        runId,
        inputIntent: "turn_start" as const,
      }),
      attempt: supersededAttempt,
    },
    {
      ...timelineMessage({
        id: "superseded-assistant-entry",
        messageId: "superseded-assistant",
        createdAt: "2026-01-01T00:00:02Z",
        role: "assistant" as const,
        text: "Partial old response",
        runId,
        updatedAt: "2026-01-01T00:00:03Z",
      }),
      attempt: supersededAttempt,
    },
    {
      ...timelineWork({
        id: "superseded-work-entry",
        entryId: "superseded-work",
        createdAt: "2026-01-01T00:00:04Z",
        runId,
        label: "Old command",
        tone: "tool" as const,
        projectedItem: {
          sourceItemId: "old-work-anchor",
          item: {
            type: "command_execution",
            deferredWork: { cursor: "old-work", itemCount: 200, lastOrdinal: 200 },
          },
        } as never,
      }),
      attempt: supersededAttempt,
    },
    {
      id: "superseded-thread-created-entry",
      kind: "event" as const,
      createdAt: "2026-01-01T00:00:04.500Z",
      attempt: supersededAttempt,
      projectedItem: {
        item: {
          type: "thread_created",
        },
      } as never,
    },
    {
      ...timelineMessage({
        id: "steer-user-entry",
        messageId: "steer-user",
        createdAt: "2026-01-01T00:00:05Z",
        role: "user" as const,
        text: "Change direction",
        runId,
        inputIntent: "steer" as const,
      }),
      attempt: activeAttempt,
    },
    {
      ...timelineMessage({
        id: "active-assistant-entry",
        messageId: "active-assistant",
        createdAt: "2026-01-01T00:00:06Z",
        role: "assistant" as const,
        text: "Current response",
        runId,
        updatedAt: "2026-01-01T00:00:07Z",
        streaming: true,
      }),
      attempt: activeAttempt,
    },
  ];
  const common = {
    timelineEntries,
    latestRun: {
      runId,
      status: "running" as const,
      startedAt: "2026-01-01T00:00:00Z",
      completedAt: null,
    },
    isWorking: false,
    turnDiffSummaries: [],
    supportsConversationRollback: false,
  };
  return { runId, supersededAttemptId, timelineEntries, common };
}

describe("v2 run and attempt history", () => {
  it("collapses only output from a superseded V2 attempt within the active logical run", () => {
    const { runId, supersededAttemptId, timelineEntries, common } = supersededRunHistory();

    const collapsedRows = deriveMessagesTimelineRows(common);
    expect(collapsedRows.map((row) => row.id)).toEqual([
      "context-handoff-entry",
      "initial-user-entry",
      `attempt-fold:${supersededAttemptId}`,
      "superseded-thread-created-entry",
      "steer-user-entry",
      "active-assistant-entry",
    ]);
    expect(collapsedRows.find((row) => row.kind === "attempt-fold")).toMatchObject({
      attemptId: supersededAttemptId,
      runId,
      label: "Superseded attempt",
      expanded: false,
      deferredWorkItemIds: ["old-work-anchor"],
    });

    const expandedRows = deriveMessagesTimelineRows({
      ...common,
      expandedAttemptIds: new Set([supersededAttemptId]),
    });
    expect(expandedRows.map((row) => row.id)).toEqual([
      "context-handoff-entry",
      "initial-user-entry",
      `attempt-fold:${supersededAttemptId}`,
      "superseded-assistant-entry",
      "superseded-work-entry",
      "superseded-thread-created-entry",
      "steer-user-entry",
      "active-assistant-entry",
    ]);
    const settledRows = deriveMessagesTimelineRows({
      ...common,
      latestRun: { ...common.latestRun, status: "completed", completedAt: "2026-01-01T00:00:08Z" },
      timelineEntries: timelineEntries.map((entry) =>
        entry.kind === "message" && entry.id === "active-assistant-entry"
          ? { ...entry, message: { ...entry.message, streaming: false } }
          : entry,
      ),
      expandedRunIds: new Set([runId]),
    });
    expect(settledRows.find((row) => row.kind === "attempt-fold")).toMatchObject({
      deferredWorkItemIds: ["old-work-anchor"],
    });
    expect(
      settledRows
        .filter((row) => row.kind === "turn-fold")
        .flatMap((row) => row.deferredWorkItemIds ?? []),
    ).not.toContain("old-work-anchor");
    const deferredTailRows = deriveMessagesTimelineRows({
      ...common,
      timelineEntries: [
        timelineEntries[0]!,
        timelineEntries[2]!,
        timelineEntries[1]!,
        ...timelineEntries.slice(3),
      ].map((entry) => ({
        ...entry,
        attempt:
          entry.attempt.id === supersededAttemptId
            ? { ...entry.attempt, completedAt: DateTime.makeUnsafe("2026-01-01T00:00:08Z") }
            : entry.attempt,
        ...(entry.id === "superseded-assistant-entry"
          ? {
              projectedItem: {
                item: {
                  type: "assistant_message",
                  ordinal: 2,
                  status: "completed",
                  completedAt: DateTime.makeUnsafe("2026-01-01T00:00:03Z"),
                },
              } as never,
            }
          : {}),
      })),
    });
    expect(deferredTailRows.some((row) => row.kind === "attempt-fold")).toBe(true);
  });

  describe("a steer that supersedes an attempt", () => {
    const runId = RunId.make("run-steered");
    const at = (second: number) => `2026-01-01T00:00:${String(second).padStart(2, "0")}Z`;
    const supersededAttempt = {
      id: RunAttemptId.make("attempt-1"),
      runId,
      attemptOrdinal: 1,
      rootNodeId: NodeId.make("node-attempt-1"),
      status: "superseded" as const,
      completedAt: DateTime.makeUnsafe(at(10)),
    };
    const nextAttempt = {
      id: RunAttemptId.make("attempt-2"),
      runId,
      attemptOrdinal: 2,
      rootNodeId: NodeId.make("node-attempt-2"),
      status: "completed" as const,
      completedAt: DateTime.makeUnsafe(at(14)),
    };
    const assistantEntry = (
      id: string,
      attempt: typeof supersededAttempt | typeof nextAttempt,
      completedSecond: number,
      phase?: "commentary" | "partial_answer" | "final_answer",
    ): TimelineEntry =>
      timelineMessage({
        id,
        messageId: id,
        createdAt: at(2),
        attempt,
        projectedItem: {
          item: {
            type: "assistant_message",
            ...(phase === undefined ? {} : { phase }),
            status: "completed",
            completedAt: DateTime.makeUnsafe(at(completedSecond)),
          },
        } as never,
        role: "assistant",
        text: `${id} text`,
        runId,
        updatedAt: at(completedSecond),
      });
    const rowsFor = ({
      replyCompletedSecond,
      runStatus,
      toolCallVisibility,
      phase,
      nativeSteer = false,
    }: {
      replyCompletedSecond: number;
      runStatus: "running" | "completed";
      toolCallVisibility: "showAll" | "zen";
      phase: "commentary" | "partial_answer" | "final_answer" | undefined;
      nativeSteer?: boolean;
    }) =>
      deriveMessagesTimelineRows({
        toolCallVisibility,
        timelineEntries: (
          [
            timelineMessage({
              id: "initial-user-entry",
              messageId: "initial-user",
              createdAt: at(0),
              attempt: supersededAttempt,
              role: "user",
              text: "Build it",
              runId,
              inputIntent: "turn_start",
            }),
            timelineWork({
              id: "old-work-entry",
              entryId: "old-work",
              createdAt: at(1),
              attempt: supersededAttempt,
              runId,
              label: "Read",
              tone: "tool",
            }),
            assistantEntry("status-entry", supersededAttempt, 1, "commentary"),
            assistantEntry("old-reply-entry", supersededAttempt, replyCompletedSecond, phase),
            timelineMessage({
              id: "steer-user-entry",
              messageId: "steer-user",
              createdAt: at(10),
              attempt: nextAttempt,
              role: "user",
              text: "What are you working on?",
              runId,
              inputIntent: "steer",
            }),
            assistantEntry("new-reply-entry", nextAttempt, 14),
          ] satisfies ReadonlyArray<TimelineEntry>
        ).map((entry) => (nativeSteer ? { ...entry, attempt: nextAttempt } : entry)),
        latestRun: {
          runId,
          status: runStatus,
          startedAt: at(0),
          completedAt: runStatus === "completed" ? at(14) : null,
        },
        isWorking: false,
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });

    it.each([
      ["final_answer", 4, true],
      ["final_answer", 11, true],
      ["commentary", 4, false],
      ["commentary", 11, false],
      ["partial_answer", 11, false],
      [undefined, 4, true],
      [undefined, 11, false],
    ] as const)(
      "retains phase %s ending at %s only when it is a final reply: %s",
      (phase, completedSecond, retained) => {
        for (const runStatus of ["running", "completed"] as const) {
          for (const visibility of ["showAll", "zen"] as const) {
            const rows = rowsFor({
              replyCompletedSecond: completedSecond,
              runStatus,
              toolCallVisibility: visibility,
              phase,
            });
            expect(rows.some((row) => row.id === "old-reply-entry")).toBe(retained);
            if (phase !== undefined && runStatus === "completed") {
              const nativeRows = rowsFor({
                replyCompletedSecond: completedSecond,
                runStatus,
                toolCallVisibility: visibility,
                phase,
                nativeSteer: true,
              });
              expect(nativeRows.some((row) => row.id === "old-reply-entry")).toBe(retained);
              expect(nativeRows.some((row) => row.id === "status-entry")).toBe(false);
            }
            if (runStatus === "completed") {
              expect(rows.some((row) => row.id === "status-entry")).toBe(false);
            }
          }
        }
      },
    );
  });
});
