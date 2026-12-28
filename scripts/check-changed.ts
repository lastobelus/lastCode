// oxlint-disable effecttsgo/node-builtin-import -- hashes inputs with node:crypto and sizes the budget with node:os.
// Runs CI's fast checks for this branch's changes: format of the
// changed files, knip, generated GraphQL operations, i18n catalogs, lint and type check of the
// affected packages and their dependents, the test files beside the changed files, and
// the cross-file checks those miss (MCP tool registration, React Compiler
// coverage of the changed client files).
// A dependency change also gets the unused-patch install check below. CI still
// runs the full test suites and the jobs listed in the summary.
//
//   vp run check:changed                  compare against the closest merge base with any remote main
//   vp run check:changed <ref>            compare against the merge base with <ref>
//   vp run check:changed --compact        only print failing/timed-out step output plus summary
//   vp run check:changed --format         format changed files before running checks (opt-in)
//   vp run check:changed --concurrency 1  run the steps one at a time
//
// Uncommitted and untracked files count. Affected packages come from
// .github/scripts/ci-changes.cjs, the same mapping CI uses to gate its jobs.
// The steps run side by side within a budget derived from the machine's cores
// and available memory, and each prints its output when it finishes. A step
// running past the timeout is killed with its process group and reported as
// TIMEOUT. A rerun on exactly the files of the last passing run prints that
// run's summary.
import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import { directoryCandidateNames } from "@t3tools/shared/directoryEntries";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { decide, readWorkspace } from "../.github/scripts/ci-changes.cjs";
import {
  checkpointRecoveryStepTimeoutSeconds,
  checkpointRecoveryTestBatches,
  checkpointRecoveryTestEnvironment,
  checkpointReplayTestScope,
  checkpointServerImporterTests,
  runCheckpointMigrationPreflight,
  runCheckpointRecoveryTests,
  runCheckpointServiceTests,
} from "./check-changed-checkpoint-recovery.ts";
import { vitePlusCommand } from "./check-changed-command.ts";
import { collectCheckOutput, preserveStepOutput } from "./check-changed-output.ts";
import { catalogOrderMergeBase, isTranslationCatalog } from "./lastcode-i18n-order.ts";
import { parseLastCodeInstallableTag } from "./lib/lastcode-installable-tag.ts";

const GiB = 1024 ** 3;

// A typecheck or test step can take several cores and gigabytes of memory, so
// allow one step per two cores and per 6 GiB of available memory.
export const defaultConcurrency = (cores: number, availableBytes: number) =>
  Math.max(1, Math.min(Math.floor(cores / 2), Math.floor(availableBytes / (6 * GiB))));

export type Outcome = "pass" | "FAIL" | "TIMEOUT";

// Matches ANSI CSI sequences so diagnostic detection works when FORCE_COLOR=1.
const ANSI_ESCAPE = /\u001b\[[0-9;]*m/g;
const PRIMARY_DIAGNOSTIC_LINE = /(?:^|\s)(?:FAIL\b|×\s|✕\s|✗\s|error\s+TS\d+:)/;
const FALLBACK_DIAGNOSTIC_LINE =
  /(?:^|\s)(?:Error:|AssertionError|SyntaxError|TypeError|ReferenceError|ERR_[A-Z0-9_]+|error:)/;

export const compactStepOutput = (output: string, maxLines = 40): string => {
  const raw = output.trimEnd().split(/\r?\n/);
  let first = 0;
  while (first < raw.length && raw[first]!.trim() === "") first += 1;
  const lines = raw.slice(first);
  if (lines.length <= maxLines) return lines.join("\n");
  let firstDiag = -1;
  for (let index = 0; index < lines.length; index++) {
    const rawLine = lines[index]!;
    const line = rawLine.includes("\u001b[") ? rawLine.replace(ANSI_ESCAPE, "") : rawLine;
    if (PRIMARY_DIAGNOSTIC_LINE.test(line)) {
      firstDiag = index;
      break;
    }
    if (firstDiag < 0 && FALLBACK_DIAGNOSTIC_LINE.test(line)) firstDiag = index;
  }
  if (firstDiag >= 0) {
    const start = Math.min(Math.max(0, firstDiag - 2), Math.max(0, lines.length - maxLines));
    const end = Math.min(lines.length, start + maxLines);
    const out: Array<string> = [];
    if (start > 0) out.push(`... (${start} earlier lines omitted)`);
    out.push(...lines.slice(start, end));
    if (end < lines.length) {
      out.push(
        `... (${lines.length - end} more lines omitted; rerun without --compact for full output)`,
      );
    }
    return out.join("\n");
  }
  const head = Math.floor(maxLines / 2);
  const tail = maxLines - head;
  return [
    ...lines.slice(0, head),
    `... (${lines.length - maxLines} lines omitted; rerun without --compact for full output)`,
    ...lines.slice(lines.length - tail),
  ].join("\n");
};

export interface Step<R> {
  readonly name: string;
  readonly run: Effect.Effect<
    { readonly ok: boolean; readonly output: string; readonly logPath?: string | null },
    never,
    R
  >;
  readonly onTimeout?: Effect.Effect<
    { readonly output: string; readonly logPath?: string | null },
    never,
    R
  >;
  // Budget slots the step holds: one per worker it runs in parallel.
  readonly weight?: number;
  // Vitest runs started together race to rebuild node_modules/.vitest-cache (ENOTEMPTY).
  readonly serial?: boolean;
}

// Interrupting a step at its timeout closes the scopes of the processes it
// spawned, which kills each one's process group.
export const runSteps = Effect.fn("checkChanged.runSteps")(function* <R>(
  steps: ReadonlyArray<Step<R>>,
  options: {
    readonly concurrency: number;
    readonly timeoutSeconds: number;
    readonly compact?: boolean;
  },
) {
  const budget = yield* Semaphore.make(options.concurrency);
  // Steps claim budget one at a time, in order: Semaphore lets a light request
  // take free slots ahead of a waiting heavier one, which would delay typecheck.
  const admission = yield* Semaphore.make(1);
  const serial = yield* Semaphore.make(1);
  return yield* Effect.forEach(
    steps,
    (step) => {
      const timed = Effect.gen(function* () {
        const started = yield* Clock.currentTimeMillis;
        const result = yield* Effect.timeoutOption(step.run, `${options.timeoutSeconds} seconds`);
        const seconds = ((yield* Clock.currentTimeMillis) - started) / 1000;
        const outcome: Outcome = Option.match(result, {
          onNone: () => "TIMEOUT",
          onSome: ({ ok }) => (ok ? "pass" : "FAIL"),
        });
        const time =
          outcome === "TIMEOUT"
            ? `killed after ${options.timeoutSeconds}s`
            : `${seconds.toFixed(1)}s`;
        const details = Option.isSome(result)
          ? result.value
          : step.onTimeout
            ? yield* step.onTimeout
            : undefined;
        if (!options.compact || outcome !== "pass") {
          yield* Console.log(`\n> vp ${step.name}  ${outcome}  ${time}`);
          const output = details?.output.trimEnd();
          if (output) {
            yield* Console.log(options.compact ? compactStepOutput(output) : output);
          }
        }
        return { name: step.name, outcome, time, logPath: details?.logPath };
      });
      const slots = Math.min(step.weight ?? 1, options.concurrency);
      const limited = Effect.acquireUseRelease(
        admission.withPermit(budget.take(slots)),
        () => timed,
        () => budget.release(slots),
      );
      return step.serial ? serial.withPermit(limited) : limited;
    },
    { concurrency: "unbounded" },
  );
});

const CacheEntry = Schema.fromJsonString(
  Schema.Struct({ key: Schema.String, summary: Schema.Array(Schema.String) }),
);
const decodeCacheEntry = Schema.decodeEffect(CacheEntry);
const encodeCacheEntry = Schema.encodeEffect(CacheEntry);

const collectBytes = (stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>) =>
  Stream.runCollect(stream).pipe(Effect.map((chunks) => Buffer.concat(chunks)));

// Fails on a nonzero exit: an empty file list from a broken index would
// otherwise pass as "no changes". quotePath=false keeps non-ASCII paths as real
// paths instead of quoted escapes.
export const git = Effect.fn("checkChanged.git")(function* (
  cwd: string,
  args: ReadonlyArray<string>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make("git", ["-c", "core.quotePath=false", ...args], { cwd }),
      );
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [collectBytes(handle.stdout), collectBytes(handle.stderr), handle.exitCode],
        { concurrency: "unbounded" },
      );
      if (exitCode !== 0) {
        return yield* Effect.fail(
          `check:changed: git ${args.join(" ")} exited with ${exitCode}: ${stderr.toString().trim()}`,
        );
      }
      return stdout;
    }),
  );
});
export const gitLines = (cwd: string, args: ReadonlyArray<string>) =>
  git(cwd, args).pipe(Effect.map((stdout) => stdout.toString().split("\n").filter(Boolean)));

