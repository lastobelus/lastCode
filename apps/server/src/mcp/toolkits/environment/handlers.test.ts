import * as PromptSnippets from "../../../promptSnippets/PromptSnippets.ts";
import { EnvironmentPauseError } from "@t3tools/contracts/environmentPause";
import type { EnvironmentPauseStatus } from "@t3tools/contracts/environmentPause";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as Environment from "../../../environment/ServerEnvironment.ts";
import * as EnvironmentPause from "../../../environment/EnvironmentPause.ts";
import { EnvironmentPauseCaller } from "../../../environment/EnvironmentPauseActivity.ts";
import { type PauseCaller } from "../../../environment/EnvironmentPauseActivity.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  RunId,
  SecretRef,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import * as McpSignIn from "../../../mcpApps/McpSignIn.ts";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import * as HostResources from "../../../resourceTelemetry/HostResources.ts";
import * as NativeTelemetryClient from "../../../resourceTelemetry/NativeTelemetryClient.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as Settings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpSignInNotices from "../../McpSignInNotices.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { idleThreadProjection, liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as EnvironmentHandlers from "./handlers.ts";
import { EnvironmentToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment:preferences");
const threadId = ThreadId.make("thread:preferences");
const projectId = ProjectId.make("project:preferences");
const runId = RunId.make("run:preferences");

const seedState = Layer.effectDiscard(
  Effect.gen(function* () {
    const projectStore = yield* ProjectStore.ProjectStoreV2;
    yield* projectStore.apply({
      sequence: 1,
      eventId: EventId.make("seed:project:preferences"),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: "2026-10-18T00:00:00.000Z",
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: "Preferences",
        workspaceRoot: "/workspace/preferences",
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-10-18T00:00:00.000Z",
        updatedAt: "2026-10-18T00:00:00.000Z",
      },
    });
    const eventSink = yield* EventSink.EventSinkV2;
    const shell = { ...liveThreadShell(threadId), projectId };
    const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
      {
        id: EventId.make("seed:thread:preferences"),
        type: "thread.created",
        threadId,
        occurredAt: DateTime.makeUnsafe(0),
        payload: idleThreadProjection(shell).thread,
      },
      {
        id: EventId.make("seed:run:preferences"),
        type: "run.created",
        threadId,
        runId,
        occurredAt: DateTime.makeUnsafe(0),
        payload: {
          id: runId,
          threadId,
          ordinal: 1,
          providerInstanceId: ProviderInstanceId.make("codex"),
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
          providerThreadId: null,
          userMessageId: MessageId.make("msg:preferences:1"),
          rootNodeId: null,
          activeAttemptId: null,
          status: "running",
          requestedAt: DateTime.makeUnsafe(0),
          startedAt: null,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      },
    ];
    yield* eventSink.write({ events });
  }),
);

const layerEnvironment = (
  overrides: {
    readonly consumeSecret?: SecretRequests.SecretRequests["Service"]["consume"];
    readonly settings?: Partial<ServerSettings>;
  } = {},
) => {
  const layerBase = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "t3-mcp-environment-",
    name: "mcp-environment",
    environmentDescriptor: {
      environmentId,
      label: "Test",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.0.0",
      capabilities: { repositoryIdentity: false },
    },
    ...(overrides.settings === undefined ? {} : { settings: overrides.settings }),
  });
  const layerSupport = seedState.pipe(Layer.provideMerge(layerBase));
  const layerSecrets =
    overrides.consumeSecret === undefined
      ? layerSupport
      : Layer.effect(
          SecretRequests.SecretRequests,
          Effect.map(SecretRequests.SecretRequests, (real) =>
            SecretRequests.SecretRequests.of({
              ...real,
              consume: overrides.consumeSecret!,
            }),
          ),
        ).pipe(Layer.provideMerge(layerSupport));
  const layerSignIn = Layer.merge(
    layerSecrets,
    Layer.fresh(McpSignIn.layer).pipe(
      Layer.provide(McpSignInNotices.layer),
      Layer.provide(McpProviderSessions.layer),
      Layer.provide(layerSecrets),
    ),
  );

  return McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        layerSignIn,
        PromptSnippets.layer.pipe(Layer.provide(layerSignIn)),
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId,
          requestNamespace: "provider:preferences",
          thread: {
            threadId,
            providerSessionId: "provider:preferences",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["orchestration" as const]),
          issuedAt: 0,
        }),
        HostResources.layer.pipe(
          Layer.provide(NativeTelemetryClient.layerTest()),
          Layer.provide(layerSignIn),
        ),
      ),
    ),
  );
};

