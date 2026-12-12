import type { LegendListRef } from "@legendapp/list/react-native";

type ListState = ReturnType<LegendListRef["getState"]>;
type PositionState = Pick<ListState, "data" | "positionAtIndex" | "sizeAtIndex">;
type BufferedState = PositionState &
  Pick<ListState, "indexByKey" | "elementAtIndex" | "startBuffered" | "endBuffered">;

type DisclosurePositions = {
  readonly positions: ReadonlyMap<string, number>;
  readonly anchorIndex: number;
  readonly anchorToEnd: number;
};

export function captureDisclosurePositions(
  state: BufferedState,
  rows: ReadonlyArray<{ readonly id: string }>,
  anchorKey: string,
  motionInProgress: boolean,
): DisclosurePositions | null {
  const anchorIndex = state.indexByKey(anchorKey);
  if (anchorIndex === undefined) return null;
  const anchor = state.positionAtIndex(anchorIndex);
  const anchorTop = state.elementAtIndex(anchorIndex)?.getBoundingClientRect().top;
  const positions = new Map<string, number>();
  for (let index = state.startBuffered; index <= state.endBuffered; index++) {
    const row = rows[index];
    if (!row) continue;
    const displayed = motionInProgress
      ? state.elementAtIndex(index)?.firstElementChild?.getBoundingClientRect().top
      : undefined;
    positions.set(
      row.id,
      relativeDisclosurePosition(state, { index, anchor, anchorTop, displayed }),
    );
  }
  return { positions, anchorIndex, anchorToEnd: (feedContentEnd(state) ?? anchor) - anchor };
}

function relativeDisclosurePosition(
  state: PositionState,
  input: {
    index: number;
    anchor: number;
    anchorTop: number | undefined;
    displayed: number | undefined;
  },
) {
  const { index, anchor, anchorTop, displayed } = input;
  return displayed !== undefined && anchorTop !== undefined
    ? displayed - anchorTop
    : state.positionAtIndex(index) - anchor;
}

function feedContentEnd(state: PositionState): number | undefined {
  const last = state.data.length - 1;
  if (last < 0) return undefined;
  const position = state.positionAtIndex(last);
  return position === undefined ? undefined : position + state.sizeAtIndex(last);
}

// With end following, or when a collapse clamps the scroll, the content end stays put.
export function disclosureRowOffset(
  state: PositionState & Pick<ListState, "isAtEnd" | "isFollowingEnd">,
  layout: DisclosurePositions,
  index: number,
  previous: number,
) {
  const position = state.positionAtIndex(index);
  if (position === undefined) return 0;
  if (state.isFollowingEnd || state.isAtEnd) {
    const end = feedContentEnd(state);
    return end === undefined ? 0 : previous - layout.anchorToEnd - (position - end);
  }
  if (previous <= 0) return 0;
  const anchor = state.positionAtIndex(layout.anchorIndex);
  return anchor === undefined ? 0 : previous - (position - anchor);
}
