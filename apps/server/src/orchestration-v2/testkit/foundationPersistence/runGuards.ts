import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert } from "@effect/vitest";
import {
  CheckpointScopeId,
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as EffectOutbox from "../../EffectOutbox.ts";
import * as EffectWorker from "../../EffectWorker.ts";
import * as EventSink from "../../EventSink.ts";
import * as ProjectionStore from "../../ProjectionStore.ts";
import {
  type FoundationTests,
  layerTest,
  providerInstanceId,
  providerDriver,
  modelSelection,
  makeThread,
  threadCreatedEvent,
} from "./fixtures.ts";

const recoverRetriedEffect = () =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const now = yield* DateTime.now;
    const commandId = CommandId.make("command:foundation-effect-recovery");
    const threadId = ThreadId.make("thread:foundation-effect-recovery");
    const thread = makeThread(threadId, now);
    const event = threadCreatedEvent({
      id: "event:foundation-effect-recovery",
      thread,
      now,
    });
    const effect = {
      id: "effect:foundation-effect-recovery",
      commandId,
      threadId,
      request: {
        type: "provider-turn.start" as const,
        runId: RunId.make("run:foundation-effect-recovery"),
      },
    };

    const first = yield* eventSink.commitCommand({
      commandId,
      threadId,
      commandType: "foundation.effect-recovery",
      acceptedAt: now,
      events: [event],
      effects: [effect],
    });
    const retry = yield* eventSink.commitCommand({
      commandId,
      threadId,
      commandType: "foundation.effect-recovery",
      acceptedAt: now,
      events: [event],
      effects: [effect],
    });

    assert.isTrue(first.committed);
    assert.isFalse(retry.committed);
    assert.equal(retry.receipt.resultSequence, first.receipt.resultSequence);
    assert.lengthOf(retry.storedEvents, 1);
    assert.lengthOf(yield* outbox.listByCommandId(commandId), 1);

    const executionCount = yield* Ref.make(0);
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: () => Ref.update(executionCount, (count) => count + 1),
      }),
    );
    const layerWorker = EffectWorker.layerWithOptions({ workerId: "recovery-worker" }).pipe(
      Layer.provide(Layer.merge(Layer.succeed(EffectOutbox.EffectOutboxV2, outbox), layerExecutor)),
    );
    yield* Effect.gen(function* () {
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      assert.isTrue(yield* worker.runOnce());
      assert.isFalse(yield* worker.runOnce());
    }).pipe(Effect.provide(layerWorker));

    assert.equal(yield* Ref.get(executionCount), 1);
    const storedEffect = yield* outbox.get(effect.id);
    assert.isTrue(Option.isSome(storedEffect));
    if (Option.isSome(storedEffect)) {
      assert.equal(storedEffect.value.status, "succeeded");
    }
  });

