import { isSlashCommand } from "@t3tools/shared/composerTrigger";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import type { QueueWaitReason } from "@t3tools/contracts";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import type { QueuedThreadRun, ThreadQueueWorkflowState } from "./threadWorkflows.ts";

type QueueSendAction = "start" | "skip-compaction" | "move-command" | "steer-when-ready" | "steer";

export function queuedRunSendAction(
  workflow: ThreadQueueWorkflowState | null,
  entry: QueuedThreadRun,
  ignoreStop = false,
): QueueSendAction | null {
  if (workflow?.canSendNow) return "start";
  if (!workflow?.canPromoteToSteer || (!ignoreStop && entry.stopBlocksPromotion)) return null;
  if (workflow.promoteSkipsCompaction) return "skip-compaction";
  if (entry.run.freshContext === true || entry.run.outputSchema !== undefined) return null;
  if (isSlashCommand({ text: entry.message?.text ?? entry.text, attachments: entry.attachments })) {
    return "move-command";
  }
  if (
    entry.run.steerWhenReadyRunId !== undefined &&
    entry.run.steerWhenReadyRunId === workflow.activeRun?.id
  )
    return null;
  if (workflow.activeRun?.status === "preparing" || workflow.activeRun?.status === "starting") {
    return "steer-when-ready";
  }
  return "steer";
}

export function queuedRunSendLabel(action: QueueSendAction, resolve: MFunctionType = mFallback) {
  switch (action) {
    case "start":
      return resolve(msg("Send now"));
    case "steer":
      return resolve(msg("Steer now"));
    case "skip-compaction":
      return resolve(msg("Skip compaction and send"));
    case "move-command":
      return resolve(msg("Run command next"));
    case "steer-when-ready":
      return resolve(msg("Steer after startup"));
  }
}

export function queueWaitLabel(reason: QueueWaitReason, resolve: MFunctionType = mFallback) {
  switch (reason) {
    case "pending_input":
      return resolve(msg("Current turn needs input"));
    case "preparing_worktree":
      return resolve(msg("Preparing worktree"));
    case "starting_turn":
      return resolve(msg("Current turn starting"));
    case "running_turn":
      return resolve(msg("Current turn running"));
    case "steering_unavailable":
      return resolve(msg("Provider can't steer the current turn"));
    case "finishing_turn":
      return resolve(msg("Current turn finishing"));
    case "queue_held":
      return resolve(msg("Queue on hold"));
    case "waiting_for_turn":
      return resolve(msg("Waiting to start"));
  }
}

export function queueAgeLabel(
  requestedAtMs: number,
  nowMs: number,
  resolve: MFunctionType = mFallback,
) {
  const seconds = Math.max(0, Math.floor((nowMs - requestedAtMs) / 1_000));
  return seconds === 0
    ? resolve(msg("Just queued"))
    : resolve(msg("Queued for {duration}", { duration: formatDuration(seconds * 1_000, resolve) }));
}

export function queuedSteerScheduledLabel(resolve: MFunctionType = mFallback) {
  return resolve(msg("Steer requested"));
}
