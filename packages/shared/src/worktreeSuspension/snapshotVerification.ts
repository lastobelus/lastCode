// @effect-diagnostics nodeBuiltinImport:off -- The Node-only suspension store owns native file operations.
import { promises as NodeFSP } from "../nativeFileSystem.ts";
import { gitText } from "./commands.ts";
import { syncGitObjects } from "./durability.ts";
import type { GitPayload } from "./gitObjects.ts";
import { verifyGitObjects } from "./gitObjects.ts";
import type { WorktreeSuspensionSnapshot } from "./model.ts";
import { refuse } from "./model.ts";
import { identity, noLinkedAncestors, sameIdentity } from "./paths.ts";
import { privateDirectory } from "./privateDirectory.ts";
import type { SnapshotFiles } from "./snapshotFiles.ts";
import type { createSnapshotPayloads } from "./snapshotPayloads.ts";

export const createSnapshotVerification = (
  { limits, read, objectsPath }: SnapshotFiles,
  { verifyPayload }: Pick<ReturnType<typeof createSnapshotPayloads>, "verifyPayload">,
) => {
  const validateRepository = async (snapshot: WorktreeSuspensionSnapshot) => {
    if (snapshot.version === 4)
      return { objects: [], indexPayloads: new Map<string, GitPayload>() };
    await noLinkedAncestors(snapshot.commonDirectory);
    if (
      !sameIdentity(identity(await NodeFSP.stat(snapshot.commonDirectory)), snapshot.commonIdentity)
    )
      refuse("the original Git repository is unavailable");
    const refs = new Map([
      [snapshot.headRef, snapshot.head],
      [snapshot.indexRef, snapshot.indexTree],
      ...snapshot.gitRefs.map((ref) => [ref.ref, ref.object] as const),
    ]);
    const actual = (
      await gitText(snapshot.commonDirectory, [
        "for-each-ref",
        "--format=%(refname) %(objectname)",
        `refs/lastcode/suspension/${snapshot.id}/`,
      ])
    ).split("\n");
    if (
      actual.length !== refs.size ||
      actual.some((line) => {
        const [name, object] = line.split(" ");
        return refs.get(name!) !== object;
      })
    )
      refuse("the recovery refs no longer match");
    return verifyGitObjects(snapshot, limits);
  };

  const verify = async (id: string, input: { readonly durable?: boolean } = {}) => {
    const snapshot = await read(id);
    await privateDirectory(objectsPath(id));
    const gitObjects = await validateRepository(snapshot);
    if (input.durable && snapshot.version !== 4)
      await syncGitObjects(snapshot.commonDirectory, gitObjects.objects, limits);
    for (const entry of snapshot.entries)
      if (entry.kind === "file")
        await verifyPayload(snapshot, entry, undefined, false, gitObjects.indexPayloads);
    if (snapshot.version !== 4)
      for (const entry of snapshot.gitFiles)
        if (entry.kind === "file") await verifyPayload(snapshot, entry);
    return snapshot;
  };
  return { validateRepository, verify };
};
