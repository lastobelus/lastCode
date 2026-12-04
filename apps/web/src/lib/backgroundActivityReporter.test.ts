import { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import {
  type ClientActivityReportInput,
  type DesktopOwnerActivityState,
  EnvironmentId,
  WS_METHODS,
} from "@t3tools/contracts";
import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import {
  layer,
  observeBackgroundActivitySubscription,
  retainedBackgroundScopes,
} from "./backgroundActivityReporter.ts";

const reports = vi.hoisted((): Array<ClientActivityReportInput> => []);
const rpc = vi.hoisted(() => ({
  session: {},
  collection: vi.fn((): number | null => 1),
  rejectNextReport: false,
  delayNextProbe: false,
  timeoutNextProbe: false,
}));

vi.mock("@t3tools/client-runtime/rpc", async (importOriginal) => {
  const Effect = await import("effect/Effect");
  return {
    ...(await importOriginal<typeof import("@t3tools/client-runtime/rpc")>()),
    currentSession: () => Effect.succeed(rpc.session),
    requestInSession: (_session: object, method: string, input: ClientActivityReportInput) =>
      Effect.suspend(() => {
        if (method === WS_METHODS.serverGetOwnerActivityCollection) {
          if (rpc.timeoutNextProbe) {
            rpc.timeoutNextProbe = false;
            return Effect.never;
          }
          const status = { generation: rpc.collection() };
          if (rpc.delayNextProbe) {
            rpc.delayNextProbe = false;
            return Effect.sleep("500 millis").pipe(Effect.as(status));
          }
          return Effect.succeed(status);
        }
        return Effect.sync(() => {
          reports.push(input);
          if (rpc.rejectNextReport) {
            rpc.rejectNextReport = false;
            throw new Error("Report was not accepted");
          }
        });
      }),
  };
});

class TrustedInput extends Event {
  override get isTrusted() {
    return true;
  }
}

describe("wasRecentlyInteracted", () => {
  it.effect("retains an observed subscription until its returned finalizer runs", () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("environment-observation-test");
      const scope = { type: "vcs-status" as const, cwd: "/repo" };
      const releasePassive = yield* observeBackgroundActivitySubscription({
        environmentId,
        method: WS_METHODS.subscribeVcsStatus,
        input: { cwd: scope.cwd, includeRemote: false },
      });
      expect(retainedBackgroundScopes(environmentId)).toEqual([]);
      const release = yield* observeBackgroundActivitySubscription({
        environmentId,
        method: WS_METHODS.subscribeVcsStatus,
        input: { cwd: scope.cwd },
      });

      expect(retainedBackgroundScopes(environmentId)).toEqual([scope]);

      yield* releasePassive;
      expect(retainedBackgroundScopes(environmentId)).toEqual([scope]);

      yield* release;
      expect(retainedBackgroundScopes(environmentId)).toEqual([]);
    }),
  );

  it.effect("keeps delimiter-containing environment and scope values distinct", () =>
    Effect.gen(function* () {
      const firstEnvironmentId = EnvironmentId.make("a");
      const secondEnvironmentId = EnvironmentId.make("a:vcs-status:b");
      const releaseFirst = yield* observeBackgroundActivitySubscription({
        environmentId: firstEnvironmentId,
        method: WS_METHODS.subscribeVcsStatus,
        input: { cwd: "b:vcs-status:c" },
      });
      const releaseSecond = yield* observeBackgroundActivitySubscription({
        environmentId: secondEnvironmentId,
        method: WS_METHODS.subscribeVcsStatus,
        input: { cwd: "c" },
      });

      expect(retainedBackgroundScopes(firstEnvironmentId)).toEqual([
        { type: "vcs-status", cwd: "b:vcs-status:c" },
      ]);
      expect(retainedBackgroundScopes(secondEnvironmentId)).toEqual([
        { type: "vcs-status", cwd: "c" },
      ]);

      yield* Effect.all([releaseFirst, releaseSecond]);
    }),
  );
});

