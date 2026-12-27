import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { useAtomValue } from "@effect/atom-react";
import { useMessages, msg } from "gt-react";
import {
  type CheckpointDiffTarget,
  type ComposerPathSearchTarget,
  buildCheckpointDiffTargets,
} from "@t3tools/client-runtime/state/threads";
import {
  createThreadSearchResultsAtomFamily,
  makeThreadSearchKey,
  THREAD_SEARCH_SETTLE_MS,
  visibleThreadSearch,
  type EnvironmentThreadSearchMatch,
  type SettledThreadSearch,
  type ThreadSearchResultsState,
  type ThreadSearchScope,
  type EnvironmentThreadMentionCandidate,
} from "@t3tools/client-runtime/state/thread-search";
import {
  trimAsciiWhitespace,
  type EnvironmentId,
  type ThreadId,
  type TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { VcsListRefsResult, VcsRef } from "@t3tools/contracts/git";
import type { OrchestrationV2GetTurnItemResult } from "@t3tools/contracts/orchestrationV2";
import {
  ProjectSearchContentsError,
  PROJECT_SEARCH_CONTENTS_QUERY_MAX_LENGTH,
  type ProjectContentMatch,
  type ProjectEntry,
  type ProjectEntryKind,
  type ProjectSearchContentsResult,
  type ProjectSearchEntriesResult,
} from "@t3tools/contracts/project";
import { messageSearchTokens } from "@t3tools/shared/paletteSearch";
import { normalizeThreadSearchQuery } from "@t3tools/shared/String";
import { mergeBranchRefPages, type VcsRefTarget } from "@t3tools/client-runtime/state/vcs";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { useEffect, useState } from "react";
import type { MessageResolver } from "../i18n/messages";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useFilesystemReadAccess } from "./filesystem";
import { orchestrationEnvironment } from "./orchestration";
import { olderSettledThreads, threadFamilies } from "./threads";
import { isPaginatedBranchesNextPagePending } from "./paginatedBranches";
import { projectContentSearch, projectEnvironment } from "./projects";
import { useEnvironmentQuery, type EnvironmentQueryView } from "./query";
import { vcsEnvironment } from "./vcs";

const PROJECT_PATH_SEARCH_DEBOUNCE_MS = 120;
const COMPOSER_PATH_SEARCH_LIMIT = 80;
const PROJECT_CONTENT_SEARCH_DEBOUNCE_MS = 120;
const PROJECT_CONTENT_SEARCH_LIMIT = 500;
const PROJECT_CONTENT_SEARCH_SCAN_RETRY_MS = 30_000;
const isProjectSearchContentsError = Schema.is(ProjectSearchContentsError);
const THREAD_SEARCH_DEBOUNCE_MS = 120;
const THREAD_SEARCH_MULTI_ENV_DEBOUNCE_MS = 180;
const VCS_REF_LIST_LIMIT = 100;
const EMPTY_REFS: ReadonlyArray<VcsRef> = [];
const EMPTY_PROJECT_ENTRIES: ReadonlyArray<ProjectEntry> = [];
const EMPTY_CONTENT_MATCHES: ReadonlyArray<ProjectContentMatch> = [];
const INITIAL_BRANCH_CURSORS = [undefined] as const;
const EMPTY_THREAD_SEARCH_MATCHES: ReadonlyArray<EnvironmentThreadSearchMatch> = Object.freeze([]);
const EMPTY_THREAD_SEARCH_ATOM = Atom.make<ThreadSearchResultsState>({
  matches: EMPTY_THREAD_SEARCH_MATCHES,
  isLoading: false,
  failed: false,
  rows: [],
}).pipe(Atom.withLabel("web:thread-search:empty"));

const olderSettledBeforeAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => get(olderSettledThreads.olderSettledAtom(environmentId))?.before ?? null).pipe(
    Atom.withLabel(`web:older-settled-before:${environmentId}`),
  ),
);
// Whether any of these environments leaves older settled threads out, so short queries matter.
const anyOlderSettledAtom = Atom.family((environmentIdsKey: string) =>
  Atom.make((get) =>
    (JSON.parse(environmentIdsKey) as ReadonlyArray<EnvironmentId>).some(
      (environmentId) => get(olderSettledBeforeAtom(environmentId)) !== null,
    ),
  ).pipe(Atom.withLabel(`web:any-older-settled:${environmentIdsKey}`)),
);
const threadSearch = createThreadSearchResultsAtomFamily({
  getSearchAtom: (environmentId, input) =>
    input.mode === "thread-mention"
      ? orchestrationEnvironment.threadMentionSearch({ environmentId, input })
      : input.olderSettledBefore === undefined
        ? orchestrationEnvironment.threadSearch({ environmentId, input })
        : olderSettledThreads.searchAtom(environmentId, input),
  olderSettledBefore: olderSettledBeforeAtom,
  labelPrefix: "web:thread-search",
});

export function useDebouncedValue<A>(value: A, delayMs: number): A {
  const [debounced, setDebounced] = useState(value);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- debounce timer that publishes the value after delayMs
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebounced(value);
    }, delayMs);
    return () => {
      window.clearTimeout(timer);
    };
  }, [delayMs, value]);

  return debounced;
}

interface ThreadSearchView {
  readonly matches: ReadonlyArray<EnvironmentThreadSearchMatch>;
  readonly query: string;
  readonly isPending: boolean;
  /** False until the final response (or settle window) has rendered once, so all timely environments rank fairly. */
  readonly isSettled: boolean;
  /** No environment could run the search for the current query, so an empty result is not "no matches". */
  readonly failed: boolean;
  readonly partialFailure?: boolean;
  readonly mentionCandidates?: ReadonlyArray<EnvironmentThreadMentionCandidate>;
  readonly mentionFailures?: ReadonlyArray<EnvironmentId>;
  readonly mentionResolvedEnvironments?: ReadonlyArray<EnvironmentId>;
  readonly mentionsTruncated?: boolean;
}

function threadSearchAnswer(query: string | null, result: ThreadSearchResultsState) {
  if (query === null) return { ready: null, failed: false };
  // What fast environments returned shows without waiting for a slow one;
  // callers keep shown rows in place with `nextShownOrder`.
  const hasAnswer =
    !result.isLoading ||
    result.matches.length > 0 ||
    result.rows.length > 0 ||
    (result.mentionCandidates?.length ?? 0) > 0;
  return {
    ready: hasAnswer ? { query, matches: result.matches } : null,
    failed: !result.isLoading && result.failed,
  };
}

function threadMentionViewFields(result: ThreadSearchResultsState) {
  return {
    mentionCandidates: result.mentionCandidates ?? [],
    mentionFailures: result.mentionFailures ?? [],
    mentionResolvedEnvironments: result.mentionResolvedEnvironments ?? [],
    mentionsTruncated: result.mentionsTruncated ?? false,
  };
}

/** How one kind of thread search decides what to send and what its view carries. */
interface ThreadSearchMode {
  readonly canSearch: (
    query: string,
    scope: ThreadSearchScope,
    anyOlderSettled: boolean,
  ) => boolean;
  /** Whether shown results bring older settled rows the thread list must mount. */
  readonly mountsRows: boolean;
  readonly viewFields: (result: ThreadSearchResultsState) => Partial<ThreadSearchView>;
}

const THREAD_MESSAGE_SEARCH: ThreadSearchMode = {
  // Messages need a word of three or more letters; older settled titles match from two.
  canSearch: (query, scope, anyOlderSettled) =>
    (scope.titlesOnly !== true && messageSearchTokens(query).long.length > 0) ||
    (anyOlderSettled && query.length >= 2),
  mountsRows: true,
  viewFields: () => ({}),
};

const THREAD_MENTION_SEARCH: ThreadSearchMode = {
  canSearch: (query, scope) => query.length >= 2 || scope.threadIds !== undefined,
  mountsRows: false,
  viewFields: threadMentionViewFields,
};

function threadSearchModeOf({ mode }: ThreadSearchScope): ThreadSearchMode {
  return mode === "thread-mention" ? THREAD_MENTION_SEARCH : THREAD_MESSAGE_SEARCH;
}

