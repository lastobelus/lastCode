import { DesktopBrowserTransportError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as AssetSigner from "../assets/AssetSigner.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as DesktopChannel from "./DesktopBrowserChannel.ts";
import * as Hosting from "./Hosting.ts";

export const browserTestAssetSigner = AssetSigner.layer.pipe(
  Layer.provide(
    Layer.mock(ServerSecretStore.ServerSecretStore)({
      getOrCreateRandom: () => Effect.succeed(new Uint8Array(32).fill(7)),
    }),
  ),
);

export const unmanagedBrowserHosting = Layer.mock(Hosting.PreviewHosting)({
  setActivity: () => Effect.void,
  list: () => Effect.succeed([]),
  prepareNavigation: () => Effect.succeed({ managed: false }),
});

export const browserTestConfig = (desktopAvailable: () => boolean) =>
  Layer.effect(
    ServerConfig.ServerConfig,
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      return {
        ...config,
        get desktopBrowserFd() {
          return desktopAvailable() ? 4 : undefined;
        },
        get desktopBrowserControlFd() {
          return desktopAvailable() ? 5 : undefined;
        },
      };
    }),
  ).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-server-browser-" })));

export class BrowserUint8Array extends Uint8Array {
  static override fromBase64(base64: string) {
    return new BrowserUint8Array(Buffer.from(base64, "base64"));
  }
}

type DesktopService = DesktopChannel.DesktopBrowserChannel["Service"];

export const testDesktopProfiles = (available: boolean) =>
  Effect.succeed(
    available
      ? {
          desktopHostId: "local",
          profiles: [{ id: "default", name: "Default", kind: "persistent" as const }],
          defaultProfileId: "default",
          supportsNativeRoots: true,
        }
      : null,
  );

export function browserTestDesktopChannel(
  overrides: Partial<DesktopService> & Pick<DesktopService, "isAttached" | "isShown">,
) {
  return Layer.effect(
    DesktopChannel.DesktopBrowserChannel,
    Effect.gen(function* () {
      const channel = yield* DesktopChannel.DesktopBrowserChannel;
      return {
        ...channel,
        isPresented: overrides.isShown,
        awaitPresented: (key, timeout) =>
          overrides.awaitShown?.(key, timeout) ?? Effect.succeed(false),
        createRoot: (key) =>
          Effect.flatMap(overrides.isAttached(key), (attached) =>
            attached
              ? Effect.succeed(`root-${key.tabId}`)
              : Effect.fail(new DesktopBrowserTransportError({ reason: "guest-unavailable" })),
          ),
        acceptRoot: () => Effect.void,
        publishRoot: () => Effect.void,
        closeRoot: () => Effect.succeed("closed" as const),
        surface: (_key, input) =>
          Effect.succeed(
            input.action === "release"
              ? null
              : (input.viewportSize ??
                  (input.viewport && input.viewport._tag !== "fill"
                    ? { width: input.viewport.width, height: input.viewport.height }
                    : { width: 1280, height: 800 })),
          ),
        ...overrides,
      } satisfies DesktopService;
    }),
  ).pipe(Layer.provide(DesktopChannel.layer));
}
