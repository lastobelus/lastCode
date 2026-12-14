import { createDeviceChangeRecovery } from "./worktreeSuspension/deviceChangeRecovery.ts";
import { createSnapshotFiles } from "./worktreeSuspension/snapshotFiles.ts";
import { createSnapshotPayloads } from "./worktreeSuspension/snapshotPayloads.ts";
import { createSnapshotVerification } from "./worktreeSuspension/snapshotVerification.ts";
import { createSourceComparison } from "./worktreeSuspension/sourceComparison.ts";
import { createSnapshotCapture } from "./worktreeSuspension/snapshotCapture.ts";
import { createMaterializer } from "./worktreeSuspension/materialization.ts";
import { createTrialRestore } from "./worktreeSuspension/trialRestore.ts";
import { createWorkspaceRemoval } from "./worktreeSuspension/removal.ts";
import { createRemovalRecovery } from "./worktreeSuspension/removalRecovery.ts";
import { createRestorePublisher } from "./worktreeSuspension/publishRestore.ts";
import { createRestoration } from "./worktreeSuspension/restoration.ts";
import { createSnapshotDiscard } from "./worktreeSuspension/discard.ts";
import { createFreshScratchWorkspace } from "./worktreeSuspension/freshScratch.ts";
import { createFreshGitWorkspace } from "./worktreeSuspension/freshGit.ts";
import { inspectScratchSource, inspectSource } from "./worktreeSuspension/gitIdentity.ts";
import type { WorktreeSuspensionStoreOptions } from "./worktreeSuspension/model.ts";

export {
  WORKSPACE_REVIEW_REQUIRED_PREFIX,
  WorktreeSuspensionError,
} from "./worktreeSuspension/model.ts";
export type {
  WorktreeSuspensionLimits,
  SuspensionEntry,
  GitWorktreeSuspensionSnapshot,
  ScratchWorktreeSuspensionSnapshot,
  WorktreeSuspensionSnapshot,
  WorktreeSuspensionPhase,
  WorktreeSuspensionJournal,
  WorktreeSuspensionStoreOptions,
} from "./worktreeSuspension/model.ts";

export const createWorktreeSuspensionStore = (options: WorktreeSuspensionStoreOptions) => {
  const snapshotFiles = createSnapshotFiles(options);
  const snapshotPayloads = createSnapshotPayloads(snapshotFiles);
  const snapshotVerification = createSnapshotVerification(snapshotFiles, snapshotPayloads);
  const sourceComparison = createSourceComparison(snapshotFiles);
  const snapshotCapture = createSnapshotCapture(
    snapshotFiles,
    snapshotVerification,
    sourceComparison,
  );
  const materializer = createMaterializer(
    snapshotPayloads,
    snapshotVerification,
    snapshotFiles,
    sourceComparison,
  );
  const trialRestore = createTrialRestore(
    sourceComparison,
    snapshotVerification,
    snapshotFiles,
    materializer,
  );
  const workspaceRemoval = createWorkspaceRemoval(
    snapshotVerification,
    snapshotFiles,
    sourceComparison,
  );
  const removalRecovery = createRemovalRecovery(
    snapshotVerification,
    snapshotFiles,
    workspaceRemoval,
    sourceComparison,
  );
  const keepOriginalAfterDeviceChange = createDeviceChangeRecovery(
    snapshotFiles,
    snapshotVerification,
  );
  const restorePublisher = createRestorePublisher(
    snapshotVerification,
    snapshotFiles,
    sourceComparison,
    materializer,
  );
  const restoration = createRestoration(
    snapshotVerification,
    snapshotFiles,
    materializer,
    restorePublisher,
    sourceComparison,
  );
  const snapshotDiscard = createSnapshotDiscard(snapshotFiles, snapshotVerification);
  const freshScratchWorkspace = createFreshScratchWorkspace(snapshotFiles);
  const freshGitWorkspace = createFreshGitWorkspace(freshScratchWorkspace, snapshotFiles);
  return {
    capture: snapshotCapture.capture,
    inspectSource,
    inspectScratchSource,
    inspectActiveSource: (sourcePath: string) => inspectSource(sourcePath, "activity"),
    createFresh: freshGitWorkspace.createFresh,
    read: snapshotFiles.read,
    readJournal: snapshotFiles.readJournal,
    inspectUnstartedCapture: snapshotFiles.inspectUnstartedCapture,
    verify: snapshotVerification.verify,
    trialRestore: trialRestore.trialRestore,
    isolate: workspaceRemoval.isolate,
    verifyIsolated: workspaceRemoval.verifyIsolated,
    removeIsolated: workspaceRemoval.removeIsolated,
    prepareRemoval: workspaceRemoval.prepareRemoval,
    finishRemoval: workspaceRemoval.finishRemoval,
    rollbackIsolation: workspaceRemoval.rollbackIsolation,
    reconcileRemoval: removalRecovery.reconcileRemoval,
    keepOriginal: removalRecovery.keepOriginal,
    keepOriginalAfterDeviceChange,
    suspend: removalRecovery.suspend,
    restore: restoration.restore,
    stageRestore: restoration.stageRestore,
    publishRestore: restorePublisher.publishRestore,
    resumeRestore: restoration.resumeRestore,
    finalizeRestore: restoration.finalizeRestore,
    verifyRestored: restoration.verifyRestored,
    beginDiscard: snapshotDiscard.beginDiscard,
    cancelDiscardIntent: snapshotDiscard.cancelDiscardIntent,
    cleanupIncompleteCapture: snapshotDiscard.cleanupIncompleteCapture,
    commitDiscard: snapshotDiscard.commitDiscard,
    purgeDiscard: snapshotDiscard.purgeDiscard,
    discard: snapshotDiscard.discard,
  };
};
