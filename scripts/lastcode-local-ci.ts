#!/usr/bin/env node

// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-date, effecttsgo/global-timers -- Host-side CI owns subprocesses and cancellation timers.
import {
  CHECKPOINT_TEST_TIMEOUT_FLOOR_MS,
  fullCiWorkspaceTestArgs,
  isolatedCiGitConfig,
} from "./lib/lastcode-ci-workspace-test.ts";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeTimers from "node:timers";
import {
  DEFAULT_LASTCODE_LOCAL_CI_SETTINGS,
  type LastCodeLocalCiSettings,
} from "@t3tools/contracts/settings";

import { cleanGitEnvironment, parseLastCodeInstallableTag } from "./lastcode-nightly.ts";
import { lastCodeAction } from "./lib/lastcode-action-kit.ts";
import {
  acquireLocalCiBudget,
  readLocalCiPolicy,
  tryAcquireLocalCiBudget,
} from "./lib/lastcode-ci-budget.ts";
import {
  readWorkspacePatterns,
  resolveQuickCiScope,
  type QuickCiScope,
} from "./lib/lastcode-ci-scope.ts";
import { CiCommandFailure, runCiProcess } from "./lib/lastcode-ci-process.ts";
import { runCiStep, runCollectedCiSteps, type CiStepResult } from "./lib/lastcode-ci-collection.ts";
import {
  coversCheckpointTestFiles,
  readCheckpointTestFiles,
} from "./lib/lastcode-ci-test-reporter.ts";
import {
  CATALOG_ORDER_CHECK,
  PUBLICATION_CHECKS,
  pinnedCatalogOrderCheck,
} from "./lib/lastcode-publication-checks.ts";
import {
  pruneCiDiagnostics,
  retainCiRetryNotice,
  writeCiFailingSteps,
} from "./lib/lastcode-ci-diagnostics.ts";
import {
  assertBaseIsAncestor,
  assertCleanWorktree,
  assertSupportedNodeVersion,
  LASTCODE_BASE_BRANCH,
  LASTCODE_ORIGIN_REMOTE,
  resolveRepoRoot,
  runGit,
  runProcess,
} from "./lib/lastcode-git.ts";
import { recordDependencyUse } from "../packages/shared/src/dependencyActivity.ts";
import { createGeneratedBuildStage } from "../packages/shared/src/generatedBuildOwnership.ts";

export {
  assertBaseIsAncestor,
  assertCleanWorktree,
  assertSupportedNodeVersion,
  LASTCODE_BASE_BRANCH,
  LASTCODE_ORIGIN_REMOTE,
  resolveRepoRoot,
  runGit,
};
export const UPSTREAM_BASE_BRANCH = "main";
export const UPSTREAM_REMOTE = "upstream";

export type LocalCiMode = "quick" | "full";

interface CommandStep {
  readonly kind: "command";
  readonly label: string;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly failureHelp?: string;
  readonly idleTimeoutMs?: number;
  readonly workspaceTask?: WorkspaceCiTask["task"];
  readonly isolatedGitConfig?: boolean;
  readonly rustToolchainPath?: boolean;
  readonly transferBudgetOutput?: boolean;
}

interface VerifyPreloadStep {
  readonly kind: "verify-preload";
  readonly label: string;
}

interface DiffWhitespaceStep {
  readonly kind: "diff-whitespace";
  readonly label: string;
}

export type LocalCiStep = (CommandStep | VerifyPreloadStep | DiffWhitespaceStep) & {
  readonly dependsOn?: ReadonlyArray<string>;
};

export const QUICK_CI_GATE_VERSION = 2;

export interface QuickCiReceipt {
  readonly schemaVersion: 1;
  readonly gateVersion: typeof QUICK_CI_GATE_VERSION;
  readonly commit: string;
  readonly baseCommit: string;
  readonly baseRef: string;
  readonly completedAt: string;
}

export interface QuickCiBase {
  readonly branch: string;
  readonly remote: string;
  readonly remoteRef: string;
}

export interface PrePushUpdate {
  readonly localRef: string;
  readonly localSha: string;
  readonly remoteRef: string;
  readonly remoteSha: string;
}

export interface FullCiStamp {
  readonly schemaVersion: 2;
  readonly commit: string;
  readonly completedAt: string;
  readonly context:
    | {
        readonly kind: "pull-request";
        readonly baseCommit: string;
        readonly baseRef: typeof LASTCODE_BASE_BRANCH;
      }
    | {
        readonly kind: "checkpoint";
        readonly checkpointTag: string;
        readonly upstreamCommit: string;
        readonly upstreamTag: string;
      };
}

export interface LocalCiOptions {
  readonly mode: LocalCiMode;
  readonly dryRun: boolean;
  readonly prePush: boolean;
  readonly checkpointTag?: string;
  readonly candidate?: CheckpointCiCandidate;
  readonly requireLocal?: boolean;
}

export interface CheckpointCiCandidate {
  readonly checkpointTag: string;
  readonly commit: string;
  readonly upstreamCommit: string;
  readonly sourceCommit: string;
}

export interface RepositoryIntegritySnapshot {
  readonly branchConfig: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly commonGitDir: string;
  readonly configPath: string;
  readonly localBranches: ReadonlySet<string>;
  readonly protectedConfig: string;
}

export interface PreparedLocalCiRepository {
  readonly integrity: RepositoryIntegritySnapshot;
  readonly repoRoot: string;
}

export function formatLocalCiSummary(
  mode: LocalCiMode,
  commit?: string,
  baseCommit?: string,
): string {
  return mode === "full"
    ? `[lastcode:ci] Summary: Full local CI passed${commit ? ` for ${commit}` : ""}.`
    : `[lastcode:ci] Summary: Quick local CI passed${commit ? ` for ${commit}` : ""}${baseCommit ? ` against ${baseCommit}` : ""}.`;
}

export function formatLocalCiFailureSummary(error: unknown): string {
  const message = (error instanceof Error ? error.message : String(error))
    .replace(/\s+/g, " ")
    .trim();
  return `[lastcode:ci] Summary: failed: ${message || "Unknown error."}`;
}

const FORMAT_AND_LINT_LABEL = "Format and lint";
const WORKSPACE_TYPECHECK_LABEL = "Workspace typecheck";
const WORKSPACE_TESTS_LABEL = "Workspace tests";
const MAX_CHECKPOINT_FAILED_TEST_STEPS = 2;

const QUICK_STEPS: ReadonlyArray<LocalCiStep> = [
  { kind: "diff-whitespace", label: "Diff whitespace" },
  {
    kind: "command",
    label: FORMAT_AND_LINT_LABEL,
    command: "vp",
    args: ["exec", "effect-tsgo", "vp", "check"],
  },
  { kind: "command", label: WORKSPACE_TYPECHECK_LABEL, command: "vpr", args: ["typecheck"] },
];

const FULL_STEPS: ReadonlyArray<LocalCiStep> = [
  {
    kind: "command",
    label: "Ensure Electron runtime",
    command: "vp",
    args: ["run", "--filter", "@t3tools/desktop", "ensure:electron"],
  },
  { kind: "command", label: FORMAT_AND_LINT_LABEL, command: "vp", args: ["check"] },
  { kind: "command", label: WORKSPACE_TYPECHECK_LABEL, command: "vpr", args: ["typecheck"] },
  {
    kind: "command",
    label: WORKSPACE_TESTS_LABEL,
    command: "vp",
    args: [
      "run",
      "--recursive",
      // Full CI must execute workspace tests and use native host tools.
      "--no-cache",
      "--concurrency-limit",
      "1",
      "test",
      "--maxWorkers=2",
      "--maxConcurrency=1",
    ],
    isolatedGitConfig: true,
    transferBudgetOutput: true,
    idleTimeoutMs: 15 * 60_000,
  },
  {
    kind: "command",
    label: "Resource monitor formatting",
    command: "cargo",
    args: ["fmt", "--manifest-path", "native/resource-monitor/Cargo.toml", "--", "--check"],
    rustToolchainPath: true,
  },
  ...PUBLICATION_CHECKS,
  {
    kind: "command",
    label: "Desktop build",
    command: "vp",
    args: ["run", "build:desktop"],
    dependsOn: ["Ensure Electron runtime"],
  },
  {
    kind: "verify-preload",
    label: "Desktop preload bundle assertions",
    dependsOn: ["Desktop build"],
  },
  {
    kind: "command",
    label: "Resource monitor tests",
    command: "cargo",
    args: ["test", "--locked", "--manifest-path", "native/resource-monitor/Cargo.toml"],
    rustToolchainPath: true,
  },
  {
    kind: "command",
    label: "Mobile native tool prerequisites",
    command: "env",
    // A prerequisite check must not update Homebrew or leave analytics children running.
    // --no-upgrade: a newer formula release must not fail CI while the installed tool works.
    args: [
      "HOMEBREW_NO_AUTO_UPDATE=1",
      "HOMEBREW_NO_ANALYTICS=1",
      "brew",
      "bundle",
      "check",
      "--no-upgrade",
      "--file",
      "apps/mobile/Brewfile",
    ],
    failureHelp: "Install missing tools with: brew bundle install --file apps/mobile/Brewfile",
  },
  {
    kind: "command",
    label: "Mobile native static analysis",
    command: "vp",
    args: ["run", "lint:mobile"],
    dependsOn: ["Mobile native tool prerequisites"],
  },
  {
    kind: "command",
    label: "Release smoke",
    command: "node",
    args: ["scripts/release-smoke.ts"],
  },
];

