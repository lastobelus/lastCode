import { isCodexRetryNotice } from "@t3tools/contracts/lastcodeCodexRetryNotice";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

export function codexRetryCopy(
  item: Extract<OrchestrationV2TurnItem, { type: "error" }>,
  resolve: M,
): { readonly label: string; readonly detail: string } | undefined {
  if (!isCodexRetryNotice(item)) return undefined;
  const { attempt, maxAttempts, retryDelayMs } = item.retry;
  const progress = maxAttempts === null ? String(attempt) : `${attempt}/${maxAttempts}`;
  return {
    label: resolve(
      msg`Codex rate-limited (${{ progress }}) · ${{ duration: formatDuration(retryDelayMs, resolve) }} retry delay`,
    ),
    detail: resolve(msg("Codex's model provider is rate-limiting requests (HTTP 429).")),
  };
}
