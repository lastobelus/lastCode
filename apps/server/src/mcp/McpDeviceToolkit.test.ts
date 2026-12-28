import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  DeviceHostUnavailableError,
  DeviceId,
  DeviceOperationError,
  type DeviceSession,
} from "@t3tools/contracts/device";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as PathService from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ServerConfig from "../config.ts";
import { ensureAgentDeviceShim } from "../device/AgentDeviceShim.ts";
import * as DeviceAgentAccess from "../device/DeviceAgentAccess.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as DeviceService from "../device/DeviceService.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { descriptorOf } from "../peer/PeerLinks.testkit.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolAccessTestkit from "./McpToolAccess.testkit.ts";

const EPOCH = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
const projectId = ProjectId.make("project:mcp-test");
const codexInstanceId = ProviderInstanceId.make("codex");
const codexDriver = ProviderDriverKind.make("codex");

const environmentId = EnvironmentId.make("environment-device-test");
const threadId = ThreadId.make("thread-device-test");
const invocation = (capabilities: ReadonlyArray<McpInvocationContext.McpCapability>) => ({
  environmentId,
  requestNamespace: "provider-session-device-test",
  thread: {
    threadId,
    providerSessionId: "provider-session-device-test",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(capabilities),
  issuedAt: 1,
});
const client = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "mcp-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const device = {
  hostId: "local",
  id: "UDID-1",
  platform: "ios" as const,
  name: "iPhone 17 Pro",
  version: "iOS 27.0",
  booted: true,
  physical: false,
};
const state = {
  hosts: [
    {
      id: "local",
      kind: "local" as const,
      label: "This machine",
      platforms: [
        { platform: "ios" as const, available: true },
        { platform: "android" as const, available: false, reason: "No SDK" },
      ],
      hubInstalled: true,
      agentDeviceInstalled: true,
    },
  ],
  hostStatus: "ready" as const,
  hostStatuses: { local: { status: "ready" as const } },
  devices: [device],
  sessions: [],
  onboardingCompleted: true,
  agentAccessEnabled: true,
  hubBasePath: "/api/device-hub",
  revision: 1,
};
const png = new Uint8Array(24);
new DataView(png.buffer).setUint32(0, 0x89504e47);
new DataView(png.buffer).setUint32(4, 0x0d0a1a0a);
new DataView(png.buffer).setUint32(12, 0x49484452);
new DataView(png.buffer).setUint32(16, 1206);
new DataView(png.buffer).setUint32(20, 2622);

const unused = Effect.die("not used");
const readiness = {
  hostId: "local",
  nodePath: process.execPath,
  hub: { origin: "http://hub.test" },
  devices: {
    list: unused,
    boot: () => unused,
    attach: () => unused,
    shutdown: () => unused,
    screenshot: () => unused,
  },
  run: () => unused,
  helpers: { serveSimAxSettings: null, serveSimCli: null },
  agentDevice: null,
};
const seedThread = (
  projections: ProjectionStore.ProjectionStoreV2["Service"],
  id: ThreadId,
  title: string,
  status: "running" | "completed",
) => {
  const runId = RunId.make(`run:${id}`);
  return Effect.gen(function* () {
    yield* projections.apply({
      id: EventId.make(`thread:${id}`),
      type: "thread.created",
      threadId: id,
      occurredAt: EPOCH,
      payload: McpToolAccessTestkit.idleThreadProjection({
        ...McpToolAccessTestkit.liveThreadShell(id),
        projectId,
        title,
      }).thread,
    });
    yield* projections.apply({
      id: EventId.make(`run-${status}:${id}`),
      type: "run.updated",
      threadId: id,
      runId,
      occurredAt: EPOCH,
      payload: {
        id: runId,
        threadId: id,
        ordinal: 1,
        providerInstanceId: codexInstanceId,
        modelSelection: { instanceId: codexInstanceId, model: "gpt-5" },
        providerThreadId: null,
        userMessageId: MessageId.make(`msg:${id}`),
        rootNodeId: null,
        activeAttemptId: null,
        status,
        requestedAt: EPOCH,
        startedAt: EPOCH,
        completedAt: status === "completed" ? EPOCH : null,
        checkpointId: null,
        contextHandoffId: null,
      },
    });
  });
};

const seedIdleThreadWithBackground = (
  projections: ProjectionStore.ProjectionStoreV2["Service"],
  id: ThreadId,
  title: string,
  pendingBackgroundTasks: ReadonlyArray<{
    readonly taskId: string;
    readonly kind: "command" | "background_task";
    readonly description?: string;
  }>,
) =>
  Effect.gen(function* () {
    yield* seedThread(projections, id, title, "completed");
    yield* projections.apply({
      id: EventId.make(`provider-thread:${id}`),
      type: "provider-thread.updated",
      threadId: id,
      driver: codexDriver,
      providerInstanceId: codexInstanceId,
      occurredAt: EPOCH,
      payload: {
        id: ProviderThreadId.make(`provider-thread:${id}`),
        driver: codexDriver,
        providerInstanceId: codexInstanceId,
        providerSessionId: null,
        appThreadId: id,
        ownerNodeId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "active",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        pendingBackgroundTasks,
        createdAt: EPOCH,
        updatedAt: EPOCH,
      },
    });
  });

const project = {
  projectId,
  title: "Device test project",
  hasCustomTitle: false,
  workspaceRoot: "/test/project",
  defaultModelSelection: null,
  defaultThreadEnvMode: null,
  autoPull: false,
  pinnedAt: null,
  archivedAt: null,
  faviconPath: null,
  projectIcon: null,
  scripts: [],
  trackedFolders: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  deletedAt: null,
} satisfies ProjectStore.ProjectRow;
const allowedSettings = {
  ...DEFAULT_SERVER_SETTINGS,
  enableDeviceSupport: true,
  enableAgentDeviceAccess: true,
};
const layerTestSupport = McpToolkitSupport.makeMcpTestBaseLayer({ name: "mcp-device-access" });
const layerAccess = Layer.mergeAll(
  McpToolAccessTestkit.liveThreadProjectionsLayer,
  Layer.mock(ProjectStore.ProjectStoreV2)({ get: () => Effect.succeedSome(project) }),
  ServerSettings.layerTest(allowedSettings),
);

