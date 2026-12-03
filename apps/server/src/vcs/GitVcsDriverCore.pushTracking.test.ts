import { assert, it, describe } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import {
  layerTest,
  makeTmpDir,
  writeTextFile,
  git,
  createInitialRepositoryFixture,
} from "./git-vcs-driver-test-repository.ts";

const initRepoWithCommit = createInitialRepositoryFixture();

describe("remote operations", () => {
  it.layer(layerTest)("preserves configured tracking and base refs", (it) => {
    it.effect.each([
      { baseBranch: "dev", local: false, branch: "feature/x", deleted: false },
      { baseBranch: "dev", local: true, branch: "feature/x", deleted: false },
      { baseBranch: "feature/base", local: true, branch: "feature/x", deleted: false },
      { baseBranch: "upstream", local: true, branch: "feature/x", deleted: false },
      { baseBranch: "upstream/feature/x", local: true, branch: "feature/x", deleted: false },
      { baseBranch: "dev", local: false, branch: "origin/dev", deleted: true },
    ])(
      "publishes $branch tracking $baseBranch (local=$local, deleted=$deleted) without updating the base",
      ({ baseBranch, local, branch, deleted }) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const remote = yield* makeTmpDir("git-remote-");
          const upstream = yield* makeTmpDir("git-upstream-");
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* git(cwd, ["branch", "-M", "main"]);
          yield* git(remote, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "origin", remote]);
          yield* git(cwd, ["push", "-u", "origin", "main"]);
          yield* git(cwd, ["checkout", "--no-track", "-b", baseBranch]);
          yield* git(cwd, ["push", "-u", "origin", baseBranch]);
          const devSha = yield* git(cwd, ["rev-parse", "HEAD"]);
          yield* git(upstream, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "upstream", upstream]);
          yield* writeTextFile(cwd, "upstream.txt", "upstream work\n");
          yield* git(cwd, ["add", "-A"]);
          yield* driver.commit(cwd, "Add upstream update", "");
          yield* git(cwd, ["push", "upstream", baseBranch]);
          const upstreamDevSha = yield* git(cwd, ["rev-parse", "HEAD"]);
          yield* git(cwd, [
            "checkout",
            "--track",
            "-b",
            branch,
            local ? `refs/heads/${baseBranch}` : `refs/remotes/upstream/${baseBranch}`,
          ]);
          assert.equal(
            yield* driver.readConfigValue(cwd, `branch.${branch}.remote`),
            local ? "." : "upstream",
          );
          yield* writeTextFile(cwd, "feature.txt", "feature\n");
          yield* git(cwd, ["add", "-A"]);
          yield* driver.commit(cwd, "Add feature", "");
          if (deleted) {
            yield* git(cwd, ["push", "upstream", "--delete", baseBranch]);
          }
          const publishBranch = branch === "origin/dev" ? "dev" : branch;
          assert.deepInclude(
            yield* driver.resolvePushTarget(cwd, { branch, hasUpstream: !deleted }),
            { remoteName: "origin", branchName: publishBranch },
          );

          const pushed = yield* driver.pushCurrentBranch(cwd, null);

          assert.deepInclude(pushed, {
            status: "pushed",
            branch,
            upstreamBranch: `origin/${publishBranch}`,
            setUpstream: true,
          });
          assert.equal(
            yield* git(remote, ["--git-dir=.", "log", "-1", "--pretty=%s", publishBranch]),
            "Add feature",
          );
          if (publishBranch !== baseBranch) {
            assert.equal(
              yield* git(remote, ["--git-dir=.", "rev-parse", `refs/heads/${baseBranch}`]),
              devSha,
            );
          }
          assert.equal(
            yield* git(upstream, [
              "--git-dir=.",
              "for-each-ref",
              "--format=%(objectname)",
              `refs/heads/${baseBranch}`,
            ]),
            deleted ? "" : upstreamDevSha,
          );
          assert.equal(
            yield* git(cwd, ["rev-parse", "--symbolic-full-name", "@{upstream}"]),
            `refs/remotes/origin/${publishBranch}`,
          );
          assert.equal(
            yield* driver.readConfigValue(cwd, `branch.${branch}.t3-merge-base`),
            baseBranch,
          );
          assert.equal(
            yield* driver.readConfigValue(cwd, `branch.${branch}.t3-merge-base-ref`),
            local ? `refs/heads/${baseBranch}` : `refs/remotes/upstream/${baseBranch}`,
          );
          assert.equal(yield* git(cwd, ["rev-parse", `refs/heads/${baseBranch}`]), upstreamDevSha);

          if (deleted) return;

          const preview = yield* driver.getReviewDiffPreview({ cwd });
          const changes = preview.sources.find((source) => source.kind === "branch-range")!;
          assert.deepStrictEqual(changes.files, [
            {
              path: "feature.txt",
              previousPath: null,
              changeType: "new",
              additions: 1,
              deletions: 0,
            },
          ]);
          assert.equal(
            changes.baseRef,
            local ? `refs/heads/${baseBranch}` : `upstream/${baseBranch}`,
          );
        }),
    );

    it.effect.each([
      { upstreamRef: "refs/remotes/origin/main", baseKey: "gh-merge-base" },
      { upstreamRef: "refs/heads/main", baseKey: "gh-merge-base" },
      { upstreamRef: "refs/heads/main", baseKey: "t3-merge-base" },
    ])(
      "keeps a recorded $baseKey when publishing a branch tracking $upstreamRef",
      ({ upstreamRef, baseKey }) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const remote = yield* makeTmpDir("git-remote-");
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* git(cwd, ["branch", "-M", "main"]);
          yield* git(remote, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "origin", remote]);
          yield* git(cwd, ["push", "-u", "origin", "main"]);
          yield* git(cwd, ["checkout", "--track", "-b", "feature/y", upstreamRef]);
          yield* git(cwd, ["config", `branch.feature/y.${baseKey}`, "release/v2"]);
          yield* git(cwd, [
            "config",
            "branch.feature/y.t3-merge-base-ref",
            "refs/heads/release/v2",
          ]);
          yield* writeTextFile(cwd, "feature.txt", "feature\n");
          yield* git(cwd, ["add", "-A"]);
          yield* driver.commit(cwd, "Add feature", "");

          const pushed = yield* driver.pushCurrentBranch(cwd, null);

          assert.deepInclude(pushed, {
            status: "pushed",
            branch: "feature/y",
            upstreamBranch: "origin/feature/y",
            setUpstream: true,
          });
          assert.equal(
            yield* driver.readConfigValue(cwd, `branch.feature/y.${baseKey}`),
            "release/v2",
          );
          assert.equal(yield* driver.readBranchBase(cwd, "feature/y"), "release/v2");
          assert.equal(
            yield* driver.readConfigValue(cwd, "branch.feature/y.t3-merge-base-ref"),
            "refs/heads/release/v2",
          );
        }),
    );

    it.effect.each(["main", "feature/base"])(
      "rejects publishing a branch tracking local %s without a git remote",
      (parent) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* git(cwd, ["branch", "-M", parent]);
          yield* git(cwd, ["checkout", "--track", "-b", "child", `refs/heads/${parent}`]);
          yield* writeTextFile(cwd, "feature.txt", "feature\n");
          yield* git(cwd, ["add", "-A"]);
          yield* driver.commit(cwd, "Add feature", "");
          const parentSha = yield* git(cwd, ["rev-parse", `refs/heads/${parent}`]);

          const error = yield* driver.pushCurrentBranch(cwd, null).pipe(Effect.flip);

          assert.equal(error._tag, "GitCommandError");
          assert.equal(error.operation, "GitVcsDriver.pushCurrentBranch");
          assert.equal(
            error.detail,
            "Cannot push because no git remote is configured for this repository.",
          );
          assert.equal(yield* git(cwd, ["rev-parse", `refs/heads/${parent}`]), parentSha);
        }),
    );

    it.effect("publishes a local-tracking branch named like a remote ref under its full name", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-remote-");
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["branch", "-M", "main"]);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "-u", "origin", "main"]);
        const mainSha = yield* git(cwd, ["rev-parse", "refs/heads/main"]);
        yield* git(cwd, ["checkout", "--track", "-b", "origin/main", "refs/heads/main"]);
        yield* writeTextFile(cwd, "feature.txt", "feature\n");
        yield* git(cwd, ["add", "-A"]);
        yield* driver.commit(cwd, "Add feature", "");

        const pushed = yield* driver.pushCurrentBranch(cwd, null);

        assert.deepInclude(pushed, {
          status: "pushed",
          branch: "origin/main",
          upstreamBranch: "origin/origin/main",
        });
        assert.equal(yield* git(remote, ["--git-dir=.", "rev-parse", "refs/heads/main"]), mainSha);
        assert.equal(
          yield* git(remote, ["--git-dir=.", "log", "-1", "--pretty=%s", "refs/heads/origin/main"]),
          "Add feature",
        );
      }),
    );

    it.effect(
      "publishes a new branch prefixed with another remote's name under its full name",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const origin = yield* makeTmpDir("git-remote-");
          const fork = yield* makeTmpDir("git-fork-");
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* git(origin, ["init", "--bare"]);
          yield* git(fork, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "origin", origin]);
          // e.g. the remote T3 adds when checking out a pull request from alice's fork.
          yield* git(cwd, ["remote", "add", "alice", fork]);
          yield* git(cwd, ["checkout", "-b", "alice/fix"]);
          yield* writeTextFile(cwd, "fix.txt", "fix\n");
          yield* git(cwd, ["add", "-A"]);
          yield* driver.commit(cwd, "Add fix", "");

          const pushed = yield* driver.pushCurrentBranch(cwd, null);

          assert.deepInclude(pushed, { status: "pushed", upstreamBranch: "origin/alice/fix" });
          assert.equal(
            yield* git(origin, ["--git-dir=.", "rev-parse", "refs/heads/alice/fix"]),
            yield* git(cwd, ["rev-parse", "HEAD"]),
          );
        }),
    );

    it.effect("still pushes a git-mangled tracking alias to its upstream head", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-remote-");
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["branch", "-M", "main"]);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "my-org/upstream", remote]);
        yield* git(cwd, ["push", "my-org/upstream", "main:effect-atom"]);
        yield* git(cwd, ["fetch", "my-org/upstream"]);
        yield* git(cwd, ["checkout", "--track", "my-org/upstream/effect-atom"]);
        assert.equal(
          yield* git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]),
          "upstream/effect-atom",
        );
        yield* writeTextFile(cwd, "alias.txt", "alias\n");
        yield* git(cwd, ["add", "-A"]);
        yield* driver.commit(cwd, "Add alias update", "");

        const pushed = yield* driver.pushCurrentBranch(cwd, null);

        assert.deepInclude(pushed, {
          status: "pushed",
          branch: "upstream/effect-atom",
          upstreamBranch: "my-org/upstream/effect-atom",
          setUpstream: false,
        });
        assert.equal(
          yield* git(remote, ["--git-dir=.", "log", "-1", "--pretty=%s", "effect-atom"]),
          "Add alias update",
        );

        yield* git(cwd, ["push", "my-org/upstream", "--delete", "effect-atom"]);
        assert.deepInclude(
          yield* driver.resolvePushTarget(cwd, {
            branch: "upstream/effect-atom",
            hasUpstream: false,
          }),
          { remoteName: "my-org/upstream", branchName: "effect-atom" },
        );
        assert.deepInclude(yield* driver.pushCurrentBranch(cwd, null), {
          upstreamBranch: "my-org/upstream/effect-atom",
          setUpstream: true,
        });
        assert.equal(
          yield* git(remote, ["--git-dir=.", "rev-parse", "refs/heads/effect-atom"]),
          yield* git(cwd, ["rev-parse", "HEAD"]),
        );
        assert.equal(
          yield* git(remote, [
            "--git-dir=.",
            "for-each-ref",
            "--format=%(refname)",
            "refs/heads/upstream/",
          ]),
          "",
        );
      }),
    );
  });
});
