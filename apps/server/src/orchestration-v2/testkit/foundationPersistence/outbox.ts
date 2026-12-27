import { assert } from "@effect/vitest";
import { CommandId, MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import * as EffectOutbox from "../../EffectOutbox.ts";
import * as EffectWorker from "../../EffectWorker.ts";
import { type FoundationTests, layerEffectOutboxProvided } from "./fixtures.ts";

const interruptCancelledEffect = () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const commandId = CommandId.make("command:foundation-cancel-running-effect");
    const threadId = ThreadId.make("thread:foundation-cancel-running-effect");
    const effectId = "effect:foundation-cancel-running-effect";
    const started = yield* Deferred.make<void>();
    const interrupted = yield* Deferred.make<void>();
    yield* outbox.enqueue([
      {
        id: effectId,
        commandId,
        threadId,
        request: {
          type: "provider-turn.start",
          runId: RunId.make("run:foundation-cancel-running-effect"),
        },
      },
    ]);

    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: () =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined).pipe(Effect.ignore)),
          ),
      }),
    );
    const layerWorker = EffectWorker.layerWithOptions({
      workerId: "cancellation-worker",
    }).pipe(
      Layer.provide(Layer.merge(Layer.succeed(EffectOutbox.EffectOutboxV2, outbox), layerExecutor)),
    );

    yield* Effect.gen(function* () {
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const workerFiber = yield* worker.runOnce().pipe(Effect.forkChild);
      yield* Deferred.await(started);
      const cancelledEffectIds = yield* outbox.cancelUnsettled({
        threadId,
        effectTypes: ["provider-turn.start"],
        reason: "The owning run was interrupted.",
      });
      assert.deepEqual(cancelledEffectIds, [effectId]);
      yield* outbox.signalCancellations(cancelledEffectIds);
      assert.isTrue(yield* Fiber.join(workerFiber));
      yield* Deferred.await(interrupted);
    }).pipe(Effect.provide(layerWorker));

    const cancelled = yield* outbox.get(effectId);
    assert.isTrue(Option.isSome(cancelled));
    if (Option.isSome(cancelled)) assert.equal(cancelled.value.status, "cancelled");
  });

const awaitCancellationSignal = () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const commandId = CommandId.make("command:foundation-settle-on-cancel");
    const threadId = ThreadId.make("thread:foundation-settle-on-cancel");
    const effectId = "effect:foundation-settle-on-cancel";
    yield* outbox.enqueue([
      {
        id: effectId,
        commandId,
        threadId,
        request: {
          type: "provider-turn.start",
          runId: RunId.make("run:foundation-settle-on-cancel"),
        },
      },
    ]);

    const waiterRegistered = yield* Deferred.make<void>();
    const waiterFiber = yield* Deferred.succeed(waiterRegistered, undefined).pipe(
      Effect.andThen(outbox.awaitSettled(effectId)),
      Effect.forkChild,
    );
    yield* Deferred.await(waiterRegistered);

    // Padding enqueues keep the waiter running so its row read lands before
    // the cancel: registration is synchronous and the read dispatches first.
    // A stronger milestone would need a test-only seam in the service, which
    // the codebase avoids.
    const paddingCommandId = CommandId.make("command:foundation-settle-on-cancel:padding");
    yield* Effect.forEach(
      Array.from({ length: 100 }, (_, index) => index),
      (index) =>
        outbox.enqueue([
          {
            id: `effect:foundation-settle-on-cancel:padding-${index}`,
            commandId: paddingCommandId,
            threadId: ThreadId.make("thread:foundation-settle-on-cancel:padding"),
            request: { type: "terminal.cleanup" as const },
          },
        ]),
      { discard: true },
    );

    const cancelledEffectIds = yield* outbox.cancelUnsettled({
      threadId,
      effectTypes: ["provider-turn.start"],
      reason: "Test settle on cancel.",
    });
    assert.deepEqual(cancelledEffectIds, [effectId]);
    // The cancel runs inside the commit transaction; waiters resolve only via
    // the post-commit signalCancellations, never from the cancel itself.
    yield* Effect.yieldNow;
    assert.isUndefined(waiterFiber.pollUnsafe());
    yield* outbox.signalCancellations(cancelledEffectIds);
    yield* Fiber.join(waiterFiber);
  }).pipe(Effect.provide(Layer.fresh(layerEffectOutboxProvided)));

