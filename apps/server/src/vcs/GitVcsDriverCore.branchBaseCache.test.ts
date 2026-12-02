// @effect-diagnostics nodeBuiltinImport:off - Git fixtures use native filesystem paths, subprocesses and sockets.
import * as NodeFS from "node:fs";
import { assert, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { makeGitVcsDriverCore } from "./GitVcsDriverCore.ts";
import {
  layerTest,
  makeTmpDir,
  writeTextFile,
  git,
  createInitialRepositoryFixture,
} from "./git-vcs-driver-test-repository.ts";

const initRepoWithCommit = createInitialRepositoryFixture();

it.effect("resolves a branch's base once while its refs and branch config are unchanged", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const spawnedArgs: Array<ReadonlyArray<string>> = [];
      let failRemoteLookup = false;
      const spawner = ChildProcessSpawner.make((command) => {
        if (!ChildProcess.isStandardCommand(command)) return delegate.spawn(command);
        spawnedArgs.push(command.args.map(String));
        return failRemoteLookup && command.args.includes("remote")
          ? Effect.fail(
              PlatformError.systemError({
                _tag: "Unknown",
                module: "ChildProcess",
                method: "spawn",
              }),
            )
          : delegate.spawn(command);
      });
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      yield* git(cwd, ["checkout", "-b", "feature/x"]);
      yield* writeTextFile(cwd, "feature.txt", "feature\n");
      yield* git(cwd, ["add", "."]);
      yield* git(cwd, ["commit", "-m", "feature"]);
      const lookups = () => {
        const count = spawnedArgs.filter((args) =>
          args.includes("branch.feature/x.t3-merge-base-ref"),
        ).length;
        spawnedArgs.length = 0;
        return count;
      };
      spawnedArgs.length = 0;

      // One thread switch: two local status reads and the two diff preview passes.
      yield* driver.statusDetailsLocal(cwd);
      yield* driver.statusDetailsLocal(cwd);
      const tracked = yield* driver.getReviewDiffPreview({ cwd, trackedOnly: true });
      assert.isDefined(tracked.completionToken);
      assert.equal(lookups(), 1);
      // The complete pass adds only the untracked listing to the tracked pass it follows.
      const complete = yield* driver.getReviewDiffPreview({
        cwd,
        completionToken: tracked.completionToken!,
      });
      assert.deepStrictEqual(
        spawnedArgs.map((args) => args.find((arg) => !arg.startsWith("-") && !arg.includes("="))),
        ["ls-files"],
      );
      assert.isUndefined(complete.incomplete);
      assert.deepStrictEqual(complete.sources, tracked.sources);
      spawnedArgs.length = 0;
      // A token is used once, and untracked files are still diffed when there are some.
      yield* writeTextFile(cwd, "untracked.txt", "untracked\n");
      const second = yield* driver.getReviewDiffPreview({ cwd, trackedOnly: true });
      const withUntracked = yield* driver.getReviewDiffPreview({
        cwd,
        completionToken: second.completionToken!,
      });
      assert.include(
        withUntracked.sources.flatMap((source) => source.files?.map((file) => file.path) ?? []),
        "untracked.txt",
      );
      const reused = yield* driver.getReviewDiffPreview({
        cwd,
        completionToken: tracked.completionToken!,
      });
      assert.deepStrictEqual(reused.sources, withUntracked.sources);
      yield* (yield* FileSystem.FileSystem).remove(`${cwd}/untracked.txt`);
      yield* driver.statusDetailsLocal(cwd);
      spawnedArgs.length = 0;

      // Git for Windows' no-op `fetch --dry-run` touches a refs directory without moving a ref.
      NodeFS.utimesSync(`${cwd}/.git/refs/heads`, 1_893_456_000, 1_893_456_000);
      yield* driver.statusDetailsLocal(cwd);
      assert.equal(lookups(), 0);

      yield* git(cwd, ["config", "branch.feature/x.t3-merge-base-ref", "refs/heads/main"]);
      yield* driver.statusDetailsLocal(cwd);
      assert.equal(lookups(), 1);

      const includeDir = yield* makeTmpDir();
      const includedConfig = `${includeDir}/included.gitconfig`;
      yield* git(cwd, ["config", "include.path", includedConfig]);
      yield* driver.statusDetailsLocal(cwd);
      lookups();
      yield* git(cwd, [
        "config",
        "--file",
        includedConfig,
        "branch.feature/x.t3-merge-base",
        "main",
      ]);
      yield* driver.statusDetailsLocal(cwd);
      assert.equal(lookups(), 1);

      // A fallback forced by a failed remote lookup is resolved again once git recovers.
      yield* git(cwd, [
        "config",
        "--file",
        includedConfig,
        "--unset",
        "branch.feature/x.t3-merge-base",
      ]);
      yield* git(cwd, ["config", "--unset", "branch.feature/x.t3-merge-base-ref"]);
      failRemoteLookup = true;
      yield* driver.getReviewDiffPreview({ cwd });
      failRemoteLookup = false;
      lookups();
      yield* driver.getReviewDiffPreview({ cwd });
      yield* driver.getReviewDiffPreview({ cwd });
      assert.equal(lookups(), 1);
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("keeps a branch's base cached while only other refs' commits move", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const spawnedArgs: Array<ReadonlyArray<string>> = [];
      const spawner = ChildProcessSpawner.make((command) => {
        if (ChildProcess.isStandardCommand(command)) spawnedArgs.push(command.args.map(String));
        return delegate.spawn(command);
      });
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      const cwd = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      yield* git(cwd, ["remote", "add", "origin", cwd]);
      yield* git(cwd, ["update-ref", `refs/remotes/origin/${initialBranch}`, "HEAD"]);
      yield* git(cwd, ["update-ref", "refs/remotes/origin/develop", "HEAD"]);
      yield* git(cwd, [
        "symbolic-ref",
        "refs/remotes/origin/HEAD",
        `refs/remotes/origin/${initialBranch}`,
      ]);
      const other = `${yield* makeTmpDir()}/other`;
      yield* git(cwd, ["worktree", "add", "-b", "other", other]);
      yield* git(cwd, ["checkout", "-b", "feature/x"]);
      yield* git(cwd, ["pack-refs", "--all"]);
      const lookups = () => {
        const count = spawnedArgs.filter((args) =>
          args.includes("branch.feature/x.t3-merge-base-ref"),
        ).length;
        spawnedArgs.length = 0;
        return count;
      };
      yield* driver.statusDetailsLocal(cwd);
      assert.equal(lookups(), 1);

      // Another worktree's commits and a fetch moving a packed base ref add or remove no name.
      yield* git(other, ["commit", "--allow-empty", "-m", "other"]);
      yield* driver.statusDetailsLocal(cwd);
      assert.equal(spawnedArgs.length, 6);
      assert.equal(lookups(), 0);
      yield* git(other, ["commit", "--allow-empty", "-m", "other again"]);
      yield* git(cwd, ["update-ref", `refs/remotes/origin/${initialBranch}`, "other"]);
      yield* driver.statusDetailsLocal(cwd);
      assert.equal(lookups(), 0);

      yield* git(cwd, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/develop"]);
      yield* driver.statusDetailsLocal(cwd);
      assert.equal(lookups(), 1);
      yield* git(cwd, ["branch", "master"]);
      yield* driver.statusDetailsLocal(cwd);
      assert.equal(lookups(), 1);
      // Deleting a packed ref rewrites packed-refs without touching a loose file.
      yield* git(cwd, ["update-ref", "-d", "refs/remotes/origin/develop"]);
      yield* driver.statusDetailsLocal(cwd);
      assert.equal(lookups(), 1);
      yield* git(cwd, ["config", "branch.feature/x.t3-merge-base", "other"]);
      yield* driver.statusDetailsLocal(cwd);
      assert.equal(lookups(), 1);
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("rereads the base after a nested remote's HEAD is retargeted", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const spawnedArgs: Array<ReadonlyArray<string>> = [];
      const spawner = ChildProcessSpawner.make((command) => {
        if (ChildProcess.isStandardCommand(command)) spawnedArgs.push(command.args.map(String));
        return delegate.spawn(command);
      });
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      const cwd = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      yield* git(cwd, ["remote", "add", "team/origin", cwd]);
      yield* git(cwd, ["update-ref", `refs/remotes/team/origin/${initialBranch}`, "HEAD"]);
      yield* git(cwd, ["update-ref", "refs/remotes/team/origin/develop", "HEAD"]);
      yield* git(cwd, [
        "symbolic-ref",
        "refs/remotes/team/origin/HEAD",
        `refs/remotes/team/origin/${initialBranch}`,
      ]);
      yield* git(cwd, ["checkout", "-b", "feature/x"]);
      const lookups = () => {
        const count = spawnedArgs.filter((args) =>
          args.includes("branch.feature/x.t3-merge-base-ref"),
        ).length;
        spawnedArgs.length = 0;
        return count;
      };
      yield* driver.statusDetailsLocal(cwd);
      assert.equal(lookups(), 1);
      yield* driver.statusDetailsLocal(cwd);
      assert.equal(lookups(), 0);

      yield* git(cwd, [
        "symbolic-ref",
        "refs/remotes/team/origin/HEAD",
        "refs/remotes/team/origin/develop",
      ]);
      yield* driver.statusDetailsLocal(cwd);
      assert.equal(lookups(), 1);
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("keeps the base cached when a remote branch has a HEAD path component", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const spawnedArgs: Array<ReadonlyArray<string>> = [];
      const spawner = ChildProcessSpawner.make((command) => {
        if (ChildProcess.isStandardCommand(command)) spawnedArgs.push(command.args.map(String));
        return delegate.spawn(command);
      });
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      const cwd = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      yield* git(cwd, ["remote", "add", "origin", cwd]);
      yield* git(cwd, ["update-ref", `refs/remotes/origin/${initialBranch}`, "HEAD"]);
      // A valid ref whose path has a directory named HEAD under refs/remotes.
      yield* git(cwd, ["update-ref", "refs/remotes/origin/topic/HEAD/child", "HEAD"]);
      yield* git(cwd, ["checkout", "-b", "feature/x"]);
      const lookups = () => {
        const count = spawnedArgs.filter((args) =>
          args.includes("branch.feature/x.t3-merge-base-ref"),
        ).length;
        spawnedArgs.length = 0;
        return count;
      };
      yield* driver.statusDetailsLocal(cwd);
      assert.equal(lookups(), 1);
      yield* driver.statusDetailsLocal(cwd);
      assert.equal(lookups(), 0);
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("keeps one cached base per branch however often its refs change", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      let lookupCount = 0;
      const spawner = ChildProcessSpawner.make((command) => {
        if (
          ChildProcess.isStandardCommand(command) &&
          command.args.map(String).includes("branch.feature/x.t3-merge-base-ref")
        ) {
          lookupCount++;
        }
        return delegate.spawn(command);
      });
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      const cwd = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      const other = `${yield* makeTmpDir()}/other`;
      yield* git(cwd, ["worktree", "add", "-b", "other", other]);
      yield* git(cwd, ["checkout", "-b", "feature/x"]);
      yield* git(cwd, ["commit", "--allow-empty", "-m", "feature 1"]);
      yield* git(cwd, ["branch", "develop"]);
      const read = Effect.fnUntraced(function* () {
        lookupCount = 0;
        const status = yield* driver.statusDetailsLocal(cwd);
        return { lookups: lookupCount, aheadCount: status.aheadCount };
      });
      const useBase = (base: string) =>
        git(cwd, ["config", "branch.feature/x.t3-merge-base", base]);

      yield* useBase(initialBranch);
      assert.deepStrictEqual(yield* read(), { lookups: 1, aheadCount: 1 });
      for (let round = 1; round <= 4; round++) {
        // Commits here and in another worktree keep every ref name, so the base stays cached.
        yield* git(cwd, ["commit", "--allow-empty", "-m", `feature ${round + 1}`]);
        yield* git(other, ["commit", "--allow-empty", "-m", `other ${round}`]);
        assert.deepStrictEqual(yield* read(), { lookups: 0, aheadCount: round + 1 });

        yield* useBase("develop");
        assert.deepStrictEqual(yield* read(), { lookups: 1, aheadCount: round });
        // Returning to an earlier stamp resolves again: the entry under it was overwritten, not kept.
        yield* useBase(initialBranch);
        assert.deepStrictEqual(yield* read(), { lookups: 1, aheadCount: round + 1 });
        yield* git(cwd, ["branch", `scratch-${round}`]);
        assert.deepStrictEqual(yield* read(), { lookups: 1, aheadCount: round + 1 });
        yield* git(cwd, ["branch", "-D", `scratch-${round}`]);
        assert.deepStrictEqual(yield* read(), { lookups: 1, aheadCount: round + 1 });
      }
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("invalidates cached metadata after interrupted worktree creation", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const discoveryComplete = yield* Deferred.make<void>();
      const releaseDiscovery = yield* Deferred.make<void>();
      let holdDiscovery = false;
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          const handle = yield* delegate.spawn(command);
          if (
            !holdDiscovery ||
            !ChildProcess.isStandardCommand(command) ||
            !command.args.includes("--git-common-dir")
          )
            return handle;
          holdDiscovery = false;
          const output = yield* Stream.runCollect(handle.stdout);
          yield* handle.exitCode;
          yield* Deferred.succeed(discoveryComplete, undefined);
          yield* Deferred.await(releaseDiscovery);
          return ChildProcessSpawner.makeHandle({ ...handle, stdout: Stream.fromIterable(output) });
        }),
      );
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      yield* driver.listRefs({ cwd, refresh: true });
      yield* driver.statusDetailsLocal(cwd);
      yield* git(cwd, ["checkout", "-b", "creator-current"]);
      const path = yield* Path.Path;
      const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "interrupted");
      holdDiscovery = true;
      const creation = yield* driver
        .createWorktree({
          cwd,
          path: worktreePath,
          refName: "HEAD",
          newRefName: "feature/interrupted",
        })
        .pipe(Effect.forkChild({ startImmediately: true }));
      const cancellation = yield* Effect.gen(function* () {
        yield* Deferred.await(discoveryComplete);
        return yield* Fiber.interrupt(creation).pipe(Effect.forkChild({ startImmediately: true }));
      }).pipe(Effect.ensuring(Deferred.succeed(releaseDiscovery, undefined)));
      yield* Fiber.join(cancellation);
      const exit = yield* Fiber.await(creation);
      assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
      const refs = yield* driver.listRefs({ cwd });
      assert.isTrue(refs.refs.find((ref) => ref.name === "creator-current")?.current);
      const interruptedRef = refs.refs.find((ref) => ref.name === "feature/interrupted");
      assert.isDefined(interruptedRef?.worktreePath);
      assert.equal(
        NodeFS.realpathSync.native(interruptedRef!.worktreePath!),
        NodeFS.realpathSync.native(worktreePath),
      );
      assert.equal((yield* driver.statusDetailsLocal(cwd)).branch, "creator-current");
      const nextPath = path.join(yield* makeTmpDir("git-worktrees-"), "after-interruption");
      yield* driver.createWorktree({
        cwd,
        path: nextPath,
        refName: "HEAD",
        newRefName: "feature/after",
      });
      assert.isTrue(
        (yield* driver.listRefs({ cwd })).refs.some((ref) => ref.name === "feature/after"),
      );
    }),
  ).pipe(Effect.provide(layerTest)),
);
