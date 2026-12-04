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
  it.layer(layerTest)("honors the selected push remote and URLs", (it) => {
    it.effect("pushes to the requested remote instead of the primary remote", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const originRemote = yield* makeTmpDir("git-origin-remote-");
        const publishRemote = yield* makeTmpDir("git-publish-remote-");
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["branch", "-M", "main"]);
        yield* git(originRemote, ["init", "--bare"]);
        yield* git(publishRemote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", originRemote]);
        yield* git(cwd, ["remote", "add", "origin-1", publishRemote]);

        const pushed = yield* driver.pushCurrentBranch(cwd, null, { remoteName: "origin-1" });

        assert.deepInclude(pushed, {
          status: "pushed",
          branch: "main",
          upstreamBranch: "origin-1/main",
          setUpstream: true,
        });
        assert.equal(
          yield* git(publishRemote, ["--git-dir=.", "log", "-1", "--pretty=%s", "main"]),
          "initial commit",
        );
        const originMain = yield* driver.execute({
          operation: "GitVcsDriver.test.originMainMissing",
          cwd: originRemote,
          args: ["--git-dir=.", "show-ref", "--verify", "--quiet", "refs/heads/main"],
          allowNonZeroExit: true,
          timeoutMs: 10_000,
        });
        assert.notEqual(originMain.exitCode, 0);
      }),
    );

    it.effect("pushes to a reused remote whose name ends in Unicode whitespace", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const trimmedRemote = yield* makeTmpDir("git-trimmed-remote-");
        const publishRemote = yield* makeTmpDir("git-publish-remote-");
        const remoteName = "team\u00a0";
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["branch", "-M", "main"]);
        yield* git(trimmedRemote, ["init", "--bare"]);
        yield* git(publishRemote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "team", trimmedRemote]);
        yield* git(cwd, ["remote", "add", remoteName, publishRemote]);

        const reused = yield* driver.ensureRemote({
          cwd,
          preferredName: "origin",
          url: publishRemote,
        });
        assert.equal(reused, remoteName);
        const pushed = yield* driver.pushCurrentBranch(cwd, null, { remoteName: reused });

        assert.deepInclude(pushed, { status: "pushed", upstreamBranch: `${remoteName}/main` });
        assert.equal(
          yield* git(publishRemote, ["--git-dir=.", "log", "-1", "--pretty=%s", "main"]),
          "initial commit",
        );
        assert.equal(yield* git(trimmedRemote, ["--git-dir=.", "for-each-ref"]), "");
      }),
    );

    it.effect.each(["branch.topic.pushRemote", "remote.pushDefault"] as const)(
      "pushes a branch tracking its upstream head to the %s remote",
      (configKey) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const upstreamRemote = yield* makeTmpDir("git-upstream-remote-");
          const forkRemote = yield* makeTmpDir("git-fork-remote-");
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* git(upstreamRemote, ["init", "--bare"]);
          yield* git(forkRemote, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "upstream", upstreamRemote]);
          yield* git(cwd, ["remote", "add", "fork", forkRemote]);
          yield* git(cwd, ["checkout", "-b", "topic"]);
          yield* git(cwd, ["push", "upstream", "topic"]);
          yield* git(cwd, ["push", "fork", "topic"]);
          yield* git(cwd, ["branch", "--set-upstream-to=upstream/topic"]);
          yield* git(cwd, ["config", configKey, "fork"]);
          const upstreamTopicSha = yield* git(cwd, ["rev-parse", "HEAD"]);
          yield* writeTextFile(cwd, "fork.txt", "fork\n");
          yield* git(cwd, ["add", "-A"]);
          yield* driver.commit(cwd, "Add fork update", "");

          const pushed = yield* driver.pushCurrentBranch(cwd, null);

          assert.deepInclude(pushed, {
            status: "pushed",
            branch: "topic",
            upstreamBranch: "fork/topic",
            pushRemote: "fork",
            setUpstream: false,
          });
          assert.equal(
            yield* git(forkRemote, ["--git-dir=.", "log", "-1", "--pretty=%s", "topic"]),
            "Add fork update",
          );
          assert.equal(
            yield* git(upstreamRemote, ["--git-dir=.", "rev-parse", "topic"]),
            upstreamTopicSha,
          );
          assert.equal(
            yield* git(cwd, ["rev-parse", "--abbrev-ref", "@{upstream}"]),
            "upstream/topic",
          );
        }),
    );

    it.effect.each(["deleted", "rewound"] as const)(
      "pushes an up-to-date tracked branch to the push remote when its branch there is %s",
      (forkState) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const upstreamRemote = yield* makeTmpDir("git-upstream-remote-");
          const forkRemote = yield* makeTmpDir("git-fork-remote-");
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* git(upstreamRemote, ["init", "--bare"]);
          yield* git(forkRemote, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "upstream", upstreamRemote]);
          yield* git(cwd, ["remote", "add", "fork", forkRemote]);
          yield* git(cwd, ["checkout", "-b", "topic"]);
          yield* writeTextFile(cwd, "upstream.txt", "upstream\n");
          yield* git(cwd, ["add", "-A"]);
          yield* driver.commit(cwd, "Add upstream update", "");
          yield* git(cwd, ["push", "-u", "upstream", "topic"]);
          yield* git(cwd, ["config", "remote.pushDefault", "fork"]);
          // Another checkout changes the fork after this one last fetched it,
          // leaving a local fork/topic that still contains HEAD.
          yield* git(cwd, ["push", "fork", "topic"]);
          yield* git(
            forkRemote,
            forkState === "deleted"
              ? ["--git-dir=.", "update-ref", "-d", "refs/heads/topic"]
              : ["--git-dir=.", "update-ref", "refs/heads/topic", "topic~1"],
          );

          const pushed = yield* driver.pushCurrentBranch(cwd, null);

          assert.deepInclude(pushed, {
            status: "pushed",
            upstreamBranch: "fork/topic",
            pushRemote: "fork",
          });
          assert.equal(
            yield* git(forkRemote, ["--git-dir=.", "log", "-1", "--pretty=%s", "topic"]),
            "Add upstream update",
          );
          assert.equal(
            yield* git(cwd, ["rev-parse", "--abbrev-ref", "@{upstream}"]),
            "upstream/topic",
          );
        }),
    );

    it.effect.each([
      { pushUrls: [], status: "skipped_up_to_date" },
      { pushUrls: ["mirror"], status: "pushed" },
      { pushUrls: ["fork", "mirror"], status: "pushed" },
    ] as const)(
      "skips an up-to-date tracked branch only when every push URL has it (pushurl $pushUrls)",
      ({ pushUrls, status }) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const upstreamRemote = yield* makeTmpDir("git-upstream-remote-");
          const remotes = {
            fork: yield* makeTmpDir("git-fork-remote-"),
            mirror: yield* makeTmpDir("git-mirror-remote-"),
          };
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* git(upstreamRemote, ["init", "--bare"]);
          yield* git(remotes.fork, ["init", "--bare"]);
          yield* git(remotes.mirror, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "upstream", upstreamRemote]);
          yield* git(cwd, ["remote", "add", "fork", remotes.fork]);
          yield* git(cwd, ["checkout", "-b", "topic"]);
          yield* git(cwd, ["push", "-u", "upstream", "topic"]);
          yield* git(cwd, ["push", "fork", "topic"]);
          yield* git(cwd, ["config", "remote.pushDefault", "fork"]);
          for (const name of pushUrls) {
            yield* git(cwd, ["remote", "set-url", "--add", "--push", "fork", remotes[name]]);
          }

          const pushed = yield* driver.pushCurrentBranch(cwd, null);

          assert.deepInclude(pushed, { status, upstreamBranch: "fork/topic", pushRemote: "fork" });
          const head = yield* git(cwd, ["rev-parse", "HEAD"]);
          for (const name of pushUrls) {
            assert.equal(
              yield* git(remotes[name], ["--git-dir=.", "rev-parse", "refs/heads/topic"]),
              head,
            );
          }
          assert.equal(
            yield* git(cwd, ["rev-parse", "--abbrev-ref", "@{upstream}"]),
            "upstream/topic",
          );
        }),
    );

    it.effect("pushes an up-to-date branch whose tracked remote has a separate push URL", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const fetchRemote = yield* makeTmpDir("git-fetch-remote-");
        const pushRemote = yield* makeTmpDir("git-push-remote-");
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(fetchRemote, ["init", "--bare"]);
        yield* git(pushRemote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", fetchRemote]);
        yield* git(cwd, ["checkout", "-b", "topic"]);
        yield* git(cwd, ["push", "-u", "origin", "topic"]);
        yield* git(cwd, ["remote", "set-url", "--push", "origin", pushRemote]);

        const pushed = yield* driver.pushCurrentBranch(cwd, null);

        assert.deepInclude(pushed, { status: "pushed", upstreamBranch: "origin/topic" });
        assert.equal(
          yield* git(pushRemote, ["--git-dir=.", "rev-parse", "refs/heads/topic"]),
          yield* git(cwd, ["rev-parse", "HEAD"]),
        );
      }),
    );

    it.effect("skips an up-to-date branch whose differently named upstream is its base", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const upstreamRemote = yield* makeTmpDir("git-upstream-remote-");
        const forkRemote = yield* makeTmpDir("git-fork-remote-");
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(upstreamRemote, ["init", "--bare"]);
        yield* git(forkRemote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "upstream", upstreamRemote]);
        yield* git(cwd, ["remote", "add", "fork", forkRemote]);
        yield* git(cwd, ["push", "upstream", "HEAD:refs/heads/release"]);
        yield* git(cwd, ["fetch", "upstream"]);
        yield* git(cwd, ["checkout", "-b", "topic", "--track", "upstream/release"]);
        yield* git(cwd, ["config", "remote.pushDefault", "fork"]);

        const pushed = yield* driver.pushCurrentBranch(cwd, null);

        assert.deepInclude(pushed, {
          status: "skipped_up_to_date",
          upstreamBranch: "upstream/release",
        });
        assert.equal(yield* git(forkRemote, ["--git-dir=.", "branch", "--list", "topic"]), "");
      }),
    );
  });
});
