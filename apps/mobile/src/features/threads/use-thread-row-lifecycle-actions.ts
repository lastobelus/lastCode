import { useCallback } from "react";
import type { ThreadRowProps } from "./thread-row-props";

export function useThreadRowLifecycleActions(props: ThreadRowProps) {
  const {
    thread,
    onDeleteThread,
    onRenameThread,
    onRegenerateThreadTitle,
    onSettleThread,
    onUnsnoozeThread,
    onUnsettleThread,
    onPinThread,
    onUnpinThread,
    onSetThreadAutoSettle,
    onMoveThread,
    onArchiveThread,
  } = props;
  const handleDelete = useCallback(() => onDeleteThread(thread), [onDeleteThread, thread]);
  const handleRename = useCallback(() => onRenameThread(thread), [onRenameThread, thread]);
  const handleRegenerateTitle = useCallback(
    () => onRegenerateThreadTitle(thread),
    [onRegenerateThreadTitle, thread],
  );
  const handleSettle = useCallback(() => onSettleThread(thread), [onSettleThread, thread]);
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

  return {
    handleDelete,
    handleRename,
    handleRegenerateTitle,
    handleSettle,
    handleUnsnooze,
    handleUnsettle,
    handlePin,
    handleUnpin,
    handleSetAutoSettle,
    handleMoveUp,
    handleMoveDown,
    handleArchive,
  };
}

export type ThreadRowLifecycleActions = ReturnType<typeof useThreadRowLifecycleActions>;
