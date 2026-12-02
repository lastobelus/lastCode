import { describe, expect, it } from "vite-plus/test";
import { captureDisclosurePositions, disclosureRowOffset } from "./threadFeedDisclosurePositions";

const rows = [{ id: "first" }, { id: "anchor" }, { id: "after" }];
const state = {
  data: rows,
  indexByKey: (key: string) => (rows.findIndex((row) => row.id === key) === -1 ? undefined : 1),
  positionAtIndex: (index: number) => [0, 100, 160][index]!,
  sizeAtIndex: () => 40,
  elementAtIndex: () => null,
  startBuffered: 0,
  endBuffered: 3,
  isAtEnd: false,
  isFollowingEnd: false,
};

describe("feed disclosure positions", () => {
  it("snapshots buffered rows relative to the anchor and tracks the content end", () => {
    expect(captureDisclosurePositions(state, rows, "anchor", false)).toEqual({
      positions: new Map([
        ["first", -100],
        ["anchor", 0],
        ["after", 60],
      ]),
      anchorIndex: 1,
      anchorToEnd: 100,
    });
    expect(captureDisclosurePositions(state, rows, "missing", false)).toBeNull();
  });

  it("measures the displayed position when a second disclosure interrupts the transition", () => {
    const measured = {
      ...state,
      elementAtIndex: (index: number) => ({
        getBoundingClientRect: () => ({ top: 30 }),
        firstElementChild: index === 2 ? { getBoundingClientRect: () => ({ top: 70 }) } : null,
      }),
    };
    expect(captureDisclosurePositions(measured, rows, "anchor", true)?.positions.get("after")).toBe(
      40,
    );
    expect(
      captureDisclosurePositions(measured, rows, "anchor", false)?.positions.get("after"),
    ).toBe(60);
  });

  it("moves only rows below the active disclosure while keeping the anchor fixed", () => {
    const layout = captureDisclosurePositions(state, rows, "anchor", false)!;
    const expanded = { ...state, positionAtIndex: (index: number) => [0, 100, 220][index]! };
    expect(disclosureRowOffset(expanded, layout, 0, -100)).toBe(0);
    expect(disclosureRowOffset(expanded, layout, 2, 60)).toBe(-60);
  });

  it.each([{ isAtEnd: true }, { isFollowingEnd: true }])(
    "holds the viewport's end instead when %j",
    (end) => {
      const layout = captureDisclosurePositions(state, rows, "anchor", false)!;
      const expanded = {
        ...state,
        ...end,
        positionAtIndex: (index: number) => [0, 100, 220][index]!,
      };
      expect(disclosureRowOffset(expanded, layout, 1, 0)).toBe(60);
      expect(disclosureRowOffset(expanded, layout, 2, 60)).toBe(0);
    },
  );
});
