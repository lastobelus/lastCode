import { assert, it } from "@effect/vitest";
import {
  NodeId,
  type ProviderTurnId,
  type ProviderThreadId,
  type ThreadId,
  RuntimeRequestId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ExecutionNode,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as EventSink from "./EventSink.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import {
  layerTest,
  modelSelection,
  CODEX_DRIVER,
  makeIngestorFixture,
} from "./ProviderEventIngestor.testkit.ts";

function makeQuestion({
  threadId,
  providerThreadId,
  providerTurnId,
  now,
  key,
  ordinal,
  responseCapability,
}: {
  threadId: ThreadId;
  providerThreadId: ProviderThreadId;
  providerTurnId: ProviderTurnId;
  now: DateTime.Utc;
  key: string;
  ordinal: number;
  responseCapability: OrchestrationV2RuntimeRequest["responseCapability"];
}) {
  const nodeId = NodeId.make(`${threadId}:${key}`);
  const resolved = key === "answered";
  const approval = key === "approval" || key === "retained-approval";
  const status = resolved ? "completed" : "waiting";
  const completedAt = resolved ? now : null;
  const request: OrchestrationV2RuntimeRequest = {
    id: RuntimeRequestId.make(`${threadId}:${key}`),
    nodeId,
    providerTurnId,
    nativeRequestRef: null,
    kind: approval ? "command" : "user_input",
    status: resolved ? "resolved" : "pending",
    responseCapability,
    createdAt: now,
    resolvedAt: completedAt,
  };
  const node: OrchestrationV2ExecutionNode = {
    id: nodeId,
    threadId,
    runId: null,
    parentNodeId: null,
    rootNodeId: nodeId,
    kind: approval ? "approval_request" : "user_input_request",
    status,
    countsForRun: false,
    providerThreadId,
    providerTurnId: request.providerTurnId,
    nativeItemRef: null,
    runtimeRequestId: request.id,
    checkpointScopeId: null,
    startedAt: now,
    completedAt,
  };
  const item: OrchestrationV2TurnItem = {
    id: TurnItemId.make(`${threadId}:${key}`),
    threadId,
    runId: null,
    nodeId,
    providerThreadId,
    providerTurnId: request.providerTurnId,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status,
    title: "Which option?",
    startedAt: now,
    completedAt,
    updatedAt: now,
    ...(approval
      ? { type: "approval_request", requestId: request.id, requestKind: "command" }
      : {
          type: "user_input_request",
          requestId: request.id,
          questions: [],
          ...(key === "message" ? { responseMode: "message" as const } : {}),
        }),
  };
  return { key, request, node, item };
}

const seedQuestions = Effect.fnUntraced(function* (
  fixture: Effect.Success<typeof makeIngestorFixture>,
  questions: ReadonlyArray<ReturnType<typeof makeQuestion>>,
) {
  const { threadEvent, now, idAllocator, eventSink } = fixture;
  const threadId = threadEvent.threadId;
  const seedEvents: Array<OrchestrationV2DomainEvent> = [threadEvent];
  for (const question of questions) {
    for (const payload of [
      { type: "runtime-request.updated" as const, payload: question.request },
      { type: "node.updated" as const, payload: question.node },
      { type: "turn-item.updated" as const, payload: question.item },
    ]) {
      seedEvents.push({
        id: yield* idAllocator.allocate.event({ threadId }),
        threadId,
        occurredAt: now,
        ...payload,
      });
    }
  }
  yield* eventSink.write({ events: seedEvents });
});

