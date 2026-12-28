import { captureDisclosurePositions, disclosureRowOffset } from "./threadFeedDisclosurePositions";
import { type LegendListRef } from "@legendapp/list/react-native";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { useReduceMotionEnabled } from "../../lib/appState";
import Animated from "react-native-reanimated";
import { THREAD_DISCLOSURE_TRANSITION_MS } from "./thread-work-log";
import { type GroupedThreadFeedRow } from "./pending-thread-feed";
import { type ThreadFeedProps } from "./threadFeedProps";

type DisclosureLayout = NonNullable<ReturnType<typeof captureDisclosurePositions>> & {
  list: LegendListRef;
  playing: boolean;
};
const DISCLOSURE_DETAIL_DELAY_MS = 135;
const DISCLOSURE_DETAIL_FADE_MS = 70;
const unsubscribeNothing = () => {};

export function DisclosureRow(props: {
  itemKey: string;
  index: number;
  layout: DisclosureLayout | null;
  dimmed?: boolean;
  children: ReactNode;
}) {
  const { itemKey, layout } = props;
  const previous = layout?.positions.get(itemKey);
  const subscribe = useCallback(
    (notify: () => void) => {
      if (!layout || layout.playing || previous === undefined) return unsubscribeNothing;
      const state = layout.list.getState();
      const stops = [
        state.listenToPosition(itemKey, notify),
        state.listen("totalSize", notify),
        state.listen("isAtEnd", notify),
        state.listen("isFollowingEnd", notify),
      ];
      return () => {
        for (const stop of stops) stop();
      };
    },
    [itemKey, layout, previous],
  );
  // Rows hold their old screen spot relative to whatever stays still: the content end
  // while the feed sits at the bottom (end follow, or a collapse that clamps the scroll),
  // otherwise the anchored disclosure row.
  const getOffset = () => {
    if (!layout || layout.playing || previous === undefined) return 0;
    return disclosureRowOffset(layout.list.getState(), layout, props.index, previous);
  };
  const offset = useSyncExternalStore(subscribe, getOffset, getOffset);
  const entering = !!layout && previous === undefined;
  const opacity = props.dimmed ? 0.76 : 1;
  return (
    <Animated.View
      collapsable={false}
      style={
        layout
          ? {
              opacity: entering && !layout.playing ? 0 : opacity,
              transform: [{ translateY: offset }],
              transitionProperty: layout?.playing ? (entering ? "opacity" : "transform") : "none",
              transitionDuration: entering
                ? DISCLOSURE_DETAIL_FADE_MS
                : THREAD_DISCLOSURE_TRANSITION_MS,
              transitionDelay: entering ? DISCLOSURE_DETAIL_DELAY_MS : 0,
              transitionTimingFunction: "ease-out",
            }
          : { opacity }
      }
    >
      {props.children}
    </Animated.View>
  );
}

export function useThreadFeedDisclosure(
  props: Pick<ThreadFeedProps, "listRef" | "activeWorkStartedAt" | "runlessWorkActive">,
  groupedFeed: ReadonlyArray<GroupedThreadFeedRow>,
  jumpOwnsScroll: boolean,
) {
  const { listRef } = props;
  const working = props.activeWorkStartedAt !== null || props.runlessWorkActive === true;
  const [disclosureLayout, setDisclosureLayout] = useState<DisclosureLayout | null>(null);
  const disclosureMotionRef = useRef<DisclosureLayout | null>(null);
  const disclosureMotionTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const disclosureSettleFrameRef = useRef<number | null>(null);
  const disclosureSettleSecondFrameRef = useRef<number | null>(null);
  const reduceMotion = useReduceMotionEnabled();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears disclosure animation timers and frames on unmount
  useEffect(
    () => () => {
      if (disclosureMotionTimer.current !== null) clearTimeout(disclosureMotionTimer.current);
      if (disclosureSettleFrameRef.current !== null) {
        cancelAnimationFrame(disclosureSettleFrameRef.current);
      }
      if (disclosureSettleSecondFrameRef.current !== null) {
        cancelAnimationFrame(disclosureSettleSecondFrameRef.current);
      }
    },
    [],
  );
  const settleDisclosureAfterLayout = () => {
    if (disclosureSettleFrameRef.current !== null) {
      cancelAnimationFrame(disclosureSettleFrameRef.current);
    }
    if (disclosureSettleSecondFrameRef.current !== null) {
      cancelAnimationFrame(disclosureSettleSecondFrameRef.current);
    }
    disclosureSettleFrameRef.current = requestAnimationFrame(() => {
      disclosureSettleSecondFrameRef.current = requestAnimationFrame(() => {
        const motion = disclosureMotionRef.current;
        if (motion && !motion.playing) {
          const playing = { ...motion, playing: true };
          disclosureMotionRef.current = playing;
          setDisclosureLayout(playing);
          disclosureMotionTimer.current = setTimeout(
            () => {
              disclosureMotionRef.current = null;
              setDisclosureLayout(null);
              disclosureMotionTimer.current = null;
            },
            DISCLOSURE_DETAIL_DELAY_MS + DISCLOSURE_DETAIL_FADE_MS + 16,
          );
        }
        disclosureSettleFrameRef.current = null;
        disclosureSettleSecondFrameRef.current = null;
      });
    });
  };

  const preserveDisclosurePosition = (anchorKey: string, pauseLiveFollow = false) => {
    const list = listRef.current;
    if (!list || jumpOwnsScroll) return;
    if (pauseLiveFollow || !working || !list.getState().isFollowingEnd) {
      list.cancelScroll();
      list.anchorVisibleContent({ key: anchorKey });
    }
    if (working || reduceMotion) return;
    const positions = captureDisclosurePositions(
      list.getState(),
      groupedFeed,
      anchorKey,
      disclosureMotionRef.current !== null,
    );
    if (positions === null) return;
    const motion = { ...positions, list, playing: false };
    if (disclosureMotionTimer.current !== null) clearTimeout(disclosureMotionTimer.current);
    disclosureMotionRef.current = motion;
    setDisclosureLayout(motion);
    settleDisclosureAfterLayout();
  };

  const handleItemSizeChanged = () => {
    // Streaming resizes rows frequently. Let a disclosure started while idle finish.
    if (!working && disclosureMotionRef.current && !disclosureMotionRef.current.playing) {
      settleDisclosureAfterLayout();
    }
  };
  return { disclosureLayout, reduceMotion, preserveDisclosurePosition, handleItemSizeChanged };
}
