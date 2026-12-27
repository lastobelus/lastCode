import { assert, it } from "@effect/vitest";
import { CommandId, MessageId, NodeId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Tracer from "effect/Tracer";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import {
  layerTest,
  layerFailingWrites,
  lockTimeout,
  modelSelection,
  CODEX_DRIVER,
  makeIngestorFixture,
} from "./ProviderEventIngestor.testkit.ts";

const routeChildArtifacts = () =>
  Effect.gen(function* () {
    const {
      now,
      ingestor,
      idAllocator,
      threadEvent: rootEvent,
      allocateSession,
    } = yield* makeIngestorFixture;
    if (rootEvent.type !== "thread.created") {
      throw new Error("Expected a thread.created fixture event");
    }
    const childThreadId = idAllocator.derive.threadFromProviderThread({
      driver: CODEX_DRIVER,
      nativeThreadId: "native-subagent-thread",
    });
    const childRootNodeId = NodeId.make("node:subagent-root");
    const childThread: OrchestrationV2AppThread = {
      ...rootEvent.payload,
      id: childThreadId,
      title: "inspect package",
      activeProviderThreadId: null,
      lineage: {
        parentThreadId: rootEvent.threadId,
        relationshipToParent: "subagent",
        rootThreadId: rootEvent.threadId,
      },
      forkedFrom: {
        type: "node",
        nodeId: NodeId.make("node:parent-subagent"),
      },
    };
    const providerSessionId = yield* allocateSession;

    const failedSpans: Array<string> = [];
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        const end = span.end.bind(span);
        span.end = (time, exit) => {
          end(time, exit);
          if (Exit.isFailure(exit)) failedSpans.push(span.name);
        };
        return span;
      },
    });
    const threadEvents = yield* ingestor
      .normalize({
        providerSessionId,
        providerInstanceId: modelSelection.instanceId,
        threadId: rootEvent.threadId,
        event: {
          type: "app_thread.created",
          driver: CODEX_DRIVER,
          appThread: childThread,
        },
      })
      .pipe(Effect.withTracer(tracer));
    // A new child's existence check expects a miss; a failed span there reads as an error in Tempo.
    assert.deepEqual(failedSpans, []);
    const messageEvents = yield* ingestor.normalize({
      providerSessionId,
      providerInstanceId: modelSelection.instanceId,
      threadId: rootEvent.threadId,
      event: {
        type: "message.updated",
        driver: CODEX_DRIVER,
        message: {
          createdBy: "agent",
          creationSource: "provider",
          id: MessageId.make("message:subagent-response"),
          threadId: childThreadId,
          runId: null,
          nodeId: childRootNodeId,
          role: "assistant",
          text: "Subagent result",
          attachments: [],
          streaming: false,
          createdAt: now,
          updatedAt: now,
        },
      },
    });

    assert.equal(threadEvents[0]?.type, "thread.created");
    assert.equal(threadEvents[0]?.threadId, childThreadId);
    assert.equal(messageEvents[0]?.type, "message.updated");
    assert.equal(messageEvents[0]?.threadId, childThreadId);
  });

const updateChildMetadata = () =>
  Effect.gen(function* () {
    const {
      now,
      eventSink,
      projectionStore,
      ingestor,
      idAllocator,
      threadEvent: rootEvent,
      allocateSession,
    } = yield* makeIngestorFixture;
    if (rootEvent.type !== "thread.created") throw new Error("Expected thread fixture");
    const childThreadId = idAllocator.derive.threadFromProviderThread({
      driver: CODEX_DRIVER,
      nativeThreadId: "workflow-member-metadata",
    });
    const providerSessionId = yield* allocateSession;
    const offered = {
      ...rootEvent.payload,
      id: childThreadId,
      title: "Inspect checkout",
      activeProviderThreadId: null,
      lineage: {
        parentThreadId: rootEvent.threadId,
        relationshipToParent: "subagent" as const,
        rootThreadId: rootEvent.threadId,
      },
    };
    const ingest = (appThread: OrchestrationV2AppThread) =>
      ingestor.ingestNormalized({
        providerSessionId,
        providerInstanceId: modelSelection.instanceId,
        threadId: rootEvent.threadId,
        event: { type: "app_thread.created", driver: CODEX_DRIVER, appThread },
      });
    yield* eventSink.write({ events: [rootEvent] });
    const created = yield* Effect.all([ingest(offered), ingest(offered)], {
      concurrency: "unbounded",
    });
    assert.deepEqual(
      created.flat().map((stored) => stored.event.type),
      ["thread.created"],
    );
    const saved = {
      ...offered,
      archivedAt: now,
      deletedAt: now,
      activeProviderThreadId: rootEvent.payload.activeProviderThreadId,
      branch: "user/checkout",
    };
    yield* eventSink.write({
      events: [
        {
          ...rootEvent,
          id: yield* idAllocator.allocate.event({ threadId: childThreadId }),
          threadId: childThreadId,
          type: "thread.deleted",
          payload: saved,
        },
      ],
    });
    for (const metadata of [
      { title: "Review checkout", modelSelection },
      { title: "Review checkout", modelSelection: { ...modelSelection, model: "gpt-6.1-sol" } },
    ]) {
      const updated = yield* ingest({ ...offered, ...metadata });
      assert.deepEqual(
        updated.map((stored) => stored.event.type),
        ["thread.metadata-updated"],
      );
      const thread = yield* projectionStore.getThread(childThreadId);
      assert.deepEqual(thread, { ...saved, ...metadata, updatedAt: thread.updatedAt });
    }
    assert.deepEqual(
      yield* ingest({
        ...offered,
        title: "Review checkout",
        modelSelection: { ...modelSelection, model: "gpt-6.1-sol" },
      }),
      [],
    );
  });

