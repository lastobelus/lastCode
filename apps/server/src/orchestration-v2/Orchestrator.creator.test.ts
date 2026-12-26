import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  ProjectId,
  ThreadId,
  EnvironmentId,
  MessageId,
  ProviderSessionId,
  ProviderThreadId,
} from "@t3tools/contracts/baseSchemas";
import { OrchestrationV2AppThreadJson } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Orchestrator from "./Orchestrator.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import { getThreadArchivePlan } from "@t3tools/contracts/threadArchive";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EventSink from "./EventSink.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import { DispatchModeLimit } from "./DispatchModeLimit.ts";
import * as ProjectionReplay from "../../testkit/ProjectionReplay.ts";
import type { ProviderAdapter } from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

const encodeAppThreadJson = Schema.encodeEffect(OrchestrationV2AppThreadJson);
const decodeAppThreadJson = Schema.decodeEffect(OrchestrationV2AppThreadJson);

const instanceId = ProviderInstanceId.make("codex");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("Metadata does not launch a provider"),
} as ProviderAdapter["Service"];
const database = SqlitePersistence.layerMemory;
const testLayer = Layer.mergeAll(
  database,
  ProjectionStore.layer.pipe(Layer.provide([database, NodeCrypto.layerDigest])),
  EffectOutbox.layer.pipe(Layer.provide(database)),
  ProjectionReplay.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        database,
        EventStore.layer.pipe(Layer.provide(database)),
        ProjectionStore.layer.pipe(Layer.provide([database, NodeCrypto.layerDigest])),
      ),
    ),
  ),
  ProviderReplayHarness.layerWithRegistry(
    { name: "lastcode-metadata" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: database, runEffectWorker: false },
  ),
);

const create = (threadId: ThreadId, projectId: ProjectId) => ({
  type: "thread.create" as const,
  commandId: CommandId.make(`create:${threadId}`),
  threadId,
  projectId,
  title: "Metadata thread",
  modelSelection: { instanceId, model: "gpt-6" },
  runtimeMode: "full-access" as const,
  interactionMode: "default" as const,
  branch: null,
  worktreePath: null,
  createdBy: "user" as const,
  creationSource: "web" as const,
});

const createOrdinary = (threadId: ThreadId, creatorThreadId: ThreadId, projectId: ProjectId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      ...create(threadId, projectId),
      createdBy: "agent",
      creationSource: "mcp",
      creatorThreadId,
    });
  });

