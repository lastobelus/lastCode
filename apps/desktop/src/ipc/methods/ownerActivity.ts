import { DesktopOwnerActivityState } from "@t3tools/contracts/ipc";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Electron from "electron";

import * as ElectronApp from "../../electron/ElectronApp.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import {
  beginUnobservedNativeInput,
  onNativeOwnerActivityChange,
  readNativeOwnerActivity,
  recordNativeOwnerInput,
} from "../../window/DesktopOwnerActivity.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import { GET_OWNER_ACTIVITY_STATE_CHANNEL, OWNER_ACTIVITY_CHANGED_CHANNEL } from "../channels.ts";

const MENU_TRACKING_BEGAN = "NSMenuDidBeginTrackingNotification";
const MENU_TRACKING_ENDED = "NSMenuDidEndTrackingNotification";
const WINDOW_EVENTS = ["show", "hide", "minimize", "restore", "focus", "blur"] as const;
const WINDOW_INPUT_EVENTS = ["swipe", "will-move", "will-resize"] as const;

export const installDesktopOwnerActivity = Effect.fn("desktop.ipc.installOwnerActivity")(
  function* () {
    const app = yield* ElectronApp.ElectronApp;
    const electronWindow = yield* ElectronWindow.ElectronWindow;
    const ipc = yield* DesktopIpc.DesktopIpc;
    const platform = yield* HostProcess.Platform;
    const runSync = Effect.runSyncWith(yield* Effect.context());
    const mainWindow = () => Option.getOrUndefined(runSync(electronWindow.main));
    const observedWindows = new Map<Electron.BrowserWindow, () => void>();
    let state: DesktopOwnerActivityState = {
      coverageSequence: 0,
      coverageUnknownWhileHiddenSequence: 0,
      interactionSequence: readNativeOwnerActivity().interactionSequence,
      coverageUnknown: true,
      coverageUnknownWhileHidden: false,
    };
    let menuTrackingUnavailable = false;
    const refresh = () => {
      let main: Electron.BrowserWindow | undefined;
      const activity = readNativeOwnerActivity();
      let coverageUnknown = true;
      let coverageUnknownWhileHidden = true;
      try {
        main = mainWindow();
        coverageUnknownWhileHidden =
          activity.coverageUnknown ||
          menuTrackingUnavailable ||
          (main !== undefined && !main.isDestroyed() && main.webContents.isDevToolsOpened()) ||
          Array.from(observedWindows.keys()).some(
            (window) =>
              window !== main &&
              !window.isDestroyed() &&
              window.isVisible() &&
              !window.isMinimized(),
          );
        coverageUnknown =
          coverageUnknownWhileHidden ||
          main === undefined ||
          main.isDestroyed() ||
          !main.isEnabled() ||
          (platform === "linux" && main.isFocused() && main.isMenuBarVisible());
      } catch {
        // An unavailable native window snapshot cannot establish coverage.
      }
      if (
        state.interactionSequence === activity.interactionSequence &&
        state.coverageUnknown === coverageUnknown &&
        state.coverageUnknownWhileHidden === coverageUnknownWhileHidden
      ) {
        return state;
      }
      state = {
        coverageSequence:
          state.coverageSequence + Number(state.coverageUnknown !== coverageUnknown),
        coverageUnknownWhileHiddenSequence:
          state.coverageUnknownWhileHiddenSequence +
          Number(state.coverageUnknownWhileHidden !== coverageUnknownWhileHidden),
        interactionSequence: activity.interactionSequence,
        coverageUnknown,
        coverageUnknownWhileHidden,
      };
      try {
        if (main && !main.isDestroyed())
          main.webContents.send(OWNER_ACTIVITY_CHANGED_CHANNEL, state);
      } catch {
        // The renderer may be exiting. Its next report reads a fresh snapshot.
      }
      return state;
    };

    const observeWindow = (window: Electron.BrowserWindow) => {
      if (observedWindows.has(window)) return;
      const events: NodeJS.EventEmitter = window;
      const contents = window.webContents;
      const recordWindowInput = () => {
        if (window === mainWindow()) recordNativeOwnerInput();
      };
      let endSheet: (() => void) | undefined;
      const startSheet = () => {
        endSheet ??= beginUnobservedNativeInput();
      };
      const finishSheet = () => {
        endSheet?.();
        endSheet = undefined;
      };
      let endSystemMenu: (() => void) | undefined;
      // Electron reports opening the system menu, but exposes no matching close event.
      const finishSystemMenu = () => {
        const end = endSystemMenu;
        if (!end) return;
        endSystemMenu = undefined;
        if (!contents.isDestroyed()) {
          contents.off("before-input-event", finishSystemMenu);
          contents.off("before-mouse-event", finishSystemMenu);
        }
        end();
      };
      const startSystemMenu = () => {
        if (window !== mainWindow() || endSystemMenu) return;
        endSystemMenu = beginUnobservedNativeInput();
        contents.on("before-input-event", finishSystemMenu);
        contents.on("before-mouse-event", finishSystemMenu);
        recordWindowInput();
      };
      const onClosed = () => {
        observedWindows.delete(window);
        finishSheet();
        finishSystemMenu();
        refresh();
      };
      for (const event of WINDOW_EVENTS) events.on(event, refresh);
      for (const event of WINDOW_INPUT_EVENTS) events.on(event, recordWindowInput);
      window.on("system-context-menu", startSystemMenu);
      window.on("hide", finishSystemMenu);
      window.on("minimize", finishSystemMenu);
      window.on("sheet-begin", startSheet);
      window.on("sheet-end", finishSheet);
      window.once("closed", onClosed);
      contents.on("devtools-opened", refresh);
      contents.on("devtools-closed", refresh);
      observedWindows.set(window, () => {
        if (!contents.isDestroyed()) {
          contents.off("devtools-opened", refresh);
          contents.off("devtools-closed", refresh);
        }
        if (!window.isDestroyed()) {
          for (const event of WINDOW_EVENTS) events.off(event, refresh);
          for (const event of WINDOW_INPUT_EVENTS) events.off(event, recordWindowInput);
          window.off("system-context-menu", startSystemMenu);
          window.off("hide", finishSystemMenu);
          window.off("minimize", finishSystemMenu);
          window.off("sheet-begin", startSheet);
          window.off("sheet-end", finishSheet);
          window.off("closed", onClosed);
        }
        finishSheet();
        finishSystemMenu();
      });
      refresh();
    };

    yield* app.on(
      "browser-window-created",
      (_event: Electron.Event, window: Electron.BrowserWindow) => observeWindow(window),
    );
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        const removeActivityListener = onNativeOwnerActivityChange(refresh);
        for (const window of Electron.BrowserWindow.getAllWindows()) observeWindow(window);
        const menuSubscriptions: number[] = [];
        const menuTracking: Array<() => void> = [];
        if (platform === "darwin") {
          // AppKit publishes these within this app, including the macOS menu bar.
          try {
            menuSubscriptions.push(
              Electron.systemPreferences.subscribeLocalNotification(MENU_TRACKING_BEGAN, () =>
                menuTracking.push(beginUnobservedNativeInput()),
              ),
            );
            menuSubscriptions.push(
              Electron.systemPreferences.subscribeLocalNotification(MENU_TRACKING_ENDED, () =>
                menuTracking.pop()?.(),
              ),
            );
          } catch {
            menuTrackingUnavailable = true;
          }
        }
        return () => {
          removeActivityListener();
          for (const id of menuSubscriptions)
            Electron.systemPreferences.unsubscribeLocalNotification(id);
          for (const end of menuTracking) end();
          for (const dispose of observedWindows.values()) dispose();
          observedWindows.clear();
        };
      }),
      (dispose) => Effect.sync(dispose),
    );
    yield* ipc.handle(
      DesktopIpc.makeIpcMethod({
        channel: GET_OWNER_ACTIVITY_STATE_CHANNEL,
        payload: Schema.Undefined,
        result: DesktopOwnerActivityState,
        handler: () => Effect.sync(refresh),
      }),
    );
  },
);
