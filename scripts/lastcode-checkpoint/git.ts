// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- Local Git orchestration intentionally uses host processes.
import * as NodeChildProcess from "node:child_process";
import { CiCommandFailure } from "../lib/lastcode-ci-process.ts";
import * as NodeFS from "node:fs";
import type { CarryBootstrap } from "../lastcode-carry-checkpoint.ts";
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";
import { recordCarryReplayStop } from "../lastcode-carry-replay.ts";

export function run(
  cwd: string,
  command: string,
  args: ReadonlyArray<string>,
  options: {
    readonly capture?: boolean;
    readonly allowFailure?: boolean;
    readonly environment?: NodeJS.ProcessEnv;
    readonly maxBuffer?: number;
    readonly failureStep?: string;
    readonly timeout?: number;
  } = {},
): string {
  const result = NodeChildProcess.spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    ...(options.environment ? { env: options.environment } : {}),
    ...(options.maxBuffer ? { maxBuffer: options.maxBuffer } : {}),
    ...(options.timeout ? { timeout: options.timeout } : {}),
    stdio: options.capture ? ["ignore", "pipe", "pipe"] : "inherit",
  });
  if (result.error) throw result.error;
  if (result.signal) throw new Error(`${command} terminated by ${result.signal}.`);
  if (result.status !== 0) {
    if (options.allowFailure) return "";
    const details = options.capture ? result.stderr.trim() : "";
    throw Object.assign(
      new CiCommandFailure(
        [
          `${command} ${args.join(" ")} failed with exit code ${result.status ?? "unknown"}.`,
          details,
        ]
          .filter(Boolean)
          .join("\n"),
      ),
      { failingSteps: options.failureStep ? [options.failureStep] : [] },
    );
  }
  return options.capture ? result.stdout.trim() : "";
}

export function git(
  repoRoot: string,
  args: ReadonlyArray<string>,
  options: {
    readonly allowFailure?: boolean;
    readonly cwd?: string;
    readonly maxBuffer?: number;
  } = {},
): string {
  return run(options.cwd ?? repoRoot, "git", args, {
    capture: true,
    ...(options.allowFailure ? { allowFailure: true } : {}),
    ...(options.maxBuffer ? { maxBuffer: options.maxBuffer } : {}),
  });
}

/**
 * Removes an automation-owned worktree after Git's own dirty and lock checks.
 * Git drops the worktree's metadata even when deleting its files fails midway, for example when
 * macOS writes `.DS_Store` into a directory Git is emptying. Once that metadata is gone the delete
 * has already begun, so finish it with retries instead of leaving an unregistered checkout behind.
 */
