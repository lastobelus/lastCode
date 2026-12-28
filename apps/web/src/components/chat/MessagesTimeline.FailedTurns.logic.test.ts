import {
  ThreadId,
  NodeId,
  RunAttemptId,
  TurnItemId,
  MessageId,
  RunId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { deriveTimelineEntriesFromVisibleTurnItems } from "../../session-logic";
import { describe, expect, it } from "vite-plus/test";
import { deriveMessagesTimelineRows } from "./MessagesTimeline.logic";

describe("v2 run and attempt history", () => {
  it.each([
    [false, "interrupted", 5, "You stopped after 5s"],
    // The turn runs until its stop lands; a background command that finished later adds nothing.
    [false, "completed", 9, "You stopped after 5s"],
    // A restart cancels the command without a stop event.
    [false, "cancelled", 7, "Worked for 7s"],
  ] as const)(
    "folds a stopped turn once a newer turn has run after it (stop requested first: %s, last work %s)",
    (requestedFirst, lastWorkStatus, lastWorkEnd, expectedLabel) => {
      const time = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
      const work = (id: string, runId: string, second: number, endedSecond?: number) => ({
        id,
        kind: "work" as const,
        createdAt: time(second),
        entry: {
          id,
          createdAt: time(second),
          runId: runId as never,
          label: "Ran command",
          tone: "tool" as const,
          ...(endedSecond === undefined
            ? {}
            : {
                projectedItem: {
                  item: {
                    type: "command_execution",
                    status: lastWorkStatus,
                    completedAt: DateTime.makeUnsafe(time(endedSecond)),
                  },
                } as never,
              }),
        },
      });
      const message = (
        id: string,
        role: "user" | "assistant",
        runId: string | null,
        second: number,
      ) => ({
        id,
        kind: "message" as const,
        createdAt: time(second),
        message: {
          id: id as never,
          role,
          text: id,
          runId: runId as never,
          createdAt: time(second),
          updatedAt: time(second),
          streaming: false,
        },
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
          work("stopped-work-2", "turn-1", 4, lastWorkEnd),
          ...(lastWorkStatus === "cancelled" ? [] : [interrupt("run_interrupt_result", 5)]),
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
        label: expectedLabel,
      });
    },
  );
});

describe("failed turn transcript", () => {
  it.each(
    (
      [
        { position: "historical", failureClass: "provider_error" },
        { position: "latest", failureClass: "provider_error" },
        { position: "historical", failureClass: "usage_limit" },
        { position: "latest", failureClass: "usage_limit" },
      ] as const
    ).flatMap((scenario) =>
      (["completed", "running"] as const).map((toolStatus) => ({ ...scenario, toolStatus })),
    ),
  )(
    "keeps $position $failureClass failures visible with preceding $toolStatus work grouped appropriately",
    ({ position, failureClass, toolStatus }) => {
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
            status: toolStatus,
            completedAt: toolStatus === "running" ? null : at,
            input,
            output: "",
            ...(toolStatus === "completed" ? { exitCode: 0 } : {}),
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
      const timelineEntries = deriveTimelineEntriesFromVisibleTurnItems({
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
      );
      const latestRun = {
        runId: isLatest ? runId : RunId.make("newer-run"),
        status: isLatest ? ("failed" as const) : ("completed" as const),
        startedAt: DateTime.formatIso(at),
        completedAt: DateTime.formatIso(at),
      };
      const rows = deriveMessagesTimelineRows({
        timelineEntries,
        latestRun,
        isWorking: false,
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });
      expect(rows.find((row) => row.kind === "turn-fold")).toMatchObject({
        runId,
        expanded: false,
      });
      expect(rows.some((row) => row.kind === "attempt-fold")).toBe(false);
      const work = rows.flatMap((row) => (row.kind === "work" ? row.groupedEntries : []));
      expect(rows.find((row) => row.kind === "work-toggle")).toBeUndefined();
      expect(work.map((entry) => entry.id)).toEqual(["failure"]);
      expect(work.at(-1)?.detail).toBe("The provider stopped this turn.\nRetry later.");
      expect(work.at(-1)?.createdAt).toBe("2026-09-20T12:00:00.000Z");
      if (isLatest) {
        const expandedRows = deriveMessagesTimelineRows({
          timelineEntries,
          latestRun,
          expandedRunIds: new Set([runId]),
          isWorking: false,
          turnDiffSummaries: [],
          supportsConversationRollback: false,
        });
        expect(expandedRows.find((row) => row.kind === "turn-fold")).toMatchObject({
          runId,
          expanded: true,
        });
        const workToggle = expandedRows.find((row) => row.kind === "work-toggle");
        expect(workToggle).toEqual(expect.objectContaining({ hiddenCount: 3, expanded: false }));
        expect(
          expandedRows
            .flatMap((row) => (row.kind === "work" ? row.groupedEntries : []))
            .map((entry) => entry.id),
        ).toEqual(["failure"]);
        const expandedWorkRows = deriveMessagesTimelineRows({
          timelineEntries,
          latestRun,
          expandedRunIds: new Set([runId]),
          expandedWorkGroupIds: new Set(workToggle ? [workToggle.groupId] : []),
          isWorking: false,
          turnDiffSummaries: [],
          supportsConversationRollback: false,
        });
        expect(
          expandedWorkRows
            .flatMap((row) => (row.kind === "work" ? row.groupedEntries : []))
            .map((entry) => entry.id),
        ).toEqual(["command", "command-1", "command-2", "failure"]);

        // The recovery notice hides the failure row; the run's work stays grouped.
        const noticeRows = deriveMessagesTimelineRows({
          timelineEntries: deriveTimelineEntriesFromVisibleTurnItems({
            visibleTurnItems: items.filter((row) => row.item.type !== "error"),
            optimisticMessages: [],
          }),
          latestRun,
          isWorking: false,
          turnDiffSummaries: [],
          supportsConversationRollback: false,
        });
        expect(noticeRows.find((row) => row.kind === "turn-fold")).toMatchObject({
          runId,
          expanded: false,
        });
        return;
      }
      const historicalExpandedRows = deriveMessagesTimelineRows({
        timelineEntries,
        latestRun,
        expandedRunIds: new Set([runId]),
        isWorking: false,
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });
      expect(
        historicalExpandedRows.flatMap((row) =>
          row.kind === "work" ? row.groupedEntries.map((entry) => entry.id) : [],
        ),
      ).toEqual(["command", "failure"]);
      const entriesWithoutTools = deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: items.filter((row) => row.item.type !== "command_execution"),
        optimisticMessages: [],
      });
      entriesWithoutTools.splice(1, 0, {
        kind: "message",
        id: "assistant-before-failure",
        createdAt: DateTime.formatIso(at),
        message: {
          id: MessageId.make("assistant-before-failure"),
          role: "assistant",
          runId,
          text: "Checking the workspace.",
          createdAt: DateTime.formatIso(at),
          updatedAt: DateTime.formatIso(at),
          streaming: false,
        },
      });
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

  it.each(
    (
      [
        ["running"],
        ["failed"],
        ["running", "running"],
        ["failed", "failed"],
        ["failed", "running"],
        ["failed", "completed"],
        ["completed", "running"],
        ["completed", "completed"],
        ["failed", "completed", "completed"],
      ] as const
    ).map((statuses) => ({ statuses })),
  )(
    "keeps non-foldable trailing $statuses tools standalone while completed-only trailing groups stay collapsible",
    ({ statuses }) => {
      const runId = RunId.make("failed-trailing-run");
      const threadId = ThreadId.make("failed-trailing-thread");
      const at = (second: number) => DateTime.makeUnsafe(`2026-09-20T12:00:0${second}.000Z`);
      const base = (id: string, ordinal: number) => ({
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
        startedAt: at(ordinal),
        completedAt: at(ordinal),
        updatedAt: at(ordinal),
      });
      const projected = (
        item: OrchestrationV2TurnItem,
        position: number,
      ): OrchestrationV2ProjectedTurnItem => ({
        position,
        visibility: "local",
        sourceThreadId: threadId,
        sourceItemId: item.id,
        item,
      });
      const trailingItems = statuses.map((status, index): OrchestrationV2TurnItem => ({
        ...base(`trailing-${index}`, index + 3),
        type: "command_execution",
        status,
        completedAt: status === "running" ? null : at(index + 3),
        input: status === "failed" ? "false" : "pwd",
        output: status === "failed" ? "exit status 1" : "",
        ...(status === "running" ? {} : { exitCode: status === "failed" ? 1 : 0 }),
      }));
      const items: OrchestrationV2ProjectedTurnItem[] = [
        projected(
          {
            ...base("prompt", 0),
            type: "user_message",
            messageId: MessageId.make("prompt"),
            createdBy: "user",
            creationSource: "web",
            inputIntent: "turn_start",
            text: "Run checks",
            attachments: [],
          },
          0,
        ),
        projected(
          {
            ...base("command-before", 1),
            type: "command_execution",
            input: "pwd",
            output: "",
            exitCode: 0,
          },
          1,
        ),
        projected(
          {
            ...base("reply", 2),
            type: "assistant_message",
            messageId: MessageId.make("reply"),
            text: "Running the final checks.",
            streaming: false,
          },
          2,
        ),
        ...trailingItems.map((item, index) => projected(item, index + 3)),
        projected(
          {
            ...base("failure", statuses.length + 3),
            type: "error",
            status: "failed",
            failure: {
              class: "provider_error",
              message: "The provider stopped this turn.",
              code: null,
              retryable: true,
            },
          },
          statuses.length + 3,
        ),
      ];
      const timelineEntries = deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: items,
        optimisticMessages: [],
      });
      const hasCollapsibleCompletedPair = statuses.some(
        (status, index) => status === "completed" && statuses[index + 1] === "completed",
      );
      const nonCompletedIds = trailingItems
        .filter((item) => item.status !== "completed")
        .map((item) => String(item.id));
      const standaloneWorkGroups = (rows: ReturnType<typeof deriveMessagesTimelineRows>) =>
        rows.flatMap((row) =>
          row.kind === "work" && !row.isExpandedToolGroup
            ? [row.groupedEntries.map((entry) => entry.id)]
            : [],
        );
      for (const latestRun of [
        {
          runId,
          status: "failed" as const,
          startedAt: DateTime.formatIso(at(0)),
          completedAt: DateTime.formatIso(at(statuses.length + 3)),
        },
        {
          runId: RunId.make("newer-run"),
          status: "completed" as const,
          startedAt: DateTime.formatIso(at(statuses.length + 3)),
          completedAt: DateTime.formatIso(at(statuses.length + 3)),
        },
      ]) {
        const collapsed = deriveMessagesTimelineRows({
          timelineEntries,
          latestRun,
          isWorking: false,
          turnDiffSummaries: [],
          supportsConversationRollback: false,
        });
        expect(collapsed.some((row) => row.kind === "turn-fold")).toBe(true);
        expect(collapsed.some((row) => row.kind === "work-toggle")).toBe(false);
        expect(standaloneWorkGroups(collapsed)).toEqual([
          ...nonCompletedIds.map((id) => [id]),
          ["failure"],
        ]);

        const expanded = deriveMessagesTimelineRows({
          timelineEntries,
          latestRun,
          expandedRunIds: new Set([runId]),
          isWorking: false,
          turnDiffSummaries: [],
          supportsConversationRollback: false,
        });
        const workToggle = expanded.find((row) => row.kind === "work-toggle");
        if (hasCollapsibleCompletedPair) {
          expect(workToggle).toMatchObject({ hiddenCount: 2, expanded: false });
          for (const id of nonCompletedIds) {
            expect(standaloneWorkGroups(expanded)).toContainEqual([id]);
          }
        } else {
          expect(workToggle).toBeUndefined();
          expect(standaloneWorkGroups(expanded)).toEqual([
            ["command-before"],
            ...trailingItems.map((item) => [String(item.id)]),
            ["failure"],
          ]);
        }

        const expandedTools = deriveMessagesTimelineRows({
          timelineEntries,
          latestRun,
          expandedRunIds: new Set([runId]),
          expandedWorkGroupIds: new Set(workToggle ? [workToggle.groupId] : []),
          isWorking: false,
          turnDiffSummaries: [],
          supportsConversationRollback: false,
        });
        expect(
          expandedTools.flatMap((row) =>
            row.kind === "work" ? row.groupedEntries.map((entry) => entry.id) : [],
          ),
        ).toEqual(["command-before", ...trailingItems.map((item) => String(item.id)), "failure"]);
      }
    },
  );
});
