#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- Local Git orchestration intentionally uses host processes.
import { parseArgs } from "./lastcode-checkpoint/options.ts";
import { git } from "./lastcode-checkpoint/git.ts";
import { acquirePortableLock } from "./lastcode-lock.mjs";
import * as NodePath from "node:path";
import { postPublishGateForRun } from "./lastcode-checkpoint/tag-publication.ts";
import { CheckpointPostPublishError } from "./lastcode-checkpoint-post-publish.ts";
import { runCheckpoint } from "./lastcode-checkpoint/run.ts";
import {
  type CheckpointMergeHold,
  withCheckpointMergeHold,
} from "./lastcode-checkpoint-merge-hold.ts";

export type { PromotionMode } from "./lastcode-checkpoint/options.ts";
export {
  type CheckpointRef,
  type InstallableRef,
  validateHistoricalBootstrapSource,
  unpublishedCheckpointTags,
} from "./lastcode-checkpoint/installable-refs.ts";
export {
  rebaseStateFiles,
  checkpointRecoveryFingerprint,
} from "./lastcode-checkpoint/recovery-fingerprint.ts";
export { runCarrySetShadowAfterPublication } from "./lastcode-checkpoint/run-records.ts";
export {
  revisionOnlyNightlyTags,
  type RevisionPlan,
  nextRevisionPlan,
  resolveRevisionPlan,
} from "./lastcode-checkpoint/revision-plan.ts";
export {
  type CheckpointPlan,
  resolveCarryCheckpointPlan,
  resolveCheckpointPlan,
} from "./lastcode-checkpoint/checkpoint-plan.ts";
export {
  removeAutomationWorktree,
  shouldContinueRerereRebase,
  rerereRebaseMadeProgress,
  worktreeAddArgs,
} from "./lastcode-checkpoint/git.ts";
export {
  checkpointSmokeEnvironment,
  checkpointSmokeTypecheckCommands,
  checkpointSmokeStaticChecks,
  worktreeVp,
  checkpointVpPaths,
} from "./lastcode-checkpoint/validation.ts";
export {
  supersededRecoveryNightly,
  recoverySupersessionMode,
  releasePublishedPinnedRevision,
  assertRetainedRevision,
} from "./lastcode-checkpoint/recovery-retirement.ts";
export {
  checkpointTagPushArgs,
  checkpointFailureDisposition,
  carryBootstrapFailureDisposition,
  checkpointMessage,
  checkpointSourceCommit,
  checkpointReplayMode,
  revisionMessage,
} from "./lastcode-checkpoint/tag-publication.ts";
export {
  promotionNeeded,
  checkpointPromotionPushArgs,
  upstreamMainMirrorPushArgs,
  resolveUpstreamMainMirror,
  runPromotionThenShadow,
} from "./lastcode-checkpoint/promotion.ts";
export {
  type RecoverySelection,
  carryRecoveryBranch,
  publishedRecoveryInstallable,
  recoveryPublicationArgs,
  parseRecoverySelection,
  assertRecoverySelection,
  continueCarryRecovery,
} from "./lastcode-checkpoint/recovery-selection.ts";
export { carryCompilationNeeded } from "./lastcode-checkpoint/carry-compilation.ts";
export { unexpectedHistoricalCheckpointChanges } from "./lastcode-checkpoint/nightly.ts";

function main(argv: ReadonlyArray<string>): void {
  const options = parseArgs(argv);
  const repoRoot = git(process.cwd(), ["rev-parse", "--show-toplevel"]);
  const commonDirectory = git(repoRoot, [
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  ]);
  const release = acquirePortableLock(
    commonDirectory,
    "lastcode-checkpoint",
    "checkpoint operation",
  );
  try {
    const selectionPath = NodePath.join(commonDirectory, "lastcode-recovery-selection.json");
    const execute = (register?: (sourceCommit: string) => CheckpointMergeHold) => {
      const postPublish = postPublishGateForRun(repoRoot, commonDirectory, options, selectionPath);
      runCheckpoint(
        repoRoot,
        { ...options, ...(postPublish ? { postPublish } : {}) },
        selectionPath,
        register,
      );
    };
    if (!options.dryRun && !options.selectRecovery && options.promotion === "always") {
      withCheckpointMergeHold(repoRoot, options.pushRemote, execute);
    } else {
      execute();
    }
  } finally {
    release();
  }
}

if (import.meta.main) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(
      `[lastcode:checkpoint] ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = error instanceof CheckpointPostPublishError ? 75 : 1;
  }
}
