import { canSnooze, type SnoozePreset } from "@t3tools/client-runtime/state/thread-settled";
import { useGT, useMessages } from "gt-react-native";
import { useCallback, useMemo, useState } from "react";
import { useNowAfter } from "../../lib/clock";
import {
  resolveThreadListSnoozeGateExpiryMs,
  resolveThreadListSnoozePresets,
  threadListMinute,
} from "@t3tools/client-runtime/state/thread-list";
import { resolveThreadListSwipeActions } from "./threadList";
import type { ThreadRowProps } from "./thread-row-props";

export function useThreadRowSnooze(props: ThreadRowProps, archiveFamiliesSupported: boolean) {
  const { thread, variant, onSnoozeThread } = props;
  const snoozedRow = props.snoozed === true;
  const gt = useGT();
  const m = useMessages();
  const [customSnoozeOpen, setCustomSnoozeOpen] = useState(false);
  const [touchedSnoozeMinute, setTouchedSnoozeMinute] = useState<string | null>(null);
  // Recycling changes identity without remounting; clear local UI directly because equality may skip the render closure.
  const rowIdentity = `${thread.environmentId}:${thread.id}`;
  const [boundIdentity, setBoundIdentity] = useState(rowIdentity);
  if (boundIdentity !== rowIdentity) {
    setBoundIdentity(rowIdentity);
    setCustomSnoozeOpen(false);
    setTouchedSnoozeMinute(null);
  }
  const handleSnooze = useCallback(
    (snoozedUntil: string) => onSnoozeThread(thread, snoozedUntil),
    [onSnoozeThread, thread],
  );
  // The gate's only time-dependent edge is the queued-turn grace window, so its
  // expiry is known without a clock: evaluate at the message's own timestamp.
  // A gate held by runtime status has no expiry, and no clock tick opens it.
  const snoozeGateExpiryMs = props.snoozeSupported
    ? resolveThreadListSnoozeGateExpiryMs(thread, { now: thread.latestUserMessageAt ?? "" })
    : null;
  // The window is inclusive, so wake just past it.
  const snoozeGateNowMs = useNowAfter(snoozeGateExpiryMs === null ? null : snoozeGateExpiryMs + 1);
  const snoozeGateNow = new Date(snoozeGateNowMs).toISOString();
  const swipeActions = resolveThreadListSwipeActions({
    variant,
    settlementSupported: props.settlementSupported,
    archiveFamiliesSupported,
    persistent: thread.persistent === true,
    archivePendingStatus: thread.archivePending?.status,
    snoozeSupported: props.snoozeSupported,
    snoozable: canSnooze(thread, { now: snoozeGateNow }),
    snoozed: snoozedRow,
  });
  // List minute ticks skip unchanged rows, so a touch or swipe brings the snooze times up to date.
  const listSnoozeMinute = props.snoozePresetMinute;
  const snoozeMinute =
    touchedSnoozeMinute !== null &&
    (listSnoozeMinute === undefined || touchedSnoozeMinute > listSnoozeMinute)
      ? touchedSnoozeMinute
      : (listSnoozeMinute ?? snoozeGateNow);
  const snoozeSecondary = swipeActions.secondary === "snooze" ? "snooze" : null;
  const sharedSnoozePresets =
    snoozeMinute === listSnoozeMinute ? props.resolvedSnoozePresets : undefined;
  const snoozePresetSettings = props.snoozePresets;
  const snoozePresets = useMemo(
    () =>
      snoozeSecondary === "snooze" && sharedSnoozePresets
        ? sharedSnoozePresets
        : resolveThreadListSnoozePresets(
            { secondary: snoozeSecondary, now: snoozeMinute, presets: snoozePresetSettings },
            m,
          ),
    [m, sharedSnoozePresets, snoozeMinute, snoozePresetSettings, snoozeSecondary],
  );
  const refreshSnoozeMinute = () => {
    if (snoozeSecondary !== "snooze") return;
    const minute = threadListMinute(new Date().toISOString());
    if (minute > snoozeMinute) setTouchedSnoozeMinute(minute);
  };
  const actionsForPresets = useCallback(
    (presets: ReadonlyArray<SnoozePreset>) => [
      ...presets.map((preset) => ({
        id: `snooze:${preset.id}`,
        title: preset.label,
        subtitle: preset.whenLabel,
      })),
      { id: "snooze:custom", title: gt({ context: "custom snooze time" })`Custom…`, subtitle: "" },
    ],
    [gt],
  );
  const snoozePresetActions = useMemo(
    () => actionsForPresets(snoozePresets),
    [actionsForPresets, snoozePresets],
  );
  const freshSnoozeMenu = useCallback(() => {
    // VoiceOver can open the picker without the touch that refreshes the row's minute.
    const presets = resolveThreadListSnoozePresets(
      {
        secondary: "snooze",
        now: threadListMinute(new Date().toISOString()),
        presets: snoozePresetSettings,
      },
      m,
    );
    return { presets, actions: actionsForPresets(presets) };
  }, [actionsForPresets, m, snoozePresetSettings]);

  return {
    swipeActions,
    snoozePresets,
    snoozePresetActions,
    freshSnoozeMenu,
    refreshSnoozeMinute,
    customSnoozeOpen,
    setCustomSnoozeOpen,
    handleSnooze,
  };
}

export type ThreadRowSnooze = ReturnType<typeof useThreadRowSnooze>;
