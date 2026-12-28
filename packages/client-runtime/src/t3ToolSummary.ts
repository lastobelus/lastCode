import { mSource, msg, part, plural, type M } from "gt-i18n";
import type { T3McpToolSummaryAction } from "@t3tools/shared/t3McpToolPresentation";

import { attachmentSummaries } from "./t3ToolSummaryAttachments.ts";
import { checkSummaries, checkWasRerun, guideWriteFailed } from "./t3ToolSummaryChecks.ts";
import { clientToolsSummaries } from "./t3ToolSummaryClientTools.ts";
import {
  countEntities,
  countedSummary,
  id,
  type SummaryCall,
  type SummaryHandler,
} from "./t3ToolSummaryContext.ts";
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

function countMcpServers(calls: ReadonlyArray<SummaryCall>): number {
  return countEntities(
    calls.map(({ input }) => {
      const name = id(input?.name);
      return name === undefined
        ? undefined
        : JSON.stringify([id(input?.environmentId), id(input?.projectId), name]);
    }),
  );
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
  "mcp-server-list": countedSummary({
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Checked MCP servers ${{ count }} time`,
          other: part`Checked MCP servers ${{ count }} times`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to check MCP servers ${{ count }} time`,
          other: part`Tried to check MCP servers ${{ count }} times`,
        },
      )}`,
  }),
  "mcp-server-update": countedSummary({
    count: countMcpServers,
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Set up ${{ count }} MCP server`,
          other: part`Set up ${{ count }} MCP servers`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to set up ${{ count }} MCP server`,
          other: part`Tried to set up ${{ count }} MCP servers`,
        },
      )}`,
  }),
  "mcp-server-remove": countedSummary({
    count: countMcpServers,
    completed: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Removed ${{ count }} MCP server`,
          other: part`Removed ${{ count }} MCP servers`,
        },
      )}`,
    attempted: (count) =>
      msg`${plural(
        { count },
        {
          one: part`Tried to remove ${{ count }} MCP server`,
          other: part`Tried to remove ${{ count }} MCP servers`,
        },
      )}`,
  }),
} satisfies Record<T3McpToolSummaryAction, SummaryHandler>;

type OutcomeOverride = (
  output: Record<string, unknown> | undefined,
  call: T3ToolSummaryCall,
) => boolean;

const outcomeOverrides = {
  "watch-pr": (output) => output?.watching === false,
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
  resolve: M = mSource,
  changeRequest?: { readonly label: string; readonly number: number },
): string | undefined {
  if (!hasAction(outcomeOverrides, action)) return undefined;
  const override = outcomeOverrides[action];
  const output = readResult(call.output).data;
  if (action === "watch-pr" && output?.watching === false && changeRequest !== undefined) {
    const { label } = changeRequest;
    const number = String(changeRequest.number);
    if (output.state === "merged") {
      return resolve(msg`${{ changeRequest: label }} #${{ number }} already merged`);
    }
    if (output.state === "closed") {
      return resolve(msg`${{ changeRequest: label }} #${{ number }} already closed`);
    }
  }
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
  resolve: M = mSource,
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
