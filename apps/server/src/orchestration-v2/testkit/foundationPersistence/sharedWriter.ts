import { assert } from "@effect/vitest";
import {
  EventId,
  MessageId,
  type OrchestrationV2AppThread,
  ProviderDriverKind,
  ThreadId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Queue from "effect/Queue";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Exit from "effect/Exit";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import * as EventSink from "../../EventSink.ts";
import * as EventStore from "../../EventStore.ts";
import * as ProjectionStore from "../../ProjectionStore.ts";
import {
  traceCompletedSpans,
  layerTest,
  makeThread,
  threadCreatedEvent,
  nodeComparisonEvent,
} from "./fixtures.ts";

type Failure = "none" | "duplicate" | "after-write";
type ConsumerJob = {
  readonly failure: Failure;
  readonly failedIndex: number;
  readonly node: ReturnType<typeof nodeComparisonEvent>;
  readonly now: DateTime.Utc;
  readonly sink: EventSink.EventSinkV2Shape;
  readonly projections: ProjectionStore.ProjectionStoreV2Shape;
  readonly jobError: { readonly _tag: "InvalidUpdate" };
};

function writeConsumerMessage(
  job: ConsumerJob,
  index: number,
  raw: ProviderAdapter.ProviderAdapterV2Event,
) {
  if (raw.type !== "message.updated") return Effect.void;
  const { failure, failedIndex, node, now, sink, projections, jobError } = job;
  const thisFailure = index === failedIndex ? failure : "none";
  const failAfterWrite = thisFailure === "after-write";
  return Effect.gen(function* () {
    if (failure === "after-write" && index !== failedIndex) {
      assert.isTrue(yield* projections.isNodeStored(node.payload));
    }
    yield* sink.write({
      events: [
        {
          id: EventId.make(thisFailure === "duplicate" ? "created:0" : `shared-event:${index}`),
          threadId: raw.message.threadId,
          occurredAt: DateTime.add(now, { minutes: index + 1 }),
          type: "message.updated",
          payload: raw.message,
        },
        ...(failAfterWrite
          ? [
              {
                ...node,
                id: EventId.make("rolled-back-node"),
                occurredAt: DateTime.add(now, { hours: 1 }),
                payload: {
                  ...node.payload,
                  status: "completed" as const,
                  completedAt: now,
                },
              },
            ]
          : []),
      ],
    });
    if (failAfterWrite) return yield* Effect.fail(jobError);
  });
}

const runConsumers = Effect.fnUntraced(function* (
  job: ConsumerJob,
  threads: readonly OrchestrationV2AppThread[],
) {
  const streams = threads.length;
  const { sink, now } = job;
  const pulled = yield* Deferred.make<void>();
  let arrivals = 0;
  const inputs = yield* Effect.forEach(threads, () =>
    Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event, Cause.Done>(),
  );
  const consumers = yield* Effect.forEach(inputs, (input, index) =>
    sink
      .consumeProviderEvents(
        Stream.fromQueue(input).pipe(
          Stream.tap(() =>
            ++arrivals === streams ? Deferred.succeed(pulled, undefined) : Effect.void,
          ),
        ),
        (raw) => writeConsumerMessage(job, index, raw),
        Effect.succeed(false),
        Effect.succeed(true),
      )
      .pipe(Effect.exit, Effect.forkScoped({ startImmediately: true })),
  );
  for (let index = 0; index < threads.length; index++) {
    yield* Queue.offer(inputs[index]!, {
      type: "message.updated",
      driver: ProviderDriverKind.make("codex"),
      message: {
        id: MessageId.make(`message:${index}`),
        threadId: threads[index]!.id,
        runId: null,
        nodeId: null,
        createdBy: "agent",
        creationSource: "provider",
        role: "assistant",
        text: `stream:${index}`,
        streaming: true,
        attachments: [],
        createdAt: now,
        updatedAt: now,
      },
    });
  }
  yield* Deferred.await(pulled);
  yield* Effect.forEach(inputs, Queue.end, { discard: true });

  return yield* Effect.forEach(consumers, Fiber.join);
});

const seedSharedThreads = Effect.fnUntraced(function* (streams: number) {
  const sink = yield* EventSink.EventSinkV2;
  const now = yield* DateTime.now;
  const threads = Array.from({ length: streams }, (_, index) =>
    makeThread(ThreadId.make(`shared:${index}`), now),
  );
  yield* sink.write({
    events: threads.map((thread, index) =>
      threadCreatedEvent({ id: `created:${index}`, thread, now }),
    ),
  });
  const node = nodeComparisonEvent(threads[0]!, now);
  yield* sink.write({ events: [node] });
  const highWater = yield* sink.latestSequence();

  return { threads, now, node, highWater };
});

const assertThreadWrites = Effect.fnUntraced(function* (
  threads: readonly OrchestrationV2AppThread[],
  now: DateTime.Utc,
  failedIndex: number | undefined,
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  for (let index = 0; index < threads.length; index++) {
    const failed = index === failedIndex;
    assert.lengthOf(
      (yield* projections.getThreadRecords(threads[index]!.id, ["messages"])).messages,
      failed ? 0 : 1,
    );
    assert.equal(
      DateTime.toEpochMillis((yield* projections.getThread(threads[index]!.id)).updatedAt),
      DateTime.toEpochMillis(failed ? now : DateTime.add(now, { minutes: index + 1 })),
    );
  }
});

const traceBatchWrites = (writes: number[]) =>
  traceCompletedSpans((span, exit) => {
    if (span.name === "orchestrationV2.EventSink.providerBatch" && Exit.isSuccess(exit)) {
      writes.push(Number(span.attributes.get("orchestration_v2.batch_writes")));
    }
  });

function assertConsumerFailure(
  failure: Failure,
  exit: Exit.Exit<unknown, unknown>,
  jobError: ConsumerJob["jobError"],
) {
  if (failure === "none") return;
  assert.isTrue(Exit.isFailure(exit));
  if (failure === "after-write" && Exit.isFailure(exit))
    assert.strictEqual(Cause.squash(exit.cause), jobError);
}

export function shareWriterAcrossConsumers({
  failure,
  streams,
}: {
  readonly failure: Failure;
  readonly streams: number;
}) {
  const rollback = failure !== "none";
  const failedIndex = failure === "after-write" ? 0 : streams - 1;
  const jobError = { _tag: "InvalidUpdate" } as const;
  const writes: number[] = [];

  const tracer = traceBatchWrites(writes);
  return Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;

    const { threads, now, node, highWater } = yield* seedSharedThreads(streams);
    const store = yield* EventStore.EventStoreV2;
    const publications = yield* Queue.unbounded<EventId>();
    yield* sink.stream({ afterSequence: highWater }).pipe(
      Stream.runForEach((stored) => Queue.offer(publications, stored.event.id)),
      Effect.forkScoped({ startImmediately: true }),
    );

    const exits = yield* runConsumers(
      { failure, failedIndex, node, now, sink, projections, jobError },
      threads,
    );
    assertConsumerFailure(failure, exits[failedIndex]!, jobError);
    yield* TestClock.adjust(0);
    const replay = yield* store.read({ afterSequence: highWater }).pipe(Stream.runCollect);
    assert.deepEqual(
      replay.length === 0 ? [] : yield* Queue.takeN(publications, replay.length),
      replay.map((stored) => stored.event.id),
    );
    assert.equal(yield* Queue.size(publications), 0);
    assert.deepEqual(writes, rollback && streams === 1 ? [] : [streams - (rollback ? 1 : 0)]);
    assert.equal(yield* sink.latestSequence(), highWater + streams - (rollback ? 1 : 0));
    const sql = yield* SqlClient.SqlClient;
    assert.deepEqual(
      yield* sql`SELECT last_sequence FROM orchestration_v2_projection_metadata
          WHERE projection_name = 'thread-projections'`,
      [{ last_sequence: yield* sink.latestSequence() }],
    );
    yield* assertThreadWrites(threads, now, rollback ? failedIndex : undefined);
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.fresh(layerTest)),
    Effect.withTracer(tracer),
    Effect.withTracerEnabled(true),
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromUnknown({ T3CODE_PROVIDER_COMMIT_BATCHING: true }),
    ),
  );
}