function useVisibleThreadSearch(
  query: string | null,
  ready: SettledThreadSearch | null,
): SettledThreadSearch {
  // Kept from earlier renders: React's pattern for information from previous renders.
  const [previous, setPrevious] = useState<SettledThreadSearch | null>(null);
  if (ready !== null && previous?.matches !== ready.matches) setPrevious(ready);
  return query === null
    ? { query: "", matches: EMPTY_THREAD_SEARCH_MATCHES }
    : visibleThreadSearch(query, ready, previous);
}

/** Keeps the shown results' rows mounted until newer results replace them. */
function useThreadSearchRows(
  query: string,
  mountsRows: boolean,
  hasCurrentRows: boolean,
  searchKeyOf: (query: string) => string,
) {
  const shownKey = !mountsRows || query === "" ? null : searchKeyOf(query);
  const [mountedKey, setMountedKey] = useState<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mounts the shown search results' rows into the thread family registry until newer results replace them
  useEffect(() => {
    if (shownKey === null) return;
    const environments = (JSON.parse(shownKey) as [ReadonlyArray<EnvironmentId>])[0];
    const releases = environments.map((environmentId) =>
      threadFamilies.mountRows(
        appAtomRegistry,
        environmentId,
        `search:${shownKey}`,
        threadSearch.rows(shownKey, environmentId),
      ),
    );
    // oxlint-disable-next-line react/set-state-in-effect -- Records that the rows reached the registry, which the effect just did.
    setMountedKey(shownKey);
    return () => {
      for (const release of releases) release();
    };
  }, [shownKey]);
  // Current rows make their query visible. Wait until that query's rows reach the registry.
  const isMountingRows = hasCurrentRows && shownKey !== null && mountedKey !== shownKey;
  return { shownKey, isMountingRows };
}

function useThreadSearchSettlement(
  shownKey: string | null,
  searchKey: string | null,
  isLoading: boolean,
): boolean {
  const [settledKey, setSettledKey] = useState<string | null>(null);
  const isSettled = shownKey !== null && settledKey === shownKey;
  if (settledKey !== null && !isSettled) {
    setSettledKey(null);
  }
  const keyToSettle = !isSettled && shownKey === searchKey ? shownKey : null;
  // Lock lags by one macrotask after loading ends (so the final environment and
  // any mounted older-settled rows rank unlocked first) or after the settle window.
  const settleDelayMs = isLoading ? THREAD_SEARCH_SETTLE_MS : 0;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- locks multi-environment result order after the final response renders or the settle window expires
  useEffect(() => {
    if (keyToSettle === null) return;
    const timer = window.setTimeout(() => {
      setSettledKey(keyToSettle);
    }, settleDelayMs);
    return () => {
      window.clearTimeout(timer);
    };
  }, [keyToSettle, settleDelayMs]);
  return isSettled;
}

function scopedThreadSearchEnvironments(
  environmentIds: ReadonlyArray<EnvironmentId>,
  { projectIdsByEnvironment }: ThreadSearchScope,
): ReadonlyArray<EnvironmentId> {
  if (projectIdsByEnvironment === undefined) return environmentIds;
  return environmentIds.filter(
    (environmentId) => (projectIdsByEnvironment[environmentId]?.length ?? 0) > 0,
  );
}

function useThreadSearchQuery(
  environmentIds: ReadonlyArray<EnvironmentId>,
  query: string,
  scope: ThreadSearchScope,
  mode: ThreadSearchMode,
) {
  // A pasted wall of text searches by its start rather than failing the request.
  const normalizedQuery = normalizeThreadSearchQuery(query);
  const scopedEnvironmentIds = scopedThreadSearchEnvironments(environmentIds, scope);
  const debouncedQuery = useDebouncedValue(
    normalizedQuery,
    scopedEnvironmentIds.length > 1
      ? THREAD_SEARCH_MULTI_ENV_DEBOUNCE_MS
      : THREAD_SEARCH_DEBOUNCE_MS,
  );
  const anyOlderSettled = useAtomValue(anyOlderSettledAtom(JSON.stringify(scopedEnvironmentIds)));
  const searchableQuery =
    scopedEnvironmentIds.length > 0 && mode.canSearch(normalizedQuery, scope, anyOlderSettled)
      ? normalizedQuery
      : null;
  const isDebouncing = normalizedQuery !== debouncedQuery;
  return { searchableQuery, requestQuery: isDebouncing ? null : searchableQuery, isDebouncing };
}

