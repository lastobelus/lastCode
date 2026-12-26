// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- Local Git orchestration intentionally uses host processes.
import {
  type CheckpointReplayMode,
  sourceObjectRef,
  type EffectiveReplayConfiguration,
} from "../lastcode-carry-checkpoint.ts";
import * as NodeFS from "node:fs";
import { parseNightlyTag } from "../lastcode-nightly.ts";
import type { InstallableRef } from "./installable-refs.ts";
import { run, removeAutomationWorktree, git, rebaseInProgress, isAncestor } from "./git.ts";
import { immutableRemoteSourceCommit } from "./tag-publication.ts";
import {
  readCarryReplayPlan,
  completeCarryReplay,
  replayCarrySetOnto,
} from "../lastcode-carry-replay.ts";
import {
  isCheckpointMessageRewrite,
  normalizeCheckpointCommits,
} from "../lastcode-quiet-references.ts";
import type { CheckpointOptions } from "./options.ts";
import type { CheckpointContext } from "./run.ts";
import { promoteCheckpoint } from "./promotion.ts";

export function finishPublishedRecovery(
  location: {
    readonly repoRoot: string;
    readonly worktree: string;
    readonly selectionPath: string;
  },
  selection: RecoverySelection,
  promoted: boolean,
): void {
  const { repoRoot, worktree, selectionPath } = location;
  if (promoted) {
    releasePublishedRecovery(repoRoot, worktree, selectionPath, selection);
    console.log(
      "[lastcode:checkpoint] Repaired checkpoint published and promoted; recovery released.",
    );
  } else {
    throw new Error(
      `Repaired checkpoint ${selection.head} published; promotion is still pending. Retained the selected target and recovery worktree. Inspect before selecting an incorporated repair or releasing this selection.`,
    );
  }
}

export interface RecoverySelection {
  readonly head: string;
  readonly sourceCommit: string;
  readonly nightlyTag: string;
  readonly replayMode?: CheckpointReplayMode;
  readonly rollbackReason?: string;
}

export function writeRecoverySelection(path: string, selection: RecoverySelection): void {
  const temporaryPath = `${path}.${process.pid}.tmp`;
  NodeFS.writeFileSync(temporaryPath, `${JSON.stringify(selection)}\n`, {
    mode: 0o600,
    flush: true,
  });
  NodeFS.renameSync(temporaryPath, path);
}

export function carryRecoveryBranch(nightlyTag: string): string {
  if (!parseNightlyTag(nightlyTag))
    throw new Error("Carry recovery requires an exact nightly tag.");
  return `sync/nightly/${nightlyTag}`;
}

export function publishedRecoveryInstallable(
  installables: ReadonlyArray<InstallableRef>,
  selection: RecoverySelection,
): InstallableRef | undefined {
  return installables.find(
    (installable) =>
      installable.nightly.tag === selection.nightlyTag &&
      installable.commit === selection.head &&
      installable.sourceCommit === selection.sourceCommit,
  );
}

export function recoveryPublicationArgs(
  remote: string,
  tag: string,
  selection: RecoverySelection,
  expectedRemoteSource?: string,
): ReadonlyArray<string> {
  return [
    "push",
    "--no-verify",
    "--atomic",
    `--force-with-lease=${sourceObjectRef(tag)}:${expectedRemoteSource ?? "0000000000000000000000000000000000000000"}`,
    remote,
    tag,
    `${selection.sourceCommit}:${sourceObjectRef(tag)}`,
  ];
}

/** Publishes the repaired tag and its source; promotion follows separately and may defer. */
export function publishRepairedCheckpoint(
  repoRoot: string,
  remote: string,
  tag: string,
  selection: RecoverySelection,
): void {
  run(
    repoRoot,
    "git",
    recoveryPublicationArgs(
      remote,
      tag,
      selection,
      immutableRemoteSourceCommit(repoRoot, remote, tag, selection.sourceCommit),
    ),
  );
}

function releasePublishedRecovery(
  repoRoot: string,
  worktree: string,
  selectionPath: string,
  selection: RecoverySelection,
): void {
  if (NodeFS.existsSync(worktree)) {
    assertRecoverySelection(worktree, selection, selection.sourceCommit);
    removeAutomationWorktree(repoRoot, worktree);
  }
  const branchRef = `refs/heads/sync/nightly/${selection.nightlyTag}`;
  const branchHead = git(repoRoot, ["rev-parse", "--verify", branchRef], { allowFailure: true });
  if (branchHead) git(repoRoot, ["update-ref", "-d", branchRef, selection.head]);
  NodeFS.unlinkSync(selectionPath);
}

