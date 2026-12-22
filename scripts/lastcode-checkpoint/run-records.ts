// oxlint-disable effecttsgo/global-console, effecttsgo/global-date -- Local checkpoint command reports progress and run timing.
import type { CheckpointOptions } from "./options.ts";
import {
  type CheckpointHistoryRecord,
  appendCheckpointRevisionRun,
  appendCheckpointRun,
  type CarrySetShadowRecord,
} from "../lastcode-checkpoint-history.ts";
import { readCarryReplayStops } from "../lastcode-carry-replay.ts";
import { run } from "./git.ts";
import { type CarrySetShadowResult, runCarrySetShadowCheck } from "../lastcode-carry-set.ts";
import type { EffectiveReplayConfiguration } from "../lastcode-carry-checkpoint.ts";

export function appendCheckpointRunForOptions(
  options: Pick<CheckpointOptions, "revisionOnly">,
  record: CheckpointHistoryRecord,
  worktree?: string,
): boolean {
  if (worktree && (record.status === "failed" || record.status === "success")) {
    record = {
      ...record,
      replayStops: [...(record.replayStops ?? []), ...readCarryReplayStops(worktree)],
    };
  }
  return options.revisionOnly ? appendCheckpointRevisionRun(record) : appendCheckpointRun(record);
}

export function notify(platform: NodeJS.Platform, title: string, message: string): void {
  if (platform !== "darwin") return;
  run(
    process.cwd(),
    "osascript",
    [
      "-e",
      "on run argv",
      "-e",
      "display notification (item 2 of argv) with title (item 1 of argv)",
      "-e",
      "end run",
      title,
      message,
    ],
    { allowFailure: true },
  );
}

export function runCarrySetShadowAfterPublication(
  repoRoot: string,
  checkpointTag: string | undefined,
  dependencies: {
    readonly append: (record: CarrySetShadowRecord) => boolean;
    readonly check: (repoRoot: string, checkpointTag: string) => CarrySetShadowResult;
    readonly error: (message: string) => void;
    readonly log: (message: string) => void;
    readonly now: () => number;
  } = {
    append: (record) => appendCheckpointRun(record),
    check: runCarrySetShadowCheck,
    error: (message) => console.error(message),
    log: (message) => console.log(message),
    now: Date.now,
  },
): CarrySetShadowRecord | undefined {
  if (!checkpointTag) return undefined;
  const startedAtMs = dependencies.now();
  try {
    const result = dependencies.check(repoRoot, checkpointTag);
    const finishedAtMs = dependencies.now();
    const record: CarrySetShadowRecord = {
      schemaVersion: 1,
      status: "shadow",
      outcome: "success",
      checkpointTag,
      baseCommit: result.baseCommit,
      sourceCommit: result.sourceCommit,
      tree: result.tree,
      startedAt: new Date(startedAtMs).toISOString(),
      finishedAt: new Date(finishedAtMs).toISOString(),
      durationMs: finishedAtMs - startedAtMs,
    };
    dependencies.append(record);
    dependencies.log(`[lastcode:checkpoint] Carry-set shadow check passed for ${checkpointTag}.`);
    return record;
  } catch (error) {
    const finishedAtMs = dependencies.now();
    const message = error instanceof Error ? error.message : String(error);
    const record: CarrySetShadowRecord = {
      schemaVersion: 1,
      status: "shadow",
      outcome: "failed",
      checkpointTag,
      startedAt: new Date(startedAtMs).toISOString(),
      finishedAt: new Date(finishedAtMs).toISOString(),
      durationMs: finishedAtMs - startedAtMs,
      error: message,
    };
    dependencies.append(record);
    dependencies.error(
      `[lastcode:checkpoint] Carry-set shadow check failed for ${checkpointTag}: ${message}`,
    );
    return record;
  }
}

export function runHistoricalShadowIfNeeded(
  repoRoot: string,
  checkpointTag: string | undefined,
  replay: EffectiveReplayConfiguration,
  append: (record: CarrySetShadowRecord) => boolean = appendCheckpointRun,
): void {
  if (replay.mode !== "historical") return;
  runCarrySetShadowAfterPublication(repoRoot, checkpointTag, {
    append,
    check: runCarrySetShadowCheck,
    error: (message) => console.error(message),
    log: (message) => console.log(message),
    now: Date.now,
  });
}

export type FailurePhase = "publication" | "rebase" | "smoke";
