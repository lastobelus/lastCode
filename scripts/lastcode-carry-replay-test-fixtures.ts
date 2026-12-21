// oxlint-disable effecttsgo/node-builtin-import -- These helpers build disposable Git repositories.
import { assert } from "@effect/vitest";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { compileCarrySetSameBase } from "./lastcode-carry-replay.ts";

export function git(repo: string, args: ReadonlyArray<string>, input?: string): string {
  return NodeChildProcess.execFileSync("git", args, {
    cwd: repo,
    encoding: "utf8",
    ...(input === undefined ? {} : { input }),
  }).trim();
}

export function treeOf(repo: string, ref: string): string {
  return git(repo, ["rev-parse", `${ref}^{tree}`]);
}

export function readText(repo: string, path: string): string {
  return NodeFS.readFileSync(NodePath.join(repo, path), "utf8");
}

export function write(repo: string, path: string, contents: string): void {
  const target = NodePath.join(repo, path);
  NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
  NodeFS.writeFileSync(target, contents);
}

export function commit(repo: string, subject: string, body?: string): string {
  git(repo, ["add", "--all"]);
  git(repo, ["commit", "--quiet", "-m", subject, ...(body ? ["-m", body] : [])]);
  return git(repo, ["rev-parse", "HEAD"]);
}

export function commitTree(repo: string, tree: string, parent: string, message: string): string {
  return git(repo, ["commit-tree", tree, "-p", parent, "-F", "-"], message);
}

function initRepo(): { readonly repo: string; readonly cleanup: () => void } {
  const repo = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "lastcode-carry-replay-test-"));
  git(repo, ["init", "--quiet", "--initial-branch=main"]);
  git(repo, ["config", "user.name", "Carry replay test"]);
  git(repo, ["config", "user.email", "carry-replay-test@localhost"]);
  return { repo, cleanup: () => NodeFS.rmSync(repo, { recursive: true, force: true }) };
}

export function withRepo(run: (repo: string) => void): void {
  const { repo, cleanup } = initRepo();
  try {
    run(repo);
  } finally {
    cleanup();
  }
}

export function checkout(repo: string, branch: string, commit: string): void {
  git(repo, ["checkout", "--quiet", "-B", branch, commit]);
}

export function gitWrapper(
  repo: string,
  body: string,
  source: string,
): NodeChildProcess.SpawnSyncReturns<string> {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "carry-git-wrapper-"));
  try {
    const realGit = NodeChildProcess.execFileSync("/bin/sh", ["-c", "command -v git"], {
      encoding: "utf8",
    }).trim();
    NodeFS.writeFileSync(
      NodePath.join(directory, "git"),
      `#!/bin/sh\n${body}\nexec "$FIXTURE_REAL_GIT" "$@"\n`,
      { mode: 0o700 },
    );
    return NodeChildProcess.spawnSync(process.execPath, ["--input-type=module", "-e", source], {
      cwd: repo,
      encoding: "utf8",
      timeout: 12_000,
      killSignal: "SIGKILL",
      maxBuffer: 16 * 1024 * 1024,
      env: {
        ...process.env,
        PATH: `${directory}${NodePath.delimiter}${process.env.PATH}`,
        FIXTURE_REAL_GIT: realGit,
        FIXTURE_GIT_MARKER: NodePath.join(directory, "marker"),
      },
    });
  } finally {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
}

export function retainSource(
  repo: string,
  subject: string,
  source: { readonly pullRequest: number; readonly base: string; readonly head: string },
) {
  const ref = `refs/lastcode/carry-sources/pr-${source.pullRequest}/${source.head}`;
  git(repo, ["update-ref", ref, source.head]);
  const message = [
    subject,
    "",
    `Carry-Source-Ref: ${ref}`,
    `Carry-Source-Base: ${source.base}`,
    `Carry-Source-Head: ${source.head}`,
  ].join("\n");
  return { ref, message };
}

export function makePartitionedSquash(
  repo: string,
  base: string,
  changes: () => void,
): { readonly head: string; readonly squash: string; readonly sourceRef: string } {
  checkout(repo, "pr-source", base);
  changes();
  const actionCommit = commit(
    repo,
    "extend resumable actions",
    [
      "Carry-Group: resumable-actions",
      "Carry-Fix: lastcode#next-actions",
      "Carry-Observation: the second generation keeps prior repairs",
      "Carry-Evidence: fixture://second-generation",
      "Carry-Applies-To: upstream-a",
    ].join("\n"),
  );
  write(repo, "shared.txt", `${readText(repo, "shared.txt")}badge=shown\n`);
  const head = commit(
    repo,
    "show resumed action badge",
    [
      "Carry-Group: legacy-sidebar",
      "Carry-Fix: lastcode#next-sidebar",
      "Carry-Observation: sidebar rendering follows the action capability",
      "Carry-Evidence: fixture://second-generation",
      "Carry-Applies-To: upstream-a",
    ].join("\n"),
  );
  assert.notEqual(actionCommit, head);
  const { ref: sourceRef, message } = retainSource(repo, "add resumed action UI (#2)", {
    pullRequest: 2,
    base,
    head,
  });
  const squash = commitTree(repo, treeOf(repo, head), base, message);
  return { head, squash, sourceRef };
}

