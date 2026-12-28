#!/usr/bin/env node

// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off globalTimers:off -- Host-side CI owns subprocesses and cancellation timers.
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
import { runCollectedCiSteps, type CiStepResult } from "./lib/lastcode-ci-collection.ts";
import { PUBLICATION_CHECKS } from "./lib/lastcode-publication-checks.ts";
import { pruneCiDiagnostics } from "./lib/lastcode-ci-diagnostics.ts";
import { recordDependencyUse } from "../packages/shared/src/dependencyActivity.ts";
import { createGeneratedBuildStage } from "../packages/shared/src/generatedBuildOwnership.ts";

export const LASTCODE_BASE_BRANCH = "lastcode/main";
export const LASTCODE_ORIGIN_REMOTE = "origin";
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

export function assertSupportedNodeVersion(version = process.versions.node): void {
  const [major = 0, minor = 0, patch = 0] = version.split(".").map(Number);
  const supported = major === 24 && (minor > 13 || (minor === 13 && patch >= 1));
  if (!supported) {
    throw new Error(
      `LastCode local CI requires Node ^24.13.1, received ${version}. Run it through the package script so mise selects the project runtime.`,
    );
  }
}

const QUICK_STEPS: ReadonlyArray<LocalCiStep> = [
  { kind: "diff-whitespace", label: "Diff whitespace" },
  { kind: "command", label: "Format and lint", command: "vp", args: ["check"] },
  { kind: "command", label: "Workspace typecheck", command: "vpr", args: ["typecheck"] },
];

