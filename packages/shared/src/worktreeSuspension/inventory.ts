// oxlint-disable effecttsgo/node-builtin-import -- The Node-only suspension store owns native file operations.
import * as NodePath from "node:path";
import { promises as NodeFSP } from "../nativeFileSystem.ts";
import { durabilityBatch, syncDirectory } from "./durability.ts";
import type { GitPayload } from "./gitObjects.ts";
import { MAX_METADATA_BYTES, metadataCheck } from "./metadata.ts";
import type {
  FileIdentity,
  SuspensionAttribute,
  SuspensionEntry,
  SuspensionHardlink,
  WorktreeSuspensionLimits,
} from "./model.ts";
import { refuse } from "./model.ts";
import {
  type FileStat,
  exists,
  identity,
  noLinkedAncestors,
  validRelativePath,
  version,
} from "./paths.ts";

import { captureFile } from "./inventoryFile.ts";
import { createPruningCheck } from "./inventoryPruning.ts";
import {
  checkEmptyLegacyBuildStage,
  isLegacyBuildStage,
  verifyLegacyBuildStagesIdle,
} from "./legacyBuildStages.ts";
import { verifyOmittedHardlinks } from "./omittedHardlinks.ts";

export interface Inventory {
  readonly attributes?: ReadonlyArray<SuspensionAttribute>;
  readonly hiddenPaths?: ReadonlyArray<string>;
  readonly hardlinks?: ReadonlyArray<SuspensionHardlink>;
  readonly entries: ReadonlyArray<SuspensionEntry>;
  readonly rawBytes: number;
  readonly rootMode: number;
  readonly rootIdentity: FileIdentity;
  readonly versions: ReadonlyMap<string, string>;
}

const readDirectoryNames = async (directory: string) => {
  return (await NodeFSP.readdir(directory, { encoding: "buffer" }))
    .map((name) => {
      const text = name.toString("utf8");
      if (!Buffer.from(text).equals(name))
        refuse(
          `a filename is not UTF-8 (name bytes: ${name.toString("hex")})`,
          NodePath.join(directory, text),
        );
      return text;
    })
    .sort();
};

const verifyPathOwnership = (absolute: string, before: FileStat, root: FileStat) => {
  if (before.dev !== root.dev) refuse("a filesystem boundary crosses the workspace", absolute);
  if (before.uid !== root.uid || before.gid !== root.gid)
    refuse("mixed ownership is unsupported", absolute);
  if ((before.mode & 0o7000) !== 0) refuse("special permission bits are unsupported", absolute);
};

