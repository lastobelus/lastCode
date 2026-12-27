import { expect, it, vi } from "@effect/vitest";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { ChatAttachmentId } from "@t3tools/contracts/chatAttachment";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProviderSessionId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ComposerContextId, OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import {
  LastCodeOpenDocketAskId,
  OPEN_DOCKET_RPC_METHODS,
  type LastCodeOpenDocketAgentInput,
  type OpenDocketPeerRequestsResult,
} from "@t3tools/contracts/lastcodeOpenDocket";
import {
  OrchestrationV2ConversationMessageJson,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { RpcScopeAuthorization } from "@t3tools/contracts/rpc";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import { resolveUserMessagePresentation } from "@t3tools/shared/userMessage";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import * as RpcTest from "effect/rpc/RpcTest";
import * as RpcAuthorization from "../auth/RpcAuthorization.ts";
import { ServerEnvironmentIdentity } from "../environment/ServerEnvironment.ts";
import { advertisedJsonSchema } from "../mcp/advertisedJsonSchema.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as Toolkit from "../mcp/toolkits/openDocket/OpenDocketToolkit.ts";
import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as Receipts from "../persistence/OrchestrationCommandReceipts.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { ServerActivation } from "../serverActivation.ts";
import * as OpenDocket from "./OpenDocket.ts";
import * as Detector from "./OpenDocketDetector.ts";
import { OpenDocketRequests, makeReadRequestStatus, requestStatus } from "./OpenDocketRequests.ts";
import * as ModelContext from "./OpenDocketModelContext.ts";
import { closingItems } from "./OpenDocketReportText.ts";
import { makeStore } from "./OpenDocketStore.ts";
import * as Rpc from "./OpenDocketRpc.ts";

const threadId = ThreadId.make("thread:asks");
const childId = ThreadId.make("thread:schedule-research");
const peerEnvironmentId = EnvironmentId.make("environment:peer");
const peerThreadId = ThreadId.make("thread:preview");
const runId = RunId.make("run:mcp-test");
const providerInstanceId = ProviderInstanceId.make("codex");
const shell = liveThreadShell(threadId);
const createdAt = DateTime.makeUnsafe("2026-01-01T12:00:00.000Z");
const run: OrchestrationV2Run = {
  id: runId,
  threadId,
  ordinal: 1,
  providerInstanceId,
  modelSelection: shell.modelSelection,
  providerThreadId: null,
  userMessageId: MessageId.make("message:trigger"),
  rootNodeId: null,
  activeAttemptId: null,
  status: "completed",
  requestedAt: createdAt,
  startedAt: createdAt,
  completedAt: createdAt,
  checkpointId: null,
  contextHandoffId: null,
};
const caller = { threadId, providerInstanceId, providerSessionId: "session:asks" };
const invocation: McpInvocationContext.McpInvocationScope = {
  thread: caller,
  client: undefined,
  environmentId: EnvironmentId.make("environment:asks"),
  requestNamespace: "provider:asks",
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
};
const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "mcp-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});
const baseInput = {
  action: "open",
  title: "Pick a launch date",
  detail: "Choose Tuesday or Thursday.",
  state: "ready",
} satisfies LastCodeOpenDocketAgentInput;

function message(
  overrides: Partial<OrchestrationV2ConversationMessage>,
): OrchestrationV2ConversationMessage {
  return {
    id: run.userMessageId,
    role: "user",
    createdBy: "user",
    creationSource: "web",
    text: "Get the launch ready.",
    threadId,
    runId,
    nodeId: null,
    attachments: [],
    streaming: false,
    createdAt,
    updatedAt: createdAt,
    ...overrides,
  };
}

const decodeMessageContext = Schema.decodeUnknownSync(OrchestrationMessageContext);
const asMessageJson = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2ConversationMessageJson),
);
const writeMessage = Effect.fnUntraced(function* (entry: OrchestrationV2ConversationMessage) {
  const sql = yield* SqlClient.SqlClient;
  const payload = yield* asMessageJson(entry);
  const time = DateTime.formatIso(entry.createdAt);
  yield* sql`INSERT INTO orchestration_v2_projection_messages
    (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
    VALUES (${entry.id}, ${entry.threadId}, ${entry.runId}, ${entry.role},
      ${Number(entry.streaming)}, ${time}, ${time}, ${payload})`;
});

type Send = ThreadManagement.ThreadManagementService["Service"]["sendToThread"];
type SendResult = Effect.Success<ReturnType<Send>>;

const settledReportItem = (
  entry: OrchestrationV2ConversationMessage,
): Extract<OrchestrationV2TurnItem, { type: "assistant_message" }> => ({
  id: TurnItemId.make(`item:${entry.id}`),
  type: "assistant_message",
  phase: "final_answer",
  threadId: entry.threadId,
  runId: entry.runId,
  messageId: entry.id,
  text: entry.text,
  streaming: false,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  status: "completed",
  title: null,
  startedAt: entry.createdAt,
  completedAt: entry.updatedAt,
  updatedAt: entry.updatedAt,
});

const fixture = (
  mode?: "unknown" | "rejected" | "queued" | "reject-on-retry" | "reject-undo",
  options?: {
    readonly activeFinal?: true;
    readonly commentaryOnly?: true;
    readonly rolledBack?: true;
    readonly childQuestion?: true;
    readonly readRequests?: OpenDocketRequests["Service"]["read"];
    readonly sourceArchived?: () => boolean;
    readonly peerMessage?: "independent" | "owned" | "released";
    readonly ordinaryChild?: "owned" | "promoted";
    readonly events?: PubSub.PubSub<OrchestrationV2StoredEvent>;
  },
) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      const calls: Parameters<Send>[0][] = [];
      const delivered = new Map<CommandId, SendResult>();
      const sent: Send = (input) =>
        Effect.gen(function* () {
          calls.push(input);
          const replay = delivered.get(input.commandId);
          if (replay !== undefined) return replay;
          const lost = new ThreadManagement.ThreadManagementNoSteerableRunError({ threadId });
          if (mode === "reject-on-retry" && calls.length === 1) return yield* lost;
          if (
            (mode === "rejected" && calls.length === 1) ||
            (mode === "reject-on-retry" && calls.length === 2) ||
            (mode === "reject-undo" && calls.length === 2)
          ) {
            yield* receipts
              .upsert({
                commandId: input.commandId,
                threadId,
                commandType: "message.dispatch",
                acceptedAt: createdAt,
                resultSequence: 1,
                status: "rejected",
                error: "Rejected",
              })
              .pipe(Effect.orDie);
            return yield* lost;
          }
          const result: SendResult = {
            delivery: mode === "queued" || input.mode === "queue" ? "queued" : "steered",
            run,
            message: message({
              id: input.messageId,
              text: input.text,
              createdBy: "system",
              creationSource: "server",
            }),
            turnItem: null,
            dispatch: { sequence: 1, storedEvents: [] },
          };
          delivered.set(input.commandId, result);
          if (mode === "unknown" && delivered.size === 1) return yield* lost;
          return result;
        });

      const final = message({
        id: MessageId.make("message:response"),
        role: "assistant",
        createdBy: "agent",
        creationSource: "provider",
        text: "Which day works?",
      });
      const trigger = options?.activeFinal
        ? message({
            text: "",
            attachments: [
              {
                type: "file",
                id: ChatAttachmentId.make("attachment-report"),
                name: "schedule.txt",
                mimeType: "text/plain",
                sizeBytes: 30,
              },
            ],
          })
        : options?.childQuestion
          ? message({
              text: "Can we rehearse on Tuesday?",
              createdBy: "agent",
              creationSource: "server",
              notification: {
                source: {
                  kind: "delegated_task",
                  taskIds: [NodeId.make("task:rehearsal")],
                  childThreadId: childId,
                },
                outcome: "updated",
                summary: "Scheduling research has a question",
              },
            })
          : options?.peerMessage
            ? message({
                linkedSender: {
                  environmentId: peerEnvironmentId,
                  threadId: peerThreadId,
                  title: "Preview report",
                },
                text: "The documentation preview finished.",
                createdBy: "agent",
                creationSource: "mcp",
              })
            : options?.ordinaryChild
              ? message({ createdBy: "agent", creationSource: "mcp", senderThreadId: childId })
              : message({});
      const messages = [trigger, final];
      if (options?.activeFinal === true) {
        messages.push(
          message({
            ...final,
            id: MessageId.make("message:later-progress"),
            text: "Still updating the board.",
          }),
        );
      }
      const currentRun = options?.rolledBack
        ? { ...run, status: "rolled_back" as const }
        : options?.activeFinal
          ? { ...run, status: "running" as const, completedAt: null }
          : run;
      const remoteTaskId = NodeId.make("task:preview");
      const remoteTask: OrchestrationV2Subagent = {
        id: remoteTaskId,
        threadId,
        runId,
        parentNodeId: NodeId.make("node:preview-owner"),
        origin: "app_owned",
        createdBy: "agent",
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId,
        providerThreadId: null,
        childThreadId: null,
        remoteChild: {
          environmentId: peerEnvironmentId,
          threadId: peerThreadId,
          label: "Preview environment",
          delegation: {
            parentEnvironmentId: invocation.environmentId,
            parentThreadId: threadId,
            sourceTaskId: remoteTaskId,
            delegationId: "preview-task",
          },
        },
        nativeTaskRef: null,
        prompt: "Preview the documentation.",
        title: "Preview report",
        model: null,
        ownershipReleased: options?.peerMessage === "released",
        status: "completed",
        result: "The documentation preview finished.",
        startedAt: createdAt,
        completedAt: createdAt,
        updatedAt: createdAt,
      };
      const threads = Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: (id) =>
          Effect.succeed(
            id === childId
              ? {
                  ...liveThreadShell(childId),
                  title: "Scheduling research",
                  lineage: {
                    ...liveThreadShell(childId).lineage,
                    parentThreadId: threadId,
                    relationshipToParent: "subagent",
                    ...(options?.ordinaryChild === "promoted" ? { independent: true } : {}),
                  },
                }
              : options?.sourceArchived?.() === true
                ? { ...shell, archivedAt: createdAt }
                : shell,
          ),
        getThreadRecords: <K extends ProjectionStore.ProjectionRecordField>(
          _threadId: ThreadId,
          _fields: ReadonlyArray<K>,
          filter?: ProjectionStore.ProjectionRecordFilter,
        ) =>
          Effect.succeed({
            ...idleThreadProjection(shell),
            runs: filter?.runStatuses === undefined ? [currentRun] : [],
            subagents:
              options?.peerMessage === "owned" || options?.peerMessage === "released"
                ? [remoteTask]
                : [],
            turnItems: options?.activeFinal
              ? [settledReportItem(final)]
              : options?.commentaryOnly
                ? [{ ...settledReportItem(final), phase: "commentary" }]
                : [],
            messages: messages.filter(
              (entry) =>
                (filter?.messageRoles === undefined || filter.messageRoles.includes(entry.role)) &&
                (filter?.messageIds === undefined || filter.messageIds.includes(entry.id)),
            ),
          }),
        sendToThread: sent,
      });
      const recorder = Layer.succeed(DeliveryLog, { calls, delivered });
      return Layer.mergeAll(
        recorder,
        threads,
        Layer.succeed(OpenDocketRequests, {
          environmentId: invocation.environmentId,
          read: options?.readRequests ?? (() => Effect.succeed(null)),
        }),
      );
    }),
  );

