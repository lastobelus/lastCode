import {
  resolveThreadRowStatusEntry,
  ThreadRowStatus,
  UNREAD_STATUS_LABEL,
} from "./thread-row-status-badge";
import { threadRowItemNode } from "./thread-row-item-nodes";
import { ThreadRowCardFrame } from "./thread-row-card-frame";
import { useThreadRowProcessControls } from "./use-thread-row-process-controls";
import { isThreadAnnotationRevealUnseen } from "@t3tools/shared/threadAnnotation";
import * as Dialog from "../../components/ui/Dialog";
import type { ThreadRowProviderInstance } from "./thread-provider-instance";
import {
  THREAD_LIST_V2_ROW_CONTENT_CLASS_NAME,
  selectedThreadRowColors,
  getThreadListV2NewBranchMenuTitle,
  getThreadListV2RowAppearance,
} from "./thread-list-v2-row-appearance";
import { RowPressable } from "../../components/ui/RowPressable";
import { CustomSnoozeSheet } from "./CustomSnoozeSheet";
import { appAtomRegistry } from "../../state/atom-registry";
import { threadArrangementOpenAtom } from "../../state/thread-order";
import type { ThreadMoveDestination } from "./threadOrder";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import type { EnvironmentThreadSearchMatch } from "@t3tools/client-runtime/state/thread-search";
import {
  resolveThreadWorkingStartedAt,
  threadRuntimeBlocksMarkUnread,
  threadRuntimeIsActive,
} from "@t3tools/client-runtime/state/models";
import { type EnvironmentId, type EnvironmentMachineKind } from "@t3tools/contracts";
import type { SnoozePresetSetting } from "@t3tools/contracts/settings";
import { canSnooze, type SnoozePreset } from "@t3tools/client-runtime/state/thread-settled";
import { threadChipCopyTarget } from "@t3tools/client-runtime/thread-reference";
import type { MenuAction } from "@react-native-menu/menu";
import { useNavigation } from "@react-navigation/native";
import { msg, T, useGT, useMessages, plural, part, type Msg } from "gt-react-native";
import { useAtomValue } from "@effect/atom-react";
import { actionRunningPresentation } from "@t3tools/shared/actionResume";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import * as Cause from "effect/Cause";
import { memo, useCallback, useMemo, useState, type ComponentProps, type ReactNode } from "react";
import { Platform, Pressable, useWindowDimensions, View, type TextLayoutEvent } from "react-native";
import type { SwipeableMethods } from "react-native-gesture-handler/ReanimatedSwipeable";

import { m as resolveMessage } from "../../i18n/messages";
import type { ThreadListProvider } from "../../state/thread-list-environments";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Menu } from "../../components/ui/Menu";
import { EnvironmentMachineSymbol } from "../../components/EnvironmentMachineSymbol";
import { ProjectFavicon } from "../../components/ProjectFavicon";
import { providerInstanceNameLabel } from "../../components/ProviderIcon";
import { useNowAfter } from "../../lib/clock";
import { cn } from "../../lib/cn";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { copyThreadReference } from "../../lib/copyThreadReference";
import { useUniwindTheme } from "../../lib/useUniwindTheme";
import type { PendingNewTask } from "../../state/use-pending-new-tasks";
import {
  pendingDraftBranchNeedsRefs,
  resolvePendingDraftBranch,
} from "../../state/pending-new-tasks-model";
import { useBranches } from "../../state/queries";
import { useNewTaskProjectDefaults } from "./use-new-task-project-defaults";
import {
  resolveThreadPrBadgeAction,
  type ThreadPrPresentation,
} from "../../state/thread-pr-presentation";
import { threadEnvironment } from "../../state/threads";
import { terminalEnvironment } from "../../state/terminal";
import { previewEnvironment } from "../../state/preview";
import { beginStopThreadProcessesFeedback } from "../../state/stop-thread-processes-feedback";
import { useAtomCommand } from "../../state/use-atom-command";
import { useThreadPr } from "../../state/use-thread-pr";
import { useSwipeRowDormant } from "../home/swipe-row-activation";
import { ThreadSwipeable } from "../home/thread-swipe-actions";
import {
  LINKED_ARCHIVE_STATUS_ACTION,
  showLastCodeLinkedArchiveStatus,
} from "../archive/lastCodeLinkedArchiveRecovery";
import { buildThreadTitleRegenerationMenuItems } from "./thread-title-regeneration-menu";
import { useCanMoveThreadWorkspace } from "./useThreadWorkspace";
import { canTurnThreadIntoProject, turnThreadIntoProject } from "./turnThreadIntoProject";
import { threadCanStartHandoff } from "@t3tools/client-runtime/state/peerLinks";
import {
  threadListV2ShowMoreAccessibilityLabel,
  resolveThreadListV2CleanupActions,
  resolveThreadListV2SnoozeGateExpiryMs,
  resolveThreadListV2SnoozeMenuSelection,
  resolveThreadListV2SnoozePresets,
  threadHasUnseenCompletion,
  resolveThreadListV2RowStatus,
  resolveThreadListV2Status,
  resolveThreadListV2ProviderStack,
  resolveThreadListV2SwipeActions,
  layoutThreadListV2RowMenuActions,
  threadListV2RowAccessibilityLabel,
  withThreadListV2ArchiveAction,
  threadListV2ArchiveFailureActionId,
} from "./threadListV2";
import { QueuedMessageIcon } from "./queued-message-icon";
import { shouldRecedeThreadRow } from "./thread-row-emphasis";
import { PersistentThreadIcon } from "./PersistentThreadIcon";
import {
  buildThreadPersistenceMenuItems,
  persistenceIntentForMenuEvent,
  withThreadMenuDividers,
} from "./thread-persistence-menu";
import { resolveWorktreeCleanupStatus, shouldShowActionWaitingIndicator } from "./thread-status";
import {
  LINKED_ARCHIVE_STATUS_LABEL,
  presentThreadArchive,
} from "@t3tools/client-runtime/state/thread-archive";
import { ThreadSearchMatchExcerpt } from "./thread-search-match";
import {
  ThreadHostPressureIcon,
  showThreadHostPressureNote,
  useThreadHostPressureNote,
} from "./ThreadHostPressureIcon";
import { useScaledTextRole } from "../settings/appearance/useScaledTextRole";
import {
  resolveSidebarRowLines,
  type SidebarRowLayout,
  type SidebarRowToken,
} from "@t3tools/client-runtime/thread-row-layout";

export {
  ThreadRowStatus,
  threadRowStatusLabel,
  type ThreadRowStatusValue,
} from "./thread-row-status-badge";
export { threadRowItemNode };

/** A menu action as a table holds it: its `title` is a `msg()` message until the menu opens. */
type UnresolvedMenuAction = Omit<MenuAction, "title"> & { readonly title: string | Msg };

const CARD_MENU_ACTIONS: UnresolvedMenuAction[] = [
  { id: "settle", title: msg({ context: "verb, thread action" })`Settle`, image: "checkmark" },
  {
    id: "delete",
    title: msg({ context: "verb, thread action" })`Delete`,
    image: "trash",
    attributes: { destructive: true },
  },
];

const SLIM_MENU_ACTIONS: UnresolvedMenuAction[] = [
  {
    id: "unsettle",
    title: msg({ context: "verb, thread action" })`Un-settle`,
    image: "arrow.uturn.backward",
  },
  {
    id: "delete",
    title: msg({ context: "verb, thread action" })`Delete`,
    image: "trash",
    attributes: { destructive: true },
  },
];

const SNOOZED_MENU_ACTIONS: UnresolvedMenuAction[] = [
  { id: "unsnooze", title: msg("Wake thread"), image: "clock" },
  {
    id: "delete",
    title: msg({ context: "verb, thread action" })`Delete`,
    image: "trash",
    attributes: { destructive: true },
  },
];

const LEGACY_MENU_ACTIONS: UnresolvedMenuAction[] = [
  {
    id: "archive",
    title: msg({ context: "verb, thread action" })`Archive`,
    image: "archivebox",
  },
  {
    id: "delete",
    title: msg({ context: "verb, thread action" })`Delete`,
    image: "trash",
    attributes: { destructive: true },
  },
];

const FAILED_CLEANUP_MENU_ACTIONS: UnresolvedMenuAction[] = [
  {
    id: "retry-worktree-cleanup",
    title: msg({ context: "retry worktree cleanup" })`Retry`,
    image: "arrow.clockwise",
  },
  { id: "keep-worktree", title: msg("Keep worktree"), image: "externaldrive" },
];

