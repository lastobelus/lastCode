import * as NodeEvents from "node:events";
import type { DesktopOwnerActivityState } from "@t3tools/contracts/ipc";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import type * as Electron from "electron";
import { vi } from "vite-plus/test";

const native = vi.hoisted(() => ({
  windows: [] as Electron.BrowserWindow[],
  notifications: new Map<string, () => void>(),
  unsubscribe: vi.fn(),
}));

vi.mock("electron", () => ({
  BrowserWindow: { getAllWindows: () => native.windows },
  systemPreferences: {
    subscribeLocalNotification: (name: string, listener: () => void) => {
      native.notifications.set(name, listener);
      return native.notifications.size;
    },
    unsubscribeLocalNotification: native.unsubscribe,
  },
}));

import { ElectronApp } from "../../electron/ElectronApp.ts";
import { ElectronWindow } from "../../electron/ElectronWindow.ts";
import {
  observeNativeMenuSelections,
  popupWithOwnerActivity,
} from "../../window/DesktopOwnerActivity.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import { GET_OWNER_ACTIVITY_STATE_CHANNEL, OWNER_ACTIVITY_CHANGED_CHANNEL } from "../channels.ts";
import { installDesktopOwnerActivity } from "./ownerActivity.ts";

class TestWindow extends NodeEvents.EventEmitter {
  visible = true;
  destroyed = false;
  devToolsOpen = false;
  readonly webContents = Object.assign(new NodeEvents.EventEmitter(), {
    send: vi.fn(),
    isDestroyed: () => this.destroyed,
    isDevToolsOpened: () => this.devToolsOpen,
  });

  isVisible = () => this.visible;
  isMinimized = () => false;
  isDestroyed = () => this.destroyed;
  isEnabled = () => true;

  get electronWindow(): Electron.BrowserWindow {
    return this as unknown as Electron.BrowserWindow;
  }
}

it.effect("publishes app-local menu, detached window and DevTools coverage", () =>
  Effect.gen(function* () {
    const main = new TestWindow();
    const auxiliary = new TestWindow();
    auxiliary.visible = false;
    native.windows = [main.electronWindow, auxiliary.electronWindow];
    native.notifications.clear();
    native.unsubscribe.mockClear();
    const app = new NodeEvents.EventEmitter();
    const methods = new Map<string, DesktopIpc.DesktopIpcHandleListener>();
    const read = Effect.promise(async () => {
      const listener = methods.get(GET_OWNER_ACTIVITY_STATE_CHANNEL)!;
      return (await listener({ sender: { id: 1 } }, undefined)) as DesktopOwnerActivityState;
    });
    const ipc = DesktopIpc.make(
      {
        removeHandler: (channel) => {
          methods.delete(channel);
        },
        handle: (channel, listener) => {
          methods.set(channel, listener);
        },
        removeAllListeners: () => {},
        on: () => {},
      },
      () => Effect.succeed(true),
    );
    const electronApp = ElectronApp.of({
      on: (event, listener) =>
        Effect.acquireRelease(
          Effect.sync(() => app.on(event, listener)),
          () => Effect.sync(() => app.off(event, listener)),
        ).pipe(Effect.asVoid),
    } as ElectronApp["Service"]);
    const electronWindow = ElectronWindow.of({
      main: Effect.succeedSome(main.electronWindow),
    } as ElectronWindow["Service"]);

    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* installDesktopOwnerActivity().pipe(
          Effect.provideService(ElectronApp, electronApp),
          Effect.provideService(ElectronWindow, electronWindow),
          Effect.provideService(DesktopIpc.DesktopIpc, ipc),
          Effect.provideService(HostProcess.Platform, "darwin"),
        );
        const initial = yield* read;
        expect(initial.coverageUnknown).toBe(false);
        main.emit("focus");
        main.emit("blur");
        expect(yield* read).toEqual(initial);

        native.notifications.get("NSMenuDidBeginTrackingNotification")!();
        expect(main.webContents.send).toHaveBeenLastCalledWith(OWNER_ACTIVITY_CHANGED_CHANNEL, {
          ...initial,
          coverageSequence: initial.coverageSequence + 1,
          coverageUnknownWhileHiddenSequence: initial.coverageUnknownWhileHiddenSequence + 1,
          coverageUnknown: true,
          coverageUnknownWhileHidden: true,
        });
        const click = vi.fn();
        const [menu] = observeNativeMenuSelections([{ label: "Action", click }]);
        menu?.click?.({} as Electron.MenuItem, undefined, {} as Electron.KeyboardEvent);
        expect(click).toHaveBeenCalledOnce();
        native.notifications.get("NSMenuDidEndTrackingNotification")!();
        expect(yield* read).toEqual({
          coverageSequence: initial.coverageSequence + 2,
          coverageUnknownWhileHiddenSequence: initial.coverageUnknownWhileHiddenSequence + 2,
          interactionSequence: initial.interactionSequence + 1,
          coverageUnknown: false,
          coverageUnknownWhileHidden: false,
        });

        const popup: { close: (() => void) | undefined } = { close: undefined };
        popupWithOwnerActivity(
          {
            popup: (options: Electron.PopupOptions) => {
              popup.close = options.callback;
            },
          } as Electron.Menu,
          {},
        );
        const detached = new TestWindow();
        main.visible = false;
        main.emit("hide");
        app.emit("browser-window-created", {}, detached.electronWindow);
        popup.close?.();
        expect(yield* read).toMatchObject({
          coverageUnknown: true,
          coverageUnknownWhileHidden: true,
        });
        detached.destroyed = true;
        detached.emit("closed");
        expect(yield* read).toMatchObject({
          coverageUnknown: false,
          coverageUnknownWhileHidden: false,
        });
        main.visible = true;
        main.emit("show");

        main.devToolsOpen = true;
        main.webContents.emit("devtools-opened");
        expect((yield* read).coverageUnknown).toBe(true);
        main.devToolsOpen = false;
        main.webContents.emit("devtools-closed");
        expect(yield* read).toMatchObject({
          coverageUnknown: false,
          interactionSequence: initial.interactionSequence + 1,
        });

        main.emit("system-context-menu");
        expect((yield* read).coverageUnknown).toBe(true);
        main.emit("blur");
        expect((yield* read).coverageUnknown).toBe(true);
        main.webContents.emit("before-mouse-event");
        expect(yield* read).toMatchObject({
          coverageUnknown: false,
          interactionSequence: initial.interactionSequence + 2,
        });
      }),
    );
    expect(native.unsubscribe).toHaveBeenCalledTimes(2);
    expect(app.listenerCount("browser-window-created")).toBe(0);
  }),
);
