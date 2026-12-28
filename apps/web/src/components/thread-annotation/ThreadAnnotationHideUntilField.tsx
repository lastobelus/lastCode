import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PullRequestDetail, PullRequestListEntry } from "@t3tools/contracts/pullRequest";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import {
  legacyThreadPullRequestKey,
  threadPullRequestKeyOf,
} from "@t3tools/client-runtime/thread-pull-requests";
import {
  composerPullRequestsFromLinks,
  filterComposerPullRequestMatches,
  withLinkedComposerPullRequestsFirst,
} from "@t3tools/shared/composerPullRequestMatches";
import { formatLastCodeVersion, parseLastCodeVersion } from "@t3tools/shared/lastcodeVersionLabel";
import { matchesPullRequestQuery } from "@t3tools/shared/pullRequestComposerTrigger";
import { T, Var, useGT, plural } from "gt-react";
import {
  ArchiveIcon,
  CalendarIcon,
  EyeOffIcon,
  MinusIcon,
  PackageIcon,
  PlusIcon,
  SearchIcon,
  XIcon,
} from "lucide-react";
import { useId, useState } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import {
  useProject,
  useQuietThreadShell,
  useQuietThreadShells,
  useThreadRelationshipShells,
} from "../../state/entities";
import { pullRequestEnvironment, usePullRequestList } from "../../state/pullRequests";
import { useEnvironmentQuery } from "../../state/query";
import { useDebouncedValue } from "../../state/queries";
import { rankPullRequestMatches } from "../pullRequest/pullRequestList.logic";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Combobox,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
  ComboboxSearchInput,
  ComboboxTrigger,
} from "../ui/combobox";
import { Input } from "../ui/input";
import { Select, SelectButton, SelectItem, SelectPopup, SelectTrigger } from "../ui/select";
import {
  annotationDatePreset,
  makeHideUntilDraft,
  type HideUntilDraft,
} from "./threadAnnotationHideUntil.logic";

type TriggerKind = HideUntilDraft["kind"];
type PullRequestTrigger = NonNullable<
  Extract<HideUntilDraft, { kind: "pull-request-merged" }>["pullRequest"]
>;

const PICKER_LIMIT = 30;
const PR_LIST_LIMIT = 150;

