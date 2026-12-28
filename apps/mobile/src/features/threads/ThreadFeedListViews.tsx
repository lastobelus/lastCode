import { ThreadMediaRetainContext, ThreadMediaVisibleContext } from "./ThreadMarkdownVideo";
import { useViewabilityAmount } from "@legendapp/list/react-native";
import {
  useCallback,
  useLayoutEffect,
  useState,
  type ComponentPropsWithRef,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from "react";
import { cn } from "../../lib/cn";
import { View } from "react-native";
import { NativeScrollViewMarker } from "../../native/NativeScrollViewMarker";
import Animated from "react-native-reanimated";
import { AppText as Text } from "../../components/ui/AppText";
import { type ThreadFeedEntry } from "@t3tools/client-runtime/work-log/thread-feed";
import { type PerfProbe } from "../development/perf-probe-hooks";

// LegendList only computes hook visibility when the list has a viewability config.
export const THREAD_MEDIA_VIEWABILITY_CONFIG = { itemVisiblePercentThreshold: 0 };

// The composer and overlays beside the feed keep UIKit from finding it on its own, so
// register it with the screen controller. Header minimization observes this scroll view.
export function ThreadFeedScrollView(props: ComponentPropsWithRef<typeof Animated.ScrollView>) {
  return (
    <NativeScrollViewMarker style={{ flex: 1 }}>
      <Animated.ScrollView {...props} className={cn(props.className, "bg-screen")} />
    </NativeScrollViewMarker>
  );
}

export function ThreadMediaVisibility(props: {
  readonly rowId: string;
  readonly setRetainedRowId: Dispatch<SetStateAction<string | null>>;
  readonly children: ReactNode;
}) {
  const { rowId, setRetainedRowId } = props;
  const [visible, setVisible] = useState(false);
  useViewabilityAmount<ThreadFeedEntry>(
    useCallback((token) => setVisible(token.sizeVisible > 0), []),
  );
  const retain = useCallback(
    (retained: boolean) =>
      setRetainedRowId((current) => (retained ? rowId : current === rowId ? null : current)),
    [rowId, setRetainedRowId],
  );
  return (
    <ThreadMediaRetainContext value={retain}>
      <ThreadMediaVisibleContext value={visible}>{props.children}</ThreadMediaVisibleContext>
    </ThreadMediaRetainContext>
  );
}

/** The reply a link sits in; a file it cites may be where the agent worked before writing it. */

export function ThreadFeedPlaceholder(props: {
  readonly bottomInset: number;
  readonly detail: string;
  readonly horizontalPadding: number;
  readonly title: string;
  readonly topInset: number;
}) {
  return (
    <View
      style={{
        flex: 1,
        flexGrow: 1,
        alignItems: "center",
        justifyContent: "center",
        paddingTop: props.topInset,
        paddingBottom: props.bottomInset,
        paddingHorizontal: props.horizontalPadding + 24,
      }}
    >
      <View className="max-w-[320px] items-center gap-2">
        <Text className="text-center font-t3-bold text-lg text-foreground">{props.title}</Text>
        <Text className="text-center text-sm leading-normal text-foreground-secondary">
          {props.detail}
        </Text>
      </View>
    </View>
  );
}

/** Tells mobile:metrics' probe the commit that first showed this thread's rows. */
export function PerfContentMark(props: { readonly probe: PerfProbe; readonly thread: string }) {
  const { probe, thread } = props;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reports the visible commit to the dev-only perf probe
  useLayoutEffect(() => probe.contentShown(thread), [probe, thread]);
  return null;
}
