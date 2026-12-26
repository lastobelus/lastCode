import type { PortDiscovery } from "./PortScanner.ts";
import type { makeScan } from "./scannerScan.ts";
import {
  type WebProbeSnapshot,
  normalizeConfiguredUrls,
  projectWebProbeSnapshot,
  serversEqual,
} from "./scannerSnapshot.ts";
import {
  clearScannerOwnerCaches,
  type Listener,
  type ScannerState,
  type ScannerResources,
} from "./scannerState.ts";
import type { DiscoveredLocalServer } from "@t3tools/contracts/preview";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Latch from "effect/Latch";
import * as Ref from "effect/Ref";

import { withoutParentSpan } from "../serverActivation.ts";

const POLL_INTERVAL = Duration.seconds(3);

const terminalOwnerKey = (owner: {
  readonly threadId: string;
  readonly terminalId: string;
}): string => `${owner.threadId}\u0000${owner.terminalId}`;

type ScanSnapshot = Effect.Success<ReturnType<typeof makeScan>>["scanSnapshot"];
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
  resources: ScannerResources,
  scanSnapshot: ScanSnapshot,
) {
  const { agentCommandStopWatchers, stateRef, scanSemaphore, activity, backgroundPolicy } =
    resources;
  const pollTick = Effect.fnUntraced(
    function* () {
      const { listeners } = yield* Ref.get(stateRef);
      // Retaining without a subscriber is followed by the caller's own scan.
      if (listeners.size === 0) return;
      const configuredUrls = [
        ...new Set([...listeners.values()].flatMap((subscription) => subscription.configuredUrls)),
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

  const retained = yield* Latch.make();
  const pollIfRetained = Effect.suspend(() => (retained.isOpen() ? pollTick() : Effect.void));
  const scheduledPoll = Effect.gen(function* () {
    yield* retained.await;
    yield* Effect.sleep(POLL_INTERVAL);
    // The last release can happen during the delay or the policy read. Let in-flight scans finish.
    if (!retained.isOpen() || !(yield* backgroundPolicy.shouldRunOpportunisticWork)) return;
    yield* pollIfRetained;
  });
  yield* Effect.forkScoped(scheduledPoll.pipe(Effect.forever, withoutParentSpan));

  const acquireRetention = Effect.fn("PortDiscovery.retain")(function* () {
    const wasIdle = yield* Ref.modify(stateRef, (state) => {
      if (state.retainCount === 0) retained.openUnsafe();
      return [state.retainCount === 0, { ...state, retainCount: state.retainCount + 1 }];
    });
    if (wasIdle) {
      yield* pollTick();
    }
  });

  const releaseRetention = Effect.gen(function* () {
    const idle = yield* Ref.modify(stateRef, (state) => {
      const retainCount = Math.max(0, state.retainCount - 1);
      if (retainCount === 0) retained.closeUnsafe();
      return [retainCount === 0, { ...state, retainCount }];
    });
    if (!idle) return;
    yield* scanSemaphore.withPermits(1)(clearScannerOwnerCaches(resources));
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
      activity.requestedAgentScan += 1;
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