const callerScope: McpInvocationContext.McpInvocationScope = {
  environmentId,
  requestNamespace: "provider:example",
  thread: {
    threadId,
    providerSessionId: "provider:example",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
};

const pauseStatus: EnvironmentPauseStatus = {
  session: {
    id: "pause-example",
    createdAt: "2026-01-01T00:00:00.000Z",
    phase: "pausing",
    targets: [],
  },
  activeThreadCount: 1,
  blockers: [{ type: "thread-turn", threadId, turnId: null, status: "running" }],
  quiet: false,
  observation: "known",
};

const writeTools = [
  "t3_environment_pause_start",
  "t3_environment_pause_retry",
  "t3_environment_pause_resume",
] as const;

type PauseTool =
  | (typeof writeTools)[number]
  | "t3_environment_pause_status"
  | "prompt_snippets_save";

const pauseHarness = (scope = callerScope, initialCaller = liveThreadShell(threadId)) =>
  Effect.gen(function* () {
    const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
    const caller = yield* Ref.make(initialCaller);
    const calls = yield* Ref.make<ReadonlyArray<string>>([]);
    const reportingCallers = yield* Ref.make<ReadonlyArray<PauseCaller | null>>([]);
    const failure = yield* Ref.make<EnvironmentPauseError | null>(null);
    const descriptorGate = yield* Ref.make<Deferred.Deferred<void> | null>(null);
    const descriptorEntered = yield* Deferred.make<void>();
    const operation = (name: string) =>
      Ref.update(calls, (previous) => [...previous, name]).pipe(
        Effect.andThen(
          Effect.gen(function* () {
            const reportingCaller = yield* EnvironmentPauseCaller;
            yield* Ref.update(reportingCallers, (previous) => [...previous, reportingCaller]);
          }),
        ),
        Effect.andThen(Ref.get(failure)),
        Effect.flatMap((error) =>
          error === null ? Effect.succeed(pauseStatus) : Effect.fail(error),
        ),
      );
    const dependencies = Layer.mergeAll(
      Layer.mock(HostResources.HostResources)({}),
      Layer.mock(McpSignIn.McpSignIn)({}),
      Layer.mock(PromptSnippets.PromptSnippets)({
        save: (input) =>
          Ref.update(calls, (previous) => [...previous, "save"]).pipe(
            Effect.as({
              id: "saved",
              title: input.title,
              text: input.text,
              userEdited: true as const,
              useCount: 0,
              lastUsedAt: null,
              queryUses: [],
            }),
          ),
      }),
      Layer.succeed(ThreadCommandExecutor.ThreadCommandExecutor, executor),
      Layer.succeed(McpInvocationContext.McpInvocationContext, scope),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: () => Ref.get(caller),
      }),
      Layer.mock(Environment.ServerEnvironment)({
        getDescriptor: Effect.gen(function* () {
          const gate = yield* Ref.get(descriptorGate);
          if (gate !== null) {
            yield* Deferred.succeed(descriptorEntered, undefined);
            yield* Deferred.await(gate);
          }
          return {
            environmentId,
            label: "Test environment",
            platform: { os: "linux" as const, arch: "x64" as const },
            serverVersion: "0.0.0",
            capabilities: { repositoryIdentity: false, environmentPause: true },
          };
        }),
      }),
      Layer.mock(Settings.ServerSettingsService)({
        getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
      }),
      Layer.succeed(
        EnvironmentPause.EnvironmentPause,
        EnvironmentPause.EnvironmentPause.of({
          status: operation("status"),
          // Model dispatch to the caller itself, which needs this same thread lock.
          start: executor.withLock(threadId, operation("start")),
          retry: executor.withLock(threadId, operation("retry")),
          resume: executor.withLock(threadId, operation("resume")),
          continueResume: Effect.void,
        }),
      ),
    );
    const invoke = (name: PauseTool) =>
      Effect.gen(function* () {
        const toolkit = yield* EnvironmentToolkit;
        const results = yield* toolkit
          .handle(
            name,
            name === "prompt_snippets_save" ? { title: "Review", text: "Review carefully" } : {},
          )
          .pipe(Stream.unwrap, Stream.runCollect);
        return results.at(-1)?.result;
      }).pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
            Layer.provideMerge(dependencies),
          ),
        ),
      );
    return { invoke, caller, calls, reportingCallers, failure, descriptorGate, descriptorEntered };
  });

