import { assert, it } from "@effect/vitest";
import {
  NodeId,
  type OrchestrationV2TurnItem,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  TurnItemId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as Stream from "effect/Stream";
import { toolOutputImages } from "@t3tools/shared/toolOutput";
import * as EventSink from "./EventSink.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import {
  layerTest,
  layerFailingWrites,
  lockTimeout,
  modelSelection,
  CODEX_DRIVER,
  makeIngestorFixture,
} from "./ProviderEventIngestor.testkit.ts";

const constraintFailure = new EventSink.EventSinkWriteError({
  eventCount: 1,
  cause: new SqlError.SqlError({ reason: new SqlError.ConstraintError({ cause: null }) }),
});

const ingestCompletedProviderTurn = (
  guard: Pick<
    Parameters<ProviderEventIngestor.ProviderEventIngestorV2Shape["ingestNormalized"]>[0],
    "writeIfRunCurrent" | "writeIfProviderThreadOwner"
  >,
) =>
  Effect.gen(function* () {
    const { now, eventSink, projectionStore, ingestor, threadEvent, allocateSession } =
      yield* makeIngestorFixture;
    yield* eventSink.write({ events: [threadEvent] });
    const providerTurnId = ProviderTurnId.make("provider-turn:locked");
    const exit = yield* ingestor
      .ingestNormalized({
        providerSessionId: yield* allocateSession,
        providerInstanceId: modelSelection.instanceId,
        threadId: threadEvent.threadId,
        event: {
          type: "provider_turn.updated",
          driver: CODEX_DRIVER,
          providerTurn: {
            id: providerTurnId,
            providerThreadId: ProviderThreadId.make("provider-thread:locked"),
            nodeId: NodeId.make("node:locked-turn"),
            runAttemptId: null,
            nativeTurnRef: null,
            ordinal: 1,
            status: "completed",
            startedAt: now,
            completedAt: now,
          },
        },
        ...guard,
      })
      .pipe(Effect.exit);
    const projection = yield* projectionStore.getThreadProjection(threadEvent.threadId);
    return { exit, providerTurnId, persisted: projection.providerTurns.map((turn) => turn.id) };
  });

// Neither guard matches a stored run, so a guarded write correctly commits nothing.
const runId = RunId.make("run:locked");
const activeAttemptId = RunAttemptId.make("attempt:locked");
it.effect.each([
  { route: "write", guard: {} },
  {
    route: "writeIfRunCurrent",
    guard: { writeIfRunCurrent: { runId, activeAttemptId, expectedStatus: "running" } },
  },
  {
    route: "writeIfProviderThreadOwner",
    guard: {
      writeIfProviderThreadOwner: {
        providerThreadId: ProviderThreadId.make("provider-thread:locked"),
        runId,
        activeAttemptId,
        expectedLastRunOrdinal: 1,
      },
    },
  },
] as const)("a provider event $route outlasts a brief database lock", ({ route, guard }) =>
  Effect.gen(function* () {
    const { exit, providerTurnId, persisted } = yield* ingestCompletedProviderTurn(guard);
    assert.isTrue(Exit.isSuccess(exit));
    assert.deepEqual(persisted, route === "write" ? [providerTurnId] : []);
  }).pipe(Effect.provide(layerFailingWrites([lockTimeout, lockTimeout]))),
);

// The write after the queued errors would succeed, so failing proves the retries stopped.
it.effect.each([
  { failure: "stays locked", errors: [lockTimeout, lockTimeout, lockTimeout] },
  { failure: "fails for another reason", errors: [constraintFailure] },
])("fails a provider event write that $failure", ({ errors }) =>
  Effect.gen(function* () {
    const { exit, persisted } = yield* ingestCompletedProviderTurn({});
    assert.instanceOf(
      Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined,
      ProviderEventIngestor.ProviderEventPublishError,
    );
    assert.isEmpty(persisted);
  }).pipe(Effect.provide(layerFailingWrites(errors))),
);

