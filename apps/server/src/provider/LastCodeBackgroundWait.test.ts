import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import {
  CodexSettings,
  DEFAULT_SERVER_SETTINGS,
  ServerSettingsError,
} from "@t3tools/contracts/settings";
import { EnvironmentId, ProviderSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { ProviderAdapterRuntimePolicy } from "@t3tools/provider-core/server/ProviderAdapter";
import * as CodexClient from "effect-codex-app-server/client";
import * as McpSchema from "effect/ai/McpSchema";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { OrchestratorToolkit } from "../mcp/toolkits/orchestrator/tools.ts";
import {
  buildCodexTurnStartParams,
  makeCodexAdapter,
} from "../orchestration-v2/Adapters/CodexAdapter.ts";
import { CODEX_DEFAULT_INSTANCE_ID } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import { makeClaudeQueryOptions } from "../orchestration-v2/Adapters/ClaudeAdapter.ts";
import { makeReplayServerConfig } from "../../testkit/ProviderReplayHarness.ts";
import * as ServerSettings from "../serverSettings.ts";
import { CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES } from "./CodexDeveloperInstructions.ts";
import {
  codexBackgroundWaitForAttachedSession,
  readLastCodeBackgroundWaitEnabled,
} from "./LastCodeBackgroundWait.ts";

const defaultCodexSettings = Schema.decodeSync(CodexSettings)({});

it.effect("uses the server default if settings are missing or cannot be read", () =>
  Effect.gen(function* () {
    const fallback = DEFAULT_SERVER_SETTINGS.lastcodeBackgroundWaitEnabled;
    NodeAssert.equal(yield* readLastCodeBackgroundWaitEnabled(), fallback);
    NodeAssert.equal(
      yield* readLastCodeBackgroundWaitEnabled(
        Effect.fail(
          new ServerSettingsError({ settingsPath: "settings.json", operation: "read-file" }),
        ),
      ),
      fallback,
    );
  }),
);

it.effect("advertises background wait by default and honors the Codex session opt-out", () =>
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const adapter = yield* makeCodexAdapter({
      sampleUsage: { record: () => Effect.void },
      instanceId: CODEX_DEFAULT_INSTANCE_ID,
      settings: defaultCodexSettings,
      environment: {},
      clientFactory: {
        open: () =>
          CodexClient.make(
            Stdio.make({
              args: Effect.succeed([]),
              stdin: Stream.never,
              stdout: () => Sink.drain,
              stderr: () => Sink.drain,
            }),
            {},
            Effect.never,
          ),
      },
      digest: yield* Digest.Digest,
      fileSystem: yield* FileSystem.FileSystem,
      idAllocator: yield* IdAllocator.IdAllocatorV2,
      serverConfig: yield* makeReplayServerConfig("lastcode-codex-background-wait"),
      readBackgroundWait: readLastCodeBackgroundWaitEnabled(settings.getSettings),
    });
    const threadId = ThreadId.make("thread-background-wait");
    const environmentId = EnvironmentId.make("background-wait-environment");
    const modelSelection = { instanceId: CODEX_DEFAULT_INSTANCE_ID, model: "gpt-5.4" };
    const runtimePolicy = ProviderAdapterRuntimePolicy.make({
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: "/workspace",
    });
    const open = (providerSessionId: string) =>
      adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make(providerSessionId),
        modelSelection,
        runtimePolicy,
      });
    const mcpCapabilities = (supported: boolean) =>
      new Set<McpInvocationContext.McpCapability>(
        supported ? ["orchestration", "background-wait"] : ["orchestration"],
      );
    const enabledWhen = Context.getOrUndefined(
      OrchestratorToolkit.tools.t3_background_wait.annotations,
      McpSchema.EnabledWhen,
    );
    const toolVisible = (supported: boolean | undefined) =>
      Effect.sync(
        () => enabledWhen?.({ protocolVersion: "2025-06-18", capabilities: {} }) ?? true,
      ).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          environmentId,
          requestNamespace: "codex-background-wait",
          issuedAt: 0,
          thread: {
            threadId,
            providerSessionId: "codex-background-wait",
            providerInstanceId: CODEX_DEFAULT_INSTANCE_ID,
          },
          client: undefined,
          capabilities: mcpCapabilities(supported === true),
        }),
      );
    const configuredSupport = adapter
      .getCapabilities()
      .pipe(Effect.map((capabilities) => capabilities.tools.supportsBackgroundWait === true));
    const configuredToolVisible = configuredSupport.pipe(Effect.flatMap(toolVisible));
    const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
    const prepareCredential = Effect.gen(function* () {
      yield* mcpSessions.set({
        environmentId,
        threadId,
        providerSessionId: "codex-background-wait-mcp",
        providerInstanceId: CODEX_DEFAULT_INSTANCE_ID,
        endpoint: "http://127.0.0.1/mcp",
        authorizationHeader: "Bearer fixture",
        browserToolsAvailable: false,
        capabilities: mcpCapabilities(yield* configuredSupport),
      });
    });
    NodeAssert.equal(yield* configuredToolVisible, true);
    yield* settings.updateSettings({ lastcodeBackgroundWaitEnabled: false });
    NodeAssert.equal(yield* configuredToolVisible, false);
    yield* prepareCredential;
    yield* settings.updateSettings({ lastcodeBackgroundWaitEnabled: true });
    NodeAssert.equal(yield* configuredToolVisible, true);
    // The first credential was issued before the setting changed.
    const before = yield* open("wait-disabled");
    NodeAssert.equal(before.awaitBackgroundTasks, undefined);
    NodeAssert.equal(yield* toolVisible(codexBackgroundWaitForAttachedSession(before)), false);
    yield* prepareCredential;
    const after = yield* open("wait-enabled");
    NodeAssert.equal(typeof after.awaitBackgroundTasks, "function");
    yield* settings.updateSettings({ lastcodeBackgroundWaitEnabled: false });
    NodeAssert.equal(yield* configuredToolVisible, false);
    NodeAssert.equal(yield* toolVisible(codexBackgroundWaitForAttachedSession(after)), true);

    for (const session of [before, after]) {
      const enabled = session.awaitBackgroundTasks !== undefined;
      const params = yield* buildCodexTurnStartParams({
        nativeThreadId: "native-background-wait",
        codexInput: [],
        modelSelection,
        runtimePolicy,
        hasT3Mcp: true,
        backgroundWaitAvailable: enabled,
      });
      const instructions = params.additionalContext?.t3_code_runtime?.value ?? "";
      NodeAssert.equal(instructions.includes("t3_background_wait"), enabled);
      const codexText = Object.values(params.additionalContext ?? {})
        .map(({ value }) => value)
        .join("\n");
      const claude = makeClaudeQueryOptions({
        modelSelection: { ...modelSelection, model: "claude-haiku-5-5" },
        nativeThreadId: "native-background-wait",
        cwd: "/workspace",
        resume: false,
        mcpServers: { "t3-code": { type: "http", url: "http://127.0.0.1/mcp" } },
        backgroundWaitEnabled: enabled,
      });
      const prompt = claude.systemPrompt;
      NodeAssert.ok(
        prompt && typeof prompt === "object" && "type" in prompt && prompt.type === "preset",
      );
      const claudeText = prompt.append ?? "";
      for (const text of [codexText, claudeText]) {
        NodeAssert.ok(text.includes("Run the Action's shell command in this checkout."));
        NodeAssert.doesNotMatch(
          text,
          /appOwnedActionContinuationVersion|run_project_action_and_resume|inspect_action_run|resume_interrupted_action/,
        );
        NodeAssert.ok(text.includes("appOwnedPullRequestWatchContinuationVersion"));
      }
      NodeAssert.equal(
        claudeText.includes(
          "Main agent, if Bash backgrounds a valid, simple `lc-run` (literal path and args, no pipes or redirects), end the turn without more calls, even without output.",
        ),
        enabled,
      );
      NodeAssert.equal(
        claudeText.includes(
          "For a needed background command or Monitor, call `t3_background_wait`",
        ),
        !enabled,
      );
      NodeAssert.ok(
        Buffer.byteLength(instructions, "utf8") <= CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
      );
    }
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(ServerSettings.layerTest(), McpProviderSessions.layer, IdAllocator.layer).pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);
