// oxlint-disable effecttsgo/global-console -- Local checkpoint command reports progress and run timing.
import {
  type NightlyTag,
  parseNightlyTag,
  checkpointTagFromNightlyTag,
  compareNightlyTags,
  resolveLatestNightlyTag,
  resolveUncheckpointedNightlies,
} from "../lastcode-nightly.ts";
import {
  type CheckpointRef,
  type InstallableRef,
  latestCheckpointAncestor,
} from "./installable-refs.ts";
import type { CheckpointContext, CheckpointExecution } from "./run.ts";
import type { RecoverySelection } from "./recovery-selection.ts";
import { splitLines, git, isAncestor } from "./git.ts";
import { revisionOnlyNightlyTags, resolveRevisionPlan } from "./revision-plan.ts";
import { supersedeFailedRecovery, recoverySupersessionMode } from "./recovery-retirement.ts";
import type { CheckpointOptions } from "./options.ts";

export interface CheckpointPlan {
  readonly baseNightly: NightlyTag;
  readonly bootstrapCheckpoint: boolean;
  readonly candidateRef: string;
  readonly missingNightlies: ReadonlyArray<NightlyTag>;
}

export function resolveCarryCheckpointPlan(input: {
  readonly checkpointRefs: ReadonlyArray<CheckpointRef>;
  readonly installableRefs: ReadonlyArray<InstallableRef>;
  readonly nightlyTags: ReadonlyArray<string>;
  readonly bootstrapBase: string;
  readonly selectedNightlyTag?: string;
  readonly resolveCommit: (ref: string) => string;
}): CheckpointPlan & { readonly previousCompact?: InstallableRef } {
  const previousCompact = input.installableRefs.findLast(
    (installable) => installable.replayMode === "carry",
  );
  const baseNightly =
    previousCompact?.nightly ??
    input.nightlyTags
      .map(parseNightlyTag)
      .filter((nightly): nightly is NightlyTag => nightly !== undefined)
      .find(
        (nightly) => input.resolveCommit(nightly.tag) === input.resolveCommit(input.bootstrapBase),
      );
  if (!baseNightly) throw new Error("Carry bootstrap base is not an available upstream nightly.");
  const checkpointTags = input.checkpointRefs.map(({ checkpointTag }) => checkpointTag);
  const compactNightlies = new Set(
    input.installableRefs
      .filter((installable) => installable.replayMode === "carry")
      .map((installable) => installable.nightly.tag),
  );
  return {
    baseNightly,
    bootstrapCheckpoint: !checkpointTags.includes(checkpointTagFromNightlyTag(baseNightly.tag)),
    candidateRef: previousCompact?.tag ?? input.bootstrapBase,
    missingNightlies: input.nightlyTags
      .map(parseNightlyTag)
      .filter((nightly): nightly is NightlyTag => nightly !== undefined)
      .filter(
        (nightly) =>
          compareNightlyTags(nightly, baseNightly) > 0 &&
          !compactNightlies.has(nightly.tag) &&
          (!input.selectedNightlyTag || nightly.tag === input.selectedNightlyTag),
      )
      .toSorted(compareNightlyTags)
      .slice(-1),
    ...(previousCompact ? { previousCompact } : {}),
  };
}

