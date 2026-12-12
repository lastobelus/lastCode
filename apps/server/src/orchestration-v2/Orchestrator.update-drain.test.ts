import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  CheckpointScopeId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ThreadId,
  TurnItemId,
  UpdateDrainRequestId,
  UpdateDrainTargetVersion,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ActionRunStore from "../actionResume/ActionRunStore.ts";
import * as UpdateDrainRepository from "../persistence/UpdateDrainRepository.ts";
import * as UpdateDrain from "../updateDrain/UpdateDrain.ts";
import * as UpdateDrainAdmission from "../updateDrain/UpdateDrainAdmission.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as CommandReceipts from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const threadId = ThreadId.make("archive-update:root");
const childId = ThreadId.make("archive-update:child");
const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "example-model" };
const requestId = UpdateDrainRequestId.make("archive-update:request");
const archive = {
  type: "thread.archive" as const,
  commandId: CommandId.make("archive-update:archive"),
  threadId,
  childDisposition: "stop_and_archive" as const,
  expectedChildThreadIds: [childId],
};
const observedArchiveId = CommandId.make("archive-update:failed-archive");
const teardownCommand = (kind: "archive" | "archive retry" | "delete") =>
  kind === "delete"
    ? {
        type: "thread.delete" as const,
        commandId: CommandId.make("archive-update:delete"),
        threadId,
      }
    : kind === "archive retry"
      ? { ...archive, expectedArchiveCommandId: observedArchiveId }
      : archive;
type Gate = { entered: Deferred.Deferred<void>; release: Deferred.Deferred<void> };
const makeGate = Effect.gen(function* () {
  return { entered: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() };
});

const makeHarness = Effect.gen(function* () {
  const database = SqlitePersistence.layerMemory;
  const projections = ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provide(database),
  );
  const archiveRequested = yield* Deferred.make<void>();
  const turnRequested = yield* Deferred.make<void>();
  const watchWakeRequested = yield* Deferred.make<void>();
  const watchWakeStartedWhileClosed = yield* Deferred.make<boolean>();
  const admissionRequests = yield* Queue.unbounded<void>();
  const drainRequests = yield* Queue.unbounded<void>();
  const control = { archiveGate: null as Gate | null, snapshotGate: null as Gate | null };
  const admissionLayer = Layer.effect(
    UpdateDrainAdmission.UpdateDrainAdmission,
    Effect.gen(function* () {
      const delegate = yield* ProjectionStore.ProjectionStoreV2;
      const durableDrain = yield* UpdateDrain.UpdateDrain;
      const pauseAfterSnapshot = Effect.suspend(() => {
        const gate = control.snapshotGate;
        control.snapshotGate = null;
        return gate === null
          ? Effect.void
          : Deferred.succeed(gate.entered, undefined).pipe(
              Effect.andThen(Deferred.await(gate.release)),
            );
      });
      const admission = yield* UpdateDrainAdmission.makeUpdateDrainAdmission().pipe(
        Effect.provideService(ProjectionStore.ProjectionStoreV2, {
          ...delegate,
          getShellSnapshot: (options) =>
            delegate.getShellSnapshot(options).pipe(Effect.tap(() => pauseAfterSnapshot)),
          getToolMaintenanceSnapshot: delegate.getToolMaintenanceSnapshot.pipe(
            Effect.tap(() => pauseAfterSnapshot),
          ),
        }),
      );
      return UpdateDrainAdmission.UpdateDrainAdmission.of({
        ...admission,
        dispatch: (command) =>
          Queue.offer(drainRequests, undefined).pipe(Effect.andThen(admission.dispatch(command))),
        admitPullRequestWatchWake: (effect) =>
          Deferred.succeed(watchWakeRequested, undefined).pipe(
            Effect.andThen(
              admission.admitPullRequestWatchWake(
                durableDrain.status.pipe(
                  Effect.flatMap(({ intent }) =>
                    Deferred.succeed(
                      watchWakeStartedWhileClosed,
                      intent !== null && intent.status !== "cancelled",
                    ),
                  ),
                  Effect.andThen(effect),
                ),
              ),
            ),
          ),
        admit: (kind, effect) =>
          (kind === "thread-archive" || kind === "thread-delete"
            ? Deferred.succeed(archiveRequested, undefined).pipe(
                Effect.andThen(Queue.offer(admissionRequests, undefined)),
              )
            : kind === "thread-turn"
              ? Deferred.succeed(turnRequested, undefined)
              : Effect.void
          ).pipe(
            Effect.andThen(
              admission.admit(
                kind,
                Effect.suspend(() => {
                  const gate =
                    kind === "thread-archive" || kind === "thread-delete"
                      ? control.archiveGate
                      : null;
                  if (gate !== null) control.archiveGate = null;
                  return gate === null
                    ? effect
                    : Deferred.succeed(gate.entered, undefined).pipe(
                        Effect.andThen(Deferred.await(gate.release)),
                        Effect.andThen(effect),
                      );
                }),
              ),
            ),
          ),
      });
    }),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        projections,
        EffectOutbox.layer.pipe(Layer.provide(database)),
        UpdateDrain.layer.pipe(Layer.provide(UpdateDrainRepository.layer), Layer.provide(database)),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
          pendingExecution: Effect.succeed([]),
        }),
        Layer.mock(TerminalManager.TerminalManager)({ refreshMetadata: Effect.succeed([]) }),
      ),
    ),
    Layer.orDie,
  );
  const replay = ProviderReplayHarness.layerWithRegistry(
    { name: "archive-update" },
    ProviderAdapterRegistry.layerFromAdapters([
      {
        instanceId,
        driver: ProviderDriverKind.make("codex"),
        getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
        planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
        openSession: () => Effect.die("Archive admission tests start no provider"),
      },
    ]),
    { databaseLayer: database, runEffectWorker: false, admissionLayer },
  );
  return {
    control,
    archiveRequested,
    turnRequested,
    watchWakeRequested,
    watchWakeStartedWhileClosed,
    admissionRequests,
    drainRequests,
    layer: Layer.mergeAll(
      replay,
      admissionLayer,
      projections,
      CommandReceipts.layer.pipe(Layer.provide(database)),
      EffectOutbox.layer.pipe(Layer.provide(database)),
      ActionRunStore.layer.pipe(Layer.provide(database)),
    ),
  };
});

