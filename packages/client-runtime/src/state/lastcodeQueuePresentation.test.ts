import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { describe, expect, it } from "vite-plus/test";

import { queueAgeLabel, queuedRunSendAction } from "./lastcodeQueuePresentation.ts";
import { deriveThreadQueueWorkflowState } from "./threadWorkflows.ts";

type Projection = OrchestrationV2ThreadProjection;
type Run = Projection["runs"][number];

function queue(
  status: Run["status"],
  input: { readonly steering?: boolean; readonly pendingSecret?: boolean } = {},
) {
  const active = {
    id: "active",
    ordinal: 1,
    status,
    providerInstanceId: "provider",
    providerThreadId: "provider-thread",
    userMessageId: "first",
    activeAttemptId: "attempt",
    rootNodeId: "root",
    workspacePreparation: { type: "worktree" },
  };
  const modelSelection = { instanceId: "provider", model: "test-model" };
  return {
    thread: {
      id: "thread",
      modelSelection,
      worktreePath: null,
      activeProviderThreadId: "provider-thread",
      pullRequests: [{ watch: { startedAt: "2026-01-01T00:00:00Z" } }],
    },
    runs: [
      active,
      { id: "structured", status: "queued", userMessageId: "structured", outputSchema: {} },
      { id: "separate", status: "queued", userMessageId: "separate", freshContext: true },
      { id: "follow-up", status: "queued", userMessageId: "ordinary", explicitQueue: true },
      ...(status === "preparing"
        ? [
            {
              id: "parked",
              status: "queued",
              userMessageId: "parked",
              steerWhenReadyRunId: "active",
            },
          ]
        : []),
      { id: "wake", status: "queued", userMessageId: "notification" },
    ].map((run) => ({ ...run, modelSelection })),
    messages: [
      { id: "first", role: "user", text: "First", attachments: [] },
      { id: "structured", text: "Report data", attachments: [] },
      { id: "separate", text: "Review this in a fresh session", attachments: [] },
      { id: "ordinary", text: "Run after this turn", attachments: [] },
      { id: "parked", text: "Use these numbers", attachments: [] },
      { id: "notification", text: "Checks passed", attachments: [], notification: {} },
    ],
    providerThreads: [{ id: "provider-thread", providerSessionId: "provider-session" }],
    providerSessions: [
      {
        id: "provider-session",
        driver: "codex",
        providerInstanceId: "provider",
        status: "running",
        capabilities: { turns: { supportsActiveSteering: input.steering ?? true } },
      },
    ],
    providerTurns: [
      { id: "provider-turn", ordinal: 1, runAttemptId: "attempt", status: "running" },
    ],
    turnItems: input.pendingSecret
      ? [
          {
            type: "secret_request",
            runId: "active",
            nodeId: "root",
            secretStatus: "pending",
          },
        ]
      : [],
    runtimeRequests: [],
  } as unknown as Projection;
}

