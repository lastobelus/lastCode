// oxlint-disable effecttsgo/node-builtin-import -- Legacy stage verification uses native paths.
import * as NodePath from "node:path";
import * as HostProcess from "../HostProcess.ts";
import { fs as NodeFS, promises as NodeFSP } from "../nativeFileSystem.ts";
import { command } from "./commands.ts";
import { refuse } from "./model.ts";
import type { FileStat } from "./paths.ts";

export const isLegacyBuildStage = (name: string) => /^t3-build-stage-[a-zA-Z0-9]{6}$/u.test(name);

type LegacyStage = { readonly directory: string; readonly birthtimeMs: number };

// The old allocator recorded neither a PID nor a lease. A build can spend part
// of its run outside the workspace and with no file open. Keep the stage while
// any JS build runtime that could have allocated it is still on this host.
export const verifyLegacyBuildStagesIdle = async (stages: readonly LegacyStage[]) => {
  if (stages.length === 0) return;
  const platform = HostProcess.Platform.defaultValue();
  const unavailable = "the owner of a legacy build stage could not be verified";
  if (platform !== "darwin" && platform !== "linux") refuse(unavailable, stages[0]!.directory);
  const processes = await command(
    "/bin/ps",
    ["-A", "-o", "pid=", "-o", "lstart=", "-o", platform === "darwin" ? "ucomm=" : "comm="],
    undefined,
    { ...process.env, LC_ALL: "C", TZ: "UTC0" },
  ).catch(() => refuse(unavailable, stages[0]!.directory));
  let oldestCompiler = Infinity;
  let observedSelf = false;
  for (const line of processes.toString("utf8").trimEnd().split("\n")) {
    const match =
      /^\s*(\d+)\s+(\w{3}\s+\w{3}\s+\d{1,2}\s+\d\d:\d\d:\d\d\s+\d{4})\s+(.+?)\s*$/u.exec(line);
    if (!match) return refuse(unavailable, stages[0]!.directory);
    if (Number(match[1]) === process.pid) {
      // The suspension server invokes build runners in subprocesses.
      observedSelf = true;
      continue;
    }
    if (
      !/^(?:node(?:js|[0-9]+)?|bun|deno|vite(?:-plus)?|vp|vpr|rolldown|npm|npx|pnpm)(?:\s|$)/u.test(
        match[3]!,
      )
    )
      continue;
    const startedAt = Date.parse(`${match[2]} UTC`);
    if (!Number.isFinite(startedAt)) refuse(unavailable, stages[0]!.directory);
    oldestCompiler = Math.min(oldestCompiler, startedAt);
  }
  if (!observedSelf) refuse(unavailable, stages[0]!.directory);
  for (const stage of stages) {
    if (!(stage.birthtimeMs > 0)) refuse(unavailable, stage.directory);
    if (oldestCompiler <= stage.birthtimeMs)
      refuse("a running build process may still own the legacy build stage", stage.directory);
  }
};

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
  return { directory, birthtimeMs: stat.birthtimeMs };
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
