import { assert } from "@effect/vitest";
import {
  CommandId,
  type OrchestrationV2ThreadProjection,
  ProviderSessionId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import * as ServerSettings from "../../../serverSettings.ts";
import * as EffectOutbox from "../../EffectOutbox.ts";
import * as EffectWorker from "../../EffectWorker.ts";
import * as ProjectionStore from "../../ProjectionStore.ts";
import * as ProviderRuntimeRecovery from "../../ProviderRuntimeRecoveryService.ts";
import { type FoundationTests, providerInstanceId, makeThread } from "./fixtures.ts";

const preserveRunningLease = () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const sql = yield* SqlClient.SqlClient;
    const commandId = CommandId.make("command:foundation-no-live-reclaim");
    const threadId = ThreadId.make("thread:foundation-no-live-reclaim");
    const firstEffectId = "effect:foundation-no-live-reclaim:first";
    const secondEffectId = "effect:foundation-no-live-reclaim:second";
    const firstStarted = yield* Deferred.make<void>();
    const releaseFirst = yield* Deferred.make<void>();
    const executions = yield* Ref.make<ReadonlyArray<string>>([]);
    yield* outbox.enqueue([
      {
        id: firstEffectId,
        commandId,
        threadId,
        request: { type: "terminal.cleanup" },
      },
      {
        id: secondEffectId,
        commandId,
        threadId,
        request: { type: "terminal.cleanup" },
      },
    ]);

    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: (effect) =>
          Ref.update(executions, (current) => [...current, effect.id]).pipe(
            Effect.andThen(
              effect.id === firstEffectId
                ? Deferred.succeed(firstStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseFirst)),
                  )
                : Effect.void,
            ),
          ),
      }),
    );
    const layerWorker = EffectWorker.layerWithOptions({
      workerId: "no-live-reclaim-worker",
    }).pipe(
      Layer.provide(Layer.merge(Layer.succeed(EffectOutbox.EffectOutboxV2, outbox), layerExecutor)),
    );

    yield* Effect.gen(function* () {
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const firstFiber = yield* worker.runOnce().pipe(Effect.forkChild);
      yield* Deferred.await(firstStarted);
      yield* sql`
          UPDATE orchestration_v2_effect_outbox
          SET lease_expires_at = '1970-01-01T00:00:00.000Z'
          WHERE effect_id = ${firstEffectId}
        `;

      assert.isFalse(yield* worker.runOnce());
      assert.deepEqual(yield* Ref.get(executions), [firstEffectId]);

      yield* Deferred.succeed(releaseFirst, undefined);
      assert.isTrue(yield* Fiber.join(firstFiber));
      assert.isTrue(yield* worker.runOnce());
      assert.deepEqual(yield* Ref.get(executions), [firstEffectId, secondEffectId]);
    }).pipe(Effect.provide(layerWorker));
  });