export const inventory = async (
  root: string,
  limits: WorktreeSuspensionLimits,
  objects?: string,
  selected?: ReadonlySet<string>,
  gitPayloads?: ReadonlyMap<string, GitPayload>,
  scratch = false,
  omitRegenerable = false,
): Promise<Inventory> => {
  await noLinkedAncestors(root);
  const rootStat = await NodeFSP.lstat(root);
  const entries: Array<SuspensionEntry> = [];
  const versions = new Map<string, string>([[root, version(rootStat)]]);
  const durable = durabilityBatch();
  let rawBytes = 0;
  const files: Array<() => Promise<void>> = [];
  const linkGroups = new Map<string, { count: number; paths: string[] }>();
  const hardlinks: SuspensionHardlink[] = [];
  const canOmit = createPruningCheck(root, omitRegenerable);
  const dependencyDirectories: string[] = [];
  const legacyStages: Awaited<ReturnType<typeof checkEmptyLegacyBuildStage>>[] = [];
  let pruned = false;
  const recordHardlink = (absolute: string, relative: string, before: FileStat) => {
    if (before.nlink !== 1) {
      // Selected inventories cover private Git files; they cannot certify
      // a complete workspace group and retain the single-link requirement.
      if (selected !== undefined || !Number.isSafeInteger(before.nlink) || before.nlink < 2)
        refuse("hardlinked files are unsupported", absolute);
      const key = `${before.dev}:${before.ino}`;
      const group = linkGroups.get(key) ?? { count: before.nlink, paths: [] };
      if (group.count !== before.nlink) refuse("hardlinked files changed during capture");
      group.paths.push(relative);
      linkGroups.set(key, group);
      if (group.paths.length > 1) hardlinks.push({ path: relative, target: group.paths[0]! });
    }
  };

  const recordFile = (absolute: string, relative: string, before: FileStat) => {
    if (before.size > limits.maxFileBytes)
      refuse("a file exceeds the preservation limit", absolute);
    rawBytes += before.size;
    if (rawBytes > limits.maxBytes) refuse("the workspace exceeds the byte limit", absolute);
    const entryIndex = entries.length;
    entries.push({
      path: relative,
      kind: "file",
      mode: before.mode & 0o777,
      size: before.size,
      hash: "",
    });
    files.push(async () => {
      const digest = await captureFile({
        absolute,
        before,
        objects,
        gitPayload: gitPayloads?.get(relative),
        limits,
        durable,
      });
      entries[entryIndex] = {
        path: relative,
        kind: "file",
        mode: before.mode & 0o777,
        size: before.size,
        hash: digest,
      };
      if (version(await NodeFSP.lstat(absolute)) !== version(before))
        refuse("the workspace changed during capture");
    });
  };

  const inspect = async (directory: string, prefix: string): Promise<void> => {
    const names = await readDirectoryNames(directory);
    for (const name of names) {
      if (prefix === "" && name === ".git") {
        if (scratch) refuse("scratch repositories are unsupported");
        if (selected !== undefined) refuse("nested repositories are unsupported", directory);
        continue;
      }
      const relative = prefix === "" ? name : `${prefix}/${name}`;
      const absolute = NodePath.join(directory, name);
      if (selected !== undefined && !selected.has(relative)) {
        if (prefix === "" && ["HEAD", "index", "gitdir", "commondir"].includes(name)) continue;
        refuse("the worktree has unsupported private Git metadata", absolute);
      }
      if (name === ".git") refuse("nested repositories are unsupported", absolute);
      validRelativePath(relative, root);
      const before = await NodeFSP.lstat(absolute);
      verifyPathOwnership(absolute, before, rootStat);
      if (selected !== undefined && prefix === "" && isLegacyBuildStage(name)) {
        legacyStages.push(await checkEmptyLegacyBuildStage(absolute, before));
        versions.set(absolute, version(before));
        continue;
      }
      if (before.isDirectory() && (await canOmit(relative))) {
        if (name === "node_modules") dependencyDirectories.push(absolute);
        pruned = true;
        continue;
      }
      if (entries.length >= limits.maxEntries)
        refuse("the workspace exceeds the path limit", absolute);
      versions.set(absolute, version(before));
      if (before.isDirectory()) {
        if (
          (await exists(NodePath.join(absolute, "HEAD"))) &&
          (await exists(NodePath.join(absolute, "objects"))) &&
          (await exists(NodePath.join(absolute, "refs")))
        )
          refuse("nested bare repositories are unsupported", absolute);
        entries.push({ path: relative, kind: "directory", mode: before.mode & 0o777 });
        await inspect(absolute, relative);
      } else if (before.isSymbolicLink()) {
        const target = await NodeFSP.readlink(absolute, { encoding: "buffer" });
        if (!Buffer.from(target.toString("utf8")).equals(target)) refuse("a symlink is not UTF-8");
        entries.push({
          path: relative,
          kind: "symlink",
          mode: before.mode & 0o777,
          target: target.toString("utf8"),
        });
      } else if (before.isFile()) {
        recordHardlink(absolute, relative, before);
        recordFile(absolute, relative, before);
      } else refuse("special files are unsupported");
      if (version(await NodeFSP.lstat(absolute)) !== version(before))
        refuse("the workspace changed during capture");
    }
  };
  let attributes: ReadonlyArray<SuspensionAttribute> = [];
  let hiddenPaths: ReadonlyArray<string> = [];
  try {
    await inspect(root, "");
    await verifyLegacyBuildStagesIdle(legacyStages);
    const missing = await verifyOmittedHardlinks(
      root,
      rootStat.dev,
      linkGroups,
      dependencyDirectories,
      versions,
    );
    for (const [key, group] of linkGroups)
      if (missing.has(key) || group.paths.length > group.count)
        refuse(
          "hardlinked files extend outside the retained workspace and its ignored dependencies",
          NodePath.join(root, group.paths[0]!),
        );
    const metadata = await metadataCheck(
      root,
      entries,
      true,
      selected === undefined ? limits : undefined,
      pruned,
      scratch,
    );
    attributes = metadata.attributes;
    hiddenPaths = metadata.hiddenPaths;
    const metadataBytes =
      hardlinks.reduce(
        (sum, item) => sum + Buffer.byteLength(item.path) + Buffer.byteLength(item.target),
        0,
      ) +
      hiddenPaths.reduce((sum, name) => sum + Buffer.byteLength(name), 0) +
      attributes.reduce(
        (sum, item) =>
          sum + item.hex.length / 2 + Buffer.byteLength(item.path) + Buffer.byteLength(item.name),
        0,
      );
    if (metadataBytes > Math.min(MAX_METADATA_BYTES, limits.maxBytes))
      refuse("workspace metadata exceeds the byte limit", root);
    rawBytes += metadataBytes;
    if (rawBytes > limits.maxBytes) refuse("the workspace exceeds the byte limit", root);
    for (const captureFile of files) await captureFile();
    const afterMetadata = await metadataCheck(
      root,
      entries,
      true,
      selected === undefined ? limits : undefined,
      pruned,
      scratch,
    );
    if (JSON.stringify(attributes) !== JSON.stringify(afterMetadata.attributes))
      refuse("extended attributes changed during capture");
    if (JSON.stringify(hiddenPaths) !== JSON.stringify(afterMetadata.hiddenPaths))
      refuse("filesystem flags changed during capture");
    for (const [absolute, stamp] of versions)
      if (version(await NodeFSP.lstat(absolute)) !== stamp)
        refuse("the workspace changed during capture");
  } finally {
    await durable.drain();
  }
  if (objects !== undefined) await syncDirectory(objects);
  return {
    ...(attributes.length === 0 ? {} : { attributes }),
    ...(hiddenPaths.length === 0 ? {} : { hiddenPaths }),
    ...(hardlinks.length === 0 ? {} : { hardlinks }),
    entries,
    rawBytes,
    rootMode: rootStat.mode & 0o777,
    rootIdentity: identity(rootStat),
    versions,
  };
};
