import { UNREAD_STATUS_LABEL } from "./thread-row-status-badge";
import { useGT, useMessages } from "gt-react-native";
import { useCallback, useMemo } from "react";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { threadListV2RowAccessibilityLabel } from "./threadListV2";
import { showThreadHostPressureNote } from "./ThreadHostPressureIcon";
import type { AccessibilityActionEvent } from "react-native";
import type { ThreadRowProps } from "./thread-row-props";
import type { ThreadRowState } from "./use-thread-row-state";

export function useThreadRowAccessibility(
  props: ThreadRowProps,
  state: ThreadRowState,
  swipeAccessibilityHint: string,
) {
  const { thread, variant, canOperateThread, onToggleMultiSelect } = props;
  const {
    showsWoke,
    pendingSync,
    statusLabel,
    issueBadgeLabel,
    showsSlimIssues,
    handleOpenIssues,
    timeLabel,
    slimStatusLabel,
    providerNameLabel,
    isRegeneratingTitle,
    hostPressure,
    prBadgeLabel,
    showActionWaitingIndicator,
    runningAction,
    actionPresentation,
    archiveStatus,
    isRevealUnread,
    cleanupFailed,
    selectionMode,
    multiSelected,
    handleOpenPullRequests,
  } = state;
  const gt = useGT();
  const m = useMessages();
  const visitThread = useAtomCommand(threadEnvironment.visit, { reportFailure: false });
  const baseAccessibilityLabel = threadListV2RowAccessibilityLabel(
    {
      title: thread.title,
      variant,
      woke: !pendingSync && showsWoke,
      statusLabel: pendingSync ? undefined : (statusLabel ?? undefined),
      timeLabel,
      snoozeWakeLabel: slimStatusLabel,
      providerNameLabel,
      hasQueuedMessages: props.hasQueuedMessages === true,
      regeneratingTitle: isRegeneratingTitle,
    },
    m,
  );
  const labelWithHostPressure =
    hostPressure === null
      ? baseAccessibilityLabel
      : `${baseAccessibilityLabel}, ${hostPressure.title}`;

  const handleAcknowledgeWoke = useCallback(() => {
    if (selectionMode) {
      onToggleMultiSelect?.(thread);
      return;
    }
    if (props.preview || props.wokeAt === null) return;
    void visitThread({
      environmentId: thread.environmentId,
      input: { threadId: thread.id, visitedAt: props.wokeAt },
    });
  }, [onToggleMultiSelect, props.preview, props.wokeAt, selectionMode, thread, visitThread]);
  // VoiceOver cannot focus buttons inside the accessible row.
  const rowAccessibilityActions = useMemo(
    () => [
      ...(variant === "card" && prBadgeLabel && !props.preview
        ? [{ name: "openPullRequests", label: prBadgeLabel }]
        : []),
      ...(issueBadgeLabel && !props.preview && (variant === "card" || showsSlimIssues)
        ? [{ name: "openIssues", label: issueBadgeLabel }]
        : []),
      ...(variant !== "slim" && showsWoke && !pendingSync && !props.preview
        ? [{ name: "dismissWoke", label: gt`Dismiss Woke notification` }]
        : []),
      ...(hostPressure ? [{ name: "hostPressure", label: hostPressure.title }] : []),
    ],
    [
      gt,
      hostPressure,
      issueBadgeLabel,
      pendingSync,
      prBadgeLabel,
      props.preview,
      showsSlimIssues,
      showsWoke,
      variant,
    ],
  );

  const actionWaitingAccessibilityLabel =
    showActionWaitingIndicator && runningAction && actionPresentation
      ? gt`Waiting for ${{ actionName: runningAction.actionName }}. ${{ summary: actionPresentation.summary }}`
      : undefined;
  // The group heading is drawn inside its first row, so that row announces it.
  const threadAccessibilityLabel = [
    props.outline?.heading,
    labelWithHostPressure,
    archiveStatus ? `${archiveStatus.label}. ${archiveStatus.description}` : null,
    actionWaitingAccessibilityLabel,
    variant === "slim" && isRevealUnread ? m(UNREAD_STATUS_LABEL.label) : null,
  ]
    .filter(Boolean)
    .join(", ");

  const rowAccessibilityHint = cleanupFailed
    ? canOperateThread
      ? gt`Thread unavailable. Long-press for worktree recovery actions`
      : undefined
    : canOperateThread && thread.persistent === true
      ? gt`Persistent thread. Long-press to disable persistence`
      : swipeAccessibilityHint;

  const onAccessibilityAction = (event: AccessibilityActionEvent) => {
    if (event.nativeEvent.actionName === "openPullRequests") handleOpenPullRequests();
    if (event.nativeEvent.actionName === "openIssues") handleOpenIssues();
    if (event.nativeEvent.actionName === "dismissWoke") handleAcknowledgeWoke();
    if (event.nativeEvent.actionName === "hostPressure" && hostPressure) {
      showThreadHostPressureNote(hostPressure);
    }
  };
  const selectionHint = multiSelected ? gt`Deselects this thread.` : gt`Selects this thread.`;
  return {
    rowAccessibilityHint: selectionMode
      ? selectionHint
      : props.preview
        ? undefined
        : rowAccessibilityHint,
    threadAccessibilityLabel,
    rowAccessibilityActions,
    onAccessibilityAction,
    actionWaitingAccessibilityLabel,
    handleAcknowledgeWoke,
  };
}

export type ThreadRowAccessibility = ReturnType<typeof useThreadRowAccessibility>;
