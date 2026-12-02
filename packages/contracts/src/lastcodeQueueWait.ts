import * as Schema from "effect/Schema";

export const QueueWaitReason = Schema.Literals([
  "pending_input",
  "preparing_worktree",
  "starting_turn",
  "running_turn",
  "steering_unavailable",
  "finishing_turn",
  "queue_held",
  "waiting_for_turn",
]);
export type QueueWaitReason = typeof QueueWaitReason.Type;
