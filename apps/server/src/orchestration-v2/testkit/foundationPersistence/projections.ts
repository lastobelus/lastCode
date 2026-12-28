import { assert } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  CommandId,
  ContextTransferId,
  EventId,
  MessageId,
  NodeId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import { CodexProviderCapabilities } from "../../Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../../CommandReceiptStore.ts";
import * as EffectOutbox from "../../EffectOutbox.ts";
import * as EventSink from "../../EventSink.ts";
import * as EventStore from "../../EventStore.ts";
import * as ProjectionMaintenance from "../../ProjectionMaintenance.ts";
import * as ProjectionReplay from "../../../../testkit/ProjectionReplay.ts";
import * as ProjectionStore from "../../ProjectionStore.ts";
import {
  type FoundationTests,
  providerInstanceId,
  providerDriver,
  modelSelection,
  makeThread,
  threadCreatedEvent,
} from "./fixtures.ts";

const replaySharedSessions = () =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
    const maintenance = yield* ProjectionReplay.ProjectionReplay;
    const now = yield* DateTime.now;
    const firstThreadId = ThreadId.make("thread:foundation-shared-session:first");
    const secondThreadId = ThreadId.make("thread:foundation-shared-session:second");
    const providerSessionId = ProviderSessionId.make("provider-session:foundation:shared");
    const firstSession = {
      id: providerSessionId,
      driver: providerDriver,
      providerInstanceId,
      status: "ready" as const,
      cwd: "/workspace/first",
      model: modelSelection.model,
      capabilities: CodexProviderCapabilities,
      createdAt: now,
      updatedAt: now,
      lastError: null,
    };
    const secondSession = { ...firstSession, cwd: "/workspace/second" };

    yield* eventSink.write({
      events: [
        threadCreatedEvent({
          id: "event:foundation-shared-session:first-thread",
          thread: makeThread(firstThreadId, now),
          now,
        }),
        {
          id: EventId.make("event:foundation-shared-session:first-attachment"),
          type: "provider-session.attached",
          threadId: firstThreadId,
          driver: providerDriver,
          providerInstanceId,
          occurredAt: now,
          payload: firstSession,
        },
        threadCreatedEvent({
          id: "event:foundation-shared-session:second-thread",
          thread: makeThread(secondThreadId, now),
          now,
        }),
        {
          id: EventId.make("event:foundation-shared-session:second-attachment"),
          type: "provider-session.attached",
          threadId: secondThreadId,
          driver: providerDriver,
          providerInstanceId,
          occurredAt: now,
          payload: secondSession,
        },
      ],
    });

    assert.equal(
      (yield* projectionStore.getThreadProjection(firstThreadId)).providerSessions[0]?.cwd,
      secondSession.cwd,
    );
    assert.isTrue((yield* maintenance.verify).valid);
    assert.isTrue((yield* maintenance.rebuild).valid);
  });

