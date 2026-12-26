// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Local Git orchestration intentionally uses host processes.
import {
  sourceObjectRef,
  installablePublicationArgs,
  checkpointTrailer,
  type EffectiveReplayConfiguration,
  type CheckpointReplayMode,
} from "../lastcode-carry-checkpoint.ts";
import { splitLines, git, run } from "./git.ts";
import type { CheckpointOptions } from "./options.ts";
import {
  parseLastCodeInstallableTag,
  type NightlyTag,
  checkpointTagFromNightlyTag,
} from "../lastcode-nightly.ts";
import { appendCheckpointRunForOptions } from "./run-records.ts";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import { readCheckpointPostPublishPending } from "../lib/lastcode-checkpoint-service-run-now.mjs";
import {
  CheckpointPostPublishError,
  checkpointPostPublishGate,
} from "../lastcode-checkpoint-post-publish.ts";
import { validateInstallableMigrations } from "../lastcode-migration-validation.ts";
import { nextRevisionPlan, type RevisionPlan } from "./revision-plan.ts";
import type { CheckpointExecution } from "./run.ts";

export function checkpointTagPushArgs(
  pushRemote: string,
  checkpointTag: string,
  validation:
    | { readonly kind: "smoke" }
    | {
        readonly candidateCommit: string;
        readonly checkoutHead: string;
        readonly kind: "pre-push";
      },
): ReadonlyArray<string> {
  if (validation.kind === "smoke") {
    return ["push", "--no-verify", pushRemote, checkpointTag];
  }
  if (validation.candidateCommit !== validation.checkoutHead) {
    throw new Error(
      `Refusing to publish ${checkpointTag}: the pre-push hook would validate ${validation.checkoutHead}, not checkpoint commit ${validation.candidateCommit}. Run with checkpoint smoke enabled.`,
    );
  }
  return ["push", pushRemote, checkpointTag];
}

export function immutableRemoteSourceCommit(
  repoRoot: string,
  remote: string,
  installableTag: string,
  sourceCommit: string,
): string | undefined {
  const ref = sourceObjectRef(installableTag);
  const remoteCommit = splitLines(git(repoRoot, ["ls-remote", remote, ref]))[0]?.split(/\s+/)[0];
  if (remoteCommit && remoteCommit !== sourceCommit) {
    throw new Error(
      `Immutable source ref ${ref} already names ${remoteCommit}, expected ${sourceCommit}.`,
    );
  }
  return remoteCommit;
}

function installableTagPushArgs(
  repoRoot: string,
  remote: string,
  installableTag: string,
  sourceCommit: string,
  validation:
    | { readonly kind: "smoke" }
    | {
        readonly candidateCommit: string;
        readonly checkoutHead: string;
        readonly kind: "pre-push";
      },
): ReadonlyArray<string> {
  const tagArgs = checkpointTagPushArgs(remote, installableTag, validation);
  return installablePublicationArgs({
    remote,
    installableTag,
    sourceCommit,
    noVerify: tagArgs.includes("--no-verify"),
    ...(immutableRemoteSourceCommit(repoRoot, remote, installableTag, sourceCommit)
      ? { expectedRemoteSource: sourceCommit }
      : {}),
  });
}

function publishedCheckpointCommit(
  repoRoot: string,
  remote: string,
  tag: string,
): string | undefined {
  const ref = `refs/tags/${tag}`;
  const peeledRef = `${ref}^{}`;
  const refs = new Map(
    splitLines(git(repoRoot, ["ls-remote", remote, ref, peeledRef])).map((line) => {
      const [commit, name] = line.split("\t");
      return [name, commit] as const;
    }),
  );
  return refs.get(peeledRef) ?? refs.get(ref);
}

