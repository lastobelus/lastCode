import * as WindowsTcpListeners from "../process/windowsTcpListeners.ts";
import * as ProcessRunner from "../processRunner.ts";
import type { PortDiscovery } from "./PortScanner.ts";
import { makeAgentOwners } from "./scannerAgents.ts";
import { lsofProcessIds, parseLsofOutput, readSsListeners } from "./scannerListeners.ts";
import { makeProcScan } from "./scannerProc.ts";
import {
  type WebProbeSnapshot,
  normalizeConfiguredUrls,
  projectWebProbeSnapshot,
} from "./scannerSnapshot.ts";
import {
  clearScannerOwnerCaches,
  type ScannerResources,
  type ScannerState,
  type ServerOwner,
} from "./scannerState.ts";
import { makeWebProbe } from "./scannerWebProbe.ts";
import { discoveredWindowsListeners, makeWindowsProcessNames } from "./scannerWindows.ts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";

const LSOF_TIMEOUT_MS = 5_000;
// Node raises RLIMIT_NOFILE and children inherit it. macOS lsof closes every fd up to the
// limit, so cap it before exec to avoid millions of failed close() calls logged by auditd.
// Check lookup first: macOS sh can otherwise report 126 for a missing command on an empty PATH.
const LSOF_PROBE_SCRIPT =
  'command -v "$0" >/dev/null || exit 127; ulimit -n 256 2>/dev/null; exec "$0" "$@"';
const SHELL_COMMAND_NOT_FOUND = 127;

const SS_TIMEOUT_MS = 5_000;

const isCompleteListenerProbe = (result: ProcessRunner.ProcessRunOutput): boolean =>
  result.code === 0 && !result.timedOut && !result.stdoutTruncated && !result.stdoutInvalidUtf8;

const isCommandNotFound = (error: ProcessRunner.ProcessSpawnError): boolean =>
  PlatformError.isPlatformError(error.cause) && error.cause.reason._tag === "NotFound";

