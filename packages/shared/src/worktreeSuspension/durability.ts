// oxlint-disable effecttsgo/node-builtin-import -- The Node-only suspension store owns native file operations.
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import { fs as NodeFS, promises as NodeFSP } from "../nativeFileSystem.ts";
import type { WorktreeSuspensionLimits } from "./model.ts";
import { refuse } from "./model.ts";
import { exists, noLinkedAncestors } from "./paths.ts";

export const syncFile = async (name: string) => {
  const file = await NodeFSP.open(name, NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW);
  try {
    await file.sync();
  } finally {
    await file.close();
  }
};

export const syncDirectory = (name: string) => syncFile(name);

// Independent file flushes may overlap, but no durable phase can outlive its pending flushes.
export const durabilityBatch = () => {
  const pending: Array<Promise<void>> = [];
  let failure: { readonly cause: unknown } | undefined;
  const drain = async () => {
    await Promise.all(pending.splice(0));
    if (failure !== undefined) throw failure.cause;
  };
  return {
    async add(operation: () => Promise<void>) {
      if (failure !== undefined) throw failure.cause;
      pending.push(
        operation().catch((cause: unknown) => {
          failure ??= { cause };
        }),
      );
      if (pending.length >= 8) await drain();
    },
    drain,
  };
};

export const atomicJson = async (name: string, value: unknown) => {
  const temporary = `${name}.${NodeCrypto.randomUUID()}.tmp`;
  const file = await NodeFSP.open(temporary, "wx", 0o600);
  try {
    await file.writeFile(JSON.stringify(value));
    await file.sync();
  } finally {
    await file.close();
  }
  await NodeFSP.rename(temporary, name);
  await syncDirectory(NodePath.dirname(name));
};

export const syncGitObjects = async (
  commonDirectory: string,
  objects: ReadonlyArray<string>,
  limits: WorktreeSuspensionLimits,
) => {
  const root = NodePath.join(commonDirectory, "objects");
  const directories = new Set<string>([root, commonDirectory]);
  const durable = durabilityBatch();
  let packed = false;
  try {
    for (const object of objects) {
      const filename = NodePath.join(root, object.slice(0, 2), object.slice(2));
      if (await exists(filename)) {
        await noLinkedAncestors(NodePath.dirname(filename));
        await durable.add(() => syncFile(filename));
        directories.add(NodePath.dirname(filename));
      } else packed = true;
    }
    if (packed) {
      const packRoot = NodePath.join(root, "pack");
      await noLinkedAncestors(packRoot);
      const names = await NodeFSP.readdir(packRoot);
      if (names.length > limits.maxEntries)
        refuse("the Git pack inventory exceeds preservation limits", packRoot);
      for (const name of names) {
        const filename = NodePath.join(packRoot, name);
        if (!(await NodeFSP.lstat(filename)).isFile())
          refuse("the Git pack inventory has unsupported entries");
        await durable.add(() => syncFile(filename));
      }
      directories.add(packRoot);
    }
  } finally {
    await durable.drain();
  }
  for (const directory of [...directories].sort((a, b) => b.length - a.length))
    await syncDirectory(directory);
};
