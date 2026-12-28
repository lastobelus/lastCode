import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { CodexSettings } from "@t3tools/contracts/settings";
import {
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ProviderThread,
  OrchestrationV2RuntimeRequest,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { assert, describe, it } from "@effect/vitest";
import * as CodexClient from "effect-codex-app-server/client";
import * as CodexReplay from "effect-codex-app-server/replay";
import type * as CodexSchema from "effect-codex-app-server/schema";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import packageJson from "../../../package.json" with { type: "json" };
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as PortScanner from "../../preview/PortScanner.ts";
import { ServerConfig } from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as CodexSampleUsage from "../../usage/CodexSampleUsage.ts";
import * as CodexAdapter from "./CodexAdapter.ts";
import * as CodexAdapterSupport from "./CodexAdapterSupport.ts";
import { withCodexReplayChildMetadata } from "./CodexAdapter.testkit.ts";

const layerAdapterTest = Layer.mergeAll(
  IdAllocator.layer,
  McpProviderSessions.layer,
  ServerSettings.layerTest(),
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const DEFAULT_CODEX_SETTINGS = Schema.decodeSync(CodexSettings)({});
const CODEX_TEST_MODEL_SELECTION = {
  instanceId: CodexAdapterSupport.CODEX_DEFAULT_INSTANCE_ID,
  model: "gpt-5.4",
} satisfies ModelSelection;
const CODEX_TEST_RUNTIME_POLICY = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: "/workspace",
});

const CODEX_TEST_THREAD_TITLE = "Codex continuation test";

