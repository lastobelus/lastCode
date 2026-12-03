import { ServerSettings } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as ServerSettingsModule from "./serverSettings.ts";
import {
  serverSettingsTestServices,
  layerServerSettingsWithSecrets,
  withSettingsDependencies,
} from "./serverSettings.testkit.ts";

it.layer(serverSettingsTestServices)("server settings", (it) => {
  it.effect("never pairs a settings read with the token of a save it overlapped", () => {
    // Set once a save stores "new-token": its next secret read waits until released.
    let paused:
      | { readonly entered: Deferred.Deferred<void>; readonly release: Deferred.Deferred<void> }
      | undefined;
    let pauseNextGet: typeof paused;
    const layerSecret = Layer.effect(
      ServerSecretStore.ServerSecretStore,
      Effect.map(ServerSecretStore.ServerSecretStore, (store) => ({
        ...store,
        set: (name: string, value: Uint8Array) =>
          store.set(name, value).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                if (new TextDecoder().decode(value) === "new-token") pauseNextGet = paused;
              }),
            ),
          ),
        get: (name: string) =>
          Effect.suspend(() => {
            const held = pauseNextGet;
            pauseNextGet = undefined;
            return held === undefined
              ? store.get(name)
              : Deferred.succeed(held.entered, undefined).pipe(
                  Effect.andThen(Deferred.await(held.release)),
                  Effect.andThen(store.get(name)),
                );
          }),
      })),
    ).pipe(Layer.provide(ServerSecretStore.layer));
    const layerSettings = withSettingsDependencies(
      ServerSettingsModule.layer.pipe(Layer.provide(layerSecret)),
      { prefix: "t3code-settings-secret-race-test-" },
    );
    const linear = (url: string, token: string) => ({
      mcpServers: {
        linear: {
          enabled: true,
          transport: {
            type: "http" as const,
            url,
            headers: [{ name: "Authorization", value: token, sensitive: true }],
          },
        },
      },
    });
    const endpoint = (settings: ServerSettings) => {
      const transport = settings.mcpServers.linear?.transport;
      return transport?.type === "http" ? `${transport.url} ${transport.headers[0]?.value}` : "";
    };
    return Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      yield* serverSettings.updateSettings(linear("https://old.example/mcp", "old-token"));
      paused = { entered: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() };

      // The save stops after storing the new token, before it updates the settings.
      const save = yield* serverSettings
        .updateSettings(linear("https://new.example/mcp", "new-token"))
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(paused.entered);
      const read = endpoint(yield* serverSettings.getSettings);
      yield* Deferred.succeed(paused.release, undefined);
      yield* Fiber.join(save);

      assert.equal(read, "https://old.example/mcp old-token");
      assert.equal(
        endpoint(yield* serverSettings.getSettings),
        "https://new.example/mcp new-token",
      );
    }).pipe(Effect.provide(layerSettings));
  });

  it.effect("sends each change with the token saved alongside it", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
        const changes = yield* serverSettings.subscribeChanges;
        const save = (url: string, token: string) =>
          serverSettings.updateSettings({
            mcpServers: {
              linear: {
                enabled: true,
                transport: {
                  type: "http",
                  url,
                  headers: [{ name: "Authorization", value: token, sensitive: true }],
                },
              },
            },
          });

        // Both saves land before the first change is read.
        yield* save("https://old.example/mcp", "old-token");
        yield* save("https://new.example/mcp", "new-token");

        const received = yield* changes.pipe(Stream.take(2), Stream.runCollect);
        assert.deepEqual(
          Array.from(received, (settings) => {
            const transport = settings.mcpServers.linear?.transport;
            return transport?.type === "http" ? [transport.url, transport.headers[0]?.value] : [];
          }),
          [
            ["https://old.example/mcp", "old-token"],
            ["https://new.example/mcp", "new-token"],
          ],
        );
      }),
    ).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );
});
