import { useGT } from "gt-react-native";
import { Button } from "../../components/ui/Button";
import { useState } from "react";
import { View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { type ThreadFeedHistoryControls } from "./threadFeedProps";

export function ThreadFeedGapControl(props: { onLoad: () => Promise<unknown> }) {
  const gt = useGT();
  const [loading, setLoading] = useState(false);
  return (
    <View className="mb-3 items-center px-2">
      <Button
        label={loading ? gt`Loading skipped activity…` : gt`Load skipped activity`}
        tone="secondary"
        accessibilityLabel={gt`Load skipped activity`}
        disabled={loading}
        onPress={() => {
          setLoading(true);
          void props.onLoad().finally(() => setLoading(false));
        }}
        icon="ellipsis"
        loading={loading}
      />
    </View>
  );
}

export function ThreadFeedLoadEarlierControl(
  props: ThreadFeedHistoryControls & { readonly mutedColor: string },
) {
  const gt = useGT();
  if (!props.hasMoreHistory && props.error === null) {
    return null;
  }
  return (
    <View className="mb-3 items-center gap-1.5 px-2">
      {props.hasMoreHistory ? (
        <View className="self-center">
          <Button
            label={props.loading ? gt`Loading earlier activity…` : gt`Load earlier activity`}
            tone="secondary"
            accessibilityLabel={gt`Load earlier activity`}
            disabled={props.loading}
            onPress={props.onLoadEarlier}
            icon="chevron.up"
            loading={props.loading}
          />
        </View>
      ) : null}
      {props.error !== null ? (
        <Text className="text-center text-xs" style={{ color: props.mutedColor }}>
          {props.error}
        </Text>
      ) : null}
    </View>
  );
}
