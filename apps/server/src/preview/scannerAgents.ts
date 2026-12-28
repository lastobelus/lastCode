import * as MacProcessEnvironment from "../process/macProcessEnvironment.ts";
import * as WindowsProcessEnvironment from "../process/windowsProcessEnvironment.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  PS_TIMEOUT_MS,
  PS_MAX_OUTPUT_BYTES,
  isServerSpawnedChild,
  parseProcessTable,
  type ProcessTableRow,
} from "./scannerProcessGroup.ts";
import { type AgentListener, type ScannerResources, type ServerOwner } from "./scannerState.ts";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";

/**
 * Agents launch with this set to their thread, and every job they start inherits it, so a
 * server stays attributed after its launching shell exits or the agent settles.
 */
export const AGENT_THREAD_ENV = "T3CODE_THREAD_ID";

/**
 * Set next to the thread on a stdio MCP server an agent CLI starts outside its own process group.
 * Whatever the server launches inherits it, in its group or not, so only a group leader the CLI
 * started is the server itself. Windows has no groups: there it is what an unmarked CLI started.
 */
export const AGENT_MCP_SERVER_ENV = "T3CODE_MCP_SERVER";

const AGENT_MCP_SERVER_ASSIGNMENT = new RegExp(`(?:^|\\s)${AGENT_MCP_SERVER_ENV}=`);
const AGENT_THREAD_ASSIGNMENT = new RegExp(`(?:^|\\s)${AGENT_THREAD_ENV}=(\\S+)`);

/** A browser an agent's tool drives listens only for DevTools, which is not a page to preview. */
const DEVTOOLS_PORT_ARGUMENT = /(?:^|[\s\0])--remote-debugging-port=/;

/** Reads NUL-separated entries, as in `/proc/<pid>/environ`. */
const hasEnvironMcpServer = (raw: string): boolean =>
  raw.split("\0").some((entry) => entry.startsWith(`${AGENT_MCP_SERVER_ENV}=`));

const parseEnvironThread = (raw: string): ThreadId | null => {
  const prefix = `${AGENT_THREAD_ENV}=`;
  const value = raw
    .split("\0")
    .find((entry) => entry.startsWith(prefix))
    ?.slice(prefix.length)
    .trim();
  return value ? ThreadId.make(value) : null;
};

/**
 * Reads the parent pid and process group from `/proc/<pid>/stat`, whose command field can hold
 * spaces.
 */
const parseProcStat = (raw: string): { readonly parent: number; readonly group: number } | null => {
  const [, parent, group] = raw
    .slice(raw.lastIndexOf(")") + 1)
    .trim()
    .split(" ")
    .map(Number);
  return Number.isInteger(parent) && Number.isInteger(group)
    ? { parent: parent!, group: group! }
    : null;
};

interface PsEnvironmentRow {
  readonly mcpServer: boolean;
  readonly isDevTools: boolean;
  readonly parent: number;
  readonly group: number;
  readonly threadId: ThreadId | null;
}

/**
 * Reads macOS `ps -E -o pid=,ppid=,pgid=,command=`, which appends each process's launch
 * environment to its argv with spaces, so an argument that spells the assignment out also matches.
 */
const parsePsEnvironmentRows = (raw: string): ReadonlyMap<number, PsEnvironmentRow> => {
  const rows = new Map<number, PsEnvironmentRow>();
  for (const line of raw.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s(.*)$/.exec(line);
    if (!match) continue;
    const value = AGENT_THREAD_ASSIGNMENT.exec(match[4]!)?.[1];
    const isDevTools = DEVTOOLS_PORT_ARGUMENT.test(match[4]!);
    rows.set(Number(match[1]), {
      parent: Number(match[2]),
      mcpServer: AGENT_MCP_SERVER_ASSIGNMENT.test(match[4]!),
      group: Number(match[3]),
      threadId: value && !isDevTools ? ThreadId.make(value) : null,
      isDevTools,
    });
  }
  return rows;
};

const parsePsParents = (raw: string): ReadonlyMap<number, number> => {
  const parents = new Map<number, number>();
  for (const line of raw.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (match) parents.set(Number(match[1]), Number(match[2]));
  }
  return parents;
};

