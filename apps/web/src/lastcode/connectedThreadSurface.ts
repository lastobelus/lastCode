import { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Schema from "effect/Schema";
import type { LinkedThreadSurface } from "~/linkedThreadSurface";
import type { RightPanelSurface, ThreadSurface } from "~/rightPanelStore";

export interface ConnectedThreadSurface {
  readonly id: `connected-thread:${string}`;
  readonly kind: "connected-thread";
  readonly target: ScopedThreadRef;
}

export function connectedThreadSurface(target: ScopedThreadRef): ConnectedThreadSurface {
  return {
    id: `connected-thread:${encodeURIComponent(target.environmentId)}:${encodeURIComponent(target.threadId)}`,
    kind: "connected-thread",
    target,
  };
}

const isThreadRef = Schema.is(ScopedThreadRef);

export function decodeConnectedThreadSurface(surface: object): ConnectedThreadSurface | null {
  const { id, kind, target } = surface as Record<string, unknown>;
  if (kind !== "connected-thread" || !isThreadRef(target)) return null;
  const decoded = connectedThreadSurface(target);
  return decoded.id === id ? decoded : null;
}

export type ThreadRouteSurface = ThreadSurface | ConnectedThreadSurface | LinkedThreadSurface;

export function isThreadRouteSurface(surface: RightPanelSurface): surface is ThreadRouteSurface {
  return (
    surface.kind === "thread" ||
    surface.kind === "connected-thread" ||
    surface.kind === "linked-thread"
  );
}
