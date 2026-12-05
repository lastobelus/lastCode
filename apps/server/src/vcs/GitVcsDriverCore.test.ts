// @effect-diagnostics nodeBuiltinImport:off - The concurrent Git fixture runs synchronously while the index lock is held.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, it, describe } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import {
  isNonRepositoryGitStderr,
  makeGitVcsDriverCore,
  windowsLongPathConfigEnv,
} from "./GitVcsDriverCore.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import { gitConfigEnv, unsetInheritedRepositoryEnv } from "./VcsProcess.ts";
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

describe("isNonRepositoryGitStderr", () => {
  it.each([
    "fatal: not a git repository (or any of the parent directories): .git",
    "fatal: not a git repository: /missing-git-directory",
    // Git 2.56+ wording for a `.git` gitfile that points at a missing directory.
    "fatal: gitfile does not point to a valid repository: /tmp/worktrees/feature/.git",
    "FATAL: GITFILE DOES NOT POINT TO A VALID REPOSITORY: /tmp/x/.git",
  ])("classifies %j as a non-repository", (stderr) => {
    assert.isTrue(isNonRepositoryGitStderr(stderr));
  });

  it.each([
    "",
    "fatal: ambiguous argument 'HEAD': unknown revision or path not in the working tree.",
    "fatal: Unable to create '/repo/.git/index.lock': File exists.",
    "fatal: invalid gitfile format: /repo/.git",
  ])("does not classify %j as a non-repository", (stderr) => {
    assert.isFalse(isNonRepositoryGitStderr(stderr));
  });
});

it.effect("runs background Git in its own lane so user commands never queue behind it", () =>
  Effect.gen(function* () {
    const gate = yield* Deferred.make<void>();
    const starts = yield* Queue.unbounded<string>();
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        yield* Queue.offer(
          starts,
          ChildProcess.isStandardCommand(command) ? String(command.args[0]) : "",
        );
        return ChildProcessSpawner.makeHandle({
          ...makeSuccessfulHandle("ok"),
          exitCode: Deferred.await(gate).pipe(Effect.as(ChildProcessSpawner.ExitCode(0))),
        });
      }),
    );
    const driver = yield* makeGitVcsDriverCore().pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provide(layerServerConfig),
    );
    const run = (args: ReadonlyArray<string>) =>
      driver.execute({ operation: "test.gitLane", cwd: "/repo", args: [...args] });
    const background = yield* Effect.forEach(
      Array.from({ length: 12 }),
      () => run(["background"]),
      {
        concurrency: "unbounded",
      },
    ).pipe(Effect.provideService(GitVcsDriver.BackgroundGitWork, true), Effect.forkChild);
    const backgroundStarts = yield* Queue.takeN(starts, 2);
    const foreground = yield* Effect.forEach(Array.from({ length: 4 }), () => run(["foreground"]), {
      concurrency: "unbounded",
    }).pipe(Effect.forkChild);

    const foregroundStarts = yield* Queue.takeN(starts, 4);
    assert.deepStrictEqual([...backgroundStarts, ...foregroundStarts].toSorted(), [
      "background",
      "background",
      "foreground",
      "foreground",
      "foreground",
      "foreground",
    ]);
    yield* TestClock.adjust("2 seconds");
    assert.equal(yield* Queue.size(starts), 0);
    yield* Deferred.succeed(gate, undefined);
    assert.equal((yield* Fiber.join(background)).length, 12);
    assert.equal((yield* Fiber.join(foreground)).length, 4);
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

