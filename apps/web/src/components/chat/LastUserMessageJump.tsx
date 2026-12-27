import type { OrchestrationV2LastUserMessageTarget } from "@t3tools/contracts/orchestrationV2";
import {
  crossesHistoryGap,
  lastUserMessageHistoryRange,
  resolveLastUserMessageDirection,
  type LastUserMessageDirection,
} from "@t3tools/client-runtime/state/last-user-message";
import {
  historyGapSeamsByRow,
  type ThreadHistoryMeta,
} from "@t3tools/client-runtime/state/threads";
import type { LegendListRef } from "@legendapp/list/react";
import { useGT } from "gt-react";
import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { useStableCallback } from "~/hooks/useStableCallback";
import { observeResize } from "~/lib/observeResize";
import { resolveScrollToEndClearance } from "../composerFooterLayout";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  resolveTimelineIsAtEnd,
  timelineRowHistoryEndOrdinal,
  type MessagesTimelineRow,
} from "./MessagesTimeline.logic";
import { getTimelinePageScrollDistancePx } from "./pageScrollController";
import { CHAT_TIMELINE_ANCHOR_OFFSET } from "./timelineScrollAnchoring";
import type { TimelineViewport } from "./timelineViewport";
import { measuredEndOffset, settleListScroll } from "./useTimelinePositionRestore";

const BUTTON_WIDTH = 32;
const BUBBLE_PATH =
  "M8 3h8a5 5 0 0 1 5 5v4a5 5 0 0 1-5 5v4l-4.5-4H8a5 5 0 0 1-5-5V8a5 5 0 0 1 5-5z";

export interface LastUserMessageJumpOptions {
  readonly target: OrchestrationV2LastUserMessageTarget;
  readonly composerOverlay: HTMLElement | null;
  readonly history: ThreadHistoryMeta;
  readonly onLoad: (target: OrchestrationV2LastUserMessageTarget) => Promise<boolean>;
  readonly onSettled: (atEnd: boolean) => void;
}

interface ButtonPosition {
  readonly target: OrchestrationV2LastUserMessageTarget;
  readonly threadKey: string;
  readonly direction: LastUserMessageDirection;
  readonly right: number;
  readonly bottom: number;
}

interface Request {
  readonly target: OrchestrationV2LastUserMessageTarget;
  readonly threadKey: string;
  readonly focus: boolean;
  readonly abort: AbortController;
}

function positionButton(
  overlay: HTMLElement,
  viewportBounds: DOMRect,
): Pick<ButtonPosition, "right" | "bottom"> {
  const outer = overlay.getBoundingClientRect();
  const stack = overlay.querySelector<HTMLElement>("[data-chat-composer-stack]");
  const surface = overlay.querySelector<HTMLElement>("[data-chat-composer-main-surface]");
  const rightEdge = Math.min(
    stack?.getBoundingClientRect().right ?? outer.right - 12,
    viewportBounds.right - 8,
  );
  const clearance = surface
    ? resolveScrollToEndClearance({
        overlayHeight: Math.max(0, viewportBounds.bottom - outer.top),
        mainSurfaceTop: surface.getBoundingClientRect().top,
        button: { left: rightEdge - BUTTON_WIDTH, right: rightEdge },
        attachments: Array.from(
          overlay.querySelectorAll<HTMLElement>('[data-composer-banner-surface="attached"]'),
          (element) => element.getBoundingClientRect(),
        ),
      })
    : viewportBounds.bottom - outer.top;
  return {
    right: Math.max(0, Math.round(viewportBounds.right - rightEdge)),
    bottom: Math.max(0, Math.ceil(clearance)) + 8,
  };
}

