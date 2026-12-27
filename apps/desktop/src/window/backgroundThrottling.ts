import type * as Electron from "electron";

import { WINDOW_HIDDEN_STATE_CHANNEL } from "../ipc/channels.ts";

const holds = new WeakMap<
  Electron.WebContents,
  { reasons: Set<string>; restore: boolean; toldHidden: boolean }
>();

/** Reading the state of a crashed page's frame throws. */
const pageVisibility = ({ mainFrame }: Electron.WebContents) =>
  mainFrame?.isDestroyed() === false ? mainFrame.visibilityState : undefined;

/**
 * Keeps a hidden page running while `reason` needs it. Chromium has one throttling switch per
 * page, so each feature holds it by name and throttling returns when the last hold is released.
 */
export function holdBackgroundThrottlingOff(
  contents: Electron.WebContents,
  reason: "frame-capture" | "thread-popouts" | "browser-rendering",
  held: boolean,
): void {
  const active = holds.get(contents);
  if (held) {
    if (active) {
      active.reasons.add(reason);
      return;
    }
    if (contents.isDestroyed()) return;
    const restore = contents.getBackgroundThrottling();
    // An unthrottled page reads as visible, so tell a hidden page before changing the switch.
    const toldHidden = pageVisibility(contents) === "hidden";
    if (toldHidden) contents.send(WINDOW_HIDDEN_STATE_CHANNEL, true);
    contents.setBackgroundThrottling(false);
    holds.set(contents, { reasons: new Set([reason]), restore, toldHidden });
  } else if (active?.reasons.delete(reason) && active.reasons.size === 0) {
    holds.delete(contents);
    if (contents.isDestroyed()) return;
    contents.setBackgroundThrottling(active.restore);
    // Still visible with throttling restored: the window came into view during the hold.
    if (active.restore && active.toldHidden && pageVisibility(contents) === "visible") {
      contents.send(WINDOW_HIDDEN_STATE_CHANNEL, false);
    }
  }
}
