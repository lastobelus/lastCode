// @effect-diagnostics nodeBuiltinImport:off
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
import { expect } from "vite-plus/test";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProjectConfig from "../vcs/VcsProjectConfig.ts";
import * as GitWorkflowService from "./GitWorkflowService.ts";
import * as GitManager from "./GitManager.ts";
import {
  makeDirectory,
  runGit,
  createBareRemote,
  configureVisibleRemoteUrlWithLocalRewrite,
  makeRepo,
  describeGitManager,
} from "./GitManager.repository.testkit.ts";
import { preparePullRequestThread, makeManager } from "./GitManager.testkit.ts";

const setUpLocalCheckoutPullRequest = Effect.fnUntraced(function* (
  reportedHead: (pullHead: string) => string | undefined = (pullHead) => pullHead,
  syncCheckoutWithPullHead = true,
  gitSpawnGate?: NonNullable<Parameters<typeof makeManager>[0]>["gitSpawnGate"],
) {
  const repoDir = yield* makeRepo();
  const remoteDir = yield* createBareRemote();
  yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
  yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
  yield* runGit(repoDir, ["checkout", "-b", "feature/pr-safe"]);
  NodeFS.writeFileSync(NodePath.join(repoDir, "pr.txt"), "first\n");
  yield* runGit(repoDir, ["add", "pr.txt"]);
  yield* runGit(repoDir, ["commit", "-m", "PR first"]);
  const firstCommit = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
  NodeFS.writeFileSync(NodePath.join(repoDir, "pr.txt"), "second\n");
  yield* runGit(repoDir, ["commit", "-am", "PR second"]);
  const pullHead = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
  yield* runGit(repoDir, ["push", "origin", "HEAD:refs/pull/91/head"]);
  yield* runGit(repoDir, ["reset", "--hard", firstCommit]);
  const headSha = reportedHead(pullHead);
  const { manager, providerCalls } = yield* makeManager({
    ...(gitSpawnGate ? { gitSpawnGate } : {}),
    providerScenario: {
      pullRequest: {
        number: 91,
        title: "Safe checkout PR",
        url: "https://github.com/pingdotgg/codething-mvp/pull/91",
        baseRefName: "main",
        headRefName: "feature/pr-safe",
        state: "open",
        ...(headSha === undefined ? {} : { headSha }),
      },
      syncCheckoutWithPullHead,
    },
  });
  return { repoDir, manager, providerCalls, firstCommit, pullHead };
});

function readCheckoutTracking(checkoutDir: string, branch: string) {
  return Effect.gen(function* () {
    const upstreamRemote = (yield* runGit(checkoutDir, [
      "config",
      `branch.${branch}.remote`,
    ])).stdout.trim();
    const upstreamUrl = (yield* runGit(checkoutDir, [
      "config",
      `remote.${upstreamRemote}.url`,
    ])).stdout.trim();
    const head = (yield* runGit(checkoutDir, ["rev-parse", "HEAD"])).stdout.trim();
    return { upstreamUrl, head };
  });
}

