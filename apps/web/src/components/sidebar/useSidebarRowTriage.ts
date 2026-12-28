import { useState } from "react";
import {
  canSnooze,
  hasQueuedTurnStart,
  QUEUED_TURN_START_GRACE_MS,
} from "@t3tools/client-runtime/state/thread-settled";
import { useDeadlinePassed } from "~/hooks/useDeadline";
import type { SidebarThreadSummary } from "../../types";

export function useSidebarRowTriage(
  thread: SidebarThreadSummary,
  canTriageRow: boolean,
  {
    snoozeSupported,
    settlementSupported,
  }: { snoozeSupported: boolean; settlementSupported: boolean },
) {
  const [snoozeMenuOpenRaw, setSnoozeMenuOpen] = useState(false);
  // Skip resetting the clock on streaming updates that cannot be queued at any message age.
  const snoozeGateKey = hasQueuedTurnStart(thread, { now: thread.latestUserMessageAt ?? "" })
    ? thread
    : null;
  const [snoozeGateClock, setSnoozeGateClock] = useState(() => ({
    key: snoozeGateKey,
    now: new Date().toISOString(),
  }));
  if (snoozeGateClock.key !== snoozeGateKey) {
    // oxlint-disable-next-line react/purity -- reseeds the clock when the queued thread changes
    setSnoozeGateClock({ key: snoozeGateKey, now: new Date().toISOString() });
  }
  const snoozeGateNow = snoozeGateClock.now;
  const snoozeGateExpiryMs = hasQueuedTurnStart(thread, { now: snoozeGateNow })
    ? Date.parse(thread.latestUserMessageAt ?? "") + QUEUED_TURN_START_GRACE_MS
    : Number.NaN;
  // A gate still closed past its expiry is held by runtime status, not time,
  // so no clock tick can open it.
  const snoozeGateOpensAt =
    Number.isFinite(snoozeGateExpiryMs) && snoozeGateExpiryMs > Date.parse(snoozeGateNow)
      ? snoozeGateExpiryMs + 50
      : null;
  const snoozeGateOpened = useDeadlinePassed(snoozeGateOpensAt);
  if (snoozeGateOpened && snoozeGateOpensAt !== null) {
    setSnoozeGateClock({ key: snoozeGateKey, now: new Date(snoozeGateOpensAt).toISOString() });
  }
  const showWakeButton = canTriageRow && snoozeSupported;
  const showSnoozeButton = showWakeButton && canSnooze(thread, { now: snoozeGateNow });
  const showSettleButton = canTriageRow && settlementSupported;
  // Closing here, not just masking, keeps the menu from reopening when the button returns.
  if (snoozeMenuOpenRaw && !showSnoozeButton) setSnoozeMenuOpen(false);
  const snoozeMenuOpen = snoozeMenuOpenRaw && showSnoozeButton;
  return { showWakeButton, showSnoozeButton, showSettleButton, snoozeMenuOpen, setSnoozeMenuOpen };
}