/**
 * Server matches for a thread search: message hits, and on environments that leave older settled
 * threads out of the shell, the rows of the best older matches, mounted into the thread list while
 * they show so the caller's own ranking finds them.
 */
export function useThreadSearch(
  environmentIds: ReadonlyArray<EnvironmentId>,
  query: string,
  scope: ThreadSearchScope = {},
): ThreadSearchView {
  const mode = threadSearchModeOf(scope);
  const { searchableQuery, requestQuery, isDebouncing } = useThreadSearchQuery(
    environmentIds,
    query,
    scope,
    mode,
  );
  const searchKeyOf = (searchQuery: string) =>
    makeThreadSearchKey(environmentIds, searchQuery, scope);
  const searchKey = requestQuery === null ? null : searchKeyOf(requestQuery);
  const result = useAtomValue(
    searchKey === null ? EMPTY_THREAD_SEARCH_ATOM : threadSearch.results(searchKey),
  );
  const { ready, failed } = threadSearchAnswer(requestQuery, result);
  const visible = useVisibleThreadSearch(searchableQuery, ready);
  const { shownKey, isMountingRows } = useThreadSearchRows(
    visible.query,
    mode.mountsRows,
    result.rows.length > 0,
    searchKeyOf,
  );
  const isPending =
    searchableQuery !== null && (isDebouncing || result.isLoading || isMountingRows);
  const isSettled = useThreadSearchSettlement(shownKey, searchKey, result.isLoading);
  return {
    matches: visible.matches,
    query: visible.query,
    isPending,
    isSettled,
    failed,
    ...(!isPending && result.partialFailure ? { partialFailure: true } : {}),
    ...mode.viewFields(result),
  };
}

function branchSearchKeys({ environmentId, cwd, query }: VcsRefTarget) {
  if (environmentId === null || cwd === null) {
    return { targetKey: null, sourceKey: null };
  }
  return {
    targetKey: JSON.stringify([environmentId, cwd, trimAsciiWhitespace(query ?? "")]),
    sourceKey: JSON.stringify([environmentId, cwd]),
  };
}

function vcsRefPageAtom(targetKey: string, cursor: number | undefined) {
  const [environmentId, cwd, query] = JSON.parse(targetKey) as [EnvironmentId, string, string];
  return vcsEnvironment.listRefs({
    environmentId,
    input: {
      cwd,
      ...(query.length > 0 ? { query } : {}),
      ...(cursor === undefined ? {} : { cursor }),
      limit: VCS_REF_LIST_LIMIT,
    },
  });
}

/** Share the picker's first unfiltered page, including a request already in flight. */
export function readInitialBranchRefs(environmentId: EnvironmentId, cwd: string) {
  const page = vcsRefPageAtom(JSON.stringify([environmentId, cwd, ""]), undefined);
  return Effect.runPromise(
    AtomRegistry.getResult(appAtomRegistry, page).pipe(
      Effect.map((result) => result.refs),
      Effect.timeout("5 seconds"),
      Effect.orElseSucceed(() => []),
    ),
  );
}

type VcsRefPageResult = Atom.Type<ReturnType<typeof vcsRefPageAtom>>;

const EMPTY_VCS_REF_PAGES_ATOM = Atom.make<ReadonlyArray<VcsRefPageResult>>([]).pipe(
  Atom.withLabel("web:vcs-ref-pages:empty"),
);

const vcsRefPagesAtom = Atom.family((pagesKey: string) => {
  const [targetKey, cursors] = JSON.parse(pagesKey) as [string, Array<number | null>];
  const pageAtoms = cursors.map((cursor) => vcsRefPageAtom(targetKey, cursor ?? undefined));
  return Atom.make((get) => pageAtoms.map((atom) => get(atom))).pipe(
    Atom.withLabel(`web:vcs-ref-pages:${pagesKey}`),
  );
});