class DeliveryLog extends Context.Service<
  DeliveryLog,
  {
    readonly calls: ReadonlyArray<Parameters<Send>[0]>;
    readonly delivered: ReadonlyMap<CommandId, SendResult>;
  }
>()("t3/openDocket/OpenDocket.test/DeliveryLog") {}

const rpcGroup = Rpc.group;
const layerMcp = McpHttpServer.toolkitRegistration(Toolkit.toolkit, Toolkit.layer).pipe(
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
);
const layerFixture = (...args: Parameters<typeof fixture>) =>
  Layer.mergeAll(
    Rpc.group.toLayer(Rpc.handlers),
    layerMcp,
    ModelContext.layer.pipe(Layer.provide(McpAppModelContext.layer)),
  ).pipe(
    Layer.provideMerge(OpenDocket.layer),
    Layer.provideMerge(fixture(...args)),
    Layer.provideMerge(CommandReceiptStore.layerFromApplicationReceipts),
    Layer.provideMerge(Receipts.layer),
    Layer.provide(
      Layer.merge(
        Layer.mock(EventSink.EventSinkV2)({
          latestSequence: () => Effect.succeed(0),
          stream: (input) => {
            const events = args[1]?.events;
            return events === undefined
              ? Stream.empty
              : Stream.fromPubSub(events).pipe(
                  Stream.filter(
                    ({ event }) =>
                      (input?.threadId === undefined || event.threadId === input.threadId) &&
                      (input?.eventType === undefined || event.type === input.eventType),
                  ),
                );
          },
        }),
        Layer.mock(PeerForwarding.PeerForwarding)({}),
      ),
    ),
    Layer.provideMerge(Sqlite.layerMemory),
    Layer.provide(NodeCrypto.layer),
    Layer.provide(
      Layer.succeed(ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(invocation.environmentId),
      }),
    ),
  );

const openAsk = Effect.fnUntraced(function* (
  overrides: Partial<LastCodeOpenDocketAgentInput> = {},
) {
  const docket = yield* OpenDocket.OpenDocket;
  const result = yield* docket.open(caller, { ...baseInput, ...overrides });
  const id = result.asks.at(-1)?.id;
  if (id === undefined) return yield* Effect.die("No open ask");
  return id;
});

it.effect("caller-only MCP open and resolve reach the subscribed RPC client and History", () =>
  Effect.gen(function* () {
    expect(advertisedJsonSchema(Toolkit.toolkit.tools.t3_ask)).toMatchObject({
      properties: {
        asStated: {
          description:
            "Your report's sentence for this ask, verbatim, so T3 Code does not draft a duplicate from it.",
        },
      },
    });
    const rpc = yield* RpcTest.makeClient(rpcGroup).pipe(
      Effect.provide(RpcAuthorization.layer([AuthOrchestrationReadScope])),
    );
    const mcp = yield* McpServer.McpServer;
    const initial = yield* Deferred.make<void>();
    const opened = yield* Deferred.make<LastCodeOpenDocketAskId>();
    const updates = yield* rpc[OPEN_DOCKET_RPC_METHODS.subscribe]({ threadId }).pipe(
      Stream.tap((listing) => {
        const first = listing.asks[0];
        return first === undefined
          ? Deferred.succeed(initial, undefined)
          : Deferred.succeed(opened, first.id);
      }),
      Stream.take(3),
      Stream.runCollect,
      Effect.forkScoped,
    );
    yield* Deferred.await(initial);
    const call = (input: LastCodeOpenDocketAgentInput) =>
      mcp
        .callTool({ name: "t3_ask", arguments: input })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    expect(
      (yield* call({ ...baseInput, state: "waiting", waitsOn: "The staging check passes." }))
        .isError,
    ).not.toBe(true);
    const id = yield* Deferred.await(opened);
    expect(yield* rpc[OPEN_DOCKET_RPC_METHODS.origin]({ askId: id })).toMatchObject({
      waitsOn: "The staging check passes.",
    });
    expect((yield* call({ action: "resolve", askId: id, outcome: "answered" })).isError).not.toBe(
      true,
    );
    expect(yield* Fiber.join(updates)).toMatchObject([
      { asks: [], closedCount: 0, supportsAskReplies: true, supportsAskQuestions: true },
      { asks: [{ title: baseInput.title, state: "waiting", version: 1 }], closedCount: 0 },
      { asks: [], closedCount: 1 },
    ]);
    expect(yield* rpc[OPEN_DOCKET_RPC_METHODS.history]({ threadId })).toMatchObject([
      { id, state: "resolved", notificationFailed: false },
    ]);
  }).pipe(Effect.provide(layerFixture())),
);

it.effect(
  "records changes, checks version conflicts, and derives origin by the admitted caller's run",
  () =>
    Effect.gen(function* () {
      const docket = yield* OpenDocket.OpenDocket;
      const id = yield* openAsk({ state: "waiting", waitsOn: "The staging check passes." });
      expect(yield* docket.origin(id)).toMatchObject({
        askVersion: 1,
        waitsOn: "The staging check passes.",
      });
      yield* docket.update(caller, {
        action: "update",
        askId: id,
        state: "ready",
        note: "The build passed.",
      });
      const old = yield* docket
        .act({ askId: id, action: "done", expectedVersion: 1 })
        .pipe(Effect.flip);
      expect(old.current).toMatchObject({ state: "ready", version: 2 });
      const invalid = yield* docket
        .update(caller, {
          action: "update",
          askId: id,
          waitsOn: "Wrong state",
        })
        .pipe(Effect.flip);
      expect(invalid.message).toContain('requires state "waiting"');
      const done = yield* docket.act({ askId: id, action: "done", expectedVersion: 2 });
      expect(done.notification).toBeNull();
      const undo = yield* docket.act({ askId: id, action: "undo", expectedVersion: 3 });
      expect(undo.ask).toMatchObject({ state: "ready", version: 4 });
      yield* docket.resolve(caller, { action: "resolve", askId: id, outcome: "answered" });
      expect(yield* docket.listClosed(threadId)).toMatchObject([
        { id, state: "resolved", version: 5 },
      ]);
      expect(yield* docket.origin(id)).toMatchObject({
        runId,
        askVersion: 5,
        waitsOn: null,
        trigger: { id: run.userMessageId, text: "Get the launch ready." },
        response: { text: "Which day works?" },
        changes: [
          { kind: "opened", version: 1, previousState: null },
          { kind: "ready", version: 2, previousState: "waiting", note: "The build passed." },
          { kind: "done", version: 3, previousState: "ready" },
          { kind: "undone", version: 4, previousState: "done" },
          { kind: "resolved", version: 5, previousState: "ready" },
        ],
      });
      expect(
        (yield* docket.act({ askId: id, action: "undo", expectedVersion: 5 }).pipe(Effect.flip))
          .message,
      ).toContain("resolved");
      const log = yield* DeliveryLog;
      expect(log.calls).toHaveLength(0);
    }).pipe(Effect.provide(layerFixture())),
);

