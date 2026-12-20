// oxlint-disable effecttsgo/node-builtin-import -- The Node-only suspension store owns native file operations.
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import { fs as NodeFS, promises as NodeFSP } from "../nativeFileSystem.ts";
import { git } from "./commands.ts";
import { inventory } from "./inventory.ts";
import type { SuspensionEntry, WorktreeSuspensionLimits } from "./model.ts";
import { refuse } from "./model.ts";
import { validRelativePath } from "./paths.ts";

type GitTreeEntry = { mode: string; object: string; size: number };

export const readFreshTree = async (
  commonDirectory: string,
  head: string,
  limits: WorktreeSuspensionLimits,
) => {
  const listing = (await git(commonDirectory, ["ls-tree", "-r", "-t", "-z", "--long", head]))
    .toString("utf8")
    .split("\0")
    .filter(Boolean);
  const expected = new Map<string, GitTreeEntry>();
  let bytes = 0;
  for (const line of listing) {
    const match = /^(\d+) (?:blob|tree|commit) ([a-f0-9]+) +([\d-]+)\t(.+)$/u.exec(line);
    if (match === null) refuse("the fresh-worktree tree is unsupported");
    validRelativePath(match![4]!);
    const size = match![3] === "-" ? 0 : Number(match![3]);
    if (
      size > limits.maxFileBytes ||
      (bytes += size) > limits.maxBytes ||
      expected.size >= limits.maxEntries
    )
      refuse("the fresh-worktree exceeds preservation limits");
    expected.set(match![4]!, { mode: match![1]!, object: match![2]!, size });
  }
  return { expected, bytes };
};

const rawHash = async (absolute: string, size: number, algorithm: string) => {
  const hash = NodeCrypto.createHash(algorithm);
  hash.update(`blob ${size}\0`);
  const file = await NodeFSP.open(
    absolute,
    NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW,
  );
  try {
    for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk);
  } finally {
    await file.close();
  }
  return hash.digest("hex");
};

const checkEntry = async (
  entry: SuspensionEntry,
  saved: GitTreeEntry,
  absolute: string,
  commonDirectory: string,
  algorithm: string,
  complete: boolean,
) => {
  if (entry.kind === "directory") {
    if (saved.mode !== "040000" && saved.mode !== "160000")
      refuse("the fresh-worktree path kind changed");
    if (saved.mode === "160000" && (await NodeFSP.readdir(absolute)).length !== 0)
      refuse("populated submodules are unsupported");
  } else if (entry.kind === "symlink") {
    const raw = Buffer.from(entry.target);
    const object = NodeCrypto.createHash(algorithm)
      .update(`blob ${raw.length}\0`)
      .update(raw)
      .digest("hex");
    if (saved.mode !== "120000" || object !== saved.object)
      refuse("the fresh-worktree symlink changed");
  } else {
    if (
      !["100644", "100755"].includes(saved.mode) ||
      (entry.mode & 0o111) !== (saved.mode === "100755" ? 0o111 : 0)
    )
      refuse("the fresh-worktree mode changed");
    if ((await rawHash(absolute, entry.size, algorithm)) !== saved.object) {
      if (complete || entry.size >= saved.size) refuse("the fresh-worktree file changed");
      const contents = await git(commonDirectory, ["cat-file", "blob", saved.object]);
      if (!contents.subarray(0, entry.size).equals(await NodeFSP.readFile(absolute)))
        refuse("the incomplete fresh-worktree file changed");
    }
  }
};

export const createFreshContentsCheck = (
  commonDirectory: string,
  head: string,
  limits: WorktreeSuspensionLimits,
  expected: ReadonlyMap<string, GitTreeEntry>,
) => {
  const algorithm = head.length === 40 ? "sha1" : "sha256";
  return async (root: string, complete: boolean) => {
    const current = await inventory(root, limits);
    if (current.hardlinks !== undefined)
      refuse("the fresh-worktree contains unexpected hardlinked files");
    const present = new Set<string>();
    for (const entry of current.entries) {
      const saved = expected.get(entry.path);
      if (saved === undefined) refuse("unknown files appeared in the fresh-worktree staging area");
      present.add(entry.path);
      const absolute = NodePath.join(root, entry.path);
      await checkEntry(entry, saved, absolute, commonDirectory, algorithm, complete);
    }
    if (
      complete &&
      [...expected].some(([name, entry]) => entry.mode !== "160000" && !present.has(name))
    )
      refuse("the fresh-worktree is incomplete");
    return current;
  };
};

export const checkoutFreshFiles = async (root: string, head: string) => {
  await git(root, ["read-tree", "--reset", head]);
  const filterKeys = (await git(root, ["config", "--null", "--name-only", "--list"]))
    .toString("utf8")
    .split("\0");
  const filterNames = new Set(
    filterKeys.flatMap(
      (key) => /^filter\.(.*)\.(?:clean|smudge|process|required)$/u.exec(key)?.[1] ?? [],
    ),
  );
  const configuration = [...filterNames].flatMap((name) => [
    "-c",
    `filter.${name}.smudge=cat`,
    "-c",
    `filter.${name}.clean=cat`,
    "-c",
    `filter.${name}.process=`,
    "-c",
    `filter.${name}.required=false`,
  ]);
  await git(root, [
    "-c",
    "core.autocrlf=false",
    "-c",
    "submodule.recurse=false",
    ...configuration,
    "checkout-index",
    "--all",
    "--force",
  ]);
};
