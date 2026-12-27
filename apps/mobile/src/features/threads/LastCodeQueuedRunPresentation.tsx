import { secondTick, toServerClock } from "@t3tools/client-runtime/clock";
import {
  queueAgeLabel,
  queuedDeliveryRequestedLabel,
  queueWaitLabel,
} from "@t3tools/client-runtime/state/lastcode-queue-presentation";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { QueueWaitReason } from "@t3tools/contracts/lastcodeQueueWait";
import * as DateTime from "effect/DateTime";
import { useGT, useMessages } from "gt-react-native";
import { useSyncExternalStore } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";

export function LastCodeQueuedRunStatus(props: {
  readonly environmentId: EnvironmentId;
  readonly requestedAt: DateTime.Utc;
  readonly reason: QueueWaitReason;
  readonly steerScheduled: boolean;
}) {
  const m = useMessages();
  const nowMs = useSyncExternalStore(
    secondTick.subscribe,
    secondTick.getSnapshot,
    secondTick.getSnapshot,
  );
  const requestedAtMs = DateTime.toEpochMillis(props.requestedAt);
  return (
    <>
      <Text className="text-2xs tabular-nums text-foreground-muted">
        {queueAgeLabel(requestedAtMs, toServerClock(props.environmentId, nowMs), m)}
      </Text>
      <Text className="text-2xs text-foreground-muted">{queueWaitLabel(props.reason, m)}</Text>
      {props.steerScheduled ? (
        <Text className="text-2xs text-foreground-muted">{queuedDeliveryRequestedLabel(m)}</Text>
      ) : null}
    </>
  );
}

export function LastCodeQueuedRunSendButton(props: {
  readonly label: string;
  readonly number: number;
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  return (
    // Outside the edit row, so tapping beside it never opens the editor.
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={gt`${{ action: props.label }}, queued message ${{ number: props.number }}`}
      disabled={props.disabled}
      onPress={props.onPress}
      className="max-w-[50%] shrink-0 justify-center self-stretch pl-4 active:opacity-70 disabled:opacity-40"
    >
      <View className="min-h-9 flex-row items-center gap-1.5 rounded-full bg-primary px-4">
        <SymbolView name="arrow.up" size={13} tintColorClassName="accent-primary-foreground" />
        <Text className="shrink font-t3-medium text-sm text-primary-foreground">{props.label}</Text>
      </View>
    </Pressable>
  );
}
