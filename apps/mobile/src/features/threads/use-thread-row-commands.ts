import * as Dialog from "../../components/ui/Dialog";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { msg } from "gt-react-native";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import * as Cause from "effect/Cause";
import { useCallback } from "react";
import { m as resolveMessage } from "../../i18n/messages";
import { threadEnvironment } from "../../state/threads";
import { terminalEnvironment } from "../../state/terminal";
import { previewEnvironment } from "../../state/preview";
import { beginStopThreadProcessesFeedback } from "../../state/stop-thread-processes-feedback";
import { useAtomCommand } from "../../state/use-atom-command";
import { threadListV2ArchiveFailureActionId } from "./threadListV2";
import type { ThreadRowState } from "./use-thread-row-state";

export function useThreadRowCommands(
  thread: EnvironmentThreadShell,
  runningAction: ThreadRowState["runningAction"],
  handleArchive: () => void,
) {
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

  return {
    handleFailedArchiveAction,
    handlePersistence,
    handleCancelAction,
    handleStopThreadProcesses,
    handleRetryWorktreeCleanup,
    handleKeepWorktree,
  };
}
