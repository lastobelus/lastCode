import {
  EnvironmentId,
  MessageId,
  NodeId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  OrchestrationV2AppThreadJson,
  OrchestrationV2ThreadShellJson,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadRecovery,
  type OrchestrationV2TurnCapabilities,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";
import {
  presentThreadRecovery,
  recoveryQueuesFollowUps,
  recoverySuppressesWorking,
  threadRecoveryStatusLabel,
} from "./threadRecovery.ts";

import { presentThreadShell } from "./models.ts";
import { v2Now, v2Projection, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import { deriveThreadQueueWorkflowState } from "./threadWorkflows.ts";

const decodeThreadShell = Schema.decodeSync(OrchestrationV2ThreadShellJson);
const decodeAppThread = Schema.decodeSync(OrchestrationV2AppThreadJson);
const encodeThreadShell = Schema.encodeSync(OrchestrationV2ThreadShellJson);
const encodeAppThread = Schema.encodeSync(OrchestrationV2AppThreadJson);

function recovery(status: OrchestrationV2ThreadRecovery["status"]): OrchestrationV2ThreadRecovery {
  return {
    runId: RunId.make("run-1"),
    attemptId: RunAttemptId.make("attempt-1"),
    status,
    detail: "The provider reports this turn has ended.",
    updatedAt: DateTime.makeUnsafe("2026-01-01T00:00:00Z"),
  };
}

describe("thread recovery presentation", () => {
  it.each(["suspect", "stale", "recovering", "failed"] as const)(
    "queues follow-ups for the active %s incident only",
    (status) => {
      const incident = recovery(status);
      expect(recoveryQueuesFollowUps(incident, incident.runId)).toBe(true);
      expect(recoveryQueuesFollowUps(incident, RunId.make("new-run"))).toBe(false);
      expect(recoveryQueuesFollowUps(incident, null)).toBe(false);
    },
  );

  it("allows ordinary delivery after recovery and without a recovery receipt", () => {
    const receipt = recovery("recovered");
    expect(recoveryQueuesFollowUps(receipt, receipt.runId)).toBe(false);
    expect(recoveryQueuesFollowUps(null, receipt.runId)).toBe(false);
  });

  it("preserves incident timestamps through persistence and shell transport", () => {
    const incident = recovery("failed");
    const shell = { ...v2ThreadShell, recovery: incident };
    const shellJson = encodeThreadShell(shell);
    expect(shellJson.recovery?.updatedAt).toBe("2026-01-01T00:00:00.000Z");
    expect(decodeThreadShell(shellJson).recovery).toEqual(incident);
    const thread = { ...v2Projection.thread, recovery: incident };
    const threadJson = encodeAppThread(thread);
    expect(decodeAppThread(threadJson).recovery).toEqual(incident);
  });
  it("ignores an older incident when a new run owns activity", () => {
    const thread = presentThreadShell(EnvironmentId.make("env-1"), {
      ...v2ThreadShell,
      recovery: recovery("failed"),
      activeRunId: RunId.make("new-run"),
    });
    expect(thread.recovery).toBeNull();
  });

  it("keeps the active incident when a later queued run was cancelled", () => {
    const incident = recovery("failed");
    const thread = presentThreadShell(EnvironmentId.make("env-1"), {
      ...v2ThreadShell,
      recovery: incident,
      activeRunId: incident.runId,
      latestRunId: RunId.make("cancelled-later-run"),
    });
    expect(thread.recovery).toBe(incident);
  });
  it("does not replace working or claim failure for unconfirmed suspicion", () => {
    expect(recoverySuppressesWorking(recovery("suspect"))).toBe(false);
    expect(threadRecoveryStatusLabel(recovery("suspect"))).toBeNull();
    expect(presentThreadRecovery(recovery("suspect"), false)?.action).toBe("recover");
    expect(presentThreadRecovery(undefined, false)).toBeNull();
  });

  it("prevents another action while deterministic recovery runs", () => {
    const state = presentThreadRecovery(recovery("recovering"), false);
    expect(state?.busy).toBe(true);
    expect(state?.action).toBeNull();
    expect(state?.suppressWorking).toBe(true);
    expect(state?.description).toBe(recovery("recovering").detail);
  });

  it("offers agent repair only after deterministic techniques fail, then opens the existing thread", () => {
    expect(presentThreadRecovery(recovery("stale"), false)?.action).toBe("recover");
    expect(presentThreadRecovery(recovery("failed"), false)?.action).toBe("launch-repair");
    expect(
      presentThreadRecovery(
        {
          ...recovery("failed"),
          repairThreadId: ThreadId.make("repair-1"),
        },
        true,
      )?.action,
    ).toBe("view-repair");
    expect(threadRecoveryStatusLabel(recovery("failed"))).toBe("Needs repair");
  });

  it("offers to open a repair conversation when its linked shell is missing or deleted", () => {
    const incident = {
      ...recovery("failed"),
      repairThreadId: ThreadId.make("deleted-repair"),
    };
    const unavailable = presentThreadRecovery(incident, false);
    expect(unavailable?.action).toBe("launch-repair");
    expect(unavailable?.label).toBe("Open repair thread");
    expect(unavailable?.description).toContain("continue investigating this run");
    const available = presentThreadRecovery(incident, true);
    expect(available?.action).toBe("view-repair");
    expect(available?.label).toBe("View repair thread");
  });

  it("keeps a recovery receipt without an action or a broken-working indicator", () => {
    expect(presentThreadRecovery(recovery("recovered"), false)?.action).toBeNull();
    expect(recoverySuppressesWorking(recovery("recovered"))).toBe(false);
    expect(threadRecoveryStatusLabel(recovery("recovered"))).toBeNull();
  });
});

describe("thread recovery queue workflow", () => {
  it.each(["suspect", "stale", "recovering", "failed"] as const)(
    "keeps the follow-up queued without offering steering into a %s attempt",
    (status) => {
      const incident = { ...recovery(status), updatedAt: v2Now };
      const providerThreadId = ProviderThreadId.make("provider-thread");
      const providerSessionId = ProviderSessionId.make("provider-session");
      const queuedRunId = RunId.make("queued-run");
      const queuedMessageId = MessageId.make("queued-message");
      const { thread } = v2Projection;
      const driver = ProviderDriverKind.make("codex");
      const turns: OrchestrationV2TurnCapabilities = {
        exposesNativeTurnId: true,
        emitsTurnStarted: true,
        emitsTurnCompleted: true,
        supportsInterrupt: true,
        supportsActiveSteering: true,
        supportsSteeringByInterruptRestart: false,
        supportsQueuedMessages: true,
        terminalStatusQuality: "strong",
      };
      const activeRun: OrchestrationV2Run = {
        id: incident.runId,
        threadId: thread.id,
        ordinal: 1,
        providerInstanceId: thread.providerInstanceId,
        modelSelection: thread.modelSelection,
        providerThreadId,
        userMessageId: MessageId.make("active-message"),
        rootNodeId: null,
        activeAttemptId: incident.attemptId,
        status: "running",
        requestedAt: v2Now,
        startedAt: v2Now,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      };
      const projection: OrchestrationV2ThreadProjection = {
        ...v2Projection,
        thread: { ...thread, activeProviderThreadId: providerThreadId, recovery: incident },
        runs: [
          activeRun,
          {
            ...activeRun,
            id: queuedRunId,
            ordinal: 2,
            userMessageId: queuedMessageId,
            providerThreadId: null,
            activeAttemptId: null,
            status: "queued",
            startedAt: null,
          },
        ],
        messages: [
          {
            id: queuedMessageId,
            threadId: thread.id,
            runId: queuedRunId,
            nodeId: null,
            role: "user",
            text: "Continue later",
            attachments: [],
            streaming: false,
            createdBy: "user",
            creationSource: "web",
            createdAt: v2Now,
            updatedAt: v2Now,
          },
        ],
        providerTurns: [
          {
            id: ProviderTurnId.make("provider-turn"),
            providerThreadId,
            nodeId: NodeId.make("root-node"),
            runAttemptId: incident.attemptId,
            status: "running",
            ordinal: 1,
            nativeTurnRef: null,
            startedAt: v2Now,
            completedAt: null,
          },
        ],
        providerThreads: [
          {
            id: providerThreadId,
            driver,
            providerInstanceId: thread.providerInstanceId,
            providerSessionId,
            appThreadId: thread.id,
            ownerNodeId: null,
            nativeThreadRef: null,
            nativeConversationHeadRef: null,
            status: "active",
            firstRunOrdinal: 1,
            lastRunOrdinal: 1,
            handoffIds: [],
            forkedFrom: null,
            pendingBackgroundTasks: [],
            contextUsage: null,
            nativeMetadata: null,
            goal: null,
            createdAt: v2Now,
            updatedAt: v2Now,
          },
        ],
        providerSessions: [
          {
            id: providerSessionId,
            driver,
            providerInstanceId: thread.providerInstanceId,
            status: "running",
            cwd: ".",
            model: null,
            // Queue derivation only reads the turn capabilities.
            capabilities: { turns } as OrchestrationV2ProviderCapabilities,
            extensionStatuses: [],
            createdAt: v2Now,
            updatedAt: v2Now,
            lastError: null,
          },
        ],
      };

      const blocked = deriveThreadQueueWorkflowState(projection);
      expect(blocked.canPromoteToSteer).toBe(false);
      expect(blocked.queuedRuns).toMatchObject([
        {
          run: { id: queuedRunId, status: "queued" },
          messageId: queuedMessageId,
          text: "Continue later",
        },
      ]);
      expect(
        deriveThreadQueueWorkflowState({
          ...projection,
          thread: { ...projection.thread, recovery: { ...incident, status: "recovered" } },
        }).canPromoteToSteer,
      ).toBe(true);
      expect(
        deriveThreadQueueWorkflowState({
          ...projection,
          thread: {
            ...projection.thread,
            recovery: { ...incident, attemptId: RunAttemptId.make("previous-attempt") },
          },
        }).canPromoteToSteer,
      ).toBe(true);
    },
  );
});
