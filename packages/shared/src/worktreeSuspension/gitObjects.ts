// oxlint-disable effecttsgo/node-builtin-import -- The Node-only suspension store owns native file operations.
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeStreamPromises from "node:stream/promises";
import * as NodeStream from "node:stream";
import { git, gitArguments, gitEnvironment, gitText } from "./commands.ts";
import type {
  GitWorktreeSuspensionSnapshot,
  SuspensionEntry,
  WorktreeSuspensionLimits,
} from "./model.ts";
import { WorktreeSuspensionError, refuse } from "./model.ts";
import { validRelativePath } from "./paths.ts";

export interface GitPayload {
  readonly hash: string;
  readonly bytes: Buffer;
}

export const matchingGitPayload = (
  entry: Extract<SuspensionEntry, { kind: "file" }>,
  payloads?: ReadonlyMap<string, GitPayload>,
) => {
  const payload = payloads?.get(entry.path);
  return payload?.hash === entry.hash && payload.bytes.length === entry.size ? payload : undefined;
};

type FileEntry = Extract<SuspensionEntry, { kind: "file" }>;
type GitObjectSnapshot = Pick<
  GitWorktreeSuspensionSnapshot,
  "commonDirectory" | "sourcePath" | "head" | "indexTree" | "gitRefs" | "entries"
>;

const parseTreeRecord = (record: Buffer, sourcePath: string) => {
  const separator = record.indexOf(9);
  if (separator < 0) refuse("the staged tree contains unsupported entries", sourcePath);
  const rawName = record.subarray(separator + 1);
  const name = rawName.toString("utf8");
  const absolute = NodePath.join(sourcePath, name);
  if (!Buffer.from(name).equals(rawName))
    refuse(`a filename is not UTF-8 (name bytes: ${rawName.toString("hex")})`, absolute);
  validRelativePath(name, sourcePath);
  const match = /^(\d+) (blob|tree|commit) ([a-f0-9]+) +([\d-]+)$/u.exec(
    record.subarray(0, separator).toString("ascii"),
  );
  if (match === null) refuse("the staged tree contains unsupported entries", absolute);
  const size = match[4] === "-" ? 0 : Number(match[4]);

  return { absolute, name, size, mode: match[1]!, type: match[2]!, oid: match[3]! };
};

const collectTreeObjects = (
  listing: Buffer,
  sourcePath: string,
  isIndex: boolean,
  limits: WorktreeSuspensionLimits,
  objects: Map<string, string>,
  expectedFiles: ReadonlyMap<string, FileEntry>,
  indexBlobs: Map<string, FileEntry[]>,
) => {
  let stagedBytes = 0;
  let entryCount = 0;
  for (let offset = 0; offset < listing.length;) {
    const end = listing.indexOf(0, offset);
    if (end < 0) refuse("the staged tree contains unsupported entries", sourcePath);
    const record = listing.subarray(offset, end);
    offset = end + 1;
    const { absolute, name, size, mode, type, oid } = parseTreeRecord(record, sourcePath);
    stagedBytes += size;
    entryCount += 1;
    if (
      size > limits.maxFileBytes ||
      stagedBytes > limits.maxBytes ||
      entryCount > limits.maxEntries
    )
      refuse("the staging area exceeds preservation limits", absolute);
    if (type === "commit") {
      if (mode !== "160000") refuse("the staged tree contains unsupported entries", absolute);
      continue;
    }
    objects.set(oid, type);
    const expected = expectedFiles.get(name);
    if (!isIndex || type !== "blob" || expected?.size !== size) continue;
    const entries = indexBlobs.get(oid) ?? [];
    entries.push(expected);
    indexBlobs.set(oid, entries);
  }
};

const parseObjectHeader = (line: string, expected: readonly [string, string] | undefined) => {
  if (expected === undefined) refuse("Git objects are missing or corrupt");
  const [oid, type, rawSize] = line.split(" ");
  const size = Number(rawSize);
  if (oid !== expected[0] || type !== expected[1] || !Number.isSafeInteger(size) || size < 0)
    refuse("Git objects are missing or corrupt");
  return { oid: expected[0], type: expected[1], size };
};

