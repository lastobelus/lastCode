/**
 * Probe only terminal-owned listeners and configured URLs; publish bounded HTML/redirect successes.
 * Listener identity keys discovery caches; configured URLs retry failures on the next scan.
 * A scoped retain count gates polling; missing listener sources leave only configured URLs.
 */
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  PreviewStopLocalServerError,
  type DiscoveredLocalServer,
  type PreviewStopLocalServerInput,
} from "@t3tools/contracts/preview";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import { makePolling } from "./scannerPoll.ts";
import { makeScan } from "./scannerScan.ts";
import { makeScannerResources } from "./scannerState.ts";
import { makeStopServer } from "./scannerStop.ts";

export class PortDiscovery extends Context.Service<
  PortDiscovery,
  {
    readonly scan: (
      configuredUrls?: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyArray<DiscoveredLocalServer>>;
    readonly subscribe: (
      input: {
        readonly configuredUrls: ReadonlyArray<string>;
        readonly initialSnapshot: ReadonlyArray<DiscoveredLocalServer>;
      },
      listener: (servers: ReadonlyArray<DiscoveredLocalServer>) => Effect.Effect<void>,
    ) => Effect.Effect<void, never, Scope.Scope>;
    readonly retain: Effect.Effect<void, never, Scope.Scope>;
    readonly registerTerminalProcesses: (input: {
      readonly threadId: string;
      readonly terminalId: string;
      readonly processIds: ReadonlyArray<number>;
    }) => Effect.Effect<void>;
    readonly unregisterTerminal: (input: {
      readonly threadId: string;
      readonly terminalId: string;
    }) => Effect.Effect<void>;
    /**
     * Counts a running agent until the returned function is called. While one runs, any
     * listener may be a server it started. Synchronous because provider spawn callbacks run
     * outside Effect.
     */
    readonly trackAgent: () => () => void;
    /**
     * Tells an agent CLI's adapter which of its commands a user stop is about to signal, so the
     * exit is not reported to the agent as the command finishing by itself.
     */
    readonly watchAgentCommandStops: (
      watcher: AgentCommandStopWatcher,
    ) => Effect.Effect<void, never, Scope.Scope>;
    /** Stops a listed server's process group, never this server, an agent CLI, or a shell. */
    readonly stopServer: (
      input: PreviewStopLocalServerInput,
    ) => Effect.Effect<void, PreviewStopLocalServerError>;
    /**
     * Whether any of `threadIds` owns a listening local server started by an agent (not a terminal).
     */
    readonly hasAgentServerForThreads: (threadIds: ReadonlySet<ThreadId>) => Effect.Effect<boolean>;
  }
>()("t3/preview/PortScanner/PortDiscovery") {}

export interface AgentCommandStopWatcher {
  /** The variable the CLI sets on each command it starts, naming that command. */
  readonly variable: string;
  readonly onStop: (command: string) => Effect.Effect<void>;
  /** The signal never reached the command, so it is still running or ended by itself. */
  readonly onStopAbandoned: (command: string) => Effect.Effect<void>;
}

export { AGENT_MCP_SERVER_ENV, AGENT_THREAD_ENV } from "./scannerAgents.ts";
export { ProcessGroupSignaler } from "./scannerStop.ts";
export { stoppableProcessGroup, agentCommandsInGroup } from "./scannerProcessGroup.ts";

/** @public */
export const make = Effect.gen(function* PortDiscoveryMake() {
  const resources = yield* makeScannerResources;
  const { scanOnce, scanSnapshot, hasAgentServerForThreads } = yield* makeScan(resources);
  const { pollIfRetained, ...subscriptions } = yield* makePolling(resources, scanSnapshot);
  const stopServer = makeStopServer(resources, scanOnce, pollIfRetained);
  return PortDiscovery.of({
    scan: scanOnce,
    ...subscriptions,
    stopServer,
    hasAgentServerForThreads,
  });
}).pipe(Effect.withSpan("PortDiscovery.make"));

export const layer = Layer.effect(PortDiscovery, make);

/** A scanner that tracks nothing, for tests that build provider runners without a host. */
export const layerTestWith = (
  overrides?: Partial<Pick<PortDiscovery["Service"], "hasAgentServerForThreads">>,
) =>
  Layer.mock(PortDiscovery)({
    trackAgent: () => () => undefined,
    watchAgentCommandStops: () => Effect.void,
    hasAgentServerForThreads: overrides?.hasAgentServerForThreads ?? (() => Effect.succeed(false)),
  });

export const layerTest = layerTestWith();
