// oxlint-disable effecttsgo/node-builtin-import -- The Node-only suspension store owns native file operations.
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";
import { promises as NodeFSP } from "../nativeFileSystem.ts";
import { git, gitText } from "./commands.ts";
import { gitIdentity, inspectScratchSource, metadataSelection } from "./gitIdentity.ts";
import { assertEmptyGitlinks, checkIndex } from "./gitIndex.ts";
import type { Inventory } from "./inventory.ts";
import { inventory } from "./inventory.ts";
import { disposableAttribute } from "./metadata.ts";
import type { GitWorktreeSuspensionSnapshot, WorktreeSuspensionSnapshot } from "./model.ts";
import { refuse } from "./model.ts";
import { identity, sameIdentity, version } from "./paths.ts";
import type { SnapshotFiles } from "./snapshotFiles.ts";

const sameManifestItems = (
  current: ReadonlyArray<unknown> | undefined,
  saved: ReadonlyArray<unknown> | undefined,
) => JSON.stringify(current ?? []) === JSON.stringify(saved ?? []);

export const compareFilesystem = async (
  snapshot: WorktreeSuspensionSnapshot,
  root: string,
  currentInventory: Inventory,
) => {
  const rootStat = await NodeFSP.lstat(root);
  const changed = "the workspace contents changed after capture";
  if (rootStat.uid !== snapshot.rootUid || rootStat.gid !== snapshot.rootGid) refuse(changed);
  if (currentInventory.rootMode !== snapshot.rootMode) refuse(changed);
  if (!sameManifestItems(currentInventory.hiddenPaths, snapshot.hiddenPaths)) refuse(changed);
  const attributes = snapshot.attributes?.filter(
    (item) => snapshot.version === 4 || !disposableAttribute(item.name),
  );
  if (!sameManifestItems(currentInventory.attributes, attributes)) refuse(changed);
  if (!sameManifestItems(currentInventory.entries, snapshot.entries)) refuse(changed);
  if (!sameManifestItems(currentInventory.hardlinks, snapshot.hardlinks)) refuse(changed);
};

const readGitVersions = async (snapshot: GitWorktreeSuspensionSnapshot, root: string) => {
  const versions = new Map<string, string | null>();
  const saveVersion = async (file: string) =>
    versions.set(
      file,
      await NodeFSP.lstat(file).then(version, (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      }),
    );
  for (const file of [
    NodePath.join(root, ".git"),
    snapshot.gitDirectory,
    ...["HEAD", "commondir", "gitdir", "index"].map((name) =>
      NodePath.join(snapshot.gitDirectory, name),
    ),
    NodePath.join(snapshot.commonDirectory, "packed-refs"),
    ...(snapshot.branch === null ? [] : [NodePath.join(snapshot.commonDirectory, snapshot.branch)]),
    ...[snapshot.headRef, snapshot.indexRef, ...snapshot.gitRefs.map((ref) => ref.ref)].map((ref) =>
      NodePath.join(snapshot.commonDirectory, ref),
    ),
  ])
    await saveVersion(file);
  return versions;
};

const compareIndex = async (
  snapshot: GitWorktreeSuspensionSnapshot,
  root: string,
  gitDirectory: string,
  directory: () => string,
) => {
  const objectFormat = await gitText(root, ["rev-parse", "--show-object-format"]);
  const index = await NodeFSP.readFile(NodePath.join(gitDirectory, "index"));
  checkIndex(index, objectFormat === "sha1" ? 20 : 32, NodePath.join(gitDirectory, "index"));
  const temporary = NodePath.join(directory(), `index-${NodeCrypto.randomUUID()}`);
  await NodeFSP.writeFile(temporary, index, { flag: "wx", mode: 0o600 });
  try {
    await assertEmptyGitlinks(
      root,
      await git(root, ["ls-files", "--stage", "-z"], { GIT_INDEX_FILE: temporary }),
    );
    if ((await gitText(root, ["write-tree"], { GIT_INDEX_FILE: temporary })) !== snapshot.indexTree)
      refuse("the staging area changed");
  } finally {
    await NodeFSP.unlink(temporary);
  }
};

export const createSourceComparison = ({ limits, snapshotDirectory, gitLimits }: SnapshotFiles) => {
  const compare = async (
    snapshot: WorktreeSuspensionSnapshot,
    root: string,
    requireSourceIdentity: boolean,
  ) => {
    if (snapshot.version === 4) {
      const current = await inspectScratchSource(root);
      if (requireSourceIdentity && !sameIdentity(current.sourceIdentity, snapshot.sourceIdentity))
        refuse("the source workspace identity changed");
      const currentInventory = await inventory(root, limits, undefined, undefined, undefined, true);
      await compareFilesystem(snapshot, root, currentInventory);
      return {
        snapshot,
        versions: new Map<string, string | null>([
          ...currentInventory.versions,
          [NodePath.join(root, ".git"), null],
        ]),
      };
    }
    const versions = await readGitVersions(snapshot, root);
    const current = await gitIdentity(root);
    if (
      current.commonDirectory !== snapshot.commonDirectory ||
      !sameIdentity(current.commonIdentity, snapshot.commonIdentity) ||
      current.head !== snapshot.head
    )
      refuse("the workspace Git identity changed");
    if (
      requireSourceIdentity &&
      (current.gitDirectory !== snapshot.gitDirectory ||
        !sameIdentity(current.gitDirectoryIdentity, snapshot.gitDirectoryIdentity) ||
        current.branch !== snapshot.branch ||
        !sameIdentity(identity(await NodeFSP.lstat(root)), snapshot.sourceIdentity))
    )
      refuse("the source workspace identity changed");
    await compareIndex(snapshot, root, current.gitDirectory, () => snapshotDirectory(snapshot.id));
    const currentInventory = await inventory(
      root,
      limits,
      undefined,
      undefined,
      undefined,
      false,
      snapshot.omitsRegenerableDirectories === true,
    );
    const gitInventory = await inventory(
      current.gitDirectory,
      gitLimits,
      undefined,
      await metadataSelection(current.gitDirectory),
    );
    if (JSON.stringify(gitInventory.entries) !== JSON.stringify(snapshot.gitFiles))
      refuse("private Git metadata changed after capture");
    await compareFilesystem(snapshot, root, currentInventory);
    for (const [file, stamp] of [...currentInventory.versions, ...gitInventory.versions])
      if (!versions.has(file)) versions.set(file, stamp);
    return { snapshot, versions };
  };
  return { compare };
};
