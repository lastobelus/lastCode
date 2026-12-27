// oxlint-disable effecttsgo/node-builtin-import -- The Node-only suspension store owns native file operations.
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";
import * as NodeStreamPromises from "node:stream/promises";
import * as NodeZlib from "node:zlib";
import { fs as NodeFS, promises as NodeFSP } from "../nativeFileSystem.ts";
import { type durabilityBatch, syncFile } from "./durability.ts";
import type { GitPayload } from "./gitObjects.ts";
import { WorktreeSuspensionError, refuse, type WorktreeSuspensionLimits } from "./model.ts";
import { type FileStat, exists, version } from "./paths.ts";

export const captureFile = async ({
  absolute,
  before,
  objects,
  gitPayload,
  limits,
  durable,
}: {
  absolute: string;
  before: FileStat;
  objects: string | undefined;
  gitPayload: GitPayload | undefined;
  limits: WorktreeSuspensionLimits;
  durable: ReturnType<typeof durabilityBatch>;
}) => {
  const handle = await NodeFSP.open(
    absolute,
    NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW,
  );
  const temporary =
    objects === undefined || gitPayload?.bytes.length === before.size
      ? undefined
      : NodePath.join(objects, `${NodeCrypto.randomUUID()}.tmp`);
  const hash = NodeCrypto.createHash("sha256");
  let readBytes = 0;
  try {
    if (version(await handle.stat()) !== version(before)) refuse("a file changed during capture");
    const hasher = new NodeStream.Transform({
      transform(chunk: Buffer, _encoding, callback) {
        readBytes += chunk.length;
        if (readBytes > limits.maxFileBytes || readBytes > before.size) {
          callback(new WorktreeSuspensionError("a file changed during capture"));
        } else {
          hash.update(chunk);
          callback(null, chunk);
        }
      },
    });
    const input = handle.createReadStream({ autoClose: false });
    if (temporary === undefined) {
      await NodeStreamPromises.pipeline(
        input,
        hasher,
        new NodeStream.Transform({
          transform(_chunk, _encoding, callback) {
            callback();
          },
        }),
      );
    } else {
      await NodeStreamPromises.pipeline(
        input,
        hasher,
        NodeZlib.createGzip(),
        NodeFS.createWriteStream(temporary, { flags: "wx", mode: 0o600 }),
      );
    }
    if (version(await handle.stat()) !== version(before) || readBytes !== before.size) {
      refuse("a file changed during capture");
    }
  } finally {
    await handle.close();
  }
  const digest = hash.digest("hex");
  if (objects !== undefined && temporary === undefined && gitPayload?.hash !== digest)
    refuse("a Git-backed file changed during capture");
  if (temporary !== undefined) {
    await durable.add(async () => {
      await syncFile(temporary);
      const payload = NodePath.join(objects!, `${digest}.gz`);
      if (await exists(payload)) await NodeFSP.unlink(temporary);
      else await NodeFSP.rename(temporary, payload);
    });
  }
  return digest;
};
