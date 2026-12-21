// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-date -- Local Git orchestration intentionally uses host processes.
import {
  isAncestor,
  git,
  splitNul,
  rebaseOnto,
  run,
  worktreeAddArgs,
  removeAutomationWorktree,
} from "./git.ts";
import type { PinnedCheckpointPlan } from "./checkpoint-plan.ts";
import {
  type FailurePhase,
  appendCheckpointRunForOptions,
  notify,
  runHistoricalShadowIfNeeded,
} from "./run-records.ts";
import type { CheckpointExecution } from "./run.ts";
import { replayCarrySetOnto, replayUngroupedOnto } from "../lastcode-carry-replay.ts";
import {
  prepareCheckpointValidation,
  refreshCheckpointAgentContextBudget,
  runSmokeGate,
  assertUnchangedCandidate,
} from "./validation.ts";
import { representedSourceFor, type InstallableRef } from "./installable-refs.ts";
import { normalizeCheckpointCommits } from "../lastcode-quiet-references.ts";
import { checkpointTagFromNightlyTag } from "../lastcode-nightly.ts";
import {
  assertPinnedNightly,
  createNightlyInstallableTag,
  pushInstallableTag,
  deleteCheckpointTag,
  checkpointFailureDisposition,
} from "./tag-publication.ts";
import { sourceObjectRef } from "../lastcode-carry-checkpoint.ts";
import type { CheckpointCandidate } from "./carry-compilation.ts";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { CheckpointPostPublishError } from "../lastcode-checkpoint-post-publish.ts";
import { checkpointRecoveryFingerprint } from "./recovery-fingerprint.ts";
import { checkpointFailureRecord } from "../lastcode-checkpoint-history.ts";
import { runPromotionThenShadow, promoteCheckpoint } from "./promotion.ts";

export function unexpectedHistoricalCheckpointChanges(input: {
  readonly repoRoot: string;
  readonly historicalCommit: string;
  readonly candidateCommit: string;
  readonly representedSource: string;
  readonly currentSource: string;
}): ReadonlyArray<string> {
  if (!isAncestor(input.repoRoot, input.representedSource, input.currentSource)) {
    throw new Error(
      "Historical checkpoint source is not an ancestor of current LastCode main; its preserved resolution paths cannot be verified.",
    );
  }
  const expectedTree = git(input.repoRoot, [
    "merge-tree",
    "--write-tree",
    "--no-messages",
    `--merge-base=${input.representedSource}`,
    input.historicalCommit,
    input.currentSource,
  ]);
  return splitNul(
    git(input.repoRoot, [
      "diff",
      "--no-renames",
      "--name-only",
      "-z",
      expectedTree,
      input.candidateCommit,
    ]),
  );
}

interface NightlyAttempt {
  readonly commitsRebased: number;
  readonly nightly: PinnedCheckpointPlan["baseNightly"];
  readonly base: PinnedCheckpointPlan["baseNightly"];
  readonly startedAtMs: number;
  phase?: FailurePhase | undefined;
  pendingTag?: string | undefined;
}

function verifyHistoricalResolutions(
  { repoRoot, plan, sourceCommit, installables }: CheckpointExecution,
  nightlyTag: string,
  replayedHead: string,
): void {
  if (plan.previousCompact) return;
  const installable = installables.findLast(
    (candidate) => candidate.nightly.tag === nightlyTag && candidate.replayMode !== "carry",
  );
  if (!installable) return;
  if (!installable.sourceCommit) {
    throw new Error(
      `Historical installable ${installable.tag} has no Source-Commit; refusing to replace its unverified integration resolutions.`,
    );
  }
  const unexpected = unexpectedHistoricalCheckpointChanges({
    repoRoot,
    historicalCommit: installable.commit,
    candidateCommit: replayedHead,
    representedSource: installable.sourceCommit,
    currentSource: sourceCommit,
  });
  if (unexpected.length > 0) {
    throw new Error(
      `Carry replay would drop historical integration resolutions outside current source changes: ${unexpected.join(", ")}. Fold them into their owning carry groups before publication.`,
    );
  }
}

function replayNightly(
  execution: CheckpointExecution,
  worktree: string,
  attempt: NightlyAttempt,
  historicalFallback: InstallableRef | undefined,
): void {
  const { repoRoot, options, replay } = execution;
  const { base, nightly } = attempt;
  console.log(`[lastcode:checkpoint] Rebasing LastCode from ${base.tag} onto ${nightly.tag}...`);
  attempt.phase = "rebase";
  if (replay.mode === "carry") {
    replayCarrySetOnto({
      repo: repoRoot,
      worktree,
      sourceBase: base.commit,
      compactHead: git(worktree, ["rev-parse", "HEAD"]),
      onto: nightly.commit,
      prepareResult: (replayedHead) => {
        verifyHistoricalResolutions(execution, nightly.tag, replayedHead);
        if (!options.smoke) return;
        attempt.phase = "smoke";
        prepareCheckpointValidation(repoRoot, worktree);
        refreshCheckpointAgentContextBudget(worktree);
      },
    });
  } else if (historicalFallback) {
    replayUngroupedOnto({
      repo: repoRoot,
      worktree,
      sourceBase: base.commit,
      currentSource: git(worktree, ["rev-parse", "HEAD"]),
      onto: nightly.commit,
      representedCompactHead: historicalFallback.commit,
      representedSource: representedSourceFor(historicalFallback),
    });
  } else {
    rebaseOnto(worktree, nightly.commit, base.commit);
  }
}

