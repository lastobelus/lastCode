import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";

export type ForkWorkspace = {
  readonly worktreePath: NonNullable<OrchestrationV2AppThread["worktreePath"]>;
  readonly branch: NonNullable<OrchestrationV2AppThread["branch"]>;
};

export function bindForkWorkspace(
  thread: OrchestrationV2AppThread,
  workspace: ForkWorkspace | undefined,
): OrchestrationV2AppThread {
  if (workspace === undefined) return thread;
  return {
    ...thread,
    ...workspace,
    branchPullRequest: null,
    emptyWorkspacePreparation: undefined,
    emptyWorkspacePreparationClaim: undefined,
    handoff: undefined,
    worktreeCleanup: undefined,
  };
}
