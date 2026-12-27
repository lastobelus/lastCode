import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { PartialOutputSink } from "./check-changed-output.ts";
import { probeCheckpointCiEnvironment } from "./lib/lastcode-checkpoint-ci-runtime.ts";
import { fullCiWorkspaceTestArgs, isolatedCiGitConfig } from "./lib/lastcode-ci-workspace-test.ts";
import { runCiProcess } from "./lib/lastcode-ci-process.ts";

const webBrowserTest = /^apps\/web\/src\/.+\.browser\.test\.tsx?$/u;
// This fixture calls host tooling if a stub is missing, even in a clean replay.
const sshDeviceTest = "apps/server/src/device/sshDeviceScript.test.ts";
const serverRoot = "apps/server/";
const serverTest = /\.(?:test|spec|story)\.[cm]?[jt]sx?$/u;
const serverModule = /\.[cm]?[jt]sx?$/u;
const importerTestLimit = 80;

export const checkpointRecoveryStepTimeoutSeconds = 2_400;

export const checkpointReplayTestScope = Effect.fn("checkChanged.checkpointReplayTestScope")(
  function* <E, R>(
    git: (args: ReadonlyArray<string>) => Effect.Effect<Buffer, E, R>,
    baseline: string,
    onto: string,
    repairFiles: ReadonlyArray<string>,
  ) {
    const common = (yield* git(["merge-base", baseline, onto])).toString().trim();
    const changedSinceCommon = (head: string) =>
      git(["diff", "--name-only", "--no-renames", "-z", common, head, "--"]).pipe(
        Effect.map((stdout) => new Set(stdout.toString().split("\0").filter(Boolean))),
      );
    const [upstream, fork] = yield* Effect.all(
      [changedSinceCommon(onto), changedSinceCommon(baseline)],
      { concurrency: 2 },
    );
    const repairs = new Set(repairFiles);
    const overlap = [...upstream].filter((file) => fork.has(file));
    const upstreamBrowserTests = [...upstream].filter((file) => webBrowserTest.test(file));
    return {
      paths: [...new Set([...repairFiles, ...overlap, ...upstreamBrowserTests, sshDeviceTest])],
      // Keep the extra run bounded even when a shared source has many suites nearby.
      includesNeighbor: (source: string, test: string) =>
        repairs.has(source) || upstream.has(test) || fork.has(test),
    };
  },
);

export const checkpointServerImporterTests = Effect.fn(
  "checkChanged.checkpointServerImporterTests",
)(function* <E, R>(
  root: string,
  git: (args: ReadonlyArray<string>) => Effect.Effect<Buffer, E, R>,
  baseline: string,
  onto: string,
  head: string,
  selected: ReadonlySet<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const gitPaths = (args: ReadonlyArray<string>) =>
    git(args).pipe(Effect.map((stdout) => stdout.toString().split("\0").filter(Boolean)));
  const diff = (from: string) =>
    gitPaths(["diff", "--name-only", "--no-renames", "-z", from, head, "--", serverRoot]);
  const changed = new Set(
    (yield* diff(baseline)).filter((file) => serverModule.test(file) && !serverTest.test(file)),
  );
  const carried = new Set(
    (yield* diff(onto)).filter((file) => serverTest.test(file) && !selected.has(file)),
  );
  if (changed.size === 0 || carried.size === 0) return { tests: [], eligible: 0 };

  const { default: ts } = yield* Effect.promise(() => import("typescript-legacy"));
  const testFiles = (yield* gitPaths([
    "ls-tree",
    "-r",
    "--name-only",
    "-z",
    head,
    "--",
    serverRoot,
  ])).filter((file) => serverTest.test(file));
  const importerCounts = new Map<string, number>();
  const candidates: Array<{ file: string; dependencies: ReadonlySet<string> }> = [];
  for (const file of testFiles) {
    const source = yield* fs.readFileString(path.join(root, file));
    const directory = path.dirname(file);
    const dependencies = new Set<string>();
    for (const { fileName } of ts.preProcessFile(source, true).importedFiles) {
      if (!fileName.startsWith("./") && !fileName.startsWith("../")) continue;
      const dependency = path.join(directory, fileName);
      if (changed.has(dependency)) dependencies.add(dependency);
    }
    for (const dependency of dependencies) {
      importerCounts.set(dependency, (importerCounts.get(dependency) ?? 0) + 1);
    }
    if (dependencies.size > 0 && carried.has(file)) candidates.push({ file, dependencies });
  }

  // A change to shared wiring can match most of the suite. Prefer tests that
  // import changed modules with fewer test importers, and bound the extra run.
  const tests = candidates
    .map(({ file, dependencies }) => ({
      file,
      fanout: Math.min(
        ...Array.from(dependencies, (dependency) => importerCounts.get(dependency)!),
      ),
    }))
    .sort((a, b) => a.fanout - b.fanout)
    .slice(0, importerTestLimit)
    .map(({ file }) => file);
  return { tests, eligible: candidates.length };
});

