import { formatActionResumeFollowUp } from "@t3tools/shared/actionResume";
import {
  TurnItemId,
  type OrchestrationV2ProjectedTurnItem,
  MessageId,
  RunId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import {
  deriveTimelineEntriesFromVisibleTurnItems,
  workEntryDisplayIndicatesToolFailure,
  type TimelineEntry,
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

  describe("replies kept outside a turn fold", () => {
    const runId = RunId.make("turn-1");
    const at = (second: number) => `2026-01-01T00:00:0${second}Z`;
    const message = (
      id: string,
      role: "user" | "assistant",
      text: string,
      second: number,
    ): TimelineEntry => ({
      id,
      kind: "message",
      createdAt: at(second),
      message: {
        id: id as never,
        role,
        text,
        runId,
        createdAt: at(second),
        updatedAt: at(second),
        streaming: false,
      },
    });
    const tool = (id: string, second: number, toolName?: string): TimelineEntry => ({
      id,
      kind: "work",
      createdAt: at(second),
      entry: {
        id,
        createdAt: at(second),
        runId,
        label: "Ran tool",
        tone: "tool",
        itemType: toolName === undefined ? "command_execution" : "dynamic_tool",
        ...(toolName === undefined
          ? {}
          : {
              projectedItem: {
                item: { id, type: "dynamic_tool", toolName, runId },
              } as never,
            }),
      },
    });
    const rowIds = (timelineEntries: TimelineEntry[], toolCallVisibility?: "zen" | "hideAll") =>
      deriveMessagesTimelineRows({
        timelineEntries,
        isWorking: false,
        turnDiffSummaries: [],
        supportsConversationRollback: false,
        ...(toolCallVisibility === undefined ? {} : { toolCallVisibility }),
      }).map((row) => row.id);
    const summary =
      "Closed #25391, #24213, and #16016 as fixed, plus #16252 since it no longer occurs, each with a reason comment; #25623 was already closed, and #25632 is now updated with main merged in at 0a511f7.";
    // Long enough to be kept when nothing but housekeeping follows it.
    const plan =
      "Round 2 scope covers the fold guard in client-runtime, the web and mobile timeline mappers, and the ACP closing-segment narration filter. Both reviewers get the same brief before we open the pull request.";

    it("drops a settled blank reply once its run has a real one", () => {
      expect(
        rowIds([
          message("user-1", "user", "Audit PRs", 0),
          tool("work-1", 2),
          message("assistant-real", "assistant", "Found two duplicate PRs.", 5),
          message("assistant-blank", "assistant", "   ", 8),
        ]),
      ).toEqual(["user-1", "turn-fold:turn-1", "assistant-real"]);
      expect(
        rowIds([
          message("user-1", "user", "Audit PRs", 0),
          tool("work-1", 2),
          message("assistant-blank", "assistant", "", 8),
        ]),
      ).toContain("assistant-blank");
    });

    it("keeps the answer before a sign-off that only housekeeping tools separate", () => {
      const entries = [
        message("user-1", "user", "Ship the PR", 0),
        tool("work-edit", 2),
        message("assistant-summary", "assistant", summary, 5),
        tool("work-watch", 6, "mcp__t3-code__watch_pull_request"),
        message("assistant-final", "assistant", "Watching #25632.", 8),
      ];
      expect(rowIds(entries)).toEqual([
        "user-1",
        "turn-fold:turn-1",
        "assistant-summary",
        "assistant-final",
      ]);
      expect(rowIds(entries, "zen")).toEqual(["user-1", "assistant-summary", "assistant-final"]);
    });

    it("counts subagents, result cards, and hidden tools as real work", () => {
      const turn = (...work: TimelineEntry[]) => [
        message("user-1", "user", "Review the diff", 0),
        message("assistant-plan", "assistant", plan, 2),
        ...work,
        message("assistant-final", "assistant", "Both reviewers approved.", 8),
      ];
      expect(rowIds(turn())).toContain("assistant-plan");
      const subagent = {
        id: "subagent-1",
        kind: "event",
        createdAt: at(5),
        projectedItem: { item: { id: "subagent-1", type: "subagent", status: "completed", runId } },
      } as never;
      const render = {
        id: "render-1",
        kind: "html-render",
        createdAt: at(5),
        runId,
        render: { title: "Dashboard", html: "<p>ok</p>" },
      } as never;
      const sent: TimelineEntry = {
        id: "sent-1",
        kind: "sent-message",
        createdAt: at(5),
        runId,
        text: "Posted the update.",
      };
      const proposedPlan = {
        id: "plan-1",
        kind: "proposed-plan",
        createdAt: at(5),
        proposedPlan: { id: "plan-1", runId, planMarkdown: "# Plan", status: "active" },
      } as never;
      for (const work of [subagent, render, sent, proposedPlan, tool("work-1", 5)]) {
        expect(rowIds(turn(work))).not.toContain("assistant-plan");
        expect(rowIds(turn(work), "zen")).not.toContain("assistant-plan");
        expect(rowIds(turn(work), "hideAll")).not.toContain("assistant-plan");
      }
    });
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
