import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import {
  AuthSessionId,
  EnvironmentId,
  EventId,
  GuestMessageId,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  EnvironmentAuthenticatedAuth,
  EnvironmentAuthenticatedPrincipal,
  EnvironmentHttpApi,
} from "@t3tools/contracts/environmentHttp";
import {
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_PROTOCOL_VERSION_TEXT,
} from "@t3tools/contracts/environment";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as Etag from "effect/http/Etag";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import * as ThreadWait from "../threadTools/ThreadWait.ts";
import * as OrchestrationHttp from "./http.ts";
import { OrchestratorProjectionError } from "./Orchestrator.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

const layerTest = ProjectionStore.layer.pipe(
  Layer.provide(NodeCrypto.layerDigest),
  Layer.provideMerge(SqlitePersistence.layerMemory),
);
const now = DateTime.makeUnsafe("2026-01-01T00:00:00Z");
const owner = ThreadId.make("thread:local");
const runId = RunId.make("run:initial");
const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId: providerInstanceId, model: "gpt-5.4" };

const thread = (id: ThreadId): OrchestrationV2AppThread => ({
  id,
  projectId: ProjectId.make("project:messages"),
  title: id,
  providerInstanceId,
  modelSelection,
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  activeProviderThreadId: null,
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
  forkedFrom: null,
  createdBy: "user",
  creationSource: "web",
  createdAt: now,
  updatedAt: now,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
  deletedAt: null,
});

const run = (id = runId, ordinal = 1, threadId = owner): OrchestrationV2Run => ({
  id,
  threadId,
  ordinal,
  providerInstanceId,
  modelSelection,
  providerThreadId: null,
  userMessageId: MessageId.make("prompt"),
  rootNodeId: null,
  activeAttemptId: null,
  status: "completed",
  requestedAt: now,
  startedAt: now,
  completedAt: now,
  checkpointId: null,
  contextHandoffId: null,
});

const userItem = (id: string, ordinal: number) =>
  ({
    id: TurnItemId.make(`item:${id}`),
    threadId: owner,
    runId,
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
    type: "user_message",
    messageId: MessageId.make(id),
    text: id,
    inputIntent: "turn_start",
    attachments: [],
    createdBy: "user",
    creationSource: "web",
  }) satisfies Extract<OrchestrationV2TurnItem, { type: "user_message" }>;

const putThread = (payload: OrchestrationV2AppThread) =>
  Effect.flatMap(ProjectionStore.ProjectionStoreV2, (store) =>
    store.apply({
      id: EventId.make(
        `thread:${payload.id}:${payload.deletedAt === null ? "created" : "deleted"}`,
      ),
      type: payload.deletedAt === null ? "thread.created" : "thread.deleted",
      threadId: payload.id,
      occurredAt: now,
      payload,
    }),
  );

const putRun = (payload: OrchestrationV2Run) =>
  Effect.flatMap(ProjectionStore.ProjectionStoreV2, (store) =>
    store.apply({
      id: EventId.make(`run:${payload.id}:${payload.status}`),
      type: "run.updated",
      threadId: payload.threadId,
      occurredAt: now,
      payload,
    }),
  );

const putItems = (...items: ReadonlyArray<OrchestrationV2TurnItem>) =>
  Effect.flatMap(ProjectionStore.ProjectionStoreV2, (store) =>
    Effect.forEach(
      items,
      (payload) =>
        store.apply({
          id: EventId.make(`turn-item:${payload.id}:${payload.status}`),
          type: "turn-item.updated",
          threadId: payload.threadId,
          occurredAt: now,
          payload,
        }),
      { discard: true },
    ),
  );

