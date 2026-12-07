import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  MessageId,
  type OrchestrationV2DomainEvent,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  NodeId,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderThread,
  ProviderInstanceId,
  ProviderSessionId,
  RunId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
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

    // A wake can be admitted before the session's adapter has registered its turn.
    const current = {
      ...providerThread,
      status: "active" as const,
      firstRunOrdinal: 1,
      lastRunOrdinal: 2,
      pendingBackgroundTasks: [
        { taskId: "stopped", kind: "command" as const, awaited: true as const },
      ],
      owedBackgroundResults: [{ taskId: "command", originRunId: RunId.make("run:origin") }],
    };
    const input = {
      providerSessionId,
      providerInstanceId: modelSelection.instanceId,
      threadId: threadEvent.threadId,
    };
    yield* ingestor.ingestNormalized({
      ...input,
      event: { type: "provider_thread.updated", driver: CODEX_DRIVER, providerThread: current },
    });
    const clearedRoster = {
      type: "provider_thread.updated" as const,
      driver: CODEX_DRIVER,
      sessionScoped: true,
      backgroundRosterOnly: true as const,
      providerThread: {
        ...providerThread,
        lastRunOrdinal: 1,
        pendingBackgroundTasks: [],
        owedBackgroundResults: [],
      },
    };
    const cleared = yield* ingestor.ingestNormalized({
      ...input,
      event: clearedRoster,
    });
    assert.lengthOf(cleared, 1);
    const [saved] = (yield* projectionStore.getThreadProjection(threadEvent.threadId))
      .providerThreads;
    assert.equal(saved?.lastRunOrdinal, 2);
    assert.equal(saved?.status, "active");
    assert.deepEqual(saved?.pendingBackgroundTasks, []);
    assert.deepEqual(saved?.owedBackgroundResults, []);

    const replacedSession = ProviderSessionId.make("provider-session:replaced");
    const discarded = yield* ingestor.ingestNormalized({
      ...input,
      providerSessionId: replacedSession,
      event: {
        ...clearedRoster,
        providerThread: { ...current, providerSessionId: replacedSession },
      },
    });
    assert.isEmpty(discarded);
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
  it.effect("skips a node update only when it matches the stored node", skipUnchangedNode);
  it.effect("rolls back runs a provider rewound off its active branch", rollBackRewoundRuns);
  it.effect(
    "applies an agent's mode change without undoing newer thread settings",
    applyAgentModeChange,
  );
});