const cancelDuringRegistration = () =>
  Effect.gen(function* () {
    const effectId = "effect:foundation-cancelled-during-claim";
    const threadId = ThreadId.make("thread:foundation-cancelled-during-claim");
    const commandId = CommandId.make("command:foundation-cancelled-during-claim");
    const now = DateTime.formatIso(yield* DateTime.now);
    const claimedEffect = {
      id: effectId,
      commandId,
      threadId,
      request: { type: "terminal.cleanup" as const },
      status: "running" as const,
      attemptCount: 1,
      availableAt: now,
      leaseOwner: "claim-cancellation-worker",
      createdAt: now,
      updatedAt: now,
      completedAt: null,
      lastError: null,
    };
    const executionCount = yield* Ref.make(0);
    const layerOutbox = Layer.mock(EffectOutbox.EffectOutboxV2)({
      claimNext: () => Effect.succeedSome(claimedEffect),
      get: () =>
        Effect.succeedSome({
          ...claimedEffect,
          status: "cancelled" as const,
          leaseOwner: null,
          completedAt: now,
        }),
      clearCancellation: () => Effect.void,
      awaitCancellation: () => Effect.never,
    });
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: () => Ref.update(executionCount, (count) => count + 1),
      }),
    );
    const layerWorker = EffectWorker.layerWithOptions({
      workerId: "claim-cancellation-worker",
    }).pipe(Layer.provide(Layer.merge(layerOutbox, layerExecutor)));

    assert.isTrue(
      yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
        Effect.flatMap((worker) => worker.runOnce()),
        Effect.provide(layerWorker),
      ),
    );
    assert.equal(yield* Ref.get(executionCount), 0);
  });

const claimEffectOnce = () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const commandId = CommandId.make("command:foundation-exclusive-claim");
    yield* outbox.enqueue([
      {
        id: "effect:foundation-exclusive-claim",
        commandId,
        threadId: ThreadId.make("thread:foundation-exclusive-claim"),
        request: {
          type: "provider-turn.start",
          runId: RunId.make("run:foundation-exclusive-claim"),
        },
      },
    ]);

    const claims = yield* Effect.all(
      [outbox.claimNext({ workerId: "worker-a" }), outbox.claimNext({ workerId: "worker-b" })],
      { concurrency: "unbounded" },
    );
    assert.equal(claims.filter(Option.isSome).length, 1);
    assert.equal(claims.filter(Option.isNone).length, 1);
    const claimedByA = claims[0];
    const claimedByB = claims[1];
    if (Option.isSome(claimedByA)) {
      yield* outbox.succeed({ effectId: claimedByA.value.id, workerId: "worker-a" });
    }
    if (Option.isSome(claimedByB)) {
      yield* outbox.succeed({ effectId: claimedByB.value.id, workerId: "worker-b" });
    }
  });

const wakeSettleWaiter = () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const effectId = "effect:foundation-await-settled";
    yield* outbox.enqueue([
      {
        id: effectId,
        commandId: CommandId.make("command:foundation-await-settled"),
        threadId: ThreadId.make("thread:foundation-await-settled"),
        request: {
          type: "provider-runtime.continue",
          sourceRunId: RunId.make("run:foundation-await-settled"),
        },
      },
    ]);
    const waiter = yield* outbox.awaitSettled(effectId).pipe(Effect.forkChild);
    const claimed = yield* outbox.claimNext({
      workerId: "settle-worker",
    });
    assert.isTrue(Option.isSome(claimed));
    yield* Effect.yieldNow;
    assert.isUndefined(waiter.pollUnsafe());

    yield* outbox.succeed({ effectId, workerId: "settle-worker" });
    yield* Fiber.join(waiter);
    yield* outbox.awaitSettled(effectId);
  });

const allowWorkDuringRetry = () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const commandId = CommandId.make("command:foundation-auto-retry-lane");
    const threadId = ThreadId.make("thread:foundation-auto-retry-lane");
    const resetAt = DateTime.add(yield* DateTime.now, { minutes: 5 });
    yield* outbox.enqueue([
      {
        id: "effect:foundation-auto-retry-lane:a-retry",
        commandId,
        threadId,
        request: {
          type: "prepared-run.auto-retry",
          runId: RunId.make("run:foundation-auto-retry-lane"),
          resetAt: DateTime.formatIso(resetAt),
        },
        availableAt: resetAt,
      },
      {
        id: "effect:foundation-auto-retry-lane:b-provider",
        commandId,
        threadId,
        request: {
          type: "provider-turn.start",
          runId: RunId.make("run:foundation-auto-retry-lane"),
        },
      },
    ]);

    const provider = yield* outbox.claimNext({ workerId: "auto-retry-lane-worker" });
    assert.equal(
      Option.getOrUndefined(provider)?.id,
      "effect:foundation-auto-retry-lane:b-provider",
    );
    assert.isTrue(Option.isNone(yield* outbox.claimNext({ workerId: "auto-retry-lane-worker" })));

    yield* TestClock.adjust(Duration.minutes(5));
    const retry = yield* outbox.claimNext({ workerId: "auto-retry-lane-worker" });
    assert.equal(Option.getOrUndefined(retry)?.id, "effect:foundation-auto-retry-lane:a-retry");
    for (const effectId of [
      "effect:foundation-auto-retry-lane:a-retry",
      "effect:foundation-auto-retry-lane:b-provider",
    ]) {
      yield* outbox.succeed({ effectId, workerId: "auto-retry-lane-worker" });
    }
  });

