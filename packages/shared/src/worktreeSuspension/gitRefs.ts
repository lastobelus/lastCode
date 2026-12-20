// oxlint-disable effecttsgo/node-builtin-import -- The Node-only suspension store owns native file operations.
import * as NodePath from "node:path";
import { promises as NodeFSP } from "../nativeFileSystem.ts";
import { git, gitText } from "./commands.ts";
import { syncDirectory, syncFile } from "./durability.ts";
import type { GitWorktreeSuspensionSnapshot, SnapshotRefs } from "./model.ts";
import { refuse } from "./model.ts";
import { exists, identity, noLinkedAncestors, sameIdentity, within } from "./paths.ts";

export const syncRefs = async (snapshot: GitWorktreeSuspensionSnapshot) => {
  const directories = new Set<string>();
  for (const ref of [
    snapshot.headRef,
    snapshot.indexRef,
    ...snapshot.gitRefs.map((item) => item.ref),
  ]) {
    await syncFile(NodePath.join(snapshot.commonDirectory, ref));
    let directory = NodePath.dirname(NodePath.join(snapshot.commonDirectory, ref));
    while (within(snapshot.commonDirectory, directory)) {
      directories.add(directory);
      if (directory === snapshot.commonDirectory) break;
      directory = NodePath.dirname(directory);
    }
  }
  for (const directory of [...directories].sort((a, b) => b.length - a.length))
    await syncDirectory(directory);
};

export const captureMetadataRefs = async (
  gitDirectory: string,
  commonDirectory: string,
  id: string,
) => {
  const candidates = new Map<string, boolean>();
  for (const name of ["ORIG_HEAD", "FETCH_HEAD", "logs/HEAD"]) {
    const filename = NodePath.join(gitDirectory, name);
    if (!(await exists(filename))) continue;
    const contents = await NodeFSP.readFile(filename, "utf8");
    for (const line of contents.split("\n").filter(Boolean)) {
      const ids = name === "logs/HEAD" ? line.split(" ").slice(0, 2) : [line.split(/\s/u)[0]];
      for (const object of ids) {
        if (object === undefined || !/^[a-f0-9]{40,64}$/u.test(object))
          refuse("private Git commit metadata is unsupported");
        if (/^0+$/u.test(object!)) continue;
        candidates.set(object!, (candidates.get(object!) ?? false) || name === "ORIG_HEAD");
        if (candidates.size > 4096)
          refuse("private Git history exceeds preservation limits", filename);
      }
    }
  }
  const autoMergePath = NodePath.join(gitDirectory, "AUTO_MERGE");
  let autoMergeTree: string | undefined;
  if (await exists(autoMergePath)) {
    const contents = await NodeFSP.readFile(autoMergePath, "utf8");
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})\n?$/u.test(contents))
      refuse("private Git AUTO_MERGE metadata is unsupported");
    autoMergeTree = contents.trim();
    if (candidates.has(autoMergeTree)) refuse("private Git metadata object types disagree");
    candidates.set(autoMergeTree, true);
  }
  if (candidates.size === 0) return [];
  const responses = (
    await git(
      commonDirectory,
      ["cat-file", "--batch-check"],
      undefined,
      [...candidates.keys()].join("\n") + "\n",
    )
  )
    .toString("utf8")
    .trim()
    .split("\n");
  const refs: Array<GitWorktreeSuspensionSnapshot["gitRefs"][number]> = [];
  for (const line of responses) {
    const [object, type] = line.split(" ");
    if (!candidates.has(object!)) refuse("private Git objects could not be verified");
    if (type === "missing" && !candidates.get(object!)) continue;
    if (object === autoMergeTree ? type !== "tree" : type !== "commit" && type !== "tag")
      refuse("private Git recovery objects are missing or unsupported");
    refs.push({
      ref: `refs/lastcode/suspension/${id}/metadata/${refs.length}`,
      object: object!,
      ...(object === autoMergeTree
        ? { type: "tree", source: "AUTO_MERGE" }
        : { type: type as "commit" | "tag" }),
    });
  }
  return refs;
};

export const releaseSnapshotRefs = async (id: string, saved: SnapshotRefs) => {
  if (
    saved.headRef !== `refs/lastcode/suspension/${id}/head` ||
    saved.indexRef !== `refs/lastcode/suspension/${id}/index`
  )
    refuse("the disposal refs do not match");
  for (const [index, ref] of saved.gitRefs.entries())
    if (
      ref.ref !== `refs/lastcode/suspension/${id}/metadata/${index}` ||
      !/^[a-f0-9]{40,64}$/u.test(ref.object)
    )
      refuse("the disposal metadata refs do not match");
  await noLinkedAncestors(saved.commonDirectory);
  if (!sameIdentity(identity(await NodeFSP.stat(saved.commonDirectory)), saved.commonIdentity))
    refuse("the disposal repository identity changed");
  const expected = new Map([
    [saved.headRef, saved.head],
    [saved.indexRef, saved.indexTree],
    ...saved.gitRefs.map((item) => [item.ref, item.object] as const),
  ]);
  const actual = await gitText(saved.commonDirectory, [
    "for-each-ref",
    "--format=%(refname) %(objectname)",
    `refs/lastcode/suspension/${id}/`,
  ]);
  const deletes: Array<string> = [];
  for (const line of actual.split("\n").filter(Boolean)) {
    const [ref, object] = line.split(" ");
    if (expected.get(ref!) !== object) refuse("the disposal ref changed");
    deletes.push(`delete ${ref} ${object}\n`);
  }
  if (deletes.length > 0)
    await git(saved.commonDirectory, ["update-ref", "--stdin"], undefined, deletes.join(""));
  const directories = new Set([saved.commonDirectory]);
  for (const ref of expected.keys()) {
    let directory = NodePath.dirname(NodePath.join(saved.commonDirectory, ref));
    while (within(saved.commonDirectory, directory)) {
      if (await exists(directory)) directories.add(directory);
      if (directory === saved.commonDirectory) break;
      directory = NodePath.dirname(directory);
    }
  }
  for (const directory of [...directories].sort((a, b) => b.length - a.length))
    await syncDirectory(directory);
};
