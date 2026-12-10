import { formatModelSlugName } from "@t3tools/shared/model";
import { renderThreadRowStatus } from "./thread-row-status-badge";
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
  const { thread, rowLayout, outline } = row;
  const { fadeCard, selected } = state;
  const content = cardItemContent(row, state, metrics);
  const cardContent = (
    <ThreadRowLines
      content={content}
      layout={outline?.differences.layout ?? rowLayout}
      error={cardRowError(thread, state)}
      topTrailing={cardRowTopTrailing(
        row.hasQueuedMessages,
        state,
        accessibility.actionWaitingAccessibilityLabel,
      )}
      status={renderThreadRowStatus(thread, state, accessibility.handleAcknowledgeWoke)}
      belowTitle={cardRowBelowTitle(row, state)}
    />
  );
  const fadedContent = fadeCard ? (
    <View style={{ opacity: 0.55 }}>{cardContent}</View>
  ) : (
    cardContent
  );
  if (!outline) return fadedContent;
  return (
    <View>
      {outline.heading ? (
        <Text
          className={cn(
            "mb-2 font-t3-medium text-sm",
            selected
              ? selectedThreadRowColors.foregroundClassName
              : state.rowAppearance.foregroundClassName,
          )}
          numberOfLines={1}
        >
          {outline.heading}
        </Text>
      ) : null}
      <View className="ml-1 border-l border-border-subtle pl-3">
        {fadedContent}
        {state.snoozedRow && row.snoozeWakeLabelText ? (
          <Text className={cn("text-xs", content.tone.text)}>{row.snoozeWakeLabelText}</Text>
        ) : null}
      </View>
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
    projectIconFallbacks: props.projectIconFallbacks,
    branch: thread.branch,
    isWorktree: Boolean(thread.worktreePath?.trim()),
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
          earlier: props.outline ? [] : providerStack.slice(0, -1),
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
    rowAppearance,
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
      selected ? selectedThreadRowColors.foregroundClassName : rowAppearance.foregroundClassName,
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
  actionWaitingAccessibilityLabel: ThreadRowAccessibility["actionWaitingAccessibilityLabel"],
) {
  if (
    !hasQueuedMessages &&
    !state.pinnedRow &&
    !state.hostPressure &&
    !actionWaitingAccessibilityLabel
  ) {
    return undefined;
  }
  return (
    <ThreadCardRowIndicators
      hasQueuedMessages={hasQueuedMessages}
      state={state}
      actionWaitingAccessibilityLabel={actionWaitingAccessibilityLabel}
    />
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
