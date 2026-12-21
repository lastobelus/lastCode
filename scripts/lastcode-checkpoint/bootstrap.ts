// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-date -- Local Git orchestration intentionally uses host processes.
import type { CheckpointExecution } from "./run.ts";
import type { CheckpointCandidate } from "./carry-compilation.ts";
import { git, removeAutomationWorktree } from "./git.ts";
import {
  prepareCheckpointValidation,
  runSmokeGate,
  assertUnchangedCandidate,
} from "./validation.ts";
import { checkpointTagFromNightlyTag } from "../lastcode-nightly.ts";
import {
  assertPinnedNightly,
  createCheckpointTag,
  pushInstallableTag,
  deleteCheckpointTag,
  carryBootstrapFailureDisposition,
} from "./tag-publication.ts";
import { appendCheckpointRunForOptions, notify } from "./run-records.ts";
import { sourceObjectRef } from "../lastcode-carry-checkpoint.ts";
import { readCarryReplayStops } from "../lastcode-carry-replay.ts";
import { CheckpointPostPublishError } from "../lastcode-checkpoint-post-publish.ts";
import * as NodeFS from "node:fs";
import { checkpointRecoveryFingerprint } from "./recovery-fingerprint.ts";
import { checkpointFailureRecord } from "../lastcode-checkpoint-history.ts";

export function publishBootstrap(
  {
    repoRoot,
    options,
    replay,
    hostPlatform,
    sourceCommit,
    automationWorktree,
    plan,
  }: CheckpointExecution,
  candidate: CheckpointCandidate,
): string {
  const { commit: candidateCommit, carryBranch } = candidate;
  const carryWorktreePrepared = carryBranch !== undefined;
  const startedAtMs = Date.now();
  let pendingCheckpointTag: string | undefined;
  let bootstrapFailurePhase: "publication" | "smoke" = "smoke";
  const commitsRebased = Number(
    git(repoRoot, ["rev-list", "--count", `${plan.baseNightly.tag}..${candidateCommit}`]),
  );
  try {
    if (carryWorktreePrepared) {
      const worktree = automationWorktree();
      if (options.smoke) {
        prepareCheckpointValidation(repoRoot, worktree);
        runSmokeGate(repoRoot, worktree, {
          checkpointTag: checkpointTagFromNightlyTag(plan.baseNightly.tag),
          commit: candidateCommit,
          upstreamCommit: plan.baseNightly.commit,
          sourceCommit,
        });
      }
      assertPinnedNightly(repoRoot, plan.baseNightly.tag, plan.baseNightly.commit);
      assertUnchangedCandidate(
        worktree,
        candidateCommit,
        "Carry bootstrap changed during validation; retain and inspect the worktree.",
      );
    }
    bootstrapFailurePhase = "publication";
    const finishedAtMs = Date.now();
    const timing = {
      commitsRebased,
      durationMs: finishedAtMs - startedAtMs,
      finishedAt: new Date(finishedAtMs).toISOString(),
      startedAt: new Date(startedAtMs).toISOString(),
    };
    const checkpointTag = createCheckpointTag(
      {
        repoRoot,
        upstreamCommit: plan.baseNightly.commit,
        commit: candidateCommit,
        sourceCommit,
        options,
        replay,
      },
      plan.baseNightly,
      timing,
    );
    pendingCheckpointTag = checkpointTag;
    if (options.pushTags) {
      pushInstallableTag({
        repoRoot,
        checkout: carryBranch ? automationWorktree() : repoRoot,
        remote: options.pushRemote,
        installableTag: checkpointTag,
        sourceCommit,
        candidateCommit,
        smokeValidated: carryWorktreePrepared && options.smoke,
      });
    }
    pendingCheckpointTag = undefined;
    options.postPublish?.finishPublication();
    appendCheckpointRunForOptions(
      options,
      {
        schemaVersion: 1,
        status: "success",
        upstreamTag: plan.baseNightly.tag,
        ...timing,
        checkpointCommit: candidateCommit,
        checkpointTag,
        replayMode: replay.mode,
        ...(replay.rollbackReason ? { rollbackReason: replay.rollbackReason } : {}),
        sourceObjectRef: sourceObjectRef(checkpointTag),
        sourceCommit,
      },
      carryWorktreePrepared ? automationWorktree() : undefined,
    );
    return checkpointTag;
  } catch (error) {
    const tagDeleted = pendingCheckpointTag
      ? deleteCheckpointTag(repoRoot, pendingCheckpointTag)
      : true;
    const replayStops = carryWorktreePrepared ? readCarryReplayStops(automationWorktree()) : [];
    const disposition =
      error instanceof CheckpointPostPublishError
        ? { cleanup: carryWorktreePrepared, recoveryBranch: undefined }
        : carryBootstrapFailureDisposition({
            failurePhase: bootstrapFailurePhase,
            ...(pendingCheckpointTag ? { pendingCheckpointTag } : {}),
            ...(carryWorktreePrepared && carryBranch ? { recoveryBranch: carryBranch } : {}),
            tagDeleted,
          });
    const worktree = carryWorktreePrepared ? automationWorktree() : undefined;
    let recoveryFingerprint: string | undefined;
    let recoveryBranch = disposition.recoveryBranch;
    if (disposition.cleanup && worktree && carryBranch) {
      try {
        removeAutomationWorktree(repoRoot, worktree);
        git(repoRoot, ["update-ref", "-d", `refs/heads/${carryBranch}`]);
      } catch (cleanupError) {
        recoveryBranch = carryBranch;
        console.warn(
          `[lastcode:checkpoint] Could not clean failed carry bootstrap; ${carryBranch} may be retained at ${worktree}: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
        );
      }
    }
    if (recoveryBranch && worktree && NodeFS.existsSync(worktree)) {
      try {
        recoveryFingerprint = checkpointRecoveryFingerprint(worktree, recoveryBranch);
      } catch (fingerprintError) {
        console.warn(
          `[lastcode:checkpoint] Could not fingerprint retained carry bootstrap: ${fingerprintError instanceof Error ? fingerprintError.message : String(fingerprintError)}`,
        );
      }
    }
    const finishedAtMs = Date.now();
    appendCheckpointRunForOptions(
      options,
      checkpointFailureRecord(
        {
          commitsRebased,
          error,
          failurePhase:
            error instanceof CheckpointPostPublishError ? "post-publish" : bootstrapFailurePhase,
          replayStops,
          ...(!tagDeleted ? { localTagRetained: true } : {}),
          ...(recoveryBranch ? { recoveryBranch } : {}),
          ...(recoveryFingerprint ? { recoveryFingerprint } : {}),
          startedAtMs,
          upstreamTag: plan.baseNightly.tag,
          replayMode: replay.mode,
          sourceCommit,
          ...(replay.rollbackReason ? { rollbackReason: replay.rollbackReason } : {}),
        },
        finishedAtMs,
      ),
      undefined,
    );
    if (recoveryBranch) {
      notify(
        hostPlatform,
        "LastCode carry bootstrap needs attention",
        `${recoveryBranch} is retained at ${worktree}.`,
      );
      console.error(
        `[lastcode:checkpoint] Recovery branch ${recoveryBranch} is retained at ${worktree}.`,
      );
    }
    throw error;
  }
}