const PRELOAD_PATH = "apps/desktop/dist-electron/preload.cjs";
const PRELOAD_EXPECTED_EXPORTS = [
  "desktopBridge",
  "getLocalEnvironmentBootstraps",
  "PICK_FOLDER_CHANNEL",
  "__clerk_internal_electron_passkeys",
] as const;

const CANDIDATE_FLAG_BY_FIELD = {
  checkpointTag: "--candidate",
  commit: "--candidate-commit",
  upstreamCommit: "--upstream-commit",
  sourceCommit: "--source-commit",
} satisfies Record<keyof CheckpointCiCandidate, string>;
const CANDIDATE_FLAGS = Object.values(CANDIDATE_FLAG_BY_FIELD);
const VALUE_FLAGS = ["--checkpoint", ...CANDIDATE_FLAGS];
const MODE_BY_FLAG = new Map<string, LocalCiMode>([
  ["--full", "full"],
  ["--quick", "quick"],
]);
const QUICK_ONLY_FLAGS = [
  ["--pre-push", "prePush"],
  ["--require-local", "requireLocal"],
] as const;

function resolveCheckpointCandidate(
  values: ReadonlyMap<string, string>,
  mode: LocalCiMode,
  checkpointTag: string | undefined,
): CheckpointCiCandidate | undefined {
  if (!CANDIDATE_FLAGS.some((flag) => values.has(flag))) return undefined;
  if (mode !== "full" || checkpointTag) {
    throw new Error("--candidate requires --full and cannot be combined with --checkpoint.");
  }
  return readCheckpointCandidate(values);
}

function readCheckpointCandidate(values: ReadonlyMap<string, string>): CheckpointCiCandidate {
  const missingFlag = CANDIDATE_FLAGS.find((flag) => !values.has(flag));
  if (missingFlag) throw new Error(`--candidate requires ${missingFlag}.`);
  const tag = values.get(CANDIDATE_FLAG_BY_FIELD.checkpointTag)!;
  if (!parseLastCodeInstallableTag(tag)) {
    throw new Error(`Invalid LastCode candidate tag '${tag}'.`);
  }
  return {
    checkpointTag: tag,
    commit: readCandidateCommit(values, CANDIDATE_FLAG_BY_FIELD.commit),
    upstreamCommit: readCandidateCommit(values, CANDIDATE_FLAG_BY_FIELD.upstreamCommit),
    sourceCommit: readCandidateCommit(values, CANDIDATE_FLAG_BY_FIELD.sourceCommit),
  };
}

function readCandidateCommit(values: ReadonlyMap<string, string>, flag: string): string {
  const commit = values.get(flag)!;
  if (!/^[\da-f]{40}$/i.test(commit)) {
    throw new Error(`${flag} requires a full commit ID.`);
  }
  return commit;
}

function requireLocalCiFlagValue(flag: string, value: string | undefined): string {
  if (!value) throw new Error(`Missing value for ${flag}.`);
  return value;
}

function scanLocalCiArguments(argv: ReadonlyArray<string>) {
  let mode: LocalCiMode = "full";
  const flags = { dryRun: false, prePush: false, requireLocal: false };
  const booleanFlags = new Map<string, keyof typeof flags>([
    ["--dry-run", "dryRun"],
    ...QUICK_ONLY_FLAGS,
  ]);
  const values = new Map<string, string>();

  // Value options consume the next token even when it looks like a flag. Scan errors
  // take precedence over the final mode restrictions, whose order is intentional.
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "--") continue;
    const requestedMode = MODE_BY_FLAG.get(arg);
    if (requestedMode) {
      mode = requestedMode;
      continue;
    }
    if (VALUE_FLAGS.includes(arg)) {
      values.set(arg, requireLocalCiFlagValue(arg, argv[index + 1]));
      index += 1;
      continue;
    }
    const flag = booleanFlags.get(arg);
    if (!flag) throw new Error(`Unknown argument '${arg}'.`);
    flags[flag] = true;
  }
  return { mode, flags, values };
}

export function parseLocalCiOptions(argv: ReadonlyArray<string>): LocalCiOptions {
  const { mode, flags, values } = scanLocalCiArguments(argv);
  const unsupportedOption =
    mode === "quick" ? undefined : QUICK_ONLY_FLAGS.find(([, flag]) => flags[flag]);
  if (unsupportedOption) {
    throw new Error(`${unsupportedOption[0]} is only supported with --quick.`);
  }

  const { dryRun, prePush, requireLocal } = flags;
  const checkpointTag = values.get("--checkpoint");
  const candidate = resolveCheckpointCandidate(values, mode, checkpointTag);
  return {
    mode,
    dryRun,
    prePush,
    ...(checkpointTag ? { checkpointTag } : {}),
    ...(candidate ? { candidate } : {}),
    ...(requireLocal ? { requireLocal } : {}),
  };
}

function resolveTypecheckStep(
  step: CommandStep,
  mode: LocalCiMode,
  scope: QuickCiScope | undefined,
  policy: LastCodeLocalCiSettings,
): LocalCiStep[] {
  if (mode === "quick" && scope?.kind === "none") return [];
  const filters =
    mode === "quick" && scope?.kind === "affected"
      ? scope.packages.flatMap((name) => ["--filter", name])
      : [];
  return [
    {
      ...step,
      command: "vp",
      args: [
        "run",
        ...(filters.length === 0 ? ["--recursive"] : []),
        "--concurrency-limit",
        String(policy.packageConcurrency),
        ...filters,
        "typecheck",
      ],
    },
  ];
}

function resolveChangedPathsStep(
  step: CommandStep,
  scope: QuickCiScope,
  repoRoot: string,
): LocalCiStep[] {
  // Keep changed-path order and duplicates; omit the step when no paths still exist.
  const paths = scope.changedFiles
    .filter((path) => NodeFS.existsSync(NodePath.join(repoRoot, path)))
    .map((path) => `./${path}`);
  if (paths.length === 0) return [];
  return [{ ...step, args: [...step.args, "--no-error-on-unmatched-pattern", ...paths] }];
}

export function resolveLocalCiSteps(
  mode: LocalCiMode,
  scope?: QuickCiScope,
  policy: LastCodeLocalCiSettings = DEFAULT_LASTCODE_LOCAL_CI_SETTINGS,
  repoRoot = process.cwd(),
  upstreamCommit?: string,
): ReadonlyArray<LocalCiStep> {
  const steps = mode === "quick" ? QUICK_STEPS : FULL_STEPS;
  return steps.flatMap((step): LocalCiStep[] => {
    if (step.kind !== "command") return [step];
    if (step.label === WORKSPACE_TYPECHECK_LABEL) {
      return resolveTypecheckStep(step, mode, scope, policy);
    }
    if (step === CATALOG_ORDER_CHECK && upstreamCommit) {
      return [pinnedCatalogOrderCheck(upstreamCommit)];
    }
    if (mode !== "quick") return [step];
    if (!scope) return [step];
    if (scope.kind === "full") return [step];
    if (step.label !== FORMAT_AND_LINT_LABEL) return [step];
    return resolveChangedPathsStep(step, scope, repoRoot);
  });
}

const REQUIRED_WORKSPACE_TASKS = ["typecheck", "test"] as const;

interface WorkspaceCiTask {
  readonly packageName: string;
  readonly task: (typeof REQUIRED_WORKSPACE_TASKS)[number];
}

const WORKSPACE_TASK_BY_STEP_LABEL = new Map<string, WorkspaceCiTask["task"]>([
  [WORKSPACE_TYPECHECK_LABEL, "typecheck"],
  [WORKSPACE_TESTS_LABEL, "test"],
]);

// These release-critical workspaces must retain both checks even if discovery drops a task.
export const FULL_CI_ANCHOR_WORKSPACES = ["t3", "@t3tools/web", "@t3tools/desktop"] as const;

const ROOT_CI_WRAPPERS = new Map([
  ["typecheck", "vp run -r --cache --concurrency-limit 4 typecheck"],
  ["test", "vp run -r test"],
]);
const VITE_TASK_LISTING_TIMEOUT_MS = 30_000;

interface FullCiTasks {
  readonly workspaceTasks: WorkspaceCiTask[];
  readonly usesEffectCheck: boolean;
}

function readFullCiTasks(
  repoRoot: string,
  workspaceNames: ReadonlyMap<string, ReadonlySet<string>>,
  timeoutMs: number,
): FullCiTasks {
  // Bare non-TTY `vp run` uses an undocumented format verified with Vite+ 1.9.0.
  // A cold cache can leave it running after it prints the listing.
  const result = NodeChildProcess.spawnSync("vp", ["run"], {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      PATH: [NodePath.join(repoRoot, "node_modules/.bin"), process.env.PATH ?? ""].join(
        NodePath.delimiter,
      ),
      NO_COLOR: "1",
      FORCE_COLOR: "0",
    },
    timeout: timeoutMs,
    killSignal: "SIGKILL",
    maxBuffer: 8 * 1024 * 1024,
  });
  const spawnError = result.error as NodeJS.ErrnoException | undefined;
  if (spawnError?.code === "ETIMEDOUT") {
    return parseTimedOutViteTaskListing(result.stdout ?? "", workspaceNames, timeoutMs);
  }
  if (spawnError || result.status !== 0) {
    const detail = spawnError?.message ?? result.signal ?? `exit code ${result.status}`;
    throw new Error(
      [`Full CI Vite+ task listing failed: ${detail}`, result.stderr?.trim()]
        .filter(Boolean)
        .join("\n"),
      { cause: spawnError },
    );
  }
  return parseFullCiTaskListing(result.stdout, workspaceNames);
}

