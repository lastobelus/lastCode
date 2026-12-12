// oxlint-disable effecttsgo/node-builtin-import -- The Node-only suspension store owns native file operations.
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";

import { validateManifestMetadata } from "./manifestMetadata.ts";
import type {
  GitWorktreeSuspensionSnapshot,
  ScratchWorktreeSuspensionSnapshot,
  SuspensionEntry,
  WorktreeSuspensionSnapshot,
} from "./model.ts";
import { refuse } from "./model.ts";
import { validRelativePath } from "./paths.ts";

const supportsVersion = (snapshot: WorktreeSuspensionSnapshot) => {
  if (snapshot.version === 4) return snapshot.kind === "scratch";
  if (![undefined, "git"].includes(snapshot.kind)) return false;
  if (snapshot.version === 3) return true;
  if (snapshot.hardlinks !== undefined) return false;
  if (snapshot.version === 2) return true;
  return (
    snapshot.version === 1 &&
    snapshot.attributes === undefined &&
    snapshot.hiddenPaths === undefined
  );
};

const validSnapshotFormat = (snapshot: WorktreeSuspensionSnapshot, id: string) => {
  if (!supportsVersion(snapshot) || snapshot.id !== id) return false;
  if (
    snapshot.omitsRegenerableDirectories !== undefined &&
    snapshot.omitsRegenerableDirectories !== true
  )
    return false;
  return Array.isArray(snapshot.entries);
};

const nonnegativeInteger = (value: number) => Number.isSafeInteger(value) && value >= 0;
const validMode = (mode: number) => Number.isInteger(mode) && mode >= 0 && mode <= 0o777;

const validateEntry = (entry: SuspensionEntry) => {
  validRelativePath(entry.path);
  if (!["directory", "file", "symlink"].includes(entry.kind) || !validMode(entry.mode))
    refuse("the snapshot manifest is invalid");
  if (
    entry.kind === "file" &&
    (!/^[a-f0-9]{64}$/.test(entry.hash) || !nonnegativeInteger(entry.size))
  )
    refuse("the snapshot payload reference is invalid");
  if (entry.kind === "symlink" && typeof entry.target !== "string")
    refuse("the snapshot symlink is invalid");
};

const hasGitIdentity = (snapshot: ScratchWorktreeSuspensionSnapshot) =>
  [
    "gitDirectory",
    "gitDirectoryIdentity",
    "commonDirectory",
    "commonIdentity",
    "indexTree",
    "headRef",
    "indexRef",
    "gitFiles",
    "gitRefs",
  ].some((key) => key in snapshot);

const validScratchIdentity = (snapshot: ScratchWorktreeSuspensionSnapshot) => {
  if (typeof snapshot.sourcePath !== "string" || !NodePath.isAbsolute(snapshot.sourcePath))
    return false;
  if (!snapshot.sourceIdentity) return false;
  if (
    !Number.isSafeInteger(snapshot.sourceIdentity.dev) ||
    !Number.isSafeInteger(snapshot.sourceIdentity.ino)
  )
    return false;
  if (typeof snapshot.operationId !== "string" || typeof snapshot.ownerBinding !== "string")
    return false;
  if (!validMode(snapshot.rootMode)) return false;
  return [snapshot.rootUid, snapshot.rootGid, snapshot.rawBytes, snapshot.savedBytes].every(
    nonnegativeInteger,
  );
};

const validateScratchPaths = (entries: ReadonlyArray<SuspensionEntry>) => {
  const paths = new Map<string, SuspensionEntry>();
  for (const entry of entries) {
    const parent = NodePath.posix.dirname(entry.path);
    if (paths.has(entry.path) || (parent !== "." && paths.get(parent)?.kind !== "directory"))
      refuse("the scratch snapshot paths are invalid");
    paths.set(entry.path, entry);
  }
};

const validateScratch = (snapshot: ScratchWorktreeSuspensionSnapshot) => {
  if (snapshot.head !== null || snapshot.branch !== null || hasGitIdentity(snapshot))
    refuse("the scratch snapshot contains Git identity");
  if (!validScratchIdentity(snapshot))
    refuse("the scratch snapshot filesystem identity is invalid");
  validateScratchPaths(snapshot.entries);
};

const validMetadataRef = (
  ref: GitWorktreeSuspensionSnapshot["gitRefs"][number],
  files: ReadonlyArray<SuspensionEntry>,
) => {
  if (ref.type === "commit" || ref.type === "tag") return true;
  if (ref.type !== "tree" || ref.source !== "AUTO_MERGE") return false;
  return files.some((entry) => {
    if (entry.path !== "AUTO_MERGE" || entry.kind !== "file") return false;
    return [ref.object, `${ref.object}\n`].some(
      (contents) =>
        entry.size === contents.length &&
        entry.hash === NodeCrypto.createHash("sha256").update(contents).digest("hex"),
    );
  });
};

const validateGit = (snapshot: GitWorktreeSuspensionSnapshot, id: string) => {
  const prefix = `refs/lastcode/suspension/${id}`;
  if (snapshot.headRef !== `${prefix}/head` || snapshot.indexRef !== `${prefix}/index`)
    refuse("the snapshot refs are invalid");
  if (!/^[a-f0-9]{40,64}$/.test(snapshot.head) || !/^[a-f0-9]{40,64}$/.test(snapshot.indexTree))
    refuse("the snapshot Git identity is invalid");
  for (const [index, ref] of snapshot.gitRefs.entries()) {
    if (ref.ref !== `${prefix}/metadata/${index}` || !/^[a-f0-9]{40,64}$/u.test(ref.object))
      refuse("the private Git recovery reference is invalid");
    if (!validMetadataRef(ref, snapshot.gitFiles))
      refuse("the private Git recovery reference is invalid");
  }
};

export const assertSnapshot = (value: unknown, id: string): WorktreeSuspensionSnapshot => {
  if (typeof value !== "object" || value === null)
    return refuse("the snapshot manifest is invalid");
  const snapshot = value as WorktreeSuspensionSnapshot;
  if (!validSnapshotFormat(snapshot, id)) refuse("the snapshot format is unsupported");
  if (snapshot.version !== 4 && ![snapshot.gitFiles, snapshot.gitRefs].every(Array.isArray))
    refuse("the private Git snapshot is invalid");
  for (const entry of [...snapshot.entries, ...(snapshot.version === 4 ? [] : snapshot.gitFiles)])
    validateEntry(entry);
  validateManifestMetadata(snapshot);
  if (snapshot.version === 4) validateScratch(snapshot);
  else validateGit(snapshot, id);
  return snapshot;
};
