import type { CheckpointReplayMode } from "../lastcode-carry-checkpoint.ts";
import type { checkpointPostPublishGate } from "../lastcode-checkpoint-post-publish.ts";
import type { CheckpointMergeHold } from "../lastcode-checkpoint-merge-hold.ts";

const DEFAULT_SOURCE_REF = "refs/remotes/origin/lastcode/main";

const DEFAULT_UPSTREAM_REMOTE = "upstream";

const DEFAULT_PUSH_REMOTE = "origin";

export type PromotionMode = "never" | "always";

export interface CheckpointOptions {
  readonly dryRun: boolean;
  readonly fetch: boolean;
  readonly mirrorUpstreamMain: boolean;
  readonly promotion: PromotionMode;
  readonly pushTags: boolean;
  readonly smoke: boolean;
  readonly sourceRef: string;
  readonly supersedeFailedRecovery: boolean;
  readonly upstreamRemote: string;
  readonly pushRemote: string;
  readonly selectRecovery?: string;
  readonly recoverySource?: string;
  readonly revisionOnly?: string;
  readonly replayMode?: CheckpointReplayMode;
  readonly rollbackReason?: string;
  readonly postPublish?: ReturnType<typeof checkpointPostPublishGate>;
  readonly mergeHold?: CheckpointMergeHold;
}

const defaults: CheckpointOptions = {
  dryRun: false,
  fetch: true,
  mirrorUpstreamMain: false,
  promotion: "never",
  pushTags: false,
  smoke: true,
  sourceRef: DEFAULT_SOURCE_REF,
  supersedeFailedRecovery: false,
  upstreamRemote: DEFAULT_UPSTREAM_REMOTE,
  pushRemote: DEFAULT_PUSH_REMOTE,
};

const switches = new Map<string, Partial<CheckpointOptions>>([
  ["--dry-run", { dryRun: true }],
  ["--no-fetch", { fetch: false }],
  ["--mirror-upstream-main", { mirrorUpstreamMain: true }],
  ["--no-smoke", { smoke: false }],
  ["--push-tags", { pushTags: true }],
  ["--supersede-failed-recovery", { supersedeFailedRecovery: true }],
  ["--promote", { promotion: "always" }],
]);

const valueFlags = new Map<string, (value: string) => Partial<CheckpointOptions>>([
  ["--source-ref", (sourceRef) => ({ sourceRef })],
  ["--upstream-remote", (upstreamRemote) => ({ upstreamRemote })],
  ["--push-remote", (pushRemote) => ({ pushRemote })],
  ["--select-recovery", (selectRecovery) => ({ selectRecovery })],
  ["--recovery-source", (recoverySource) => ({ recoverySource })],
  ["--revision-only", (revisionOnly) => ({ revisionOnly })],
  ["--replay-mode", (value) => ({ replayMode: parseReplayMode(value) })],
  ["--rollback-reason", (rollbackReason) => ({ rollbackReason })],
]);

function parseReplayMode(value: string): CheckpointReplayMode {
  if (value === "carry" || value === "historical") return value;
  throw new Error("--replay-mode must be 'carry' or 'historical'.");
}

function assertRevisionOptions(options: CheckpointOptions): void {
  if (!options.revisionOnly) return;
  const incompatible = [
    !options.fetch,
    options.selectRecovery,
    options.recoverySource,
    options.supersedeFailedRecovery,
    options.mirrorUpstreamMain,
    !options.smoke,
  ];
  if (incompatible.some(Boolean)) {
    throw new Error(
      "--revision-only cannot be combined with --no-fetch, recovery selection, --supersede-failed-recovery, --mirror-upstream-main, or --no-smoke.",
    );
  }
  if (!options.dryRun && !options.pushTags) {
    throw new Error("--revision-only requires --push-tags unless used with --dry-run.");
  }
}

export function parseArgs(argv: ReadonlyArray<string>): CheckpointOptions {
  const options = { ...defaults };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "--") continue;
    const toggle = switches.get(arg);
    if (toggle) {
      Object.assign(options, toggle);
      continue;
    }
    const applyValue = valueFlags.get(arg);
    if (!applyValue) throw new Error(`Unknown argument '${arg}'.`);
    const value = argv[index + 1];
    if (!value) throw new Error(`Missing value for ${arg}.`);
    Object.assign(options, applyValue(value));
    index += 1;
  }
  if (Boolean(options.selectRecovery) !== Boolean(options.recoverySource)) {
    throw new Error("--select-recovery and --recovery-source must be supplied together.");
  }
  assertRevisionOptions(options);
  return options;
}
