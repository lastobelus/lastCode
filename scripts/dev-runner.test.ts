// oxlint-disable effecttsgo/node-builtin-import -- builds real worktree layouts on disk.
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NetService from "@t3tools/shared/Net";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { afterAll, assert, describe, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { createDevRunnerEnv, resolveModePortOffsets, runDevRunnerWithInput } from "./dev-runner.ts";
import { vi } from "vite-plus/test";
import * as PreviewSettings from "../apps/server/scripts/prepare-preview-settings.ts";

const emptyConfigLayer = ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }));
const netServiceLayer = Layer.succeed(NetService.NetService, {
  canListenOnHost: () => Effect.succeed(true),
  probeListenOnHost: () => Effect.succeed(true),
  isPortAvailableOnLoopback: () => Effect.succeed(true),
  hasListenerOnHost: () => Effect.succeed(false),
  reserveLoopbackPort: () => Effect.succeed(49_152),
  findAvailablePort: (port) => Effect.succeed(port),
});

function mockProcess(exit: number | PlatformError.PlatformError) {
  const exitCode =
    typeof exit === "number"
      ? Effect.succeed(ChildProcessSpawner.ExitCode(exit))
      : Effect.fail(exit);
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode,
    exitStatus: Effect.map(exitCode, (code) => ({ _tag: "Exited", code })),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.empty,
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

// The runner locks its home on disk, so tests never point it at a shared path.
const devServerHome = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3code-dev-runner-"));
afterAll(() => NodeFS.rmSync(devServerHome, { recursive: true, force: true }));

const devServerInput = {
  mode: "dev:server",
  t3Home: devServerHome,
  browser: undefined,
  autoBootstrapProjectFromCwd: undefined,
  logWebSocketEvents: undefined,
  host: undefined,
  port: 13_773,
  devUrl: undefined,
  dryRun: false,
  share: false,
  built: false,
  runArgs: ["--inspect", "secret-token-value"],
} as const;

it.live.each(["SIGTERM", "SIGHUP"] as const)(
  "stops the owned child and grandchild when the runner receives %s",
  (signal) => {
    const environment = { ...process.env };
    return Effect.promise(async () => {
      const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "dev-runner-shutdown-"));
      const bin = NodePath.join(root, "bin");
      NodeFS.mkdirSync(bin);
      // Cold checkouts must not compile the resource monitor before testing shutdown.
      NodeFS.writeFileSync(NodePath.join(bin, "cargo"), `#!${process.execPath}\n`, { mode: 0o755 });
      // A stubborn descendant keeps inherited output open until group cleanup finishes.
      const descendant = `process.on("SIGTERM", () => {}); process.send("ready"); setInterval(() => {}, 1000);`;
      NodeFS.writeFileSync(
        NodePath.join(bin, "vp"),
        `#!${process.execPath}\nconst { spawn } = require("node:child_process");\nconst child = spawn(process.execPath, ["-e", ${JSON.stringify(descendant)}], { stdio: ["ignore", "inherit", "inherit", "ipc"] });\nconsole.log("preview-process-tree:" + process.pid + ":" + child.pid);\nchild.once("message", () => console.log("preview-process-tree-ready"));\nsetInterval(() => {}, 1000);\n`,
        { mode: 0o755 },
      );
      const runner = NodeChildProcess.spawn(
        process.execPath,
        [
          NodePath.join(import.meta.dirname, "dev-runner.ts"),
          "dev:server",
          "--port",
          "13773",
          "--home-dir",
          NodePath.join(root, "state"),
        ],
        {
          cwd: root,
          env: { ...environment, PATH: `${bin}:${environment.PATH ?? ""}` },
          detached: true,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let tree: { child: number; descendant: number } | undefined;
      let shutdownComplete = false;
      let output = "";
      let errors = "";
      runner.stderr.on("data", (chunk: Buffer) => {
        errors += chunk.toString();
      });
      const stopped = new Promise<void>((resolve) => runner.once("close", () => resolve()));
      try {
        await new Promise<void>((resolve, reject) => {
          // oxlint-disable t3code/no-real-time-wait-in-tests -- A failure deadline bounds the real subprocess; readiness itself comes from its stdout event.
          // oxlint-disable-next-line effecttsgo/global-timers -- Real child process deadlines must use native time.
          const timeout = setTimeout(
            () =>
              reject(
                new Error(`Process fixture did not start\nstdout:\n${output}\nstderr:\n${errors}`),
              ),
            8000,
          );
          // oxlint-enable t3code/no-real-time-wait-in-tests
          runner.once("error", reject);
          runner.once("exit", () => {
            clearTimeout(timeout);
            if (!tree)
              reject(
                new Error(
                  `Runner exited before the fixture started\nstdout:\n${output}\nstderr:\n${errors}`,
                ),
              );
          });
          runner.stdout.on("data", (chunk: Buffer) => {
            output += chunk.toString();
            const match = /preview-process-tree:(\d+):(\d+)/.exec(output);
            if (!match) return;
            tree = { child: Number(match[1]), descendant: Number(match[2]) };
            if (!output.includes("preview-process-tree-ready")) return;
            clearTimeout(timeout);
            resolve();
          });
        });
        runner.kill(signal);
        await new Promise<void>((resolve, reject) => {
          // oxlint-disable t3code/no-real-time-wait-in-tests -- A failure deadline bounds a stuck child; successful shutdown is acknowledged by its close event.
          // oxlint-disable-next-line effecttsgo/global-timers -- Real child process deadlines must use native time.
          const deadline = setTimeout(
            () => reject(new Error("Runner exited without stopping its descendant")),
            5000,
          );
          // oxlint-enable t3code/no-real-time-wait-in-tests
          void stopped.then(() => {
            clearTimeout(deadline);
            resolve();
          });
        });
        shutdownComplete = true;
      } finally {
        if (!shutdownComplete) {
          // Only processes captured from this fixture may be signalled, including on failure.
          for (const pid of [tree?.descendant, tree?.child, runner.pid]) {
            if (pid === undefined) continue;
            try {
              process.kill(pid, "SIGKILL");
            } catch {}
          }
          if (runner.pid !== undefined) {
            try {
              process.kill(-runner.pid, "SIGKILL");
            } catch {}
          }
        }
        NodeFS.rmSync(root, { recursive: true, force: true });
      }
    });
  },
);

it.layer(NodeServices.layer)("dev-runner", (it) => {
  describe("createDevRunnerEnv", () => {
    it.effect.each(["dev", "dev:web", "dev:desktop"] as const)(
      "pins Vite to the host of the URL it announces in %s mode",
      (mode) =>
        Effect.gen(function* () {
          // An inherited value, like one from .env, must not move Vite's bind.
          const env = yield* createDevRunnerEnv({
            mode,
            baseEnv: { T3CODE_DEV_WEB_HOST: "::1" },
            serverOffset: 0,
            webOffset: 0,
            t3Home: undefined,
            browser: undefined,
            autoBootstrapProjectFromCwd: undefined,
            logWebSocketEvents: undefined,
            host: undefined,
            port: undefined,
            devUrl: undefined,
          });
          assert.equal(env.T3CODE_DEV_WEB_HOST, "127.0.0.1");
          assert.equal(env.VITE_DEV_SERVER_URL, "http://127.0.0.1:5733");
        }),
    );

    it.effect("turns product analytics off unless the developer opts in", () =>
      Effect.gen(function* () {
        const input = {
          mode: "dev",
          serverOffset: 0,
          webOffset: 0,
          t3Home: undefined,
          browser: undefined,
          autoBootstrapProjectFromCwd: undefined,
          logWebSocketEvents: undefined,
          host: undefined,
          port: undefined,
          devUrl: undefined,
        } as const;
        const byDefault = yield* createDevRunnerEnv({ ...input, baseEnv: {} });
        const optedIn = yield* createDevRunnerEnv({
          ...input,
          baseEnv: { T3CODE_TELEMETRY_ENABLED: "true" },
        });

        assert.equal(byDefault.T3CODE_TELEMETRY_ENABLED, "false");
        assert.equal(optedIn.T3CODE_TELEMETRY_ENABLED, "true");
      }),
    );

    it.effect.each(["dev"] as const)("leaves the client backend URLs unset in %s mode", (mode) =>
      Effect.gen(function* () {
        const env = yield* createDevRunnerEnv({
          mode,
          baseEnv: {
            VITE_HTTP_URL: "http://localhost:1234",
            VITE_WS_URL: "ws://localhost:1234",
          },
          serverOffset: 0,
          webOffset: 0,
          t3Home: undefined,
          browser: undefined,
          autoBootstrapProjectFromCwd: undefined,
          logWebSocketEvents: undefined,
          host: undefined,
          port: undefined,
          devUrl: undefined,
        });

        assert.equal(env.VITE_HTTP_URL, undefined);
        assert.equal(env.VITE_WS_URL, undefined);
        assert.equal(env.T3CODE_PORT, "13773");
        // Vite binds 127.0.0.1; a `localhost` pairing link could open another account's ::1.
        assert.equal(env.VITE_DEV_SERVER_URL, "http://127.0.0.1:5733");
        // Vite binds this even when a HOST from .env would point it elsewhere.
        assert.equal(env.T3CODE_DEV_WEB_HOST, "127.0.0.1");
        assert.equal(env.T3CODE_SINGLE_ORIGIN_DEV, "1");
      }),
    );

    it.effect("drops an inherited T3CODE_HOST and T3CODE_LAN from a parent T3 server", () =>
      Effect.gen(function* () {
        const env = yield* createDevRunnerEnv({
          mode: "dev",
          baseEnv: { T3CODE_PORT: "3773", T3CODE_HOST: "0.0.0.0", T3CODE_LAN: "true" },
          serverOffset: 0,
          webOffset: 0,
          t3Home: undefined,
          browser: undefined,
          autoBootstrapProjectFromCwd: undefined,
          logWebSocketEvents: undefined,
          host: undefined,
          port: undefined,
          devUrl: undefined,
        });

        assert.equal(env.T3CODE_PORT, "13773");
        assert.equal(env.T3CODE_HOST, undefined);
        assert.equal(env.T3CODE_LAN, undefined);
      }),
    );
  });

  describe("resolveModePortOffsets", () => {
    it.effect("uses a shared fallback offset for dev mode", () =>
      Effect.gen(function* () {
        const taken = new Set([13773, 5733]);
        const offsets = yield* resolveModePortOffsets({
          mode: "dev",
          startOffset: 0,
          explicitServerPort: undefined,
          hasExplicitDevUrl: false,
          checkPortAvailability: (port) => Effect.succeed(!taken.has(port)),
        });

        assert.deepStrictEqual(offsets, { serverOffset: 1, webOffset: 1 });
      }),
    );
  });

  describe("runDevRunnerWithInput", () => {
    it.effect("rejects incomplete preview preference sources before starting a process", () => {
      let spawned = false;
      const spawnerLayer = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() => {
          spawned = true;
          return Effect.succeed(mockProcess(0));
        }),
      );

      return Effect.gen(function* () {
        const error = yield* runDevRunnerWithInput(devServerInput).pipe(
          Effect.provide(Layer.mergeAll(emptyConfigLayer, netServiceLayer, spawnerLayer)),
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.Environment, {
            T3CODE_PREVIEW_SETTINGS_SOURCE: "/saved-app/userdata",
          }),
          Effect.flip,
        );

        assert.equal(error._tag, "DevRunnerConfigurationError");
        if (error._tag !== "DevRunnerConfigurationError") return;
        assert.deepStrictEqual(error.configKeys, ["T3CODE_PREVIEW_BROWSER_PROFILE"]);
        assert.equal(spawned, false);
      });
    });

    it.effect.each([undefined, "", "   "])(
      "rejects a missing preview origin (%s) before preparation",
      (origin) =>
        Effect.gen(function* () {
          using prepare = vi
            .spyOn(PreviewSettings, "preparePreviewSettings")
            .mockRejectedValue(new Error("Preparation must not run without an origin"));
          let spawned = false;
          const spawnerLayer = Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() => {
              spawned = true;
              return Effect.succeed(mockProcess(0));
            }),
          );
          const error = yield* runDevRunnerWithInput(devServerInput).pipe(
            Effect.provide(Layer.mergeAll(emptyConfigLayer, netServiceLayer, spawnerLayer)),
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.Environment, {
              T3CODE_PREVIEW_SETTINGS_SOURCE: "/saved-app/userdata",
              T3CODE_PREVIEW_BROWSER_PROFILE: "/saved-app/profile",
              ...(origin === undefined ? {} : { T3CODE_PREVIEW_SETTINGS_ORIGIN: origin }),
            }),
            Effect.flip,
          );
          assert.equal(error._tag, "DevRunnerConfigurationError");
          if (error._tag !== "DevRunnerConfigurationError") return;
          assert.deepStrictEqual(error.configKeys, ["T3CODE_PREVIEW_SETTINGS_ORIGIN"]);
          assert.equal(prepare.mock.calls.length, 0);
          assert.equal(spawned, false);
        }),
    );

    it.effect.each([undefined, "~/.t3"])(
      "rejects preview preference copying without an isolated home (%s)",
      (t3Home) =>
        Effect.gen(function* () {
          using prepare = vi
            .spyOn(PreviewSettings, "preparePreviewSettings")
            .mockRejectedValue(new Error("Preparation requires an isolated home"));
          const error = yield* runDevRunnerWithInput({
            ...devServerInput,
            mode: "dev:web",
            t3Home,
          }).pipe(
            Effect.provide(Layer.mergeAll(emptyConfigLayer, netServiceLayer)),
            Effect.provideService(HostProcess.WorkingDirectory, NodeOS.tmpdir()),
            Effect.provideService(HostProcess.HomeDirectory, devServerHome),
            Effect.provideService(HostProcess.Environment, {
              T3CODE_PREVIEW_SETTINGS_SOURCE: "/saved-app/userdata",
              T3CODE_PREVIEW_BROWSER_PROFILE: "/saved-app/profile",
              T3CODE_PREVIEW_SETTINGS_ORIGIN: "lastcode-dev://app",
            }),
            Effect.flip,
          );
          assert.equal(error._tag, "DevRunnerConfigurationError");
          if (error._tag !== "DevRunnerConfigurationError") return;
          assert.deepStrictEqual(error.configKeys, ["T3CODE_HOME"]);
          assert.equal(prepare.mock.calls.length, 0);
        }),
    );

    it.effect.each(["lastcode-dev://app", " \tlastcode-dev://app \n"])(
      "normalizes the explicit preview origin (%s)",
      (origin) =>
        Effect.gen(function* () {
          using prepare = vi.spyOn(PreviewSettings, "preparePreviewSettings").mockResolvedValue({
            id: "00000000-0000-4000-8000-000000000001",
            settingsPath: "/preview/userdata/preview-settings.json",
            copiedFiles: [],
            browserPreferenceCount: 1,
          });
          const spawnerLayer = Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() => Effect.succeed(mockProcess(0))),
          );
          yield* runDevRunnerWithInput(devServerInput).pipe(
            Effect.provide(Layer.mergeAll(emptyConfigLayer, netServiceLayer, spawnerLayer)),
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.Environment, {
              T3CODE_PREVIEW_SETTINGS_SOURCE: "/saved-app/userdata",
              T3CODE_PREVIEW_BROWSER_PROFILE: "/saved-app/profile",
              T3CODE_PREVIEW_SETTINGS_ORIGIN: origin,
            }),
          );
          assert.equal(prepare.mock.calls.length, 1);
          assert.equal(prepare.mock.calls[0]?.[0].sourceOrigin, "lastcode-dev://app");
          assert.equal(prepare.mock.calls[0]?.[0].targetHome, NodePath.resolve(devServerHome));
        }),
    );

    it.effect("expands a home-relative T3 home the way the server does", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const homeFor = (t3Home: string) =>
          createDevRunnerEnv({
            mode: "dev",
            baseEnv: {},
            serverOffset: 0,
            webOffset: 0,
            t3Home,
            browser: undefined,
            autoBootstrapProjectFromCwd: undefined,
            logWebSocketEvents: undefined,
            host: undefined,
            port: undefined,
            devUrl: undefined,
          }).pipe(
            Effect.provideService(HostProcess.HomeDirectory, "/home/dev"),
            Effect.map((env) => env.T3CODE_HOME),
          );

        assert.equal(yield* homeFor("~/t3-dev"), path.join("/home/dev", "t3-dev"));
        assert.equal(yield* homeFor("~"), "/home/dev");
        assert.equal(yield* homeFor("~\\t3-dev"), path.join("/home/dev", "t3-dev"));
        assert.equal(yield* homeFor("  ~/t3-dev  "), path.join("/home/dev", "t3-dev"));
        assert.equal(yield* homeFor("~someone/t3-dev"), path.resolve("~someone/t3-dev"));
        assert.equal(yield* homeFor("relative/t3-dev"), path.resolve("relative/t3-dev"));
        assert.equal(yield* homeFor("/tmp/t3-dev"), path.resolve("/tmp/t3-dev"));
        // An explicit ~/.t3 would put state in the live userdata; leaving it implicit selects ~/.t3/dev.
        assert.equal(yield* homeFor("~/.t3"), undefined);
        assert.equal(yield* homeFor("/home/dev/.t3/"), undefined);
      }),
    );

    // A shared origin means a remote browser, where unbundled dev's
    // per-module waterfall pays a tailnet round trip per import level. The
    // runner defaults bundled dev on for the spawned stack, but only
    // defaults: an explicit T3CODE_BUNDLED_DEV (even "0") must pass through.
    describe("--share spawn wiring", () => {
      const shareSpawned = (input: {
        readonly ambientBundledDev?: string | undefined;
        readonly built?: boolean;
        readonly host?: string;
      }) =>
        Effect.gen(function* () {
          let captured: Record<string, string | undefined> | undefined;
          let vpArgs: ReadonlyArray<string> = [];
          const tailscaleCalls: Array<ReadonlyArray<string>> = [];
          const spawnerLayer = Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make((command) => {
              const spawned = command as unknown as {
                readonly command: string;
                readonly args: ReadonlyArray<string>;
                readonly options?: { readonly env?: Record<string, string | undefined> };
              };
              if (spawned.command === "vp") {
                captured = spawned.options?.env;
                vpArgs = spawned.args;
                return Effect.succeed(mockProcess(0));
              }
              tailscaleCalls.push(spawned.args);
              return Effect.succeed(
                ChildProcessSpawner.makeHandle({
                  pid: ChildProcessSpawner.ProcessId(2),
                  exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
                  exitStatus: Effect.succeed({
                    _tag: "Exited",
                    code: ChildProcessSpawner.ExitCode(0),
                  }),
                  isRunning: Effect.succeed(false),
                  kill: () => Effect.void,
                  unref: Effect.succeed(Effect.void),
                  stdin: Sink.drain,
                  stdout: spawned.args.includes("status")
                    ? Stream.make(
                        new TextEncoder().encode(
                          JSON.stringify({ Self: { DNSName: "host.example.ts.net." } }),
                        ),
                      )
                    : Stream.empty,
                  stderr: Stream.empty,
                  all: Stream.empty,
                  getInputFd: () => Sink.drain,
                  getOutputFd: () => Stream.empty,
                }),
              );
            }),
          );

          yield* runDevRunnerWithInput({
            ...devServerInput,
            mode: "dev",
            port: undefined,
            share: true,
            built: input.built ?? false,
            host: input.host,
          }).pipe(
            Effect.provide(Layer.mergeAll(emptyConfigLayer, netServiceLayer, spawnerLayer)),
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(
              HostProcess.Environment,
              input.ambientBundledDev === undefined
                ? {}
                : { T3CODE_BUNDLED_DEV: input.ambientBundledDev },
            ),
          );

          return { env: captured, vpArgs, tailscaleCalls };
        });

      it.effect("defaults T3CODE_BUNDLED_DEV=1 for a shared run", () =>
        Effect.gen(function* () {
          const { env } = yield* shareSpawned({ ambientBundledDev: undefined });
          assert.equal(env?.T3CODE_BUNDLED_DEV, "1");
          assert.equal(env?.T3CODE_WEB_BIND_HOST, "127.0.0.1");
        }),
      );

      it.effect("leaves T3CODE_BUNDLED_DEV unset without --share", () =>
        Effect.gen(function* () {
          let captured: Record<string, string | undefined> | undefined;
          const spawnerLayer = Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make((command) => {
              captured = (
                command as {
                  readonly options?: { readonly env?: Record<string, string | undefined> };
                }
              ).options?.env;
              return Effect.succeed(mockProcess(0));
            }),
          );

          yield* runDevRunnerWithInput({
            ...devServerInput,
            mode: "dev",
            port: undefined,
          }).pipe(
            Effect.provide(Layer.mergeAll(emptyConfigLayer, netServiceLayer, spawnerLayer)),
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.Environment, {}),
          );

          assert.equal(captured?.T3CODE_BUNDLED_DEV, undefined);
          assert.equal(captured?.T3CODE_WEB_BIND_HOST, "");
        }),
      );

      it.effect("--built --host :: targets the IPv6 loopback a v6-only wildcard answers on", () =>
        Effect.gen(function* () {
          const { env, tailscaleCalls } = yield* shareSpawned({ built: true, host: "::" });
          const serve = tailscaleCalls.find((args) => args.includes("--bg"));
          assert.equal(serve?.at(-1), `http://[::1]:${env?.T3CODE_PORT}`);
        }),
      );

      // The server binds 127.0.0.1 for `localhost`; the name could reach another account's ::1.
      it.effect("--built --host localhost targets the backend's numeric loopback", () =>
        Effect.gen(function* () {
          const { env, tailscaleCalls } = yield* shareSpawned({ built: true, host: "localhost" });
          const serve = tailscaleCalls.find((args) => args.includes("--bg"));
          assert.equal(serve?.at(-1), `http://127.0.0.1:${env?.T3CODE_PORT}`);
        }),
      );

      it.effect("without --built keeps Vite behind the tailnet URL", () =>
        Effect.gen(function* () {
          const { env, vpArgs, tailscaleCalls } = yield* shareSpawned({});
          assert.include(vpArgs, "dev");
          assert.notInclude(vpArgs, "dev:built");
          assert.equal(env?.T3CODE_BUNDLED_DEV, "1");
          const serve = tailscaleCalls.find((args) => args.includes("--bg"));
          assert.equal(serve?.at(-1), `http://127.0.0.1:${env?.PORT}`);
        }),
      );
    });

    describe("t3 home precedence", () => {
      const makeWorktree = Effect.acquireRelease(
        Effect.sync(() => {
          const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-devrunner-"));
          NodeFS.writeFileSync(
            NodePath.join(root, ".git"),
            "gitdir: /elsewhere/.git/worktrees/x\n",
          );
          return root;
        }),
        (root) => Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true })),
      );

      const spawnedHome = (input: {
        readonly t3Home: string | undefined;
        readonly cwd: string;
        readonly ambientHome: string | undefined;
      }) =>
        Effect.gen(function* () {
          let captured: Record<string, string | undefined> | undefined;
          const spawnerLayer = Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make((command) => {
              captured = (
                command as {
                  readonly options?: { readonly env?: Record<string, string | undefined> };
                }
              ).options?.env;
              return Effect.succeed(mockProcess(0));
            }),
          );

          yield* runDevRunnerWithInput({ ...devServerInput, t3Home: input.t3Home }).pipe(
            Effect.provide(Layer.mergeAll(emptyConfigLayer, netServiceLayer, spawnerLayer)),
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.WorkingDirectory, input.cwd),
            // No ~/.t3 here, so these runs never seed from this machine's install.
            Effect.provideService(HostProcess.HomeDirectory, NodePath.join(input.cwd, "home")),
            Effect.provideService(
              HostProcess.Environment,
              input.ambientHome === undefined ? {} : { T3CODE_HOME: input.ambientHome },
            ),
          );

          return captured?.T3CODE_HOME;
        });

      it.effect("prefers the worktree .t3 over an ambient T3CODE_HOME", () =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const root = yield* makeWorktree;
          const home = yield* spawnedHome({
            t3Home: undefined,
            cwd: root,
            ambientHome: path.join(root, "ambient-home"),
          });
          assert.equal(home, path.join(path.resolve(root), ".t3"));
        }).pipe(Effect.scoped),
      );

      it.effect("seeds a worktree database from ~/.t3 only when it has none", () =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const root = yield* makeWorktree;
          const home = path.join(root, "home");
          NodeFS.mkdirSync(path.join(home, ".t3", "userdata"), { recursive: true });
          NodeFS.writeFileSync(path.join(home, ".t3", "userdata", "statev2.sqlite"), "");

          const spawnedArgs = (seed: boolean | undefined) =>
            Effect.gen(function* () {
              const spawned: Array<ReadonlyArray<string>> = [];
              const spawnerLayer = Layer.succeed(
                ChildProcessSpawner.ChildProcessSpawner,
                ChildProcessSpawner.make((command) => {
                  spawned.push(
                    (command as unknown as { readonly args: ReadonlyArray<string> }).args,
                  );
                  return Effect.succeed(mockProcess(0));
                }),
              );
              yield* runDevRunnerWithInput({ ...devServerInput, t3Home: undefined, seed }).pipe(
                Effect.provide(Layer.mergeAll(emptyConfigLayer, netServiceLayer, spawnerLayer)),
                Effect.provideService(HostProcess.Platform, "linux"),
                Effect.provideService(HostProcess.WorkingDirectory, root),
                Effect.provideService(HostProcess.HomeDirectory, home),
                Effect.provideService(HostProcess.Environment, {}),
                // Each run is its own runner process, which releases the state directory lock.
                Effect.scoped,
              );
              return spawned.filter((args) =>
                args.some((arg) => arg.endsWith("migrate-dev-db.ts")),
              );
            });

          assert.deepStrictEqual(yield* spawnedArgs(false), []);
          const [seedArgs] = yield* spawnedArgs(undefined);
          assert.includeMembers([...(seedArgs ?? [])], ["--base-dir", path.join(root, ".t3")]);

          // Either database means the worktree already has data.
          for (const name of ["state.sqlite", "statev2.sqlite"]) {
            const file = path.join(root, ".t3", "userdata", name);
            NodeFS.mkdirSync(path.dirname(file), { recursive: true });
            NodeFS.writeFileSync(file, "");
            assert.deepStrictEqual(yield* spawnedArgs(undefined), []);
            NodeFS.rmSync(file);
          }
        }).pipe(Effect.scoped),
      );
    });
  });
});