it.effect("t3_mcp_server_update saves a secretRef as a secret and never shows it back", () => {
  const ref = SecretRef.make("secret-ref:linear");
  const clientRef = SecretRef.make("secret-ref:linear-client");
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const settings = yield* Settings.ServerSettingsService;
    const result = yield* toolkit
      .handle("t3_mcp_server_update", {
        name: "linear",
        server: {
          url: "https://mcp.linear.app/mcp",
          headers: {
            Authorization: { secretRef: ref, prefix: "Bearer " },
            "X-Team": "${LINEAR_TEAM}",
          },
          oauth: { clientId: "lin-client", clientSecret: { secretRef: clientRef } },
        },
      })
      .pipe(Stream.unwrap, Stream.runCollect);

    expect(result.at(-1)?.result).toEqual({
      servers: {
        linear: {
          enabled: true,
          url: "https://mcp.linear.app/mcp",
          headers: { Authorization: { stored: true }, "X-Team": "${LINEAR_TEAM}" },
          oauth: { clientId: "lin-client", clientSecret: { stored: true } },
        },
      },
    });
    const saved = yield* settings.getSettings;
    expect(saved.mcpServers).toEqual({
      linear: {
        enabled: true,
        transport: {
          type: "http",
          url: "https://mcp.linear.app/mcp",
          headers: [
            { name: "Authorization", value: "Bearer lin-secret", sensitive: true },
            { name: "X-Team", value: "${LINEAR_TEAM}", sensitive: false },
          ],
          oauth: {
            clientId: "lin-client",
            clientSecret: { value: "client-secret", sensitive: true },
          },
        },
      },
    });
  }).pipe(
    Effect.provide(
      layerEnvironment({
        consumeSecret: (input) =>
          input.ref === ref
            ? Effect.succeed("lin-secret")
            : input.ref === clientRef
              ? Effect.succeed("client-secret")
              : Effect.die("unexpected secretRef"),
      }),
    ),
  );
});

it.effect("t3_mcp_server_update refuses to keep a secret across a change of transport", () => {
  const existing = {
    enabled: true,
    transport: {
      type: "http" as const,
      url: "https://mcp.linear.app/mcp",
      headers: [{ name: "Authorization", value: "Bearer lin-secret", sensitive: true }],
    },
  };
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const settings = yield* Settings.ServerSettingsService;
    const result = yield* toolkit
      .handle("t3_mcp_server_update", {
        name: "linear",
        server: { command: "linear-mcp", env: { Authorization: { stored: true } } },
      })
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(result.at(-1)?.result).toMatchObject({ code: "invalid_request" });
    expect((yield* settings.getSettings).mcpServers.linear).toEqual(existing);
  }).pipe(
    Effect.provide(
      layerEnvironment({
        settings: {
          mcpServers: { linear: existing },
        },
      }),
    ),
  );
});

it.effect("t3_mcp_server_update with projectId switches the environment's server there", () => {
  const linear = {
    enabled: true,
    transport: {
      type: "http" as const,
      url: "https://mcp.linear.app/mcp",
      headers: [{ name: "Authorization", value: "Bearer lin-secret", sensitive: true }],
    },
  };
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const settings = yield* Settings.ServerSettingsService;
    const result = yield* toolkit
      .handle("t3_mcp_server_update", { projectId, name: "docs", server: { enabled: false } })
      .pipe(Stream.unwrap, Stream.runCollect);

    const saved = yield* settings.getSettings;
    expect(saved.projectSettingsOverrides[projectId]?.mcpServers).toEqual({
      linear,
      docs: { enabled: false },
    });
    expect(result.at(-1)?.result).toEqual({
      servers: {
        linear: {
          enabled: true,
          url: "https://mcp.linear.app/mcp",
          headers: { Authorization: { stored: true } },
        },
        docs: { enabled: false },
      },
    });
  }).pipe(
    Effect.provide(
      layerEnvironment({
        settings: {
          mcpServers: {
            docs: {
              enabled: true,
              transport: { type: "stdio", command: "docs-mcp", args: [], env: [] },
            },
          },
          projectSettingsOverrides: {
            [projectId]: { defaultAutoPull: false, mcpServers: { linear } },
          },
        },
      }),
    ),
  );
});

