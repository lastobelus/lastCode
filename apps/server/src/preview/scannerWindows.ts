import * as WindowsProcessNames from "../process/windowsProcessNames.ts";
import * as WindowsTcpListeners from "../process/windowsTcpListeners.ts";
import { exitedWithError } from "./scannerProcessGroup.ts";
import type { WebProbeSnapshot } from "./scannerSnapshot.ts";
import { type ScannerResources, type ServerOwner, UNOWNED } from "./scannerState.ts";
import type { DiscoveredLocalServer } from "@t3tools/contracts/preview";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { windowsSystem32Path } from "@t3tools/shared/windowsSystem";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";

const WINDOWS_LISTENER_TIMEOUT_MS = 5_000;

/** Bounds how long a cached Windows image name can outlive its process if Windows reuses the PID. */
const WINDOWS_PROCESS_NAME_TTL_MS = Duration.toMillis(Duration.seconds(60));
const WINDOWS_PROCESS_NAME_CONCURRENCY = 4;

const parseTasklistProcessName = (raw: string, pid: number): string | null => {
  for (const line of raw.split(/\r?\n/g)) {
    const match = /^"([^"]*)","(\d+)"/.exec(line.trim());
    if (match && Number(match[2]) === pid) return match[1]!.replace(/\.exe$/i, "") || null;
  }
  return null;
};

export const discoveredWindowsListeners = (
  listeners: ReadonlyArray<WindowsTcpListeners.WindowsTcpListener>,
  owners: ReadonlyMap<number, ServerOwner>,
): ReadonlyArray<DiscoveredLocalServer> => {
  const seen = new Map<number, DiscoveredLocalServer>();
  for (const { port, pid } of listeners) {
    const owner = pid === null ? undefined : owners.get(pid);
    const existing = seen.get(port);
    if (existing) {
      if (owner === undefined) seen.set(port, { ...existing, ...UNOWNED });
      continue;
    }
    seen.set(port, {
      host: "localhost",
      port,
      url: `http://localhost:${port}`,
      processName: null,
      pid,
      ...(owner ?? UNOWNED),
    });
  }
  return [...seen.values()].toSorted((left, right) => left.port - right.port);
};

export const makeWindowsProcessNames = ({
  processRunner,
  windowsProcessNamesRef,
}: ScannerResources) => {
  // Query visible server process names via FFI, falling back to tasklist for inaccessible PIDs.
  const withWindowsProcessNames = Effect.fn("PortDiscovery.withWindowsProcessNames")(function* (
    snapshot: WebProbeSnapshot,
  ) {
    const servers = [...snapshot.discovered, ...snapshot.configured.values()];
    const pids = new Set(servers.flatMap((server) => (server.pid === null ? [] : [server.pid])));
    const nowMillis = yield* Clock.currentTimeMillis;
    const cached = [...(yield* Ref.get(windowsProcessNamesRef))].filter(
      ([pid, entry]) => pids.has(pid) && entry.expiresAtMillis > nowMillis,
    );
    const cachedPids = new Set(cached.map(([pid]) => pid));
    const expiresAtMillis = nowMillis + WINDOWS_PROCESS_NAME_TTL_MS;
    const tasklist = windowsSystem32Path(yield* HostProcess.Environment, "tasklist.exe");
    const missingPids = [...pids].filter((pid) => !cachedPids.has(pid));
    const nativeNames = yield* WindowsProcessNames.readWindowsProcessNamesNative(missingPids);
    const fetched = yield* Effect.forEach(
      missingPids.filter((pid) => !nativeNames.has(pid)),
      (pid) =>
        processRunner
          .run({
            command: tasklist,
            args: ["/FO", "CSV", "/NH", "/FI", `PID eq ${pid}`],
            timeout: Duration.millis(WINDOWS_LISTENER_TIMEOUT_MS),
            maxOutputBytes: 64 * 1024,
          })
          .pipe(
            Effect.map((result) =>
              exitedWithError(result)
                ? []
                : [
                    [
                      pid,
                      { name: parseTasklistProcessName(result.stdout, pid), expiresAtMillis },
                    ] as const,
                  ],
            ),
            Effect.orElseSucceed(() => []),
          ),
      { concurrency: WINDOWS_PROCESS_NAME_CONCURRENCY },
    );
    const native = [...nativeNames].map(([pid, name]) => [pid, { name, expiresAtMillis }] as const);
    const names = new Map([...cached, ...native, ...fetched.flat()]);
    yield* Ref.set(windowsProcessNamesRef, names);
    const withName = (server: DiscoveredLocalServer): DiscoveredLocalServer =>
      server.pid === null || server.processName !== null
        ? server
        : { ...server, processName: names.get(server.pid)?.name ?? null };
    return {
      discovered: snapshot.discovered.map(withName),
      configured: new Map([...snapshot.configured].map(([key, server]) => [key, withName(server)])),
    } satisfies WebProbeSnapshot;
  });

  return withWindowsProcessNames;
};