export function postPublishGateForRun(
  repoRoot: string,
  commonDirectory: string,
  options: CheckpointOptions,
  selectionPath: string,
): CheckpointOptions["postPublish"] {
  if (options.dryRun) return undefined;
  const pending = readCheckpointPostPublishPending(commonDirectory);
  if (options.selectRecovery) {
    if (
      pending &&
      !pending.revisionOnly &&
      NodeFS.existsSync(selectionPath) &&
      publishedCheckpointCommit(repoRoot, pending.remote, pending.tag)
    ) {
      throw new CheckpointPostPublishError(
        "Finish the pending selected checkpoint recovery before changing its selection.",
      );
    }
    return undefined;
  }
  if (pending && !options.pushTags) {
    throw new CheckpointPostPublishError(
      `Checkpoint ${pending.tag} has a pending post-publish command. Retry with --push-tags.`,
    );
  }
  if (
    options.revisionOnly &&
    pending &&
    !pending.revisionOnly &&
    NodeFS.existsSync(selectionPath)
  ) {
    throw new CheckpointPostPublishError(
      "Finish the pending selected checkpoint recovery before running --revision-only.",
    );
  }
  if (options.pushTags)
    return checkpointPostPublishGate(repoRoot, commonDirectory, options, pending);
  return undefined;
}

export function pushInstallableTag(input: {
  readonly repoRoot: string;
  readonly checkout: string;
  readonly remote: string;
  readonly installableTag: string;
  readonly sourceCommit: string;
  readonly candidateCommit: string;
  readonly smokeValidated: boolean;
}): void {
  const { repoRoot, checkout, remote, installableTag, sourceCommit, candidateCommit } = input;
  const validation = input.smokeValidated
    ? ({ kind: "smoke" } as const)
    : ({
        kind: "pre-push",
        candidateCommit,
        checkoutHead: git(checkout, ["rev-parse", "HEAD"]),
      } as const);
  run(
    checkout,
    "git",
    installableTagPushArgs(repoRoot, remote, installableTag, sourceCommit, validation),
  );
}

export function retryCheckpointPostPublish(repoRoot: string, options: CheckpointOptions): void {
  const postPublish = options.postPublish;
  if (!postPublish) return;
  const started = Date.now();
  const pending = postPublish.retry((tag) => {
    options.mergeHold?.trackTag(tag);
    return publishedCheckpointCommit(repoRoot, options.pushRemote, tag);
  });
  if (!pending) return;
  const nightly = parseLastCodeInstallableTag(pending.tag)!.nightly;
  const contents = git(repoRoot, [
    "for-each-ref",
    `refs/tags/${pending.tag}`,
    "--format=%(contents)",
  ]);
  const replayMode = checkpointReplayMode(contents);
  const rollbackReason = checkpointTrailer(contents, "Rollback-Reason");
  const sourceCommit = checkpointSourceCommit(contents);
  const finished = Date.now();
  appendCheckpointRunForOptions(pending.revisionOnly ? { revisionOnly: nightly.tag } : {}, {
    schemaVersion: 1,
    status: "success",
    upstreamTag: nightly.tag,
    startedAt: new Date(started).toISOString(),
    finishedAt: new Date(finished).toISOString(),
    durationMs: finished - started,
    commitsRebased: Number(checkpointTrailer(contents, "Fork-Commits-Rebased") ?? 0),
    checkpointCommit: pending.commit,
    checkpointTag: pending.tag,
    ...(replayMode ? { replayMode } : {}),
    ...(rollbackReason && replayMode === "historical" ? { rollbackReason } : {}),
    ...(sourceCommit ? { sourceCommit, sourceObjectRef: sourceObjectRef(pending.tag) } : {}),
  });
}

export function checkpointFailureDisposition(
  pendingCheckpointTag: string | undefined,
  recoveryBranch: string,
  tagDeleted = true,
  preserveRecovery = false,
): { readonly cleanup: boolean; readonly recoveryBranch?: string } {
  return pendingCheckpointTag && tagDeleted && !preserveRecovery
    ? { cleanup: true }
    : { cleanup: false, recoveryBranch };
}

export function carryBootstrapFailureDisposition(input: {
  readonly failurePhase: "publication" | "smoke";
  readonly pendingCheckpointTag?: string;
  readonly recoveryBranch?: string;
  readonly tagDeleted: boolean;
}): { readonly cleanup: boolean; readonly recoveryBranch?: string } {
  if (!input.recoveryBranch) return { cleanup: false };
  return checkpointFailureDisposition(
    input.pendingCheckpointTag,
    input.recoveryBranch,
    input.tagDeleted,
    input.failurePhase !== "publication",
  );
}

export function deleteCheckpointTag(repoRoot: string, checkpointTag: string): boolean {
  const result = NodeChildProcess.spawnSync("git", ["tag", "--delete", checkpointTag], {
    cwd: repoRoot,
    stdio: "ignore",
  });
  if (result.error) return false;
  if (result.status !== 0) return false;
  const sourceRef = sourceObjectRef(checkpointTag);
  const sourceCommit = git(repoRoot, ["rev-parse", "--verify", sourceRef], {
    allowFailure: true,
  });
  if (sourceCommit) git(repoRoot, ["update-ref", "-d", sourceRef, sourceCommit]);
  return true;
}