const windowsAgentListeners = (
  processes: ReadonlyMap<number, WindowsProcessEnvironment.WindowsProcessEnvironment>,
  mcpServers: ReadonlySet<number>,
  serverPid: number,
  launcherPid?: number,
): ReadonlyMap<number, AgentListener | null> =>
  new Map(
    [...processes].map(([pid, { parentPid, value, commandLine }]) => [
      pid,
      value && !DEVTOOLS_PORT_ARGUMENT.test(commandLine)
        ? {
            threadId: ThreadId.make(value),
            isAgentCli:
              isServerSpawnedChild(parentPid, serverPid, launcherPid) || mcpServers.has(pid),
          }
        : null,
    ]),
  );

/** How far above an MCP server this server is looked for: an npm CLI is `cmd`, `node`, binary. */
const WINDOWS_AGENT_CLI_ANCESTORS = 4;

const readProcListener = Effect.fnUntraced(function* (
  fileSystem: ScannerResources["fileSystem"],
  pid: number,
  launcherPid: number | undefined,
) {
  const environ = yield* fileSystem
    .readFileString(`/proc/${pid}/environ`)
    .pipe(Effect.orElseSucceed(() => null));
  const threadId = environ === null ? null : parseEnvironThread(environ);
  if (environ === null || threadId === null) return [pid, null] as const;
  const isDevTools = yield* fileSystem.readFileString(`/proc/${pid}/cmdline`).pipe(
    Effect.map((cmdline) => DEVTOOLS_PORT_ARGUMENT.test(cmdline)),
    Effect.orElseSucceed(() => false),
  );
  if (isDevTools) return [pid, null] as const;
  const readStat = (statPid: number) =>
    fileSystem.readFileString(`/proc/${statPid}/stat`).pipe(
      Effect.map(parseProcStat),
      Effect.orElseSucceed(() => null),
    );
  const readAgentCli = Effect.fnUntraced(function* (cliPid: number, mcpServer = false) {
    const stat = yield* readStat(cliPid);
    const leader = stat === null || stat.group === cliPid ? stat : yield* readStat(stat.group);
    return {
      stat,
      isAgentCli:
        isServerSpawnedChild(stat?.parent ?? null, process.pid, launcherPid) ||
        (!mcpServer && isServerSpawnedChild(leader?.parent ?? null, process.pid, launcherPid)),
    };
  });
  const mcpServer = hasEnvironMcpServer(environ);
  const { stat, isAgentCli } = yield* readAgentCli(pid, mcpServer);
  const startedByAgentCli =
    !isAgentCli && stat?.group === pid && mcpServer
      ? (yield* readAgentCli(stat.parent)).isAgentCli
      : false;
  return [pid, { threadId, isAgentCli: isAgentCli || startedByAgentCli }] as const;
});

/**
 * Ancestors below the agent CLI, nearest first. The CLI itself also starts MCP servers.
 */
const agentJobAncestors = (
  table: ReadonlyMap<number, ProcessTableRow>,
  pid: number,
  serverPid: number,
  launcherPid?: number,
): ReadonlyArray<number> => {
  const ancestors = new Set<number>();
  for (
    let row = table.get(pid);
    row !== undefined &&
    row.pid > 1 &&
    row.pid !== serverPid &&
    !ancestors.has(row.pid) &&
    !isServerSpawnedChild(row.ppid, serverPid, launcherPid);
    row = table.get(row.ppid)
  ) {
    ancestors.add(row.pid);
  }
  return [...ancestors];
};