const suppressStaleProviderStart = () =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:foundation-stale-provider-start");
    const runId = RunId.make("run:foundation-stale-provider-start");
    const attemptId = RunAttemptId.make("run-attempt:foundation-stale-provider-start");
    const thread = makeThread(threadId, now);
    const startingRun: OrchestrationV2Run = {
      id: runId,
      threadId,
      ordinal: 1,
      providerInstanceId,
      modelSelection,
      providerThreadId: null,
      userMessageId: MessageId.make("message:foundation-stale-provider-start"),
      rootNodeId: null,
      activeAttemptId: attemptId,
      status: "starting",
      queuePosition: null,
      requestedAt: now,
      startedAt: null,
      completedAt: null,
      checkpointId: null,
      contextHandoffId: null,
    };
    yield* eventSink.write({
      events: [
        threadCreatedEvent({
          id: "event:foundation-stale-provider-start:thread",
          thread,
          now,
        }),
        {
          id: EventId.make("event:foundation-stale-provider-start:run"),
          type: "run.created",
          threadId,
          runId,
          providerInstanceId,
          occurredAt: now,
          payload: startingRun,
        },
      ],
    });

    const captureEffect = {
      id: "effect:foundation-current-capture",
      commandId: CommandId.make("command:foundation-current-capture"),
      threadId,
      request: {
        type: "checkpoint.capture" as const,
        runId,
        scopeId: CheckpointScopeId.make("scope:foundation-current-capture"),
      },
    };
    assert.isTrue(
      (yield* eventSink.writeIfRunCurrent({
        threadId,
        runId,
        activeAttemptId: attemptId,
        expectedStatus: "starting",
        events: [],
        effects: [captureEffect],
      })).committed,
    );
    assert.isTrue(Option.isSome(yield* outbox.get(captureEffect.id)));
    yield* outbox.awaitAvailable("housekeeping");
    const staleCaptureEffect = { ...captureEffect, id: "effect:foundation-stale-capture" };

    const reachedPrecommitGap = yield* Deferred.make<void>();
    const releaseStaleStart = yield* Deferred.make<void>();
    const providerStartCount = yield* Ref.make(0);
    const staleStartFiber = yield* Effect.gen(function* () {
      yield* Deferred.succeed(reachedPrecommitGap, undefined);
      yield* Deferred.await(releaseStaleStart);
      const result = yield* eventSink.writeIfRunCurrent({
        threadId,
        runId,
        activeAttemptId: attemptId,
        expectedStatus: "starting",
        effects: [staleCaptureEffect],
        events: [
          {
            id: EventId.make("event:foundation-stale-provider-start:running"),
            type: "run.updated",
            threadId,
            runId,
            providerInstanceId,
            occurredAt: now,
            payload: { ...startingRun, status: "running", startedAt: now },
          },
        ],
      });
      if (result.committed) {
        yield* Ref.update(providerStartCount, (count) => count + 1);
      }
      return result;
    }).pipe(Effect.forkChild);

    yield* Deferred.await(reachedPrecommitGap);
    const interruptedAt = yield* DateTime.now;
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("event:foundation-stale-provider-start:cancelled"),
          type: "run.updated",
          threadId,
          runId,
          providerInstanceId,
          occurredAt: interruptedAt,
          payload: {
            ...startingRun,
            status: "cancelled",
            completedAt: interruptedAt,
          },
        },
      ],
    });
    yield* Deferred.succeed(releaseStaleStart, undefined);

    const staleResult = yield* Fiber.join(staleStartFiber);
    assert.isFalse(staleResult.committed);
    assert.isTrue(Option.isNone(yield* outbox.get(staleCaptureEffect.id)));
    assert.deepEqual(staleResult.storedEvents, []);
    assert.equal(yield* Ref.get(providerStartCount), 0);
    const projection = yield* projectionStore.getThreadProjection(threadId);
    assert.equal(projection.runs[0]?.status, "cancelled");
  }).pipe(Effect.provide(Layer.fresh(layerTest).pipe(Layer.provide(NodeCrypto.layerSecureRandom))));

const rejectUnpairedInterrupt = () =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:foundation-interrupt-guard");
    const runId = RunId.make("run:foundation-interrupt-guard");
    const attemptId = RunAttemptId.make("run-attempt:foundation-interrupt-guard");
    const requestId = TurnItemId.make("turn-item:foundation-interrupt-guard:request");
    const resultId = TurnItemId.make("turn-item:foundation-interrupt-guard:result");
    const run: OrchestrationV2Run = {
      id: runId,
      threadId,
      ordinal: 1,
      providerInstanceId,
      modelSelection,
      providerThreadId: null,
      userMessageId: MessageId.make("message:foundation-interrupt-guard"),
      rootNodeId: null,
      activeAttemptId: attemptId,
      status: "running",
      queuePosition: null,
      requestedAt: now,
      startedAt: now,
      completedAt: null,
      checkpointId: null,
      contextHandoffId: null,
    };
    yield* eventSink.write({
      events: [
        threadCreatedEvent({
          id: "event:foundation-interrupt-guard:thread",
          thread: makeThread(threadId, now),
          now,
        }),
        {
          id: EventId.make("event:foundation-interrupt-guard:run"),
          type: "run.created",
          threadId,
          runId,
          providerInstanceId,
          occurredAt: now,
          payload: run,
        },
      ],
    });
    const signalItem = (id: TurnItemId, type: "run_interrupt_request" | "run_interrupt_result") =>
      ({
        id: EventId.make(`event:${id}`),
        type: "turn-item.updated",
        threadId,
        runId,
        occurredAt: now,
        payload: {
          id,
          threadId,
          runId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "completed",
          title: "Interrupt",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type,
          message: "Stopped",
        },
      }) as OrchestrationV2DomainEvent;
    const completeRun = (suffix: string) =>
      eventSink.writeIfRunCurrent({
        threadId,
        runId,
        activeAttemptId: attemptId,
        expectedStatus: "running",
        unlessInterruptRequested: { requestId, resultId },
        events: [
          {
            id: EventId.make(`event:foundation-interrupt-guard:waiting:${suffix}`),
            type: "run.updated",
            threadId,
            runId,
            providerInstanceId,
            occurredAt: now,
            payload: { ...run, status: "waiting" },
          },
        ],
      });

    yield* eventSink.write({ events: [signalItem(requestId, "run_interrupt_request")] });
    const refused = yield* completeRun("refused");
    assert.isFalse(refused.committed);
    assert.deepEqual(refused.storedEvents, []);

    yield* eventSink.write({ events: [signalItem(resultId, "run_interrupt_result")] });
    assert.isTrue((yield* completeRun("paired")).committed);
  }).pipe(Effect.provide(Layer.fresh(layerTest).pipe(Layer.provide(NodeCrypto.layerSecureRandom))));