const gitPaths = (cwd: string, command: "diff" | "ls-files", args: ReadonlyArray<string>) =>
  git(cwd, [command, "-z", ...args]).pipe(
    Effect.map((stdout) => stdout.toString().split("\0").filter(Boolean)),
  );

// Ignored files that checks read: generated sources, declarations, and env files.
const generatedInput = /(^|\/)\.(generated|astro)\//;
const declarationInput = /\.d\.ts$/;
const envInput = /(^|\/)\.env[^/]*$/;
const checkInput = new RegExp(
  `${generatedInput.source}|${declarationInput.source}|${envInput.source}`,
);
const inNodeModules = /(^|\/)node_modules\//;
// Astro regenerates these declarations before checking them. Counting its own
// outputs as inputs prevents a fresh worktree's first pass from being cached.
const astroOutputs = new Set([
  "apps/marketing/.astro/content.d.ts",
  "apps/marketing/.astro/types.d.ts",
]);

const INPUT_CATEGORY_LABELS = {
  tracked: "tracked files",
  untracked: "untracked files",
  generated: "generated files",
  declarations: "declarations",
  env: "env files",
  install: "install metadata",
} as const;

type InputCategory = keyof typeof INPUT_CATEGORY_LABELS;
export type InputCategoryDigests = Readonly<Record<InputCategory, string>>;

const classifyIgnoredInput = (file: string) => {
  if (file.endsWith("/")) return "untracked" as const;
  if (generatedInput.test(file)) return "generated" as const;
  if (declarationInput.test(file)) return "declarations" as const;
  return "env" as const;
};

export const changedInputCategories = (
  before: InputCategoryDigests,
  after: InputCategoryDigests,
): ReadonlyArray<string> =>
  (Object.keys(INPUT_CATEGORY_LABELS) as ReadonlyArray<InputCategory>)
    .filter((category) => before[category] !== after[category])
    .map((category) => INPUT_CATEGORY_LABELS[category]);

// Pathspecs don't stop git from walking an ignored directory, and on Windows it follows pnpm's
// junctions in node_modules until MAX_PATH. `--directory` lists one without entering it.
export const ignoredCheckInputs = Effect.fn("checkChanged.ignoredCheckInputs")(function* (
  root: string,
) {
  const list = (args: ReadonlyArray<string>) => gitPaths(root, "ls-files", args);
  const ignored = ["--others", "--ignored", "--exclude-standard"];
  // `--directory` hides a directory where the index has a file; `-k` lists those.
  const [listed, replaced] = yield* Effect.all(
    [list([...ignored, "--directory"]), list(["-k", "--directory"])],
    { concurrency: 2 },
  );
  const entries = [...new Set([...listed, ...replaced])].sort();
  // git lists an untracked directory whose contents are all ignored together with them;
  // listing it again would walk its node_modules.
  const directories = entries.filter(
    (entry, index) =>
      entry.endsWith("/") && !inNodeModules.test(entry) && !entries[index + 1]?.startsWith(entry),
  );
  const files = entries.filter((entry) => !entry.endsWith("/"));
  // Calls fit Windows' 32,767-character command line: 16 covers `:(literal)`, quotes, a space.
  // `.git/` matches nothing; it stops git starting its walk inside a nested repository.
  const longest = directories.reduce((max, dir) => Math.max(max, dir.length), 0);
  const size = Math.max(1, Math.floor(30_000 / (longest + 16)));
  for (let start = 0; start < directories.length; start += size) {
    const batch = directories.slice(start, start + size).map((dir) => `:(literal)${dir}`);
    files.push(...(yield* list([...ignored, "--", ":(literal).git/", ...batch])));
  }
  // A nested repository is listed by its directory, as the old pathspecs listed it.
  return files
    .filter((file) => !astroOutputs.has(file))
    .filter((file) => !inNodeModules.test(file) && (file.endsWith("/") || checkInput.test(file)))
    .sort();
});

export const comparisonBase = Effect.fn("checkChanged.comparisonBase")(function* (
  root: string,
  explicitRef: Option.Option<string>,
) {
  const candidates = Option.isSome(explicitRef)
    ? [{ ref: explicitRef.value, rev: explicitRef.value }]
    : (yield* gitLines(root, ["remote"])).map((name) => ({
        ref: name + "/main",
        rev: "refs/remotes/" + name + "/main",
      }));
  let closest: { ref: string; base: string; ahead: number } | undefined;
  for (const { ref, rev } of candidates) {
    const base = yield* git(root, ["merge-base", "HEAD", rev]).pipe(
      Effect.map((stdout) => stdout.toString().trim()),
      Effect.orElseSucceed(() => undefined),
    );
    if (!base) continue;
    const ahead = Number((yield* git(root, ["rev-list", "--count", base + "..HEAD"])).toString());
    if (!closest || ahead < closest.ahead) closest = { ref, base, ahead };
    // A zero distance is optimal; later ties never replace the first candidate.
    if (ahead === 0) break;
  }
  if (!closest) {
    const tried = candidates.map(({ ref }) => ref).join(", ") || "a remote main";
    return yield* Effect.fail(
      "check:changed: no merge base with " + tried + ". Run git fetch or pass a ref.",
    );
  }
  return closest;
});

