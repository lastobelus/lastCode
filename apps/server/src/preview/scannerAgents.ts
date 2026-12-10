import * as WindowsProcessEnvironment from "../process/windowsProcessEnvironment.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { PS_TIMEOUT_MS, PS_MAX_OUTPUT_BYTES, isServerSpawnedChild } from "./scannerProcessGroup.ts";
import { type AgentListener, type ScannerResources, type ServerOwner } from "./scannerState.ts";
import { ThreadId } from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";

/**
 * Agents launch with this set to their thread, and every job they start inherits it, so a
 * server stays attributed after its launching shell exits or the agent settles.
 */
export const AGENT_THREAD_ENV = "T3CODE_THREAD_ID";

const AGENT_THREAD_ASSIGNMENT = new RegExp(`(?:^|\\s)${AGENT_THREAD_ENV}=(\\S+)`);

/** A browser an agent's tool drives listens only for DevTools, which is not a page to preview. */
const DEVTOOLS_PORT_ARGUMENT = /(?:^|[\s\0])--remote-debugging-port=/;

/** Reads `/proc/<pid>/environ`, whose entries are NUL-separated. */
const parseProcEnvironThread = (raw: string): ThreadId | null => {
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
    rows.set(Number(match[1]), {
      parent: Number(match[2]),
      group: Number(match[3]),
      threadId: value && !DEVTOOLS_PORT_ARGUMENT.test(match[4]!) ? ThreadId.make(value) : null,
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
  serverPid: number,
  launcherPid?: number,
): ReadonlyMap<number, AgentListener | null> =>
  new Map(
    [...processes].map(([pid, { parentPid, value, commandLine }]) => [
      pid,
      value && !DEVTOOLS_PORT_ARGUMENT.test(commandLine)
        ? {
            threadId: ThreadId.make(value),
            isAgentCli: isServerSpawnedChild(parentPid, serverPid, launcherPid),
          }
        : null,
    ]),
  );

const readProcListener = Effect.fnUntraced(function* (
  fileSystem: ScannerResources["fileSystem"],
  pid: number,
  launcherPid: number | undefined,
) {
  const threadId = yield* fileSystem.readFileString(`/proc/${pid}/environ`).pipe(
    Effect.map(parseProcEnvironThread),
    Effect.orElseSucceed(() => null),
  );
  if (threadId === null) return [pid, null] as const;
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
  const stat = yield* readStat(pid);
  const leader = stat === null || stat.group === pid ? stat : yield* readStat(stat.group);
  return [
    pid,
    {
      threadId,
      isAgentCli:
        isServerSpawnedChild(stat?.parent ?? null, process.pid, launcherPid) ||
        isServerSpawnedChild(leader?.parent ?? null, process.pid, launcherPid),
    },
  ] as const;
});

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
  const rows = parsePsEnvironmentRows(
    (yield* ps(["-E", "-ww", "-o", "pid=,ppid=,pgid=,command=", "-p", pids.join(",")])).stdout,
  );
  const leaders = [
    ...new Set(
      [...rows.values()].flatMap(({ group, threadId }) =>
        threadId === null || rows.has(group) ? [] : [group],
      ),
    ),
  ];
  const leaderParents =
    leaders.length === 0
      ? new Map<number, number>()
      : yield* ps(["-o", "pid=,ppid=", "-p", leaders.join(",")]).pipe(
          Effect.map((result) => parsePsParents(result.stdout)),
          Effect.orElseSucceed(() => new Map<number, number>()),
        );
  const leaderParent = (group: number) =>
    rows.get(group)?.parent ?? leaderParents.get(group) ?? null;
  return new Map<number, AgentListener | null>(
    [...rows].map(([pid, { parent, group, threadId }]) => [
      pid,
      threadId === null
        ? null
        : {
            threadId,
            isAgentCli:
              isServerSpawnedChild(parent, process.pid, launcherPid) ||
              isServerSpawnedChild(leaderParent(group), process.pid, launcherPid),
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
    return yield* WindowsProcessEnvironment.queryWindowsProcessEnvironments(
      processRunner,
      environment,
      pids,
      AGENT_THREAD_ENV,
    ).pipe(
      Effect.map((processes) =>
        processes === null ? null : windowsAgentListeners(processes, process.pid, launcherPid),
      ),
      Effect.orElseSucceed(() => null),
      Effect.map((listeners) => {
        if (listeners !== null) return listeners;
        activity.agentScanPending = true;
        return new Map<number, AgentListener | null>();
      }),
    );
  }
  return yield* readPsListeners(processRunner, pids, launcherPid).pipe(
    Effect.orElseSucceed(() => {
      activity.agentScanPending = true;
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
  ) {
    // Runs only once a listener snapshot exists, so a failed read leaves the scan pending.
    activity.agentScanPending = false;
    const threads = yield* readAgentThreads(
      resources,
      pids.filter((pid) => !terminalOwners.has(pid)),
    );
    const owners = new Map(terminalOwners);
    for (const [pid, listener] of threads) {
      if (listener !== null && !listener.isAgentCli) {
        owners.set(pid, { terminal: null, agent: { threadId: listener.threadId } });
      }
    }
    return owners;
  });
};