describe("queue wait presentation", () => {
  it.each([
    ["running", {}, "running_turn", "steer"],
    ["running", { pendingSecret: true }, "pending_input", "steer"],
    ["preparing", {}, "preparing_worktree", "request-delivery"],
    ["starting", {}, "starting_turn", "request-delivery"],
    ["running", { steering: false }, "steering_unavailable", null],
    ["completed", {}, "waiting_for_turn", "start"],
  ] as const)(
    "shows the current reason and available action while %s",
    (status, input, reason, action) => {
      const state = deriveThreadQueueWorkflowState(queue(status, input));
      expect(state.queuedRuns.map(({ run, waitReason }) => [run.id, waitReason])).toEqual([
        ["structured", reason],
        ["separate", reason],
        ["follow-up", reason],
        ...(status === "preparing" ? [["parked", reason]] : []),
      ]);
      expect(state.queuedRuns.map((entry) => queuedRunSendAction(entry))).toEqual([
        status === "completed" ? "start" : null,
        status === "completed" ? "start" : null,
        action,
        ...(status === "preparing" ? [null] : []),
      ]);
    },
  );

  it("returns to active work after the input clears, with the same message and watch", () => {
    const before = queue("running", { pendingSecret: true });
    const fingerprint = (projection: Projection) =>
      deriveThreadQueueWorkflowState(projection).queuedRuns.map(({ run, waitReason }) => ({
        id: run.id,
        waitReason,
      }));
    const after = { ...before, turnItems: [] };
    expect(fingerprint(after)).toEqual(
      fingerprint(before).map(({ id }) => ({ id, waitReason: "running_turn" })),
    );
  });

  it("distinguishes first provider turn startup from running work", () => {
    const projection = queue("running");
    const starting = { ...projection, providerTurns: [] };
    const runningWithoutSteer = queue("running", { steering: false });
    const entry = (view: Projection) => deriveThreadQueueWorkflowState(view).queuedRuns[2]!;

    expect(deriveThreadQueueWorkflowState(starting).canPromoteToSteer).toBe(false);
    expect(entry(starting).waitReason).toBe("starting_turn");
    expect(queuedRunSendAction(entry(starting))).toBe("request-delivery");
    expect(queuedRunSendAction(entry({ ...runningWithoutSteer, providerTurns: [] }))).toBeNull();
    expect(
      entry({
        ...projection,
        providerTurns: projection.providerTurns.map((turn) => ({ ...turn, status: "completed" })),
      }).waitReason,
    ).toBe("running_turn");
  });

  it("ignores the previous provider session during a switch", () => {
    const projection = queue("running", { steering: false });
    const active = projection.runs[0]!;
    const nextProviderThread = {
      ...projection.providerThreads[0]!,
      id: "new-thread" as typeof active.providerThreadId,
      providerSessionId: null,
    } as Projection["providerThreads"][number];
    const switched: Projection = {
      ...projection,
      runs: [
        {
          ...active,
          providerInstanceId: "new-provider" as Run["providerInstanceId"],
          providerThreadId: nextProviderThread.id,
        },
        ...projection.runs.slice(1),
      ],
      providerThreads: [...projection.providerThreads, nextProviderThread],
    };
    const entry = (view: Projection) => deriveThreadQueueWorkflowState(view).queuedRuns[2]!;

    expect(entry(switched).waitReason).toBe("running_turn");
    expect(queuedRunSendAction(entry(switched))).toBeNull();
    const starting = { ...switched, providerTurns: [] };
    expect(entry(starting).waitReason).toBe("starting_turn");
    expect(queuedRunSendAction(entry(starting))).toBe("request-delivery");
  });

  it.each([
    ["/compact", "move-command"],
    ["/goal Validate the fixture", "apply-goal"],
  ] as const)("labels a queued command %s", (text, action) => {
    const projection = queue("running");
    const state = deriveThreadQueueWorkflowState({
      ...projection,
      messages: projection.messages.map((message) =>
        String(message.id) === "ordinary" ? { ...message, text } : message,
      ),
    });
    expect(queuedRunSendAction(state.queuedRuns[2]!)).toBe(action);
  });

  it("withholds the skip action when Stop reached the running compaction", () => {
    const projection = queue("running");
    const active = projection.runs[0]!;
    const compacting = {
      ...projection,
      messages: projection.messages.map((message) =>
        message.id === active.userMessageId ? { ...message, text: "/compact" } : message,
      ),
    };
    const entry = (view: Projection) => deriveThreadQueueWorkflowState(view).queuedRuns[2]!;
    expect(queuedRunSendAction(entry(compacting))).toBe("skip-compaction");
    expect(
      queuedRunSendAction(
        entry({
          ...compacting,
          turnItems: [
            { type: "run_interrupt_request", runId: active.id } as Projection["turnItems"][number],
          ],
        }),
      ),
    ).toBeNull();
  });

  it("offers manual retry on a live turn after a deferred request", () => {
    const projection = queue("preparing");
    const live = {
      ...projection,
      runs: projection.runs.map((run) =>
        String(run.id) === "active" ? { ...run, status: "running" as const } : run,
      ),
    };
    const parked = (p: Projection) =>
      deriveThreadQueueWorkflowState(p).queuedRuns.find(({ run }) => String(run.id) === "parked")!;
    expect(parked(projection).steerScheduled).toBe(true);
    expect(queuedRunSendAction(parked(projection))).toBeNull();
    expect(parked(live).steerScheduled).toBe(false);
    expect(queuedRunSendAction(parked(live))).toBe("steer");
  });

  it("shows growing age without rounding across the second boundary", () => {
    expect(queueAgeLabel(4_250, 5_000)).toBe("Just queued");
    expect(queueAgeLabel(4_250, 5_250)).toBe("Queued for 1s");
    expect(queueAgeLabel(4_250, 67_250)).toBe("Queued for 1m 3s");
  });
});
