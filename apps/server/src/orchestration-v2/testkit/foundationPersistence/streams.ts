import { assert } from "@effect/vitest";
import { EventId, MessageId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2StoredEvent,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import { vi } from "vite-plus/test";
import {
  makeDynamicToolItem,
  makeRun,
  turnItemUpdatedEvent,
} from "../../../../testkit/PersistenceFixtures.ts";
import { LIVE_STREAM_MAX_ITEMS } from "../../LiveStreamBudget.ts";
import * as EventSink from "../../EventSink.ts";
import * as EventStore from "../../EventStore.ts";
import * as ProjectionStore from "../../ProjectionStore.ts";
import {
  type FoundationTests,
  isLiveStreamBufferError,
  encodeJson,
  providerInstanceId,
  modelSelection,
  makeThread,
  threadCreatedEvent,
} from "./fixtures.ts";

function makeOversizedTool(threadId: ThreadId, now: DateTime.Utc) {
  return makeDynamicToolItem(threadId, TurnItemId.make("tool:large-stream-body"), now, {
    status: "running",
    title: "Large tool",
    toolName: "mcp__large_tool",
    input: { query: "details" },
    output: { content: [{ type: "text", text: "first line\n" + "x".repeat(9 * 1024 * 1024) }] },
  });
}

function requireDynamicToolUpdate(event: OrchestrationV2DomainEvent) {
  assert(event.type === "turn-item.updated", `Expected turn-item.updated, got ${event.type}`);
  assert(event.payload.type === "dynamic_tool", `Expected dynamic_tool, got ${event.payload.type}`);
  return event.payload;
}

const watchLiveProjectionBudget = Effect.fnUntraced(function* () {
  const stringify = yield* Effect.acquireRelease(
    Effect.sync(() => vi.spyOn(JSON, "stringify")),
    (spy) => Effect.sync(() => spy.mockRestore()),
  );
  const byteLength = yield* Effect.acquireRelease(
    Effect.sync(() => vi.spyOn(Buffer, "byteLength")),
    (spy) => Effect.sync(() => spy.mockRestore()),
  );
  return (
    eventId: string,
    live: OrchestrationV2StoredEvent,
    otherLive: OrchestrationV2StoredEvent,
  ) => {
    // Both subscribers share one projection. The budget measures its event ID once
    // while estimating the size, without stringifying the whole event.
    assert.strictEqual(otherLive, live);
    assert.lengthOf(
      byteLength.mock.calls.filter(([value]) => value === eventId),
      1,
    );
    assert.isEmpty(stringify.mock.calls.filter(([value]) => value === live || value === otherLive));
  };
});

const projectOversizedToolBodies = () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const store = yield* EventStore.EventStoreV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const thread = makeThread(ThreadId.make("thread:large-stream-body"), now);
    const tool = makeOversizedTool(thread.id, now);
    const [created] = yield* sink.write({
      events: [
        threadCreatedEvent({ id: "event:large-stream-body:created", thread, now }),
        turnItemUpdatedEvent("event:large-stream-body:replay", tool),
      ],
    });
    const subscribe = () =>
      Stream.toPull(
        sink.stream({
          threadId: thread.id,
          afterSequence: created!.sequence,
          bounded: true,
        }),
      );
    const pull = yield* subscribe();
    const other = yield* subscribe();
    const replay = yield* pull;
    assert.lengthOf(replay, 1);
    assert.lengthOf(yield* other, 1);
    assert.equal(replay[0]!.event.type, "turn-item.updated");
    assert.isBelow(Buffer.byteLength(yield* encodeJson(replay)), 4_000);
    const assertSharedLiveProjection = yield* watchLiveProjectionBudget();
    // A long ASCII ID keeps the byte-length spy on the estimator's Buffer path.
    const liveEventId = "event:large-stream-body:live:completed-tool-output-for-two-subscribers";
    const [completed] = yield* sink.write({
      events: [
        turnItemUpdatedEvent(liveEventId, { ...tool, status: "completed", completedAt: now }),
      ],
    });
    const live = yield* pull;
    const otherLive = yield* other;
    assert.deepEqual(
      live.map((stored) => stored.sequence),
      [completed!.sequence],
    );
    assertSharedLiveProjection(liveEventId, live[0]!, otherLive[0]!);
    assert.isBelow(Buffer.byteLength(yield* encodeJson(live)), 4_000);
    for (const stored of [...replay, ...live]) {
      assert.notProperty(requireDynamicToolUpdate(stored.event), "output");
    }
    const persisted = yield* store.read({ threadId: thread.id }).pipe(Stream.runCollect);
    const fullEvent = persisted.find((stored) => stored.sequence === completed!.sequence)!.event;
    assert.deepEqual(requireDynamicToolUpdate(fullEvent).output, tool.output);
    const detail = (yield* projections.getThreadProjection(thread.id)).turnItems.find(
      (item) => item.id === tool.id,
    )!;
    assert(detail.type === "dynamic_tool", `Expected dynamic_tool, got ${detail.type}`);
    assert.deepEqual(detail.output, tool.output);
  });

