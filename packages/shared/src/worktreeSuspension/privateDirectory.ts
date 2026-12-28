// oxlint-disable effecttsgo/node-builtin-import -- The Node-only suspension store owns native file operations.
import * as NodePath from "node:path";
import { fs as NodeFS, promises as NodeFSP } from "../nativeFileSystem.ts";
import { syncDirectory } from "./durability.ts";
import { metadataCheck } from "./metadata.ts";
import { refuse } from "./model.ts";
import { type FileStat, noLinkedAncestors } from "./paths.ts";

export const verifyPrivateDirectory = async (name: string) => {
  await noLinkedAncestors(NodePath.dirname(name));
  const stat = await NodeFSP.lstat(name);
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    (stat.mode & 0o077) !== 0 ||
    stat.uid !== process.getuid?.()
  )
    refuse("the private store is not owned and private");
  await metadataCheck(name, [], false);
  return stat;
};

export const privateDirectory = async (name: string) => {
  const parent = NodePath.dirname(name);
  await noLinkedAncestors(parent);
  try {
    await NodeFSP.mkdir(name, { mode: 0o700 });
    await syncDirectory(parent);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  await verifyPrivateDirectory(name);
};

export const isPrivateFile = (stat: FileStat) =>
  stat.isFile() && stat.nlink === 1 && stat.uid === process.getuid?.() && (stat.mode & 0o077) === 0;

export const readPrivateJson = async <A>(
  filename: string,
  maxBytes: number,
  reason: string,
  decode: (value: unknown) => A,
) => {
  const file = await NodeFSP.open(
    filename,
    NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW,
  );
  try {
    const stat = await file.stat();
    if (!isPrivateFile(stat) || stat.size > maxBytes) refuse(reason);
    return decode(JSON.parse(await file.readFile("utf8")));
  } finally {
    await file.close();
  }
};
