import { describe, expect, it } from "vite-plus/test";
import {
  lastUserMessageViewport,
  lastUserMessageViewOffset,
  nativeLastUserMessageDirection,
} from "./lastUserMessageNavigation";

type Input = Parameters<typeof nativeLastUserMessageDirection>[0];

function listGeometry(
  rows: ReadonlyArray<{ key: string; position: number; measuredSize?: number }>,
  start: number,
  end: number,
): Input["state"] {
  return {
    data: rows,
    start,
    end,
    indexByKey: (key) => {
      const index = rows.findIndex((row) => row.key === key);
      return index < 0 ? undefined : index;
    },
    positionAtIndex: (index) => rows[index]?.position ?? NaN,
    sizeAtIndex: (index) => rows[index]?.measuredSize ?? NaN,
  };
}

describe("native last user message geometry", () => {
  it("subtracts the keyboard and composer without reserving an Android in-flow question twice", () => {
    const state = listGeometry(
      [
        { key: "reading", position: 0, measuredSize: 690 },
        { key: "target", position: 690, measuredSize: 80 },
      ],
      0,
      1,
    );
    const input: Omit<Input, "viewport"> = {
      state,
      anchor: { key: "reading", offset: 0 },
      destination: { kind: "row", key: "target", bounds: { y: 0, height: 80 } },
    };
    expect(
      nativeLastUserMessageDirection({
        ...input,
        viewport: lastUserMessageViewport(800, 48, 142, 300),
      }),
    ).toBe("down");
    expect(
      nativeLastUserMessageDirection({ ...input, viewport: lastUserMessageViewport(710, 0, 0, 0) }),
    ).toBeNull();
    expect(
      nativeLastUserMessageDirection({ ...input, viewport: lastUserMessageViewport(0, 0, 0, 0) }),
    ).toBeNull();
  });

  it("uses the one-page threshold only after the intervening row is measured", () => {
    const input: Omit<Input, "state"> = {
      viewport: { top: 0, bottom: 300 },
      anchor: { key: "reading", offset: 0 },
      destination: { kind: "row", key: "target", bounds: { y: 20, height: 60 } },
    };
    const rows = [
      { key: "reading", position: 0, measuredSize: 300 },
      { key: "intervening", position: 300 },
      { key: "target", position: 580, measuredSize: 100 },
    ];
    expect(nativeLastUserMessageDirection({ ...input, state: listGeometry(rows, 0, 0) })).toBe(
      "down",
    );
    rows[1] = { ...rows[1]!, measuredSize: 280 };
    expect(
      nativeLastUserMessageDirection({ ...input, state: listGeometry(rows, 0, 0) }),
    ).toBeNull();
    rows[2] = { ...rows[2]!, position: 581 };
    expect(nativeLastUserMessageDirection({ ...input, state: listGeometry(rows, 0, 0) })).toBe(
      "down",
    );
  });

  it("hides as soon as measurement shows a tall prompt intersecting the viewport", () => {
    const input: Omit<Input, "state"> = {
      viewport: { top: 0, bottom: 300 },
      anchor: { key: "reading", offset: 0 },
      destination: { kind: "row", key: "target", bounds: { y: 0, height: 640 } },
    };
    const rows = [
      { key: "target", position: 0 },
      { key: "reading", position: 600, measuredSize: 300 },
    ];
    expect(nativeLastUserMessageDirection({ ...input, state: listGeometry(rows, 1, 1) })).toBe(
      "up",
    );
    rows[0] = { ...rows[0]!, measuredSize: 640 };
    expect(
      nativeLastUserMessageDirection({ ...input, state: listGeometry(rows, 1, 1) }),
    ).toBeNull();
  });

  it("locates the same unloaded gap above or below the viewport using its seam row", () => {
    const rows = [
      { key: "before", position: 0, measuredSize: 500 },
      { key: "seam", position: 500, measuredSize: 500 },
      { key: "after", position: 1000, measuredSize: 500 },
    ];
    const input: Omit<Input, "anchor"> = {
      viewport: { top: 20, bottom: 420 },
      state: listGeometry(rows, 0, 2),
      destination: { kind: "gap", seamRowKey: "seam" },
    };
    expect(nativeLastUserMessageDirection({ ...input, anchor: { key: "before", offset: 0 } })).toBe(
      "down",
    );
    expect(nativeLastUserMessageDirection({ ...input, anchor: { key: "after", offset: 0 } })).toBe(
      "up",
    );
  });

  it("uses the offscreen direction when measured rows are separated by an unloaded gap", () => {
    const rows = [
      { key: "earlier", position: 0, measuredSize: 160 },
      { key: "seam", position: 160, measuredSize: 40 },
      { key: "later", position: 200, measuredSize: 120 },
    ];
    const input = {
      viewport: { top: 0, bottom: 100 },
      gapRowKeys: ["seam"],
    };
    const upward: Input = {
      ...input,
      state: listGeometry(rows, 2, 2),
      anchor: { key: "later", offset: 0 },
      destination: { kind: "row", key: "earlier", bounds: { y: 80, height: 80 } },
    };
    const downward: Input = {
      ...input,
      state: listGeometry(rows, 0, 0),
      anchor: { key: "earlier", offset: 60 },
      destination: { kind: "row", key: "later", bounds: { y: 0, height: 120 } },
    };

    expect(nativeLastUserMessageDirection(upward)).toBe("up");
    expect(nativeLastUserMessageDirection(downward)).toBe("down");
    expect(nativeLastUserMessageDirection({ ...upward, gapRowKeys: [] })).toBeNull();
    expect(nativeLastUserMessageDirection({ ...downward, gapRowKeys: [] })).toBeNull();
    expect(
      nativeLastUserMessageDirection({ ...downward, viewport: { top: 0, bottom: 160 } }),
    ).toBeNull();
  });

  it("aligns within iOS's native inset or Android's in-flow header and clamps at the end", () => {
    const geometry = { topInset: 56, messageY: 44, rowOffsetInViewport: 200, distanceFromEnd: 240 };
    expect(lastUserMessageViewOffset({ ...geometry, nativeTopInset: true })).toBe(-40);
    expect(lastUserMessageViewOffset({ ...geometry, nativeTopInset: false })).toBe(16);
    expect(
      lastUserMessageViewOffset({ ...geometry, nativeTopInset: false, distanceFromEnd: 160 }),
    ).toBe(40);
  });
});
