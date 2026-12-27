// oxlint-disable effecttsgo/node-builtin-import -- The Node-only suspension store owns native file operations.
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import { promises as NodeFSP } from "../nativeFileSystem.ts";
import { refuse } from "./model.ts";
import { exists, validRelativePath } from "./paths.ts";

// Extended index entries carry skip-worktree/intent-to-add state that write-tree loses.
export const checkIndex = (data: Buffer, objectHashBytes: number, indexPath: string) => {
  if (data.toString("ascii", 0, 4) !== "DIRC") refuse("the Git index is unsupported");
  const format = data.readUInt32BE(4);
  if (format !== 2 && format !== 3) refuse("this Git index format is unsupported", indexPath);
  const count = data.readUInt32BE(8);
  let cursor = 12;
  for (let index = 0; index < count; index += 1) {
    const start = cursor;
    const flagsAt = cursor + 40 + objectHashBytes;
    if (flagsAt + 2 > data.length) refuse("the Git index is incomplete");
    const flags = data.readUInt16BE(flagsAt);
    if ((flags & 0xf000) !== 0)
      refuse("conflicted or extended Git index entries are unsupported", indexPath);
    cursor = data.indexOf(0, flagsAt + 2);
    if (cursor < 0) refuse("the Git index is incomplete");
    cursor = start + Math.ceil((cursor + 1 - start) / 8) * 8;
  }
  while (cursor < data.length - objectHashBytes) {
    if (cursor + 8 > data.length - objectHashBytes) refuse("the Git index is incomplete");
    const extension = data.toString("ascii", cursor, cursor + 4);
    if (extension !== "TREE")
      refuse(`the Git index has unsupported extensions: ${extension}`, indexPath);
    cursor += 8 + data.readUInt32BE(cursor + 4);
  }
  if (cursor !== data.length - objectHashBytes) refuse("the Git index is incomplete");
  const expected = NodeCrypto.createHash(objectHashBytes === 20 ? "sha1" : "sha256")
    .update(data.subarray(0, cursor))
    .digest();
  if (!expected.equals(data.subarray(cursor))) refuse("the Git index checksum is invalid");
};

export const assertEmptyGitlinks = async (root: string, indexEntries: Buffer) => {
  for (let offset = 0; offset < indexEntries.length;) {
    const end = indexEntries.indexOf(0, offset);
    if (end < 0) refuse("the Git index is incomplete");
    const entry = indexEntries.subarray(offset, end);
    offset = end + 1;
    const mode = entry.subarray(0, 7).toString("ascii");
    if (mode === "040000 ") refuse("sparse index entries are unsupported");
    if (mode !== "160000 ") continue;
    const separator = entry.indexOf(9);
    if (separator < 0) refuse("the Git index is incomplete");
    const rawName = entry.subarray(separator + 1);
    const name = rawName.toString("utf8");
    const target = NodePath.join(root, name);
    if (!Buffer.from(name).equals(rawName))
      refuse(`a filename is not UTF-8 (name bytes: ${rawName.toString("hex")})`, target);
    validRelativePath(name, root);
    if (await exists(target)) {
      const stat = await NodeFSP.lstat(target);
      if (
        !stat.isDirectory() ||
        stat.isSymbolicLink() ||
        (await NodeFSP.readdir(target)).length !== 0
      )
        refuse("populated submodule paths are unsupported");
    }
  }
};