export function ThreadAnnotationHideUntilField({
  threadRef,
  draft,
  onChange,
  serverVersion,
  disabled,
  invalid,
  now,
}: {
  threadRef: ScopedThreadRef;
  draft: HideUntilDraft;
  onChange: (draft: HideUntilDraft) => void;
  serverVersion: string | undefined;
  disabled: boolean;
  invalid: boolean;
  now: number;
}) {
  const gt = useGT();
  const labelId = useId();
  const checkpointAvailable =
    serverVersion !== undefined && parseLastCodeVersion(serverVersion) !== null;
  const triggerOptions = [
    { kind: "none", label: gt`Don't hide`, icon: XIcon },
    {
      kind: "checkpoints",
      label: gt`Checkpoints installed`,
      icon: PackageIcon,
      hint: gt`Reappears after a set number of LastCode installs`,
    },
    {
      kind: "thread-archived",
      label: gt`A thread is archived`,
      icon: ArchiveIcon,
      hint: gt`Waiting on another thread to finish`,
    },
    {
      kind: "pull-request-merged",
      label: gt`A PR is merged`,
      icon: PullRequestGlyph.merged,
      hint: gt`This thread's PRs first, then open PRs`,
    },
    { kind: "date", label: gt`A date/time`, icon: CalendarIcon },
  ] as const;
  const selected = triggerOptions.find((option) => option.kind === draft.kind);
  const SelectedIcon = selected?.icon;
  return (
    <div className="mt-4 space-y-2 border-t border-border pt-3">
      <div className="flex items-center gap-1.5 text-sm font-medium" id={labelId}>
        <EyeOffIcon aria-hidden className="size-4 text-muted-foreground" />
        <T>Hide thread until</T>
      </div>
      <Select<TriggerKind>
        disabled={disabled}
        modal={false}
        value={draft.kind}
        onValueChange={(kind) => {
          if (kind !== null && kind !== draft.kind) onChange(makeHideUntilDraft(kind, now));
        }}
      >
        <SelectTrigger aria-labelledby={labelId} size="sm" className="w-fit">
          <span className="flex items-center gap-2">
            {SelectedIcon ? <SelectedIcon aria-hidden className="size-4" /> : null}
            {selected?.label}
          </span>
        </SelectTrigger>
        <SelectPopup alignItemWithTrigger={false} matchTriggerWidth={false}>
          {triggerOptions.map(({ kind, label, icon: Icon, ...option }) => (
            <SelectItem
              key={kind}
              disabled={kind === "checkpoints" && !checkpointAvailable}
              value={kind}
            >
              <span className="flex items-start gap-2">
                <Icon aria-hidden className="mt-0.5 size-4" />
                <span>
                  {label}
                  {"hint" in option ? (
                    <span className="block text-xs text-muted-foreground">{option.hint}</span>
                  ) : null}
                  {kind === "checkpoints" && !checkpointAvailable ? (
                    <span className="block text-xs text-muted-foreground">
                      <T>Requires an installed LastCode checkpoint</T>
                    </span>
                  ) : null}
                </span>
              </span>
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
      {draft.kind === "checkpoints" ? (
        <>
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <T>
              The next{" "}
              <Var>
                <CheckpointCount
                  value={draft.count}
                  disabled={disabled || !checkpointAvailable}
                  onChange={(count) => onChange({ ...draft, count })}
                />
              </Var>{" "}
              <Var>
                {gt`${plural({ count: Number(draft.count) || 0 }, { one: "checkpoint is installed", other: "checkpoints are installed" })}`}
              </Var>
            </T>
          </div>
          {serverVersion === undefined ? null : (
            <p className="text-xs text-muted-foreground">
              {gt`This environment is on ${{ version: formatLastCodeVersion(serverVersion) }}`}
            </p>
          )}
          <label className="flex items-center gap-2 text-sm">
            <Checkbox
              checked={draft.validateOnReveal === true}
              disabled={disabled || !checkpointAvailable}
              onCheckedChange={(checked) =>
                onChange({ ...draft, validateOnReveal: checked ? true : undefined })
              }
            />
            <T>Ask the agent to validate its work when this thread reappears</T>
          </label>
        </>
      ) : null}
      {draft.kind === "thread-archived" ? (
        <div className="flex min-w-0 flex-wrap items-center gap-2 text-sm">
          <T>
            <Var>
              <ArchiveTargetPicker
                threadRef={threadRef}
                selected={draft.threadId}
                disabled={disabled}
                onSelect={(threadId) => onChange({ ...draft, threadId })}
              />
            </Var>{" "}
            is archived
          </T>
        </div>
      ) : null}
      {draft.kind === "pull-request-merged" ? (
        <div className="flex min-w-0 flex-wrap items-center gap-2 text-sm">
          <T>
            <Var>
              <PullRequestTargetPicker
                threadRef={threadRef}
                selected={draft.pullRequest}
                disabled={disabled}
                onSelect={(pullRequest) => onChange({ ...draft, pullRequest })}
              />
            </Var>{" "}
            is merged
          </T>
        </div>
      ) : null}
      {draft.kind === "date" ? (
        <>
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <Input
              aria-label={gt`Date`}
              className="w-auto"
              disabled={disabled}
              nativeInput
              size="sm"
              type="date"
              value={draft.date}
              onChange={(event) =>
                onChange({ kind: "date", date: event.target.value, time: draft.time })
              }
            />
            <Input
              aria-label={gt`Time`}
              className="w-auto"
              disabled={disabled}
              nativeInput
              size="sm"
              type="time"
              value={draft.time}
              onChange={(event) =>
                onChange({ kind: "date", date: draft.date, time: event.target.value })
              }
            />
          </div>
          {invalid && draft.date && draft.time ? (
            <p className="text-xs text-destructive">
              <T>Choose a future date and time.</T>
            </p>
          ) : null}
          <DatePresetButtons draft={draft} disabled={disabled} onChange={onChange} />
        </>
      ) : null}
    </div>
  );
}

function DatePresetButtons({
  draft,
  disabled,
  onChange,
}: {
  draft: Extract<HideUntilDraft, { kind: "date" }>;
  disabled: boolean;
  onChange: (draft: HideUntilDraft) => void;
}) {
  const gt = useGT();
  const now = Date.parse(`${useNowMinute()}:00.000Z`);
  const options = [
    ["hour", gt`An hour`],
    ["afternoon", gt`This afternoon`],
    ["tonight", gt`Tonight`],
    ["tomorrow", gt`Tomorrow 9 AM`],
    ["monday", gt`Monday 9 AM`],
    ["week", gt`In a week`],
  ] as const;

  return (
    <div className="flex flex-wrap gap-1.5">
      {options.map(([preset, label]) => {
        const value = annotationDatePreset(now, preset);
        const selected =
          preset === "hour"
            ? draft.presetAt !== undefined
            : draft.presetAt === undefined &&
              value?.date === draft.date &&
              value.time === draft.time;
        return (
          <Button
            key={preset}
            aria-pressed={selected}
            disabled={disabled || value === null}
            size="xs"
            type="button"
            variant={selected ? "secondary" : "outline"}
            onClick={() => {
              const picked = annotationDatePreset(Date.now(), preset);
              if (picked !== null) onChange(picked);
            }}
          >
            {label}
          </Button>
        );
      })}
    </div>
  );
}

function CheckpointCount(props: {
  value: string;
  disabled: boolean;
  onChange: (count: string) => void;
}) {
  const gt = useGT();
  const count = Number(props.value);
  return (
    <span className="inline-flex items-center gap-1">
      <Button
        aria-label={gt`Fewer checkpoints`}
        disabled={props.disabled || count <= 1 || !Number.isSafeInteger(count)}
        size="icon-xs"
        type="button"
        variant="outline"
        onClick={() => props.onChange(String(count - 1))}
      >
        <MinusIcon />
      </Button>
      <Input
        aria-label={gt`Checkpoint count`}
        className="w-14"
        disabled={props.disabled}
        inputMode="numeric"
        nativeInput
        size="compact"
        value={props.value}
        onChange={(event) => props.onChange(event.target.value)}
      />
      <Button
        aria-label={gt`More checkpoints`}
        disabled={props.disabled || count >= Number.MAX_SAFE_INTEGER}
        size="icon-xs"
        type="button"
        variant="outline"
        onClick={() =>
          props.onChange(String(Number.isSafeInteger(count) && count >= 1 ? count + 1 : 1))
        }
      >
        <PlusIcon />
      </Button>
    </span>
  );
}

function ArchiveTargetPicker({
  threadRef,
  selected,
  onSelect,
  disabled,
}: {
  threadRef: ScopedThreadRef;
  selected: ThreadId | null;
  onSelect: (threadId: ThreadId) => void;
  disabled: boolean;
}) {
  const gt = useGT();
  const [query, setQuery] = useState("");
  const target = useQuietThreadShell(
    selected === null ? null : scopeThreadRef(threadRef.environmentId, selected),
  );
  const shells = useQuietThreadShells();
  const related = new Set(useThreadRelationshipShells(threadRef).map((thread) => thread.id));
  const words = query.trim().toLowerCase().split(/\s+/u);
  const candidates = shells
    .filter(
      (shell) =>
        shell.environmentId === threadRef.environmentId &&
        shell.id !== threadRef.threadId &&
        shell.archivedAt === null &&
        words.every((word) => shell.title.toLowerCase().includes(word)),
    )
    .sort(
      (left, right) =>
        Number(related.has(right.id)) - Number(related.has(left.id)) ||
        right.updatedAt.localeCompare(left.updatedAt),
    )
    .slice(0, PICKER_LIMIT)
    .map((shell) => ({ key: shell.id, label: shell.title, value: shell.id }));
  return (
    <TriggerTargetPicker
      label={target?.title ?? (selected === null ? gt`Pick a thread…` : gt`Selected thread`)}
      searchLabel={gt`Search threads`}
      emptyLabel={gt`No active threads found`}
      query={query}
      onQueryChange={setQuery}
      candidates={candidates}
      disabled={disabled}
      onSelect={onSelect}
    />
  );
}

interface ParsedPullRequestQuery {
  readonly search: string;
  readonly numeric: boolean;
  readonly textQuery: string | null;
  readonly number: number;
}

interface PullRequestOrigin {
  readonly projectId: ProjectId;
  readonly repository: string;
}

type ExactPullRequestEntry = PullRequestDetail & { readonly host: string };

function parsePullRequestQuery(query: string): ParsedPullRequestQuery {
  const search = query.trim().replace(/^#(?=\d)/u, "");
  const numeric = /^\d+$/u.test(search);
  return {
    search,
    numeric,
    textQuery: !numeric && search.length > 0 ? search : null,
    number: numeric ? Number(search) : 0,
  };
}

function isOriginPullRequest(
  entry: { readonly projectId: string; readonly repository: string },
  origin: PullRequestOrigin,
): boolean {
  return (
    entry.projectId === origin.projectId &&
    entry.repository.trim().toLowerCase() === origin.repository.trim().toLowerCase()
  );
}

function openOriginPullRequests(
  entries: ReadonlyArray<PullRequestListEntry>,
  origin: PullRequestOrigin | null,
): ReadonlyArray<PullRequestListEntry> {
  if (origin === null) return [];
  return entries.filter((entry) => entry.state === "open" && isOriginPullRequest(entry, origin));
}

function pullRequestListRequests(input: {
  readonly open: boolean;
  readonly environmentId: ScopedThreadRef["environmentId"];
  readonly origin: PullRequestOrigin | null;
  readonly settledTextQuery: string | null;
}) {
  if (!input.open || input.origin === null) return [];
  return [
    {
      environmentId: input.environmentId,
      input: {
        state: "open" as const,
        projectId: input.origin.projectId,
        limit: PR_LIST_LIMIT,
        ...(input.settledTextQuery === null ? {} : { query: input.settledTextQuery }),
      },
    },
  ];
}

function pullRequestExactDetailQuery(input: {
  readonly open: boolean;
  readonly environmentId: ScopedThreadRef["environmentId"];
  readonly origin: PullRequestOrigin | null;
  readonly number: number;
  readonly settledNumber: number;
  readonly entries: ReadonlyArray<{ readonly number: number }>;
}) {
  if (!input.open || input.origin === null) return null;
  const isSettledPositive =
    input.number === input.settledNumber && Number.isSafeInteger(input.number) && input.number > 0;
  if (!isSettledPositive || input.entries.some((entry) => entry.number === input.number)) {
    return null;
  }
  return pullRequestEnvironment.detail({
    environmentId: input.environmentId,
    input: {
      projectId: input.origin.projectId,
      repository: input.origin.repository,
      number: input.number,
    },
  });
}

function normalizeExactPullRequest(
  exact: PullRequestDetail | null | undefined,
  number: number,
  origin: PullRequestOrigin | null,
): ReadonlyArray<ExactPullRequestEntry> {
  if (origin === null || exact == null) return [];
  if (exact.number !== number || exact.state !== "open") return [];
  if (!isOriginPullRequest(exact, origin)) return [];
  return [{ ...exact, host: legacyThreadPullRequestKey(exact).host }];
}

function selectMatchingPullRequestEntries(input: {
  readonly origin: PullRequestOrigin;
  readonly parsed: ParsedPullRequestQuery;
  readonly settledTextQuery: string | null;
  readonly entries: ReadonlyArray<PullRequestListEntry>;
  readonly exactMatch: ReadonlyArray<ExactPullRequestEntry>;
  readonly providers: ReadonlyArray<{ readonly host: string; readonly searchesOnHost: boolean }>;
}) {
  const { origin, parsed, settledTextQuery, entries, exactMatch, providers } = input;
  if (parsed.numeric) {
    return filterComposerPullRequestMatches({
      entries: [...exactMatch, ...entries],
      projectId: origin.projectId,
      repository: origin.repository,
      query: parsed.search,
      limit: PICKER_LIMIT,
      keyOf: (entry) => threadPullRequestKeyOf(entry),
    });
  }
  const hostSearched = settledTextQuery === parsed.search;
  const filtered = entries.filter(
    (entry) =>
      matchesPullRequestQuery(entry, parsed.search) ||
      (hostSearched &&
        providers.some((provider) => provider.host === entry.host && provider.searchesOnHost)),
  );
  return rankPullRequestMatches(filtered, parsed.search);
}

function buildPullRequestCandidates(input: {
  readonly origin: PullRequestOrigin | null;
  readonly parsed: ParsedPullRequestQuery;
  readonly settledTextQuery: string | null;
  readonly entries: ReadonlyArray<PullRequestListEntry>;
  readonly exactMatch: ReadonlyArray<ExactPullRequestEntry>;
  readonly providers: ReadonlyArray<{ readonly host: string; readonly searchesOnHost: boolean }>;
  readonly threadLinks: ReadonlyArray<ThreadPullRequestLink>;
}) {
  if (input.origin === null) return [];
  const { origin } = input;
  const linked = composerPullRequestsFromLinks(input.threadLinks, origin.projectId).filter(
    (entry) => isOriginPullRequest(entry, origin),
  );
  const matchingEntries = selectMatchingPullRequestEntries({
    origin,
    parsed: input.parsed,
    settledTextQuery: input.settledTextQuery,
    entries: input.entries,
    exactMatch: input.exactMatch,
    providers: input.providers,
  });
  const matches = withLinkedComposerPullRequestsFirst({
    matches: matchingEntries,
    linked,
    query: input.parsed.search,
    limit: PICKER_LIMIT,
    keyOf: (entry) => threadPullRequestKeyOf(entry),
  });
  return matches.map(({ title, number, repository, host }) => ({
    key: threadPullRequestKeyOf({ repository, host, number }),
    label: `#${number} · ${title}`,
    value: { kind: "pull-request-merged" as const, repository, host, number },
  }));
}

function pullRequestEmptyLabel(
  gt: ReturnType<typeof useGT>,
  state: {
    readonly hasRepository: boolean;
    readonly isPending: boolean;
    readonly hasError: boolean;
  },
): string {
  if (!state.hasRepository) return gt`This project has no pull request repository`;
  if (state.isPending) return gt`Loading pull requests…`;
  if (state.hasError) return gt`Couldn't load pull requests`;
  return gt`No pull requests found in this repository.`;
}

function pullRequestSelectedLabel(
  gt: ReturnType<typeof useGT>,
  input: {
    readonly selected: PullRequestTrigger | null;
    readonly picked: { readonly key: string; readonly label: string } | null;
    readonly candidates: ReadonlyArray<{ readonly key: string; readonly label: string }>;
  },
): string {
  if (input.selected === null) return gt`Pick a PR…`;
  const key = threadPullRequestKeyOf(input.selected);
  const fromCandidates = input.candidates.find((candidate) => candidate.key === key)?.label;
  if (fromCandidates !== undefined) return fromCandidates;
  if (input.picked?.key === key) return input.picked.label;
  return gt`PR #${{ number: input.selected.number }}`;
}

function PullRequestTargetPicker({
  threadRef,
  selected,
  onSelect,
  disabled,
}: {
  threadRef: ScopedThreadRef;
  selected: PullRequestTrigger | null;
  onSelect: (pullRequest: PullRequestTrigger) => void;
  disabled: boolean;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState<{ key: string; label: string } | null>(null);
  const shell = useQuietThreadShell(threadRef);
  const project = useProject(
    shell ? scopeProjectRef(threadRef.environmentId, shell.projectId) : null,
  );
  const repository = sourceControlClients.repositorySelector(project?.repositoryIdentity);
  const origin: PullRequestOrigin | null =
    project && repository !== null ? { projectId: project.id, repository } : null;
  const parsed = parsePullRequestQuery(query);
  const settledTextQuery = useDebouncedValue(parsed.textQuery, 180);
  const settledNumber = useDebouncedValue(parsed.number, 180);
  const lookup = usePullRequestList(
    pullRequestListRequests({
      open,
      environmentId: threadRef.environmentId,
      origin,
      settledTextQuery,
    }),
  );
  const entries = openOriginPullRequests(lookup.data?.entries ?? [], origin);
  const exact = useEnvironmentQuery(
    pullRequestExactDetailQuery({
      open,
      environmentId: threadRef.environmentId,
      origin,
      number: parsed.number,
      settledNumber,
      entries,
    }),
  ).data;
  const candidates = buildPullRequestCandidates({
    origin,
    parsed,
    settledTextQuery,
    entries,
    exactMatch: normalizeExactPullRequest(exact, parsed.number, origin),
    providers: lookup.data?.providers ?? [],
    threadLinks: shell?.pullRequests ?? [],
  });
  return (
    <TriggerTargetPicker
      label={pullRequestSelectedLabel(gt, { selected, picked, candidates })}
      searchLabel={gt`Search pull requests`}
      emptyLabel={pullRequestEmptyLabel(gt, {
        hasRepository: repository !== null,
        isPending: lookup.isPending,
        hasError: Boolean(lookup.error),
      })}
      query={query}
      onQueryChange={setQuery}
      onOpenChange={setOpen}
      candidates={candidates}
      disabled={disabled}
      onSelect={(value, key, label) => {
        setPicked({ key, label });
        onSelect(value);
      }}
    />
  );
}

function TriggerTargetPicker<Value>({
  label,
  searchLabel,
  emptyLabel,
  query,
  onQueryChange,
  onOpenChange,
  candidates,
  disabled,
  onSelect,
}: {
  label: string;
  searchLabel: string;
  emptyLabel: string;
  query: string;
  onQueryChange: (query: string) => void;
  onOpenChange?: (open: boolean) => void;
  candidates: readonly { key: string; value: Value; label: string }[];
  disabled: boolean;
  onSelect: (value: Value, key: string, label: string) => void;
}) {
  const keys = candidates.map((candidate) => candidate.key);
  return (
    <Combobox
      autoHighlight
      disabled={disabled}
      filter={null}
      filteredItems={keys}
      items={keys}
      value={null}
      onOpenChange={(open) => {
        onOpenChange?.(open);
        if (!open) onQueryChange("");
      }}
      onValueChange={(key) => {
        const candidate = candidates.find((entry) => entry.key === key);
        if (candidate) onSelect(candidate.value, candidate.key, candidate.label);
      }}
    >
      <ComboboxTrigger
        render={
          <SelectButton size="sm" className="w-auto max-w-full">
            <span className="flex min-w-0 items-center gap-2">
              <SearchIcon aria-hidden className="size-3.5 shrink-0" />
              <span className="truncate">{label}</span>
            </span>
          </SelectButton>
        }
      />
      <ComboboxPopup className="w-80">
        <ComboboxSearchInput
          aria-label={searchLabel}
          placeholder={searchLabel}
          value={query}
          onChange={(event) => onQueryChange(event.target.value)}
        />
        <ComboboxList className="max-h-60">
          {candidates.length === 0 ? (
            <p className="p-2 text-xs text-muted-foreground">{emptyLabel}</p>
          ) : (
            candidates.map((candidate, index) => (
              <ComboboxItem key={candidate.key} index={index} value={candidate.key}>
                <span className="truncate">{candidate.label}</span>
              </ComboboxItem>
            ))
          )}
        </ComboboxList>
      </ComboboxPopup>
    </Combobox>
  );
}
