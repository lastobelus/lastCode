// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- Local Git orchestration intentionally uses host processes.
import * as NodePath from "node:path";
import {
  CATALOG_ORDER_CHECK,
  PUBLICATION_CHECKS,
  pinnedCatalogOrderCheck,
} from "../lib/lastcode-publication-checks.ts";
import * as NodeFS from "node:fs";
import { run, git } from "./git.ts";
import { migrationDependenciesInstalled } from "../lastcode-migration-validation.ts";
import { checkpointFailingSteps } from "../lastcode-checkpoint-history.ts";
import type { CheckpointCiCandidate } from "../lastcode-local-ci.ts";
import { withCiFailingSteps } from "../lib/lastcode-ci-diagnostics.ts";
import { CiCommandFailure } from "../lib/lastcode-ci-process.ts";
import { PROJECT_NODE_VERSION } from "../lib/lastcode-git.ts";

export function checkpointSmokeEnvironment(
  worktree: string,
  environment: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const resolved = { ...environment };
  resolved.PATH = `${NodePath.resolve(worktree, "node_modules/.bin")}${NodePath.delimiter}${environment.PATH ?? ""}`;
  delete resolved.ELECTRON_RUN_AS_NODE;
  return resolved;
}

export function checkpointSmokeTypecheckCommands(): ReadonlyArray<ReadonlyArray<string>> {
  return [["run", "-r", "--concurrency-limit", "2", "typecheck"]];
}

export function checkpointSmokeStaticChecks(upstreamCommit: string) {
  return [
    { label: "Format and lint", args: ["check"] },
    ...PUBLICATION_CHECKS.map((step) =>
      step === CATALOG_ORDER_CHECK ? pinnedCatalogOrderCheck(upstreamCommit) : step,
    ),
  ];
}

export function worktreeVp(worktree: string): string {
  return NodePath.join(worktree, "node_modules", ".bin", "vp");
}

export function checkpointVpPaths(repoRoot: string, worktree: string) {
  return {
    bootstrap: worktreeVp(repoRoot),
    isolated: worktreeVp(worktree),
  };
}

function assertForkInvariants(worktree: string): void {
  const requiredText = new Map([
    ["packages/shared/src/desktopDistribution.ts", "codes.lastobelus.lastcode"],
    ["apps/web/src/components/branding/LastCodeWordmark.tsx", "LastCode"],
    ["scripts/lastcode-build-mac.ts", "lastcode/checkpoint/"],
  ]);
  for (const [relativePath, expected] of requiredText) {
    const path = NodePath.join(worktree, relativePath);
    if (!NodeFS.existsSync(path) || !NodeFS.readFileSync(path, "utf8").includes(expected)) {
      throw new Error(
        `Checkpoint smoke invariant failed: ${relativePath} must contain '${expected}'.`,
      );
    }
  }
  run(worktree, "git", ["diff", "--check"], { failureStep: "Git diff whitespace" });
}

export function prepareCheckpointValidation(repoRoot: string, worktree: string): void {
  const vp = checkpointVpPaths(repoRoot, worktree);
  const environment = checkpointSmokeEnvironment(worktree);
  console.log("[lastcode:checkpoint] Installing checkpoint worktree dependencies...");
  run(worktree, vp.bootstrap, ["install", "--frozen-lockfile"], {
    environment,
    failureStep: "Install checkpoint dependencies",
  });
  migrationDependenciesInstalled(worktree);
  try {
    assertForkInvariants(worktree);
  } catch (error) {
    if (error instanceof Error && checkpointFailingSteps(error).length === 0)
      Object.assign(error, { failingSteps: ["Fork invariants"] });
    throw error;
  }
}

export function refreshCheckpointAgentContextBudget(worktree: string): void {
  const snapshot = "apps/server/src/provider/agentContextBudget.json";
  run(
    NodePath.join(worktree, "apps/server"),
    process.execPath,
    ["scripts/generate-agent-context-budget.ts"],
    {
      environment: checkpointSmokeEnvironment(worktree),
      failureStep: "Regenerate agent context budget",
    },
  );
  if (!git(worktree, ["status", "--porcelain", "--", snapshot])) return;
  // The last carry group owns derived outputs. Keep the chain at six commits.
  run(
    worktree,
    "git",
    [
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "commit.gpgSign=false",
      "commit",
      "--amend",
      "--no-edit",
      "--only",
      "--",
      snapshot,
    ],
    { failureStep: "Commit refreshed agent context budget" },
  );
}

