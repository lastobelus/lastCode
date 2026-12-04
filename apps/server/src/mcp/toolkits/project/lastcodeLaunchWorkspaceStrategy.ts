import { OrchestrationV2ThreadLaunchWorkspaceStrategy } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

const [rootStrategy, existingWorktreeStrategy, worktreeStrategy] =
  OrchestrationV2ThreadLaunchWorkspaceStrategy.members;

/**
 * Public MCP `workspaceStrategy` for `t3_thread_launch`.
 *
 * Omits `requireExactBase`, which is internal to remote worktree delegation
 * (`remoteWorktreeDispatchMode`) and expects a fetchable commit ID.
 */
export const LastCodeThreadLaunchWorkspaceStrategy = Schema.Union([
  rootStrategy,
  existingWorktreeStrategy,
  worktreeStrategy.mapFields(Struct.omit(["requireExactBase"])),
]);
