import type { TimelineEntry } from "../../session-logic";
import { describe, expect, it } from "vite-plus/test";
import { MessageId, RunId } from "@t3tools/contracts";
import {
  computeStableMessagesTimelineRows,
  deriveMessagesTimelineRows,
} from "./MessagesTimeline.logic";
import { timelineMessage, timelineWork } from "./MessagesTimelineTestKit";

describe("deriveMessagesTimelineRows", () => {
  it("derives a sane duration for a steer-superseded turn with one instant commentary message", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        timelineMessage({
          id: "user-entry",
          messageId: "user-1",
          createdAt: "2026-01-01T00:00:00Z",
          role: "user" as const,
          text: "do it once more",
          runId: null,
        }),
        timelineWork({
          id: "work-entry-before-message",
          entryId: "work-before-message",
          createdAt: "2026-01-01T00:00:07Z",
          runId: "turn-1" as never,
          label: "Status updated",
          tone: "info" as const,
        }),
        timelineMessage({
          id: "assistant-commentary-entry",
          messageId: "assistant-commentary",
          createdAt: "2026-01-01T00:00:09Z",
          role: "assistant" as const,
          text: "Kicking off call 1.",
          runId: "turn-1" as never,
        }),
        timelineWork({
          id: "work-entry-1",
          entryId: "work-1",
          createdAt: "2026-01-01T00:00:12Z",
          runId: "turn-1" as never,
          label: "Ran command",
          tone: "tool" as const,
        }),
        timelineMessage({
          id: "steer-user-entry",
          messageId: "user-2",
          createdAt: "2026-01-01T00:00:14Z",
          role: "user" as const,
          text: "actually do 15",
          runId: null,
        }),
        timelineMessage({
          id: "assistant-next-turn-entry",
          messageId: "assistant-next",
          createdAt: "2026-01-01T00:00:17Z",
          role: "assistant" as const,
          text: "One down — adjusting.",
          runId: "turn-2" as never,
          streaming: true,
        }),
      ],
      latestRun: {
        runId: "turn-2" as never,
        status: "running",
        startedAt: "2026-01-01T00:00:14Z",
        completedAt: null,
      },
      isWorking: true,
      activeTurnStartedAt: "2026-01-01T00:00:14Z",
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    const foldRow = rows.find(
      (row): row is Extract<(typeof rows)[number], { kind: "turn-fold" }> =>
        row.kind === "turn-fold",
    );
    expect(foldRow?.runId).toBe("turn-1");
    expect(foldRow?.label).toBe("Worked for 12s");
  });

  it.each(["steer", "promoted_queued_to_steer"] as const)(
    "keeps the duration header at the initiating prompt when %s arrives before output",
    (inputIntent) => {
      const runId = RunId.make("steered-run");
      const time = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
      const prompt = (id: string, second: number, intent: "turn_start" | typeof inputIntent) =>
        timelineMessage({
          id,
          messageId: id,
          createdAt: time(second),
          role: "user" as const,
          text: id,
          runId,
          inputIntent: intent,
        });
      const entries = [prompt("initial-prompt", 0, "turn_start"), prompt("steer", 5, inputIntent)];
      const work = timelineWork({
        id: "work",
        createdAt: time(8),
        runId,
        label: "Ran command",
        tone: "tool" as const,
      });
      const final = timelineMessage({
        id: "final",
        messageId: "final",
        createdAt: time(20),
        role: "assistant" as const,
        text: "Done",
        runId,
      });
      for (const isWorking of [true, false]) {
        for (const expanded of [true, false]) {
          const rows = deriveMessagesTimelineRows({
            timelineEntries: [...entries, work, final],
            latestRun: {
              runId,
              status: isWorking ? "running" : "completed",
              startedAt: time(0),
              completedAt: isWorking ? null : time(20),
            },
            isWorking,
            activeTurnStartedAt: time(0),
            expandedRunIds: expanded ? new Set([runId]) : new Set(),
            turnDiffSummaries: [],
            supportsConversationRollback: false,
          });
          expect(rows.slice(0, 3).map((row) => row.id)).toEqual([
            "initial-prompt",
            isWorking ? "working-indicator-row" : `turn-fold:${runId}`,
            "steer",
          ]);
          expect(rows[1]?.createdAt).toBe(time(0));
          if (!isWorking) expect(rows[1]).toMatchObject({ label: "Worked for 20s", expanded });
          expect(rows.some((row) => row.id === "final")).toBe(true);
          expect(rows.some((row) => row.id === "work")).toBe(isWorking || expanded);
        }
      }
    },
  );

  it("splits a settled turn's work at each steer and keeps the total time on top", () => {
    const runId = RunId.make("steered-run");
    const time = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
    const message = (
      id: string,
      second: number,
      role: "user" | "assistant",
      inputIntent?: "turn_start" | "steer",
    ): TimelineEntry => ({
      kind: "message",
      id,
      createdAt: time(second),
      message: {
        id: MessageId.make(id),
        role,
        text: id,
        runId,
        ...(inputIntent ? { inputIntent } : {}),
        createdAt: time(second),
        updatedAt: time(second),
        streaming: false,
      },
    });
    const work = (id: string, second: number): TimelineEntry =>
      timelineWork({
        id,
        createdAt: time(second),
        runId,
        label: "Ran command",
        tone: "tool",
      });
    const rows = (expandedRunIds: ReadonlySet<RunId>) =>
      deriveMessagesTimelineRows({
        timelineEntries: [
          message("prompt", 0, "user", "turn_start"),
          work("work-before-steer", 4),
          message("steer", 10, "user", "steer"),
          work("work-after-steer", 15),
          message("final", 30, "assistant"),
          {
            kind: "event",
            id: "late-subagent",
            createdAt: time(50),
            projectedItem: { item: { type: "subagent", status: "completed", runId } } as never,
          },
        ],
        // A later wake run is the latest, so this turn's times come from its entries.
        latestRun: {
          runId: RunId.make("wake-run"),
          status: "completed",
          startedAt: time(55),
          completedAt: time(58),
        },
        isWorking: false,
        expandedRunIds,
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });

    const segmentKey = RunId.make(`${runId}:steer:steer`);
    const collapsed = rows(new Set());
    expect(collapsed.map((row) => row.id)).toEqual([
      "prompt",
      `turn-fold:${runId}`,
      "steer",
      `turn-fold:${segmentKey}`,
      "final",
      "late-subagent",
    ]);
    expect(collapsed[1]).toMatchObject({ label: "Worked for 30s" });
    expect(collapsed[3]).toMatchObject({ label: "Continued for 20s", createdAt: time(10) });

    expect(rows(new Set([segmentKey])).map((row) => row.id)).toEqual([
      "prompt",
      `turn-fold:${runId}`,
      "steer",
      `turn-fold:${segmentKey}`,
      "work-after-steer",
      "final",
      "late-subagent",
    ]);
  });

  it("stacks back-to-back steers as one burst with a single steer label", () => {
    const runId = RunId.make("double-steer-run");
    const time = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
    const message = (
      id: string,
      second: number,
      role: "user" | "assistant",
      inputIntent?: "turn_start" | "steer",
    ): TimelineEntry => ({
      kind: "message",
      id,
      createdAt: time(second),
      message: {
        id: MessageId.make(id),
        role,
        text: id,
        runId,
        ...(inputIntent ? { inputIntent } : {}),
        createdAt: time(second),
        updatedAt: time(second),
        streaming: false,
      },
    });
    const prompt = message("prompt", 0, "user", "turn_start");
    const work: TimelineEntry = timelineWork({
      id: "work",
      createdAt: time(4),
      runId,
      label: "Ran command",
      tone: "tool",
    });
    const firstSteer = message("first-steer", 10, "user", "steer");
    const deriveRows = (timelineEntries: TimelineEntry[]) =>
      deriveMessagesTimelineRows({
        timelineEntries,
        latestRun: { runId, status: "completed", startedAt: time(0), completedAt: time(30) },
        isWorking: false,
        expandedRunIds: new Set(),
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });
    // The second steer arrives while the first message object is reused, as live updates do.
    const before = computeStableMessagesTimelineRows(deriveRows([prompt, work, firstSteer]), {
      result: [],
      byId: new Map(),
    });
    const rows = computeStableMessagesTimelineRows(
      deriveRows([
        prompt,
        work,
        firstSteer,
        message("second-steer", 12, "user", "steer"),
        message("final", 30, "assistant"),
      ]),
      before,
    ).result;

    const byId = new Map(rows.map((row) => [row.id, row]));
    expect(byId.get("prompt")).not.toHaveProperty("groupedWithNext");
    expect(byId.get("first-steer")).toMatchObject({
      groupedWithNext: true,
      groupedWithPrevious: false,
      continuesSteer: false,
    });
    expect(byId.get("second-steer")).toMatchObject({
      groupedWithNext: false,
      groupedWithPrevious: true,
      continuesSteer: true,
    });
  });

  it("keeps a promptless restart in one active visual response", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        timelineMessage({
          id: "user-entry",
          messageId: "user-1",
          createdAt: "2026-01-01T00:00:00Z",
          role: "user",
          text: "keep going",
          runId: null,
        }),
        timelineWork({
          id: "old-work-entry",
          entryId: "old-work",
          createdAt: "2026-01-01T00:00:05Z",
          runId: "turn-before-restart" as never,
          label: "Searched files",
          command: "rg restart",
          tone: "tool" as const,
          toolLifecycleStatus: "completed" as const,
        }),
        timelineWork({
          id: "old-stale-work-entry",
          entryId: "old-stale-work",
          createdAt: "2026-01-01T00:00:06Z",
          runId: "turn-before-restart" as never,
          label: "Running stale command",
          command: "rg stale",
          tone: "tool" as const,
          toolLifecycleStatus: "inProgress" as const,
        }),
        timelineMessage({
          id: "old-commentary-entry",
          messageId: "old-commentary",
          createdAt: "2026-01-01T00:00:08Z",
          role: "assistant",
          text: "the server restarted, continuing here.",
          runId: "turn-before-restart" as never,
        }),
        timelineWork({
          id: "new-work-entry",
          entryId: "new-work",
          createdAt: "2026-01-01T00:01:05Z",
          runId: "turn-after-restart" as never,
          label: "Running tests",
          command: "vp test run",
          tone: "tool" as const,
          toolLifecycleStatus: "inProgress" as const,
        }),
      ],
      latestRun: {
        runId: "turn-after-restart" as never,
        status: "running",
        startedAt: "2026-01-01T00:01:00Z",
        completedAt: null,
      },
      isWorking: true,
      activeTurnStartedAt: "2026-01-01T00:01:00Z",
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    expect(rows.some((row) => row.kind === "turn-fold")).toBe(false);
    expect(rows.filter((row) => row.id === "working-indicator-row")).toHaveLength(1);
    expect(rows.findIndex((row) => row.id === "working-indicator-row")).toBeLessThan(
      rows.findIndex((row) => row.id === "old-work-entry"),
    );
    expect(rows.find((row) => row.id === "working-indicator-row")).toMatchObject({
      createdAt: "2026-01-01T00:01:00Z",
    });
    expect(rows.find((row) => row.id === "old-commentary-entry")).toMatchObject({
      showAssistantMeta: false,
      showAssistantCopyButton: false,
      assistantCopyStreaming: true,
    });
    expect(rows.filter((row) => row.kind === "work-live" && row.active)).toEqual([
      expect.objectContaining({ entry: expect.objectContaining({ id: "new-work" }) }),
    ]);
    expect(rows.some((row) => row.kind === "thinking")).toBe(false);
  });
});