function runFullCandidateValidation(
  repoRoot: string,
  worktree: string,
  candidate: CheckpointCiCandidate,
): void {
  const ciEntry = NodePath.join(repoRoot, "scripts", "lastcode-local-ci.ts");
  // The installed supervisor can still use the previous project's Node after fetching new main.
  const useCurrentNode = process.versions.node === PROJECT_NODE_VERSION;
  const runtime = useCurrentNode ? process.execPath : "mise";
  const entry = useCurrentNode
    ? [ciEntry]
    : ["exec", `node@${PROJECT_NODE_VERSION}`, "--", "node", ciEntry];
  console.log(
    "[lastcode:checkpoint] Collecting complete candidate validation before publication...",
  );
  withCiFailingSteps((failingStepsPath) => {
    run(
      worktree,
      runtime,
      [
        ...entry,
        "--full",
        "--candidate",
        candidate.checkpointTag,
        "--candidate-commit",
        candidate.commit,
        "--upstream-commit",
        candidate.upstreamCommit,
        "--source-commit",
        candidate.sourceCommit,
      ],
      {
        environment: {
          ...checkpointSmokeEnvironment(worktree),
          MISE_ACTIVATE_AGGRESSIVE: "1",
          LASTCODE_CHECKPOINT_FAILURE_STEPS_PATH: failingStepsPath,
        },
      },
    );
  });
}

export function runCandidateGate(
  repoRoot: string,
  worktree: string,
  candidate: CheckpointCiCandidate,
): void {
  prepareCheckpointValidation(repoRoot, worktree);
  runFullCandidateValidation(repoRoot, worktree, candidate);
}

export function runSmokeGate(
  repoRoot: string,
  worktree: string,
  candidate: CheckpointCiCandidate,
): void {
  const vp = checkpointVpPaths(repoRoot, worktree);
  const environment = checkpointSmokeEnvironment(worktree);
  try {
    for (const { args, label: failureStep } of checkpointSmokeStaticChecks(
      candidate.upstreamCommit,
    )) {
      run(worktree, vp.isolated, args, { environment, failureStep });
    }
    run(
      worktree,
      vp.isolated,
      [
        "test",
        "run",
        "scripts/lastcode-carry-checkpoint.test.ts",
        "scripts/lastcode-carry-replay.test.ts",
        "scripts/lastcode-quiet-references.test.ts",
        "scripts/lastcode-quiet-recovery.test.ts",
        "scripts/lastcode-nightly.test.ts",
        "scripts/lastcode-checkpoint.test.ts",
        "scripts/lastcode-local-ci.test.ts",
        "scripts/lastcode-ci-workflow.test.ts",
        "scripts/lastcode-daily-intel-package.test.ts",
        "scripts/build-desktop-artifact.test.ts",
        "apps/desktop/src/electron/ElectronProtocol.test.ts",
      ],
      { environment, failureStep: "Checkpoint tests" },
    );
    for (const args of checkpointSmokeTypecheckCommands()) {
      run(worktree, vp.isolated, args, { environment, failureStep: "Workspace typecheck" });
    }
  } catch (error) {
    if (!(error instanceof CiCommandFailure)) throw error;
    console.error(`[lastcode:checkpoint] Smoke check failed: ${error.message}`);
    try {
      runFullCandidateValidation(repoRoot, worktree, candidate);
    } catch (fullError) {
      if (fullError instanceof Error)
        Object.assign(fullError, {
          failingSteps: Array.from(
            new Set([...checkpointFailingSteps(error), ...checkpointFailingSteps(fullError)]),
          ),
        });
      throw fullError;
    }
    throw error;
  }
}

export function assertUnchangedCandidate(
  worktree: string,
  candidateCommit: string,
  errorMessage: string,
): void {
  const head = git(worktree, ["rev-parse", "HEAD"]);
  if (
    head !== candidateCommit ||
    git(worktree, ["status", "--porcelain", "--untracked-files=all"])
  ) {
    throw new Error(errorMessage);
  }
}