function ensureLocalSourceObjectRef(
  repoRoot: string,
  installableTag: string,
  sourceCommit: string,
): boolean {
  const ref = sourceObjectRef(installableTag);
  const existing = git(repoRoot, ["rev-parse", "--verify", `${ref}^{commit}`], {
    allowFailure: true,
  });
  if (existing && existing !== sourceCommit) {
    throw new Error(
      `Immutable source ref ${ref} already names ${existing}, expected ${sourceCommit}.`,
    );
  }
  if (existing) return false;
  git(repoRoot, ["update-ref", ref, sourceCommit, "0000000000000000000000000000000000000000"]);
  return true;
}

export function checkpointMessage(input: {
  readonly upstreamTag: string;
  readonly upstreamCommit: string;
  readonly commit: string;
  readonly sourceRef: string;
  readonly sourceCommit: string;
  readonly replay: EffectiveReplayConfiguration;
  readonly sourceObjectRef: string;
  readonly timing: {
    readonly commitsRebased: number;
    readonly durationMs: number;
    readonly finishedAt: string;
    readonly startedAt: string;
  };
}): string {
  return [
    `LastCode checkpoint for ${input.upstreamTag}`,
    "",
    `Upstream-Tag: ${input.upstreamTag}`,
    `Upstream-Commit: ${input.upstreamCommit}`,
    `LastCode-Commit: ${input.commit}`,
    `Source-Ref: ${input.sourceRef}`,
    `Source-Commit: ${input.sourceCommit}`,
    `Source-Object-Ref: ${input.sourceObjectRef}`,
    `Replay-Mode: ${input.replay.mode}`,
    ...(input.replay.rollbackReason ? [`Rollback-Reason: ${input.replay.rollbackReason}`] : []),
    `Fork-Commits-Rebased: ${input.timing.commitsRebased}`,
    `Started-At: ${input.timing.startedAt}`,
    `Finished-At: ${input.timing.finishedAt}`,
    `Duration-Ms: ${input.timing.durationMs}`,
    `Created-At: ${input.timing.finishedAt}`,
  ].join("\n");
}

export function checkpointSourceCommit(message: string): string | undefined {
  return checkpointTrailer(message, "Source-Commit");
}

export function checkpointReplayMode(message: string): CheckpointReplayMode | undefined {
  const mode = checkpointTrailer(message, "Replay-Mode");
  return mode === "carry" || mode === "historical" ? mode : undefined;
}

export function revisionMessage(input: {
  readonly commit: string;
  readonly createdAt: string;
  readonly revision: number;
  readonly sourceCommit: string;
  readonly sourceRef: string;
  readonly upstreamCommit: string;
  readonly upstreamTag: string;
  readonly replay: EffectiveReplayConfiguration;
  readonly sourceObjectRef: string;
}): string {
  return [
    `LastCode revision ${input.revision} for ${input.upstreamTag}`,
    "",
    `Upstream-Tag: ${input.upstreamTag}`,
    `Upstream-Commit: ${input.upstreamCommit}`,
    `LastCode-Commit: ${input.commit}`,
    `Source-Ref: ${input.sourceRef}`,
    `Source-Commit: ${input.sourceCommit}`,
    `Source-Object-Ref: ${input.sourceObjectRef}`,
    `Replay-Mode: ${input.replay.mode}`,
    ...(input.replay.rollbackReason ? [`Rollback-Reason: ${input.replay.rollbackReason}`] : []),
    `Revision: ${input.revision}`,
    `Created-At: ${input.createdAt}`,
  ].join("\n");
}

interface TagCandidate {
  readonly repoRoot: string;
  readonly upstreamCommit: string;
  readonly commit: string;
  readonly sourceCommit: string;
  readonly options: CheckpointOptions;
  readonly replay: EffectiveReplayConfiguration;
}

type CheckpointTiming = Parameters<typeof checkpointMessage>[0]["timing"];

