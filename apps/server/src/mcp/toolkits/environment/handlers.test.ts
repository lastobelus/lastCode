import * as PromptSnippets from "../../../promptSnippets/PromptSnippets.ts";
import { expect, it } from "@effect/vitest";
import {
  CALM_HOST_PRESSURE,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentPauseError,
  EnvironmentId,
  type Project,
  ProjectId,
  ProviderInstanceId,
  SecretRef,
  type ServerSettingsPatch,
  ThreadId,
  type OrchestrationV2ThreadShell,
  type EnvironmentPauseStatus,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as Environment from "../../../environment/ServerEnvironment.ts";
import * as HostResources from "../../../resourceTelemetry/HostResources.ts";
import * as EnvironmentPause from "../../../environment/EnvironmentPause.ts";
import {
  EnvironmentPauseCaller,
  type PauseCaller,
} from "../../../environment/EnvironmentPauseActivity.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as Projects from "../../../project/ProjectService.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as Settings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as EnvironmentHandlers from "./handlers.ts";
import { EnvironmentToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment:preferences");
const threadId = ThreadId.make("thread:preferences");
const projectId = ProjectId.make("project:preferences");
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

const layerEnvironment = (overrides: {
  readonly getThreadShell: ThreadManagement.ThreadManagementService["Service"]["getThreadShell"];
  readonly updateSettings?: Settings.ServerSettingsService["Service"]["updateSettings"];
  readonly updateProjectMcpServer?: Settings.ServerSettingsService["Service"]["updateProjectMcpServer"];
  readonly consumeSecret?: SecretRequests.SecretRequests["Service"]["consume"];
  readonly settings?: typeof DEFAULT_SERVER_SETTINGS;
}) =>
  Layer.mergeAll(
    Layer.mock(PromptSnippets.PromptSnippets)({}),
    Layer.mock(EnvironmentPause.EnvironmentPause)({}),
    ThreadCommandExecutor.layer,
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
    Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadShell: overrides.getThreadShell,
    }),
    Layer.mock(Environment.ServerEnvironment)({
      getDescriptor: Effect.succeed({
        environmentId,
        label: "Test",
        platform: { os: "linux", arch: "x64" },
        serverVersion: "0.0.0",
        capabilities: { repositoryIdentity: false },
      }),
    }),
    Layer.mock(Settings.ServerSettingsService)({
      getSettings: Effect.succeed(overrides.settings ?? DEFAULT_SERVER_SETTINGS),
      ...(overrides.updateSettings === undefined
        ? {}
        : { updateSettings: overrides.updateSettings }),
      ...(overrides.updateProjectMcpServer === undefined
        ? {}
        : { updateProjectMcpServer: overrides.updateProjectMcpServer }),
    }),
    Layer.mock(Projects.ProjectService)({
      getById: (id) =>
        id === projectId
          ? Effect.succeedSome({ id: projectId } as unknown as Project)
          : Effect.succeedNone,
    }),
    Layer.mock(SecretRequests.SecretRequests)(
      overrides.consumeSecret === undefined ? {} : { consume: overrides.consumeSecret },
    ),
    Layer.mock(HostResources.HostResources)({
      read: Effect.succeed({
        sampledAt: 0,
        cpuUtilization: 0.934,
        cpuCount: 16,
        availableMemoryBytes: 3.26e9,
        totalMemoryBytes: 64e9,
        diskFreeBytes: 812e9,
        diskTotalBytes: 2e12,
      }),
      readPressure: Effect.succeed({ ...CALM_HOST_PRESSURE, memory: "severe", cpu: "elevated" }),
    }),
  );

it.effect("refuses a preferences update when the caller's turn ends while it waits", () =>
  Effect.gen(function* () {
    const caller = yield* Ref.make<OrchestrationV2ThreadShell>(liveThreadShell(threadId));
    const updates = yield* Ref.make(0);
    const checked = yield* Deferred.make<void>();
    const layerDependencies = layerEnvironment({
      getThreadShell: () =>
        Ref.get(caller).pipe(Effect.tap(() => Deferred.succeed(checked, undefined))),
      updateSettings: () =>
        Ref.update(updates, (count) => count + 1).pipe(Effect.as(DEFAULT_SERVER_SETTINGS)),
    });
    yield* Effect.gen(function* () {
      const toolkit = yield* EnvironmentToolkit;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const held = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const holder = yield* executor
        .withLock(
          threadId,
          Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(release))),
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(held);
      const update = yield* toolkit
        .handle("t3_environment_preferences_update", { newWorktreesStartFromOrigin: true })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.forkChild);
      yield* Deferred.await(checked);
      yield* Ref.update(caller, (shell) => ({ ...shell, activeRunId: null }));
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(holder);
      const result = yield* Fiber.join(update);
      expect(result.at(-1)?.result).toMatchObject({ code: "parent_not_active" });
      expect(yield* Ref.get(updates)).toBe(0);
    }).pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
          Layer.provideMerge(layerDependencies),
        ),
      ),
    );
  }),
);

