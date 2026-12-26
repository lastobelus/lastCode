import { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import {
  EnvironmentRpcSubscriptionObserver,
  type EnvironmentRpcSubscriptionObservation,
  currentSession,
  makeOwnerActivityCollection,
  OWNER_ACTIVITY_REPORT_INTERVAL_MS,
  requestInSession,
} from "@t3tools/client-runtime/rpc";
import type { BackgroundScope, ClientActivityReportInput } from "@t3tools/contracts/background";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { randomUUID } from "./utils";
import type { DesktopOwnerActivityState } from "@t3tools/contracts/ipc";
import * as Schema from "effect/Schema";
import {
  hasUnobservedEmbeddedInput,
  observeEmbeddedInput,
  observeFilePicker,
  readOwnerActivityIdentity,
  saveOwnerActivityReloadHandoff,
} from "./ownerActivitySurfaces";

const CLIENT_ID_STORAGE_KEY = "t3.backgroundActivity.clientId";
const REPORT_INTERVAL_MS = 75_000;
// Capped tightly so a stalled lookup cannot push renewals past the 120s lease.
const STATE_LOOKUP_TIMEOUT_MS = 2_000;
// Shorter than the interval, so a report that never settles cannot hold up the next one.
const REPORT_TIMEOUT_MS = 15_000;
// Bounded retry delay keeping worst-case renewal + retry dispatch under the 120s lease.
const RETRY_DELAY_MS = 2_000;
// Matches server MAX_LEASE_TTL_MS (120s), leaving 45s headroom over REPORT_INTERVAL_MS.
const LEASE_TTL_MS = 120_000;
// Unchanged re-sends within 15s skip. Worst-case renewal + retry dispatch (15s skip + 75s cadence
// + 2s lookup + 15s RPC timeout + 2s retry delay + 2s retry lookup = 111s < 120s) fits the lease.
const UNCHANGED_SKIP_WINDOW_NANOS = 15_000_000_000n;
const DESKTOP_STATE_TIMEOUT_MS = 1_000;
const OWNER_INTERACTION_WINDOW_MS = 45_000;
const BASELINE_SCOPES: ReadonlyArray<BackgroundScope> = [{ type: "provider-status" }];
const encodeReportFingerprint = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const INTERACTION_EVENTS = [
  "pointerdown",
  "pointermove",
  "click",
  "keydown",
  "wheel",
  "touchstart",
  "touchmove",
  "compositionupdate",
  "cut",
  "paste",
] as const;

interface ReportStateKey {
  readonly entry: unknown;
  readonly generation: number | undefined;
  readonly reassertEpoch: number;
  readonly fingerprint: string;
}

interface LastSentReport extends ReportStateKey {
  readonly sentAtNanos: bigint;
}

interface ReportAttempt extends ReportStateKey {
  readonly attemptSeq: number;
  readonly isRetry: boolean;
}

interface PendingStateLookup {
  readonly entry: unknown;
  isRetry: boolean;
  fiber: Fiber.Fiber<void, never> | undefined;
  cancelled: boolean;
}

interface PendingRetry {
  readonly attemptSeq: number;
  fiber: Fiber.Fiber<void, never> | undefined;
  cancelled: boolean;
}

interface RetainedScope {
  readonly environmentId: EnvironmentId;
  readonly scope: BackgroundScope;
  refCount: number;
}

const retainedScopes = new Map<string, RetainedScope>();
const retainedScopeListeners = new Set<() => void>();

function notifyRetainedScopesChanged(): void {
  for (const listener of retainedScopeListeners) {
    try {
      listener();
    } catch {}
  }
}

function stableScopeKey(environmentId: EnvironmentId, scope: BackgroundScope): string {
  switch (scope.type) {
    case "server-config":
    case "diagnostics":
      return JSON.stringify([environmentId, scope.type]);
    case "provider-status":
      return JSON.stringify([environmentId, scope.type, scope.instanceId ?? null]);
    case "vcs-status":
    case "git-refs":
      return JSON.stringify([environmentId, scope.type, scope.cwd]);
    case "thread":
      return JSON.stringify([environmentId, scope.type, scope.threadId]);
  }
}

function getClientId(): string {
  try {
    const existing = window.localStorage.getItem(CLIENT_ID_STORAGE_KEY);
    if (existing) return existing;
    const next = randomUUID();
    window.localStorage.setItem(CLIENT_ID_STORAGE_KEY, next);
    return next;
  } catch {
    return "ephemeral-browser-client";
  }
}

function resolveClientKind(): ClientActivityReportInput["clientKind"] {
  return window.desktopBridge ? "desktop-renderer" : "web";
}

function wasRecentlyInteracted(
  lastInteractionAtMs: number,
  observedAtMs: number,
  interactionWindowMs = LEASE_TTL_MS,
): boolean {
  return (
    lastInteractionAtMs <= observedAtMs && observedAtMs - lastInteractionAtMs <= interactionWindowMs
  );
}

function createActivityReport(
  environmentId: EnvironmentId,
  lastInteractionAtMs: number,
  observedAtMs: number,
  ownerEnrolled: boolean,
): ClientActivityReportInput {
  const scopes = [...BASELINE_SCOPES];
  const matchedKeys: string[] = [];
  for (const [key, entry] of retainedScopes) {
    if (entry.environmentId === environmentId) {
      matchedKeys.push(key);
    }
  }
  matchedKeys.sort();
  for (const key of matchedKeys) {
    const entry = retainedScopes.get(key);
    if (entry !== undefined) {
      scopes.push(entry.scope);
    }
  }
  return {
    environmentId,
    clientId: getClientId(),
    clientKind: resolveClientKind(),
    visible: document.visibilityState === "visible",
    focused: document.hasFocus(),
    recentlyInteracted: wasRecentlyInteracted(
      lastInteractionAtMs,
      observedAtMs,
      ownerEnrolled ? OWNER_INTERACTION_WINDOW_MS : LEASE_TTL_MS,
    ),
    appState: document.visibilityState === "visible" ? "active" : "background",
    scopes,
    ttlMs: LEASE_TTL_MS,
    observedAt: DateTime.makeUnsafe(observedAtMs),
  };
}

function reportFingerprint(report: ClientActivityReportInput): string {
  return JSON.stringify([
    report.clientId,
    report.clientKind,
    report.visible,
    report.focused,
    report.recentlyInteracted,
    report.appState,
    report.scopes,
  ]);
}

function scopeForSubscription(
  observation: EnvironmentRpcSubscriptionObservation,
): BackgroundScope | null {
  if (observation.method === WS_METHODS.subscribeResourceTelemetry) {
    return { type: "diagnostics" };
  }
  if (observation.method !== WS_METHODS.subscribeVcsStatus) {
    return null;
  }
  const input = observation.input as { readonly cwd?: unknown; readonly includeRemote?: unknown };
  if (input.includeRemote === false) return null;
  return typeof input.cwd === "string" ? { type: "vcs-status", cwd: input.cwd } : null;
}

function retainBackgroundScope(environmentId: EnvironmentId, scope: BackgroundScope): () => void {
  const key = stableScopeKey(environmentId, scope);
  const existing = retainedScopes.get(key);
  if (existing) {
    existing.refCount += 1;
  } else {
    retainedScopes.set(key, { environmentId, scope, refCount: 1 });
    notifyRetainedScopesChanged();
  }

  return () => {
    const current = retainedScopes.get(key);
    if (!current) return;
    current.refCount -= 1;
    if (current.refCount <= 0) {
      retainedScopes.delete(key);
      notifyRetainedScopesChanged();
    }
  };
}

export function observeBackgroundActivitySubscription(
  observation: EnvironmentRpcSubscriptionObservation,
): Effect.Effect<Effect.Effect<void>> {
  const scope = scopeForSubscription(observation);
  if (scope === null) {
    return Effect.succeed(Effect.void);
  }
  return Effect.sync(() => {
    const release = retainBackgroundScope(observation.environmentId as EnvironmentId, scope);
    return Effect.sync(release);
  });
}

export function retainedBackgroundScopes(
  environmentId: EnvironmentId,
): ReadonlyArray<BackgroundScope> {
  return Array.from(retainedScopes.values(), (entry) =>
    entry.environmentId === environmentId ? entry.scope : null,
  ).filter((scope): scope is BackgroundScope => scope !== null);
}

export const layerObserver = Layer.succeed(
  EnvironmentRpcSubscriptionObserver,
  EnvironmentRpcSubscriptionObserver.of({
    observe: observeBackgroundActivitySubscription,
  }),
);

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    if (typeof window === "undefined" || typeof document === "undefined") {
      return;
    }

    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    const clock = yield* Clock.Clock;
    const layerScope = yield* Effect.scope;
    const reportRequests = yield* Queue.sliding<void>(1);
    const requestReport = () => Queue.offerUnsafe(reportRequests, undefined);
    const lastSentByEnvironment = new Map<EnvironmentId, LastSentReport>();
    const inFlightByEnvironment = new Map<EnvironmentId, ReportAttempt>();
    const latestAttemptByEnvironment = new Map<EnvironmentId, ReportAttempt>();
    const reassertEpochByEnvironment = new Map<EnvironmentId, number>();
    const lastObservedGenerationByEnvironment = new Map<EnvironmentId, number>();
    const lookupInFlightByEnvironment = new Map<EnvironmentId, PendingStateLookup>();
    const pendingRetryByEnvironment = new Map<EnvironmentId, PendingRetry>();
    const stateWatchers = new Map<EnvironmentId, Fiber.Fiber<void, never>>();
    let nextAttemptSeq = 0;
    let disposed = false;

    const cancelPendingLookup = (environmentId: EnvironmentId) => {
      const pending = lookupInFlightByEnvironment.get(environmentId);
      if (pending === undefined) return;
      pending.cancelled = true;
      lookupInFlightByEnvironment.delete(environmentId);
      pending.fiber?.interruptUnsafe();
    };

    const cancelPendingRetry = (environmentId: EnvironmentId) => {
      const pending = pendingRetryByEnvironment.get(environmentId);
      if (pending === undefined) return;
      pending.cancelled = true;
      pendingRetryByEnvironment.delete(environmentId);
      pending.fiber?.interruptUnsafe();
    };

    const cancelAllPendingRetries = () => {
      for (const environmentId of pendingRetryByEnvironment.keys()) {
        cancelPendingRetry(environmentId);
      }
    };

    const resetEnvironmentTracking = (environmentId: EnvironmentId) => {
      cancelPendingLookup(environmentId);
      cancelPendingRetry(environmentId);
      lastSentByEnvironment.delete(environmentId);
      inFlightByEnvironment.delete(environmentId);
      latestAttemptByEnvironment.delete(environmentId);
      reassertEpochByEnvironment.delete(environmentId);
      lastObservedGenerationByEnvironment.delete(environmentId);
    };

    const pruneDisabledEnvironments = (enabledIds: ReadonlySet<EnvironmentId>) => {
      const trackedIds = new Set<EnvironmentId>([
        ...lastSentByEnvironment.keys(),
        ...inFlightByEnvironment.keys(),
        ...latestAttemptByEnvironment.keys(),
        ...reassertEpochByEnvironment.keys(),
        ...lastObservedGenerationByEnvironment.keys(),
        ...lookupInFlightByEnvironment.keys(),
        ...pendingRetryByEnvironment.keys(),
      ]);
      for (const environmentId of trackedIds) {
        if (!enabledIds.has(environmentId)) {
          resetEnvironmentTracking(environmentId);
        }
      }
    };

    const readConnectionState = (environmentId: EnvironmentId) =>
      typeof registry.state === "function"
        ? registry.state(environmentId).pipe(
            Effect.timeout(`${STATE_LOOKUP_TIMEOUT_MS} millis`),
            Effect.orElseSucceed(() => undefined),
          )
        : Effect.undefined;
    const handleOnline = () => {
      for (const environmentId of lookupInFlightByEnvironment.keys()) {
        cancelPendingLookup(environmentId);
      }
      cancelAllPendingRetries();
      lastSentByEnvironment.clear();
      inFlightByEnvironment.clear();
      requestReport();
    };
    const handleVisibilityChange = () => {
      if (document.visibilityState !== "visible") {
        cancelAllPendingRetries();
      }
      requestReport();
    };
    const { instanceId, interrupted, enrollments } = readOwnerActivityIdentity();
    const collection = makeOwnerActivityCollection(enrollments);
    const desktopBridge = window.desktopBridge;
    let interactionSequence = 0;
    // The existing startup presence lease still starts as recent, before any owner input.
    let lastInteractionAtMs = clock.currentTimeMillisUnsafe();
    let lastOwnerInteractionAtMs: number | undefined;
    let desktopActivity: DesktopOwnerActivityState | undefined;
    let visibleGap = Number(interrupted);
    let nativeGap = 0;
    const acknowledgedGaps = new Map<EnvironmentId, { visible: number; native: number }>();
    const markVisibleGap = () => {
      visibleGap += 1;
      requestReport();
    };
    const markNativeGap = () => {
      nativeGap += 1;
      requestReport();
    };
    // Neither browser history traversal nor a restored document proves that a person acted.
    const onPopState = (event: PopStateEvent) => {
      if (event.isTrusted) markVisibleGap();
    };
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) markVisibleGap();
    };
    const onPageHide = (event: PageTransitionEvent) => {
      if (!event.persisted) {
        saveOwnerActivityReloadHandoff(instanceId, collection.enrollments(interactionSequence));
      }
    };
    const recordOwnerInteraction = (observedAtMs: number, count: number) => {
      const wasIdle =
        lastOwnerInteractionAtMs === undefined ||
        !wasRecentlyInteracted(lastOwnerInteractionAtMs, observedAtMs, OWNER_INTERACTION_WINDOW_MS);
      lastOwnerInteractionAtMs = observedAtMs;
      interactionSequence += count;
      if (wasIdle) requestReport();
    };
    const recordInteraction = (event: Event) => {
      if (!event.isTrusted) return;
      const observedAtMs = clock.currentTimeMillisUnsafe();
      const wasRecent = wasRecentlyInteracted(lastInteractionAtMs, observedAtMs);
      lastInteractionAtMs = observedAtMs;
      if (!wasRecent) requestReport();
      recordOwnerInteraction(observedAtMs, 1);
    };
    const receiveDesktopActivity = (state: DesktopOwnerActivityState) => {
      const previous = desktopActivity;
      if (
        previous &&
        (state.coverageSequence < previous.coverageSequence ||
          state.coverageUnknownWhileHiddenSequence < previous.coverageUnknownWhileHiddenSequence ||
          state.interactionSequence < previous.interactionSequence)
      )
        return;
      desktopActivity = state;
      if (!previous) return;
      const observedAtMs = clock.currentTimeMillisUnsafe();
      const newInteractions = state.interactionSequence - previous.interactionSequence;
      if (newInteractions > 0) recordOwnerInteraction(observedAtMs, newInteractions);
      if (
        state.coverageUnknownWhileHiddenSequence !== previous.coverageUnknownWhileHiddenSequence
      ) {
        markNativeGap();
      } else if (state.coverageSequence !== previous.coverageSequence) {
        markVisibleGap();
      }
    };
    const readDesktopActivity = Effect.gen(function* () {
      if (!desktopBridge) return true;
      const getOwnerActivityState = desktopBridge.getOwnerActivityState;
      if (!getOwnerActivityState) return false;
      return yield* Effect.tryPromise({
        try: () => getOwnerActivityState(),
        catch: () => "desktop owner activity unavailable" as const,
      }).pipe(
        Effect.timeout(`${DESKTOP_STATE_TIMEOUT_MS} millis`),
        Effect.map((state) => {
          receiveDesktopActivity(state);
          return true;
        }),
        Effect.orElseSucceed(() => false),
      );
    });
    const inputListenerOptions = { capture: true, passive: true } as const;

    const picker = yield* Effect.acquireRelease(
      Effect.sync(() => observeFilePicker(desktopBridge ? markNativeGap : markVisibleGap)),
      (picker) => Effect.sync(picker.dispose),
    );

    const syncStateWatchers = Effect.fn("BackgroundActivityReporter.syncStateWatchers")(function* (
      entries: ReadonlyMap<EnvironmentId, { readonly enabled: boolean }>,
    ) {
      const enabledIds = new Set(
        [...entries.entries()]
          .filter(([, entry]) => entry.enabled)
          .map(([environmentId]) => environmentId),
      );
      pruneDisabledEnvironments(enabledIds);
      for (const [environmentId, fiber] of stateWatchers) {
        if (!enabledIds.has(environmentId)) {
          stateWatchers.delete(environmentId);
          resetEnvironmentTracking(environmentId);
          yield* Fiber.interrupt(fiber);
        }
      }
      if (typeof registry.stateChanges !== "function") return;
      for (const environmentId of enabledIds) {
        if (stateWatchers.has(environmentId)) continue;
        const fiber = yield* registry.stateChanges(environmentId).pipe(
          Stream.runForEach((state) =>
            Effect.sync(() => {
              if (state.phase === "connected") {
                const previousGeneration =
                  lastObservedGenerationByEnvironment.get(environmentId) ??
                  lastSentByEnvironment.get(environmentId)?.generation ??
                  latestAttemptByEnvironment.get(environmentId)?.generation;
                lastObservedGenerationByEnvironment.set(environmentId, state.generation);
                if (previousGeneration !== undefined && previousGeneration !== state.generation) {
                  cancelPendingLookup(environmentId);
                }
                if (lastSentByEnvironment.get(environmentId)?.generation !== state.generation) {
                  cancelPendingRetry(environmentId);
                  lastSentByEnvironment.delete(environmentId);
                  requestReport();
                }
              } else {
                resetEnvironmentTracking(environmentId);
              }
            }),
          ),
          Effect.ignoreCause,
          Effect.forkIn(layerScope),
        );
        stateWatchers.set(environmentId, fiber);
      }
    });

    const scheduleRetry = Effect.fn("BackgroundActivityReporter.scheduleRetry")(function* (
      environmentId: EnvironmentId,
      entry: unknown,
      attemptSeq: number,
    ): Effect.fn.Return<void> {
      if (disposed) return;
      cancelPendingRetry(environmentId);
      const retryRecord: PendingRetry = { attemptSeq, fiber: undefined, cancelled: false };
      pendingRetryByEnvironment.set(environmentId, retryRecord);
      const retryFiber = yield* Effect.sleep(`${RETRY_DELAY_MS} millis`).pipe(
        Effect.andThen(
          Effect.gen(function* () {
            if (
              disposed ||
              retryRecord.cancelled ||
              pendingRetryByEnvironment.get(environmentId) !== retryRecord ||
              latestAttemptByEnvironment.get(environmentId)?.attemptSeq !== attemptSeq ||
              document.visibilityState !== "visible"
            ) {
              return;
            }
            pendingRetryByEnvironment.delete(environmentId);
            const currentEntries = yield* SubscriptionRef.get(registry.entries);
            const currentEntry = currentEntries.get(environmentId);
            if (currentEntry !== entry || !currentEntry?.enabled) {
              return;
            }
            yield* forkEnvironmentReport(environmentId, currentEntry, { isRetry: true });
          }),
        ),
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            if (pendingRetryByEnvironment.get(environmentId) === retryRecord) {
              pendingRetryByEnvironment.delete(environmentId);
            }
          }),
        ),
        Effect.ignoreCause,
        Effect.forkIn(layerScope),
      );
      if (retryRecord.cancelled) {
        retryFiber.interruptUnsafe();
      } else if (pendingRetryByEnvironment.get(environmentId) === retryRecord) {
        retryRecord.fiber = retryFiber;
      }
    });

    const forkEnvironmentReport = Effect.fn("BackgroundActivityReporter.forkEnvironmentReport")(
      function* (
        environmentId: EnvironmentId,
        entry: unknown,
        reportOptions?: { readonly isRetry?: boolean; readonly renewOwner?: boolean },
      ): Effect.fn.Return<void> {
        const isRetry = reportOptions?.isRetry === true;
        const existingLookup = lookupInFlightByEnvironment.get(environmentId);
        if (existingLookup !== undefined) {
          if (existingLookup.entry === entry) {
            if (!isRetry) {
              existingLookup.isRetry = false;
            }
            return;
          }
          cancelPendingLookup(environmentId);
        }
        const lookupRecord: PendingStateLookup = {
          entry,
          isRetry,
          fiber: undefined,
          cancelled: false,
        };
        lookupInFlightByEnvironment.set(environmentId, lookupRecord);
        const fiber = yield* Effect.gen(function* () {
          const state = yield* readConnectionState(environmentId).pipe(
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                if (lookupInFlightByEnvironment.get(environmentId) === lookupRecord) {
                  lookupInFlightByEnvironment.delete(environmentId);
                }
              }),
            ),
          );
          if (
            disposed ||
            lookupRecord.cancelled ||
            lookupInFlightByEnvironment.get(environmentId) !== lookupRecord
          ) {
            return;
          }
          lookupInFlightByEnvironment.delete(environmentId);
          // A timed-out lookup (undefined) still reports so lease renewal is never blocked.
          if (state !== undefined && state.phase !== "connected") return;
          const generation = state?.generation;

          // Re-read current state after the lookup so a slow lookup never sends stale data.
          const currentEntries = yield* SubscriptionRef.get(registry.entries);
          const currentEntry = currentEntries.get(environmentId);
          if (currentEntry !== entry || !currentEntry?.enabled) {
            return;
          }
          const attemptIsRetry = lookupRecord.isRetry;
          const attemptReassertEpoch = reassertEpochByEnvironment.get(environmentId) ?? 0;
          const observedAtMs = yield* Clock.currentTimeMillis;
          const observedAtNanos = yield* Clock.monotonicTimeNanos;
          const ownerEnrolled = collection.isEnrolled(environmentId);
          const payload = createActivityReport(
            environmentId,
            lastInteractionAtMs,
            observedAtMs,
            ownerEnrolled,
          );
          if (attemptIsRetry && !payload.visible) {
            return;
          }
          const fingerprint = yield* encodeReportFingerprint([
            reportFingerprint(payload),
            ownerEnrolled
              ? [
                  interactionSequence,
                  visibleGap,
                  nativeGap,
                  desktopActivity?.coverageUnknown,
                  desktopActivity?.coverageUnknownWhileHidden,
                  picker.isOpen(),
                  payload.visible && hasUnobservedEmbeddedInput(),
                ]
              : null,
          ]);
          const previous = lastSentByEnvironment.get(environmentId);
          const unchanged =
            previous !== undefined &&
            previous.entry === currentEntry &&
            previous.generation === generation &&
            previous.reassertEpoch === attemptReassertEpoch &&
            previous.fingerprint === fingerprint;
          if (
            !reportOptions?.renewOwner &&
            unchanged &&
            observedAtNanos >= previous.sentAtNanos &&
            observedAtNanos - previous.sentAtNanos < UNCHANGED_SKIP_WINDOW_NANOS
          ) {
            return;
          }
          const inFlight = inFlightByEnvironment.get(environmentId);
          const sameInFlight =
            inFlight !== undefined &&
            inFlight.entry === currentEntry &&
            inFlight.generation === generation &&
            inFlight.reassertEpoch === attemptReassertEpoch &&
            inFlight.fingerprint === fingerprint;
          if (sameInFlight) {
            return;
          }
          cancelPendingRetry(environmentId);
          const attemptSeq = ++nextAttemptSeq;
          const attempt: ReportAttempt = {
            attemptSeq,
            entry: currentEntry,
            generation,
            reassertEpoch: attemptReassertEpoch,
            fingerprint,
            isRetry: attemptIsRetry,
          };
          latestAttemptByEnvironment.set(environmentId, attempt);
          // Invalidate the cached fingerprint as soon as a new report goes on the wire so a
          // failed, timed-out, or superseded attempt cannot suppress a quick state restore.
          lastSentByEnvironment.delete(environmentId);
          inFlightByEnvironment.set(environmentId, attempt);
          yield* Effect.suspend(() =>
            registry.run(
              environmentId,
              Effect.gen(function* () {
                const desktopActivityAvailable = yield* readDesktopActivity;
                const session = yield* currentSession();
                const marker = yield* collection.marker(
                  environmentId,
                  session,
                  requestInSession(session, WS_METHODS.serverGetOwnerActivityCollection, {}),
                  () => interactionSequence,
                );
                const acknowledged = acknowledgedGaps.get(environmentId);
                const visible = payload.visible;
                const gaps = { visible: visibleGap, native: nativeGap };
                const coverageUnknownWhileHidden =
                  !desktopActivityAvailable ||
                  desktopActivity?.coverageUnknownWhileHidden === true ||
                  (desktopBridge !== undefined && picker.isOpen()) ||
                  gaps.native > (acknowledged?.native ?? 0) ||
                  gaps.visible > (acknowledged?.visible ?? 0);
                const ownerActivity = marker
                  ? {
                      instanceId,
                      ...marker,
                      coverageUnknown:
                        coverageUnknownWhileHidden ||
                        (visible &&
                          (desktopActivity?.coverageUnknown === true ||
                            picker.isOpen() ||
                            hasUnobservedEmbeddedInput())),
                      ...(coverageUnknownWhileHidden ? { coverageUnknownWhileHidden: true } : {}),
                    }
                  : undefined;
                yield* requestInSession(
                  session,
                  WS_METHODS.serverReportClientActivity,
                  ownerActivity === undefined ? payload : { ...payload, ownerActivity },
                );
                if (ownerActivity) {
                  const latest = acknowledgedGaps.get(environmentId);
                  acknowledgedGaps.set(environmentId, {
                    visible: Math.max(latest?.visible ?? 0, gaps.visible),
                    native: Math.max(latest?.native ?? 0, gaps.native),
                  });
                }
              }),
            ),
          ).pipe(
            // Not `ignore`: tearing down an environment mid-request interrupts its report,
            // and an interrupt leaking out here would end the reporting loop for good.
            // The timeout covers a live connection that never answers, which would stall it.
            Effect.timeout(`${REPORT_TIMEOUT_MS} millis`),
            Effect.onExit((exit) =>
              Effect.gen(function* () {
                if (inFlightByEnvironment.get(environmentId)?.attemptSeq === attemptSeq) {
                  inFlightByEnvironment.delete(environmentId);
                }
                const latest = latestAttemptByEnvironment.get(environmentId);
                if (latest === undefined) return;
                const currentReassertEpoch = reassertEpochByEnvironment.get(environmentId) ?? 0;
                if (latest.attemptSeq !== attemptSeq) {
                  // A superseded report with other state may have landed last on the server, even
                  // when it timed out here, so re-assert current state once. Same-state reports
                  // cannot overwrite anything, and re-asserting them would chain forever on slow acks.
                  const couldOverwriteLatest =
                    latest.entry !== currentEntry ||
                    latest.generation !== generation ||
                    latest.fingerprint !== fingerprint;
                  if (couldOverwriteLatest) {
                    reassertEpochByEnvironment.set(environmentId, currentReassertEpoch + 1);
                    requestReport();
                  }
                  return;
                }
                if (Exit.isFailure(exit)) {
                  lastSentByEnvironment.delete(environmentId);
                  if (
                    !attemptIsRetry &&
                    payload.visible &&
                    !disposed &&
                    document.visibilityState === "visible"
                  ) {
                    yield* scheduleRetry(environmentId, currentEntry, attemptSeq);
                  }
                  return;
                }
                if (currentReassertEpoch === attemptReassertEpoch) {
                  cancelPendingRetry(environmentId);
                  lastSentByEnvironment.set(environmentId, {
                    entry: currentEntry,
                    generation,
                    reassertEpoch: attemptReassertEpoch,
                    fingerprint,
                    sentAtNanos: observedAtNanos,
                  });
                }
              }),
            ),
          );
        }).pipe(Effect.ignoreCause, Effect.forkIn(layerScope));
        if (lookupRecord.cancelled) {
          fiber.interruptUnsafe();
        } else if (lookupInFlightByEnvironment.get(environmentId) === lookupRecord) {
          lookupRecord.fiber = fiber;
        }
      },
    );

    const report = Effect.fn("web.backgroundActivity.report")(function* (ownerOnly = false) {
      const entries = yield* SubscriptionRef.get(registry.entries);
      const enabledEntries = [...entries.entries()].filter(([, entry]) => entry.enabled);
      const enabledIds = new Set(enabledEntries.map(([environmentId]) => environmentId));
      pruneDisabledEnvironments(enabledIds);
      for (const environmentId of acknowledgedGaps.keys()) {
        if (!entries.has(environmentId)) acknowledgedGaps.delete(environmentId);
      }
      for (const [environmentId, entry] of enabledEntries) {
        if (!ownerOnly || collection.isEnrolled(environmentId)) {
          yield* forkEnvironmentReport(environmentId, entry, { renewOwner: ownerOnly });
        }
      }
    });

    yield* Effect.acquireRelease(
      Effect.sync(() => {
        retainedScopeListeners.add(requestReport);
        document.addEventListener("visibilitychange", handleVisibilityChange);
        window.addEventListener("focus", requestReport);
        window.addEventListener("blur", requestReport);
        window.addEventListener("online", handleOnline);
        window.addEventListener("popstate", onPopState);
        window.addEventListener("pageshow", onPageShow);
        window.addEventListener("pagehide", onPageHide);
        for (const event of INTERACTION_EVENTS) {
          window.addEventListener(event, recordInteraction, inputListenerOptions);
        }
        const stopDesktopActivity = desktopBridge?.onOwnerActivityChanged?.(receiveDesktopActivity);
        const stopEmbeddedInput = observeEmbeddedInput(markVisibleGap);
        return { stopDesktopActivity, stopEmbeddedInput };
      }),
      ({ stopDesktopActivity, stopEmbeddedInput }) =>
        Effect.sync(() => {
          disposed = true;
          cancelAllPendingRetries();
          for (const environmentId of lookupInFlightByEnvironment.keys()) {
            cancelPendingLookup(environmentId);
          }
          stopDesktopActivity?.();
          stopEmbeddedInput();
          retainedScopeListeners.delete(requestReport);
          document.removeEventListener("visibilitychange", handleVisibilityChange);
          window.removeEventListener("focus", requestReport);
          window.removeEventListener("blur", requestReport);
          window.removeEventListener("online", handleOnline);
          window.removeEventListener("popstate", onPopState);
          window.removeEventListener("pageshow", onPageShow);
          window.removeEventListener("pagehide", onPageHide);
          for (const event of INTERACTION_EVENTS) {
            window.removeEventListener(event, recordInteraction, inputListenerOptions);
          }
        }),
    );

    yield* syncStateWatchers(yield* SubscriptionRef.get(registry.entries));
    yield* SubscriptionRef.changes(registry.entries).pipe(
      Stream.runForEach((entries) =>
        syncStateWatchers(entries).pipe(Effect.andThen(Effect.sync(requestReport))),
      ),
      Effect.forkScoped,
    );
    yield* Stream.fromQueue(reportRequests).pipe(
      Stream.debounce("250 millis"),
      Stream.runForEach(() => report()),
      Effect.forkScoped,
    );
    yield* Effect.sync(requestReport).pipe(
      Effect.repeat(Schedule.spaced(`${REPORT_INTERVAL_MS} millis`)),
      Effect.forkScoped,
    );
    yield* Effect.sleep(OWNER_ACTIVITY_REPORT_INTERVAL_MS).pipe(
      Effect.andThen(() => report(true)),
      Effect.forever,
      Effect.forkScoped,
    );
  }),
);
