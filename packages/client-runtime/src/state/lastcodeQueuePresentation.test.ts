import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import type { ThreadQueueConfig } from "./lastcodeQueueActions.ts";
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
      runtimeMode: "full-access",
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

  it("recognizes the first provider turn startup and offers deferred steering only when supported", () => {
    const waiting = queue("running");
    const startup: Projection = { ...waiting, providerTurns: [], providerSessions: [] };
    const config = (supported: boolean, limited = false) =>
      ({
        providers: [
          { instanceId: "provider", turnCapabilities: { supportsActiveSteering: supported } },
        ],
        ...(limited ? { managedPolicy: { limits: { maxRuntimeMode: "auto" } } } : {}),
      }) as unknown as ThreadQueueConfig;
    const ordinary = (projection: Projection, settings?: ThreadQueueConfig) =>
      deriveThreadQueueWorkflowState(projection, undefined, settings).queuedRuns.find(
        ({ run }) => run.id === "follow-up",
      )!;

    expect(ordinary(startup, config(true)).waitReason).toBe("starting_turn");
    expect(queuedRunSendAction(ordinary(startup, config(true)))).toBe("steer-when-ready");
    expect(queuedRunSendAction(ordinary(startup, config(false)))).toBeNull();
    expect(queuedRunSendAction(ordinary(startup, config(true, true)))).toBeNull();
    const atCeiling: Projection = {
      ...startup,
      thread: { ...startup.thread, runtimeMode: "auto" },
    };
    expect(queuedRunSendAction(ordinary(atCeiling, config(true, true)))).toBe("steer-when-ready");
    expect(queuedRunSendAction(ordinary(startup))).toBeNull();

    const pendingFromAnotherAttempt = waiting.providerTurns.map((turn) => ({
      ...turn,
      runAttemptId: "earlier-attempt" as typeof turn.runAttemptId,
    }));
    expect(ordinary({ ...startup, providerTurns: pendingFromAnotherAttempt }).waitReason).toBe(
      "starting_turn",
    );
    const betweenProviderTurns = waiting.providerTurns.map((turn) => ({
      ...turn,
      status: "completed" as const,
    }));
    expect(ordinary({ ...waiting, providerTurns: betweenProviderTurns }).waitReason).toBe(
      "running_turn",
    );
  });

  it("uses the effective provider selection and distinguishes goal commands from ordinary reordering", () => {
    const projection = queue("running");
    const run = projection.runs.find(({ id }) => String(id) === "follow-up")!;
    const ordinaryMessage = projection.messages.find(({ id }) => String(id) === "ordinary")!;
    const action = (replacement: typeof run, text: string, base = projection) => {
      const state = deriveThreadQueueWorkflowState({
        ...base,
        runs: base.runs.map((candidate) =>
          candidate.id === replacement.id ? replacement : candidate,
        ),
        messages: base.messages.map((candidate) =>
          candidate === ordinaryMessage || candidate.id === ordinaryMessage.id
            ? { ...candidate, text }
            : candidate,
        ),
      });
      return queuedRunSendAction(
        state.queuedRuns.find((entry) => entry.run.id === replacement.id)!,
      );
    };
    const providerSwitch = {
      ...run,
      modelSelection: { ...run.modelSelection, instanceId: "other" as Run["providerInstanceId"] },
    };
    expect(action(providerSwitch, "Follow up")).toBeNull();
    expect(action(run, "/compact", queue("running", { steering: false }))).toBe("move-command");
    expect(action(run, "/goal Validate the fixture")).toBe("apply-goal");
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

  it("keeps send now unavailable while failed worktree setup needs attention", () => {
    const projection = queue("failed");
    const state = deriveThreadQueueWorkflowState({
      ...projection,
      runs: projection.runs.map((run) =>
        run.status === "failed" ? { ...run, startedAt: null } : run,
      ),
    });
    expect(state.queuedRuns.every((entry) => queuedRunSendAction(entry) === null)).toBe(true);
  });

  it("blocks starting a queued entry for the limited provider and lets a different provider start", () => {
    const projection = queue("failed");
    const now = DateTime.makeUnsafe("2026-01-01T00:00:00Z");
    const state = deriveThreadQueueWorkflowState({
      ...projection,
      runs: projection.runs.map((run) =>
        String(run.id) === "separate"
          ? {
              ...run,
              queueHeld: true,
              modelSelection: {
                ...run.modelSelection,
                instanceId: "other" as Run["providerInstanceId"],
              },
            }
          : { ...run, queueHeld: run.status === "queued" },
      ),
      turnItems: [
        {
          type: "error",
          status: "failed",
          runId: projection.runs[0]!.id,
          nodeId: projection.runs[0]!.rootNodeId,
          updatedAt: now,
          failure: { class: "usage_limit", message: "Usage limit reached" },
        } as Projection["turnItems"][number],
      ],
    });
    expect(state.queuedRuns.map((entry) => queuedRunSendAction(entry))).toEqual([
      null,
      "start",
      null,
    ]);
  });

  it.each(["running", "starting"] as const)(
    "labels interrupt-and-restart steering when the run is %s",
    (status) => {
      const projection = queue(status, { steering: false });
      const session = projection.providerSessions[0]!;
      const state = deriveThreadQueueWorkflowState({
        ...projection,
        providerSessions: [
          {
            ...session,
            capabilities: {
              ...session.capabilities,
              turns: {
                ...session.capabilities.turns,
                supportsInterrupt: true,
                supportsSteeringByInterruptRestart: true,
              },
            },
          },
        ],
      });
      expect(queuedRunSendAction(state.queuedRuns[2]!)).toBe(
        status === "running" ? "restart" : "restart-when-ready",
      );
    },
  );

  it.each([false, true])(
    "checks the live session for an ACP model change (switch supported: %s)",
    (supportsModelSwitchInSession) => {
      const projection = queue("running");
      const session = projection.providerSessions[0]!;
      const state = deriveThreadQueueWorkflowState({
        ...projection,
        runs: projection.runs.map((run) =>
          String(run.id) === "follow-up"
            ? { ...run, modelSelection: { ...run.modelSelection, model: "other-model" } }
            : run,
        ),
        providerSessions: [
          {
            ...session,
            capabilities: {
              ...session.capabilities,
              sessions: { ...session.capabilities.sessions, supportsModelSwitchInSession },
              turns: { ...session.capabilities.turns, steerRequiresModelSwitchInSession: true },
            },
          },
        ],
      });
      expect(queuedRunSendAction(state.queuedRuns[2]!)).toBe(
        supportsModelSwitchInSession ? "steer" : null,
      );
    },
  );

  it.each(["running", "completed"] as const)(
    "keeps an unsupported Claude goal control queued when the active turn is %s",
    (status) => {
      const projection = queue(status);
      const config = {
        providers: [{ instanceId: "provider", driver: "claudeAgent" }],
      } as unknown as ThreadQueueConfig;
      const state = deriveThreadQueueWorkflowState(
        {
          ...projection,
          messages: projection.messages.map((message) => ({
            ...message,
            text:
              String(message.id) === "first"
                ? "/compact"
                : String(message.id) === "ordinary"
                  ? "/goal pause"
                  : message.text,
          })),
        },
        undefined,
        config,
      );
      expect(queuedRunSendAction(state.queuedRuns[2]!)).toBeNull();
      expect(queuedRunSendAction(state.queuedRuns[0]!)).toBe(
        status === "running" ? "skip-compaction" : "start",
      );
    },
  );

  it("keeps selected starts unavailable under known server holds", () => {
    const projection = queue("completed");
    const projectId = "test-project" as Projection["thread"]["projectId"];
    const config = {
      providers: [],
      settings: {
        providerInstances: {},
        projectSettingsOverrides: {
          [projectId]: { providerInstances: { provider: { enabled: false } } },
        },
      },
    } as unknown as ThreadQueueConfig;
    const withProject = { ...projection, thread: { ...projection.thread, projectId } };
    const states = [
      deriveThreadQueueWorkflowState(withProject, undefined, config),
      deriveThreadQueueWorkflowState(projection, undefined, {
        providers: [],
        managedPolicy: { limits: { maxRuntimeMode: "auto" } },
      } as unknown as ThreadQueueConfig),
      deriveThreadQueueWorkflowState({
        ...projection,
        thread: {
          ...projection.thread,
          archivePending: { status: "stopping" } as NonNullable<
            Projection["thread"]["archivePending"]
          >,
        },
      }),
      deriveThreadQueueWorkflowState({
        ...projection,
        thread: {
          ...projection.thread,
          handoff: { state: "departing" } as NonNullable<Projection["thread"]["handoff"]>,
        },
      }),
    ];
    for (const state of states)
      expect(state.queuedRuns.every((entry) => queuedRunSendAction(entry) === null)).toBe(true);
  });

  it("shows growing age without rounding across the second boundary", () => {
    expect(queueAgeLabel(4_250, 5_000)).toBe("Just queued");
    expect(queueAgeLabel(4_250, 5_250)).toBe("Queued for 1s");
    expect(queueAgeLabel(4_250, 67_250)).toBe("Queued for 1m 3s");
  });
});