const attachIdleProvider = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    yield* sink.write({
      events: [
        {
          id: EventId.make(`idle-provider:${threadId}`),
          type: "provider-thread.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: ProviderThreadId.make(`provider:${threadId}`),
            driver: ProviderDriverKind.make("codex"),
            providerInstanceId: instanceId,
            providerSessionId: ProviderSessionId.make(`session:${threadId}`),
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

it.effect(
  "keeps creator history and ordinary ownership through grouping, archives and event replay",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const maintenance = yield* ProjectionReplay.ProjectionReplay;
      const creator = ThreadId.make("creator:origin");
      const threadId = ThreadId.make("creator:ordinary");
      const project = ProjectId.make("creator:project");
      yield* orchestrator.dispatch(create(creator, project));
      const creation = {
        ...create(threadId, project),
        createdBy: "agent" as const,
        creationSource: "mcp" as const,
        creatorThreadId: creator,
      };
      const receipt = yield* orchestrator.dispatch(creation);
      const created = receipt.storedEvents.find((stored) => stored.event.type === "thread.created");
      assert.isDefined(created);
      assert.equal((yield* projections.getThread(threadId)).creatorGrouping, "grouped");
      for (const grouping of ["independent", "grouped"] as const) {
        yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(`creator:placement:${grouping}`),
          threadId,
          creatorGrouping: grouping,
        });
        const thread = yield* projections.getThread(threadId);
        assert.equal(thread.creatorThreadId, creator);
        assert.equal(thread.creatorGrouping, grouping);
        assert.deepEqual(thread.lineage, {
          parentThreadId: null,
          relationshipToParent: null,
          rootThreadId: threadId,
        });
        assert.isNull(thread.forkedFrom);
        assert.equal((yield* projections.getThreadShell(threadId))?.creatorGrouping, grouping);
        assert.equal((yield* projections.getThreadShell(threadId))?.creatorThreadId, creator);
      }
      yield* orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("creator:archive"),
        threadId,
      });
      assert.equal(
        (yield* projections.getShellSnapshot({ location: "archive" })).archivedThreads[0]
          ?.creatorThreadId,
        creator,
      );
      assert.isTrue((yield* maintenance.rebuild).valid);
      assert.equal((yield* projections.getThread(threadId)).creatorThreadId, creator);
      assert.equal((yield* projections.getThreadShell(threadId))?.creatorGrouping, "grouped");
      // Replay uses a separate shell constructor from the SQL read path.
      const replayedShell = yield* Effect.gen(function* () {
        const replay = yield* ProjectionStore.ProjectionStoreV2;
        yield* replay.apply(created!.event);
        return yield* replay.getThreadShell(threadId);
      }).pipe(
        Effect.provide(
          ProjectionStore.layer.pipe(
            Layer.provide([SqlitePersistence.layerMemory, NodeCrypto.layerDigest]),
          ),
        ),
      );
      assert.equal(replayedShell?.creatorThreadId, creator);
      assert.equal(replayedShell?.creatorGrouping, "grouped");
      const duplicate = yield* orchestrator
        .dispatch({
          ...creation,
          commandId: CommandId.make("creator:replacement"),
          creatorThreadId: ThreadId.make("creator:other"),
        })
        .pipe(Effect.flip);
      assert.equal(duplicate._tag, "OrchestratorThreadAlreadyExistsError");
      assert.equal((yield* projections.getThread(threadId)).creatorThreadId, creator);
    }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "moves interactive subtrees without activity or creator changes, and replays explicit detach",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const maintenance = yield* ProjectionReplay.ProjectionReplay;
      const project = ProjectId.make("organization:project");
      const origin = ThreadId.make("organization:origin");
      const destination = ThreadId.make("organization:destination");
      const item = ThreadId.make("organization:item");
      const stage = ThreadId.make("organization:stage");
      for (const id of [origin, destination]) yield* orchestrator.dispatch(create(id, project));
      yield* orchestrator.dispatch({
        type: "thread.pin",
        threadId: origin,
        commandId: CommandId.make("organization:pin-root"),
        orderKey: "kept",
      });
      const pinned = yield* store.getThread(origin);
      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        threadId: origin,
        commandId: CommandId.make("organization:root-noop"),
        groupedUnderThreadId: null,
      });
      const stillPinned = yield* store.getThread(origin);
      assert.deepEqual(
        [stillPinned.pinnedAt, stillPinned.pinOrderKey, stillPinned.activeOrderKey],
        [pinned.pinnedAt, pinned.pinOrderKey, pinned.activeOrderKey],
      );
      yield* createOrdinary(item, origin, project);
      yield* createOrdinary(stage, item, project);
      const before = yield* store.getThreadProjection(item);
      const move = {
        type: "thread.metadata.update" as const,
        commandId: CommandId.make("organization:move-item"),
        threadId: item,
        groupedUnderThreadId: destination,
      };
      const accepted = yield* orchestrator.dispatch(move);
      const after = yield* store.getThreadProjection(item);
      assert.equal(after.thread.groupedUnderThreadId, destination);
      assert.equal(after.thread.creatorThreadId, origin);
      assert.equal(
        DateTime.toEpochMillis(after.thread.updatedAt),
        DateTime.toEpochMillis(before.thread.updatedAt),
      );
      assert.deepEqual(after.runs, before.runs);
      assert.deepEqual(after.messages, before.messages);
      assert.deepEqual(after.thread.lineage, before.thread.lineage);
      assert.deepEqual(after.thread.lastVisitedAt, before.thread.lastVisitedAt);
      assert.deepEqual(new Set(yield* store.getArchiveFamilyThreadIds(origin)), new Set([origin]));
      assert.deepEqual(
        new Set(yield* store.getArchiveFamilyThreadIds(destination)),
        new Set([destination, item, stage]),
      );
      const retry = yield* orchestrator.dispatch(move);
      assert.equal(retry.sequence, accepted.sequence);
      const cycle = yield* orchestrator
        .dispatch({
          ...move,
          commandId: CommandId.make("organization:cycle"),
          threadId: destination,
          groupedUnderThreadId: stage,
        })
        .pipe(Effect.flip);
      assert.equal(cycle._tag, "OrchestratorDispatchError");
      yield* orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("organization:delete-origin"),
        threadId: origin,
      });
      assert.equal((yield* store.getThread(item)).groupedUnderThreadId, destination);
      yield* orchestrator.dispatch({
        ...move,
        commandId: CommandId.make("organization:detach"),
        groupedUnderThreadId: null,
      });
      assert.isTrue((yield* maintenance.rebuild).valid);
      assert.isNull((yield* store.getThread(item)).groupedUnderThreadId);
      assert.isNull((yield* store.getThreadShell(item))?.groupedUnderThreadId);
      assert.deepEqual(
        new Set(yield* store.getArchiveFamilyThreadIds(destination)),
        new Set([destination]),
      );
      assert.equal((yield* store.getThread(stage)).groupedUnderThreadId, item);
    }).pipe(Effect.provide(testLayer)),
);

it.effect.each([
  ["ordinary", "detach"],
  ["ordinary", "delete-owner"],
  ["attributed", "delete-owner"],
  ["fork", "delete-owner"],
] as const)(
  "restores an archived %s subtree after %s without changing execution lineage",
  ([kind, action]) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sink = yield* EventSink.EventSinkV2;
      const project = ProjectId.make("restore-placement:project");
      const owner = ThreadId.make("restore-placement:owner");
      const child = ThreadId.make("restore-placement:child");
      const stage = ThreadId.make("restore-placement:stage");
      yield* orchestrator.dispatch(create(owner, project));
      if (kind === "attributed") yield* createOrdinary(child, owner, project);
      else yield* orchestrator.dispatch({ ...create(child, project), groupedUnderThreadId: owner });
      if (kind === "fork") {
        const thread = yield* store.getThread(child);
        yield* sink.write({
          events: [
            {
              id: EventId.make("restore-placement:fork"),
              type: "thread.metadata-updated",
              threadId: child,
              occurredAt: thread.updatedAt,
              payload: {
                ...thread,
                lineage: {
                  parentThreadId: owner,
                  relationshipToParent: "fork",
                  rootThreadId: owner,
                },
              },
            },
          ],
        });
      }
      yield* orchestrator.dispatch({ ...create(stage, project), groupedUnderThreadId: child });
      const before = yield* store.getThread(child);
      yield* orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("restore-placement:archive"),
        threadId: owner,
        childDisposition: "archive_if_idle",
        expectedChildThreadIds: [child, stage],
      });
      yield* orchestrator.dispatch({
        type: "thread.archive.complete",
        commandId: CommandId.make("restore-placement:archive-complete"),
        threadId: owner,
        requestId: CommandId.make("restore-placement:archive"),
      });
      assert.isNotNull((yield* store.getThread(child)).archivedAt);
      if (action === "detach")
        yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("restore-placement:detach"),
          threadId: child,
          groupedUnderThreadId: null,
        });
      else
        yield* orchestrator.dispatch({
          type: "thread.delete",
          commandId: CommandId.make("restore-placement:delete"),
          threadId: owner,
        });
      yield* orchestrator.dispatch({
        type: "thread.unarchive",
        commandId: CommandId.make("restore-placement:restore"),
        threadId: child,
      });
      const restored = yield* store.getThread(child);
      assert.isNull(restored.archivedAt);
      assert.isNull(restored.groupedUnderThreadId);
      assert.deepEqual(restored.lineage, before.lineage);
      assert.isNull((yield* store.getThread(stage)).archivedAt);
      if (action === "detach") assert.isNotNull((yield* store.getThread(owner)).archivedAt);
    }).pipe(Effect.provide(testLayer)),
);

