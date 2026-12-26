import { SERVER_EXIT_CODE_STATE_DIR_OWNED } from "@t3tools/contracts/desktopBootstrap";
import * as NetService from "@t3tools/shared/Net";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { vi } from "vite-plus/test";
import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopObservability from "../app/DesktopObservability.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopTelemetryPublisher from "../telemetry/DesktopTelemetryPublisher.ts";
import * as DesktopBrowserHost from "../preview/DesktopBrowserHost.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";
import * as DesktopWslEnvironment from "../wsl/DesktopWslEnvironment.ts";
import * as DesktopBackendConfiguration from "./DesktopBackendConfiguration.ts";
import * as DesktopBackendPool from "./DesktopBackendPool.ts";
import type { DesktopBackendStartConfig } from "./DesktopBackendManager.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { DesktopBrowserEvent } from "@t3tools/contracts/desktopBrowser";
import * as NodeEvents from "node:events";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as DesktopClientSettings from "../settings/DesktopClientSettings.ts";

// Keep the real recovery worker away from the pool fixture's fake backend PIDs.
vi.mock(import("./DesktopBackendRecoveryProcess.ts"), () => ({
  make: () => ({
    track: async () => undefined,
    recover: async () => {},
  }),
}));

// Models the spawner's release for a backend that ignores SIGTERM, without OS signals.
const makeFakeBackendProcess = Effect.fn("test.makeFakeBackendProcess")(function* () {
  const started = yield* Deferred.make<void>();
  const exited = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
  const signals = yield* Queue.unbounded<"SIGTERM" | "SIGKILL">();
  let running = false;
  const killWait = Duration.seconds(1);
  const exit = Effect.sync(() => {
    running = false;
  }).pipe(Effect.andThen(Deferred.succeed(exited, ChildProcessSpawner.ExitCode(0))), Effect.asVoid);
  const layer = Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        if (command._tag !== "StandardCommand") {
          return yield* Effect.die("Expected a standard backend command");
        }
        const terminateGrace = Duration.fromInputUnsafe(command.options.forceKillAfter ?? 0);
        running = true;
        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            yield* Queue.offer(signals, "SIGTERM");
            yield* Effect.sleep(terminateGrace);
            yield* Queue.offer(signals, "SIGKILL");
            yield* Effect.sleep(killWait);
            yield* exit;
          }),
        );
        yield* Deferred.succeed(started, undefined);
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(123),
          stdout: Stream.empty,
          stderr: Stream.empty,
          all: Stream.empty,
          stdin: Sink.drain,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          exitCode: Deferred.await(exited),
          exitStatus: Effect.map(Deferred.await(exited), (code) => ({
            _tag: "Exited",
            code,
          })),
          isRunning: Effect.sync(() => running),
          kill: () => exit,
          unref: Effect.succeed(Effect.void),
        });
      }),
    ),
  );
  return {
    layer,
    started: Deferred.await(started),
    signals,
    isRunning: Effect.sync(() => running),
    killWait,
  };
});

const runningConfig = {
  executablePath: "/electron",
  args: [],
  entryPath: "/server/bin.mjs",
  cwd: "/server",
  env: {},
  bootstrap: {
    mode: "desktop",
    noBrowser: true,
    port: 3774,
    t3Home: "/tmp/t3",
    host: "127.0.0.1",
    desktopBootstrapToken: "token",
    tailscaleServeEnabled: false,
    tailscaleServePort: 443,
  },
  bootstrapDelivery: "fd3",
  extendEnv: true,
  httpBaseUrl: new URL("http://127.0.0.1:3774"),
  captureOutput: false,
  preflightFailure: Option.none(),
} satisfies DesktopBackendStartConfig;

const decodeBrowserEvent = Schema.decodeEffect(Schema.fromJsonString(DesktopBrowserEvent));

