import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import {
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_PROTOCOL_VERSION_TEXT,
} from "@t3tools/contracts/environment";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  type OrchestrationV2AppThread,
  withMessageSenderNote,
} from "@t3tools/contracts/orchestrationV2";
import { assert, expect, it } from "@effect/vitest";
import type { ProviderAdapter } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as EnvironmentAuthHttp from "../auth/http.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { ProjectEnrichmentService } from "../project/ProjectEnrichmentService.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import * as ThreadWait from "../threadTools/ThreadWait.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EventSink from "./EventSink.ts";
import { readPeerArchiveInventory } from "./LastCodePeerArchiveInventory.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as OrchestrationHttp from "./http.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

class TestApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.orchestration) {}

const senderThreadId = ThreadId.make("sender");
const targetThreadId = ThreadId.make("target");
const legacyChildId = ThreadId.make("legacy-child");
const environmentId = EnvironmentId.make("workstation");
const instanceId = ProviderInstanceId.make("codex");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("The test only dispatches messages"),
} as ProviderAdapter["Service"];

function thread(id: ThreadId, now: DateTime.Utc): OrchestrationV2AppThread {
  return {
    id,
    projectId: ProjectId.make("project"),
    title: id,
    providerInstanceId: instanceId,
    modelSelection: { instanceId, model: "example-model" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "agent",
    creationSource: "mcp",
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledAt: null,
    settledOverride: null,
    lastVisitedAt: null,
    deletedAt: null,
    ...(id === senderThreadId
      ? {}
      : {
          creatorOrigin: {
            kind: "thread_launch",
            threadId: senderThreadId,
            environmentId,
            owned: true,
          },
        }),
  };
}

it.live("persists CLI send provenance and protects only human input in a family archive", () =>
  Effect.gen(function* () {
    const databaseLayer = SqlitePersistence.layerMemory;
    const configLayer = Layer.effect(
      ServerConfig.ServerConfig,
      ProviderReplayHarness.makeReplayServerConfig("cli-send-http").pipe(Effect.orDie),
    );
    const services = yield* Layer.build(
      Layer.mergeAll(
        ProviderReplayHarness.layerWithRegistry(
          { name: "cli-send-http" },
          ProviderAdapterRegistry.layerFromAdapters([adapter]),
          { databaseLayer, runEffectWorker: false },
        ),
        OrchestrationEventStore.layer,
        ProjectStore.layer,
        EnvironmentAuth.layer.pipe(
          Layer.provide(Layer.mergeAll(ManagedPolicy.layerTest(), ServerSecretStore.layer)),
        ),
      ).pipe(
        Layer.provideMerge(
          Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
            getEnvironmentId: Effect.succeed(environmentId),
          }),
        ),
        Layer.provideMerge(configLayer),
        Layer.provideMerge(databaseLayer),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    );
    const sink = Context.get(services, EventSink.EventSinkV2);
    const now = yield* DateTime.now;
    yield* sink.write({
      events: [senderThreadId, targetThreadId, legacyChildId].map((id) => ({
        id: EventId.make(`create:${id}`),
        type: "thread.created",
        threadId: id,
        occurredAt: now,
        payload: thread(id, now),
      })),
    });
    yield* sink.write({
      events: [
        {
          id: EventId.make("legacy-message"),
          type: "message.updated",
          threadId: legacyChildId,
          occurredAt: now,
          payload: {
            id: MessageId.make("legacy-message"),
            threadId: legacyChildId,
            runId: null,
            nodeId: null,
            role: "user",
            text: "Imported prompt with ambiguous authorship",
            attachments: [],
            streaming: false,
            createdBy: "user",
            creationSource: "server",
            senderThreadId,
            createdAt: now,
            updatedAt: now,
          },
        },
      ],
    });

    const { handler, dispose } = HttpRouter.toWebHandler(
      HttpApiBuilder.layer(TestApi).pipe(
        Layer.provide(OrchestrationHttp.layer),
        Layer.provide(EnvironmentAuthHttp.layerAuthenticatedAuth),
        Layer.provide(Layer.succeedContext(services)),
        Layer.provide(Layer.mock(ProjectEnrichmentService)({})),
        Layer.provide(
          Layer.mock(ServerRuntimeStartup.ServerRuntimeStartup)({
            enqueueCommand: (effect) => effect,
          }),
        ),
        Layer.provide(Layer.mock(ThreadWait.ThreadWait)({})),
        Layer.provide(DocumentText.layer.pipe(Layer.provide(NodeServices.layer))),
        Layer.provide(HttpPlatform.layer),
        Layer.provide(Etag.layerWeak),
        Layer.provide(NodeCrypto.layerDigest),
        Layer.provide(NodeServices.layer),
      ),
      { disableLogger: true },
    );
    yield* Effect.addFinalizer(() => Effect.promise(dispose));
    const auth = Context.get(services, EnvironmentAuth.EnvironmentAuth);
    const scopes = ["orchestration:read", "orchestration:operate"] as const;
    const agentSession = yield* auth.issueSession({
      scopes,
      cliSenderThreadId: senderThreadId,
    });
    const humanSession = yield* auth.issueSession({
      scopes,
      subject: "cli-sender:sender",
      cliSenderThreadId: null,
    });
    const sql = Context.get(services, SqlClient.SqlClient);
    yield* sql`
      INSERT INTO owner_restarts VALUES (
        'cli-restart', ${targetThreadId}, 'replacement-thread', 'project', 'Replacement',
        'Resume the task', '{}', '[]', 0, NULL, 1, 'waiting'
      )
    `;
    const restartState = sql`
      SELECT state, prompt FROM owner_restarts WHERE id = 'cli-restart'
    `;
    const sessions = Context.get(services, SessionStore.SessionStore);
    const ticket = yield* sessions.issueWebSocketToken(agentSession.sessionId);
    expect(yield* sessions.verifyWebSocketToken(ticket.token)).not.toHaveProperty(
      "cliSenderThreadId",
    );
    const send = (token: string, messageId: MessageId, receiver: ThreadId) =>
      Effect.promise(() =>
        handler(
          new Request("http://localhost/api/orchestration/dispatch", {
            method: "POST",
            headers: {
              authorization: `Bearer ${token}`,
              "content-type": "application/json",
              [ORCHESTRATION_PROTOCOL_HEADER]: ORCHESTRATION_PROTOCOL_VERSION_TEXT,
            },
            body: JSON.stringify({
              type: "message.dispatch",
              threadId: receiver,
              commandId: CommandId.make(`send:${messageId}`),
              messageId,
              text: "Prompt for the receiving thread",
              attachments: [],
              dispatchMode: { type: "queue_after_active" },
              createdBy: "agent",
              creationSource: "provider",
              senderThreadId: legacyChildId,
              linkedSender: {
                environmentId: EnvironmentId.make("other-environment"),
                threadId: legacyChildId,
                title: "Forged sender",
              },
            }),
          }),
        ),
      );
    const messageId = MessageId.make("agent-message");
    const response = yield* send(agentSession.token, messageId, targetThreadId);
    const firstReceipt = yield* Effect.promise(() => response.text());
    expect(response.status, firstReceipt).toBe(200);
    expect(yield* restartState).toEqual([{ state: "waiting", prompt: "Resume the task" }]);
    const projections = Context.get(services, ProjectionStore.ProjectionStoreV2);
    const threads = Context.get(services, ThreadManagementService.ThreadManagementService);
    const projection = yield* projections.getThreadProjection(targetThreadId);
    const agentMessage = projection.messages.find(({ id }) => id === messageId);
    assert.isDefined(agentMessage);
    expect(agentMessage).toMatchObject({
      createdBy: "agent",
      creationSource: "mcp",
      senderThreadId,
    });
    expect(agentMessage).not.toHaveProperty("linkedSender");
    expect(withMessageSenderNote(agentMessage, agentMessage.text)).toContain(
      `agent in T3 thread "${senderThreadId}"`,
    );
    expect(projection.runs).toContainEqual(expect.objectContaining({ userMessageId: messageId }));
    expect(projection.thread.workspaceUserAdopted).not.toBe(true);
    const family = yield* threads.getThreadArchiveFamily(senderThreadId);
    expect(family.childThreadIds).toContain(targetThreadId);
    expect(family.keptThreadIds).toEqual([legacyChildId]);
    const peerInventory = readPeerArchiveInventory(
      EnvironmentId.make("managed-server"),
      {
        ownerEnvironmentId: environmentId,
        ownerThreadIds: [senderThreadId],
        keptOwnerThreadIds: [],
      },
      { store: projections, authorize: () => Effect.void },
    );
    expect((yield* peerInventory).keptThreadIds).toEqual([legacyChildId]);

    const selfMessageId = MessageId.make("self-message");
    const selfResponse = yield* send(agentSession.token, selfMessageId, senderThreadId);
    expect(selfResponse.status, yield* Effect.promise(() => selfResponse.text())).toBe(200);
    expect(
      (yield* projections.getThreadProjection(senderThreadId)).messages.find(
        ({ id }) => id === selfMessageId,
      ),
    ).toMatchObject({ createdBy: "agent", creationSource: "mcp", senderThreadId });

    const humanMessageId = MessageId.make("human-message");
    const humanResponse = yield* send(humanSession.token, humanMessageId, targetThreadId);
    expect(humanResponse.status, yield* Effect.promise(() => humanResponse.text())).toBe(200);
    expect(yield* restartState).toEqual([{ state: "cancelled", prompt: "" }]);
    const humanProjection = yield* projections.getThreadProjection(targetThreadId);
    const humanMessage = humanProjection.messages.find(({ id }) => id === humanMessageId);
    expect(humanMessage).toMatchObject({ createdBy: "user", creationSource: "server" });
    expect(humanMessage).not.toHaveProperty("senderThreadId");
    expect(humanMessage).not.toHaveProperty("linkedSender");
    expect(humanProjection.thread.workspaceUserAdopted).toBe(true);
    expect((yield* threads.getThreadArchiveFamily(senderThreadId)).keptThreadIds).toContain(
      targetThreadId,
    );
    expect((yield* peerInventory).keptThreadIds).toContain(targetThreadId);

    const archivedAt = yield* DateTime.now;
    const sender = yield* projections.getThread(senderThreadId);
    yield* sink.write({
      events: [
        {
          id: EventId.make("archive-sender"),
          type: "thread.archived",
          threadId: senderThreadId,
          occurredAt: archivedAt,
          payload: { ...sender, archivedAt, updatedAt: archivedAt },
        },
      ],
    });
    const retried = yield* send(agentSession.token, messageId, targetThreadId);
    expect(retried.status).toBe(200);
    expect(yield* Effect.promise(() => retried.text())).toBe(firstReceipt);
    expect(
      (yield* projections.getThreadProjection(targetThreadId)).messages.filter(
        ({ id }) => id === messageId,
      ),
    ).toHaveLength(1);

    const staleMessageId = MessageId.make("stale-sender-message");
    const refused = yield* send(agentSession.token, staleMessageId, targetThreadId);
    expect(refused.status).toBe(500);
    expect(
      (yield* projections.getThreadProjection(targetThreadId)).messages.some(
        ({ id }) => id === staleMessageId,
      ),
    ).toBe(false);
  }),
);