function ThreadListV2Section(props: {
  readonly label: string;
  readonly pane?: "screen" | "sidebar";
  readonly tone?: "default" | "snoozed";
  readonly disclosure?: {
    readonly expanded: boolean;
    readonly disabled?: boolean;
    readonly onToggle: () => void;
    readonly accessibilityLabel: string;
    readonly accessibilityHint: string;
  };
}) {
  const snoozed = props.tone === "snoozed";
  const sidebarPane = props.pane === "sidebar";
  const className = cn(
    "mb-1.5 mt-4 flex-row items-center gap-2.5",
    props.pane === "sidebar" ? "px-3" : "px-5",
  );
  const content = (
    <>
      <Text
        className={cn(
          "text-xs font-t3-medium",
          sidebarPane
            ? "text-drawer-foreground-muted"
            : snoozed
              ? "text-foreground-secondary"
              : "text-foreground-tertiary",
        )}
      >
        {props.label}
      </Text>
      <View
        className={cn(
          "h-px flex-1",
          snoozed ? "bg-primary/20" : sidebarPane ? "bg-drawer-border" : "bg-border",
        )}
      />
      {props.disclosure ? (
        <SymbolView
          name="chevron.down"
          size={10}
          tintColorClassName={
            sidebarPane
              ? "accent-drawer-foreground-muted"
              : snoozed
                ? "accent-icon-muted"
                : "accent-foreground-muted"
          }
          type="monochrome"
          style={{ transform: [{ rotate: props.disclosure.expanded ? "180deg" : "0deg" }] }}
        />
      ) : null}
    </>
  );

  return props.disclosure ? (
    <Pressable
      accessibilityHint={props.disclosure.accessibilityHint}
      accessibilityLabel={props.disclosure.accessibilityLabel}
      accessibilityRole="button"
      accessibilityState={{
        disabled: props.disclosure.disabled,
        expanded: props.disclosure.expanded,
      }}
      className={className}
      disabled={props.disclosure.disabled}
      onPress={props.disclosure.onToggle}
      style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
    >
      {content}
    </Pressable>
  ) : (
    <View className={className}>{content}</View>
  );
}

const ThreadListV2SectionDivider = memo(function ThreadListV2SectionDivider(props: {
  readonly label: string;
  readonly pane?: "screen" | "sidebar";
}) {
  return <ThreadListV2Section {...props} />;
});

type ThreadListV2ShelfHeaderProps = {
  readonly count: number;
  readonly disabled?: boolean;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly pane?: "screen" | "sidebar";
};

const TRIAGE_MENU_ACTION_IDS = new Set(["settle", "snooze", "unsettle", "unsnooze"]);

const SHELF_COPY = {
  working: {
    label: msg({ context: "thread list section" })`Working`,
    count: ({ count }: { count: number }) =>
      msg`${plural(
        { count },
        {
          one: part`${{ count }} working thread`,
          other: part`${{ count }} working threads`,
        },
      )}`,
    collapse: msg("Collapses the working threads."),
    expand: msg("Expands the working threads."),
  },
  snoozed: {
    label: msg({ context: "thread list section" })`Snoozed`,
    count: ({ count }: { count: number }) =>
      msg`${plural(
        { count },
        {
          one: part`${{ count }} snoozed thread`,
          other: part`${{ count }} snoozed threads`,
        },
      )}`,
    collapse: msg("Collapses the snoozed threads."),
    expand: msg("Expands the snoozed threads."),
  },
  settled: {
    label: msg({ context: "thread list section" })`Settled`,
    count: ({ count }: { count: number }) =>
      msg`${plural(
        { count },
        {
          one: part`${{ count }} settled thread`,
          other: part`${{ count }} settled threads`,
        },
      )}`,
    collapse: msg("Collapses the settled threads."),
    expand: msg("Expands the settled threads."),
  },
} as const;

function ThreadListV2ShelfHeader(
  props: ThreadListV2ShelfHeaderProps & { readonly kind: keyof typeof SHELF_COPY },
) {
  const gt = useGT();
  const m = useMessages();
  const copy = SHELF_COPY[props.kind];
  const label = m(copy.label);
  return (
    <ThreadListV2Section
      label={props.expanded ? label : gt`${{ label }} (${{ count: props.count }})`}
      pane={props.pane}
      tone={props.kind === "snoozed" ? "snoozed" : "default"}
      disclosure={{
        expanded: props.expanded,
        disabled: props.disabled,
        onToggle: props.onToggle,
        accessibilityLabel: m(copy.count({ count: props.count })),
        accessibilityHint: m(props.expanded ? copy.collapse : copy.expand),
      }}
    />
  );
}

export const ThreadListV2WorkingShelfHeader = memo(function ThreadListV2WorkingShelfHeader(
  props: ThreadListV2ShelfHeaderProps,
) {
  return <ThreadListV2ShelfHeader {...props} kind="working" />;
});

export const ThreadListV2SnoozedShelfHeader = memo(function ThreadListV2SnoozedShelfHeader(
  props: ThreadListV2ShelfHeaderProps,
) {
  return <ThreadListV2ShelfHeader {...props} kind="snoozed" />;
});

export const ThreadListV2SettledShelfHeader = memo(function ThreadListV2SettledShelfHeader(
  props: ThreadListV2ShelfHeaderProps,
) {
  return <ThreadListV2ShelfHeader {...props} kind="settled" />;
});

export const ThreadListV2ShowMoreRow = memo(function ThreadListV2ShowMoreRow(props: {
  readonly pane?: "screen" | "sidebar";
  readonly hiddenCount: number;
  /** Older settled threads are loading, or their last read failed. */
  readonly state?: "loading" | "failed";
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const label =
    props.state === "loading"
      ? gt({ context: "older threads are loading" })`Loading`
      : props.state === "failed"
        ? gt`Could not load older threads. Retry`
        : gt`${plural(
            { count: props.hiddenCount },
            {
              one: part`Show more (${{ count: props.hiddenCount }} settled hidden)`,
              other: part`Show more (${{ count: props.hiddenCount }} settled hidden)`,
            },
          )}`;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={
        props.state === undefined
          ? threadListV2ShowMoreAccessibilityLabel(props.hiddenCount, messages)
          : label
      }
      disabled={props.state === "loading"}
      onPress={props.onPress}
      className="mx-4 mt-2 items-center rounded-lg border border-dashed border-border py-2.5"
      style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
    >
      <Text
        className={
          props.pane === "sidebar"
            ? "text-xs font-t3-medium text-drawer-foreground-muted"
            : "text-xs font-t3-medium text-foreground-muted"
        }
      >
        {label}
      </Text>
    </Pressable>
  );
});

const PENDING_TASK_MENU_ACTIONS: UnresolvedMenuAction[] = [
  {
    id: "delete",
    title: msg({ context: "verb, thread action" })`Delete`,
    image: "trash",
    attributes: { destructive: true },
  },
];

const DRAFT_TASK_MENU_ACTIONS: UnresolvedMenuAction[] = [
  {
    id: "delete",
    title: msg({ context: "verb, thread action" })`Discard`,
    image: "trash",
    attributes: { destructive: true },
  },
];

