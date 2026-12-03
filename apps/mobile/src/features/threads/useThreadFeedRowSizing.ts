import { useLayoutEffect, useRef } from "react";
import { deriveThreadWorkLogSizing } from "../../lib/layout";
import {
  isContextCompactionActivityGroup,
  isContextHandoffActivityGroup,
} from "../../lib/threadActivity";
import { collapsedWorkLogHeight, WORK_GROUP_TOGGLE_HEIGHT } from "./thread-work-log";
import { type ThreadFeedRow } from "./pending-thread-feed";
import { resolveThreadFeedFixedItemSize } from "./thread-feed-item-size";
import { htmlRenderFrameHeight } from "@t3tools/shared/htmlRender";
import { htmlRenderRowHeight } from "./HtmlRenderWebView";
import { type ThreadFeedProps } from "./threadFeedProps";

export function useThreadFeedRowSizing(input: {
  readonly listRef: ThreadFeedProps["listRef"];
  readonly gapSeamsByRow: ReadonlyMap<string | null, ReadonlyArray<string>>;
  readonly gapRowsKey: string;
  readonly contentWidth: number;
  readonly presentedFeed: ReadonlyArray<ThreadFeedRow>;
  readonly workRowSizing: ReturnType<typeof deriveThreadWorkLogSizing>;
  readonly expandedWorkRows: Record<string, boolean>;
}) {
  const {
    listRef,
    gapSeamsByRow,
    gapRowsKey,
    contentWidth,
    presentedFeed,
    workRowSizing,
    expandedWorkRows,
  } = input;
  // Without this, every row above the viewport is assumed to be
  // estimatedItemSize tall, and scrolling up through unmeasured content
  // corrects each row's height as it mounts — the feed visibly jumps.
  const getFixedItemSize = (entry: ThreadFeedRow) => {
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
        return resolveThreadFeedFixedItemSize(entry.type);
      case "work-toggle":
        return entry.thought ? undefined : WORK_GROUP_TOGGLE_HEIGHT;
      case "thinking":
        return WORK_GROUP_TOGGLE_HEIGHT;
      case "activity-group":
        if (entry.activities[0]?.projectedItem.item.type === "subagent") {
          return undefined;
        }
        if (isContextCompactionActivityGroup(entry) || isContextHandoffActivityGroup(entry)) {
          return undefined;
        }
        if (
          entry.activities[0]?.groupedToolDetail &&
          entry.activities.every((activity) => activity.workEntry.itemType === "reasoning")
        ) {
          return undefined;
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
  const previousRowGeometry = useRef({ textSizeKey, contentWidth, gapRowsKey });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears LegendList size caches after the commit that brings new row geometry
  useLayoutEffect(() => {
    const previous = previousRowGeometry.current;
    if (
      previous.textSizeKey === textSizeKey &&
      previous.contentWidth === contentWidth &&
      previous.gapRowsKey === gapRowsKey
    )
      return;
    previousRowGeometry.current = { textSizeKey, contentWidth, gapRowsKey };
    if (
      previous.textSizeKey !== textSizeKey ||
      previous.gapRowsKey !== gapRowsKey ||
      hasHtmlRenders
    ) {
      listRef.current?.clearCaches({ mode: "sizes" });
    }
  }, [textSizeKey, contentWidth, hasHtmlRenders, gapRowsKey, listRef, previousRowGeometry]);
  return getFixedItemSize;
}
