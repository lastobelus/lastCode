// oxlint-disable effecttsgo/global-console, effecttsgo/global-date -- Local checkpoint command reports progress and run timing.
import type { CheckpointExecution } from "./run.ts";
import { nextRevisionPlan } from "./revision-plan.ts";
import { runCandidateGate, assertUnchangedCandidate } from "./validation.ts";
import {
  assertPinnedNightly,
  createRevisionTag,
  pushInstallableTag,
  deleteCheckpointTag,
} from "./tag-publication.ts";
import { git, removeAutomationWorktree } from "./git.ts";
import {
  appendCheckpointRunForOptions,
  notify,
  runHistoricalShadowIfNeeded,
} from "./run-records.ts";
import { sourceObjectRef } from "../lastcode-carry-checkpoint.ts";
import { CheckpointPostPublishError } from "../lastcode-checkpoint-post-publish.ts";
import { checkpointRecoveryFingerprint } from "./recovery-fingerprint.ts";
import { checkpointFailureRecord } from "../lastcode-checkpoint-history.ts";
import { runPromotionThenShadow, promoteCheckpoint } from "./promotion.ts";
import type { CheckpointCandidate } from "./carry-compilation.ts";
import { publishRevisionIfNeeded } from "./historical-revision.ts";

function publishCarryRevision(
  {
    repoRoot,
    options,
    replay,
    hostPlatform,
    sourceCommit,
    automationWorktree,
    plan,
    installables,
  }: CheckpointExecution,
  candidateCommit: string,
  carryBranch: string,
): void {
  let newestProducedInstallableTag: string;
  const worktree = automationWorktree();
  const revisionPlan = nextRevisionPlan(plan.baseNightly, installables);
  const startedAtMs = Date.now();
  let pendingTag: string | undefined;
  let carryRevisionFailurePhase: "publication" | "smoke" = "smoke";
  try {
    if (options.smoke)
      runCandidateGate(repoRoot, worktree, {
        checkpointTag: revisionPlan.installableTag,
        commit: candidateCommit,
        upstreamCommit: plan.baseNightly.commit,
        sourceCommit,
      });
    assertPinnedNightly(repoRoot, plan.baseNightly.tag, plan.baseNightly.commit);
    assertUnchangedCandidate(
      worktree,
      candidateCommit,
      "Carry revision changed during validation; retain and inspect the worktree.",
    );
    carryRevisionFailurePhase = "publication";
    pendingTag = createRevisionTag(
      {
        repoRoot,
        upstreamCommit: plan.baseNightly.commit,
        commit: candidateCommit,
        sourceCommit,
        options,
        replay,
      },
      revisionPlan,
    );
    if (options.pushTags) {
      pushInstallableTag({
        repoRoot,
        checkout: worktree,
        remote: options.pushRemote,
        installableTag: pendingTag,
        sourceCommit,
        candidateCommit,
        smokeValidated: options.smoke,
      });
    }
    const publishedTag = pendingTag;
    pendingTag = undefined;
    options.postPublish?.finishPublication();
    const finishedAtMs = Date.now();
    appendCheckpointRunForOptions(
      options,
      {
        schemaVersion: 1,
        status: "success",
        upstreamTag: revisionPlan.nightly.tag,
        startedAt: new Date(startedAtMs).toISOString(),
        finishedAt: new Date(finishedAtMs).toISOString(),
        durationMs: finishedAtMs - startedAtMs,
        commitsRebased: 0,
        checkpointCommit: candidateCommit,
        checkpointTag: publishedTag,
        replayMode: replay.mode,
        sourceObjectRef: sourceObjectRef(publishedTag),
        sourceCommit,
      },
      worktree,
    );
    newestProducedInstallableTag = publishedTag;
  } catch (error) {
    if (pendingTag) deleteCheckpointTag(repoRoot, pendingTag);
    const postPublishFailed = error instanceof CheckpointPostPublishError;
    let recoveryFingerprint: string | undefined;
    if (carryBranch && !postPublishFailed) {
      try {
        recoveryFingerprint = checkpointRecoveryFingerprint(worktree, carryBranch);
      } catch {
        // The original validation or publication error remains authoritative.
      }
    }
    appendCheckpointRunForOptions(
      options,
      checkpointFailureRecord({
        commitsRebased: 0,
        error,
        failurePhase: postPublishFailed ? "post-publish" : carryRevisionFailurePhase,
        ...(carryBranch && !postPublishFailed ? { recoveryBranch: carryBranch } : {}),
        ...(recoveryFingerprint ? { recoveryFingerprint } : {}),
        replayMode: replay.mode,
        sourceCommit,
        startedAtMs,
        upstreamTag: revisionPlan.nightly.tag,
      }),
      worktree,
    );
    if (postPublishFailed) {
      removeAutomationWorktree(repoRoot, worktree);
      git(repoRoot, ["update-ref", "-d", `refs/heads/${carryBranch}`]);
      throw error;
    }
    notify(
      hostPlatform,
      "LastCode carry revision needs attention",
      `${carryBranch} is retained at ${worktree}.`,
    );
    throw error;
  }
  removeAutomationWorktree(repoRoot, worktree);
  git(repoRoot, ["update-ref", "-d", `refs/heads/${carryBranch}`]);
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
  console.log(`[lastcode:checkpoint] Created ${newestProducedInstallableTag}.`);
}

export function finishWithoutNewNightlies(
  execution: CheckpointExecution,
  candidate: CheckpointCandidate,
  newestProducedInstallableTag: string | undefined,
  automationWorktreeName: string | undefined,
): void {
  const {
    repoRoot,
    options,
    replay,
    hostPlatform,
    sourceCommit,
    automationWorktree,
    plan,
    installables,
  } = execution;
  const { commit: candidateCommit, carryBranch } = candidate;
  if (carryBranch && !plan.bootstrapCheckpoint) {
    publishCarryRevision(execution, candidateCommit, carryBranch);
    return;
  }
  if (carryBranch) {
    removeAutomationWorktree(repoRoot, automationWorktree());
    git(repoRoot, ["update-ref", "-d", `refs/heads/${carryBranch}`]);
  }
  const revisionPublication = !plan.bootstrapCheckpoint
    ? publishRevisionIfNeeded(
        repoRoot,
        sourceCommit,
        installables,
        options,
        hostPlatform,
        replay,
        automationWorktreeName,
      )
    : { handled: false };
  if (revisionPublication.handled) {
    console.log("[lastcode:checkpoint] No uncheckpointed upstream nightlies remain.");
    return;
  }
  runPromotionThenShadow(
    () => promoteCheckpoint(repoRoot, candidateCommit, options, sourceCommit, options.pushTags),
    () =>
      runHistoricalShadowIfNeeded(repoRoot, newestProducedInstallableTag, replay, (record) =>
        appendCheckpointRunForOptions(options, record),
      ),
  );
  console.log("[lastcode:checkpoint] No uncheckpointed upstream nightlies remain.");
  return;
}
