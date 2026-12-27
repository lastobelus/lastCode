// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- The Node-only suspension store owns native file operations.
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";
import { promises as NodeFSP } from "../nativeFileSystem.ts";
import { git, gitText } from "./commands.ts";
import { atomicJson } from "./durability.ts";
import { gitIdentity, inspectScratchSource, metadataSelection } from "./gitIdentity.ts";
import { assertEmptyGitlinks, checkIndex } from "./gitIndex.ts";
import { verifyGitObjects } from "./gitObjects.ts";
import { captureMetadataRefs, syncRefs } from "./gitRefs.ts";
import { inventory } from "./inventory.ts";
import type {
  CaptureInput,
  GitWorktreeSuspensionSnapshot,
  ScratchWorktreeSuspensionSnapshot,
  WorktreeSuspensionJournal,
  WorktreeSuspensionSnapshot,
} from "./model.ts";
import { refuse } from "./model.ts";
import { exists, identity, sameIdentity, validId, within } from "./paths.ts";
import { privateDirectory } from "./privateDirectory.ts";
import type { SnapshotFiles } from "./snapshotFiles.ts";
import type { createSnapshotVerification } from "./snapshotVerification.ts";
import type { createSourceComparison } from "./sourceComparison.ts";
import { compareFilesystem } from "./sourceComparison.ts";

