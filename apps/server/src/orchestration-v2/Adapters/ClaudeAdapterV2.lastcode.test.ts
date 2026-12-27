import * as ClaudeSdk from "@anthropic-ai/claude-agent-sdk";
import { beforeEach, vi } from "vite-plus/test";
import type { SDKMessage, SDKResultMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ClaudeSettings } from "@t3tools/contracts/settings";
import {
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderTurnId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  type OrchestrationV2AppThread,
  type OrchestrationV2PendingBackgroundTask,
  OrchestrationV2ProviderThread,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { WorkflowAgentTranscriptReadObserver } from "../workflowAgentTranscript.ts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { type ClaudeModelCatalog } from "../../provider/ClaudeModelCatalog.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ClaudeAdapter from "./ClaudeAdapter.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";

vi.mock("@anthropic-ai/claude-agent-sdk", async (importOriginal) => ({
  ...(await importOriginal<typeof ClaudeSdk>()),
  resolveSettings: vi.fn(),
}));

beforeEach(() => {
  vi.mocked(ClaudeSdk.resolveSettings).mockReset().mockResolvedValue({
    effective: {},
    provenance: {},
    sources: [],
  });
});

const layerAdapterTest = Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const DEFAULT_CLAUDE_SETTINGS = Schema.decodeSync(ClaudeSettings)({});
const CLAUDE_TEST_MODEL_SELECTION = {
  instanceId: ProviderInstanceId.make(ClaudeAdapter.CLAUDE_PROVIDER),
  model: "claude-sonnet-4-6",
  options: [{ id: "effort", value: "ultrathink" }],
} satisfies ModelSelection;
const CLAUDE_TEST_RUNTIME_POLICY = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: "/workspace",
});

function makeClaudeTestAppThread(input: {
  readonly threadId: ThreadId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly now: DateTime.Utc;
  readonly title?: string;
}): OrchestrationV2AppThread {
  return {
    createdBy: "user",
    creationSource: "web",
    id: input.threadId,
    projectId: ProjectId.make(`project-${input.threadId}`),
    title: input.title ?? "Claude attachment test",
    providerInstanceId: ProviderInstanceId.make(ClaudeAdapter.CLAUDE_PROVIDER),
    modelSelection: CLAUDE_TEST_MODEL_SELECTION,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: input.providerThread.id,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: input.threadId,
    },
    forkedFrom: null,
    createdAt: input.now,
    updatedAt: input.now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
}

function makeClaudeTestTurnInput(input: {
  readonly threadId: ThreadId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly now: DateTime.Utc;
  readonly attemptId: RunAttemptId;
  readonly text: string;
  readonly attachments: ProviderAdapter.ProviderAdapterTurnInput["message"]["attachments"];
  readonly providerTurnOrdinal?: number;
  readonly nativeThreadHasTurns?: boolean;
  readonly title?: string;
  readonly messageCreatedBy?: ProviderAdapter.ProviderAdapterTurnInput["message"]["createdBy"];
  readonly messageCreationSource?: ProviderAdapter.ProviderAdapterTurnInput["message"]["creationSource"];
  readonly modelSelection?: ModelSelection;
  readonly runtimePolicy?: ProviderAdapter.ProviderAdapterRuntimePolicy;
}): ProviderAdapter.ProviderAdapterTurnInput {
  return {
    appThread: makeClaudeTestAppThread(input),
    threadId: input.threadId,
    runId: RunId.make(`run-${input.attemptId}`),
    runOrdinal: 1,
    providerTurnOrdinal: input.providerTurnOrdinal ?? 1,
    ...(input.nativeThreadHasTurns === undefined
      ? {}
      : { nativeThreadHasTurns: input.nativeThreadHasTurns }),
    attemptId: input.attemptId,
    rootNodeId: NodeId.make(`node-${input.attemptId}`),
    providerThread: input.providerThread,
    message: {
      createdBy: input.messageCreatedBy ?? "user",
      creationSource: input.messageCreationSource ?? "web",
      messageId: MessageId.make(`message-${input.attemptId}`),
      text: input.text,
      attachments: input.attachments,
    },
    modelSelection: input.modelSelection ?? CLAUDE_TEST_MODEL_SELECTION,
    runtimePolicy: input.runtimePolicy ?? CLAUDE_TEST_RUNTIME_POLICY,
  };
}

const encodeJsonString = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

