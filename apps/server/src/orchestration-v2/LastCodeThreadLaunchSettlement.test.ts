import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it, vi } from "@effect/vitest";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import type { SettleThreadLaunchInput } from "@t3tools/contracts/threadLaunchSettlement";
import { UpdateDrainRequestId, UpdateDrainTargetVersion } from "@t3tools/contracts/updateDrain";
import { WsRpcGroup } from "@t3tools/contracts/rpc";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as RpcTest from "effect/rpc/RpcTest";
import * as SqlClient from "effect/sql/SqlClient";

import * as RpcAuthorization from "../auth/RpcAuthorization.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as UpdateDrainRepository from "../persistence/UpdateDrainRepository.ts";
import * as UpdateDrain from "../updateDrain/UpdateDrain.ts";
import * as UpdateDrainAdmission from "../updateDrain/UpdateDrainAdmission.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import { planProjectCommand } from "./ProjectCommands.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { modelSelection, providerDriver } from "./testkit/foundationPersistence/fixtures.ts";

const environmentId = EnvironmentId.make("launch-environment");
const projectId = ProjectId.make("worker-project");
const otherProjectId = ProjectId.make("other-project");
const method = ORCHESTRATION_V2_WS_METHODS.settleThreadLaunch;
const group = WsRpcGroup.omit(
  ...[...WsRpcGroup.requests.keys()].filter(
    (tag): tag is Exclude<keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES, typeof method> =>
      tag !== method,
  ),
);
const adapter = {
  instanceId: modelSelection.instanceId,
  driver: providerDriver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("Launch settlement tests do not start providers"),
} satisfies ProviderAdapter.ProviderAdapter["Service"];

function layerFor(database: ReturnType<typeof Sqlite.layerFromPath> | typeof Sqlite.layerMemory) {
  const databaseLayer = database.pipe(Layer.provide(NodeServices.layer));
  const admissionLayer = UpdateDrainAdmission.layerOffline.pipe(
    Layer.provide(UpdateDrain.layer),
    Layer.provide(UpdateDrainRepository.layer),
    Layer.provide(databaseLayer),
    Layer.orDie,
  );
  return Layer.mergeAll(
    databaseLayer,
    admissionLayer,
    ProviderReplayHarness.layerWithRegistry(
      { name: "thread-launch-settlement" },
      ProviderAdapterRegistry.layerFromAdapters([adapter]),
      { databaseLayer, admissionLayer, runEffectWorker: false },
    ),
  );
}
const layerMemory = layerFor(Sqlite.layerMemory);

function reservation(id: string): SettleThreadLaunchInput {
  const threadId = ThreadId.make(id);
  return {
    threadId,
    commandId: CommandId.make(`bridge:${threadId}:${"a".repeat(64)}`),
    projectId,
    environmentId,
  };
}

const createProject = Effect.fnUntraced(function* (id: ProjectId) {
  const sink = yield* EventSink.EventSinkV2;
  const now = yield* DateTime.now;
  const commandId = CommandId.make(`create:${id}`);
  const event = yield* planProjectCommand({
    command: {
      type: "project.create",
      commandId,
      projectId: id,
      title: id,
      workspaceRoot: `/workspace/${id}`,
    },
    state: { project: undefined, workspaceOwner: undefined },
    eventId: EventId.make(`event:${id}`),
    now,
  }).pipe(Effect.fromResult);
  yield* sink.commitProjectCommand({
    commandId,
    projectId: id,
    commandType: "project.create",
    acceptedAt: now,
    event,
  });
});

function createClaim({ commandId, threadId, projectId }: SettleThreadLaunchInput) {
  return {
    type: "thread.create",
    commandId,
    threadId,
    projectId,
    title: "Worker",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  } as const;
}

const dispatchLaunch = Effect.fnUntraced(function* (input: SettleThreadLaunchInput) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const workspaceStrategy = { type: "root" } as const;
  const initialMessage = {
    messageId: MessageId.make(`message:${input.threadId}`),
    text: "Begin",
    attachments: [],
  };
  return yield* orchestrator.dispatchLaunch({
    claim: { ...createClaim(input), initialMessage: { ...initialMessage, workspaceStrategy } },
    initialMessage: {
      ...initialMessage,
      type: "message.dispatch",
      commandId: CommandId.make(`${input.commandId}:initial-message`),
      threadId: input.threadId,
      modelSelection,
      dispatchMode: { type: "defer_start", workspaceStrategy },
      createdBy: "user",
      creationSource: "web",
    },
  });
});