it.effect("t3_environment_read tells agents how loaded the machine is", () =>
  Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const result = yield* toolkit
      .handle("t3_environment_read", {})
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(result.at(-1)?.result).toMatchObject({
      machine: {
        pressure: { memory: "severe", cpu: "elevated", io: "none", disk: "none" },
        cpuCount: 16,
        cpuUsedPercent: 93,
        memoryAvailableGb: 3.3,
        memoryTotalGb: 64,
        diskFreeGb: 812,
      },
    });
  }).pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
        Layer.provideMerge(
          layerEnvironment({ getThreadShell: () => Effect.succeed(liveThreadShell(threadId)) }),
        ),
      ),
    ),
  ),
);

it("keeps agent feedback out of the preferences agents read and write", () => {
  expect(
    EnvironmentHandlers.preferences({
      ...DEFAULT_SERVER_SETTINGS,
      agentFeedback: { mode: "auto" },
    }),
  ).not.toHaveProperty("agentFeedback");
  expect(
    Object.keys(EnvironmentToolkit.tools.t3_environment_preferences_update.parametersSchema.fields),
  ).not.toContain("agentFeedback");
});

it.effect("t3_mcp_server_update saves a secretRef as a secret and never shows it back", () => {
  const ref = SecretRef.make("secret-ref:linear");
  const clientRef = SecretRef.make("secret-ref:linear-client");
  let saved: ServerSettingsPatch | undefined;
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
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

    expect(saved?.mcpServers?.linear?.transport).toEqual({
      type: "http",
      url: "https://mcp.linear.app/mcp",
      headers: [
        { name: "Authorization", value: "Bearer lin-secret", sensitive: true },
        { name: "X-Team", value: "${LINEAR_TEAM}", sensitive: false },
      ],
      oauth: { clientId: "lin-client", clientSecret: { value: "client-secret", sensitive: true } },
    });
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
  }).pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
        Layer.provideMerge(
          layerEnvironment({
            getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
            consumeSecret: (input) =>
              input.ref === ref
                ? Effect.succeed("lin-secret")
                : input.ref === clientRef
                  ? Effect.succeed("client-secret")
                  : Effect.die("unexpected secretRef"),
            updateSettings: (patch) =>
              Effect.sync(() => {
                saved = patch;
                return {
                  ...DEFAULT_SERVER_SETTINGS,
                  mcpServers: { linear: patch.mcpServers!.linear! },
                };
              }),
          }),
        ),
      ),
    ),
  );
});

it.effect("t3_mcp_server_update refuses to keep a secret across a change of transport", () =>
  Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const result = yield* toolkit
      .handle("t3_mcp_server_update", {
        name: "linear",
        server: { command: "linear-mcp", env: { Authorization: { stored: true } } },
      })
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(result.at(-1)?.result).toMatchObject({ code: "invalid_request" });
  }).pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
        Layer.provideMerge(
          layerEnvironment({
            getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
            settings: {
              ...DEFAULT_SERVER_SETTINGS,
              mcpServers: {
                linear: {
                  enabled: true,
                  transport: {
                    type: "http",
                    url: "https://mcp.linear.app/mcp",
                    headers: [
                      { name: "Authorization", value: "Bearer lin-secret", sensitive: true },
                    ],
                  },
                },
              },
            },
            updateSettings: () => Effect.die("must not save"),
          }),
        ),
      ),
    ),
  ),
);

it.effect("t3_mcp_server_update with projectId switches the environment's server there", () => {
  const linear = {
    enabled: true,
    transport: {
      type: "http" as const,
      url: "https://mcp.linear.app/mcp",
      headers: [{ name: "Authorization", value: "Bearer lin-secret", sensitive: true }],
    },
  };
  let saved: unknown;
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const result = yield* toolkit
      .handle("t3_mcp_server_update", { projectId, name: "docs", server: { enabled: false } })
      .pipe(Stream.unwrap, Stream.runCollect);

    expect(saved).toEqual([projectId, "docs", { enabled: false }]);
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
      McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
        Layer.provideMerge(
          layerEnvironment({
            getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
            settings: {
              ...DEFAULT_SERVER_SETTINGS,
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
            updateProjectMcpServer: (id, name, server) =>
              Effect.sync(() => {
                saved = [id, name, server];
                return {
                  ...DEFAULT_SERVER_SETTINGS,
                  projectSettingsOverrides: {
                    [id]: { mcpServers: { linear, [name]: server! } },
                  },
                };
              }),
          }),
        ),
      ),
    ),
  );
});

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