const seedFamily = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const sink = yield* EventSink.EventSinkV2;
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make("archive-update:create"),
    threadId,
    projectId: ProjectId.make("archive-update:project"),
    title: "Archive update ordering",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  const root = yield* projections.getThread(threadId);
  const now = yield* DateTime.now;
  yield* sink.write({
    events: [
      {
        id: EventId.make("archive-update:child-created"),
        type: "thread.created",
        threadId: childId,
        occurredAt: now,
        payload: {
          ...root,
          id: childId,
          title: "Owned child",
          lineage: {
            parentThreadId: threadId,
            rootThreadId: threadId,
            relationshipToParent: "subagent",
          },
        },
      },
      {
        id: EventId.make("archive-update:provider-binding"),
        type: "provider-thread.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: ProviderThreadId.make("archive-update:provider-thread"),
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: instanceId,
          providerSessionId: ProviderSessionId.make("archive-update:provider-session"),
          appThreadId: threadId,
          ownerNodeId: null,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          status: "idle",
          firstRunOrdinal: null,
          lastRunOrdinal: null,
          handoffIds: [],
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
        },
      },
    ],
  });
});

const startDrain = Effect.gen(function* () {
  const admission = yield* UpdateDrainAdmission.UpdateDrainAdmission;
  return yield* admission.dispatch({
    type: "update-drain.start",
    commandId: CommandId.make("archive-update:start-drain"),
    requestId,
    targetVersion: UpdateDrainTargetVersion.make("1.2.3"),
    createdAt: DateTime.formatIso(yield* DateTime.now),
  });
});

const registerWatch = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make("maintenance-watch:create"),
    threadId,
    projectId: ProjectId.make("maintenance-watch:project"),
    title: "Maintenance watch",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: process.cwd(),
    createdBy: "user",
    creationSource: "web",
  });
  const key = { host: "github.com", repository: "example/maintenance", number: 1 };
  yield* orchestrator.dispatch({
    type: "thread.pull-request.watch",
    commandId: CommandId.make("maintenance-watch:register"),
    threadId,
    ...key,
    watching: true,
    link: { url: "https://github.com/example/maintenance/pull/1", source: "agent" },
  });
  const watch = (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch;
  assert.isDefined(watch);
  return { key, watch };
});

