import type { PortDiscovery } from "./PortScanner.ts";
import { PS_MAX_OUTPUT_BYTES, PS_TIMEOUT_MS } from "./scannerProcessGroup.ts";
import {
  type ProcessTableRow,
  agentCommandsInGroup,
  parseEnvironmentVariables,
  parseProcessTable,
  parsePsCommandLines,
  stoppableProcessGroup,
} from "./scannerProcessGroup.ts";
import { exitedWithError } from "./scannerProcessGroup.ts";
import { type ScannerResources, isOwned } from "./scannerState.ts";
import {
  PreviewStopLocalServerError,
  type PreviewStopLocalServerInput,
} from "@t3tools/contracts/preview";
import { signalProcessGroup } from "@t3tools/provider-core/server/processGroup";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";

const STOP_GRACE_MS = 3_000;
const STOP_POLL_INTERVAL = Duration.millis(250);

export const ProcessGroupSignaler = Context.Reference<
  (pgid: number, signal: "SIGTERM" | "SIGKILL") => void
>("t3/preview/PortScanner/ProcessGroupSignaler", {
  defaultValue: () => signalProcessGroup,
});

const isNoSuchProcess = (cause: unknown): boolean =>
  typeof cause === "object" && cause !== null && "code" in cause && cause.code === "ESRCH";

