// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-date -- Local Git orchestration intentionally uses host processes.
import type { CheckpointReplayMode } from "../lastcode-carry-checkpoint.ts";
import {
  type InstallableRef,
  validateHistoricalBootstrapSource,
  representedSourceFor,
} from "./installable-refs.ts";
import { type RecoverySelection, carryRecoveryBranch } from "./recovery-selection.ts";
import type { CheckpointExecution } from "./run.ts";
import { git, run, worktreeAddArgs, rebaseInProgress } from "./git.ts";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import {
  readCarryReplayPlan,
  completeCarryReplay,
  compileCarrySetSameBase,
} from "../lastcode-carry-replay.ts";
import {
  checkpointRecoveryFingerprint,
  unexpectedIgnoredRecoveryPaths,
} from "./recovery-fingerprint.ts";
import { assertRetainedRevision } from "./recovery-retirement.ts";
import { appendCheckpointRunForOptions, notify } from "./run-records.ts";
import { checkpointFailureRecord } from "../lastcode-checkpoint-history.ts";

export function carryCompilationNeeded(input: {
  readonly mode: CheckpointReplayMode;
  readonly previousCompact?: InstallableRef;
  readonly selection?: RecoverySelection;
  readonly sourceCommit: string;
}): boolean {
  return (
    input.mode === "carry" &&
    !input.selection &&
    (!input.previousCompact ||
      (input.previousCompact.commit !== input.sourceCommit &&
        input.previousCompact.sourceCommit !== input.sourceCommit))
  );
}

export interface CheckpointCandidate {
  readonly ref: string;
  readonly commit: string;
  readonly carryBranch?: string;
}

export function prepareCheckpointCandidate(execution: CheckpointExecution): CheckpointCandidate {
  const { repoRoot, options, replay, sourceCommit, plan } = execution;
  const ref = plan.candidateRef === options.sourceRef ? sourceCommit : plan.candidateRef;
  const commit = git(repoRoot, ["rev-parse", `${ref}^{commit}`]);
  if (
    !carryCompilationNeeded({
      mode: replay.mode,
      ...(plan.previousCompact ? { previousCompact: plan.previousCompact } : {}),
      sourceCommit,
    })
  ) {
    return { ref, commit };
  }
  return compileCheckpointCandidate(execution);
}

function compileCheckpointCandidate({
  repoRoot,
  options,
  replay,
  hostPlatform,
  sourceCommit,
  automationWorktree,
  plan,
  installables,
}: CheckpointExecution): CheckpointCandidate {
  const { previousCompact } = plan;
  const bootstrapRepresentedSource =
    !previousCompact && replay.mode === "carry" && replay.bootstrap
      ? validateHistoricalBootstrapSource({
          bootstrap: replay.bootstrap,
          installables,
          repoRoot,
        })
      : undefined;
  const worktree = automationWorktree();
  const retainedRevision = options.revisionOnly && NodeFS.existsSync(worktree);
  if (NodeFS.existsSync(worktree) && !retainedRevision) {
    throw new Error(
      `Nightly sync worktree already exists at ${worktree}. Resolve or remove it first.`,
    );
  }
  const firstNightly = plan.missingNightlies[0];
  const carryBranch = options.revisionOnly
    ? `sync/revision-only/${options.revisionOnly}`
    : carryRecoveryBranch(firstNightly?.tag ?? plan.baseNightly.tag);
  if (!retainedRevision) {
    NodeFS.mkdirSync(NodePath.dirname(worktree), { recursive: true });
    if (
      git(repoRoot, ["show-ref", "--verify", `refs/heads/${carryBranch}`], {
        allowFailure: true,
      })
    ) {
      throw new Error(`Recovery branch ${carryBranch} already exists.`);
    }
    run(repoRoot, "git", worktreeAddArgs(carryBranch, worktree, sourceCommit));
  }
  const startedAtMs = Date.now();
  try {
    const retainedPlan = retainedRevision ? readCarryReplayPlan(worktree) : undefined;
    if (retainedRevision) {
      // Apply the same loss-prevention checks used before retiring recovery worktrees.
      checkpointRecoveryFingerprint(worktree, carryBranch);
      assertRetainedRevision({
        phase: retainedPlan?.phase,
        recordedSource: retainedPlan?.source,
        source: sourceCommit,
        branch: git(worktree, ["branch", "--show-current"]),
        expectedBranch: carryBranch,
        rebasing: rebaseInProgress(worktree),
        status: git(worktree, ["status", "--porcelain", "--untracked-files=all"]),
        unexpectedIgnoredPaths: unexpectedIgnoredRecoveryPaths(worktree),
      });
    }
    const result = retainedRevision
      ? completeCarryReplay(worktree)
      : previousCompact
        ? compileCarrySetSameBase({
            repo: repoRoot,
            worktree,
            base: plan.baseNightly.commit,
            source: sourceCommit,
            previousCompactHead: previousCompact.commit,
            representedSource: representedSourceFor(previousCompact),
          })
        : compileCarrySetSameBase({
            repo: repoRoot,
            worktree,
            base: replay.bootstrap?.base ?? "",
            source: sourceCommit,
            preparedPartition: {
              base: replay.bootstrap?.base ?? "",
              source: replay.bootstrap?.source ?? "",
              head: replay.bootstrap?.head ?? "",
            },
            ...(bootstrapRepresentedSource
              ? { representedSource: bootstrapRepresentedSource }
              : {}),
          });
    return { ref: result.head, commit: result.head, carryBranch };
  } catch (error) {
    let recoveryFingerprint: string | undefined;
    try {
      recoveryFingerprint = checkpointRecoveryFingerprint(worktree, carryBranch);
    } catch (fingerprintError) {
      console.warn(
        `[lastcode:checkpoint] Could not fingerprint retained carry recovery: ${fingerprintError instanceof Error ? fingerprintError.message : String(fingerprintError)}`,
      );
    }
    appendCheckpointRunForOptions(
      options,
      checkpointFailureRecord({
        commitsRebased: 0,
        error,
        failurePhase: "rebase",
        failingSteps: ["Carry compilation"],
        recoveryBranch: carryBranch,
        ...(recoveryFingerprint ? { recoveryFingerprint } : {}),
        replayMode: replay.mode,
        sourceCommit,
        startedAtMs,
        upstreamTag: plan.missingNightlies[0]?.tag ?? plan.baseNightly.tag,
      }),
      worktree,
    );
    notify(hostPlatform, "LastCode carry replay needs attention", `${carryBranch} is retained.`);
    throw error;
  }
}