const readPsListeners = Effect.fnUntraced(function* (
  processRunner: ScannerResources["processRunner"],
  pids: ReadonlyArray<number>,
  launcherPid: number | undefined,
) {
  const ps = (args: ReadonlyArray<string>) =>
    processRunner.run({
      command: "ps",
      args,
      timeout: Duration.millis(PS_TIMEOUT_MS),
      maxOutputBytes: PS_MAX_OUTPUT_BYTES,
    });
  const readRows = (pids: ReadonlyArray<number>) =>
    ps(["-E", "-ww", "-o", "pid=,ppid=,pgid=,command=", "-p", pids.join(",")]).pipe(
      Effect.map((result) => parsePsEnvironmentRows(result.stdout)),
    );
  const rows = new Map(yield* readRows(pids));
  const unmarked = [...rows].filter(([, row]) => row.threadId === null && !row.isDevTools);
  const processArguments = yield* MacProcessEnvironment.readMacProcessArguments(
    unmarked.map(([pid]) => pid),
  );
  for (const [pid, row] of unmarked) {
    const raw = processArguments.get(pid);
    if (raw === undefined) continue;
    rows.set(pid, {
      ...row,
      threadId: parseEnvironThread(raw),
      mcpServer: hasEnvironMcpServer(raw),
    });
  }
  // Without the native read, use the nearest marked ancestor below the agent CLI.
  const unreadable = unmarked.filter(([pid, row]) => !processArguments.has(pid) && row.parent > 1);
  if (unreadable.length > 0) {
    const table = yield* ps(["-A", "-o", "pid=,ppid=,pgid="]).pipe(
      Effect.map((result) => parseProcessTable(result.stdout)),
      Effect.orElseSucceed(() => new Map<number, ProcessTableRow>()),
    );
    const ancestors = new Map(
      unreadable.map(([pid, row]) => [
        pid,
        agentJobAncestors(table, row.parent, process.pid, launcherPid),
      ]),
    );
    const ancestorPids = [...new Set([...ancestors.values()].flat())];
    const ancestorRows =
      ancestorPids.length === 0
        ? new Map<number, PsEnvironmentRow>()
        : yield* readRows(ancestorPids).pipe(
            Effect.orElseSucceed(() => new Map<number, PsEnvironmentRow>()),
          );
    for (const [pid, row] of unreadable) {
      for (const ancestor of ancestors.get(pid) ?? []) {
        const threadId = ancestorRows.get(ancestor)?.threadId;
        if (!threadId) continue;
        rows.set(pid, { ...row, threadId });
        break;
      }
    }
  }
  const readParents = (pids: ReadonlyArray<number>) =>
    pids.length === 0
      ? Effect.succeed(new Map<number, number>())
      : ps(["-o", "pid=,ppid=", "-p", pids.join(",")]).pipe(
          Effect.map((result) => parsePsParents(result.stdout)),
          Effect.orElseSucceed(() => new Map<number, number>()),
        );
  const leaderParents = yield* readParents([
    ...new Set(
      [...rows.values()].flatMap(({ group, threadId }) =>
        threadId === null || rows.has(group) ? [] : [group],
      ),
    ),
  ]);
  const leaderParent = (group: number) =>
    rows.get(group)?.parent ?? leaderParents.get(group) ?? null;
  const starterPids = [
    ...new Set(
      [...rows].flatMap(([pid, { parent, group, threadId, mcpServer }]) =>
        threadId !== null && mcpServer && group === pid ? parent : [],
      ),
    ),
  ];
  const starters =
    starterPids.length === 0
      ? new Map<number, ProcessTableRow>()
      : yield* ps(["-o", "pid=,ppid=,pgid=", "-p", starterPids.join(",")]).pipe(
          Effect.map((result) => parseProcessTable(result.stdout)),
          Effect.orElseSucceed(() => new Map<number, ProcessTableRow>()),
        );
  const starterLeaderParents = yield* readParents([
    ...new Set([...starters.values()].flatMap((row) => (row.pgid === row.pid ? [] : row.pgid))),
  ]);
  const startedByAgentCli = (parent: number) => {
    const starter = starters.get(parent);
    return (
      starter !== undefined &&
      (isServerSpawnedChild(starter.ppid, process.pid, launcherPid) ||
        isServerSpawnedChild(
          starterLeaderParents.get(starter.pgid) ?? null,
          process.pid,
          launcherPid,
        ))
    );
  };
  return new Map<number, AgentListener | null>(
    [...rows].map(([pid, { parent, group, threadId, mcpServer }]) => [
      pid,
      threadId === null
        ? null
        : {
            threadId,
            isAgentCli:
              isServerSpawnedChild(parent, process.pid, launcherPid) ||
              (!mcpServer && isServerSpawnedChild(leaderParent(group), process.pid, launcherPid)) ||
              (mcpServer && group === pid && startedByAgentCli(parent)),
          },
    ]),
  );
});