function parseTimedOutViteTaskListing(
  listing: string,
  workspaceNames: ReadonlyMap<string, ReadonlySet<string>>,
  timeoutMs: number,
): FullCiTasks {
  try {
    return parseFullCiTaskListing(listing, workspaceNames);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Full CI Vite+ task listing timed out after ${timeoutMs} ms: ${detail}`, {
      cause: error,
    });
  }
}

function readViteTaskRows(listing: string) {
  const rows: { specifier: string; command: string }[] = [];
  for (const line of listing.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const match = /^ {2}(\S+):(?: (.*)|$)/.exec(line);
    if (match) {
      rows.push({ specifier: match[1]!, command: match[2] ?? "" });
      continue;
    }
    // Commands are printed raw, including unindented lines after a newline.
    const current = rows.at(-1);
    if (!current || line.startsWith("  ")) {
      throw new Error(
        "Full CI cannot read the Vite+ task listing; check the `vp run` output format.",
      );
    }
    current.command += `\n${line}`;
  }
  return rows;
}

function parseWorkspaceCiTask(specifier: string, command: string): WorkspaceCiTask | undefined {
  const separator = specifier.indexOf("#");
  if (separator < 0) {
    const expectedWrapper = ROOT_CI_WRAPPERS.get(specifier);
    if (expectedWrapper !== undefined && command !== expectedWrapper) {
      throw new Error(
        `Full CI found an unsupported root ${specifier} task; collect it explicitly.`,
      );
    }
    return undefined;
  }

  const taskName = specifier.slice(separator + 1);
  const task = REQUIRED_WORKSPACE_TASKS.find((name) => name === taskName);
  if (task === undefined) return undefined;
  return { packageName: specifier.slice(0, separator), task };
}

export function parseViteTaskListing(
  listing: string,
  workspaceNames: ReadonlyMap<string, ReadonlySet<string>>,
): WorkspaceCiTask[] {
  return parseFullCiTaskListing(listing, workspaceNames).workspaceTasks;
}

function parseFullCiTaskListing(
  listing: string,
  workspaceNames: ReadonlyMap<string, ReadonlySet<string>>,
): FullCiTasks {
  const rows = readViteTaskRows(listing);
  // Upstream moved workspace type checking into its Effect-wrapped root check.
  const usesEffectCheck = rows.some(
    ({ specifier, command }) =>
      specifier === "check" &&
      command.split("&&").some((part) => part.trim() === "effect-tsgo vp check"),
  );
  const tasks = new Map<string, WorkspaceCiTask>();
  for (const { specifier, command } of rows) {
    const task = parseWorkspaceCiTask(specifier, command);
    if (!task) continue;
    if (!workspaceNames.has(task.packageName) || tasks.has(specifier)) {
      throw new Error(`Full CI found an unknown or duplicate Vite+ task: ${specifier}.`);
    }
    tasks.set(specifier, task);
  }
  assertWorkspaceTaskCoverage(
    tasks,
    workspaceNames,
    usesEffectCheck ? ["test"] : REQUIRED_WORKSPACE_TASKS,
  );
  return { workspaceTasks: [...tasks.values()], usesEffectCheck };
}

function assertWorkspaceTaskCoverage(
  tasks: ReadonlyMap<string, WorkspaceCiTask>,
  workspaceNames: ReadonlyMap<string, ReadonlySet<string>>,
  requiredTasks: ReadonlyArray<WorkspaceCiTask["task"]>,
): void {
  if (tasks.size === 0)
    throw new Error("Full CI found no workspace typecheck or test tasks in Vite+.");
  const listedKinds = new Set(Array.from(tasks.values(), ({ task }) => task));
  const missingKind = requiredTasks.find((task) => !listedKinds.has(task));
  if (missingKind) {
    throw new Error(`Full CI Vite+ task listing has no workspace ${missingKind} tasks.`);
  }
  assertManifestTaskCoverage(tasks, workspaceNames);
  // Anchors also cover config-only tasks that aren't in workspace manifests.
  for (const name of FULL_CI_ANCHOR_WORKSPACES) {
    const missingTask = requiredTasks.find((task) => !tasks.has(`${name}#${task}`));
    if (missingTask) {
      throw new Error(`Full CI Vite+ task listing is missing required ${name}#${missingTask}.`);
    }
  }
}

function assertManifestTaskCoverage(
  tasks: ReadonlyMap<string, WorkspaceCiTask>,
  workspaceNames: ReadonlyMap<string, ReadonlySet<string>>,
): void {
  for (const [name, scripts] of workspaceNames) {
    const missingTask = REQUIRED_WORKSPACE_TASKS.find(
      (task) => scripts.has(task) && !tasks.has(`${name}#${task}`),
    );
    if (missingTask) {
      throw new Error(`Full CI Vite+ task listing is missing ${name}#${missingTask}.`);
    }
  }
}

function readWorkspaceManifestScripts(repoRoot: string) {
  const patterns = readWorkspacePatterns(
    NodeFS.readFileSync(NodePath.join(repoRoot, "pnpm-workspace.yaml"), "utf8"),
  );
  const workspaces = NodeFS.globSync(
    patterns.map((pattern) => `${pattern}/package.json`),
    {
      cwd: repoRoot,
    },
  )
    .sort()
    .map((file) => {
      const manifest = JSON.parse(NodeFS.readFileSync(NodePath.join(repoRoot, file), "utf8")) as {
        readonly name?: unknown;
        readonly scripts?: Readonly<Record<string, unknown>>;
      };
      if (typeof manifest.name !== "string") {
        throw new Error(`Full CI requires a named workspace at ${file}.`);
      }
      return { name: manifest.name, scripts: manifest.scripts };
    });
  if (workspaces.length === 0) throw new Error("Full CI found no workspace packages.");
  const workspaceScripts = new Map<string, ReadonlySet<string>>();
  for (const { name, scripts } of workspaces) {
    if (workspaceScripts.has(name)) {
      throw new Error("Full CI requires uniquely named workspaces.");
    }
    workspaceScripts.set(
      name,
      new Set(
        Object.entries(scripts ?? {})
          .filter(([, command]) => typeof command === "string")
          .map(([task]) => task),
      ),
    );
  }
  return workspaceScripts;
}

function createWorkspaceCiStep(
  step: Extract<LocalCiStep, CommandStep>,
  name: string,
  task: WorkspaceCiTask["task"],
): LocalCiStep {
  const isTest = task === "test";
  return {
    ...step,
    command: "vp",
    label: `${step.label} (${name})`,
    workspaceTask: task,
    args: isTest
      ? fullCiWorkspaceTestArgs(name)
      : ["run", "--filter", name, "--fail-if-no-match", "--concurrency-limit", "1", task],
    ...(isTest && name === "@t3tools/desktop" ? { dependsOn: ["Ensure Electron runtime"] } : {}),
  };
}

/** Recursive task execution stops at the first failed workspace, even with --parallel. */
export function resolveCollectedCiSteps(
  repoRoot: string,
  steps: ReadonlyArray<LocalCiStep>,
  listingTimeoutMs = VITE_TASK_LISTING_TIMEOUT_MS,
): ReadonlyArray<LocalCiStep> {
  const workspaceScripts = readWorkspaceManifestScripts(repoRoot);
  const { workspaceTasks: tasks, usesEffectCheck } = readFullCiTasks(
    repoRoot,
    workspaceScripts,
    listingTimeoutMs,
  );
  const listed = new Set(tasks.map(({ packageName, task }) => `${packageName}#${task}`));
  const uncovered = tasks.filter(
    ({ task }) =>
      !steps.some(
        (step) => step.kind === "command" && WORKSPACE_TASK_BY_STEP_LABEL.get(step.label) === task,
      ),
  );
  if (uncovered.length) {
    throw new Error(
      `Full CI task coverage is incomplete: ${uncovered.map(({ packageName, task }) => `${packageName}#${task}`).join(", ")}.`,
    );
  }
  const workspaceNames = [...workspaceScripts.keys()];
  return steps.flatMap((step): LocalCiStep[] => {
    if (step.kind !== "command") return [step];
    if (usesEffectCheck && step.label === FORMAT_AND_LINT_LABEL) {
      return [{ ...step, args: ["run", "check"] }];
    }
    const task = WORKSPACE_TASK_BY_STEP_LABEL.get(step.label);
    if (!task) return [step];
    return workspaceNames
      .filter((name) => listed.has(`${name}#${task}`))
      .map((name) => createWorkspaceCiStep(step, name, task));
  });
}

