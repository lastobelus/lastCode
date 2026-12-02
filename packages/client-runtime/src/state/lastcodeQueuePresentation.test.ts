import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts";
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
  return {
    thread: {
      id: "thread",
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
    ],
    messages: [
      { id: "first", text: "First", attachments: [] },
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
        status: "running",
        capabilities: { turns: { supportsActiveSteering: input.steering ?? true } },
      },
    ],
    providerTurns: [{ id: "provider-turn", runAttemptId: "attempt", status: "running" }],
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
    ["preparing", {}, "preparing_worktree", "steer-when-ready"],
    ["starting", {}, "starting_turn", "steer-when-ready"],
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
      expect(state.queuedRuns.map((entry) => queuedRunSendAction(state, entry))).toEqual([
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

  it("shows growing age without rounding across the second boundary", () => {
    expect(queueAgeLabel(4_250, 5_000)).toBe("Just queued");
    expect(queueAgeLabel(4_250, 5_250)).toBe("Queued for 1s");
    expect(queueAgeLabel(4_250, 67_250)).toBe("Queued for 1m 3s");
  });
});
