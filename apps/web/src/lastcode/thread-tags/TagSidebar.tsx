import { T, useGT } from "gt-react";
import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  taggedThreadSearch,
  threadTagMessageSearchScope,
} from "@t3tools/client-runtime/thread-tag-search";
import { threadSearchMatchKey } from "@t3tools/client-runtime/state/thread-search";
import { THREAD_SEARCH_QUERY_MAX_LENGTH } from "@t3tools/contracts/threadSearch";
import type { EnvironmentId, MessageId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { type EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { XIcon } from "lucide-react";
import { openContextMenuFromKeyboard } from "../../contextMenuSource";
import { useEffect, useState } from "react";
import { useClientSettings } from "../../hooks/useSettings";
import { useProjects, useQuietThreadShells } from "../../state/entities";
import { useThreadSearch } from "../../state/queries";
import { useThreadActions } from "../../hooks/useThreadActions";
import { createArchivedThreadRestoreTarget } from "../../components/settings/archiveFamilyOrder";
import { loadArchivedThreadsForEnvironment } from "../../lib/archivedThreadsState";
import { stackedThreadToast, toastManager } from "../../components/ui/toast";
import { threadFamilies } from "../../state/threads";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useNowMinute } from "../../hooks/useNowMinute";
import { findForMessageMatch, openThreadFindOnQuery } from "../../components/chat/threadFindStore";
import { isElectron } from "../../env";
import { SidebarChromeHeader, SidebarChromeFooter } from "../../components/sidebar/SidebarChrome";
import {
  SidebarContent,
  SidebarGroup,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from "../../components/ui/sidebar";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Switch } from "../../components/ui/switch";
import { useTagEnvironmentIds, useTagFilterStore } from "./state";
import { tagResultRows, tagResultShells } from "./query";
import { TagThreadRow } from "./TagThreadRow";
import { showSidebarThreadTagMenu } from "./sidebarThreadTagMenu";
import { EmptyReadyAsks } from "../openDocket/sidebar/ReadyAsksButton";
import { matchesReadyAsks, useReadyMatches } from "../openDocket/sidebar/readyAsks";

export function useActiveTagFilter() {
  const enabled = useClientSettings((settings) => settings.lastcodeThreadTagsSidebarEnabled);
  const tag = useTagFilterStore((state) => state.tag);
  return enabled ? tag : null;
}

export function TagSidebarResults({ tag }: { readonly tag: string }) {
  const gt = useGT();
  const archived = useTagFilterStore((state) => state.archived);
  const select = useTagFilterStore((state) => state.select);
  const setArchived = useTagFilterStore((state) => state.setArchived);
  const environmentIds = useTagEnvironmentIds();
  const readyMatches = useReadyMatches();
  const [query, setQuery] = useState("");
  const key = JSON.stringify({
    environmentIds,
    tag,
    archived,
    ...(readyMatches !== null && !archived ? { includeHidden: true } : {}),
  });
  const scopeKey = JSON.stringify({ key, query, ready: readyMatches !== null });
  const [pagination, setPagination] = useState({ scopeKey, cursor: 0 });
  const requestedCursor = pagination.scopeKey === scopeKey ? pagination.cursor : 0;
  if (pagination.scopeKey !== scopeKey) setPagination({ scopeKey, cursor: 0 });
  const setCursor = (cursor: number) => setPagination({ scopeKey, cursor });
  const projects = useProjects();
  const { unarchiveThread } = useThreadActions();
  const [restoring, setRestoring] = useState(false);
  const { isMobile, setOpenMobile } = useSidebar();
  const result = useAtomValue(tagResultRows(key));
  const candidates =
    readyMatches === null
      ? result.threads
      : result.threads.filter((thread) => !archived && matchesReadyAsks(readyMatches, thread));
  const messageQuery = query.trim().slice(0, THREAD_SEARCH_QUERY_MAX_LENGTH).trim();
  const search = useThreadSearch(environmentIds, query, threadTagMessageSearchScope(candidates));
  const incomplete = result.failed || search.partialFailure;
  const messageMatches = new Map(
    (search.query === messageQuery ? search.matches : []).map((match) => [
      threadSearchMatchKey(match),
      match,
    ]),
  );
  const threads = taggedThreadSearch(candidates, query, messageMatches, Date.parse(useNowMinute()));
  const cursor = Math.min(
    requestedCursor,
    Math.max(0, Math.floor((threads.length - 1) / 100) * 100),
  );
  const page = threads.slice(cursor, cursor + 100);
  const titles = new Map(
    useQuietThreadShells().map((thread) => [
      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
      thread.title,
    ]),
  );
  const prepareNavigation = (ref: ScopedThreadRef, messageId: MessageId | null | undefined) => {
    const match = messageId ? messageMatches.get(threadSearchMatchKey(ref)) : undefined;
    if (match?.messageId)
      openThreadFindOnQuery(scopedThreadKey(ref), findForMessageMatch(match, search.query));
    if (isMobile) setOpenMobile(false);
  };
  const restore = async (thread: EnvironmentThreadShell) => {
    if (restoring) return;
    const { environmentId, id } = thread;
    setRestoring(true);
    const action = await settlePromise(async () => {
      const snapshots = await loadArchivedThreadsForEnvironment(environmentId);
      const current = snapshots.find((item) => item.id === id);
      if (!current) return;
      const restoreTarget = createArchivedThreadRestoreTarget([
        { environmentId, snapshot: { threads: snapshots.map((item) => item.source) } },
      ])({ ...current.source, environmentId });
      const result = await unarchiveThread(scopeThreadRef(environmentId, restoreTarget));
      if (result._tag === "Failure") {
        if (!isAtomCommandInterrupted(result)) throw squashAtomCommandFailure(result);
        return;
      }
      const filter = useTagFilterStore.getState();
      if (filter.tag === tag && filter.archived) filter.setArchived(false);
    }).finally(() => setRestoring(false));
    if (action._tag === "Failure") {
      const error = squashAtomCommandFailure(action);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Failed to unarchive thread`,
          description: error instanceof Error ? error.message : gt`An error occurred.`,
        }),
      );
    }
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- retain authoritative query rows in the existing family registry while the tag view is mounted
  useEffect(() => {
    const target = JSON.parse(key) as { environmentIds: EnvironmentId[]; archived: boolean };
    if (target.archived) return;
    const releases = target.environmentIds.map((environmentId) =>
      threadFamilies.mountRows(
        appAtomRegistry,
        environmentId,
        `tags:${key}`,
        tagResultShells(JSON.stringify({ queryKey: key, environmentId })),
      ),
    );
    return () => {
      for (const release of releases) release();
    };
  }, [key]);
  return (
    <>
      <SidebarChromeHeader isElectron={isElectron} />
      <SidebarContent
        fixedHeader={
          <SidebarGroup className="z-[1]">
            <Input
              type="search"
              size="compact"
              aria-label={gt`Search tagged threads`}
              placeholder={gt`Search threads…`}
              value={query}
              onValueChange={setQuery}
            />
            <div className="flex min-w-0 items-center gap-1">
              <span className="min-w-0 flex-1 truncate font-mono text-xs">#{tag}</span>
              <span className="shrink-0 text-xs text-muted-foreground">
                <T>and nested tags</T>
              </span>
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={gt`Clear tag filter`}
                onClick={() => select(null)}
              >
                <XIcon className="size-3.5" />
              </Button>
            </div>
            <label className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
              <T>Archived only</T>
              <Switch size="sm" checked={archived} onCheckedChange={setArchived} />
            </label>
          </SidebarGroup>
        }
      >
        <SidebarGroup>
          {result.loading || search.isPending ? (
            <p className="px-2 py-2 text-xs text-muted-foreground" role="status">
              <T>Finding threads…</T>
            </p>
          ) : null}
          {incomplete ? (
            <p className="px-2 py-2 text-xs text-destructive" role="alert">
              <T>Could not search every connection. Results may be incomplete.</T>
            </p>
          ) : search.failed ? (
            <p className="px-2 py-2 text-xs text-destructive" role="alert">
              {gt`Couldn't search thread messages`}
            </p>
          ) : null}
          {readyMatches !== null && threads.length === 0 ? (
            <EmptyReadyAsks
              tagged
              {...(candidates.length > 0 && query.trim()
                ? { emptyLabel: gt`No matching threads.` }
                : {})}
              incomplete={result.loading || search.isPending || incomplete || search.failed}
            />
          ) : null}
          {readyMatches === null &&
          !result.loading &&
          !search.isPending &&
          !incomplete &&
          !search.failed &&
          threads.length === 0 ? (
            <p className="px-2 py-2 text-xs text-muted-foreground">
              {query.trim()
                ? gt`No matching threads.`
                : archived
                  ? gt`No archived threads with this tag`
                  : gt`No threads with this tag`}
            </p>
          ) : null}
          <SidebarMenu>
            {page.map(({ thread, messageId }) => {
              const environmentId = thread.environmentId;
              const project = projects.find(
                (project) =>
                  project.environmentId === environmentId && project.id === thread.projectId,
              );
              const label = (
                <TagThreadRow
                  thread={thread}
                  projectTitle={project?.title ?? gt`Unknown project`}
                  parentTitles={titles}
                />
              );
              return (
                <SidebarMenuItem
                  key={`${environmentId}/${thread.id}`}
                  onContextMenu={(event) => void showSidebarThreadTagMenu(event, thread)}
                  onKeyDown={openContextMenuFromKeyboard}
                >
                  {archived ? (
                    <SidebarMenuButton
                      size="lg"
                      disabled={restoring}
                      aria-label={gt`Unarchive ${{ title: thread.title }}`}
                      onClick={() => void restore(thread)}
                    >
                      {label}
                      <span className="shrink-0 text-xs text-muted-foreground">
                        {gt`Unarchive`}
                      </span>
                    </SidebarMenuButton>
                  ) : (
                    <SidebarMenuButton
                      size="lg"
                      render={
                        <Link
                          to="/$environmentId/$threadId"
                          params={scopeThreadRef(environmentId, thread.id)}
                          onClick={() =>
                            prepareNavigation(scopeThreadRef(environmentId, thread.id), messageId)
                          }
                        />
                      }
                    >
                      {label}
                    </SidebarMenuButton>
                  )}
                </SidebarMenuItem>
              );
            })}
          </SidebarMenu>
          <div className="flex gap-1 px-2 py-2">
            {cursor > 0 ? (
              <Button
                size="xs"
                variant="ghost"
                onClick={() => setCursor(Math.max(0, cursor - 100))}
              >
                <T>Previous</T>
              </Button>
            ) : null}
            {threads.length > cursor + 100 ? (
              <Button size="xs" variant="ghost" onClick={() => setCursor(cursor + 100)}>
                <T>Next</T>
              </Button>
            ) : null}
          </div>
          {archived ? (
            <Link className="px-2 text-xs text-muted-foreground underline" to="/settings/archived">
              <T>Manage archived threads</T>
            </Link>
          ) : null}
        </SidebarGroup>
      </SidebarContent>
      <SidebarChromeFooter isElectron={isElectron} />
    </>
  );
}
