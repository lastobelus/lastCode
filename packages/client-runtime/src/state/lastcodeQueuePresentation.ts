import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import type { QueueWaitReason } from "@t3tools/contracts";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import type { QueueSendAction } from "./lastcodeQueueActions.ts";
export type { QueueSendAction } from "./lastcodeQueueActions.ts";
import type { QueuedThreadRun } from "./threadWorkflows.ts";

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
      return resolve(msg("Send now"));
    case "steer":
      return resolve(msg("Steer now"));
    case "skip-compaction":
      return resolve(msg("Skip compaction and send"));
    case "move-command":
      return resolve(msg("Move command to front"));
    case "restart":
      return resolve(msg("Restart turn"));
    case "restart-when-ready":
      return resolve(msg("Restart after startup"));
    case "apply-goal":
      return resolve(msg("Apply goal (may stop turn)"));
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
