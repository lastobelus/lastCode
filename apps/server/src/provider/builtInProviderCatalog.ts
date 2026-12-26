import type {
  OrchestrationV2ThreadCapabilities,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type * as Effect from "effect/Effect";
import type { ProviderAdapterError } from "@t3tools/provider-core/server/ProviderAdapter";
import type * as Stream from "effect/Stream";
import type { ManagedServerProvider } from "@t3tools/provider-core/server/snapshot";

export type ProviderSnapshotSource = {
  readonly instanceId: ProviderInstanceId;
  readonly driverKind: ProviderDriverKind;
  readonly threadCapabilities: Effect.Effect<
    OrchestrationV2ThreadCapabilities,
    ProviderAdapterError
  >;
  readonly getSnapshot: ManagedServerProvider["getSnapshot"];
  readonly refresh: ManagedServerProvider["refresh"];
  readonly streamChanges: Stream.Stream<ServerProvider>;
};
