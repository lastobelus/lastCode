import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { DesktopBrowserTransportError } from "@t3tools/contracts/desktopBrowser";
import { createDesktopBrowserEnvironmentBindings } from "./DesktopBrowserTransport.ts";

it.effect("protects a desktop host's environment binding and refreshes its profile resolver", () =>
  Effect.gen(function* () {
    const bindings = createDesktopBrowserEnvironmentBindings();
    const first = () =>
      Effect.fail(new DesktopBrowserTransportError({ reason: "host-unavailable" }));
    const replacement = () =>
      Effect.fail(new DesktopBrowserTransportError({ reason: "host-unavailable" }));

    yield* bindings.bindEnvironment("host", "environment-a", first);
    const rejection = yield* Effect.flip(
      bindings.bindEnvironment("host", "environment-b", replacement),
    );
    expect(rejection.reason).toBe("host-unavailable");
    expect(bindings.get("host")).toEqual({ environmentId: "environment-a", resolveProfile: first });

    yield* bindings.bindEnvironment("host", "environment-a", replacement);
    expect(bindings.get("host")?.resolveProfile).toBe(replacement);
  }),
);
