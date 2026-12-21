// oxlint-disable effecttsgo/node-builtin-import -- The Node-only suspension store owns native file operations.
import * as NodePath from "node:path";
import { promises as NodeFSP } from "../nativeFileSystem.ts";
import { git, gitText } from "./commands.ts";
import {
  checkEmptyLegacyBuildStage,
  isLegacyBuildStage,
  verifyLegacyBuildStagesIdle,
} from "./legacyBuildStages.ts";
import { refuse } from "./model.ts";
import { exists, identity, noLinkedAncestors } from "./paths.ts";

const buildRecordOrLock = /^t3-build-[a-f0-9]{64}\.json(?:\.publish(?:\.d)?)?$/u;
const buildLockDirectory = /^t3-build-[a-f0-9]{64}\.json\.publish\.d$/u;

export const inspectPrivateGitDirectory = async (gitDirectory: string) => {
  const supported = new Set([
    "HEAD",
    "index",
    "gitdir",
    "commondir",
    "logs",
    "ORIG_HEAD",
    "FETCH_HEAD",
    "COMMIT_EDITMSG",
    "AUTO_MERGE",
    "MERGE_RR",
    "t3-dependency-activity.json",
    "refs",
  ]);
  const legacyStages = [];
  for (const name of await NodeFSP.readdir(gitDirectory)) {
    const absolute = NodePath.join(gitDirectory, name);
    if (isLegacyBuildStage(name)) {
      legacyStages.push(await checkEmptyLegacyBuildStage(absolute, await NodeFSP.lstat(absolute)));
      continue;
    }
    if (!supported.has(name) && !buildRecordOrLock.test(name))
      refuse("the worktree has unsupported private Git metadata", absolute);
    const stat = await NodeFSP.lstat(absolute);
    const lockDirectory = buildLockDirectory.test(name);
    if (
      stat.isSymbolicLink() ||
      (lockDirectory || ["logs", "refs"].includes(name)
        ? !stat.isDirectory()
        : !stat.isFile() || stat.nlink !== 1)
    )
      refuse("the worktree private Git metadata is redirected");
    if (lockDirectory && (await NodeFSP.readdir(absolute)).length !== 0)
      refuse("the worktree has a build publication lock containing data", absolute);
    if (name === "refs" && (await NodeFSP.readdir(absolute)).length !== 0)
      refuse("worktree-local Git refs are unsupported");
  }
  if (await exists(NodePath.join(gitDirectory, "logs"))) {
    const names = await NodeFSP.readdir(NodePath.join(gitDirectory, "logs"));
    if (names.some((name) => name !== "HEAD"))
      refuse("the worktree has unsupported private Git logs");
    if (names.includes("HEAD")) {
      const stat = await NodeFSP.lstat(NodePath.join(gitDirectory, "logs", "HEAD"));
      if (!stat.isFile() || stat.nlink !== 1) refuse("the worktree private Git log is redirected");
    }
  }
  await verifyLegacyBuildStagesIdle(legacyStages);
};

