import type { SidebarRowLayout } from "@t3tools/client-runtime/thread-row-layout";
import { ThreadRowCardFrame } from "./thread-row-card-frame";
import { RowPressable } from "../../components/ui/RowPressable";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import type { MenuAction } from "@react-native-menu/menu";
import { msg, useGT, useMessages, type Msg } from "gt-react-native";
import { memo, useCallback, useMemo, type ComponentProps } from "react";
import { useWindowDimensions, View } from "react-native";
import type { SwipeableMethods } from "react-native-gesture-handler/ReanimatedSwipeable";
import { ThreadJumpHintBadge } from "../keyboard/ThreadJumpHintBadge";
import { Menu } from "../../components/ui/Menu";
import type { PendingNewTask } from "../../state/use-pending-new-tasks";
import { useSwipeRowDormant } from "../home/swipe-row-activation";
import { ThreadSwipeable } from "../home/thread-swipe-actions";
import { ThreadListSectionDivider } from "./thread-list-v2-shelves";
import { rowPropsEqual } from "./thread-row-props";
import { PendingThreadRowContent } from "./pending-thread-row-content";
import { usePendingThreadRowBranch } from "./use-pending-thread-row-branch";
import { useThreadRowAppearance, useThreadRowMetricsAtScale } from "./use-thread-row-appearance";

/** A menu action as a table holds it: its `title` is a `msg()` message until the menu opens. */
type UnresolvedMenuAction = Omit<MenuAction, "title"> & { readonly title: string | Msg };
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

export const ThreadListPendingRow = memo(function ThreadListPendingRow(props: {
  readonly pendingTask: PendingNewTask;
  readonly rowLayout: SidebarRowLayout;
  readonly selected?: boolean;
  readonly project: EnvironmentProject | null;
  readonly projectDisplayName: string | null;
  readonly projectIconFallbacks: ReadonlyArray<EnvironmentProject> | undefined;
  readonly environmentLabel: string | null;
  readonly environmentMachine?: EnvironmentMachineKind;
  readonly pane?: "screen" | "sidebar";
  readonly showPendingDivider: boolean;
  readonly jumpHint?: string | undefined;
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
  const metrics = useThreadRowMetricsAtScale(fontScale);
  const dormant = useSwipeRowDormant(props.activationKey);
  const sidebarPane = props.pane === "sidebar";
  const selected = props.selected ?? false;
  const { rowAppearance } = useThreadRowAppearance(sidebarPane, selected);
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
  const branch = usePendingThreadRowBranch(pendingTask, props.project);

  const handleMenuAction = useCallback(
    ({ nativeEvent }: { readonly nativeEvent: { readonly event: string } }) => {
      if (nativeEvent.event === "delete") onDeletePendingTask(pendingTask);
    },
    [onDeletePendingTask, pendingTask],
  );

  return (
    <>
      {props.showPendingDivider ? (
        <ThreadListSectionDivider
          label={gt({ context: "section of tasks not yet sent" })`Unsent`}
          pane={props.pane}
        />
      ) : null}
      <View>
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
          {(_close, swipeAccessibility) => (
            <Menu
              {...swipeAccessibility}
              accessibilityLabel={pendingTask.title}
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
                {...swipeAccessibility}
                accessibilityHint={
                  isDraft
                    ? gt`Opens the draft in the new task composer.`
                    : gt`Sends when the environment reconnects. Opens the task for editing.`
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
                  <PendingThreadRowContent
                    {...props}
                    selected={selected}
                    branch={branch}
                    rowAppearance={rowAppearance}
                    metrics={metrics}
                  />
                </ThreadRowCardFrame>
              </RowPressable>
            </Menu>
          )}
        </ThreadSwipeable>
        {props.jumpHint ? <ThreadJumpHintBadge label={props.jumpHint} /> : null}
      </View>
    </>
  );
}, rowPropsEqual);
