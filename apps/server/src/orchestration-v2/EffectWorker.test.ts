import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointScopeId,
  CommandId,
  MessageId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
  ProjectId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { VcsProcessExitError } from "@t3tools/contracts/vcs";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as SqlError from "effect/sql/SqlError";
import * as TestClock from "effect/testing/TestClock";
import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CheckpointRollbackService from "./CheckpointRollbackService.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as DelegateLaunches from "./DelegateLaunches.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderTurnControlService from "./ProviderTurnControlService.ts";
import * as ProviderTurnStartService from "./ProviderTurnStartService.ts";
import * as ResourceCleanupService from "./ResourceCleanupService.ts";
import * as RunFinalizationService from "./RunFinalizationService.ts";
import * as RuntimeRequestService from "./RuntimeRequestService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import { makePersistenceLayers } from "../../testkit/PersistenceLayers.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentPauseError } from "@t3tools/contracts/environmentPause";
import {
  UpdateDrainAdmissionError,
  UpdateDrainRequestId,
  UpdateDrainTargetVersion,
} from "@t3tools/contracts/updateDrain";
import {
  OrchestratorDispatchError,
  PullRequestWatchDeliveryAuthorization,
} from "./Orchestrator.ts";
import * as IncomingMessageSummaryService from "./IncomingMessageSummaryService.ts";
import * as ServerConfig from "../config.ts";
import * as PauseStore from "../environment/EnvironmentPauseStore.ts";

const threadId = ThreadId.make("thread:effect-worker-restart");
const providerThreadId = ProviderThreadId.make("provider-thread:effect-worker-restart");
const oldSessionId = ProviderSessionId.make("provider-session:effect-worker-restart:old");
const providerTurnId = ProviderTurnId.make("provider-turn:effect-worker-restart");
const runId = RunId.make("run:effect-worker-restart");
const { layerAll: layerPersistence } = makePersistenceLayers();

function runningEffect(now: DateTime.Utc): Omit<EffectOutbox.OrchestrationEffectV2, "request"> {
  const timestamp = DateTime.formatIso(now);
  return {
    id: "effect:executor",
    commandId: CommandId.make("command:executor"),
    threadId,
    status: "running",
    attemptCount: 1,
    availableAt: timestamp,
    leaseOwner: "test-worker",
    createdAt: timestamp,
    updatedAt: timestamp,
    completedAt: null,
    lastError: null,
  };
}

function makeExecutorLayer(input: {
  readonly continueAfterRestart?: boolean;
  readonly rollback?: CheckpointRollbackService.CheckpointRollbackServiceV2Shape["execute"];
  readonly steer?: ProviderTurnControlService.ProviderTurnControlServiceV2Shape["steer"];
  readonly cleanup?: Layer.Layer<never>;
  readonly decorateThreads?: (
    threads: ThreadManagementService.ThreadManagementService["Service"],
  ) => ThreadManagementService.ThreadManagementService["Service"];
  readonly outbox?: EffectOutbox.EffectOutboxV2Shape;
  readonly start?: ProviderTurnStartService.ProviderTurnStartServiceV2Shape["start"];
}) {
  // Receipt tests already supply a file database. Run setup for this separate
  // in-memory runtime instead of sharing the file database's migration layer.
  const layerDatabase = Layer.fresh(SqlitePersistence.layerMemory);
  const baseRuntime = ProviderReplayHarness.layerWithRegistry(
    { name: "effect-worker-executor" },
    ProviderAdapterRegistry.layerFromAdapters([]),
    {
      databaseLayer: layerDatabase,
      runEffectWorker: false,
      settings:
        input.continueAfterRestart === true ? { continueThreadsAfterServerUpdate: true } : {},
    },
  );
  const decoratedThreads = Layer.effect(
    ThreadManagementService.ThreadManagementService,
    Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      return ThreadManagementService.ThreadManagementService.of(
        input.decorateThreads?.(threads) ?? threads,
      );
    }),
  ).pipe(Layer.provide(baseRuntime));
  const layerTurnControl = ProviderTurnControlService.layer.pipe(
    Layer.provide(McpAppModelContext.layer.pipe(Layer.provide(layerDatabase))),
    Layer.provide(baseRuntime),
  );
  const steer = input.steer;
  const overrides = Layer.mergeAll(
    input.cleanup ?? Layer.empty,
    ...(input.outbox === undefined
      ? []
      : [Layer.succeed(EffectOutbox.EffectOutboxV2, input.outbox)]),
    decoratedThreads,
    ServerSettings.layerTest(
      input.continueAfterRestart === true ? { continueThreadsAfterServerUpdate: true } : {},
    ),
    steer === undefined
      ? layerTurnControl
      : Layer.effect(
          ProviderTurnControlService.ProviderTurnControlServiceV2,
          Effect.map(ProviderTurnControlService.ProviderTurnControlServiceV2, (control) => ({
            ...control,
            steer,
          })),
        ).pipe(Layer.provide(layerTurnControl)),
    Layer.succeed(
      ProviderTurnStartService.ProviderTurnStartServiceV2,
      ProviderTurnStartService.ProviderTurnStartServiceV2.of({
        failStartingRun: () => Effect.void,
        start: input.start ?? (() => Effect.void),
      }),
    ),
    Layer.succeed(
      RunFinalizationService.RunFinalizationService,
      RunFinalizationService.RunFinalizationService.of({ finalize: () => Effect.void }),
    ),
    Layer.succeed(
      RuntimeRequestService.RuntimeRequestServiceV2,
      RuntimeRequestService.RuntimeRequestServiceV2.of({ respond: () => Effect.void }),
    ),
    IncomingMessageSummaryService.layer.pipe(
      Layer.provide(decoratedThreads),
      Layer.provide(baseRuntime),
      Layer.provide(ProviderInstanceRegistry.layerEmpty),
    ),
    Layer.succeed(
      CheckpointRollbackService.CheckpointRollbackServiceV2,
      CheckpointRollbackService.CheckpointRollbackServiceV2.of({
        execute: input.rollback ?? (() => Effect.void),
      }),
    ),
  );
  return Layer.fresh(EffectWorker.layerExecutor).pipe(
    Layer.provide(Layer.merge(baseRuntime, overrides)),
  );
}

