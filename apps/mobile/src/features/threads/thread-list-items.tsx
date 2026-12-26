import { memo } from "react";
import { useThreadRowProcessControls } from "./use-thread-row-process-controls";
import { rowPropsEqual, type ThreadRowProps } from "./thread-row-props";
import { ThreadRowGesture } from "./thread-row-gesture";
import { useThreadRowMetrics } from "./use-thread-row-appearance";
import { useThreadRowAccessibility } from "./use-thread-row-accessibility";
import { useThreadRowCommands } from "./use-thread-row-commands";
import { useThreadRowLifecycleActions } from "./use-thread-row-lifecycle-actions";
import { useThreadRowMenuItems } from "./use-thread-row-menu-items";
import { useThreadRowMenuPress } from "./use-thread-row-menu-press";
import { useThreadRowSnooze } from "./use-thread-row-snooze";
import { useThreadRowState } from "./use-thread-row-state";
import { useThreadRowSwipe } from "./use-thread-row-swipe";

export {
  ThreadRowStatus,
  threadRowStatusLabel,
  type ThreadRowStatusValue,
} from "./thread-row-status-badge";
export { threadRowItemNode, type ThreadRowItemContent } from "./thread-row-item-nodes";
export { ThreadRowLines } from "./thread-row-lines";
export { useThreadRowMetrics, type ThreadRowMetrics } from "./use-thread-row-appearance";
export { ThreadListPendingRow } from "./thread-list-v2-pending-row";
export {
  ThreadListGroupHeader,
  ThreadListWorkingShelfHeader,
  ThreadListSnoozedShelfHeader,
  ThreadListSettledShelfHeader,
  ThreadListShowMoreRow,
  renderThreadListProjectFolderRow,
} from "./thread-list-v2-shelves";

export const ThreadListRow = memo(function ThreadListRow(props: ThreadRowProps) {
  const { thread } = props;
  const metrics = useThreadRowMetrics();
  const state = useThreadRowState(props);
  const controls = useThreadRowProcessControls(thread.environmentId, thread.id);
  const lifecycle = useThreadRowLifecycleActions(props);
  const commands = useThreadRowCommands(thread, lifecycle.handleArchive);
  const snooze = useThreadRowSnooze(props, controls.archiveFamiliesSupported);
  const menuActions = useThreadRowMenuItems(props, state, snooze, controls);
  const handleMenuAction = useThreadRowMenuPress(props, lifecycle, commands, snooze);
  const swipe = useThreadRowSwipe(props, snooze, lifecycle, handleMenuAction);
  const accessibility = useThreadRowAccessibility(props, state, swipe.swipeAccessibilityHint);
  return (
    <ThreadRowGesture
      row={props}
      state={state}
      swipe={swipe}
      snooze={snooze}
      menuActions={menuActions}
      onMenuAction={handleMenuAction}
      handleDelete={lifecycle.handleDelete}
      archiveFamiliesSupported={controls.archiveFamiliesSupported}
      metrics={metrics}
      accessibility={accessibility}
    />
  );
}, rowPropsEqual);
