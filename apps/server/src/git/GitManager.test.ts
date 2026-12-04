// @effect-diagnostics nodeBuiltinImport:off
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as WorkspaceAcquisitionTestkit from "../workspace/WorkspaceAcquisition.testkit.ts";
import * as SuspensionRegistryTestkit from "../workspace/WorktreeSuspensionRegistry.testkit.ts";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { expect } from "vite-plus/test";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProjectConfig from "../vcs/VcsProjectConfig.ts";
import * as GitWorkflowService from "./GitWorkflowService.ts";
import * as GitManager from "./GitManager.ts";
import {
  makeTempDir,
  removePath,
  makeDirectory,
  runGit,
  createBareRemote,
  configureVisibleRemoteUrlWithLocalRewrite,
  makeRepo,
  describeGitManager,
} from "./GitManager.repository.testkit.ts";
import {
  type FakeChangeRequest,
  type FakeProviderScenario,
} from "./GitManager.provider.testkit.ts";
import { makeManager } from "./GitManager.testkit.ts";

function squashMergeIntoRemoteMain(repoDir: string, branch: string) {
  return Effect.gen(function* () {
    yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
    yield* runGit(repoDir, ["checkout", "-b", branch]);
    NodeFS.writeFileSync(NodePath.join(repoDir, "squash.txt"), "one\ntwo\n");
    yield* runGit(repoDir, ["add", "squash.txt"]);
    yield* runGit(repoDir, ["commit", "-m", "Feature work"]);
    yield* runGit(repoDir, ["push", "-u", "origin", branch]);
    // The host squash-merges: a new commit on main with the branch's tree, not the branch's commit.
    const squash = yield* runGit(repoDir, [
      "commit-tree",
      "HEAD^{tree}",
      "-p",
      "origin/main",
      "-m",
      "Feature work (#217)",
    ]);
    yield* runGit(repoDir, ["push", "origin", `${squash.stdout.trim()}:refs/heads/main`]);
    return (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
  });
}

const squashMergedPr = (branch: string, headSha: string): FakeChangeRequest => ({
  number: 217,
  title: "Feature work",
  url: "https://github.com/pingdotgg/t3code/pull/217",
  baseRefName: "main",
  headRefName: branch,
  headSha,
  state: "merged",
  mergedAt: "2026-04-02T15:00:00Z",
  updatedAt: "2026-04-02T15:00:00Z",
});

describeGitManager({
  "repository status": [
    (it) =>
      it.effect(
        "publishes local Git changes during a held PR lookup without caching its old branch",
        () =>
          Effect.gen(function* () {
            const repoDir = yield* makeRepo("t3code-refresh-status-gh-gate-");
            yield* runGit(repoDir, ["checkout", "-b", "release"]);
            const remoteDir = yield* createBareRemote();
            yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
            yield* runGit(repoDir, ["push", "-u", "origin", "release"]);
            yield* runGit(repoDir, ["tag", "release"]);
            const oldPr = {
              number: 613,
              title: "Release PR",
              url: "https://github.com/pingdotgg/codething-mvp/pull/613",
              baseRefName: "main",
              headRefName: "release",
            };
            const newPr = { ...oldPr, number: 614, headRefName: "heads/release" };
            const providerScenario: FakeProviderScenario = {
              prListSequence: [oldPr, oldPr, newPr].map((pr) => [pr]),
            };
            const { manager } = yield* makeManager({ providerScenario });
            const context = yield* Layer.build(
              VcsStatusBroadcaster.layer.pipe(
                Layer.provide(
                  GitWorkflowService.layer.pipe(
                    Layer.provide(
                      Layer.merge(
                        WorkspaceAcquisitionTestkit.layer,
                        SuspensionRegistryTestkit.layer,
                      ),
                    ),
                    Layer.provide(Layer.succeed(GitManager.GitManager, manager)),
                    Layer.provide(
                      VcsDriverRegistry.layer.pipe(
                        Layer.provide(VcsProjectConfig.layer),
                        Layer.provide(VcsProcess.layer),
                      ),
                    ),
                  ),
                ),
                Layer.provide(
                  Layer.mock(BackgroundPolicy.BackgroundPolicy)({
                    shouldRunScopeWork: () => Effect.succeed(true),
                  }),
                ),
              ),
            );
            const broadcaster = Context.get(context, VcsStatusBroadcaster.VcsStatusBroadcaster);
            const initial = yield* broadcaster.getStatus({ cwd: repoDir });
            expect(initial.refName).toBe("release");
            expect(initial.pr?.number).toBe(613);

            const subscribed = yield* Deferred.make<void>();
            const published = yield* Deferred.make<void>();
            yield* broadcaster.streamStatus({ cwd: repoDir, includeRemote: false }).pipe(
              Stream.runForEach((event) => {
                if (event._tag === "snapshot") return Deferred.succeed(subscribed, undefined);
                if (event._tag === "localUpdated" && event.local.hasWorkingTreeChanges) {
                  return Deferred.succeed(published, undefined);
                }
                return Effect.void;
              }),
              Effect.forkScoped,
            );
            yield* Deferred.await(subscribed);
            const gate = {
              started: yield* Deferred.make<void>(),
              release: yield* Deferred.make<void>(),
            };
            providerScenario.prListGate = gate;
            const fs = yield* FileSystem.FileSystem;
            yield* fs.writeFileString(
              NodePath.join(repoDir, "README.md"),
              "changed before refresh\n",
            );
            const completed = yield* Deferred.make<void>();
            const refresh = yield* broadcaster
              .refreshStatus(repoDir)
              .pipe(Effect.ensuring(Deferred.succeed(completed, undefined)), Effect.forkScoped);
            yield* Deferred.await(gate.started);
            const pending = Option.getOrThrow(
              yield* Stream.runHead(
                broadcaster.streamStatus({ cwd: repoDir, includeRemote: false }),
              ),
            );
            expect(pending._tag).toBe("snapshot");
            if (pending._tag === "snapshot") expect(pending.local.hasWorkingTreeChanges).toBe(true);
            yield* Deferred.await(published);
            expect(yield* Deferred.isDone(completed)).toBe(false);

            yield* runGit(repoDir, ["checkout", "-b", "heads/release"]);
            yield* runGit(repoDir, ["push", "-u", "origin", "refs/heads/heads/release"]);
            yield* Deferred.succeed(gate.release, undefined);
            const refreshed = yield* Fiber.join(refresh);
            expect(refreshed.refName).toBe("heads/release");
            expect(refreshed.hasWorkingTreeChanges).toBe(true);
            expect(refreshed.pr).toBeNull();
            const snapshot = Option.getOrThrow(
              yield* Stream.runHead(
                broadcaster.streamStatus({ cwd: repoDir, includeRemote: false }),
              ),
            );
            expect(snapshot._tag).toBe("snapshot");
            if (snapshot._tag === "snapshot") expect(snapshot.remote).toBeNull();

            delete providerScenario.prListGate;
            const recovered = yield* broadcaster.getStatus({ cwd: repoDir });
            expect(recovered.refName).toBe("heads/release");
            expect(recovered.pr?.number).toBe(614);
            expect((yield* broadcaster.getStatus({ cwd: repoDir })).pr?.number).toBe(614);
          }),
      ),

    (it) =>
      it.effect("status reports the listed PR whose head is the branch", () =>
        Effect.gen(function* () {
          const repoDir = yield* makeRepo();
          yield* runGit(repoDir, ["checkout", "-b", "feature/status-valid-pr-entry"]);
          const remoteDir = yield* createBareRemote();
          yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
          yield* runGit(repoDir, ["push", "-u", "origin", "feature/status-valid-pr-entry"]);

          const { manager } = yield* makeManager({
            providerScenario: {
              prListSequence: [
                [
                  {
                    number: 14,
                    title: "Another branch",
                    url: "https://github.com/pingdotgg/codething-mvp/pull/14",
                    baseRefName: "main",
                    headRefName: "feature/another-branch",
                  },
                  {
                    number: 15,
                    title: "Valid PR title",
                    url: "https://github.com/pingdotgg/codething-mvp/pull/15",
                    baseRefName: "main",
                    headRefName: "feature/status-valid-pr-entry",
                  },
                ],
              ],
            },
          });

          const status = yield* manager.status({ cwd: repoDir });

          expect(status.pr).toEqual({
            number: 15,
            title: "Valid PR title",
            url: "https://github.com/pingdotgg/codething-mvp/pull/15",
            baseRef: "main",
            headRef: "feature/status-valid-pr-entry",
            state: "open",
            updatedAt: null,
          });
        }),
      ),

    (it) =>
      it.effect("status reads a remote's first URL when it has a second push URL", () =>
        Effect.gen(function* () {
          const repoDir = yield* makeRepo();
          yield* runGit(repoDir, ["checkout", "-b", "feature/mirrored"]);
          const remoteDir = yield* createBareRemote();
          yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
          yield* runGit(repoDir, ["push", "-u", "origin", "feature/mirrored"]);
          yield* configureVisibleRemoteUrlWithLocalRewrite(
            repoDir,
            "origin",
            "git@github.com:pingdotgg/codething-mvp.git",
            remoteDir,
          );
          // `git remote set-url --add`: Git fetches from the first URL and also pushes to this one.
          yield* runGit(repoDir, [
            "config",
            "--add",
            "remote.origin.url",
            "git@gitlab.com:mirror-owner/codething-mvp.git",
          ]);

          const { manager } = yield* makeManager({
            providerScenario: {
              prListSequence: [
                [
                  {
                    number: 16,
                    title: "Mirrored branch",
                    url: "https://github.com/pingdotgg/codething-mvp/pull/16",
                    baseRefName: "main",
                    headRefName: "feature/mirrored",
                    isCrossRepository: false,
                    headRepositoryNameWithOwner: "pingdotgg/codething-mvp",
                    headRepositoryOwnerLogin: "pingdotgg",
                  },
                ],
              ],
            },
          });

          const status = yield* manager.status({ cwd: repoDir });

          expect(status.sourceControlProvider?.kind).toBe("github");
          expect(status.pr?.number).toBe(16);
        }),
      ),

    (it) =>
      it.effect("status reports the latest of a branch's closed and merged PRs", () =>
        Effect.gen(function* () {
          const repoDir = yield* makeRepo();
          yield* runGit(repoDir, ["checkout", "-b", "feature/status-lowercase-state"]);
          const remoteDir = yield* createBareRemote();
          yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
          yield* runGit(repoDir, ["push", "-u", "origin", "feature/status-lowercase-state"]);

          const { manager } = yield* makeManager({
            providerScenario: {
              prListSequence: [
                [
                  {
                    number: 16,
                    title: "Closed PR",
                    url: "https://github.com/pingdotgg/codething-mvp/pull/16",
                    baseRefName: "main",
                    headRefName: "feature/status-lowercase-state",
                    state: "closed",
                    updatedAt: "2026-01-01T00:00:00.000Z",
                  },
                  {
                    number: 17,
                    title: "Merged PR",
                    url: "https://github.com/pingdotgg/codething-mvp/pull/17",
                    baseRefName: "main",
                    headRefName: "feature/status-lowercase-state",
                    state: "merged",
                    updatedAt: "2026-01-02T00:00:00.000Z",
                  },
                ],
              ],
            },
          });

          const status = yield* manager.status({ cwd: repoDir });

          expect(status.pr).toEqual({
            number: 17,
            title: "Merged PR",
            url: "https://github.com/pingdotgg/codething-mvp/pull/17",
            baseRef: "main",
            headRef: "feature/status-lowercase-state",
            state: "merged",
            updatedAt: "2026-01-02T00:00:00.000Z",
          });
        }),
      ),

    (it) =>
      it.effect("status returns an explicit non-repo result for deleted directories", () =>
        Effect.gen(function* () {
          const rootDir = yield* makeTempDir("t3code-git-manager-missing-dir-");
          const cwd = NodePath.join(rootDir, "deleted-repo");
          yield* makeDirectory(cwd);
          yield* removePath(cwd);
          const { manager } = yield* makeManager();

          const status = yield* manager.status({ cwd });

          expect(status).toEqual({
            isRepo: false,
            hasPrimaryRemote: false,
            isDefaultRef: false,
            refName: null,
            hasWorkingTreeChanges: false,
            workingTree: {
              files: [],
              insertions: 0,
              deletions: 0,
            },
            hasUpstream: false,
            aheadCount: 0,
            behindCount: 0,
            aheadOfDefaultCount: 0,
            pr: null,
          });
        }),
      ),

    (it) =>
      it.effect(
        "status of a repository without remotes runs no remote, provider or PR lookups",
        () =>
          Effect.gen(function* () {
            const repoDir = yield* makeRepo();
            yield* runGit(repoDir, ["checkout", "-b", "feature/local-only"]);
            const gitCommands: string[] = [];
            const { manager } = yield* makeManager({ gitCommands });

            const local = yield* manager.localStatus({ cwd: repoDir });
            const remote = yield* manager.remoteStatus({ cwd: repoDir });

            expect(local.hasPrimaryRemote).toBe(false);
            expect(local.sourceControlProvider).toBeUndefined();
            expect(remote?.pr ?? null).toBeNull();
            // Once git reports no remotes, remote URLs, branch remotes and remote refs cannot exist.
            expect(
              gitCommands.filter((args) =>
                /remote get-url|remote\.[^ ]+\.url|branch\.[^ ]+\.remote|refs\/remotes/.test(args),
              ),
            ).toEqual([]);

            // A remote added outside T3 Code shows on the next read.
            yield* runGit(repoDir, [
              "remote",
              "add",
              "origin",
              "https://github.com/pingdotgg/codething-mvp.git",
            ]);
            yield* TestClock.adjust("2 seconds");
            const afterRemote = yield* manager.localStatus({ cwd: repoDir });
            expect(afterRemote.hasPrimaryRemote).toBe(true);
            expect(afterRemote.sourceControlProvider?.kind).toBe("github");
          }),
      ),

    (it) =>
      it.effect("a turn-end status refresh reads the branch remote and remote URL once", () =>
        Effect.gen(function* () {
          const repoDir = yield* makeRepo();
          const remoteDir = yield* createBareRemote();
          yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
          yield* runGit(repoDir, ["checkout", "-b", "feature/turn-end"]);
          yield* runGit(repoDir, ["push", "-u", "origin", "feature/turn-end"]);
          const gitCommands: string[] = [];
          const { manager } = yield* makeManager({ gitCommands });
          const count = (cmd: string) => gitCommands.filter((args) => args === cmd).length;

          // Turn end: local status, then the PR lookup for a branch that has no PR yet.
          yield* manager.invalidateLocalStatus(repoDir);
          yield* manager.localStatus({ cwd: repoDir });
          yield* manager.invalidateRemoteStatus(repoDir);
          const remote = yield* manager.remoteStatus(
            { cwd: repoDir },
            { refreshUpstream: false, refreshMissingPullRequest: true },
          );

          expect(remote?.pr ?? null).toBeNull();
          expect(count("config --get branch.feature/turn-end.remote")).toBe(1);
          expect(count("config --get-all remote.origin.url")).toBe(1);

          // The thread's PR backfill can reach the lookup before the status refresh does.
          const backfillCommands: string[] = [];
          const backfill = yield* makeManager({ gitCommands: backfillCommands });
          yield* backfill.manager.localStatus({ cwd: repoDir });
          yield* backfill.manager.branchPullRequest(
            { cwd: repoDir, branch: "feature/turn-end" },
            { confirmTerminal: false },
          );
          yield* backfill.manager.remoteStatus(
            { cwd: repoDir },
            { refreshUpstream: false, refreshMissingPullRequest: true },
          );
          expect(
            backfillCommands.filter(
              (args) => args === "config --get branch.feature/turn-end.remote",
            ).length,
          ).toBe(1);

          // A fresh identity check reads git itself, not what local status just read.
          yield* manager.invalidateLocalStatus(repoDir);
          yield* manager.localStatus({ cwd: repoDir });
          gitCommands.length = 0;
          yield* manager.branchPullRequest(
            { cwd: repoDir, branch: "feature/turn-end" },
            { freshGitState: true },
          );
          expect(count("config --get-all remote.origin.url")).toBe(1);
        }),
      ),

    (it) =>
      it.effect("a git read in flight during a T3 git action does not outlive it", () =>
        Effect.gen(function* () {
          const repoDir = yield* makeRepo();
          const remoteDir = yield* createBareRemote();
          yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
          yield* runGit(repoDir, ["checkout", "-b", "feature/racing-upstream"]);
          yield* runGit(repoDir, ["push", "-u", "origin", "feature/racing-upstream"]);
          yield* runGit(repoDir, ["push", "origin", "HEAD:refs/heads/feature/raced-head"]);
          const pullRequest = (number: number, headRefName: string): FakeChangeRequest[] => [
            {
              number,
              title: headRefName,
              url: `https://github.com/pingdotgg/codething-mvp/pull/${number}`,
              baseRefName: "main",
              headRefName,
              state: "open",
              updatedAt: "2026-04-07T15:00:00Z",
            },
          ];
          const gate = {
            matches: (args: ReadonlyArray<string>) =>
              args[0] === "for-each-ref" && args.at(-1) === "refs/heads/feature/racing-upstream",
            reached: yield* Deferred.make<void>(),
            release: yield* Deferred.make<void>(),
          };
          const { manager } = yield* makeManager({
            gitSpawnGate: gate,
            providerScenario: {
              prListByHeadSelector: {
                "feature/racing-upstream": pullRequest(237, "feature/racing-upstream"),
                "feature/raced-head": pullRequest(238, "feature/raced-head"),
              },
            },
          });
          const lookup = manager.branchPullRequest({
            cwd: repoDir,
            branch: "feature/racing-upstream",
          });

          const inFlight = yield* Effect.forkChild(lookup);
          yield* Deferred.await(gate.reached);
          yield* runGit(repoDir, ["branch", "--set-upstream-to=origin/feature/raced-head"]);
          yield* manager.invalidateStatus(repoDir);
          yield* Deferred.succeed(gate.release, undefined);
          yield* Fiber.join(inFlight);

          expect((yield* lookup)?.number).toBe(238);
        }),
      ),
  ],

  "branch status refresh": [
    (it) =>
      it.effect("finds a fork PR when the branch tracks another local branch", () =>
        Effect.gen(function* () {
          const repoDir = yield* makeRepo();
          const originDir = yield* createBareRemote();
          const forkDir = yield* createBareRemote();
          const branch = "feature/local-track";
          yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
          yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
          yield* runGit(repoDir, ["remote", "add", "fork", forkDir]);
          yield* runGit(repoDir, ["checkout", "-b", branch, "--track", "main"]);
          yield* runGit(repoDir, ["commit", "--allow-empty", "-m", "Fork feature"]);
          yield* runGit(repoDir, ["push", "fork", branch]);
          yield* configureVisibleRemoteUrlWithLocalRewrite(
            repoDir,
            "origin",
            "git@github.com:owner/repo.git",
            originDir,
          );
          yield* configureVisibleRemoteUrlWithLocalRewrite(
            repoDir,
            "fork",
            "git@github.com:alice/repo.git",
            forkDir,
          );

          const { manager } = yield* makeManager({
            providerScenario: {
              prListByHeadSelector: {
                [branch]: [
                  {
                    number: 42,
                    title: "Fork feature",
                    url: "https://github.com/owner/repo/pull/42",
                    baseRefName: "main",
                    headRefName: branch,
                    state: "open",
                    isCrossRepository: true,
                    headRepositoryNameWithOwner: "alice/repo",
                    headRepositoryOwnerLogin: "alice",
                  },
                ],
              },
            },
          });

          const status = yield* manager.status({ cwd: repoDir });
          const remoteStatus = yield* manager.remoteStatus({ cwd: repoDir });
          const branchPullRequest = yield* manager.branchPullRequest({ cwd: repoDir, branch });
          expect({
            status: status.pr?.number ?? null,
            remoteStatus: remoteStatus?.pr?.number ?? null,
            branchPullRequest: branchPullRequest?.number ?? null,
          }).toEqual({ status: 42, remoteStatus: 42, branchPullRequest: 42 });
        }),
      ),

    (it) =>
      it.effect("branch PR lookup notifies linked threads when draft status changes", () =>
        Effect.gen(function* () {
          const repoDir = yield* makeRepo();
          yield* runGit(repoDir, ["checkout", "-b", "feature/draft-status"]);
          const remoteDir = yield* createBareRemote();
          yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
          yield* runGit(repoDir, ["push", "-u", "origin", "feature/draft-status"]);
          const drafts = [false, true, true, false, false, true];
          const pullRequest: FakeChangeRequest = {
            number: 1,
            title: "Draft status",
            url: "https://github.com/pingdotgg/codething-mvp/pull/1",
            baseRefName: "main",
            headRefName: "feature/draft-status",
            state: "open",
          };
          const { manager } = yield* makeManager({
            providerScenario: {
              prListSequence: [
                ...drafts.map((isDraft) => [{ ...pullRequest, isDraft }]),
                [
                  {
                    ...pullRequest,
                    number: 2,
                    url: "https://github.com/pingdotgg/codething-mvp/pull/2",
                    state: "merged",
                  },
                ],
              ],
            },
          });
          const changes = yield* manager.subscribePullRequestStateChanges;
          for (const isDraft of drafts) {
            const pr = yield* manager.branchPullRequest(
              { cwd: repoDir, branch: "feature/draft-status" },
              { refresh: true },
            );
            expect(pr?.isDraft === true).toBe(isDraft);
          }
          // A different PR ends collection without waiting on a background stream consumer.
          yield* manager.branchPullRequest(
            { cwd: repoDir, branch: "feature/draft-status" },
            { refresh: true },
          );
          const events = yield* Stream.runCollect(
            changes.pipe(Stream.takeUntil((event) => event.number === 2, { excludeLast: true })),
          );
          expect(events).toEqual([
            { host: "github.com", repository: "pingdotgg/codething-mvp", number: 1 },
            { host: "github.com", repository: "pingdotgg/codething-mvp", number: 1 },
            { host: "github.com", repository: "pingdotgg/codething-mvp", number: 1 },
          ]);
        }),
      ),

    (it) =>
      it.effect(
        "a settled branch PR is rechecked only when the branch moves or every 15 minutes",
        () =>
          Effect.gen(function* () {
            const repoDir = yield* makeRepo();
            const remoteDir = yield* createBareRemote();
            yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
            yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
            yield* runGit(repoDir, ["checkout", "-b", "feature/settled"]);
            yield* runGit(repoDir, ["push", "-u", "origin", "feature/settled"]);
            const pullRequest = (number: number, state: "open" | "merged"): FakeChangeRequest => ({
              number,
              title: "Settled",
              url: `https://github.com/pingdotgg/codething-mvp/pull/${number}`,
              baseRefName: "main",
              headRefName: "feature/settled",
              state,
              updatedAt: `2026-04-0${number}T15:00:00Z`,
            });
            const gitCommands: string[] = [];
            const { manager } = yield* makeManager({
              gitCommands,
              providerScenario: {
                prListSequence: [
                  [pullRequest(1, "merged")],
                  [pullRequest(1, "merged")],
                  [pullRequest(1, "merged")],
                ],
                prListOtherwise: [pullRequest(2, "open")],
              },
            });
            const lookup = manager.branchPullRequest({ cwd: repoDir, branch: "feature/settled" });
            const freshLookups = () => gitCommands.filter((args) => args === "remote").length;

            expect((yield* lookup)?.state).toBe("merged");
            gitCommands.length = 0;
            expect((yield* lookup)?.state).toBe("merged");
            expect((yield* lookup)?.state).toBe("merged");
            expect(gitCommands.map((args) => args.split(" ", 1)[0]).toSorted()).toEqual([
              "config",
              "config",
              "for-each-ref",
              "for-each-ref",
            ]);
            expect(freshLookups()).toBe(0);
            gitCommands.length = 0;
            yield* manager.branchPullRequest(
              { cwd: repoDir, branch: "feature/settled" },
              { confirmTerminal: false },
            );
            expect(gitCommands).toEqual([]);

            NodeFS.writeFileSync(NodePath.join(repoDir, "settled.txt"), "new work\n");
            yield* runGit(repoDir, ["add", "settled.txt"]);
            yield* runGit(repoDir, ["commit", "-m", "New work"]);
            gitCommands.length = 0;
            expect((yield* lookup)?.state).toBe("merged");
            expect(freshLookups()).toBe(1);
            gitCommands.length = 0;
            yield* lookup;
            expect(freshLookups()).toBe(0);

            // Remembered git state expires after 5 minutes; that rereads git without a recheck.
            yield* TestClock.adjust("10 minutes");
            gitCommands.length = 0;
            expect((yield* lookup)?.state).toBe("merged");
            expect(freshLookups()).toBe(1);

            yield* TestClock.adjust("5 minutes");
            gitCommands.length = 0;
            expect((yield* lookup)?.state).toBe("merged");
            expect(freshLookups()).toBe(2);

            // A new PR from the reused branch shows on the next host query.
            yield* TestClock.adjust("5 minutes");
            expect((yield* lookup)?.number).toBe(2);
          }),
      ),
  ],

  "status after squash merge": [
    (it) =>
      it.effect(
        "status reports nothing to ship after a squash merge deleted the remote branch",
        () =>
          Effect.gen(function* () {
            const repoDir = yield* makeRepo();
            const remoteDir = yield* createBareRemote();
            yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
            const branch = "feature/squash-deleted";
            const headSha = yield* squashMergeIntoRemoteMain(repoDir, branch);
            yield* runGit(repoDir, ["push", "origin", "--delete", branch]);
            yield* runGit(repoDir, ["fetch", "--prune", "origin"]);

            const { manager } = yield* makeManager({
              providerScenario: { prListSequence: [[squashMergedPr(branch, headSha)]] },
            });

            const status = yield* manager.status({ cwd: repoDir });

            expect(status.pr?.state).toBe("merged");
            expect(status.hasUpstream).toBe(false);
            expect({
              aheadCount: status.aheadCount,
              aheadOfDefaultCount: status.aheadOfDefaultCount,
            }).toEqual({ aheadCount: 0, aheadOfDefaultCount: 0 });
          }),
      ),

    (it) =>
      it.effect("status reports nothing to ship after a squash merge kept the remote branch", () =>
        Effect.gen(function* () {
          const repoDir = yield* makeRepo();
          const remoteDir = yield* createBareRemote();
          yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
          const branch = "feature/squash-kept";
          const headSha = yield* squashMergeIntoRemoteMain(repoDir, branch);
          yield* runGit(repoDir, ["fetch", "--prune", "origin"]);

          const { manager } = yield* makeManager({
            providerScenario: { prListSequence: [[squashMergedPr(branch, headSha)]] },
          });

          const status = yield* manager.status({ cwd: repoDir });

          expect(status.pr?.state).toBe("merged");
          expect(status.hasUpstream).toBe(true);
          expect({
            aheadCount: status.aheadCount,
            aheadOfDefaultCount: status.aheadOfDefaultCount,
          }).toEqual({ aheadCount: 0, aheadOfDefaultCount: 0 });
        }),
      ),

    (it) =>
      it.effect("status still reports work to ship for a commit added after a squash merge", () =>
        Effect.gen(function* () {
          const repoDir = yield* makeRepo();
          const remoteDir = yield* createBareRemote();
          yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
          const branch = "feature/squash-follow-up";
          const headSha = yield* squashMergeIntoRemoteMain(repoDir, branch);
          NodeFS.writeFileSync(NodePath.join(repoDir, "follow-up.txt"), "after merge\n");
          yield* runGit(repoDir, ["add", "follow-up.txt"]);
          yield* runGit(repoDir, ["commit", "-m", "Follow-up work"]);
          yield* runGit(repoDir, ["fetch", "--prune", "origin"]);

          const { manager } = yield* makeManager({
            providerScenario: { prListSequence: [[squashMergedPr(branch, headSha)]] },
          });

          const status = yield* manager.status({ cwd: repoDir });

          expect(status.pr?.state).toBe("merged");
          expect(status.aheadCount).toBe(1);
          expect(status.aheadOfDefaultCount).toBe(2);
        }),
      ),

    (it) =>
      it.effect("status still reports work against main after a merge into another base", () =>
        Effect.gen(function* () {
          const repoDir = yield* makeRepo();
          const initialSha = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
          const remoteDir = yield* createBareRemote();
          yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
          const branch = "feature/release-only";
          const headSha = yield* squashMergeIntoRemoteMain(repoDir, branch);
          // Move the merge to release and leave main without it.
          const squashSha = (yield* runGit(repoDir, ["rev-parse", "origin/main"])).stdout.trim();
          yield* runGit(repoDir, ["push", "origin", `${squashSha}:refs/heads/release`]);
          yield* runGit(repoDir, ["push", "--force", "origin", `${initialSha}:refs/heads/main`]);
          yield* runGit(repoDir, ["fetch", "origin"]);

          const { manager } = yield* makeManager({
            providerScenario: {
              prListSequence: [[{ ...squashMergedPr(branch, headSha), baseRefName: "release" }]],
            },
          });

          const status = yield* manager.status({ cwd: repoDir });

          expect(status.pr?.state).toBe("merged");
          expect(status.aheadOfDefaultCount).toBe(1);
        }),
      ),

    (it) =>
      it.effect("status keeps a squash-merged branch shipped when a later PR lookup fails", () =>
        Effect.gen(function* () {
          const repoDir = yield* makeRepo();
          const remoteDir = yield* createBareRemote();
          yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
          const branch = "feature/squash-lookup-fails";
          const headSha = yield* squashMergeIntoRemoteMain(repoDir, branch);
          yield* runGit(repoDir, ["push", "origin", "--delete", branch]);
          yield* runGit(repoDir, ["fetch", "--prune", "origin"]);

          const { manager } = yield* makeManager({
            providerScenario: {
              prListSequence: [[squashMergedPr(branch, headSha)]],
              failWith: "Rate limited",
              failAfterCalls: 1,
            },
          });

          const first = yield* manager.status({ cwd: repoDir });
          yield* manager.invalidateStatus(repoDir);
          const second = yield* manager.status({ cwd: repoDir });

          expect(first.aheadOfDefaultCount).toBe(0);
          expect(second.pr?.state).toBe("merged");
          expect({
            aheadCount: second.aheadCount,
            aheadOfDefaultCount: second.aheadOfDefaultCount,
          }).toEqual({ aheadCount: 0, aheadOfDefaultCount: 0 });
        }),
      ),

    (it) =>
      it.effect(
        "status keeps real divergence for a squash-merged branch that tracks its base",
        () =>
          Effect.gen(function* () {
            const repoDir = yield* makeRepo();
            const remoteDir = yield* createBareRemote();
            yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
            const branch = "feature/squash-tracks-main";
            const headSha = yield* squashMergeIntoRemoteMain(repoDir, branch);
            yield* runGit(repoDir, ["fetch", "origin"]);
            yield* runGit(repoDir, ["branch", "--set-upstream-to", "origin/main"]);

            const { manager } = yield* makeManager({
              providerScenario: { prListSequence: [[squashMergedPr(branch, headSha)]] },
            });

            const status = yield* manager.status({ cwd: repoDir });

            expect(status.pr?.state).toBe("merged");
            expect({ aheadCount: status.aheadCount, behindCount: status.behindCount }).toEqual({
              aheadCount: 1,
              behindCount: 1,
            });
          }),
      ),

    (it) =>
      it.effect(
        "status reports nothing to ship after a squash merge into a non-origin default",
        () =>
          Effect.gen(function* () {
            const repoDir = yield* makeRepo();
            yield* runGit(repoDir, ["branch", "-m", "develop"]);
            const remoteDir = yield* createBareRemote();
            yield* runGit(repoDir, ["remote", "add", "upstream", remoteDir]);
            yield* runGit(repoDir, ["push", "-u", "upstream", "develop"]);
            yield* runGit(repoDir, ["remote", "set-head", "upstream", "develop"]);
            const branch = "feature/squash-develop";
            yield* runGit(repoDir, ["checkout", "-b", branch]);
            NodeFS.writeFileSync(NodePath.join(repoDir, "squash.txt"), "one\ntwo\n");
            yield* runGit(repoDir, ["add", "squash.txt"]);
            yield* runGit(repoDir, ["commit", "-m", "Feature work"]);
            yield* runGit(repoDir, ["push", "-u", "upstream", branch]);
            const headSha = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
            const squash = yield* runGit(repoDir, [
              "commit-tree",
              "HEAD^{tree}",
              "-p",
              "upstream/develop",
              "-m",
              "Feature work (#217)",
            ]);
            yield* runGit(repoDir, [
              "push",
              "upstream",
              `${squash.stdout.trim()}:refs/heads/develop`,
            ]);
            yield* runGit(repoDir, ["fetch", "upstream"]);

            const { manager } = yield* makeManager({
              providerScenario: {
                prListSequence: [[{ ...squashMergedPr(branch, headSha), baseRefName: "develop" }]],
              },
            });

            const status = yield* manager.status({ cwd: repoDir });

            expect(status.pr?.state).toBe("merged");
            expect({
              aheadCount: status.aheadCount,
              aheadOfDefaultCount: status.aheadOfDefaultCount,
            }).toEqual({ aheadCount: 0, aheadOfDefaultCount: 0 });
          }),
      ),
  ],

  "cached pull request status": [
    (it) =>
      it.effect("status prefers open PR when merged PR has newer updatedAt", () =>
        Effect.gen(function* () {
          const repoDir = yield* makeRepo();
          yield* runGit(repoDir, ["checkout", "-b", "feature/status-open-over-merged"]);
          yield* runGit(repoDir, [
            "remote",
            "add",
            "origin",
            "https://github.com/pingdotgg/codething-mvp.git",
          ]);

          const { manager } = yield* makeManager({
            providerScenario: {
              prListSequence: [
                [
                  {
                    number: 45,
                    title: "Merged PR",
                    url: "https://github.com/pingdotgg/codething-mvp/pull/45",
                    baseRefName: "main",
                    headRefName: "feature/status-open-over-merged",
                    state: "merged",
                    mergedAt: "2026-01-31T10:00:00Z",
                    updatedAt: "2026-02-01T10:00:00Z",
                  },
                  {
                    number: 46,
                    title: "Open PR",
                    url: "https://github.com/pingdotgg/codething-mvp/pull/46",
                    baseRefName: "main",
                    headRefName: "feature/status-open-over-merged",
                    state: "open",
                    updatedAt: "2026-01-30T10:00:00Z",
                  },
                ],
              ],
            },
          });

          const status = yield* manager.status({ cwd: repoDir });
          expect(status.refName).toBe("feature/status-open-over-merged");
          expect(status.pr).toEqual({
            number: 46,
            title: "Open PR",
            url: "https://github.com/pingdotgg/codething-mvp/pull/46",
            baseRef: "main",
            headRef: "feature/status-open-over-merged",
            state: "open",
            updatedAt: "2026-01-30T10:00:00.000Z",
          });
        }),
      ),

    (it) =>
      it.effect("status keeps the last known PR when a later lookup fails", () =>
        Effect.gen(function* () {
          const repoDir = yield* makeRepo();
          yield* runGit(repoDir, ["checkout", "-b", "feature/pr-sticky"]);
          const remoteDir = yield* createBareRemote();
          yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
          yield* runGit(repoDir, ["push", "-u", "origin", "feature/pr-sticky"]);

          const existingPr = {
            number: 214,
            title: "Sticky PR",
            url: "https://github.com/pingdotgg/codething-mvp/pull/214",
            baseRefName: "main",
            headRefName: "feature/pr-sticky",
          };
          const { manager } = yield* makeManager({
            providerScenario: {
              prListSequence: [[existingPr]],
              failWith: "The host is signed out.",
              failAfterCalls: 1,
            },
          });

          const first = yield* manager.status({ cwd: repoDir });
          expect(first.pr?.number).toBe(214);

          yield* manager.invalidateStatus(repoDir);
          const second = yield* manager.status({ cwd: repoDir });
          expect(second.pr?.number).toBe(214);
        }),
      ),

    (it) =>
      it.effect(
        "status does not reuse a stale PR after the branch is retargeted to a different upstream",
        () =>
          Effect.gen(function* () {
            const repoDir = yield* makeRepo();
            yield* runGit(repoDir, ["checkout", "-b", "feature/pr-retarget"]);

            const originRemote = yield* createBareRemote();
            yield* runGit(repoDir, ["remote", "add", "origin", originRemote]);
            yield* runGit(repoDir, ["push", "-u", "origin", "feature/pr-retarget"]);

            const existingPr = {
              number: 214,
              title: "Sticky PR",
              url: "https://github.com/pingdotgg/codething-mvp/pull/214",
              baseRefName: "main",
              headRefName: "feature/pr-retarget",
            };
            const { manager } = yield* makeManager({
              providerScenario: {
                prListSequence: [[existingPr]],
                failWith: "The host is signed out.",
                failAfterCalls: 1,
              },
            });

            const first = yield* manager.status({ cwd: repoDir });
            expect(first.pr?.number).toBe(214);

            const forkRemote = yield* createBareRemote();
            yield* runGit(repoDir, ["remote", "add", "fork", forkRemote]);
            yield* runGit(repoDir, ["push", "fork", "feature/pr-retarget"]);
            yield* runGit(repoDir, [
              "branch",
              "--set-upstream-to=fork/feature/pr-retarget",
              "feature/pr-retarget",
            ]);

            yield* manager.invalidateStatus(repoDir);
            const second = yield* manager.status({ cwd: repoDir });
            expect(second.pr).toBeNull();
          }),
      ),
  ],
});
