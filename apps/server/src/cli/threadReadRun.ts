import {
  latestProviderTurnForAttempt,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
} from "@t3tools/contracts";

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
