// oxlint-disable effecttsgo/node-builtin-import -- This test exercises the host runtime using real Node fixture APIs.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, expect, it } from "@effect/vitest";

import {
  assertRetainedRevision,
  releasePublishedPinnedRevision,
  removeAutomationWorktree,
  checkpointRecoveryFingerprint,
  checkpointFailureDisposition,
  checkpointMessage,
  checkpointPromotionPushArgs,
  checkpointSmokeEnvironment,
  checkpointSmokeTypecheckCommands,
  checkpointSmokeStaticChecks,
  checkpointSourceCommit,
  checkpointTagPushArgs,
  checkpointVpPaths,
  carryBootstrapFailureDisposition,
  carryCompilationNeeded,
  promotionNeeded,
  rerereRebaseMadeProgress,
  rebaseStateFiles,
  runCarrySetShadowAfterPublication,
  runPromotionThenShadow,
  resolveCheckpointPlan,
  resolveCarryCheckpointPlan,
  resolveRevisionPlan,
  revisionOnlyNightlyTags,
  resolveUpstreamMainMirror,
  revisionMessage,
  shouldContinueRerereRebase,
  recoverySupersessionMode,
  supersededRecoveryNightly,
  unpublishedCheckpointTags,
  unexpectedHistoricalCheckpointChanges,
  upstreamMainMirrorPushArgs,
  validateHistoricalBootstrapSource,
  worktreeAddArgs,
  worktreeVp,
} from "./lastcode-checkpoint.ts";
import type { CarrySetShadowRecord } from "./lastcode-checkpoint-history.ts";
import { parseNightlyTag } from "./lastcode-nightly.ts";

function nightly(tag: string) {
  const value = parseNightlyTag(tag);
  assert.ok(value);
  return value;
}

it("fingerprints tracked file lists larger than the default subprocess buffer", () => {
  const repo = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "lastcode-large-index-"));
  const git = (args: string[]) =>
    NodeChildProcess.execFileSync("git", args, {
      cwd: repo,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    }).trim();
  try {
    git(["init"]);
    for (let index = 0; index < 11000; index++) {
      NodeFS.writeFileSync(NodePath.join(repo, `${"tracked-".repeat(14)}${index}`), "");
    }
    git(["add", "."]);
    git([
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "commit.gpgSign=false",
      "commit",
      "-m",
      "large index",
    ]);
    assert.ok(git(["ls-files", "--cached", "-z"]).length > 1024 * 1024);
    assert.match(checkpointRecoveryFingerprint(repo, "recovery-test"), /^[a-f0-9]{64}$/);
  } finally {
    NodeFS.rmSync(repo, { recursive: true, force: true });
  }
});

function linkedWorktreeFixture(prefix: string) {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  const repo = NodePath.join(root, "repo");
  const worktree = NodePath.join(root, "recovery");
  const git = (cwd: string, args: string[]) =>
    NodeChildProcess.execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  NodeFS.mkdirSync(repo);
  git(repo, ["init"]);
  git(repo, [
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "-c",
    "commit.gpgSign=false",
    "commit",
    "--allow-empty",
    "-m",
    "source",
  ]);
  git(repo, ["worktree", "add", "--detach", worktree]);
  NodeFS.mkdirSync(NodePath.join(worktree, "node_modules", ".pnpm"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(worktree, "node_modules", ".pnpm", ".DS_Store"), "");
  const metadata = git(worktree, ["rev-parse", "--absolute-git-dir"]);
  return { root, repo, worktree, metadata, git };
}

it("finishes deleting a worktree Git unregistered before its files were gone", () => {
  const fixture = linkedWorktreeFixture("lastcode-worktree-residue-");
  try {
    removeAutomationWorktree(fixture.repo, fixture.worktree, () => {
      // Git removes the metadata even when a concurrent `.DS_Store` write defeats its rmdir.
      NodeFS.rmSync(fixture.metadata, { recursive: true });
      throw new Error("git worktree remove failed");
    });
    assert.isFalse(NodeFS.existsSync(fixture.worktree));
    assert.notInclude(fixture.git(fixture.repo, ["worktree", "list"]), fixture.worktree);
  } finally {
    NodeFS.rmSync(fixture.root, { recursive: true, force: true });
  }
});

it("preserves a worktree when Git refuses removal before unregistering it", () => {
  const fixture = linkedWorktreeFixture("lastcode-worktree-refused-");
  try {
    expect(() =>
      removeAutomationWorktree(fixture.repo, fixture.worktree, () => {
        throw new Error("contains modified or untracked files");
      }),
    ).toThrow("contains modified or untracked files");
    assert.isTrue(NodeFS.existsSync(NodePath.join(fixture.worktree, "node_modules")));
    assert.isTrue(NodeFS.existsSync(fixture.metadata));
  } finally {
    NodeFS.rmSync(fixture.root, { recursive: true, force: true });
  }
});

it("leaves an unpublished pinned revision available for compilation recovery", () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "lastcode-pinned-resume-"));
  const repo = NodePath.join(root, "repo");
  const worktree = NodePath.join(root, "revision");
  const git = (cwd: string, args: string[]) =>
    NodeChildProcess.execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  try {
    NodeFS.mkdirSync(repo);
    git(repo, ["init"]);
    git(repo, [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "commit.gpgSign=false",
      "commit",
      "--allow-empty",
      "-m",
      "source",
    ]);
    git(repo, ["worktree", "add", "-b", "sync/revision-only/v0.0.1-nightly.20990101.1", worktree]);
    const head = git(worktree, ["rev-parse", "HEAD"]);
    releasePublishedPinnedRevision(repo, worktree, []);
    assert.equal(git(worktree, ["rev-parse", "HEAD"]), head);
    assertRetainedRevision({
      phase: "compile",
      recordedSource: head,
      source: head,
      branch: git(worktree, ["branch", "--show-current"]),
      expectedBranch: "sync/revision-only/v0.0.1-nightly.20990101.1",
      rebasing: false,
      status: git(worktree, ["status", "--porcelain"]),
      unexpectedIgnoredPaths: [],
    });
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

it("resumes only clean completed revision compilations bound to current source and branch", () => {
  const valid = {
    phase: "compile",
    recordedSource: "source",
    source: "source",
    branch: "sync/revision-only/nightly",
    expectedBranch: "sync/revision-only/nightly",
    rebasing: false,
    status: "",
    unexpectedIgnoredPaths: [],
  };
  assert.doesNotThrow(() => assertRetainedRevision(valid));
  for (const invalid of [
    { phase: undefined },
    { phase: "replay" },
    { recordedSource: "old-source" },
    { branch: "unrelated" },
    { rebasing: true },
    { status: " M file" },
    { status: "?? file" },
    { unexpectedIgnoredPaths: ["operator-notes.md"] },
  ])
    assert.throws(() => assertRetainedRevision({ ...valid, ...invalid }), /Retained revision/);
});

it("pins revision planning only when current source represents the latest published base", () => {
  const tag = "v0.0.1-nightly.20990101.1";
  const installable = {
    tag: `lastcode/checkpoint/${tag}`,
    nightly: nightly(tag),
    revision: 0,
    commit: "checkpoint",
    sourceCommit: "represented",
  };
  assert.deepStrictEqual(
    revisionOnlyNightlyTags(
      tag,
      [installable],
      "current",
      [tag],
      (ancestor) => ancestor === "represented",
    ),
    [tag],
  );
  assert.throws(() => revisionOnlyNightlyTags(tag, [installable], "unrelated", [], () => false));
  assert.throws(() => revisionOnlyNightlyTags(tag, [], "current", [], () => true));
  assert.throws(() => revisionOnlyNightlyTags("invalid", [installable], "current", [], () => true));
});

it("uses Git's supported short option when creating the recovery branch", () => {
  assert.deepStrictEqual(worktreeAddArgs("sync/nightly/v1", "/tmp/sync", "checkpoint"), [
    "worktree",
    "add",
    "-b",
    "sync/nightly/v1",
    "/tmp/sync",
    "checkpoint",
  ]);
});

it("continues a rebase when rerere staged every remembered conflict", () => {
  assert.equal(shouldContinueRerereRebase({ rebaseInProgress: true, unmergedPaths: [] }), true);
  assert.equal(
    shouldContinueRerereRebase({
      rebaseInProgress: true,
      unmergedPaths: ["still-conflicted.ts"],
    }),
    false,
  );
  assert.equal(shouldContinueRerereRebase({ rebaseInProgress: false, unmergedPaths: [] }), false);
});

it("stops automatic rebase continuation when Git makes no progress", () => {
  assert.equal(rerereRebaseMadeProgress("head-a\0step:1", "head-b\0step:2"), true);
  assert.equal(rerereRebaseMadeProgress("head-a\0step:1", "head-a\0step:1"), false);
});

it("records a successful carry-set shadow check for a produced installable", () => {
  const records: Array<CarrySetShadowRecord> = [];
  const logs: Array<string> = [];
  const times = [1_000, 1_250];
  const record = runCarrySetShadowAfterPublication("/repo", "lastcode/checkpoint/v1", {
    append: (value) => (records.push(value), true),
    check: () => ({
      checkpointTag: "lastcode/checkpoint/v1",
      baseCommit: "upstream",
      sourceCommit: "lastcode",
      groups: [],
      tree: "tree",
    }),
    error: (message) => logs.push(message),
    log: (message) => logs.push(message),
    now: () => times.shift() ?? 0,
  });

  assert.deepStrictEqual(record, records[0]);
  assert.deepStrictEqual(record, {
    schemaVersion: 1,
    status: "shadow",
    outcome: "success",
    checkpointTag: "lastcode/checkpoint/v1",
    baseCommit: "upstream",
    sourceCommit: "lastcode",
    tree: "tree",
    startedAt: "1970-01-01T00:00:01.000Z",
    finishedAt: "1970-01-01T00:00:01.250Z",
    durationMs: 250,
  });
  assert.match(logs[0] ?? "", /shadow check passed/);
});

it("records carry-set shadow failures without changing the checkpoint result", () => {
  const records: Array<CarrySetShadowRecord> = [];
  const errors: Array<string> = [];
  const times = [1_000, 1_500];

  assert.doesNotThrow(() =>
    runCarrySetShadowAfterPublication("/repo", "lastcode/checkpoint/v1", {
      append: (value) => (records.push(value), true),
      check: () => {
        throw new Error("tree mismatch");
      },
      error: (message) => errors.push(message),
      log: () => undefined,
      now: () => times.shift() ?? 0,
    }),
  );
  assert.deepStrictEqual(records[0], {
    schemaVersion: 1,
    status: "shadow",
    outcome: "failed",
    checkpointTag: "lastcode/checkpoint/v1",
    startedAt: "1970-01-01T00:00:01.000Z",
    finishedAt: "1970-01-01T00:00:01.500Z",
    durationMs: 500,
    error: "tree mismatch",
  });
  assert.match(errors[0] ?? "", /tree mismatch/);
});

it("does not run a carry-set shadow check when no immutable was produced", () => {
  let checked = false;
  const result = runCarrySetShadowAfterPublication("/repo", undefined, {
    append: () => true,
    check: () => {
      checked = true;
      throw new Error("should not run");
    },
    error: () => undefined,
    log: () => undefined,
    now: () => 0,
  });

  assert.equal(result, undefined);
  assert.equal(checked, false);
});

it("runs the carry-set shadow check even when promotion fails", () => {
  const calls: Array<string> = [];

  expect(() =>
    runPromotionThenShadow(
      () => {
        calls.push("promotion");
        throw new Error("promotion failed");
      },
      () => calls.push("shadow"),
    ),
  ).toThrow("promotion failed");
  expect(calls).toEqual(["promotion", "shadow"]);
});

it("fingerprints retained recovery content so human edits prevent automatic cleanup", () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "lastcode-recovery-"));
  const git = (args: ReadonlyArray<string>) => {
    const result = NodeChildProcess.spawnSync("git", args, { cwd: directory, encoding: "utf8" });
    if (result.status !== 0) throw new Error(result.stderr);
  };
  git(["init", "--quiet", "--initial-branch=sync/nightly/v0.0.1-nightly.20260812.1"]);
  git(["config", "user.email", "checkpoint@example.com"]);
  git(["config", "user.name", "Checkpoint Test"]);
  NodeFS.writeFileSync(NodePath.join(directory, "tracked.txt"), "original\n");
  git(["add", "tracked.txt"]);
  git(["commit", "--quiet", "--message", "base"]);
  const branch = "sync/nightly/v0.0.1-nightly.20260812.1";
  const original = checkpointRecoveryFingerprint(directory, branch);
  NodeFS.writeFileSync(NodePath.join(directory, "tracked.txt"), "edited\n");

  expect(checkpointRecoveryFingerprint(directory, branch)).not.toBe(original);
  git(["checkout", "--", "tracked.txt"]);
  const beforeBranchSwitch = checkpointRecoveryFingerprint(directory, branch);
  git(["switch", "--quiet", "--create", "operator-review"]);
  expect(checkpointRecoveryFingerprint(directory, branch)).not.toBe(beforeBranchSwitch);
  NodeFS.rmSync(directory, { recursive: true, force: true });
});

