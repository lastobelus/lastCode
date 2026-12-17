// oxlint-disable effecttsgo/node-builtin-import -- Git path checks use native filesystem paths.
import * as NodePath from "node:path";
import { isRegenerableIgnoredPath } from "../regenerableIgnoredPath.ts";
import { git } from "./commands.ts";
import { refuse } from "./model.ts";

const verifyTrackedNames = (root: string, tracked: Buffer, trackedText: string) => {
  if (Buffer.from(trackedText).equals(tracked)) return;
  let offset = 0;
  for (const name of trackedText.split("\0")) {
    const end = tracked.indexOf(0, offset);
    const raw = tracked.subarray(offset, end < 0 ? tracked.length : end);
    offset = end < 0 ? tracked.length : end + 1;
    if (!Buffer.from(name).equals(raw))
      refuse(
        `a tracked filename is not UTF-8 (name bytes: ${raw.toString("hex")})`,
        NodePath.join(root, name),
      );
  }
};

const readTrackedPaths = async (root: string) => {
  const trackedDirectories = new Set<string>();
  const tracked = await git(root, ["ls-files", "--cached", "--with-tree=HEAD", "-z"]);
  const trackedText = tracked.toString("utf8");
  verifyTrackedNames(root, tracked, trackedText);
  // Conservatively protect case and Unicode spelling variants on macOS volumes.
  for (const name of trackedText.split("\0").filter(Boolean)) {
    trackedDirectories.add(name.normalize("NFC").toLowerCase());
    let parent = NodePath.posix.dirname(name);
    while (parent !== ".") {
      trackedDirectories.add(parent.normalize("NFC").toLowerCase());
      parent = NodePath.posix.dirname(parent);
    }
  }
  return trackedDirectories;
};

export const createPruningCheck = (root: string, omitRegenerable: boolean) => {
  let trackedDirectories: Set<string> | undefined;
  return async (relative: string) => {
    if (!omitRegenerable || !isRegenerableIgnoredPath(`${relative}/`)) return false;
    if (trackedDirectories === undefined) {
      trackedDirectories = await readTrackedPaths(root);
    }
    if (trackedDirectories.has(relative.normalize("NFC").toLowerCase())) return false;
    // A Git query failure preserves the directory, just like a nonignored path.
    try {
      const parent = NodePath.posix.dirname(relative);
      const candidate = `${relative}/\0`;
      // Match Git's ignored roots: an ignored retained parent protects its contents.
      // Check both paths in the same process rather than querying every directory.
      const ignored = await git(
        root,
        ["check-ignore", "--no-index", "-z", "--stdin"],
        undefined,
        candidate + (parent === "." ? "" : `${parent}/\0`),
      );
      return ignored.equals(Buffer.from(candidate));
    } catch {
      return false;
    }
  };
};
