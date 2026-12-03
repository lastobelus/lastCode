import { resolveThreadRowStatusEntry } from "./thread-row-status-badge";
import { isThreadAnnotationRevealUnseen } from "@t3tools/shared/threadAnnotation";
import { useGT, useMessages } from "gt-react-native";
import { useAtomValue } from "@effect/atom-react";
import { actionRunningPresentation } from "@t3tools/shared/actionResume";
import { useCallback, useMemo } from "react";
import { providerInstanceNameLabel } from "../../components/ProviderIcon";
import { useThreadRowAppearance } from "./use-thread-row-appearance";
import { resolveThreadPrBadgeAction } from "../../state/thread-pr-presentation";
import { threadEnvironment } from "../../state/threads";
import { useThreadPr } from "../../state/use-thread-pr";
import {
  resolveThreadListV2CleanupActions,
  threadHasUnseenCompletion,
  resolveThreadListV2RowStatus,
  resolveThreadListV2Status,
  resolveThreadListV2ProviderStack,
} from "./threadListV2";
import { shouldRecedeThreadRow } from "./thread-row-emphasis";
import { resolveWorktreeCleanupStatus, shouldShowActionWaitingIndicator } from "./thread-status";
import { presentThreadArchive } from "@t3tools/client-runtime/state/thread-archive";
import { useThreadHostPressureNote } from "./ThreadHostPressureIcon";
import type { ThreadRowProps } from "./thread-row-props";

export function useThreadRowState(props: ThreadRowProps) {
  const { thread, onOpenThreadPullRequests } = props;
  const gt = useGT();
  const m = useMessages();
  const snoozedRow = props.snoozed === true;
  const pinnedRow = props.pinned === true;
  const runningAction = thread.actionResume?.outcome === "running" ? thread.actionResume : null;
  const actionPresentation = runningAction ? actionRunningPresentation(runningAction) : null;
  const cleanupFailed = resolveThreadListV2CleanupActions(thread.worktreeCleanup).length > 0;
  const cleanupPending = thread.worktreeCleanup != null && !cleanupFailed;
  const { providerStack, providerIconUrl } = useMemo(() => {
    const provider = props.providers?.find(
      (candidate) =>
        candidate.instanceId ===
        (thread.runtime?.providerInstanceId ?? thread.modelSelection.instanceId),
    );
    return {
      providerStack: resolveThreadListV2ProviderStack(thread, props.providers),
      providerIconUrl: provider?.iconUrl,
    };
  }, [thread, props.providers]);

  const providerInstance = props.providerInstance;
  const providerNameLabel = providerInstance
    ? providerInstanceNameLabel({
        provider: providerInstance.driverKind,
        iconUrl: providerIconUrl,
        displayName: providerInstance.displayName,
        showBadge: providerInstance.showBadge,
      })
    : null;
  const pr = useThreadPr(thread);
  const prBadgeLabel = pr ? resolveThreadPrBadgeAction(pr, m).accessibilityLabel : null;
  const handleOpenPullRequests = useCallback(() => {
    if (pr) onOpenThreadPullRequests(thread, pr);
  }, [onOpenThreadPullRequests, pr, thread]);

  const sidebarPane = props.pane === "sidebar";
  const selected = props.selected === true;
  const { rowAppearance, selectedForegroundColor, foregroundColor, mutedForegroundColor } =
    useThreadRowAppearance(sidebarPane, selected);
  const rawStatus = resolveThreadListV2Status(thread);
  const status = resolveThreadListV2RowStatus(thread);
  const archiveStatus = presentThreadArchive(thread, m);
  const showActionWaitingIndicator = shouldShowActionWaitingIndicator(thread, status);
  const cleanupStatus = resolveWorktreeCleanupStatus(thread, m);
  // "Done" marks a completion the user has not opened yet — same emerald
  // label as the web sidebar, sourced from the server-side visited watermark
  // so checking a thread on any device clears it everywhere.
  const isUnread = status === "ready" && threadHasUnseenCompletion(thread);
  const isRevealUnread =
    status === "ready" && isThreadAnnotationRevealUnseen(thread.annotation, thread.lastVisitedAt);
  const showsWoke = status === "ready" && props.wokeAt !== null;
  const statusEntry = resolveThreadRowStatusEntry({
    status,
    cleanupStatus,
    actionWaiting: actionPresentation?.state === "waiting",
    isRevealUnread,
    goalActive: thread.goal?.status === "active",
    isUnread,
  });
  const statusLabel =
    cleanupStatus?.label ?? (statusEntry?.label == null ? null : m(statusEntry.label));
  const pendingSync = useAtomValue(
    threadEnvironment.pendingSyncAtom(thread.environmentId),
    (threads) => threads.has(thread.id),
  );
  const isRegeneratingTitle = thread.titleRegeneration != null;
  const timeLabel = pendingSync ? gt`Waiting to sync` : props.timeLabel;
  const { snoozeWakeLabelText } = props;
  const slimStatusLabel =
    archiveStatus?.label ?? (snoozedRow && !pendingSync ? snoozeWakeLabelText : undefined);
  const hostPressure = useThreadHostPressureNote(thread.environmentId, thread.id);

  const recede = shouldRecedeThreadRow({ status, selected });
  return {
    snoozedRow,
    pinnedRow,
    runningAction,
    actionPresentation,
    cleanupFailed,
    cleanupPending,
    providerStack,
    providerIconUrl,
    providerInstance,
    providerNameLabel,
    pr,
    prBadgeLabel,
    handleOpenPullRequests,
    sidebarPane,
    selected,
    rowAppearance,
    selectedForegroundColor,
    foregroundColor,
    mutedForegroundColor,
    rawStatus,
    status,
    archiveStatus,
    showActionWaitingIndicator,
    isRevealUnread,
    showsWoke,
    statusEntry,
    statusLabel,
    recede,
    isRegeneratingTitle,
    timeLabel,
    slimStatusLabel,
    hostPressure,
  };
}

export type ThreadRowState = ReturnType<typeof useThreadRowState>;