it.effect("requires dismissing a failed family archive before detaching its subtree", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const project = ProjectId.make("failed-placement:project");
    const owner = ThreadId.make("failed-placement:owner");
    const child = ThreadId.make("failed-placement:child");
    const stage = ThreadId.make("failed-placement:stage");
    yield* orchestrator.dispatch(create(owner, project));
    yield* orchestrator.dispatch({ ...create(child, project), groupedUnderThreadId: owner });
    yield* orchestrator.dispatch({ ...create(stage, project), groupedUnderThreadId: child });
    const requestId = CommandId.make("failed-placement:archive");
    yield* orchestrator.dispatch({
      type: "thread.archive",
      commandId: requestId,
      threadId: owner,
      childDisposition: "archive_if_idle",
      expectedChildThreadIds: [child, stage],
    });
    yield* orchestrator.dispatch({
      type: "thread.archive.fail",
      commandId: CommandId.make("failed-placement:fail"),
      threadId: owner,
      requestId,
      error: "Test archive failure",
    });
    const detach = {
      type: "thread.metadata.update" as const,
      commandId: CommandId.make("failed-placement:detach"),
      threadId: child,
      groupedUnderThreadId: null,
    };
    const refused = yield* orchestrator.dispatch(detach).pipe(Effect.exit);
    assert.equal(refused._tag, "Failure");
    assert.equal((yield* store.getThread(child)).groupedUnderThreadId, owner);
    yield* orchestrator.dispatch({
      type: "thread.unarchive",
      commandId: CommandId.make("failed-placement:dismiss"),
      threadId: owner,
      expectedArchiveCommandId: requestId,
    });
    for (const id of [owner, child, stage])
      assert.isNull((yield* store.getThread(id)).archivePending);
    yield* orchestrator.dispatch({
      ...detach,
      commandId: CommandId.make("failed-placement:detach-after-dismiss"),
    });
    assert.isNull((yield* store.getThread(child)).groupedUnderThreadId);
    assert.equal((yield* store.getThread(stage)).groupedUnderThreadId, child);
  }).pipe(Effect.provide(testLayer)),
);

it.effect.each(["intermediate", "owner", "outside"] as const)(
  "keeps a failed archive dismissible when deleting its %s parent",
  (target) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const project = ProjectId.make("failed-delete:project");
      const outside = ThreadId.make("failed-delete:outside");
      const owner = ThreadId.make("failed-delete:owner");
      const child = ThreadId.make("failed-delete:child");
      const stage = ThreadId.make("failed-delete:stage");
      yield* orchestrator.dispatch(create(outside, project));
      yield* orchestrator.dispatch({ ...create(owner, project), groupedUnderThreadId: outside });
      yield* orchestrator.dispatch({ ...create(child, project), groupedUnderThreadId: owner });
      yield* orchestrator.dispatch({ ...create(stage, project), groupedUnderThreadId: child });
      const requestId = CommandId.make("failed-delete:archive");
      yield* orchestrator.dispatch({
        type: "thread.archive",
        commandId: requestId,
        threadId: owner,
        childDisposition: "archive_if_idle",
        expectedChildThreadIds: [child, stage],
      });
      yield* orchestrator.dispatch({
        type: "thread.archive.fail",
        commandId: CommandId.make("failed-delete:fail"),
        threadId: owner,
        requestId,
        error: "Test archive failure",
      });
      const deletion = yield* orchestrator
        .dispatch({
          type: "thread.delete",
          commandId: CommandId.make("failed-delete:delete"),
          threadId: target === "outside" ? outside : target === "owner" ? owner : child,
        })
        .pipe(Effect.exit);
      assert.equal(deletion._tag, target === "outside" ? "Success" : "Failure");
      for (const id of [owner, child, stage]) {
        const thread = yield* store.getThread(id);
        assert.isNull(thread.deletedAt);
        assert.equal(thread.archivePending?.threadId, owner);
      }
      assert.equal((yield* store.getThread(child)).groupedUnderThreadId, owner);
      assert.equal((yield* store.getThread(stage)).groupedUnderThreadId, child);
      if (target === "outside") assert.isNull((yield* store.getThread(owner)).groupedUnderThreadId);
      yield* orchestrator.dispatch({
        type: "thread.unarchive",
        commandId: CommandId.make("failed-delete:dismiss"),
        threadId: owner,
        expectedArchiveCommandId: requestId,
      });
      for (const id of [owner, child, stage])
        assert.isNull((yield* store.getThread(id)).archivePending);
      yield* orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("failed-delete:delete-after-dismiss"),
        threadId: child,
      });
      assert.isNotNull((yield* store.getThread(child)).deletedAt);
      assert.isNull((yield* store.getThread(stage)).groupedUnderThreadId);
      assert.isNull((yield* store.getThread(stage)).archivePending);
    }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "serializes inverse organization moves and rejects unavailable or cross-project destinations",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const project = ProjectId.make("organization:project");
      const a = ThreadId.make("organization:a");
      const b = ThreadId.make("organization:b");
      const other = ThreadId.make("organization:other-project");
      for (const id of [a, b]) yield* orchestrator.dispatch(create(id, project));
      yield* orchestrator.dispatch(create(other, ProjectId.make("organization:other")));
      const results = yield* Effect.forEach(
        [a, b],
        (id, index) =>
          orchestrator
            .dispatch({
              type: "thread.metadata.update",
              commandId: CommandId.make(`organization:inverse:${index}`),
              threadId: id,
              groupedUnderThreadId: index === 0 ? b : a,
            })
            .pipe(Effect.exit),
        { concurrency: "unbounded" },
      );
      assert.equal(results.filter((result) => result._tag === "Success").length, 1);
      assert.equal(results.filter((result) => result._tag === "Failure").length, 1);
      for (const target of [a, other, ThreadId.make("organization:missing")]) {
        const rejected = yield* orchestrator
          .dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make(`organization:invalid:${target}`),
            threadId: a,
            groupedUnderThreadId: target,
          })
          .pipe(Effect.flip);
        assert.equal(rejected._tag, "OrchestratorDispatchError");
      }
      yield* orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("organization:archive-other"),
        threadId: other,
      });
      const rejected = yield* orchestrator
        .dispatch({
          ...create(ThreadId.make("organization:new"), ProjectId.make("organization:other")),
          groupedUnderThreadId: other,
        })
        .pipe(Effect.flip);
      assert.equal(rejected._tag, "OrchestratorDispatchError");
      assert.isNull((yield* store.getThread(a)).archivedAt);
    }).pipe(Effect.provide(testLayer)),
);