function mergeVcsRefPageResults(
  results: ReadonlyArray<VcsRefPageResult>,
): VcsListRefsResult | null {
  const pages = results.flatMap((result) => {
    const page = AsyncResult.getOrElse(result, () => null);
    return page === null ? [] : [page];
  });
  const first = pages[0];
  const last = pages.at(-1);
  if (first === undefined || last === undefined) return null;
  return {
    refs: mergeBranchRefPages(pages),
    isRepo: first.isRepo,
    hasPrimaryRemote: first.hasPrimaryRemote,
    nextCursor: last.nextCursor,
    totalCount: Math.max(...pages.map((page) => page.totalCount)),
  };
}

function summarizeVcsRefPages(results: ReadonlyArray<VcsRefPageResult>) {
  const data = mergeVcsRefPageResults(results);
  const failed = results.find(AsyncResult.isFailure);
  const isPending = results.some((result) => result.waiting);
  return {
    data,
    failed,
    isPending,
    isLoadingFirstPage: data === null && isPending && failed === undefined,
    isFetchingNextPage: isPaginatedBranchesNextPagePending(results),
  };
}

function formatBranchSearchError(cause: Cause.Cause<unknown>, resolve: MessageResolver): string {
  const error = Cause.squash(cause);
  const detail = error instanceof Error ? errorDisplayMessage(error, resolve) : null;
  return detail ?? resolve(msg("Failed to load refs."));
}

interface VcsRefPagination {
  readonly targetKey: string | null;
  readonly cursors: ReadonlyArray<number | undefined>;
}

function vcsRefCursorsForTarget(pagination: VcsRefPagination, targetKey: string | null) {
  return pagination.targetKey === targetKey ? pagination.cursors : INITIAL_BRANCH_CURSORS;
}

function useVcsRefPagination(targetKey: string | null) {
  const [pagination, setPagination] = useState<VcsRefPagination>({
    targetKey: null,
    cursors: INITIAL_BRANCH_CURSORS,
  });
  const refresh = () => {
    setPagination({ targetKey, cursors: INITIAL_BRANCH_CURSORS });
    if (targetKey !== null) {
      appAtomRegistry.refresh(vcsRefPageAtom(targetKey, undefined));
    }
  };
  const appendCursor = (nextCursor: number | null) => {
    if (targetKey === null || nextCursor === null) return;
    setPagination((current) => {
      const cursors = vcsRefCursorsForTarget(current, targetKey);
      return {
        targetKey,
        cursors: cursors.includes(nextCursor) ? cursors : [...cursors, nextCursor],
      };
    });
  };
  return { cursors: vcsRefCursorsForTarget(pagination, targetKey), refresh, appendCursor };
}

function retainedSearchAnswer<T extends { readonly sourceKey: string }>(
  answer: T | null,
  sourceKey: string | null,
  awaitingAnswer: boolean,
): T | null {
  return awaitingAnswer && answer?.sourceKey === sourceKey ? answer : null;
}

function useVisibleBranchSearchResult(
  sourceKey: string | null,
  results: ReadonlyArray<VcsRefPageResult>,
  data: VcsListRefsResult | null,
  isLoadingFirstPage: boolean,
): VcsListRefsResult | null {
  const [settled, setSettled] = useState<{
    readonly sourceKey: string;
    readonly results: ReadonlyArray<VcsRefPageResult>;
    readonly data: VcsListRefsResult;
  } | null>(null);
  const hasNewAnswer = data !== null && settled?.results !== results;
  if (sourceKey !== null && hasNewAnswer) {
    setSettled({ sourceKey, results, data });
  }
  // A new search keeps showing the last refs from the same checkout until its first page arrives.
  return retainedSearchAnswer(settled, sourceKey, isLoadingFirstPage)?.data ?? data;
}

export function usePaginatedBranches(target: VcsRefTarget, providedResolve?: MessageResolver) {
  const messages = useMessages();
  const resolve = providedResolve ?? messages;
  const { targetKey, sourceKey } = branchSearchKeys(target);
  const { cursors, refresh, appendCursor } = useVcsRefPagination(targetKey);
  const pagesKey = targetKey === null ? null : JSON.stringify([targetKey, cursors]);
  const results = useAtomValue(
    pagesKey === null ? EMPTY_VCS_REF_PAGES_ATOM : vcsRefPagesAtom(pagesKey),
  );
  const { data, failed, isPending, isLoadingFirstPage, isFetchingNextPage } =
    summarizeVcsRefPages(results);
  const shownData = useVisibleBranchSearchResult(sourceKey, results, data, isLoadingFirstPage);
  const nextCursor = data?.nextCursor ?? null;

  return {
    data: shownData,
    refs: shownData?.refs ?? EMPTY_REFS,
    error: failed === undefined ? null : formatBranchSearchError(failed.cause, resolve),
    isPending,
    isLoadingFirstPage,
    isFetchingNextPage,
    refresh,
    loadNext: () => appendCursor(nextCursor),
  };
}