export const makeScan = Effect.fnUntraced(function* (resources: ScannerResources) {
  const {
    hostPlatform,
    processRunner,
    stateRef,
    listenerDiscovery,
    activity,
    agentThreadsRef,
    lsofMissingRef,
    lsofCommand,
    lsofSemaphore,
    scanSemaphore,
  } = resources;
  const withAgentOwners = makeAgentOwners(resources);
  const scanProcListeners = yield* makeProcScan(resources);
  const probeWebServers = makeWebProbe(resources);
  const withWindowsProcessNames = makeWindowsProcessNames(resources);
  const recoverProcessProbeFailure =
    (probe: "lsof" | "ss-listeners" | "windows-listeners" | "windows-netstat") =>
    (error: ProcessRunner.ProcessRunError) =>
      Effect.logDebug("preview port process probe failed; trying the next available probe", {
        cause: error,
        probe,
        platform: hostPlatform,
      }).pipe(Effect.as(null));

  const scanFallback = Effect.fn("PortDiscovery.scanFallback")(function* (
    resolveOwners: (pids: ReadonlyArray<number>) => Effect.Effect<ReadonlyMap<number, ServerOwner>>,
  ) {
    const fromProc = yield* scanProcListeners(resolveOwners);
    if (fromProc !== null) return fromProc;
    if (hostPlatform !== "linux") return null;
    const recoverSsProbeFailure = recoverProcessProbeFailure("ss-listeners");
    return yield* processRunner
      .run({
        command: "ss",
        args: ["-H", "-ltnp"],
        timeout: Duration.millis(SS_TIMEOUT_MS),
        maxOutputBytes: 1024 * 1024,
        outputMode: "truncate",
      })
      .pipe(
        Effect.flatMap((result) => {
          if (!isCompleteListenerProbe(result)) return Effect.succeed(null);
          const snapshot = readSsListeners(result.stdout);
          return resolveOwners(snapshot.processIds).pipe(
            Effect.map((owners) => ({ listeners: snapshot.servers(owners), owners })),
          );
        }),
        Effect.catchTags({
          ProcessSpawnError: recoverSsProbeFailure,
          ProcessStdinError: recoverSsProbeFailure,
          ProcessOutputLimitError: recoverSsProbeFailure,
          ProcessReadError: recoverSsProbeFailure,
          ProcessTimeoutError: recoverSsProbeFailure,
        }),
      );
  });

  const terminalOwnersOf = (state: ScannerState) => {
    const terminalOwners = new Map<number, ServerOwner>();
    for (const registration of state.terminalProcesses.values()) {
      for (const processId of registration.processIds) {
        terminalOwners.set(processId, { terminal: registration.owner, agent: null });
      }
    }
    return terminalOwners;
  };

  const scanUnixListeners = Effect.fnUntraced(function* (
    resolveOwners: (pids: ReadonlyArray<number>) => Effect.Effect<ReadonlyMap<number, ServerOwner>>,
  ) {
    const fromProc = yield* scanProcListeners(resolveOwners);
    if (fromProc !== null) return fromProc;
    const recoverLsofProbeFailure = recoverProcessProbeFailure("lsof");
    if (yield* Ref.get(lsofMissingRef)) return yield* scanFallback(resolveOwners);
    const lsofResult = yield* processRunner
      .run({
        command: "/bin/sh",
        args: [
          "-c",
          LSOF_PROBE_SCRIPT,
          lsofCommand,
          "-iTCP",
          "-sTCP:LISTEN",
          "-P",
          "-n",
          "-F",
          "pcn",
        ],
        pollSemaphore: lsofSemaphore,
        timeout: Duration.millis(LSOF_TIMEOUT_MS),
        // Partial output could hide another app's listener on an owned port.
        maxOutputBytes: 1024 * 1024,
      })
      .pipe(
        // Partial output can omit a second owner of the same port.
        Effect.flatMap((result) => {
          if (result.code === SHELL_COMMAND_NOT_FOUND) {
            return Ref.set(lsofMissingRef, true).pipe(Effect.as(null));
          }
          if (!isCompleteListenerProbe(result)) return Effect.succeed(null);
          return resolveOwners(lsofProcessIds(result.stdout)).pipe(
            Effect.map((owners) => ({
              listeners: parseLsofOutput(result.stdout, owners),
              owners,
            })),
          );
        }),
        Effect.catchTags({
          ProcessSpawnError: (error) =>
            (isCommandNotFound(error) ? Ref.set(lsofMissingRef, true) : Effect.void).pipe(
              Effect.andThen(recoverLsofProbeFailure(error)),
            ),
          ProcessStdinError: recoverLsofProbeFailure,
          ProcessOutputLimitError: recoverLsofProbeFailure,
          ProcessReadError: recoverLsofProbeFailure,
          ProcessTimeoutError: recoverLsofProbeFailure,
        }),
      );
    return lsofResult ?? (yield* scanFallback(resolveOwners));
  });

  // Routine polling helpers share operation/probe spans instead of tracing every tick.
  const scanUnlocked = Effect.fnUntraced(function* (configuredUrls: ReadonlyArray<string>) {
    if (!listenerDiscovery) return yield* probeWebServers([], configuredUrls);
    const terminalOwners = terminalOwnersOf(yield* Ref.get(stateRef));
    // A server an agent started can outlive the agent, so listeners are read while the last scan
    // still found one.
    const agentsPossible =
      hostPlatform !== "win32" &&
      (activity.runningAgents > 0 ||
        activity.requestedAgentScan !== activity.completedAgentScan ||
        [...(yield* Ref.get(agentThreadsRef)).values()].some((threadId) => threadId !== null));
    if (terminalOwners.size === 0 && configuredUrls.length === 0 && !agentsPossible) {
      return { discovered: [], configured: new Map() } satisfies WebProbeSnapshot;
    }
    const request = activity.requestedAgentScan;
    const resolveOwners = (pids: ReadonlyArray<number>) =>
      agentsPossible
        ? withAgentOwners(terminalOwners, pids, request)
        : Effect.succeed(terminalOwners);
    if (hostPlatform === "win32") {
      const recoverWindowsProbeFailure = recoverProcessProbeFailure("windows-listeners");
      const listeners = yield* WindowsTcpListeners.queryWindowsTcpListeners(
        processRunner,
        "netstat.exe",
      ).pipe(
        Effect.map((snapshot) =>
          snapshot === null ? null : discoveredWindowsListeners(snapshot, terminalOwners),
        ),
        Effect.catchTags({
          ProcessSpawnError: recoverWindowsProbeFailure,
          ProcessStdinError: recoverWindowsProbeFailure,
          ProcessOutputLimitError: recoverWindowsProbeFailure,
          ProcessReadError: recoverWindowsProbeFailure,
          ProcessTimeoutError: recoverWindowsProbeFailure,
        }),
      );
      return yield* withWindowsProcessNames(
        yield* probeWebServers(listeners ?? [], configuredUrls),
      );
    }
    const snapshot = yield* scanUnixListeners(resolveOwners);
    return yield* probeWebServers(snapshot?.listeners ?? [], configuredUrls);
  });

  const clearOwnerCaches = clearScannerOwnerCaches(resources);
  const hasAgentServerForThreads: PortDiscovery["Service"]["hasAgentServerForThreads"] = Effect.fn(
    "PortDiscovery.hasAgentServerForThreads",
  )(function* (threadIds) {
    if (threadIds.size === 0 || !listenerDiscovery) return false;
    return yield* scanSemaphore.withPermits(1)(
      Effect.gen(function* () {
        const terminalOwners = terminalOwnersOf(yield* Ref.get(stateRef));
        // Re-read ownership even while retained: a reused PID must not pin a session.
        yield* clearOwnerCaches;
        const request = activity.requestedAgentScan;
        const resolveOwners = (pids: ReadonlyArray<number>) =>
          withAgentOwners(terminalOwners, pids, request);
        // Inspect per-PID owners before presentation port deduplication so two listeners sharing
        // a port (e.g. IPv4 vs IPv6 or an unowned sibling) never mask a live agent server.
        const owners =
          hostPlatform === "win32"
            ? yield* WindowsTcpListeners.queryWindowsTcpListeners(
                processRunner,
                "netstat.exe",
              ).pipe(
                Effect.orElseSucceed(() => null),
                Effect.flatMap((listeners) =>
                  listeners === null
                    ? Effect.succeed(new Map<number, ServerOwner>())
                    : resolveOwners([
                        ...new Set(listeners.flatMap(({ pid }) => (pid === null ? [] : [pid]))),
                      ]),
                ),
              )
            : ((yield* scanUnixListeners(resolveOwners))?.owners ?? new Map<number, ServerOwner>());
        return [...owners.values()].some(
          (owner) =>
            owner.terminal === null && owner.agent != null && threadIds.has(owner.agent.threadId),
        );
      }).pipe(
        Effect.ensuring(
          Effect.gen(function* () {
            // Unretained caches are not polled, so leave nothing for the next check to trust.
            if ((yield* Ref.get(stateRef)).retainCount === 0) yield* clearOwnerCaches;
          }),
        ),
      ),
    );
  });

  const scanSnapshot = (configuredUrls: ReadonlyArray<string>) =>
    scanSemaphore.withPermits(1)(scanUnlocked(configuredUrls));

  const scanOnce: PortDiscovery["Service"]["scan"] = (configuredUrls = []) => {
    const normalized = normalizeConfiguredUrls(configuredUrls);
    return scanSnapshot(normalized).pipe(
      Effect.map((snapshot) => projectWebProbeSnapshot(snapshot, normalized)),
      Effect.withSpan("PortDiscovery.scan"),
    );
  };

  return { scanOnce, scanSnapshot, hasAgentServerForThreads };
});
