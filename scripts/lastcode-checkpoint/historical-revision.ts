// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-date -- Local Git orchestration intentionally uses host processes.
import { type InstallableRef, representedSourceFor } from "./installable-refs.ts";
import type { CheckpointOptions } from "./options.ts";
import {
  type EffectiveReplayConfiguration,
  sourceObjectRef,
} from "../lastcode-carry-checkpoint.ts";
import { resolveRevisionPlan } from "./revision-plan.ts";
import {
  isAncestor,
  git,
  resolveAutomationWorktree,
  run,
  worktreeAddArgs,
  rebaseOnto,
  removeAutomationWorktree,
} from "./git.ts";
import { promoteCheckpoint, runPromotionThenShadow } from "./promotion.ts";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { replayUngroupedOnto } from "../lastcode-carry-replay.ts";
import { normalizeCheckpointCommits } from "../lastcode-quiet-references.ts";
import { runCandidateGate, assertUnchangedCandidate } from "./validation.ts";
import {
  assertPinnedNightly,
  createRevisionTag,
  pushInstallableTag,
  deleteCheckpointTag,
} from "./tag-publication.ts";
import {
  appendCheckpointRunForOptions,
  notify,
  runHistoricalShadowIfNeeded,
} from "./run-records.ts";
import { checkpointFailureRecord } from "../lastcode-checkpoint-history.ts";
import { CheckpointPostPublishError } from "../lastcode-checkpoint-post-publish.ts";

