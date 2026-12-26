import { useRef, type ReactNode } from "react";
import { threadGroupRowLayout } from "@t3tools/client-runtime/state/thread-groups";
import type { AccessibilityActionEvent } from "react-native";
import { SymbolView } from "../../components/ui/AppSymbol";
import { cn } from "../../lib/cn";
import { ThreadGroupTint } from "./ThreadGroupEditSheet";
import { ThreadGroupRail, ThreadRowCardFrame } from "./thread-row-card-frame";
import { RowPressable } from "../../components/ui/RowPressable";
import type { ThreadRowMetrics } from "./use-thread-row-appearance";
import type { ThreadRowAccessibility } from "./use-thread-row-accessibility";
import { ThreadCardRowContent } from "./thread-card-row-content";
import { ThreadSlimRowContent } from "./thread-slim-row-content";
import { CustomSnoozeSheet } from "./CustomSnoozeSheet";
import type { MenuAction } from "@react-native-menu/menu";
import { useWindowDimensions, View, type GestureResponderEvent } from "react-native";
import { Menu } from "../../components/ui/Menu";
import { useSwipeRowDormant } from "../home/swipe-row-activation";
import { ThreadSwipeable, type ThreadSwipeAccessibility } from "../home/thread-swipe-actions";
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
  const pressGuard = useThreadRowPressGuard(props.swipe.primaryAction !== null);
  // Menu clones its direct child to install the platform's press handlers.
  const pressable = (
    close: () => void,
    actions = threadRowAccessibilityActions(state, accessibility),
  ) =>
    renderThreadRowPressable({
      row,
      state,
      metrics,
      accessibility,
      close,
      ...pressGuard,
      actions,
    });
  if (isStaticThreadRow(row, state, props.swipe.canUseMenu))
    return <View style={containerStyle}>{pressable(noop)}</View>;
  return <ThreadRowSwipeMenu {...props} pressable={pressable} containerStyle={containerStyle} />;
}

function useThreadRowPressGuard(hasSwipe: boolean) {
  const pressStartX = useRef<number | null>(null);
  const recordPressStart = (event: GestureResponderEvent) => {
    pressStartX.current = event.nativeEvent.pageX;
  };
  // Without a swipeable, Pressable treats a drag across the row as a tap.
  const shouldOpen = (event: GestureResponderEvent) =>
    hasSwipe ||
    pressStartX.current === null ||
    Math.abs(event.nativeEvent.pageX - pressStartX.current) <= 8;
  return { onPressIn: hasSwipe ? undefined : recordPressStart, shouldOpen };
}