const makeToolkitLayer = <SeedError = never>(
  deviceOverrides: Partial<DeviceService.DeviceService["Service"]>,
  seedExtraThreads: Effect.Effect<void, SeedError, ProjectionStore.ProjectionStoreV2> = Effect.void,
) => {
  const layerSupport = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "t3-mcp-device-toolkit-test-",
    name: "mcp-device-toolkit",
    environmentDescriptor: descriptorOf(environmentId, "Device Test"),
    settings: { enableDeviceSupport: true, enableAgentDeviceAccess: true },
  });
  const layerDevices = Layer.effect(
    DeviceService.DeviceService,
    Effect.map(DeviceService.DeviceService, (real) =>
      DeviceService.DeviceService.of({ ...real, ...deviceOverrides }),
    ),
  ).pipe(
    Layer.provide(
      DeviceService.layer.pipe(
        Layer.provide(DeviceAgentAccess.layer),
        Layer.provide(NodeHttpServer.layerTest),
        Layer.provide(NetService.layer),
        Layer.provide(FetchHttpClient.layer),
      ),
    ),
  );
  const layerSeed = Layer.effectDiscard(
    Effect.gen(function* () {
      const projects = yield* ProjectStore.ProjectStoreV2;
      yield* projects.apply({
        sequence: 1,
        eventId: EventId.make("seed:project:device-test"),
        aggregateKind: "project",
        aggregateId: projectId,
        occurredAt: project.createdAt,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "project.created",
        payload: project,
      });
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      yield* seedThread(projections, threadId, threadId, "running");
      yield* seedExtraThreads;
    }),
  );
  return McpHttpServer.layerDeviceToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(layerSeed),
    Layer.provideMerge(layerDevices),
    Layer.provideMerge(layerSupport),
  );
};

const openSession = {
  threadId,
  hostId: "local",
  deviceId: DeviceId.make("UDID-1"),
  platform: "ios" as const,
  openedAt: "2026-09-08T00:00:00.000Z",
};
const agentReady: DeviceService.DeviceAgentReadiness = {
  hostId: "local",
  nodePath: "/node",
  devices: readiness.devices,
  hub: { origin: "http://localhost:4100" },
  run: () => Effect.die("not used"),
  helpers: { serveSimAxSettings: null, serveSimCli: null },
  agentDevice: {
    baseUrl: "http://localhost:4101",
    token: "test-agent-token",
    entryPath: "/cli",
  },
};

const defaultDeviceOverrides: Partial<DeviceService.DeviceService["Service"]> = {
  bootedByThread: () => Effect.succeed(false),
  state: Effect.succeed(state),
  list: Effect.succeed(state),
  agentReadinessIfSupported: () => Effect.succeed(agentReady),
  completeOpen: () => Effect.void,
  open: (input) =>
    Effect.succeed({
      threadId: input.threadId,
      hostId: "local",
      deviceId: input.deviceId,
      platform: input.platform,
      openedAt: "2026-09-08T00:00:00.000Z",
    }),
  sessionsForThread: (id) => Effect.succeed(id === threadId ? [openSession] : []),
  agentClaims: () => Effect.succeed([]),
  locateSession: (input) =>
    Effect.succeed(
      input.threadId === threadId && input.deviceId === openSession.deviceId
        ? Option.some(openSession)
        : Option.none(),
    ),
  screenshot: () => Effect.succeed({ device, png }),
  close: () => Effect.void,
  // As for an Expo device, agent-device knows the device by a different id than T3.
  agentTarget: () =>
    Effect.succeed({
      agentDeviceId: "SIM-UDID",
      session: "thread-device",
      args: ["--config", "/host.json", "--session", "thread-device"],
    }),
  agentLauncher: ({ targetArgs }) =>
    Effect.succeedSome(`/state/device/targets/thread-device/${targetArgs.join("_")}/agent-device`),
};

const layerTest = makeToolkitLayer(defaultDeviceOverrides);

