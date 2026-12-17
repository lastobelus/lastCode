import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { LastCodeOpenDocketAskId, ScopedThreadRef } from "@t3tools/contracts";
import { create } from "zustand";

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
