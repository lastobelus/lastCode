import type * as ProcessRunner from "../processRunner.ts";

export const PS_TIMEOUT_MS = 5_000;

export const PS_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

export const isServerSpawnedChild = (
  parentPid: number | null,
  serverPid: number,
  launcherPid?: number,
): boolean =>
  parentPid !== null &&
  (parentPid === serverPid || (launcherPid !== undefined && parentPid === launcherPid));

export const exitedWithError = (result: ProcessRunner.ProcessRunOutput): boolean =>
  result.code !== null && result.code !== 0;

export interface ProcessTableRow {
  readonly pid: number;
  readonly ppid: number;
  readonly pgid: number;
}

export const parsePsCommandLines = (raw: string): ReadonlyMap<number, string> => {
  const lines = new Map<number, string>();
  for (const line of raw.split("\n")) {
    const match = /^\s*(\d+)\s(.*)$/.exec(line);
    if (match) lines.set(Number(match[1]), match[2]!);
  }
  return lines;
};

/** Splits `/proc/<pid>/environ` on NUL, or the environment macOS `ps -E` appends on spaces. */
export const parseEnvironmentVariables = (
  raw: string,
  separator: "\0" | RegExp,
  names: ReadonlyArray<string>,
): ReadonlyMap<string, string> => {
  const variables = new Map<string, string>();
  for (const entry of raw.split(separator)) {
    const name = names.find((candidate) => entry.startsWith(`${candidate}=`));
    if (name !== undefined && !variables.has(name)) {
      variables.set(name, entry.slice(name.length + 1));
    }
  }
  return variables;
};

/**
 * The agent commands that signaling a group stops, by the variable naming each. A CLI starts a
 * command as a group leader and names it in the command's environment, which the CLI itself does
 * not carry. A job the command moved to its own group inherits the name from its parent, and
 * stopping that job does not end the command.
 */
export const agentCommandsInGroup = (
  variables: ReadonlyMap<number, ReadonlyMap<string, string>>,
  leader: ProcessTableRow,
): ReadonlyMap<string, string> => {
  const commands = new Map<string, string>();
  const parent = variables.get(leader.ppid);
  // An unreadable parent cannot rule out an inherited name.
  if (parent === undefined) return commands;
  for (const [name, command] of variables.get(leader.pid) ?? []) {
    if (command !== "" && parent.get(name) !== command) commands.set(name, command);
  }
  return commands;
};

export const parseProcessTable = (raw: string): ReadonlyMap<number, ProcessTableRow> => {
  const rows = new Map<number, ProcessTableRow>();
  for (const line of raw.split("\n")) {
    const [pid, ppid, pgid] = line.trim().split(/\s+/).map(Number);
    if (Number.isInteger(pid) && Number.isInteger(ppid) && Number.isInteger(pgid)) {
      rows.set(pid!, { pid: pid!, ppid: ppid!, pgid: pgid! });
    }
  }
  return rows;
};

const guardedProcessIds = (
  table: ReadonlyMap<number, ProcessTableRow>,
  serverPid: number,
  launcherPid?: number,
) => {
  const guarded = new Set([serverPid]);
  if (launcherPid !== undefined) guarded.add(launcherPid);
  for (
    let parent = table.get(serverPid)?.ppid;
    parent !== undefined && parent > 1 && !guarded.has(parent);
    parent = table.get(parent)?.ppid
  ) {
    guarded.add(parent);
  }

  return guarded;
};

/**
 * The process group stopping `pid` signals. Shells with job control and agent tool shells give
 * every job its own group, so the group is the job. Null when the group also holds this server,
 * a direct child of it or its process launcher (agent CLIs and terminal shells), or one of its
 * ancestors.
 */
export const stoppableProcessGroup = (
  table: ReadonlyMap<number, ProcessTableRow>,
  pid: number,
  serverPid: number,
  launcherPid?: number,
): number | null => {
  const group = table.get(pid)?.pgid;
  if (group === undefined || group <= 1) return null;

  const guarded = guardedProcessIds(table, serverPid, launcherPid);
  for (const row of table.values()) {
    if (
      row.pgid === group &&
      (guarded.has(row.pid) || isServerSpawnedChild(row.ppid, serverPid, launcherPid))
    ) {
      return null;
    }
  }
  return group;
};
