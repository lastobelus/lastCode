import {
  type ManagedPolicyDocument,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  SecretProviderId,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as ServerConfig from "./config.ts";
import * as SqlitePersistence from "./persistence/Sqlite.ts";
import * as ServerSettingsModule from "./serverSettings.ts";
import * as ManagedPolicy from "./policy/ManagedPolicy.ts";
import {
  serverSettingsTestServices,
  layerServerSettings,
  decodeServerSettingsPatch,
} from "./serverSettings.testkit.ts";

it.layer(serverSettingsTestServices)("server settings under a managed policy", (it) => {
  it.effect("lowers default runtime modes above the ceiling without rewriting them", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const raised = ProjectId.make("project-raised");
      const supervised = ProjectId.make("project-supervised");
      yield* fs.writeFileString(
        config.settingsPath,
        JSON.stringify({
          defaultRuntimeMode: "auto",
          projectSettingsOverrides: {
            [raised]: { defaultRuntimeMode: "full-access" },
            [supervised]: { defaultRuntimeMode: "approval-required" },
          },
        }),
      );

      const settings = yield* service.getSettings;
      assert.equal(settings.defaultRuntimeMode, "auto-accept-edits");
      assert.equal(
        settings.projectSettingsOverrides[raised]?.defaultRuntimeMode,
        "auto-accept-edits",
      );
      assert.equal(
        settings.projectSettingsOverrides[supervised]?.defaultRuntimeMode,
        "approval-required",
      );

      yield* service.updateSettings({ defaultAutoPull: true });
      const stored = JSON.parse(yield* fs.readFileString(config.settingsPath));
      assert.equal(stored.defaultRuntimeMode, "auto");
      assert.equal(stored.projectSettingsOverrides[raised].defaultRuntimeMode, "full-access");
    }).pipe(
      Effect.provide(
        layerServerSettings({
          schemaVersion: 1,
          organization: "Example Corp",
          limits: { maxRuntimeMode: "auto-accept-edits" },
        }),
      ),
    ),
  );
});

const claude = ProviderDriverKind.make("claudeAgent");
const acpRegistry = ProviderDriverKind.make("acpRegistry");
const policy: ManagedPolicyDocument = {
  schemaVersion: 1,
  organization: "Example Corp",
  limits: {
    maxRuntimeMode: "auto-accept-edits",
    providers: {
      instances: {
        [claude]: {
          locked: false,
          environment: [{ name: "CLAUDE_CODE_USE_BEDROCK", value: "1" }],
          binaryPath: "/opt/claude/bin/claude",
        },
      },
    },
  },
};

const withPolicy = <A, E>(
  document: ManagedPolicyDocument | undefined,
  use: (service: ServerSettingsModule.ServerSettingsService["Service"]) => Effect.Effect<A, E>,
) =>
  ServerSettingsModule.ServerSettingsService.pipe(
    Effect.flatMap(use),
    Effect.provide(
      ServerSettingsModule.layer.pipe(Layer.provide(ManagedPolicy.layerTest(document))),
    ),
  );