export function verifyPreloadBundle(repoRoot: string): void {
  const preloadPath = NodePath.resolve(repoRoot, PRELOAD_PATH);
  if (!NodeFS.existsSync(preloadPath)) {
    throw new Error(`Expected desktop preload bundle at ${PRELOAD_PATH}.`);
  }

  const contents = NodeFS.readFileSync(preloadPath, "utf8");
  for (const expectedExport of PRELOAD_EXPECTED_EXPORTS) {
    if (!contents.includes(expectedExport)) {
      throw new Error(`Desktop preload bundle is missing '${expectedExport}'.`);
    }
  }
}

export function parsePrePushUpdates(input: string): ReadonlyArray<PrePushUpdate> {
  return input
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const fields = line.split(/\s+/);
      if (fields.length !== 4) {
        throw new Error(`Invalid pre-push update: ${line}`);
      }
      const [localRef, localSha, remoteRef, remoteSha] = fields;
      return {
        localRef: localRef!,
        localSha: localSha!,
        remoteRef: remoteRef!,
        remoteSha: remoteSha!,
      };
    });
}

export function assertPrePushTargetsHead(
  updates: ReadonlyArray<PrePushUpdate>,
  headCommit: string,
): boolean {
  if (!hasPrePushBranchCommit(updates)) return false;
  const commits = updates
    .filter(({ remoteRef }) => remoteRef.startsWith("refs/heads/"))
    .map(({ localSha }) => localSha)
    .filter((localSha) => !/^0+$/.test(localSha));
  const mismatched = commits.find((commit) => commit !== headCommit);
  if (mismatched) {
    throw new Error(
      `Pre-push Quick CI only supports refs at the checked-out HEAD ${headCommit}; received ${mismatched}. Push refs separately.`,
    );
  }
  return true;
}

export function hasPrePushBranchCommit(updates: ReadonlyArray<PrePushUpdate>): boolean {
  if (updates.length === 0) {
    throw new Error("The pre-push hook did not receive any ref updates.");
  }
  return updates.some(
    ({ localSha, remoteRef }) => remoteRef.startsWith("refs/heads/") && !/^0+$/.test(localSha),
  );
}

export function resolveQuickCiBase(branchName: string): QuickCiBase {
  const upstreamWorkstream =
    branchName === UPSTREAM_BASE_BRANCH ||
    branchName.startsWith("fix/") ||
    branchName.startsWith("feat/");
  const remote = upstreamWorkstream ? UPSTREAM_REMOTE : LASTCODE_ORIGIN_REMOTE;
  const branch = upstreamWorkstream ? UPSTREAM_BASE_BRANCH : LASTCODE_BASE_BRANCH;
  return {
    branch,
    remote,
    remoteRef: `refs/remotes/${remote}/${branch}`,
  };
}

export function resolveQuickCiReceiptPath(commonGitDir: string, commit: string): string {
  return NodePath.resolve(commonGitDir, "lastcode-ci", "quick", `${commit}.json`);
}

export function writeQuickCiReceipt(
  commonGitDir: string,
  receipt: Omit<QuickCiReceipt, "schemaVersion" | "gateVersion">,
): string {
  const receiptPath = resolveQuickCiReceiptPath(commonGitDir, receipt.commit);
  NodeFS.mkdirSync(NodePath.dirname(receiptPath), { recursive: true });
  const pendingPath = `${receiptPath}.${NodeCrypto.randomUUID()}.tmp`;
  NodeFS.writeFileSync(
    pendingPath,
    `${JSON.stringify(
      {
        schemaVersion: 1,
        gateVersion: QUICK_CI_GATE_VERSION,
        ...receipt,
      } satisfies QuickCiReceipt,
      null,
      2,
    )}\n`,
  );
  try {
    NodeFS.renameSync(pendingPath, receiptPath);
  } finally {
    NodeFS.rmSync(pendingPath, { force: true });
  }
  return receiptPath;
}

function hasQuickCiReceiptFields(value: Partial<QuickCiReceipt>, commit: string): boolean {
  if (value.schemaVersion !== 1) return false;
  if (value.gateVersion !== QUICK_CI_GATE_VERSION) return false;
  if (value.commit !== commit) return false;
  if (typeof value.baseCommit !== "string") return false;
  if (typeof value.baseRef !== "string") return false;
  return typeof value.completedAt === "string";
}

export function readQuickCiReceipt(
  commonGitDir: string,
  commit: string,
): QuickCiReceipt | undefined {
  const receiptPath = resolveQuickCiReceiptPath(commonGitDir, commit);
  if (!NodeFS.existsSync(receiptPath)) return undefined;

  const value = JSON.parse(NodeFS.readFileSync(receiptPath, "utf8")) as Partial<QuickCiReceipt>;
  // Obsolete gates are cache misses before remaining validation.
  // Current malformed receipts and native file/JSON/property errors must still propagate.
  if (value.schemaVersion === 1 && value.gateVersion !== QUICK_CI_GATE_VERSION) return undefined;
  if (!hasQuickCiReceiptFields(value, commit)) {
    throw new Error(`Invalid Quick CI receipt at ${receiptPath}.`);
  }
  return value as QuickCiReceipt;
}

export function hasMatchingQuickCiReceipt(
  commonGitDir: string,
  commit: string,
  baseCommit: string,
  baseRef: string,
): boolean {
  const receipt = readQuickCiReceipt(commonGitDir, commit);
  return receipt?.baseCommit === baseCommit && receipt.baseRef === baseRef;
}

export function resolveFullCiStampPath(commonGitDir: string, commit: string): string {
  return NodePath.resolve(commonGitDir, "lastcode-ci", `${commit}.json`);
}

export function writeFullCiStamp(
  commonGitDir: string,
  stamp: Omit<FullCiStamp, "schemaVersion">,
): string {
  const stampPath = resolveFullCiStampPath(commonGitDir, stamp.commit);
  NodeFS.mkdirSync(NodePath.dirname(stampPath), { recursive: true });
  NodeFS.writeFileSync(
    stampPath,
    `${JSON.stringify({ schemaVersion: 2, ...stamp } satisfies FullCiStamp, null, 2)}\n`,
  );
  return stampPath;
}

// Keep validation lazy and ordered; array contexts are valid stamp objects.
function isFullCiStampValid(value: Partial<FullCiStamp>, commit: string): boolean {
  if (value.schemaVersion !== 2 || value.commit !== commit) return false;
  if (typeof value.context !== "object" || value.context === null) return false;
  return typeof value.completedAt === "string";
}

export function readFullCiStamp(commonGitDir: string, commit: string): FullCiStamp | undefined {
  const stampPath = resolveFullCiStampPath(commonGitDir, commit);
  if (!NodeFS.existsSync(stampPath)) return undefined;

  const value = JSON.parse(NodeFS.readFileSync(stampPath, "utf8")) as Partial<FullCiStamp>;
  if (!isFullCiStampValid(value, commit)) {
    throw new Error(`Invalid LastCode CI stamp at ${stampPath}.`);
  }
  return value as FullCiStamp;
}

export function assertFullCiStamp(
  commonGitDir: string,
  commit: string,
  baseCommit: string,
): FullCiStamp {
  const stamp = readFullCiStamp(commonGitDir, commit);
  if (!stamp) {
    throw new Error(`Commit ${commit} has not passed full local CI. Run: pnpm lastcode:ci`);
  }
  if (stamp.context.kind !== "pull-request" || stamp.context.baseCommit !== baseCommit) {
    throw new Error(
      `Full local CI was not run against the current ${LASTCODE_BASE_BRANCH} commit ${baseCommit}. Rebase and rerun: pnpm lastcode:ci`,
    );
  }
  return stamp;
}

function matchesCheckpointContext(
  context: FullCiStamp["context"],
  checkpointTag: string,
  upstreamCommit: string,
): boolean {
  if (context.kind !== "checkpoint") return false;
  return context.checkpointTag === checkpointTag && context.upstreamCommit === upstreamCommit;
}

export function assertCheckpointCiStamp(
  commonGitDir: string,
  commit: string,
  checkpointTag: string,
  upstreamCommit: string,
): FullCiStamp {
  const stamp = readFullCiStamp(commonGitDir, commit);
  if (!stamp) {
    throw new Error(
      `Installable ${checkpointTag} at ${commit} has not passed full local CI. Run: pnpm lastcode:ci --checkpoint ${checkpointTag}`,
    );
  }
  if (!matchesCheckpointContext(stamp.context, checkpointTag, upstreamCommit)) {
    throw new Error(
      `Full local CI stamp for ${commit} does not match installable ${checkpointTag}. Rerun: pnpm lastcode:ci --checkpoint ${checkpointTag}`,
    );
  }
  return stamp;
}

