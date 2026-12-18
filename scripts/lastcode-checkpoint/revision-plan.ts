import type { InstallableRef } from "./installable-refs.ts";
import {
  parseNightlyTag,
  compareLastCodeInstallableTags,
  type NightlyTag,
  compareNightlyTags,
  revisionTagFromNightlyTag,
  checkpointTagFromNightlyTag,
} from "../lastcode-nightly.ts";
import type { CheckpointReplayMode } from "../lastcode-carry-checkpoint.ts";

export function revisionOnlyNightlyTags(
  requestedTag: string,
  installables: ReadonlyArray<InstallableRef>,
  sourceCommit: string,
  sourceNightlyTags: ReadonlyArray<string>,
  isAncestor: (ancestor: string, descendant: string) => boolean,
): ReadonlyArray<string> {
  const requested = parseNightlyTag(requestedTag);
  if (!requested) throw new Error("--revision-only requires an exact upstream nightly tag.");

  const latest = installables.toSorted(compareLastCodeInstallableTags).at(-1);
  if (!latest) {
    throw new Error("--revision-only requires a published LastCode installable base.");
  }
  if (latest.nightly.tag !== requested.tag) {
    throw new Error(
      `--revision-only must name the latest published LastCode installable base ${latest.nightly.tag}; received ${requested.tag}.`,
    );
  }

  const representedSource = latest.sourceObjectRef ?? latest.sourceCommit;
  if (
    !isAncestor(latest.commit, sourceCommit) &&
    (!representedSource || !isAncestor(representedSource, sourceCommit))
  ) {
    throw new Error(
      `Current LastCode source ${sourceCommit} does not contain the source represented by ${latest.tag}.`,
    );
  }

  const newerSourceNightly = sourceNightlyTags
    .map(parseNightlyTag)
    .filter((nightly): nightly is NightlyTag => nightly !== undefined)
    .filter((nightly) => compareNightlyTags(nightly, requested) > 0)
    .toSorted(compareNightlyTags)
    .at(-1);
  if (newerSourceNightly) {
    throw new Error(
      `Current LastCode source contains newer upstream nightly ${newerSourceNightly.tag}; refusing to label it as a revision of ${requested.tag}.`,
    );
  }
  return [requested.tag];
}

export type RevisionPlan =
  | { readonly kind: "represented"; readonly installable: InstallableRef }
  | {
      readonly kind: "create";
      readonly installableTag: string;
      readonly nightly: NightlyTag;
      readonly ontoRef: string;
      readonly replayBase?: string;
      readonly revision: number;
    }
  | { readonly kind: "unavailable" };

export function nextRevisionPlan(
  nightly: NightlyTag,
  installables: ReadonlyArray<InstallableRef>,
): Extract<RevisionPlan, { kind: "create" }> {
  const revision =
    Math.max(
      0,
      ...installables
        .filter((installable) => installable.nightly.tag === nightly.tag)
        .map((installable) => installable.revision),
    ) + 1;
  return {
    kind: "create",
    installableTag: revisionTagFromNightlyTag(nightly.tag, revision),
    nightly,
    ontoRef: checkpointTagFromNightlyTag(nightly.tag),
    revision,
  };
}

export function resolveRevisionPlan(input: {
  readonly installableRefs: ReadonlyArray<InstallableRef>;
  readonly sourceCommit: string;
  readonly isAncestor: (ancestor: string, descendant: string) => boolean;
  readonly replayMode?: CheckpointReplayMode;
}): RevisionPlan {
  const installables = input.installableRefs.toSorted(compareLastCodeInstallableTags);
  const represented = installables.findLast(
    (installable) =>
      installable.commit === input.sourceCommit || installable.sourceCommit === input.sourceCommit,
  );
  if (represented) {
    if (input.replayMode === "historical" && represented.replayMode === "carry") {
      const replacement = nextRevisionPlan(represented.nightly, installables);
      return {
        ...replacement,
        ontoRef: represented.tag,
        replayBase: represented.sourceCommit ?? represented.commit,
      };
    }
    return { kind: "represented", installable: represented };
  }

  const latest = installables.at(-1);
  if (!latest) return { kind: "unavailable" };

  let replayBase: string | undefined;
  if (!input.isAncestor(latest.commit, input.sourceCommit)) {
    const related = installables.findLast((installable) => {
      if (input.isAncestor(installable.commit, input.sourceCommit)) return true;
      return (
        installable.sourceCommit !== undefined &&
        input.isAncestor(installable.sourceCommit, input.sourceCommit)
      );
    });
    if (!related) {
      throw new Error(
        `Latest installable ${latest.tag} cannot be related to LastCode main ${input.sourceCommit}.`,
      );
    }
    replayBase = input.isAncestor(related.commit, input.sourceCommit)
      ? related.commit
      : related.sourceCommit;
  }

  const revision =
    Math.max(
      0,
      ...installables
        .filter((installable) => installable.nightly.tag === latest.nightly.tag)
        .map((installable) => installable.revision),
    ) + 1;
  return {
    kind: "create",
    installableTag: revisionTagFromNightlyTag(latest.nightly.tag, revision),
    nightly: latest.nightly,
    ontoRef: latest.tag,
    ...(replayBase ? { replayBase } : {}),
    revision,
  };
}
