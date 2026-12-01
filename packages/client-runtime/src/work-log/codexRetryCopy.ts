import { isCodexRetryNotice, type OrchestrationV2TurnItem } from "@t3tools/contracts";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

export function codexRetryCopy(
  item: Extract<OrchestrationV2TurnItem, { type: "error" }>,
  resolve: MFunctionType,
): { readonly label: string; readonly detail: string } | undefined {
  if (!isCodexRetryNotice(item)) return undefined;
  const { attempt, maxAttempts, retryDelayMs } = item.retry;
  const progress = maxAttempts === null ? String(attempt) : `${attempt}/${maxAttempts}`;
  return {
    label: resolve(
      msg("Codex rate-limited ({progress}) · {duration} retry delay", {
        progress,
        duration: formatDuration(retryDelayMs, resolve),
      }),
    ),
    detail: resolve(msg("Codex's model provider is rate-limiting requests (HTTP 429).")),
  };
}
