import { canSnooze } from "@t3tools/client-runtime/state/thread-settled";
import type { MenuAction } from "@react-native-menu/menu";
import { useGT, useMessages } from "gt-react-native";
import { useCallback, useMemo, useState } from "react";
import { useNowAfter } from "../../lib/clock";
import {
  resolveThreadListV2SnoozeGateExpiryMs,
  resolveThreadListV2SnoozePresets,
  resolveThreadListV2SwipeActions,
} from "./threadListV2";
import type { ThreadRowProps } from "./thread-row-props";

export function useThreadRowSnooze(props: ThreadRowProps, archiveFamiliesSupported: boolean) {
  const { thread, variant, onSnoozeThread } = props;
  const snoozedRow = props.snoozed === true;
  const gt = useGT();
  const m = useMessages();
  const [customSnoozeOpen, setCustomSnoozeOpen] = useState(false);
  // Recycling changes identity without remounting; clear local UI directly because equality may skip the render closure.
  const rowIdentity = `${thread.environmentId}:${thread.id}`;
  const [boundIdentity, setBoundIdentity] = useState(rowIdentity);
  if (boundIdentity !== rowIdentity) {
    setBoundIdentity(rowIdentity);
    setCustomSnoozeOpen(false);
  }
  const handleSnooze = useCallback(
    (snoozedUntil: string) => onSnoozeThread(thread, snoozedUntil),
    [onSnoozeThread, thread],
  );
  // The gate's only time-dependent edge is the queued-turn grace window, so its
  // expiry is known without a clock: evaluate at the message's own timestamp.
  // A gate held by runtime status has no expiry, and no clock tick opens it.
  const snoozeGateExpiryMs = props.snoozeSupported
    ? resolveThreadListV2SnoozeGateExpiryMs(thread, { now: thread.latestUserMessageAt ?? "" })
    : null;
  // The window is inclusive, so wake just past it.
  const snoozeGateNowMs = useNowAfter(snoozeGateExpiryMs === null ? null : snoozeGateExpiryMs + 1);
  const snoozeGateNow = new Date(snoozeGateNowMs).toISOString();
  const swipeActions = resolveThreadListV2SwipeActions({
    variant,
    settlementSupported: props.settlementSupported,
    archiveFamiliesSupported,
    persistent: thread.persistent === true,
    archivePendingStatus: thread.archivePending?.status,
    snoozeSupported: props.snoozeSupported,
    snoozable: canSnooze(thread, { now: snoozeGateNow }),
    snoozed: snoozedRow,
  });
  const snoozePresets =
    swipeActions.secondary === "snooze" && props.snoozePresetMinute && props.resolvedSnoozePresets
      ? props.resolvedSnoozePresets
      : resolveThreadListV2SnoozePresets(
          {
            secondary: swipeActions.secondary,
            now: props.snoozePresetMinute ?? snoozeGateNow,
            presets: props.snoozePresets,
          },
          m,
        );
  const snoozePresetActions = useMemo<MenuAction[]>(
    () => [
      ...snoozePresets.map((preset) => ({
        id: `snooze:${preset.id}`,
        title: preset.label,
        subtitle: preset.whenLabel,
      })),
      { id: "snooze:custom", title: gt({ context: "custom snooze time" })`Custom…` },
    ],
    [gt, snoozePresets],
  );

  return {
    swipeActions,
    snoozePresets,
    snoozePresetActions,
    customSnoozeOpen,
    setCustomSnoozeOpen,
    handleSnooze,
  };
}

export type ThreadRowSnooze = ReturnType<typeof useThreadRowSnooze>;
