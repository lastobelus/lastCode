// oxlint-disable effecttsgo/node-builtin-import -- Exercises Darwin's kernel-owned local lock.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "./config.ts";
import * as DesktopBrowserChannel from "./preview/DesktopBrowserChannel.ts";
import {
  acquireServerOwnerLease,
  getServerOwnerLeaseLockPath,
  ServerOwnerLeaseHeldError,
  ServerOwnerLeaseUnavailableError,
} from "./serverOwnerLease.ts";
import { runServer } from "./serverStartup.ts";

const temporaryDirectories: Array<string> = [];

const makeTemporaryDirectory = () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-server-owner-lease-"));
  temporaryDirectories.push(directory);
  return directory;
};

const spawnLeaseOwner = (source: string, argument: string) =>
  Effect.promise(
    () =>
      new Promise<NodeChildProcess.ChildProcess>((resolve, reject) => {
        const child = NodeChildProcess.spawn(process.execPath, ["-e", source, argument], {
          stdio: ["ignore", "pipe", "ignore"],
        });
        child.stdout.once("data", () => resolve(child));
        child.once("error", reject);
        child.once("exit", () => reject(new Error("Lease holder exited before listening.")));
      }),
  );

const spawnDarwinLockOwner = (lockPath: string) =>
  spawnLeaseOwner(
    [
      'const fs = require("node:fs");',
      "fs.openSync(process.argv[1], fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NONBLOCK | 0x20 | 0x100, 0o600);",
      'process.stdout.write("owned\\n");',
      "setInterval(() => {}, 1_000);",
    ].join("\n"),
    lockPath,
  );

const terminateChild = (child: NodeChildProcess.ChildProcess) =>
  Effect.promise(
    () =>
      new Promise<void>((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) return resolve();
        child.once("exit", () => resolve());
        child.kill("SIGKILL");
      }),
  );

const waitForChildExit = (child: NodeChildProcess.ChildProcess) =>
  Effect.promise(
    () =>
      new Promise<void>((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) return resolve();
        child.once("exit", () => resolve());
      }),
  );

const acquireScopedLease = (baseDir: string) =>
  Effect.acquireRelease(acquireServerOwnerLease(baseDir), (lease) => lease.release);

const acquireScopedChild = (effect: Effect.Effect<NodeChildProcess.ChildProcess>) =>
  Effect.acquireRelease(effect, terminateChild);

const cleanup = Effect.sync(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    NodeFS.rmSync(directory, { force: true, recursive: true });
  }
});

it.effect("rejects a second owner with an actionable per-home diagnostic", () => {
  const home = makeTemporaryDirectory();
  return Effect.scoped(
    Effect.gen(function* () {
      // oxlint-disable-next-line t3code/no-global-process-runtime -- The lease is intentionally Darwin-only.
      if (process.platform !== "darwin") return;
      yield* acquireScopedLease(home);
      const error = yield* acquireServerOwnerLease(home).pipe(Effect.flip);

      assert.instanceOf(error, ServerOwnerLeaseHeldError);
      assert.include(error.message, home);
      assert.include(error.message, "--base-dir");
    }),
  ).pipe(Effect.ensuring(cleanup));
});

it.effect("allows independent T3 homes to have separate owners", () => {
  const firstHome = makeTemporaryDirectory();
  const secondHome = makeTemporaryDirectory();
  return Effect.scoped(
    Effect.gen(function* () {
      // oxlint-disable-next-line t3code/no-global-process-runtime -- The lease is intentionally Darwin-only.
      if (process.platform !== "darwin") return;
      const first = yield* acquireScopedLease(firstHome);
      const second = yield* acquireScopedLease(secondHome);

      assert.notEqual(first.endpoint, second.endpoint);
    }),
  ).pipe(Effect.ensuring(cleanup));
});

it.effect("allows dev and production state in one T3 home to have separate owners", () => {
  const home = makeTemporaryDirectory();
  return Effect.scoped(
    Effect.gen(function* () {
      // oxlint-disable-next-line t3code/no-global-process-runtime -- The lease is intentionally Darwin-only.
      if (process.platform !== "darwin") return;
      const production = yield* acquireScopedLease(NodePath.join(home, "userdata"));
      const development = yield* acquireScopedLease(NodePath.join(home, "dev"));

      assert.notEqual(production.endpoint, development.endpoint);
    }),
  ).pipe(Effect.ensuring(cleanup));
});

it.effect("fails before the server can construct persistence or listen", () => {
  const home = makeTemporaryDirectory();
  return Effect.scoped(
    Effect.gen(function* () {
      // oxlint-disable-next-line t3code/no-global-process-runtime -- The lease is intentionally Darwin-only.
      if (process.platform !== "darwin") return;
      const config = yield* ServerConfig.ServerConfig;
      yield* acquireScopedLease(config.stateDir);
      const error = yield* runServer.pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeCrypto.layer,
            Layer.mock(DesktopBrowserChannel.DesktopBrowserChannel)({
              available: false,
              isShown: () => false,
              isRecording: () => false,
              loadFailure: () => undefined,
              isPresented: () => false,
              isRendering: () => false,
            }),
          ),
        ),
        Effect.flip,
      );

      assert.instanceOf(error, ServerOwnerLeaseHeldError);
      assert.isFalse(NodeFS.existsSync(config.dbPath));
    }),
  ).pipe(
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), home).pipe(Layer.provideMerge(NodeServices.layer)),
    ),
    Effect.ensuring(cleanup),
  );
});

it.effect("fails closed instead of following a Darwin lock-path symlink", () => {
  const home = makeTemporaryDirectory();
  return Effect.gen(function* () {
    // oxlint-disable-next-line t3code/no-global-process-runtime -- O_NOFOLLOW is Darwin-specific.
    if (process.platform !== "darwin") return;
    const target = NodePath.join(home, "must-not-change");
    NodeFS.writeFileSync(target, "safe");
    NodeFS.symlinkSync(target, getServerOwnerLeaseLockPath(home));

    const error = yield* acquireServerOwnerLease(home).pipe(Effect.flip);

    assert.instanceOf(error, ServerOwnerLeaseUnavailableError);
    assert.equal(NodeFS.readFileSync(target, "utf8"), "safe");
  }).pipe(Effect.ensuring(cleanup));
});

it.effect("fails closed when the Darwin lock path is not a regular file", () => {
  const home = makeTemporaryDirectory();
  return Effect.gen(function* () {
    // oxlint-disable-next-line t3code/no-global-process-runtime -- O_EXLOCK is Darwin-specific.
    if (process.platform !== "darwin") return;
    NodeFS.mkdirSync(getServerOwnerLeaseLockPath(home));

    const error = yield* acquireServerOwnerLease(home).pipe(Effect.flip);

    assert.instanceOf(error, ServerOwnerLeaseUnavailableError);
  }).pipe(Effect.ensuring(cleanup));
});

it.effect("reclaims the lease after its owner crashes", () => {
  const home = makeTemporaryDirectory();
  return Effect.scoped(
    Effect.gen(function* () {
      // oxlint-disable-next-line t3code/no-global-process-runtime -- O_EXLOCK is Darwin-specific.
      if (process.platform !== "darwin") return;
      const holder = yield* acquireScopedChild(
        spawnDarwinLockOwner(getServerOwnerLeaseLockPath(home)),
      );

      // This is the exact child spawned above, not a process located by pattern.
      holder.kill("SIGKILL");
      yield* waitForChildExit(holder);

      yield* acquireScopedLease(home);
    }),
  ).pipe(Effect.ensuring(cleanup));
});
