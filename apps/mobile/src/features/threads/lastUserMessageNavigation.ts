import type { LegendListRef } from "@legendapp/list/react-native";
import {
  crossesHistoryGap,
  resolveLastUserMessageDirection,
  type LastUserMessageDirection,
} from "@t3tools/client-runtime/state/last-user-message";
import type { OrchestrationV2LastUserMessageTarget } from "@t3tools/contracts/orchestrationV2";

type ListState = ReturnType<LegendListRef["getState"]>;
type ListAnchor = NonNullable<ReturnType<LegendListRef["anchorVisibleContent"]>>;

export type LastUserMessageBounds = { readonly y: number; readonly height: number };

export interface LastUserMessageJump {
  readonly target: OrchestrationV2LastUserMessageTarget;
  readonly isCurrent: () => boolean;
  readonly finish: (resumeFollow?: boolean) => void;
  readonly mayResumeFollow: () => boolean;
}

export function lastUserMessageViewport(
  scrollLength: number,
  topInset: number,
  overlayInset: number,
  keyboardInset: number,
) {
  const bottom = scrollLength - overlayInset - keyboardInset;
  return Number.isFinite(bottom) && bottom > topInset ? { top: topInset, bottom } : null;
}

export function nativeLastUserMessageDirection(input: {
  readonly state: Pick<
    ListState,
    "data" | "indexByKey" | "positionAtIndex" | "sizeAtIndex" | "start" | "end"
  >;
  readonly viewport: ReturnType<typeof lastUserMessageViewport>;
  readonly anchor: ListAnchor;
  readonly gapRowKeys?: Iterable<string | null>;
  readonly destination:
    | {
        readonly kind: "row";
        readonly key: string;
        readonly bounds?: LastUserMessageBounds | undefined;
      }
    | { readonly kind: "gap"; readonly seamRowKey: string | null }
    | { readonly kind: "top" };
}): LastUserMessageDirection | null {
  const { state, viewport, anchor, destination } = input;
  if (viewport === null) return null;
  const anchorIndex = state.indexByKey(anchor.key);
  if (anchorIndex === undefined) return null;
  const origin = state.positionAtIndex(anchorIndex) + anchor.offset;
  if (!Number.isFinite(origin)) return null;
  const viewportTop = origin + viewport.top;
  const viewportBottom = origin + viewport.bottom;
  if (destination.kind === "top") return "up";
  if (destination.kind === "gap") {
    if (destination.seamRowKey === null) {
      const last = state.data.length - 1;
      const footerStart = state.positionAtIndex(last) + state.sizeAtIndex(last);
      return Number.isFinite(footerStart) && footerStart <= viewportTop ? "up" : "down";
    }
    const index = state.indexByKey(destination.seamRowKey);
    if (index === undefined) return null;
    const position = state.positionAtIndex(index);
    return Number.isFinite(position) ? (position > viewportTop ? "down" : "up") : null;
  }

  const index = state.indexByKey(destination.key);
  if (index === undefined) return null;
  const position = state.positionAtIndex(index);
  const size = state.sizeAtIndex(index);
  const bounds = destination.bounds;
  const hasBounds = Number.isFinite(position) && Number.isFinite(size) && bounds !== undefined;
  const targetTop = hasBounds ? position + bounds.y : null;
  const targetBottom = hasBounds ? position + bounds.y + bounds.height : null;
  const offscreenDirection =
    targetBottom !== null && targetBottom <= viewportTop
      ? "up"
      : targetTop !== null && targetTop >= viewportBottom
        ? "down"
        : index < state.start
          ? "up"
          : index > state.end || (Number.isFinite(position) && position >= viewportBottom)
            ? "down"
            : null;
  const edgeIndex = offscreenDirection === "up" ? state.start : state.end;
  return resolveLastUserMessageDirection({
    viewportTop,
    viewportBottom,
    targetTop,
    targetBottom,
    distanceMeasured:
      hasBounds &&
      !crossesHistoryGap(input.gapRowKeys ?? [], state.indexByKey, index, edgeIndex) &&
      measuredBetween(state, index, edgeIndex),
    offscreenDirection,
  });
}

function measuredBetween(state: Pick<ListState, "sizeAtIndex">, a: number, b: number) {
  // Cap the cache walk. A distant row can use its direction even after a long reading session.
  if (b < 0 || Math.abs(a - b) > 64) return false;
  for (let index = Math.min(a, b); index <= Math.max(a, b); index++) {
    if (!Number.isFinite(state.sizeAtIndex(index))) return false;
  }
  return true;
}

export const LAST_USER_MESSAGE_TOP_GAP = 4;

export function lastUserMessageViewOffset(input: {
  readonly topInset: number;
  readonly nativeTopInset: boolean;
  readonly messageY: number;
  readonly rowOffsetInViewport: number;
  readonly distanceFromEnd: number;
}) {
  const targetDelta =
    input.rowOffsetInViewport + input.messageY - input.topInset - LAST_USER_MESSAGE_TOP_GAP;
  const clampCorrection = Math.max(0, targetDelta - input.distanceFromEnd);
  return (
    (input.nativeTopInset ? 0 : input.topInset) +
    LAST_USER_MESSAGE_TOP_GAP -
    input.messageY +
    clampCorrection
  );
}

export function lastUserMessageShouldResumeFollow(distanceFromEnd: number) {
  return distanceFromEnd <= 1;
}
