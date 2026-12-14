// oxlint-disable effecttsgo/node-builtin-import -- The Node-only suspension store owns native file operations.
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";
import { promises as NodeFSP } from "../nativeFileSystem.ts";
import { gitIdentity, inspectScratchSource } from "./gitIdentity.ts";
import type { createMaterializer } from "./materialization.ts";
import { refuse } from "./model.ts";
import { exists, identity, noLinkedAncestors, sameIdentity, within } from "./paths.ts";
import { privateDirectory } from "./privateDirectory.ts";
import type { createRestorePublisher } from "./publishRestore.ts";
import { restoreCandidate, restoreContainer } from "./restoredWorkspace.ts";
import type { SnapshotFiles } from "./snapshotFiles.ts";
import type { createSnapshotVerification } from "./snapshotVerification.ts";
import type { createSourceComparison } from "./sourceComparison.ts";

export const createRestoration = (
  { verify }: Pick<ReturnType<typeof createSnapshotVerification>, "verify">,
  { readJournal, storeRoot, transition, read }: SnapshotFiles,
  {
    materialize,
    populate,
  }: Pick<ReturnType<typeof createMaterializer>, "materialize" | "populate">,
  { publishRestore }: Pick<ReturnType<typeof createRestorePublisher>, "publishRestore">,
  { compare }: Pick<ReturnType<typeof createSourceComparison>, "compare">,
) => {
  const stageRestore = async (
    id: string,
    input: { readonly destinationPath: string; readonly branchName?: string },
  ) => {
    const snapshot = await verify(id);
    let journal = await readJournal(id);
    if (!["suspended", "active", "removing"].includes(journal.phase))
      refuse("the operation is not ready for restoration");
    if (snapshot.version === 4 && input.branchName !== undefined)
      refuse("scratch restores cannot select a Git branch");
    const destinationPath = NodePath.resolve(input.destinationPath);
    if (within(storeRoot, destinationPath) || within(destinationPath, storeRoot))
      refuse("the restore destination overlaps the private store");
    await noLinkedAncestors(NodePath.dirname(destinationPath));
    if (await exists(destinationPath)) refuse("the restore destination is occupied");
    const container = NodePath.join(
      NodePath.dirname(destinationPath),
      `.suspension-restore-${id}-${NodeCrypto.randomUUID()}`,
    );
    const temporary = NodePath.join(container, "checkout");
    const requestedBranch =
      input.branchName === undefined
        ? snapshot.branch
        : input.branchName.startsWith("refs/heads/")
          ? input.branchName
          : `refs/heads/${input.branchName}`;
    const nextRestore = { ...journal };
    delete nextRestore.branch;
    delete nextRestore.restoreIdentity;
    delete nextRestore.restoreGitDirectory;
    delete nextRestore.restoreContainerIdentity;
    journal = await transition(nextRestore, "restoring", {
      restorePath: temporary,
      destinationPath,
      requestedBranch,
      requestedBranchExplicit: input.branchName !== undefined,
    });
    await privateDirectory(container);
    journal = await transition(journal, "restoring", {
      restoreContainerIdentity: identity(await NodeFSP.lstat(container)),
    });
    await materialize(snapshot, temporary, async (restoreIdentity, restoreGitDirectory) => {
      journal = await transition(journal, "restoring", {
        restoreIdentity,
        ...(restoreGitDirectory === undefined ? {} : { restoreGitDirectory }),
      });
    });
    return journal;
  };

  const resumeRestore = async (id: string) => {
    const snapshot = await verify(id);
    let journal = await readJournal(id);
    if (
      journal.phase !== "restoring" ||
      journal.restorePath === undefined ||
      journal.destinationPath === undefined
    )
      refuse("the operation is not restoring");
    if (!(await exists(journal.restorePath!)) && (await exists(journal.destinationPath!)))
      return publishRestore(id);
    const container = restoreContainer(id, journal);
    if (await exists(container)) {
      await privateDirectory(container);
      if (
        journal.restoreContainerIdentity !== undefined &&
        !sameIdentity(identity(await NodeFSP.lstat(container)), journal.restoreContainerIdentity)
      )
        refuse("the restore container identity changed");
      if (
        journal.restoreContainerIdentity === undefined &&
        (await NodeFSP.readdir(container)).length !== 0
      )
        refuse("the restore container has no durable ownership record");
    } else await privateDirectory(container);
    journal = await transition(journal, "restoring", {
      restoreContainerIdentity: identity(await NodeFSP.lstat(container)),
    });
    if (await exists(journal.restorePath!)) {
      if (journal.restoreIdentity === undefined) {
        if (snapshot.version === 4) {
          await inspectScratchSource(journal.restorePath!);
          if ((await NodeFSP.readdir(journal.restorePath!)).length !== 0)
            refuse("the incomplete restore has no durable ownership record");
          journal = await transition(journal, "restoring", {
            restoreIdentity: identity(await NodeFSP.lstat(journal.restorePath!)),
          });
        } else {
          const created = await gitIdentity(journal.restorePath!);
          if (
            created.commonDirectory !== snapshot.commonDirectory ||
            created.head !== snapshot.head ||
            created.branch !== null
          )
            refuse("the incomplete restore Git identity changed");
          journal = await transition(journal, "restoring", {
            restoreIdentity: identity(await NodeFSP.lstat(journal.restorePath!)),
            restoreGitDirectory: created.gitDirectory,
          });
        }
      }
      await restoreCandidate(snapshot, journal, journal.restorePath!);
      await populate(snapshot, journal.restorePath!, true);
    } else
      await materialize(
        snapshot,
        journal.restorePath!,
        async (restoreIdentity, restoreGitDirectory) => {
          journal = await transition(journal, "restoring", {
            restoreIdentity,
            ...(restoreGitDirectory === undefined ? {} : { restoreGitDirectory }),
          });
        },
      );
    return publishRestore(id);
  };

  const restore = async (
    id: string,
    input: { readonly destinationPath: string; readonly branchName?: string },
  ) => {
    await stageRestore(id, input);
    return publishRestore(id);
  };

  const verifyRestored = async (id: string) => {
    const snapshot = await verify(id);
    const journal = await readJournal(id);
    if (
      !["restored", "active"].includes(journal.phase) ||
      journal.destinationPath === undefined ||
      (snapshot.version !== 4 && journal.branch === undefined)
    )
      refuse("the restore has no published destination");
    await restoreCandidate(snapshot, journal, journal.destinationPath!);
    await compare(snapshot, journal.destinationPath!, false);
    return {
      path: journal.destinationPath!,
      branch: snapshot.version === 4 ? null : journal.branch!,
      head: snapshot.head,
      journal,
    };
  };

  const finalizeRestore = async (id: string) => {
    const snapshot = await read(id);
    const journal = await readJournal(id);
    if (journal.phase !== "restored" || journal.destinationPath === undefined)
      refuse("the restore has not been verified");
    if (snapshot.version === 4) await restoreCandidate(snapshot, journal, journal.destinationPath!);
    await compare(snapshot, journal.destinationPath!, false);
    return transition(journal, "active");
  };
  return { stageRestore, resumeRestore, restore, verifyRestored, finalizeRestore };
};