type ProjectPathSearchTarget = ComposerPathSearchTarget & {
  readonly kind?: ProjectEntryKind | undefined;
  readonly imageOnly?: boolean | undefined;
};

function hasProjectSearchLocation(
  target: Pick<ComposerPathSearchTarget, "environmentId" | "cwd">,
): target is { readonly environmentId: EnvironmentId; readonly cwd: string } {
  return target.environmentId !== null && target.cwd !== null;
}

function areProjectPathSearchTargetsEqual(
  left: ProjectPathSearchTarget,
  right: ProjectPathSearchTarget,
): boolean {
  return (
    left.environmentId === right.environmentId &&
    left.cwd === right.cwd &&
    left.query === right.query &&
    left.kind === right.kind &&
    left.imageOnly === right.imageOnly
  );
}

function useDebouncedProjectPathTarget(target: ProjectPathSearchTarget) {
  const normalizedTarget = {
    environmentId: target.environmentId,
    cwd: target.cwd,
    query: target.query == null ? null : target.query.trim(),
    kind: target.kind,
    imageOnly: target.imageOnly,
  };
  const debouncedTarget = useDebouncedValue(normalizedTarget, PROJECT_PATH_SEARCH_DEBOUNCE_MS);
  return {
    debouncedTarget,
    isDebouncing: !areProjectPathSearchTargetsEqual(normalizedTarget, debouncedTarget),
  };
}

function projectPathSearchRequest(
  target: ProjectPathSearchTarget,
  limit: number,
  allowEmptyQuery: boolean,
) {
  const { query, kind, imageOnly } = target;
  if (!hasProjectSearchLocation(target) || query === null) return null;
  if (!allowEmptyQuery && query.length === 0) return null;

  const { environmentId, cwd } = target;
  const filters = {
    ...(kind ? { kind } : {}),
    ...(imageOnly ? { imageOnly: true } : {}),
  };
  return {
    target: {
      environmentId,
      input: { cwd, query: query.slice(0, 256).replace(/[\uD800-\uDBFF]$/, ""), limit, ...filters },
    },
    sourceKey: JSON.stringify([environmentId, cwd, filters]),
  };
}

function resolveFileSearchError(
  hasTarget: boolean,
  fileAccess: ReturnType<typeof useFilesystemReadAccess>,
  resolve: MessageResolver,
  getSearchError: () => string | null,
): string | null {
  if (!hasTarget || fileAccess.isPending) return null;
  if (!fileAccess.canReadFiles) {
    return fileAccess.error ?? resolve(msg("This connection cannot search host files."));
  }
  return getSearchError();
}

/** File access for a search that has a target to search, and the error the search shows. */
function useFileSearchAccess(
  environmentId: EnvironmentId | null,
  hasTarget: boolean,
  resolve: MessageResolver,
) {
  const fileAccess = useFilesystemReadAccess(environmentId, resolve);
  return {
    canReadFiles: hasTarget && fileAccess.canReadFiles,
    isCheckingAccess: hasTarget && fileAccess.isPending,
    resolveError: (getSearchError: () => string | null) =>
      resolveFileSearchError(hasTarget, fileAccess, resolve, getSearchError),
  };
}

function useRetainedFileSearchAnswer<Data, Target = undefined>(
  sourceKey: string | null,
  { data, error, isPending }: Pick<EnvironmentQueryView<Data>, "data" | "error" | "isPending">,
  target?: Target,
) {
  const [settled, setSettled] = useState<{
    readonly sourceKey: string;
    readonly data: Data;
    readonly target: Target | undefined;
  } | null>(null);
  if (data !== null) {
    if (sourceKey !== null && settled?.data !== data) {
      setSettled({ sourceKey, data, target });
    }
    return null;
  }
  const awaitingAnswer = isPending && !error;
  return retainedSearchAnswer(settled, sourceKey, awaitingAnswer);
}

