import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  NodeId,
  ProviderSessionId,
  RunId,
  ThreadId,
  RuntimeRequestId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as EffectOutbox from "./EffectOutbox.ts";
import { makeSubagentConversationArtifacts } from "@t3tools/provider-core/server/subagentProjection";
import {
  layerTest,
  modelSelection,
  CODEX_DRIVER,
  makeIngestorFixture,
} from "./ProviderEventIngestor.testkit.ts";

const isProviderEvent = Schema.is(ProviderAdapter.ProviderAdapterEvent);

it.effect(
  "reports invalid provider questions as typed errors and still ingests valid questions",
  () =>
    Effect.gen(function* () {
      const { now, eventSink, eventStore, projectionStore, ingestor, idAllocator, threadEvent } =
        yield* makeIngestorFixture;
      const threadId = threadEvent.threadId;
      yield* eventSink.write({ events: [threadEvent] });
      const providerInstanceId = ProviderInstanceId.make("pi");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId,
        threadId,
      });
      const question = { id: "input", header: "Enter a value", question: "", options: [] };
      const item = {
        id: TurnItemId.make(`${threadId}:question`),
        threadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "waiting",
        title: "Enter a value",
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        type: "user_input_request",
        requestId: RuntimeRequestId.make(`${threadId}:question`),
        questions: [question],
      } satisfies OrchestrationV2TurnItem;
      const event = {
        type: "turn_item.updated",
        driver: ProviderDriverKind.make("pi"),
        turnItem: item,
      } satisfies ProviderAdapter.ProviderAdapterEvent;
      const input = { providerSessionId, providerInstanceId, threadId, event };

      assert.isFalse(isProviderEvent(event));
      const error = yield* ingestor.ingestNormalized(input).pipe(Effect.flip);
      assert.instanceOf(error, ProviderEventIngestor.ProviderEventNormalizeError);
      assert.equal(
        error.message,
        `Failed to normalize provider event turn_item.updated for thread ${threadId}.`,
      );
      assert.instanceOf(error.cause, Schema.SchemaError);
      assert.equal(yield* eventStore.latestSequence({ threadId }), 1);
      assert.isEmpty((yield* projectionStore.getThreadProjection(threadId)).turnItems);

      const validEvent = {
        ...event,
        turnItem: { ...item, questions: [{ ...question, question: "Enter a value" }] },
      };
      assert.isTrue(isProviderEvent(validEvent));
      const stored = yield* ingestor.ingestNormalized({ ...input, event: validEvent });
      assert.lengthOf(stored, 1);
      assert.equal(stored[0]?.event.type, "turn-item.updated");
      assert.deepEqual((yield* projectionStore.getThreadProjection(threadId)).turnItems, [
        validEvent.turnItem,
      ]);
    }).pipe(Effect.provide(layerTest)),
);

const copyCompletedPreview = () =>
  Effect.gen(function* () {
    const {
      eventSink: sink,
      ingestor,
      projectionStore: projections,
      now,
      threadEvent,
    } = yield* makeIngestorFixture;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    yield* sink.write({ events: [threadEvent] });
    const artifacts = makeSubagentConversationArtifacts({
      messageId: MessageId.make("native-prompt-preview"),
      turnItemId: TurnItemId.make("native-item-preview"),
      threadId: threadEvent.threadId,
      senderThreadId: ThreadId.make("sending-parent-thread"),
      rootNodeId: NodeId.make("native-root-node"),
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      role: "user",
      text: "Review build changes and preserve the existing release workflow.\nDo not publish a release yet.",
      ordinal: 1,
      now,
    });
    const input = {
      providerSessionId: ProviderSessionId.make("native-session"),
      providerInstanceId: modelSelection.instanceId,
      threadId: threadEvent.threadId,
    };
    const commandId = CommandId.make("native-preview-command");
    const stored = yield* ingestor.ingestNormalized({
      ...input,
      commandId,
      event: { type: "message.updated", driver: CODEX_DRIVER, message: artifacts.message },
    });
    const messageEvent = stored[0]?.event;
    assert.equal(messageEvent?.type, "message.updated");
    if (messageEvent?.type !== "message.updated") return;
    assert.deepEqual(messageEvent.payload.incomingSummary, { status: "pending" });
    assert.equal((yield* outbox.listByCommandId(commandId)).length, 1);
    const ready = {
      status: "ready" as const,
      text: "Review build changes; do not release yet",
    };
    yield* sink.write({
      events: [
        {
          ...messageEvent,
          id: `completed:${messageEvent.id}` as typeof messageEvent.id,
          payload: { ...messageEvent.payload, incomingSummary: ready },
        },
      ],
    });
    yield* ingestor.ingestNormalized({
      ...input,
      event: { type: "turn_item.updated", driver: CODEX_DRIVER, turnItem: artifacts.turnItem },
    });
    const records = yield* projections.getThreadRecords(threadEvent.threadId, ["turnItems"], {
      turnItemMessageIds: [artifacts.message.id],
    });
    const item = records.turnItems[0];
    assert.equal(item?.id, artifacts.turnItem.id);
    assert.deepEqual(item?.type === "user_message" ? item.incomingSummary : undefined, ready);
    yield* ingestor.ingestNormalized({
      ...input,
      commandId: CommandId.make("native-preview-update"),
      event: { type: "message.updated", driver: CODEX_DRIVER, message: artifacts.message },
    });
    assert.equal(
      (yield* outbox.listByCommandId(CommandId.make("native-preview-update"))).length,
      0,
    );
  });