const bypassHungDelegatedStop = ({ replayed }: { readonly replayed: boolean }) =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const key = `foundation-hung-delegated-stop:${replayed}`;
    const threadId = ThreadId.make(`thread:${key}`);
    const stopEffectId = `effect:${key}:stop`;
    const stopStarted = yield* Deferred.make<void>();
    const turnStarted = yield* Deferred.make<void>();
    yield* outbox.enqueue([
      {
        id: stopEffectId,
        commandId: CommandId.make(`command:${key}:stop`),
        threadId,
        request: { type: "delegated-tasks.stop" },
      },
    ]);
    if (replayed) {
      assert.isTrue(Option.isSome(yield* outbox.claimNext({ workerId: "crashed-worker" })));
      assert.equal((yield* outbox.reconcileAfterProcessLoss).requeued, 1);
    }

    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: (effect) =>
          effect.request.type === "delegated-tasks.stop"
            ? Deferred.succeed(stopStarted, undefined).pipe(Effect.andThen(Effect.never))
            : Deferred.succeed(turnStarted, undefined),
      }),
    );
    const layerWorker = EffectWorker.layerWithOptions({
      workerId: "hung-delegated-stop-worker",
    }).pipe(
      Layer.provide(Layer.merge(Layer.succeed(EffectOutbox.EffectOutboxV2, outbox), layerExecutor)),
    );

    yield* Effect.gen(function* () {
      yield* EffectWorker.runDaemonWithOptions({ lanes: { turns: { concurrency: 2 } } }).pipe(
        Effect.forkScoped,
      );
      yield* Deferred.await(stopStarted);
      yield* outbox.enqueue([
        {
          id: `effect:${key}:turn`,
          commandId: CommandId.make(`command:${key}:turn`),
          threadId,
          request: { type: "provider-turn.start", runId: RunId.make(`run:${key}`) },
        },
      ]);
      yield* outbox.notifyAvailable();

      const turn = yield* Deferred.await(turnStarted).pipe(
        Effect.timeoutOption("1 hour"),
        Effect.forkChild,
      );
      yield* TestClock.adjust("1 hour");
      assert.isTrue(
        Option.isSome(yield* Fiber.join(turn)),
        "provider-turn.start never ran behind the hung delegated-tasks.stop",
      );
      const stop = yield* outbox.get(stopEffectId);
      assert.isTrue(Option.isSome(stop));
      if (Option.isSome(stop)) {
        assert.equal(stop.value.status, "failed");
        assert.include(stop.value.lastError ?? "", "Timed out");
      }
    }).pipe(
      Effect.provide(layerWorker),
      Effect.scoped,
      Effect.ensuring(
        outbox
          .cancelUnsettled({
            threadId,
            effectTypes: ["delegated-tasks.stop", "provider-turn.start"],
            reason: "fixture complete",
          })
          .pipe(Effect.orDie),
      ),
    );
  });

const bypassHungStarts = () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const key = "foundation-hung-provider-starts";
    const wedgedThreadIds = [0, 1].map((index) => ThreadId.make(`thread:${key}:wedged:${index}`));
    const otherThreadId = ThreadId.make(`thread:${key}:other`);
    const wedgedStarted = yield* Deferred.make<void>();
    const otherStarted = yield* Deferred.make<void>();
    const wedgedCount = yield* Ref.make(0);
    yield* outbox.enqueue(
      wedgedThreadIds.map((threadId, index) => ({
        id: `effect:${key}:wedged:${index}`,
        commandId: CommandId.make(`command:${key}:wedged:${index}`),
        threadId,
        request: {
          type: "provider-turn.start",
          runId: RunId.make(`run:${key}:wedged:${index}`),
        },
      })),
    );

    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: (effect) =>
          effect.threadId === otherThreadId
            ? Deferred.succeed(otherStarted, undefined)
            : Ref.updateAndGet(wedgedCount, (count) => count + 1).pipe(
                Effect.flatMap((count) =>
                  count === wedgedThreadIds.length
                    ? Deferred.succeed(wedgedStarted, undefined)
                    : Effect.void,
                ),
                Effect.andThen(Effect.never),
              ),
      }),
    );
    const layerWorker = EffectWorker.layerWithOptions({
      workerId: "hung-provider-starts-worker",
    }).pipe(
      Layer.provide(Layer.merge(Layer.succeed(EffectOutbox.EffectOutboxV2, outbox), layerExecutor)),
    );

    yield* Effect.gen(function* () {
      yield* EffectWorker.runDaemonWithOptions({
        lanes: { turns: { concurrency: wedgedThreadIds.length } },
      }).pipe(Effect.forkScoped);
      yield* Deferred.await(wedgedStarted);
      yield* outbox.enqueue([
        {
          id: `effect:${key}:other`,
          commandId: CommandId.make(`command:${key}:other`),
          threadId: otherThreadId,
          request: { type: "provider-turn.start", runId: RunId.make(`run:${key}:other`) },
        },
      ]);
      yield* outbox.notifyAvailable();

      const other = yield* Deferred.await(otherStarted).pipe(
        Effect.timeoutOption("1 hour"),
        Effect.forkChild,
      );
      yield* TestClock.adjust("1 hour");
      assert.isTrue(
        Option.isSome(yield* Fiber.join(other)),
        "another thread's provider-turn.start never ran behind starts that never return",
      );
    }).pipe(
      Effect.provide(layerWorker),
      Effect.scoped,
      Effect.ensuring(
        Effect.forEach(
          [...wedgedThreadIds, otherThreadId],
          (threadId) =>
            outbox.cancelUnsettled({
              threadId,
              effectTypes: ["provider-turn.start"],
              reason: "fixture complete",
            }),
          { discard: true },
        ).pipe(Effect.orDie),
      ),
    );
  });