export const gitIdentity = async (source: string, purpose: "capture" | "activity" = "capture") => {
  await noLinkedAncestors(source);
  const dotGit = await NodeFSP.lstat(NodePath.join(source, ".git"));
  if (!dotGit.isFile() || dotGit.nlink !== 1) refuse("only linked Git worktrees are supported");
  const locations = (
    await gitText(source, [
      "rev-parse",
      "--show-toplevel",
      "--absolute-git-dir",
      "--path-format=absolute",
      "--git-common-dir",
    ])
  ).split("\n");
  // Git leaves newlines in metadata paths unquoted; resolve ambiguous output separately.
  const singleLinePaths = locations.length === 3;
  const root = singleLinePaths
    ? locations[0]!.trim()
    : await gitText(source, ["rev-parse", "--show-toplevel"]);
  if (root !== source) refuse("the Git root does not match the workspace");
  const gitDirectory = await NodeFSP.realpath(
    singleLinePaths
      ? locations[1]!.trim()
      : await gitText(source, ["rev-parse", "--absolute-git-dir"]),
  );
  const commonDirectory = await NodeFSP.realpath(
    singleLinePaths
      ? locations[2]!.trim()
      : await gitText(source, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
  );
  if (gitDirectory === commonDirectory) refuse("the main checkout cannot be suspended");
  await noLinkedAncestors(gitDirectory);
  await noLinkedAncestors(commonDirectory);
  await noLinkedAncestors(NodePath.join(commonDirectory, "objects"));
  for (const name of ["HEAD", "gitdir", "commondir"]) {
    const stat = await NodeFSP.lstat(NodePath.join(gitDirectory, name));
    if (!stat.isFile() || stat.nlink !== 1)
      refuse("the worktree private Git metadata is redirected");
  }
  const registration = await NodeFSP.readFile(NodePath.join(gitDirectory, "gitdir"), "utf8");
  if (registration.trim() !== NodePath.join(source, ".git"))
    refuse("the Git worktree registration does not match");
  // Ordinary workspace use needs identity and a usage clock, even during an uncapturable Git operation.
  if (purpose === "capture") {
    if (await exists(NodePath.join(commonDirectory, "objects", "info", "alternates")))
      refuse("alternate Git object stores are unsupported");
    if ((await gitText(source, ["rev-parse", "--show-ref-format"])) !== "files")
      refuse("this Git ref storage format is unsupported");
    if ((await gitText(source, ["rev-parse", "--is-shallow-repository"])) !== "false")
      refuse("shallow Git repositories are unsupported");
    const configuration = (await git(source, ["config", "--null", "--list"]))
      .toString("utf8")
      .split("\0");
    if (
      configuration.some(
        (entry) =>
          /^(extensions\.partialclone|remote\..*\.promisor)\n/u.test(entry) &&
          !entry.endsWith("\nfalse"),
      )
    )
      refuse("partial Git repositories are unsupported");
    await inspectPrivateGitDirectory(gitDirectory);
    for (const marker of [
      "locked",
      "MERGE_HEAD",
      "CHERRY_PICK_HEAD",
      "REVERT_HEAD",
      "rebase-merge",
      "rebase-apply",
      "sequencer",
      "BISECT_LOG",
      "index.lock",
      "config.worktree",
    ]) {
      if (await exists(NodePath.join(gitDirectory, marker)))
        refuse("the worktree has locked, in-progress, or unsupported Git state");
    }
  }
  const head = await gitText(source, ["rev-parse", "--verify", "HEAD^{commit}"]);
  const symbolic = await NodeFSP.readFile(NodePath.join(gitDirectory, "HEAD"), "utf8");
  const branch = symbolic.startsWith("ref: refs/heads/") ? symbolic.slice(5).trim() : null;
  return {
    gitDirectory,
    gitDirectoryIdentity: identity(await NodeFSP.lstat(gitDirectory)),
    commonDirectory,
    commonIdentity: identity(await NodeFSP.stat(commonDirectory)),
    head,
    branch,
  };
};

export const inspectSource = async (
  sourcePath: string,
  purpose: "capture" | "activity" = "capture",
) => {
  const source = NodePath.resolve(sourcePath);
  return {
    ...(await gitIdentity(source, purpose)),
    sourceIdentity: identity(await NodeFSP.lstat(source)),
  };
};

export const inspectScratchSource = async (sourcePath: string) => {
  const source = NodePath.resolve(sourcePath);
  await noLinkedAncestors(source);
  const stat = await NodeFSP.lstat(source);
  if (stat.uid !== process.getuid?.() || (stat.mode & 0o7000) !== 0)
    refuse("the workspace root has unsupported ownership or permissions");
  return { sourceIdentity: identity(stat) };
};

const gitFileNames = new Set([
  "ORIG_HEAD",
  "FETCH_HEAD",
  "COMMIT_EDITMSG",
  "AUTO_MERGE",
  "MERGE_RR",
  "t3-dependency-activity.json",
  "logs",
  "logs/HEAD",
  "refs",
]);

export const supportedGitFile = (name: string) =>
  gitFileNames.has(name) || buildRecordOrLock.test(name);

export const metadataSelection = async (gitDirectory: string) =>
  new Set([
    ...gitFileNames,
    ...(await NodeFSP.readdir(gitDirectory)).filter(
      (name) => supportedGitFile(name) || isLegacyBuildStage(name),
    ),
  ]);
