// oxlint-disable effecttsgo/node-builtin-import -- The Node-only suspension store owns native file operations.
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";
import * as NodeStream from "node:stream";
import * as NodeStreamPromises from "node:stream/promises";
import * as NodeZlib from "node:zlib";
import { fs as NodeFS, promises as NodeFSP } from "../nativeFileSystem.ts";
import { syncFile } from "./durability.ts";
import type { GitPayload } from "./gitObjects.ts";
import { matchingGitPayload } from "./gitObjects.ts";
import type { SuspensionEntry, WorktreeSuspensionSnapshot } from "./model.ts";
import { WorktreeSuspensionError, refuse } from "./model.ts";
import { exists, version } from "./paths.ts";
import type { SnapshotFiles } from "./snapshotFiles.ts";

export const createSnapshotPayloads = ({ objectsPath, limits }: SnapshotFiles) => {
  const verifyPayload = async (
    snapshot: WorktreeSuspensionSnapshot,
    entry: Extract<SuspensionEntry, { kind: "file" }>,
    output?: string,
    deferSync = false,
    gitPayloads?: ReadonlyMap<string, GitPayload>,
  ) => {
    const payload = NodePath.join(objectsPath(snapshot.id), `${entry.hash}.gz`);
    const file = await NodeFSP.open(
      payload,
      NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW,
    ).catch(async (error: NodeJS.ErrnoException) => {
      const gitPayload =
        error.code === "ENOENT" ? matchingGitPayload(entry, gitPayloads) : undefined;
      if (gitPayload === undefined) throw error;
      if (output !== undefined) {
        await NodeFSP.writeFile(output, gitPayload.bytes, { flag: "wx", mode: 0o600 });
        await NodeFSP.chmod(output, entry.mode);
        if (!deferSync) await syncFile(output);
      }
      return undefined;
    });
    if (file === undefined) return;
    let count = 0;
    const hash = NodeCrypto.createHash("sha256");
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > limits.maxFileBytes + 1024 * 1024)
        refuse("the saved payload is invalid");
      const meter = new NodeStream.Transform({
        transform(chunk: Buffer, _encoding, callback) {
          count += chunk.length;
          if (count > entry.size || count > limits.maxFileBytes)
            callback(new WorktreeSuspensionError("the saved payload exceeds its manifest"));
          else {
            hash.update(chunk);
            callback(null, chunk);
          }
        },
      });
      if (output === undefined) {
        await NodeStreamPromises.pipeline(
          file.createReadStream({ autoClose: false }),
          NodeZlib.createGunzip(),
          meter,
          new NodeStream.Transform({
            transform(_chunk, _encoding, callback) {
              callback();
            },
          }),
        );
      } else {
        await NodeStreamPromises.pipeline(
          file.createReadStream({ autoClose: false }),
          NodeZlib.createGunzip(),
          meter,
          NodeFS.createWriteStream(output, { flags: "wx", mode: 0o600 }),
        );
        await NodeFSP.chmod(output, entry.mode);
        if (!deferSync) await syncFile(output);
      }
      if (count !== entry.size || hash.digest("hex") !== entry.hash)
        refuse("the saved payload does not match its manifest");
    } finally {
      await file.close();
    }
  };

  const savedPrefix = async (
    snapshot: WorktreeSuspensionSnapshot,
    entry: Extract<SuspensionEntry, { kind: "file" }>,
    filename: string,
    current: Extract<SuspensionEntry, { kind: "file" }>,
    gitPayloads: ReadonlyMap<string, GitPayload>,
  ) => {
    if (current.size > entry.size) refuse("the partial restore contains unknown file contents");
    const file = await NodeFSP.open(
      filename,
      NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW,
    );
    const before = await file.stat();
    const hash = NodeCrypto.createHash("sha256");
    let count = 0;
    try {
      const payload = NodePath.join(objectsPath(snapshot.id), `${entry.hash}.gz`);
      const gitPayload = !(await exists(payload))
        ? matchingGitPayload(entry, gitPayloads)
        : undefined;
      const comparePrefix = new NodeStream.Writable({
        write(chunk: Buffer, _encoding, callback) {
          const length = Math.min(chunk.length, current.size - count);
          if (length <= 0) {
            callback();
            return;
          }
          const actual = Buffer.alloc(length);
          file.read(actual, 0, length, count).then(({ bytesRead }) => {
            if (bytesRead !== length || !actual.equals(chunk.subarray(0, length))) {
              callback(
                new WorktreeSuspensionError("the partial restore contains unknown file contents"),
              );
            } else {
              hash.update(actual);
              count += length;
              callback();
            }
          }, callback);
        },
      });
      if (gitPayload === undefined)
        await NodeStreamPromises.pipeline(
          NodeFS.createReadStream(payload),
          NodeZlib.createGunzip(),
          comparePrefix,
        );
      else
        await NodeStreamPromises.pipeline(
          NodeStream.Readable.from([gitPayload.bytes]),
          comparePrefix,
        );
      if (
        count !== current.size ||
        hash.digest("hex") !== current.hash ||
        version(before) !== version(await file.stat()) ||
        version(before) !== version(await NodeFSP.lstat(filename))
      )
        refuse("the partial restore changed during recovery");
    } finally {
      await file.close();
    }
  };
  return { verifyPayload, savedPrefix };
};
