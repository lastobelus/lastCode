import * as NodeServices from "@effect/platform-node/NodeServices";
// oxlint-disable t3code/no-mock-soup-in-tests -- The carried races inject reader and write failures at recovery fences the Story API cannot drive.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CheckpointScopeId,
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2CheckpointScope,
  OrchestrationV2DomainEvent,
  OrchestrationV2ExecutionNode,
  OrchestrationV2ProviderThread,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
  OrchestrationV2StoredEvent,
  OrchestrationV2ThreadProjection,
  OrchestrationV2Subagent,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";

import * as Fiber from "effect/Fiber";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Semaphore from "effect/Semaphore";
import * as TestClock from "effect/testing/TestClock";
import * as Layer from "effect/Layer";

import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as ServerSettings from "../serverSettings.ts";
import { ProviderUsageChecks } from "../usage/ProviderUsageChecks.ts";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as CheckpointService from "./CheckpointService.ts";
import * as DelegateLaunches from "./DelegateLaunches.ts";
import type { PendingOrchestrationEffectV2 } from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderCommitBatch from "./ProviderCommitBatch.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";

import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import * as PreviewAgentActivity from "../preview/PreviewAgentActivity.ts";
import * as RunExecutionService from "./RunExecutionService.ts";
import * as RunFinalizationService from "./RunFinalizationService.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ThreadViewers from "./ThreadViewers.ts";
import * as ThreadRecoveryService from "./ThreadRecoveryService.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";

const layerIdAllocator = IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom));

const mockEventSink = (implementation: Partial<EventSink.EventSinkV2["Service"]>) =>
  Layer.mock(EventSink.EventSinkV2)({
    consumeProviderEvents: (source, process, after) =>
      source.pipe(
        Stream.mapEffect((event) => process(event).pipe(Effect.andThen(after))),
        Stream.takeUntil(Boolean),
        Stream.runDrain,
      ),
    ...implementation,
  });

const driver = ProviderDriverKind.make("codex");
const rootAppThread = (id: ThreadId) =>
  ({
    id,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
  }) as OrchestrationV2AppThread;

const layerTurnItemPositionsTest = Layer.mock(TurnItemPositionStore.TurnItemPositionStoreV2)({
  allocate: () => Effect.succeed(1),
});

it.effect("records a provider exhaustion only when the attempt's terminal commits", () =>
  Effect.gen(function* () {
    const resetAt = "2026-11-17T14:00:00.000Z";
    const records: string[] = [];
    const usage = Layer.mock(ProviderUsageChecks)({
      bindRun: () =>
        Effect.succeed(({ resetsAt }) => Effect.sync(() => void records.push(resetsAt))),
    });
    for (const rejected of [true, false]) {
      const result = yield* captureRootRunTermination({
        key: `quota-terminal:${String(rejected)}`,
        shouldFinalizeRun: () => Effect.succeed(true),
        rejectTerminalWrite: rejected,
        events: (ids) =>
          Stream.make({
            ...rootTerminalEvent(ids, "completed"),
            status: "failed",
            failureItemOrdinal: 1,
            failure: makeProviderFailure({
              class: "usage_limit",
              message: "Quota exhausted",
              resetAt,
            }),
          }),
      }).pipe(Effect.provide(usage));
      assert.strictEqual(result.observed.includes("run:failed"), !rejected);
      assert.deepStrictEqual(records, rejected ? [] : [resetAt]);
    }
  }),
);

it.effect("refreshes pull requests only once when startup failure closes its event stream", () =>
  Effect.gen(function* () {
    const ingestionStarted = yield* Deferred.make<void>();
    const deliveries = yield* Ref.make<ReadonlyArray<boolean>>([]);
    const { observed, written } = yield* captureRootRunTermination({
      key: "pull-request-refresh:startup-error",
      onMessageDelivery: (delivered) =>
        Ref.update(deliveries, (previous) => [...previous, delivered]),
      shouldFinalizeRun: () => Effect.succeed(true),
      events: () =>
        Stream.unwrap(Deferred.succeed(ingestionStarted, undefined).pipe(Effect.as(Stream.never))),
      startTurn: (input) =>
        Deferred.await(ingestionStarted).pipe(
          Effect.andThen(
            Effect.fail(
              new ProviderAdapter.ProviderAdapterTurnStartError({
                driver,
                threadId: input.threadId,
                providerThreadId: input.providerThread.id,
                runId: input.runId,
                cause: "provider rejected the turn",
              }),
            ),
          ),
        ),
    });
    assert.equal(observed.filter((item) => item === "pull-requests-refreshed").length, 1);
    assert.equal(observed[0], "run:failed");
    // Native invocation may have accepted the prompt before this error.
    assert.deepEqual(yield* Ref.get(deliveries), []);
    const error = written.find((item) => item.type === "error");
    assert.include(error?.failure.message ?? "", "provider could not start this turn");
  }),
);

it.effect("keeps completed runs completed when pull request refresh fails", () =>
  Effect.gen(function* () {
    const { observed } = yield* captureRootRunTermination({
      key: "pull-request-refresh:refresh-failure",
      shouldFinalizeRun: () => Effect.succeed(true),
      events: (ids) => Stream.make(rootTerminalEvent(ids, "completed")),
      refreshAfterTurn: Effect.die("refresh failed"),
    });
    assert.deepEqual(observed, ["run:completed", "pull-requests-refreshed"]);
  }),
);

