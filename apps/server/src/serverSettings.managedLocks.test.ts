import { type ManagedPolicyDocument, ProjectId, ProviderInstanceId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as ServerConfig from "./config.ts";
import * as ServerSettingsModule from "./serverSettings.ts";
import { serverSettingsTestServices, layerServerSettings } from "./serverSettings.testkit.ts";

const policy: ManagedPolicyDocument = {
  schemaVersion: 1,
  organization: "Example Corp",
  settings: {
    defaultRuntimeMode: { value: "approval-required", locked: false },
    enableAgentDeviceAccess: { value: false, locked: true },
  },
};

it.layer(serverSettingsTestServices)("server settings under a managed policy", (it) => {
  it.effect("lays locks over the user's own and per-project values without persisting them", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const projectId = ProjectId.make("project-locked");
      yield* fs.writeFileString(
        config.settingsPath,
        JSON.stringify({
          enableAgentDeviceAccess: true,
          projectSettingsOverrides: { [projectId]: { enableAgentDeviceAccess: true } },
        }),
      );

      const settings = yield* service.getSettings;
      assert.isFalse(settings.enableAgentDeviceAccess);
      assert.isFalse(settings.projectSettingsOverrides[projectId]?.enableAgentDeviceAccess);
      assert.deepEqual(service.managedPolicy, {
        organization: "Example Corp",
        lockedSettings: ["enableAgentDeviceAccess"],
      });

      const rejected = yield* service
        .updateSettings({ enableAgentDeviceAccess: true, defaultAutoPull: true })
        .pipe(Effect.flip);
      assert.equal(rejected.operation, "write-managed-setting");
      assert.equal(rejected.managedSetting, "enableAgentDeviceAccess");
      assert.equal(
        rejected.message,
        "enableAgentDeviceAccess is managed by Example Corp and cannot be changed.",
      );
      assert.isFalse((yield* service.getSettings).defaultAutoPull);

      const projectRejected = yield* service
        .updateSettings({
          projectSettingsOverrides: { [projectId]: { enableAgentDeviceAccess: true } },
        })
        .pipe(Effect.flip);
      assert.equal(projectRejected.managedSetting, "enableAgentDeviceAccess");

      // Unrelated writes, and writes that keep the locked value, go through.
      yield* service.updateSettings({ enableAgentDeviceAccess: false, defaultAutoPull: true });
      assert.isTrue((yield* service.getSettings).defaultAutoPull);

      // The user's own value stays on disk, ready for when the policy is removed.
      const stored = JSON.parse(yield* fs.readFileString(config.settingsPath));
      assert.isTrue(stored.enableAgentDeviceAccess);
    }).pipe(Effect.provide(layerServerSettings(policy))),
  );

  it.effect("accepts a project override that brings the locked value inside a new setting", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const projectId = ProjectId.make("project-text-generation");
      const selection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-locked" };

      yield* service.updateSettings({
        projectSettingsOverrides: { [projectId]: { textGenerationModelSelection: selection } },
      });

      const project = (yield* service.getSettings).projectSettingsOverrides[projectId];
      assert.equal(project?.textGenerationModelSelection?.model, "gpt-locked");
    }).pipe(
      Effect.provide(
        layerServerSettings({
          schemaVersion: 1,
          organization: "Example Corp",
          settings: {
            "textGenerationModelSelection.model": { value: "gpt-locked", locked: true },
          },
        }),
      ),
    ),
  );

  it.effect("compares a project's partial override with a locked entry by the keys it holds", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const codexId = ProviderInstanceId.make("codex");
      const projectWith = (enabled: boolean) => ({
        projectSettingsOverrides: {
          [ProjectId.make("project-codex")]: { providerInstances: { [codexId]: { enabled } } },
        },
      });

      yield* service.updateSettings(projectWith(true));
      const refused = yield* service.updateSettings(projectWith(false)).pipe(Effect.flip);
      assert.equal(refused.managedSetting, "providerInstances.codex");
    }).pipe(
      Effect.provide(
        layerServerSettings({
          schemaVersion: 1,
          organization: "Example Corp",
          settings: {
            "providerInstances.codex": {
              value: { driver: "codex", enabled: true },
              locked: true,
            },
          },
        }),
      ),
    ),
  );
});