export const checkpointRecoveryTestBatches = Effect.fn(
  "checkChanged.checkpointRecoveryTestBatches",
)(function* (checkout: string, files: ReadonlyArray<string>) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const workspaces = [
    {
      root: "scripts/",
      name: "@t3tools/scripts",
      canary: "lastcode-main-write-lock.test.ts",
      testName: "reports primary and retained-lock failures after",
    },
    {
      root: "packages/shared/",
      name: "@t3tools/shared",
      canary: "src/worktreeSuspension.test.ts",
      testName: "round-trips a complete native scratch folder",
    },
  ];
  const tasks: Array<{ name: string; args: ReadonlyArray<string> }> = [];
  for (const { root, name, canary, testName } of workspaces) {
    const matches = files
      .filter((file) => file.startsWith(root))
      .map((file) => file.slice(root.length));
    const args = fullCiWorkspaceTestArgs(name);
    if (matches.length > 0) {
      tasks.push({ name: `test ${name} (${matches.length} files)`, args: [...args, ...matches] });
    }
    if (!matches.includes(canary) && (yield* fs.exists(path.join(checkout, root, canary)))) {
      tasks.push({ name: `test ${name} runtime`, args: [...args, canary, "-t", testName] });
    }
  }
  const remaining = files.filter((file) => !workspaces.some(({ root }) => file.startsWith(root)));
  return { tasks, remaining };
});

export const checkpointRecoveryTestEnvironment = Effect.fn(
  "checkChanged.checkpointRecoveryTestEnvironment",
)(function* (cwd: string, serviceNode: string, toolingManifest: string) {
  const source = yield* HostProcess.Environment;
  return yield* Effect.try({
    try: () => probeCheckpointCiEnvironment(cwd, serviceNode, toolingManifest, source),
    catch: (error) => (error instanceof Error ? error.message : String(error)),
  });
});

export const runCheckpointMigrationPreflight = Effect.fn(
  "checkChanged.runCheckpointMigrationPreflight",
)(function* <E, R>(
  git: (args: ReadonlyArray<string>) => Effect.Effect<Buffer, E, R>,
  checkout: string,
  tooling: string,
  candidate: string,
  upstream: string,
  installableTag: string,
  env: NodeJS.ProcessEnv,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // Publication loads these scripts from the pinned tooling, which may differ from the replay.
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "lastcode-migration-tooling-" });
  const archive = path.join(directory, "tooling.tar");
  yield* git(["archive", "--output", archive, tooling, "--", "package.json", "scripts"]);
  const extract = yield* runCheckpointRecoveryTests(directory, "tar", ["-xf", archive], env);
  if (!extract.ok) return extract;
  const entry = path.join(directory, "scripts/lastcode-checkpoint-migration-preflight.ts");
  if (!(yield* fs.exists(entry))) {
    return {
      ok: false,
      output: `Publication tooling ${tooling} predates migration preflight. Use a service source commit that includes it.`,
    };
  }
  return yield* runCheckpointServiceTests(
    checkout,
    "node",
    [entry, candidate, upstream, installableTag, tooling],
    env,
  );
});

export const runCheckpointServiceTests = Effect.fn("checkChanged.runCheckpointServiceTests")(
  function* (cwd: string, command: string, args: ReadonlyArray<string>, env: NodeJS.ProcessEnv) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "lastcode-preflight-" });
    const gitConfig = path.join(directory, "gitconfig");
    yield* fs.writeFileString(gitConfig, isolatedCiGitConfig);
    return yield* runCheckpointRecoveryTests(cwd, command, args, {
      ...env,
      GIT_CONFIG_GLOBAL: gitConfig,
      GIT_CONFIG_NOSYSTEM: "1",
      NODE_COMPILE_CACHE: path.join(directory, "node-compile-cache"),
    });
  },
);

export const runCheckpointRecoveryTests = Effect.fn("checkChanged.runCheckpointRecoveryTests")(
  function* (cwd: string, command: string, args: ReadonlyArray<string>, env: NodeJS.ProcessEnv) {
    const append = yield* PartialOutputSink;
    return yield* Effect.callback<{ ok: boolean; output: string }>((resume, signal) => {
      const chunks: Array<string> = [];
      const run = runCiProcess({
        cwd,
        command,
        args,
        env,
        signal,
        onOutput: (chunk) => {
          chunks.push(chunk);
          append?.(chunk);
        },
      }).then(
        () => resume(Effect.succeed({ ok: true, output: chunks.join("") })),
        (error: unknown) =>
          resume(
            Effect.succeed({
              ok: false,
              output: `${chunks.join("")}\n${error instanceof Error ? error.message : String(error)}\n`,
            }),
          ),
      );
      // Keep the step's budget until the guard has finished cleaning up on timeout.
      return Effect.promise(() => run);
    });
  },
);
