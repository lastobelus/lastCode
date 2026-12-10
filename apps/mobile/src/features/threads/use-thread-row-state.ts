import { resolveThreadRowStatusEntry } from "./thread-row-status-badge";
import { isThreadAnnotationRevealUnseen } from "@t3tools/shared/threadAnnotation";
import { plural, part, useGT, useMessages } from "gt-react-native";
import { useAtomValue } from "@effect/atom-react";
import { actionRunningPresentation } from "@t3tools/shared/actionResume";
import { useCallback, useMemo } from "react";
import { providerInstanceNameLabel } from "../../components/ProviderIcon";
import { useThreadRowAppearance } from "./use-thread-row-appearance";
import {
  presentThreadLinkedPullRequests,
  resolveThreadPrBadgeAction,
} from "../../state/thread-pr-presentation";
import { staleThreadRowEnvironmentIdsAtom, threadEnvironment } from "../../state/threads";
import { useThreadPr } from "../../state/use-thread-pr";
import {
  resolveThreadListV2CleanupActions,
  threadHasUnseenCompletion,
  resolveThreadListV2RowStatus,
  resolveThreadListV2Status,
  resolveThreadListV2ProviderStack,
} from "./threadListV2";
import { shouldFadeThreadRow } from "./thread-row-emphasis";
import { shouldRecedeThreadListRow } from "@t3tools/client-runtime/state/thread-status";
import { StackActions, useNavigation } from "@react-navigation/native";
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
  const selectionMode = props.selectionMode === true;
  const multiSelected = selectionMode && props.multiSelected === true;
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
  const livePr = useThreadPr(props.preview ? null : thread);
  const pr = props.preview ? presentThreadLinkedPullRequests(thread.pullRequests, m) : livePr;
  const prBadgeLabel = pr ? resolveThreadPrBadgeAction(pr, m).accessibilityLabel : null;
  const handleOpenPullRequests = useCallback(() => {
    if (pr) onOpenThreadPullRequests(thread, pr);
  }, [onOpenThreadPullRequests, pr, thread]);

  const sidebarPane = props.pane === "sidebar";
  const selected = props.selected === true;
  const {
    rowAppearance,
    multiSelectedBackgroundColor,
    selectedForegroundColor,
    foregroundColor,
    mutedForegroundColor,
  } = useThreadRowAppearance(sidebarPane, selected);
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
  const syncing = useAtomValue(staleThreadRowEnvironmentIdsAtom, (ids) =>
    ids.has(thread.environmentId),
  );
  const fresh = props.preview || !syncing;
  const statusEntry = resolveThreadRowStatusEntry({
    status,
    cleanupStatus,
    actionWaiting: actionPresentation?.state === "waiting",
    isRevealUnread,
    goalActive: thread.goal?.status === "active",
    isUnread: isUnread && fresh,
  });
  const statusLabel =
    cleanupStatus?.label ?? (statusEntry?.label == null ? null : m(statusEntry.label));
  const livePendingSync = useAtomValue(
    threadEnvironment.pendingSyncAtom(thread.environmentId),
    (threads) => threads.has(thread.id),
  );
  const pendingSync = !props.preview && livePendingSync;
  const isRegeneratingTitle = thread.titleRegeneration != null;
  const pendingLabel = gt({ context: "thread waiting to sync with its environment" })`Pending`;
  const timeLabel = pendingSync ? pendingLabel : props.timeLabel;
  const { snoozeWakeLabelText } = props;
  const slimStatusLabel =
    archiveStatus?.label ?? (snoozedRow && !pendingSync ? snoozeWakeLabelText : undefined);
  const liveHostPressure = useThreadHostPressureNote(thread.environmentId, thread.id);
  const hostPressure = props.preview ? null : liveHostPressure;
  const firstIssue = thread.issues?.[0];
  const issueCount = thread.issues?.length ?? 0;
  const issueBadgeLabel =
    issueCount === 1 && firstIssue
      ? gt`Open issue ${{ key: firstIssue.displayKey }}`
      : issueCount > 1
        ? gt`${plural(
            { count: issueCount },
            {
              one: part`${{ count: issueCount }} linked issue`,
              other: part`${{ count: issueCount }} linked issues`,
            },
          )}`
        : null;

  const navigation = useNavigation();
  const { onSelectThread } = props;
  const handleOpenIssues = useCallback(() => {
    if (issueCount === 1 && firstIssue) {
      navigation.dispatch(
        StackActions.push("Issue", {
          environmentId: String(thread.environmentId),
          projectId: String(firstIssue.projectId),
          tracker: firstIssue.tracker,
          host: firstIssue.host,
          scope: firstIssue.scope,
          issueKey: firstIssue.key,
        }),
      );
      return;
    }
    onSelectThread(thread);
  }, [firstIssue, issueCount, navigation, onSelectThread, thread]);

  const hasSharedStatus =
    status !== "archiving" &&
    status !== "archive-failed" &&
    status !== "not-responding" &&
    status !== "needs-repair";
  const recede =
    hasSharedStatus &&
    !isRevealUnread &&
    shouldRecedeThreadListRow({
      status,
      isUnread,
      isWoke: showsWoke,
      isActive: false,
      isSelected: selected,
    });
  const fadeCard = hasSharedStatus && shouldFadeThreadRow({ status, selected });
  const showsSlimIssues =
    Boolean(firstIssue) && !props.rowLayout.hidden.some((token) => token.id === "issues");
  return {
    snoozedRow,
    pinnedRow,
    selectionMode,
    multiSelected,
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
    multiSelectedBackgroundColor,
    selectedForegroundColor,
    foregroundColor,
    mutedForegroundColor,
    rawStatus,
    status,
    archiveStatus,
    showActionWaitingIndicator,
    isRevealUnread,
    showsWoke,
    syncDimmed: !fresh && status === "ready" && !pendingSync,
    statusEntry,
    statusLabel,
    recede,
    fadeCard,
    pendingSync,
    pendingLabel,
    issueBadgeLabel,
    showsSlimIssues,
    handleOpenIssues,
    isRegeneratingTitle,
    timeLabel,
    slimStatusLabel,
    hostPressure,
  };
}

export type ThreadRowState = ReturnType<typeof useThreadRowState>;
