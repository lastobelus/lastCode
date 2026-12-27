// oxlint-disable effecttsgo/node-builtin-import -- The Node-only suspension store owns native file operations.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import { WorktreeSuspensionError } from "./model.ts";

export const command = (
  program: string,
  args: ReadonlyArray<string>,
  cwd?: string,
  env?: NodeJS.ProcessEnv,
  input?: string,
  maxBuffer = 64 * 1024 * 1024,
  overflowFailure?: { reason: string; path: string },
) =>
  new Promise<Buffer>((resolve, reject) => {
    const child = NodeChildProcess.execFile(
      program,
      [...args],
      { cwd, env, encoding: "buffer", maxBuffer },
      (error, stdout) => {
        if (error) {
          reject(
            error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" && overflowFailure !== undefined
              ? new WorktreeSuspensionError(overflowFailure.reason, overflowFailure.path)
              : new WorktreeSuspensionError(
                  `${NodePath.basename(program)} could not complete verification`,
                ),
          );
        } else resolve(stdout);
      },
    );
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(input);
  });

export const gitEnvironment = () => {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
  );
  return {
    ...env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_NO_LAZY_FETCH: "1",
    GIT_NO_REPLACE_OBJECTS: "1",
    LC_ALL: "C",
  };
};

export const gitArguments = (args: ReadonlyArray<string>) => [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.untrackedCache=false",
  "-c",
  "gc.auto=0",
  "-c",
  "maintenance.auto=false",
  "-c",
  "core.fsync=loose-object,reference",
  "-c",
  "core.fsyncMethod=fsync",
  ...args,
];

export const git = (
  cwd: string,
  args: ReadonlyArray<string>,
  extraEnv?: NodeJS.ProcessEnv,
  input?: string,
) => command("git", gitArguments(args), cwd, { ...gitEnvironment(), ...extraEnv }, input);

export const gitText = async (
  cwd: string,
  args: ReadonlyArray<string>,
  extraEnv?: NodeJS.ProcessEnv,
) => (await git(cwd, args, extraEnv)).toString("utf8").trim();
