// oxlint-disable effecttsgo/node-builtin-import -- The Node-only suspension store owns native file operations.
import * as NodePath from "node:path";
import { promises as NodeFSP } from "../nativeFileSystem.ts";
import { syncDirectory } from "./durability.ts";
import { releaseSnapshotRefs } from "./gitRefs.ts";
import type {
  FileIdentity,
  GitWorktreeSuspensionSnapshot,
  WorktreeSuspensionJournal,
} from "./model.ts";
import { refuse } from "./model.ts";
import { exists, identity, noLinkedAncestors, sameIdentity, version } from "./paths.ts";
import { isPrivateFile, privateDirectory } from "./privateDirectory.ts";
import type { SnapshotFiles } from "./snapshotFiles.ts";
import type { createSnapshotVerification } from "./snapshotVerification.ts";

const temporaryArtifact = (name: string, kind: WorktreeSuspensionJournal["kind"]) =>
  /^(?:journal|manifest)\.json\.[a-f0-9-]{36}\.tmp$/u.test(name) ||
  (kind !== "scratch" && /^(?:capture-index|index-[a-f0-9-]{36})$/u.test(name));

const canCleanCapture = async (journal: WorktreeSuspensionJournal, manifest: () => string) => {
  if (!["capturing", "capture-cleanup"].includes(journal.phase)) return false;
  if (await exists(manifest())) return false;
  if (journal.sourcePath === undefined || journal.sourceIdentity === undefined) return false;
  return (
    journal.isolatedPath === undefined &&
    journal.restorePath === undefined &&
    journal.trialPath === undefined
  );
};

const inventoryIncompleteCapture = async (
  root: string,
  objectsDirectory: () => string,
  maxObjects: number,
  kind: WorktreeSuspensionJournal["kind"],
) => {
  const files = new Map<string, string>();
  const admitFile = async (filename: string) => {
    const stat = await NodeFSP.lstat(filename);
    if (!isPrivateFile(stat)) refuse("an incomplete saved artifact is redirected or not private");
    files.set(filename, version(stat));
  };
  let objectsIdentity: FileIdentity | undefined;
  for (const name of await NodeFSP.readdir(root)) {
    if (name === "journal.json") continue;
    if (name === "objects") {
      const directory = objectsDirectory();
      await privateDirectory(directory);
      objectsIdentity = identity(await NodeFSP.lstat(directory));
      const names = await NodeFSP.readdir(directory);
      if (names.length > maxObjects) refuse("the incomplete saved inventory exceeds its limit");
      for (const object of names) {
        if (!/^(?:[a-f0-9]{64}\.gz|[a-f0-9-]{36}\.tmp)$/u.test(object))
          refuse("unknown additions in an incomplete capture are retained");
        await admitFile(NodePath.join(directory, object));
      }
      continue;
    }
    if (!temporaryArtifact(name, kind))
      refuse("unknown additions in an incomplete capture are retained");
    await admitFile(NodePath.join(root, name));
  }
  return { files, objectsIdentity };
};

const removeInventoriedFiles = async (
  root: string,
  rootIdentity: FileIdentity,
  files: ReadonlyMap<string, string>,
) => {
  for (const [filename, token] of files) {
    if (!(await exists(filename))) continue;
    if (
      !sameIdentity(identity(await NodeFSP.lstat(root)), rootIdentity) ||
      version(await NodeFSP.lstat(filename)) !== token
    )
      refuse("an incomplete saved artifact changed during cleanup");
    await NodeFSP.unlink(filename);
  }
};

const releaseDiscardRefs = async (
  id: string,
  kind: WorktreeSuspensionJournal["kind"],
  discard: NonNullable<WorktreeSuspensionJournal["discard"]>,
) => {
  if (kind === "scratch") {
    if (!("kind" in discard) || discard.kind !== "scratch")
      refuse("the scratch disposal kind changed");
    return;
  }
  if ("kind" in discard) refuse("the disposal repository identity is missing");
  await releaseSnapshotRefs(id, discard);
};

const removeDiscardTemporaries = async (
  directory: string,
  kind: WorktreeSuspensionJournal["kind"],
) => {
  for (const name of await NodeFSP.readdir(directory)) {
    if (name === "journal.json") continue;
    if (!temporaryArtifact(name, kind)) refuse("extra saved artifacts still need reconciliation");
    const filename = NodePath.join(directory, name);
    const stat = await NodeFSP.lstat(filename);
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.())
      refuse("a temporary saved artifact identity changed");
    await NodeFSP.unlink(filename);
  }
};

const snapshotRefs = ({
  commonDirectory,
  commonIdentity,
  headRef,
  head,
  indexRef,
  indexTree,
  gitRefs,
}: GitWorktreeSuspensionSnapshot) => ({
  commonDirectory,
  commonIdentity,
  headRef,
  head,
  indexRef,
  indexTree,
  gitRefs,
});