it.effect("registers the device tools and returns the screenshot as image content", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const names = server.tools.map(({ tool }) => tool.name).toSorted();
      expect(names).toEqual(["device_close", "device_list", "device_open", "device_screenshot"]);

      const callWith = (capabilities: ReadonlyArray<McpInvocationContext.McpCapability>) =>
        Effect.provideService(McpInvocationContext.McpInvocationContext, invocation(capabilities));

      const opened = yield* server
        .callTool({ name: "device_open", arguments: { platform: "ios" } })
        .pipe(callWith(["device"]), Effect.provideService(McpSchema.McpServerClient, client));
      expect(opened.isError).toBe(false);
      const openedContent = opened.structuredContent as {
        agentDevice: { command: string; targetArgs: ReadonlyArray<string>; session: string };
        quickStart: string;
      };
      // Callers that pass the target flags, like test-t3-mobile's pair-client.sh, keep working.
      expect(openedContent.agentDevice).toMatchObject({
        targetArgs: [
          "--platform",
          "ios",
          "--udid",
          "SIM-UDID",
          "--config",
          "/host.json",
          "--session",
          "thread-device",
        ],
        session: "thread-device",
      });
      expect(openedContent.quickStart).toContain(
        `${openedContent.agentDevice.command} snapshot -i`,
      );
      // The launcher selects the device by agent-device's id for it, not T3's.
      expect(openedContent.agentDevice.command).toBe(
        "/state/device/targets/thread-device/--platform_ios_--udid_SIM-UDID_--config_/host.json_--session_thread-device/agent-device",
      );

      const shot = yield* server
        .callTool({ name: "device_screenshot", arguments: { deviceId: "UDID-1" } })
        .pipe(callWith(["device"]), Effect.provideService(McpSchema.McpServerClient, client));
      expect(shot.isError).toBe(false);
      expect(shot.content.map((entry) => entry.type)).toEqual(["text", "image"]);
      expect(shot.structuredContent).toMatchObject({
        screenshot: { mimeType: "image/png", width: 1206, height: 2622 },
      });

      const foreign = yield* server
        .callTool({ name: "device_screenshot", arguments: { deviceId: "UDID-2" } })
        .pipe(callWith(["device"]), Effect.provideService(McpSchema.McpServerClient, client));
      expect(foreign.isError).toBe(true);
      expect(foreign.content.map((entry) => entry.type)).toEqual(["text"]);

      const listed = yield* server
        .callTool({ name: "device_list", arguments: { hostId: "THIS MACHINE" } })
        .pipe(callWith(["device"]), Effect.provideService(McpSchema.McpServerClient, client));
      expect(listed.structuredContent).toMatchObject({
        hosts: [{ id: "local" }],
        devices: [device],
      });

      const unknownHost = yield* server
        .callTool({ name: "device_screenshot", arguments: { hostId: "oliverMac" } })
        .pipe(callWith(["device"]), Effect.provideService(McpSchema.McpServerClient, client));
      expect(unknownHost.isError).toBe(true);
      expect(unknownHost.content).toEqual([
        { type: "text", text: "No device host oliverMac. Known hosts: This machine (local)." },
      ]);

      const denied = yield* server
        .callTool({ name: "device_list", arguments: {} })
        .pipe(callWith(["preview"]), Effect.provideService(McpSchema.McpServerClient, client));
      expect(denied.isError).toBe(true);
      // The agent can't see Settings, and a running session keeps the capabilities it started with,
      // so the error says where the user turns access on and when it applies.
      expect(denied.content).toEqual([
        {
          type: "text",
          text: "Agent device access is turned off for this environment. Ask the user to turn on the Device hub and Agent device access in Settings > Integrations > Devices; it applies when the agent session next starts, such as in a new thread.",
        },
      ]);
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  {
    name: "stopped Android AVD",
    selected: "Pixel_API_35",
    opened: "emulator-5554",
    platform: "android" as const,
    refreshed: true,
    shared: false,
  },
  {
    name: "Android AVD with a stale device list",
    selected: "Pixel_API_35",
    opened: "emulator-5554",
    platform: "android" as const,
    refreshed: false,
    shared: true,
  },
  {
    name: "running Android emulator",
    selected: "emulator-5554",
    opened: "emulator-5554",
    platform: "android" as const,
    refreshed: true,
    shared: false,
  },
  {
    name: "iOS simulator",
    selected: "UDID-1",
    opened: "UDID-1",
    platform: "ios" as const,
    refreshed: true,
    shared: false,
  },
])(
  "issues the device credential for the opened $name",
  ({ selected, opened, platform, refreshed, shared }) => {
    const selectedDevice = { ...device, id: selected, platform, booted: selected === opened };
    const openedDevice = { ...selectedDevice, id: opened, booted: true };
    const operations: string[] = [];
    const scopedArgs = ["--config", "/host.json", "--session", "opened-device-session"];
    const layerOpening = makeToolkitLayer({
      ...defaultDeviceOverrides,
      bootedByThread: () => Effect.succeed(!shared),
      list: Effect.succeed({ ...state, devices: [selectedDevice] }),
      state: Effect.succeed({ ...state, devices: [refreshed ? openedDevice : selectedDevice] }),
      agentReadinessIfSupported: (hostId, enabled) =>
        Effect.sync(() => {
          expect(hostId).toBe("local");
          expect(enabled).toBe(true);
          operations.push("ready");
          return agentReady;
        }),
      open: (input) =>
        Effect.sync(() => {
          expect(operations).toEqual(["ready"]);
          expect(input.deviceId).toBe(selected);
          operations.push("open");
          return {
            threadId: input.threadId,
            hostId: "local",
            deviceId: DeviceId.make(opened),
            platform,
            openedAt: "2026-09-08T00:00:00.000Z",
          };
        }),
      agentTarget: (input) =>
        Effect.sync(() => {
          expect(operations).toEqual(["ready", "open"]);
          expect(input).toEqual({
            openedSession: {
              threadId,
              hostId: "local",
              deviceId: opened,
              platform,
              openedAt: "2026-09-08T00:00:00.000Z",
            },
            agentAccessEnabled: true,
          });
          operations.push("credential");
          return { agentDeviceId: opened, session: "opened-device-session", args: scopedArgs };
        }),
      agentLauncher: () => Effect.succeedSome("/state/device/targets/thread-device/agent-device"),
      abortOpen: () => Effect.die("A successful open must retain its session"),
      completeOpen: () => Effect.void,
    });
    return Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const result = yield* server
        .callTool({ name: "device_open", arguments: { platform } })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation(["device"])),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      expect(result.isError).toBe(false);
      expect(result.structuredContent).toMatchObject({
        quickStart: expect.stringContaining(
          shared ? "with plain device_close" : "call device_close with shutdown: true",
        ),
      });
      expect(operations).toEqual(["ready", "open", "credential"]);
      const selector = platform === "android" ? "--serial" : "--udid";
      expect(result.structuredContent).toMatchObject({
        device: { id: opened, platform },
        agentDevice: { targetArgs: ["--platform", platform, selector, opened, ...scopedArgs] },
        quickStart: expect.stringContaining("It is bound to this device and session"),
      });
    }).pipe(Effect.scoped, Effect.provide(layerOpening));
  },
);

