import { expect, it } from "@effect/vitest";
import { AuthOrchestrationReadScope, type AuthSessionState } from "@t3tools/contracts/auth";
import { EnvironmentId, MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  LastCodeOpenDocketAskId,
  LastCodeOpenDocketError,
  OPEN_DOCKET_RPC_METHODS,
  type LastCodeOpenDocketListing,
  type LastCodeOpenDocketReadyUpdate,
  type LastCodeOpenDocketOrigin,
} from "@t3tools/contracts/lastcodeOpenDocket";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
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
import { createOpenDocketAtoms, isAskReadyForOwner } from "./lastcodeOpenDocket.ts";

const sessions = Atom.family((_id: EnvironmentId) =>
  Atom.make<AsyncResult.AsyncResult<AuthSessionState>>(AsyncResult.initial()),
);
vi.mock("./session.ts", () => ({
  createEnvironmentSessionAtoms: () => ({ sessionStateAtom: sessions }),
}));

it.effect.each(["answered", "missing"] as const)(
  "refreshes a mounted origin until the response is %s and after history changes",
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
      const historyRevision = Atom.make("1:0");
      const origin = Atom.make((get) =>
        get(
          atoms.origin({
            environmentId: target.environmentId,
            input: { askId: id, historyRevision: get(historyRevision) },
          }),
        ),
      );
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
      const unmount = registry.mount(origin);
      yield* Effect.addFinalizer(() => Effect.sync(unmount));
      const read = AtomRegistry.getResult(registry, origin, { suspendOnWaiting: true }).pipe(
        Effect.tap(() => Effect.yieldNow),
      );

      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(0));
      expect(yield* read).toEqual(pending);
      current = finished;
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(2_000));
      expect(yield* read).toEqual(finished);
      vi.advanceTimersByTime(6_000);
      expect(requests).toEqual([{ askId: id }, { askId: id }]);

      current = { ...finished, detail: "Only weekday rehearsals work." };
      registry.set(historyRevision, "2:0");
      expect(yield* read).toEqual(current);

      registry.set(historyRevision, "2:1");
      expect(yield* read).toEqual(current);
      expect(requests).toEqual(Array.from({ length: 4 }, () => ({ askId: id })));
    }),
);

it("counts only ready asks without an owner reply pending", () => {
  expect(isAskReadyForOwner({ state: "ready" })).toBe(true);
  expect(isAskReadyForOwner({ state: "ready", replyPending: false })).toBe(true);
  expect(isAskReadyForOwner({ state: "ready", replyPending: true })).toBe(false);
  expect(isAskReadyForOwner({ state: "draft" })).toBe(false);
  expect(isAskReadyForOwner({ state: "waiting" })).toBe(false);
});

it.effect("refreshes a mounted listing when a queued reply is cancelled before a live update", () =>
  Effect.gen(function* () {
    const target = new PrimaryConnectionTarget({
      environmentId: EnvironmentId.make("docket-demo"),
      label: "Docket demo",
      httpBaseUrl: "https://docket.example",
      wsBaseUrl: "wss://docket.example",
    });
    const timestamp = "2026-01-01T00:00:00.000Z";
    const ready: LastCodeOpenDocketListing = {
      asks: [
        {
          id: LastCodeOpenDocketAskId.make("rehearsal"),
          version: 1,
          state: "ready",
          source: "agent",
          blocking: false,
          title: "Confirm the rehearsal",
          createdAt: timestamp,
          updatedAt: timestamp,
          notificationFailed: false,
        },
      ],
      closedCount: 0,
      revision: 1,
      historyRevision: "1:0",
      hasUndeliveredNotice: false,
    };
    const queued = { ...ready, asks: ready.asks.map((ask) => ({ ...ask, replyPending: true })) };
    let snapshot = ready;
    let unavailable = false;
    const list = vi.fn(() =>
      unavailable
        ? Stream.fail(new LastCodeOpenDocketError({ message: "listing unavailable" }))
        : Stream.concat(Stream.succeed(snapshot), Stream.never),
    );
    const session = {
      client: { [OPEN_DOCKET_RPC_METHODS.subscribe]: list },
    } as unknown as RpcSession;
    const supervisor = EnvironmentSupervisor.of({
      target,
      state: yield* SubscriptionRef.make<SupervisorConnectionState>({
        ...AVAILABLE_CONNECTION_STATE,
        desired: true,
        network: "online",
        phase: "connected",
      }),
      session: yield* SubscriptionRef.make<Option.Option<RpcSession>>(Option.some(session)),
      prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(Option.none()),
      connect: Effect.void,
      disconnect: Effect.void,
      retryNow: Effect.void,
    });
    const atoms = createOpenDocketAtoms(
      Atom.runtime(
        Layer.mock(EnvironmentRegistry)({
          entries: yield* SubscriptionRef.make<ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>>(
            new Map(),
          ),
          networkStatus: yield* SubscriptionRef.make<NetworkStatus>("online"),
          run: (_id, effect) => Effect.provideService(effect, EnvironmentSupervisor, supervisor),
          followStream: (_id, stream) =>
            Stream.provideService(stream, EnvironmentSupervisor, supervisor),
        }),
      ),
    );
    const registry = AtomRegistry.make();
    yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
    const input = {
      environmentId: target.environmentId,
      input: { threadId: ThreadId.make("rehearsal") },
    };
    const open = atoms.open(input);
    yield* AtomRegistry.mount(registry, open);
    expect(yield* AtomRegistry.getResult(registry, open)).toBe(ready);
    snapshot = queued;
    expect(yield* atoms.readOpen.run(registry, input)).toBe(queued);
    snapshot = { ...ready };
    expect(yield* atoms.refreshOpen.run(registry, input)).toBe(snapshot);
    expect(list).toHaveBeenCalledTimes(3);
    expect((yield* AtomRegistry.getResult(registry, open)).asks[0]?.replyPending).toBeUndefined();

    unavailable = true;
    expect(yield* atoms.refreshOpen.run(registry, input).pipe(Effect.flip)).toMatchObject({
      message: "listing unavailable",
    });
    unavailable = false;
    expect(yield* atoms.readOpen.run(registry, input)).toBe(snapshot);
  }),
);