const serializeTitleLane = () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const commandId = CommandId.make("command:foundation-title-effect-lane");
    const threadId = ThreadId.make("thread:foundation-title-effect-lane");
    const titleEffectId = "effect:foundation-title-effect-lane:a-title";
    const providerEffectId = "effect:foundation-title-effect-lane:b-provider";
    const nextTitleEffectId = "effect:foundation-title-effect-lane:c-title";
    const nextCriticalEffectId = "effect:foundation-title-effect-lane:d-critical";
    yield* outbox.enqueue([
      {
        id: titleEffectId,
        commandId,
        threadId,
        request: {
          type: "thread-title.generate",
          kind: {
            type: "initial",
            messageId: MessageId.make("message:foundation-title-effect-lane"),
          },
        },
      },
      {
        id: providerEffectId,
        commandId,
        threadId,
        request: {
          type: "provider-turn.start",
          runId: RunId.make("run:foundation-title-effect-lane"),
        },
      },
      {
        id: nextTitleEffectId,
        commandId,
        threadId,
        request: { type: "thread-title.generate", kind: { type: "regenerate" } },
      },
      {
        id: nextCriticalEffectId,
        commandId,
        threadId,
        request: { type: "terminal.cleanup" },
      },
    ]);

    const title = yield* outbox.claimNext({
      workerId: "title-lane-worker",
    });
    assert.isTrue(Option.isSome(title));
    if (Option.isNone(title)) return;
    assert.equal(title.value.id, titleEffectId);

    const provider = yield* outbox.claimNext({
      workerId: "critical-lane-worker",
    });
    assert.isTrue(Option.isSome(provider));
    if (Option.isNone(provider)) return;
    assert.equal(provider.value.id, providerEffectId);

    assert.isTrue(
      Option.isNone(
        yield* outbox.claimNext({
          workerId: "blocked-lanes-worker",
        }),
      ),
    );

    yield* outbox.succeed({
      effectId: provider.value.id,
      workerId: "critical-lane-worker",
    });
    const nextCritical = yield* outbox.claimNext({
      workerId: "critical-lane-worker",
    });
    assert.isTrue(Option.isSome(nextCritical));
    if (Option.isNone(nextCritical)) return;
    assert.equal(nextCritical.value.id, nextCriticalEffectId);
    yield* outbox.succeed({
      effectId: nextCritical.value.id,
      workerId: "critical-lane-worker",
    });

    yield* outbox.succeed({
      effectId: title.value.id,
      workerId: "title-lane-worker",
    });
    const nextTitle = yield* outbox.claimNext({
      workerId: "title-lane-worker",
    });
    assert.isTrue(Option.isSome(nextTitle));
    if (Option.isSome(nextTitle)) {
      assert.equal(nextTitle.value.id, nextTitleEffectId);
      yield* outbox.succeed({
        effectId: nextTitle.value.id,
        workerId: "title-lane-worker",
      });
    }
  });

