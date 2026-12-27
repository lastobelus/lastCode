// oxlint-disable t3code/no-mock-soup-in-tests -- These carried cases inspect startup receipts and exact recovery writes at service boundaries.
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";

import * as EffectWorker from "./EffectWorker.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import { makePausedEnvironment } from "./EnvironmentAutomation.testkit.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderRuntimeRecovery from "./ProviderRuntimeRecoveryService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";

const layerIdAllocator = IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom));

const recoveryStores = Layer.mergeAll(
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
  EffectOutbox.layer,
  EventStore.layer,
);
const recoveryPersistence = ProviderRuntimeRecovery.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      recoveryStores,
      EventSink.layer.pipe(Layer.provide(recoveryStores)),
      layerIdAllocator,
      ServerSettings.layerTest(),
    ),
  ),
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

const seedRecoveryRuns = Effect.fn("seedRecoveryRuns")(function* (
  suffix: string,
  inputs: ReadonlyArray<{
    readonly status: "queued" | "starting";
    readonly automatic: boolean;
    readonly queueHeld?: boolean;
  }>,
  archived = false,
) {
  const now = yield* DateTime.now;
  const threadId = ThreadId.make(`thread:pause-recovery:${suffix}`);
  const commandId = CommandId.make(`command:pause-recovery:${suffix}`);
  const providerInstanceId = ProviderInstanceId.make("codex");
  const modelSelection = { instanceId: providerInstanceId, model: "gpt-5.4" };
  const events: Array<OrchestrationV2DomainEvent> = [
    {
      id: EventId.make(`event:${suffix}:thread`),
      type: "thread.created",
      threadId,
      occurredAt: now,
      payload: {
        createdBy: "user",
        creationSource: "web",
        id: threadId,
        projectId: ProjectId.make("project:pause-recovery"),
        title: "Recovery fixture",
        providerInstanceId,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: archived ? now : null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      },
    },
  ];
  const effects: Array<EffectOutbox.PendingOrchestrationEffectV2> = [];
  const runs = inputs.map((input, index) => ({
    ...input,
    runId: RunId.make(`run:${suffix}:${index}`),
    messageId: MessageId.make(`message:${suffix}:${index}`),
    effectId: `effect:${suffix}:${index}`,
  }));
  for (const [index, run] of runs.entries()) {
    events.push(
      {
        id: EventId.make(`event:${suffix}:${index}:message`),
        type: "message.updated",
        threadId,
        runId: run.runId,
        occurredAt: now,
        payload: {
          createdBy: run.automatic ? "agent" : "user",
          creationSource: run.automatic ? "server" : "web",
          ...(run.automatic
            ? {
                notification: {
                  source: { kind: "monitor" as const },
                  outcome: "updated" as const,
                  summary: "Checks finished",
                },
              }
            : {}),
          id: run.messageId,
          threadId,
          runId: run.runId,
          nodeId: null,
          role: "user",
          text: "Continue work",
          attachments: [],
          streaming: false,
          createdAt: now,
          updatedAt: now,
        },
      },
      {
        id: EventId.make(`event:${suffix}:${index}:run`),
        type: "run.created",
        threadId,
        runId: run.runId,
        providerInstanceId,
        occurredAt: now,
        payload: {
          id: run.runId,
          threadId,
          ordinal: index + 1,
          providerInstanceId,
          modelSelection,
          providerThreadId: null,
          userMessageId: run.messageId,
          rootNodeId: null,
          activeAttemptId: null,
          status: run.status,
          queuePosition: run.status === "queued" ? index + 1 : null,
          queueHeld: run.queueHeld ?? false,
          requestedAt: now,
          startedAt: null,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      },
    );
    if (run.status === "starting") {
      effects.push({
        id: run.effectId,
        commandId,
        threadId,
        request: { type: "provider-turn.start", runId: run.runId },
      });
    }
  }
  yield* (yield* EventSink.EventSinkV2).writeWithEffects({ commandId, events, effects });
  return { threadId, commandId, runs };
});

it.effect.each(
  ([null, "pausing", "resuming"] as const).flatMap((phase) =>
    (["startup", "shutdown"] as const).map((trigger) => ({
      phase,
      trigger,
      phaseLabel: phase ?? "no pause",
    })),
  ),
)(
  "preserves only unstarted pause-held work during $trigger with $phaseLabel",
  ({ phase, trigger }) =>
    Effect.gen(function* () {
      const pause = yield* makePausedEnvironment;
      if (phase === null) yield* Ref.set(pause.state, null);
      if (phase === "resuming") yield* pause.resume;
      yield* Effect.gen(function* () {
        const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const sql = yield* SqlClient.SqlClient;
        // A user queue on the same thread forces recovery's transactional
        // cancellation path while the original automatic start stays pending.
        const starting = yield* seedRecoveryRuns("starting", [
          { status: "starting", automatic: true },
          { status: "queued", automatic: false },
        ]);
        const queued = yield* seedRecoveryRuns("queued", [{ status: "queued", automatic: true }]);
        const heldQueue = yield* seedRecoveryRuns("held", [
          { status: "queued", automatic: true },
          { status: "queued", automatic: false, queueHeld: true },
          { status: "queued", automatic: true, queueHeld: true },
        ]);
        const claimed = yield* seedRecoveryRuns("claimed", [
          { status: "starting", automatic: true },
        ]);
        const archived = yield* seedRecoveryRuns(
          "archived",
          [{ status: "starting", automatic: true }],
          true,
        );
        yield* sql`UPDATE orchestration_v2_effect_outbox
            SET status = 'running', attempt_count = 1, lease_owner = 'previous-process'
            WHERE effect_id = ${claimed.runs[0]!.effectId}`;
        assert.deepEqual(yield* outbox.deferredAutomaticExecution, [
          { threadId: archived.threadId, runId: archived.runs[0]!.runId },
          { threadId: heldQueue.threadId, runId: heldQueue.runs[0]!.runId },
          { threadId: heldQueue.threadId, runId: heldQueue.runs[2]!.runId },
          { threadId: queued.threadId, runId: queued.runs[0]!.runId },
          { threadId: starting.threadId, runId: starting.runs[0]!.runId },
        ]);
        assert.deepEqual(yield* outbox.pendingAutomaticRelease, [
          { threadId: queued.threadId, runId: queued.runs[0]!.runId },
          { threadId: starting.threadId, runId: starting.runs[0]!.runId },
        ]);

        yield* recovery.prepareForShutdown;
        yield* trigger === "startup" ? recovery.recover : recovery.reconcile(trigger);
        yield* recovery.recover;
        const hasPause = phase !== null;
        const startingProjection = yield* projections.getThreadProjection(starting.threadId);
        assert.equal(startingProjection.runs[0]?.status, hasPause ? "starting" : "cancelled");
        assert.isTrue(startingProjection.runs[1]?.queueHeld);
        const queuedProjection = yield* projections.getRuntimeRecoveryProjection(queued.threadId);
        assert.equal(queuedProjection.runs[0]?.status, "queued");
        assert.equal(queuedProjection.runs[0]?.queueHeld, !hasPause);
        const heldProjection = yield* projections.getThreadProjection(heldQueue.threadId);
        assert.isTrue(heldProjection.runs[0]?.queueHeld);
        assert.isTrue(heldProjection.runs[1]?.queueHeld);
        assert.isTrue(heldProjection.runs[2]?.queueHeld);
        const start = Option.getOrThrow(yield* outbox.get(starting.runs[0]!.effectId));
        assert.equal(start.status, hasPause ? "pending" : "cancelled");
        assert.equal(start.attemptCount, 0);
        for (const fixture of [claimed, archived]) {
          assert.equal(
            (yield* projections.getRuntimeRecoveryProjection(fixture.threadId)).runs[0]?.status,
            "cancelled",
          );
          assert.equal(
            Option.getOrThrow(yield* outbox.get(fixture.runs[0]!.effectId)).status,
            "cancelled",
          );
        }
        assert.lengthOf(yield* outbox.listByCommandId(starting.commandId), 1);
        if (hasPause) {
          yield* pause.resume;
          const claim = Option.getOrThrow(yield* outbox.claimNext({ workerId: "resumed-process" }));
          assert.equal(claim.id, start.id);
          yield* outbox.succeed({ effectId: claim.id, workerId: "resumed-process" });
        }
        assert.isTrue(Option.isNone(yield* outbox.claimNext({ workerId: "resumed-process" })));
      }).pipe(Effect.provide(recoveryPersistence.pipe(Layer.provide(pause.layer))));
    }),
);

it.effect("recovers an empty initial preparation claim without replenishing its fetch budget", () =>
  Effect.gen(function* () {
    const { threadId } = yield* seedRecoveryRuns("empty-workspace", []);
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const thread = yield* store.getThread(threadId);
    const now = yield* DateTime.now;
    const commandId = CommandId.make("empty-workspace:claim");
    const workspaceStrategy = {
      type: "worktree",
      baseRef: "a".repeat(40),
      requireExactBase: true,
    } as const;
    yield* (yield* EventSink.EventSinkV2).writeWithEffects({
      commandId,
      effects: [],
      events: [
        {
          id: EventId.make("empty-workspace:claim:event"),
          type: "thread.metadata-updated",
          threadId,
          occurredAt: now,
          payload: {
            ...thread,
            emptyWorkspacePreparationClaim: {
              commandId,
              requestId: CommandId.make("empty-workspace:launch"),
              workspaceStrategy,
            },
          },
        },
      ],
    });
    const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
    yield* recovery.recover;
    yield* recovery.recover;
    const recovered = yield* store.getThreadProjection(threadId);
    assert.isUndefined(recovered.thread.emptyWorkspacePreparationClaim);
    assert.equal(recovered.thread.emptyWorkspacePreparation?.state, "failed");
    assert.deepEqual(
      recovered.thread.emptyWorkspacePreparation?.workspaceStrategy,
      workspaceStrategy,
    );
    assert.equal(recovered.thread.emptyWorkspacePreparation?.failure.retryable, false);
    assert.equal(recovered.turnItems.filter((item) => item.type === "error").length, 1);
    assert.isEmpty(recovered.runs);
    assert.isEmpty(yield* (yield* EffectOutbox.EffectOutboxV2).listByCommandId(commandId));
  }).pipe(Effect.provide(recoveryPersistence)),
);

it.effect.each([
  "queued",
  "preparing",
  "preparing-auto",
  "starting",
  "starting-other-request",
  "starting-own-request",
  "starting-scheduled",
  "starting-steered",
  "running",
  "running-delegated",
  "running-delegated-capped",
  "running-delegated-snoozed",
  "running-delegated-stopped",
  "running-resume",
] as const)("recovers $0 work after restart", (scenario) => {
  const status = scenario.startsWith("starting")
    ? "starting"
    : scenario.startsWith("running")
      ? "running"
      : scenario === "preparing-auto"
        ? "preparing"
        : scenario;
  const resent = scenario === "starting-scheduled" || scenario === "running-delegated";
  const terminalized =
    status === "preparing" ||
    scenario === "starting-own-request" ||
    scenario === "starting-steered" ||
    scenario === "running-delegated-capped" ||
    scenario === "running-delegated-snoozed" ||
    scenario === "running-delegated-stopped" ||
    scenario === "running-resume";
  const startedAt =
    status === "running" || scenario === "starting-steered"
      ? DateTime.makeUnsafe("2026-11-01T19:34:40.403Z")
      : null;
  const threadId = ThreadId.make("thread_queued_restart");
  const runId = RunId.make("run_queued_restart");
  const attemptId = RunAttemptId.make("attempt_queued_restart");
  const steeredAttemptId = RunAttemptId.make("attempt_queued_restart_steered");
  const rootNodeId = NodeId.make("node_queued_restart");
  const pendingRequestId = RuntimeRequestId.make("pending-recovery-request");
  const pendingRequestNodeId =
    scenario === "starting-own-request" ? rootNodeId : NodeId.make("other-run-request");
  let committedInput: Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0] | null =
    null;
  const written: Array<EffectOutbox.PendingOrchestrationEffectV2> = [];
  const projection = {
    thread: {
      id: threadId,
      archivedAt: null,
      deletedAt: null,
      settledOverride: null,
      snoozedUntil:
        scenario === "running-delegated-snoozed"
          ? DateTime.makeUnsafe("2099-07-25T09:00:00.000Z")
          : null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: null,
      ...(scenario === "running-resume"
        ? {
            limitRecovery: {
              runId: RunId.make("run_queued_restart_limited"),
              resetAt: "2026-11-01T19:34:00.000Z",
              autoResume: true,
            },
          }
        : {}),
    },
    runtimeRequests: scenario.endsWith("request")
      ? [
          {
            id: pendingRequestId,
            nodeId: pendingRequestNodeId,
            kind: "user_input",
            status: "pending",
            responseCapability: { type: "message" },
          },
        ]
      : [],
    providerSessions: [],
    providerThreads: [],
    providerTurns:
      scenario === "starting-steered"
        ? [
            {
              id: ProviderTurnId.make("provider_turn_queued_restart_steered"),
              runAttemptId: steeredAttemptId,
              status: "interrupted",
            },
          ]
        : [],
    runs: [
      {
        id: runId,
        status,
        startedAt,
        rootNodeId,
        activeAttemptId: attemptId,
        providerThreadId: null,
        ...(scenario === "preparing-auto"
          ? {
              workspacePreparationRetry: {
                resetAt: "2026-01-01T00:05:00.000Z",
                failureCommandId: CommandId.make("failure"),
                state: "claimed",
              },
            }
          : {}),
        userMessageId: MessageId.make("message_queued_restart"),
        queuePosition: 1,
        providerInstanceId: ProviderInstanceId.make("codex"),
        ...(scenario === "running-resume"
          ? { usageLimitContinuationOfRunId: RunId.make("run_queued_restart_limited") }
          : {}),
        ...(status === "preparing"
          ? {
              workspacePreparation: {
                type: "worktree",
                baseRef: "parent-local-commit",
                startFromOrigin: false,
              },
            }
          : {}),
      },
    ],
    attempts: [
      ...(scenario === "starting-steered"
        ? [{ id: steeredAttemptId, runId, rootNodeId, status: "interrupted" }]
        : []),
      {
        id: attemptId,
        runId,
        rootNodeId,
        status: status === "running" ? "running" : "pending",
        startedAt: status === "running" ? startedAt : null,
      },
    ],
    nodes: [
      ...(scenario === "starting-other-request"
        ? [
            {
              id: NodeId.make("other-run-request"),
              runId: RunId.make("earlier-run"),
              status: "waiting",
            },
          ]
        : []),
      {
        id: rootNodeId,
        runId,
        status: status === "running" ? "running" : "pending",
        startedAt: status === "running" ? startedAt : null,
      },
    ],
    subagents: [],
    messages:
      status === "starting" || status === "running"
        ? [
            {
              id: MessageId.make("message_queued_restart"),
              ...(scenario.startsWith("running-delegated")
                ? { createdBy: "agent", creationSource: "mcp" }
                : scenario === "running-resume"
                  ? { createdBy: "agent", creationSource: "server" }
                  : { createdBy: "user" }),
              ...(scenario === "starting-scheduled" ? { scheduledTaskId: "scheduled-task" } : {}),
            },
          ]
        : [],
    turnItems:
      scenario === "running-delegated-stopped"
        ? [
            {
              id: TurnItemId.make("turn_item_queued_restart_stop"),
              type: "run_interrupt_request",
              runId,
              nodeId: rootNodeId,
              status: "completed",
            },
          ]
        : scenario.endsWith("-request")
          ? [
              {
                id: TurnItemId.make("pending-recovery-question"),
                type: "user_input_request",
                requestId: pendingRequestId,
                runId: scenario === "starting-own-request" ? runId : RunId.make("earlier-run"),
                nodeId: pendingRequestNodeId,
                status: "waiting",
              },
            ]
          : [],
  } as unknown as OrchestrationV2ThreadProjection;
  const layer = ProviderRuntimeRecovery.layer.pipe(
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(SqlitePersistence.layerMemory),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          endDeletedThreadProviderWork: Effect.void,
          getRecoveryThreadIds: (kind) => Effect.succeed(kind === "runtime" ? [threadId] : []),
          // Like the store, recovery state carries only provider turns that have not ended.
          getRuntimeRecoveryProjection: () =>
            Effect.succeed({
              ...projection,
              providerTurns: projection.providerTurns.filter((turn) => turn.status === "running"),
            }),
          getMessagesById: (requestedThreadId, messageIds) =>
            Effect.succeed(
              new Map(
                projection.messages
                  .filter(
                    (message) => requestedThreadId === threadId && messageIds.includes(message.id),
                  )
                  .map((message) => [message.id, message]),
              ),
            ),
          getThreadRecords: () => Effect.succeed(projection),
        }),
        Layer.mock(EventSink.EventSinkV2)({
          commitCommand: (input) => {
            committedInput = input;
            return Effect.succeed({ committed: true, cancelledEffectCount: 0 } as never);
          },
          writeWithEffects: (input) => {
            written.push(...input.effects);
            return Effect.succeed([]);
          },
        }),
        layerIdAllocator,
        Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({
          runRecoveryOnce: Effect.succeed(false),
        }),
        Layer.mock(EffectOutbox.EffectOutboxV2)({
          // Three earlier restarts each cut a resend the worker had claimed.
          listByCommandId: () =>
            Effect.succeed(
              scenario === "running-delegated-capped"
                ? ([1, 1, 1].map((attemptCount) => ({ attemptCount })) as never)
                : [],
            ),
          reconcileAfterProcessLoss: Effect.succeed({ requeued: 0, cancelled: 0 }),
        }),
      ),
    ),
  );

  return Effect.gen(function* () {
    const summary =
      yield* (yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService).reconcile("startup");
    assert.equal(summary.terminalizedRuns, terminalized ? 1 : 0);
    const command = committedInput;
    assert.isNotNull(command);
    if (command === null) return;
    const runEvent = command.events.find((event) => event.type === "run.updated");
    const attemptEvent = command.events.find((event) => event.type === "run-attempt.updated");
    const nodeEvent = command.events.find((event) => event.type === "node.updated");
    assert.deepInclude(runEvent?.type === "run.updated" ? runEvent.payload : null, {
      status:
        scenario === "preparing-auto"
          ? "failed"
          : terminalized
            ? "cancelled"
            : resent
              ? "starting"
              : "queued",
      startedAt: scenario === "starting-steered" ? startedAt : null,
    });
    assert.equal(
      runEvent?.type === "run.updated" ? runEvent.payload.status : null,
      scenario === "preparing-auto"
        ? "failed"
        : terminalized
          ? "cancelled"
          : resent
            ? "starting"
            : "queued",
    );
    if (scenario === "preparing-auto") {
      const failure = command.events.find(
        (event) => event.type === "turn-item.updated" && event.payload.type === "error",
      );
      assert.equal(failure?.type === "turn-item.updated" ? failure.payload.status : null, "failed");
    }
    assert.isEmpty(command.effects);
    assert.deepEqual(
      written.map((effect) => effect.request),
      resent ? [{ type: "provider-turn.start", runId }] : [],
    );
    if (terminalized) {
      assert.equal(
        attemptEvent?.type === "run-attempt.updated" ? attemptEvent.payload.status : null,
        scenario === "preparing-auto" ? "failed" : "cancelled",
      );
      assert.equal(
        nodeEvent?.type === "node.updated" ? nodeEvent.payload.status : null,
        scenario === "starting-own-request"
          ? null
          : scenario === "preparing-auto"
            ? "failed"
            : "cancelled",
      );
    } else {
      if (!resent) {
        assert.equal(runEvent?.type === "run.updated" ? runEvent.payload.queuePosition : null, 1);
        assert.equal(runEvent?.type === "run.updated" ? runEvent.payload.queueHeld : false, true);
      }
      if (status === "running") {
        assert.deepInclude(
          attemptEvent?.type === "run-attempt.updated" ? attemptEvent.payload : null,
          { status: "pending", startedAt: null },
        );
        assert.deepInclude(nodeEvent?.type === "node.updated" ? nodeEvent.payload : null, {
          status: "pending",
          startedAt: null,
        });
      } else {
        assert.isUndefined(attemptEvent);
        assert.isUndefined(nodeEvent);
      }
    }
    // The unsent auto-resume gets a fresh request id so the limit worker sends it again.
    if (scenario === "running-resume") {
      const rearmed = command.events.find((event) => event.type === "thread.metadata-updated");
      assert.equal(
        rearmed?.type === "thread.metadata-updated"
          ? rearmed.payload.limitRecovery?.requestId
          : null,
        command.commandId,
      );
    }
  }).pipe(Effect.provide(layer));
});

