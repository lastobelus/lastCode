// @effect-diagnostics nodeBuiltinImport:off - Git fixtures use native filesystem paths, subprocesses and sockets.
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, it, describe } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { GitCommandError } from "@t3tools/contracts";
import { makeGitVcsDriverCore, parseGitCheckoutProgressLine } from "./GitVcsDriverCore.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import {
  layerServerConfig,
  layerTest,
  makeTmpDir,
  writeTextFile,
  git,
  createInitialRepositoryFixture,
} from "./git-vcs-driver-test-repository.ts";
import { makeFailedHandle } from "./git-vcs-driver-test-process.ts";

const initRepoWithCommit = createInitialRepositoryFixture();

describe("worktree operations", () => {
  it.layer(layerTest)((it) => {
    it.effect.each(["current", "legacy"] as const)(
      "preserves another creator's worktree on its new branch at the same path (%s)",
      (version) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const path = NodePath.join(yield* makeTmpDir("git-worktrees-"), "contested");
          const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
          const reachedAdd = yield* Deferred.make<void>();
          let paused = false;
          const spawner = ChildProcessSpawner.make((command) =>
            Effect.gen(function* () {
              if (
                ChildProcess.isStandardCommand(command) &&
                command.args.includes("worktree") &&
                command.args.includes("add")
              ) {
                if (command.args.includes("-h")) {
                  return version === "legacy"
                    ? makeFailedHandle("usage: git worktree add [--lock]")
                    : yield* delegate.spawn(command);
                }
                if (!paused) {
                  paused = true;
                  yield* Deferred.succeed(reachedAdd, undefined);
                  return yield* Effect.never;
                }
              }
              return yield* delegate.spawn(command);
            }),
          );
          const driver = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provide(layerServerConfig),
          );
          const creator = yield* driver
            .createWorktree({
              cwd,
              path,
              refName: initialBranch,
              newRefName: "contested",
            })
            .pipe(Effect.forkChild);
          yield* Deferred.await(reachedAdd);
          yield* git(cwd, ["worktree", "add", "--", path, "contested"]);
          yield* writeTextFile(path, "owned-by-B.txt", "keep this work\n");
          yield* Fiber.interrupt(creator);
          assert.include(yield* git(cwd, ["worktree", "list", "--porcelain"]), path);
          assert.equal(yield* git(path, ["branch", "--show-current"]), "contested");
          assert.equal(
            yield* (yield* FileSystem.FileSystem).readFileString(
              NodePath.join(path, "owned-by-B.txt"),
            ),
            "keep this work\n",
          );
          const created = yield* driver.createWorktree({
            cwd,
            path: `${path}-retry`,
            refName: initialBranch,
            newRefName: "retry",
          });
          assert.equal(yield* git(created.worktree.path, ["branch", "--show-current"]), "retry");
          assert.notInclude(yield* git(cwd, ["worktree", "list", "--porcelain"]), "locked");
        }),
    );

    it.effect.each(["main", "linked"] as const)(
      "removes its worktree and branch when cancelled before the claim (%s)",
      (checkout) =>
        Effect.gen(function* () {
          const repo = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(repo);
          const cwd =
            checkout === "main"
              ? repo
              : NodePath.join(yield* makeTmpDir("git-linked-"), "checkout");
          if (checkout === "linked") {
            yield* git(repo, ["config", "worktree.useRelativePaths", "true"]);
            yield* git(repo, ["worktree", "add", "--detach", cwd]);
          }
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "cancelled ü");
          const hookPath = path.join(repo, ".git/hooks/post-checkout");
          const connected = Promise.withResolvers<void>();
          const sockets = new Set<NodeNet.Socket>();
          const server = yield* Effect.acquireRelease(
            Effect.sync(() =>
              NodeNet.createServer((socket) => {
                sockets.add(socket);
                connected.resolve();
              }),
            ),
            (server) =>
              Effect.sync(() => {
                for (const socket of sockets) socket.destroy();
                server.close();
              }),
          );
          yield* Effect.promise(
            () =>
              new Promise<void>((resolve, reject) => {
                server.once("error", reject);
                server.listen(0, "127.0.0.1", resolve);
              }),
          );
          const address = server.address();
          assert.isTrue(address !== null && typeof address !== "string");
          if (address === null || typeof address === "string") return;
          const gate = path.join(cwd, "hook-gate.cjs");
          yield* fs.writeFileString(
            gate,
            `const s = require('node:net').connect(${address.port}, '127.0.0.1'); s.on('connect', () => process.stderr.write('Updating files:  50% (1/1000)\\n')); s.resume();`,
          );
          yield* writeTextFile(
            repo,
            ".git/hooks/post-checkout",
            `#!/bin/sh\nexec "${process.execPath.replaceAll("\\", "/")}" "${gate.replaceAll("\\", "/")}"\n`,
          );
          yield* fs.chmod(hookPath, 0o755);
          yield* git(repo, ["config", "core.hooksPath", path.join(repo, ".git/hooks")]);
          const hookStarted = yield* Deferred.make<void>();
          let claims = 0;
          const input = {
            cwd,
            path: worktreePath,
            refName: initialBranch,
            newRefName: "t3/cancel",
          };
          const worktrees = git(cwd, ["worktree", "list", "--porcelain"]);

          const cancelled = yield* driver
            .createWorktree(input, {
              progress: {
                onCheckoutProgress: ({ total }) =>
                  total === 1000 ? Deferred.succeed(hookStarted, undefined) : Effect.void,
                onWorktreeClaimed: () => Effect.sync(() => void claims++),
              },
            })
            .pipe(Effect.forkChild);
          yield* Deferred.await(hookStarted);
          yield* Effect.promise(() => connected.promise);
          assert.include(yield* worktrees, worktreePath);
          yield* Fiber.interrupt(cancelled);

          assert.equal(claims, 0);
          assert.notInclude(yield* worktrees, worktreePath);
          assert.equal(yield* git(cwd, ["branch", "--list", "t3/cancel"]), "");
          assert.isFalse(yield* fs.exists(worktreePath));

          // A retry gets the same path and branch, and a claimed worktree outlives a later cancel.
          yield* fs.remove(hookPath);
          const claimed = yield* Deferred.make<void>();
          const retry = yield* driver
            .createWorktree(input, {
              progress: { onWorktreeClaimed: () => Deferred.succeed(claimed, undefined) },
            })
            .pipe(Effect.forkChild);
          yield* Deferred.await(claimed);
          yield* Fiber.interrupt(retry);
          assert.include(yield* worktrees, worktreePath);
          assert.notInclude(yield* worktrees, "locked");
          assert.equal(yield* git(worktreePath, ["branch", "--show-current"]), "t3/cancel");
        }),
    );

    it.effect("uses parallel checkout without skipping filters or hooks", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["config", "filter.test.smudge", "sed s/original/filtered/g"]);
        yield* writeTextFile(cwd, ".gitattributes", "asset.txt filter=test\n");
        yield* writeTextFile(cwd, "asset.txt", "original\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "filtered asset"]);
        yield* writeTextFile(
          cwd,
          ".git/hooks/post-checkout",
          "#!/bin/sh\ngit config checkout.workers > checkout-workers\nexit 0\n",
        );
        yield* fs.chmod(path.join(cwd, ".git/hooks/post-checkout"), 0o755);
        yield* git(cwd, ["config", "core.hooksPath", path.join(cwd, ".git/hooks")]);
        const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "parallel");

        yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "feature/parallel",
          baseRefName: initialBranch,
        });

        assert.notInclude(yield* git(cwd, ["worktree", "list", "--porcelain"]), "locked");
        assert.equal(yield* fs.readFileString(path.join(worktreePath, "checkout-workers")), "0\n");
        assert.equal(yield* fs.readFileString(path.join(worktreePath, "asset.txt")), "filtered\n");
        assert.equal(
          yield* git(worktreePath, ["rev-parse", "HEAD"]),
          yield* git(cwd, ["rev-parse", "HEAD"]),
        );
        assert.equal(
          yield* git(cwd, ["config", "branch.feature/parallel.t3-merge-base"]),
          initialBranch,
        );
        for (const [configured, expected] of [
          ["1", "1"],
          ["", "0"],
        ] as const) {
          yield* git(cwd, ["config", "checkout.workers", configured]);
          const configuredPath = path.join(yield* makeTmpDir("git-worktrees-"), "configured");
          yield* driver.createWorktree({
            cwd,
            path: configuredPath,
            refName: initialBranch,
            newRefName: `feature/configured-${expected}`,
          });
          assert.equal(
            yield* fs.readFileString(path.join(configuredPath, "checkout-workers")),
            `${expected}\n`,
          );
        }
        yield* writeTextFile(
          cwd,
          ".git/hooks/post-checkout",
          '#!/bin/sh\ngit worktree unlock "$PWD" 2>/dev/null || :\ngit worktree lock --reason user-kept "$PWD"\n',
        );
        const lockedPath = path.join(yield* makeTmpDir("git-worktrees-"), "hook-locked");
        yield* driver.createWorktree({
          cwd,
          path: lockedPath,
          refName: initialBranch,
          newRefName: "feature/hook-locked",
        });
        assert.include(yield* git(cwd, ["worktree", "list", "--porcelain"]), "locked user-kept");
      }),
    );

    // regression: #27749 hooks inherited the driver's forced LC_ALL=C
    it.effect("runs post-checkout hooks under the server's own locale", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const serverLocale = (yield* HostProcess.Environment).LC_ALL ?? "unset";
        const seenLocale = path.join(yield* makeTmpDir("git-hook-locale-"), "lc-all");
        yield* writeTextFile(
          cwd,
          "hooks/post-checkout",
          `#!/bin/sh\necho "\${LC_ALL-unset}" > '${seenLocale}'\n[ "\${LC_ALL-unset}" = '${serverLocale}' ]\n`,
        );
        yield* fs.chmod(path.join(cwd, "hooks/post-checkout"), 0o755);
        yield* git(cwd, ["config", "core.hooksPath", path.join(cwd, "hooks")]);
        const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "locale");

        const result = yield* driver
          .createWorktree({ cwd, path: worktreePath, refName: initialBranch, newRefName: "locale" })
          .pipe(Effect.result);

        assert.equal(
          (yield* fs.readFileString(seenLocale)).trim(),
          serverLocale,
          "post-checkout hook should see the server's LC_ALL",
        );
        assert.isTrue(Result.isSuccess(result), "worktree creation failed in the hook");
      }),
    );
    // regression: #25367 a checkout that writes over 1 MB to stderr failed on the output cap
    it.effect.each([false, true])(
      "creates the worktree when git worktree add writes over 1 MB (progress: %s)",
      (withProgress) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* writeTextFile(
            cwd,
            ".git/hooks/post-checkout",
            "#!/bin/sh\nhead -c 1100000 /dev/zero | tr '\\0' x >&2\nexit 0\n",
          );
          yield* fs.chmod(path.join(cwd, ".git/hooks/post-checkout"), 0o755);
          const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "noisy");

          const result = yield* driver
            .createWorktree(
              { cwd, path: worktreePath, refName: initialBranch, newRefName: "t3/noisy" },
              withProgress ? { progress: { onCheckoutProgress: () => Effect.void } } : undefined,
            )
            .pipe(Effect.result);

          assert.isTrue(
            Result.isSuccess(result),
            Result.isFailure(result) ? result.failure.message : "",
          );
          assert.equal(
            yield* git(worktreePath, ["rev-parse", "HEAD"]),
            yield* git(cwd, ["rev-parse", "HEAD"]),
          );
        }),
    );
    it.effect("refreshes a new worktree's index once its checkout second is over", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const driver = yield* GitVcsDriver.GitVcsDriver;
        for (let file = 0; file < 50; file++) {
          yield* writeTextFile(cwd, `src/file-${file}.txt`, `contents ${file}\n`);
        }
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "more files"]);
        const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "fresh");
        // A refresh still inside the checkout's second finishes in the background.
        const worktreesDir = path.join(cwd, ".git", "worktrees");
        yield* fs.makeDirectory(worktreesDir, { recursive: true });
        const indexChanges = yield* Queue.unbounded<void>();
        yield* fs.watch(worktreesDir, { recursive: true }).pipe(
          Stream.runForEach(() => Queue.offer(indexChanges, undefined)),
          Effect.forkScoped,
        );

        // The refresh waits on the clock that stamps the files.
        yield* TestClock.withLive(
          driver.createWorktree({
            cwd,
            path: worktreePath,
            refName: initialBranch,
            newRefName: "feature/fresh",
          }),
        );

        // Git re-reads every entry stamped in the index's own second or later.
        const indexPath = path.resolve(
          worktreePath,
          yield* git(worktreePath, ["rev-parse", "--git-path", "index"]),
        );
        const racyEntries = Effect.gen(function* () {
          const indexMtime = Option.getOrThrow((yield* fs.stat(indexPath)).mtime);
          const indexSecond = Math.floor(indexMtime.getTime() / 1000);
          const entrySeconds = Array.from(
            (yield* git(worktreePath, ["ls-files", "--debug"])).matchAll(/^ {2}mtime: (\d+):/gm),
            ([, seconds]) => Number(seconds),
          );
          assert.equal(entrySeconds.length, 51);
          return entrySeconds.filter((seconds) => seconds >= indexSecond);
        });
        while ((yield* racyEntries).length > 0 || (yield* fs.exists(`${indexPath}.t3-refresh`))) {
          yield* Queue.take(indexChanges);
        }
        assert.isFalse(yield* fs.exists(`${indexPath}.lock`));
      }),
    );
    it.effect("returns the worktree when its index refresh fails", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const driver = yield* GitVcsDriver.GitVcsDriver;
        // Something else takes the new worktree's index lock as soon as its checkout ends.
        yield* git(cwd, ["config", "core.hooksPath", path.join(cwd, ".git/hooks")]);
        yield* writeTextFile(
          cwd,
          ".git/hooks/post-checkout",
          '#!/bin/sh\ntouch "$(git rev-parse --git-path index).lock"\n',
        );
        yield* fs.chmod(path.join(cwd, ".git/hooks/post-checkout"), 0o755);
        const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "locked");

        const created = yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "feature/locked",
        });

        assert.equal(created.worktree.path, worktreePath);
        const indexPath = path.resolve(
          worktreePath,
          yield* git(worktreePath, ["rev-parse", "--git-path", "index"]),
        );
        assert.isTrue(yield* fs.exists(`${indexPath}.lock`));
      }),
    );
    it.effect.each(["commit", "short-commit", "tag", "revision"] as const)(
      "creates a worktree from a %s without recording it as a PR base",
      (kind) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const commit = yield* git(cwd, ["rev-parse", "HEAD"]);
          yield* git(cwd, ["tag", "v1"]);
          const baseRef =
            kind === "commit"
              ? commit
              : kind === "short-commit"
                ? commit.slice(0, 12)
                : kind === "tag"
                  ? "v1"
                  : "HEAD~0";
          const path = yield* Path.Path;
          const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "revision");
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* driver.createWorktree({
            cwd,
            path: worktreePath,
            refName: baseRef,
            newRefName: "feature/revision",
            baseRefName: baseRef,
          });

          assert.equal(yield* git(worktreePath, ["rev-parse", "HEAD"]), commit);
          assert.equal(
            yield* driver.readConfigValue(cwd, "branch.feature/revision.t3-merge-base"),
            null,
          );
        }),
    );

    it.effect("explains a new branch that collides with an existing branch namespace", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["branch", "werkstatt"]);
        const path = yield* Path.Path;
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const error = yield* driver
          .createWorktree({
            cwd,
            path: path.join(yield* makeTmpDir("git-worktrees-"), "conflict"),
            refName: initialBranch,
            newRefName: "werkstatt/baseline",
          })
          .pipe(Effect.flip);

        assert.equal(error._tag, "GitCommandError");
        assert.equal(error.operation, "GitVcsDriver.createWorktree.createBranch");
        assert.equal(error.reason, "ref_name_conflict");
      }),
    );

    // regression: #28354 a failed worktree add left its new branch behind and blocked retries
    it.effect("removes the new branch when the worktree cannot be added", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const path = yield* Path.Path;
        const occupiedPath = yield* makeTmpDir("git-worktrees-");
        yield* writeTextFile(occupiedPath, "existing.txt", "occupied\n");
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const failed = yield* driver
          .createWorktree({
            cwd,
            path: occupiedPath,
            refName: initialBranch,
            newRefName: "t3/collide",
          })
          .pipe(Effect.result);

        assert.isTrue(Result.isFailure(failed));
        assert.equal(yield* git(cwd, ["branch", "--list", "t3/collide"]), "");
        const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "retry");
        yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "t3/collide",
        });
        assert.equal(yield* git(worktreePath, ["branch", "--show-current"]), "t3/collide");
      }),
    );

    it.effect("creates parallel worktrees in one repository without racing on its config", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const remote = yield* makeTmpDir("git-remote-");
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "origin", initialBranch]);
        const path = yield* Path.Path;
        const worktrees = yield* makeTmpDir("git-worktrees-");

        // Git has no lock timeout for .git/config, which every worktree shares: a writer that
        // overlaps another fails, and a branch can then be left without its worktree.
        let configWriters = 0;
        let peakConfigWriters = 0;
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const countingSpawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            const args = ChildProcess.isStandardCommand(command) ? command.args.map(String) : [];
            const writesConfig =
              (args.includes("worktree") && args.includes("add") && args.includes("-b")) ||
              (args[0] === "branch" &&
                (args[1] === "-m" || args[1]?.startsWith("--set-upstream-to"))) ||
              (args[0] === "config" && !args[1]?.startsWith("-"));
            if (!writesConfig) return yield* delegate.spawn(command);
            configWriters += 1;
            peakConfigWriters = Math.max(peakConfigWriters, configWriters);
            const handle = yield* delegate.spawn(command);
            return ChildProcessSpawner.makeHandle({
              ...handle,
              exitCode: handle.exitCode.pipe(
                Effect.ensuring(Effect.sync(() => (configWriters -= 1))),
              ),
            });
          }),
        );
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, countingSpawner),
          Effect.provide(layerServerConfig),
        );
        const branches = Array.from({ length: 8 }, (_, index) => `feature/parallel-${index}`);

        yield* Effect.forEach(
          branches,
          (branch) =>
            driver.createWorktree({
              cwd,
              path: path.join(worktrees, branch.replace("/", "-")),
              refName: `origin/${initialBranch}`,
              newRefName: branch,
              baseRefName: `origin/${initialBranch}`,
            }),
          { concurrency: "unbounded" },
        );
        // Launches rename their temporary branch from inside the new worktree.
        yield* Effect.forEach(
          branches,
          (branch) =>
            driver.renameBranch({
              cwd: path.join(worktrees, branch.replace("/", "-")),
              oldBranch: branch,
              newBranch: `${branch}-renamed`,
              exactName: true,
            }),
          { concurrency: "unbounded" },
        );

        assert.equal(peakConfigWriters, 1);
        for (const branch of branches) {
          const renamed = `${branch}-renamed`;
          assert.equal(yield* git(cwd, ["config", `branch.${renamed}.remote`]), "origin");
          assert.equal(
            yield* git(cwd, ["config", `branch.${renamed}.t3-merge-base-ref`]),
            `refs/remotes/origin/${initialBranch}`,
          );
        }
      }),
    );

    it.effect("gives parallel renames to one generated name distinct branches", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const path = yield* Path.Path;
        const worktrees = yield* makeTmpDir("git-worktrees-");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        // A multi-model send launches one worktree per model with the same message, so their
        // generated names often match and the renames can land together.
        const temporaryBranches = ["t3/aaaa1111", "t3/bbbb2222", "t3/cccc3333"];
        yield* Effect.forEach(temporaryBranches, (branch) =>
          driver.createWorktree({
            cwd,
            path: path.join(worktrees, branch.replace("/", "-")),
            refName: initialBranch,
            newRefName: branch,
          }),
        );

        const renamed = yield* Effect.forEach(
          temporaryBranches,
          (branch) =>
            driver.renameBranch({
              cwd: path.join(worktrees, branch.replace("/", "-")),
              oldBranch: branch,
              newBranch: "feat/add-search",
            }),
          { concurrency: "unbounded" },
        );

        assert.deepStrictEqual(renamed.map((result) => result.branch).toSorted(), [
          "feat/add-search",
          "feat/add-search-1",
          "feat/add-search-2",
        ]);
      }),
    );

    it.effect.each(["release/v2", "refs/heads/release/v2", "deadbeef"])(
      "records the branch name when creating a worktree from %s",
      (baseRef) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const baseBranch = baseRef.replace(/^refs\/heads\//, "");
          yield* git(cwd, ["branch", baseBranch]);
          const path = yield* Path.Path;
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* driver.createWorktree({
            cwd,
            path: path.join(yield* makeTmpDir("git-worktrees-"), "branch"),
            refName: baseRef,
            newRefName: "feature/branch",
            baseRefName: baseRef,
          });

          assert.equal(
            yield* driver.readConfigValue(cwd, "branch.feature/branch.t3-merge-base"),
            baseBranch,
          );
        }),
    );

    it.effect.each([
      "release/v2",
      "origin/release/v2",
      "refs/remotes/origin/release/v2",
      "origin/release/v2\u3000",
    ])("records a remote-only PR base when creating a worktree from %s", (baseRef) =>
      Effect.gen(function* () {
        const branch = baseRef.replace(/^(refs\/remotes\/)?origin\//, "");
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const remote = yield* makeTmpDir("git-remote-");
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "origin", `HEAD:refs/heads/${branch}`]);
        const commit = yield* git(cwd, ["rev-parse", `origin/${branch}`]);
        const path = yield* Path.Path;
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "remote");
        yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: commit,
          newRefName: "feature/remote",
          baseRefName: baseRef,
        });

        assert.equal(
          yield* driver.readConfigValue(cwd, "branch.feature/remote.t3-merge-base"),
          branch,
        );
        const preview = yield* driver.getReviewDiffPreview({ cwd: worktreePath });
        const comparisonBase = preview.sources.find(
          (source) => source.kind === "branch-range",
        )!.baseRef;
        assert.equal(yield* git(worktreePath, ["rev-parse", `${comparisonBase}^{commit}`]), commit);
      }),
    );

    it("parses checkout progress lines from git's stderr", () => {
      assert.deepStrictEqual(parseGitCheckoutProgressLine("Updating files:  78% (2104/2700)"), {
        percent: 78,
        completed: 2104,
        total: 2700,
      });
      assert.deepStrictEqual(
        parseGitCheckoutProgressLine("Updating files: 100% (2700/2700), done."),
        { percent: 100, completed: 2700, total: 2700 },
      );
      assert.strictEqual(parseGitCheckoutProgressLine("Preparing worktree (new branch 'x')"), null);
    });

    // NTFS rejects a newline in a file name, so there is nothing to preserve there.
    it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
      "preserves newline characters in worktree paths when listing refs",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const worktreesRoot = yield* makeTmpDir("git-vcs-driver-worktrees-");
          const pathService = yield* Path.Path;
          const worktreePath = pathService.join(worktreesRoot, "linked\nworktree");
          const driver = yield* GitVcsDriver.GitVcsDriver;

          yield* git(cwd, ["worktree", "add", "-b", "feature/newline-path", worktreePath]);

          const refs = yield* driver.listRefs({ cwd, refresh: true });
          const listedPath = refs.refs.find(
            (ref) => ref.name === "feature/newline-path",
          )?.worktreePath;

          if (typeof listedPath !== "string") {
            return assert.fail("expected the linked branch to include its worktree path");
          }
          assert.equal(
            NodeFS.realpathSync.native(listedPath),
            NodeFS.realpathSync.native(worktreePath),
          );
        }),
    );

    it.effect(
      "checks the allocated destination before adding a worktree or creating its branch",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const destinationRoot = yield* makeTmpDir("git-worktrees-");
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          let checked: string | undefined;
          const identity = `${yield* fs.realPath(path.join(cwd, ".git"))}\0feature/reserved`;
          const digest = yield* Digest.Digest;
          const hash = yield* digest.digest(Digest.sha256, new TextEncoder().encode(identity));
          const result = yield* driver
            .createWorktree(
              { cwd, path: null, refName: initialBranch, newRefName: "feature/reserved" },
              {
                worktreesDirectory: destinationRoot,
                acquireDestination: (destination) => {
                  checked = destination;
                  return Effect.fail(
                    new GitCommandError({
                      operation: "test.destination",
                      command: "workspace-acquisition",
                      cwd,
                      detail: "Destination retained",
                    }),
                  );
                },
              },
            )
            .pipe(Effect.result);
          assert.equal(result._tag, "Failure");
          assert.equal(
            checked,
            path.join(
              destinationRoot,
              path.basename(cwd),
              `feature-reserved-${Hex.encode(hash).slice(0, 16)}`,
            ),
          );
          assert.isFalse(yield* fs.exists(checked!));
          assert.isFalse((yield* driver.listLocalBranchNames(cwd)).includes("feature/reserved"));
        }),
    );

    it.effect("uses an acquired destination without changing the requested worktree branch", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const destinationRoot = yield* makeTmpDir("git-worktrees-");
        const allocated = path.join(destinationRoot, "original");
        const acquired = path.join(destinationRoot, "available");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const result = yield* driver.createWorktree(
          { cwd, path: allocated, refName: initialBranch, newRefName: "feature/acquired" },
          { acquireDestination: () => Effect.succeed(acquired) },
        );
        assert.deepEqual(result.worktree, { path: acquired, refName: "feature/acquired" });
        assert.isFalse(yield* fs.exists(allocated));
        assert.equal(
          (yield* git(acquired, ["branch", "--show-current"])).trim(),
          "feature/acquired",
        );
      }),
    );

    it.effect("creates worktrees under the configured worktrees directory", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const worktreesDirectory = yield* makeTmpDir("custom-worktrees-");
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const created = yield* driver.createWorktree(
          { cwd, path: null, refName: initialBranch, newRefName: "feature/custom-dir" },
          { worktreesDirectory },
        );
        assert.equal(
          pathService.dirname(created.worktree.path),
          pathService.join(worktreesDirectory, pathService.basename(cwd)),
        );
        assert.match(
          pathService.basename(created.worktree.path),
          /^feature-custom-dir-[0-9a-f]{16}$/,
        );
        assert.equal(yield* fileSystem.exists(created.worktree.path), true);

        yield* git(cwd, ["worktree", "remove", "--force", created.worktree.path]);
        yield* git(cwd, ["branch", "-D", "feature/custom-dir"]);
        yield* fileSystem.makeDirectory(created.worktree.path);
        const leftover = pathService.join(created.worktree.path, "notes.txt");
        yield* fileSystem.writeFileString(leftover, "my notes");
        const recreated = yield* driver.createWorktree(
          { cwd, path: null, refName: initialBranch, newRefName: "feature/custom-dir" },
          { worktreesDirectory },
        );
        assert.notEqual(recreated.worktree.path, created.worktree.path);
        assert.equal(
          yield* git(recreated.worktree.path, ["branch", "--show-current"]),
          "feature/custom-dir",
        );
        assert.deepEqual(yield* fileSystem.readDirectory(created.worktree.path), ["notes.txt"]);

        const error = yield* driver
          .createWorktree(
            { cwd, path: null, refName: initialBranch, newRefName: "feature/relative-dir" },
            { worktreesDirectory: "relative/worktrees" },
          )
          .pipe(Effect.flip);
        assert.match(error.detail, /must be an absolute folder on this machine/);

        const rootError = yield* driver
          .createWorktree(
            { cwd, path: null, refName: initialBranch, newRefName: "feature/root-dir" },
            { worktreesDirectory: "/" },
          )
          .pipe(Effect.flip);
        assert.match(rootError.detail, /not a drive root/);
      }),
    );

    it.effect(
      "keeps generated paths distinct across branch spellings and equal repository basenames",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* makeTmpDir();
          const worktreesDirectory = yield* makeTmpDir();
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const paths = new Set<string>();
          for (const owner of ["one", "two"]) {
            const cwd = path.join(root, owner, "repository");
            yield* fs.makeDirectory(cwd, { recursive: true });
            const { initialBranch } = yield* initRepoWithCommit(cwd);
            for (const branch of ["feat/a", "feat-a"]) {
              const created = yield* driver.createWorktree(
                { cwd, path: null, refName: initialBranch, newRefName: branch },
                { worktreesDirectory },
              );
              paths.add(created.worktree.path);
              assert.equal(yield* git(created.worktree.path, ["branch", "--show-current"]), branch);
            }
          }
          assert.equal(paths.size, 4);
        }),
    );

    it.effect("keeps generated worktree folders short without changing long branch names", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const worktreesDirectory = yield* makeTmpDir("custom-worktrees-");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const folders = new Set<string>();
        const branches = [
          `feature/${"a".repeat(90)}/${"b".repeat(90)}/${"c".repeat(90)}`,
          `feature/${"a".repeat(90)}/${"b".repeat(90)}/${"d".repeat(90)}`,
          `feature/${"a".repeat(40)}/5fac`,
          `feature/${"a".repeat(40)}/18828`,
          `${"a".repeat(22)}😀/${"b".repeat(30)}`,
          "😀".repeat(60),
          "界".repeat(80),
          "z".repeat(40),
          "z".repeat(41),
        ];
        for (const branch of branches) {
          const created = yield* driver.createWorktree(
            { cwd, path: null, refName: initialBranch, newRefName: branch },
            { worktreesDirectory },
          );
          const folder = pathService.basename(created.worktree.path);
          assert.isAtMost(Buffer.byteLength(folder), 40);
          assert.equal(yield* git(created.worktree.path, ["branch", "--show-current"]), branch);
          assert.include(
            yield* git(cwd, ["-c", "core.quotePath=false", "worktree", "list", "--porcelain"]),
            `worktree ${yield* fileSystem.realPath(created.worktree.path)}`,
          );
          folders.add(folder);
        }
        assert.equal(folders.size, branches.length);
      }),
    );

    it.effect("still creates the worktree when the base-ref config stays locked", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const pathService = yield* Path.Path;
        const fileSystem = yield* FileSystem.FileSystem;
        const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), "locked-config");
        yield* writeTextFile(cwd, ".git/config.lock", "");
        const driver = yield* GitVcsDriver.GitVcsDriver;

        // The base-ref write retries on the real clock before giving up.
        const created = yield* TestClock.withLive(
          driver.createWorktree({
            cwd,
            path: worktreePath,
            refName: initialBranch,
            newRefName: "feature/locked-config",
            baseRefName: initialBranch,
          }),
        );

        assert.deepEqual(created.worktree, {
          path: worktreePath,
          refName: "feature/locked-config",
        });
        assert.equal(
          yield* git(worktreePath, ["branch", "--show-current"]),
          "feature/locked-config",
        );
        assert.equal(
          yield* fileSystem.readFileString(pathService.join(worktreePath, "README.md")),
          "# test\n",
        );
        assert.equal(
          yield* driver.readConfigValue(worktreePath, "branch.feature/locked-config.t3-merge-base"),
          null,
        );
        assert.equal(yield* fileSystem.exists(pathService.join(cwd, ".git/config.lock")), true);
      }),
    );

    it.effect("reports a rename as done when Git moved the ref but kept the config locked", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["checkout", "-b", "t3/abcd1234"]);
        yield* writeTextFile(cwd, ".git/config.lock", "");
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const renamed = yield* TestClock.withLive(
          driver.renameBranch({ cwd, oldBranch: "t3/abcd1234", newBranch: "t3/fix-login" }),
        );

        assert.equal(renamed.branch, "t3/fix-login");
        assert.equal(yield* git(cwd, ["branch", "--show-current"]), "t3/fix-login");
      }),
    );
  });
});
