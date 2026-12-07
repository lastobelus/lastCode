import { ThreadRowStatus } from "./thread-row-status-badge";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { resolveThreadWorkingStartedAt } from "@t3tools/client-runtime/state/models";
import { SymbolView } from "../../components/ui/AppSymbol";
import { QueuedMessageIcon } from "./queued-message-icon";
import { ThreadHostPressureIcon } from "./ThreadHostPressureIcon";
import { selectedThreadRowColors } from "./thread-list-v2-row-appearance";
import { View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { PersistentThreadIcon } from "./PersistentThreadIcon";
import { ThreadSearchMatchExcerpt } from "./thread-search-match";
import type { ThreadRowProps } from "./thread-row-props";
import type { ThreadRowState } from "./use-thread-row-state";
import type { ThreadRowAccessibility } from "./use-thread-row-accessibility";
import { ThreadRowLines } from "./thread-row-lines";
import type { ThreadRowItemContent } from "./thread-row-item-nodes";
import type { ThreadRowMetrics } from "./use-thread-row-appearance";

export function ThreadCardRowContent({
  row,
  state,
  metrics,
  accessibility,
}: {
  readonly row: ThreadRowProps;
  readonly state: ThreadRowState;
  readonly metrics: ThreadRowMetrics;
  readonly accessibility: ThreadRowAccessibility;
}) {
  const { thread, rowLayout } = row;
  const { fadeCard, rawStatus, archiveStatus, status, selected, pinnedRow, hostPressure } = state;
  const hasTopTrailing = Boolean(
    row.hasQueuedMessages ||
    pinnedRow ||
    hostPressure ||
    accessibility.actionWaitingAccessibilityLabel,
  );
  const showsError =
    (rawStatus === "failed" || rawStatus === "limited") && Boolean(thread.runtime?.lastError);
  const cardContent = (
    <ThreadRowLines
      content={cardItemContent(row, state, metrics)}
      layout={rowLayout}
      error={
        showsError
          ? {
              text: thread.runtime?.lastError ?? "",
              className: selected
                ? selectedThreadRowColors.mutedForegroundClassName
                : runErrorColor(status),
            }
          : null
      }
      topTrailing={
        hasTopTrailing ? (
          <ThreadCardRowIndicators
            hasQueuedMessages={row.hasQueuedMessages}
            state={state}
            actionWaitingAccessibilityLabel={accessibility.actionWaitingAccessibilityLabel}
          />
        ) : undefined
      }
      status={threadCardRowStatus(thread, state, accessibility.handleAcknowledgeWoke)}
      belowTitle={
        archiveStatus?.status === "archive-failed" || row.searchMatch ? (
          <ThreadCardRowDetails row={row} state={state} />
        ) : null
      }
    />
  );
  return fadeCard ? <View style={{ opacity: 0.55 }}>{cardContent}</View> : cardContent;
}

function runErrorColor(status: ThreadRowState["status"]) {
  return status === "limited" ? "text-warning-foreground" : "text-danger-foreground";
}

function cardItemContent(
  props: ThreadRowProps,
  state: ThreadRowState,
  metrics: ThreadRowMetrics,
): ThreadRowItemContent {
  const { thread } = props;
  const {
    recede,
    selected,
    rowAppearance,
    isRegeneratingTitle,
    selectedForegroundColor,
    foregroundColor,
    pr,
    prBadgeLabel,
    handleOpenPullRequests,
    issueBadgeLabel,
    handleOpenIssues,
    providerInstance,
    providerIconUrl,
    providerNameLabel,
    providerStack,
    timeLabel,
  } = state;
  return {
    environmentId: thread.environmentId,
    title: thread.title,
    titleClassName: cn(
      "text-base",
      !recede && "font-t3-medium",
      selected ? selectedThreadRowColors.foregroundClassName : rowAppearance.foregroundClassName,
      isRegeneratingTitle && "opacity-55",
      thread.persistent === true && "italic",
    ),
    titleLeading:
      thread.persistent === true ? (
        <View className="pt-1">
          <PersistentThreadIcon
            color={String(selected ? selectedForegroundColor : foregroundColor)}
          />
        </View>
      ) : null,
    project: props.project,
    projectIconFallbacks: props.projectIconFallbacks,
    branch: thread.branch,
    isWorktree: Boolean(thread.worktreePath?.trim()),
    issues: thread.issues,
    pr,
    issueAction:
      !props.preview && issueBadgeLabel
        ? { label: issueBadgeLabel, onPress: handleOpenIssues }
        : null,
    pullRequestAction:
      !props.preview && prBadgeLabel
        ? { label: prBadgeLabel, onPress: handleOpenPullRequests }
        : null,
    environmentLabel: props.environmentLabel,
    environmentMachine: props.environmentMachine,
    agents: providerInstance
      ? {
          instance: providerInstance,
          iconUrl: providerIconUrl,
          nameLabel: providerNameLabel,
          earlier: providerStack.slice(0, -1),
        }
      : null,
    subagents: thread.runningSubagentCount ?? 0,
    timeLabel,
    metrics,
    tone: {
      text: selected
        ? selectedThreadRowColors.mutedForegroundClassName
        : rowAppearance.tertiaryForegroundClassName,
      icon: selected
        ? selectedThreadRowColors.mutedIconTintClassName
        : rowAppearance.tertiaryIconTintClassName,
      mutedIcon: rowAppearance.mutedIconTintClassName,
      time: selected
        ? selectedThreadRowColors.foregroundClassName
        : rowAppearance.tertiaryForegroundClassName,
      providerSurfaceColor: rowAppearance.providerIconSurfaceColor,
    },
  };
}

function ThreadCardRowDetails({
  row: props,
  state,
}: {
  readonly row: ThreadRowProps;
  readonly state: ThreadRowState;
}) {
  const { archiveStatus, sidebarPane, selected } = state;
  return (
    <>
      {archiveStatus?.status === "archive-failed" ? (
        <Text className="text-xs text-warning-foreground" accessibilityLiveRegion="polite">
          {archiveStatus.description}
        </Text>
      ) : null}
      {props.searchMatch ? (
        <ThreadSearchMatchExcerpt
          sidebar={sidebarPane}
          match={props.searchMatch}
          query={props.searchQuery ?? ""}
          selected={selected}
        />
      ) : null}
    </>
  );
}

function ThreadCardRowIndicators({
  hasQueuedMessages,
  state,
  actionWaitingAccessibilityLabel,
}: {
  readonly hasQueuedMessages?: boolean;
  readonly state: ThreadRowState;
  readonly actionWaitingAccessibilityLabel?: string;
}) {
  const { selected, pinnedRow, rowAppearance, hostPressure, selectedForegroundColor } = state;
  return (
    <>
      {hasQueuedMessages ? <QueuedMessageIcon selected={selected} /> : null}
      {pinnedRow ? (
        <SymbolView
          name="pin"
          size={11}
          tintColorClassName={
            selected
              ? selectedThreadRowColors.mutedIconTintClassName
              : rowAppearance.mutedIconTintClassName
          }
          type="monochrome"
        />
      ) : null}
      {hostPressure ? (
        <ThreadHostPressureIcon
          note={hostPressure}
          tintColorClassName={
            selected ? selectedThreadRowColors.iconTintClassName : "accent-warning-foreground"
          }
        />
      ) : null}
      {actionWaitingAccessibilityLabel ? (
        <SymbolView
          accessibilityLabel={actionWaitingAccessibilityLabel}
          name="clock.arrow.circlepath"
          size={12}
          tintColor={selected ? String(selectedForegroundColor) : "#eab308"}
          type="monochrome"
        />
      ) : null}
    </>
  );
}

function threadCardRowStatus(
  thread: EnvironmentThreadShell,
  {
    selected,
    showsWoke,
    statusEntry,
    statusLabel,
    status,
    pendingSync,
    pendingLabel,
    rowAppearance,
  }: ThreadRowState,
  handleAcknowledgeWoke: () => void,
) {
  if (pendingSync) {
    return (
      <Text
        className={cn(
          "text-xs",
          selected
            ? selectedThreadRowColors.foregroundClassName
            : rowAppearance.tertiaryForegroundClassName,
        )}
      >
        {pendingLabel}
      </Text>
    );
  }
  return showsWoke ? (
    <ThreadRowStatus
      environmentId={thread.environmentId}
      selected={selected}
      value={{ kind: "woke", onDismiss: handleAcknowledgeWoke }}
    />
  ) : statusEntry ? (
    <ThreadRowStatus
      environmentId={thread.environmentId}
      selected={selected}
      value={{
        kind: "run",
        label: statusEntry,
        labelText: statusLabel,
        timerStartedAt:
          status === "preparing" || status === "working"
            ? resolveThreadWorkingStartedAt(thread)
            : status === "waiting"
              ? (thread.latestRun?.completedAt ?? null)
              : null,
      }}
    />
  ) : undefined;
}