it.effect(
  "clears persisted pendingBackgroundTasks and terminalizes stale background items on settled runs",
  () => {
    const threadId = ThreadId.make("thread_recovery_background");
    const settledRunId = RunId.make("run_recovery_background_settled");
    const activeRunId = RunId.make("run_recovery_background_active");
    const activeAttemptId = RunAttemptId.make("attempt_recovery_background_active");
    const activeRootNodeId = NodeId.make("node_recovery_background_active");
    const idleProviderThreadId = ProviderThreadId.make("provider_thread_recovery_background_idle");
    const activeProviderThreadId = ProviderThreadId.make(
      "provider_thread_recovery_background_active",
    );
    const secondaryProviderThreadId = ProviderThreadId.make(
      "provider_thread_recovery_background_secondary",
    );
    const providerSessionId = ProviderSessionId.make("provider_session_recovery_background");
    const settledStaleItemId = TurnItemId.make("turn_item_recovery_background_stale");
    const activeRunItemId = TurnItemId.make("turn_item_recovery_background_active");
    const nullRunCommandItemId = TurnItemId.make("turn_item_recovery_background_null_run");
    const nullRunSubagentItemId = TurnItemId.make("turn_item_recovery_background_null_subagent");
    const claudeInstanceId = ProviderInstanceId.make("claude");
    const secondaryInstanceId = ProviderInstanceId.make("claude-secondary");
    const subagentInstanceId = ProviderInstanceId.make("claude-subagent");
    let committedInput: Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0] | null =
      null;
    const projection = {
      thread: {
        id: threadId,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      },
      runtimeRequests: [],
      providerSessions: [
        {
          id: providerSessionId,
          driver: ProviderDriverKind.make("claude"),
          providerInstanceId: claudeInstanceId,
          status: "ready",
        },
      ],
      providerThreads: [
        {
          id: idleProviderThreadId,
          driver: ProviderDriverKind.make("claude"),

          providerInstanceId: claudeInstanceId,
          status: "idle",
          pendingBackgroundTasks: [],
          owedBackgroundResults: [{ taskId: "bg-settled", originRunId: settledRunId }],
        },
        {
          id: activeProviderThreadId,
          driver: ProviderDriverKind.make("claude"),
          providerInstanceId: claudeInstanceId,
          status: "active",
          pendingBackgroundTasks: [{ taskId: "bg-active", description: "npm test" }],
        },
        {
          id: secondaryProviderThreadId,
          driver: ProviderDriverKind.make("claude"),
          providerInstanceId: secondaryInstanceId,
          status: "idle",
          pendingBackgroundTasks: [],
        },
      ],
      providerTurns: [{ runAttemptId: activeAttemptId, status: "running" }],
      runs: [
        {
          id: settledRunId,
          status: "completed",
          providerInstanceId: claudeInstanceId,
        },
        {
          id: activeRunId,
          status: "running",
          activeAttemptId,
          providerInstanceId: claudeInstanceId,
        },
      ],
      attempts: [
        {
          id: activeAttemptId,
          runId: activeRunId,
          rootNodeId: activeRootNodeId,
          status: "running",
        },
      ],
      nodes: [{ id: activeRootNodeId, runId: activeRunId, status: "running" }],
      subagents: [],
      messages: [],
      turnItems: [
        {
          id: settledStaleItemId,
          runId: settledRunId,
          nodeId: null,
          providerThreadId: idleProviderThreadId,
          type: "command_execution",
          status: "running",
        },
        {
          id: activeRunItemId,
          runId: activeRunId,
          nodeId: activeRootNodeId,
          providerThreadId: activeProviderThreadId,
          type: "dynamic_tool",
          status: "running",
        },
        {
          id: nullRunCommandItemId,
          runId: null,
          nodeId: null,
          providerThreadId: secondaryProviderThreadId,
          type: "command_execution",
          status: "running",
        },
        {
          id: nullRunSubagentItemId,
          runId: null,
          nodeId: null,
          providerThreadId: secondaryProviderThreadId,
          type: "subagent",
          status: "running",
          providerInstanceId: subagentInstanceId,
        },
      ],
    } as unknown as OrchestrationV2ThreadProjection;
    const layer = ProviderRuntimeRecovery.layer.pipe(
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(SqlitePersistence.layerMemory),
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            endDeletedThreadProviderWork: Effect.void,
            getRecoveryThreadIds: (kind) => Effect.succeed(kind === "runtime" ? [threadId] : []),
            getRuntimeRecoveryProjection: () => Effect.succeed(projection),
          }),
          Layer.mock(EventSink.EventSinkV2)({
            commitCommand: (input) => {
              committedInput = input;
              return Effect.succeed({ committed: true, cancelledEffectCount: 0 } as never);
            },
          }),
          layerIdAllocator,
          Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({
            runRecoveryOnce: Effect.succeed(false),
          }),
          Layer.mock(EffectOutbox.EffectOutboxV2)({
            listByCommandId: () => Effect.succeed([]),
            reconcileAfterProcessLoss: Effect.succeed({ requeued: 0, cancelled: 0 }),
          }),
        ),
      ),
    );

    return Effect.gen(function* () {
      const summary =
        yield* (yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService).reconcile("startup");
      assert.equal(summary.terminalizedRuns, 1);
      const events = committedInput?.events ?? [];

      const turnItemCancels = events.filter(
        (event) => event.type === "turn-item.updated" && event.payload.status === "cancelled",
      );

      assert.equal(turnItemCancels.length, 4);
      assert.deepEqual(
        turnItemCancels
          .map((event) => event.type === "turn-item.updated" && event.payload.id)
          .sort(),
        [activeRunItemId, nullRunCommandItemId, nullRunSubagentItemId, settledStaleItemId].sort(),
      );

      const cancelById = (id: TurnItemId) =>
        turnItemCancels.find(
          (event) => event.type === "turn-item.updated" && event.payload.id === id,
        );
      assert.equal(cancelById(nullRunCommandItemId)?.providerInstanceId, secondaryInstanceId);

      assert.notEqual(subagentInstanceId, secondaryInstanceId);
      assert.equal(cancelById(nullRunSubagentItemId)?.providerInstanceId, subagentInstanceId);

      assert.equal(cancelById(settledStaleItemId)?.providerInstanceId, claudeInstanceId);

      const providerThreadEvents = events.filter(
        (event) => event.type === "provider-thread.updated",
      );

      assert.equal(providerThreadEvents.length, 2);
      for (const event of providerThreadEvents) {
        if (event.type !== "provider-thread.updated") continue;
        assert.deepEqual(event.payload.pendingBackgroundTasks ?? [], []);
        assert.deepEqual(event.payload.owedBackgroundResults ?? [], []);
      }
      const idleThreadEvent = providerThreadEvents.find(
        (event) =>
          event.type === "provider-thread.updated" && event.payload.id === idleProviderThreadId,
      );
      assert.equal(
        idleThreadEvent?.type === "provider-thread.updated" ? idleThreadEvent.payload.status : null,
        "idle",
      );
      const activeThreadEvent = providerThreadEvents.find(
        (event) =>
          event.type === "provider-thread.updated" && event.payload.id === activeProviderThreadId,
      );
      assert.equal(
        activeThreadEvent?.type === "provider-thread.updated"
          ? activeThreadEvent.payload.status
          : null,
        "idle",
      );
    }).pipe(Effect.provide(layer));
  },
);