function makeHiddenBrowserRoot() {
  let destroyed = false;
  let attached = false;
  const debuggerApi = Object.assign(new NodeEvents.EventEmitter(), {
    isAttached: () => attached,
    attach: () => {
      attached = true;
    },
    detach: () => {
      attached = false;
    },
    sendCommand: async () => ({}),
  });
  const webContents = Object.assign(new NodeEvents.EventEmitter(), {
    debugger: debuggerApi,
    isDestroyed: () => destroyed,
    isLoadingMainFrame: () => false,
    getURL: () => "about:blank",
    getTitle: () => "",
    setWindowOpenHandler: () => undefined,
    setZoomFactor: () => undefined,
    getZoomFactor: () => 1,
  });
  const window = Object.assign(new NodeEvents.EventEmitter(), {
    webContents,
    isDestroyed: () => destroyed,
    isVisible: () => false,
    isFocused: () => false,
    isFocusable: () => false,
    isMinimized: () => false,
    getContentSize: () => [390, 844],
    loadURL: async () => undefined,
    destroy: () => {
      destroyed = true;
      window.emit("closed");
    },
  });
  return window as unknown as Electron.BrowserWindow;
}

function layerPool(
  labelRef: Ref.Ref<string>,
  options: {
    readonly config?: DesktopBackendStartConfig;
    readonly resolvePrimary?: Effect.Effect<DesktopBackendStartConfig>;
    readonly onMainContentsCommand?: (
      command: DesktopWindow.MainWindowContentsCommand,
    ) => Effect.Effect<void>;
    readonly fileSystem?: Partial<FileSystem.FileSystem>;
    readonly spawner?: ChildProcessSpawner.ChildProcessSpawner["Service"];
    readonly httpClient?: HttpClient.HttpClient;
    readonly onReady?: Effect.Effect<void>;
    readonly environment?: Partial<Parameters<typeof DesktopEnvironment.layer>[0]>;
    readonly showErrorBox?: ElectronDialog.ElectronDialog["Service"]["showErrorBox"];
    readonly persistFailure?: Effect.Effect<void>;
    readonly backend?: Effect.Success<ReturnType<typeof makeFakeBackendProcess>>;
  } = {},
): Layer.Layer<
  | DesktopBackendPool.DesktopBackendPool
  | DesktopBrowserHost.DesktopBrowserHost
  | DesktopState.DesktopState
