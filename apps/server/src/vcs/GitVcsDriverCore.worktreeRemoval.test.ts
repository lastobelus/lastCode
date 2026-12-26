// oxlint-disable effecttsgo/node-builtin-import -- Git fixtures inspect native filesystem paths.
import * as NodeFS from "node:fs";
import { assert, it, describe } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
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
