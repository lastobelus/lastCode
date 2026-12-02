import {
  ThreadId,
  NodeId,
  RunAttemptId,
  TurnItemId,
  type OrchestrationV2ProjectedTurnItem,
  MessageId,
  RunId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { deriveTimelineEntriesFromVisibleTurnItems } from "../../session-logic";
import { describe, expect, it } from "vite-plus/test";
import { deriveMessagesTimelineRows, workEntryDisplayLabel } from "./MessagesTimeline.logic";
import { timelineWork, timelineMessage } from "./MessagesTimelineTestKit";

describe("v2 run and attempt history", () => {
  it("hides the interruption request while keeping intervening work and the result", () => {
    const runId = "turn-1" as never;
    const interruptEvent = (type: "run_interrupt_request" | "run_interrupt_result") => ({
      position: type === "run_interrupt_request" ? 0 : 2,
      visibility: "local" as const,
      sourceThreadId: "thread-1" as never,
      sourceItemId: `item-${type}` as never,
      item: {
        id: `item-${type}`,
        threadId: "thread-1",
        runId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: type === "run_interrupt_request" ? 0 : 2,
        status: "completed",
        title: null,
        startedAt: null,
        completedAt: null,
        updatedAt: {},
        type,
        message: type === "run_interrupt_request" ? "Stopping" : "Stopped",
      },
    });
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "interrupt-request",
          kind: "event",
          createdAt: "2026-01-01T00:00:01Z",
          projectedItem: interruptEvent("run_interrupt_request") as never,
        },
        timelineWork({
          id: "work-entry",
          entryId: "work-1",
          createdAt: "2026-01-01T00:00:02Z",
          runId,
          label: "Finishing tool output",
          tone: "tool",
        }),
        {
          id: "interrupt-result",
          kind: "event",
          createdAt: "2026-01-01T00:00:03Z",
          projectedItem: interruptEvent("run_interrupt_result") as never,
        },
      ],
      latestRun: {
        runId,
        status: "interrupted",
        startedAt: "2026-01-01T00:00:00Z",
        completedAt: "2026-01-01T00:00:03Z",
      },
      isWorking: false,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    expect(rows.map((row) => row.id)).toEqual(["work-entry", "interrupt-result"]);
    expect(rows.some((row) => row.kind === "turn-fold")).toBe(false);

    const stoppedRows = deriveMessagesTimelineRows({
      timelineEntries: [
        timelineWork({
          id: "stopped-command-entry",
          entryId: "stopped-command",
          createdAt: "2026-01-01T00:00:01Z",
          runId,
          label: "Ran command",
          tone: "tool",
          itemType: "command_execution",
          command: "/bin/bash -lc 'sleep 90 && echo slept'",
          toolLifecycleStatus: "stopped",
        }),
        {
          id: "interrupt-result",
          kind: "event",
          createdAt: "2026-01-01T00:00:03Z",
          projectedItem: interruptEvent("run_interrupt_result") as never,
        },
      ],
      latestRun: {
        runId,
        status: "interrupted",
        startedAt: "2026-01-01T00:00:00Z",
        completedAt: "2026-01-01T00:00:03Z",
      },
      isWorking: false,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });
    expect(stoppedRows.map((row) => row.id)).toEqual(["stopped-command-entry", "interrupt-result"]);
    const stoppedRow = stoppedRows[0];
    expect(
      stoppedRow?.kind === "work" &&
        (stoppedRow.displayLabel ??
          workEntryDisplayLabel(stoppedRow.groupedEntries[0]!, undefined)),
    ).toBe("sleep 90 && echo slept");
  });

  it.each([false, true])(
    "folds a stopped turn once a newer turn has run after it (stop requested first: %s)",
    (requestedFirst) => {
      const time = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
      const work = (id: string, runId: string, second: number) =>
        timelineWork({
          id,
          createdAt: time(second),
          runId: runId as never,
          label: "Ran command",
          tone: "tool" as const,
        });
      const message = (
        id: string,
        role: "user" | "assistant",
        runId: string | null,
        second: number,
      ) =>
        timelineMessage({
          id,
          createdAt: time(second),
          role,
          runId: runId as never,
        });
      const interrupt = (
        type: "run_interrupt_request" | "run_interrupt_result",
        second: number,
      ) => ({
        id: type,
        kind: "event" as const,
        createdAt: time(second),
        projectedItem: {
          position: 0,
          visibility: "local" as const,
          sourceThreadId: "thread-1" as never,
          sourceItemId: `item-${type}` as never,
          item: {
            id: `item-${type}`,
            threadId: "thread-1",
            runId: "turn-1",
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 0,
            status: "completed",
            title: null,
            startedAt: null,
            completedAt: null,
            updatedAt: {},
            type,
            message: "Stopped",
          },
        } as never,
      });
      const rows = deriveMessagesTimelineRows({
        timelineEntries: [
          message("prompt-1", "user", null, 0),
          ...(requestedFirst ? [interrupt("run_interrupt_request", 1)] : []),
          work("stopped-work-1", "turn-1", 2),
          work("stopped-work-2", "turn-1", 4),
          interrupt("run_interrupt_result", 5),
          message("prompt-2", "user", null, 10),
          work("next-work", "turn-2", 12),
          message("next-reply", "assistant", "turn-2", 14),
        ],
        latestRun: {
          runId: "turn-2" as never,
          status: "completed",
          startedAt: time(10),
          completedAt: time(14),
        },
        isWorking: false,
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });

      const foldedRunIds = rows.flatMap((row) => (row.kind === "turn-fold" ? [row.runId] : []));
      expect(foldedRunIds).toContain("turn-2");
      expect(foldedRunIds).toContain("turn-1");
      expect(rows.some((row) => row.id === "stopped-work-1")).toBe(false);
      expect(rows.find((row) => row.id === "turn-fold:turn-1")).toMatchObject({
        label: "You stopped after 4s",
      });
    },
  );
});

