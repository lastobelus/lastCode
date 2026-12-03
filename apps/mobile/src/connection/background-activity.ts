import { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import {
  currentSession,
  EnvironmentRpcSubscriptionObserver,
  makeOwnerActivityCollection,
  requestInSession,
} from "@t3tools/client-runtime/rpc";
import {
  type BackgroundScope,
  type ClientActivityReportInput,
  type EnvironmentId,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AppState } from "react-native";

import { uuidv4 } from "../lib/uuid";
import * as MobileStorage from "../persistence/mobile-storage";
import {
  observeMobileBackgroundActivitySubscription,
  onRetainedMobileBackgroundScopesChange,
  retainedMobileBackgroundScopes,
} from "./background-activity-scopes";
import { onMobileOwnerInteraction } from "./owner-interaction";

const REPORT_INTERVAL_MS = 25_000;
// Shorter than the interval, so a report that never settles cannot hold up the next one.
const REPORT_TIMEOUT_MS = 15_000;
const LEASE_TTL_MS = 45_000;
const BASELINE_SCOPES: ReadonlyArray<BackgroundScope> = [{ type: "provider-status" }];

function normalizeAppState(
  state: string | null | undefined,
): NonNullable<ClientActivityReportInput["appState"]> {
  if (state === "active" || state === "inactive" || state === "background") return state;
  return "unknown";
}

// Control Center, alerts, and the app switcher leave the app on screen as `inactive`.
function isForeground(state: string | null | undefined): boolean {
  return state === "active" || state === "inactive";
}

export const layerObserver = Layer.succeed(
  EnvironmentRpcSubscriptionObserver,
  EnvironmentRpcSubscriptionObserver.of({
    observe: observeMobileBackgroundActivitySubscription,
  }),
);

export const layerReporter = Layer.effectDiscard(
  Effect.gen(function* () {
    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    const storage = yield* MobileStorage.MobileStorage;
    const clock = yield* Clock.Clock;
    const reportRequests = yield* Queue.sliding<void>(1);
    const requestReport = () => Queue.offerUnsafe(reportRequests, undefined);
    const collection = makeOwnerActivityCollection();
    const instanceId = uuidv4();
    let interactionSequence = 0;
    let lastInteractionAtMs: number | undefined;
    let appState = AppState.currentState;
    let closedForegroundIntervals = 0;
    const acknowledgedIntervals = new Map<EnvironmentId, { generation: number; count: number }>();

    yield* Effect.acquireRelease(
      Effect.sync(() => {
        const removeScopeListener = onRetainedMobileBackgroundScopesChange(requestReport);
        const removeInteractionListener = onMobileOwnerInteraction(() => {
          if (!isForeground(appState)) return;
          const observedAtMs = clock.currentTimeMillisUnsafe();
          const wasIdle =
            lastInteractionAtMs === undefined ||
            observedAtMs < lastInteractionAtMs ||
            observedAtMs - lastInteractionAtMs > LEASE_TTL_MS;
          lastInteractionAtMs = observedAtMs;
          interactionSequence += 1;
          if (wasIdle) requestReport();
        });
        const subscription = AppState.addEventListener("change", (nextState) => {
          const wasForeground = isForeground(appState);
          const foreground = isForeground(nextState);
          if (wasForeground && !foreground) closedForegroundIntervals += 1;
          appState = nextState;
          if (wasForeground !== foreground) requestReport();
        });
        return { removeScopeListener, removeInteractionListener, subscription };
      }),
      ({ removeScopeListener, removeInteractionListener, subscription }) =>
        Effect.sync(() => {
          removeScopeListener();
          removeInteractionListener();
          subscription.remove();
        }),
    );
    const clientId = yield* storage.loadOrCreateAgentAwarenessDeviceId.pipe(
      Effect.map((deviceId) => `mobile-${deviceId}`),
      Effect.orElseSucceed(() => "ephemeral-mobile-client"),
    );
    const report = Effect.gen(function* () {
      const entries = yield* SubscriptionRef.get(registry.entries);
      yield* Effect.forEach(
        entries.keys(),
        (environmentId) =>
          registry
            .run(
              environmentId,
              Effect.gen(function* () {
                const session = yield* currentSession();
                const marker = yield* collection.marker(
                  environmentId,
                  session,
                  requestInSession(session, WS_METHODS.serverGetOwnerActivityCollection, {}),
                  () => interactionSequence,
                );
                const reportedAppState = normalizeAppState(appState);
                const foreground = isForeground(reportedAppState);
                const count = closedForegroundIntervals;
                const previous = acknowledgedIntervals.get(environmentId);
                if (marker && previous?.generation !== marker.generation) {
                  acknowledgedIntervals.set(environmentId, {
                    generation: marker.generation,
                    count,
                  });
                }
                const unreportedGap =
                  !foreground &&
                  previous?.generation === marker?.generation &&
                  previous !== undefined &&
                  previous.count < count;
                yield* requestInSession(session, WS_METHODS.serverReportClientActivity, {
                  environmentId,
                  clientId,
                  clientKind: "mobile",
                  visible: foreground,
                  focused: foreground,
                  recentlyInteracted: foreground,
                  appState: reportedAppState,
                  scopes: [...BASELINE_SCOPES, ...retainedMobileBackgroundScopes(environmentId)],
                  ttlMs: LEASE_TTL_MS,
                  observedAt: DateTime.makeUnsafe(clock.currentTimeMillisUnsafe()),
                  ...(marker
                    ? {
                        // Some native input (including terminal keystrokes) bypasses app event handlers.
                        ownerActivity: {
                          instanceId,
                          ...marker,
                          coverageUnknown: true,
                          ...(unreportedGap ? { coverageUnknownWhileHidden: true } : {}),
                        },
                      }
                    : {}),
                });
                if (marker)
                  acknowledgedIntervals.set(environmentId, {
                    generation: marker.generation,
                    count,
                  });
              }),
            )
            // Not `ignore`: tearing down an environment mid-request interrupts its report,
            // and an interrupt leaking out here would end the reporting loop for good.
            // The timeout covers a live connection that never answers, which would stall it.
            .pipe(Effect.timeout(`${REPORT_TIMEOUT_MS} millis`), Effect.ignoreCause),
        { concurrency: "unbounded", discard: true },
      );
    }).pipe(Effect.withSpan("mobile.backgroundActivity.report"));

    yield* SubscriptionRef.changes(registry.entries).pipe(
      Stream.runForEach(() => Effect.sync(requestReport)),
      Effect.forkScoped,
    );
    yield* Stream.fromQueue(reportRequests).pipe(
      Stream.debounce("250 millis"),
      Stream.runForEach(() => report),
      Effect.forkScoped,
    );
    yield* Effect.sync(() => {
      if (isForeground(appState)) requestReport();
    }).pipe(Effect.repeat(Schedule.spaced(`${REPORT_INTERVAL_MS} millis`)), Effect.forkScoped);
  }),
);