function captureRootRunTermination(input: {
  readonly key: string;
  readonly onMessageDelivery?: (delivered: boolean) => Effect.Effect<void>;
  readonly shouldStartProviderTurn?: RunExecutionService.RunExecutionServiceV2StartRootRunInput["shouldStartProviderTurn"];
  readonly normalize?: ProviderEventIngestor.ProviderEventIngestorV2Shape["normalize"];
  readonly shouldFinalizeRun: () => Effect.Effect<boolean, ProjectionStore.ProjectionStoreV2Error>;
  readonly rejectTerminalWrite?: boolean;
  readonly hasUnpairedRunInterruptRequest?: () => Effect.Effect<boolean, never>;
  readonly hasWorkspaceMoved?: () => Effect.Effect<boolean, never>;
  readonly loadRunInterruptReason?: () => Effect.Effect<string | undefined, never>;
  readonly loadDroppedInlineHandoffs?: RunExecutionService.RunExecutionServiceV2StartRootRunInput["loadDroppedInlineHandoffs"];
  readonly hasPendingBackgroundWorkForThread?: ProviderAdapter.ProviderAdapterSessionRuntime["hasPendingBackgroundWorkForThread"];
  readonly seedOpenSubagent?: boolean;
  readonly events?: (
    ids: BackgroundScenarioIds,
  ) => Stream.Stream<ProviderAdapter.ProviderAdapterEvent, ProviderAdapter.ProviderAdapterError>;
  readonly startTurn?: ProviderAdapter.ProviderAdapterSessionRuntime["startTurn"];
  readonly interruptTurn?: ProviderAdapter.ProviderAdapterSessionRuntime["interruptTurn"];
  readonly messageText?: string;
  readonly initialProviderTurnId?: ProviderTurnId | null;
  readonly onStartFailure?: (
    error: RunExecutionService.RunExecutionServiceV2Error,
  ) => Effect.Effect<void>;
  readonly refreshAfterTurn?: Effect.Effect<void>;
  readonly onSubscriptionClose?: Effect.Effect<void>;
  readonly appContext?: ReturnType<McpAppModelContext.McpAppModelContext["Service"]["forThread"]>;
  readonly ingestNormalized?: ProviderEventIngestor.ProviderEventIngestorV2["Service"]["ingestNormalized"];
  readonly beforeTerminalWrite?: (
    request: Parameters<EventSink.EventSinkV2["Service"]["writeIfRunCurrent"]>[0],
  ) => Effect.Effect<boolean, EventSink.EventSinkV2Error>;
  readonly afterStart?: (
    closed: Deferred.Deferred<void>,
  ) => Effect.Effect<void, never, PreviewAgentActivity.PreviewAgentActivity>;
  /** Changes the stored rows after the provider reported them, as a concurrent Stop does. */
  readonly settleStored?: (
    work: RunExecutionService.UnsettledWork,
  ) => RunExecutionService.UnsettledWork;
  readonly recovery?: Partial<ThreadRecoveryService.ThreadRecoveryService["Service"]>;
  readonly inspectTurn?: ProviderAdapter.ProviderAdapterSessionRuntime["inspectTurn"];
  readonly acknowledgeTurnTerminal?: ProviderAdapter.ProviderAdapterSessionRuntime["acknowledgeTurnTerminal"];
  readonly isShuttingDown?: ProviderAdapter.ProviderAdapterSessionRuntime["isShuttingDown"];
  readonly providerDriver?: ProviderDriverKind;
  readonly subscribeEvents?: ProviderAdapter.ProviderAdapterSessionRuntime["subscribeEvents"];
  readonly loadInheritedBackgroundTurnItems?: () => Effect.Effect<
    ReadonlyArray<RunExecutionService.InheritedBackgroundTurnItemRoute>
  >;
  readonly persistedBackgroundEvents?: ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>;
  readonly failRecordingEvent?: (event: ProviderAdapter.ProviderAdapterEvent) => boolean;
  readonly wrapWriteIfProviderThreadOwner?: (
    write: EventSink.EventSinkV2Shape["writeIfProviderThreadOwner"],
  ) => EventSink.EventSinkV2Shape["writeIfProviderThreadOwner"];
  readonly onIngested?: (event: ProviderAdapter.ProviderAdapterEvent) => Effect.Effect<void>;
  readonly afterIngestion?:
    | Effect.Effect<void, ThreadRecoveryService.ThreadRecoveryError>
    | ((
        persist: (
          events: ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>,
        ) => Effect.Effect<void>,
      ) => Effect.Effect<void, ThreadRecoveryService.ThreadRecoveryError>);
}) {
  return Effect.gen(function* () {
    const ids = backgroundScenarioIds(input.key);
    // The rows the provider's events stored, which the run reads back when its runtime is lost.
    const stored = {
      subagents: new Map<string, OrchestrationV2Subagent>(),
      nodes: new Map<string, OrchestrationV2ExecutionNode>(),
      turnItems: new Map<string, OrchestrationV2TurnItem>(),
    };
    const store = (event: ProviderAdapter.ProviderAdapterEvent) =>
      Effect.sync(() => {
        if (event.type === "subagent.updated")
          stored.subagents.set(event.subagent.id, event.subagent);
        if (event.type === "node.updated") stored.nodes.set(event.node.id, event.node);
        if (event.type === "turn_item.updated")
          stored.turnItems.set(event.turnItem.id, event.turnItem);
      });
    const loadUnsettledWork = (threadId: ThreadId) =>
      Effect.sync(() => {
        const work = {
          subagents: [...stored.subagents.values()].filter((row) => row.threadId === threadId),
          nodes: [...stored.nodes.values()].filter((row) => row.threadId === threadId),
          turnItems: [...stored.turnItems.values()].filter((row) => row.threadId === threadId),
        };
        return input.settleStored?.(work) ?? work;
      });
    const fixtureDriver = input.providerDriver ?? driver;
    const providerInstanceId = ProviderInstanceId.make(String(fixtureDriver));
    const runningSubagent = makeRunOwnedSubagentFixture({
      ids,
      providerInstanceId,
      childThreadId: ids.childThreadId,
      driver: fixtureDriver,
      status: "running",
    });
    const writtenItems = yield* Ref.make<ReadonlyArray<OrchestrationV2TurnItem>>([]);
    const writtenEvents = yield* Ref.make<ReadonlyArray<OrchestrationV2DomainEvent>>([]);
    const writtenEffects = yield* Ref.make<ReadonlyArray<PendingOrchestrationEffectV2>>([]);
    const ingested = yield* Ref.make<ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>>([]);
    const durable = yield* Ref.make(input.persistedBackgroundEvents ?? []);
    yield* Effect.forEach(input.persistedBackgroundEvents ?? [], store, { discard: true });
    const persistProviderEvents = (events: ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>) =>
      Effect.forEach(events, store, { discard: true }).pipe(
        Effect.andThen(Ref.update(durable, (current) => [...current, ...events])),
      );
    const observed = yield* Ref.make<ReadonlyArray<string>>([]);
    const submittedEffects = yield* Ref.make<ReadonlyArray<PendingOrchestrationEffectV2>>([]);
    const committedEffects = yield* Ref.make<ReadonlyArray<PendingOrchestrationEffectV2>>([]);
    const ingestionDone = yield* Deferred.make<void>();
    const captureTurnItem = (payload: OrchestrationV2TurnItem) =>
      Ref.update(writtenItems, (current) => [...current, payload]);
    const providerThread = makeRecoveryProviderThreadFixture(ids, input.key, {
      driver: fixtureDriver,
      providerInstanceId,
    });
    const applyCommittedEvents = (events: ReadonlyArray<OrchestrationV2DomainEvent>) =>
      persistProviderEvents(
        events.flatMap((event): ProviderAdapter.ProviderAdapterEvent[] => {
          switch (event.type) {
            case "node.updated":
              return [{ type: "node.updated", driver: fixtureDriver, node: event.payload }];
            case "subagent.updated":
              return [{ type: "subagent.updated", driver: fixtureDriver, subagent: event.payload }];
            case "turn-item.updated":
              return [
                { type: "turn_item.updated", driver: fixtureDriver, turnItem: event.payload },
              ];
            case "provider-thread.updated":
              return [
                {
                  type: "provider_thread.updated",
                  driver: fixtureDriver,
                  providerThread: event.payload,
                },
              ];
            default:
              return [];
          }
        }),
      );
    const captureFinalEvents = (events: ReadonlyArray<OrchestrationV2DomainEvent>) =>
      Effect.gen(function* () {
        // The real sink applies projections before returning from its commit.
        // Subsequent hydration must see those rows, including interruptions.
        yield* applyCommittedEvents(events);
        yield* Ref.update(writtenEvents, (current) => [...current, ...events]);
        for (const event of events) {
          if (event.type === "turn-item.updated") {
            yield* captureTurnItem(event.payload);
          }
          if (event.type === "run.updated") {
            yield* Ref.update(observed, (current) => [...current, `run:${event.payload.status}`]);
          }
        }
      });
    const writeIfProviderThreadOwner: EventSink.EventSinkV2Shape["writeIfProviderThreadOwner"] = (
      payload,
    ) => captureFinalEvents(payload.events).pipe(Effect.as({ committed: true, storedEvents: [] }));
    const layerTest = RunExecutionService.layer.pipe(
      Layer.provide(
        DelegateLaunches.layer.pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty)),
      ),
      Layer.provide(NodeServices.layer),
      Layer.provide(ThreadViewers.layer),
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(McpAppModelContext.McpAppModelContext)({
            forThread: () => input.appContext ?? Effect.succeed([]),
          }),
          input.recovery === undefined
            ? Layer.empty
            : Layer.mock(ThreadRecoveryService.ThreadRecoveryService)(input.recovery),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getThreadRecords: (threadId) =>
              Ref.get(durable).pipe(
                Effect.map((events) => {
                  const nodes = new Map<NodeId, OrchestrationV2ExecutionNode>();
                  const subagents = new Map<NodeId, OrchestrationV2Subagent>();
                  const turnItems = new Map<TurnItemId, OrchestrationV2TurnItem>();
                  const providerThreads = new Map<ProviderThreadId, OrchestrationV2ProviderThread>([
                    [providerThread.id, providerThread],
                  ]);
                  for (const event of events) {
                    if (event.type === "node.updated" && event.node.threadId === threadId)
                      nodes.set(event.node.id, event.node);
                    if (event.type === "subagent.updated" && event.subagent.threadId === threadId)
                      subagents.set(event.subagent.id, event.subagent);
                    if (event.type === "turn_item.updated" && event.turnItem.threadId === threadId)
                      turnItems.set(event.turnItem.id, event.turnItem);
                    if (event.type === "provider_thread.updated")
                      providerThreads.set(event.providerThread.id, event.providerThread);
                  }
                  const referencedProviderThreads = new Set(
                    [...subagents.values()].map((subagent) => subagent.providerThreadId),
                  );
                  return {
                    thread: { id: threadId } as OrchestrationV2AppThread,
                    runs: [],
                    attempts: [],
                    nodes: [...nodes.values()],
                    subagents: [...subagents.values()],
                    turnItems: [...turnItems.values()],
                    providerThreads: [...providerThreads.values()].filter(
                      (thread) =>
                        thread.appThreadId === threadId ||
                        referencedProviderThreads.has(thread.id) ||
                        (thread.ownerNodeId !== null && nodes.has(thread.ownerNodeId)),
                    ),
                    providerSessions: [],
                    providerTurns: [],
                    runtimeRequests: [],
                    messages: [],
                    plans: [],
                    checkpointScopes: [],
                    checkpoints: [],
                    contextHandoffs: [],
                    contextTransfers: [],
                    visibleTurnItems: [],
                    updatedAt: providerThread.updatedAt,
                  } satisfies OrchestrationV2ThreadProjection;
                }),
              ),
          }),
          Layer.mock(CheckpointService.CheckpointServiceV2)({ captureBaseline: () => Effect.void }),
          layerTurnItemPositionsTest,
          mockEventSink({
            write: (payload) =>
              Effect.gen(function* () {
                yield* applyCommittedEvents(payload.events);
                for (const event of payload.events) {
                  if (event.type === "turn-item.updated") {
                    yield* captureTurnItem(event.payload);
                  }
                }
                return [];
              }),
            writeWithEffects: (payload) =>
              Effect.gen(function* () {
                yield* Ref.update(submittedEffects, (current) => [...current, ...payload.effects]);
                yield* Ref.update(committedEffects, (current) => [...current, ...payload.effects]);
                yield* captureFinalEvents(payload.events);
                yield* Ref.update(writtenEffects, (current) => [...current, ...payload.effects]);
                return [];
              }),
            writeIfRunCurrent: (payload) =>
              Effect.gen(function* () {
                const effects = payload.effects ?? [];
                yield* Ref.update(submittedEffects, (current) => [...current, ...effects]);
                if (
                  input.rejectTerminalWrite === true ||
                  (input.beforeTerminalWrite !== undefined &&
                    !(yield* input.beforeTerminalWrite(payload)))
                ) {
                  return { committed: false, storedEvents: [] };
                }
                yield* Ref.update(committedEffects, (current) => [...current, ...effects]);
                yield* captureFinalEvents(payload.events);
                yield* Ref.update(writtenEffects, (current) => [...current, ...effects]);
                return { committed: true, storedEvents: [] };
              }),
            // Committed only against the row that was read, as the real conditional writes are.
            writeIfSubagentUnchanged: (payload) =>
              stored.subagents.get(payload.expected.id) === payload.expected
                ? captureFinalEvents(payload.events).pipe(
                    Effect.as({ committed: true, storedEvents: [] }),
                  )
                : Effect.succeed({ committed: false, storedEvents: [] }),
            writeIfTurnItemUnchanged: (payload) =>
              stored.turnItems.get(payload.expected.id) === payload.expected
                ? captureFinalEvents(payload.events).pipe(
                    Effect.as({ committed: true, storedEvents: [] }),
                  )
                : Effect.succeed({ committed: false, storedEvents: [] }),
            writeIfProviderThreadOwner:
              input.wrapWriteIfProviderThreadOwner?.(writeIfProviderThreadOwner) ??
              writeIfProviderThreadOwner,
          }),
          layerIdAllocator,
          ThreadCommandExecutor.layer,
          Layer.mock(ProviderEventIngestor.ProviderEventIngestorV2)({
            ingestNormalized: (request) =>
              store(request.event).pipe(
                Effect.andThen(
                  (
                    input.ingestNormalized ??
                    ((payload) =>
                      Ref.update(ingested, (current) => [...current, payload.event]).pipe(
                        Effect.andThen(persistProviderEvents([payload.event])),
                        Effect.andThen(input.onIngested?.(payload.event) ?? Effect.void),
                        Effect.andThen(
                          Effect.suspend(() =>
                            input.failRecordingEvent?.(payload.event)
                              ? Effect.die("Recording failed after persistence")
                              : Effect.succeed([]),
                          ),
                        ),
                      ))
                  )(request),
                ),
              ),
            normalize: input.normalize ?? (() => Effect.succeed([])),
          }),
          ServerSettings.layerTest(),
          Layer.succeed(RunFinalizationService.RunFinalizationObserver, {
            refresh: () => Effect.void,
            refreshRepositories: () => Effect.void,
            refreshAfterTurn: () =>
              Ref.update(observed, (current) => [...current, "pull-requests-refreshed"]).pipe(
                Effect.andThen(input.refreshAfterTurn ?? Effect.void),
              ),
          }),
        ),
      ),
      Layer.provideMerge(PreviewAgentActivity.layer),
    );

    const previewActivityEnded = yield* Effect.gen(function* () {
      const runExecution = yield* RunExecutionService.RunExecutionServiceV2;
      const start = runExecution.startRootRun({
        ...(input.onMessageDelivery === undefined
          ? {}
          : { onMessageDelivery: input.onMessageDelivery }),
        commandId: CommandId.make(`command:${input.key}`),
        appThread: rootAppThread(ids.threadId),
        providerSessionId: ProviderSessionId.make(`session:${input.key}`),
        session: {
          driver: fixtureDriver,
          providerSession: {
            capabilities: { sessions: { supportsMultipleProviderThreadsPerSession: false } },
          },
          events: Stream.empty,
          ...(input.inspectTurn === undefined ? {} : { inspectTurn: input.inspectTurn }),
          ...(input.acknowledgeTurnTerminal === undefined
            ? {}
            : { acknowledgeTurnTerminal: input.acknowledgeTurnTerminal }),
          ...(input.isShuttingDown === undefined ? {} : { isShuttingDown: input.isShuttingDown }),
          ...(input.hasPendingBackgroundWorkForThread === undefined
            ? {}
            : { hasPendingBackgroundWorkForThread: input.hasPendingBackgroundWorkForThread }),
          subscribeEvents: (accept?: (event: ProviderAdapter.ProviderAdapterEvent) => boolean) =>
            input.subscribeEvents?.(accept).pipe(
              Effect.flatMap(bufferRecoveryTestSubscription),
              Effect.map((subscription) => ({
                ...subscription,
                close: subscription.close.pipe(
                  Effect.andThen(Deferred.succeed(ingestionDone, undefined)),
                ),
              })),
            ) ??
            Effect.succeed({
              events:
                input.events?.(ids) ??
                Stream.fromIterable([
                  ...(input.seedOpenSubagent
                    ? [
                        { type: "subagent.updated", driver, subagent: runningSubagent } as const,
                        {
                          type: "node.updated",
                          driver,
                          node: makeRunOwnedSubagentNodeFixture({ ids, status: "running" }),
                        } as const,
                        {
                          type: "turn_item.updated",
                          driver,
                          turnItem: makeRunOwnedSubagentTurnItemFixture({
                            ids,
                            providerInstanceId,
                            childThreadId: ids.childThreadId,
                            driver,
                            status: "running",
                          }),
                        } as const,
                      ]
                    : []),
                  rootTerminalEvent(ids, "interrupted"),
                ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>),
              close: Deferred.succeed(ingestionDone, undefined).pipe(
                Effect.andThen(input.onSubscriptionClose ?? Effect.void),
              ),
            }),
          startTurn: input.startTurn ?? (() => Effect.void),
          interruptTurn: input.interruptTurn ?? (() => Effect.void),
          hasPendingBackgroundWorkForThread: input.hasPendingBackgroundWorkForThread,
        } as unknown as ProviderAdapter.ProviderAdapterSessionRuntime,
        run: {
          id: ids.runId,
          threadId: ids.threadId,
          ordinal: 1,
          providerInstanceId,
        } as OrchestrationV2Run,
        rootNode: {
          id: ids.rootNodeId,
          providerTurnId: ids.rootProviderTurnId,
        } as OrchestrationV2ExecutionNode,
        checkpointScope: {
          id: CheckpointScopeId.make(`checkpoint-scope:${input.key}`),
        } as OrchestrationV2CheckpointScope,
        providerThread,
        attempt: {
          id: ids.attemptId,
          providerTurnId:
            input.initialProviderTurnId === undefined
              ? ids.rootProviderTurnId
              : input.initialProviderTurnId,
        } as OrchestrationV2RunAttempt,
        attemptId: ids.attemptId,
        providerTurnOrdinal: 1,
        shouldFinalizeRun: input.shouldFinalizeRun,
        loadUnsettledWork,
        ...(input.loadRunInterruptReason === undefined
          ? {}
          : { loadRunInterruptReason: input.loadRunInterruptReason }),
        ...(input.shouldStartProviderTurn === undefined
          ? {}
          : { shouldStartProviderTurn: input.shouldStartProviderTurn }),
        ...(input.loadInheritedBackgroundTurnItems === undefined
          ? {}
          : { loadInheritedBackgroundTurnItems: input.loadInheritedBackgroundTurnItems }),
        ...(input.hasUnpairedRunInterruptRequest === undefined
          ? {}
          : {
              hasUnpairedRunInterruptRequest: input.hasUnpairedRunInterruptRequest,
            }),
        ...(input.hasWorkspaceMoved === undefined
          ? {}
          : { hasWorkspaceMoved: input.hasWorkspaceMoved }),
        ...(input.loadDroppedInlineHandoffs === undefined
          ? {}
          : { loadDroppedInlineHandoffs: input.loadDroppedInlineHandoffs }),
        message: {
          messageId: MessageId.make(`message:${input.key}`),
          text: input.messageText ?? "interrupt projection",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
        modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
        runtimePolicy: {
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
          approvalPolicy: "never",
          sandboxPolicy: {
            type: "readOnly",
            access: { type: "fullAccess" },
            networkAccess: false,
          },
        },
      });
      yield* start.pipe(
        Effect.catch((error) => input.onStartFailure?.(error) ?? Effect.fail(error)),
      );
      yield* input.afterStart?.(ingestionDone) ?? Effect.void;
      yield* Deferred.await(ingestionDone);
      const activity = yield* PreviewAgentActivity.PreviewAgentActivity;
      return !(yield* activity.active(ids.threadId));
    }).pipe(Effect.provide(layerTest));

    yield* typeof input.afterIngestion === "function"
      ? input.afterIngestion(persistProviderEvents)
      : (input.afterIngestion ?? Effect.void);
    return {
      previewActivityEnded,
      written: yield* Ref.get(writtenItems),
      finalEvents: yield* Ref.get(writtenEvents),
      events: yield* Ref.get(writtenEvents),
      effects: yield* Ref.get(writtenEffects),
      ingested: yield* Ref.get(ingested),
      durable: yield* Ref.get(durable),
      observed: yield* Ref.get(observed),
      submittedEffects: yield* Ref.get(submittedEffects),
      committedEffects: yield* Ref.get(committedEffects),
    };
  });
}

// The fixture's adapter stream feeds a manager-style queue. The replacement
// reader must consume all earlier events before acknowledging its marker.
function bufferRecoveryTestSubscription(
  subscription: ProviderAdapter.ProviderAdapterEventSubscription,
) {
  if (subscription.requestDrain !== undefined) return Effect.succeed(subscription);
  return Effect.gen(function* () {
    type Signal =
      | { readonly event: ProviderAdapter.ProviderAdapterEvent }
      | { readonly cause: Cause.Cause<ProviderAdapter.ProviderAdapterError> };
    const queue = yield* Queue.unbounded<Signal, Cause.Done>();
    const producer = yield* subscription.events.pipe(
      Stream.runForEach((event) => Queue.offer(queue, { event })),
      Effect.catchCause((cause) => Queue.offer(queue, { cause })),
      Effect.andThen(Queue.end(queue)),
      Effect.interruptible,
      Effect.forkDetach,
    );
    return {
      events: Stream.fromQueue(queue).pipe(
        Stream.mapEffect((signal) =>
          "event" in signal ? Effect.succeed(signal.event) : Effect.failCause(signal.cause),
        ),
      ),
      close: Fiber.interrupt(producer).pipe(
        Effect.andThen(Queue.end(queue)),
        Effect.andThen(subscription.close),
        Effect.asVoid,
      ),
      requestDrain: (barrier) =>
        Effect.gen(function* () {
          const observation = yield* barrier.observe;
          yield* Queue.offer(queue, {
            event: { type: "events.barrier", driver, after: barrier.after(observation) },
          });
        }),
    } satisfies ProviderAdapter.ProviderAdapterEventSubscription;
  });
}