it.effect("limits open and undone asks to twelve", () =>
  Effect.gen(function* () {
    const docket = yield* OpenDocket.OpenDocket;
    const closed = yield* openAsk();
    yield* docket.act({ askId: closed, action: "dismiss", expectedVersion: 1 });
    for (let i = 0; i < 12; i++) yield* openAsk({ title: `Ask ${i}` });
    const error = yield* docket.open(caller, baseInput).pipe(Effect.flip);
    expect(error.message).toContain("12 open asks");
    expect(
      (yield* docket.act({ askId: closed, action: "undo", expectedVersion: 2 }).pipe(Effect.flip))
        .message,
    ).toContain("12 open asks");
    expect(yield* docket.listClosed(threadId)).toMatchObject([
      { id: closed, state: "dismissed", version: 2 },
    ]);
  }).pipe(Effect.provide(layerFixture())),
);

it.effect("deduplicates blocking Done and Undo and queues correction after queued Done", () =>
  Effect.gen(function* () {
    const docket = yield* OpenDocket.OpenDocket;
    const id = yield* openAsk({ blocking: true });
    const log = yield* DeliveryLog;
    const done = { askId: id, action: "done" as const, expectedVersion: 1 };
    const undo = { askId: id, action: "undo" as const, expectedVersion: 2 };
    expect((yield* docket.act(done)).notification).toBe("sent");
    yield* docket.act(done);
    expect((yield* docket.act(undo)).notification).toBe("sent");
    yield* docket.act(undo);
    expect(log.calls.map(({ mode, text }) => ({ mode, text }))).toEqual([
      {
        mode: "auto",
        text: `[T3 Code: the owner marked blocking ask ${id} "Pick a launch date" done in the open-asks strip. (change 2)]`,
      },
      {
        mode: "queue",
        text: `[T3 Code: the owner undid Done on ask ${id} "Pick a launch date". It is open and blocking again. (change 3)]`,
      },
    ]);
    expect(
      log.calls.every(
        ({ createdBy, creationSource }) => createdBy === "system" && creationSource === "server",
      ),
    ).toBe(true);
    for (const { messageId, ...call } of log.calls) {
      expect(
        resolveUserMessagePresentation({ ...call, id: messageId, role: "user" }).attribution,
      ).toBe("t3code");
    }
    yield* docket.act({ askId: id, action: "done", expectedVersion: 3 });
    expect((yield* docket.act(done).pipe(Effect.flip)).current?.version).toBe(4);
  }).pipe(Effect.provide(layerFixture("queued"))),
);

it.effect.each(["repeat", "undo"] as const)(
  "reuses owed Done ids after unknown delivery on %s",
  (next) =>
    Effect.gen(function* () {
      const docket = yield* OpenDocket.OpenDocket;
      const id = yield* openAsk({ blocking: true });
      const done = { askId: id, action: "done" as const, expectedVersion: 1 };
      const undo = { askId: id, action: "undo" as const, expectedVersion: 2 };
      expect((yield* docket.act(done)).notification).toBe("owed");
      expect((yield* docket.act(next === "repeat" ? done : undo)).notification).toBe("sent");
      const log = yield* DeliveryLog;
      expect(log.calls[1]?.commandId).toBe(log.calls[0]?.commandId);
      expect(log.calls[1]?.messageId).toBe(log.calls[0]?.messageId);
      expect(log.delivered.size).toBe(next === "repeat" ? 1 : 2);
      if (next === "undo")
        expect(log.calls[2]?.text).toContain("It is open and blocking again. (change 3)");
    }).pipe(Effect.provide(layerFixture("unknown"))),
);

it.effect("reads an orchestrator rejection receipt before deciding not to retry or correct", () =>
  Effect.gen(function* () {
    const docket = yield* OpenDocket.OpenDocket;
    const id = yield* openAsk({ blocking: true });
    const done = { askId: id, action: "done" as const, expectedVersion: 1 };
    expect((yield* docket.act(done)).notification).toBe("not-delivered");
    expect((yield* docket.act(done)).notification).toBe("not-delivered");
    expect(
      (yield* docket.act({ askId: id, action: "undo", expectedVersion: 2 })).notification,
    ).toBeNull();
    const log = yield* DeliveryLog;
    expect(log.calls).toHaveLength(1);
  }).pipe(Effect.provide(layerFixture("rejected"))),
);

it.effect(
  "shows a rejected Done through a suppressed correction and silent edit until delivery succeeds",
  () =>
    Effect.gen(function* () {
      const docket = yield* OpenDocket.OpenDocket;
      const id = yield* openAsk({ blocking: true });
      const done = { askId: id, action: "done" as const, expectedVersion: 1 };
      expect((yield* docket.act(done)).notification).toBe("owed");
      expect(yield* docket.listClosed(threadId)).toMatchObject([{ notificationFailed: false }]);
      expect(
        (yield* docket.act({ askId: id, action: "undo", expectedVersion: 2 })).notification,
      ).toBeNull();
      expect(yield* docket.listOpen(threadId)).toMatchObject({
        asks: [{ id, state: "ready", notificationFailed: true }],
        hasUndeliveredNotice: true,
      });
      expect((yield* docket.origin(id)).changes.slice(1)).toMatchObject([
        { kind: "done", notification: "not-delivered" },
        { kind: "undone", notification: null },
      ]);
      const log = yield* DeliveryLog;
      expect(log.calls.map(({ commandId }) => commandId)).toEqual([
        `open-docket:${id}:2`,
        `open-docket:${id}:2`,
      ]);
      yield* docket.update(caller, { action: "update", askId: id, detail: "Pick any weekday." });
      expect(yield* docket.listOpen(threadId)).toMatchObject({
        asks: [{ id, version: 4, notificationFailed: true }],
        hasUndeliveredNotice: true,
      });
      expect(
        (yield* docket.act({ askId: id, action: "done", expectedVersion: 4 })).notification,
      ).toBe("sent");
      expect(yield* docket.listClosed(threadId)).toMatchObject([
        { id, state: "done", notificationFailed: false },
      ]);
      expect((yield* docket.listOpen(threadId)).hasUndeliveredNotice).toBe(false);
      expect((yield* docket.origin(id)).changes[1]?.notification).toBe("not-delivered");
    }).pipe(
      Effect.provide(
        layerFixture("reject-on-retry").pipe(
          Layer.provide(Layer.succeed(ServerActivation, Effect.never)),
        ),
      ),
    ),
);

it.effect("shows a rejected Undo correction on the reopened ask", () =>
  Effect.gen(function* () {
    const docket = yield* OpenDocket.OpenDocket;
    const id = yield* openAsk({ blocking: true });
    yield* docket.act({ askId: id, action: "done", expectedVersion: 1 });
    expect(
      (yield* docket.act({ askId: id, action: "undo", expectedVersion: 2 })).notification,
    ).toBe("not-delivered");
    expect(yield* docket.listOpen(threadId)).toMatchObject({
      asks: [{ id, state: "ready", notificationFailed: true }],
      hasUndeliveredNotice: true,
    });
  }).pipe(Effect.provide(layerFixture("reject-undo"))),
);

