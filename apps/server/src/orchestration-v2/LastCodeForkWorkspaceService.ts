import { GitCommandFailureReason, type GitCommandError } from "@t3tools/contracts/git";
import type { OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { TaskFolderError } from "@t3tools/contracts/workspaceFolders";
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
    operation: Schema.Literals([
      "read-project",
      "project-not-found",
      "plan-worktree",
      "missing-project-repository",
      "resolve-base",
      "checkout",
      "verify-checkout",
      "checkout-mismatch",
      "setup",
    ]),
    gitReason: Schema.optional(GitCommandFailureReason),
    exitCode: Schema.optional(Schema.NullOr(Schema.Int)),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message() {
    return `Fork worktree preparation failed during ${this.operation}.`;
  }
}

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
        (cause) =>
          new ForkWorkspacePreparationError({
            operation: "read-project",
            cause,
          }),
      ),
    );
    if (Option.isNone(project))
      return yield* new ForkWorkspacePreparationError({ operation: "project-not-found" });
    const { workspaceRoot: cwd } = project.value;
    const { stdout: rootProbe } = yield* git
      .execute({
        operation: "LastCodeForkWorkspace.checkRoot",
        cwd,
        args: ["rev-parse", "--is-inside-work-tree", "--show-prefix"],
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new ForkWorkspacePreparationError({
              operation: "missing-project-repository",
              cause,
            }),
        ),
      );
    // A checkout root reports true with an empty directory prefix.
    if (rootProbe.trim() !== "true")
      return yield* new ForkWorkspacePreparationError({ operation: "missing-project-repository" });
    const taskPlan = yield* taskFolders.plan({ projectId }).pipe(
      Effect.mapError(
        (cause) =>
          new ForkWorkspacePreparationError({
            operation: "plan-worktree",
            cause,
          }),
      ),
    );
    if (taskPlan?.projectIsRepository === false)
      return yield* new ForkWorkspacePreparationError({ operation: "missing-project-repository" });
    const { stdout: revision } = yield* git
      .execute({
        operation: "LastCodeForkWorkspace.resolveBase",
        cwd,
        args: ["rev-parse", "--verify", "--end-of-options", `${baseRef}^{commit}`],
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new ForkWorkspacePreparationError({
              operation: "resolve-base",
              cause,
            }),
        ),
      );
    const refName = revision.trim();

    // Once Git creates the checkout, cancellation must either bind it or clean it up.
    return yield* Effect.uninterruptibleMask((restore) => {
      let owned: { worktreePath: string; branch: string; taskFolder?: string } | undefined;
      let setupTerminal: string | undefined;
      const worktreeError = (cause: GitCommandError | TaskFolderError) =>
        new ForkWorkspacePreparationError({
          operation: "checkout",
          ...(cause._tag === "GitCommandError" && cause.reason !== undefined
            ? { gitReason: cause.reason }
            : {}),
          cause,
        });
      return Effect.gen(function* () {
        if (taskPlan === null) {
          const { worktree } = yield* restore(
            git.createWorktree(
              { cwd, refName, newRefName: branch, baseRefName: baseRef, path: null },
              {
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
            .pipe(
              Effect.mapError(
                (cause) =>
                  new ForkWorkspacePreparationError({
                    operation: "verify-checkout",
                    cause,
                  }),
              ),
            );
          if (
            !created.taskFolder.projectIsWorktree ||
            owned.branch !== branch ||
            checkedOut.commitSha !== refName
          )
            return yield* new ForkWorkspacePreparationError({ operation: "checkout-mismatch" });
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
                  (cause) =>
                    new ForkWorkspacePreparationError({
                      operation: "setup",
                      cause,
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
                        operation: "setup",
                        exitCode,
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
