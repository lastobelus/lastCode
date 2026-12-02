import { formatActionResumeFollowUp } from "@t3tools/shared/actionResume";
import { TurnItemId, type OrchestrationV2ProjectedTurnItem, MessageId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import {
  deriveTimelineEntriesFromVisibleTurnItems,
  workEntryDisplayIndicatesToolFailure,
} from "../../session-logic";
import { makeStreamingTimelineFixture } from "../../test-fixtures";
import { describe, expect, it } from "vite-plus/test";
import {
  isActionResumeResultMessage,
  deriveMessagesTimelineRows,
  isTimelineMinimapTurnVisible,
  resolveAssistantMessageCopyState,
  resolveTimelineMinimapHitStrip,
  workEntryDisplayLabel,
} from "./MessagesTimeline.logic";
import { workEntryIconName } from "./TimelineWorkEntryRow.logic";

describe("resolveTimelineMinimapHitStrip", () => {
  it.each([
    { gutter: 256, left: 32, width: 40 },
    { gutter: 48, left: 32, width: 16 },
    { gutter: 32, left: 0, width: 8 },
    { gutter: 24, left: 0, width: 8 },
    { gutter: 6, left: 0, width: 6 },
    { gutter: 0, left: 0, width: 0 },
    { gutter: -4, left: 0, width: 0 },
  ])("keeps the minimap inside a $gutter px gutter", ({ gutter, left, width }) => {
    expect(resolveTimelineMinimapHitStrip(gutter)).toEqual({ left, width });
  });
});

describe("resolveAssistantMessageCopyState", () => {
  it("copies the rendered representation of Codex directives", () => {
    expect(
      resolveAssistantMessageCopyState({
        showCopyButton: true,
        text: [
          'Created :codex-file-citation{path="outputs/report.xlsx" purpose="output"}.',
          "",
          '::artifact-template{skill_name="artifact-template-hello-world" skill_directory="/Users/test/.codex/skills/artifact-template-hello-world" display_name="Hello World" artifact_kind="document"}',
        ].join("\n"),
        streaming: false,
      }),
    ).toEqual({
      text: "Created [report.xlsx](<outputs/report.xlsx>).\n\nHello World (Document template)",
      visible: true,
    });
  });
});

describe("deriveMessagesTimelineRows", () => {
  it.each(["running", "completed", "superseded"] as const)(
    "keeps system notices visible as non-failing warnings through %s work",
    (state) => {
      const fixture = makeStreamingTimelineFixture();
      const message =
        "Claude changed its safety mode.\nReview the active permission settings before continuing.";
      const source: OrchestrationV2ProjectedTurnItem = {
        ...fixture.visibleTurnItems[0]!,
        sourceItemId: TurnItemId.make("safety-notice"),
        item: {
          id: TurnItemId.make("safety-notice"),
          threadId: fixture.threadId,
          runId: fixture.runId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          startedAt: DateTime.makeUnsafe(fixture.time(1)),
          completedAt: DateTime.makeUnsafe(fixture.time(1)),
          updatedAt: DateTime.makeUnsafe(fixture.time(1)),
          type: "system_notice",
          message,
          title: message,
          status: "completed",
        },
      };
      const [notice] = deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: [source],
        optimisticMessages: [],
      });
      if (notice?.kind !== "work") throw new Error("Expected a notice work entry");
      expect(notice.entry.projectedItem).toBe(source);
      expect(notice.entry.sourceActivityKind).toBe("runtime.warning");
      expect(workEntryDisplayLabel(notice.entry, undefined)).toBe(message);
      expect(workEntryDisplayIndicatesToolFailure(notice.entry)).toBe(false);
      const rows = deriveMessagesTimelineRows({
        timelineEntries: [
          {
            ...notice,
            ...(state === "superseded"
              ? {
                  attempt: {
                    id: "old-attempt" as never,
                    runId: fixture.runId,
                    status: "superseded" as const,
                    attemptOrdinal: 0,
                    rootNodeId: "old-root" as never,
                    completedAt: null,
                  },
                }
              : {}),
          },
          {
            id: "nearby-tool",
            kind: "work",
            createdAt: notice.createdAt,
            entry: {
              id: "nearby-tool",
              runId: fixture.runId,
              createdAt: notice.createdAt,
              label: "Ran command",
              tone: "tool",
              toolLifecycleStatus: "completed",
            },
          },
          {
            id: "terminal-message",
            kind: "message",
            createdAt: notice.createdAt,
            message: {
              id: MessageId.make("terminal-message"),
              runId: fixture.runId,
              role: "assistant",
              text: "Continuing with the selected settings.",
              createdAt: notice.createdAt,
              updatedAt: notice.createdAt,
              streaming: state === "running",
            },
          },
        ],
        isWorking: state === "running",
        activeTurnStartedAt: notice.createdAt,
        latestRun: {
          runId: fixture.runId,
          status: state === "running" ? "running" : "completed",
          startedAt: notice.createdAt,
          completedAt: state === "running" ? null : notice.createdAt,
        },
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });
      const row = rows.find(
        (row) => row.kind === "work" && row.groupedEntries.includes(notice.entry),
      );
      expect(row).toMatchObject({ kind: "work", groupedEntries: [notice.entry] });
    },
  );

  it.each(["info", "warning", "error", undefined] as const)(
    "renders %s notices with compatible severity",
    (level) => {
      const fixture = makeStreamingTimelineFixture();
      const message = "TPS 227.1 tok/s · TTFT 3.4s";
      const id = TurnItemId.make("info-notice");
      const [notice] = deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: [
          {
            ...fixture.visibleTurnItems[0]!,
            sourceItemId: id,
            item: {
              id,
              threadId: fixture.threadId,
              runId: fixture.runId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              startedAt: DateTime.makeUnsafe(fixture.time(1)),
              completedAt: DateTime.makeUnsafe(fixture.time(1)),
              updatedAt: DateTime.makeUnsafe(fixture.time(1)),
              type: "system_notice",
              message,
              ...(level === undefined ? {} : { level }),
              title: message,
              status: "completed",
            },
          },
        ],
        optimisticMessages: [],
      });
      if (notice?.kind !== "work") throw new Error("Expected a notice work entry");
      expect(notice.entry.sourceActivityKind).toBe(
        level === "info" ? undefined : "runtime.warning",
      );
      expect(workEntryIconName(notice.entry)).toBe(level === "info" ? "zap" : "circle-alert");
      expect(workEntryDisplayLabel(notice.entry, undefined)).toBe(message);
    },
  );

  it("keeps idle Action status in the composer while active turns keep timeline activity", () => {
    const base = {
      timelineEntries: [],
      activeTurnStartedAt: "2026-01-01T00:01:00Z",
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    };

    expect(deriveMessagesTimelineRows({ ...base, isWorking: false })).toEqual([]);
    expect(deriveMessagesTimelineRows({ ...base, isWorking: true })).toEqual([
      {
        kind: "working",
        id: "working-indicator-row",
        createdAt: "2026-01-01T00:01:00Z",
      },
      {
        kind: "thinking",
        id: "live-activity-row",
        createdAt: "2026-01-01T00:01:00Z",
      },
    ]);
  });

  it("only enables assistant copy for the terminal assistant message in a turn", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "user-1-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:00Z",
          message: {
            id: "user-1" as never,
            role: "user",
            text: "Write a poem",
            runId: null,
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-01T00:00:00Z",
            streaming: false,
          },
        },
        {
          id: "assistant-thought-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:10Z",
          message: {
            id: "assistant-thought" as never,
            role: "assistant",
            text: "I should ground this first.",
            runId: "turn-1" as never,
            createdAt: "2026-01-01T00:00:10Z",
            updatedAt: "2026-01-01T00:00:11Z",
            streaming: false,
          },
        },
        {
          id: "assistant-final-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:20Z",
          message: {
            id: "assistant-final" as never,
            role: "assistant",
            text: "Here is the poem.",
            runId: "turn-1" as never,
            createdAt: "2026-01-01T00:00:20Z",
            updatedAt: "2026-01-01T00:00:30Z",
            streaming: false,
          },
        },
      ],
      expandedRunIds: new Set(["turn-1" as never]),
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    const assistantRows = rows.filter(
      (row): row is Extract<(typeof rows)[number], { kind: "message" }> =>
        row.kind === "message" && row.message.role === "assistant",
    );

    expect(assistantRows).toHaveLength(2);
    expect(assistantRows[0]?.showAssistantCopyButton).toBe(false);
    expect(assistantRows[1]?.showAssistantCopyButton).toBe(true);
  });
});