> {
  return DesktopBackendPool.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        DesktopEnvironment.layer({
          dirname: "/repo/apps/desktop/src",
          homeDirectory: "/test-home",
          platform: "linux",
          processArch: "x64",
          appVersion: "1.2.3",
          appPath: "/repo",
          isPackaged: true,
          resourcesPath: "/missing/resources",
          runningUnderArm64Translation: false,
          ...options.environment,
        }).pipe(
          Layer.provide(
            Layer.mergeAll(
              Path.layer,
              DesktopConfig.layerTest({
                T3CODE_HOME: options.config?.bootstrap.t3Home ?? "/test-home",
              }),
            ),
          ),
          Layer.orDie,
        ),
        FileSystem.layerNoop(options.fileSystem ?? { exists: () => Effect.succeed(true) }),
        Path.layer,
        NodeCrypto.layer,
        options.backend?.layer ??
          Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            options.spawner ??
              ChildProcessSpawner.make(() => Effect.die("unexpected child process spawn")),
          ),
        Layer.succeed(
          HttpClient.HttpClient,
          options.httpClient ??
            HttpClient.make((request) =>
              options.backend === undefined
                ? options.config === undefined
                  ? Effect.die("unexpected HTTP request")
                  : Effect.never
                : Effect.succeed(
                    HttpClientResponse.fromWeb(request, new Response(null, { status: 200 })),
                  ),
            ),
        ),
        Layer.succeed(DesktopObservability.DesktopBackendOutputLogFactory, {
          forInstance: () =>
            Effect.succeed({
              beginSession: () => Effect.void,
              writeOutputChunk: () => Effect.void,
              persistFailureSnapshot: () => Effect.void,
              persistFailure: () => options.persistFailure ?? Effect.void,
              discardSession: Effect.void,
            } satisfies DesktopObservability.DesktopBackendOutputLogShape),
        } satisfies DesktopObservability.DesktopBackendOutputLogFactory["Service"]),
        Layer.succeed(DesktopTelemetryPublisher.DesktopTelemetryPublisher, {
          latest: Effect.succeedNone,
          changes: Stream.empty,
          encoded: Stream.empty,
          handleControlForSource: () => Effect.void,
          removeControlSource: () => Effect.void,
          publishUpdateReport: () => Effect.void,
          updateRequests: Stream.empty,
          updateCommits: Stream.empty,
          updateCancellations: Stream.empty,
        }),
        DesktopBrowserHost.layer.pipe(Layer.provide(DesktopClientSettings.layerTest())),
        Layer.mock(NetService.NetService, {}),
        Layer.succeed(DesktopBackendConfiguration.DesktopBackendConfiguration, {
          resolvePrimary:
            options.resolvePrimary ??
            (options.config
              ? Effect.succeed(options.config)
              : Effect.die("unexpected primary config resolve")),
          resolvePrimaryLabel: Ref.get(labelRef),
          resolveWsl: () => Effect.die("unexpected WSL config resolve"),
          currentBootstrapToken: Effect.die("unexpected bootstrap token read"),
        } satisfies DesktopBackendConfiguration.DesktopBackendConfiguration["Service"]),
        DesktopAppSettings.layerTest(),
        DesktopState.layer,
        DesktopWslEnvironment.layerTest(),
        Layer.mock(ElectronApp.ElectronApp, { quit: Effect.void }),
        Layer.succeed(ElectronDialog.ElectronDialog, {
          pickFolder: () => Effect.die("unexpected folder picker"),
          pickFiles: () => Effect.die("unexpected file picker"),
          showMessageBox: () => Effect.die("unexpected message box"),
          showMessageBoxSync: () => Effect.die("unexpected message box"),
          showErrorBox: options.showErrorBox ?? (() => Effect.void),
        } satisfies ElectronDialog.ElectronDialog["Service"]),
        Layer.succeed(DesktopWindow.DesktopWindow, {
          createMain: Effect.die("unexpected window create"),
          ensureMain: Effect.die("unexpected window ensure"),
          revealOrCreateMain: Effect.die("unexpected window reveal"),
          activate: Effect.die("unexpected window activate"),
          createMainIfBackendReady: Effect.die("unexpected window create"),
          showConnectingSplash: Effect.void,
          handleBackendReady: () => options.onReady ?? Effect.void,
          handleBackendNotReady: Effect.void,
          flushMainWindowBounds: Effect.void,
          prepareCaptureReveal: Effect.void,
          dispatchMenuAction: () => Effect.die("unexpected menu action"),
          dispatchSnapShotEvent: () => Effect.void,
          zoomMain: () => Effect.die("unexpected zoom"),
          allowThreadPopout: () => Effect.void,
          revealThreadPopout: () => Effect.void,
          threadPopout: () => Effect.succeedNone,
          runMainContentsCommand:
            options.onMainContentsCommand ?? (() => Effect.die("unexpected main contents command")),
          syncAppearance: Effect.void,
        } satisfies DesktopWindow.DesktopWindow["Service"]),
      ),
    ),
  );
}

const markerPath = "/test-home/runtime/desktop-update-in-progress";
const runtimePath = "/test-home/userdata/server-runtime.json";

