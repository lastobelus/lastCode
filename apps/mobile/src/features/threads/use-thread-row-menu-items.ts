import { threadRuntimeBlocksMarkUnread } from "@t3tools/client-runtime/state/models";
import type { MenuAction } from "@react-native-menu/menu";
import { useGT, useMessages } from "gt-react-native";
import { useMemo } from "react";
import { buildThreadTitleRegenerationMenuItems } from "./thread-title-regeneration-menu";
import { useCanMoveThreadWorkspace } from "./useThreadWorkspace";
import { canTurnThreadIntoProject } from "./turnThreadIntoProject";
import { threadCanStartHandoff } from "@t3tools/client-runtime/state/peerLinks";
import { decorateThreadRowMenu, threadRowGroupedMenuItems } from "./thread-row-menu-layout";
import {
  failedCleanupMenuItems,
  resolveThreadRowMenuLane,
  threadRowMenuSections,
} from "./thread-row-menu-lanes";
import type { ThreadRowProps } from "./thread-row-props";
import type { ThreadRowState } from "./use-thread-row-state";
import type { ThreadRowSnooze } from "./use-thread-row-snooze";
import type { useThreadRowProcessControls } from "./use-thread-row-process-controls";

export function useThreadRowMenuItems(
  props: ThreadRowProps,
  state: ThreadRowState,
  snooze: ThreadRowSnooze,
  controls: ReturnType<typeof useThreadRowProcessControls>,
) {
  const { thread, variant, onStartMultiSelect } = props;
  const { runningAction, isRegeneratingTitle, cleanupFailed, cleanupPending, snoozedRow } = state;
  const { swipeActions, snoozePresetActions } = snooze;
  const { archiveFamiliesSupported, hasManagedProcesses } = controls;
  const gt = useGT();
  const m = useMessages();
  const { canOperateThread, canShareWithGuest } = props;
  const canContinueElsewhere = props.canMoveThreads && threadCanStartHandoff(thread.handoff);
  const canMoveWorkspace =
    useCanMoveThreadWorkspace(thread.environmentId) &&
    thread.lineage.relationshipToParent !== "subagent" &&
    threadCanStartHandoff(thread.handoff) &&
    thread.archivedAt === null;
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
        : props.pinningSupported
          ? [{ id: "arrange", title: gt`Arrange threads…`, image: "line.3.horizontal" }]
          : [],
    [gt, props.canMoveDown, props.canMoveUp, props.pinningSupported, props.reorderSupported],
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
  const secondaryMetaItems = useMemo<MenuAction[]>(
    () => [
      ...(thread.latestRun?.completedAt != null && !threadRuntimeBlocksMarkUnread(thread.runtime)
        ? [{ id: "mark-unread", title: gt`Mark unread`, image: "envelope.badge" }]
        : []),
      ...buildThreadTitleRegenerationMenuItems(
        {
          supported: props.titleRegenerationSupported,
          isRegenerating: isRegeneratingTitle,
        },
        m,
      ),
    ],
    [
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

  const lane = resolveThreadRowMenuLane(snoozedRow, props.settlementSupported, variant);
  const menuActions = useMemo<MenuAction[]>(() => {
    if (cleanupFailed) return failedCleanupMenuItems(m);
    if (cleanupPending) return [];
    const quickTail: MenuAction[] = [
      ...(onStartMultiSelect
        ? [
            {
              id: "select",
              title: gt({ context: "verb, enters multi-select mode for threads" })`Select`,
              image: "checkmark.circle",
            },
          ]
        : []),
      {
        id: "rename",
        title: gt({ context: "verb, thread action" })`Rename`,
        image: "square.and.pencil",
      },
    ];
    const groups = threadRowGroupedMenuItems({
      branch: thread.branch,
      runtime: thread.runtime,
      canShareWithGuest,
      canMoveWorkspace,
      canContinueElsewhere,
      canTurnIntoProject,
      m,
    });
    const sections = threadRowMenuSections(lane, {
      ...groups,
      quickTail,
      secondary: [...secondaryMetaItems, ...actionMenuItems],
      autoSettleMenuItems,
      reorderMenuItems,
      pinMenuItems,
      offersSnooze: swipeActions.secondary === "snooze",
      snoozePresetActions,
      m,
    });
    return decorateThreadRowMenu({
      sections,
      archiveFamiliesSupported,
      archivePending: thread.archivePending,
      persistent: thread.persistent === true,
      hasManagedProcesses,
      canOperateThread,
      persistenceSupported: props.persistenceSupported,
      triageOnly: props.triageOnly,
      m,
    });
  }, [
    actionMenuItems,
    archiveFamiliesSupported,
    canOperateThread,
    cleanupFailed,
    cleanupPending,
    gt,
    hasManagedProcesses,
    onStartMultiSelect,
    props.persistenceSupported,
    props.triageOnly,
    thread.archivePending,
    thread.persistent,
    autoSettleMenuItems,
    canShareWithGuest,
    canContinueElsewhere,
    canMoveWorkspace,
    canTurnIntoProject,
    thread.runtime,
    lane,
    pinMenuItems,
    reorderMenuItems,
    snoozePresetActions,
    m,
    swipeActions.secondary,
    thread.branch,
    secondaryMetaItems,
  ]);

  return menuActions;
}
