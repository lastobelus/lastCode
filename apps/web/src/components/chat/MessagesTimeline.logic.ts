import * as DateTime from "effect/DateTime";
import { type M, mSource, msg, plural, part } from "gt-react";
import {
  selectRetainedTurnFoldAssistantIds,
  selectSupersededTurnFoldUpdateIds,
  turnItemFoldReplyEntry,
  type TurnFoldReplyEntry,
} from "@t3tools/client-runtime/turn-fold-replies";
import {
  worktreeSetupAgentStarted,
  worktreeSetupSettledTurn,
} from "@t3tools/client-runtime/worktree-setup";
import { resolveUserMessagePresentation } from "@t3tools/client-runtime/user-message";
import {
  isLiveSubagentTurnItem,
  countLiveSubagentTurnItems,
  createSubagentWakeMatcher,
  isMonitorWake,
  waitingOnSubagentsLabel,
} from "@t3tools/client-runtime/state/subagentRuntime";
import * as Equal from "effect/Equal";
import { shallow } from "zustand/vanilla/shallow";
import { claudeResumeCompactionAge } from "@t3tools/shared/claudeCompaction";
import {
  IDLE_COMPACTING_LABELS,
  IDLE_COMPACTION_TITLES,
} from "@t3tools/client-runtime/user-message";
import type { CutOffRun } from "@t3tools/client-runtime/state/thread-history-merge";
import type { HandoffTimelineRun } from "@t3tools/client-runtime/handoff";
import { renderCodexDirectivesForCopy } from "~/markdown/markdownText";
import {
  commandDisplayText,
  commandProgramName,
} from "@t3tools/client-runtime/work-log/command-label";
import {
  commandlessCommandLabel,
  workEntryCommandDescription,
  genericCommandStatusLabel,
  isCommandCompletion,
  liveActivityToolStatus,
  normalizeCompactToolLabel,
  resolveWorkEntryToolPresentation,
  summarizeToolGroup,
  toolGroupAction,
  workEntryFileAction,
  workEntryFileLabel,
  toolGroupSummaryKind,
  contextCompactionTokenCounts,
  latestRunningWork,
  workEntriesViewedImages,
  type ToolGroupSummaryKind,
  type ViewedImage,
  liveThoughtLine,
  workEntryHiddenByToolCallVisibility,
  workEntryIsFoldableTrailingActivity,
} from "@t3tools/client-runtime/work-log/presentation";
import {
  deriveRevertTurnCountByUserMessageId,
  isStreamingMessageTextUpdate,
  isStreamingTurnItemTextUpdate,
  timelineEntryIsPersistentResourceCard,
  workEntryDisplayIndicatesToolFailure,
  workEntryIndicatesToolSuccess,
  workEntryIndicatesToolNeutralStatus,
  workLogEntryIsToolLike,
  type TimelineEntry,
  type WorkLogEntry,
} from "../../session-logic";
import { type ChatMessage, type ProposedPlan, type TurnDiffSummary } from "../../types";
import {
  type MessageId,
  type RunAttemptId,
  type RuntimeRequestId,
  type ThreadId,
  type TurnItemId,
  RunId,
} from "@t3tools/contracts/baseSchemas";
import { isCodexRetryNotice } from "@t3tools/contracts/lastcodeCodexRetryNotice";
import {
  idleCompactionOf,
  isCompactionCommandMessage,
  isOrchestrationV2WorkActive,
  type OrchestrationV2IdleCompaction,
  type OrchestrationV2ThreadReference,
  type OrchestrationV2ProjectedTurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { WorktreeSetupSnapshot } from "@t3tools/contracts/worktreeSetup";
import type { ThreadRunSummary } from "@t3tools/client-runtime/state/shell";
import type { ThreadHistoryGapSeam } from "@t3tools/client-runtime/state/threads";
import type { ToolCallVisibility } from "@t3tools/contracts/settings";
import { resolveT3McpToolDefinition } from "@t3tools/shared/t3McpToolPresentation";
import { compactDynamicToolOutput } from "@t3tools/shared/toolOutput";
import { htmlRenderReferencesEqual, type HtmlRenderReference } from "@t3tools/shared/htmlRender";
import { mcpAppReferencesEqual, type McpAppReference } from "@t3tools/shared/mcpApp";
import { formatWholeSecondsDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { formatWorkspaceRelativePath } from "../../filePathDisplay";
import type { MessageResolver } from "../../i18n/messages";
import { collectToolFilePaths } from "@t3tools/shared/toolActivity";
import {
  dynamicToolTitle,
  formatReadToolLabel,
  formatSearchToolLabel,
} from "@t3tools/shared/toolActivityCopy";
import { isHostPath } from "@t3tools/shared/path";
import { parseActionResumeFollowUp } from "@t3tools/shared/actionResume";

/** Action results are attributed by the V2 item, so user text cannot become a result card. */
export function isActionResumeResultMessage(
  message: Pick<ChatMessage, "role" | "createdBy" | "text">,
): boolean {
  return (
    message.role === "user" &&
    message.createdBy === "system" &&
    parseActionResumeFollowUp(message.text) !== null
  );
}

export function timelineEntryRunId(entry: TimelineEntry): RunId | null {
  if (entry.kind === "message") {
    return entry.message.role === "assistant" ? (entry.message.runId ?? null) : null;
  }
  if (entry.kind === "proposed-plan") {
    return entry.proposedPlan.runId;
  }
  if (
    entry.kind === "html-render" ||
    entry.kind === "home-widget" ||
    entry.kind === "mcp-app" ||
    entry.kind === "sent-message"
  ) {
    return entry.runId;
  }
  return entry.kind === "work" ? (entry.entry.runId ?? null) : null;
}

function workEntryIsActiveTurnActivity(entry: WorkLogEntry): boolean {
  return (
    entry.toolLifecycleStatus === "inProgress" ||
    (entry.toolLifecycleStatus === undefined &&
      (entry.sourceActivityKind === "task.progress" || workLogEntryIsToolLike(entry)))
  );
}

function workEntryIsStandaloneNotice(entry: WorkLogEntry): boolean {
  return entry.itemType === "system_notice" || isCodexRetryNotice(entry.projectedItem?.item);
}

// Undefined leaves the label to the row, which knows the workspace root to shorten paths with.
function singleToolCallLabel(entry: WorkLogEntry, resolve: MessageResolver): string | undefined {
  if (entry.itemType === "reasoning") {
    return entry.detail?.trim().replace(/\s+/g, " ") || resolve(msg("Thought"));
  }
  const toolPresentation = resolveWorkEntryToolPresentation(entry, "completed", resolve);
  if (toolPresentation) return toolPresentation.displayName;
  const item = entry.structuredPayload;
  const title =
    item?.type === "dynamic_tool"
      ? dynamicToolTitle(item.toolName, item.input, item.title, resolve)
      : null;
  if (title) return title;
  if (entry.itemType === "web_search") return entry.toolTitle ?? resolve(msg("Web search"));
  return undefined;
}

function workEntryToolDataRecord(entry: WorkLogEntry): Record<string, unknown> | undefined {
  return entry.toolData !== null &&
    typeof entry.toolData === "object" &&
    !Array.isArray(entry.toolData)
    ? (entry.toolData as Record<string, unknown>)
    : undefined;
}

function workEntryReadRawPaths(entry: WorkLogEntry): readonly string[] {
  const fromChanged = entry.changedFiles ?? [];
  if (fromChanged.length > 0) return fromChanged;
  const structured = entry.structuredPayload;
  if (structured?.type === "dynamic_tool") {
    const structuredPaths = collectToolFilePaths({ input: structured.input });
    if (structuredPaths.length > 0) return structuredPaths;
  }
  return collectToolFilePaths(workEntryToolDataRecord(entry));
}

function workEntryReadPaths(entry: WorkLogEntry, workspaceRoot: string | undefined): string[] {
  return workEntryReadRawPaths(entry).map((filePath) =>
    formatWorkspaceRelativePath(filePath, workspaceRoot),
  );
}

/** Components pass `useMessages()` so the label follows a language switch. */
export function workEntryDisplayLabel(
  entry: WorkLogEntry,
  workspaceRoot: string | undefined,
  resolve: MessageResolver = mSource,
) {
  if (entry.itemType === "system_notice") return entry.label;
  if (entry.itemType === "reasoning" || entry.tone === "thinking") {
    const thought = entry.detail?.trim().replace(/\s+/g, " ");
    return thought || entry.label;
  }
  const toolPresentation = resolveWorkEntryToolPresentation(entry, undefined, resolve);
  if (toolPresentation) return toolPresentation.displayName;
  if (entry.itemType === "command_execution") {
    const label = workEntryCommandDescription(entry, resolve);
    if (label) return label;
  }
  if (entry.command?.trim()) return commandDisplayText(entry.command);
  const commandless = commandlessCommandLabel(
    entry,
    liveActivityToolStatus(entry.toolLifecycleStatus, false),
    resolve,
  );
  if (commandless) return commandless;
  const action = toolGroupAction(entry);
  const isSearch = action === "file-search" || action === "code-search" || action === "search";
  if (isSearch) {
    const searchLabel =
      entry.itemType === "file_search"
        ? entry.label
        : formatSearchToolLabel(workEntryToolDataRecord(entry), resolve);
    if (searchLabel) return searchLabel;
  }
  const readPaths = action === "read" ? workEntryReadPaths(entry, workspaceRoot) : [];
  if (action === "read" && readPaths[0]) {
    return formatReadToolLabel(readPaths[0], readPaths.length - 1, resolve);
  }
  const providerRetry =
    entry.projectedItem?.item.type === "error" && entry.projectedItem.item.retry !== undefined;
  const item = entry.structuredPayload;
  const title =
    item?.type === "dynamic_tool"
      ? dynamicToolTitle(item.toolName, item.input, item.title, resolve)
      : null;
  if (title) return title;
  const compactDetail = entry.detail?.trim();
  const detailIsSearchOutput = isSearch && /[\r\n]/.test(compactDetail ?? "");
  if (compactDetail && !providerRetry && action !== "read" && !detailIsSearchOutput) {
    return compactDetail;
  }
  const [firstPath] = entry.changedFiles ?? [];
  if (firstPath) {
    const path = formatWorkspaceRelativePath(firstPath, workspaceRoot);
    return entry.changedFiles!.length === 1
      ? (workEntryFileLabel(entry, resolve, path) ?? path)
      : resolve(
          msg`${plural(
            { count: entry.changedFiles!.length - 1 },
            {
              one: part`${{ path }} +${{ count: entry.changedFiles!.length - 1 }} more`,
              other: part`${{ path }} +${{ count: entry.changedFiles!.length - 1 }} more`,
            },
          )}`,
        );
  }
  if (action === "read" && !entry.viewedImagePath) {
    return resolve(msg("Read file"));
  }
  const heading = normalizeCompactToolLabel(entry.toolTitle || entry.label);
  return `${heading.charAt(0).toUpperCase()}${heading.slice(1)}`;
}

export function workEntryReadOutput(
  entry: Pick<
    WorkLogEntry,
    "changedFiles" | "detail" | "viewedImagePath" | "structuredPayload" | "toolData"
  >,
  workspaceRoot: string | undefined,
): string | null {
  const paths = [
    ...new Set(
      workEntryReadRawPaths(entry as WorkLogEntry)
        .map((path) => {
          const trimmed = path.trim().replaceAll("\\", "/");
          if (!workspaceRoot || isHostPath(trimmed)) {
            return trimmed;
          }
          const root = workspaceRoot.replaceAll("\\", "/").replace(/\/+$/, "");
          const relative = trimmed.replace(/^\.\//, "").replace(/^\/+/, "");
          return `${root}/${relative}`;
        })
        .filter((path) => path.length > 0),
    ),
  ];
  if (paths.length > 0) {
    return paths.join("\n");
  }
  return null;
}

/** Components pass `useMessages()` so the label follows a language switch. */
export function liveWorkEntryLabel(
  entry: WorkLogEntry,
  workspaceRoot: string | undefined,
  active: boolean,
  resolve: MessageResolver = mSource,
  windowsHost = false,
) {
  const status = liveActivityToolStatus(entry.toolLifecycleStatus, active);
  if (entry.itemType === "reasoning") {
    return (
      entry.detail?.trim().replace(/\s+/g, " ") ||
      (status === "inProgress" ? resolve(msg("Thinking")) : resolve(msg("Thought")))
    );
  }
  const toolPresentation = resolveWorkEntryToolPresentation(
    { ...entry, toolLifecycleStatus: status },
    undefined,
    resolve,
  );
  if (toolPresentation) return toolPresentation.displayName;
  const description = workEntryCommandDescription(entry, resolve);
  if (description) return description;
  const command = entry.command?.trim();
  if (command) {
    const program = commandProgramName(command, windowsHost);
    if (program == null) {
      return genericCommandStatusLabel(status, resolve);
    }
    return resolve(
      status === "inProgress"
        ? msg`Running ${{ program }}`
        : status === "failed"
          ? msg`Failed ${{ program }}`
          : status === "declined"
            ? msg`Declined ${{ program }}`
            : status === "stopped"
              ? msg`Stopped ${{ program }}`
              : msg`Ran ${{ program }}`,
    );
  }
  return (
    commandlessCommandLabel(entry, status, resolve) ??
    workEntryDisplayLabel(entry, workspaceRoot, resolve)
  );
}

export function workEntryIsVisibleInGroup(
  entry: WorkLogEntry,
  expandedToolGroupEntry = false,
): boolean {
  if (entry.itemType === "reasoning") {
    return Boolean(
      entry.detail?.trim() ||
      (entry.projectedItem?.item.type === "reasoning" &&
        entry.projectedItem.item.textOmitted === true),
    );
  }
  return (
    (expandedToolGroupEntry &&
      (entry.toolLifecycleStatus === "inProgress" ||
        entry.sourceActivityKind === "task.progress")) ||
    entry.toolLifecycleStatus === "stopped" ||
    !workEntryIndicatesToolNeutralStatus(entry)
  );
}
const TIMELINE_MINIMAP_ITEM_SPACING = 8;
export const TIMELINE_MINIMAP_MIN_ITEMS = 2;
export const TIMELINE_MINIMAP_TARGET_OFFSET = 24;
// Relative to the timeline, not the viewport, so an open terminal shrinks the rail and
// endpoint previews (centered on their strip) still fit above and below it.
const TIMELINE_MINIMAP_MAX_HEIGHT_CSS = "max(4rem, calc(100% - 14.75rem))";
const TIMELINE_MINIMAP_PERSISTENT_GUTTER = 48;

export interface WorkGroupScrollAnchor {
  readonly entryId: string;
  readonly offset: number;
}

export function resolveWorkGroupScrollIndex(
  entries: ReadonlyArray<{ readonly id: string }>,
  anchor: WorkGroupScrollAnchor | undefined,
): { index: number; viewOffset: number } | undefined {
  if (!anchor) return undefined;
  const index = entries.findIndex((entry) => entry.id === anchor.entryId);
  return index < 0 ? undefined : { index, viewOffset: -anchor.offset };
}

export function shouldFollowWorkGroupAppend(
  previous: ReadonlyArray<{ readonly id: string }>,
  entries: ReadonlyArray<{ readonly id: string }>,
  distanceFromEnd: number,
): boolean {
  return (
    previous.length > 0 &&
    entries.length > previous.length &&
    distanceFromEnd <= 1 &&
    previous.every((entry, index) => entry.id === entries[index]?.id)
  );
}

interface TimelineEndState {
  readonly isAtEnd?: boolean;
  readonly isNearEnd?: boolean;
  readonly contentLength?: number;
  readonly scroll?: number;
  readonly scrollLength?: number;
}

// Streaming can briefly unset isAtEnd; re-arm near the content bottom.
const TIMELINE_FOLLOW_REARM_THRESHOLD_PX = 40;

export function resolveTimelineIsAtEnd(state: TimelineEndState | undefined): boolean | undefined {
  if (!state) {
    return undefined;
  }
  const { contentLength, scroll, scrollLength } = state;
  if (contentLength === undefined || scroll === undefined || scrollLength === undefined) {
    return state.isAtEnd;
  }
  // LegendList double-subtracts the composer inset, so its isAtEnd is only a fallback.
  return contentLength - scroll - scrollLength <= TIMELINE_FOLLOW_REARM_THRESHOLD_PX;
}

export function resolveTimelineMinimapHeightStyle(itemCount: number): string {
  const naturalHeight = Math.max(1, (itemCount - 1) * TIMELINE_MINIMAP_ITEM_SPACING);
  return `min(${naturalHeight}px, ${TIMELINE_MINIMAP_MAX_HEIGHT_CSS})`;
}

export function resolveTimelineMinimapTopPercent(index: number, itemCount: number): number {
  if (itemCount <= 1) {
    return 0;
  }
  return (Math.max(0, Math.min(index, itemCount - 1)) / (itemCount - 1)) * 100;
}

// Strips are 2px tall; centers 4px apart or closer merge into one bar once layout
// rounds their positions.
const TIMELINE_MINIMAP_MIN_MARK_SPACING = 5;

/** Strips that fit the measured rail; past that, neighbouring items share one. */
export function resolveTimelineMinimapMarkCount(itemCount: number, railHeight: number): number {
  if (railHeight <= 0) return itemCount;
  const capacity = Math.floor(railHeight / TIMELINE_MINIMAP_MIN_MARK_SPACING) + 1;
  return Math.min(itemCount, Math.max(2, capacity));
}

/** The strip nearest the item's own position on the rail. */
export function resolveTimelineMinimapMarkIndex(
  itemIndex: number,
  itemCount: number,
  markCount: number,
): number {
  if (markCount >= itemCount) return itemIndex;
  return Math.round((itemIndex / (itemCount - 1)) * (markCount - 1));
}

export function resolveTimelineMinimapIndexFromPointer(input: {
  readonly itemCount: number;
  readonly railTop: number;
  readonly railHeight: number;
  readonly pointerY: number;
}): number | null {
  if (input.itemCount <= 0 || input.railHeight <= 0) {
    return null;
  }
  if (input.itemCount === 1) {
    return 0;
  }

  const progress = Math.max(0, Math.min(1, (input.pointerY - input.railTop) / input.railHeight));
  return Math.max(0, Math.min(input.itemCount - 1, Math.round(progress * (input.itemCount - 1))));
}

/** Recheck the rendered buffer: LegendList's unbuffered range can lag during scrolling. */
export function resolveTimelineMinimapVisibleRange(state: {
  readonly startBuffered: number | null | undefined;
  readonly endBuffered: number | null | undefined;
  readonly scroll: number;
  readonly scrollLength: number;
  readonly positionAtIndex: (index: number) => number | undefined;
  readonly sizeAtIndex: (index: number) => number | undefined;
}) {
  let start: number | null = null;
  let end: number | null = null;
  if (state.startBuffered == null || state.endBuffered == null || state.startBuffered < 0) {
    return { start, end };
  }
  const bottom = state.scroll + state.scrollLength;
  for (let index = state.startBuffered; index <= state.endBuffered; index += 1) {
    const top = state.positionAtIndex(index);
    const height = state.sizeAtIndex(index);
    if (
      top != null &&
      Number.isFinite(top) &&
      top < bottom &&
      top + Math.max(1, height != null && Number.isFinite(height) ? height : 1) > state.scroll
    ) {
      start ??= index;
      end = index;
    }
  }
  return { start, end };
}

/** A turn spans its user message up to the next one, so a long reply keeps its strip lit. */
export function isTimelineMinimapTurnVisible(
  turnStartRowIndex: number,
  nextTurnStartRowIndex: number | undefined,
  visibleStart: number | null | undefined,
  visibleEnd: number | null | undefined,
): boolean {
  return (
    visibleStart != null &&
    visibleEnd != null &&
    turnStartRowIndex <= visibleEnd &&
    (nextTurnStartRowIndex === undefined || nextTurnStartRowIndex > visibleStart)
  );
}

export function resolveTimelineMinimapCurrentIndex(input: {
  readonly visibleStart: number | null | undefined;
  readonly visibleEnd: number | null | undefined;
  readonly rowIndices: ReadonlyArray<number>;
}): number | null {
  const { rowIndices, visibleStart, visibleEnd } = input;
  if (visibleStart == null || visibleEnd == null) return null;
  // The turn starts are sorted. Prefer the first visible user message.
  let low = 0;
  let high = rowIndices.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (rowIndices[middle]! < visibleStart) low = middle + 1;
    else high = middle;
  }
  if (low < rowIndices.length && rowIndices[low]! <= visibleEnd) return low;
  return low > 0 ? low - 1 : null;
}

export function resolveTimelineMinimapHasPersistentGutter(sideGutter: number): boolean {
  // ChatCanvas subtracts half of a scrollbar width measured in whole pixels, so under
  // browser zoom a 48px gutter can measure up to half a pixel off.
  return Math.round(sideGutter) >= TIMELINE_MINIMAP_PERSISTENT_GUTTER;
}

const TIMELINE_MINIMAP_HIT_STRIP_LEFT = 32;
const TIMELINE_MINIMAP_HIT_STRIP_MAX_WIDTH = 40;
const TIMELINE_MINIMAP_NAVIGATION_REACH = 14;

export function resolveTimelineMinimapHitStrip(measuredSideGutter: number) {
  const sideGutter = Number.isFinite(measuredSideGutter)
    ? Math.max(0, Math.floor(measuredSideGutter))
    : 0;
  if (sideGutter < TIMELINE_MINIMAP_HIT_STRIP_LEFT + TIMELINE_MINIMAP_NAVIGATION_REACH) {
    // Keep a hover target in the gutter, to the left of the sidebar restore handle.
    return { left: 0, width: Math.min(8, sideGutter) };
  }
  return {
    left: TIMELINE_MINIMAP_HIT_STRIP_LEFT,
    width: Math.min(
      TIMELINE_MINIMAP_HIT_STRIP_MAX_WIDTH,
      sideGutter - TIMELINE_MINIMAP_HIT_STRIP_LEFT,
    ),
  };
}

export function resolveTimelineMinimapNavigationInteractive(collapsedWidth: number): boolean {
  return collapsedWidth >= TIMELINE_MINIMAP_NAVIGATION_REACH;
}

function computeElapsedMs(startIso: string, endIso: string): number | null {
  const start = Date.parse(startIso);
  const end = Date.parse(endIso);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  return Math.max(0, end - start);
}

function maxIsoTimestamp(a: string | null, b: string | null): string | null {
  if (a === null) return b;
  if (b === null) return a;
  const aMs = Date.parse(a);
  const bMs = Date.parse(b);
  if (!Number.isFinite(aMs)) return b;
  if (!Number.isFinite(bMs)) return a;
  return bMs > aMs ? b : a;
}

export type TimelineLatestRun = Pick<
  ThreadRunSummary,
  "runId" | "status" | "startedAt" | "completedAt" | "turnEnded"
>;

const INLINE_AGENT_LIMIT = 3;

type TurnAgents = {
  readonly running: number;
};

type AgentDisclosure = {
  readonly groupId: string;
  readonly count: number;
  readonly expanded: boolean;
};

const LIVE_ACTIVITY_ROW_ID = "live-activity-row";

export type MessagesTimelineRow = MessagesTimelineRowContent & {
  readonly continuesWorkLog?: boolean;
  readonly historyEndOrdinal?: number | undefined;
};

export function timelineRowHistoryEndOrdinal(row: MessagesTimelineRow): number | undefined {
  switch (row.kind) {
    case "message":
      return row.projectedItem?.item.ordinal;
    case "event":
      return row.subagents?.at(-1)?.item.ordinal ?? row.projectedItem.item.ordinal;
    case "work":
    case "work-live":
      return row.groupedEntries.findLast((entry) => entry.projectedItem)?.projectedItem?.item
        .ordinal;
    default:
      return row.historyEndOrdinal;
  }
}

function timelineEntryHistoryOrdinal(entry: TimelineEntry | undefined): number | undefined {
  if (entry?.kind === "work") return entry.entry.projectedItem?.item.ordinal;
  if (entry?.kind === "message" || entry?.kind === "event") {
    return entry.projectedItem?.item.ordinal;
  }
  return entry?.historyOrdinal;
}

type MessagesTimelineRowContent =
  | {
      kind: "worktree-setup";
      id: string;
      createdAt: string | null;
      snapshot: WorktreeSetupSnapshot;
      embedded: boolean;
    }
  | {
      kind: "work";
      id: string;
      createdAt: string;
      groupedEntries: WorkLogEntry[];
      isExpandedToolGroup: boolean;
      displayLabel?: string;
    }
  | {
      kind: "work-live";
      id: string;
      createdAt: string;
      entry: WorkLogEntry;
      groupedEntries: WorkLogEntry[];
      groupId: string;
      expanded: boolean;
      active: boolean;
      thought?: WorkLogEntry;
    }
  | {
      kind: "working";
      agents?: TurnAgents & { groupId: string; expanded: boolean };
      id: string;
      createdAt: string | null;
      /** A running compaction owns the working row, so its divider appears only once it ends. */
      compacting?: true;
    }
  | {
      kind: "thinking";
      id: string;
      createdAt: string | null;
      /** Replaces "Thinking" while the run has done nothing since launching children that still run. */
      label?: string;
      groupId?: string;
      expanded?: boolean;
    }
  | {
      kind: "work-toggle";
      id: string;
      createdAt: string;
      runId?: RunId | null;
      groupId: string;
      hiddenCount: number;
      expanded: boolean;
      summary: string;
      summaryKind: ToolGroupSummaryKind;
      toolSurface?: WorkLogEntry["toolSurface"];
      toolIcon?: WorkLogEntry["toolIcon"];
      /** The group's tool source, so a client can show an icon the provider didn't send. */
      toolSourceKey?: string;
      hasFailure: boolean;
    }
  | {
      /** Images the agent opened in the tool group above, kept visible while the group is collapsed. */
      kind: "viewed-images";
      id: string;
      createdAt: string;
      images: ReadonlyArray<ViewedImage>;
    }
  | {
      kind: "turn-fold";
      agents?: TurnAgents | undefined;
      deferredWorkItemIds?: ReadonlyArray<string>;
      id: string;
      createdAt: string;
      runId: RunId;
      label: string;
      expanded: boolean;
    }
  | {
      kind: "attempt-fold";
      deferredWorkItemIds?: ReadonlyArray<string>;
      id: string;
      createdAt: string;
      runId: RunId;
      attemptId: RunAttemptId;
      label: string;
      expanded: boolean;
    }
  | {
      kind: "context-compaction";
      id: string;
      createdAt: string;
      label: string;
      tokenCounts: ReturnType<typeof contextCompactionTokenCounts>;
      active: boolean;
      /** Replaces "Context compacted" when T3 Code compacted without being asked. */
      title?: string;
      /** The compaction finished, so `title` names it. */
      compacted?: true;
      failed?: true;
      /** The provider's reason, when a failed compaction gave one. */
      failure?: string;
    }
  | {
      kind: "message";
      id: string;
      createdAt: string;
      message: ChatMessage;
      projectedItem?: OrchestrationV2ProjectedTurnItem;
      showAssistantMeta: boolean;
      /** The footer moved to an assistant-meta row below this run's trailing rows. */
      assistantMetaBelow?: boolean;
      suppressEmptyResponse?: boolean;
      showAssistantCopyButton: boolean;
      assistantCopyStreaming: boolean;
      revertTurnCount?: number | undefined;
      /** Another of your messages follows directly, so the two sit closer together. */
      groupedWithNext?: boolean;
      /** Another of your messages sits directly above, so the joined corners tighten. */
      groupedWithPrevious?: boolean;
      /** Set when the message above is a steer too, so the label shows once. */
      continuesSteer?: boolean;
    }
  | {
      kind: "assistant-meta";
      projectedItem?: OrchestrationV2ProjectedTurnItem;
      id: string;
      createdAt: string;
      message: ChatMessage;
      showAssistantCopyButton: boolean;
      assistantCopyStreaming: boolean;
    }
  | {
      kind: "event";
      id: string;
      createdAt: string;
      projectedItem: OrchestrationV2ProjectedTurnItem;
      subagents?: ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
      agentDisclosure?: AgentDisclosure | undefined;
      resourceSummary?: boolean;
      /** On a stopped run's result, the thread whose agent asked for the stop. */
      stoppedBy?: OrchestrationV2ThreadReference | undefined;
    }
  | {
      kind: "proposed-plan";
      id: string;
      createdAt: string;
      proposedPlan: ProposedPlan;
    }
  | {
      kind: "html-render";
      id: string;
      createdAt: string;
      htmlRender: HtmlRenderReference;
    }
  | {
      kind: "sent-message";
      id: string;
      createdAt: string;
      text: string;
    }
  | {
      kind: "home-widget";
      id: string;
      createdAt: string;
      widgetId: string;
    }
  | {
      kind: "mcp-app";
      id: string;
      createdAt: string;
      sourceThreadId: ThreadId;
      itemId: TurnItemId;
      revision: string;
      mcpApp: McpAppReference;
    };

export interface StableMessagesTimelineRowsState {
  byId: ReadonlyMap<string, number>;
  result: MessagesTimelineRow[];
}

function workGroupId(timelineEntryId: string): string {
  return `work-group:${timelineEntryId}`;
}

function expandedWorkGroupRow(
  groupId: string,
  createdAt: string,
  groupedEntries: WorkLogEntry[],
): Extract<MessagesTimelineRow, { kind: "work" }> {
  return {
    kind: "work",
    id: `${groupId}:details`,
    createdAt,
    groupedEntries,
    isExpandedToolGroup: true,
  };
}

function viewedImagesRows(
  groupId: string,
  createdAt: string,
  groupedEntries: ReadonlyArray<WorkLogEntry>,
): Array<Extract<MessagesTimelineRow, { kind: "viewed-images" }>> {
  const images = workEntriesViewedImages(groupedEntries);
  return images.length === 0
    ? []
    : [{ kind: "viewed-images", id: `${groupId}:viewed-images`, createdAt, images }];
}

export function resolveAssistantMessageCopyState({
  text,
  showCopyButton,
  streaming,
}: {
  text: string | null;
  showCopyButton: boolean;
  streaming: boolean;
}) {
  const hasText = text !== null && text.trim().length > 0;
  const visible = showCopyButton && hasText && !streaming;
  return {
    text: hasText ? (visible ? renderCodexDirectivesForCopy(text) : text) : null,
    visible,
  };
}

function deriveTerminalAssistantMessageIds(timelineEntries: ReadonlyArray<TimelineEntry>) {
  const lastAssistantMessageIdByResponseKey = new Map<string, string>();
  let nullTurnResponseIndex = 0;

  for (const timelineEntry of timelineEntries) {
    if (timelineEntry.kind !== "message") {
      continue;
    }
    const { message } = timelineEntry;
    if (message.role === "user") {
      nullTurnResponseIndex += 1;
      continue;
    }
    if (
      message.role !== "assistant" ||
      (timelineEntry.projectedItem?.item.type === "assistant_message" &&
        timelineEntry.projectedItem.item.delivery === "async")
    ) {
      continue;
    }

    const responseKey = message.runId
      ? `turn:${message.runId}`
      : `unkeyed:${nullTurnResponseIndex}`;
    lastAssistantMessageIdByResponseKey.set(responseKey, message.id);
  }

  return new Set(lastAssistantMessageIdByResponseKey.values());
}

interface TurnFold {
  runId: RunId;
  anchorEntryId: string;
  createdAt: string;
  hiddenEntryIds: ReadonlySet<string>;
  /** Every entry in the segment, including the cards a fold never hides. */
  entryIds: ReadonlySet<string>;
  label: string;
}

interface SupersededAttemptFold {
  readonly deferredWorkItemIds: ReadonlyArray<string>;
  readonly runId: RunId;
  readonly attemptId: RunAttemptId;
  readonly anchorEntryId: string;
  readonly createdAt: string;
  readonly hiddenEntryIds: ReadonlySet<string>;
}

// Only an explicit final phase proves a reply cut short by steering was an answer.
function retainedAssistantReplyEntryIds(
  timelineEntries: ReadonlyArray<TimelineEntry>,
): ReadonlySet<string> {
  const replyEntryIds = new Set<string>();
  const lastOutputByAttemptId = new Map<RunAttemptId, TimelineEntry>();
  for (const entry of timelineEntries) {
    if (
      entry.kind === "message" &&
      entry.projectedItem?.item.type === "assistant_message" &&
      entry.projectedItem.item.phase === "final_answer"
    )
      replyEntryIds.add(entry.id);

    if (
      entry.attempt?.status !== "superseded" ||
      (entry.kind === "message" && entry.message.role === "user") ||
      (entry.kind === "work" &&
        (workEntryIsStandaloneNotice(entry.entry) || entry.entry.itemType === "notification")) ||
      (entry.kind !== "message" && entry.kind !== "work")
    ) {
      continue;
    }
    const previous = lastOutputByAttemptId.get(entry.attempt.id);
    const deferredEnd =
      previous?.kind === "work"
        ? previous.entry.projectedItem?.item.deferredWork?.lastOrdinal
        : undefined;
    const ordinal =
      entry.kind === "work"
        ? entry.entry.projectedItem?.item.ordinal
        : entry.kind === "message"
          ? entry.projectedItem?.item.ordinal
          : undefined;
    if (deferredEnd !== undefined && ordinal !== undefined && deferredEnd > ordinal) continue;
    lastOutputByAttemptId.set(entry.attempt.id, entry);
  }
  for (const entry of lastOutputByAttemptId.values()) {
    const item = entry.kind === "message" ? entry.projectedItem?.item : undefined;
    const supersededAt = entry.attempt?.completedAt ?? null;
    if (
      entry.kind === "message" &&
      !entry.message.streaming &&
      item?.type === "assistant_message" &&
      item.phase === undefined &&
      item.status === "completed" &&
      item.completedAt !== null &&
      supersededAt !== null &&
      DateTime.isLessThan(item.completedAt, supersededAt)
    ) {
      replyEntryIds.add(entry.id);
    }
  }
  return replyEntryIds;
}

function deriveSupersededAttemptFolds(
  timelineEntries: ReadonlyArray<TimelineEntry>,
  unfoldedRunIds: ReadonlySet<RunId>,
  liveSubagentEntryIds: ReadonlySet<string>,
  retainedReplyEntryIds: ReadonlySet<string>,
): ReadonlyMap<string, SupersededAttemptFold> {
  if (!timelineEntries.some((entry) => entry.attempt?.status === "superseded")) return new Map();
  const retainedAttemptIds = new Set(
    timelineEntries.flatMap((entry) =>
      entry.attempt !== undefined && retainedReplyEntryIds.has(entry.id) ? [entry.attempt.id] : [],
    ),
  );
  const entriesByAttemptId = new Map<RunAttemptId, TimelineEntry[]>();
  for (const entry of timelineEntries) {
    if (
      entry.attempt?.status !== "superseded" ||
      retainedAttemptIds.has(entry.attempt.id) ||
      unfoldedRunIds.has(entry.attempt.runId) ||
      (entry.kind === "message" && entry.message.role === "user") ||
      (entry.kind === "event" && entry.projectedItem.item.type === "handoff") ||
      entry.kind === "html-render" ||
      entry.kind === "home-widget" ||
      entry.kind === "mcp-app" ||
      entry.kind === "sent-message" ||
      timelineEntryIsPersistentResourceCard(entry) ||
      liveSubagentEntryIds.has(entry.id) ||
      (entry.kind === "work" && workEntryIsStandaloneNotice(entry.entry))
    ) {
      continue;
    }
    const entries = entriesByAttemptId.get(entry.attempt.id) ?? [];
    entries.push(entry);
    entriesByAttemptId.set(entry.attempt.id, entries);
  }

  const foldsByAnchorEntryId = new Map<string, SupersededAttemptFold>();
  for (const entries of entriesByAttemptId.values()) {
    const firstEntry = entries[0];
    const attempt = firstEntry?.attempt;
    if (firstEntry === undefined || attempt === undefined) continue;
    foldsByAnchorEntryId.set(firstEntry.id, {
      deferredWorkItemIds: entries.flatMap((entry) =>
        entry.kind === "work" && entry.entry.projectedItem?.item.deferredWork
          ? [String(entry.entry.projectedItem.sourceItemId)]
          : [],
      ),
      runId: attempt.runId,
      attemptId: attempt.id,
      anchorEntryId: firstEntry.id,
      createdAt: firstEntry.createdAt,
      hiddenEntryIds: new Set(entries.map((entry) => entry.id)),
    });
  }
  return foldsByAnchorEntryId;
}

// After send, the previous turn stays active until the server creates its replacement.
function deriveUnsettledRunId(
  latestRun: TimelineLatestRun | null,
  runningRunId: RunId | null = null,
): RunId | null {
  if (runningRunId !== null) return runningRunId;
  if (!latestRun) {
    return null;
  }
  const isSettled =
    latestRun.completedAt !== null &&
    latestRun.status !== "running" &&
    latestRun.status !== "starting" &&
    latestRun.status !== "waiting";
  return isSettled ? null : latestRun.runId;
}

// Keep small live batches visible when their launching turn settles.
function liveSubagentCardEntryIds(entries: ReadonlyArray<TimelineEntry>): ReadonlySet<string> {
  const visible = new Set<string>();
  let batch: Array<Extract<TimelineEntry, { kind: "event" }>> = [];
  const flush = () => {
    if (batch.length === 0) return;
    if (
      batch.length <= INLINE_AGENT_LIMIT &&
      batch.some((entry) => isLiveSubagentTurnItem(entry.projectedItem.item))
    ) {
      for (const entry of batch) visible.add(entry.id);
    }
    batch = [];
  };
  for (const entry of entries) {
    if (entry.kind !== "event" || entry.projectedItem.item.type !== "subagent") {
      flush();
      continue;
    }
    const item = entry.projectedItem.item;
    const previous = batch.at(-1)?.projectedItem.item;
    if (
      previous !== undefined &&
      (previous.runId !== item.runId || previous.providerTurnId !== item.providerTurnId)
    ) {
      flush();
    }
    batch.push(entry);
  }
  flush();
  return visible;
}

function timelineEntryFoldRunId(entry: TimelineEntry, runlessKey: RunId | null): RunId | null {
  if (entry.kind === "work" && workEntryIsStandaloneNotice(entry.entry)) return null;
  if (entry.kind === "message" && entry.message.role === "assistant") {
    return entry.message.runId ?? runlessKey;
  }
  if (entry.kind === "work") {
    return entry.entry.runId ?? runlessKey;
  }
  if (
    entry.kind === "event" &&
    (timelineEntryIsPersistentResourceCard(entry) || entry.projectedItem.item.type === "subagent")
  ) {
    return entry.projectedItem.item.runId ?? runlessKey;
  }
  return null;
}

function timelineEntryIsSteer(entry: TimelineEntry): boolean {
  return (
    entry.kind === "message" &&
    entry.message.role === "user" &&
    (entry.message.inputIntent === "steer" ||
      entry.message.inputIntent === "promoted_queued_to_steer")
  );
}

export function timelineEntryStartsResponse(entry: TimelineEntry): boolean {
  return (
    (entry.kind === "message" && entry.message.role === "user" && !timelineEntryIsSteer(entry)) ||
    (entry.kind === "work" && entry.entry.itemType === "notification")
  );
}

function timelineEntryEnd(entry: TimelineEntry): string {
  if (entry.kind === "message") return entry.message.updatedAt;
  // Work cut short by Stop or a restart ends when it stopped, not when it started.
  const item = entry.kind === "work" ? entry.entry.projectedItem?.item : undefined;
  if (!item?.completedAt || (item.status !== "interrupted" && item.status !== "cancelled")) {
    return entry.createdAt;
  }
  return maxIsoTimestamp(entry.createdAt, DateTime.formatIso(item.completedAt)) ?? entry.createdAt;
}

function timelineEntryIsCompaction(entry: TimelineEntry): boolean {
  return entry.kind === "work" && entry.entry.sourceActivityKind === "context-compaction";
}

function responseBoundaryRunId(entry: TimelineEntry): RunId | null {
  if (entry.kind === "message") return entry.message.runId ?? null;
  if (entry.kind === "work") return entry.entry.runId ?? null;
  return null;
}

// Group promptless restarts under the initiating prompt until settled.
function lastResponseBoundaryIndex(timelineEntries: ReadonlyArray<TimelineEntry>): number {
  return timelineEntries.findLastIndex((entry, index) => {
    if (!timelineEntryStartsResponse(entry)) return false;
    // A report delivered during a turn doesn't start a new response. A wake after the answer does.
    if (entry.kind !== "work" || !isCommandCompletion(entry.entry.structuredPayload)) return true;
    const previous = timelineEntries[index - 1];
    return !previous || responseBoundaryRunId(previous) !== entry.entry.runId;
  });
}

function deriveActiveVisualResponseRunIds(input: {
  timelineEntries: ReadonlyArray<TimelineEntry>;
  unsettledRunId: RunId | null;
  isWorking: boolean;
}): ReadonlySet<RunId> {
  const runIds = new Set<RunId>();
  if (input.unsettledRunId === null) {
    return runIds;
  }

  runIds.add(input.unsettledRunId);
  if (!input.isWorking) {
    return runIds;
  }

  const latestResponseBoundaryIndex = lastResponseBoundaryIndex(input.timelineEntries);
  for (
    let index = latestResponseBoundaryIndex + 1;
    index < input.timelineEntries.length;
    index += 1
  ) {
    const runId = timelineEntryRunId(input.timelineEntries[index]!);
    if (runId !== null) {
      runIds.add(runId);
    }
  }
  return runIds;
}

function timelineEntryFailedItem(entry: TimelineEntry) {
  const item =
    entry.kind === "event"
      ? entry.projectedItem.item
      : entry.kind === "work"
        ? entry.entry.projectedItem?.item
        : null;
  return item?.type === "error" && item.status === "failed" && item.parentItemId === null
    ? item
    : null;
}

function failedTimelineRunIds(
  entries: ReadonlyArray<TimelineEntry>,
  latestRun: TimelineLatestRun | null,
) {
  const failed = new Set<RunId>();
  if (latestRun?.status === "failed") failed.add(latestRun.runId);
  for (const entry of entries) {
    const runId = timelineEntryFailedItem(entry)?.runId;
    if (runId) failed.add(runId);
  }
  return failed;
}

function isBlankSettledReply(message: ChatMessage): boolean {
  return (
    message.role === "assistant" &&
    !message.streaming &&
    (message.attachments?.length ?? 0) === 0 &&
    !/\S/.test(message.text)
  );
}

/** A settled empty reply says nothing once its run has a real one. */
function withoutSupersededBlankReplies(
  timelineEntries: ReadonlyArray<TimelineEntry>,
): ReadonlyArray<TimelineEntry> {
  const isBlank = (entry: TimelineEntry) =>
    entry.kind === "message" && isBlankSettledReply(entry.message);
  if (!timelineEntries.some(isBlank)) return timelineEntries;
  const answeredRunIds = new Set<RunId>();
  for (const entry of timelineEntries) {
    if (
      entry.kind === "message" &&
      entry.message.role === "assistant" &&
      entry.message.runId != null &&
      !isBlank(entry)
    ) {
      answeredRunIds.add(entry.message.runId);
    }
  }
  const kept = timelineEntries.filter(
    (entry) =>
      entry.kind !== "message" ||
      entry.message.runId == null ||
      !answeredRunIds.has(entry.message.runId) ||
      !isBlank(entry),
  );
  return kept.length === timelineEntries.length ? timelineEntries : kept;
}

function timelineEntryToTurnFoldReplyEntry(entry: TimelineEntry): TurnFoldReplyEntry | null {
  if (entry.kind === "message" && entry.message.role === "assistant") {
    if (isBlankSettledReply(entry.message)) return null;
    const assistantItem =
      entry.projectedItem?.item.type === "assistant_message" ? entry.projectedItem.item : undefined;
    return {
      kind: "assistant",
      id: entry.id,
      text: entry.message.text,
      hasAttachments: (entry.message.attachments?.length ?? 0) > 0,
      phase: assistantItem?.phase,
      delivery: assistantItem?.delivery,
    };
  }
  if (entry.kind === "work") {
    if (entry.entry.questionAnswer !== undefined) return { kind: "question-answer" };
    if (entry.entry.itemType === "reasoning") return { kind: "reasoning" };
    return turnItemFoldReplyEntry(entry.entry.projectedItem?.item);
  }
  return turnItemFoldReplyEntry(entry.kind === "event" ? entry.projectedItem.item : undefined);
}

interface TurnGroup {
  entries: Array<TimelineEntry>;
  /** An imported V1 turn, keyed by its prompt instead of a run. */
  runless: boolean;
  // Entry timestamps omit startup and can collapse steered turns to an instant.
  startBoundary: string | null;
  anchorEntryId: string;
  /**
   * Each steer after the turn has produced output starts a new segment at
   * this index into `entries`, so the steer sits between the work it split.
   */
  steerSegments: Array<{ startIndex: number; steer: TimelineEntry }>;
  /** Each wake run folded into this turn starts at this index into `entries`. */
  wakeSegments: Array<{ startIndex: number; runId: RunId }>;
  /** Every folded wake notice's index into `entries`; one wake run can take several. */
  wakeNoticeIndexes: Set<number>;
}

/**
 * Groups each turn's output under the run it folds with. `foldRunId` picks the
 * entries that take part. Also returns the last prompt's runless key.
 */
function groupTimelineEntriesByTurn(
  timelineEntries: ReadonlyArray<TimelineEntry>,
  foldRunId: (
    entry: TimelineEntry,
    runlessKey: RunId | null,
    responseKey: RunId | null,
  ) => RunId | null = timelineEntryFoldRunId,
  separateWakeRunIds: ReadonlySet<RunId> = new Set(),
  foldBackgroundUpdates = false,
) {
  const promptIndexByRunId = new Map<RunId, number>();
  for (const [index, entry] of timelineEntries.entries()) {
    if (!timelineEntryStartsResponse(entry)) continue;
    const runId = responseBoundaryRunId(entry);
    if (runId !== null && !promptIndexByRunId.has(runId)) promptIndexByRunId.set(runId, index);
  }
  const groupsByRunId = new Map<RunId, TurnGroup>();
  // Key runless responses per prompt to prevent V2 runs unfolding imported turns.
  let runlessKey: RunId | null = null;
  let responseKey: RunId | null = null;
  let pendingBoundary: { createdAt: string; anchorEntryId: string } | null = null;
  const wakeTargetByRunId = new Map<RunId, RunId>();
  const wakeEntryIds = new Set<string>();
  const completedWakeIds = new Set<string>();
  const wakes = createSubagentWakeMatcher();
  let previousKey: RunId | null = null;
  for (const [index, entry] of timelineEntries.entries()) {
    const wake =
      entry.kind === "work" && entry.entry.itemType === "notification" ? entry.entry : null;
    if (
      previousKey !== null &&
      wake?.runId != null &&
      wake.runId !== previousKey &&
      !separateWakeRunIds.has(wake.runId) &&
      (wakes.matches(wake.projectedItem?.item, previousKey) ||
        (foldBackgroundUpdates &&
          groupsByRunId.has(previousKey) &&
          isMonitorWake(wake.projectedItem?.item)))
    ) {
      wakeTargetByRunId.set(wake.runId, previousKey);
      wakeEntryIds.add(entry.id);
      // The launching turn already shows the result for every matched task.
      const item = wake.projectedItem?.item;
      if (
        item?.type === "notification" &&
        item.outcome === "completed" &&
        item.source.kind === "delegated_task"
      ) {
        completedWakeIds.add(entry.id);
      }
    } else if (timelineEntryStartsResponse(entry)) {
      const nextEntry = timelineEntries[index + 1];
      pendingBoundary = nextEntry
        ? { createdAt: entry.createdAt, anchorEntryId: nextEntry.id }
        : null;
      const boundaryRunId = responseBoundaryRunId(entry);
      runlessKey = boundaryRunId == null ? RunId.make(`runless:${entry.id}`) : null;
      responseKey = boundaryRunId ?? runlessKey;
      previousKey =
        (foldBackgroundUpdates && responseKey !== null
          ? wakeTargetByRunId.get(responseKey)
          : undefined) ?? responseKey;
      continue;
    }
    if (entry.kind === "message" && timelineEntryIsSteer(entry)) {
      const ownSteerRunId = entry.message.runId ?? responseKey;
      const steerRunId =
        ownSteerRunId === null ? null : (wakeTargetByRunId.get(ownSteerRunId) ?? ownSteerRunId);
      const group = steerRunId === null ? undefined : groupsByRunId.get(steerRunId);
      if (group !== undefined && group.entries.length > 0) {
        // Back-to-back steers split once, after the last of them.
        if (group.steerSegments.at(-1)?.startIndex === group.entries.length) {
          group.steerSegments.pop();
        }
        group.steerSegments.push({ startIndex: group.entries.length, steer: entry });
      }
      continue;
    }
    const ownRunId = foldRunId(entry, runlessKey, responseKey);
    if (!ownRunId) {
      continue;
    }
    // Resumed subagents keep their position and fold with their original turn.
    const resolvedRunId =
      responseKey !== null && (promptIndexByRunId.get(ownRunId) ?? -1) > index
        ? responseKey
        : ownRunId;
    const runId = wakeTargetByRunId.get(resolvedRunId) ?? resolvedRunId;
    if (entry.kind === "event") wakes.record(entry.projectedItem.item, runId);
    previousKey = runId;
    let group = groupsByRunId.get(runId);
    if (!group) {
      group = {
        entries: [],
        runless: runId === runlessKey,
        startBoundary: pendingBoundary?.createdAt ?? null,
        anchorEntryId: pendingBoundary?.anchorEntryId ?? entry.id,
        steerSegments: [],
        wakeSegments: [],
        wakeNoticeIndexes: new Set(),
      };
      pendingBoundary = null;
      groupsByRunId.set(runId, group);
    }
    if (resolvedRunId !== runId && group.wakeSegments.at(-1)?.runId !== resolvedRunId) {
      group.wakeSegments.push({ startIndex: group.entries.length, runId: resolvedRunId });
    }
    if (wakeEntryIds.has(entry.id)) group.wakeNoticeIndexes.add(group.entries.length);
    group.entries.push(entry);
  }
  return { groupsByRunId, runlessKey, completedWakeIds };
}

function turnGroupIsStreaming(group: TurnGroup): boolean {
  return group.entries.some((entry) => entry.kind === "message" && entry.message.streaming);
}

/**
 * Replies the shared fold rules keep visible in settled turns, with `answerIds`
 * that no newer update replaced. Pass the entries before tool visibility
 * filtering: hidden tools still count as work.
 */
function deriveFoldRetainedAssistantEntryIds(
  timelineEntries: ReadonlyArray<TimelineEntry>,
  separateWakeRunIds?: ReadonlySet<RunId>,
  answerIds?: ReadonlySet<string>,
  foldBackgroundUpdates = false,
): ReadonlySet<string> {
  // Cards and events that never fold are still work in the response they sit in.
  const { groupsByRunId } = groupTimelineEntriesByTurn(
    // The mobile feed drops delegate calls too, so both clients count the same work.
    foldBackgroundUpdates ? withoutSubagentDelegationRows(timelineEntries) : timelineEntries,
    (entry, runlessKey, responseKey) =>
      timelineEntryFoldRunId(entry, runlessKey) ??
      (entry.kind === "work" || entry.kind === "message" ? null : responseKey),
    separateWakeRunIds,
    foldBackgroundUpdates,
  );
  const retained = new Set(answerIds);
  for (const group of groupsByRunId.values()) {
    if (turnGroupIsStreaming(group)) continue;
    const steerIndexes = new Set(group.steerSegments.map((segment) => segment.startIndex));
    const wakeIndexes = foldBackgroundUpdates
      ? group.wakeNoticeIndexes
      : new Set(group.wakeSegments.map((segment) => segment.startIndex));
    const replies: TurnFoldReplyEntry[] = [];
    for (let index = 0; index <= group.entries.length; index += 1) {
      if (steerIndexes.has(index)) replies.push({ kind: "steer" });
      if (wakeIndexes.has(index)) {
        replies.push({ kind: foldBackgroundUpdates ? "background-wake" : "wake" });
      }
      const entry = group.entries[index];
      const reply = entry === undefined ? null : timelineEntryToTurnFoldReplyEntry(entry);
      if (reply !== null) replies.push(reply);
    }
    const superseded = foldBackgroundUpdates
      ? selectSupersededTurnFoldUpdateIds(replies)
      : undefined;
    for (const id of superseded ?? []) retained.delete(id);
    for (const id of selectRetainedTurnFoldAssistantIds(replies, undefined, superseded)) {
      retained.add(id);
    }
  }
  return retained;
}

function deriveStandaloneTrailingWorkEntryIds(input: {
  turnGroups: ReturnType<typeof groupTimelineEntriesByTurn>;
  terminalAssistantMessageIds: ReadonlySet<string>;
  unfoldedRunIds: ReadonlySet<RunId>;
  runlessWorkActive: boolean;
}): ReadonlySet<string> {
  const standaloneIds = new Set<string>();
  for (const [runId, group] of input.turnGroups.groupsByRunId) {
    if (
      input.unfoldedRunIds.has(runId) ||
      (input.runlessWorkActive && runId === input.turnGroups.runlessKey) ||
      turnGroupIsStreaming(group)
    ) {
      continue;
    }
    const terminalEntryIndex = group.entries.findLastIndex(
      (entry) =>
        entry.kind === "message" && input.terminalAssistantMessageIds.has(entry.message.id),
    );
    if (terminalEntryIndex < 0) continue;
    for (let index = terminalEntryIndex + 1; index < group.entries.length; index += 1) {
      const entry = group.entries[index]!;
      if (
        entry.kind === "work" &&
        !timelineEntryIsCompaction(entry) &&
        !workEntryIsFoldableTrailingActivity(entry.entry)
      ) {
        standaloneIds.add(entry.id);
      }
    }
  }
  return standaloneIds;
}

/** Wakes that keep their own response: the one still answering, and a latest run that did not complete. */
function separateSubagentWakeRunIds(
  latestRun: TimelineLatestRun | null,
  unfoldedRunIds: ReadonlySet<RunId>,
): ReadonlySet<RunId> {
  if (latestRun === null || latestRun.status === "completed") return unfoldedRunIds;
  return new Set(unfoldedRunIds).add(latestRun.runId);
}

function deriveTurnFolds(input: {
  timelineEntries: ReadonlyArray<TimelineEntry>;
  turnGroups?: ReturnType<typeof groupTimelineEntriesByTurn>;
  terminalAssistantMessageIds: ReadonlySet<string>;
  latestRun: TimelineLatestRun | null;
  cutOffRun?: CutOffRun | undefined;
  unfoldedRunIds: ReadonlySet<RunId>;
  runlessWorkActive: boolean;
  liveSubagentEntryIds: ReadonlySet<string>;
  retainedAssistantReplyEntryIds: ReadonlySet<string>;
  foldBackgroundUpdates: boolean;
  resolve: MessageResolver;
}): ReadonlyMap<string, TurnFold> {
  const interruptedRunIds = new Set<RunId>();
  // Interrupt events stay out of turn groups, but a stopped turn ran until its stop landed.
  const stoppedAtByRunId = new Map<RunId, string>();
  for (const entry of input.timelineEntries) {
    if (
      entry.kind === "event" &&
      entry.projectedItem.item.runId !== null &&
      (entry.projectedItem.item.type === "run_interrupt_request" ||
        entry.projectedItem.item.type === "run_interrupt_result")
    ) {
      const { runId } = entry.projectedItem.item;
      interruptedRunIds.add(runId);
      if (entry.projectedItem.item.type === "run_interrupt_result") {
        stoppedAtByRunId.set(
          runId,
          maxIsoTimestamp(stoppedAtByRunId.get(runId) ?? null, entry.createdAt) ?? entry.createdAt,
        );
      }
    }
  }
  const { groupsByRunId, runlessKey } =
    input.turnGroups ??
    groupTimelineEntriesByTurn(
      input.timelineEntries,
      undefined,
      separateSubagentWakeRunIds(input.latestRun, input.unfoldedRunIds),
      input.foldBackgroundUpdates,
    );

  const foldsByAnchorEntryId = new Map<string, TurnFold>();
  for (const [runId, group] of groupsByRunId) {
    if (
      input.unfoldedRunIds.has(runId) ||
      // A stopped run stays itemized only until a newer run starts.
      (interruptedRunIds.has(runId) &&
        (input.latestRun === null || input.latestRun.runId === runId)) ||
      (input.runlessWorkActive && runId === runlessKey)
    ) {
      continue;
    }
    if (turnGroupIsStreaming(group)) {
      continue;
    }
    const hiddenEntryIds = new Set<string>();
    const terminalEntry = group.entries.findLast(
      (entry): entry is Extract<TimelineEntry, { kind: "message" }> =>
        entry.kind === "message" && input.terminalAssistantMessageIds.has(entry.message.id),
    );
    const terminalEntryIndex = terminalEntry
      ? group.entries.indexOf(terminalEntry)
      : group.entries.length;
    // Folded dividers lose their place in the turn, so only the latest stays visible.
    const visibleCompactionId = group.entries.findLast(timelineEntryIsCompaction)?.id;
    for (const [index, entry] of group.entries.entries()) {
      if (entry === terminalEntry) {
        continue;
      }
      const isCompaction = timelineEntryIsCompaction(entry);
      const isFoldableTrailingActivity =
        entry.kind === "work" && workEntryIsFoldableTrailingActivity(entry.entry);
      if (!isCompaction && index > terminalEntryIndex && !isFoldableTrailingActivity) {
        continue;
      }
      if (
        entry.id === visibleCompactionId ||
        timelineEntryIsPersistentResourceCard(entry) ||
        input.liveSubagentEntryIds.has(entry.id) ||
        input.retainedAssistantReplyEntryIds.has(entry.id)
      ) {
        continue;
      }
      if (timelineEntryFailedItem(entry) !== null) continue;
      if (
        entry.kind === "work" &&
        entry.entry.itemType === "notification" &&
        (entry.entry.runId === runId ||
          // A wake that ended without a reply is still the newest update.
          (input.foldBackgroundUpdates &&
            (terminalEntry === undefined || index > terminalEntryIndex)))
      ) {
        continue;
      }
      if (entry.kind === "work" && entry.entry.questionAnswer !== undefined) continue;
      hiddenEntryIds.add(entry.id);
    }
    if (hiddenEntryIds.size === 0) {
      continue;
    }
    const hidesNonCompactionWork = (entries: ReadonlyArray<TimelineEntry>) =>
      entries.some((entry) => hiddenEntryIds.has(entry.id) && !timelineEntryIsCompaction(entry));
    if (!hidesNonCompactionWork(group.entries)) {
      continue;
    }

    const firstEntry = group.entries[0];
    const lastEntry = group.entries.at(-1);
    if (!firstEntry || !lastEntry) {
      continue;
    }

    const isStoppedTurn =
      interruptedRunIds.has(runId) ||
      (input.latestRun?.runId === runId && input.latestRun.status === "interrupted");
    // A turn cut short by a steer leaves trailing work entries behind its
    // terminal message — take whichever ended last. A subagent card after it was
    // spawned by background work once the turn settled, so it adds no turn time.
    const lateSubagentIds = new Set(
      group.entries.flatMap((entry, index) =>
        index > terminalEntryIndex &&
        entry.kind === "event" &&
        entry.projectedItem.item.type === "subagent"
          ? [entry.id]
          : [],
      ),
    );
    const lastTurnEntry =
      group.entries.findLast((entry) => !lateSubagentIds.has(entry.id)) ?? lastEntry;
    const stoppedAt = stoppedAtByRunId.get(runId) ?? null;
    const lastWorkEnd = timelineEntryEnd(lastTurnEntry);
    const lastEntryEnd = maxIsoTimestamp(lastWorkEnd, stoppedAt) ?? lastWorkEnd;
    const turnEnd =
      maxIsoTimestamp(terminalEntry?.message.updatedAt ?? null, lastEntryEnd) ?? lastEntryEnd;
    const cutOffStart = input.cutOffRun?.id === runId && input.cutOffRun.startedAt;
    const firstStart = cutOffStart ? DateTime.formatIso(cutOffStart) : firstEntry.createdAt;
    // Wake runs folded into this turn count their own time, not the wait before them.
    const runSpans = [
      { runId, startIndex: 0, start: group.startBoundary ?? firstStart },
      ...group.wakeSegments.map((segment) => ({
        ...segment,
        start: group.entries[segment.startIndex]?.createdAt ?? firstEntry.createdAt,
      })),
    ];
    const elapsedMs = runSpans.reduce<number | null>((total, span, index) => {
      const latestRun = input.latestRun;
      const nextStartIndex = runSpans[index + 1]?.startIndex;
      const spanMs =
        latestRun?.runId === span.runId && latestRun.startedAt && latestRun.completedAt
          ? computeElapsedMs(latestRun.startedAt, latestRun.completedAt)
          : computeElapsedMs(
              span.start,
              nextStartIndex === undefined
                ? turnEnd
                : (group.entries
                    .slice(span.startIndex, nextStartIndex)
                    .filter((entry) => !lateSubagentIds.has(entry.id))
                    .map(timelineEntryEnd)
                    .reduce<string | null>(maxIsoTimestamp, null) ?? span.start),
            );
      return total === null || spanMs === null ? null : total + spanMs;
    }, 0);
    const { resolve } = input;
    const duration = elapsedMs !== null ? formatWholeSecondsDuration(elapsedMs, resolve) : null;
    const label = isStoppedTurn
      ? duration
        ? resolve(msg`You stopped after ${{ duration }}`)
        : resolve(msg("You stopped this response"))
      : duration
        ? resolve(msg`Worked for ${{ duration }}`)
        : resolve(msg("Worked"));

    // The top row keeps the whole turn's time, steers included. Work after a
    // steer folds under its own row below that steer, keyed apart from the run
    // so each segment opens on its own.
    const segmentHiddenIds = (entries: ReadonlyArray<TimelineEntry>) =>
      new Set(entries.flatMap((entry) => (hiddenEntryIds.has(entry.id) ? [entry.id] : [])));
    const firstSegment = group.entries.slice(0, group.steerSegments[0]?.startIndex);
    foldsByAnchorEntryId.set(group.anchorEntryId, {
      runId,
      anchorEntryId: group.anchorEntryId,
      createdAt: group.startBoundary ?? firstEntry.createdAt,
      hiddenEntryIds: segmentHiddenIds(firstSegment),
      entryIds: new Set(firstSegment.map((entry) => entry.id)),
      label,
    });
    for (const [index, { startIndex, steer }] of group.steerSegments.entries()) {
      const entries = group.entries.slice(startIndex, group.steerSegments[index + 1]?.startIndex);
      const anchorEntry = entries[0];
      if (anchorEntry === undefined || !hidesNonCompactionWork(entries)) continue;
      const segmentMs = computeElapsedMs(
        steer.createdAt,
        entries
          .filter((entry) => !lateSubagentIds.has(entry.id))
          .map(timelineEntryEnd)
          .reduce<string | null>(
            maxIsoTimestamp,
            index === group.steerSegments.length - 1 ? stoppedAt : null,
          ) ?? steer.createdAt,
      );
      foldsByAnchorEntryId.set(anchorEntry.id, {
        runId: RunId.make(`${runId}:steer:${steer.id}`),
        anchorEntryId: anchorEntry.id,
        createdAt: steer.createdAt,
        hiddenEntryIds: segmentHiddenIds(entries),
        entryIds: new Set(entries.map((entry) => entry.id)),
        label:
          segmentMs !== null
            ? resolve(
                msg`Continued for ${{ duration: formatWholeSecondsDuration(segmentMs, resolve) }}`,
              )
            : resolve(msg("Continued")),
      });
    }
  }
  return foldsByAnchorEntryId;
}

type MessageTimelineRow = Extract<MessagesTimelineRow, { kind: "message" }>;
type AssistantMetaTimelineRow = Extract<MessagesTimelineRow, { kind: "assistant-meta" }>;

function assistantMetaRunId(row: MessageTimelineRow) {
  if (row.message.role !== "assistant" || !row.showAssistantMeta) return null;
  return row.message.runId ?? null;
}

function isFailedErrorEntry(entry: WorkLogEntry): boolean {
  return entry.projectedItem?.item.type === "error" && entry.projectedItem.item.status === "failed";
}

function workRowShowsToolGroup(row: Extract<MessagesTimelineRow, { kind: "work" }>): boolean {
  return (
    !row.isExpandedToolGroup &&
    row.groupedEntries.some((entry) => workLogEntryIsToolLike(entry) || isFailedErrorEntry(entry))
  );
}

/** How a row after an assistant message relates to that message's run. */
function trailingRunRowMatch(
  row: MessagesTimelineRow,
  runId: RunId,
): "tool-group" | "run-work" | "other" {
  switch (row.kind) {
    case "work-toggle":
      return row.runId === runId ? "tool-group" : "other";
    case "event":
      return (row.resourceSummary || row.projectedItem.item.type === "run_interrupt_result") &&
        row.projectedItem.item.runId === runId
        ? "tool-group"
        : "other";
    case "work":
      if (!row.groupedEntries.some((entry) => entry.runId === runId)) return "other";
      return workRowShowsToolGroup(row) ? "tool-group" : "run-work";
    default:
      return "other";
  }
}

/** Index of the last run row after the message once a tool group has appeared, or -1. */
function lastTrailingToolGroupIndex(
  rows: ReadonlyArray<MessagesTimelineRow>,
  messageIndex: number,
  runId: RunId,
): number {
  let lastIndex = -1;
  let hasToolGroup = false;
  for (let index = messageIndex + 1; index < rows.length; index += 1) {
    const candidate = rows[index];
    if (!candidate || candidate.kind === "message") break;
    const match = trailingRunRowMatch(candidate, runId);
    if (match === "tool-group") hasToolGroup = true;
    if (match !== "other" && hasToolGroup) lastIndex = index;
  }
  return lastIndex;
}

function assistantMetaRowAfter(
  row: MessageTimelineRow,
  anchor: MessagesTimelineRow | undefined,
): AssistantMetaTimelineRow {
  return {
    kind: "assistant-meta",
    id: `assistant-meta:${row.message.id}`,
    ...(row.projectedItem === undefined ? {} : { projectedItem: row.projectedItem }),
    createdAt: anchor?.createdAt ?? row.message.updatedAt,
    message: row.message,
    showAssistantCopyButton: row.showAssistantCopyButton,
    assistantCopyStreaming: row.assistantCopyStreaming,
  };
}

function attachTrailingToolGroupsToAssistant(
  rows: ReadonlyArray<MessagesTimelineRow>,
): ReadonlyArray<MessagesTimelineRow> {
  const messageRowsWithoutMeta = new Set<string>();
  const metaRowsAfterIndex = new Map<number, AssistantMetaTimelineRow>();

  for (const [messageIndex, row] of rows.entries()) {
    if (row.kind !== "message") continue;
    const runId = assistantMetaRunId(row);
    if (runId === null) continue;
    const lastTrailingWorkIndex = lastTrailingToolGroupIndex(rows, messageIndex, runId);
    if (lastTrailingWorkIndex < 0) continue;
    messageRowsWithoutMeta.add(row.id);
    metaRowsAfterIndex.set(
      lastTrailingWorkIndex,
      assistantMetaRowAfter(row, rows[lastTrailingWorkIndex]),
    );
  }

  if (metaRowsAfterIndex.size === 0) return rows;

  const result: MessagesTimelineRow[] = [];
  for (const [index, row] of rows.entries()) {
    if (row.kind === "message" && messageRowsWithoutMeta.has(row.id)) {
      result.push({
        ...row,
        showAssistantMeta: false,
        showAssistantCopyButton: false,
        assistantMetaBelow: true,
      });
    } else {
      result.push(row);
    }
    const metaRow = metaRowsAfterIndex.get(index);
    if (metaRow) {
      result.push(metaRow);
    }
  }
  return result;
}

// Hide delegation rows only when task ids identify durable child cards; prompts can repeat.
function withoutSubagentDelegationRows(entries: ReadonlyArray<TimelineEntry>) {
  const childrenByRun = new Map<RunId, Set<string>>();
  for (const entry of entries) {
    if (entry.kind !== "event" || entry.projectedItem.item.type !== "subagent") continue;
    const item = entry.projectedItem.item;
    if (item.origin !== "app_owned" || item.runId === null) continue;
    const children = childrenByRun.get(item.runId) ?? new Set<string>();
    children.add(item.subagentId);
    childrenByRun.set(item.runId, children);
  }
  if (childrenByRun.size === 0) return entries;

  return entries.filter((entry) => {
    if (entry.kind !== "work" || workEntryDisplayIndicatesToolFailure(entry.entry)) return true;
    const item = entry.entry.projectedItem?.item ?? entry.entry.structuredPayload;
    if (
      item?.type !== "dynamic_tool" ||
      item.runId === null ||
      (item.status !== "running" && item.status !== "completed") ||
      resolveT3McpToolDefinition(item.toolName)?.summaryAction !== "delegate"
    )
      return true;
    const output = compactDynamicToolOutput(item.output);
    if (output?.isError) return true;
    if (output?.taskId !== undefined) {
      return !childrenByRun.get(item.runId)?.has(output.taskId);
    }
    return true;
  });
}

const supersededReasoningEntries = new WeakMap<TimelineEntry, TimelineEntry>();

function settleSupersededReasoning(entries: ReadonlyArray<TimelineEntry>) {
  return entries.map((entry, index) => {
    if (
      index === entries.length - 1 ||
      entry.kind !== "work" ||
      entry.entry.itemType !== "reasoning" ||
      entry.entry.toolLifecycleStatus !== "inProgress"
    ) {
      return entry;
    }
    let settled = supersededReasoningEntries.get(entry);
    if (!settled) {
      settled = { ...entry, entry: { ...entry.entry, toolLifecycleStatus: "completed" } };
      supersededReasoningEntries.set(entry, settled);
    }
    return settled;
  });
}

function workShownAsFinalAnswerOnly(
  entry: TimelineEntry,
  pendingApprovalRequestIds: ReadonlySet<RuntimeRequestId> | undefined,
): boolean {
  if (entry.kind === "event") return entry.projectedItem.item.type !== "subagent";
  if (entry.kind !== "work") return true;
  const work = entry.entry;
  const item = work.projectedItem?.item;
  return (
    (item?.type === "approval_request" &&
      pendingApprovalRequestIds?.has(item.requestId) === true) ||
    work.questionAnswer !== undefined ||
    timelineEntryIsCompaction(entry) ||
    timelineEntryStartsResponse(entry) ||
    work.tone === "error" ||
    work.sourceActivityKind === "runtime.error" ||
    isCodexRetryNotice(item) ||
    (work.itemType === "error" && work.toolLifecycleStatus !== "completed")
  );
}

function deriveInFlightSteerAnswerIds(entries: ReadonlyArray<TimelineEntry>): ReadonlySet<string> {
  const ids = new Set<string>();
  let awaitingReply = false;
  let candidate: string | null = null;
  for (const entry of entries) {
    if (entry.kind === "work" && entry.entry.itemType === "reasoning") continue;
    const reply = entry.kind === "message" && entry.message.role === "assistant" ? entry : null;
    if (candidate !== null && reply !== null) ids.add(candidate);
    candidate = null;
    if (timelineEntryIsSteer(entry)) {
      awaitingReply = true;
    } else if (entry.kind === "message" && entry.message.role === "user") {
      awaitingReply = false;
    } else if (reply !== null && awaitingReply) {
      candidate = reply.message.id;
      awaitingReply = false;
    }
  }
  return ids;
}

export function liveAnswerPreview(entries: ReadonlyArray<TimelineEntry>): string | null {
  const boundary = lastResponseBoundaryIndex(entries);
  for (let index = entries.length - 1; index > boundary; index -= 1) {
    const entry = entries[index]!;
    const text =
      entry.kind === "message" && entry.message.role === "assistant"
        ? entry.message.text
        : entry.kind === "work" && entry.entry.itemType === "reasoning"
          ? (entry.entry.detail ?? "")
          : "";
    if (!text) continue;
    const line = liveThoughtLine(text);
    if (line !== "") return line;
  }
  return null;
}

/** Reads entries before tool visibility filters them, so hidden newer parent work still counts. */
function runningSubagentsAtRunTail(entries: ReadonlyArray<TimelineEntry>, runId: RunId): number {
  const items: Array<OrchestrationV2ProjectedTurnItem["item"]> = [];
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    // The run's own finished reply is the parent parking on the children, not new work.
    if (
      entry.kind === "message" &&
      entry.message.role === "assistant" &&
      !entry.message.streaming &&
      entry.message.runId === runId
    ) {
      continue;
    }
    if (entry.kind !== "event") break;
    const { item } = entry.projectedItem;
    if (item.type !== "subagent" || item.runId !== runId) break;
    items.push(item);
  }
  return countLiveSubagentTurnItems(items);
}

function timelineRowEntries(
  input: Pick<
    MessagesTimelineRowsInput,
    | "timelineEntries"
    | "toolCallVisibility"
    | "revealedMessageId"
    | "isWorking"
    | "latestRun"
    | "runningRunId"
    | "pendingApprovalRequestIds"
  >,
) {
  const visibility = input.toolCallVisibility ?? "showAll";
  const entries = withoutSupersededBlankReplies(input.timelineEntries);
  let shown = entries;
  if (visibility === "zen") {
    const answering = input.isWorking && input.latestRun?.turnEnded !== true;
    const answeringRunId = answering
      ? deriveUnsettledRunId(input.latestRun ?? null, input.runningRunId ?? null)
      : null;
    const answeringFrom = answering ? lastResponseBoundaryIndex(entries) + 1 : entries.length;
    const terminalIds = deriveTerminalAssistantMessageIds(entries);
    const steerAnswerIds = deriveInFlightSteerAnswerIds(entries);
    const retainedReplyIds = retainedAssistantReplyEntryIds(entries);
    const foldRetainedIds = deriveFoldRetainedAssistantEntryIds(entries);
    shown = entries.filter((entry, index) => {
      if (entry.kind !== "message") {
        return workShownAsFinalAnswerOnly(entry, input.pendingApprovalRequestIds);
      }
      const { message } = entry;
      return (
        message.role !== "assistant" ||
        message.id === input.revealedMessageId ||
        steerAnswerIds.has(message.id) ||
        retainedReplyIds.has(entry.id) ||
        ((terminalIds.has(message.id) || foldRetainedIds.has(entry.id)) &&
          index < answeringFrom &&
          (answeringRunId === null || message.runId !== answeringRunId))
      );
    });
  } else if (visibility !== "showAll") {
    shown = entries.filter(
      (entry) =>
        entry.kind !== "work" ||
        !workEntryHiddenByToolCallVisibility(entry.entry, visibility) ||
        // Keep deferred-turn anchors so their fold stays reachable even when tool calls are hidden.
        entry.entry.projectedItem?.item.deferredWork?.deferredTurn === true,
    );
  }
  return withoutSubagentDelegationRows(settleSupersededReasoning(shown));
}

function deriveTimelineTurnFolds(
  input: Pick<
    MessagesTimelineRowsInput,
    | "timelineEntries"
    | "latestRun"
    | "isWorking"
    | "runlessWorkActive"
    | "runningRunId"
    | "toolCallVisibility"
    | "foldBackgroundUpdates"
    | "revealedMessageId"
  >,
  m: M,
) {
  if (input.toolCallVisibility === "zen") return new Map<string, TurnFold>();
  const timelineEntries = timelineRowEntries(input);
  const unsettledRunId = deriveUnsettledRunId(input.latestRun ?? null, input.runningRunId ?? null);
  const activeVisualResponseRunIds = deriveActiveVisualResponseRunIds({
    timelineEntries,
    unsettledRunId,
    isWorking: input.isWorking,
  });
  return deriveTurnFolds({
    timelineEntries,
    terminalAssistantMessageIds: deriveTerminalAssistantMessageIds(timelineEntries),
    latestRun: input.latestRun ?? null,
    unfoldedRunIds: activeVisualResponseRunIds,
    runlessWorkActive: input.isWorking && input.runlessWorkActive === true,
    liveSubagentEntryIds: liveSubagentCardEntryIds(timelineEntries),
    retainedAssistantReplyEntryIds: deriveFoldRetainedAssistantEntryIds(
      input.timelineEntries,
      separateSubagentWakeRunIds(input.latestRun ?? null, activeVisualResponseRunIds),
      retainedAssistantReplyEntryIds(timelineEntries),
      input.foldBackgroundUpdates,
    ),
    foldBackgroundUpdates: input.foldBackgroundUpdates === true,
    resolve: m,
  });
}

type WorkTimelineEntry = Extract<TimelineEntry, { kind: "work" }>;
type WorkLiveTimelineRow = Extract<MessagesTimelineRow, { kind: "work-live" }>;

function workEntryIsPendingApproval(
  entry: WorkLogEntry,
  pendingApprovalRequestIds: ReadonlySet<RuntimeRequestId> | undefined,
): boolean {
  const item = entry.projectedItem?.item;
  return (
    item?.type === "approval_request" && pendingApprovalRequestIds?.has(item.requestId) === true
  );
}

function workEntryStaysSeparate(base: TimelineRowsBase, entry: WorkLogEntry): boolean {
  return (
    entry.tone === "error" ||
    entry.sourceActivityKind === "runtime.error" ||
    workEntryIsStandaloneNotice(entry) ||
    (entry.itemType === "notification" &&
      !(
        base.input.isWorking &&
        runIdIsActiveResponse(base, entry.runId) &&
        isCommandCompletion(entry.structuredPayload)
      )) ||
    entry.itemType === "todo_list" ||
    entry.questionAnswer !== undefined ||
    workEntryIsPendingApproval(entry, base.input.pendingApprovalRequestIds)
  );
}

function workEntryIsFailedError(entry: WorkLogEntry): boolean {
  return entry.itemType === "error" && entry.toolLifecycleStatus === "failed";
}

/** Values every row derivation step reads; computed once per derivation. */
interface TimelineRowsBase {
  readonly input: MessagesTimelineRowsInput;
  readonly resolve: MessageResolver;
  readonly timelineEntries: ReadonlyArray<TimelineEntry>;
  readonly unsettledRunId: RunId | null;
  readonly runlessWorkActive: boolean;
  readonly activeVisualResponseRunIds: ReadonlySet<RunId>;
  readonly activeTurnHeaderIndex: number;
  readonly terminalAssistantMessageIds: ReadonlySet<string>;
  readonly failedRunIds: ReadonlySet<RunId>;
  readonly embeddedResultRunIds: ReadonlySet<RunId>;
  readonly revertTurnCountByUserMessageId: ReadonlyMap<MessageId, number>;
}

interface TimelineRowFolds {
  readonly foldsByAnchorEntryId: ReadonlyMap<string, TurnFold>;
  readonly supersededFoldsByAnchorEntryId: ReadonlyMap<string, SupersededAttemptFold>;
  readonly supersededWorkItemIds: ReadonlySet<string>;
  readonly collapsedEntryIds: ReadonlySet<string>;
  readonly agentDisclosures: ReadonlyMap<string, AgentDisclosure>;
  readonly agentsByRun: ReadonlyMap<RunId, TurnAgents>;
  readonly workingAgents: Extract<MessagesTimelineRow, { kind: "working" }>["agents"];
  readonly collapsedFoldMemberIds: ReadonlySet<string>;
  readonly collapsedSupersededEntryIds: ReadonlySet<string>;
  readonly standaloneTrailingWorkEntryIds: ReadonlySet<string>;
}

/** The trailing run of tool work in the live turn, shown as one live row. */
interface ActiveToolTail {
  readonly anchor: WorkTimelineEntry | undefined;
  readonly visibleEntries: ReadonlyArray<WorkTimelineEntry>;
  readonly failed: boolean;
  readonly row: WorkLiveTimelineRow | null;
  readonly placementEntryId: string | undefined;
  readonly entryIds: ReadonlySet<string>;
}

interface TimelineCompactionIndex {
  readonly stoppedByRunId: ReadonlyMap<RunId, OrchestrationV2ThreadReference>;
  /** Runs started by a compaction command, with the idle reason that triggered it. */
  readonly compactionRuns: ReadonlyMap<RunId, OrchestrationV2IdleCompaction | undefined>;
  readonly compactedRunIds: ReadonlySet<RunId>;
  /** Compaction entries that follow an answered "compact before continuing?" question. */
  readonly resumeCompactionAgeByEntryId: ReadonlyMap<string, string>;
}

interface TimelineCompactionState extends TimelineCompactionIndex {
  readonly compactionOnlyRunFinished: boolean;
  readonly runningCompactionRunId: RunId | null;
  readonly compactsOnReturn: boolean;
  readonly resumeCompactionEntry: WorkTimelineEntry | undefined;
  readonly activeCompactionRunId: RunId | null;
  readonly hasActiveCompaction: boolean;
}

interface TimelineRowsContext extends TimelineRowsBase {
  readonly timelineEntryById: ReadonlyMap<string, TimelineEntry>;
  readonly folds: TimelineRowFolds;
  readonly activeTail: ActiveToolTail;
  readonly compaction: TimelineCompactionState;
  readonly workingRowSuppressed: boolean;
  lastCompactionRunId: RunId | null;
  readonly pendingSecrets: MessagesTimelineRow[];
}

function runIdIsActiveResponse(base: TimelineRowsBase, runId: RunId | null | undefined): boolean {
  return runId == null ? base.runlessWorkActive : base.activeVisualResponseRunIds.has(runId);
}

function workEntryIsInActiveRun(base: TimelineRowsBase, entry: WorkLogEntry): boolean {
  return (
    base.input.isWorking &&
    entry.toolLifecycleStatus === "inProgress" &&
    (entry.runId == null ? base.runlessWorkActive : entry.runId === base.unsettledRunId)
  );
}

function timelineEmbeddedResultRunIds(entries: ReadonlyArray<TimelineEntry>): Set<RunId> {
  return new Set(
    entries.flatMap((entry) =>
      (entry.kind === "html-render" || entry.kind === "mcp-app") && entry.runId !== null
        ? [entry.runId]
        : [],
    ),
  );
}

function rowRevertTurnCounts(
  input: MessagesTimelineRowsInput,
  unsettledRunId: RunId | null,
): ReadonlyMap<MessageId, number> {
  if (!input.supportsConversationRollback) return new Map<MessageId, number>();
  return deriveRevertTurnCountByUserMessageId({
    timelineEntries: input.timelineEntries,
    checkpoints: input.turnDiffSummaries,
    historyGaps: input.historyGaps,
    threadStartCheckpointAvailable: input.threadStartCheckpointAvailable === true,
    unsettledRunId,
    availableRevertTurnCounts: input.availableRevertTurnCounts,
  });
}

function deriveTimelineRowsBase(
  input: MessagesTimelineRowsInput,
  resolve: MessageResolver,
): TimelineRowsBase {
  const timelineEntries = timelineRowEntries(input);
  const unsettledRunId = deriveUnsettledRunId(input.latestRun ?? null, input.runningRunId ?? null);
  const failedRunIds = failedTimelineRunIds(timelineEntries, input.latestRun ?? null);
  return {
    input,
    resolve,
    timelineEntries,
    unsettledRunId,
    runlessWorkActive: input.isWorking && input.runlessWorkActive === true,
    activeVisualResponseRunIds: deriveActiveVisualResponseRunIds({
      timelineEntries,
      unsettledRunId,
      isWorking: input.isWorking,
    }),
    activeTurnHeaderIndex: input.isWorking
      ? lastResponseBoundaryIndex(timelineEntries) + 1
      : timelineEntries.length,
    terminalAssistantMessageIds: deriveTerminalAssistantMessageIds(timelineEntries),
    failedRunIds,
    embeddedResultRunIds: timelineEmbeddedResultRunIds(timelineEntries),
    revertTurnCountByUserMessageId: rowRevertTurnCounts(input, unsettledRunId),
  };
}

function deriveTimelineRowFolds(base: TimelineRowsBase): TimelineRowFolds {
  const { input, timelineEntries } = base;
  const liveSubagentEntryIds = liveSubagentCardEntryIds(timelineEntries);
  const retainedAssistantReplyIds = retainedAssistantReplyEntryIds(timelineEntries);
  const supersededFoldsByAnchorEntryId = deriveSupersededAttemptFolds(
    timelineEntries,
    base.failedRunIds,
    liveSubagentEntryIds,
    retainedAssistantReplyIds,
  );
  const separateWakeRunIds = separateSubagentWakeRunIds(
    input.latestRun ?? null,
    base.activeVisualResponseRunIds,
  );
  const turnGroups =
    input.toolCallVisibility === "zen"
      ? null
      : groupTimelineEntriesByTurn(
          timelineEntries,
          undefined,
          separateWakeRunIds,
          input.foldBackgroundUpdates,
        );
  const foldsByAnchorEntryId =
    turnGroups === null
      ? new Map<string, TurnFold>()
      : deriveTurnFolds({
          timelineEntries,
          turnGroups,
          terminalAssistantMessageIds: base.terminalAssistantMessageIds,
          latestRun: input.latestRun ?? null,
          cutOffRun: input.cutOffRun,
          unfoldedRunIds: base.activeVisualResponseRunIds,
          runlessWorkActive: base.runlessWorkActive,
          liveSubagentEntryIds,
          retainedAssistantReplyEntryIds: deriveFoldRetainedAssistantEntryIds(
            input.timelineEntries,
            separateWakeRunIds,
            retainedAssistantReplyIds,
            input.foldBackgroundUpdates,
          ),
          foldBackgroundUpdates: input.foldBackgroundUpdates === true,
          resolve: base.resolve,
        });
  const collapsedTurnFolds = [...foldsByAnchorEntryId.values()].filter(
    (fold) => !input.expandedRunIds?.has(fold.runId),
  );
  const collapsedEntryIds = new Set([
    ...(turnGroups?.completedWakeIds ?? []),
    ...collapsedTurnFolds.flatMap((fold) => [...fold.hiddenEntryIds]),
  ]);
  const collapsedSupersededEntryIds = new Set(
    [...supersededFoldsByAnchorEntryId.values()]
      .filter((fold) => !input.expandedAttemptIds?.has(fold.attemptId))
      .flatMap((fold) => [...fold.hiddenEntryIds]),
  );
  for (const entry of timelineEntries) {
    if (
      entry.kind === "work" &&
      workEntryIsPendingApproval(entry.entry, input.pendingApprovalRequestIds)
    ) {
      collapsedEntryIds.delete(entry.id);
      collapsedSupersededEntryIds.delete(entry.id);
    }
  }
  const agentDisclosures = new Map<string, AgentDisclosure>();
  const agentsByRun = new Map<RunId, TurnAgents>();
  let workingAgents: Extract<MessagesTimelineRow, { kind: "working" }>["agents"];
  for (const [runId, group] of turnGroups?.groupsByRunId ?? []) {
    const active =
      input.isWorking &&
      (runId === base.unsettledRunId ||
        (base.runlessWorkActive && turnGroups?.runlessKey === runId));
    const agentIds: string[] = [];
    const running: string[] = [];
    const settled: string[] = [];
    const items: Array<OrchestrationV2ProjectedTurnItem["item"]> = [];
    for (const entry of group.entries) {
      if (entry.kind !== "event" || entry.projectedItem.item.type !== "subagent") continue;
      const item = entry.projectedItem.item;
      agentIds.push(entry.id);
      items.push(item);
      const isLive = isLiveSubagentTurnItem(item);
      if (
        item.status === "failed" ||
        item.status === "waiting" ||
        (item.childThreadId && input.subagentRequests?.has(item.childThreadId))
      ) {
        collapsedEntryIds.delete(entry.id);
        collapsedSupersededEntryIds.delete(entry.id);
        continue;
      }
      if (!collapsedEntryIds.has(entry.id) && !collapsedSupersededEntryIds.has(entry.id)) {
        (isLive ? running : settled).push(entry.id);
      }
    }
    if (agentIds.length === 0) continue;
    const groupId = `collapsed-work:${runId}`;
    const collapsed = active && input.expandedWorkGroupIds?.has(groupId);
    const agents = { running: countLiveSubagentTurnItems(items) };
    if (active) workingAgents = { ...agents, groupId, expanded: !collapsed };
    else agentsByRun.set(runId, agents);
    const count = running.length + settled.length - INLINE_AGENT_LIMIT;
    const listId = `agents:${runId}`;
    const expanded = input.expandedWorkGroupIds?.has(listId) ?? false;
    if (collapsed || (count > 0 && !expanded)) {
      for (const id of [...running, ...settled].slice(collapsed ? 0 : INLINE_AGENT_LIMIT)) {
        collapsedEntryIds.add(id);
      }
    }
    if (!collapsed && count > 0) {
      const last = agentIds.findLast(
        (id) => !collapsedEntryIds.has(id) && !collapsedSupersededEntryIds.has(id),
      );
      if (last) agentDisclosures.set(last, { groupId: listId, count, expanded });
    }
    if (collapsed) {
      for (const entry of group.entries) {
        if (
          entry.kind === "work" &&
          !workShownAsFinalAnswerOnly(entry, input.pendingApprovalRequestIds) &&
          !workEntryDisplayIndicatesToolFailure(entry.entry)
        )
          collapsedEntryIds.add(entry.id);
      }
    }
  }
  return {
    agentDisclosures,
    agentsByRun,
    workingAgents,
    foldsByAnchorEntryId,
    supersededFoldsByAnchorEntryId,
    supersededWorkItemIds: new Set(
      [...supersededFoldsByAnchorEntryId.values()].flatMap((fold) => fold.deferredWorkItemIds),
    ),
    collapsedEntryIds,
    collapsedFoldMemberIds: new Set(collapsedTurnFolds.flatMap((fold) => [...fold.entryIds])),
    collapsedSupersededEntryIds,
    standaloneTrailingWorkEntryIds:
      turnGroups === null
        ? new Set<string>()
        : deriveStandaloneTrailingWorkEntryIds({
            turnGroups,
            terminalAssistantMessageIds: base.terminalAssistantMessageIds,
            unfoldedRunIds: base.activeVisualResponseRunIds,
            runlessWorkActive: base.runlessWorkActive,
          }),
  };
}

function entryHiddenOrFoldAnchor(folds: TimelineRowFolds, entryId: string): boolean {
  return (
    folds.collapsedEntryIds.has(entryId) ||
    folds.collapsedSupersededEntryIds.has(entryId) ||
    folds.foldsByAnchorEntryId.has(entryId) ||
    folds.supersededFoldsByAnchorEntryId.has(entryId)
  );
}

function entryJoinsActiveToolTail(
  base: TimelineRowsBase,
  folds: TimelineRowFolds,
  entry: TimelineEntry,
): entry is WorkTimelineEntry {
  return (
    entry.kind === "work" &&
    !isHiddenDeferredTurnAnchor(base.input, entry.entry) &&
    !workEntryStaysSeparate(base, entry.entry) &&
    runIdIsActiveResponse(base, entry.entry.runId) &&
    entry.entry.sourceActivityKind !== "context-compaction" &&
    !entryHiddenOrFoldAnchor(folds, entry.id)
  );
}

function isHiddenDeferredTurnAnchor(input: MessagesTimelineRowsInput, entry: WorkLogEntry) {
  const { toolCallVisibility } = input;
  return (
    toolCallVisibility !== undefined &&
    toolCallVisibility !== "showAll" &&
    toolCallVisibility !== "zen" &&
    workEntryHiddenByToolCallVisibility(entry, toolCallVisibility)
  );
}

function collectActiveToolEntries(
  base: TimelineRowsBase,
  folds: TimelineRowFolds,
): WorkTimelineEntry[] {
  const entries: WorkTimelineEntry[] = [];
  if (
    !base.input.isWorking ||
    folds.workingAgents?.expanded === false ||
    (base.unsettledRunId === null && !base.runlessWorkActive)
  ) {
    return entries;
  }
  let tailAttemptId: string | null | undefined;
  for (
    let index = base.timelineEntries.length - 1;
    index >= base.activeTurnHeaderIndex;
    index -= 1
  ) {
    const entry = base.timelineEntries[index]!;
    if (!entryJoinsActiveToolTail(base, folds, entry)) break;
    const attemptId = entry.attempt?.id ?? null;
    if (tailAttemptId === undefined) {
      tailAttemptId = attemptId;
    } else if (attemptId !== tailAttemptId) {
      break;
    }
    entries.push(entry);
  }
  return entries.reverse();
}

function activeWorkLiveRow(
  input: MessagesTimelineRowsInput,
  anchor: WorkTimelineEntry,
  visibleEntries: ReadonlyArray<WorkTimelineEntry>,
  entry: WorkLogEntry,
  active: boolean,
): WorkLiveTimelineRow {
  const groupId = workGroupId(anchor.id);
  const latestThoughtEntry = visibleEntries.findLast(
    (visible) =>
      visible.entry.itemType === "reasoning" && (visible.entry.detail?.trim() ?? "") !== "",
  );
  return {
    kind: "work-live",
    id: active ? LIVE_ACTIVITY_ROW_ID : `work-live:${anchor.id}`,
    createdAt: anchor.createdAt,
    entry,
    groupedEntries: visibleEntries.map((visible) => visible.entry),
    groupId,
    expanded: input.expandedWorkGroupIds?.has(groupId) ?? false,
    active,
    ...(latestThoughtEntry ? { thought: latestThoughtEntry.entry } : {}),
  };
}

function deriveActiveToolTail(base: TimelineRowsBase, folds: TimelineRowFolds): ActiveToolTail {
  const { input } = base;
  const activeToolEntries = collectActiveToolEntries(base, folds);
  const visibleEntries = activeToolEntries.filter((entry) =>
    workEntryIsVisibleInGroup(entry.entry, true),
  );
  const anchor = activeToolEntries[0];
  const latestVisible = visibleEntries.findLast((entry) => entry.entry.itemType !== "notification");
  const latestRunning = latestRunningWork(visibleEntries, ({ entry }) =>
    workEntryIsActiveTurnActivity(entry) ? entry : null,
  );
  const keepsActivityLive =
    latestRunning !== undefined ||
    (latestVisible !== undefined &&
      workEntryIndicatesToolSuccess(latestVisible.entry) &&
      !input.pendingApprovalRequestIds?.size);
  const failed =
    latestRunning === undefined &&
    latestVisible !== undefined &&
    latestVisible.entry.toolLifecycleStatus !== "declined" &&
    workEntryDisplayIndicatesToolFailure(latestVisible.entry);
  const row =
    anchor && latestVisible && !failed
      ? activeWorkLiveRow(
          input,
          anchor,
          visibleEntries,
          (latestRunning ?? latestVisible).entry,
          keepsActivityLive,
        )
      : null;
  return {
    anchor,
    visibleEntries,
    failed,
    row,
    placementEntryId: latestVisible?.id,
    entryIds: new Set(row !== null || failed ? activeToolEntries.map((entry) => entry.id) : []),
  };
}

function indexWorkCompaction(
  index: {
    compactedRunIds: Set<RunId>;
    resumeCompactionAgeByEntryId: Map<string, string>;
  },
  pendingAgeByRunId: Map<RunId, string>,
  entry: WorkTimelineEntry,
): void {
  const runId = entry.entry.runId;
  if (!runId) return;
  if (timelineEntryIsCompaction(entry)) {
    index.compactedRunIds.add(runId);
    const age = pendingAgeByRunId.get(runId);
    if (age !== undefined) {
      index.resumeCompactionAgeByEntryId.set(entry.id, age);
      pendingAgeByRunId.delete(runId);
    }
  }
  const age = entry.entry.questionAnswer
    ? claudeResumeCompactionAge(entry.entry.questionAnswer)
    : null;
  if (age !== null) pendingAgeByRunId.set(runId, age);
}

// A bare `/compact` turn is the compaction itself: one compaction row stands in for its prompt
// and working indicator, from the moment the turn starts. Likewise an answered "compact before
// continuing?" question folds into the compaction it asked for.
function indexTimelineCompactions(
  timelineEntries: ReadonlyArray<TimelineEntry>,
): TimelineCompactionIndex {
  const index = {
    stoppedByRunId: new Map<RunId, OrchestrationV2ThreadReference>(),
    compactionRuns: new Map<RunId, OrchestrationV2IdleCompaction | undefined>(),
    compactedRunIds: new Set<RunId>(),
    resumeCompactionAgeByEntryId: new Map<string, string>(),
  };
  const pendingAgeByRunId = new Map<RunId, string>();
  for (const entry of timelineEntries) {
    if (
      entry.kind === "message" &&
      entry.message.runId !== null &&
      isCompactionCommandMessage(entry.message)
    ) {
      index.compactionRuns.set(entry.message.runId, idleCompactionOf(entry.message));
    } else if (entry.kind === "event") {
      const { item } = entry.projectedItem;
      if (item.type === "run_interrupt_request" && item.runId !== null && item.stoppedBy) {
        index.stoppedByRunId.set(item.runId, item.stoppedBy);
      }
    } else if (entry.kind === "work") {
      indexWorkCompaction(index, pendingAgeByRunId, entry);
    }
  }
  return index;
}

function deriveTimelineCompactionState(base: TimelineRowsBase): TimelineCompactionState {
  const { input, timelineEntries, unsettledRunId } = base;
  const index = indexTimelineCompactions(timelineEntries);
  const activeCompactionEntry = timelineEntries.find(
    (entry): entry is WorkTimelineEntry =>
      timelineEntryIsCompaction(entry) &&
      entry.kind === "work" &&
      workEntryIsInActiveRun(base, entry.entry),
  );
  const activeRunIsCompaction =
    input.isWorking && unsettledRunId !== null && index.compactionRuns.has(unsettledRunId);
  // The item can finish before its run settles; only other work should keep activity visible.
  const compactionRunFinished =
    activeRunIsCompaction &&
    index.compactedRunIds.has(unsettledRunId) &&
    activeCompactionEntry === undefined;
  const compactionOnlyRunFinished =
    compactionRunFinished &&
    !timelineEntries.some(
      (entry) =>
        timelineEntryRunId(entry) === unsettledRunId &&
        !timelineEntryIsCompaction(entry) &&
        !(entry.kind === "message" && isCompactionCommandMessage(entry.message)),
    );
  const runningCompactionRunId =
    activeRunIsCompaction && !compactionRunFinished ? unsettledRunId : null;
  // Compacting on return holds back the message the user just sent, so the working row says why
  // it is waiting. Any other compaction shows only its live divider, never both.
  const compactsOnReturn =
    runningCompactionRunId !== null &&
    index.compactionRuns.get(runningCompactionRunId) === "onReturn";
  // The question is answered mid-turn, so the row times this compaction, not the turn.
  const resumeCompactionEntry =
    activeCompactionEntry?.entry.runId != null &&
    index.resumeCompactionAgeByEntryId.has(activeCompactionEntry.id)
      ? activeCompactionEntry
      : undefined;
  return {
    ...index,
    compactionOnlyRunFinished,
    runningCompactionRunId,
    compactsOnReturn,
    resumeCompactionEntry,
    activeCompactionRunId: compactsOnReturn
      ? runningCompactionRunId
      : (resumeCompactionEntry?.entry.runId ?? null),
    hasActiveCompaction:
      activeCompactionEntry !== undefined || (activeRunIsCompaction && !compactionRunFinished),
  };
}

function deriveWorkingRowSuppressed(
  base: TimelineRowsBase,
  compaction: TimelineCompactionState,
): boolean {
  const { input } = base;
  const endedRunId = input.latestRun?.turnEnded === true ? input.latestRun.runId : null;
  const zenAnswerLanded =
    input.toolCallVisibility === "zen" &&
    endedRunId !== null &&
    base.timelineEntries.findLastIndex((entry) => timelineEntryRunId(entry) === endedRunId) >=
      base.activeTurnHeaderIndex;
  return (
    compaction.compactionOnlyRunFinished ||
    zenAnswerLanded ||
    (compaction.runningCompactionRunId !== null && compaction.activeCompactionRunId === null)
  );
}

function appendWorkingRow(ctx: TimelineRowsContext, rows: MessagesTimelineRow[]): void {
  if (ctx.workingRowSuppressed) return;
  const { compaction } = ctx;
  rows.push({
    kind: "working",
    id: "working-indicator-row",
    ...(ctx.folds.workingAgents ? { agents: ctx.folds.workingAgents } : {}),
    createdAt:
      (compaction.compactsOnReturn
        ? undefined
        : compaction.resumeCompactionEntry?.entry.createdAt) ??
      ctx.input.activeTurnStartedAt ??
      null,
    ...(compaction.activeCompactionRunId !== null ? { compacting: true as const } : {}),
  });
}

function appendActiveWorkRows(row: WorkLiveTimelineRow | null, rows: MessagesTimelineRow[]): void {
  if (row === null) return;
  rows.push(row);
  if (row.expanded) {
    rows.push(expandedWorkGroupRow(row.groupId, row.createdAt, row.groupedEntries));
  }
  rows.push(...viewedImagesRows(row.groupId, row.createdAt, row.groupedEntries));
}

function foldHistoryEndOrdinal(
  ctx: TimelineRowsContext,
  anchor: TimelineEntry,
  expanded: boolean,
  hiddenEntryIds: ReadonlySet<string>,
): number | undefined {
  return timelineEntryHistoryOrdinal(
    expanded ? anchor : ctx.timelineEntryById.get([...hiddenEntryIds].at(-1)!),
  );
}

function turnFoldDeferredWorkItemIds(
  ctx: TimelineRowsContext,
  entryIds: ReadonlySet<string>,
): string[] {
  return [...entryIds].flatMap((entryId) => {
    const entry = ctx.timelineEntryById.get(entryId);
    const projectedItem = entry?.kind === "work" ? entry.entry.projectedItem : undefined;
    if (!projectedItem?.item.deferredWork) return [];
    const itemId = String(projectedItem.sourceItemId);
    return ctx.folds.supersededWorkItemIds.has(itemId) ? [] : [itemId];
  });
}

function turnFoldRow(
  ctx: TimelineRowsContext,
  anchor: TimelineEntry,
  fold: TurnFold,
): MessagesTimelineRow {
  const expanded = ctx.input.expandedRunIds?.has(fold.runId) ?? false;
  const deferredWorkItemIds = turnFoldDeferredWorkItemIds(ctx, fold.entryIds);
  return {
    kind: "turn-fold",
    id: `turn-fold:${fold.runId}`,
    ...(deferredWorkItemIds.length > 0 ? { deferredWorkItemIds } : {}),
    createdAt: fold.createdAt,
    historyEndOrdinal: foldHistoryEndOrdinal(ctx, anchor, expanded, fold.hiddenEntryIds),
    runId: fold.runId,
    label: fold.label,
    agents: ctx.folds.agentsByRun.get(fold.runId),
    expanded,
  };
}

function attemptFoldRow(
  ctx: TimelineRowsContext,
  anchor: TimelineEntry,
  fold: SupersededAttemptFold,
): MessagesTimelineRow {
  const expanded = ctx.input.expandedAttemptIds?.has(fold.attemptId) ?? false;
  return {
    kind: "attempt-fold",
    deferredWorkItemIds: fold.deferredWorkItemIds,
    id: `attempt-fold:${fold.attemptId}`,
    createdAt: fold.createdAt,
    historyEndOrdinal: foldHistoryEndOrdinal(ctx, anchor, expanded, fold.hiddenEntryIds),
    runId: fold.runId,
    attemptId: fold.attemptId,
    label: ctx.resolve(msg("Superseded attempt")),
    expanded,
  };
}

// A stopped compaction's own divider already says it stopped.
function eventHiddenByCompaction(
  compaction: TimelineCompactionIndex,
  entry: TimelineEntry,
): boolean {
  if (entry.kind !== "event") return false;
  const item = entry.projectedItem.item;
  return (
    item.type === "run_interrupt_request" ||
    (item.type === "run_interrupt_result" &&
      item.runId !== null &&
      compaction.compactionRuns.has(item.runId) &&
      compaction.compactedRunIds.has(item.runId))
  );
}

function compactionTitle(
  ctx: TimelineRowsContext,
  runId: RunId | null | undefined,
  entryId: string,
): string | undefined {
  if (runId == null) return undefined;
  const reason = ctx.compaction.compactionRuns.get(runId);
  if (reason !== undefined) return ctx.resolve(IDLE_COMPACTION_TITLES[reason]);
  const age = ctx.compaction.resumeCompactionAgeByEntryId.get(entryId);
  return age ? ctx.resolve(msg`Context compacted after ${{ age }} idle`) : undefined;
}

function compactionOutcomeFields(
  payload: WorkLogEntry["structuredPayload"],
  settling: boolean,
): { compacted?: true; failed?: true; failure?: string } {
  if (payload?.type !== "compaction") return {};
  if (payload.status === "failed") {
    const failure = payload.summary?.trim() || undefined;
    return { failed: true, ...(failure ? { failure } : {}) };
  }
  const compacted =
    !settling &&
    payload.status !== "cancelled" &&
    payload.status !== "interrupted" &&
    !isOrchestrationV2WorkActive(payload.status);
  return compacted ? { compacted: true } : {};
}

function contextCompactionRow(
  ctx: TimelineRowsContext,
  entry: WorkTimelineEntry,
): MessagesTimelineRow | null {
  const { compaction } = ctx;
  const active = workEntryIsInActiveRun(ctx, entry.entry);
  const runId = entry.entry.runId;
  if (
    active &&
    compaction.activeCompactionRunId !== null &&
    runId === compaction.activeCompactionRunId
  ) {
    return null;
  }
  const payload = entry.entry.structuredPayload;
  const title = compactionTitle(ctx, runId, entry.id);
  const reason = runId == null ? undefined : compaction.compactionRuns.get(runId);
  const settlingReason = active ? reason : undefined;
  return {
    kind: "context-compaction",
    id: entry.id,
    historyEndOrdinal: timelineEntryHistoryOrdinal(entry),
    ...(title ? { title } : {}),
    ...compactionOutcomeFields(payload, settlingReason !== undefined),
    createdAt: entry.createdAt,
    label: settlingReason ? ctx.resolve(IDLE_COMPACTING_LABELS[settlingReason]) : entry.entry.label,
    tokenCounts:
      payload?.type === "compaction"
        ? contextCompactionTokenCounts(payload, ctx.input.locale)
        : null,
    active,
  };
}

function appendContextCompactionRow(
  ctx: TimelineRowsContext,
  rows: MessagesTimelineRow[],
  row: MessagesTimelineRow,
  runId: RunId | null,
): void {
  const previous = rows.at(-1);
  if (
    previous?.kind === "context-compaction" &&
    !previous.failed &&
    ctx.lastCompactionRunId === runId
  ) {
    rows[rows.length - 1] = row;
  } else {
    rows.push(row);
  }
  ctx.lastCompactionRunId = runId;
}

function answersResumeCompaction(
  compaction: TimelineCompactionIndex,
  entry: WorkLogEntry,
): boolean {
  return (
    entry.runId != null &&
    compaction.compactedRunIds.has(entry.runId) &&
    entry.questionAnswer !== undefined &&
    claudeResumeCompactionAge(entry.questionAnswer) !== null
  );
}

function workEntryStandsAlone(ctx: TimelineRowsContext, entry: WorkLogEntry): boolean {
  return workEntryStaysSeparate(ctx, entry) || workEntryIsFailedError(entry);
}

function workEntryJoinsGroup(
  ctx: TimelineRowsContext,
  first: WorkTimelineEntry,
  next: TimelineEntry,
): next is WorkTimelineEntry {
  return (
    next.kind === "work" &&
    !ctx.folds.standaloneTrailingWorkEntryIds.has(next.id) &&
    !isHiddenDeferredTurnAnchor(ctx.input, next.entry) &&
    next.entry.sourceActivityKind !== "context-compaction" &&
    !workEntryIsFailedError(next.entry) &&
    !workEntryStaysSeparate(ctx, next.entry) &&
    !ctx.activeTail.entryIds.has(next.id) &&
    !entryHiddenOrFoldAnchor(ctx.folds, next.id) &&
    (next.entry.runId ?? null) === (first.entry.runId ?? null) &&
    next.attempt?.id === first.attempt?.id
  );
}

function collectWorkGroup(
  ctx: TimelineRowsContext,
  start: number,
  first: WorkTimelineEntry,
): { readonly entries: WorkLogEntry[]; readonly end: number } {
  const entries = [first.entry];
  let cursor = start + 1;
  if (ctx.folds.standaloneTrailingWorkEntryIds.has(first.id)) return { entries, end: cursor };
  for (; cursor < ctx.timelineEntries.length && cursor !== ctx.activeTurnHeaderIndex; cursor += 1) {
    const next = ctx.timelineEntries[cursor];
    if (!next || !workEntryJoinsGroup(ctx, first, next)) break;
    entries.push(next.entry);
  }
  return { entries, end: cursor };
}

function liveWorkGroupRows(
  ctx: TimelineRowsContext,
  first: WorkTimelineEntry,
  visibleEntries: WorkLogEntry[],
  latestActiveEntry: WorkLogEntry,
): MessagesTimelineRow[] {
  const groupId = workGroupId(first.id);
  const expanded = ctx.input.expandedWorkGroupIds?.has(groupId) ?? false;
  return [
    {
      kind: "work-live",
      id: `work-live:${first.id}`,
      createdAt: first.createdAt,
      entry: latestActiveEntry,
      groupedEntries: visibleEntries,
      groupId,
      expanded,
      active: true,
    },
    ...(expanded ? [expandedWorkGroupRow(groupId, first.createdAt, visibleEntries)] : []),
  ];
}

function singleToolWorkRow(
  ctx: TimelineRowsContext,
  first: WorkTimelineEntry,
  visibleEntries: WorkLogEntry[],
  singleEntry: WorkLogEntry,
): MessagesTimelineRow {
  const displayLabel =
    toolGroupAction(singleEntry) === "edit" && !workEntryFileAction(singleEntry)
      ? summarizeToolGroup(visibleEntries, ctx.resolve, ctx.input.locale).summary
      : singleToolCallLabel(singleEntry, ctx.resolve);
  return {
    kind: "work",
    id: first.id,
    createdAt: first.createdAt,
    groupedEntries: visibleEntries,
    isExpandedToolGroup: false,
    ...(displayLabel === undefined ? {} : { displayLabel }),
  };
}

function workGroupToolPresentation(
  entries: ReadonlyArray<WorkLogEntry>,
): Pick<WorkLogEntry, "toolSurface" | "toolIcon"> & { toolSourceKey?: string } {
  const primarySourceEntry = entries.find((entry) => entry.toolSource !== undefined);
  const primarySourceKey = primarySourceEntry?.toolSource?.key;
  const primarySourceIcon = primarySourceKey
    ? (entries.find(
        (entry) => entry.toolSource?.key === primarySourceKey && entry.toolIcon !== undefined,
      )?.toolIcon ?? primarySourceEntry?.toolSource?.icon)
    : undefined;
  const toolSurface =
    primarySourceEntry?.toolSurface ??
    entries.findLast((entry) => entry.toolSurface !== undefined)?.toolSurface;
  const toolIcon =
    primarySourceIcon ?? entries.findLast((entry) => entry.toolIcon !== undefined)?.toolIcon;
  return {
    ...(toolSurface ? { toolSurface } : {}),
    ...(toolIcon ? { toolIcon } : {}),
    ...(primarySourceKey ? { toolSourceKey: primarySourceKey } : {}),
  };
}

function workToggleRows(
  ctx: TimelineRowsContext,
  first: WorkTimelineEntry,
  visibleEntries: WorkLogEntry[],
): MessagesTimelineRow[] {
  const groupId = workGroupId(first.id);
  const expanded = ctx.input.expandedWorkGroupIds?.has(groupId) ?? false;
  const latestToolEntry = visibleEntries.findLast(workLogEntryIsToolLike);
  const singleEntry = visibleEntries.length === 1 ? (visibleEntries[0] ?? null) : null;
  return [
    {
      kind: "work-toggle",
      id: `work-toggle:${first.id}`,
      historyEndOrdinal: visibleEntries.at(-1)?.projectedItem?.item.ordinal,
      createdAt: first.createdAt,
      runId: first.entry.runId ?? null,
      groupId,
      hiddenCount: visibleEntries.length,
      expanded,
      summary:
        singleEntry !== null && !workLogEntryIsToolLike(singleEntry)
          ? singleEntry.label
          : summarizeToolGroup(visibleEntries, ctx.resolve, ctx.input.locale).summary,
      summaryKind: toolGroupSummaryKind(visibleEntries),
      ...workGroupToolPresentation(visibleEntries),
      hasFailure:
        latestToolEntry !== undefined && workEntryDisplayIndicatesToolFailure(latestToolEntry),
    },
    ...(expanded ? [expandedWorkGroupRow(groupId, first.createdAt, visibleEntries)] : []),
  ];
}

function appendWorkGroupRows(
  ctx: TimelineRowsContext,
  rows: MessagesTimelineRow[],
  first: WorkTimelineEntry,
  groupedEntries: WorkLogEntry[],
): void {
  const visibleEntries = groupedEntries.filter((entry) =>
    workEntryIsVisibleInGroup(
      entry,
      workEntryIsInActiveRun(ctx, entry) ||
        (entry.toolLifecycleStatus === "inProgress" &&
          entry.runId != null &&
          entry.runId !== ctx.unsettledRunId &&
          ctx.failedRunIds.has(entry.runId)),
    ),
  );
  if (visibleEntries.length === 0) return;
  const latestActiveEntry = latestRunningWork(visibleEntries, (entry) =>
    workEntryIsInActiveRun(ctx, entry) ? entry : null,
  );
  const singleEntry = visibleEntries.length === 1 ? visibleEntries[0]! : undefined;
  if (latestActiveEntry !== undefined) {
    rows.push(...liveWorkGroupRows(ctx, first, visibleEntries, latestActiveEntry));
  } else if (
    singleEntry !== undefined &&
    (workLogEntryIsToolLike(singleEntry) || singleEntry.itemType === "notification")
  ) {
    rows.push(singleToolWorkRow(ctx, first, visibleEntries, singleEntry));
  } else {
    rows.push(...workToggleRows(ctx, first, visibleEntries));
  }
  rows.push(...viewedImagesRows(workGroupId(first.id), first.createdAt, visibleEntries));
}

/** Appends the rows for a work entry and returns the index after the entries it consumed. */
function appendWorkEntryRows(
  ctx: TimelineRowsContext,
  rows: MessagesTimelineRow[],
  index: number,
  entry: WorkTimelineEntry,
): number {
  if (entry.entry.sourceActivityKind === "context-compaction") {
    const row = contextCompactionRow(ctx, entry);
    if (row) appendContextCompactionRow(ctx, rows, row, entry.entry.runId ?? null);
    return index + 1;
  }
  if (answersResumeCompaction(ctx.compaction, entry.entry)) return index + 1;
  if (workEntryStandsAlone(ctx, entry.entry)) {
    rows.push({
      kind: "work",
      id: entry.id,
      createdAt: entry.createdAt,
      groupedEntries: [entry.entry],
      isExpandedToolGroup: false,
    });
    return index + 1;
  }
  const group = collectWorkGroup(ctx, index, entry);
  appendWorkGroupRows(ctx, rows, entry, group.entries);
  return group.end;
}

function standaloneEntryRow(
  entry: Extract<
    TimelineEntry,
    { kind: "proposed-plan" | "html-render" | "sent-message" | "mcp-app" }
  >,
): MessagesTimelineRow {
  const common = {
    id: entry.id,
    historyEndOrdinal: entry.historyOrdinal,
    createdAt: entry.createdAt,
  };
  switch (entry.kind) {
    case "proposed-plan":
      return { kind: "proposed-plan", ...common, proposedPlan: entry.proposedPlan };
    case "html-render":
      return { kind: "html-render", ...common, htmlRender: entry.htmlRender };
    case "sent-message":
      return { kind: "sent-message", ...common, text: entry.text };
    case "mcp-app":
      return {
        kind: "mcp-app",
        ...common,
        sourceThreadId: entry.sourceThreadId,
        itemId: entry.itemId,
        revision: entry.revision,
        mcpApp: entry.mcpApp,
      };
  }
}

function subagentEventsShareTurn(
  previous: OrchestrationV2ProjectedTurnItem,
  next: OrchestrationV2ProjectedTurnItem,
): boolean {
  return (
    next.item.type === "subagent" &&
    previous.item.type === "subagent" &&
    previous.item.runId === next.item.runId &&
    previous.item.providerTurnId === next.item.providerTurnId
  );
}

function appendEventRow(
  ctx: TimelineRowsContext,
  rows: MessagesTimelineRow[],
  entry: Extract<TimelineEntry, { kind: "event" }>,
): void {
  const agentDisclosure = ctx.folds.agentDisclosures.get(entry.id);
  const previous = rows.at(-1);
  if (
    previous?.kind === "event" &&
    subagentEventsShareTurn(previous.projectedItem, entry.projectedItem)
  ) {
    rows[rows.length - 1] = {
      ...previous,
      agentDisclosure,
      subagents: [...(previous.subagents ?? [previous.projectedItem]), entry.projectedItem],
    };
    return;
  }
  const { item, visibility } = entry.projectedItem;
  const target =
    visibility === "local" && item.type === "secret_request" && item.secretStatus === "pending"
      ? ctx.pendingSecrets
      : rows;
  target.push({
    kind: "event",
    id: entry.id,
    createdAt: entry.createdAt,
    projectedItem: entry.projectedItem,
    agentDisclosure,
    ...(item.type === "run_interrupt_result" && item.runId !== null
      ? { stoppedBy: ctx.compaction.stoppedByRunId.get(item.runId) }
      : {}),
  });
}

function compactionCommandLabel(
  resolve: MessageResolver,
  pending: boolean,
  reason: OrchestrationV2IdleCompaction | undefined,
): string {
  if (!pending) return resolve(msg("Context compaction"));
  return reason ? resolve(IDLE_COMPACTING_LABELS[reason]) : resolve(msg("Compacting context"));
}

function compactionCommandRow(
  ctx: TimelineRowsContext,
  entry: MessageTimelineEntry,
  runId: RunId,
): MessagesTimelineRow | null {
  const { compaction } = ctx;
  if (compaction.compactedRunIds.has(runId) || runId === compaction.activeCompactionRunId) {
    return null;
  }
  const pending = runId === compaction.runningCompactionRunId;
  return {
    kind: "context-compaction",
    id: `compaction:${runId}`,
    historyEndOrdinal: timelineEntryHistoryOrdinal(entry),
    createdAt: entry.createdAt,
    label: compactionCommandLabel(ctx.resolve, pending, compaction.compactionRuns.get(runId)),
    tokenCounts: null,
    active: pending,
  };
}

function messageEntryRow(
  ctx: TimelineRowsContext,
  entry: MessageTimelineEntry,
): MessagesTimelineRow | null {
  const { message } = entry;
  if (message.runId !== null && isCompactionCommandMessage(message)) {
    return compactionCommandRow(ctx, entry, message.runId);
  }
  const assistant = message.role === "assistant";
  const responseStillInProgress = assistant && runIdIsActiveResponse(ctx, message.runId);
  const showAssistantMeta =
    assistant && ctx.terminalAssistantMessageIds.has(message.id) && !responseStillInProgress;
  return {
    kind: "message",
    id: entry.id,
    createdAt: entry.createdAt,
    message,
    ...(entry.projectedItem === undefined ? {} : { projectedItem: entry.projectedItem }),
    showAssistantMeta,
    suppressEmptyResponse:
      assistant && message.runId != null && ctx.embeddedResultRunIds.has(message.runId),
    showAssistantCopyButton: showAssistantMeta,
    assistantCopyStreaming: message.streaming || responseStillInProgress,
    revertTurnCount:
      message.role === "user" ? ctx.revertTurnCountByUserMessageId.get(message.id) : undefined,
  };
}

function appendEntryContentRows(
  ctx: TimelineRowsContext,
  rows: MessagesTimelineRow[],
  index: number,
  entry: TimelineEntry,
): number {
  switch (entry.kind) {
    case "work":
      return appendWorkEntryRows(ctx, rows, index, entry);
    case "event":
      appendEventRow(ctx, rows, entry);
      break;
    case "message": {
      const row = messageEntryRow(ctx, entry);
      if (row) {
        rows.push(row);
        if (row.kind === "context-compaction") ctx.lastCompactionRunId = entry.message.runId;
      }
      break;
    }
    case "home-widget":
      rows.push({
        kind: "home-widget",
        id: entry.id,
        createdAt: entry.createdAt,
        widgetId: entry.widgetId,
      });
      break;
    default:
      rows.push(standaloneEntryRow(entry));
  }
  return index + 1;
}

/** Appends the rows for the entry at `index` and returns the index of the next unhandled entry. */
function appendTimelineEntryRows(
  ctx: TimelineRowsContext,
  rows: MessagesTimelineRow[],
  index: number,
): number {
  const entry = ctx.timelineEntries[index];
  if (!entry) return index + 1;
  const { folds } = ctx;
  if (ctx.input.isWorking && index === ctx.activeTurnHeaderIndex) appendWorkingRow(ctx, rows);
  if (entry.id === ctx.activeTail.placementEntryId) appendActiveWorkRows(ctx.activeTail.row, rows);
  const turnFold = folds.foldsByAnchorEntryId.get(entry.id);
  if (turnFold) rows.push(turnFoldRow(ctx, entry, turnFold));
  if (eventHiddenByCompaction(ctx.compaction, entry) || folds.collapsedEntryIds.has(entry.id)) {
    return index + 1;
  }
  if (entry.kind === "work" && isHiddenDeferredTurnAnchor(ctx.input, entry.entry)) return index + 1;
  const supersededFold = folds.supersededFoldsByAnchorEntryId.get(entry.id);
  if (supersededFold) rows.push(attemptFoldRow(ctx, entry, supersededFold));
  if (folds.collapsedSupersededEntryIds.has(entry.id) || ctx.activeTail.entryIds.has(entry.id)) {
    return index + 1;
  }
  return appendEntryContentRows(ctx, rows, index, entry);
}

interface WorktreeSetupPlacement {
  readonly handedOff: boolean;
  readonly ownsWorkingSlot: boolean;
}

function worktreeSetupPlacement(input: MessagesTimelineRowsInput): WorktreeSetupPlacement {
  const setup = input.worktreeSetup;
  const handedOff =
    setup != null && worktreeSetupAgentStarted(setup) && input.latestRun?.startedAt != null;
  return {
    handedOff,
    ownsWorkingSlot: !handedOff && (setup?.phase === "running" || setup?.phase === "done"),
  };
}

function insertWorktreeSetupRow(
  ctx: TimelineRowsContext,
  rows: MessagesTimelineRow[],
  placement: WorktreeSetupPlacement,
): void {
  const setup = ctx.input.worktreeSetup;
  if (!setup) return;
  // A working row carries running background setup as a chip, so the card shows only without one.
  const workingRowCarriesSetup =
    rows.some((row) => row.kind === "working") ||
    (ctx.input.isWorking &&
      !ctx.workingRowSuppressed &&
      ctx.activeTurnHeaderIndex === ctx.timelineEntries.length);
  if (placement.handedOff && setup.phase === "running" && workingRowCarriesSetup) return;
  const setupRow = {
    kind: "worktree-setup",
    id: WORKTREE_SETUP_ROW_ID,
    createdAt: setup.startedAt,
    snapshot: setup,
    embedded: placement.handedOff,
  } as const;
  const userRows = rows.flatMap((row, index) =>
    row.kind === "message" && row.message.role === "user" ? [{ index, sentAt: row.createdAt }] : [],
  );
  // A background setup that settles after a follow-up belongs at the end of that turn.
  const lateTurn = placement.handedOff
    ? worktreeSetupSettledTurn(
        setup,
        userRows.map((row) => row.sentAt),
      )
    : -1;
  if (lateTurn > 0) {
    rows.splice(userRows[lateTurn + 1]?.index ?? rows.length, 0, setupRow);
    return;
  }
  const workingRowIndex = placement.ownsWorkingSlot
    ? rows.findIndex((row) => row.kind === "working")
    : -1;
  if (workingRowIndex >= 0) {
    rows.splice(workingRowIndex + 1, 0, setupRow);
    return;
  }
  const firstUserRowIndex = userRows[0]?.index ?? -1;
  rows.splice(
    firstUserRowIndex >= 0 ? firstUserRowIndex + 1 : rows.length,
    0,
    ...(placement.ownsWorkingSlot
      ? [
          {
            kind: "working",
            id: "working-indicator-row",
            createdAt: setup.startedAt,
          } as const,
          setupRow,
        ]
      : [setupRow]),
  );
}

function trailingThinkingRowShown(
  ctx: TimelineRowsContext,
  rows: ReadonlyArray<MessagesTimelineRow>,
  setupOwnsWorkingSlot: boolean,
): boolean {
  const { input, compaction } = ctx;
  const latestTimelineEntry = ctx.timelineEntries.at(-1);
  const replyIsStreaming =
    latestTimelineEntry?.kind === "message" &&
    latestTimelineEntry.message.role === "assistant" &&
    latestTimelineEntry.message.streaming;
  const hasActivityRow = rows.some((row) => row.kind === "work-live" && row.active);
  return (
    input.latestRun?.turnEnded !== true &&
    ctx.folds.workingAgents?.expanded !== false &&
    !replyIsStreaming &&
    !setupOwnsWorkingSlot &&
    !compaction.hasActiveCompaction &&
    !compaction.compactionOnlyRunFinished &&
    (ctx.activeTail.failed || (!hasActivityRow && !input.pendingApprovalRequestIds?.size))
  );
}

function trailingThinkingRows(ctx: TimelineRowsContext): MessagesTimelineRow[] {
  const { input, activeTail } = ctx;
  const createdAt = input.activeTurnStartedAt ?? null;
  const failedGroupAnchor = activeTail.failed ? activeTail.anchor : undefined;
  if (!failedGroupAnchor) {
    const waitingOn =
      ctx.unsettledRunId === null
        ? 0
        : runningSubagentsAtRunTail(
            withoutSubagentDelegationRows(input.timelineEntries),
            ctx.unsettledRunId,
          );
    return [
      {
        kind: "thinking",
        id: LIVE_ACTIVITY_ROW_ID,
        createdAt,
        ...(waitingOn > 0 ? { label: waitingOnSubagentsLabel(waitingOn, ctx.resolve) } : {}),
      },
    ];
  }
  const groupId = workGroupId(failedGroupAnchor.id);
  const expanded = input.expandedWorkGroupIds?.has(groupId) ?? false;
  const groupedEntries = activeTail.visibleEntries.map((entry) => entry.entry);
  return [
    { kind: "thinking", id: LIVE_ACTIVITY_ROW_ID, createdAt, groupId, expanded },
    ...(expanded
      ? [expandedWorkGroupRow(groupId, failedGroupAnchor.createdAt, groupedEntries)]
      : []),
    ...viewedImagesRows(groupId, failedGroupAnchor.createdAt, groupedEntries),
  ];
}

function appendTrailingActivityRows(
  ctx: TimelineRowsContext,
  rows: MessagesTimelineRow[],
  setupOwnsWorkingSlot: boolean,
): void {
  if (!ctx.input.isWorking) return;
  if (
    !rows.some((row) => row.kind === "working") &&
    ctx.activeTurnHeaderIndex === ctx.timelineEntries.length
  ) {
    appendWorkingRow(ctx, rows);
  }
  if (trailingThinkingRowShown(ctx, rows, setupOwnsWorkingSlot)) {
    rows.push(...trailingThinkingRows(ctx));
  }
}

function markGroupedTimelineRows(rows: ReadonlyArray<MessagesTimelineRow>): MessagesTimelineRow[] {
  return rows.map((row, index) => {
    if (timelineRowIsWorkLog(row) && timelineRowIsWorkLog(rows[index + 1])) {
      return { ...row, continuesWorkLog: true };
    }
    if (!timelineRowIsOwnUserMessage(row)) return row;
    const previous = rows[index - 1];
    const groupedWithNext = timelineRowIsOwnUserMessage(rows[index + 1]);
    const groupedWithPrevious = timelineRowIsOwnUserMessage(previous);
    const continuesSteer =
      groupedWithPrevious && messageIsSteer(row.message) && messageIsSteer(previous.message);
    if (!groupedWithNext && !groupedWithPrevious) return row;
    return { ...row, groupedWithNext, groupedWithPrevious, continuesSteer };
  });
}

export function deriveMessagesTimelineRows(
  input: {
    locale?: string;
    timelineEntries: ReadonlyArray<TimelineEntry>;
    pendingApprovalRequestIds?: ReadonlySet<RuntimeRequestId>;
    latestRun?: TimelineLatestRun | null;
    cutOffRun?: CutOffRun | undefined;
    runningRunId?: RunId | null;
    expandedRunIds?: ReadonlySet<RunId>;
    subagentRequests?: ReadonlyMap<ThreadId, "approval" | "user_input"> | undefined;
    expandedAttemptIds?: ReadonlySet<RunAttemptId>;
    expandedWorkGroupIds?: ReadonlySet<string>;
    isWorking: boolean;
    /** Native subagent work has no app run; runless entries form the live response. */
    runlessWorkActive?: boolean;
    activeTurnStartedAt?: string | null;
    turnDiffSummaries: ReadonlyArray<TurnDiffSummary>;
    supportsConversationRollback: boolean;
    threadStartCheckpointAvailable?: boolean;
    historyGaps?: ReadonlyArray<ThreadHistoryGapSeam> | undefined;
    availableRevertTurnCounts?: ReadonlyMap<RunId | null, number> | undefined;
    worktreeSetup?: WorktreeSetupSnapshot | null;
    toolCallVisibility?: ToolCallVisibility;
    /** Labs: a brief background update folds once a newer reply replaces it. */
    foldBackgroundUpdates?: boolean;
    revealedMessageId?: MessageId | null;
  },
  resolve: MessageResolver = mSource,
): MessagesTimelineRow[] {
  // A pending steer hasn't started a reply yet. Keep the current tools and live
  // thinking row together until the provider places the steer in the transcript.
  const unsettledRunId = deriveUnsettledRunId(input.latestRun ?? null, input.runningRunId ?? null);
  const isPendingSteer = (
    entry: TimelineEntry,
  ): entry is Extract<TimelineEntry, { kind: "message" }> =>
    entry.kind === "message" &&
    (entry.optimistic === true ||
      (entry.projectedItem?.item.status === "pending" && entry.message.runId === unsettledRunId)) &&
    timelineEntryIsSteer(entry);
  const pendingSteers = input.timelineEntries.filter(isPendingSteer);
  if (pendingSteers.length) {
    input = {
      ...input,
      timelineEntries: input.timelineEntries.filter((entry) => !isPendingSteer(entry)),
    };
  }
  const base = deriveTimelineRowsBase(input, resolve);
  const folds = deriveTimelineRowFolds(base);
  const timelineEntryById = new Map<string, TimelineEntry>();
  if (folds.foldsByAnchorEntryId.size > 0 || folds.supersededFoldsByAnchorEntryId.size > 0) {
    for (const entry of base.timelineEntries) timelineEntryById.set(entry.id, entry);
  }
  const compaction = deriveTimelineCompactionState(base);
  const ctx: TimelineRowsContext = {
    ...base,
    folds,
    timelineEntryById,
    activeTail: deriveActiveToolTail(base, folds),
    compaction,
    workingRowSuppressed: deriveWorkingRowSuppressed(base, compaction),
    lastCompactionRunId: null,
    pendingSecrets: [],
  };
  const rows: MessagesTimelineRow[] = [];
  for (let index = 0; index < ctx.timelineEntries.length;) {
    index = appendTimelineEntryRows(ctx, rows, index);
  }
  const setupPlacement = worktreeSetupPlacement(input);
  insertWorktreeSetupRow(ctx, rows, setupPlacement);
  appendTrailingActivityRows(ctx, rows, setupPlacement.ownsWorkingSlot);
  rows.push(...ctx.pendingSecrets);
  for (const steer of pendingSteers) {
    rows.push({
      ...steer,
      showAssistantMeta: false,
      showAssistantCopyButton: false,
      assistantCopyStreaming: false,
      revertTurnCount: ctx.revertTurnCountByUserMessageId.get(steer.message.id),
    });
  }

  return markGroupedTimelineRows(
    attachTrailingToolGroupsToAssistant(
      attachCreatedThreadSummaries(rows, ctx.timelineEntries, folds.collapsedFoldMemberIds),
    ),
  );
}

function timelineRowIsOwnUserMessage(
  row: MessagesTimelineRow | undefined,
): row is Extract<MessagesTimelineRow, { kind: "message" }> {
  return (
    row?.kind === "message" &&
    row.message.role === "user" &&
    resolveUserMessagePresentation(row.message).attribution === null
  );
}

function messageIsSteer(message: ChatMessage): boolean {
  return message.inputIntent === "steer" || message.inputIntent === "promoted_queued_to_steer";
}

function timelineRowIsWorkLog(row: MessagesTimelineRow | undefined): boolean {
  return (
    row !== undefined &&
    (row.kind === "work" ||
      row.kind === "work-toggle" ||
      row.kind === "work-live" ||
      row.kind === "thinking" ||
      (row.kind === "event" &&
        (row.projectedItem.item.type === "run_interrupt_result" ||
          row.projectedItem.item.type === "subagent")))
  );
}

function attachCreatedThreadSummaries(
  rows: MessagesTimelineRow[],
  timelineEntries: ReadonlyArray<TimelineEntry>,
  collapsedFoldMemberIds: ReadonlySet<string>,
): MessagesTimelineRow[] {
  const createdByRun = new Map<RunId, Array<Extract<MessagesTimelineRow, { kind: "event" }>>>();
  for (const entry of timelineEntries) {
    const projectedItem =
      entry.kind === "work"
        ? entry.entry.projectedItem
        : entry.kind === "event"
          ? entry.projectedItem
          : undefined;
    if (projectedItem?.item.type === "thread_created" && projectedItem.item.runId) {
      const runId = projectedItem.item.runId;
      const entries = createdByRun.get(runId) ?? [];
      entries.push({ kind: "event", id: entry.id, createdAt: entry.createdAt, projectedItem });
      createdByRun.set(runId, entries);
    }
  }
  if (createdByRun.size === 0) return rows;

  const terminalIndexes = new Map<RunId, number>();
  for (const [index, row] of rows.entries()) {
    if (row.kind === "message" && row.showAssistantMeta && row.message.runId) {
      terminalIndexes.set(row.message.runId, index);
    }
  }
  return rows.flatMap((row, index): MessagesTimelineRow[] => {
    if (row.kind === "event" && row.projectedItem.item.type === "thread_created") {
      const runId = row.projectedItem.item.runId;
      const terminalIndex = runId === null ? undefined : terminalIndexes.get(runId);
      if (
        terminalIndex !== undefined &&
        (collapsedFoldMemberIds.has(row.id) || index > terminalIndex)
      )
        return [];
    }
    if (row.kind === "message" && row.showAssistantMeta && row.message.runId) {
      return [
        row,
        ...(createdByRun.get(row.message.runId) ?? []).map((entry) => ({
          ...entry,
          id: `summary:${entry.id}`,
          resourceSummary: true,
        })),
      ];
    }
    return [row];
  });
}

const WORKTREE_SETUP_ROW_ID = "worktree-setup-row";

export type MessagesTimelineRowsInput = Parameters<typeof deriveMessagesTimelineRows>[0];

interface MessagesTimelineRowsProjection {
  readonly input: MessagesTimelineRowsInput;
  readonly rows: MessagesTimelineRow[];
}

/**
 * Runless (imported V1) turns and work after a steer fold under synthetic
 * keys, so the entry's own run id is not enough to open them.
 */
export function timelineTurnFoldRunIdsByEntryId(
  input: Pick<
    MessagesTimelineRowsInput,
    | "timelineEntries"
    | "latestRun"
    | "isWorking"
    | "runlessWorkActive"
    | "runningRunId"
    | "toolCallVisibility"
    | "foldBackgroundUpdates"
    | "revealedMessageId"
  >,
  m: M,
): ReadonlyMap<string, RunId> {
  const byEntryId = new Map<string, RunId>();
  for (const fold of deriveTimelineTurnFolds(input, m).values()) {
    for (const entryId of fold.hiddenEntryIds) byEntryId.set(entryId, fold.runId);
  }
  return byEntryId;
}

function sameCheckpointSummaries(
  previous: MessagesTimelineRowsInput["turnDiffSummaries"],
  next: MessagesTimelineRowsInput["turnDiffSummaries"],
): boolean {
  if (previous === next) return true;
  if (previous.length !== next.length) return false;
  for (const [index, summary] of previous.entries()) {
    if (!shallow(summary, next[index])) return false;
  }
  return true;
}

// Shell/checkpoint selectors rebuild summaries per event; compare contents.
function sameInputOutsideEntries(
  previous: MessagesTimelineRowsInput,
  input: MessagesTimelineRowsInput,
): boolean {
  const {
    timelineEntries: previousEntries,
    latestRun: previousRun,
    turnDiffSummaries: previousCheckpoints,
    expandedRunIds: previousExpandedRuns,
    expandedAttemptIds: previousExpandedAttempts,
    expandedWorkGroupIds: previousExpandedGroups,
    pendingApprovalRequestIds: previousPendingApprovalRequestIds,
    availableRevertTurnCounts: previousAvailableRevertTurnCounts,
    ...previousContext
  } = previous;
  const {
    timelineEntries,
    latestRun,
    turnDiffSummaries,
    expandedRunIds,
    expandedAttemptIds,
    expandedWorkGroupIds,
    pendingApprovalRequestIds,
    availableRevertTurnCounts,
    ...context
  } = input;
  const sameSets =
    shallow(previousExpandedRuns, expandedRunIds) &&
    shallow(previousExpandedAttempts, expandedAttemptIds) &&
    shallow(previousExpandedGroups, expandedWorkGroupIds) &&
    shallow(previousPendingApprovalRequestIds, pendingApprovalRequestIds) &&
    shallow(previousAvailableRevertTurnCounts, availableRevertTurnCounts);
  return (
    timelineEntries.length === previousEntries.length &&
    shallow(previousContext, context) &&
    shallow(previousRun, latestRun) &&
    sameSets &&
    sameCheckpointSummaries(previousCheckpoints, turnDiffSummaries)
  );
}

type MessageTimelineEntry = Extract<TimelineEntry, { kind: "message" }>;

interface StreamingEntryChanges {
  readonly replacements: Map<ChatMessage, MessageTimelineEntry>;
  readonly thoughts: Map<string, WorkLogEntry>;
  readonly plans: Map<string, ProposedPlan>;
}

function sameEntryPosition(previous: TimelineEntry, next: TimelineEntry): boolean {
  return (
    previous.kind === next.kind &&
    previous.id === next.id &&
    previous.createdAt === next.createdAt &&
    previous.attempt === next.attempt
  );
}

function isStreamingPlanUpdate(previous: ProposedPlan, next: ProposedPlan): boolean {
  const { planMarkdown: _before, updatedAt: _beforeAt, ...before } = previous;
  const { planMarkdown: _after, updatedAt: _afterAt, ...after } = next;
  return shallow(before, after);
}

function isStreamingProjectedItemUpdate(
  previous: MessageTimelineEntry["projectedItem"],
  next: MessageTimelineEntry["projectedItem"],
): boolean {
  if (previous === next) return true;
  return (
    previous !== undefined && next !== undefined && isStreamingTurnItemTextUpdate(previous, next)
  );
}

function recordStreamingMessageUpdate(
  changes: StreamingEntryChanges,
  previous: MessageTimelineEntry,
  next: MessageTimelineEntry,
): boolean {
  if (!isStreamingProjectedItemUpdate(previous.projectedItem, next.projectedItem)) return false;
  if (next.message === previous.message && next.projectedItem === previous.projectedItem) {
    return true;
  }
  if (!isStreamingMessageTextUpdate(previous.message, next.message)) return false;
  changes.replacements.set(previous.message, next);
  return true;
}

/** Records one entry's streaming change; false means the rows need a full rebuild. */
function recordStreamingEntryChange(
  changes: StreamingEntryChanges,
  previous: TimelineEntry,
  next: TimelineEntry,
): boolean {
  if (next === previous) return true;
  if (!sameEntryPosition(previous, next)) return false;
  if (next.kind === "work" && previous.kind === "work") {
    if (!isStreamingThoughtUpdate(previous.entry, next.entry)) return false;
    changes.thoughts.set(next.id, next.entry);
    return true;
  }
  if (next.kind === "proposed-plan" && previous.kind === "proposed-plan") {
    if (!isStreamingPlanUpdate(previous.proposedPlan, next.proposedPlan)) return false;
    changes.plans.set(next.id, next.proposedPlan);
    return true;
  }
  if (next.kind !== "message" || previous.kind !== "message") return false;
  return recordStreamingMessageUpdate(changes, previous, next);
}

function collectStreamingEntryChanges(
  previousEntries: ReadonlyArray<TimelineEntry>,
  timelineEntries: ReadonlyArray<TimelineEntry>,
): StreamingEntryChanges | null {
  const changes: StreamingEntryChanges = {
    replacements: new Map(),
    thoughts: new Map(),
    plans: new Map(),
  };
  for (const [index, entry] of timelineEntries.entries()) {
    if (!recordStreamingEntryChange(changes, previousEntries[index]!, entry)) return null;
  }
  return changes;
}

function replaceStreamingMessageRows(
  input: MessagesTimelineRowsInput,
  previous: MessagesTimelineRowsProjection,
): MessagesTimelineRow[] | null {
  if (!sameInputOutsideEntries(previous.input, input)) return null;
  const changes = collectStreamingEntryChanges(
    previous.input.timelineEntries,
    input.timelineEntries,
  );
  if (changes === null) return null;
  const { replacements, thoughts, plans } = changes;
  if (replacements.size === 0 && thoughts.size === 0 && plans.size === 0) return previous.rows;
  // Rows settle superseded thinking after tool visibility filtering, which these entries
  // have not seen; the fast path keeps item status, so the row's settled status still holds.
  const patchedThoughts = new Map<WorkLogEntry, WorkLogEntry>();
  const patchThought = (entry: WorkLogEntry) => {
    const thought = thoughts.get(entry.id);
    if (!thought) return entry;
    let patched = patchedThoughts.get(entry);
    if (!patched) {
      patched =
        entry.toolLifecycleStatus === thought.toolLifecycleStatus ||
        entry.toolLifecycleStatus === undefined
          ? thought
          : { ...thought, toolLifecycleStatus: entry.toolLifecycleStatus };
      patchedThoughts.set(entry, patched);
    }
    return patched;
  };
  const patchedGroups = new Map<WorkLogEntry[], WorkLogEntry[]>();
  const patchGroup = (group: WorkLogEntry[]) => {
    if (!group.some((entry) => thoughts.has(entry.id))) return group;
    const patched = patchedGroups.get(group) ?? group.map(patchThought);
    patchedGroups.set(group, patched);
    return patched;
  };
  const patchedLiveThoughtIds = new Set<string>();
  const rows = previous.rows.map((row): MessagesTimelineRow => {
    if (row.kind === "proposed-plan") {
      const proposedPlan = plans.get(row.id);
      return proposedPlan ? { ...row, proposedPlan } : row;
    }
    if (row.kind === "work-live") {
      const groupedEntries = patchGroup(row.groupedEntries);
      if (groupedEntries === row.groupedEntries) return row;
      for (const entry of groupedEntries) {
        if (thoughts.has(entry.id)) patchedLiveThoughtIds.add(entry.id);
      }
      return {
        ...row,
        entry: patchThought(row.entry),
        groupedEntries,
        ...(row.thought ? { thought: patchThought(row.thought) } : {}),
      };
    }
    if (row.kind === "work") {
      const groupedEntries = patchGroup(row.groupedEntries);
      return groupedEntries === row.groupedEntries ? row : { ...row, groupedEntries };
    }
    if (row.kind !== "message" && row.kind !== "assistant-meta") return row;
    const entry = replacements.get(row.message);
    return entry
      ? {
          ...row,
          message: entry.message,
          ...(entry.projectedItem === undefined ? {} : { projectedItem: entry.projectedItem }),
        }
      : row;
  });
  // Only a live row holds thinking without deriving a label from its text. Settled
  // groups, folded turns, and work toggles summarize it, so they need the full rebuild.
  for (const id of thoughts.keys()) if (!patchedLiveThoughtIds.has(id)) return null;
  return rows;
}

/**
 * Rows read a thought's text only through its blankness (visibility, the live
 * thought line) and through labels that live rows do not store.
 */
function isStreamingThoughtUpdate(previous: WorkLogEntry, next: WorkLogEntry): boolean {
  if (
    previous.itemType !== "reasoning" ||
    previous.projectedItem === undefined ||
    next.projectedItem === undefined ||
    !isStreamingTurnItemTextUpdate(previous.projectedItem, next.projectedItem) ||
    Boolean(previous.detail?.trim()) !== Boolean(next.detail?.trim())
  ) {
    return false;
  }
  const {
    detail: _before,
    structuredPayload: _beforeItem,
    projectedItem: _beforeRow,
    ...rest
  } = previous;
  const {
    detail: _after,
    structuredPayload: _afterItem,
    projectedItem: _afterRow,
    ...nextRest
  } = next;
  return shallow(rest, nextRest);
}

export function deriveMessagesTimelineRowsWithState(
  input: MessagesTimelineRowsInput,
  previous: MessagesTimelineRowsProjection | null = null,
  resolve: MessageResolver = mSource,
): MessagesTimelineRowsProjection {
  return {
    input,
    rows:
      (previous === null ? null : replaceStreamingMessageRows(input, previous)) ??
      deriveMessagesTimelineRows(input, resolve),
  };
}

export function computeStableMessagesTimelineRows(
  rows: MessagesTimelineRow[],
  previous: StableMessagesTimelineRowsState,
): StableMessagesTimelineRowsState {
  const sameOrder =
    rows.length === previous.byId.size &&
    rows.every((row, index) => row.id === previous.result[index]?.id);
  const rebuiltIndex = sameOrder ? null : new Map<string, number>();
  let anyChanged = !sameOrder;
  const result = rows.map((row, index) => {
    rebuiltIndex?.set(row.id, index);
    const oldIndex = sameOrder ? index : previous.byId.get(row.id);
    const prior = oldIndex === undefined ? undefined : previous.result[oldIndex];
    const stable = prior && (prior === row || isRowUnchanged(prior, row)) ? prior : row;
    anyChanged ||= previous.result[index] !== stable;
    return stable;
  });
  return anyChanged ? { byId: rebuiltIndex ?? previous.byId, result } : previous;
}

// Reused entries keep their references; only redecoded or rebuilt entries need deep equality.
function sameWorkEntries(a: ReadonlyArray<WorkLogEntry>, b: ReadonlyArray<WorkLogEntry>): boolean {
  if (a.length === b.length && a.every((entry, index) => entry === b[index])) return true;
  return Equal.equals(a, b);
}

function sameFields<T>(a: T, b: T, keys: ReadonlyArray<keyof T>): boolean {
  return keys.every((key) => a[key] === b[key]);
}

function sameIds(a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

function isRowUnchanged(a: MessagesTimelineRow, b: MessagesTimelineRow): boolean {
  if (!sameFields(a, b, ["kind", "id", "continuesWorkLog"])) return false;

  switch (a.kind) {
    case "working":
      return (
        sameFields(a, b as typeof a, ["createdAt", "compacting"]) &&
        shallow(a.agents, (b as typeof a).agents)
      );
    case "thinking":
      return sameFields(a, b as typeof a, ["createdAt", "groupId", "expanded", "label"]);
    case "worktree-setup":
      return sameFields(a, b as typeof a, ["snapshot", "embedded"]);

    case "assistant-meta":
      return sameFields(a, b as typeof a, [
        "createdAt",
        "projectedItem",
        "message",
        "showAssistantCopyButton",
        "assistantCopyStreaming",
      ]);

    case "attempt-fold":
    case "turn-fold": {
      const bf = b as typeof a;
      return (
        sameFields(a, bf, ["createdAt", "label", "expanded"]) &&
        (a.kind !== "turn-fold" || (bf.kind === "turn-fold" && shallow(a.agents, bf.agents))) &&
        sameIds(a.deferredWorkItemIds ?? [], bf.deferredWorkItemIds ?? [])
      );
    }

    case "context-compaction":
      return sameFields(a, b as typeof a, [
        "createdAt",
        "label",
        "active",
        "title",
        "failed",
        "failure",
      ]);

    case "proposed-plan":
      return sameFields(a, b as typeof a, ["proposedPlan"]);

    case "viewed-images": {
      const bv = b as typeof a;
      return (
        a.createdAt === bv.createdAt &&
        a.images.length === bv.images.length &&
        a.images.every((image, index) => {
          const other = bv.images[index];
          return (
            image.path === other?.path &&
            image.pending === other?.pending &&
            image.dimensions === other?.dimensions
          );
        })
      );
    }

    case "html-render": {
      // Tool updates rebuild entries; preserve frames for unchanged pages.
      const bh = b as typeof a;
      return a.createdAt === bh.createdAt && htmlRenderReferencesEqual(a.htmlRender, bh.htmlRender);
    }

    case "sent-message":
      return sameFields(a, b as typeof a, ["createdAt", "text"]);

    case "home-widget": {
      const bw = b as typeof a;
      return a.createdAt === bw.createdAt && a.widgetId === bw.widgetId;
    }

    case "mcp-app": {
      const bm = b as typeof a;
      return (
        sameFields(a, bm, ["createdAt", "revision"]) && mcpAppReferencesEqual(a.mcpApp, bm.mcpApp)
      );
    }

    case "event": {
      const be = b as typeof a;
      return (
        sameFields(a, be, ["projectedItem", "resourceSummary", "stoppedBy"]) &&
        shallow(a.agentDisclosure, be.agentDisclosure) &&
        Equal.equals(a.subagents, be.subagents)
      );
    }

    case "work": {
      const bw = b as typeof a;
      return (
        sameFields(a, bw, ["isExpandedToolGroup", "displayLabel"]) &&
        sameWorkEntries(a.groupedEntries, bw.groupedEntries)
      );
    }

    case "work-live": {
      const bw = b as typeof a;
      return (
        sameFields(a, bw, ["createdAt", "groupId", "expanded", "active"]) &&
        Equal.equals(a.entry, bw.entry) &&
        sameWorkEntries(a.groupedEntries, bw.groupedEntries)
      );
    }

    case "work-toggle": {
      const bw = b as typeof a;
      return (
        sameFields(a, bw, [
          "createdAt",
          "runId",
          "groupId",
          "hiddenCount",
          "expanded",
          "summary",
          "summaryKind",
          "toolSurface",
          "hasFailure",
        ]) && Equal.equals(a.toolIcon, bw.toolIcon)
      );
    }

    case "message":
      return sameFields(a, b as typeof a, [
        "message",
        "projectedItem",
        "showAssistantMeta",
        "assistantMetaBelow",
        "suppressEmptyResponse",
        "showAssistantCopyButton",
        "assistantCopyStreaming",
        "revertTurnCount",
        "groupedWithNext",
        "groupedWithPrevious",
        "continuesSteer",
      ]);
  }
}

export function handoffRunsSignature(runs: ReadonlyArray<HandoffTimelineRun>): string {
  return runs
    .map(
      (run) =>
        `${run.id}\0${run.providerInstanceId}\0${run.ordinal}\0${run.modelSelection.instanceId}\0${run.modelSelection.model}`,
    )
    .join("\n");
}

// Expanded-id sets can be rebuilt during render without changing which rows are visible.
export function sameRowsInput(
  left: MessagesTimelineRowsInput,
  right: MessagesTimelineRowsInput,
): boolean {
  for (const key of Object.keys(right) as Array<keyof MessagesTimelineRowsInput>) {
    const previous = left[key];
    const next = right[key];
    if (Object.is(previous, next)) continue;
    if (previous instanceof Set && next instanceof Set && shallow(previous, next)) continue;
    return false;
  }
  return Object.keys(left).length === Object.keys(right).length;
}
