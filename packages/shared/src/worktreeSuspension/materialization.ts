// oxlint-disable effecttsgo/node-builtin-import -- The Node-only suspension store owns native file operations.
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";
import { promises as NodeFSP } from "../nativeFileSystem.ts";
import { git, gitText } from "./commands.ts";
import { durabilityBatch, syncDirectory, syncFile } from "./durability.ts";
import { gitIdentity, supportedGitFile } from "./gitIdentity.ts";
import type { GitPayload } from "./gitObjects.ts";
import { checkIndex } from "./gitIndex.ts";
import { inventory } from "./inventory.ts";
import type {
  FileIdentity,
  SuspensionEntry,
  GitWorktreeSuspensionSnapshot,
  WorktreeSuspensionSnapshot,
} from "./model.ts";
import { refuse } from "./model.ts";
import { exists, identity, noLinkedAncestors, sameIdentity } from "./paths.ts";
import { restoreFilesystemMetadata, verifyPartialContents } from "./restoreContents.ts";
import type { SnapshotFiles } from "./snapshotFiles.ts";
import type { createSnapshotPayloads } from "./snapshotPayloads.ts";
import type { createSnapshotVerification } from "./snapshotVerification.ts";
import type { createSourceComparison } from "./sourceComparison.ts";

const verifyPartialIndex = async (
  snapshot: GitWorktreeSuspensionSnapshot,
  destination: string,
  indexPath: string,
  snapshotDirectory: SnapshotFiles["snapshotDirectory"],
) => {
  const index = await NodeFSP.readFile(indexPath);
  checkIndex(index, snapshot.head.length === 40 ? 20 : 32, indexPath);
  const temporary = NodePath.join(
    snapshotDirectory(snapshot.id),
    `index-${NodeCrypto.randomUUID()}`,
  );
  await NodeFSP.writeFile(temporary, index, { flag: "wx", mode: 0o600 });
  try {
    if (
      (await gitText(destination, ["write-tree"], { GIT_INDEX_FILE: temporary })) !==
      snapshot.indexTree
    )
      refuse("the partial restore staging area changed");
  } finally {
    await NodeFSP.unlink(temporary);
  }
};

const restoreGitIndex = async (
  snapshot: GitWorktreeSuspensionSnapshot,
  destination: string,
  resume: boolean,
  snapshotDirectory: SnapshotFiles["snapshotDirectory"],
) => {
  const gitDirectory = (await gitIdentity(destination)).gitDirectory;
  const indexPath = NodePath.join(gitDirectory, "index");
  if (resume && (await exists(indexPath)))
    await verifyPartialIndex(snapshot, destination, indexPath, snapshotDirectory);
  await git(destination, ["read-tree", snapshot.indexTree]);
  return gitDirectory;
};

const restoreHardlink = async (absolute: string, target: string, existing: boolean) => {
  let linked = false;
  if (existing) {
    const [aliasStat, targetStat] = await Promise.all([
      NodeFSP.lstat(absolute),
      NodeFSP.lstat(target),
    ]);
    linked = sameIdentity(identity(aliasStat), identity(targetStat));
    if (!linked) await NodeFSP.unlink(absolute);
  }
  if (!linked) await NodeFSP.link(target, absolute);
};