const layerReceiptTest = Layer.mergeAll(PauseStore.layer, EffectOutbox.layer).pipe(
  Layer.provideMerge(SqlitePersistence.layerConfig),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "pause-receipt-test-" })),
  Layer.provideMerge(NodeServices.layer),
);

const receiptHarness = Effect.fnUntraced(function* (
  direction: "pause" | "resume",
  delivered: boolean | null,
) {
  const store = yield* PauseStore.EnvironmentPauseStore;
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const now = yield* DateTime.now;
  const timestamp = DateTime.formatIso(now);
  const session: PauseStore.StoredSession = {
    id: "session-example",
    phase: direction === "pause" ? "pausing" : "resuming",
    createdAt: timestamp,
    targets: [
      {
        threadId,
        projectId: ProjectId.make("project-example"),
        title: "Example thread",
        pause: direction === "pause" ? "pending" : "sent",
        resume: "pending",
        pauseAttempt: 0,
        resumeAttempt: 0,
        pauseAccepted: true,
        resumeAccepted: direction === "resume",
        error: null,
      },
    ],
  };
  yield* store.update(() => session);
  const { commandId, messageId } = PauseStore.deliveryIdentity(
    session,
    session.targets[0]!,
    direction,
  );
  const sourceId = "effect:pause-native-start";
  yield* outbox.enqueue([
    {
      id: sourceId,
      commandId,
      threadId,
      request: { type: "provider-turn.start", runId },
    },
  ]);
  const outage = yield* Ref.make(true);
  const persistenceFailed = yield* Deferred.make<void>();
  const nativeCalls = yield* Ref.make(0);
  const failingStore = PauseStore.EnvironmentPauseStore.of({
    ...store,
    recordDelivery: (id, received) =>
      Ref.get(outage).pipe(
        Effect.flatMap((failed) =>
          failed
            ? Deferred.succeed(persistenceFailed, undefined).pipe(
                Effect.andThen(
                  Effect.fail(
                    new EnvironmentPauseError({ operation: "persist", reason: "unavailable" }),
                  ),
                ),
              )
            : store.recordDelivery(id, received),
        ),
      ),
  });
  const executorLayer = (receiptStore = failingStore, receiptOutbox = outbox) =>
    makeExecutorLayer({
      outbox: receiptOutbox,
      start: (input) =>
        Effect.gen(function* () {
          yield* Ref.update(nativeCalls, (count) => count + 1);
          if (delivered === null) {
            return yield* new ProviderTurnStartService.ProviderTurnStartError({
              runId,
              cause: "Native acknowledgement was lost.",
            });
          }
          yield* input.onMessageDelivery?.(messageId, delivered) ?? Effect.void;
        }),
    }).pipe(Layer.provide(Layer.succeed(PauseStore.EnvironmentPauseStore, receiptStore)));
  const runOnce = (receiptStore = failingStore, receiptOutbox = outbox) =>
    EffectWorker.OrchestrationEffectWorkerV2.pipe(
      Effect.flatMap((worker) => worker.runOnce()),
      Effect.provide(
        EffectWorker.layerWithOptions({ workerId: "receipt-worker", maxAttempts: 1 }).pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(EffectOutbox.EffectOutboxV2, receiptOutbox),
              Layer.succeed(PauseStore.EnvironmentPauseStore, receiptStore),
              executorLayer(receiptStore, receiptOutbox),
            ),
          ),
        ),
      ),
    );
  return {
    store,
    outbox,
    outage,
    persistenceFailed,
    nativeCalls,
    session,
    messageId,
    commandId,
    sourceId,
    runOnce,
  };
});

