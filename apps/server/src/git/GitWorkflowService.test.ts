import { assert, it } from "@effect/vitest";
import { GitCommandError } from "@t3tools/contracts/git";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as FileSystem from "effect/FileSystem";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as GitManager from "./GitManager.ts";
import * as GitWorkflowService from "./GitWorkflowService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as WorkspaceAcquisitionTestkit from "../workspace/WorkspaceAcquisition.testkit.ts";
import * as SuspensionRegistryTestkit from "../workspace/WorktreeSuspensionRegistry.testkit.ts";
import * as SuspensionRegistry from "../workspace/WorktreeSuspensionRegistry.ts";

const layerGitWorkflow = (platformLayer: Layer.Layer<never> = Layer.empty) =>
  GitWorkflowService.layerGitOnly.pipe(
    Layer.provide(WorkspaceAcquisitionTestkit.layer),
    Layer.provide(SuspensionRegistryTestkit.layer),
    Layer.provide(VcsDriverRegistry.layer),
    Layer.provideMerge(GitVcsDriver.layer),
    Layer.provideMerge(VcsProcess.layer),
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-git-workflow-" }).pipe(
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
    Layer.provideMerge(platformLayer),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("GitWorkflowService", (it) => {
  it.effect.each(
    (["suspended", "keep"] as const).flatMap((protection) =>
      (["clear", "occupied", "relinked", "other-owner"] as const).map((boundary) => ({
        protection,
        boundary,
      })),
    ),
  )(
    "retains a $protection checkout during missing-checkout recreation: $boundary",
    ({ protection, boundary }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-recreate-" }),
        );
        const cwd = `${root}/repo`;
        const protectedPath = `${root}/protected`;
        const missingPath = `${root}/missing`;
        yield* fs.makeDirectory(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const execute = (args: string[]) =>
          driver.execute({ operation: "test.recreate", cwd, args });
        for (const args of [
          ["init", "-b", "main"],
          ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"],
          ["worktree", "add", "-b", "protected", protectedPath],
          ["worktree", "add", "-b", "missing", missingPath],
          ["update-ref", "refs/t3/saved-workspaces/protected", "HEAD"],
        ])
          yield* execute(args);
        const gitLink = yield* fs.readFileString(`${missingPath}/.git`);
        if (boundary === "other-owner")
          yield* execute(["worktree", "add", "--force", `${root}/other-owner`, "missing"]);
        yield* fs.remove(protectedPath, { recursive: true });
        yield* fs.remove(missingPath, { recursive: true });
        let noteCreated = false;
        const workflowDriver: GitVcsDriver.GitVcsDriver["Service"] = {
          ...driver,
          execute: (input) =>
            driver.execute(input).pipe(
              Effect.tap(() =>
                Effect.gen(function* () {
                  if (
                    (boundary === "occupied" || boundary === "relinked") &&
                    !noteCreated &&
                    input.args[0] === "worktree" &&
                    input.args[1] === "list"
                  ) {
                    yield* fs.makeDirectory(missingPath);
                    if (boundary === "relinked")
                      yield* fs.writeFileString(`${missingPath}/.git`, gitLink);
                    yield* fs.writeFileString(
                      `${missingPath}/notes.txt`,
                      "New work from an external editor",
                    );
                    noteCreated = true;
                  }
                }).pipe(
                  Effect.mapError(
                    (cause) =>
                      new GitCommandError({
                        operation: "test.recreate",
                        command: "fixture late workspace creation",
                        detail: "Could not create late fixture notes",
                        cwd,
                        cause,
                      }),
                  ),
                ),
              ),
            ),
        };
        const record: SuspensionRegistry.CheckoutAuthority = {
          checkoutId: "protected",
          repositoryRoot: cwd,
          path: protectedPath,
          aliases: [protectedPath],
          owners: [],
          history: [],
          blockedReason: null,
          summary: {
            checkoutId: "protected",
            generation: 0,
            state: protection === "suspended" ? "suspended" : "active",
            snapshotId: null,
            lastRestoredAt: null,
            keepWorkspace: protection === "keep",
          },
        };
        yield* Effect.gen(function* () {
          const workflow = yield* GitWorkflowService.GitWorkflowService;
          assert.equal(
            (yield* Effect.result(workflow.pruneWorktrees({ cwd, path: missingPath })))._tag,
            "Failure",
          );
          const recreated = yield* Effect.result(
            workflow.createWorktree({ cwd, refName: "missing", path: missingPath }),
          );
          if (boundary === "clear") {
            assert.equal(recreated._tag, "Success");
            assert.isTrue(yield* fs.exists(`${missingPath}/.git`));
          } else {
            if (boundary === "occupied" || boundary === "relinked") {
              assert.isTrue(noteCreated);
              assert.equal(
                yield* fs.readFileString(`${missingPath}/notes.txt`),
                "New work from an external editor",
              );
              if (boundary === "relinked")
                assert.equal(yield* fs.readFileString(`${missingPath}/.git`), gitLink);
              else assert.isFalse(yield* fs.exists(`${missingPath}/.git`));
            } else {
              assert.isFalse(yield* fs.exists(`${missingPath}/.git`));
              assert.isTrue(yield* fs.exists(`${root}/other-owner/.git`));
            }
            assert.equal(recreated._tag, "Failure");
          }
          assert.equal(
            (yield* Effect.result(
              workflow.createWorktree({ cwd, refName: "protected", path: protectedPath }),
            ))._tag,
            "Failure",
          );
          assert.isFalse(yield* fs.exists(protectedPath));
          const registered = (yield* execute([
            "worktree",
            "list",
            "--porcelain",
            "-z",
          ])).stdout.split("\0");
          assert.include(registered, `worktree ${protectedPath}`);
          assert.include(registered, `worktree ${missingPath}`);
          assert.equal(
            (yield* execute(["rev-parse", "refs/t3/saved-workspaces/protected"])).stdout,
            (yield* execute(["rev-parse", "protected"])).stdout,
          );
        }).pipe(
          Effect.provide(
            GitWorkflowService.layer.pipe(
              Layer.provide(WorkspaceAcquisitionTestkit.layer),
              Layer.provide(
                Layer.mock(SuspensionRegistry.WorktreeSuspensionRegistry)({
                  root: `${root}/saved`,
                  list: Effect.succeed([record]),
                  automaticProtection: (target) =>
                    Effect.succeed(target === protectedPath ? "Protected" : null),
                }),
              ),
              Layer.provide(
                Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({
                  resolve: () =>
                    Effect.succeed({ kind: "git" } as VcsDriverRegistry.VcsDriverHandle),
                }),
              ),
              Layer.provide(
                Layer.mock(GitManager.GitManager)({ createWorktree: driver.createWorktree }),
              ),
              Layer.provide(Layer.succeed(GitVcsDriver.GitVcsDriver, workflowDriver)),
            ),
          ),
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          GitVcsDriver.layer.pipe(
            Layer.provide(VcsProcess.layer),
            Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-recreate-" })),
          ),
        ),
      ),
  );
  it.effect("finds a name among the refs of every namespace", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ref-named-" });
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      for (const args of [
        ["init", "-b", "main"],
        ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"],
        ["update-ref", "refs/remotes/upstream/feature/topic", "HEAD"],
        ["symbolic-ref", "refs/remotes/origin/alias", "refs/heads/main"],
        ["update-ref", "refs/mirror/origin/mirrored", "HEAD"],
      ]) {
        yield* driver.execute({ operation: "test.setupRepo", cwd, args });
      }
      const found = yield* Effect.forEach(
        ["main", "feature/topic", "alias", "mirrored", "t3/renamed", "feature/*"],
        (refName) => workflow.hasRefNamed({ cwd, refName }),
      );
      assert.deepEqual(found, [true, true, true, true, false, false]);
    }).pipe(Effect.scoped, Effect.provide(layerGitWorkflow())),
  );

  // Status polls on a WSL drive mount relax the stat check while the index refresh runs.
  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "shows a WSL drive checkout's hidden edit once a slow refresh finishes, and never pulls over it",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const remote = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-wsl-remote-" });
        const mountPoint = yield* fileSystem.realPath(
          yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-wsl-drive-" }),
        );
        // The first refresh is held until released; any later one counts as slow and never ends.
        const refreshHeld = yield* Deferred.make<void>();
        const releaseRefresh = yield* Deferred.make<void>();
        const laterRefreshStarted = yield* Deferred.make<void>();
        const testDone = yield* Deferred.make<void>();
        let refreshes = 0;
        let released = false;
        const holdRefreshes = Layer.effect(
          ChildProcessSpawner.ChildProcessSpawner,
          Effect.map(ChildProcessSpawner.ChildProcessSpawner, (delegate) =>
            ChildProcessSpawner.make((command) =>
              Effect.map(delegate.spawn(command), (handle) => {
                if (!ChildProcess.isStandardCommand(command) || !command.args.includes("--refresh"))
                  return handle;
                const hold =
                  ++refreshes === 1
                    ? Deferred.succeed(refreshHeld, undefined).pipe(
                        Effect.andThen(Deferred.await(releaseRefresh)),
                      )
                    : released
                      ? Deferred.succeed(laterRefreshStarted, undefined).pipe(
                          Effect.andThen(Deferred.await(testDone)),
                        )
                      : Effect.void;
                return ChildProcessSpawner.makeHandle({
                  ...handle,
                  exitCode: hold.pipe(Effect.andThen(handle.exitCode)),
                });
              }),
            ),
          ),
        );
        const onWslDrive = Layer.mergeAll(
          holdRefreshes,
          Layer.succeed(HostProcess.Platform, "linux"),
          Layer.effect(
            FileSystem.FileSystem,
            Effect.map(FileSystem.FileSystem, (delegate) => ({
              ...delegate,
              readFileString: (path: string, encoding?: string) =>
                path === "/proc/self/mountinfo"
                  ? Effect.succeed(
                      [
                        "1 0 8:32 / / rw,relatime - ext4 /dev/sdc rw",
                        `2 1 0:52 / ${mountPoint} rw - 9p C:\\134 rw,aname=drvfs;path=C:\\`,
                      ].join("\n"),
                    )
                  : delegate.readFileString(path, encoding),
            })),
          ),
        ).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

        yield* Effect.gen(function* () {
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const workflow = yield* GitWorkflowService.GitWorkflowService;
          const path = yield* Path.Path;
          const git = (cwd: string, args: ReadonlyArray<string>) =>
            driver
              .execute({
                operation: "test.setupRepo",
                cwd,
                args: ["-c", "user.email=t@t", "-c", "user.name=t", ...args],
              })
              .pipe(Effect.map((result) => result.stdout.trim()));
          const cwd = path.join(mountPoint, "repo");
          const assetPath = path.join(cwd, "asset.txt");
          yield* git(remote, ["init", "--bare", "-b", "main"]);
          yield* git(mountPoint, ["init", "-b", "main", "repo"]);
          // The host's own Git config may already relax the stat check; pin Git's default.
          yield* git(cwd, ["config", "core.checkStat", "default"]);
          yield* git(cwd, ["config", "core.trustctime", "true"]);
          yield* fileSystem.writeFileString(assetPath, "original\n");
          // An mtime older than the index keeps Git's racy-entry check from reading the file anyway.
          yield* fileSystem.utimes(assetPath, 1, 1);
          yield* git(cwd, ["add", "."]);
          yield* git(cwd, ["commit", "-m", "asset"]);
          yield* git(cwd, ["remote", "add", "origin", remote]);
          yield* git(cwd, ["commit", "--allow-empty", "-m", "upstream"]);
          yield* git(cwd, ["push", "-u", "origin", "main"]);
          yield* git(cwd, ["reset", "--keep", "HEAD~1"]);
          const head = yield* git(cwd, ["rev-parse", "HEAD"]);
          // Same size and mtime, new inode and contents.
          yield* fileSystem.writeFileString(`${assetPath}.copy`, "modified\n");
          yield* fileSystem.utimes(`${assetPath}.copy`, 1, 1);
          yield* fileSystem.rename(`${assetPath}.copy`, assetPath);

          const poll = yield* driver
            .statusDetailsLocal(cwd, { includeNumstat: false })
            .pipe(Effect.forkChild);
          yield* Deferred.await(refreshHeld);
          yield* TestClock.adjust("3 seconds");
          assert.isFalse((yield* Fiber.join(poll)).hasWorkingTreeChanges);

          assert.equal(yield* workflow.autoPullDefaultBranch(cwd, "main"), "working-tree-changes");
          assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), head);

          // The refresh leaves the dirty entry stale, so the index stays byte for byte the same.
          released = true;
          yield* Deferred.succeed(releaseRefresh, undefined);
          for (const _ of [1, 2]) {
            const status = yield* Effect.raceFirst(
              driver.statusDetailsLocal(cwd),
              Deferred.await(laterRefreshStarted).pipe(
                Effect.andThen(Effect.die("a poll waited on another timed index refresh")),
              ),
            );
            assert.deepStrictEqual(status.workingTree.files, [
              { path: "asset.txt", insertions: 1, deletions: 1 },
            ]);
          }
        }).pipe(
          Effect.ensuring(
            Deferred.succeed(releaseRefresh, undefined).pipe(
              Effect.andThen(Deferred.succeed(testDone, undefined)),
            ),
          ),
          Effect.provide(layerGitWorkflow(onWslDrive)),
        );
      }).pipe(Effect.scoped),
  );
});