const storeToolImages = () =>
  Effect.gen(function* () {
    const { now, eventSink, eventStore, projectionStore, ingestor, threadEvent, allocateSession } =
      yield* makeIngestorFixture;
    const providerSessionId = yield* allocateSession;
    const readBase64 = Buffer.alloc(30_000, 7).toString("base64");
    const screenshotBase64 = Buffer.alloc(20_000, 9).toString("base64");
    const toolItem = (
      id: string,
      ordinal: number,
      toolName: string,
      output: unknown,
    ): OrchestrationV2TurnItem => ({
      id: TurnItemId.make(id),
      threadId: threadEvent.threadId,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal,
      status: "completed",
      title: toolName,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      type: "dynamic_tool",
      toolName,
      input: {},
      output,
    });
    const read = toolItem("turn-item:read-image", 1, "Read", {
      type: "image",
      file: { base64: readBase64, type: "image/png", originalSize: 30_000 },
    });
    const screenshot = toolItem("turn-item:screenshot", 2, "mcp__t3-code__device_screenshot", {
      content: [
        {
          type: "image",
          source: { type: "base64", media_type: "image/png", data: screenshotBase64 },
        },
      ],
    });

    yield* eventSink.write({ events: [threadEvent] });
    for (const turnItem of [read, screenshot]) {
      yield* ingestor.ingestNormalized({
        providerSessionId,
        providerInstanceId: modelSelection.instanceId,
        threadId: threadEvent.threadId,
        event: { type: "turn_item.updated", driver: CODEX_DRIVER, turnItem },
      });
    }

    const storedEvents = yield* eventStore
      .read({ threadId: threadEvent.threadId, eventType: "turn-item.updated" })
      .pipe(Stream.runCollect);
    const storedJson = JSON.stringify(Array.from(storedEvents, (stored) => stored.event));
    const projectedRead = yield* projectionStore.getTurnItem({
      threadId: threadEvent.threadId,
      itemId: read.id,
    });
    const projectedScreenshot = yield* projectionStore.getTurnItem({
      threadId: threadEvent.threadId,
      itemId: screenshot.id,
    });

    assert.equal(storedJson.includes(readBase64), false);
    assert.equal(storedJson.includes(screenshotBase64), true);
    assert.deepEqual(projectedRead?.type === "dynamic_tool" ? projectedRead.output : null, {
      type: "image",
      file: { type: "image/png", originalSize: 30_000, sizeBytes: 30_000 },
    });
    assert.deepEqual(
      toolOutputImages(
        projectedScreenshot?.type === "dynamic_tool" ? projectedScreenshot.output : null,
      ),
      [{ mimeType: "image/png", data: screenshotBase64 }],
    );
  });

const boundFileChangeDiff = () =>
  Effect.gen(function* () {
    const { now, eventSink, projectionStore, ingestor, threadEvent, allocateSession } =
      yield* makeIngestorFixture;
    const providerSessionId = yield* allocateSession;
    const largeDiff = `@@ -0,0 +1 @@\n${"+generated line\n".repeat(150_000)}`;
    const fileChange = (id: string, ordinal: number, diffStr: string): OrchestrationV2TurnItem => ({
      id: TurnItemId.make(id),
      threadId: threadEvent.threadId,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal,
      status: "completed",
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      type: "file_change",
      fileName: "src/generated.ts",
      diffStr,
    });
    const large = fileChange("turn-item:large-diff", 1, largeDiff);
    const small = fileChange("turn-item:small-diff", 2, "@@ -1 +1 @@\n-old\n+new\n");

    yield* eventSink.write({ events: [threadEvent] });
    for (const turnItem of [large, small]) {
      yield* ingestor.ingestNormalized({
        providerSessionId,
        providerInstanceId: modelSelection.instanceId,
        threadId: threadEvent.threadId,
        event: { type: "turn_item.updated", driver: CODEX_DRIVER, turnItem },
      });
    }

    const sql = yield* SqlClient.SqlClient;
    const storedBytes = yield* sql<{ readonly events: number; readonly projection: number }>`
        SELECT
          (SELECT SUM(LENGTH(payload_json)) FROM orchestration_events
            WHERE stream_id = ${threadEvent.threadId} AND event_type = 'turn-item.updated') AS events,
          (SELECT SUM(LENGTH(payload_json)) FROM orchestration_v2_projection_turn_items
            WHERE thread_id = ${threadEvent.threadId}) AS projection
      `;
    const projectedLarge = yield* projectionStore.getTurnItem({
      threadId: threadEvent.threadId,
      itemId: large.id,
    });
    const projectedSmall = yield* projectionStore.getTurnItem({
      threadId: threadEvent.threadId,
      itemId: small.id,
    });

    assert.isAbove(largeDiff.length, 2_000_000);
    assert.isBelow(storedBytes[0]!.events, 100_000);
    assert.isBelow(storedBytes[0]!.projection, 100_000);
    assert.isTrue(projectedLarge?.type === "file_change");
    if (projectedLarge?.type !== "file_change") return;
    assert.equal(projectedLarge.fileName, "src/generated.ts");
    assert.isBelow(projectedLarge.diffStr?.length ?? 0, 40_000);
    assert.isTrue(largeDiff.startsWith(projectedLarge.diffStr?.split("\n…")[0] ?? "-"));
    assert.deepEqual(projectedSmall, small);
  });

it.layer(layerTest)("ProviderEventIngestorV2", (it) => {
  it.effect(
    "stores tool image bytes only where a tool-output-image asset serves them",
    storeToolImages,
  );
  it.effect(
    "stores a bounded copy of a large file-change diff in both SQLite tables",
    boundFileChangeDiff,
  );
});