it.effect.each([
  { direction: "pause" as const, delivered: true },
  { direction: "resume" as const, delivered: true },
  { direction: "pause" as const, delivered: false },
  { direction: "resume" as const, delivered: false },
])(
  "recovers $direction receipt ($delivered) after persistence failure and restart without another send",
  (input) =>
    Effect.gen(function* () {
      const h = yield* receiptHarness(input.direction, input.delivered);
      assert.isTrue(yield* h.runOnce());
      assert.equal((yield* h.store.get)?.targets[0]?.[input.direction], "pending");
      const journal = (yield* h.outbox.listByCommandId(h.commandId)).find(
        (row) => row.request.type === "environment-pause.record-delivery",
      );
      assert.isDefined(journal);
      assert.equal((yield* h.outbox.get(h.sourceId)).pipe(Option.getOrThrow).status, "succeeded");
      // Even the final ordinary attempt must leave receipt-only work recoverable.
      assert.isTrue(yield* h.runOnce());
      const retry = (yield* h.outbox.get(journal!.id)).pipe(Option.getOrThrow);
      assert.equal(retry.status, "pending");
      assert.equal(retry.attemptCount, 1);
      yield* TestClock.adjust("100 millis");
      const claimed = yield* h.outbox.claimNext({
        workerId: "ended-process",
      });
      assert.equal(Option.getOrThrow(claimed).id, journal!.id);
      // Construct fresh services from persisted state and reconcile the old lease.
      yield* Effect.gen(function* () {
        const restartedOutbox = yield* EffectOutbox.EffectOutboxV2;
        const restartedStore = yield* PauseStore.EnvironmentPauseStore;
        assert.equal((yield* restartedStore.get)?.targets[0]?.[input.direction], "pending");
        assert.deepEqual(yield* restartedOutbox.reconcileAfterProcessLoss, {
          requeued: 1,
          cancelled: 0,
        });
        assert.isTrue(yield* h.runOnce(restartedStore, restartedOutbox));
        assert.equal(
          (yield* restartedStore.get)?.targets[0]?.[input.direction],
          input.delivered ? "sent" : "failed",
        );
        assert.isFalse(yield* h.runOnce(restartedStore, restartedOutbox));
      }).pipe(Effect.provide(Layer.fresh(Layer.mergeAll(PauseStore.layer, EffectOutbox.layer))));
      const finalStore = yield* PauseStore.EnvironmentPauseStore.pipe(
        Effect.provide(Layer.fresh(PauseStore.layer)),
      );
      assert.equal(
        (yield* finalStore.get)?.targets[0]?.[input.direction],
        input.delivered ? "sent" : "failed",
      );
      assert.equal(yield* Ref.get(h.nativeCalls), 1);
    }).pipe(Effect.provide(layerReceiptTest)),
);

it.effect("does not turn an ambiguous native outcome into a durable receipt", () =>
  Effect.gen(function* () {
    const h = yield* receiptHarness("pause", null);
    assert.isTrue(yield* h.runOnce());
    yield* Ref.set(h.outage, false);
    assert.isFalse(yield* h.runOnce());
    assert.equal((yield* h.store.get)?.targets[0]?.pause, "pending");
    assert.deepEqual(
      (yield* h.outbox.listByCommandId(h.commandId)).map((row) => row.request.type),
      ["provider-turn.start"],
    );
    assert.equal(yield* Ref.get(h.nativeCalls), 1);
  }).pipe(Effect.provide(layerReceiptTest)),
);

it.effect("ignores a recovered receipt for an older pause attempt", () =>
  Effect.gen(function* () {
    const h = yield* receiptHarness("pause", true);
    yield* h.runOnce();
    yield* h.store.update((session) =>
      session === null
        ? session
        : {
            ...session,
            targets: session.targets.map((target) => ({
              ...target,
              pauseAttempt: 1,
              pauseAccepted: false,
            })),
          },
    );
    const restartedStore = yield* PauseStore.EnvironmentPauseStore.pipe(
      Effect.provide(Layer.fresh(PauseStore.layer)),
    );
    yield* h.runOnce(restartedStore);
    assert.equal((yield* restartedStore.get)?.targets[0]?.pause, "pending");
    assert.isFalse((yield* restartedStore.get)?.targets[0]?.pauseAccepted);
    assert.equal(yield* Ref.get(h.nativeCalls), 1);
  }).pipe(Effect.provide(layerReceiptTest)),
);

it.effect("retries a failed receipt journal write without repeating the native start", () =>
  Effect.gen(function* () {
    const h = yield* receiptHarness("pause", true);
    const failed = yield* Deferred.make<void>();
    const attempts = yield* Ref.make(0);
    const receiptOutbox = EffectOutbox.EffectOutboxV2.of({
      ...h.outbox,
      enqueue: (effects) =>
        Effect.gen(function* () {
          if ((yield* Ref.updateAndGet(attempts, (count) => count + 1)) === 1) {
            yield* Deferred.succeed(failed, undefined);
            return yield* new EffectOutbox.EffectOutboxError({
              operation: "enqueue",
              cause: "Temporary journal outage.",
            });
          }
          yield* h.outbox.enqueue(effects);
        }),
    });
    const running = yield* h.runOnce(undefined, receiptOutbox).pipe(Effect.forkChild);
    yield* Deferred.await(failed);
    yield* Deferred.await(h.persistenceFailed);
    assert.equal((yield* h.store.get)?.targets[0]?.pause, "pending");
    yield* Ref.set(h.outage, false);
    yield* TestClock.adjust("1 second");
    assert.isTrue(yield* Fiber.join(running));
    assert.equal((yield* h.store.get)?.targets[0]?.pause, "sent");
    assert.equal(yield* Ref.get(h.nativeCalls), 1);
    assert.equal(yield* Ref.get(attempts), 2);
  }).pipe(Effect.provide(layerReceiptTest)),
);

