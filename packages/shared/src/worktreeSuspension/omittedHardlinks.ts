// oxlint-disable effecttsgo/node-builtin-import -- Hardlink proof uses native paths and inode identities.
import * as NodePath from "node:path";
import * as HostProcess from "../HostProcess.ts";
import { promises as NodeFSP } from "../nativeFileSystem.ts";
import { containsMount, readMountPoints } from "../nativeMountPoints.ts";
import { command } from "./commands.ts";
import { refuse } from "./model.ts";
import { version, within } from "./paths.ts";

const verifyNoMounts = async (root: string) => {
  const mounts = await readMountPoints(HostProcess.Platform.defaultValue()).catch(() => null);
  if (mounts === null || containsMount(root, mounts))
    refuse("mounts could not be ruled out beneath the workspace", root);
};

type LinkGroup = { count: number; paths: string[] };

export const verifyOmittedHardlinks = async (
  root: string,
  device: number,
  groups: ReadonlyMap<string, LinkGroup>,
  dependencyDirectories: readonly string[],
  versions: Map<string, string>,
) => {
  const missing = new Map(
    [...groups].flatMap(([key, group]) => {
      const outstanding = group.count - group.paths.length;
      return outstanding > 0 ? [[key, outstanding] as const] : [];
    }),
  );
  if (missing.size === 0 || dependencyDirectories.length === 0) return missing;
  await verifyNoMounts(root);
  const inodes = [...missing.keys()].map((key) => key.slice(key.indexOf(":") + 1));
  const match =
    inodes.length <= 128
      ? ["(", ...inodes.flatMap((inode, index) => [...(index ? ["-o"] : []), "-inum", inode]), ")"]
      : ["-links", "+1"];
  // Search only Git-ignored, untracked dependency roots already omitted from
  // the snapshot. Same-device, physical traversal never follows symlinks.
  for (const directory of dependencyDirectories) {
    const candidates = await command("/usr/bin/find", [
      "-P",
      directory,
      "-xdev",
      "-type",
      "f",
      ...match,
      "-print0",
    ]);
    const names = candidates.toString("utf8");
    if (!Buffer.from(names).equals(candidates))
      refuse("hardlink paths could not be verified", directory);
    for (const candidate of names.split("\0").filter(Boolean)) {
      if (candidate === directory || !within(directory, candidate))
        refuse("a hardlink path escaped the dependency directory", directory);
      const file = await NodeFSP.lstat(candidate);
      const key = `${file.dev}:${file.ino}`;
      const outstanding = missing.get(key);
      if (outstanding === undefined || !file.isFile()) continue;
      if (file.nlink !== groups.get(key)!.count || versions.has(candidate))
        refuse("hardlinked files changed during capture", candidate);
      for (
        let parent = NodePath.dirname(candidate);
        parent !== root;
        parent = NodePath.dirname(parent)
      ) {
        const stat = await NodeFSP.lstat(parent);
        if (!stat.isDirectory() || stat.dev !== device)
          refuse("a dependency hardlink ancestor changed during capture", parent);
        const stamp = version(stat);
        if (versions.has(parent) && versions.get(parent) !== stamp)
          refuse("a dependency hardlink ancestor changed during capture", parent);
        versions.set(parent, stamp);
      }
      versions.set(candidate, version(file));
      if (outstanding === 1) missing.delete(key);
      else missing.set(key, outstanding - 1);
    }
    if (missing.size === 0) {
      await verifyNoMounts(root);
      break;
    }
  }
  return missing;
};