const seedCompactionHistory = Effect.fnUntraced(function* (now: DateTime.Utc) {
  const eventSink = yield* EventSink.EventSinkV2;
  const threadId = ThreadId.make("thread:foundation-compact");
  const thread = makeThread(threadId, now);
  const messageId = MessageId.make("message:foundation-compact");
  const threadStateEvent = (
    suffix: string,
    type: "thread.visited" | "thread.metadata-updated" | "thread.tags-updated",
  ): OrchestrationV2DomainEvent => ({
    id: EventId.make(`event:foundation-compact:${suffix}`),
    type,
    threadId,
    providerInstanceId,
    occurredAt: now,
    payload: { ...thread, lastVisitedAt: now },
  });
  const messageEvent = (suffix: string, text: string): OrchestrationV2DomainEvent => ({
    id: EventId.make(`event:foundation-compact:${suffix}`),
    type: "message.updated",
    threadId,
    occurredAt: now,
    payload: {
      createdBy: "user",
      creationSource: "web",
      id: messageId,
      threadId,
      runId: null,
      nodeId: null,
      role: "user",
      text,
      attachments: [],
      streaming: false,
      createdAt: now,
      updatedAt: now,
    },
  });
  const nodeId = NodeId.make("node:foundation-compact");
  const nodeEvent = (
    suffix: string,
    status: "running" | "completed",
  ): OrchestrationV2DomainEvent => ({
    id: EventId.make(`event:foundation-compact:${suffix}`),
    type: "node.updated",
    threadId,
    occurredAt: now,
    payload: {
      id: nodeId,
      threadId,
      runId: null,
      parentNodeId: null,
      rootNodeId: nodeId,
      kind: "assistant_message",
      status,
      countsForRun: false,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      runtimeRequestId: null,
      checkpointScopeId: null,
      startedAt: now,
      completedAt: status === "completed" ? now : null,
    },
  });
  const itemEvent = (suffix: string, text: string): OrchestrationV2DomainEvent => ({
    id: EventId.make(`event:foundation-compact:${suffix}`),
    type: "turn-item.updated",
    threadId,
    occurredAt: now,
    payload: {
      id: TurnItemId.make("turn-item:foundation-compact"),
      threadId,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed",
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      type: "assistant_message",
      messageId,
      text,
      streaming: false,
    },
  });

  yield* eventSink.write({
    events: [
      threadCreatedEvent({ id: "event:foundation-compact:create", thread, now }),
      threadStateEvent("meta", "thread.metadata-updated"),
      threadStateEvent("visit-1", "thread.visited"),
      messageEvent("message-1", "streaming"),
      nodeEvent("node-1", "running"),
      itemEvent("item-1", "streaming"),
      itemEvent("item-middle", "still streaming"),
      ...Array.from({ length: 501 }, (_, index) =>
        threadStateEvent(`history-${index}`, "thread.visited"),
      ),
      threadStateEvent("tags-1", "thread.tags-updated"),
      threadStateEvent("visit-2", "thread.visited"),
      messageEvent("message-2", "final"),
      nodeEvent("node-2", "completed"),
      itemEvent("item-2", "final"),
      // Older clients skip tag events, so these must not remove the rename above.
      threadStateEvent("tags-2", "thread.tags-updated"),
    ],
  });
  return threadId;
});