export const createMaterializer = (
  {
    verifyPayload,
    savedPrefix,
  }: Pick<ReturnType<typeof createSnapshotPayloads>, "verifyPayload" | "savedPrefix">,
  { validateRepository }: Pick<ReturnType<typeof createSnapshotVerification>, "validateRepository">,
  { limits, snapshotDirectory, freeSpace }: SnapshotFiles,
  { compare }: Pick<ReturnType<typeof createSourceComparison>, "compare">,
) => {
  const materializeGitFiles = async (
    snapshot: GitWorktreeSuspensionSnapshot,
    gitDirectory: string,
    durable = true,
  ) => {
    for (const name of new Set([
      "ORIG_HEAD",
      "FETCH_HEAD",
      "COMMIT_EDITMSG",
      "AUTO_MERGE",
      "MERGE_RR",
      "t3-dependency-activity.json",
      "logs/HEAD",
      ...snapshot.gitFiles.filter((entry) => entry.kind === "file").map((entry) => entry.path),
    ])) {
      const filename = NodePath.join(gitDirectory, name);
      if (!(await exists(filename))) continue;
      const stat = await NodeFSP.lstat(filename);
      if (!stat.isFile() || stat.nlink !== 1) refuse("private Git restore metadata is redirected");
      await NodeFSP.unlink(filename);
    }
    for (const name of ["logs", "refs"]) {
      const directory = NodePath.join(gitDirectory, name);
      if (await exists(directory)) await NodeFSP.rmdir(directory);
    }
    for (const entry of snapshot.gitFiles) {
      if (!supportedGitFile(entry.path) || entry.kind === "symlink")
        refuse("the private Git restore manifest is invalid");
      const target = NodePath.join(gitDirectory, entry.path);
      if (entry.kind === "directory") await NodeFSP.mkdir(target, { mode: 0o700 });
      else if (entry.kind === "file") await verifyPayload(snapshot, entry, target, !durable);
    }
    for (let offset = snapshot.gitFiles.length - 1; offset >= 0; offset -= 1) {
      const entry = snapshot.gitFiles[offset]!;
      if (entry.kind !== "directory") continue;
      await NodeFSP.chmod(NodePath.join(gitDirectory, entry.path), entry.mode);
      if (durable) await syncDirectory(NodePath.join(gitDirectory, entry.path));
    }
    if (durable) await syncDirectory(gitDirectory);
  };

  const restoreEntry = async ({
    snapshot,
    entry,
    absolute,
    existing,
    destination,
    hardlinks,
    indexPayloads,
  }: {
    snapshot: WorktreeSuspensionSnapshot;
    entry: SuspensionEntry;
    absolute: string;
    existing: SuspensionEntry | undefined;
    destination: string;
    hardlinks: ReadonlyMap<string, string>;
    indexPayloads: ReadonlyMap<string, GitPayload>;
  }) => {
    if (entry.kind === "directory") {
      if (existing === undefined) await NodeFSP.mkdir(absolute, { mode: 0o700 });
      else await NodeFSP.chmod(absolute, 0o700);
    } else if (entry.kind === "symlink") {
      if (existing === undefined) await NodeFSP.symlink(entry.target, absolute);
    } else if (hardlinks.has(entry.path)) {
      const target = NodePath.join(destination, hardlinks.get(entry.path)!);
      await restoreHardlink(absolute, target, existing !== undefined);
    } else if (
      existing?.kind !== "file" ||
      existing.hash !== entry.hash ||
      existing.size !== entry.size
    ) {
      if (existing !== undefined) await NodeFSP.unlink(absolute);
      await verifyPayload(snapshot, entry, absolute, true, indexPayloads);
    }
    if (entry.kind === "symlink")
      await NodeFSP.lchown(absolute, snapshot.rootUid, snapshot.rootGid);
    else {
      await NodeFSP.chown(absolute, snapshot.rootUid, snapshot.rootGid);
      await NodeFSP.chmod(absolute, entry.kind === "directory" ? 0o700 : entry.mode);
    }
  };

  const populate = async (
    snapshot: WorktreeSuspensionSnapshot,
    destination: string,
    resume: boolean,
    durableRestore = true,
  ) => {
    const { indexPayloads } = await validateRepository(snapshot);
    const present = resume
      ? await inventory(
          destination,
          limits,
          undefined,
          undefined,
          undefined,
          snapshot.version === 4,
        )
      : undefined;
    const { actual, expected, hardlinks } = await verifyPartialContents(
      snapshot,
      destination,
      present,
      indexPayloads,
      savedPrefix,
    );
    const gitDirectory =
      snapshot.version === 4
        ? undefined
        : await restoreGitIndex(snapshot, destination, resume, snapshotDirectory);
    await NodeFSP.chown(destination, snapshot.rootUid, snapshot.rootGid);
    const durable = durabilityBatch();
    try {
      for (const entry of snapshot.entries) {
        const absolute = NodePath.join(destination, entry.path);
        const existing = actual.get(entry.path);
        await restoreEntry({
          snapshot,
          entry,
          absolute,
          existing,
          destination,
          hardlinks,
          indexPayloads,
        });
        if (durableRestore && entry.kind === "file") await durable.add(() => syncFile(absolute));
      }
    } finally {
      await durable.drain();
    }
    await restoreFilesystemMetadata(snapshot, destination, expected, durableRestore);
    for (let offset = snapshot.entries.length - 1; offset >= 0; offset -= 1) {
      const entry = snapshot.entries[offset]!;
      if (entry.kind !== "directory") continue;
      await NodeFSP.chmod(NodePath.join(destination, entry.path), entry.mode);
      if (durableRestore) await syncDirectory(NodePath.join(destination, entry.path));
    }
    await NodeFSP.chmod(destination, snapshot.rootMode);
    if (snapshot.version !== 4) {
      await materializeGitFiles(snapshot, gitDirectory!, durableRestore);
      if (durableRestore) {
        await syncFile(NodePath.join(gitDirectory!, "index"));
        await syncFile(NodePath.join(gitDirectory!, "HEAD"));
        await syncFile(NodePath.join(destination, ".git"));
        await syncDirectory(gitDirectory!);
        await syncDirectory(NodePath.dirname(gitDirectory!));
        await syncDirectory(snapshot.commonDirectory);
      }
    }
    if (durableRestore) {
      await syncDirectory(destination);
      await syncDirectory(NodePath.dirname(destination));
    }
    await compare(snapshot, destination, false);
  };

  const materialize = async (
    snapshot: WorktreeSuspensionSnapshot,
    destination: string,
    onCreated?: (root: FileIdentity, gitDirectory?: string) => Promise<void>,
    durableRestore = true,
  ) => {
    if (await exists(destination)) refuse("the restore destination is occupied");
    await noLinkedAncestors(NodePath.dirname(destination));
    await freeSpace(
      NodePath.dirname(destination),
      snapshot.rawBytes + 64 * 1024 * 1024,
      snapshot.entries.length + (snapshot.version === 4 ? 0 : snapshot.gitFiles.length),
    );
    if (snapshot.version === 4) {
      await NodeFSP.mkdir(destination, { mode: 0o700 });
      if (durableRestore) {
        await syncDirectory(destination);
        await syncDirectory(NodePath.dirname(destination));
      }
      await onCreated?.(identity(await NodeFSP.lstat(destination)));
      await populate(snapshot, destination, false, durableRestore);
      return;
    }
    await git(snapshot.commonDirectory, [
      "worktree",
      "add",
      "--no-checkout",
      "--detach",
      "--",
      destination,
      snapshot.head,
    ]);
    if (durableRestore) {
      await syncFile(NodePath.join(destination, ".git"));
      await syncDirectory(destination);
      await syncDirectory(NodePath.dirname(destination));
    }
    const created = await gitIdentity(destination);
    await onCreated?.(identity(await NodeFSP.lstat(destination)), created.gitDirectory);
    await populate(snapshot, destination, false, durableRestore);
  };
  return { materializeGitFiles, populate, materialize };
};