it("fingerprints staged diffs larger than Git's default output buffer", () => {
  const directory = NodeFS.mkdtempSync(
    NodePath.join(NodeOS.tmpdir(), "lastcode-recovery-large-diff-"),
  );
  const git = (args: ReadonlyArray<string>) => {
    const result = NodeChildProcess.spawnSync("git", args, { cwd: directory, encoding: "utf8" });
    if (result.status !== 0) throw new Error(result.stderr);
  };
  try {
    git(["init", "--quiet", "--initial-branch=sync/nightly/v0.0.1-nightly.20260812.1"]);
    git(["config", "user.email", "checkpoint@example.com"]);
    git(["config", "user.name", "Checkpoint Test"]);
    const largePath = NodePath.join(directory, "tooling-compact-group.txt");
    NodeFS.writeFileSync(largePath, "base\n");
    git(["add", "tooling-compact-group.txt"]);
    git(["commit", "--quiet", "--message", "base"]);
    const branch = "sync/nightly/v0.0.1-nightly.20260812.1";
    NodeFS.writeFileSync(largePath, `${"x".repeat(2 * 1024 * 1024)}\n`);
    git(["add", "tooling-compact-group.txt"]);
    const first = checkpointRecoveryFingerprint(directory, branch);
    expect(checkpointRecoveryFingerprint(directory, branch)).toBe(first);

    NodeFS.writeFileSync(largePath, `${"y".repeat(2 * 1024 * 1024)}\n`);
    git(["add", "tooling-compact-group.txt"]);
    expect(checkpointRecoveryFingerprint(directory, branch)).not.toBe(first);
  } finally {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

it("fingerprints tracked modes even when Git ignores filemode changes", () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "lastcode-recovery-"));
  const git = (args: ReadonlyArray<string>) => {
    const result = NodeChildProcess.spawnSync("git", args, { cwd: directory, encoding: "utf8" });
    if (result.status !== 0) throw new Error(result.stderr);
  };
  git(["init", "--quiet", "--initial-branch=sync/nightly/v0.0.1-nightly.20260812.1"]);
  git(["config", "user.email", "checkpoint@example.com"]);
  git(["config", "user.name", "Checkpoint Test"]);
  NodeFS.writeFileSync(NodePath.join(directory, "tracked.txt"), "tracked\n");
  git(["add", "tracked.txt"]);
  git(["commit", "--quiet", "--message", "base"]);
  git(["config", "core.filemode", "false"]);
  const branch = "sync/nightly/v0.0.1-nightly.20260812.1";
  const original = checkpointRecoveryFingerprint(directory, branch);
  NodeFS.chmodSync(NodePath.join(directory, "tracked.txt"), 0o755);

  expect(checkpointRecoveryFingerprint(directory, branch)).not.toBe(original);
  NodeFS.rmSync(directory, { recursive: true, force: true });
});

