import type { ReactNode } from "react";
import { SymbolView } from "../../components/ui/AppSymbol";
import { cn } from "../../lib/cn";
import { ThreadGroupRail, ThreadRowCardFrame } from "./thread-row-card-frame";
import { RowPressable } from "../../components/ui/RowPressable";
import type { ThreadRowMetrics } from "./use-thread-row-appearance";
import type { ThreadRowAccessibility } from "./use-thread-row-accessibility";
import { ThreadCardRowContent } from "./thread-card-row-content";
import { ThreadSlimRowContent } from "./thread-slim-row-content";
import { CustomSnoozeSheet } from "./CustomSnoozeSheet";
import type { MenuAction } from "@react-native-menu/menu";
import { useWindowDimensions, View } from "react-native";
import { Menu } from "../../components/ui/Menu";
import { useSwipeRowDormant } from "../home/swipe-row-activation";
import { ThreadSwipeable } from "../home/thread-swipe-actions";
import type { ThreadRowProps } from "./thread-row-props";
import type { ThreadRowState } from "./use-thread-row-state";
import type { ThreadRowSnooze } from "./use-thread-row-snooze";
import type { ThreadRowSwipe } from "./use-thread-row-swipe";
import type { useThreadRowMenuPress } from "./use-thread-row-menu-press";
import { TRIAGE_MENU_ACTION_IDS } from "./thread-row-menu-lanes";

const noop = () => {};

interface ThreadRowContentProps {
  readonly row: ThreadRowProps;
  readonly state: ThreadRowState;
  readonly metrics: ThreadRowMetrics;
  readonly accessibility: ThreadRowAccessibility;
}

type ThreadRowGestureProps = ThreadRowContentProps & {
  readonly swipe: ThreadRowSwipe;
  readonly snooze: ThreadRowSnooze;
  readonly menuActions: MenuAction[];
  readonly onMenuAction: ReturnType<typeof useThreadRowMenuPress>;
  readonly handleDelete: () => void;
  readonly archiveFamiliesSupported: boolean;
};

export function ThreadRowGesture(props: ThreadRowGestureProps) {
  const { row, state, metrics, accessibility } = props;
  const { swipeContainerStyle } = state.rowAppearance;
  const containerStyle =
    row.outline && swipeContainerStyle
      ? { ...swipeContainerStyle, marginVertical: 0 }
      : swipeContainerStyle;
  // Menu clones its direct child to install the platform's press handlers.
  const pressable = (close: () => void) =>
    renderThreadRowPressable({ row, state, metrics, accessibility, close });
  if (isStaticThreadRow(row, state, props.swipe.canSwipe))
    return <View style={containerStyle}>{pressable(noop)}</View>;
  return <ThreadRowSwipeMenu {...props} pressable={pressable} containerStyle={containerStyle} />;
}

function isStaticThreadRow(row: ThreadRowProps, state: ThreadRowState, canSwipe: boolean) {
  return row.preview || state.selectionMode || !canSwipe;
}

function ThreadRowSwipeMenu({
  row: props,
  state,
  swipe,
  snooze,
  menuActions,
  onMenuAction,
  handleDelete,
  archiveFamiliesSupported,
  accessibility,
  pressable,
  containerStyle,
}: ThreadRowGestureProps & {
  readonly pressable: (close: () => void) => ReactNode;
  readonly containerStyle: ThreadRowState["rowAppearance"]["swipeContainerStyle"];
}) {
  const { thread, variant } = props;
  const { rowAppearance } = state;
  const { swipeActions, customSnoozeOpen, setCustomSnoozeOpen, handleSnooze } = snooze;
  const { width: windowWidth } = useWindowDimensions();
  const dormant = useSwipeRowDormant(props.activationKey);
  const visibleMenuActions = visibleThreadRowMenuActions(menuActions, props.triageOnly);

  return (
    <View collapsable={false}>
      {customSnoozeOpen && (
        <CustomSnoozeSheet onClose={() => setCustomSnoozeOpen(false)} onSnooze={handleSnooze} />
      )}
      <ThreadSwipeable
        dormant={dormant}
        threadKey={threadRowKey(thread)}
        backgroundColor={rowAppearance.swipeBackgroundColor}
        compactActions={variant !== "card"}
        enabled={isThreadRowSwipeEnabled(
          thread,
          state,
          swipeActions.primary,
          archiveFamiliesSupported,
        )}
        containerStyle={containerStyle}
        enableTrackpadSwipe
        fullSwipeAction="primary"
        fullSwipeWidth={props.fullSwipeWidth ?? windowWidth - 32}
        listAnimatesLayout
        onDelete={handleDelete}
        onSwipeableClose={props.onSwipeableClose}
        onSwipeableWillOpen={props.onSwipeableWillOpen}
        primaryAction={swipe.primaryAction}
        secondaryAction={swipe.secondaryAction}
        resetKey={threadRowSwipeResetKey(props, state.snoozedRow)}
        simultaneousWith={props.simultaneousSwipeGesture}
        threadTitle={thread.title}
      >
        {(close) => (
          <Menu
            accessibilityLabel={accessibility.threadAccessibilityLabel}
            actions={visibleMenuActions}
            onPressAction={onMenuAction}
            shouldOpenOnLongPress={visibleMenuActions.length > 0}
          >
            {pressable(close)}
          </Menu>
        )}
      </ThreadSwipeable>
    </View>
  );
}

function threadRowKey(thread: ThreadRowProps["thread"]) {
  return `${thread.environmentId}:${thread.id}`;
}

function threadRowSwipeResetKey({ thread, variant }: ThreadRowProps, snoozedRow: boolean) {
  return `${threadRowKey(thread)}:${variant}:${snoozedRow}:${thread.settledAt}:${thread.unsettledAt}:${thread.snoozedUntil}:${thread.pinnedAt}`;
}

