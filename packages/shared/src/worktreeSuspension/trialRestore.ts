// oxlint-disable effecttsgo/node-builtin-import -- The Node-only suspension store owns native file operations.
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";
import { fs as NodeFS, promises as NodeFSP } from "../nativeFileSystem.ts";
import { git } from "./commands.ts";
import { syncDirectory } from "./durability.ts";
import { gitIdentity, inspectScratchSource } from "./gitIdentity.ts";
import type { createMaterializer } from "./materialization.ts";
import type { FileIdentity, ScratchWorktreeSuspensionSnapshot } from "./model.ts";
import { refuse } from "./model.ts";
import { exists, identity, sameIdentity, version } from "./paths.ts";
import type { SnapshotFiles } from "./snapshotFiles.ts";
import type { createSnapshotVerification } from "./snapshotVerification.ts";
import type { createSourceComparison } from "./sourceComparison.ts";

export const createTrialRestore = (
  { compare }: Pick<ReturnType<typeof createSourceComparison>, "compare">,
  { verify }: Pick<ReturnType<typeof createSnapshotVerification>, "verify">,
  { readJournal, snapshotDirectory, transition }: SnapshotFiles,
  {
    populate,
    materialize,
  }: Pick<ReturnType<typeof createMaterializer>, "populate" | "materialize">,
) => {
  const removeScratch = async (
    snapshot: ScratchWorktreeSuspensionSnapshot,
    root: string,
    expected: FileIdentity,
  ) => {
    const checked = await compare(snapshot, root, false);
    if (!sameIdentity(identity(NodeFS.lstatSync(root)), expected))
      refuse("the owned workspace was replaced");
    for (const [path, stamp] of checked.versions) {
      let actual: string | null;
      try {
        actual = version(NodeFS.lstatSync(path));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        actual = null;
      }
      if (actual !== stamp) refuse("the prepared workspace changed before removal");
    }
    await NodeFSP.rm(root, { recursive: true });
  };

  const trialRestore = async (id: string) => {
    const snapshot = await verify(id);
    let journal = await readJournal(id);
    if (journal.phase === "ready") return snapshot;
    if (
      journal.phase !== "verifying" &&
      !(journal.phase === "active" && journal.trialPath !== undefined)
    )
      refuse("the snapshot is not available for trial restoration");
    const finalPhase = journal.phase === "active" ? "active" : "ready";
    const original = await NodeFSP.lstat(snapshot.sourcePath).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      },
    );
    const durableTrial =
      original === undefined || !sameIdentity(identity(original), snapshot.sourceIdentity);
    const temporary =
      journal.trialPath ?? NodePath.join(snapshotDirectory(id), `trial-${NodeCrypto.randomUUID()}`);
    if (
      NodePath.dirname(temporary) !== snapshotDirectory(id) ||
      !/^trial-[a-f0-9-]{36}$/u.test(NodePath.basename(temporary))
    )
      refuse("the trial restore path is invalid");
    journal = await transition(journal, journal.phase, { trialPath: temporary });
    if (await exists(temporary)) {
      if (snapshot.version === 4) {
        await inspectScratchSource(temporary);
        if (journal.trialIdentity === undefined && (await NodeFSP.readdir(temporary)).length !== 0)
          refuse("the trial restore has no durable ownership record");
        if (
          journal.trialIdentity !== undefined &&
          !sameIdentity(identity(await NodeFSP.lstat(temporary)), journal.trialIdentity)
        )
          refuse("the trial restore identity changed");
        journal = await transition(journal, journal.phase, {
          trialIdentity: identity(await NodeFSP.lstat(temporary)),
        });
      } else {
        const current = await gitIdentity(temporary);
        if (
          current.commonDirectory !== snapshot.commonDirectory ||
          current.head !== snapshot.head ||
          current.branch !== null
        )
          refuse("the trial restore Git identity changed");
        if (
          journal.trialIdentity !== undefined &&
          (!sameIdentity(identity(await NodeFSP.lstat(temporary)), journal.trialIdentity) ||
            journal.trialGitDirectory !== current.gitDirectory)
        )
          refuse("the trial restore identity changed");
        journal = await transition(journal, journal.phase, {
          trialIdentity: identity(await NodeFSP.lstat(temporary)),
          trialGitDirectory: current.gitDirectory,
        });
      }
      await populate(snapshot, temporary, true, durableTrial);
    } else
      await materialize(
        snapshot,
        temporary,
        async (trialIdentity, trialGitDirectory) => {
          journal = await transition(journal, journal.phase, {
            trialIdentity,
            ...(trialGitDirectory === undefined ? {} : { trialGitDirectory }),
          });
        },
        durableTrial,
      );
    await compare(snapshot, temporary, false);
    if (!sameIdentity(identity(await NodeFSP.lstat(temporary)), journal.trialIdentity!))
      refuse("the trial restore was replaced");
    if (snapshot.version === 4) await removeScratch(snapshot, temporary, journal.trialIdentity!);
    else {
      await git(snapshot.commonDirectory, ["worktree", "remove", "--force", "--", temporary]);
      if (await exists(NodePath.dirname(journal.trialGitDirectory!)))
        await syncDirectory(NodePath.dirname(journal.trialGitDirectory!));
      await syncDirectory(snapshot.commonDirectory);
    }
    await syncDirectory(snapshotDirectory(id));
    const finished = { ...journal };
    delete finished.trialPath;
    delete finished.trialIdentity;
    delete finished.trialGitDirectory;
    await transition(finished, finalPhase);
    return snapshot;
  };
  return { trialRestore };
};
