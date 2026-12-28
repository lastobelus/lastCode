import type { RunFolds } from "@t3tools/client-runtime/work-log/run-folds";
import type { MessageId, RunId, RunAttemptId } from "@t3tools/contracts/baseSchemas";

export interface TimelineRunObservation {
  readonly threadKey: string | null;
  readonly hydrated: boolean;
  readonly runId: RunId | null;
}

export function observeTimelineRun(
  previous: TimelineRunObservation | null,
  input: TimelineRunObservation & {
    readonly queued: boolean;
    readonly messageId: MessageId | null;
  },
): { observation: TimelineRunObservation; anchorMessageId: MessageId | null } {
  const observation = {
    threadKey: input.threadKey,
    hydrated: input.hydrated,
    runId: input.queued ? null : input.runId,
  };
  if (previous?.threadKey !== input.threadKey || !previous.hydrated) {
    return { observation, anchorMessageId: null };
  }
  if (
    !input.hydrated ||
    input.runId === null ||
    input.queued ||
    previous.runId === input.runId ||
    input.messageId === null
  ) {
    return { observation: previous, anchorMessageId: null };
  }
  return { observation, anchorMessageId: input.messageId };
}

// Match the titlebar fade inset so draft promotion preserves the first row's position.
export const CHAT_TIMELINE_ANCHOR_OFFSET = 24;

export type TimelineScrollMode = "following-end" | "anchoring-new-turn" | "free-scrolling";

interface TimelineListMeasurementState {
  readonly data: readonly unknown[];
  readonly scroll: number;
  readonly scrollLength: number;
  readonly positionAtIndex: (index: number) => number | undefined;
  readonly sizeAtIndex: (index: number) => number | undefined;
}

function getRowBottom(state: TimelineListMeasurementState, index: number): number | null {
  const top = state.positionAtIndex(index);
  const height = state.sizeAtIndex(index);
  if (
    typeof top !== "number" ||
    typeof height !== "number" ||
    !Number.isFinite(top) ||
    !Number.isFinite(height)
  ) {
    return null;
  }

  return top + Math.max(1, height);
}

/**
 * The list's own content length includes the composer inset spacer, so this
 * measures from the last row instead. Unknown row positions or an unmeasured
 * viewport counts as fitting.
 */
export function timelineContentOverflowsViewport(
  state: TimelineListMeasurementState | undefined,
  input: { readonly composerInset: number; readonly anchorOffset: number },
): boolean {
  if (!state || !state.data || state.data.length === 0) {
    return false;
  }
  const scrollLength = state.scrollLength;
  if (typeof scrollLength !== "number" || !Number.isFinite(scrollLength) || scrollLength <= 0) {
    return false;
  }
  const lastIndex = state.data.length - 1;
  // Overflow can use an unmeasured tail's lower bound.
  const lastTop = state.positionAtIndex(lastIndex);
  const lastBottom =
    getRowBottom(state, lastIndex) ??
    (typeof lastTop === "number" && Number.isFinite(lastTop) ? lastTop + 1 : null);
  if (lastBottom === null) {
    return false;
  }
  const visibleScrollLength = Math.max(0, scrollLength - input.composerInset - input.anchorOffset);
  return lastBottom > visibleScrollLength;
}

export interface RememberedTimelinePosition {
  readonly rowId: string;
  readonly offsetWithinRow: number;
  readonly scrollOffset: number;
  readonly atEnd: boolean;
}

export interface RememberedTimelineDisclosures {
  readonly runs: RunFolds;
  readonly workGroups: ReadonlySet<string>;
  readonly attempts: ReadonlySet<RunAttemptId>;
  readonly workGroupState: {
    scrollPositions: Map<string, { readonly entryId: string; readonly offset: number }>;
    expandedEntries: Set<string>;
  };
}

interface RememberedTimelineState {
  readonly position?: RememberedTimelinePosition;
  readonly disclosures?: RememberedTimelineDisclosures;
}

const rememberedTimelineStates = new Map<string, RememberedTimelineState>();

export function readTimelinePosition(threadKey: string) {
  return rememberedTimelineStates.get(threadKey)?.position;
}

export function readTimelineDisclosures(threadKey: string) {
  return rememberedTimelineStates.get(threadKey)?.disclosures;
}

export function rememberTimelineDisclosures(
  threadKey: string,
  disclosures: RememberedTimelineDisclosures,
) {
  rememberTimelineState(threadKey, { disclosures });
}

export function rememberTimelinePosition(
  threadKey: string,
  position: RememberedTimelinePosition,
  liveFollowEnabled: boolean,
) {
  rememberTimelineState(threadKey, {
    position: { ...position, atEnd: liveFollowEnabled || position.atEnd },
  });
}

function rememberTimelineState(threadKey: string, update: RememberedTimelineState) {
  const previous = rememberedTimelineStates.get(threadKey);
  rememberedTimelineStates.delete(threadKey);
  rememberedTimelineStates.set(threadKey, { ...previous, ...update });
  if (rememberedTimelineStates.size > 100) {
    const oldest = rememberedTimelineStates.keys().next().value;
    if (oldest !== undefined) rememberedTimelineStates.delete(oldest);
  }
}