describe("ClaudeAdapter background wake turns", () => {
  const WAKE_NATIVE_SESSION = "native-thread-claude-wake";
  const WAKE_TASK_ID = "bdqirlcyw";
  const WAKE_TOOL_USE_ID = "toolu_01Rs6JNNf5SqHRxpq5DeJHrW";
  const WAKE_TASK_DESCRIPTION = "Background sleep test";
  const WAKE_SUMMARY = 'Background command "Background sleep test" completed (exit code 0)';
  const WAKE_ASSISTANT_TEXT = "WAKE_DONE";
  const WAKE_RESULT_TEXT = "WAKE_DONE";

  function claudeSdkFrame(frame: unknown): SDKMessage {
    if (
      typeof frame !== "object" ||
      frame === null ||
      typeof Reflect.get(frame, "type") !== "string"
    ) {
      throw new Error("Frame is not a Claude Agent SDK message.");
    }
    return frame as SDKMessage;
  }

  const wakeTaskStarted = claudeSdkFrame({
    type: "system",
    subtype: "task_started",
    task_id: WAKE_TASK_ID,
    tool_use_id: WAKE_TOOL_USE_ID,
    description: WAKE_TASK_DESCRIPTION,
    is_backgrounded: true,
    task_type: "local_bash",
    uuid: "00000000-0000-4000-8000-000000000101",
    session_id: WAKE_NATIVE_SESSION,
  });
  const makeAssistantTextFrame = (input: {
    readonly uuid: string;
    readonly text: string;
    readonly model?: string;
  }) =>
    claudeSdkFrame({
      type: "assistant",
      message: {
        model: input.model ?? "claude-sonnet-4-6",
        id: `msg_${input.uuid}`,
        type: "message",
        role: "assistant",
        content: [{ type: "text", text: input.text }],
        stop_reason: null,
        stop_sequence: null,
        usage: {
          input_tokens: 1,
          output_tokens: 1,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        },
      },
      parent_tool_use_id: null,
      uuid: input.uuid,
      session_id: WAKE_NATIVE_SESSION,
    });
  const makeResultFrame = (input: {
    readonly uuid: string;
    readonly result: string;
    readonly numTurns?: number;
    readonly origin?: { readonly kind: "task-notification" };
    readonly subtype?: string;
    readonly isError?: boolean;
    readonly errors?: ReadonlyArray<string>;
    readonly apiErrorStatus?: number;
    // null omits the field, as the CLI does on a zero-turn result.
    readonly terminalReason?: SDKResultMessage["terminal_reason"] | null;
    readonly usage?: {
      readonly input_tokens: number;
      readonly output_tokens: number;
      readonly cache_creation_input_tokens: number;
      readonly cache_read_input_tokens: number;
    };
    readonly modelUsage?: SDKResultMessage["modelUsage"];
  }) =>
    claudeSdkFrame({
      type: "result",
      subtype: input.subtype ?? "success",
      duration_ms: 10,
      duration_api_ms: 10,
      is_error: input.isError ?? false,
      num_turns: input.numTurns ?? 1,
      result: input.result,
      stop_reason: "end_turn",
      total_cost_usd: 0,
      usage: input.usage ?? {
        input_tokens: 1,
        output_tokens: 1,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      },
      modelUsage: input.modelUsage ?? {},
      permission_denials: [],
      uuid: input.uuid,
      session_id: WAKE_NATIVE_SESSION,
      ...(input.origin === undefined ? {} : { origin: input.origin }),
      ...(input.errors === undefined ? {} : { errors: input.errors }),
      ...(input.apiErrorStatus === undefined ? {} : { api_error_status: input.apiErrorStatus }),
      ...(input.terminalReason === null
        ? {}
        : { terminal_reason: input.terminalReason ?? "completed" }),
    });
  const turnOneResult = makeResultFrame({
    uuid: "00000000-0000-4000-8000-000000000102",
    result: "Kicked off the build in the background.",
  });
  const wakeNotification = claudeSdkFrame({
    type: "system",
    subtype: "task_notification",
    task_id: WAKE_TASK_ID,
    tool_use_id: WAKE_TOOL_USE_ID,
    status: "completed",
    output_file: `/tmp/claude-replay/tasks/${WAKE_TASK_ID}.output`,
    summary: WAKE_SUMMARY,
    uuid: "00000000-0000-4000-8000-000000000103",
    session_id: WAKE_NATIVE_SESSION,
  });
  const wakeAssistant = makeAssistantTextFrame({
    uuid: "00000000-0000-4000-8000-000000000107",
    text: WAKE_ASSISTANT_TEXT,
  });
  const wakeTurnInit = claudeSdkFrame({
    type: "system",
    subtype: "init",
    uuid: "00000000-0000-4000-8000-000000000110",
    session_id: WAKE_NATIVE_SESSION,
  });
  const wakeResult = makeResultFrame({
    uuid: "00000000-0000-4000-8000-000000000104",
    result: WAKE_RESULT_TEXT,
    origin: { kind: "task-notification" },
  });

  // Harnesses notify after every recorded event, continuation, or prompt, so a
  // wait re-checks exactly when the state it reads changes. Subscribing before
  // the first check means a change that lands in between is not lost.
  const makeChangeSignal = Effect.gen(function* () {
    const changes = yield* PubSub.unbounded<void>();
    const until = (predicate: () => boolean): Effect.Effect<void> =>
      Effect.scoped(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(changes);
          while (!predicate()) yield* PubSub.take(subscription);
        }),
      );
    return { notify: PubSub.publish(changes, undefined), until };
  });

  const makeWakeHarnessWithOptions = (options?: {
    readonly close?: (sdkMessages: Queue.Queue<SDKMessage>) => Effect.Effect<void>;
    readonly interrupt?: Effect.Effect<void, ClaudeAdapter.ClaudeAgentSdkQueryRunnerError>;
    readonly setPermissionMode?: ClaudeAdapter.ClaudeAgentSdkQuerySession["setPermissionMode"];
    readonly setModel?: (
      model: string,
      offerAndWait: (message: SDKMessage) => Effect.Effect<void>,
    ) => Effect.Effect<void>;
    readonly renameSession?: ClaudeAdapter.ClaudeAgentSdkQuerySession["renameSession"];
    readonly applyFlagSettings?: ClaudeAdapter.ClaudeAgentSdkQuerySession["applyFlagSettings"];
    readonly stopTask?: (
      taskId: string,
    ) => Effect.Effect<void, ClaudeAdapter.ClaudeAgentSdkQueryRunnerError>;
    readonly backgroundTasks?: (
      toolUseId: string,
    ) => Effect.Effect<boolean, ClaudeAdapter.ClaudeAgentSdkQueryRunnerError>;
    readonly mcp?: Pick<
      ClaudeAdapter.ClaudeAgentSdkQuerySession,
      "mcpServerStatus" | "readMcpResource" | "callMcpTool"
    > &
      Partial<Pick<ClaudeAdapter.ClaudeAgentSdkQuerySession, "listPermissionRules">>;
    readonly environment?: NodeJS.ProcessEnv;
    readonly onSessionInit?: (cwd: string) => Effect.Effect<void>;
    readonly subagentLaunchToolUseId?: string;
    readonly subagentModel?: string;
    readonly nativeSessionId?: string;
    readonly settings?: ClaudeSettings;
    readonly modelCatalog?: Effect.Effect<ClaudeModelCatalog>;
    readonly freshQueueOnReopen?: boolean;
    readonly forkSession?: ClaudeAdapter.ClaudeAgentSdkQueryRunnerShape["forkSession"];
    readonly allocateSessionId?: Effect.Effect<string>;
    readonly offer?: (message: SDKUserMessage) => Effect.Effect<void>;
    readonly promptSuggestions?: boolean;
    readonly routeModelCatalog?: ClaudeAdapter.ClaudeAdapterOptions["routeModelCatalog"];
    readonly separateQueryMessages?: boolean;
  }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const attachmentsDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-claude-v2-wake-",
      });
      const sdkMessages = yield* Queue.unbounded<SDKMessage>();
      const processQueues: Array<Queue.Queue<SDKMessage>> = [];
      const processedMessages = new WeakMap<SDKMessage, Deferred.Deferred<void>>();
      const offerAndWait = Effect.fnUntraced(function* (
        message: SDKMessage,
        offered?: Deferred.Deferred<void>,
        queue = processQueues.at(-1) ?? sdkMessages,
      ) {
        const processed = yield* Deferred.make<void>();
        processedMessages.set(message, processed);
        yield* Queue.offer(queue, message);
        if (offered !== undefined) yield* Deferred.succeed(offered, undefined);
        yield* Deferred.await(processed);
      });
      const changes = yield* makeChangeSignal;
      const offeredMessages: Array<SDKUserMessage> = [];
      const permissionModeChanges: Array<string> = [];
      const renameCalls: Array<string> = [];
      const liveSelectionChanges: Array<unknown> = [];
      const continuationRequests: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
        [];
      const continuationReceipts =
        yield* Queue.unbounded<ProviderContinuationRequests.ProviderContinuationRequest>();
      const terminalReceipts =
        yield* Queue.unbounded<
          Extract<ProviderAdapter.ProviderAdapterEvent, { type: "turn.terminal" }>
        >();
      const subagentReceipts =
        yield* Queue.unbounded<
          Extract<ProviderAdapter.ProviderAdapterEvent, { type: "subagent.updated" }>
        >();
      const subagentItemReceipts =
        yield* Queue.unbounded<
          Extract<ProviderAdapter.ProviderAdapterEvent, { type: "turn_item.updated" }>
        >();
      const systemNoticeReceipts =
        yield* Queue.unbounded<
          Extract<ProviderAdapter.ProviderAdapterEvent, { type: "turn_item.updated" }>
        >();
      const runtimeRequestReceipts =
        yield* Queue.unbounded<
          Extract<ProviderAdapter.ProviderAdapterEvent, { type: "runtime_request.updated" }>
        >();
      const planReceipts =
        yield* Queue.unbounded<
          Extract<ProviderAdapter.ProviderAdapterEvent, { type: "plan.updated" }>
        >();
      const providerThreadReceipts =
        yield* Queue.unbounded<
          Extract<ProviderAdapter.ProviderAdapterEvent, { type: "provider_thread.updated" }>
        >();
      let openedOptions: ClaudeAdapter.ClaudeAgentSdkQueryOptions | undefined;
      let openedMessages = sdkMessages;
      const adapter = yield* ClaudeAdapter.makeClaudeAdapter({
        instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
        settings: options?.settings ?? DEFAULT_CLAUDE_SETTINGS,
        ...(options?.modelCatalog === undefined ? {} : { modelCatalog: options.modelCatalog }),
        environment: options?.environment ?? {},
        attachmentsDir,
        fileSystem,
        path: yield* Path.Path,
        random: yield* SecureRandom.SecureRandom,
        idAllocator,
        ...(options?.onSessionInit ? { onSessionInit: options.onSessionInit } : {}),
        ...(options?.routeModelCatalog ? { routeModelCatalog: options.routeModelCatalog } : {}),
        continuationRequests: {
          offer: (request) =>
            Effect.sync(() => {
              continuationRequests.push(request);
            }).pipe(
              Effect.andThen(Queue.offer(continuationReceipts, request)),
              Effect.andThen(changes.notify),
            ),
        },
        queryRunner: {
          allocateSessionId:
            options?.allocateSessionId ??
            Effect.succeed(options?.nativeSessionId ?? WAKE_NATIVE_SESSION),
          open: (input) =>
            Effect.gen(function* () {
              openedOptions = input.options;
              const processMessages =
                options?.freshQueueOnReopen === true && processQueues.length > 0
                  ? yield* Queue.unbounded<SDKMessage>()
                  : sdkMessages;
              const messages = Stream.fromQueue(processMessages).pipe(
                Stream.flatMap((message) =>
                  Stream.make(message).pipe(
                    Stream.concat(
                      Stream.fromEffect(
                        Effect.suspend(() => {
                          const processed = processedMessages.get(message);
                          return processed === undefined
                            ? Effect.void
                            : Deferred.succeed(processed, undefined);
                        }),
                      ).pipe(Stream.drain),
                    ),
                  ),
                ),
              );
              if (options?.freshQueueOnReopen === true && processQueues.length > 0) {
                processQueues.push(processMessages);
                return {
                  messages,
                  offer: (message: SDKUserMessage) =>
                    Effect.sync(() => {
                      offeredMessages.push(message);
                    }).pipe(Effect.andThen(changes.notify)),
                  setModel: () => Effect.void,
                  applyFlagSettings: () => Effect.void,
                  setPermissionMode: (mode) =>
                    Effect.sync(() => {
                      permissionModeChanges.push(mode);
                    }).pipe(
                      Effect.andThen(() => options?.setPermissionMode?.(mode) ?? Effect.void),
                    ),
                  renameSession: (title) =>
                    Effect.sync(() => {
                      renameCalls.push(title);
                    }).pipe(Effect.andThen(() => options?.renameSession?.(title) ?? Effect.void)),
                  backgroundTasks: options?.backgroundTasks ?? (() => Effect.succeed(false)),
                  hasListeningServer: Effect.succeed(false),
                  mcpServerStatus: options?.mcp?.mcpServerStatus ?? Effect.succeed([]),
                  readMcpResource: () => Effect.die("unexpected MCP resource read"),
                  callMcpTool: () => Effect.die("unexpected MCP tool call"),
                  mcpAuthenticate: () => Effect.die("unexpected MCP sign-in"),
                  mcpSubmitOAuthCallbackUrl: () => Effect.die("unexpected MCP sign-in"),
                  reconnectMcpServer: () => Effect.die("unexpected MCP reconnect"),
                  listPermissionRules: Effect.die("unexpected permission rules read"),
                  stopTask: options?.stopTask ?? (() => Effect.void),
                  interrupt: Effect.void,
                  close: Queue.shutdown(processMessages),
                };
              }
              const queryMessages = options?.separateQueryMessages
                ? yield* Queue.unbounded<SDKMessage>()
                : sdkMessages;
              openedMessages = queryMessages;
              processQueues.push(queryMessages);
              return {
                messages: Stream.fromQueue(queryMessages).pipe(
                  Stream.flatMap((message) =>
                    Stream.make(message).pipe(
                      Stream.concat(
                        Stream.fromEffect(
                          Effect.suspend(() => {
                            const processed = processedMessages.get(message);
                            return processed === undefined
                              ? Effect.void
                              : Deferred.succeed(processed, undefined);
                          }),
                        ).pipe(Stream.drain),
                      ),
                    ),
                  ),
                ),
                offer: (message) =>
                  Effect.sync(() => {
                    offeredMessages.push(message);
                  }).pipe(
                    Effect.andThen(changes.notify),
                    Effect.andThen(options?.offer?.(message) ?? Effect.void),
                  ),
                setModel: (model) =>
                  Effect.sync(() => {
                    liveSelectionChanges.push({ model });
                  }).pipe(
                    Effect.andThen(() => options?.setModel?.(model, offerAndWait) ?? Effect.void),
                  ),
                applyFlagSettings: (settings) =>
                  Effect.sync(() => {
                    liveSelectionChanges.push(settings);
                  }).pipe(
                    Effect.andThen(() => options?.applyFlagSettings?.(settings) ?? Effect.void),
                  ),
                setPermissionMode: (mode) =>
                  Effect.sync(() => {
                    permissionModeChanges.push(mode);
                  }).pipe(Effect.andThen(() => options?.setPermissionMode?.(mode) ?? Effect.void)),
                renameSession: (title) =>
                  Effect.sync(() => {
                    renameCalls.push(title);
                  }).pipe(Effect.andThen(() => options?.renameSession?.(title) ?? Effect.void)),
                backgroundTasks: options?.backgroundTasks ?? (() => Effect.succeed(false)),
                hasListeningServer: Effect.succeed(false),
                mcpServerStatus: options?.mcp?.mcpServerStatus ?? Effect.succeed([]),
                readMcpResource:
                  options?.mcp?.readMcpResource ??
                  (() => Effect.die("unexpected MCP resource read")),
                callMcpTool:
                  options?.mcp?.callMcpTool ?? (() => Effect.die("unexpected MCP tool call")),
                mcpAuthenticate: () => Effect.die("unexpected MCP sign-in"),
                mcpSubmitOAuthCallbackUrl: () => Effect.die("unexpected MCP sign-in"),
                reconnectMcpServer: () => Effect.die("unexpected MCP reconnect"),
                listPermissionRules: options?.mcp?.listPermissionRules ?? Effect.succeed([]),
                stopTask: options?.stopTask ?? (() => Effect.void),
                interrupt: options?.interrupt ?? Effect.void,
                close: options?.close?.(queryMessages) ?? Effect.void,
              };
            }),
          forkSession: options?.forkSession ?? (() => Effect.die("unused forkSession")),
          subagentLaunchToolUseId: () => Effect.succeed(options?.subagentLaunchToolUseId ?? null),
          subagentModel: () => Effect.succeed(options?.subagentModel ?? null),
          assertComplete: Effect.void,
        },
      });
      const threadId = ThreadId.make("thread-claude-wake");
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-claude-wake"),
        modelSelection: CLAUDE_TEST_MODEL_SELECTION,
        runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
        promptSuggestions: Effect.succeed(options?.promptSuggestions === true),
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection: CLAUDE_TEST_MODEL_SELECTION,
        runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
      });
      const events: Array<ProviderAdapter.ProviderAdapterEvent> = [];
      yield* runtime.events.pipe(
        Stream.runForEach((event) =>
          Effect.gen(function* () {
            events.push(event);
            if (event.type === "subagent.updated") {
              yield* Queue.offer(subagentReceipts, event);
            }
            if (event.type === "turn.terminal") {
              yield* Queue.offer(terminalReceipts, event);
            }
            if (event.type === "runtime_request.updated") {
              yield* Queue.offer(runtimeRequestReceipts, event);
            }
            if (event.type === "plan.updated") {
              yield* Queue.offer(planReceipts, event);
            }
            if (event.type === "provider_thread.updated") {
              yield* Queue.offer(providerThreadReceipts, event);
            }
            if (event.type === "turn_item.updated" && event.turnItem.type === "subagent") {
              yield* Queue.offer(subagentItemReceipts, event);
            }
            if (event.type === "turn_item.updated" && event.turnItem.type === "system_notice") {
              yield* Queue.offer(systemNoticeReceipts, event);
            }
            yield* changes.notify;
          }),
        ),
        Effect.forkScoped,
      );
      if (runtime.hasPendingBackgroundWork === undefined) {
        throw new Error("Claude adapter runtime must expose hasPendingBackgroundWork.");
      }
      const hasPendingBackgroundWork = runtime.hasPendingBackgroundWork;
      const terminalEvents = () =>
        events.filter(
          (
            event,
          ): event is Extract<ProviderAdapter.ProviderAdapterEvent, { type: "turn.terminal" }> =>
            event.type === "turn.terminal",
        );
      return {
        adapter,
        attachmentsDir,
        runtime,
        providerThread,
        threadId,
        sdkMessages,
        processQueues,
        offerAndWait,
        offeredMessages,
        promptUuid: (index: number) => {
          const uuid = offeredMessages[index]?.uuid;
          if (uuid === undefined) throw new Error(`No prompt offered at index ${index}.`);
          return uuid;
        },
        permissionModeChanges,
        renameCalls,
        liveSelectionChanges,
        continuationRequests,
        continuationReceipts,
        events,
        terminalReceipts,
        subagentReceipts,
        subagentItemReceipts,
        systemNoticeReceipts,
        runtimeRequestReceipts,
        planReceipts,
        providerThreadReceipts,
        getOpenedOptions: () => openedOptions,
        getOpenedMessages: () => openedMessages,
        terminalEvents,
        hasPendingBackgroundWork,
        until: changes.until,
        awaitTerminal: (count: number) => changes.until(() => terminalEvents().length >= count),
        awaitContinuation: (count: number) =>
          changes.until(() => continuationRequests.length >= count),
      };
    });
  const makeWakeHarness = makeWakeHarnessWithOptions();

  const makeWakeMcpBarrier = Effect.fnUntraced(function* (
    harness: Effect.Success<typeof makeWakeHarness>,
  ) {
    const sessions = yield* McpProviderSessions.McpProviderSessions;
    const config = {
      environmentId: EnvironmentId.make("env-wake-barrier"),
      threadId: harness.threadId,
      providerInstanceId: ProviderInstanceId.make("claude"),
      providerSessionId: "credential-wake-barrier",
      endpoint: "http://localhost/mcp",
      authorizationHeader: "Bearer test-wake-barrier",
      browserToolsAvailable: true,
    };
    yield* sessions.set(config);
    const lookup = (id: string) =>
      sessions.resolveExecution({
        threadId: harness.threadId,
        providerSessionId: config.providerSessionId,
        authorizationHeader: config.authorizationHeader,
        metadata: { "claudecode/toolUseId": id },
      });
    const hold = Effect.fnUntraced(function* (id: string) {
      const hook = harness.getOpenedOptions()?.hooks?.PreToolUse?.[0]?.hooks[0];
      if (hook === undefined) throw new Error("Native T3 tools require a frame barrier");
      const started = yield* Deferred.make<void>();
      const released = yield* Deferred.make<void>();
      const permission = yield* Effect.gen(function* () {
        yield* Deferred.succeed(started, undefined);
        yield* Effect.promise((signal) =>
          hook(
            {
              hook_event_name: "PreToolUse",
              session_id: WAKE_NATIVE_SESSION,
              transcript_path: "/transcript.jsonl",
              cwd: "/workspace",
              tool_name: "mcp__t3-code__t3_thread_send",
              tool_input: {},
              tool_use_id: id,
            },
            undefined,
            { signal },
          ),
        );
        const execution = yield* lookup(id);
        yield* Deferred.succeed(released, undefined);
        return execution;
      }).pipe(Effect.forkScoped);
      yield* Deferred.await(started);
      yield* harness.offerAndWait(
        claudeSdkFrame({
          type: "assistant",
          message: {
            model: "claude-sonnet-4-6",
            id: `msg_${id}`,
            type: "message",
            role: "assistant",
            content: [{ type: "tool_use", id, name: "mcp__t3-code__t3_thread_send", input: {} }],
          },
          parent_tool_use_id: null,
          uuid: `frame-${id}`,
          session_id: WAKE_NATIVE_SESSION,
        }),
      );
      assert.isUndefined(yield* lookup(id));
      return { permission, released };
    });
    return { hold, lookup };
  });

  it.effect("retains exact terminal evidence independently of drained event delivery", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarness;
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("inspect-turn"),
          text: "Continue.",
          attachments: [],
        }),
      );
      const providerTurnId = (yield* IdAllocator.IdAllocatorV2).derive.providerTurn({
        driver: ClaudeAdapter.CLAUDE_PROVIDER,
        nativeTurnId: "turn:inspect-turn",
      });
      const input = { providerThread: harness.providerThread, providerTurnId };
      assert.deepEqual(yield* harness.runtime.inspectTurn!(input), { status: "active" });
      yield* Queue.offer(
        harness.sdkMessages,
        makeResultFrame({
          uuid: "00000000-0000-4000-8000-000000000605",
          result: "Done.",
        }),
      );
      const event = yield* Queue.take(harness.terminalReceipts);
      assert.deepEqual(yield* harness.runtime.inspectTurn!(input), { status: "terminal", event });
      assert.deepEqual(
        yield* harness.runtime.inspectTurn!({
          ...input,
          providerTurnId: ProviderTurnId.make("unknown-turn"),
        }),
        { status: "unknown" },
      );
      assert.deepEqual(
        yield* harness.runtime.inspectTurn!({
          ...input,
          providerThread: { ...input.providerThread, id: ProviderThreadId.make("another-thread") },
        }),
        { status: "unknown" },
      );
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("retains exact terminals after more than 32 unrelated provider threads complete", () =>
    Effect.gen(function* () {
      let allocatedSessions = 0;
      const harness = yield* makeWakeHarnessWithOptions({
        allocateSessionId: Effect.sync(() => {
          allocatedSessions++;
          return `00000000-0000-4000-8000-${String(1000 + allocatedSessions).padStart(12, "0")}`;
        }),
        separateQueryMessages: true,
        close: (messages) => Queue.shutdown(messages),
      });
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      for (let index = 0; index < 34; index++) {
        const threadId =
          index === 0 ? harness.threadId : ThreadId.make(`thread-terminal-evidence-${index}`);
        const providerThread =
          index === 0
            ? harness.providerThread
            : yield* harness.runtime.ensureThread({
                threadId,
                modelSelection: CLAUDE_TEST_MODEL_SELECTION,
                runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
              });
        const attemptId = RunAttemptId.make(`terminal-evidence-attempt-${index}`);
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId,
            providerThread,
            now: yield* DateTime.now,
            attemptId,
            text: `Complete request ${index}.`,
            attachments: [],
          }),
        );
        const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
        if (nativeThreadId === undefined || nativeThreadId === null)
          return yield* Effect.die("Expected an allocated native Claude session");
        yield* Queue.offer(
          harness.getOpenedMessages(),
          claudeSdkFrame({
            ...makeResultFrame({
              uuid: `00000000-0000-4000-8000-${String(7000 + index).padStart(12, "0")}`,
              result: "Done.",
            }),
            session_id: nativeThreadId,
          }),
        );
        const terminal = yield* Queue.take(harness.terminalReceipts);
        // Wait for native finalization to release its active-turn state before
        // asserting that acknowledgement leaves no remaining turn evidence.
        yield* harness.runtime.publishEventsBarrier!({
          observe: Effect.succeed("drained"),
          after: () => Effect.void,
        });
        assert.equal(terminal.status, "completed");
        assert.equal(terminal.providerThreadId, providerThread.id);
        assert.equal(
          terminal.providerTurnId,
          idAllocator.derive.providerTurn({
            driver: ClaudeAdapter.CLAUDE_PROVIDER,
            nativeTurnId: `turn:${attemptId}`,
          }),
        );
        assert.deepEqual(
          yield* harness.runtime.inspectTurn!({
            providerThread,
            providerTurnId: terminal.providerTurnId,
          }),
          { status: "terminal", event: terminal },
        );
        if (index > 0) {
          yield* harness.runtime.acknowledgeTurnTerminal!({
            providerThreadId: providerThread.id,
            providerTurnId: terminal.providerTurnId,
          });
          assert.deepEqual(
            yield* harness.runtime.inspectTurn!({
              providerThread,
              providerTurnId: terminal.providerTurnId,
            }),
            { status: "unknown" },
          );
        }
      }
      const firstTerminal = harness.terminalEvents()[0]!;
      assert.equal(
        new Set(harness.terminalEvents().map((event) => event.providerThreadId)).size,
        34,
      );
      assert.deepEqual(
        yield* harness.runtime.inspectTurn!({
          providerThread: harness.providerThread,
          providerTurnId: firstTerminal.providerTurnId,
        }),
        { status: "terminal", event: firstTerminal },
      );
      const latestAttemptId = RunAttemptId.make("terminal-evidence-latest-attempt");
      const latestProviderTurnId = idAllocator.derive.providerTurn({
        driver: ClaudeAdapter.CLAUDE_PROVIDER,
        nativeTurnId: `turn:${latestAttemptId}`,
      });
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: latestAttemptId,
          providerTurnOrdinal: 2,
          text: "Complete the newer request.",
          attachments: [],
        }),
      );
      assert.deepEqual(
        yield* harness.runtime.inspectTurn!({
          providerThread: harness.providerThread,
          providerTurnId: latestProviderTurnId,
        }),
        { status: "active" },
      );
      yield* Queue.offer(
        harness.getOpenedMessages(),
        claudeSdkFrame({
          ...makeResultFrame({
            uuid: "00000000-0000-4000-8000-000000007100",
            result: "Newer request complete.",
          }),
          session_id: harness.providerThread.nativeThreadRef!.nativeId!,
        }),
      );
      const latestTerminal = yield* Queue.take(harness.terminalReceipts);
      yield* harness.runtime.publishEventsBarrier!({
        observe: Effect.succeed("drained"),
        after: () => Effect.void,
      });
      assert.equal(latestTerminal.providerTurnId, latestProviderTurnId);
      assert.deepEqual(
        yield* harness.runtime.inspectTurn!({
          providerThread: harness.providerThread,
          providerTurnId: firstTerminal.providerTurnId,
        }),
        { status: "unknown" },
      );
      yield* harness.runtime.acknowledgeTurnTerminal!({
        providerThreadId: harness.providerThread.id,
        providerTurnId: firstTerminal.providerTurnId,
      });
      assert.deepEqual(
        yield* harness.runtime.inspectTurn!({
          providerThread: harness.providerThread,
          providerTurnId: latestProviderTurnId,
        }),
        { status: "terminal", event: latestTerminal },
      );
      yield* harness.runtime.acknowledgeTurnTerminal!({
        providerThreadId: harness.providerThread.id,
        providerTurnId: latestProviderTurnId,
      });
      assert.deepEqual(
        yield* harness.runtime.inspectTurn!({
          providerThread: harness.providerThread,
          providerTurnId: latestProviderTurnId,
        }),
        { status: "unknown" },
      );
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  const providerThreadRosterEvents = (
    events: ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>,
  ) =>
    events.filter(
      (
        event,
      ): event is Extract<
        ProviderAdapter.ProviderAdapterEvent,
        { type: "provider_thread.updated" }
      > => event.type === "provider_thread.updated",
    );

  it.effect(
    "uses task_started as an incremental roster fallback, keeps its tool call, and clears internal work on empty snapshot",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeWakeHarness;
        const now = yield* DateTime.now;
        const emptyRoster = claudeSdkFrame({
          type: "system",
          subtype: "background_tasks_changed",
          tasks: [],
          uuid: "00000000-0000-4000-8000-000000000202",
          session_id: WAKE_NATIVE_SESSION,
        });

        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-claude-roster-fallback"),
            text: "Run the build in the background.",
            attachments: [],
          }),
        );
        yield* Queue.offer(
          harness.sdkMessages,
          claudeSdkFrame({
            type: "assistant",
            message: {
              model: "claude-sonnet-4-6",
              id: "msg_background_command",
              type: "message",
              role: "assistant",
              content: [
                {
                  type: "tool_use",
                  id: WAKE_TOOL_USE_ID,
                  name: "Bash",
                  input: {
                    command: "python3 audit.py > audit.log 2>&1",
                    run_in_background: true,
                  },
                },
              ],
            },
            parent_tool_use_id: null,
            uuid: "background-command-launch",
            session_id: WAKE_NATIVE_SESSION,
          }),
        );
        yield* Queue.offer(harness.sdkMessages, wakeTaskStarted);
        // Claude moves a long foreground command to the background mid-turn.
        yield* Queue.offer(
          harness.sdkMessages,
          claudeSdkFrame({
            type: "assistant",
            message: {
              model: "claude-sonnet-4-6",
              id: "msg_foreground_command",
              type: "message",
              role: "assistant",
              content: [
                {
                  type: "tool_use",
                  id: "toolu_moved_build",
                  name: "Bash",
                  input: { command: "vp run build" },
                },
              ],
            },
            parent_tool_use_id: null,
            uuid: "foreground-command-launch",
            session_id: WAKE_NATIVE_SESSION,
          }),
        );
        yield* Queue.offer(
          harness.sdkMessages,
          claudeSdkFrame({
            type: "system",
            subtype: "task_started",
            task_id: "moved-build",
            tool_use_id: "toolu_moved_build",
            description: "vp run build",
            is_backgrounded: false,
            task_type: "local_bash",
            uuid: "00000000-0000-4000-8000-000000000205",
            session_id: WAKE_NATIVE_SESSION,
          }),
        );
        yield* Queue.offer(
          harness.sdkMessages,
          claudeSdkFrame({
            type: "system",
            subtype: "background_tasks_changed",
            tasks: [
              { task_id: WAKE_TASK_ID, task_type: "local_bash", description: "Audit" },
              { task_id: "moved-build", task_type: "local_bash", description: "vp run build" },
            ],
            uuid: "00000000-0000-4000-8000-000000000206",
            session_id: WAKE_NATIVE_SESSION,
          }),
        );
        // A sleep is a timer the agent ends its turn on, so a restart must wake it.
        const sleeps = [
          ["timer", "sleep 1740; date", true],
          ["computed_timer", "sleep $((29 * 60)); date", true],
          ["quoted_timer", 'sleep "60" && date', true],
          ["single_quoted_timer", "sleep '60'; date", true],
          ["quoted_computed_timer", 'sleep "$((29 * 60))"; date', true],
          ["expanded_timer", 'sleep "${DELAY:-60}"; date', true],
          ["unit_timer", 'sleep 5m && echo "Time to check the build"', true],
          ["fractional_timer", "sleep .5m; date", true],
          ["single_quoted_fractional_timer", "sleep '.5m'; date", true],
          ["quoted_note_timer", 'sleep 60 && echo "Timer finished; check build"', true],
          ["multi_duration_timer", "sleep 1m 30s && printf done", true],
          ["multi_duration_server", "sleep 1m 30s && npm run dev", false],
          ["endless_sleep", "sleep infinity", false],
          ["delayed_server", "sleep 5 && npm run dev", false],
          ["substituted_server", 'sleep 60; echo "$(npm run dev)"', false],
        ] as const;
        yield* Queue.offer(
          harness.sdkMessages,
          claudeSdkFrame({
            type: "assistant",
            message: {
              model: "claude-sonnet-4-6",
              id: "msg_background_timer",
              type: "message",
              role: "assistant",
              content: sleeps.map(([taskId, command]) => ({
                type: "tool_use",
                id: `toolu_${taskId}`,
                name: "Bash",
                input: { command, run_in_background: true },
              })),
            },
            parent_tool_use_id: null,
            uuid: "background-timer-launch",
            session_id: WAKE_NATIVE_SESSION,
          }),
        );
        for (const [index, [taskId]] of sleeps.entries()) {
          yield* Queue.offer(
            harness.sdkMessages,
            claudeSdkFrame({
              type: "system",
              subtype: "task_started",
              task_id: taskId,
              tool_use_id: `toolu_${taskId}`,
              description: "Wait before the next check",
              is_backgrounded: true,
              task_type: "local_bash",
              uuid: `00000000-0000-4000-8000-00000000021${index}`,
              session_id: WAKE_NATIVE_SESSION,
            }),
          );
        }
        yield* Queue.offer(harness.sdkMessages, turnOneResult);
        yield* harness.awaitTerminal(1);

        const afterStart = providerThreadRosterEvents(harness.events).filter(
          (event) => (event.providerThread.pendingBackgroundTasks?.length ?? 0) > 0,
        );
        assert.isAtLeast(afterStart.length, 1);
        const started = (afterStart.at(-1)?.providerThread.pendingBackgroundTasks ?? [])[0];
        assert.equal(started?.taskId, WAKE_TASK_ID);
        assert.equal(started?.nativeItemId, WAKE_TOOL_USE_ID);
        assert.deepEqual(
          (afterStart.at(-1)?.providerThread.pendingBackgroundTasks ?? []).map((task) => [
            task.taskId,
            task.awaited === true,
          ]),
          [
            [WAKE_TASK_ID, false],
            ["moved-build", false],
            ...sleeps.map(([taskId, , awaited]) => [taskId, awaited]),
          ],
        );

        const command = harness.events.find(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "command_execution" &&
            event.turnItem.nativeItemRef?.nativeId === WAKE_TOOL_USE_ID,
        );
        assert.equal(command?.type, "turn_item.updated");
        if (command?.type !== "turn_item.updated") return;
        const details = {
          command: "python3 audit.py > audit.log 2>&1",
          itemId: command.turnItem.id,
        };
        assert.deepInclude(afterStart.at(-1)?.providerThread.pendingBackgroundTasks?.[0], details);
        const movedCommand = harness.events.find(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === "toolu_moved_build",
        );
        assert.equal(movedCommand?.type, "turn_item.updated");
        if (movedCommand?.type !== "turn_item.updated") return;
        assert.deepInclude(afterStart.at(-1)?.providerThread.pendingBackgroundTasks?.[1], {
          taskId: "moved-build",
          command: "vp run build",
          itemId: movedCommand.turnItem.id,
        });
        yield* harness.offerAndWait(
          claudeSdkFrame({
            type: "system",
            subtype: "background_tasks_changed",
            tasks: [{ task_id: WAKE_TASK_ID, task_type: "local_bash", description: "Audit" }],
            uuid: "background-command-snapshot",
            session_id: WAKE_NATIVE_SESSION,
          }),
        );
        assert.deepInclude(
          providerThreadRosterEvents(harness.events).at(-1)?.providerThread
            .pendingBackgroundTasks?.[0],
          details,
        );

        // A foreground command that later moves to the background keeps its tool call too.
        yield* Queue.offer(
          harness.sdkMessages,
          claudeSdkFrame({
            type: "system",
            subtype: "task_started",
            task_id: "moved-shell",
            tool_use_id: "toolu_moved_shell",
            description: "Foreground build",
            is_backgrounded: false,
            task_type: "local_bash",
            uuid: "00000000-0000-4000-8000-000000000204",
            session_id: WAKE_NATIVE_SESSION,
          }),
        );
        yield* Queue.offer(
          harness.sdkMessages,
          claudeSdkFrame({
            type: "system",
            subtype: "background_tasks_changed",
            tasks: [
              {
                task_id: "subagent-shell",
                task_type: "local_bash",
                description: "sleep 150",
                parent_task_id: "agent-1",
              },
              {
                task_id: WAKE_TASK_ID,
                task_type: "local_bash",
                description: WAKE_TASK_DESCRIPTION,
              },
              {
                task_id: "moved-shell",
                task_type: "local_bash",
                description: "Foreground build",
              },
            ],
            uuid: "00000000-0000-4000-8000-000000000203",
            session_id: WAKE_NATIVE_SESSION,
          }),
        );
        yield* harness.until(() =>
          providerThreadRosterEvents(harness.events).some(
            (event) =>
              event.providerThread.pendingBackgroundTasks?.[0]?.parentTaskId === "agent-1" &&
              event.providerThread.pendingBackgroundTasks[1]?.nativeItemId === WAKE_TOOL_USE_ID &&
              event.providerThread.pendingBackgroundTasks[2]?.nativeItemId === "toolu_moved_shell",
          ),
        );

        yield* harness.offerAndWait(emptyRoster);
        assert.include(
          (
            providerThreadRosterEvents(harness.events).at(-1)?.providerThread
              .pendingBackgroundTasks ?? []
          ).map((task) => task.taskId),
          WAKE_TASK_ID,
        );
        assert.isFalse(yield* harness.hasPendingBackgroundWork);
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each(["explicit release", "completion notification"] as const)(
    "holds only the background tasks the agent marks awaited, until they end (%s)",
    (endTask) =>
      Effect.scoped(
        Effect.gen(function* () {
          const harness = yield* makeWakeHarness;
          const now = yield* DateTime.now;
          const awaitBackgroundTasks = harness.runtime.awaitBackgroundTasks;
          if (awaitBackgroundTasks === undefined) {
            throw new Error("Claude adapter runtime must expose awaitBackgroundTasks.");
          }
          const roster = (tasks: ReadonlyArray<string>, uuid: string) =>
            claudeSdkFrame({
              type: "system",
              subtype: "background_tasks_changed",
              tasks: tasks.map((taskId) => ({
                task_id: taskId,
                task_type: "local_bash",
                description: taskId,
              })),
              uuid,
              session_id: WAKE_NATIVE_SESSION,
            });
          const nextRoster = Effect.fn("nextRoster")(function* (
            matches: (tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>) => boolean,
          ) {
            while (true) {
              const { providerThread } = yield* Queue.take(harness.providerThreadReceipts);
              const tasks = providerThread.pendingBackgroundTasks ?? [];
              if (matches(tasks)) return tasks;
            }
          });
          const marks = (tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>) =>
            tasks.map((task) => [
              task.taskId,
              task.awaited === true,
              task.needsUserAction === true,
            ]);

          yield* harness.runtime.startTurn(
            makeClaudeTestTurnInput({
              threadId: harness.threadId,
              providerThread: harness.providerThread,
              now,
              attemptId: RunAttemptId.make("attempt-claude-awaited-roster"),
              text: "Run the tests in the background and the dev server.",
              attachments: [],
            }),
          );
          yield* Queue.offer(
            harness.sdkMessages,
            roster([WAKE_TASK_ID, "dev-server"], "00000000-0000-4000-8000-000000000301"),
          );
          yield* nextRoster((tasks) => tasks.length === 2);

          const marked = yield* awaitBackgroundTasks({
            providerThread: harness.providerThread,
            taskIds: [WAKE_TASK_ID, "already-finished"],
            awaited: true,
            needsUserAction: true,
          });
          assert.deepStrictEqual(marked.matched, [WAKE_TASK_ID]);
          assert.deepStrictEqual(
            marks(yield* nextRoster((tasks) => tasks.some((task) => task.awaited === true))),
            [
              [WAKE_TASK_ID, true, true],
              ["dev-server", false, false],
            ],
          );
          // A replacing level rebuilds every entry; the mark must survive it.
          yield* Queue.offer(
            harness.sdkMessages,
            roster(["dev-server", WAKE_TASK_ID], "00000000-0000-4000-8000-000000000302"),
          );
          assert.deepStrictEqual(
            marks(yield* nextRoster((tasks) => tasks[0]?.taskId === "dev-server")),
            [
              ["dev-server", false, false],
              [WAKE_TASK_ID, true, true],
            ],
          );

          // Off the live roster, it still holds for its wake but no longer asks the user to act.
          yield* Queue.offer(
            harness.sdkMessages,
            roster(["dev-server"], "00000000-0000-4000-8000-000000000309"),
          );
          assert.deepStrictEqual(marks(yield* nextRoster((tasks) => tasks.length === 2)), [
            ["dev-server", false, false],
            [WAKE_TASK_ID, true, false],
          ]);

          if (endTask === "explicit release") {
            const abandoned = yield* awaitBackgroundTasks({
              providerThread: harness.providerThread,
              taskIds: [WAKE_TASK_ID],
              awaited: false,
            });
            assert.deepStrictEqual(abandoned.matched, [WAKE_TASK_ID]);
            const { providerThread: releasedThread } = yield* Queue.take(
              harness.providerThreadReceipts,
            );
            assert.deepStrictEqual(releasedThread.owedBackgroundResults, []);
          } else {
            yield* harness.offerAndWait(
              claudeSdkFrame({ ...wakeNotification, uuid: "00000000-0000-4000-8000-000000000303" }),
            );
          }
          // A reused id starts unmarked.
          yield* Queue.clear(harness.providerThreadReceipts);
          yield* Queue.offer(
            harness.sdkMessages,
            roster(["dev-server", WAKE_TASK_ID], "00000000-0000-4000-8000-000000000304"),
          );
          assert.deepStrictEqual(marks(yield* nextRoster((tasks) => tasks.length === 2)), [
            ["dev-server", false, false],
            [WAKE_TASK_ID, false, false],
          ]);

          yield* awaitBackgroundTasks({
            providerThread: harness.providerThread,
            taskIds: ["dev-server"],
            awaited: true,
            needsUserAction: true,
          });
          yield* nextRoster((tasks) => tasks.some((task) => task.needsUserAction === true));
          // A plain mark replaces the last one, so the task keeps waiting without asking the user.
          yield* awaitBackgroundTasks({
            providerThread: harness.providerThread,
            taskIds: ["dev-server"],
            awaited: true,
          });
          assert.deepStrictEqual(
            marks(
              yield* nextRoster(
                (tasks) =>
                  tasks.some((task) => task.awaited === true) &&
                  !tasks.some((task) => task.needsUserAction === true),
              ),
            ),
            [
              ["dev-server", true, false],
              [WAKE_TASK_ID, false, false],
            ],
          );
          const released = yield* awaitBackgroundTasks({
            providerThread: harness.providerThread,
            taskIds: ["dev-server"],
            awaited: false,
          });
          assert.deepStrictEqual(released.matched, ["dev-server"]);
          assert.deepStrictEqual(
            marks(yield* nextRoster((tasks) => !tasks.some((task) => task.awaited === true))),
            [
              ["dev-server", false, false],
              [WAKE_TASK_ID, false, false],
            ],
          );
          const guessed = yield* awaitBackgroundTasks({
            providerThread: harness.providerThread,
            taskIds: ["never-listed"],
            awaited: true,
          });
          assert.deepStrictEqual(guessed, { matched: [], unmatchedKind: "never_listed" });
          yield* Queue.offer(harness.sdkMessages, turnOneResult);
          yield* Queue.take(harness.terminalReceipts);
          yield* harness.offerAndWait(
            roster(["idle-task"], "00000000-0000-4000-8000-000000000305"),
          );
          yield* harness.runtime.startTurn(
            makeClaudeTestTurnInput({
              threadId: harness.threadId,
              providerThread: harness.providerThread,
              now,
              attemptId: RunAttemptId.make("idle-later-turn"),
              text: "Later work",
              attachments: [],
            }),
          );
          const idleWait = yield* awaitBackgroundTasks({
            providerThread: harness.providerThread,
            taskIds: ["idle-task"],
            awaited: true,
          });
          assert.deepStrictEqual(idleWait.matched, []);
          yield* harness.offerAndWait(
            claudeSdkFrame({ ...turnOneResult, uuid: "00000000-0000-4000-8000-000000000306" }),
          );
          yield* harness.awaitTerminal(2);
          yield* harness.offerAndWait(roster([], "00000000-0000-4000-8000-000000000307"));
          yield* harness.offerAndWait(
            claudeSdkFrame({
              ...wakeNotification,
              task_id: "idle-task",
              uuid: "00000000-0000-4000-8000-000000000308",
            }),
          );
          const late = yield* awaitBackgroundTasks({
            providerThread: harness.providerThread,
            taskIds: [WAKE_TASK_ID, "never-listed"],
            awaited: true,
          });
          assert.deepStrictEqual(late, { matched: [], unmatchedKind: "finished" });
          yield* harness.offerAndWait(wakeAssistant);
          assert.equal(harness.continuationRequests[0]?.backgroundResultContinuation, undefined);
        }).pipe(Effect.provide(layerAdapterTest)),
      ),
  );

  it.effect.each(["active-wake", "buffered-wake", "buffered-result", "resume"] as const)(
    "binds $0 root MCP calls to the exact attached continuation execution",
    (arrival) =>
      Effect.scoped(
        Effect.gen(function* () {
          const sessions = yield* McpProviderSessions.McpProviderSessions;
          const registrationStarted = yield* Deferred.make<void>();
          const allowRegistration = yield* Deferred.make<void>();
          const registeredWakeExecutions: Array<
            { readonly runId: RunId; readonly attemptId: RunAttemptId } | undefined
          > = [];
          const harness = yield* makeWakeHarnessWithOptions({ separateQueryMessages: true }).pipe(
            Effect.provideService(McpProviderSessions.McpProviderSessions, {
              ...sessions,
              registerExecution: (threadId, origin, execution, nativeOwner): Effect.Effect<void> =>
                Effect.gen(function* () {
                  if (origin.provider === "claude" && origin.toolUseId === "wake-barrier") {
                    yield* Deferred.succeed(registrationStarted, undefined);
                    yield* Deferred.await(allowRegistration);
                  }
                  yield* sessions.registerExecution(threadId, origin, execution, nativeOwner);
                  if (origin.provider === "claude" && origin.toolUseId === "wake-root") {
                    registeredWakeExecutions.push(yield* lookup(origin.toolUseId));
                  }
                }),
            }),
          );
          const config = {
            environmentId: EnvironmentId.make("env-wake-origin"),
            threadId: harness.threadId,
            providerInstanceId: ProviderInstanceId.make("claude"),
            providerSessionId: "credential-wake-origin",
            endpoint: "http://localhost/mcp",
            authorizationHeader: "Bearer test-wake-origin",
            browserToolsAvailable: true,
          };
          yield* sessions.set(config);
          const lookup = (id: string) =>
            sessions.resolveExecution({
              threadId: harness.threadId,
              providerSessionId: config.providerSessionId,
              authorizationHeader: config.authorizationHeader,
              metadata: { "claudecode/toolUseId": id },
            });
          const frame = (
            id: string,
            parentToolUseId: string | null = null,
            toolName = "mcp__t3-code__t3_thread_send",
          ) =>
            claudeSdkFrame({
              type: "assistant",
              message: {
                model: "claude-sonnet-4-6",
                id: `msg_${id}`,
                type: "message",
                role: "assistant",
                content: [{ type: "tool_use", id, name: toolName, input: {} }],
              },
              parent_tool_use_id: parentToolUseId,
              uuid: `frame-${id}`,
              session_id: WAKE_NATIVE_SESSION,
            });
          const makeInput = (ordinal: number) =>
            makeClaudeTestTurnInput({
              threadId: harness.threadId,
              providerThread: harness.providerThread,
              now,
              attemptId: RunAttemptId.make(`wake-origin-${ordinal}`),
              text: "Continue",
              attachments: [],
              providerTurnOrdinal: ordinal,
              ...(ordinal === 2 && arrival !== "resume"
                ? { messageCreatedBy: "agent", messageCreationSource: "provider" }
                : {}),
            });
          const now = yield* DateTime.now;
          const first = makeInput(1);
          yield* harness.runtime.startTurn(first);
          yield* harness.offerAndWait(
            claudeSdkFrame({ ...frame("first"), user_message_uuid: harness.promptUuid(0) }),
          );
          yield* harness.offerAndWait(turnOneResult);
          yield* harness.awaitTerminal(1);
          assert.isUndefined(yield* lookup("first"));
          const oldQueryMessages = harness.getOpenedMessages();
          if (oldQueryMessages === undefined) throw new Error("Expected an open native query");
          const hook = harness.getOpenedOptions()?.hooks?.PreToolUse?.[0]?.hooks[0];
          if (hook === undefined) throw new Error("Native T3 tools require a frame barrier");
          const invokeHook = (id: string) =>
            Effect.promise(() =>
              hook(
                {
                  hook_event_name: "PreToolUse",
                  session_id: WAKE_NATIVE_SESSION,
                  transcript_path: "/transcript.jsonl",
                  cwd: "/workspace",
                  tool_name: "mcp__t3-code__t3_thread_send",
                  tool_input: {},
                  tool_use_id: id,
                },
                undefined,
                { signal: new AbortController().signal },
              ),
            );
          const wake = {
            ...makeInput(2),
            ...(arrival === "resume" ? { resume: true as const } : {}),
          };
          const buffered = arrival === "buffered-wake" || arrival === "buffered-result";
          const rootHookStarted = yield* Deferred.make<void>();
          const rootDispatched = yield* Deferred.make<void>();
          const rootPermission = yield* Effect.gen(function* () {
            yield* Deferred.succeed(rootHookStarted, undefined);
            yield* invokeHook("wake-root");
            return yield* lookup("wake-root");
          }).pipe(
            Effect.tap(() => Deferred.succeed(rootDispatched, undefined)),
            Effect.forkScoped,
          );
          yield* Deferred.await(rootHookStarted);
          if (buffered) {
            yield* harness.offerAndWait(frame("wake-root"));
            if (arrival === "buffered-result") yield* harness.offerAndWait(wakeResult);
            assert.isUndefined(yield* lookup("wake-root"));
            assert.isFalse(yield* Deferred.isDone(rootDispatched));
          } else if (arrival === "active-wake") {
            yield* harness.offerAndWait(wakeTurnInit);
          }
          yield* harness.runtime.startTurn(wake);
          if (arrival === "resume") {
            assert.notStrictEqual(harness.getOpenedMessages(), oldQueryMessages);
            yield* harness.offerAndWait(frame("old-query"), undefined, oldQueryMessages);
            assert.isUndefined(yield* lookup("old-query"));
          }
          if (!buffered) yield* harness.offerAndWait(frame("wake-root"));
          const expected = { runId: wake.runId, attemptId: wake.attemptId };
          assert.deepEqual(registeredWakeExecutions, [expected]);
          const rootExecution = yield* Fiber.join(rootPermission);
          if (arrival === "buffered-result") {
            yield* harness.awaitTerminal(2);
            assert.isUndefined(yield* lookup("wake-root"));
            return;
          }
          assert.deepEqual(rootExecution, expected);
          assert.deepEqual(yield* lookup("wake-root"), expected);

          const dispatched = yield* Deferred.make<void>();
          const permission = yield* invokeHook("wake-barrier").pipe(
            Effect.andThen(() => lookup("wake-barrier")),
            Effect.tap(() => Deferred.succeed(dispatched, undefined)),
            Effect.forkScoped,
          );
          const consume = yield* harness
            .offerAndWait(frame("wake-barrier"))
            .pipe(Effect.forkScoped);
          yield* Deferred.await(registrationStarted);
          assert.isFalse(yield* Deferred.isDone(dispatched));
          assert.isUndefined(yield* lookup("wake-barrier"));
          yield* Deferred.succeed(allowRegistration, undefined);
          assert.deepEqual(yield* Fiber.join(permission), expected);
          yield* Fiber.join(consume);
          yield* harness.offerAndWait(
            claudeSdkFrame({ ...frame("foreign-wake"), session_id: "foreign-native-session" }),
          );
          assert.isUndefined(yield* lookup("foreign-wake"));
          yield* harness.offerAndWait(frame("wake-launch", null, "Agent"));
          yield* harness.offerAndWait(
            makeSubagentTaskStartedFrame({
              taskId: "native-wake-child",
              toolUseId: "wake-launch",
              uuid: "00000000-0000-4000-8000-000000000781",
            }),
          );
          yield* harness.offerAndWait(frame("wake-child", "wake-launch"));
          const child = yield* lookup("wake-child");
          assert.deepEqual({ runId: child?.runId, attemptId: child?.attemptId }, expected);
          yield* harness.offerAndWait(wakeResult);
          yield* harness.awaitTerminal(2);
          assert.isUndefined(yield* lookup("wake-root"));
          assert.isUndefined(yield* lookup("wake-barrier"));
          yield* invokeHook("wake-child");
          yield* harness.offerAndWait(
            makeSubagentNotificationFrame({
              taskId: "native-wake-child",
              toolUseId: "wake-launch",
              summary: "Done",
              uuid: "00000000-0000-4000-8000-000000000782",
            }),
          );
          assert.isUndefined(yield* lookup("wake-child"));
          yield* harness.offerAndWait(frame("ended-child", "wake-launch"));
          assert.isUndefined(yield* lookup("ended-child"));
        }),
      ).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each([
    "root",
    "root-steer-started",
    "root-steer-echo",
    "independent",
    "root-result-only",
    "local",
    "remote",
    "remote-disposed",
    "remote-settled",
  ] as const)(
    "binds $0 MCP tool IDs only after verified prompt ownership and ends them at the native result",
    (ownership) =>
      Effect.scoped(
        Effect.gen(function* () {
          const sessions = yield* McpProviderSessions.McpProviderSessions;
          const registrationStarted = yield* Deferred.make<void>();
          const allowRegistration = yield* Deferred.make<void>();
          const childRegistrationStarted = yield* Deferred.make<void>();
          const allowChildRegistration = yield* Deferred.make<void>();
          const harness = yield* makeWakeHarness.pipe(
            Effect.provideService(McpProviderSessions.McpProviderSessions, {
              ...sessions,
              registerExecution: (threadId, origin, execution, nativeOwner) =>
                Effect.gen(function* () {
                  if (origin.provider === "claude" && origin.toolUseId === "a") {
                    yield* Deferred.succeed(registrationStarted, undefined);
                    yield* Deferred.await(allowRegistration);
                  }
                  if (origin.provider === "claude" && origin.toolUseId === "child-early") {
                    yield* Deferred.succeed(childRegistrationStarted, undefined);
                    yield* Deferred.await(allowChildRegistration);
                  }
                  yield* sessions.registerExecution(threadId, origin, execution, nativeOwner);
                }),
            }),
          );
          const config = {
            environmentId: EnvironmentId.make("env-origin"),
            threadId: harness.threadId,
            providerInstanceId: ProviderInstanceId.make("claude"),
            providerSessionId: "credential-origin",
            endpoint: "http://localhost/mcp",
            authorizationHeader: "Bearer test-origin",
            browserToolsAvailable: true,
          };
          yield* sessions.set(config);
          const lookup = (id: string) =>
            sessions.resolveExecution({
              threadId: harness.threadId,
              providerSessionId: config.providerSessionId,
              authorizationHeader: config.authorizationHeader,
              metadata: { "claudecode/toolUseId": id },
            });
          const expectChildExecution = Effect.fnUntraced(function* (
            id: string,
            expected: { readonly runId: RunId; readonly attemptId: RunAttemptId },
          ) {
            const execution = yield* lookup(id);
            assert.deepEqual(
              { runId: execution?.runId, attemptId: execution?.attemptId },
              expected,
            );
            return execution;
          });
          const frame = (
            id: string,
            promptUuid?: string,
            parentToolUseId: string | null = null,
            toolName = "mcp__t3-code__t3_thread_read",
          ) =>
            claudeSdkFrame({
              type: "assistant",
              message: {
                model: "claude-sonnet-4-6",
                id: `msg_${id}`,
                type: "message",
                role: "assistant",
                content: [
                  {
                    type: "tool_use",
                    id,
                    name: toolName,
                    input:
                      toolName === "SendMessage"
                        ? { to: "native-child-a", message: "Audit again." }
                        : {},
                  },
                ],
              },
              parent_tool_use_id: parentToolUseId,
              uuid: "00000000-0000-4000-8000-000000000791",
              session_id: WAKE_NATIVE_SESSION,
              ...(promptUuid === undefined ? {} : { user_message_uuid: promptUuid }),
            });
          const first = makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("origin-a"),
            text: "First",
            attachments: [],
          });
          yield* harness.runtime.startTurn({
            ...first,
            appThread: {
              ...first.appThread,
              ...(ownership.startsWith("root")
                ? {}
                : ownership === "independent"
                  ? {
                      lineage: {
                        rootThreadId: harness.threadId,
                        parentThreadId: null,
                        relationshipToParent: null,
                        independent: true,
                      },
                    }
                  : ownership === "local"
                    ? {
                        lineage: {
                          rootThreadId: ThreadId.make("parent"),
                          parentThreadId: ThreadId.make("parent"),
                          relationshipToParent: "subagent" as const,
                        },
                      }
                    : {
                        remoteDelegations: [
                          {
                            parentEnvironmentId: EnvironmentId.make("remote-parent"),
                            parentThreadId: ThreadId.make("parent"),
                            sourceTaskId: NodeId.make("remote-task"),
                            delegationId: "remote-delegation",
                            linkSessionId: "remote-link",
                            stage:
                              ownership === "remote-disposed"
                                ? ("disposed" as const)
                                : ownership === "remote-settled"
                                  ? ("settled" as const)
                                  : ("active" as const),
                          },
                        ],
                      }),
            },
          });
          yield* harness.offerAndWait(frame("unknown"));
          assert.isUndefined(yield* lookup("unknown"));
          const preToolUse = harness.getOpenedOptions()?.hooks?.PreToolUse?.[0];
          assert.match("mcp__t3-code__t3_thread_read", new RegExp(preToolUse?.matcher ?? "^$"));
          assert.match("mcp__t3-code__watch_pull_request", new RegExp(preToolUse?.matcher ?? "^$"));
          assert.notMatch("mcp__other__t3_thread_list", new RegExp(preToolUse?.matcher ?? "^$"));
          for (const name of ["t3_thread_list", "preview_snapshot", "device_open", "html_render"]) {
            assert.notMatch(`mcp__t3-code__${name}`, new RegExp(preToolUse?.matcher ?? "^$"));
          }
          const hook = preToolUse?.hooks[0];
          if (hook === undefined)
            throw new Error("Native T3 tools require a pre-dispatch frame barrier");
          const invokeHook = (id: string) =>
            Effect.promise(() =>
              hook(
                {
                  hook_event_name: "PreToolUse",
                  session_id: WAKE_NATIVE_SESSION,
                  transcript_path: "/transcript.jsonl",
                  cwd: "/workspace",
                  tool_name: "mcp__t3-code__t3_thread_read",
                  tool_input: {},
                  tool_use_id: id,
                },
                undefined,
                { signal: new AbortController().signal },
              ),
            );
          // A consumed frame with no prompt identity must finish the barrier without borrowing a run.
          yield* invokeHook("unknown");
          assert.isUndefined(yield* lookup("unknown"));
          if (ownership === "root-result-only") {
            for (const [id, state, commandUuid, sessionId] of [
              ["ack-only", "accepted", harness.promptUuid(0), WAKE_NATIVE_SESSION],
              ["foreign-start", "started", "foreign-prompt", WAKE_NATIVE_SESSION],
              ["foreign-session", "started", harness.promptUuid(0), "foreign-session"],
            ] as const) {
              yield* harness.offerAndWait(
                claudeSdkFrame({
                  type: "command_lifecycle",
                  command_uuid: commandUuid,
                  state,
                  uuid: "00000000-0000-4000-8000-000000000790",
                  session_id: sessionId,
                }),
              );
              yield* harness.offerAndWait(frame(id));
              yield* invokeHook(id);
              assert.isUndefined(yield* lookup(id));
            }
            yield* harness.offerAndWait(
              claudeSdkFrame({
                type: "command_lifecycle",
                command_uuid: harness.promptUuid(0),
                state: "started",
                uuid: "00000000-0000-4000-8000-000000000798",
                session_id: WAKE_NATIVE_SESSION,
              }),
            );
          }
          const hookStarted = yield* Deferred.make<void>();
          const dispatched = yield* Deferred.make<void>();
          const permission = yield* Effect.gen(function* () {
            yield* Deferred.succeed(hookStarted, undefined);
            yield* invokeHook("a");
            const execution = yield* lookup("a");
            yield* Deferred.succeed(dispatched, undefined);
            return execution;
          }).pipe(Effect.forkScoped);
          yield* Deferred.await(hookStarted);
          const consumeFrame = yield* harness
            .offerAndWait(
              frame(
                "a",
                ownership === "root-result-only" ? undefined : harness.promptUuid(0),
                null,
                "mcp__t3-code__t3_thread_read",
              ),
            )
            .pipe(Effect.forkScoped);
          yield* Deferred.await(registrationStarted);
          assert.isFalse(yield* Deferred.isDone(dispatched));
          assert.isUndefined(yield* lookup("a"));
          yield* Deferred.succeed(allowRegistration, undefined);
          assert.deepEqual(yield* Fiber.join(permission), {
            runId: first.runId,
            attemptId: first.attemptId,
          });
          yield* Fiber.join(consumeFrame);
          assert.deepEqual(yield* lookup("a"), { runId: first.runId, attemptId: first.attemptId });
          yield* harness.offerAndWait(frame("a-later"));
          assert.deepEqual(yield* lookup("a-later"), {
            runId: first.runId,
            attemptId: first.attemptId,
          });
          yield* harness.offerAndWait(frame("launch-a", undefined, null, "Agent"));
          yield* harness.offerAndWait(frame("child-early", undefined, "launch-a"));
          assert.isUndefined(yield* lookup("child-early"));
          const childDispatched = yield* Deferred.make<void>();
          const childPermission = yield* Effect.gen(function* () {
            yield* invokeHook("child-early");
            const execution = yield* lookup("child-early");
            yield* Deferred.succeed(childDispatched, undefined);
            return execution;
          }).pipe(Effect.forkScoped);
          const startChild = yield* harness
            .offerAndWait(
              makeSubagentTaskStartedFrame({
                taskId: "native-child-a",
                toolUseId: "launch-a",
                uuid: "00000000-0000-4000-8000-000000000794",
              }),
            )
            .pipe(Effect.forkScoped);
          yield* Deferred.await(childRegistrationStarted);
          assert.isFalse(yield* Deferred.isDone(childDispatched));
          assert.isUndefined(yield* lookup("child-early"));
          yield* Deferred.succeed(allowChildRegistration, undefined);
          const earlyChildExecution = yield* Fiber.join(childPermission);
          assert.deepEqual(
            { runId: earlyChildExecution?.runId, attemptId: earlyChildExecution?.attemptId },
            { runId: first.runId, attemptId: first.attemptId },
          );
          yield* Fiber.join(startChild);
          yield* expectChildExecution("child-early", {
            runId: first.runId,
            attemptId: first.attemptId,
          });
          yield* harness.offerAndWait(frame("child-a", undefined, "launch-a"));
          yield* expectChildExecution("child-a", {
            runId: first.runId,
            attemptId: first.attemptId,
          });
          yield* harness.offerAndWait(frame("child-unknown", undefined, "forged-launch"));
          assert.isUndefined(yield* lookup("child-unknown"));
          yield* harness.offerAndWait(
            claudeSdkFrame({
              ...makeResultFrame({ uuid: "00000000-0000-4000-8000-000000000792", result: "Done" }),
              user_message_uuid: harness.promptUuid(0),
            }),
          );
          yield* harness.awaitTerminal(1);
          assert.isUndefined(yield* lookup("a"));
          // Root completion must keep an already consumed background child frame's barrier.
          yield* invokeHook("child-a");
          yield* expectChildExecution("child-a", {
            runId: first.runId,
            attemptId: first.attemptId,
          });
          const second = makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("origin-b"),
            text: "Second",
            attachments: [],
            providerTurnOrdinal: 2,
          });
          yield* harness.runtime.startTurn(second);
          yield* harness.offerAndWait(frame("wake"));
          assert.isUndefined(yield* lookup("wake"));
          if (ownership === "root-result-only") {
            // The first result established result_only mode; the next call still needs a start signal.
            yield* harness.offerAndWait(
              claudeSdkFrame({
                type: "command_lifecycle",
                command_uuid: harness.promptUuid(1),
                state: "started",
                uuid: "00000000-0000-4000-8000-000000000787",
                session_id: WAKE_NATIVE_SESSION,
              }),
            );
          }
          yield* harness.offerAndWait(
            frame("b", ownership === "root-result-only" ? undefined : harness.promptUuid(1)),
          );
          assert.deepEqual(yield* lookup("b"), {
            runId: second.runId,
            attemptId: second.attemptId,
          });
          if (ownership === "root-steer-started" || ownership === "root-steer-echo") {
            const idAllocator = yield* IdAllocator.IdAllocatorV2;
            yield* harness.runtime.steerTurn({
              threadId: harness.threadId,
              runId: second.runId,
              providerThread: harness.providerThread,
              providerTurnId: idAllocator.derive.providerTurn({
                driver: ClaudeAdapter.CLAUDE_PROVIDER,
                nativeTurnId: `turn:${second.attemptId}`,
              }),
              message: {
                createdBy: "user",
                creationSource: "web",
                messageId: MessageId.make("message-origin-steer"),
                text: "Keep working on the same request.",
                attachments: [],
              },
            });
            yield* harness.offerAndWait(
              ownership === "root-steer-started"
                ? claudeSdkFrame({
                    type: "command_lifecycle",
                    command_uuid: harness.promptUuid(2),
                    state: "started",
                    uuid: "00000000-0000-4000-8000-000000000786",
                    session_id: WAKE_NATIVE_SESSION,
                  })
                : frame("steer-echo", harness.promptUuid(2)),
            );
            yield* harness.offerAndWait(frame("after-steer"));
            yield* invokeHook("after-steer");
            assert.deepEqual(yield* lookup("after-steer"), {
              runId: second.runId,
              attemptId: second.attemptId,
            });
          }
          yield* harness.offerAndWait(frame("child-a-later", undefined, "launch-a"));
          yield* expectChildExecution("child-a-later", {
            runId: first.runId,
            attemptId: first.attemptId,
          });
          yield* harness.offerAndWait(
            claudeSdkFrame({
              ...frame("foreign-child", undefined, "launch-a"),
              session_id: "foreign-native-session",
            }),
          );
          assert.isUndefined(yield* lookup("foreign-child"));
          yield* harness.offerAndWait(
            makeSubagentNotificationFrame({
              taskId: "native-child-a",
              toolUseId: "launch-a",
              summary: "Done",
              uuid: "00000000-0000-4000-8000-000000000795",
            }),
          );
          assert.isUndefined(yield* lookup("child-a"));
          assert.isUndefined(yield* lookup("child-a-later"));
          yield* harness.offerAndWait(frame("old-child", undefined, "launch-a"));
          assert.isUndefined(yield* lookup("old-child"));
          yield* harness.offerAndWait(frame("resume-a", undefined, null, "SendMessage"));
          yield* harness.offerAndWait(frame("resumed-child-early", undefined, "launch-a"));
          assert.isUndefined(yield* lookup("resumed-child-early"));
          const resumePermission = yield* invokeHook("resumed-child-early").pipe(
            Effect.andThen(() => lookup("resumed-child-early")),
            Effect.forkScoped,
          );
          yield* harness.offerAndWait(
            makeSubagentTaskStartedFrame({
              taskId: "native-child-a",
              toolUseId: "resume-a",
              uuid: "00000000-0000-4000-8000-000000000796",
            }),
          );
          const earlyResumedExecution = yield* Fiber.join(resumePermission);
          assert.deepEqual(
            { runId: earlyResumedExecution?.runId, attemptId: earlyResumedExecution?.attemptId },
            { runId: second.runId, attemptId: second.attemptId },
          );
          yield* harness.offerAndWait(frame("resumed-child-original", undefined, "launch-a"));
          yield* harness.offerAndWait(frame("resumed-child-current", undefined, "resume-a"));
          yield* expectChildExecution("resumed-child-original", {
            runId: second.runId,
            attemptId: second.attemptId,
          });
          yield* expectChildExecution("resumed-child-current", {
            runId: second.runId,
            attemptId: second.attemptId,
          });
          yield* harness.offerAndWait(frame("child-a", undefined, "launch-a"));
          assert.isUndefined(yield* lookup("child-a"));
          yield* harness.offerAndWait(
            makeSubagentNotificationFrame({
              taskId: "native-child-a",
              toolUseId: "resume-a",
              summary: "Done again",
              uuid: "00000000-0000-4000-8000-000000000797",
            }),
          );
          assert.isUndefined(yield* lookup("resumed-child-original"));
          assert.isUndefined(yield* lookup("resumed-child-current"));
          yield* harness.offerAndWait(
            makeSubagentTaskStartedFrame({
              taskId: "native-child-a",
              toolUseId: "unverified-resume",
              uuid: "00000000-0000-4000-8000-000000000789",
            }),
          );
          yield* harness.offerAndWait(frame("launch-a", undefined, null, "Agent"));
          yield* harness.offerAndWait(
            claudeSdkFrame({
              type: "system",
              subtype: "task_progress",
              task_id: "native-child-a",
              tool_use_id: "launch-a",
              description: "Still auditing.",
              uuid: "00000000-0000-4000-8000-000000000788",
              session_id: WAKE_NATIVE_SESSION,
            }),
          );
          for (const parentId of ["launch-a", "unverified-resume"]) {
            const id = `unowned-${parentId}`;
            yield* harness.offerAndWait(frame(id, undefined, parentId));
            yield* invokeHook(id);
            assert.isUndefined(yield* lookup(id));
          }
          yield* harness.offerAndWait(frame("foreign", "00000000-0000-4000-8000-000000000799"));
          assert.isUndefined(yield* lookup("foreign"));
          yield* harness.offerAndWait(frame("foreign-next"));
          assert.isUndefined(yield* lookup("foreign-next"));
          assert.isUndefined(yield* lookup("a"));
          yield* harness.offerAndWait(
            claudeSdkFrame({
              ...makeResultFrame({ uuid: "00000000-0000-4000-8000-000000000793", result: "Done" }),
              user_message_uuid: harness.promptUuid(1),
            }),
          );
          yield* harness.awaitTerminal(2);
          assert.isUndefined(yield* lookup("b"));
        }).pipe(Effect.provide(layerAdapterTest)),
      ),
  );

  it.effect("buffers wake output and requests a single continuation run", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarness;
      const now = yield* DateTime.now;

      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-claude-wake-1"),
          text: "Run the build in the background.",
          attachments: [],
        }),
      );
      yield* Queue.offer(harness.sdkMessages, wakeTaskStarted);
      yield* Queue.offer(harness.sdkMessages, turnOneResult);
      yield* harness.awaitTerminal(1);
      assert.equal(harness.terminalEvents()[0]?.status, "completed");
      assert.isTrue(yield* harness.hasPendingBackgroundWork);
      assert.lengthOf(harness.continuationRequests, 0);

      yield* harness.offerAndWait(wakeNotification);
      assert.lengthOf(harness.continuationRequests, 0);
      assert.isFalse(yield* harness.hasPendingBackgroundWork);

      yield* Queue.offer(harness.sdkMessages, wakeAssistant);
      yield* harness.awaitContinuation(1);
      assert.equal(harness.continuationRequests[0]?.threadId, harness.threadId);
      assert.equal(harness.continuationRequests[0]?.providerThreadId, harness.providerThread.id);
      assert.equal(harness.continuationRequests[0]?.driver, ClaudeAdapter.CLAUDE_PROVIDER);
      assert.equal(harness.continuationRequests[0]?.detail, WAKE_SUMMARY);

      yield* harness.offerAndWait(wakeResult);
      assert.lengthOf(harness.continuationRequests, 1);
      assert.lengthOf(harness.terminalEvents(), 1);
      assert.isTrue(yield* harness.hasPendingBackgroundWork);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each(["clearIfCurrent", "onRunEndedWithoutStarting"] as const)(
    "offers a later wake after an earlier wake's continuation dispatch failed (%s)",
    (retire) =>
      Effect.gen(function* () {
        const SECOND_TASK_ID = "b2ndwake";
        const SECOND_TOOL_USE_ID = "toolu_second_wake";
        const SECOND_SUMMARY = 'Background command "Second sleep" completed (exit code 0)';
        const harness = yield* makeWakeHarness;
        const mcp = yield* makeWakeMcpBarrier(harness);
        const now = yield* DateTime.now;

        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-claude-wake-dispatch-failed-1"),
            text: "Run two builds in the background.",
            attachments: [],
          }),
        );
        yield* Queue.offer(harness.sdkMessages, wakeTaskStarted);
        yield* Queue.offer(
          harness.sdkMessages,
          claudeSdkFrame({
            ...wakeTaskStarted,
            task_id: SECOND_TASK_ID,
            tool_use_id: SECOND_TOOL_USE_ID,
            description: "Second sleep",
            uuid: "00000000-0000-4000-8000-000000000121",
          }),
        );
        yield* Queue.offer(harness.sdkMessages, turnOneResult);
        yield* harness.awaitTerminal(1);

        yield* harness.offerAndWait(wakeNotification);
        yield* harness.offerAndWait(wakeTurnInit);
        assert.lengthOf(harness.continuationRequests, 1);
        yield* harness.offerAndWait(wakeAssistant);
        const held = yield* mcp.hold("retired-wake-root");
        assert.isFalse(yield* Deferred.isDone(held.released));

        // A failed dispatch never attaches the wake turn; retirement must unblock its tool.
        const failed = harness.continuationRequests[0]!;
        assert.isDefined(failed.clearIfCurrent);
        assert.isDefined(failed.onRunEndedWithoutStarting);
        yield* failed[retire]!();
        assert.isUndefined(yield* Fiber.join(held.permission));
        assert.isUndefined(yield* mcp.lookup("retired-wake-root"));
        const dropped = yield* mcp.hold("retired-wake-dropped-root");
        assert.isUndefined(yield* Fiber.join(dropped.permission));
        assert.isUndefined(yield* mcp.lookup("retired-wake-dropped-root"));
        yield* harness.offerAndWait(wakeResult);
        yield* harness.until(
          () =>
            !(
              providerThreadRosterEvents(harness.events).at(-1)?.providerThread
                .pendingBackgroundTasks ?? []
            ).some((task) => task.taskId === WAKE_TASK_ID),
        );

        yield* harness.offerAndWait(
          claudeSdkFrame({
            ...wakeNotification,
            task_id: SECOND_TASK_ID,
            tool_use_id: SECOND_TOOL_USE_ID,
            output_file: `/tmp/claude-replay/tasks/${SECOND_TASK_ID}.output`,
            summary: SECOND_SUMMARY,
            uuid: "00000000-0000-4000-8000-000000000123",
          }),
        );
        yield* harness.offerAndWait(
          claudeSdkFrame({ ...wakeTurnInit, uuid: "00000000-0000-4000-8000-000000000124" }),
        );
        assert.lengthOf(harness.continuationRequests, 2);
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect(
    "uses task_started as an incremental roster fallback and clears internal work on empty snapshot",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const harness = yield* makeWakeHarness;
          const now = yield* DateTime.now;
          const emptyRoster = claudeSdkFrame({
            type: "system",
            subtype: "background_tasks_changed",
            tasks: [],
            uuid: "00000000-0000-4000-8000-000000000202",
            session_id: WAKE_NATIVE_SESSION,
          });

          yield* harness.runtime.startTurn(
            makeClaudeTestTurnInput({
              threadId: harness.threadId,
              providerThread: harness.providerThread,
              now,
              attemptId: RunAttemptId.make("attempt-claude-roster-fallback"),
              text: "Run the build in the background.",
              attachments: [],
            }),
          );
          yield* Queue.offer(
            harness.sdkMessages,
            claudeSdkFrame({
              type: "assistant",
              message: {
                model: "claude-sonnet-4-6",
                id: "msg_background_command",
                type: "message",
                role: "assistant",
                content: [
                  {
                    type: "tool_use",
                    id: WAKE_TOOL_USE_ID,
                    name: "Bash",
                    input: {
                      command: "python3 audit.py > audit.log 2>&1",
                      run_in_background: true,
                    },
                  },
                ],
              },
              parent_tool_use_id: null,
              uuid: "background-command-launch",
              session_id: WAKE_NATIVE_SESSION,
            }),
          );
          yield* Queue.offer(harness.sdkMessages, wakeTaskStarted);
          yield* Queue.offer(harness.sdkMessages, turnOneResult);
          yield* harness.awaitTerminal(1);

          const afterStart = providerThreadRosterEvents(harness.events).filter(
            (event) => (event.providerThread.pendingBackgroundTasks?.length ?? 0) > 0,
          );
          assert.isAtLeast(afterStart.length, 1);
          assert.equal(
            (afterStart.at(-1)?.providerThread.pendingBackgroundTasks ?? [])[0]?.taskId,
            WAKE_TASK_ID,
          );

          const command = harness.events.find(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.type === "command_execution" &&
              event.turnItem.nativeItemRef?.nativeId === WAKE_TOOL_USE_ID,
          );
          assert.equal(command?.type, "turn_item.updated");
          if (command?.type !== "turn_item.updated") return;
          const details = {
            command: "python3 audit.py > audit.log 2>&1",
            itemId: command.turnItem.id,
          };
          assert.deepInclude(
            afterStart.at(-1)?.providerThread.pendingBackgroundTasks?.[0],
            details,
          );
          yield* harness.offerAndWait(
            claudeSdkFrame({
              type: "system",
              subtype: "background_tasks_changed",
              tasks: [{ task_id: WAKE_TASK_ID, task_type: "local_bash", description: "Audit" }],
              uuid: "background-command-snapshot",
              session_id: WAKE_NATIVE_SESSION,
            }),
          );
          assert.deepInclude(
            providerThreadRosterEvents(harness.events).at(-1)?.providerThread
              .pendingBackgroundTasks?.[0],
            details,
          );

          yield* Queue.offer(
            harness.sdkMessages,
            claudeSdkFrame({
              type: "system",
              subtype: "background_tasks_changed",
              tasks: [
                {
                  task_id: "subagent-shell",
                  task_type: "local_bash",
                  description: "sleep 150",
                  parent_task_id: "agent-1",
                },
              ],
              uuid: "00000000-0000-4000-8000-000000000203",
              session_id: WAKE_NATIVE_SESSION,
            }),
          );
          yield* harness.until(() =>
            providerThreadRosterEvents(harness.events).some(
              (event) =>
                event.providerThread.pendingBackgroundTasks?.[0]?.parentTaskId === "agent-1",
            ),
          );

          yield* harness.offerAndWait(emptyRoster);
          assert.include(
            (
              providerThreadRosterEvents(harness.events).at(-1)?.providerThread
                .pendingBackgroundTasks ?? []
            ).map((task) => task.taskId),
            WAKE_TASK_ID,
          );
          assert.isFalse(yield* harness.hasPendingBackgroundWork);
        }).pipe(Effect.provide(layerAdapterTest)),
      ),
  );

  it.effect.each([
    false,
    true,
    "mixed",
    "mixed-after-offer",
    "mixed-wake-first",
    "mixed-during-drain",
    "mixed-same-origin-after-offer",
    "mixed-same-origin-during-drain",
    "mixed-same-origin-release-one",
    "mixed-same-origin-release-all",
    "mixed-same-origin-release-text-one",
    "mixed-same-origin-release-text-all",
    "stopped",
    "stopped-interrupted",
  ] as const)(
    "buffers wake output and requests a single continuation run (awaited: %s)",
    (awaited) =>
      Effect.scoped(
        Effect.gen(function* () {
          const mixed = typeof awaited === "string" && awaited.startsWith("mixed");
          const sameOrigin = typeof awaited === "string" && awaited.includes("same-origin");
          const duringDrain =
            awaited === "mixed-during-drain" || awaited === "mixed-same-origin-during-drain";
          const release = typeof awaited === "string" && awaited.includes("release-");
          const releaseText = release && awaited.includes("-text-");
          const releaseAll = release && awaited.endsWith("-all");
          const wakeFirst = awaited === "mixed-wake-first" || releaseText;
          const admittedA =
            !release && (awaited === "mixed-after-offer" || duringDrain || sameOrigin);
          const initialTerminals = mixed && !sameOrigin ? 2 : 1;
          const stopped = awaited === "stopped" || awaited === "stopped-interrupted";
          const harness = yield* makeWakeHarness;
          const now = yield* DateTime.now;

          const turnInput = makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-claude-wake-1"),
            text: "Run the build in the background.",
            attachments: [],
          });
          yield* harness.runtime.startTurn(turnInput);
          yield* harness.offerAndWait(wakeTaskStarted);
          if (awaited)
            yield* harness.runtime.awaitBackgroundTasks!({
              providerThread: harness.providerThread,
              taskIds: [WAKE_TASK_ID],
              awaited: true,
            });
          if (!sameOrigin) {
            yield* Queue.offer(harness.sdkMessages, turnOneResult);
            yield* harness.awaitTerminal(1);
            assert.equal(harness.terminalEvents()[0]?.status, "completed");
            assert.isTrue(yield* harness.hasPendingBackgroundWork);
          }
          assert.lengthOf(harness.continuationRequests, 0);
          let secondInput = turnInput;
          if (mixed) {
            if (!sameOrigin) {
              secondInput = makeClaudeTestTurnInput({
                threadId: harness.threadId,
                providerThread: harness.providerThread,
                now,
                attemptId: RunAttemptId.make("mixed-second-origin"),
                text: "Second background command",
                attachments: [],
              });
              yield* harness.runtime.startTurn(secondInput);
            }
            yield* harness.offerAndWait(
              claudeSdkFrame({
                ...wakeTaskStarted,
                task_id: "mixed-second-task",
                uuid: "00000000-0000-4000-8000-000000000580",
              }),
            );
            yield* harness.runtime.awaitBackgroundTasks!({
              providerThread: harness.providerThread,
              taskIds: ["mixed-second-task"],
              awaited: true,
            });
            yield* harness.offerAndWait(
              claudeSdkFrame({
                ...wakeTaskStarted,
                task_id: "mixed-unreported-task",
                tool_use_id: "mixed-unreported-tool",
                uuid: "00000000-0000-4000-8000-000000000599",
              }),
            );
            yield* harness.runtime.awaitBackgroundTasks!({
              providerThread: harness.providerThread,
              taskIds: ["mixed-unreported-task"],
              awaited: true,
            });
            yield* harness.offerAndWait(
              claudeSdkFrame({ ...turnOneResult, uuid: "00000000-0000-4000-8000-000000000581" }),
            );
            yield* harness.awaitTerminal(initialTerminals);
          }

          if (awaited) {
            yield* harness.offerAndWait(
              claudeSdkFrame({
                type: "system",
                subtype: "background_tasks_changed",
                tasks: [],
                uuid: "00000000-0000-4000-8000-000000000579",
                session_id: WAKE_NATIVE_SESSION,
              }),
            );
            while (true) {
              const { providerThread } = yield* Queue.take(harness.providerThreadReceipts);
              if (providerThread.owedBackgroundResults?.length !== (mixed ? 3 : 1)) continue;
              assert.deepStrictEqual(
                providerThread.pendingBackgroundTasks?.map((task) => task.taskId),
                [WAKE_TASK_ID, ...(mixed ? ["mixed-second-task", "mixed-unreported-task"] : [])],
              );
              assert.deepStrictEqual(providerThread.owedBackgroundResults, [
                { taskId: WAKE_TASK_ID, originRunId: turnInput.runId },
                ...(mixed
                  ? [
                      { taskId: "mixed-second-task", originRunId: secondInput.runId },
                      { taskId: "mixed-unreported-task", originRunId: secondInput.runId },
                    ]
                  : []),
              ]);
              break;
            }
          }
          const secondNotification = claudeSdkFrame({
            ...wakeNotification,
            task_id: "mixed-second-task",
            output_file: "/tmp/claude-replay/tasks/mixed-second-task.output",
            summary: "Second origin completed its checks",
            uuid: "00000000-0000-4000-8000-000000000582",
          });
          if (wakeFirst) {
            yield* harness.offerAndWait(wakeTurnInit);
            assert.lengthOf(harness.continuationRequests, 1);
          }
          yield* harness.offerAndWait(
            stopped ? claudeSdkFrame({ ...wakeNotification, status: "stopped" }) : wakeNotification,
          );
          assert.lengthOf(harness.continuationRequests, wakeFirst ? 1 : 0);
          if (admittedA) {
            yield* harness.offerAndWait(wakeAssistant);
            yield* harness.awaitContinuation(1);
          }
          if (!admittedA && !wakeFirst) assert.isFalse(yield* harness.hasPendingBackgroundWork);

          if (mixed && !duringDrain) yield* harness.offerAndWait(secondNotification);
          yield* harness.offerAndWait(wakeAssistant);
          yield* harness.awaitContinuation(1);
          if (release) {
            const drain = Effect.gen(function* () {
              yield* harness.runtime.startTurn(
                makeClaudeTestTurnInput({
                  threadId: harness.threadId,
                  providerThread: harness.providerThread,
                  now,
                  attemptId: RunAttemptId.make("release-buffer-drain"),
                  text: "Background task completed.",
                  attachments: [],
                  providerTurnOrdinal: 2,
                  messageCreatedBy: "agent",
                  messageCreationSource: "provider",
                }),
              );
              yield* harness.offerAndWait(
                claudeSdkFrame({ ...wakeResult, result: "RELEASE_NATIVE_FINAL" }),
              );
              yield* harness.awaitTerminal(2);
            });
            if (releaseText) yield* drain;
            const request = harness.continuationRequests.at(-1)!;
            assert.deepStrictEqual(request.backgroundResultContinuation?.taskIds, [
              WAKE_TASK_ID,
              "mixed-second-task",
            ]);
            const count = harness.continuationRequests.length;
            const released = releaseAll ? [WAKE_TASK_ID, "mixed-second-task"] : [WAKE_TASK_ID];
            assert.deepStrictEqual(
              (yield* harness.runtime.awaitBackgroundTasks!({
                providerThread: harness.providerThread,
                taskIds: released,
                awaited: false,
              })).matched,
              released,
            );
            let dispatched = false;
            assert.isTrue(
              Option.isNone(
                yield* request.dispatchIfCurrent!(
                  Effect.sync(() => {
                    dispatched = true;
                  }),
                ),
              ),
            );
            assert.isFalse(dispatched);
            const reoffered = !releaseText || !releaseAll;
            assert.lengthOf(harness.continuationRequests, count + (reoffered ? 1 : 0));
            assert.isTrue(Option.isNone(yield* request.dispatchIfCurrent!(Effect.void)));
            assert.lengthOf(harness.continuationRequests, count + (reoffered ? 1 : 0));
            if (reoffered) {
              const replacement = harness.continuationRequests.at(-1)!;
              assert.deepStrictEqual(
                replacement.backgroundResultContinuation,
                releaseAll
                  ? undefined
                  : {
                      providerThreadId: harness.providerThread.id,
                      originRunId: turnInput.runId,
                      taskIds: ["mixed-second-task"],
                    },
              );
              if (replacement.dispatchIfCurrent !== undefined) {
                assert.isTrue(Option.isSome(yield* replacement.dispatchIfCurrent(Effect.void)));
                assert.isTrue(Option.isNone(yield* replacement.dispatchIfCurrent(Effect.void)));
              }
              if (releaseText) assert.include(replacement.detail!, "RELEASE_NATIVE_FINAL");
            }
            if (!releaseText) {
              yield* drain;
              assert.lengthOf(harness.continuationRequests, count + 1);
              yield* harness.offerAndWait(
                claudeSdkFrame({
                  ...wakeNotification,
                  task_id: "mixed-unreported-task",
                  tool_use_id: "mixed-unreported-tool",
                  uuid: "00000000-0000-4000-8000-000000000601",
                }),
              );
              yield* harness.offerAndWait(
                makeAssistantTextFrame({
                  uuid: "00000000-0000-4000-8000-000000000602",
                  text: "NEXT_NATIVE_WAKE",
                }),
              );
              assert.lengthOf(harness.continuationRequests, count + 2);
              yield* harness.awaitContinuation(count + 2);
              assert.deepStrictEqual(
                harness.continuationRequests.at(-1)!.backgroundResultContinuation,
                {
                  providerThreadId: harness.providerThread.id,
                  originRunId: turnInput.runId,
                  taskIds: ["mixed-unreported-task"],
                },
              );
            }
            return;
          }
          if (mixed) {
            assert.lengthOf(harness.continuationRequests, 1);
            if (admittedA) {
              assert.equal(
                harness.continuationRequests[0]?.backgroundResultContinuation?.originRunId,
                turnInput.runId,
              );
              assert.isTrue(
                Option.isSome(
                  yield* harness.continuationRequests[0]!.dispatchIfCurrent!(Effect.void),
                ),
              );
            }
            yield* harness.runtime.startTurn(
              makeClaudeTestTurnInput({
                threadId: harness.threadId,
                providerThread: harness.providerThread,
                now,
                attemptId: RunAttemptId.make("mixed-buffer-drain"),
                text: "Background task completed.",
                attachments: [],
                providerTurnOrdinal: initialTerminals + 1,
                messageCreatedBy: "agent",
                messageCreationSource: "provider",
              }),
            );
            if (duringDrain) yield* harness.offerAndWait(secondNotification);
            yield* harness.offerAndWait(
              makeAssistantTextFrame({
                uuid: "00000000-0000-4000-8000-000000000583",
                text: "MIXED_LATE_ASSISTANT_ANSWER",
              }),
            );
            assert.lengthOf(harness.continuationRequests, 1);
            yield* harness.offerAndWait(
              claudeSdkFrame({ ...wakeResult, result: "MIXED_TERMINAL_NATIVE_ANSWER" }),
            );
            yield* harness.awaitTerminal(initialTerminals + 1);
            const expectedCount = sameOrigin ? 1 : admittedA ? 2 : 3;
            assert.lengthOf(harness.continuationRequests, expectedCount);
            yield* harness.awaitContinuation(expectedCount);
            for (const request of harness.continuationRequests.slice(1)) {
              assert.include(request.detail!, WAKE_ASSISTANT_TEXT);
              assert.include(request.detail!, "MIXED_LATE_ASSISTANT_ANSWER");
              assert.include(request.detail!, "MIXED_TERMINAL_NATIVE_ANSWER");
            }
            assert.deepStrictEqual(
              harness.continuationRequests
                .slice(1)
                .map((request) => request.backgroundResultContinuation),
              [
                ...(admittedA
                  ? []
                  : [
                      {
                        providerThreadId: harness.providerThread.id,
                        originRunId: turnInput.runId,
                        taskIds: [WAKE_TASK_ID],
                      },
                    ]),
                ...(sameOrigin
                  ? []
                  : [
                      {
                        providerThreadId: harness.providerThread.id,
                        originRunId: secondInput.runId,
                        taskIds: ["mixed-second-task"],
                      },
                    ]),
              ],
            );
            assert.isTrue(
              harness.continuationRequests
                .slice(1)
                .every((request) => request.delivery === "message_text"),
            );
            if (!admittedA) {
              assert.include(
                harness.continuationRequests[1]!.detail!,
                encodeJsonString(WAKE_SUMMARY),
              );
              assert.notInclude(harness.continuationRequests[1]!.detail!, "mixed-second-task");
            }
            if (!sameOrigin) {
              const secondOwnerRequest = harness.continuationRequests.at(-1)!;
              assert.include(secondOwnerRequest.detail!, "Second origin completed its checks");
              assert.notInclude(secondOwnerRequest.detail!, WAKE_TASK_ID);
            }
            assert.isTrue(
              harness.events.some(
                (event) =>
                  event.type === "message.updated" &&
                  event.message.text === "MIXED_LATE_ASSISTANT_ANSWER",
              ),
            );
            yield* harness.offerAndWait(wakeResult);
            yield* harness.offerAndWait(wakeNotification);
            yield* harness.offerAndWait(wakeAssistant);
            assert.lengthOf(harness.continuationRequests, expectedCount);
            for (const request of harness.continuationRequests.slice(1)) {
              assert.isTrue(Option.isSome(yield* request.dispatchIfCurrent!(Effect.void)));
            }
            while (true) {
              const { providerThread } = yield* Queue.take(harness.providerThreadReceipts);
              if (
                providerThread.owedBackgroundResults === undefined ||
                providerThread.owedBackgroundResults.length > 1
              )
                continue;
              assert.deepStrictEqual(providerThread.owedBackgroundResults, [
                { taskId: "mixed-unreported-task", originRunId: secondInput.runId },
              ]);
              break;
            }
            return;
          }
          assert.equal(harness.continuationRequests[0]?.threadId, harness.threadId);
          assert.equal(
            harness.continuationRequests[0]?.providerThreadId,
            harness.providerThread.id,
          );
          assert.equal(harness.continuationRequests[0]?.driver, ClaudeAdapter.CLAUDE_PROVIDER);
          assert.equal(harness.continuationRequests[0]?.detail, WAKE_SUMMARY);
          assert.deepStrictEqual(
            harness.continuationRequests[0]?.backgroundResultContinuation,
            awaited
              ? {
                  providerThreadId: harness.providerThread.id,
                  originRunId: turnInput.runId,
                  taskIds: [WAKE_TASK_ID],
                }
              : undefined,
          );

          if (stopped) {
            yield* harness.runtime.startTurn(
              makeClaudeTestTurnInput({
                threadId: harness.threadId,
                providerThread: harness.providerThread,
                now,
                attemptId: RunAttemptId.make("stopped-buffer-drain"),
                text: "Background task completed.",
                attachments: [],
                providerTurnOrdinal: 2,
                messageCreatedBy: "agent",
                messageCreationSource: "provider",
              }),
            );
            yield* harness.offerAndWait(
              makeAssistantTextFrame({
                uuid: "00000000-0000-4000-8000-000000000596",
                text: "NATIVE_COMMAND_STOPPED_FINAL",
              }),
            );
            yield* harness.offerAndWait(
              makeResultFrame({
                uuid: "00000000-0000-4000-8000-000000000598",
                result: "NATIVE_COMMAND_STOPPED_FINAL",
                ...(awaited === "stopped-interrupted"
                  ? { terminalReason: "aborted_streaming" as const }
                  : {}),
              }),
            );
            yield* harness.awaitTerminal(2);
            assert.equal(
              harness.terminalEvents()[1]?.status,
              awaited === "stopped-interrupted" ? "interrupted" : "completed",
            );
            assert.isTrue(
              harness.events.some(
                (event) =>
                  event.type === "message.updated" &&
                  event.message.text === "NATIVE_COMMAND_STOPPED_FINAL",
              ),
            );
            return;
          }
          yield* harness.offerAndWait(wakeResult);
          assert.lengthOf(harness.continuationRequests, 1);
          assert.lengthOf(harness.terminalEvents(), 1);
          assert.isTrue(yield* harness.hasPendingBackgroundWork);
        }).pipe(Effect.provide(layerAdapterTest)),
      ),
  );

  it.effect.each([
    { awaited: true, interrupted: false },
    { awaited: true, interrupted: true },
    { awaited: false, interrupted: false },
  ])(
    "delivers an older task's report after an ordinary turn (awaited=$awaited interrupted=$interrupted)",
    ({ awaited, interrupted }) =>
      Effect.scoped(
        Effect.gen(function* () {
          const harness = yield* makeWakeHarness;
          const now = yield* DateTime.now;
          const turn = (name: string) =>
            makeClaudeTestTurnInput({
              threadId: harness.threadId,
              providerThread: harness.providerThread,
              now,
              attemptId: RunAttemptId.make(name),
              text: name,
              attachments: [],
            });
          const source = turn("ordinary-report-source-a");
          yield* harness.runtime.startTurn(source);
          yield* harness.offerAndWait(wakeTaskStarted);
          if (awaited)
            yield* harness.runtime.awaitBackgroundTasks!({
              providerThread: harness.providerThread,
              taskIds: [WAKE_TASK_ID],
              awaited: true,
            });
          yield* harness.offerAndWait(turnOneResult);
          yield* harness.awaitTerminal(1);
          const ordinary = turn("ordinary-report-run-b");
          assert.equal(ordinary.message.createdBy, "user");
          yield* harness.runtime.startTurn(ordinary);
          const before = makeAssistantTextFrame({
            uuid: "00000000-0000-4000-8000-000000000701",
            text: "ORDINARY_B_BEFORE_REPORT",
          });
          const after = makeAssistantTextFrame({
            uuid: "00000000-0000-4000-8000-000000000702",
            text: "ORDINARY_B_AFTER_REPORT",
          });
          const result = makeResultFrame({
            uuid: "00000000-0000-4000-8000-000000000703",
            result: "ORDINARY_B_NATIVE_TERMINAL",
            ...(interrupted ? { terminalReason: "aborted_streaming" as const } : {}),
          });
          yield* harness.offerAndWait(before);
          yield* harness.offerAndWait(wakeNotification);
          assert.lengthOf(harness.continuationRequests, 0);
          if (awaited) {
            while (true) {
              const { providerThread } = yield* Queue.take(harness.providerThreadReceipts);
              if (
                (providerThread.pendingBackgroundTasks?.length ?? 0) !== 0 ||
                providerThread.owedBackgroundResults?.length !== 1
              )
                continue;
              assert.deepStrictEqual(providerThread.owedBackgroundResults, [
                { taskId: WAKE_TASK_ID, originRunId: source.runId },
              ]);
              break;
            }
          }
          yield* harness.offerAndWait(after);
          assert.lengthOf(harness.continuationRequests, 0);
          yield* harness.offerAndWait(result);
          yield* harness.awaitTerminal(2);
          assert.equal(
            harness.terminalEvents()[1]?.status,
            interrupted ? "interrupted" : "completed",
          );
          assert.isTrue(
            harness.events.some(
              (event) =>
                event.type === "message.updated" &&
                event.message.runId === ordinary.runId &&
                event.message.text === "ORDINARY_B_AFTER_REPORT",
            ),
          );
          assert.lengthOf(harness.continuationRequests, awaited ? 1 : 0);
          if (!awaited) return;
          const request = harness.continuationRequests[0]!;
          assert.deepStrictEqual(request.backgroundResultContinuation, {
            providerThreadId: harness.providerThread.id,
            originRunId: source.runId,
            taskIds: [WAKE_TASK_ID],
          });
          assert.equal(request.delivery, "message_text");
          for (const marker of [
            "ORDINARY_B_BEFORE_REPORT",
            "ORDINARY_B_AFTER_REPORT",
            "ORDINARY_B_NATIVE_TERMINAL",
          ])
            assert.include(request.detail!, marker);
          assert.isTrue(Option.isSome(yield* request.dispatchIfCurrent!(Effect.void)));
          assert.isTrue(Option.isNone(yield* request.dispatchIfCurrent!(Effect.void)));
          if (interrupted) return;
          const later = turn("ordinary-report-run-c");
          yield* harness.runtime.startTurn(later);
          yield* harness.offerAndWait(wakeNotification);
          yield* harness.offerAndWait(after);
          yield* harness.offerAndWait(result);
          assert.lengthOf(harness.terminalEvents(), 2);
          yield* harness.offerAndWait(
            makeAssistantTextFrame({
              uuid: "00000000-0000-4000-8000-000000000704",
              text: "ORDINARY_C_OWN_ANSWER",
            }),
          );
          yield* harness.offerAndWait(
            makeResultFrame({
              uuid: "00000000-0000-4000-8000-000000000705",
              result: "ORDINARY_C_OWN_ANSWER",
            }),
          );
          yield* harness.awaitTerminal(3);
          assert.lengthOf(harness.continuationRequests, 1);
          assert.notInclude(request.detail!, "ORDINARY_C_OWN_ANSWER");
          assert.isTrue(Option.isNone(yield* request.dispatchIfCurrent!(Effect.void)));
        }).pipe(Effect.provide(layerAdapterTest)),
      ),
  );

  it.effect.each(["known", "idle-null"] as const)(
    "attributes a fresh native task generation after retiring %s",
    (oldOrigin) =>
      Effect.scoped(
        Effect.gen(function* () {
          const harness = yield* makeWakeHarness;
          const now = yield* DateTime.now;
          const turn = (id: string) =>
            makeClaudeTestTurnInput({
              threadId: harness.threadId,
              providerThread: harness.providerThread,
              now,
              attemptId: RunAttemptId.make(id),
              text: "Work",
              attachments: [],
            });
          yield* harness.runtime.startTurn(turn("generation-old"));
          if (oldOrigin === "known") {
            yield* harness.offerAndWait(wakeTaskStarted);
            yield* harness.runtime.awaitBackgroundTasks!({
              providerThread: harness.providerThread,
              taskIds: [WAKE_TASK_ID],
              awaited: true,
            });
          }
          yield* harness.offerAndWait(turnOneResult);
          yield* harness.awaitTerminal(1);
          if (oldOrigin === "idle-null") yield* harness.offerAndWait(wakeTaskStarted);
          if (oldOrigin === "known") {
            yield* harness.offerAndWait(
              claudeSdkFrame({
                ...wakeTaskStarted,
                tool_use_id: "fresh-generation-tool",
                uuid: "00000000-0000-4000-8000-000000000594",
              }),
            );
            const ambiguous = yield* harness.runtime.awaitBackgroundTasks!({
              providerThread: harness.providerThread,
              taskIds: [WAKE_TASK_ID],
              awaited: true,
            });
            assert.deepStrictEqual(ambiguous.matched, []);
            yield* harness.offerAndWait(wakeNotification);
            yield* harness.offerAndWait(wakeAssistant);
            assert.equal(
              harness.continuationRequests[0]?.backgroundResultContinuation?.originRunId,
              turn("generation-old").runId,
            );
            yield* harness.continuationRequests[0]!.dispatchIfCurrent!(Effect.void);
            yield* harness.runtime.startTurn(
              makeClaudeTestTurnInput({
                threadId: harness.threadId,
                providerThread: harness.providerThread,
                now,
                attemptId: RunAttemptId.make("generation-old-drain"),
                text: "Background task completed.",
                attachments: [],
                providerTurnOrdinal: 2,
                messageCreatedBy: "agent",
                messageCreationSource: "provider",
              }),
            );
            yield* harness.offerAndWait(wakeResult);
            yield* harness.awaitTerminal(2);
          }
          const previousRequests = oldOrigin === "known" ? 1 : 0;
          const previousTerminals = oldOrigin === "known" ? 2 : 1;
          yield* harness.offerAndWait(
            claudeSdkFrame({
              type: "system",
              subtype: "background_tasks_changed",
              tasks: [],
              uuid: "00000000-0000-4000-8000-000000000590",
              session_id: WAKE_NATIVE_SESSION,
            }),
          );
          const fresh = turn("generation-fresh");
          yield* harness.runtime.startTurn(fresh);
          yield* harness.offerAndWait(
            claudeSdkFrame({
              type: "system",
              subtype: "background_tasks_changed",
              tasks: [{ task_id: WAKE_TASK_ID, task_type: "local_bash" }],
              uuid: "00000000-0000-4000-8000-000000000595",
              session_id: WAKE_NATIVE_SESSION,
            }),
          );
          const unidentified = yield* harness.runtime.awaitBackgroundTasks!({
            providerThread: harness.providerThread,
            taskIds: [WAKE_TASK_ID],
            awaited: true,
          });
          assert.deepStrictEqual(unidentified.matched, []);
          yield* harness.offerAndWait(
            claudeSdkFrame({
              ...wakeTaskStarted,
              tool_use_id: "fresh-generation-tool",
              uuid: "00000000-0000-4000-8000-000000000591",
            }),
          );
          yield* harness.offerAndWait(wakeTaskStarted);
          const marked = yield* harness.runtime.awaitBackgroundTasks!({
            providerThread: harness.providerThread,
            taskIds: [WAKE_TASK_ID],
            awaited: true,
          });
          assert.deepStrictEqual(marked.matched, [WAKE_TASK_ID]);
          yield* harness.offerAndWait(
            claudeSdkFrame({ ...turnOneResult, uuid: "00000000-0000-4000-8000-000000000592" }),
          );
          yield* harness.awaitTerminal(previousTerminals + 1);
          yield* harness.offerAndWait(wakeNotification);
          assert.lengthOf(harness.continuationRequests, previousRequests);
          yield* harness.offerAndWait(
            claudeSdkFrame({
              ...wakeNotification,
              tool_use_id: "fresh-generation-tool",
              uuid: "00000000-0000-4000-8000-000000000593",
            }),
          );
          yield* harness.offerAndWait(
            makeAssistantTextFrame({
              uuid: "00000000-0000-4000-8000-000000000597",
              text: "FRESH_GENERATION_NATIVE_ANSWER",
            }),
          );
          assert.equal(
            harness.continuationRequests[previousRequests]?.backgroundResultContinuation
              ?.originRunId,
            fresh.runId,
          );
        }).pipe(Effect.provide(layerAdapterTest)),
      ),
  );

  it.effect.each(["user", "server"] as const)(
    "settles a continuation whose wake turn a %s turn absorbed",
    (source) =>
      Effect.gen(function* () {
        const harness = yield* makeWakeHarness;
        const mcp = yield* makeWakeMcpBarrier(harness);
        const now = yield* DateTime.now;

        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-claude-wake-absorbed-1"),
            text: "Run the build in the background.",
            attachments: [],
          }),
        );
        yield* Queue.offer(harness.sdkMessages, wakeTaskStarted);
        yield* Queue.offer(harness.sdkMessages, wakeNotification);
        yield* Queue.offer(harness.sdkMessages, turnOneResult);
        yield* harness.awaitTerminal(1);
        yield* harness.offerAndWait(wakeTurnInit);
        yield* harness.offerAndWait(wakeAssistant);
        yield* harness.awaitContinuation(1);
        const held = yield* mcp.hold("absorbed-wake-root");
        assert.isFalse(yield* Deferred.isDone(held.released));

        // Claude folds this prompt into the wake turn it already opened, so one result ends both.
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-claude-wake-absorbed-2"),
            text: "Any update on the pull request?",
            attachments: [],
            providerTurnOrdinal: 2,
            ...(source === "server"
              ? { messageCreatedBy: "agent", messageCreationSource: "server" }
              : {}),
          }),
        );
        yield* harness.until(() => harness.offeredMessages.length === 2);
        assert.isUndefined(yield* Fiber.join(held.permission));
        assert.isUndefined(yield* mcp.lookup("absorbed-wake-root"));
        yield* Queue.offer(
          harness.sdkMessages,
          makeResultFrame({
            uuid: "00000000-0000-4000-8000-000000000140",
            result: "Checks passed and the pull request is up to date.",
          }),
        );
        yield* harness.awaitTerminal(2);

        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-claude-wake-absorbed-3"),
            text: "Background task completed.",
            attachments: [],
            providerTurnOrdinal: 3,
            messageCreatedBy: "agent",
            messageCreationSource: "provider",
          }),
        );
        yield* harness.awaitTerminal(3);
        assert.equal(harness.terminalEvents()[2]?.status, "completed");
        assert.isTrue(
          harness.events.some(
            (event) =>
              event.type === "message.updated" && event.message.text === WAKE_ASSISTANT_TEXT,
          ),
        );
      }).pipe(Effect.provide(layerAdapterTest)),
  );
  const makeSubagentTaskStartedFrame = (input: {
    readonly taskId: string;
    readonly toolUseId: string;
    readonly uuid: string;
  }) =>
    claudeSdkFrame({
      type: "system",
      subtype: "task_started",
      task_id: input.taskId,
      tool_use_id: input.toolUseId,
      description: "Audit recent commits",
      subagent_type: "general-purpose",
      is_backgrounded: true,
      task_type: "local_agent",
      prompt: "Audit the last five commits.",
      uuid: input.uuid,
      session_id: WAKE_NATIVE_SESSION,
    });
  const makeSubagentNotificationFrame = (input: {
    readonly taskId: string;
    readonly toolUseId: string;
    readonly summary: string;
    readonly uuid: string;
  }) =>
    claudeSdkFrame({
      type: "system",
      subtype: "task_notification",
      task_id: input.taskId,
      tool_use_id: input.toolUseId,
      status: "completed",
      output_file: `/tmp/${input.taskId}.output`,
      summary: input.summary,
      uuid: input.uuid,
      session_id: WAKE_NATIVE_SESSION,
    });

  const WORKFLOW_TASK_ID = "task-workflow-run";
  const WORKFLOW_TOOL_USE_ID = "toolu-workflow-run";
  const makeWorkflowHarnessWithOptions = (
    options?: Parameters<typeof makeWakeHarnessWithOptions>[0],
  ) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const configDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-wf-" });
      const path = yield* Path.Path;
      const transcriptDir = path.join(configDir, "projects", "workflow");
      yield* fileSystem.makeDirectory(transcriptDir, { recursive: true });
      yield* fileSystem.writeFileString(
        path.join(transcriptDir, "agent-a1.jsonl"),
        `{"type":"assistant","effort":"xhigh","uuid":"wf-line-1-${options?.nativeSessionId ?? "default"}","message":{"role":"assistant","stop_reason":"end_turn","id":"msg_a1","usage":{"speed":"standard"},"content":[{"type":"text","text":"A1 from the transcript"}]}}\n`,
      );
      const harness = yield* makeWakeHarnessWithOptions({
        ...options,
        environment: { ...options?.environment, CLAUDE_CONFIG_DIR: configDir },
      });
      return { ...harness, transcriptDir };
    });
  const makeWorkflowHarness = makeWorkflowHarnessWithOptions();

  const workflowToolUse = claudeSdkFrame({
    type: "assistant",
    message: {
      model: "claude-sonnet-4-6",
      content: [
        {
          type: "tool_use",
          id: WORKFLOW_TOOL_USE_ID,
          name: "Workflow",
          input: { script: "alpha.js" },
        },
      ],
    },
    parent_tool_use_id: null,
    uuid: "00000000-0000-4000-8000-000000001001",
    session_id: WAKE_NATIVE_SESSION,
  });
  const workflowTaskStarted = claudeSdkFrame({
    type: "system",
    subtype: "task_started",
    task_id: WORKFLOW_TASK_ID,
    tool_use_id: WORKFLOW_TOOL_USE_ID,
    description: "Run the alpha workflow",
    task_type: "local_workflow",
    workflow_name: "probe-wf",
    uuid: "00000000-0000-4000-8000-000000001002",
    session_id: WAKE_NATIVE_SESSION,
  });
  const workflowLaunchAck = (transcriptDir: string) =>
    claudeSdkFrame({
      type: "user",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: WORKFLOW_TOOL_USE_ID,
            content: [{ type: "text", text: "Workflow launched." }],
          },
        ],
      },
      parent_tool_use_id: null,
      uuid: "00000000-0000-4000-8000-000000001003",
      session_id: WAKE_NATIVE_SESSION,
      tool_use_result: {
        taskType: "local_workflow",
        runId: "wf_probe",
        transcriptDir,
      },
    });
  const workflowSnapshot = (input: {
    readonly uuid: string;
    readonly state: "queued" | "start" | "done" | "error";
    readonly secondState?: "queued" | "start" | "done" | "error";
    readonly startedAt?: number;
    readonly lastProgressAt?: number;
    readonly durationMs?: number;
    readonly label?: string;
    readonly prompt?: string;
    readonly model?: string;
    readonly attempt?: number;
    readonly omitResult?: boolean;
  }) =>
    claudeSdkFrame({
      type: "system",
      subtype: "task_progress",
      task_id: WORKFLOW_TASK_ID,
      tool_use_id: WORKFLOW_TOOL_USE_ID,
      description: "Alpha: alpha:one",
      workflow_progress: [
        { type: "workflow_phase", index: 1, title: "Alpha" },
        {
          type: "workflow_agent",
          index: 1,
          label: input.label ?? "alpha:one",
          agentId: "a1",
          state: input.state,
          phaseIndex: 1,
          phaseTitle: "Alpha",
          model: input.model ?? "claude-opus-5[1m]",
          promptPreview: input.prompt ?? "Reply with exactly: A1",
          // Claude reports a scheduled member as `start` and only sets startedAt once it runs.
          ...(input.startedAt === undefined && input.state !== "start"
            ? {}
            : { startedAt: input.startedAt ?? 0 }),
          ...(input.lastProgressAt === undefined ? {} : { lastProgressAt: input.lastProgressAt }),
          ...(input.durationMs === undefined ? {} : { durationMs: input.durationMs }),
          ...(input.attempt === undefined ? {} : { attempt: input.attempt }),
          ...(input.state === "done" && input.omitResult !== true
            ? { resultPreview: "A1 excerpt" }
            : {}),
        },
        {
          type: "workflow_agent",
          index: 2,
          label: "alpha:two",
          agentId: "a2",
          state: input.secondState ?? input.state,
          phaseIndex: 1,
          phaseTitle: "Alpha",
          promptPreview: "Reply with exactly: A2",
          ...((input.secondState ?? input.state) === "start" ? { startedAt: 0 } : {}),
          ...(input.state === "done" ? { resultPreview: "A2 excerpt" } : {}),
        },
      ],
      uuid: input.uuid,
      session_id: WAKE_NATIVE_SESSION,
    });
  const workflowNotification = (input: {
    readonly uuid: string;
    readonly status: "completed" | "failed" | "stopped";
  }) =>
    claudeSdkFrame({
      type: "system",
      subtype: "task_notification",
      task_id: WORKFLOW_TASK_ID,
      tool_use_id: WORKFLOW_TOOL_USE_ID,
      status: input.status,
      summary: "Workflow finished.",
      output_file: "/tmp/workflow.output",
      uuid: input.uuid,
      session_id: WAKE_NATIVE_SESSION,
    });
  const workflowMemberEvents = (
    events: ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>,
    index: number,
  ) =>
    events.filter(
      (
        event,
      ): event is Extract<ProviderAdapter.ProviderAdapterEvent, { type: "subagent.updated" }> =>
        event.type === "subagent.updated" &&
        event.subagent.nativeTaskRef?.nativeId?.endsWith(`:agent:${index}`) === true,
    );

  const launchWorkflow = Effect.fnUntraced(function* (input: {
    readonly harness: Effect.Success<typeof makeWorkflowHarness>;
    readonly snapshotUuid: string;
    readonly state?: "queued" | "start";
  }) {
    yield* input.harness.offerAndWait(workflowToolUse);
    yield* input.harness.offerAndWait(workflowTaskStarted);
    yield* input.harness.offerAndWait(workflowLaunchAck(input.harness.transcriptDir));
    yield* input.harness.offerAndWait(
      workflowSnapshot({ uuid: input.snapshotUuid, state: input.state ?? "start" }),
    );
    yield* input.harness.until(() => workflowMemberEvents(input.harness.events, 2).length === 1);
  });

  it.effect("preserves buffered workflow outcomes when interrupted during replay", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const digestStarted = yield* Deferred.make<void>();
        const releaseDigest = yield* Deferred.make<void>();
        let pauseDigest = false;
        yield* Effect.gen(function* () {
          const harness = yield* makeWorkflowHarnessWithOptions({ close: Queue.shutdown });
          const secondTaskId = "task-workflow-buffered-completion";
          const secondToolUseId = "toolu-workflow-buffered-completion";
          yield* harness.runtime.startTurn(
            makeClaudeTestTurnInput({
              threadId: harness.threadId,
              providerThread: harness.providerThread,
              now: yield* DateTime.now,
              attemptId: RunAttemptId.make("attempt-workflow-buffered-launch"),
              text: "Run both workflows.",
              attachments: [],
            }),
          );
          yield* launchWorkflow({
            harness,
            snapshotUuid: "00000000-0000-4000-8000-000000003100",
          });
          yield* harness.offerAndWait(
            claudeSdkFrame({
              ...workflowTaskStarted,
              task_id: secondTaskId,
              tool_use_id: secondToolUseId,
              uuid: "00000000-0000-4000-8000-000000003101",
            }),
          );
          yield* harness.offerAndWait(
            claudeSdkFrame({
              ...workflowSnapshot({
                uuid: "00000000-0000-4000-8000-000000003102",
                state: "start",
              }),
              task_id: secondTaskId,
              tool_use_id: secondToolUseId,
            }),
          );
          yield* harness.offerAndWait(
            makeResultFrame({
              uuid: "00000000-0000-4000-8000-000000003103",
              result: "Launched both workflows.",
            }),
          );
          yield* Queue.take(harness.terminalReceipts);
          yield* harness.offerAndWait(
            workflowNotification({
              uuid: "00000000-0000-4000-8000-000000003104",
              status: "completed",
            }),
          );
          yield* Queue.take(harness.continuationReceipts);
          yield* harness.offerAndWait(
            claudeSdkFrame({
              ...workflowNotification({
                uuid: "00000000-0000-4000-8000-000000003105",
                status: "completed",
              }),
              task_id: secondTaskId,
              tool_use_id: secondToolUseId,
            }),
          );
          const continuationInput = makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-workflow-buffered-replay"),
            providerTurnOrdinal: 2,
            text: "Continue.",
            attachments: [],
            messageCreatedBy: "agent",
            messageCreationSource: "provider",
          });
          pauseDigest = true;
          const replay = yield* harness.runtime
            .startTurn(continuationInput)
            .pipe(Effect.forkScoped);
          yield* Deferred.await(digestStarted);
          yield* harness.runtime.interruptTurn({
            providerThread: harness.providerThread,
            providerTurnId: (yield* IdAllocator.IdAllocatorV2).derive.providerTurn({
              driver: ClaudeAdapter.CLAUDE_PROVIDER,
              nativeTurnId: `turn:${continuationInput.attemptId}`,
            }),
          });
          // The closed query still has a suspended projection to publish.
          // Drain barriers must observe it until publication reacquires its permit.
          yield* harness.runtime.publishEventsBarrier!({
            observe: Effect.gen(function* () {
              assert.isTrue(yield* harness.runtime.hasPendingBackgroundWork!);
              assert.isTrue(
                yield* harness.runtime.hasPendingBackgroundWorkForThread!(harness.providerThread),
              );
              return "pending" as const;
            }),
            after: () => Effect.void,
          });
          yield* Deferred.succeed(releaseDigest, undefined);
          yield* Fiber.join(replay);
          assert.isFalse(yield* harness.runtime.hasPendingBackgroundWork!);
          assert.isFalse(
            yield* harness.runtime.hasPendingBackgroundWorkForThread!(harness.providerThread),
          );
          const second = harness.events
            .flatMap((event) =>
              event.type === "subagent.updated" &&
              event.subagent.nativeTaskRef?.nativeId === secondTaskId
                ? [event.subagent]
                : [],
            )
            .at(-1);
          assert.equal(second?.status, "completed");
          assert.equal(second?.result, "Workflow finished.");
        }).pipe(
          Effect.provideService(WorkflowAgentTranscriptReadObserver, () =>
            Effect.gen(function* () {
              if (pauseDigest) {
                pauseDigest = false;
                yield* Deferred.succeed(digestStarted, undefined);
                yield* Deferred.await(releaseDigest);
              }
            }),
          ),
        );
      }).pipe(Effect.provide(layerAdapterTest)),
    ),
  );
});