function measureDirection(input: {
  readonly list: LegendListRef;
  readonly viewportBounds: DOMRect;
  readonly viewportBottom: number;
  readonly rowKey: string | null;
  readonly gapKey: string | null | undefined;
  readonly historyGapRows: ReadonlyMap<string | null, ReadonlyArray<string>>;
}): LastUserMessageDirection | null {
  const { list, viewportBounds, viewportBottom, rowKey, gapKey, historyGapRows } = input;
  const state = list.getState();
  const index = rowKey === null ? undefined : state.indexByKey(rowKey);
  const near = state.startBuffered;
  const reference = near >= 0 ? state.elementAtIndex(near) : undefined;
  const refPosition = reference ? state.positionAtIndex(near) : undefined;
  const correction =
    reference && refPosition !== undefined
      ? reference.getBoundingClientRect().top - refPosition
      : viewportBounds.top - state.scroll;
  if (index === undefined) {
    if (gapKey === undefined) return "up";
    if (gapKey === null) {
      const last = state.data.length - 1;
      const footerTop = state.positionAtIndex(last) + state.sizeAtIndex(last) + correction;
      return footerTop <= viewportBounds.top ? "up" : "down";
    }
    const seam = state.indexByKey(gapKey);
    if (seam === undefined) return "down";
    // The gap affordance appears directly before its seam row.
    return state.start < seam && state.positionAtIndex(seam) + correction > viewportBounds.top
      ? "down"
      : "up";
  }
  const row = state.elementAtIndex(index);
  const bounds = row?.getBoundingClientRect();
  const top = bounds?.top ?? state.positionAtIndex(index) + correction;
  const bottom = bounds?.bottom ?? top + state.sizeAtIndex(index);
  if (!Number.isFinite(top) || !Number.isFinite(bottom)) {
    // LegendList has no size for rows it has never measured.
    if (state.start >= 0 && index < state.start) return "up";
    return top >= viewportBottom || (state.end >= 0 && index > state.end) ? "down" : null;
  }
  const direction = bottom <= viewportBounds.top ? "up" : top >= viewportBottom ? "down" : null;
  if (direction === null) return null;
  const nearEdge = direction === "up" ? state.start : state.end;
  const first = Math.min(nearEdge, index);
  const last = Math.max(nearEdge, index);
  let distanceMeasured =
    first >= state.startBuffered &&
    last <= state.endBuffered &&
    first >= 0 &&
    !crossesHistoryGap(historyGapRows.keys(), state.indexByKey, first, last);
  if (distanceMeasured) {
    for (let current = first; current <= last; current++) {
      const item = state.data[current] as MessagesTimelineRow | undefined;
      if (item === undefined || !state.sizes.has(item.id)) {
        distanceMeasured = false;
        break;
      }
    }
  }
  return resolveLastUserMessageDirection({
    viewportTop: viewportBounds.top,
    viewportBottom,
    targetTop: bounds || distanceMeasured ? top : null,
    targetBottom: bounds || distanceMeasured ? bottom : null,
    distanceMeasured,
    offscreenDirection: direction,
  });
}

