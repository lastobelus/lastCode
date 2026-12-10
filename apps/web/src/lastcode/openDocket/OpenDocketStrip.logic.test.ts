import { orderOpenAsks } from "@t3tools/client-runtime/state/lastcode-open-docket";
import { LastCodeOpenDocketAskId, type LastCodeOpenDocketSummary } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { undoRowVisible } from "./OpenDocketStrip.logic";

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

it("keeps Undo for its own change and cannot revive it after reopening and closing again", () => {
  const beforeDone = 5;
  expect(undoRowVisible(5, beforeDone)).toBe(true);
  expect(undoRowVisible(6, beforeDone)).toBe(true);
  expect(undoRowVisible(7, beforeDone)).toBe(false);
  expect(undoRowVisible(8, beforeDone)).toBe(false);
});