const recoverMissingChild = () =>
  Effect.gen(function* () {
    const {
      eventSink,
      projectionStore,
      ingestor,
      idAllocator,
      threadEvent: rootEvent,
    } = yield* makeIngestorFixture;
    if (rootEvent.type !== "thread.created") throw new Error("Expected thread fixture");
    const driver = ProviderDriverKind.make("claude");
    const providerInstanceId = ProviderInstanceId.make("claude");
    const childThreadId = idAllocator.derive.threadFromProviderThread({
      driver,
      nativeThreadId: "recovered-claude-child",
    });
    const providerSessionId = yield* idAllocator.allocate.providerSession({
      providerInstanceId,
      threadId: rootEvent.threadId,
    });
    const recovered: OrchestrationV2AppThread = {
      ...rootEvent.payload,
      id: childThreadId,
      title: "Recovered subagent",
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "claude-sonnet-4-6" },
      activeProviderThreadId: null,
      createdBy: "agent",
      creationSource: "provider",
      lineage: {
        parentThreadId: rootEvent.threadId,
        relationshipToParent: "subagent",
        rootThreadId: rootEvent.threadId,
      },
    };
    const ingest = (appThread: OrchestrationV2AppThread, createOnly: boolean) =>
      ingestor.ingestNormalized({
        providerSessionId,
        providerInstanceId,
        threadId: rootEvent.threadId,
        event: { type: "app_thread.created", driver, appThread, createOnly },
      });
    yield* eventSink.write({ events: [rootEvent] });
    const created = yield* Effect.all([ingest(recovered, true), ingest(recovered, true)], {
      concurrency: "unbounded",
    });
    assert.deepEqual(
      created.flat().map((stored) => stored.event.type),
      ["thread.created"],
    );
    assert.deepEqual(yield* projectionStore.getThread(childThreadId), recovered);

    yield* ingest(
      {
        ...recovered,
        title: "Review authentication",
        modelSelection: { instanceId: providerInstanceId, model: "claude-opus-4-6" },
      },
      false,
    );
    const saved = yield* projectionStore.getThread(childThreadId);
    assert.equal(saved.title, "Review authentication");
    assert.equal(saved.modelSelection.model, "claude-opus-4-6");
    assert.deepEqual(yield* ingest(recovered, true), []);
    assert.deepEqual(yield* projectionStore.getThread(childThreadId), saved);
  });

const inheritArchivedFamily = () =>
  Effect.gen(function* () {
    const {
      now,
      eventSink,
      projectionStore: projections,
      ingestor,
      idAllocator: ids,
      threadEvent: rootEvent,
    } = yield* makeIngestorFixture;
    if (rootEvent.type !== "thread.created") throw new Error("Expected thread fixture");
    const commandId = CommandId.make("archive-native-parent");
    const parent = {
      ...rootEvent.payload,
      archivedAt: now,
      archivedWith: { threadId: rootEvent.threadId, commandId },
    };
    yield* eventSink.write({ events: [{ ...rootEvent, payload: parent }] });
    const childId = ThreadId.make("late-native-child");
    yield* ingestor.ingestNormalized({
      providerSessionId: yield* ids.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId: parent.id,
      }),
      providerInstanceId: modelSelection.instanceId,
      threadId: parent.id,
      event: {
        type: "app_thread.created",
        driver: CODEX_DRIVER,
        appThread: {
          ...parent,
          id: childId,
          creationSource: "provider",
          archivedAt: null,
          archivedWith: null,
          lineage: {
            parentThreadId: parent.id,
            relationshipToParent: "subagent",
            rootThreadId: parent.id,
          },
        },
      },
    });
    const child = yield* projections.getThread(childId);
    assert.deepEqual(child.archivedAt, now);
    assert.deepEqual(child.archivedWith, parent.archivedWith);
    assert.isFalse(
      (yield* projections.getShellSnapshot()).threads.some((thread) => thread.id === childId),
    );
  });

