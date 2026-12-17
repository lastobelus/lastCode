import {
  type NightlyTag,
  type LastCodeInstallableTag,
  nightlyTagFromCheckpointTag,
  parseNightlyTag,
  compareNightlyTags,
  parseLastCodeInstallableTag,
  compareLastCodeInstallableTags,
} from "../lastcode-nightly.ts";
import {
  type CheckpointReplayMode,
  checkpointTrailer,
  type CarryBootstrap,
  validateHistoricalBootstrapSourceTag,
} from "../lastcode-carry-checkpoint.ts";
import { splitLines, git, isAncestor } from "./git.ts";
import {
  checkpointSourceCommit,
  checkpointReplayMode,
  deleteCheckpointTag,
} from "./tag-publication.ts";
import type { CheckpointOptions } from "./options.ts";

const CHECKPOINT_TAG_GLOB = "lastcode/checkpoint/v*-nightly.*";

const REVISION_TAG_GLOB = "lastcode/revision/v*-nightly.*";

export interface CheckpointRef {
  readonly checkpointTag: string;
  readonly commit: string;
  readonly nightly: NightlyTag;
  readonly sourceCommit?: string;
}

export interface InstallableRef extends LastCodeInstallableTag {
  readonly commit: string;
  readonly sourceCommit?: string;
  readonly replayMode?: CheckpointReplayMode;
  readonly sourceObjectRef?: string;
}

export function representedSourceFor(installable: InstallableRef): string {
  const representedSource = installable.sourceObjectRef ?? installable.sourceCommit;
  if (!representedSource) {
    throw new Error(`Carry installable ${installable.tag} does not record its represented source.`);
  }
  return representedSource;
}

function listCheckpointRefs(repoRoot: string): ReadonlyArray<CheckpointRef> {
  return splitLines(git(repoRoot, ["tag", "--list", CHECKPOINT_TAG_GLOB]))
    .flatMap((checkpointTag) => {
      const nightlyTag = nightlyTagFromCheckpointTag(checkpointTag);
      const nightly = nightlyTag ? parseNightlyTag(nightlyTag) : undefined;
      const sourceCommit = checkpointSourceCommit(
        git(repoRoot, ["for-each-ref", `refs/tags/${checkpointTag}`, "--format=%(contents)"]),
      );
      return nightly
        ? [
            {
              checkpointTag,
              commit: git(repoRoot, ["rev-list", "-n", "1", checkpointTag]),
              nightly,
              ...(sourceCommit ? { sourceCommit } : {}),
            },
          ]
        : [];
    })
    .toSorted((left, right) => compareNightlyTags(left.nightly, right.nightly));
}

function listInstallableRefs(repoRoot: string): ReadonlyArray<InstallableRef> {
  return splitLines(git(repoRoot, ["tag", "--list", CHECKPOINT_TAG_GLOB, REVISION_TAG_GLOB]))
    .flatMap((tag) => {
      const installable = parseLastCodeInstallableTag(tag);
      if (!installable) return [];
      const contents = git(repoRoot, ["for-each-ref", `refs/tags/${tag}`, "--format=%(contents)"]);
      const sourceCommit = checkpointSourceCommit(contents);
      const replayMode = checkpointReplayMode(contents);
      const canonicalSourceRef = checkpointTrailer(contents, "Source-Object-Ref");
      if (
        canonicalSourceRef &&
        sourceCommit &&
        git(repoRoot, ["rev-parse", "--verify", `${canonicalSourceRef}^{commit}`], {
          allowFailure: true,
        }) !== sourceCommit
      ) {
        throw new Error(
          `Installable ${tag} does not retain Source-Commit ${sourceCommit} at ${canonicalSourceRef}.`,
        );
      }
      return [
        {
          ...installable,
          commit: git(repoRoot, ["rev-list", "-n", "1", tag]),
          ...(sourceCommit ? { sourceCommit } : {}),
          ...(replayMode ? { replayMode } : {}),
          ...(canonicalSourceRef ? { sourceObjectRef: canonicalSourceRef } : {}),
        },
      ];
    })
    .toSorted(compareLastCodeInstallableTags);
}

