import type {
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import { expect, it } from "@effect/vitest";

import type { ThreadManagementServiceShape } from "../orchestration-v2/ThreadManagementService.ts";
import { readCurrentQueueWait } from "./LastCodeQueueWait.ts";

it.effect("reads running work from the authorized records even when a sidebar omits it", () =>
  Effect.gen(function* () {
    const compaction = {
      id: "run:auto-compact",
      status: "running",
      activeAttemptId: "attempt:auto-compact",
      ordinal: 1,
    } as OrchestrationV2Run;
    const queued = { id: "run:queued", status: "queued", ordinal: 2 } as OrchestrationV2Run;
    const projection = {
      thread: { id: "thread:fixture", projectId: "project:fixture" },
      runs: [compaction, queued],
      providerTurns: [{ runAttemptId: compaction.activeAttemptId, status: "running" }],
      runtimeRequests: [],
    } as unknown as OrchestrationV2ThreadProjection;
    const threadManagement = {
      getProjectThreadRecords: () =>
        Effect.succeed({ turnItems: [], providerThreads: [], providerSessions: [] }),
    } as unknown as Pick<ThreadManagementServiceShape, "getProjectThreadRecords">;

    const reason = yield* readCurrentQueueWait(threadManagement, projection, [queued]);
    expect(reason).toBe("running_turn");
  }),
);
