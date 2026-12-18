import {
  INITIAL_THREAD_HISTORY_AUTO_LOAD_STATE,
  transitionThreadHistoryAutoLoad,
  type ThreadHistoryAutoLoadBoundary,
  type ThreadHistoryAutoLoadGap,
  type ThreadHistoryAutoLoadState,
  type ThreadHistoryAutoLoadViewport,
} from "@t3tools/client-runtime/state/threads";
import { useEffect, useEffectEvent, useLayoutEffect, useRef } from "react";
import { Platform, type NativeScrollEvent, type NativeSyntheticEvent } from "react-native";
import { KeyboardController } from "react-native-keyboard-controller";
import { markReadAloudUserScroll, readAloudFeedScrolled } from "../read-aloud/readAloudFollow";
import type { ThreadFeedProps } from "./threadFeedProps";

// iOS interactive dismissal starts only once the finger reaches the keyboard, below the floating
// composer, so a drag toward older messages dismisses it explicitly.
const KEYBOARD_DISMISS_DRAG_DISTANCE = 16;

export function useThreadFeedHistoryAutoLoad({
  listRef,
  feedThreadKey,
  historyControls,
  leadingItemId,
  gapSeamsByRow,
  gapRowsKey,
  topInset,
  headerSizeEstimate,
  suppressed,
  isReflowPending,
}: {
  readonly listRef: ThreadFeedProps["listRef"];
  readonly feedThreadKey: string;
  readonly historyControls: ThreadFeedProps["historyControls"];
  readonly leadingItemId: string | null;
  readonly gapSeamsByRow: ReadonlyMap<string | null, readonly string[]>;
  readonly gapRowsKey: string;
  readonly topInset: number;
  readonly headerSizeEstimate: number;
  readonly suppressed: boolean;
  readonly isReflowPending: () => boolean;
}) {
  const historyAutoLoadRef = useRef<ThreadHistoryAutoLoadState>(
    INITIAL_THREAD_HISTORY_AUTO_LOAD_STATE,
  );
  const autoLoadThreadKeyRef = useRef(feedThreadKey);
  const autoLoadSettleFrameRef = useRef<number | null>(null);
  const isDraggingRef = useRef(false);
  const keyboardDismissDragOriginRef = useRef<number | null>(null);
  const headerSizeRef = useRef(headerSizeEstimate);
  const clearSettleFrame = useEffectEvent(() => {
    if (autoLoadSettleFrameRef.current === null) return;
    cancelAnimationFrame(autoLoadSettleFrameRef.current);
    autoLoadSettleFrameRef.current = null;
  });
  const dispatchHistoryAutoLoad = (
    type: "scroll" | "intent-up" | "sync" | "layout-settled",
    nativeEvent?: NativeScrollEvent,
  ) => {
    if (historyControls === undefined && historyAutoLoadRef.current.phase === "idle") {
      return;
    }
    const listState = listRef.current?.getState();
    if (!listState || listState.dataKey !== feedThreadKey) return;
    const scrollOffset = (nativeEvent?.contentOffset.y ?? listState.scroll) + topInset;
    const viewportSize = Math.max(
      0,
      (nativeEvent?.layoutMeasurement.height ?? listState.scrollLength) - topInset,
    );
    const contentSize = listState.contentLength;
    const viewport: ThreadHistoryAutoLoadViewport = {
      scrollOffset,
      viewportSize,
      contentSize,
      timestampMs: performance.now(),
      suppressed: suppressed || isReflowPending(),
    };
    const gaps: ThreadHistoryAutoLoadGap[] = [];
    if (gapSeamsByRow.size > 0 && historyControls?.onLoadGap) {
      const headerSize = headerSizeRef.current;
      for (const [rowId, seams] of gapSeamsByRow) {
        const rowPosition = rowId === null ? undefined : listState.positionByKey(rowId);
        const offset =
          rowId === null
            ? contentSize
            : rowPosition !== undefined && Number.isFinite(rowPosition)
              ? headerSize + rowPosition
              : Number.NaN;
        for (const seamItemId of seams) {
          gaps.push({ seamItemId, offset });
        }
      }
    }
    const boundary: ThreadHistoryAutoLoadBoundary = {
      hasMoreHistory: historyControls?.hasMoreHistory ?? false,
      loading: historyControls?.loading ?? false,
      error: historyControls?.error ?? null,
      leadingItemId,
      gaps,
    };
    const next = transitionThreadHistoryAutoLoad(historyAutoLoadRef.current, {
      type,
      viewport,
      boundary,
    });
    historyAutoLoadRef.current = next.state;
    if (next.effect?.type === "load" && historyControls) {
      if (next.effect.target.kind === "top") {
        historyControls.onLoadEarlier();
      } else {
        void historyControls.onLoadGap(next.effect.target.seamItemId);
      }
    }
  };
  const dispatchLayoutSettled = useEffectEvent(() => dispatchHistoryAutoLoad("layout-settled"));
  const scheduleHistoryAutoLoadSettle = useEffectEvent(() => {
    if (historyAutoLoadRef.current.phase !== "settling") return;
    clearSettleFrame();
    autoLoadSettleFrameRef.current = requestAnimationFrame(() => {
      autoLoadSettleFrameRef.current = null;
      if (historyAutoLoadRef.current.phase === "settling") {
        dispatchLayoutSettled();
      }
    });
  });
  const onScroll = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { nativeEvent } = event;
    readAloudFeedScrolled();
    const dragOrigin = keyboardDismissDragOriginRef.current;
    if (
      dragOrigin !== null &&
      dragOrigin - nativeEvent.contentOffset.y > KEYBOARD_DISMISS_DRAG_DISTANCE
    ) {
      keyboardDismissDragOriginRef.current = null;
      void KeyboardController.dismiss();
    }
    const normalizedOffset = nativeEvent.contentOffset.y + topInset;
    dispatchHistoryAutoLoad(
      isDraggingRef.current && normalizedOffset < -1 ? "intent-up" : "scroll",
      nativeEvent,
    );
  };
  const onScrollBeginDrag = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    isDraggingRef.current = true;
    keyboardDismissDragOriginRef.current =
      Platform.OS === "ios" && KeyboardController.isVisible()
        ? event.nativeEvent.contentOffset.y
        : null;
    markReadAloudUserScroll();
  };
  const onScrollEndDrag = () => {
    isDraggingRef.current = false;
    keyboardDismissDragOriginRef.current = null;
  };
  const onHeaderSizeChange = (size: number) => {
    if (Number.isFinite(size)) headerSizeRef.current = size;
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- waits for list geometry to settle between prefetches
  useLayoutEffect(() => {
    const state = listRef.current?.getState();
    if (!state) return;
    const stop = state.listen("totalSize", () => scheduleHistoryAutoLoadSettle());
    return stop;
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- A new feed key rebinds the listener even when the ref object stays the same.
  }, [listRef, feedThreadKey]);

  const hasMore = historyControls?.hasMoreHistory ?? false;
  const loading = historyControls?.loading ?? false;
  const error = historyControls?.error ?? null;
  const syncHistoryAutoLoad = useEffectEvent(() => {
    if (autoLoadThreadKeyRef.current !== feedThreadKey) {
      autoLoadThreadKeyRef.current = feedThreadKey;
      historyAutoLoadRef.current = INITIAL_THREAD_HISTORY_AUTO_LOAD_STATE;
      headerSizeRef.current = headerSizeEstimate;
      onScrollEndDrag();
      clearSettleFrame();
    }
    dispatchHistoryAutoLoad("sync");
    if (historyAutoLoadRef.current.phase === "settling") scheduleHistoryAutoLoadSettle();
    else clearSettleFrame();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- syncs the imperative prefetch state with the list and history boundaries
  useEffect(() => {
    syncHistoryAutoLoad();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Boundary changes trigger sync while the Effect Event reads the latest geometry.
  }, [feedThreadKey, gapRowsKey, suppressed, error, hasMore, leadingItemId, loading]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels a scheduled prefetch when the list unmounts
  useEffect(() => () => clearSettleFrame(), []);

  return { onScroll, onScrollBeginDrag, onScrollEndDrag, onHeaderSizeChange };
}