export const ThreadListV2PendingRow = memo(function ThreadListV2PendingRow(props: {
  readonly pendingTask: PendingNewTask;
  readonly selected?: boolean;
  readonly project: EnvironmentProject | null;
  readonly environmentLabel: string | null;
  readonly environmentMachine?: EnvironmentMachineKind;
  readonly pane?: "screen" | "sidebar";
  readonly showPendingDivider: boolean;
  readonly showTrailingDivider?: boolean;
  readonly onSelectPendingTask: (pendingTask: PendingNewTask) => void;
  readonly onDeletePendingTask: (pendingTask: PendingNewTask) => void;
  readonly fullSwipeWidth?: number;
  readonly onSwipeableWillOpen: (methods: SwipeableMethods) => void;
  readonly onSwipeableClose: (methods: SwipeableMethods) => void;
  readonly activationKey?: string;
  readonly simultaneousSwipeGesture?: ComponentProps<typeof ThreadSwipeable>["simultaneousWith"];
}) {
  const { pendingTask, onSelectPendingTask, onDeletePendingTask } = props;
  const { width: windowWidth, fontScale } = useWindowDimensions();
  const titleTypography = useScaledTextRole("body");
  const metadataTypography = useScaledTextRole("label");
  const projectIconSize = titleTypography.fontSize * 1.25 * fontScale;
  const machineIconSize = metadataTypography.fontSize * fontScale;
  // Android's nonlinear system text scaling can differ from the fontScale estimate.
  const [androidTitleLineHeight, setTitleLineHeight] = useState(
    titleTypography.lineHeight * fontScale,
  );
  const titleLineHeight =
    Platform.OS === "android" ? androidTitleLineHeight : titleTypography.lineHeight * fontScale;
  const dormant = useSwipeRowDormant(props.activationKey);
  const theme = useUniwindTheme();
  const sidebarPane = props.pane === "sidebar";
  const selected = props.selected ?? false;
  const rowAppearance = getThreadListV2RowAppearance(theme, sidebarPane, selected);
  const gt = useGT();
  const m = useMessages();
  const isDraft = pendingTask.kind === "draft";
  const deleteLabel = isDraft
    ? gt({ context: "verb, thread action" })`Discard`
    : gt({ context: "verb, thread action" })`Delete`;
  const handleDelete = useCallback(
    () => onDeletePendingTask(pendingTask),
    [onDeletePendingTask, pendingTask],
  );
  const deleteAction = useMemo(
    () => ({
      accessibilityLabel: isDraft
        ? gt`Discard ${{ title: pendingTask.title }}`
        : gt`Delete ${{ title: pendingTask.title }}`,
      destructive: true,
      icon: "trash" as const,
      label: deleteLabel,
      onPress: handleDelete,
    }),
    [deleteLabel, gt, handleDelete, isDraft, pendingTask.title],
  );
  const projectCwd = props.project?.workspaceRoot || null;
  // Drafts only; the reads are shared per-project atoms, and queued rows skip them.
  const projectDefaults = useNewTaskProjectDefaults(isDraft ? props.project : null);
  const draftDefaults = {
    canChooseWorkspace: !projectDefaults.isScratch,
    defaultMode: projectDefaults.defaultWorkspaceMode,
    defaultModeSettled: projectDefaults.defaultWorkspaceModeSettled,
  };
  const draftBranchRefs = useBranches({
    environmentId: pendingTask.environmentId,
    cwd:
      isDraft && pendingDraftBranchNeedsRefs(pendingTask.draft, draftDefaults) ? projectCwd : null,
  });
  const branch = isDraft
    ? resolvePendingDraftBranch({
        draft: pendingTask.draft,
        defaults: draftDefaults,
        isGitRepo: draftBranchRefs.data?.isRepo ?? true,
        branches: draftBranchRefs.data?.refs ?? [],
        projectCwd,
      })
    : pendingTask.branch;

  const handleMenuAction = useCallback(
    ({ nativeEvent }: { readonly nativeEvent: { readonly event: string } }) => {
      if (nativeEvent.event === "delete") onDeletePendingTask(pendingTask);
    },
    [onDeletePendingTask, pendingTask],
  );

  const titleTextInset = props.project ? projectIconSize + 8 : 0;
  const rowContent = (
    <>
      <View className="flex-row items-start gap-2">
        {props.project ? (
          <View className="justify-center" style={{ height: titleLineHeight }}>
            <ProjectFavicon
              environmentId={pendingTask.environmentId}
              faviconPath={props.project.faviconPath}
              projectIcon={props.project.projectIcon}
              size={projectIconSize}
              projectTitle={props.project.title}
              workspaceRoot={props.project.workspaceRoot}
            />
          </View>
        ) : null}
        <Text
          className={cn(
            "flex-1 text-base font-t3-medium",
            selected
              ? selectedThreadRowColors.foregroundClassName
              : rowAppearance.foregroundClassName,
          )}
          numberOfLines={2}
          onTextLayout={
            Platform.OS === "android"
              ? ({ nativeEvent }) => {
                  const firstLine = nativeEvent.lines[0];
                  if (firstLine && Math.abs(firstLine.height - titleLineHeight) > 0.5) {
                    setTitleLineHeight(firstLine.height);
                  }
                }
              : undefined
          }
        >
          {pendingTask.title}
        </Text>
        {isDraft ? (
          <View className="flex-row items-center gap-1" style={{ minHeight: titleLineHeight }}>
            <SymbolView
              name="square.and.pencil"
              size={13}
              tintColorClassName={
                selected
                  ? selectedThreadRowColors.iconTintClassName
                  : "accent-adaptive-amber-700-300"
              }
              type="monochrome"
              weight="semibold"
            />
            <Text
              className={cn(
                "text-xs font-t3-bold",
                selected
                  ? selectedThreadRowColors.foregroundClassName
                  : "text-adaptive-amber-700-300",
              )}
            >
              <T>Draft</T>
            </Text>
          </View>
        ) : null}
      </View>
      {!isDraft ? (
        <View className="mt-1" style={{ paddingLeft: titleTextInset }}>
          <Text
            className={cn(
              "text-xs",
              selected
                ? selectedThreadRowColors.foregroundClassName
                : rowAppearance.tertiaryForegroundClassName,
            )}
          >
            <T>Sends on reconnect</T>
          </Text>
        </View>
      ) : null}
      {branch || props.environmentLabel ? (
        <View className="mt-1 flex-row items-center gap-1" style={{ paddingLeft: titleTextInset }}>
          {props.environmentLabel && props.environmentMachine ? (
            <EnvironmentMachineSymbol
              kind={props.environmentMachine}
              size={machineIconSize}
              tintColorClassName={
                selected
                  ? selectedThreadRowColors.mutedIconTintClassName
                  : rowAppearance.tertiaryIconTintClassName
              }
            />
          ) : null}
          <Text
            className={cn(
              "shrink text-xs text-foreground-muted",
              selected
                ? selectedThreadRowColors.mutedForegroundClassName
                : rowAppearance.mutedForegroundClassName,
            )}
            numberOfLines={1}
          >
            {branch ? (
              <Text
                className={cn(
                  "font-mono text-xs",
                  selected
                    ? selectedThreadRowColors.mutedForegroundClassName
                    : rowAppearance.mutedForegroundClassName,
                )}
              >
                {branch}
              </Text>
            ) : null}
            {branch && props.environmentLabel ? "  ·  " : null}
            {props.environmentLabel ? (
              <Text
                className={cn(
                  "text-xs",
                  selected
                    ? selectedThreadRowColors.mutedForegroundClassName
                    : rowAppearance.tertiaryForegroundClassName,
                )}
              >
                {props.environmentLabel}
              </Text>
            ) : null}
          </Text>
        </View>
      ) : null}
    </>
  );

  return (
    <>
      {props.showPendingDivider ? (
        <ThreadListV2SectionDivider
          label={gt({ context: "section of tasks not yet sent" })`Unsent`}
          pane={props.pane}
        />
      ) : null}
      <ThreadSwipeable
        dormant={dormant}
        threadKey={pendingTask.key}
        backgroundColor={rowAppearance.swipeBackgroundColor}
        containerStyle={rowAppearance.swipeContainerStyle}
        enableTrackpadSwipe
        fullSwipeAction="primary"
        fullSwipeWidth={props.fullSwipeWidth ?? windowWidth - 32}
        listAnimatesLayout
        onDelete={handleDelete}
        onSwipeableClose={props.onSwipeableClose}
        onSwipeableWillOpen={props.onSwipeableWillOpen}
        primaryAction={deleteAction}
        secondaryAction={null}
        resetKey={pendingTask.key}
        simultaneousWith={props.simultaneousSwipeGesture}
        threadTitle={pendingTask.title}
      >
        {() => (
          <Menu
            actions={(isDraft ? DRAFT_TASK_MENU_ACTIONS : PENDING_TASK_MENU_ACTIONS).map(
              (action) => ({
                ...action,
                title: m(action.title),
              }),
            )}
            onPressAction={handleMenuAction}
            shouldOpenOnLongPress
          >
            <RowPressable
              accessibilityHint={
                isDraft
                  ? gt`Opens the draft in the new task composer. Swipe left to discard.`
                  : gt`Sends when the environment reconnects. Opens the task for editing. Swipe left to delete.`
              }
              accessibilityLabel={pendingTask.title}
              accessibilityRole="button"
              accessibilityState={{ selected: props.selected ?? false }}
              key={pendingTask.key}
              className={rowAppearance.className}
              interactionClassName={rowAppearance.interactionClassName}
              interactionOpacity={rowAppearance.interactionOpacity}
              onPress={() => onSelectPendingTask(pendingTask)}
              style={rowAppearance.cardStyle}
            >
              <ThreadRowCardFrame sidebar={sidebarPane} showDivider={props.showTrailingDivider}>
                {rowContent}
              </ThreadRowCardFrame>
            </RowPressable>
          </Menu>
        )}
      </ThreadSwipeable>
    </>
  );
});