interface BackgroundScenarioIds {
  readonly threadId: ThreadId;
  readonly childThreadId: ThreadId;
  readonly runId: RunId;
  readonly attemptId: RunAttemptId;
  readonly providerThreadId: ProviderThreadId;
  readonly rootProviderTurnId: ProviderTurnId;
  readonly rootNodeId: NodeId;
  readonly itemId: TurnItemId;
  readonly childItemId: TurnItemId;
  readonly subagentNodeId: NodeId;
}

function backgroundScenarioIds(key: string): BackgroundScenarioIds {
  return {
    threadId: ThreadId.make(`thread:${key}`),
    childThreadId: ThreadId.make(`thread:${key}:child`),
    runId: RunId.make(`run:${key}`),
    attemptId: RunAttemptId.make(`attempt:${key}`),
    providerThreadId: ProviderThreadId.make(`provider-thread:${key}`),
    rootProviderTurnId: ProviderTurnId.make(`provider-turn:${key}`),
    rootNodeId: NodeId.make(`node:${key}`),
    itemId: TurnItemId.make(`turn-item:${key}`),
    childItemId: TurnItemId.make(`turn-item:${key}:child`),
    subagentNodeId: NodeId.make(`node:${key}:subagent`),
  };
}

function makeRecoveryProviderThreadFixture(
  ids: BackgroundScenarioIds,
  key: string,
  overrides: Partial<OrchestrationV2ProviderThread> = {},
): OrchestrationV2ProviderThread {
  const now = DateTime.makeUnsafe("2026-07-21T12:00:00.000Z");
  const fixtureDriver = overrides.driver ?? driver;
  return {
    id: ids.providerThreadId,
    driver,
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerSessionId: ProviderSessionId.make(`session:${key}`),
    appThreadId: ids.threadId,
    ownerNodeId: null,
    nativeThreadRef: {
      driver: fixtureDriver,
      nativeId: `native-thread:${key}`,
      strength: "strong",
    },
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: 1,
    lastRunOrdinal: 1,
    handoffIds: [],
    forkedFrom: null,
    pendingBackgroundTasks: [],
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function childThreadCreatedEvent(ids: BackgroundScenarioIds): ProviderAdapter.ProviderAdapterEvent {
  return {
    type: "app_thread.created",
    driver,
    appThread: {
      id: ids.childThreadId,
      lineage: {
        parentThreadId: ids.threadId,
        relationshipToParent: "subagent",
        rootThreadId: ids.threadId,
      },
    },
  } as ProviderAdapter.ProviderAdapterEvent;
}

function backgroundTurnItemEvent(
  ids: BackgroundScenarioIds,
  type: "command_execution" | "dynamic_tool" | "subagent",
  status: "running" | "completed" | "idle",
  ordinal: number,
  itemId?: TurnItemId,
): ProviderAdapter.ProviderAdapterEvent {
  return {
    type: "turn_item.updated",
    driver,
    turnItem: {
      id: itemId ?? ids.itemId,
      threadId: ids.threadId,
      runId: ids.runId,
      providerTurnId: ids.rootProviderTurnId,
      ordinal,
      type,
      status,
    },
  } as ProviderAdapter.ProviderAdapterEvent;
}

function backgroundTurnItemEventForRun(
  ids: BackgroundScenarioIds,
  runId: RunId,
  type: "command_execution" | "dynamic_tool" | "subagent",
  status: "running" | "completed" | "idle",
  ordinal: number,
): ProviderAdapter.ProviderAdapterEvent {
  const event = backgroundTurnItemEvent(ids, type, status, ordinal);
  if (event.type !== "turn_item.updated") {
    return event;
  }
  return { ...event, turnItem: { ...event.turnItem, runId } };
}

function makeRunOwnedSubagentFixture(input: {
  readonly ids: BackgroundScenarioIds;
  readonly providerInstanceId: ProviderInstanceId;
  readonly childThreadId: ThreadId;
  readonly driver: typeof driver;
  readonly status: "running" | "interrupted";
}): OrchestrationV2Subagent {
  const now = DateTime.makeUnsafe("2026-07-21T12:00:00.000Z");
  return {
    id: input.ids.subagentNodeId,
    threadId: input.ids.threadId,
    runId: input.ids.runId,
    parentNodeId: input.ids.rootNodeId,
    origin: "provider_native",
    createdBy: "agent",
    driver: input.driver,
    providerInstanceId: input.providerInstanceId,
    providerThreadId: null,
    childThreadId: input.childThreadId,
    nativeTaskRef: {
      driver: input.driver,
      nativeId: `task:${input.ids.subagentNodeId}`,
      strength: "strong",
    },
    prompt: "hold",
    title: "Live-test subagent hold",
    model: null,
    status: input.status,
    result: null,
    startedAt: now,
    completedAt: null,
    updatedAt: now,
  };
}

function makeRunOwnedSubagentTurnItemFixture(input: {
  readonly ids: BackgroundScenarioIds;
  readonly providerInstanceId: ProviderInstanceId;
  readonly childThreadId: ThreadId;
  readonly driver: typeof driver;
  readonly status: "running" | "interrupted";
}): Extract<OrchestrationV2TurnItem, { type: "subagent" }> {
  const now = DateTime.makeUnsafe("2026-07-21T12:00:00.000Z");
  return {
    id: input.ids.itemId,
    threadId: input.ids.threadId,
    runId: input.ids.runId,
    nodeId: input.ids.subagentNodeId,
    providerThreadId: input.ids.providerThreadId,
    providerTurnId: input.ids.rootProviderTurnId,
    nativeItemRef: {
      driver: input.driver,
      nativeId: `task:${input.ids.subagentNodeId}`,
      strength: "strong",
    },
    parentItemId: null,
    ordinal: 3,
    status: input.status,
    title: "Live-test subagent hold",
    startedAt: now,
    completedAt: null,
    updatedAt: now,
    type: "subagent",
    subagentId: input.ids.subagentNodeId,
    origin: "provider_native",
    driver: input.driver,
    providerInstanceId: input.providerInstanceId,
    childThreadId: input.childThreadId,
    prompt: "hold",
    result: null,
  };
}

function makeLinkedChildTurnItemFixture(input: {
  readonly ids: BackgroundScenarioIds;
  readonly driver: typeof driver;
  readonly type: "assistant_message" | "command_execution" | "reasoning";
}): OrchestrationV2TurnItem {
  const now = DateTime.makeUnsafe("2026-07-21T12:00:00.000Z");
  const base = {
    id: input.ids.childItemId,
    threadId: input.ids.childThreadId,
    runId: null,
    nodeId: NodeId.make(`${input.ids.subagentNodeId}:child-root`),
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "running" as const,
    title: "Working",
    startedAt: now,
    completedAt: null,
    updatedAt: now,
  };
  if (input.type === "assistant_message") {
    return {
      ...base,
      type: "assistant_message",
      messageId: MessageId.make(`${input.ids.childItemId}:message`),
      text: "partial response",
      streaming: true,
    };
  }
  if (input.type === "reasoning") {
    return {
      ...base,
      type: "reasoning",
      text: "partial progress",
      streaming: true,
    };
  }
  return {
    ...base,
    type: "command_execution",
    input: "sleep 300",
  };
}

function makeRunOwnedSubagentNodeFixture(input: {
  readonly ids: BackgroundScenarioIds;
  readonly status: "running" | "interrupted";
}): OrchestrationV2ExecutionNode {
  const now = DateTime.makeUnsafe("2026-07-21T12:00:00.000Z");
  return {
    id: input.ids.subagentNodeId,
    threadId: input.ids.threadId,
    runId: input.ids.runId,
    parentNodeId: input.ids.rootNodeId,
    rootNodeId: input.ids.rootNodeId,
    kind: "subagent",
    status: input.status,
    countsForRun: false,
    providerThreadId: input.ids.providerThreadId,
    providerTurnId: input.ids.rootProviderTurnId,
    nativeItemRef: {
      driver,
      nativeId: `task:${input.ids.subagentNodeId}`,
      strength: "strong",
    },
    runtimeRequestId: null,
    checkpointScopeId: null,
    startedAt: now,
    completedAt: null,
  };
}

function makeRunOwnedSubagentChildNodeFixture(input: {
  readonly ids: BackgroundScenarioIds;
  readonly status: "running" | "interrupted";
}): OrchestrationV2ExecutionNode {
  const now = DateTime.makeUnsafe("2026-07-21T12:00:00.000Z");
  return {
    id: NodeId.make(`${input.ids.subagentNodeId}:child-root`),
    threadId: input.ids.childThreadId,
    runId: null,
    parentNodeId: null,
    rootNodeId: NodeId.make(`${input.ids.subagentNodeId}:child-root`),
    kind: "root_turn",
    status: input.status,
    countsForRun: false,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    runtimeRequestId: null,
    checkpointScopeId: null,
    startedAt: now,
    completedAt: null,
  };
}

function rootTerminalEvent(
  ids: BackgroundScenarioIds,
  status: "completed" | "interrupted" | "cancelled" | "failed",
): Extract<ProviderAdapter.ProviderAdapterEvent, { type: "turn.terminal" }> {
  const common = {
    type: "turn.terminal" as const,
    driver,
    providerThreadId: ids.providerThreadId,
    providerTurnId: ids.rootProviderTurnId,
    runOrdinal: 1,
    threadDisposition: "reusable" as const,
  };
  return status === "failed"
    ? {
        ...common,
        status,
        failureItemOrdinal: 101,
        failure: {
          class: "provider_error",
          message: "Provider failed",
          code: null,
          retryable: null,
        },
      }
    : { ...common, status, failure: null };
}

function runBackgroundItemScenario(
  key: string,
  makeEvents: (
    ids: BackgroundScenarioIds,
  ) =>
    | ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>
    | Stream.Stream<ProviderAdapter.ProviderAdapterEvent>,
  options?: {
    readonly advancesTestClock?: boolean;
    readonly onIngest?: (
      event: ProviderAdapter.ProviderAdapterEvent,
      write: { readonly inSharedCommit: boolean },
    ) => Effect.Effect<void>;
    // Consumes through the real commit coordinator, as the event sink does.
    readonly batched?: boolean;
    readonly onSharedCommit?: Effect.Effect<void>;
    readonly onBatchPrediction?: (
      event: { readonly type: string },
      batches: boolean,
    ) => Effect.Effect<void>;
    readonly keepEventStreamOpen?: boolean;
    readonly hasPendingBackgroundWorkForThread?: (
      providerThread: OrchestrationV2ProviderThread,
    ) => Effect.Effect<boolean>;
    readonly loadInheritedBackgroundTurnItems?: () => Effect.Effect<
      ReadonlyArray<RunExecutionService.InheritedBackgroundTurnItemRoute>
    >;
    readonly onSubscribe?: Effect.Effect<void>;
    readonly onEventsConsumed?: Effect.Effect<void>;
    // Owner-gated root snapshots store nothing, as after a newer run claims the thread.
    readonly providerThreadOwnerLost?: boolean;
    readonly afterEvents?: (
      activity: PreviewAgentActivity.PreviewAgentActivity["Service"],
    ) => Effect.Effect<void>;
    readonly onFinalized?: (
      events: ReadonlyArray<OrchestrationV2DomainEvent>,
    ) => Effect.Effect<void>;
  },
) {
  return Effect.gen(function* () {
    const ids = backgroundScenarioIds(key);
    const providerInstanceId = ProviderInstanceId.make("codex");
    const observed = yield* Ref.make<ReadonlyArray<string>>([]);
    const ingestionDone = yield* Deferred.make<void>();
    const previewActivity = yield* PreviewAgentActivity.PreviewAgentActivity.pipe(
      Effect.provide(PreviewAgentActivity.layer),
    );
    let inSharedCommit = false;
    const coordinator =
      options?.batched === true
        ? yield* ProviderCommitBatch.make(
            (work) =>
              Effect.suspend(() => {
                inSharedCommit = true;
                return Effect.andThen(options?.onSharedCommit ?? Effect.void, work);
              }).pipe(
                Effect.ensuring(
                  Effect.sync(() => {
                    inSharedCommit = false;
                  }),
                ),
              ),
            true,
          )
        : undefined;
    const layerTest = RunExecutionService.layer.pipe(
      Layer.provide(
        DelegateLaunches.layer.pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty)),
      ),
      Layer.provide(NodeServices.layer),
      Layer.provide(ThreadViewers.layer),
      Layer.provide(
        Layer.mergeAll(
          McpAppModelContext.layerEmpty,
          Layer.succeed(PreviewAgentActivity.PreviewAgentActivity, previewActivity),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
          Layer.mock(CheckpointService.CheckpointServiceV2)({ captureBaseline: () => Effect.void }),
          layerTurnItemPositionsTest,
          mockEventSink({
            ...(coordinator === undefined
              ? {}
              : {
                  consumeProviderEvents: (
                    source,
                    process,
                    after,
                    canBatch,
                    priority,
                    batchableSnapshot,
                  ) =>
                    coordinator.consume(
                      source,
                      process,
                      after,
                      (event) =>
                        (Effect.isEffect(canBatch) ? canBatch : canBatch(event)).pipe(
                          Effect.tap(
                            (batches) =>
                              options?.onBatchPrediction?.(event, batches) ?? Effect.void,
                          ),
                        ),
                      priority,
                      batchableSnapshot,
                    ),
                }),
            write: () => Effect.succeed([]),
            writeWithEffects: (input) =>
              Effect.gen(function* () {
                if (
                  input.events.some(
                    (event) => event.type === "run.updated" && event.runId === ids.runId,
                  )
                ) {
                  yield* Ref.update(observed, (current) => [...current, "root-finalized"]);
                  yield* options?.onFinalized?.(input.events) ?? Effect.void;
                }
                return [];
              }),
            writeIfRunCurrent: () => Effect.succeed({ committed: true, storedEvents: [] }),
          }),
          layerIdAllocator,
          ThreadCommandExecutor.layer,
          Layer.mock(ProviderEventIngestor.ProviderEventIngestorV2)({
            ingestNormalized: (input) => {
              const write = Effect.gen(function* () {
                const event = input.event;
                yield* options?.onIngest?.(event, { inSharedCommit }) ?? Effect.void;
                if (event.type === "turn_item.updated") {
                  yield* Ref.update(observed, (current) => [
                    ...current,
                    `turn_item:${event.turnItem.status}`,
                  ]);
                }
                if (event.type === "subagent.updated") {
                  yield* Ref.update(observed, (current) => [
                    ...current,
                    `subagent:${event.subagent.status}`,
                  ]);
                }
                // Only the count of stored events matters to the run.
                return event.type === "provider_thread.updated" &&
                  !(
                    options?.providerThreadOwnerLost === true &&
                    input.writeIfProviderThreadOwner !== undefined
                  )
                  ? [{} as OrchestrationV2StoredEvent]
                  : [];
              });
              // A write outside a batch waits for queued snapshots, as the event sink's does.
              return coordinator === undefined ? write : coordinator.barrier(write);
            },
          }),
          ServerSettings.layerTest(),
        ),
      ),
    );

    yield* Effect.gen(function* () {
      const runExecution = yield* RunExecutionService.RunExecutionServiceV2;
      yield* runExecution.startRootRun({
        commandId: CommandId.make(`command:${key}`),
        appThread: rootAppThread(ids.threadId),
        providerSessionId: ProviderSessionId.make(`session:${key}`),
        session: {
          events: Stream.empty,
          providerSession: {
            capabilities: { sessions: { supportsMultipleProviderThreadsPerSession: false } },
          },
          ...(options?.hasPendingBackgroundWorkForThread === undefined
            ? {}
            : { hasPendingBackgroundWorkForThread: options.hasPendingBackgroundWorkForThread }),
          subscribeEvents: () =>
            Effect.gen(function* () {
              yield* options?.onSubscribe ?? Effect.void;
              const source = makeEvents(ids);
              const events = (Stream.isStream(source) ? source : Stream.fromIterable(source)).pipe(
                Stream.concat(
                  Stream.fromEffect(
                    Effect.andThen(
                      options?.onEventsConsumed ?? Effect.void,
                      options?.afterEvents?.(previewActivity) ?? Effect.void,
                    ),
                  ).pipe(Stream.drain),
                ),
              );
              return {
                events:
                  options?.keepEventStreamOpen === true
                    ? events.pipe(Stream.concat(Stream.never))
                    : events,
                close: Deferred.succeed(ingestionDone, undefined),
              };
            }),
          startTurn: () => Effect.void,
        } as unknown as ProviderAdapter.ProviderAdapterSessionRuntime,
        run: {
          id: ids.runId,
          threadId: ids.threadId,
          ordinal: 1,
          providerInstanceId,
        } as OrchestrationV2Run,
        rootNode: { id: ids.rootNodeId } as OrchestrationV2ExecutionNode,
        checkpointScope: {
          id: CheckpointScopeId.make(`checkpoint-scope:${key}`),
        } as OrchestrationV2CheckpointScope,
        providerThread: {
          id: ids.providerThreadId,
          driver,
        } as OrchestrationV2ProviderThread,
        attempt: {
          id: ids.attemptId,
          providerTurnId: ids.rootProviderTurnId,
        } as OrchestrationV2RunAttempt,
        attemptId: ids.attemptId,
        ...(options?.loadInheritedBackgroundTurnItems === undefined
          ? {}
          : {
              loadInheritedBackgroundTurnItems: options.loadInheritedBackgroundTurnItems,
            }),
        providerTurnOrdinal: 1,
        message: {
          messageId: MessageId.make(`message:${key}:user`),
          text: "Start a background item and finish.",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
        modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
        runtimePolicy: {
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
          approvalPolicy: "never",
          sandboxPolicy: {
            type: "readOnly",
            access: { type: "fullAccess" },
            networkAccess: false,
          },
        },
      });
    }).pipe(Effect.provide(layerTest));

    if (options?.advancesTestClock === true) {
      // Idle-flush scenarios advance the clock past the ordinary close deadline.
      yield* Deferred.await(ingestionDone);
    } else {
      const closed = yield* Deferred.await(ingestionDone).pipe(Effect.timeoutOption("2 seconds"));
      assert.isTrue(Option.isSome(closed), "event ingestion fiber did not finish");
    }

    return yield* Ref.get(observed);
  });
}

it.effect.each([
  { name: "on time", wakesEarly: false },
  // Timers run on the monotonic clock, so one can fire while the wall clock still reads a
  // millisecond before its deadline.
  { name: "before the wall clock reaches the deadline", wakesEarly: true },
])("delivers held text while an open-prompt provider idles, waking $name", ({ wakesEarly }) =>
  Effect.gen(function* () {
    const key = `idle-paragraph-${wakesEarly}`;
    const ids = backgroundScenarioIds(key);
    const now = yield* DateTime.now;
    const providerEvents = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
    const delivered = yield* Ref.make<ReadonlyArray<string>>([]);
    const paragraphDelivered = yield* Deferred.make<void>();
    const nextParagraphDelivered = yield* Deferred.make<void>();
    const clock = yield* Clock.Clock;
    const assistantText = (text: string, streaming: boolean) =>
      [
        {
          type: "message.updated",
          driver,
          message: {
            createdBy: "agent",
            creationSource: "provider",
            id: MessageId.make(`message:${key}`),
            threadId: ids.threadId,
            runId: ids.runId,
            nodeId: ids.rootNodeId,
            role: "assistant",
            text,
            attachments: [],
            streaming,
            createdAt: now,
            updatedAt: now,
          },
        },
        {
          type: "turn_item.updated",
          driver,
          turnItem: {
            ...makeLinkedChildTurnItemFixture({ ids, driver, type: "assistant_message" }),
            id: ids.itemId,
            threadId: ids.threadId,
            runId: ids.runId,
            nodeId: ids.rootNodeId,
            providerTurnId: ids.rootProviderTurnId,
            text,
            streaming,
          },
        },
      ] as ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>;

    const blockerStarted = yield* Deferred.make<void>();
    const releaseBlocker = yield* Deferred.make<void>();
    const blocker = streamedMessageEvent({
      id: `message:${key}:blocker`,
      threadId: ids.threadId,
      runId: ids.runId,
      role: "assistant",
      text: "Other",
      streaming: false,
    });
    const scenario = yield* runBackgroundItemScenario(key, () => Stream.fromQueue(providerEvents), {
      advancesTestClock: true,
      batched: true,
      onIngest: (event, write) =>
        event.type === "message.updated" && event.message.text === "Other"
          ? Deferred.succeed(blockerStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseBlocker)),
            )
          : event.type === "message.updated" || event.type === "turn_item.updated"
            ? Effect.gen(function* () {
                const message = event.type === "message.updated" ? event.message : event.turnItem;
                const text = "text" in message ? message.text : "";
                const streaming = "streaming" in message && message.streaming;
                yield* Ref.update(delivered, (current) => [
                  ...current,
                  `${event.type}:${streaming ? "streaming" : "final"}:${JSON.stringify(text)}${
                    write.inSharedCommit ? " in commit" : ""
                  }`,
                ]);
                if (event.type === "turn_item.updated") {
                  yield* Deferred.succeed(paragraphDelivered, undefined);
                  if (text === "First.\n\nWaiting on the build.\n\n")
                    yield* Deferred.succeed(nextParagraphDelivered, undefined);
                }
              })
            : Effect.void,
    }).pipe(
      Effect.provideService(Clock.Clock, {
        ...clock,
        sleep: (duration) =>
          clock.sleep(wakesEarly ? Duration.subtract(duration, Duration.millis(1)) : duration),
      }),
      Effect.forkChild,
    );
    // Waking a sleep runs ingestion until it suspends, so an idle write has landed by now.
    const lastShown = Ref.get(delivered).pipe(Effect.map((shown) => shown.at(-1)));

    yield* Queue.offerAll(providerEvents, assistantText("First.\n\nWaiting on the build", true));
    yield* Deferred.await(paragraphDelivered);
    // The provider keeps its prompt open while a backgrounded command runs.
    yield* TestClock.adjust("2 seconds");
    assert.strictEqual(
      yield* lastShown,
      'turn_item.updated:streaming:"First.\\n\\nWaiting on the build"',
    );
    // The next paragraph's tail still flushes on a later pause.
    yield* Queue.offerAll(
      providerEvents,
      assistantText("First.\n\nWaiting on the build.\n\nRunning", true),
    );
    yield* Deferred.await(nextParagraphDelivered);
    yield* TestClock.adjust("1 second");
    assert.strictEqual(
      yield* lastShown,
      'turn_item.updated:streaming:"First.\\n\\nWaiting on the build.\\n\\nRunning"',
    );
    yield* Queue.offerAll(providerEvents, [
      ...assistantText("First.\n\nWaiting on the build.\n\nRunning tests", true),
      blocker,
      ...assistantText("First.\n\nWaiting on the build.\n\nRunning tests passed.", false),
    ]);
    yield* Deferred.await(blockerStarted);
    // The appended text comes due while its final snapshots wait behind the blocked write.
    yield* TestClock.adjust("1 second");
    yield* Deferred.succeed(releaseBlocker, undefined);
    yield* Queue.offer(providerEvents, rootTerminalEvent(ids, "completed"));
    yield* Fiber.join(scenario);

    // Message and turn-item snapshots, including idle flushes, commit outside the shared batch.
    // The final snapshots win over the stale append that came due behind them.
    assert.deepEqual(yield* Ref.get(delivered), [
      `message.updated:streaming:"First.\\n\\n"`,
      `turn_item.updated:streaming:"First.\\n\\n"`,
      'message.updated:streaming:"First.\\n\\nWaiting on the build"',
      'turn_item.updated:streaming:"First.\\n\\nWaiting on the build"',
      `message.updated:streaming:"First.\\n\\nWaiting on the build.\\n\\n"`,
      `turn_item.updated:streaming:"First.\\n\\nWaiting on the build.\\n\\n"`,
      'message.updated:streaming:"First.\\n\\nWaiting on the build.\\n\\nRunning"',
      'turn_item.updated:streaming:"First.\\n\\nWaiting on the build.\\n\\nRunning"',
      `message.updated:final:"First.\\n\\nWaiting on the build.\\n\\nRunning tests passed."`,
      `turn_item.updated:final:"First.\\n\\nWaiting on the build.\\n\\nRunning tests passed."`,
    ]);
  }),
);

