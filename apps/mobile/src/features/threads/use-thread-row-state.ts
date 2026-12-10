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
  type ThreadListV2Status,
} from "./threadListV2";
import { shouldFadeThreadRow } from "./thread-row-emphasis";
import { shouldRecedeThreadListRow } from "@t3tools/client-runtime/state/thread-status";
import { StackActions, useNavigation } from "@react-navigation/native";
import { resolveWorktreeCleanupStatus, shouldShowActionWaitingIndicator } from "./thread-status";
import { presentThreadArchive } from "@t3tools/client-runtime/state/thread-archive";
import { useThreadHostPressureNote } from "./ThreadHostPressureIcon";
import type { ThreadRowProps } from "./thread-row-props";

export function useThreadRowState(props: ThreadRowProps) {
  const { thread } = props;
  const gt = useGT();
  const m = useMessages();
  const snoozedRow = props.snoozed === true;
  const pinnedRow = props.pinned === true;
  const selectionMode = props.selectionMode === true;
  const multiSelected = selectionMode && props.multiSelected === true;
  const cleanupFailed = resolveThreadListV2CleanupActions(thread.worktreeCleanup).length > 0;
  const cleanupPending = thread.worktreeCleanup != null && !cleanupFailed;
  const { providerStack, providerIconUrl, providerInstance, providerNameLabel } =
    useThreadRowProviderPresentation(props);
  const { pr, prBadgeLabel, handleOpenPullRequests } = useThreadRowPullRequests(props, m);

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
  const { runningAction, actionPresentation, actionWaiting, showActionWaitingIndicator } =
    resolveThreadRowAction(thread, status);
  const cleanupStatus = resolveWorktreeCleanupStatus(thread, m);
  // "Done" marks a completion the user has not opened yet — same emerald
  // label as the web sidebar, sourced from the server-side visited watermark
  // so checking a thread on any device clears it everywhere.
  const isUnread = status === "ready" && threadHasUnseenCompletion(thread);
  const isRevealUnread =
    status === "ready" && isThreadAnnotationRevealUnseen(thread.annotation, thread.lastVisitedAt);
  const showsWoke = status === "ready" && props.wokeAt !== null;
  const { fresh, pendingSync, pendingLabel, timeLabel, slimStatusLabel, syncDimmed } =
    useThreadRowSyncPresentation(
      props,
      { status, snoozedRow, archiveLabel: archiveStatus?.label },
      gt,
    );
  const statusEntry = resolveThreadRowStatusEntry({
    status,
    cleanupStatus,
    actionWaiting,
    isRevealUnread,
    goalActive: thread.goal?.status === "active",
    isUnread: isUnread && fresh,
  });
  const statusLabel =
    cleanupStatus?.label ?? (statusEntry?.label == null ? null : m(statusEntry.label));
  const isRegeneratingTitle = thread.titleRegeneration != null;
  const liveHostPressure = useThreadHostPressureNote(thread.environmentId, thread.id);
  const hostPressure = props.preview ? null : liveHostPressure;
  const { issueBadgeLabel, showsSlimIssues, handleOpenIssues } = useThreadRowIssues(props, gt);

  const { recede, fadeCard } = resolveThreadRowEmphasis({
    status,
    isUnread,
    isRevealUnread,
    showsWoke,
    selected,
  });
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
    syncDimmed,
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

function resolveThreadRowAction(thread: ThreadRowProps["thread"], status: ThreadListV2Status) {
  const runningAction = thread.actionResume?.outcome === "running" ? thread.actionResume : null;
  const actionPresentation = runningAction ? actionRunningPresentation(runningAction) : null;
  const actionWaiting = actionPresentation?.state === "waiting";
  const showActionWaitingIndicator = shouldShowActionWaitingIndicator(thread, status);
  return { runningAction, actionPresentation, actionWaiting, showActionWaitingIndicator };
}

function useThreadRowSyncPresentation(
  props: ThreadRowProps,
  input: {
    readonly status: ThreadListV2Status;
    readonly snoozedRow: boolean;
    readonly archiveLabel: string | undefined;
  },
  gt: ReturnType<typeof useGT>,
) {
  const { thread, preview, snoozeWakeLabelText } = props;
  const { status, snoozedRow, archiveLabel } = input;
  const syncing = useAtomValue(staleThreadRowEnvironmentIdsAtom, (ids) =>
    ids.has(thread.environmentId),
  );
  const fresh = preview || !syncing;
  const livePendingSync = useAtomValue(
    threadEnvironment.pendingSyncAtom(thread.environmentId),
    (threads) => threads.has(thread.id),
  );
  const pendingSync = !preview && livePendingSync;
  const pendingLabel = gt({ context: "thread waiting to sync with its environment" })`Pending`;
  const timeLabel = pendingSync ? pendingLabel : props.timeLabel;
  const slimStatusLabel =
    archiveLabel ?? (snoozedRow && !pendingSync ? snoozeWakeLabelText : undefined);
  const syncDimmed = !fresh && status === "ready" && !pendingSync;
  return { fresh, pendingSync, pendingLabel, timeLabel, slimStatusLabel, syncDimmed };
}

function useThreadRowProviderPresentation(props: ThreadRowProps) {
  const { thread, providers, providerInstance } = props;
  const { providerStack, providerIconUrl } = useMemo(() => {
    const provider = providers?.find(
      (candidate) =>
        candidate.instanceId ===
        (thread.runtime?.providerInstanceId ?? thread.modelSelection.instanceId),
    );
    return {
      providerStack: resolveThreadListV2ProviderStack(thread, providers),
      providerIconUrl: provider?.iconUrl,
    };
  }, [thread, providers]);

  const providerNameLabel = providerInstance
    ? providerInstanceNameLabel({
        provider: providerInstance.driverKind,
        iconUrl: providerIconUrl,
        displayName: providerInstance.displayName,
        showBadge: providerInstance.showBadge,
      })
    : null;
  return { providerStack, providerIconUrl, providerInstance, providerNameLabel };
}

function resolveThreadRowEmphasis(input: {
  readonly status: ThreadListV2Status;
  readonly isUnread: boolean;
  readonly isRevealUnread: boolean;
  readonly showsWoke: boolean;
  readonly selected: boolean;
}) {
  const { status, isUnread, isRevealUnread, showsWoke, selected } = input;
  switch (status) {
    case "archiving":
    case "archive-failed":
    case "not-responding":
    case "needs-repair":
      return { recede: false, fadeCard: false };
  }

  return {
    recede:
      !isRevealUnread &&
      shouldRecedeThreadListRow({
        status,
        isUnread,
        isWoke: showsWoke,
        isActive: false,
        isSelected: selected,
      }),
    fadeCard: shouldFadeThreadRow({ status, selected }),
  };
}

function useThreadRowPullRequests(props: ThreadRowProps, m: ReturnType<typeof useMessages>) {
  const { thread, preview, onOpenThreadPullRequests } = props;
  const livePr = useThreadPr(preview ? null : thread);
  const pr = preview ? presentThreadLinkedPullRequests(thread.pullRequests, m) : livePr;
  const prBadgeLabel = pr ? resolveThreadPrBadgeAction(pr, m).accessibilityLabel : null;
  const handleOpenPullRequests = useCallback(() => {
    if (pr) onOpenThreadPullRequests(thread, pr);
  }, [onOpenThreadPullRequests, pr, thread]);
  return { pr, prBadgeLabel, handleOpenPullRequests };
}

function useThreadRowIssues(props: ThreadRowProps, gt: ReturnType<typeof useGT>) {
  const { thread, onSelectThread, rowLayout } = props;
  const firstIssue = thread.issues?.[0];
  const issueCount = thread.issues?.length ?? 0;
  const singleIssue = issueCount === 1 ? firstIssue : undefined;
  const issueBadgeLabel = singleIssue
    ? gt`Open issue ${{ key: singleIssue.displayKey }}`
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
  const handleOpenIssues = useCallback(() => {
    if (singleIssue) {
      navigation.dispatch(
        StackActions.push("Issue", {
          environmentId: String(thread.environmentId),
          projectId: String(singleIssue.projectId),
          tracker: singleIssue.tracker,
          host: singleIssue.host,
          scope: singleIssue.scope,
          issueKey: singleIssue.key,
        }),
      );
      return;
    }
    onSelectThread(thread);
  }, [navigation, onSelectThread, singleIssue, thread]);
  const showsSlimIssues =
    Boolean(firstIssue) && !rowLayout.hidden.some((token) => token.id === "issues");
  return { issueBadgeLabel, showsSlimIssues, handleOpenIssues };
}

export type ThreadRowState = ReturnType<typeof useThreadRowState>;