export function resolveCheckpointPlan(input: {
  readonly checkpointRefs: ReadonlyArray<CheckpointRef>;
  readonly nightlyTags: ReadonlyArray<string>;
  readonly sourceCommit: string;
  readonly sourceCheckpointTag?: string;
  readonly sourceNightlyTags: ReadonlyArray<string>;
  readonly sourceRef: string;
  readonly supersedeThroughNightlyTag?: string;
  readonly selectedNightlyTag?: string;
}): CheckpointPlan {
  const selectedCheckpoint = input.selectedNightlyTag
    ? input.checkpointRefs.find((checkpoint) => checkpoint.nightly.tag === input.selectedNightlyTag)
    : undefined;
  if (selectedCheckpoint) {
    // An explicitly incorporated repair is a revision of the same published nightly.
    return {
      baseNightly: selectedCheckpoint.nightly,
      bootstrapCheckpoint: false,
      candidateRef: input.sourceRef,
      missingNightlies: [],
    };
  }
  const latestCheckpoint = input.checkpointRefs.at(-1);
  const sourceCheckpoint = input.checkpointRefs.find(
    (checkpoint) => checkpoint.checkpointTag === input.sourceCheckpointTag,
  );
  const sourceBase = sourceCheckpoint?.nightly ?? resolveLatestNightlyTag(input.sourceNightlyTags);
  if (!sourceBase) {
    throw new Error(`${input.sourceRef} is not based on a recognizable upstream nightly tag.`);
  }

  const latestCheckpointMatchesSource = latestCheckpoint?.sourceCommit === input.sourceCommit;
  const candidateRef =
    latestCheckpoint && latestCheckpointMatchesSource
      ? latestCheckpoint.checkpointTag
      : input.sourceRef;
  const candidateBase = candidateRef === input.sourceRef ? sourceBase : latestCheckpoint?.nightly;
  if (!candidateBase) throw new Error("Could not resolve the LastCode checkpoint base.");

  const checkpointTags = input.checkpointRefs.map(({ checkpointTag }) => checkpointTag);
  const supersedeThrough = input.supersedeThroughNightlyTag
    ? parseNightlyTag(input.supersedeThroughNightlyTag)
    : undefined;
  const targetNightly = input.selectedNightlyTag ?? resolveLatestNightlyTag(input.nightlyTags)?.tag;
  const missingNightlies = resolveUncheckpointedNightlies(
    targetNightly ? [targetNightly] : [],
    checkpointTags,
  ).filter(
    (nightly) =>
      compareNightlyTags(nightly, candidateBase) > 0 &&
      (!supersedeThrough || compareNightlyTags(nightly, supersedeThrough) > 0),
  );

  return {
    baseNightly: candidateBase,
    bootstrapCheckpoint: !checkpointTags.includes(checkpointTagFromNightlyTag(candidateBase.tag)),
    candidateRef,
    missingNightlies,
  };
}

export interface PinnedCheckpointPlan extends CheckpointPlan {
  readonly baseNightly: NightlyTag & { readonly commit: string };
  readonly missingNightlies: ReadonlyArray<NightlyTag & { readonly commit: string }>;
  readonly previousCompact?: InstallableRef;
}

export function planCheckpointRun(
  context: CheckpointContext,
  checkpoints: ReadonlyArray<CheckpointRef>,
  installables: ReadonlyArray<InstallableRef>,
  selection: RecoverySelection | undefined,
): PinnedCheckpointPlan {
  const { repoRoot, options, replay, sourceCommit } = context;
  const sourceAncestor = latestCheckpointAncestor(repoRoot, checkpoints, sourceCommit);
  const sourceNightlyTags = splitLines(
    git(repoRoot, ["tag", "--merged", sourceCommit, "--list", "v*-nightly.*"]),
  );
  const availableNightlyTags = splitLines(git(repoRoot, ["tag", "--list", "v*-nightly.*"]));
  const nightlyTags = options.revisionOnly
    ? revisionOnlyNightlyTags(
        options.revisionOnly,
        installables,
        sourceCommit,
        sourceNightlyTags,
        (ancestor, descendant) => isAncestor(repoRoot, ancestor, descendant),
      )
    : availableNightlyTags;
  const supersededNightly = supersedeFailedRecovery(
    repoRoot,
    nightlyTags,
    recoverySupersessionMode({
      dryRun: options.dryRun,
      enabled: options.supersedeFailedRecovery && !selection,
    }),
  );
  const selectedPlan =
    replay.configuredMode === "carry"
      ? {
          ...resolveCarryCheckpointPlan({
            checkpointRefs: checkpoints,
            installableRefs: installables,
            nightlyTags,
            ...(selection ? { selectedNightlyTag: selection.nightlyTag } : {}),
            bootstrapBase: replay.bootstrap?.base ?? "",
            resolveCommit: (ref) => git(repoRoot, ["rev-parse", `${ref}^{commit}`]),
          }),
          ...(replay.mode === "historical" ? { candidateRef: options.sourceRef } : {}),
        }
      : resolveCheckpointPlan({
          checkpointRefs: checkpoints,
          nightlyTags,
          sourceCommit,
          ...(sourceAncestor ? { sourceCheckpointTag: sourceAncestor.checkpointTag } : {}),
          sourceNightlyTags,
          ...(selection ? { selectedNightlyTag: selection.nightlyTag } : {}),
          sourceRef: options.sourceRef,
          ...(supersededNightly ? { supersedeThroughNightlyTag: supersededNightly.tag } : {}),
        });
  const pinNightly = (nightly: NightlyTag) => ({
    ...nightly,
    commit: git(repoRoot, ["rev-parse", `${nightly.tag}^{commit}`]),
  });
  const plan = {
    ...selectedPlan,
    baseNightly: pinNightly(selectedPlan.baseNightly),
    missingNightlies: selectedPlan.missingNightlies.map(pinNightly),
  };
  assertRunPlan(options, plan, selection);
  return plan;
}