it.effect.each(["archived", "deleted"] as const)(
  "recovers a %s former creator without replacing an explicit move or historical independence",
  (state) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sink = yield* EventSink.EventSinkV2;
      const maintenance = yield* ProjectionReplay.ProjectionReplay;
      const project = ProjectId.make("legacy-placement:project");
      const former = ThreadId.make("legacy-placement:former");
      const current = ThreadId.make("legacy-placement:current");
      for (const id of [former, current]) yield* orchestrator.dispatch(create(id, project));
      const { groupedUnderThreadId: _placement, ...historicalBase } =
        yield* projections.getThread(former);
      const historical = (["grouped", "independent", "moved"] as const).map((kind) => {
        const id = ThreadId.make(`legacy-placement:${kind}`);
        return {
          ...historicalBase,
          id,
          createdBy: "agent" as const,
          creationSource: "mcp" as const,
          creatorThreadId: former,
          creatorGrouping: kind === "independent" ? ("independent" as const) : ("grouped" as const),
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
        };
      });
      yield* sink.write({
        events: historical.map((thread) => ({
          id: EventId.make(`legacy-created:${thread.id}`),
          type: "thread.created" as const,
          threadId: thread.id,
          occurredAt: thread.createdAt,
          payload: thread,
        })),
      });
      for (const thread of historical) {
        const encoded = yield* encodeAppThreadJson(yield* projections.getThread(thread.id));
        const decoded = yield* decodeAppThreadJson(encoded);
        assert.isFalse(Object.hasOwn(encoded, "groupedUnderThreadId"));
        assert.isFalse(Object.hasOwn(decoded, "groupedUnderThreadId"));
      }
      const grouped = historical[0]!;
      const independent = historical[1]!;
      const moved = historical[2]!;
      const move = {
        type: "thread.metadata.update" as const,
        commandId: CommandId.make("legacy-placement:move"),
        threadId: moved.id,
        groupedUnderThreadId: current,
      };
      yield* orchestrator.dispatch(move);
      const parent = yield* projections.getThread(former);
      const now = yield* DateTime.now;
      yield* sink.write({
        events: [
          {
            id: EventId.make(`legacy-placement:former-${state}`),
            type: state === "archived" ? "thread.archived" : "thread.deleted",
            threadId: former,
            occurredAt: now,
            payload: {
              ...parent,
              ...(state === "archived" ? { archivedAt: now } : { deletedAt: now }),
            },
          },
        ],
      });
      yield* orchestrator.recoverDelegatedTasks;
      assert.equal((yield* projections.getThread(moved.id)).groupedUnderThreadId, current);
      assert.equal((yield* projections.getThread(moved.id)).creatorThreadId, former);
      assert.isNull((yield* projections.getThread(moved.id)).archivedAt);
      assert.isNull((yield* projections.getThread(independent.id)).archivedAt);
      assert.isFalse(
        Object.hasOwn(yield* projections.getThread(independent.id), "groupedUnderThreadId"),
      );
      if (state === "archived")
        assert.isNotNull((yield* projections.getThread(grouped.id)).archivedAt);
      else assert.isNull((yield* projections.getThread(grouped.id)).groupedUnderThreadId);
      const actualParent = yield* projections.getThread(current);
      yield* sink.write({
        events: [
          {
            id: EventId.make("legacy-placement:actual-parent-lost"),
            type: "thread.deleted",
            threadId: current,
            occurredAt: now,
            payload: { ...actualParent, deletedAt: now },
          },
        ],
      });
      yield* orchestrator.recoverDelegatedTasks;
      assert.isNull((yield* projections.getThread(moved.id)).groupedUnderThreadId);
      assert.isTrue((yield* maintenance.rebuild).valid);
      assert.isNull((yield* projections.getThreadShell(moved.id))?.groupedUnderThreadId);
      assert.isFalse(
        Object.hasOwn((yield* projections.getThreadShell(independent.id))!, "groupedUnderThreadId"),
      );
      assert.equal((yield* projections.getThread(moved.id)).creatorThreadId, former);
    }).pipe(Effect.provide(testLayer)),
);

