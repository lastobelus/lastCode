import { BrowserWindow } from "electron";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { DesktopBrowserTransportError } from "@t3tools/contracts/desktopBrowser";
import type { PreviewViewportSetting } from "@t3tools/contracts/preview";

import type { BrowserSession } from "./BrowserSession.ts";
import type { resolvePartitionScope } from "./BrowserProfileScope.ts";

class BrowserRootWindowCreateError extends Schema.TaggedError<BrowserRootWindowCreateError>()(
  "BrowserRootWindowCreateError",
  { cause: Schema.Defect() },
) {}

export const create = Effect.fn("BrowserRootWindow.create")(
  function* (
    sessions: BrowserSession["Service"],
    input: {
      readonly environmentId: string;
      readonly profileId: string;
      readonly viewport?: PreviewViewportSetting;
    },
    partition: ReturnType<typeof resolvePartitionScope>,
  ) {
    const { scope, persistent, namespace } = partition;
    const session = yield* sessions.getSession(scope, persistent, namespace);
    return yield* Effect.try({
      try: () => {
        const size =
          input.viewport && input.viewport._tag !== "fill"
            ? { width: input.viewport.width, height: input.viewport.height }
            : { width: 1024, height: 768 };
        const window = new BrowserWindow({
          show: false,
          focusable: false,
          skipTaskbar: true,
          useContentSize: true,
          ...size,
          webPreferences: {
            session,
            backgroundThrottling: true,
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
          },
        });
        try {
          if (window.webContents.session !== session)
            throw new Error("Native browser root did not retain the selected profile session.");
          window.webContents.setIgnoreMenuShortcuts(true);
          return window;
        } catch (cause) {
          window.destroy();
          throw cause;
        }
      },
      catch: (cause) => new BrowserRootWindowCreateError({ cause }),
    });
  },
  (effect) =>
    effect.pipe(
      Effect.tapError((cause) =>
        Effect.logDebug("Failed to create browser root window", { cause }),
      ),
      Effect.mapError(() => new DesktopBrowserTransportError({ reason: "guest-unavailable" })),
    ),
);
