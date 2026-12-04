// @effect-diagnostics nodeBuiltinImport:off - Git fixtures use native filesystem paths, subprocesses and sockets.
import * as NodeFS from "node:fs";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, it, describe } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import { makeGitVcsDriverCore } from "./GitVcsDriverCore.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import {
  layerServerConfig,
  layerTest,
  makeTmpDir,
  writeTextFile,
  git,
  createInitialRepositoryFixture,
} from "./git-vcs-driver-test-repository.ts";
import { makeSuccessfulHandle } from "./git-vcs-driver-test-process.ts";

const initRepoWithCommit = createInitialRepositoryFixture();

describe("repository status", () => {
  it.layer(layerTest)((it) => {
    it.effect("reads Changes totals and review diffs without minimizing", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["config", "diff.algorithm", "myers"]);
        // Repeated lines make the default and minimal algorithms choose different edits.
        const lines = Array.from({ length: 2000 }, (_, index) => index);
        yield* writeTextFile(
          cwd,
          "repeated.txt",
          lines.map((index) => `${(index ^ (index >> 3)) % 16}\n`).join(""),
        );
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "repeated lines"]);
        yield* git(cwd, ["checkout", "-b", "feature/totals"]);
        yield* writeTextFile(
          cwd,
          "repeated.txt",
          lines.map((index) => `${(index ^ (index >> 5)) % 16}\n`).join(""),
        );
        const defaultStat = yield* git(cwd, ["diff", "--numstat", "HEAD", "--"]);
        const minimalStat = yield* git(cwd, ["diff", "--minimal", "--numstat", "HEAD", "--"]);
        assert.notEqual(defaultStat, minimalStat);
        const [insertions, deletions] = defaultStat.split("\t");
        const status = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });
        assert.deepStrictEqual(status.branchChanges, {
          baseRef: initialBranch,
          insertions: Number(insertions),
          deletions: Number(deletions),
        });

        const defaultPatch = yield* git(cwd, [
          "diff",
          "--patch",
          "--no-color",
          "--no-ext-diff",
          "--no-textconv",
          "--src-prefix=a/",
          "--dst-prefix=b/",
          "HEAD",
          "--",
        ]);
        const preview = yield* driver.getReviewDiffPreview({ cwd });
        for (const source of preview.sources) {
          assert.deepStrictEqual(source.files, [
            {
              path: "repeated.txt",
              previousPath: null,
              changeType: "change",
              additions: Number(insertions),
              deletions: Number(deletions),
            },
          ]);
          assert.strictEqual(source.diff.trim(), defaultPatch);
        }
      }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "lists the real repository through a symlink when a decoy repo occupies the lexical common dir",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const pathService = yield* Path.Path;
          const sandbox = yield* makeTmpDir("git-symlink-subdir-");
          yield* initRepoWithCommit(sandbox);
          yield* git(sandbox, ["branch", "-M", "decoy-only"]);
          const repo = pathService.join(sandbox, "repo");
          const link = pathService.join(sandbox, "nest", "link");
          yield* fileSystem.makeDirectory(pathService.join(repo, "sub", "dir"), {
            recursive: true,
          });
          yield* fileSystem.makeDirectory(pathService.dirname(link), { recursive: true });
          yield* fileSystem.symlink(pathService.join(repo, "sub", "dir"), link);

          yield* initRepoWithCommit(repo);
          yield* git(repo, ["checkout", "-b", "real-only"]);

          // The decoy must exist before the first lookup, which caches repository paths.
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const refs = yield* driver.listRefs({ cwd: link });
          assert.isTrue(refs.isRepo);
          assert.isFalse(refs.refs.some((ref) => ref.name === "decoy-only"));
          assert.isTrue(refs.refs.some((ref) => ref.name === "real-only"));

          yield* driver.createWorktree({
            cwd: repo,
            path: pathService.join(yield* makeTmpDir("git-worktrees-"), "real"),
            refName: "real-only",
            newRefName: "feature/real-created",
          });
          const createdRefs = yield* driver.listRefs({ cwd: link });
          assert.isFalse(createdRefs.isAtRepositoryRoot);
          assert.isFalse(createdRefs.refs.some((ref) => ref.name === "decoy-only"));
          assert.isTrue(createdRefs.refs.some((ref) => ref.name === "real-only" && ref.current));
          assert.isTrue(createdRefs.refs.some((ref) => ref.name === "feature/real-created"));
        }),
    );

    it.effect("reads Changes totals without rewriting the real index for stat-dirty files", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* writeTextFile(cwd, "tracked.txt", "same content\n");
        yield* git(cwd, ["add", "tracked.txt"]);
        yield* git(cwd, ["commit", "-m", "add tracked file"]);
        yield* fileSystem.utimes(path.join(cwd, "tracked.txt"), 1_000_000_000, 1_000_000_000);
        const indexPath = path.join(cwd, ".git", "index");
        const originalIndex = yield* fileSystem.readFile(indexPath);

        const status = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });

        assert.strictEqual(status.branchChanges?.insertions, 0);
        assert.strictEqual(status.branchChanges?.deletions, 0);
        // Writing the index takes index.lock, which makes concurrent user Git writes fail.
        assert.deepStrictEqual(yield* fileSystem.readFile(indexPath), originalIndex);
      }),
    );

    it.effect("reads Changes totals with untracked files when requested", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const pathService = yield* Path.Path;
        yield* git(cwd, ["branch", "-M", "main"]);
        yield* git(cwd, ["checkout", "-b", "feature/totals"]);
        yield* writeTextFile(cwd, "README.md", "# test\ncommitted\n");
        yield* git(cwd, ["commit", "-am", "commit edit"]);
        yield* writeTextFile(cwd, "nested/untracked.txt", "one\ntwo\n");
        yield* writeTextFile(cwd, "new [1].txt", "literal\n");

        const nested = pathService.join(cwd, "nested");
        const alias = pathService.join(yield* makeTmpDir(), "alias");
        const platform = yield* HostProcess.Platform;
        yield* Effect.promise(() =>
          NodeFS.promises.symlink(nested, alias, platform === "win32" ? "junction" : "dir"),
        );
        const status = yield* driver.statusDetailsLocal(alias, {
          includeBranchChanges: true,
        });
        assert.deepStrictEqual(status.branchChanges, {
          baseRef: "main",
          insertions: 4,
          deletions: 0,
        });
        yield* driver.ensureRemote({ cwd: alias, preferredName: "origin", url: cwd });
        assert.isTrue((yield* driver.statusDetailsLocal(alias)).hasOriginRemote);
        assert.isUndefined((yield* driver.statusDetailsLocal(cwd)).branchChanges);
      }),
    );

    it.effect("Changes compares the default branch with its tracking upstream, not origin", () =>
      Effect.gen(function* () {
        // `origin` is a fork whose main is behind; the checkout tracks the
        // canonical repository through a second remote.
        const canonical = yield* makeTmpDir();
        yield* initRepoWithCommit(canonical);
        yield* git(canonical, ["branch", "-M", "main"]);
        const fork = yield* makeTmpDir();
        yield* git(fork, ["clone", "--quiet", canonical, "."]);
        yield* writeTextFile(canonical, "canonical.txt", "one\ntwo\nthree\n");
        yield* git(canonical, ["add", "canonical.txt"]);
        yield* git(canonical, ["commit", "-m", "canonical moves ahead"]);

        const cwd = yield* makeTmpDir();
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["init", "-b", "main"]);
        yield* git(cwd, ["remote", "add", "origin", fork]);
        yield* git(cwd, ["remote", "add", "upstream", canonical]);
        yield* git(cwd, ["fetch", "--quiet", "--all"]);
        yield* git(cwd, ["reset", "--hard", "--quiet", "upstream/main"]);
        yield* git(cwd, ["branch", "--set-upstream-to=upstream/main", "main"]);

        const status = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });
        assert.deepStrictEqual(status.branchChanges, {
          baseRef: "upstream/main",
          insertions: 0,
          deletions: 0,
        });
        const preview = yield* driver.getReviewDiffPreview({ cwd });
        const changes = preview.sources.find((source) => source.kind === "branch-range")!;
        assert.strictEqual(changes.baseRef, "upstream/main");
        assert.deepStrictEqual(changes.files, []);

        // Without an upstream the primary remote's copy stays the base.
        yield* git(cwd, ["branch", "--unset-upstream", "main"]);
        const untracked = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });
        assert.deepStrictEqual(untracked.branchChanges, {
          baseRef: "origin/main",
          insertions: 3,
          deletions: 0,
        });
      }),
    );

    it.effect(
      "counts many untracked files exactly while collapsing their directory in status",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
          const untrackedScanRoots: string[][] = [];
          const spawner = ChildProcessSpawner.make((command) => {
            if (
              ChildProcess.isStandardCommand(command) &&
              command.args.includes("ls-files") &&
              command.args.includes("--others")
            ) {
              untrackedScanRoots.push(
                command.args.slice(command.args.indexOf("--") + 1).map(String),
              );
            }
            return delegate.spawn(command);
          });
          const driver = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          );
          yield* git(cwd, ["branch", "-M", "main"]);
          yield* git(cwd, ["checkout", "-b", "feature/many-untracked"]);
          yield* writeTextFile(cwd, ".git/info/exclude", "ignored.txt\n");
          yield* writeTextFile(cwd, "bulk[1]/ignored.txt", "ignored\n");
          const clean = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });
          assert.deepStrictEqual(clean.branchChanges, {
            baseRef: "main",
            insertions: 0,
            deletions: 0,
          });
          assert.deepStrictEqual(untrackedScanRoots, []);
          yield* Effect.forEach(
            Array.from({ length: 1_001 }, (_, index) => `bulk[1]/${index}.txt`),
            (file) => writeTextFile(cwd, file, "one\ntwo\n"),
            { concurrency: 32, discard: true },
          );

          for (const scenario of ["normal", "all", "no", "long names"]) {
            if (scenario === "long names") {
              yield* Effect.forEach(
                Array.from({ length: 50 }, (_, index) => `${"a".repeat(180)}-${index}.txt`),
                (file) => writeTextFile(cwd, file, "long name\n"),
                { concurrency: 32, discard: true },
              );
            }
            const mode = scenario === "long names" ? "normal" : scenario;
            yield* git(cwd, ["config", "status.showUntrackedFiles", mode]);
            untrackedScanRoots.length = 0;
            const status = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });
            assert.deepStrictEqual(status.branchChanges, {
              baseRef: "main",
              insertions: scenario === "long names" ? 2_052 : 2_002,
              deletions: 0,
            });
            assert.deepStrictEqual(untrackedScanRoots, [
              scenario === "normal" || scenario === "no" ? [":(top,literal)bulk[1]/"] : [],
            ]);
            if (scenario === "normal" || scenario === "no") {
              assert.deepStrictEqual(
                status.workingTree.files.map((file) => file.path),
                ["bulk[1]/"],
              );
            } else if (scenario === "all") {
              assert.lengthOf(status.workingTree.files, 1_001);
            }
          }
        }),
    );

    it.effect(
      "reports a new repository without waiting on a huge untracked file's line count",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* git(cwd, ["init", "-b", "main"]);
          yield* writeTextFile(cwd, "small.txt", "line\n");
          yield* writeTextFile(cwd, "large.data", "");
          const fileSystem = yield* FileSystem.FileSystem;
          const pathService = yield* Path.Path;
          yield* fileSystem.truncate(pathService.join(cwd, "large.data"), 8 * 1024 * 1024 * 1024);
          const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
          const totalsDiffSettled = yield* Deferred.make<void>();
          const largeFileDiffAbandonedAt = yield* Deferred.make<number>();
          // Stands in for `git diff --numstat` reading gigabytes of untracked file content.
          const readsLargeFile = (command: ChildProcess.Command) => {
            const indexFile =
              ChildProcess.isStandardCommand(command) &&
              command.args.includes("--numstat") &&
              command.options.env?.GIT_INDEX_FILE;
            return (
              typeof indexFile === "string" &&
              NodeFS.readFileSync(indexFile).includes(Buffer.from("large.data"))
            );
          };
          const spawner = ChildProcessSpawner.make((command) =>
            readsLargeFile(command)
              ? Deferred.succeed(totalsDiffSettled, undefined).pipe(
                  Effect.as(
                    ChildProcessSpawner.makeHandle({
                      ...makeSuccessfulHandle(""),
                      isRunning: Effect.succeed(true),
                      exitCode: Effect.never.pipe(
                        Effect.onInterrupt(() =>
                          Clock.currentTimeMillis.pipe(
                            Effect.flatMap((now) =>
                              Deferred.succeed(largeFileDiffAbandonedAt, now),
                            ),
                          ),
                        ),
                      ),
                    }),
                  ),
                )
              : delegate.spawn(command),
          );
          const driver = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          );
          const startedAt = yield* Clock.currentTimeMillis;

          const status = yield* driver
            .statusDetailsLocal(cwd, { includeDivergence: false, includeBranchChanges: true })
            .pipe(Effect.forkChild);
          yield* Effect.raceFirst(Deferred.await(totalsDiffSettled), Fiber.await(status));
          // Git's default command timeout, which is what releases the status on main.
          yield* TestClock.adjust("30 seconds");
          const reported = yield* Fiber.join(status);

          const statusHeldForMs = (yield* Deferred.isDone(largeFileDiffAbandonedAt))
            ? (yield* Deferred.await(largeFileDiffAbandonedAt)) - startedAt
            : 0;
          assert.isAtMost(statusHeldForMs, 5_000, "status waited on the untracked line count");
          assert.isTrue(reported.isRepo);
          assert.strictEqual(reported.branch, "main");
        }).pipe(Effect.provide(layerServerConfig)),
    );

    it.effect("counts totals when a large unstaged copy of a removed file stays on disk", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        yield* writeTextFile(cwd, "asset.data", "old\n");
        yield* git(cwd, ["add", "asset.data"]);
        yield* git(cwd, ["commit", "-m", "add asset"]);
        yield* git(cwd, ["rm", "--cached", "asset.data"]);
        yield* fileSystem.truncate(pathService.join(cwd, "asset.data"), 257 * 1024 * 1024);
        yield* writeTextFile(cwd, "ordinary.txt", "new\n");

        const status = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });

        assert.deepStrictEqual(status.branchChanges, {
          baseRef: null,
          insertions: 1,
          deletions: 1,
        });
        const preview = yield* driver.getReviewDiffPreview({ cwd, metadataOnly: true });
        assert.deepStrictEqual(
          preview.sources.find((source) => source.kind === "working-tree")?.files,
          [
            {
              path: "asset.data",
              previousPath: null,
              changeType: "deleted",
              additions: 0,
              deletions: 1,
            },
            {
              path: "ordinary.txt",
              previousPath: null,
              changeType: "new",
              additions: 1,
              deletions: 0,
            },
          ],
        );
      }),
    );

    it.effect("keeps an oversized untracked file out of the review diff", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        yield* writeTextFile(cwd, "README.md", "# tracked change\n");
        yield* writeTextFile(cwd, "ordinary.txt", "new\n");
        yield* writeTextFile(cwd, "large.data", "");
        // Sparse: the logical size is over the budget without allocating it.
        yield* fileSystem.truncate(pathService.join(cwd, "large.data"), 257 * 1024 * 1024);

        const preview = yield* driver.getReviewDiffPreview({ cwd, metadataOnly: true });

        const source = preview.sources.find((source) => source.kind === "working-tree")!;
        assert.isUndefined(source.files);
        assert.isUndefined(source.patchesDeferred);
        assert.isTrue(source.truncated);
        assert.include(source.diff, "+# tracked change");
        assert.include(source.diff, "b/ordinary.txt");
        assert.notInclude(source.diff, "large.data");
      }),
    );
  });
});

