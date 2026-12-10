import {
  MAX_ATTRIBUTES,
  MAX_ATTRIBUTE_BYTES,
  MAX_METADATA_BYTES,
  supportedAttribute,
} from "./metadata.ts";
import type {
  SuspensionAttribute,
  SuspensionEntry,
  SuspensionHardlink,
  WorktreeSuspensionSnapshot,
} from "./model.ts";
import { refuse } from "./model.ts";

const validAttribute = (item: SuspensionAttribute, paths: ReadonlySet<string>) => {
  if (item === null || typeof item !== "object") return false;
  if (typeof item.name !== "string" || !paths.has(item.path)) return false;
  if (!supportedAttribute(item.name) || typeof item.hex !== "string") return false;
  return /^(?:[a-f0-9]{2})*$/u.test(item.hex) && item.hex.length <= MAX_ATTRIBUTE_BYTES * 2;
};

const validateAttributes = (snapshot: WorktreeSuspensionSnapshot) => {
  const attributes = snapshot.attributes;
  if (attributes === undefined) return 0;
  if (!Array.isArray(attributes) || attributes.length > MAX_ATTRIBUTES)
    refuse("the saved extended attributes exceed the record limit");
  const paths = new Set(["", ...snapshot.entries.map((entry) => entry.path)]);
  const keys = new Set<string>();
  let bytes = 0;
  for (const item of attributes) {
    if (!validAttribute(item, paths)) refuse("the saved extended attributes are invalid");
    const key = JSON.stringify([item.path, item.name]);
    if (keys.has(key)) refuse("the saved extended attributes are duplicated");
    keys.add(key);
    bytes += item.hex.length / 2 + Buffer.byteLength(item.path) + Buffer.byteLength(item.name);
    if (bytes > MAX_METADATA_BYTES) refuse("the saved extended attributes exceed the byte limit");
  }
  return bytes;
};

const validateHiddenPaths = (snapshot: WorktreeSuspensionSnapshot, metadataBytes: number) => {
  const hiddenPaths = snapshot.hiddenPaths;
  if (hiddenPaths === undefined) return metadataBytes;
  const paths = new Set(["", ...snapshot.entries.map((entry) => entry.path)]);
  if (!Array.isArray(hiddenPaths) || hiddenPaths.length > paths.size)
    refuse("the saved filesystem flags are invalid");
  if (new Set(hiddenPaths).size !== hiddenPaths.length)
    refuse("the saved filesystem flags are invalid");
  for (const name of hiddenPaths) {
    if (typeof name !== "string" || !paths.has(name))
      refuse("the saved filesystem flags are invalid");
    metadataBytes += Buffer.byteLength(name);
  }
  if (metadataBytes > MAX_METADATA_BYTES) refuse("the saved filesystem flags are invalid");
  return metadataBytes;
};

const matchingFileEntries = (alias: SuspensionEntry, target: SuspensionEntry) => {
  if (alias.kind !== "file" || target.kind !== "file") return false;
  return alias.hash === target.hash && alias.size === target.size && alias.mode === target.mode;
};

const hardlinkEntry = (
  link: SuspensionHardlink,
  entries: ReadonlyMap<string, { entry: SuspensionEntry; index: number }>,
) => {
  const invalid = "the saved hardlinks are invalid";
  if (link === null || typeof link !== "object") refuse(invalid);
  if (typeof link.path !== "string" || typeof link.target !== "string") refuse(invalid);
  const alias = entries.get(link.path);
  const target = entries.get(link.target);
  if (alias === undefined || target === undefined || alias.index <= target.index) refuse(invalid);
  if (!matchingFileEntries(alias.entry, target.entry)) refuse(invalid);
};

const validateHardlinks = (snapshot: WorktreeSuspensionSnapshot, metadataBytes: number) => {
  const hardlinks = snapshot.hardlinks;
  if (snapshot.version !== 3 && !(snapshot.version === 4 && hardlinks !== undefined)) return;
  if (!Array.isArray(hardlinks) || hardlinks.length > snapshot.entries.length)
    refuse("the saved hardlinks are invalid");
  const entries = new Map(snapshot.entries.map((entry, index) => [entry.path, { entry, index }]));
  const aliases = new Set<string>();
  for (const link of hardlinks) {
    hardlinkEntry(link, entries);
    if (aliases.has(link.path)) refuse("the saved hardlinks are invalid");
    aliases.add(link.path);
    metadataBytes += Buffer.byteLength(link.path) + Buffer.byteLength(link.target);
  }
  if (hardlinks.some((link) => aliases.has(link.target))) refuse("the saved hardlinks are chained");
  if (metadataBytes > MAX_METADATA_BYTES)
    refuse("the saved hardlinks exceed the metadata byte limit");
};

export const validateManifestMetadata = (snapshot: WorktreeSuspensionSnapshot) => {
  const attributeBytes = validateAttributes(snapshot);
  const metadataBytes = validateHiddenPaths(snapshot, attributeBytes);
  validateHardlinks(snapshot, metadataBytes);
};
