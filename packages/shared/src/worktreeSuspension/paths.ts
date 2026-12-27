// oxlint-disable effecttsgo/node-builtin-import -- The Node-only suspension store owns native file operations.
import * as NodePath from "node:path";
import { promises as NodeFSP } from "../nativeFileSystem.ts";
import type { FileIdentity } from "./model.ts";
import { refuse } from "./model.ts";

export const identity = (stat: { dev: number; ino: number }): FileIdentity => ({
  dev: stat.dev,
  ino: stat.ino,
});

export const sameIdentity = (a: FileIdentity, b: FileIdentity) =>
  a.dev === b.dev && a.ino === b.ino;

export const within = (parent: string, child: string) =>
  child === parent || child.startsWith(`${parent}${NodePath.sep}`);

export const validId = (id: string) => {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/.test(id)) refuse("invalid snapshot identity");
  return id;
};

export const validRelativePath = (name: string, root?: string) => {
  if (
    name === "" ||
    NodePath.isAbsolute(name) ||
    name
      .split("/")
      .some((part) => part === "" || part === "." || part === ".." || part === ".git") ||
    [...name].some(
      (character) =>
        character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127 || character === "\ufffd",
    ) ||
    Buffer.from(name).toString("utf8") !== name
  ) {
    refuse(
      "a filename cannot be represented safely",
      root === undefined ? name : NodePath.join(root, name),
    );
  }
};

export const exists = async (name: string) => {
  try {
    await NodeFSP.lstat(name);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
};

export const noLinkedAncestors = async (name: string) => {
  const absolute = NodePath.resolve(name);
  let current = NodePath.parse(absolute).root;
  for (const part of absolute.slice(current.length).split(NodePath.sep).filter(Boolean)) {
    current = NodePath.join(current, part);
    const stat = await NodeFSP.lstat(current);
    if (stat.isSymbolicLink()) refuse("a path ancestor is redirected");
    if (!stat.isDirectory()) refuse("a path ancestor is not a directory");
  }
};

export type FileStat = Extract<Awaited<ReturnType<typeof NodeFSP.lstat>>, { size: number }>;

export const version = (stat: FileStat) =>
  `${stat.dev}:${stat.ino}:${stat.nlink}:${stat.mode}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