export function useLastUserMessageJump({
  options,
  rows,
  threadKey,
  ready,
  listRef,
  viewportRef,
  viewportElement,
}: {
  readonly options: LastUserMessageJumpOptions | null;
  readonly rows: ReadonlyArray<MessagesTimelineRow>;
  readonly threadKey: string;
  readonly ready: boolean;
  readonly listRef: RefObject<LegendListRef | null>;
  readonly viewportRef: RefObject<TimelineViewport | null>;
  readonly viewportElement: HTMLElement | null;
}) {
  const [position, setPosition] = useState<ButtonPosition | null>(null);
  const [request, setRequest] = useState<Request | null>(null);
  const activation = useRef<Request | null>(null);
  const target = options?.target;
  const rowKey =
    target === undefined
      ? null
      : (rows.find(
          (row) =>
            row.kind === "message" &&
            row.message.role === "user" &&
            row.message.id === target.messageId,
        )?.id ?? null);
  const gapsByRow = historyGapSeamsByRow(options?.history.gaps, rows, timelineRowHistoryEndOrdinal);
  const gapSeamId =
    rowKey === null && options !== null
      ? lastUserMessageHistoryRange(options.target, options.history).gapSeamItemId
      : undefined;
  const gapRow =
    gapSeamId === undefined
      ? undefined
      : [...gapsByRow].find(([, seams]) => seams.includes(gapSeamId))?.[0];
  const active =
    request !== null &&
    request.threadKey === threadKey &&
    request.target.messageId === target?.messageId
      ? request
      : null;
  const composer = options?.composerOverlay ?? null;

  const refresh = useStableCallback(() => {
    const list = listRef.current;
    const scrollNode = list?.getScrollableNode();
    if (
      !list ||
      !scrollNode ||
      !composer ||
      !ready ||
      !target ||
      list.getState().data !== rows ||
      !options
    ) {
      setPosition(null);
      return;
    }
    const bounds = scrollNode.getBoundingClientRect();
    const bottom = Math.min(bounds.bottom, composer.getBoundingClientRect().top);
    const direction =
      bottom <= bounds.top
        ? null
        : measureDirection({
            list,
            viewportBounds: bounds,
            viewportBottom: bottom,
            rowKey,
            gapKey: gapRow,
            historyGapRows: gapsByRow,
          });
    if (direction === null) {
      if (activation.current === null) setPosition(null);
      return;
    }
    const layout = positionButton(composer, bounds);
    setPosition((current) =>
      current?.target === target &&
      current.threadKey === threadKey &&
      current.direction === direction &&
      current.bottom === layout.bottom &&
      current.right === layout.right
        ? current
        : { target, threadKey, direction, ...layout },
    );
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scroll geometry and banner clearance come from the mounted list and composer
  useLayoutEffect(() => {
    refresh();
    const stack = composer?.querySelector<HTMLElement>("[data-chat-composer-stack]");
    const elements = [composer, stack, viewportElement].filter(
      (element): element is HTMLElement => element != null,
    );
    return elements.length === 0 ? undefined : observeResize(elements, refresh);
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- remeasure when a new target, gap or settled visit reaches the existing list
  }, [composer, ready, refresh, rowKey, gapRow, target, threadKey, viewportElement]);

  const finish = useStableCallback((current: Request) => {
    current.abort.abort();
    if (activation.current !== current) return;
    activation.current = null;
    setRequest(null);
    const state = listRef.current?.getState();
    const atEnd = resolveTimelineIsAtEnd(state);
    if (current.threadKey === threadKey && atEnd !== undefined) options?.onSettled(atEnd);
    refresh();
  });

  const activate = (focus: boolean) => {
    const viewport = viewportRef.current;
    if (!options || !viewport || activation.current !== null) return;
    const current = { target: options.target, threadKey, focus, abort: new AbortController() };
    viewport.navigate({ releasesFollow: true });
    const release = viewport.holdProgrammaticScroll();
    current.abort.signal.addEventListener("abort", release, { once: true });
    activation.current = current;
    setRequest(current);
    if (rowKey === null) {
      void options.onLoad(current.target).then((loaded) => {
        if (!loaded && !current.abort.signal.aborted) finish(current);
      });
    }
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- release an in-flight viewport hold when the timeline unmounts
  useLayoutEffect(() => () => activation.current?.abort.abort(), []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a jump owns a live viewport subscription until its target changes, the reader navigates, or it lands
  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (!request) return;
    if (!active || !viewport) {
      finish(request);
      return;
    }
    return viewport.subscribe(() => finish(active));
  }, [active, finish, request, viewportRef]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- land on the newly mounted row after virtual-list layout, then release the viewport
  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    const list = listRef.current;
    if (!active || !viewport || !list || rowKey === null) return;
    let disposed = false;
    const cancelled = () => disposed || active.abort.signal.aborted || listRef.current !== list;
    const findRow = (): HTMLElement | undefined => {
      const state = list.getState();
      const index = state.indexByKey(rowKey);
      return index === undefined ? undefined : state.elementAtIndex(index);
    };
    const stop = () => list.cancelScroll();
    active.abort.signal.addEventListener("abort", stop, { once: true });
    const animated = !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const anchor = CHAT_TIMELINE_ANCHOR_OFFSET;
    const clampOffset = (element: HTMLElement, offset: number) =>
      Math.max(0, Math.min(measuredEndOffset(element), offset));
    const measureLanding = (element: HTMLElement) => {
      const row = findRow();
      if (!row) return undefined;
      return clampOffset(
        element,
        element.scrollTop +
          row.getBoundingClientRect().top -
          element.getBoundingClientRect().top -
          anchor,
      );
    };
    const { scrollNode } = viewport;
    const estimateLanding = () => {
      const measured = measureLanding(scrollNode);
      if (measured !== undefined) return measured;
      const position = list.getState().positionByKey(rowKey);
      if (position === undefined) return Number.NaN;
      return clampOffset(scrollNode, position - anchor);
    };
    const scroll = (animated: boolean) =>
      list.scrollToKey({ key: rowKey, viewOffset: anchor, viewPosition: 0, animated });
    const land = async () => {
      if (!animated) return scroll(false);
      const page = getTimelinePageScrollDistancePx(scrollNode, composer, false);
      const landing = estimateLanding();
      if (page <= 0 || !Number.isFinite(landing)) return scroll(false);
      const distance = landing - scrollNode.scrollTop;
      const approach = page / 2;
      if (Math.abs(distance) > approach) {
        await list.scrollToOffset({
          offset: landing - Math.sign(distance) * approach,
          animated: false,
        });
        if (cancelled()) return;
      }
      return scroll(Math.abs(estimateLanding() - scrollNode.scrollTop) <= page);
    };
    void land().then(async () => {
      if (cancelled()) return;
      await settleListScroll(list, measureLanding, cancelled);
      if (cancelled()) return;
      const row = findRow()?.querySelector<HTMLElement>("[data-message-id]");
      if (row) {
        row.animate([{ backgroundColor: "var(--accent)" }, { backgroundColor: "transparent" }], {
          duration: animated ? 850 : 0,
        });
        if (active.focus) row.focus({ preventScroll: true });
      }
      active.abort.signal.removeEventListener("abort", stop);
      finish(active);
    });
    return () => {
      disposed = true;
      active.abort.signal.removeEventListener("abort", stop);
      list.cancelScroll();
    };
  }, [active, composer, finish, listRef, rowKey, viewportRef]);

  const button = position?.threadKey === threadKey && position.target === target ? position : null;
  return { button, positioning: active !== null, pin: active ? rowKey : null, activate, refresh };
}

export function LastUserMessageJumpButton({
  position,
  busy,
  onActivate,
}: {
  readonly position: ButtonPosition;
  readonly busy: boolean;
  readonly onActivate: (focus: boolean) => void;
}) {
  const gt = useGT();
  const label = gt`Jump to last user message`;
  const up = position.direction === "up";
  return (
    <Tooltip>
      <TooltipTrigger
        onPointerDown={(event) => event.preventDefault()}
        onClick={(event) => onActivate(event.detail === 0)}
        render={(triggerProps) => (
          <Button
            {...triggerProps}
            data-last-user-message={position.direction}
            aria-label={label}
            aria-describedby={undefined}
            aria-description={up ? gt`Above the viewport` : gt`Below the viewport`}
            aria-busy={busy || undefined}
            aria-disabled={busy || undefined}
            className="absolute z-30"
            style={{ right: position.right, bottom: position.bottom }}
            size="icon-sm"
            variant="glass"
          />
        )}
      >
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d={BUBBLE_PATH} />
          <path
            className="text-primary"
            d={up ? "M12 13.4V6.8M9.2 9.4 12 6.6l2.8 2.8" : "M12 6.6v6.6M9.2 10.6 12 13.4l2.8-2.8"}
          />
        </svg>
      </TooltipTrigger>
      <TooltipPopup aria-hidden="true" side="top">
        {label}
      </TooltipPopup>
    </Tooltip>
  );
}
