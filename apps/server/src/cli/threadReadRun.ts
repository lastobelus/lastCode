import {
  latestProviderTurnForAttempt,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";

import type { ProjectionStoreV2Shape } from "../orchestration-v2/ProjectionStore.ts";

export function presentThreadReadRun<Run extends Pick<OrchestrationV2Run, "activeAttemptId">>(
  run: Run | undefined,
  providerTurns: ReadonlyArray<
    Pick<OrchestrationV2ProviderTurn, "runAttemptId" | "ordinal" | "model">
  >,
) {
  if (run === undefined) return null;
  return {
    ...run,
    executedModel: latestProviderTurnForAttempt(providerTurns, run.activeAttemptId)?.model ?? null,
  };
}

export const readOfflineThreadProjection = Effect.fn("readOfflineThreadProjection")(function* (
  query: Pick<ProjectionStoreV2Shape, "getThreadSnapshotWindow" | "getThreadRecords">,
  threadId: ThreadId,
  turnLimit: number,
) {
  const { projection } = yield* query.getThreadSnapshotWindow(threadId, {
    rowLimit: 2_000,
    userTurnLimit: turnLimit,
  });
  const latestRun = projection.runs.toSorted((left, right) => right.ordinal - left.ordinal)[0];
  if (latestRun?.activeAttemptId == null) return projection;

  // A transcript window can retain a run but omit some or all of its provider turns.
  const { providerTurns } = yield* query.getThreadRecords(threadId, ["providerTurns"], {
    providerTurnAttemptIds: [latestRun.activeAttemptId],
  });
  return { ...projection, providerTurns };
});
