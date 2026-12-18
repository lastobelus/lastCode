// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- The dependency-free merge and checkpoint commands use native Git coordination and report to the terminal.
import * as NodeCrypto from "node:crypto";
import { acquireMainWriteLock } from "./lastcode-main-write-lock.ts";
import { LASTCODE_BASE_BRANCH, runGit } from "./lib/lastcode-git.ts";

export const CHECKPOINT_MERGE_HOLD_REF = "refs/lastcode/checkpoint-merge-hold";
const MAIN_REF = `refs/heads/${LASTCODE_BASE_BRANCH}`;

function remoteRefs(repoRoot: string, remote: string, ...refs: string[]): Map<string, string> {
  // Use the same destination as git push even when the remote has a separate fetch URL.
  const destination = runGit(repoRoot, ["remote", "get-url", "--push", remote]);
  let listing: string;
  try {
    listing = runGit(repoRoot, ["ls-remote", "--refs", "--", destination, ...refs]);
  } catch {
    // A configured push URL can include credentials.
    throw new Error(
      `Could not verify checkpoint state on ${remote}. Check the Git connection and retry.`,
    );
  }
  return new Map(
    listing
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [sha, name] = line.split("\t");
        if (!sha || !name) throw new Error("Could not read the remote checkpoint merge hold.");
        return [name, sha];
      }),
  );
}

function heldMessage(remote: string, owner: string): string {
  return `Checkpoint validation or promotion is pending on ${remote} (${CHECKPOINT_MERGE_HOLD_REF} at ${owner}). Retry after the checkpoint promotes, fails, or the hold is released. See docs/lastcode/nightly-workflow.md to inspect the hold.`;
}

export function assertNoCheckpointMergeHold(repoRoot: string, remote: string): void {
  const owner = remoteRefs(repoRoot, remote, CHECKPOINT_MERGE_HOLD_REF).get(
    CHECKPOINT_MERGE_HOLD_REF,
  );
  if (owner) throw new Error(heldMessage(remote, owner));
}

function localReceipt(owner: string): string {
  return `refs/lastcode/local-checkpoint-merge-holds/${owner}`;
}

function ownsHold(repoRoot: string, owner: string): boolean {
  return (
    runGit(repoRoot, ["for-each-ref", "--format=%(objectname)", `${localReceipt(owner)}/owner`]) ===
    owner
  );
}

// The checkpoint CLI holds its repository-local portable lock for the whole run.
// A retry in that checkout can reuse its own receipt. A different clone must wait.
function acquireHold(repoRoot: string, remote: string, sourceCommit: string) {
  const lock = acquireMainWriteLock(repoRoot, remote, sourceCommit, "checkpoint");
  try {
    const refs = remoteRefs(repoRoot, remote, MAIN_REF, CHECKPOINT_MERGE_HOLD_REF);
    const current = refs.get(MAIN_REF);
    if (current !== sourceCommit) {
      throw new Error(
        `Cannot start checkpoint validation: ${remote}/${LASTCODE_BASE_BRANCH} is at ${current ?? "an unknown commit"}, expected ${sourceCommit}. Fetch and retry.`,
      );
    }
    const existing = refs.get(CHECKPOINT_MERGE_HOLD_REF);
    if (existing) {
      if (!ownsHold(repoRoot, existing)) throw new Error(heldMessage(remote, existing));
      return existing;
    }
    const owner = runGit(repoRoot, [
      "-c",
      "user.name=LastCode automation",
      "-c",
      "user.email=automation@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit-tree",
      runGit(repoRoot, ["rev-parse", `${sourceCommit}^{tree}`]),
      "-p",
      sourceCommit,
      "-m",
      `LastCode checkpoint merge hold\nSource: ${sourceCommit}\nOwner: ${NodeCrypto.randomUUID()}`,
    ]);
    runGit(repoRoot, ["update-ref", `${localReceipt(owner)}/owner`, owner]);
    runGit(repoRoot, [
      "push",
      "--no-verify",
      `--force-with-lease=${CHECKPOINT_MERGE_HOLD_REF}:`,
      remote,
      `${owner}:${CHECKPOINT_MERGE_HOLD_REF}`,
    ]);
    return owner;
  } finally {
    lock.release();
  }
}

export interface CheckpointMergeHold {
  readonly trackTag: (tag: string) => void;
  readonly promotionFinished: () => void;
}

export function withCheckpointMergeHold(
  repoRoot: string,
  remote: string,
  checkpoint: (register: (sourceCommit: string) => CheckpointMergeHold) => void,
): void {
  let activeOwner: string | undefined;
  let promoted = false;
  const receiptRefs = (prefix: string) =>
    runGit(repoRoot, ["for-each-ref", "--format=%(refname)", prefix]).split("\n").filter(Boolean);
  const release = (owner: string) => {
    runGit(repoRoot, [
      "push",
      "--no-verify",
      `--force-with-lease=${CHECKPOINT_MERGE_HOLD_REF}:${owner}`,
      remote,
      `:${CHECKPOINT_MERGE_HOLD_REF}`,
    ]);
    activeOwner = undefined;
    for (const ref of receiptRefs(localReceipt(owner))) {
      runGit(repoRoot, ["update-ref", "-d", ref, owner]);
    }
  };
  const releaseIfUnpublished = (owner: string) => {
    const tagsPrefix = `${localReceipt(owner)}/tags/`;
    const tags = receiptRefs(tagsPrefix).map((ref) => `refs/tags/${ref.slice(tagsPrefix.length)}`);
    if (!promoted && tags.length && remoteRefs(repoRoot, remote, ...tags).size) {
      console.error(`[lastcode:checkpoint] ${heldMessage(remote, owner)}`);
    } else {
      release(owner);
    }
  };

  try {
    checkpoint((sourceCommit) => {
      const owner = acquireHold(repoRoot, remote, sourceCommit);
      activeOwner = owner;
      return {
        trackTag: (tag) => {
          // Persist before publication so an interrupted run can classify its hold on retry.
          runGit(repoRoot, ["update-ref", `${localReceipt(owner)}/tags/${tag}`, owner]);
        },
        promotionFinished: () => {
          promoted = true;
          release(owner);
        },
      };
    });
  } catch (error) {
    try {
      // A retry can fail before registering, after an earlier run registered and stopped.
      const owner =
        activeOwner ??
        remoteRefs(repoRoot, remote, CHECKPOINT_MERGE_HOLD_REF).get(CHECKPOINT_MERGE_HOLD_REF);
      if (owner && ownsHold(repoRoot, owner)) releaseIfUnpublished(owner);
    } catch (cleanupError) {
      console.error(
        `[lastcode:checkpoint] Could not clear ${CHECKPOINT_MERGE_HOLD_REF} on ${remote}:`,
        cleanupError,
      );
    }
    throw error;
  }
  if (activeOwner) releaseIfUnpublished(activeOwner);
}
