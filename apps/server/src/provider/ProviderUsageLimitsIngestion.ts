export { layer } from "../usage/ProviderUsageCache.ts";

import type { ModelSelection, ProviderInstanceId, RunId } from "@t3tools/contracts";
import type { ProviderAdapterV2Event } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { ProviderUsageChecks } from "../usage/ProviderUsageChecks.ts";

export const quotaEventObserver = Effect.serviceOption(ProviderUsageChecks).pipe(
  Effect.map((quota) =>
    Effect.fn("ProviderUsageLimits.observeEvent")(function* (input: {
      readonly event: ProviderAdapterV2Event;
      readonly runId?: RunId | undefined;
      readonly providerInstanceId: ProviderInstanceId;
      readonly loadModelSelection: Effect.Effect<ModelSelection | undefined>;
    }) {
      const { event, runId, providerInstanceId } = input;
      if (Option.isNone(quota)) return false;
      if (
        event.type === "provider_turn.updated" &&
        runId &&
        (event.providerTurn.status === "pending" || event.providerTurn.status === "running")
      ) {
        yield* quota.value.bindRun(runId, providerInstanceId);
      }
      if (event.type !== "turn.terminal") return false;
      const failure =
        event.status === "failed" && event.failure.class === "usage_limit"
          ? event.failure
          : undefined;
      if (runId) {
        const resetsAt = failure?.resetAt;
        const selection = resetsAt ? yield* input.loadModelSelection : undefined;
        yield* quota.value.finishRun(
          runId,
          selection && resetsAt ? { selection, resetsAt } : undefined,
        );
      }
      return (
        event.driver === "codex" || event.driver === "claudeAgent" || event.driver === "antigravity"
      );
    }),
  ),
);
