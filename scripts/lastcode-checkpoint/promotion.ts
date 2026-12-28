// oxlint-disable effecttsgo/global-console -- Local checkpoint command reports progress and run timing.
import { isAncestor, git, run } from "./git.ts";
import type { CheckpointOptions } from "./options.ts";
import { acquireMainWriteLock } from "../lastcode-main-write-lock.ts";

export function promotionNeeded(remoteCommit: string, checkpointCommit: string): boolean {
  return remoteCommit !== checkpointCommit;
}

export function checkpointPromotionPushArgs(
  pushRemote: string,
  remoteCommit: string,
  checkpointCommit: string,
  validation:
    | { readonly kind: "validated" }
    | { readonly checkoutHead: string; readonly kind: "pre-push" },
): ReadonlyArray<string> {
  if (validation.kind === "pre-push" && validation.checkoutHead !== checkpointCommit) {
    throw new Error(
      `Refusing to promote ${checkpointCommit}: the pre-push hook would validate ${validation.checkoutHead}. Run with checkpoint smoke or tag publication enabled.`,
    );
  }
  return [
    "push",
    ...(validation.kind === "validated" ? ["--no-verify"] : []),
    `--force-with-lease=refs/heads/lastcode/main:${remoteCommit}`,
    pushRemote,
    `${checkpointCommit}:refs/heads/lastcode/main`,
  ];
}

export function upstreamMainMirrorPushArgs(
  pushRemote: string,
  remoteCommit: string,
  upstreamCommit: string,
): ReadonlyArray<string> {
  return [
    "push",
    "--no-verify",
    `--force-with-lease=refs/heads/main:${remoteCommit}`,
    pushRemote,
    `${upstreamCommit}:refs/heads/main`,
  ];
}

export function resolveUpstreamMainMirror(
  pushRemote: string,
  remoteCommit: string,
  upstreamCommit: string,
  remoteIsAncestor: boolean,
): ReadonlyArray<string> | undefined {
  if (remoteCommit === upstreamCommit) return undefined;
  if (!remoteIsAncestor) {
    throw new Error(`Refusing to mirror upstream: ${pushRemote}/main has diverged.`);
  }
  return upstreamMainMirrorPushArgs(pushRemote, remoteCommit, upstreamCommit);
}

export function runPromotionThenShadow(promote: () => void, shadow: () => void): void {
  try {
    promote();
  } finally {
    shadow();
  }
}

/**
 * A merge that lands while a candidate is validated leaves main ahead of the candidate's source.
 * The published tag stays installable. New merged work belongs to a later admitted batch;
 * it does not restart this preparation or authorize a follow-up run.
 */
function deferPromotion(repoRoot: string, sourceCommit: string, current: string): void {
  if (!isAncestor(repoRoot, sourceCommit, current)) {
    throw new Error(
      `LastCode main changed from candidate source ${sourceCommit} to ${current}; refusing stale promotion because current main no longer contains the candidate source. Retry to incorporate the current main.`,
    );
  }
  console.log(
    `[lastcode:checkpoint] LastCode main advanced from candidate source ${sourceCommit} to ${current}; leaving promotion to a later admitted run. Published artifacts remain valid.`,
  );
}

export function promoteCheckpoint(
  repoRoot: string,
  commit: string,
  options: CheckpointOptions,
  sourceCommit: string,
  validated: boolean,
): boolean {
  if (options.promotion === "never") return false;
  // The lock ref does not prove its writer is still active. Propagate acquisition failures
  // so an abandoned lock or transport failure cannot silently leave main behind the tag.
  const lock = acquireMainWriteLock(repoRoot, options.pushRemote, sourceCommit, "checkpoint");
  try {
    git(repoRoot, ["fetch", options.pushRemote, "lastcode/main"]);
    const expected = git(repoRoot, [
      "rev-parse",
      `refs/remotes/${options.pushRemote}/lastcode/main`,
    ]);
    if (!promotionNeeded(expected, commit)) {
      options.mergeHold?.promotionFinished();
      console.log(
        `[lastcode:checkpoint] ${options.pushRemote}/lastcode/main is already at ${commit}.`,
      );
      return true;
    }
    if (expected !== sourceCommit) {
      deferPromotion(repoRoot, sourceCommit, expected);
      return false;
    }

    let approvedRepository: string | null = null;
    try {
      approvedRepository = lock.approvePush(commit);
    } catch (error) {
      // Before the ruleset requires the status this is harmless; after, GitHub refuses the push below.
      console.warn(
        `[lastcode:checkpoint] Could not approve ${commit} for promotion: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    try {
      lock.push(
        checkpointPromotionPushArgs(
          options.pushRemote,
          expected,
          commit,
          validated
            ? { kind: "validated" }
            : { kind: "pre-push", checkoutHead: git(repoRoot, ["rev-parse", "HEAD"]) },
        ),
      );
    } catch (error) {
      // Fetch the competing head so ancestry checks also work for commits created elsewhere.
      git(repoRoot, ["fetch", options.pushRemote, "lastcode/main"]);
      const current = git(repoRoot, [
        "rev-parse",
        `refs/remotes/${options.pushRemote}/lastcode/main`,
      ]);
      // A candidate that is not on main must not stay approved for a later direct push.
      const revokeFailure =
        approvedRepository && current !== commit ? lock.revoke(approvedRepository, commit) : null;
      if (revokeFailure) console.warn(`[lastcode:checkpoint] ${revokeFailure}`);
      if (current === sourceCommit || current === commit) throw error;
      deferPromotion(repoRoot, sourceCommit, current);
      return false;
    }
    options.mergeHold?.promotionFinished();
    console.log(`[lastcode:checkpoint] Promoted ${commit} to ${options.pushRemote}/lastcode/main.`);
    return true;
  } finally {
    lock.release();
  }
}

export function mirrorUpstreamMain(repoRoot: string, options: CheckpointOptions): void {
  const upstreamRef = `refs/remotes/${options.upstreamRemote}/main`;
  const remoteRef = `refs/remotes/${options.pushRemote}/main`;
  const upstreamCommit = git(repoRoot, ["rev-parse", `${upstreamRef}^{commit}`]);
  const remoteCommit = git(repoRoot, ["rev-parse", `${remoteRef}^{commit}`]);
  const pushArgs = resolveUpstreamMainMirror(
    options.pushRemote,
    remoteCommit,
    upstreamCommit,
    isAncestor(repoRoot, remoteCommit, upstreamCommit),
  );
  if (!pushArgs) {
    console.log(`[lastcode:checkpoint] ${options.pushRemote}/main already mirrors ${upstreamRef}.`);
    return;
  }
  if (options.dryRun) {
    console.log(
      `[lastcode:checkpoint] Would fast-forward ${options.pushRemote}/main from ${remoteCommit} to ${upstreamCommit}.`,
    );
    return;
  }
  run(repoRoot, "git", pushArgs);
  console.log(`[lastcode:checkpoint] Mirrored ${upstreamRef} to ${options.pushRemote}/main.`);
}
