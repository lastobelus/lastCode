import { SecretProviderId } from "@t3tools/contracts/secretReference";
import { deriveProviderInstanceConfigMap } from "../provider/providerInstanceConfig.ts";
import { assert } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { TerminalProviderInstanceNotFoundError } from "@t3tools/contracts/terminal";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { expect } from "vite-plus/test";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "./Manager.ts";
import {
  encodeUnknownJson,
  openInput,
  createManager,
  layerWithHostPlatform,
  terminalManagerTests,
} from "./Manager.testkit.ts";

terminalManagerTests("TerminalManager terminal environment", (it) => {
  it.effect("keeps an inherited value out of a provider secret that did not resolve", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const serverSettings = yield* ServerSettings.ServerSettingsService;
      const { manager, ptyAdapter } = yield* createManager(5, {
        env: { OPENAI_API_KEY: "host-value", TEST_TERMINAL_KEEP: "keep-me" },
        resolveProviderInstanceEnvironment: (rawProviderInstanceId, env) =>
          TerminalManager.resolveProviderInstanceTerminalEnvironment({
            deriveProviderInstanceConfigMap,
            serverSettings,
            path,
            rawProviderInstanceId,
            env,
          }),
      });

      yield* manager.open(openInput({ providerInstanceId: ProviderInstanceId.make("codex_work") }));

      expect(ptyAdapter.spawnInputs[0]?.env).not.toHaveProperty("OPENAI_API_KEY");
      expect(ptyAdapter.spawnInputs[0]?.env.TEST_TERMINAL_KEEP).toBe("keep-me");
    }).pipe(
      Effect.provide(
        ServerSettings.layerTest({
          providerInstances: {
            [ProviderInstanceId.make("codex_work")]: {
              driver: ProviderDriverKind.make("codex"),
              environment: [
                {
                  name: "OPENAI_API_KEY",
                  value: {
                    provider: SecretProviderId.make("personal"),
                    reference: "op://Private/OpenAI/credential",
                  },
                  sensitive: true,
                },
              ],
            },
          },
        }),
      ),
    ),
  );

  it.effect(
    "keeps a running terminal when only the order of unset provider variables changes",
    () =>
      Effect.gen(function* () {
        const providerInstanceId = ProviderInstanceId.make("codex_work");
        let unset = ["OPENAI_API_KEY", "ANTHROPIC_API_KEY"];
        const { manager, ptyAdapter } = yield* createManager(5, {
          resolveProviderInstanceEnvironment: () => Effect.succeed({ env: {}, unset }),
        });

        yield* manager.open(openInput({ providerInstanceId }));
        unset = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY"];
        yield* manager.open(openInput({ providerInstanceId }));

        expect(ptyAdapter.processes[0]?.killed).toBe(false);
        expect(ptyAdapter.spawnInputs).toHaveLength(1);
      }),
  );

  it.effect("preserves Windows Path casing when appending managed ACP binaries", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cacheDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-terminal-acp-path-",
      });
      const installBin = path.join(
        cacheDir,
        "tools",
        "example-agent",
        "1.2.3",
        "windows-x86_64",
        "bin",
      );
      yield* fileSystem.makeDirectory(installBin, { recursive: true });
      yield* fileSystem.makeDirectory(path.join(cacheDir, "acp-registry"), { recursive: true });
      yield* fileSystem.writeFileString(
        path.join(cacheDir, "acp-registry", "registry.json"),
        encodeUnknownJson({
          version: "1.0.0",
          agents: [
            {
              id: "example-agent",
              name: "Example Agent",
              version: "1.2.3",
              description: "ACP Registry test agent",
              distribution: {
                binary: {
                  "windows-x86_64": {
                    archive: "https://registry.test/example-agent.zip",
                    cmd: "bin/example-agent.exe",
                  },
                },
              },
            },
          ],
        }),
      );
      const { manager, ptyAdapter } = yield* createManager(5, {
        managedBinaryCacheDir: cacheDir,
        managedBinaryToolsDir: path.join(cacheDir, "tools"),
        env: {
          ComSpec: "C:\\Windows\\System32\\cmd.exe",
          Path: "C:\\Windows\\System32",
          SystemRoot: "C:\\Windows",
        },
      }).pipe(
        Effect.provide(
          Layer.merge(
            layerWithHostPlatform("win32"),
            Layer.succeed(HostProcess.Architecture, "x64"),
          ),
        ),
      );

      yield* manager.open(openInput());

      const spawnEnv = ptyAdapter.spawnInputs[0]?.env;
      expect(spawnEnv?.PATH).toBeUndefined();
      expect(spawnEnv?.Path).toBe(`C:\\Windows\\System32;${installBin}`);
    }),
  );

  it.effect("opens pages in T3's browser unless BROWSER is already set", () =>
    Effect.gen(function* () {
      const browserCommand = "/home/me/.t3/userdata/bin/t3-browser";
      const parentEnv = { BROWSER: "firefox" };
      for (const [env, terminalEnv, providerUnset, expected] of [
        [{}, undefined, undefined, browserCommand],
        [parentEnv, undefined, undefined, "firefox"],
        [{}, { BROWSER: "" }, undefined, ""],
        [parentEnv, undefined, ["BROWSER"], undefined],
      ] as const) {
        const { manager, ptyAdapter } = yield* createManager(5, {
          env,
          browserCommand,
          ...(providerUnset === undefined
            ? {}
            : {
                resolveProviderInstanceEnvironment: () =>
                  Effect.succeed({ env: {}, unset: providerUnset }),
              }),
        }).pipe(Effect.provide(layerWithHostPlatform("linux")));
        yield* manager.open(
          openInput({
            ...(terminalEnv === undefined ? {} : { env: terminalEnv }),
            ...(providerUnset === undefined
              ? {}
              : { providerInstanceId: ProviderInstanceId.make("codex_work") }),
          }),
        );
        expect
          .soft(
            ptyAdapter.spawnInputs[0]!.env.BROWSER,
            JSON.stringify({ env, terminalEnv, providerUnset }),
          )
          .toBe(expected);
      }
    }),
  );

  it.effect("binds action terminals to the server settings path over shell overrides", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5, {
        env: {
          T3CODE_LOCAL_CI_SETTINGS_PATH: "/inherited/settings.json",
          T3CODE_PR_WATCH_SETTINGS_PATH: "/inherited/watch-settings.json",
        },
        localCiSettingsPath: "/server/custom-state/settings.json",
      });
      yield* manager.open(
        openInput({
          env: {
            T3CODE_LOCAL_CI_SETTINGS_PATH: "/client/settings.json",
            T3CODE_PR_WATCH_SETTINGS_PATH: "/client/watch-settings.json",
          },
        }),
      );
      expect(ptyAdapter.spawnInputs[0]?.env.T3CODE_LOCAL_CI_SETTINGS_PATH).toBe(
        "/server/custom-state/settings.json",
      );
      expect(ptyAdapter.spawnInputs[0]?.env.T3CODE_PR_WATCH_SETTINGS_PATH).toBe(
        "/server/custom-state/settings.json",
      );
    }),
  );

  it.effect("filters app runtime env variables from terminal sessions", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5, {
        env: {
          PORT: "5173",
          T3CODE_PORT: "3773",
          T3CODE_THREAD_ID: "server-thread",
          VITE_DEV_SERVER_URL: "http://localhost:5173",
          TEST_TERMINAL_KEEP: "keep-me",
          TMUX: "/tmp/tmux-1000/default,1234,0",
          TMUX_PANE: "%3",
          ZELLIJ_SESSION_NAME: "work",
          ZELLIJ_CONFIG_DIR: "/home/user/.config/zellij",
        },
      });
      yield* manager.open(openInput());
      yield* manager.open(
        openInput({
          terminalId: "explicit",
          env: { TMUX_PANE: "%9", T3CODE_THREAD_ID: "client-thread" },
        }),
      );
      const spawnInput = ptyAdapter.spawnInputs[0];
      expect(spawnInput).toBeDefined();
      if (!spawnInput) return;

      expect(spawnInput.env.PORT).toBeUndefined();
      expect(spawnInput.env.T3CODE_PORT).toBeUndefined();
      expect(spawnInput.env.T3CODE_THREAD_ID).toBe("thread-1");
      expect(ptyAdapter.spawnInputs[1]?.env.T3CODE_THREAD_ID).toBe("thread-1");
      expect(spawnInput.env.VITE_DEV_SERVER_URL).toBeUndefined();
      expect(spawnInput.env.TEST_TERMINAL_KEEP).toBe("keep-me");
      expect(spawnInput.env.TMUX).toBeUndefined();
      expect(spawnInput.env.TMUX_PANE).toBeUndefined();
      expect(spawnInput.env.ZELLIJ_SESSION_NAME).toBeUndefined();
      expect(spawnInput.env.ZELLIJ_CONFIG_DIR).toBe("/home/user/.config/zellij");
      expect(ptyAdapter.spawnInputs[1]?.env.TMUX_PANE).toBe("%9");
    }),
  );

  it.effect("gives terminal shells a UTF-8 character locale when the server has none", () =>
    Effect.gen(function* () {
      // launchd and systemd start the background service with no LANG or LC_*.
      const { manager, ptyAdapter } = yield* createManager(5, {
        env: { PATH: "/usr/bin:/bin", TEST_TERMINAL_KEEP: "keep-me" },
      });
      yield* manager.open(openInput());
      const env = ptyAdapter.spawnInputs[0]?.env;
      expect(env).toBeDefined();
      if (!env) return;

      const characterLocale = env.LC_ALL || env.LC_CTYPE || env.LANG;
      expect(characterLocale).toMatch(/UTF-?8/i);
    }).pipe(Effect.provide(layerWithHostPlatform("darwin"))),
  );

  it.effect("strips AppImage runtime env from terminal sessions", () =>
    Effect.gen(function* () {
      const appDir = "/tmp/.mount_T3Codeabc123";
      const { manager, ptyAdapter } = yield* createManager(5, {
        env: {
          APPIMAGE: "/home/user/T3-Code.AppImage",
          APPDIR: appDir,
          ARGV0: "/home/user/T3-Code.AppImage",
          OWD: "/home/user/project",
          PATH: `${appDir}/usr/bin:${appDir}:/usr/local/bin:/usr/bin:/bin`,
          LD_LIBRARY_PATH: `${appDir}/usr/lib:/home/user/.local/lib`,
          XDG_DATA_DIRS: `${appDir}/usr/share:/usr/local/share:/usr/share`,
          GSETTINGS_SCHEMA_DIR: `${appDir}/usr/share/glib-2.0/schemas`,
          TEST_TERMINAL_KEEP: "keep-me",
        },
      });
      yield* manager.open(openInput());
      const spawnInput = ptyAdapter.spawnInputs[0];
      expect(spawnInput).toBeDefined();
      if (!spawnInput) return;

      expect(spawnInput.env.APPIMAGE).toBeUndefined();
      expect(spawnInput.env.APPDIR).toBeUndefined();
      expect(spawnInput.env.ARGV0).toBeUndefined();
      expect(spawnInput.env.OWD).toBeUndefined();
      expect(spawnInput.env.PATH).toBe("/usr/local/bin:/usr/bin:/bin");
      expect(spawnInput.env.LD_LIBRARY_PATH).toBe("/home/user/.local/lib");
      expect(spawnInput.env.XDG_DATA_DIRS).toBe("/usr/local/share:/usr/share");
      expect(spawnInput.env.GSETTINGS_SCHEMA_DIR).toBeUndefined();
      expect(spawnInput.env.TEST_TERMINAL_KEEP).toBe("keep-me");
    }),
  );
});