function useVisiblePathSearchAnswer(
  sourceKey: string | null,
  result: EnvironmentQueryView<ProjectSearchEntriesResult>,
  debouncedTarget: ReturnType<typeof useDebouncedProjectPathTarget>["debouncedTarget"],
) {
  const kept = useRetainedFileSearchAnswer(sourceKey, result, debouncedTarget);
  const shownData = kept?.data ?? result.data;
  // Kept entries answer the earlier query, so stale picks stay rejectable by their target.
  const searchedTarget = kept?.target ?? debouncedTarget;
  return {
    entries: shownData?.entries ?? EMPTY_PROJECT_ENTRIES,
    searchedTarget,
    searchedQuery: searchedTarget.query ?? "",
    truncated: shownData?.truncated ?? false,
  };
}

export function useProjectPathSearch(
  target: ProjectPathSearchTarget,
  limit: number,
  options?: { readonly allowEmptyQuery?: boolean },
  providedResolve?: MessageResolver,
) {
  const messages = useMessages();
  const resolve = providedResolve ?? messages;
  const allowEmptyQuery = options?.allowEmptyQuery === true;
  const { debouncedTarget, isDebouncing } = useDebouncedProjectPathTarget(target);
  const request = projectPathSearchRequest(debouncedTarget, limit, allowEmptyQuery);
  const hasTarget = request !== null;
  const access = useFileSearchAccess(debouncedTarget.environmentId, hasTarget, resolve);
  const result = useEnvironmentQuery(
    access.canReadFiles && request !== null
      ? projectEnvironment.searchEntries(request.target)
      : null,
    resolve,
  );
  const { entries, searchedTarget, searchedQuery, truncated } = useVisiblePathSearchAnswer(
    request?.sourceKey ?? null,
    result,
    debouncedTarget,
  );

  return {
    entries,
    error: access.resolveError(() => result.error),
    isPending: isDebouncing || access.isCheckingAccess || (hasTarget && result.isPending),
    searchedTarget,
    searchedQuery,
    truncated,
    refresh: result.refresh,
  };
}

export function useComposerPathSearch(
  target: ComposerPathSearchTarget,
  providedResolve?: MessageResolver,
) {
  const messages = useMessages();
  const resolve = providedResolve ?? messages;
  return useProjectPathSearch(
    target,
    COMPOSER_PATH_SEARCH_LIMIT,
    { allowEmptyQuery: true },
    resolve,
  );
}

interface ProjectContentSearchTarget {
  readonly environmentId: EnvironmentId | null;
  readonly cwd: string | null;
  readonly query: string;
  readonly caseSensitive: boolean;
  readonly wholeWord: boolean;
  readonly useRegex: boolean;
}

function checkProjectContentQuery(query: string) {
  // Preserve query whitespace; trim only to detect blank input.
  const hasQuery = query.trim().length > 0;
  const queryTooLong = query.length > PROJECT_SEARCH_CONTENTS_QUERY_MAX_LENGTH;
  return { hasQuery, queryTooLong, isSearchable: hasQuery && !queryTooLong };
}

function projectContentSearchRequest(
  target: ProjectContentSearchTarget,
  query: string,
  enabled: boolean,
) {
  const { caseSensitive, wholeWord, useRegex } = target;
  const options = { caseSensitive, wholeWord, useRegex };
  // Retained results must come from the same folder and use the same matching options.
  const sourceKey = JSON.stringify([target.environmentId, target.cwd, options]);
  const atom =
    enabled && hasProjectSearchLocation(target) && checkProjectContentQuery(query).isSearchable
      ? projectContentSearch({
          environmentId: target.environmentId,
          input: { cwd: target.cwd, query, limit: PROJECT_CONTENT_SEARCH_LIMIT, ...options },
        })
      : null;
  return { atom, sourceKey };
}

function useVisibleContentSearchAnswer(
  sourceKey: string,
  result: EnvironmentQueryView<ProjectSearchContentsResult>,
  useRegex: boolean,
) {
  const kept = useRetainedFileSearchAnswer(sourceKey, result);
  const shownData = kept?.data ?? result.data;
  return {
    matches: shownData?.matches ?? EMPTY_CONTENT_MATCHES,
    truncated: shownData?.truncated ?? false,
    invalidRegex: useRegex && shownData?.regexFallbackError !== undefined,
  };
}

