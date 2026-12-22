// oxlint-disable effecttsgo/node-builtin-import -- The Node-only suspension store owns native file operations.
import * as NodePath from "node:path";
import { fs as NodeFS, promises as NodeFSP } from "../nativeFileSystem.ts";
import { git } from "./commands.ts";
import { syncDirectory, syncFile } from "./durability.ts";
import { gitIdentity } from "./gitIdentity.ts";
import { removeVerifiedEmptyLegacyBuildStages } from "./legacyBuildStages.ts";
import type { WorktreeSuspensionJournal, WorktreeSuspensionSnapshot } from "./model.ts";
import { refuse } from "./model.ts";
import { exists, identity, noLinkedAncestors, sameIdentity, version, within } from "./paths.ts";
import { privateDirectory } from "./privateDirectory.ts";
import type { SnapshotFiles } from "./snapshotFiles.ts";
import type { createSnapshotVerification } from "./snapshotVerification.ts";
import type { createSourceComparison } from "./sourceComparison.ts";

export const createWorkspaceRemoval = (
  { verify }: Pick<ReturnType<typeof createSnapshotVerification>, "verify">,
  { readJournal, transition, read }: SnapshotFiles,
  { compare }: Pick<ReturnType<typeof createSourceComparison>, "compare">,
) => {
  const isolate = async (id: string, input: { readonly quarantineParent: string }) => {
    const snapshot = await verify(id);
    let journal = await readJournal(id);
    if (journal.phase !== "ready") refuse("the snapshot has not passed trial restoration");
    await compare(snapshot, snapshot.sourcePath, true);
    const quarantineParent = NodePath.resolve(input.quarantineParent);
    if (
      within(snapshot.sourcePath, quarantineParent) ||
      within(quarantineParent, snapshot.sourcePath)
    )
      refuse("the isolation path overlaps the workspace");
    await privateDirectory(quarantineParent);
    if ((await NodeFSP.stat(quarantineParent)).dev !== snapshot.sourceIdentity.dev)
      refuse("isolation requires the same filesystem");
    const isolatedPath = NodePath.join(quarantineParent, id);
    if (await exists(isolatedPath)) refuse("the isolation destination is occupied");
    journal = await transition(journal, "isolating", { isolatedPath });
    if (snapshot.version === 4) await NodeFSP.rename(snapshot.sourcePath, isolatedPath);
    else {
      await git(snapshot.commonDirectory, [
        "worktree",
        "move",
        "--",
        snapshot.sourcePath,
        isolatedPath,
      ]);
      await syncFile(NodePath.join(isolatedPath, ".git"));
      await syncFile(NodePath.join(snapshot.gitDirectory, "gitdir"));
      await syncDirectory(snapshot.gitDirectory);
      if (await exists(NodePath.dirname(snapshot.gitDirectory)))
        await syncDirectory(NodePath.dirname(snapshot.gitDirectory));
      await syncDirectory(snapshot.commonDirectory);
    }
    await syncDirectory(NodePath.dirname(snapshot.sourcePath));
    await syncDirectory(quarantineParent);
    return transition(journal, "isolated");
  };

  const verifyIsolated = async (id: string) => {
    const snapshot = await verify(id);
    const journal = await readJournal(id);
    if (journal.phase !== "isolated" || journal.isolatedPath === undefined)
      refuse("the operation has no verified isolated workspace");
    if (await exists(snapshot.sourcePath)) refuse("the original path became occupied");
    await compare(snapshot, journal.isolatedPath!, true);
    return snapshot;
  };

  const preparedRemovals = new Map<
    string,
    {
      snapshot: WorktreeSuspensionSnapshot;
      journal: WorktreeSuspensionJournal;
      versions: ReadonlyMap<string, string | null>;
    }
  >();

  const prepareRemoval = async (id: string) => {
    const snapshot = await verifyIsolated(id);
    let journal = await readJournal(id);
    if (journal.isolatedPath === undefined) refuse("the isolation identity is missing");
    const checked = await compare(snapshot, journal.isolatedPath!, true);
    journal = await transition(journal, "removing");
    preparedRemovals.set(id, { snapshot, journal, versions: checked.versions });
    return journal;
  };

  const finishRemoval = async (id: string) => {
    const prepared = preparedRemovals.get(id);
    if (prepared === undefined) refuse("removal needs fresh preparation in this process");
    const { snapshot, journal, versions } = prepared!;
    // The caller runs its final native/owner guard before this bounded scan. Keep
    // the scan and removal in one turn so an application writer cannot interleave.
    for (const [file, expected] of versions) {
      let actual: string | null;
      try {
        actual = version(NodeFS.lstatSync(file));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        actual = null;
      }
      if (actual !== expected) refuse("the prepared workspace changed before removal");
    }
    if (
      NodeFS.existsSync(snapshot.sourcePath) ||
      !sameIdentity(identity(NodeFS.lstatSync(journal.isolatedPath!)), snapshot.sourceIdentity) ||
      (snapshot.version !== 4 &&
        !sameIdentity(
          identity(NodeFS.lstatSync(snapshot.gitDirectory)),
          snapshot.gitDirectoryIdentity,
        ))
    )
      refuse("the isolated workspace was replaced");
    preparedRemovals.delete(id);
    if (snapshot.version === 4) {
      await NodeFSP.rm(journal.isolatedPath!, { recursive: true });
      if (await exists(journal.isolatedPath!))
        refuse("the isolated workspace was not completely removed");
      await syncDirectory(NodePath.dirname(journal.isolatedPath!));
    } else {
      removeVerifiedEmptyLegacyBuildStages(snapshot.gitDirectory, versions);
      await git(snapshot.commonDirectory, [
        "worktree",
        "remove",
        "--force",
        "--",
        journal.isolatedPath!,
      ]);
      if (await exists(journal.isolatedPath!))
        refuse("the isolated workspace was not completely removed");
      await syncDirectory(NodePath.dirname(journal.isolatedPath!));
      if (await exists(NodePath.dirname(snapshot.gitDirectory)))
        await syncDirectory(NodePath.dirname(snapshot.gitDirectory));
      await syncDirectory(snapshot.commonDirectory);
    }
    return transition(journal, "suspended");
  };

  const removeIsolated = async (id: string) => {
    await prepareRemoval(id);
    return finishRemoval(id);
  };

  const rollbackIsolation = async (id: string) => {
    const snapshot = await read(id);
    const journal = await readJournal(id);
    if (!["isolating", "isolated"].includes(journal.phase) || journal.isolatedPath === undefined)
      refuse("this operation cannot safely roll back isolation");
    if (await exists(snapshot.sourcePath)) refuse("the original path is occupied");
    if (snapshot.version === 4) {
      await noLinkedAncestors(NodePath.dirname(snapshot.sourcePath));
      await noLinkedAncestors(journal.isolatedPath!);
      if (
        !sameIdentity(identity(await NodeFSP.lstat(journal.isolatedPath!)), snapshot.sourceIdentity)
      )
        refuse("the isolation identity changed");
      await NodeFSP.rename(journal.isolatedPath!, snapshot.sourcePath);
    } else {
      const moved = await gitIdentity(journal.isolatedPath!);
      if (
        moved.gitDirectory !== snapshot.gitDirectory ||
        !sameIdentity(moved.gitDirectoryIdentity, snapshot.gitDirectoryIdentity) ||
        !sameIdentity(identity(await NodeFSP.lstat(journal.isolatedPath!)), snapshot.sourceIdentity)
      )
        refuse("the isolation identity changed");
      await git(snapshot.commonDirectory, [
        "worktree",
        "move",
        "--",
        journal.isolatedPath!,
        snapshot.sourcePath,
      ]);
      await syncFile(NodePath.join(snapshot.gitDirectory, "gitdir"));
    }
    await syncDirectory(NodePath.dirname(snapshot.sourcePath));
    await syncDirectory(NodePath.dirname(journal.isolatedPath!));
    return transition(journal, "ready");
  };
  return {
    isolate,
    verifyIsolated,
    preparedRemovals,
    prepareRemoval,
    finishRemoval,
    removeIsolated,
    rollbackIsolation,
  };
};