const seedTerminalProviderThread = Effect.fnUntraced(function* () {
  const eventSink = yield* EventSink.EventSinkV2;
  const now = yield* DateTime.now;
  const threadId = ThreadId.make("thread:foundation-provider-thread-owner");
  const runId = RunId.make("run:foundation-provider-thread-owner");
  const attemptId = RunAttemptId.make("attempt:foundation-provider-thread-owner");
  const replacementAttemptId = RunAttemptId.make(
    "attempt:foundation-provider-thread-owner:replacement",
  );
  const rootNodeId = NodeId.make("node:foundation-provider-thread-owner");
  const providerThreadId = ProviderThreadId.make(
    "provider-thread:foundation-provider-thread-owner",
  );
  const thread = makeThread(threadId, now);
  const run: OrchestrationV2Run = {
    id: runId,
    threadId,
    ordinal: 1,
    providerInstanceId,
    modelSelection,
    providerThreadId,
    userMessageId: MessageId.make("message:foundation-provider-thread-owner"),
    rootNodeId,
    activeAttemptId: attemptId,
    status: "completed",
    queuePosition: null,
    requestedAt: now,
    startedAt: now,
    completedAt: now,
    checkpointId: null,
    contextHandoffId: null,
  };
  const baseProviderThread = {
    id: providerThreadId,
    driver: providerDriver,
    providerInstanceId,
    providerSessionId: null,
    appThreadId: threadId,
    ownerNodeId: null,
    nativeThreadRef: null,
    nativeConversationHeadRef: null,
    status: "idle" as const,
    firstRunOrdinal: 1,
    lastRunOrdinal: 1,
    handoffIds: [] as const,
    forkedFrom: null,
    pendingBackgroundTasks: [
      { taskId: "bg-owner", description: "sleep 20", kind: "command" as const },
    ],
    createdAt: now,
    updatedAt: now,
  };

  yield* eventSink.write({
    events: [
      threadCreatedEvent({
        id: "event:foundation-provider-thread-owner:thread",
        thread,
        now,
      }),
      {
        id: EventId.make("event:foundation-provider-thread-owner:run"),
        type: "run.created",
        threadId,
        runId,
        nodeId: rootNodeId,
        providerInstanceId,
        occurredAt: now,
        payload: run,
      },
      {
        id: EventId.make("event:foundation-provider-thread-owner:provider-thread"),
        type: "provider-thread.updated",
        threadId,
        driver: providerDriver,
        providerInstanceId,
        occurredAt: now,
        payload: baseProviderThread,
      },
    ],
  });
  return {
    now,
    threadId,
    runId,
    attemptId,
    replacementAttemptId,
    rootNodeId,
    providerThreadId,
    run,
    baseProviderThread,
  };
});