// Retained carry compilation can rewrite ancestry. Compare pinned endpoint trees,
// then run checks only in the completed checkout that actually owns that candidate.
const assertRepairCandidate = Effect.fn("checkChanged.assertRepairCandidate")(function* (
  root: string,
  candidate: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const head = (yield* git(root, ["rev-parse", "HEAD"])).toString().trim();
  if (head !== candidate) {
    return yield* Effect.fail(
      `check:changed: candidate ${candidate} is not checkout HEAD ${head}.`,
    );
  }
  for (const marker of [
    "rebase-merge",
    "rebase-apply",
    "MERGE_HEAD",
    "CHERRY_PICK_HEAD",
    "REVERT_HEAD",
  ]) {
    const location = (yield* git(root, [
      "rev-parse",
      "--path-format=absolute",
      "--git-path",
      marker,
    ]))
      .toString()
      .trim();
    if (yield* fs.exists(location)) {
      return yield* Effect.fail(
        `check:changed: finish the pending Git operation (${marker}) first.`,
      );
    }
  }
  if ((yield* git(root, ["status", "--porcelain", "--untracked-files=all"])).length > 0) {
    return yield* Effect.fail(
      "check:changed: repair candidate requires a clean checkout, including untracked files.",
    );
  }
});

const repairComparison = Effect.fn("checkChanged.repairComparison")(function* (
  root: string,
  baselineRef: string,
  candidateRef: string,
) {
  const resolve = (ref: string) =>
    git(root, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]).pipe(
      Effect.map((value) => value.toString().trim()),
    );
  const base = yield* resolve(baselineRef);
  const candidate = yield* resolve(candidateRef);
  yield* assertRepairCandidate(root, candidate);
  const files = (yield* git(root, [
    "diff",
    "--name-only",
    "--no-renames",
    "-z",
    base,
    candidate,
    "--",
  ]))
    .toString()
    .split("\0")
    .filter(Boolean)
    .sort();
  return { base, candidate, files };
});

// CI's lint and knip also read Astro components' frontmatter.
const CODE = /\.(?:[cm]?[jt]sx?|astro)$/;
const TEST = /\.(?:test|spec|story)\.[cm]?[jt]sx?$/;
// CI runs the .github/scripts tests with `node --test`; vitest passes a failing node:test file.
const NODE_TEST = /^\.github\/scripts\//;
export const splitTests = (tests: Iterable<string>, platform: NodeJS.Platform) => {
  const paths =
    platform === "win32" ? Array.from(tests, (file) => file.replaceAll("\\", "/")) : tests;
  const all = [...new Set(paths)];
  return {
    vitestTests: all.filter((file) => !NODE_TEST.test(file)),
    nodeTests: all.filter((file) => NODE_TEST.test(file)),
  };
};
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// A flag wins over its environment variable; either must be a positive integer.
const override = Effect.fn("checkChanged.override")(function* (
  flagName: string,
  flag: Option.Option<number>,
  envName: string,
) {
  const [name, value] = Option.isSome(flag)
    ? [`--${flagName}`, flag]
    : [envName, yield* Config.option(Config.Int(envName))];
  if (Option.isSome(value) && value.value < 1) {
    return yield* Effect.fail(`check:changed: ${name} must be a positive integer.`);
  }
  return value;
});

// Cross-file behavior that adjacent test discovery would otherwise miss.
export const crossFileTests = (files: ReadonlyArray<string>) => [
  ...(files.some(
    (file) =>
      file.startsWith("apps/server/src/threadReadAuthority/") ||
      [
        "apps/server/src/orchestration-v2/EventSink.ts",
        "apps/server/src/orchestration-v2/ThreadMessageIntake.ts",
        "packages/shared/src/composerContextReferences.ts",
      ].includes(file),
  )
    ? [
        "apps/server/src/orchestration-v2/runtimeLayer.test.ts",
        "apps/server/src/mcp/ThreadCommunication.delegate-completion.lastcode.test.ts",
      ]
    : []),
  ...(files.includes("docs/user/t3-connect-troubleshooting.md")
    ? ["apps/server/src/cloud/ConnectReachability.test.ts"]
    : []),
  ...(files.includes("apps/server/src/persistence/Migrations.ts")
    ? ["apps/server/src/persistence/reconcileV2PreviewMigration.test.ts"]
    : []),
  ...(files.some((file) => file.startsWith("scripts/lastcode-checkpoint/"))
    ? ["scripts/lastcode-checkpoint.test.ts"]
    : []),
  ...(files.some((file) =>
    [
      "scripts/lastcode-checkpoint-lifecycle.fixture.ts",
      "scripts/lastcode-checkpoint-supervisor.mjs",
      "scripts/lastcode-checkpoint/validation.ts",
      "scripts/lastcode-local-ci.ts",
      "scripts/lib/lastcode-checkpoint-ci-runtime.ts",
      "scripts/lib/lastcode-ci-workspace-test.ts",
    ].includes(file),
  )
    ? ["scripts/lastcode-checkpoint-lifecycle.test.ts"]
    : []),
  ...(files.some((file) =>
    [
      "packages/shared/src/generatedBuildOwnership.ts",
      "packages/shared/src/nativeFileSystem.ts",
    ].includes(file),
  )
    ? [
        "scripts/lastcode-checkpoint-lifecycle.test.ts",
        "scripts/lastcode-checkpoint-publication.test.ts",
      ]
    : []),
];

