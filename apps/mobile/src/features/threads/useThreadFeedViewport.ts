import { useWorkspaceSettledContentWidth } from "../layout/workspace-content-width";
import { useState } from "react";
import { Platform, type LayoutChangeEvent, useWindowDimensions } from "react-native";
import { useBarInset, useContentTopInset } from "../../components/ui/useBarInset";
import {
  deriveCenteredContentHorizontalPadding,
  deriveThreadWorkLogSizing,
} from "../../lib/layout";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { type ThreadFeedProps } from "./threadFeedProps";

const ASSISTANT_ROW_HORIZONTAL_PADDING = 3.5;

// A thread switch remounts the feed. Starting from the last split pane's size lays rows out once,
// instead of at width 0 and again when the new feed's own layout reports the same width.
let lastSplitViewport: { windowWidth: number; width: number; height: number } | null = null;

export function useThreadFeedViewport(props: ThreadFeedProps) {
  const { width: windowWidth, fontScale } = useWindowDimensions();
  const { appearance } = useAppearancePreferences();
  const workRowSizing = deriveThreadWorkLogSizing({
    baseFontSize: appearance.baseFontSize,
    fontScale,
  });
  const settledPaneWidth = useWorkspaceSettledContentWidth();
  const splitLayout = (props.layoutVariant ?? "compact") !== "compact";
  const [initialSplitViewport] = useState(() =>
    splitLayout && lastSplitViewport?.windowWidth === windowWidth ? lastSplitViewport : null,
  );
  const [measuredViewportWidth, setViewportWidth] = useState(() =>
    splitLayout ? (initialSplitViewport?.width ?? 0) : windowWidth,
  );
  const viewportWidth =
    settledPaneWidth !== null ? Math.round(settledPaneWidth) : measuredViewportWidth;
  const [viewportHeight, setViewportHeight] = useState(() => initialSplitViewport?.height ?? 0);
  const horizontalPadding = splitLayout ? 20 : 16;
  const contentLeftInset = props.contentSideInsets?.left ?? 0;
  const contentRightInset = props.contentSideInsets?.right ?? 0;
  const usableViewportWidth = Math.max(0, viewportWidth - contentLeftInset - contentRightInset);
  const contentHorizontalPadding = deriveCenteredContentHorizontalPadding({
    viewportWidth: usableViewportWidth,
    maxContentWidth: props.contentMaxWidth ?? null,
    minimumPadding: horizontalPadding,
  });
  const contentWidth = Math.max(0, usableViewportWidth - contentHorizontalPadding * 2);
  const userBubbleMaxWidth = contentWidth * 0.85;
  const markdownContentWidth = Math.max(0, contentWidth - ASSISTANT_ROW_HORIZONTAL_PADDING * 2);
  const reviewCommentBubbleWidth = Math.min(Math.max(280, contentWidth * 0.85), contentWidth);
  const barInset = useBarInset();
  const columnTopInset = useContentTopInset();
  const bottomContentInset = props.contentBottomInset ?? 18;
  const usesNativeAutomaticInsets =
    props.usesAutomaticContentInsets === true && Platform.OS === "ios";
  // Without the native contentInset, a list-header spacer clears the bar the column lays content under.
  const topContentInset = usesNativeAutomaticInsets ? 0 : columnTopInset;
  const anchorTopInset = usesNativeAutomaticInsets ? barInset : topContentInset;
  const handleViewportLayout = (event: LayoutChangeEvent) => {
    const nextWidth = Math.round(event.nativeEvent.layout.width);
    const nextHeight = Math.round(event.nativeEvent.layout.height);
    if (splitLayout) lastSplitViewport = { windowWidth, width: nextWidth, height: nextHeight };
    setViewportWidth((current) => (Math.abs(current - nextWidth) > 1 ? nextWidth : current));
    setViewportHeight((current) => (Math.abs(current - nextHeight) > 1 ? nextHeight : current));
  };
  return {
    workRowSizing,
    splitLayout,
    viewportWidth,
    viewportHeight,
    horizontalPadding,
    contentLeftInset,
    contentRightInset,
    contentHorizontalPadding,
    contentWidth,
    userBubbleMaxWidth,
    markdownContentWidth,
    reviewCommentBubbleWidth,
    barInset,
    bottomContentInset,
    usesNativeAutomaticInsets,
    topContentInset,
    anchorTopInset,
    handleViewportLayout,
  };
}
