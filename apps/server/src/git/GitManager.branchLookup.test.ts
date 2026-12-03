// @effect-diagnostics nodeBuiltinImport:off
import { type PullRequestDetail, ProjectId } from "@t3tools/contracts";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as Clock from "effect/Clock";
import { expect } from "vite-plus/test";
import {
  runGit,
  createBareRemote,
  configureRemote,
  configureVisibleRemoteUrlWithLocalRewrite,
  makeRepo,
  describeGitManager,
} from "./GitManager.repository.testkit.ts";
import {
  type FakeProviderScenario,
  listed,
  listedSelectors,
  createFakeSourceControlProvider,
} from "./GitManager.provider.testkit.ts";
import { makeManager } from "./GitManager.testkit.ts";

describeGitManager({
  "tracked branches": [
    (it) =>
      it.effect("branch PR lookup uses a saved tracked branch without changing checkout", () =>
        Effect.gen(function* () {
          const repoDir = yield* makeRepo();
          const remoteDir = yield* createBareRemote();
          yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
          yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
          yield* runGit(repoDir, ["checkout", "-b", "feature/saved-branch"]);
          yield* runGit(repoDir, ["push", "-u", "origin", "feature/saved-branch"]);
          yield* runGit(repoDir, ["checkout", "main"]);

          const { manager } = yield* makeManager({
            providerScenario: {
              prListSequence: [
                [
                  {
                    number: 216,
                    title: "Saved branch PR",
                    url: "https://github.com/pingdotgg/t3code/pull/216",
                    baseRefName: "main",
                    headRefName: "feature/saved-branch",
                    headSha: "a".repeat(40),
                    state: "open",
                    updatedAt: "2026-04-03T15:00:00Z",
                  },
                ],
              ],
            },
          });

          const pullRequest = yield* manager.branchPullRequest({
            cwd: repoDir,
            branch: "feature/saved-branch",
          });

          expect(pullRequest).toMatchObject({
            number: 216,
            title: "Saved branch PR",
            url: "https://github.com/pingdotgg/t3code/pull/216",
            baseRef: "main",
            headRef: "feature/saved-branch",
            headSha: "a".repeat(40),
            state: "open",
            closedAt: null,
            mergedAt: null,
            updatedAt: "2026-04-03T15:00:00.000Z",
          });
          expect((yield* runGit(repoDir, ["branch", "--show-current"])).stdout.trim()).toBe("main");
        }),
      ),

    (it) =>
      it.effect("branch PR lookup uses the default branch from a non-origin remote", () =>
        Effect.gen(function* () {
          const repoDir = yield* makeRepo();
          const remoteDir = yield* createBareRemote();
          yield* runGit(repoDir, ["remote", "add", "upstream", remoteDir]);
          yield* runGit(repoDir, ["push", "-u", "upstream", "main"]);
          yield* runGit(repoDir, ["checkout", "-b", "develop"]);
          yield* runGit(repoDir, ["push", "-u", "upstream", "develop"]);
          yield* runGit(remoteDir, ["--git-dir=.", "symbolic-ref", "HEAD", "refs/heads/develop"]);
          yield* runGit(repoDir, ["remote", "set-head", "upstream", "develop"]);

          const { manager } = yield* makeManager({
            providerScenario: {
              prListSequence: [
                [
                  {
                    number: 221,
                    title: "Merged main PR",
                    url: "https://github.com/pingdotgg/codething-mvp/pull/221",
                    baseRefName: "develop",
                    headRefName: "main",
                    state: "merged",
                    mergedAt: "2026-04-07T15:00:00Z",
                    updatedAt: "2026-04-08T15:00:00Z",
                  },
                ],
              ],
            },
          });

          const pullRequest = yield* manager.branchPullRequest({ cwd: repoDir, branch: "main" });

          expect(pullRequest).toMatchObject({
            state: "merged",
            closedAt: null,
            mergedAt: "2026-04-07T15:00:00Z",
            updatedAt: "2026-04-08T15:00:00.000Z",
          });
        }),
      ),

    (it) =>
      it.effect("branch PR lookup uses the saved name after the local branch is deleted", () =>
        Effect.gen(function* () {
          const repoDir = yield* makeRepo();
          const remoteDir = yield* createBareRemote();
          yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
          yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
          yield* runGit(repoDir, ["checkout", "-b", "feature/deleted-local-branch"]);
          yield* runGit(repoDir, ["push", "-u", "origin", "feature/deleted-local-branch"]);
          yield* runGit(repoDir, ["checkout", "main"]);
          yield* runGit(repoDir, ["branch", "-D", "feature/deleted-local-branch"]);
          yield* runGit(repoDir, ["branch", "feature/deleted-local-branch/child"]);
          yield* runGit(repoDir, [
            "branch",
            "--set-upstream-to",
            "origin/main",
            "feature/deleted-local-branch/child",
          ]);

          const { manager, providerCalls } = yield* makeManager({
            providerScenario: {
              prListSequence: [
                [
                  {
                    number: 217,
                    title: "Deleted local branch PR",
                    url: "https://github.com/pingdotgg/t3code/pull/217",
                    baseRefName: "main",
                    headRefName: "feature/deleted-local-branch",
                    state: "merged",
                    updatedAt: "2026-04-04T15:00:00Z",
                  },
                ],
              ],
            },
          });

          const pullRequest = yield* manager.branchPullRequest({
            cwd: repoDir,
            branch: "feature/deleted-local-branch",
          });

          expect(pullRequest).toMatchObject({
            state: "merged",
            closedAt: null,
            mergedAt: null,
            updatedAt: "2026-04-04T15:00:00.000Z",
          });
          expect(listedSelectors(providerCalls).includes("feature/deleted-local-branch")).toBe(
            true,
          );
        }),
      ),

    (it) =>
      it.effect(
        "branch PR lookup recovers a deleted fork branch from its remote-tracking ref",
        () =>
          Effect.gen(function* () {
            const repoDir = yield* makeRepo();
            const originDir = yield* createBareRemote();
            const forkDir = yield* createBareRemote();
            yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
            yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
            yield* configureRemote(repoDir, "team/fork", forkDir, "team/fork");
            yield* runGit(repoDir, ["checkout", "-b", "feature/deleted-fork-branch"]);
            yield* runGit(repoDir, ["push", "-u", "team/fork", "feature/deleted-fork-branch"]);
            yield* runGit(repoDir, ["checkout", "main"]);
            yield* runGit(repoDir, ["branch", "-D", "feature/deleted-fork-branch"]);
            yield* configureVisibleRemoteUrlWithLocalRewrite(
              repoDir,
              "origin",
              "git@github.com:pingdotgg/codething-mvp.git",
              originDir,
            );
            yield* configureVisibleRemoteUrlWithLocalRewrite(
              repoDir,
              "team/fork",
              "git@github.com:contributor/codething-mvp.git",
              forkDir,
            );

            const { manager, providerCalls } = yield* makeManager({
              providerScenario: {
                prListByHeadSelector: {
                  "feature/deleted-fork-branch": [
                    {
                      number: 218,
                      title: "Deleted fork branch PR",
                      url: "https://github.com/pingdotgg/codething-mvp/pull/218",
                      baseRefName: "main",
                      headRefName: "feature/deleted-fork-branch",
                      state: "merged",
                      updatedAt: "2026-04-05T15:00:00Z",
                      isCrossRepository: true,
                      headRepositoryNameWithOwner: "contributor/codething-mvp",
                      headRepositoryOwnerLogin: "contributor",
                    },
                  ],
                },
              },
            });

            const pullRequest = yield* manager.branchPullRequest({
              cwd: repoDir,
              branch: "feature/deleted-fork-branch",
            });

            expect(pullRequest).toMatchObject({
              state: "merged",
              closedAt: null,
              mergedAt: null,
              updatedAt: "2026-04-05T15:00:00.000Z",
            });
            expect(
              listed(providerCalls).some(
                (call) =>
                  call.headSelector === "feature/deleted-fork-branch" && call.state === "all",
              ),
            ).toBe(true);
            expect(
              listedSelectors(providerCalls).some((selector) =>
                selector.startsWith("contributor:"),
              ),
            ).toBe(false);
          }),
      ),

    (it) =>
      it.effect("branch PR lookup rejects ambiguous deleted-branch remote refs", () =>
        Effect.gen(function* () {
          const repoDir = yield* makeRepo();
          const originDir = yield* createBareRemote();
          const forkDir = yield* createBareRemote();
          yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
          yield* runGit(repoDir, ["remote", "add", "fork", forkDir]);
          yield* runGit(repoDir, ["checkout", "-b", "feature/ambiguous-remote"]);
          yield* runGit(repoDir, ["push", "origin", "feature/ambiguous-remote"]);
          yield* runGit(repoDir, ["push", "fork", "feature/ambiguous-remote"]);
          yield* runGit(repoDir, ["checkout", "main"]);
          yield* runGit(repoDir, ["branch", "-D", "feature/ambiguous-remote"]);
          const { manager, providerCalls } = yield* makeManager();

          const error = yield* manager
            .branchPullRequest({ cwd: repoDir, branch: "feature/ambiguous-remote" })
            .pipe(Effect.flip);

          expect(error).toMatchObject({
            _tag: "GitManagerError",
            detail:
              "Multiple remotes track feature/ambiguous-remote. Its pull request is ambiguous.",
          });
          expect(providerCalls).toHaveLength(0);
        }),
      ),
  ],

  "fork branch lookup": [
    (it) =>
      it.effect("finds a fork PR for a branch pushed without an upstream", () =>
        Effect.gen(function* () {
          const repoDir = yield* makeRepo();
          const originDir = yield* createBareRemote();
          const forkDir = yield* createBareRemote();
          yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
          yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
          yield* runGit(repoDir, ["remote", "add", "fork", forkDir]);
          yield* runGit(repoDir, ["checkout", "-b", "feature/no-upstream-fork"]);
          yield* runGit(repoDir, ["push", "fork", "feature/no-upstream-fork"]);
          yield* configureVisibleRemoteUrlWithLocalRewrite(
            repoDir,
            "origin",
            "git@github.com:pingdotgg/codething-mvp.git",
            originDir,
          );
          yield* configureVisibleRemoteUrlWithLocalRewrite(
            repoDir,
            "fork",
            "git@github.com:contributor/codething-mvp.git",
            forkDir,
          );

          const providerScenario: FakeProviderScenario = {
            prListByHeadSelector: {
              "feature/no-upstream-fork": [
                {
                  number: 40,
                  title: "Another fork's PR",
                  url: "https://github.com/pingdotgg/codething-mvp/pull/40",
                  baseRefName: "main",
                  headRefName: "feature/no-upstream-fork",
                  state: "open",
                  isCrossRepository: true,
                  headRepositoryNameWithOwner: "someone-else/codething-mvp",
                  headRepositoryOwnerLogin: "someone-else",
                },
                {
                  number: 41,
                  title: "Our fork's PR",
                  url: "https://github.com/pingdotgg/codething-mvp/pull/41",
                  baseRefName: "main",
                  headRefName: "feature/no-upstream-fork",
                  state: "open",
                  isCrossRepository: true,
                  headRepositoryNameWithOwner: "contributor/codething-mvp",
                  headRepositoryOwnerLogin: "contributor",
                },
              ],
            },
          };
          const { manager } = yield* makeManager({ providerScenario });

          const pullRequest = yield* manager.branchPullRequest({
            cwd: repoDir,
            branch: "feature/no-upstream-fork",
          });
          expect(pullRequest?.number).toBe(41);
          expect((yield* manager.status({ cwd: repoDir })).pr?.number).toBe(41);

          yield* runGit(repoDir, ["commit", "--allow-empty", "-m", "Continue feature"]);
          const localHead = yield* runGit(repoDir, ["rev-parse", "HEAD"]);
          const pushedHead = yield* runGit(repoDir, [
            "rev-parse",
            "refs/remotes/fork/feature/no-upstream-fork",
          ]);
          expect(localHead.stdout.trim()).not.toBe(pushedHead.stdout.trim());
          const { manager: aheadManager } = yield* makeManager({ providerScenario });
          expect(
            (yield* aheadManager.branchPullRequest({
              cwd: repoDir,
              branch: "feature/no-upstream-fork",
            }))?.number,
          ).toBe(41);
          expect((yield* aheadManager.status({ cwd: repoDir })).pr?.number).toBe(41);

          yield* runGit(repoDir, ["config", "branch.feature/no-upstream-fork.remote", "origin"]);
          const upstream = yield* runGit(repoDir, [
            "for-each-ref",
            "--format=%(upstream:short)",
            "refs/heads/feature/no-upstream-fork",
          ]);
          expect(upstream.stdout.trim()).toBe("");
          const { manager: staleRemoteManager } = yield* makeManager({ providerScenario });
          expect(
            (yield* staleRemoteManager.branchPullRequest({
              cwd: repoDir,
              branch: "feature/no-upstream-fork",
            }))?.number,
          ).toBe(41);

          yield* runGit(repoDir, ["config", "--unset", "branch.feature/no-upstream-fork.remote"]);
          yield* runGit(repoDir, ["checkout", "-b", "diverged-push", "main"]);
          yield* runGit(repoDir, ["commit", "--allow-empty", "-m", "Rewrite fork head"]);
          yield* runGit(repoDir, [
            "push",
            "--force",
            "fork",
            "HEAD:refs/heads/feature/no-upstream-fork",
          ]);
          yield* runGit(repoDir, ["checkout", "feature/no-upstream-fork"]);
          const { manager: divergedManager } = yield* makeManager({ providerScenario });
          expect(
            yield* divergedManager.branchPullRequest({
              cwd: repoDir,
              branch: "feature/no-upstream-fork",
            }),
          ).toBeNull();
        }),
      ),

    (it) =>
      it.effect("prefers an exact fork ref but does not guess between equal refs", () =>
        Effect.gen(function* () {
          const repoDir = yield* makeRepo();
          const originDir = yield* createBareRemote();
          const firstForkDir = yield* createBareRemote();
          const secondForkDir = yield* createBareRemote();
          yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
          yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
          yield* runGit(repoDir, ["remote", "add", "first-fork", firstForkDir]);
          yield* runGit(repoDir, ["remote", "add", "second-fork", secondForkDir]);
          yield* runGit(repoDir, ["checkout", "-b", "feature/ambiguous-fork"]);
          yield* runGit(repoDir, ["push", "first-fork", "feature/ambiguous-fork"]);
          yield* configureVisibleRemoteUrlWithLocalRewrite(
            repoDir,
            "origin",
            "git@github.com:pingdotgg/codething-mvp.git",
            originDir,
          );
          yield* configureVisibleRemoteUrlWithLocalRewrite(
            repoDir,
            "first-fork",
            "git@github.com:contributor/codething-mvp.git",
            firstForkDir,
          );
          yield* configureVisibleRemoteUrlWithLocalRewrite(
            repoDir,
            "second-fork",
            "git@github.com:someone-else/codething-mvp.git",
            secondForkDir,
          );

          const providerScenario: FakeProviderScenario = {
            prListByHeadSelector: {
              "feature/ambiguous-fork": [
                {
                  number: 41,
                  title: "One fork's PR",
                  url: "https://github.com/pingdotgg/codething-mvp/pull/41",
                  baseRefName: "main",
                  headRefName: "feature/ambiguous-fork",
                  state: "open",
                  isCrossRepository: true,
                  headRepositoryNameWithOwner: "contributor/codething-mvp",
                  headRepositoryOwnerLogin: "contributor",
                },
              ],
            },
          };
          const { manager: singleRemoteManager } = yield* makeManager({ providerScenario });
          expect(
            (yield* singleRemoteManager.branchPullRequest({
              cwd: repoDir,
              branch: "feature/ambiguous-fork",
            }))?.number,
          ).toBe(41);

          yield* runGit(repoDir, ["push", "second-fork", "feature/ambiguous-fork"]);
          const { manager } = yield* makeManager({ providerScenario });
          expect(
            yield* manager.branchPullRequest({ cwd: repoDir, branch: "feature/ambiguous-fork" }),
          ).toBeNull();

          yield* runGit(repoDir, ["commit", "--allow-empty", "-m", "Continue feature"]);
          yield* runGit(repoDir, ["push", "first-fork", "feature/ambiguous-fork"]);
          const { manager: exactManager } = yield* makeManager({ providerScenario });
          expect(
            (yield* exactManager.branchPullRequest({
              cwd: repoDir,
              branch: "feature/ambiguous-fork",
            }))?.number,
          ).toBe(41);
        }),
      ),

    (it) =>
      it.effect("does not guess a fork when an ancestry probe fails", () =>
        Effect.gen(function* () {
          const repoDir = yield* makeRepo();
          const originDir = yield* createBareRemote();
          const forkDir = yield* createBareRemote();
          yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
          yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
          yield* runGit(repoDir, ["remote", "add", "fork", forkDir]);
          yield* runGit(repoDir, ["checkout", "-b", "feature/failed-probe"]);
          yield* runGit(repoDir, ["push", "fork", "feature/failed-probe"]);
          yield* runGit(repoDir, ["push", "origin", "feature/failed-probe"]);
          yield* runGit(repoDir, ["commit", "--allow-empty", "-m", "Local work"]);
          const treeOid = (yield* runGit(repoDir, ["rev-parse", "HEAD^{tree}"])).stdout.trim();
          yield* runGit(repoDir, [
            "update-ref",
            "refs/remotes/origin/feature/failed-probe",
            treeOid,
          ]);
          const forkProbe = yield* runGit(
            repoDir,
            ["merge-base", "--is-ancestor", "refs/remotes/fork/feature/failed-probe", "HEAD"],
            true,
          );
          expect(forkProbe.exitCode).toBe(0);
          const originProbe = yield* runGit(
            repoDir,
            ["merge-base", "--is-ancestor", "refs/remotes/origin/feature/failed-probe", "HEAD"],
            true,
          );
          expect(originProbe.exitCode).not.toBe(0);
          expect(originProbe.exitCode).not.toBe(1);
          yield* configureVisibleRemoteUrlWithLocalRewrite(
            repoDir,
            "origin",
            "git@github.com:pingdotgg/codething-mvp.git",
            originDir,
          );
          yield* configureVisibleRemoteUrlWithLocalRewrite(
            repoDir,
            "fork",
            "git@github.com:contributor/codething-mvp.git",
            forkDir,
          );

          const providerScenario: FakeProviderScenario = {
            prListByHeadSelector: {
              "feature/failed-probe": [
                {
                  number: 43,
                  title: "Failed probe PR",
                  url: "https://github.com/pingdotgg/codething-mvp/pull/43",
                  baseRefName: "main",
                  headRefName: "feature/failed-probe",
                  state: "open",
                  isCrossRepository: true,
                  headRepositoryNameWithOwner: "contributor/codething-mvp",
                  headRepositoryOwnerLogin: "contributor",
                },
              ],
            },
          };
          const { manager } = yield* makeManager({ providerScenario });
          expect(
            yield* manager.branchPullRequest({ cwd: repoDir, branch: "feature/failed-probe" }),
          ).toBeNull();
        }),
      ),

    (it) =>
      it.effect("reads a pull request again when this checkout pushed past its cached head", () =>
        Effect.gen(function* () {
          const repoDir = yield* makeRepo();
          const originDir = yield* createBareRemote();
          const forkDir = yield* createBareRemote();
          yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
          yield* runGit(repoDir, ["remote", "add", "team/fork", forkDir]);
          // The service's cache: a read is held until the pull request is invalidated.
          let hostHead = "";
          let held: PullRequestDetail | undefined;
          let hostReads = 0;
          const { manager } = yield* makeManager({
            pullRequests: {
              detail: () =>
                Effect.map(Clock.currentTimeMillis, (observedAt) => {
                  if (held === undefined) {
                    hostReads += 1;
                    held = {
                      state: "open",
                      headBranch: "feature",
                      headSha: hostHead,
                      observedAt,
                    } as unknown as PullRequestDetail;
                  }
                  return held;
                }),
              invalidate: () => Effect.sync(() => void (held = undefined)),
            },
          });
          const readHead = TestClock.adjust("1 second").pipe(
            Effect.andThen(
              manager.pullRequestDetail({
                cwd: repoDir,
                reference: {
                  projectId: ProjectId.make("project"),
                  repository: "acme/app",
                  number: 1,
                },
              }),
            ),
            Effect.map((detail) => detail.headSha),
          );
          const head = runGit(repoDir, ["rev-parse", "HEAD"]).pipe(
            Effect.map((result) => result.stdout.trim()),
          );
          const first = yield* head;
          hostHead = first;
          // A ref below the branch's name is not the branch.
          yield* runGit(repoDir, ["push", "origin", "HEAD:refs/heads/feature/below"]);
          yield* runGit(repoDir, ["commit", "--allow-empty", "-m", "next"]);
          expect(yield* readHead).toBe(first);
          expect(yield* readHead).toBe(first);

          yield* runGit(repoDir, ["checkout", "-b", "feature", first]);
          yield* runGit(repoDir, ["push", "team/fork", "feature"]);
          expect(yield* readHead).toBe(first);
          expect(hostReads).toBe(1);

          // The agent pushes: the host and the tracking ref move, the cache does not.
          yield* runGit(repoDir, ["commit", "--allow-empty", "-m", "pushed"]);
          yield* runGit(repoDir, ["push", "team/fork", "feature"]);
          hostHead = yield* head;
          expect(yield* readHead).toBe(hostHead);
          expect(yield* readHead).toBe(hostHead);
          expect(hostReads).toBe(2);

          // Someone else's push that this checkout has not fetched is newer than its view.
          hostHead = "0123456789abcdef0123456789abcdef01234567";
          held = undefined;
          expect(yield* readHead).toBe(hostHead);
          expect(yield* readHead).toBe(hostHead);
          expect(hostReads).toBe(3);
        }),
      ),

    (it) =>
      it.effect("finds a fork PR when the remote name contains a slash", () =>
        Effect.gen(function* () {
          const repoDir = yield* makeRepo();
          const originDir = yield* createBareRemote();
          const forkDir = yield* createBareRemote();
          yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
          yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
          yield* runGit(repoDir, ["remote", "add", "team/fork", forkDir]);
          yield* runGit(repoDir, ["checkout", "-b", "feature/slash-remote"]);
          yield* runGit(repoDir, ["push", "team/fork", "feature/slash-remote"]);
          yield* configureVisibleRemoteUrlWithLocalRewrite(
            repoDir,
            "origin",
            "git@github.com:pingdotgg/codething-mvp.git",
            originDir,
          );
          yield* configureVisibleRemoteUrlWithLocalRewrite(
            repoDir,
            "team/fork",
            "git@github.com:contributor/codething-mvp.git",
            forkDir,
          );

          const { manager } = yield* makeManager({
            providerScenario: {
              prListByHeadSelector: {
                "feature/slash-remote": [
                  {
                    number: 42,
                    title: "Slash remote PR",
                    url: "https://github.com/pingdotgg/codething-mvp/pull/42",
                    baseRefName: "main",
                    headRefName: "feature/slash-remote",
                    state: "open",
                    isCrossRepository: true,
                    headRepositoryNameWithOwner: "contributor/codething-mvp",
                    headRepositoryOwnerLogin: "contributor",
                  },
                ],
              },
            },
          });

          expect(
            (yield* manager.branchPullRequest({ cwd: repoDir, branch: "feature/slash-remote" }))
              ?.number,
          ).toBe(42);
        }),
      ),
  ],

  "remote changes during lookup": [
    (it) =>
      it.effect("branch PR lookup does not reuse a cached PR after the remote is repointed", () =>
        Effect.gen(function* () {
          const repoDir = yield* makeRepo();
          const originalRemoteDir = yield* createBareRemote();
          yield* runGit(repoDir, ["remote", "add", "origin", originalRemoteDir]);
          yield* runGit(repoDir, ["checkout", "-b", "feature/repointed-lookup"]);
          yield* runGit(repoDir, ["push", "-u", "origin", "feature/repointed-lookup"]);
          yield* configureVisibleRemoteUrlWithLocalRewrite(
            repoDir,
            "origin",
            "git@github.com:old-owner/old-repository.git",
            originalRemoteDir,
          );
          const { manager, providerCalls } = yield* makeManager({
            providerScenario: {
              prListSequence: [
                [
                  {
                    number: 219,
                    title: "Old repository PR",
                    url: "https://github.com/old-owner/old-repository/pull/219",
                    baseRefName: "main",
                    headRefName: "feature/repointed-lookup",
                    state: "merged",
                    updatedAt: "2026-04-06T15:00:00Z",
                  },
                ],
                [],
              ],
            },
          });

          const first = yield* manager.branchPullRequest({
            cwd: repoDir,
            branch: "feature/repointed-lookup",
          });
          expect(first?.state).toBe("merged");

          const replacementRemoteDir = yield* createBareRemote();
          yield* configureVisibleRemoteUrlWithLocalRewrite(
            repoDir,
            "origin",
            "git@github.com:new-owner/new-repository.git",
            replacementRemoteDir,
          );

          const second = yield* manager.branchPullRequest({
            cwd: repoDir,
            branch: "feature/repointed-lookup",
          });

          expect(second).toBeNull();
          expect(listed(providerCalls)).toHaveLength(2);
        }),
      ),

    (it) =>
      it.effect(
        "branch PR lookup reads remotes, branch remote config, and remote URLs at most once per lookup",
        () =>
          Effect.gen(function* () {
            const repoDir = yield* makeRepo();
            const remoteDir = yield* createBareRemote();
            yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
            yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
            yield* runGit(repoDir, ["remote", "set-head", "origin", "main"]);
            yield* configureVisibleRemoteUrlWithLocalRewrite(
              repoDir,
              "origin",
              "https://github.com/pingdotgg/t3code.git",
              remoteDir,
            );
            yield* runGit(repoDir, ["checkout", "-b", "feature/no-upstream"]);
            NodeFS.writeFileSync(NodePath.join(repoDir, "feature.txt"), "local work\n");
            yield* runGit(repoDir, ["add", "feature.txt"]);
            yield* runGit(repoDir, ["commit", "-m", "Local work"]);

            const gitCommands: string[] = [];
            const { manager, providerCalls } = yield* makeManager({
              gitCommands,
              providerScenario: {
                prListByHeadSelector: {
                  "feature/no-upstream": [
                    {
                      number: 409,
                      title: "Fork PR",
                      url: "https://github.com/pingdotgg/t3code/pull/409",
                      baseRefName: "main",
                      headRefName: "feature/no-upstream",
                      state: "open",
                      headRepositoryNameWithOwner: "contributor/t3code",
                      headRepositoryOwnerLogin: "contributor",
                    },
                  ],
                  "feature/fork-no-upstream": [
                    {
                      number: 410,
                      title: "Warm fork PR",
                      url: "https://github.com/pingdotgg/t3code/pull/410",
                      baseRefName: "main",
                      headRefName: "feature/fork-no-upstream",
                      state: "open",
                      headRepositoryNameWithOwner: "contributor/t3code",
                      headRepositoryOwnerLogin: "contributor",
                    },
                  ],
                },
              },
            });

            const countMatching = (predicate: (cmd: string) => boolean) =>
              gitCommands.filter(predicate).length;

            const unpublished = yield* manager.branchPullRequest({
              cwd: repoDir,
              branch: "feature/no-upstream",
            });
            expect(unpublished).toBeNull();
            expect(listed(providerCalls)).toHaveLength(0);
            expect(countMatching((cmd) => cmd === "remote")).toBe(1);
            expect(
              countMatching((cmd) => cmd === "config --get branch.feature/no-upstream.remote"),
            ).toBe(1);
            expect(countMatching((cmd) => cmd === "config --get-all remote.origin.url")).toBe(1);
            expect(gitCommands.length).toBeLessThanOrEqual(9);

            // Unpublished refresh lookup does not query the provider, so it keeps the 9-git budget.
            gitCommands.length = 0;
            expect(
              yield* manager.branchPullRequest(
                { cwd: repoDir, branch: "feature/no-upstream" },
                { refresh: true },
              ),
            ).toBeNull();
            expect(countMatching((cmd) => cmd === "remote")).toBe(1);
            expect(
              countMatching((cmd) => cmd === "config --get branch.feature/no-upstream.remote"),
            ).toBe(1);
            expect(countMatching((cmd) => cmd === "config --get-all remote.origin.url")).toBe(1);
            expect(gitCommands.length).toBeLessThanOrEqual(9);

            // External remote added while remembered remotes TTL (<5m) is still warm must still be seen
            // by the loader on a default (!freshGitState) lookup for another branch, with one git remote.
            const forkDir = yield* createBareRemote();
            yield* runGit(repoDir, ["remote", "add", "fork", forkDir]);
            yield* configureVisibleRemoteUrlWithLocalRewrite(
              repoDir,
              "fork",
              "https://github.com/contributor/t3code.git",
              forkDir,
            );
            yield* runGit(repoDir, ["checkout", "-b", "feature/fork-no-upstream"]);
            NodeFS.writeFileSync(NodePath.join(repoDir, "fork-only.txt"), "fork work\n");
            yield* runGit(repoDir, ["add", "fork-only.txt"]);
            yield* runGit(repoDir, ["commit", "-m", "Fork work"]);
            yield* runGit(repoDir, ["push", "fork", "feature/fork-no-upstream"]);
            yield* TestClock.adjust("2 minutes");
            gitCommands.length = 0;

            const warmForkPr = yield* manager.branchPullRequest({
              cwd: repoDir,
              branch: "feature/fork-no-upstream",
            });
            expect(warmForkPr?.number).toBe(410);
            expect(countMatching((cmd) => cmd === "remote")).toBe(1);
            expect(
              countMatching((cmd) => cmd === "config --get branch.feature/fork-no-upstream.remote"),
            ).toBe(1);
            expect(countMatching((cmd) => cmd === "config --get-all remote.origin.url")).toBe(1);
            // Fork URL is cold in the TTL map, so post-provider identity re-reads it to catch repoints.
            expect(countMatching((cmd) => cmd === "config --get-all remote.fork.url")).toBe(2);

            // Published refresh lookup re-reads remote URLs after querying the provider so external
            // remote repoints during the network call are still caught.
            yield* runGit(repoDir, ["checkout", "feature/no-upstream"]);
            yield* runGit(repoDir, ["push", "-u", "fork", "feature/no-upstream"]);
            gitCommands.length = 0;

            const forkPr = yield* manager.branchPullRequest(
              { cwd: repoDir, branch: "feature/no-upstream" },
              { refresh: true },
            );
            expect(forkPr?.number).toBe(409);
            expect(listedSelectors(providerCalls)).toContain("feature/no-upstream");
            expect(countMatching((cmd) => cmd === "remote")).toBe(1);
            expect(
              countMatching((cmd) => cmd === "config --get branch.feature/no-upstream.remote"),
            ).toBe(1);
            expect(countMatching((cmd) => cmd === "config --get-all remote.origin.url")).toBe(2);
            expect(countMatching((cmd) => cmd === "config --get-all remote.fork.url")).toBe(2);
          }),
      ),

    (it) =>
      it.effect(
        "branch PR lookup drops its per-lookup memo when invalidateStatus bumps the epoch mid-lookup",
        () =>
          Effect.gen(function* () {
            const repoDir = yield* makeRepo();
            const originalRemoteDir = yield* createBareRemote();
            yield* runGit(repoDir, ["remote", "add", "origin", originalRemoteDir]);
            yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
            yield* configureVisibleRemoteUrlWithLocalRewrite(
              repoDir,
              "origin",
              "git@github.com:old-owner/old-repository.git",
              originalRemoteDir,
            );
            yield* runGit(repoDir, ["checkout", "-b", "feature/mid-lookup-epoch"]);
            NodeFS.writeFileSync(NodePath.join(repoDir, "epoch.txt"), "change\n");
            yield* runGit(repoDir, ["add", "epoch.txt"]);
            yield* runGit(repoDir, ["commit", "-m", "Epoch test"]);

            const replacementRemoteDir = yield* createBareRemote();
            const gitCommands: string[] = [];
            const gate = {
              matches: (args: ReadonlyArray<string>) =>
                args[0] === "for-each-ref" &&
                args.includes("refs/heads/feature/mid-lookup-epoch") &&
                args.some((arg) => arg.startsWith("refs/remotes/")),
              reached: yield* Deferred.make<void>(),
              release: yield* Deferred.make<void>(),
            };
            const { manager } = yield* makeManager({
              gitCommands,
              gitSpawnGate: gate,
              providerScenario: {
                prListByHeadSelector: {
                  "feature/mid-lookup-epoch": [
                    {
                      number: 512,
                      title: "New repo PR",
                      url: "https://github.com/new-owner/new-repository/pull/512",
                      baseRefName: "main",
                      headRefName: "feature/mid-lookup-epoch",
                      state: "open",
                      headRepositoryNameWithOwner: "new-owner/new-repository",
                      headRepositoryOwnerLogin: "new-owner",
                    },
                  ],
                },
              },
            });

            const inFlight = yield* Effect.forkChild(
              manager.branchPullRequest({ cwd: repoDir, branch: "feature/mid-lookup-epoch" }),
            );
            yield* Deferred.await(gate.reached);

            // After resolveBranchHeadContext has already read origin's old URL into the per-lookup memo,
            // repoint origin, publish the branch, and bump the lookup epoch via invalidateStatus.
            yield* configureVisibleRemoteUrlWithLocalRewrite(
              repoDir,
              "origin",
              "git@github.com:new-owner/new-repository.git",
              replacementRemoteDir,
            );
            yield* runGit(repoDir, ["push", "-u", "origin", "feature/mid-lookup-epoch"]);
            yield* manager.invalidateStatus(repoDir);
            gitCommands.length = 0;
            yield* Deferred.succeed(gate.release, undefined);

            const raced = yield* Fiber.join(inFlight);
            expect(raced?.number).toBe(512);
            expect(raced?.repositoryKey).toBe("github.com/new-owner/new-repository");
            expect(gitCommands).toContain("config --get-all remote.origin.url");
          }),
      ),

    (it) =>
      it.effect(
        "default branch PR lookup re-reads origin URL after a provider query to catch mid-query repoints",
        () =>
          Effect.gen(function* () {
            const repoDir = yield* makeRepo();
            const originalRemoteDir = yield* createBareRemote();
            yield* runGit(repoDir, ["remote", "add", "origin", originalRemoteDir]);
            yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
            yield* configureVisibleRemoteUrlWithLocalRewrite(
              repoDir,
              "origin",
              "git@github.com:old-owner/old-repository.git",
              originalRemoteDir,
            );
            yield* runGit(repoDir, ["checkout", "-b", "feature/mid-provider-repoint"]);
            NodeFS.writeFileSync(NodePath.join(repoDir, "repoint.txt"), "change\n");
            yield* runGit(repoDir, ["add", "repoint.txt"]);
            yield* runGit(repoDir, ["commit", "-m", "Repoint test"]);
            yield* runGit(repoDir, ["push", "-u", "origin", "feature/mid-provider-repoint"]);

            const replacementRemoteDir = yield* createBareRemote();
            const providerReached = yield* Deferred.make<void>();
            const providerRelease = yield* Deferred.make<void>();
            const { service: github } = createFakeSourceControlProvider({
              prListSequence: [
                [
                  {
                    number: 511,
                    title: "Old repo PR",
                    url: "https://github.com/old-owner/old-repository/pull/511",
                    baseRefName: "main",
                    headRefName: "feature/mid-provider-repoint",
                    state: "open",
                    headRepositoryNameWithOwner: "old-owner/old-repository",
                    headRepositoryOwnerLogin: "old-owner",
                  },
                ],
                [
                  {
                    number: 513,
                    title: "New repo PR",
                    url: "https://github.com/new-owner/new-repository/pull/513",
                    baseRefName: "main",
                    headRefName: "feature/mid-provider-repoint",
                    state: "open",
                    headRepositoryNameWithOwner: "new-owner/new-repository",
                    headRepositoryOwnerLogin: "new-owner",
                  },
                ],
              ],
            });
            let providerCallCount = 0;
            const { manager } = yield* makeManager({
              sourceControlProvider: {
                ...github,
                listChangeRequests: (input) =>
                  Effect.gen(function* () {
                    providerCallCount += 1;
                    if (providerCallCount === 1) {
                      yield* Deferred.succeed(providerReached, undefined);
                      yield* Deferred.await(providerRelease);
                    }
                    return yield* github.listChangeRequests(input);
                  }),
              },
            });

            const inFlight = yield* Effect.forkChild(
              manager.branchPullRequest({ cwd: repoDir, branch: "feature/mid-provider-repoint" }),
            );
            yield* Deferred.await(providerReached);

            yield* configureVisibleRemoteUrlWithLocalRewrite(
              repoDir,
              "origin",
              "git@github.com:new-owner/new-repository.git",
              replacementRemoteDir,
            );
            yield* Deferred.succeed(providerRelease, undefined);

            const raced = yield* Fiber.join(inFlight);
            expect(providerCallCount).toBe(2);
            expect(raced?.number).toBe(513);
            expect(raced?.repositoryKey).toBe("github.com/new-owner/new-repository");
          }),
      ),

    // regression: #8600 settle threads server-side
    (it) =>
      it.effect("branch PR lookup propagates provider failures", () =>
        Effect.gen(function* () {
          const repoDir = yield* makeRepo();
          const remoteDir = yield* createBareRemote();
          yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
          yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
          yield* runGit(repoDir, ["checkout", "-b", "feature/lookup-failure"]);
          yield* runGit(repoDir, ["push", "-u", "origin", "feature/lookup-failure"]);
          yield* runGit(repoDir, ["checkout", "main"]);

          const { manager, providerCalls } = yield* makeManager({
            providerScenario: {
              failWith: "The host is signed out.",
            },
          });

          const error = yield* manager
            .branchPullRequest({ cwd: repoDir, branch: "feature/lookup-failure" })
            .pipe(Effect.flip);

          expect(error._tag).toBe("SourceControlProviderError");
          const refreshError = yield* manager
            .branchPullRequest(
              { cwd: repoDir, branch: "feature/lookup-failure" },
              { refresh: true },
            )
            .pipe(Effect.flip);
          expect(refreshError._tag).toBe("SourceControlProviderError");
          expect(listed(providerCalls)).toHaveLength(1);
          const retryError = yield* manager
            .branchPullRequest(
              { cwd: repoDir, branch: "feature/lookup-failure" },
              { refresh: true, retryFailure: true },
            )
            .pipe(Effect.flip);
          expect(retryError._tag).toBe("SourceControlProviderError");
          expect(listed(providerCalls)).toHaveLength(2);
        }),
      ),
  ],

  "deleted remote branches": [
    (it) =>
      it.effect("status finds a merged PR after its remote branch was deleted", () =>
        Effect.gen(function* () {
          const repoDir = yield* makeRepo();
          const remoteDir = yield* createBareRemote();
          yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
          yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
          yield* runGit(repoDir, ["checkout", "-b", "feature/merged-branch-deleted"]);
          yield* runGit(repoDir, ["push", "-u", "origin", "feature/merged-branch-deleted"]);

          // Deleting a merged head removes its tracking ref but leaves remote/merge config proving publication.
          yield* runGit(repoDir, ["push", "origin", "--delete", "feature/merged-branch-deleted"]);
          const configuredRemote = yield* runGit(repoDir, [
            "config",
            "--get",
            "branch.feature/merged-branch-deleted.remote",
          ]);
          const configuredMerge = yield* runGit(repoDir, [
            "config",
            "--get",
            "branch.feature/merged-branch-deleted.merge",
          ]);
          const trackingRef = yield* runGit(repoDir, [
            "for-each-ref",
            "--format=%(refname)",
            "refs/remotes/origin/feature/merged-branch-deleted",
          ]);
          expect(configuredRemote.stdout.trim()).toBe("origin");
          expect(configuredMerge.stdout.trim()).toBe("refs/heads/feature/merged-branch-deleted");
          expect(trackingRef.stdout.trim()).toBe("");

          const { manager, providerCalls } = yield* makeManager({
            providerScenario: {
              prListSequence: [
                [
                  {
                    number: 215,
                    title: "Merged branch was deleted",
                    url: "https://github.com/pingdotgg/t3code/pull/215",
                    baseRefName: "main",
                    headRefName: "feature/merged-branch-deleted",
                    state: "merged",
                    mergedAt: "2026-04-02T15:00:00Z",
                    updatedAt: "2026-04-02T15:00:00Z",
                  },
                ],
              ],
            },
          });

          const status = yield* manager.status({ cwd: repoDir });

          expect(status.hasUpstream).toBe(false);
          expect(status.pr).toEqual({
            number: 215,
            title: "Merged branch was deleted",
            url: "https://github.com/pingdotgg/t3code/pull/215",
            baseRef: "main",
            headRef: "feature/merged-branch-deleted",
            state: "merged",
            updatedAt: "2026-04-02T15:00:00.000Z",
          });
          expect(listed(providerCalls).length).toBeGreaterThan(0);
        }),
      ),
  ],
});