it.effect("settles a launch refused before any write during tool maintenance", () =>
  Effect.gen(function* () {
    const admission = yield* UpdateDrainAdmission.UpdateDrainAdmission;
    const sink = yield* EventSink.EventSinkV2;
    const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
    const input = reservation("maintenance-worker");
    const requestId = UpdateDrainRequestId.make("maintenance-drain");
    const createdAt = DateTime.formatIso(yield* DateTime.now);
    yield* createProject(projectId);
    yield* admission.dispatch({
      type: "update-drain.start",
      requestId,
      commandId: CommandId.make("start-maintenance-drain"),
      targetVersion: UpdateDrainTargetVersion.make(UpdateDrainAdmission.TOOL_MAINTENANCE_TARGET),
      createdAt,
    });

    const refused = yield* dispatchLaunch(input).pipe(Effect.flip);
    assert.instanceOf(refused, Orchestrator.OrchestratorDispatchError);
    assert.propertyVal(refused.cause, "reason", "update_draining");
    assert.isTrue(Option.isNone(yield* receipts.getByCommandId(input.commandId)));
    assert.equal(yield* sink.latestSequence({ threadId: input.threadId }), 0);
    assert.deepEqual(yield* sink.settleThreadLaunch(input, environmentId), {
      ...input,
      state: "cancelled",
    });

    yield* admission.dispatch({
      type: "update-drain.cancel",
      requestId,
      commandId: CommandId.make("release-maintenance-drain"),
      createdAt,
    });
    const retry = yield* dispatchLaunch(input).pipe(Effect.flip);
    assert.instanceOf(retry, Orchestrator.OrchestratorDispatchError);
    assert.propertyVal(retry.cause, "_tag", "EventSinkWriteError");
    assert.equal(yield* sink.latestSequence({ threadId: input.threadId }), 0);
    assert.deepEqual(yield* sink.settleThreadLaunch(input, environmentId), {
      ...input,
      state: "cancelled",
    });
  }).pipe(Effect.provide(layerMemory)),
);

it.effect(
  "cancels a planned launch before it writes and bars both create paths after reopening",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "launch-settlement-" });
      const layer = layerFor(Sqlite.layerFromPath(path.join(directory, "state.sqlite")));
      const input = reservation("cancelled-worker");

      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        yield* createProject(projectId);
        const planned = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        const commit = sink.commitCommand;
        const pause = vi.spyOn(sink, "commitCommand").mockImplementation((command) =>
          command.commandId === input.commandId
            ? Effect.gen(function* () {
                assert.isTrue(command.events.some(({ type }) => type === "run.created"));
                yield* Deferred.succeed(planned, undefined);
                yield* Deferred.await(resume);
                return yield* commit(command);
              })
            : commit(command),
        );
        yield* Effect.gen(function* () {
          const launch = yield* Effect.forkChild(dispatchLaunch(input).pipe(Effect.flip));
          yield* Deferred.await(planned);
          assert.deepEqual(yield* sink.settleThreadLaunch(input, environmentId), {
            ...input,
            state: "cancelled",
          });
          yield* Deferred.succeed(resume, undefined);
          assert.equal((yield* Fiber.join(launch))._tag, "OrchestratorDispatchError");
          assert.isNull(yield* projections.findThread(input.threadId));
          assert.isTrue(Option.isNone(yield* receipts.getByCommandId(input.commandId)));
          assert.deepEqual(yield* outbox.listByCommandId(input.commandId), []);
          assert.equal(yield* sink.latestSequence({ threadId: input.threadId }), 0);
        }).pipe(
          Effect.ensuring(
            Deferred.succeed(resume, undefined).pipe(
              Effect.andThen(Effect.sync(() => pause.mockRestore())),
            ),
          ),
        );
      }).pipe(Effect.provide(layer));

      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        assert.deepEqual(yield* sink.settleThreadLaunch(input, environmentId), {
          ...input,
          state: "cancelled",
        });
        assert.equal(
          (yield* dispatchLaunch(input).pipe(Effect.flip))._tag,
          "OrchestratorDispatchError",
        );
        assert.equal(
          (yield* orchestrator
            .dispatch({ ...createClaim(input), commandId: CommandId.make("regular-create") })
            .pipe(Effect.flip))._tag,
          "OrchestratorDispatchError",
        );
        assert.equal(yield* sink.latestSequence({ threadId: input.threadId }), 0);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("adopts the committed launch after archiving and pruning its first message", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const input = reservation("committed-worker");
    yield* createProject(projectId);
    const { claimed } = yield* dispatchLaunch(input);
    assert.isTrue(claimed.storedEvents.some(({ event }) => event.type === "run.created"));
    assert.deepEqual(yield* sink.settleThreadLaunch(input, environmentId), {
      ...input,
      state: "created",
    });

    const thread = yield* projections.getThread(input.threadId);
    const now = yield* DateTime.now;
    yield* sink.write({
      events: [
        {
          id: EventId.make("archived-worker"),
          threadId: input.threadId,
          type: "thread.archived",
          occurredAt: now,
          payload: { ...thread, archivedAt: now, updatedAt: now },
        },
      ],
    });
    yield* sql`DELETE FROM orchestration_events WHERE stream_id = ${input.threadId} AND event_type = 'message.updated'`;
    yield* sql`DELETE FROM orchestration_v2_projection_messages WHERE thread_id = ${input.threadId}`;
    assert.deepEqual(yield* sink.settleThreadLaunch(input, environmentId), {
      ...input,
      state: "created",
    });

    yield* sink.write({
      events: [
        {
          id: EventId.make("deleted-worker"),
          threadId: input.threadId,
          type: "thread.deleted",
          occurredAt: now,
          payload: { ...thread, deletedAt: now, updatedAt: now },
        },
      ],
    });
    assert.equal(
      (yield* sink.settleThreadLaunch(input, environmentId).pipe(Effect.flip))._tag,
      "SettleThreadLaunchError",
    );
  }).pipe(Effect.provide(layerMemory)),
);

