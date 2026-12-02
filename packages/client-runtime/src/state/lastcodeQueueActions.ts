import {
  isRuntimeModeAbove,
  parseGoalCommand,
  type OrchestrationV2Run,
  type OrchestrationV2ProviderSession,
  type ServerConfig,
} from "@t3tools/contracts";
import { isSlashCommand } from "@t3tools/shared/composerTrigger";
import {
  queueTargetIsStarting,
  supportsQueueSteering,
  worktreeSetupPending,
} from "@t3tools/shared/lastcodeQueueWait";
import {
  latestExecutedRun,
  usageLimitBlockedRun,
} from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";

import type { ThreadStructure } from "./models.ts";

export type QueueSendAction =
  | "start"
  | "skip-compaction"
  | "move-command"
  | "apply-goal"
  | "steer-when-ready"
  | "steer";

export type ThreadQueueConfig = Pick<ServerConfig, "providers" | "managedPolicy">;

type Message = ThreadStructure["messages"][number];

function usageLimitedProvider(projection: ThreadStructure) {
  const run = latestExecutedRun(projection.runs);
  if (run?.status !== "failed") return undefined;
  const session = projection.providerSessions
    .filter((candidate) => candidate.providerInstanceId === run.providerInstanceId)
    .reduce<(typeof projection.providerSessions)[number] | undefined>(
      (latest, candidate) =>
        latest === undefined || DateTime.isGreaterThan(candidate.updatedAt, latest.updatedAt)
          ? candidate
          : latest,
      undefined,
    );
  return usageLimitBlockedRun([run], projection.turnItems, session?.lastError ?? null) === null
    ? undefined
    : run.providerInstanceId;
}

export function deriveQueueRowActions(
  projection: ThreadStructure,
  input: {
    readonly activeRun: OrchestrationV2Run | null;
    readonly activeMessage: Message | undefined;
    readonly attachedSession: OrchestrationV2ProviderSession | undefined;
    readonly hasLiveProviderTurn: boolean;
    readonly skipCompaction: boolean;
    readonly stopping: boolean;
    readonly recovering: boolean;
    readonly config: ThreadQueueConfig | null | undefined;
  },
) {
  const { activeRun } = input;
  const canOperate = projection.thread.archivedAt == null && projection.thread.deletedAt == null;
  const canStart = canOperate && activeRun === null && !worktreeSetupPending(projection);
  const limitedProvider = canStart ? usageLimitedProvider(projection) : undefined;
  const startup = queueTargetIsStarting(activeRun, projection.providerTurns);
  const registered = (instanceId: OrchestrationV2Run["providerInstanceId"] | undefined) =>
    input.config?.providers.find((provider) => provider.instanceId === instanceId);
  // Startup promotion asks the configured adapter. The live path asks the attached session.
  const attachedTurns = input.attachedSession?.capabilities.turns;
  const turns = startup
    ? (registered(activeRun?.providerInstanceId)?.turnCapabilities ?? attachedTurns)
    : attachedTurns;
  const canSteer = turns !== undefined && supportsQueueSteering(turns);
  const canRestart = turns?.supportsInterrupt && turns.supportsSteeringByInterruptRestart;
  const maxRuntimeMode = input.config?.managedPolicy?.limits?.maxRuntimeMode;
  const canPark =
    startup && canSteer && !isRuntimeModeAbove(projection.thread.runtimeMode, maxRuntimeMode);
  const activeGoal = projection.providerThreads.find(
    (thread) => thread.id === activeRun?.providerThreadId,
  )?.goal;
  const canUseActiveRun = canOperate && activeRun !== null && !input.recovering;
  const activeIsSigningOut =
    input.activeMessage?.attachments.length === 0 &&
    input.activeMessage.text.trim().toLowerCase() === "/logout";

  return {
    turns,
    canStart,
    action(run: OrchestrationV2Run, message: Message | undefined): QueueSendAction | null {
      if (message === undefined) return null;
      const provider =
        message.followsThreadSelection === true
          ? projection.thread.modelSelection.instanceId
          : run.modelSelection.instanceId;
      if (canStart && (limitedProvider === undefined || limitedProvider !== provider))
        return "start";
      if (!canUseActiveRun) return null;
      if (input.skipCompaction) return "skip-compaction";
      if (run.freshContext === true || run.outputSchema !== undefined) return null;
      if (isSlashCommand(message)) {
        const goal = parseGoalCommand(message);
        const needsCurrentTurn =
          goal?.type === "set" ||
          goal?.type === "resume" ||
          ((goal?.type === "clear" || goal?.type === "pause") && activeGoal?.status === "active");
        const providerSnapshot = registered(provider);
        const providerDriver =
          providerSnapshot?.driver ??
          (provider === activeRun.providerInstanceId ? input.attachedSession?.driver : undefined);
        const supportsGoals =
          provider === activeRun.providerInstanceId
            ? (providerSnapshot?.turnCapabilities ?? turns)?.supportsNativeGoals
            : providerSnapshot?.turnCapabilities?.supportsNativeGoals;
        const nativeGoals =
          providerDriver === "codex" || providerDriver === "claudeAgent" || supportsGoals === true;
        if (
          goal !== null &&
          ((providerDriver === "antigravity" && nativeGoals && goal.type !== "set") ||
            (providerDriver === "claudeAgent" && (goal.type === "pause" || goal.type === "resume")))
        )
          return null;
        return needsCurrentTurn &&
          (nativeGoals || providerDriver === undefined) &&
          !input.stopping &&
          activeRun.status !== "waiting" &&
          !activeIsSigningOut
          ? "apply-goal"
          : "move-command";
      }
      if (!canSteer || activeIsSigningOut) return null;
      if (
        !canRestart &&
        (provider !== activeRun.providerInstanceId ||
          (message.attachments.length > 0 && turns?.activeSteeringAcceptsAttachments === false))
      )
        return null;
      if (canPark) return "steer-when-ready";
      return input.hasLiveProviderTurn ? "steer" : null;
    },
    steerScheduled(run: OrchestrationV2Run): boolean {
      return (
        startup &&
        run.steerWhenReadyRunId !== undefined &&
        run.steerWhenReadyRunId === activeRun?.id
      );
    },
  };
}
