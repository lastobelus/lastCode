import { assert } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointScopeId,
  CommandId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Exit from "effect/Exit";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import * as EffectOutbox from "../../EffectOutbox.ts";
import * as EffectWorker from "../../EffectWorker.ts";
import {
  type FoundationTests,
  layerEffectOutboxProvided,
  layerIsolatedOutbox,
} from "./fixtures.ts";

const pruneSettledEffects = () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const insert = (
      prefix: string,
      count: number,
      status: EffectOutbox.OrchestrationEffectStatusV2,
      completedAgo: Duration.Duration | null,
    ) => {
      const completedAt =
        completedAgo === null
          ? null
          : DateTime.formatIso(DateTime.subtractDuration(now, completedAgo));
      const createdAt = DateTime.formatIso(now);
      return sql`
          WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${count})
          INSERT INTO orchestration_v2_effect_outbox (
            effect_id, command_id, thread_id, effect_type, payload_json, status,
            available_at, created_at, updated_at, completed_at
          )
          SELECT ${prefix} || i, 'command:prune', 'thread:prune', 'terminal.cleanup',
            '{"type":"terminal.cleanup"}', ${status}, ${createdAt}, ${createdAt}, ${createdAt},
            ${completedAt}
          FROM n
        `;
    };
    const old = Duration.sum(EffectOutbox.SETTLED_EFFECT_RETENTION, Duration.minutes(1));
    const recent = Duration.subtract(EffectOutbox.SETTLED_EFFECT_RETENTION, Duration.minutes(1));
    yield* insert("succeeded-old:", 1_201, "succeeded", old);
    yield* insert("cancelled-old:", 2, "cancelled", old);
    yield* insert("succeeded-recent:", 1, "succeeded", recent);
    yield* insert("failed-old:", 1, "failed", old);
    yield* insert("pending:", 1, "pending", null);
    yield* insert("running:", 1, "running", null);

    assert.equal(yield* outbox.pruneSettled, 1_203);

    const remaining = yield* sql<{ readonly effect_id: string }>`
        SELECT effect_id FROM orchestration_v2_effect_outbox ORDER BY effect_id
      `;
    assert.deepEqual(
      remaining.map((row) => row.effect_id),
      ["failed-old:1", "pending:1", "running:1", "succeeded-recent:1"],
    );
    assert.equal(yield* outbox.pruneSettled, 0);
  }).pipe(Effect.provide(layerIsolatedOutbox));

const rejectUndecodableEffect = () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const sql = yield* SqlClient.SqlClient;
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const workerId = "undecodable-worker";
    const commandId = CommandId.make("command:foundation-undecodable");
    const threadId = ThreadId.make("thread:foundation-undecodable");
    yield* sql`
        INSERT INTO orchestration_v2_effect_outbox (
          effect_id, command_id, thread_id, effect_type, payload_json, status,
          available_at, created_at, updated_at
        )
        VALUES (
          'effect:foundation-undecodable:a', ${commandId}, ${threadId}, 'future-effect.kind',
          '{"type":"future-effect.kind"}', 'pending', ${nowIso}, ${nowIso}, ${nowIso}
        )
      `;
    yield* outbox.enqueue([
      {
        id: "effect:foundation-undecodable:b",
        commandId,
        threadId,
        request: { type: "provider-turn.start", runId: RunId.make("run:foundation-undecodable") },
      },
    ]);

    const claimed = yield* Effect.exit(outbox.claimNext({ workerId }));

    const rows = yield* sql<{
      readonly effect_id: string;
      readonly status: string;
      readonly lease_owner: string | null;
      readonly last_error: string | null;
    }>`
        SELECT effect_id, status, lease_owner, last_error
        FROM orchestration_v2_effect_outbox
        ORDER BY effect_id
      `;
    assert.deepEqual(rows, [
      {
        effect_id: "effect:foundation-undecodable:a",
        status: "failed",
        lease_owner: null,
        last_error: "This server build cannot decode the future-effect.kind effect.",
      },
      {
        effect_id: "effect:foundation-undecodable:b",
        status: "running",
        lease_owner: workerId,
        last_error: null,
      },
    ]);
    assert.equal(
      Exit.isSuccess(claimed) ? Option.getOrUndefined(claimed.value)?.id : undefined,
      "effect:foundation-undecodable:b",
    );
  }).pipe(Effect.provide(layerIsolatedOutbox));

