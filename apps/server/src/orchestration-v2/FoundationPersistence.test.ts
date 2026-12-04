import type * as NodeWorkerThreads from "node:worker_threads";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CheckpointScopeId,
  CommandId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Queue from "effect/Queue";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Exit from "effect/Exit";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Scheduler from "effect/Scheduler";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import { vi, describe } from "vite-plus/test";
import * as ServerConfig from "../config.ts";
import * as DatabaseStorage from "../persistence/DatabaseStorage.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as ThreadViewers from "./ThreadViewers.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";
import type { WorkerStatement } from "./testkit/foundationPersistence/workerMock.ts";
import { shareWriterAcrossConsumers } from "./testkit/foundationPersistence/sharedWriter.ts";
import { groupShutdownCommits } from "./testkit/foundationPersistence/shutdown.ts";
import { registerLiveStreamsTests } from "./testkit/foundationPersistence/streams.ts";
import { registerProjectionsTests } from "./testkit/foundationPersistence/projections.ts";
import { registerRunGuardsTests } from "./testkit/foundationPersistence/runGuards.ts";
import { registerOutboxTests } from "./testkit/foundationPersistence/outbox.ts";
import { registerSchedulingTests } from "./testkit/foundationPersistence/scheduling.ts";
import { registerWorkerRecoveryTests } from "./testkit/foundationPersistence/workerRecovery.ts";
import { registerReconciliationTests } from "./testkit/foundationPersistence/reconciliation.ts";
import {
  layerDatabase,
  layerApplicationEventsProvided,
  layerEventStoreProvided,
  layerProjectionStoreProvided,
  layerStoresProvided,
  layerEffectOutboxProvided,
  layerCommandReceiptStoreProvided,
  layerTest,
  providerInstanceId,
  providerDriver,
  modelSelection,
  makeThread,
  threadCreatedEvent,
  nodeComparisonEvent,
} from "./testkit/foundationPersistence/fixtures.ts";

const workerStatements = vi.hoisted((): WorkerStatement[] => []);
vi.mock("node:worker_threads", async (importOriginal) => {
  const { recordingWorkerModule } = await import("./testkit/foundationPersistence/workerMock.ts");
  return recordingWorkerModule(await importOriginal<typeof NodeWorkerThreads>(), workerStatements);
});

