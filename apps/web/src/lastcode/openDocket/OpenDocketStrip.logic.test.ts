import {
  LastCodeOpenDocketAskId,
  type LastCodeOpenDocketListing,
  type LastCodeOpenDocketSummary,
} from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import {
  afterCloseRevision,
  orderOpenAsks,
  stripRevision,
  undoRowVisible,
} from "./OpenDocketStrip.logic";

const createdAt = "2026-01-01T12:00:00.000Z";
const sample = (
  id: string,
  state: LastCodeOpenDocketSummary["state"],
): LastCodeOpenDocketSummary => ({
  id: LastCodeOpenDocketAskId.make(id),
  state,
  version: 1,
  blocking: false,
  title: id,
  source: state === "draft" ? "detector" : "agent",
  createdAt,
  updatedAt: createdAt,
});

it("orders ready, waiting, and detector drafts with stable ties", () => {
  const asks = [
    sample("f", "draft"),
    sample("c", "ready"),
    sample("a", "waiting"),
    sample("b", "ready"),
  ];
  expect(orderOpenAsks(asks).map(({ id }) => id)).toEqual(["b", "c", "a", "f"]);
});

it("keeps Undo during its own stream update and clears it on the next change", () => {
  const ask = sample("first", "waiting");
  const other = sample("second", "ready");
  const initial: LastCodeOpenDocketListing = { closedCount: 1, asks: [ask, other] };
  const before = stripRevision(initial);
  const after = afterCloseRevision(initial, ask.id);
  expect(undoRowVisible(before, before, after)).toBe(true);
  expect(undoRowVisible(stripRevision({ closedCount: 2, asks: [other] }), before, after)).toBe(
    true,
  );
  expect(
    undoRowVisible(
      stripRevision({ closedCount: 2, asks: [{ ...other, version: 2 }] }),
      before,
      after,
    ),
  ).toBe(false);
});
