import type { MouseEvent, ReactNode } from "react";
import { msg, T, useGT, useMessages, Var, part, plural } from "gt-react";
import {
  ArrowRightLeftIcon,
  CircleAlertIcon,
  CornerDownRightIcon,
  FolderGit2Icon,
  GitBranchIcon,
  TerminalIcon,
} from "lucide-react";
import type { ProjectIconOverride } from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentIconColor } from "@t3tools/contracts/settings";
import { actionRunningPresentation } from "@t3tools/shared/actionResume";

import type { MessageResolver } from "../../i18n/messages";
import type { ProviderInstanceEntry } from "../../providerInstances";
import type { SidebarThreadSummary } from "../../types";
import type { ThreadStatusPill } from "../Sidebar.logic";
import { useLastCodeThreadStatus } from "./useLastCodeThreadStatus";
import { cn } from "~/lib/utils";
import { ProjectFavicon, type ProjectFaviconProject } from "../ProjectFavicon";
import type { TerminalStatusIndicator } from "../ThreadStatusIndicators";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { ConnectedEnvironmentIcon } from "../../environmentIcons";
import { RotateCcwClockIcon } from "../icons/RotateCcwClockIcon";
import { useSupportsMultiplePullRequests } from "~/hooks/useSupportsMultiplePullRequests";
import { ThreadPullRequestsMiniList } from "../ThreadStatusIndicators";
import { MiddleTruncate } from "../ui/middle-truncate";
import { useKnownTerminalSessions } from "../../state/terminalSessions";
import { useThreadPreviewLeases } from "../../state/previewHosting";
import { formatWorktreePathForDisplay } from "../../worktreeCleanup";
import { threadTerminalProcessLabels } from "./threadTerminalPresentation";
import { HoverTags } from "../../lastcode/thread-tags/HoverTags";

type SidebarHoverProviderEntry = Pick<
  ProviderInstanceEntry,
  "driverKind" | "displayName" | "accentColor" | "acpRegistryAgentId" | "acpRegistryIconUrl"
>;

export interface SidebarThreadHoverContentProps {
  thread: SidebarThreadSummary;
  /** A parent heading marks the title as its child; a subagent heading only labels it. */
  heading?: { label: string; kind: "parent" | "subagent" } | null | undefined;
  threadStatus?: ThreadStatusPill | null | undefined;
  renderStatusGlyph?: (status: ThreadStatusPill) => ReactNode;
  projectTitle: string | null;
  project?: ProjectFaviconProject | null | undefined;
  projectIconFallbacks?: ReadonlyArray<ProjectFaviconProject> | undefined;
  projectDisplayName?: string | null;
  projectCwd: string | null;
  projectFaviconPath: string | null;
  projectIcon?: ProjectIconOverride | null;
  environmentLabel: string | null;
  environmentIconColor?: EnvironmentIconColor | undefined;
  providerEntry: SidebarHoverProviderEntry | null;
  providerEntryByInstanceId?: ReadonlyMap<string, SidebarHoverProviderEntry> | undefined;
  showInstanceBadge: boolean;
  modelInstanceId: string;
  modelLabel: string;
  branchMismatch: {
    threadBranch: string;
    currentBranch: string;
  } | null;
  terminalStatus: TerminalStatusIndicator | null;
  terminalProcessCount: number;
  cleanupBlockerTitle?: string | null;
  showCleanup?: boolean;
  openAsks?: ReactNode;
  onOpenPullRequest?: ((event: MouseEvent<HTMLAnchorElement>, url: string) => void) | undefined;
}

function terminalProcessLabel(count: number, resolve: MessageResolver): string {
  return resolve(
    msg`${plural({ count }, { one: part`${{ count }} terminal process running`, other: part`${{ count }} terminal processes running` })}`,
  );
}