export const createSnapshotDiscard = (
  {
    read,
    readJournal,
    transition,
    snapshotPath,
    snapshotDirectory,
    objectsPath,
    limits,
    gitLimits,
  }: SnapshotFiles,
  { verify }: Pick<ReturnType<typeof createSnapshotVerification>, "verify">,
) => {
  const beginDiscard = async (id: string) => {
    const snapshot = await read(id);
    const journal = await readJournal(id);
    if (!["suspended", "active"].includes(journal.phase))
      refuse("an unfinished operation still needs these saved files");
    if (journal.isolatedPath !== undefined && (await exists(journal.isolatedPath)))
      refuse("isolated recovery remnants still need reconciliation");
    if (journal.trialPath !== undefined && (await exists(journal.trialPath)))
      refuse("trial recovery still needs reconciliation");
    const discardPreviousPhase = journal.phase === "active" ? "active" : "suspended";
    return transition(journal, "discard-intent", {
      discardPreviousPhase,
      discard: snapshot.version === 4 ? { kind: "scratch" } : snapshotRefs(snapshot),
    });
  };

  const cancelDiscardIntent = async (id: string) => {
    const journal = await readJournal(id);
    if (
      ["active", "suspended"].includes(journal.phase) &&
      journal.discard === undefined &&
      journal.discardPreviousPhase === undefined
    )
      return journal;
    if (
      journal.phase !== "discard-intent" ||
      journal.discard === undefined ||
      !["active", "suspended"].includes(journal.discardPreviousPhase ?? "")
    )
      refuse("saved-data disposal cannot be cancelled after commitment");
    await verify(id);
    const { discard: _discard, discardPreviousPhase: previous, ...retained } = journal;
    return transition(retained, previous!);
  };

  // The caller must commit the exact owner/generation consent before this boundary.
  const commitDiscard = async (id: string) => {
    const journal = await readJournal(id);
    if (journal.phase !== "discard-intent" || journal.discard === undefined)
      refuse("there is no exact saved-data disposal intent");
    return transition(journal, "discarding");
  };

  const cleanupIncompleteCapture = async (id: string, input: { readonly operationId: string }) => {
    let journal = await readJournal(id);
    if (journal.operationId !== input.operationId)
      refuse("the incomplete capture operation changed");
    if (journal.phase === "capture-cancelled") return journal;
    if (!(await canCleanCapture(journal, () => snapshotPath(id))))
      refuse("a complete or unresolved recovery source cannot be removed as an incomplete capture");
    await noLinkedAncestors(journal.sourcePath!);
    if (!sameIdentity(identity(await NodeFSP.lstat(journal.sourcePath!)), journal.sourceIdentity!))
      refuse("the original workspace identity changed");
    const root = snapshotDirectory(id);
    const rootIdentity = identity(await NodeFSP.lstat(root));
    const { files, objectsIdentity } = await inventoryIncompleteCapture(
      root,
      () => objectsPath(id),
      limits.maxEntries + gitLimits.maxEntries,
      journal.kind,
    );
    journal = await transition(journal, "capture-cleanup");
    if (journal.captureRefs !== undefined) await releaseSnapshotRefs(id, journal.captureRefs);
    await removeInventoriedFiles(root, rootIdentity, files);
    if (objectsIdentity !== undefined && (await exists(objectsPath(id)))) {
      if (!sameIdentity(identity(await NodeFSP.lstat(objectsPath(id))), objectsIdentity))
        refuse("the incomplete payload directory changed");
      await NodeFSP.rmdir(objectsPath(id));
    }
    await syncDirectory(root);
    return transition(journal, "capture-cancelled");
  };

  const purgeDiscard = async (id: string) => {
    const journal = await readJournal(id);
    if (journal.phase !== "discarding" || journal.discard === undefined)
      refuse("saved-data disposal has not been committed");
    await releaseDiscardRefs(id, journal.kind, journal.discard);
    if (await exists(objectsPath(id))) {
      await privateDirectory(objectsPath(id));
      await NodeFSP.rm(objectsPath(id), { recursive: true });
    }
    if (await exists(snapshotPath(id))) await NodeFSP.unlink(snapshotPath(id));
    await removeDiscardTemporaries(snapshotDirectory(id), journal.kind);
    await syncDirectory(snapshotDirectory(id));
    return transition(journal, "discarded");
  };

  const discard = async (id: string, input: { readonly commit: () => Promise<void> }) => {
    await beginDiscard(id);
    await input.commit();
    await commitDiscard(id);
    return purgeDiscard(id);
  };
  return {
    beginDiscard,
    cancelDiscardIntent,
    commitDiscard,
    cleanupIncompleteCapture,
    purgeDiscard,
    discard,
  };
};