const makeUpdateMarkerFixture = () =>
  Effect.gen(function* () {
    const allowReady = yield* Deferred.make<void>();
    const runtimeChecked = yield* Deferred.make<void>();
    const markerRemoved = yield* Deferred.make<void>();
    const readyRuns = yield* Queue.unbounded<void>();
    let nextPid = 123;
    const files = new Map([[markerPath, JSON.stringify({ startedAt: 0, expiresAt: 60_000 })]]);
    const removed: string[] = [];
    const config: DesktopBackendStartConfig = {
      executablePath: "/electron",
      args: [],
      entryPath: "/server/bin.mjs",
      cwd: "/server",
      env: {},
      bootstrap: {
        mode: "desktop",
        noBrowser: true,
        port: 3774,
        t3Home: "/test-home",
        host: "127.0.0.1",
        desktopBootstrapToken: "token",
        tailscaleServeEnabled: false,
        tailscaleServePort: 443,
      },
      bootstrapDelivery: "fd3",
      extendEnv: true,
      httpBaseUrl: new URL("http://127.0.0.1:3774"),
      captureOutput: false,
      preflightFailure: Option.none(),
    };
    const layer = layerPool(Ref.makeUnsafe("Local"), {
      config,
      fileSystem: {
        exists: (path) => Effect.succeed(files.has(path) || path === config.entryPath),
        readFileString: (path) =>
          (path === runtimePath ? Deferred.succeed(runtimeChecked, undefined) : Effect.void).pipe(
            Effect.andThen(Effect.sync(() => files.get(path) ?? "")),
          ),
        remove: (path) =>
          Effect.sync(() => {
            removed.push(path);
            files.delete(path);
          }).pipe(
            Effect.andThen(
              path === markerPath ? Deferred.succeed(markerRemoved, undefined) : Effect.void,
            ),
            Effect.asVoid,
          ),
      },
      spawner: ChildProcessSpawner.make(() =>
        Effect.gen(function* () {
          const exited = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
          const exit = Deferred.succeed(exited, ChildProcessSpawner.ExitCode(0)).pipe(
            Effect.asVoid,
          );
          // Like the real spawner, closing the run's scope ends the process.
          yield* Effect.addFinalizer(() => exit);
          return ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(nextPid++),
            stdout: Stream.empty,
            stderr: Stream.empty,
            all: Stream.empty,
            exitCode: Deferred.await(exited),
            exitStatus: Effect.map(Deferred.await(exited), (code) => ({
              _tag: "Exited",
              code,
            })),
            isRunning: Effect.succeed(true),
            kill: () => exit,
            stdin: Sink.drain,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
            unref: Effect.succeed(Effect.void),
          });
        }),
      ),
      httpClient: HttpClient.make((request) =>
        Deferred.await(allowReady).pipe(
          Effect.as(HttpClientResponse.fromWeb(request, new Response(null, { status: 200 }))),
        ),
      ),
      onReady: Queue.offer(readyRuns, undefined).pipe(Effect.asVoid),
    });
    const publishRuntime = (pid: number) =>
      files.set(
        runtimePath,
        JSON.stringify({
          version: 1,
          pid,
          port: 3774,
          origin: "http://127.0.0.1:3774",
          startedAt: "2026-10-27T00:00:00.000Z",
        }),
      );
    return {
      layer,
      files,
      removed,
      allowReady,
      readyRuns,
      runtimeChecked,
      markerRemoved,
      publishRuntime,
    };
  });

