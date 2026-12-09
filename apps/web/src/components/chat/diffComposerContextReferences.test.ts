import { expect, it } from "vite-plus/test";
import { diffComposerContextReferences } from "./diffComposerContextReferences";

it("keeps live order and restores only missing known chips in prompt order", () => {
  const live = ["second", "deleted", "first"];
  const retained = new Map([
    ["second", "stale"],
    ["undo-b", "restored B"],
    ["undo-a", "restored A"],
  ]);
  expect(
    diffComposerContextReferences(
      new Set(["first", "undo-a", "unknown", "undo-b", "second"]),
      live,
      { retained, idOf: (value) => value },
    ),
  ).toEqual({
    kept: ["second", "first"],
    removed: ["deleted"],
    restored: ["restored A", "restored B"],
  });
});
