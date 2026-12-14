import * as Effect from "effect/Effect";
import * as EffectWorker from "../../EffectWorker.ts";
import {
  EventId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Tracer from "effect/Tracer";
import * as OrchestrationEventStore from "../../../persistence/OrchestrationEventStore.ts";
import { LiveStreamBufferError } from "../../LiveStreamBudget.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import * as CommandReceiptStore from "../../CommandReceiptStore.ts";
import * as EffectOutbox from "../../EffectOutbox.ts";
import * as EventSink from "../../EventSink.ts";
import * as EventStore from "../../EventStore.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProjectionMaintenance from "../../ProjectionMaintenance.ts";
import * as ProjectionReplay from "../ProjectionReplay.ts";
import * as ProjectionStore from "../../ProjectionStore.ts";
import type { Vitest } from "@effect/vitest";

export const isLiveStreamBufferError = Schema.is(LiveStreamBufferError);
export const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

export const layerDatabase = SqlitePersistence.layerMemory;
export const layerApplicationEventsProvided = OrchestrationEventStore.layer.pipe(
  Layer.provideMerge(layerDatabase),
);
export const layerEventStoreProvided = EventStore.layerFromOrchestrationEventStore.pipe(
  Layer.provideMerge(layerApplicationEventsProvided),
);
export const layerProjectionStoreProvided = ProjectionStore.layer.pipe(
  Layer.provide(NodeCrypto.layerDigest),
  Layer.provideMerge(layerDatabase),
);
export const layerStoresProvided = Layer.mergeAll(
  layerDatabase,
  layerEventStoreProvided,
  layerProjectionStoreProvided,
);
const layerEventSinkProvided = EventSink.layer.pipe(Layer.provide(layerStoresProvided));
export const layerEffectOutboxProvided = EffectOutbox.layer.pipe(Layer.provide(layerDatabase));
export const layerCommandReceiptStoreProvided = CommandReceiptStore.layer.pipe(
  Layer.provide(layerDatabase),
);
export const layerIsolatedOutbox = Layer.fresh(
  EffectOutbox.layer.pipe(Layer.provideMerge(layerDatabase)),
);
const layerProjectionMaintenanceProvided = ProjectionMaintenance.layer.pipe(
  Layer.provide(layerDatabase),
);
const layerProjectionReplayProvided = ProjectionReplay.layer.pipe(
  Layer.provide(layerStoresProvided),
);
export const layerTest = Layer.mergeAll(
  layerStoresProvided,
  layerEventSinkProvided,
  layerEffectOutboxProvided,
  layerCommandReceiptStoreProvided,
  IdAllocator.layer,
  layerProjectionMaintenanceProvided,
  layerProjectionReplayProvided,
);

export const providerInstanceId = ProviderInstanceId.make("codex");
export const providerDriver = ProviderDriverKind.make("codex");
export const modelSelection = {
  instanceId: providerInstanceId,
  model: "gpt-5.4",
} satisfies ModelSelection;

export function makeThread(threadId: ThreadId, now: DateTime.Utc): OrchestrationV2AppThread {
  return {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId: ProjectId.make(`project:${threadId}`),
    title: `Thread ${threadId}`,
    providerInstanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: threadId,
    },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
}

export function threadCreatedEvent(input: {
  readonly id: string;
  readonly thread: OrchestrationV2AppThread;
  readonly now: DateTime.Utc;
}): OrchestrationV2DomainEvent {
  return {
    id: EventId.make(input.id),
    type: "thread.created",
    threadId: input.thread.id,
    providerInstanceId,
    occurredAt: input.now,
    payload: input.thread,
  };
}

export function nodeComparisonEvent(thread: OrchestrationV2AppThread, now: DateTime.Utc) {
  const nodeId = NodeId.make(`node:${thread.id}`);
  return {
    id: EventId.make(`node-cache:${thread.id}`),
    type: "node.updated",
    threadId: thread.id,
    occurredAt: now,
    payload: {
      id: nodeId,
      threadId: thread.id,
      runId: null,
      parentNodeId: null,
      rootNodeId: nodeId,
      kind: "assistant_message",
      status: "running",
      countsForRun: false,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      runtimeRequestId: null,
      checkpointScopeId: null,
      startedAt: now,
      completedAt: null,
    },
  } satisfies OrchestrationV2DomainEvent;
}

export type FoundationTests = Vitest.MethodsNonLive<Layer.Success<typeof layerTest>>;

export function traceCompletedSpans(
  onEnd: (span: Tracer.NativeSpan, exit: Parameters<Tracer.Span["end"]>[1]) => void,
) {
  return Tracer.make({
    span(options) {
      const span = new Tracer.NativeSpan(options);
      const end = span.end.bind(span);
      span.end = (time, exit) => {
        end(time, exit);
        onEnd(span, exit);
      };
      return span;
    },
  });
}

export const makeIdleWorker = () =>
  EffectWorker.OrchestrationEffectWorkerV2.of({
    awaitWork: Effect.void,
    runRecoveryOnce: Effect.succeed(false),
    runOnce: () => Effect.succeed(false),
    awaitIncomingSummaryWork: Effect.never,
    runIncomingSummaryOnce: Effect.succeed(false),
    nextIncomingSummaryClaimableAt: Effect.succeedNone,
    nextClaimableAt: () => Effect.succeedNone,
    drain: () => Effect.succeed(0),
  });
