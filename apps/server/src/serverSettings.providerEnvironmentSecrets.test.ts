import {
  ProviderDriverKind,
  type ProviderInstanceEnvironment,
  ProviderInstanceId,
  SecretProviderId,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as ServerConfig from "./config.ts";
import * as ServerSettingsModule from "./serverSettings.ts";
import * as ManagedPolicy from "./policy/ManagedPolicy.ts";
import {
  serverSettingsTestServices,
  layerServerSettings,
  layerServerSettingsWithSecrets,
  withSettingsDependencies,
} from "./serverSettings.testkit.ts";

it.layer(serverSettingsTestServices)("server settings", (it) => {
  it.effect("keeps the inline value on disk when secret migration fails", () => {
    const cause = new ServerSecretStore.SecretStorePersistError({
      resource: "provider environment secret",
      cause: new Error("Secret storage unavailable"),
    });
    const layerSecret = Layer.effect(
      ServerSecretStore.ServerSecretStore,
      Effect.map(ServerSecretStore.ServerSecretStore, (store) => ({
        ...store,
        set: () => Effect.fail(cause),
      })),
    ).pipe(Layer.provide(ServerSecretStore.layer));
    const layerSettings = withSettingsDependencies(
      ServerSettingsModule.layer.pipe(Layer.provide(layerSecret)),
      { prefix: "t3code-inline-secret-failure-test-" },
    );
    return Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("codex_personal");
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const original =
        '{"providerInstances":{"codex_personal":{"driver":"codex","environment":[{"name":"API_TOKEN","value":"inline-test-token","sensitive":true}],"config":{}}}}';
      yield* fs.writeFileString(config.settingsPath, original);
      const error = yield* Effect.flip(
        service.updateSettings({
          providerInstances: {
            [instanceId]: {
              driver: ProviderDriverKind.make("codex"),
              environment: [{ name: "API_TOKEN", value: "", sensitive: true, valueRedacted: true }],
              config: {},
            },
          },
        }),
      );
      assert.equal(error.operation, "write-secret");
      assert.strictEqual(error.cause, cause);
      assert.equal(yield* fs.readFileString(config.settingsPath), original);
      const settings = yield* service.getSettings;
      assert.equal(
        settings.providerInstances[instanceId]?.environment?.[0]?.value,
        "inline-test-token",
      );
    }).pipe(Effect.provide(layerSettings));
  });

  it.effect.each(
    [
      {
        label: "preserves an inline secret on a redacted settings save",
        variable: { name: "API_TOKEN", value: "", sensitive: true, valueRedacted: true },
        expected: "inline-test-token",
      },
      {
        label: "preserves the effective last inline secret when names are duplicated",
        variable: { name: "API_TOKEN", value: "", sensitive: true, valueRedacted: true },
        expected: "last-inline-test-token",
        duplicate: true,
      },
      {
        label: "replaces an inline secret with an explicit value",
        variable: { name: "API_TOKEN", value: "replacement-test-token", sensitive: true },
        expected: "replacement-test-token",
      },
      {
        label: "clears an inline secret with an explicit empty value",
        variable: { name: "API_TOKEN", value: "", sensitive: true },
        expected: "",
      },
    ].map((testCase) => [testCase.label, testCase] as const),
  )("%s", ([, { variable, expected, duplicate }]) =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("codex_personal");
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      yield* fileSystem.writeFileString(
        serverConfig.settingsPath,
        duplicate
          ? '{"providerInstances":{"codex_personal":{"driver":"codex","environment":[{"name":"API_TOKEN","value":"inline-test-token","sensitive":true},{"name":"API_TOKEN","value":"last-inline-test-token","sensitive":true}],"config":{}}}}'
          : '{"providerInstances":{"codex_personal":{"driver":"codex","environment":[{"name":"API_TOKEN","value":"inline-test-token","sensitive":true}],"config":{}}}}',
      );
      const initial = yield* serverSettings.getSettings;
      assert.equal(
        initial.providerInstances[instanceId]?.environment?.[0]?.value,
        "inline-test-token",
      );

      const next = yield* serverSettings.updateSettings({
        providerInstances: {
          [instanceId]: {
            driver: ProviderDriverKind.make("codex"),
            displayName: "Renamed provider",
            environment: duplicate ? [variable, variable] : [variable],
            config: {},
          },
        },
      });
      assert.equal(next.providerInstances[instanceId]?.environment?.[0]?.value, expected);
      const raw = yield* fileSystem.readFileString(serverConfig.settingsPath);
      assert.notInclude(raw, "inline-test-token");
      assert.notInclude(raw, "replacement-test-token");

      const reloaded = yield* Effect.gen(function* () {
        const fresh = yield* ServerSettingsModule.ServerSettingsService;
        return yield* fresh.getSettings;
      }).pipe(
        Effect.provide(
          Layer.fresh(ServerSettingsModule.layer).pipe(
            Layer.provide(Layer.merge(ServerSecretStore.layer, ManagedPolicy.layerTest())),
          ),
        ),
      );
      assert.equal(reloaded.providerInstances[instanceId]?.environment?.[0]?.value, expected);
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect.each(
    [
      { label: "redacted then empty sensitive", duplicate: { value: "", sensitive: true } },
      {
        label: "empty sensitive then redacted",
        duplicate: { value: "", sensitive: true },
        redactedLast: true,
      },
      { label: "redacted then plain", duplicate: { value: "plain-foo", sensitive: false } },
      {
        label: "plain then redacted",
        duplicate: { value: "plain-foo", sensitive: false },
        redactedLast: true,
      },
      {
        label: "secret reference then redacted",
        duplicate: {
          value: { provider: SecretProviderId.make("personal"), reference: "op://Private/FOO" },
          sensitive: true,
        },
        redactedLast: true,
      },
      {
        label: "inline seed, redacted then empty sensitive",
        duplicate: { value: "", sensitive: true },
        inline: '[{"name":"FOO","value":"stored-foo","sensitive":true}]',
      },
      {
        label: "inline seed with an empty duplicate, redacted then empty sensitive",
        duplicate: { value: "", sensitive: true },
        inline:
          '[{"name":"FOO","value":"stored-foo","sensitive":true},{"name":"FOO","value":"","sensitive":true}]',
      },
      {
        label: "inline seed with an empty duplicate, new value then redacted",
        duplicate: { value: "new-foo", sensitive: true },
        redactedLast: true,
        inline:
          '[{"name":"FOO","value":"stored-foo","sensitive":true},{"name":"FOO","value":"","sensitive":true}]',
        expected: "new-foo",
      },
    ].map((testCase) => [testCase.label, testCase] as const),
  )(
    "keeps a stored secret a redacted row still claims when a duplicate name is saved (%s)",
    ([, { duplicate, redactedLast, inline, expected = "stored-foo" }]) =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const instanceId = ProviderInstanceId.make("codex_personal");
        const save = (environment: ProviderInstanceEnvironment) =>
          service.updateSettings({
            providerInstances: {
              [instanceId]: { driver: ProviderDriverKind.make("codex"), environment, config: {} },
            },
          });
        if (inline) {
          const config = yield* ServerConfig.ServerConfig;
          const fs = yield* FileSystem.FileSystem;
          yield* fs.writeFileString(
            config.settingsPath,
            `{"providerInstances":{"codex_personal":{"driver":"codex","environment":${inline},"config":{}}}}`,
          );
          yield* service.getSettings;
        } else {
          yield* save([{ name: "FOO", value: "stored-foo", sensitive: true }]);
        }
        const redacted = { name: "FOO", value: "", sensitive: true, valueRedacted: true };
        const copy = { name: "FOO", ...duplicate };
        yield* save(redactedLast ? [copy, redacted] : [redacted, copy]);

        const reloaded = yield* Effect.gen(function* () {
          const fresh = yield* ServerSettingsModule.ServerSettingsService;
          return yield* fresh.getSettings;
        }).pipe(
          Effect.provide(
            Layer.fresh(ServerSettingsModule.layer).pipe(
              Layer.provide(Layer.merge(ServerSecretStore.layer, ManagedPolicy.layerTest())),
            ),
          ),
        );
        assert.equal(
          reloaded.providerInstances[instanceId]?.environment?.[redactedLast ? 1 : 0]?.value,
          expected,
        );
      }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("removes a kept secret once every row with its name is deleted", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const store = yield* ServerSecretStore.ServerSecretStore;
      const instanceId = ProviderInstanceId.make("codex_personal");
      const save = (environment: ProviderInstanceEnvironment) =>
        service.updateSettings({
          providerInstances: {
            [instanceId]: { driver: ProviderDriverKind.make("codex"), environment, config: {} },
          },
        });
      yield* save([{ name: "FOO", value: "stored-foo", sensitive: true }]);
      yield* save([
        { name: "FOO", value: "", sensitive: true, valueRedacted: true },
        { name: "FOO", value: "plain-foo", sensitive: false },
      ]);
      const secretName = "provider-env-Y29kZXhfcGVyc29uYWw-Rk9P";
      assert.isTrue(Option.isSome(yield* store.get(secretName)));
      yield* save([]);
      assert.isTrue(Option.isNone(yield* store.get(secretName)));
    }).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );

  it.effect.each([true, false])(
    "preserves duplicate secret operation order (sensitive last: %s)",
    (sensitiveLast) =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const instanceId = ProviderInstanceId.make("codex_duplicate");
        const secret = { name: "API_TOKEN", value: "secret-last", sensitive: true };
        const plain = { name: "API_TOKEN", value: "plain-last", sensitive: false };
        const next = yield* service.updateSettings({
          providerInstances: {
            [instanceId]: {
              driver: ProviderDriverKind.make("codex"),
              environment: sensitiveLast ? [plain, secret] : [secret, plain],
              config: {},
            },
          },
        });
        assert.equal(
          next.providerInstances[instanceId]?.environment?.at(-1)?.value,
          sensitiveLast ? "secret-last" : "plain-last",
        );
        assert.equal(
          next.providerInstances[instanceId]?.environment?.find((v) => v.sensitive)?.value,
          sensitiveLast ? "secret-last" : "",
        );
      }).pipe(Effect.provide(layerServerSettings())),
  );
});