it.effect("refuses mismatched identities and incomplete commit evidence", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const sql = yield* SqlClient.SqlClient;
    const input = reservation("identity-worker");
    const wrongCommand = CommandId.make(`bridge:${input.threadId}:${"b".repeat(64)}`);
    yield* createProject(projectId);
    yield* createProject(otherProjectId);
    for (const mismatch of [
      { environmentId: EnvironmentId.make("other-environment") },
      { commandId: CommandId.make("non-bridge-command") },
      { threadId: ThreadId.make("other-thread") },
      { projectId: ProjectId.make("unregistered-project") },
    ]) {
      assert.equal(
        (yield* sink.settleThreadLaunch({ ...input, ...mismatch }, environmentId).pipe(Effect.flip))
          ._tag,
        "SettleThreadLaunchError",
      );
    }

    yield* dispatchLaunch(input);
    for (const mismatch of [{ commandId: wrongCommand }, { projectId: otherProjectId }]) {
      assert.equal(
        (yield* sink.settleThreadLaunch({ ...input, ...mismatch }, environmentId).pipe(Effect.flip))
          ._tag,
        "SettleThreadLaunchError",
      );
    }
    yield* sql`DELETE FROM orchestration_v2_projection_threads WHERE thread_id = ${input.threadId}`;
    assert.equal(
      (yield* sink.settleThreadLaunch(input, environmentId).pipe(Effect.flip))._tag,
      "SettleThreadLaunchError",
    );
    assert.equal(
      (yield* sink
        .settleThreadLaunch({ ...input, commandId: wrongCommand }, environmentId)
        .pipe(Effect.flip))._tag,
      "SettleThreadLaunchError",
    );
  }).pipe(Effect.provide(layerMemory)),
);

it.effect("requires orchestration operate scope before it records a cancellation", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const input = reservation("authorized-worker");
    yield* createProject(projectId);
    const handler = group.toLayerHandler(method, (request) =>
      sink.settleThreadLaunch(request, environmentId),
    );
    const reader = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(Layer.merge(handler, RpcAuthorization.layer([AuthOrchestrationReadScope]))),
    );
    const refusal = yield* reader[method](input).pipe(Effect.flip);
    assert.equal(refusal._tag, "EnvironmentAuthorizationError");
    assert.propertyVal(refusal, "requiredPermission", AuthOrchestrationOperateScope);
    const sql = yield* SqlClient.SqlClient;
    assert.deepEqual(yield* sql`SELECT 1 FROM lastcode_thread_launch_cancellations`, []);

    const operator = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(Layer.merge(handler, RpcAuthorization.layer([AuthOrchestrationOperateScope]))),
    );
    assert.deepEqual(yield* operator[method](input), { ...input, state: "cancelled" });
    assert.equal(
      (yield* operator[method]({
        ...input,
        commandId: CommandId.make(`bridge:${input.threadId}:${"b".repeat(64)}`),
      }).pipe(Effect.flip))._tag,
      "SettleThreadLaunchError",
    );
  }).pipe(Effect.provide(layerMemory)),
);