function checkpointNightly(
  execution: CheckpointExecution,
  worktree: string,
  attempt: NightlyAttempt,
  historicalFallback: InstallableRef | undefined,
) {
  const { repoRoot, options, replay, sourceCommit } = execution;
  const { nightly } = attempt;
  replayNightly(execution, worktree, attempt, historicalFallback);
  const candidateCommit = normalizeCheckpointCommits(worktree, nightly.commit);
  attempt.phase = "smoke";
  if (options.smoke) {
    if (replay.mode !== "carry") prepareCheckpointValidation(repoRoot, worktree);
    runSmokeGate(repoRoot, worktree, {
      checkpointTag: checkpointTagFromNightlyTag(nightly.tag),
      commit: candidateCommit,
      upstreamCommit: nightly.commit,
      sourceCommit,
    });
  }
  assertPinnedNightly(repoRoot, nightly.tag, nightly.commit);
  assertUnchangedCandidate(
    worktree,
    candidateCommit,
    "Checkpoint changed during validation; retain and inspect the worktree.",
  );
  attempt.phase = "publication";
  const finishedAtMs = Date.now();
  const timing = {
    commitsRebased: attempt.commitsRebased,
    durationMs: finishedAtMs - attempt.startedAtMs,
    finishedAt: new Date(finishedAtMs).toISOString(),
    startedAt: new Date(attempt.startedAtMs).toISOString(),
  };
  const checkpointTag = createNightlyInstallableTag(
    execution,
    { upstreamCommit: nightly.commit, commit: candidateCommit, sourceCommit },
    nightly,
    timing,
  );
  attempt.pendingTag = checkpointTag;
  if (options.pushTags) {
    pushInstallableTag({
      repoRoot,
      checkout: repoRoot,
      remote: options.pushRemote,
      installableTag: checkpointTag,
      sourceCommit,
      candidateCommit,
      smokeValidated: options.smoke,
    });
  }
  attempt.pendingTag = undefined;
  options.postPublish?.finishPublication();
  appendCheckpointRunForOptions(
    options,
    {
      schemaVersion: 1,
      status: "success",
      upstreamTag: nightly.tag,
      ...timing,
      checkpointCommit: candidateCommit,
      checkpointTag,
      replayMode: replay.mode,
      ...(replay.rollbackReason ? { rollbackReason: replay.rollbackReason } : {}),
      sourceObjectRef: sourceObjectRef(checkpointTag),
      sourceCommit,
    },
    worktree,
  );
  return { checkpointTag, candidateCommit };
}

function prepareNightlyWorktree(
  repoRoot: string,
  worktree: string,
  plan: PinnedCheckpointPlan,
  candidate: CheckpointCandidate,
): string {
  const { carryBranch } = candidate;
  const carryWorktreePrepared = carryBranch !== undefined;
  if (NodeFS.existsSync(worktree) && !carryWorktreePrepared) {
    throw new Error(
      `Nightly sync worktree already exists at ${worktree}. Resolve or remove it first.`,
    );
  }
  NodeFS.mkdirSync(NodePath.dirname(worktree), { recursive: true });
  const firstNightly = plan.missingNightlies[0];
  if (!firstNightly) throw new Error("Missing first nightly checkpoint.");
  const branch = carryBranch ?? `sync/nightly/${firstNightly.tag}`;
  if (
    !carryWorktreePrepared &&
    git(repoRoot, ["show-ref", "--verify", `refs/heads/${branch}`], { allowFailure: true })
  ) {
    throw new Error(`Recovery branch ${branch} already exists.`);
  }

  if (!carryWorktreePrepared)
    run(repoRoot, "git", worktreeAddArgs(branch, worktree, candidate.commit));
  return branch;
}

