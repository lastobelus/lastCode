// oxlint-disable effecttsgo/global-date -- Local checkpoint command reports progress and run timing.
import type { CheckpointExecution } from "./run.ts";
import {
  type RecoverySelection,
  continueCarryRecovery,
  writeRecoverySelection,
  publishRepairedCheckpoint,
  carryRecoveryBranch,
  finishPublishedRecovery,
} from "./recovery-selection.ts";
import { git } from "./git.ts";
import { normalizeCheckpointCommits } from "../lastcode-quiet-references.ts";
import { parseNightlyTag, checkpointTagFromNightlyTag } from "../lastcode-nightly.ts";
import { nextRevisionPlan } from "./revision-plan.ts";
import { runCandidateGate, assertUnchangedCandidate } from "./validation.ts";
import {
  assertPinnedNightly,
  createNightlyInstallableTag,
  deleteCheckpointTag,
} from "./tag-publication.ts";
import {
  appendCheckpointRunForOptions,
  notify,
  runHistoricalShadowIfNeeded,
} from "./run-records.ts";
import { sourceObjectRef } from "../lastcode-carry-checkpoint.ts";
import { checkpointRecoveryFingerprint } from "./recovery-fingerprint.ts";
import { checkpointFailureRecord } from "../lastcode-checkpoint-history.ts";
import { CheckpointPostPublishError } from "../lastcode-checkpoint-post-publish.ts";
import { runPromotionThenShadow, promoteCheckpoint } from "./promotion.ts";

export function publishSelectedRecovery(
  execution: CheckpointExecution,
  selectionPath: string,
  selection: RecoverySelection,
): void {
  const { repoRoot, options, replay, hostPlatform, automationWorktree, checkpoints, installables } =
    execution;
  const worktree = automationWorktree();
  const startedAtMs = Date.now();
  const commitsRebased = Number(
    git(repoRoot, ["rev-list", "--count", `${selection.nightlyTag}..${selection.head}`]),
  );
  let pendingTag: string | undefined;
  let shadowTag: string | undefined;
  let failurePhase: "publication" | "rebase" | "smoke" = "rebase";
  const upstreamCommit = git(repoRoot, ["rev-parse", `${selection.nightlyTag}^{commit}`]);
  try {
    const normalizedHead =
      replay.mode === "carry"
        ? continueCarryRecovery({
            repoRoot,
            worktree,
            selectedHead: selection.head,
            nightlyTag: selection.nightlyTag,
          })
        : normalizeCheckpointCommits(worktree, selection.nightlyTag);
    if (normalizedHead !== selection.head) {
      selection = { ...selection, head: normalizedHead };
      writeRecoverySelection(selectionPath, selection);
    }
    const selectedNightly = parseNightlyTag(selection.nightlyTag);
    if (!selectedNightly) throw new Error("Selected recovery has an invalid nightly tag.");
    const plannedTag = checkpoints.some(
      (checkpoint) => checkpoint.nightly.tag === selectedNightly.tag,
    )
      ? nextRevisionPlan(selectedNightly, installables).installableTag
      : checkpointTagFromNightlyTag(selectedNightly.tag);
    failurePhase = "smoke";
    runCandidateGate(repoRoot, worktree, {
      checkpointTag: plannedTag,
      commit: selection.head,
      upstreamCommit,
      sourceCommit: selection.sourceCommit,
    });
    assertPinnedNightly(repoRoot, selection.nightlyTag, upstreamCommit);
    assertUnchangedCandidate(
      worktree,
      selection.head,
      "Selected checkpoint changed during validation; retain and inspect it.",
    );
    failurePhase = "publication";
    const nightly = selectedNightly;
    const finishedAtMs = Date.now();
    const timing = {
      commitsRebased,
      durationMs: finishedAtMs - startedAtMs,
      finishedAt: new Date(finishedAtMs).toISOString(),
      startedAt: new Date(startedAtMs).toISOString(),
    };
    pendingTag = createNightlyInstallableTag(
      execution,
      { upstreamCommit, commit: selection.head, sourceCommit: selection.sourceCommit },
      nightly,
      timing,
    );
    publishRepairedCheckpoint(repoRoot, options.pushRemote, pendingTag, selection);
    const publishedTag = pendingTag;
    pendingTag = undefined;
    options.postPublish?.finishPublication();
    appendCheckpointRunForOptions(
      options,
      {
        schemaVersion: 1,
        status: "success",
        upstreamTag: nightly.tag,
        ...timing,
        checkpointCommit: selection.head,
        checkpointTag: publishedTag,
        replayMode: replay.mode,
        ...(replay.rollbackReason ? { rollbackReason: replay.rollbackReason } : {}),
        sourceObjectRef: sourceObjectRef(publishedTag),
        sourceCommit: selection.sourceCommit,
      },
      worktree,
    );
    shadowTag = publishedTag;
  } catch (error) {
    if (pendingTag) deleteCheckpointTag(repoRoot, pendingTag);
    let recoveryFingerprint: string | undefined;
    if (failurePhase === "rebase" || failurePhase === "smoke") {
      try {
        recoveryFingerprint = checkpointRecoveryFingerprint(
          worktree,
          carryRecoveryBranch(selection.nightlyTag),
        );
      } catch {
        // The validation or publication error remains authoritative.
      }
    }
    appendCheckpointRunForOptions(
      options,
      checkpointFailureRecord({
        commitsRebased,
        error,
        failurePhase: error instanceof CheckpointPostPublishError ? "post-publish" : failurePhase,
        recoveryBranch: carryRecoveryBranch(selection.nightlyTag),
        ...(recoveryFingerprint ? { recoveryFingerprint } : {}),
        replayMode: replay.mode,
        ...(replay.rollbackReason ? { rollbackReason: replay.rollbackReason } : {}),
        sourceCommit: selection.sourceCommit,
        startedAtMs,
        upstreamTag: selection.nightlyTag,
      }),
      worktree,
    );
    notify(
      hostPlatform,
      "LastCode checkpoint recovery needs attention",
      `${carryRecoveryBranch(selection.nightlyTag)} is retained at ${worktree}.`,
    );
    throw error;
  }
  const repairedSelection = selection;
  runPromotionThenShadow(
    () => {
      const promoted = promoteCheckpoint(
        repoRoot,
        repairedSelection.head,
        options,
        repairedSelection.sourceCommit,
        true,
      );
      finishPublishedRecovery({ repoRoot, worktree, selectionPath }, repairedSelection, promoted);
    },
    () =>
      runHistoricalShadowIfNeeded(repoRoot, shadowTag, replay, (record) =>
        appendCheckpointRunForOptions(options, record),
      ),
  );
}