const persistShutdownIntent = () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:shutdown-prepare");
    const runId = RunId.make("run:shutdown-prepare");
    const providerThreadId = ProviderThreadId.make("provider-thread:shutdown-prepare");
    const sessionId = ProviderSessionId.make("session:shutdown-prepare");
    const attemptId = RunAttemptId.make("attempt:shutdown-prepare");
    const projection = {
      thread: makeThread(threadId, now),
      runs: [
        {
          id: runId,
          ordinal: 1,
          status: "running",
          providerInstanceId,
          providerThreadId,
          activeAttemptId: attemptId,
        },
      ],
      providerThreads: [
        {
          id: providerThreadId,
          appThreadId: threadId,
          ownerNodeId: null,
          driver: "codex",
          providerInstanceId,
          providerSessionId: sessionId,
          status: "active",
          nativeThreadRef: {
            driver: "codex",
            nativeId: "saved-native-thread",
            strength: "strong",
          },
        },
      ],
      providerSessions: [{ id: sessionId, driver: "codex", providerInstanceId, status: "running" }],
      providerTurns: [{ providerThreadId, runAttemptId: attemptId, status: "running" }],
      runtimeRequests: [],
      turnItems: [],
    } as unknown as OrchestrationV2ThreadProjection;
    const recovery = yield* ProviderRuntimeRecovery.make.pipe(
      Effect.provide(
        Layer.mergeAll(
          ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getRecoveryThreadIds: () => Effect.succeed([threadId]),
            getRuntimeRecoveryProjection: () => Effect.succeed(projection),
          }),
          Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({}),
        ),
      ),
    );
    yield* recovery.prepareForShutdown;
    yield* recovery.prepareForShutdown;
    const effects = yield* outbox.listByCommandId(
      CommandId.make(`command:restart-prepare:${runId}`),
    );
    assert.lengthOf(effects, 1);
    assert.equal(effects[0]?.status, "pending");
    assert.deepEqual(effects[0]?.request, {
      type: "provider-runtime.continue",
      sourceRunId: runId,
      processLossCount: 0,
    });
    yield* outbox.cancelUnsettled({
      threadId,
      effectTypes: ["provider-runtime.continue"],
      reason: "fixture complete",
    });
  });

const deferRestartContinuation = () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const threadId = ThreadId.make("thread:activation-restart");
    const commandId = CommandId.make("command:activation-restart");
    yield* outbox.enqueue([
      {
        id: "effect:activation-a-restart",
        commandId,
        threadId,
        request: { type: "provider-runtime.continue", sourceRunId: RunId.make("run:activation") },
      },
      {
        id: "effect:activation-b-cleanup",
        commandId,
        threadId,
        request: { type: "terminal.cleanup" },
      },
    ]);
    const cleanup = yield* outbox.claimNext({
      workerId: "recovery",
      excludeRestartContinuations: true,
    });
    assert.isTrue(Option.isSome(cleanup));
    if (Option.isSome(cleanup)) {
      assert.equal(cleanup.value.request.type, "terminal.cleanup");
      yield* outbox.succeed({ effectId: cleanup.value.id, workerId: "recovery" });
    }
    assert.isTrue(
      Option.isNone(
        yield* outbox.claimNext({
          workerId: "recovery",
          excludeRestartContinuations: true,
        }),
      ),
    );
    const pending = yield* outbox.get("effect:activation-a-restart");
    assert.isTrue(Option.isSome(pending));
    if (Option.isSome(pending)) assert.equal(pending.value.status, "pending");
    const resumed = yield* outbox.claimNext({ workerId: "activated" });
    assert.isTrue(Option.isSome(resumed));
    if (Option.isSome(resumed)) {
      assert.equal(resumed.value.request.type, "provider-runtime.continue");
      yield* outbox.succeed({ effectId: resumed.value.id, workerId: "activated" });
    }
  });