describe("isTimelineMinimapTurnVisible", () => {
  it("keeps a turn lit while only its reply is on screen", () => {
    // Turn rows 10..499, viewport inside the reply.
    expect(isTimelineMinimapTurnVisible(10, 500, 200, 210)).toBe(true);
    expect(isTimelineMinimapTurnVisible(500, undefined, 600, 610)).toBe(true);
    expect(isTimelineMinimapTurnVisible(500, undefined, 200, 210)).toBe(false);
    expect(isTimelineMinimapTurnVisible(10, 500, 500, 510)).toBe(false);
    expect(isTimelineMinimapTurnVisible(10, 500, null, null)).toBe(false);
  });
});

describe("V2 Action result attribution", () => {
  const text = formatActionResumeFollowUp({
    actionName: "Check project",
    actionId: "check-project",
    runId: "action-run-1",
    validatedStatus: "done",
    lifecycleOutcome: "succeeded",
    exitCode: 0,
    report: undefined,
    output: "Check completed",
  });

  it("renders system-created Action follow-ups as results", () => {
    expect(isActionResumeResultMessage({ role: "user", createdBy: "system", text })).toBe(true);
  });

  it("keeps user prompts, scheduled tasks, and cross-thread messages on their own paths", () => {
    expect(isActionResumeResultMessage({ role: "user", createdBy: "user", text })).toBe(false);
    expect(isActionResumeResultMessage({ role: "user", createdBy: "agent", text })).toBe(false);
    expect(
      isActionResumeResultMessage({
        role: "user",
        createdBy: "system",
        text: "Run scheduled maintenance",
      }),
    ).toBe(false);
    expect(isActionResumeResultMessage({ role: "assistant", createdBy: "system", text })).toBe(
      false,
    );
  });
});