export const makeStopServer = (
  {
    processRunner,
    fileSystem,
    hostPlatform,
    processLauncher,
    scanSemaphore,
    socketOwnersRef,
    agentThreadsRef,
    agentCommandStopWatchers,
    activity,
  }: ScannerResources,
  scanOnce: PortDiscovery["Service"]["scan"],
  pollIfRetained: Effect.Effect<void>,
) => {
  /** Each process's launch values for `names`; a process that cannot be read is left out. */
  const readEnvironmentVariables = Effect.fn("PortDiscovery.readEnvironmentVariables")(function* (
    pids: ReadonlyArray<number>,
    names: ReadonlyArray<string>,
  ) {
    if (hostPlatform === "linux") {
      const read = yield* Effect.forEach(pids, (pid) =>
        fileSystem.readFileString(`/proc/${pid}/environ`).pipe(
          Effect.map((raw) => [pid, parseEnvironmentVariables(raw, "\0", names)] as const),
          Effect.option,
        ),
      );
      return new Map(read.flatMap(Option.toArray));
    }
    const readCommandLines = (withEnvironment: boolean) =>
      processRunner
        .run({
          command: "ps",
          args: [
            ...(withEnvironment ? ["-E"] : []),
            "-ww",
            "-o",
            "pid=,command=",
            "-p",
            pids.join(","),
          ],
          timeout: Duration.millis(PS_TIMEOUT_MS),
          maxOutputBytes: PS_MAX_OUTPUT_BYTES,
        })
        .pipe(
          Effect.map((result) => parsePsCommandLines(result.stdout)),
          Effect.orElseSucceed(() => new Map<number, string>()),
        );
    // `ps -E` prints the environment after the arguments, so the arguments alone are read
    // separately and only what follows them counts as environment.
    const [withEnvironment, argumentsOnly] = yield* Effect.all(
      [readCommandLines(true), readCommandLines(false)],
      { concurrency: 2 },
    );
    const variables = new Map<number, ReadonlyMap<string, string>>();
    for (const [pid, line] of withEnvironment) {
      const commandLine = argumentsOnly.get(pid);
      if (!commandLine || !line.startsWith(commandLine)) continue;
      const environment = line.slice(commandLine.length);
      if (environment !== "" && !/^\s/.test(environment)) continue;
      variables.set(pid, parseEnvironmentVariables(environment, /\s+/, names));
    }
    return variables;
  });

  const agentCommandStops = Effect.fn("PortDiscovery.agentCommandStops")(function* (
    leader: ProcessTableRow | undefined,
  ) {
    const watchers = [...agentCommandStopWatchers];
    if (leader === undefined || watchers.length === 0) return [];
    const names = [...new Set(watchers.map((watcher) => watcher.variable))];
    const commands = agentCommandsInGroup(
      yield* readEnvironmentVariables([leader.pid, leader.ppid], names),
      leader,
    );
    return watchers.flatMap((watcher) => {
      const command = commands.get(watcher.variable);
      return command === undefined ? [] : [{ watcher, command }];
    });
  });

  // Fails when `ps` does, so an empty table never reads as every process having exited.
  const readProcessTable = Effect.suspend(() =>
    processRunner.run({
      command: "ps",
      args: ["-A", "-o", "pid=,ppid=,pgid="],
      timeout: Duration.millis(PS_TIMEOUT_MS),
      maxOutputBytes: PS_MAX_OUTPUT_BYTES,
    }),
  ).pipe(
    Effect.mapError((cause) => new PreviewStopLocalServerError({ reason: "signal-failed", cause })),
    Effect.filterOrFail(
      (result) => !exitedWithError(result),
      () => new PreviewStopLocalServerError({ reason: "signal-failed" }),
    ),
    Effect.map((result) => parseProcessTable(result.stdout)),
  );

  const signalUntilStopped = Effect.fn("PortDiscovery.signalUntilStopped")(function* (
    input: PreviewStopLocalServerInput,
  ) {
    if (hostPlatform === "win32") {
      return yield* new PreviewStopLocalServerError({ reason: "unsupported" });
    }
    // A socket can outlive its cached owner. Wait for any in-flight scan before invalidating
    // that owner, so the /proc fallback confirms who holds it before a signal is sent.
    yield* scanSemaphore.withPermits(1)(
      Ref.update(
        socketOwnersRef,
        (owners) => new Map([...owners].filter(([, owner]) => owner.pid !== input.pid)),
      ),
    );
    // The pid comes from a client, so only a server this scan attributes to a thread is signaled,
    // from its environment as read now.
    yield* Ref.update(agentThreadsRef, (threads) => {
      const next = new Map(threads);
      next.delete(input.pid);
      return next;
    });
    activity.requestedAgentScan += 1;
    const listed = (yield* scanOnce()).some(
      (server) => server.pid === input.pid && server.port === input.port && isOwned(server),
    );
    if (!listed) return yield* new PreviewStopLocalServerError({ reason: "not-found" });
    const table = yield* readProcessTable;
    // It exited after the scan, so there is nothing left to stop.
    if (!table.has(input.pid)) return;
    const group = stoppableProcessGroup(
      table,
      input.pid,
      process.pid,
      yield* processLauncher.currentPid,
    );
    if (group === null) return yield* new PreviewStopLocalServerError({ reason: "shared-group" });
    const signalGroupFn = yield* ProcessGroupSignaler;
    // False when the whole group already exited.
    const signalGroup = (signal: "SIGTERM" | "SIGKILL") =>
      Effect.suspend(() => {
        try {
          signalGroupFn(group, signal);
          return Effect.succeed(true);
        } catch (cause) {
          return isNoSuchProcess(cause)
            ? Effect.succeed(false)
            : Effect.fail(new PreviewStopLocalServerError({ reason: "signal-failed", cause }));
        }
      });
    // Told before the signal, since the CLI can report the exit before a later step runs.
    const commandStops = yield* agentCommandStops(table.get(group));
    yield* Effect.forEach(commandStops, ({ watcher, command }) => watcher.onStop(command), {
      discard: true,
    });
    const abandonCommandStops = Effect.forEach(
      commandStops,
      ({ watcher, command }) => watcher.onStopAbandoned(command),
      { discard: true },
    );
    if (!(yield* signalGroup("SIGTERM").pipe(Effect.tapError(() => abandonCommandStops)))) {
      return yield* abandonCommandStops;
    }
    // While one of the group's original members is still in it, the group has not been reused,
    // so SIGKILL goes only to the job that ignored SIGTERM.
    const members = [...table.values()].filter((row) => row.pgid === group).map((row) => row.pid);
    const jobRunning = readProcessTable.pipe(
      Effect.map((current) => members.some((pid) => current.get(pid)?.pgid === group)),
      Effect.orElseSucceed(() => false),
    );
    const deadline = (yield* Clock.currentTimeMillis) + STOP_GRACE_MS;
    while ((yield* Clock.currentTimeMillis) < deadline) {
      yield* Effect.sleep(STOP_POLL_INTERVAL);
      if (!(yield* jobRunning)) return;
    }
    yield* signalGroup("SIGKILL");
  });

  const stopServer: PortDiscovery["Service"]["stopServer"] = (input) =>
    // Subscribers see the server leave now rather than on the next poll.
    signalUntilStopped(input).pipe(Effect.andThen(pollIfRetained));

  return stopServer;
};
