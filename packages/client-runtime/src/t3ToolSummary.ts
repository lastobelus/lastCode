import { mFallback, type M } from "gt-i18n";
import type { T3McpToolSummaryAction } from "@t3tools/shared/t3McpToolPresentation";

import { attachmentSummaries } from "./t3ToolSummaryAttachments.ts";
import { checkSummaries, checkWasRerun, guideWriteFailed } from "./t3ToolSummaryChecks.ts";
import { clientToolsSummaries } from "./t3ToolSummaryClientTools.ts";
import type { SummaryHandler } from "./t3ToolSummaryContext.ts";
import { environmentSummaries } from "./t3ToolSummaryEnvironments.ts";
import { issueSummaries } from "./t3ToolSummaryIssues.ts";
import { projectSummaries } from "./t3ToolSummaryProjects.ts";
import { pullRequestSummaries } from "./t3ToolSummaryPullRequests.ts";
import { requestSummaries } from "./t3ToolSummaryRequests.ts";
import { readInput, readResult } from "./t3ToolSummaryResult.ts";
import { taskSummaries } from "./t3ToolSummaryTasks.ts";
import { threadSummaries } from "./t3ToolSummaryThreads.ts";

export interface T3ToolSummaryCall {
  readonly input: unknown;
  readonly output: unknown;
  readonly outcome: "completed" | "failed" | "unfinished";
}

const summarizers = {
  ...attachmentSummaries,
  ...checkSummaries,
  ...clientToolsSummaries,
  ...environmentSummaries,
  ...issueSummaries,
  ...projectSummaries,
  ...pullRequestSummaries,
  ...requestSummaries,
  ...taskSummaries,
  ...threadSummaries,
} satisfies Record<T3McpToolSummaryAction, SummaryHandler>;

type OutcomeOverride = (
  output: Record<string, unknown> | undefined,
  call: T3ToolSummaryCall,
) => boolean;

const outcomeOverrides = {
  "create-pr": (output) => output?.created === false,
  "merge-pr": (output, call) =>
    output?.state === undefined ? readInput(call.input)?.auto === true : output.state !== "merged",
  "write-pr-guides": (output) =>
    Array.isArray(output?.guides) && output.guides.some(guideWriteFailed),
  "ci-rerun": (output) => {
    if (!Array.isArray(output?.checks)) return false;
    return output.checks.length === 0 || output.checks.some((check) => !checkWasRerun(check));
  },
} satisfies Partial<Record<T3McpToolSummaryAction, OutcomeOverride>>;

/** MCP errors can be returned as data even when the provider completed the tool call. */
export function t3ToolResultIndicatesFailure(output: unknown): boolean {
  return readResult(output).failed;
}

function hasAction<Actions extends object>(
  actions: Actions,
  action: unknown,
): action is keyof Actions {
  return typeof action === "string" && Object.hasOwn(actions, action);
}

// A row's static past-tense verb ("Opened a pull request") is wrong when the call reports another outcome.
export function t3ToolOutcomeLabel(
  action: T3McpToolSummaryAction,
  call: T3ToolSummaryCall,
  resolve: M = mFallback,
): string | undefined {
  if (!hasAction(outcomeOverrides, action)) return undefined;
  const override = outcomeOverrides[action];
  const output = readResult(call.output).data;
  return override(output, call) ? summarizeT3ToolCalls(action, [call], resolve).label : undefined;
}

export function summarizeT3ToolCalls(
  action: T3McpToolSummaryAction,
  calls: ReadonlyArray<T3ToolSummaryCall>,
  resolve?: M,
): { label: string; failedCount: number };
export function summarizeT3ToolCalls(
  action: T3McpToolSummaryAction,
  calls: ReadonlyArray<T3ToolSummaryCall>,
  resolve: M = mFallback,
): { label: string | undefined; failedCount: number } {
  const results = calls.map((call) => {
    const result = readResult(call.output);
    return {
      input: readInput(call.input),
      output: result.data,
      outcome: result.failed ? ("failed" as const) : call.outcome,
    };
  });
  const completed = results.filter((call) => call.outcome === "completed");
  const failedCount = results.filter((call) => call.outcome === "failed").length;
  if (!hasAction(summarizers, action)) {
    // An unrecognized runtime action has no label, but still reports failed calls.
    return { label: undefined, failedCount };
  }
  const done = completed.length > 0;
  const selected = done ? completed : results;
  const summary = summarizers[action]({ selected, done, resolve });
  return typeof summary === "string"
    ? { label: summary, failedCount }
    : { label: summary.label, failedCount: failedCount + summary.extraFailures };
}
