import type { LastUserMessageDirection } from "@t3tools/client-runtime/state/last-user-message";
import { GlassView } from "expo-glass-effect";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";
import Svg, { Path } from "react-native-svg";
import { withUniwind } from "uniwind";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";

const BUTTON_SIZE = 48;
const EDGE_GAP = 8;
export const LAST_USER_MESSAGE_SLOT_WIDTH = BUTTON_SIZE + 2 * EDGE_GAP;
const ThemedPath = withUniwind(Path, {
  stroke: { fromClassName: "strokeClassName", styleProperty: "accentColor" },
});

export function LastUserMessageButton(props: {
  readonly direction: LastUserMessageDirection;
  readonly onPress: () => void;
  readonly glass: boolean;
  readonly colorScheme: "light" | "dark";
}) {
  const gt = useGT();
  const label = gt`Jump to last user message`;
  const hint = props.direction === "up" ? gt`Above the viewport` : gt`Below the viewport`;
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const button = (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityHint={hint}
      onPress={props.onPress}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      style={{ width: BUTTON_SIZE, height: BUTTON_SIZE }}
      className={cn(
        "items-center justify-center rounded-full active:opacity-70",
        !props.glass && "border border-border bg-glass-fallback shadow-md shadow-black/10",
        focused && "border-2 border-primary",
      )}
    >
      <Svg width={24} height={24} viewBox="0 0 24 24" fill="none" accessible={false}>
        <ThemedPath
          d="M8 3h8a5 5 0 0 1 5 5v4a5 5 0 0 1-5 5v4l-4.5-4H8a5 5 0 0 1-5-5V8a5 5 0 0 1 5-5z"
          strokeClassName="accent-icon"
          strokeWidth={1.6}
          strokeLinejoin="round"
        />
        <ThemedPath
          d={
            props.direction === "up"
              ? "M12 13.4V6.8M9.2 9.4 12 6.6l2.8 2.8"
              : "M12 6.6v6.6M9.2 10.6 12 13.4l2.8-2.8"
          }
          strokeClassName="accent-primary"
          strokeWidth={1.6}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </Svg>
    </Pressable>
  );
  return (
    <View
      pointerEvents="box-none"
      style={{ position: "absolute", end: EDGE_GAP, top: 0, zIndex: 1 }}
    >
      {props.glass ? (
        <GlassView
          colorScheme={props.colorScheme}
          glassEffectStyle="regular"
          isInteractive
          style={{ borderRadius: BUTTON_SIZE / 2, overflow: "hidden" }}
        >
          {button}
        </GlassView>
      ) : (
        button
      )}
      {hovered || focused ? (
        <View
          pointerEvents="none"
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          className="absolute bottom-full mb-2 w-44 rounded-md border border-border bg-glass-fallback px-2 py-1.5"
          style={{ end: 0 }}
        >
          <Text className="text-center text-xs text-foreground">{label}</Text>
        </View>
      ) : null}
    </View>
  );
}