const retainContinuationBudget = (status: string) =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const old = DateTime.formatIso(DateTime.subtractDuration(now, Duration.days(8)));
    const timestamp = DateTime.formatIso(now);
    yield* sql`
        INSERT INTO orchestration_v2_effect_outbox
          (effect_id, command_id, thread_id, effect_type, payload_json, status, available_at, created_at, updated_at, completed_at)
        VALUES ('effect:retained-recovery', 'command:retained-recovery', 'thread:retained-recovery',
          'provider-runtime.continue', '{"type":"provider-runtime.continue","sourceRunId":"run:retained-source","processLossCount":3}',
          'succeeded', ${old}, ${old}, ${old}, ${old})
      `;
    yield* sql`
        INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
        VALUES ('run:retained-recovery', 'thread:retained-recovery', 1, 'codex', ${status}, ${timestamp},
          '{"restartContinuationOfRunId":"run:retained-source"}')
      `;
    assert.equal(yield* outbox.pruneSettled, 0);
    yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed' WHERE run_id = 'run:retained-recovery'`;
    assert.equal(yield* outbox.pruneSettled, 1);
  }).pipe(Effect.provide(layerIsolatedOutbox));

const wakeUnblockedClaimers = () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const commandId = CommandId.make("command:foundation-cancellation-wakeup");
    const threadId = ThreadId.make("thread:foundation-cancellation-wakeup");
    yield* outbox.enqueue([
      {
        id: "effect:foundation-cancellation-wakeup:a-running",
        commandId,
        threadId,
        request: {
          type: "provider-turn.start",
          runId: RunId.make("run:foundation-cancellation-wakeup"),
        },
      },
      {
        id: "effect:foundation-cancellation-wakeup:b-pending",
        commandId,
        threadId,
        request: { type: "terminal.cleanup" },
      },
    ]);

    const running = yield* outbox.claimNext({
      workerId: "cancellation-wakeup-worker",
    });
    assert.isTrue(Option.isSome(running));
    if (Option.isNone(running)) return;
    assert.equal(running.value.request.type, "provider-turn.start");

    const cancelledEffectIds = yield* outbox.cancelUnsettled({
      threadId,
      effectTypes: ["provider-turn.start"],
      reason: "Test cancellation wakeup.",
    });
    yield* outbox.signalCancellations(cancelledEffectIds);

    const wake = yield* outbox.awaitAvailable("housekeeping").pipe(Effect.forkChild);
    yield* Effect.yieldNow;
    assert.isDefined(wake.pollUnsafe());

    const unblocked = yield* outbox.claimNext({
      workerId: "cancellation-wakeup-worker",
    });
    assert.isTrue(Option.isSome(unblocked));
    if (Option.isSome(unblocked)) {
      assert.equal(unblocked.value.request.type, "terminal.cleanup");
      yield* outbox.succeed({
        effectId: unblocked.value.id,
        workerId: "cancellation-wakeup-worker",
      });
    }
  }).pipe(Effect.provide(Layer.fresh(layerEffectOutboxProvided)));

const preserveRetryOrder = () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const workerId = "retry-order-worker";
    const commandId = CommandId.make("command:foundation-retry-order");
    const threadId = ThreadId.make("thread:foundation-retry-order");
    yield* outbox.enqueue([
      {
        id: "effect:foundation-retry-order:z-rollback",
        commandId,
        threadId,
        request: {
          type: "provider-thread.rollback",
          providerThreadId: ProviderThreadId.make("provider-thread:foundation-retry-order"),
          checkpointId: CheckpointId.make("checkpoint:foundation-retry-order"),
          scopeId: CheckpointScopeId.make("scope:foundation-retry-order"),
        },
      },
    ]);
    const rollback = yield* outbox.claimNext({ workerId });
    assert.isTrue(Option.isSome(rollback));
    if (Option.isNone(rollback)) return;
    yield* outbox.retry({
      effectId: rollback.value.id,
      workerId,
      error: "rollback failed once",
      delayMs: 60_000,
    });

    yield* outbox.enqueue([
      {
        id: "effect:foundation-retry-order:a-start",
        commandId: CommandId.make("command:foundation-retry-order:start"),
        threadId,
        request: { type: "provider-turn.start", runId: RunId.make("run:foundation-retry-order") },
      },
      {
        id: "effect:foundation-retry-order:b-title",
        commandId: CommandId.make("command:foundation-retry-order:title"),
        threadId,
        request: { type: "thread-title.generate", kind: { type: "regenerate" } },
      },
    ]);
    const title = yield* outbox.claimNext({ workerId });
    assert.equal(Option.getOrUndefined(title)?.id, "effect:foundation-retry-order:b-title");
    const blocked = yield* outbox.claimNext({ workerId });
    assert.isTrue(Option.isNone(blocked));
    const nextClaimable = yield* outbox.nextClaimableAt();
    assert.isTrue(Option.isSome(nextClaimable));
    if (Option.isSome(nextClaimable)) {
      assert.equal(
        DateTime.formatIso(nextClaimable.value),
        (yield* outbox.get(rollback.value.id)).pipe(Option.getOrThrow).availableAt,
      );
    }

    yield* outbox.cancelUnsettled({
      threadId,
      effectTypes: ["provider-thread.rollback"],
      reason: "Test cleanup.",
    });
    const unblocked = yield* outbox.claimNext({ workerId });
    assert.equal(Option.getOrUndefined(unblocked)?.id, "effect:foundation-retry-order:a-start");
    yield* outbox.succeed({ effectId: "effect:foundation-retry-order:a-start", workerId });
    yield* outbox.succeed({ effectId: "effect:foundation-retry-order:b-title", workerId });
  }).pipe(Effect.provide(Layer.fresh(layerEffectOutboxProvided)));