const checkChanged = Effect.fn("checkChanged")(function* (input: {
  readonly ref: Option.Option<string>;
  readonly baseline: Option.Option<string>;
  readonly candidate: Option.Option<string>;
  readonly checkpointRecoveryFiles: Option.Option<string>;
  readonly onto: Option.Option<string>;
  readonly checkpointServiceNode: Option.Option<string>;
  readonly checkpointCiSource: Option.Option<string>;
  readonly checkpointInstallableTag: Option.Option<string>;
  readonly concurrency: Option.Option<number>;
  readonly timeout: Option.Option<number>;
  readonly compact: boolean;
  readonly format: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const recovery = Option.isSome(input.checkpointRecoveryFiles);
  const root = recovery
    ? (yield* git(yield* HostProcess.WorkingDirectory, ["rev-parse", "--show-toplevel"]))
        .toString()
        .replace(/\r?\n$/u, "")
    : yield* path.fromFileUrl(new URL("..", import.meta.url));
  const inRoot = (file: string) => path.join(root, file);

  // macOS counts its file cache as used, so available memory there would
  // starve a large Mac. Elsewhere availableMemory() honors a cgroup limit.
  const platform = yield* HostProcess.Platform;
  const concurrency = Option.getOrElse(
    yield* override("concurrency", input.concurrency, "CHECK_CHANGED_CONCURRENCY"),
    () =>
      defaultConcurrency(
        NodeOS.availableParallelism(),
        platform === "darwin" ? NodeOS.totalmem() : process.availableMemory(),
      ),
  );
  const timeoutSeconds = Option.getOrElse(
    yield* override("timeout", input.timeout, "CHECK_CHANGED_TIMEOUT"),
    () => (recovery ? checkpointRecoveryStepTimeoutSeconds : 900),
  );

  if (!recovery && Option.isSome(input.onto)) {
    return yield* Effect.fail("check:changed: --onto requires --checkpoint-recovery-files.");
  }
  if (
    !recovery &&
    [input.checkpointServiceNode, input.checkpointCiSource, input.checkpointInstallableTag].some(
      Option.isSome,
    )
  ) {
    return yield* Effect.fail(
      "check:changed: checkpoint service runtime flags require --checkpoint-recovery-files.",
    );
  }
  if (recovery && [input.ref, input.candidate].some(Option.isSome)) {
    return yield* Effect.fail(
      "check:changed: --checkpoint-recovery-files cannot be combined with a positional ref or --candidate.",
    );
  }
  if (recovery && Option.isNone(input.baseline)) {
    return yield* Effect.fail(
      "check:changed: --checkpoint-recovery-files requires --baseline <pre-replay-head> to verify deleted paths.",
    );
  }
  if (recovery && Option.isNone(input.onto)) {
    return yield* Effect.fail(
      "check:changed: --checkpoint-recovery-files requires --onto <replay-upstream-head> to verify upstream deletions.",
    );
  }
  const recoveryHead = recovery
    ? (yield* git(root, ["rev-parse", "HEAD"])).toString().trim()
    : undefined;
  let recoveryFiles: Array<string> = [];
  let recoveryBase: string | undefined;
  let recoveryOnto: string | undefined;
  if (recoveryHead) {
    yield* assertRepairCandidate(root, recoveryHead);
    recoveryFiles = (yield* fs.readFileString(Option.getOrThrow(input.checkpointRecoveryFiles)))
      .split(/\r?\n/)
      .filter(Boolean);
    if (
      recoveryFiles.length === 0 ||
      recoveryFiles.some(
        (file) =>
          path.isAbsolute(file) ||
          file.startsWith("-") ||
          file.includes("\0") ||
          file.split("/").some((part) => part === ".." || part === "." || part === ""),
      )
    ) {
      return yield* Effect.fail(
        "check:changed: recovery file list must contain repository-relative conflicted and repaired paths, one per line.",
      );
    }
    const resolveCommit = (ref: string) =>
      git(root, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]).pipe(
        Effect.map((stdout) => stdout.toString().trim()),
      );
    recoveryBase = yield* resolveCommit(Option.getOrThrow(input.baseline));
    recoveryOnto = yield* resolveCommit(Option.getOrThrow(input.onto));
    const treePaths = (yield* git(root, ["ls-tree", "-r", "--name-only", "-z", recoveryHead]))
      .toString()
      .split("\0")
      .filter(Boolean);
    const deletedPaths = yield* Effect.forEach([recoveryBase, recoveryOnto], (deletionBase) =>
      git(root, [
        "diff",
        "--name-only",
        "--no-renames",
        "--diff-filter=D",
        "-z",
        deletionBase,
        recoveryHead,
        "--",
      ]).pipe(Effect.map((stdout) => stdout.toString().split("\0").filter(Boolean))),
    );
    const knownPaths = new Set([...treePaths, ...deletedPaths.flat()]);
    const unknown = recoveryFiles.filter((file) => !knownPaths.has(file));
    if (unknown.length > 0) {
      return yield* Effect.fail(
        `check:changed: unknown recovery path(s): ${unknown.join(", ")}. Correct the file list: each path must exist in HEAD or be deleted from --baseline or --onto to HEAD.`,
      );
    }
  }
  const exact = !recovery && Option.isSome(input.baseline) && Option.isSome(input.candidate);
  if (
    (!recovery && Option.isSome(input.baseline) !== Option.isSome(input.candidate)) ||
    (exact && Option.isSome(input.ref))
  ) {
    return yield* Effect.fail(
      "check:changed: use --baseline and --candidate together, without a positional ref.",
    );
  }
  const repair = exact
    ? yield* repairComparison(
        root,
        Option.getOrThrow(input.baseline),
        Option.getOrThrow(input.candidate),
      )
    : undefined;
  const { ref, base } = recoveryBase
    ? { ref: "checkpoint recovery", base: recoveryBase }
    : repair
      ? { ref: "integrated repair", base: repair.base }
      : yield* comparisonBase(root, input.ref);
  // --no-renames includes both paths so deletions affect package selection too.
  const changedFiles = recoveryHead
    ? Effect.succeed(recoveryFiles)
    : repair
      ? Effect.succeed(repair.files)
      : gitPaths(root, "diff", ["--name-only", "--no-renames", base, "--"]);
  const untrackedFiles =
    repair || recoveryHead
      ? Effect.succeed([] as Array<string>)
      : gitPaths(root, "ls-files", ["--others", "--exclude-standard"]);
  const listChangedFiles = Effect.gen(function* () {
    return [...new Set([...(yield* changedFiles), ...(yield* untrackedFiles)])].sort();
  });
  let files = yield* listChangedFiles;
  if (repair) {
    yield* Console.log(
      `check:changed: integrated repair baseline ${base} candidate ${repair.candidate}`,
    );
  }
  if (files.length === 0) {
    yield* Console.log(`check:changed: no changes since ${base.slice(0, 12)} (${ref}).`);
    return true;
  }
  yield* Console.log(`check:changed: ${files.length} files since ${base.slice(0, 12)} (${ref})`);

  // Ignored generated sources, declarations, env files, and install state affect check results.
  // Hash each category separately so a post-run mismatch names which kind of input changed.
  const ci = Option.getOrElse(yield* Config.option(Config.String("CI")), () => "");
  const hashFiles = Effect.fn("checkChanged.hashFiles")(function* (
    fileList: ReadonlyArray<string>,
    prefix?: Uint8Array,
  ) {
    const hash = NodeCrypto.createHash("sha256");
    if (prefix) hash.update(prefix);
    for (const file of fileList) {
      hash.update(`\0${file}\0`);
      // Untracked nested repositories are listed as directories.
      const info = yield* Effect.option(fs.stat(inRoot(file)));
      if (Option.isSome(info) && info.value.type === "File") {
        const bytes = yield* fs.readFile(inRoot(file));
        hash.update(`${bytes.length}\0`).update(bytes);
      }
    }
    return hash.digest("hex");
  });
  const inputSnapshot = Effect.gen(function* () {
    const flags = ["--no-renames", "--no-ext-diff", "--no-textconv", base, "--"];
    const raw = yield* git(root, ["diff", "--raw", "-z", "--no-abbrev", ...flags]);
    // `-z` output is "<meta>\0<path>\0" per file, so splitting leaves one trailing "".
    const records = raw.toString().split("\0");
    const trailing = records.pop();
    const paths = records.filter((_, i) => i % 2);
    // Staging replaces Git's zero destination ID with a blob ID. Hash the modes
    // and worktree bytes so staging an unchanged edit keeps the passing result.
    const regular =
      /^:((?:100644|100755|000000) (?:100644|100755|000000)) [a-f0-9]+ [a-f0-9]+ [AMD]$/;
    const modes = records.filter((_, i) => i % 2 === 0).map((meta) => regular.exec(meta)?.[1]);
    // Links, submodules, unmerged records and non-UTF8 paths still need the full patch.
    const needsPatch =
      trailing !== "" ||
      records.length % 2 !== 0 ||
      modes.includes(undefined) ||
      paths.some((file) => file.includes("\uFFFD"));
    const trackedFiles = needsPatch ? yield* changedFiles : paths;
    const tracked = needsPatch
      ? yield* hashFiles(trackedFiles, yield* git(root, ["diff", "--binary", ...flags]))
      : yield* hashFiles(trackedFiles, Buffer.from(modes.join("\0")));
    const ignored = yield* ignoredCheckInputs(root);
    const byCategory = {
      untracked: [...(yield* untrackedFiles)],
      generated: [] as Array<string>,
      declarations: [] as Array<string>,
      env: [] as Array<string>,
    };
    for (const file of ignored) {
      byCategory[classifyIgnoredInput(file)].push(file);
    }
    const categories: InputCategoryDigests = {
      tracked,
      untracked: yield* hashFiles(byCategory.untracked),
      generated: yield* hashFiles(byCategory.generated),
      declarations: yield* hashFiles(byCategory.declarations),
      env: yield* hashFiles(byCategory.env),
      install: yield* hashFiles(["node_modules/.modules.yaml", "node_modules/.pnpm/lock.yaml"]),
    };
    const keyHash = NodeCrypto.createHash("sha256");
    // CI changes test behavior (vite.config.ts rejects .only under CI).
    keyHash.update(`${process.version}\0${base}\0${repair?.candidate ?? "working-tree"}\0${ci}\0`);
    const catalogUpstream = [...trackedFiles, ...byCategory.untracked].some(isTranslationCatalog)
      ? (recoveryOnto ?? (yield* catalogOrderMergeBase(root)))
      : undefined;
    if (catalogUpstream) keyHash.update(`catalog-order\0${catalogUpstream}\0`);
    keyHash.update("changed\0");
    for (const category of Object.keys(INPUT_CATEGORY_LABELS) as ReadonlyArray<InputCategory>) {
      keyHash.update(`${category}:${categories[category]}\0`);
    }
    return { key: keyHash.digest("hex"), categories, catalogUpstream };
  });
  // Output is piped, so keep the colors a terminal would get.
  const env = process.stdout.isTTY ? { FORCE_COLOR: "1" } : {};
  const vp = (args: ReadonlyArray<string>, cwd = root) =>
    Effect.scoped(
      Effect.gen(function* () {
        const [command, commandArgs] = vitePlusCommand(args, platform);
        const handle = yield* spawner.spawn(
          ChildProcess.make(command, commandArgs, {
            cwd,
            env,
            extendEnv: true,
            forceKillAfter: "5 seconds",
          }),
        );
        const [output, exitCode] = yield* Effect.all(
          [collectCheckOutput(handle.all), handle.exitCode],
          { concurrency: 2 },
        );
        return { ok: exitCode === 0, output };
      }),
    ).pipe(Effect.catch((error) => Effect.succeed({ ok: false, output: error.message })));
  const command = (name: string, args: ReadonlyArray<string>) => ({
    name,
    ...preserveStepOutput(root, vp(args)),
  });
  const recoveryCheck = {
    ...command("check (repository format, lint and types)", ["exec", "effect-tsgo", "vp", "check"]),
    weight: concurrency,
  };

  // A passing recovery run cannot attest to tools that may have changed outside the checkout.
  let snapshot = recovery ? undefined : yield* inputSnapshot;
  const cachePath = inRoot("node_modules/.cache/check-changed.json");
  if (snapshot) {
    const cached = yield* fs
      .readFileString(cachePath)
      .pipe(Effect.flatMap(decodeCacheEntry), Effect.option);
    if (Option.isSome(cached) && cached.value.key === snapshot.key) {
      yield* Console.log("Nothing changed since the last passing run.\n");
      for (const line of cached.value.summary) yield* Console.log(line);
      yield* Console.log("  cache: hit");
      return true;
    }
  }

  // Format changed files before taking the cache baseline and building the check plan so any
  // concurrent edit during formatting is still checked by every step before caching.
  let preResults: Array<{
    readonly name: string;
    readonly outcome: Outcome;
    readonly time: string;
    readonly logPath?: string | null | undefined;
  }> = [];
  if (input.format) {
    const initialPresent = yield* Effect.filter(files, (file) => fs.exists(inRoot(file)));
    if (initialPresent.length > 0) {
      const formatted = yield* runSteps(
        [command("format", ["fmt", "--no-error-on-unmatched-pattern", ...initialPresent])],
        { concurrency: 1, timeoutSeconds, compact: input.compact },
      );
      if (formatted.every((result) => result.outcome === "pass")) {
        if (snapshot) snapshot = yield* inputSnapshot;
        files = yield* listChangedFiles;
        if (files.length === 0) {
          yield* Console.log(`check:changed: no changes since ${base.slice(0, 12)} (${ref}).`);
          return true;
        }
      } else {
        preResults = [...formatted];
      }
    }
  }

  const present = yield* Effect.filter(files, (file) => fs.exists(inRoot(file)));
  const code = present.filter((file) => CODE.test(file));
  const packages = readWorkspace(root);
  const { affected, outputs } = decide(files, packages, false);

  // Changed test files, and the test files beside a changed source file
  // (foo.ts -> foo.test.ts, foo.browser.test.tsx). Vitest's import-graph
  // `related` reaches most of a package: one leaf server file pulled in 252 of
  // 406 server test files and took 7 minutes. CI runs the rest.
  const replayTestScope = recoveryOnto
    ? yield* checkpointReplayTestScope((args) => git(root, args), base, recoveryOnto, files)
    : undefined;
  const testPaths = replayTestScope?.paths ?? files;
  const directTests = replayTestScope
    ? yield* Effect.filter(
        testPaths.filter((file) => TEST.test(file)),
        (file) => fs.exists(inRoot(file)),
      )
    : code.filter((file) => TEST.test(file));
  const tests = new Set(directTests);
  const listings = new Map<string, ReadonlyArray<string>>();
  for (const file of testPaths.filter((file) => CODE.test(file))) {
    const dir = path.dirname(file);
    if (!listings.has(dir)) {
      // A removed source can have a surviving sibling test, but the parent
      // may have been deleted or replaced by a non-directory in the same diff.
      const absoluteDir = inRoot(dir);
      if (!(yield* fs.exists(absoluteDir))) continue;
      if ((yield* fs.stat(absoluteDir)).type !== "Directory") continue;
    }
    const prefix = `${path.basename(file).replace(CODE, "")}.`;
    const entries = listings.get(dir) ?? (yield* fs.readDirectory(inRoot(dir)));
    listings.set(dir, entries);
    for (const entry of entries) {
      if (entry.startsWith(prefix) && TEST.test(entry)) {
        const test = path.join(dir, entry).replaceAll("\\", "/");
        if (replayTestScope?.includesNeighbor(file, test) ?? true) tests.add(test);
      }
    }
  }
  if (recoveryHead && recoveryOnto) {
    // This suite builds its own thread projections. A clean upstream replay can
    // change what thread reads require from those fixtures without a conflict.
    const projectionChanges = yield* gitPaths(root, "diff", [
      "--name-only",
      "--no-renames",
      base,
      recoveryHead,
      "--",
      "packages/contracts/src/orchestrationV2.ts",
    ]);
    if (projectionChanges.length > 0) {
      tests.add("apps/server/src/mcp/OrchestratorMcpService.activity.test.ts");
    }
    const importers = yield* checkpointServerImporterTests(
      root,
      (args) => git(root, args),
      base,
      recoveryOnto,
      recoveryHead,
      tests,
    );
    for (const test of importers.tests) tests.add(test);
    if (importers.eligible > 0) {
      yield* Console.log(
        `Checkpoint preflight selected ${importers.tests.length} of ${importers.eligible} additional server importer test files.`,
      );
    }
  } else {
    for (const test of crossFileTests(files)) tests.add(test);
    // It reads files other than the ones beside it, so no changed file selects it.
    if (affected.includes("t3")) tests.add("apps/server/src/provider/AgentContextBudget.test.ts");
  }
  const { vitestTests, nodeTests } = splitTests(tests, platform);

  // React Compiler coverage compiles every client source file, so run only the
  // changed files' cases, in one extra step: a -t filter in the main test step
  // would drop every other test. An app is skipped when the main step already
  // runs its coverage file unfiltered. File filters mirror each coverage test.
  const compilerApps = [
    {
      test: "apps/web/src/reactCompilerCoverage.test.ts",
      root: "apps/web/src/",
      // Test names keep the repo-relative path.
      name: (file: string) => file,
      compiled: (file: string) =>
        /\.tsx?$/.test(file) && !/\.(test|browser)\.tsx?$/.test(file) && !file.endsWith(".gen.ts"),
      // Web has only per-file cases.
      always: [],
    },
    {
      test: "apps/mobile/src/reactCompilerCoverage.test.ts",
      root: "apps/mobile/src/",
      name: (file: string) => file.slice("apps/mobile/".length),
      compiled: (file: string) => /\.tsx?$/.test(file) && !/\.(test\.tsx?|d\.ts)$/.test(file),
      // The Metro, cache, and stale-allowlist cases check more than one file, deletions included.
      always: ["^(?!.*compiles )"],
    },
  ].flatMap(({ test, root: appRoot, name, compiled, always }) => {
    const changed = files.filter((file) => file.startsWith(appRoot) && compiled(file));
    if (changed.length === 0 || tests.has(test)) return [];
    const names = changed
      .filter((file) => present.includes(file))
      .map((file) => `compiles ${escapeRegExp(name(file))}$`);
    const pattern = [...names, ...always];
    return pattern.length > 0 ? [{ test, names, pattern }] : [];
  });

  // Any code or manifest change can leave unused code elsewhere in the repo.
  // Recovery checks the whole replay because its repair list omits clean merges.
  const runKnip =
    recovery ||
    files.some(
      (file) => CODE.test(file) || path.basename(file) === "package.json" || file === "knip.jsonc",
    );

  // A version bump can leave a patch unused, causing pnpm to reject the install
  // with ERR_PNPM_UNUSED_PATCH. Check it here as Release Smoke does in CI.
  const runPatchCheck =
    !recovery &&
    files.some(
      (file) =>
        file === "pnpm-workspace.yaml" ||
        file === "pnpm-lock.yaml" ||
        file === ".pnpmfile.cjs" ||
        file.startsWith("patches/") ||
        file.startsWith("apps/mobile/deps/") ||
        file.startsWith("apps/web/deps/") ||
        path.basename(file) === "package.json",
    );

  // Resolve without the lockfile in a temp copy to preserve the working tree and lockfile.
  // Copy mobile modules too: they are file: dependencies, not workspace packages.
  // Cached registry metadata limits this to patches stranded by local changes, not registry drift.
  const checkPatches = Effect.scoped(
    Effect.gen(function* () {
      const temp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-patch-check-" });
      const copy = Effect.fnUntraced(function* (relative: string) {
        const dest = path.join(temp, relative);
        yield* fs.makeDirectory(path.dirname(dest), { recursive: true });
        yield* fs.copy(inRoot(relative), dest);
      });
      yield* copy("package.json");
      yield* copy("pnpm-workspace.yaml");
      for (const pkg of packages) yield* copy(`${pkg.dir}/package.json`);
      const modulesDir = "apps/mobile/modules";
      if (yield* fs.exists(inRoot(modulesDir))) {
        for (const entry of directoryCandidateNames(
          yield* fs.readDirectoryEntries(inRoot(modulesDir)),
        )) {
          const manifest = `${modulesDir}/${entry}/package.json`;
          if (yield* fs.exists(inRoot(manifest))) yield* copy(manifest);
        }
      }
      for (const extra of ["apps/mobile/deps", "apps/web/deps", "patches", ".pnpmfile.cjs"]) {
        if (yield* fs.exists(inRoot(extra))) yield* copy(extra);
      }
      const result = yield* vp(["install", "--lockfile-only", "--ignore-scripts"], temp);
      if (result.ok || !result.output.includes("ERR_PNPM_UNUSED_PATCH")) return result;
      return {
        ok: false,
        output:
          `${result.output}\nUnused dependency patches: remove each patch named above from ` +
          "patchedDependencies in pnpm-workspace.yaml and from patches/, " +
          "update it to the version the install resolves, " +
          "or pin the dependency that pulls it in to the patched version.",
      };
    }),
  ).pipe(Effect.catch((error) => Effect.succeed({ ok: false, output: error.message })));

  // CI's Lint job checks that generated GraphQL operations match their sources.
  const graphql = (
    recovery
      ? []
      : ["apps/server", "packages/issue-tracker-linear", "packages/source-control-github"]
  ).filter((dir) => files.some((file) => file.startsWith(`${dir}/`)));
  // CI's Lint job checks the GT catalogs, which gt generates from these apps and the
  // packages they depend on.
  const i18nApps = [
    { dir: "apps/web", sources: ["@t3tools/web"] },
    // Nitro's strings live in mobile's catalogs: apps/mobile/gt.config.json scans its source.
    { dir: "apps/mobile", sources: ["@t3tools/mobile", "@t3tools/mobile-nitro"] },
    { dir: "apps/desktop", sources: ["@t3tools/desktop"] },
  ].flatMap(({ dir, sources }) => (sources.some((name) => affected.includes(name)) ? [dir] : []));
  // The affected packages include dependents, so a change is checked against its callers too.
  // A change that affects every package checks the whole workspace, root files included.
  const affectedDirs = packages.filter((pkg) => affected.includes(pkg.name)).map((pkg) => pkg.dir);
  const checkPaths =
    affectedDirs.length === packages.length
      ? []
      : [
          ...affectedDirs,
          ...code.filter((file) => !affectedDirs.some((dir) => file.startsWith(`${dir}/`))),
        ];
  const compilerFiles = compilerApps.reduce((count, app) => count + app.names.length, 0);
  const catalogUpstream =
    snapshot?.catalogUpstream ??
    (recoveryOnto && files.some(isTranslationCatalog) ? recoveryOnto : undefined);
  const recoveryTestSteps: Array<Step<FileSystem.FileSystem | Path.Path>> = [];
  if (recoveryHead && recoveryOnto) {
    const installableTag = Option.getOrUndefined(input.checkpointInstallableTag);
    const target = installableTag && parseLastCodeInstallableTag(installableTag);
    if (!target) {
      return yield* Effect.fail(
        "check:changed: pass --checkpoint-installable-tag with the planned LastCode checkpoint or revision tag.",
      );
    }
    const nightlyCommit = (yield* git(root, [
      "rev-parse",
      "--verify",
      `refs/tags/${target.nightly.tag}^{commit}`,
    ]))
      .toString()
      .trim();
    if (nightlyCommit !== recoveryOnto) {
      return yield* Effect.fail(
        `check:changed: upstream nightly ${target.nightly.tag} differs from the pinned --onto commit ${recoveryOnto}.`,
      );
    }
    const serviceNode = Option.getOrUndefined(input.checkpointServiceNode);
    if (!serviceNode || !path.isAbsolute(serviceNode)) {
      return yield* Effect.fail(
        "check:changed: pass --checkpoint-service-node with the absolute Node executable used by the checkpoint supervisor.",
      );
    }
    const ciRef = Option.getOrElse(
      input.checkpointCiSource,
      () => "refs/remotes/origin/lastcode/main",
    );
    const ciSource = (yield* git(root, [
      "rev-parse",
      "--verify",
      "--end-of-options",
      `${ciRef}^{commit}`,
    ]))
      .toString()
      .trim();
    const manifest = yield* git(root, ["show", `${ciSource}:package.json`]);
    const runtime = yield* checkpointRecoveryTestEnvironment(
      root,
      serviceNode,
      manifest.toString(),
    );
    yield* Console.log(
      `Checkpoint supervisor Node ${runtime.serviceVersion}; Full CI test Node ${runtime.toolingVersion} from ${ciSource.slice(0, 12)}.`,
    );
    const publication = yield* runSteps(
      [
        {
          name: "installable migrations",
          ...preserveStepOutput(
            root,
            Effect.scoped(
              runCheckpointMigrationPreflight(
                (args) => git(root, args),
                root,
                ciSource,
                recoveryHead,
                recoveryOnto,
                target.tag,
                { ...runtime.env, ...env },
              ),
            ).pipe(
              Effect.catch((error) =>
                Effect.succeed({
                  ok: false,
                  output: typeof error === "string" ? error : error.message,
                }),
              ),
            ),
          ),
        },
      ],
      { concurrency: 1, timeoutSeconds, compact: input.compact },
    );
    if (publication.some(({ outcome }) => outcome !== "pass")) return false;
    preResults.push(...publication);
    const serviceStep = (name: string, command: string, args: ReadonlyArray<string>) => ({
      name,
      ...preserveStepOutput(
        root,
        Effect.scoped(
          runCheckpointServiceTests(root, command, args, { ...runtime.env, ...env }),
        ).pipe(Effect.catch((error) => Effect.succeed({ ok: false, output: error.message }))),
      ),
      serial: true,
    });
    const { tasks, remaining } = yield* checkpointRecoveryTestBatches(root, vitestTests);
    for (const task of tasks) {
      recoveryTestSteps.push(serviceStep(task.name, "vp", task.args));
    }
    if (nodeTests.length > 0) {
      recoveryTestSteps.push(
        serviceStep(`node --test (${nodeTests.length} files)`, "node", ["--test", ...nodeTests]),
      );
    }
    if (remaining.length > 0) {
      const shell = yield* HostProcess.Environment;
      const [command, args] = vitePlusCommand(
        ["test", "run", "--passWithNoTests", ...remaining],
        platform,
      );
      recoveryTestSteps.push({
        name: `test (${remaining.length} files)`,
        ...preserveStepOutput(
          root,
          runCheckpointRecoveryTests(root, command, args, { ...shell, ...env }),
        ),
        serial: true,
      });
    }
  }

  const steps: Array<Step<FileSystem.FileSystem | Path.Path>> = [
    ...(runPatchCheck
      ? [
          {
            name: "unused patches",
            ...preserveStepOutput(root, checkPatches),
          },
        ]
      : []),
    ...(recovery
      ? [recoveryCheck]
      : preResults.length === 0 && present.length > 0
        ? [command("format", ["fmt", "--check", "--no-error-on-unmatched-pattern", ...present])]
        : []),
    ...(!recovery && (code.length > 0 || affected.length > 0)
      ? [
          {
            // Lint rules, type errors and the Effect rules, which only this build of Oxlint has.
            ...command("check", [
              "exec",
              "effect-tsgo",
              "vp",
              "check",
              "--no-fmt",
              "--no-error-on-unmatched-pattern",
              ...checkPaths,
            ]),
            weight: concurrency,
          },
        ]
      : []),
    ...(runKnip ? [command("knip", ["run", "knip:check"])] : []),
    ...graphql.map((dir) =>
      command(`graphql (${dir})`, ["run", "--filter", `./${dir}`, "generate", "--check"]),
    ),
    ...(affected.includes("@t3tools/shared") || files.includes("scripts/generate-html-render.ts")
      ? [command("HTML preview assets", ["run", "html-render:generate", "--check"])]
      : []),
    ...(!recovery && i18nApps.length > 0
      ? [command("i18n", ["run", "i18n:check", ...i18nApps])]
      : []),
    ...(catalogUpstream
      ? [
          command("i18n order", [
            "exec",
            "node",
            "scripts/lastcode-i18n-order.ts",
            "--upstream",
            catalogUpstream,
          ]),
        ]
      : []),
    ...(affected.includes("@t3tools/marketing")
      ? [command("astro check", ["run", "--filter", "@t3tools/marketing", "typecheck"])]
      : []),
    // From the repo root, the root vite.config.ts hands each file to its package's config.
    ...recoveryTestSteps,
    ...(!recovery && vitestTests.length > 0
      ? [
          {
            ...command(`test (${vitestTests.length} files)`, [
              "test",
              "run",
              "--passWithNoTests",
              ...vitestTests,
            ]),
            serial: true,
          },
        ]
      : []),
    ...(!recovery && nodeTests.length > 0
      ? [
          command(`node --test (${nodeTests.length} files)`, [
            "exec",
            "node",
            "--test",
            ...nodeTests,
          ]),
        ]
      : []),
    ...(!recovery && compilerApps.length > 0
      ? [
          {
            ...command(`react compiler (${compilerFiles} files)`, [
              "test",
              "run",
              ...compilerApps.map((app) => app.test),
              "-t",
              compilerApps.flatMap((app) => app.pattern).join("|"),
            ]),
            serial: true,
          },
        ]
      : []),
  ];

  const results = [
    ...preResults,
    ...(yield* runSteps(steps, { concurrency, timeoutSeconds, compact: input.compact })),
  ];

  const summary = ["check:changed summary"];
  for (const result of results) {
    summary.push(`  ${result.outcome}  ${result.name}  ${result.time}`);
    if (result.logPath) summary.push(`    Full log: ${result.logPath}`);
  }
  if (results.some((result) => result.outcome === "TIMEOUT")) {
    summary.push(
      `  TIMEOUT: ran past ${timeoutSeconds}s and was killed; this is not a check failure. ` +
        "Raise --timeout or lower --concurrency.",
    );
  }
  const ciOnly = Object.entries({
    "full test suites": outputs.test || outputs.test_web || outputs.test_server,
    build: outputs.build,
    rust: outputs.rust,
    "mobile native lint": outputs.mobile_native,
    "release smoke": outputs.release_smoke,
  }).flatMap(([job, runs]) => (runs ? [job] : []));
  if (ciOnly.length > 0) summary.push(`  CI also runs: ${ciOnly.join(", ")}`);
  if (recovery) {
    summary.push(
      results.every(({ outcome }) => outcome === "pass")
        ? "  Checkpoint preflight only: start the service's complete Full CI next; run client QA alongside it."
        : "  Fix the failed checkpoint preflight checks before starting Full CI.",
    );
  } else {
    if (!runPatchCheck) summary.push("  unused patch check skipped: no dependency files changed");
    if (!runKnip) summary.push("  knip skipped: no code or manifest changed");
  }
  yield* Console.log(`\n${summary.join("\n")}`);

  if (repair) yield* assertRepairCandidate(root, repair.candidate);
  if (recoveryHead) yield* assertRepairCandidate(root, recoveryHead);
  if (results.some((result) => result.outcome !== "pass")) return false;
  if (!snapshot) return true;
  // Recompute after a passing run so edits made during it are never cached as passing.
  const after = yield* inputSnapshot;
  if (after.key !== snapshot.key) {
    const changed = changedInputCategories(snapshot.categories, after.categories);
    yield* Console.log(`  pass not cached: ${changed.join(", ")} changed during the run`);
    return true;
  }
  // Write then rename, so a concurrent run never reads half a file.
  const temp = `${cachePath}.${process.pid}`;
  const cachedOk = yield* Effect.gen(function* () {
    yield* fs.makeDirectory(path.dirname(cachePath), { recursive: true });
    yield* fs.writeFileString(temp, yield* encodeCacheEntry({ key: snapshot.key, summary }));
    yield* fs.rename(temp, cachePath);
    return true;
  }).pipe(
    Effect.catch((error) =>
      Console.warn(`  pass not cached: ${error.message}`).pipe(Effect.as(false)),
    ),
  );
  if (cachedOk) yield* Console.log("  cache: updated");
  return true;
});

