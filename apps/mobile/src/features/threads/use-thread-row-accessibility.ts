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
  const { thread, variant, canOperateThread } = props;
  const {
    showsWoke,
    statusEntry,
    statusLabel,
    status,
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
    handleOpenPullRequests,
  } = state;
  const gt = useGT();
  const m = useMessages();
  const visitThread = useAtomCommand(threadEnvironment.visit, { reportFailure: false });
  const baseAccessibilityLabel = threadListV2RowAccessibilityLabel(
    {
      title: thread.title,
      variant,
      woke: showsWoke,
      // Working and waiting rows show only an icon and a duration, so name them for speech.
      statusLabel:
        statusEntry &&
        (statusLabel ??
          (status === "waiting"
            ? gt({ context: "thread status" })`Waiting`
            : gt({ context: "thread status" })`Working`)),
      timeLabel,
      snoozeWakeLabel: slimStatusLabel,
      providerNameLabel,
      hasQueuedMessages: props.hasQueuedMessages === true,
      regeneratingTitle: isRegeneratingTitle,
    },
    m,
  );
  const rowAccessibilityLabel =
    hostPressure === null
      ? baseAccessibilityLabel
      : `${baseAccessibilityLabel}, ${hostPressure.title}`;

  const handleAcknowledgeWoke = useCallback(() => {
    if (props.wokeAt === null) return;
    void visitThread({
      environmentId: thread.environmentId,
      input: { threadId: thread.id, visitedAt: props.wokeAt },
    });
  }, [props.wokeAt, thread.environmentId, thread.id, visitThread]);
  // VoiceOver cannot focus buttons inside the accessible row.
  const rowAccessibilityActions = useMemo(
    () => [
      ...(prBadgeLabel ? [{ name: "openPullRequests", label: prBadgeLabel }] : []),
      ...(showsWoke ? [{ name: "dismissWoke", label: gt`Dismiss Woke notification` }] : []),
      ...(hostPressure ? [{ name: "hostPressure", label: hostPressure.title }] : []),
    ],
    [gt, hostPressure, prBadgeLabel, showsWoke],
  );

  const actionWaitingAccessibilityLabel =
    showActionWaitingIndicator && runningAction && actionPresentation
      ? gt`Waiting for ${{ actionName: runningAction.actionName }}. ${{ summary: actionPresentation.summary }}`
      : undefined;
  const threadAccessibilityLabel = [
    rowAccessibilityLabel,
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
    if (event.nativeEvent.actionName === "dismissWoke") handleAcknowledgeWoke();
    if (event.nativeEvent.actionName === "hostPressure" && hostPressure) {
      showThreadHostPressureNote(hostPressure);
    }
  };
  return {
    rowAccessibilityHint,
    threadAccessibilityLabel,
    rowAccessibilityActions,
    onAccessibilityAction,
    actionWaitingAccessibilityLabel,
    handleAcknowledgeWoke,
  };
}

export type ThreadRowAccessibility = ReturnType<typeof useThreadRowAccessibility>;
