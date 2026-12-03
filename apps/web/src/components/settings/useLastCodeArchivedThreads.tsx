import type { ContextMenuItem, EnvironmentId } from "@t3tools/contracts";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { derivePhysicalProjectKeyFromPath } from "@t3tools/client-runtime/state/project-grouping";
import {
  type EnvironmentThreadShell,
  presentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { T, useGT } from "gt-react";
import type { ReactNode } from "react";
import {
  linkedArchiveStatusMenuItem,
  LINKED_ARCHIVE_STATUS_ACTION,
  useLastCodeLinkedArchiveRecovery,
} from "../../hooks/useLastCodeLinkedArchiveRecovery";
import { useArchivedThreadSnapshots } from "../../lib/archivedThreadsState";
import { LastCodeLinkedArchiveStatusButton } from "../LastCodeLinkedArchiveStatusButton";
import {
  createArchivedThreadRestoreTarget,
  groupArchivedThreadFamilies,
} from "./archiveFamilyOrder";
import type { useSettingsScope } from "./SettingsScopeContext";

type ArchivedThread = Pick<EnvironmentThreadShell, "environmentId" | "id" | "archivedWith">;

export function indexArchivedThreadsByProject<
  Thread extends Pick<EnvironmentThreadShell, "environmentId" | "projectId">,
>(threads: readonly Thread[]) {
  const byProject = new Map<string, Thread[]>();
  for (const thread of threads) {
    const key = `${thread.environmentId}:${thread.projectId}`;
    const projectThreads = byProject.get(key);
    if (projectThreads) projectThreads.push(thread);
    else byProject.set(key, [thread]);
  }
  return byProject;
}

export function useLastCodeArchivedThreads({
  scope,
  environments,
  isReady,
}: Pick<ReturnType<typeof useSettingsScope>, "scope" | "environments" | "isReady">) {
  const gt = useGT();
  const showLinkedArchiveStatus = useLastCodeLinkedArchiveRecovery();
  // Archive reads need a connection, not the server config required by settings writes.
  const environmentIds = environments
    .filter((environment) => environment.connection.phase === "connected")
    .map((environment) => environment.environmentId);
  const archive = useArchivedThreadSnapshots(environmentIds);
  const restoreThreadId = createArchivedThreadRestoreTarget(archive.snapshots);
  const selectedProjectKeys =
    scope.kind === "project" || scope.kind === "checkout"
      ? new Set(scope.members.map((member) => member.physicalProjectKey))
      : null;

  const actionTarget = (thread: ArchivedThread, action: "unarchive" | "delete") =>
    scopeThreadRef(
      thread.environmentId,
      action === "unarchive" ? restoreThreadId(thread) : thread.id,
    );

  return {
    archive: { ...archive, isLoading: !isReady || archive.isLoading },
    emptyState:
      environmentIds.length === 0
        ? {
            title: gt`No connected environments`,
            description: gt`Connect an environment in this scope to view archived threads.`,
          }
        : {
            title: gt`No archived threads`,
            description: gt`Archived threads will appear here.`,
          },
    includesProject: (environmentId: EnvironmentId, project: { workspaceRoot: string }) =>
      selectedProjectKeys === null ||
      selectedProjectKeys.has(
        derivePhysicalProjectKeyFromPath(environmentId, project.workspaceRoot),
      ),
    orderThreads: groupArchivedThreadFamilies,
    actionTarget,
    deleteOptions: (environmentId: EnvironmentId) => ({
      archivedThreads: archive.snapshots
        .filter((entry) => entry.environmentId === environmentId)
        .flatMap(({ snapshot }) =>
          snapshot.threads.map((thread) => presentThreadShell(environmentId, thread)),
        ),
    }),
    isPending: (thread: ArchivedThread, pending: ReadonlySet<string>) =>
      pending.has(scopedThreadKey(actionTarget(thread, "delete"))) ||
      pending.has(scopedThreadKey(actionTarget(thread, "unarchive"))),
    contextMenuItems: (
      thread: ArchivedThread,
      items: readonly ContextMenuItem<"unarchive" | "delete">[],
    ) => [
      ...items.map((item) =>
        item.id === "unarchive" && restoreThreadId(thread) !== thread.id
          ? { ...item, label: gt`Restore family` }
          : item,
      ),
      ...linkedArchiveStatusMenuItem(thread.environmentId),
    ],
    handleContextMenuAction: async (action: string | null | undefined, thread: ArchivedThread) => {
      if (action === LINKED_ARCHIVE_STATUS_ACTION) {
        await showLinkedArchiveStatus(actionTarget(thread, "unarchive"));
      }
    },
    row: (thread: ArchivedThread, pending: ReadonlySet<string>) => {
      const threadRef = actionTarget(thread, "delete");
      const threadKey = scopedThreadKey(threadRef);
      const restoreRef = actionTarget(thread, "unarchive");
      const isFamilyMember = restoreRef.threadId !== thread.id;
      const isPending = pending.has(threadKey);
      return {
        disabled: isPending || pending.has(scopedThreadKey(restoreRef)),
        wrap: (row: ReactNode) => (
          <div key={threadKey} className={isFamilyMember ? "pl-4" : undefined}>
            {row}
          </div>
        ),
        description: isFamilyMember ? (
          <>
            {" · "}
            <T>Archived with family</T>
          </>
        ) : null,
        control: !isFamilyMember && (
          <LastCodeLinkedArchiveStatusButton
            thread={threadRef}
            disabled={isPending}
            onShow={showLinkedArchiveStatus}
          />
        ),
      };
    },
  };
}
