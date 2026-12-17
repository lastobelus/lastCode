// oxlint-disable effecttsgo/node-builtin-import -- The Node-only suspension store owns native file operations.
import * as NodePath from "node:path";
import { promises as NodeFSP } from "../nativeFileSystem.ts";
import { atomicJson, syncDirectory } from "./durability.ts";
import { inspectScratchSource } from "./gitIdentity.ts";
import { inventory } from "./inventory.ts";
import type { FileIdentity, WorktreeSuspensionLimits } from "./model.ts";
import { refuse } from "./model.ts";
import { exists, identity, noLinkedAncestors, sameIdentity, validId, within } from "./paths.ts";
import { privateDirectory, readPrivateJson, verifyPrivateDirectory } from "./privateDirectory.ts";
import type { SnapshotFiles } from "./snapshotFiles.ts";

const checkEmptyScratch = async (
  root: string,
  limits: WorktreeSuspensionLimits,
  checkoutIdentity?: FileIdentity,
) => {
  await inspectScratchSource(root);
  const current = await inventory(root, limits, undefined, undefined, undefined, true);
  if (
    current.entries.length !== 0 ||
    current.attributes !== undefined ||
    current.hiddenPaths !== undefined ||
    current.rootMode !== 0o700
  )
    refuse("the fresh scratch folder contains unknown contents or metadata");
  if (checkoutIdentity !== undefined && !sameIdentity(current.rootIdentity, checkoutIdentity))
    refuse("the fresh scratch identity changed");
  return current.rootIdentity;
};

export const createFreshScratchWorkspace = ({
  initialize,
  snapshotDirectory,
  storeRoot,
  limits,
  freeSpace,
}: SnapshotFiles) => {
  const createFreshScratch = async (input: {
    readonly operationId: string;
    readonly destinationPath: string;
  }) => {
    await initialize();
    const operationId = validId(input.operationId);
    const directory = snapshotDirectory(`fresh-${operationId}`);
    await privateDirectory(directory);
    const filename = NodePath.join(directory, "fresh.json");
    const destination = NodePath.resolve(input.destinationPath);
    if (within(storeRoot, destination) || within(destination, storeRoot))
      refuse("the fresh scratch destination overlaps the private store");
    await noLinkedAncestors(NodePath.dirname(destination));
    const container = NodePath.join(
      NodePath.dirname(destination),
      `.suspension-fresh-${operationId}`,
    );
    const checkout = NodePath.join(container, "checkout");
    type FreshScratchJournal = {
      version: 2;
      kind: "scratch";
      operationId: string;
      destination: string;
      containerIdentity?: FileIdentity;
      checkoutIdentity?: FileIdentity;
      published?: boolean;
    };
    let journal: FreshScratchJournal;
    if (await exists(filename)) {
      journal = await readPrivateJson(
        filename,
        64 * 1024,
        "the fresh scratch journal is invalid",
        (value) => value as FreshScratchJournal,
      );
      if (
        journal.version !== 2 ||
        journal.kind !== "scratch" ||
        journal.operationId !== operationId ||
        journal.destination !== destination
      )
        refuse("the fresh scratch authority changed");
    } else {
      if ((await exists(destination)) || (await exists(container)))
        refuse("the fresh scratch destination is occupied");
      journal = { version: 2, kind: "scratch", operationId, destination };
      await atomicJson(filename, journal);
    }
    if (await exists(container)) {
      await verifyPrivateDirectory(container);
      if (
        journal.containerIdentity !== undefined &&
        !sameIdentity(identity(await NodeFSP.lstat(container)), journal.containerIdentity)
      )
        refuse("the fresh scratch staging area changed");
      if (
        journal.containerIdentity === undefined &&
        (await NodeFSP.readdir(container)).length !== 0
      )
        refuse("the fresh scratch staging area has no ownership proof");
    }
    if (await exists(destination)) {
      if (journal.checkoutIdentity === undefined || (await exists(checkout)))
        refuse("the fresh scratch destination is occupied");
      await checkEmptyScratch(destination, limits, journal.checkoutIdentity);
    } else {
      if (!(await exists(container))) await privateDirectory(container);
      journal = { ...journal, containerIdentity: identity(await NodeFSP.lstat(container)) };
      await atomicJson(filename, journal);
      await freeSpace(NodePath.dirname(destination), 0, 1);
      if (!(await exists(checkout))) await NodeFSP.mkdir(checkout, { mode: 0o700 });
      const checkoutIdentity = await checkEmptyScratch(checkout, limits, journal.checkoutIdentity);
      journal = { ...journal, checkoutIdentity };
      await syncDirectory(checkout);
      await syncDirectory(container);
      await atomicJson(filename, journal);
      if ((await NodeFSP.lstat(NodePath.dirname(destination))).dev !== checkoutIdentity.dev)
        refuse("publication requires the same filesystem");
      if (await exists(destination)) refuse("the fresh scratch destination became occupied");
      await NodeFSP.rename(checkout, destination);
      await syncDirectory(container);
      await syncDirectory(NodePath.dirname(destination));
      await checkEmptyScratch(destination, limits, journal.checkoutIdentity);
    }
    if (await exists(container)) {
      await NodeFSP.rmdir(container);
      await syncDirectory(NodePath.dirname(destination));
    }
    journal = { ...journal, published: true };
    await atomicJson(filename, journal);
    return { path: destination, head: null, branch: null };
  };
  return { createFreshScratch };
};