const seedLegacyHistory = Effect.fnUntraced(function* (nowIso: string) {
  const sql = yield* SqlClient.SqlClient;
  const importedV1ThreadId = "thread:foundation-compact-v1-imported";
  const pendingV1ThreadId = "thread:foundation-compact-v1-pending";
  const insertV1Event = (threadIdValue: string, version: number) => sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        )
        VALUES (
          ${`event:v1:${threadIdValue}:${version}`}, 'thread', ${threadIdValue}, ${version},
          'thread.message-appended', ${nowIso}, 'user', '{}', '{}', 1
        )
      `;
  yield* insertV1Event(importedV1ThreadId, 1);
  yield* insertV1Event(importedV1ThreadId, 2);
  yield* insertV1Event(pendingV1ThreadId, 1);
  yield* sql`
        INSERT INTO orchestration_v2_legacy_imports (
          thread_id, source_updated_at, shell_imported_at, transcript_imported_at,
          imported_message_count, last_error
        )
        VALUES
          (${importedV1ThreadId}, ${nowIso}, ${nowIso}, ${nowIso}, 2, NULL),
          (${pendingV1ThreadId}, ${nowIso}, ${nowIso}, NULL, 0, NULL)
        ON CONFLICT(thread_id) DO NOTHING
      `;
  yield* sql`
        INSERT INTO orchestration_command_receipts (
          command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status, command_type
        )
        VALUES
          ('command:foundation-compact:legacy', 'thread', ${importedV1ThreadId}, ${nowIso}, 1, 'accepted', 'legacy'),
          ('command:foundation-compact:pending', 'thread', ${pendingV1ThreadId}, ${nowIso}, 1, 'accepted', 'legacy')
        ON CONFLICT(command_id) DO NOTHING
      `;
  return { importedV1ThreadId, pendingV1ThreadId };
});

const pruneCoveredHistory = () =>
  Effect.gen(function* () {
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const sql = yield* SqlClient.SqlClient;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const threadId = yield* seedCompactionHistory(now);
    const beforeCompaction = yield* projections.getThreadProjection(threadId);

    const nowIso = DateTime.formatIso(now);
    const { importedV1ThreadId, pendingV1ThreadId } = yield* seedLegacyHistory(nowIso);

    // The first pass only marks the head and drops imported legacy rows.
    const marked = yield* maintenance.pruneEventStore();
    yield* TestClock.adjust("1 day");
    const summary = yield* maintenance.pruneEventStore();
    assert.isAtLeast(summary.deletedEventCount, 504);
    assert.equal(marked.deletedReceiptCount + summary.deletedReceiptCount, 1);

    const remaining = yield* sql<{ readonly event_id: string }>`
        SELECT event_id
        FROM orchestration_events
        WHERE aggregate_kind = 'thread'
          AND stream_id = ${threadId}
        ORDER BY sequence ASC
      `;
    assert.deepEqual(
      remaining.map((row) => row.event_id),
      ["event:foundation-compact:create", "event:foundation-compact:tags-2"],
    );

    const remainingV1 = yield* sql<{ readonly stream_id: string }>`
        SELECT stream_id
        FROM orchestration_events
        WHERE application_event_version = 1
          AND stream_id IN (${importedV1ThreadId}, ${pendingV1ThreadId})
      `;
    assert.deepEqual(
      remainingV1.map((row) => row.stream_id),
      [pendingV1ThreadId],
    );

    const remainingReceipts = yield* sql<{ readonly command_id: string }>`
        SELECT command_id
        FROM orchestration_command_receipts
        WHERE command_id IN ('command:foundation-compact:legacy', 'command:foundation-compact:pending')
      `;
    assert.deepEqual(
      remainingReceipts.map((row) => row.command_id),
      ["command:foundation-compact:pending"],
    );

    // A later pass still reaches a kept legacy receipt once its thread is imported.
    yield* sql`
      INSERT INTO orchestration_command_receipts (
        command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status, command_type
      )
      VALUES ('command:foundation-compact:ordinary', 'thread', ${threadId}, ${nowIso}, 1, 'accepted', 'thread.turn.start')
    `;
    yield* sql`
      UPDATE orchestration_v2_legacy_imports SET transcript_imported_at = ${nowIso}
      WHERE thread_id = ${pendingV1ThreadId}
    `;
    const afterImport = yield* maintenance.pruneEventStore();
    assert.equal(afterImport.deletedReceiptCount, 1);

    assert.deepEqual(yield* projections.getThreadProjection(threadId), beforeCompaction);
  });

const seedSubagentRelations = Effect.fnUntraced(function* () {
  const eventSink = yield* EventSink.EventSinkV2;
  const now = yield* DateTime.now;
  const parentThreadId = ThreadId.make("thread:foundation-cross-thread:parent");
  const childThreadId = ThreadId.make("thread:foundation-cross-thread:child");
  const childProviderThreadId = ProviderThreadId.make(
    "provider-thread:foundation-cross-thread:child",
  );
  const subagentId = NodeId.make("subagent:foundation-cross-thread");
  const spawnTransferId = ContextTransferId.make("transfer:foundation-cross-thread:spawn");
  const resultTransferId = ContextTransferId.make("transfer:foundation-cross-thread:result");
  const parentThread = makeThread(parentThreadId, now);
  const childThread = {
    ...makeThread(childThreadId, now),
    createdBy: "agent" as const,
    creationSource: "provider" as const,
    lineage: {
      parentThreadId,
      relationshipToParent: "subagent" as const,
      rootThreadId: parentThreadId,
    },
  };

  yield* eventSink.write({
    events: [
      threadCreatedEvent({
        id: "event:foundation-cross-thread:parent",
        thread: parentThread,
        now,
      }),
      threadCreatedEvent({
        id: "event:foundation-cross-thread:child",
        thread: childThread,
        now,
      }),
      {
        id: EventId.make("event:foundation-cross-thread:subagent"),
        type: "subagent.updated",
        threadId: parentThreadId,
        nodeId: subagentId,
        providerInstanceId,
        occurredAt: now,
        payload: {
          id: subagentId,
          threadId: parentThreadId,
          runId: null,
          parentNodeId: NodeId.make("node:foundation-cross-thread:parent"),
          origin: "app_owned",
          createdBy: "agent",
          driver: providerDriver,
          providerInstanceId,
          providerThreadId: childProviderThreadId,
          childThreadId,
          nativeTaskRef: null,
          prompt: "Inspect the child flow",
          title: "Cross-thread child",
          model: modelSelection.model,
          status: "completed",
          result: "done",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
        },
      },
      {
        id: EventId.make("event:foundation-cross-thread:spawn-transfer"),
        type: "context-transfer.created",
        threadId: childThreadId,
        providerInstanceId,
        occurredAt: now,
        payload: {
          id: spawnTransferId,
          type: "subagent_spawn",
          sourceThreadId: parentThreadId,
          targetThreadId: childThreadId,
          sourcePoint: { threadId: parentThreadId },
          basePoint: null,
          sourceProviderInstanceId: providerInstanceId,
          targetProviderInstanceId: providerInstanceId,
          targetRunId: null,
          status: "consumed",
          resolution: null,
          createdBy: "agent",
          error: null,
          createdAt: now,
          updatedAt: now,
          consumedAt: now,
        },
      },
      {
        id: EventId.make("event:foundation-cross-thread:provider-thread"),
        type: "provider-thread.updated",
        threadId: parentThreadId,
        driver: providerDriver,
        providerInstanceId,
        occurredAt: now,
        payload: {
          id: childProviderThreadId,
          driver: providerDriver,
          providerInstanceId,
          providerSessionId: null,
          appThreadId: childThreadId,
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
      {
        id: EventId.make("event:foundation-cross-thread:result-transfer"),
        type: "context-transfer.created",
        threadId: parentThreadId,
        providerInstanceId,
        occurredAt: now,
        payload: {
          id: resultTransferId,
          type: "subagent_result",
          sourceThreadId: childThreadId,
          targetThreadId: parentThreadId,
          sourcePoint: { threadId: childThreadId },
          basePoint: null,
          sourceProviderInstanceId: providerInstanceId,
          targetProviderInstanceId: providerInstanceId,
          targetRunId: null,
          status: "consumed",
          resolution: null,
          createdBy: "system",
          error: null,
          createdAt: now,
          updatedAt: now,
          consumedAt: now,
        },
      },
    ],
  });
  return {
    parentThreadId,
    childThreadId,
    childProviderThreadId,
    spawnTransferId,
    resultTransferId,
  };
});

const rebuildSubagentRelations = () =>
  Effect.gen(function* () {
    const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
    const maintenance = yield* ProjectionReplay.ProjectionReplay;
    const sql = yield* SqlClient.SqlClient;
    const {
      parentThreadId,
      childThreadId,
      childProviderThreadId,
      spawnTransferId,
      resultTransferId,
    } = yield* seedSubagentRelations();

    const assertCrossThreadProjection = Effect.gen(function* () {
      const parent = yield* projectionStore.getThreadProjection(parentThreadId);
      const child = yield* projectionStore.getThreadProjection(childThreadId);
      const expectedTransferIds = [spawnTransferId, resultTransferId].toSorted();
      assert.deepEqual(
        parent.contextTransfers.map((transfer) => transfer.id).toSorted(),
        expectedTransferIds,
      );
      assert.deepEqual(
        child.contextTransfers.map((transfer) => transfer.id).toSorted(),
        expectedTransferIds,
      );
      assert.deepEqual(
        parent.providerThreads.map((providerThread) => providerThread.id),
        [childProviderThreadId],
      );
      assert.equal(child.thread.activeProviderThreadId, childProviderThreadId);
    });

    yield* assertCrossThreadProjection;
    assert.isTrue((yield* maintenance.verify).valid);
    yield* sql`
        UPDATE orchestration_v2_projection_provider_threads SET payload_json = '{}'
        WHERE provider_thread_id = ${childProviderThreadId}
      `;
    assert.deepEqual(
      new Set((yield* maintenance.verify).unreadableThreadIds),
      new Set([parentThreadId, childThreadId]),
    );
    assert.isTrue((yield* maintenance.rebuild).valid);
    yield* assertCrossThreadProjection;
  });

const rollBackFailedProjection = () =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const eventStore = yield* EventStore.EventStoreV2;
    const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const commandId = CommandId.make("command:foundation-atomic-failure");
    const threadId = ThreadId.make("thread:foundation-atomic-failure");
    const scopeId = CheckpointScopeId.make("scope:foundation-atomic-failure");
    const checkpoint = (index: number) => ({
      id: CheckpointId.make(`checkpoint:foundation-atomic-failure:${index}`),
      threadId,
      scopeId,
      runId: null,
      nodeId: NodeId.make("node:foundation-atomic-failure"),
      parentCheckpointId: null,
      ordinalWithinScope: 1,
      appRunOrdinal: null,
      ref: CheckpointRef.make(`checkpoint-ref:foundation-atomic-failure:${index}`),
      status: "ready" as const,
      files: [],
      capturedAt: now,
    });
    const events = [1, 2].map(
      (index) =>
        ({
          id: EventId.make(`event:foundation-atomic-failure:${index}`),
          type: "checkpoint.captured",
          threadId,
          occurredAt: now,
          payload: checkpoint(index),
        }) satisfies OrchestrationV2DomainEvent,
    );

    const exit = yield* Effect.exit(
      eventSink.commitCommand({
        commandId,
        threadId,
        commandType: "checkpoint.atomicity-test",
        acceptedAt: now,
        events,
        effects: [
          {
            id: "effect:foundation-atomic-failure",
            commandId,
            threadId,
            request: {
              type: "provider-turn.start",
              runId: RunId.make("run:foundation-atomic-failure"),
            },
          },
        ],
      }),
    );
    assert.equal(exit._tag, "Failure");
    assert.isTrue(Option.isNone(yield* receipts.getByCommandId(commandId)));
    assert.deepEqual(yield* outbox.listByCommandId(commandId), []);
    assert.deepEqual(
      yield* eventStore.readByCommandId({ commandId }).pipe(
        Stream.runCollect,
        Effect.map((events) => Array.from(events)),
      ),
      [],
    );
    const checkpointRows = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count
        FROM orchestration_v2_projection_checkpoints
        WHERE thread_id = ${threadId}
      `;
    assert.equal(checkpointRows[0]?.count, 0);
  });