it.effect.each(["local", "remote_pending", "remote_active"] as const)(
  "leaves %s delegated tasks to their own child threads after process loss",
  (target) => {
    const threadId = ThreadId.make("thread_recovery_delegation");
    const settledRunId = RunId.make("run_recovery_delegation_settled");
    const runningRunId = RunId.make("run_recovery_delegation_running");
    const providerThreadId = ProviderThreadId.make("provider_thread_recovery_delegation");
    const claudeInstanceId = ProviderInstanceId.make("claude");
    const driver = ProviderDriverKind.make("claude");
    const settledTaskId = NodeId.make("node_recovery_delegation_settled");
    const runningTaskId = NodeId.make("node_recovery_delegation_running");
    const nativeSubagentId = NodeId.make("node_recovery_native_subagent");
    const delegatedTask = (id: NodeId, runId: RunId) => ({
      id,
      runId,
      origin: "app_owned",
      childThreadId: target === "local" ? ThreadId.make(`thread:delegated-task:${id}`) : null,
      ...(target === "remote_active"
        ? { remoteChild: { environmentId: "remote-environment", threadId: "remote-child" } }
        : {}),
      driver,
      providerInstanceId: claudeInstanceId,
      status: "running",
    });
    const subagentItem = (subagentId: NodeId, runId: RunId, origin: string) => ({
      id: TurnItemId.make(`turn_item:${subagentId}`),
      runId,
      nodeId: subagentId,
      providerThreadId,
      type: "subagent",
      status: "running",
      subagentId,
      origin,
      childThreadId:
        origin === "app_owned" && target === "local"
          ? ThreadId.make(`thread:delegated-task:${subagentId}`)
          : null,
      providerInstanceId: claudeInstanceId,
      title: `subagent ${subagentId}`,
    });
    let committedInput: Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0] | null =
      null;
    const projection = {
      thread: {
        id: threadId,
        providerInstanceId: claudeInstanceId,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      },
      runtimeRequests: [],
      providerSessions: [],
      providerThreads: [
        {
          id: providerThreadId,
          driver,
          providerInstanceId: claudeInstanceId,
          ownerNodeId: null,
          status: "idle",
          pendingBackgroundTasks: [],
        },
      ],
      providerTurns: [
        { runAttemptId: RunAttemptId.make("attempt_recovery_delegation"), status: "running" },
      ],
      runs: [
        {
          id: settledRunId,
          ordinal: 1,
          status: "completed",
          providerThreadId,
          providerInstanceId: claudeInstanceId,
        },
        {
          id: runningRunId,
          ordinal: 2,
          status: "running",
          activeAttemptId: RunAttemptId.make("attempt_recovery_delegation"),
          providerThreadId,
          providerInstanceId: claudeInstanceId,
        },
      ],
      attempts: [],
      nodes: [
        { id: settledTaskId, runId: settledRunId, status: "running", kind: "subagent" },
        { id: runningTaskId, runId: runningRunId, status: "running", kind: "subagent" },
        { id: nativeSubagentId, runId: settledRunId, status: "running", kind: "subagent" },
      ],
      subagents: [
        delegatedTask(settledTaskId, settledRunId),
        delegatedTask(runningTaskId, runningRunId),
        {
          ...delegatedTask(nativeSubagentId, settledRunId),
          origin: "provider_native",
          childThreadId: null,
        },
      ],
      messages: [],
      turnItems: [
        subagentItem(settledTaskId, settledRunId, "app_owned"),
        subagentItem(runningTaskId, runningRunId, "app_owned"),
        subagentItem(nativeSubagentId, settledRunId, "provider_native"),
      ],
    } as unknown as OrchestrationV2ThreadProjection;
    const layer = ProviderRuntimeRecovery.layer.pipe(
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(SqlitePersistence.layerMemory),
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            endDeletedThreadProviderWork: Effect.void,
            getRecoveryThreadIds: (kind) => Effect.succeed(kind === "runtime" ? [threadId] : []),
            getRuntimeRecoveryProjection: () => Effect.succeed(projection),
          }),
          Layer.mock(EventSink.EventSinkV2)({
            commitCommand: (input) => {
              committedInput = input;
              return Effect.succeed({ committed: true, cancelledEffectCount: 0 } as never);
            },
          }),
          layerIdAllocator,
          Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({
            runRecoveryOnce: Effect.succeed(false),
          }),
          Layer.mock(EffectOutbox.EffectOutboxV2)({
            listByCommandId: () => Effect.succeed([]),
            reconcileAfterProcessLoss: Effect.succeed({ requeued: 0, cancelled: 0 }),
          }),
        ),
      ),
    );

    return Effect.gen(function* () {
      yield* (yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService).reconcile("startup");
      const events = committedInput?.events ?? [];
      const touched = events.flatMap((event) =>
        event.type === "turn-item.updated"
          ? event.payload.type === "subagent"
            ? [event.payload.subagentId]
            : []
          : event.type === "subagent.updated" || event.type === "node.updated"
            ? [event.payload.id]
            : [],
      );

      assert.isTrue(
        events.some(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === runningRunId &&
            event.payload.status === "cancelled",
        ),
      );
      assert.notInclude(touched, settledTaskId);
      assert.notInclude(touched, runningTaskId);
      assert.include(touched, nativeSubagentId);

      const noted = events.flatMap((event) =>
        event.type === "run.background-work-cancelled"
          ? event.payload.restartCancelledBackgroundWork.map((work) => work.label)
          : [],
      );
      assert.deepEqual(noted, [`subagent ${nativeSubagentId}`]);
    }).pipe(Effect.provide(layer));
  },
);

