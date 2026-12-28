import type { ReactNode } from "react";
import { threadGroupRowLayout } from "@t3tools/client-runtime/state/thread-groups";
import { formatModelSlugName } from "@t3tools/shared/model";
import { renderThreadRowStatus } from "./thread-row-status-badge";
import { SymbolView } from "../../components/ui/AppSymbol";
import { QueuedMessageIcon } from "./queued-message-icon";
import { ThreadHostPressureIcon } from "./ThreadHostPressureIcon";
import { selectedThreadRowColors } from "./thread-list-row-appearance";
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

const FADED_CARD_STYLE = { opacity: 0.55 } as const;
const SYNC_DIMMED_STYLE = { opacity: 0.76 } as const;

export function ThreadCardRowContent({
  row,
  state,
  metrics,
  accessibility,
  projectIconReplacement,
}: {
  readonly row: ThreadRowProps;
  readonly state: ThreadRowState;
  readonly metrics: ThreadRowMetrics;
  readonly accessibility: ThreadRowAccessibility;
  readonly projectIconReplacement?: ReactNode;
}) {
  const { thread, rowLayout, outline } = row;
  const { fadeCard, syncDimmed } = state;
  const content = cardItemContent(row, state, metrics);
  const cardContent = (
    <ThreadRowLines
      content={content}
      layout={outline ? threadGroupRowLayout(outline.differences, rowLayout) : rowLayout}
      projectIconReplacement={projectIconReplacement}
      error={cardRowError(thread, state)}
      topTrailing={cardRowTopTrailing(row.hasQueuedMessages, state)}
      status={renderThreadRowStatus(thread, state, accessibility.handleAcknowledgeWoke)}
      belowTitle={cardRowBelowTitle(row, state)}
    />
  );
  // Keep the row mounted when busy or sync status changes its opacity mid-tap.
  // Android can otherwise retain the old status when it drops and recreates the native view.
  const dimmedContent = (
    <View
      collapsable={false}
      style={fadeCard ? FADED_CARD_STYLE : syncDimmed ? SYNC_DIMMED_STYLE : undefined}
    >
      {cardContent}
    </View>
  );
  if (!outline) return dimmedContent;
  return (
    <View className="pl-2" style={{ marginLeft: metrics.projectIconSize }}>
      {dimmedContent}
      {state.snoozedRow && row.snoozeWakeLabelText ? (
        <Text className={cn("text-xs", content.tone.text)}>{row.snoozeWakeLabelText}</Text>
      ) : null}
    </View>
  );
}

function cardRowError(thread: ThreadRowProps["thread"], state: ThreadRowState) {
  const { rawStatus, status, selected } = state;
  if (rawStatus !== "failed" && rawStatus !== "limited") return null;
  const text = thread.runtime?.lastError;
  if (!text) return null;
  const errorClassName =
    status === "limited" ? "text-warning-foreground" : "text-danger-foreground";
  return {
    text,
    className: selected ? selectedThreadRowColors.mutedForegroundClassName : errorClassName,
  };
}

function cardItemContent(
  props: ThreadRowProps,
  state: ThreadRowState,
  metrics: ThreadRowMetrics,
): ThreadRowItemContent {
  const { thread } = props;
  const {
    selected,
    rowAppearance,
    pr,
    providerInstance,
    providerIconUrl,
    providerNameLabel,
    providerStack,
    timeLabel,
  } = state;
  return {
    environmentId: thread.environmentId,
    ...cardItemTitle(thread, state),
    project: props.project,
    projectDisplayName: props.projectDisplayName,
    projectIconFallbacks: props.projectIconFallbacks,
    branch: thread.branch,
    isWorktree: !props.project?.isScratch && Boolean(thread.worktreePath?.trim()),
    issues: thread.issues,
    pr,
    ...cardBadgeActions(props.preview, state),
    environmentLabel: props.environmentLabel,
    environmentMachine: props.environmentMachine,
    agents: providerInstance
      ? {
          instance: providerInstance,
          iconUrl: providerIconUrl,
          nameLabel: props.outline?.differences.model
            ? formatModelSlugName(thread.modelSelection.model)
            : providerNameLabel,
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

function cardItemTitle(thread: ThreadRowProps["thread"], state: ThreadRowState) {
  const {
    recede,
    selected,
    titleColor,
    isRegeneratingTitle,
    selectedForegroundColor,
    foregroundColor,
  } = state;
  const persistent = thread.persistent === true;
  return {
    title: thread.title,
    titleClassName: cn(
      "text-base",
      !recede && "font-t3-medium",
      titleColor,
      isRegeneratingTitle && "opacity-55",
      persistent && "italic",
    ),
    titleLeading: persistent ? (
      <View className="pt-1">
        <PersistentThreadIcon
          color={String(selected ? selectedForegroundColor : foregroundColor)}
        />
      </View>
    ) : null,
  };
}

function cardBadgeActions(preview: ThreadRowProps["preview"], state: ThreadRowState) {
  const { selectionMode, issueBadgeLabel, handleOpenIssues, prBadgeLabel, handleOpenPullRequests } =
    state;
  const canOpenBadges = !preview && !selectionMode;
  return {
    issueAction:
      canOpenBadges && issueBadgeLabel
        ? { label: issueBadgeLabel, onPress: handleOpenIssues }
        : null,
    pullRequestAction:
      canOpenBadges && prBadgeLabel
        ? { label: prBadgeLabel, onPress: handleOpenPullRequests }
        : null,
  };
}

function cardRowBelowTitle(row: ThreadRowProps, state: ThreadRowState) {
  return state.archiveStatus?.status === "archive-failed" || row.searchMatch ? (
    <ThreadCardRowDetails row={row} state={state} />
  ) : null;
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

function cardRowTopTrailing(
  hasQueuedMessages: ThreadRowProps["hasQueuedMessages"],
  state: ThreadRowState,
) {
  if (!hasQueuedMessages && !state.pinnedRow && !state.hostPressure) {
    return undefined;
  }
  return <ThreadCardRowIndicators hasQueuedMessages={hasQueuedMessages} state={state} />;
}

function ThreadCardRowIndicators({
  hasQueuedMessages,
  state,
}: {
  readonly hasQueuedMessages?: boolean;
  readonly state: ThreadRowState;
}) {
  const { selected, pinnedRow, rowAppearance, hostPressure } = state;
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
    </>
  );
}
