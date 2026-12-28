// oxlint-disable effecttsgo/node-builtin-import -- The Node-only suspension store owns native file operations.
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";
import { promises as NodeFSP } from "../nativeFileSystem.ts";
import { git, gitText } from "./commands.ts";
import { syncDirectory } from "./durability.ts";
import { gitIdentity, inspectPrivateGitDirectory, metadataSelection } from "./gitIdentity.ts";
import { checkIndex } from "./gitIndex.ts";
import { removeVerifiedEmptyLegacyBuildStages } from "./legacyBuildStages.ts";
import { inventory } from "./inventory.ts";
import type {
  GitWorktreeSuspensionSnapshot,
  WorktreeSuspensionLimits,
  WorktreeSuspensionSnapshot,
} from "./model.ts";
import { refuse } from "./model.ts";
import { exists, identity, noLinkedAncestors, sameIdentity, version } from "./paths.ts";
import type { createWorkspaceRemoval } from "./removal.ts";
import type { SnapshotFiles } from "./snapshotFiles.ts";
import type { createSnapshotVerification } from "./snapshotVerification.ts";
import type { createSourceComparison } from "./sourceComparison.ts";

const verifyRemainingIndex = async (
  snapshot: GitWorktreeSuspensionSnapshot,
  isolatedPath: string,
  directory: () => string,
) => {
  const indexPath = NodePath.join(snapshot.gitDirectory, "index");
  if (!(await exists(indexPath))) return;
  const index = await NodeFSP.readFile(indexPath);
  checkIndex(index, snapshot.head.length === 40 ? 20 : 32, indexPath);
  const temporary = NodePath.join(directory(), `index-${NodeCrypto.randomUUID()}`);
  await NodeFSP.writeFile(temporary, index, { flag: "wx", mode: 0o600 });
  try {
    if (
      (await gitText(
        snapshot.commonDirectory,
        ["--git-dir", snapshot.gitDirectory, "--work-tree", isolatedPath, "write-tree"],
        { GIT_INDEX_FILE: temporary },
      )) !== snapshot.indexTree
    )
      refuse("the missing workspace staging area changed");
  } finally {
    await NodeFSP.unlink(temporary);
  }
};

const removeRemainingRegistration = async (
  snapshot: GitWorktreeSuspensionSnapshot,
  isolatedPath: string,
  limits: WorktreeSuspensionLimits,
  directory: () => string,
) => {
  await noLinkedAncestors(snapshot.gitDirectory);
  if (
    !sameIdentity(
      identity(await NodeFSP.lstat(snapshot.gitDirectory)),
      snapshot.gitDirectoryIdentity,
    )
  )
    refuse("the original Git registration was replaced");
  await inspectPrivateGitDirectory(snapshot.gitDirectory);
  if (
    (await NodeFSP.readFile(NodePath.join(snapshot.gitDirectory, "gitdir"), "utf8")).trim() !==
    NodePath.join(isolatedPath, ".git")
  )
    refuse("the missing workspace registration changed");
  const metadata = await inventory(
    snapshot.gitDirectory,
    limits,
    undefined,
    await metadataSelection(snapshot.gitDirectory),
  );
  const expected = new Map(snapshot.gitFiles.map((entry) => [entry.path, entry]));
  if (
    metadata.entries.some(
      (entry) => JSON.stringify(expected.get(entry.path)) !== JSON.stringify(entry),
    )
  )
    refuse("the remaining Git metadata changed");
  await verifyRemainingIndex(snapshot, isolatedPath, directory);
  if (await exists(isolatedPath)) refuse("the removed workspace became occupied");
  for (const [file, expected] of metadata.versions)
    if (version(await NodeFSP.lstat(file)) !== expected)
      refuse("the remaining Git metadata changed");
  removeVerifiedEmptyLegacyBuildStages(snapshot.gitDirectory, metadata.versions);
  await git(snapshot.commonDirectory, ["worktree", "remove", "--force", "--", isolatedPath]);
};

