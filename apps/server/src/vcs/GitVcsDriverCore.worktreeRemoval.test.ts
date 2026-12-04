// @effect-diagnostics nodeBuiltinImport:off - Git fixtures use native filesystem paths, subprocesses and sockets.
import * as NodeFS from "node:fs";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, it, describe } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import { AllowStaleWorktreePrune, makeGitVcsDriverCore } from "./GitVcsDriverCore.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import {
  layerServerConfig,
  layerTest,
  makeTmpDir,
  writeTextFile,
  git,
  createInitialRepositoryFixture,
} from "./git-vcs-driver-test-repository.ts";
import { makeSuccessfulHandle, makeFailedHandle } from "./git-vcs-driver-test-process.ts";

const initRepoWithCommit = createInitialRepositoryFixture();

describe("worktree operations", () => {
  it.layer(layerTest)((it) => {
    it.effect.each(
      [0, 1].flatMap((exitCode) =>
        ["metadata", "file", "directory"].map((leftover) => ({ exitCode, leftover })),
      ),
    )(
      "cleans up leftovers after Git unregisters the worktree: $exitCode, $leftover",
      ({ exitCode, leftover }) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const fileSystem = yield* FileSystem.FileSystem;
          const pathService = yield* Path.Path;
          const outside = yield* makeTmpDir("git-worktree-link-target-");
          yield* writeTextFile(outside, "keep.txt", "external target\n");
          const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), "leftover");
          const realDriver = yield* GitVcsDriver.GitVcsDriver;
          yield* realDriver.createWorktree({
            cwd,
            path: worktreePath,
            refName: initialBranch,
            newRefName: "feature/leftover",
          });

          // Recreate files after real Git has removed the checkout and registration,
          // then report the rmdir failure Finder can cause. No timing race is needed.
          const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
          const spawner = ChildProcessSpawner.make((command) =>
            Effect.gen(function* () {
              const handle = yield* delegate.spawn(command);
              if (
                !ChildProcess.isStandardCommand(command) ||
                !command.args.join(" ").includes("worktree remove")
              )
                return handle;
              return ChildProcessSpawner.makeHandle({
                ...handle,
                stderr: Stream.encodeText(
                  Stream.make("error: failed to delete: Directory not empty"),
                ),
                exitCode: handle.exitCode.pipe(
                  Effect.flatMap((actualExitCode) =>
                    Effect.gen(function* () {
                      assert.equal(actualExitCode, 0);
                      const nested = pathService.join(worktreePath, "node_modules");
                      yield* fileSystem.makeDirectory(nested, { recursive: true });
                      yield* fileSystem.makeDirectory(pathService.join(worktreePath, "empty"));
                      NodeFS.symlinkSync(
                        outside,
                        pathService.join(worktreePath, "linked"),
                        "junction",
                      );
                      NodeFS.symlinkSync(outside, pathService.join(nested, "pkg"), "junction");
                      yield* writeTextFile(worktreePath, ".DS_Store", "Finder metadata\n");
                      yield* writeTextFile(nested, ".DS_Store", "Finder metadata\n");
                      if (leftover === "file") {
                        yield* writeTextFile(worktreePath, "notes/draft.txt", "new work\n");
                      } else if (leftover === "directory") {
                        yield* writeTextFile(
                          worktreePath,
                          "notes/.DS_Store/keep.txt",
                          "new work\n",
                        );
                        yield* writeTextFile(
                          worktreePath,
                          "notes/.DS_Store/.DS_Store",
                          "keep metadata name\n",
                        );
                        yield* fileSystem.makeDirectory(
                          pathService.join(worktreePath, "notes/.DS_Store/empty"),
                        );
                      }
                      return ChildProcessSpawner.ExitCode(exitCode);
                    }),
                  ),
                  Effect.provideService(FileSystem.FileSystem, fileSystem),
                  Effect.provideService(Path.Path, pathService),
                ),
              });
            }),
          );
          const driver = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provide(layerServerConfig),
          );

          yield* driver.removeWorktree({ cwd, path: worktreePath });

          assert.equal(
            yield* fileSystem.readFileString(pathService.join(outside, "keep.txt")),
            "external target\n",
          );
          assert.notInclude(yield* git(cwd, ["worktree", "list", "--porcelain"]), worktreePath);
          if (leftover !== "metadata") {
            assert.deepEqual(yield* fileSystem.readDirectory(worktreePath), ["notes"]);
            assert.equal(
              yield* fileSystem.readFileString(
                pathService.join(
                  worktreePath,
                  leftover === "file" ? "notes/draft.txt" : "notes/.DS_Store/keep.txt",
                ),
              ),
              "new work\n",
            );
            if (leftover === "directory") {
              assert.equal(
                yield* fileSystem.readFileString(
                  pathService.join(worktreePath, "notes/.DS_Store/.DS_Store"),
                ),
                "keep metadata name\n",
              );
              assert.equal(
                yield* fileSystem.exists(pathService.join(worktreePath, "notes/.DS_Store/empty")),
                true,
              );
            }
          } else {
            assert.equal(yield* fileSystem.exists(worktreePath), false);
          }
        }),
    );

    it.effect("keeps a worktree whose untracked files status is configured to hide", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const pathService = yield* Path.Path;
        const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), "hidden");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "feature/hidden",
        });
        yield* git(cwd, ["config", "status.showUntrackedFiles", "no"]);
        yield* writeTextFile(worktreePath, "notes.txt", "draft\n");
        assert.equal(yield* git(worktreePath, ["status", "--porcelain"]), "");

        const result = yield* Effect.result(driver.removeWorktree({ cwd, path: worktreePath }));

        assert.isTrue(Result.isFailure(result));
        const fileSystem = yield* FileSystem.FileSystem;
        assert.equal(
          yield* fileSystem.readFileString(pathService.join(worktreePath, "notes.txt")),
          "draft\n",
        );
      }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "removes a worktree whose .git file git-annex replaced with a symlink, keeping the symlink when refused",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const pathService = yield* Path.Path;
          const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), "annexed");
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* driver.createWorktree({
            cwd,
            path: worktreePath,
            refName: initialBranch,
            newRefName: "feature/annexed",
          });
          const gitFile = pathService.join(worktreePath, ".git");
          const adminDir = (yield* git(worktreePath, ["rev-parse", "--absolute-git-dir"])).trim();
          NodeFS.rmSync(gitFile);
          NodeFS.symlinkSync(adminDir, gitFile);
          yield* writeTextFile(worktreePath, "notes.txt", "draft\n");

          const refused = yield* Effect.result(driver.removeWorktree({ cwd, path: worktreePath }));

          assert.isTrue(Result.isFailure(refused));
          assert.isTrue(NodeFS.lstatSync(gitFile).isSymbolicLink());
          assert.equal(NodeFS.realpathSync(gitFile), NodeFS.realpathSync(adminDir));
          NodeFS.rmSync(pathService.join(worktreePath, "notes.txt"));

          yield* driver.removeWorktree({ cwd, path: worktreePath });

          assert.isFalse(NodeFS.existsSync(worktreePath));
          assert.isFalse(NodeFS.existsSync(adminDir));
        }),
    );

    it.effect.each(["plain", "foreign", "pruned"])(
      "leaves an unrelated $0 folder alone that shares the worktree's short name",
      (kind) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const pathService = yield* Path.Path;
          const fileSystem = yield* FileSystem.FileSystem;
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), "short");
          yield* driver.createWorktree({
            cwd,
            path: worktreePath,
            refName: initialBranch,
            newRefName: "feature/short",
          });
          // Unrelated to the worktree, but resolving "short" against cwd lands here.
          const outside = yield* makeTmpDir("git-worktree-link-target-");
          const unrelated = pathService.join(cwd, "short");
          if (kind === "plain") {
            NodeFS.mkdirSync(unrelated);
          } else {
            const otherRepo = kind === "foreign" ? yield* makeTmpDir("git-other-repo-") : cwd;
            const otherBranch =
              kind === "foreign"
                ? (yield* initRepoWithCommit(otherRepo)).initialBranch
                : initialBranch;
            yield* driver.createWorktree({
              cwd: otherRepo,
              path: unrelated,
              refName: otherBranch,
              newRefName: "feature/unrelated",
            });
            if (kind === "pruned") {
              const adminDir = yield* git(unrelated, ["rev-parse", "--absolute-git-dir"]);
              yield* fileSystem.remove(adminDir, { recursive: true });
            }
          }
          NodeFS.symlinkSync(outside, pathService.join(unrelated, "linked"), "junction");
          yield* writeTextFile(unrelated, ".DS_Store", "keep metadata\n");

          const result = yield* Effect.result(driver.removeWorktree({ cwd, path: "short" }));

          assert.isTrue(Result.isFailure(result));
          assert.isTrue(NodeFS.lstatSync(pathService.join(unrelated, "linked")).isSymbolicLink());
          assert.equal(
            yield* fileSystem.readFileString(pathService.join(unrelated, ".DS_Store")),
            "keep metadata\n",
          );
          if (kind !== "plain")
            assert.equal(yield* fileSystem.exists(pathService.join(unrelated, ".git")), true);
          assert.equal(yield* fileSystem.exists(worktreePath), true);
        }),
    );

    it.effect.each([
      ["native", ""],
      ["Windows with trailing NBSP in metadata paths", "\u00a0"],
    ] as const)("force-removes a worktree without deleting junction targets: %s", ([, suffix]) =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* writeTextFile(cwd, ".gitignore", "node_modules\n");
        yield* git(cwd, ["add", ".gitignore"]);
        yield* git(cwd, ["commit", "-m", "ignore node_modules"]);
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        const commonDir = pathService.join(cwd, suffix ? "metadata" + suffix : ".git");
        if (suffix) yield* git(cwd, ["init", "--separate-git-dir", commonDir]);
        const outside = yield* makeTmpDir("git-worktree-link-target-");
        yield* writeTextFile(outside, "keep.txt", "keep\n");
        const worktreeName = "linked" + suffix;
        const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), worktreeName);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "feature/linked",
        });
        // Junctions on Windows, the way pnpm links packages; symlinks elsewhere.
        NodeFS.mkdirSync(pathService.join(worktreePath, "node_modules"));
        NodeFS.symlinkSync(
          outside,
          pathService.join(worktreePath, "node_modules", "dep"),
          "junction",
        );
        NodeFS.symlinkSync(outside, pathService.join(worktreePath, "shared"), "junction");

        const platform = yield* HostProcess.Platform;
        yield* driver
          .removeWorktree({ cwd, path: worktreePath, force: true })
          .pipe(Effect.provideService(HostProcess.Platform, suffix ? "win32" : platform));

        assert.deepEqual(NodeFS.readdirSync(pathService.dirname(worktreePath)), []);
        assert.isFalse(
          yield* fileSystem.exists(pathService.join(commonDir, "worktrees", worktreeName)),
        );
        assert.equal(
          yield* fileSystem.readFileString(pathService.join(outside, "keep.txt")),
          "keep\n",
        );
      }),
    );

    it.effect.each(["refused", "registered", "quoted-fallback"])(
      "keeps the junctions of a registered worktree after $0 removal",
      (mode) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          yield* writeTextFile(cwd, ".gitignore", "node_modules\n");
          yield* git(cwd, ["add", ".gitignore"]);
          yield* git(cwd, ["commit", "-m", "ignore node_modules"]);
          const pathService = yield* Path.Path;
          const outside = yield* makeTmpDir("git-worktree-link-target-");
          const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), "linked");
          const realDriver = yield* GitVcsDriver.GitVcsDriver;
          yield* realDriver.createWorktree({
            cwd,
            path: worktreePath,
            refName: initialBranch,
            newRefName: "feature/linked",
          });
          const link = pathService.join(worktreePath, "node_modules");
          NodeFS.symlinkSync(outside, link, "junction");
          yield* writeTextFile(worktreePath, "notes.txt", "draft\n");
          yield* writeTextFile(worktreePath, ".DS_Store", "Finder metadata\n");
          const alias = pathService.join(yield* makeTmpDir("git-worktree-alias-"), "root");
          NodeFS.symlinkSync(pathService.dirname(worktreePath), alias, "junction");
          yield* git(worktreePath, ["checkout", "--detach"]);
          const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
          let failedRemoval = false;
          const spawner = ChildProcessSpawner.make((command) => {
            if (mode !== "refused" && ChildProcess.isStandardCommand(command)) {
              const args = command.args.join(" ");
              if (args.includes("worktree remove")) {
                return Effect.sync(() => {
                  // The driver deletes the folder before asking Git to remove the
                  // registration. Recreate the leftovers while leaving that registration intact.
                  failedRemoval = true;
                  NodeFS.mkdirSync(worktreePath);
                  NodeFS.symlinkSync(outside, link, "junction");
                  NodeFS.writeFileSync(pathService.join(worktreePath, "notes.txt"), "draft\n");
                  NodeFS.writeFileSync(
                    pathService.join(worktreePath, ".DS_Store"),
                    "Finder metadata\n",
                  );
                  return makeFailedHandle("error: failed to delete: Directory not empty");
                });
              }
              if (mode === "quoted-fallback" && args.includes("worktree list")) {
                return Effect.succeed(
                  command.args.includes("-z")
                    ? makeFailedHandle("error: unknown switch z")
                    : makeSuccessfulHandle(
                        `worktree "${NodeFS.realpathSync(worktreePath)}"\nHEAD abc\ndetached\n\n`,
                      ),
                );
              }
            }
            return delegate.spawn(command);
          });
          const driver = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provide(layerServerConfig),
          );

          const result = yield* Effect.result(
            driver.removeWorktree({
              cwd,
              path: pathService.join(alias, "linked"),
              force: mode !== "refused",
            }),
          );

          assert.equal(failedRemoval, mode !== "refused");
          assert.isTrue(Result.isFailure(result));
          assert.isTrue(NodeFS.lstatSync(link).isSymbolicLink());
          assert.equal(
            NodeFS.readFileSync(pathService.join(worktreePath, ".DS_Store"), "utf8"),
            "Finder metadata\n",
          );
          assert.deepEqual(NodeFS.readdirSync(pathService.dirname(worktreePath)), ["linked"]);
        }),
    );

    // A read-only folder stops the delete partway, as a process still writing into it does.
    it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32" || process.getuid?.() === 0)(
      "keeps a worktree Git can remove again when its folder cannot be fully deleted",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const pathService = yield* Path.Path;
          const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), "stuck");
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* driver.createWorktree({
            cwd,
            path: worktreePath,
            refName: initialBranch,
            newRefName: "feature/stuck",
          });
          const locked = pathService.join(worktreePath, "build");
          yield* writeTextFile(worktreePath, "build/out.txt", "output\n");
          NodeFS.chmodSync(locked, 0o555);

          const result = yield* Effect.result(
            driver.removeWorktree({ cwd, path: worktreePath, force: true }),
          );
          NodeFS.chmodSync(locked, 0o755);

          assert.isTrue(Result.isFailure(result));
          assert.include(yield* git(cwd, ["worktree", "list", "--porcelain"]), worktreePath);
          yield* git(worktreePath, ["rev-parse", "--git-dir"]);
          yield* driver.removeWorktree({ cwd, path: worktreePath, force: true });
          assert.isFalse(NodeFS.existsSync(worktreePath));
        }),
    );

    it.effect("removes a worktree when called from inside it", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const pathService = yield* Path.Path;
        const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), "self");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "feature/self",
        });

        yield* driver.removeWorktree({ cwd: worktreePath, path: worktreePath, force: true });

        assert.isFalse(NodeFS.existsSync(worktreePath));
        assert.notInclude(yield* git(cwd, ["worktree", "list", "--porcelain"]), worktreePath);
      }),
    );

    it.effect("refuses to remove a worktree through a repository that does not own it", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const otherRepo = yield* makeTmpDir();
        yield* initRepoWithCommit(otherRepo);
        const pathService = yield* Path.Path;
        const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), "owned");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "feature/owned",
        });

        const result = yield* Effect.result(
          driver.removeWorktree({ cwd: otherRepo, path: worktreePath, force: true }),
        );

        assert.isTrue(Result.isFailure(result));
        assert.isTrue(NodeFS.existsSync(pathService.join(worktreePath, ".git")));
        assert.include(yield* git(cwd, ["worktree", "list", "--porcelain"]), worktreePath);
      }),
    );

    it.effect.skipIf(!symlinksSupported)("removes a worktree given through a symlink to it", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const pathService = yield* Path.Path;
        const root = yield* makeTmpDir("git-worktrees-");
        const worktreePath = pathService.join(root, "actual");
        const alias = pathService.join(root, "alias");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "feature/aliased",
        });
        NodeFS.symlinkSync(worktreePath, alias, "junction");

        yield* driver.removeWorktree({ cwd, path: alias, force: true });

        assert.isFalse(NodeFS.existsSync(worktreePath));
        assert.notInclude(yield* git(cwd, ["worktree", "list", "--porcelain"]), "actual");
      }),
    );

    it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
      "keeps a hard-linked copy of a worktree that Git does not list",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const pathService = yield* Path.Path;
          const root = yield* makeTmpDir("git-worktrees-");
          const worktreePath = pathService.join(root, "original");
          const copy = pathService.join(root, "copy");
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* driver.createWorktree({
            cwd,
            path: worktreePath,
            refName: initialBranch,
            newRefName: "feature/copied",
          });
          NodeFS.mkdirSync(copy);
          for (const name of NodeFS.readdirSync(worktreePath))
            NodeFS.linkSync(pathService.join(worktreePath, name), pathService.join(copy, name));

          const result = yield* Effect.result(
            driver.removeWorktree({ cwd, path: copy, force: true }),
          );

          assert.isTrue(Result.isFailure(result));
          assert.isTrue(NodeFS.existsSync(pathService.join(copy, ".git")));
          assert.include(yield* git(cwd, ["worktree", "list", "--porcelain"]), "original");
        }),
    );

    it.effect("removes the same worktree path twice without failing", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const pathService = yield* Path.Path;
        const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), "shared");
        const driver = yield* GitVcsDriver.GitVcsDriver;

        yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "feature/shared",
        });

        // Two threads can record the same worktree path; the second delete
        // must be a no-op instead of exit 128.
        yield* driver.removeWorktree({ cwd, path: worktreePath, allowMissing: true });
        yield* driver.removeWorktree({ cwd, path: worktreePath, allowMissing: true });
      }),
    );

    it.effect.each([true, false])(
      "removing an already-gone worktree prunes eligible stale registrations (allowed: %s)",
      (allowPrune) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const pathService = yield* Path.Path;
          const fileSystem = yield* FileSystem.FileSystem;
          const worktreesRoot = yield* makeTmpDir("git-worktrees-");
          const stalePath = pathService.join(worktreesRoot, "stale");
          const driver = yield* GitVcsDriver.GitVcsDriver;

          yield* driver.createWorktree({
            cwd,
            path: stalePath,
            refName: initialBranch,
            newRefName: "feature/stale",
          });
          yield* fileSystem.remove(stalePath, { recursive: true });

          yield* driver
            .removeWorktree({
              cwd,
              path: pathService.join(worktreesRoot, "never-registered"),
              allowMissing: true,
            })
            .pipe(Effect.provideService(AllowStaleWorktreePrune, Effect.succeed(allowPrune)));

          const registered = yield* git(cwd, ["worktree", "list", "--porcelain"]);
          if (allowPrune) assert.notInclude(registered, "stale");
          else assert.include(registered, "stale");
        }),
    );
  });
});
