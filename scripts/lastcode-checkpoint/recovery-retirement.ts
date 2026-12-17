// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- Local Git orchestration intentionally uses host processes.
import {
  type NightlyTag,
  parseNightlyTag,
  compareNightlyTags,
  resolveLatestNightlyTag,
} from "../lastcode-nightly.ts";
import {
  type CheckpointRunRecord,
  readLatestCheckpointRun,
} from "../lastcode-checkpoint-history.ts";
import {
  git,
  rebaseInProgress,
  run,
  removeAutomationWorktree,
  resolveAutomationWorktree,
} from "./git.ts";
import {
  checkpointRecoveryFingerprint,
  unexpectedIgnoredRecoveryPaths,
} from "./recovery-fingerprint.ts";
import * as NodeFS from "node:fs";
import type { InstallableRef } from "./installable-refs.ts";

export function supersededRecoveryNightly(input: {
  readonly latestNightly: NightlyTag | undefined;
  readonly recoveryFingerprint: string | undefined;
  readonly recoveryWorktreeExists: boolean;
  readonly run: CheckpointRunRecord | undefined;
}): NightlyTag | undefined {
  const { run, latestNightly, recoveryWorktreeExists, recoveryFingerprint } = input;
  if (run?.status !== "failed" || !recoveryWorktreeExists || !latestNightly) return undefined;
  if (!untouchedFailedReplay(run, recoveryFingerprint)) return undefined;

  const failedNightly = parseNightlyTag(run.upstreamTag);
  if (!failedNightly || compareNightlyTags(latestNightly, failedNightly) <= 0) return undefined;
  return failedNightly;
}

function untouchedFailedReplay(run: CheckpointRunRecord, fingerprint: string | undefined): boolean {
  const failedDuringReplay = run.failurePhase === "rebase" || run.failurePhase === "smoke";
  const expectedBranch = `sync/nightly/${run.upstreamTag}`;
  return (
    failedDuringReplay &&
    run.recoveryBranch === expectedBranch &&
    Boolean(run.recoveryFingerprint) &&
    run.recoveryFingerprint === fingerprint
  );
}

export function recoverySupersessionMode(input: {
  readonly dryRun: boolean;
  readonly enabled: boolean;
}): "disabled" | "preview" | "retire" {
  if (!input.enabled) return "disabled";
  return input.dryRun ? "preview" : "retire";
}

function retireSupersededRecovery(
  repoRoot: string,
  worktree: string,
  runRecord: CheckpointRunRecord,
): void {
  const recoveryBranch = runRecord.recoveryBranch;
  const expectedFingerprint = runRecord.recoveryFingerprint;
  if (!recoveryBranch || !expectedFingerprint) {
    throw new Error("Superseded recovery is missing its guarded cleanup metadata.");
  }
  const branchRef = `refs/heads/${recoveryBranch}`;
  const branchCommit = git(repoRoot, ["rev-parse", "--verify", branchRef]);
  if (checkpointRecoveryFingerprint(worktree, recoveryBranch) !== expectedFingerprint) {
    throw new Error(`Recovery ${recoveryBranch} changed while supersession was being verified.`);
  }
  if (rebaseInProgress(worktree)) run(worktree, "git", ["rebase", "--abort"]);
  const branch = git(worktree, ["branch", "--show-current"], { cwd: worktree });
  if (branch !== recoveryBranch) {
    throw new Error(`Recovery worktree changed branches before cleanup; found '${branch}'.`);
  }
  if (git(worktree, ["status", "--porcelain=v1", "--untracked-files=all"], { cwd: worktree })) {
    throw new Error(`Recovery ${recoveryBranch} is not clean after aborting its failed rebase.`);
  }
  removeAutomationWorktree(repoRoot, worktree);
  run(repoRoot, "git", ["update-ref", "-d", branchRef, branchCommit]);
}

export function supersedeFailedRecovery(
  repoRoot: string,
  nightlyTags: ReadonlyArray<string>,
  mode: "disabled" | "preview" | "retire",
): NightlyTag | undefined {
  if (mode === "disabled") return undefined;
  const runRecord = readLatestCheckpointRun();
  if (!runRecord?.recoveryBranch || !runRecord.recoveryFingerprint) return undefined;
  const worktree = resolveAutomationWorktree(repoRoot);
  const recoveryWorktreeExists = NodeFS.existsSync(worktree);
  const latestNightly = resolveLatestNightlyTag(nightlyTags);
  const failedNightly = supersededRecoveryNightly({
    latestNightly,
    recoveryFingerprint: recoveryWorktreeExists
      ? checkpointRecoveryFingerprint(worktree, runRecord.recoveryBranch)
      : undefined,
    recoveryWorktreeExists,
    run: runRecord,
  });
  if (!failedNightly || !latestNightly) return undefined;
  if (mode === "retire") {
    retireSupersededRecovery(repoRoot, worktree, runRecord);
    console.log(
      `[lastcode:checkpoint] Retired untouched recovery ${runRecord.recoveryBranch}; ${latestNightly.tag} supersedes ${failedNightly.tag}.`,
    );
  } else {
    console.log(
      `[lastcode:checkpoint] Dry run would retire untouched recovery ${runRecord.recoveryBranch}; ${latestNightly.tag} supersedes ${failedNightly.tag}.`,
    );
  }
  return failedNightly;
}

export function releasePublishedPinnedRevision(
  repoRoot: string,
  worktree: string,
  installables: ReadonlyArray<InstallableRef>,
): void {
  if (!NodeFS.existsSync(worktree)) return;
  const branch = git(worktree, ["branch", "--show-current"]);
  const head = git(worktree, ["rev-parse", "HEAD"]);
  const installable = installables.find((candidate) => {
    const expectedBranch = `sync/revision-only/${candidate.nightly.tag}`;
    return (
      candidate.revision > 0 &&
      candidate.commit === head &&
      (branch === expectedBranch || branch === `${expectedBranch}.${candidate.revision}`)
    );
  });
  // Unpublished repairs belong to the guarded compilation-resume path below.
  if (!installable) return;
  if (
    rebaseInProgress(worktree) ||
    git(worktree, ["status", "--porcelain=v1", "--untracked-files=all"]) ||
    unexpectedIgnoredRecoveryPaths(worktree).length > 0
  ) {
    throw new Error(
      "Retained pinned revision differs from the published revision; inspect before cleanup.",
    );
  }
  removeAutomationWorktree(repoRoot, worktree);
  git(repoRoot, ["update-ref", "-d", `refs/heads/${branch}`, installable.commit]);
}

export function assertRetainedRevision(input: {
  phase: string | undefined;
  recordedSource: string | undefined;
  source: string;
  branch: string;
  expectedBranch: string;
  rebasing: boolean;
  status: string;
  unexpectedIgnoredPaths: ReadonlyArray<string>;
}): void {
  const matchesCompilation =
    input.phase === "compile" &&
    input.recordedSource === input.source &&
    input.branch === input.expectedBranch;
  const hasChanges = input.rebasing || input.status || input.unexpectedIgnoredPaths.length > 0;
  if (!matchesCompilation || hasChanges) {
    throw new Error("Retained revision must be a clean, completed carry repair for current main.");
  }
}
