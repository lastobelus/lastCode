import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";

import { makeBoundedSurfaceCommand } from "./BrowserSurfaceCommandDeadline.ts";

it.effect("does not send a bounded command when any active lease has already expired", () =>
  Effect.gen(function* () {
    const sendBounded = yield* makeBoundedSurfaceCommand(() => 100);
    const leases = new Map([
      ["recording", { deadline: null }],
      ["current", { deadline: 5_000 }],
      ["expired", { deadline: 99 }],
    ]);
    const send = vi.fn(async () => ({}));

    yield* Effect.promise(() =>
      expect(sendBounded(leases, "Page.getLayoutMetrics", send)).rejects.toMatchObject({
        _tag: "DesktopBrowserCommandError",
        reason: "timeout",
        timeoutMs: 0,
      }),
    );
    expect(send).not.toHaveBeenCalled();
  }),
);
