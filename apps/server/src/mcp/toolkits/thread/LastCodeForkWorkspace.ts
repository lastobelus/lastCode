import {
  GitRefName,
  type GitCommandError,
  type OrchestrationV2AppThread,
  type OrchestrationV2Command,
  OrchestratorMcpFailure,
  type TaskFolderError,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { ThreadManagementService } from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../../../project/ProjectSetupScriptRunner.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as TerminalManager from "../../../terminal/Manager.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import * as TaskFolders from "../../../workspace/TaskFolders.ts";
import { withWorkspaceLease } from "../../../workspace/workspaceLease.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { dispatchFailure, unavailable } from "../../threadAccess.ts";

export const ForkWorktree = Schema.Struct({
  baseRef: GitRefName,
  branch: GitRefName,
});

export const dependencies = [
  GitVcsDriver.GitVcsDriver,
  ProjectService.ProjectService,
  ProjectSetupScriptRunner.ProjectSetupScriptRunner,
  ServerSettings.ServerSettingsService,
  TaskFolders.TaskFolders,
  TerminalManager.TerminalManager,
] as const;

type ForkCommand = Extract<OrchestrationV2Command, { readonly type: "thread.fork" }>;

export const dispatchFork = Effect.fn("LastCodeForkWorkspace.dispatchFork")(function* (
  threads: ThreadManagementService["Service"],
  source: Pick<
    OrchestrationV2AppThread,
    "projectId" | "linkOrigin" | "runtimeMode" | "interactionMode"
  >,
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
  const { workspaceRoot: cwd } = project.value;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const taskFolders = yield* TaskFolders.TaskFolders;
  const setupScripts = yield* ProjectSetupScriptRunner.ProjectSetupScriptRunner;
  const terminals = yield* TerminalManager.TerminalManager;
  const settings = yield* ServerSettings.ServerSettingsService;
  const { baseRef, branch } = worktreeStrategy;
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
  const taskPlan = yield* taskFolders.plan({ projectId: source.projectId }).pipe(
    Effect.mapError(
      (error) =>
        new OrchestratorMcpFailure({
          code: "invalid_request",
          message: error.detail,
        }),
    ),
  );
  if (taskPlan?.projectIsRepository === false)
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "A fork with a worktree needs a Git repository at the source project's root.",
    });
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
    let owned: { worktreePath: string; branch: string; taskFolder?: string } | undefined;
    let setupTerminal: string | undefined;
    const worktreeError = (error: GitCommandError | TaskFolderError) =>
      new OrchestratorMcpFailure({
        code: "orchestration_error",
        message:
          error._tag === "GitCommandError" && error.reason === "branch_already_exists"
            ? `Branch '${branch}' already exists. Choose a new branch for the fork.`
            : `Could not create the fork's worktree on '${branch}': ${error.detail}`,
      });
    return Effect.gen(function* () {
      if (taskPlan === null) {
        const { worktree } = yield* restore(
          git.createWorktree(
            { cwd, refName, newRefName: branch, baseRefName: baseRef, path: null },
            {
              rollbackOnCheckoutFailure: true,
              progress: {
                onWorktreeClaimed: (path) =>
                  Effect.sync(() => {
                    owned = { worktreePath: path, branch };
                  }),
              },
            },
          ),
        ).pipe(Effect.mapError(worktreeError));
        owned = { worktreePath: worktree.path, branch: worktree.refName };
      } else {
        const created = yield* restore(
          taskFolders.create({
            plan: taskPlan,
            branch,
            projectStart: { refName, baseRefName: baseRef },
            baseBranch: baseRef,
            startFromOrigin: false,
            projectCommands,
            rollbackOnCheckoutFailure: true,
            onClaimed: (folder, claimedBranch) =>
              Effect.sync(() => {
                owned = {
                  worktreePath: folder.projectPath,
                  branch: claimedBranch,
                  taskFolder: folder.root,
                };
              }),
          }),
        ).pipe(Effect.mapError(worktreeError));
        owned = {
          worktreePath: created.taskFolder.projectPath,
          branch: created.branch,
          taskFolder: created.taskFolder.root,
        };
        const checkedOut = yield* git
          .resolveCommit({
            cwd: owned.worktreePath,
            revision: "HEAD",
          })
          .pipe(Effect.mapError(worktreeError));
        if (
          !created.taskFolder.projectIsWorktree ||
          owned.branch !== branch ||
          checkedOut.commitSha !== refName
        )
          return yield* new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: `The project worktree did not have the requested branch '${branch}' and base '${baseRef}'.`,
          });
      }
      const { worktreePath, branch: forkBranch } = owned;
      return yield* withWorkspaceLease(
        worktreePath,
        Effect.gen(function* () {
          if ((yield* projectCommands) === "permitted") {
            const setup = yield* restore(
              setupScripts.runForThread({
                threadId: command.targetThreadId,
                projectId: source.projectId,
                projectCwd: cwd,
                worktreePath,
                project: project.value,
                observeCompletion: {},
              }),
            ).pipe(
              Effect.mapError(
                (error) =>
                  new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    message: error.message,
                  }),
              ),
            );
            if (setup.status === "started") {
              setupTerminal = setup.terminalId;
              if (setup.completion !== undefined) {
                if (setup.async) yield* setup.completion.pipe(Effect.forkDetach);
                else {
                  const { exitCode } = yield* restore(setup.completion);
                  if (exitCode !== 0)
                    return yield* new OrchestratorMcpFailure({
                      code: "orchestration_error",
                      message: `Worktree setup exited with ${exitCode ?? "no exit code"}.`,
                    });
                }
              }
            }
          }
          return yield* threads
            .dispatch(command, { forkWorkspace: { worktreePath, branch: forkBranch } })
            .pipe(Effect.mapError(dispatchFailure));
        }),
      );
    }).pipe(
      Effect.onError(() =>
        Effect.gen(function* () {
          if (owned === undefined) return;
          const target = yield* threads.getThreadShell(command.targetThreadId);
          if (target?.worktreePath === owned.worktreePath) return;
          if (setupTerminal !== undefined)
            yield* terminals
              .close({
                threadId: command.targetThreadId,
                terminalId: setupTerminal,
                deleteHistory: true,
              })
              .pipe(Effect.ignoreCause({ log: true }));
          if (owned.taskFolder !== undefined) {
            if ((yield* taskFolders.find(owned.taskFolder)) === null) return;
            yield* taskFolders.remove({
              root: owned.taskFolder,
              force: true,
              forget: true,
              deleteBranch: owned.branch,
              projectCommands,
            });
          } else {
            yield* git.removeWorktree({ cwd, path: owned.worktreePath, force: true });
            yield* git.deleteLocalBranch({ cwd, refName: owned.branch, force: true });
          }
        }).pipe(Effect.ignoreCause({ log: true })),
      ),
    );
  });
});