export const checkChangedCommand = Command.make(
  "check-changed",
  {
    ref: Argument.String("ref").pipe(
      Argument.withDescription("Compare against the merge base with this ref."),
      Argument.optional,
    ),
    baseline: Flag.String("baseline").pipe(
      Flag.withDescription(
        "Pre-repair snapshot or pre-replay head; requires --candidate or --checkpoint-recovery-files.",
      ),
      Flag.optional,
    ),
    candidate: Flag.String("candidate").pipe(
      Flag.withDescription(
        "Completed integrated repair commit at clean HEAD; compared directly with --baseline.",
      ),
      Flag.optional,
    ),
    checkpointRecoveryFiles: Flag.String("checkpoint-recovery-files").pipe(
      Flag.withDescription(
        "Completed checkpoint replay: newline-delimited conflict/repair paths for neighboring tests, plus repository-wide format, lint and type checks before Full CI.",
      ),
      Flag.optional,
    ),
    onto: Flag.String("onto").pipe(
      Flag.withDescription("Replay upstream commit; required with --checkpoint-recovery-files."),
      Flag.optional,
    ),
    checkpointServiceNode: Flag.String("checkpoint-service-node").pipe(
      Flag.withDescription("Absolute Node executable used by the installed checkpoint supervisor."),
      Flag.optional,
    ),
    checkpointCiSource: Flag.String("checkpoint-ci-source").pipe(
      Flag.withDescription(
        "Source commit the service will use for Full CI and publication; defaults to origin/lastcode/main.",
      ),
      Flag.optional,
    ),
    checkpointInstallableTag: Flag.String("checkpoint-installable-tag").pipe(
      Flag.withDescription(
        "Planned LastCode checkpoint or revision tag; required with --checkpoint-recovery-files.",
      ),
      Flag.optional,
    ),
    concurrency: Flag.Int("concurrency").pipe(
      Flag.withDescription(
        "Budget of parallel steps and typecheck workers; also CHECK_CHANGED_CONCURRENCY. Defaults to one per two cores and per 6 GiB of available memory.",
      ),
      Flag.optional,
    ),
    timeout: Flag.Int("timeout").pipe(
      Flag.withDescription(
        `Seconds before a step is killed; also CHECK_CHANGED_TIMEOUT. Defaults to 900, or ${checkpointRecoveryStepTimeoutSeconds} for checkpoint recovery.`,
      ),
      Flag.optional,
    ),
    compact: Flag.Boolean("compact").pipe(
      Flag.withDescription(
        "Print step output only for failing or timed-out steps, plus the summary and cache status.",
      ),
      Flag.withDefault(false),
    ),
    format: Flag.Boolean("format").pipe(
      Flag.withDescription(
        "Format changed files before running checks (opt-in; default is read-only).",
      ),
      Flag.withDefault(false),
    ),
  },
  (input) =>
    checkChanged(input).pipe(
      Effect.catch((message) => Console.error(message).pipe(Effect.as(false))),
      // exitCode, not a failed exit: runMain calls process.exit() on failure, and
      // piped stdout is asynchronous on macOS, so it would cut off step output.
      Effect.flatMap((ok) =>
        Effect.sync(() => {
          if (!ok) process.exitCode = 1;
        }),
      ),
    ),
).pipe(Command.withDescription("Run CI's fast checks for this branch's changes."));

if (import.meta.main) {
  Command.run(checkChangedCommand, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