const ignoreBlockedDeadlines = () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const now = yield* DateTime.now;
    const future = DateTime.add(now, { seconds: 10 });
    const commandId = CommandId.make("command:foundation-next-claimable");
    const blockedThreadId = ThreadId.make("thread:foundation-next-claimable:blocked");
    yield* outbox.enqueue([
      {
        id: "effect:foundation-next-claimable:a1",
        commandId,
        threadId: blockedThreadId,
        request: { type: "terminal.cleanup" },
      },
      {
        id: "effect:foundation-next-claimable:a2",
        commandId,
        threadId: blockedThreadId,
        request: { type: "terminal.cleanup" },
      },
      {
        id: "effect:foundation-next-claimable:b1",
        commandId,
        threadId: ThreadId.make("thread:foundation-next-claimable:future"),
        request: { type: "terminal.cleanup" },
        availableAt: future,
      },
    ]);

    const claimed = yield* outbox.claimNext({
      workerId: "next-claimable-worker",
    });
    assert.isTrue(Option.isSome(claimed));
    if (Option.isNone(claimed)) return;
    assert.equal(claimed.value.id, "effect:foundation-next-claimable:a1");

    const whileBlocked = yield* outbox.nextClaimableAt();
    assert.isTrue(Option.isSome(whileBlocked));
    if (Option.isSome(whileBlocked)) {
      assert.equal(DateTime.toEpochMillis(whileBlocked.value), DateTime.toEpochMillis(future));
    }

    yield* outbox.succeed({
      effectId: claimed.value.id,
      workerId: "next-claimable-worker",
    });
    const afterCompletion = yield* outbox.nextClaimableAt();
    assert.isTrue(Option.isSome(afterCompletion));
    if (Option.isSome(afterCompletion)) {
      assert.isAtMost(DateTime.toEpochMillis(afterCompletion.value), DateTime.toEpochMillis(now));
    }

    const unblocked = yield* outbox.claimNext({
      workerId: "next-claimable-worker",
    });
    assert.isTrue(Option.isSome(unblocked));
    if (Option.isSome(unblocked)) {
      assert.equal(unblocked.value.id, "effect:foundation-next-claimable:a2");
      yield* outbox.succeed({
        effectId: unblocked.value.id,
        workerId: "next-claimable-worker",
      });
    }
    yield* outbox.cancelUnsettled({
      threadId: ThreadId.make("thread:foundation-next-claimable:future"),
      effectTypes: ["terminal.cleanup"],
      reason: "Test cleanup.",
    });
  });

export function registerOutboxTests(it: FoundationTests) {
  it.effect("claims other threads' work ahead of a deleted thread's cleanup", () =>
    Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const workerId = "deleted-cleanup-worker";
      const deletedThreadId = ThreadId.make("thread:foundation-deleted-cleanup:deleted");
      const deleteCommandId = CommandId.make("command:foundation-deleted-cleanup:delete");
      yield* outbox.enqueue(
        (["scheduled-tasks.cleanup", "terminal.cleanup", "thread-content.purge"] as const).map(
          (type, index) => ({
            id: `effect:foundation-deleted-cleanup:a-${index}-${type}`,
            commandId: deleteCommandId,
            threadId: deletedThreadId,
            request: { type },
          }),
        ),
      );
      yield* outbox.enqueue([
        {
          id: "effect:foundation-deleted-cleanup:b-archive-cleanup",
          commandId: CommandId.make("command:foundation-deleted-cleanup:archive"),
          threadId: ThreadId.make("thread:foundation-deleted-cleanup:archived"),
          request: { type: "terminal.cleanup" },
        },
        {
          id: "effect:foundation-deleted-cleanup:c-turn-start",
          commandId: CommandId.make("command:foundation-deleted-cleanup:turn"),
          threadId: ThreadId.make("thread:foundation-deleted-cleanup:live"),
          request: {
            type: "provider-turn.start",
            runId: RunId.make("run:foundation-deleted-cleanup"),
          },
        },
      ]);

      const claimed: Array<string> = [];
      while (true) {
        const next = yield* outbox.claimNext({ workerId });
        if (Option.isNone(next)) break;
        claimed.push(next.value.id);
        yield* outbox.succeed({ effectId: next.value.id, workerId });
      }
      assert.deepEqual(claimed, [
        "effect:foundation-deleted-cleanup:b-archive-cleanup",
        "effect:foundation-deleted-cleanup:c-turn-start",
        "effect:foundation-deleted-cleanup:a-0-scheduled-tasks.cleanup",
        "effect:foundation-deleted-cleanup:a-1-terminal.cleanup",
        "effect:foundation-deleted-cleanup:a-2-thread-content.purge",
      ]);
    }).pipe(Effect.provide(Layer.fresh(layerEffectOutboxProvided))),
  );
  it.effect(
    "interrupts a running process-bound effect when it is cancelled",
    interruptCancelledEffect,
  );
  it.effect(
    "does not resolve awaitSettled waiters until the cancel is signalled",
    awaitCancellationSignal,
  );
  it.effect(
    "does not start an effect that was cancelled during claim registration",
    cancelDuringRegistration,
  );
  it.effect("allows only one worker to claim an available effect", claimEffectOnce);
  it.effect("wakes a settle waiter when its effect finishes", wakeSettleWaiter);
  it.effect(
    "keeps a delayed preparation retry from holding back later thread work",
    allowWorkDuringRetry,
  );
  it.effect(
    "runs title generation beside critical work while serializing each lane",
    serializeTitleLane,
  );
  it.effect(
    "ignores deadlines blocked by a running effect on the same thread",
    ignoreBlockedDeadlines,
  );
}