it.effect.each(["first", "repeated"] as const)(
  "publishes the %s rejection when retrying an owed notification on startup",
  (attempt) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      expect(yield* sql`PRAGMA foreign_keys`).toEqual([{ foreign_keys: 1 }]);
      const activate = yield* Deferred.make<void>();
      const id = LastCodeOpenDocketAskId.make("startup-done");
      const time = DateTime.formatIso(createdAt);
      const version = attempt === "first" ? 2 : 4;
      yield* sql`
      INSERT INTO lastcode_open_docket_asks
        (id, thread_id, run_id, state, version, title, detail, blocking, source, created_at, updated_at)
      VALUES (${id}, ${threadId}, ${runId}, 'done', ${version}, 'Approve timing', 'Choose a date.',
        1, 'agent', ${time}, ${time})
    `;
      const messageId = `open-docket:${id}:${version}`;
      if (attempt === "repeated") {
        yield* sql`
          INSERT INTO lastcode_open_docket_changes
            (ask_id, version, actor, kind, previous_state, created_at, notification)
          VALUES (${id}, 2, 'owner', 'done', 'ready', ${time}, 'not-delivered')
        `;
      }
      yield* sql`
      INSERT INTO lastcode_open_docket_changes
        (ask_id, version, actor, kind, previous_state, message_id, created_at,
         notification, notification_text)
      VALUES (${id}, ${version}, 'owner', 'done', 'ready', ${messageId}, ${time},
        'owed', 'The owner marked this ask done.')
    `;

      yield* Effect.gen(function* () {
        const docket = yield* OpenDocket.OpenDocket;
        const log = yield* DeliveryLog;
        const prior = yield* docket.listOpen(threadId);
        expect(prior).toMatchObject({
          asks: [],
          closedCount: 1,
          hasUndeliveredNotice: attempt === "repeated",
        });
        expect(log.calls).toHaveLength(0);
        const waiting = yield* Deferred.make<void>();
        const observed = yield* docket.subscribe(threadId).pipe(
          Stream.tap(() => Deferred.succeed(waiting, undefined)),
          Stream.filter((listing) => listing.historyRevision !== prior.historyRevision),
          Stream.runHead,
          Effect.forkScoped,
        );
        yield* Deferred.await(waiting);
        yield* Deferred.succeed(activate, undefined);
        const updated = Option.getOrThrow(yield* Fiber.join(observed));
        expect(updated).toMatchObject({ asks: [], closedCount: 1, hasUndeliveredNotice: true });
        expect(updated.revision).toBe(prior.revision);
        expect(log.calls.map((entry) => entry.messageId)).toEqual([messageId]);
        expect(yield* docket.listClosed(threadId)).toMatchObject([
          { id, state: "done", notificationFailed: true },
        ]);
      }).pipe(
        Effect.provide(
          OpenDocket.layer.pipe(
            Layer.provideMerge(fixture("rejected")),
            Layer.provide(Layer.succeed(ServerActivation, Deferred.await(activate))),
          ),
        ),
      );
    }).pipe(
      Effect.provide(
        CommandReceiptStore.layerFromApplicationReceipts.pipe(
          Layer.provideMerge(Receipts.layer),
          Layer.provideMerge(Sqlite.layerMemory),
          Layer.provideMerge(NodeCrypto.layer),
          Layer.provideMerge(
            Layer.mock(EventSink.EventSinkV2)({
              latestSequence: () => Effect.succeed(0),
              stream: () => Stream.empty,
            }),
          ),
        ),
      ),
    ),
);

it.effect("shows the settled final answer while its run is active and identifies the sender", () =>
  Effect.gen(function* () {
    const docket = yield* OpenDocket.OpenDocket;
    const id = yield* openAsk();
    expect(yield* docket.origin(id)).toMatchObject({
      trigger: {
        sender: "owner",
        senderTitle: null,
        text: "",
        attachments: [{ id: "attachment-report", name: "schedule.txt" }],
        canJumpToMessage: true,
      },
      response: { text: "Which day works?" },
      missingResponse: false,
    });
  }).pipe(Effect.provide(layerFixture(undefined, { activeFinal: true }))),
);

it.effect("attributes a delegated question to the child named by the notification", () =>
  Effect.gen(function* () {
    const docket = yield* OpenDocket.OpenDocket;
    const id = yield* openAsk();
    expect((yield* docket.origin(id)).trigger).toMatchObject({
      sender: "child-callback",
      senderTitle: "Scheduling research",
      isChildThread: true,
      canJumpToMessage: false,
    });
  }).pipe(Effect.provide(layerFixture(undefined, { childQuestion: true }))),
);

it.effect.each(["independent", "owned", "released"] as const)(
  "uses current ownership for a linked %s sender",
  (peerMessage) =>
    Effect.gen(function* () {
      const docket = yield* OpenDocket.OpenDocket;
      const id = yield* openAsk();
      const { trigger } = yield* docket.origin(id);
      expect(trigger?.senderTitle).toBe("Preview report");
      expect(trigger?.isChildThread).toBe(peerMessage === "owned");
    }).pipe(Effect.provide(layerFixture(undefined, { peerMessage }))),
);

it.effect.each(["owned", "promoted"] as const)(
  "uses current ownership for ordinary %s senders",
  (ordinaryChild) =>
    Effect.gen(function* () {
      const docket = yield* OpenDocket.OpenDocket;
      const id = yield* openAsk();
      expect((yield* docket.origin(id)).trigger?.isChildThread).toBe(ordinaryChild === "owned");
    }).pipe(Effect.provide(layerFixture(undefined, { ordinaryChild }))),
);

it.each([
  {
    name: "a reply from an older payload",
    question: undefined,
    introduction: "The owner is replying to this ask as they saw it",
    instruction: "Then update or resolve the ask as their reply requires.",
  },
  {
    name: "a question with the full 4,000-character detail",
    question: { detail: "Choose between Thursday and Friday.\n".padEnd(3_999, "x") + " " },
    introduction: "The owner has a question about an ask from the parent thread",
    instruction:
      "Answer the question here. Don't update or resolve the ask. The owner will reply to it in the parent thread.",
  },
  {
    name: "a title-only question",
    question: {},
    introduction: "The owner has a question about an ask from the parent thread",
    instruction:
      "Answer the question here. Don't update or resolve the ask. The owner will reply to it in the parent thread.",
  },
  {
    name: "a question about a closed ask with newer displayed details",
    question: { detail: "Friday is available.", detailVersion: 4 },
    introduction: "The owner has a question about an ask from the parent thread",
    instruction:
      "Answer the question here. Don't update or resolve the ask. The owner will reply to it in the parent thread.",
  },
])(
  "projects $name with the ask version and the matching instruction",
  ({ question, introduction, instruction }) => {
    const label = "Choose a launch date?";
    const ask = {
      askId: "launch-date",
      askVersion: 2,
      environmentId: invocation.environmentId,
      threadId,
    };
    const context = decodeMessageContext({
      version: 1,
      records: [
        {
          kind: "response",
          version: 1,
          contextId: ComposerContextId.make("reply-to-ask"),
          label,
          ask: question === undefined ? ask : { ...ask, question },
        },
      ],
    });
    const prompt = projectComposerContextForProvider({
      text: "[Choose a launch date?](t3-context://v1/response/reply-to-ask) Is Friday an option?",
      records: context.records,
    });
    expect(prompt).toContain(
      `${introduction}: ${JSON.stringify({ ...ask, title: label, detail: question?.detail, detailVersion: question?.detailVersion })}.`,
    );
    expect(prompt).toContain(instruction);
    expect(prompt).toContain("Is Friday an option?");
  },
);

it.effect("keeps replies pending by ask version after the chat history moves on", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const docket = yield* OpenDocket.OpenDocket;
    const store = makeStore(sql);
    const id = yield* openAsk({ requestThreadId: childId });
    const replyRunId = RunId.make("run:ask-reply");
    const time = DateTime.formatIso(createdAt);
    yield* sql`
      INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
      VALUES (${replyRunId}, ${threadId}, 2, 'codex', 'queued', ${time}, '{"startedAt":null}')
    `;
    const writeReply = (environmentId: EnvironmentId, question = false) =>
      writeMessage(
        message({
          id: MessageId.make(`${question ? "question" : "reply"}:${environmentId}`),
          runId: replyRunId,
          context: decodeMessageContext({
            version: 1,
            records: [
              {
                kind: "response",
                version: 1,
                contextId: ComposerContextId.make("reply-to-ask"),
                label: baseInput.title,
                ask: {
                  askId: id,
                  askVersion: 1,
                  environmentId,
                  threadId,
                  ...(question ? { question: {} } : {}),
                },
              },
            ],
          }),
        }),
      );
    const expectPending = (replyPending: boolean, version = 1) =>
      Effect.gen(function* () {
        expect((yield* docket.listOpen(threadId)).asks).toMatchObject([
          { id, version, replyPending },
        ]);
      });

    yield* writeReply(peerEnvironmentId);
    yield* writeReply(invocation.environmentId, true);
    yield* expectPending(false);
    yield* writeReply(invocation.environmentId);
    yield* expectPending(true);

    const ask = yield* store.get(id);
    if (ask?.requestLink == null) return yield* Effect.die("Expected a linked ask");
    yield* store.updateLink(
      ask,
      { ...ask.requestLink, threadTitle: "Approval review" },
      DateTime.formatIso(DateTime.add(createdAt, { seconds: 1 })),
    );
    yield* expectPending(true);

    yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'cancelled' WHERE run_id = ${replyRunId}`;
    yield* expectPending(false);
    yield* sql`UPDATE orchestration_v2_projection_runs
      SET payload_json = json_object('startedAt', ${time}) WHERE run_id = ${replyRunId}`;
    yield* expectPending(true);

    yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'rolled_back' WHERE run_id = ${replyRunId}`;
    yield* expectPending(false);

    yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed' WHERE run_id = ${replyRunId}`;
    yield* docket.update(caller, { action: "update", askId: id, note: "The reply was read." });
    yield* expectPending(false, 2);
  }).pipe(Effect.provide(layerFixture())),
);

