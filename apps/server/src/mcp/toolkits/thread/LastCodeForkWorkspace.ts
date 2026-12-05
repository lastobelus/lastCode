import {
  GitRefName,
  type OrchestrationV2AppThread,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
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
          ? new OrchestratorMcpFailure({ code: error.code, message: error.message })
          : dispatchFailure(error),
      ),
    );
});
