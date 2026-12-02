import { assert, it, describe } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { makeGitVcsDriverCore } from "./GitVcsDriverCore.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import {
  layerServerConfig,
  layerTest,
  makeTmpDir,
  git,
  createInitialRepositoryFixture,
} from "./git-vcs-driver-test-repository.ts";
import { makeSuccessfulHandle, makeDriverReleasingLock } from "./git-vcs-driver-test-process.ts";

const initRepoWithCommit = createInitialRepositoryFixture();

describe("remote operations", () => {
  it.layer(layerTest)("tracks branches and finds existing remotes", (it) => {
    it.effect.each([
      {
        configuration: "ordinary",
        fetchRefspecs: ["+refs/heads/*:refs/remotes/origin/*"],
        addsMapping: false,
      },
      {
        configuration: "restricted",
        fetchRefspecs: [
          "+refs/heads/main:refs/remotes/origin/main",
          "+refs/heads/team/*:refs/remotes/origin/team/*",
          "+refs/heads/release/release-*:refs/remotes/origin/release/release-*",
        ],
        addsMapping: true,
      },
    ])(
      "sets a fetched branch's upstream with $configuration fetch configuration",
      ({ fetchRefspecs, addsMapping }) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const remote = yield* makeTmpDir("git-remote-");
          yield* git(remote, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "origin", remote]);
          yield* git(cwd, ["config", "--unset-all", "remote.origin.fetch"]);
          for (const refspec of fetchRefspecs) {
            yield* git(cwd, ["config", "--add", "remote.origin.fetch", refspec]);
          }
          const remoteBranch = "feature/example-change";
          const branch = "review/example-change";
          const mapping = `+refs/heads/${remoteBranch}*:refs/remotes/origin/${remoteBranch}*`;
          yield* git(cwd, [
            "push",
            remote,
            "HEAD:refs/heads/main",
            `HEAD:refs/heads/${remoteBranch}`,
          ]);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* driver.fetchRemoteTrackingBranch({ cwd, remoteName: "origin", remoteBranch });
          yield* git(cwd, ["checkout", "--no-track", "-b", branch, `origin/${remoteBranch}`]);

          const input = { cwd, branch, remoteName: "origin", remoteBranch };
          yield* driver.setBranchUpstream(input);
          yield* driver.setBranchUpstream(input);

          assert.equal(
            yield* git(cwd, ["rev-parse", "--abbrev-ref", `${branch}@{upstream}`]),
            `origin/${remoteBranch}`,
          );
          assert.equal(yield* git(cwd, ["config", `branch.${branch}.remote`]), "origin");
          assert.equal(
            yield* git(cwd, ["config", `branch.${branch}.merge`]),
            `refs/heads/${remoteBranch}`,
          );
          assert.deepEqual(
            (yield* git(cwd, ["config", "--get-all", "remote.origin.fetch"])).split("\n"),
            addsMapping ? [...fetchRefspecs, mapping] : fetchRefspecs,
          );
          // A merged PR's head is deleted; later fetches of the remote must keep working.
          yield* git(remote, ["--git-dir", remote, "branch", "-D", remoteBranch]);
          yield* git(cwd, ["fetch", "origin"]);
        }),
    );

    it.effect.each(["ordinary", "restricted"] as const)(
      "retries upstream configuration with a config lock and %s fetch mappings",
      (configuration) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          yield* git(cwd, ["remote", "add", "origin", "https://example.invalid/repo.git"]);
          if (configuration === "restricted") {
            yield* git(cwd, [
              "config",
              "remote.origin.fetch",
              `+refs/heads/${initialBranch}:refs/remotes/origin/${initialBranch}`,
            ]);
          }
          yield* git(cwd, ["branch", "review/pr-head"]);
          yield* git(cwd, ["update-ref", "refs/remotes/origin/pr-head", "HEAD"]);
          const lockPath = (yield* Path.Path).join(cwd, ".git", "config.lock");
          yield* (yield* FileSystem.FileSystem).writeFileString(lockPath, "");
          const { driver, failures } = yield* makeDriverReleasingLock(
            configuration === "restricted"
              ? (args) => args[0] === "config" && args[1] === "--add"
              : (args) => args.includes("--set-upstream-to"),
            lockPath,
          );

          yield* TestClock.withLive(
            driver.setBranchUpstream({
              cwd,
              branch: "review/pr-head",
              remoteName: "origin",
              remoteBranch: "pr-head",
            }),
          );

          assert.equal(yield* Ref.get(failures), 1);
          assert.equal(
            yield* git(cwd, ["rev-parse", "--abbrev-ref", "review/pr-head@{upstream}"]),
            "origin/pr-head",
          );
        }),
    );

    it.effect("ensureRemote reuses a partial clone remote and avoids its name", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* git(cwd, ["init"]);
        yield* git(cwd, ["remote", "add", "origin", "https://github.com/pingdotgg/t3code.git"]);
        yield* git(cwd, ["config", "remote.origin.promisor", "true"]);
        yield* git(cwd, ["config", "remote.origin.partialclonefilter", "blob:none"]);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const reused = yield* driver.ensureRemote({
          cwd,
          preferredName: "origin",
          url: "git@github.com:pingdotgg/t3code.git",
        });
        assert.equal(reused, "origin");
        const added = yield* driver.ensureRemote({
          cwd,
          preferredName: "origin",
          url: "https://github.com/another-owner/t3code.git",
        });
        assert.equal(added, "origin-1");
      }),
    );

    it.effect.each(["team\u00a0remote", "\u00a0"])(
      "ensureRemote reuses a remote whose name contains Unicode whitespace (%j)",
      (remoteName) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const url = "https://github.com/example/repository.git";
          yield* git(cwd, ["init"]);
          yield* git(cwd, ["remote", "add", remoteName, url]);
          const driver = yield* GitVcsDriver.GitVcsDriver;

          assert.equal(yield* driver.ensureRemote({ cwd, preferredName: "fork", url }), remoteName);
          assert.equal(
            yield* git(cwd, ["config", "--get-regexp", "^remote\\..*\\.url$"]),
            `remote.${remoteName}.url ${url}`,
          );
          assert.isTrue((yield* driver.statusDetailsLocal(cwd)).hasOriginRemote);
          assert.isTrue((yield* driver.listRefs({ cwd })).hasPrimaryRemote);
        }),
    );

    it.effect.each(["\n", "\r\n"])(
      "ensureRemote preserves spaces in fetch URLs and reserves their names (%j)",
      (lineEnding) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const fetchUrl = " ../team repos/shared (fetch) [blob:none].git ";
          const pushUrl = "../team repos/push (push).git";
          yield* git(cwd, ["init"]);
          yield* git(cwd, ["remote", "add", "origin", fetchUrl]);
          yield* git(cwd, ["remote", "set-url", "--push", "origin", pushUrl]);
          yield* git(cwd, ["config", "remote.origin.promisor", "true"]);
          yield* git(cwd, ["config", "remote.origin.partialclonefilter", "blob:none"]);
          const liveDriver = yield* GitVcsDriver.GitVcsDriver;
          const listing = yield* liveDriver.execute({
            cwd,
            args: ["remote", "-v"],
            operation: "test",
          });
          const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
          const spawner = ChildProcessSpawner.make((command) =>
            ChildProcess.isStandardCommand(command) &&
            command.args[0] === "remote" &&
            command.args[1] === "-v"
              ? Effect.succeed(makeSuccessfulHandle(listing.stdout.replace(/\r?\n/g, lineEnding)))
              : delegate.spawn(command),
          );
          const driver = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provide(layerServerConfig),
          );

          assert.equal(
            yield* driver.ensureRemote({ cwd, preferredName: "origin", url: fetchUrl }),
            "origin",
          );
          assert.equal(
            yield* driver.ensureRemote({ cwd, preferredName: "origin", url: pushUrl }),
            "origin-1",
          );
          const fetch = yield* liveDriver.execute({
            cwd,
            args: ["config", "--get", "remote.origin.url"],
            operation: "test",
          });
          const push = yield* liveDriver.execute({
            cwd,
            args: ["config", "--get", "remote.origin.pushurl"],
            operation: "test",
          });
          assert.equal(fetch.stdout, `${fetchUrl}\n`);
          assert.equal(push.stdout, `${pushUrl}\n`);
          assert.equal(yield* git(cwd, ["config", "--get", "remote.origin-1.url"]), pushUrl);
        }),
    );

    it.effect("ensureRemote returns the remote a parallel call added for the same URL", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* git(cwd, ["init"]);
        // Hold the first add until both calls have listed remotes, so both decide to add.
        let listings = 0;
        const bothListed = yield* Deferred.make<void>();
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            const args = ChildProcess.isStandardCommand(command) ? command.args.map(String) : [];
            if (args[0] === "remote" && args[1] === "-v") {
              listings += 1;
              if (listings === 2) yield* Deferred.succeed(bothListed, undefined);
            }
            if (args[0] === "remote" && args[1] === "add") yield* Deferred.await(bothListed);
            return yield* delegate.spawn(command);
          }),
        );
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provide(layerServerConfig),
        );
        const input = { cwd, preferredName: "fork", url: "https://github.com/fork/t3code.git" };

        const names = yield* Effect.all([driver.ensureRemote(input), driver.ensureRemote(input)], {
          concurrency: "unbounded",
        });

        assert.deepEqual(names, ["fork", "fork"]);
      }),
    );
  });

  it.layer(layerTest)("retries writes and fetches across config locks", (it) => {
    it.effect("retries a config write while another process holds the config lock", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const lockPath = path.join(cwd, ".git", "config.lock");
        yield* fileSystem.writeFileString(lockPath, "");
        const { driver, failures } = yield* makeDriverReleasingLock(
          (args) => args[1] === "t3.test",
          lockPath,
        );

        // The retry waits on the real clock; the lock is already gone by then.
        yield* TestClock.withLive(
          driver.writeConfigValue({ cwd, key: "t3.test", value: "written" }),
        );

        assert.equal(yield* Ref.get(failures), 1);
        assert.equal(yield* git(cwd, ["config", "t3.test"]), "written");
      }),
    );

    it.effect.each(["createWorktree", "switchRef"] as const)(
      "tracks a remote start point once another process releases the config lock: %s",
      (operation) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const remote = yield* makeTmpDir("git-remote-");
          yield* git(remote, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "origin", remote]);
          yield* git(cwd, ["push", "origin", `${initialBranch}:refs/heads/feature/tracked`]);
          yield* git(cwd, ["fetch", "origin"]);
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const lockPath = path.join(cwd, ".git", "config.lock");
          yield* fileSystem.writeFileString(lockPath, "");
          const { driver, failures } = yield* makeDriverReleasingLock(
            (args) => args.some((arg) => arg.startsWith("--set-upstream-to")),
            lockPath,
          );

          // The upstream retry waits on the real clock; the lock is already gone by then.
          if (operation === "createWorktree") {
            yield* TestClock.withLive(
              driver.createWorktree({
                cwd,
                path: path.join(yield* makeTmpDir("git-worktrees-"), "tracked"),
                refName: "origin/feature/tracked",
                newRefName: "feature/tracked",
              }),
            );
          } else {
            const switched = yield* TestClock.withLive(
              driver.switchRef({ cwd, refName: "origin/feature/tracked" }),
            );
            assert.equal(switched.refName, "feature/tracked");
          }

          assert.equal(yield* Ref.get(failures), 1);
          assert.equal(
            yield* git(cwd, ["rev-parse", "--abbrev-ref", "feature/tracked@{upstream}"]),
            "origin/feature/tracked",
          );
        }),
    );

    it.effect(
      "leaves no untracked branch behind when the config stays locked during a switch",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const remote = yield* makeTmpDir("git-remote-");
          yield* git(remote, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "upstream", remote]);
          yield* git(cwd, ["push", "upstream", `${initialBranch}:refs/heads/feature`]);
          yield* git(cwd, ["fetch", "upstream"]);
          const fileSystem = yield* FileSystem.FileSystem;
          const lockPath = (yield* Path.Path).join(cwd, ".git", "config.lock");
          yield* fileSystem.writeFileString(lockPath, "");
          const driver = yield* GitVcsDriver.GitVcsDriver;

          // The upstream retry waits on the real clock before giving up.
          yield* TestClock.withLive(driver.switchRef({ cwd, refName: "upstream/feature" })).pipe(
            Effect.flip,
          );
          assert.equal(yield* git(cwd, ["branch", "--show-current"]), initialBranch);
          assert.equal(yield* git(cwd, ["branch", "--list", "feature"]), "");

          yield* fileSystem.remove(lockPath);
          const switched = yield* driver.switchRef({ cwd, refName: "upstream/feature" });
          assert.equal(switched.refName, "feature");
          assert.equal(
            yield* git(cwd, ["rev-parse", "--abbrev-ref", "feature@{upstream}"]),
            "upstream/feature",
          );
        }),
    );

    it.effect("fetches a remote branch into a tracking branch past another process's lock", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const remote = yield* makeTmpDir("git-remote-");
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "origin", `${initialBranch}:refs/heads/pr-head`]);
        const lockPath = (yield* Path.Path).join(cwd, ".git", "config.lock");
        yield* (yield* FileSystem.FileSystem).writeFileString(lockPath, "");
        const { driver, failures } = yield* makeDriverReleasingLock(
          (args) => args.some((arg) => arg.startsWith("--set-upstream-to")),
          lockPath,
        );

        yield* TestClock.withLive(
          driver.fetchRemoteBranch({
            cwd,
            remoteName: "origin",
            remoteBranch: "pr-head",
            localBranch: "review/pr-head",
          }),
        );

        assert.equal(yield* Ref.get(failures), 1);
        assert.equal(
          yield* git(cwd, ["rev-parse", "--abbrev-ref", "review/pr-head@{upstream}"]),
          "origin/pr-head",
        );
      }),
    );

    // regression: #12485 explain fetch failures without exposing remote output
    it.effect("explains a real fetch failure for a missing local remote", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const missingRemote = `${cwd}/private-missing-remote`;
        yield* git(cwd, ["remote", "add", "origin", missingRemote]);
        const error = yield* driver.fetchRemote({ cwd, remoteName: "origin" }).pipe(Effect.flip);
        assert.include(error.detail, "could not access the remote repository");
        assert.equal(error.exitCode, 128);
        assert.isAbove(error.stderrLength ?? 0, 0);
        assert.notInclude(error.detail, missingRemote);
        assert.notProperty(error, "stderr");
      }),
    );

    it.effect("fetches from a configured remote whose name looks like an option", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-remote-");
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const fileSystem = yield* FileSystem.FileSystem;
        // Remote names come from .git/config. Read as an option, this one runs `touch` in cwd.
        const remoteName = "--upload-pack=touch${IFS}t3-marker;false";
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, [
          "push",
          remote,
          `HEAD:refs/heads/${initialBranch}`,
          "HEAD:refs/pull/7/head",
        ]);
        yield* git(cwd, ["config", `remote.${remoteName}.url`, remote]);

        assert.equal(yield* driver.resolvePrimaryRemoteName(cwd), remoteName);
        yield* driver.fetchRemoteTrackingBranch({ cwd, remoteName, remoteBranch: initialBranch });
        yield* driver.fetchRemote({ cwd, remoteName });
        const head = yield* driver.fetchRefCommit({ cwd, ref: "refs/pull/7/head" });

        assert.isFalse(yield* fileSystem.exists((yield* Path.Path).join(cwd, "t3-marker")));
        assert.equal(head.commitSha, yield* git(cwd, ["rev-parse", "HEAD"]));
        assert.equal(
          yield* git(cwd, ["rev-parse", `refs/remotes/${remoteName}/${initialBranch}`]),
          head.commitSha,
        );
      }),
    );
  });

  it.layer(layerTest)("reuses remotes across Git transports", (it) => {
    it.effect("ensureRemote reuses an existing remote across ssh/https transport variants", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        yield* git(cwd, ["remote", "add", "origin", "https://github.com/pingdotgg/t3code.git"]);

        const reusedForSsh = yield* driver.ensureRemote({
          cwd,
          preferredName: "pingdotgg",
          url: "git@github.com:pingdotgg/t3code.git",
        });
        assert.equal(reusedForSsh, "origin");

        const reusedForSshScheme = yield* driver.ensureRemote({
          cwd,
          preferredName: "pingdotgg",
          url: "ssh://git@github.com/pingdotgg/t3code",
        });
        assert.equal(reusedForSshScheme, "origin");

        const reusedForBareSshScheme = yield* driver.ensureRemote({
          cwd,
          preferredName: "pingdotgg",
          url: "ssh://github.com/pingdotgg/t3code",
        });
        assert.equal(reusedForBareSshScheme, "origin");

        const reusedForSshPort = yield* driver.ensureRemote({
          cwd,
          preferredName: "pingdotgg",
          url: "ssh://git@github.com:22/pingdotgg/t3code",
        });
        assert.equal(reusedForSshPort, "origin");

        const reusedForSshWithPort = yield* driver.ensureRemote({
          cwd,
          preferredName: "pingdotgg",
          url: "ssh://git@github.com:22/pingdotgg/t3code.git",
        });
        assert.equal(reusedForSshWithPort, "origin");

        const addedForFork = yield* driver.ensureRemote({
          cwd,
          preferredName: "octocat",
          url: "git@github.com:octocat/t3code.git",
        });
        assert.equal(addedForFork, "octocat");
        assert.equal(yield* git(cwd, ["remote"]), "octocat\norigin");
      }),
    );
  });
});