const readAgentListeners = Effect.fnUntraced(function* (
  {
    processRunner,
    fileSystem,
    hostPlatform,
    processLauncher,
    activity,
  }: Pick<
    ScannerResources,
    "processRunner" | "fileSystem" | "hostPlatform" | "processLauncher" | "activity"
  >,
  pids: ReadonlyArray<number>,
) {
  const launcherPid = pids.length === 0 ? undefined : yield* processLauncher.currentPid;
  const environment = yield* HostProcess.Environment;
  if (pids.length === 0) return new Map<number, AgentListener | null>();
  if (hostPlatform === "linux") {
    return new Map(
      yield* Effect.forEach(pids, (pid) => readProcListener(fileSystem, pid, launcherPid), {
        concurrency: 16,
      }),
    );
  }
  if (hostPlatform === "win32") {
    const readWindowsMcpServers = Effect.fnUntraced(function* (
      processes: ReadonlyMap<number, WindowsProcessEnvironment.WindowsProcessEnvironment>,
    ) {
      const readMarks = (markPids: ReadonlyArray<number>) =>
        WindowsProcessEnvironment.queryWindowsProcessEnvironments(
          processRunner,
          environment,
          markPids,
          AGENT_MCP_SERVER_ENV,
        ).pipe(
          Effect.map((marks) => marks ?? new Map<number, never>()),
          Effect.orElseSucceed(() => new Map<number, never>()),
        );
      const marked = yield* readMarks(
        [...processes].flatMap(([pid, { value }]) => (value ? [pid] : [])),
      );
      // Each marked listener's nearest ancestor not yet read. A dev server's parent is marked too,
      // and one that exited cannot be read, so neither is taken for the MCP server.
      let ancestors = new Map(
        [...marked].flatMap(([pid, { parentPid, value }]) =>
          value === null ? [] : [[pid, parentPid] as const],
        ),
      );
      const mcpServers = new Set<number>();
      for (let depth = 0; depth < WINDOWS_AGENT_CLI_ANCESTORS && ancestors.size > 0; depth += 1) {
        const rows = yield* readMarks([...new Set(ancestors.values())]);
        const next = new Map<number, number>();
        for (const [pid, ancestor] of ancestors) {
          const row = rows.get(ancestor);
          if (row === undefined || row.value !== null) continue;
          if (isServerSpawnedChild(row.parentPid, process.pid, launcherPid)) mcpServers.add(pid);
          else next.set(pid, row.parentPid);
        }
        ancestors = next;
      }
      return mcpServers;
    });
    return yield* WindowsProcessEnvironment.queryWindowsProcessEnvironments(
      processRunner,
      environment,
      pids,
      AGENT_THREAD_ENV,
    ).pipe(
      Effect.flatMap((processes) =>
        processes === null
          ? Effect.succeed(null)
          : readWindowsMcpServers(processes).pipe(
              Effect.map((mcpServers) =>
                windowsAgentListeners(processes, mcpServers, process.pid, launcherPid),
              ),
            ),
      ),
      Effect.orElseSucceed(() => null),
      Effect.map((listeners) => {
        if (listeners !== null) return listeners;
        activity.requestedAgentScan += 1;
        return new Map<number, AgentListener | null>();
      }),
    );
  }
  return yield* readPsListeners(processRunner, pids, launcherPid).pipe(
    Effect.orElseSucceed(() => {
      activity.requestedAgentScan += 1;
      return new Map<number, AgentListener | null>();
    }),
  );
});

const readAgentThreads = Effect.fn("PortDiscovery.readAgentThreads")(function* (
  resources: ScannerResources,
  pids: ReadonlyArray<number>,
) {
  const { agentThreadsRef } = resources;
  const cached = yield* Ref.get(agentThreadsRef);
  const unread = pids.filter((pid) => !cached.has(pid));
  const read = yield* readAgentListeners(resources, unread);
  const next = new Map<number, AgentListener | null>();
  for (const pid of pids) {
    const listener = cached.has(pid) ? cached.get(pid) : read.get(pid);
    if (listener !== undefined) next.set(pid, listener);
  }
  yield* Ref.set(agentThreadsRef, next);
  return next;
});

export const makeAgentOwners = (resources: ScannerResources) => {
  const { activity } = resources;
  return Effect.fn("PortDiscovery.withAgentOwners")(function* (
    terminalOwners: ReadonlyMap<number, ServerOwner>,
    pids: ReadonlyArray<number>,
    request: number,
  ) {
    const threads = yield* readAgentThreads(
      resources,
      pids.filter((pid) => !terminalOwners.has(pid)),
    );
    activity.completedAgentScan = request;
    const owners = new Map(terminalOwners);
    for (const [pid, listener] of threads) {
      if (listener !== null && !listener.isAgentCli) {
        owners.set(pid, { terminal: null, agent: { threadId: listener.threadId } });
      }
    }
    return owners;
  });
};
