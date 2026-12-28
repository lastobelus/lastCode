// oxlint-disable effecttsgo/node-builtin-import -- The Node-only suspension store owns native file operations.
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";
import { promises as NodeFSP } from "../nativeFileSystem.ts";
import { git, gitText } from "./commands.ts";
import { syncDirectory, syncFile } from "./durability.ts";
import { gitIdentity } from "./gitIdentity.ts";
import type { createMaterializer } from "./materialization.ts";
import { refuse } from "./model.ts";
import { exists, identity, noLinkedAncestors, sameIdentity } from "./paths.ts";
import { privateDirectory, verifyPrivateDirectory } from "./privateDirectory.ts";
import { restoreCandidate, restoreContainer } from "./restoredWorkspace.ts";
import type { SnapshotFiles } from "./snapshotFiles.ts";
import type { createSnapshotVerification } from "./snapshotVerification.ts";
import type { createSourceComparison } from "./sourceComparison.ts";

export const createRestorePublisher = (
  { verify }: Pick<ReturnType<typeof createSnapshotVerification>, "verify">,
  { readJournal, transition }: SnapshotFiles,
  { compare }: Pick<ReturnType<typeof createSourceComparison>, "compare">,
  { materializeGitFiles }: Pick<ReturnType<typeof createMaterializer>, "materializeGitFiles">,
) => {
  const publishRestore = async (id: string) => {
    const snapshot = await verify(id);
    let journal = await readJournal(id);
    if (
      journal.phase !== "restoring" ||
      journal.restorePath === undefined ||
      journal.destinationPath === undefined
    )
      refuse("the operation has no staged restore");
    const temporary = journal.restorePath!;
    const destinationPath = journal.destinationPath!;
    if (snapshot.version === 4) {
      const container = restoreContainer(id, journal);
      if (await exists(container)) {
        await verifyPrivateDirectory(container);
        if (
          journal.restoreContainerIdentity === undefined ||
          !sameIdentity(identity(await NodeFSP.lstat(container)), journal.restoreContainerIdentity)
        )
          refuse("the restore container identity changed");
      } else if (await exists(temporary)) refuse("the restore container is missing");
      if (await exists(temporary)) {
        if (await exists(destinationPath)) refuse("the restore destination became occupied");
        await restoreCandidate(snapshot, journal, temporary);
        await compare(snapshot, temporary, false);
        await noLinkedAncestors(NodePath.dirname(destinationPath));
        if (
          (await NodeFSP.lstat(NodePath.dirname(destinationPath))).dev !==
          journal.restoreIdentity!.dev
        )
          refuse("publication requires the same filesystem");
        await NodeFSP.rename(temporary, destinationPath);
        await syncDirectory(container);
        await syncDirectory(NodePath.dirname(destinationPath));
        journal = await transition(journal, "restoring");
      }
      await restoreCandidate(snapshot, journal, destinationPath);
      await compare(snapshot, destinationPath, false);
      if (await exists(container)) {
        await NodeFSP.rmdir(container);
        await syncDirectory(NodePath.dirname(destinationPath));
      }
      journal = await transition(journal, "restored");
      return { path: destinationPath, branch: null, head: null, journal };
    }
    if (!(await exists(temporary)) && (await exists(destinationPath))) {
      const current = await restoreCandidate(snapshot, journal, destinationPath);
      await compare(snapshot, destinationPath, false);
      if (current.branch === null || current.branch !== journal.branch)
        refuse("the published restore branch does not match");
      const container = restoreContainer(id, journal);
      if (await exists(container)) {
        await privateDirectory(container);
        if (
          !sameIdentity(identity(await NodeFSP.lstat(container)), journal.restoreContainerIdentity!)
        )
          refuse("the restore container identity changed");
        await NodeFSP.rmdir(container);
        await syncDirectory(NodePath.dirname(destinationPath));
      }
      journal = await transition(journal, "restored");
      return { path: destinationPath, branch: current.branch, head: snapshot.head, journal };
    }
    if (await exists(destinationPath)) refuse("the restore destination became occupied");
    await restoreCandidate(snapshot, journal, temporary);
    await compare(snapshot, temporary, false);
    const requested = journal.requestedBranch ?? snapshot.branch;
    let branch = journal.branch;
    if (branch === undefined) {
      branch = `refs/heads/suspension/${id}-${NodeCrypto.randomUUID().slice(0, 8)}`;
      if (requested !== null) {
        await git(snapshot.commonDirectory, ["check-ref-format", requested]);
        const refs = await gitText(snapshot.commonDirectory, [
          "for-each-ref",
          "--format=%(refname) %(objectname)",
          requested,
        ]);
        const worktrees = (
          await git(snapshot.commonDirectory, ["worktree", "list", "--porcelain", "-z"])
        )
          .toString("utf8")
          .split("\0");
        if (
          (refs === `${requested} ${snapshot.head}` ||
            (journal.requestedBranchExplicit === true && refs === "")) &&
          !worktrees.includes(`branch ${requested}`)
        )
          branch = requested;
      }
      journal = await transition(journal, "restoring", { branch });
    }
    const existing = await gitText(snapshot.commonDirectory, [
      "for-each-ref",
      "--format=%(refname) %(objectname)",
      branch!,
    ]);
    if (existing === "")
      await git(snapshot.commonDirectory, ["update-ref", branch!, snapshot.head, ""]);
    else if (existing !== `${branch} ${snapshot.head}`) refuse("the restore branch advanced");
    const current = await gitIdentity(temporary);
    const worktrees = (
      await git(snapshot.commonDirectory, ["worktree", "list", "--porcelain", "-z"])
    )
      .toString("utf8")
      .split("\0");
    if (current.branch !== branch && worktrees.includes(`branch ${branch}`))
      refuse("the restore branch was claimed");
    await git(temporary, ["symbolic-ref", "HEAD", branch!]);
    await materializeGitFiles(snapshot, current.gitDirectory);
    await syncFile(NodePath.join(current.gitDirectory, "HEAD"));
    await compare(snapshot, temporary, false);
    if (await exists(destinationPath)) refuse("the restore destination became occupied");
    await git(snapshot.commonDirectory, ["worktree", "move", "--", temporary, destinationPath]);
    await syncFile(NodePath.join(destinationPath, ".git"));
    const restoredGit = await restoreCandidate(snapshot, journal, destinationPath);
    const restoredGitDirectory =
      "gitDirectory" in restoredGit ? restoredGit.gitDirectory : undefined;
    if (typeof restoredGitDirectory !== "string") refuse("the restored Git identity is missing");
    await syncFile(NodePath.join(restoredGitDirectory, "gitdir"));
    await syncDirectory(restoredGitDirectory);
    await syncDirectory(NodePath.dirname(destinationPath));
    journal = await transition(journal, "restoring");
    await compare(snapshot, destinationPath, false);
    await NodeFSP.rmdir(NodePath.dirname(temporary));
    await syncDirectory(NodePath.dirname(destinationPath));
    journal = await transition(journal, "restored");
    return { path: destinationPath, branch: branch!, head: snapshot.head, journal };
  };
  return { publishRestore };
};
