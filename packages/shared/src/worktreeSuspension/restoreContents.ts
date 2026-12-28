// oxlint-disable effecttsgo/node-builtin-import -- The Node-only suspension store owns native file operations.
import * as NodePath from "node:path";
import * as HostProcess from "../HostProcess.ts";
import { command } from "./commands.ts";
import { syncFile } from "./durability.ts";
import type { GitPayload } from "./gitObjects.ts";
import type { Inventory } from "./inventory.ts";
import type { SuspensionEntry, WorktreeSuspensionSnapshot } from "./model.ts";
import { refuse } from "./model.ts";
import type { createSnapshotPayloads } from "./snapshotPayloads.ts";

type SavedPrefix = ReturnType<typeof createSnapshotPayloads>["savedPrefix"];

const verifyPartialEntry = (
  snapshot: WorktreeSuspensionSnapshot,
  destination: string,
  entry: SuspensionEntry,
  saved: SuspensionEntry,
  indexPayloads: ReadonlyMap<string, GitPayload>,
  savedPrefix: SavedPrefix,
) => {
  if (
    entry.kind === "symlink" &&
    saved.kind === "symlink" &&
    (entry.target !== saved.target || entry.mode !== saved.mode)
  )
    refuse("the partial restore contains an unknown symlink");
  if (entry.kind === "directory" && entry.mode !== saved.mode && entry.mode !== 0o700)
    refuse("the partial restore has unknown directory permissions");
  if (entry.kind === "file" && saved.kind === "file") {
    if (entry.mode !== saved.mode && entry.mode !== 0o600)
      refuse("the partial restore has unknown file permissions");
    if (entry.hash !== saved.hash || entry.size !== saved.size)
      return savedPrefix(
        snapshot,
        saved,
        NodePath.join(destination, entry.path),
        entry,
        indexPayloads,
      );
  }
};

export const verifyPartialContents = async (
  snapshot: WorktreeSuspensionSnapshot,
  destination: string,
  present: Inventory | undefined,
  indexPayloads: ReadonlyMap<string, GitPayload>,
  savedPrefix: SavedPrefix,
) => {
  if (
    present?.attributes !== undefined &&
    present.attributes.some(
      (item) =>
        !snapshot.attributes?.some((saved) => JSON.stringify(saved) === JSON.stringify(item)),
    )
  )
    refuse("the partial restore contains unknown extended attributes");
  const savedHiddenPaths = new Set(snapshot.hiddenPaths);
  if (present?.hiddenPaths?.some((name) => !savedHiddenPaths.has(name)))
    refuse("the partial restore contains unknown filesystem flags");
  const actual = new Map(present?.entries.map((entry) => [entry.path, entry]));
  const expected = new Map(snapshot.entries.map((entry) => [entry.path, entry]));
  const hardlinks = new Map(snapshot.hardlinks?.map((link) => [link.path, link.target]));
  for (const link of present?.hardlinks ?? [])
    if ((hardlinks.get(link.path) ?? link.path) !== (hardlinks.get(link.target) ?? link.target))
      refuse("the partial restore contains unknown hardlinked files");
  for (const entry of actual.values()) {
    const saved = expected.get(entry.path);
    if (saved === undefined || saved.kind !== entry.kind)
      refuse("the partial restore contains unknown paths");
    const prefix = verifyPartialEntry(
      snapshot,
      destination,
      entry,
      saved,
      indexPayloads,
      savedPrefix,
    );
    if (prefix !== undefined) await prefix;
  }
  return { actual, expected, hardlinks };
};

export const restoreFilesystemMetadata = async (
  snapshot: WorktreeSuspensionSnapshot,
  destination: string,
  expected: ReadonlyMap<string, SuspensionEntry>,
  durableRestore: boolean,
) => {
  for (const item of snapshot.attributes ?? []) {
    if (HostProcess.Platform.defaultValue() !== "darwin")
      refuse("saved extended attributes require macOS");
    const absolute = NodePath.join(destination, item.path);
    await command("/usr/bin/xattr", ["-swx", item.name, item.hex, absolute]);
    const entry = expected.get(item.path);
    if (durableRestore && entry?.kind !== "symlink") await syncFile(absolute);
  }
  for (const name of snapshot.hiddenPaths ?? []) {
    if (HostProcess.Platform.defaultValue() !== "darwin")
      refuse("saved filesystem flags require macOS");
    const absolute = NodePath.join(destination, name);
    await command("/usr/bin/chflags", ["-h", "hidden", absolute]);
    if (durableRestore && expected.get(name)?.kind !== "symlink") await syncFile(absolute);
  }
};