function isFullCommit(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{40}$/.test(value);
}

function isNightlyTag(value: unknown): value is string {
  return typeof value === "string" && Boolean(parseNightlyTag(value));
}

function parseRecoveryReplayMode(value: unknown): CheckpointReplayMode | undefined {
  if (value === undefined) return undefined;
  if (value === "carry" || value === "historical") return value;
  throw new Error("Recovery selection has an invalid replay mode.");
}

function parseRecoveryRollbackReason(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error("Recovery selection has an invalid rollback reason.");
  }
  return value.trim();
}

export function parseRecoverySelection(value: unknown): RecoverySelection {
  if (value === null || typeof value !== "object") throw new Error("Invalid recovery selection.");
  const input = value as Record<string, unknown>;
  const { head, sourceCommit, nightlyTag } = input;
  const hasCommits = isFullCommit(head) && isFullCommit(sourceCommit);
  if (!hasCommits || !isNightlyTag(nightlyTag)) {
    throw new Error("Recovery selection requires full commits and an exact nightly tag.");
  }
  const replayMode = parseRecoveryReplayMode(input.replayMode);
  const rollbackReason = parseRecoveryRollbackReason(input.rollbackReason);
  if (rollbackReason !== undefined && replayMode !== "historical") {
    throw new Error("Recovery rollback reason requires historical replay mode.");
  }
  return {
    head,
    sourceCommit,
    nightlyTag,
    ...(replayMode ? { replayMode } : {}),
    ...(rollbackReason !== undefined ? { rollbackReason } : {}),
  };
}

export function assertRecoverySelection(
  worktree: string,
  selection: RecoverySelection,
  sourceCommit: string,
  requireNightly = true,
): void {
  if (selection.sourceCommit !== sourceCommit)
    throw new Error("Recovery source changed; incorporate new main commits and select again.");
  const plan = readCarryReplayPlan(worktree);
  const expectedBranch = `sync/nightly/${selection.nightlyTag}`;
  if (
    git(worktree, ["branch", "--show-current"]) !== expectedBranch ||
    !matchesRecoveryHead(worktree, plan?.onto ?? selection.nightlyTag, selection.head)
  ) {
    throw new Error("Retained recovery head or branch changed; select again.");
  }
  const hasUncommittedChanges =
    rebaseInProgress(worktree) || git(worktree, ["status", "--porcelain", "--untracked-files=all"]);
  if (hasUncommittedChanges) {
    throw new Error("Recovery must be clean with its rebase completed and repairs committed.");
  }
  if (requireNightly && !isAncestor(worktree, selection.nightlyTag, selection.head)) {
    throw new Error("Recovery does not contain the selected upstream nightly.");
  }
}

function matchesRecoveryHead(worktree: string, base: string, selectedHead: string): boolean {
  return isCheckpointMessageRewrite(
    worktree,
    base,
    selectedHead,
    git(worktree, ["rev-parse", "HEAD"]),
  );
}

export function continueCarryRecovery(input: {
  readonly repoRoot: string;
  readonly worktree: string;
  readonly selectedHead: string;
  readonly nightlyTag: string;
  readonly reselect?: boolean;
}): string {
  const plan = readCarryReplayPlan(input.worktree);
  if (!matchesRecoveryHead(input.worktree, plan?.onto ?? input.nightlyTag, input.selectedHead)) {
    throw new Error("Retained carry recovery head changed; inspect and select its exact head.");
  }
  if (!plan) return normalizeCheckpointCommits(input.worktree, input.nightlyTag);
  const completed = completeCarryReplay(input.worktree, { reselect: input.reselect ?? false });
  if (completed.phase !== "compile") return completed.head;
  console.log(
    `[lastcode:checkpoint] Carry compilation repaired; replaying it onto ${input.nightlyTag}...`,
  );
  return replayCarrySetOnto({
    repo: input.repoRoot,
    worktree: input.worktree,
    sourceBase: completed.sourceBase,
    compactHead: completed.head,
    onto: input.nightlyTag,
  }).head;
}