terminalManagerTests("TerminalManager provider environment", (it) => {
  it.effect("resolves a provider instance environment before spawning", () =>
    Effect.gen(function* () {
      const providerInstanceId = ProviderInstanceId.make("codex_work");
      const { manager, ptyAdapter } = yield* createManager(5, {
        env: { T3CODE_SECRET: "server-only" },
        resolveProviderInstanceEnvironment: (requestedId, env) =>
          Effect.succeed({
            env: {
              ...env,
              PROVIDER_SECRET: requestedId === providerInstanceId ? "secret-value" : "wrong",
              CODEX_HOME: "/accounts/codex-work",
            },
            unset: [],
          }),
      });

      const snapshot = yield* manager.open(
        openInput({ providerInstanceId, env: { CLIENT_FLAG: "1" } }),
      );

      expect(ptyAdapter.spawnInputs[0]?.env.PROVIDER_SECRET).toBe("secret-value");
      expect(ptyAdapter.spawnInputs[0]?.env.CODEX_HOME).toBe("/accounts/codex-work");
      expect(ptyAdapter.spawnInputs[0]?.env.CLIENT_FLAG).toBe("1");
      expect(ptyAdapter.spawnInputs[0]?.env.T3CODE_SECRET).toBeUndefined();
      expect(snapshot).not.toHaveProperty("env");
      expect(snapshot).not.toHaveProperty("providerInstanceId");
    }),
  );

  it.effect("fails closed when a provider instance is missing", () =>
    Effect.gen(function* () {
      const providerInstanceId = ProviderInstanceId.make("deleted_instance");
      const { manager, ptyAdapter } = yield* createManager(5, {
        resolveProviderInstanceEnvironment: (requestedId) =>
          Effect.fail(
            new TerminalProviderInstanceNotFoundError({
              providerInstanceId: ProviderInstanceId.make(requestedId),
            }),
          ),
      });

      const error = yield* manager.open(openInput({ providerInstanceId })).pipe(Effect.flip);

      assert.deepStrictEqual(
        error,
        new TerminalProviderInstanceNotFoundError({ providerInstanceId }),
      );
      expect(ptyAdapter.spawnInputs).toHaveLength(0);
    }),
  );

  it.effect.each([
    {
      name: "Codex home",
      driver: "codex",
      variable: "CODEX_HOME",
      config: { homePath: "/configured/codex" },
      expectedHome: "/configured/codex",
    },
    {
      name: "Codex shadow home",
      driver: "codex",
      variable: "CODEX_HOME",
      config: { homePath: "/configured/codex", shadowHomePath: "/configured/codex-shadow" },
      expectedHome: "/configured/codex-shadow",
    },
    {
      name: "Claude home",
      driver: "claudeAgent",
      variable: "CLAUDE_CONFIG_DIR",
      config: { homePath: "/configured/claude" },
      expectedHome: "/configured/claude",
    },
  ])("prefers $name over the instance environment", ({ driver, variable, config, expectedHome }) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const serverSettings = yield* ServerSettings.ServerSettingsService;
      const environment = yield* TerminalManager.resolveProviderInstanceTerminalEnvironment({
        deriveProviderInstanceConfigMap,
        serverSettings,
        path,
        rawProviderInstanceId: "configured_home",
        env: undefined,
      });

      expect(environment.env[variable]).toBe(path.resolve(expectedHome));
    }).pipe(
      Effect.provide(
        ServerSettings.layerTest({
          providerInstances: {
            [ProviderInstanceId.make("configured_home")]: {
              driver: ProviderDriverKind.make(driver),
              environment: [{ name: variable, value: "~/.environment-account", sensitive: false }],
              config,
            },
          },
        }),
      ),
    ),
  );

  it.effect.each([
    { name: "keeps an inherited SQLite home", host: { CODEX_SQLITE_HOME: "/db" }, expected: "/db" },
    { name: "points a shadow home at the shared databases", host: {}, expected: "shared" },
  ])("$name in a Codex shadow terminal", ({ host, expected }) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const serverSettings = yield* ServerSettings.ServerSettingsService;
      const { manager, ptyAdapter } = yield* createManager(5, {
        env: host,
        resolveProviderInstanceEnvironment: (rawProviderInstanceId, env) =>
          TerminalManager.resolveProviderInstanceTerminalEnvironment({
            deriveProviderInstanceConfigMap,
            serverSettings,
            path,
            rawProviderInstanceId,
            env,
          }).pipe(Effect.provideService(HostProcess.Environment, host)),
      });

      yield* manager.open(
        openInput({ providerInstanceId: ProviderInstanceId.make("codex_shadow") }),
      );

      const env = ptyAdapter.spawnInputs[0]?.env;
      expect(env?.CODEX_HOME).toBe(path.resolve("/shadow"));
      expect(env?.CODEX_SQLITE_HOME).toBe(
        expected === "shared" ? path.resolve("/shared") : expected,
      );
    }).pipe(
      Effect.provide(
        ServerSettings.layerTest({
          providerInstances: {
            [ProviderInstanceId.make("codex_shadow")]: {
              driver: ProviderDriverKind.make("codex"),
              config: { homePath: "/shared", shadowHomePath: "/shadow" },
            },
          },
        }),
      ),
    ),
  );

  it.effect("passes an inherited relative CODEX_HOME through to a direct Codex terminal", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const serverSettings = yield* ServerSettings.ServerSettingsService;
      const host = { CODEX_HOME: "./.codex" };
      const { manager, ptyAdapter } = yield* createManager(5, {
        env: host,
        resolveProviderInstanceEnvironment: (rawProviderInstanceId, env) =>
          TerminalManager.resolveProviderInstanceTerminalEnvironment({
            deriveProviderInstanceConfigMap,
            serverSettings,
            path,
            rawProviderInstanceId,
            env,
          }).pipe(Effect.provideService(HostProcess.Environment, host)),
      });

      yield* manager.open(
        openInput({ providerInstanceId: ProviderInstanceId.make("codex_direct") }),
      );

      expect(ptyAdapter.spawnInputs[0]?.env.CODEX_HOME).toBe("./.codex");
      expect(ptyAdapter.spawnInputs[0]?.env).not.toHaveProperty("CODEX_SQLITE_HOME");
    }).pipe(
      Effect.provide(
        ServerSettings.layerTest({
          providerInstances: {
            [ProviderInstanceId.make("codex_direct")]: {
              driver: ProviderDriverKind.make("codex"),
              config: {},
            },
          },
        }),
      ),
    ),
  );
});
