import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { deriveThreadWorkLogSizing } from "../../lib/layout";
import {
  isContextCompactionActivityGroup,
  isContextHandoffActivityGroup,
} from "@t3tools/client-runtime/work-log/thread-feed";
import {
  collapsedWorkLogHeight,
  joinedWorkGroupHeight,
  WORK_GROUP_TOGGLE_HEIGHT,
} from "./thread-work-log";
import { type GroupedThreadFeedRow, type ThreadFeedRow } from "./pending-thread-feed";
import {
  resolveThreadFeedReflowAnchor,
  type ThreadFeedReflowAnchor,
} from "./thread-feed-scroll-position";

const REFLOW_ANCHOR_TTL_MS = 1_000;
import { resolveThreadFeedFixedItemSize } from "./thread-feed-item-size";
import { htmlRenderFrameHeight } from "@t3tools/shared/htmlRender";
import { htmlRenderRowHeight } from "./HtmlRenderWebView";
import { type ThreadFeedProps } from "./threadFeedProps";

export function useThreadFeedRowSizing(input: {
  readonly listRef: ThreadFeedProps["listRef"];
  readonly gapSeamsByRow: ReadonlyMap<string | null, ReadonlyArray<string>>;
  readonly gapRowsKey: string;
  readonly contentWidth: number;
  readonly anchorTopInset: number;
  readonly groupedFeed: ReadonlyArray<GroupedThreadFeedRow>;
  readonly positionOwned: boolean;
  readonly presentedFeed: ReadonlyArray<ThreadFeedRow>;
  readonly workRowSizing: ReturnType<typeof deriveThreadWorkLogSizing>;
  readonly expandedWorkRows: Record<string, boolean>;
  readonly expandedWorkRowHeights: Map<string, number>;
  readonly setupAnchorIndex: number;
}) {
  const {
    listRef,
    gapSeamsByRow,
    gapRowsKey,
    contentWidth,
    anchorTopInset,
    groupedFeed,
    positionOwned,
    presentedFeed,
    workRowSizing,
    expandedWorkRows,
    expandedWorkRowHeights,
    setupAnchorIndex,
  } = input;
  // Without this, every row above the viewport is assumed to be
  // estimatedItemSize tall, and scrolling up through unmeasured content
  // corrects each row's height as it mounts — the feed visibly jumps.
  const getFixedItemSize = (entry: ThreadFeedRow, index: number) => {
    if (gapSeamsByRow.has(entry.id)) return undefined;
    if (entry.type === "guest-pending") return undefined;
    if (entry.type === "pending-fold") {
      return workRowSizing.fixedRowHeight === undefined
        ? undefined
        : resolveThreadFeedFixedItemSize("run-fold");
    }
    if (entry.type === "html-render") {
      return htmlRenderRowHeight(htmlRenderFrameHeight(entry.render, contentWidth));
    }
    if (workRowSizing.fixedRowHeight === undefined) {
      return undefined;
    }
    switch (entry.type) {
      case "run-fold":
        if (entry.agents || entry.agentsOnly || entry.deferredWorkItemIds?.length) return undefined;
        return resolveThreadFeedFixedItemSize(entry.type);
      case "work-toggle":
        return entry.thought || entry.streamingThoughtItemId ? undefined : WORK_GROUP_TOGGLE_HEIGHT;
      case "thinking":
        return WORK_GROUP_TOGGLE_HEIGHT;
      case "activity-group":
        if (entry.activities[0]?.projectedItem.item.type === "subagent") {
          return undefined;
        }
        if (isContextCompactionActivityGroup(entry) || isContextHandoffActivityGroup(entry)) {
          return undefined;
        }
        // The nested list can still be showing its expanded height during a collapse, so it is
        // measured. Until then, the list would guess a new group's height from earlier groups.
        if (entry.activities[0]?.groupedToolDetail) {
          return index === setupAnchorIndex
            ? undefined
            : joinedWorkGroupHeight(
                entry.activities,
                expandedWorkRows,
                expandedWorkRowHeights,
                workRowSizing.estimatedRowHeight,
                entry.continuesWorkLog,
              );
        }
        return entry.activities.some(
          (activity) => activity.prominent || expandedWorkRows[activity.id],
        )
          ? undefined
          : collapsedWorkLogHeight(entry.activities, entry.continuesWorkLog);
      default:
        return undefined;
    }
  };
  // Row geometry inputs mostly arrive as props with no handler here. LegendList
  // reads getFixedItemSize only when it renders, so its size cache is cleared
  // after the commit that hands it rows at the new geometry; clearing earlier
  // re-caches old sizes.
  const { textSizeKey } = workRowSizing;
  const hasHtmlRenders = presentedFeed.some((entry) => entry.type === "html-render");
  const reflowAnchorRef = useRef<
    (ThreadFeedReflowAnchor & { readonly rowTopOffset: number }) | null
  >(null);
  const reflowFrameRef = useRef<number | null>(null);
  const reflowScrollRef = useRef<ThreadFeedReflowAnchor | null>(null);
  const reflowSettleFrameRef = useRef<number | null>(null);
  const cancelReflow = useCallback(() => {
    reflowAnchorRef.current = null;
    reflowScrollRef.current = null;
    if (reflowSettleFrameRef.current !== null) {
      cancelAnimationFrame(reflowSettleFrameRef.current);
      reflowSettleFrameRef.current = null;
    }
  }, []);
  const isReflowPending = () =>
    reflowAnchorRef.current !== null || reflowScrollRef.current !== null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels an uncommitted scroll correction on unmount
  useEffect(
    () => () => {
      if (reflowFrameRef.current !== null) cancelAnimationFrame(reflowFrameRef.current);
      cancelReflow();
    },
    [cancelReflow],
  );
  const previousRowGeometry = useRef({ textSizeKey, contentWidth, gapRowsKey });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears LegendList size caches after the commit that brings new row geometry
  useLayoutEffect(() => {
    if (positionOwned) cancelReflow();
    const previous = previousRowGeometry.current;
    if (
      previous.textSizeKey === textSizeKey &&
      previous.contentWidth === contentWidth &&
      previous.gapRowsKey === gapRowsKey
    )
      return;
    previousRowGeometry.current = { textSizeKey, contentWidth, gapRowsKey };
    const list = listRef.current;
    // Rows re-wrap, so MVCP's hold on the first visible row's top would let a long message above
    // the reading line move the passage being read. Take the row under the line while the list
    // still has the old sizes, and put the same part of it back on the line once it re-measures.
    reflowAnchorRef.current = null;
    let reflowAnchor: ThreadFeedReflowAnchor | undefined;
    if (
      list &&
      !positionOwned &&
      (previous.textSizeKey !== textSizeKey || previous.contentWidth !== contentWidth)
    ) {
      const state = list.getState();
      const first =
        state.isFollowingEnd || state.isAtEnd || state.isAtStart
          ? undefined
          : list.anchorVisibleContent({ hold: false });
      const firstPosition = first && state.positionByKey(first.key);
      if (first && firstPosition !== undefined) {
        const readingLine = anchorTopInset + (state.scrollLength - anchorTopInset) / 2;
        reflowAnchor = resolveThreadFeedReflowAnchor(
          groupedFeed,
          state,
          firstPosition + first.offset + readingLine,
        );
      }
    }
    if (
      previous.textSizeKey !== textSizeKey ||
      previous.gapRowsKey !== gapRowsKey ||
      hasHtmlRenders
    ) {
      list?.clearCaches({ mode: "sizes" });
    }
    if (list && reflowAnchor) {
      list.anchorVisibleContent({ key: reflowAnchor.key });
      const state = list.getState();
      const position = state.positionByKey(reflowAnchor.key);
      if (position !== undefined) {
        const anchor = { ...reflowAnchor, rowTopOffset: state.scroll - position };
        reflowAnchorRef.current = anchor;
        // A row whose height did not change never reports; don't let a later change use this anchor.
        setTimeout(() => {
          if (reflowAnchorRef.current === anchor) reflowAnchorRef.current = null;
        }, REFLOW_ANCHOR_TTL_MS);
      }
    }
  }, [
    textSizeKey,
    contentWidth,
    hasHtmlRenders,
    gapRowsKey,
    listRef,
    previousRowGeometry,
    anchorTopInset,
    groupedFeed,
    positionOwned,
    cancelReflow,
  ]);

  const correctReflowPosition = (itemKey: string) => {
    const reflowAnchor = reflowAnchorRef.current;
    if (positionOwned || reflowAnchor?.key !== itemKey) return;
    // Positions update after this callback; correct once the batch has settled.
    if (reflowFrameRef.current !== null) cancelAnimationFrame(reflowFrameRef.current);
    reflowFrameRef.current = requestAnimationFrame(() => {
      reflowFrameRef.current = null;
      const list = listRef.current;
      if (reflowAnchorRef.current !== reflowAnchor || !list) return;
      reflowAnchorRef.current = null;
      const state = list.getState();
      const position = state.positionByKey(reflowAnchor.key);
      const size = state.sizes.get(reflowAnchor.key);
      if (position === undefined || size === undefined) return;
      reflowScrollRef.current = reflowAnchor;
      if (reflowSettleFrameRef.current !== null) {
        cancelAnimationFrame(reflowSettleFrameRef.current);
        reflowSettleFrameRef.current = null;
      }
      void Promise.resolve(
        list.scrollToOffset({
          offset:
            position + reflowAnchor.rowTopOffset + reflowAnchor.ratio * (size - reflowAnchor.size),
          animated: false,
        }),
      ).finally(() => {
        if (reflowScrollRef.current !== reflowAnchor) return;
        reflowSettleFrameRef.current = requestAnimationFrame(() => {
          reflowSettleFrameRef.current = null;
          if (reflowScrollRef.current === reflowAnchor) reflowScrollRef.current = null;
        });
      });
    });
  };
  return { getFixedItemSize, correctReflowPosition, cancelReflow, isReflowPending };
}