export function selectRecovery(input: {
  readonly repoRoot: string;
  readonly options: CheckpointOptions;
  readonly selectionPath: string;
  readonly worktree: string;
  readonly replay: EffectiveReplayConfiguration;
  readonly head: string;
  readonly recoverySource: string;
}): void {
  const { repoRoot, options, selectionPath, worktree, replay, head, recoverySource } = input;
  const branch = git(worktree, ["branch", "--show-current"]);
  const selected = parseRecoverySelection({
    head,
    sourceCommit: recoverySource,
    nightlyTag: branch.replace(/^sync\/nightly\//, ""),
  });
  // Selection is an explicit assertion that the repaired tree includes this source.
  if (!options.dryRun) run(repoRoot, "git", ["fetch", options.pushRemote, "lastcode/main"]);
  assertRecoverySelection(
    worktree,
    selected,
    git(repoRoot, ["rev-parse", `${options.sourceRef}^{commit}`]),
    replay.mode !== "carry",
  );
  const carryPlan = replay.mode === "carry" ? readCarryReplayPlan(worktree) : undefined;
  if (options.dryRun && carryPlan) {
    console.log(
      `[lastcode:checkpoint] Would select repaired ${selected.nightlyTag} at ${selected.head}; retained carry replay will continue when the selection is recorded.`,
    );
    return;
  }
  const selectedHead = options.dryRun
    ? selected.head
    : normalizeSelectedHead(repoRoot, worktree, selected, Boolean(carryPlan));
  const selection = {
    ...selected,
    head: selectedHead,
    replayMode: replay.mode,
    ...(replay.rollbackReason ? { rollbackReason: replay.rollbackReason } : {}),
  };
  assertRecoverySelection(worktree, selection, selection.sourceCommit);
  if (!options.dryRun) {
    writeRecoverySelection(selectionPath, selection);
  }
  console.log(
    `[lastcode:checkpoint] ${options.dryRun ? "Would select" : "Selected"} repaired ${selection.nightlyTag} at ${selection.head}. Before requesting a service run, confirm this head's tree matches the gated head's tree; a selection that only records the replay plan needs no run yet.`,
  );
}

function normalizeSelectedHead(
  repoRoot: string,
  worktree: string,
  selected: RecoverySelection,
  resumeCarry: boolean,
): string {
  if (resumeCarry) {
    return continueCarryRecovery({
      repoRoot,
      worktree,
      selectedHead: selected.head,
      nightlyTag: selected.nightlyTag,
      reselect: true,
    });
  }
  return normalizeCheckpointCommits(worktree, selected.nightlyTag);
}

export function readSelectedRecovery(
  options: CheckpointOptions,
  selectionPath: string,
): RecoverySelection | undefined {
  return !options.revisionOnly && NodeFS.existsSync(selectionPath)
    ? parseRecoverySelection(JSON.parse(NodeFS.readFileSync(selectionPath, "utf8")))
    : undefined;
}

export function resumePublishedRecovery(
  context: CheckpointContext,
  selectionPath: string,
  selection: RecoverySelection,
): void {
  const { repoRoot, options, sourceCommit, automationWorktree } = context;
  const worktree = automationWorktree();
  if (NodeFS.existsSync(worktree)) {
    assertRecoverySelection(worktree, selection, selection.sourceCommit);
  }
  if (
    !isAncestor(repoRoot, selection.head, sourceCommit) &&
    !isAncestor(repoRoot, selection.sourceCommit, sourceCommit)
  )
    throw new Error("Published recovery is not represented on main; inspect before releasing it.");
  if (!options.dryRun) {
    const alreadyPromoted = isAncestor(repoRoot, selection.head, sourceCommit);
    if (alreadyPromoted) options.mergeHold?.promotionFinished();
    const promoted =
      alreadyPromoted ||
      promoteCheckpoint(repoRoot, selection.head, options, selection.sourceCommit, true);
    finishPublishedRecovery({ repoRoot, worktree, selectionPath }, selection, promoted);
  }
  console.log(
    "[lastcode:checkpoint] Selected recovery was already published; no new checkpoint or revision created.",
  );
}

export function assertPendingRecovery(
  context: CheckpointContext,
  selection: RecoverySelection,
): void {
  const { repoRoot, sourceCommit, automationWorktree } = context;
  // Merges do not retarget a selected repair or authorize a successor.
  if (!isAncestor(repoRoot, selection.sourceCommit, sourceCommit)) {
    throw new Error("Recovery source changed; incorporate new main commits and select again.");
  }
  assertRecoverySelection(automationWorktree(), selection, selection.sourceCommit);
}
