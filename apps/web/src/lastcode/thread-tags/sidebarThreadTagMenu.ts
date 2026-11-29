import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { ContextMenuItem, ContextMenuSource, LocalApi } from "@t3tools/contracts";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import { Atom } from "effect/reactivity";
import { msg } from "gt-react";
import type { MouseEvent } from "react";
import { contextMenuSourceOf } from "../../contextMenuSource";
import { getClientSettings } from "../../hooks/useSettings";
import { m } from "../../i18n/messages";
import { readLocalApi } from "../../localApi";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { setThreadTag } from "./state";

const EDIT_TAGS = "edit-thread-tags";

export const sidebarTagEditorThreadAtom = Atom.make<EnvironmentThreadShell | null>(null);

function sidebarTagsEnabled(thread: EnvironmentThreadShell) {
  return getClientSettings().lastcodeThreadTagsSidebarEnabled && thread.deletedAt === null;
}

function canEditThreadTags(thread: EnvironmentThreadShell) {
  return appAtomRegistry.get(setThreadTag.permissionAtom(thread.environmentId));
}

export async function showThreadMenuWithTags<Action extends string>(
  api: LocalApi,
  thread: EnvironmentThreadShell,
  items: readonly ContextMenuItem<Action>[],
  position: { x: number; y: number },
  source?: ContextMenuSource,
): Promise<Action | null> {
  const menu: readonly ContextMenuItem<Action | typeof EDIT_TAGS>[] = sidebarTagsEnabled(thread)
    ? [
        { id: EDIT_TAGS, label: m(msg("Thread tags")), disabled: !canEditThreadTags(thread) },
        ...items,
      ]
    : items;
  if (menu.length === 0) return null;
  const action = await api.contextMenu.show(menu, position, source);
  if (action !== EDIT_TAGS) return action;
  if (sidebarTagsEnabled(thread) && canEditThreadTags(thread))
    appAtomRegistry.set(sidebarTagEditorThreadAtom, thread);
  return null;
}

export async function showSidebarThreadTagMenu(event: MouseEvent, thread: EnvironmentThreadShell) {
  const api = readLocalApi();
  if (!api || !sidebarTagsEnabled(thread)) return;
  event.preventDefault();
  await settlePromise(() =>
    showThreadMenuWithTags(
      api,
      thread,
      [],
      { x: event.clientX, y: event.clientY },
      contextMenuSourceOf(event),
    ),
  );
}