it.effect("t3_mcp_server_update sets how a command server starts, in its own scope", () =>
  Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const settings = yield* Settings.ServerSettingsService;
    const update = Effect.fnUntraced(function* (input: {
      readonly projectId?: typeof projectId;
      readonly server: { readonly command: string; readonly eager?: boolean };
    }) {
      const result = yield* toolkit
        .handle("t3_mcp_server_update", { name: "watcher", ...input })
        .pipe(Stream.unwrap, Stream.runCollect);
      return result.at(-1)?.result;
    });
    expect(yield* update({ server: { command: "watch", eager: true } })).toMatchObject({
      servers: { watcher: { command: "watch", eager: true } },
    });
    yield* update({ projectId, server: { command: "own", eager: false } });
    // Left out, the project's choice stays.
    yield* update({ projectId, server: { command: "own-2" } });
    const saved = yield* settings.getSettings;
    expect(saved.eagerMcpServers).toEqual(["watcher"]);
    expect(saved.projectSettingsOverrides[projectId]?.mcpServers?.watcher).toMatchObject({
      transport: { command: "own-2" },
      eager: false,
    });
  }).pipe(Effect.provide(layerEnvironment())),
);

it("preferences cuts writing-style instructions at a whole grapheme", () => {
  const view = (customInstructions: string) =>
    EnvironmentHandlers.preferences({
      ...DEFAULT_SERVER_SETTINGS,
      sourceControlWritingStyle: {
        ...DEFAULT_SERVER_SETTINGS.sourceControlWritingStyle,
        customInstructions,
      },
    }).sourceControlWritingStyle;

  expect(view(`${"a".repeat(3999)}🇺🇸`)).toMatchObject({
    customInstructions: "a".repeat(3999),
    truncated: true,
  });
  expect(view(`${"a".repeat(3999)}ကါ`)).toMatchObject({
    customInstructions: "a".repeat(3999),
    truncated: true,
  });
});

it.effect("scopes pause reports to thread callers and preserves read-only client access", () =>
  Effect.gen(function* () {
    const h = yield* pauseHarness({
      ...callerScope,
      thread: undefined,
      client: { sessionId: "client-example", label: "Read-only client", access: "read-only" },
    });
    expect(yield* h.invoke("t3_environment_pause_status")).toEqual(pauseStatus);
    expect(yield* Ref.get(h.calls)).toEqual(["status"]);
    expect(yield* Ref.get(h.reportingCallers)).toEqual([null]);
    const agent = yield* pauseHarness();
    expect(yield* agent.invoke("t3_environment_pause_status")).toEqual(pauseStatus);
    expect(yield* Ref.get(agent.reportingCallers)).toEqual([
      {
        threadId,
        runId: liveThreadShell(threadId).activeRunId,
        providerSessionId: callerScope.thread!.providerSessionId,
      },
    ]);
    expect(yield* EnvironmentPauseCaller).toBeNull();
  }).pipe(Effect.provide(ThreadCommandExecutor.layer)),
);

it.effect.each(["t3_environment_pause_status", ...writeTools] as const)(
  "%s refuses a credential belonging to another environment",
  (tool) =>
    Effect.gen(function* () {
      const h = yield* pauseHarness({
        ...callerScope,
        environmentId: EnvironmentId.make("other-environment"),
      });
      expect(yield* h.invoke(tool)).toMatchObject({ code: "capability_denied" });
      expect(yield* Ref.get(h.calls)).toEqual([]);
    }).pipe(Effect.provide(ThreadCommandExecutor.layer)),
);

it.effect.each(writeTools)(
  "%s rejects limited or inactive callers without changing pause state",
  (tool) =>
    Effect.gen(function* () {
      for (const access of ["read-only", "approval-required"] as const) {
        const h = yield* pauseHarness({
          ...callerScope,
          thread: undefined,
          client: { sessionId: "client-example", label: "Limited client", access },
        });
        expect(yield* h.invoke(tool)).toMatchObject({ code: "capability_denied" });
        expect(yield* Ref.get(h.calls)).toEqual([]);
      }
      for (const [caller, code] of [
        [liveThreadShell(threadId, { runtimeMode: "approval-required" }), "capability_denied"],
        [liveThreadShell(threadId, { interactionMode: "plan" }), "capability_denied"],
        [liveThreadShell(threadId, { activeRunId: null }), "parent_not_active"],
        [
          {
            ...liveThreadShell(threadId),
            providerInstanceId: ProviderInstanceId.make("other-provider"),
          },
          "parent_not_active",
        ],
      ] as const) {
        const h = yield* pauseHarness(callerScope, caller);
        expect(yield* h.invoke(tool)).toMatchObject({ code });
        expect(yield* Ref.get(h.calls)).toEqual([]);
      }
    }).pipe(Effect.provide(ThreadCommandExecutor.layer)),
);