const FULL_STEPS: ReadonlyArray<LocalCiStep> = [
  {
    kind: "command",
    label: "Ensure Electron runtime",
    command: "vp",
    args: ["run", "--filter", "@t3tools/desktop", "ensure:electron"],
  },
  { kind: "command", label: "Format and lint", command: "vp", args: ["check"] },
  { kind: "command", label: "Workspace typecheck", command: "vpr", args: ["typecheck"] },
  {
    kind: "command",
    label: "Workspace tests",
    command: "vp",
    args: [
      "run",
      "--recursive",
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

const CANDIDATE_COMMIT_FLAGS = ["--candidate-commit", "--upstream-commit", "--source-commit"];
const CANDIDATE_FLAGS = new Set(["--candidate", ...CANDIDATE_COMMIT_FLAGS]);

function resolveCheckpointCandidate(
  values: ReadonlyMap<string, string>,
  mode: LocalCiMode,
  checkpointTag: string | undefined,
): CheckpointCiCandidate | undefined {
  if (values.size === 0) return undefined;
  if (mode !== "full" || checkpointTag) {
    throw new Error("--candidate requires --full and cannot be combined with --checkpoint.");
  }
  for (const flag of CANDIDATE_FLAGS) {
    if (!values.has(flag)) throw new Error(`--candidate requires ${flag}.`);
  }
  const tag = values.get("--candidate")!;
  if (!parseLastCodeInstallableTag(tag)) {
    throw new Error(`Invalid LastCode candidate tag '${tag}'.`);
  }
  for (const flag of CANDIDATE_COMMIT_FLAGS) {
    if (!/^[\da-f]{40}$/i.test(values.get(flag)!)) {
      throw new Error(`${flag} requires a full commit ID.`);
    }
  }
  return {
    checkpointTag: tag,
    commit: values.get("--candidate-commit")!,
    upstreamCommit: values.get("--upstream-commit")!,
    sourceCommit: values.get("--source-commit")!,
  };
}

export function parseLocalCiOptions(argv: ReadonlyArray<string>): LocalCiOptions {
  let mode: LocalCiMode = "full";
  const flags = { dryRun: false, prePush: false, requireLocal: false };
  const booleanFlags = new Map<string | undefined, keyof typeof flags>([
    ["--dry-run", "dryRun"],
    ["--pre-push", "prePush"],
    ["--require-local", "requireLocal"],
  ]);
  let checkpointTag: string | undefined;
  const candidateValues = new Map<string, string>();

  // Value options consume the next token even when it looks like a flag. Scan errors
  // take precedence over the final mode restrictions, whose order is intentional.
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    switch (arg) {
      case "--":
        continue;
      case "--full":
        mode = "full";
        continue;
      case "--quick":
        mode = "quick";
        continue;
    }
    if (arg === "--checkpoint" || CANDIDATE_FLAGS.has(arg!)) {
      const value = argv[index + 1];
      if (!value) throw new Error(`Missing value for ${arg}.`);
      if (arg === "--checkpoint") checkpointTag = value;
      else candidateValues.set(arg!, value);
      index += 1;
      continue;
    }
    const flag = booleanFlags.get(arg);
    if (!flag) throw new Error(`Unknown argument '${arg}'.`);
    flags[flag] = true;
  }

  const { dryRun, prePush, requireLocal } = flags;
  if (prePush && mode !== "quick") {
    throw new Error("--pre-push is only supported with --quick.");
  }
  if (requireLocal && mode !== "quick") {
    throw new Error("--require-local is only supported with --quick.");
  }

  const candidate = resolveCheckpointCandidate(candidateValues, mode, checkpointTag);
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
  return [{ ...step, args: ["check", "--no-error-on-unmatched-pattern", ...paths] }];
}

export function resolveLocalCiSteps(
  mode: LocalCiMode,
  scope?: QuickCiScope,
  policy: LastCodeLocalCiSettings = DEFAULT_LASTCODE_LOCAL_CI_SETTINGS,
  repoRoot = process.cwd(),
): ReadonlyArray<LocalCiStep> {
  const steps = mode === "quick" ? QUICK_STEPS : FULL_STEPS;
  return steps.flatMap((step): LocalCiStep[] => {
    if (step.kind !== "command") return [step];
    if (step.label === "Workspace typecheck") {
      return resolveTypecheckStep(step, mode, scope, policy);
    }
    if (mode !== "quick") return [step];
    if (!scope) return [step];
    if (scope.kind === "full") return [step];
    if (step.label !== "Format and lint") return [step];
    return resolveChangedPathsStep(step, scope, repoRoot);
  });
}

interface WorkspaceCiTask {
  readonly packageName: string;
  readonly task: "typecheck" | "test";
}

// These release-critical workspaces must retain both checks even if discovery drops a task.
export const FULL_CI_ANCHOR_WORKSPACES = ["t3", "@t3tools/web", "@t3tools/desktop"] as const;

const ROOT_CI_WRAPPERS: Readonly<Record<string, string>> = {
  typecheck: "vp run -r --cache --concurrency-limit 4 typecheck",
  test: "vp run -r test",
};
const VITE_TASK_LISTING_TIMEOUT_MS = 30_000;

function readWorkspaceCiTasks(
  repoRoot: string,
  workspaceNames: ReadonlyMap<string, ReadonlySet<string>>,
  timeoutMs: number,
): WorkspaceCiTask[] {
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
    try {
      return parseViteTaskListing(result.stdout ?? "", workspaceNames);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`Full CI Vite+ task listing timed out after ${timeoutMs} ms: ${detail}`, {
        cause: error,
      });
    }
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
  return parseViteTaskListing(result.stdout, workspaceNames);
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

export function parseViteTaskListing(
  listing: string,
  workspaceNames: ReadonlyMap<string, ReadonlySet<string>>,
): WorkspaceCiTask[] {
  const tasks: WorkspaceCiTask[] = [];
  const seen = new Set<string>();
  for (const { specifier, command } of readViteTaskRows(listing)) {
    const separator = specifier.indexOf("#");
    if (separator < 0) {
      if (
        (specifier === "typecheck" || specifier === "test") &&
        command !== ROOT_CI_WRAPPERS[specifier]
      ) {
        throw new Error(
          `Full CI found an unsupported root ${specifier} task; collect it explicitly.`,
        );
      }
      continue;
    }
    const packageName = specifier.slice(0, separator);
    const task = specifier.slice(separator + 1);
    if (task !== "typecheck" && task !== "test") continue;
    if (!workspaceNames.has(packageName) || seen.has(specifier)) {
      throw new Error(`Full CI found an unknown or duplicate Vite+ task: ${specifier}.`);
    }
    seen.add(specifier);
    tasks.push({ packageName, task });
  }
  assertWorkspaceTaskCoverage(tasks, workspaceNames, seen);
  return tasks;
}

function assertWorkspaceTaskCoverage(
  tasks: ReadonlyArray<WorkspaceCiTask>,
  workspaceNames: ReadonlyMap<string, ReadonlySet<string>>,
  seen: ReadonlySet<string>,
): void {
  if (!tasks.length)
    throw new Error("Full CI found no workspace typecheck or test tasks in Vite+.");
  const requiredTasks = ["typecheck", "test"] as const;
  const missingKind = requiredTasks.find((task) => !tasks.some((entry) => entry.task === task));
  if (missingKind) {
    throw new Error(`Full CI Vite+ task listing has no workspace ${missingKind} tasks.`);
  }
  // Manifest scripts are independently known tasks; anchors also cover config-only tasks.
  for (const [name, scripts] of workspaceNames) {
    const missingTask = requiredTasks.find(
      (task) => scripts.has(task) && !seen.has(`${name}#${task}`),
    );
    if (missingTask) {
      throw new Error(`Full CI Vite+ task listing is missing ${name}#${missingTask}.`);
    }
  }
  for (const name of FULL_CI_ANCHOR_WORKSPACES) {
    const missingTask = requiredTasks.find((task) => !seen.has(`${name}#${task}`));
    if (missingTask) {
      throw new Error(`Full CI Vite+ task listing is missing required ${name}#${missingTask}.`);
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

/** Recursive task execution stops at the first failed workspace, even with --parallel. */
export function resolveCollectedCiSteps(
  repoRoot: string,
  steps: ReadonlyArray<LocalCiStep>,
  listingTimeoutMs = VITE_TASK_LISTING_TIMEOUT_MS,
): ReadonlyArray<LocalCiStep> {
  const workspaceScripts = readWorkspaceManifestScripts(repoRoot);
  const tasks = readWorkspaceCiTasks(repoRoot, workspaceScripts, listingTimeoutMs);
  const listed = new Set(tasks.map(({ packageName, task }) => `${packageName}#${task}`));
  const uncovered = tasks.filter(
    ({ task }) =>
      !steps.some(
        (step) =>
          step.kind === "command" &&
          step.label === (task === "test" ? "Workspace tests" : "Workspace typecheck"),
      ),
  );
  if (uncovered.length) {
    throw new Error(
      `Full CI task coverage is incomplete: ${uncovered.map(({ packageName, task }) => `${packageName}#${task}`).join(", ")}.`,
    );
  }
  const workspaceNames = [...workspaceScripts.keys()];
  return steps.flatMap((step): LocalCiStep[] => {
    const task =
      step.label === "Workspace tests"
        ? "test"
        : step.label === "Workspace typecheck"
          ? "typecheck"
          : undefined;
    if (!task || step.kind !== "command") return [step];
    return workspaceNames
      .filter((name) => listed.has(`${name}#${task}`))
      .map((name) => ({
        ...step,
        command: "vp",
        label: `${step.label} (${name})`,
        args: [
          "run",
          "--filter",
          name,
          "--fail-if-no-match",
          "--concurrency-limit",
          "1",
          task,
          ...(task === "test" ? ["--maxWorkers=2", "--maxConcurrency=1"] : []),
        ],
        ...(task === "test" && name === "@t3tools/desktop"
          ? { dependsOn: ["Ensure Electron runtime"] }
          : {}),
      }));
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
  if (
    stamp.context.kind !== "checkpoint" ||
    stamp.context.checkpointTag !== checkpointTag ||
    stamp.context.upstreamCommit !== upstreamCommit
  ) {
    throw new Error(
      `Full local CI stamp for ${commit} does not match installable ${checkpointTag}. Rerun: pnpm lastcode:ci --checkpoint ${checkpointTag}`,
    );
  }
  return stamp;
}

function runProcess(
  repoRoot: string,
  command: string,
  args: ReadonlyArray<string>,
  options: {
    readonly capture?: boolean;
    readonly env?: NodeJS.ProcessEnv;
    readonly failureHelp?: string;
  } = {},
): string {
  const inheritedEnv = cleanGitEnvironment(options.env ?? process.env);
  const result = NodeChildProcess.spawnSync(command, args, {
    cwd: repoRoot,
    encoding: "utf8",
    env: {
      ...inheritedEnv,
      PATH: `${NodePath.resolve(repoRoot, "node_modules/.bin")}${NodePath.delimiter}${inheritedEnv.PATH ?? ""}`,
    },
    stdio: options.capture ? ["ignore", "pipe", "pipe"] : "inherit",
  });

  if (result.error) throw result.error;
  if (result.status !== 0) {
    const stderr = options.capture ? result.stderr.trim() : "";
    const details = [
      `${command} ${args.join(" ")} failed with exit code ${result.status ?? "unknown"}.`,
      stderr,
      options.failureHelp ?? "",
    ].filter(Boolean);
    throw new CiCommandFailure(details.join("\n"));
  }

  return options.capture ? result.stdout.trim() : "";
}

export function runGit(repoRoot: string, args: ReadonlyArray<string>): string {
  return runProcess(repoRoot, "git", args, { capture: true });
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

export function resolveRepoRoot(cwd = process.cwd()): string {
  return runGit(cwd, ["rev-parse", "--show-toplevel"]);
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

export function assertCleanWorktree(repoRoot: string): void {
  const status = runGit(repoRoot, ["status", "--porcelain", "--untracked-files=all"]);
  if (status) {
    throw new Error(`Working tree must be clean for local CI.\n${status}`);
  }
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

export function assertBaseIsAncestor(
  repoRoot: string,
  baseCommit: string,
  commit: string,
  baseRef = LASTCODE_BASE_BRANCH,
): void {
  const result = NodeChildProcess.spawnSync(
    "git",
    ["merge-base", "--is-ancestor", baseCommit, commit],
    { cwd: repoRoot, env: cleanGitEnvironment(process.env), stdio: "ignore" },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `Current branch is not based on ${baseRef} at ${baseCommit}. Rebase it before running local CI.`,
    );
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
    const plannedSteps = resolveLocalCiSteps(options.mode, scope, policy, repoRoot);
    const steps =
      options.mode === "full" ? resolveCollectedCiSteps(repoRoot, plannedSteps) : plannedSteps;
    await NodeTimersPromises.setImmediate();
    signal.throwIfAborted();

    const transferOutputDirectory = NodeFS.mkdtempSync(
      NodePath.join(NodeOS.tmpdir(), "lastcode-local-ci-"),
    );
    const isolatedGitConfigPath = NodePath.join(transferOutputDirectory, "gitconfig");
    NodeFS.writeFileSync(
      isolatedGitConfigPath,
      [
        "[user]",
        "\tname = LastCode Local CI",
        "\temail = local-ci@lastcode.invalid",
        "[init]",
        "\tdefaultBranch = main",
        "",
      ].join("\n"),
    );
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
    const startedAt = new Date().toISOString();
    const toolingCommit = runGit(import.meta.dirname, ["rev-parse", "HEAD"]);
    const writeDiagnostics = (
      status: "running" | "failed" | "passed" | "incomplete",
      error?: unknown,
    ) => {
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
            steps: steps.map((step, index) => ({
              ...step,
              ...(results.find((result) => result.label === step.label) ?? { status: "pending" }),
              ...(NodeFS.existsSync(NodePath.join(diagnosticDirectory, `${index + 1}.log`))
                ? { logPath: NodePath.join(diagnosticDirectory, `${index + 1}.log`) }
                : {}),
            })),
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
    const executeCommandStep = async (step: CommandStep, index: number) => {
      const inheritedEnv = resolveCiCommandEnvironment(
        step,
        repoRoot,
        transferOutputDirectory,
        isolatedGitConfigPath,
      );
      const noteDependencyUse = () => {
        // Planned Vite+ steps execute installed test/lint/build tools. Git-only
        // admission, status, wait and dry-run paths don't count as dependency use.
        if (step.command !== "vp") return;
        try {
          recordDependencyUse(repoRoot, Date.now());
        } catch {
          console.warn("[lastcode:ci] Could not record dependency use.");
        }
      };
      const debugStage =
        step.command === "cargo" && step.args[0] === "test"
          ? createGeneratedBuildStage(repoRoot, "native/resource-monitor/target/debug")
          : null;
      noteDependencyUse();
      try {
        await runCiProcess({
          cwd: repoRoot,
          command: step.command,
          args: step.args,
          signal,
          onSpawn: (pid) => lease.recordChild(pid),
          env: {
            ...inheritedEnv,
            ...(debugStage ? { CARGO_TARGET_DIR: debugStage.directory } : {}),
            GOMAXPROCS: String(policy.compilerThreads),
            PATH: `${NodePath.resolve(repoRoot, "node_modules/.bin")}${NodePath.delimiter}${inheritedEnv.PATH ?? ""}`,
          },
          ...(step.failureHelp ? { failureHelp: step.failureHelp } : {}),
          ...(step.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: step.idleTimeoutMs }),
          ...(diagnosticDirectory
            ? {
                output: process.stdout,
                onOutput: (output: string) => {
                  NodeFS.appendFileSync(
                    NodePath.join(diagnosticDirectory, `${index + 1}.log`),
                    output,
                  );
                },
              }
            : {}),
        });
        debugStage?.publish(Date.now(), NodePath.join(debugStage.directory, "debug"));
      } finally {
        debugStage?.discard();
        noteDependencyUse();
      }
    };
    const executeStep = async (step: LocalCiStep, index: number) => {
      signal.throwIfAborted();
      console.log(`\n[lastcode:ci] ${index + 1}/${steps.length} ${step.label}`);
      lastCodeAction.progress({
        state: "working",
        phase: step.kind,
        summary: step.label,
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
      await executeCommandStep(step, index);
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
    try {
      if (options.mode === "full") {
        await runCollectedCiSteps({
          steps,
          signal,
          execute: executeStep,
          isCheckFailure: (error) => error instanceof CiCommandFailure,
          onResult: (result) => {
            results.push(result);
            writeDiagnostics("running");
            console.log(
              `[lastcode:ci] ${result.status}: ${result.label}${result.error ? `: ${result.error}` : ""}${result.blockedBy ? ` (blocked by ${result.blockedBy.join(", ")})` : ""}`,
            );
          },
        });
        await assertCandidateUnchanged();
        const failed = results.filter((result) => result.status === "failed");
        const blocked = results.filter((result) => result.status === "blocked");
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
    const steps = resolveLocalCiSteps(options.mode, scope, policy, repoRoot);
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