it.effect("does not infer historical creators and rejects invalid attribution or placement", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const historical = ThreadId.make("creator:historical");
    const project = ProjectId.make("creator:project");
    yield* orchestrator.dispatch({
      ...create(historical, project),
      createdBy: "agent",
      creationSource: "mcp",
    });
    const thread = yield* projections.getThread(historical);
    const encoded = yield* encodeAppThreadJson(thread);
    const decoded = yield* decodeAppThreadJson(encoded);
    assert.isUndefined(decoded.creatorThreadId);
    assert.isUndefined(decoded.creatorGrouping);
    assert.isUndefined((yield* projections.getThreadShell(historical))?.creatorThreadId);
    const placement = yield* orchestrator
      .dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("creator:unknown-placement"),
        threadId: historical,
        creatorGrouping: "grouped",
      })
      .pipe(Effect.flip);
    assert.equal(placement._tag, "OrchestratorDispatchError");
    for (const [suffix, creatorThreadId, createdBy] of [
      ["self", ThreadId.make("creator:self"), "agent"],
      ["missing", ThreadId.make("creator:missing-origin"), "agent"],
      ["user", historical, "user"],
    ] as const) {
      const invalid = yield* orchestrator
        .dispatch({
          ...create(ThreadId.make(`creator:${suffix}`), project),
          creatorThreadId,
          createdBy,
        })
        .pipe(Effect.flip);
      assert.ok(
        invalid._tag === "OrchestratorDispatchError" ||
          invalid._tag === "OrchestratorProjectionError",
      );
    }
    const now = yield* DateTime.now;
    const child = ThreadId.make("creator:subagent");
    yield* projections.apply({
      id: EventId.make("creator:subagent-event"),
      type: "thread.created",
      threadId: child,
      occurredAt: now,
      payload: {
        ...thread,
        id: child,
        creatorThreadId: historical,
        lineage: {
          parentThreadId: historical,
          relationshipToParent: "subagent",
          rootThreadId: historical,
        },
      },
    });
    const childPlacement = yield* orchestrator
      .dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("creator:subagent-placement"),
        threadId: child,
        creatorGrouping: "independent",
      })
      .pipe(Effect.flip);
    assert.equal(childPlacement._tag, "OrchestratorDispatchError");
    for (const [name, source, relationship, independent, allowed, remote, sideChat] of [
      ["owned-app", "mcp", "subagent", false, false, false, false],
      ["released-app", "mcp", "subagent", true, true, false, false],
      ["native", "provider", "subagent", false, false, false, false],
      ["released-native", "provider", "subagent", true, false, false, false],
      ["fork", "mcp", "fork", false, true, false, false],
      ["promoted-fork", "provider", "fork", true, true, false, false],
      ["owned-remote", "mcp", null, false, false, true, false],
      ["remote-fork", "mcp", "fork", false, true, true, false],
      ["side-chat", "mcp", "fork", false, false, false, true],
    ] as const) {
      const id = ThreadId.make(`creator:eligibility:${name}`);
      const lineage = {
        parentThreadId: relationship === null ? null : historical,
        relationshipToParent: relationship,
        rootThreadId: relationship === null ? id : historical,
        independent,
        ...(sideChat ? { sideChat: true } : {}),
      };
      yield* projections.apply({
        id: EventId.make(`creator:eligibility:${name}`),
        type: "thread.created",
        threadId: id,
        occurredAt: now,
        payload: {
          ...thread,
          id,
          creationSource: source,
          ...(remote
            ? {
                delegatedFrom: {
                  environmentId: EnvironmentId.make("remote"),
                  threadId: historical,
                  title: "Remote parent",
                },
              }
            : {}),
          lineage,
        },
      });
      const result = yield* orchestrator
        .dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(`creator:move:${name}`),
          threadId: id,
          groupedUnderThreadId: historical,
        })
        .pipe(Effect.exit);
      assert.equal(result._tag, allowed ? "Success" : "Failure", name);
      assert.deepEqual((yield* projections.getThread(id)).lineage, lineage);
    }
    const ordinary = ThreadId.make("creator:destination-check");
    yield* orchestrator.dispatch(create(ordinary, project));
    const foreignParent = ThreadId.make("creator:foreign-parent");
    yield* orchestrator.dispatch(create(foreignParent, ProjectId.make("creator:other-project")));
    const archivedParent = ThreadId.make("creator:archived-parent");
    yield* orchestrator.dispatch(create(archivedParent, project));
    yield* projections.apply({
      id: EventId.make("creator:archive-parent"),
      type: "thread.archived",
      threadId: archivedParent,
      occurredAt: now,
      payload: { ...(yield* projections.getThread(archivedParent)), archivedAt: now },
    });
    yield* orchestrator.dispatch({
      type: "thread.metadata.update",
      commandId: CommandId.make("creator:owned-destination"),
      threadId: ordinary,
      groupedUnderThreadId: child,
    });
    for (const [id, parent] of [
      [historical, child],
      [ordinary, ThreadId.make("creator:eligibility:native")],
      [ordinary, ThreadId.make("creator:eligibility:side-chat")],
      [ordinary, foreignParent],
      [ordinary, archivedParent],
    ] as const) {
      const rejected = yield* orchestrator
        .dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(`creator:invalid-destination:${id}:${parent}`),
          threadId: id,
          groupedUnderThreadId: parent,
        })
        .pipe(Effect.flip);
      assert.equal(rejected._tag, "OrchestratorDispatchError");
      assert.equal(Reflect.get(rejected, "field"), "groupedUnderThreadId");
    }
    const sideChatChild = ThreadId.make("creator:side-chat-child");
    yield* createOrdinary(sideChatChild, ThreadId.make("creator:eligibility:side-chat"), project);
    assert.isNull((yield* projections.getThread(sideChatChild)).groupedUnderThreadId);
    const remoteCreation = yield* orchestrator
      .dispatch({
        ...create(ThreadId.make("creator:grouped-remote"), project),
        linkOrigin: { sessionId: "remote-link", label: "Remote", access: "auto" },
        delegatedFrom: {
          environmentId: EnvironmentId.make("remote"),
          threadId: historical,
          title: "Remote parent",
        },
        groupedUnderThreadId: historical,
      })
      .pipe(Effect.exit);
    assert.equal(remoteCreation._tag, "Failure");
  }).pipe(Effect.provide(testLayer)),
);