const guardTerminalWrites = () =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
    const {
      now,
      threadId,
      runId,
      attemptId,
      replacementAttemptId,
      rootNodeId,
      providerThreadId,
      run,
      baseProviderThread,
    } = yield* seedTerminalProviderThread();
    const ownedClear = yield* eventSink.writeIfProviderThreadOwner({
      providerThreadId,
      runId,
      activeAttemptId: attemptId,
      expectedLastRunOrdinal: 1,
      events: [
        {
          id: EventId.make("event:foundation-provider-thread-owner:clear"),
          type: "provider-thread.updated",
          threadId,
          driver: providerDriver,
          providerInstanceId,
          occurredAt: now,
          payload: {
            ...baseProviderThread,
            pendingBackgroundTasks: [],
            updatedAt: now,
          },
        },
      ],
    });
    assert.isTrue(ownedClear.committed);
    assert.equal(ownedClear.storedEvents.length, 1);

    const afterReplacement = yield* DateTime.now;
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("event:foundation-provider-thread-owner:replacement-attempt"),
          type: "run.updated",
          threadId,
          runId,
          nodeId: rootNodeId,
          providerInstanceId,
          occurredAt: afterReplacement,
          payload: {
            ...run,
            activeAttemptId: replacementAttemptId,
            status: "running",
          },
        },
      ],
    });

    const supersededAttemptWrite = yield* eventSink.writeIfProviderThreadOwner({
      providerThreadId,
      runId,
      activeAttemptId: attemptId,
      expectedLastRunOrdinal: 1,
      events: [
        {
          id: EventId.make("event:foundation-provider-thread-owner:superseded-attempt"),
          type: "provider-thread.updated",
          threadId,
          driver: providerDriver,
          providerInstanceId,
          occurredAt: afterReplacement,
          payload: {
            ...baseProviderThread,
            status: "active",
            pendingBackgroundTasks: [
              {
                taskId: "bg-superseded",
                description: "should not land",
                kind: "command" as const,
              },
            ],
            updatedAt: afterReplacement,
          },
        },
      ],
    });
    assert.isFalse(supersededAttemptWrite.committed);
    assert.deepEqual(supersededAttemptWrite.storedEvents, []);

    yield* eventSink.write({
      events: [
        {
          id: EventId.make("event:foundation-provider-thread-owner:replacement-completed"),
          type: "run.updated",
          threadId,
          runId,
          nodeId: rootNodeId,
          providerInstanceId,
          occurredAt: afterReplacement,
          payload: {
            ...run,
            activeAttemptId: replacementAttemptId,
          },
        },
        {
          id: EventId.make("event:foundation-provider-thread-owner:newer-run"),
          type: "provider-thread.updated",
          threadId,
          driver: providerDriver,
          providerInstanceId,
          occurredAt: afterReplacement,
          payload: {
            ...baseProviderThread,
            lastRunOrdinal: 2,
            status: "active",
            pendingBackgroundTasks: [],
            updatedAt: afterReplacement,
          },
        },
      ],
    });

    const staleOrdinalWrite = yield* eventSink.writeIfProviderThreadOwner({
      providerThreadId,
      runId,
      activeAttemptId: replacementAttemptId,
      expectedLastRunOrdinal: 1,
      events: [
        {
          id: EventId.make("event:foundation-provider-thread-owner:stale-ordinal"),
          type: "provider-thread.updated",
          threadId,
          driver: providerDriver,
          providerInstanceId,
          occurredAt: afterReplacement,
          payload: baseProviderThread,
        },
      ],
    });
    assert.isFalse(staleOrdinalWrite.committed);
    assert.deepEqual(staleOrdinalWrite.storedEvents, []);

    const projection = yield* projectionStore.getThreadProjection(threadId);
    const providerThread = projection.providerThreads.find(
      (candidate) => candidate.id === providerThreadId,
    );
    assert.isDefined(providerThread);
    assert.equal(providerThread?.lastRunOrdinal, 2);
    assert.equal(providerThread?.status, "active");
    assert.deepEqual(providerThread?.pendingBackgroundTasks ?? [], []);
  });

export function registerRunGuardsTests(it: FoundationTests) {
  it.effect(
    "keeps one durable effect across command retries and executes it after recovery",
    recoverRetriedEffect,
  );
  it.effect(
    "does not publish a stale provider start after an interrupt wins",
    suppressStaleProviderStart,
  );
  it.effect(
    "refuses a run-current write once an unpaired interrupt request is stored",
    rejectUnpairedInterrupt,
  );
  it.effect(
    "guards post-terminal provider-thread writes by attempt and run ordinal",
    guardTerminalWrites,
  );
}