const serializeWithinThread = () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const commandId = CommandId.make("command:foundation-concurrent-effects");
    const threadA = ThreadId.make("thread:foundation-concurrent-effects:a");
    const threadB = ThreadId.make("thread:foundation-concurrent-effects:b");
    const effectA1 = "effect:foundation-concurrent-effects:a1";
    const effectA2 = "effect:foundation-concurrent-effects:a2";
    const effectB1 = "effect:foundation-concurrent-effects:b1";
    const startedA1 = yield* Deferred.make<void>();
    const startedA2 = yield* Deferred.make<void>();
    const startedB1 = yield* Deferred.make<void>();
    const releaseA1 = yield* Deferred.make<void>();
    const releaseA2 = yield* Deferred.make<void>();
    const releaseB1 = yield* Deferred.make<void>();
    const settled = yield* Deferred.make<void>();
    const completed = yield* Ref.make(0);
    const gates = new Map([
      [effectA1, { started: startedA1, release: releaseA1 }],
      [effectA2, { started: startedA2, release: releaseA2 }],
      [effectB1, { started: startedB1, release: releaseB1 }],
    ]);
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: (effect) => {
          const gate = gates.get(effect.id);
          if (gate === undefined) return Effect.die(`Missing gate for ${effect.id}`);
          return Deferred.succeed(gate.started, undefined).pipe(
            Effect.andThen(Deferred.await(gate.release)),
          );
        },
      }),
    );
    const layerWorker = EffectWorker.layerWithOptions({
      workerId: "concurrency-worker",
    }).pipe(
      Layer.provide(
        Layer.merge(
          Layer.succeed(EffectOutbox.EffectOutboxV2, {
            ...outbox,
            succeed: (input) =>
              outbox
                .succeed(input)
                .pipe(
                  Effect.tap(() =>
                    Ref.updateAndGet(completed, (count) => count + 1).pipe(
                      Effect.flatMap((count) =>
                        count === 3 ? Deferred.succeed(settled, undefined) : Effect.void,
                      ),
                    ),
                  ),
                ),
          }),
          layerExecutor,
        ),
      ),
    );

    yield* Effect.gen(function* () {
      yield* EffectWorker.runDaemonWithOptions({ lanes: { turns: { concurrency: 2 } } }).pipe(
        Effect.forkScoped,
      );
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      yield* outbox.enqueue([
        {
          id: effectA1,
          commandId,
          threadId: threadA,
          request: {
            type: "provider-turn.start",
            runId: RunId.make("run:foundation-concurrent-effects:a1"),
          },
        },
        {
          id: effectA2,
          commandId,
          threadId: threadA,
          request: {
            type: "provider-turn.start",
            runId: RunId.make("run:foundation-concurrent-effects:a2"),
          },
        },
        {
          id: effectB1,
          commandId,
          threadId: threadB,
          request: {
            type: "provider-turn.start",
            runId: RunId.make("run:foundation-concurrent-effects:b1"),
          },
        },
      ]);
      yield* outbox.notifyAvailable(undefined, 3);

      yield* Effect.all([Deferred.await(startedA1), Deferred.await(startedB1)]);
      assert.isFalse(yield* Deferred.isDone(startedA2));

      yield* Deferred.succeed(releaseA1, undefined);
      yield* Deferred.succeed(releaseB1, undefined);
      yield* Deferred.await(startedA2);
      yield* Deferred.succeed(releaseA2, undefined);
      yield* Deferred.await(settled);
      assert.isTrue(
        (yield* outbox.listByCommandId(commandId)).every((effect) => effect.status === "succeeded"),
      );
    }).pipe(Effect.provide(layerWorker), Effect.scoped);
  });

