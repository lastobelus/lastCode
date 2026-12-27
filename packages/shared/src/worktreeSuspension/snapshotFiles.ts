// oxlint-disable effecttsgo/node-builtin-import -- The Node-only suspension store owns native file operations.
import * as NodePath from "node:path";
import { promises as NodeFSP } from "../nativeFileSystem.ts";
import { atomicJson } from "./durability.ts";
import { assertSnapshot } from "./manifest.ts";
import type {
  WorktreeSuspensionJournal,
  WorktreeSuspensionLimits,
  WorktreeSuspensionPhase,
  WorktreeSuspensionStoreOptions,
  WorktreeSuspensionSnapshot,
} from "./model.ts";
import { refuse } from "./model.ts";
import { exists, identity, noLinkedAncestors, sameIdentity, validId } from "./paths.ts";
import { privateDirectory, readPrivateJson, verifyPrivateDirectory } from "./privateDirectory.ts";

const DEFAULT_WORKTREE_SUSPENSION_LIMITS = {
  maxEntries: 100_000,
  maxBytes: 512 * 1024 * 1024,
  maxFileBytes: 64 * 1024 * 1024,
  reserveBytes: 256 * 1024 * 1024,
} as const;

const journalPhases = new Set<WorktreeSuspensionPhase>([
  "capturing",
  "capture-cleanup",
  "capture-cancelled",
  "verifying",
  "ready",
  "isolating",
  "isolated",
  "removing",
  "suspended",
  "restoring",
  "restored",
  "active",
  "discard-intent",
  "discarding",
  "discarded",
]);

const decodeJournal = (value: unknown, id: string) => {
  const journal = value as WorktreeSuspensionJournal;
  const invalid = "the operation journal is invalid";
  if (journal.version !== 1) refuse(invalid);
  if (journal.kind !== undefined && journal.kind !== "git" && journal.kind !== "scratch")
    refuse(invalid);
  if (journal.kind === "scratch" && journal.captureRefs !== undefined) refuse(invalid);
  if (journal.snapshotId !== id || typeof journal.operationId !== "string") refuse(invalid);
  if (!journalPhases.has(journal.phase)) refuse(invalid);
  return journal;
};

const matchesJournal = (
  snapshot: WorktreeSuspensionSnapshot,
  journal: WorktreeSuspensionJournal,
) => {
  if (snapshot.operationId !== journal.operationId) return false;
  if ((snapshot.kind ?? "git") !== (journal.kind ?? "git")) return false;
  if (snapshot.version !== 4) return true;
  return (
    snapshot.sourcePath === journal.sourcePath &&
    journal.sourceIdentity !== undefined &&
    sameIdentity(snapshot.sourceIdentity, journal.sourceIdentity)
  );
};

export const createSnapshotFiles = (options: WorktreeSuspensionStoreOptions) => {
  const storeRoot = NodePath.resolve(options.storeRoot);

  const limits: WorktreeSuspensionLimits = {
    ...DEFAULT_WORKTREE_SUSPENSION_LIMITS,
    ...options.limits,
  };

  const gitLimits = {
    ...limits,
    maxEntries: 256,
    maxFileBytes: Math.min(limits.maxFileBytes, 1024 * 1024),
    maxBytes: Math.min(limits.maxBytes, 8 * 1024 * 1024),
  };

  for (const value of Object.values(limits))
    if (!Number.isSafeInteger(value) || value < 0) refuse("invalid preservation limits");

  const snapshotDirectory = (id: string) => NodePath.join(storeRoot, validId(id));

  const initialize = async () => {
    await privateDirectory(storeRoot);
  };

  const snapshotPath = (id: string) => NodePath.join(snapshotDirectory(id), "manifest.json");

  const journalPath = (id: string) => NodePath.join(snapshotDirectory(id), "journal.json");

  const objectsPath = (id: string) => NodePath.join(snapshotDirectory(id), "objects");

  const inspectUnstartedCapture = async (id: string) => {
    const directory = snapshotDirectory(id);
    await noLinkedAncestors(NodePath.dirname(storeRoot));
    if (!(await exists(storeRoot))) return "missing" as const;
    await verifyPrivateDirectory(storeRoot);
    if (!(await exists(directory))) return "missing" as const;
    const before = await verifyPrivateDirectory(directory);
    if ((await NodeFSP.readdir(directory)).length !== 0)
      refuse("the incomplete preservation directory is not empty");
    const after = await verifyPrivateDirectory(directory);
    if (!sameIdentity(identity(before), identity(after)))
      refuse("the incomplete preservation directory changed");
    return "empty" as const;
  };

  const readJournal = async (id: string): Promise<WorktreeSuspensionJournal> => {
    await verifyPrivateDirectory(storeRoot);
    await verifyPrivateDirectory(snapshotDirectory(id));
    return readPrivateJson(
      journalPath(id),
      1024 * 1024,
      "the operation journal is not private and valid",
      (value) => decodeJournal(value, id),
    );
  };

  const transition = async (
    journal: WorktreeSuspensionJournal,
    phase: WorktreeSuspensionPhase,
    fields: Partial<WorktreeSuspensionJournal> = {},
  ) => {
    const next = { ...journal, ...fields, phase };
    await atomicJson(journalPath(journal.snapshotId), next);
    await options.onBoundary?.(phase, journal.snapshotId);
    return next;
  };

  const read = async (id: string) => {
    const journal = await readJournal(id);
    if (journal.phase === "discarding" || journal.phase === "discarded")
      refuse("the saved workspace was deliberately discarded");
    return readPrivateJson(
      snapshotPath(id),
      64 * 1024 * 1024,
      "the snapshot manifest is invalid",
      (value) => {
        const snapshot = assertSnapshot(value, id);
        if (
          !matchesJournal(snapshot, journal) ||
          snapshot.entries.length > limits.maxEntries ||
          snapshot.rawBytes > limits.maxBytes
        )
          refuse("the snapshot operation does not match");
        return snapshot;
      },
    );
  };

  const freeSpace = async (directory: string, bytes: number, entries = 0) => {
    const stat = await NodeFSP.statfs(directory);
    if (stat.bavail * stat.bsize < bytes + entries * stat.bsize + limits.reserveBytes)
      refuse("insufficient space for verified preservation");
  };
  return {
    storeRoot,
    limits,
    gitLimits,
    snapshotDirectory,
    initialize,
    snapshotPath,
    objectsPath,
    inspectUnstartedCapture,
    readJournal,
    transition,
    read,
    freeSpace,
  };
};

export type SnapshotFiles = ReturnType<typeof createSnapshotFiles>;