const boundLiveEvents = (phase: "high-water" | "replay") =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const thread = makeThread(ThreadId.make(`thread:blocked-${phase}`), now);
    const [created] = yield* sink.write({
      events: [threadCreatedEvent({ id: `event:blocked-${phase}:created`, thread, now })],
    });
    const readStarted = yield* Deferred.make<void>();
    const readClosed = yield* Deferred.make<void>();
    const blockRead: Statement.Transformer = (statement) => {
      const [query] = statement.compile();
      if (
        query.includes("FROM orchestration_events") &&
        query.includes("MAX(sequence)") === (phase === "high-water")
      ) {
        return Deferred.succeed(readStarted, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.ensuring(Deferred.succeed(readClosed, undefined)),
          Effect.as(statement),
        );
      }
      return Effect.succeed(statement);
    };
    const reader = yield* sink
      .stream({ threadId: thread.id, afterSequence: created!.sequence, bounded: true })
      .pipe(
        Stream.provideService(Statement.CurrentTransformer, blockRead),
        Stream.runDrain,
        Effect.result,
        Effect.forkScoped,
      );
    yield* Deferred.await(readStarted);
    yield* sink.write({
      events: Array.from({ length: LIVE_STREAM_MAX_ITEMS + 1 }, (_, index) => ({
        id: EventId.make(`event:blocked-${phase}:${index}`),
        type: "thread.metadata-updated" as const,
        threadId: thread.id,
        occurredAt: now,
        payload: { ...thread, title: `Updated ${index}` },
      })),
    });
    yield* Deferred.await(readClosed);
    const result = yield* Fiber.join(reader);
    assert.equal(result._tag, "Failure");
    if (result._tag === "Failure") {
      assert.equal(result.failure._tag, "EventSinkStreamError");
      assert.isTrue(isLiveStreamBufferError(result.failure.cause));
    }
  });

const keepInternalSubscription = () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const thread = makeThread(ThreadId.make("thread:internal-stream-burst"), now);
    const [created] = yield* sink.write({
      events: [threadCreatedEvent({ id: "event:internal-stream-burst:created", thread, now })],
    });
    const readStarted = yield* Deferred.make<void>();
    const releaseRead = yield* Deferred.make<void>();
    const blockHighWater: Statement.Transformer = (statement) => {
      const [query] = statement.compile();
      return query.includes("MAX(sequence)") && query.includes("FROM orchestration_events")
        ? Deferred.succeed(readStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseRead)),
            Effect.as(statement),
          )
        : Effect.succeed(statement);
    };
    const eventCount = LIVE_STREAM_MAX_ITEMS + 1;
    const reader = yield* sink
      .stream({ threadId: thread.id, afterSequence: created!.sequence })
      .pipe(
        Stream.provideService(Statement.CurrentTransformer, blockHighWater),
        Stream.take(eventCount),
        Stream.runCollect,
        Effect.forkScoped,
      );
    yield* Deferred.await(readStarted);
    const written = yield* sink.write({
      events: Array.from({ length: eventCount }, (_, index) => ({
        id: EventId.make(`event:internal-stream-burst:${index}`),
        type: "thread.metadata-updated" as const,
        threadId: thread.id,
        occurredAt: now,
        payload: { ...thread, title: `Updated ${index}` },
      })),
    });
    yield* Deferred.succeed(releaseRead, undefined);
    assert.deepEqual(
      (yield* Fiber.join(reader)).map((event) => event.sequence),
      written.map((event) => event.sequence),
    );
  });

