import { expect, it } from "@effect/vitest";
import {
  AuthOrchestrationReadScope,
  CommandId,
  EnvironmentId,
  MessageId,
  OPEN_DOCKET_RPC_METHODS,
  OrchestrationV2ConversationMessageJson,
  ProviderInstanceId,
  RunId,
  ThreadId,
  WsRpcGroup,
  type LastCodeOpenDocketAgentInput,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import { McpSchema, McpServer } from "effect/ai";
import { RpcGroup, RpcTest } from "effect/rpc";
import * as RpcAuthorization from "../auth/RpcAuthorization.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as Toolkit from "../mcp/toolkits/openDocket/OpenDocketToolkit.ts";
import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as Receipts from "../persistence/OrchestrationCommandReceipts.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as OpenDocket from "./OpenDocket.ts";
import * as Detector from "./OpenDocketDetector.ts";
import * as ModelContext from "./OpenDocketModelContext.ts";
import * as Rpc from "./OpenDocketRpc.ts";

const threadId = ThreadId.make("thread:asks");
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

type Send = ThreadManagement.ThreadManagementService["Service"]["sendToThread"];
type SendResult = Effect.Success<ReturnType<Send>>;

const fixture = (mode?: "unknown" | "rejected" | "queued") =>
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
          const lost = new ThreadManagement.ThreadManagementNoSteerableRunError({
            threadId,
            mode: "steer",
          });
          if (mode === "rejected" && delivered.size === 0) {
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

      const messages = [
        message({}),
        message({
          id: MessageId.make("message:response"),
          role: "assistant",
          createdBy: "agent",
          creationSource: "provider",
          text: "Which day works?",
        }),
      ];
      const threads = Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: () => Effect.succeed(shell),
        getThreadRecords: <K extends ProjectionStore.ProjectionRecordField>(
          _threadId: ThreadId,
          _fields: ReadonlyArray<K>,
          filter?: ProjectionStore.ProjectionRecordFilter,
        ) =>
          Effect.succeed({
            ...idleThreadProjection(shell),
            runs: filter?.runStatuses === undefined ? [run] : [],
            messages: messages.filter(
              (entry) =>
                (filter?.messageRoles === undefined || filter.messageRoles.includes(entry.role)) &&
                (filter?.messageIds === undefined || filter.messageIds.includes(entry.id)),
            ),
          }),
        sendToThread: sent,
      });
      const recorder = Layer.succeed(DeliveryLog, { calls, delivered });
      return Layer.mergeAll(recorder, threads);
    }),
  );

class DeliveryLog extends Context.Service<
  DeliveryLog,
  {
    readonly calls: ReadonlyArray<Parameters<Send>[0]>;
    readonly delivered: ReadonlyMap<CommandId, SendResult>;
  }
>()("t3/openDocket/OpenDocket.test/DeliveryLog") {}

const rpcTags = Object.values(OPEN_DOCKET_RPC_METHODS);
type OpenDocketRpc = Extract<RpcGroup.Rpcs<typeof WsRpcGroup>, { _tag: (typeof rpcTags)[number] }>;
const rpcGroup = RpcGroup.make(
  ...Array.from(WsRpcGroup.requests.values()).filter((rpc): rpc is OpenDocketRpc =>
    rpcTags.some((tag) => rpc._tag === tag),
  ),
);
const layerMcp = McpHttpServer.toolkitRegistration(Toolkit.toolkit, Toolkit.layer).pipe(
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
);
const layerFixture = (mode?: Parameters<typeof fixture>[0]) =>
  Layer.mergeAll(Rpc.layer, layerMcp, ModelContext.layer).pipe(
    Layer.provideMerge(OpenDocket.layer),
    Layer.provideMerge(fixture(mode)),
    Layer.provideMerge(CommandReceiptStore.layerFromApplicationReceipts),
    Layer.provideMerge(Receipts.layer),
    Layer.provide(
      Layer.merge(
        Layer.mock(EventSink.EventSinkV2)({
          latestSequence: () => Effect.succeed(0),
          stream: () => Stream.empty,
        }),
        Layer.mock(PeerForwarding.PeerForwarding)({}),
      ),
    ),
    Layer.provideMerge(Sqlite.layerMemory),
    Layer.provide(NodeCrypto.layer),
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

it.effect("a caller-only MCP write reaches the already subscribed RPC client", () =>
  Effect.gen(function* () {
    const rpc = yield* RpcTest.makeClient(rpcGroup).pipe(
      Effect.provide(RpcAuthorization.layer([AuthOrchestrationReadScope])),
    );
    const mcp = yield* McpServer.McpServer;
    const initial = yield* Deferred.make<void>();
    const updates = yield* rpc[OPEN_DOCKET_RPC_METHODS.subscribe]({ threadId }).pipe(
      Stream.tap(() => Deferred.succeed(initial, undefined)),
      Stream.take(2),
      Stream.runCollect,
      Effect.forkScoped,
    );
    yield* Deferred.await(initial);
    const response = yield* mcp
      .callTool({ name: "t3_ask", arguments: baseInput })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(response.isError).not.toBe(true);
    expect(yield* Fiber.join(updates)).toMatchObject([
      { asks: [], closedCount: 0 },
      { asks: [{ title: baseInput.title, state: "ready", version: 1 }], closedCount: 0 },
    ]);
  }).pipe(Effect.provide(layerFixture())),
);

it.effect(
  "records changes, checks version conflicts, and derives origin by the admitted caller's run",
  () =>
    Effect.gen(function* () {
      const docket = yield* OpenDocket.OpenDocket;
      const id = yield* openAsk({ state: "waiting" });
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
        text: `[T3 Code: the owner marked ask ${id} "Pick a launch date" done in the open-asks strip. (change 2)]`,
      },
      {
        mode: "queue",
        text: `[T3 Code: the owner undid Done on ask ${id} "Pick a launch date". It is open again. (change 3)]`,
      },
    ]);
    expect(
      log.calls.every(
        ({ createdBy, creationSource }) => createdBy === "system" && creationSource === "server",
      ),
    ).toBe(true);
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
      if (next === "undo") expect(log.calls[2]?.text).toContain("It is open again. (change 3)");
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
      const asMessageJson = Schema.encodeEffect(
        Schema.fromJsonString(OrchestrationV2ConversationMessageJson),
      );
      const writeMessage = Effect.fnUntraced(function* (entry: OrchestrationV2ConversationMessage) {
        const payload = yield* asMessageJson(entry);
        const time = DateTime.formatIso(entry.createdAt);
        yield* sql`INSERT INTO orchestration_v2_projection_messages
        (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
        VALUES (${entry.id}, ${entry.threadId}, ${entry.runId}, ${entry.role}, 0, ${time}, ${time}, ${payload})`;
      });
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
