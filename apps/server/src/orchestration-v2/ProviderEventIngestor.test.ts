import { assert, describe, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  PlanId,
  RunId,
  TurnItemId,
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
} from "@t3tools/contracts/baseSchemas";
import {
  OrchestrationV2DomainEventJson,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2PlanArtifact,
  type OrchestrationV2TurnItem,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import type * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import {
  layerTest,
  modelSelection,
  CODEX_DRIVER,
  makeIngestorFixture,
} from "./ProviderEventIngestor.testkit.ts";

const projectProviderEvents = () =>
  Effect.gen(function* () {
    const {
      now,
      eventSink,
      eventStore,
      projectionStore,
      ingestor,
      idAllocator,
      threadEvent,
      allocateSession,
    } = yield* makeIngestorFixture;
    const providerSessionId = yield* allocateSession;
    const providerThread: OrchestrationV2ProviderThread = {
      id: idAllocator.derive.providerThread({
        driver: CODEX_DRIVER,
        nativeThreadId: "native-thread",
      }),
      driver: CODEX_DRIVER,
      providerInstanceId: modelSelection.instanceId,
      providerSessionId,
      appThreadId: threadEvent.threadId,
      ownerNodeId: null,
      nativeThreadRef: {
        driver: CODEX_DRIVER,
        nativeId: "native-thread",
        strength: "strong",
      },
      nativeConversationHeadRef: null,
      status: "idle",
      firstRunOrdinal: null,
      lastRunOrdinal: null,
      handoffIds: [],
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
    };

    yield* eventSink.write({ events: [threadEvent] });
    const storedEvents = yield* ingestor.ingestNormalized({
      providerSessionId,
      providerInstanceId: modelSelection.instanceId,
      threadId: threadEvent.threadId,
      event: {
        type: "provider_thread.updated",
        driver: CODEX_DRIVER,
        providerThread,
      },
    });

    const projection = yield* projectionStore.getThreadProjection(threadEvent.threadId);
    const storedDomainEvents = yield* eventStore.read({}).pipe(Stream.runCollect);
    const afterFirstEvent = yield* eventStore
      .read({ afterSequence: 1, threadId: threadEvent.threadId })
      .pipe(Stream.runCollect);
    const latestThreadSequence = yield* eventStore.latestSequence({
      threadId: threadEvent.threadId,
    });

    assert.equal(storedEvents.length, 1);
    assert.equal(storedEvents[0]?.event.type, "provider-thread.updated");
    assert.deepEqual(
      projection.providerThreads.map((thread) => thread.id),
      [providerThread.id],
    );
    assert.deepEqual(
      Array.from(storedDomainEvents).map((stored) => stored.event.type),
      ["thread.created", "provider-thread.updated"],
    );
    assert.deepEqual(
      Array.from(storedDomainEvents).map((stored) => stored.sequence),
      [1, 2],
    );
    assert.deepEqual(
      Array.from(afterFirstEvent).map((stored) => stored.event.type),
      ["provider-thread.updated"],
    );
    assert.equal(latestThreadSequence, 2);
  });

const skipUnchangedNode = () =>
  Effect.gen(function* () {
    const { now, eventSink, projectionStore, ingestor, idAllocator, threadEvent, allocateSession } =
      yield* makeIngestorFixture;
    const threadId = threadEvent.threadId;
    yield* eventSink.write({ events: [threadEvent] });
    const providerSessionId = yield* allocateSession;
    const nodeId = NodeId.make(`${threadId}:approval`);
    const node: OrchestrationV2ExecutionNode = {
      id: nodeId,
      threadId,
      runId: null,
      parentNodeId: null,
      rootNodeId: nodeId,
      kind: "approval_request",
      status: "waiting",
      countsForRun: false,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      runtimeRequestId: null,
      checkpointScopeId: null,
      startedAt: now,
      completedAt: null,
    };
    const ingestNode = (sent: OrchestrationV2ExecutionNode) =>
      ingestor.ingestNormalized({
        providerSessionId,
        providerInstanceId: modelSelection.instanceId,
        threadId,
        event: { type: "node.updated", driver: CODEX_DRIVER, node: sent },
      });

    yield* eventSink.withProviderBatch(
      Effect.gen(function* () {
        assert.lengthOf(yield* ingestNode(node), 1);
        assert.isEmpty(yield* ingestNode({ ...node }));
      }),
    );
    yield* eventSink.write({
      events: [
        {
          id: yield* idAllocator.allocate.event({ threadId }),
          type: "node.updated",
          threadId,
          occurredAt: now,
          payload: { ...node, status: "completed", completedAt: now },
        },
      ],
    });
    assert.lengthOf(yield* ingestNode(node), 1);
    const projection = yield* projectionStore.getThreadProjection(threadId);
    assert.equal(projection.nodes.find((entry) => entry.id === nodeId)?.status, "waiting");
  });

const scopeId = CheckpointScopeId.make("checkpoint-scope:rewound");
const seedRewindRun = Effect.fnUntraced(function* (
  fixture: Effect.Success<typeof makeIngestorFixture>,
  input: {
    readonly ordinal: number;
    readonly providerThreadId: ProviderThreadId;
    readonly status: "completed" | "interrupted" | "running";
    readonly nativeTurnId: string | null;
  },
) {
  const {
    now,
    threadEvent: { threadId },
    idAllocator,
    eventSink,
  } = fixture;
  const runId = RunId.make(`run:rewound:${input.ordinal}`);
  const attemptId = RunAttemptId.make(`attempt:rewound:${input.ordinal}`);
  const nodeId = NodeId.make(`node:rewound:${input.ordinal}`);
  const providerTurnId = ProviderTurnId.make(`provider-turn:rewound:${input.ordinal}`);
  const completedAt = input.status === "running" ? null : now;
  const eventHeader = idAllocator.allocate
    .event({ threadId })
    .pipe(Effect.map((id) => ({ id, threadId, occurredAt: now })));
  const events: Array<OrchestrationV2DomainEvent> = [
    {
      ...(yield* eventHeader),
      type: "run.created",

      payload: {
        id: runId,
        threadId,
        ordinal: input.ordinal,
        providerInstanceId: modelSelection.instanceId,
        modelSelection,
        providerThreadId: input.providerThreadId,
        userMessageId: MessageId.make(`message:rewound:${input.ordinal}`),
        rootNodeId: nodeId,
        activeAttemptId: attemptId,
        status: input.status,
        requestedAt: now,
        startedAt: now,
        completedAt,
        checkpointId: null,
        contextHandoffId: null,
      },
    },
    {
      ...(yield* eventHeader),
      type: "run-attempt.created",

      payload: {
        id: attemptId,
        runId,
        attemptOrdinal: 1,
        rootNodeId: nodeId,
        providerInstanceId: modelSelection.instanceId,
        providerThreadId: input.providerThreadId,
        providerTurnId,
        reason: "initial",
        status: input.status,
        startedAt: now,
        completedAt,
      },
    },
    {
      ...(yield* eventHeader),
      type: "provider-turn.updated",

      payload: {
        id: providerTurnId,
        providerThreadId: input.providerThreadId,
        nodeId,
        runAttemptId: attemptId,
        nativeTurnRef:
          input.nativeTurnId === null
            ? {
                driver: CODEX_DRIVER,
                nativeId: `synthetic:${input.ordinal}`,
                strength: "weak",
              }
            : { driver: CODEX_DRIVER, nativeId: input.nativeTurnId, strength: "strong" },
        ordinal: input.ordinal,
        status: input.status,
        startedAt: now,
        completedAt,
      },
    },
    {
      ...(yield* eventHeader),
      type: "node.updated",

      payload: {
        id: nodeId,
        threadId,
        runId,
        parentNodeId: null,
        rootNodeId: nodeId,
        kind: "root_turn",
        status: input.status,
        countsForRun: true,
        providerThreadId: input.providerThreadId,
        providerTurnId,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: scopeId,
        startedAt: now,
        completedAt,
      },
    },
  ];
  if (input.status === "completed") {
    events.push({
      ...(yield* eventHeader),
      type: "checkpoint.captured" as const,

      payload: {
        id: CheckpointId.make(`checkpoint:rewound:${input.ordinal}`),
        threadId,
        scopeId,
        runId,
        nodeId,
        parentCheckpointId: null,
        ordinalWithinScope: input.ordinal,
        appRunOrdinal: input.ordinal,
        ref: CheckpointRef.make(`refs/t3/checkpoints/rewound/${input.ordinal}`),
        status: "ready" as const,
        files: [],
        capturedAt: now,
      },
    });
  }
  yield* eventSink.write({ events });
  return runId;
});

const rollBackRewoundRuns = () =>
  Effect.gen(function* () {
    const fixture = yield* makeIngestorFixture;
    const { now, eventSink, projectionStore, ingestor, idAllocator, threadEvent, allocateSession } =
      fixture;
    const threadId = threadEvent.threadId;
    const providerSessionId = yield* allocateSession;
    const rewoundThreadId = idAllocator.derive.providerThread({
      driver: CODEX_DRIVER,
      nativeThreadId: "rewound-thread",
    });
    const otherThreadId = idAllocator.derive.providerThread({
      driver: CODEX_DRIVER,
      nativeThreadId: "other-thread",
    });
    yield* eventSink.write({ events: [threadEvent] });
    const otherProviderRun = yield* seedRewindRun(fixture, {
      ordinal: 1,
      providerThreadId: otherThreadId,
      status: "completed",
      nativeTurnId: "other-turn",
    });
    const keptRun = yield* seedRewindRun(fixture, {
      ordinal: 2,
      providerThreadId: rewoundThreadId,
      status: "completed",
      nativeTurnId: "kept-turn",
    });
    const abandonedRun = yield* seedRewindRun(fixture, {
      ordinal: 3,
      providerThreadId: rewoundThreadId,
      status: "completed",
      nativeTurnId: "abandoned-turn",
    });
    const unlocatedRun = yield* seedRewindRun(fixture, {
      ordinal: 4,
      providerThreadId: rewoundThreadId,
      status: "interrupted",
      nativeTurnId: null,
    });
    const rewindingRun = yield* seedRewindRun(fixture, {
      ordinal: 5,
      providerThreadId: rewoundThreadId,
      status: "running",
      nativeTurnId: null,
    });

    yield* ingestor.ingestNormalized({
      providerSessionId,
      providerInstanceId: modelSelection.instanceId,
      threadId,
      runId: rewindingRun,
      event: {
        type: "provider_thread.updated",
        driver: CODEX_DRIVER,
        providerThread: {
          id: rewoundThreadId,
          driver: CODEX_DRIVER,
          providerInstanceId: modelSelection.instanceId,
          providerSessionId,
          appThreadId: threadId,
          ownerNodeId: null,
          nativeThreadRef: {
            driver: CODEX_DRIVER,
            nativeId: "rewound-thread",
            strength: "strong",
          },
          nativeConversationHeadRef: {
            driver: CODEX_DRIVER,
            nativeId: "kept-turn-reply",
            strength: "strong",
          },
          status: "idle",
          firstRunOrdinal: 2,
          lastRunOrdinal: 5,
          handoffIds: [],
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
        },
        retainedNativeTurnIds: ["turn-started-outside-t3", "kept-turn"],
      },
    });

    const projection = yield* projectionStore.getThreadProjection(threadId);
    const runIds = [otherProviderRun, keptRun, abandonedRun, unlocatedRun, rewindingRun];
    assert.deepEqual(
      runIds.map((runId) => projection.runs.find((run) => run.id === runId)?.status),
      ["completed", "completed", "rolled_back", "rolled_back", "running"],
    );
    assert.deepEqual(
      runIds.map((runId) => projection.nodes.find((node) => node.runId === runId)?.status),
      ["completed", "completed", "rolled_back", "rolled_back", "running"],
    );
    assert.deepEqual(
      [otherProviderRun, keptRun, abandonedRun].map(
        (runId) => projection.checkpoints.find((checkpoint) => checkpoint.runId === runId)?.status,
      ),
      ["ready", "ready", "stale"],
    );
    assert.equal(
      projection.providerThreads.find((thread) => thread.id === rewoundThreadId)?.lastRunOrdinal,
      5,
    );
  });

const applyAgentModeChange = () =>
  Effect.gen(function* () {
    const {
      eventSink,
      projectionStore,
      ingestor,
      threadEvent: rootEvent,
      allocateSession,
    } = yield* makeIngestorFixture;
    if (rootEvent.type !== "thread.created") throw new Error("Expected thread fixture");
    // Saved mid-turn: a newer model and effort the reporting turn never saw.
    const saved = {
      ...modelSelection,
      model: "gpt-6.1-sol",
      options: [
        { id: "effort", value: "high" },
        { id: "mode", value: "plan" },
      ],
    };
    yield* eventSink.write({
      events: [{ ...rootEvent, payload: { ...rootEvent.payload, modelSelection: saved } }],
    });
    const providerSessionId = yield* allocateSession;
    const ingest = (instanceId: ProviderInstanceId, from: string) =>
      ingestor.ingestNormalized({
        providerSessionId,
        providerInstanceId: modelSelection.instanceId,
        threadId: rootEvent.threadId,
        event: {
          type: "thread_model_selection.updated",
          driver: CODEX_DRIVER,
          threadId: rootEvent.threadId,
          instanceId,
          changes: [{ id: "mode", from, to: "default" }],
        },
      });
    assert.deepEqual(
      (yield* ingest(modelSelection.instanceId, "plan")).map((stored) => stored.event.type),
      ["thread.model-selection-updated"],
    );
    assert.deepEqual((yield* projectionStore.getThread(rootEvent.threadId)).modelSelection, {
      ...saved,
      options: [
        { id: "effort", value: "high" },
        { id: "mode", value: "default" },
      ],
    });
    assert.deepEqual(yield* ingest(modelSelection.instanceId, "plan"), []);
    assert.deepEqual(yield* ingest(ProviderInstanceId.make("other-instance"), "default"), []);
  });

it.layer(layerTest)("ProviderEventIngestorV2", (it) => {
  it.effect(
    "normalizes provider events through the real event log and projection store",
    projectProviderEvents,
  );
  it.effect("records the run that reported each todo list update", () =>
    Effect.gen(function* () {
      const { eventSink, ingestor, threadEvent, allocateSession } = yield* makeIngestorFixture;
      yield* eventSink.write({ events: [threadEvent] });
      const threadId = threadEvent.threadId;
      const providerSessionId = yield* allocateSession;
      const originRunId = RunId.make("run:ingest-plan:origin");
      const laterRunId = RunId.make("run:ingest-plan:later");
      const plan: OrchestrationV2PlanArtifact = {
        id: PlanId.make("plan:ingest-plan"),
        threadId,
        runId: originRunId,
        nodeId: NodeId.make("node:ingest-plan"),
        status: "active",
        kind: "todo_list",
        steps: [{ id: "1", text: "Count to three", status: "running" }],
      };
      for (const runId of [laterRunId, originRunId]) {
        const [event] = yield* ingestor.normalize({
          providerSessionId,
          providerInstanceId: modelSelection.instanceId,
          threadId,
          runId,
          event: { type: "plan.updated", driver: CODEX_DRIVER, plan },
        });
        assert(event?.type === "plan.updated" && event.payload.kind === "todo_list");
        assert.equal(event.payload.runId, originRunId);
        assert.equal(event.payload.reportedByRunId, runId);
      }
    }),
  );

  it.effect("skips a node update only when it matches the stored node", skipUnchangedNode);
  it.effect("rolls back runs a provider rewound off its active branch", rollBackRewoundRuns);
  it.effect(
    "applies an agent's mode change without undoing newer thread settings",
    applyAgentModeChange,
  );
});

describe("ProviderEventIngestor progress writes", () => {
  it.effect(
    "stores tool nodes, command items and messages exactly as the JSON event codec encodes them",
    () =>
      Effect.gen(function* () {
        const { eventSink, eventStore, ingestor, threadEvent, allocateSession } =
          yield* makeIngestorFixture;
        yield* eventSink.write({ events: [threadEvent] });
        const threadId = threadEvent.threadId;
        const providerSessionId = yield* allocateSession;
        const sql = yield* SqlClient.SqlClient;
        const driver = ProviderDriverKind.make("acp");
        const startedAt = DateTime.makeUnsafe("2026-03-01T10:00:00.123Z");
        const nativeItemRef = { driver, nativeId: "  call-1  ", strength: "strong" as const };
        const node: OrchestrationV2ExecutionNode = {
          id: NodeId.make("node:ingest-tool"),
          threadId,
          runId: null,
          parentNodeId: null,
          rootNodeId: NodeId.make("node:ingest-root"),
          kind: "tool_call",
          status: "running",
          countsForRun: true,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef,
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt,
          completedAt: null,
        };
        const item: OrchestrationV2TurnItem = {
          type: "command_execution",
          id: TurnItemId.make("item:ingest-tool"),
          threadId,
          runId: null,
          nodeId: node.id,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef,
          parentItemId: null,
          ordinal: 4,
          status: "completed",
          title: null,
          toolSource: { key: " shell ", name: "Shell", kind: "integration" },
          input: "ls",
          output: "a\nb",
          exitCode: 0,
          startedAt,
          completedAt: DateTime.makeUnsafe("2026-03-01T10:00:01Z"),
          updatedAt: startedAt,
        };
        const message: OrchestrationV2ConversationMessage = {
          createdBy: "agent",
          creationSource: "provider",
          id: MessageId.make("message:ingest-tool"),
          threadId,
          runId: null,
          nodeId: node.id,
          role: "assistant",
          text: "  partial  ",
          attachments: [],
          streaming: true,
          createdAt: startedAt,
          updatedAt: startedAt,
        };
        // Its notification source encodes to a legacy shape, so it cannot be stringified as decoded.
        const notice: OrchestrationV2ConversationMessage = {
          ...message,
          id: MessageId.make("message:ingest-notice"),
          notification: { source: { kind: "subagent" }, outcome: "completed", summary: "Done" },
        };
        const extraNode = { ...node, extra: "dropped" };
        const ingest = (event: ProviderEventIngestor.ProviderEventIngestInput["event"]) =>
          ingestor.ingestNormalized({
            providerSessionId,
            providerInstanceId: modelSelection.instanceId,
            threadId,
            event,
          });
        const stored = [
          ...(yield* ingest({ type: "node.updated", driver, node: extraNode })),
          ...(yield* ingest({ type: "turn_item.updated", driver, turnItem: item })),
          ...(yield* ingest({ type: "message.updated", driver, message })),
          ...(yield* ingest({ type: "message.updated", driver, message: notice })),
        ];
        assert.deepEqual(yield* ingest({ type: "node.updated", driver, node: extraNode }), []);
        assert.equal(stored.length, 4);
        const encode = Schema.encodeEffect(OrchestrationV2DomainEventJson);
        for (const { event, sequence } of stored) {
          const [row] = yield* sql<{
            readonly event_type: string;
            readonly occurred_at: string;
            readonly payload_json: string;
          }>`SELECT event_type, occurred_at, payload_json FROM orchestration_events WHERE sequence = ${sequence}`;
          const encoded = yield* encode(event);
          assert.deepEqual(row, {
            event_type: encoded.type,
            occurred_at: encoded.occurredAt,
            payload_json: JSON.stringify(encoded.payload),
          });
        }
        const replayed = yield* eventStore
          .read({ threadId, afterSequence: stored[0]!.sequence - 1 })
          .pipe(Stream.runCollect);
        assert.deepEqual(replayed, stored);
      }).pipe(Effect.provide(layerTest)),
  );
});