const dismissNativeRequests = (terminal: "interrupted" | "control") =>
  Effect.gen(function* () {
    const fixture = yield* makeIngestorFixture;
    const {
      now,
      eventStore,
      projectionStore,
      ingestor,
      idAllocator,
      threadEvent,
      allocateSession,
    } = fixture;
    const threadId = threadEvent.threadId;
    const providerSessionId = yield* allocateSession;
    const providerThreadId = idAllocator.derive.providerThread({
      driver: CODEX_DRIVER,
      nativeThreadId: `${threadId}:questions`,
    });
    const providerTurnId = idAllocator.derive.providerTurn({
      driver: CODEX_DRIVER,
      nativeTurnId: `${threadId}:questions`,
    });
    const otherTurnId = idAllocator.derive.providerTurn({
      driver: CODEX_DRIVER,
      nativeTurnId: `${threadId}:other-turn`,
    });
    const specs = [
      { key: "native", responseCapability: { type: "live", providerSessionId } },
      {
        key: "unavailable",
        responseCapability: { type: "not_resumable", reason: "Turn ended" },
      },
      { key: "message", responseCapability: { type: "message" } },
      { key: "answered", responseCapability: { type: "live", providerSessionId } },
      { key: "other-turn", responseCapability: { type: "live", providerSessionId } },
      { key: "approval", responseCapability: { type: "live", providerSessionId } },
      { key: "retained", responseCapability: { type: "live", providerSessionId } },
      { key: "retained-approval", responseCapability: { type: "live", providerSessionId } },
    ] as const;
    const fixtures = specs.map((spec, ordinal) =>
      makeQuestion({
        ...spec,
        ordinal,
        threadId,
        providerThreadId,
        now,
        providerTurnId: spec.key === "other-turn" ? otherTurnId : providerTurnId,
      }),
    );
    yield* seedQuestions(fixture, fixtures);
    const retainedRuntimeRequestIds = [
      RuntimeRequestId.make(`${threadId}:retained`),
      RuntimeRequestId.make(`${threadId}:retained-approval`),
    ];
    const input = {
      providerSessionId,
      providerInstanceId: modelSelection.instanceId,
      threadId,
      event:
        terminal === "control"
          ? {
              type: "turn.terminal" as const,
              driver: CODEX_DRIVER,
              providerThreadId,
              providerTurnId,
              runOrdinal: 1,
              status: "completed" as const,
              failure: null,
              threadDisposition: "reusable" as const,
              retainedRuntimeRequestIds,
            }
          : {
              type: "provider_turn.updated" as const,
              driver: CODEX_DRIVER,
              retainedRuntimeRequestIds,
              providerTurn: {
                id: providerTurnId,
                providerThreadId,
                nodeId: NodeId.make(`${threadId}:root`),
                runAttemptId: null,
                nativeTurnRef: null,
                ordinal: 1,
                status: terminal,
                startedAt: now,
                completedAt: now,
              },
            },
    };
    const stored = yield* ingestor.ingestNormalized(input);
    const projection = yield* projectionStore.getThreadProjection(threadId);
    for (const fixture of fixtures) {
      const closed =
        fixture.key === "native" || fixture.key === "unavailable" || fixture.key === "approval";
      const request = projection.runtimeRequests.find((item) => item.id === fixture.request.id)!;
      const node = projection.nodes.find((item) => item.id === fixture.node.id)!;
      const item = projection.turnItems.find((item) => item.id === fixture.item.id)!;
      if (closed) {
        assert.equal(request.status, "cancelled");
        assert.isNotNull(request.resolvedAt);
        assert.equal(node.status, "cancelled");
        assert.isNotNull(node.completedAt);
        assert.equal(item.status, "cancelled");
        assert.isNotNull(item.completedAt);
      } else {
        assert.equal(request.status, fixture.request.status);
        assert.equal(node.status, fixture.node.status);
        assert.equal(item.status, fixture.item.status);
      }
    }
    assert.equal(
      stored.filter((entry) => entry.event.type === "runtime-request.updated").length,
      3,
    );
    const pending = yield* projectionStore.getPendingNativeRequests(threadId, providerTurnId, []);
    assert.deepEqual(
      pending.runtimeRequests.map((request) => request.id).toSorted(),
      retainedRuntimeRequestIds.toSorted(),
    );
    const replayed = yield* eventStore.read({ threadId }).pipe(Stream.runCollect);
    assert.equal(
      replayed.filter(
        (entry) =>
          entry.event.type === "runtime-request.updated" &&
          entry.event.payload.status === "cancelled",
      ).length,
      3,
    );
    const repeated = yield* ingestor.ingestNormalized(input);
    assert.isFalse(repeated.some((entry) => entry.event.type === "runtime-request.updated"));
  });

