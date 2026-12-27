// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- Local checkpoint command reports progress and run timing.
import type { CheckpointOptions } from "./options.ts";
import {
  type EffectiveReplayConfiguration,
  type CheckpointReplayMode,
  resolveCheckpointReplay,
  readManifestReplayConfiguration,
  immutableSourceFetchRefspec,
} from "../lastcode-carry-checkpoint.ts";
import {
  type PinnedCheckpointPlan,
  planCheckpointRun,
  printCheckpointPlan,
} from "./checkpoint-plan.ts";
import {
  type CheckpointRef,
  type InstallableRef,
  pruneUnpublishedInstallableTags,
  checkpointInputs,
} from "./installable-refs.ts";
import * as NodePath from "node:path";
import {
  run,
  fetchCarryReplayRefs,
  git,
  assertCarryBootstrapRef,
  resolveAutomationWorktree,
} from "./git.ts";
import { retryCheckpointPostPublish } from "./tag-publication.ts";
import { mirrorUpstreamMain } from "./promotion.ts";
import { reportUpstreamImportDrift } from "../lastcode-upstream-import-drift.ts";
import * as Effect from "effect/Effect";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  selectRecovery,
  type RecoverySelection,
  readSelectedRecovery,
  publishedRecoveryInstallable,
  resumePublishedRecovery,
  assertPendingRecovery,
} from "./recovery-selection.ts";
import { releasePublishedPinnedRevision } from "./recovery-retirement.ts";
import { publishSelectedRecovery } from "./recovery-publication.ts";
import { prepareCheckpointCandidate } from "./carry-compilation.ts";
import { publishBootstrap } from "./bootstrap.ts";
import { finishWithoutNewNightlies } from "./carry-revision.ts";
import { checkpointMissingNightlies } from "./nightly.ts";
import { withCheckpointMergeHold } from "../lastcode-checkpoint-merge-hold.ts";

const CARRY_MANIFEST_PATH = "scripts/lastcode-carry-set.json";

export interface CheckpointContext {
  readonly repoRoot: string;
  readonly options: CheckpointOptions;
  readonly replay: EffectiveReplayConfiguration;
  readonly hostPlatform: NodeJS.Platform;
  readonly sourceCommit: string;
  readonly automationWorktree: () => string;
}

export interface CheckpointExecution extends CheckpointContext {
  readonly plan: PinnedCheckpointPlan;
  readonly checkpoints: ReadonlyArray<CheckpointRef>;
  readonly installables: ReadonlyArray<InstallableRef>;
}

function resolveRunReplay(
  repoRoot: string,
  requestedMode?: CheckpointReplayMode,
  rollbackReason?: string,
): EffectiveReplayConfiguration {
  return resolveCheckpointReplay({
    configured: readManifestReplayConfiguration(NodePath.join(repoRoot, CARRY_MANIFEST_PATH)),
    ...(requestedMode ? { requestedMode: requestedMode } : {}),
    ...(rollbackReason ? { rollbackReason: rollbackReason } : {}),
  });
}

function selectedRecoveryReplay(
  repoRoot: string,
  options: CheckpointOptions,
  replay: EffectiveReplayConfiguration,
  selection: RecoverySelection,
): EffectiveReplayConfiguration {
  const recordedMode = selection.replayMode;
  const effectiveReplay =
    recordedMode && !options.replayMode
      ? resolveRunReplay(repoRoot, recordedMode, selection.rollbackReason)
      : replay;
  const matchesSelection =
    recordedMode === effectiveReplay.mode &&
    selection.rollbackReason === effectiveReplay.rollbackReason;
  if (recordedMode && !matchesSelection) {
    throw new Error(
      "Selected recovery replay mode changed; retry with its recorded mode and reason.",
    );
  }

  const canPublish = options.smoke && options.pushTags && options.promotion === "always";
  if (!canPublish) {
    throw new Error("Selected recovery requires smoke validation, --push-tags, and promotion.");
  }
  return effectiveReplay;
}

function fetchCheckpointRefs(
  repoRoot: string,
  options: CheckpointOptions,
  replay: EffectiveReplayConfiguration,
): void {
  run(repoRoot, "git", ["fetch", options.upstreamRemote, "--prune", "--tags"]);
  run(
    repoRoot,
    "git",
    [
      "fetch",
      options.pushRemote,
      "+refs/tags/lastcode/checkpoint/*:refs/tags/lastcode/checkpoint/*",
    ],
    { allowFailure: true },
  );
  run(
    repoRoot,
    "git",
    ["fetch", options.pushRemote, "+refs/tags/lastcode/revision/*:refs/tags/lastcode/revision/*"],
    { allowFailure: true },
  );
  run(repoRoot, "git", ["fetch", options.pushRemote, immutableSourceFetchRefspec()], {
    allowFailure: replay.configuredMode !== "carry",
  });
  if (replay.mode === "carry" && replay.bootstrap) {
    fetchCarryReplayRefs(repoRoot, options.pushRemote, replay.bootstrap);
  }
  run(repoRoot, "git", [
    "fetch",
    options.pushRemote,
    `+refs/heads/lastcode/main:refs/remotes/${options.pushRemote}/lastcode/main`,
  ]);
  if (options.mirrorUpstreamMain) {
    run(repoRoot, "git", [
      "fetch",
      options.pushRemote,
      `+refs/heads/main:refs/remotes/${options.pushRemote}/main`,
    ]);
  }
}

