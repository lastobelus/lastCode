import {
  type GitCommandError,
  type OrchestrationV2Command,
  ProjectId,
  type TaskFolderError,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import { withWorkspaceLease } from "../workspace/workspaceLease.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

export type ForkCommand = Extract<OrchestrationV2Command, { readonly type: "thread.fork" }>;

export class ForkWorkspacePreparationError extends Schema.TaggedError<ForkWorkspacePreparationError>()(
  "ForkWorkspacePreparationError",
  {
    code: Schema.Literals(["invalid_request", "orchestration_error"]),
    message: Schema.String,
  },
) {}

type Dispatch = ReturnType<ThreadManagement.ThreadManagementService["Service"]["dispatch"]>;

export class LastCodeForkWorkspaceService extends Context.Service<
  LastCodeForkWorkspaceService,
  {
    readonly fork: (input: {
      readonly command: ForkCommand;
      readonly projectId: ProjectId;
      readonly worktree: { readonly baseRef: string; readonly branch: string };
      readonly projectCommands: Effect.Effect<TaskFolders.ProjectCommands>;
    }) => Effect.Effect<
      Effect.Success<Dispatch>,
      Effect.Error<Dispatch> | ForkWorkspacePreparationError
    >;
  }
>()("t3/orchestration-v2/LastCodeForkWorkspaceService") {}

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const taskFolders = yield* TaskFolders.TaskFolders;
  const setupScripts = yield* ProjectSetupScriptRunner.ProjectSetupScriptRunner;
  const terminals = yield* TerminalManager.TerminalManager;

  const fork: LastCodeForkWorkspaceService["Service"]["fork"] = Effect.fn(
    "LastCodeForkWorkspaceService.fork",
  )(function* ({ command, projectId, worktree: { baseRef, branch }, projectCommands }) {
    yield* threads.validateForkSource(command);
    const project = yield* projects.getById(projectId).pipe(
      Effect.mapError(
        () =>
          new ForkWorkspacePreparationError({
            code: "orchestration_error",
            message: "The source thread's project could not be read.",
          }),
      ),
    );
    if (Option.isNone(project))
      return yield* new ForkWorkspacePreparationError({
        code: "invalid_request",
        message: "The source thread's project was not found.",
      });
    const { workspaceRoot: cwd } = project.value;
    const taskPlan = yield* taskFolders.plan({ projectId }).pipe(
      Effect.mapError(
        (error) =>
          new ForkWorkspacePreparationError({
            code: "invalid_request",
            message: error.detail,
          }),
      ),
    );
    if (taskPlan?.projectIsRepository === false)
      return yield* new ForkWorkspacePreparationError({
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
            new ForkWorkspacePreparationError({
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
        new ForkWorkspacePreparationError({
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
            return yield* new ForkWorkspacePreparationError({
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
                  projectId: projectId,
                  projectCwd: cwd,
                  worktreePath,
                  project: project.value,
                  observeCompletion: {},
                }),
              ).pipe(
                Effect.mapError(
                  (error) =>
                    new ForkWorkspacePreparationError({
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
                      return yield* new ForkWorkspacePreparationError({
                        code: "orchestration_error",
                        message: `Worktree setup exited with ${exitCode ?? "no exit code"}.`,
                      });
                  }
                }
              }
            }
            return yield* threads.dispatch(command, {
              forkWorkspace: { worktreePath, branch: forkBranch },
            });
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
  return LastCodeForkWorkspaceService.of({ fork });
});

export const layer = Layer.effect(LastCodeForkWorkspaceService, make);
