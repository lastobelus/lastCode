import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  type ManagedPolicyDocument,
  ServerSettings,
  ServerSettingsPatch,
} from "@t3tools/contracts";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as ServerConfig from "./config.ts";
import * as SqlitePersistence from "./persistence/Sqlite.ts";
import * as ServerSettingsModule from "./serverSettings.ts";
import * as ManagedPolicy from "./policy/ManagedPolicy.ts";

export const serverSettingsTestServices = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

export const decodeServerSettings = Schema.decodeUnknownEffect(ServerSettings);
export const decodeServerSettingsJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ServerSettings),
);
export const decodeServerSettingsPatch = Schema.decodeUnknownEffect(ServerSettingsPatch);

export const withSettingsDependencies = <Services, Error, Dependencies>(
  settings: Layer.Layer<Services, Error, Dependencies>,
  {
    policy,
    prefix = "t3code-server-settings-test-",
  }: {
    policy?: ManagedPolicyDocument | undefined;
    prefix?: string;
  } = {},
) =>
  settings.pipe(
    Layer.provide(ManagedPolicy.layerTest(policy)),
    Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
    Layer.provideMerge(Layer.fresh(ServerConfig.layerTest(process.cwd(), { prefix }))),
  );

export const layerServerSettings = (policy?: ManagedPolicyDocument) =>
  withSettingsDependencies(
    ServerSettingsModule.layer.pipe(Layer.provide(ServerSecretStore.layer)),
    { policy },
  );

export const layerServerSettingsWithSecrets = () =>
  withSettingsDependencies(
    ServerSettingsModule.layer.pipe(Layer.provideMerge(ServerSecretStore.layer)),
  );