async function runGitWithCancellation(
  repoRoot: string,
  args: ReadonlyArray<string>,
  signal: AbortSignal,
): Promise<string> {
  signal.throwIfAborted();
  const inheritedEnv = cleanGitEnvironment(process.env);
  return new Promise((resolve, reject) => {
    // These read-only guards need a captured Git child, not another CI worker.
    // Await close even on cancellation so cleanup precedes lease release.
    const child = NodeChildProcess.spawn("git", [...args], {
      cwd: repoRoot,
      env: {
        ...inheritedEnv,
        PATH: `${NodePath.resolve(repoRoot, "node_modules/.bin")}${NodePath.delimiter}${inheritedEnv.PATH ?? ""}`,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let spawnError: Error | undefined;
    let terminationTimer: ReturnType<typeof NodeTimers.setTimeout> | undefined;
    const abort = () => {
      child.kill("SIGTERM");
      terminationTimer = NodeTimers.setTimeout(() => child.kill("SIGKILL"), 2_000);
    };
    child.stdout.on("data", (data: Buffer) => {
      stdout += data.toString();
    });
    child.stderr.on("data", (data: Buffer) => {
      stderr += data.toString();
    });
    child.once("error", (error) => {
      spawnError = error;
    });
    child.once("close", (code) => {
      signal.removeEventListener("abort", abort);
      if (terminationTimer !== undefined) NodeTimers.clearTimeout(terminationTimer);
      if (signal.aborted) return reject(signal.reason ?? new Error("Local CI cancelled."));
      if (spawnError) return reject(spawnError);
      if (code !== 0) {
        return reject(
          new Error(
            `git ${args.join(" ")} failed with exit code ${code ?? "unknown"}.\n${stderr.trim()}`,
          ),
        );
      }
      resolve(stdout.trim());
    });
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
}

export function resolveCommonGitDir(repoRoot: string): string {
  return runGit(repoRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
}

function readCoreBare(repoRoot: string, configPath: string): string {
  return runProcess(
    repoRoot,
    "git",
    ["config", "--file", configPath, "--bool", "--get", "core.bare"],
    {
      capture: true,
    },
  );
}

function readConfigEntries(repoRoot: string, configPath: string): ReadonlyArray<string> {
  return runProcess(repoRoot, "git", ["config", "--file", configPath, "--null", "--list"], {
    capture: true,
  })
    .split("\0")
    .filter((entry) => entry.length > 0);
}

function readProtectedConfig(entries: ReadonlyArray<string>): string {
  return entries.filter((entry) => !entry.startsWith("branch.")).join("\0");
}

function readBranchConfig(
  entries: ReadonlyArray<string>,
): Readonly<Record<string, ReadonlyArray<string>>> {
  const config: Record<string, Array<string>> = {};
  for (const entry of entries) {
    if (!entry.startsWith("branch.")) continue;
    const separator = entry.indexOf("\n");
    const key = separator < 0 ? entry : entry.slice(0, separator);
    const value = separator < 0 ? "" : entry.slice(separator + 1);
    (config[key] ??= []).push(value);
  }
  return config;
}

function readLocalBranches(repoRoot: string): ReadonlySet<string> {
  return new Set(
    runGit(repoRoot, ["for-each-ref", "--format=%(refname:strip=2)", "refs/heads/"])
      .split("\n")
      .filter((branch) => branch.length > 0),
  );
}

export function captureRepositoryIntegrity(repoRoot: string): RepositoryIntegritySnapshot {
  const commonGitDir = resolveCommonGitDir(repoRoot);
  const configPath = NodePath.join(commonGitDir, "config");
  const coreBare = readCoreBare(repoRoot, configPath);
  if (coreBare !== "false") {
    throw new Error(
      `Refusing local CI because the shared repository config reports core.bare=${coreBare || "unset"}. Inspect ${configPath} before continuing.`,
    );
  }
  const configEntries = readConfigEntries(repoRoot, configPath);
  return {
    branchConfig: readBranchConfig(configEntries),
    commonGitDir,
    configPath,
    localBranches: readLocalBranches(repoRoot),
    protectedConfig: readProtectedConfig(configEntries),
  };
}

export function prepareLocalCiRepository(cwd = process.cwd()): PreparedLocalCiRepository {
  // Validate the shared config before asking Git for a worktree root. A damaged
  // core.bare setting makes --show-toplevel fail before we can name the config.
  const integrity = captureRepositoryIntegrity(cwd);
  return { integrity, repoRoot: resolveRepoRoot(cwd) };
}

export async function assertRepositoryIntegrity(
  repoRoot: string,
  before: RepositoryIntegritySnapshot,
  signal: AbortSignal = new AbortController().signal,
): Promise<void> {
  const coreBare = await runGitWithCancellation(
    repoRoot,
    ["config", "--file", before.configPath, "--bool", "--get", "core.bare"],
    signal,
  );
  if (coreBare !== "false") {
    throw new Error(
      `Shared repository integrity changed during local CI: core.bare=${coreBare || "unset"}. Stop and inspect ${before.configPath}.`,
    );
  }
  const configEntries = (
    await runGitWithCancellation(
      repoRoot,
      ["config", "--file", before.configPath, "--null", "--list"],
      signal,
    )
  )
    .split("\0")
    .filter((entry) => entry.length > 0);
  const protectedConfig = readProtectedConfig(configEntries);
  if (protectedConfig !== before.protectedConfig) {
    throw new Error(
      `Shared repository integrity changed during local CI: protected settings in ${before.configPath} were modified. Stop and inspect the config before continuing.`,
    );
  }
  const branchConfig = readBranchConfig(configEntries);
  const localBranches = new Set(
    (
      await runGitWithCancellation(
        repoRoot,
        ["for-each-ref", "--format=%(refname:strip=2)", "refs/heads/"],
        signal,
      )
    )
      .split("\n")
      .filter((branch) => branch.length > 0),
  );
  for (const [key, values] of Object.entries(before.branchConfig)) {
    if (JSON.stringify(branchConfig[key]) !== JSON.stringify(values)) {
      const branch = key.slice("branch.".length, key.lastIndexOf("."));
      // Renaming or deleting a sibling branch removes its shared config keys.
      if (
        branchConfig[key] === undefined &&
        before.localBranches.has(branch) &&
        !localBranches.has(branch)
      ) {
        continue;
      }
      throw new Error(
        `Shared repository integrity changed during local CI: existing branch setting ${key} in ${before.configPath} was modified. Stop and inspect the config before continuing.`,
      );
    }
  }
  const commonGitDir = await runGitWithCancellation(
    repoRoot,
    ["rev-parse", "--path-format=absolute", "--git-common-dir"],
    signal,
  );
  if (commonGitDir !== before.commonGitDir) {
    throw new Error(
      `Shared repository integrity changed during local CI: common Git directory moved from ${before.commonGitDir} to ${commonGitDir}.`,
    );
  }
}

export async function writeVerifiedFullCiStamp(
  repoRoot: string,
  integrity: RepositoryIntegritySnapshot,
  stamp: Omit<FullCiStamp, "schemaVersion">,
  signal: AbortSignal = new AbortController().signal,
): Promise<string> {
  await assertRepositoryIntegrity(repoRoot, integrity, signal);
  signal.throwIfAborted();
  return writeFullCiStamp(integrity.commonGitDir, stamp);
}

export async function writeVerifiedQuickCiReceipt(
  repoRoot: string,
  integrity: RepositoryIntegritySnapshot,
  receipt: Omit<QuickCiReceipt, "schemaVersion" | "gateVersion">,
  signal: AbortSignal = new AbortController().signal,
): Promise<string> {
  await assertRepositoryIntegrity(repoRoot, integrity, signal);
  signal.throwIfAborted();
  return writeQuickCiReceipt(integrity.commonGitDir, receipt);
}

async function assertCleanWorktreeWithCancellation(
  repoRoot: string,
  signal: AbortSignal,
): Promise<void> {
  const status = await runGitWithCancellation(
    repoRoot,
    ["status", "--porcelain", "--untracked-files=all"],
    signal,
  );
  if (status) {
    throw new Error(`Working tree must be clean for local CI.\n${status}`);
  }
}

function printPlan(mode: LocalCiMode, steps: ReadonlyArray<LocalCiStep>): void {
  console.log(`[lastcode:ci] ${mode} local CI plan:`);
  for (const step of steps) {
    const command =
      step.kind === "command"
        ? `: ${step.command} ${step.args.join(" ")}`
        : step.kind === "diff-whitespace"
          ? `: git diff --check <base>...<head>`
          : "";
    console.log(`- ${step.label}${command}`);
  }
}

function resolveCiCommandEnvironment(
  step: CommandStep,
  repoRoot: string,
  transferOutputDirectory: string,
  isolatedGitConfigPath: string,
) {
  const rustToolchainBin = step.rustToolchainPath
    ? NodePath.dirname(
        runProcess(repoRoot, "rustup", ["which", "cargo", "--toolchain", "stable"], {
          capture: true,
        }),
      )
    : undefined;
  return cleanGitEnvironment({
    ...process.env,
    NODE_COMPILE_CACHE:
      process.env.NODE_COMPILE_CACHE ??
      (process.env.NODE_V8_COVERAGE
        ? undefined
        : NodePath.join(transferOutputDirectory, "node-compile-cache")),
    ...(step.isolatedGitConfig
      ? {
          GIT_CONFIG_GLOBAL: isolatedGitConfigPath,
          GIT_CONFIG_NOSYSTEM: "1",
        }
      : {}),
    ...(step.rustToolchainPath && rustToolchainBin
      ? { PATH: `${rustToolchainBin}${NodePath.delimiter}${process.env.PATH ?? ""}` }
      : {}),
    ...(step.transferBudgetOutput
      ? {
          T3CODE_TRANSFER_BUDGET_REPORT_PATH: NodePath.join(
            transferOutputDirectory,
            "t3code-transfer-budget.md",
          ),
          T3CODE_TRANSFER_BUDGET_RESULT_PATH: NodePath.join(
            transferOutputDirectory,
            "thread-transfer-result.json",
          ),
        }
      : {}),
  });
}

async function executeLocalCi(
  options: LocalCiOptions,
  repoRoot: string,
  policy: LastCodeLocalCiSettings,
  repositoryIntegrity: RepositoryIntegritySnapshot,
  signal: AbortSignal,
  prePushUpdates?: ReadonlyArray<PrePushUpdate>,
): Promise<void> {
  await assertCleanWorktreeWithCancellation(repoRoot, signal);
  const commitBefore = runGit(repoRoot, ["rev-parse", "HEAD"]);
  let baseCommit: string | undefined;
  let quickBase: QuickCiBase | undefined;
  let checkpointContext: Extract<FullCiStamp["context"], { kind: "checkpoint" }> | undefined;
  const assertCandidatePins = () => {
    const candidate = options.candidate;
    if (!candidate) return;
    if (candidate.commit !== commitBefore) {
      throw new Error(`HEAD ${commitBefore} does not match candidate ${candidate.commit}.`);
    }
    const upstreamTag = parseLastCodeInstallableTag(candidate.checkpointTag)!.nightly.tag;
    if (runGit(repoRoot, ["rev-parse", `${upstreamTag}^{commit}`]) !== candidate.upstreamCommit) {
      throw new Error(`Candidate upstream ${upstreamTag} changed; inspect and select again.`);
    }
    if (runGit(repoRoot, ["tag", "--list", candidate.checkpointTag])) {
      throw new Error(`Candidate tag ${candidate.checkpointTag} already exists; use --checkpoint.`);
    }
    runGit(repoRoot, ["cat-file", "-e", `${candidate.sourceCommit}^{commit}`]);
  };
  if (options.mode === "full") {
    if (options.candidate) {
      assertCandidatePins();
      const { checkpointTag, upstreamCommit } = options.candidate;
      const upstreamTag = parseLastCodeInstallableTag(checkpointTag)!.nightly.tag;
      assertBaseIsAncestor(repoRoot, upstreamCommit, commitBefore, upstreamTag);
      checkpointContext = { kind: "checkpoint", checkpointTag, upstreamCommit, upstreamTag };
    } else if (options.checkpointTag) {
      const installable = parseLastCodeInstallableTag(options.checkpointTag);
      if (!installable)
        throw new Error(`Invalid LastCode installable tag '${options.checkpointTag}'.`);
      const upstreamTag = installable.nightly.tag;
      const checkpointCommit = runGit(repoRoot, ["rev-parse", `${options.checkpointTag}^{commit}`]);
      if (checkpointCommit !== commitBefore) {
        throw new Error(
          `HEAD ${commitBefore} does not match checkpoint ${options.checkpointTag} at ${checkpointCommit}.`,
        );
      }
      const upstreamCommit = runGit(repoRoot, ["rev-parse", `${upstreamTag}^{commit}`]);
      assertBaseIsAncestor(repoRoot, upstreamCommit, commitBefore);
      checkpointContext = {
        kind: "checkpoint",
        checkpointTag: options.checkpointTag,
        upstreamCommit,
        upstreamTag,
      };
    } else {
      runProcess(repoRoot, "git", ["fetch", LASTCODE_ORIGIN_REMOTE, LASTCODE_BASE_BRANCH]);
      baseCommit = runGit(repoRoot, [
        "rev-parse",
        `refs/remotes/${LASTCODE_ORIGIN_REMOTE}/${LASTCODE_BASE_BRANCH}`,
      ]);
      assertBaseIsAncestor(repoRoot, baseCommit, commitBefore);
    }
  } else {
    const branchName = runGit(repoRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
    quickBase = resolveQuickCiBase(branchName);
    if (!options.prePush) {
      runProcess(repoRoot, "git", ["fetch", quickBase.remote, quickBase.branch]);
    }
    baseCommit = runGit(repoRoot, ["rev-parse", quickBase.remoteRef]);
    assertBaseIsAncestor(
      repoRoot,
      baseCommit,
      commitBefore,
      `${quickBase.remote}/${quickBase.branch}`,
    );

    if (options.prePush) {
      if (!prePushUpdates) throw new Error("Missing pre-push ref updates.");
      assertPrePushTargetsHead(prePushUpdates, commitBefore);
      if (
        quickBase.branch === LASTCODE_BASE_BRANCH &&
        prePushUpdates.some(
          ({ localSha, remoteRef }) =>
            localSha === commitBefore &&
            remoteRef.startsWith("refs/heads/") &&
            remoteRef !== `refs/heads/${LASTCODE_BASE_BRANCH}` &&
            remoteRef !== `refs/heads/${UPSTREAM_BASE_BRANCH}`,
        )
      ) {
        const { validateCarryBranchAssignments } = await import("./lastcode-carry-ci.ts");
        validateCarryBranchAssignments(repoRoot, baseCommit, commitBefore);
      }
    }
  }

  const assertCheckoutUnchanged = async (headError: string, baseError: string) => {
    await assertCleanWorktreeWithCancellation(repoRoot, signal);
    if ((await runGitWithCancellation(repoRoot, ["rev-parse", "HEAD"], signal)) !== commitBefore) {
      throw new Error(headError);
    }
    if (
      quickBase &&
      (await runGitWithCancellation(repoRoot, ["rev-parse", quickBase.remoteRef], signal)) !==
        baseCommit
    ) {
      throw new Error(baseError);
    }
  };
  const reuseReceipt = async () => {
    signal.throwIfAborted();
    await assertCheckoutUnchanged(
      "HEAD changed before local CI receipt reuse. Run Quick CI again.",
      "The Quick CI base changed before receipt reuse. Run Quick CI again.",
    );
    if (!quickBase || !baseCommit) return false;
    if (
      !hasMatchingQuickCiReceipt(
        repositoryIntegrity.commonGitDir,
        commitBefore,
        baseCommit,
        quickBase.remoteRef,
      )
    ) {
      return false;
    }
    await assertRepositoryIntegrity(repoRoot, repositoryIntegrity, signal);
    signal.throwIfAborted();
    console.log(
      `[lastcode:ci] Reusing Quick CI receipt for ${commitBefore} against ${baseCommit}.`,
    );
    console.log(formatLocalCiSummary("quick", commitBefore, baseCommit));
    lastCodeAction.result({
      outcome: "success",
      summary: `Reused Quick CI for ${commitBefore}`,
      subject: { type: "commit", id: commitBefore, revision: commitBefore },
      facts: { mode: "quick", baseCommit, reused: "true" },
    });
    return true;
  };
  // Git operations above block the event loop. Dispatch a pending signal before
  // treating a cached receipt as a successful run.
  await NodeTimersPromises.setImmediate();
  signal.throwIfAborted();
  if (await reuseReceipt()) return;

  const quickCiMode =
    options.mode === "full" || options.requireLocal ? "local" : policy.quickCiMode;
  const deferToGitHub = async (reason: "configured" | "busy") => {
    await assertRepositoryIntegrity(repoRoot, repositoryIntegrity, signal);
    await assertCheckoutUnchanged(
      "HEAD changed before deferring Quick CI. Try the push again.",
      "The Quick CI base changed before deferral. Try the push again.",
    );
    signal.throwIfAborted();
    const summary =
      reason === "busy"
        ? "Local CI capacity is busy; deferring Quick CI to required GitHub checks."
        : "GitHub-only mode selected; local Quick CI is optional.";
    console.log(`[lastcode:ci] Summary: ${summary}`);
    lastCodeAction.result({
      outcome: "attention",
      reason: "github-ci-required",
      summary,
      subject: { type: "commit", id: commitBefore, revision: commitBefore },
      facts: {
        mode: "quick",
        baseCommit: baseCommit!,
        validation: "github-only",
        skipReason: reason,
      },
    });
  };
  if (quickCiMode === "github") {
    await deferToGitHub("configured");
    return;
  }
  const budgetOptions = {
    policy,
    repoRoot,
    signal,
    onWaiting: (summary: string) => {
      console.log(`[lastcode:ci] ${summary}`);
      lastCodeAction.progress({ state: "waiting", phase: "ci-budget", summary });
    },
  };
  const lease =
    quickCiMode === "auto"
      ? await tryAcquireLocalCiBudget(budgetOptions)
      : await acquireLocalCiBudget(budgetOptions);
  if (lease === undefined) {
    await deferToGitHub("busy");
    return;
  }
  try {
    signal.throwIfAborted();
    await assertCheckoutUnchanged(
      "HEAD changed while waiting for local CI capacity. Run Quick CI again.",
      "The Quick CI base changed while waiting for capacity. Run Quick CI again.",
    );
    // Another invocation may have completed this exact validation while we queued.
    if (await reuseReceipt()) return;
    if (policy.backgroundPriority) NodeOS.setPriority(0, NodeOS.constants.priority.PRIORITY_LOW);
    const scope =
      quickBase && baseCommit ? resolveQuickCiScope(repoRoot, baseCommit, commitBefore) : undefined;
    if (scope) console.log(`[lastcode:ci] Typecheck scope: ${scope.kind} (${scope.reason}).`);
    const plannedSteps = resolveLocalCiSteps(
      options.mode,
      scope,
      policy,
      repoRoot,
      checkpointContext?.upstreamCommit,
    );
    const steps =
      options.mode === "full" ? resolveCollectedCiSteps(repoRoot, plannedSteps) : plannedSteps;
    await NodeTimersPromises.setImmediate();
    signal.throwIfAborted();

    const transferOutputDirectory = NodeFS.mkdtempSync(
      NodePath.join(NodeOS.tmpdir(), "lastcode-local-ci-"),
    );
    const isolatedGitConfigPath = NodePath.join(transferOutputDirectory, "gitconfig");
    NodeFS.writeFileSync(isolatedGitConfigPath, isolatedCiGitConfig);
    const diagnosticDirectory =
      options.mode === "full"
        ? NodePath.join(
            repositoryIntegrity.commonGitDir,
            "lastcode-ci-diagnostics",
            NodeCrypto.randomUUID(),
          )
        : undefined;
    const reportPath = diagnosticDirectory && NodePath.join(diagnosticDirectory, "report.json");
    const results: CiStepResult[] = [];
    const retries = new Map<number, { files: string[]; result?: CiStepResult }>();
    const finalResults = () => results.map((result, index) => retries.get(index)?.result ?? result);
    let captureCheckpointTestFiles = false;
    const testReportPath = (index: number, retry: boolean) =>
      NodePath.join(transferOutputDirectory, `${index + 1}${retry ? ".retry" : ""}.tests.json`);
    const stepLogPath = (index: number, retry: boolean) =>
      diagnosticDirectory &&
      NodePath.join(diagnosticDirectory, `${index + 1}${retry ? ".retry" : ""}.log`);
    const reportAttempt = (result: CiStepResult | undefined, index: number, retry: boolean) => {
      const logPath = stepLogPath(index, retry);
      return {
        ...(result ?? { status: "pending" }),
        ...(logPath && NodeFS.existsSync(logPath) ? { logPath } : {}),
      };
    };
    const startedAt = new Date().toISOString();
    const toolingCommit = runGit(import.meta.dirname, ["rev-parse", "HEAD"]);
    const readToolingStatus = () =>
      runGitWithCancellation(
        import.meta.dirname,
        ["status", "--porcelain", "--untracked-files=all"],
        signal,
      );
    const writeDiagnostics = (
      status: "running" | "failed" | "passed" | "incomplete",
      error?: unknown,
    ) => {
      writeCiFailingSteps(finalResults());
      if (!diagnosticDirectory || !reportPath) return;
      NodeFS.mkdirSync(diagnosticDirectory, { recursive: true });
      const pendingReportPath = `${reportPath}.pending`;
      // Keep the readable owner report intact if a later write is interrupted.
      NodeFS.writeFileSync(
        pendingReportPath,
        `${JSON.stringify(
          {
            schemaVersion: 1,
            status,
            commit: commitBefore,
            toolingCommit,
            ownerPid: process.pid,
            context: options.candidate
              ? {
                  ...checkpointContext,
                  kind: "checkpoint-candidate",
                  sourceCommit: options.candidate.sourceCommit,
                }
              : (checkpointContext ?? { kind: "pull-request", baseCommit }),
            startedAt,
            ...(status !== "running" ? { finishedAt: new Date().toISOString() } : {}),
            ...(error !== undefined
              ? { error: error instanceof Error ? error.message : String(error) }
              : {}),
            runtime: {
              node: process.versions.node,
              icu: process.versions.icu,
              operatingSystem: NodeOS.type(),
              machine: NodeOS.machine(),
              locale: Intl.DateTimeFormat().resolvedOptions(),
              temporaryDirectory: NodeFS.realpathSync(NodeOS.tmpdir()),
            },
            steps: steps.map((step, index) => {
              const first = reportAttempt(results[index], index, false);
              const retry = retries.get(index);
              if (!retry) return { ...step, ...first };
              const second = {
                ...reportAttempt(retry.result, index, true),
                testFiles: retry.files,
              };
              return {
                ...step,
                ...(retry.result ? second : first),
                attempts: [first, second],
              };
            }),
          },
          null,
          2,
        )}\n`,
      );
      NodeFS.renameSync(pendingReportPath, reportPath);
    };
    writeDiagnostics("running");
    if (diagnosticDirectory) {
      try {
        pruneCiDiagnostics(NodePath.dirname(diagnosticDirectory), diagnosticDirectory);
      } catch (error) {
        console.warn("[lastcode:ci] Could not prune older validation reports:", error);
      }
    }
    if (reportPath) console.log(`[lastcode:ci] Validation report: ${reportPath}`);
    const noteDependencyUse = (step: CommandStep) => {
      // Planned Vite+ steps execute installed test/lint/build tools. Git-only
      // admission, status, wait and dry-run paths don't count as dependency use.
      if (step.command !== "vp") return;
      try {
        recordDependencyUse(repoRoot, Date.now());
      } catch {
        console.warn("[lastcode:ci] Could not record dependency use.");
      }
    };
    const executeCommandStep = async (
      step: CommandStep,
      logPath: string | undefined,
      testReport?: { path: string; firstReport?: string },
    ) => {
      const inheritedEnv = resolveCiCommandEnvironment(
        step,
        repoRoot,
        transferOutputDirectory,
        isolatedGitConfigPath,
      );
      const debugStage =
        step.command === "cargo" && step.args[0] === "test"
          ? createGeneratedBuildStage(repoRoot, "native/resource-monitor/target/debug")
          : null;
      noteDependencyUse(step);
      try {
        if (logPath) NodeFS.writeFileSync(logPath, "");
        await runCiProcess({
          cwd: repoRoot,
          command: step.command,
          args: step.args,
          signal,
          onSpawn: (pid) => lease.recordChild(pid),
          env: {
            ...inheritedEnv,
            LASTCODE_CHECKPOINT_TEST_REPORT: testReport?.path,
            LASTCODE_CHECKPOINT_FAILED_TEST_REPORT: testReport?.firstReport,
            VITE_LASTCODE_CHECKPOINT_MIN_TEST_TIMEOUT_MS:
              options.candidate && step.workspaceTask === "test"
                ? String(CHECKPOINT_TEST_TIMEOUT_FLOOR_MS)
                : undefined,
            ...(debugStage ? { CARGO_TARGET_DIR: debugStage.directory } : {}),
            GOMAXPROCS: String(policy.compilerThreads),
            PATH: `${NodePath.resolve(repoRoot, "node_modules/.bin")}${NodePath.delimiter}${inheritedEnv.PATH ?? ""}`,
          },
          ...(step.failureHelp ? { failureHelp: step.failureHelp } : {}),
          ...(step.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: step.idleTimeoutMs }),
          ...(logPath
            ? {
                output: process.stdout,
                onOutput: (output: string) => NodeFS.appendFileSync(logPath, output),
              }
            : {}),
        });
        debugStage?.publish(Date.now(), NodePath.join(debugStage.directory, "debug"));
      } finally {
        debugStage?.discard();
        noteDependencyUse(step);
      }
    };
    const executeStep = async (
      step: LocalCiStep,
      index: number,
      failedFiles?: ReturnType<typeof readCheckpointTestFiles>,
    ) => {
      signal.throwIfAborted();
      const retry = failedFiles !== undefined;
      const summary = retry ? `Retry failed files: ${step.label}` : step.label;
      console.log(`\n[lastcode:ci] ${index + 1}/${steps.length} ${summary}`);
      lastCodeAction.progress({
        state: "working",
        phase: step.kind,
        summary,
        current: index + 1,
        total: steps.length,
        unit: "step",
      });
      if (step.kind === "verify-preload") {
        try {
          verifyPreloadBundle(repoRoot);
        } catch (error) {
          throw new CiCommandFailure(error instanceof Error ? error.message : String(error), {
            cause: error,
          });
        }
        return;
      }
      if (step.kind === "diff-whitespace") {
        runProcess(repoRoot, "git", ["diff", "--check", `${baseCommit!}...${commitBefore}`]);
        return;
      }
      if (!captureCheckpointTestFiles || step.workspaceTask !== "test") {
        await executeCommandStep(step, stepLogPath(index, false));
        return;
      }
      const path = testReportPath(index, retry);
      const filter = [...new Set(failedFiles?.map((file) => file.path))];
      await executeCommandStep(
        {
          ...step,
          args: [
            ...step.args,
            "--reporter=default",
            `--reporter=${NodePath.join(import.meta.dirname, "lib", "lastcode-ci-test-reporter.ts")}`,
            ...filter,
          ],
        },
        stepLogPath(index, retry),
        { path, ...(retry ? { firstReport: testReportPath(index, false) } : {}) },
      );
      if (
        failedFiles &&
        !coversCheckpointTestFiles(readCheckpointTestFiles(path, "passed"), failedFiles)
      ) {
        throw new CiCommandFailure("The retry did not report every failed test file as passing.");
      }
    };
    const assertCandidateUnchanged = async () => {
      // Synchronous scope/Git-only runs must also dispatch pending cancellation
      // before publishing success. Revalidate the checkout after yielding.
      await NodeTimersPromises.setImmediate();
      signal.throwIfAborted();
      const commitAfter = await runGitWithCancellation(repoRoot, ["rev-parse", "HEAD"], signal);
      if (commitAfter !== commitBefore) {
        throw new Error(`HEAD changed during local CI (${commitBefore} -> ${commitAfter}).`);
      }
      assertCandidatePins();
      await assertCleanWorktreeWithCancellation(repoRoot, signal);
      if (
        quickBase &&
        (await runGitWithCancellation(repoRoot, ["rev-parse", quickBase.remoteRef], signal)) !==
          baseCommit
      ) {
        throw new Error("The Quick CI base changed during validation. Run Quick CI again.");
      }
      await assertRepositoryIntegrity(repoRoot, repositoryIntegrity, signal);
    };
    const assertRetryInputsUnchanged = async () => {
      await assertCandidateUnchanged();
      if (
        (await readToolingStatus()) ||
        (await runGitWithCancellation(import.meta.dirname, ["rev-parse", "HEAD"], signal)) !==
          toolingCommit
      ) {
        throw new Error("The validation tooling checkout changed during checkpoint Full CI.");
      }
    };
    const isCheckFailure = (error: unknown) => error instanceof CiCommandFailure;
    const reportResult = (result: CiStepResult, retry = false) => {
      writeDiagnostics("running");
      console.log(
        `[lastcode:ci] ${result.status}${retry ? " on retry" : ""}: ${result.label}${result.error ? `: ${result.error}` : ""}${result.blockedBy ? ` (blocked by ${result.blockedBy.join(", ")})` : ""}`,
      );
    };
    try {
      if (options.mode === "full") {
        captureCheckpointTestFiles = Boolean(options.candidate && !(await readToolingStatus()));
        await runCollectedCiSteps({
          steps,
          signal,
          execute: executeStep,
          isCheckFailure,
          onResult: (result) => {
            results.push(result);
            reportResult(result);
          },
        });
        await assertCandidateUnchanged();
        const failedIndices = results.flatMap((result, index) =>
          result.status === "failed" ? [index] : [],
        );
        const blocked = results.filter((result) => result.status === "blocked");
        if (
          captureCheckpointTestFiles &&
          blocked.length === 0 &&
          failedIndices.length > 0 &&
          failedIndices.length <= MAX_CHECKPOINT_FAILED_TEST_STEPS &&
          failedIndices.every((index) => {
            const step = steps[index];
            return (
              step?.kind === "command" &&
              step.workspaceTask === "test" &&
              results[index]?.exitCode === 1
            );
          })
        ) {
          const failedSteps = failedIndices.map((index) => ({
            index,
            files: readCheckpointTestFiles(testReportPath(index, false), "failed"),
          }));
          const unclassified = failedSteps.filter(
            ({ files }) =>
              files.length === 0 ||
              files.some(
                ({ path }) => !NodePath.normalize(path).startsWith(`${repoRoot}${NodePath.sep}`),
              ),
          );
          if (unclassified.length > 0) {
            console.log(
              `[lastcode:ci] Skipping retry because Vitest did not identify the failed test files for ${unclassified.map(({ index }) => steps[index]!.label).join(", ")}.`,
            );
          } else {
            // Keep the candidate, installed tools, and CI capacity owned by this run.
            await assertRetryInputsUnchanged();
            const recovered: string[] = [];
            for (const { index, files } of failedSteps) {
              const step = steps[index]!;
              const retry = {
                files: [...new Set(files.map(({ path }) => NodePath.relative(repoRoot, path)))],
              };
              retries.set(index, retry);
              writeDiagnostics("running");
              const result = await runCiStep(
                step.label,
                () => executeStep(step, index, files),
                signal,
                isCheckFailure,
              );
              retries.set(index, { ...retry, result });
              reportResult(result, true);
              await assertRetryInputsUnchanged();
              if (
                result.status === "passed" &&
                options.candidate &&
                diagnosticDirectory &&
                process.env.LASTCODE_CHECKPOINT_SUPERVISOR_RUN_ID
              ) {
                recovered.push(
                  `${result.label} (${retry.files.map((file) => `\`${file}\``).join(", ")})`,
                );
                retainCiRetryNotice(
                  diagnosticDirectory,
                  options.candidate.checkpointTag,
                  recovered,
                );
              }
            }
          }
        }
        const failed = finalResults().filter((result) => result.status === "failed");
        if (failed.length || blocked.length) {
          writeDiagnostics("failed");
          const summary = `Full CI found ${failed.length} failed and ${blocked.length} blocked checks. Report: ${reportPath}`;
          lastCodeAction.result({
            outcome: "attention",
            reason: "validation-failed",
            summary,
            subject: { type: "commit", id: commitBefore, revision: commitBefore },
            facts: {
              mode: "full",
              reportPath: reportPath!,
              failed: String(failed.length),
              blocked: String(blocked.length),
            },
          });
          throw new CiCommandFailure(summary);
        }
      } else {
        for (const [index, step] of steps.entries()) await executeStep(step, index);
      }
    } catch (error) {
      if (!(error instanceof CiCommandFailure)) writeDiagnostics("incomplete", error);
      throw error;
    } finally {
      NodeFS.rmSync(transferOutputDirectory, { recursive: true, force: true });
    }

    if (options.mode === "quick") await assertCandidateUnchanged();

    // Verify all owned checks have stopped, but keep capacity until the receipt
    // is published so a queued invocation can reuse the completed validation.
    lease.recordChild(undefined);

    if (options.mode === "full" && (baseCommit || checkpointContext)) {
      // Required evidence must finish before a stamp can authorize packaging.
      writeDiagnostics("passed");
      const stampPath = await writeVerifiedFullCiStamp(
        repoRoot,
        repositoryIntegrity,
        {
          commit: commitBefore,
          completedAt: new Date().toISOString(),
          context: checkpointContext ?? {
            kind: "pull-request",
            baseCommit: baseCommit!,
            baseRef: LASTCODE_BASE_BRANCH,
          },
        },
        signal,
      );
      lease.release();
      console.log(`\n[lastcode:ci] Full local CI passed for ${commitBefore}.`);
      console.log(`[lastcode:ci] Stamp: ${stampPath}`);
      console.log(formatLocalCiSummary("full", commitBefore));
      lastCodeAction.result({
        outcome: "success",
        summary: `Full local CI passed for ${commitBefore}`,
        subject: { type: "commit", id: commitBefore, revision: commitBefore },
        facts: { mode: "full", ...(reportPath ? { reportPath } : {}) },
      });
    } else if (options.mode === "quick" && baseCommit && quickBase) {
      const receiptPath = await writeVerifiedQuickCiReceipt(
        repoRoot,
        repositoryIntegrity,
        {
          commit: commitBefore,
          baseCommit,
          baseRef: quickBase.remoteRef,
          completedAt: new Date().toISOString(),
        },
        signal,
      );
      lease.release();
      console.log(`\n[lastcode:ci] Quick local CI passed for ${commitBefore}.`);
      console.log(`[lastcode:ci] Receipt: ${receiptPath}`);
      console.log(formatLocalCiSummary("quick", commitBefore, baseCommit));
      lastCodeAction.result({
        outcome: "success",
        summary: `Quick local CI passed for ${commitBefore}`,
        subject: { type: "commit", id: commitBefore, revision: commitBefore },
        facts: { mode: "quick", baseCommit },
      });
    }
  } finally {
    lease.release();
  }
}

async function runLocalCi(options: LocalCiOptions): Promise<void> {
  const prePushUpdates = options.prePush
    ? parsePrePushUpdates(NodeFS.readFileSync(0, "utf8"))
    : undefined;
  if (prePushUpdates && !hasPrePushBranchCommit(prePushUpdates)) {
    console.log("[lastcode:ci] No pushed branch commit requires Quick CI.");
    return;
  }
  assertSupportedNodeVersion();
  const { integrity: repositoryIntegrity, repoRoot } = prepareLocalCiRepository();
  const policy = await readLocalCiPolicy();
  if (options.dryRun) {
    let scope: QuickCiScope | undefined;
    if (options.mode === "quick") {
      const base = resolveQuickCiBase(
        runGit(repoRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"]),
      );
      scope = resolveQuickCiScope(
        repoRoot,
        runGit(repoRoot, ["rev-parse", base.remoteRef]),
        runGit(repoRoot, ["rev-parse", "HEAD"]),
      );
      console.log(`[lastcode:ci] Typecheck scope: ${scope.kind} (${scope.reason}).`);
    }
    const steps = resolveLocalCiSteps(
      options.mode,
      scope,
      policy,
      repoRoot,
      options.candidate?.upstreamCommit,
    );
    printPlan(
      options.mode,
      options.mode === "full" ? resolveCollectedCiSteps(repoRoot, steps) : steps,
    );
    return;
  }

  const controller = new AbortController();
  const interrupt = () => controller.abort(new Error("Local CI cancelled."));
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  try {
    await executeLocalCi(
      options,
      repoRoot,
      policy,
      repositoryIntegrity,
      controller.signal,
      prePushUpdates,
    );
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
    await assertRepositoryIntegrity(repoRoot, repositoryIntegrity);
  }
}

if (import.meta.main) {
  try {
    await runLocalCi(parseLocalCiOptions(process.argv.slice(2)));
  } catch (error) {
    console.error(formatLocalCiFailureSummary(error));
    process.exitCode = 1;
  }
}