function visibleThreadRowMenuActions(menuActions: MenuAction[], triageOnly: boolean) {
  return triageOnly
    ? menuActions.filter((action) => TRIAGE_MENU_ACTION_IDS.has(action.id ?? ""))
    : menuActions;
}

function isThreadRowSwipeEnabled(
  thread: ThreadRowProps["thread"],
  { cleanupPending, cleanupFailed }: ThreadRowState,
  primary: ThreadRowSnooze["swipeActions"]["primary"],
  archiveFamiliesSupported: boolean,
) {
  if (cleanupPending || cleanupFailed) return false;
  if (primary !== "archive") return true;
  if (!archiveFamiliesSupported) return false;
  return thread.archivePending?.status !== "stopping" && thread.persistent !== true;
}

function renderThreadRowPressable({
  row: props,
  state,
  metrics,
  accessibility,
  close,
}: ThreadRowContentProps & {
  readonly close: () => void;
}) {
  const { thread, variant, onSelectThread, onToggleMultiSelect } = props;
  const { cleanupFailed, cleanupPending, selectionMode, rowAppearance } = state;
  const grouped = props.outline !== undefined;
  const card = variant === "card" || grouped;
  const handlePress = () => {
    if (cleanupFailed) return;
    close();
    if (selectionMode) onToggleMultiSelect?.(thread);
    else onSelectThread(thread);
  };
  return (
    <RowPressable
      key={threadRowKey(thread)}
      interactionClassName={rowAppearance.interactionClassName}
      interactionOpacity={rowAppearance.interactionOpacity}
      className={cn(
        rowAppearance.className,
        grouped && "min-h-[44px] justify-center android:min-h-[48px]",
      )}
      accessibilityHint={accessibility.rowAccessibilityHint}
      accessibilityLabel={accessibility.threadAccessibilityLabel}
      {...threadRowAccessibilityModeProps(state, accessibility)}
      disabled={cleanupPending}
      onPress={handlePress}
      style={resolveThreadRowPressableStyle(state, card)}
    >
      {grouped ? (
        <ThreadGroupRail
          end={props.groupEnd === true}
          active={props.groupActive === true}
          sidebarPane={state.sidebarPane}
        />
      ) : null}
      {renderThreadRowContent({ row: props, state, metrics, accessibility }, card)}
    </RowPressable>
  );
}

function threadRowAccessibilityModeProps(
  { selectionMode, cleanupPending, multiSelected, selected }: ThreadRowState,
  accessibility: ThreadRowAccessibility,
) {
  if (selectionMode)
    return {
      accessibilityRole: "checkbox" as const,
      accessibilityActions: undefined,
      onAccessibilityAction: undefined,
      accessibilityState: { disabled: cleanupPending, checked: multiSelected },
    };
  return {
    accessibilityRole: "button" as const,
    accessibilityActions: accessibility.rowAccessibilityActions,
    onAccessibilityAction: accessibility.onAccessibilityAction,
    accessibilityState: { disabled: cleanupPending, selected },
  };
}

function resolveThreadRowPressableStyle(state: ThreadRowState, card: boolean) {
  const { rowAppearance, syncDimmed, multiSelected, selected, multiSelectedBackgroundColor } =
    state;
  const baseStyle = card ? rowAppearance.cardStyle : rowAppearance.style;
  const dimmedStyle = !card && syncDimmed ? { ...baseStyle, opacity: 0.76 } : baseStyle;
  return multiSelected && !selected
    ? { ...dimmedStyle, backgroundColor: multiSelectedBackgroundColor }
    : dimmedStyle;
}

function renderThreadRowContent(
  { row, state, metrics, accessibility }: ThreadRowContentProps,
  card: boolean,
) {
  const { selectionMode, multiSelected, sidebarPane } = state;
  const selectionCheckbox = selectionMode ? (
    <ThreadRowSelectionCheckbox
      checked={multiSelected}
      height={row.variant === "card" ? metrics.titleLineHeight : undefined}
    />
  ) : null;

  if (!card) {
    return (
      <ThreadSlimRowContent
        row={row}
        state={state}
        metrics={metrics}
        accessibility={accessibility}
        selectionCheckbox={selectionCheckbox}
      />
    );
  }

  const cardContent = (
    <ThreadCardRowContent row={row} state={state} metrics={metrics} accessibility={accessibility} />
  );
  return (
    <ThreadRowCardFrame
      sidebar={sidebarPane}
      showDivider={row.showTrailingDivider}
      groupDividerOffset={row.outline && !row.groupEnd ? metrics.projectIconSize : undefined}
    >
      {selectionMode ? (
        <View className="flex-row items-start gap-3">
          {selectionCheckbox}
          <View className="min-w-0 flex-1">{cardContent}</View>
        </View>
      ) : (
        cardContent
      )}
    </ThreadRowCardFrame>
  );
}

function ThreadRowSelectionCheckbox({
  checked,
  height,
}: {
  readonly checked: boolean;
  readonly height: number | undefined;
}) {
  return (
    <View
      pointerEvents="none"
      importantForAccessibility="no-hide-descendants"
      className="justify-center"
      style={height === undefined ? undefined : { height }}
    >
      <View
        className={cn(
          "items-center justify-center",
          checked ? "border-primary bg-primary" : "border-secondary-border bg-transparent",
        )}
        style={{ width: 22, height: 22, borderRadius: 11, borderWidth: 1.75 }}
      >
        {checked ? (
          <SymbolView
            name="checkmark"
            size={12}
            tintColorClassName="accent-primary-foreground"
            type="monochrome"
            weight="bold"
          />
        ) : null}
      </View>
    </View>
  );
}
