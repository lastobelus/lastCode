import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as ServerConfig from "./config.ts";
import * as ServerSettingsModule from "./serverSettings.ts";
import {
  serverSettingsTestServices,
  layerServerSettingsWithSecrets,
} from "./serverSettings.testkit.ts";

it.layer(serverSettingsTestServices)("server settings", (it) => {
  it.effect("moves an MCP secret when its server or variable is renamed", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      yield* serverSettings.updateSettings({
        mcpServers: {
          supabase: {
            enabled: true,
            transport: {
              type: "stdio",
              command: "npx",
              args: [],
              env: [{ name: "SUPABASE_TOKEN", value: "token", sensitive: true }],
            },
          },
        },
      });

      // The client renames both and sends the secret back redacted.
      const renamed = yield* serverSettings.updateSettings({
        mcpServers: {
          supabase: null,
          db: {
            enabled: true,
            transport: {
              type: "stdio",
              command: "npx",
              args: [],
              env: [
                {
                  name: "SUPABASE_ACCESS_TOKEN",
                  value: "",
                  sensitive: true,
                  valueRedacted: true,
                  storedAs: { server: "supabase", variable: "SUPABASE_TOKEN" },
                },
              ],
            },
          },
        },
      });

      const db = renamed.mcpServers.db?.transport;
      assert.equal(db?.type === "stdio" ? db.env[0]?.value : undefined, "token");
      // Only the new name holds it, and storedAs is not saved.
      const secretName = (server: string, variable: string) =>
        `mcp-env-${Buffer.from(server).toString("base64url")}-env-${Buffer.from(variable).toString("base64url")}`;
      assert.isTrue(Option.isNone(yield* secrets.get(secretName("supabase", "SUPABASE_TOKEN"))));
      assert.isTrue(Option.isSome(yield* secrets.get(secretName("db", "SUPABASE_ACCESS_TOKEN"))));
      const forClient = ServerSettingsModule.redactServerSettingsForClient(renamed, {
        secretReferences: true,
      });
      const echoed = forClient.mcpServers.db?.transport;
      assert.notProperty(echoed?.type === "stdio" ? echoed.env[0] : {}, "storedAs");
    }).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );

  it.effect("keeps both MCP secrets when two variables swap names", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const server = (
        env: ReadonlyArray<{
          name: string;
          value: string;
          sensitive: boolean;
          valueRedacted?: boolean;
          storedAs?: { server: string; variable: string };
        }>,
      ) => ({
        enabled: true,
        transport: { type: "stdio" as const, command: "npx", args: [], env },
      });
      yield* serverSettings.updateSettings({
        mcpServers: {
          db: server([
            { name: "A", value: "value-a", sensitive: true },
            { name: "B", value: "value-b", sensitive: true },
          ]),
        },
      });

      const swapped = yield* serverSettings.updateSettings({
        mcpServers: {
          db: server([
            {
              name: "A",
              value: "",
              sensitive: true,
              valueRedacted: true,
              storedAs: { server: "db", variable: "B" },
            },
            {
              name: "B",
              value: "",
              sensitive: true,
              valueRedacted: true,
              storedAs: { server: "db", variable: "A" },
            },
          ]),
        },
      });

      const env = swapped.mcpServers.db?.transport;
      assert.deepEqual(
        env?.type === "stdio" ? env.env.map((variable) => [variable.name, variable.value]) : [],
        [
          ["A", "value-b"],
          ["B", "value-a"],
        ],
      );
    }).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );

  it.effect("shows a hand-renamed MCP server's secret as missing in settings.json", () =>
    Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      // Its secret was stored under the old name, `tracker`.
      yield* fileSystem.writeFileString(
        serverConfig.settingsPath,
        JSON.stringify({
          mcpServers: {
            "tracker-2": {
              transport: {
                type: "stdio",
                command: "tracker-mcp",
                env: [{ name: "TOKEN", value: "", sensitive: true, valueRedacted: true }],
              },
            },
          },
        }),
      );

      yield* serverSettings.getSettings;

      const persisted = JSON.parse(yield* fileSystem.readFileString(serverConfig.settingsPath));
      assert.deepEqual(persisted.mcpServers["tracker-2"].transport.env, [
        { name: "TOKEN", value: "", sensitive: true },
      ]);
    }).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );

  it.effect("drops a replaced MCP server's secret when the renamed one has none stored", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      const server = (variable: {
        name: string;
        value: string;
        sensitive: boolean;
        valueRedacted?: boolean;
        storedAs?: { server: string; variable: string };
      }) => ({
        enabled: true,
        transport: { type: "stdio" as const, command: "npx", args: [], env: [variable] },
      });
      yield* serverSettings.updateSettings({
        mcpServers: {
          db: server({ name: "TOKEN", value: "db-token", sensitive: true }),
          staging: server({ name: "TOKEN", value: "staging-token", sensitive: true }),
        },
      });
      const encode = (value: string) => Buffer.from(value).toString("base64url");
      yield* secrets.remove(`mcp-env-${encode("staging")}-env-${encode("TOKEN")}`);

      // staging is renamed to db, replacing it.
      const saved = yield* serverSettings.updateSettings({
        mcpServers: {
          staging: null,
          db: server({
            name: "TOKEN",
            value: "",
            sensitive: true,
            valueRedacted: true,
            storedAs: { server: "staging", variable: "TOKEN" },
          }),
        },
      });

      const db = saved.mcpServers.db?.transport;
      assert.equal(db?.type === "stdio" ? db.env[0]?.value : undefined, "");
    }).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );
});
