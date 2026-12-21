// oxlint-disable effecttsgo/node-builtin-import -- The Node-only suspension store owns native file operations.
import * as NodePath from "node:path";
import * as HostProcess from "../HostProcess.ts";
import { command } from "./commands.ts";
import type {
  SuspensionAttribute,
  SuspensionEntry,
  SuspensionMetadata,
  WorktreeSuspensionLimits,
} from "./model.ts";
import { refuse } from "./model.ts";
import { exists } from "./paths.ts";

// CLI writes must fit the platform argument limit; metadata also has an aggregate budget.
export const MAX_ATTRIBUTE_BYTES = 64 * 1024;

export const MAX_METADATA_BYTES = 4 * 1024 * 1024;

export const MAX_ATTRIBUTES = 4096;

// FinderInfo, last-used dates, File Provider ignore hints and provenance are
// OS-managed metadata, not user payloads. Drop only these exact names; retain
// ResourceFork, TextEncoding and user metadata, and refuse all unknown names.
export const disposableAttribute = (name: string) =>
  [
    "com.apple.FinderInfo",
    "com.apple.lastuseddate#PS",
    "com.apple.fileprovider.ignore#P",
    "com.apple.provenance",
  ].includes(name);

export const supportedAttribute = (name: string) =>
  [
    "com.apple.FinderInfo",
    "com.apple.ResourceFork",
    "com.apple.TextEncoding",
    "com.apple.quarantine",
  ].includes(name) || /^com\.apple\.metadata:[A-Za-z0-9_]+$/u.test(name);