export function prepareBootstrap(repo: string): {
  readonly base: string;
  readonly historicalSource: string;
  readonly partition: string;
} {
  write(
    repo,
    "shared.txt",
    "actions=off\ncontext-1\ncontext-2\ncontext-3\ncontext-4\ncontext-5\ncontext-6\nsidebar=off\n",
  );
  write(repo, "old-name.txt", "rename me\n");
  write(repo, "delete-me.txt", "delete me\n");
  const base = commit(repo, "upstream A");

  write(
    repo,
    "shared.txt",
    "actions=off\ncontext-1\ncontext-2\ncontext-3\ncontext-4\ncontext-5\ncontext-6\nsidebar=visible\n",
  );
  commit(
    repo,
    "show action visibility",
    [
      "Carry-Group: legacy-sidebar",
      "Carry-Fix: lastcode#sidebar",
      "Carry-Observation: visibility is optional while action execution remains essential",
      "Carry-Evidence: fixture://shared-file",
      "Carry-Applies-To: upstream-a",
    ].join("\n"),
  );

  write(
    repo,
    "shared.txt",
    "actions=resumable\ncontext-1\ncontext-2\ncontext-3\ncontext-4\ncontext-5\ncontext-6\nsidebar=visible\n",
  );
  git(repo, ["mv", "old-name.txt", "new-name.txt"]);
  git(repo, ["rm", "--quiet", "delete-me.txt"]);
  const partition = commit(
    repo,
    "make actions resumable",
    [
      "Carry-Group: resumable-actions",
      "Carry-Fix: lastcode#actions",
      "Carry-Upstream: https://github.com/example/upstream/pull/42",
      "Carry-Observation: recovery keeps the resolved action state",
      "Carry-Evidence: fixture://rename-delete",
      "Carry-Applies-To: upstream-a",
      "Carry-Supersedes: lastcode#older-actions",
    ].join("\n"),
  );
  const historicalSource = commitTree(
    repo,
    treeOf(repo, partition),
    base,
    "historical mixed squash",
  );
  return { base, historicalSource, partition };
}

export function prepareCompiledBootstrap(repo: string, branch: string) {
  const bootstrap = prepareBootstrap(repo);
  const { base, historicalSource, partition } = bootstrap;
  checkout(repo, branch, historicalSource);
  const { head } = compileCarrySetSameBase({
    repo,
    worktree: repo,
    base,
    source: historicalSource,
    preparedPartition: { base, source: historicalSource, head: partition },
  });
  return { bootstrap, head };
}

export function compileHistoricalPartition(repo: string, base: string, partition: string): string {
  const source = commitTree(repo, treeOf(repo, partition), base, "historical source");
  checkout(repo, "compile-bootstrap", source);
  return compileCarrySetSameBase({
    repo,
    worktree: repo,
    base,
    source,
    preparedPartition: { base, source, head: partition },
  }).head;
}

export function prepareCrossBaseConflicts(repo: string) {
  const contents = Array.from({ length: 40 }, (_, i) => `line-${i}\n`).join("");
  write(repo, ".gitattributes", "* merge=fixture\n");
  write(repo, "shared.txt", contents);
  write(repo, "deleted.txt", "base\n");
  write(repo, "later.txt", "base\n");
  const base = commit(repo, "old upstream");
  write(repo, "shared.txt", contents.replace("line-5\n", "first carry\n"));
  write(repo, "deleted.txt", "carried modification\n");
  write(repo, "introduced.txt", "introduced by the first group\n");
  const first = commit(
    repo,
    "first owner",
    "Carry-Group: upstream-bugfixes\nCarry-Observation: retain the first behavior",
  );
  write(repo, "shared.txt", contents.replace("line-5\n", "second carry\n"));
  const second = commit(
    repo,
    "overlapping owner",
    "Carry-Group: upstream-bugfixes\nCarry-Observation: retain the second behavior",
  );
  write(
    repo,
    "shared.txt",
    contents.replace("line-5\n", "second carry\n").replace("line-30\n", "distant carry\n"),
  );
  const distant = commit(repo, "distant owner", "Carry-Group: upstream-bugfixes");
  write(repo, "later.txt", "tooling\n");
  write(
    repo,
    "shared.txt",
    contents.replace("line-5\n", "tooling carry\n").replace("line-30\n", "distant carry\n"),
  );
  write(repo, "introduced.txt", "extended by the later group\n");
  const later = commit(repo, "later group owner", "Carry-Group: tooling");
  write(
    repo,
    "shared.txt",
    readText(repo, "shared.txt").replace("distant carry", "later distant carry"),
  );
  const source = commit(repo, "later distant owner", "Carry-Group: tooling");
  const sourceRef = `refs/lastcode/carry-sources/pr-1/${source}`;
  git(repo, ["update-ref", sourceRef, source]);
  const compact = compileCarrySetSameBase({
    repo,
    worktree: repo,
    base,
    source,
    preparedPartition: { base, source, head: source },
  }).head;
  checkout(repo, "new-upstream", base);
  write(repo, "shared.txt", contents.replace("line-5\n", "upstream\n"));
  git(repo, ["rm", "--quiet", "deleted.txt"]);
  write(repo, "later.txt", "upstream\n");
  const onto = commit(repo, "new upstream changes both groups");
  checkout(repo, "replay", compact);
  return {
    input: { repo, worktree: repo, sourceBase: base, compactHead: compact, onto },
    first,
    second,
    distant,
    later,
    source,
    sourceRef,
  };
}