it.effect("does not boot or issue a credential when agent readiness is unsupported", () => {
  const layerUnsupported = makeToolkitLayer({
    list: Effect.succeed(state),
    agentReadinessIfSupported: () => Effect.succeed(null),
    open: () => Effect.die("Must not boot without agent readiness"),
    agentTarget: () => Effect.die("Must not issue a credential without agent readiness"),
  });
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server
      .callTool({ name: "device_open", arguments: { platform: "ios" } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, invocation(["device"])),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(result.isError).toBe(true);
    expect(result.content).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "text",
          text: expect.stringContaining("Agent device access requires"),
        }),
      ]),
    );
  }).pipe(Effect.scoped, Effect.provide(layerUnsupported));
});

it.effect("rejects unavailable agent access before booting or opening a device", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server
      .callTool({ name: "device_open", arguments: { platform: "ios" } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, invocation(["device"])),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(result.isError).toBe(true);
    expect(result.content).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "text",
          text: expect.stringContaining("Agent access is disabled."),
        }),
      ]),
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      makeToolkitLayer({
        list: Effect.succeed(state),
        agentReadinessIfSupported: () =>
          Effect.fail(
            new DeviceHostUnavailableError({
              hostId: "local",
              reason: "Agent access is disabled.",
            }),
          ),
        open: () => Effect.die("Must not boot or register a device when agent access fails"),
      }),
    ),
  ),
);