function writeInstallableTag(
  candidate: TagCandidate,
  nightlyTag: string,
  installableTag: string,
  annotation: (canonicalSourceRef: string) => string,
): string {
  const { repoRoot, upstreamCommit, commit, sourceCommit, options } = candidate;
  assertPinnedNightly(repoRoot, nightlyTag, upstreamCommit);
  validateInstallableMigrations({
    repoRoot,
    candidateRef: commit,
    upstreamRef: upstreamCommit,
    installableTag,
    sourceRef: sourceCommit,
  });
  if (options.pushTags && options.upstreamRemote) {
    assertRemotePinnedNightly(repoRoot, options.upstreamRemote, nightlyTag, upstreamCommit);
  }
  options.postPublish?.prepare(installableTag, commit);
  const canonicalSourceRef = sourceObjectRef(installableTag);
  const sourceRefCreated = ensureLocalSourceObjectRef(repoRoot, installableTag, sourceCommit);
  try {
    git(repoRoot, [
      "tag",
      "--annotate",
      installableTag,
      commit,
      "--message",
      annotation(canonicalSourceRef),
    ]);
  } catch (error) {
    if (sourceRefCreated) git(repoRoot, ["update-ref", "-d", canonicalSourceRef, sourceCommit]);
    throw error;
  }
  if (options.pushTags) options.mergeHold?.trackTag(installableTag);
  return installableTag;
}

export function createCheckpointTag(
  candidate: TagCandidate,
  nightly: NightlyTag,
  timing: CheckpointTiming,
): string {
  const { upstreamCommit, commit, sourceCommit, options, replay } = candidate;
  const tag = checkpointTagFromNightlyTag(nightly.tag);
  return writeInstallableTag(candidate, nightly.tag, tag, (canonicalSourceRef) =>
    checkpointMessage({
      upstreamTag: nightly.tag,
      upstreamCommit,
      commit,
      sourceRef: options.sourceRef,
      sourceCommit,
      replay,
      sourceObjectRef: canonicalSourceRef,
      timing,
    }),
  );
}

export function createRevisionTag(
  candidate: TagCandidate,
  plan: Extract<RevisionPlan, { kind: "create" }>,
): string {
  const { upstreamCommit, commit, sourceCommit, options, replay } = candidate;
  return writeInstallableTag(
    candidate,
    plan.nightly.tag,
    plan.installableTag,
    (canonicalSourceRef) =>
      revisionMessage({
        upstreamTag: plan.nightly.tag,
        upstreamCommit,
        commit,
        sourceRef: options.sourceRef,
        sourceCommit,
        replay,
        sourceObjectRef: canonicalSourceRef,
        revision: plan.revision,
        createdAt: new Date().toISOString(),
      }),
  );
}

export function createNightlyInstallableTag(
  execution: CheckpointExecution,
  input: Pick<TagCandidate, "commit" | "sourceCommit" | "upstreamCommit">,
  nightly: NightlyTag,
  timing: CheckpointTiming,
): string {
  const { repoRoot, options, replay, checkpoints, installables } = execution;
  const candidate = { repoRoot, options, replay, ...input };
  if (checkpoints.some((checkpoint) => checkpoint.nightly.tag === nightly.tag)) {
    return createRevisionTag(candidate, nextRevisionPlan(nightly, installables));
  }
  return createCheckpointTag(candidate, nightly, timing);
}

export function assertPinnedNightly(repoRoot: string, tag: string, expectedCommit: string): void {
  if (git(repoRoot, ["rev-parse", `${tag}^{commit}`]) !== expectedCommit) {
    throw new Error(
      `Upstream nightly ${tag} changed after selection. Retain and inspect the pinned target ${expectedCommit}; do not publish a different base under this tag.`,
    );
  }
}

function assertRemotePinnedNightly(
  repoRoot: string,
  remote: string,
  tag: string,
  expectedCommit: string,
): void {
  const ref = `refs/tags/${tag}`;
  const refs = new Map(
    git(repoRoot, ["ls-remote", remote, ref, `${ref}^{}`])
      .split("\n")
      .map((line) => {
        const [commit, name] = line.split("\t");
        return [name, commit] as const;
      }),
  );
  if ((refs.get(`${ref}^{}`) ?? refs.get(ref)) !== expectedCommit) {
    throw new Error(
      `Upstream nightly ${tag} changed after selection on ${remote}. Retain and inspect the pinned target ${expectedCommit}; do not publish a different base under this tag.`,
    );
  }
}
