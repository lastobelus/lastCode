import type { PortDiscovery } from "./PortScanner.ts";
import type { makeScan } from "./scannerScan.ts";
import {
  type WebProbeSnapshot,
  normalizeConfiguredUrls,
  projectWebProbeSnapshot,
  serversEqual,
} from "./scannerSnapshot.ts";
import { type Listener, type ScannerState, type ScannerResources } from "./scannerState.ts";
import { type DiscoveredLocalServer, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";

import { withoutParentSpan } from "../serverActivation.ts";

const POLL_INTERVAL = Duration.seconds(3);

const terminalOwnerKey = (owner: {
  readonly threadId: string;
  readonly terminalId: string;
}): string => `${owner.threadId}\u0000${owner.terminalId}`;

type ScanSnapshot = ReturnType<typeof makeScan>["scanSnapshot"];
const changedSubscriptions = (state: ScannerState, snapshot: WebProbeSnapshot) => {
  const listeners = new Map(state.listeners);
  const changed: Array<readonly [Listener, ReadonlyArray<DiscoveredLocalServer>]> = [];
  for (const [listener, subscription] of listeners) {
    const next = projectWebProbeSnapshot(snapshot, subscription.configuredUrls);
    if (serversEqual(subscription.lastSnapshot, next)) continue;
    listeners.set(listener, { ...subscription, lastSnapshot: next });
    changed.push([listener, next]);
  }
  return [changed, { ...state, listeners }] as const;
};

export const makePolling = Effect.fnUntraced(function* (
  {
    agentCommandStopWatchers,
    stateRef,
    scanSemaphore,
    socketOwnersRef,
    socketOwnerMissesRef,
    agentThreadsRef,
    activity,
    backgroundPolicy,
  }: ScannerResources,
  scanSnapshot: ScanSnapshot,
) {
  const pollTick = Effect.fnUntraced(
    function* () {
      const configuredUrls = [
        ...new Set(
          [...(yield* Ref.get(stateRef)).listeners.values()].flatMap(
            (subscription) => subscription.configuredUrls,
          ),
        ),
      ];
      const snapshot = yield* scanSnapshot(configuredUrls);
      const notifications = yield* Ref.modify(stateRef, (state) =>
        changedSubscriptions(state, snapshot),
      );
      yield* Effect.forEach(notifications, ([listener, servers]) => listener(servers), {
        discard: true,
      });
    },
    Effect.catchCause((cause: Cause.Cause<never>) =>
      Effect.logWarning("preview port scan failed", Cause.pretty(cause)),
    ),
  );

  const pollIfRetained = Ref.get(stateRef).pipe(
    Effect.flatMap((state) => (state.retainCount > 0 ? pollTick() : Effect.void)),
  );
  const scheduledPoll = backgroundPolicy.shouldRunOpportunisticWork.pipe(
    Effect.flatMap((foreground) => (foreground ? pollIfRetained : Effect.void)),
  );
  yield* Effect.forkScoped(
    scheduledPoll.pipe(Effect.repeat(Schedule.spaced(POLL_INTERVAL)), withoutParentSpan),
  );

  const acquireRetention = Effect.fn("PortDiscovery.retain")(function* () {
    const wasIdle = yield* Ref.modify(stateRef, (state) => [
      state.retainCount === 0,
      { ...state, retainCount: state.retainCount + 1 },
    ]);
    if (wasIdle) {
      yield* pollTick();
    }
  });

  const releaseRetention = Effect.gen(function* () {
    const idle = yield* Ref.modify(stateRef, (state) => {
      const retainCount = Math.max(0, state.retainCount - 1);
      return [retainCount === 0, { ...state, retainCount }];
    });
    if (!idle) return;
    yield* scanSemaphore.withPermits(1)(
      Effect.gen(function* () {
        yield* Ref.set(socketOwnersRef, new Map());
        yield* Ref.set(socketOwnerMissesRef, new Map());
        const threads = yield* Ref.getAndSet(agentThreadsRef, new Map());
        if ([...threads.values()].some((threadId) => threadId !== null))
          activity.agentScanPending = true;
      }),
    );
  });

  const retain: PortDiscovery["Service"]["retain"] = Effect.acquireRelease(
    acquireRetention(),
    () => releaseRetention,
  );

  const subscribe: PortDiscovery["Service"]["subscribe"] = Effect.fn("PortDiscovery.subscribe")(
    (input, listener) =>
      Effect.acquireRelease(
        Ref.update(stateRef, (state) => {
          const listeners = new Map(state.listeners);
          listeners.set(listener, {
            configuredUrls: normalizeConfiguredUrls(input.configuredUrls),
            lastSnapshot: input.initialSnapshot,
          });
          return { ...state, listeners };
        }),
        () =>
          Ref.update(stateRef, (state) => {
            const listeners = new Map(state.listeners);
            listeners.delete(listener);
            return { ...state, listeners };
          }),
      ),
  );

  const registerTerminalProcesses: PortDiscovery["Service"]["registerTerminalProcesses"] =
    Effect.fn("PortDiscovery.registerTerminalProcesses")(function* (input) {
      const owner = {
        threadId: ThreadId.make(input.threadId),
        terminalId: input.terminalId,
      };
      const processIds = new Set(
        input.processIds.filter((processId) => Number.isInteger(processId) && processId > 0),
      );
      yield* Ref.update(stateRef, (state) => {
        const terminalProcesses = new Map(state.terminalProcesses);
        const key = terminalOwnerKey(owner);
        if (processIds.size === 0) {
          terminalProcesses.delete(key);
        } else {
          terminalProcesses.set(key, { owner, processIds });
        }
        return { ...state, terminalProcesses };
      });
    });

  const unregisterTerminal: PortDiscovery["Service"]["unregisterTerminal"] = Effect.fn(
    "PortDiscovery.unregisterTerminal",
  )(function* (input) {
    yield* Ref.update(stateRef, (state) => {
      const terminalProcesses = new Map(state.terminalProcesses);
      terminalProcesses.delete(terminalOwnerKey(input));
      return { ...state, terminalProcesses };
    });
  });

  const trackAgent: PortDiscovery["Service"]["trackAgent"] = () => {
    activity.runningAgents += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      activity.runningAgents -= 1;
      activity.agentScanPending = true;
    };
  };

  const watchAgentCommandStops: PortDiscovery["Service"]["watchAgentCommandStops"] = (watcher) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        agentCommandStopWatchers.add(watcher);
      }),
      () => Effect.sync(() => agentCommandStopWatchers.delete(watcher)),
    );

  return {
    pollIfRetained,
    subscribe,
    retain,
    registerTerminalProcesses,
    unregisterTerminal,
    trackAgent,
    watchAgentCommandStops,
  };
});