const orderPendingSteer = (atPromptStart: boolean) =>
  Effect.gen(function* () {
    const { now, eventSink, projectionStore, ingestor, idAllocator, threadEvent, allocateSession } =
      yield* makeIngestorFixture;
    const providerSessionId = yield* allocateSession;
    const runId = RunId.make("run:steer-read");
    const messageId = MessageId.make("message:steer-read");
    const steer: OrchestrationV2TurnItem = {
      id: idAllocator.derive.userTurnItem({ messageId }),
      threadId: threadEvent.threadId,
      runId,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed",
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      type: "user_message",
      createdBy: "user",
      creationSource: "web",
      messageId,
      inputIntent: "steer",
      text: "Steer behind a command",
      attachments: [],
    };
    yield* eventSink.write({ events: [threadEvent] });
    const ingest = (event: ProviderAdapter.ProviderAdapterEvent) =>
      ingestor.ingestNormalized({
        providerSessionId,
        providerInstanceId: modelSelection.instanceId,
        threadId: threadEvent.threadId,
        event,
      });
    const projected = projectionStore.getTurnItem({
      threadId: threadEvent.threadId,
      itemId: steer.id,
    });
    const steerUpdated = (status: "pending" | "completed") =>
      ingest({
        type: "steer.updated",
        driver: CODEX_DRIVER,
        threadId: threadEvent.threadId,
        runId,
        messageId,
        status,
        ...(atPromptStart && status === "completed" ? { atPromptStart: true } : {}),
      });

    yield* ingest({ type: "turn_item.updated", driver: CODEX_DRIVER, turnItem: steer });
    yield* steerUpdated("pending");
    assert.deepInclude(yield* projected, { status: "pending", completedAt: null });
    const firstPosition = (yield* projected)!.ordinal;
    const answer: OrchestrationV2TurnItem = {
      id: TurnItemId.make("turn-item:answer-before-steer"),
      threadId: steer.threadId,
      runId,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 0,
      status: "completed",
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      type: "assistant_message",
      messageId: MessageId.make("message:answer-before-steer"),
      text: "Answer to the original prompt.",
      streaming: false,
      phase: "final_answer",
    };
    yield* ingest({ type: "turn_item.updated", driver: CODEX_DRIVER, turnItem: answer });
    const answerPosition = (yield* projectionStore.getTurnItem({
      threadId: steer.threadId,
      itemId: answer.id,
    }))!.ordinal;
    assert.isAbove(answerPosition, firstPosition);
    yield* steerUpdated("completed");
    const readSteer = yield* projected;
    assert.equal(readSteer?.status, "completed");
    assert.equal(readSteer?.ordinal, atPromptStart ? answerPosition + 1 : firstPosition);
    yield* steerUpdated("completed");
    assert.equal((yield* projected)?.ordinal, readSteer?.ordinal);
  });

it.layer(layerTest)("incoming native prompts", (it) => {
  it.effect(
    "enqueues one preview and copies a completed result to a later native timeline item",
    copyCompletedPreview,
  );
});

it.layer(layerTest)("ProviderEventIngestorV2", (it) => {
  it.effect.each([false, true])("orders a pending steer when read (%s)", orderPendingSteer);
});