const heldChildText = "partial response";

function childAssistantSnapshot(ids: BackgroundScenarioIds): ProviderAdapter.ProviderAdapterEvent {
  return {
    type: "turn_item.updated",
    driver,
    turnItem: {
      ...makeLinkedChildTurnItemFixture({ ids, driver, type: "assistant_message" }),
      text: heldChildText,
    },
  } as ProviderAdapter.ProviderAdapterEvent;
}

function linkedSubagentEvent(
  ids: BackgroundScenarioIds,
  status: "running" | "completed",
): ProviderAdapter.ProviderAdapterEvent {
  return {
    type: "subagent.updated",
    driver,
    subagent: {
      ...makeRunOwnedSubagentFixture({
        ids,
        providerInstanceId: ProviderInstanceId.make("codex"),
        childThreadId: ids.childThreadId,
        driver,
        status: "running",
      }),
      status,
    },
  };
}

const isHeldChildSnapshot = (event: ProviderAdapter.ProviderAdapterEvent) =>
  event.type === "turn_item.updated" &&
  "text" in event.turnItem &&
  event.turnItem.text === heldChildText;

// Feeds a held child snapshot, then waits until ingestion has read past it.
const holdChildSnapshot = Effect.fn(function* (
  ids: BackgroundScenarioIds,
  events: Queue.Enqueue<ProviderAdapter.ProviderAdapterEvent, Cause.Done>,
  subagentIngested: Deferred.Deferred<void>,
) {
  yield* Queue.offerAll(events, [
    childThreadCreatedEvent(ids),
    childAssistantSnapshot(ids),
    linkedSubagentEvent(ids, "running"),
  ]);
  yield* Deferred.await(subagentIngested);
});

