import { lastUserMessageHistoryRange } from "@t3tools/client-runtime/state/last-user-message";
import { useGT } from "gt-react-native";
import {
  type ReactNode,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { AccessibilityInfo, type LayoutChangeEvent, View } from "react-native";
import { runOnJS, useAnimatedReaction } from "react-native-reanimated";
import { useStableCallback } from "../../lib/useStableCallback";
import {
  lastUserMessageShouldResumeFollow,
  lastUserMessageViewOffset,
  lastUserMessageViewport,
  nativeLastUserMessageDirection,
  type LastUserMessageBounds,
} from "./lastUserMessageNavigation";
import type { GroupedThreadFeedRow } from "./pending-thread-feed";
import type { ThreadFeedProps } from "./threadFeedProps";

const HIGHLIGHT_MS = 1400;

function LastUserMessageRow(props: {
  readonly onLayout?: (event: LayoutChangeEvent) => void;
  readonly highlighted: boolean;
  readonly children: ReactNode;
}) {
  return (
    <View onLayout={props.onLayout}>
      {props.children}
      {props.highlighted ? (
        <View
          pointerEvents="none"
          className="absolute inset-0 rounded-2xl border-2 border-primary/60"
        />
      ) : null}
    </View>
  );
}

export function useNativeLastUserMessage(input: {
  readonly props: Pick<
    ThreadFeedProps,
    | "listRef"
    | "lastUserMessage"
    | "historyControls"
    | "contentInsetEndAdjustment"
    | "jumpToMessageId"
  >;
  readonly ready: boolean;
  readonly available: boolean;
  readonly groupedFeed: ReadonlyArray<GroupedThreadFeedRow>;
  readonly historyGapRows: ReadonlyMap<string | null, ReadonlyArray<string>>;
  readonly topInset: number;
  readonly nativeTopInset: boolean;
  readonly onMetricsChange: () => void;
}) {
  const gt = useGT();
  const { props, topInset, nativeTopInset, ready, available, onMetricsChange } = input;
  const { listRef, lastUserMessage, historyControls, contentInsetEndAdjustment } = props;
  const popoverInset = lastUserMessage?.popoverInset;
  const target = lastUserMessage?.target ?? null;
  const request = lastUserMessage?.jump ?? null;
  const rowKey = target?.messageId ?? null;
  const history = historyControls?.lastUserMessageHistory;
  const gapSeam =
    target && history ? lastUserMessageHistoryRange(target, history).gapSeamItemId : undefined;
  const seamRowKey =
    gapSeam === undefined
      ? undefined
      : [...input.historyGapRows].find(([, seams]) => seams.includes(gapSeam))?.[0];
  const positionKey =
    ready &&
    available &&
    request !== null &&
    rowKey === request.target.messageId &&
    input.groupedFeed.some((row) => row.id === rowKey)
      ? rowKey
      : null;
  const positionOwned = positionKey !== null;
  const measuredRow = useRef<{
    readonly key: string;
    readonly bounds: LastUserMessageBounds;
  } | null>(null);
  const lastDirection = useRef<{
    readonly key: string;
    readonly direction: ReturnType<typeof nativeLastUserMessageDirection>;
  } | null>(null);
  const [highlightedRow, setHighlightedRow] = useState<string | null>(null);
  const highlightTimeout = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reportDirection = useStableCallback(() => {
    if (lastUserMessage === undefined || target === null || rowKey === null) return;
    const list = listRef.current;
    const state = ready && available ? list?.getState() : undefined;
    let direction: ReturnType<typeof nativeLastUserMessageDirection> = null;
    if (state && list) {
      const viewport = lastUserMessageViewport(
        state.scrollLength,
        topInset,
        contentInsetEndAdjustment.get() + (popoverInset?.get() ?? 0) + lastUserMessage.bottomInset,
        lastUserMessage.keyboardInset,
      );
      const anchor = viewport !== null ? list.anchorVisibleContent({ hold: false }) : undefined;
      if (anchor) {
        const destination =
          state.indexByKey(rowKey) !== undefined
            ? {
                kind: "row" as const,
                key: rowKey,
                bounds:
                  measuredRow.current?.key === rowKey ? measuredRow.current.bounds : undefined,
              }
            : seamRowKey !== undefined
              ? { kind: "gap" as const, seamRowKey }
              : historyControls?.hasMoreHistory &&
                  (history?.topSeam === undefined || target.ordinal < history.topSeam.ordinal)
                ? { kind: "top" as const }
                : null;
        if (destination)
          direction = nativeLastUserMessageDirection({
            state,
            viewport,
            anchor,
            destination,
            gapRowKeys: input.historyGapRows.keys(),
          });
      }
    }
    if (
      lastDirection.current?.key === target.sourceItemId &&
      lastDirection.current.direction === direction
    )
      return;
    lastDirection.current = { key: target.sourceItemId, direction };
    lastUserMessage.onDirectionChange(target.sourceItemId, direction);
  });
  const directionFrame = useRef<number | null>(null);
  const scheduleDirection = useStableCallback(() => {
    if (target === null || directionFrame.current !== null) return;
    directionFrame.current = requestAnimationFrame(() => {
      directionFrame.current = null;
      reportDirection();
    });
  });
  const trackCoverage = target !== null && available && ready;
  useAnimatedReaction(
    () =>
      trackCoverage
        ? Math.round(contentInsetEndAdjustment.value + (popoverInset?.value ?? 0))
        : null,
    (inset, previous) => {
      if (inset !== null && inset !== previous) runOnJS(scheduleDirection)();
    },
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- updates direction after native list layout and measurement changes
  useLayoutEffect(() => {
    const state = trackCoverage ? listRef.current?.getState() : undefined;
    const stops = [
      state?.listen("lastPositionUpdate", scheduleDirection),
      state?.listen("headerSize", scheduleDirection),
      state?.listen("footerSize", scheduleDirection),
    ];
    return () => {
      for (const stop of stops) stop?.();
      if (directionFrame.current !== null) cancelAnimationFrame(directionFrame.current);
      directionFrame.current = null;
    };
  }, [listRef, scheduleDirection, trackCoverage]);
  /* oxlint-disable react/exhaustive-effect-dependencies -- Native geometry changes invalidate the stable direction callback. */
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refreshes direction when coverage, target, or a skipped interval changes
  useLayoutEffect(() => {
    scheduleDirection();
  }, [
    scheduleDirection,
    target,
    available,
    ready,
    topInset,
    lastUserMessage?.bottomInset,
    lastUserMessage?.keyboardInset,
    history,
    seamRowKey,
  ]);
  /* oxlint-enable react/exhaustive-effect-dependencies */
  const onMessageLayout = (event: LayoutChangeEvent) => {
    if (rowKey === null) return;
    const { y, height } = event.nativeEvent.layout;
    measuredRow.current = { key: rowKey, bounds: { y, height } };
    scheduleDirection();
  };
  const showLanding = useEffectEvent((key: string) => {
    if (highlightTimeout.current !== null) clearTimeout(highlightTimeout.current);
    setHighlightedRow(key);
    highlightTimeout.current = setTimeout(() => setHighlightedRow(null), HIGHLIGHT_MS);
    AccessibilityInfo.announceForAccessibility(gt`Last user message`);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the jump highlight timer with the feed
  useEffect(
    () => () => {
      if (highlightTimeout.current !== null) clearTimeout(highlightTimeout.current);
    },
    [],
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- yields when the feed loses native focus or opens a modal
  useLayoutEffect(() => {
    if (!available && request !== null) lastUserMessage?.onCancel();
  }, [available, lastUserMessage, request]);

  const land = useEffectEvent(
    (key: string, jump: NonNullable<typeof request>, viewportTop: number, nativeInset: boolean) => {
      const list = listRef.current;
      if (!list || !jump.isCurrent()) return;
      let frame: number | null = null;
      let disposed = false;
      const current = () => !disposed && listRef.current === list && jump.isCurrent();
      const align = () => {
        const bounds = measuredRow.current?.key === key ? measuredRow.current.bounds : undefined;
        const anchor = list.anchorVisibleContent({ key, hold: false });
        const viewOffset = lastUserMessageViewOffset({
          topInset: viewportTop,
          nativeTopInset: nativeInset,
          messageY: bounds?.y ?? 0,
          rowOffsetInViewport: -(anchor?.offset ?? 0),
          distanceFromEnd: list.getState().distanceFromEnd,
        });
        return list.scrollToKey({ key, viewPosition: 0, viewOffset, animated: false });
      };
      void align().then(
        () => {
          if (!current()) return;
          frame = requestAnimationFrame(() => {
            if (!current()) return;
            // The first scroll mounts the destination. Align again with its measured message bounds.
            void align().then(
              () => {
                if (!current()) return;
                if (measuredRow.current?.key === key) showLanding(key);
                jump.finish();
              },
              () => {
                if (current()) jump.finish();
              },
            );
          });
        },
        () => {
          if (current()) jump.finish();
        },
      );
      return () => {
        disposed = true;
        if (frame !== null) cancelAnimationFrame(frame);
      };
    },
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- positions a committed native row while the request owns the scroll
  useEffect(() => {
    if (request !== null && positionKey !== null)
      return land(positionKey, request, topInset, nativeTopInset);
  }, [positionKey, request, topInset, nativeTopInset]);

  const previousRequest = useRef<typeof request>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reconciles the native follow state after lifting the positioning override
  useLayoutEffect(() => {
    const previous = previousRequest.current;
    previousRequest.current = request;
    if (previous === null || request !== null) return;
    const list = listRef.current;
    if (
      list &&
      !props.jumpToMessageId &&
      previous.mayResumeFollow() &&
      lastUserMessageShouldResumeFollow(list.getState().distanceFromEnd)
    ) {
      void list.scrollToEnd({ animated: false });
    }
    onMetricsChange();
  }, [onMetricsChange, listRef, props.jumpToMessageId, request]);

  const renderMessageTarget = (key: string, content: ReactNode) => (
    <LastUserMessageRow
      onLayout={key === rowKey ? onMessageLayout : undefined}
      highlighted={key === highlightedRow}
    >
      {content}
    </LastUserMessageRow>
  );
  return {
    rowKey,
    positionKey,
    positionOwned,
    highlightedRow,
    renderMessageTarget,
    scheduleDirection,
  };
}
