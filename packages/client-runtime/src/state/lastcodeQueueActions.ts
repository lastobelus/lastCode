import {
  isRuntimeModeAbove,
  parseGoalCommand,
  resolveProviderInstanceEnabled,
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
  | "restart-when-ready"
  | "restart"
  | "steer";

export type ThreadQueueConfig = Pick<ServerConfig, "providers" | "managedPolicy" | "settings">;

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
  const maxRuntimeMode = input.config?.managedPolicy?.limits?.maxRuntimeMode;
  const modeAboveCeiling = isRuntimeModeAbove(projection.thread.runtimeMode, maxRuntimeMode);
  const canStart =
    canOperate &&
    activeRun === null &&
    !modeAboveCeiling &&
    projection.thread.archivePending?.status !== "stopping" &&
    (projection.thread.handoff === undefined || projection.thread.handoff.state === "failed") &&
    !worktreeSetupPending(projection);
  const limitedProvider = canStart ? usageLimitedProvider(projection) : undefined;
  const startup = queueTargetIsStarting(activeRun, projection.providerTurns);
  const registered = (instanceId: OrchestrationV2Run["providerInstanceId"] | undefined) =>
    input.config?.providers.find((provider) => provider.instanceId === instanceId);
  const registeredTurns = registered(activeRun?.providerInstanceId)?.turnCapabilities;
  // Startup promotion asks the configured adapter. The live path asks the attached session.
  const attachedTurns = input.attachedSession?.capabilities.turns;
  const turns = startup ? (registeredTurns ?? attachedTurns) : attachedTurns;
  const canSteer = turns !== undefined && supportsQueueSteering(turns);
  const canRestart = turns?.supportsInterrupt && turns.supportsSteeringByInterruptRestart;
  const canPark = startup && canSteer && !modeAboveCeiling;
  const settings = input.config?.settings;
  const projectOverrides =
    settings?.projectSettingsOverrides[projection.thread.projectId]?.providerInstances;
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
      const selection =
        message.followsThreadSelection === true
          ? projection.thread.modelSelection
          : run.modelSelection;
      const provider = selection.instanceId;
      const goal = parseGoalCommand(message);
      const providerSnapshot = goal === null ? undefined : registered(provider);
      const goalDriver =
        goal === null
          ? undefined
          : (providerSnapshot?.driver ??
            (provider === activeRun?.providerInstanceId
              ? input.attachedSession?.driver
              : undefined));
      const goalTurns =
        providerSnapshot?.turnCapabilities ??
        (provider === activeRun?.providerInstanceId ? turns : undefined);
      const nativeGoals =
        goalDriver === "codex" ||
        goalDriver === "claudeAgent" ||
        goalTurns?.supportsNativeGoals === true;
      if (
        goal !== null &&
        ((goalDriver === "antigravity" && nativeGoals && goal.type !== "set") ||
          (goalDriver === "claudeAgent" && (goal.type === "pause" || goal.type === "resume")))
      )
        return null;
      if (canStart) {
        const instance =
          settings && Object.hasOwn(settings.providerInstances, provider)
            ? settings.providerInstances[provider]
            : undefined;
        const enabled =
          projectOverrides?.[provider]?.enabled ??
          (instance === undefined || resolveProviderInstanceEnabled(instance));
        return enabled && (limitedProvider === undefined || limitedProvider !== provider)
          ? "start"
          : null;
      }
      if (!canUseActiveRun) return null;
      if (input.skipCompaction) return "skip-compaction";
      if (run.freshContext === true || run.outputSchema !== undefined) return null;
      if (goal !== null || isSlashCommand(message)) {
        const stopsTurn =
          goal?.type === "set" ||
          goal?.type === "resume" ||
          ((goal?.type === "clear" || goal?.type === "pause") && activeGoal?.status === "active");
        return stopsTurn &&
          (nativeGoals || goalDriver === undefined) &&
          !input.stopping &&
          activeRun.status !== "waiting" &&
          !activeIsSigningOut
          ? "apply-goal"
          : "move-command";
      }
      if (!canSteer || activeIsSigningOut) return null;
      const changingProvider = provider !== activeRun.providerInstanceId;
      if (
        !changingProvider &&
        input.hasLiveProviderTurn &&
        (turns?.steerRequiresModelSwitchInSession ??
          registeredTurns?.steerRequiresModelSwitchInSession) === true &&
        input.attachedSession?.capabilities.sessions.supportsModelSwitchInSession === false &&
        selection.model !== activeRun.modelSelection.model
      )
        return null;
      const needsRestart =
        !turns?.supportsActiveSteering ||
        changingProvider ||
        (message.attachments.length > 0 && turns.activeSteeringAcceptsAttachments === false);
      if (needsRestart && !canRestart) return null;
      if (canPark) return needsRestart ? "restart-when-ready" : "steer-when-ready";
      if (!input.hasLiveProviderTurn) return null;
      return needsRestart ? "restart" : "steer";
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
