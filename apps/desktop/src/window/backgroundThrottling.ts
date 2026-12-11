import type * as Electron from "electron";

const holds = new WeakMap<Electron.WebContents, { reasons: Set<string>; restore: boolean }>();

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
    const restore = contents.getBackgroundThrottling();
    contents.setBackgroundThrottling(false);
    holds.set(contents, { reasons: new Set([reason]), restore });
  } else if (active?.reasons.delete(reason) && active.reasons.size === 0) {
    holds.delete(contents);
    if (!contents.isDestroyed()) contents.setBackgroundThrottling(active.restore);
  }
}