describe("DesktopBackendPool", () => {
  it.effect(
    "keeps the update marker after HTTP readiness until the backend publishes its runtime",
    () =>
      Effect.gen(function* () {
        const fixture = yield* makeUpdateMarkerFixture();
        yield* Effect.gen(function* () {
          const pool = yield* DesktopBackendPool.DesktopBackendPool;
          const primary = yield* pool.primary;
          yield* primary.start;
          yield* Deferred.succeed(fixture.allowReady, undefined);
          yield* Queue.take(fixture.readyRuns);
          assert.isTrue(
            fixture.files.has(markerPath),
            "a launcher could neither wait nor adopt between readiness and publication",
          );
          yield* Deferred.await(fixture.runtimeChecked);
          yield* TestClock.adjust(Duration.seconds(5));
          assert.isTrue(fixture.files.has(markerPath));
          fixture.publishRuntime(456);
          yield* TestClock.adjust(Duration.seconds(1));
          assert.isTrue(
            fixture.files.has(markerPath),
            "another process's runtime is not the replacement",
          );
          fixture.publishRuntime(123);
          yield* TestClock.adjust(Duration.seconds(1));
          yield* Deferred.await(fixture.markerRemoved);
          assert.deepEqual(fixture.removed, [markerPath]);
        }).pipe(Effect.provide(fixture.layer));
      }),
  );

  it.effect("names the WSL distro's T3 home when a WSL primary finds it owned", () =>
    Effect.gen(function* () {
      const errorBox = yield* Deferred.make<string>();
      yield* Effect.gen(function* () {
        yield* (yield* (yield* DesktopBackendPool.DesktopBackendPool).primary).start;
        const message = yield* Deferred.await(errorBox);
        assert.include(message, '--base-dir "/home/me/.t3"');
        assert.notInclude(message, "/test-home");
      }).pipe(
        Effect.provide(
          layerPool(Ref.makeUnsafe("WSL (Ubuntu)"), {
            config: { ...runningConfig, runningDistro: "Ubuntu", wslT3Home: "/home/me/.t3" },
            fileSystem: {
              exists: () => Effect.succeed(true),
              readFileString: (path) => Effect.die(`read the desktop home's ${path}`),
            },
            spawner: ChildProcessSpawner.make(() =>
              Effect.succeed(
                ChildProcessSpawner.makeHandle({
                  pid: ChildProcessSpawner.ProcessId(123),
                  stdout: Stream.empty,
                  stderr: Stream.empty,
                  all: Stream.empty,
                  exitCode: Effect.succeed(
                    ChildProcessSpawner.ExitCode(SERVER_EXIT_CODE_STATE_DIR_OWNED),
                  ),
                  exitStatus: Effect.succeed({
                    _tag: "Exited",
                    code: ChildProcessSpawner.ExitCode(SERVER_EXIT_CODE_STATE_DIR_OWNED),
                  }),
                  isRunning: Effect.succeed(false),
                  kill: () => Effect.void,
                  stdin: Sink.drain,
                  getInputFd: () => Sink.drain,
                  getOutputFd: () => Stream.empty,
                  unref: Effect.succeed(Effect.void),
                }),
              ),
            ),
            showErrorBox: (_title, content) =>
              Deferred.succeed(errorBox, content).pipe(Effect.asVoid),
          }),
        ),
      );
    }),
  );

  it.effect("unregister stops the registered instance", () =>
    Effect.gen(function* () {
      const id = DesktopBackendPool.BackendInstanceId("wsl:Ubuntu");
      const pool = yield* DesktopBackendPool.DesktopBackendPool;
      const instance = yield* pool.register({
        id,
        label: Effect.succeed("WSL (Ubuntu)"),
        configResolve: Effect.succeed({
          ...runningConfig,
          preflightFailure: Option.some({ reason: "WSL starting", fatal: false }),
        }),
      });
      yield* instance.start;
      assert.equal((yield* instance.snapshot).restartScheduled, true);

      yield* pool.unregister(id);

      const stopped = yield* instance.snapshot;
      assert.equal(stopped.desiredRunning, false);
      assert.equal(stopped.restartScheduled, false);
      assert.equal(Option.isNone(yield* pool.get(id)), true);
    }).pipe(Effect.provide(layerPool(Ref.makeUnsafe("Windows")))),
  );
  it.effect("creates inherited-fd browser roots before a main window or renderer mounts", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const label = yield* Ref.make("Local");
        const identityRequested = yield* Deferred.make<void>();
        const identity = yield* Deferred.make<string>();
        const roots =
          yield* Queue.unbounded<Extract<DesktopBrowserEvent, { type: "rootCreated" }>>();
        const remoteRoots = yield* Queue.unbounded<DesktopBrowserEvent>();
        const created: Array<{
          environmentId: string;
          profileId: string;
          partition: { scope: string; persistent: boolean };
        }> = [];
        let factoryInstalled = false;
        let identityReads = 0;
        const root = makeHiddenBrowserRoot();
        const command = {
          type: "createRoot" as const,
          threadId: "thread-1",
          tabId: "tab-1",
          serverEpoch: "server-epoch-1",
          requestId: "create-root",
          profileId: "default",
          url: "https://fixture.example/",
        };
        const poolLayer = layerPool(label, {
          environment: {
            homeDirectory: "/home/example",
            platform: "darwin",
            processArch: "arm64",
            resourcesPath: "/resources",
          },
          config: {
            executablePath: "/electron",
            args: ["/server/bin.mjs"],
            entryPath: "/server/bin.mjs",
            cwd: "/server",
            env: {},
            extendEnv: true,
            captureOutput: true,
            httpBaseUrl: new URL("http://127.0.0.1:3773"),
            preflightFailure: Option.none(),
            bootstrapDelivery: "fd3",
            bootstrap: {
              mode: "desktop",
              noBrowser: true,
              port: 3773,
              t3Home: "/home/example/.lastcode",
              host: "127.0.0.1",
              desktopBootstrapToken: "test-token",
              tailscaleServeEnabled: false,
              tailscaleServePort: 443,
              desktopBrowserFd: 6,
              desktopBrowserControlFd: 7,
            },
          },
          fileSystem: {
            exists: () => Effect.succeed(true),
            readFileString: (path) =>
              Effect.gen(function* () {
                assert.equal(path, "/home/example/.lastcode/userdata/environment-id");
                identityReads += 1;
                yield* Deferred.succeed(identityRequested, void 0);
                return yield* Deferred.await(identity);
              }),
          },
          spawner: ChildProcessSpawner.make((process) =>
            Effect.gen(function* () {
              const closed = yield* Deferred.make<void>();
              yield* Effect.addFinalizer(() => Deferred.succeed(closed, void 0));
              assert.isTrue(factoryInstalled);
              if (process._tag !== "StandardCommand") throw new Error("Expected standard command");
              const browserEvents = process.options.additionalFds?.fd6;
              if (typeof browserEvents !== "object" || browserEvents.type !== "input")
                throw new Error("Expected inherited browser input fd");
              const browserSink = Sink.forEach((chunk: Uint8Array) =>
                decodeBrowserEvent(new TextDecoder().decode(chunk).trim()).pipe(
                  Effect.flatMap((event) =>
                    event.type === "rootCreated" ? Queue.offer(roots, event) : Effect.void,
                  ),
                  Effect.asVoid,
                  Effect.orDie,
                ),
              );
              return ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(123),
                stdout: Stream.empty,
                stderr: Stream.empty,
                all: Stream.empty,
                exitCode: Deferred.await(closed).pipe(Effect.as(ChildProcessSpawner.ExitCode(0))),
                exitStatus: Deferred.await(closed).pipe(
                  Effect.as({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
                ),
                isRunning: Effect.succeed(false),
                kill: () => Effect.void,
                stdin: Sink.drain,
                getInputFd: (fd) => (fd === 6 ? browserSink : Sink.drain),
                getOutputFd: (fd) =>
                  fd === 7
                    ? Stream.encodeText(Stream.make(`${JSON.stringify(command)}\n`))
                    : Stream.empty,
                unref: Effect.succeed(Effect.void),
              });
            }),
          ),
          persistFailure: Effect.void,
          showErrorBox: () => Effect.die("Unexpected startup failure"),
        });
        yield* Effect.gen(function* () {
          const pool = yield* DesktopBackendPool.DesktopBackendPool;
          const host = yield* DesktopBrowserHost.DesktopBrowserHost;
          host.setRootFactory((input) =>
            Effect.sync(() => {
              created.push(input);
              return root;
            }),
          );
          factoryInstalled = true;
          yield* host.remoteEvents.pipe(
            Stream.runForEach(({ event }) => Queue.offer(remoteRoots, event)),
            Effect.forkScoped({ startImmediately: true }),
          );
          yield* host.handleRemoteCommand({ desktopHostId: "remote-unbound", command });
          assert.deepInclude(yield* Queue.take(remoteRoots), {
            type: "rootCreated",
            rootId: null,
            reason: "guest-unavailable",
          });
          yield* (yield* pool.primary).start;
          yield* Deferred.await(identityRequested);
          assert.lengthOf(created, 0);
          yield* Deferred.succeed(identity, "native-environment\n");
          const event = yield* Queue.take(roots);
          assert.isString(event.rootId);
          assert.isUndefined(event.reason);
          assert.deepEqual(created, [
            {
              environmentId: "native-environment",
              profileId: "default",
              partition: { scope: "native-environment", persistent: true },
            },
          ]);
          assert.equal(identityReads, 1);
          assert.isFalse(root.isDestroyed());
          host.setMainWindow(makeHiddenBrowserRoot());
          assert.isFalse(root.isDestroyed());
          host.setMainWindow(makeHiddenBrowserRoot());
          assert.isTrue(root.isDestroyed());
        }).pipe(Effect.provide(poolLayer));
      }),
    ),
  );

  it.effect(
    "publishes saved startup diagnostics to recovery when the primary exits before readiness",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const label = yield* Ref.make("Local");
          let persisted = false;
          const poolLayer = layerPool(label, {
            environment: {
              homeDirectory: "/home/example",
              platform: "darwin",
              processArch: "arm64",
              resourcesPath: "/resources",
            },
            config: {
              executablePath: "/electron",
              args: ["/server/bin.mjs"],
              entryPath: "/server/bin.mjs",
              cwd: "/server",
              env: {},
              extendEnv: true,
              captureOutput: true,
              httpBaseUrl: new URL("http://127.0.0.1:3773"),
              preflightFailure: Option.none(),
              bootstrapDelivery: "fd3",
              bootstrap: {
                mode: "desktop",
                noBrowser: true,
                port: 3773,
                t3Home: "/home/example/.lastcode",
                host: "127.0.0.1",
                desktopBootstrapToken: "test-token",
                tailscaleServeEnabled: false,
                tailscaleServePort: 443,
              },
            },
            spawner: ChildProcessSpawner.make(() =>
              Effect.succeed(
                ChildProcessSpawner.makeHandle({
                  pid: ChildProcessSpawner.ProcessId(123),
                  stdout: Stream.empty,
                  stderr: Stream.encodeText(Stream.make("saved startup diagnostic\n")),
                  all: Stream.empty,
                  exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
                  exitStatus: Effect.succeed({
                    _tag: "Exited",
                    code: ChildProcessSpawner.ExitCode(1),
                  }),
                  isRunning: Effect.succeed(false),
                  kill: () => Effect.void,
                  stdin: Sink.drain,
                  getInputFd: () => Sink.drain,
                  getOutputFd: () => Stream.empty,
                  unref: Effect.succeed(Effect.void),
                }),
              ),
            ),
            persistFailure: Effect.sync(() => {
              persisted = true;
            }),
            showErrorBox: () => Effect.die("Unexpected duplicate startup dialog"),
          });
          yield* Effect.gen(function* () {
            const pool = yield* DesktopBackendPool.DesktopBackendPool;
            const primary = yield* pool.primary;
            const { primaryBackendStartup } = yield* DesktopState.DesktopState;
            const observing = yield* SubscriptionRef.changes(primaryBackendStartup).pipe(
              Stream.filter((state) => state._tag === "Failing"),
              Stream.runHead,
              Effect.map(Option.getOrThrow),
              Effect.forkScoped({ startImmediately: true }),
            );
            yield* primary.start;
            const failure = yield* Fiber.join(observing);
            assert.isTrue(persisted);
            assert.include(failure.reason, "code=1");
            assert.include(failure.output, "saved startup diagnostic");
            assert.equal(failure._tag, "Failing");
            assert.isFalse((yield* primary.snapshot).ready);
          }).pipe(Effect.provide(poolLayer));
        }),
      ),
  );
});
