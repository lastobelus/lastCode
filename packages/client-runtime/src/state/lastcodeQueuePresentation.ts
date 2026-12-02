import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { parseGoalCommand, type QueueWaitReason } from "@t3tools/contracts";
import { isSlashCommand } from "@t3tools/shared/composerTrigger";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import type { QueuedThreadRun } from "./threadWorkflows.ts";

export type QueueSendAction =
  | "start"
  | "skip-compaction"
  | "move-command"
  | "apply-goal"
  | "request-delivery"
  | "steer";

export function queueAction(
  run: QueuedThreadRun["run"],
  message: QueuedThreadRun["message"],
  availability: {
    readonly canSendNow: boolean;
    readonly canPromoteToSteer: boolean;
    readonly promoteSkipsCompaction: boolean;
    readonly startup: boolean;
  },
): QueueSendAction | null {
  if (!message) return null;
  if (availability.canSendNow) return "start";
  if (!availability.canPromoteToSteer) return null;
  if (availability.promoteSkipsCompaction) return "skip-compaction";
  if (run.freshContext === true || run.outputSchema !== undefined) return null;
  if (parseGoalCommand(message) !== null) return "apply-goal";
  if (isSlashCommand({ text: message.text, attachments: message.attachments ?? [] }))
    return "move-command";
  return availability.startup ? "request-delivery" : "steer";
}

export function queuedRunSendAction(
  entry: QueuedThreadRun,
  ignoreStop = false,
): QueueSendAction | null {
  if ((!ignoreStop && entry.stopBlocksPromotion) || entry.steerScheduled) return null;
  return entry.sendAction ?? null;
}

export function queuedRunSendLabel(action: QueueSendAction, resolve: MFunctionType = mFallback) {
  switch (action) {
    case "start":
    case "steer":
      return resolve(msg("Send now"));
    case "skip-compaction":
      return resolve(msg("Skip compaction and send"));
    case "move-command":
      return resolve(msg("Move command to front"));
    case "apply-goal":
      return resolve(msg("Apply goal (may stop turn)"));
    case "request-delivery":
      return resolve(msg("Request send after startup"));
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

export function queuedDeliveryRequestedLabel(resolve: MFunctionType = mFallback) {
  return resolve(msg("Delivery requested"));
}