export function removeAutomationWorktree(
  repoRoot: string,
  worktree: string,
  removeWithGit = () => run(repoRoot, "git", ["worktree", "remove", worktree]),
): void {
  const gitDirectory = git(worktree, ["rev-parse", "--absolute-git-dir"], { cwd: worktree });
  try {
    removeWithGit();
  } catch (error) {
    if (NodeFS.existsSync(gitDirectory)) throw error;
    console.error(
      `[lastcode:checkpoint] Git unregistered ${worktree} but could not delete it; finishing the delete.`,
    );
    NodeFS.rmSync(worktree, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

export function fetchCarryReplayRefs(
  repoRoot: string,
  pushRemote: string,
  bootstrap: CarryBootstrap,
): void {
  run(repoRoot, "git", [
    "fetch",
    pushRemote,
    "refs/lastcode/carry-sources/*:refs/lastcode/carry-sources/*",
  ]);
  if (bootstrap.ref) {
    run(repoRoot, "git", ["fetch", pushRemote, `${bootstrap.ref}:${bootstrap.ref}`]);
  }
}

export function assertCarryBootstrapRef(repoRoot: string, bootstrap: CarryBootstrap): void {
  if (!bootstrap.ref) return;
  const actual = git(repoRoot, ["rev-parse", "--verify", `${bootstrap.ref}^{commit}`], {
    allowFailure: true,
  });
  if (!actual) {
    throw new Error(`Carry bootstrap ref ${bootstrap.ref} is unavailable.`);
  }
  if (actual !== bootstrap.head) {
    throw new Error(
      `Carry bootstrap ref ${bootstrap.ref} resolves to ${actual}, expected ${bootstrap.head}.`,
    );
  }
}

export function shouldContinueRerereRebase(input: {
  readonly rebaseInProgress: boolean;
  readonly unmergedPaths: ReadonlyArray<string>;
}): boolean {
  return input.rebaseInProgress && input.unmergedPaths.length === 0;
}

export function rerereRebaseMadeProgress(previous: string, current: string): boolean {
  return previous !== current;
}

export function rebaseInProgress(worktree: string): boolean {
  const gitDirectory = git(worktree, ["rev-parse", "--absolute-git-dir"], { cwd: worktree });
  return ["rebase-merge", "rebase-apply"].some((name) =>
    NodeFS.existsSync(NodePath.join(gitDirectory, name)),
  );
}

function unmergedPaths(worktree: string): ReadonlyArray<string> {
  return splitLines(git(worktree, ["diff", "--name-only", "--diff-filter=U"], { cwd: worktree }));
}

function rebaseProgress(worktree: string): string {
  const gitDirectory = git(worktree, ["rev-parse", "--absolute-git-dir"], { cwd: worktree });
  const state = [git(worktree, ["rev-parse", "HEAD"], { cwd: worktree })];
  for (const directory of ["rebase-merge", "rebase-apply"]) {
    for (const name of ["msgnum", "next", "stopped-sha", "git-rebase-todo", "done"]) {
      const path = NodePath.join(gitDirectory, directory, name);
      if (NodeFS.existsSync(path)) {
        state.push(`${directory}/${name}:${NodeFS.readFileSync(path, "utf8")}`);
      }
    }
  }
  return state.join("\0");
}

export function rebaseOnto(worktree: string, upstreamTag: string, baseTag: string): void {
  const identity = { replayId: NodeCrypto.randomUUID(), kind: "replay" } as const;
  let failure: unknown;
  try {
    run(worktree, "git", ["rebase", "--onto", upstreamTag, baseTag]);
    return;
  } catch (error) {
    recordCarryReplayStop(worktree, identity);
    failure = error;
  }

  while (
    shouldContinueRerereRebase({
      rebaseInProgress: rebaseInProgress(worktree),
      unmergedPaths: unmergedPaths(worktree),
    })
  ) {
    const previousProgress = rebaseProgress(worktree);
    console.log("[lastcode:checkpoint] Continuing Git's recorded conflict resolution...");
    try {
      run(worktree, "git", ["-c", "core.editor=true", "rebase", "--continue"]);
      return;
    } catch (error) {
      recordCarryReplayStop(worktree, identity);
      failure = error;
      if (!rerereRebaseMadeProgress(previousProgress, rebaseProgress(worktree))) break;
    }
  }

  throw failure;
}

export function splitLines(value: string): ReadonlyArray<string> {
  return value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

export function splitNul(value: string): ReadonlyArray<string> {
  return value.split("\0").filter(Boolean);
}

export function isAncestor(repoRoot: string, ancestor: string, descendant: string): boolean {
  const result = NodeChildProcess.spawnSync(
    "git",
    ["merge-base", "--is-ancestor", ancestor, descendant],
    { cwd: repoRoot, stdio: "ignore" },
  );
  if (result.error) throw result.error;
  return result.status === 0;
}

export function worktreeAddArgs(
  branch: string,
  worktree: string,
  candidateRef: string,
): ReadonlyArray<string> {
  return ["worktree", "add", "-b", branch, worktree, candidateRef];
}

export function resolveAutomationWorktree(
  repoRoot: string,
  name = "lastcode-nightly-sync",
): string {
  const primaryWorktree = splitLines(git(repoRoot, ["worktree", "list", "--porcelain"]))
    .find((line) => line.startsWith("worktree "))
    ?.slice("worktree ".length);
  if (!primaryWorktree) throw new Error("Could not resolve the repository's primary worktree.");
  return NodePath.join(
    NodePath.dirname(primaryWorktree),
    `${NodePath.basename(primaryWorktree)}-worktrees`,
    name,
  );
}