it.effect.each([
  { name: "completed", terminalStatus: "completed" as const },
  { name: "failed with its children continuing", terminalStatus: "failed" as const },
])("idle-flushes a continuing child's text after the root $name", ({ terminalStatus }) =>
  Effect.gen(function* () {
    const key = `idle-child-after-${terminalStatus}`;
    const ids = backgroundScenarioIds(key);
    const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent, Cause.Done>();
    const subagentIngested = yield* Deferred.make<void>();
    const rootFinalized = yield* Deferred.make<void>();
    const flushed = yield* Deferred.make<void>();
    const rootWrites = yield* Ref.make<ReadonlyArray<string>>([]);
    const scenario = yield* runBackgroundItemScenario(key, () => Stream.fromQueue(events), {
      advancesTestClock: true,
      onIngest: (event) =>
        event.type === "subagent.updated"
          ? Deferred.succeed(subagentIngested, undefined)
          : isHeldChildSnapshot(event)
            ? Deferred.succeed(flushed, undefined)
            : event.type === "message.updated" && event.message.threadId === ids.threadId
              ? Ref.update(rootWrites, (current) => [...current, event.message.text])
              : Effect.void,
      onFinalized: () => Deferred.succeed(rootFinalized, undefined),
    }).pipe(Effect.forkChild);

    yield* holdChildSnapshot(ids, events, subagentIngested);
    // The root ends mid-paragraph: its tail is held, and the run settles without it.
    yield* Queue.offer(
      events,
      streamedMessageEvent({
        id: `message:${key}:root`,
        threadId: ids.threadId,
        runId: ids.runId,
        role: "assistant",
        text: "Root.\n\nhalf",
        streaming: true,
      }),
    );
    const terminal = rootTerminalEvent(ids, terminalStatus);
    yield* Queue.offer(
      events,
      terminalStatus === "failed"
        ? ({ ...terminal, childTurnsContinue: true } as ProviderAdapter.ProviderAdapterEvent)
        : terminal,
    );
    yield* Deferred.await(rootFinalized);
    yield* TestClock.adjust("1 second");
    yield* Deferred.await(flushed);
    yield* Queue.offer(events, linkedSubagentEvent(ids, "completed"));
    const observed = yield* Fiber.join(scenario);

    assert.deepEqual(observed.slice(-3), [
      "root-finalized",
      "turn_item:running",
      "subagent:completed",
    ]);
    // A streaming write after the run settled would reopen the root's message.
    assert.deepEqual(yield* Ref.get(rootWrites), ["Root.\n\n"]);
  }),
);

function streamedMessageEvent(input: {
  readonly id: string;
  readonly threadId: ThreadId;
  readonly runId: RunId | null;
  readonly role: "assistant" | "user";
  readonly text: string;
  readonly streaming: boolean;
}): ProviderAdapter.ProviderAdapterEvent {
  const now = DateTime.makeUnsafe("2026-07-21T12:00:00.000Z");
  return {
    type: "message.updated",
    driver,
    message: {
      createdBy: input.role === "user" ? "user" : "agent",
      creationSource: "provider",
      id: MessageId.make(input.id),
      threadId: input.threadId,
      runId: input.runId,
      nodeId: null,
      role: input.role,
      text: input.text,
      attachments: [],
      streaming: input.streaming,
      createdAt: now,
      updatedAt: now,
    },
  } as ProviderAdapter.ProviderAdapterEvent;
}
it.effect(
  "retains a failed event consumer for confirmed-terminal recovery without starting another turn",
  () =>
    Effect.gen(function* () {
      let registration:
        | Parameters<ThreadRecoveryService.ThreadRecoveryService["Service"]["register"]>[0]
        | undefined;
      let starts = 0;
      let suspected = false;
      const ids = backgroundScenarioIds("recover-consumer");
      const terminal = rootTerminalEvent(ids, "completed");
      const result = yield* captureRootRunTermination({
        key: "recover-consumer",
        shouldFinalizeRun: () => Effect.succeed(true),
        events: () =>
          Stream.fail(
            new ProviderAdapter.ProviderAdapterEventStreamError({
              driver,
              providerSessionId: ProviderSessionId.make("session:recover-consumer"),
              cause: "Recording stream failed",
            }),
          ),
        startTurn: () =>
          Effect.sync(() => {
            starts++;
          }),
        inspectTurn: () => Effect.succeed({ status: "terminal", event: terminal }),
        recovery: {
          register: (value) =>
            Effect.sync(() => {
              registration = value;
            }),
          suspect: () =>
            Effect.sync(() => {
              suspected = true;
            }),
          completed: () => Effect.void,
        },
        afterIngestion: Effect.gen(function* () {
          assert.isTrue(suspected);
          assert.isDefined(registration);
          const inspection = yield* registration!.inspect;
          assert.equal(inspection.status, "terminal");
          if (inspection.status === "terminal")
            yield* registration!.finalize(
              inspection.event,
              [
                {
                  id: EventId.make("recovery:receipt"),
                  type: "thread.metadata-updated",
                  threadId: ids.threadId,
                  occurredAt: yield* DateTime.now,
                  payload: { id: ids.threadId } as OrchestrationV2AppThread,
                },
              ],
              { runtimeReleased: false },
            );
        }),
      });
      assert.equal(starts, 1);
      assert.include(result.observed, "run:completed");
    }),
);

it.effect("retains terminal evidence until failed finalization is durably recovered", () =>
  Effect.gen(function* () {
    let registration:
      | Parameters<ThreadRecoveryService.ThreadRecoveryService["Service"]["register"]>[0]
      | undefined;
    const ids = backgroundScenarioIds("recover-terminal-ack");
    const terminal = rootTerminalEvent(ids, "completed");
    let retained = true;
    let committed = false;
    let finalizationAttempts = 0;
    let starts = 0;
    const inspectTurn = () =>
      Effect.sync(() =>
        retained
          ? { status: "terminal" as const, event: terminal }
          : { status: "unknown" as const },
      );
    const result = yield* captureRootRunTermination({
      key: "recover-terminal-ack",
      shouldFinalizeRun: () =>
        Effect.suspend(() => {
          finalizationAttempts++;
          return finalizationAttempts === 1
            ? Effect.die("Finalization database read failed")
            : Effect.succeed(true);
        }),
      events: () => Stream.make(terminal),
      startTurn: () =>
        Effect.sync(() => {
          starts++;
        }),
      inspectTurn,
      acknowledgeTurnTerminal: (input) =>
        Effect.sync(() => {
          assert.isTrue(committed);
          if (
            input.providerThreadId === terminal.providerThreadId &&
            input.providerTurnId === terminal.providerTurnId
          )
            retained = false;
        }),
      refreshAfterTurn: Effect.sync(() => {
        committed = true;
      }),
      recovery: {
        register: (value) =>
          Effect.sync(() => {
            registration = value;
          }),
        suspect: () => Effect.void,
        completed: () => Effect.void,
      },
      afterIngestion: Effect.gen(function* () {
        assert.isFalse(committed);
        assert.isDefined(registration);
        const inspection = yield* registration!.inspect;
        assert.deepEqual(inspection, { status: "terminal", event: terminal });
        if (inspection.status !== "terminal") return yield* Effect.die("Missing terminal evidence");
        yield* registration!.finalize(inspection.event, [], { runtimeReleased: false });
        assert.deepEqual(yield* inspectTurn(), { status: "unknown" });
      }),
    });
    assert.equal(starts, 1);
    assert.equal(finalizationAttempts, 2);
    assert.deepEqual(
      result.observed.filter((event) => event.startsWith("run:")),
      ["run:completed"],
    );
    assert.equal(result.events.filter((event) => event.type === "run-attempt.updated").length, 1);
  }),
);

it.effect("does not mark a finalized root suspect when its retained background reader fails", () =>
  Effect.gen(function* () {
    let suspected = 0;
    let completed = 0;
    const result = yield* captureRootRunTermination({
      key: "recover-post-terminal",
      shouldFinalizeRun: () => Effect.succeed(true),
      events: (ids) =>
        Stream.fromIterable([
          backgroundTurnItemEvent(ids, "command_execution", "running", 1),
          rootTerminalEvent(ids, "completed"),
        ]).pipe(
          Stream.concat(
            Stream.fail(
              new ProviderAdapter.ProviderAdapterEventStreamError({
                driver,
                providerSessionId: ProviderSessionId.make("session:recover-post-terminal"),
                cause: "Background stream failed",
              }),
            ),
          ),
        ),
      inspectTurn: () => Effect.succeed({ status: "unknown" }),
      recovery: {
        register: () => Effect.void,
        suspect: () =>
          Effect.sync(() => {
            suspected++;
          }),
        completed: () =>
          Effect.sync(() => {
            completed++;
          }),
      },
    });
    assert.equal(completed, 1);
    assert.equal(suspected, 0);
    assert.deepEqual(
      result.observed.filter((event) => event.startsWith("run:")),
      ["run:completed"],
    );
  }),
);

