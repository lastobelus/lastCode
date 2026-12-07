import { UNREAD_STATUS_LABEL } from "./thread-row-status-badge";
import {
  THREAD_LIST_V2_ROW_CONTENT_CLASS_NAME,
  selectedThreadRowColors,
} from "./thread-list-v2-row-appearance";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { View } from "react-native";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ProjectFavicon } from "../../components/ProjectFavicon";
import { cn } from "../../lib/cn";
import { ThreadHostPressureIcon } from "./ThreadHostPressureIcon";
import { renderThreadIssueBadge } from "./thread-row-item-nodes";
import { QueuedMessageIcon } from "./queued-message-icon";
import { PersistentThreadIcon } from "./PersistentThreadIcon";
import { ThreadSearchMatchExcerpt } from "./thread-search-match";
import type { ThreadRowProps } from "./thread-row-props";
import type { ThreadRowState } from "./use-thread-row-state";
import type { ThreadRowMetrics } from "./use-thread-row-appearance";

export function ThreadSlimRowContent({
  row: props,
  state,
  metrics,
}: {
  readonly row: ThreadRowProps;
  readonly state: ThreadRowState;
  readonly metrics: ThreadRowMetrics;
}) {
  const { thread, snoozeWakeLabelText } = props;
  const {
    sidebarPane,
    selected,
    rowAppearance,
    isRevealUnread,
    snoozedRow,
    pinnedRow,
    hostPressure,
    archiveStatus,
    pendingSync,
    showsSlimIssues,
    issueBadgeLabel,
    handleOpenIssues,
    slimStatusLabel,
    timeLabel,
  } = state;
  return (
    <View
      className={cn(
        THREAD_LIST_V2_ROW_CONTENT_CLASS_NAME,
        "min-h-[44px] flex-row items-center gap-2 py-2",
        sidebarPane && "px-3",
      )}
    >
      {props.project ? (
        <View className={selected && snoozedRow ? undefined : "opacity-40"}>
          <ProjectFavicon
            environmentId={thread.environmentId}
            faviconPath={props.project.faviconPath}
            projectIcon={props.project.projectIcon}
            size={metrics.projectIconSize}
            projectTitle={props.project.title}
            workspaceRoot={props.project.workspaceRoot}
            fallbackProjects={props.projectIconFallbacks ?? []}
          />
        </View>
      ) : null}
      <View className="min-w-0 flex-1">
        <ThreadSlimRowTitle thread={thread} state={state} />
        <ThreadSlimRowDetails row={props} state={state} />
      </View>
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
      {showsSlimIssues
        ? renderThreadIssueBadge({
            issues: thread.issues,
            issueAction:
              !props.preview && issueBadgeLabel
                ? { label: issueBadgeLabel, onPress: handleOpenIssues }
                : null,
            tone: {
              text: selected
                ? selectedThreadRowColors.mutedForegroundClassName
                : rowAppearance.tertiaryForegroundClassName,
              icon: selected
                ? selectedThreadRowColors.mutedIconTintClassName
                : rowAppearance.tertiaryIconTintClassName,
            },
          })
        : null}
      {props.hasQueuedMessages ? <QueuedMessageIcon selected={selected} /> : null}
      {isRevealUnread ? (
        <SymbolView
          name={UNREAD_STATUS_LABEL.icon}
          size={8}
          tintColorClassName={
            selected
              ? selectedThreadRowColors.iconTintClassName
              : UNREAD_STATUS_LABEL.iconTintClassName
          }
          type="monochrome"
        />
      ) : null}
      {!archiveStatus && !pendingSync && snoozedRow && snoozeWakeLabelText !== undefined ? (
        <View className="flex-row items-center gap-1">
          <SymbolView
            name="alarm"
            size={12}
            tintColorClassName={
              selected
                ? selectedThreadRowColors.mutedIconTintClassName
                : "accent-adaptive-sky-600-400"
            }
            type="monochrome"
          />
          <Text
            className={cn(
              "font-mono text-sm tabular-nums",
              selected
                ? selectedThreadRowColors.mutedForegroundClassName
                : "text-adaptive-sky-600-400",
            )}
          >
            {snoozeWakeLabelText}
          </Text>
        </View>
      ) : (
        <Text
          className={cn(
            "font-mono text-sm tabular-nums",
            selected
              ? selectedThreadRowColors.mutedForegroundClassName
              : rowAppearance.tertiaryForegroundClassName,
          )}
        >
          {slimStatusLabel ?? timeLabel}
        </Text>
      )}
    </View>
  );
}

function ThreadSlimRowTitle({
  thread,
  state,
}: {
  readonly thread: EnvironmentThreadShell;
  readonly state: ThreadRowState;
}) {
  const {
    selected,
    rowAppearance,
    selectedForegroundColor,
    mutedForegroundColor,
    isRegeneratingTitle,
    providerNameLabel,
  } = state;
  return (
    <>
      <View className="flex-row items-center gap-1.5">
        {thread.persistent === true ? (
          <PersistentThreadIcon
            color={String(selected ? selectedForegroundColor : mutedForegroundColor)}
          />
        ) : null}
        <Text
          className={cn(
            "flex-1 text-base",
            selected
              ? selectedThreadRowColors.foregroundClassName
              : rowAppearance.mutedForegroundClassName,
            isRegeneratingTitle && "opacity-55",
            thread.persistent === true && "italic",
          )}
          numberOfLines={1}
        >
          {thread.title}
        </Text>
      </View>
      {providerNameLabel ? (
        <Text
          className={cn(
            "text-xs",
            selected
              ? selectedThreadRowColors.mutedForegroundClassName
              : rowAppearance.tertiaryForegroundClassName,
          )}
          ellipsizeMode="middle"
          numberOfLines={1}
        >
          {providerNameLabel}
        </Text>
      ) : null}
    </>
  );
}

function ThreadSlimRowDetails({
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
        <Text className="mt-1 text-xs text-warning-foreground" accessibilityLiveRegion="polite">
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
