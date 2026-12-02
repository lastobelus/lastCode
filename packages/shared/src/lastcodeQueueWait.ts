import type {
  OrchestrationV2ProviderCapabilities,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
  QueueWaitReason,
} from "@t3tools/contracts";

type ProviderTurns = OrchestrationV2ProviderCapabilities["turns"];
type Projection = OrchestrationV2ThreadProjection;
type ActiveRun = Pick<
  OrchestrationV2Run,
  "id" | "status" | "rootNodeId" | "activeAttemptId" | "workspacePreparation"
>;
type SecretCard = Pick<
  Extract<OrchestrationV2TurnItem, { type: "secret_request" }>,
  "type" | "runId" | "nodeId" | "secretStatus"
>;

export function supportsQueueSteering(turns: ProviderTurns): boolean {
  return (
    turns.supportsActiveSteering ||
    (turns.supportsInterrupt && turns.supportsSteeringByInterruptRestart)
  );
}

export function currentQueueWait(
  run: ActiveRun | null,
  evidence: Pick<Projection, "providerTurns" | "runtimeRequests"> & {
    readonly turnItems: ReadonlyArray<{ readonly type: string } | SecretCard>;
  },
  turns: ProviderTurns | undefined,
): QueueWaitReason {
  if (run === null) return "waiting_for_turn";
  if (
    evidence.turnItems.some(
      (item) =>
        item.type === "secret_request" &&
        "secretStatus" in item &&
        item.runId === run.id &&
        item.nodeId !== null &&
        item.nodeId === run.rootNodeId &&
        item.secretStatus === "pending",
    ) ||
    evidence.runtimeRequests?.some(
      (request) =>
        request.status === "pending" &&
        request.responseCapability.type === "live" &&
        request.kind !== "dynamic_tool_call" &&
        request.kind !== "auth_refresh" &&
        request.providerTurnId !== null &&
        run.activeAttemptId !== null &&
        evidence.providerTurns.some(
          (turn) =>
            turn.id === request.providerTurnId &&
            turn.runAttemptId === run.activeAttemptId &&
            turn.status === "running",
        ),
    )
  )
    return "pending_input";
  if (run.status === "preparing" && run.workspacePreparation?.type === "worktree") {
    return "preparing_worktree";
  }
  if (run.status === "preparing" || run.status === "starting") return "starting_turn";
  if (
    run.status === "waiting" &&
    run.activeAttemptId !== null &&
    evidence.providerTurns.some(
      (turn) => turn.runAttemptId === run.activeAttemptId && turn.status === "completed",
    )
  )
    return "finishing_turn";
  if (run.status === "running") {
    return turns !== undefined && !supportsQueueSteering(turns)
      ? "steering_unavailable"
      : "running_turn";
  }
  return "waiting_for_turn";
}
