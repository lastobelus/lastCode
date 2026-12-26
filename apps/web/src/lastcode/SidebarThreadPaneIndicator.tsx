import { createContext, use } from "react";
import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { selectActiveRightPanelSurface, useRightPanelStore } from "~/rightPanelStore";

export const SidebarThreadPaneHostContext = createContext<string | null>(null);

export function useThreadVisibleInPane(ref: ScopedThreadRef): boolean {
  const hostKey = use(SidebarThreadPaneHostContext);
  const hostRef = hostKey === null ? null : parseScopedThreadKey(hostKey);
  return useRightPanelStore((state) => {
    if (hostRef === null) return false;
    const surface = selectActiveRightPanelSurface(state.byThreadKey, hostRef);
    if (surface?.kind === "connected-thread") {
      return (
        surface.target.environmentId === ref.environmentId &&
        surface.target.threadId === ref.threadId
      );
    }
    return (
      surface?.kind === "thread" &&
      hostRef.environmentId === ref.environmentId &&
      surface.threadId === ref.threadId
    );
  });
}

export function SidebarThreadPaneIndicator() {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" className="size-3.5 shrink-0 text-info">
      <path d="M15 4h4a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-4z" fill="currentColor" />
      <rect
        x="3"
        y="4"
        width="18"
        height="16"
        rx="2"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
      />
      <path d="M15 4v16" stroke="currentColor" strokeWidth="2" />
    </svg>
  );
}