function runUpdatedEvent(
  id: string,
  payload: OrchestrationV2Run,
  now: DateTime.Utc,
): OrchestrationV2DomainEvent {
  return {
    id: EventId.make(id),
    type: "run.updated",
    threadId: payload.threadId,
    runId: payload.id,
    occurredAt: now,
    payload,
  };
}

const seedWorkerQueueHistory = Effect.fnUntraced(function* (
  thread: OrchestrationV2AppThread,
  other: OrchestrationV2AppThread,
  now: DateTime.Utc,
) {
  const sink = yield* EventSink.EventSinkV2;
  const run = makeRun(thread.id, RunId.make("run:filtered-worker"), now, {
    providerInstanceId,
    modelSelection,
    userMessageId: MessageId.make("message:filtered-worker"),
  });
  const otherRun = { ...run, id: RunId.make("run:filtered-worker-other"), threadId: other.id };
  const [created, , workerRunUpdated] = yield* sink.write({
    events: [
      threadCreatedEvent({ id: "event:filtered-worker:created", thread, now }),
      threadCreatedEvent({ id: "event:filtered-worker:other", thread: other, now }),
      runUpdatedEvent("event:filtered-worker:history", run, now),
      runUpdatedEvent("event:filtered-worker:other-history", otherRun, now),
    ],
  });
  return {
    run,
    otherRun,
    createdSequence: created!.sequence,
    runSequence: workerRunUpdated!.sequence,
  };
});

const filterWorkerQueues = () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const thread = makeThread(ThreadId.make("thread:filtered-worker"), now);
    const other = makeThread(ThreadId.make("thread:filtered-worker-other"), now);
    const { run, otherRun, createdSequence, runSequence } = yield* seedWorkerQueueHistory(
      thread,
      other,
      now,
    );
    const original = yield* sql<{ readonly payload_json: string }>`
          SELECT payload_json FROM orchestration_events
          WHERE sequence = ${createdSequence}
        `;
    yield* Effect.acquireRelease(
      sql`
            UPDATE orchestration_events SET payload_json = 'unreadable unrelated payload'
            WHERE sequence = ${createdSequence}
          `,
      () =>
        sql`
              UPDATE orchestration_events SET payload_json = ${original[0]!.payload_json}
              WHERE sequence = ${createdSequence}
            `.pipe(Effect.orDie),
    );
    const pull = yield* Stream.toPull(
      sink.stream({ threadId: thread.id, eventType: "run.updated" }),
    );
    assert.deepEqual(
      (yield* pull).map((stored) => stored.sequence),
      [runSequence],
    );
    // Closing a viewer must leave the worker subscribed to the same thread.
    yield* sink
      .stream({ threadId: thread.id, afterSequence: createdSequence, bounded: true })
      .pipe(Stream.runHead);
    yield* sink.write({
      events: Array.from({ length: LIVE_STREAM_MAX_ITEMS + 1 }, (_, index) => ({
        id: EventId.make(`event:filtered-worker:output:${index}`),
        type: "thread.metadata-updated" as const,
        threadId: thread.id,
        occurredAt: now,
        payload: { ...thread, title: `Output ${index}` },
      })),
    });
    const live = yield* sink.write({
      events: [
        runUpdatedEvent("event:filtered-worker:live:1", { ...run, status: "interrupted" }, now),
        runUpdatedEvent(
          "event:filtered-worker:other-live",
          { ...otherRun, status: "interrupted" },
          now,
        ),
        runUpdatedEvent("event:filtered-worker:live:2", { ...run, status: "failed" }, now),
      ],
    });
    assert.deepEqual(
      (yield* pull).map((stored) => stored.sequence),
      [live[0]!.sequence, live[2]!.sequence],
    );
  });

