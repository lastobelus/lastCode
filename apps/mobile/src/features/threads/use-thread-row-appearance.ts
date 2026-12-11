import { useUniwindTheme } from "../../lib/useUniwindTheme";
import { getThreadListV2RowAppearance } from "./thread-list-v2-row-appearance";
import { useState } from "react";
import { Platform, useWindowDimensions, type TextLayoutEvent } from "react-native";
import { useScaledTextRole } from "../settings/appearance/useScaledTextRole";

export type ThreadRowMetrics = ReturnType<typeof useThreadRowMetrics>;

export function useThreadRowMetrics() {
  return useThreadRowMetricsAtScale(useWindowDimensions().fontScale);
}

export function useThreadRowMetricsAtScale(fontScale: number) {
  const titleTypography = useScaledTextRole("body");
  const metadataTypography = useScaledTextRole("label");
  // Android's nonlinear system text scaling can differ from the fontScale estimate.
  const [androidTitleLineHeight, setTitleLineHeight] = useState(
    titleTypography.lineHeight * fontScale,
  );
  const titleLineHeight =
    Platform.OS === "android" ? androidTitleLineHeight : titleTypography.lineHeight * fontScale;
  return {
    titleLineHeight,
    metadataLineHeight: metadataTypography.lineHeight * fontScale,
    projectIconSize: titleTypography.fontSize * 1.25 * fontScale,
    machineIconSize: metadataTypography.fontSize * fontScale,
    onTitleTextLayout:
      Platform.OS === "android"
        ? ({ nativeEvent }: TextLayoutEvent) => {
            const firstLine = nativeEvent.lines[0];
            if (firstLine && Math.abs(firstLine.height - titleLineHeight) > 0.5) {
              setTitleLineHeight(firstLine.height);
            }
          }
        : undefined,
  };
}

export function useThreadRowAppearance(sidebarPane: boolean, selected: boolean) {
  const theme = useUniwindTheme();
  return {
    rowAppearance: getThreadListV2RowAppearance(theme, sidebarPane, selected),
    multiSelectedBackgroundColor: theme["--color-thread-hover"],
    selectedForegroundColor: theme["--color-thread-selected-foreground"],
    foregroundColor: theme[sidebarPane ? "--color-drawer-foreground" : "--color-foreground"],
    mutedForegroundColor:
      theme[sidebarPane ? "--color-drawer-foreground-muted" : "--color-foreground-muted"],
  };
}