function isStaticThreadRow(row: ThreadRowProps, state: ThreadRowState, canUseMenu: boolean) {
  return row.preview || state.selectionMode || !canUseMenu;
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
  readonly pressable: (close: () => void, actions: RowAccessibilityActions) => ReactNode;
  readonly containerStyle: ThreadRowState["rowAppearance"]["swipeContainerStyle"];
}) {
  const { thread, variant } = props;
  const { rowAppearance } = state;
  const { customSnoozeOpen, setCustomSnoozeOpen, handleSnooze, refreshSnoozeMinute } = snooze;
  const { width: windowWidth } = useWindowDimensions();
  const dormant = useSwipeRowDormant(props.activationKey);
  const visibleMenuActions = visibleThreadRowMenuActions(menuActions, props.triageOnly);

  const swipeEnabled = isThreadRowSwipeEnabled(
    thread,
    state,
    swipe.buttons,
    archiveFamiliesSupported,
  );

  // VoiceOver can focus the native menu wrapper instead of the row, so both expose the actions.
  const withMenu = (close: () => void, swipeAccessibility?: ThreadSwipeAccessibility) => {
    const actions = threadRowAccessibilityActions(
      state,
      accessibility,
      swipeEnabled ? swipeAccessibility : undefined,
    );
    return (
      <Menu
        {...actions}
        accessibilityLabel={accessibility.threadAccessibilityLabel}
        actions={visibleMenuActions}
        onPressAction={onMenuAction}
        shouldOpenOnLongPress={visibleMenuActions.length > 0}
      >
        {pressable(close, actions)}
      </Menu>
    );
  };

  return (
    <View collapsable={false} onTouchStart={refreshSnoozeMinute}>
      {customSnoozeOpen && (
        <CustomSnoozeSheet onClose={() => setCustomSnoozeOpen(false)} onSnooze={handleSnooze} />
      )}
      {swipe.primaryAction === null ? (
        <View style={containerStyle}>{withMenu(noop)}</View>
      ) : (
        <ThreadSwipeable
          dormant={dormant}
          threadKey={threadRowKey(thread)}
          backgroundColor={rowAppearance.swipeBackgroundColor}
          compactActions={variant !== "card"}
          enabled={swipeEnabled}
          containerStyle={containerStyle}
          enableTrackpadSwipe
          fullSwipeAction={swipe.fullSwipeAction}
          fullSwipeWidth={props.fullSwipeWidth ?? windowWidth - 32}
          listAnimatesLayout
          onDelete={handleDelete}
          onSwipeableClose={props.onSwipeableClose}
          onSwipeableWillOpen={(methods) => {
            refreshSnoozeMinute();
            props.onSwipeableWillOpen(methods);
          }}
          primaryAction={swipe.primaryAction}
          secondaryAction={swipe.secondaryAction}
          resetKey={`${threadRowSwipeResetKey(props, state.snoozedRow)}:${swipe.buttons.primary}:${swipe.buttons.secondary}`}
          simultaneousWith={props.simultaneousSwipeGesture}
          threadTitle={thread.title}
        >
          {withMenu}
        </ThreadSwipeable>
      )}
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
  buttons: ThreadRowSwipe["buttons"],
  archiveFamiliesSupported: boolean,
) {
  if (cleanupPending || cleanupFailed) return false;
  if (buttons.primary !== "archive" && buttons.secondary !== "archive") return true;
  if (!archiveFamiliesSupported) return false;
  return thread.archivePending?.status !== "stopping" && thread.persistent !== true;
}

function renderThreadRowPressable({
  row: props,
  state,
  metrics,
  accessibility,
  close,
  actions,
  onPressIn,
  shouldOpen,
}: ThreadRowContentProps & {
  readonly close: () => void;
  readonly actions: RowAccessibilityActions;
  readonly onPressIn: ((event: GestureResponderEvent) => void) | undefined;
  readonly shouldOpen: (event: GestureResponderEvent) => boolean;
}) {
  const { thread, variant, onSelectThread, onToggleMultiSelect } = props;
  const { cleanupFailed, cleanupPending, selectionMode, rowAppearance } = state;
  const grouped = props.outline !== undefined;
  const card = variant === "card" || grouped;
  const handlePress = (event: GestureResponderEvent) => {
    if (cleanupFailed || !shouldOpen(event)) return;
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
      {...threadRowAccessibilityModeProps(state)}
      {...actions}
      disabled={cleanupPending}
      onPressIn={onPressIn}
      onPress={handlePress}
      style={resolveThreadRowPressableStyle(state, card)}
    >
      {props.outline?.color ? (
        <ThreadGroupTint color={props.outline.color} end={props.groupEnd === true} />
      ) : null}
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

function threadRowAccessibilityModeProps({
  selectionMode,
  cleanupPending,
  multiSelected,
  selected,
}: ThreadRowState) {
  if (selectionMode)
    return {
      accessibilityRole: "checkbox" as const,
      accessibilityState: { disabled: cleanupPending, checked: multiSelected },
    };
  return {
    accessibilityRole: "button" as const,
    accessibilityState: { disabled: cleanupPending, selected },
  };
}

function threadRowAccessibilityActions(
  { selectionMode, cleanupPending }: ThreadRowState,
  accessibility: ThreadRowAccessibility,
  swipe?: ThreadSwipeAccessibility,
) {
  if (selectionMode || cleanupPending) return {};
  return {
    accessibilityActions: [
      ...(accessibility.rowAccessibilityActions ?? []),
      ...(swipe?.accessibilityActions ?? []),
    ],
    onAccessibilityAction: (event: AccessibilityActionEvent) => {
      accessibility.onAccessibilityAction?.(event);
      swipe?.onAccessibilityAction(event);
    },
  };
}

type RowAccessibilityActions = ReturnType<typeof threadRowAccessibilityActions>;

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
  const layout = row.outline
    ? threadGroupRowLayout(row.outline.differences, row.rowLayout)
    : row.rowLayout;
  const replacesProjectIcon =
    selectionMode &&
    row.project !== null &&
    (!card
      ? row.variant !== "folder"
      : [layout.top, layout.middle, layout.bottom].some((line) =>
          line.some((token) => token.id === "projectIcon"),
        ));
  const selectionCheckbox = selectionMode ? (
    <ThreadRowSelectionCheckbox
      checked={multiSelected}
      height={card ? metrics.titleLineHeight : undefined}
      width={replacesProjectIcon ? metrics.projectIconSize : undefined}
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
    <ThreadCardRowContent
      row={row}
      state={state}
      metrics={metrics}
      accessibility={accessibility}
      projectIconReplacement={replacesProjectIcon ? selectionCheckbox : undefined}
    />
  );
  return (
    <ThreadRowCardFrame
      sidebar={sidebarPane}
      showDivider={row.showTrailingDivider}
      groupDividerOffset={row.outline && !row.groupEnd ? metrics.projectIconSize : undefined}
    >
      {selectionMode && !replacesProjectIcon ? (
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
  width,
}: {
  readonly checked: boolean;
  readonly height: number | undefined;
  readonly width: number | undefined;
}) {
  return (
    <View
      pointerEvents="none"
      importantForAccessibility="no-hide-descendants"
      className="justify-center"
      style={{ height, width }}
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
