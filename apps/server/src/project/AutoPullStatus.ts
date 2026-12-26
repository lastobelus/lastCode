import type { ProjectAutoPullStatus } from "@t3tools/contracts/project";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";

export class AutoPullFetchState extends Context.Reference<
  GitVcsDriver.GitVcsDriver["Service"]["statusFetchState"]
>("t3/project/AutoPullFetchState", {
  defaultValue: () => () => Effect.succeed("pending"),
}) {}

export const layerFetchState = Layer.effect(
  AutoPullFetchState,
  Effect.map(GitVcsDriver.GitVcsDriver, (git) => git.statusFetchState),
);

export type AutoPullOutcome =
  | { readonly result: "pulled" | "up-to-date" }
  | { readonly result: "skipped" | "failed"; readonly reason: string };

export interface AutoPullCheckoutState {
  readonly isRepo: boolean;
  readonly isDefaultBranch: boolean;
  readonly branch: string | null;
  readonly hasUpstream: boolean;
  readonly hasWorkingTreeChanges: boolean;
  readonly aheadCount: number;
}

/** Why automatic pull must leave this checkout alone, or null when a fast-forward is safe. */
export function autoPullSkipReason(state: AutoPullCheckoutState): string | null {
  if (!state.isRepo) return "not a Git repository";
  if (!state.isDefaultBranch)
    return state.branch === null
      ? "detached HEAD, not the default branch"
      : `on branch ${state.branch}, not the default branch`;
  if (!state.hasUpstream) return "no upstream branch";
  if (state.hasWorkingTreeChanges) return "uncommitted changes";
  if (state.aheadCount > 0)
    return `${state.aheadCount} local ${state.aheadCount === 1 ? "commit" : "commits"}`;
  return null;
}

export function autoPullRecheckReason(
  reason: "checkout-changed" | "not-on-default-branch" | "working-tree-changes",
): string {
  switch (reason) {
    case "checkout-changed":
      return "checkout changed during automatic pull";
    case "not-on-default-branch":
      return "not on the default branch";
    case "working-tree-changes":
      return "uncommitted changes";
  }
}

export const AUTO_PULL_FETCH_FAILED = "could not fetch from the remote";

/** What a check that found nothing to pull proves, given whether its fetch reached the remote. */
export function autoPullCurrencyOutcome(
  fetchState: GitVcsDriver.GitStatusFetchState,
): AutoPullOutcome {
  // Status reads old remote refs when its fetch fails, so only a fetch proves currency.
  switch (fetchState) {
    case "fetched":
      return { result: "up-to-date" };
    case "failed":
      return { result: "failed", reason: AUTO_PULL_FETCH_FAILED };
    case "pending":
      return { result: "skipped", reason: "remote fetch still running" };
  }
}

export function autoPullFailureReason(error: { readonly message: string }): string {
  const firstLine = error.message.trim().split("\n", 1)[0]?.trim() ?? "";
  if (firstLine.length === 0) return "unknown error";
  return firstLine.length > 200 ? `${firstLine.slice(0, 199)}…` : firstLine;
}

export const make = () => {
  const byWorkspaceRoot = new Map<string, ProjectAutoPullStatus>();
  return {
    record: Effect.fn("AutoPullStatus.record")(function* (
      workspaceRoot: string,
      outcome: AutoPullOutcome,
    ) {
      const now = DateTime.formatIso(yield* DateTime.now);
      const succeeded = outcome.result === "pulled" || outcome.result === "up-to-date";
      byWorkspaceRoot.set(workspaceRoot, {
        lastAttemptAt: now,
        lastSuccessAt: succeeded
          ? now
          : (byWorkspaceRoot.get(workspaceRoot)?.lastSuccessAt ?? null),
        result: outcome.result,
        reason: "reason" in outcome ? outcome.reason : null,
      });
    }),
    get: (workspaceRoot: string) => Effect.sync(() => byWorkspaceRoot.get(workspaceRoot) ?? null),
  };
};

// Process-wide on purpose: startup, status refreshes, and project reads share one record,
// and it resets with the server because each start runs a fresh attempt.
export class AutoPullStatus extends Context.Reference<ReturnType<typeof make>>(
  "t3/project/AutoPullStatus",
  { defaultValue: make },
) {}