const paginateCatchUp = () =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:foundation-large-catch-up");
    const thread = makeThread(threadId, now);
    const eventCount = 1_005;
    const events: Array<OrchestrationV2DomainEvent> = [
      threadCreatedEvent({ id: "event:foundation-catch-up:0", thread, now }),
      ...Array.from({ length: eventCount - 1 }, (_, index) => ({
        id: EventId.make(`event:foundation-catch-up:${index + 1}`),
        type: "thread.metadata-updated" as const,
        threadId,
        providerInstanceId,
        occurredAt: now,
        payload: {
          ...thread,
          title: `Catch-up update ${index + 1}`,
        },
      })),
    ];

    yield* eventSink.write({ events });
    const replayed = yield* eventSink.stream({ afterSequence: 0 }).pipe(
      Stream.take(eventCount),
      Stream.runCollect,
      Effect.map((events) => Array.from(events)),
    );

    assert.lengthOf(replayed, eventCount);
    assert.deepEqual(
      replayed.map((stored) => stored.sequence),
      Array.from({ length: eventCount }, (_, index) => index + 1),
    );
  });

const transitionToLive = () =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:foundation-stream-race");
    const thread = makeThread(threadId, now);
    const created = yield* eventSink.write({
      events: [threadCreatedEvent({ id: "event:foundation-stream-race:0", thread, now })],
    });

    let afterSequence = created[0]!.sequence;
    // Fixed-count writes exercise the catch-up/live handoff; each iteration awaits its event rather than polling.
    for (let index = 1; index <= 32; index += 1) {
      const nextEvent = {
        id: EventId.make(`event:foundation-stream-race:${index}`),
        type: "thread.metadata-updated" as const,
        threadId,
        providerInstanceId,
        occurredAt: now,
        payload: { ...thread, title: `Race update ${index}` },
      } satisfies OrchestrationV2DomainEvent;
      const reader = yield* eventSink
        .stream({ threadId, afterSequence })
        .pipe(Stream.runHead, Effect.forkChild);
      yield* Effect.yieldNow;
      const written = yield* eventSink.write({ events: [nextEvent] });
      const received = yield* Fiber.join(reader);
      if (Option.isNone(received)) {
        return yield* Effect.die("The event stream ended before delivering the live event.");
      }
      assert.equal(received.value.sequence, written[0]?.sequence);
      assert.equal(received.value.event.id, nextEvent.id);
      afterSequence = received.value.sequence;
    }
  });

export function registerLiveStreamsTests(it: FoundationTests) {
  it.effect(
    "projects oversized tool bodies once before replay and live RPC retention",
    projectOversizedToolBodies,
  );
  it.effect.each(["high-water", "replay"] as const)(
    "bounds live events while the V2 %s query is blocked",
    boundLiveEvents,
  );
  it.effect(
    "keeps internal streams subscribed while replay is blocked beyond the RPC buffer cap",
    keepInternalSubscription,
  );
  it.effect(
    "filters worker replay and live queues without losing matching events",
    filterWorkerQueues,
  );
  it.effect("paginates catch-up beyond the event-store read limit", paginateCatchUp);
  it.effect(
    "does not lose or duplicate events while transitioning from catch-up to live",
    transitionToLive,
  );
}
