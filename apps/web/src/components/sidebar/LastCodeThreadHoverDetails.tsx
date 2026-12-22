import type { SidebarThreadSummary } from "../../types";
import type { ThreadStatusPill } from "../Sidebar.logic";
import type { ComponentProps } from "react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { readThreadShell } from "../../state/entities";
import { LastCodeStatusGlyph } from "./LastCodeStatusGlyph";
import {
  SidebarThreadHoverContent,
  SidebarThreadCleanupHoverContent,
} from "./SidebarThreadHoverContent";
import type { LastCodeThreadIdentity } from "./useLastCodeThreadIdentity";
import type { LastCodeThreadSourceControlSnapshot } from "./useLastCodeThreadSourceControl";
import type { LastCodeThreadProcessSnapshot } from "./useLastCodeThreadProcesses";
import type { LastCodeThreadFamilyPresentation } from "./useLastCodeThreadFamily";
import { SidebarOpenAsks } from "../../lastcode/openDocket/sidebar/SidebarOpenAsks";
export function LastCodeThreadHoverDetails({
  thread,
  threadStatus,
  sourceControl,
  processes,
  identity,
  familyPresentation,
  projectCwdFallback,
  cleanupBlockerTitle,
  hasActiveAnnotation,
  onOpenPullRequest,
}: {
  thread: SidebarThreadSummary;
  threadStatus?: ThreadStatusPill | null | undefined;
  sourceControl: LastCodeThreadSourceControlSnapshot;
  processes: LastCodeThreadProcessSnapshot;
  identity: LastCodeThreadIdentity;
  familyPresentation: LastCodeThreadFamilyPresentation;
  projectCwdFallback: string | null;
  cleanupBlockerTitle: string | null;
  hasActiveAnnotation: boolean;
  onOpenPullRequest?: ComponentProps<typeof SidebarThreadHoverContent>["onOpenPullRequest"];
}) {
  return (
    <SidebarThreadHoverContent
      heading={familyPresentation.hoverHeading}
      renderStatusGlyph={(status) => <LastCodeStatusGlyph status={status} />}
      branchMismatch={sourceControl.branchMismatch}
      environmentLabel={identity.threadEnvironmentLabel}
      environmentIconColor={identity.environmentIconColor}
      modelInstanceId={identity.modelInstanceId}
      modelLabel={identity.modelLabel}
      projectCwd={sourceControl.threadProjectCwd ?? projectCwdFallback}
      projectFaviconPath={sourceControl.threadProject?.faviconPath ?? null}
      projectTitle={sourceControl.threadProject?.title ?? null}
      providerEntry={identity.providerEntry}
      showInstanceBadge={identity.showInstanceBadge}
      terminalProcessCount={processes.runningTerminalIds.length}
      terminalStatus={processes.terminalStatus}
      thread={thread}
      threadStatus={threadStatus}
      cleanupBlockerTitle={cleanupBlockerTitle}
      showCleanup={!hasActiveAnnotation}
      openAsks={
        thread.archivedAt === null && thread.deletedAt === null ? (
          <SidebarOpenAsks
            thread={scopeThreadRef(thread.environmentId, thread.id)}
            hasPendingUserInput={thread.hasPendingUserInput}
          />
        ) : null
      }
      onOpenPullRequest={onOpenPullRequest}
    />
  );
}

/** Build once so cleanup overlay and ordinary/annotation details share the same query snapshots. */
export function createLastCodeThreadHoverContents(
  input: Pick<
    ComponentProps<typeof LastCodeThreadHoverDetails>,
    | "thread"
    | "threadStatus"
    | "sourceControl"
    | "processes"
    | "identity"
    | "familyPresentation"
    | "projectCwdFallback"
    | "onOpenPullRequest"
  >,
) {
  const { thread } = input;
  const cleanup = thread.worktreeCleanup;
  const blockerTitle =
    cleanup?.status === "queued"
      ? (readThreadShell(scopeThreadRef(thread.environmentId, cleanup.blockedByThreadId))?.title ??
        null)
      : null;
  return {
    content: (
      <LastCodeThreadHoverDetails
        {...input}
        cleanupBlockerTitle={blockerTitle}
        hasActiveAnnotation={thread.annotation?.resolvedAt === null}
      />
    ),
    trailingContent: (
      <SidebarThreadCleanupHoverContent thread={thread} blockerTitle={blockerTitle} standalone />
    ),
  };
}