function prepareCheckpointRepository(
  repoRoot: string,
  options: CheckpointOptions,
  replay: EffectiveReplayConfiguration,
): void {
  git(repoRoot, ["config", "rerere.enabled", "true"]);
  git(repoRoot, ["config", "rerere.autoupdate", "true"]);

  retryCheckpointPostPublish(repoRoot, options);

  if (replay.mode === "carry" && replay.bootstrap) {
    assertCarryBootstrapRef(repoRoot, replay.bootstrap);
  }

  if (options.mirrorUpstreamMain) mirrorUpstreamMain(repoRoot, options);

  const shouldPrune = options.pushTags && !options.dryRun && !options.revisionOnly;
  if (shouldPrune) {
    pruneUnpublishedInstallableTags(repoRoot, options.pushRemote);
  }
}

function reportCheckpointImportDrift(repoRoot: string, sourceCommit: string): void {
  reportUpstreamImportDrift({
    sourceCommit,
    git: (args) => git(repoRoot, args),
    api: (args) =>
      run(repoRoot, "gh", ["api", "--hostname", "github.com", ...args], {
        capture: true,
        timeout: 30_000,
      }),
    log: (message) => console.log(`[lastcode:checkpoint] ${message}`),
    warn: (message) =>
      console.warn(
        `[lastcode:checkpoint] WARNING: upstream import drift check incomplete: ${message}`,
      ),
  });
}

export function runCheckpoint(
  repoRoot: string,
  options: CheckpointOptions,
  selectionPath: string,
): void {
  const hostPlatform = Effect.runSync(HostProcess.Platform);
  const automationWorktreeName = options.revisionOnly
    ? `lastcode-revision-${options.revisionOnly}`
    : undefined;
  const automationWorktree = () => resolveAutomationWorktree(repoRoot, automationWorktreeName);
  const requestedReplay = resolveRunReplay(repoRoot, options.replayMode, options.rollbackReason);
  if (options.selectRecovery && options.recoverySource) {
    selectRecovery({
      repoRoot,
      options,
      selectionPath,
      worktree: automationWorktree(),
      replay: requestedReplay,
      head: options.selectRecovery,
      recoverySource: options.recoverySource,
    });
    return;
  }
  const selection = readSelectedRecovery(options, selectionPath);
  const replay = selection
    ? selectedRecoveryReplay(repoRoot, options, requestedReplay, selection)
    : requestedReplay;
  if (options.fetch) fetchCheckpointRefs(repoRoot, options, replay);
  const sourceCommit = git(repoRoot, ["rev-parse", `${options.sourceRef}^{commit}`]);
  const context = { repoRoot, options, replay, hostPlatform, sourceCommit, automationWorktree };
  const input = { automationWorktreeName, selection, selectionPath };
  if (!options.dryRun && options.promotion === "always") {
    withCheckpointMergeHold(repoRoot, options.pushRemote, sourceCommit, (mergeHold) =>
      runPinnedCheckpoint({ ...context, options: { ...options, mergeHold } }, input),
    );
  } else {
    runPinnedCheckpoint(context, input);
  }
}

interface CheckpointSelection {
  readonly automationWorktreeName: string | undefined;
  readonly selection: RecoverySelection | undefined;
  readonly selectionPath: string;
}

function runPinnedCheckpoint(context: CheckpointContext, input: CheckpointSelection): void {
  const { repoRoot, options, replay, sourceCommit } = context;
  const { selection, selectionPath } = input;
  prepareCheckpointRepository(repoRoot, options, replay);
  const { checkpoints, installables } = checkpointInputs(repoRoot, options);
  // A published immutable tag preserves a selected repair even if its selection still exists.
  const publishedRecovery = selection && publishedRecoveryInstallable(installables, selection);
  if (selection && publishedRecovery) {
    options.mergeHold?.trackTag(publishedRecovery.tag);
    resumePublishedRecovery(context, selectionPath, selection);
    return;
  }
  if (selection) assertPendingRecovery(context, selection);
  if (options.pushTags && !options.dryRun)
    reportCheckpointImportDrift(repoRoot, selection?.sourceCommit ?? sourceCommit);
  const plan = planCheckpointRun(context, checkpoints, installables, selection);
  const execution = { ...context, plan, checkpoints, installables };
  printCheckpointPlan(execution);
  if (options.dryRun) return;
  executeCheckpointPlan(execution, input);
}

function executeCheckpointPlan(execution: CheckpointExecution, input: CheckpointSelection): void {
  const { automationWorktreeName, selection, selectionPath } = input;
  const { repoRoot, options, automationWorktree, installables, plan } = execution;
  if (options.revisionOnly) {
    releasePublishedPinnedRevision(
      repoRoot,
      automationWorktree(),
      installables.filter((installable) => installable.nightly.tag === options.revisionOnly),
    );
  }
  if (selection) {
    publishSelectedRecovery(execution, selectionPath, selection);
    return;
  }
  const candidate = prepareCheckpointCandidate(execution);
  const bootstrapTag = plan.bootstrapCheckpoint
    ? publishBootstrap(execution, candidate)
    : undefined;
  if (plan.missingNightlies.length === 0) {
    finishWithoutNewNightlies(execution, candidate, bootstrapTag, automationWorktreeName);
    return;
  }
  checkpointMissingNightlies(execution, candidate, bootstrapTag);
}