export const ThreadListV2Row = memo(function ThreadListV2Row(props: {
  readonly thread: EnvironmentThreadShell;
  readonly variant: "card" | "slim";
  readonly hasQueuedMessages?: boolean;
  readonly snoozed?: boolean;
  readonly pinned?: boolean;
  readonly wokeAt: string | null;
  readonly snoozeWakeLabelText?: string;
  readonly timeLabel: string;
  readonly snoozePresetMinute: string | undefined;
  readonly resolvedSnoozePresets: ReadonlyArray<SnoozePreset> | undefined;
  readonly project: EnvironmentProject | null;
  readonly providers: ReadonlyArray<ThreadListProvider> | undefined;
  readonly providerInstance: ThreadRowProviderInstance | null;
  readonly environmentLabel: string | null;
  readonly environmentMachine?: EnvironmentMachineKind;
  readonly rowLayout: SidebarRowLayout;
  readonly pane?: "screen" | "sidebar";
  readonly showTrailingDivider?: boolean;
  readonly selected?: boolean;
  readonly fullSwipeWidth?: number;
  readonly onSelectThread: (thread: EnvironmentThreadShell) => void;
  readonly onOpenThreadPullRequests: (
    thread: EnvironmentThreadShell,
    pr: ThreadPrPresentation,
  ) => void;
  readonly onDeleteThread: (thread: EnvironmentThreadShell) => void;
  readonly onNewThreadOnBranch: (thread: EnvironmentThreadShell) => void;
  readonly onRenameThread: (thread: EnvironmentThreadShell) => void;
  readonly onRegenerateThreadTitle: (thread: EnvironmentThreadShell) => void;
  readonly onSettleThread: (thread: EnvironmentThreadShell) => Promise<boolean>;
  readonly onSnoozeThread: (thread: EnvironmentThreadShell, snoozedUntil: string) => void;
  readonly onUnsnoozeThread: (thread: EnvironmentThreadShell) => void;
  readonly onUnsettleThread: (thread: EnvironmentThreadShell) => void;
  readonly onArchiveThread: (thread: EnvironmentThreadShell) => void;
  readonly onPinThread: (thread: EnvironmentThreadShell) => void;
  readonly onUnpinThread: (thread: EnvironmentThreadShell) => void;
  readonly onSetThreadAutoSettle: (thread: EnvironmentThreadShell, enabled: boolean) => void;
  readonly settlementSupported: boolean;
  readonly snoozeSupported: boolean;
  readonly snoozePresets: ReadonlyArray<SnoozePresetSetting> | undefined;
  readonly pinningSupported: boolean;
  readonly autoSettleOptOutSupported: boolean;
  readonly titleRegenerationSupported: boolean;
  readonly canOperateThread: boolean;
  readonly triageOnly: boolean;
  readonly canShareWithGuest: boolean;
  readonly canMoveThreads: boolean;
  /** False on servers that predate thread.persistence.set. */
  readonly persistenceSupported: boolean;
  /** Server supports reordering this card's section. */
  readonly reorderSupported?: boolean;
  readonly onMoveThread?: (
    thread: EnvironmentThreadShell,
    direction: ThreadMoveDestination,
  ) => void;
  readonly canMoveUp?: boolean;
  readonly canMoveDown?: boolean;
  readonly onSwipeableWillOpen: (methods: SwipeableMethods) => void;
  readonly onSwipeableClose: (methods: SwipeableMethods) => void;
  readonly activationKey?: string;
  readonly searchMatch?: EnvironmentThreadSearchMatch;
  readonly searchQuery?: string;
  readonly simultaneousSwipeGesture?: ComponentProps<typeof ThreadSwipeable>["simultaneousWith"];
}) {
  const { width: windowWidth } = useWindowDimensions();
  const metrics = useThreadRowMetrics();
  const gt = useGT();
  const m = useMessages();
  const {
    thread,
    variant,
    rowLayout,
    onSelectThread,
    onOpenThreadPullRequests,
    onDeleteThread,
    onRenameThread,
    onRegenerateThreadTitle,
    onNewThreadOnBranch,
    onSettleThread,
    onSnoozeThread,
    onUnsnoozeThread,
    onUnsettleThread,
    onArchiveThread,
    onPinThread,
    onUnpinThread,
    onSetThreadAutoSettle,
    onMoveThread,
  } = props;
  const snoozedRow = props.snoozed === true;
  const pinnedRow = props.pinned === true;
  const dormant = useSwipeRowDormant(props.activationKey);
  const runningAction = thread.actionResume?.outcome === "running" ? thread.actionResume : null;
  const actionPresentation = runningAction ? actionRunningPresentation(runningAction) : null;
  const cleanupFailed = resolveThreadListV2CleanupActions(thread.worktreeCleanup).length > 0;
  const cleanupPending = thread.worktreeCleanup != null && !cleanupFailed;
  const retryWorktreeCleanup = useAtomCommand(threadEnvironment.retryWorktreeCleanup, {
    reportFailure: false,
  });
  const abandonWorktreeCleanup = useAtomCommand(threadEnvironment.abandonWorktreeCleanup, {
    reportFailure: false,
  });
  const unarchiveThread = useAtomCommand(threadEnvironment.unarchive, { reportFailure: false });
  const setThreadPersistence = useAtomCommand(threadEnvironment.setPersistence, {
    reportFailure: false,
  });
  const closeTerminal = useAtomCommand(terminalEnvironment.close, { reportFailure: false });
  const stopThreadProcesses = useAtomCommand(previewEnvironment.hostingStopThread, {
    reportFailure: false,
  });
  const { archiveFamiliesSupported, hasManagedProcesses } = useThreadRowProcessControls(
    thread.environmentId,
    thread.id,
  );

  const selectThread = () => onSelectThread(thread);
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

  const theme = useUniwindTheme();
  const sidebarPane = props.pane === "sidebar";
  const selected = props.selected === true;
  const rowAppearance = getThreadListV2RowAppearance(theme, sidebarPane, selected);

  const selectedForegroundColor = theme["--color-thread-selected-foreground"];
  const foregroundColor = theme[sidebarPane ? "--color-drawer-foreground" : "--color-foreground"];
  const mutedForegroundColor =
    theme[sidebarPane ? "--color-drawer-foreground-muted" : "--color-foreground-muted"];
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
  const recede = shouldRecedeThreadRow({ status, selected });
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

  const visitThread = useAtomCommand(threadEnvironment.visit, { reportFailure: false });
  const markThreadUnread = useAtomCommand(threadEnvironment.markUnread, { reportFailure: false });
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

  const handleDelete = useCallback(() => onDeleteThread(thread), [onDeleteThread, thread]);
  const handleRename = useCallback(() => onRenameThread(thread), [onRenameThread, thread]);
  const { canOperateThread, triageOnly, canShareWithGuest } = props;
  const canContinueElsewhere = props.canMoveThreads && threadCanStartHandoff(thread.handoff);
  const canMoveWorkspace =
    useCanMoveThreadWorkspace(thread.environmentId) &&
    thread.lineage.relationshipToParent !== "subagent" &&
    threadCanStartHandoff(thread.handoff) &&
    thread.archivedAt === null;
  const navigation = useNavigation();
  const handleRegenerateTitle = useCallback(
    () => onRegenerateThreadTitle(thread),
    [onRegenerateThreadTitle, thread],
  );
  const handleSettle = useCallback(() => onSettleThread(thread), [onSettleThread, thread]);
  const [customSnoozeOpen, setCustomSnoozeOpen] = useState(false);
  // Recycling changes identity without remounting; clear local UI directly because equality may skip the render closure.
  const rowIdentity = `${thread.environmentId}:${thread.id}`;
  const [boundIdentity, setBoundIdentity] = useState(rowIdentity);
  if (boundIdentity !== rowIdentity) {
    setBoundIdentity(rowIdentity);
    setCustomSnoozeOpen(false);
  }
  const handleSnooze = useCallback(
    (snoozedUntil: string) => onSnoozeThread(thread, snoozedUntil),
    [onSnoozeThread, thread],
  );
  const handleUnsnooze = useCallback(() => onUnsnoozeThread(thread), [onUnsnoozeThread, thread]);
  const handleUnsettle = useCallback(() => onUnsettleThread(thread), [onUnsettleThread, thread]);
  const handlePin = useCallback(() => onPinThread(thread), [onPinThread, thread]);
  const handleUnpin = useCallback(() => onUnpinThread(thread), [onUnpinThread, thread]);
  const handleSetAutoSettle = useCallback(
    (enabled: boolean) => onSetThreadAutoSettle(thread, enabled),
    [onSetThreadAutoSettle, thread],
  );
  const handleMoveUp = useCallback(() => onMoveThread?.(thread, "up"), [onMoveThread, thread]);
  const handleMoveDown = useCallback(() => onMoveThread?.(thread, "down"), [onMoveThread, thread]);
  const handleArchive = useCallback((): void => onArchiveThread(thread), [onArchiveThread, thread]);
  const handleFailedArchiveAction = useCallback(
    async (actionId: string) => {
      const retry = actionId.startsWith("retry-archive-failure:");
      const pending = thread.archivePending;
      if (
        pending?.status !== "failed" ||
        actionId !== threadListV2ArchiveFailureActionId(pending, retry ? "retry" : "dismiss")
      ) {
        Dialog.alert(
          retry
            ? resolveMessage(msg("Could not archive thread"))
            : resolveMessage(msg("Couldn't dismiss archive failure")),
          retry
            ? resolveMessage(
                msg("This failed archive changed. Review the conversation before retrying it."),
              )
            : resolveMessage(
                msg("This failed archive changed. Review the conversation before dismissing it."),
              ),
        );
        return;
      }
      if (retry) {
        handleArchive();
        return;
      }
      const result = await unarchiveThread({
        environmentId: thread.environmentId,
        input: { threadId: pending.threadId, expectedArchiveCommandId: pending.commandId },
      });
      if (result._tag === "Failure") {
        const error = Cause.squash(result.cause);
        Dialog.alert(
          resolveMessage(msg("Couldn't dismiss archive failure")),
          error instanceof Error ? error.message : resolveMessage(msg("An error occurred.")),
        );
      }
    },
    [handleArchive, unarchiveThread, thread.environmentId, thread.archivePending],
  );
  const handlePersistence = useCallback(
    async (persistent: boolean) => {
      const result = await setThreadPersistence({
        environmentId: thread.environmentId,
        input: { threadId: thread.id, persistent },
      });
      if (result._tag === "Failure") {
        const error = Cause.squash(result.cause);
        Dialog.alert(
          resolveMessage(msg("Could not update persistent thread")),
          error instanceof Error
            ? error.message
            : resolveMessage(msg("The persistent thread could not be updated.")),
        );
      }
    },
    [setThreadPersistence, thread.environmentId, thread.id],
  );
  const handleCancelAction = useCallback(async () => {
    if (runningAction === null) return;
    const result = await closeTerminal({
      environmentId: thread.environmentId,
      input: { threadId: thread.id, terminalId: runningAction.terminalId },
    });
    if (result._tag === "Failure") {
      const error = Cause.squash(result.cause);
      Dialog.alert(
        resolveMessage(msg("Could not cancel Action")),
        error instanceof Error
          ? error.message
          : resolveMessage(msg("The Project Action could not be cancelled.")),
      );
    }
  }, [closeTerminal, runningAction, thread.environmentId, thread.id]);

  const handleStopThreadProcesses = useCallback(async () => {
    const finishFeedback = beginStopThreadProcessesFeedback(thread.title);
    const result = await stopThreadProcesses({
      environmentId: thread.environmentId,
      input: { threadId: thread.id },
    });
    if (result._tag === "Success") {
      finishFeedback("success");
    } else if (isAtomCommandInterrupted(result)) {
      finishFeedback("interrupted");
    } else {
      finishFeedback("error");
      const error = Cause.squash(result.cause);
      Dialog.alert(
        resolveMessage(msg("Could not stop all previews and processes")),
        error instanceof Error
          ? error.message
          : resolveMessage(msg("The previews and processes could not be stopped.")),
      );
    }
  }, [stopThreadProcesses, thread.environmentId, thread.id, thread.title]);

  const handleRetryWorktreeCleanup = useCallback(async () => {
    const result = await retryWorktreeCleanup({
      environmentId: thread.environmentId,
      input: { threadId: thread.id },
    });
    if (result._tag === "Failure") {
      const error = Cause.squash(result.cause);
      Dialog.alert(
        resolveMessage(msg("Could not retry worktree cleanup")),
        error instanceof Error
          ? error.message
          : resolveMessage(msg("The worktree cleanup could not be retried.")),
      );
    }
  }, [retryWorktreeCleanup, thread.environmentId, thread.id]);
  const handleKeepWorktree = useCallback(() => {
    Dialog.alert(
      resolveMessage(msg("Keep worktree?")),
      resolveMessage(
        msg`${{ product: "LastCode" }} will stop trying to remove this worktree. You can remove it manually later.`,
      ),
      [
        {
          text: resolveMessage(msg({ context: "dismiss the dialog" })`Cancel`),
          style: "cancel",
        },
        {
          text: resolveMessage(msg("Keep worktree")),
          style: "destructive",
          onPress: () => {
            void abandonWorktreeCleanup({
              environmentId: thread.environmentId,
              input: { threadId: thread.id },
            }).then((result) => {
              if (result._tag === "Failure") {
                const error = Cause.squash(result.cause);
                Dialog.alert(
                  resolveMessage(msg("Could not keep worktree")),
                  error instanceof Error
                    ? error.message
                    : resolveMessage(msg("The worktree cleanup could not be dismissed.")),
                );
              }
            });
          },
        },
      ],
    );
  }, [abandonWorktreeCleanup, thread.environmentId, thread.id]);

  // Swipe: the v2 primary action is the lifecycle transition. Un-settling a
  // settled row keeps it active until new activity clears the user override.
  const canUnsettle = variant === "slim";
  // The gate's only time-dependent edge is the queued-turn grace window, so its
  // expiry is known without a clock: evaluate at the message's own timestamp.
  // A gate held by runtime status has no expiry, and no clock tick opens it.
  const snoozeGateExpiryMs = props.snoozeSupported
    ? resolveThreadListV2SnoozeGateExpiryMs(thread, { now: thread.latestUserMessageAt ?? "" })
    : null;
  // The window is inclusive, so wake just past it.
  const snoozeGateNowMs = useNowAfter(snoozeGateExpiryMs === null ? null : snoozeGateExpiryMs + 1);
  const snoozeGateNow = new Date(snoozeGateNowMs).toISOString();
  const swipeActions = resolveThreadListV2SwipeActions({
    variant,
    settlementSupported: props.settlementSupported,
    archiveFamiliesSupported,
    persistent: thread.persistent === true,
    archivePendingStatus: thread.archivePending?.status,
    snoozeSupported: props.snoozeSupported,
    snoozable: canSnooze(thread, { now: snoozeGateNow }),
    snoozed: snoozedRow,
  });
  const snoozePresets =
    swipeActions.secondary === "snooze" && props.snoozePresetMinute && props.resolvedSnoozePresets
      ? props.resolvedSnoozePresets
      : resolveThreadListV2SnoozePresets(
          {
            secondary: swipeActions.secondary,
            now: props.snoozePresetMinute ?? snoozeGateNow,
            presets: props.snoozePresets,
          },
          m,
        );
  const snoozePresetActions = useMemo<MenuAction[]>(
    () => [
      ...snoozePresets.map((preset) => ({
        id: `snooze:${preset.id}`,
        title: preset.label,
        subtitle: preset.whenLabel,
      })),
      { id: "snooze:custom", title: gt({ context: "custom snooze time" })`Custom…` },
    ],
    [gt, snoozePresets],
  );
  const reorderMenuItems = useMemo<MenuAction[]>(
    () =>
      props.reorderSupported === true
        ? [
            { id: "arrange", title: gt`Arrange threads…`, image: "line.3.horizontal" },
            {
              id: "move-up",
              title: gt`Move up`,
              image: "arrow.up",
              attributes: { disabled: props.canMoveUp !== true },
            } satisfies MenuAction,
            {
              id: "move-down",
              title: gt`Move down`,
              image: "arrow.down",
              attributes: { disabled: props.canMoveDown !== true },
            } satisfies MenuAction,
          ]
        : [],
    [gt, props.canMoveDown, props.canMoveUp, props.reorderSupported],
  );
  const pinMenuItems = useMemo<MenuAction[]>(
    () =>
      props.pinningSupported
        ? [
            thread.pinnedAt != null
              ? {
                  id: "unpin",
                  title: gt({ context: "verb, thread action" })`Unpin`,
                  image: "pin.slash",
                }
              : { id: "pin", title: gt({ context: "verb, thread action" })`Pin`, image: "pin" },
          ]
        : [],
    [gt, props.pinningSupported, thread.pinnedAt],
  );
  const autoSettleMenuItems = useMemo<MenuAction[]>(
    () =>
      props.autoSettleOptOutSupported
        ? [
            {
              id: "auto-settle",
              title: gt`Auto-settle behavior`,
              image: "timer",
              subactions: [
                {
                  id: "auto-settle:enabled",
                  title: gt`Follow settings`,
                  state: thread.autoSettleDisabledAt == null ? "on" : "off",
                },
                {
                  id: "auto-settle:disabled",
                  title: gt({ context: "never auto-settle this thread" })`Never`,
                  state: thread.autoSettleDisabledAt == null ? "off" : "on",
                },
              ],
            } satisfies MenuAction,
          ]
        : [],
    [gt, props.autoSettleOptOutSupported, thread.autoSettleDisabledAt],
  );
  const canTurnIntoProject = canTurnThreadIntoProject(thread);
  const titleMenuItems = useMemo<MenuAction[]>(
    () => [
      {
        id: "rename",
        title: gt({ context: "verb, thread action" })`Rename`,
        image: "square.and.pencil",
      },
      ...buildThreadTitleRegenerationMenuItems(
        {
          supported: props.titleRegenerationSupported,
          isRegenerating: isRegeneratingTitle,
        },
        m,
      ),
      ...(thread.latestRun?.completedAt != null && !threadRuntimeBlocksMarkUnread(thread.runtime)
        ? [{ id: "mark-unread", title: gt`Mark unread`, image: "envelope.badge" }]
        : []),
      ...(canTurnIntoProject
        ? [
            {
              id: "turn-into-project",
              title: gt`Turn into project`,
              image: "folder.badge.plus",
              attributes: { disabled: threadRuntimeIsActive(thread.runtime) },
            } satisfies MenuAction,
          ]
        : []),
    ],
    [
      canTurnIntoProject,
      gt,
      m,
      props.titleRegenerationSupported,
      thread.latestRun,
      thread.runtime,
      isRegeneratingTitle,
    ],
  );
  const actionMenuItems = useMemo<MenuAction[]>(
    () =>
      runningAction === null
        ? []
        : [
            {
              id: "cancel-action",
              title: gt`Cancel ${{ actionName: runningAction.actionName }}`,
              image: "stop.fill",
              attributes: { destructive: true },
            },
          ],
    [gt, runningAction],
  );
  const menuActions = useMemo<MenuAction[]>(() => {
    const nested = Platform.OS === "ios";
    const localized = (action: UnresolvedMenuAction): MenuAction => ({
      ...action,
      title: m(action.title),
    });
    if (cleanupFailed) return FAILED_CLEANUP_MENU_ACTIONS.map(localized);
    if (cleanupPending) return [];
    const directPrefix: MenuAction[] = [
      ...(thread.branch
        ? [
            {
              id: "new-thread-on-branch",
              title: getThreadListV2NewBranchMenuTitle(thread.branch, m),
              image: "square.and.pencil",
            },
          ]
        : []),
      { id: "copy-thread", title: gt`Copy thread`, image: "text.bubble" },
      { id: "copy-thread-id", title: gt`Copy thread ID`, image: "doc.on.doc" },
      ...(canShareWithGuest
        ? [{ id: "share-guest", title: gt`Share with guest`, image: "person.badge.plus" }]
        : []),
      ...(canMoveWorkspace
        ? [
            {
              id: "move-workspace",
              title: gt`Move to project…`,
              image: "folder",
              attributes: { disabled: threadRuntimeBlocksMarkUnread(thread.runtime) },
            } satisfies MenuAction,
          ]
        : []),
      ...(canContinueElsewhere
        ? [
            {
              id: "continue-elsewhere",
              title: gt`Continue on another machine`,
              image: "arrow.up.right",
              // The server refuses a move while a turn runs.
              attributes: { disabled: threadRuntimeBlocksMarkUnread(thread.runtime) },
            } satisfies MenuAction,
          ]
        : []),
    ];
    const layout = (
      sections: Omit<Parameters<typeof layoutThreadListV2RowMenuActions>[0], "nested">,
    ) => {
      const archiveInDirect = sections.direct.some((action) => action.id === "archive");
      const archiveOptions = { archiveFamiliesSupported, archivePending: thread.archivePending };
      const withArchive = (actions: readonly MenuAction[]) =>
        withThreadListV2ArchiveAction(actions, archiveOptions, m);
      const persistent = thread.persistent === true;
      const supportsDividers = Platform.OS === "ios" || Platform.OS === "android";
      const direct = buildThreadPersistenceMenuItems(
        {
          actions: [
            ...(hasManagedProcesses
              ? [
                  {
                    id: "stop-thread-processes",
                    title: gt`Stop all previews & processes`,
                    image: "stop.fill",
                    attributes: { destructive: true },
                  },
                ]
              : []),
            ...(archiveInDirect ? withArchive(sections.direct) : sections.direct),
          ],
          persistent,
          supported: props.persistenceSupported,
        },
        m,
      );
      const secondary = buildThreadPersistenceMenuItems(
        {
          actions: [
            ...(archiveInDirect ? sections.secondary : withArchive(sections.secondary)),
            ...(archiveFamiliesSupported && canOperateThread
              ? [{ id: LINKED_ARCHIVE_STATUS_ACTION, title: m(LINKED_ARCHIVE_STATUS_LABEL) }]
              : []),
          ],
          persistent,
          supported: false,
        },
        m,
      );
      return withThreadMenuDividers(
        layoutThreadListV2RowMenuActions(
          {
            ...sections,
            nested,
            direct: [...directPrefix, ...direct],
            secondary: withThreadMenuDividers(secondary, supportsDividers),
          },
          m,
        ),
        supportsDividers,
      );
    };
    if (snoozedRow) {
      return layout({
        direct: [localized(SNOOZED_MENU_ACTIONS[0]!)],
        reorder: [],
        pin: [],
        secondary: [
          ...titleMenuItems,
          ...autoSettleMenuItems,
          ...actionMenuItems,
          localized(LEGACY_MENU_ACTIONS[0]!),
          localized(SNOOZED_MENU_ACTIONS[1]!),
        ],
      });
    }
    if (!props.settlementSupported) {
      return layout({
        direct: [localized(LEGACY_MENU_ACTIONS[0]!)],
        reorder: reorderMenuItems,
        pin: pinMenuItems,
        secondary: [...titleMenuItems, ...actionMenuItems, localized(LEGACY_MENU_ACTIONS[1]!)],
      });
    }
    if (canUnsettle) {
      return layout({
        direct: [localized(SLIM_MENU_ACTIONS[0]!)],
        reorder: reorderMenuItems.filter(
          (action) => action.id !== "move-up" && action.id !== "move-down",
        ),
        pin: pinMenuItems,
        secondary: [
          ...titleMenuItems,
          ...autoSettleMenuItems,
          ...actionMenuItems,
          localized(LEGACY_MENU_ACTIONS[0]!),
          localized(SLIM_MENU_ACTIONS[1]!),
        ],
      });
    }
    return layout({
      direct: [
        localized(CARD_MENU_ACTIONS[0]!),
        ...(swipeActions.secondary === "snooze"
          ? [
              {
                id: "snooze",
                title: gt({ context: "verb, thread action" })`Snooze`,
                image: "clock",
                subactions: snoozePresetActions,
              },
            ]
          : []),
      ],
      reorder: reorderMenuItems,
      pin: pinMenuItems,
      secondary: [
        ...titleMenuItems,
        ...autoSettleMenuItems,
        ...actionMenuItems,
        localized(LEGACY_MENU_ACTIONS[0]!),
        localized(CARD_MENU_ACTIONS[1]!),
      ],
    });
  }, [
    actionMenuItems,
    archiveFamiliesSupported,
    canOperateThread,
    cleanupFailed,
    cleanupPending,
    hasManagedProcesses,
    props.persistenceSupported,
    thread.archivePending,
    thread.persistent,
    autoSettleMenuItems,
    canShareWithGuest,
    canContinueElsewhere,
    canMoveWorkspace,
    thread.runtime,
    canUnsettle,
    pinMenuItems,
    props.settlementSupported,
    reorderMenuItems,
    snoozePresetActions,
    snoozedRow,
    gt,
    m,
    swipeActions.secondary,
    thread.branch,
    titleMenuItems,
  ]);
  const handleMenuAction = useCallback(
    ({ nativeEvent }: { readonly nativeEvent: { readonly event: string } }) => {
      if (nativeEvent.event === "new-thread-on-branch") onNewThreadOnBranch(thread);
      if (nativeEvent.event === "settle") handleSettle();
      if (nativeEvent.event === "unsettle") handleUnsettle();
      if (nativeEvent.event === "unsnooze") handleUnsnooze();
      if (nativeEvent.event === "pin") handlePin();
      if (nativeEvent.event === "unpin") handleUnpin();
      if (nativeEvent.event === "auto-settle:enabled") handleSetAutoSettle(true);
      if (nativeEvent.event === "auto-settle:disabled") handleSetAutoSettle(false);
      if (nativeEvent.event === "arrange") appAtomRegistry.set(threadArrangementOpenAtom, true);
      if (nativeEvent.event === "move-up") handleMoveUp();
      if (nativeEvent.event === "move-down") handleMoveDown();
      if (nativeEvent.event === "archive") handleArchive();
      if (nativeEvent.event === LINKED_ARCHIVE_STATUS_ACTION) {
        void showLastCodeLinkedArchiveStatus({
          environmentId: thread.environmentId,
          threadId: thread.id,
        });
      }
      if (
        nativeEvent.event.startsWith("dismiss-archive-failure:") ||
        nativeEvent.event.startsWith("retry-archive-failure:")
      )
        void handleFailedArchiveAction(nativeEvent.event);
      if (nativeEvent.event === "rename") handleRename();
      if (nativeEvent.event === "regenerate-title") handleRegenerateTitle();
      if (nativeEvent.event === "turn-into-project") void turnThreadIntoProject(thread);
      if (nativeEvent.event === "mark-unread") {
        void markThreadUnread({
          environmentId: thread.environmentId,
          input: { threadId: thread.id },
        });
      }
      if (nativeEvent.event === "copy-thread") {
        const target = threadChipCopyTarget(
          { environmentId: thread.environmentId, threadId: thread.id },
          thread.title,
          undefined,
          m,
        );
        void copyThreadReference(target).then((didCopy) => {
          if (!didCopy) Dialog.alert(target.failureTitle, gt`Try copying this thread again.`);
        });
      }
      if (nativeEvent.event === "copy-thread-id") {
        copyTextWithHaptic(thread.id, { target: "thread-id" });
      }
      if (nativeEvent.event === "share-guest") {
        navigation.navigate("ThreadGuestShare", {
          environmentId: thread.environmentId,
          threadId: thread.id,
        });
      }
      if (nativeEvent.event === "move-workspace") {
        navigation.navigate("ThreadWorkspace", {
          environmentId: thread.environmentId,
          threadId: thread.id,
          mode: "project",
        });
      }
      if (nativeEvent.event === "continue-elsewhere") {
        navigation.navigate("ThreadHandoff", {
          environmentId: thread.environmentId,
          threadId: thread.id,
        });
      }
      if (nativeEvent.event === "cancel-action") void handleCancelAction();
      if (nativeEvent.event === "stop-thread-processes") void handleStopThreadProcesses();
      if (nativeEvent.event === "retry-worktree-cleanup") void handleRetryWorktreeCleanup();
      if (nativeEvent.event === "keep-worktree") handleKeepWorktree();
      const persistenceIntent = persistenceIntentForMenuEvent(nativeEvent.event);
      if (persistenceIntent !== null) void handlePersistence(persistenceIntent);
      if (nativeEvent.event === "delete") handleDelete();
      if (nativeEvent.event === "snooze:custom") {
        setCustomSnoozeOpen(true);
        return;
      }
      const snoozeSelection = resolveThreadListV2SnoozeMenuSelection({
        event: nativeEvent.event,
        displayedPresets: snoozePresets,
        now: new Date(),
        presets: props.snoozePresets,
      });
      if (snoozeSelection._tag === "selected") {
        handleSnooze(snoozeSelection.preset.snoozedUntil);
      } else if (snoozeSelection._tag === "expired") {
        Dialog.alert(
          gt`Could not snooze thread`,
          gt`That snooze time has passed. Choose another time.`,
        );
      }
    },
    [
      gt,
      m,
      onNewThreadOnBranch,
      thread,
      navigation,
      handleArchive,
      handleFailedArchiveAction,
      handleCancelAction,
      handleStopThreadProcesses,
      handleKeepWorktree,
      handlePersistence,
      handleRetryWorktreeCleanup,
      handleDelete,
      handleRegenerateTitle,
      handleRename,
      handleMoveDown,
      handleMoveUp,
      handlePin,
      handleSettle,
      handleSnooze,
      handleSetAutoSettle,
      handleUnpin,
      handleUnsettle,
      handleUnsnooze,
      markThreadUnread,
      setCustomSnoozeOpen,
      snoozePresets,
      props.snoozePresets,
    ],
  );
  const primaryAction = useMemo(() => {
    if (swipeActions.primary === "archive") {
      return {
        accessibilityLabel: gt`Archive ${{ title: thread.title }}`,
        icon: "archivebox" as const,
        label: gt({ context: "verb, thread action" })`Archive`,
        swipeHint: gt`Opens the thread. Swipe left to archive.`,
        swipeSnoozeHint: gt`Opens the thread. Swipe left for archive and snooze actions.`,
        onPress: handleArchive,
      };
    }
    if (swipeActions.primary === "unsnooze") {
      return {
        accessibilityLabel: gt`Wake ${{ title: thread.title }} now`,
        icon: "clock" as const,
        label: gt({ context: "verb, thread action" })`Wake`,
        swipeHint: gt`Opens the thread. Swipe left to wake.`,
        swipeSnoozeHint: gt`Opens the thread. Swipe left for wake and snooze actions.`,
        onPress: handleUnsnooze,
      };
    }
    return swipeActions.primary === "unsettle"
      ? {
          accessibilityLabel: gt`Un-settle ${{ title: thread.title }}`,
          icon: "arrow.uturn.backward" as const,
          label: gt({ context: "verb, thread action" })`Un-settle`,
          swipeHint: gt`Opens the thread. Swipe left to un-settle.`,
          swipeSnoozeHint: gt`Opens the thread. Swipe left for un-settle and snooze actions.`,
          onPress: handleUnsettle,
        }
      : {
          accessibilityLabel: gt`Settle ${{ title: thread.title }}`,
          icon: "checkmark" as const,
          label: gt({ context: "verb, thread action" })`Settle`,
          swipeHint: gt`Opens the thread. Swipe left to settle.`,
          swipeSnoozeHint: gt`Opens the thread. Swipe left for settle and snooze actions.`,
          onPress: handleSettle,
        };
  }, [
    gt,
    handleArchive,
    handleSettle,
    handleUnsettle,
    handleUnsnooze,
    swipeActions.primary,
    thread.title,
  ]);
  const retryArchive = thread.archivePending?.status === "failed";
  const secondaryAction = useMemo(
    () =>
      swipeActions.secondary === "snooze"
        ? {
            accessibilityLabel: gt`Choose when to snooze ${{ title: thread.title }}`,
            icon: "clock" as const,
            label: gt({ context: "verb, thread action" })`Snooze`,
            menu: {
              actions: snoozePresetActions,
              onPressAction: handleMenuAction,
              title: gt`Snooze until`,
            },
            onPress: (): void => undefined,
          }
        : swipeActions.secondary === "archive" && canOperateThread
          ? {
              accessibilityLabel: retryArchive
                ? gt`Retry archive ${{ title: thread.title }}`
                : gt`Archive ${{ title: thread.title }}`,
              icon: "archivebox" as const,
              label: retryArchive
                ? gt`Retry archive`
                : gt({ context: "verb, thread action" })`Archive`,
              onPress: handleArchive,
            }
          : null,
    [
      canOperateThread,
      gt,
      handleArchive,
      handleMenuAction,
      retryArchive,
      snoozePresetActions,
      swipeActions.secondary,
      thread.title,
    ],
  );
  const canSwipe =
    canOperateThread || (triageOnly && TRIAGE_MENU_ACTION_IDS.has(swipeActions.primary));
  const swipeAccessibilityHint = !canSwipe
    ? gt`Opens the thread`
    : secondaryAction === null
      ? primaryAction.swipeHint
      : swipeActions.secondary === "snooze"
        ? primaryAction.swipeSnoozeHint
        : swipeActions.primary === "unsnooze"
          ? retryArchive
            ? gt`Opens the thread. Swipe left for wake and retry archive actions.`
            : gt`Opens the thread. Swipe left for wake and archive actions.`
          : swipeActions.primary === "unsettle"
            ? retryArchive
              ? gt`Opens the thread. Swipe left for un-settle and retry archive actions.`
              : gt`Opens the thread. Swipe left for un-settle and archive actions.`
            : retryArchive
              ? gt`Opens the thread. Swipe left for settle and retry archive actions.`
              : gt`Opens the thread. Swipe left for settle and archive actions.`;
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

  const rowItemContent: ThreadRowItemContent = {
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
    branch: thread.branch,
    issues: thread.issues,
    pr,
    pullRequestAction: prBadgeLabel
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
    subagents: thread.pendingBackgroundTasks.filter((task) => task.kind === "subagent").length,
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
  const showsError =
    (rawStatus === "failed" || rawStatus === "limited") && Boolean(thread.runtime?.lastError);
  const cardContent = (
    <ThreadRowLines
      content={rowItemContent}
      layout={rowLayout}
      error={
        showsError
          ? {
              text: thread.runtime?.lastError ?? "",
              className: selected
                ? selectedThreadRowColors.mutedForegroundClassName
                : status === "limited"
                  ? "text-warning-foreground"
                  : "text-danger-foreground",
            }
          : null
      }
      topTrailing={
        <>
          {props.hasQueuedMessages ? <QueuedMessageIcon selected={selected} /> : null}
          {pinnedRow ? (
            <SymbolView
              name="pin"
              size={11}
              tintColorClassName={rowAppearance.mutedIconTintClassName}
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
      }
      status={
        showsWoke ? (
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
                status === "working"
                  ? resolveThreadWorkingStartedAt(thread)
                  : status === "waiting"
                    ? (thread.latestRun?.completedAt ?? null)
                    : null,
            }}
          />
        ) : undefined
      }
      belowTitle={
        archiveStatus?.status === "archive-failed" || props.searchMatch ? (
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
        ) : null
      }
    />
  );

  const fadedCardContent = recede ? (
    <View style={{ opacity: 0.55 }}>{cardContent}</View>
  ) : (
    cardContent
  );

  const rowAccessibilityHint = cleanupFailed
    ? canOperateThread
      ? gt`Thread unavailable. Long-press for worktree recovery actions`
      : undefined
    : canOperateThread && thread.persistent === true
      ? gt`Persistent thread. Long-press to disable persistence`
      : swipeAccessibilityHint;
  const rowContent = (close: () => void) =>
    variant === "card" ? (
      <RowPressable
        key={`${thread.environmentId}:${thread.id}`}
        interactionClassName={rowAppearance.interactionClassName}
        interactionOpacity={rowAppearance.interactionOpacity}
        className={rowAppearance.className}
        accessibilityHint={rowAccessibilityHint}
        accessibilityLabel={threadAccessibilityLabel}
        accessibilityRole="button"
        accessibilityActions={rowAccessibilityActions}
        onAccessibilityAction={(event) => {
          if (event.nativeEvent.actionName === "openPullRequests") handleOpenPullRequests();
          if (event.nativeEvent.actionName === "dismissWoke") handleAcknowledgeWoke();
          if (event.nativeEvent.actionName === "hostPressure" && hostPressure) {
            showThreadHostPressureNote(hostPressure);
          }
        }}
        accessibilityState={{ disabled: cleanupPending, selected }}
        disabled={cleanupPending}
        onPress={() => {
          if (cleanupFailed) return;
          close();
          selectThread();
        }}
        style={rowAppearance.cardStyle}
      >
        <ThreadRowCardFrame sidebar={sidebarPane} showDivider={props.showTrailingDivider}>
          {fadedCardContent}
        </ThreadRowCardFrame>
      </RowPressable>
    ) : (
      <RowPressable
        key={`${thread.environmentId}:${thread.id}`}
        interactionClassName={rowAppearance.interactionClassName}
        interactionOpacity={rowAppearance.interactionOpacity}
        accessibilityHint={rowAccessibilityHint}
        accessibilityLabel={threadAccessibilityLabel}
        accessibilityRole="button"
        accessibilityState={{ disabled: cleanupPending, selected }}
        disabled={cleanupPending}
        className={rowAppearance.className}
        onPress={() => {
          if (cleanupFailed) return;
          close();
          selectThread();
        }}
        style={rowAppearance.style}
      >
        <View
          className={cn(
            THREAD_LIST_V2_ROW_CONTENT_CLASS_NAME,
            "min-h-[44px] flex-row items-center gap-2 py-2",
            sidebarPane && "px-3",
          )}
        >
          {props.project ? (
            <View className="opacity-40">
              <ProjectFavicon
                environmentId={thread.environmentId}
                faviconPath={props.project.faviconPath}
                projectIcon={props.project.projectIcon}
                size={metrics.projectIconSize}
                projectTitle={props.project.title}
                workspaceRoot={props.project.workspaceRoot}
              />
            </View>
          ) : null}
          <View className="min-w-0 flex-1">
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
            {archiveStatus?.status === "archive-failed" ? (
              <Text
                className="mt-1 text-xs text-warning-foreground"
                accessibilityLiveRegion="polite"
              >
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
          </View>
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
          <Text
            className={cn(
              "font-mono text-sm tabular-nums",
              selected
                ? selectedThreadRowColors.mutedForegroundClassName
                : snoozedRow
                  ? rowAppearance.mutedForegroundClassName
                  : rowAppearance.tertiaryForegroundClassName,
            )}
          >
            {slimStatusLabel ?? timeLabel}
          </Text>
        </View>
      </RowPressable>
    );

  if (!canSwipe)
    return <View style={rowAppearance.swipeContainerStyle}>{rowContent(() => {})}</View>;

  const visibleMenuActions = triageOnly
    ? menuActions.filter((action) => TRIAGE_MENU_ACTION_IDS.has(action.id ?? ""))
    : menuActions;

  return (
    <View collapsable={false}>
      {customSnoozeOpen && (
        <CustomSnoozeSheet onClose={() => setCustomSnoozeOpen(false)} onSnooze={handleSnooze} />
      )}
      <ThreadSwipeable
        dormant={dormant}
        threadKey={`${thread.environmentId}:${thread.id}`}
        backgroundColor={rowAppearance.swipeBackgroundColor}
        compactActions={variant === "slim"}
        enabled={
          !cleanupPending &&
          !cleanupFailed &&
          !(
            swipeActions.primary === "archive" &&
            (thread.persistent === true ||
              !archiveFamiliesSupported ||
              thread.archivePending?.status === "stopping")
          )
        }
        containerStyle={rowAppearance.swipeContainerStyle}
        enableTrackpadSwipe
        fullSwipeAction="primary"
        fullSwipeWidth={props.fullSwipeWidth ?? windowWidth - 32}
        listAnimatesLayout
        onDelete={handleDelete}
        onSwipeableClose={props.onSwipeableClose}
        onSwipeableWillOpen={props.onSwipeableWillOpen}
        primaryAction={primaryAction}
        secondaryAction={secondaryAction}
        resetKey={`${thread.environmentId}:${thread.id}:${variant}:${snoozedRow}:${thread.settledAt}:${thread.unsettledAt}:${thread.snoozedUntil}:${thread.pinnedAt}`}
        simultaneousWith={props.simultaneousSwipeGesture}
        threadTitle={thread.title}
      >
        {(close) => (
          <Menu
            accessibilityLabel={threadAccessibilityLabel}
            actions={visibleMenuActions}
            onPressAction={handleMenuAction}
            shouldOpenOnLongPress={visibleMenuActions.length > 0}
          >
            {rowContent(close)}
          </Menu>
        )}
      </ThreadSwipeable>
    </View>
  );
});

export type ThreadRowMetrics = ReturnType<typeof useThreadRowMetrics>;

export function useThreadRowMetrics() {
  const { fontScale } = useWindowDimensions();
  const titleTypography = useScaledTextRole("body");
  const metadataTypography = useScaledTextRole("label");
  // Android's nonlinear system text scaling can differ from the fontScale estimate.
  const [androidTitleLineHeight, setTitleLineHeight] = useState(
    titleTypography.lineHeight * fontScale,
  );
  const titleLineHeight =
    Platform.OS === "android" ? androidTitleLineHeight : titleTypography.lineHeight * fontScale;
  return {
    titleLineHeight,
    metadataLineHeight: metadataTypography.lineHeight * fontScale,
    projectIconSize: titleTypography.fontSize * 1.25 * fontScale,
    machineIconSize: metadataTypography.fontSize * fontScale,
    onTitleTextLayout:
      Platform.OS === "android"
        ? ({ nativeEvent }: TextLayoutEvent) => {
            const firstLine = nativeEvent.lines[0];
            if (firstLine && Math.abs(firstLine.height - titleLineHeight) > 0.5) {
              setTitleLineHeight(firstLine.height);
            }
          }
        : undefined,
  };
}

/** What a thread row shows for each layout item, so the list and the settings preview match. */
export interface ThreadRowItemContent {
  readonly environmentId: EnvironmentId;
  readonly title: string;
  readonly titleClassName: string;
  readonly titleLeading?: ReactNode;
  readonly project:
    | (Pick<
        ComponentProps<typeof ProjectFavicon>,
        "faviconPath" | "projectIcon" | "workspaceRoot"
      > & {
        readonly title: string;
      })
    | null;
  readonly branch: string | null;
  readonly issues: ReadonlyArray<{ readonly displayKey: string }> | undefined;
  readonly pr: ThreadPrPresentation | null;
  /** Makes the pull request badge a button; the settings preview leaves it inert. */
  readonly pullRequestAction?: { readonly label: string; readonly onPress: () => void } | null;
  readonly environmentLabel: string | null;
  readonly environmentMachine?: EnvironmentMachineKind | undefined;
  readonly agents: {
    readonly instance: ThreadRowProviderInstance;
    readonly iconUrl: string | null | undefined;
    readonly nameLabel: string | null;
    /** Providers the thread was handed off from, oldest first. */
    readonly earlier?: ReadonlyArray<ThreadListProvider>;
  } | null;
  /** Subagents the thread is running. */
  readonly subagents: number;
  readonly timeLabel: string;
  readonly metrics: ThreadRowMetrics;
  readonly tone: {
    readonly text: string;
    readonly icon: string;
    readonly mutedIcon: string;
    readonly time: string;
    readonly providerSurfaceColor: string | undefined;
  };
}

const isTextItem = (token: SidebarRowToken) =>
  token.id === "title" ||
  token.id === "projectName" ||
  ((token.id === "branch" || token.id === "environment") && token.form !== "compact");

/** The lines of a thread card, laid out as `layout` says. */
export function ThreadRowLines(props: {
  readonly content: ThreadRowItemContent;
  readonly layout: SidebarRowLayout;
  /** A failed run's error, shown on the line under the title. */
  readonly error?: { readonly text: string; readonly className: string } | null;
  /** The run status. It takes the Time item's place, or ends the top line when Time is hidden. */
  readonly status?: ReactNode;
  readonly topTrailing?: ReactNode;
  readonly belowTitle?: ReactNode;
}) {
  const { content, layout } = props;
  const { metrics } = content;
  const status = props.status ?? null;
  const nodes = new Map<SidebarRowToken, ReactNode>();
  const itemNode = (token: SidebarRowToken) => {
    if (nodes.has(token)) return nodes.get(token);
    const node =
      token.id === "time" && status !== null ? status : threadRowItemNode(token, content);
    nodes.set(token, node);
    return node;
  };
  const titleLine =
    (["top", "middle", "bottom"] as const).find((line) =>
      layout[line].some((token) => token.id === "title"),
    ) ?? "top";
  // A failed run's error takes the line under the title, as it always has, even when that line
  // would fold. It replaces the line's text items and keeps its badges.
  const errorLine = props.error ? (titleLine === "bottom" ? "middle" : "bottom") : null;
  const resolvedLines = resolveSidebarRowLines({
    lines: layout,
    titleLine,
    keepLines: errorLine ? [...layout.keepLines, errorLine] : layout.keepLines,
    hasContent: (token) => itemNode(token) !== null,
  });
  // A line with no items still folds, so the error gets an empty one.
  const lines =
    errorLine && resolvedLines[errorLine] === null
      ? { ...resolvedLines, [errorLine]: [] }
      : resolvedLines;
  // A time that ends the top line sits in the trailing slot. Agents from a folded line join
  // after it, so the slot reads the layout, not the resolved line.
  const slotTime = layout.top.at(-1)?.id === "time" ? layout.top.at(-1) : undefined;
  // A hidden time leaves the status in the trailing slot, so a status is never lost.
  const timeShown = (["top", "middle", "bottom"] as const).some((line) =>
    layout[line].some((token) => token.id === "time"),
  );
  const trailing = slotTime ? itemNode(slotTime) : timeShown ? null : status;
  // Lines under the title start where the title text does.
  const titleTextInset = layout[titleLine]
    .slice(
      0,
      layout[titleLine].findIndex((token) => token.id === "title"),
    )
    .some((token) => token.id === "projectIcon" && content.project)
    ? metrics.projectIconSize + 8
    : 0;
  const renderItems = (tokens: ReadonlyArray<SidebarRowToken>) =>
    tokens.map((token) => {
      const node = itemNode(token);
      if (node === null) return null;
      const grows =
        token.id === "spacer" ||
        (token.id === "title" && !tokens.some((other) => other.id === "spacer"));
      return (
        <View
          key={token.key}
          className={cn("min-w-0", grows ? "flex-1" : isTextItem(token) ? "shrink" : "shrink-0")}
        >
          {node}
        </View>
      );
    });
  return (
    <>
      {(["top", "middle", "bottom"] as const).map((line) => {
        const tokens = lines[line];
        if (tokens === null) return null;
        const isTitleLine = line === titleLine;
        const shown =
          line === "top" && slotTime ? tokens.filter((token) => token !== slotTime) : tokens;
        return (
          <View key={line}>
            <View
              className={cn("flex-row gap-2", isTitleLine ? "items-start" : "mt-1 items-center")}
              style={{
                // A kept line holds one line of metadata even when it has nothing to show.
                minHeight: isTitleLine ? metrics.titleLineHeight : metrics.metadataLineHeight,
                paddingLeft: isTitleLine ? 0 : titleTextInset,
              }}
            >
              {line === errorLine && props.error ? (
                <>
                  <Text className={cn("flex-1 text-xs", props.error.className)} numberOfLines={1}>
                    {props.error.text}
                  </Text>
                  {renderItems(
                    shown.filter((token) => !isTextItem(token) && token.id !== "spacer"),
                  )}
                </>
              ) : (
                renderItems(shown)
              )}
              {line === "top" ? (
                <View
                  className="ml-auto flex-row items-center gap-1.5"
                  style={{ minHeight: metrics.titleLineHeight }}
                >
                  {props.topTrailing}
                  {trailing}
                </View>
              ) : null}
            </View>
            {isTitleLine && props.belowTitle ? (
              <View className="mt-1" style={{ paddingLeft: titleTextInset }}>
                {props.belowTitle}
              </View>
            ) : null}
          </View>
        );
      })}
    </>
  );
}