export function publishRevisionIfNeeded(
  repoRoot: string,
  sourceCommit: string,
  installables: ReadonlyArray<InstallableRef>,
  options: CheckpointOptions,
  platform: NodeJS.Platform,
  replay: EffectiveReplayConfiguration,
  automationWorktreeName?: string,
): { readonly handled: boolean } {
  const plan = resolveRevisionPlan({
    installableRefs: installables,
    sourceCommit,
    isAncestor: (ancestor, descendant) => isAncestor(repoRoot, ancestor, descendant),
    replayMode: replay.mode,
  });
  if (plan.kind === "unavailable") return { handled: false };
  if (plan.kind === "represented") {
    options.mergeHold?.trackTag(plan.installable.tag);
    promoteCheckpoint(repoRoot, plan.installable.commit, options, sourceCommit, options.pushTags);
    console.log(
      `[lastcode:checkpoint] ${plan.installable.tag} already represents current LastCode main.`,
    );
    return { handled: true };
  }

  const upstreamCommit = git(repoRoot, ["rev-parse", `${plan.nightly.tag}^{commit}`]);

  const worktree = resolveAutomationWorktree(repoRoot, automationWorktreeName);
  if (NodeFS.existsSync(worktree)) {
    throw new Error(
      `Nightly sync worktree already exists at ${worktree}. Resolve or remove it first.`,
    );
  }
  NodeFS.mkdirSync(NodePath.dirname(worktree), { recursive: true });
  const branch = `${automationWorktreeName ? "sync/revision-only" : "sync/revision"}/${plan.nightly.tag}.${plan.revision}`;
  if (git(repoRoot, ["show-ref", "--verify", `refs/heads/${branch}`], { allowFailure: true })) {
    throw new Error(`Recovery branch ${branch} already exists.`);
  }

  run(repoRoot, "git", worktreeAddArgs(branch, worktree, sourceCommit));
  let completed = false;
  let pendingTag: string | undefined;
  let candidateCommit = sourceCommit;
  const startedAtMs = Date.now();
  let failurePhase: "publication" | "rebase" | "smoke" = "rebase";
  try {
    if (plan.replayBase) {
      console.log(`[lastcode:checkpoint] Replaying new LastCode commits onto ${plan.ontoRef}...`);
      const representedCompact =
        replay.mode === "historical" && replay.configuredMode === "carry"
          ? installables.findLast((installable) => installable.replayMode === "carry")
          : undefined;
      if (representedCompact) {
        replayUngroupedOnto({
          repo: repoRoot,
          worktree,
          sourceBase: representedCompact.nightly.tag,
          currentSource: sourceCommit,
          onto: representedCompact.nightly.tag,
          representedCompactHead: representedCompact.commit,
          representedSource: representedSourceFor(representedCompact),
        });
      } else {
        rebaseOnto(worktree, plan.ontoRef, plan.replayBase);
      }
      candidateCommit = normalizeCheckpointCommits(worktree, plan.nightly.tag);
    }
    // With no replay, the revision tags the existing published source object.
    // Keep that history (which may contain merges) rather than manufacturing new commits.
    failurePhase = "smoke";
    if (options.smoke)
      runCandidateGate(repoRoot, worktree, {
        checkpointTag: plan.installableTag,
        commit: candidateCommit,
        upstreamCommit,
        sourceCommit,
      });
    assertPinnedNightly(repoRoot, plan.nightly.tag, upstreamCommit);
    assertUnchangedCandidate(
      worktree,
      candidateCommit,
      "Revision changed during validation; retain and inspect the worktree.",
    );
    failurePhase = "publication";
    pendingTag = createRevisionTag(
      { repoRoot, upstreamCommit, commit: candidateCommit, sourceCommit, options, replay },
      plan,
    );
    if (options.pushTags) {
      pushInstallableTag({
        repoRoot,
        checkout: repoRoot,
        remote: options.pushRemote,
        installableTag: pendingTag,
        sourceCommit,
        candidateCommit,
        smokeValidated: options.smoke,
      });
    }
    const publishedTag = pendingTag;
    pendingTag = undefined;
    completed = true;
    options.postPublish?.finishPublication();
    const finishedAtMs = Date.now();
    appendCheckpointRunForOptions(
      options,
      {
        schemaVersion: 1,
        status: "success",
        upstreamTag: plan.nightly.tag,
        startedAt: new Date(startedAtMs).toISOString(),
        finishedAt: new Date(finishedAtMs).toISOString(),
        durationMs: finishedAtMs - startedAtMs,
        commitsRebased: 0,
        checkpointCommit: candidateCommit,
        checkpointTag: publishedTag,
        replayMode: replay.mode,
        ...(replay.rollbackReason ? { rollbackReason: replay.rollbackReason } : {}),
        sourceObjectRef: sourceObjectRef(publishedTag),
        sourceCommit,
      },
      worktree,
    );
  } catch (error) {
    if (pendingTag) completed = deleteCheckpointTag(repoRoot, pendingTag);
    appendCheckpointRunForOptions(
      options,
      checkpointFailureRecord({
        commitsRebased: 0,
        error,
        failurePhase: error instanceof CheckpointPostPublishError ? "post-publish" : failurePhase,
        ...(!completed ? { recoveryBranch: branch } : {}),
        replayMode: replay.mode,
        ...(replay.rollbackReason ? { rollbackReason: replay.rollbackReason } : {}),
        sourceCommit,
        startedAtMs,
        upstreamTag: plan.nightly.tag,
      }),
      worktree,
    );
    if (!completed) {
      notify(
        platform,
        "LastCode revision needs attention",
        `${branch} is retained at ${worktree}.`,
      );
      console.error(`[lastcode:checkpoint] Recovery branch ${branch} is retained at ${worktree}.`);
    }
    throw error;
  } finally {
    if (completed) {
      removeAutomationWorktree(repoRoot, worktree);
      git(repoRoot, ["update-ref", "-d", `refs/heads/${branch}`]);
    }
  }

  runPromotionThenShadow(
    () =>
      promoteCheckpoint(
        repoRoot,
        candidateCommit,
        options,
        sourceCommit,
        options.smoke || options.pushTags,
      ),
    () =>
      runHistoricalShadowIfNeeded(repoRoot, plan.installableTag, replay, (record) =>
        appendCheckpointRunForOptions(options, record),
      ),
  );
  notify(platform, "LastCode revision ready", `${plan.installableTag} is installable.`);
  console.log(`[lastcode:checkpoint] Created ${plan.installableTag} at ${candidateCommit}.`);
  return { handled: true };
}
