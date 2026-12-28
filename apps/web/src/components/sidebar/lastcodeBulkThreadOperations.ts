import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { LocalApi } from "@t3tools/contracts/ipc";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import type { SidebarThreadSummary } from "../../types";
import type { LastCodeThreadActions } from "./LastCodeThreadActions";
import { getThreadKeysToDeselectAfterDelete } from "../../threadSelectionStore";
import { collectUnprotectedBulkThreadEntries, deleteSelectedThreadEntries } from "../Sidebar.logic";
import { reportThreadOperationFailure } from "./lastcodeThreadOperationResult";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { getMessages, type M, msg, part, plural } from "gt-react";

export type SelectedThreadEntry = {
  threadKey: string;
  threadRef: ScopedThreadRef;
  thread: Pick<SidebarThreadSummary, "persistent" | "worktreeCleanup">;
};
type SelectionAccess = {
  getEntry: (key: string) => SelectedThreadEntry | undefined;
  canOperate: (environmentId: EnvironmentId) => boolean;
  removeFromSelection: (keys: readonly string[]) => void;
};
export function warnPersistentBulkThread(m: M) {
  toastManager.add(
    stackedThreadToast({
      type: "warning",
      title: m(msg("Persistent thread protected")),
      description: m(msg("Disable persistence or move it to another thread first.")),
    }),
  );
}
function currentOperableEntries(
  entries: readonly SelectedThreadEntry[],
  access: SelectionAccess,
  m: M,
) {
  const current = collectUnprotectedBulkThreadEntries({
    threadKeys: entries.map(({ threadKey }) => threadKey),
    getEntry: access.getEntry,
  });
  if (!current) {
    warnPersistentBulkThread(m);
    return null;
  }
  if (!current.every(({ threadRef }) => access.canOperate(threadRef.environmentId))) return null;
  if (current.some(({ thread }) => thread.worktreeCleanup != null)) return null;
  return current;
}
export async function archiveLastCodeSelection(
  originalKeys: readonly string[],
  entries: readonly SelectedThreadEntry[],
  access: SelectionAccess & { archiveThreads: LastCodeThreadActions["archiveThreads"] },
) {
  const m = await getMessages();
  const current = currentOperableEntries(entries, access, m);
  if (!current) return;
  const outcome = await access.archiveThreads(current);
  if (!outcome) return;
  for (const failure of outcome.followupFailures)
    await reportThreadOperationFailure(failure, msg("Thread archived, but navigation failed"));
  if (outcome.mutationFailure) {
    access.removeFromSelection(outcome.archivedThreadKeys);
    await reportThreadOperationFailure(outcome.mutationFailure, msg("Failed to archive threads"));
    return;
  }
  access.removeFromSelection(originalKeys);
}
export async function deleteLastCodeSelection(
  originalKeys: readonly string[],
  entries: readonly SelectedThreadEntry[],
  access: SelectionAccess & {
    confirm: LocalApi["dialogs"]["confirm"];
    confirmDeletion: boolean;
    confirmSavedData?: LastCodeThreadActions["confirmThreadDeletion"];
    deleteThreads?: LastCodeThreadActions["deleteThreads"];
    deleteThread: LastCodeThreadActions["deleteThread"];
    threadExists: (ref: ScopedThreadRef) => boolean;
  },
) {
  const savedData = access.confirmSavedData
    ? await access.confirmSavedData(entries.map(({ threadRef }) => threadRef))
    : null;
  if (savedData && (savedData._tag !== "Success" || savedData.value === null)) return;
  if (
    !savedData &&
    access.confirmDeletion &&
    !(await confirmSelectionDeletion(entries.length, access.confirm))
  )
    return;
  if (!entries.every(({ threadRef }) => access.canOperate(threadRef.environmentId))) return;
  const m = await getMessages();
  const current = currentOperableEntries(entries, access, m);
  if (!current) return;
  if (savedData?._tag === "Success" && savedData.value !== null && !access.deleteThreads) return;
  const { deletedThreadKeys, firstFailure } =
    savedData?._tag === "Success" && savedData.value !== null && access.deleteThreads
      ? await access.deleteThreads(
          current.map(({ threadRef }) => threadRef),
          savedData.value,
        )
      : await deleteSelectedThreadEntries({
          entries: current,
          delete: ({ threadRef }, deletedThreadKeys) =>
            access.deleteThread(threadRef, { deletedThreadKeys }),
        });
  if (firstFailure)
    await reportThreadOperationFailure(firstFailure, msg("Failed to delete threads"));
  access.removeFromSelection(
    getThreadKeysToDeselectAfterDelete(originalKeys, deletedThreadKeys, (key) => {
      const ref = parseScopedThreadKey(key);
      return ref !== null && access.threadExists(ref);
    }),
  );
}
async function confirmSelectionDeletion(count: number, confirm: LocalApi["dialogs"]["confirm"]) {
  const m = await getMessages();
  return confirm(
    [
      m(
        msg`Delete ${plural({ count }, { one: part`${{ count }} thread`, other: part`${{ count }} threads` })}?`,
      ),
      count === 1
        ? m(
            msg(
              "This also deletes any of its subagents, including archived ones; unselected forks and independent threads are kept. This cannot be undone.",
            ),
          )
        : m(
            msg(
              "This also deletes any of their subagents, including archived ones; unselected forks and independent threads are kept. This cannot be undone.",
            ),
          ),
    ].join("\n"),
    { variant: "destructive" },
  );
}