it.effect("persists the native receipt directly when only the journal write fails", () =>
  Effect.gen(function* () {
    const h = yield* receiptHarness("pause", true);
    const receiptOutbox = EffectOutbox.EffectOutboxV2.of({
      ...h.outbox,
      enqueue: () =>
        Effect.fail(
          new EffectOutbox.EffectOutboxError({
            operation: "enqueue",
            cause: "Temporary journal outage.",
          }),
        ),
    });
    assert.isTrue(yield* h.runOnce(h.store, receiptOutbox));
    const restartedStore = yield* PauseStore.EnvironmentPauseStore.pipe(
      Effect.provide(Layer.fresh(PauseStore.layer)),
    );
    assert.equal((yield* restartedStore.get)?.targets[0]?.pause, "sent");
    assert.equal(yield* Ref.get(h.nativeCalls), 1);
  }).pipe(Effect.provide(layerReceiptTest)),
);

it.effect(
  "a 429 delays only that provider and retries rotate parents at the configured capacity",
  () =>
    Effect.gen(function* () {
      const launches = yield* DelegateLaunches.DelegateLaunches;
      const instance = ProviderInstanceId.make("codex");
      const context = { timedRetries: new Map<string, number>() };
      const limit = {
        id: TurnItemId.make("retry"),
        providerThreadId,
        startedAt: yield* DateTime.now,
        failure: {
          class: "transport_error",
          code: "responseStreamDisconnected",
          message: "exceeded retry limit, last status: 429 Too Many Requests",
          retryable: true,
        },
        retry: { attempt: 1, maxAttempts: null, retryDelayMs: 10_000 },
      } as const;
      yield* launches.observe(
        instance,
        {
          ...limit,
          status: "running",
          updatedAt: yield* DateTime.now,
        },
        context,
      );
      const slot = { capacity: 1, release: Effect.void };
      const started: number[] = [];
      const first = yield* Deferred.make<void>();
      const batch = yield* Effect.forEach(
        [threadId, threadId, ThreadId.make("other-parent")],
        (parent, index) =>
          Effect.gen(function* () {
            const attempt = RunAttemptId.make(String(index));
            const { valid } = yield* launches.acquire(instance, parent, attempt, slot);
            assert.isTrue(yield* valid);
            started.push(index);
            if (index === 0) yield* Deferred.await(first);
            yield* launches.finish(attempt, true);
          }).pipe(Effect.scoped),
        { concurrency: "unbounded" },
      ).pipe(Effect.forkScoped);
      yield* TestClock.adjust(9_999);
      // A failed continuation emits both a failed retry item and the turn terminal.
      const failed = { ...limit, status: "failed", updatedAt: yield* DateTime.now } as const;
      yield* launches.observe(instance, failed, context);
      yield* launches.observe(
        instance,
        { ...failed, id: TurnItemId.make("continuation") },
        context,
      );
      const independent = yield* launches
        .acquire(ProviderInstanceId.make("other"), threadId, RunAttemptId.make("other"), slot)
        .pipe(
          Effect.flatMap((admission) => admission.valid),
          Effect.scoped,
        );
      assert.isTrue(independent);
      assert.deepEqual(started, []);
      yield* TestClock.adjust(1);
      assert.deepEqual(started, [0]);
      yield* TestClock.adjust("65 seconds");
      assert.deepEqual(started, [0]);
      yield* Deferred.succeed(first, undefined);
      yield* TestClock.adjust(1);
      assert.deepEqual(started, [0, 2]);
      yield* TestClock.adjust("1 second");
      yield* Fiber.join(batch);
      assert.deepEqual(started, [0, 2, 1]);
    }).pipe(
      Effect.provide(
        DelegateLaunches.layer.pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty)),
      ),
    ),
);

it.effect.each([
  { type: "terminal.archive-cleanup", retained: "archive" },
  { type: "terminal.cleanup", retained: "delete" },
] as const)("$type releases devices even when terminal cleanup fails", (scenario) =>
  Effect.gen(function* () {
    const events = yield* Ref.make<ReadonlyArray<string>>([]);
    const now = yield* DateTime.now;
    const cleanupError = new ResourceCleanupService.ResourceCleanupError({
      operation: "terminal",
      threadId,
      cause: "terminal cleanup failed",
    });
    const record = (event: string) => Ref.update(events, (current) => [...current, event]);
    const terminal = (kind: string) => record(kind).pipe(Effect.andThen(Effect.fail(cleanupError)));
    const cleanup = Layer.succeed(ResourceCleanupService.ResourceCleanupService, {
      cleanupScheduledTasks: () => Effect.void,
      cleanupTerminals: () => terminal("delete"),
      cleanupArchivedTerminals: () => terminal("archive"),
      cleanupDevices: () => record("devices"),
      cleanupPreviews: () => Effect.die("Terminal cleanup owns the browser retention decision"),
      cleanupAttachments: () => Effect.void,
    });
    const result = yield* EffectWorker.OrchestrationEffectExecutorV2.pipe(
      Effect.flatMap((executor) =>
        executor.execute({
          ...runningEffect(now),
          request: { type: scenario.type },
        }),
      ),
      Effect.provide(makeExecutorLayer({ cleanup })),
      Effect.result,
    );
    assert.deepEqual(yield* Ref.get(events), [scenario.retained, "devices"]);
    assert.equal(result._tag, "Failure");
    if (result._tag === "Failure") assert.strictEqual(result.failure.cause, cleanupError);
  }),
);