it.effect.each([false, true])(
  "serializes moving a subtree against archiving its former parent (archive first: %s)",
  (archiveFirst) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const project = ProjectId.make("organization:concurrent-project");
      const origin = ThreadId.make("organization:concurrent-origin");
      const destination = ThreadId.make("organization:concurrent-destination");
      const item = ThreadId.make("organization:concurrent-item");
      const stage = ThreadId.make("organization:concurrent-stage");
      for (const id of [origin, destination]) yield* orchestrator.dispatch(create(id, project));
      yield* createOrdinary(item, origin, project);
      yield* createOrdinary(stage, item, project);
      const move = orchestrator
        .dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("organization:concurrent-move"),
          threadId: item,
          groupedUnderThreadId: destination,
        })
        .pipe(Effect.exit);
      const archive = orchestrator
        .dispatch({
          type: "thread.archive",
          commandId: CommandId.make("organization:concurrent-archive"),
          threadId: origin,
        })
        .pipe(Effect.exit);
      const results = yield* Effect.all(archiveFirst ? [archive, move] : [move, archive], {
        concurrency: "unbounded",
      });
      assert.equal(results[archiveFirst ? 1 : 0]?._tag, "Success");
      const root = yield* store.getThread(origin);
      assert.equal(
        results[archiveFirst ? 0 : 1]?._tag,
        root.archivedAt === null ? "Failure" : "Success",
      );
      const moved = yield* store.getThread(item);
      assert.equal(moved.groupedUnderThreadId, destination);
      assert.equal(moved.creatorThreadId, origin);
      assert.isNull(moved.archivedAt);
      assert.equal((yield* store.getThread(stage)).groupedUnderThreadId, item);
      assert.deepEqual(new Set(yield* store.getArchiveFamilyThreadIds(origin)), new Set([origin]));
    }).pipe(Effect.provide(testLayer)),
);