const preserveArchiveOwnership = () =>
  Effect.gen(function* () {
    const {
      now,
      eventSink,
      projectionStore,
      idAllocator,
      threadEvent: rootEvent,
      allocateSession,
    } = yield* makeIngestorFixture;
    if (rootEvent.type !== "thread.created") throw new Error("Expected thread fixture");
    const childThreadId = idAllocator.derive.threadFromProviderThread({
      driver: CODEX_DRIVER,
      nativeThreadId: "native-reannounced",
    });
    const childThread: OrchestrationV2AppThread = {
      ...rootEvent.payload,
      id: childThreadId,
      title: "Saved child title",
      archivedAt: now,
      archivedWith: {
        threadId: rootEvent.threadId,
        commandId: CommandId.make("archive-reannounced-child"),
      },
      lineage: {
        parentThreadId: rootEvent.threadId,
        relationshipToParent: "subagent",
        rootThreadId: rootEvent.threadId,
      },
    };
    yield* eventSink.write({
      events: [
        rootEvent,
        {
          ...rootEvent,
          id: yield* idAllocator.allocate.event({ threadId: childThreadId }),
          threadId: childThreadId,
          payload: childThread,
        },
      ],
    });
    const restartedIngestor = yield* ProviderEventIngestor.ProviderEventIngestorV2.pipe(
      Effect.provide(Layer.fresh(ProviderEventIngestor.layer)),
    );
    const providerSessionId = yield* allocateSession;
    const events = yield* restartedIngestor.ingestNormalized({
      providerSessionId,
      providerInstanceId: modelSelection.instanceId,
      threadId: rootEvent.threadId,
      event: {
        type: "app_thread.created",
        driver: CODEX_DRIVER,
        appThread: {
          ...childThread,
          title: "Provider's fresh title",
          archivedAt: null,
          archivedWith: null,
        },
      },
    });
    assert.deepEqual(
      events.map((stored) => stored.event.type),
      ["thread.metadata-updated"],
    );
    const refreshed = yield* projectionStore.getThread(childThreadId);
    assert.deepEqual(refreshed, {
      ...childThread,
      title: "Provider's fresh title",
      updatedAt: refreshed.updatedAt,
    });
  });

const updateChildModelThroughLock = () =>
  Effect.gen(function* () {
    const {
      now,
      eventSink,
      projectionStore,
      ingestor,
      idAllocator,
      threadEvent: rootEvent,
      allocateSession,
    } = yield* makeIngestorFixture;
    if (rootEvent.type !== "thread.created") {
      throw new Error("Expected a thread.created fixture event");
    }
    const childThreadId = idAllocator.derive.threadFromProviderThread({
      driver: CODEX_DRIVER,
      nativeThreadId: "native-late-model-subagent",
    });
    const providerSessionId = yield* allocateSession;
    const ingest = (event: ProviderEventIngestor.ProviderEventIngestInput["event"]) =>
      ingestor.ingestNormalized({
        providerSessionId,
        providerInstanceId: modelSelection.instanceId,
        threadId: rootEvent.threadId,
        event,
      });
    yield* eventSink.write({ events: [rootEvent] });
    yield* ingest({
      type: "app_thread.created",
      driver: CODEX_DRIVER,
      appThread: {
        ...rootEvent.payload,
        id: childThreadId,
        title: "review design",
        modelSelection: {
          ...modelSelection,
          options: [{ id: "reasoningEffort", value: "xhigh" }],
        },
        activeProviderThreadId: null,
        lineage: {
          parentThreadId: rootEvent.threadId,
          relationshipToParent: "subagent",
          rootThreadId: rootEvent.threadId,
        },
      },
    });
    const subagentUpdated = {
      type: "subagent.updated",
      driver: CODEX_DRIVER,
      subagent: {
        id: NodeId.make("node:late-model-subagent"),
        threadId: rootEvent.threadId,
        runId: null,
        parentNodeId: NodeId.make("node:root"),
        origin: "provider_native",
        createdBy: "agent",
        driver: CODEX_DRIVER,
        providerInstanceId: modelSelection.instanceId,
        providerThreadId: null,
        childThreadId,
        nativeTaskRef: null,
        prompt: "Review the design",
        title: "review design",
        model: "gpt-6.1-sol",
        status: "running",
        result: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      },
    } satisfies ProviderEventIngestor.ProviderEventIngestInput["event"];

    const first = yield* ingest(subagentUpdated);
    const repeated = yield* ingest(subagentUpdated);
    const childThread = yield* projectionStore.getThread(childThreadId);

    assert.deepEqual(
      first.map((stored) => [stored.event.type, stored.event.threadId]),
      [
        ["subagent.updated", rootEvent.threadId],
        ["thread.model-selection-updated", childThreadId],
      ],
    );
    assert.deepEqual(
      repeated.map((stored) => stored.event.type),
      ["subagent.updated"],
    );
    assert.deepEqual(childThread.modelSelection, {
      instanceId: modelSelection.instanceId,
      model: "gpt-6.1-sol",
    });

    const reportedSelection = {
      instanceId: modelSelection.instanceId,
      model: "gpt-6.1-sol",
      options: [{ id: "reasoningEffort", value: "low" }],
    };
    const reported = yield* ingest({
      ...subagentUpdated,
      subagent: { ...subagentUpdated.subagent, modelSelection: reportedSelection },
    });
    assert.deepEqual(
      reported.map((stored) => stored.event.type),
      ["subagent.updated", "thread.model-selection-updated"],
    );
    assert.deepEqual(
      (yield* projectionStore.getThread(childThreadId)).modelSelection,
      reportedSelection,
    );

    const recovered = yield* ingest(subagentUpdated);
    assert.deepEqual(
      recovered.map((stored) => stored.event.type),
      ["subagent.updated"],
    );
    assert.deepEqual(
      (yield* projectionStore.getThread(childThreadId)).modelSelection,
      reportedSelection,
    );
  }).pipe(
    // Fresh: the shared test layer has already built the ingestor this replaces.
    Effect.provide(
      Layer.fresh(
        layerFailingWrites([lockTimeout, lockTimeout], (events) =>
          events.some((event) => event.type === "thread.model-selection-updated"),
        ),
      ),
    ),
  );

