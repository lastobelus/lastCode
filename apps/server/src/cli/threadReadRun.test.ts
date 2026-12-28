import { it } from "@effect/vitest";
import { RunAttemptId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import { expect, vi } from "vite-plus/test";

import { presentThreadReadRun, readOfflineThreadProjection } from "./threadReadRun.ts";

const activeAttemptId = RunAttemptId.make("active-attempt");
const run = {
  id: "latest-run",
  ordinal: 2,
  activeAttemptId,
  modelSelection: {
    instanceId: "codex",
    model: "requested-model",
    options: [{ id: "reasoningEffort", value: "high" }],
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

it.effect(
  "reads the latest run's exact attempt when the offline transcript window omits its turns",
  () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("recorded-thread");
      const olderRun = { ...run, ordinal: 1, activeAttemptId: previousAttemptTurn.runAttemptId };
      const projection = {
        runs: [run, olderRun],
        providerTurns: [previousAttemptTurn],
      } as unknown as OrchestrationV2ThreadProjection;
      const getThreadRecords = vi
        .fn()
        .mockReturnValue(Effect.succeed({ providerTurns: [firstTurn] }));
      const result = yield* readOfflineThreadProjection(
        {
          getThreadSnapshotWindow: () =>
            Effect.succeed({ schemaVersion: 2, snapshotSequence: 0, projection }),
          getThreadRecords,
        },
        threadId,
        1,
      );

      expect(getThreadRecords).toHaveBeenCalledWith(threadId, ["providerTurns"], {
        providerTurnAttemptIds: [activeAttemptId],
      });
      expect(presentThreadReadRun(run, result.providerTurns)).toEqual({
        ...run,
        executedModel: "first-model",
      });
    }),
);