it.effect.each([false, true])(
  "blocks on a registered watch only for an update (maintenance=%s)",
  (maintenance) =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        const admission = yield* UpdateDrainAdmission.UpdateDrainAdmission;
        yield* registerWatch;
        yield* admission.dispatch({
          type: "update-drain.start",
          commandId: CommandId.make("maintenance-watch:start-drain"),
          requestId,
          targetVersion: UpdateDrainTargetVersion.make(maintenance ? "tool-maintenance" : "1.2.3"),
          createdAt: DateTime.formatIso(yield* DateTime.now),
        });
        const status = yield* admission.status;
        assert.equal(status.admission, "closed");
        assert.deepEqual(
          status.blockers,
          maintenance ? [] : [{ type: "thread-background", threadId, status: "monitoring" }],
        );
        const claim = yield* Effect.result(admission.claimActivation({ requestId }));
        assert.equal(claim._tag, maintenance ? "Success" : "Failure");
        if (claim._tag === "Failure") assert.equal(claim.failure.reason, "not_quiescent");
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect("holds a watch wake until maintenance releases admission", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness;
    yield* Effect.gen(function* () {
      const admission = yield* UpdateDrainAdmission.UpdateDrainAdmission;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const { key, watch } = yield* registerWatch;
      const createdAt = DateTime.formatIso(yield* DateTime.now);
      yield* admission.dispatch({
        type: "update-drain.start",
        commandId: CommandId.make("maintenance-watch:start-drain"),
        requestId,
        targetVersion: UpdateDrainTargetVersion.make("tool-maintenance"),
        createdAt,
      });
      const messageId = MessageId.make("maintenance-watch:wake-message");
      const delivery = yield* orchestrator
        .dispatch({
          type: "thread.pull-request-watch.sync",
          commandId: CommandId.make("maintenance-watch:deliver"),
          threadId,
          ...key,
          startedAt: watch.startedAt,
          watch: { ...watch, checksPending: false, wakes: 1 },
          wake: {
            messageId,
            text: "Checks passed",
            notification: {
              source: { kind: "monitor" },
              outcome: "completed",
              summary: "Checks passed",
            },
          },
        })
        .pipe(Effect.forkChild);
      yield* Deferred.await(harness.watchWakeRequested);
      assert.isEmpty((yield* admission.status).blockers);
      assert.isEmpty(
        (yield* orchestrator.getThreadRecords(threadId, ["runs", "messages"])).messages,
      );

      yield* admission.dispatch({
        type: "update-drain.cancel",
        commandId: CommandId.make("maintenance-watch:release"),
        requestId,
        createdAt,
      });
      yield* Fiber.join(delivery);
      assert.isFalse(yield* Deferred.await(harness.watchWakeStartedWhileClosed));
      const { runs, messages } = yield* orchestrator.getThreadRecords(threadId, [
        "runs",
        "messages",
      ]);
      assert.deepEqual(
        messages.map((message) => message.id),
        [messageId],
      );
      assert.deepEqual(
        runs.map((run) => [run.userMessageId, run.status]),
        [[messageId, "starting"]],
      );
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect.each(["starting", "completed"] as const)(
  "blocks maintenance when a held turn advances to %s",
  (status) =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        const admission = yield* UpdateDrainAdmission.UpdateDrainAdmission;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        yield* registerWatch;
        const resume = {
          type: "queue.resume",
          commandId: CommandId.make("maintenance-watch:queue-resume"),
          threadId,
        } as const;
        yield* orchestrator.dispatch(resume);
        for (const index of [0, 1])
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`maintenance-watch:turn:${index}`),
            threadId,
            messageId: MessageId.make(`maintenance-watch:turn:${index}`),
            text: "Test turn",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "user",
            creationSource: "web",
          });
        const { runs } = yield* orchestrator.getThreadRecords(threadId, ["runs"]);
        const [started, queued] = runs;
        assert.isDefined(started);
        assert.isDefined(queued);
        assert.equal(queued.status, "queued");
        const now = yield* DateTime.now;
        yield* sink.write({
          events: [
            {
              type: "run.updated",
              id: EventId.make("maintenance-watch:turn-ended"),
              occurredAt: now,
              threadId,
              runId: started.id,
              payload: { ...started, status: "completed", completedAt: now },
            },
            {
              type: "run.updated",
              id: EventId.make("maintenance-watch:turn-held"),
              occurredAt: now,
              threadId,
              runId: queued.id,
              payload: { ...queued, queueHeld: true },
            },
          ],
        });
        assert.equal((yield* orchestrator.getThreadShell(threadId))?.status, "completed");
        yield* outbox.cancelUnsettled({
          threadId,
          effectTypes: ["provider-turn.start"],
          reason: "Test run already ended",
        });
        yield* admission.dispatch({
          type: "update-drain.start",
          commandId: CommandId.make("maintenance-watch:start-held-drain"),
          requestId,
          targetVersion: UpdateDrainTargetVersion.make("tool-maintenance"),
          createdAt: DateTime.formatIso(now),
        });
        const blocked = yield* Effect.flip(admission.claimActivation({ requestId }));
        assert.equal(blocked.reason, "not_quiescent");
        for (const command of [
          resume,
          { ...resume, commandId: CommandId.make("maintenance-watch:new-queue-resume") },
          {
            type: "queued-run.start",
            commandId: CommandId.make("maintenance-watch:queue-start"),
            threadId,
            runId: queued.id,
          },
        ] as const) {
          const refused = yield* Effect.flip(orchestrator.dispatch(command));
          assert.equal(refused._tag, "OrchestratorDispatchError");
          if (refused._tag === "OrchestratorDispatchError")
            assert.propertyVal(refused.cause as object, "_tag", "UpdateDrainAdmissionError");
        }
        const after = yield* orchestrator.getThreadRecords(threadId, ["runs"]);
        assert.deepInclude(
          after.runs.find((run) => run.id === queued.id),
          { status: "queued", queueHeld: true },
        );

        const shellRead = yield* makeGate;
        harness.control.snapshotGate = shellRead;
        const claim = yield* admission
          .claimActivation({ requestId })
          .pipe(Effect.result, Effect.forkChild);
        yield* Deferred.await(shellRead.entered);
        // Advancing previously accepted work can commit before its provider start effect runs.
        yield* sink.write({
          events: [
            {
              type: "run.updated",
              id: EventId.make("maintenance-watch:held-turn-advanced"),
              occurredAt: now,
              threadId,
              runId: queued.id,
              payload: {
                ...queued,
                status,
                queueHeld: false,
                ...(status === "completed" ? { completedAt: now } : {}),
              },
            },
            ...(status === "completed"
              ? [
                  {
                    type: "turn-item.updated" as const,
                    id: EventId.make("maintenance-watch:command-monitor"),
                    occurredAt: now,
                    threadId,
                    runId: queued.id,
                    payload: {
                      id: TurnItemId.make("maintenance-watch:command-monitor"),
                      type: "command_execution" as const,
                      status: "running" as const,
                      threadId,
                      runId: queued.id,
                      nodeId: queued.rootNodeId,
                      providerThreadId: queued.providerThreadId,
                      providerTurnId: null,
                      nativeItemRef: null,
                      parentItemId: null,
                      ordinal: 100,
                      input: "check-service",
                      monitor: true,
                      title: "Check service",
                      startedAt: now,
                      completedAt: null,
                      updatedAt: now,
                    },
                  },
                ]
              : []),
          ],
        });
        yield* Deferred.succeed(shellRead.release, undefined);
        const afterAdvance = yield* Fiber.join(claim);
        assert.equal(afterAdvance._tag, "Failure");
        if (afterAdvance._tag === "Failure")
          assert.equal(afterAdvance.failure.reason, "not_quiescent");
        if (status === "completed") {
          const blockers = (yield* admission.status).blockers;
          assert.deepEqual(blockers, [
            { threadId, type: "thread-background", status: "monitoring" },
          ]);
        }
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect("blocks maintenance on a saved finalization effect after its turn ends", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness;
    yield* Effect.gen(function* () {
      const admission = yield* UpdateDrainAdmission.UpdateDrainAdmission;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      yield* registerWatch;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("maintenance-watch:finalization-turn"),
        threadId,
        messageId: MessageId.make("maintenance-watch:finalization-turn"),
        text: "Test turn",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const {
        runs: [run],
      } = yield* orchestrator.getThreadRecords(threadId, ["runs"]);
      assert.isDefined(run);
      const now = yield* DateTime.now;
      yield* sink.write({
        events: [
          {
            type: "run.updated",
            id: EventId.make("maintenance-watch:interrupted-before-finalization"),
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "interrupted", completedAt: now },
          },
        ],
      });
      yield* outbox.cancelUnsettled({
        threadId,
        effectTypes: ["provider-turn.start"],
        reason: "Test run already ended",
      });
      const effectId = "maintenance-watch:checkpoint-capture";
      yield* outbox.enqueue([
        {
          id: effectId,
          commandId: CommandId.make(effectId),
          threadId,
          request: {
            type: "checkpoint.capture",
            runId: run.id,
            scopeId: CheckpointScopeId.make("maintenance-watch:scope"),
          },
        },
      ]);
      yield* admission.dispatch({
        type: "update-drain.start",
        commandId: CommandId.make("maintenance-watch:start-finalization-drain"),
        requestId,
        targetVersion: UpdateDrainTargetVersion.make("tool-maintenance"),
        createdAt: DateTime.formatIso(now),
      });
      assert.equal(
        (yield* Effect.flip(admission.claimActivation({ requestId }))).reason,
        "not_quiescent",
      );
      const claimed = yield* outbox.claimNext({ workerId: "maintenance-test" });
      assert.equal(Option.getOrUndefined(claimed)?.id, effectId);
      assert.equal(
        (yield* Effect.flip(admission.claimActivation({ requestId }))).reason,
        "not_quiescent",
      );
      yield* outbox.succeed({ effectId, workerId: "maintenance-test" });
      assert.isEmpty((yield* admission.status).blockers);
      yield* admission.claimActivation({ requestId });
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("uses the Action ledger for a finished Action with a pending follow-up", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness;
    yield* Effect.gen(function* () {
      const admission = yield* UpdateDrainAdmission.UpdateDrainAdmission;
      const actions = yield* ActionRunStore.ActionRunStore;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      yield* registerWatch;
      const { projectId } = yield* projections.getThread(threadId);
      const timestamp = DateTime.formatIso(yield* DateTime.now);
      const result = {
        runId: "saved-action",
        threadId,
        projectId,
        actionId: "example-action",
        actionName: "Example Action",
        terminalId: "action-terminal",
        outcome: "succeeded",
        delivery: "pending",
        startedAt: timestamp,
        finishedAt: timestamp,
        exitCode: 0,
        exitSignal: null,
      } as const;
      yield* actions.save(result);
      yield* admission.dispatch({
        type: "update-drain.start",
        commandId: CommandId.make("maintenance-watch:start-action-drain"),
        requestId,
        targetVersion: UpdateDrainTargetVersion.make("tool-maintenance"),
        createdAt: timestamp,
      });
      assert.deepEqual((yield* admission.status).blockers, [
        { type: "thread-background", threadId, status: "working" },
      ]);
      const blocked = yield* Effect.flip(admission.claimActivation({ requestId }));
      assert.equal(blocked.reason, "not_quiescent");
      yield* actions.save({ ...result, delivery: "disposed", revision: 1 });
      assert.isEmpty((yield* admission.status).blockers);
      yield* admission.claimActivation({ requestId });
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect.each([false, true])(
  "refuses remote activation during drain without side effects (claim race=%s)",
  (claimRace) =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      const gate = yield* makeGate;
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const admission = yield* UpdateDrainAdmission.UpdateDrainAdmission;
        const receipts = yield* CommandReceipts.CommandReceiptStoreV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const sink = yield* EventSink.EventSinkV2;
        yield* seedFamily;
        const thread = yield* projections.getThread(threadId);
        const now = yield* DateTime.now;
        yield* sink.write({
          events: [
            {
              id: EventId.make("remote-drain:link-origin"),
              type: "thread.metadata-updated",
              threadId,
              occurredAt: now,
              payload: { ...thread, linkOrigin: { sessionId: "peer-session", label: "Peer" } },
            },
          ],
        });
        const delegation = {
          parentEnvironmentId: EnvironmentId.make("environment:parent"),
          parentThreadId: ThreadId.make("remote-parent"),
          sourceTaskId: NodeId.make("remote-task"),
          delegationId: "remote-drain-delegation",
        };
        yield* orchestrator.dispatch({
          type: "remote_delegation.prepare",
          commandId: CommandId.make("remote-drain:prepare"),
          threadId,
          association: { ...delegation, linkSessionId: "peer-session", stage: "prepared" },
        });
        const command = {
          type: "remote_delegation.activate" as const,
          commandId: CommandId.make("remote-drain:activate"),
          threadId,
          delegation,
          linkSessionId: "peer-session",
          messageId: MessageId.make("remote-drain:message"),
          text: "Do the delegated work.",
        };
        const before = yield* projections.getThreadProjection(threadId);
        const sequence = (yield* orchestrator.getShellSnapshot()).snapshotSequence;
        yield* startDrain;
        if (claimRace) harness.control.snapshotGate = gate;
        const claiming = claimRace
          ? yield* admission.claimActivation({ requestId }).pipe(Effect.forkChild)
          : undefined;
        if (claiming !== undefined) yield* Deferred.await(gate.entered);
        const activating = yield* orchestrator
          .dispatch(command)
          .pipe(Effect.result, Effect.forkChild);
        if (claiming !== undefined) {
          assert.isTrue(
            yield* Effect.race(
              Deferred.await(harness.turnRequested).pipe(Effect.as(true)),
              Fiber.await(activating).pipe(Effect.as(false)),
            ),
          );
          yield* Deferred.succeed(gate.release, undefined);
          assert.equal((yield* Fiber.join(claiming)).commandType, "update-drain.claim");
        }
        const rejected = yield* Fiber.join(activating);
        assert.equal(rejected._tag, "Failure");
        if (rejected._tag === "Failure") {
          assert.equal(rejected.failure._tag, "OrchestratorDispatchError");
          if (rejected.failure._tag === "OrchestratorDispatchError")
            assert.equal(
              (rejected.failure.cause as { _tag: string })._tag,
              "UpdateDrainAdmissionError",
            );
        }
        assert.equal((yield* orchestrator.getShellSnapshot()).snapshotSequence, sequence);
        assert.deepEqual(yield* projections.getThreadProjection(threadId), before);
        assert.isTrue(Option.isNone(yield* receipts.getByCommandId(command.commandId)));
        assert.isEmpty(yield* outbox.listByCommandId(command.commandId));
        if (!claimRace) {
          yield* admission.dispatch({
            type: "update-drain.cancel",
            commandId: CommandId.make("remote-drain:cancel"),
            requestId,
            createdAt: DateTime.formatIso(now),
          });
          yield* orchestrator.dispatch(command);
          const accepted = yield* projections.getThreadProjection(threadId);
          assert.lengthOf(accepted.runs, 1);
          assert.deepEqual(accepted.runs[0]?.remoteDelegation, delegation);
          assert.equal(accepted.thread.remoteDelegations?.[0]?.stage, "active");
          yield* admission.dispatch({
            type: "update-drain.start",
            commandId: CommandId.make("remote-drain:start-again"),
            requestId: UpdateDrainRequestId.make("remote-drain:second-request"),
            targetVersion: UpdateDrainTargetVersion.make("1.2.3"),
            createdAt: DateTime.formatIso(now),
          });
          const acceptedSequence = (yield* orchestrator.getShellSnapshot()).snapshotSequence;
          yield* orchestrator.dispatch(command);
          assert.equal((yield* orchestrator.getShellSnapshot()).snapshotSequence, acceptedSequence);
          assert.lengthOf((yield* projections.getThreadProjection(threadId)).runs, 1);
        }
      }).pipe(
        Effect.ensuring(Deferred.succeed(gate.release, undefined)),
        Effect.provide(harness.layer),
      );
    }),
);

it.effect("commits an admitted archive before drain and prevents activation until it settles", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness;
    const gate = yield* makeGate;
    harness.control.archiveGate = gate;
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const admission = yield* UpdateDrainAdmission.UpdateDrainAdmission;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      yield* seedFamily;
      const archiving = yield* orchestrator.dispatch(archive).pipe(Effect.forkChild);
      assert.isTrue(
        yield* Effect.race(
          Deferred.await(gate.entered).pipe(Effect.as(true)),
          Fiber.await(archiving).pipe(Effect.as(false)),
        ),
      );
      const drainRequested = yield* Deferred.make<void>();
      const claiming = yield* Deferred.succeed(drainRequested, undefined).pipe(
        Effect.andThen(startDrain),
        Effect.andThen(admission.claimActivation({ requestId })),
        Effect.result,
        Effect.forkChild,
      );
      yield* Deferred.await(drainRequested);
      yield* Deferred.succeed(gate.release, undefined);
      yield* Fiber.join(archiving);
      const claim = yield* Fiber.join(claiming);
      assert.equal(claim._tag, "Failure");
      if (claim._tag === "Failure") assert.equal(claim.failure.reason, "not_quiescent");
      for (const id of [threadId, childId])
        assert.equal((yield* projections.getThread(id)).archivePending?.status, "stopping");
      assert.equal((yield* admission.status).intent?.status, "draining");
      assert.lengthOf(yield* outbox.listByCommandId(archive.commandId), 1);

      // Already admitted teardown can complete during drain; replay starts no new teardown.
      yield* orchestrator.dispatch({
        type: "thread.archive.complete",
        commandId: CommandId.make("archive-update:complete"),
        threadId,
        requestId: archive.commandId,
      });
      assert.deepEqual(
        (yield* admission.status).blockers,
        [
          { type: "thread-cleanup" as const, threadId },
          { type: "thread-cleanup" as const, threadId: childId },
        ].toSorted((a, b) => a.threadId.localeCompare(b.threadId)),
      );
      assert.equal(
        (yield* admission.claimActivation({ requestId }).pipe(Effect.result))._tag,
        "Failure",
      );
      // Drain the durable archive/terminal rows; no runtime is started by this test.
      const durableEffects = [
        ...(yield* outbox.listByCommandId(archive.commandId)),
        ...(yield* outbox.listByCommandId(CommandId.make("archive-update:complete"))),
      ];
      for (const _effect of durableEffects) {
        const next = Option.getOrThrow(yield* outbox.claimNext({ workerId: "test-cleanup" }));
        yield* outbox.succeed({ effectId: next.id, workerId: "test-cleanup" });
      }
      yield* admission.claimActivation({ requestId });
      const sequence = (yield* orchestrator.getShellSnapshot()).snapshotSequence;
      yield* orchestrator.dispatch(archive);
      const conflict = yield* orchestrator
        .dispatch({ ...archive, threadId: childId })
        .pipe(Effect.flip);
      assert.equal(conflict._tag, "OrchestratorCommandIdConflictError");
      assert.equal((yield* orchestrator.getShellSnapshot()).snapshotSequence, sequence);
      assert.lengthOf(yield* outbox.listByCommandId(archive.commandId), 1);
    }).pipe(
      Effect.ensuring(Deferred.succeed(gate.release, undefined)),
      Effect.provide(harness.layer),
    );
  }),
);