export const createSnapshotCapture = (
  {
    snapshotDirectory,
    objectsPath,
    transition,
    limits,
    freeSpace,
    storeRoot,
    snapshotPath,
    initialize,
    gitLimits,
  }: SnapshotFiles,
  { verify }: Pick<ReturnType<typeof createSnapshotVerification>, "verify">,
  { compare }: Pick<ReturnType<typeof createSourceComparison>, "compare">,
) => {
  const captureScratch = async (input: CaptureInput, sourcePath: string, id: string) => {
    const { sourceIdentity } = await inspectScratchSource(sourcePath);
    if (await exists(NodePath.join(sourcePath, ".git")))
      refuse("scratch repositories are unsupported");
    const sourceStat = await NodeFSP.lstat(sourcePath);
    if (await exists(snapshotDirectory(id))) refuse("the snapshot identity already exists");
    await privateDirectory(snapshotDirectory(id));
    await privateDirectory(objectsPath(id));
    let journal: WorktreeSuspensionJournal = {
      version: 1,
      kind: "scratch",
      snapshotId: id,
      operationId: input.operationId,
      phase: "capturing",
      sourcePath,
      sourceIdentity,
    };
    journal = await transition(journal, "capturing");
    const before = await inventory(sourcePath, limits, undefined, undefined, undefined, true);
    if (!sameIdentity(before.rootIdentity, sourceIdentity))
      refuse("the source workspace identity changed");
    await freeSpace(storeRoot, before.rawBytes * 2 + 64 * 1024 * 1024, before.entries.length * 2);
    await freeSpace(
      NodePath.dirname(sourcePath),
      before.rawBytes + 64 * 1024 * 1024,
      before.entries.length,
    );
    const captured = await inventory(
      sourcePath,
      limits,
      objectsPath(id),
      undefined,
      undefined,
      true,
    );
    let savedBytes = 0;
    for (const object of await NodeFSP.readdir(objectsPath(id)))
      savedBytes += (await NodeFSP.stat(NodePath.join(objectsPath(id), object))).size;
    const snapshot: ScratchWorktreeSuspensionSnapshot = {
      version: 4,
      kind: "scratch",
      id,
      operationId: input.operationId,
      ownerBinding: input.ownerBinding,
      createdAt: new Date().toISOString(),
      sourcePath,
      sourceIdentity,
      head: null,
      branch: null,
      ...(captured.attributes === undefined ? {} : { attributes: captured.attributes }),
      ...(captured.hiddenPaths === undefined ? {} : { hiddenPaths: captured.hiddenPaths }),
      ...(captured.hardlinks === undefined ? {} : { hardlinks: captured.hardlinks }),
      rootMode: captured.rootMode,
      rootUid: sourceStat.uid,
      rootGid: sourceStat.gid,
      entries: captured.entries,
      rawBytes: captured.rawBytes,
      savedBytes:
        savedBytes +
        Buffer.byteLength(
          JSON.stringify({
            attributes: captured.attributes,
            hiddenPaths: captured.hiddenPaths,
            hardlinks: captured.hardlinks,
          }),
        ),
    };
    await compareFilesystem(snapshot, sourcePath, before);
    if (!sameIdentity(captured.rootIdentity, sourceIdentity))
      refuse("the source workspace identity changed");
    await atomicJson(snapshotPath(id), snapshot);
    journal = await transition(journal, "verifying");
    await verify(id, { durable: true });
    await compare(snapshot, sourcePath, true);
    return snapshot;
  };

  function capture(
    input: CaptureInput & { readonly kind: "scratch" },
  ): Promise<ScratchWorktreeSuspensionSnapshot>;

  function capture(
    input: CaptureInput & { readonly kind?: undefined },
  ): Promise<GitWorktreeSuspensionSnapshot>;

  function capture(input: CaptureInput): Promise<WorktreeSuspensionSnapshot>;

  async function capture(input: CaptureInput): Promise<WorktreeSuspensionSnapshot> {
    await initialize();
    const sourcePath = NodePath.resolve(input.sourcePath);
    const id = validId(input.snapshotId ?? NodeCrypto.randomUUID());
    if (within(sourcePath, storeRoot) || within(storeRoot, sourcePath))
      refuse("the snapshot store overlaps the workspace");
    if (input.kind === "scratch") return captureScratch(input, sourcePath, id);
    const repository = await gitIdentity(sourcePath);
    if (within(repository.commonDirectory, storeRoot))
      refuse("private payloads cannot be stored in Git metadata");
    const sourceStat = await NodeFSP.lstat(sourcePath);
    if (sourceStat.uid !== process.getuid?.() || (sourceStat.mode & 0o7000) !== 0)
      refuse("the workspace root has unsupported ownership or permissions");
    if (await exists(snapshotDirectory(id))) refuse("the snapshot identity already exists");
    await privateDirectory(snapshotDirectory(id));
    await privateDirectory(objectsPath(id));
    let journal: WorktreeSuspensionJournal = {
      version: 1,
      snapshotId: id,
      operationId: input.operationId,
      phase: "capturing",
      sourcePath,
      sourceIdentity: identity(sourceStat),
    };
    journal = await transition(journal, "capturing");
    const before = await inventory(
      sourcePath,
      limits,
      undefined,
      undefined,
      undefined,
      false,
      true,
    );
    const metadataBefore = await inventory(
      repository.gitDirectory,
      gitLimits,
      undefined,
      await metadataSelection(repository.gitDirectory),
    );
    const allocationEntries = before.entries.length + metadataBefore.entries.length;
    const allocationBytes = before.rawBytes + metadataBefore.rawBytes;
    await freeSpace(storeRoot, allocationBytes * 2 + 64 * 1024 * 1024, allocationEntries * 2);
    await freeSpace(
      NodePath.dirname(sourcePath),
      allocationBytes + 64 * 1024 * 1024,
      allocationEntries,
    );
    const indexPath = NodePath.join(repository.gitDirectory, "index");
    const index = await NodeFSP.readFile(indexPath);
    const objectFormat = await gitText(sourcePath, ["rev-parse", "--show-object-format"]);
    checkIndex(index, objectFormat === "sha1" ? 20 : 32, indexPath);
    const isolatedIndex = NodePath.join(snapshotDirectory(id), "capture-index");
    await NodeFSP.writeFile(isolatedIndex, index, { flag: "wx", mode: 0o600 });
    await assertEmptyGitlinks(
      sourcePath,
      await git(sourcePath, ["ls-files", "--stage", "-z"], { GIT_INDEX_FILE: isolatedIndex }),
    );
    const indexTree = await gitText(sourcePath, ["write-tree"], { GIT_INDEX_FILE: isolatedIndex });
    await NodeFSP.unlink(isolatedIndex);
    const gitPayloads = await verifyGitObjects(
      { ...repository, sourcePath, indexTree, gitRefs: [], entries: before.entries },
      limits,
    );
    const captured = await inventory(
      sourcePath,
      limits,
      objectsPath(id),
      undefined,
      gitPayloads.indexPayloads,
      false,
      true,
    );
    const metadata = await inventory(
      repository.gitDirectory,
      gitLimits,
      objectsPath(id),
      await metadataSelection(repository.gitDirectory),
    );
    if (
      JSON.stringify(before.entries) !== JSON.stringify(captured.entries) ||
      JSON.stringify(before.hardlinks ?? []) !== JSON.stringify(captured.hardlinks ?? []) ||
      before.rootMode !== captured.rootMode ||
      JSON.stringify(before.hiddenPaths ?? []) !== JSON.stringify(captured.hiddenPaths ?? []) ||
      JSON.stringify(before.attributes ?? []) !== JSON.stringify(captured.attributes ?? []) ||
      JSON.stringify(metadataBefore.entries) !== JSON.stringify(metadata.entries)
    )
      refuse("the workspace changed while preserving it");
    const headRef = `refs/lastcode/suspension/${id}/head`;
    const indexRef = `refs/lastcode/suspension/${id}/index`;
    const gitRefs = await captureMetadataRefs(
      repository.gitDirectory,
      repository.commonDirectory,
      id,
    );
    const objects = await NodeFSP.readdir(objectsPath(id));
    let savedBytes = 0;
    for (const object of objects)
      savedBytes += (await NodeFSP.stat(NodePath.join(objectsPath(id), object))).size;
    const snapshot: GitWorktreeSuspensionSnapshot = {
      version: captured.hardlinks === undefined ? 2 : 3,
      omitsRegenerableDirectories: true,
      id,
      operationId: input.operationId,
      ownerBinding: input.ownerBinding,
      createdAt: new Date().toISOString(),
      sourcePath,
      sourceIdentity: identity(sourceStat),
      ...repository,
      headRef,
      indexRef,
      indexTree,
      ...(captured.attributes === undefined ? {} : { attributes: captured.attributes }),
      ...(captured.hiddenPaths === undefined ? {} : { hiddenPaths: captured.hiddenPaths }),
      ...(captured.hardlinks === undefined ? {} : { hardlinks: captured.hardlinks }),
      rootMode: captured.rootMode,
      rootUid: sourceStat.uid,
      rootGid: sourceStat.gid,
      entries: captured.entries,
      rawBytes: captured.rawBytes + metadata.rawBytes,
      savedBytes:
        savedBytes +
        (captured.hardlinks === undefined
          ? 0
          : Buffer.byteLength(JSON.stringify(captured.hardlinks))) +
        (captured.hiddenPaths === undefined
          ? 0
          : Buffer.byteLength(JSON.stringify(captured.hiddenPaths))) +
        (captured.attributes === undefined
          ? 0
          : Buffer.byteLength(JSON.stringify(captured.attributes))),
      gitFiles: metadata.entries,
      gitRefs,
    };
    journal = await transition(journal, "capturing", {
      captureRefs: {
        commonDirectory: snapshot.commonDirectory,
        commonIdentity: snapshot.commonIdentity,
        headRef,
        head: snapshot.head,
        indexRef,
        indexTree,
        gitRefs,
      },
    });
    await git(repository.commonDirectory, ["update-ref", headRef, repository.head, ""]);
    await git(repository.commonDirectory, ["update-ref", indexRef, indexTree, ""]);
    if (gitRefs.length > 0)
      await git(
        repository.commonDirectory,
        ["update-ref", "--stdin"],
        undefined,
        gitRefs.map((ref) => `create ${ref.ref} ${ref.object}\n`).join(""),
      );
    await syncRefs(snapshot);
    await atomicJson(snapshotPath(id), snapshot);
    journal = await transition(journal, "verifying");
    await verify(id, { durable: true });
    await compare(snapshot, sourcePath, true);
    return snapshot;
  }
  return { capture };
};