it("fingerprints tracked parent directory modes", () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "lastcode-recovery-"));
  const git = (args: ReadonlyArray<string>) => {
    const result = NodeChildProcess.spawnSync("git", args, { cwd: directory, encoding: "utf8" });
    if (result.status !== 0) throw new Error(result.stderr);
  };
  git(["init", "--quiet", "--initial-branch=sync/nightly/v0.0.1-nightly.20260812.1"]);
  git(["config", "user.email", "checkpoint@example.com"]);
  git(["config", "user.name", "Checkpoint Test"]);
  const trackedDirectory = NodePath.join(directory, "nested");
  NodeFS.mkdirSync(trackedDirectory);
  NodeFS.writeFileSync(NodePath.join(trackedDirectory, "tracked.txt"), "tracked\n");
  git(["add", "nested/tracked.txt"]);
  git(["commit", "--quiet", "--message", "base"]);
  const branch = "sync/nightly/v0.0.1-nightly.20260812.1";
  const original = checkpointRecoveryFingerprint(directory, branch);
  NodeFS.chmodSync(trackedDirectory, 0o700);

  expect(checkpointRecoveryFingerprint(directory, branch)).not.toBe(original);
  NodeFS.rmSync(directory, { recursive: true, force: true });
});

it("fingerprints tracked content independently of Git's stat cache", () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "lastcode-recovery-"));
  const git = (args: ReadonlyArray<string>) => {
    const result = NodeChildProcess.spawnSync("git", args, { cwd: directory, encoding: "utf8" });
    if (result.status !== 0) throw new Error(result.stderr);
  };
  git(["init", "--quiet", "--initial-branch=sync/nightly/v0.0.1-nightly.20260812.1"]);
  git(["config", "user.email", "checkpoint@example.com"]);
  git(["config", "user.name", "Checkpoint Test"]);
  const trackedPath = NodePath.join(directory, "tracked.txt");
  NodeFS.writeFileSync(trackedPath, "before\n");
  git(["add", "tracked.txt"]);
  git(["commit", "--quiet", "--message", "base"]);
  git(["config", "core.trustctime", "false"]);
  const branch = "sync/nightly/v0.0.1-nightly.20260812.1";
  const original = checkpointRecoveryFingerprint(directory, branch);
  const originalTimes = NodeFS.statSync(trackedPath);
  NodeFS.writeFileSync(trackedPath, "edited\n");
  NodeFS.utimesSync(trackedPath, originalTimes.atime, originalTimes.mtime);

  expect(checkpointRecoveryFingerprint(directory, branch)).not.toBe(original);
  NodeFS.rmSync(directory, { recursive: true, force: true });
});

it("refuses to fingerprint recoveries with initialized submodules", () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "lastcode-recovery-"));
  const submodule = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "lastcode-submodule-"));
  const git = (cwd: string, args: ReadonlyArray<string>) => {
    const result = NodeChildProcess.spawnSync("git", args, { cwd, encoding: "utf8" });
    if (result.status !== 0) throw new Error(result.stderr);
  };
  git(submodule, ["init", "--quiet", "--initial-branch=main"]);
  git(submodule, ["config", "user.email", "checkpoint@example.com"]);
  git(submodule, ["config", "user.name", "Checkpoint Test"]);
  NodeFS.writeFileSync(NodePath.join(submodule, "tracked.txt"), "tracked\n");
  git(submodule, ["add", "tracked.txt"]);
  git(submodule, ["commit", "--quiet", "--message", "base"]);
  git(directory, ["init", "--quiet", "--initial-branch=sync/nightly/v0.0.1-nightly.20260812.1"]);
  git(directory, ["config", "user.email", "checkpoint@example.com"]);
  git(directory, ["config", "user.name", "Checkpoint Test"]);
  git(directory, ["-c", "protocol.file.allow=always", "submodule", "add", "--quiet", submodule]);
  git(directory, ["commit", "--quiet", "--message", "base"]);

  expect(() =>
    checkpointRecoveryFingerprint(directory, "sync/nightly/v0.0.1-nightly.20260812.1"),
  ).toThrow("Initialized recovery submodules");
  NodeFS.rmSync(directory, { recursive: true, force: true });
  NodeFS.rmSync(submodule, { recursive: true, force: true });
});

it("refuses nonempty deinitialized gitlinks", () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "lastcode-recovery-"));
  const submodule = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "lastcode-submodule-"));
  const git = (cwd: string, args: ReadonlyArray<string>) => {
    const result = NodeChildProcess.spawnSync("git", args, { cwd, encoding: "utf8" });
    if (result.status !== 0) throw new Error(result.stderr);
  };
  git(submodule, ["init", "--quiet", "--initial-branch=main"]);
  git(submodule, ["config", "user.email", "checkpoint@example.com"]);
  git(submodule, ["config", "user.name", "Checkpoint Test"]);
  NodeFS.writeFileSync(NodePath.join(submodule, "tracked.txt"), "tracked\n");
  git(submodule, ["add", "tracked.txt"]);
  git(submodule, ["commit", "--quiet", "--message", "base"]);
  git(directory, ["init", "--quiet", "--initial-branch=sync/nightly/v0.0.1-nightly.20260812.1"]);
  git(directory, ["config", "user.email", "checkpoint@example.com"]);
  git(directory, ["config", "user.name", "Checkpoint Test"]);
  git(directory, ["-c", "protocol.file.allow=always", "submodule", "add", "--quiet", submodule]);
  git(directory, ["commit", "--quiet", "--message", "base"]);
  git(directory, ["submodule", "deinit", "--force", "--all"]);
  NodeFS.writeFileSync(
    NodePath.join(directory, NodePath.basename(submodule), "operator.txt"),
    "keep\n",
  );

  expect(() =>
    checkpointRecoveryFingerprint(directory, "sync/nightly/v0.0.1-nightly.20260812.1"),
  ).toThrow("Nonempty deinitialized gitlink");
  NodeFS.rmSync(directory, { recursive: true, force: true });
  NodeFS.rmSync(submodule, { recursive: true, force: true });
});

it("refuses to fingerprint a locked recovery worktree", () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "lastcode-recovery-"));
  const repository = NodePath.join(root, "repository");
  const recovery = NodePath.join(root, "recovery");
  NodeFS.mkdirSync(repository);
  const git = (cwd: string, args: ReadonlyArray<string>) => {
    const result = NodeChildProcess.spawnSync("git", args, { cwd, encoding: "utf8" });
    if (result.status !== 0) throw new Error(result.stderr);
  };
  git(repository, ["init", "--quiet", "--initial-branch=main"]);
  git(repository, ["config", "user.email", "checkpoint@example.com"]);
  git(repository, ["config", "user.name", "Checkpoint Test"]);
  NodeFS.writeFileSync(NodePath.join(repository, "tracked.txt"), "tracked\n");
  git(repository, ["add", "tracked.txt"]);
  git(repository, ["commit", "--quiet", "--message", "base"]);
  const branch = "sync/nightly/v0.0.1-nightly.20260812.1";
  git(repository, ["worktree", "add", "--quiet", "-b", branch, recovery]);
  git(repository, ["worktree", "lock", recovery]);

  expect(() => checkpointRecoveryFingerprint(recovery, branch)).toThrow("locked recovery worktree");
  NodeFS.rmSync(root, { recursive: true, force: true });
});

it("fingerprints per-worktree Git configuration", () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "lastcode-recovery-"));
  const git = (args: ReadonlyArray<string>) => {
    const result = NodeChildProcess.spawnSync("git", args, { cwd: directory, encoding: "utf8" });
    if (result.status !== 0) throw new Error(result.stderr);
  };
  git(["init", "--quiet", "--initial-branch=sync/nightly/v0.0.1-nightly.20260812.1"]);
  git(["config", "user.email", "checkpoint@example.com"]);
  git(["config", "user.name", "Checkpoint Test"]);
  NodeFS.writeFileSync(NodePath.join(directory, "tracked.txt"), "tracked\n");
  git(["add", "tracked.txt"]);
  git(["commit", "--quiet", "--message", "base"]);
  const branch = "sync/nightly/v0.0.1-nightly.20260812.1";
  const original = checkpointRecoveryFingerprint(directory, branch);
  git(["config", "extensions.worktreeConfig", "true"]);
  git(["config", "--worktree", "commit.gpgsign", "false"]);

  expect(checkpointRecoveryFingerprint(directory, branch)).not.toBe(original);
  NodeFS.rmSync(directory, { recursive: true, force: true });
});