describe("device targeting across hosts", () => {
  const macHost = {
    id: "mac-mini",
    kind: "ssh" as const,
    label: "Mac Mini",
    platforms: [
      { platform: "ios" as const, available: true },
      { platform: "android" as const, available: true },
    ],
    hubInstalled: true,
    agentDeviceInstalled: true,
  };
  const macIphone = { ...device, hostId: "mac-mini", id: "MAC-UDID" };
  const localPixel = {
    hostId: "local",
    id: "Pixel_10",
    platform: "android" as const,
    name: "Pixel 10",
    version: "Android 16",
    booted: false,
    physical: false,
  };
  const macPixel = { ...localPixel, hostId: "mac-mini" };
  const multiHostState = {
    ...state,
    hosts: [...state.hosts, macHost],
    hostStatuses: {
      local: { status: "ready" as const },
      "mac-mini": { status: "ready" as const },
    },
    devices: [device, macIphone, localPixel, macPixel],
  };
  const session = (hostId: string, deviceId: string, platform: "ios" | "android") => ({
    threadId,
    hostId,
    deviceId: DeviceId.make(deviceId),
    platform,
    openedAt: "2026-09-08T00:00:00.000Z",
  });

  const run = <A, E, SeedError = never>(
    sessions: ReadonlyArray<ReturnType<typeof session>>,
    program: (calls: {
      readonly opened: Array<{ hostId: string; deviceId: string }>;
      readonly closed: Array<{ hostId?: string | undefined; deviceId?: string | undefined }>;
      readonly call: (
        name: string,
        args: Record<string, unknown>,
      ) => Effect.Effect<McpSchema.CallToolResult, McpSchema.McpErrorBase, McpServer.McpServer>;
    }) => Effect.Effect<A, E, McpServer.McpServer>,
    overrides: Partial<DeviceService.DeviceService["Service"]> = {},
    seedExtraThreads: Effect.Effect<
      void,
      SeedError,
      ProjectionStore.ProjectionStoreV2
    > = Effect.void,
  ) => {
    const opened: Array<{ hostId: string; deviceId: string }> = [];
    const closed: Array<{ hostId?: string | undefined; deviceId?: string | undefined }> = [];
    const deviceOverrides: Partial<DeviceService.DeviceService["Service"]> = {
      state: Effect.succeed(multiHostState),
      list: Effect.succeed({ ...multiHostState, sessions }),
      agentReadinessIfSupported: () => Effect.succeed(agentReady),
      completeOpen: () => Effect.void,
      open: (input) =>
        Effect.sync(() => {
          opened.push({ hostId: input.hostId ?? "local", deviceId: input.deviceId });
          return session(input.hostId ?? "local", input.deviceId, input.platform);
        }),
      sessionsForThread: () => Effect.succeed(sessions),
      agentClaims: () => Effect.succeed([]),
      locateDevice: (input) =>
        Effect.succeed(
          Option.fromUndefinedOr(
            multiHostState.devices.find(
              (candidate) =>
                candidate.id === input.deviceId &&
                (input.hostId === undefined || candidate.hostId === input.hostId),
            ),
          ),
        ),
      locateSession: (input) =>
        Effect.succeed(
          Option.fromUndefinedOr(
            sessions.find(
              (candidate) =>
                candidate.deviceId === input.deviceId &&
                (input.hostId === undefined || candidate.hostId === input.hostId),
            ),
          ),
        ),
      screenshot: (target) =>
        Effect.succeed({
          device:
            multiHostState.devices.find(
              (candidate) => candidate.hostId === target.hostId && candidate.id === target.deviceId,
            ) ?? device,
          png,
        }),
      close: (input) =>
        Effect.sync(() => {
          closed.push({ hostId: input.hostId, deviceId: input.deviceId });
        }),
      agentTarget: () =>
        Effect.succeed({
          agentDeviceId: "MAC-UDID",
          session: "thread-device",
          args: ["--config", "/mac.json", "--session", "thread-device"],
        }),
      agentLauncher: () => Effect.succeedSome("/state/device/targets/thread-device/agent-device"),
      ...overrides,
    };
    const call = (name: string, args: Record<string, unknown>) =>
      McpServer.McpServer.pipe(
        Effect.flatMap((server) => server.callTool({ name, arguments: args })),
        Effect.provideService(McpInvocationContext.McpInvocationContext, invocation(["device"])),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    return program({ opened, closed, call }).pipe(
      Effect.scoped,
      Effect.provide(makeToolkitLayer(deviceOverrides, seedExtraThreads)),
    );
  };
  const text = (result: McpSchema.CallToolResult) =>
    result.content.flatMap((entry) => (entry.type === "text" ? [entry.text] : [])).join("\n");

  const localOpen = { hostId: device.hostId, deviceId: device.id };
  const macOpen = { hostId: macIphone.hostId, deviceId: macIphone.id };

  it.effect("lists open devices for the current thread", () =>
    run(
      [
        openSession,
        session(macIphone.hostId, macIphone.id, macIphone.platform),
        {
          ...session(macPixel.hostId, macPixel.id, macPixel.platform),
          threadId: ThreadId.make("other-thread"),
        },
      ],
      ({ call }) =>
        Effect.gen(function* () {
          const result = yield* call("device_list", {});
          expect(result.structuredContent).toHaveProperty("open", [localOpen, macOpen]);
        }),
    ),
  );

  it.effect("opens a device on another host, listing only when it is not already known", () => {
    let lists = 0;
    return run(
      [],
      ({ opened, call }) =>
        Effect.gen(function* () {
          const known = yield* call("device_open", { deviceId: "MAC-UDID", hostId: "MAC MINI" });
          expect(known.isError).toBe(false);
          expect(lists).toBe(0);

          const byId = yield* call("device_open", { deviceId: "MAC-UDID" });
          expect(byId.isError).toBe(false);
          const byLabel = yield* call("device_open", { platform: "ios", hostId: "MAC MINI" });
          expect(byLabel.isError).toBe(false);
          expect(lists).toBe(2);
          expect(opened).toEqual([macOpen, macOpen, macOpen]);
        }),
      {
        list: Effect.sync(() => {
          lists += 1;
          return multiHostState;
        }),
      },
    );
  });

  it.effect(
    "frees a device from a thread that stopped running and names one that is still running",
    () => {
      const idle = ThreadId.make("thread-idle");
      const gone = ThreadId.make("thread-deleted");
      const running = ThreadId.make("thread-running");
      const waking = ThreadId.make("thread-waking");
      const released: Array<string> = [];
      return run(
        [],
        ({ call }) =>
          Effect.gen(function* () {
            const result = yield* call("device_open", { deviceId: "MAC-UDID" });
            expect(result.isError).toBe(false);
            expect(released).toEqual([idle, gone]);
            const { quickStart } = result.structuredContent as { quickStart: string };
            expect(quickStart.split("\n")[0]).toBe(
              "Threads 'Fix login' (thread-running), 'Nightly check' (thread-waking) also have this device open and may be driving it.",
            );
            expect(quickStart).toContain(
              "Ask the user, or wait and retry; do not boot or open a different simulator to get around it.",
            );
          }),
        {
          agentClaims: (opened) =>
            Effect.succeed(
              [idle, gone, running, waking].map((holder) => ({
                ...session(opened.hostId, opened.deviceId, "ios"),
                threadId: holder,
              })),
            ),
          releaseIdleClaim: (claim, idle) =>
            idle.pipe(
              Effect.tap((isIdle) =>
                Effect.sync(() => {
                  if (isIdle) released.push(claim.threadId);
                }),
              ),
            ),
        },
        Effect.gen(function* () {
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          // A dev server left running does not keep the device.
          yield* seedIdleThreadWithBackground(projections, idle, "Idle thread", [
            { kind: "command", taskId: "task-1", description: "vp run dev" },
          ]);
          // A scheduled wakeup resumes the thread, so it keeps the device.
          yield* seedIdleThreadWithBackground(projections, waking, "Nightly check", [
            { kind: "background_task", taskId: "claude-scheduled-wakeup" },
          ]);
          yield* seedThread(projections, running, "Fix login", "running");
        }),
      );
    },
  );

  it.effect("writes a Windows launcher path as a PowerShell command", () =>
    run(
      [],
      ({ call }) =>
        Effect.gen(function* () {
          const result = yield* call("device_open", { platform: "android", hostId: "local" });
          const { quickStart } = result.structuredContent as { quickStart: string };
          expect(quickStart).toContain(
            "  & 'C:\\Users\\O''Neil\\T3 Code\\O’’Brien\\agent-device.cmd' snapshot -i  #",
          );
        }),
      {
        agentLauncher: () =>
          Effect.succeedSome("C:\\Users\\O'Neil\\T3 Code\\O’Brien\\agent-device.cmd"),
      },
    ).pipe(Effect.provideService(HostProcess.Platform, "win32")),
  );

  it.effect("binds the launcher to the id the device booted with", () => {
    const targets: Array<string> = [];
    return run(
      [],
      ({ call }) =>
        Effect.gen(function* () {
          const result = yield* call("device_open", { deviceId: "Pixel_10", hostId: "mac-mini" });
          expect(result.isError).toBe(false);
          expect(targets).toEqual(["emulator-5554", "emulator-5554"]);
        }),
      {
        open: (input) =>
          Effect.succeed(session(input.hostId ?? "local", "emulator-5554", "android")),
        agentTarget: (target) =>
          Effect.sync(() => {
            targets.push(target.openedSession.deviceId);
            return {
              agentDeviceId: target.openedSession.deviceId,
              session: "thread-device",
              args: [],
            };
          }),
        agentLauncher: (target) =>
          Effect.sync(() => {
            targets.push(target.deviceId);
            return Option.some("/state/device/targets/thread-device/agent-device");
          }),
      },
    );
  });

  it.effect("advises calling device_list when locateDevice or open reports a listing failure", () =>
    Effect.gen(function* () {
      const listFailure = new DeviceService.DeviceListFailedError({
        deviceId: DeviceId.make("Medium_Phone"),
        hosts: [{ id: "local", label: "This machine", detail: "hub unreachable" }],
      });
      const expected =
        "Device Medium_Phone is not in the last device list, and listing devices failed on This machine (hub unreachable). Call device_list to retry.";
      yield* run(
        [],
        ({ opened, call }) =>
          Effect.gen(function* () {
            const result = yield* call("device_open", { deviceId: "Medium_Phone" });
            expect(result.isError).toBe(true);
            expect(text(result)).toBe(expected);
            expect(opened).toEqual([]);
          }),
        { locateDevice: () => Effect.fail(listFailure) },
      );
      yield* run(
        [],
        ({ call }) =>
          Effect.gen(function* () {
            const result = yield* call("device_open", {
              deviceId: "Pixel_10",
              hostId: "local",
            });
            expect(result.isError).toBe(true);
            expect(text(result)).toBe(expected);
          }),
        {
          open: () =>
            Effect.fail(
              new DeviceOperationError({
                operation: "list",
                reason: "request_failed",
                cause: listFailure,
              }),
            ),
        },
      );
    }),
  );
  it.effect("screenshots an open device by id on whichever host it is on", () =>
    run([session("mac-mini", "MAC-UDID", "ios")], ({ call }) =>
      Effect.gen(function* () {
        const result = yield* call("device_screenshot", { deviceId: "MAC-UDID" });
        expect(result.isError).toBe(false);
        expect(result.structuredContent).toMatchObject({ device: { hostId: "mac-mini" } });
        const byLabel = yield* call("device_screenshot", { hostId: "MAC MINI" });
        expect(byLabel.isError).toBe(false);
        expect(byLabel.structuredContent).toMatchObject({ device: { hostId: "mac-mini" } });
      }),
    ),
  );

  it.effect.each(["request_failed", "hub_rejected"] as const)(
    "points a %s screenshot at the bound agent-device command",
    (reason) =>
      run(
        [session("mac-mini", "MAC-UDID", "ios")],
        ({ call }) =>
          Effect.gen(function* () {
            const result = yield* call("device_screenshot", { deviceId: "MAC-UDID" });
            expect(result.isError).toBe(true);
            expect(text(result)).toMatch(/agent-device.*screenshot/);
          }),
        {
          screenshot: () =>
            Effect.fail(
              new DeviceOperationError({ operation: "screenshot", reason, cause: "hub failure" }),
            ),
        },
      ),
  );

  it.effect("closes an open device on its host and treats an unopened one as closed", () =>
    run([session("mac-mini", "MAC-UDID", "ios")], ({ closed, call }) =>
      Effect.gen(function* () {
        expect((yield* call("device_close", { deviceId: "MAC-UDID" })).isError).toBe(false);
        expect((yield* call("device_close", { deviceId: "Pixel_9" })).isError).toBe(false);
        expect((yield* call("device_close", { hostId: "MAC MINI" })).isError).toBe(false);
        const unknown = yield* call("device_close", { hostId: "unknown-host" });
        expect(unknown.isError).toBe(true);
        expect(text(unknown)).toContain("No device host unknown-host.");
        expect(closed).toEqual([
          { hostId: "mac-mini", deviceId: "MAC-UDID" },
          { hostId: undefined, deviceId: "Pixel_9" },
          { hostId: "mac-mini", deviceId: undefined },
        ]);
      }),
    ),
  );
});
it.effect.each([
  { name: "environment revocation", globalAccess: true, projectAccess: undefined },
  { name: "project revocation with the environment off", globalAccess: false, projectAccess: true },
])("rejects the same device credential after $name", ({ globalAccess, projectAccess }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const availableProject = yield* Ref.make<Option.Option<ProjectStore.ProjectRow>>(
        Option.some(project),
      );
      const settings = yield* Ref.make({
        ...DEFAULT_SERVER_SETTINGS,
        enableDeviceSupport: true,
        enableAgentDeviceAccess: globalAccess,
        projectSettingsOverrides: {
          [projectId]:
            projectAccess === undefined ? {} : { enableAgentDeviceAccess: projectAccess },
        },
      });
      const operations: string[] = [];
      const observedService = Layer.mock(DeviceService.DeviceService)({
        bootedByThread: () => Effect.succeed(false),
        agentClaims: () => Effect.succeed([]),
        state: Effect.succeed(state),

        list: Effect.sync(() => {
          operations.push("list");
          return state;
        }),
        agentReadinessIfSupported: () => Effect.succeed(agentReady),
        agentTarget: () =>
          Effect.sync(() => {
            operations.push("agent helper");
            return {
              agentDeviceId: device.id,
              session: "thread-device",
              args: ["--config", "/host.json", "--session", "thread-device"],
            };
          }),
        open: (input) =>
          Effect.sync(() => {
            operations.push("open");
            return {
              threadId: input.threadId,
              hostId: "local",
              deviceId: input.deviceId,
              platform: input.platform,
              openedAt: "2026-09-08T00:00:00.000Z",
            };
          }),
        agentLauncher: () => Effect.succeedSome("/state/device/targets/thread-device/agent-device"),
        completeOpen: () => Effect.void,
        sessionsForThread: () =>
          Effect.sync(() => {
            operations.push("device sessions");
            return [];
          }),
        close: () =>
          Effect.sync(() => {
            operations.push("close");
          }),
      });
      const dependencies = Layer.mergeAll(
        observedService,
        McpToolAccessTestkit.liveThreadsLayer,
        McpToolAccessTestkit.liveThreadProjectionsLayer,
        Layer.mock(ProjectStore.ProjectStoreV2)({ get: () => Ref.get(availableProject) }),
        Layer.mock(ServerSettings.ServerSettingsService)({ getSettings: Ref.get(settings) }),
      );
      const server = yield* McpServer.McpServer.pipe(
        Effect.provide(
          McpHttpServer.layerDeviceToolkit.pipe(
            Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
            Layer.provide(dependencies),
            Layer.provide(layerTestSupport),
          ),
        ),
      );
      const credential = invocation(["device"]);
      const call = (name: string, args = {}) =>
        server
          .callTool({ name, arguments: args })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, credential),
            Effect.provideService(McpSchema.McpServerClient, client),
          );
      expect((yield* call("device_open", { platform: "ios" })).isError).toBe(false);
      expect(operations).toEqual(["list", "open", "agent helper"]);
      yield* Ref.set(availableProject, Option.none());
      expect((yield* call("device_open", { platform: "ios" })).isError).toBe(true);
      expect(operations).toEqual(["list", "open", "agent helper"]);
      yield* Ref.set(
        availableProject,
        Option.some({ ...project, deletedAt: "2026-10-01T00:00:00.000Z" }),
      );
      expect((yield* call("device_open", { platform: "ios" })).isError).toBe(true);
      expect(operations).toEqual(["list", "open", "agent helper"]);
      yield* Ref.set(availableProject, Option.some(project));
      yield* Ref.update(settings, (current) => ({
        ...current,
        enableAgentDeviceAccess: false,
        projectSettingsOverrides: { [projectId]: { enableAgentDeviceAccess: false } },
      }));
      for (const name of ["device_open", "device_list", "device_screenshot", "device_close"]) {
        const denied = yield* call(name, name === "device_open" ? { platform: "ios" } : {});
        expect(denied.isError).toBe(true);
        expect(denied.content).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              type: "text",
              text: expect.stringContaining("Agent device access is turned off"),
            }),
          ]),
        );
      }
      expect(operations).toEqual(["list", "open", "agent helper"]);
    }),
  ).pipe(
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-device-revoke-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  ),
);