it.effect.each(["archive", "archive retry", "delete"] as const)(
  "refuses %s between the activation snapshot and claim without side effects",
  (kind) =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      const gate = yield* makeGate;
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const admission = yield* UpdateDrainAdmission.UpdateDrainAdmission;
        const receipts = yield* CommandReceipts.CommandReceiptStoreV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        yield* seedFamily;
        if (kind === "archive retry") {
          const root = yield* projections.getThread(threadId);
          const now = yield* DateTime.now;
          const sink = yield* EventSink.EventSinkV2;
          yield* sink.write({
            events: [
              {
                id: EventId.make("archive-update:failed"),
                type: "thread.metadata-updated",
                threadId,
                occurredAt: now,
                payload: {
                  ...root,
                  archivePending: {
                    threadId,
                    commandId: observedArchiveId,
                    status: "failed",
                    childDisposition: "stop_and_archive",
                    childThreadIds: [childId],
                    archiveThreadIds: [threadId, childId],
                    promoteThreadIds: [],
                    error: "Controlled failure",
                  },
                },
              },
            ],
          });
        }
        const command = teardownCommand(kind);
        const before = yield* Effect.forEach([threadId, childId], (id) =>
          projections.getThreadProjection(id),
        );
        const sequence = (yield* orchestrator.getShellSnapshot()).snapshotSequence;
        yield* startDrain;
        harness.control.snapshotGate = gate;
        const claiming = yield* admission.claimActivation({ requestId }).pipe(Effect.forkChild);
        yield* Deferred.await(gate.entered);
        const archiving = yield* orchestrator
          .dispatch(command)
          .pipe(Effect.result, Effect.forkChild);
        assert.isTrue(
          yield* Effect.race(
            Deferred.await(harness.archiveRequested).pipe(Effect.as(true)),
            Fiber.await(archiving).pipe(Effect.as(false)),
          ),
        );
        yield* Deferred.succeed(gate.release, undefined);
        assert.equal((yield* Fiber.join(claiming)).commandType, "update-drain.claim");
        const rejected = yield* Fiber.join(archiving);
        assert.equal(rejected._tag, "Failure");
        if (rejected._tag === "Failure") {
          assert.equal(rejected.failure._tag, "OrchestratorDispatchError");
          if (rejected.failure._tag === "OrchestratorDispatchError")
            assert.equal(
              (rejected.failure.cause as { _tag: string })._tag,
              "UpdateDrainAdmissionError",
            );
        }
        const afterClaim = { ...command, commandId: CommandId.make("archive-update:after-claim") };
        assert.equal(
          (yield* orchestrator.dispatch(afterClaim).pipe(Effect.result))._tag,
          "Failure",
        );
        assert.equal((yield* admission.status).intent?.status, "claimed");
        assert.equal((yield* orchestrator.getShellSnapshot()).snapshotSequence, sequence);
        assert.deepEqual(
          yield* Effect.forEach([threadId, childId], (id) => projections.getThreadProjection(id)),
          before,
        );
        for (const command of [teardownCommand(kind), afterClaim]) {
          assert.isTrue(Option.isNone(yield* receipts.getByCommandId(command.commandId)));
          assert.isEmpty(yield* outbox.listByCommandId(command.commandId));
        }
      }).pipe(
        Effect.ensuring(Deferred.succeed(gate.release, undefined)),
        Effect.provide(harness.layer),
      );
    }),
);