const preserveConcurrentAnswer = () =>
  Effect.gen(function* () {
    const fixture = yield* makeIngestorFixture;
    const {
      eventSink,
      eventStore,
      projectionStore: projections,
      idAllocator,
      now,
      threadEvent,
      allocateSession,
    } = fixture;
    const threadId = threadEvent.threadId;
    const providerSessionId = yield* allocateSession;
    const providerThreadId = idAllocator.derive.providerThread({
      driver: CODEX_DRIVER,
      nativeThreadId: `${threadId}:race`,
    });
    const providerTurnId = idAllocator.derive.providerTurn({
      driver: CODEX_DRIVER,
      nativeTurnId: `${threadId}:race`,
    });
    const question = makeQuestion({
      threadId,
      providerThreadId,
      providerTurnId,
      now,
      key: "question",
      ordinal: 1,
      responseCapability: { type: "live", providerSessionId },
    });
    const { request, node, item } = question;
    const nodeId = node.id;
    yield* seedQuestions(fixture, [question]);
    const normalized = yield* Deferred.make<void>();
    const releaseTerminalWrite = yield* Deferred.make<void>();
    const gatedSink = EventSink.EventSinkV2.of({
      ...eventSink,
      write: (input) =>
        Deferred.succeed(normalized, undefined).pipe(
          Effect.andThen(Deferred.await(releaseTerminalWrite)),
          Effect.andThen(eventSink.write(input)),
        ),
    });
    const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2.pipe(
      Effect.provide(Layer.fresh(ProviderEventIngestor.layer)),
      Effect.provideService(EventSink.EventSinkV2, gatedSink),
    );
    const terminal = yield* ingestor
      .ingestNormalized({
        providerSessionId,
        providerInstanceId: modelSelection.instanceId,
        threadId,
        event: {
          type: "provider_turn.updated",
          driver: CODEX_DRIVER,
          providerTurn: {
            id: providerTurnId,
            providerThreadId,
            nodeId,
            runAttemptId: null,
            nativeTurnRef: null,
            ordinal: 1,
            status: "completed",
            startedAt: now,
            completedAt: now,
          },
        },
      })
      .pipe(Effect.forkScoped);
    yield* Deferred.await(normalized);
    const answers = { decision: "Use the existing workspace" };
    const responseEvents: Array<OrchestrationV2DomainEvent> = [];
    for (const payload of [
      {
        type: "runtime-request.updated" as const,
        payload: { ...request, status: "resolved" as const, answers, resolvedAt: now },
      },
      {
        type: "node.updated" as const,
        payload: { ...node, status: "completed" as const, completedAt: now },
      },
      {
        type: "turn-item.updated" as const,
        payload: { ...item, status: "completed" as const, completedAt: now },
      },
    ])
      responseEvents.push({
        id: yield* idAllocator.allocate.event({ threadId }),
        threadId,
        occurredAt: now,
        ...payload,
      });
    yield* eventSink.write({ events: responseEvents });
    yield* Deferred.succeed(releaseTerminalWrite, undefined);
    const committedTerminal = yield* Fiber.join(terminal);
    assert.deepEqual(
      committedTerminal.map((stored) => stored.event.type),
      ["provider-turn.updated"],
    );
    const projection = yield* projections.getThreadProjection(threadId);
    const answered = projection.runtimeRequests.find((entry) => entry.id === request.id)!;
    assert.equal(answered.status, "resolved");
    assert.deepEqual(answered.answers, answers);
    assert.equal(projection.nodes.find((entry) => entry.id === nodeId)!.status, "completed");
    assert.equal(projection.turnItems.find((entry) => entry.id === item.id)!.status, "completed");
    const history = yield* eventStore.read({ threadId }).pipe(Stream.runCollect);
    assert.isFalse(
      history.some(
        (stored) =>
          stored.event.type === "runtime-request.updated" &&
          stored.event.payload.status === "cancelled",
      ),
    );
  });

it.layer(layerTest)("ProviderEventIngestorV2", (it) => {
  it.effect.each(["interrupted", "control"] as const)(
    "dismisses only unretained native requests when a provider turn ends with %s",
    dismissNativeRequests,
  );
  it.effect(
    "preserves an answer committed after terminal normalization reads a pending question",
    preserveConcurrentAnswer,
  );
});