export function checkpointMissingNightlies(
  execution: CheckpointExecution,
  candidate: CheckpointCandidate,
  newestProducedInstallableTag: string | undefined,
): void {
  const { repoRoot, options, replay, hostPlatform, sourceCommit, automationWorktree, plan } =
    execution;
  let { ref: candidateRef, commit: candidateCommit } = candidate;
  const worktree = automationWorktree();
  let branch = prepareNightlyWorktree(repoRoot, worktree, plan, candidate);
  let completed = false;
  let attempt: NightlyAttempt | undefined;
  let historicalFallback =
    replay.mode === "historical" && replay.configuredMode === "carry"
      ? plan.previousCompact
      : undefined;
  try {
    let base = plan.baseNightly;
    for (const nightly of plan.missingNightlies) {
      const recoveryBranch = `sync/nightly/${nightly.tag}`;
      if (branch !== recoveryBranch) {
        run(worktree, "git", ["branch", "--move", recoveryBranch]);
        branch = recoveryBranch;
      }
      attempt = {
        commitsRebased: Number(
          git(repoRoot, ["rev-list", "--count", `${base.commit}..${candidateRef}^{commit}`]),
        ),
        nightly,
        base,
        startedAtMs: Date.now(),
      };
      const result = checkpointNightly(execution, worktree, attempt, historicalFallback);
      candidateCommit = result.candidateCommit;
      historicalFallback = undefined;
      newestProducedInstallableTag = result.checkpointTag;
      base = nightly;
      candidateRef = result.checkpointTag;
      attempt = undefined;
      console.log(`[lastcode:checkpoint] Created ${result.checkpointTag} at ${candidateCommit}.`);
    }
    completed = true;
  } catch (error) {
    const pendingCheckpointTag = attempt?.pendingTag;
    const tagDeleted = pendingCheckpointTag
      ? deleteCheckpointTag(repoRoot, pendingCheckpointTag)
      : true;
    const disposition =
      error instanceof CheckpointPostPublishError
        ? { cleanup: true, recoveryBranch: undefined }
        : checkpointFailureDisposition(pendingCheckpointTag, branch, tagDeleted, false);
    completed = disposition.cleanup;
    if (attempt) {
      recordNightlyFailure(execution, attempt, {
        worktree,
        error,
        tagDeleted,
        recoveryBranch: disposition.recoveryBranch,
      });
    }
    if (disposition.recoveryBranch) {
      notify(
        hostPlatform,
        "LastCode nightly sync needs attention",
        `${branch} is retained at ${worktree}.`,
      );
      console.error(`[lastcode:checkpoint] Recovery branch ${branch} is retained at ${worktree}.`);
    } else {
      notify(
        hostPlatform,
        "LastCode checkpoint publication failed",
        "The temporary worktree was cleaned up; the next run will retry.",
      );
      console.error("[lastcode:checkpoint] Publication failed; the next run will retry.");
    }
    runHistoricalShadowIfNeeded(repoRoot, newestProducedInstallableTag, replay, (record) =>
      appendCheckpointRunForOptions(options, record),
    );
    throw error;
  } finally {
    if (completed) {
      removeAutomationWorktree(repoRoot, worktree);
      git(repoRoot, ["update-ref", "-d", `refs/heads/${branch}`]);
    }
  }

  runPromotionThenShadow(
    () =>
      promoteCheckpoint(
        repoRoot,
        candidateCommit,
        options,
        sourceCommit,
        options.smoke || options.pushTags,
      ),
    () =>
      runHistoricalShadowIfNeeded(repoRoot, newestProducedInstallableTag, replay, (record) =>
        appendCheckpointRunForOptions(options, record),
      ),
  );
  notify(hostPlatform, "LastCode nightly checkpoint complete", `${candidateRef} is ready.`);
}

function recoveryFingerprintForNightly(
  worktree: string,
  branch: string | undefined,
  phase: FailurePhase | undefined,
): string | undefined {
  if (!branch) return undefined;
  if (phase !== "rebase" && phase !== "smoke") return undefined;
  try {
    return checkpointRecoveryFingerprint(worktree, branch);
  } catch (error) {
    console.warn(
      `[lastcode:checkpoint] Could not fingerprint retained recovery: ${error instanceof Error ? error.message : String(error)}`,
    );
    return undefined;
  }
}

function recordNightlyFailure(
  { options, replay, sourceCommit }: CheckpointExecution,
  attempt: NightlyAttempt,
  failure: {
    readonly worktree: string;
    readonly error: unknown;
    readonly tagDeleted: boolean;
    readonly recoveryBranch: string | undefined;
  },
): void {
  const { worktree, error, tagDeleted, recoveryBranch } = failure;
  const finishedAtMs = Date.now();
  const recoveryFingerprint = recoveryFingerprintForNightly(
    worktree,
    recoveryBranch,
    attempt.phase,
  );
  const failurePhase = error instanceof CheckpointPostPublishError ? "post-publish" : attempt.phase;
  appendCheckpointRunForOptions(
    options,
    checkpointFailureRecord(
      {
        commitsRebased: attempt.commitsRebased,
        error,
        ...(failurePhase ? { failurePhase } : {}),
        ...(!tagDeleted ? { localTagRetained: true } : {}),
        ...(recoveryBranch ? { recoveryBranch } : {}),
        ...(recoveryFingerprint ? { recoveryFingerprint } : {}),
        startedAtMs: attempt.startedAtMs,
        upstreamTag: attempt.nightly.tag,
        replayMode: replay.mode,
        sourceCommit,
        ...(replay.rollbackReason ? { rollbackReason: replay.rollbackReason } : {}),
      },
      finishedAtMs,
    ),
    worktree,
  );
}