it.effect("seeks past incoming messages and selects the newest human message by local order", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    yield* putThread(thread(owner));
    yield* putRun(run());
    const steer = { ...userItem("steer", 3), inputIntent: "steer" } as const;
    yield* putItems(
      userItem("ordinary", 3),
      steer,
      { ...userItem("system", 4), createdBy: "system", creationSource: "server" },
      { ...userItem("bare-compact", 5), text: " /compact " },
      { ...userItem("idle-compact", 6), idleCompaction: "onReturn" },
      { ...userItem("manual-schedule", 7), scheduledTaskId: ScheduledTaskId.make("schedule") },
      {
        ...userItem("guest", 8),
        context: {
          version: 1,
          records: [],
          guest: {
            guestMessageId: GuestMessageId.make("guest-message"),
            name: "Guest",
            text: "shared prompt",
          },
        },
      },
    );
    yield* sql`
      WITH RECURSIVE incoming(ordinal) AS (
        SELECT 20 UNION ALL SELECT ordinal + 1 FROM incoming WHERE ordinal < 5019
      )
      INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json)
      SELECT 'incoming:' || ordinal, ${owner}, ordinal, 'user_message', 'completed',
        ${DateTime.formatIso(now)}, json_object('createdBy', 'agent') FROM incoming
    `;
    yield* sql`
      INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json)
      VALUES ('malformed', ${owner}, 5020, 'user_message', 'completed', ${DateTime.formatIso(now)}, '{broken')
    `;

    const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
    const target = yield* store.getLastUserMessageTarget(owner).pipe(
      Effect.provideService(Statement.CurrentTransformer, (statement) => {
        const compiled = statement.compile();
        if (compiled[0].includes("last_user_message_idx")) statements.push(compiled);
        return Effect.succeed(statement);
      }),
    );
    assert.deepEqual(target, { messageId: steer.messageId, sourceItemId: steer.id, ordinal: 3 });
    assert.lengthOf(statements, 5);
    for (const [index, [query, params]] of statements.entries()) {
      const plan = yield* sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, params);
      const details = plan.map(({ detail }) => detail);
      const indexSeek =
        index === 0 ? "(thread_id=?)" : "(thread_id=? AND (ordinal,turn_item_id)<(?,?))";
      assert.isTrue(
        details.some((detail) =>
          detail.includes(
            `SEARCH item USING INDEX orchestration_v2_projection_turn_items_last_user_message_idx ${indexSeek}`,
          ),
        ),
        JSON.stringify(details),
      );
      assert.isFalse(
        details.some((detail) => detail.includes("TEMP B-TREE")),
        JSON.stringify(details),
      );
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect("ignores pending, withdrawn, and undelivered inputs and falls back after rollback", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const queuedRun = {
      ...run(RunId.make("run:queued"), 2),
      status: "queued",
      startedAt: null,
    } as const;
    yield* putThread(thread(owner));
    yield* putRun(run());
    yield* putRun(queuedRun);
    const attachment = {
      ...userItem("attachment-only", 1),
      text: "",
      attachments: [
        { type: "file", id: "attachment", mimeType: "text/plain", name: "notes.txt", sizeBytes: 1 },
      ],
    } as const;
    const queued = {
      ...userItem("queued", 2),
      runId: queuedRun.id,
      inputIntent: "queued_turn",
    } as const;
    yield* putItems(attachment, { ...queued, status: "pending" });
    const target = store.getLastUserMessageTarget(owner);
    assert.equal((yield* target)?.messageId, attachment.messageId);
    yield* putItems(queued);
    assert.equal((yield* target)?.messageId, attachment.messageId);
    yield* putRun({ ...queuedRun, status: "cancelled" });
    assert.equal((yield* target)?.messageId, attachment.messageId);
    yield* putRun({ ...queuedRun, status: "completed", startedAt: now });
    assert.equal((yield* target)?.messageId, queued.messageId);
    yield* putRun({ ...queuedRun, status: "cancelled", startedAt: now });
    assert.equal((yield* target)?.messageId, queued.messageId);
    yield* putRun({ ...queuedRun, status: "rolled_back", startedAt: now });
    assert.equal((yield* target)?.messageId, attachment.messageId);
    yield* putItems({
      ...userItem("withdrawn", 3),
      inputIntent: "queued_turn",
      status: "cancelled",
    });
    assert.equal((yield* target)?.messageId, attachment.messageId);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("skips both stored and legacy same-run answers and keeps a later-run answer", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    yield* putThread(thread(owner));
    yield* putRun(run());
    const question = (id: string, ordinal: number) => ({
      ...userItem(id, ordinal),
      type: "user_input_request" as const,
      requestId: RuntimeRequestId.make(id),
      questions: [],
    });
    const persisted = question("persisted", 1);
    const legacy = question("legacy", 3);
    const prompt = userItem("prompt", 0);
    const persistedAnswer = userItem(`async-answer:${persisted.requestId}`, 2);
    const legacyAnswer = userItem(`async-answer:${legacy.requestId}`, 4);
    yield* putItems(
      prompt,
      {
        ...persisted,
        questionAnswer: {
          requestId: persisted.requestId,
          answers: {},
          attachmentsByQuestionId: {},
        },
      },
      persistedAnswer,
    );
    const target = store.getLastUserMessageTarget(owner);
    assert.equal((yield* target)?.messageId, prompt.messageId);
    yield* putItems(legacy, legacyAnswer);
    const resolvedLegacyRequest = {
      id: EventId.make("event:legacy-resolved"),
      type: "runtime-request.updated",
      threadId: owner,
      occurredAt: now,
      payload: {
        id: legacy.requestId,
        nodeId: NodeId.make("node:legacy"),
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input",
        status: "resolved",
        responseCapability: { type: "message" },
        createdAt: now,
        resolvedAt: now,
      },
    } as const;
    yield* store.apply(resolvedLegacyRequest);
    assert.equal((yield* target)?.messageId, legacyAnswer.messageId);
    yield* store.apply({
      ...resolvedLegacyRequest,
      id: EventId.make("event:legacy-answers"),
      payload: { ...resolvedLegacyRequest.payload, answers: { color: "blue" } },
    });
    assert.equal((yield* target)?.messageId, prompt.messageId);
    const laterRun = run(RunId.make("run:later"), 2);
    yield* putRun(laterRun);
    yield* putItems({ ...legacyAnswer, runId: laterRun.id, ordinal: 5 });
    assert.deepEqual(yield* target, {
      messageId: legacyAnswer.messageId,
      sourceItemId: legacyAnswer.id,
      ordinal: 5,
    });
  }).pipe(Effect.provide(layerTest)),
);