function makeCommandReplayRows(
  occurredAt: string,
  threadId: string,
  commandId: CommandId,
  exactPageCommandId: CommandId,
  matchingCount: number,
) {
  const eventRow = (
    ordinal: number,
    input: {
      readonly commandId?: string | null;
      readonly aggregateKind?: "project" | "thread";
      readonly streamId?: string;
      readonly version?: number;
    } = {},
  ) => ({
    event_id: `event:paged-command-replay:${ordinal}`,
    aggregate_kind: input.aggregateKind ?? "thread",
    stream_id: input.streamId ?? threadId,
    stream_version: ordinal,
    event_type: "provider-session.detached",
    occurred_at: occurredAt,
    command_id: input.commandId ?? null,
    causation_event_id: null,
    correlation_id: null,
    actor_kind: "server",
    payload_json: JSON.stringify({
      providerSessionId: `session:paged-command-replay:${ordinal}`,
      detachedAt: occurredAt,
    }),
    metadata_json: "{}",
    application_event_version: input.version ?? 2,
  });

  const rows: Array<ReturnType<typeof eventRow>> = [];
  let ordinal = 0;
  for (let index = 0; index < matchingCount; index += 1) {
    rows.push(eventRow(++ordinal, { commandId }));
    if (index % 2 === 0) {
      rows.push(eventRow(++ordinal, { commandId: "command:unrelated" }));
    }
    if (index % 5 === 0) {
      rows.push(eventRow(++ordinal));
      rows.push(eventRow(++ordinal, { commandId, version: 1 }));
      rows.push(
        eventRow(++ordinal, {
          commandId,
          aggregateKind: "project",
          streamId: `project:paged-command-replay:${index}`,
        }),
      );
    }
  }
  for (let index = 0; index < 500; index += 1) {
    rows.push(eventRow(++ordinal, { commandId: exactPageCommandId }));
  }
  return rows;
}