function useSearchIndexTimeoutRetry({
  isPending,
  failure,
  refresh,
}: Pick<EnvironmentQueryView<unknown>, "isPending" | "failure" | "refresh">): void {
  // Only once the timeout has come back: a refresh restarts a search still in flight.
  const settledScanTimeout =
    !isPending &&
    isProjectSearchContentsError(failure) &&
    failure.failure === "search_index_scan_timed_out"
      ? failure
      : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- retry timer: nothing tells the client when the server's first scan ends
  useEffect(() => {
    if (settledScanTimeout === null) return;
    const timer = window.setTimeout(refresh, PROJECT_CONTENT_SEARCH_SCAN_RETRY_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [refresh, settledScanTimeout]);
}

export function useProjectContentSearch(
  target: ProjectContentSearchTarget,
  providedResolve?: MessageResolver,
) {
  const messages = useMessages();
  const resolve = providedResolve ?? messages;
  const { canReadFiles, isCheckingAccess, resolveError } = useFileSearchAccess(
    target.environmentId,
    hasProjectSearchLocation(target),
    resolve,
  );
  const query = target.query;
  const { hasQuery, queryTooLong, isSearchable } = checkProjectContentQuery(query);
  const canSearch = canReadFiles && isSearchable;
  const debouncedQuery = useDebouncedValue(query, PROJECT_CONTENT_SEARCH_DEBOUNCE_MS);
  const { atom, sourceKey } = projectContentSearchRequest(target, debouncedQuery, canSearch);
  const result = useEnvironmentQuery(atom, resolve);
  const { matches, truncated, invalidRegex } = useVisibleContentSearchAnswer(
    sourceKey,
    result,
    target.useRegex,
  );
  useSearchIndexTimeoutRetry(result);

  return {
    canReadFiles,
    isCheckingAccess,
    matches,
    error: resolveError(() =>
      queryTooLong
        ? resolve(
            msg`Search is limited to ${{ count: PROJECT_SEARCH_CONTENTS_QUERY_MAX_LENGTH }} characters.`,
          )
        : result.error,
    ),
    isPending: isCheckingAccess || (canSearch && (query !== debouncedQuery || result.isPending)),
    hasQuery,
    truncated,
    invalidRegex,
  };
}

export function useCheckpointDiff(
  target: CheckpointDiffTarget,
  options?: { readonly enabled?: boolean },
) {
  const { fullThread: fullThreadTarget, turn: turnTarget } =
    options?.enabled === false
      ? { fullThread: null, turn: null }
      : buildCheckpointDiffTargets(target);
  const fullThread = useEnvironmentQuery(
    fullThreadTarget === null ? null : orchestrationEnvironment.fullThreadDiff(fullThreadTarget),
  );
  const turn = useEnvironmentQuery(
    turnTarget === null ? null : orchestrationEnvironment.turnDiff(turnTarget),
  );
  return fullThreadTarget === null ? turn : fullThread;
}

/** Reads one item's detail from somewhere other than the environment, as the guest page does. */
export type TurnItemDetailSource = (input: {
  readonly threadId: ThreadId;
  readonly itemId: TurnItemId;
  readonly revision: string;
}) => Atom.Atom<AsyncResult.AsyncResult<OrchestrationV2GetTurnItemResult, unknown>>;

interface TurnItemDetailTarget {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly itemId: TurnItemId;
  readonly revision: string;
}

function turnItemDetailAtom(
  { environmentId, threadId, itemId, revision }: TurnItemDetailTarget,
  source: TurnItemDetailSource | undefined,
) {
  const input = { threadId, itemId, revision };
  return source ? source(input) : orchestrationEnvironment.turnItem({ environmentId, input });
}

export function useTurnItemDetail(
  target: TurnItemDetailTarget | null,
  source?: TurnItemDetailSource,
) {
  return useEnvironmentQuery<OrchestrationV2GetTurnItemResult, unknown>(
    target === null ? null : turnItemDetailAtom(target, source),
  );
}