it.effect.each(["thread.delete"] as const)(
  "%s releases interactive children without stopping their work or losing provenance",
  (action) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sink = yield* EventSink.EventSinkV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const project = ProjectId.make("creator:project");
      const creator = ThreadId.make("creator:origin");
      const child = ThreadId.make("creator:interactive");
      const grandchild = ThreadId.make("creator:nested-interactive");
      const independent = ThreadId.make("creator:already-independent");
      yield* orchestrator.dispatch(create(creator, project));
      yield* createOrdinary(child, creator, project);
      yield* createOrdinary(grandchild, child, project);
      yield* createOrdinary(independent, creator, project);
      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("show-independently"),
        threadId: independent,
        creatorGrouping: "independent",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("interactive-work"),
        threadId: child,
        messageId: MessageId.make("interactive-message"),
        text: "Continue this independent conversation's work",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const before = yield* store.getThreadProjection(child);
      const now = yield* DateTime.now;
      yield* sink.write({
        events: [
          {
            id: EventId.make("inherited-placement"),
            type: "thread.metadata-updated",
            threadId: child,
            occurredAt: now,
            payload: {
              ...before.thread,
              persistent: true,
              pinnedAt: now,
              pinOrderKey: "a",
              activeOrderKey: "b",
            },
          },
        ],
      });
      const commandId = CommandId.make(`inactive:${action}`);
      const receipt = yield* orchestrator.dispatch({
        type: action,
        commandId,
        threadId: creator,
      });
      const after = yield* store.getThreadProjection(child);
      assert.equal(after.thread.creatorGrouping, "independent");
      assert.equal(after.thread.creatorThreadId, creator);
      assert.deepEqual(after.thread.lineage, before.thread.lineage);
      assert.isTrue(after.thread.persistent);
      assert.isNull(after.thread.pinnedAt);
      assert.isNull(after.thread.pinOrderKey);
      assert.isNull(after.thread.activeOrderKey);
      assert.isNull(after.thread.archivedAt);
      assert.isNull(after.thread.deletedAt);
      assert.deepEqual(after.runs, before.runs);
      assert.deepEqual(after.messages, before.messages);
      assert.equal((yield* store.getThread(grandchild)).creatorGrouping, "grouped");
      assert.equal((yield* store.getThread(independent)).creatorGrouping, "independent");
      assert.isFalse(
        (yield* outbox.listByCommandId(commandId)).some((effect) => effect.threadId === child),
      );
      assert.isFalse(receipt.storedEvents.some((stored) => stored.event.threadId === independent));
      const replay = yield* orchestrator.dispatch({ type: action, commandId, threadId: creator });
      assert.equal(replay.sequence, receipt.sequence);
    }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "deferred archive keeps grouping and archives interactive children only after successful completion",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const project = ProjectId.make("creator:project");
      const creator = ThreadId.make("creator:origin");
      const child = ThreadId.make("creator:interactive");
      yield* orchestrator.dispatch(create(creator, project));
      yield* createOrdinary(child, creator, project);
      yield* attachIdleProvider(creator);
      const request = {
        type: "thread.archive" as const,
        commandId: CommandId.make("archive-request"),
        threadId: creator,
        childDisposition: "stop_and_archive" as const,
        expectedChildThreadIds: [child],
      };
      yield* orchestrator.dispatch(request);
      assert.equal((yield* store.getThread(creator)).archivePending?.status, "stopping");
      assert.equal((yield* store.getThread(child)).creatorGrouping, "grouped");
      yield* orchestrator.dispatch({
        type: "thread.archive.fail",
        commandId: CommandId.make("archive-failed"),
        threadId: creator,
        requestId: request.commandId,
        error: "Disposable stop failed",
      });
      assert.equal((yield* store.getThread(child)).creatorGrouping, "grouped");
      const retry = { ...request, commandId: CommandId.make("archive-retry") };
      yield* orchestrator.dispatch(retry);
      yield* orchestrator.dispatch({
        type: "thread.archive.complete",
        commandId: CommandId.make("archive-complete"),
        threadId: creator,
        requestId: retry.commandId,
      });
      assert.isNotNull((yield* store.getThread(creator)).archivedAt);
      assert.equal((yield* store.getThread(child)).creatorGrouping, "grouped");
      assert.isNotNull((yield* store.getThread(child)).archivedAt);
    }).pipe(Effect.provide(testLayer)),
);

it.effect.each(["archived", "deleted", "stopping"] as const)(
  "new interactive conversations stay independent when their creator is %s",
  (state) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const project = ProjectId.make("creator:project");
      const creator = ThreadId.make("creator:origin");
      const child = ThreadId.make("creator:new-interactive");
      yield* orchestrator.dispatch(create(creator, project));
      if (state === "stopping") yield* attachIdleProvider(creator);
      yield* orchestrator.dispatch({
        type: state === "deleted" ? "thread.delete" : "thread.archive",
        commandId: CommandId.make(`make-creator:${state}`),
        threadId: creator,
      });
      yield* createOrdinary(child, creator, project);
      const thread = yield* store.getThread(child);
      assert.equal(thread.creatorGrouping, "independent");
      assert.equal(thread.creatorThreadId, creator);
      assert.isNull(thread.lineage.parentThreadId);
      const refused = yield* orchestrator
        .dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("regroup-unavailable-creator"),
          threadId: child,
          creatorGrouping: "grouped",
        })
        .pipe(Effect.flip);
      assert.equal(refused._tag, "OrchestratorDispatchError");
      assert.equal((yield* store.getThread(child)).creatorGrouping, "independent");
    }).pipe(Effect.provide(testLayer)),
);

it.effect.each(["archive", "delete", "deferred-archive"] as const)(
  "%s checks an interactive release target against the caller's permissions before changes",
  (action) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const project = ProjectId.make("creator:project");
      const creator = ThreadId.make("creator:origin");
      const child = ThreadId.make("creator:interactive");
      yield* orchestrator.dispatch({
        ...create(creator, project),
        runtimeMode: "approval-required",
      });
      yield* createOrdinary(child, creator, project);
      if (action === "deferred-archive") yield* attachIdleProvider(creator);
      const rejected = yield* orchestrator
        .dispatch({
          type: action === "delete" ? "thread.delete" : "thread.archive",
          commandId: CommandId.make(`limited:${action}`),
          threadId: creator,
          ...(action === "delete"
            ? {}
            : { childDisposition: "stop_and_archive" as const, expectedChildThreadIds: [child] }),
        })
        .pipe(
          Effect.provideService(DispatchModeLimit, {
            runtimeMode: "approval-required",
            interactionMode: "default",
          }),
          Effect.flip,
        );
      assert.equal(rejected._tag, "OrchestratorThreadAboveModeLimitError");
      assert.isNull((yield* store.getThread(creator)).archivedAt);
      assert.isNull((yield* store.getThread(creator)).deletedAt);
      assert.isNull((yield* store.getThread(creator)).archivePending ?? null);
      assert.equal((yield* store.getThread(child)).creatorGrouping, "grouped");
    }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "deferred archive rechecks the saved permission ceiling before archiving grouped children",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const project = ProjectId.make("creator:project");
      const creator = ThreadId.make("creator:origin");
      const child = ThreadId.make("creator:interactive");
      yield* orchestrator.dispatch({
        ...create(creator, project),
        runtimeMode: "approval-required",
      });
      yield* createOrdinary(child, creator, project);
      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("lower-interactive-mode"),
        threadId: child,
        runtimeMode: "approval-required",
      });
      yield* attachIdleProvider(creator);
      const request = {
        type: "thread.archive" as const,
        commandId: CommandId.make("limited-archive-request"),
        threadId: creator,
        childDisposition: "stop_and_archive" as const,
        expectedChildThreadIds: [child],
      };
      yield* orchestrator.dispatch(request).pipe(
        Effect.provideService(DispatchModeLimit, {
          runtimeMode: "approval-required",
          interactionMode: "default",
        }),
      );
      const existing = yield* store.getThread(child);
      const detach = yield* orchestrator
        .dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("limited-archive-detach-participant"),
          threadId: child,
          groupedUnderThreadId: null,
        })
        .pipe(Effect.exit);
      assert.equal(detach._tag, "Failure");
      assert.equal((yield* store.getThread(child)).groupedUnderThreadId, creator);
      assert.deepEqual(
        getThreadArchivePlan((yield* store.getThread(creator)).archivePending)?.childThreadIds,
        [child],
      );
      yield* store.apply({
        type: "thread.metadata-updated",
        id: EventId.make("raise-interactive-mode"),
        threadId: child,
        occurredAt: yield* DateTime.now,
        payload: { ...existing, runtimeMode: "full-access" },
      });
      const refused = yield* orchestrator
        .dispatch({
          type: "thread.archive.complete",
          commandId: CommandId.make("limited-archive-complete"),
          threadId: creator,
          requestId: request.commandId,
        })
        .pipe(Effect.flip);
      assert.equal(refused._tag, "OrchestratorThreadAboveModeLimitError");
      assert.isNull((yield* store.getThread(creator)).archivedAt);
      assert.equal((yield* store.getThread(child)).creatorGrouping, "grouped");
    }).pipe(Effect.provide(testLayer)),
);