it.effect.each([
  { label: "the target completes", fields: { turnCompleted: true } },
  {
    label: "the active target rejects steering",
    fields: { turnCompleted: false, deliveryRejected: true },
  },
])("settles native-only steering without a follow-up when $label", (rejection) =>
  Effect.gen(function* () {
    const events = yield* Ref.make<ReadonlyArray<string>>([]);
    const layerExecutor = makeExecutorLayer({
      steer: () =>
        Effect.fail(
          new ProviderTurnControlService.ProviderTurnControlError({
            threadId,
            operation: "steer",
            providerTurnId,
            ...rejection.fields,
          }),
        ),
      decorateThreads: (threads) => ({
        ...threads,
        getThreadRecords: () => Effect.die("strict steering must not read follow-up state"),
        dispatch: () => Effect.die("strict steering must not dispatch a follow-up"),
      }),
    });
    const now = yield* DateTime.now;
    const effect: EffectOutbox.OrchestrationEffectV2 = {
      ...runningEffect(now),
      request: {
        type: "provider-turn.steer",
        nativeOnly: true,
        providerSessionId: oldSessionId,
        providerThreadId,
        providerTurnId,
        messageId: MessageId.make("native-only-steer"),
      },
    };
    const layerOutbox = Layer.mock(EffectOutbox.EffectOutboxV2)({
      claimNext: () => Effect.succeedSome(effect),
      get: () => Effect.succeedSome(effect),
      awaitCancellation: () => Effect.never,
      clearCancellation: () => Effect.void,
      succeed: () =>
        Ref.update(events, (existing) => [...existing, "succeeded"]).pipe(Effect.as(true)),
      retry: () => Effect.die("a terminal non-delivery must not retry"),
      fail: () => Effect.die("a terminal non-delivery must not leave a failed outbox row"),
    });
    yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
      Effect.flatMap((worker) => worker.runOnce()),
      Effect.provide(
        EffectWorker.layerWithOptions({ workerId: "test-worker" }).pipe(
          Layer.provide(Layer.merge(layerOutbox, layerExecutor)),
        ),
      ),
    );
    assert.deepEqual(yield* Ref.get(events), ["succeeded"]);
  }),
);

it.effect("preserves an unclassified native steering failure", () =>
  Effect.gen(function* () {
    const events = yield* Ref.make<ReadonlyArray<string>>([]);
    const executor = yield* EffectWorker.OrchestrationEffectExecutorV2.pipe(
      Effect.provide(
        makeExecutorLayer({
          decorateThreads: (threads) => ({
            ...threads,
            getThreadRecords: () =>
              Ref.update(events, (current) => [...current, "read follow-up state"]).pipe(
                Effect.andThen(Effect.die("unclassified steering must not read follow-up state")),
              ),
            dispatch: () =>
              Ref.update(events, (current) => [...current, "dispatch follow-up"]).pipe(
                Effect.andThen(Effect.die("unclassified steering must not dispatch a follow-up")),
              ),
          }),
          steer: () =>
            Effect.fail(
              new ProviderTurnControlService.ProviderTurnControlError({
                threadId,
                operation: "steer",
                providerTurnId,
                turnCompleted: false,
                cause: "transient connection failure",
              }),
            ),
        }),
      ),
    );
    const error = yield* executor
      .execute({
        ...runningEffect(yield* DateTime.now),
        request: {
          type: "provider-turn.steer",
          nativeOnly: true,
          providerSessionId: oldSessionId,
          providerThreadId,
          providerTurnId,
          messageId: MessageId.make("native-transient-steer"),
        },
      })
      .pipe(Effect.flip);
    assert.instanceOf(error, EffectWorker.OrchestrationEffectExecutionError);
    assert.deepEqual(yield* Ref.get(events), []);
  }),
);

const lockedIndexMessage =
  "Git's index is locked. Wait for other Git operations to finish, then try again.";
const rollbackCheckpointId = CheckpointId.make("checkpoint:effect-worker-rollback");
const rollbackScopeId = CheckpointScopeId.make("checkpoint-scope:effect-worker-rollback");

it.effect("reports a rollback blocked by a held Git index lock only after the last attempt", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const timestamp = DateTime.formatIso(now);
    const failures = yield* Ref.make<ReadonlyArray<string>>([]);
    const layer = makeExecutorLayer({
      rollback: () =>
        Effect.fail(
          new CheckpointRollbackService.CheckpointRollbackExecutionError({
            reason: "unexpected-failure",
            threadId,
            providerThreadId,
            checkpointId: rollbackCheckpointId,
            cause: new CheckpointService.CheckpointRestoreError({
              scopeId: rollbackScopeId,
              checkpointId: rollbackCheckpointId,
              cause: new VcsProcessExitError({
                operation: "GitVcsDriverCore.restoreCheckpoint",
                command: "git",
                cwd: "/private/repo",
                exitCode: 128,
                detail: lockedIndexMessage,
                failureKind: "command-failed",
              }),
            }),
          }),
        ),
      decorateThreads: (threads) => ({
        ...threads,
        dispatch: (command) =>
          Ref.update(failures, (current) =>
            command.type === "checkpoint.rollback.fail" ? [...current, command.message] : current,
          ).pipe(Effect.as({ sequence: 1, storedEvents: [] })),
      }),
    });
    yield* Effect.gen(function* () {
      const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
      const rollback: EffectOutbox.OrchestrationEffectV2 = {
        id: "effect:rollback:git-lock",
        commandId: CommandId.make("command:rollback:git-lock"),
        threadId,
        request: {
          type: "provider-thread.rollback",
          providerThreadId,
          checkpointId: rollbackCheckpointId,
          scopeId: rollbackScopeId,
          restoreFiles: true,
        },
        status: "running",
        attemptCount: 1,
        availableAt: timestamp,
        leaseOwner: "test-worker",
        createdAt: timestamp,
        updatedAt: timestamp,
        completedAt: null,
        lastError: null,
      };
      yield* Effect.flip(executor.execute(rollback, { willRetry: true }));
      assert.deepEqual(yield* Ref.get(failures), []);
      yield* Effect.flip(executor.execute(rollback, { willRetry: false }));
    }).pipe(Effect.provide(layer));
    assert.deepEqual(yield* Ref.get(failures), [lockedIndexMessage]);
  }),
);