describe("Git output collection", () => {
  // Git writes in arbitrary chunk sizes; one byte per chunk splits every
  // multibyte character across reads.
  const byteChunks = (text: string) =>
    Stream.fromIterable(Array.from(new TextEncoder().encode(text), (byte) => Uint8Array.of(byte)));
  const makeDriver = (output: { stdout?: string; stderr?: string }) =>
    makeGitVcsDriverCore().pipe(
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() =>
          Effect.succeed(
            ChildProcessSpawner.makeHandle({
              ...makeSuccessfulHandle(""),
              stdout: byteChunks(output.stdout ?? ""),
              stderr: byteChunks(output.stderr ?? ""),
            }),
          ),
        ),
      ),
    );

  it.effect("returns the same split UTF-8 and NUL output with and without line callbacks", () =>
    Effect.gen(function* () {
      const stdout = "a\\b\0雪\nlast ";
      const stderr = "Receiving é\r\nUpdating 雪\rdone";
      const driver = yield* makeDriver({ stdout, stderr });
      const input = { operation: "test.chunkedGitOutput", cwd: "/repo", args: ["status"] };
      const expected = {
        exitCode: 0,
        stdout,
        stderr,
        stdoutTruncated: false,
        stderrTruncated: false,
      };

      assert.deepEqual(yield* driver.execute(input), expected);

      const stdoutLines: string[] = [];
      const stderrLines: string[] = [];
      const withCallbacks = yield* driver.execute({
        ...input,
        progress: {
          onStdoutLine: (line) => Effect.sync(() => void stdoutLines.push(line)),
          onStderrLine: (line) => Effect.sync(() => void stderrLines.push(line)),
        },
      });
      assert.deepEqual(withCallbacks, expected);
      assert.deepEqual(stdoutLines, ["a\\b\0雪", "last "]);
      assert.deepEqual(stderrLines, ["Receiving é", "Updating 雪", "done"]);
    }).pipe(
      Effect.provide(
        layerServerConfig.pipe(
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
  );

  it.effect("caps output without line callbacks", () =>
    Effect.gen(function* () {
      const driver = yield* makeDriver({ stderr: "é雪\rdone" });
      const input = {
        operation: "test.cappedGitOutput",
        cwd: "/repo",
        args: ["status"],
        maxOutputBytes: 3,
      };

      const truncated = yield* driver.execute({ ...input, appendTruncationMarker: true });
      assert.equal(truncated.stderr, "é\uFFFD");
      assert.isTrue(truncated.stderrTruncated);

      const error = yield* driver.execute(input).pipe(Effect.flip);
      assert.equal(error.outputLength, 4);
      assert.include(error.detail, "exceeded 3 bytes");
    }).pipe(
      Effect.provide(
        layerServerConfig.pipe(
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
  );
});

// Each concurrent Git command runs right after the driver command whose arguments include `after`.
const concurrentGitCommands = {
  add: {
    after: (head: string) => ["--cached", "--name-only", head],
    file: "format[1].txt",
    args: ["--literal-pathspecs", "add", "--", "format[1].txt"],
  },
  commit: {
    after: () => ["rev-list", "--parents", "-1"],
    file: "a.txt",
    args: [
      "-c",
      "core.hooksPath=.git/no-hooks",
      "commit",
      "--only",
      "-m",
      "Concurrent commit",
      "--",
      "a.txt",
    ],
  },
};

type PartialCommitOptions = {
  concurrent?: keyof typeof concurrentGitCommands;
  splitIndex?: boolean;
  truncate?: "committed" | "staged";
};

const installHook = Effect.fn("installHook")(function* (cwd: string, name: string, script: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* writeTextFile(cwd, `.git/hooks/${name}`, `#!/bin/sh\n${script}\n`);
  yield* fs.chmod(path.join(cwd, ".git/hooks", name), 0o755);
});

const enableSplitIndex = Effect.fn("enableSplitIndex")(function* (cwd: string) {
  yield* git(cwd, ["config", "core.splitIndex", "true"]);
  yield* git(cwd, ["config", "splitIndex.maxPercentChange", "0"]);
  yield* git(cwd, ["config", "splitIndex.sharedIndexExpire", "never"]);
});

// Leaves a.txt untracked for the partial commit and README.md staged with a newer working copy.
const makePartialCommitRepository = Effect.fn("makePartialCommitRepository")(function* (
  hooks: Record<string, string>,
  splitIndex: boolean,
) {
  const cwd = yield* makeTmpDir();
  yield* writeTextFile(cwd, "format[1].txt", "original\n");
  yield* initRepoWithCommit(cwd);
  yield* git(cwd, ["config", "core.hooksPath", ".git/hooks"]);
  if (splitIndex) yield* enableSplitIndex(cwd);
  const head = yield* git(cwd, ["rev-parse", "HEAD"]);
  for (const [name, script] of Object.entries(hooks)) yield* installHook(cwd, name, script);
  yield* writeTextFile(cwd, "a.txt", "a\n");
  yield* writeTextFile(cwd, "README.md", "saved in the index\n");
  yield* git(cwd, ["add", "README.md"]);
  yield* writeTextFile(cwd, "README.md", "working copy\n");
  return { cwd, head };
});

type CommandArgs = ChildProcess.StandardCommand["args"];

const listsPaths = (args: CommandArgs, truncate: "committed" | "staged") =>
  args.includes("--name-only") &&
  args.includes("-z") &&
  args.includes("--cached") === (truncate === "staged");

// Padding one byte past the driver's output cap truncates the path list that follows it.
const padStdoutPastCap = (handle: ChildProcessSpawner.ChildProcessHandle) =>
  ChildProcessSpawner.makeHandle({
    ...handle,
    stdout: Stream.concat(
      Stream.make(new Uint8Array(16 * 1024 * 1024 + 1).fill(0x20)),
      handle.stdout,
    ),
  });

// Disturbs the driver's own Git commands: truncates a path list, or runs Git concurrently.
const makeInterferingSpawner = Effect.fn("makeInterferingSpawner")(function* (
  repository: { cwd: string; head: string },
  { concurrent, truncate }: PartialCommitOptions,
  concurrentExit: Ref.Ref<number | null>,
) {
  const { cwd, head } = repository;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const env = { ...process.env, ...unsetInheritedRepositoryEnv(process.env, platform) };
  const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
  const runConcurrentGit = ({ file, args }: { file: string; args: ReadonlyArray<string> }) =>
    Effect.gen(function* () {
      yield* fs.writeFileString(path.join(cwd, file), "concurrent edit\n");
      yield* Ref.set(concurrentExit, NodeChildProcess.spawnSync("git", args, { cwd, env }).status);
    }).pipe(Effect.orDie);
  const interfere = (args: CommandArgs, handle: ChildProcessSpawner.ChildProcessHandle) => {
    if (truncate && listsPaths(args, truncate)) return padStdoutPastCap(handle);
    if (!concurrent) return handle;
    const concurrentGit = concurrentGitCommands[concurrent];
    if (!concurrentGit.after(head).every((arg) => args.includes(arg))) return handle;
    return ChildProcessSpawner.makeHandle({
      ...handle,
      exitCode: handle.exitCode.pipe(Effect.tap(() => runConcurrentGit(concurrentGit))),
    });
  };
  return ChildProcessSpawner.make((command) =>
    delegate
      .spawn(command)
      .pipe(
        Effect.map((handle) =>
          ChildProcess.isStandardCommand(command) ? interfere(command.args, handle) : handle,
        ),
      ),
  );
});

const commitWithHooks = Effect.fn("commitWithHooks")(function* (
  hooks: Record<string, string>,
  options: PartialCommitOptions = {},
) {
  const { cwd, head } = yield* makePartialCommitRepository(hooks, options.splitIndex ?? false);
  const events: string[] = [];
  const concurrentExit = yield* Ref.make<number | null>(null);
  const spawner = yield* makeInterferingSpawner({ cwd, head }, options, concurrentExit);
  const driver = yield* makeGitVcsDriverCore().pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Effect.provide(layerServerConfig),
  );
  const result = yield* driver
    .commit(cwd, "Add a", "", {
      stage: { filePaths: ["a.txt"] },
      progress: {
        onHookStarted: (hookName) => Effect.sync(() => void events.push(`start ${hookName}`)),
        onHookFinished: ({ hookName, exitCode }) =>
          Effect.sync(() => void events.push(`finish ${hookName} ${exitCode}`)),
      },
    })
    .pipe(Effect.result);
  return {
    cwd,
    head,
    events,
    committed: Result.isSuccess(result),
    indexSyncFailed: Result.isSuccess(result) && result.success.indexSyncFailed,
    concurrentExit: yield* Ref.get(concurrentExit),
  };
});

describe("partial commit index synchronization", () => {
  it.layer(layerTest)((it) => {
    const formatExcludedFiles =
      "echo formatted > 'format[1].txt'\necho formatted > README.md\ngit --literal-pathspecs add -- 'format[1].txt' README.md";

    it.effect.each(["committed", "staged"] as const)(
      "reports incomplete index sync when the %s path list is truncated",
      (truncate) =>
        Effect.gen(function* () {
          const { cwd, committed, indexSyncFailed } = yield* commitWithHooks(
            { "pre-commit": formatExcludedFiles },
            { truncate },
          );
          assert.isTrue(committed);
          assert.isTrue(indexSyncFailed);
          assert.equal(yield* git(cwd, ["show", "HEAD:format[1].txt"]), "formatted");
          assert.equal(yield* git(cwd, ["show", ":format[1].txt"]), "original");
          assert.equal(yield* git(cwd, ["show", ":README.md"]), "saved in the index");
        }),
    );

    it.effect("keeps the real split-index base through scratch reconciliation", () =>
      Effect.gen(function* () {
        const { cwd, committed } = yield* commitWithHooks(
          {
            "pre-commit": formatExcludedFiles,
            "post-commit":
              "git rev-parse --shared-index-path > .git/original-index-base\ngit config splitIndex.sharedIndexExpire now",
          },
          { splitIndex: true },
        );
        assert.isTrue(committed);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const base = (yield* fs.readFileString(path.join(cwd, ".git/original-index-base"))).trim();
        assert.isNotEmpty(base);
        assert.isTrue(yield* fs.exists(path.resolve(cwd, base)));
        assert.equal(yield* git(cwd, ["show", ":format[1].txt"]), "formatted");
        assert.equal(yield* git(cwd, ["show", ":README.md"]), "saved in the index");
      }),
    );

    it.effect("holds the index lock while synchronizing hook edits from a partial commit", () =>
      Effect.gen(function* () {
        const { cwd, committed, concurrentExit } = yield* commitWithHooks(
          { "pre-commit": formatExcludedFiles },
          { concurrent: "add" },
        );
        assert.isTrue(committed);
        assert.equal(concurrentExit, 128);
        assert.equal(yield* git(cwd, ["show", ":format[1].txt"]), "formatted");
        assert.equal(yield* git(cwd, ["show", ":README.md"]), "saved in the index");
        yield* git(cwd, ["--literal-pathspecs", "add", "--", "format[1].txt"]);
        assert.equal(yield* git(cwd, ["show", ":format[1].txt"]), "concurrent edit");
      }),
    );

    it.effect("syncs the selected index against the latest HEAD after a concurrent commit", () =>
      Effect.gen(function* () {
        const { cwd, committed, concurrentExit } = yield* commitWithHooks(
          { "pre-commit": formatExcludedFiles },
          { concurrent: "commit" },
        );
        assert.isTrue(committed);
        assert.equal(concurrentExit, 0);
        assert.equal(yield* git(cwd, ["show", "HEAD:a.txt"]), "concurrent edit");
        assert.equal(yield* git(cwd, ["show", ":a.txt"]), "concurrent edit");
        assert.equal(yield* git(cwd, ["show", ":format[1].txt"]), "formatted");
        assert.equal(yield* git(cwd, ["show", ":README.md"]), "saved in the index");
      }),
    );

    it.effect("uses the partial commit's own parent when a hook moves HEAD", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["config", "core.hooksPath", ".git/hooks"]);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* writeTextFile(cwd, "README.md", "saved in the index\n");
        yield* git(cwd, ["add", "README.md"]);
        const savedTree = yield* git(cwd, ["write-tree"]);
        const otherParent = yield* git(cwd, [
          "commit-tree",
          savedTree,
          "-p",
          "HEAD",
          "-m",
          "Other parent",
        ]);
        yield* writeTextFile(cwd, "README.md", "other commit\n");
        yield* git(cwd, ["add", "README.md"]);
        const otherTree = yield* git(cwd, ["write-tree"]);
        const otherHead = yield* git(cwd, [
          "commit-tree",
          otherTree,
          "-p",
          otherParent,
          "-m",
          "Other commit",
        ]);
        yield* git(cwd, ["reset", "--quiet", otherParent, "--", "README.md"]);
        yield* writeTextFile(cwd, "a.txt", "selected\n");
        yield* installHook(cwd, "post-commit", `git update-ref HEAD ${otherHead}`);

        const { commitSha } = yield* driver.commit(cwd, "Add a", "", {
          stage: { filePaths: ["a.txt"] },
        });

        assert.equal(yield* git(cwd, ["rev-parse", "--verify", "HEAD"]), otherHead);
        assert.equal(yield* git(cwd, ["show", ":README.md"]), "saved in the index");
        assert.equal(yield* git(cwd, ["show", `${commitSha}:a.txt`]), "selected");
      }),
    );

    it.effect("reports each hook's exit code and preserves staged edits after formatting", () =>
      Effect.gen(function* () {
        // The pre-commit hook runs git, whose own children reuse child_id 0 in the shared trace.
        const { cwd, events, committed } = yield* commitWithHooks({
          "pre-commit": `git -c alias.noop='!false' noop\n${formatExcludedFiles}`,
          "commit-msg": "exit 0",
        });
        assert.isTrue(committed);
        assert.deepEqual(events, [
          "start pre-commit",
          "finish pre-commit 0",
          "start commit-msg",
          "finish commit-msg 0",
        ]);
        assert.equal(yield* git(cwd, ["show", "HEAD:format[1].txt"]), "formatted");
        assert.equal(yield* git(cwd, ["show", ":format[1].txt"]), "formatted");
        assert.equal(yield* git(cwd, ["show", "HEAD:README.md"]), "formatted");
        assert.equal(yield* git(cwd, ["show", ":README.md"]), "saved in the index");
      }),
    );

    it.effect("reports hook exits and preserves the index when commit-msg rejects a commit", () =>
      Effect.gen(function* () {
        const { cwd, head, events, committed } = yield* commitWithHooks({
          "pre-commit": formatExcludedFiles,
          "commit-msg": "exit 3",
        });
        assert.isFalse(committed);
        assert.deepEqual(events, [
          "start pre-commit",
          "finish pre-commit 0",
          "start commit-msg",
          "finish commit-msg 3",
        ]);
        assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), head);
        assert.equal(yield* git(cwd, ["show", ":format[1].txt"]), "original");
        assert.equal(yield* git(cwd, ["show", ":README.md"]), "saved in the index");
      }),
    );
  });
});

