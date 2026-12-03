import * as WindowsTcpListeners from "../process/windowsTcpListeners.ts";
import * as ProcessRunner from "../processRunner.ts";
import type { PortDiscovery } from "./PortScanner.ts";
import { makeAgentOwners } from "./scannerAgents.ts";
import { lsofProcessIds, parseLsofOutput, parseSsListenerOutput } from "./scannerListeners.ts";
import { makeProcScan } from "./scannerProc.ts";
import {
  type WebProbeSnapshot,
  normalizeConfiguredUrls,
  projectWebProbeSnapshot,
} from "./scannerSnapshot.ts";
import { type ScannerResources, type ServerOwner } from "./scannerState.ts";
import { makeWebProbe } from "./scannerWebProbe.ts";
import { discoveredWindowsListeners, makeWindowsProcessNames } from "./scannerWindows.ts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";

const LSOF_TIMEOUT_MS = 5_000;

const SS_TIMEOUT_MS = 5_000;

const isCompleteListenerProbe = (result: ProcessRunner.ProcessRunOutput): boolean =>
  result.code === 0 && !result.timedOut && !result.stdoutTruncated && !result.stdoutInvalidUtf8;

const isCommandNotFound = (error: ProcessRunner.ProcessSpawnError): boolean =>
  PlatformError.isPlatformError(error.cause) && error.cause.reason._tag === "NotFound";

export const makeScan = (resources: ScannerResources) => {
  const {
    hostPlatform,
    processRunner,
    stateRef,
    listenerDiscovery,
    activity,
    agentThreadsRef,
    lsofMissingRef,
    lsofCommand,
    scanSemaphore,
  } = resources;
  const withAgentOwners = makeAgentOwners(resources);
  const scanProcListeners = makeProcScan(resources);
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
    configuredUrls: ReadonlyArray<string>,
  ) {
    const fromProc = yield* scanProcListeners(resolveOwners);
    if (fromProc !== null) return yield* probeWebServers(fromProc, configuredUrls);
    if (hostPlatform === "linux") {
      const recoverSsProbeFailure = recoverProcessProbeFailure("ss-listeners");
      const ssResult = yield* processRunner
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
            const processIds = [...result.stdout.matchAll(/pid=(\d+)/gu)].map((match) =>
              Number(match[1]),
            );
            return resolveOwners(processIds).pipe(
              Effect.map((owners) => parseSsListenerOutput(result.stdout, owners)),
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
      if (ssResult !== null) return yield* probeWebServers(ssResult, configuredUrls);
    }
    return yield* probeWebServers([], configuredUrls);
  });

  // Routine polling helpers share operation/probe spans instead of tracing every tick.
  const scanUnlocked = Effect.fnUntraced(function* (configuredUrls: ReadonlyArray<string>) {
    if (!listenerDiscovery) return yield* probeWebServers([], configuredUrls);
    const state = yield* Ref.get(stateRef);
    const terminalOwners = new Map<number, ServerOwner>();
    for (const registration of state.terminalProcesses.values()) {
      for (const processId of registration.processIds) {
        terminalOwners.set(processId, { terminal: registration.owner, agent: null });
      }
    }
    // A server an agent started can outlive the agent, so listeners are read while the last scan
    // still found one.
    const agentsPossible =
      hostPlatform !== "win32" &&
      (activity.runningAgents > 0 ||
        activity.agentScanPending ||
        [...(yield* Ref.get(agentThreadsRef)).values()].some((threadId) => threadId !== null));
    if (terminalOwners.size === 0 && configuredUrls.length === 0 && !agentsPossible) {
      return { discovered: [], configured: new Map() } satisfies WebProbeSnapshot;
    }
    const resolveOwners = (pids: ReadonlyArray<number>) =>
      agentsPossible ? withAgentOwners(terminalOwners, pids) : Effect.succeed(terminalOwners);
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
    const fromProc = yield* scanProcListeners(resolveOwners);
    if (fromProc !== null) return yield* probeWebServers(fromProc, configuredUrls);
    const recoverLsofProbeFailure = recoverProcessProbeFailure("lsof");
    if (yield* Ref.get(lsofMissingRef)) return yield* scanFallback(resolveOwners, configuredUrls);
    const lsofResult = yield* processRunner
      .run({
        command: lsofCommand,
        args: ["-iTCP", "-sTCP:LISTEN", "-P", "-n", "-F", "pcn"],
        timeout: Duration.millis(LSOF_TIMEOUT_MS),
        // Partial output could hide another app's listener on an owned port.
        maxOutputBytes: 1024 * 1024,
      })
      .pipe(
        // Partial output can omit a second owner of the same port.
        Effect.flatMap((result) =>
          isCompleteListenerProbe(result)
            ? resolveOwners(lsofProcessIds(result.stdout)).pipe(
                Effect.map((owners) => parseLsofOutput(result.stdout, owners)),
              )
            : Effect.succeed(null),
        ),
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
    if (lsofResult !== null) return yield* probeWebServers(lsofResult, configuredUrls);
    return yield* scanFallback(resolveOwners, configuredUrls);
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

  return { scanOnce, scanSnapshot };
};