export const metadataCheck = async (
  root: string,
  entries: ReadonlyArray<SuspensionEntry>,
  recursive = true,
  attributeLimits?: WorktreeSuspensionLimits,
  pruned = false,
  scratch = false,
): Promise<SuspensionMetadata> => {
  // Inspect exactly the retained inventory when generated trees were pruned;
  // recursive platform tools would otherwise walk the discarded install again.
  const retainedPaths = pruned
    ? [root, ...entries.map((entry) => NodePath.join(root, entry.path))]
    : [];
  if (pruned && (await exists(NodePath.join(root, ".git"))))
    retainedPaths.push(NodePath.join(root, ".git"));
  const inspectRetained = async (program: string, args: readonly string[]) => {
    const output: Buffer[] = [];
    let outputBytes = 0;
    const inspectBatch = async (batch: readonly string[]) => {
      const result = await command(program, [...args, ...batch]);
      outputBytes += result.length;
      if (outputBytes > 64 * 1024 * 1024)
        refuse("metadata inspection exceeds its output limit", root);
      output.push(result);
    };
    let batch: string[] = [];
    let bytes = 0;
    for (const name of retainedPaths) {
      const size = Buffer.byteLength(name) + 1;
      if (size > 32 * 1024) refuse("a metadata path exceeds inspection limits", name);
      // Leave argument/environment headroom without a per-file process cap.
      if (bytes + size > 128 * 1024) {
        await inspectBatch(batch);
        batch = [];
        bytes = 0;
      }
      batch.push(name);
      bytes += size;
    }
    if (batch.length) await inspectBatch(batch);
    return Buffer.concat(output);
  };
  if (HostProcess.Platform.defaultValue() === "darwin") {
    const attributes = pruned
      ? await inspectRetained("/usr/bin/xattr", ["-sv"])
      : await command("/usr/bin/xattr", [recursive ? "-rs" : "-s", root]);
    const captured: Array<SuspensionAttribute> = [];
    const paths = new Set(["", ...entries.map((entry) => entry.path)]);
    let metadataBytes = 0;
    const text = attributes.toString("utf8");
    if (!Buffer.from(text).equals(attributes))
      refuse("extended attribute names are unsupported", root);
    for (const line of text.split("\n").filter(Boolean).sort()) {
      const separator = recursive ? line.lastIndexOf(": ") : -1;
      const absolute = recursive ? line.slice(0, separator) : root;
      const name = recursive ? line.slice(separator + 2) : line;
      const path = NodePath.relative(root, absolute);
      if (
        (recursive && separator < 0) ||
        !NodePath.isAbsolute(absolute) ||
        NodePath.isAbsolute(path) ||
        path === ".." ||
        path.startsWith(`..${NodePath.sep}`)
      )
        refuse("extended attribute paths could not be verified", root);
      if (name === "com.apple.provenance" || (!scratch && disposableAttribute(name))) continue;
      if (attributeLimits === undefined || !paths.has(path) || !supportedAttribute(name))
        refuse(`extended attributes are unsupported (${name})`, absolute);
      if (captured.length >= MAX_ATTRIBUTES)
        refuse("extended attributes exceed the record limit", absolute);
      const value = await command(
        "/usr/bin/xattr",
        ["-spx", name, absolute],
        undefined,
        undefined,
        undefined,
        MAX_ATTRIBUTE_BYTES * 4,
        {
          reason: "extended attributes exceed the value limit or are invalid",
          path: absolute,
        },
      );
      const hex = value.toString("ascii").replace(/\s/gu, "").toLowerCase();
      if (!/^(?:[a-f0-9]{2})*$/u.test(hex) || hex.length > MAX_ATTRIBUTE_BYTES * 2)
        refuse("extended attributes exceed the value limit or are invalid", absolute);
      metadataBytes += hex.length / 2 + Buffer.byteLength(name) + Buffer.byteLength(path);
      if (metadataBytes > Math.min(MAX_METADATA_BYTES, attributeLimits!.maxBytes))
        refuse("extended attributes exceed the byte limit", absolute);
      captured.push({ path, name, hex });
    }
    const listing = pruned
      ? await inspectRetained("/bin/ls", ["-ldneO", "--"])
      : recursive
        ? await command("/bin/ls", ["-lAnReO", "--", root])
        : Buffer.alloc(0);
    const rootListing = pruned ? Buffer.alloc(0) : await command("/bin/ls", ["-ldneO", "--", root]);
    let hasHidden = false;
    for (const line of Buffer.concat([listing, rootListing]).toString("utf8").split("\n")) {
      if (!/^[bcdlps-][rwxStTs-]{9}/u.test(line)) continue;
      const fields = line.trim().split(/\s+/u);
      if (
        fields[0]?.includes("+") ||
        (fields[4] !== "-" && !(attributeLimits !== undefined && fields[4] === "hidden"))
      ) {
        refuse("ACLs or filesystem flags are unsupported", root);
      }
      hasHidden ||= fields[4] === "hidden";
    }
    const hiddenPaths: string[] = [];
    if (hasHidden) {
      const flagPaths = new Set(paths);
      if (recursive && (await exists(NodePath.join(root, ".git")))) flagPaths.add(".git");
      let batch: string[] = [];
      let argumentBytes = 0;
      const inspectFlags = async () => {
        if (batch.length === 0) return;
        const values = await command("/usr/bin/stat", [
          "-f",
          "%f",
          "--",
          ...batch.map((name) => NodePath.join(root, name)),
        ]);
        const text = values.toString("utf8");
        const flags = text.trimEnd().split("\n");
        if (!/^(?:[0-9]+\n)+$/u.test(text) || flags.length !== batch.length)
          refuse("filesystem flags could not be verified", root);
        for (let index = 0; index < batch.length; index++) {
          if (flags[index] === "32768" && batch[index] !== ".git") hiddenPaths.push(batch[index]!);
          else if (flags[index] !== "0")
            refuse("ACLs or filesystem flags are unsupported", NodePath.join(root, batch[index]!));
        }
        batch = [];
        argumentBytes = 0;
      };
      for (const name of flagPaths) {
        const bytes = Buffer.byteLength(NodePath.join(root, name)) + 1;
        if (bytes > 32 * 1024)
          refuse("a metadata path exceeds inspection limits", NodePath.join(root, name));
        if (batch.length === 128 || argumentBytes + bytes > 32 * 1024) await inspectFlags();
        batch.push(name);
        argumentBytes += bytes;
      }
      await inspectFlags();
    }
    return { attributes: captured, hiddenPaths };
  }
  if (HostProcess.Platform.defaultValue() === "linux") {
    // Missing platform inspection utilities deliberately keep the original.
    const attributes = pruned
      ? await inspectRetained("getfattr", ["-h", "-d", "-m", "-", "--absolute-names", "--"])
      : await command("getfattr", [
          "-h",
          ...(recursive ? ["-R"] : []),
          "-d",
          "-m",
          "-",
          "--absolute-names",
          "--",
          root,
        ]);
    if (attributes.length !== 0) refuse("extended attributes are unsupported", root);
    const acls = pruned
      ? await inspectRetained("getfacl", ["-P", "-c", "-p", "-n", "--"])
      : await command("getfacl", [
          ...(recursive ? ["-R"] : []),
          "-P",
          "-c",
          "-p",
          "-n",
          "--",
          root,
        ]);
    if (
      acls
        .toString("utf8")
        .split("\n")
        .some((line) => line !== "" && !/^(user|group|other)::[rwx-]{3}$/u.test(line))
    ) {
      refuse("ACLs are unsupported", root);
    }
    // lsattr fails closed on filesystems that cannot report persistent flags.
    const names = [
      root,
      ...entries
        .filter((entry) => entry.kind !== "symlink")
        .map((entry) => NodePath.join(root, entry.path)),
    ];
    for (let offset = 0; offset < names.length; offset += 128) {
      const flags = await command("lsattr", ["-d", "--", ...names.slice(offset, offset + 128)]);
      if (
        flags
          .toString("utf8")
          .split("\n")
          .some((line) => /^[a-zA-Z-]+\s/u.test(line) && /[^e-]/u.test(line.split(/\s/u)[0] ?? ""))
      ) {
        refuse("filesystem flags are unsupported", root);
      }
    }
    return { attributes: [], hiddenPaths: [] };
  }
  refuse("this platform has no metadata verifier");
};
