import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { LastCodeOpenDocketAskId } from "@t3tools/contracts/lastcodeOpenDocket";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { create } from "zustand";
import type { AskResponse } from "../OpenDocketStrip.logic";

interface SidebarAskIntent {
  readonly threadKey: string;
  readonly askId: LastCodeOpenDocketAskId;
}

export const useSidebarAskIntent = create<{ intent: SidebarAskIntent | null }>(() => ({
  intent: null,
}));

export function offerSidebarAskIntent(thread: ScopedThreadRef, askId: LastCodeOpenDocketAskId) {
  const intent = { threadKey: scopedThreadKey(thread), askId };
  useSidebarAskIntent.setState({ intent });
  return intent;
}

export function clearSidebarAskIntent(intent: SidebarAskIntent) {
  if (useSidebarAskIntent.getState().intent !== intent) return false;
  useSidebarAskIntent.setState({ intent: null });
  return true;
}

interface ViewedAsk {
  readonly askId: LastCodeOpenDocketAskId;
  readonly askVersion: number | null;
}

const askViews = new WeakMap<object, { threadKey: string; ask: ViewedAsk }>();

export function registerSidebarAskView(composerScope: object, threadKey: string, ask: ViewedAsk) {
  const view = { threadKey, ask };
  askViews.set(composerScope, view);
  return () => {
    if (askViews.get(composerScope) === view) askViews.delete(composerScope);
  };
}

export function askViewNeedsReply(ask: ViewedAsk, reply: AskResponse | null) {
  return !reply || ask.askId !== reply.ask.askId || ask.askVersion !== reply.ask.askVersion;
}

export function sidebarAskViewConflicts(
  composerScope: object,
  thread: ScopedThreadRef,
  reply: AskResponse | null,
) {
  const view = askViews.get(composerScope);
  return (
    view !== undefined &&
    view.threadKey === scopedThreadKey(thread) &&
    askViewNeedsReply(view.ask, reply)
  );
}