it.effect.each([false, true])(
  "reconciles unfinished recovery receipts at startup (superseded=%s)",
  (superseded) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:restart-recovery-receipt");
      const runId = RunId.make("run:restart-recovery-receipt");
      const attemptId = RunAttemptId.make("attempt:restart-recovery-receipt");
      const projection = {
        thread: {
          id: threadId,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          recovery: {
            runId,
            attemptId,
            status: "recovering",
            detail: "Reconciliation pending",
            updatedAt: now,
          },
        },
        runs: [
          {
            id: runId,
            activeAttemptId: attemptId,
            ordinal: 1,
            startedAt: now,
            status: "cancelled",
          },
          ...(superseded
            ? [{ id: RunId.make("run:newer"), ordinal: 2, startedAt: now, status: "completed" }]
            : []),
        ],
        runtimeRequests: [],
        providerSessions: [],
        providerThreads: [],
        providerTurns: [],
        attempts: [],
        nodes: [],
        subagents: [],
        messages: [],
        turnItems: [],
      } as unknown as OrchestrationV2ThreadProjection;
      let updated: OrchestrationV2ThreadProjection["thread"] | undefined;
      const layer = ProviderRuntimeRecovery.layer.pipe(
        Layer.provide(SqlitePersistence.layerMemory),
        Layer.provide(
          Layer.mergeAll(
            ServerSettings.layerTest(),
            layerIdAllocator,
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              endDeletedThreadProviderWork: Effect.void,
              getRecoveryThreadIds: (kind) => Effect.succeed(kind === "runtime" ? [threadId] : []),
              getRuntimeRecoveryProjection: () => Effect.succeed(projection),
            }),
            Layer.mock(EventSink.EventSinkV2)({
              commitCommand: (input) => {
                const event = input.events.find(
                  (event) => event.type === "thread.metadata-updated",
                );
                if (event?.type === "thread.metadata-updated") updated = event.payload;
                return Effect.succeed({ committed: true, cancelledEffectCount: 0 } as never);
              },
            }),
            Layer.mock(EffectOutbox.EffectOutboxV2)({
              reconcileAfterProcessLoss: Effect.succeed({ requeued: 0, cancelled: 0 }),
            }),
            Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({
              runRecoveryOnce: Effect.succeed(false),
            }),
          ),
        ),
      );
      yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService.pipe(
        Effect.flatMap((service) => service.reconcile("startup")),
        Effect.provide(layer),
      );
      assert.isDefined(updated);
      if (superseded) assert.isUndefined(updated?.recovery);
      else {
        assert.equal(updated?.recovery?.status, "failed");
        assert.equal(updated?.recovery?.runId, runId);
        assert.equal(updated?.recovery?.attemptId, attemptId);
      }
    }),
);