it.effect("uses only fork-local and side-chat-local rows and rejects a deleted thread", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const forkId = ThreadId.make("thread:fork");
    const sideChatId = ThreadId.make("thread:side-chat");
    const inherited = userItem("inherited", 1000);
    yield* putThread(thread(owner));
    yield* putRun(run());
    yield* putItems(inherited);
    const fork = {
      ...thread(forkId),
      forkedFrom: { type: "run", threadId: owner, runId },
      lineage: { rootThreadId: owner, parentThreadId: owner, relationshipToParent: "fork" },
    } as const;
    yield* putThread(fork);
    yield* putThread({ ...fork, id: sideChatId, lineage: { ...fork.lineage, sideChat: true } });
    assert.isTrue(
      (yield* store.getThreadProjection(forkId)).visibleTurnItems.some(
        (row) => row.visibility === "inherited" && row.sourceItemId === inherited.id,
      ),
    );
    assert.isNull(yield* store.getLastUserMessageTarget(forkId));
    assert.isNull(yield* store.getLastUserMessageTarget(sideChatId));
    const local = { ...userItem("local", 0), threadId: forkId, runId: null };
    yield* putItems(local, { ...userItem("side", 0), threadId: sideChatId, runId: null });
    assert.equal((yield* store.getLastUserMessageTarget(forkId))?.messageId, local.messageId);
    assert.equal((yield* store.getLastUserMessageTarget(sideChatId))?.messageId, "side");
    yield* putThread({ ...fork, deletedAt: now });
    const error = yield* Effect.flip(store.getLastUserMessageTarget(forkId));
    assert.equal(error._tag, "ProjectionStoreThreadNotFoundError");
  }).pipe(Effect.provide(layerTest)),
);