it.effect.each([
  { stage: "denied", cleanupFails: false },
  { stage: "config", cleanupFails: false },
  { stage: "cli", cleanupFails: false },
  { stage: "shim", cleanupFails: false },
  { stage: "denied", cleanupFails: true },
] as const)(
  "rolls back the exact opened session after $stage failure (cleanup failure: $cleanupFails)",
  ({ stage, cleanupFails }) => {
    const openedSession = {
      threadId,
      hostId: "local",
      deviceId: DeviceId.make("UDID-1"),
      platform: "ios" as const,
      openedAt: "2026-09-08T00:00:00.000Z",
    };
    const aborted: DeviceSession[] = [];
    const failure =
      stage === "config"
        ? new DeviceOperationError({
            operation: "configure agent",
            reason: "settings_failed",
            cause: new Error("synthetic config write failure"),
          })
        : new DeviceHostUnavailableError({
            hostId: "local",
            reason:
              stage === "cli"
                ? "Agent CLI is unavailable."
                : "Agent access was revoked during boot.",
          });
    let issued = false;
    const failingDevices = Layer.effect(
      DeviceService.DeviceService,
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* PathService.Path;
        const config = yield* ServerConfig.ServerConfig;
        const devices = yield* DeviceService.DeviceService;
        return DeviceService.DeviceService.of({
          ...devices,
          list: Effect.succeed(state),
          state: Effect.succeed(state),
          agentReadinessIfSupported: () => Effect.succeed(agentReady),
          open: () => Effect.succeed(openedSession),
          agentClaims: () => Effect.succeed([]),
          agentTarget: (input) =>
            Effect.gen(function* () {
              expect(input.openedSession).toBe(openedSession);
              if (stage === "denied" || stage === "config") return yield* failure;
              issued = true;
              return {
                agentDeviceId: openedSession.deviceId,
                session: "opened-device-session",
                args: ["--config", "/host.json", "--session", "opened-device-session"],
              };
            }),
          agentLauncher: () =>
            Effect.gen(function* () {
              if (stage === "cli") return yield* failure;
              const directory = yield* ensureAgentDeviceShim({
                entryPath: "/cli",
                stateDir: config.stateDir,
              }).pipe(
                Effect.provideService(FileSystem.FileSystem, fileSystem),
                Effect.provideService(PathService.Path, path),
                Effect.mapError(
                  (cause) =>
                    new DeviceHostUnavailableError({
                      hostId: openedSession.hostId,
                      reason: "Could not prepare the agent-device launcher.",
                      cause,
                    }),
                ),
              );
              return Option.some(`${directory}/agent-device`);
            }),
          abortOpen: (session) =>
            Effect.gen(function* () {
              aborted.push(session);
              if (cleanupFails)
                return yield* new DeviceHostUnavailableError({
                  hostId: "local",
                  reason: "Synthetic cleanup failure.",
                });
            }),
          close: () =>
            Effect.die("Rollback must use exact session identity, not stable device IDs"),
        });
      }),
    ).pipe(
      Layer.provide(
        DeviceService.layer.pipe(
          Layer.provide(DeviceAgentAccess.layer),
          Layer.provide(NodeHttpServer.layerTest),
          Layer.provide(NetService.layer),
          Layer.provide(FetchHttpClient.layer),
        ),
      ),
    );
    const failingShim = Layer.effect(
      FileSystem.FileSystem,
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const writeFileString: FileSystem.FileSystem["writeFileString"] = (
          file,
          content,
          options,
        ) =>
          stage === "shim" && file.endsWith("agent-device-launcher.mjs")
            ? Effect.fail(
                new PlatformError.PlatformError(
                  new PlatformError.SystemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "writeFileString",
                    pathOrDescriptor: file,
                  }),
                ),
              )
            : fs.writeFileString(file, content, options);
        return { ...fs, writeFileString };
      }),
    ).pipe(Layer.provide(NodeServices.layer));
    return Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const result = yield* server
        .callTool({ name: "device_open", arguments: { platform: "ios" } })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation(["device"])),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      expect(result.isError).toBe(true);
      expect(result.content).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: "text",
            text: expect.stringContaining(
              stage === "shim" ? "Could not prepare the agent-device launcher." : failure.message,
            ),
          }),
        ]),
      );
      expect(aborted).toHaveLength(1);
      expect(aborted[0]).toBe(openedSession);
      expect(issued).toBe(stage === "cli" || stage === "shim");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        McpHttpServer.layerDeviceToolkit.pipe(
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
          Layer.provideMerge(McpToolAccessTestkit.liveThreadsLayer),
          Layer.provide(failingDevices),
          Layer.provide(layerAccess),
          Layer.provide(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-device-rollback-test-" }),
          ),
          Layer.provide(failingShim),
          Layer.provide(layerTestSupport),
          Layer.provide(NodeServices.layer),
        ),
      ),
    );
  },
);