it.effect.each(["commentaryOnly", "rolledBack"] as const)(
  "does not show a response for %s",
  (reason) =>
    Effect.gen(function* () {
      const docket = yield* OpenDocket.OpenDocket;
      const id = yield* openAsk();
      const origin = yield* docket.origin(id);
      expect(origin).toMatchObject({ response: null, missingResponse: true });
      expect(origin.missingTrigger).toBe(reason === "rolledBack");
    }).pipe(Effect.provide(layerFixture(undefined, { [reason]: true }))),
);

it.each([
  ["heading", "# Progress\n- Checked logs.\n## Decisions\n- Choose a date.", ["Choose a date."]],
  ["bold line", "- Checked logs.\n**Decisions**\n1. Choose a date.", ["Choose a date."]],
  [
    "inline lead-in",
    "- Checked logs.\n**Decisions:** One remains.\n1. Choose a date.",
    ["Choose a date."],
  ],
  ["no section", "Progress is up to date.\n- Checked logs.", []],
  ["multiple bold spans", "**Build** then **test**\n- Checked logs.", []],
  [
    "nested bullets and lead-ins",
    "## Decisions\n- Pick a time\n  **Note:** mornings work\n  - Tuesday\n- Choose a room",
    ["Pick a time **Note:** mornings work - Tuesday", "Choose a room"],
  ],
  [
    "continued item",
    "## Decisions\n1. Choose a date\n   for the rehearsal.\n   - Use business hours.\n2. Review the copy.",
    ["Choose a date for the rehearsal. - Use business hours.", "Review the copy."],
  ],
  [
    "loose nested list with bold lead-in and fenced block",
    "## Decisions\n1. Pick a window\n\n   **Note:** mornings work\n\n   ```md\n   - Ignore this.\n   ```\n\n   - Tuesday\n2. Choose a room",
    ["Pick a window **Note:** mornings work - Tuesday", "Choose a room"],
  ],
  [
    "code fences",
    "## Decisions\n~~~md\n# Example heading\n- Ignore this.\n~~~\n- Choose a date.",
    ["Choose a date."],
  ],
  [
    "inline backticks and nested fence marker",
    "```ready``` text\n## Decisions\n- Choose a date.\n```md\n```ts\n## Example\n- Ignore it.\n```",
    ["Choose a date."],
  ],
] as const)("parses a closing section with %s", (_shape, report, expected) => {
  expect(closingItems(report)).toEqual(expected);
});

it.effect.each([
  "final",
  "commentary",
  "owner queued for this run",
  "owner queued for a later run",
] as const)("detector selects the report and respects queued owner inputs: %s", (scenario) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const docket = yield* OpenDocket.OpenDocket;
    const detect = yield* Detector.make;
    for (const ordinal of [1, 2]) {
      const id = RunId.make(`run:child-report:${ordinal}`);
      const time = DateTime.add(createdAt, { minutes: ordinal });
      const at = DateTime.formatIso(time);
      yield* sql`INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
          VALUES (${id}, ${threadId}, ${ordinal}, 'codex', 'completed', ${at}, ${at}, '{}')`;
      const final = message({
        id: MessageId.make(`message:final:${ordinal}`),
        role: "assistant",
        createdBy: "agent",
        creationSource: "provider",
        runId: id,
        createdAt: time,
        updatedAt: time,
        text: "**Decisions:** One choice remains.\n1. Pick a backup window.",
      });
      yield* writeMessage(final);
      const item = {
        ...settledReportItem(final),
        phase: scenario === "commentary" ? "commentary" : "final_answer",
      };
      yield* sql`INSERT INTO orchestration_v2_projection_turn_items
          (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
          VALUES (${item.id}, ${threadId}, ${id}, ${item.ordinal}, ${item.type}, ${item.status},
            ${at}, ${JSON.stringify(item)})`;
      const later = DateTime.add(time, { seconds: 5 });
      if (scenario !== "commentary") {
        yield* writeMessage({
          ...final,
          id: MessageId.make(`message:progress:${ordinal}`),
          createdAt: later,
          updatedAt: later,
          text: "## Progress\n- Backup test passed.",
        });
      }
      if (ordinal === 2 && scenario.startsWith("owner queued")) {
        const dueThisRun = scenario === "owner queued for this run";
        const queuedRunId = dueThisRun ? id : RunId.make("run:later");
        if (!dueThisRun) {
          yield* sql`INSERT INTO orchestration_v2_projection_runs
              (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
              VALUES (${queuedRunId}, ${threadId}, 3, 'codex', 'queued', ${at}, '{}')`;
        }
        const queuedAt = DateTime.subtract(time, { seconds: dueThisRun ? 90 : 15 });
        yield* writeMessage(
          message({
            id: MessageId.make("message:queued-owner"),
            runId: queuedRunId,
            createdAt: queuedAt,
            updatedAt: queuedAt,
          }),
        );
      }
      yield* detect(threadId, id, ordinal);
    }
    expect((yield* docket.listOpen(threadId)).asks.map(({ title }) => title)).toEqual(
      scenario === "final" || scenario === "owner queued for a later run"
        ? ["Pick a backup window."]
        : [],
    );
  }).pipe(Effect.provide(layerFixture())),
);

it.effect.each([
  { scenario: "no owner input", ownerRun: null, originRun: 1 },
  { scenario: "owner input before the previous list", ownerRun: 2, originRun: 4 },
  { scenario: "owner input after the previous list", ownerRun: 5, originRun: null },
])(
  "skips callback replies when detecting repeats and finding their origin ($scenario)",
  ({ ownerRun, originRun }) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const docket = yield* OpenDocket.OpenDocket;
      const detect = yield* Detector.make;
      const ask = "Choose a backup window.";
      const finalRun = RunId.make("run:report:7");
      for (let ordinal = 1; ordinal <= 7; ordinal++) {
        const id = RunId.make(`run:report:${ordinal}`);
        const time = DateTime.add(createdAt, { minutes: ordinal });
        const at = DateTime.formatIso(time);
        yield* sql`INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
          VALUES (${id}, ${threadId}, ${ordinal}, 'codex', 'completed', ${at}, ${at}, '{}')`;
        if (ordinal === ownerRun) {
          const inputTime = DateTime.subtract(time, { seconds: 10 });
          yield* writeMessage(message({ runId: id, createdAt: inputTime, updatedAt: inputTime }));
        }
        yield* writeMessage(
          message({
            id: MessageId.make(`message:report:${ordinal}`),
            role: "assistant",
            createdBy: "agent",
            creationSource: "provider",
            runId: id,
            createdAt: time,
            updatedAt: time,
            text: [1, 4, 7].includes(ordinal)
              ? `## Decisions\n- ${ask}`
              : "The backup check passed.",
          }),
        );
      }
      // The detector can start after earlier reports have already been recorded.
      yield* detect(threadId, finalRun, 7);
      const drafts = (yield* docket.listOpen(threadId)).asks;
      expect(drafts.map(({ title }) => title)).toEqual(originRun === null ? [] : [ask]);
      if (originRun !== null) {
        expect((yield* docket.origin(drafts[0]!.id)).runId).toBe(`run:report:${originRun}`);
      }
    }).pipe(Effect.provide(layerFixture())),
);

it.effect(
  "provides stable, bounded snapshot text and clears the model copy on the last close",
  () =>
    Effect.gen(function* () {
      const docket = yield* OpenDocket.OpenDocket;
      const reader = yield* McpAppModelContext.McpAppModelContext;
      const snapshot = McpAppModelContext.forProvider(reader, threadId);
      expect(yield* snapshot).toEqual([]);
      const title = "é".repeat(28);
      yield* docket.open(caller, { ...baseInput, title, blocking: true });
      for (let i = 1; i < 12; i++) {
        yield* docket.draft({
          threadId,
          runId,
          messageId: run.userMessageId,
          item: `${title} ${i}`,
        });
      }
      const entries = yield* snapshot;
      expect(entries[0]?.key).toBe("mcp_app_open_docket");
      expect(entries[0]?.text.split("\n")).toHaveLength(13);
      expect(Buffer.byteLength(entries[0]?.text ?? "")).toBeLessThanOrEqual(2048);
      expect(yield* snapshot).toEqual(entries);
      const open = yield* docket.listOpen(threadId);
      for (const ask of open.asks) {
        yield* docket.resolve(caller, {
          action: "resolve",
          askId: ask.id,
          outcome: "no-longer-needed",
        });
      }
      expect(yield* snapshot).toMatchObject([
        { key: "mcp_app_open_docket", text: "No open asks." },
      ]);
    }).pipe(Effect.provide(layerFixture())),
);