export function SidebarThreadHoverContent(props: SidebarThreadHoverContentProps) {
  const gt = useGT();
  const messages = useMessages();
  const supportsMultiplePullRequests = useSupportsMultiplePullRequests(props.thread.environmentId);
  const driverKind = props.providerEntry?.driverKind ?? null;
  const projectDisplayName = props.projectDisplayName ?? props.projectTitle;
  const worktreePath = props.thread.worktreePath?.trim();
  const sessions = useKnownTerminalSessions({
    environmentId: props.thread.environmentId,
    threadId: props.thread.id,
  });
  const previews = useThreadPreviewLeases(
    scopeThreadRef(props.thread.environmentId, props.thread.id),
  );
  const terminalLabels = threadTerminalProcessLabels(
    (sessions ?? []).flatMap((session) => (session.state.summary ? [session.state.summary] : [])),
    previews,
    messages,
  );
  const previousProviderNames = props.thread.providerInstanceHistory
    .filter((instanceId) => instanceId !== props.modelInstanceId)
    .map(
      (instanceId) => props.providerEntryByInstanceId?.get(instanceId)?.displayName ?? instanceId,
    );
  const fallbackThreadStatus = useLastCodeThreadStatus(props.thread);
  const threadStatus = props.threadStatus === undefined ? fallbackThreadStatus : props.threadStatus;
  const watchedPullRequests = props.thread.pullRequests.filter((pr) => pr.watch !== undefined);
  const statusLabel =
    threadStatus?.label === "Waiting" && watchedPullRequests.length > 0
      ? `Watching ${watchedPullRequests.length === 1 ? "PR" : "PRs"} ${watchedPullRequests.map((pr) => `#${pr.number}`).join(", ")}`
      : threadStatus?.label;
  const actionPresentation =
    props.thread.actionResume?.outcome === "running"
      ? actionRunningPresentation(props.thread.actionResume)
      : null;
  const hasPullRequests = supportsMultiplePullRequests && props.thread.pullRequests.length > 0;

  return (
    <div
      className={cn(
        "grid min-h-0 min-w-0 max-h-(--available-height) max-w-80 gap-2 p-(--floating-content-inset)",
        hasPullRequests
          ? "grid-rows-[auto_minmax(0,auto)_minmax(3rem,1fr)]"
          : "grid-rows-[auto_minmax(0,1fr)]",
      )}
    >
      <div className="flex min-w-0 flex-col gap-2">
        <div className="grid min-w-0 gap-1 text-xs leading-tight">
          {props.heading ? (
            <div
              data-hover-heading={props.heading.kind}
              className={cn(
                "min-w-0 truncate",
                props.heading.kind === "parent"
                  ? "font-medium text-muted-foreground"
                  : "text-sidebar-muted-foreground",
              )}
            >
              {props.heading.label}
            </div>
          ) : null}
          <div className="flex min-w-0 items-center gap-1">
            {props.heading?.kind === "parent" ? (
              <CornerDownRightIcon aria-hidden className="size-3 shrink-0 text-muted-foreground" />
            ) : null}
            <div className="min-w-0 truncate font-medium text-foreground">{props.thread.title}</div>
          </div>
        </div>
        {props.thread.persistent ? (
          <div className="text-xs text-muted-foreground">
            <T>Persistent thread · protected from archive and deletion</T>
          </div>
        ) : null}
      </div>
      <div
        role="region"
        aria-label={gt`Thread metadata`}
        tabIndex={0}
        className="grid min-h-0 gap-1.5 overflow-y-auto overscroll-contain pl-0.5 text-xs text-muted-foreground"
      >
        {props.thread.source.tags?.length ? <HoverTags tags={props.thread.source.tags} /> : null}
        {projectDisplayName ? (
          <div className="flex min-w-0 items-center gap-2">
            <ProjectFavicon
              project={
                props.project ?? {
                  environmentId: props.thread.environmentId,
                  workspaceRoot: props.projectCwd ?? "",
                  title: props.projectTitle ?? "",
                  faviconPath: props.projectFaviconPath,
                  projectIcon: props.projectIcon ?? null,
                }
              }
              fallbackProjects={props.projectIconFallbacks ?? []}
              className="size-3 shrink-0"
            />
            <div className="min-w-0 truncate text-foreground/75">{projectDisplayName}</div>
          </div>
        ) : null}
        {props.environmentLabel ? (
          <div className="flex min-w-0 items-center gap-2">
            {props.thread.lineage.relationshipToParent !== "subagent" ||
            props.thread.lineage.independent === true ? (
              <ConnectedEnvironmentIcon
                environmentId={props.thread.environmentId}
                context="hover"
                color={props.environmentIconColor}
                className="size-3 shrink-0"
              />
            ) : null}
            <div className="min-w-0 truncate text-foreground/75">{props.environmentLabel}</div>
          </div>
        ) : null}
        {props.thread.branch ? (
          <div className="flex min-w-0 items-center gap-2">
            <GitBranchIcon className="size-3 shrink-0 stroke-muted-foreground" />
            <div className="min-w-0 text-foreground/75">
              <MiddleTruncate value={props.thread.branch} className="flex" />
            </div>
          </div>
        ) : null}
        {worktreePath ? (
          <div className="flex min-w-0 items-center gap-2">
            <FolderGit2Icon aria-hidden className="size-3 shrink-0 stroke-muted-foreground" />
            <MiddleTruncate value={formatWorktreePathForDisplay(worktreePath)} className="flex" />
          </div>
        ) : null}
        {props.branchMismatch ? (
          <div className="flex min-w-0 items-start gap-2 text-warning">
            <CircleAlertIcon aria-hidden className="mt-0.5 size-3 shrink-0 stroke-current" />
            <div className="min-w-0 flex-1 wrap-break-word leading-5">
              <T>You're currently checked out on another branch.</T>
            </div>
          </div>
        ) : null}
        {driverKind ? (
          <div className="flex min-w-0 items-center gap-2">
            <ProviderInstanceIcon
              driverKind={driverKind}
              displayName={
                props.providerEntry?.displayName ??
                props.thread.runtime?.providerName ??
                props.modelInstanceId
              }
              accentColor={props.providerEntry?.accentColor}
              acpRegistryAgentId={props.providerEntry?.acpRegistryAgentId}
              acpRegistryIconUrl={props.providerEntry?.acpRegistryIconUrl}
              showBadge={props.showInstanceBadge && props.providerEntry?.accentColor !== undefined}
              badgeContent="none"
              badgeClassName="h-2 min-w-2 px-0"
              iconClassName="size-3 shrink-0 opacity-60"
            />
            <div className="min-w-0 truncate text-foreground/75">
              {props.showInstanceBadge && props.providerEntry
                ? `${props.modelLabel} · ${props.providerEntry.displayName}`
                : props.modelLabel}
            </div>
          </div>
        ) : null}
        {previousProviderNames.length > 0 ? (
          <div className="flex min-w-0 items-center gap-2">
            <ArrowRightLeftIcon className="size-3 shrink-0 stroke-muted-foreground" />
            <div className="min-w-0 truncate text-foreground/75">
              <T>
                Handed off from <Var>{previousProviderNames.join(", ")}</Var>
              </T>
            </div>
          </div>
        ) : null}
        {props.terminalStatus || terminalLabels.length > 0 ? (
          <div className="flex min-w-0 items-start gap-2">
            <TerminalIcon
              aria-hidden
              className={cn("mt-0.5 size-3 shrink-0", props.terminalStatus?.colorClass)}
            />
            <div className="grid min-w-0 gap-1 text-foreground/75">
              {props.terminalStatus ? (
                <div>{terminalProcessLabel(props.terminalProcessCount, messages)}</div>
              ) : null}
              {terminalLabels.map((terminal) => (
                <div key={terminal.terminalId} className="wrap-anywhere">
                  {terminal.label}
                </div>
              ))}
            </div>
          </div>
        ) : null}
        {threadStatus ? (
          <div className={cn("flex min-w-0 items-center gap-2", threadStatus.colorClass)}>
            <span className="flex size-3.5 shrink-0 items-center justify-center" aria-hidden>
              {props.renderStatusGlyph ? (
                props.renderStatusGlyph({ ...threadStatus, pulse: false })
              ) : (
                <span className={cn("size-1.5 rounded-full", threadStatus.dotClass)} />
              )}
            </span>
            <div className="min-w-0 truncate">{statusLabel}</div>
          </div>
        ) : null}
        {actionPresentation ? (
          <div
            className={cn(
              "flex min-w-0 items-center gap-2",
              actionPresentation.state === "working"
                ? "text-info-foreground"
                : "text-warning-foreground",
            )}
          >
            <RotateCcwClockIcon aria-hidden className="size-3 shrink-0" />
            <div className="min-w-0 truncate">
              {actionPresentation.label}: {actionPresentation.summary}
            </div>
          </div>
        ) : null}
        {props.thread.runtime?.lastError ? (
          <div
            className={cn(
              "flex min-w-0 items-center gap-2",
              props.thread.runtime.lastErrorClass === "usage_limit"
                ? "text-warning"
                : "text-error-foreground",
            )}
          >
            <CircleAlertIcon className="size-3 shrink-0 stroke-current" />
            <div className="min-w-0 truncate">
              {props.thread.runtime.lastErrorClass === "usage_limit"
                ? gt`Usage limit reached`
                : gt`Error occurred`}
            </div>
          </div>
        ) : null}
        {props.openAsks}
      </div>
      {hasPullRequests ? (
        <div className="min-h-0 overflow-y-auto overscroll-contain border-t border-border/60 pt-2 pl-0.5 text-xs text-muted-foreground">
          <ThreadPullRequestsMiniList
            environmentId={props.thread.environmentId}
            projectId={props.thread.projectId}
            pullRequests={props.thread.pullRequests}
            onOpenPullRequest={props.onOpenPullRequest}
            plain
          />
        </div>
      ) : null}
      {props.showCleanup === false ? null : (
        <SidebarThreadCleanupHoverContent
          thread={props.thread}
          blockerTitle={props.cleanupBlockerTitle ?? null}
        />
      )}
    </div>
  );
}

export function SidebarThreadCleanupHoverContent(props: {
  thread: SidebarThreadSummary;
  blockerTitle: string | null;
  standalone?: boolean;
}) {
  const cleanup = props.thread.worktreeCleanup;
  if (cleanup == null || cleanup.status === "failed") return null;

  return (
    <div
      className={cn(
        !props.standalone && "-mx-(--floating-content-inset) -mb-(--floating-content-inset)",
        "shrink-0 border-t border-warning/25 bg-warning px-(--floating-content-inset) py-2 text-xs text-warning-foreground",
      )}
    >
      {cleanup.status === "deleting" ? (
        <>
          <div className="font-medium">
            <T>Deleting worktree</T>
          </div>
          <div className="mt-1 break-all font-mono text-3xs text-left [text-wrap-style:auto] opacity-80">
            {cleanup.worktreePath}
          </div>
        </>
      ) : (
        <>
          <div className="font-medium">
            <T>Waiting for cleanup</T>
          </div>
          <div className="mt-1 truncate">
            {cleanup.blockedByThreadId}
            {props.blockerTitle ? `: ${props.blockerTitle}` : ""}
          </div>
        </>
      )}
    </div>
  );
}
