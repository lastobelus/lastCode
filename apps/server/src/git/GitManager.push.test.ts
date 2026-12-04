// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import { expect } from "vite-plus/test";
import {
  type GitActionProgressEvent,
  GitCommandError,
  SourceControlProviderError as SourceControlProviderFailure,
} from "@t3tools/contracts";
import * as GitManager from "./GitManager.ts";
import {
  runGit,
  createBareRemote,
  makeRepo,
  describeGitManager,
} from "./GitManager.repository.testkit.ts";
import { created, createFakeSourceControlProvider } from "./GitManager.provider.testkit.ts";
import { runStackedAction, makeManager } from "./GitManager.testkit.ts";

function makePublishedDevelopRepo() {
  return Effect.gen(function* () {
    const repoDir = yield* makeRepo();
    yield* runGit(repoDir, ["branch", "-m", "main", "develop"]);
    const remoteDir = yield* createBareRemote();
    yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
    yield* runGit(repoDir, ["push", "-u", "origin", "develop"]);
    return repoDir;
  });
}

describeGitManager({
  "feature branch actions": [
    (it) =>
      it.effect.each([
        {
          name: "a branch switch",
          start: ["switch", "main"],
          moveTo: ["switch", "terminal-work"],
          from: "main",
        },
        {
          name: "a detached commit switch",
          start: ["switch", "--detach", "main"],
          moveTo: ["switch", "--detach", "terminal-work"],
          from: "The starting commit",
        },
      ])("does not create a feature branch after $name moves the checkout", (scenario) =>
        Effect.gen(function* () {
          const cwd = yield* makeRepo();
          yield* runGit(cwd, ["switch", "-c", "terminal-work"]);
          yield* runGit(cwd, ["commit", "--allow-empty", "-m", "Unrelated branch commit"]);
          yield* runGit(cwd, scenario.start);
          NodeFS.writeFileSync(NodePath.join(cwd, "README.md"), "pending change\n");
          const { manager } = yield* makeManager();

          const error = yield* runStackedAction(
            manager,
            { cwd, action: "commit", featureBranch: true, commitMessage: "Add local notes" },
            {
              beforeCheckout: Effect.sync(() => {
                NodeChildProcess.execFileSync("git", scenario.moveTo, { cwd, stdio: "ignore" });
              }),
            },
          ).pipe(Effect.flip);

          expect(error.message).toContain(`${scenario.from} is no longer checked out at ${cwd}`);
          expect((yield* runGit(cwd, ["branch", "--list", "feature/*"])).stdout.trim()).toBe("");
          expect((yield* runGit(cwd, ["status", "--porcelain"])).stdout).toContain("README.md");
        }),
      ),

    (it) =>
      it.effect(
        "starts a feature branch from the starting branch after a later checkout switch",
        () =>
          Effect.gen(function* () {
            const cwd = yield* makeRepo();
            const mainSha = (yield* runGit(cwd, ["rev-parse", "main"])).stdout.trim();
            yield* runGit(cwd, ["switch", "-c", "terminal-work"]);
            yield* runGit(cwd, ["commit", "--allow-empty", "-m", "Unrelated branch commit"]);
            yield* runGit(cwd, ["switch", "main"]);
            NodeFS.writeFileSync(NodePath.join(cwd, "README.md"), "pending change\n");
            let checkingOut = false;
            const gate = {
              matches: (args: ReadonlyArray<string>) =>
                checkingOut && args.join(" ") === "symbolic-ref --quiet HEAD",
              reached: yield* Deferred.make<void>(),
              release: yield* Deferred.make<void>(),
            };
            const { manager } = yield* makeManager({ gitSpawnGate: gate });

            const action = yield* Effect.forkChild(
              runStackedAction(
                manager,
                { cwd, action: "commit", featureBranch: true, commitMessage: "Add local notes" },
                {
                  beforeCheckout: Effect.sync(() => {
                    checkingOut = true;
                  }),
                },
              ),
            );
            yield* Deferred.await(gate.reached);
            yield* runGit(cwd, ["switch", "terminal-work"]);
            yield* Deferred.succeed(gate.release, undefined);
            const result = yield* Fiber.join(action);

            expect(result.branch).toEqual({ status: "created", name: "feature/add-local-notes" });
            expect((yield* runGit(cwd, ["rev-parse", "HEAD^"])).stdout.trim()).toBe(mainSha);
          }),
      ),

    (it) =>
      it.effect("creates feature branch, commits, and pushes with featureBranch option", () =>
        Effect.gen(function* () {
          const repoDir = yield* makeRepo();
          const remoteDir = yield* createBareRemote();
          yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
          yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
          NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "hello\nfeature-branch\n");
          let generatedCount = 0;

          const { manager } = yield* makeManager({
            textGeneration: {
              generateCommitMessage: (input) =>
                Effect.sync(() => {
                  generatedCount += 1;
                  return {
                    subject: "Implement stacked git actions",
                    body: "",
                    ...(input.includeBranch
                      ? { branch: "feature/implement-stacked-git-actions" }
                      : {}),
                  };
                }),
            },
          });
          const result = yield* runStackedAction(manager, {
            cwd: repoDir,
            action: "commit_push",
            featureBranch: true,
          });

          expect(result.branch.status).toBe("created");
          expect(result.branch.name).toBe("feature/implement-stacked-git-actions");
          expect(result.commit.status).toBe("created");
          expect(result.push.status).toBe("pushed");
          expect(result.toast).toMatchObject({
            description: "Implement stacked git actions",
            cta: {
              kind: "run_action",
              label: "Create PR",
              action: {
                kind: "create_pr",
              },
            },
          });
          expect(result.toast.title).toMatch(
            /^Pushed [0-9a-f]{7} to origin\/feature\/implement-stacked-git-actions$/,
          );
          expect(
            yield* runGit(repoDir, ["rev-parse", "--abbrev-ref", "HEAD"]).pipe(
              Effect.map((result) => result.stdout.trim()),
            ),
          ).toBe("feature/implement-stacked-git-actions");

          const mainSha = yield* runGit(repoDir, ["rev-parse", "main"]).pipe(
            Effect.map((r) => r.stdout.trim()),
          );
          const mergeBase = yield* runGit(repoDir, ["merge-base", "main", "HEAD"]).pipe(
            Effect.map((r) => r.stdout.trim()),
          );
          expect(mergeBase).toBe(mainSha);
          expect(generatedCount).toBe(1);
        }),
      ),

    (it) =>
      it.effect.each([{ indexLocked: false }, { indexLocked: true }])(
        "reports the branch after a failing post-checkout hook switches HEAD (index locked: $indexLocked)",
        ({ indexLocked }) =>
          Effect.gen(function* () {
            const cwd = yield* makeRepo();
            yield* runGit(cwd, ["config", "core.hooksPath", ".git/hooks"]);
            NodeFS.mkdirSync(NodePath.join(cwd, ".git", "hooks"), { recursive: true });
            NodeFS.writeFileSync(
              NodePath.join(cwd, ".git", "hooks", "post-checkout"),
              `#!/bin/sh\n${indexLocked ? ": > .git/index.lock\n" : ""}exit 1\n`,
              { mode: 0o755 },
            );
            NodeFS.writeFileSync(NodePath.join(cwd, "README.md"), "pending change\n");
            const { manager } = yield* makeManager();
            const events: GitActionProgressEvent[] = [];
            const error = yield* runStackedAction(
              manager,
              { cwd, action: "commit", featureBranch: true, commitMessage: "Retry checkout" },
              {
                progressReporter: {
                  publish: (event) =>
                    Effect.sync(() => {
                      events.push(event);
                    }),
                },
              },
            ).pipe(Effect.flip);

            expect(error).toBeInstanceOf(GitCommandError);
            expect(NodeFS.existsSync(NodePath.join(cwd, ".git", "index.lock"))).toBe(indexLocked);
            expect((yield* runGit(cwd, ["branch", "--show-current"])).stdout.trim()).toBe(
              "feature/retry-checkout",
            );
            expect(events.at(-1)).toMatchObject({
              kind: "action_failed",
              phase: "branch",
              createdBranch: "feature/retry-checkout",
            });
          }),
      ),

    (it) =>
      it.effect.each([
        { branch: "fix/name", existingBranches: ["fix"], expected: "fix-2/name" },
        { branch: "fix/name", existingBranches: ["fix/name/child"], expected: "fix/name-2" },
      ])("commits on $expected when $branch has ref namespace collisions", (scenario) =>
        Effect.gen(function* () {
          const repoDir = yield* makeRepo();
          const mainSha = (yield* runGit(repoDir, ["rev-parse", "main"])).stdout.trim();
          for (const branch of scenario.existingBranches) {
            yield* runGit(repoDir, ["branch", branch]);
          }
          NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "hello\nnamespace-collision\n");

          const { manager } = yield* makeManager({
            textGeneration: {
              generateCommitMessage: () =>
                Effect.succeed({
                  subject: "Fix namespace collision",
                  body: "",
                  branch: scenario.branch,
                }),
            },
          });
          const result = yield* runStackedAction(manager, {
            cwd: repoDir,
            action: "commit",
            featureBranch: true,
          });

          expect(result.branch).toEqual({ status: "created", name: scenario.expected });
          expect(result.commit.status).toBe("created");
          expect((yield* runGit(repoDir, ["branch", "--show-current"])).stdout.trim()).toBe(
            scenario.expected,
          );
          expect((yield* runGit(repoDir, ["status", "--porcelain"])).stdout.trim()).toBe("");
          for (const branch of ["main", ...scenario.existingBranches]) {
            expect((yield* runGit(repoDir, ["rev-parse", branch])).stdout.trim()).toBe(mainSha);
          }
        }),
      ),
  ],

  "pushing commits": [
    (it) =>
      it.effect("changes nothing when the confirmed branch is no longer checked out", () =>
        Effect.gen(function* () {
          const repoDir = yield* makeRepo();
          yield* runGit(repoDir, ["checkout", "-b", "feature/moved"]);
          const remoteDir = yield* createBareRemote();
          yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
          yield* runGit(repoDir, ["commit", "--allow-empty", "-m", "Feature work"]);
          NodeFS.writeFileSync(NodePath.join(repoDir, "moved.txt"), "moved\n");

          const { manager } = yield* makeManager();
          for (const action of ["push", "commit_push"] as const) {
            const error = yield* runStackedAction(manager, {
              cwd: repoDir,
              action,
              expectedBranch: "main",
            }).pipe(Effect.flip);
            expect(error.message).toContain(`main is no longer checked out at ${repoDir}.`);
          }

          expect(
            yield* runGit(repoDir, ["log", "-1", "--pretty=%s"]).pipe(
              Effect.map((output) => output.stdout.trim()),
            ),
          ).toBe("Feature work");
          expect(
            yield* runGit(remoteDir, ["--git-dir=.", "branch", "--list"]).pipe(
              Effect.map((output) => output.stdout.trim()),
            ),
          ).toBe("");

          const result = yield* runStackedAction(manager, {
            cwd: repoDir,
            action: "push",
            expectedBranch: "feature/moved",
          });
          expect(result.push.status).toBe("pushed");
        }),
      ),

    (it) =>
      it.effect("pushes the confirmed branch when the checkout moves during the push", () =>
        Effect.gen(function* () {
          const repoDir = yield* makeRepo();
          const remoteDir = yield* createBareRemote();
          yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
          yield* runGit(repoDir, ["push", "-u", "origin", "HEAD:main"]);
          yield* runGit(repoDir, ["push", "origin", "HEAD:refs/heads/feature/moved"]);
          const initial = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
          yield* runGit(repoDir, ["config", "push.default", "current"]);
          yield* runGit(repoDir, ["switch", "-c", "feature/moved"]);
          yield* runGit(repoDir, ["commit", "--allow-empty", "-m", "Feature work"]);
          yield* runGit(repoDir, ["switch", "main"]);
          yield* runGit(repoDir, ["commit", "--allow-empty", "-m", "Main work"]);
          const mainTip = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
          const gate = {
            matches: (args: ReadonlyArray<string>) =>
              args.join(" ") === "config --get branch.main.remote",
            reached: yield* Deferred.make<void>(),
            release: yield* Deferred.make<void>(),
          };
          const { manager } = yield* makeManager({ gitSpawnGate: gate });

          const action = yield* Effect.forkChild(
            runStackedAction(manager, { cwd: repoDir, action: "push", expectedBranch: "main" }),
          );
          yield* Deferred.await(gate.reached);
          yield* runGit(repoDir, ["switch", "feature/moved"]);
          yield* Deferred.succeed(gate.release, undefined);
          const result = yield* Fiber.join(action);

          expect(result.push.status).toBe("pushed");
          const remoteTip = (branch: string) =>
            runGit(remoteDir, ["--git-dir=.", "rev-parse", branch]).pipe(
              Effect.map((output) => output.stdout.trim()),
            );
          expect(yield* remoteTip("main")).toBe(mainTip);
          expect(yield* remoteTip("feature/moved")).toBe(initial);
        }),
      ),

    (it) =>
      it.effect("opens no request for another branch when the checkout moves during the push", () =>
        Effect.gen(function* () {
          const repoDir = yield* makeRepo();
          const remoteDir = yield* createBareRemote();
          yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
          yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
          yield* runGit(repoDir, ["switch", "-c", "feature/other"]);
          yield* runGit(repoDir, ["commit", "--allow-empty", "-m", "Other work"]);
          yield* runGit(repoDir, ["push", "-u", "origin", "feature/other"]);
          yield* runGit(repoDir, ["switch", "-c", "feature/started", "main"]);
          yield* runGit(repoDir, ["push", "-u", "origin", "feature/started"]);
          yield* runGit(repoDir, ["commit", "--allow-empty", "-m", "Started work"]);
          const startedTip = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
          const gate = {
            // The push's own status read, after it learned which branch is checked out.
            matches: (args: ReadonlyArray<string>) =>
              args.slice(0, 3).join(" ") === "rev-list --left-right --count",
            reached: yield* Deferred.make<void>(),
            release: yield* Deferred.make<void>(),
          };
          const { manager, providerCalls } = yield* makeManager({ gitSpawnGate: gate });

          const action = yield* Effect.forkChild(
            runStackedAction(manager, { cwd: repoDir, action: "create_pr" }).pipe(Effect.flip),
          );
          yield* Deferred.await(gate.reached);
          yield* runGit(repoDir, ["switch", "feature/other"]);
          yield* Deferred.succeed(gate.release, undefined);
          const error = yield* Fiber.join(action);

          expect(error.message).toContain(
            `feature/started is no longer checked out at ${repoDir}.`,
          );
          expect(
            (yield* runGit(remoteDir, [
              "--git-dir=.",
              "rev-parse",
              "feature/started",
            ])).stdout.trim(),
          ).toBe(startedTip);
          expect(providerCalls.map((call) => call.operation)).not.toContain("createChangeRequest");
          expect(providerCalls).not.toContainEqual(
            expect.objectContaining({ headSelector: "feature/other" }),
          );
        }),
      ),

    (it) =>
      it.effect(
        "pushes and creates PR from a no-upstream branch when local commits are ahead of base",
        () =>
          Effect.gen(function* () {
            const repoDir = yield* makeRepo();
            yield* runGit(repoDir, ["checkout", "-b", "feature/no-upstream-pr"]);
            const remoteDir = yield* createBareRemote();
            yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
            NodeFS.writeFileSync(NodePath.join(repoDir, "feature.txt"), "feature\n");

            const { manager, providerCalls } = yield* makeManager({
              providerScenario: {
                prListSequence: [
                  [],
                  [
                    {
                      number: 77,
                      title: "Add no-upstream PR flow",
                      url: "https://github.com/pingdotgg/codething-mvp/pull/77",
                      baseRefName: "main",
                      headRefName: "feature/no-upstream-pr",
                    },
                  ],
                ],
              },
            });

            const result = yield* runStackedAction(manager, {
              cwd: repoDir,
              action: "commit_push_pr",
            });

            expect(result.branch.status).toBe("skipped_not_requested");
            expect(result.commit.status).toBe("created");
            expect(result.push.status).toBe("pushed");
            expect(result.push.setUpstream).toBe(true);
            expect(result.pr.status).toBe("created");
            expect(
              yield* runGit(repoDir, ["rev-parse", "--abbrev-ref", "@{upstream}"]).pipe(
                Effect.map((result) => result.stdout.trim()),
              ),
            ).toBe("origin/feature/no-upstream-pr");
            expect(
              created(providerCalls).some(
                (call) =>
                  call.baseRefName === "main" && call.headSelector === "feature/no-upstream-pr",
              ),
            ).toBe(true);
          }),
      ),

    (it) =>
      it.effect("pushes existing commits without committing dirty worktree changes", () =>
        Effect.gen(function* () {
          const repoDir = yield* makeRepo();
          yield* runGit(repoDir, ["checkout", "-b", "feature/push-dirty"]);
          const remoteDir = yield* createBareRemote();
          yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
          NodeFS.writeFileSync(NodePath.join(repoDir, "push-dirty.txt"), "push dirty\n");
          yield* runGit(repoDir, ["add", "push-dirty.txt"]);
          yield* runGit(repoDir, ["commit", "-m", "Push dirty branch"]);
          NodeFS.mkdirSync(NodePath.join(repoDir, ".vercel"));
          NodeFS.writeFileSync(NodePath.join(repoDir, ".vercel", "project.json"), "{}\n");

          const { manager } = yield* makeManager();
          const result = yield* runStackedAction(manager, {
            cwd: repoDir,
            action: "push",
          });

          expect(result.commit.status).toBe("skipped_not_requested");
          expect(result.push.status).toBe("pushed");
          expect(result.pr.status).toBe("skipped_not_requested");
          expect(
            yield* runGit(repoDir, ["status", "--porcelain"]).pipe(
              Effect.map((output) => output.stdout.trim()),
            ),
          ).toContain("?? .vercel/");
          expect(
            yield* runGit(remoteDir, [
              "--git-dir=.",
              "log",
              "-1",
              "--pretty=%s",
              "feature/push-dirty",
            ]).pipe(Effect.map((output) => output.stdout.trim())),
          ).toBe("Push dirty branch");
        }),
      ),

    (it) =>
      it.effect("finishes a pushed commit when the final status read fails", () =>
        Effect.gen(function* () {
          const repoDir = yield* makeRepo();
          yield* runGit(repoDir, ["checkout", "-b", "feature/status-after-push"]);
          const remoteDir = yield* createBareRemote();
          yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
          NodeFS.writeFileSync(NodePath.join(repoDir, "change.txt"), "change\n");
          const gate = {
            matches: (args: ReadonlyArray<string>) => args[0] === "push",
            reached: yield* Deferred.make<void>(),
            release: yield* Deferred.make<void>(),
          };
          const events: GitActionProgressEvent[] = [];
          const { manager } = yield* makeManager({ gitSpawnGate: gate });

          const action = yield* Effect.forkChild(
            runStackedAction(
              manager,
              { cwd: repoDir, action: "commit_push", commitMessage: "Status after push" },
              {
                progressReporter: {
                  publish: (event) =>
                    Effect.sync(() => {
                      events.push(event);
                    }),
                },
              },
            ),
          );
          yield* Deferred.await(gate.reached);
          NodeFS.appendFileSync(NodePath.join(repoDir, ".git", "config"), "\n[broken\n");
          yield* Deferred.succeed(gate.release, undefined);
          const result = yield* Fiber.join(action);

          expect(result.push.status).toBe("pushed");
          expect(result.toast.cta).toEqual({ kind: "none" });
          expect(events.at(-1)?.kind).toBe("action_finished");
          expect(
            (yield* runGit(remoteDir, [
              "--git-dir=.",
              "log",
              "-1",
              "--pretty=%s",
              "feature/status-after-push",
            ])).stdout.trim(),
          ).toBe("Status after push");
        }),
      ),

    (it) =>
      it.effect("hands the branch base to the host when a failed first push is retried", () =>
        Effect.gen(function* () {
          const repoDir = yield* makeRepo();
          const remoteDir = yield* createBareRemote();
          yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
          yield* runGit(repoDir, ["push", "-u", "origin", "HEAD:main"]);
          yield* runGit(repoDir, [
            "checkout",
            "-b",
            "feature/retried-push",
            "--track",
            "origin/main",
          ]);
          NodeFS.writeFileSync(NodePath.join(repoDir, "retried.txt"), "retried\n");
          yield* runGit(repoDir, ["add", "retried.txt"]);
          yield* runGit(repoDir, ["commit", "-m", "Retried push"]);
          const rejectOnce = NodePath.join(remoteDir, "reject-once");
          yield* runGit(remoteDir, [
            "--git-dir=.",
            "config",
            "core.hooksPath",
            NodePath.join(remoteDir, "hooks"),
          ]);
          NodeFS.writeFileSync(rejectOnce, "");
          NodeFS.writeFileSync(
            NodePath.join(remoteDir, "hooks", "pre-receive"),
            `#!/bin/sh\nif [ -f "${rejectOnce}" ]; then rm "${rejectOnce}"; exit 1; fi\n`,
            { mode: 0o755 },
          );

          const recorded: Array<{ branch: string; baseBranch: string }> = [];
          const { service } = createFakeSourceControlProvider();
          const { manager } = yield* makeManager({
            sourceControlProvider: {
              ...service,
              recordBranchBase: ({ branch, baseBranch }) =>
                Effect.sync(() => {
                  recorded.push({ branch, baseBranch });
                }),
            },
          });
          const failed = yield* runStackedAction(manager, { cwd: repoDir, action: "push" }).pipe(
            Effect.flip,
          );
          expect(failed).toBeDefined();
          const result = yield* runStackedAction(manager, { cwd: repoDir, action: "push" });

          expect(result.push.status).toBe("pushed");
          expect(recorded).toEqual([{ branch: "feature/retried-push", baseBranch: "main" }]);
        }),
      ),
  ],

  "publishing the default branch": [
    (it) =>
      it.effect("create_pr targets the remote default branch when it is not main", () =>
        Effect.gen(function* () {
          const repoDir = yield* makeRepo();
          const remoteDir = yield* createBareRemote();
          yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
          yield* runGit(repoDir, ["push", "origin", "HEAD:master"]);
          yield* runGit(repoDir, ["fetch", "origin"]);
          yield* runGit(repoDir, ["remote", "set-head", "origin", "master"]);

          yield* runGit(repoDir, ["checkout", "-b", "feature/master-default"]);
          NodeFS.writeFileSync(NodePath.join(repoDir, "master-default.txt"), "master default\n");
          yield* runGit(repoDir, ["add", "master-default.txt"]);
          yield* runGit(repoDir, ["commit", "-m", "Master default"]);

          const { manager, providerCalls } = yield* makeManager({
            providerScenario: {
              // Mirrors a provider that cannot report a default branch, as the Azure
              // DevOps CLI does when it cannot detect the repository.
              defaultBranch: "",
              prListSequence: [
                [],
                [
                  {
                    number: 505,
                    title: "Master default",
                    url: "https://github.com/pingdotgg/codething-mvp/pull/505",
                    baseRefName: "master",
                    headRefName: "feature/master-default",
                  },
                ],
              ],
            },
          });

          const result = yield* runStackedAction(manager, {
            cwd: repoDir,
            action: "create_pr",
          });

          expect(result.pr.status).toBe("created");
          expect(
            created(providerCalls).some(
              (call) =>
                call.baseRefName === "master" && call.headSelector === "feature/master-default",
            ),
          ).toBe(true);
        }),
      ),

    (it) =>
      it.effect.each([
        { localBranch: "develop" },
        // Pushes to origin's develop under a name that differs from the base.
        { localBranch: "origin/develop" },
      ] as const)(
        "commit_push_pr refuses to commit or push on the default branch when origin/HEAD is missing ($localBranch)",
        ({ localBranch }) =>
          Effect.gen(function* () {
            const repoDir = yield* makePublishedDevelopRepo();
            if (localBranch !== "develop") yield* runGit(repoDir, ["checkout", "-b", localBranch]);
            const readRemoteDevelop = runGit(repoDir, [
              "ls-remote",
              "origin",
              "refs/heads/develop",
            ]).pipe(Effect.map((output) => output.stdout));
            const remoteBefore = yield* readRemoteDevelop;
            const localBefore = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout;
            NodeFS.writeFileSync(NodePath.join(repoDir, "change.txt"), "change\n");

            const { manager } = yield* makeManager({
              providerScenario: { defaultBranch: "develop", prListSequence: [[], []] },
            });

            const error = yield* runStackedAction(manager, {
              cwd: repoDir,
              action: "commit_push_pr",
            }).pipe(Effect.flip);

            expect(yield* readRemoteDevelop).toBe(remoteBefore);
            expect((yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout).toBe(localBefore);
            expect(error.message).toContain("develop is the base branch");
          }),
      ),

    (it) =>
      it.effect("commit_push_pr on the default branch returns its open PR into another base", () =>
        Effect.gen(function* () {
          const repoDir = yield* makeRepo();
          const remoteDir = yield* createBareRemote();
          yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
          yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
          const releasePr = {
            number: 43,
            title: "Release",
            url: "https://github.com/pingdotgg/codething-mvp/pull/43",
            baseRefName: "release",
            headRefName: "main",
          };

          const { manager } = yield* makeManager({
            providerScenario: { defaultBranch: "main", prListSequence: [[releasePr], [releasePr]] },
          });
          const result = yield* runStackedAction(manager, {
            cwd: repoDir,
            action: "commit_push_pr",
          });

          expect(result.pr.status).toBe("opened_existing");
          expect(result.pr.number).toBe(43);
        }),
      ),

    (it) =>
      it.effect(
        "commit_push_pr publishes a branch that tracks the default branch under its own name",
        () =>
          Effect.gen(function* () {
            const repoDir = yield* makePublishedDevelopRepo();
            yield* runGit(repoDir, [
              "checkout",
              "-b",
              "t3code/feature",
              "--track",
              "origin/develop",
            ]);
            const readRemoteDevelop = runGit(repoDir, [
              "ls-remote",
              "origin",
              "refs/heads/develop",
            ]).pipe(Effect.map((output) => output.stdout));
            const remoteBefore = yield* readRemoteDevelop;
            NodeFS.writeFileSync(NodePath.join(repoDir, "change.txt"), "change\n");

            const { manager, providerCalls } = yield* makeManager({
              providerScenario: {
                defaultBranch: "develop",
                prListSequence: [
                  [],
                  [
                    {
                      number: 506,
                      title: "Feature",
                      url: "https://github.com/pingdotgg/codething-mvp/pull/506",
                      baseRefName: "develop",
                      headRefName: "t3code/feature",
                    },
                  ],
                ],
              },
            });

            const result = yield* runStackedAction(manager, {
              cwd: repoDir,
              action: "commit_push_pr",
            });

            expect(result.pr.status).toBe("created");
            expect(yield* readRemoteDevelop).toBe(remoteBefore);
            expect(
              created(providerCalls).some(
                (call) => call.baseRefName === "develop" && call.headSelector === "t3code/feature",
              ),
            ).toBe(true);
          }),
      ),
  ],

  "pull request metadata": [
    (it) =>
      it.effect("create_pr reports a created PR when the lookup after creation fails", () =>
        Effect.gen(function* () {
          const repoDir = yield* makeRepo();
          yield* runGit(repoDir, ["checkout", "-b", "feature/lookup-after-create"]);
          const remoteDir = yield* createBareRemote();
          yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
          NodeFS.writeFileSync(NodePath.join(repoDir, "lookup.txt"), "lookup\n");
          yield* runGit(repoDir, ["add", "lookup.txt"]);
          yield* runGit(repoDir, ["commit", "-m", "Lookup after create"]);
          yield* runGit(repoDir, ["push", "-u", "origin", "feature/lookup-after-create"]);

          const { service: github } = createFakeSourceControlProvider();
          let created = false;
          const { manager } = yield* makeManager({
            sourceControlProvider: {
              ...github,
              createChangeRequest: (input) =>
                github.createChangeRequest(input).pipe(
                  Effect.tap(() =>
                    Effect.sync(() => {
                      created = true;
                    }),
                  ),
                ),
              listChangeRequests: (input) =>
                created
                  ? Effect.fail(
                      new SourceControlProviderFailure({
                        provider: github.kind,
                        operation: "listChangeRequests",
                        cwd: input.cwd,
                        detail: "GitHub API rate limit exceeded.",
                      }),
                    )
                  : github.listChangeRequests(input),
            },
          });

          const result = yield* runStackedAction(manager, { cwd: repoDir, action: "create_pr" });

          expect(created).toBe(true);
          expect(result.pr).toMatchObject({
            status: "created",
            headBranch: "feature/lookup-after-create",
          });
          expect(result.pr.url).toBeUndefined();
        }),
      ),

    (it) =>
      it.effect("returns existing PR metadata for commit/push/pr action", () =>
        Effect.gen(function* () {
          const repoDir = yield* makeRepo();
          yield* runGit(repoDir, ["checkout", "-b", "feature/existing-pr"]);
          const remoteDir = yield* createBareRemote();
          yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
          yield* runGit(repoDir, ["push", "-u", "origin", "feature/existing-pr"]);

          const { manager, providerCalls } = yield* makeManager({
            providerScenario: {
              prListSequence: [
                [
                  {
                    number: 42,
                    title: "Existing PR",
                    url: "https://github.com/pingdotgg/codething-mvp/pull/42",
                    baseRefName: "main",
                    headRefName: "feature/existing-pr",
                  },
                ],
              ],
            },
          });
          const result = yield* runStackedAction(manager, {
            cwd: repoDir,
            action: "commit_push_pr",
          });

          expect(result.branch.status).toBe("skipped_not_requested");
          expect(result.pr.status).toBe("opened_existing");
          expect(result.pr.number).toBe(42);
          expect(result.toast).toEqual({
            title: "Opened PR #42",
            description: "Existing PR",
            cta: {
              kind: "open_pr",
              label: "View PR",
              url: "https://github.com/pingdotgg/codething-mvp/pull/42",
            },
          });
          expect(providerCalls.some((call) => call.operation === "getChangeRequest")).toBe(false);
        }),
      ),

    (it) =>
      it.effect("matches a host's mounted heads without confusing forks sharing a branch", () =>
        Effect.sync(() => {
          // A host that serves repositories below a mount names them without it.
          const repositoryNameFromRemoteUrl = (url: string) =>
            url.replace(/^https:\/\/[^/]+\/forgejo\//u, "").replace(/\.git$/u, "");
          for (const owner of ["maria", "reviewer"]) {
            const pr = {
              number: 42,
              title: "Greeting",
              url: "https://forgejo.example/forgejo/maria/project/pulls/42",
              baseRefName: "main",
              headRefName: "greeting",
              state: "open" as const,
              isDraft: false,
              closedAt: null,
              mergedAt: null,
              updatedAt: Option.none(),
              isCrossRepository: owner !== "maria",
              headRepositoryNameWithOwner: `${owner}/project`,
              headRepositoryOwnerLogin: owner,
            };
            const repository = GitManager.parseRepositoryNameWithOwnerFromRemoteUrl(
              `https://forgejo.example/forgejo/${owner}/project.git`,
              { repositoryNameFromRemoteUrl },
            );
            expect(repository).toBe(`${owner}/project`);
            const context = {
              headBranch: "greeting",
              headRepositoryNameWithOwner: repository,
              headRepositoryOwnerLogin: repository?.split("/")[0] ?? null,
              isCrossRepository: owner !== "maria",
            };
            expect(GitManager.matchesBranchHeadContext(pr, context)).toBe(true);
            expect(
              GitManager.matchesBranchHeadContext(pr, {
                ...context,
                headRepositoryNameWithOwner: "other/project",
                headRepositoryOwnerLogin: "other",
              }),
            ).toBe(false);
          }
          expect(
            GitManager.parseRepositoryNameWithOwnerFromRemoteUrl(
              "https://gitlab.example/group/maria/project.git",
              {},
            ),
          ).toBe("group/maria/project");
        }),
      ),

    (it) =>
      it.effect("rejects same-repo PR metadata when matching a cross-repo head context", () =>
        Effect.sync(() => {
          const headContext = {
            headBranch: "statemachine",
            headRepositoryNameWithOwner: "pingdotgg/codething-mvp",
            headRepositoryOwnerLogin: "pingdotgg",
            isCrossRepository: true,
          };

          expect(
            GitManager.matchesBranchHeadContext(
              {
                number: 41,
                title: "Same-repo PR",
                url: "https://github.com/pingdotgg/codething-mvp/pull/41",
                baseRefName: "main",
                headRefName: "statemachine",
                state: "open",
                updatedAt: Option.none(),
                isCrossRepository: false,
                headRepositoryNameWithOwner: "pingdotgg/codething-mvp",
                headRepositoryOwnerLogin: "pingdotgg",
              },
              headContext,
            ),
          ).toBe(false);

          expect(
            GitManager.matchesBranchHeadContext(
              {
                number: 142,
                title: "Fork PR",
                url: "https://github.com/pingdotgg/codething-mvp/pull/142",
                baseRefName: "main",
                headRefName: "statemachine",
                state: "open",
                updatedAt: Option.none(),
                isCrossRepository: true,
                headRepositoryNameWithOwner: "pingdotgg/codething-mvp",
                headRepositoryOwnerLogin: "pingdotgg",
              },
              headContext,
            ),
          ).toBe(true);
        }),
      ),

    (it) =>
      it.effect(
        "matches a same-repo PR when the remote URL still uses a renamed repository slug",
        () =>
          Effect.sync(() => {
            // origin is https://github.com/octo/old-name; GitHub lists the PR under the current name.
            const headContext = {
              headBranch: "feature/renamed",
              headRepositoryNameWithOwner: "octo/old-name",
              headRepositoryOwnerLogin: "octo",
              isCrossRepository: false,
            };

            expect(
              GitManager.matchesBranchHeadContext(
                {
                  number: 169,
                  title: "Draft PR",
                  url: "https://github.com/octo/new-name/pull/169",
                  baseRefName: "main",
                  headRefName: "feature/renamed",
                  state: "open",
                  updatedAt: Option.none(),
                  isCrossRepository: false,
                  headRepositoryNameWithOwner: "octo/new-name",
                  headRepositoryOwnerLogin: "octo",
                },
                headContext,
              ),
            ).toBe(true);
          }),
      ),

    (it) =>
      it.effect("accepts fork PR metadata when origin is the fork checkout remote", () =>
        Effect.sync(() => {
          const headContext = {
            headBranch: "t3code/git-audit-stability",
            headRepositoryNameWithOwner: "justsomelegs/t3code",
            headRepositoryOwnerLogin: "justsomelegs",
            isCrossRepository: false,
          };

          expect(
            GitManager.matchesBranchHeadContext(
              {
                number: 2284,
                title: "Improve branch mismatch warnings",
                url: "https://github.com/pingdotgg/t3code/pull/2284",
                baseRefName: "main",
                headRefName: "t3code/git-audit-stability",
                state: "open",
                updatedAt: Option.none(),
                isCrossRepository: true,
                headRepositoryNameWithOwner: "justsomelegs/t3code",
                headRepositoryOwnerLogin: "justsomelegs",
              },
              headContext,
            ),
          ).toBe(true);
        }),
      ),
  ],
});
