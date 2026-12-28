import { assert, it } from "@effect/vitest";
import { NodeId, RunAttemptId, RunId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import {
  makeProviderEventRoutingState,
  type ProviderEventRouteIdentity,
  routeProviderEvent,
  selectInheritedBackgroundTurnItems,
} from "./RunExecutionService.ts";
import {
  layerTest,
  modelSelection,
  CODEX_DRIVER,
  makeIngestorFixture,
} from "./ProviderEventIngestor.testkit.ts";

const normalizeSuccessfulTerminal = () =>
  Effect.gen(function* () {
    const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const projectId = yield* idAllocator.allocate.project({
      fixtureName: "provider-event-terminal",
    });
    const threadId = yield* idAllocator.allocate.thread({
      fixtureName: "provider-event-terminal",
      projectId,
    });
    const providerSessionId = yield* idAllocator.allocate.providerSession({
      providerInstanceId: modelSelection.instanceId,
      threadId,
    });
    const normalized = yield* ingestor.normalize({
      providerSessionId,
      providerInstanceId: modelSelection.instanceId,
      threadId,
      event: {
        type: "turn.terminal",
        driver: CODEX_DRIVER,
        providerThreadId: idAllocator.derive.providerThread({
          driver: CODEX_DRIVER,
          nativeThreadId: "native-thread",
        }),
        providerTurnId: idAllocator.derive.providerTurn({
          driver: CODEX_DRIVER,
          nativeTurnId: "native-turn",
        }),
        runOrdinal: 1,
        status: "completed",
        failure: null,
        threadDisposition: "reusable",
      },
    });

    assert.deepEqual(normalized, []);
  });

const seedBackgroundCommand = Effect.fnUntraced(function* (
  scenario: "inherited" | "completed",
  title: string,
  priorStatus: "interrupted" | "completed",
) {
  const fixture = yield* makeIngestorFixture;
  const { now, eventSink, ingestor, idAllocator, threadEvent, allocateSession } = fixture;
  const priorRunId = RunId.make(`run:provider-event-${scenario}:prior`);
  const currentRunId = RunId.make(`run:provider-event-${scenario}:current`);
  const itemId = TurnItemId.make(`turn-item:provider-event-${scenario}`);
  const providerSessionId = yield* allocateSession;
  const providerThreadId = idAllocator.derive.providerThread({
    driver: CODEX_DRIVER,
    nativeThreadId: `native-thread-${scenario}`,
  });
  const providerTurnId = idAllocator.derive.providerTurn({
    driver: CODEX_DRIVER,
    nativeTurnId: `native-turn-${scenario}`,
  });
  const runningItem = {
    id: itemId,
    threadId: threadEvent.threadId,
    runId: priorRunId,
    nodeId: NodeId.make(`node:provider-event-${scenario}`),
    providerThreadId,
    providerTurnId,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 101,
    status: "running",
    title,
    startedAt: now,
    completedAt: null,
    updatedAt: now,
    type: "command_execution",
    input: "sleep 60",
  } satisfies OrchestrationV2TurnItem;
  const terminalEvent = {
    type: "turn_item.updated",
    driver: CODEX_DRIVER,
    turnItem: {
      ...runningItem,
      status: "completed" as const,
      completedAt: now,
      updatedAt: now,
    },
  } as const;

  yield* eventSink.write({ events: [threadEvent] });
  yield* ingestor.ingestNormalized({
    providerSessionId,
    providerInstanceId: modelSelection.instanceId,
    threadId: threadEvent.threadId,
    runId: priorRunId,
    event: { type: "turn_item.updated", driver: CODEX_DRIVER, turnItem: runningItem },
  });

  const inheritedBackgroundTurnItems = selectInheritedBackgroundTurnItems({
    threadId: threadEvent.threadId,
    currentProviderThreadId: providerThreadId,
    currentRunOrdinal: 2,
    runs: [
      {
        id: priorRunId,
        threadId: threadEvent.threadId,
        ordinal: 1,
        status: priorStatus,
      } as OrchestrationV2Run,
      {
        id: currentRunId,
        threadId: threadEvent.threadId,
        ordinal: 2,
        status: "running",
      } as OrchestrationV2Run,
    ],
    turnItems: [runningItem],
  });
  return {
    ...fixture,
    priorRunId,
    currentRunId,
    itemId,
    providerSessionId,
    providerThreadId,
    providerTurnId,
    terminalEvent,
    inheritedBackgroundTurnItems,
  };
});

const routeInheritedTerminal = () =>
  Effect.gen(function* () {
    const {
      projectionStore,
      ingestor,
      threadEvent,
      priorRunId,
      currentRunId,
      itemId,
      providerSessionId,
      providerThreadId,
      terminalEvent,
      inheritedBackgroundTurnItems,
    } = yield* seedBackgroundCommand("inherited", "Inherited background command", "interrupted");
    const identity: ProviderEventRouteIdentity = {
      threadId: threadEvent.threadId,
      runId: currentRunId,
      attemptId: RunAttemptId.make("attempt:provider-event-inherited:current"),
      providerThreadId,
    };
    const routeState = makeProviderEventRoutingState({
      identity,
      inheritedBackgroundTurnItems,
      providerTurnId: null,
    });
    const [accepted] = routeProviderEvent(terminalEvent, identity, routeState);
    assert.isTrue(accepted);

    const stored = yield* ingestor.ingestNormalized({
      providerSessionId,
      providerInstanceId: modelSelection.instanceId,
      threadId: threadEvent.threadId,
      runId: currentRunId,
      event: terminalEvent,
    });
    const projection = yield* projectionStore.getThreadProjection(threadEvent.threadId);
    const persisted = projection.turnItems.find((item) => item.id === itemId);

    assert.equal(stored.length, 1);
    assert.equal(stored[0]?.event.type, "turn-item.updated");
    assert.equal(persisted?.runId, priorRunId);
    assert.equal(persisted?.threadId, threadEvent.threadId);
    assert.equal(persisted?.status, "completed");
  });

const routeLateTerminal = () =>
  Effect.gen(function* () {
    const {
      eventStore,
      ingestor,
      threadEvent,
      priorRunId,
      currentRunId,
      itemId,
      providerSessionId,
      providerThreadId,
      providerTurnId,
      terminalEvent,
      inheritedBackgroundTurnItems,
    } = yield* seedBackgroundCommand("completed", "Completed run background command", "completed");
    const priorIdentity: ProviderEventRouteIdentity = {
      threadId: threadEvent.threadId,
      runId: priorRunId,
      attemptId: RunAttemptId.make("attempt:provider-event-completed:prior"),
      providerThreadId,
    };
    const currentIdentity: ProviderEventRouteIdentity = {
      threadId: threadEvent.threadId,
      runId: currentRunId,
      attemptId: RunAttemptId.make("attempt:provider-event-completed:current"),
      providerThreadId,
    };
    const routers = [
      {
        identity: priorIdentity,
        state: makeProviderEventRoutingState({
          identity: priorIdentity,
          providerTurnId: providerTurnId,
        }),
      },
      {
        identity: currentIdentity,
        state: makeProviderEventRoutingState({
          identity: currentIdentity,
          inheritedBackgroundTurnItems,
          providerTurnId: null,
        }),
      },
    ];
    const acceptedRouters = routers.filter(
      ({ identity, state }) => routeProviderEvent(terminalEvent, identity, state)[0],
    );

    yield* Effect.forEach(
      acceptedRouters,
      ({ identity }) =>
        ingestor.ingestNormalized({
          providerSessionId,
          providerInstanceId: modelSelection.instanceId,
          threadId: threadEvent.threadId,
          runId: identity.runId,
          event: terminalEvent,
        }),
      { concurrency: 1 },
    );

    const storedEvents = yield* eventStore
      .read({ threadId: threadEvent.threadId })
      .pipe(Stream.runCollect);
    const storedTerminals = Array.from(storedEvents).filter(
      (stored) =>
        stored.event.type === "turn-item.updated" &&
        stored.event.payload.id === itemId &&
        stored.event.payload.status === "completed",
    );

    assert.equal(storedTerminals.length, 1);
    assert.equal(acceptedRouters.length, 1);
    assert.equal(acceptedRouters[0]?.identity.runId, priorRunId);
  });

const projectFailedTerminal = () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const retryStartedAt = DateTime.makeUnsafe(DateTime.toEpochMillis(now) - 5_000);
    const { eventSink, projectionStore, ingestor, idAllocator, threadEvent, allocateSession } =
      yield* makeIngestorFixture;
    const providerSessionId = yield* allocateSession;
    const providerThreadId = idAllocator.derive.providerThread({
      driver: CODEX_DRIVER,
      nativeThreadId: "native-thread-failed",
    });
    const providerTurnId = idAllocator.derive.providerTurn({
      driver: CODEX_DRIVER,
      nativeTurnId: "native-turn-failed",
    });

    yield* eventSink.write({ events: [threadEvent] });
    const stored = yield* ingestor.ingestNormalized({
      providerSessionId,
      providerInstanceId: modelSelection.instanceId,
      threadId: threadEvent.threadId,
      event: {
        type: "turn.terminal",
        driver: CODEX_DRIVER,
        providerThreadId,
        providerTurnId,
        runOrdinal: 1,
        failureItemOrdinal: 102,
        status: "failed",
        failure: makeProviderFailure({
          message: "Invalid reasoning effort.",
          code: "invalid_request",
          class: "validation_error",
        }),
        retry: {
          attempt: 3,
          maxAttempts: 3,
          retryDelayMs: 2_000,
        },
        retryStartedAt,
        threadDisposition: "reusable",
      },
    });

    const projection = yield* projectionStore.getThreadProjection(threadEvent.threadId);
    const errorItems = projection.visibleTurnItems.filter(
      (candidate) => candidate.item.type === "error",
    );

    assert.equal(stored.length, 1);
    assert.equal(stored[0]?.event.type, "turn-item.updated");
    assert.equal(errorItems.length, 1);
    const errorItem = errorItems[0]?.item;
    assert.equal(errorItem?.type, "error");
    if (errorItem?.type !== "error") return;
    assert.equal(errorItem.failure.message, "Invalid reasoning effort.");
    assert.equal(errorItem.failure.code, "invalid_request");
    assert.deepEqual(errorItem.retry, {
      attempt: 3,
      maxAttempts: 3,
      retryDelayMs: 2_000,
    });
    const errorStartedAt = errorItem.startedAt;
    assert.ok(errorStartedAt);
    assert.equal(DateTime.toEpochMillis(errorStartedAt), DateTime.toEpochMillis(retryStartedAt));
    assert.equal(errorItem.providerThreadId, providerThreadId);
    assert.equal(errorItem.providerTurnId, providerTurnId);
  });

it.layer(layerTest)("ProviderEventIngestorV2", (it) => {
  it.effect(
    "treats successful provider terminal markers as non-persisted orchestration control signals",
    normalizeSuccessfulTerminal,
  );
  it.effect(
    "persists an interrupted run's inherited terminal through the live run router",
    routeInheritedTerminal,
  );
  it.effect("persists a completed run's late background terminal exactly once", routeLateTerminal);
  it.effect(
    "persists a failed provider terminal as one expected error item",
    projectFailedTerminal,
  );
});
