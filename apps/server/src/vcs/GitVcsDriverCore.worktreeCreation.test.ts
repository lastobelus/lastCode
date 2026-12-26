import { assert, describe, it } from "@effect/vitest";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { GitCommandError } from "@t3tools/contracts/git";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import {
  createInitialRepositoryFixture,
  git,
  layerTest,
  makeTmpDir,
} from "./git-vcs-driver-test-repository.ts";

const initRepoWithCommit = createInitialRepositoryFixture();

describe("worktree operations", () => {
  it.layer(layerTest)((it) => {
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
  });
});