const preserveChildDisposition = (state: "archived" | "deleted") =>
  Effect.gen(function* () {
    const {
      eventSink: sink,
      projectionStore: store,
      ingestor,
      now,
      threadEvent: rootEvent,
      allocateSession,
    } = yield* makeIngestorFixture;
    if (rootEvent.type !== "thread.created") throw new Error("Expected a thread fixture");
    const owner = {
      threadId: rootEvent.threadId,
      commandId: CommandId.make(`archive:${rootEvent.threadId}`),
    };
    const parent = {
      ...rootEvent.payload,
      archivedAt: state === "archived" ? now : null,
      archivedWith: state === "archived" ? owner : null,
      deletedAt: state === "deleted" ? now : null,
    };
    yield* sink.write({ events: [{ ...rootEvent, payload: parent }] });
    const childId = ThreadId.make(`late-child:${rootEvent.threadId}`);
    const child = {
      ...rootEvent.payload,
      id: childId,
      lineage: {
        parentThreadId: rootEvent.threadId,
        rootThreadId: rootEvent.threadId,
        relationshipToParent: "subagent" as const,
      },
    };
    const providerSessionId = yield* allocateSession;
    const input = {
      providerSessionId,
      providerInstanceId: modelSelection.instanceId,
      threadId: rootEvent.threadId,
      event: { type: "app_thread.created" as const, driver: CODEX_DRIVER, appThread: child },
    };
    yield* ingestor.ingestNormalized(input);
    const created = yield* store.getThread(childId);
    assert.deepEqual(created.archivedAt, parent.archivedAt);
    assert.deepEqual(created.deletedAt, parent.deletedAt);
    assert.deepEqual(created.archivedWith, parent.archivedWith);
    assert.deepEqual(yield* ingestor.ingestNormalized(input), []);
  });

it.layer(layerTest)("ProviderEventIngestorV2", (it) => {
  it.effect("routes provider-owned child artifacts to their child app thread", routeChildArtifacts);
  it.effect(
    "updates provider child metadata without recreating its saved thread",
    updateChildMetadata,
  );
  it.effect(
    "recovers a missing Claude child once and preserves saved metadata on later recovery",
    recoverMissingChild,
  );
  it.effect(
    "a late first native child announcement inherits its parent's archived family",
    inheritArchivedFamily,
  );
  it.effect(
    "preserves archive ownership when a restarted provider reannounces its child",
    preserveArchiveOwnership,
  );
  it.effect(
    "moves a native subagent's thread to its later model through a database lock",
    updateChildModelThroughLock,
  );
  it.effect.each(["archived", "deleted"] as const)(
    "keeps late native children %s and never recreates deleted children",
    preserveChildDisposition,
  );
});