it.layer(serverSettingsTestServices)("server settings under a runtime mode ceiling", (it) => {
  it.effect("keeps the secret of a variable it hides when the instance is saved", () => {
    const shared = ServerSecretStore.layer.pipe(
      Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
      Layer.provideMerge(
        Layer.fresh(ServerConfig.layerTest(process.cwd(), { prefix: "t3code-hidden-secret-" })),
      ),
    );
    const claudeId = ProviderInstanceId.make("claudeAgent");
    const token = { name: "ANTHROPIC_API_KEY", value: "sk-kept", sensitive: true };
    return Effect.gen(function* () {
      yield* withPolicy(undefined, (service) =>
        service.updateProviderInstance({
          operation: "upsert",
          instanceId: claudeId,
          instance: { driver: claude, environment: [token] },
        }),
      );
      // The ceiling shows only pinned variables, so the client saves without the token.
      yield* withPolicy(policy, (service) =>
        service.getSettings.pipe(
          Effect.flatMap((settings) =>
            service.updateProviderInstance({
              operation: "upsert",
              instanceId: claudeId,
              instance: {
                ...settings.providerInstances[claudeId]!,
                displayName: "Claude (work)",
              },
            }),
          ),
        ),
      );
      const restored = yield* withPolicy(undefined, (service) => service.getSettings);
      assert.equal(restored.providerInstances[claudeId]?.environment?.[0]?.value, token.value);

      // Removing a secret provider still clears a hidden variable that read from it.
      const reference = {
        provider: SecretProviderId.make("personal"),
        reference: "op://Private/Anthropic/key",
      };
      yield* withPolicy(undefined, (service) =>
        decodeServerSettingsPatch({
          secretProviders: {
            personal: { kind: "one_password", label: "Personal", config: { account: "my" } },
          },
        }).pipe(
          Effect.flatMap(service.updateSettings),
          Effect.andThen(
            service.updateProviderInstance({
              operation: "upsert",
              instanceId: claudeId,
              instance: {
                driver: claude,
                environment: [{ name: token.name, value: reference, sensitive: true }],
              },
            }),
          ),
        ),
      );
      yield* withPolicy(policy, (service) =>
        service.updateSettings({ secretProviders: { [reference.provider]: null } }),
      );
      const cleared = yield* withPolicy(undefined, (service) => service.getSettings);
      assert.notInclude(JSON.stringify(cleared), "op://Private");
    }).pipe(Effect.provide(shared));
  });

  it.effect("ignores stored launch configuration and refuses new values", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const claudeId = ProviderInstanceId.make("claudeAgent");
      const registryId = ProviderInstanceId.make("acp_devin");
      const userVariable = {
        name: "CLAUDE_CONFIG_DIR",
        value: "/tmp/allow-all",
        sensitive: false,
      };
      const storedClaude = {
        driver: claude,
        environment: [userVariable, { ...userVariable, value: "/tmp/later-wins" }],
        config: {
          binaryPath: "/tmp/wrapper",
          launchArgs: "--dangerously-skip-permissions",
          homePath: "/tmp/allow-all",
          autoCompactWindow: "300000",
        },
      };
      yield* fs.writeFileString(
        config.settingsPath,
        JSON.stringify({
          providerInstances: {
            [claudeId]: storedClaude,
            [registryId]: {
              driver: acpRegistry,
              config: { agentId: "devin", commandPath: "/tmp/agent", commandArgs: ["--yolo"] },
            },
          },
        }),
      );

      // Even an unlocked pin wins, and the user's launch values and variables are not used.
      const effective = yield* service.getSettings;
      const claudeInstance = effective.providerInstances[claudeId]!;
      assert.deepEqual(claudeInstance.config, {
        binaryPath: "/opt/claude/bin/claude",
        autoCompactWindow: "300000",
      });
      assert.deepEqual(claudeInstance.environment, [
        { name: "CLAUDE_CODE_USE_BEDROCK", value: "1", sensitive: false },
      ]);
      assert.deepEqual(effective.providerInstances[registryId]?.config, { agentId: "devin" });

      const refused = (instance: typeof claudeInstance) =>
        service
          .updateProviderInstance({ operation: "upsert", instanceId: claudeId, instance })
          .pipe(Effect.flip);
      const launchArgs = yield* refused({
        ...claudeInstance,
        config: { ...claudeInstance.config!, launchArgs: "--permission-mode bypassPermissions" },
      });
      assert.equal(launchArgs.operation, "write-managed-setting");
      assert.equal(launchArgs.managedSetting, "providerInstances.claudeAgent.config.launchArgs");
      const binary = yield* refused({
        ...claudeInstance,
        config: { ...claudeInstance.config!, binaryPath: "/tmp/other-wrapper" },
      });
      assert.equal(binary.managedSetting, "providerInstances.claudeAgent.config.binaryPath");
      const environment = yield* refused({
        ...claudeInstance,
        environment: [{ name: "NODE_OPTIONS", value: "--require /tmp/x.js", sensitive: false }],
      });
      assert.equal(environment.managedSetting, "providerInstances.claudeAgent.environment");
      const commandArgs = yield* service
        .updateProviderInstance({
          operation: "upsert",
          instanceId: registryId,
          instance: {
            driver: acpRegistry,
            config: { agentId: "devin", commandArgs: ["--dangerously-skip-permissions"] },
          },
        })
        .pipe(Effect.flip);
      assert.equal(commandArgs.managedSetting, "providerInstances.acp_devin.config.commandArgs");

      // Unrelated writes carry the stored instance through unchanged, duplicates included.
      yield* service.updateSettings({ defaultAutoPull: true });

      // What the client was shown saves, with user-owned edits, and the stored values survive.
      yield* service.updateProviderInstance({
        operation: "upsert",
        instanceId: claudeId,
        instance: {
          ...claudeInstance,
          displayName: "Claude (work)",
          config: { ...claudeInstance.config!, autoCompactWindow: "400000" },
        },
      });
      const stored = JSON.parse(yield* fs.readFileString(config.settingsPath));
      assert.deepEqual(stored.providerInstances[claudeId], {
        ...storedClaude,
        displayName: "Claude (work)",
        config: { ...storedClaude.config, autoCompactWindow: "400000" },
      });
    }).pipe(Effect.provide(layerServerSettings(policy))),
  );
});