it.effect(
  "replays 21 synthetic reports and respects owner turns, recorded wording, and dropped drafts",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const docket = yield* OpenDocket.OpenDocket;
      const detect = yield* Detector.make;
      yield* docket.open(caller, { ...baseInput, title: "Choose a name" });
      yield* docket.open(caller, {
        ...baseInput,
        title: "Timing",
        asStated: "Confirm the release date",
      });
      yield* docket.open(caller, { ...baseInput, title: "Review" });

      const items = [
        "**Choose a name**",
        "Confirm [the release](https://example.com) date",
        "Review the staging build",
        "Pick the logging limit",
      ];
      for (let ordinal = 1; ordinal <= 22; ordinal++) {
        const id = RunId.make(`run:report:${ordinal}`);
        const time = DateTime.add(createdAt, { minutes: ordinal });
        const status = ordinal === 2 ? "failed" : "completed";
        yield* sql`INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
        VALUES (${id}, ${threadId}, ${ordinal}, 'codex', ${status}, ${DateTime.formatIso(time)},
          ${DateTime.formatIso(time)}, '{}')`;
        if (status === "failed") continue;

        const reportItems =
          ordinal === 1
            ? [...items, "Choose a storage class"]
            : ordinal === 3
              ? [...items, "Choose a storage class"]
              : items;
        if (ordinal === 3 || ordinal === 4) {
          const source = ordinal === 3 ? "mcp" : "web";
          const inputTime = DateTime.subtract(time, { seconds: 10 });
          yield* writeMessage(
            message({
              id: MessageId.make(`message:input:${ordinal}`),
              runId: id,
              text: "Proceed.",
              createdAt: inputTime,
              updatedAt: inputTime,
              createdBy: ordinal === 3 ? "agent" : "user",
              creationSource: source,
              ...(ordinal === 3 ? { senderThreadId: ThreadId.make("thread:child") } : {}),
            }),
          );
        }
        if (ordinal === 3) {
          const inputTime = DateTime.subtract(time, { seconds: 8 });
          yield* writeMessage(
            message({
              id: MessageId.make("message:delegated-completion"),
              runId: id,
              createdAt: inputTime,
              updatedAt: inputTime,
              delegatedCompletion: { parentRunId: runId, generation: 1, taskIds: [] },
            }),
          );
          yield* writeMessage(
            message({
              id: MessageId.make("message:notification"),
              runId: id,
              createdAt: inputTime,
              updatedAt: inputTime,
              notification: { source: { kind: "system" }, outcome: "completed", summary: "Done." },
            }),
          );
        }
        const finalItems =
          ordinal === 3 || ordinal === 4 ? [...reportItems, "Select the test range"] : reportItems;
        yield* writeMessage(
          message({
            id: MessageId.make(`message:report:${ordinal}`),
            runId: id,
            role: "assistant",
            createdBy: "agent",
            creationSource: "provider",
            createdAt: time,
            updatedAt: time,
            text: `Earlier section\n- Ignore this\n\n**In short**\n${finalItems.map((item) => `- ${item}`).join("\n")}`,
          }),
        );
        yield* detect(threadId, id, ordinal);
        const drafts = (yield* docket.listOpen(threadId)).asks.filter(
          ({ state }) => state === "draft",
        );
        if (ordinal === 1) expect(drafts).toEqual([]);
        if (ordinal === 3) {
          expect(drafts.map(({ title }) => title).sort()).toEqual([
            "Choose a storage class",
            "Pick the logging limit",
            "Review the staging build",
          ]);
          for (const draft of drafts)
            expect((yield* docket.origin(draft.id)).runId).toBe("run:report:1");
          const duplicate = drafts.find(({ title }) => title === "Review the staging build")!;
          yield* docket.resolve(caller, {
            action: "resolve",
            askId: duplicate.id,
            outcome: "drop-draft",
          });
        }
        if (ordinal > 3)
          expect(drafts.map(({ title }) => title).sort()).toEqual([
            "Choose a storage class",
            "Pick the logging limit",
          ]);
      }
      expect(yield* docket.listClosed(threadId)).toMatchObject([
        { title: "Review the staging build", state: "dropped" },
      ]);
    }).pipe(Effect.provide(layerFixture())),
);

const firstApproval = RuntimeRequestId.make("first-approval");
const secondApproval = RuntimeRequestId.make("second-approval");
const observedRequest = (
  id: RuntimeRequestId,
  status: "pending" | "answered" | "expired" | "cancelled" | "unavailable",
  decision: "accept" | "decline" | null = null,
) => ({ id, status, decision });

const targetRequests = (...requests: ReturnType<typeof observedRequest>[]) => ({
  threadTitle: "Scheduling research",
  environmentLabel: "Build host",
  requests,
});

it.effect("requires orchestration to link a local approval but allows an unlinked ask", () => {
  const readRequests = vi.fn(() =>
    Effect.succeed(targetRequests(observedRequest(firstApproval, "pending"))),
  );
  return Effect.gen(function* () {
    const mcp = yield* McpServer.McpServer;
    const call = (input: LastCodeOpenDocketAgentInput, scope: typeof invocation) =>
      mcp
        .callTool({ name: "t3_ask", arguments: input })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    const attentionOnly = { ...invocation, capabilities: new Set<"orchestration">() };
    expect((yield* call(baseInput, attentionOnly)).isError).not.toBe(true);

    const input = { ...baseInput, requestThreadId: childId };
    const denied = yield* call(input, attentionOnly);
    expect(denied.isError).toBe(true);
    expect(denied.content[0]).toMatchObject({
      type: "text",
      text: "This credential cannot control threads.",
    });
    expect(readRequests).not.toHaveBeenCalled();
    expect((yield* call(input, invocation)).isError).not.toBe(true);
    expect(readRequests).toHaveBeenCalledOnce();
  }).pipe(Effect.provide(layerFixture(undefined, { readRequests })));
});

it.effect(
  "keeps confirmed approval answers across refreshes and sends one notice when both are answered",
  () => {
    let snapshot = targetRequests(
      observedRequest(firstApproval, "pending"),
      observedRequest(secondApproval, "pending"),
    );
    const peer = EnvironmentId.make("environment:build-host");
    const reads: Parameters<OpenDocketRequests["Service"]["read"]>[0][] = [];
    return Effect.gen(function* () {
      const docket = yield* OpenDocket.OpenDocket;
      const id = yield* openAsk({
        requestThreadId: childId,
        requestEnvironmentId: peer,
        blocking: true,
        state: "waiting",
        waitsOn: "Both approvals must be answered.",
      });
      expect(reads[0]).toMatchObject({ environmentId: peer, threadId: childId, requests: null });
      expect(
        (yield* docket.listOpen(threadId)).asks[0]?.requestLink?.requests?.map(({ id }) => id),
      ).toEqual([firstApproval, secondApproval]);
      snapshot = targetRequests(
        observedRequest(firstApproval, "answered", "accept"),
        observedRequest(secondApproval, "pending"),
        observedRequest(RuntimeRequestId.make("later-approval"), "pending"),
      );
      yield* TestClock.adjust("15 seconds");
      const stillOpen = yield* docket.listOpen(threadId);
      expect((yield* docket.origin(id)).waitsOn).toBe("Both approvals must be answered.");
      expect(stillOpen.asks[0]?.requestLink?.requests).toMatchObject([
        { id: firstApproval, status: "answered", decision: "accept" },
        { id: secondApproval, status: "pending" },
      ]);
      snapshot = targetRequests(
        observedRequest(firstApproval, "unavailable"),
        observedRequest(secondApproval, "pending"),
      );
      yield* TestClock.adjust("15 seconds");
      expect((yield* docket.listOpen(threadId)).asks[0]?.requestLink?.requests).toMatchObject([
        { id: firstApproval, status: "answered", decision: "accept" },
        { id: secondApproval, status: "pending" },
      ]);
      snapshot = targetRequests(observedRequest(secondApproval, "answered", "decline"));
      yield* TestClock.adjust("15 seconds");
      expect((yield* docket.listOpen(threadId)).asks).toHaveLength(0);
      const history = (yield* docket.origin(id)).changes;
      expect(history.at(-1)).toMatchObject({ kind: "request-answered", notification: "sent" });
      expect(history.flatMap((change) => change.requestAnswers ?? [])).toMatchObject([
        { id: firstApproval, decision: "accept" },
        { id: secondApproval, decision: "decline" },
      ]);
      yield* TestClock.adjust("15 seconds");
      const log = yield* DeliveryLog;
      expect(log.calls).toHaveLength(1);
      expect(log.calls[0]?.text).toContain("accept, decline");
    }).pipe(
      Effect.provide(
        layerFixture(undefined, {
          readRequests: (target) =>
            Effect.sync(() => {
              reads.push(target);
              return snapshot;
            }),
        }),
      ),
    );
  },
);