const requeueAfterProcessLoss = (replayRequest: EffectOutbox.OrchestrationEffectRequestV2) =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const commandId = CommandId.make(`command:foundation-reclaim-running:${replayRequest.type}`);
    yield* outbox.enqueue([
      {
        id: `effect:a-foundation-cancel-provider-turn:${replayRequest.type}`,
        commandId,
        threadId: ThreadId.make(`thread:foundation-reclaim-running:${replayRequest.type}`),
        request: {
          type: "provider-turn.start",
          runId: RunId.make(`run:foundation-reclaim-running:${replayRequest.type}`),
        },
      },
      {
        id: `effect:b-foundation-requeue-cleanup:${replayRequest.type}`,
        commandId,
        threadId: ThreadId.make(`thread:foundation-reclaim-cleanup:${replayRequest.type}`),
        request: replayRequest,
      },
    ]);
    assert.isTrue(Option.isSome(yield* outbox.claimNext({ workerId: "crashed-worker" })));
    assert.isTrue(Option.isSome(yield* outbox.claimNext({ workerId: "crashed-worker" })));
    assert.deepEqual(yield* outbox.reconcileAfterProcessLoss, {
      cancelled: 1,
      requeued: 1,
    });
    const cancelled = yield* outbox.get(
      `effect:a-foundation-cancel-provider-turn:${replayRequest.type}`,
    );
    assert.isTrue(Option.isSome(cancelled));
    if (Option.isSome(cancelled)) assert.equal(cancelled.value.status, "cancelled");

    const reclaimed = yield* outbox.claimNext({
      workerId: "recovery-worker",
    });
    assert.isTrue(Option.isSome(reclaimed));
    if (Option.isSome(reclaimed)) {
      assert.equal(reclaimed.value.request.type, replayRequest.type);
      assert.equal(reclaimed.value.attemptCount, 2);
      yield* outbox.succeed({ effectId: reclaimed.value.id, workerId: "recovery-worker" });
    }
  });

export function registerWorkerRecoveryTests(it: FoundationTests) {
  it.effect(
    "does not reclaim a running effect after its process-local lease expires",
    preserveRunningLease,
  );
  it.effect.each([{ replayed: false }, { replayed: true }] as const)(
    "starts later thread work behind a delegated-task stop that never returns (replayed: $replayed)",
    bypassHungDelegatedStop,
  );
  it.effect(
    "starts another thread's turn while every worker holds a start that never returns",
    bypassHungStarts,
  );
  it.effect(
    "persists shutdown continuation intent through the real event sink without domain events",
    persistShutdownIntent,
  );
  it.effect(
    "leaves restart continuation pending until normal worker claims are enabled",
    deferRestartContinuation,
  );
  it.effect.each([
    { type: "terminal.cleanup" },
    { type: "provider-runtime.continue", sourceRunId: RunId.make("run:restart-replay") },
    {
      type: "prepared-run.auto-retry",
      runId: RunId.make("run:restart-retry"),
      resetAt: "2026-01-01T00:05:00.000Z",
    },
  ] as const)(
    "retires live provider effects and requeues $type after process loss",
    requeueAfterProcessLoss,
  );
}
