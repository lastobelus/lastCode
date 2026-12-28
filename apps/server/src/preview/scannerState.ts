import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ProcessLauncher from "../process/ProcessLauncher.ts";
import * as ProcessRunner from "../processRunner.ts";
import type { AgentCommandStopWatcher } from "./PortScanner.ts";
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import type { DiscoveredLocalServer } from "@t3tools/contracts/preview";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as HttpClient from "effect/http/HttpClient";

/** `0` turns off listener discovery; configured preview URLs are still probed. */
const PORT_DISCOVERY_ENV = "T3CODE_PORT_DISCOVERY";

export type Listener = (servers: ReadonlyArray<DiscoveredLocalServer>) => Effect.Effect<void>;

interface ListenerSubscription {
  readonly configuredUrls: ReadonlyArray<string>;
  readonly lastSnapshot: ReadonlyArray<DiscoveredLocalServer>;
}

export interface ScannerState {
  readonly listeners: ReadonlyMap<Listener, ListenerSubscription>;
  readonly terminalProcesses: ReadonlyMap<
    string,
    {
      readonly owner: TerminalProcessOwner;
      readonly processIds: ReadonlySet<number>;
    }
  >;
  readonly retainCount: number;
}

interface TerminalProcessOwner {
  readonly threadId: ThreadId;
  readonly terminalId: string;
}

export type ServerOwner = Pick<DiscoveredLocalServer, "terminal" | "agent">;

export const UNOWNED: ServerOwner = { terminal: null, agent: null };

export const isOwned = (server: DiscoveredLocalServer): boolean =>
  server.terminal !== null || (server.agent ?? null) !== null;

interface WebProbeCacheEntry {
  readonly pid: number | null;
  readonly isWeb: boolean;
  readonly isResource: boolean;
  readonly expiresAtMillis: number;
}

/**
 * A listener with an agent thread in its environment. An agent CLI is spawned directly by this
 * server or its Linux process launcher and has that environment too, but its own ports are not
 * servers it started.
 */
export interface AgentListener {
  readonly threadId: ThreadId;
  readonly isAgentCli: boolean;
}

export const makeScannerResources = Effect.gen(function* () {
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const fileSystem = yield* FileSystem.FileSystem;
  const hostPlatform = yield* HostProcess.Platform;
  const listenerDiscovery = (yield* HostProcess.Environment)[PORT_DISCOVERY_ENV] !== "0";
  // Daemons cannot assume an interactive shell's PATH includes macOS system tools.
  // HTTP readiness alone never establishes terminal ownership; keep fallback probes unattributed.
  const lsofCommand =
    hostPlatform === "darwin" &&
    (yield* fileSystem.exists("/usr/sbin/lsof").pipe(Effect.orElseSucceed(() => false)))
      ? "/usr/sbin/lsof"
      : "lsof";
  const httpClient = (yield* HttpClient.HttpClient).pipe(HttpClient.withScope);
  const backgroundPolicy = yield* BackgroundPolicy.BackgroundPolicy;
  const processLauncher = yield* ProcessLauncher.ProcessLauncher;
  const loopbackHttpsAgent = yield* NodeHttpClient.makeAgent({ rejectUnauthorized: false });
  const loopbackHttpsClient = (yield* NodeHttpClient.makeNodeHttp.pipe(
    Effect.provideService(NodeHttpClient.HttpAgent, loopbackHttpsAgent),
  )).pipe(HttpClient.withScope);
  const stateRef = yield* Ref.make<ScannerState>({
    listeners: new Map(),
    terminalProcesses: new Map(),
    retainCount: 0,
  });
  const webProbeCacheRef = yield* Ref.make<ReadonlyMap<string, WebProbeCacheEntry>>(new Map());
  const scanSemaphore = yield* Semaphore.make(1);
  const lsofSemaphore = yield* Semaphore.make(1);
  const lsofMissingRef = yield* Ref.make(false);
  const windowsProcessNamesRef = yield* Ref.make<
    ReadonlyMap<number, { readonly name: string | null; readonly expiresAtMillis: number }>
  >(new Map());
  const socketOwnersRef = yield* Ref.make<
    ReadonlyMap<string, { readonly pid: number; readonly processName: string | null }>
  >(new Map());
  const socketOwnerMissesRef = yield* Ref.make<ReadonlyMap<string, number>>(new Map());
  // Each current listener pid's agent thread, or null without one. A process keeps its launch
  // environment, so a pid is read once while it listens. Cleared while no client retains the
  // scanner, since unscanned pids can be reused.
  const agentThreadsRef = yield* Ref.make<ReadonlyMap<number, AgentListener | null>>(new Map());
  const agentCommandStopWatchers = new Set<AgentCommandStopWatcher>();

  // Servers can outlive an agent or restart. Each scan covers requests made before its
  // socket snapshot, so an agent exit during a scan needs another.
  const activity = { runningAgents: 0, requestedAgentScan: 1, completedAgentScan: 0 };
  return {
    processRunner,
    fileSystem,
    hostPlatform,
    listenerDiscovery,
    lsofCommand,
    httpClient,
    backgroundPolicy,
    processLauncher,
    loopbackHttpsClient,
    stateRef,
    webProbeCacheRef,
    scanSemaphore,
    lsofSemaphore,
    lsofMissingRef,
    windowsProcessNamesRef,
    socketOwnersRef,
    socketOwnerMissesRef,
    agentThreadsRef,
    agentCommandStopWatchers,
    activity,
  };
});
export type ScannerResources = Effect.Success<typeof makeScannerResources>;

export const clearScannerOwnerCaches = Effect.fn("PortDiscovery.clearOwnerCaches")(function* ({
  socketOwnersRef,
  socketOwnerMissesRef,
  agentThreadsRef,
  activity,
}: ScannerResources) {
  yield* Ref.set(socketOwnersRef, new Map());
  yield* Ref.set(socketOwnerMissesRef, new Map());
  const threads = yield* Ref.getAndSet(agentThreadsRef, new Map());
  if ([...threads.values()].some((listener) => listener !== null)) activity.requestedAgentScan += 1;
});
