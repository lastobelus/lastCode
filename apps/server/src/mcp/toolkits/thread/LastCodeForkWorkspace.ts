import { GitRefName } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as ForkWorkspace from "../../../orchestration-v2/LastCodeForkWorkspaceService.ts";
import type { ThreadManagementService } from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as TaskFolders from "../../../workspace/TaskFolders.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { dispatchFailure } from "../../threadAccess.ts";

export const ForkWorktree = Schema.Struct({
  baseRef: GitRefName,
  branch: GitRefName,
});

export const dependencies = [
  ForkWorkspace.LastCodeForkWorkspaceService,
  ServerSettings.ServerSettingsService,
] as const;

function preparationFailure(error: ForkWorkspace.ForkWorkspacePreparationError) {
  switch (error.operation) {
    case "project-not-found":
      return new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "The source thread's project was not found.",
      });
    case "read-project":
      return new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: "The source thread's project could not be read.",
      });
    case "plan-worktree":
      return new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "LastCode could not plan the fork's project worktree.",
      });
    case "missing-project-repository":
      return new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "A fork with a worktree needs a Git repository at the source project's root.",
      });
    case "resolve-base":
      return new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "The requested base is unavailable in the source project's local Git repository.",
      });
    case "checkout":
      return new OrchestratorMcpFailure({
        code: "orchestration_error",
        message:
          error.gitReason === "branch_already_exists"
            ? "The requested branch already exists. Choose a new branch for the fork."
            : "LastCode could not create the fork's worktree.",
      });
    case "verify-checkout":
    case "checkout-mismatch":
      return new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: "LastCode could not verify the branch and base of the new worktree.",
      });
    case "setup":
      return new OrchestratorMcpFailure({
        code: "orchestration_error",
        message:
          error.exitCode === undefined
            ? "LastCode could not run the fork's worktree setup."
            : `Worktree setup exited with ${error.exitCode ?? "no exit code"}.`,
      });
  }
}

export const dispatchFork = Effect.fn("mcp.dispatchFork")(function* (
  threads: ThreadManagementService["Service"],
  source: Pick<
    OrchestrationV2AppThread,
    "projectId" | "linkOrigin" | "runtimeMode" | "interactionMode"
  >,
  command: ForkWorkspace.ForkCommand,
  worktreeStrategy: typeof ForkWorktree.Type | undefined,
) {
  if (worktreeStrategy === undefined)
    return yield* threads.dispatch(command).pipe(Effect.mapError(dispatchFailure));

  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (!scope.capabilities.has("worktree"))
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "This MCP credential does not grant worktree capabilities.",
    });
  const settings = yield* ServerSettings.ServerSettingsService;
  const forks = yield* ForkWorkspace.LastCodeForkWorkspaceService;
  const projectCommands = Effect.gen(function* () {
    const asker =
      scope.thread !== undefined
        ? yield* threads.getThreadShell(scope.thread.threadId)
        : scope.client?.linked
          ? McpInvocationContext.clientModeCeiling(scope.client)
          : source;
    return TaskFolders.projectCommandsForAgent(
      source.linkOrigin,
      asker ?? { runtimeMode: "approval-required", interactionMode: "default" },
      settings.managedPolicy?.limits?.maxRuntimeMode,
    );
  }).pipe(Effect.orElseSucceed((): TaskFolders.ProjectCommands => "agent-below-full-access"));
  return yield* forks
    .fork({
      command,
      projectId: source.projectId,
      worktree: worktreeStrategy,
      projectCommands,
    })
    .pipe(
      Effect.mapError((error) =>
        error._tag === "ForkWorkspacePreparationError"
          ? preparationFailure(error)
          : dispatchFailure(error),
      ),
    );
});
