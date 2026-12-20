// oxlint-disable effecttsgo/node-builtin-import -- Legacy stage verification uses native paths.
import * as NodePath from "node:path";
import { fs as NodeFS, promises as NodeFSP } from "../nativeFileSystem.ts";
import { refuse } from "./model.ts";
import type { FileStat } from "./paths.ts";

export const isLegacyBuildStage = (name: string) => /^t3-build-stage-[a-zA-Z0-9]{6}$/u.test(name);

export const checkEmptyLegacyBuildStage = async (directory: string, stat: FileStat) => {
  // Old web config loading created a private directory without starting a build.
  // Anything other than that exact empty directory requires manual review.
  if (!stat.isDirectory() || (stat.mode & 0o7777) !== 0o700 || stat.uid !== process.getuid?.())
    refuse("the worktree has an unsupported private build stage", directory);
  const entries = await NodeFSP.opendir(directory);
  try {
    if ((await entries.read()) !== null)
      refuse("the worktree has a private build stage containing files", directory);
  } finally {
    await entries.close();
  }
};

export const removeVerifiedEmptyLegacyBuildStages = (
  gitDirectory: string,
  versions: ReadonlyMap<string, string | null>,
) => {
  for (const name of versions.keys()) {
    if (NodePath.dirname(name) !== gitDirectory || !isLegacyBuildStage(NodePath.basename(name)))
      continue;
    // rmdir makes the emptiness check atomic with removal. A concurrent writer
    // that populated this directory keeps its files and stops worktree removal.
    try {
      NodeFS.rmdirSync(name);
    } catch {
      refuse("the worktree private build stage changed before removal", name);
    }
  }
};