class LastUserMessageTestApi extends HttpApi.make("environment").add(
  EnvironmentHttpApi.groups.orchestration,
) {}

it.effect(
  "serves the target through the same read scope and missing-thread response as history",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      yield* putThread(thread(owner));
      let canRead = true;
      const appLayer = HttpApiBuilder.layer(LastUserMessageTestApi).pipe(
        Layer.provide(OrchestrationHttp.layer),
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(EnvironmentAuthenticatedAuth, (effect) =>
              Effect.suspend(() =>
                effect.pipe(
                  Effect.provideService(EnvironmentAuthenticatedPrincipal, {
                    sessionId: AuthSessionId.make("test-session"),
                    subject: "test",
                    method: "bearer-access-token",
                    scopes: new Set(canRead ? [AuthOrchestrationReadScope] : []),
                  }),
                ),
              ),
            ),
            Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
              getEnvironmentId: Effect.succeed(EnvironmentId.make("test-environment")),
            }),
            Layer.succeed(SqlClient.SqlClient, sql),
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getLastUserMessageTarget: (threadId) =>
                store
                  .getLastUserMessageTarget(threadId)
                  .pipe(
                    Effect.mapError(
                      (cause) => new OrchestratorProjectionError({ threadId, cause }),
                    ),
                  ),
            }),
            Layer.mock(OrchestrationEventStore.OrchestrationEventStore)({
              eventLogId: "last-user-message-test",
              holdsCursor: ({ eventLogId }) => eventLogId === undefined,
            }),
            Layer.mock(ProjectStore.ProjectStoreV2)({}),
            Layer.mock(ProjectEnrichmentService.ProjectEnrichmentService)({}),
            Layer.mock(ServerRuntimeStartup.ServerRuntimeStartup)({}),
            Layer.mock(ThreadWait.ThreadWait)({}),
            DocumentText.layer,
            ServerConfig.layerTest(process.cwd(), { prefix: "last-user-message-http-" }),
            NodeHttpPlatform.layer,
            Etag.layerWeak,
          ),
        ),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layerDigest)),
      );
      const { handler, dispose } = HttpRouter.toWebHandler(appLayer, { disableLogger: true });
      yield* Effect.addFinalizer(() => Effect.promise(dispose));
      const read = (threadId: ThreadId) =>
        Effect.promise(() =>
          handler(
            new Request(
              `http://environment.test/api/orchestration/threads/${encodeURIComponent(threadId)}/last-user-message`,
              {
                headers: { [ORCHESTRATION_PROTOCOL_HEADER]: ORCHESTRATION_PROTOCOL_VERSION_TEXT },
              },
            ),
          ),
        );
      const empty = yield* read(owner);
      assert.equal(empty.status, 200);
      assert.isNull(yield* Effect.promise(() => empty.json()));
      const prompt = userItem("prompt", 7);
      yield* putItems(prompt);
      const found = yield* read(owner);
      assert.equal(found.status, 200);
      assert.deepEqual(yield* Effect.promise(() => found.json()), {
        messageId: prompt.messageId,
        sourceItemId: prompt.id,
        ordinal: prompt.ordinal,
      });
      const missing = yield* read(ThreadId.make("missing"));
      assert.equal(missing.status, 404);
      assert.deepInclude(yield* Effect.promise(() => missing.json()), {
        reason: "thread_not_found",
      });
      canRead = false;
      const denied = yield* read(owner);
      assert.equal(denied.status, 403);
      assert.deepInclude(yield* Effect.promise(() => denied.json()), {
        _tag: "EnvironmentScopeRequiredError",
      });
    }).pipe(Effect.provide(layerTest)),
);
