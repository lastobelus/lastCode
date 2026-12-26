import {
  resolveThreadListProviderStack,
  threadHasUnseenCompletion,
} from "@t3tools/client-runtime/state/thread-list";
import { issueChoiceLabels } from "@t3tools/client-runtime/issue-presentation";
import type { ThreadIssueLink } from "@t3tools/contracts/issue";
import * as Dialog from "../../components/ui/Dialog";
import { resolveThreadRowStatusEntry } from "./thread-row-status-badge";
import { isThreadAnnotationRevealUnseen } from "@t3tools/shared/threadAnnotation";
import { plural, part, useGT, useMessages } from "gt-react-native";
import { useAtomValue } from "@effect/atom-react";
import { useCallback, useMemo } from "react";
import { providerInstanceNameLabel } from "../../components/ProviderIcon";
import { selectedThreadRowColors } from "./thread-list-row-appearance";
import { useThreadRowAppearance } from "./use-thread-row-appearance";
import {
  presentThreadLinkedPullRequests,
  resolveThreadPrBadgeAction,
} from "../../state/thread-pr-presentation";
import { staleThreadRowEnvironmentIdsAtom, threadEnvironment } from "../../state/threads";
import { useThreadPr } from "../../state/use-thread-pr";
import {
  resolveThreadListCleanupActions,
  resolveThreadListRowStatus,
  resolveThreadListStatus,
  type ThreadListStatus,
} from "./threadList";
import { shouldFadeThreadRow } from "./thread-row-emphasis";
import { shouldRecedeThreadListRow } from "@t3tools/client-runtime/state/thread-status";
import { StackActions, useNavigation } from "@react-navigation/native";
import { resolveWorktreeCleanupStatus } from "./thread-status";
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
  const provider = useThreadRowProviderPresentation(props);
  const pullRequests = useThreadRowPullRequests(props, m);

  const sidebarPane = props.pane === "sidebar";
  const selected = props.selected === true;
  const appearance = useThreadRowAppearance(sidebarPane, selected);
  const rawStatus = resolveThreadListStatus(thread);
  const status = resolveThreadListRowStatus(thread);
  const archiveStatus = presentThreadArchive(thread, m);
  const { cleanupStatus, ...cleanup } = resolveThreadRowCleanup(thread, m);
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
    isRevealUnread,
    goalActive: thread.goal?.status === "active",
    isUnread: isUnread && fresh,
  });
  const statusLabel =
    cleanupStatus?.label ?? (statusEntry?.label == null ? null : m(statusEntry.label));
  const isRegeneratingTitle = thread.titleRegeneration != null;
  const liveHostPressure = useThreadHostPressureNote(thread.environmentId, thread.id);
  const hostPressure = props.preview ? null : liveHostPressure;
  const issues = useThreadRowIssues(props, gt);

  const emphasis = resolveThreadRowEmphasis({
    status,
    isUnread,
    isRevealUnread,
    showsWoke,
    selected,
  });
  const muteTitle =
    status === "ready" &&
    emphasis.recede &&
    !multiSelected &&
    fresh &&
    !pendingSync &&
    !isRegeneratingTitle;
  const titleColor = selected
    ? selectedThreadRowColors.foregroundClassName
    : muteTitle
      ? appearance.rowAppearance.mutedForegroundClassName
      : appearance.rowAppearance.foregroundClassName;
  return {
    titleColor,
    snoozedRow,
    pinnedRow,
    selectionMode,
    multiSelected,
    ...cleanup,
    ...provider,
    ...pullRequests,
    sidebarPane,
    selected,
    ...appearance,
    rawStatus,
    status,
    archiveStatus,
    isRevealUnread,
    showsWoke,
    syncDimmed,
    statusEntry,
    statusLabel,
    ...emphasis,
    pendingSync,
    pendingLabel,
    ...issues,
    isRegeneratingTitle,
    timeLabel,
    slimStatusLabel,
    hostPressure,
  };
}

function resolveThreadRowCleanup(
  thread: ThreadRowProps["thread"],
  m: ReturnType<typeof useMessages>,
) {
  const cleanupFailed = resolveThreadListCleanupActions(thread.worktreeCleanup).length > 0;
  const cleanupPending = thread.worktreeCleanup != null && !cleanupFailed;
  const cleanupStatus = resolveWorktreeCleanupStatus(thread, m);
  return { cleanupFailed, cleanupPending, cleanupStatus };
}

function useThreadRowSyncPresentation(
  props: ThreadRowProps,
  input: {
    readonly status: ThreadListStatus;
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
      providerStack: resolveThreadListProviderStack(thread, providers),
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
  readonly status: ThreadListStatus;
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
  const { thread, rowLayout } = props;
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
    const issues = thread.issues;
    if (!issues || !firstIssue || !issueBadgeLabel) return;
    const openIssue = (issue: ThreadIssueLink) =>
      navigation.dispatch(
        StackActions.push("Issue", {
          environmentId: String(thread.environmentId),
          projectId: String(issue.projectId),
          tracker: issue.tracker,
          host: issue.host,
          scope: issue.scope,
          issueKey: issue.key,
        }),
      );
    if (issues.length === 1) return openIssue(firstIssue);
    const labels = issueChoiceLabels(issues);
    void Dialog.choose(
      issueBadgeLabel,
      issues.map((issue, index) => ({
        text: labels[index]!,
        onPress: () => openIssue(issue),
      })),
    );
  }, [firstIssue, issueBadgeLabel, navigation, thread.environmentId, thread.issues]);
  const showsSlimIssues =
    Boolean(firstIssue) && !rowLayout.hidden.some((token) => token.id === "issues");
  return { issueBadgeLabel, showsSlimIssues, handleOpenIssues };
}

export type ThreadRowState = ReturnType<typeof useThreadRowState>;