it.effect("settles a delegated child once its restart continuation fails for good", () =>
  Effect.gen(function* () {
    const timestamp = DateTime.formatIso(yield* DateTime.now);
    const recovered = yield* Ref.make<ReadonlyArray<ThreadId>>([]);
    const layer = makeExecutorLayer({
      continueAfterRestart: true,
      decorateThreads: (threads) => ({
        ...threads,
        getThreadRecords: () => Effect.fail(new Error("provider instance removed") as never),
        recoverDelegatedTask: (childThreadId) =>
          Ref.update(recovered, (ids) => [...ids, childThreadId]),
      }),
    });
    const effect: EffectOutbox.OrchestrationEffectV2 = {
      id: `effect:restart-continuation:${runId}`,
      commandId: CommandId.make("command:restart-continuation-failure"),
      threadId,
      request: { type: "provider-runtime.continue", sourceRunId: runId },
      status: "running",
      attemptCount: 1,
      availableAt: timestamp,
      leaseOwner: "test-worker",
      createdAt: timestamp,
      updatedAt: timestamp,
      completedAt: null,
      lastError: null,
    };
    yield* Effect.gen(function* () {
      const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
      assert.isTrue(
        Exit.isFailure(yield* Effect.exit(executor.execute(effect, { willRetry: true }))),
      );
      assert.deepEqual(yield* Ref.get(recovered), []);
      assert.isTrue(
        Exit.isFailure(yield* Effect.exit(executor.execute(effect, { willRetry: false }))),
      );
      assert.deepEqual(yield* Ref.get(recovered), [threadId]);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("a steer never reads every run of the thread", () =>
  Effect.gen(function* () {
    const timestamp = DateTime.formatIso(yield* DateTime.now);
    const providerTurnId = ProviderTurnId.make("provider-turn:steer");
    const steer: EffectOutbox.OrchestrationEffectV2 = {
      id: "effect:steer",
      commandId: CommandId.make("command:steer"),
      threadId,
      request: {
        type: "provider-turn.steer",
        providerSessionId: ProviderSessionId.make("provider-session:steer"),
        providerThreadId,
        providerTurnId,
        messageId: MessageId.make("message:steer"),
      },
      status: "running",
      attemptCount: 1,
      availableAt: timestamp,
      leaseOwner: "test-worker",
      createdAt: timestamp,
      updatedAt: timestamp,
      completedAt: null,
      lastError: null,
    };
    const readsAfter = Effect.fnUntraced(function* (
      outcome: Effect.Effect<void, ProviderTurnControlService.ProviderTurnControlError>,
    ) {
      const reads = yield* Ref.make<ReadonlyArray<"every run" | "narrowed">>([]);
      yield* Effect.gen(function* () {
        const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
        yield* Effect.exit(executor.execute(steer, { willRetry: true }));
      }).pipe(
        Effect.provide(
          makeExecutorLayer({
            steer: () => outcome,
            decorateThreads: (threads) => ({
              ...threads,
              getThreadRecords: (id, fields, filter) =>
                Ref.update(reads, (current) => [
                  ...current,
                  fields.some((field) => field === "runs") &&
                  filter?.runForMessageId === undefined &&
                  filter?.runIds === undefined
                    ? ("every run" as const)
                    : ("narrowed" as const),
                ]).pipe(Effect.andThen(threads.getThreadRecords(id, fields, filter))),
            }),
          }),
        ),
      );
      return yield* Ref.get(reads);
    });

    const accepted = yield* readsAfter(Effect.void);
    const turnEnded = yield* readsAfter(
      Effect.fail(
        new ProviderTurnControlService.ProviderTurnControlError({
          threadId,
          operation: "steer",
          providerTurnId,
          turnCompleted: true,
        }),
      ),
    );
    assert.notInclude(accepted, "every run");
    assert.notInclude(turnEnded, "every run");
  }),
);

it.effect.each([
  ["locked", new SqlError.LockTimeoutError({ cause: null })],
  ["full", SqlError.classifySqliteError({ errcode: 13, errno: 13 })],
] as const)("keeps requeueing a failed claim while the database is %s", ([state, reason]) =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const effectId = "effect:worker-requeue-lock-timeout";
    const workerId = "worker-requeue-lock-timeout";
    yield* outbox.enqueue([
      {
        id: effectId,
        commandId: CommandId.make("command:worker-requeue-lock-timeout"),
        threadId,
        request: { type: "provider-runtime.continue", sourceRunId: runId },
      },
    ]);

    const lockedWrites = yield* Ref.make(3);
    const requeued = yield* Ref.make(false);
    const firstLockTimeout = yield* Deferred.make<void>();
    const layerOutbox = Layer.succeed(
      EffectOutbox.EffectOutboxV2,
      EffectOutbox.EffectOutboxV2.of({
        ...outbox,
        retry: (input) =>
          Effect.gen(function* () {
            if ((yield* Ref.getAndUpdate(lockedWrites, (count) => count - 1)) > 0) {
              yield* Deferred.succeed(firstLockTimeout, undefined);
              return yield* new EffectOutbox.EffectOutboxError({
                operation: "retry",
                effectId,
                cause: new SqlError.SqlError({ reason }),
              });
            }
            const result = yield* outbox.retry(input);
            yield* Ref.set(requeued, true);
            return result;
          }),
      }),
    );
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: () =>
          Effect.fail(
            new EffectWorker.OrchestrationEffectExecutionError({
              effectId,
              effectType: "provider-runtime.continue",
              cause: `simulated database is ${state}`,
            }),
          ),
      }),
    );
    const layerWorker = EffectWorker.layerWithOptions({ workerId }).pipe(
      Layer.provide(Layer.merge(layerOutbox, layerExecutor)),
    );

    const workerFiber = yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
      Effect.flatMap((worker) => worker.runOnce()),
      Effect.provide(layerWorker),
      Effect.forkChild,
    );
    yield* Deferred.await(firstLockTimeout);
    yield* TestClock.adjust(Duration.millis(99));
    assert.isFalse(yield* Ref.get(requeued));
    yield* TestClock.adjust(Duration.seconds(1));
    yield* Effect.exit(Fiber.join(workerFiber));

    assert.isTrue(yield* Ref.get(requeued));
    const stored = yield* outbox.get(effectId);
    assert.isTrue(Option.isSome(stored));
    if (Option.isSome(stored)) {
      assert.equal(stored.value.status, "pending");
    }
  }).pipe(Effect.provide(Layer.fresh(layerPersistence))),
);