it("refuses to fingerprint unexpected ignored recovery directories", () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "lastcode-recovery-"));
  const git = (args: ReadonlyArray<string>) => {
    const result = NodeChildProcess.spawnSync("git", args, { cwd: directory, encoding: "utf8" });
    if (result.status !== 0) throw new Error(result.stderr);
  };
  git(["init", "--quiet", "--initial-branch=sync/nightly/v0.0.1-nightly.20260812.1"]);
  git(["config", "user.email", "checkpoint@example.com"]);
  git(["config", "user.name", "Checkpoint Test"]);
  NodeFS.writeFileSync(NodePath.join(directory, ".gitignore"), ".private/\n");
  git(["add", ".gitignore"]);
  git(["commit", "--quiet", "--message", "base"]);
  NodeFS.mkdirSync(NodePath.join(directory, ".private"));
  NodeFS.writeFileSync(NodePath.join(directory, ".private", "notes.txt"), "operator notes\n");

  expect(() =>
    checkpointRecoveryFingerprint(directory, "sync/nightly/v0.0.1-nightly.20260812.1"),
  ).toThrow("prevents automatic retirement");
  NodeFS.rmSync(directory, { recursive: true, force: true });
});

it("refuses to fingerprint unexpected ignored recovery files", () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "lastcode-recovery-"));
  const git = (args: ReadonlyArray<string>) => {
    const result = NodeChildProcess.spawnSync("git", args, { cwd: directory, encoding: "utf8" });
    if (result.status !== 0) throw new Error(result.stderr);
  };
  git(["init", "--quiet", "--initial-branch=sync/nightly/v0.0.1-nightly.20260812.1"]);
  git(["config", "user.email", "checkpoint@example.com"]);
  git(["config", "user.name", "Checkpoint Test"]);
  NodeFS.writeFileSync(NodePath.join(directory, ".gitignore"), ".env.local\n");
  git(["add", ".gitignore"]);
  git(["commit", "--quiet", "--message", "base"]);
  NodeFS.writeFileSync(NodePath.join(directory, ".env.local"), "operator setting\n");

  expect(() =>
    checkpointRecoveryFingerprint(directory, "sync/nightly/v0.0.1-nightly.20260812.1"),
  ).toThrow("Ignored recovery path '.env.local'");
  NodeFS.rmSync(directory, { recursive: true, force: true });
});

it("refuses to fingerprint recoveries with untracked artifacts", () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "lastcode-recovery-"));
  const git = (args: ReadonlyArray<string>) => {
    const result = NodeChildProcess.spawnSync("git", args, { cwd: directory, encoding: "utf8" });
    if (result.status !== 0) throw new Error(result.stderr);
  };
  git(["init", "--quiet", "--initial-branch=sync/nightly/v0.0.1-nightly.20260812.1"]);
  git(["config", "user.email", "checkpoint@example.com"]);
  git(["config", "user.name", "Checkpoint Test"]);
  NodeFS.writeFileSync(NodePath.join(directory, "tracked.txt"), "tracked\n");
  git(["add", "tracked.txt"]);
  git(["commit", "--quiet", "--message", "base"]);
  NodeFS.writeFileSync(NodePath.join(directory, "hook-output.txt"), "generated\n");

  expect(() =>
    checkpointRecoveryFingerprint(directory, "sync/nightly/v0.0.1-nightly.20260812.1"),
  ).toThrow("prevents automatic retirement");
  NodeFS.rmSync(directory, { recursive: true, force: true });
});

it("refuses tracked paths hidden by index flags", () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "lastcode-recovery-"));
  const git = (args: ReadonlyArray<string>) => {
    const result = NodeChildProcess.spawnSync("git", args, { cwd: directory, encoding: "utf8" });
    if (result.status !== 0) throw new Error(result.stderr);
  };
  git(["init", "--quiet", "--initial-branch=sync/nightly/v0.0.1-nightly.20260812.1"]);
  git(["config", "user.email", "checkpoint@example.com"]);
  git(["config", "user.name", "Checkpoint Test"]);
  NodeFS.writeFileSync(NodePath.join(directory, "tracked.txt"), "tracked\n");
  git(["add", "tracked.txt"]);
  git(["commit", "--quiet", "--message", "base"]);
  const branch = "sync/nightly/v0.0.1-nightly.20260812.1";
  git(["update-index", "--assume-unchanged", "tracked.txt"]);
  expect(() => checkpointRecoveryFingerprint(directory, branch)).toThrow("Hidden index flag");
  git(["update-index", "--no-assume-unchanged", "tracked.txt"]);
  git(["update-index", "--skip-worktree", "tracked.txt"]);
  expect(() => checkpointRecoveryFingerprint(directory, branch)).toThrow("Hidden index flag");
  NodeFS.rmSync(directory, { recursive: true, force: true });
});

it("captures every file in active rebase metadata", () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "lastcode-recovery-"));
  const git = (args: ReadonlyArray<string>) => {
    const result = NodeChildProcess.spawnSync("git", args, { cwd: directory, encoding: "utf8" });
    if (result.status !== 0) throw new Error(result.stderr);
    return result.stdout.trim();
  };
  git(["init", "--quiet"]);
  const rebaseDirectory = NodePath.join(git(["rev-parse", "--absolute-git-dir"]), "rebase-merge");
  NodeFS.mkdirSync(rebaseDirectory);
  const messagePath = NodePath.join(rebaseDirectory, "message");
  NodeFS.writeFileSync(messagePath, "before\n");
  const before = rebaseStateFiles(directory);
  NodeFS.writeFileSync(messagePath, "after\n");

  expect(rebaseStateFiles(directory)).not.toEqual(before);
  const beforeModeChange = rebaseStateFiles(directory);
  NodeFS.chmodSync(messagePath, 0o700);
  expect(rebaseStateFiles(directory)).not.toEqual(beforeModeChange);
  const beforeRootModeChange = rebaseStateFiles(directory);
  NodeFS.chmodSync(rebaseDirectory, 0o700);
  expect(rebaseStateFiles(directory)).not.toEqual(beforeRootModeChange);
  NodeFS.rmSync(directory, { recursive: true, force: true });
});

it("supersedes only an unchanged automation-owned rebase or smoke recovery", () => {
  const failedTag = "v0.0.1-nightly.20260812.1";
  const latestNightly = nightly("v0.0.1-nightly.20260812.3");
  const run = {
    schemaVersion: 1 as const,
    status: "failed" as const,
    upstreamTag: failedTag,
    startedAt: "2026-08-12T00:00:00.000Z",
    finishedAt: "2026-08-12T00:00:01.000Z",
    durationMs: 1_000,
    commitsRebased: 3,
    failurePhase: "rebase" as const,
    recoveryBranch: `sync/nightly/${failedTag}`,
    recoveryFingerprint: "same",
  };

  expect(
    supersededRecoveryNightly({
      latestNightly,
      recoveryFingerprint: "same",
      recoveryWorktreeExists: true,
      run,
    })?.tag,
  ).toBe(failedTag);
  expect(
    supersededRecoveryNightly({
      latestNightly,
      recoveryFingerprint: "changed",
      recoveryWorktreeExists: true,
      run,
    }),
  ).toBeUndefined();
  expect(
    supersededRecoveryNightly({
      latestNightly: nightly(failedTag),
      recoveryFingerprint: "same",
      recoveryWorktreeExists: true,
      run,
    }),
  ).toBeUndefined();
  expect(
    supersededRecoveryNightly({
      latestNightly,
      recoveryFingerprint: "same",
      recoveryWorktreeExists: true,
      run: { ...run, failurePhase: "publication" },
    }),
  ).toBeUndefined();
});

it("keeps dry-run checkpoint previews non-destructive", () => {
  expect(recoverySupersessionMode({ dryRun: true, enabled: true })).toBe("preview");
  expect(recoverySupersessionMode({ dryRun: false, enabled: true })).toBe("retire");
  expect(recoverySupersessionMode({ dryRun: false, enabled: false })).toBe("disabled");
});

