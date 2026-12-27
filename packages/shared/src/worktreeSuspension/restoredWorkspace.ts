// oxlint-disable effecttsgo/node-builtin-import -- The Node-only suspension store owns native file operations.
import * as NodePath from "node:path";
import { promises as NodeFSP } from "../nativeFileSystem.ts";
import { gitIdentity, inspectScratchSource } from "./gitIdentity.ts";
import type { WorktreeSuspensionJournal, WorktreeSuspensionSnapshot } from "./model.ts";
import { refuse } from "./model.ts";
import { identity, sameIdentity } from "./paths.ts";

export const restoreCandidate = async (
  snapshot: WorktreeSuspensionSnapshot,
  journal: WorktreeSuspensionJournal,
  candidate: string,
) => {
  if (
    journal.restoreIdentity === undefined ||
    (snapshot.version !== 4 && journal.restoreGitDirectory === undefined) ||
    !sameIdentity(identity(await NodeFSP.lstat(candidate)), journal.restoreIdentity)
  )
    refuse("the owned restore identity is missing or changed");
  if (snapshot.version === 4) {
    await inspectScratchSource(candidate);
    return { head: null, branch: null };
  }
  const current = await gitIdentity(candidate);
  if (
    current.gitDirectory !== journal.restoreGitDirectory ||
    current.commonDirectory !== snapshot.commonDirectory ||
    current.head !== snapshot.head
  )
    refuse("the owned restore Git identity changed");
  return current;
};

export const restoreContainer = (id: string, journal: WorktreeSuspensionJournal) => {
  if (
    journal.restorePath === undefined ||
    journal.destinationPath === undefined ||
    NodePath.basename(journal.restorePath) !== "checkout"
  )
    refuse("the restore paths are invalid");
  const container = NodePath.dirname(journal.restorePath!);
  if (
    NodePath.dirname(container) !== NodePath.dirname(journal.destinationPath!) ||
    !NodePath.basename(container).startsWith(`.suspension-restore-${id}-`)
  )
    refuse("the restore container is invalid");
  return container;
};