it.effect("arms cancellation before the durable pre-execution check", () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const effectId = "effect:worker-cancellation-registration-race";
    const workerId = "worker-cancellation-registration-race";
    yield* outbox.enqueue([
      {
        id: effectId,
        commandId: CommandId.make("command:worker-cancellation-registration-race"),
        threadId: ThreadId.make("thread:worker-cancellation-registration-race"),
        request: { type: "terminal.cleanup" },
      },
    ]);

    const signal = yield* Deferred.make<void>();
    let cancellationArmed = false;
    const executionCount = yield* Ref.make(0);
    const settlementCount = yield* Ref.make(0);
    const layerOutbox = Layer.succeed(
      EffectOutbox.EffectOutboxV2,
      EffectOutbox.EffectOutboxV2.of({
        ...outbox,
        awaitCancellation: () => {
          cancellationArmed = true;
          return Deferred.await(signal);
        },
        get: (id) =>
          Effect.gen(function* () {
            if (id === effectId && cancellationArmed) {
              yield* Deferred.succeed(signal, undefined);
            }
            return yield* outbox.get(id);
          }),
        succeed: (input) =>
          outbox
            .succeed(input)
            .pipe(Effect.tap(() => Ref.update(settlementCount, (count) => count + 1))),
      }),
    );
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: () =>
          Effect.yieldNow.pipe(Effect.andThen(Ref.update(executionCount, (count) => count + 1))),
      }),
    );
    const layerWorker = EffectWorker.layerWithOptions({ workerId }).pipe(
      Layer.provide(Layer.merge(layerOutbox, layerExecutor)),
    );

    const exit = yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
      Effect.flatMap((worker) => worker.runOnce()),
      Effect.provide(layerWorker),
      Effect.exit,
    );

    if (Exit.isFailure(exit)) {
      assert.fail(Cause.pretty(exit.cause));
    }
    assert.equal(yield* Ref.get(executionCount), 0);
    assert.equal(yield* Ref.get(settlementCount), 0);
  }).pipe(Effect.provide(Layer.fresh(layerPersistence))),
);

it.effect("terminalizes a process-bound claim when success settlement fails", () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const effectId = "effect:worker-process-bound-settlement-failure";
    const workerId = "worker-process-bound-settlement-failure";
    yield* outbox.enqueue([
      {
        id: effectId,
        commandId: CommandId.make("command:worker-process-bound-settlement-failure"),
        threadId: ThreadId.make("thread:worker-process-bound-settlement-failure"),
        request: {
          type: "provider-turn.start",
          runId: RunId.make("run:worker-process-bound-settlement-failure"),
        },
      },
    ]);

    const retries = yield* Ref.make(0);
    const executionCount = yield* Ref.make(0);
    const layerOutbox = Layer.succeed(
      EffectOutbox.EffectOutboxV2,
      EffectOutbox.EffectOutboxV2.of({
        ...outbox,
        succeed: () =>
          Effect.fail(
            new EffectOutbox.EffectOutboxError({
              operation: "succeed",
              effectId,
              cause: "simulated success settlement failure",
            }),
          ),
        retry: (input) =>
          outbox.retry(input).pipe(Effect.tap(() => Ref.update(retries, (count) => count + 1))),
      }),
    );
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: () => Ref.update(executionCount, (count) => count + 1),
      }),
    );
    const layerWorker = EffectWorker.layerWithOptions({ workerId }).pipe(
      Layer.provide(Layer.merge(layerOutbox, layerExecutor)),
    );

    const exit = yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
      Effect.flatMap((worker) => worker.runOnce()),
      Effect.provide(layerWorker),
      Effect.exit,
    );

    assert.isTrue(Exit.isFailure(exit));
    assert.equal(yield* Ref.get(executionCount), 1);
    assert.equal(yield* Ref.get(retries), 0);
    const stored = yield* outbox.get(effectId);
    assert.isTrue(Option.isSome(stored));
    if (Option.isSome(stored)) {
      assert.equal(stored.value.status, "failed");
      assert.include(stored.value.lastError ?? "", "after execution started");
      assert.include(stored.value.lastError ?? "", "simulated success settlement failure");
    }
  }).pipe(Effect.provide(Layer.fresh(layerPersistence))),
);

