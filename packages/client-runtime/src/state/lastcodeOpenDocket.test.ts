import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  LastCodeOpenDocketAskId,
  MessageId,
  OPEN_DOCKET_RPC_METHODS,
  RunId,
  type LastCodeOpenDocketOrigin,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Stream from "effect/Stream";
import { Atom, AtomRegistry } from "effect/reactivity";
import { vi } from "vite-plus/test";
import type { ConnectionCatalogEntry } from "../connection/catalog.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type NetworkStatus,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import type { RpcSession } from "../rpc/session.ts";
import { createOpenDocketAtoms } from "./lastcodeOpenDocket.ts";

it.effect.each(["answered", "missing"] as const)(
  "refreshes a mounted origin until the response is %s and reads subsequent edits",
  (outcome) =>
    Effect.gen(function* () {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));
      const target = new PrimaryConnectionTarget({
        environmentId: EnvironmentId.make("docket-demo"),
        label: "Docket demo",
        httpBaseUrl: "https://docket.example",
        wsBaseUrl: "wss://docket.example",
      });
      const pending: LastCodeOpenDocketOrigin = {
        runId: RunId.make("run:demo"),
        detail: "Pick a rehearsal date.",
        unblocks: null,
        trigger: null,
        response: null,
        missingTrigger: true,
        missingResponse: false,
        changes: [],
      };
      const finished: LastCodeOpenDocketOrigin = {
        ...pending,
        missingResponse: outcome === "missing",
        response:
          outcome === "answered"
            ? {
                id: MessageId.make("message:answer"),
                text: "Which date works?",
                createdAt: "2026-01-01T00:00:00.000Z",
              }
            : null,
      };
      let current = pending;
      const requests: Array<{ readonly askId: LastCodeOpenDocketAskId }> = [];
      const session = {
        client: {
          [OPEN_DOCKET_RPC_METHODS.origin]: (input: { askId: LastCodeOpenDocketAskId }) =>
            Effect.sync(() => {
              requests.push(input);
              return current;
            }),
        },
      } as unknown as RpcSession;
      const state = yield* SubscriptionRef.make<SupervisorConnectionState>({
        ...AVAILABLE_CONNECTION_STATE,
        desired: true,
        network: "online" as const,
        phase: "connected" as const,
        attempt: 1,
        generation: 1,
      });
      const supervisor = EnvironmentSupervisor.of({
        target,
        state,
        session: yield* SubscriptionRef.make<Option.Option<RpcSession>>(Option.some(session)),
        prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(Option.none()),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      });
      const runtime = Atom.runtime(
        Layer.mock(EnvironmentRegistry)({
          entries: yield* SubscriptionRef.make<ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>>(
            new Map(),
          ),
          networkStatus: yield* SubscriptionRef.make<NetworkStatus>("online"),
          run: (_id, effect) => Effect.provideService(effect, EnvironmentSupervisor, supervisor),
          followStream: (_id, stream) =>
            Stream.provideService(stream, EnvironmentSupervisor, supervisor),
          stateChanges: () => SubscriptionRef.changes(state),
        }),
      );
      const atoms = createOpenDocketAtoms(runtime);
      const id = LastCodeOpenDocketAskId.make("rehearsal");
      const originFor = (version: number, notificationFailed: boolean) =>
        atoms.origin({
          environmentId: target.environmentId,
          ask: { id, version, notificationFailed },
        });
      const registry = AtomRegistry.make({
        scheduleTask: (task) => {
          let cancelled = false;
          queueMicrotask(() => {
            if (!cancelled) task();
          });
          return () => {
            cancelled = true;
          };
        },
      });
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
      const origin = originFor(1, false);
      let unmount = registry.mount(origin);
      yield* Effect.addFinalizer(() => Effect.sync(() => unmount()));
      const read = (atom: typeof origin) =>
        AtomRegistry.getResult(registry, atom, { suspendOnWaiting: true }).pipe(
          Effect.tap(() => Effect.yieldNow),
        );

      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(0));
      expect(yield* read(origin)).toEqual(pending);
      current = finished;
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(2_000));
      expect(yield* read(origin)).toEqual(finished);
      vi.advanceTimersByTime(6_000);
      expect(requests).toEqual([{ askId: id }, { askId: id }]);

      current = { ...finished, detail: "Only weekday rehearsals work." };
      const edited = originFor(2, false);
      unmount();
      unmount = registry.mount(edited);
      expect(yield* read(edited)).toEqual(current);

      const afterRejection = originFor(2, true);
      unmount();
      unmount = registry.mount(afterRejection);
      expect(yield* read(afterRejection)).toEqual(current);
      expect(requests).toEqual(Array.from({ length: 4 }, () => ({ askId: id })));
    }),
);
