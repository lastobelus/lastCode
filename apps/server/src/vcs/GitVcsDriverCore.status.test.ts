import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import {
  createInitialRepositoryFixture,
  git,
  layerTest,
  makeTmpDir,
} from "./git-vcs-driver-test-repository.ts";

const initRepoWithCommit = createInitialRepositoryFixture();

describe("repository status", () => {
  it.layer(layerTest)((it) => {
    it.effect("reports whether a status read's background fetch reached the remote", () =>
      Effect.gen(function* () {
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const tracked = Effect.fn(function* (remoteUrl?: string) {
          const cwd = yield* makeTmpDir();
          const remote = yield* makeTmpDir("git-vcs-driver-remote-");
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          yield* git(remote, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "origin", remote]);
          yield* git(cwd, ["push", "-u", "origin", initialBranch]);
          if (remoteUrl !== undefined) yield* git(cwd, ["remote", "set-url", "origin", remoteUrl]);
          return cwd;
        });
        const healthy = yield* tracked();
        const unreachable = yield* tracked(`${yield* makeTmpDir()}/missing.git`);

        yield* driver.statusDetails(healthy);
        yield* driver.statusDetails(unreachable);

        assert.equal(yield* driver.statusFetchState(healthy), "fetched");
        assert.equal(yield* driver.statusFetchState(unreachable), "failed");
      }),
    );
  });
});