it.effect(
  "retries watch admission with a fresh command identity and the same authorized saved event",
  () =>
    Effect.gen(function* () {
      const commands: string[] = [];
      const generation = "watch-generation";
      const messageId = MessageId.make("saved-watch-message");
      const executor = yield* EffectWorker.OrchestrationEffectExecutorV2.pipe(
        Effect.provide(
          makeExecutorLayer({
            decorateThreads: (threads) => ({
              ...threads,
              dispatch: (command) =>
                Effect.gen(function* () {
                  assert.equal(command.type, "thread.pull-request-watch.deliver");
                  if (command.type !== "thread.pull-request-watch.deliver")
                    throw new Error("Expected watch delivery");
                  assert.equal(command.messageId, messageId);
                  assert.equal(command.generation, generation);
                  assert.equal(yield* PullRequestWatchDeliveryAuthorization, generation);
                  commands.push(command.commandId);
                  return { sequence: 1, storedEvents: [] };
                }),
            }),
          }),
        ),
      );
      const base = runningEffect(yield* DateTime.now);
      for (const attemptCount of [1, 2])
        yield* executor.execute({
          ...base,
          attemptCount,
          request: { type: "pull-request-watch.deliver", generation, messageId },
        });
      assert.lengthOf(commands, 2);
      assert.notEqual(commands[0], commands[1]);
    }),
);

it.effect("lets cleanup pass a watch wake refused by maintenance admission", () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const layerExecutor = makeExecutorLayer({
      outbox,
      decorateThreads: (threads) => ({
        ...threads,
        dispatch: (command) =>
          Effect.fail(
            new OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause: new UpdateDrainAdmissionError({
                reason: "update_draining",
                requestId: UpdateDrainRequestId.make("test-maintenance"),
                targetVersion: UpdateDrainTargetVersion.make("tool-maintenance"),
                message: "Maintenance holds admission.",
              }),
            }),
          ),
      }),
    });
    yield* outbox.enqueue([
      {
        id: "test:watch-wake",
        commandId: CommandId.make("test:watch-wake"),
        threadId,
        request: {
          type: "pull-request-watch.deliver",
          generation: "watch",
          messageId: MessageId.make("test-wake"),
        },
      },
      {
        id: "test:watch-cleanup",
        commandId: CommandId.make("test:watch-cleanup"),
        threadId,
        request: { type: "terminal.cleanup" },
      },
    ]);
    yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
      Effect.flatMap((worker) => Effect.andThen(worker.runOnce(), worker.runOnce())),
      Effect.provide(
        EffectWorker.layerWithOptions({ workerId: "test-watch-cleanup" }).pipe(
          Layer.provide(
            Layer.merge(layerExecutor, Layer.succeed(EffectOutbox.EffectOutboxV2, outbox)),
          ),
        ),
      ),
    );
    assert.isEmpty(yield* outbox.pendingCleanup);
  }).pipe(Effect.provide(layerReceiptTest)),
);

it.effect("shares thread health checks across worker lanes without blocking effect work", () =>
  Effect.gen(function* () {
    const checks = yield* Ref.make(0);
    const attempts = yield* Ref.make(0);
    const checkStarted = yield* Deferred.make<void>();
    const releaseCheck = yield* Deferred.make<void>();
    const worker = EffectWorker.OrchestrationEffectWorkerV2.of({
      awaitWork: () => Effect.never,
      runRecoveryOnce: Effect.succeed(false),
      runOnce: () => Ref.update(attempts, (count) => count + 1).pipe(Effect.as(false)),
      nextClaimableAt: () => Effect.succeedNone,
      drain: () => Effect.succeed(0),
    });
    yield* EffectWorker.runDaemonWithOptions({
      lanes: { turns: { concurrency: 4 } },
      livenessPollIntervalMs: 1_000,
      reconcileThreadHealth: Ref.update(checks, (count) => count + 1).pipe(
        Effect.andThen(Deferred.succeed(checkStarted, undefined)),
        Effect.andThen(Deferred.await(releaseCheck)),
      ),
    }).pipe(
      Effect.provideService(EffectWorker.OrchestrationEffectWorkerV2, worker),
      Effect.forkScoped,
    );
    yield* Deferred.await(checkStarted);
    yield* TestClock.adjust("2 seconds");
    assert.equal(yield* Ref.get(checks), 1);
    assert.isAtLeast(yield* Ref.get(attempts), 8);
    yield* Deferred.succeed(releaseCheck, undefined);
    yield* TestClock.adjust("1 second");
    assert.equal(yield* Ref.get(checks), 2);
  }).pipe(Effect.provide(TestClock.layer())),
);