function makeCodexTestAppThread(input: {
  readonly threadId: ThreadId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly now: DateTime.Utc;
}): OrchestrationV2AppThread {
  return {
    createdBy: "user",
    creationSource: "web",
    id: input.threadId,
    projectId: ProjectId.make(`project-${input.threadId}`),
    title: CODEX_TEST_THREAD_TITLE,
    providerInstanceId: CodexAdapterSupport.CODEX_DEFAULT_INSTANCE_ID,
    modelSelection: CODEX_TEST_MODEL_SELECTION,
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

function makeCodexTestTurnInput(input: {
  readonly threadId: ThreadId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly now: DateTime.Utc;
  readonly attemptId: RunAttemptId;
  readonly text: string;
}): ProviderAdapter.ProviderAdapterTurnInput {
  return {
    appThread: makeCodexTestAppThread(input),
    threadId: input.threadId,
    runId: RunId.make(`run-${input.attemptId}`),
    runOrdinal: 1,
    providerTurnOrdinal: 1,
    attemptId: input.attemptId,
    rootNodeId: NodeId.make(`node-${input.attemptId}`),
    providerThread: input.providerThread,
    message: {
      createdBy: "user",
      creationSource: "web",
      messageId: MessageId.make(`message-${input.attemptId}`),
      text: input.text,
      attachments: [],
    },
    modelSelection: CODEX_TEST_MODEL_SELECTION,
    runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
  };
}

function makeCodexReplayTurn(input: {
  readonly id: string;
  readonly status: "inProgress" | "completed" | "interrupted" | "failed";
}): Record<string, unknown> {
  const terminal =
    input.status === "completed" || input.status === "interrupted" || input.status === "failed";
  return {
    id: input.id,
    items: [],
    itemsView: "notLoaded",
    status: input.status,
    error: null,
    startedAt: 1782622440,
    completedAt: terminal ? 1782622450 : null,
    durationMs: null,
  };
}

function codexReplayPreamble(input: {
  readonly backgroundCompaction?: boolean;
  readonly nativeThreadId: string;
  readonly nativeTurnId: string;
  readonly prompt: string;
  readonly sentPrompt?: string;
  readonly attachments?: CodexSchema.V2TurnStartParams["input"];
  readonly effort?: string;
  readonly interactionMode?: "plan" | "default";
  readonly turnPolicy?: Pick<
    typeof CodexClient.V2TurnStartParams.Type,
    "approvalPolicy" | "sandboxPolicy"
  >;
}): Array<CodexReplay.CodexAppServerReplayEntry> {
  return [
    {
      type: "expect_outbound",
      label: "initialize",
      frame: {
        id: 1,
        method: "initialize",
        params: {
          clientInfo: { name: "T3 Code", title: "T3 Code", version: packageJson.version },
          capabilities: {
            experimentalApi: true,
            optOutNotificationMethods: ["turn/diff/updated"],
            extensions: {
              "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] },
            },
          },
        },
      },
    },
    {
      type: "emit_inbound",
      label: "initialize",
      frame: {
        id: 1,
        result: {
          userAgent: "T3 Code/0.156.1",
          codexHome: "/tmp/codex-home",
          platformFamily: "unix",
          platformOs: "macos",
        },
      },
    },
    { type: "expect_outbound", label: "initialized", frame: { method: "initialized" } },
    {
      type: "expect_outbound",
      label: "thread/start",
      frame: {
        id: 2,
        method: "thread/start",
        params: {
          config: input.backgroundCompaction
            ? {
                ...CodexAdapter.CODEX_THREAD_CONFIG,
                "features.async_compaction": true,
                suppress_unstable_features_warning: true,
              }
            : CodexAdapter.CODEX_THREAD_CONFIG,
        },
      },
    },
    {
      type: "emit_inbound",
      label: "thread/start",
      frame: {
        id: 2,
        result: {
          thread: {
            id: input.nativeThreadId,
            sessionId: input.nativeThreadId,
            projectId: null,
            forkedFromId: null,
            preview: "",
            ephemeral: false,
            modelProvider: "openai",
            createdAt: 1782622440,
            updatedAt: 1782622440,
            status: { type: "idle" },
            path: `/tmp/${input.nativeThreadId}.jsonl`,
            cwd: "/workspace",
            cliVersion: "0.144.0",
            source: "vscode",
            threadSource: null,
            agentNickname: null,
            agentRole: null,
            gitInfo: null,
            name: null,
            turns: [],
          },
          model: "gpt-5.4",
          modelProvider: "openai",
          serviceTier: null,
          cwd: "/workspace",
          instructionSources: [],
          approvalPolicy: "on-request",
          approvalsReviewer: "user",
          sandbox: { type: "workspaceWrite", writableRoots: [], networkAccess: false },
          reasoningEffort: "medium",
        },
      },
    },
    {
      type: "expect_outbound",
      label: "turn/start",
      frame: {
        id: 3,
        method: "turn/start",
        params: {
          threadId: input.nativeThreadId,
          input: [
            { type: "text", text: input.sentPrompt ?? input.prompt },
            ...(input.attachments ?? []),
          ],
          cwd: "/workspace",
          model: "gpt-5.4",
          approvalPolicy: "never",
          approvalsReviewer: "user",
          sandboxPolicy: { type: "dangerFullAccess" },
          ...input.turnPolicy,
          summary: "auto",
          ...(input.effort === undefined ? {} : { effort: input.effort }),
          collaborationMode: {
            mode: input.interactionMode ?? "default",
            settings: {
              model: "gpt-5.4",
              ...(input.effort === undefined ? {} : { reasoning_effort: input.effort }),
            },
          },
        },
      },
    },
    {
      type: "emit_inbound",
      label: "turn/start",
      frame: {
        id: 3,
        result: { turn: makeCodexReplayTurn({ id: input.nativeTurnId, status: "inProgress" }) },
      },
    },
    {
      type: "emit_inbound",
      label: "turn/started",
      frame: {
        method: "turn/started",
        params: {
          threadId: input.nativeThreadId,
          turn: makeCodexReplayTurn({ id: input.nativeTurnId, status: "inProgress" }),
        },
      },
    },
  ];
}

/**
 * Every turn/start follows a config/read, and a thread's first turn on a connection names it
 * unless the transcript names it itself. A thread start, resume or fork follows a config/read
 * unless it retries a failed request or the transcript reads config itself. Inserts those
 * exchanges and shifts later client ids.
 */
function withConfigReadBeforeTurnStart(
  entries: ReadonlyArray<CodexReplay.CodexAppServerReplayEntry>,
  threadName = CODEX_TEST_THREAD_TITLE,
): Array<CodexReplay.CodexAppServerReplayEntry> {
  const result: Array<CodexReplay.CodexAppServerReplayEntry> = [];
  let offset = 0;
  let clientIds = new Map<number, number>();
  let namedThreads = new Set<unknown>();
  let transcriptReads = 0;
  let previousOutbound: { readonly method: string; readonly id: number } | undefined;
  let failedMethod: string | undefined;
  for (const entry of entries) {
    const frame = entry.type === "runtime_exit" ? undefined : entry.frame;
    if (!Predicate.isObject(frame) || typeof frame.id !== "number") {
      result.push(entry);
      continue;
    }
    if (entry.type === "expect_outbound" && typeof frame.method === "string") {
      const params = Predicate.isObject(frame.params) ? frame.params : {};
      if (frame.method === "initialize") {
        offset = 0;
        clientIds = new Map();
        namedThreads = new Set();
      }
      if (frame.method === "thread/name/set") namedThreads.add(params.threadId);
      const exchanges: Array<readonly [string, unknown, unknown]> = [];
      const isThreadRequest =
        frame.method === "thread/start" ||
        frame.method === "thread/resume" ||
        frame.method === "thread/fork";
      if (frame.method === "config/read") transcriptReads += 1;
      else if (isThreadRequest && transcriptReads > 0) transcriptReads -= 1;
      else if (
        isThreadRequest &&
        failedMethod !== frame.method &&
        previousOutbound?.method !== "thread/unarchive"
      ) {
        exchanges.push([
          "config/read",
          { ...(params.cwd === undefined ? {} : { cwd: params.cwd }), includeLayers: false },
          { config: {}, origins: {} },
        ]);
      }
      if (frame.method === "turn/start") {
        if (!namedThreads.has(params.threadId)) {
          namedThreads.add(params.threadId);
          exchanges.push(["thread/name/set", { threadId: params.threadId, name: threadName }, {}]);
        }
        exchanges.push([
          "config/read",
          { cwd: params.cwd, includeLayers: false },
          { config: {}, origins: {} },
        ]);
      }
      for (const [method, requestParams, response] of exchanges) {
        const id = frame.id + offset;
        result.push(
          {
            type: "expect_outbound",
            label: method,
            frame: { id, method, params: requestParams },
          },
          { type: "emit_inbound", label: method, frame: { id, result: response } },
        );
        offset += 1;
      }
      previousOutbound = { method: frame.method, id: frame.id };
      failedMethod = undefined;
      clientIds.set(frame.id, frame.id + offset);
      result.push(withReplayRequestId(entry, frame.id + offset));
      continue;
    }
    if (entry.type === "emit_inbound" && frame.id === previousOutbound?.id && "error" in frame) {
      failedMethod = previousOutbound.method;
    }
    const mapped = clientIds.get(frame.id);
    result.push(
      entry.type === "emit_inbound" && frame.method === undefined && mapped !== undefined
        ? withReplayRequestId(entry, mapped)
        : entry,
    );
  }
  return result;
}

function withConfigReads(
  transcript: CodexReplay.CodexAppServerReplayTranscript,
  threadName?: string,
): CodexReplay.CodexAppServerReplayTranscript {
  return { ...transcript, entries: withConfigReadBeforeTurnStart(transcript.entries, threadName) };
}

function makeCodexReplayTranscript(input: {
  readonly scenario: string;
  readonly entries: ReadonlyArray<CodexReplay.CodexAppServerReplayEntry>;
}): CodexReplay.CodexAppServerReplayTranscript {
  return {
    provider: "codex",
    protocol: "codex.app-server",
    version: "0.144.0",
    scenario: input.scenario,
    entries: input.entries,
  };
}

function withReplayRequestId(
  entry: CodexReplay.CodexAppServerReplayEntry,
  id: number,
): CodexReplay.CodexAppServerReplayEntry {
  return entry.type !== "runtime_exit" && Predicate.isObject(entry.frame)
    ? { ...entry, frame: { ...entry.frame, id } }
    : entry;
}

describe("CodexAdapter post-settle continuation", () => {
  // The harness notifies after every recorded event or continuation, so a wait
  // re-checks exactly when the state it reads changes. Subscribing before the
  // first check means a change that lands in between is not lost.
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

  const makeCodexReplayHarness = (
    transcript: CodexReplay.CodexAppServerReplayTranscript & { readonly backgroundWait?: true },
    onEvent: (event: ProviderAdapter.ProviderAdapterEvent) => Effect.Effect<unknown> = () =>
      Effect.void,
    onRequest: (method: string, params: unknown) => Effect.Effect<void> = () => Effect.void,
    readChildMetadata?: Parameters<typeof withCodexReplayChildMetadata>[2],
    beforeEmitInbound?: CodexReplay.CodexAppServerReplayDriver["beforeEmitInbound"],
    onUsageLimits?: CodexAdapter.CodexAdapterOptions["onUsageLimits"],
    promptSuggestions: Effect.Effect<boolean> = Effect.succeed(false),
    onNotification: (method: string) => Effect.Effect<void> = () => Effect.void,
    models?: CodexAdapter.CodexAdapterOptions["models"],
    backgroundCompaction: Effect.Effect<boolean> = Effect.succeed(false),
    attachmentsDir?: string,
  ) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const serverConfig = yield* ProviderReplayHarness.makeReplayServerConfig(
        transcript.scenario,
      ).pipe(Effect.orDie);
      const changes = yield* makeChangeSignal;
      const continuationRequests: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
        [];
      const commandStopWatchers: Array<PortScanner.AgentCommandStopWatcher> = [];
      const driver = yield* CodexReplay.makeReplayDriver(
        withConfigReads(transcript),
        beforeEmitInbound === undefined ? {} : { beforeEmitInbound },
      );
      let reportRetryDiagnostic: Parameters<
        CodexAdapterSupport.CodexAppServerClientFactoryShape["open"]
      >[0]["onRetryDiagnostic"];
      const clientFactory: CodexAdapterSupport.CodexAppServerClientFactoryShape = {
        open: (openInput) => {
          reportRetryDiagnostic = openInput.onRetryDiagnostic;
          return Layer.build(CodexReplay.layerReplayWithDriver(driver)).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterOpenSessionError({
                  driver: CodexAdapterSupport.CODEX_DRIVER_KIND,
                  providerSessionId: openInput.providerSessionId,
                  cause,
                }),
            ),
            Effect.flatMap((context) =>
              Effect.service(CodexClient.CodexAppServerClient).pipe(
                Effect.map((client) =>
                  withCodexReplayChildMetadata(client, transcript, readChildMetadata),
                ),
                Effect.map(
                  (client) =>
                    ({
                      ...client,
                      request: (method, params) =>
                        onRequest(method, params).pipe(
                          Effect.andThen(client.request(method, params)),
                        ),
                      handleServerNotification: (method, handler) =>
                        client.handleServerNotification(method, (payload) =>
                          onNotification(method).pipe(Effect.andThen(handler(payload))),
                        ),
                      raw: {
                        ...client.raw,
                        request: (method, params) =>
                          onRequest(method, params).pipe(
                            Effect.andThen(client.raw.request(method, params)),
                          ),
                      },
                    }) satisfies CodexClient.CodexAppServerClient["Service"],
                ),
                Effect.provide(context),
              ),
            ),
          );
        },
      };
      const adapter = yield* CodexAdapter.makeCodexAdapter({
        instanceId: CodexAdapterSupport.CODEX_DEFAULT_INSTANCE_ID,
        settings: DEFAULT_CODEX_SETTINGS,
        environment: {},
        clientFactory,
        ...(onUsageLimits ? { onUsageLimits } : {}),
        ...(models ? { models } : {}),
        readBackgroundWait: Effect.succeed(transcript.backgroundWait === true),
        digest: yield* Digest.Digest,
        fileSystem,
        idAllocator,
        serverConfig: attachmentsDir ? { ...serverConfig, attachmentsDir } : serverConfig,
        sampleUsage: yield* CodexSampleUsage.CodexSampleUsage.pipe(
          Effect.provide(CodexSampleUsage.layer),
          Effect.provideService(ServerConfig, serverConfig),
        ),
        continuationRequests: {
          offer: (request) =>
            Effect.sync(() => {
              continuationRequests.push(request);
            }).pipe(Effect.andThen(changes.notify)),
        },
        watchCommandStops: (watcher) =>
          Effect.sync(() => {
            commandStopWatchers.push(watcher);
          }),
      });
      const threadId = ThreadId.make(`thread-${transcript.scenario}`);
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make(`provider-session-${transcript.scenario}`),
        modelSelection: CODEX_TEST_MODEL_SELECTION,
        runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
        promptSuggestions,
        backgroundCompaction,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection: CODEX_TEST_MODEL_SELECTION,
        runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
      });
      const events: Array<ProviderAdapter.ProviderAdapterEvent> = [];
      const firstTerminal = yield* Deferred.make<void>();
      yield* runtime.events.pipe(
        Stream.runForEach((event) =>
          event.type === "events.barrier"
            ? event.after
            : Effect.sync(() => {
                events.push(event);
              }).pipe(
                Effect.andThen(
                  event.type === "turn.terminal"
                    ? Deferred.succeed(firstTerminal, undefined)
                    : Effect.void,
                ),
                Effect.andThen(changes.notify),
                Effect.andThen(onEvent(event)),
              ),
        ),
        Effect.forkScoped,
      );
      if (runtime.hasPendingBackgroundWork === undefined) {
        return yield* Effect.die("Codex adapter runtime must expose hasPendingBackgroundWork.");
      }
      const hasPendingBackgroundWork = runtime.hasPendingBackgroundWork;
      const terminalEvents = () =>
        events.filter(
          (
            event,
          ): event is Extract<ProviderAdapter.ProviderAdapterEvent, { type: "turn.terminal" }> =>
            event.type === "turn.terminal",
        );
      const subagentUpdates = () =>
        events.filter(
          (
            event,
          ): event is Extract<ProviderAdapter.ProviderAdapterEvent, { type: "subagent.updated" }> =>
            event.type === "subagent.updated",
        );
      return {
        runtime,
        providerThread,
        threadId,
        serverConfig,
        events,
        reportRetryDiagnostic: reportRetryDiagnostic!,
        continuationRequests,
        commandStopWatchers,
        terminalEvents,
        subagentUpdates,
        hasPendingBackgroundWork,
        pendingBackgroundTasks: () =>
          events
            .flatMap((event) =>
              event.type === "provider_thread.updated" &&
              event.providerThread.id === providerThread.id
                ? [event.providerThread.pendingBackgroundTasks ?? []]
                : [],
            )
            .at(-1) ?? [],
        firstTerminal: Deferred.await(firstTerminal),
        until: changes.until,
        awaitTerminal: (count: number) => changes.until(() => terminalEvents().length >= count),
      };
    });

  it.effect.each([
    {
      method: "item/commandExecution/requestApproval",
      params: { itemId: "rm-item", startedAtMs: 1782622441000, command: "rm -rf /tmp/scratch" },
      sandboxPolicy: { type: "readOnly" },
      decision: "decline",
    },
    {
      method: "item/fileChange/requestApproval",
      params: { itemId: "patch-item", startedAtMs: 1782622441000 },
      decision: "decline",
    },
    {
      method: "execCommandApproval",
      params: {
        callId: "rm-call",
        command: ["rm", "-rf", "/tmp/scratch"],
        cwd: "/",
        parsedCmd: [],
      },
      decision: {
        denied: { rejection: "Not permitted without approval. Use a safer approach." },
      },
    },
    {
      method: "applyPatchApproval",
      params: { callId: "patch-call", fileChanges: {} },
      decision: {
        denied: { rejection: "Not permitted without approval. Use a safer approach." },
      },
    },
  ] as const)("refuses $method without asking in full access", (scenario) =>
    Effect.gen(function* () {
      const { method, params, decision } = scenario;
      const sandboxPolicy = "sandboxPolicy" in scenario ? scenario.sandboxPolicy : undefined;
      const nativeThreadId = "full-access-approval-thread";
      const nativeTurnId = "full-access-approval-turn";
      const prompt = "Clean up the scratch directory.";
      const pending = yield* Queue.unbounded<OrchestrationV2RuntimeRequest>();
      const legacy = method === "execCommandApproval" || method === "applyPatchApproval";
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: `full-access-${method}`,
          entries: [
            ...codexReplayPreamble({
              nativeThreadId,
              nativeTurnId,
              prompt,
              ...(sandboxPolicy === undefined
                ? {}
                : { turnPolicy: { approvalPolicy: "never", sandboxPolicy } }),
            }),
            {
              type: "emit_inbound",
              frame: {
                id: 0,
                method,
                params: {
                  ...(legacy
                    ? { conversationId: nativeThreadId }
                    : { threadId: nativeThreadId, turnId: nativeTurnId }),
                  ...params,
                },
              },
            },
            { type: "expect_outbound", frame: { id: 0, result: { decision } } },
            {
              type: "emit_inbound",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: nativeThreadId,
                  turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
                },
              },
            },
          ],
        }),
        (event) =>
          event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending"
            ? Queue.offer(pending, event.runtimeRequest)
            : Effect.void,
      );
      const turnInput = makeCodexTestTurnInput({
        threadId: harness.threadId,
        providerThread: harness.providerThread,
        now: yield* DateTime.now,
        attemptId: RunAttemptId.make(`full-access-${method}-attempt`),
        text: prompt,
      });
      yield* harness.runtime.startTurn({
        ...turnInput,
        runtimePolicy: {
          ...turnInput.runtimePolicy,
          runtimeMode: "full-access",
          ...(sandboxPolicy === undefined ? {} : { sandboxPolicy }),
        },
      });
      const request = yield* Effect.raceFirst(
        harness.firstTerminal.pipe(Effect.as(undefined)),
        Queue.take(pending),
      );
      assert.isUndefined(request, "Full access must not wait for an approval");
      assert.deepEqual(
        harness.terminalEvents().map((event) => event.status),
        ["completed"],
      );
    }).pipe(Effect.scoped, Effect.provide(layerAdapterTest)),
  );

  it.effect(
    "binds native MCP turn metadata before tools run and invalidates it at completion",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const scenario = "native-mcp-origin";
          const nativeThreadId = "native-origin-thread";
          const nativeTurnId = "native-origin-turn";
          const sessions = yield* McpProviderSessions.McpProviderSessions;
          const threadId = ThreadId.make(`thread-${scenario}`);
          const config = {
            environmentId: EnvironmentId.make("env-origin"),
            threadId,
            providerInstanceId: ProviderInstanceId.make("codex"),
            providerSessionId: "credential-origin",
            endpoint: "http://localhost/mcp",
            authorizationHeader: "Bearer test-origin",
            browserToolsAvailable: true,
          };
          // Configure after ensureThread so this fixture's launch config stays independent of origin lookup.
          const finish = yield* Deferred.make<void>();
          const harness = yield* makeCodexReplayHarness(
            makeCodexReplayTranscript({
              scenario,
              entries: [
                ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "Origin" }),
                {
                  type: "emit_inbound",
                  label: "finish-origin",
                  frame: {
                    method: "turn/completed",
                    params: {
                      threadId: nativeThreadId,
                      turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
                    },
                  },
                },
              ],
            }),
            () => Effect.void,
            (method) => (method === "turn/start" ? sessions.set(config) : Effect.void),
            undefined,
            (entry) => (entry.label === "finish-origin" ? Deferred.await(finish) : Effect.void),
          );
          const turn = makeCodexTestTurnInput({
            threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("origin-attempt"),
            text: "Origin",
          });
          yield* harness.runtime.startTurn(turn);
          const lookup = () =>
            sessions.resolveExecution({
              threadId,
              providerSessionId: config.providerSessionId,
              authorizationHeader: config.authorizationHeader,
              metadata: {
                "x-codex-turn-metadata": { thread_id: nativeThreadId, turn_id: nativeTurnId },
              },
            });
          assert.deepEqual(yield* lookup(), { runId: turn.runId, attemptId: turn.attemptId });
          yield* Deferred.succeed(finish, undefined);
          yield* harness.awaitTerminal(1);
          assert.isUndefined(yield* lookup());
        }).pipe(Effect.provide(layerAdapterTest)),
      ),
  );

  it.effect("gives the Codex shell and stdio servers the agent context", () =>
    Effect.gen(function* () {
      const scenario = "launch-mcp-servers";
      yield* (yield* McpProviderSessions.McpProviderSessions).set({
        environmentId: EnvironmentId.make("environment-codex-mcp"),
        threadId: ThreadId.make(`thread-${scenario}`),
        providerSessionId: `provider-session-${scenario}`,
        providerInstanceId: ProviderInstanceId.make("codex"),
        endpoint: "http://127.0.0.1:43123/mcp",
        authorizationHeader: "Bearer secret-codex-token",
        browserToolsAvailable: true,
        tools: {
          servers: [
            {
              name: "shared",
              transport: {
                type: "stdio",
                command: "node",
                args: ["shared.js"],
                env: [
                  { name: "SOURCE", value: "pilot", sensitive: false },
                  { name: "T3CODE_THREAD_ID", value: "stale", sensitive: false },
                ],
              },
            },
            {
              name: "managed",
              transport: { type: "stdio", command: "node", args: [], env: [] },
            },
            {
              name: "switched",
              transport: { type: "http", url: "https://example.com/mcp", headers: [] },
            },
          ],
          disabledSkills: [],
          // Only a server Codex's config defines takes the switch; another name would fail it.
          disabledAgentMcpServers: ["absent", "dotted.name", "remote"],
          fingerprint: "a",
        },
      });
      const requests: Array<unknown> = [];
      const preamble = codexReplayPreamble({
        nativeThreadId: "launch-mcp-thread",
        nativeTurnId: "unused",
        prompt: "unused",
      });
      const { serverConfig } = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario,
          entries: [
            ...preamble.slice(0, 3),
            {
              type: "expect_outbound",
              label: "config/read",
              frame: { id: 2, method: "config/read", params: { includeLayers: false } },
            },
            {
              type: "emit_inbound",
              label: "config/read",
              frame: {
                id: 2,
                result: {
                  config: {
                    mcp_servers: {
                      envprobe: { command: "python3", env: { FOO: "bar" } },
                      shared: { command: "node" },
                      switched: { command: "node" },
                      remote: { url: "https://example.com/mcp" },
                      "dotted.name": { command: "node" },
                    },
                  },
                  origins: {},
                },
              },
            },
            ...preamble.slice(3, 5).map((entry) => withReplayRequestId(entry, 3)),
          ],
        }),
        () => Effect.void,
        (method, params) =>
          Effect.sync(() => {
            if (method === "thread/start") requests.push(params);
          }),
      );
      assert.deepEqual(requests, [
        {
          cwd: "/workspace",
          model: "gpt-5.4",
          threadSource: "user",
          config: {
            "tools.update_plan.enabled": true,
            mcp_optional_startup_grace_ms: 10_000,
            "features.concurrent_reasoning_summaries": true,
            "shell_environment_policy.set.T3CODE_THREAD_ID": `thread-${scenario}`,
            "shell_environment_policy.set.T3CODE_AGENT_STATE_DIR": serverConfig.stateDir,
            "mcp_servers.envprobe.env.T3CODE_THREAD_ID": `thread-${scenario}`,
            "mcp_servers.envprobe.env.T3CODE_MCP_SERVER": "1",
            "mcp_servers.shared": {
              command: "node",
              args: ["shared.js"],
              env: {
                SOURCE: "pilot",
                T3CODE_THREAD_ID: `thread-${scenario}`,
                T3CODE_MCP_SERVER: "1",
              },
            },
            "mcp_servers.managed": {
              command: "node",
              args: [],
              env: { T3CODE_THREAD_ID: `thread-${scenario}`, T3CODE_MCP_SERVER: "1" },
            },
            // Codex merges same-name entries and rejects a config with both a command and a URL.
            "mcp_servers.switched.env.T3CODE_THREAD_ID": `thread-${scenario}`,
            "mcp_servers.switched.env.T3CODE_MCP_SERVER": "1",
            "mcp_servers.switched.env.T3CODE_AGENT_STATE_DIR": serverConfig.stateDir,
            "mcp_servers.remote.enabled": false,
            "mcp_servers.envprobe.env.T3CODE_AGENT_STATE_DIR": serverConfig.stateDir,
            "mcp_servers.t3-code": {
              url: "http://127.0.0.1:43123/mcp",
              tool_timeout_sec: 3_900,
              http_headers: { Authorization: "Bearer secret-codex-token" },
              disabled_tools: ["t3_thread_wait", "delegate_task"],
            },
            "mcp_servers.t3-code-direct": {
              url: "http://127.0.0.1:43123/mcp",
              tool_timeout_sec: 3_900,
              http_headers: {
                Authorization: "Bearer secret-codex-token",
                "t3-direct-tools": "1",
              },
              enabled_tools: ["t3_thread_wait", "delegate_task"],
              omit_tools_from: ["code_mode", "deferred"],
            },
          },
        },
      ]);
    }).pipe(Effect.scoped, Effect.provide(layerAdapterTest)),
  );

  it.effect("retains exact terminals after more than 32 unrelated provider threads complete", () =>
    Effect.gen(function* () {
      const rounds = Array.from({ length: 34 }, (_, index) => ({
        nativeThreadId: `terminal-evidence-thread-${index}`,
        nativeTurnId: `terminal-evidence-turn-${index}`,
        prompt: `Complete request ${index}.`,
      }));
      const first = rounds[0]!;
      const latestNativeTurnId = "terminal-evidence-latest-turn";
      const latestPrompt = "Complete the newer request.";
      const completedEntry = (
        nativeThreadId: string,
        nativeTurnId: string,
        label: string,
      ): CodexReplay.CodexAppServerReplayEntry => ({
        type: "emit_inbound",
        label,
        frame: {
          method: "turn/completed",
          params: {
            threadId: nativeThreadId,
            turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
          },
        },
      });
      const transcript = makeCodexReplayTranscript({
        scenario: "terminal-evidence-across-provider-threads",
        entries: [
          ...rounds.flatMap((round, index) => {
            const preamble = codexReplayPreamble(round);
            return [
              ...(index === 0 ? preamble : preamble.slice(3)).map((entry) =>
                "frame" in entry &&
                Predicate.isObject(entry.frame) &&
                typeof entry.frame.id === "number"
                  ? { ...entry, frame: { ...entry.frame, id: entry.frame.id + index * 2 } }
                  : entry,
              ),
              completedEntry(round.nativeThreadId, round.nativeTurnId, `completed-${index}`),
            ];
          }),
          ...codexReplayPreamble({
            nativeThreadId: first.nativeThreadId,
            nativeTurnId: latestNativeTurnId,
            prompt: latestPrompt,
          })
            .slice(5)
            .map((entry) =>
              "frame" in entry && Predicate.isObject(entry.frame) && "id" in entry.frame
                ? { ...entry, frame: { ...entry.frame, id: 70 } }
                : entry,
            ),
          completedEntry(first.nativeThreadId, latestNativeTurnId, "completed-latest"),
        ],
      });
      const terminalReceipts =
        yield* Queue.unbounded<
          Extract<ProviderAdapter.ProviderAdapterEvent, { type: "turn.terminal" }>
        >();
      const allowLatestCompletion = yield* Deferred.make<void>();
      const harness = yield* makeCodexReplayHarness(
        transcript,
        (event) =>
          event.type === "turn.terminal" ? Queue.offer(terminalReceipts, event) : Effect.void,
        () => Effect.void,
        undefined,
        (entry) =>
          entry.label === "completed-latest" ? Deferred.await(allowLatestCompletion) : Effect.void,
      );
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      for (const [index, round] of rounds.entries()) {
        const threadId =
          index === 0 ? harness.threadId : ThreadId.make(`thread-terminal-evidence-${index}`);
        const providerThread =
          index === 0
            ? harness.providerThread
            : yield* harness.runtime.ensureThread({
                threadId,
                modelSelection: CODEX_TEST_MODEL_SELECTION,
                runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
              });
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId,
            providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make(`terminal-evidence-attempt-${index}`),
            text: round.prompt,
          }),
        );
        const terminal = yield* Queue.take(terminalReceipts);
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
            driver: CodexAdapterSupport.CODEX_DRIVER_KIND,
            nativeTurnId: round.nativeTurnId,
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
      // The orchestrator can still see this turn as running until it acknowledges the terminal.
      const lateSteer = yield* harness.runtime
        .steerTurn({
          threadId: harness.threadId,
          runId: RunId.make("run:late-steer"),
          providerThread: harness.providerThread,
          providerTurnId: firstTerminal.providerTurnId,
          message: {
            messageId: MessageId.make("message:late-steer"),
            text: "Follow up after the first turn.",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        })
        .pipe(Effect.flip);
      assert.instanceOf(lateSteer, ProviderAdapter.ProviderAdapterSteerDeclinedError);
      const latestProviderTurnId = idAllocator.derive.providerTurn({
        driver: CodexAdapterSupport.CODEX_DRIVER_KIND,
        nativeTurnId: latestNativeTurnId,
      });
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("terminal-evidence-latest-attempt"),
          text: latestPrompt,
        }),
      );
      assert.deepEqual(
        yield* harness.runtime.inspectTurn!({
          providerThread: harness.providerThread,
          providerTurnId: latestProviderTurnId,
        }),
        { status: "active" },
      );
      yield* Deferred.succeed(allowLatestCompletion, undefined);
      const latestTerminal = yield* Queue.take(terminalReceipts);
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
    }).pipe(Effect.scoped, Effect.provide(layerAdapterTest)),
  );

  it.effect("records Codex 429 warnings separately from the protocol retry lifecycle", () =>
    Effect.gen(function* () {
      const scenario = "codex-diagnostic-retry";
      const nativeThreadId = "native-diagnostic-thread";
      const nativeTurnId = "native-diagnostic-turn";
      const allowProtocolRetry = yield* Deferred.make<void>();
      const allowRecovery = yield* Deferred.make<void>();
      const transcript = makeCodexReplayTranscript({
        scenario,
        entries: [
          ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "Continue." }),
          {
            type: "emit_inbound",
            label: "error/retry",
            frame: {
              method: "error",
              params: {
                threadId: nativeThreadId,
                turnId: nativeTurnId,
                willRetry: true,
                error: {
                  message: "Reconnecting... 2/5",
                  additionalDetails: "exceeded retry limit, last status: 429 Too Many Requests",
                  codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 429 } },
                },
              },
            },
          },
          {
            type: "emit_inbound",
            label: "item/agentMessage/delta",
            frame: {
              method: "item/agentMessage/delta",
              params: {
                threadId: nativeThreadId,
                turnId: nativeTurnId,
                itemId: "answer",
                delta: "Ready.",
              },
            },
          },
          {
            type: "emit_inbound",
            label: "turn/completed",
            frame: {
              method: "turn/completed",
              params: {
                threadId: nativeThreadId,
                turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
              },
            },
          },
        ],
      });
      const harness = yield* makeCodexReplayHarness(
        transcript,
        undefined,
        undefined,
        undefined,
        ({ label }) =>
          label === "error/retry"
            ? Deferred.await(allowProtocolRetry)
            : label === "item/agentMessage/delta"
              ? Deferred.await(allowRecovery)
              : Effect.void,
      );
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-diagnostic-retry"),
          text: "Continue.",
        }),
      );
      const retryItems = () =>
        harness.events.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "error" &&
          event.turnItem.retry !== undefined
            ? [event.turnItem]
            : [],
        );
      const diagnostic = {
        turnId: nativeTurnId,
        atMs: DateTime.toEpochMillis(yield* DateTime.now),
        attempt: 1,
        maxAttempts: 5,
        retryDelayMs: 540_990,
      };
      yield* harness.reportRetryDiagnostic({ ...diagnostic, turnId: "unrelated-turn" });
      yield* harness.reportRetryDiagnostic(diagnostic);
      yield* harness.reportRetryDiagnostic(diagnostic);
      yield* harness.until(() => retryItems().length >= 2);
      const [first, second] = retryItems();
      assert.isDefined(first);
      assert.isDefined(second);
      if (first === undefined || second === undefined) return;
      assert.notStrictEqual(first.id, second.id);
      assert.equal(first.status, "completed");
      assert.equal(first.failure.code, "codexModelProviderRateLimited");
      assert.equal(first.failure.class, "transport_error");
      assert.deepStrictEqual(first.retry, { attempt: 1, maxAttempts: 5, retryDelayMs: 540_990 });

      yield* TestClock.adjust("11 minutes");
      assert.isEmpty(harness.terminalEvents());
      yield* Deferred.succeed(allowProtocolRetry, undefined);
      yield* harness.until(() => retryItems().length >= 3);
      const protocol = retryItems().at(-1);
      assert.equal(protocol?.status, "running");
      assert.notStrictEqual(protocol?.id, first.id);
      assert.notStrictEqual(protocol?.id, second.id);
      assert.deepStrictEqual(protocol?.retry, { attempt: 2, maxAttempts: 5, retryDelayMs: null });
      yield* Deferred.succeed(allowRecovery, undefined);
      yield* harness.firstTerminal;
      assert.deepStrictEqual(
        retryItems().map((item) => [item.id, item.status]),
        [
          [first.id, "completed"],
          [second.id, "completed"],
          [protocol?.id, "running"],
          [protocol?.id, "completed"],
        ],
      );
      assert.equal(harness.terminalEvents()[0]?.status, "completed");
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  const BG_SCENARIO = "codex-bg-exec-wake";
  const BG_NATIVE_THREAD = "native-codex-bg-thread";
  const BG_NATIVE_TURN = "native-codex-bg-turn";
  const BG_COMMAND_ITEM = "call-codex-bg-command";
  const BG_COMMAND = "sleep 20 && echo CODEX_BG_WAKE_DONE";
  const BG_PROMPT = "Start the sleep in the background and reply STARTED.";

  const backgroundCommandItem = (status: "inProgress" | "completed"): Record<string, unknown> => ({
    type: "commandExecution",
    id: BG_COMMAND_ITEM,
    command: BG_COMMAND,
    cwd: "/workspace",
    processId: "4242",
    source: "unifiedExecStartup",
    status,
    commandActions: [{ type: "unknown", command: BG_COMMAND }],
    aggregatedOutput: status === "completed" ? "CODEX_BG_WAKE_DONE\n" : null,
    exitCode: status === "completed" ? 0 : null,
    durationMs: status === "completed" ? 25_000 : null,
  });

  const backgroundExecTranscript = makeCodexReplayTranscript({
    scenario: BG_SCENARIO,
    entries: [
      ...codexReplayPreamble({
        nativeThreadId: BG_NATIVE_THREAD,
        nativeTurnId: BG_NATIVE_TURN,
        prompt: BG_PROMPT,
      }),
      {
        type: "emit_inbound",
        label: "item/started/command",
        frame: {
          method: "item/started",
          params: {
            item: backgroundCommandItem("inProgress"),
            threadId: BG_NATIVE_THREAD,
            turnId: BG_NATIVE_TURN,
            startedAtMs: 1782622440500,
          },
        },
      },
      {
        type: "emit_inbound",
        label: "item/completed/root-answer",
        frame: {
          method: "item/completed",
          params: {
            item: {
              type: "agentMessage",
              id: "root-answer-bg",
              text: "STARTED",
              phase: "final_answer",
              memoryCitation: null,
            },
            threadId: BG_NATIVE_THREAD,
            turnId: BG_NATIVE_TURN,
            completedAtMs: 1782622441000,
          },
        },
      },
      {
        type: "emit_inbound",
        label: "turn/completed",
        frame: {
          method: "turn/completed",
          params: {
            threadId: BG_NATIVE_THREAD,
            turn: makeCodexReplayTurn({ id: BG_NATIVE_TURN, status: "completed" }),
          },
        },
      },
      {
        type: "emit_inbound",
        label: "item/completed/command-late",
        afterMs: 30_000,
        frame: {
          method: "item/completed",
          params: {
            item: backgroundCommandItem("completed"),
            threadId: BG_NATIVE_THREAD,
            turnId: BG_NATIVE_TURN,
            completedAtMs: 1782622465500,
          },
        },
      },
    ],
  });

  // A completed turn asks Codex which retained commands still have a live terminal.
  const backgroundTerminalLive = (id: number, processIds: ReadonlyArray<string> = ["4242"]) => [
    {
      type: "expect_outbound" as const,
      label: "list-live-background-terminals",
      frame: {
        id,
        method: "thread/backgroundTerminals/list",
        params: { threadId: BG_NATIVE_THREAD },
      },
    },
    {
      type: "emit_inbound" as const,
      label: "list-live-background-terminals",
      frame: {
        id,
        result: { data: processIds.map((processId) => ({ processId })), nextCursor: null },
      },
    },
  ];

  it.effect.each([
    {
      name: "a sibling command finishes first",
      other: { processId: "4243" },
      live: ["4243"],
      expected: ["running", "cancelled", "completed"],
    },
    {
      name: "its process id is unknown and a terminal is unclaimed",
      other: undefined,
      live: ["9999"],
      expected: ["running", "completed"],
    },
  ] as const)("routes a late command result when $name", ({ other, live, expected }) =>
    Effect.gen(function* () {
      const inbound = (label: string, method: string, item: Record<string, unknown>) => ({
        type: "emit_inbound" as const,
        label,
        frame: { method, params: { item, threadId: BG_NATIVE_THREAD, turnId: BG_NATIVE_TURN } },
      });
      const sibling = (status: "inProgress" | "completed") => ({
        ...backgroundCommandItem(status),
        id: "call-codex-bg-other",
        processId: other?.processId ?? null,
      });
      const [, ...settle] = backgroundExecTranscript.entries.slice(-4, -1);
      const settled = yield* Deferred.make<void>();
      const waitsRegistered = yield* Deferred.make<void>();
      const commandCancelled = yield* Deferred.make<void>();
      const allowSiblingCompletion = yield* Deferred.make<void>();
      const transcript = makeCodexReplayTranscript({
        scenario: `codex-bg-late-result-${other === undefined ? "no-pid" : "sibling"}`,
        entries: [
          ...backgroundExecTranscript.entries.slice(0, -4),
          other === undefined
            ? inbound("item/started/command", "item/started", {
                ...backgroundCommandItem("inProgress"),
                processId: null,
              })
            : backgroundExecTranscript.entries.at(-4)!,
          ...(other === undefined
            ? []
            : [inbound("item/started/other", "item/started", sibling("inProgress"))]),
          ...settle,
          {
            type: "expect_outbound",
            label: "list-background-terminals",
            frame: {
              id: 4,
              method: "thread/backgroundTerminals/list",
              params: { threadId: BG_NATIVE_THREAD },
            },
          },
          {
            type: "emit_inbound",
            label: "list-background-terminals",
            frame: {
              id: 4,
              result: { data: live.map((processId) => ({ processId })), nextCursor: null },
            },
          },
          ...(other === undefined
            ? []
            : [inbound("item/completed/other", "item/completed", sibling("completed"))]),
          inbound(
            "item/completed/command-late",
            "item/completed",
            backgroundCommandItem("completed"),
          ),
        ],
      });
      const harness = yield* makeCodexReplayHarness(
        other === undefined ? transcript : { ...transcript, backgroundWait: true },
        (event) => {
          if (
            event.type !== "turn_item.updated" ||
            event.turnItem.nativeItemRef?.nativeId !== BG_COMMAND_ITEM
          ) {
            return Effect.void;
          }
          if (event.turnItem.status === "cancelled") {
            return Deferred.succeed(commandCancelled, undefined);
          }
          return event.turnItem.status === "completed"
            ? Deferred.succeed(settled, undefined)
            : Effect.void;
        },
        undefined,
        undefined,
        (entry) => {
          if (other !== undefined && entry.label === "turn/completed") {
            return Deferred.await(waitsRegistered);
          }
          return entry.label === "item/completed/other"
            ? Deferred.await(allowSiblingCompletion)
            : Effect.void;
        },
      );
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-codex-bg-late-result"),
          text: BG_PROMPT,
        }),
      );
      if (other !== undefined) {
        yield* harness.until(() =>
          harness.events.some(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.nativeItemRef?.nativeId === "call-codex-bg-other" &&
              event.turnItem.status === "running",
          ),
        );
        assert.deepEqual(
          yield* harness.runtime.awaitBackgroundTasks!({
            providerThread: harness.providerThread,
            taskIds: ["4242", other.processId],
            awaited: true,
          }),
          { matched: ["4242", other.processId] },
        );
        yield* Deferred.succeed(waitsRegistered, undefined);
        yield* Deferred.await(commandCancelled);
        assert.deepEqual(
          harness.pendingBackgroundTasks().map((task) => task.taskId),
          ["call-codex-bg-other"],
        );
        yield* Deferred.succeed(allowSiblingCompletion, undefined);
      }
      yield* Deferred.await(settled);
      assert.deepEqual(
        harness.events.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === BG_COMMAND_ITEM
            ? [event.turnItem.status]
            : [],
        ),
        [...expected],
      );
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("orders a drained marker after native node-first command completion emission", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const allowCompletion = yield* Deferred.make<void>();
        const firstMarker = yield* Deferred.make<void>();
        const drained = yield* Deferred.make<void>();
        let runtime: ProviderAdapter.ProviderAdapterSessionRuntime | undefined;
        let thread: OrchestrationV2ProviderThread | undefined;
        const lateCompletion = backgroundExecTranscript.entries.at(-1);
        assert(lateCompletion?.type === "emit_inbound");
        const entries = [
          ...backgroundExecTranscript.entries.slice(0, -1),
          ...backgroundTerminalLive(4),
          { ...lateCompletion, afterMs: 0 },
        ];
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({ scenario: "native-completion-drain-marker", entries }),
          (event) =>
            Effect.gen(function* () {
              if (event.type === "events.barrier") {
                yield* event.after;
              } else if (
                event.type === "node.updated" &&
                event.node.nativeItemRef?.nativeId === BG_COMMAND_ITEM &&
                event.node.status === "completed"
              ) {
                assert.isFalse(yield* runtime!.hasPendingBackgroundWorkForThread!(thread!));
                yield* runtime!.publishEventsBarrier!({
                  observe: runtime!.hasPendingBackgroundWorkForThread!(thread!).pipe(
                    Effect.map((pending) =>
                      pending ? ("pending" as const) : ("drained" as const),
                    ),
                  ),
                  after: (captured) =>
                    Effect.gen(function* () {
                      assert.equal(captured, "drained");
                      const completions = harness.events.filter(
                        (value) =>
                          value.type === "turn_item.updated" &&
                          value.turnItem.type === "command_execution" &&
                          value.turnItem.status === "completed",
                      );
                      assert.lengthOf(completions, 1);
                      const completion = completions[0];
                      assert.isTrue(
                        completion?.type === "turn_item.updated" &&
                          completion.turnItem.type === "command_execution" &&
                          completion.turnItem.output === "CODEX_BG_WAKE_DONE\n" &&
                          completion.turnItem.exitCode === 0,
                      );
                      yield* Deferred.succeed(drained, undefined);
                    }),
                });
              }
            }),
          undefined,
          undefined,
          (entry) =>
            entry.label === "item/completed/command-late"
              ? Deferred.await(allowCompletion)
              : Effect.void,
        );
        runtime = harness.runtime;
        thread = harness.providerThread;
        yield* runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: thread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("native-completion-drain-attempt"),
            text: BG_PROMPT,
          }),
        );
        yield* harness.firstTerminal;
        yield* runtime.publishEventsBarrier!({
          observe: runtime.hasPendingBackgroundWorkForThread!(thread).pipe(
            Effect.map((pending) => (pending ? ("pending" as const) : ("drained" as const))),
          ),
          after: (captured) =>
            Effect.gen(function* () {
              assert.equal(captured, "pending");
              yield* Deferred.succeed(firstMarker, undefined);
            }),
        });
        yield* Deferred.await(firstMarker);
        yield* Deferred.succeed(allowCompletion, undefined);
        yield* Deferred.await(drained);
      }).pipe(Effect.provide(layerAdapterTest)),
    ),
  );

  const RESUME_SCENARIO = "codex-resume-subagent";
  const RESUME_NATIVE_THREAD = "native-codex-resume-thread";
  const RESUME_NATIVE_TURN = "native-codex-resume-root-turn";
  const RESUME_CHILD_THREAD = "native-codex-resume-child-thread";
  const RESUME_CHILD_TURN_1 = "native-codex-resume-child-turn-1";
  const RESUME_CHILD_TURN_2 = "native-codex-resume-child-turn-2";
  const RESUME_PROMPT = "Spawn a sub-agent, nudge it, and reply NUDGED.";

  const childAgentMessage = (input: {
    readonly id: string;
    readonly text: string;
    readonly turnId: string;
    readonly completedAtMs: number;
    readonly afterMs?: number;
    readonly omitPhase?: boolean;
  }): CodexReplay.CodexAppServerReplayEntry => ({
    type: "emit_inbound",
    label: `item/completed/${input.id}`,
    ...(input.afterMs === undefined ? {} : { afterMs: input.afterMs }),
    frame: {
      method: "item/completed",
      params: {
        item: {
          type: "agentMessage",
          id: input.id,
          text: input.text,
          ...(input.omitPhase ? {} : { phase: "final_answer" as const }),
          memoryCitation: null,
        },
        threadId: RESUME_CHILD_THREAD,
        turnId: input.turnId,
        completedAtMs: input.completedAtMs,
      },
    },
  });

  const childTurnStarted = (
    turnId: string,
    afterMs?: number,
  ): CodexReplay.CodexAppServerReplayEntry => ({
    type: "emit_inbound",
    label: `turn/started/${turnId}`,
    ...(afterMs === undefined ? {} : { afterMs }),
    frame: {
      method: "turn/started",
      params: {
        threadId: RESUME_CHILD_THREAD,
        turn: {
          ...makeCodexReplayTurn({ id: turnId, status: "inProgress" }),
          startedAt: turnId === RESUME_CHILD_TURN_2 ? 1782622470 : 1782622440,
        },
      },
    },
  });

  const childTurnCompleted = (
    turnId: string,
    afterMs?: number,
  ): CodexReplay.CodexAppServerReplayEntry => ({
    type: "emit_inbound",
    label: `turn/completed/${turnId}`,
    ...(afterMs === undefined ? {} : { afterMs }),
    frame: {
      method: "turn/completed",
      params: {
        threadId: RESUME_CHILD_THREAD,
        turn: makeCodexReplayTurn({ id: turnId, status: "completed" }),
      },
    },
  });

  const resumeSubagentTranscript = makeCodexReplayTranscript({
    scenario: RESUME_SCENARIO,
    entries: [
      ...codexReplayPreamble({
        nativeThreadId: RESUME_NATIVE_THREAD,
        nativeTurnId: RESUME_NATIVE_TURN,
        prompt: RESUME_PROMPT,
      }),
      {
        type: "emit_inbound",
        label: "item/completed/subAgentActivity-started",
        frame: {
          method: "item/completed",
          params: {
            item: {
              type: "subAgentActivity",
              id: "call-codex-resume-spawn",
              kind: "started",
              agentThreadId: RESUME_CHILD_THREAD,
              agentPath: "/root/resume_agent",
            },
            threadId: RESUME_NATIVE_THREAD,
            turnId: RESUME_NATIVE_TURN,
            completedAtMs: 1782622441000,
          },
        },
      },
      childTurnStarted(RESUME_CHILD_TURN_1),
      childAgentMessage({
        id: "child-first-answer",
        text: "CODEX_FIRST_DONE",
        turnId: RESUME_CHILD_TURN_1,
        completedAtMs: 1782622442000,
      }),
      childAgentMessage({
        id: "child-first-answer-empty",
        text: "",
        turnId: RESUME_CHILD_TURN_1,
        completedAtMs: 1782622442001,
        omitPhase: true,
      }),
      childAgentMessage({
        id: "child-first-answer-duplicate",
        text: "CODEX_FIRST_DONE",
        turnId: RESUME_CHILD_TURN_1,
        completedAtMs: 1782622442002,
      }),
      childTurnCompleted(RESUME_CHILD_TURN_1, 100),
      {
        type: "emit_inbound",
        label: "item/completed/root-answer",
        frame: {
          method: "item/completed",
          params: {
            item: {
              type: "agentMessage",
              id: "root-answer-resume",
              text: "NUDGED",
              phase: "final_answer",
              memoryCitation: null,
            },
            threadId: RESUME_NATIVE_THREAD,
            turnId: RESUME_NATIVE_TURN,
            completedAtMs: 1782622443000,
          },
        },
      },
      {
        type: "emit_inbound",
        label: "turn/completed/root",
        frame: {
          method: "turn/completed",
          params: {
            threadId: RESUME_NATIVE_THREAD,
            turn: makeCodexReplayTurn({ id: RESUME_NATIVE_TURN, status: "completed" }),
          },
        },
      },
      childTurnStarted(RESUME_CHILD_TURN_2, 30_000),
      childAgentMessage({
        id: "child-resume-answer",
        text: "CODEX_RESUME_DONE",
        turnId: RESUME_CHILD_TURN_2,
        completedAtMs: 1782622480000,
        afterMs: 30_000,
      }),
      childTurnCompleted(RESUME_CHILD_TURN_2),
    ],
  });

  const lateChildPrefix = () => {
    const entries = resumeSubagentTranscript.entries;
    const labelIndex = (label: string) =>
      entries.findIndex((entry) => entry.type === "emit_inbound" && entry.label === label);
    const rootCompleted = labelIndex("turn/completed/root");
    return {
      spawned: entries.slice(0, labelIndex(`turn/started/${RESUME_CHILD_TURN_1}`) + 1),
      rootFinished: entries.slice(rootCompleted - 1, rootCompleted + 1),
    };
  };

  it.effect("releases a known child's pending MCP call when it ends before turn/started", () =>
    Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      const threadId = ThreadId.make(`thread-${RESUME_SCENARIO}`);
      const config = {
        environmentId: EnvironmentId.make("env-native-child"),
        threadId,
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerSessionId: "credential-native-child",
        endpoint: "http://localhost/mcp",
        authorizationHeader: "Bearer native-child",
        browserToolsAvailable: true,
      };
      const lookup = sessions.resolveExecution({
        threadId,
        providerSessionId: config.providerSessionId,
        authorizationHeader: config.authorizationHeader,
        metadata: {
          "x-codex-turn-metadata": {
            thread_id: RESUME_CHILD_THREAD,
            turn_id: RESUME_CHILD_TURN_1,
          },
        },
      });
      const releaseChildEnd = yield* Deferred.make<void>();
      const childEnded = yield* Deferred.make<void>();
      const { spawned, rootFinished } = lateChildPrefix();
      const startParams = yield* CodexAdapter.buildCodexTurnStartParams({
        nativeThreadId: RESUME_NATIVE_THREAD,
        codexInput: [{ type: "text", text: RESUME_PROMPT }],
        runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
        modelSelection: CODEX_TEST_MODEL_SELECTION,
        hasT3Mcp: true,
      });
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: RESUME_SCENARIO,
          entries: [
            ...spawned.flatMap((entry) =>
              entry.type === "emit_inbound" && entry.label === `turn/started/${RESUME_CHILD_TURN_1}`
                ? []
                : entry.type === "expect_outbound" &&
                    entry.label === "turn/start" &&
                    Predicate.isObject(entry.frame)
                  ? [{ ...entry, frame: { ...entry.frame, params: startParams } }]
                  : [entry],
            ),
            ...rootFinished,
            {
              type: "emit_inbound",
              label: "child-ended-before-turn-started",
              frame: {
                method: "item/completed",
                params: {
                  item: {
                    type: "subAgentActivity",
                    id: "child-ended",
                    kind: "interrupted",
                    agentThreadId: RESUME_CHILD_THREAD,
                    agentPath: "/root/resume_agent",
                  },
                  threadId: RESUME_NATIVE_THREAD,
                  turnId: RESUME_NATIVE_TURN,
                  completedAtMs: 1782622444000,
                },
              },
            },
          ],
        }),
        (event) =>
          event.type === "subagent.updated" && event.subagent.status === "interrupted"
            ? Deferred.succeed(childEnded, undefined)
            : Effect.void,
        undefined,
        undefined,
        (entry) =>
          entry.label === "child-ended-before-turn-started"
            ? Deferred.await(releaseChildEnd)
            : Effect.void,
      );
      yield* sessions.set(config);
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("child-ended-before-turn-started"),
          text: RESUME_PROMPT,
        }),
      );
      yield* harness.awaitTerminal(1);
      const earlyCall = yield* lookup.pipe(Effect.forkChild({ startImmediately: true }));
      assert.isUndefined(earlyCall.pollUnsafe());
      yield* Deferred.succeed(releaseChildEnd, undefined);
      yield* Deferred.await(childEnded);
      assert.isUndefined(yield* Fiber.join(earlyCall));
      assert.isUndefined(yield* lookup);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each(["before root completion", "after newer root starts"] as const)(
    "leaves a late child's result to the root's next turn when one is running (%s)",
    (childStart) =>
      Effect.gen(function* () {
        const sessions = yield* McpProviderSessions.McpProviderSessions;
        const threadId = ThreadId.make(`thread-${RESUME_SCENARIO}`);
        const config = {
          environmentId: EnvironmentId.make("env-native-child"),
          threadId,
          providerInstanceId: ProviderInstanceId.make("codex"),
          providerSessionId: "credential-native-child",
          endpoint: "http://localhost/mcp",
          authorizationHeader: "Bearer native-child",
          browserToolsAvailable: true,
        };
        const lookup = (nativeThreadId = RESUME_CHILD_THREAD, nativeTurnId = RESUME_CHILD_TURN_1) =>
          sessions.resolveExecution({
            threadId,
            providerSessionId: config.providerSessionId,
            authorizationHeader: config.authorizationHeader,
            metadata: {
              "x-codex-turn-metadata": { thread_id: nativeThreadId, turn_id: nativeTurnId },
            },
          });
        const secondStarted = yield* Deferred.make<void>();
        const childStartPending = yield* Deferred.make<void>();
        const releaseChildStart = yield* Deferred.make<void>();
        const releaseChild = yield* Deferred.make<void>();
        const secondPrompt = "Wait for the sub-agent.";
        const secondTurn = "native-codex-resume-root-turn-2";
        const nativeMcpStart = (text: string) =>
          CodexAdapter.buildCodexTurnStartParams({
            nativeThreadId: RESUME_NATIVE_THREAD,
            codexInput: [{ type: "text", text }],
            runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
            modelSelection: CODEX_TEST_MODEL_SELECTION,
            hasT3Mcp: true,
          });
        const firstStartParams = yield* nativeMcpStart(RESUME_PROMPT);
        const secondStartParams = yield* nativeMcpStart(secondPrompt);
        const { spawned, rootFinished } = lateChildPrefix();
        // Reuse the preamble's turn/start exchange under the session's next request id.
        const secondTurnStart = codexReplayPreamble({
          nativeThreadId: RESUME_NATIVE_THREAD,
          nativeTurnId: secondTurn,
          prompt: secondPrompt,
        })
          .slice(-3)
          .map((entry) =>
            entry.type !== "runtime_exit" &&
            typeof entry.frame === "object" &&
            entry.frame !== null &&
            "id" in entry.frame
              ? {
                  ...entry,
                  frame: {
                    ...entry.frame,
                    id: 4,
                    ...(entry.type === "expect_outbound" && entry.label === "turn/start"
                      ? { params: secondStartParams }
                      : {}),
                  },
                }
              : entry,
          );
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: RESUME_SCENARIO,
            entries: [
              ...spawned
                .flatMap((entry) =>
                  childStart === "after newer root starts" &&
                  entry.type === "emit_inbound" &&
                  entry.label === `turn/started/${RESUME_CHILD_TURN_1}`
                    ? []
                    : [entry],
                )
                .map((entry) =>
                  entry.type === "expect_outbound" &&
                  entry.label === "turn/start" &&
                  Predicate.isObject(entry.frame)
                    ? { ...entry, frame: { ...entry.frame, params: firstStartParams } }
                    : entry,
                ),
              ...rootFinished,
              ...secondTurnStart,
              ...(childStart === "after newer root starts"
                ? [childTurnStarted(RESUME_CHILD_TURN_1)]
                : []),
              childAgentMessage({
                id: "child-late-answer",
                text: "CHILD_DURING_SECOND_TURN",
                turnId: RESUME_CHILD_TURN_1,
                completedAtMs: 1782622480000,
              }),
              childTurnCompleted(RESUME_CHILD_TURN_1),
              {
                type: "emit_inbound",
                label: "turn/completed/root-2",
                frame: {
                  method: "turn/completed",
                  params: {
                    threadId: RESUME_NATIVE_THREAD,
                    turn: makeCodexReplayTurn({ id: secondTurn, status: "completed" }),
                  },
                },
              },
            ],
          }),
          (event) =>
            event.type === "provider_turn.updated" &&
            event.threadId === threadId &&
            event.providerTurn.nativeTurnRef?.nativeId === secondTurn &&
            event.providerTurn.status === "running"
              ? Deferred.succeed(secondStarted, undefined).pipe(Effect.asVoid)
              : Effect.void,
          undefined,
          undefined,
          (entry) =>
            childStart === "after newer root starts" &&
            entry.label === `turn/started/${RESUME_CHILD_TURN_1}`
              ? Deferred.succeed(childStartPending, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseChildStart)),
                )
              : entry.label === "item/completed/child-late-answer"
                ? Deferred.await(releaseChild)
                : Effect.void,
        );
        yield* sessions.set(config);

        const turnInput = (index: number, text: string) =>
          Effect.gen(function* () {
            return {
              ...makeCodexTestTurnInput({
                threadId: harness.threadId,
                providerThread: harness.providerThread,
                now: yield* DateTime.now,
                attemptId: RunAttemptId.make(`attempt-codex-active-root-${index}`),
                text,
              }),
              runOrdinal: index,
              providerTurnOrdinal: index,
            };
          });
        const first = yield* turnInput(1, RESUME_PROMPT);
        yield* harness.runtime.startTurn(first);
        yield* harness.awaitTerminal(1);
        if (childStart === "before root completion") {
          const owner = yield* lookup();
          assert.deepEqual<unknown>(owner, {
            runId: first.runId,
            attemptId: first.attemptId,
          });
        }
        assert.isUndefined(yield* lookup(RESUME_NATIVE_THREAD, RESUME_NATIVE_TURN));
        assert.isUndefined(yield* lookup("foreign-native-thread"));
        yield* harness.runtime.startTurn(yield* turnInput(2, secondPrompt));
        yield* Deferred.await(secondStarted);
        if (childStart === "after newer root starts") yield* Deferred.await(childStartPending);
        const earlyCall = yield* lookup().pipe(Effect.forkChild({ startImmediately: true }));
        const unknownCall = yield* lookup(RESUME_CHILD_THREAD, "unknown-native-turn").pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        if (childStart === "after newer root starts") {
          assert.isUndefined(earlyCall.pollUnsafe());
          yield* Deferred.succeed(releaseChildStart, undefined);
        }
        const owner = yield* Fiber.join(earlyCall);
        assert.deepEqual<unknown>(owner, {
          runId: first.runId,
          attemptId: first.attemptId,
        });
        assert.isUndefined(yield* Fiber.join(unknownCall));
        yield* Deferred.succeed(releaseChild, undefined);
        yield* harness.awaitTerminal(2);
        assert.isUndefined(yield* lookup());
        assert.equal(harness.subagentUpdates().at(-1)?.subagent.result, "CHILD_DURING_SECOND_TURN");
        assert.lengthOf(harness.continuationRequests, 0);
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  const codexReplayThreadResult = (input: {
    readonly nativeThreadId: string;
    readonly forkedFromId: string | null;
  }) => ({
    thread: {
      id: input.nativeThreadId,
      sessionId: input.nativeThreadId,
      forkedFromId: input.forkedFromId,
      preview: "",
      ephemeral: false,
      modelProvider: "openai",
      createdAt: 1782622440,
      updatedAt: 1782622440,
      status: { type: "idle" },
      path: `/tmp/${input.nativeThreadId}.jsonl`,
      cwd: "/workspace",
      cliVersion: "0.144.0",
      source: "vscode",
      threadSource: null,
      agentNickname: null,
      agentRole: null,
      gitInfo: null,
      name: null,
      turns: [],
    },
    model: "gpt-5.4",
    modelProvider: "openai",
    serviceTier: null,
    cwd: "/workspace",
    instructionSources: [],
    approvalPolicy: "on-request",
    approvalsReviewer: "user",
    sandbox: { type: "workspaceWrite", writableRoots: [], networkAccess: false },
    reasoningEffort: "medium",
  });

  const codexSnapshotExchange = (
    id: number,
    method: string,
    params: Schema.Json,
    result: Schema.Json,
  ): ReadonlyArray<CodexReplay.CodexAppServerReplayTranscript["entries"][number]> => [
    { type: "expect_outbound", label: method, frame: { id, method, params } },
    { type: "emit_inbound", label: method, frame: { id, result } },
  ];

  describe("stale native turn shutdown", () => {
    const outcomes = [
      "interrupted",
      "completed",
      "failed",
      "inProgress",
      "missing",
      "newer-running",
      "active",
      "read-error",
      "repeated-cursor",
      "final-active",
      "final-newer-running",
      "final-read-error",
      "deep-history",
    ] as const;
    it.effect.each(
      (["legacy", "paginated"] as const).flatMap((historyMode) =>
        outcomes
          .filter(
            (outcome) =>
              historyMode === "paginated" ||
              ![
                "repeated-cursor",
                "final-active",
                "final-newer-running",
                "final-read-error",
                "deep-history",
              ].includes(outcome),
          )
          .map((outcome) => [historyMode, outcome] as const),
      ),
    )("checks %s history for an untracked %s native turn", ([historyMode, outcome]) =>
      Effect.gen(function* () {
        const nativeThreadId = "old-native-child";
        const nativeTurnId = "old-native-turn";
        const requestedTurn = makeCodexReplayTurn({
          id: outcome === "missing" ? "another-native-turn" : nativeTurnId,
          status:
            outcome === "completed" || outcome === "failed" || outcome === "inProgress"
              ? outcome
              : "interrupted",
        });
        const newerTurn = makeCodexReplayTurn({
          id: "newer-native-turn",
          status: outcome === "newer-running" ? "inProgress" : "completed",
        });
        const thread = {
          ...codexReplayThreadResult({ nativeThreadId, forkedFromId: null }).thread,
          projectId: null,
          historyMode,
          // An unloaded thread is accepted only with terminal evidence for the exact turn.
          status: { type: outcome === "active" ? "active" : "notLoaded", activeFlags: [] },
        };
        const exchange = (id: number, method: string, params: unknown, result: unknown) =>
          [
            { type: "expect_outbound", label: method, frame: { id, method, params } },
            { type: "emit_inbound", label: method, frame: { id, result } },
          ] satisfies Array<CodexReplay.CodexAppServerReplayEntry>;
        const entries = codexReplayPreamble({
          nativeThreadId: "unrelated-shared-runtime-owner",
          nativeTurnId: "unused",
          prompt: "unused",
        }).slice(0, 5);
        entries.push({
          type: "expect_outbound",
          label: "thread/read",
          frame: {
            id: 3,
            method: "thread/read",
            params: { threadId: nativeThreadId, includeTurns: false },
          },
        });
        entries.push({
          type: "emit_inbound",
          label: "thread/read",
          frame:
            outcome === "read-error"
              ? { id: 3, error: { code: -32600, message: "Native history is unavailable." } }
              : { id: 3, result: { thread } },
        });
        let nextRequestId = 4;
        if (outcome !== "active" && outcome !== "read-error") {
          if (historyMode === "legacy") {
            entries.push(
              ...exchange(
                nextRequestId++,
                "thread/read",
                { threadId: nativeThreadId, includeTurns: true },
                { thread: { ...thread, turns: [requestedTurn, newerTurn] } },
              ),
            );
          } else {
            entries.push(
              ...exchange(
                nextRequestId++,
                "thread/turns/list",
                {
                  threadId: nativeThreadId,
                  cursor: null,
                  limit: 100,
                  sortDirection: "desc",
                  itemsView: "notLoaded",
                },
                { data: [newerTurn], nextCursor: "older-turns" },
              ),
            );
            let savedTurnCursor = "older-turns";
            if (outcome === "deep-history") {
              for (let pageNumber = 2; pageNumber <= 10; pageNumber++) {
                const nextCursor = `older-turns-${pageNumber}`;
                entries.push(
                  ...exchange(
                    nextRequestId++,
                    "thread/turns/list",
                    {
                      threadId: nativeThreadId,
                      cursor: savedTurnCursor,
                      limit: 100,
                      sortDirection: "desc",
                      itemsView: "notLoaded",
                    },
                    {
                      data: Array.from({ length: 100 }, (_, turnIndex) =>
                        makeCodexReplayTurn({
                          id: `page-${pageNumber}-turn-${turnIndex}`,
                          status: "completed",
                        }),
                      ),
                      nextCursor,
                    },
                  ),
                );
                savedTurnCursor = nextCursor;
              }
            }
            if (outcome !== "newer-running")
              entries.push(
                ...exchange(
                  nextRequestId++,
                  "thread/turns/list",
                  {
                    threadId: nativeThreadId,
                    cursor: savedTurnCursor,
                    limit: 100,
                    sortDirection: "desc",
                    itemsView: "notLoaded",
                  },
                  {
                    data: outcome === "repeated-cursor" ? [] : [requestedTurn],
                    nextCursor: outcome === "repeated-cursor" ? "older-turns" : null,
                  },
                ),
              );
          }
        }
        const terminal = ["interrupted", "completed", "failed", "deep-history"].includes(outcome);
        if (
          historyMode === "paginated" &&
          (terminal ||
            ["final-active", "final-newer-running", "final-read-error"].includes(outcome))
        ) {
          // The child can resume after the initial metadata and newest-page
          // reads while shutdown searches older pages for the saved turn.
          const finalReadId = nextRequestId++;
          entries.push(
            {
              type: "expect_outbound",
              label: "thread/read",
              frame: {
                id: finalReadId,
                method: "thread/read",
                params: { threadId: nativeThreadId, includeTurns: false },
              },
            },
            {
              type: "emit_inbound",
              label: "thread/read",
              frame:
                outcome === "final-read-error"
                  ? {
                      id: finalReadId,
                      error: { code: -32600, message: "Native history is unavailable." },
                    }
                  : {
                      id: finalReadId,
                      result: {
                        thread: {
                          ...thread,
                          status: {
                            type: outcome === "final-active" ? "active" : "notLoaded",
                            activeFlags: [],
                          },
                        },
                      },
                    },
            },
          );
          if (outcome !== "final-active" && outcome !== "final-read-error")
            entries.push(
              ...exchange(
                nextRequestId++,
                "thread/turns/list",
                {
                  threadId: nativeThreadId,
                  cursor: null,
                  limit: 100,
                  sortDirection: "desc",
                  itemsView: "notLoaded",
                },
                {
                  data:
                    outcome === "final-newer-running"
                      ? [
                          makeCodexReplayTurn({ id: "resumed-native-turn", status: "inProgress" }),
                          newerTurn,
                        ]
                      : [newerTurn],
                  nextCursor: "older-turns",
                },
              ),
            );
        }
        if (terminal)
          entries.push(
            ...exchange(
              nextRequestId++,
              "thread/unsubscribe",
              { threadId: nativeThreadId },
              { status: "notLoaded" },
            ),
          );
        const outbound: Array<{ readonly method: string; readonly params: unknown }> = [];
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: `stale-native-${historyMode}-${outcome}`,
            entries,
          }),
          () => Effect.void,
          (method, params) => Effect.sync(() => outbound.push({ method, params })),
        );
        const providerThread = {
          ...harness.providerThread,
          id: ProviderThreadId.make("old-native-child-provider-thread"),
          appThreadId: ThreadId.make("old-native-child-thread"),
          nativeThreadRef: {
            driver: CodexAdapterSupport.CODEX_DRIVER_KIND,
            nativeId: nativeThreadId,
            strength: "strong" as const,
          },
        };
        const interrupt = harness.runtime.interruptTurn({
          providerThread,
          providerTurnId: (yield* IdAllocator.IdAllocatorV2).derive.providerTurn({
            driver: CodexAdapterSupport.CODEX_DRIVER_KIND,
            nativeTurnId,
          }),
        });
        if (terminal) {
          yield* interrupt;
          yield* harness.runtime.unloadThread!({ providerThread });
          assert.equal(outbound.at(-1)?.method, "thread/unsubscribe");
        } else {
          const error = yield* interrupt.pipe(Effect.flip);
          assert.equal(error._tag, "ProviderAdapterInterruptError");
          assert.isFalse(outbound.some((request) => request.method === "thread/unsubscribe"));
        }
        // Only the unrelated owner was opened. Native shutdown must not load the
        // old child, replay a turn, or interrupt another turn in the shared runtime.
        assert.deepEqual(
          outbound
            .filter((request) =>
              ["thread/start", "thread/resume", "turn/start", "turn/interrupt"].includes(
                request.method,
              ),
            )
            .map((request) => request.method),
          ["thread/start"],
        );
        assert.equal(
          harness.providerThread.nativeThreadRef?.nativeId,
          "unrelated-shared-runtime-owner",
        );
        assert.isEmpty(harness.terminalEvents());
      }).pipe(Effect.scoped, Effect.provide(layerAdapterTest)),
    );
  });

  it.effect.each(["legacy", "paginated"] as const)(
    "hydrates %s Codex snapshot history into the fork target without fabricating runs",
    (historyMode) =>
      Effect.gen(function* () {
        const nativeThreadId = `snapshot-${historyMode}-fork`;
        const nativeParentId = "snapshot-parent";
        const turns = [
          {
            id: "history-first-turn",
            status: "completed",
            itemsView: "full",
            startedAt: 1782622440,
            completedAt: 1782622450,
            items: [
              {
                type: "userMessage",
                id: "history-user",
                content: [
                  { type: "text", text: "  Original request", text_elements: [] },
                  { type: "text", text: "second line  ", text_elements: [] },
                ],
              },
              { type: "agentMessage", id: "history-agent", text: "Original answer" },
              { type: "plan", id: "history-plan", text: "Internal plan" },
            ],
          },
          {
            id: "history-second-turn",
            status: "completed",
            itemsView: "full",
            items: [
              { type: "userMessage", id: "history-empty", content: [] },
              { type: "agentMessage", id: "history-final", text: "Final answer" },
            ],
          },
        ];
        const nativeThread = {
          ...codexReplayThreadResult({ nativeThreadId, forkedFromId: nativeParentId }).thread,
          projectId: null,
          historyMode,
          updatedAt: 1782622460,
        };
        let nextRequestId = 3;
        const readEntries = () => [
          ...codexSnapshotExchange(
            nextRequestId++,
            "thread/read",
            { threadId: nativeThreadId, includeTurns: false },
            { thread: nativeThread },
          ),
          ...(historyMode === "legacy"
            ? codexSnapshotExchange(
                nextRequestId++,
                "thread/read",
                { threadId: nativeThreadId, includeTurns: true },
                { thread: { ...nativeThread, turns } },
              )
            : [
                ...codexSnapshotExchange(
                  nextRequestId++,
                  "thread/turns/list",
                  {
                    threadId: nativeThreadId,
                    cursor: null,
                    limit: 100,
                    sortDirection: "asc",
                    itemsView: "full",
                  },
                  { data: [turns[0]!], nextCursor: "next-page" },
                ),
                ...codexSnapshotExchange(
                  nextRequestId++,
                  "thread/turns/list",
                  {
                    threadId: nativeThreadId,
                    cursor: "next-page",
                    limit: 100,
                    sortDirection: "asc",
                    itemsView: "full",
                  },
                  { data: [turns[1]!], nextCursor: null },
                ),
              ]),
        ];
        const transcript = makeCodexReplayTranscript({
          scenario: `codex-snapshot-${historyMode}`,
          entries: [
            ...codexReplayPreamble({
              nativeThreadId,
              nativeTurnId: "unused",
              prompt: "unused",
            }).slice(0, 5),
            ...readEntries(),
            ...readEntries(),
            ...readEntries(),
          ],
        });
        const harness = yield* makeCodexReplayHarness(transcript);
        const targetThreadId = ThreadId.make("snapshot-target");
        const forkedFrom = { providerThreadId: ProviderThreadId.make("snapshot-source-provider") };
        const providerThread = {
          ...harness.providerThread,
          appThreadId: targetThreadId,
          forkedFrom,
        };
        const snapshot = yield* harness.runtime.readThreadSnapshot({ providerThread });
        const repeated = yield* harness.runtime.readThreadSnapshot({ providerThread });
        const otherTarget = yield* harness.runtime.readThreadSnapshot({
          providerThread: {
            ...providerThread,
            appThreadId: ThreadId.make("other-snapshot-target"),
          },
        });

        assert.deepEqual(
          snapshot.messages.map(({ role, text }) => ({ role, text })),
          [
            { role: "user", text: "Original request\nsecond line" },
            { role: "assistant", text: "Original answer" },
            { role: "assistant", text: "Final answer" },
          ],
        );
        assert.deepEqual(snapshot.messages, repeated.messages);
        assert.notEqual(snapshot.messages[0]!.id, otherTarget.messages[0]!.id);
        for (const message of snapshot.messages) {
          assert.equal(message.threadId, targetThreadId);
          assert.isNull(message.runId);
          assert.isNull(message.nodeId);
          assert.isFalse(message.streaming);
          assert.equal(message.creationSource, "provider");
          assert.equal(message.createdBy, message.role === "user" ? "user" : "agent");
        }
        assert.equal(DateTime.toEpochMillis(snapshot.messages[0]!.createdAt), 1782622440000);
        assert.equal(DateTime.toEpochMillis(snapshot.messages[1]!.updatedAt), 1782622450000);
        assert.equal(DateTime.toEpochMillis(snapshot.messages[2]!.updatedAt), 1782622460000);
        assert.notProperty(snapshot, "providerTurns");
        assert.equal(snapshot.providerThread.id, providerThread.id);
        assert.equal(snapshot.providerThread.nativeThreadRef?.nativeId, nativeThreadId);
        assert.deepEqual(snapshot.providerThread.forkedFrom, forkedFrom);
        assert.deepEqual(snapshot.providerPayload, { ...nativeThread, turns });
      }).pipe(Effect.scoped, Effect.provide(layerAdapterTest)),
  );

  it.effect("rejects repeated cursors when reading paginated Codex snapshot history", () =>
    Effect.gen(function* () {
      const nativeThreadId = "snapshot-repeated-cursor";
      const nativeThread = {
        ...codexReplayThreadResult({ nativeThreadId, forkedFromId: null }).thread,
        projectId: null,
        historyMode: "paginated",
      };
      const transcript = makeCodexReplayTranscript({
        scenario: "codex-snapshot-repeated-cursor",
        entries: [
          ...codexReplayPreamble({
            nativeThreadId,
            nativeTurnId: "unused",
            prompt: "unused",
          }).slice(0, 5),
          ...codexSnapshotExchange(
            3,
            "thread/read",
            { threadId: nativeThreadId, includeTurns: false },
            { thread: nativeThread },
          ),
          ...codexSnapshotExchange(
            4,
            "thread/turns/list",
            {
              threadId: nativeThreadId,
              cursor: null,
              limit: 100,
              sortDirection: "asc",
              itemsView: "full",
            },
            { data: [], nextCursor: "repeat" },
          ),
          ...codexSnapshotExchange(
            5,
            "thread/turns/list",
            {
              threadId: nativeThreadId,
              cursor: "repeat",
              limit: 100,
              sortDirection: "asc",
              itemsView: "full",
            },
            { data: [], nextCursor: "repeat" },
          ),
        ],
      });
      const harness = yield* makeCodexReplayHarness(transcript);
      const error = yield* Effect.flip(
        harness.runtime.readThreadSnapshot({ providerThread: harness.providerThread }),
      );
      assert.instanceOf(error, ProviderAdapter.ProviderAdapterReadThreadSnapshotError);
      assert.include(errorCauseChainText(error), "pagination repeated a cursor");
    }).pipe(Effect.scoped, Effect.provide(layerAdapterTest)),
  );

  const errorCauseChainText = (error: unknown): string =>
    error instanceof Error ? `${error.message} ${errorCauseChainText(error.cause)}` : String(error);
});