const recordCommandPageLimits =
  (pageLimits: number[]): Statement.Transformer =>
  (statement) => {
    const [query, params] = statement.compile();
    if (query.includes("FROM orchestration_events") && query.includes("command_id")) {
      const limit = params.at(-1);
      if (typeof limit === "number") {
        pageLimits.push(limit);
      }
    }
    return Effect.succeed(statement);
  };
const seedCommandReplay = Effect.fnUntraced(function* () {
  const sql = yield* SqlClient.SqlClient;
  const now = yield* DateTime.now;
  const occurredAt = DateTime.formatIso(now);
  const commandId = CommandId.make("command:paged-command-replay");
  const exactPageCommandId = CommandId.make("command:paged-command-replay:exact");
  const emptyCommandId = CommandId.make("command:paged-command-replay:empty");
  const threadId = "thread:paged-command-replay";

  const matchingCount = 1_001;
  const rows = makeCommandReplayRows(
    occurredAt,
    threadId,
    commandId,
    exactPageCommandId,
    matchingCount,
  );
  const inserted = yield* Effect.forEach(
    Arr.chunksOf(rows, 400),
    (chunk) =>
      sql<{
        readonly sequence: number;
        readonly command_id: string | null;
        readonly aggregate_kind: string;
        readonly application_event_version: number;
      }>`
            INSERT INTO orchestration_events ${sql.insert(chunk)}
            RETURNING sequence, command_id, aggregate_kind, application_event_version
          `,
    { concurrency: 1 },
  ).pipe(Effect.map((chunks) => chunks.flat()));
  const expectedSequences = inserted
    .filter(
      (row) =>
        row.command_id === commandId &&
        row.aggregate_kind === "thread" &&
        row.application_event_version === 2,
    )
    .map((row) => row.sequence);
  assert.lengthOf(expectedSequences, matchingCount);

  yield* sql`
        INSERT INTO orchestration_command_receipts (
          command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status, command_type
        )
        VALUES (
          ${commandId}, 'thread', ${threadId}, ${occurredAt},
          ${expectedSequences.at(-1)!}, 'accepted', 'thread.create'
        )
      `;
  return { now, threadId, commandId, exactPageCommandId, emptyCommandId, expectedSequences };
});