it.effect(
  "refuses new archive during drain and leaves its identity retryable after cancellation",
  () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const admission = yield* UpdateDrainAdmission.UpdateDrainAdmission;
        const receipts = yield* CommandReceipts.CommandReceiptStoreV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        yield* seedFamily;
        const before = yield* Effect.forEach([threadId, childId], (id) =>
          projections.getThreadProjection(id),
        );
        yield* startDrain;
        assert.equal((yield* orchestrator.dispatch(archive).pipe(Effect.result))._tag, "Failure");
        assert.deepEqual(
          yield* Effect.forEach([threadId, childId], (id) => projections.getThreadProjection(id)),
          before,
        );
        assert.isTrue(Option.isNone(yield* receipts.getByCommandId(archive.commandId)));
        assert.isEmpty(yield* outbox.listByCommandId(archive.commandId));
        yield* admission.dispatch({
          type: "update-drain.cancel",
          commandId: CommandId.make("archive-update:cancel"),
          requestId,
          createdAt: DateTime.formatIso(yield* DateTime.now),
        });
        yield* orchestrator.dispatch(archive);
        assert.equal((yield* projections.getThread(threadId)).archivePending?.status, "stopping");
        assert.equal(
          Option.getOrThrow(yield* receipts.getByCommandId(archive.commandId)).status,
          "accepted",
        );
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect("keeps an accepted idle deletion blocked through pending and running cleanup", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness;
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const admission = yield* UpdateDrainAdmission.UpdateDrainAdmission;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      yield* seedFamily;
      const command = teardownCommand("delete");
      yield* orchestrator.dispatch(command);
      assert.isNotNull((yield* projections.getThread(threadId)).deletedAt);
      yield* startDrain;
      assert.isNotEmpty(yield* outbox.pendingCleanup);
      assert.equal(
        (yield* admission.claimActivation({ requestId }).pipe(Effect.result))._tag,
        "Failure",
      );
      const pending = [
        ...(yield* outbox.listByCommandId(command.commandId)),
        ...(yield* outbox.listByCommandId(CommandId.make(`${command.commandId}:owned:${childId}`))),
      ];
      for (const _effect of pending) {
        const running = Option.getOrThrow(yield* outbox.claimNext({ workerId: "delete-cleanup" }));
        // Deleted history can be purged after the cleanup that blocks activation.
        if (running.request.type !== "thread-content.purge") {
          assert.equal(
            (yield* admission.claimActivation({ requestId }).pipe(Effect.result))._tag,
            "Failure",
          );
        }
        yield* outbox.succeed({ effectId: running.id, workerId: "delete-cleanup" });
      }
      yield* admission.claimActivation({ requestId });
      const sequence = (yield* orchestrator.getShellSnapshot()).snapshotSequence;
      yield* orchestrator.dispatch(command);
      assert.equal((yield* orchestrator.getShellSnapshot()).snapshotSequence, sequence);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect(
  "allows settlement during drain and replays it after activation, while refusing new teardown producers",
  () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const admission = yield* UpdateDrainAdmission.UpdateDrainAdmission;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const receipts = yield* CommandReceipts.CommandReceiptStoreV2;
        yield* seedFamily;
        yield* startDrain;
        const settle = {
          type: "thread.settle" as const,
          commandId: CommandId.make("settle-during-drain"),
          threadId,
        };
        yield* orchestrator.dispatch(settle);
        const pending = yield* outbox.listByCommandId(settle.commandId);
        for (let count = 0; count < pending.length; count += 1) {
          const effect = Option.getOrThrow(yield* outbox.claimNext({ workerId: "settle-cleanup" }));
          yield* outbox.succeed({ effectId: effect.id, workerId: "settle-cleanup" });
        }
        yield* admission.claimActivation({ requestId });
        yield* orchestrator.dispatch(settle);
        const before = (yield* orchestrator.getShellSnapshot()).snapshotSequence;
        const commands = [
          { type: "thread.settle" as const },
          { type: "thread.auto-settle" as const, snapshotAt: yield* DateTime.now },
          {
            type: "provider-session.detach" as const,
            providerSessionId: ProviderSessionId.make("archive-update:provider-session"),
          },
          { type: "thread.worktree-cleanup.retry" as const },
          { type: "thread.runtime-mode.set" as const, runtimeMode: "approval-required" as const },
          {
            type: "thread.model-selection.set" as const,
            modelSelection: { ...modelSelection, model: "other-model" },
          },
          { type: "provider.switch" as const, modelSelection },
          { type: "thread.metadata.update" as const, worktreePath: "/work/other" },
        ].map((command) => ({
          ...command,
          threadId,
          commandId: CommandId.make(`claimed:${command.type}`),
        }));
        for (const command of commands) {
          const failure = yield* orchestrator.dispatch(command).pipe(Effect.flip);
          assert.equal(failure._tag, "OrchestratorDispatchError");
          if (failure._tag === "OrchestratorDispatchError")
            assert.equal((failure.cause as { _tag: string })._tag, "UpdateDrainAdmissionError");
          assert.isTrue(Option.isNone(yield* receipts.getByCommandId(command.commandId)));
          assert.isEmpty(yield* outbox.listByCommandId(command.commandId));
        }
        assert.equal((yield* orchestrator.getShellSnapshot()).snapshotSequence, before);
        // Unrelated metadata is still available for work that has already finished.
        yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("claimed:title"),
          threadId,
          title: "Finished",
        });
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect.each(["queued", "deleting"] as const)(
  "retains real deleted-thread %s worktree cleanup and accepts its completion during drain",
  (status) =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const admission = yield* UpdateDrainAdmission.UpdateDrainAdmission;
        const sink = yield* EventSink.EventSinkV2;
        yield* seedFamily;
        const thread = yield* projections.getThread(threadId);
        const now = yield* DateTime.now;
        const iso = DateTime.formatIso(now);
        const paths = { repositoryRoot: "/work/example", worktreePath: "/work/example-child" };
        const cleanup =
          status === "queued"
            ? { ...paths, status, queuedAt: iso, blockedByThreadId: childId }
            : { ...paths, status, startedAt: iso };
        yield* sink.write({
          events: [
            {
              id: EventId.make(`cleanup:${status}`),
              type: "thread.deleted",
              threadId,
              occurredAt: now,
              payload: { ...thread, deletedAt: now, worktreeCleanup: cleanup },
            },
          ],
        });
        const shell = yield* projections.getShellSnapshot();
        assert.equal(
          shell.threads.find((thread) => thread.id === threadId)?.worktreeCleanup?.status,
          status,
        );
        yield* startDrain;
        assert.deepEqual((yield* admission.status).blockers, [
          { type: "thread-cleanup", threadId },
        ]);
        assert.equal(
          (yield* admission.claimActivation({ requestId }).pipe(Effect.result))._tag,
          "Failure",
        );
        const deleting = { ...paths, status: "deleting" as const, startedAt: iso };
        if (status === "queued") {
          yield* orchestrator.dispatch({
            type: "thread.worktree-cleanup.update",
            commandId: CommandId.make("cleanup:start"),
            threadId,
            expectedCleanup: cleanup,
            cleanup: deleting,
          });
          assert.equal(
            (yield* admission.claimActivation({ requestId }).pipe(Effect.result))._tag,
            "Failure",
          );
        }
        yield* orchestrator.dispatch({
          type: "thread.worktree-cleanup.update",
          commandId: CommandId.make("cleanup:finish"),
          threadId,
          expectedCleanup: deleting,
          cleanup: null,
        });
        assert.isNull(yield* projections.getThreadShell(threadId));
        yield* admission.claimActivation({ requestId });
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect("allows activation with failed worktree history and refuses a fresh retry", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness;
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const admission = yield* UpdateDrainAdmission.UpdateDrainAdmission;
      const sink = yield* EventSink.EventSinkV2;
      const receipts = yield* CommandReceipts.CommandReceiptStoreV2;
      yield* seedFamily;
      const thread = yield* projections.getThread(threadId);
      const now = yield* DateTime.now;
      const iso = DateTime.formatIso(now);
      yield* sink.write({
        events: [
          {
            id: EventId.make("cleanup:failed"),
            type: "thread.deleted",
            threadId,
            occurredAt: now,
            payload: {
              ...thread,
              deletedAt: now,
              worktreeCleanup: {
                repositoryRoot: "/work/example",
                worktreePath: "/work/example-child",
                status: "failed",
                startedAt: iso,
                failedAt: iso,
                error: "Controlled failure",
              },
            },
          },
        ],
      });
      yield* startDrain;
      const retry = {
        type: "thread.worktree-cleanup.retry" as const,
        threadId,
        commandId: CommandId.make("cleanup:retry"),
      };
      assert.equal((yield* orchestrator.dispatch(retry).pipe(Effect.result))._tag, "Failure");
      assert.equal((yield* projections.getThread(threadId)).worktreeCleanup?.status, "failed");
      assert.isTrue(Option.isNone(yield* receipts.getByCommandId(retry.commandId)));
      assert.isEmpty((yield* admission.status).blockers);
      yield* admission.claimActivation({ requestId });
      assert.equal((yield* orchestrator.dispatch(retry).pipe(Effect.result))._tag, "Failure");
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect.each(["archive", "delete"] as const)(
  "replays a duplicate %s queued behind its commit and a closing drain",
  (kind) =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      const gate = yield* makeGate;
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        yield* seedFamily;
        const command = teardownCommand(kind);
        harness.control.archiveGate = gate;
        const original = yield* orchestrator.dispatch(command).pipe(Effect.forkChild);
        yield* Deferred.await(gate.entered);
        yield* Queue.take(harness.admissionRequests);
        const draining = yield* startDrain.pipe(Effect.forkChild);
        yield* Queue.take(harness.drainRequests);
        const duplicate = yield* orchestrator.dispatch(command).pipe(Effect.forkChild);
        yield* Queue.take(harness.admissionRequests);
        yield* Deferred.succeed(gate.release, undefined);
        const accepted = yield* Fiber.join(original);
        yield* Fiber.join(draining);
        const replayed = yield* Fiber.join(duplicate);
        assert.equal(replayed.sequence, accepted.sequence);
        assert.deepEqual(
          replayed.storedEvents.map((stored) => [stored.sequence, stored.event.id]),
          accepted.storedEvents.map((stored) => [stored.sequence, stored.event.id]),
        );
        assert.equal((yield* orchestrator.getShellSnapshot()).snapshotSequence, accepted.sequence);
        const effects = yield* outbox.listByCommandId(command.commandId);
        assert.equal(new Set(effects.map((effect) => effect.id)).size, effects.length);
        const conflict = { ...command, threadId: childId };
        assert.equal(
          (yield* orchestrator.dispatch(conflict).pipe(Effect.flip))._tag,
          "OrchestratorCommandIdConflictError",
        );
      }).pipe(
        Effect.ensuring(Deferred.succeed(gate.release, undefined)),
        Effect.provide(harness.layer),
      );
    }),
);