it.effect.each(["attributed-agent", "user", "unattributed-agent"] as const)(
  "parent archive respects a %s child's pending archive while parent deletion only releases placement",
  (creation) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const project = ProjectId.make("creator:project");
      const creator = ThreadId.make("creator:origin");
      const child = ThreadId.make("creator:interactive");
      yield* orchestrator.dispatch(create(creator, project));
      if (creation === "attributed-agent") yield* createOrdinary(child, creator, project);
      else
        yield* orchestrator.dispatch({
          ...create(child, project),
          createdBy: creation === "user" ? "user" : "agent",
          creationSource: creation === "user" ? "web" : "mcp",
          groupedUnderThreadId: creator,
        });
      yield* attachIdleProvider(child);
      const request = {
        type: "thread.archive" as const,
        commandId: CommandId.make("child-own-archive"),
        threadId: child,
      };
      yield* orchestrator.dispatch(request);
      const before = yield* store.getThreadProjection(child);
      const pending = before.thread.archivePending;
      const pendingEffects = yield* outbox.listByCommandId(request.commandId);
      assert.equal(pending?.status, "stopping");
      const refused = yield* orchestrator
        .dispatch({
          type: "thread.archive",
          commandId: CommandId.make("creator-archive"),
          threadId: creator,
          childDisposition: "stop_and_archive",
          expectedChildThreadIds: [child],
        })
        .pipe(Effect.flip);
      assert.equal(refused._tag, "OrchestratorDispatchError");
      assert.equal((yield* store.getThread(child)).groupedUnderThreadId, creator);
      assert.deepEqual((yield* store.getThread(child)).archivePending, pending);
      yield* orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("delete-parent-during-child-archive"),
        threadId: creator,
      });
      const released = yield* store.getThreadProjection(child);
      assert.isNotNull((yield* store.getThread(creator)).deletedAt);
      assert.isNull(released.thread.groupedUnderThreadId);
      assert.equal(
        released.thread.creatorGrouping,
        creation === "attributed-agent" ? "independent" : undefined,
      );
      assert.equal(released.thread.creatorThreadId, before.thread.creatorThreadId);
      assert.deepEqual(released.thread.archivePending, pending);
      assert.deepEqual(released.thread.lineage, before.thread.lineage);
      assert.deepEqual(released.messages, before.messages);
      assert.deepEqual(released.runs, before.runs);
      assert.deepEqual(yield* outbox.listByCommandId(request.commandId), pendingEffects);
      yield* orchestrator.dispatch({
        type: "thread.archive.complete",
        commandId: CommandId.make("child-own-archive-complete"),
        threadId: child,
        requestId: request.commandId,
      });
      assert.isNull((yield* store.getThread(child)).groupedUnderThreadId);
      assert.isNotNull((yield* store.getThread(child)).archivedAt);
    }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "concurrent archive and interactive creation cannot hide an unconfirmed conversation",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const project = ProjectId.make("creator:project");
      const creator = ThreadId.make("creator:z-origin");
      const child = ThreadId.make("creator:a-interactive");
      yield* orchestrator.dispatch(create(creator, project));
      const results = yield* Effect.all(
        [
          createOrdinary(child, creator, project).pipe(Effect.exit),
          orchestrator
            .dispatch({
              type: "thread.archive",
              commandId: CommandId.make("concurrent-archive"),
              threadId: creator,
            })
            .pipe(Effect.exit),
        ],
        { concurrency: "unbounded" },
      );
      assert.equal(results[0]?._tag, "Success");
      const root = yield* store.getThread(creator);
      const conversation = yield* store.getThread(child);
      if (root.archivedAt === null) {
        assert.equal(results[1]?._tag, "Failure");
        assert.equal(conversation.creatorGrouping, "grouped");
      } else {
        assert.equal(results[1]?._tag, "Success");
        assert.equal(conversation.creatorGrouping, "independent");
      }
      assert.isNull(conversation.archivedAt);
    }).pipe(Effect.provide(testLayer)),
);
