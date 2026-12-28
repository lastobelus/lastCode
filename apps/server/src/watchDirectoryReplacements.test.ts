import * as NodeServices from "@effect/platform-node/NodeServices";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import {
  DirectoryWatchBackend,
  watchDirectoryEntry,
  watchDirectoryPath,
} from "./watchDirectoryReplacements.ts";

// Watches open silently and report only what a test sends, as a macOS watch can stay
// silent before it is armed.
const makeSilentWatchBackend = (options?: {
  readonly links?: ReadonlyMap<string, string>;
  readonly missing?: ReadonlySet<string>;
  readonly inodes?: ReadonlyMap<string, bigint>;
}) => {
  const defaultBackend = DirectoryWatchBackend.defaultValue();
  const listeners = new Map<string, (event: string, filename: string | null) => void>();
  const backend = {
    watch: (directory: string, listener: (event: string, filename: string | null) => void) => {
      listeners.set(directory, listener);
      return {
        on: () => undefined,
        close: () => {
          if (listeners.get(directory) === listener) listeners.delete(directory);
        },
      };
    },
    statIdentity: (file: string) => {
      const inode = options?.inodes?.get(file);
      return inode !== undefined
        ? Effect.succeed(`0:${inode}:0`)
        : defaultBackend.statIdentity(file);
    },
    realPath: (file: string) => {
      if (options?.missing?.has(file)) {
        return Effect.fail(Object.assign(new Error(`ENOENT: ${file}`), { code: "ENOENT" }));
      }
      return Effect.succeed(options?.links?.get(file) ?? file);
    },
  };
  return { backend, listeners };
};