it.effect.each(["root", "nested", "worktree"] as const)(
  "skips clean filters while the %s index is locked and resumes after unlock",
  (location) =>
    Effect.gen(function* () {
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const repository = yield* makeTmpDir();
      yield* initRepoWithCommit(repository);
      const cwd = location === "worktree" ? yield* makeTmpDir() : repository;
      if (location === "worktree") {
        yield* git(repository, ["worktree", "add", "--detach", cwd]);
      }
      yield* git(cwd, ["config", "filter.probe.clean", "echo clean >> .filter-runs; cat"]);
      yield* writeTextFile(cwd, ".gitattributes", "asset.bin filter=probe\n");
      yield* writeTextFile(cwd, ".gitignore", ".filter-runs\n");
      yield* writeTextFile(cwd, "asset.bin", "original\n");
      yield* git(cwd, ["add", "."]);
      yield* git(cwd, ["commit", "-m", "filtered asset"]);
      NodeFS.utimesSync(path.join(cwd, "asset.bin"), 1, 1);
      const runsPath = path.join(cwd, ".filter-runs");
      yield* fs.remove(runsPath, { force: true });
      const indexPath = yield* git(cwd, ["rev-parse", "--git-path", "index"]);
      const lockPath = `${path.resolve(cwd, indexPath)}.lock`;
      yield* fs.writeFileString(lockPath, "");
      const statusCwd = location === "nested" ? path.join(cwd, "nested") : cwd;
      yield* fs.makeDirectory(statusCwd, { recursive: true });

      for (let poll = 0; poll < 3; poll++) {
        const result = yield* driver.statusDetailsLocal(statusCwd).pipe(Effect.result);
        assert.isTrue(Result.isFailure(result));
        if (Result.isFailure(result)) assert.include(result.failure.detail, "index is locked");
      }
      assert.isFalse(yield* fs.exists(runsPath));
      assert.isTrue(yield* fs.exists(lockPath));

      yield* fs.remove(lockPath);
      const status = yield* driver.statusDetailsLocal(statusCwd);
      assert.isFalse(status.hasWorkingTreeChanges);
      assert.include(yield* fs.readFileString(runsPath), "clean");
    }).pipe(Effect.provide(layerTest)),
);

