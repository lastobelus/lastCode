import { RunAttemptId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { presentThreadReadRun } from "./threadReadRun.ts";

const activeAttemptId = RunAttemptId.make("active-attempt");
const run = {
  id: "latest-run",
  ordinal: 2,
  activeAttemptId,
  modelSelection: {
    instanceId: "codex",
    model: "requested-model",
    options: { reasoningEffort: "high" },
  },
};
const previousAttemptTurn = {
  runAttemptId: RunAttemptId.make("previous-attempt"),
  ordinal: 3,
  model: "previous-attempt-model",
};
const firstTurn = { runAttemptId: activeAttemptId, ordinal: 1, model: "first-model" };

it("preserves the run and reports the latest model observed for its active attempt", () => {
  expect(
    presentThreadReadRun(run, [
      { runAttemptId: activeAttemptId, ordinal: 2, model: "observed-model" },
      previousAttemptTurn,
      firstTurn,
    ]),
  ).toEqual({ ...run, executedModel: "observed-model" });
});

it("reports no model when the active attempt lacks current evidence", () => {
  expect(presentThreadReadRun(run, [previousAttemptTurn])).toEqual({ ...run, executedModel: null });
  expect(
    presentThreadReadRun(run, [firstTurn, { runAttemptId: activeAttemptId, ordinal: 2 }]),
  ).toEqual({ ...run, executedModel: null });
});