it.effect("refuses an accepted workspace cleanup after claim when it would detach a provider", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness;
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const admission = yield* UpdateDrainAdmission.UpdateDrainAdmission;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const receipts = yield* CommandReceipts.CommandReceiptStoreV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sink = yield* EventSink.EventSinkV2;
      yield* seedFamily;
      const binding = {
        type: "thread.metadata.update" as const,
        commandId: CommandId.make("workspace:binding"),
        threadId,
        worktreePath: "/worktree",
        branch: "feature",
      };
      const acceptedBinding = yield* orchestrator.dispatch(binding);
      for (const _effect of yield* outbox.listByCommandId(binding.commandId)) {
        const next = Option.getOrThrow(yield* outbox.claimNext({ workerId: "workspace-cleanup" }));
        yield* outbox.succeed({ effectId: next.id, workerId: "workspace-cleanup" });
      }
      const { providerThreads } = yield* projections.getThreadRecords(threadId, [
        "providerThreads",
      ]);
      const providerSessionId = providerThreads[0]!.providerSessionId;
      if (providerSessionId === null) assert.fail("Seeded provider thread has no session.");
      yield* sink.write({
        events: [
          {
            id: EventId.make("workspace:idle-provider-rebound"),
            type: "provider-thread.updated",
            threadId,
            occurredAt: yield* DateTime.now,
            payload: { ...providerThreads[0]!, status: "idle" },
          },
          {
            id: EventId.make("workspace:idle-session-attached"),
            type: "provider-session.attached",
            threadId,
            occurredAt: yield* DateTime.now,
            payload: {
              id: providerSessionId,
              driver: ProviderDriverKind.make("codex"),
              providerInstanceId: instanceId,
              status: "ready",
              cwd: "/worktree",
              model: modelSelection.model,
              capabilities: CodexProviderCapabilitiesV2,
              createdAt: yield* DateTime.now,
              updatedAt: yield* DateTime.now,
              lastError: null,
            },
          },
        ],
      });
      yield* startDrain;
      yield* admission.claimActivation({ requestId });
      const completion = {
        type: "thread.workspace.complete" as const,
        commandId: CommandId.make("workspace:late-cleanup"),
        requestId: CommandId.make("archive-update:create"),
        threadId,
        runId: null,
        expectedWorktreePath: "/worktree",
        worktreePath: null,
        branch: null,
      };
      assert.equal((yield* orchestrator.dispatch(completion).pipe(Effect.result))._tag, "Failure");
      assert.equal((yield* projections.getThread(threadId)).worktreePath, "/worktree");
      assert.isTrue(Option.isNone(yield* receipts.getByCommandId(completion.commandId)));
      assert.deepEqual(yield* outbox.listByCommandId(completion.commandId), []);
      assert.equal((yield* admission.status).intent?.status, "claimed");
      // A normal replay retains its existing receipt after claim.
      assert.equal((yield* orchestrator.dispatch(binding)).sequence, acceptedBinding.sequence);
    }).pipe(Effect.provide(harness.layer));
  }),
);
