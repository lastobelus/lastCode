import { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import {
  currentSession,
  EnvironmentRpcSubscriptionObserver,
  makeOwnerActivityCollection,
  requestInSession,
  type EnvironmentRpcSubscriptionObservation,
} from "@t3tools/client-runtime/rpc";
import {
  type BackgroundScope,
  type ClientActivityReportInput,
  type DesktopOwnerActivityState,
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

import {
  hasUnobservedEmbeddedInput,
  observeEmbeddedInput,
  observeFilePicker,
  readOwnerActivityIdentity,
  saveOwnerActivityReloadHandoff,
} from "./ownerActivitySurfaces";
import { randomUUID } from "./utils";

const CLIENT_ID_STORAGE_KEY = "t3.backgroundActivity.clientId";
const REPORT_INTERVAL_MS = 25_000;
// Shorter than the interval, so a report that never settles cannot hold up the next one.
const REPORT_TIMEOUT_MS = 15_000;
const DESKTOP_STATE_TIMEOUT_MS = 1_000;
const LEASE_TTL_MS = 45_000;
const RECENT_INTERACTION_WINDOW_MS = LEASE_TTL_MS;
const BASELINE_SCOPES: ReadonlyArray<BackgroundScope> = [{ type: "provider-status" }];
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

function wasRecentlyInteracted(lastInteractionAtMs: number, observedAtMs: number): boolean {
  return (
    lastInteractionAtMs <= observedAtMs &&
    observedAtMs - lastInteractionAtMs <= RECENT_INTERACTION_WINDOW_MS
  );
}

function createActivityReport(
  environmentId: EnvironmentId,
  lastInteractionAtMs: number,
  observedAtMs: number,
  ownerActivity: ClientActivityReportInput["ownerActivity"],
): ClientActivityReportInput {
  const scopes = [...BASELINE_SCOPES];
  for (const entry of retainedScopes.values()) {
    if (entry.environmentId === environmentId) {
      scopes.push(entry.scope);
    }
  }
  return {
    environmentId,
    clientId: getClientId(),
    clientKind: resolveClientKind(),
    visible: document.visibilityState === "visible",
    focused: document.hasFocus(),
    recentlyInteracted: wasRecentlyInteracted(lastInteractionAtMs, observedAtMs),
    appState: document.visibilityState === "visible" ? "active" : "background",
    scopes,
    ttlMs: LEASE_TTL_MS,
    observedAt: DateTime.makeUnsafe(observedAtMs),
    ...(ownerActivity === undefined ? {} : { ownerActivity }),
  };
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
    const reportRequests = yield* Queue.sliding<void>(1);
    const requestReport = () => Queue.offerUnsafe(reportRequests, undefined);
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
        !wasRecentlyInteracted(lastOwnerInteractionAtMs, observedAtMs);
      lastOwnerInteractionAtMs = observedAtMs;
      interactionSequence += count;
      if (wasIdle) requestReport();
    };
    const recordInteraction = (event: Event) => {
      if (!event.isTrusted) return;
      const observedAtMs = clock.currentTimeMillisUnsafe();
      lastInteractionAtMs = observedAtMs;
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

    const report = Effect.gen(function* () {
      const entries = yield* SubscriptionRef.get(registry.entries);
      for (const environmentId of acknowledgedGaps.keys()) {
        if (!entries.has(environmentId)) acknowledgedGaps.delete(environmentId);
      }
      if (entries.size === 0) return;
      const desktopActivityAvailable = yield* readDesktopActivity;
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
                const acknowledged = acknowledgedGaps.get(environmentId);
                const visible = document.visibilityState === "visible";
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
                  createActivityReport(
                    environmentId,
                    lastInteractionAtMs,
                    clock.currentTimeMillisUnsafe(),
                    ownerActivity,
                  ),
                );
                if (ownerActivity) acknowledgedGaps.set(environmentId, gaps);
              }),
            )
            // Not `ignore`: tearing down an environment mid-request interrupts its report,
            // and an interrupt leaking out here would end the reporting loop for good.
            // The timeout covers a live connection that never answers, which would stall it.
            .pipe(Effect.timeout(`${REPORT_TIMEOUT_MS} millis`), Effect.ignoreCause),
        { concurrency: "unbounded", discard: true },
      );
    }).pipe(Effect.withSpan("web.backgroundActivity.report"));

    yield* Effect.acquireRelease(
      Effect.sync(() => {
        retainedScopeListeners.add(requestReport);
        document.addEventListener("visibilitychange", requestReport);
        window.addEventListener("focus", requestReport);
        window.addEventListener("blur", requestReport);
        window.addEventListener("online", requestReport);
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
          stopDesktopActivity?.();
          stopEmbeddedInput();
          retainedScopeListeners.delete(requestReport);
          document.removeEventListener("visibilitychange", requestReport);
          window.removeEventListener("focus", requestReport);
          window.removeEventListener("blur", requestReport);
          window.removeEventListener("online", requestReport);
          window.removeEventListener("popstate", onPopState);
          window.removeEventListener("pageshow", onPageShow);
          window.removeEventListener("pagehide", onPageHide);
          for (const event of INTERACTION_EVENTS) {
            window.removeEventListener(event, recordInteraction, inputListenerOptions);
          }
        }),
    );

    yield* SubscriptionRef.changes(registry.entries).pipe(
      Stream.runForEach(() => Effect.sync(requestReport)),
      Effect.forkScoped,
    );
    yield* Stream.fromQueue(reportRequests).pipe(
      Stream.debounce("250 millis"),
      Stream.runForEach(() => report),
      Effect.forkScoped,
    );
    yield* Effect.sync(requestReport).pipe(
      Effect.repeat(Schedule.spaced(`${REPORT_INTERVAL_MS} millis`)),
      Effect.forkScoped,
    );
  }),
);
