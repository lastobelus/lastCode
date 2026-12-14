import type { ReactNode } from "react";
import { useControlTheme } from "../../components/ui/useControlTheme";
import { View } from "react-native";
import {
  THREAD_LIST_V2_GROUP_INSETS,
  THREAD_LIST_V2_GROUP_RAIL_LIGHT_OPACITY,
  THREAD_LIST_V2_SIDEBAR_ROW_STYLE,
  THREAD_LIST_V2_ROW_CONTENT_CLASS_NAME,
  THREAD_LIST_V2_ROW_DIVIDERS,
} from "./thread-list-v2-row-appearance";

const GROUP_RAIL_ELBOW_WIDTH = 8;
const GROUP_RAIL_RADIUS = 4;

/**
 * The web sidebar's group connector: a line under the heading's chevron that branches into the
 * middle of each row with a rounded elbow and ends at the last row's elbow.
 */
export function ThreadGroupRail(props: {
  readonly end: boolean;
  readonly active: boolean;
  readonly sidebarPane: boolean;
}) {
  const color = props.sidebarPane ? "border-drawer-foreground" : "border-foreground";
  const opacity =
    useControlTheme().colorScheme === "dark"
      ? { idle: 0.2, active: 0.4 }
      : THREAD_LIST_V2_GROUP_RAIL_LIGHT_OPACITY;
  return (
    <View
      pointerEvents="none"
      importantForAccessibility="no-hide-descendants"
      accessibilityElementsHidden
      className={props.sidebarPane ? undefined : THREAD_LIST_V2_GROUP_INSETS.railClassName}
      style={{
        position: "absolute",
        ...(props.sidebarPane ? { left: THREAD_LIST_V2_SIDEBAR_ROW_STYLE.paddingHorizontal } : {}),
        marginLeft: 6,
        top: 0,
        bottom: 0,
        width: GROUP_RAIL_ELBOW_WIDTH,
        opacity: props.active ? opacity.active : opacity.idle,
      }}
    >
      {props.end ? null : (
        <View
          className={color}
          style={{
            position: "absolute",
            left: 0,
            top: "50%",
            marginTop: -GROUP_RAIL_RADIUS,
            bottom: 0,
            borderLeftWidth: 1,
          }}
        />
      )}
      <View
        className={color}
        style={{
          position: "absolute",
          left: 0,
          top: 0,
          width: GROUP_RAIL_ELBOW_WIDTH,
          height: "50%",
          borderLeftWidth: 1,
          borderBottomWidth: 1,
          borderBottomLeftRadius: GROUP_RAIL_RADIUS,
        }}
      />
    </View>
  );
}

export function ThreadRowCardFrame(props: {
  readonly sidebar: boolean;
  readonly showDivider: boolean | undefined;
  readonly groupDividerOffset?: number | undefined;
  readonly children: ReactNode;
}) {
  if (props.sidebar) return props.children;
  return (
    <View>
      <View className={THREAD_LIST_V2_ROW_CONTENT_CLASS_NAME}>{props.children}</View>
      {THREAD_LIST_V2_ROW_DIVIDERS && props.showDivider !== false ? (
        props.groupDividerOffset === undefined ? (
          <View className="ml-5 h-px bg-border-subtle" />
        ) : (
          <View className="ml-7">
            <View
              className="h-px bg-border-subtle"
              style={{ marginLeft: props.groupDividerOffset }}
            />
          </View>
        )
      ) : null}
    </View>
  );
}