it("runs smoke checks with the isolated worktree's Vite+ binary", () => {
  assert.equal(worktreeVp("/tmp/sync"), "/tmp/sync/node_modules/.bin/vp");
});

it("removes the Electron host mode from checkpoint smoke subprocesses", () => {
  assert.deepStrictEqual(
    checkpointSmokeEnvironment("/tmp/sync", {
      ELECTRON_RUN_AS_NODE: "1",
      KEEP_ME: "yes",
      PATH: "/usr/bin:/bin",
    }),
    { KEEP_ME: "yes", PATH: "/tmp/sync/node_modules/.bin:/usr/bin:/bin" },
  );
});

it("resolves nested smoke commands from the checkpoint worktree in another checkout", () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "lastcode-smoke-path-"));
  const worktree = NodePath.join(root, "checkpoint");
  const fixture = NodePath.join(root, "build-fixture");
  const bin = NodePath.join(worktree, "node_modules", ".bin");
  try {
    NodeFS.mkdirSync(bin, { recursive: true });
    NodeFS.mkdirSync(fixture);
    NodeFS.writeFileSync(NodePath.join(bin, "vp"), '#!/bin/sh\nprintf "checkpoint-tool"\n', {
      mode: 0o755,
    });
    const result = NodeChildProcess.spawnSync("vp", [], {
      cwd: fixture,
      env: checkpointSmokeEnvironment(worktree, { PATH: "/usr/bin:/bin" }),
      encoding: "utf8",
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "checkpoint-tool");
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

it("typechecks every workspace before publishing", () => {
  assert.deepStrictEqual(checkpointSmokeTypecheckCommands(), [
    ["run", "-r", "--concurrency-limit", "2", "typecheck"],
  ]);
});

it("runs format, unused-code, and generated-code checks before publishing", () => {
  const upstream = "a".repeat(40);
  const checks = checkpointSmokeStaticChecks(upstream);
  assert.deepStrictEqual(
    checks.slice(0, -1).map(({ args }) => args),
    [
      ["check"],
      ["run", "knip:check"],
      ["run", "--filter", "@t3tools/source-control-github", "generate", "--check"],
      ["run", "--filter", "t3", "generate", "--check"],
    ],
  );
  expect(checks.at(-1)).toMatchObject({
    label: "Check upstream i18n catalog order",
    args: [
      "exec",
      "node",
      NodePath.join(import.meta.dirname, "lastcode-i18n-order.ts"),
      "--upstream",
      upstream,
    ],
  });
});

it("bootstraps dependencies with the invoking worktree runner before using the isolated runner", () => {
  assert.deepStrictEqual(checkpointVpPaths("/tmp/automation", "/tmp/sync"), {
    bootstrap: "/tmp/automation/node_modules/.bin/vp",
    isolated: "/tmp/sync/node_modules/.bin/vp",
  });
});

it("publishes smoke-validated checkpoint tags without rerunning the generic pre-push gate", () => {
  assert.deepStrictEqual(
    checkpointTagPushArgs("origin", "lastcode/checkpoint/v1.2.3-nightly.20260812.8", {
      kind: "smoke",
    }),
    ["push", "--no-verify", "origin", "lastcode/checkpoint/v1.2.3-nightly.20260812.8"],
  );
});

it("retains the generic pre-push gate when it will validate the checkpoint commit", () => {
  assert.deepStrictEqual(
    checkpointTagPushArgs("origin", "lastcode/checkpoint/v1.2.3-nightly.20260812.8", {
      kind: "pre-push",
      candidateCommit: "checkpoint",
      checkoutHead: "checkpoint",
    }),
    ["push", "origin", "lastcode/checkpoint/v1.2.3-nightly.20260812.8"],
  );
});

it("refuses fallback publication when the pre-push hook would validate another commit", () => {
  expect(() =>
    checkpointTagPushArgs("origin", "lastcode/checkpoint/v1.2.3-nightly.20260812.8", {
      kind: "pre-push",
      candidateCommit: "checkpoint",
      checkoutHead: "invoking-worktree",
    }),
  ).toThrow(/would validate invoking-worktree, not checkpoint commit checkpoint/);
});

it("records dashboard metadata in annotated checkpoint tags", () => {
  const message = checkpointMessage({
    upstreamTag: "v1.2.3-nightly.20260812.8",
    upstreamCommit: "upstream-sha",
    commit: "lastcode-sha",
    sourceRef: "origin/lastcode/main",
    sourceCommit: "source-sha",
    sourceObjectRef: "refs/lastcode/sources/v1",
    replay: { mode: "carry", configuredMode: "carry" },
    timing: {
      commitsRebased: 8,
      startedAt: "2026-08-12T18:00:00.000Z",
      finishedAt: "2026-08-12T18:03:08.000Z",
      durationMs: 188_000,
    },
  });

  expect(message).toContain("Source-Commit: source-sha");
  expect(message).toContain(
    "Fork-Commits-Rebased: 8\nStarted-At: 2026-08-12T18:00:00.000Z\nFinished-At: 2026-08-12T18:03:08.000Z\nDuration-Ms: 188000",
  );
});

it("reads the source commit from checkpoint metadata", () => {
  assert.equal(
    checkpointSourceCommit("LastCode checkpoint\n\nSource-Commit: abc123\nDuration-Ms: 10"),
    "abc123",
  );
  assert.equal(checkpointSourceCommit("LastCode checkpoint without source metadata"), undefined);
});

it("accepts cross-base bootstrap provenance only from the exact annotated installable", () => {
  const directory = NodeFS.mkdtempSync(
    NodePath.join(NodeOS.tmpdir(), "lastcode-bootstrap-provenance-"),
  );
  const git = (args: ReadonlyArray<string>): string =>
    NodeChildProcess.execFileSync("git", args, { cwd: directory, encoding: "utf8" }).trim();
  try {
    git(["init", "--quiet", "--initial-branch=main"]);
    git(["config", "user.email", "checkpoint@example.com"]);
    git(["config", "user.name", "Checkpoint Test"]);
    NodeFS.writeFileSync(NodePath.join(directory, "tracked.txt"), "base\n");
    git(["add", "tracked.txt"]);
    git(["commit", "--quiet", "--message", "upstream base"]);
    const base = git(["rev-parse", "HEAD"]);
    NodeFS.writeFileSync(NodePath.join(directory, "tracked.txt"), "represented source\n");
    git(["commit", "--quiet", "--all", "--message", "represented source"]);
    const representedSource = git(["rev-parse", "HEAD"]);
    NodeFS.writeFileSync(NodePath.join(directory, "resolution.txt"), "historical resolution\n");
    git(["add", "resolution.txt"]);
    git(["commit", "--quiet", "--message", "historical checkpoint"]);
    const source = git(["rev-parse", "HEAD"]);
    const nightlyTag = "v9.9.9-nightly.20990102.2";
    const sourceTag = `lastcode/checkpoint/${nightlyTag}`;
    git([
      "tag",
      "--annotate",
      sourceTag,
      source,
      "--message",
      `Upstream-Commit: ${base}\nSource-Commit: ${representedSource}`,
    ]);
    const installables = [
      {
        tag: sourceTag,
        commit: source,
        nightly: nightly(nightlyTag),
        revision: 0,
        sourceCommit: representedSource,
      },
    ];
    const bootstrap = {
      base,
      source,
      head: source,
      representedSource,
      sourceTag,
    };

    expect(
      validateHistoricalBootstrapSource({ bootstrap, installables, repoRoot: directory }),
    ).toBe(representedSource);
    expect(() =>
      validateHistoricalBootstrapSource({
        bootstrap: { ...bootstrap, base: "f".repeat(40) },
        installables,
        repoRoot: directory,
      }),
    ).toThrow("records Upstream-Commit");
    expect(() =>
      validateHistoricalBootstrapSource({
        bootstrap: { ...bootstrap, source: "e".repeat(40) },
        installables,
        repoRoot: directory,
      }),
    ).toThrow("resolves to");
  } finally {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

it("keeps a historical repair in a separate hunk of a source-touched file", () => {
  const directory = NodeFS.mkdtempSync(
    NodePath.join(NodeOS.tmpdir(), "lastcode-historical-hunks-"),
  );
  const git = (args: ReadonlyArray<string>, input?: string): string =>
    NodeChildProcess.execFileSync("git", args, {
      cwd: directory,
      encoding: "utf8",
      ...(input === undefined ? {} : { input }),
    }).trim();
  const commit = (message: string): string => {
    git(["add", "--all"]);
    git(["commit", "--quiet", "--message", message]);
    return git(["rev-parse", "HEAD"]);
  };
  try {
    git(["init", "--quiet", "--initial-branch=main"]);
    git(["config", "user.email", "checkpoint@example.com"]);
    git(["config", "user.name", "Checkpoint Test"]);
    const sharedPath = NodePath.join(directory, "shared.txt");
    NodeFS.writeFileSync(
      sharedPath,
      "source=base\ncontext=1\ncontext=2\ncontext=3\ncontext=4\ncontext=5\ncontext=6\nrepair=base\n",
    );
    commit("base");

    NodeFS.writeFileSync(
      sharedPath,
      "source=represented\ncontext=1\ncontext=2\ncontext=3\ncontext=4\ncontext=5\ncontext=6\nrepair=base\n",
    );
    const representedSource = commit("represented source");

    git(["checkout", "--quiet", "-B", "historical", representedSource]);
    NodeFS.writeFileSync(
      sharedPath,
      "source=represented\ncontext=1\ncontext=2\ncontext=3\ncontext=4\ncontext=5\ncontext=6\nrepair=historical\n",
    );
    const historicalCommit = commit("historical repair");

    git(["checkout", "--quiet", "-B", "current", representedSource]);
    NodeFS.writeFileSync(
      sharedPath,
      "source=current\ncontext=1\ncontext=2\ncontext=3\ncontext=4\ncontext=5\ncontext=6\nrepair=base\n",
    );
    const currentSource = commit("current source change");
    const expectedTree = git([
      "merge-tree",
      "--write-tree",
      "--no-messages",
      `--merge-base=${representedSource}`,
      historicalCommit,
      currentSource,
    ]);
    const candidateCommit = git(
      ["commit-tree", expectedTree, "-p", currentSource, "-F", "-"],
      "candidate preserving both hunks\n",
    );

    assert.deepStrictEqual(
      unexpectedHistoricalCheckpointChanges({
        repoRoot: directory,
        historicalCommit,
        candidateCommit,
        representedSource,
        currentSource,
      }),
      [],
    );
    assert.deepStrictEqual(
      unexpectedHistoricalCheckpointChanges({
        repoRoot: directory,
        historicalCommit,
        candidateCommit: currentSource,
        representedSource,
        currentSource,
      }),
      ["shared.txt"],
    );

    git(["checkout", "--quiet", "-B", "conflicting-source", representedSource]);
    NodeFS.writeFileSync(
      sharedPath,
      "source=represented\ncontext=1\ncontext=2\ncontext=3\ncontext=4\ncontext=5\ncontext=6\nrepair=current\n",
    );
    const conflictingSource = commit("conflicting source change");
    assert.throws(
      () =>
        unexpectedHistoricalCheckpointChanges({
          repoRoot: directory,
          historicalCommit,
          candidateCommit: conflictingSource,
          representedSource,
          currentSource: conflictingSource,
        }),
      /merge-tree/u,
    );
  } finally {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

it("records source and upstream provenance in revision tags", () => {
  const message = revisionMessage({
    commit: "revision-sha",
    createdAt: "2026-08-16T03:00:00.000Z",
    revision: 2,
    sourceCommit: "main-sha",
    sourceRef: "origin/lastcode/main",
    sourceObjectRef: "refs/lastcode/sources/v1.2",
    replay: {
      mode: "historical",
      configuredMode: "carry",
      rollbackReason: "compiler regression",
    },
    upstreamCommit: "upstream-sha",
    upstreamTag: "v0.0.34-nightly.20260816.1105",
  });
  expect(message).toContain("LastCode revision 2");
  expect(message).toContain("Source-Commit: main-sha");
  expect(message).toContain("Replay-Mode: historical");
  expect(message).toContain("Rollback-Reason: compiler regression");
  expect(message).toContain("Revision: 2");
});

it("creates the next revision by replaying main changes onto the latest checkpoint", () => {
  const old = nightly("v0.0.34-nightly.20260815.1104");
  const latest = nightly("v0.0.34-nightly.20260816.1105");
  const plan = resolveRevisionPlan({
    installableRefs: [
      {
        tag: `lastcode/checkpoint/${old.tag}`,
        commit: "old-main",
        nightly: old,
        revision: 0,
        sourceCommit: "old-main",
      },
      {
        tag: `lastcode/checkpoint/${latest.tag}`,
        commit: "latest-checkpoint",
        nightly: latest,
        revision: 0,
        sourceCommit: "old-main",
      },
    ],
    sourceCommit: "main-with-feature",
    isAncestor: (ancestor, descendant) =>
      ancestor === "old-main" && descendant === "main-with-feature",
  });
  assert.deepStrictEqual(plan, {
    kind: "create",
    installableTag: `lastcode/revision/${latest.tag}.1`,
    nightly: latest,
    ontoRef: `lastcode/checkpoint/${latest.tag}`,
    replayBase: "old-main",
    revision: 1,
  });
});

it("uses older revision provenance when the latest checkpoint was chained from a checkpoint", () => {
  const old = nightly("v0.0.34-nightly.20260815.1104");
  const latest = nightly("v0.0.34-nightly.20260816.1105");
  const plan = resolveRevisionPlan({
    installableRefs: [
      {
        tag: `lastcode/revision/${old.tag}.3`,
        commit: "old-rebased-revision",
        nightly: old,
        revision: 3,
        sourceCommit: "last-represented-main",
      },
      {
        tag: `lastcode/checkpoint/${latest.tag}`,
        commit: "latest-checkpoint",
        nightly: latest,
        revision: 0,
        sourceCommit: "previous-checkpoint",
      },
    ],
    sourceCommit: "main-with-feature",
    isAncestor: (ancestor, descendant) =>
      ancestor === "last-represented-main" && descendant === "main-with-feature",
  });
  assert.deepStrictEqual(plan, {
    kind: "create",
    installableTag: `lastcode/revision/${latest.tag}.1`,
    nightly: latest,
    ontoRef: `lastcode/checkpoint/${latest.tag}`,
    replayBase: "last-represented-main",
    revision: 1,
  });
});

it("increments revisions already based on the latest installable", () => {
  const latest = nightly("v0.0.34-nightly.20260816.1105");
  const plan = resolveRevisionPlan({
    installableRefs: [
      {
        tag: `lastcode/checkpoint/${latest.tag}`,
        commit: "checkpoint",
        nightly: latest,
        revision: 0,
      },
      {
        tag: `lastcode/revision/${latest.tag}.1`,
        commit: "revision-one",
        nightly: latest,
        revision: 1,
        sourceCommit: "pre-rebase-main",
      },
    ],
    sourceCommit: "main-with-another-feature",
    isAncestor: (ancestor, descendant) =>
      ancestor === "revision-one" && descendant === "main-with-another-feature",
  });
  expect(plan).toMatchObject({
    kind: "create",
    installableTag: `lastcode/revision/${latest.tag}.2`,
    revision: 2,
  });
  if (plan.kind === "create") assert.equal(plan.replayBase, undefined);
});

it("replays the next merge when the previous revision was published but not promoted", () => {
  const latest = nightly("v0.0.34-nightly.20260816.1105");
  const plan = resolveRevisionPlan({
    installableRefs: [
      {
        tag: `lastcode/revision/${latest.tag}.1`,
        commit: "rebased-revision-one",
        nightly: latest,
        revision: 1,
        sourceCommit: "main-after-first-merge",
      },
    ],
    sourceCommit: "main-after-second-merge",
    isAncestor: (ancestor, descendant) =>
      ancestor === "main-after-first-merge" && descendant === "main-after-second-merge",
  });
  expect(plan).toMatchObject({
    kind: "create",
    installableTag: `lastcode/revision/${latest.tag}.2`,
    replayBase: "main-after-first-merge",
    revision: 2,
  });
});

it("reuses an existing revision that already represents main", () => {
  const latest = nightly("v0.0.34-nightly.20260816.1105");
  const installable = {
    tag: `lastcode/revision/${latest.tag}.1`,
    commit: "rebased-revision",
    nightly: latest,
    revision: 1,
    sourceCommit: "main-with-feature",
  };
  assert.deepStrictEqual(
    resolveRevisionPlan({
      installableRefs: [installable],
      sourceCommit: "main-with-feature",
      isAncestor: () => false,
    }),
    { kind: "represented", installable },
  );
});

it("creates a historical replacement when a carry installable represents main", () => {
  const latest = nightly("v0.0.34-nightly.20260816.1105");
  const installable = {
    tag: `lastcode/revision/${latest.tag}.1`,
    commit: "compact-revision",
    nightly: latest,
    revision: 1,
    replayMode: "carry" as const,
    sourceCommit: "represented-main",
  };
  for (const sourceCommit of [installable.commit, installable.sourceCommit]) {
    assert.deepStrictEqual(
      resolveRevisionPlan({
        installableRefs: [installable],
        sourceCommit,
        isAncestor: () => false,
        replayMode: "historical",
      }),
      {
        kind: "create",
        installableTag: `lastcode/revision/${latest.tag}.2`,
        nightly: latest,
        ontoRef: installable.tag,
        replayBase: installable.sourceCommit,
        revision: 2,
      },
    );
  }
});

it("skips promotion when main already points at the checkpoint", () => {
  assert.equal(promotionNeeded("same", "same"), false);
  assert.equal(promotionNeeded("main", "checkpoint"), true);
});

it("promotes a validated checkpoint without rerunning CI in the automation checkout", () => {
  assert.deepStrictEqual(
    checkpointPromotionPushArgs("origin", "old-main", "checkpoint", { kind: "validated" }),
    [
      "push",
      "--no-verify",
      "--force-with-lease=refs/heads/lastcode/main:old-main",
      "origin",
      "checkpoint:refs/heads/lastcode/main",
    ],
  );
});

it("retains pre-push validation when promotion has no smoke or published tag", () => {
  assert.deepStrictEqual(
    checkpointPromotionPushArgs("origin", "old-main", "checkpoint", {
      kind: "pre-push",
      checkoutHead: "checkpoint",
    }),
    [
      "push",
      "--force-with-lease=refs/heads/lastcode/main:old-main",
      "origin",
      "checkpoint:refs/heads/lastcode/main",
    ],
  );
  expect(() =>
    checkpointPromotionPushArgs("origin", "old-main", "checkpoint", {
      kind: "pre-push",
      checkoutHead: "automation-checkout",
    }),
  ).toThrow(/pre-push hook would validate automation-checkout/);
});

it("mirrors upstream main with an exact lease on the fork branch", () => {
  const pushArgs = [
    "push",
    "--no-verify",
    "--force-with-lease=refs/heads/main:old-main",
    "origin",
    "upstream-main:refs/heads/main",
  ];
  assert.deepStrictEqual(
    upstreamMainMirrorPushArgs("origin", "old-main", "upstream-main"),
    pushArgs,
  );
  assert.deepStrictEqual(
    resolveUpstreamMainMirror("origin", "old-main", "upstream-main", true),
    pushArgs,
  );
  assert.equal(resolveUpstreamMainMirror("origin", "same", "same", true), undefined);
  expect(() => resolveUpstreamMainMirror("origin", "fork-main", "upstream-main", false)).toThrow(
    /origin\/main has diverged/,
  );
});

it("cleans up publication failures but retains recovery state for earlier failures", () => {
  assert.deepStrictEqual(
    checkpointFailureDisposition("lastcode/checkpoint/v1", "sync/nightly/v1"),
    { cleanup: true },
  );
  assert.deepStrictEqual(checkpointFailureDisposition(undefined, "sync/nightly/v1"), {
    cleanup: false,
    recoveryBranch: "sync/nightly/v1",
  });
  assert.deepStrictEqual(
    checkpointFailureDisposition("lastcode/checkpoint/v1", "sync/nightly/v1", false),
    { cleanup: false, recoveryBranch: "sync/nightly/v1" },
  );
  assert.deepStrictEqual(
    carryBootstrapFailureDisposition({
      failurePhase: "smoke",
      pendingCheckpointTag: "lastcode/checkpoint/v1",
      recoveryBranch: "sync/nightly/v1",
      tagDeleted: true,
    }),
    { cleanup: false, recoveryBranch: "sync/nightly/v1" },
  );
  assert.deepStrictEqual(
    carryBootstrapFailureDisposition({
      failurePhase: "publication",
      pendingCheckpointTag: "lastcode/checkpoint/v1",
      recoveryBranch: "sync/nightly/v1",
      tagDeleted: true,
    }),
    { cleanup: true },
  );
  assert.deepStrictEqual(
    carryBootstrapFailureDisposition({
      failurePhase: "publication",
      pendingCheckpointTag: "lastcode/checkpoint/v1",
      recoveryBranch: "sync/nightly/v1",
      tagDeleted: false,
    }),
    { cleanup: false, recoveryBranch: "sync/nightly/v1" },
  );
});

it("retries checkpoint tags that are local but not published", () => {
  assert.deepStrictEqual(
    unpublishedCheckpointTags(
      ["lastcode/checkpoint/v1", "lastcode/checkpoint/v2"],
      "abc\trefs/tags/lastcode/checkpoint/v1\ndef\trefs/tags/lastcode/checkpoint/v1^{}\n",
    ),
    ["lastcode/checkpoint/v2"],
  );
});

it("bootstraps at the source nightly and jumps to the newest available nightly", () => {
  const plan = resolveCheckpointPlan({
    checkpointRefs: [],
    nightlyTags: [
      "v0.0.2-nightly.20260103.3",
      "v0.0.1-nightly.20260101.1",
      "v0.0.1-nightly.20260102.2",
    ],
    sourceCommit: "source",
    sourceNightlyTags: ["v0.0.1-nightly.20260101.1"],
    sourceRef: "origin/lastcode/main",
  });

  assert.equal(plan.bootstrapCheckpoint, true);
  assert.equal(plan.baseNightly.tag, "v0.0.1-nightly.20260101.1");
  assert.deepStrictEqual(
    plan.missingNightlies.map(({ tag }) => tag),
    ["v0.0.2-nightly.20260103.3"],
  );
});

it("starts carry replay from the latest compact installable even when promotion was held", () => {
  const older = nightly("v0.0.1-nightly.20260101.1");
  const latest = nightly("v0.0.1-nightly.20260102.2");
  const next = nightly("v0.0.1-nightly.20260103.3");
  const plan = resolveCarryCheckpointPlan({
    checkpointRefs: [
      {
        checkpointTag: `lastcode/checkpoint/${older.tag}`,
        commit: "old-checkpoint",
        nightly: older,
      },
      {
        checkpointTag: `lastcode/checkpoint/${latest.tag}`,
        commit: "compact-b",
        nightly: latest,
      },
    ],
    installableRefs: [
      {
        tag: `lastcode/checkpoint/${latest.tag}`,
        commit: "compact-b",
        nightly: latest,
        revision: 0,
        replayMode: "carry",
        sourceCommit: "represented-a",
        sourceObjectRef: `refs/lastcode/sources/${latest.tag}`,
      },
    ],
    nightlyTags: [older.tag, latest.tag, next.tag],
    bootstrapBase: older.tag,
    resolveCommit: (ref) => ref,
  });
  expect(plan.baseNightly).toEqual(latest);
  expect(plan.candidateRef).toBe(`lastcode/checkpoint/${latest.tag}`);
  expect(plan.missingNightlies).toEqual([next]);
  expect(plan.previousCompact?.sourceCommit).toBe("represented-a");
  expect(
    carryCompilationNeeded({
      mode: "carry",
      previousCompact: plan.previousCompact!,
      sourceCommit: "represented-a",
    }),
  ).toBe(false);
  expect(
    carryCompilationNeeded({
      mode: "carry",
      previousCompact: plan.previousCompact!,
      sourceCommit: "newer-main-b",
    }),
  ).toBe(true);
});

it("jumps past the failed nightly to the newest upstream nightly", () => {
  const old = nightly("v0.0.1-nightly.20260101.1");
  const plan = resolveCheckpointPlan({
    checkpointRefs: [
      {
        checkpointTag: `lastcode/checkpoint/${old.tag}`,
        commit: "last-checkpoint",
        nightly: old,
        sourceCommit: "main",
      },
    ],
    nightlyTags: [
      old.tag,
      "v0.0.1-nightly.20260102.2",
      "v0.0.1-nightly.20260103.3",
      "v0.0.1-nightly.20260104.4",
    ],
    sourceCommit: "main",
    sourceCheckpointTag: `lastcode/checkpoint/${old.tag}`,
    sourceNightlyTags: [old.tag],
    sourceRef: "origin/lastcode/main",
    supersedeThroughNightlyTag: "v0.0.1-nightly.20260102.2",
  });

  expect(plan.missingNightlies.map(({ tag }) => tag)).toEqual(["v0.0.1-nightly.20260104.4"]);
});

it("continues from a newer unpromoted checkpoint when main has not changed", () => {
  const old = nightly("v0.0.1-nightly.20260101.1");
  const newer = nightly("v0.0.1-nightly.20260102.2");
  const plan = resolveCheckpointPlan({
    checkpointRefs: [
      { checkpointTag: `lastcode/checkpoint/${old.tag}`, commit: "main", nightly: old },
      {
        checkpointTag: `lastcode/checkpoint/${newer.tag}`,
        commit: "checkpoint",
        nightly: newer,
        sourceCommit: "main",
      },
    ],
    nightlyTags: [old.tag, newer.tag, "v0.0.2-nightly.20260103.3"],
    sourceCommit: "main",
    sourceCheckpointTag: `lastcode/checkpoint/${old.tag}`,
    sourceNightlyTags: [old.tag],
    sourceRef: "origin/lastcode/main",
  });

  assert.equal(plan.candidateRef, `lastcode/checkpoint/${newer.tag}`);
  assert.equal(plan.baseNightly.tag, newer.tag);
  assert.deepStrictEqual(
    plan.missingNightlies.map(({ tag }) => tag),
    ["v0.0.2-nightly.20260103.3"],
  );
});

it("does not reuse a newer checkpoint whose source differs from promoted main", () => {
  const old = nightly("v0.0.1-nightly.20260101.1");
  const newer = nightly("v0.0.1-nightly.20260102.2");
  for (const sourceCommit of [undefined, "unrelated-source"]) {
    const plan = resolveCheckpointPlan({
      checkpointRefs: [
        { checkpointTag: `lastcode/checkpoint/${old.tag}`, commit: "main", nightly: old },
        {
          checkpointTag: `lastcode/checkpoint/${newer.tag}`,
          commit: "checkpoint",
          nightly: newer,
          ...(sourceCommit ? { sourceCommit } : {}),
        },
      ],
      nightlyTags: [old.tag, newer.tag, "v0.0.2-nightly.20260103.3"],
      sourceCommit: "main",
      sourceCheckpointTag: `lastcode/checkpoint/${old.tag}`,
      sourceNightlyTags: [old.tag],
      sourceRef: "origin/lastcode/main",
    });
    assert.equal(plan.candidateRef, "origin/lastcode/main");
    assert.equal(plan.baseNightly.tag, old.tag);
  }
});

it("retries promotion of a published checkpoint created from the current main", () => {
  const old = nightly("v0.0.1-nightly.20260101.1");
  const newer = nightly("v0.0.1-nightly.20260102.2");
  const plan = resolveCheckpointPlan({
    checkpointRefs: [
      { checkpointTag: `lastcode/checkpoint/${old.tag}`, commit: "old-main", nightly: old },
      {
        checkpointTag: `lastcode/checkpoint/${newer.tag}`,
        commit: "checkpoint",
        nightly: newer,
        sourceCommit: "main-with-feature",
      },
    ],
    nightlyTags: [old.tag, newer.tag],
    sourceCommit: "main-with-feature",
    sourceCheckpointTag: `lastcode/checkpoint/${old.tag}`,
    sourceNightlyTags: [old.tag],
    sourceRef: "origin/lastcode/main",
  });

  assert.equal(plan.candidateRef, `lastcode/checkpoint/${newer.tag}`);
  assert.equal(plan.baseNightly.tag, newer.tag);
  assert.deepStrictEqual(plan.missingNightlies, []);
});

it("carries new main commits directly to the next missing nightly", () => {
  const old = nightly("v0.0.1-nightly.20260101.1");
  const checkpointed = nightly("v0.0.1-nightly.20260102.2");
  const plan = resolveCheckpointPlan({
    checkpointRefs: [
      { checkpointTag: `lastcode/checkpoint/${old.tag}`, commit: "old-main", nightly: old },
      {
        checkpointTag: `lastcode/checkpoint/${checkpointed.tag}`,
        commit: "checkpoint",
        nightly: checkpointed,
      },
    ],
    nightlyTags: [old.tag, checkpointed.tag, "v0.0.2-nightly.20260103.3"],
    sourceCommit: "main-with-new-feature",
    sourceCheckpointTag: `lastcode/checkpoint/${old.tag}`,
    sourceNightlyTags: [old.tag],
    sourceRef: "origin/lastcode/main",
  });

  assert.equal(plan.candidateRef, "origin/lastcode/main");
  assert.equal(plan.baseNightly.tag, old.tag);
  assert.deepStrictEqual(
    plan.missingNightlies.map(({ tag }) => tag),
    ["v0.0.2-nightly.20260103.3"],
  );
});

it("pins one newest carry target and preserves an explicitly selected older repair", () => {
  const base = nightly("v0.0.1-nightly.20260101.1");
  const tags = [base.tag, "v0.0.1-nightly.20260102.2", "v0.0.1-nightly.20260103.3"];
  const input = {
    checkpointRefs: [
      { checkpointTag: `lastcode/checkpoint/${base.tag}`, commit: "compact", nightly: base },
    ],
    installableRefs: [
      {
        tag: `lastcode/checkpoint/${base.tag}`,
        commit: "compact",
        nightly: base,
        revision: 0,
        replayMode: "carry" as const,
      },
    ],
    nightlyTags: tags,
    bootstrapBase: base.tag,
    resolveCommit: (ref: string) => ref,
  };
  const plan = resolveCarryCheckpointPlan(input);
  expect(plan.missingNightlies.map((n) => n.tag)).toEqual([tags[2]]);
  tags.push("v0.0.1-nightly.20260104.4");
  expect(plan.missingNightlies.map((n) => n.tag)).toEqual([tags[2]]);
  expect(
    resolveCarryCheckpointPlan({
      ...input,
      selectedNightlyTag: "v0.0.1-nightly.20260102.2",
    }).missingNightlies.map((n) => n.tag),
  ).toEqual([tags[1]]);
});

it("does not backfill skipped historical nightlies after the latest was published", () => {
  const base = nightly("v0.0.1-nightly.20260101.1");
  const latest = nightly("v0.0.1-nightly.20260103.3");
  const input = {
    checkpointRefs: [
      {
        checkpointTag: `lastcode/checkpoint/${latest.tag}`,
        commit: "published",
        nightly: latest,
        sourceCommit: "old-main",
      },
    ],
    nightlyTags: [base.tag, "v0.0.1-nightly.20260102.2", latest.tag],
    sourceCommit: "new-main",
    sourceNightlyTags: [base.tag],
    sourceRef: "origin/lastcode/main",
  };
  expect(resolveCheckpointPlan(input).missingNightlies).toEqual([]);
  expect(
    resolveCheckpointPlan({
      ...input,
      selectedNightlyTag: "v0.0.1-nightly.20260102.2",
    }).missingNightlies.map((n) => n.tag),
  ).toEqual([input.nightlyTags[1]]);
});
