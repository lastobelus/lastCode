import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { makeGitVcsDriverCore } from "./GitVcsDriverCore.ts";
import { layerServerConfig, makeTmpDir } from "./git-vcs-driver-test-repository.ts";
import { makeNonRepositoryHandle, makeSuccessfulHandle } from "./git-vcs-driver-test-process.ts";

it.effect("classifies the worktree fetch deadline without changing its displayed error", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.succeed(
        ChildProcess.isStandardCommand(command) && command.args[0] === "fetch"
          ? ChildProcessSpawner.makeHandle({
              ...makeSuccessfulHandle(""),
              exitCode: Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
            })
          : makeNonRepositoryHandle(),
      ),
    );
    const driver = yield* makeGitVcsDriverCore().pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    const cwd = yield* makeTmpDir();
    const fetching = yield* driver
      .fetchRemote({ cwd, remoteName: "origin" })
      .pipe(Effect.flip, Effect.forkChild);
    yield* Deferred.await(started);
    yield* TestClock.adjust("5 minutes");
    const error = yield* Fiber.join(fetching);
    assert.equal(error.operation, "GitVcsDriver.fetchRemote");
    assert.equal(error.reason, "timed_out");
    assert.equal(
      error.message,
      `Git command failed in GitVcsDriver.fetchRemote (${cwd}): Git command timed out.`,
    );
  }).pipe(
    Effect.provide(
      layerServerConfig.pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);
