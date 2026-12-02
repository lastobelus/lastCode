import type * as Electron from "electron";

let interactionSequence = 0;
let unobservedSurfaces = 0;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

export function readNativeOwnerActivity() {
  return { interactionSequence, coverageUnknown: unobservedSurfaces > 0 };
}

export function onNativeOwnerActivityChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function recordNativeOwnerInput(): void {
  interactionSequence += 1;
  notify();
}

export function beginUnobservedNativeInput(): () => void {
  unobservedSurfaces += 1;
  notify();
  let closed = false;
  return () => {
    if (closed) return;
    closed = true;
    unobservedSurfaces -= 1;
    notify();
  };
}

export async function withUnobservedNativeInput<A>(open: () => Promise<A>): Promise<A> {
  const end = beginUnobservedNativeInput();
  try {
    return await open();
  } finally {
    end();
  }
}

export function observeNativeMenuSelections(
  template: readonly Electron.MenuItemConstructorOptions[],
): Electron.MenuItemConstructorOptions[] {
  return template.map((item) => {
    if (Array.isArray(item.submenu)) {
      return { ...item, submenu: observeNativeMenuSelections(item.submenu) };
    }
    const click = item.click;
    if (click === undefined) return item;
    return {
      ...item,
      click(menuItem, window, event) {
        recordNativeOwnerInput();
        click.call(this, menuItem, window, event);
      },
    };
  });
}

export function popupWithOwnerActivity(menu: Electron.Menu, options: Electron.PopupOptions): void {
  const end = beginUnobservedNativeInput();
  try {
    menu.popup({
      ...options,
      callback: () => {
        end();
        options.callback?.();
      },
    });
  } catch (error) {
    end();
    throw error;
  }
}