// Waits on upstream https://redirect.github.com/pingdotgg/t3code/pull/42170.
it.effect.each(["linked", "plain"] as const)(
  "backs off stopped watches for an unchanged %s directory",
  (kind) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const base = yield* fs.makeTempDirectoryScoped();
      const entry = path.join(base, "linked");
      const first = path.join(base, "first", "themes");
      const second = path.join(base, "second", "themes");
      yield* fs.makeDirectory(first, { recursive: true });
      yield* fs.makeDirectory(second, { recursive: true });
      if (kind === "linked" && !symlinksSupported) return;
      yield* kind === "linked" ? fs.symlink(first, entry) : fs.makeDirectory(entry);
      const firstIdentity = yield* fs.stat(first);
      const secondIdentity = yield* fs.stat(second);
      let identity = firstIdentity;
      const events = yield* Queue.unbounded<"probe" | "refresh">();
      const probe = Queue.offer(events, "probe").pipe(Effect.map(() => identity));

      // Only the periodic probe drives this test. Native changes have their own cases.
      const backend = {
        ...DirectoryWatchBackend.defaultValue(),
        watch: makeSilentWatchBackend().backend.watch,
      };
      // An ended child emits a final refresh, as it does when registration fails.
      yield* watchDirectoryPath(entry, Stream.succeed(undefined), Effect.succeed(false)).pipe(
        Stream.runForEach(() => Queue.offer(events, "refresh")),
        Effect.provideService(DirectoryWatchBackend, backend),
        Effect.provideService(
          FileSystem.FileSystem,
          FileSystem.FileSystem.of({
            ...fs,
            lstat: (file) => (kind === "plain" && file === entry ? probe : fs.lstat(file)),
            stat: (file) => (kind === "linked" && file === entry ? probe : fs.stat(file)),
          }),
        ),
        Effect.forkScoped,
      );
      assert.deepEqual(yield* Queue.takeN(events, 3), ["probe", "probe", "refresh"]);

      yield* TestClock.adjust("1 second");
      assert.deepEqual(yield* Queue.takeN(events, 3), ["probe", "probe", "refresh"]);

      yield* TestClock.adjust("1 second");
      assert.equal(yield* Queue.take(events), "probe");
      assert.equal(yield* Queue.size(events), 0);

      yield* TestClock.adjust("1 second");
      assert.deepEqual(yield* Queue.takeN(events, 3), ["probe", "probe", "refresh"]);

      identity = secondIdentity;
      yield* TestClock.adjust("1 second");
      assert.deepEqual(yield* Queue.takeN(events, 3), ["probe", "probe", "refresh"]);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each([
  { name: "another directory", folder: "elsewhere", linkedStat: "other" },
  { name: "a directory that is gone", folder: "gone", linkedStat: "missing" },
] as const)(
  "follows a directory replaced by a link to $name when its parent watch reports nothing",
  ({ folder, linkedStat }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const plain = yield* fs.stat(yield* fs.makeTempDirectoryScoped());
      const other = yield* fs.stat(yield* fs.makeTempDirectoryScoped());
      const root = path.resolve("/silent-watch", folder);
      const entry = path.join(root, "userdata", "themes");
      const target = path.join(root, folder, "themes");
      const owns = (file: string) =>
        file === root || file.startsWith(`${root}/`) || file.startsWith(`${root}\\`);
      const links = new Map<string, string>();
      const missing = new Set<string>();
      const inodes = new Map<string, bigint>();
      const { backend, listeners } = makeSilentWatchBackend({ links, missing, inodes });
      let linked = false;
      const acquisitions = yield* Queue.unbounded<void>();
      const fail = (method: string, _tag: "InvalidData" | "NotFound") =>
        Effect.fail(
          PlatformError.systemError({
            _tag,
            module: "FileSystem",
            method,
            pathOrDescriptor: entry,
          }),
        );

      yield* watchDirectoryPath(
        entry,
        Stream.fromEffect(Effect.asVoid(Queue.offer(acquisitions, undefined))).pipe(
          Stream.concat(Stream.never),
        ),
        Effect.succeed(false),
      ).pipe(
        Stream.runDrain,
        Effect.provideService(DirectoryWatchBackend, backend),
        Effect.provideService(
          FileSystem.FileSystem,
          FileSystem.FileSystem.of({
            ...fs,
            // The watcher reuses the effects it builds, so each run reads the fixture afresh.
            lstat: (file) =>
              file === entry
                ? Effect.sync(() => (linked ? { ...plain, type: "SymbolicLink" as const } : plain))
                : fs.lstat(file),
            readLink: (file) =>
              owns(file)
                ? Effect.suspend(() =>
                    file === entry && linked
                      ? Effect.succeed(target)
                      : fail("readLink", "InvalidData"),
                  )
                : fs.readLink(file),
            stat: (file) =>
              file !== entry
                ? fs.stat(file)
                : Effect.suspend(() =>
                    !linked
                      ? Effect.succeed(plain)
                      : linkedStat === "other"
                        ? Effect.succeed(other)
                        : fail("stat", "NotFound"),
                  ),
          }),
        ),
        Effect.forkScoped,
      );
      yield* Queue.take(acquisitions);

      // Replaced by a link with no parent event: only the next probe can see it.
      linked = true;
      links.set(entry, target);
      if (linkedStat === "missing") missing.add(entry);
      yield* TestClock.adjust("1 second");
      yield* Queue.take(acquisitions);
      assert.equal(yield* Queue.size(acquisitions), 0);

      // The link target's parent is watched now: replacing the target rearms its contents.
      const targetParent = listeners.get(path.dirname(target));
      assert.isDefined(targetParent);
      inodes.set(target, 1n);
      targetParent("rename", path.basename(target));
      yield* Queue.take(acquisitions);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each([
  { name: "a same-mode chmod", replace: false, expected: false },
  { name: "a replacement", replace: true, expected: true },
] as const)("reports a parent rename event for $name: $expected", ({ replace, expected }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped();
    const entry = path.join(root, "codex-home");
    yield* fs.makeDirectory(entry, { mode: 0o700 });
    const { backend, listeners } = makeSilentWatchBackend();
    const ready = yield* Deferred.make<void>();
    const checks = yield* Queue.unbounded<void>();
    const pull = yield* watchDirectoryEntry(entry, ready).pipe(
      Stream.provideService(DirectoryWatchBackend, {
        ...backend,
        statIdentity: (file) =>
          backend.statIdentity(file).pipe(Effect.tap(() => Queue.offer(checks, undefined))),
      }),
      Stream.toPull,
    );
    const next = yield* pull.pipe(Effect.timeoutOption("1 second"), Effect.forkScoped);
    yield* Deferred.await(ready);
    yield* Queue.take(checks);

    // Linux reports chmod on a directory as a "rename" of it in the parent watch.
    if (replace) {
      // Recreating in place can get back the same inode and birth time, so swap in a new directory.
      const replacement = path.join(root, "codex-home.next");
      yield* fs.makeDirectory(replacement, { mode: 0o700 });
      yield* fs.rename(entry, path.join(root, "codex-home.old"));
      yield* fs.rename(replacement, entry);
    } else {
      yield* fs.chmod(entry, 0o700);
    }
    const listener = listeners.get(root);
    assert.isDefined(listener);
    listener("rename", "codex-home");
    yield* Queue.take(checks);

    yield* TestClock.adjust("1 second");
    assert.equal(Option.isSome(yield* Fiber.join(next)), expected);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each([
  { name: "a named event during the first lookup", slowCheck: 1, filename: "codex-home" },
  { name: "an unnamed event during a later lookup", slowCheck: 2, filename: null },
])("reports $name and rechecks once after the burst", ({ slowCheck, filename }) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const root = path.resolve("/watch-burst");
    const { backend, listeners } = makeSilentWatchBackend();
    const ready = yield* Deferred.make<void>();
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    let checks = 0;
    const next = yield* watchDirectoryEntry(path.join(root, "codex-home"), ready).pipe(
      Stream.provideService(DirectoryWatchBackend, {
        ...backend,
        statIdentity: () =>
          Effect.gen(function* () {
            if (++checks === slowCheck) {
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(release);
            }
            return "same-directory";
          }),
      }),
      Stream.runHead,
      Effect.forkScoped,
    );
    if (slowCheck > 1) {
      yield* Deferred.await(ready);
      listeners.get(root)?.("change", "codex-home");
    }
    yield* Deferred.await(started);
    const notify = listeners.get(root);
    assert.isDefined(notify);
    notify("change", filename);
    for (let i = 0; i < 20; i++) notify("change", "codex-home");
    yield* Deferred.succeed(release, undefined);
    assert.isTrue(Option.isSome(yield* Fiber.join(next)));
    assert.equal(checks, slowCheck + 1);
  }).pipe(Effect.provide(NodeServices.layer)),
);