describe("Windows long path configuration", () => {
  const readGitConfig = Effect.fn("readGitConfig")(function* (
    platform: NodeJS.Platform,
    key: string,
  ) {
    const layer = GitVcsDriver.layer.pipe(
      Layer.provide(layerServerConfig),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      Layer.provide(Layer.succeed(HostProcess.Platform, platform)),
    );
    return yield* Effect.gen(function* () {
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const cwd = yield* makeTmpDir("git-longpath-test-");
      const result = yield* driver.execute({
        operation: "GitVcsDriverTest.readGitConfig",
        cwd,
        args: ["config", "--get", key],
        env: {
          GIT_CONFIG_COUNT: "2",
          GIT_CONFIG_KEY_0: "user.name",
          GIT_CONFIG_VALUE_0: "inherited-name",
          GIT_CONFIG_KEY_1: "core.longpaths",
          GIT_CONFIG_VALUE_1: "false",
          GIT_CONFIG_KEY_2: "user.name",
          GIT_CONFIG_VALUE_2: "outside-count",
        },
      });
      return result.stdout.trim();
    }).pipe(Effect.provide(layer), Effect.scoped);
  });

  it.effect("enables long paths for every Git command on Windows", () =>
    Effect.gen(function* () {
      assert.equal(yield* readGitConfig("win32", "core.longpaths"), "true");
      assert.equal(yield* readGitConfig("win32", "user.name"), "inherited-name");
    }),
  );

  it("extends the per-command count when inherited and per-command casings differ", () => {
    assert.deepStrictEqual(
      windowsLongPathConfigEnv("win32", { GIT_CONFIG_COUNT: "0", git_config_count: "1" }),
      {
        GIT_CONFIG_COUNT: "2",
        git_config_count: "2",
        GIT_CONFIG_KEY_1: "core.longpaths",
        GIT_CONFIG_VALUE_1: "true",
      },
    );
  });

  it("reads only the exact count name outside Windows", () => {
    assert.deepStrictEqual(
      gitConfigEnv({ git_config_count: "3" }, "safe.bareRepository", "explicit", "linux"),
      {
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "safe.bareRepository",
        GIT_CONFIG_VALUE_0: "explicit",
      },
    );
  });

  it("appends after inherited entries, parsing the count as Git does", () => {
    for (const [count, next] of [
      [undefined, 0],
      ["", 0],
      ["0", 0],
      ["-0", 0],
      ["2", 2],
      [" 2", 2],
      ["+2", 2],
      ["02", 2],
    ] as const) {
      assert.deepStrictEqual(
        windowsLongPathConfigEnv("win32", count === undefined ? {} : { GIT_CONFIG_COUNT: count }),
        {
          GIT_CONFIG_COUNT: String(next + 1),
          [`GIT_CONFIG_KEY_${next}`]: "core.longpaths",
          [`GIT_CONFIG_VALUE_${next}`]: "true",
        },
        `GIT_CONFIG_COUNT=${JSON.stringify(count)}`,
      );
    }
  });

  // regression: #14917 Windows worktrees with long paths failed or stranded
  it("leaves a count Git would reject for Git to report", () => {
    for (const count of ["nope", "2x", "-1", "1.5", "  ", "1 "]) {
      assert.deepStrictEqual(
        windowsLongPathConfigEnv("win32", { GIT_CONFIG_COUNT: count }),
        {},
        `GIT_CONFIG_COUNT=${JSON.stringify(count)}`,
      );
    }
  });
});

it.layer(layerTest)("GitVcsDriver core integration", (it) => {
  // regression: #26577 a timed-out git that outlives its timeout holds a process permit
  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "kills a timed-out git command that ignores SIGTERM",
    () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const pathService = yield* Path.Path;
        const fileSystem = yield* FileSystem.FileSystem;
        const markerPath = pathService.join(yield* makeTmpDir(), "outlived-timeout");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const trapped = yield* Deferred.make<void>();

        const command = yield* driver
          .execute({
            operation: "GitVcsDriver.test.ignoresSigterm",
            cwd,
            args: [
              "-c",
              `alias.hang=!trap '' TERM; echo trapped; sleep 3; touch '${markerPath}'`,
              "hang",
            ],
            progress: {
              onStdoutLine: (line) =>
                line === "trapped" ? Deferred.succeed(trapped, undefined) : Effect.void,
            },
          })
          .pipe(Effect.forkChild);
        yield* Deferred.await(trapped);
        // The driver's timeout ends a command the same way: by interrupting it.
        yield* Fiber.interrupt(command);

        assert.isFalse(
          yield* fileSystem.exists(markerPath),
          "the timed-out git command kept running until it finished on its own",
        );
      }),
  );
});
