#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- Completed-tree recovery uses host Git and pnpm.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { prepareDependencies, verifyPnpmVersion } from "./prepare-dependencies.ts";

export async function regenerateCheckpointLockfile(upstream: string, cwd: string) {
  const git = (...args: string[]) =>
    NodeChildProcess.execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  for (const state of ["rebase-merge", "rebase-apply", "MERGE_HEAD", "CHERRY_PICK_HEAD"]) {
    if (NodeFS.existsSync(NodePath.resolve(cwd, git("rev-parse", "--git-path", state)))) {
      throw new Error("Finish the replay and resolve conflicts before regenerating derived files.");
    }
  }
  if (git("diff", "--name-only", "--diff-filter=U")) {
    throw new Error("Resolve all unmerged paths before regenerating derived files.");
  }
  const commit = git("rev-parse", "--verify", `${upstream}^{commit}`);
  const lockfile = NodeChildProcess.execFileSync("git", ["show", `${commit}:pnpm-lock.yaml`], {
    cwd,
    maxBuffer: Number.POSITIVE_INFINITY,
  });
  verifyPnpmVersion(cwd);
  NodeFS.writeFileSync(NodePath.resolve(cwd, "pnpm-lock.yaml"), lockfile);
  NodeChildProcess.execFileSync(
    "pnpm",
    ["install", "--lockfile-only", "--no-frozen-lockfile", "--ignore-scripts"],
    {
      cwd,
      stdio: "inherit",
    },
  );
  // Frozen installation checks every completed manifest (including fork-only version requirements),
  // verifies patch contents, and supplies the completed tree's dependencies to the generator.
  prepareDependencies(cwd);
  return commit;
}

async function regenerateDerived(upstream: string, cwd: string) {
  const commit = await regenerateCheckpointLockfile(upstream, cwd);
  NodeChildProcess.execFileSync("pnpm", ["--dir", "apps/server", "agent-context:generate"], {
    cwd,
    stdio: "inherit",
  });
  NodeChildProcess.execFileSync(
    process.execPath,
    ["apps/server/scripts/lastcode-muse-replay-instructions.ts"],
    { cwd, stdio: "inherit" },
  );
  console.log(
    `Regenerated lockfile from ${commit}; frozen install, overrides, patches, context budget and Muse instructions passed.`,
  );
}

if (
  process.argv[1] &&
  NodePath.resolve(process.argv[1]) === NodeURL.fileURLToPath(import.meta.url)
) {
  const args = process.argv.slice(2);
  if (args.length !== 2 || args[0] !== "--upstream" || !args[1]) {
    throw new Error(
      "Usage: pnpm --config.verify-deps-before-run=false lastcode:regenerate-derived --upstream <target-upstream-commit>",
    );
  }
  await regenerateDerived(args[1], process.cwd());
}