const startTurnDuringTitles = () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const commandId = CommandId.make("command:foundation-title-starvation");
    const titleThreads = ["a", "b", "c"].map((suffix) =>
      ThreadId.make(`thread:foundation-title-starvation:${suffix}`),
    );
    const started = yield* Queue.unbounded<EffectOutbox.OrchestrationEffectRequestV2["type"]>();
    const release = yield* Deferred.make<void>();
    const layerWorker = EffectWorker.layerWithOptions({
      workerId: "title-starvation-worker",
    }).pipe(
      Layer.provide(
        Layer.merge(
          Layer.succeed(EffectOutbox.EffectOutboxV2, outbox),
          Layer.succeed(
            EffectWorker.OrchestrationEffectExecutorV2,
            EffectWorker.OrchestrationEffectExecutorV2.of({
              execute: (effect) =>
                Queue.offer(started, effect.request.type).pipe(
                  Effect.andThen(Deferred.await(release)),
                ),
            }),
          ),
        ),
      ),
    );

    yield* Effect.gen(function* () {
      const effects = [
        ...titleThreads.map((threadId, index) => ({
          id: `effect:foundation-title-starvation:${index}-title`,
          commandId,
          threadId,
          request: {
            type: "thread-title.generate" as const,
            kind: { type: "regenerate" as const },
          },
        })),
        ...titleThreads.slice(0, 2).map((threadId, index) => ({
          id: `effect:foundation-title-starvation:turn-start:${index}`,
          commandId,
          threadId,
          request: {
            type: "provider-turn.start" as const,
            runId: RunId.make(`run:foundation-title-starvation:${index}`),
          },
        })),
      ];
      yield* EffectWorker.runDaemonWithOptions({
        lanes: { turns: { concurrency: 2 }, titles: { concurrency: 1, hardCap: 1 } },
      }).pipe(Effect.forkScoped);
      yield* outbox.enqueue(effects);
      yield* outbox.notifyAvailable(EffectOutbox.lanesForEffects(effects), effects.length);
      // Bound the wait for SQLite and worker fibers without advancing their retry clocks.
      const claims = yield* TestClock.withLive(
        Queue.takeN(started, 3).pipe(Effect.timeoutOption(Duration.seconds(1))),
      );
      assert.isTrue(
        Option.isSome(claims),
        "both provider turns and a title must start within one second",
      );
      assert.deepEqual(Option.getOrUndefined(claims)?.toSorted(), [
        "provider-turn.start",
        "provider-turn.start",
        "thread-title.generate",
      ]);
      assert.isFalse(yield* Deferred.isDone(release));

      yield* Deferred.succeed(release, undefined);
      yield* Effect.forEach(effects, (effect) => outbox.awaitSettled(effect.id));
    }).pipe(Effect.provide(layerWorker), Effect.scoped);
  }).pipe(Effect.provide(layerIsolatedOutbox));

const capRunningTitles = () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const cap = { maxRunningTitleGenerations: 1 };
    const title = (name: string) => ({
      id: `effect:foundation-title-cap:${name}`,
      commandId: CommandId.make(`command:foundation-title-cap:${name}`),
      threadId: ThreadId.make(`thread:foundation-title-cap:${name}`),
      request: { type: "thread-title.generate" as const, kind: { type: "regenerate" as const } },
    });
    yield* outbox.enqueue([title("first"), title("second")]);
    const first = yield* outbox.claimNext({ workerId: "title-cap-worker", ...cap });
    assert.strictEqual(Option.getOrUndefined(first)?.id, title("first").id);

    assert.isTrue(Option.isNone(yield* outbox.claimNext({ workerId: "title-cap-worker", ...cap })));
    assert.isTrue(
      Option.isNone(yield* outbox.nextClaimableAt(cap)),
      "a capped title must not report a past deadline, or idle workers re-poll every 25 ms",
    );
    assert.isTrue(Option.isSome(yield* outbox.nextClaimableAt()));

    yield* outbox.succeed({ effectId: title("first").id, workerId: "title-cap-worker" });
    const second = yield* outbox.claimNext({ workerId: "title-cap-worker", ...cap });
    assert.strictEqual(Option.getOrUndefined(second)?.id, title("second").id);
    yield* outbox.succeed({ effectId: title("second").id, workerId: "title-cap-worker" });
  }).pipe(Effect.provide(layerIsolatedOutbox));

export function registerSchedulingTests(it: FoundationTests) {
  it.effect(
    "prunes settled effects past retention in batches and keeps the rest",
    pruneSettledEffects,
  );
  it.effect(
    "fails an effect this build cannot decode and claims the thread's next effect",
    rejectUndecodableEffect,
  );
  it.effect.each(["queued", "waiting"])(
    "keeps a %s continuation's crash budget past outbox retention",
    retainContinuationBudget,
  );
  it.effect("wakes claimers when cancellation unblocks same-thread work", wakeUnblockedClaimers);
  it.effect(
    "keeps later thread effects behind an earlier effect waiting to retry",
    preserveRetryOrder,
  );
  it.effect(
    "runs distinct threads concurrently while serializing effects within a thread",
    serializeWithinThread,
  );
  it.effect(
    "keeps both turn slots available while limiting slow title generations",
    startTurnDuringTitles,
  );
  it.effect(
    "holds pending titles at the running-title cap without waking idle workers",
    capRunningTitles,
  );
}