it.effect.each([
  {
    runtimeReleased: false,
    name: "settles lost background outcomes when the exact thread probe confirms its drain",
  },
  {
    runtimeReleased: true,
    name: "settles lost background outcomes atomically when recovery confirms runtime release",
  },
])("$name", ({ runtimeReleased }) =>
  Effect.gen(function* () {
    const key = `recover-background-drained:${runtimeReleased}`;
    const ids = backgroundScenarioIds(key);
    const providerInstanceId = ProviderInstanceId.make("codex");
    const completedItemId = TurnItemId.make(`${ids.itemId}:completed-history`);
    const dynamicItemId = TurnItemId.make(`${ids.itemId}:dynamic`);
    const subagentItemIds = { ...ids, itemId: TurnItemId.make(`${ids.itemId}:subagent`) };
    const receipt: OrchestrationV2DomainEvent = {
      id: EventId.make(`${key}:receipt`),
      type: "thread.metadata-updated",
      threadId: ids.threadId,
      occurredAt: yield* DateTime.now,
      payload: { id: ids.threadId } as OrchestrationV2AppThread,
    };
    let registration:
      | Parameters<ThreadRecoveryService.ThreadRecoveryService["Service"]["register"]>[0]
      | undefined;
    let subscriptions = 0;
    let starts = 0;
    const resumedClosed = yield* Deferred.make<void>();
    const result = yield* captureRootRunTermination({
      key,
      shouldFinalizeRun: () => Effect.succeed(true),
      // This row committed before the consumer's lifecycle tracker failed.
      persistedBackgroundEvents: [
        backgroundTurnItemEvent(ids, "dynamic_tool", "running", 3, dynamicItemId),
      ],
      subscribeEvents: () =>
        Effect.sync(() => {
          subscriptions++;
          return {
            events:
              subscriptions === 1
                ? Stream.fromIterable([
                    childThreadCreatedEvent(ids),
                    backgroundTurnItemEvent(
                      ids,
                      "command_execution",
                      "completed",
                      1,
                      completedItemId,
                    ),
                    backgroundTurnItemEvent(ids, "command_execution", "running", 2),
                    {
                      type: "subagent.updated",
                      driver,
                      subagent: makeRunOwnedSubagentFixture({
                        ids,
                        providerInstanceId,
                        childThreadId: ids.childThreadId,
                        driver,
                        status: "running",
                      }),
                    },
                    {
                      type: "turn_item.updated",
                      driver,
                      turnItem: makeRunOwnedSubagentTurnItemFixture({
                        ids: subagentItemIds,
                        providerInstanceId,
                        childThreadId: ids.childThreadId,
                        driver,
                        status: "running",
                      }),
                    },
                    {
                      type: "node.updated",
                      driver,
                      node: makeRunOwnedSubagentChildNodeFixture({ ids, status: "running" }),
                    },
                    {
                      type: "turn_item.updated",
                      driver,
                      turnItem: makeLinkedChildTurnItemFixture({
                        ids,
                        driver,
                        type: "command_execution",
                      }),
                    },
                    backgroundTurnItemEventForRun(
                      ids,
                      RunId.make(`${key}:sibling`),
                      "command_execution",
                      "running",
                      4,
                    ),
                  ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>).pipe(
                    Stream.concat(
                      Stream.fail(
                        new ProviderAdapter.ProviderAdapterEventStreamError({
                          driver,
                          providerSessionId: ProviderSessionId.make(`session:${key}`),
                          cause: "Consumer stopped before recording the root terminal",
                        }),
                      ),
                    ),
                  )
                : Stream.never,
            close: subscriptions === 1 ? Effect.void : Deferred.succeed(resumedClosed, undefined),
          };
        }),
      hasPendingBackgroundWorkForThread: () => Effect.succeed(runtimeReleased),
      inspectTurn: () =>
        Effect.succeed({ status: "terminal", event: rootTerminalEvent(ids, "completed") }),
      startTurn: () =>
        Effect.sync(() => {
          starts++;
        }),
      recovery: {
        register: (value) =>
          Effect.sync(() => {
            registration = value;
          }),
        suspect: () => Effect.void,
        completed: () => Effect.void,
      },
      afterIngestion: Effect.gen(function* () {
        assert.isDefined(registration);
        yield* registration!.finalize(rootTerminalEvent(ids, "completed"), [receipt], {
          runtimeReleased,
        });
        if (!runtimeReleased) yield* Deferred.await(resumedClosed);
      }),
    });
    assert.equal(starts, 1);
    assert.equal(subscriptions, runtimeReleased ? 1 : 2);
    assert.deepEqual(
      result.written.map((item) => [item.id, item.status]).sort(),
      [
        [ids.itemId, "interrupted"],
        [dynamicItemId, "interrupted"],
        [subagentItemIds.itemId, "interrupted"],
        [ids.childItemId, "interrupted"],
      ].sort(),
    );
    assert.isFalse(result.written.some((item) => item.id === completedItemId));
    assert.equal(result.events.filter((event) => event.id === receipt.id).length, 1);
    assert.deepEqual(
      result.observed.filter((value) => value.startsWith("run:")),
      ["run:completed"],
    );
    assert.equal(result.effects.length, 1);
    assert.equal(result.effects[0]?.request.type, "checkpoint.capture");
    assert.isTrue(
      result.events.some(
        (event) =>
          event.type === "provider-thread.updated" &&
          event.payload.id === ids.providerThreadId &&
          event.payload.pendingBackgroundTasks?.length === 0,
      ),
    );
    assert.isTrue(
      result.events.some(
        (event) =>
          event.type === "node.updated" &&
          event.payload.threadId === ids.childThreadId &&
          event.payload.status === "interrupted",
      ),
    );
  }),
);

it.effect.each([
  {
    drainOutcome: "completed",
    name: "reattaches recovery ingestion until live background work reports its real completion",
  },
  {
    drainOutcome: "completion_lost",
    name: "heals a lost completion when the recovered reader observes the exact background drain",
  },
  {
    drainOutcome: "runtime_released",
    name: "settles recovered background rows when the reattached runtime later exits",
  },
  {
    drainOutcome: "recording_failed",
    name: "retains the recovered reader after recording fails and preserves its saved completion",
  },
] as const)("$name", ({ drainOutcome }) =>
  Effect.gen(function* () {
    const completionWasLost =
      drainOutcome === "completion_lost" || drainOutcome === "runtime_released";
    const key = `recover-background-live:${drainOutcome}`;
    const ids = backgroundScenarioIds(key);
    const pending = yield* Ref.make(true);
    const allowCompletion = yield* Deferred.make<void>();
    const resumed = yield* Deferred.make<void>();
    const closed = yield* Deferred.make<void>();
    let registration:
      | Parameters<ThreadRecoveryService.ThreadRecoveryService["Service"]["register"]>[0]
      | undefined;
    let subscriptions = 0;
    let runtimeReleased = false;
    const result = yield* captureRootRunTermination({
      key,
      shouldFinalizeRun: () => Effect.succeed(true),
      failRecordingEvent: (event) =>
        drainOutcome === "recording_failed" &&
        event.type === "turn_item.updated" &&
        event.turnItem.status === "completed",
      subscribeEvents: () =>
        Effect.gen(function* () {
          subscriptions++;
          if (subscriptions === 1) {
            return {
              events: Stream.make(
                backgroundTurnItemEvent(ids, "command_execution", "running", 1),
              ).pipe(
                Stream.concat(
                  Stream.fail(
                    new ProviderAdapter.ProviderAdapterEventStreamError({
                      driver,
                      providerSessionId: ProviderSessionId.make(`session:${key}`),
                      cause: "Original reader failed",
                    }),
                  ),
                ),
              ),
              close: Effect.void,
            };
          }
          yield* Deferred.succeed(resumed, undefined);
          if (drainOutcome === "runtime_released") {
            return {
              events: Stream.fromEffect(
                Deferred.await(allowCompletion).pipe(
                  Effect.andThen(
                    Effect.sync(() => {
                      runtimeReleased = true;
                    }),
                  ),
                ),
              ).pipe(
                Stream.flatMap(() =>
                  Stream.fail(
                    new ProviderAdapter.ProviderAdapterEventStreamError({
                      driver,
                      providerSessionId: ProviderSessionId.make(`session:${key}`),
                      cause: "Reattached provider exited",
                    }),
                  ),
                ),
              ),
              close: Deferred.succeed(closed, undefined),
            };
          }
          return {
            events: Stream.fromEffect(Deferred.await(allowCompletion)).pipe(
              Stream.flatMap(() =>
                completionWasLost
                  ? Stream.empty
                  : Stream.make(backgroundTurnItemEvent(ids, "command_execution", "completed", 2)),
              ),
              Stream.concat(
                Stream.fromEffect(
                  Ref.set(pending, false).pipe(
                    Effect.as({
                      type: "provider_thread.updated",
                      driver,
                      providerThread: makeRecoveryProviderThreadFixture(ids, key),
                    } satisfies ProviderAdapter.ProviderAdapterEvent),
                  ),
                ),
              ),
              Stream.concat(Stream.never),
            ),
            close: Deferred.succeed(closed, undefined),
          };
        }),
      hasPendingBackgroundWorkForThread: () => Ref.get(pending),
      inspectTurn: () =>
        Effect.sync(() => ({
          status: "terminal" as const,
          event: rootTerminalEvent(ids, "completed"),
          ...(runtimeReleased ? { runtimeReleased: true as const } : {}),
        })),
      recovery: {
        register: (value) =>
          Effect.sync(() => {
            registration = value;
          }),
        suspect: () => Effect.void,
        completed: () => Effect.void,
      },
      afterIngestion: Effect.gen(function* () {
        yield* registration!.finalize(rootTerminalEvent(ids, "completed"), [], {
          runtimeReleased: false,
        });
        yield* Deferred.await(resumed);
        assert.isFalse(yield* Deferred.isDone(closed));
        yield* Deferred.succeed(allowCompletion, undefined);
        yield* Deferred.await(closed);
      }),
    });
    assert.equal(subscriptions, 2);
    assert.deepEqual(
      result.observed.filter((value) => value.startsWith("run:")),
      ["run:completed"],
    );
    assert.deepEqual(
      result.written.map((item) => item.status),
      completionWasLost ? ["interrupted"] : [],
    );
    assert.equal(
      result.ingested.filter(
        (event) => event.type === "turn_item.updated" && event.turnItem.status === "completed",
      ).length,
      completionWasLost ? 0 : 1,
    );
  }),
);

it.effect.each(["node_first", "queued_before_reader", "after_pending_marker"] as const)(
  "preserves queued command and tool completions during recovery (%s)",
  (timing) =>
    Effect.gen(function* () {
      const key = `recover-native-order:${timing}`;
      const ids = backgroundScenarioIds(key);
      const toolId = TurnItemId.make(`${ids.itemId}:tool`);
      const pending = yield* Ref.make(true);
      const publication = yield* Semaphore.make(1);
      const queue = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent, Cause.Done>();
      const markerQueued = yield* Deferred.make<void>();
      const allowMarker = yield* Deferred.make<void>();
      const closed = yield* Deferred.make<void>();
      let firstMarker = true;
      let subscriptions = 0;
      let registration:
        | Parameters<ThreadRecoveryService.ThreadRecoveryService["Service"]["register"]>[0]
        | undefined;
      const complete = publication.withPermits(1)(
        Effect.gen(function* () {
          // Codex clears its native tracker before its node/item publications.
          yield* Ref.set(pending, false);
          yield* Queue.offer(queue, {
            type: "node.updated",
            driver,
            node: {
              id: NodeId.make(`${key}:command`),
              threadId: ids.threadId,
              runId: ids.runId,
              providerThreadId: ids.providerThreadId,
              status: "completed",
            } as OrchestrationV2ExecutionNode,
          });
          for (const [type, id] of [
            ["command_execution", ids.itemId],
            ["dynamic_tool", toolId],
          ] as const) {
            const event = backgroundTurnItemEvent(ids, type, "completed", 2, id);
            assert.equal(event.type, "turn_item.updated");
            if (
              event.type !== "turn_item.updated" ||
              (event.turnItem.type !== "command_execution" &&
                event.turnItem.type !== "dynamic_tool")
            )
              return;
            yield* Queue.offer(queue, {
              ...event,
              turnItem: {
                ...event.turnItem,
                output: `${type} real output`,
                ...(event.turnItem.type === "command_execution" ? { exitCode: 0 } : {}),
              },
            });
          }
        }),
      );
      const result = yield* captureRootRunTermination({
        key,
        shouldFinalizeRun: () => Effect.succeed(true),
        subscribeEvents: () =>
          Effect.gen(function* () {
            subscriptions++;
            if (subscriptions === 1)
              return {
                events: Stream.make(
                  backgroundTurnItemEvent(ids, "command_execution", "running", 1),
                  backgroundTurnItemEvent(ids, "dynamic_tool", "running", 1, toolId),
                ).pipe(
                  Stream.concat(
                    Stream.fail(
                      new ProviderAdapter.ProviderAdapterEventStreamError({
                        driver,
                        providerSessionId: ProviderSessionId.make(`session:${key}`),
                        cause: "Reader stopped",
                      }),
                    ),
                  ),
                ),
                close: Effect.void,
              };
            if (timing === "queued_before_reader") yield* complete;
            return {
              events: Stream.fromQueue(queue),
              close: Queue.end(queue).pipe(
                Effect.andThen(Deferred.succeed(closed, undefined)),
                Effect.asVoid,
              ),
              requestDrain: (barrier) =>
                publication.withPermits(1)(
                  Effect.gen(function* () {
                    const captured = yield* barrier.observe;
                    const hold = firstMarker && timing === "after_pending_marker";
                    firstMarker = false;
                    yield* Queue.offer(queue, {
                      type: "events.barrier",
                      driver,
                      after: (hold ? Deferred.await(allowMarker) : Effect.void).pipe(
                        Effect.andThen(barrier.after(captured)),
                      ),
                    });
                    yield* Deferred.succeed(markerQueued, undefined);
                  }),
                ),
            } satisfies ProviderAdapter.ProviderAdapterEventSubscription;
          }),
        hasPendingBackgroundWorkForThread: () => Ref.get(pending),
        inspectTurn: () =>
          Effect.succeed({ status: "terminal", event: rootTerminalEvent(ids, "completed") }),
        recovery: {
          register: (value) =>
            Effect.sync(() => {
              registration = value;
            }),
          suspect: () => Effect.void,
          completed: () => Effect.void,
        },
        afterIngestion: Effect.gen(function* () {
          yield* registration!.finalize(rootTerminalEvent(ids, "completed"), [], {
            runtimeReleased: false,
          });
          if (timing !== "queued_before_reader") {
            yield* Deferred.await(markerQueued);
            assert.isFalse(yield* Deferred.isDone(closed));
            yield* complete;
            yield* Deferred.succeed(allowMarker, undefined);
          }
          yield* Deferred.await(closed);
        }),
      });
      assert.isEmpty(result.written);
      const completions = result.ingested.flatMap((event) =>
        event.type === "turn_item.updated" && event.turnItem.status === "completed"
          ? [event.turnItem]
          : [],
      );
      assert.deepEqual(
        completions.map((item) => item.id),
        [ids.itemId, toolId],
      );
      assert.deepEqual(
        completions.map((item) =>
          item.type === "command_execution" || item.type === "dynamic_tool" ? item.output : null,
        ),
        ["command_execution real output", "dynamic_tool real output"],
      );
      assert.equal(
        completions[0]?.type === "command_execution" ? completions[0].exitCode : null,
        0,
      );
    }),
);

it.effect.each([
  ...(["failed", "interrupted", "cancelled"] as const).flatMap((status) => [
    { status, outcome: "completion_lost" as const },
    { status, outcome: "queued_completions" as const },
    { status, outcome: "unknown_probe" as const },
  ]),
  { status: "failed" as const, outcome: "settlement_retry" as const },
  { status: "failed" as const, outcome: "settlement_owner_lost" as const },
  { status: "failed" as const, outcome: "settlement_shutdown" as const },
])("drains retained $status roots after recording fails ($outcome)", ({ status, outcome }) =>
  Effect.gen(function* () {
    const key = `recover-retained-terminal:${status}:${outcome}`;
    const retriesSettlement =
      outcome === "settlement_retry" ||
      outcome === "settlement_owner_lost" ||
      outcome === "settlement_shutdown";
    const completionWasLost = outcome === "completion_lost" || retriesSettlement;
    const ids = backgroundScenarioIds(key);
    const providerInstanceId = ProviderInstanceId.make("codex");
    const now = yield* DateTime.now;
    const parentProvider = makeRecoveryProviderThreadFixture(ids, key);
    const childProvider = {
      ...parentProvider,
      id: ProviderThreadId.make(`${ids.providerThreadId}:child`),
      appThreadId: ids.childThreadId,
      firstRunOrdinal: null,
      lastRunOrdinal: null,
      forkedFrom: { providerThreadId: parentProvider.id, providerTurnId: ids.rootProviderTurnId },
    } satisfies OrchestrationV2ProviderThread;
    const nativeParent = {
      ...makeRunOwnedSubagentFixture({
        ids,
        providerInstanceId,
        childThreadId: ids.childThreadId,
        driver,
        status: "running",
      }),
      providerThreadId: childProvider.id,
    };
    const parentNode = makeRunOwnedSubagentNodeFixture({ ids, status: "running" });
    const parentItem = {
      ...makeRunOwnedSubagentTurnItemFixture({
        ids: { ...ids, itemId: TurnItemId.make(`${ids.itemId}:subagent`) },
        providerInstanceId,
        childThreadId: ids.childThreadId,
        driver,
        status: "running",
      }),
      providerThreadId: childProvider.id,
    };
    const childNode = {
      ...makeRunOwnedSubagentChildNodeFixture({ ids, status: "running" }),
      providerThreadId: childProvider.id,
    };
    const linkedChildItem = makeLinkedChildTurnItemFixture({
      ids,
      driver,
      type: "command_execution",
    });
    if (linkedChildItem.type !== "command_execution")
      return yield* Effect.die("Expected a native child command");
    const childItem = { ...linkedChildItem, providerThreadId: childProvider.id };
    const commandItem = {
      ...childItem,
      id: ids.itemId,
      threadId: ids.threadId,
      runId: ids.runId,
      nodeId: ids.rootNodeId,
      providerThreadId: ids.providerThreadId,
      providerTurnId: ids.rootProviderTurnId,
      input: "command",
    } satisfies Extract<OrchestrationV2TurnItem, { type: "command_execution" }>;
    const toolItem = {
      ...commandItem,
      id: TurnItemId.make(`${ids.itemId}:tool`),
      type: "dynamic_tool",
      toolName: "example_tool",
      input: { value: "work" },
    } satisfies Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }>;
    const savedHistory = {
      ...commandItem,
      id: TurnItemId.make(`${ids.itemId}:saved-history`),
      status: "completed",
      completedAt: now,
      output: "Previously saved output",
      exitCode: 0,
    } satisfies OrchestrationV2TurnItem;
    const savedChildHistory = {
      ...savedHistory,
      id: TurnItemId.make(`${ids.childItemId}:saved-history`),
      threadId: ids.childThreadId,
      runId: null,
      nodeId: childNode.id,
      providerThreadId: childProvider.id,
      providerTurnId: null,
    };
    const completedDuringBackoff = {
      ...toolItem,
      status: "completed",
      completedAt: now,
      output: "Tool output saved during settlement retry",
    } satisfies OrchestrationV2TurnItem;
    const queue = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent, Cause.Done>();
    const publication = yield* Semaphore.make(1);
    const probe = yield* Ref.make<"pending" | "unknown" | "drained">(
      outcome === "unknown_probe" ? "unknown" : "pending",
    );
    const commandPersisted = yield* Deferred.make<void>();
    const firstMarkerConsumed = yield* Deferred.make<void>();
    const drainedMarkerConsumed = yield* Deferred.make<void>();
    const firstWriteFailed = yield* Deferred.make<void>();
    const secondWriteFailed = yield* Deferred.make<void>();
    const settlementCommitted = yield* Deferred.make<void>();
    const closed = yield* Deferred.make<void>();
    let settlementWrites = 0;
    const attemptedSettlementItemIds: TurnItemId[][] = [];
    let starts = 0;
    let ownerRevoked = false;
    let shuttingDown = false;
    let firstMarker = true;
    let subscriptions = 0;
    let registration:
      | Parameters<ThreadRecoveryService.ThreadRecoveryService["Service"]["register"]>[0]
      | undefined;
    const complete = publication.withPermits(1)(
      Effect.gen(function* () {
        // Native completion clears the tracker before emitting multiple
        // node/item updates. The marker uses the same publication permit.
        yield* Ref.set(probe, "drained");
        yield* Queue.offerAll(queue, [
          {
            type: "node.updated",
            driver,
            node: { ...parentNode, status: "completed", completedAt: now },
          },
          {
            type: "turn_item.updated",
            driver,
            turnItem: {
              ...commandItem,
              status: "completed",
              completedAt: now,
              output: "Real command output",
              exitCode: 0,
            },
          },
          {
            type: "turn_item.updated",
            driver,
            turnItem: {
              ...toolItem,
              status: "completed",
              completedAt: now,
              output: "Real tool output",
            },
          },
          {
            type: "subagent.updated",
            driver,
            subagent: {
              ...nativeParent,
              status: "completed",
              completedAt: now,
              result: "Real child result",
            },
          },
          {
            type: "turn_item.updated",
            driver,
            turnItem: {
              ...parentItem,
              status: "completed",
              completedAt: now,
              result: "Real child result",
            },
          },
          {
            type: "node.updated",
            driver,
            node: { ...childNode, status: "completed", completedAt: now },
          },
          {
            type: "turn_item.updated",
            driver,
            turnItem: {
              ...childItem,
              status: "completed",
              completedAt: now,
              output: "Real child output",
              exitCode: 0,
            },
          },
        ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>);
      }),
    );
    const terminal = rootTerminalEvent(ids, status);
    const result = yield* captureRootRunTermination({
      key,
      shouldFinalizeRun: () => Effect.succeed(true),
      startTurn: () =>
        Effect.sync(() => {
          starts++;
        }),
      isShuttingDown: Effect.sync(() => shuttingDown),
      ...(retriesSettlement
        ? {
            wrapWriteIfProviderThreadOwner:
              (write: EventSink.EventSinkV2Shape["writeIfProviderThreadOwner"]) =>
              (payload: Parameters<EventSink.EventSinkV2Shape["writeIfProviderThreadOwner"]>[0]) =>
                Effect.gen(function* () {
                  if (payload.guardRecoveredBackground === undefined) return yield* write(payload);
                  settlementWrites++;
                  attemptedSettlementItemIds.push(
                    payload.events.flatMap((event) =>
                      event.type === "turn-item.updated" ? [event.payload.id] : [],
                    ),
                  );
                  assert.isTrue(yield* Deferred.isDone(drainedMarkerConsumed));
                  if (settlementWrites === 1) {
                    yield* Deferred.succeed(firstWriteFailed, undefined);
                    return yield* new EventSink.EventSinkWriteError({
                      eventCount: payload.events.length,
                      cause: "Settlement commit unavailable",
                    });
                  }
                  if (settlementWrites === 2 && outcome === "settlement_retry") {
                    yield* Deferred.succeed(secondWriteFailed, undefined);
                    return yield* Effect.die("SQL settlement commit failed");
                  }
                  if (ownerRevoked) return { committed: false, storedEvents: [] };
                  const committed = yield* write(payload);
                  yield* Deferred.succeed(settlementCommitted, undefined);
                  return committed;
                }),
          }
        : {}),
      // The tool and native child were saved without reaching the failed
      // reader's tracker or routing state. No child-created event is replayed.
      persistedBackgroundEvents: [
        { type: "turn_item.updated", driver, turnItem: toolItem },
        { type: "turn_item.updated", driver, turnItem: savedHistory },
        { type: "turn_item.updated", driver, turnItem: savedChildHistory },
        { type: "provider_thread.updated", driver, providerThread: childProvider },
        { type: "node.updated", driver, node: childNode },
        { type: "turn_item.updated", driver, turnItem: childItem },
      ],
      onIngested: (event) =>
        event.type === "turn_item.updated" && event.turnItem.id === commandItem.id
          ? Deferred.succeed(commandPersisted, undefined).pipe(Effect.asVoid)
          : Effect.void,
      failRecordingEvent: (event) =>
        event.type === "turn_item.updated" &&
        event.turnItem.id === commandItem.id &&
        event.turnItem.status === "running",
      subscribeEvents: () =>
        Effect.gen(function* () {
          subscriptions++;
          if (subscriptions === 1)
            return {
              events: Stream.make(
                { type: "subagent.updated", driver, subagent: nativeParent },
                { type: "node.updated", driver, node: parentNode },
                { type: "turn_item.updated", driver, turnItem: parentItem },
                { type: "turn_item.updated", driver, turnItem: commandItem },
              ),
              close: Effect.void,
            };
          if (outcome === "queued_completions") yield* complete;
          return {
            events: Stream.fromQueue(queue),
            close: Queue.end(queue).pipe(
              Effect.andThen(Deferred.succeed(closed, undefined)),
              Effect.asVoid,
            ),
            requestDrain: (barrier) =>
              publication.withPermits(1)(
                Effect.gen(function* () {
                  const captured = yield* barrier.observe;
                  const first = firstMarker;
                  firstMarker = false;
                  yield* Queue.offer(queue, {
                    type: "events.barrier",
                    driver,
                    after: barrier
                      .after(captured)
                      .pipe(
                        Effect.andThen(
                          first ? Deferred.succeed(firstMarkerConsumed, undefined) : Effect.void,
                        ),
                        Effect.andThen(
                          captured === "drained"
                            ? Deferred.succeed(drainedMarkerConsumed, undefined)
                            : Effect.void,
                        ),
                        Effect.asVoid,
                      ),
                  });
                }),
              ),
          } satisfies ProviderAdapter.ProviderAdapterEventSubscription;
        }),
      hasPendingBackgroundWorkForThread: () =>
        Ref.get(probe).pipe(
          Effect.flatMap((state) =>
            state === "unknown"
              ? Effect.die("Native probe unavailable")
              : Effect.succeed(state === "pending"),
          ),
        ),
      inspectTurn: () => Effect.succeed({ status: "terminal", event: terminal }),
      recovery: {
        register: (value) =>
          Effect.sync(() => {
            registration = value;
          }),
        suspect: () => Effect.void,
        completed: () => Effect.void,
      },
      afterIngestion: (persist) =>
        Effect.gen(function* () {
          yield* Deferred.await(commandPersisted);
          const registered = registration;
          if (registered === undefined) return yield* Effect.die("Recovery was not registered");
          const inspection = yield* registered.inspect;
          assert.equal(inspection.status, "terminal");
          if (inspection.status !== "terminal")
            return yield* Effect.die("Expected retained terminal");
          assert.equal(inspection.event.status, status);
          yield* registered.finalize(inspection.event, [], { runtimeReleased: false });
          if (outcome !== "queued_completions") {
            yield* Deferred.await(firstMarkerConsumed);
            assert.isFalse(yield* Deferred.isDone(closed));
            if (outcome === "unknown_probe") yield* complete;
            else
              yield* publication.withPermits(1)(
                Ref.set(probe, "drained").pipe(
                  Effect.andThen(
                    Queue.offer(queue, {
                      type: "provider_thread.updated",
                      driver,
                      providerThread: parentProvider,
                    }),
                  ),
                ),
              );
          }
          if (retriesSettlement) {
            yield* Deferred.await(firstWriteFailed);
            assert.isFalse(yield* Deferred.isDone(closed));
            // No more native events are emitted after the drained marker.
            // The ordered consumer must retry without another routing wakeup.
            ownerRevoked = outcome === "settlement_owner_lost";
            shuttingDown = outcome === "settlement_shutdown";
            if (outcome === "settlement_retry")
              yield* persist([
                { type: "turn_item.updated", driver, turnItem: completedDuringBackoff },
              ]);
            yield* TestClock.adjust("999 millis");
            assert.equal(settlementWrites, 1);
            yield* TestClock.adjust("1 millis");
            if (outcome === "settlement_retry") {
              yield* Deferred.await(secondWriteFailed);
              assert.isFalse(yield* Deferred.isDone(closed));
              yield* TestClock.adjust("1999 millis");
              assert.equal(settlementWrites, 2);
              yield* TestClock.adjust("1 millis");
              yield* Deferred.await(settlementCommitted);
            }
          }
          yield* Deferred.await(closed);
        }),
    });
    const ownedItemIds = new Set([commandItem.id, toolItem.id, parentItem.id, childItem.id]);
    assert.equal(subscriptions, 2);
    assert.equal(starts, 1);
    if (retriesSettlement) {
      assert.equal(
        settlementWrites,
        outcome === "settlement_retry" ? 3 : outcome === "settlement_owner_lost" ? 2 : 1,
      );
      assert.equal(yield* Deferred.isDone(settlementCommitted), outcome === "settlement_retry");
      const expectedIds = [...ownedItemIds].sort();
      assert.deepEqual(attemptedSettlementItemIds[0]?.toSorted(), expectedIds);
      if (outcome === "settlement_retry") {
        assert.deepEqual(
          attemptedSettlementItemIds.slice(1).map((itemIds) => itemIds.toSorted()),
          [
            expectedIds.filter((id) => id !== toolItem.id),
            expectedIds.filter((id) => id !== toolItem.id),
          ],
        );
        const saved = result.durable.findLast(
          (event) => event.type === "turn_item.updated" && event.turnItem.id === toolItem.id,
        );
        assert.deepEqual(
          saved?.type === "turn_item.updated" ? saved.turnItem : undefined,
          completedDuringBackoff,
        );
      }
    }
    assert.deepEqual(
      result.observed.filter((value) => value.startsWith("run:")),
      [`run:${status}`],
    );
    assert.deepEqual(
      result.effects.map(({ request }) => request),
      [
        {
          type: "checkpoint.capture",
          runId: ids.runId,
          scopeId: CheckpointScopeId.make(`checkpoint-scope:${key}`),
        },
      ],
    );
    assert.deepEqual(
      result.written
        .filter((item) => ownedItemIds.has(item.id))
        .map((item) => [item.id, item.status])
        .sort(),
      outcome === "completion_lost"
        ? [...ownedItemIds].map((id) => [id, "interrupted"]).sort()
        : outcome === "settlement_retry"
          ? [...ownedItemIds]
              .filter((id) => id !== toolItem.id)
              .map((id) => [id, "interrupted"])
              .sort()
          : [],
    );
    assert.isFalse(
      result.written.some(
        (item) => item.id === savedHistory.id || item.id === savedChildHistory.id,
      ),
    );
    for (const history of [savedHistory, savedChildHistory]) {
      const saved = result.durable.findLast(
        (event) => event.type === "turn_item.updated" && event.turnItem.id === history.id,
      );
      assert.deepEqual(saved?.type === "turn_item.updated" ? saved.turnItem : undefined, history);
    }
    if (!completionWasLost) {
      const completions = result.ingested.flatMap((event) =>
        event.type === "turn_item.updated" &&
        event.turnItem.status === "completed" &&
        ownedItemIds.has(event.turnItem.id)
          ? [event.turnItem]
          : [],
      );
      assert.deepEqual(
        completions.map((item) => item.id),
        [...ownedItemIds],
      );
      assert.deepEqual(
        completions.flatMap((item) =>
          item.type === "command_execution" || item.type === "dynamic_tool" ? [item.output] : [],
        ),
        ["Real command output", "Real tool output", "Real child output"],
      );
      assert.isTrue(
        result.ingested.some(
          (event) =>
            event.type === "node.updated" &&
            event.node.id === childNode.id &&
            event.node.status === "completed",
        ),
      );
    }
  }).pipe(Effect.provide(TestClock.layer())),
);

it.effect.each(
  (["codex", "claudeAgent"] as const).flatMap((provider) => [
    { provider, lifecycle: "confirmed_release" as const },
    { provider, lifecycle: "stale_subscription" as const },
    { provider, lifecycle: "server_shutdown" as const },
  ]),
)("preserves native child ownership across $lifecycle ($provider)", ({ provider, lifecycle }) =>
  Effect.gen(function* () {
    const key = `native-child:${provider}:${lifecycle}`;
    const ids = backgroundScenarioIds(key);
    const fixtureDriver = ProviderDriverKind.make(provider);
    const providerInstanceId = ProviderInstanceId.make(provider);
    const parentProvider = makeRecoveryProviderThreadFixture(ids, key, {
      driver: fixtureDriver,
      providerInstanceId,
    });
    const childProvider = {
      ...parentProvider,
      id: ProviderThreadId.make(`${ids.providerThreadId}:child`),
      appThreadId: ids.childThreadId,
      firstRunOrdinal: null,
      lastRunOrdinal: null,
      nativeThreadRef: {
        driver: fixtureDriver,
        nativeId: `native-child:${key}`,
        strength: "strong" as const,
      },
      forkedFrom: { providerThreadId: parentProvider.id, providerTurnId: ids.rootProviderTurnId },
    } satisfies OrchestrationV2ProviderThread;
    const nativeParent = {
      ...makeRunOwnedSubagentFixture({
        ids,
        providerInstanceId,
        childThreadId: ids.childThreadId,
        driver: fixtureDriver,
        status: "running",
      }),
      providerThreadId: provider === "codex" ? childProvider.id : parentProvider.id,
    };
    const subagentIds = { ...ids, itemId: TurnItemId.make(`${ids.itemId}:subagent`) };
    const parentItem = {
      ...makeRunOwnedSubagentTurnItemFixture({
        ids: subagentIds,
        providerInstanceId,
        childThreadId: ids.childThreadId,
        driver: fixtureDriver,
        status: "running",
      }),
      providerThreadId: nativeParent.providerThreadId,
    };
    // Both adapters create a local root with no cross-thread parent node.
    // Codex binds it to a child provider; Claude shares the parent's query.
    const childNode = {
      ...makeRunOwnedSubagentChildNodeFixture({ ids, status: "running" }),
      providerThreadId: provider === "codex" ? childProvider.id : null,
    } satisfies OrchestrationV2ExecutionNode;
    const linkedChildItem = makeLinkedChildTurnItemFixture({
      ids,
      driver: fixtureDriver,
      type: "command_execution",
    });
    if (linkedChildItem.type !== "command_execution")
      return yield* Effect.die("Expected a native child command");
    const childItem = {
      ...linkedChildItem,
      providerThreadId: childNode.providerThreadId,
    } satisfies Extract<OrchestrationV2TurnItem, { type: "command_execution" }>;
    const terminal = { ...rootTerminalEvent(ids, "completed"), driver: fixtureDriver };
    const initial: ProviderAdapter.ProviderAdapterEvent[] = (
      [
        childThreadCreatedEvent(ids),
        ...(provider === "codex"
          ? [
              {
                type: "provider_thread.updated",
                driver: fixtureDriver,
                providerThread: childProvider,
              } as const,
            ]
          : []),
        backgroundTurnItemEvent(ids, "command_execution", "running", 1),
        { type: "subagent.updated", driver: fixtureDriver, subagent: nativeParent },
        {
          type: "node.updated",
          driver: fixtureDriver,
          node: makeRunOwnedSubagentNodeFixture({ ids, status: "running" }),
        },
        { type: "turn_item.updated", driver: fixtureDriver, turnItem: parentItem },
        { type: "node.updated", driver: fixtureDriver, node: childNode },
        { type: "turn_item.updated", driver: fixtureDriver, turnItem: childItem },
      ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>
    ).map((event) => ({ ...event, driver: fixtureDriver }));
    let registration:
      | Parameters<ThreadRecoveryService.ThreadRecoveryService["Service"]["register"]>[0]
      | undefined;
    let subscriptions = 0;
    let released = lifecycle === "server_shutdown";
    const replacementClosed = yield* Deferred.make<void>();
    const result = yield* captureRootRunTermination({
      key,
      providerDriver: fixtureDriver,
      shouldFinalizeRun: () => Effect.succeed(true),
      subscribeEvents: () =>
        Effect.sync(() => {
          subscriptions++;
          if (subscriptions > 1) {
            released = true;
            return { events: Stream.empty, close: Deferred.succeed(replacementClosed, undefined) };
          }
          return {
            events:
              lifecycle === "server_shutdown"
                ? Stream.fromIterable([...initial, terminal])
                : Stream.fromIterable(initial).pipe(
                    Stream.concat(
                      Stream.fail(
                        new ProviderAdapter.ProviderAdapterEventStreamError({
                          driver: fixtureDriver,
                          providerSessionId: parentProvider.providerSessionId!,
                          cause: "Original reader stopped",
                        }),
                      ),
                    ),
                  ),
            close: Effect.void,
          };
        }),
      isShuttingDown: Effect.succeed(lifecycle === "server_shutdown"),
      inspectTurn: () =>
        Effect.sync(() => ({
          status: "terminal" as const,
          event: terminal,
          ...(released ? { runtimeReleased: true as const } : {}),
        })),
      recovery: {
        register: (value) =>
          Effect.sync(() => {
            registration = value;
          }),
        suspect: () => Effect.void,
        completed: () => Effect.void,
      },
      afterIngestion: Effect.gen(function* () {
        if (lifecycle === "server_shutdown") return;
        if (lifecycle === "confirmed_release") released = true;
        const inspection = yield* registration!.inspect;
        assert.equal(inspection.status, "terminal");
        if (inspection.status !== "terminal") return;
        assert.equal(inspection.runtimeReleased === true, lifecycle === "confirmed_release");
        yield* registration!.finalize(inspection.event, [], {
          runtimeReleased: lifecycle === "confirmed_release",
        });
        if (lifecycle === "stale_subscription") yield* Deferred.await(replacementClosed);
      }),
    });
    assert.equal(subscriptions, lifecycle === "stale_subscription" ? 2 : 1);
    assert.deepEqual(
      result.written.map((item) => [item.id, item.status]).sort(),
      lifecycle === "server_shutdown"
        ? []
        : [
            [ids.itemId, "interrupted"],
            [subagentIds.itemId, "interrupted"],
            [ids.childItemId, "interrupted"],
          ].sort(),
    );
    assert.equal(
      result.events.some(
        (event) =>
          event.type === "node.updated" &&
          event.payload.id === childNode.id &&
          event.payload.status === "interrupted" &&
          event.payload.parentNodeId === null,
      ),
      lifecycle !== "server_shutdown",
    );
    assert.deepEqual(
      result.observed.filter((value) => value.startsWith("run:")),
      ["run:completed"],
    );
  }),
);

it.effect("keeps durable-only background rows open after an unknown captured probe", () =>
  Effect.gen(function* () {
    const key = "recover-durable-only-unknown";
    const ids = backgroundScenarioIds(key);
    const queue = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent, Cause.Done>();
    const unknownObserved = yield* Deferred.make<void>();
    const closed = yield* Deferred.make<void>();
    let released = false;
    let subscriptions = 0;
    let registration:
      | Parameters<ThreadRecoveryService.ThreadRecoveryService["Service"]["register"]>[0]
      | undefined;
    const result = yield* captureRootRunTermination({
      key,
      shouldFinalizeRun: () => Effect.succeed(true),
      persistedBackgroundEvents: [backgroundTurnItemEvent(ids, "command_execution", "running", 1)],
      subscribeEvents: () =>
        Effect.sync(() => {
          subscriptions++;
          if (subscriptions === 1)
            return {
              events: Stream.fail(
                new ProviderAdapter.ProviderAdapterEventStreamError({
                  driver,
                  providerSessionId: ProviderSessionId.make(`session:${key}`),
                  cause: "Tracker never ran",
                }),
              ),
              close: Effect.void,
            };
          return {
            events: Stream.fromQueue(queue),
            close: Deferred.succeed(closed, undefined),
            requestDrain: (barrier) =>
              Effect.gen(function* () {
                const captured = yield* barrier.observe;
                assert.equal(captured, "unknown");
                yield* Queue.offer(queue, {
                  type: "events.barrier",
                  driver,
                  after: barrier
                    .after(captured)
                    .pipe(Effect.andThen(Deferred.succeed(unknownObserved, undefined))),
                });
              }),
          } satisfies ProviderAdapter.ProviderAdapterEventSubscription;
        }),
      hasPendingBackgroundWorkForThread: () => Effect.die("Probe unavailable"),
      inspectTurn: () =>
        Effect.sync(() => ({
          status: "terminal" as const,
          event: rootTerminalEvent(ids, "completed"),
          ...(released ? { runtimeReleased: true as const } : {}),
        })),
      recovery: {
        register: (value) =>
          Effect.sync(() => {
            registration = value;
          }),
        suspect: () => Effect.void,
        completed: () => Effect.void,
      },
      afterIngestion: Effect.gen(function* () {
        yield* registration!.finalize(rootTerminalEvent(ids, "completed"), [], {
          runtimeReleased: false,
        });
        yield* Deferred.await(unknownObserved);
        assert.isFalse(yield* Deferred.isDone(closed));
        released = true;
        yield* Queue.end(queue);
        yield* Deferred.await(closed);
      }),
    });
    assert.deepEqual(
      result.written.map((item) => item.status),
      ["interrupted"],
    );
    assert.equal(subscriptions, 2);
  }),
);

it.effect(
  "settles native background rows after an ordinary completed reader loses its runtime",
  () =>
    Effect.gen(function* () {
      const key = "ordinary-terminal-background-release";
      const ids = backgroundScenarioIds(key);
      const providerInstanceId = ProviderInstanceId.make("codex");
      const toolId = TurnItemId.make(`${ids.itemId}:tool`);
      const subagentIds = { ...ids, itemId: TurnItemId.make(`${ids.itemId}:subagent`) };
      const result = yield* captureRootRunTermination({
        key,
        shouldFinalizeRun: () => Effect.succeed(true),
        events: () =>
          Stream.fromIterable([
            childThreadCreatedEvent(ids),
            backgroundTurnItemEvent(ids, "command_execution", "running", 1),
            backgroundTurnItemEvent(ids, "dynamic_tool", "running", 2, toolId),
            {
              type: "subagent.updated",
              driver,
              subagent: makeRunOwnedSubagentFixture({
                ids,
                providerInstanceId,
                childThreadId: ids.childThreadId,
                driver,
                status: "running",
              }),
            },
            {
              type: "turn_item.updated",
              driver,
              turnItem: makeRunOwnedSubagentTurnItemFixture({
                ids: subagentIds,
                providerInstanceId,
                childThreadId: ids.childThreadId,
                driver,
                status: "running",
              }),
            },
            {
              type: "node.updated",
              driver,
              node: makeRunOwnedSubagentChildNodeFixture({ ids, status: "running" }),
            },
            {
              type: "turn_item.updated",
              driver,
              turnItem: makeLinkedChildTurnItemFixture({ ids, driver, type: "command_execution" }),
            },
            rootTerminalEvent(ids, "completed"),
          ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>).pipe(
            Stream.concat(
              Stream.fail(
                new ProviderAdapter.ProviderAdapterEventStreamError({
                  driver,
                  providerSessionId: ProviderSessionId.make(`session:${key}`),
                  cause: "Runtime released after root completion",
                }),
              ),
            ),
          ),
        inspectTurn: () =>
          Effect.succeed({
            status: "terminal",
            event: rootTerminalEvent(ids, "completed"),
            runtimeReleased: true,
          }),
      });
      assert.deepEqual(
        result.written.map((item) => [item.id, item.status]).sort(),
        [
          [ids.itemId, "interrupted"],
          [toolId, "interrupted"],
          [subagentIds.itemId, "interrupted"],
          [ids.childItemId, "interrupted"],
        ].sort(),
      );
      assert.deepEqual(
        result.observed.filter((value) => value.startsWith("run:")),
        ["run:completed"],
      );
      assert.equal(result.effects.length, 1);
    }),
);

it.effect.each([
  "inherited-interruption",
  "registration-error",
  "registration-interruption",
  "start-interruption",
  "start-error",
  "start-refused",
] as const)("releases startup reader ownership on %s", (phase) =>
  Effect.gen(function* () {
    const closed = yield* Ref.make(false);
    const ownershipChecks = yield* Ref.make(0);
    const entered = yield* Deferred.make<void>();
    const hold = Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never));
    const operation = captureRootRunTermination({
      key: `reader-startup-${phase}`,
      shouldFinalizeRun: () => Effect.succeed(true),
      subscribeEvents: () => Effect.succeed({ events: Stream.never, close: Ref.set(closed, true) }),
      ...(phase === "inherited-interruption"
        ? { loadInheritedBackgroundTurnItems: () => hold }
        : {}),
      ...(phase.startsWith("registration")
        ? {
            inspectTurn: () => Effect.succeed({ status: "unknown" as const }),
            recovery: {
              register: () =>
                phase === "registration-error" ? Effect.die("registration failed") : hold,
            },
          }
        : {}),
      ...(phase === "start-refused"
        ? {
            shouldStartProviderTurn: () =>
              Ref.modify(ownershipChecks, (checks) => [checks === 0, checks + 1] as const),
          }
        : {}),
      ...(phase.startsWith("start")
        ? {
            startTurn: () => (phase === "start-error" ? Effect.die("provider start failed") : hold),
          }
        : {}),
    });
    if (phase.endsWith("interruption")) {
      const starting = yield* operation.pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      yield* Fiber.interrupt(starting);
    } else {
      const result = yield* Effect.exit(operation);
      assert.equal(
        result._tag,
        phase === "start-error" || phase === "start-refused" ? "Success" : "Failure",
      );
    }
    assert.isTrue(
      yield* Ref.get(closed),
      "an acquired reader must release even before its consumer starts",
    );
  }),
);

it.effect.each(["error", "interruption"] as const)(
  "releases a resumed reader when recovery normalization ends with %s",
  (ending) =>
    Effect.gen(function* () {
      const key = `resumed-reader-${ending}`;
      const ids = backgroundScenarioIds(key);
      const entered = yield* Deferred.make<void>();
      const closed = yield* Ref.make<ReadonlySet<number>>(new Set());
      let count = 0;
      let registration:
        | Parameters<ThreadRecoveryService.ThreadRecoveryService["Service"]["register"]>[0]
        | undefined;
      yield* captureRootRunTermination({
        key,
        shouldFinalizeRun: () => Effect.succeed(true),
        inspectTurn: () => Effect.succeed({ status: "unknown" as const }),
        subscribeEvents: () =>
          Effect.sync(() => {
            const reader = ++count;
            return {
              events:
                reader === 1
                  ? Stream.fail(
                      new ProviderAdapter.ProviderAdapterEventStreamError({
                        driver,
                        providerSessionId: ProviderSessionId.make(key),
                        cause: "reader stopped",
                      }),
                    )
                  : Stream.never,
              close: Ref.update(closed, (current) => new Set(current).add(reader)),
            };
          }),
        normalize: () =>
          ending === "error"
            ? Effect.die("normalization failed")
            : Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
        recovery: {
          register: (value) =>
            Effect.sync(() => {
              registration = value;
            }),
          suspect: () => Effect.void,
        },
        afterIngestion: Effect.gen(function* () {
          const recovering = registration!.finalize(rootTerminalEvent(ids, "completed"), [], {
            runtimeReleased: false,
          });
          if (ending === "error") assert.equal((yield* Effect.exit(recovering))._tag, "Failure");
          else {
            const fiber = yield* recovering.pipe(Effect.forkChild);
            yield* Deferred.await(entered);
            yield* Fiber.interrupt(fiber);
          }
          assert.isTrue((yield* Ref.get(closed)).has(2));
        }),
      });
      assert.equal(count, 2);
      assert.deepEqual([...(yield* Ref.get(closed))], [1, 2]);
    }),
);