it.layer(layerTest)("branch change totals after a failed read", (it) => {
  it.effect("do not list untracked files again on every status read", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* makeTmpDir("git-untracked-totals-");
      yield* initRepoWithCommit(cwd);
      const many = path.join(cwd, "many");
      yield* fs.makeDirectory(many);
      yield* Effect.forEach(
        Array.from({ length: 5_001 }, (_, index) => index),
        (index) => fs.writeFileString(path.join(many, `file-${index}`), ""),
        { concurrency: 64, discard: true },
      );

      let listings = 0;
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.suspend(() => {
          if (
            ChildProcess.isStandardCommand(command) &&
            command.args.includes("ls-files") &&
            command.args.includes("--others")
          )
            listings++;
          return delegate.spawn(command);
        }),
      );
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provide(layerServerConfig),
      );
      const read = driver.statusDetailsLocal(cwd, { includeBranchChanges: true });

      assert.strictEqual((yield* read).branchChanges, undefined, "too many files to count");
      assert.strictEqual(listings, 1);
      yield* read;
      yield* read;
      assert.strictEqual(listings, 1, "the failed listing is not repeated within the backoff");

      yield* TestClock.adjust("1 minute");
      yield* read;
      assert.strictEqual(listings, 2, "it is retried once the backoff passes");
      yield* TestClock.adjust("1 minute");
      yield* read;
      assert.strictEqual(listings, 2, "and the next backoff is longer");

      // A change at the untracked-roots level scans again at once and counts again.
      yield* fs.remove(many, { recursive: true });
      yield* writeTextFile(cwd, "notes.txt", "one\ntwo\n");
      const status = yield* read;
      assert.strictEqual(listings, 3);
      assert.deepStrictEqual(status.branchChanges, { baseRef: null, insertions: 2, deletions: 0 });
    }),
  );

  it.effect("back off a timed-out branch diff until it expires or HEAD moves", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir("git-branch-totals-timeout-");
      yield* initRepoWithCommit(cwd);
      yield* git(cwd, ["branch", "-M", "main"]);
      yield* git(cwd, ["checkout", "-b", "feature"]);
      yield* writeTextFile(cwd, "feature.txt", "one\n");
      yield* git(cwd, ["add", "feature.txt"]);
      yield* git(cwd, ["commit", "-m", "feature"]);

      let diffs = 0;
      let hang = true;
      const diffStarted = yield* Queue.unbounded<void>();
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.suspend(() => {
          // Status diffs the working tree against HEAD; the branch totals diff the merge base.
          if (
            !ChildProcess.isStandardCommand(command) ||
            !command.args.includes("diff-index") ||
            command.args.includes("HEAD")
          ) {
            return delegate.spawn(command);
          }
          diffs++;
          if (!hang) return delegate.spawn(command);
          return Queue.offer(diffStarted, undefined).pipe(
            Effect.as(
              ChildProcessSpawner.makeHandle({
                ...makeSuccessfulHandle(""),
                isRunning: Effect.succeed(true),
                exitCode: Effect.never,
              }),
            ),
          );
        }),
      );
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provide(layerServerConfig),
      );
      const read = driver.statusDetailsLocal(cwd, { includeBranchChanges: true });

      const first = yield* read.pipe(Effect.forkChild);
      yield* Queue.take(diffStarted);
      yield* TestClock.adjust("30 seconds");
      assert.strictEqual((yield* Fiber.join(first)).branchChanges, undefined);
      assert.strictEqual(diffs, 1);
      assert.strictEqual((yield* read).branchChanges, undefined);
      assert.strictEqual(diffs, 1, "the same HEAD and base are not diffed within the backoff");

      hang = false;
      yield* TestClock.adjust("1 minute");
      assert.deepStrictEqual((yield* read).branchChanges, {
        baseRef: "main",
        insertions: 1,
        deletions: 0,
      });
      assert.strictEqual(diffs, 2, "it is retried once the backoff passes");

      hang = true;
      const again = yield* read.pipe(Effect.forkChild);
      yield* Queue.take(diffStarted);
      yield* TestClock.adjust("30 seconds");
      yield* Fiber.join(again);
      yield* read;
      assert.strictEqual(diffs, 3);

      hang = false;
      yield* writeTextFile(cwd, "feature.txt", "one\ntwo\n");
      yield* git(cwd, ["commit", "-am", "more"]);
      const status = yield* read;
      assert.strictEqual(diffs, 4, "a new HEAD diffs again within the backoff");
      assert.deepStrictEqual(status.branchChanges, {
        baseRef: "main",
        insertions: 2,
        deletions: 0,
      });
    }),
  );
});