it.effect("rolls back the opened session when post-open credential issuance is interrupted", () =>
  Effect.gen(function* () {
    const issuing = yield* Deferred.make<void>();
    const openedSession = {
      threadId,
      hostId: "local",
      deviceId: DeviceId.make("UDID-1"),
      platform: "ios" as const,
      openedAt: "2026-09-08T00:00:00.000Z",
    };
    const aborted: DeviceSession[] = [];
    const delayedDevices = Layer.mock(DeviceService.DeviceService)({
      bootedByThread: () => Effect.succeed(false),
      agentClaims: () => Effect.succeed([]),
      state: Effect.succeed(state),
      list: Effect.succeed(state),
      agentReadinessIfSupported: () => Effect.succeed(agentReady),
      open: () => Effect.succeed(openedSession),
      agentTarget: () => Deferred.succeed(issuing, undefined).pipe(Effect.andThen(Effect.never)),
      abortOpen: (session) =>
        Effect.sync(() => {
          aborted.push(session);
        }),
      close: () => Effect.die("Rollback must not close a device by stable IDs"),
    });
    yield* Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const request = yield* server
        .callTool({ name: "device_open", arguments: { platform: "ios" } })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation(["device"])),
          Effect.provideService(McpSchema.McpServerClient, client),
          Effect.forkChild,
        );
      yield* Deferred.await(issuing);
      yield* Fiber.interrupt(request);
      expect(aborted).toHaveLength(1);
      expect(aborted[0]).toBe(openedSession);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        McpHttpServer.layerDeviceToolkit.pipe(
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
          Layer.provideMerge(McpToolAccessTestkit.liveThreadsLayer),
          Layer.provide(delayedDevices),
          Layer.provide(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-device-delayed-" }),
          ),
          Layer.provide(layerAccess),
          Layer.provide(layerTestSupport),
          Layer.provide(NodeServices.layer),
        ),
      ),
    );
  }),
);