it.effect(
  "keeps a missing, expired or cancelled request open and restores the link after Dismiss and Undo",
  () => {
    let snapshot: ReturnType<typeof targetRequests> | null = targetRequests(
      observedRequest(firstApproval, "pending"),
      observedRequest(secondApproval, "pending"),
    );
    return Effect.gen(function* () {
      const docket = yield* OpenDocket.OpenDocket;
      const explicit = yield* openAsk({ requestThreadId: childId, requestId: firstApproval });
      yield* TestClock.adjust(1);
      const group = yield* openAsk({ requestThreadId: childId });
      const log = yield* DeliveryLog;
      const before = (yield* docket.listOpen(threadId)).asks.find(({ id }) => id === explicit)!;
      expect(before.requestLink?.requests).toMatchObject([
        { id: firstApproval, status: "pending" },
      ]);
      const dismissed = yield* docket.act({
        action: "dismiss",
        askId: explicit,
        expectedVersion: before.version,
      });
      yield* docket.act({
        action: "undo",
        askId: explicit,
        expectedVersion: dismissed.ask.version,
      });
      expect(
        (yield* docket.listOpen(threadId)).asks.find(({ id }) => id === explicit)?.requestLink,
      ).toEqual(before.requestLink);
      snapshot = null;
      yield* TestClock.adjust("15 seconds");
      expect(
        (yield* docket.listOpen(threadId)).asks.find(({ id }) => id === explicit)?.requestLink
          ?.requests,
      ).toMatchObject([{ id: firstApproval, status: "unavailable" }]);
      const reader = yield* McpAppModelContext.McpAppModelContext;
      const modelContext = McpAppModelContext.forProvider(reader, threadId);
      expect((yield* modelContext)[0]?.text).toContain(
        "(linked request: check it, update or resolve)",
      );
      snapshot = targetRequests(
        observedRequest(firstApproval, "expired"),
        observedRequest(secondApproval, "pending"),
      );
      yield* TestClock.adjust("15 seconds");
      const groupLine = (yield* modelContext)[0]?.text
        .split("\n")
        .find((line) => line.startsWith(`${group} `));
      expect(groupLine).toContain("(linked request pending; owner already has it in this ask)");
      snapshot = targetRequests(
        observedRequest(firstApproval, "expired"),
        observedRequest(secondApproval, "cancelled"),
      );
      yield* TestClock.adjust("15 seconds");
      expect(
        (yield* docket.listOpen(threadId)).asks.find(({ id }) => id === group)?.requestLink
          ?.requests,
      ).toMatchObject([
        { id: firstApproval, status: "expired" },
        { id: secondApproval, status: "cancelled" },
      ]);
      expect(log.calls).toHaveLength(0);
      yield* docket.update(caller, { action: "update", askId: explicit, requestThreadId: null });
      expect(
        (yield* docket.listOpen(threadId)).asks.find(({ id }) => id === explicit)?.requestLink,
      ).toBeUndefined();
    }).pipe(
      Effect.provide(
        layerFixture(undefined, {
          readRequests: () => Effect.sync(() => snapshot),
        }),
      ),
    );
  },
);

it("keeps dismissed questions and provisional provider replies distinct from answers", () => {
  const request = {
    id: firstApproval,
    nodeId: NodeId.make("request"),
    providerTurnId: null,
    nativeRequestRef: null,
    kind: "user_input",
    status: "resolved",
    responseCapability: { type: "message" },
    createdAt,
    resolvedAt: createdAt,
    decision: "cancel",
  } as const;
  expect(requestStatus(request)).toMatchObject({ status: "cancelled", decision: null });
  expect(requestStatus({ ...request, kind: "file-read" })).toMatchObject({
    status: "cancelled",
    decision: null,
  });
  const provisional = {
    ...request,
    kind: "file-read",
    nativeRequestRef: {
      driver: ProviderDriverKind.make("muse"),
      nativeId: "approval",
      strength: "strong",
    },
    decision: "decline",
    responseCapability: { type: "live", providerSessionId: ProviderSessionId.make("session") },
  } as const;
  expect(requestStatus(provisional)).toMatchObject({ status: "unavailable", decision: null });
  const liveCancel = { ...provisional, decision: "cancel", nativeRequestRef: null } as const;
  expect(requestStatus(liveCancel, "running")).toMatchObject({ status: "pending", decision: null });
  expect(requestStatus(liveCancel, "failed")).toMatchObject({
    status: "unavailable",
    decision: null,
  });
  expect(requestStatus(liveCancel, "succeeded")).toMatchObject({
    status: "cancelled",
    decision: null,
  });
  expect(requestStatus({ ...provisional, decision: "cancel" }, "succeeded")).toMatchObject({
    status: "unavailable",
    decision: null,
  });
  expect(requestStatus({ ...provisional, status: "cancelled" })).toMatchObject({
    status: "cancelled",
    decision: null,
  });
  expect(
    requestStatus({
      ...provisional,
      responseCapability: { type: "not_resumable", reason: "Provider settled the request." },
    }),
  ).toMatchObject({ status: "answered", decision: "decline" });
});

it.effect.each(["opencode", "pi"] as const)(
  "lets the agent clear a %s ask after the linked approval is answered",
  (driver) => {
    const initial = {
      id: firstApproval,
      nodeId: NodeId.make("request"),
      providerTurnId: null,
      nativeRequestRef: {
        driver: ProviderDriverKind.make(driver),
        nativeId: "approval",
        strength: "strong",
      },
      kind: "file-read",
      status: "pending",
      responseCapability: { type: "live", providerSessionId: ProviderSessionId.make("session") },
      createdAt,
      resolvedAt: null,
    } as const;
    let observation = requestStatus(initial);
    return Effect.gen(function* () {
      const docket = yield* OpenDocket.OpenDocket;
      const log = yield* DeliveryLog;
      const id = yield* openAsk({
        requestThreadId: childId,
        requestId: firstApproval,
        blocking: true,
      });
      expect((yield* docket.listOpen(threadId)).asks[0]?.requestLink?.requests).toMatchObject([
        { id: firstApproval, status: "pending" },
      ]);
      observation = requestStatus({
        ...initial,
        status: "resolved",
        resolvedAt: createdAt,
        decision: "acceptForSession",
      });
      yield* TestClock.adjust("15 seconds");
      expect((yield* docket.listOpen(threadId)).asks[0]?.requestLink?.requests).toMatchObject([
        { id: firstApproval, status: "unavailable", decision: null },
      ]);
      expect(log.calls).toHaveLength(0);
      observation = requestStatus({
        ...initial,
        status: "resolved",
        resolvedAt: createdAt,
        decision: "decline",
        responseCapability: { type: "not_resumable", reason: "Provider settled the request." },
      });
      yield* TestClock.adjust("30 seconds");
      expect((yield* docket.listOpen(threadId)).asks[0]?.requestLink?.requests).toMatchObject([
        { id: firstApproval, status: "unavailable", decision: null },
      ]);
      yield* docket.resolve(caller, { action: "resolve", askId: id, outcome: "answered" });
      expect((yield* docket.listOpen(threadId)).asks).toHaveLength(0);
      const history = (yield* docket.origin(id)).changes;
      expect(history.flatMap((change) => change.requestAnswers ?? [])).toEqual([]);
      expect(log.calls).toHaveLength(0);
    }).pipe(
      Effect.provide(
        layerFixture(undefined, {
          readRequests: () => Effect.sync(() => ({ ...targetRequests(), requests: [observation] })),
        }),
      ),
    );
  },
);