describeGitManager({
  "pull request host": [
    (it) =>
      it.effect.each([
        { mode: "local", repositoryType: "same repo" },
        { mode: "local", repositoryType: "fork" },
        { mode: "worktree", repositoryType: "same repo" },
        { mode: "worktree", repositoryType: "fork" },
      ] as const)(
        "checks out same-named repositories on the pull request host ($mode, $repositoryType)",
        ({ mode, repositoryType }) =>
          Effect.gen(function* () {
            const isCrossRepository = repositoryType === "fork";
            const repoDir = yield* makeRepo();
            // The checkout is on github.com, which also has a same-named repository,
            // and the pull request is on another host. Clone lookups that fall back
            // to the checkout's host find the github.com repository.
            const enterpriseRemote = yield* createBareRemote();
            const defaultHostRemote = yield* createBareRemote();
            const host = "github.enterprise.test";
            const repository = isCrossRepository ? "fork/repo" : "owner/base";
            const cloneUrl = `https://${host}/${repository}.git`;
            yield* runGit(repoDir, ["remote", "add", "origin", defaultHostRemote]);
            yield* runGit(repoDir, ["push", "origin", "main", "main:feature/host"]);
            yield* runGit(repoDir, ["push", enterpriseRemote, "main"]);
            yield* runGit(repoDir, ["checkout", "-b", "feature/host"]);
            NodeFS.writeFileSync(NodePath.join(repoDir, "host.txt"), "enterprise head\n");
            yield* runGit(repoDir, ["add", "host.txt"]);
            yield* runGit(repoDir, ["commit", "-m", "Enterprise head"]);
            const expectedHead = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
            yield* runGit(repoDir, ["push", enterpriseRemote, "feature/host"]);
            yield* runGit(repoDir, ["checkout", "main"]);
            if (mode === "worktree") {
              yield* runGit(repoDir, ["branch", "-D", "feature/host"]);
            }
            yield* configureVisibleRemoteUrlWithLocalRewrite(
              repoDir,
              "origin",
              "https://github.com/owner/base.git",
              defaultHostRemote,
            );
            yield* runGit(repoDir, ["config", `url.${enterpriseRemote}.insteadOf`, cloneUrl]);
            const defaultCloneUrl = `https://github.com/${repository}.git`;
            yield* runGit(repoDir, [
              "config",
              "--add",
              `url.${defaultHostRemote}.insteadOf`,
              defaultCloneUrl,
            ]);

            const { manager } = yield* makeManager({
              providerScenario: {
                pullRequest: {
                  number: 42,
                  title: "Enterprise head",
                  url: `https://${host}/owner/base/pull/42`,
                  baseRefName: "main",
                  headRefName: "feature/host",
                  state: "open",
                  isCrossRepository,
                  headRepositoryNameWithOwner: repository,
                  headRepositoryOwnerLogin: isCrossRepository ? "fork" : "owner",
                },
                repositoryCloneUrls: {
                  [repository]: { url: defaultCloneUrl, sshUrl: defaultCloneUrl },
                  [`${host}/${repository}`]: { url: cloneUrl, sshUrl: cloneUrl },
                },
              },
            });
            const result = yield* preparePullRequestThread(manager, {
              cwd: repoDir,
              reference: "42",
              mode,
            });
            const checkoutDir = result.worktreePath ?? repoDir;
            const { upstreamUrl, head } = yield* readCheckoutTracking(checkoutDir, result.branch);
            expect({ upstreamUrl, head }).toEqual({ upstreamUrl: cloneUrl, head: expectedHead });
            expect(NodeFS.readFileSync(NodePath.join(checkoutDir, "host.txt"), "utf8")).toBe(
              "enterprise head\n",
            );
          }),
      ),

    (it) =>
      it.effect.each([
        { mode: "local", url: "malformed pull request URL" },
        { mode: "worktree", url: "malformed pull request URL" },
        { mode: "local", url: "file:///owner/base/pull/42" },
        { mode: "worktree", url: "file:///owner/base/pull/42" },
      ] as const)(
        "checks out pull requests with hostless URLs using the default host ($mode, $url)",
        ({ mode, url }) =>
          Effect.gen(function* () {
            const repoDir = yield* makeRepo();
            const originDir = yield* createBareRemote();
            const forkDir = yield* createBareRemote();
            const cloneUrl = "https://github.com/fork/repo.git";
            yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
            yield* runGit(repoDir, ["push", "origin", "main"]);
            yield* runGit(repoDir, ["checkout", "-b", "feature/malformed-url"]);
            NodeFS.writeFileSync(NodePath.join(repoDir, "fork.txt"), "fork head\n");
            yield* runGit(repoDir, ["add", "fork.txt"]);
            yield* runGit(repoDir, ["commit", "-m", "Fork head"]);
            const expectedHead = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
            yield* runGit(repoDir, ["push", forkDir, "feature/malformed-url"]);
            yield* runGit(repoDir, ["checkout", "main"]);
            if (mode === "worktree") {
              yield* runGit(repoDir, ["branch", "-D", "feature/malformed-url"]);
            }
            yield* runGit(repoDir, ["config", `url.${forkDir}.insteadOf`, cloneUrl]);

            const { manager } = yield* makeManager({
              providerScenario: {
                pullRequest: {
                  number: 42,
                  title: "Fork head",
                  url,
                  baseRefName: "main",
                  headRefName: "feature/malformed-url",
                  state: "open",
                  isCrossRepository: true,
                  headRepositoryNameWithOwner: "fork/repo",
                  headRepositoryOwnerLogin: "fork",
                },
                repositoryCloneUrls: {
                  "fork/repo": { url: cloneUrl, sshUrl: cloneUrl },
                },
              },
            });
            const result = yield* preparePullRequestThread(manager, {
              cwd: repoDir,
              reference: "42",
              mode,
            });
            const checkoutDir = result.worktreePath ?? repoDir;
            const { upstreamUrl, head } = yield* readCheckoutTracking(checkoutDir, result.branch);
            expect({ upstreamUrl, head }).toEqual({ upstreamUrl: cloneUrl, head: expectedHead });
            expect(NodeFS.readFileSync(NodePath.join(checkoutDir, "fork.txt"), "utf8")).toBe(
              "fork head\n",
            );
          }),
      ),
  ],

  "local branch checkout": [
    (it) =>
      it.effect.each(["switch", "create-and-switch", "feature-branch", "commit"] as const)(
        "local PR checkout excludes a concurrent %s from a nested project with an alternate root",
        (operation) =>
          Effect.gen(function* () {
            const gate = {
              matches: (args: ReadonlyArray<string>) =>
                args[0] === "rev-parse" && args[1] === "--verify" && args[2] === "HEAD^{commit}",
              reached: yield* Deferred.make<void>(),
              release: yield* Deferred.make<void>(),
            };
            const { repoDir, manager, pullHead } = yield* setUpLocalCheckoutPullRequest(
              (head) => head,
              false,
              gate,
            );
            const nestedCwd = NodePath.join(repoDir, "nested-project");
            yield* makeDirectory(nestedCwd);
            const mainCommit = (yield* runGit(repoDir, ["rev-parse", "main"])).stdout.trim();
            yield* runGit(repoDir, ["checkout", "main"]);
            const registry = yield* Layer.build(
              VcsDriverRegistry.layer.pipe(
                Layer.provide(VcsProjectConfig.layer),
                Layer.provide(VcsProcess.layer),
              ),
            );
            const handle = yield* Context.get(
              registry,
              VcsDriverRegistry.VcsDriverRegistry,
            ).resolve({
              cwd: repoDir,
            });
            const resolvedHandle = {
              ...handle,
              repository: { ...handle.repository, rootPath: `${handle.repository.rootPath}/.` },
            };
            const fileSystem = yield* FileSystem.FileSystem;
            const canonicalRoot = yield* fileSystem.realPath(resolvedHandle.repository.rootPath);
            const git = yield* GitVcsDriver.GitVcsDriver;
            const events: string[] = [];
            const workflows = yield* Effect.forEach([0, 1], () =>
              GitWorkflowService.make.pipe(
                Effect.provide(
                  Layer.merge(WorkspaceAcquisitionTestkit.layer, SuspensionRegistryTestkit.layer),
                ),
                // Cache the real filesystem result so startImmediately reaches lease acquisition.
                Effect.provideService(FileSystem.FileSystem, {
                  ...fileSystem,
                  realPath: (root) =>
                    root === resolvedHandle.repository.rootPath
                      ? Effect.succeed(canonicalRoot)
                      : fileSystem.realPath(root),
                }),
                Effect.provideService(GitManager.GitManager, {
                  ...manager,
                  runStackedAction: (input, options) =>
                    Effect.sync(() => {
                      events.push(input.featureBranch ? "feature-branch" : "commit");
                      NodeFS.writeFileSync(
                        NodePath.join(repoDir, "second-client.txt"),
                        "second client\n",
                      );
                    }).pipe(Effect.andThen(manager.runStackedAction(input, options))),
                }),
                Effect.provideService(VcsDriverRegistry.VcsDriverRegistry, {
                  ...Context.get(registry, VcsDriverRegistry.VcsDriverRegistry),
                  resolve: ({ cwd }) => Effect.succeed(cwd === repoDir ? handle : resolvedHandle),
                }),
                Effect.provideService(GitVcsDriver.GitVcsDriver, {
                  ...git,
                  switchRef: (input) =>
                    Effect.sync(() => events.push("switch")).pipe(
                      Effect.andThen(git.switchRef(input)),
                    ),
                  createRef: (input) =>
                    Effect.sync(() => events.push("create-and-switch")).pipe(
                      Effect.andThen(git.createRef(input)),
                    ),
                }),
              ),
            );
            const preparing = yield* Effect.forkChild(
              workflows[0]!.preparePullRequestThread({
                cwd: repoDir,
                reference: "91",
                mode: "local",
              }),
            );
            yield* Deferred.await(gate.reached);
            const switching = yield* Effect.forkChild(
              operation === "switch"
                ? workflows[1]!.switchRef({ cwd: nestedCwd, refName: "main" })
                : operation === "create-and-switch"
                  ? workflows[1]!.createRef({
                      cwd: nestedCwd,
                      refName: "second-client",
                      switchRef: true,
                    })
                  : workflows[1]!.runStackedAction({
                      cwd: nestedCwd,
                      actionId: `second-client-${operation}`,
                      action: "commit",
                      featureBranch: operation === "feature-branch",
                      commitMessage: "Second client commit",
                    }),
              { startImmediately: true },
            );
            // Both independent server workflows have started, but the second cannot touch Git yet.
            expect(events).toEqual([]);
            yield* Deferred.succeed(gate.release, undefined);
            const prepared = yield* Fiber.join(preparing);
            const switched = yield* Fiber.join(switching);
            expect(events).toEqual([operation]);
            expect(prepared).toMatchObject({
              branch: "feature/pr-safe",
              isOnPullRequestHead: true,
            });
            expect((yield* runGit(repoDir, ["rev-parse", "main"])).stdout.trim()).toBe(mainCommit);
            const pullBranch = operation === "commit" ? "feature/pr-safe^" : "feature/pr-safe";
            expect((yield* runGit(repoDir, ["rev-parse", pullBranch])).stdout.trim()).toBe(
              pullHead,
            );
            expect((yield* runGit(repoDir, ["branch", "--show-current"])).stdout.trim()).toBe(
              operation === "switch"
                ? "main"
                : operation === "commit"
                  ? "feature/pr-safe"
                  : "branch" in switched
                    ? switched.branch.name
                    : "second-client",
            );
            if ("commit" in switched) {
              expect(switched.commit.status).toBe("created");
              expect((yield* runGit(repoDir, ["rev-parse", "HEAD^"])).stdout.trim()).toBe(pullHead);
            }
          }),
      ),

    (it) =>
      it.effect.each([false, true])(
        "local PR checkout refuses and preserves tracked edits (staged: %s)",
        (staged) =>
          Effect.gen(function* () {
            const { repoDir, manager, providerCalls, firstCommit } =
              yield* setUpLocalCheckoutPullRequest();
            NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "my unsaved edit\n");
            if (staged) {
              yield* runGit(repoDir, ["add", "README.md"]);
            }
            const beforeStatus = (yield* runGit(repoDir, ["status", "--porcelain"])).stdout;

            const error = yield* preparePullRequestThread(manager, {
              cwd: repoDir,
              reference: "91",
              mode: "local",
            }).pipe(Effect.flip);

            expect(error.message).toContain("uncommitted changes");
            expect(NodeFS.readFileSync(NodePath.join(repoDir, "README.md"), "utf8")).toBe(
              "my unsaved edit\n",
            );
            expect((yield* runGit(repoDir, ["status", "--porcelain"])).stdout).toBe(beforeStatus);
            expect((yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim()).toBe(firstCommit);
            expect(providerCalls.some((call) => call.operation === "checkoutChangeRequest")).toBe(
              false,
            );
          }),
      ),

    (it) =>
      it.effect("local PR checkout refuses a diverged branch and keeps its extra commit", () =>
        Effect.gen(function* () {
          const { repoDir, manager, providerCalls } = yield* setUpLocalCheckoutPullRequest();
          NodeFS.writeFileSync(NodePath.join(repoDir, "mine.txt"), "mine\n");
          yield* runGit(repoDir, ["add", "mine.txt"]);
          yield* runGit(repoDir, ["commit", "-m", "My unpublished commit"]);
          const localCommit = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
          yield* runGit(repoDir, ["checkout", "main"]);

          const error = yield* preparePullRequestThread(manager, {
            cwd: repoDir,
            reference: "91",
            mode: "local",
          }).pipe(Effect.flip);

          // The host's fast-forward-only update fails rather than resetting the branch.
          expect(error.message).toContain("Host checkout failed");
          expect(providerCalls).toContainEqual({
            operation: "checkoutChangeRequest",
            reference: "91",
            force: false,
          });
          expect((yield* runGit(repoDir, ["rev-parse", "feature/pr-safe"])).stdout.trim()).toBe(
            localCommit,
          );
          expect((yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim()).toBe(localCommit);
          expect(NodeFS.readFileSync(NodePath.join(repoDir, "mine.txt"), "utf8")).toBe("mine\n");
        }),
      ),

    (it) =>
      it.effect.each([false, true])(
        "local PR checkout lands cleanly (existing branch: %s)",
        (existing) =>
          Effect.gen(function* () {
            const { repoDir, manager, pullHead } = yield* setUpLocalCheckoutPullRequest();
            yield* runGit(repoDir, ["checkout", "main"]);
            if (!existing) {
              yield* runGit(repoDir, ["branch", "-D", "feature/pr-safe"]);
            }
            NodeFS.writeFileSync(NodePath.join(repoDir, "untracked.txt"), "keep me\n");

            const result = yield* preparePullRequestThread(manager, {
              cwd: repoDir,
              reference: "91",
              mode: "local",
            });

            expect(result).toMatchObject({
              branch: "feature/pr-safe",
              worktreePath: null,
              isOnPullRequestHead: true,
            });
            expect((yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim()).toBe(pullHead);
            expect(NodeFS.readFileSync(NodePath.join(repoDir, "untracked.txt"), "utf8")).toBe(
              "keep me\n",
            );
            expect(
              (yield* runGit(repoDir, ["config", "branch.feature/pr-safe.t3-pull-request"])).stdout,
            ).toBe("https://github.com/pingdotgg/codething-mvp/pull/91\n");
          }),
      ),

    (it) =>
      it.effect(
        "local PR checkout fast-forwards a branch the host's checkout only switched to",
        () =>
          Effect.gen(function* () {
            // Like Bitbucket or Forgejo without `force`: the existing branch is checked out as it was.
            const { repoDir, manager, firstCommit, pullHead } =
              yield* setUpLocalCheckoutPullRequest((head) => head.slice(0, 12), false);
            yield* runGit(repoDir, ["checkout", "main"]);
            expect((yield* runGit(repoDir, ["rev-parse", "feature/pr-safe"])).stdout.trim()).toBe(
              firstCommit,
            );

            const result = yield* preparePullRequestThread(manager, {
              cwd: repoDir,
              reference: "91",
              mode: "local",
            });

            expect(result).toMatchObject({ branch: "feature/pr-safe", isOnPullRequestHead: true });
            expect((yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim()).toBe(pullHead);
          }),
      ),

    (it) =>
      it.effect(
        "local PR checkout keeps a branch that is ahead and reports it is not on the head",
        () =>
          Effect.gen(function* () {
            const { repoDir, manager, pullHead } = yield* setUpLocalCheckoutPullRequest();
            yield* runGit(repoDir, ["reset", "--hard", pullHead]);
            NodeFS.writeFileSync(NodePath.join(repoDir, "mine.txt"), "mine\n");
            yield* runGit(repoDir, ["add", "mine.txt"]);
            yield* runGit(repoDir, ["commit", "-m", "My unpublished commit"]);
            const localCommit = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
            yield* runGit(repoDir, ["checkout", "main"]);

            const result = yield* preparePullRequestThread(manager, {
              cwd: repoDir,
              reference: "91",
              mode: "local",
            });

            expect(result).toMatchObject({ branch: "feature/pr-safe", isOnPullRequestHead: false });
            expect((yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim()).toBe(localCommit);
            expect(NodeFS.readFileSync(NodePath.join(repoDir, "mine.txt"), "utf8")).toBe("mine\n");
          }),
      ),

    (it) =>
      it.effect.each([undefined, "0".repeat(40)])(
        "local PR checkout cannot confirm an unavailable provider head (%s)",
        (reportedHead) =>
          Effect.gen(function* () {
            const { repoDir, manager, pullHead } = yield* setUpLocalCheckoutPullRequest(
              () => reportedHead,
            );
            yield* runGit(repoDir, ["checkout", "main"]);

            const result = yield* preparePullRequestThread(manager, {
              cwd: repoDir,
              reference: "91",
              mode: "local",
            });

            expect((yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim()).toBe(pullHead);
            expect(result.isOnPullRequestHead).toBe(false);
          }),
      ),
  ],

  "restoring upstream tracking": [
    (it) =>
      it.effect(
        "restores same-repository upstream tracking after local PR checkout without a remote ref",
        () =>
          Effect.gen(function* () {
            const repoDir = yield* makeRepo();
            const remoteDir = yield* createBareRemote();
            yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
            yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
            yield* runGit(repoDir, ["checkout", "-b", "feature/pr-local-upstream"]);
            NodeFS.writeFileSync(NodePath.join(repoDir, "upstream.txt"), "upstream\n");
            yield* runGit(repoDir, ["add", "upstream.txt"]);
            yield* runGit(repoDir, ["commit", "-m", "Local upstream PR branch"]);
            yield* runGit(repoDir, ["push", "-u", "origin", "feature/pr-local-upstream"]);
            yield* runGit(repoDir, ["checkout", "main"]);
            yield* runGit(repoDir, ["branch", "-D", "feature/pr-local-upstream"]);
            yield* runGit(repoDir, [
              "update-ref",
              "-d",
              "refs/remotes/origin/feature/pr-local-upstream",
            ]);

            const { manager } = yield* makeManager({
              providerScenario: {
                pullRequest: {
                  number: 65,
                  title: "Local upstream PR",
                  url: "https://github.com/pingdotgg/codething-mvp/pull/65",
                  baseRefName: "main",
                  headRefName: "feature/pr-local-upstream",
                  state: "open",
                  isCrossRepository: false,
                  headRepositoryNameWithOwner: "pingdotgg/codething-mvp",
                  headRepositoryOwnerLogin: "pingdotgg",
                },
                repositoryCloneUrls: {
                  "pingdotgg/codething-mvp": {
                    url: remoteDir,
                    sshUrl: remoteDir,
                  },
                },
              },
            });

            const result = yield* preparePullRequestThread(manager, {
              cwd: repoDir,
              reference: "65",
              mode: "local",
            });

            expect(result.worktreePath).toBeNull();
            expect(result.branch).toBe("feature/pr-local-upstream");
            expect(
              (yield* runGit(repoDir, ["rev-parse", "--abbrev-ref", "@{upstream}"])).stdout.trim(),
            ).toBe("origin/feature/pr-local-upstream");
          }),
      ),

    (it) =>
      it.effect(
        "restores same-repository upstream tracking when provider omits head repository metadata",
        () =>
          Effect.gen(function* () {
            const repoDir = yield* makeRepo();
            const remoteDir = yield* createBareRemote();
            yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
            yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
            yield* runGit(repoDir, ["checkout", "-b", "feature/pr-local-no-head-repo"]);
            NodeFS.writeFileSync(NodePath.join(repoDir, "no-head-repo.txt"), "upstream\n");
            yield* runGit(repoDir, ["add", "no-head-repo.txt"]);
            yield* runGit(repoDir, ["commit", "-m", "Local PR branch without repo metadata"]);
            yield* runGit(repoDir, ["push", "-u", "origin", "feature/pr-local-no-head-repo"]);
            yield* runGit(repoDir, ["checkout", "main"]);
            yield* runGit(repoDir, ["branch", "-D", "feature/pr-local-no-head-repo"]);
            yield* runGit(repoDir, [
              "update-ref",
              "-d",
              "refs/remotes/origin/feature/pr-local-no-head-repo",
            ]);

            const { manager } = yield* makeManager({
              providerScenario: {
                pullRequest: {
                  number: 66,
                  title: "Local upstream PR without repo metadata",
                  url: "https://github.com/pingdotgg/codething-mvp/pull/66",
                  baseRefName: "main",
                  headRefName: "feature/pr-local-no-head-repo",
                  state: "open",
                },
              },
            });

            const result = yield* preparePullRequestThread(manager, {
              cwd: repoDir,
              reference: "66",
              mode: "local",
            });

            expect(result.worktreePath).toBeNull();
            expect(result.branch).toBe("feature/pr-local-no-head-repo");
            expect(
              (yield* runGit(repoDir, ["rev-parse", "--abbrev-ref", "@{upstream}"])).stdout.trim(),
            ).toBe("origin/feature/pr-local-no-head-repo");
          }),
      ),
  ],
});
