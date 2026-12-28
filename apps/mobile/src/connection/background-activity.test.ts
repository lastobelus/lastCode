import { EnvironmentRegistry, EnvironmentSupervisor } from "@t3tools/client-runtime/connection";
import { type RpcSession } from "@t3tools/client-runtime/rpc";
import type { ClientActivityReportInput } from "@t3tools/contracts/background";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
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
  enabled: true,
  rejectNextReport: false,
  timeoutNextProbe: false,
}));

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
  it.effect("ignores inactive and skips periodic reports while backgrounded", () =>
    Effect.gen(function* () {
      setup();
      collection.enabled = false;
      const environmentId = EnvironmentId.make("environment-reporter-test");
      const entries = yield* SubscriptionRef.make(new Map([[environmentId, { enabled: true }]]));
      const session = {
        client: {
          [WS_METHODS.serverGetOwnerActivityCollection]: () =>
            Effect.suspend(() => {
              if (collection.timeoutNextProbe) {
                collection.timeoutNextProbe = false;
                return Effect.never;
              }
              return Effect.succeed({ generation: collection.enabled ? 1 : null });
            }),
          [WS_METHODS.serverReportClientActivity]: (input: ClientActivityReportInput) =>
            Effect.sync(() => {
              reports.push(input);
              if (collection.rejectNextReport) {
                collection.rejectNextReport = false;
                throw new Error("Report was not accepted");
              }
            }),
        },
      } as unknown as RpcSession;
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        session: yield* SubscriptionRef.make(Option.some(session)),
        target: { environmentId, label: "Test environment" },
      } as unknown as EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
      let calls = 0;
      const registry = EnvironmentRegistry.EnvironmentRegistry.of({
        entries,
        run: <A, E, R>(_environmentId: EnvironmentId, effect: Effect.Effect<A, E, R>) => {
          calls += 1;
          return effect.pipe(
            Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          );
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

      // A foreground tick queued before backgrounding can also report the new state.
      const firstHiddenReportIndex = reports.length;
      changeAppState("background");
      yield* TestClock.adjust("1 second");
      expect(reports[firstHiddenReportIndex]).toMatchObject({
        visible: false,
        ownerActivity: { interactionSequence: 2, coverageUnknownWhileHidden: true },
      });
      // Replacing the entry requests a fresh report while the app stays backgrounded.
      yield* SubscriptionRef.set(entries, new Map([[environmentId, { enabled: true }]]));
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