it.effect("keeps a blocking ask open when its recorded reply was not delivered", () => {
  const initial = {
    id: firstApproval,
    nodeId: NodeId.make("request"),
    providerTurnId: null,
    nativeRequestRef: {
      driver: ProviderDriverKind.make("kiro"),
      nativeId: "permission",
      strength: "strong",
    },
    kind: "file-read",
    status: "pending",
    responseCapability: { type: "live", providerSessionId: ProviderSessionId.make("session") },
    createdAt,
    resolvedAt: null,
  } as const;
  const recorded = {
    ...initial,
    status: "resolved",
    decision: "decline",
    resolvedAt: createdAt,
  } as const;
  let observation = requestStatus(initial);
  return Effect.gen(function* () {
    const docket = yield* OpenDocket.OpenDocket;
    const log = yield* DeliveryLog;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const sql = yield* SqlClient.SqlClient;
    const readRequestStatus = yield* makeReadRequestStatus;
    const id = yield* openAsk({
      requestThreadId: childId,
      requestId: firstApproval,
      blocking: true,
    });
    const delivery = [
      {
        id: "approval-delivery",
        commandId: CommandId.make("command:approval-delivery"),
        threadId: childId,
        request: {
          type: "runtime-request.respond",
          requestId: initial.id,
          providerSessionId: initial.responseCapability.providerSessionId,
          decision: "decline",
        },
      },
    ] as const;
    const expectOpenWithStatus = (status: "pending" | "unavailable") =>
      Effect.gen(function* () {
        observation = yield* readRequestStatus(childId, recorded);
        yield* TestClock.adjust("15 seconds");
        expect((yield* docket.listOpen(threadId)).asks[0]?.requestLink?.requests).toMatchObject([
          { id: firstApproval, status, decision: null },
        ]);
        expect(
          (yield* docket.origin(id)).changes.flatMap((change) => change.requestAnswers ?? []),
        ).toEqual([]);
        expect(log.calls).toHaveLength(0);
      });
    yield* outbox.enqueue(delivery);
    for (const status of ["pending", "running", "failed", "cancelled"] as const) {
      yield* sql`UPDATE orchestration_v2_effect_outbox SET status = ${status} WHERE effect_id = 'approval-delivery'`;
      yield* expectOpenWithStatus(
        status === "pending" || status === "running" ? "pending" : "unavailable",
      );
    }
    yield* sql`UPDATE orchestration_v2_effect_outbox SET completed_at = '1900-01-01T00:00:00.000Z' WHERE effect_id = 'approval-delivery'`;
    expect(yield* outbox.pruneSettled).toBe(1);
    yield* expectOpenWithStatus("unavailable");

    yield* outbox.enqueue(delivery);
    yield* sql`UPDATE orchestration_v2_effect_outbox SET status = 'succeeded' WHERE effect_id = 'approval-delivery'`;
    observation = yield* readRequestStatus(childId, recorded);
    yield* TestClock.adjust("15 seconds");
    expect((yield* docket.listOpen(threadId)).asks).toHaveLength(0);
    expect(
      (yield* docket.origin(id)).changes.flatMap((change) => change.requestAnswers ?? []),
    ).toEqual([{ id: firstApproval, status: "answered", decision: "decline" }]);
    expect(log.calls).toHaveLength(1);
  }).pipe(
    Effect.provide(
      EffectOutbox.layer.pipe(
        Layer.provideMerge(
          layerFixture(undefined, {
            readRequests: () =>
              Effect.sync(() => ({ ...targetRequests(), requests: [observation] })),
          }),
        ),
      ),
    ),
  );
});

it.effect(
  "rejects a readable empty binding and retries the same automatic notice after an unknown result",
  () => {
    let snapshot: OpenDocketPeerRequestsResult & { environmentLabel: string } = targetRequests();
    let archived = false;
    return Effect.gen(function* () {
      const docket = yield* OpenDocket.OpenDocket;
      const log = yield* DeliveryLog;
      const missing = yield* docket
        .open(caller, { ...baseInput, requestThreadId: childId })
        .pipe(Effect.flip);
      expect(missing.message).toContain("no pending approval");
      const missingId = yield* docket
        .open(caller, {
          ...baseInput,
          requestThreadId: childId,
          requestId: firstApproval,
        })
        .pipe(Effect.flip);
      expect(missingId.message).toContain("not found");
      snapshot = { ...targetRequests(), threadTitle: null };
      const missingThread = yield* docket
        .open(caller, { ...baseInput, requestThreadId: childId })
        .pipe(Effect.flip);
      expect(missingThread.message).toContain("thread was not found");
      expect((yield* docket.listOpen(threadId)).asks).toEqual([]);
      snapshot = targetRequests(observedRequest(firstApproval, "pending"));
      const id = yield* openAsk({ requestThreadId: childId, blocking: true });
      yield* TestClock.adjust("15 seconds");
      snapshot = targetRequests(observedRequest(firstApproval, "answered", "accept"));
      yield* TestClock.adjust("15 seconds");
      expect((yield* docket.origin(id)).changes.at(-1)?.notification).toBe("owed");
      archived = true;
      yield* TestClock.adjust("15 seconds");
      expect(log.calls).toHaveLength(1);
      archived = false;
      yield* TestClock.adjust("15 seconds");
      expect((yield* docket.origin(id)).changes.at(-1)?.notification).toBe("sent");
      expect(log.calls).toHaveLength(2);
      expect(log.calls[0]?.messageId).toBe(log.calls[1]?.messageId);
      expect(log.delivered.size).toBe(1);
    }).pipe(
      Effect.provide(
        layerFixture("unknown", {
          readRequests: () => Effect.sync(() => snapshot),
          sourceArchived: () => archived,
        }),
      ),
    );
  },
);

it.effect("streams ready counts across replies, cancellation, archive and reconnect", () =>
  Effect.gen(function* () {
    const events = yield* PubSub.unbounded<OrchestrationV2StoredEvent>();
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const docket = yield* OpenDocket.OpenDocket;
      const rpc = yield* RpcTest.makeClient(rpcGroup).pipe(
        Effect.provide(RpcAuthorization.layer([AuthOrchestrationReadScope])),
      );
      const denied = yield* RpcTest.makeClient(rpcGroup.middleware(RpcScopeAuthorization)).pipe(
        Effect.provide(RpcAuthorization.layer([])),
      );
      expect(
        yield* denied[OPEN_DOCKET_RPC_METHODS.subscribeReady]({}).pipe(Stream.runHead, Effect.flip),
      ).toMatchObject({ requiredScope: AuthOrchestrationReadScope });

      const time = DateTime.formatIso(createdAt);
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads
          (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
           created_at, updated_at, payload_json)
        VALUES (${threadId}, 'project', 'Launch planning', 'codex', 'full-access', 'default',
          ${time}, ${time}, '{}')
      `;
      const id = yield* openAsk();
      const updates = yield* Queue.unbounded<unknown>();
      yield* rpc[OPEN_DOCKET_RPC_METHODS.subscribeReady]({}).pipe(
        Stream.runForEach((update) => Queue.offer(updates, update)),
        Effect.forkScoped,
      );
      expect(yield* Queue.take(updates)).toEqual({
        _tag: "snapshot",
        entries: [{ threadId, readyCount: 1 }],
      });
      const expectCount = (readyCount: number) =>
        Queue.take(updates).pipe(
          Effect.tap((update) =>
            Effect.sync(() => {
              expect(update).toEqual({ _tag: "replacement", threadId, readyCount });
            }),
          ),
        );
      let sequence = 0;
      const emit = (event: OrchestrationV2DomainEvent) =>
        PubSub.publish(events, { sequence: ++sequence, commandId: null, event });
      const base = { threadId, occurredAt: createdAt };
      const replyRun = {
        ...run,
        id: RunId.make("run:sidebar-reply"),
        ordinal: 2,
        status: "queued" as const,
        startedAt: null,
      };
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
        VALUES (${replyRun.id}, ${threadId}, 2, 'codex', 'queued', ${time}, '{"startedAt":null}')
      `;
      for (const environmentId of [peerEnvironmentId, invocation.environmentId]) {
        const reply = message({
          id: MessageId.make(`yes:${environmentId}`),
          runId: replyRun.id,
          text: "Yes",
          context: decodeMessageContext({
            version: 1,
            records: [
              {
                kind: "response",
                version: 1,
                contextId: ComposerContextId.make("reply-to-ask"),
                label: baseInput.title,
                ask: { askId: id, askVersion: 1, environmentId, threadId },
              },
            ],
          }),
        });
        yield* writeMessage(reply);
        yield* emit({
          ...base,
          id: EventId.make(reply.id),
          type: "message.updated",
          payload: reply,
        });
      }
      yield* expectCount(0);
      expect((yield* docket.listOpen(threadId)).asks[0]?.replyPending).toBe(true);

      yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'cancelled' WHERE run_id = ${replyRun.id}`;
      yield* emit({
        ...base,
        id: EventId.make("cancelled"),
        type: "run.updated",
        payload: { ...replyRun, status: "cancelled" },
      });
      yield* expectCount(1);

      const thread = idleThreadProjection(shell).thread;
      yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at = ${time} WHERE thread_id = ${threadId}`;
      yield* emit({
        ...base,
        id: EventId.make("archived"),
        type: "thread.archived",
        payload: { ...thread, archivedAt: createdAt },
      });
      yield* expectCount(0);
      expect(
        Option.getOrThrow(
          yield* rpc[OPEN_DOCKET_RPC_METHODS.subscribeReady]({}).pipe(Stream.runHead),
        ),
      ).toEqual({ _tag: "snapshot", entries: [] });

      yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at = NULL WHERE thread_id = ${threadId}`;
      yield* emit({
        ...base,
        id: EventId.make("unarchived"),
        type: "thread.unarchived",
        payload: { ...thread, archivedAt: null },
      });
      yield* expectCount(1);
      yield* docket.update(caller, { action: "update", askId: id, state: "waiting" });
      yield* expectCount(0);
    }).pipe(Effect.provide(layerFixture(undefined, { events })));
  }),
);
