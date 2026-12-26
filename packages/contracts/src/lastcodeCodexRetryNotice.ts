import type { OrchestrationV2ProviderRetry, OrchestrationV2TurnItem } from "./orchestrationV2.ts";

export const CODEX_MODEL_PROVIDER_RATE_LIMITED = "codexModelProviderRateLimited";

type CodexRetryNotice = Extract<OrchestrationV2TurnItem, { type: "error" }> & {
  readonly retry: OrchestrationV2ProviderRetry & { readonly retryDelayMs: number };
};

export function isCodexRetryNotice(
  item: OrchestrationV2TurnItem | undefined,
): item is CodexRetryNotice {
  return (
    item?.type === "error" &&
    item.failure.code === CODEX_MODEL_PROVIDER_RATE_LIMITED &&
    item.retry?.retryDelayMs != null
  );
}
