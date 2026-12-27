import { threadFeedEndMetrics } from "./threadFeedEndMetrics";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { type NativeScrollEvent, type NativeSyntheticEvent } from "react-native";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { type ThreadFeedProps } from "./threadFeedProps";
import { useThreadFeedViewport } from "./useThreadFeedViewport";

export function useThreadFeedMetrics(
  props: ThreadFeedProps,
  viewport: Pick<
    ReturnType<typeof useThreadFeedViewport>,
    "barInset" | "usesNativeAutomaticInsets"
  >,
  jumpsToOpenAnchor: boolean,
) {
  const { listRef, onIsAtEndChange, onHeaderMaterialVisibilityChange } = props;
  const { barInset, usesNativeAutomaticInsets } = viewport;
  const headerMaterialVisibleRef = useRef(false);
  const reportHeaderMaterialVisibility = (visible: boolean) => {
    if (headerMaterialVisibleRef.current === visible) {
      return;
    }
    headerMaterialVisibleRef.current = visible;
    onHeaderMaterialVisibilityChange?.(visible);
  };
  const feedThreadKey = scopedThreadKey(props.environmentId, props.threadId);
  const [loadedListKey, setLoadedListKey] = useState<string | null>(null);
  const [landedListKey, setLandedListKey] = useState<string | null>(null);
  // LegendList reports ready, and shows its rows, while rows measured during its initial scroll can
  // still leave it hundreds of points short of the end; isAtEnd stays true through that.
  const settling = props.feed.length > 0 && landedListKey !== feedThreadKey;
  const landingFallback = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reportMetrics = (ready: boolean) => {
    const state = listRef.current?.getState();
    if (!state) return;
    const metrics = threadFeedEndMetrics(state, {
      settling,
      ready,
      jumping: !!(props.jumpToMessageId || props.lastUserMessage?.jump),
    });
    if (metrics.landed && !jumpsToOpenAnchor) setLandedListKey(feedThreadKey);
    onIsAtEndChange?.(metrics.atEnd);
  };
  const handleMetricsChange = () => reportMetrics(loadedListKey === feedThreadKey);
  const handleScroll = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    reportHeaderMaterialVisibility(
      event.nativeEvent.contentOffset.y + (usesNativeAutomaticInsets ? barInset : 0) > 6,
    );
    handleMetricsChange();
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to the list's end state to report it to the parent
  useLayoutEffect(() => {
    const state = listRef.current?.getState();
    if (!state) return;
    handleMetricsChange();
    const stops = [
      state.listen("isAtEnd", handleMetricsChange),
      state.listen("isFollowingEnd", handleMetricsChange),
      state.listen("totalSize", handleMetricsChange),
      state.listen("footerSize", handleMetricsChange),
      state.listen("headerSize", handleMetricsChange),
    ];
    return () => {
      for (const stop of stops) stop();
    };
  }, [listRef, handleMetricsChange]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the landing fallback timer when the feed unmounts
  useEffect(
    () => () => {
      if (landingFallback.current !== null) clearTimeout(landingFallback.current);
    },
    [],
  );
  const finishOpening = () => setLandedListKey(feedThreadKey);
  const onReady = () => {
    setLoadedListKey(feedThreadKey);
    reportMetrics(true);
    // Never leave the feed hidden if end following stalls short of the end.
    landingFallback.current = setTimeout(finishOpening, 1000);
  };
  return {
    feedThreadKey,
    loadedListKey,
    settling,
    handleMetricsChange,
    handleScroll,
    onReady,
    finishOpening,
  };
}