export const createRemovalRecovery = (
  { verify }: Pick<ReturnType<typeof createSnapshotVerification>, "verify">,
  { readJournal, transition, gitLimits, snapshotDirectory }: SnapshotFiles,
  {
    preparedRemovals,
    rollbackIsolation,
    isolate,
    verifyIsolated,
    prepareRemoval,
    finishRemoval,
  }: Pick<
    ReturnType<typeof createWorkspaceRemoval>,
    | "preparedRemovals"
    | "rollbackIsolation"
    | "isolate"
    | "verifyIsolated"
    | "prepareRemoval"
    | "finishRemoval"
  >,
  { compare }: Pick<ReturnType<typeof createSourceComparison>, "compare">,
) => {
  const reconcileRemoval = async (id: string) => {
    const snapshot = await verify(id);
    let journal = await readJournal(id);
    if (
      !["isolating", "isolated", "removing"].includes(journal.phase) ||
      journal.isolatedPath === undefined
    )
      refuse("there is no interrupted isolation or removal");
    if (journal.phase === "removing" && preparedRemovals.has(id)) {
      // This process has not spent the preparation token or spawned removal.
      // Moving the same root back preserves even edits that vetoed the guard.
      preparedRemovals.delete(id);
      journal = await transition(journal, "isolated");
    }
    const sourcePresent = await exists(snapshot.sourcePath);
    const isolatedPresent = await exists(journal.isolatedPath!);
    if (sourcePresent && !isolatedPresent && journal.phase === "isolating") {
      await noLinkedAncestors(snapshot.sourcePath);
      const current = snapshot.version === 4 ? undefined : await gitIdentity(snapshot.sourcePath);
      if (
        (snapshot.version !== 4 && current!.gitDirectory !== snapshot.gitDirectory) ||
        !sameIdentity(identity(await NodeFSP.lstat(snapshot.sourcePath)), snapshot.sourceIdentity)
      )
        refuse("the original recovery identity changed");
      journal = await transition(journal, "ready");
      return { status: "original-kept" as const, journal };
    }
    if (sourcePresent) refuse("the original recovery path is occupied");
    if (!isolatedPresent) {
      if (journal.phase !== "removing") refuse("the removal registration needs reconciliation");
      if (snapshot.version !== 4 && (await exists(snapshot.gitDirectory))) {
        await removeRemainingRegistration(snapshot, journal.isolatedPath!, gitLimits, () =>
          snapshotDirectory(id),
        );
      }
      await syncDirectory(NodePath.dirname(journal.isolatedPath!));
      if (snapshot.version !== 4) await syncDirectory(snapshot.commonDirectory);
      journal = await transition(journal, "suspended");
      return { status: "suspended" as const, journal };
    }
    if (
      !sameIdentity(identity(await NodeFSP.lstat(journal.isolatedPath!)), snapshot.sourceIdentity)
    )
      refuse("the isolated recovery identity changed");
    if (journal.phase === "removing") {
      try {
        await compare(snapshot, journal.isolatedPath!, true);
      } catch {
        return { status: "restore-required" as const, journal };
      }
      journal = await transition(journal, "isolated");
    }
    journal = await rollbackIsolation(id);
    return { status: "original-kept" as const, journal };
  };

  const keepOriginal = async (id: string) => {
    const journal = await readJournal(id);
    if (
      !["capturing", "verifying", "ready"].includes(journal.phase) ||
      journal.sourcePath === undefined ||
      journal.sourceIdentity === undefined
    )
      refuse("the operation cannot keep an original workspace");
    await noLinkedAncestors(journal.sourcePath!);
    if (!sameIdentity(identity(await NodeFSP.lstat(journal.sourcePath!)), journal.sourceIdentity!))
      refuse("the original workspace identity changed");
    if (journal.isolatedPath !== undefined && (await exists(journal.isolatedPath)))
      refuse("the isolated recovery path is still occupied");
    return transition(journal, "active");
  };

  const suspend = async (
    id: string,
    input: {
      readonly quarantineParent: string;
      readonly guard: (input: {
        readonly sourcePath: string;
        readonly isolatedPath: string;
        readonly snapshot: WorktreeSuspensionSnapshot;
      }) => Promise<void>;
    },
  ) => {
    const journal = await isolate(id, input);
    try {
      const snapshot = await verifyIsolated(id);
      await prepareRemoval(id);
      await input.guard({
        sourcePath: snapshot.sourcePath,
        isolatedPath: journal.isolatedPath!,
        snapshot,
      });
      return await finishRemoval(id);
    } catch (error) {
      const current = await readJournal(id);
      if (current.phase === "isolated") await rollbackIsolation(id);
      else if (current.phase === "removing") await reconcileRemoval(id);
      throw error;
    }
  };
  return { reconcileRemoval, keepOriginal, suspend };
};
