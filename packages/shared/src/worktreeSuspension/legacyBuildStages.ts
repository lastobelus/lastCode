// oxlint-disable effecttsgo/node-builtin-import -- Legacy stage verification uses native paths.
import * as NodePath from "node:path";
import * as HostProcess from "../HostProcess.ts";
import { fs as NodeFS, promises as NodeFSP } from "../nativeFileSystem.ts";
import { command } from "./commands.ts";
import { refuse } from "./model.ts";
import type { FileStat } from "./paths.ts";

export const isLegacyBuildStage = (name: string) => /^t3-build-stage-[a-zA-Z0-9]{6}$/u.test(name);

type LegacyStage = { readonly directory: string; readonly birthtimeMs: number };

const webCompilerMapping = /\/(?:vite-plus|rolldown-binding)[^/\n]*\.node(?:\s|$)/u;
// Linux ps can report Node's main thread name in place of its executable name.
const nodeRuntime = /^(?:node(?:js|[0-9]+|-MainThread)?|MainThread|bun|deno|npm|npx|pnpm)$/u;
const buildRuntime = /^(?:vite(?:-plus)?|vp|vpr|rolldown)$/u;
const buildEntrypoint =
  /(?:^|[/\s])(?:lastcode-local-ci\.[cm]?[jt]s|cli\.[cm]?[jt]s\s+build|vite(?:-plus)?(?:\.[cm]?[jt]s)?\s+build)(?:\s|$)/u;
const viteEntrypoint = /^(?:\S*\/)?node(?:js|[0-9]+)?\s+\S*\/vite\/bin\/vite\.js(?=\s|$)(.*)$/u;
const vitePlusServeEntrypoint =
  /^(?:\S*\/)?node(?:js|[0-9]+)?\s+\S*\/vite-plus\/bin\/vp\s+(?:dev|serve|preview|run\s+(?:--filter(?:=|\s+)\S+\s+)?dev)(?:\s|$)/u;

const mapWebCompilers = async (platform: "linux" | "darwin", pids: readonly string[]) => {
  const byPid = new Map<string, boolean>();
  if (pids.length === 0) return byPid;
  if (platform === "linux") {
    for (const pid of pids) {
      const maps = await NodeFSP.readFile(`/proc/${pid}/maps`, "utf8");
      if (maps.length !== 0) byPid.set(pid, webCompilerMapping.test(maps));
    }
    return byPid;
  }
  const mappings = await command("/usr/sbin/lsof", [
    "-nP",
    "-a",
    "-p",
    pids.join(","),
    "-d",
    "txt",
    "-Fpn",
  ]);
  let pid: string | undefined;
  for (const line of mappings.toString("utf8").split("\n")) {
    if (line.startsWith("p")) pid = line.slice(1);
    if (line.startsWith("n/") && pid !== undefined)
      byPid.set(pid, byPid.get(pid) === true || webCompilerMapping.test(line));
  }
  return byPid;
};

// The old allocator recorded neither a PID nor a lease. The supported server
// and CI runners identify themselves on the command line. Vite loads a native
// compiler binding before resolving our config, including programmatic builds.
// That mapping remains visible even when the compiler is between file accesses.
export const verifyLegacyBuildStagesIdle = async (stages: readonly LegacyStage[]) => {
  if (stages.length === 0) return;
  const platform = HostProcess.Platform.defaultValue();
  const unavailable = "the owner of a legacy build stage could not be verified";
  if (platform !== "darwin" && platform !== "linux") refuse(unavailable, stages[0]!.directory);
  const gitDirectory = NodePath.dirname(stages[0]!.directory);
  const processes = await command(
    "/bin/ps",
    [
      "-A",
      "-ww",
      "-o",
      "pid=",
      "-o",
      "uid=",
      "-o",
      "lstart=",
      "-o",
      platform === "darwin" ? "ucomm=" : "comm=",
      "-o",
      "args=",
    ],
    undefined,
    { ...process.env, LC_ALL: "C", TZ: "UTC0" },
  ).catch(() => refuse(unavailable, stages[0]!.directory));
  const candidates = new Map<string, LegacyStage>();
  let observedSelf = false;
  for (const line of processes.toString("utf8").trimEnd().split("\n")) {
    const match =
      /^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d{1,2}\s+\d\d:\d\d:\d\d\s+\d{4})\s+(\S+)(?:\s+(.*?))?\s*$/u.exec(
        line,
      );
    if (!match) return refuse(unavailable, stages[0]!.directory);
    const [, pid, uid, start, runtime, invocation = ""] = match;
    if (Number(pid) === process.pid) {
      observedSelf = true;
      continue;
    }
    if (Number(uid) !== process.getuid?.()) continue;
    if (!nodeRuntime.test(runtime!) && !buildRuntime.test(runtime!)) continue;
    const startedAt = Date.parse(`${start} UTC`);
    if (!Number.isFinite(startedAt)) refuse(unavailable, stages[0]!.directory);
    const possibleStage = stages.find((stage) => stage.birthtimeMs >= startedAt);
    if (possibleStage === undefined) continue;
    // Vite's CLI serves by default. Recognize the entrypoint and look for a
    // build subcommand anywhere in its args, since CLI options can precede it.
    const viteArgs = viteEntrypoint.exec(invocation)?.[1];
    if (
      !invocation.includes(gitDirectory) &&
      ((viteArgs !== undefined && !/(?:^|\s)build(?:\s|$)/u.test(viteArgs)) ||
        vitePlusServeEntrypoint.test(invocation))
    )
      continue;
    if (
      buildRuntime.test(runtime!) ||
      buildEntrypoint.test(invocation) ||
      invocation.includes(gitDirectory)
    )
      refuse(
        "a running build process may still own the legacy build stage",
        possibleStage.directory,
      );
    candidates.set(pid!, possibleStage);
  }
  if (!observedSelf || stages.some((stage) => !(stage.birthtimeMs > 0)))
    refuse(unavailable, stages[0]!.directory);
  const webCompilers = await mapWebCompilers(platform!, [...candidates.keys()]).catch(() =>
    refuse(unavailable, stages[0]!.directory),
  );
  for (const [pid, stage] of candidates) {
    const compiler = webCompilers.get(pid);
    if (compiler === undefined) refuse(unavailable, stage.directory);
    if (compiler)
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
