import * as Dialog from "../../components/ui/Dialog";
import { appAtomRegistry } from "../../state/atom-registry";
import { threadArrangementOpenAtom } from "../../state/thread-order";
import { threadChipCopyTarget } from "@t3tools/client-runtime/thread-reference";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useNavigation } from "@react-navigation/native";
import { msg, useGT, useMessages } from "gt-react-native";
import { useCallback } from "react";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { copyThreadReference } from "../../lib/copyThreadReference";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  LINKED_ARCHIVE_STATUS_ACTION,
  showLastCodeLinkedArchiveStatus,
} from "../archive/lastCodeLinkedArchiveRecovery";
import { addThreadToNewGroup, joinThreadGroup, removeThreadFromGroup } from "./threadGroupActions";
import { turnThreadIntoProject } from "./turnThreadIntoProject";
import type { SnoozePreset } from "@t3tools/client-runtime/state/thread-settled";
import { resolveThreadListSnoozeMenuSelection } from "@t3tools/client-runtime/state/thread-list";
import { persistenceIntentForMenuEvent } from "./thread-persistence-menu";

import type { useThreadRowCommands } from "./use-thread-row-commands";
import type { ThreadRowLifecycleActions } from "./use-thread-row-lifecycle-actions";
import type { ThreadRowProps } from "./thread-row-props";
import type { ThreadRowSnooze } from "./use-thread-row-snooze";

export function useThreadRowMenuPress(
  {
    thread,
    onNewThreadOnBranch,
    onStartMultiSelect,
    snoozePresets: configuredPresets,
  }: ThreadRowProps,
  actions: ThreadRowLifecycleActions,
  commands: ReturnType<typeof useThreadRowCommands>,
  { snoozePresets, handleSnooze, setCustomSnoozeOpen }: ThreadRowSnooze,
) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const markThreadUnread = useAtomCommand(threadEnvironment.markUnread, { reportFailure: false });
  const {
    handleSettle,
    handleUnsettle,
    handleUnsnooze,
    handlePin,
    handleUnpin,
    handleSetAutoSettle,
    handleMoveUp,
    handleMoveDown,
    handleArchive,
    handleRename,
    handleRegenerateTitle,
    handleDelete,
  } = actions;
  const {
    handleStopThreadProcesses,
    handleRetryWorktreeCleanup,
    handleKeepWorktree,
    handlePersistence,
    handleFailedArchiveAction,
  } = commands;

  const copyReference = useCallback(() => {
    const target = threadChipCopyTarget(
      { environmentId: thread.environmentId, threadId: thread.id },
      thread.title,
      undefined,
      m,
    );
    void copyThreadReference(target).then((didCopy) => {
      if (!didCopy) Dialog.alert(target.failureTitle, gt`Try copying this thread again.`);
    });
  }, [gt, m, thread.environmentId, thread.id, thread.title]);

  return useCallback(
    (
      { nativeEvent: { event } }: { readonly nativeEvent: { readonly event: string } },
      displayedPresets: ReadonlyArray<SnoozePreset> = snoozePresets,
    ) => {
      const threadRef = { environmentId: thread.environmentId, threadId: thread.id };
      const directActions = new Map<string, () => unknown>([
        ["select", () => onStartMultiSelect?.(thread)],
        ["new-thread-on-branch", () => onNewThreadOnBranch(thread)],
        ["group:new", () => addThreadToNewGroup(thread, m)],
        ["group:remove", () => removeThreadFromGroup(thread, m)],
        ["settle", handleSettle],
        ["unsettle", handleUnsettle],
        ["unsnooze", handleUnsnooze],
        ["pin", handlePin],
        ["unpin", handleUnpin],
        ["auto-settle:enabled", () => handleSetAutoSettle(true)],
        ["auto-settle:disabled", () => handleSetAutoSettle(false)],
        ["arrange", () => appAtomRegistry.set(threadArrangementOpenAtom, true)],
        ["move-up", handleMoveUp],
        ["move-down", handleMoveDown],
        ["archive", handleArchive],
        [LINKED_ARCHIVE_STATUS_ACTION, () => showLastCodeLinkedArchiveStatus(threadRef)],
        ["rename", handleRename],
        ["regenerate-title", handleRegenerateTitle],
        ["turn-into-project", () => turnThreadIntoProject(thread)],
        [
          "mark-unread",
          () =>
            markThreadUnread({
              environmentId: threadRef.environmentId,
              input: { threadId: threadRef.threadId },
            }).then((result) => {
              if (result._tag === "Success") return;
              const error = squashAtomCommandFailure(result);
              Dialog.alert(
                m(msg("Could not mark thread unread")),
                (error instanceof Error ? errorDisplayMessage(error, m) : null) ??
                  m(msg("The thread could not be marked unread.")),
              );
            }),
        ],
        ["copy-thread", copyReference],
        ["copy-thread-id", () => copyTextWithHaptic(thread.id, { target: "thread-id" })],
        ["share-guest", () => navigation.navigate("ThreadGuestShare", threadRef)],
        [
          "move-workspace",
          () => navigation.navigate("ThreadWorkspace", { ...threadRef, mode: "project" }),
        ],
        ["continue-elsewhere", () => navigation.navigate("ThreadHandoff", threadRef)],
        ["stop-thread-processes", handleStopThreadProcesses],
        ["retry-worktree-cleanup", handleRetryWorktreeCleanup],
        ["keep-worktree", handleKeepWorktree],
        ["delete", handleDelete],
      ]);
      const directAction = directActions.get(event);
      if (directAction) {
        void directAction();
        return;
      }
      if (event.startsWith("group:join:")) {
        const id = event.slice("group:join:".length);
        joinThreadGroup(thread, id, m);
        return;
      }
      if (isFailedArchiveMenuEvent(event)) {
        void handleFailedArchiveAction(event);
        return;
      }
      const persistenceIntent = persistenceIntentForMenuEvent(event);
      if (persistenceIntent !== null) {
        void handlePersistence(persistenceIntent);
        return;
      }
      if (event === "snooze:custom") {
        setCustomSnoozeOpen(true);
        return;
      }
      const snoozeSelection = resolveThreadListSnoozeMenuSelection({
        event: event,
        displayedPresets,
        now: new Date(),
        presets: configuredPresets,
        resolve: m,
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
      copyReference,
      onNewThreadOnBranch,
      onStartMultiSelect,
      thread,
      navigation,
      handleArchive,
      handleFailedArchiveAction,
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
      configuredPresets,
    ],
  );
}

function isFailedArchiveMenuEvent(event: string) {
  return event.startsWith("dismiss-archive-failure:") || event.startsWith("retry-archive-failure:");
}