describe("layer", () => {
  let target: EventTarget;
  const querySelectorAll = vi.fn();
  let navigation: PerformanceNavigationTiming["type"];
  const sessionStorage = new Map<string, string>();

  beforeEach(() => {
    reports.length = 0;
    rpc.session = {};
    rpc.collection.mockReset().mockReturnValue(1);
    rpc.rejectNextReport = false;
    rpc.delayNextProbe = false;
    rpc.timeoutNextProbe = false;
    navigation = "navigate";
    sessionStorage.clear();
    target = new EventTarget();
    querySelectorAll.mockReset().mockReturnValue([]);
    const listeners = {
      addEventListener: target.addEventListener.bind(target),
      removeEventListener: target.removeEventListener.bind(target),
    };
    vi.stubGlobal("window", {
      ...listeners,
      localStorage: { getItem: () => "client", setItem: () => undefined },
      sessionStorage: {
        getItem: (key: string) => sessionStorage.get(key),
        setItem: (key: string, value: string) => sessionStorage.set(key, value),
        removeItem: (key: string) => sessionStorage.delete(key),
      },
      performance: { getEntriesByType: () => [{ type: navigation }] },
      navigator: { userActivation: { isActive: true } },
      innerWidth: 800,
      innerHeight: 600,
    });
    vi.stubGlobal("document", {
      ...listeners,
      dispatchEvent: target.dispatchEvent.bind(target),
      visibilityState: "visible",
      hasFocus: () => true,
      querySelectorAll,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // As when an environment's connection is torn down while its report is in flight.
  it.effect("keeps reporting after a report is interrupted", () =>
    Effect.gen(function* () {
      const entries = yield* SubscriptionRef.make(
        new Map([[EnvironmentId.make("environment-reporter-test"), {}]]),
      );
      let calls = 0;
      const registry = EnvironmentRegistry.EnvironmentRegistry.of({
        entries,
        run: () => {
          calls += 1;
          return calls === 1 ? Effect.failCause(Cause.interrupt()) : Effect.void;
        },
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);

      yield* Layer.build(
        layer.pipe(Layer.provide(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry))),
      );
      yield* TestClock.adjust("1 second");
      expect(calls).toBe(1);

      yield* TestClock.adjust("25 seconds");
      expect(calls).toBe(2);
    }),
  );

  it.effect("keeps reporting after a report never settles", () =>
    Effect.gen(function* () {
      const entries = yield* SubscriptionRef.make(
        new Map([[EnvironmentId.make("environment-reporter-test"), {}]]),
      );
      let calls = 0;
      const registry = EnvironmentRegistry.EnvironmentRegistry.of({
        entries,
        run: () => {
          calls += 1;
          return calls === 1 ? Effect.never : Effect.void;
        },
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);

      yield* Layer.build(
        layer.pipe(Layer.provide(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry))),
      );
      yield* TestClock.adjust("1 second");
      expect(calls).toBe(1);

      yield* TestClock.adjust("25 seconds");
      expect(calls).toBe(2);
    }),
  );

  it.effect("coalesces input and keeps its marker across reconnects and same-window reload", () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("environment-reporter-test");
      const connected = new Map([[environmentId, {}]]);
      const entries = yield* SubscriptionRef.make(connected);
      const registry = EnvironmentRegistry.EnvironmentRegistry.of({
        entries,
        run: (_environmentId: EnvironmentId, effect: Effect.Effect<unknown>) => effect,
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
      const reporter = Layer.build(
        layer.pipe(Layer.provide(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry))),
      );

      const instanceId = yield* Effect.scoped(
        Effect.gen(function* () {
          yield* reporter;
          yield* TestClock.adjust("1 second");
          const marker = reports.at(-1)?.ownerActivity;
          expect(marker).toMatchObject({ interactionSequence: 0, coverageUnknown: false });
          expect(reports.at(-1)?.recentlyInteracted).toBe(true);

          target.dispatchEvent(new Event("pointerdown"));
          target.dispatchEvent(new TrustedInput("scroll"));
          target.dispatchEvent(new TrustedInput("focus"));
          yield* TestClock.adjust("1 second");
          expect(reports.at(-1)?.ownerActivity).toEqual(marker);

          target.dispatchEvent(new TrustedInput("pointerdown"));
          yield* TestClock.adjust("1 second");
          expect(reports.at(-1)?.ownerActivity).toEqual({ ...marker, interactionSequence: 1 });

          const reportCount = reports.length;
          target.dispatchEvent(new TrustedInput("keydown"));
          target.dispatchEvent(new TrustedInput("wheel"));
          yield* TestClock.adjust("1 second");
          expect(reports).toHaveLength(reportCount);
          yield* TestClock.adjust("25 seconds");
          expect(reports.at(-1)?.ownerActivity).toEqual({ ...marker, interactionSequence: 3 });
          yield* TestClock.adjust("25 seconds");
          expect(reports.at(-1)?.ownerActivity).toEqual({ ...marker, interactionSequence: 3 });

          yield* SubscriptionRef.set(entries, new Map());
          yield* TestClock.adjust("1 second");
          yield* SubscriptionRef.set(entries, connected);
          yield* TestClock.adjust("1 second");
          expect(reports.at(-1)?.ownerActivity).toEqual({ ...marker, interactionSequence: 3 });

          target.dispatchEvent(new TrustedInput("touchmove"));
          yield* TestClock.adjust("1 second");
          expect(reports.at(-1)?.ownerActivity).toEqual({ ...marker, interactionSequence: 4 });
          expect(sessionStorage.size).toBe(0);
          target.dispatchEvent(new TrustedInput("keydown"));
          target.dispatchEvent(new Event("pagehide"));
          const [handoff] = sessionStorage.values();
          expect(JSON.parse(handoff!)).toEqual({
            instanceId: marker?.instanceId,
            enrollments: [["environment-reporter-test", { generation: 1, interactionSequence: 5 }]],
          });
          return marker?.instanceId;
        }),
      );

      navigation = "reload";
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* reporter;
          yield* TestClock.adjust("1 second");
          expect(reports.at(-1)?.ownerActivity).toEqual({
            instanceId,
            generation: 1,
            interactionSequence: 5,
            coverageUnknown: true,
            coverageUnknownWhileHidden: true,
          });
          expect(sessionStorage.size).toBe(0);
        }),
      );

      navigation = "navigate";
      yield* reporter;
      yield* TestClock.adjust("1 second");
      expect(reports.at(-1)?.ownerActivity).toMatchObject({ interactionSequence: 0 });
      expect(reports.at(-1)?.ownerActivity?.instanceId).not.toBe(instanceId);
    }),
  );

  it.effect("flags a visible embedded guest without counting it as input", () =>
    Effect.gen(function* () {
      const entries = yield* SubscriptionRef.make(
        new Map([[EnvironmentId.make("environment-reporter-test"), {}]]),
      );
      const registry = EnvironmentRegistry.EnvironmentRegistry.of({
        entries,
        run: (_environmentId: EnvironmentId, effect: Effect.Effect<unknown>) => effect,
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
      querySelectorAll.mockReturnValue([
        {
          getBoundingClientRect: () => ({
            width: 100,
            height: 100,
            top: 0,
            right: 100,
            bottom: 100,
            left: 0,
          }),
        },
      ]);

      yield* Layer.build(
        layer.pipe(Layer.provide(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry))),
      );
      yield* TestClock.adjust("1 second");
      expect(reports.at(-1)?.ownerActivity).toMatchObject({
        interactionSequence: 0,
        coverageUnknown: true,
      });
    }),
  );

  it.effect("keeps brief embedded and attachment picker gaps until a report succeeds", () =>
    Effect.gen(function* () {
      const entries = yield* SubscriptionRef.make(
        new Map([[EnvironmentId.make("environment-reporter-test"), {}]]),
      );
      const registry = EnvironmentRegistry.EnvironmentRegistry.of({
        entries,
        run: (_environmentId: EnvironmentId, effect: Effect.Effect<unknown>) => effect,
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
      let onMutations: (records: ReadonlyArray<unknown>) => void = () => {};
      vi.stubGlobal(
        "MutationObserver",
        class {
          constructor(callback: typeof onMutations) {
            onMutations = callback;
          }
          observe() {}
          disconnect() {}
        },
      );
      vi.stubGlobal(
        "Element",
        class {
          readonly isConnected = false;
          matches = () => true;
          querySelectorAll = () => [];
          getBoundingClientRect = () => ({ width: 0, height: 0 });
        },
      );
      vi.stubGlobal(
        "HTMLInputElement",
        class extends EventTarget {
          readonly type = "file";
          readonly disabled = false;
        },
      );
      yield* Layer.build(
        layer.pipe(Layer.provide(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry))),
      );
      yield* TestClock.adjust("1 second");
      const marker = reports.at(-1)?.ownerActivity;
      const latched = { ...marker, coverageUnknown: true, coverageUnknownWhileHidden: true };
      expect(marker).toMatchObject({ interactionSequence: 0, coverageUnknown: false });

      rpc.rejectNextReport = true;
      // A guest was mounted and removed before the batched mutation callback or report.
      onMutations([{ addedNodes: [new Element()] }, { addedNodes: [] }]);
      yield* TestClock.adjust("1 second");
      expect(reports.at(-1)?.ownerActivity).toEqual(latched);
      Object.assign(document, { visibilityState: "hidden" });
      document.dispatchEvent(new Event("visibilitychange"));
      yield* TestClock.adjust("1 second");
      expect(reports.at(-1)).toMatchObject({ visible: false, ownerActivity: latched });
      Object.assign(document, { visibilityState: "visible" });
      yield* TestClock.adjust("25 seconds");
      expect(reports.at(-1)?.ownerActivity).toEqual(marker);

      const guest = new Element();
      onMutations([
        { type: "attributes", target: guest, oldValue: "true" },
        { type: "attributes", target: guest, oldValue: null },
      ]);
      yield* TestClock.adjust("1 second");
      expect(reports.at(-1)?.ownerActivity).toEqual(latched);
      yield* TestClock.adjust("25 seconds");
      expect(reports.at(-1)?.ownerActivity).toEqual(marker);

      const input = new HTMLInputElement();
      const pickerClick = new Event("click");
      Object.defineProperty(pickerClick, "target", { value: input });
      target.dispatchEvent(pickerClick);
      yield* TestClock.adjust("1 second");
      expect(reports.at(-1)?.ownerActivity).toEqual(latched);
      yield* TestClock.adjust("25 seconds");
      expect(reports.at(-1)?.ownerActivity).toEqual({ ...marker, coverageUnknown: true });
      input.dispatchEvent(new TrustedInput("cancel"));
      yield* TestClock.adjust("1 second");
      expect(reports.at(-1)?.ownerActivity).toEqual(latched);
      yield* TestClock.adjust("25 seconds");
      expect(reports.at(-1)?.ownerActivity).toEqual(marker);

      target.dispatchEvent(pickerClick);
      input.dispatchEvent(new TrustedInput("change"));
      yield* TestClock.adjust("1 second");
      expect(reports.at(-1)?.ownerActivity).toEqual(latched);
      yield* TestClock.adjust("25 seconds");
      expect(reports.at(-1)?.ownerActivity).toEqual(marker);

      target.dispatchEvent(new TrustedInput("popstate"));
      yield* TestClock.adjust("1 second");
      expect(reports.at(-1)?.ownerActivity).toEqual(latched);
      yield* TestClock.adjust("25 seconds");
      expect(reports.at(-1)?.ownerActivity).toEqual(marker);
    }),
  );

  it.effect("keeps ordinary presence while negotiating opt-in on each RPC session", () =>
    Effect.gen(function* () {
      const entries = yield* SubscriptionRef.make(
        new Map([[EnvironmentId.make("environment-reporter-test"), {}]]),
      );
      const registry = EnvironmentRegistry.EnvironmentRegistry.of({
        entries,
        run: (_environmentId: EnvironmentId, effect: Effect.Effect<unknown>) => effect,
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
      rpc.collection.mockReturnValue(null);
      yield* Layer.build(
        layer.pipe(Layer.provide(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry))),
      );
      yield* TestClock.adjust("1 second");
      expect(reports.at(-1)).not.toHaveProperty("ownerActivity");
      target.dispatchEvent(new TrustedInput("keydown"));
      yield* TestClock.adjust("1 second");
      expect(rpc.collection).toHaveBeenCalledTimes(1);
      target.dispatchEvent(new Event("pagehide"));
      expect(sessionStorage.size).toBe(0);

      rpc.collection.mockReturnValue(1);
      yield* TestClock.adjust("25 seconds");
      expect(reports.at(-1)?.ownerActivity).toMatchObject({ interactionSequence: 0 });

      rpc.collection.mockReturnValue(null);
      target.dispatchEvent(new TrustedInput("focus"));
      yield* TestClock.adjust("1 second");
      expect(reports.at(-1)).not.toHaveProperty("ownerActivity");
      expect(rpc.collection).toHaveBeenCalledTimes(3);
      target.dispatchEvent(new Event("pagehide"));
      expect(sessionStorage.size).toBe(0);

      rpc.session = {};
      rpc.collection.mockImplementation(() => {
        throw new Error("Unknown request tag");
      });
      target.dispatchEvent(new TrustedInput("focus"));
      yield* TestClock.adjust("1 second");
      expect(rpc.collection).toHaveBeenCalledTimes(4);
      expect(reports.at(-1)).toMatchObject({ clientKind: "web", visible: true });
      expect(reports.at(-1)).not.toHaveProperty("ownerActivity");

      rpc.collection.mockReturnValue(3);
      yield* TestClock.adjust("25 seconds");
      expect(reports.at(-1)?.ownerActivity).toMatchObject({
        generation: 3,
        interactionSequence: 0,
      });
    }),
  );

  it.effect("retains input during initial enrollment through a failed report", () =>
    Effect.gen(function* () {
      const entries = yield* SubscriptionRef.make(
        new Map([[EnvironmentId.make("environment-reporter-test"), {}]]),
      );
      const registry = EnvironmentRegistry.EnvironmentRegistry.of({
        entries,
        run: (_environmentId: EnvironmentId, effect: Effect.Effect<unknown>) => effect,
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
      rpc.delayNextProbe = true;
      rpc.rejectNextReport = true;
      yield* Layer.build(
        layer.pipe(Layer.provide(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry))),
      );
      target.dispatchEvent(new TrustedInput("keydown"));
      yield* TestClock.adjust("300 millis");
      expect(rpc.collection).toHaveBeenCalledTimes(1);
      expect(reports).toHaveLength(0);

      target.dispatchEvent(new TrustedInput("keydown"));
      yield* TestClock.adjust("1 second");
      expect(reports.at(-1)?.ownerActivity).toMatchObject({ interactionSequence: 1 });

      yield* TestClock.adjust("25 seconds");
      expect(reports.at(-1)?.ownerActivity).toMatchObject({ interactionSequence: 1 });
      expect(reports).toHaveLength(2);
    }),
  );

  it.effect("uses native input deltas and reports a gap that closes before the next report", () =>
    Effect.gen(function* () {
      const entries = yield* SubscriptionRef.make(
        new Map([[EnvironmentId.make("environment-reporter-test"), {}]]),
      );
      const registry = EnvironmentRegistry.EnvironmentRegistry.of({
        entries,
        run: (_environmentId: EnvironmentId, effect: Effect.Effect<unknown>) => effect,
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
      let state: DesktopOwnerActivityState = {
        coverageSequence: 1,
        coverageUnknownWhileHiddenSequence: 0,
        interactionSequence: 3,
        coverageUnknown: false,
        coverageUnknownWhileHidden: false,
      };
      let nativeBridgeResponsive = true;
      const pendingSnapshot = new Promise<DesktopOwnerActivityState>(() => {});
      const subscription: { deliver?: (state: DesktopOwnerActivityState) => void } = {};
      Object.assign(window, {
        desktopBridge: {
          getOwnerActivityState: () =>
            nativeBridgeResponsive ? Promise.resolve(state) : pendingSnapshot,
          onOwnerActivityChanged: (listener: (state: DesktopOwnerActivityState) => void) => {
            subscription.deliver = listener;
            return () => {
              delete subscription.deliver;
            };
          },
        },
      });
      yield* Layer.build(
        layer.pipe(Layer.provide(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry))),
      );
      yield* TestClock.adjust("1 second");
      expect(reports.at(-1)).toMatchObject({
        clientKind: "desktop-renderer",
        ownerActivity: { interactionSequence: 0, coverageUnknown: false },
      });

      Object.assign(document, { visibilityState: "hidden" });
      subscription.deliver?.({
        ...state,
        coverageSequence: 2,
        coverageUnknownWhileHiddenSequence: 1,
        coverageUnknown: true,
        coverageUnknownWhileHidden: true,
      });
      state = { ...state, coverageSequence: 3, coverageUnknownWhileHiddenSequence: 2 };
      // The IPC reply reveals the close even without a corresponding push notification.
      yield* TestClock.adjust("1 second");
      expect(reports.at(-1)).toMatchObject({
        visible: false,
        ownerActivity: {
          interactionSequence: 0,
          coverageUnknown: true,
          coverageUnknownWhileHidden: true,
        },
      });
      Object.assign(document, { visibilityState: "visible" });

      yield* TestClock.adjust("50 seconds");
      expect(reports.at(-1)?.ownerActivity).toMatchObject({
        interactionSequence: 0,
        coverageUnknown: false,
      });

      state = { ...state, interactionSequence: 4 };
      subscription.deliver?.(state);
      yield* TestClock.adjust("1 second");
      expect(reports.at(-1)).toMatchObject({
        recentlyInteracted: false,
        ownerActivity: { interactionSequence: 1, coverageUnknown: false },
      });
      yield* TestClock.adjust("25 seconds");
      expect(reports.at(-1)?.ownerActivity?.interactionSequence).toBe(1);

      rpc.timeoutNextProbe = true;
      Object.assign(document, { visibilityState: "hidden" });
      state = {
        ...state,
        coverageSequence: 4,
        coverageUnknownWhileHiddenSequence: 3,
        coverageUnknownWhileHidden: true,
      };
      subscription.deliver?.(state);
      yield* TestClock.adjust("2 seconds");
      expect(rpc.timeoutNextProbe).toBe(false);
      expect(reports.at(-1)).toMatchObject({ clientKind: "desktop-renderer", visible: false });
      expect(reports.at(-1)).not.toHaveProperty("ownerActivity");

      Object.assign(document, { visibilityState: "visible" });
      nativeBridgeResponsive = false;
      yield* TestClock.adjust("27 seconds");
      expect(reports.at(-1)?.ownerActivity).toMatchObject({
        interactionSequence: 1,
        coverageUnknown: true,
      });
    }),
  );
});