describe("failed turn transcript", () => {
  it.each([
    { position: "historical", failureClass: "provider_error" },
    { position: "historical", failureClass: "usage_limit" },
    { position: "latest", failureClass: "usage_limit" },
  ] as const)(
    "keeps $position $failureClass failures visible with preceding work grouped appropriately",
    ({ position, failureClass }) => {
      const isLatest = position === "latest";
      const commands = isLatest ? ["pwd", "ls", "false"] : ["pwd"];
      const runId = RunId.make("failed-run");
      const threadId = ThreadId.make("failed-thread");
      const at = DateTime.makeUnsafe("2026-09-20T12:00:00Z");
      const base = {
        threadId,
        runId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 0,
        title: null,
        startedAt: at,
        completedAt: at,
        updatedAt: at,
      };
      const items: OrchestrationV2ProjectedTurnItem[] = [
        {
          position: 0,
          visibility: "local",
          sourceThreadId: threadId,
          sourceItemId: TurnItemId.make("user"),
          item: {
            ...base,
            id: TurnItemId.make("user"),
            type: "user_message",
            status: "completed",
            messageId: MessageId.make("user"),
            createdBy: "user",
            creationSource: "web",
            inputIntent: "turn_start",
            text: "Build it",
            attachments: [],
          },
        },
        ...commands.map((input, index): OrchestrationV2ProjectedTurnItem => ({
          position: index + 1,
          visibility: "local",
          sourceThreadId: threadId,
          sourceItemId: TurnItemId.make(index === 0 ? "command" : `command-${index}`),
          item: {
            ...base,
            id: TurnItemId.make(index === 0 ? "command" : `command-${index}`),
            ordinal: index + 1,
            type: "command_execution",
            status: "completed",
            input,
            output: "",
            exitCode: 0,
          },
        })),
        {
          position: commands.length + 1,
          visibility: "local",
          sourceThreadId: threadId,
          sourceItemId: TurnItemId.make("failure"),
          item: {
            ...base,
            id: TurnItemId.make("failure"),
            type: "error",
            status: "failed",
            failure: {
              class: failureClass,
              message: "The provider stopped this turn.\nRetry later.",
              code: null,
              retryable: true,
            },
          },
        },
      ];
      const rows = deriveMessagesTimelineRows({
        timelineEntries: deriveTimelineEntriesFromVisibleTurnItems({
          visibleTurnItems: items,
          optimisticMessages: [],
        }).map((entry) =>
          isLatest
            ? entry
            : {
                ...entry,
                attempt: {
                  id: RunAttemptId.make("superseded-attempt"),
                  runId,
                  attemptOrdinal: 1,
                  rootNodeId: NodeId.make("superseded-root"),
                  status: "superseded" as const,
                  completedAt: null,
                },
              },
        ),
        latestRun: {
          runId: isLatest ? runId : RunId.make("newer-run"),
          status: isLatest ? "failed" : "completed",
          startedAt: DateTime.formatIso(at),
          completedAt: DateTime.formatIso(at),
        },
        isWorking: false,
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });
      expect(rows.some((row) => row.kind === "turn-fold" || row.kind === "attempt-fold")).toBe(
        false,
      );
      const work = rows.flatMap((row) => (row.kind === "work" ? row.groupedEntries : []));
      expect(rows.find((row) => row.kind === "work-toggle")).toEqual(
        isLatest ? expect.objectContaining({ hiddenCount: 3, expanded: false }) : undefined,
      );
      expect(work.map((entry) => entry.id)).toEqual(
        isLatest ? ["failure"] : ["command", "failure"],
      );
      expect(work.at(-1)?.detail).toBe("The provider stopped this turn.\nRetry later.");
      expect(work.at(-1)?.createdAt).toBe("2026-09-20T12:00:00.000Z");
      if (isLatest) {
        // The recovery notice hides the failure row; the run's work stays grouped.
        const noticeRows = deriveMessagesTimelineRows({
          timelineEntries: deriveTimelineEntriesFromVisibleTurnItems({
            visibleTurnItems: items.filter((row) => row.item.type !== "error"),
            optimisticMessages: [],
          }),
          latestRun: {
            runId,
            status: "failed",
            startedAt: DateTime.formatIso(at),
            completedAt: DateTime.formatIso(at),
          },
          usageLimitRunId: runId,
          isWorking: false,
          turnDiffSummaries: [],
          supportsConversationRollback: false,
        });
        expect(noticeRows.find((row) => row.kind === "work-toggle")).toEqual(
          expect.objectContaining({ hiddenCount: 3, expanded: false }),
        );
        return;
      }
      const entriesWithoutTools = deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: items.filter((row) => row.item.type !== "command_execution"),
        optimisticMessages: [],
      });
      entriesWithoutTools.splice(
        1,
        0,
        timelineMessage({
          id: "assistant-before-failure",
          messageId: "assistant-before-failure",
          createdAt: DateTime.formatIso(at),
          role: "assistant",
          runId,
          text: "Checking the workspace.",
        }),
      );
      const compactRows = deriveMessagesTimelineRows({
        timelineEntries: entriesWithoutTools,
        isWorking: false,
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });
      expect(compactRows.map((row) => row.kind)).toEqual([
        "message",
        "message",
        "work",
        "assistant-meta",
      ]);
      expect(compactRows[1]).toMatchObject({ showAssistantMeta: false });
      expect(compactRows.at(-1)).toMatchObject({
        kind: "assistant-meta",
        showAssistantCopyButton: true,
        message: { id: "assistant-before-failure" },
      });
    },
  );
});