const seedCompaction = Effect.fnUntraced(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO orchestration_v2_legacy_imports (
    thread_id, source_updated_at, shell_imported_at, transcript_imported_at, imported_message_count
  ) VALUES ('imported', '2026-10-17', '2026-10-17', '2026-10-17', 0)`;
  yield* sql`WITH RECURSIVE history(n) AS (
    SELECT 1 UNION ALL SELECT n + 1 FROM history WHERE n < 151
  ) INSERT INTO orchestration_events (
    event_id, aggregate_kind, stream_id, stream_version, event_type,
    occurred_at, actor_kind, payload_json, metadata_json, application_event_version
  ) SELECT 'event-' || n, 'thread', 'thread', n,
    CASE WHEN n IN (1, 51, 101) THEN 'message.updated' ELSE 'thread.visited' END,
    '2026-10-17', 'server', '{"id":"message"}', '{}', 2 FROM history`;
  // A pass a day ago marked the whole log; projections cover it.
  yield* sql`INSERT INTO orchestration_v2_projection_metadata (
    projection_name, schema_version, last_sequence, updated_at
  ) VALUES
    ('event-log-prune-mark', 2, 151, '1969-12-30T00:00:00.000Z'),
    ('thread-projections', 2, 151, '1969-12-30T00:00:00.000Z')
  ON CONFLICT(projection_name) DO UPDATE SET last_sequence = excluded.last_sequence`;
  yield* sql`WITH RECURSIVE history(n) AS (
    SELECT 1 UNION ALL SELECT n + 1 FROM history WHERE n < 100
  ) INSERT INTO orchestration_command_receipts (
    rowid, command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status, command_type
  ) SELECT n * 2, 'command-' || n, 'thread', 'imported', '2026-10-17', 0, 'accepted', 'legacy' FROM history`;
});

it.effect("discovers on the reader worker and deletes on the writer", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const filename = path.join(yield* fs.makeTempDirectoryScoped(), "fixture.sqlite");
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedCompaction();
      // Establish the reader before recording statements.
      yield* sql`SELECT 1`.pipe(NodeSqliteClient.readOnly);
      workerStatements.length = 0;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const result = yield* maintenance.pruneEventStore();
      assert.equal(result.deletedEventCount, 150);
      assert.equal(result.deletedReceiptCount, 100);
      const writer = workerStatements.filter((statement) => !statement.readOnly);
      // Only the in-transaction check for rows appended during the pass reads on the writer.
      assert.deepEqual(
        writer.filter(({ sql }) => /\bSELECT\b/.test(sql) && !sql.includes("AS prompt_sequence")),
        [],
      );
      assert(workerStatements.some(({ readOnly, sql }) => readOnly && /\bSELECT\b/.test(sql)));
      assert(writer.some(({ sql }) => sql.includes("DELETE FROM orchestration_events")));
      assert(writer.some(({ sql }) => sql.includes("DELETE FROM orchestration_command_receipts")));
    }).pipe(
      Effect.provide(
        ProjectionMaintenance.layer.pipe(
          Layer.provideMerge(SqlitePersistence.layerFromPath(filename)),
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("does not reread receipts an earlier pass found nothing to prune in", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const filename = path.join(yield* fs.makeTempDirectoryScoped(), "fixture.sqlite");
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`WITH RECURSIVE receipts(n) AS (
        SELECT 1 UNION ALL SELECT n + 1 FROM receipts WHERE n < 120
      ) INSERT INTO orchestration_command_receipts (
        command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status, command_type
      ) SELECT 'command-' || n, 'thread', 'thread', '2026-10-17', 0, 'accepted', 'thread.turn.start'
        FROM receipts`;
      yield* sql`SELECT 1`.pipe(NodeSqliteClient.readOnly);
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      yield* maintenance.pruneEventStore();
      workerStatements.length = 0;
      yield* maintenance.pruneEventStore();
      const receiptPages = workerStatements.filter(
        ({ readOnly, sql }) =>
          readOnly && sql.includes("FROM orchestration_command_receipts AS receipt"),
      );
      assert.isAtMost(receiptPages.length, 1);
    }).pipe(
      Effect.provide(
        ProjectionMaintenance.layer.pipe(
          Layer.provideMerge(SqlitePersistence.layerFromPath(filename)),
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("paces scheduled compaction while preserving retention state and fixed scan bounds", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const clock = yield* Clock.Clock;
    yield* seedCompaction();
    const completed = yield* Deferred.make<void>();
    const pauseStarted = yield* Deferred.make<void>();
    let activeNanos = 0n;
    let eventPages = 0;
    const pauses: number[] = [];
    const compactionSpans: Tracer.Span[] = [];
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        if (span.name === "ProjectionMaintenance.pruneEventStore") compactionSpans.push(span);
        const end = span.end.bind(span);
        span.end = (time, exit) => {
          end(time, exit);
          const query = span.attributes.get("db.query.text");
          if (typeof query !== "string" || !query.includes("LIMIT")) return;
          if (query.includes("FROM orchestration_events AS event")) {
            eventPages++;
          } else if (!query.includes("FROM orchestration_command_receipts AS receipt")) return;
          // Model a page exceeding the active budget, without wall-clock sleeps.
          activeNanos += 30_000_000n;
        };
        return span;
      },
    });
    yield* Effect.gen(function* () {
      yield* DatabaseStorage.DatabaseStorage;
      yield* TestClock.adjust("1 minute");
      yield* Effect.raceFirst(Deferred.await(pauseStarted), Deferred.await(completed));
      yield* TestClock.adjust("269 millis");
      assert.equal(eventPages, 1);
      assert.deepEqual(pauses, [270]);
      assert.deepEqual(
        compactionSpans.map((span) => span.status._tag),
        ["Started"],
      );
      // Foreground commits must not extend the compactor's initial scan bounds.
      yield* sql`INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        ) VALUES ('after-start', 'thread', 'thread', 152, 'thread.visited', '2026-10-17', 'server', '{}', '{}', 2)`;
      yield* sql`INSERT INTO orchestration_command_receipts (
          command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status, command_type
        ) VALUES ('after-start', 'thread', 'imported', '2026-10-17', 0, 'accepted', 'legacy')`;
      yield* TestClock.adjust("10 seconds");
      yield* Deferred.await(completed);
    }).pipe(
      Effect.provide(
        DatabaseStorage.layer.pipe(
          Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "compaction-" })),
          Layer.provide(NodeServices.layer),
        ),
      ),
      Effect.withTracer(tracer),
      Effect.provideService(Clock.Clock, {
        ...clock,
        monotonicTimeNanos: Effect.sync(() => activeNanos),
        sleep: (duration) => {
          const millis = Duration.toMillis(duration);
          if (millis < 60_000) {
            pauses.push(millis);
            Deferred.doneUnsafe(pauseStarted, Effect.void);
          } else if (millis === 6 * 60 * 60_000) {
            Deferred.doneUnsafe(completed, Effect.void);
          }
          return clock.sleep(duration);
        },
      }),
    );
    assert.deepEqual(pauses, Array(8).fill(270));
    assert.deepEqual(
      compactionSpans.map((span) => span.status._tag),
      ["Ended"],
    );
    // 151 stopped being the stream head when 152 committed mid-pass; 152 is past the bound.
    assert.deepEqual(yield* sql`SELECT sequence FROM orchestration_events ORDER BY sequence`, [
      { sequence: 152 },
    ]);
    assert.deepEqual(yield* sql`SELECT command_id FROM orchestration_command_receipts`, [
      { command_id: "after-start" },
    ]);
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect(
  "commits an ordered provider batch atomically and publishes only after the outer commit",
  () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const store = yield* EventStore.EventStoreV2;
      const now = yield* DateTime.now;
      const thread = makeThread(ThreadId.make("thread:single-stream-batch"), now);
      yield* sink.write({ events: [threadCreatedEvent({ id: "batch-created", thread, now })] });
      const message = (id: string): OrchestrationV2DomainEvent => ({
        id: EventId.make(id),
        type: "message.updated",
        threadId: thread.id,
        occurredAt: now,
        payload: {
          id: MessageId.make("batch-message"),
          threadId: thread.id,
          runId: null,
          nodeId: null,
          createdBy: "agent",
          creationSource: "provider",
          role: "assistant",
          text: id,
          streaming: true,
          attachments: [],
          createdAt: now,
          updatedAt: now,
        },
      });
      const highWater = yield* sink.latestSequence();
      const callerError = { _tag: "CallerError" } as const;
      assert.strictEqual(
        yield* sink.withProviderBatch(Effect.fail(callerError)).pipe(Effect.flip),
        callerError,
      );
      const failed = yield* sink
        .withProviderBatch(
          Effect.gen(function* () {
            yield* sink.write({ events: [message("batch-duplicate")] });
            yield* sink.write({ events: [message("batch-duplicate")] });
          }),
        )
        .pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(failed));
      assert.equal(yield* sink.latestSequence(), highWater);
      assert.isEmpty((yield* projections.getThreadRecords(thread.id, ["messages"])).messages);

      const firstPublished = yield* Deferred.make<void>();
      const writesApplied = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const live = yield* sink.stream({ afterSequence: highWater }).pipe(
        Stream.tap(() => Deferred.succeed(firstPublished, undefined)),
        Stream.take(2),
        Stream.runCollect,
        Effect.forkScoped({ startImmediately: true }),
      );
      const batch = yield* sink
        .withProviderBatch(
          Effect.gen(function* () {
            yield* sink.write({ events: [message("batch-first")] });
            yield* sink.write({ events: [message("batch-second")] });
            assert.equal(
              (yield* projections.getThreadRecords(thread.id, ["messages"])).messages[0]?.text,
              "batch-second",
            );
            yield* Deferred.succeed(writesApplied, undefined);
            yield* Deferred.await(release);
          }),
        )
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.await(writesApplied);
      yield* TestClock.adjust(0);
      assert.isFalse(yield* Deferred.isDone(firstPublished));
      assert.isUndefined(yield* Effect.sync(() => batch.pollUnsafe()));
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(batch);
      const published = yield* Fiber.join(live);
      assert.deepEqual(
        published.map((stored) => stored.event.id),
        ["batch-first", "batch-second"],
      );
      assert.deepEqual(
        yield* store.read({ afterSequence: highWater }).pipe(Stream.runCollect),
        published,
      );
    }).pipe(Effect.provide(Layer.fresh(layerTest))),
);

it.effect("commits other threads' writes ahead of a thread's queued provider snapshots", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const [busy, independent] = ["busy", "independent"].map((id) =>
      makeThread(ThreadId.make(id), now),
    );
    yield* sink.write({
      events: [busy!, independent!].map((thread) =>
        threadCreatedEvent({ id: `created:${thread.id}`, thread, now }),
      ),
    });
    const highWater = yield* sink.latestSequence();
    const busyNode = nodeComparisonEvent(busy!, now);
    const snapshot = {
      type: "node.updated" as const,
      driver: providerDriver,
      node: busyNode.payload,
    };
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const pulled = yield* Deferred.make<void>();
    let writes = 0;
    let pulls = 0;
    const input = yield* Queue.unbounded<typeof snapshot>();
    const provider = yield* sink
      .consumeProviderEvents(
        Stream.fromQueue(input).pipe(
          Stream.take(3),
          Stream.tap(() => (++pulls === 3 ? Deferred.succeed(pulled, undefined) : Effect.void)),
        ),
        () =>
          Effect.gen(function* () {
            const id = EventId.make(`busy-provider-${++writes}`);
            yield* sink.write({ events: [{ ...busyNode, id }] });
            if (writes > 1) return;
            yield* Deferred.succeed(started, undefined);
            yield* Deferred.await(release);
          }),
        Effect.succeed(false),
        Effect.succeed(true),
      )
      .pipe(Effect.forkScoped({ startImmediately: true }));
    yield* Queue.offer(input, snapshot);
    yield* Deferred.await(started);
    yield* Queue.offerAll(
      input,
      [2, 3].map((n) => ({
        ...snapshot,
        node: { ...busyNode.payload, id: NodeId.make(`node:busy:${n}`) },
      })),
    );
    yield* Deferred.await(pulled);
    yield* TestClock.adjust(0);
    const writeTo = (event: OrchestrationV2DomainEvent, id: string) =>
      sink
        .write({ events: [{ ...event, id: EventId.make(id) }] })
        .pipe(Effect.forkScoped({ startImmediately: true }));
    const sameThread = yield* writeTo(busyNode, "busy-command");
    const otherThread = yield* writeTo(nodeComparisonEvent(independent!, now), "independent");
    const childOfBusy = yield* writeTo(
      {
        id: EventId.make("unused"),
        type: "provider-thread.updated",
        threadId: independent!.id,
        driver: providerDriver,
        providerInstanceId,
        occurredAt: now,
        payload: {
          id: ProviderThreadId.make("provider-thread:busy-child"),
          driver: providerDriver,
          providerInstanceId,
          providerSessionId: null,
          appThreadId: busy!.id,
          ownerNodeId: null,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          status: "idle",
          firstRunOrdinal: 1,
          lastRunOrdinal: 1,
          handoffIds: [],
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
        },
      },
      "busy-child",
    );
    yield* TestClock.adjust(0);
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(provider);
    yield* Fiber.join(sameThread);
    yield* Fiber.join(otherThread);
    yield* Fiber.join(childOfBusy);
    const store = yield* EventStore.EventStoreV2;
    const events = yield* store.read({ afterSequence: highWater }).pipe(Stream.runCollect);
    assert.deepEqual(
      events.map((stored) => stored.event.id),
      [
        "busy-provider-1",
        "independent",
        "busy-provider-2",
        "busy-provider-3",
        "busy-command",
        "busy-child",
      ],
    );
  }).pipe(Effect.scoped, Effect.provide(Layer.fresh(layerTest))),
);

it.effect(
  "reuses node comparisons and writes thread bookkeeping once per provider transaction",
  () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const thread = makeThread(ThreadId.make("node-comparison-cache"), now);
      yield* sink.write({
        events: [threadCreatedEvent({ id: "node-cache-created", thread, now })],
      });
      const event = nodeComparisonEvent(thread, now);
      const statements = { nodeReads: 0, threadTouches: 0, highWaterWrites: 0 };
      const observe: Statement.Transformer = (statement) => {
        const text = statement.compile()[0];
        if (
          text.includes("SELECT payload_json FROM orchestration_v2_projection_nodes WHERE node_id")
        )
          statements.nodeReads++;
        if (text.includes("UPDATE orchestration_v2_projection_threads")) statements.threadTouches++;
        if (text.includes("INSERT INTO orchestration_v2_projection_metadata"))
          statements.highWaterWrites++;
        return Effect.succeed(statement);
      };
      const lastOccurredAt = DateTime.add(now, { minutes: 3 });
      yield* sink
        .withProviderBatch(
          Effect.gen(function* () {
            for (let n = 0; n < 21; n++)
              assert.isFalse(yield* projections.isNodeStored(event.payload));
            assert.equal(statements.nodeReads, 1);
            yield* sink.write({ events: [event] });
            assert.isTrue(yield* projections.isNodeStored(event.payload));
            for (const minutes of [1, 2, 3]) {
              yield* sink.write({
                events: [
                  {
                    ...event,
                    id: EventId.make(`node-cache-touch:${minutes}`),
                    occurredAt: DateTime.add(now, { minutes }),
                  },
                ],
              });
            }
            assert.deepEqual([statements.threadTouches, statements.highWaterWrites], [0, 0]);
          }),
        )
        .pipe(Effect.provideService(Statement.CurrentTransformer, observe));
      assert.deepEqual([statements.threadTouches, statements.highWaterWrites], [1, 1]);
      assert.deepEqual(
        DateTime.toEpochMillis((yield* projections.getThread(thread.id)).updatedAt),
        DateTime.toEpochMillis(lastOccurredAt),
      );
      assert.deepEqual(
        yield* sql`SELECT last_sequence FROM orchestration_v2_projection_metadata
        WHERE projection_name = 'thread-projections'`,
        [{ last_sequence: yield* sink.latestSequence() }],
      );
      const completed = { ...event.payload, status: "completed" as const, completedAt: now };
      yield* sink.write({
        events: [{ ...event, id: EventId.make("node-cache-completed"), payload: completed }],
      });
      yield* sink.withProviderBatch(
        Effect.gen(function* () {
          assert.isFalse(yield* projections.isNodeStored(event.payload));
          assert.isTrue(yield* projections.isNodeStored(completed));
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(Layer.fresh(layerTest))),
);

it.effect.each(
  (["none", "duplicate", "after-write"] as const).flatMap((failure) =>
    [1, 10].map((streams) => ({ failure, streams })),
  ),
)(
  "shares the writer and isolates failure=$failure across $streams independent consumers",
  shareWriterAcrossConsumers,
);

it.effect.each([false, true])("groups shutdown commits with rollback=%s", groupShutdownCommits);

// These groups share one suite-scoped database and test clock.
it.layer(layerTest)("orchestration V2 foundation persistence", (it) => {
  describe("live streams and catch-up", () => registerLiveStreamsTests(it));
  describe("projection replay and maintenance", () => registerProjectionsTests(it));
  describe("command retries and run guards", () => registerRunGuardsTests(it));
  describe("effect cancellation and claims", () => registerOutboxTests(it));
  describe("effect retention and scheduling", () => registerSchedulingTests(it));
  describe("worker leases and process loss", () => registerWorkerRecoveryTests(it));
  describe("stale runs and projection repair", () => registerReconciliationTests(it));
});

it.effect.each(["direct", "provider-batch", "cancel-provider-batch"] as const)(
  "publishes live events in commit order across concurrent writers with %s",
  (mode) =>
    Effect.gen(function* () {
      const firstCommitted = yield* Deferred.make<void>();
      const releaseFirst = yield* Deferred.make<void>();
      const layerPausingOutbox = Layer.effect(
        EffectOutbox.EffectOutboxV2,
        Effect.gen(function* () {
          const delegate = yield* EffectOutbox.EffectOutboxV2;
          return EffectOutbox.EffectOutboxV2.of({
            ...delegate,
            notifyAvailable: (count) =>
              Deferred.succeed(firstCommitted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseFirst)),
                Effect.andThen(delegate.notifyAvailable(count)),
              ),
          });
        }),
      ).pipe(Layer.provide(layerEffectOutboxProvided));
      const layerEventSink = EventSink.layerFromStores.pipe(
        Layer.provide(
          Layer.mergeAll(
            layerStoresProvided,
            layerPausingOutbox,
            layerCommandReceiptStoreProvided,
            ProjectStore.layer.pipe(Layer.provide(layerDatabase)),
            TurnItemPositionStore.layer.pipe(Layer.provide(layerDatabase)),
            ThreadViewers.layer,
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const first = makeThread(ThreadId.make("thread:foundation-publish-order:first"), now);
        const second = makeThread(ThreadId.make("thread:foundation-publish-order:second"), now);
        const published = yield* eventSink
          .stream({ afterSequence: yield* eventSink.latestSequence() })
          .pipe(Stream.take(2), Stream.runCollect, Effect.forkScoped({ startImmediately: true }));

        const firstWrite = yield* eventSink
          .writeWithEffects({
            events: [
              threadCreatedEvent({
                id: "event:foundation-publish-order:first",
                thread: first,
                now,
              }),
            ],
            effects: [
              {
                id: "effect:foundation-publish-order:first",
                commandId: CommandId.make("command:foundation-publish-order:first"),
                threadId: first.id,
                request: { type: "terminal.cleanup" },
              },
            ],
          })
          .pipe(
            (write) => (mode === "direct" ? write : eventSink.withProviderBatch(write)),
            Effect.forkScoped,
          );
        yield* Deferred.await(firstCommitted);
        const secondWrite = yield* eventSink
          .write({
            events: [
              threadCreatedEvent({
                id: "event:foundation-publish-order:second",
                thread: second,
                now,
              }),
            ],
          })
          .pipe(
            Effect.provideService(Scheduler.MaxOpsBeforeYield, Number.POSITIVE_INFINITY),
            Effect.forkScoped,
          );
        yield* Effect.yieldNow;
        const interrupted =
          mode === "cancel-provider-batch"
            ? yield* Fiber.interrupt(firstWrite).pipe(Effect.forkScoped({ startImmediately: true }))
            : undefined;
        yield* Deferred.succeed(releaseFirst, undefined);
        if (interrupted !== undefined) yield* Fiber.join(interrupted);
        else yield* Fiber.join(firstWrite);
        yield* Fiber.join(secondWrite);

        const sequences = Array.from(yield* Fiber.join(published), (stored) => stored.sequence);
        assert.deepEqual(
          sequences,
          [...sequences].sort((left, right) => left - right),
        );
      }).pipe(Effect.provide(layerEventSink));
    }).pipe(Effect.provide(layerDatabase)),
);

it.effect.each(["events", "receipts"] as const)(
  "allows writes while compaction waits for the reader to discover obsolete %s",
  (kind) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "compaction-reader-" });
      const database = SqlitePersistence.layerFromPath(path.join(directory, "statev2.sqlite"));
      const maintenanceLayer = ProjectionMaintenance.layer.pipe(Layer.provideMerge(database));
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
        const now = DateTime.formatIso(yield* DateTime.now);
        yield* sql`
          INSERT INTO orchestration_v2_legacy_imports (
            thread_id, source_updated_at, shell_imported_at, transcript_imported_at,
            imported_message_count, last_error
          ) VALUES ('imported', ${now}, ${now}, ${now}, 1, NULL)
        `;
        for (const threadId of ["imported", "pending"]) {
          if (kind === "events") {
            yield* sql`
              INSERT INTO orchestration_events (
                event_id, aggregate_kind, stream_id, stream_version, event_type,
                occurred_at, actor_kind, payload_json, metadata_json, application_event_version
              ) VALUES (
                ${threadId}, 'thread', ${threadId}, 1, 'thread.message-appended',
                ${now}, 'user', '{}', '{}', 1
              )
            `;
          } else {
            yield* sql`
              INSERT INTO orchestration_command_receipts (
                command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence,
                status, command_type
              ) VALUES (${threadId}, 'thread', ${threadId}, ${now}, 1, 'accepted', 'legacy')
            `;
          }
        }
        yield* sql`CREATE TABLE concurrent_writes (value TEXT)`;
        const readerHeld = yield* Deferred.make<void>();
        const releaseReader = yield* Deferred.make<void>();
        const discoveryStarted = yield* Deferred.make<Tracer.Span>();
        const observeDiscovery: Statement.Transformer = (statement, _sql, _fiber, span) => {
          const [query] = statement.compile();
          const pageQuery =
            kind === "events" ? /^\s*SELECT\s+event\.sequence/ : /^\s*SELECT\s+receipt\.rowid/;
          return pageQuery.test(query)
            ? Deferred.succeed(discoveryStarted, span).pipe(
                Effect.andThen(Deferred.await(readerHeld)),
                Effect.as(statement),
              )
            : Effect.succeed(statement);
        };
        const compacted = yield* Deferred.make<void>();
        const compaction = yield* maintenance.pruneEventStore().pipe(
          Effect.provideService(Statement.CurrentTransformer, observeDiscovery),
          Effect.provideService(Statement.SpanPropagationEnabled, true),
          Effect.tap(() => Deferred.succeed(compacted, undefined)),
          Effect.forkChild,
        );
        const discoverySpan = yield* Deferred.await(discoveryStarted);
        // Let the initial bounds read finish before holding the reader for this page.
        const reader = yield* sql
          .withTransaction(
            Deferred.succeed(readerHeld, undefined).pipe(
              Effect.andThen(Deferred.await(releaseReader)),
            ),
          )
          .pipe(NodeSqliteClient.readOnly, Effect.forkChild);
        yield* Deferred.await(readerHeld);
        yield* sql`INSERT INTO concurrent_writes VALUES ('committed')`;
        assert.isFalse(yield* Deferred.isDone(compacted));
        assert.deepEqual(yield* sql`SELECT value FROM concurrent_writes`, [{ value: "committed" }]);
        if (kind === "events") {
          yield* sql`
            INSERT INTO orchestration_events (
              event_id, aggregate_kind, stream_id, stream_version, event_type,
              occurred_at, actor_kind, payload_json, metadata_json, application_event_version
            ) VALUES (
              'after-bound', 'thread', 'imported', 2, 'thread.message-appended',
              ${now}, 'user', '{}', '{}', 1
            )
          `;
        } else {
          yield* sql`
            INSERT INTO orchestration_command_receipts (
              command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence,
              status, command_type
            ) VALUES ('after-bound', 'thread', 'imported', ${now}, 1, 'accepted', 'legacy')
          `;
        }
        yield* Deferred.succeed(releaseReader, undefined);
        yield* Fiber.join(reader);
        const result = yield* Fiber.join(compaction);
        assert.equal(discoverySpan.attributes.get("db.connection"), "reader");
        assert.equal(result.deletedEventCount, kind === "events" ? 1 : 0);
        assert.equal(result.deletedReceiptCount, kind === "receipts" ? 1 : 0);
        const retained =
          kind === "events"
            ? yield* sql`SELECT event_id AS id FROM orchestration_events ORDER BY sequence`
            : yield* sql`SELECT command_id AS id FROM orchestration_command_receipts ORDER BY rowid`;
        assert.deepEqual(retained, [{ id: "pending" }, { id: "after-bound" }]);
      }).pipe(Effect.provide(maintenanceLayer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("routes projection node lookups to the reader connection", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "projection-reader-" });
    const database = SqlitePersistence.layerFromPath(path.join(directory, "statev2.sqlite"));
    const projectionLayer = ProjectionStore.layer.pipe(
      Layer.provide(NodeCrypto.layerDigest),
      Layer.provideMerge(database),
    );
    yield* Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const nodeId = NodeId.make("node:reader-routing");
      const node = {
        id: nodeId,
        threadId: ThreadId.make("thread:reader-routing"),
        runId: null,
        parentNodeId: null,
        rootNodeId: nodeId,
        kind: "subagent" as const,
        status: "running" as const,
        countsForRun: false,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: null,
      };
      const spans: Array<Tracer.Span> = [];
      const observe: Statement.Transformer = (statement, _sql, _fiber, span) => {
        const [query] = statement.compile();
        if (/orchestration_v2_projection_nodes WHERE node_id/.test(query)) {
          spans.push(span);
        }
        return Effect.succeed(statement);
      };
      yield* Effect.gen(function* () {
        assert.isFalse(yield* projections.isNodeStored(node));
      }).pipe(
        Effect.provideService(Statement.CurrentTransformer, observe),
        Effect.provideService(Statement.SpanPropagationEnabled, true),
      );
      assert.equal(spans.length, 1);
      assert.isTrue(
        spans.every((span) => span.attributes.get("db.connection") === "reader"),
        JSON.stringify(spans.map((span) => span.attributes.get("db.connection"))),
      );
    }).pipe(Effect.provide(projectionLayer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("loads a shell snapshot while the writer connection is occupied", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "shell-reader-" });
    const database = SqlitePersistence.layerFromPath(path.join(directory, "statev2.sqlite"));
    const projectionLayer = ProjectionStore.layer.pipe(
      Layer.provide(NodeCrypto.layerDigest),
      Layer.provideMerge(database),
    );
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const held = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const writer = yield* sql
        .withTransaction(
          sql`SELECT 1`.pipe(
            Effect.andThen(Deferred.succeed(held, undefined)),
            Effect.andThen(Deferred.await(release)),
          ),
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(held);
      const snapshot = yield* projections.getShellSnapshot();
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(writer);
      assert.deepEqual(snapshot.threads, []);
    }).pipe(Effect.provide(projectionLayer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each(
  (["write", "writeIfRunCurrent"] as const).flatMap((caller) =>
    (["cancel transaction", "fail transaction", "cancel publication"] as const).map((scenario) => ({
      caller,
      scenario,
    })),
  ),
)(
  "$caller preserves event consistency and allows later writes after $scenario",
  ({ caller, scenario }) =>
    Effect.gen(function* () {
      const paused = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const committed = scenario === "cancel publication";
      const notifications: Array<number | undefined> = [];
      const pause = Deferred.succeed(paused, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
      );
      const layerPausingOutbox = Layer.effect(
        EffectOutbox.EffectOutboxV2,
        Effect.gen(function* () {
          const delegate = yield* EffectOutbox.EffectOutboxV2;
          return EffectOutbox.EffectOutboxV2.of({
            ...delegate,
            enqueue: (effects) =>
              delegate
                .enqueue(effects)
                .pipe(
                  Effect.andThen(!committed && effects.length > 0 ? pause : Effect.void),
                  Effect.andThen(
                    scenario === "fail transaction" && effects.length > 0
                      ? Effect.die("Injected transaction failure")
                      : Effect.void,
                  ),
                ),
            notifyAvailable: (count) =>
              (committed ? pause : Effect.void).pipe(
                Effect.andThen(delegate.notifyAvailable(count)),
                Effect.tap(() => Effect.sync(() => notifications.push(count))),
              ),
          });
        }),
      ).pipe(Layer.provide(layerEffectOutboxProvided));
      const layerEventSink = EventSink.layerFromStores.pipe(
        Layer.provide(
          Layer.mergeAll(
            layerStoresProvided,
            layerPausingOutbox,
            layerCommandReceiptStoreProvided,
            ProjectStore.layer.pipe(Layer.provide(layerDatabase)),
            TurnItemPositionStore.layer.pipe(Layer.provide(layerDatabase)),
            ThreadViewers.layer,
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const applicationEvents = yield* OrchestrationEventStore.OrchestrationEventStore;
        const now = yield* DateTime.now;
        const metricsProvider = ProviderInstanceId.make(
          `publication-${caller}-${scenario.replaceAll(" ", "-")}`,
        );
        const runId = RunId.make("run:interrupted-publish");
        const activeAttemptId = RunAttemptId.make("attempt:interrupted-publish");
        const first = makeThread(ThreadId.make("thread:interrupted-publish:first"), now);
        const run: OrchestrationV2Run = {
          id: runId,
          threadId: first.id,
          ordinal: 1,
          providerInstanceId: metricsProvider,
          modelSelection: { instanceId: metricsProvider, model: "gpt-5.4" },
          providerThreadId: null,
          userMessageId: MessageId.make("message:interrupted-publish"),
          rootNodeId: null,
          activeAttemptId,
          status: "running",
          requestedAt: now,
          startedAt: now,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        };
        yield* eventSink.write({
          events: [
            threadCreatedEvent({ id: "event:interrupted-publish:thread", thread: first, now }),
            {
              id: EventId.make("event:interrupted-publish:run"),
              type: "run.created",
              threadId: first.id,
              runId,
              occurredAt: now,
              payload: run,
            },
          ],
        });
        const marker = makeThread(ThreadId.make("thread:interrupted-publish:marker"), now);
        const afterSequence = yield* applicationEvents.latestApplicationSequence;
        const published = yield* eventSink.stream({ afterSequence }).pipe(
          Stream.takeUntil((stored) => stored.event.threadId === marker.id),
          Stream.runCollect,
          Effect.forkScoped({ startImmediately: true }),
        );
        const committedEvents = yield* applicationEvents
          .streamApplicationEvents({ afterSequence })
          .pipe(
            Stream.takeUntil((stored) => "event" in stored && stored.event.threadId === marker.id),
            Stream.runCollect,
            Effect.forkScoped({ startImmediately: true }),
          );
        const input = {
          threadId: first.id,
          runId,
          activeAttemptId,
          expectedStatus: "running" as const,
          events: [
            {
              id: EventId.make("event:interrupted-publish:first"),
              type: "run.updated" as const,
              threadId: first.id,
              runId,
              occurredAt: now,
              payload: { ...run, status: "completed" as const, completedAt: now },
            },
          ],
          effects: [
            {
              id: "effect:interrupted-publish:first",
              commandId: CommandId.make("command:interrupted-publish:first"),
              threadId: first.id,
              request: { type: "terminal.cleanup" as const },
            },
          ],
        };
        if (caller === "writeIfRunCurrent") {
          const rejected = yield* eventSink.writeIfRunCurrent({
            ...input,
            activeAttemptId: RunAttemptId.make("attempt:stale-publication"),
          });
          assert.isFalse(rejected.committed);
          assert.deepEqual(rejected.storedEvents, []);
          assert.isTrue(Option.isNone(yield* outbox.get("effect:interrupted-publish:first")));
        }
        const writer = yield* (
          caller === "write"
            ? eventSink.writeWithEffects(input)
            : eventSink.writeIfRunCurrent(input)
        ).pipe(Effect.forkScoped);
        yield* Deferred.await(paused);
        if (scenario !== "fail transaction") writer.interruptUnsafe();
        if (scenario !== "cancel transaction") yield* Deferred.succeed(release, undefined);
        assert.equal((yield* Fiber.await(writer))._tag, "Failure");
        assert.equal(
          (yield* projections.getThreadProjection(first.id)).runs[0]?.status,
          committed ? "completed" : "running",
        );
        assert.equal(
          Option.isSome(yield* outbox.get("effect:interrupted-publish:first")),
          committed,
        );
        assert.deepEqual(notifications, committed ? [1] : []);
        if (committed) yield* outbox.awaitAvailable;
        const outcomes = (yield* Metric.snapshot).filter(
          (snapshot) =>
            snapshot.id === "t3_runs_total" && snapshot.attributes?.provider === metricsProvider,
        );
        assert.equal(
          outcomes.reduce(
            (total, snapshot) =>
              total + (snapshot.type === "Counter" ? Number(snapshot.state.count) : 0),
            0,
          ),
          committed ? 1 : 0,
        );
        yield* eventSink.write({
          events: [
            threadCreatedEvent({ id: "event:interrupted-publish:marker", thread: marker, now }),
          ],
        });
        const live = yield* Fiber.join(published);
        const application = yield* Fiber.join(committedEvents);
        assert.deepEqual(
          Array.from(live, (stored) => stored.event.threadId),
          committed ? [first.id, marker.id] : [marker.id],
        );
        assert.deepEqual(
          Array.from(application, (stored) => stored.sequence),
          Array.from(live, (stored) => stored.sequence),
        );
        assert.deepEqual(
          Array.from(application),
          Array.from(
            yield* applicationEvents
              .readApplicationEvents({
                afterSequence,
                throughSequence: yield* applicationEvents.latestApplicationSequence,
              })
              .pipe(Stream.runCollect),
          ),
        );
      }).pipe(
        Effect.provide(
          Layer.mergeAll(layerEventSink, layerStoresProvided, layerEffectOutboxProvided),
        ),
      );
    }).pipe(Effect.provide(layerDatabase)),
);

it.effect("rolls back a writer cancelled while waiting for committed publication", () =>
  Effect.gen(function* () {
    const firstCommitted = yield* Deferred.make<void>();
    const releaseFirst = yield* Deferred.make<void>();
    const secondPrepared = yield* Deferred.make<void>();
    const layerPausingOutbox = Layer.effect(
      EffectOutbox.EffectOutboxV2,
      Effect.gen(function* () {
        const delegate = yield* EffectOutbox.EffectOutboxV2;
        return EffectOutbox.EffectOutboxV2.of({
          ...delegate,
          enqueue: (effects) =>
            delegate
              .enqueue(effects)
              .pipe(
                Effect.andThen(
                  effects.some((effect) => effect.id === "effect:cancel-lane:second")
                    ? Deferred.succeed(secondPrepared, undefined).pipe(
                        Effect.forkChild({ startImmediately: false }),
                      )
                    : Effect.void,
                ),
              ),
          notifyAvailable: (count) =>
            Deferred.succeed(firstCommitted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseFirst)),
              Effect.andThen(delegate.notifyAvailable(count)),
            ),
        });
      }),
    ).pipe(Layer.provide(layerEffectOutboxProvided));
    const layerEventSink = EventSink.layerFromStores.pipe(
      Layer.provide(
        Layer.mergeAll(
          layerStoresProvided,
          layerPausingOutbox,
          layerCommandReceiptStoreProvided,
          ProjectStore.layer.pipe(Layer.provide(layerDatabase)),
          TurnItemPositionStore.layer.pipe(Layer.provide(layerDatabase)),
          ThreadViewers.layer,
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const now = yield* DateTime.now;
      const first = makeThread(ThreadId.make("thread:cancel-lane:first"), now);
      const second = makeThread(ThreadId.make("thread:cancel-lane:second"), now);
      const marker = makeThread(ThreadId.make("thread:cancel-lane:marker"), now);
      const published = yield* sink.stream({ afterSequence: yield* sink.latestSequence() }).pipe(
        Stream.takeUntil((stored) => stored.event.threadId === marker.id),
        Stream.runCollect,
        Effect.forkScoped({ startImmediately: true }),
      );
      const write = (thread: OrchestrationV2AppThread, key: string) =>
        sink.writeWithEffects({
          events: [threadCreatedEvent({ id: `event:cancel-lane:${key}`, thread, now })],
          effects: [
            {
              id: `effect:cancel-lane:${key}`,
              commandId: CommandId.make(`command:cancel-lane:${key}`),
              threadId: thread.id,
              request: { type: "terminal.cleanup" },
            },
          ],
        });
      const firstWriter = yield* write(first, "first").pipe(Effect.forkScoped);
      yield* Deferred.await(firstCommitted);
      const secondWriter = yield* write(second, "second").pipe(
        // Run from the prepared barrier to the lane wait before resuming this fiber.
        Effect.provideService(Scheduler.MaxOpsBeforeYield, Number.POSITIVE_INFINITY),
        Effect.forkScoped,
      );
      yield* Deferred.await(secondPrepared);
      secondWriter.interruptUnsafe();
      yield* Deferred.succeed(releaseFirst, undefined);
      yield* Fiber.join(firstWriter);
      assert.equal((yield* Fiber.await(secondWriter))._tag, "Failure");
      assert.isNull(yield* projections.getThreadShell(second.id));
      assert.isTrue(Option.isNone(yield* outbox.get("effect:cancel-lane:second")));
      yield* sink.write({
        events: [threadCreatedEvent({ id: "event:cancel-lane:marker", thread: marker, now })],
      });
      assert.deepEqual(
        Array.from(yield* Fiber.join(published), (stored) => stored.event.threadId),
        [first.id, marker.id],
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(layerEventSink, layerStoresProvided, layerEffectOutboxProvided),
      ),
    );
  }).pipe(Effect.provide(layerDatabase)),
);

it.effect.each(["before commit", "after commit"] as const)(
  "preserves project command consistency when cancelled %s",
  (phase) =>
    Effect.gen(function* () {
      const paused = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const committed = phase === "after commit";
      const firstId = ProjectId.make("project:cancel-publication:first");
      const markerId = ProjectId.make("project:cancel-publication:marker");
      const pause = Deferred.succeed(paused, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
      );
      const layerPausedProjects = Layer.effect(
        ProjectStore.ProjectStoreV2,
        Effect.gen(function* () {
          const delegate = yield* ProjectStore.ProjectStoreV2;
          return ProjectStore.ProjectStoreV2.of({
            ...delegate,
            apply: (event) =>
              delegate
                .apply(event)
                .pipe(
                  Effect.andThen(!committed && event.aggregateId === firstId ? pause : Effect.void),
                ),
          });
        }),
      ).pipe(Layer.provide(ProjectStore.layer.pipe(Layer.provide(layerDatabase))));
      const layerPausedEvents = Layer.effect(
        EventStore.EventStoreV2,
        Effect.gen(function* () {
          const delegate = yield* EventStore.EventStoreV2;
          return EventStore.EventStoreV2.of({
            ...delegate,
            publishCommitted: (events) =>
              (committed &&
              events.some((event) => "aggregateId" in event && event.aggregateId === firstId)
                ? pause
                : Effect.void
              ).pipe(Effect.andThen(delegate.publishCommitted(events))),
          });
        }),
      ).pipe(Layer.provide(layerEventStoreProvided));
      const layer = EventSink.layerFromStores.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            layerDatabase,
            layerApplicationEventsProvided,
            layerProjectionStoreProvided,
            layerPausedEvents,
            layerPausedProjects,
            layerEffectOutboxProvided,
            layerCommandReceiptStoreProvided,
            TurnItemPositionStore.layer.pipe(Layer.provide(layerDatabase)),
            ThreadViewers.layer,
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const projects = yield* ProjectStore.ProjectStoreV2;
        const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
        const applicationEvents = yield* OrchestrationEventStore.OrchestrationEventStore;
        const now = yield* DateTime.now;
        const isoNow = DateTime.formatIso(now);
        const command = (projectId: ProjectId) => {
          const commandId = CommandId.make(`command:${projectId}`);
          return {
            commandId,
            projectId,
            commandType: "project.create",
            acceptedAt: now,
            event: {
              eventId: EventId.make(`event:${projectId}`),
              aggregateKind: "project" as const,
              aggregateId: projectId,
              occurredAt: isoNow,
              commandId,
              causationEventId: null,
              correlationId: commandId,
              metadata: {},
              type: "project.created" as const,
              payload: {
                projectId,
                title: projectId,
                workspaceRoot: `/tmp/${projectId}`,
                defaultModelSelection: null,
                scripts: [],
                createdAt: isoNow,
                updatedAt: isoNow,
              },
            },
          };
        };
        const first = command(firstId);
        const published = yield* applicationEvents.streamApplicationEvents().pipe(
          Stream.takeUntil((event) => "aggregateId" in event && event.aggregateId === markerId),
          Stream.runCollect,
          Effect.forkScoped({ startImmediately: true }),
        );
        const writer = yield* sink.commitProjectCommand(first).pipe(Effect.forkScoped);
        yield* Deferred.await(paused);
        writer.interruptUnsafe();
        if (committed) yield* Deferred.succeed(release, undefined);
        assert.equal((yield* Fiber.await(writer))._tag, "Failure");
        assert.equal(Option.isSome(yield* projects.get(firstId)), committed);
        assert.equal(
          Option.isSome(yield* receipts.getProjectByCommandId(first.commandId)),
          committed,
        );
        assert.isTrue((yield* sink.commitProjectCommand(command(markerId))).committed);
        const events = Array.from(yield* Fiber.join(published));
        assert.deepEqual(
          events.map((event) => ("aggregateId" in event ? event.aggregateId : null)),
          committed ? [firstId, markerId] : [markerId],
        );
        assert.deepEqual(
          events,
          Array.from(
            yield* applicationEvents
              .readApplicationEvents({
                afterSequence: 0,
                throughSequence: yield* applicationEvents.latestApplicationSequence,
              })
              .pipe(Stream.runCollect),
          ),
        );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(layerDatabase)),
);

it.effect.each(["cancel transaction", "fail transaction", "cancel publication"] as const)(
  "preserves event consistency and allows later writes after %s",
  (scenario) =>
    Effect.gen(function* () {
      const paused = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const committed = scenario === "cancel publication";
      const pause = Deferred.succeed(paused, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
      );
      const layerPausingOutbox = Layer.effect(
        EffectOutbox.EffectOutboxV2,
        Effect.gen(function* () {
          const delegate = yield* EffectOutbox.EffectOutboxV2;
          return EffectOutbox.EffectOutboxV2.of({
            ...delegate,
            enqueue: (effects) =>
              delegate
                .enqueue(effects)
                .pipe(
                  Effect.andThen(!committed && effects.length > 0 ? pause : Effect.void),
                  Effect.andThen(
                    scenario === "fail transaction" && effects.length > 0
                      ? Effect.die("Injected transaction failure")
                      : Effect.void,
                  ),
                ),
            notifyAvailable: (count) =>
              (committed ? pause : Effect.void).pipe(
                Effect.andThen(delegate.notifyAvailable(count)),
              ),
          });
        }),
      ).pipe(Layer.provide(layerEffectOutboxProvided));
      const layerEventSink = EventSink.layerFromStores.pipe(
        Layer.provide(
          Layer.mergeAll(
            layerStoresProvided,
            layerPausingOutbox,
            layerCommandReceiptStoreProvided,
            ProjectStore.layer.pipe(Layer.provide(layerDatabase)),
            TurnItemPositionStore.layer.pipe(Layer.provide(layerDatabase)),
            ThreadViewers.layer,
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const now = yield* DateTime.now;
        const first = makeThread(ThreadId.make("thread:interrupted-publish:first"), now);
        const marker = makeThread(ThreadId.make("thread:interrupted-publish:marker"), now);
        const published = yield* eventSink
          .stream({ afterSequence: yield* eventSink.latestSequence() })
          .pipe(
            Stream.takeUntil((stored) => stored.event.threadId === marker.id),
            Stream.runCollect,
            Effect.forkScoped({ startImmediately: true }),
          );
        const writer = yield* eventSink
          .writeWithEffects({
            events: [
              threadCreatedEvent({ id: "event:interrupted-publish:first", thread: first, now }),
            ],
            effects: [
              {
                id: "effect:interrupted-publish:first",
                commandId: CommandId.make("command:interrupted-publish:first"),
                threadId: first.id,
                request: { type: "terminal.cleanup" },
              },
            ],
          })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(paused);
        if (scenario !== "fail transaction") writer.interruptUnsafe();
        if (scenario !== "cancel transaction") yield* Deferred.succeed(release, undefined);
        assert.equal((yield* Fiber.await(writer))._tag, "Failure");
        assert.equal(
          (yield* projections.getThreadShell(first.id))?.id ?? null,
          committed ? first.id : null,
        );
        assert.equal(
          Option.isSome(yield* outbox.get("effect:interrupted-publish:first")),
          committed,
        );
        yield* eventSink.write({
          events: [
            threadCreatedEvent({ id: "event:interrupted-publish:marker", thread: marker, now }),
          ],
        });
        assert.deepEqual(
          Array.from(yield* Fiber.join(published), (stored) => stored.event.threadId),
          committed ? [first.id, marker.id] : [marker.id],
        );
      }).pipe(
        Effect.provide(
          Layer.mergeAll(layerEventSink, layerStoresProvided, layerEffectOutboxProvided),
        ),
      );
    }).pipe(Effect.provide(layerDatabase)),
);

it.effect("commits recovery checkpoint effects only with the exact running attempt", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:recovery-effects");
    const runId = RunId.make("run:recovery-effects");
    const attemptId = RunAttemptId.make("attempt:recovery-effects");
    const commandId = CommandId.make("command:recovery-effects");
    const run: OrchestrationV2Run = {
      id: runId,
      threadId,
      ordinal: 1,
      providerInstanceId,
      modelSelection,
      providerThreadId: null,
      userMessageId: MessageId.make("message:recovery-effects"),
      rootNodeId: null,
      activeAttemptId: attemptId,
      status: "running",
      requestedAt: now,
      startedAt: now,
      completedAt: null,
      checkpointId: null,
      contextHandoffId: null,
    };
    yield* sink.write({
      events: [
        threadCreatedEvent({
          id: "event:recovery-effects:thread",
          thread: makeThread(threadId, now),
          now,
        }),
        {
          id: EventId.make("event:recovery-effects:run"),
          type: "run.created",
          threadId,
          runId,
          occurredAt: now,
          payload: run,
        },
      ],
    });
    const input = {
      threadId,
      runId,
      activeAttemptId: attemptId,
      expectedStatus: "running" as const,
      events: [
        {
          id: EventId.make("event:recovery-effects:complete"),
          type: "run.updated" as const,
          threadId,
          runId,
          occurredAt: now,
          payload: { ...run, status: "waiting" as const },
        },
      ],
      effects: [
        {
          id: "effect:recovery-checkpoint",
          commandId,
          threadId,
          request: {
            type: "checkpoint.capture" as const,
            runId,
            scopeId: CheckpointScopeId.make("scope:recovery"),
          },
        },
      ],
    };
    assert.isFalse(
      (yield* sink.writeIfRunCurrent({
        ...input,
        activeAttemptId: RunAttemptId.make("attempt:obsolete"),
      })).committed,
    );
    assert.lengthOf(yield* outbox.listByCommandId(commandId), 0);
    assert.isTrue((yield* sink.writeIfRunCurrent(input)).committed);
    assert.lengthOf(yield* outbox.listByCommandId(commandId), 1);
    assert.isFalse((yield* sink.writeIfRunCurrent(input)).committed);
    assert.lengthOf(yield* outbox.listByCommandId(commandId), 1);
  }).pipe(Effect.provide(Layer.fresh(layerTest))),
);

it.effect("selects unfinished recovery receipts for startup even without live provider work", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:recovery-receipt-candidate");
    const thread = {
      ...makeThread(threadId, now),
      recovery: {
        runId: RunId.make("run:old-recovery"),
        attemptId: RunAttemptId.make("attempt:old-recovery"),
        status: "recovering" as const,
        detail: "Restoring turn",
        updatedAt: now,
      },
    };
    yield* sink.write({
      events: [threadCreatedEvent({ id: "event:recovery-receipt-candidate", thread, now })],
    });
    assert.include(yield* projections.getRecoveryThreadIds("runtime"), threadId);
    yield* sink.write({
      events: [
        {
          id: EventId.make("event:recovery-receipt-failed"),
          type: "thread.metadata-updated",
          threadId,
          occurredAt: now,
          payload: { ...thread, recovery: { ...thread.recovery, status: "failed" } },
        },
      ],
    });
    assert.notInclude(yield* projections.getRecoveryThreadIds("runtime"), threadId);
  }).pipe(Effect.provide(Layer.fresh(layerTest))),
);

it.effect.each([true, false])(
  "guards recovered background rows against completed history and independent work (during finalization: %s)",
  (duringFinalization) =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const key = `recovered-background:${duringFinalization}`;
      const threadId = ThreadId.make(`thread:${key}`);
      const childId = ThreadId.make(`thread:${key}:native-child`);
      const independentChildId = ThreadId.make(`thread:${key}:independent-child`);
      const foreignChildId = ThreadId.make(`thread:${key}:foreign-child`);
      const siblingId = ThreadId.make(`thread:${key}:sibling`);
      const runId = RunId.make(`run:${key}`);
      const attemptId = RunAttemptId.make(`attempt:${key}`);
      const providerThreadId = ProviderThreadId.make(`provider-thread:${key}`);
      const providerSessionId = ProviderSessionId.make(`provider-session:${key}`);
      const foreignProviderThreadId = ProviderThreadId.make(`provider-thread:${key}:foreign`);
      const run: OrchestrationV2Run = {
        id: runId,
        threadId,
        ordinal: 1,
        providerInstanceId,
        modelSelection,
        providerThreadId,
        userMessageId: MessageId.make(`message:${key}`),
        rootNodeId: null,
        activeAttemptId: attemptId,
        status: duringFinalization ? "running" : "completed",
        queuePosition: null,
        requestedAt: now,
        startedAt: now,
        completedAt: duringFinalization ? null : now,
        checkpointId: null,
        contextHandoffId: null,
      };
      const providerThread = {
        id: providerThreadId,
        driver: providerDriver,
        providerInstanceId,
        providerSessionId,
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "idle" as const,
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        pendingBackgroundTasks: [],
        createdAt: now,
        updatedAt: now,
      };
      const nativeChildProvider = {
        ...providerThread,
        id: ProviderThreadId.make(`provider-thread:${key}:native-child`),
        appThreadId: childId,
        firstRunOrdinal: null,
        lastRunOrdinal: null,
        nativeThreadRef: {
          driver: providerDriver,
          nativeId: `native-child:${key}`,
          strength: "strong" as const,
        },
        forkedFrom: { providerThreadId },
      };
      const childRootNode = {
        id: NodeId.make(`node:${key}:native-child-root`),
        threadId: childId,
        runId: null,
        parentNodeId: null,
        rootNodeId: NodeId.make(`node:${key}:native-child-root`),
        kind: "root_turn" as const,
        status: "running" as const,
        countsForRun: false,
        providerThreadId: nativeChildProvider.id,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: null,
      };
      const command = (
        name: string,
        ownerThreadId = threadId,
        ownerRunId: RunId | null = runId,
        ownerProviderThreadId: ProviderThreadId | null = providerThreadId,
      ): OrchestrationV2TurnItem => ({
        id: TurnItemId.make(`item:${key}:${name}`),
        threadId: ownerThreadId,
        runId: ownerRunId,
        nodeId: null,
        providerThreadId: ownerProviderThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        type: "command_execution",
        status: "running",
        title: name,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        input: "work",
        output: "latest saved output",
      });
      const root = command("root");
      const completed = {
        ...command("completed"),
        status: "completed" as const,
        completedAt: now,
      };
      const newer = command("newer", threadId, RunId.make(`run:${key}:newer`));
      const sibling = command("sibling", siblingId);
      const child = {
        ...command("child", childId, null, nativeChildProvider.id),
        nodeId: childRootNode.id,
      };
      const independentChild = command("independent-child", independentChildId, null, null);
      const foreignChild = command("foreign-child", foreignChildId, runId, foreignProviderThreadId);
      const task = (
        childThreadId: ThreadId,
        origin: OrchestrationV2Subagent["origin"] = "provider_native",
      ): OrchestrationV2Subagent => ({
        id: NodeId.make(`node:${key}:${childThreadId}`),
        threadId,
        runId,
        parentNodeId: NodeId.make(`node:${key}:root`),
        origin,
        createdBy: "agent",
        driver: providerDriver,
        providerInstanceId,
        providerThreadId:
          childThreadId === foreignChildId
            ? foreignProviderThreadId
            : childThreadId === childId
              ? nativeChildProvider.id
              : null,
        childThreadId,
        nativeTaskRef: null,
        prompt: "Work",
        title: "Task",
        model: null,
        status: "running",
        result: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      });
      const appOwned = task(ThreadId.make(`thread:${key}:app-owned`), "app_owned");
      const tasks = [task(childId), task(independentChildId), task(foreignChildId), appOwned];
      const items = [root, completed, newer, sibling, child, independentChild, foreignChild];
      const itemEvent = (
        item: OrchestrationV2TurnItem,
        suffix: string,
      ): OrchestrationV2DomainEvent => ({
        id: EventId.make(`event:${key}:${item.id}:${suffix}`),
        type: "turn-item.updated",
        threadId: item.threadId,
        runId: item.runId ?? runId,
        providerInstanceId,
        occurredAt: now,
        payload: item,
      });
      yield* sink.write({
        events: [
          ...[threadId, childId, independentChildId, foreignChildId, siblingId].map((id) =>
            threadCreatedEvent({ id: `event:${key}:${id}`, thread: makeThread(id, now), now }),
          ),
          {
            id: EventId.make(`event:${key}:run`),
            type: "run.created",
            threadId,
            runId,
            occurredAt: now,
            payload: run,
          },
          {
            id: EventId.make(`event:${key}:provider`),
            type: "provider-thread.updated",
            threadId,
            occurredAt: now,
            payload: providerThread,
          },
          {
            id: EventId.make(`event:${key}:foreign-provider`),
            type: "provider-thread.updated",
            threadId: foreignChildId,
            occurredAt: now,
            payload: {
              ...providerThread,
              id: foreignProviderThreadId,
              appThreadId: foreignChildId,
              providerSessionId: ProviderSessionId.make(`provider-session:${key}:foreign`),
            },
          },
          {
            id: EventId.make(`event:${key}:native-child-provider`),
            type: "provider-thread.updated",
            threadId: childId,
            occurredAt: now,
            payload: nativeChildProvider,
          },
          {
            id: EventId.make(`event:${key}:native-child-root`),
            type: "node.updated",
            threadId: childId,
            occurredAt: now,
            payload: childRootNode,
          },
          {
            id: EventId.make(`event:${key}:independent-run`),
            type: "run.created",
            threadId: independentChildId,
            runId: RunId.make(`run:${key}:independent`),
            occurredAt: now,
            payload: {
              ...run,
              id: RunId.make(`run:${key}:independent`),
              threadId: independentChildId,
              status: "running",
            },
          },
          ...tasks.map((payload): OrchestrationV2DomainEvent => ({
            id: EventId.make(`event:${key}:${payload.id}:initial`),
            type: "subagent.updated",
            threadId,
            runId,
            occurredAt: now,
            payload,
          })),
          ...items.map((item) => itemEvent(item, "initial")),
        ],
      });
      // These stale candidates were built before completed/newer saved rows
      // became visible. The transaction must preserve their current history.
      const candidates: OrchestrationV2DomainEvent[] = [
        {
          id: EventId.make(`event:${key}:native-child-root:settle`),
          type: "node.updated",
          threadId: childId,
          occurredAt: now,
          payload: { ...childRootNode, status: "interrupted", completedAt: now },
        },
        ...items.map((item) =>
          itemEvent(
            {
              ...item,
              runId: item.threadId === threadId ? runId : item.runId,
              status: "interrupted",
              completedAt: now,
              output: "stale output",
            } as OrchestrationV2TurnItem,
            "settle",
          ),
        ),
        {
          id: EventId.make(`event:${key}:app-owned:settle`),
          type: "subagent.updated",
          threadId,
          runId,
          occurredAt: now,
          payload: { ...appOwned, status: "interrupted", completedAt: now },
        },
      ];
      const guardRecoveredBackground = {
        threadId,
        runId,
        providerThreadId,
        providerSessionId,
        eventIds: candidates.map((event) => event.id),
      };
      const result = duringFinalization
        ? yield* sink.writeIfRunCurrent({
            threadId,
            runId,
            activeAttemptId: attemptId,
            expectedStatus: "running",
            events: candidates,
            guardRecoveredBackground,
          })
        : yield* sink.writeIfProviderThreadOwner({
            providerThreadId,
            runId,
            activeAttemptId: attemptId,
            expectedLastRunOrdinal: 1,
            events: candidates,
            guardRecoveredBackground,
          });
      assert.isTrue(result.committed);
      assert.equal(
        result.storedEvents.length,
        3,
        "only the exact native root item, native child root, and native child item settle",
      );
      const after = yield* projections.getThreadProjection(threadId);
      assert.equal(after.turnItems.find((item) => item.id === root.id)?.status, "interrupted");
      const savedRoot = after.turnItems.find((item) => item.id === root.id);
      assert.isTrue(
        savedRoot?.type === "command_execution" && savedRoot.output === "latest saved output",
      );
      assert.equal(after.turnItems.find((item) => item.id === completed.id)?.status, "completed");
      assert.equal(after.turnItems.find((item) => item.id === newer.id)?.runId, newer.runId);
      assert.equal(after.subagents.find((row) => row.id === appOwned.id)?.status, "running");
      for (const item of [sibling, independentChild, foreignChild]) {
        assert.equal(
          (yield* projections.getTurnItem({ threadId: item.threadId, itemId: item.id }))?.status,
          "running",
        );
      }
      assert.equal(
        (yield* projections.getTurnItem({ threadId: childId, itemId: child.id }))?.status,
        "interrupted",
      );
      const childAfter = yield* projections.getThreadRecords(childId, ["nodes"]);
      assert.equal(
        childAfter.nodes.find((node) => node.id === childRootNode.id)?.status,
        "interrupted",
      );
      assert.equal(
        childAfter.nodes.find((node) => node.id === childRootNode.id)?.parentNodeId,
        null,
      );
    }).pipe(Effect.provide(Layer.fresh(layerTest))),
);