function assertRunPlan(
  options: CheckpointOptions,
  plan: PinnedCheckpointPlan,
  selection: RecoverySelection | undefined,
): void {
  if (
    options.revisionOnly &&
    (plan.baseNightly.tag !== options.revisionOnly ||
      plan.bootstrapCheckpoint ||
      plan.missingNightlies.length > 0)
  ) {
    throw new Error(
      `Pinned revision planning escaped ${options.revisionOnly}; refusing checkpoint or bootstrap work.`,
    );
  }
  if (
    selection &&
    (plan.bootstrapCheckpoint
      ? plan.baseNightly.tag
      : (plan.missingNightlies[0]?.tag ?? plan.baseNightly.tag)) !== selection.nightlyTag
  ) {
    throw new Error(
      "Selected recovery is not the next unpublished checkpoint; inspect before selecting again.",
    );
  }
}

export function printCheckpointPlan({
  repoRoot,
  options,
  replay,
  sourceCommit,
  plan,
  installables,
}: CheckpointExecution): void {
  console.log(`[lastcode:checkpoint] Source: ${plan.candidateRef}`);
  console.log(`[lastcode:checkpoint] Upstream base: ${plan.baseNightly.tag}`);
  if (plan.bootstrapCheckpoint) {
    console.log(
      `[lastcode:checkpoint] ${options.dryRun ? "Would create" : "Creating"} bootstrap checkpoint ${checkpointTagFromNightlyTag(plan.baseNightly.tag)}.`,
    );
  }
  for (const nightly of plan.missingNightlies) {
    console.log(
      `[lastcode:checkpoint] ${options.dryRun ? "Would checkpoint" : "Checkpointing"} ${nightly.tag}.`,
    );
  }
  if (!plan.bootstrapCheckpoint && plan.missingNightlies.length === 0) {
    const revisionPlan = resolveRevisionPlan({
      installableRefs: installables,
      sourceCommit,
      isAncestor: (ancestor, descendant) => isAncestor(repoRoot, ancestor, descendant),
      replayMode: replay.mode,
    });
    if (revisionPlan.kind === "create") {
      console.log(
        `[lastcode:checkpoint] ${options.dryRun ? "Would publish" : "Publishing"} ${revisionPlan.installableTag}.`,
      );
    } else if (revisionPlan.kind === "represented" && revisionPlan.installable.revision > 0) {
      console.log(
        `[lastcode:checkpoint] ${revisionPlan.installable.tag} already represents current LastCode main.`,
      );
    }
  }
}