function publishedInstallableRefs(
  repoRoot: string,
  pushRemote: string,
  installables: ReadonlyArray<InstallableRef>,
): ReadonlyArray<InstallableRef> {
  const remoteRefs = splitLines(
    git(repoRoot, [
      "ls-remote",
      "--tags",
      pushRemote,
      `refs/tags/${CHECKPOINT_TAG_GLOB}`,
      `refs/tags/${REVISION_TAG_GLOB}`,
    ]),
  );
  const published = new Map(
    remoteRefs.flatMap((line) => {
      const [object, ref] = line.split(/\s+/);
      return object && ref?.startsWith("refs/tags/") && !ref.endsWith("^{}")
        ? [[ref.slice("refs/tags/".length), object] as const]
        : [];
    }),
  );
  const peeledCommits = new Map(
    remoteRefs.flatMap((line) => {
      const [commit, ref] = line.split(/\s+/);
      return commit && ref?.startsWith("refs/tags/") && ref.endsWith("^{}")
        ? [[ref.slice("refs/tags/".length, -"^{}".length), commit] as const]
        : [];
    }),
  );
  const localTags = new Set(installables.map(({ tag }) => tag));
  const missingLocalTag = [...published.keys()]
    .filter((tag) => parseLastCodeInstallableTag(tag))
    .find((tag) => !localTags.has(tag));
  if (missingLocalTag) {
    throw new Error(
      `Published installable ${missingLocalTag} is not available locally; fetch before selecting a revision base.`,
    );
  }
  return installables.filter((installable) => {
    if (!published.has(installable.tag)) return false;
    const remoteCommit = peeledCommits.get(installable.tag) ?? published.get(installable.tag);
    if (remoteCommit !== installable.commit) {
      throw new Error(
        `Published installable ${installable.tag} resolves remotely to ${remoteCommit}, but the local tag resolves to ${installable.commit}.`,
      );
    }
    return true;
  });
}

export function validateHistoricalBootstrapSource(input: {
  readonly bootstrap: CarryBootstrap;
  readonly installables: ReadonlyArray<InstallableRef>;
  readonly repoRoot: string;
}): string | undefined {
  const { representedSource, sourceTag } = input.bootstrap;
  if (!representedSource || !sourceTag) return undefined;
  const installable = input.installables.find(({ tag }) => tag === sourceTag);
  return validateHistoricalBootstrapSourceTag(
    input.bootstrap,
    installable
      ? {
          commit: installable.commit,
          annotated:
            git(input.repoRoot, ["cat-file", "-t", `refs/tags/${sourceTag}`], {
              allowFailure: true,
            }) === "tag",
          message: git(input.repoRoot, [
            "for-each-ref",
            `refs/tags/${sourceTag}`,
            "--format=%(contents)",
          ]),
        }
      : undefined,
  );
}

export function unpublishedCheckpointTags(
  localTags: ReadonlyArray<string>,
  remoteOutput: string,
): ReadonlyArray<string> {
  const published = new Set(
    splitLines(remoteOutput)
      .map((line) => line.split(/\s+/)[1])
      .filter(
        (ref): ref is string =>
          ref !== undefined && ref.startsWith("refs/tags/") && !ref.endsWith("^{}"),
      )
      .map((ref) => ref.slice("refs/tags/".length)),
  );
  return localTags.filter((tag) => !published.has(tag));
}

export function latestCheckpointAncestor(
  repoRoot: string,
  checkpoints: ReadonlyArray<CheckpointRef>,
  sourceRef: string,
): CheckpointRef | undefined {
  return checkpoints.findLast((checkpoint) => isAncestor(repoRoot, checkpoint.commit, sourceRef));
}

export function pruneUnpublishedInstallableTags(repoRoot: string, pushRemote: string): void {
  for (const tagGlob of [CHECKPOINT_TAG_GLOB, REVISION_TAG_GLOB]) {
    const localTags = splitLines(git(repoRoot, ["tag", "--list", tagGlob]));
    const remoteOutput = git(repoRoot, ["ls-remote", pushRemote, `refs/tags/${tagGlob}`]);
    for (const tag of unpublishedCheckpointTags(localTags, remoteOutput)) {
      if (!deleteCheckpointTag(repoRoot, tag)) {
        throw new Error(`Could not remove unpublished local installable tag ${tag}.`);
      }
    }
  }
}

export function checkpointInputs(repoRoot: string, options: CheckpointOptions) {
  const sourceCommit = git(repoRoot, ["rev-parse", `${options.sourceRef}^{commit}`]);
  const allCheckpoints = listCheckpointRefs(repoRoot);
  const allInstallables = listInstallableRefs(repoRoot);
  const installables = options.revisionOnly
    ? publishedInstallableRefs(repoRoot, options.pushRemote, allInstallables)
    : allInstallables;
  const publishedInstallableTags = new Set(installables.map(({ tag }) => tag));
  const checkpoints = options.revisionOnly
    ? allCheckpoints.filter(({ checkpointTag }) => publishedInstallableTags.has(checkpointTag))
    : allCheckpoints;
  return { sourceCommit, checkpoints, installables };
}
