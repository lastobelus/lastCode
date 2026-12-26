import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { LocalApi } from "@t3tools/contracts/ipc";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { SidebarThreadSummary } from "../../types";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { reportThreadOperationFailure } from "./lastcodeThreadOperationResult";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { getMessages, msg } from "gt-react";

export type ThreadDeletionDependencies = {
  canOperate: (environmentId: EnvironmentId) => boolean;
  confirm: LocalApi["dialogs"]["confirm"];
  confirmDeletion: boolean;
  readThread: (ref: ScopedThreadRef) => Pick<SidebarThreadSummary, "persistent"> | null | undefined;
  deleteThread: (ref: ScopedThreadRef) => Promise<AtomCommandResult<unknown, unknown>>;
};
export async function deleteLastCodeThread(
  threadRef: ScopedThreadRef,
  thread: Pick<SidebarThreadSummary, "title" | "persistent">,
  dependencies: ThreadDeletionDependencies,
) {
  if (!dependencies.canOperate(threadRef.environmentId)) return;
  if (thread.persistent) {
    await warnPersistentThreadDeletion();
    return;
  }
  const m = dependencies.confirmDeletion ? await getMessages() : null;
  if (
    m &&
    !(await dependencies.confirm(
      [
        m(msg`Delete thread "${{ title: thread.title }}"?`),
        m(
          msg(
            "This also deletes any of its subagents, including archived ones; other forks and independent threads are kept. This cannot be undone.",
          ),
        ),
      ].join("\n"),
      { variant: "destructive" },
    ))
  )
    return;
  if (!dependencies.canOperate(threadRef.environmentId)) return;
  if (dependencies.readThread(threadRef)?.persistent === true) {
    await warnPersistentThreadDeletion();
    return;
  }
  await reportThreadOperationFailure(
    await dependencies.deleteThread(threadRef),
    msg("Failed to delete thread"),
  );
}
async function warnPersistentThreadDeletion() {
  const m = await getMessages();
  toastManager.add(
    stackedThreadToast({
      type: "warning",
      title: m(msg("Persistent thread not deleted")),
      description: m(msg("Disable persistence or move it to another thread first.")),
    }),
  );
}
