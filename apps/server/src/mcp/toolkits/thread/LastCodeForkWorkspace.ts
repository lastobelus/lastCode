import {
  GitRefName,
  type OrchestrationV2AppThread,
  type OrchestrationV2Command,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { ThreadManagementService } from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { dispatchFailure, unavailable } from "../../threadAccess.ts";

export const ForkWorktree = Schema.Struct({
  baseRef: GitRefName,
  branch: GitRefName,
});

export const dependencies = [GitVcsDriver.GitVcsDriver, ProjectService.ProjectService] as const;

type ForkCommand = Extract<OrchestrationV2Command, { readonly type: "thread.fork" }>;

export const dispatchFork = Effect.fn("LastCodeForkWorkspace.dispatchFork")(function* (
  threads: ThreadManagementService["Service"],
  source: Pick<OrchestrationV2AppThread, "projectId">,
  command: ForkCommand,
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
  const projects = yield* ProjectService.ProjectService;
  const project = yield* projects.getById(source.projectId).pipe(Effect.mapError(unavailable));
  if (Option.isNone(project))
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "The source thread's project was not found.",
    });
  const cwd = project.value.workspaceRoot;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const { baseRef, branch } = worktreeStrategy;
  const { stdout: revision } = yield* git
    .execute({
      operation: "LastCodeForkWorkspace.resolveBase",
      cwd,
      args: ["rev-parse", "--verify", "--end-of-options", `${baseRef}^{commit}`],
    })
    .pipe(
      Effect.mapError(
        () =>
          new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `Worktree base '${baseRef}' is unavailable in the source project's Git repository.`,
          }),
      ),
    );
  const refName = revision.trim();

  // Once Git creates the checkout, cancellation must either bind it or clean it up.
  return yield* Effect.uninterruptibleMask((restore) => {
    let claimedPath: string | undefined;
    return Effect.gen(function* () {
      const { worktree } = yield* restore(
        git.createWorktree(
          { cwd, refName, newRefName: branch, baseRefName: baseRef, path: null },
          {
            progress: {
              onWorktreeClaimed: (path) =>
                Effect.sync(() => {
                  claimedPath = path;
                }),
            },
          },
        ),
      ).pipe(
        Effect.mapError(
          (error) =>
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              message:
                error.reason === "branch_already_exists"
                  ? `Branch '${branch}' already exists. Choose a new branch for the fork.`
                  : `Could not create the fork's worktree on '${branch}': ${error.detail}`,
            }),
        ),
      );
      return yield* threads
        .dispatch(command, {
          forkWorkspace: { worktreePath: worktree.path, branch: worktree.refName },
        })
        .pipe(Effect.mapError(dispatchFailure));
    }).pipe(
      Effect.onError(() =>
        Effect.gen(function* () {
          if (claimedPath === undefined) return;
          const target = yield* threads.getThreadShell(command.targetThreadId);
          if (target?.worktreePath === claimedPath) return;
          yield* git.removeWorktree({ cwd, path: claimedPath, force: true });
          yield* git.deleteLocalBranch({ cwd, refName: branch, force: true });
        }).pipe(Effect.ignoreCause({ log: true })),
      ),
    );
  });
});