it.effect("replaces summaries on reconnect and drops counts when read access is revoked", () =>
  Effect.gen(function* () {
    const local = EnvironmentId.make("local-docket");
    const remote = EnvironmentId.make("remote-docket");
    const target = (environmentId: EnvironmentId) =>
      new PrimaryConnectionTarget({
        environmentId,
        label: environmentId,
        httpBaseUrl: "https://docket.example",
        wsBaseUrl: "wss://docket.example",
      });
    const threadId = ThreadId.make("same-thread");
    const absent = ThreadId.make("absent");
    const makeRpc = (
      readyCount: number,
      updates = Stream.never as Stream.Stream<LastCodeOpenDocketReadyUpdate>,
    ) =>
      ({
        client: {
          [OPEN_DOCKET_RPC_METHODS.subscribeReady]: () =>
            Stream.concat(
              Stream.succeed<LastCodeOpenDocketReadyUpdate>({
                _tag: "snapshot",
                entries: [{ threadId, readyCount }],
              }),
              updates,
            ),
        },
      }) as unknown as RpcSession;
    const localUpdates = yield* Queue.unbounded<LastCodeOpenDocketReadyUpdate>();
    const makeSupervisor = Effect.fnUntraced(function* (
      environmentId: EnvironmentId,
      rpc: RpcSession,
    ) {
      const state = yield* SubscriptionRef.make<SupervisorConnectionState>({
        ...AVAILABLE_CONNECTION_STATE,
        phase: "connected",
        desired: true,
        network: "online",
      });
      const session = yield* SubscriptionRef.make<Option.Option<RpcSession>>(Option.some(rpc));
      return EnvironmentSupervisor.of({
        target: target(environmentId),
        state,
        session,
        prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      });
    });
    const localSupervisor = yield* makeSupervisor(
      local,
      makeRpc(1, Stream.fromQueue(localUpdates)),
    );
    const remoteSupervisor = yield* makeSupervisor(remote, makeRpc(3));
    const runtime = Atom.runtime(
      Layer.mock(EnvironmentRegistry)({
        entries: yield* SubscriptionRef.make<ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>>(
          new Map(),
        ),
        networkStatus: yield* SubscriptionRef.make<NetworkStatus>("online"),
        followStream: (id, stream) =>
          Stream.provideService(
            stream,
            EnvironmentSupervisor,
            id === local ? localSupervisor : remoteSupervisor,
          ),
      }),
    );
    const atoms = createOpenDocketAtoms(runtime);
    const registry = AtomRegistry.make();
    yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
    const grant = (hasRead: boolean): AuthSessionState => ({
      authenticated: true,
      auth: {
        policy: "remote-reachable",
        bootstrapMethods: [],
        sessionMethods: [],
        sessionCookieName: "test",
      },
      scopes: hasRead ? [AuthOrchestrationReadScope] : [],
      permissions: hasRead ? [AuthOrchestrationReadScope] : [],
    });
    const localCount = atoms.readyCount({ environmentId: local, threadId });
    const remoteCount = atoms.readyCount({ environmentId: remote, threadId });
    const untouched = Array.from({ length: 100 }, (_, index) =>
      atoms.readyCount({ environmentId: local, threadId: ThreadId.make(`quiet-${index}`) }),
    );
    registry.mount(localCount);
    registry.mount(remoteCount);
    const awaitCount = (atom: typeof localCount, count: number | null) =>
      Effect.callback<void>((resume) => {
        const dispose = registry.subscribe(
          atom,
          (value) => {
            if (value === count) resume(Effect.void);
          },
          { immediate: true },
        );
        return Effect.sync(dispose);
      });
    const setRead = (id: EnvironmentId, hasRead: boolean) =>
      registry.set(sessions(id), AsyncResult.success(grant(hasRead)));
    setRead(local, true);
    setRead(remote, true);
    yield* awaitCount(localCount, 1);
    yield* awaitCount(remoteCount, 3);
    const unaffected = vi.fn();
    for (const row of untouched) registry.subscribe(row, unaffected);
    yield* Queue.offer(localUpdates, { _tag: "replacement", threadId, readyCount: 2 });
    yield* awaitCount(localCount, 2);
    expect(unaffected).not.toHaveBeenCalled();
    expect(registry.get(remoteCount)).toBe(3);

    setRead(remote, false);
    yield* awaitCount(remoteCount, null);
    expect(registry.get(localCount)).toBe(2);

    yield* SubscriptionRef.set(localSupervisor.session, Option.none());
    yield* awaitCount(localCount, null);
    yield* SubscriptionRef.set(localSupervisor.session, Option.some(makeRpc(4)));
    yield* awaitCount(localCount, 4);
    expect(registry.get(atoms.readyCount({ environmentId: local, threadId: absent }))).toBe(0);
    expect(registry.get(remoteCount)).toBeNull();
  }),
);
