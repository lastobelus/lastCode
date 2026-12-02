import { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import { type ClientActivityReportInput, EnvironmentId, WS_METHODS } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

const appState = vi.hoisted(() => {
  const state: { current: string; listener: ((next: string) => void) | undefined } = {
    current: "active",
    listener: undefined,
  };
  return state;
});

vi.mock("react-native", () => ({
  AppState: {
    get currentState() {
      return appState.current;
    },
    addEventListener: (_event: string, listener: (next: string) => void) => {
      appState.listener = listener;
      return { remove: () => (appState.listener = undefined) };
    },
  },
}));

const reports = vi.hoisted((): Array<ClientActivityReportInput> => []);
const collection = vi.hoisted(() => ({
  session: {},
  enabled: true,
  rejectNextReport: false,
  timeoutNextProbe: false,
}));

vi.mock("@t3tools/client-runtime/rpc", async (importOriginal) => {
  const Effect = await import("effect/Effect");
  return {
    ...(await importOriginal<typeof import("@t3tools/client-runtime/rpc")>()),
    currentSession: () => Effect.succeed(collection.session),
    requestInSession: (_session: object, method: string, input: ClientActivityReportInput) =>
      Effect.suspend(() => {
        if (method === WS_METHODS.serverGetOwnerActivityCollection) {
          if (collection.timeoutNextProbe) {
            collection.timeoutNextProbe = false;
            return Effect.never;
          }
          return Effect.succeed({ generation: collection.enabled ? 1 : null });
        }
        return Effect.sync(() => {
          reports.push(input);
          if (collection.rejectNextReport) {
            collection.rejectNextReport = false;
            throw new Error("Report was not accepted");
          }
        });
      }),
  };
});

vi.mock("expo-secure-store", () => ({
  deleteItemAsync: vi.fn(),
  getItemAsync: vi.fn(),
  setItemAsync: vi.fn(),
}));

vi.mock("expo-crypto", () => ({
  randomUUID: () => "00000000-0000-4000-8000-000000000001",
}));

import * as MobileSecureStorage from "../persistence/mobile-secure-storage";
import * as MobileStorage from "../persistence/mobile-storage";
import { layerReporter } from "./background-activity";
import {
  onRetainedMobileBackgroundScopesChange,
  observeMobileBackgroundActivitySubscription,
  retainedMobileBackgroundScopes,
} from "./background-activity-scopes";
import { recordMobileOwnerInteraction } from "./owner-interaction";

function setup() {
  appState.current = "active";
  appState.listener = undefined;
  reports.length = 0;
  collection.enabled = true;
  collection.rejectNextReport = false;
  collection.timeoutNextProbe = false;
}

function changeAppState(next: string) {
  appState.current = next;
  appState.listener?.(next);
}

describe("mobile background activity", () => {
  it.effect("retains VCS demand only while the mobile subscription is active", () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("mobile-environment");
      const releasePassive = yield* observeMobileBackgroundActivitySubscription({
        environmentId,
        method: WS_METHODS.subscribeVcsStatus,
        input: { cwd: "/workspace", includeRemote: false },
      });
      expect(retainedMobileBackgroundScopes(environmentId)).toEqual([]);
      const release = yield* observeMobileBackgroundActivitySubscription({
        environmentId,
        method: WS_METHODS.subscribeVcsStatus,
        input: { cwd: "/workspace" },
      });

      expect(retainedMobileBackgroundScopes(environmentId)).toEqual([
        { type: "vcs-status", cwd: "/workspace" },
      ]);

      yield* releasePassive;
      expect(retainedMobileBackgroundScopes(environmentId)).toEqual([
        { type: "vcs-status", cwd: "/workspace" },
      ]);

      yield* release;
      expect(retainedMobileBackgroundScopes(environmentId)).toEqual([]);
    }),
  );

  it.effect("keeps delimiter-containing environment and scope values distinct", () =>
    Effect.gen(function* () {
      const firstEnvironmentId = EnvironmentId.make("a");
      const secondEnvironmentId = EnvironmentId.make("a:vcs-status:b");
      const releaseFirst = yield* observeMobileBackgroundActivitySubscription({
        environmentId: firstEnvironmentId,
        method: WS_METHODS.subscribeVcsStatus,
        input: { cwd: "b:vcs-status:c" },
      });
      const releaseSecond = yield* observeMobileBackgroundActivitySubscription({
        environmentId: secondEnvironmentId,
        method: WS_METHODS.subscribeVcsStatus,
        input: { cwd: "c" },
      });

      expect(retainedMobileBackgroundScopes(firstEnvironmentId)).toEqual([
        { type: "vcs-status", cwd: "b:vcs-status:c" },
      ]);
      expect(retainedMobileBackgroundScopes(secondEnvironmentId)).toEqual([
        { type: "vcs-status", cwd: "c" },
      ]);

      yield* Effect.all([releaseFirst, releaseSecond]);
    }),
  );

  it.effect("returns a release handle when a retained-scope listener throws", () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("throwing-listener-environment");
      const removeListener = onRetainedMobileBackgroundScopesChange(() => {
        throw new Error("listener failed");
      });

      const release = yield* observeMobileBackgroundActivitySubscription({
        environmentId,
        method: WS_METHODS.subscribeVcsStatus,
        input: { cwd: "/workspace" },
      });
      expect(retainedMobileBackgroundScopes(environmentId)).toEqual([
        { type: "vcs-status", cwd: "/workspace" },
      ]);

      yield* release;
      expect(retainedMobileBackgroundScopes(environmentId)).toEqual([]);
      removeListener();
    }),
  );

  it.effect("ignores inactive and skips periodic reports while backgrounded", () =>
    Effect.gen(function* () {
      setup();
      collection.enabled = false;
      const entries = yield* SubscriptionRef.make(
        new Map([[EnvironmentId.make("environment-reporter-test"), {}]]),
      );
      let calls = 0;
      const registry = EnvironmentRegistry.EnvironmentRegistry.of({
        entries,
        run: <A, E, R>(_environmentId: EnvironmentId, effect: Effect.Effect<A, E, R>) => {
          calls += 1;
          return effect;
        },
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
      const secureStorage = MobileSecureStorage.MobileSecureStorage.of({
        getItem: () => Effect.succeed("device"),
        setItem: () => Effect.void,
        removeItem: () => Effect.void,
      });

      yield* Layer.build(
        layerReporter.pipe(
          Layer.provide(MobileStorage.layer),
          Layer.provide(Layer.succeed(MobileSecureStorage.MobileSecureStorage, secureStorage)),
          Layer.provide(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry)),
        ),
      );
      yield* TestClock.adjust("1 second");
      expect(calls).toBe(1);
      expect(reports.at(-1)).not.toHaveProperty("ownerActivity");

      changeAppState("background");
      yield* TestClock.adjust("1 second");
      expect(calls).toBe(2);

      yield* TestClock.adjust("60 seconds");
      expect(calls).toBe(2);

      collection.enabled = true;
      changeAppState("active");
      yield* TestClock.adjust("1 second");
      expect(calls).toBe(3);
      const startupMarker = reports.at(-1)?.ownerActivity;
      expect(startupMarker).toMatchObject({ interactionSequence: 0, coverageUnknown: true });

      yield* TestClock.adjust("25 seconds");
      expect(calls).toBe(4);

      changeAppState("inactive");
      yield* TestClock.adjust("25 seconds");
      expect(calls).toBe(5);
      expect(reports.at(-1)).toMatchObject({
        appState: "inactive",
        visible: true,
        focused: true,
        recentlyInteracted: true,
        ownerActivity: startupMarker,
      });

      changeAppState("active");
      yield* TestClock.adjust("1 second");
      expect(calls).toBe(5);

      changeAppState("background");
      yield* TestClock.adjust("1 second");
      expect(calls).toBe(6);
      expect(reports.at(-1)).toMatchObject({ appState: "background", visible: false });

      changeAppState("unknown");
      recordMobileOwnerInteraction();
      yield* TestClock.adjust("30 seconds");
      expect(calls).toBe(6);
      changeAppState("active");
      yield* TestClock.adjust("1 second");
      expect(reports.at(-1)?.ownerActivity).toEqual(startupMarker);

      recordMobileOwnerInteraction();
      yield* TestClock.adjust("1 second");
      const firstInputMarker = { ...startupMarker, interactionSequence: 1 };
      expect(reports.at(-1)?.ownerActivity).toEqual(firstInputMarker);
      yield* TestClock.adjust("25 seconds");
      expect(reports.at(-1)?.ownerActivity).toEqual(firstInputMarker);

      recordMobileOwnerInteraction();
      yield* TestClock.adjust("1 second");
      expect(reports.at(-1)?.ownerActivity).toEqual(firstInputMarker);
      yield* TestClock.adjust("25 seconds");
      expect(reports.at(-1)?.ownerActivity).toEqual({
        ...firstInputMarker,
        interactionSequence: 2,
      });

      changeAppState("background");
      yield* TestClock.adjust("1 second");
      collection.rejectNextReport = true;
      changeAppState("active");
      yield* TestClock.adjust("1 second");
      expect(collection.rejectNextReport).toBe(false);

      changeAppState("background");
      yield* TestClock.adjust("1 second");
      expect(reports.at(-1)).toMatchObject({
        visible: false,
        ownerActivity: { interactionSequence: 2, coverageUnknownWhileHidden: true },
      });
      const connected = yield* SubscriptionRef.get(entries);
      yield* SubscriptionRef.set(entries, new Map(connected));
      yield* TestClock.adjust("1 second");
      expect(reports.at(-1)).toMatchObject({ visible: false });
      expect(reports.at(-1)?.ownerActivity).not.toHaveProperty("coverageUnknownWhileHidden");

      collection.timeoutNextProbe = true;
      changeAppState("active");
      yield* TestClock.adjust("300 millis");
      expect(collection.timeoutNextProbe).toBe(false);
      changeAppState("background");
      const beforeTimeout = reports.length;
      yield* TestClock.adjust("2 seconds");
      expect(reports.length).toBeGreaterThan(beforeTimeout);
      expect(reports.at(-1)).toMatchObject({ visible: false, appState: "background" });
      expect(reports.at(-1)).not.toHaveProperty("ownerActivity");
      yield* TestClock.adjust("25 seconds");

      changeAppState("active");
      collection.enabled = false;
      yield* TestClock.adjust("25 seconds");
      expect(reports.at(-1)).toMatchObject({ clientKind: "mobile", visible: true });
      expect(reports.at(-1)).not.toHaveProperty("ownerActivity");
    }),
  );
});
