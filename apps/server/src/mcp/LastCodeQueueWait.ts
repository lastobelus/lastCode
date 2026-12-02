import type {
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
  RunId,
} from "@t3tools/contracts";
import { currentQueueWait } from "@t3tools/shared/lastcodeQueueWait";
import * as Effect from "effect/Effect";

import type { ThreadManagementServiceShape } from "../orchestration-v2/ThreadManagementService.ts";

export const readCurrentQueueWait = Effect.fn("LastCodeQueueWait.read")(function* (
  threadManagement: Pick<ThreadManagementServiceShape, "getProjectThreadRecords">,
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "runs" | "providerTurns" | "runtimeRequests"
  >,
  recentRuns: ReadonlyArray<OrchestrationV2Run>,
  activeRunId: RunId | null,
) {
  if (!recentRuns.some((run) => run.status === "queued" && run.queueHeld !== true))
    return undefined;
  const active = projection.runs.find((run) => run.id === activeRunId) ?? null;
  if (active === null) return "waiting_for_turn";

  const { turnItems, providerThreads, providerSessions } =
    yield* threadManagement.getProjectThreadRecords(
      { threadId: projection.thread.id, projectId: projection.thread.projectId },
      ["turnItems", "providerThreads", "providerSessions"],
      {
        turnItemRunIds: [active.id],
        turnItemTypes: ["secret_request"],
        turnItemStatuses: ["waiting"],
        providerThreadIds: active.providerThreadId === null ? [] : [active.providerThreadId],
      },
    );
  const sessionId = providerThreads[0]?.providerSessionId;
  const session = providerSessions.find((candidate) => candidate.id === sessionId);

  return currentQueueWait(active, { ...projection, turnItems }, session?.capabilities.turns);
});