const readObjectBatch = async (
  stdout: NodeStream.Readable,
  snapshot: GitObjectSnapshot,
  limits: WorktreeSuspensionLimits,
  requests: ReadonlyArray<readonly [string, string]>,
  indexBlobs: ReadonlyMap<string, ReadonlyArray<FileEntry>>,
) => {
  let request = 0;
  let header = Buffer.alloc(0);
  const indexPayloads = new Map<string, GitPayload>();
  let retainedBytes = 0;
  let current:
    | {
        remaining: number;
        hash: ReturnType<typeof NodeCrypto.createHash>;
        oid: string;
        chunks?: Array<Buffer>;
        size: number;
      }
    | undefined;
  let newline = false;
  let totalBytes = 0;
  const finishObject = () => {
    if (current === undefined) refuse("Git object verification was incomplete");
    if (current.hash.digest("hex") !== current.oid) refuse("a pinned Git object is corrupt");
    if (current.chunks !== undefined) {
      const bytes = Buffer.concat(current.chunks, current.size);
      const hash = NodeCrypto.createHash("sha256").update(bytes).digest("hex");
      const matching = indexBlobs.get(current.oid)!.filter((entry) => entry.hash === hash);
      if (matching.length > 0) {
        retainedBytes += bytes.length;
        for (const entry of matching) indexPayloads.set(entry.path, { hash, bytes });
      }
    }
    current = undefined;
    request += 1;
    newline = true;
  };
  const startObject = (line: string) => {
    const { oid, type, size } = parseObjectHeader(line, requests[request]);
    totalBytes += size;
    if (size > limits.maxFileBytes || totalBytes > limits.maxBytes * 2 + 64 * 1024 * 1024)
      refuse(
        `Git object ${oid} exceeds preservation limits`,
        NodePath.join(snapshot.commonDirectory, "objects"),
      );
    const hash = NodeCrypto.createHash(oid.length === 40 ? "sha1" : "sha256");
    hash.update(`${type} ${size}\0`);
    const retain = type === "blob" && indexBlobs.has(oid);
    if (retain && retainedBytes + size > limits.maxBytes)
      refuse(
        "the Git-backed payloads exceed preservation limits",
        NodePath.join(snapshot.sourcePath, indexBlobs.get(oid)![0]!.path),
      );
    return { remaining: size, hash, oid, size, ...(retain ? { chunks: [] as Buffer[] } : {}) };
  };
  for await (const raw of stdout) {
    const chunk = raw as Buffer;
    let offset = 0;
    while (offset < chunk.length) {
      if (current !== undefined) {
        const length = Math.min(current.remaining, chunk.length - offset);
        current.hash.update(chunk.subarray(offset, offset + length));
        current.chunks?.push(Buffer.from(chunk.subarray(offset, offset + length)));
        current.remaining -= length;
        offset += length;
        if (current.remaining === 0) {
          finishObject();
        }
        continue;
      }
      if (newline) {
        if (chunk[offset] !== 10) refuse("Git object verification was incomplete");
        offset += 1;
        newline = false;
        continue;
      }
      const end = chunk.indexOf(10, offset);
      if (end === -1) {
        header = Buffer.concat([header, chunk.subarray(offset)]);
        if (header.length > 256) refuse("Git object verification was incomplete");
        break;
      }
      const line = Buffer.concat([header, chunk.subarray(offset, end)]).toString("ascii");
      header = Buffer.alloc(0);
      offset = end + 1;
      current = startObject(line);
      if (current.remaining === 0) {
        finishObject();
      }
    }
  }
  if (request !== requests.length || current !== undefined || newline || header.length !== 0)
    refuse("Git object verification was incomplete");
  return indexPayloads;
};

const verifyObjectBatch = async (
  snapshot: GitObjectSnapshot,
  limits: WorktreeSuspensionLimits,
  requests: ReadonlyArray<readonly [string, string]>,
  indexBlobs: ReadonlyMap<string, ReadonlyArray<FileEntry>>,
) => {
  const child = NodeChildProcess.spawn("git", gitArguments(["cat-file", "--batch"]), {
    cwd: snapshot.commonDirectory,
    env: gitEnvironment(),
    stdio: ["pipe", "pipe", "ignore"],
  });
  const completed = new Promise<void>((resolve, reject) => {
    child.once("error", () =>
      reject(new WorktreeSuspensionError("Git objects could not be verified")),
    );
    child.once("close", (code) =>
      code === 0
        ? resolve()
        : reject(new WorktreeSuspensionError("Git objects are missing or corrupt")),
    );
  });
  try {
    const [, payloads] = await Promise.all([
      NodeStreamPromises.pipeline(
        NodeStream.Readable.from(requests.map(([oid]) => `${oid}\n`)),
        child.stdin,
      ),
      readObjectBatch(child.stdout, snapshot, limits, requests, indexBlobs),
      completed,
    ]);
    return payloads;
  } finally {
    if (child.exitCode === null) child.kill();
    await completed.catch(() => undefined);
  }
};

export const verifyGitObjects = async (
  snapshot: GitObjectSnapshot,
  limits: WorktreeSuspensionLimits,
) => {
  const headTree = await gitText(snapshot.commonDirectory, [
    "rev-parse",
    `${snapshot.head}^{tree}`,
  ]);
  const objects = new Map<string, string>([
    [snapshot.head, "commit"],
    [snapshot.indexTree, "tree"],
    [headTree, "tree"],
  ]);
  for (const ref of snapshot.gitRefs) objects.set(ref.object, ref.type);
  const expectedFiles = new Map(
    snapshot.entries.flatMap((entry) =>
      entry.kind === "file" ? [[entry.path, entry] as const] : [],
    ),
  );
  const indexBlobs = new Map<string, Array<FileEntry>>();
  for (const tree of new Set([
    snapshot.indexTree,
    headTree,
    ...snapshot.gitRefs.filter((ref) => ref.type === "tree").map((ref) => ref.object),
  ])) {
    const listing = await git(snapshot.commonDirectory, [
      "ls-tree",
      "-r",
      "-t",
      "-z",
      "--long",
      tree,
    ]);
    collectTreeObjects(
      listing,
      snapshot.sourcePath,
      tree === snapshot.indexTree,
      limits,
      objects,
      expectedFiles,
      indexBlobs,
    );
  }
  const indexPayloads = await verifyObjectBatch(snapshot, limits, [...objects], indexBlobs);
  return { objects: [...objects.keys()], indexPayloads };
};