it.effect.each(writeTools)(
  "%s permits full-access callers and dispatch to the caller's own thread",
  (tool) =>
    Effect.gen(function* () {
      for (const scope of [
        callerScope,
        {
          ...callerScope,
          thread: undefined,
          client: {
            sessionId: "client-example",
            label: "Full-access client",
            access: "full-access" as const,
          },
        },
      ]) {
        const h = yield* pauseHarness(scope);
        expect(yield* h.invoke(tool)).toEqual(pauseStatus);
        expect(yield* Ref.get(h.calls)).toEqual([tool.replace("t3_environment_pause_", "")]);
        expect(yield* Ref.get(h.reportingCallers)).toEqual([
          scope.thread === undefined
            ? null
            : {
                threadId,
                runId: liveThreadShell(threadId).activeRunId,
                providerSessionId: scope.thread.providerSessionId,
              },
        ]);
        expect(yield* EnvironmentPauseCaller).toBeNull();
      }
    }).pipe(Effect.provide(ThreadCommandExecutor.layer)),
);

it.effect(
  "rechecks the caller after environment identity lookup before writing the pause gate",
  () =>
    Effect.gen(function* () {
      const h = yield* pauseHarness();
      const gate = yield* Deferred.make<void>();
      yield* Ref.set(h.descriptorGate, gate);
      const starting = yield* h.invoke("t3_environment_pause_start").pipe(Effect.forkChild);
      yield* Deferred.await(h.descriptorEntered);
      yield* Ref.update(h.caller, (caller) => ({ ...caller, activeRunId: null }));
      yield* Deferred.succeed(gate, undefined);
      expect(yield* Fiber.join(starting)).toMatchObject({ code: "parent_not_active" });
      expect(yield* Ref.get(h.calls)).toEqual([]);
    }).pipe(Effect.provide(ThreadCommandExecutor.layer)),
);

it.effect("returns the public service failure without exposing its internal cause", () =>
  Effect.gen(function* () {
    const h = yield* pauseHarness();
    yield* Ref.set(
      h.failure,
      new EnvironmentPauseError({
        operation: "start",
        reason: "disabled",
        cause: "internal-example-detail",
      }),
    );
    const result = yield* h.invoke("t3_environment_pause_start");
    expect(result).toMatchObject({
      code: "orchestration_error",
      message: "Enable environment pause in Settings before starting a pause.",
    });
    expect(result).not.toHaveProperty("cause");
    expect(yield* Ref.get(h.calls)).toEqual(["start"]);
  }).pipe(Effect.provide(ThreadCommandExecutor.layer)),
);

it.effect("saves common prompts only for an authorized environment caller", () =>
  Effect.gen(function* () {
    for (const access of ["read-only", "approval-required", "full-access"] as const) {
      const h = yield* pauseHarness({
        ...callerScope,
        thread: undefined,
        client: { sessionId: "client-save", label: "Test", access },
      });
      const result = yield* h.invoke("prompt_snippets_save");
      if (access === "full-access") {
        expect(result).toMatchObject({ id: "saved", title: "Review", userEdited: true });
        expect(yield* Ref.get(h.calls)).toEqual(["save"]);
      } else {
        expect(result).toMatchObject({ code: "capability_denied" });
        expect(yield* Ref.get(h.calls)).toEqual([]);
      }
    }
    const wrongEnvironment = yield* pauseHarness({
      ...callerScope,
      environmentId: EnvironmentId.make("other-environment"),
    });
    expect(yield* wrongEnvironment.invoke("prompt_snippets_save")).toMatchObject({
      code: "capability_denied",
    });
    expect(yield* Ref.get(wrongEnvironment.calls)).toEqual([]);
  }).pipe(Effect.provide(ThreadCommandExecutor.layer)),
);