it.effect.each([
  { name: "environment access", globalAccess: true, projectAccess: undefined },
  { name: "project access", globalAccess: false, projectAccess: true },
])(
  "does not boot when $name is revoked during agent readiness",
  ({ globalAccess, projectAccess }) =>
    Effect.gen(function* () {
      const readinessStarted = yield* Deferred.make<void>();
      const resumeReadiness = yield* Deferred.make<void>();
      const settings = yield* Ref.make({
        ...allowedSettings,
        enableAgentDeviceAccess: globalAccess,
        projectSettingsOverrides:
          projectAccess === undefined
            ? {}
            : { [projectId]: { enableAgentDeviceAccess: projectAccess } },
      });
      const sessions = yield* Ref.make<ReadonlyArray<DeviceSession>>([]);
      let bootCalls = 0;
      const devices = Layer.mock(DeviceService.DeviceService)({
        list: Effect.succeed(state),
        state: Ref.get(sessions).pipe(Effect.map((sessions) => ({ ...state, sessions }))),
        agentReadinessIfSupported: () =>
          Deferred.succeed(readinessStarted, undefined).pipe(
            Effect.andThen(Deferred.await(resumeReadiness)),
            Effect.as(agentReady),
          ),
        open: (input) =>
          Effect.gen(function* () {
            bootCalls++;
            const session = {
              threadId: input.threadId,
              hostId: "local",
              deviceId: input.deviceId,
              platform: input.platform,
              openedAt: "2026-09-08T00:00:00.000Z",
            };
            yield* Ref.update(sessions, (current) => [...current, session]);
            return session;
          }),
        agentTarget: () =>
          Effect.die("Revoked access must be rejected before boot or credential issuance"),
        abortOpen: () => Effect.die("No session should be opened for revoked access"),
      });
      const access = Layer.mergeAll(
        McpToolAccessTestkit.liveThreadsLayer,
        McpToolAccessTestkit.liveThreadProjectionsLayer,
        Layer.mock(ProjectStore.ProjectStoreV2)({
          get: () => Effect.succeedSome(project),
        }),
        Layer.mock(ServerSettings.ServerSettingsService)({ getSettings: Ref.get(settings) }),
      );
      yield* Effect.gen(function* () {
        const server = yield* McpServer.McpServer;
        const opening = yield* server
          .callTool({ name: "device_open", arguments: { platform: "ios" } })
          .pipe(
            Effect.provideService(
              McpInvocationContext.McpInvocationContext,
              invocation(["device"]),
            ),
            Effect.provideService(McpSchema.McpServerClient, client),
            Effect.forkChild,
          );
        yield* Deferred.await(readinessStarted);
        yield* Ref.update(settings, (current) => ({
          ...current,
          enableAgentDeviceAccess: false,
          projectSettingsOverrides: { [projectId]: { enableAgentDeviceAccess: false } },
        }));
        yield* Deferred.succeed(resumeReadiness, undefined);
        expect((yield* Fiber.join(opening)).isError).toBe(true);
        expect(bootCalls).toBe(0);
        expect(yield* Ref.get(sessions)).toEqual([]);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          McpHttpServer.layerDeviceToolkit.pipe(
            Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
            Layer.provide(devices),
            Layer.provide(access),
            Layer.provide(layerTestSupport),
          ),
        ),
      );
    }),
);