const replayCommandPages = () =>
  Effect.gen(function* () {
    const eventStore = yield* EventStore.EventStoreV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const { now, threadId, commandId, exactPageCommandId, emptyCommandId, expectedSequences } =
      yield* seedCommandReplay();
    const pageLimits: Array<number> = [];
    const recordReads = recordCommandPageLimits(pageLimits);
    const collectByCommandId = (id: CommandId) =>
      eventStore.readByCommandId({ commandId: id }).pipe(
        Stream.provideService(Statement.CurrentTransformer, recordReads),
        Stream.runCollect,
        Effect.map((events) => Array.from(events)),
      );

    const replayed = yield* collectByCommandId(commandId);
    assert.deepEqual(
      replayed.map((stored) => stored.sequence),
      expectedSequences,
    );
    assert.deepEqual(pageLimits, [500, 500, 500]);

    pageLimits.length = 0;
    const exactPage = yield* collectByCommandId(exactPageCommandId);
    assert.lengthOf(exactPage, 500);
    assert.deepEqual(pageLimits, [500, 500]);

    pageLimits.length = 0;
    const empty = yield* collectByCommandId(emptyCommandId);
    assert.lengthOf(empty, 0);
    assert.deepEqual(pageLimits, [500]);

    pageLimits.length = 0;
    const retried = yield* eventSink
      .commitCommand({
        commandId,
        threadId: ThreadId.make(threadId),
        commandType: "thread.create",
        acceptedAt: now,
        events: [
          threadCreatedEvent({
            id: "event:paged-command-replay:retry",
            thread: makeThread(ThreadId.make(threadId), now),
            now,
          }),
        ],
        effects: [],
      })
      .pipe(Effect.provideService(Statement.CurrentTransformer, recordReads));
    assert.isFalse(retried.committed);
    assert.equal(retried.receipt.resultSequence, expectedSequences.at(-1));
    assert.deepEqual(
      retried.storedEvents.map((stored) => stored.sequence),
      expectedSequences,
    );
    assert.deepEqual(pageLimits, [500, 500, 500]);
  });

export function registerProjectionsTests(it: FoundationTests) {
  it.effect(
    "replays shared provider-session payloads across every bound thread",
    replaySharedSessions,
  );
  it.effect("prunes covered history, imported v1 events, and legacy receipts", pruneCoveredHistory);
  it.effect(
    "verifies and rebuilds projections with cross-thread subagent relations",
    rebuildSubagentRelations,
  );
  it.effect(
    "rolls back events, projections, receipts, and effects after a projection failure",
    rollBackFailedProjection,
  );
  it.effect("replays every command event across bounded persistence pages", replayCommandPages);
}
