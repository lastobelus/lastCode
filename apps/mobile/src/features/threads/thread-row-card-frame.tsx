import type { ReactNode } from "react";
import { View } from "react-native";
import {
  THREAD_LIST_V2_ROW_CONTENT_CLASS_NAME,
  THREAD_LIST_V2_ROW_DIVIDERS,
} from "./thread-list-v2-row-appearance";

export function ThreadRowCardFrame(props: {
  readonly sidebar: boolean;
  readonly showDivider: boolean | undefined;
  readonly children: ReactNode;
}) {
  if (props.sidebar) return props.children;
  return (
    <View>
      <View className={THREAD_LIST_V2_ROW_CONTENT_CLASS_NAME}>{props.children}</View>
      {THREAD_LIST_V2_ROW_DIVIDERS && props.showDivider !== false ? (
        <View className="ml-5 h-px bg-border-subtle" />
      ) : null}
    </View>
  );
}
