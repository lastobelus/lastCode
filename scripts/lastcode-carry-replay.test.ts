// @effect-diagnostics nodeBuiltinImport:off -- These tests build disposable Git repositories.
import { assert, describe, it } from "@effect/vitest";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  CARRY_REPLAY_GROUPS,
  compileCarrySetSameBase,
  completeCarryReplay,
  expandCarrySource,
  readCarryGroupChain,
  readCarryReplayPlan,
  replayCarrySetOnto,
  replayUngroupedOnto,
} from "./lastcode-carry-replay.ts";
import { writeCarryConflictDossier, type CarryConflictDossier } from "./lastcode-carry-dossier.ts";

function git(repo: string, args: ReadonlyArray<string>, input?: string): string {
  return NodeChildProcess.execFileSync("git", args, {
    cwd: repo,
    encoding: "utf8",
    ...(input === undefined ? {} : { input }),
  }).trim();
}

function write(repo: string, path: string, contents: string): void {
  const target = NodePath.join(repo, path);
  NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
  NodeFS.writeFileSync(target, contents);
}

function commit(repo: string, subject: string, body?: string): string {
  git(repo, ["add", "--all"]);
  git(repo, ["commit", "--quiet", "-m", subject, ...(body ? ["-m", body] : [])]);
  return git(repo, ["rev-parse", "HEAD"]);
}

function commitTree(repo: string, tree: string, parent: string, message: string): string {
  return git(repo, ["commit-tree", tree, "-p", parent, "-F", "-"], message);
}

function initRepo(): { readonly repo: string; readonly cleanup: () => void } {
  const repo = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "lastcode-carry-replay-test-"));
  git(repo, ["init", "--quiet", "--initial-branch=main"]);
  git(repo, ["config", "user.name", "Carry replay test"]);
  git(repo, ["config", "user.email", "carry-replay-test@localhost"]);
  return { repo, cleanup: () => NodeFS.rmSync(repo, { recursive: true, force: true }) };
}

function prepareBootstrap(repo: string): {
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
    git(repo, ["rev-parse", `${partition}^{tree}`]),
    base,
    "historical mixed squash",
  );
  return { base, historicalSource, partition };
}

function checkout(repo: string, branch: string, commit: string): void {
  git(repo, ["checkout", "--quiet", "-B", branch, commit]);
}

function prepareCrossBaseConflicts(repo: string) {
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
    NodeFS.readFileSync(NodePath.join(repo, "shared.txt"), "utf8").replace(
      "distant carry",
      "later distant carry",
    ),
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
  return { base, compact, onto, first, second, distant, later, source, sourceRef };
}

function gitWrapper(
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

function dossierJson(summaryPath: string): CarryConflictDossier {
  return JSON.parse(
    NodeFS.readFileSync(summaryPath.replace(/\.txt$/u, ".json"), "utf8"),
  ) as CarryConflictDossier;
}

function makePartitionedSquash(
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
  write(
    repo,
    "shared.txt",
    `${NodeFS.readFileSync(NodePath.join(repo, "shared.txt"), "utf8")}badge=shown\n`,
  );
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
  const sourceRef = `refs/lastcode/carry-sources/pr-2/${head}`;
  git(repo, ["update-ref", sourceRef, head]);
  const squash = commitTree(
    repo,
    git(repo, ["rev-parse", `${head}^{tree}`]),
    base,
    [
      "add resumed action UI (#2)",
      "",
      `Carry-Source-Ref: ${sourceRef}`,
      `Carry-Source-Base: ${base}`,
      `Carry-Source-Head: ${head}`,
    ].join("\n"),
  );
  return { head, squash, sourceRef };
}

describe("carry conflict dossier", () => {
  it("preserves the replay error when dossier git ignores SIGTERM", () => {
    const { repo, cleanup } = initRepo();
    try {
      const fixture = prepareCrossBaseConflicts(repo);
      const input = {
        repo,
        worktree: repo,
        sourceBase: fixture.base,
        compactHead: fixture.compact,
        onto: fixture.onto,
      };
      const result = gitWrapper(
        repo,
        `
if [ -f "$FIXTURE_GIT_MARKER" ]; then trap '' TERM; exec sleep 30; fi
"$FIXTURE_REAL_GIT" "$@"
status=$?
case " $* " in *" rebase --interactive "*) touch "$FIXTURE_GIT_MARKER";; esac
exit "$status"`,
        `
import assert from 'node:assert/strict';
import { replayCarrySetOnto } from ${JSON.stringify(new URL("./lastcode-carry-replay.ts", import.meta.url).href)};
assert.throws(() => replayCarrySetOnto(${JSON.stringify(input)}), /could not apply/i);
`,
      );
      // The outer guard proves that an ignored SIGTERM cannot hold the eight-second failure path.
      assert.equal(result.error, undefined, result.stderr);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(
        git(repo, ["rev-parse", "REBASE_HEAD"]),
        readCarryGroupChain(repo, fixture.compact, fixture.base)[0]!.commit,
      );
    } finally {
      cleanup();
    }
  });

  it.each([false, true])(
    "keeps stopped details when forecast fails=%s and ignores merge helpers",
    (failForecast) => {
      const { repo, cleanup } = initRepo();
      try {
        const fixture = prepareCrossBaseConflicts(repo);
        const input = {
          repo,
          worktree: repo,
          sourceBase: fixture.base,
          compactHead: fixture.compact,
          onto: fixture.onto,
        };
        assert.throws(() => replayCarrySetOnto(input));
        const marker = NodePath.join(repo, ".git", "external-merge-ran");
        git(repo, ["config", "merge.fixture.driver", `touch '${marker}'; exit 1`]);
        NodeFS.writeFileSync(
          NodePath.join(repo, ".git", "info", "attributes"),
          "* merge=fixture\n",
        );
        const result = gitWrapper(
          repo,
          failForecast
            ? 'case " $* " in *" merge-tree "*) echo "fixture forecast failure" >&2; exit 128;; esac'
            : "",
          `
import { readCarryGroupChain } from ${JSON.stringify(new URL("./lastcode-carry-replay.ts", import.meta.url).href)};
import { writeCarryConflictDossier } from ${JSON.stringify(new URL("./lastcode-carry-dossier.ts", import.meta.url).href)};
writeCarryConflictDossier(${JSON.stringify(input)}, readCarryGroupChain(${JSON.stringify(repo)}, ${JSON.stringify(fixture.compact)}, ${JSON.stringify(fixture.base)}));
`,
        );
        assert.equal(result.status, 0, result.stderr);
        assert.equal(NodeFS.existsSync(marker), false);
        const summaryPath = NodePath.join(
          git(repo, ["rev-parse", "--absolute-git-dir"]),
          "lastcode-carry-conflict-dossier.txt",
        );
        const dossier = dossierJson(summaryPath);
        assert.equal(dossier.stopped.files.length, 2);
        assert.equal(
          dossier.forecast.groups.some(({ group }) => group === "upstream-bugfixes"),
          false,
        );
        assert.equal(
          dossier.warnings.some((warning) => warning.includes("forecast unavailable")),
          failForecast,
        );
        assert.equal(dossier.forecast.groups.length, failForecast ? 0 : 5);
        assert.match(
          NodeFS.readFileSync(summaryPath, "utf8"),
          new RegExp(`REBASE_HEAD: ${dossier.stopped.commit}`, "u"),
        );
      } finally {
        cleanup();
      }
    },
  );

  it.each([false, true])("attributes deletion partitions using explicit paths=%s", (explicit) => {
    const { repo, cleanup } = initRepo();
    try {
      const fixture = prepareCrossBaseConflicts(repo);
      const input = {
        repo,
        worktree: repo,
        sourceBase: fixture.base,
        compactHead: fixture.compact,
        onto: fixture.onto,
      };
      assert.throws(() => replayCarrySetOnto(input));
      const groups = readCarryGroupChain(repo, fixture.compact, fixture.base);
      const original = groups[0]!.contributions[0]!;
      const partition = {
        ...original,
        ...(explicit ? { deletedPaths: ["deleted.txt"] } : {}),
        metadata: {
          ...original.metadata,
          "Carry-Observation": [
            "Deletion partition follows the tooling introduction of deleted.txt.",
          ],
          "Carry-Supersedes": [`${fixture.first} (deleted.txt)`],
        },
      };
      const originalStop = groups.map((group, index) =>
        index === 1 ? { ...group, contributions: [partition] } : group,
      );
      const first = dossierJson(writeCarryConflictDossier(input, originalStop)!);
      assert.equal(
        first.stopped.files.find(({ path }) => path === "deleted.txt")!.ownership.candidates.length,
        0,
      );
      assert.ok(
        first.stopped.files
          .find(({ path }) => path === "shared.txt")!
          .ownership.candidates.some(({ sourceCommit }) => sourceCommit === fixture.first),
      );
      const partitionStop = groups.map((group, index) =>
        index === 0
          ? { ...group, contributions: [partition] }
          : index === 1
            ? { ...group, contributions: [original] }
            : group,
      );
      const second = dossierJson(writeCarryConflictDossier(input, partitionStop)!);
      assert.deepEqual(
        second.stopped.files.find(({ path }) => path === "shared.txt")!.ownership.candidates,
        [],
      );
      assert.deepEqual(
        second.stopped.files
          .find(({ path }) => path === "deleted.txt")!
          .ownership.candidates.map(({ sourceCommit }) => sourceCommit),
        [fixture.first],
      );
    } finally {
      cleanup();
    }
  });

  it("bounds the summary and stores upstream commits once", () => {
    const { repo, cleanup } = initRepo();
    try {
      const fixture = prepareCrossBaseConflicts(repo);
      checkout(repo, "more-upstream", fixture.onto);
      for (let index = 0; index < 8; index += 1) {
        write(
          repo,
          "shared.txt",
          NodeFS.readFileSync(NodePath.join(repo, "shared.txt"), "utf8") +
            `upstream addition ${index}\n`,
        );
        commit(repo, `upstream context ${index}`);
      }
      const onto = git(repo, ["rev-parse", "HEAD"]);
      checkout(repo, "replay", fixture.compact);
      const input = {
        repo,
        worktree: repo,
        sourceBase: fixture.base,
        compactHead: fixture.compact,
        onto,
      };
      assert.throws(() => replayCarrySetOnto(input));
      const groups = readCarryGroupChain(repo, fixture.compact, fixture.base).map((group) => ({
        ...group,
        contributions: group.contributions.map((source) => ({
          ...source,
          metadata: { ...source.metadata, "Carry-Observation": ["long note ".repeat(10_000)] },
        })),
      }));
      const summaryPath = writeCarryConflictDossier(input, groups)!;
      const summary = NodeFS.readFileSync(summaryPath, "utf8");
      const dossier = dossierJson(summaryPath);
      const shared = dossier.stopped.files.find(({ path }) => path === "shared.txt")!;
      assert.equal(shared.upstreamCommits.length, 9);
      assert.equal(dossier.upstreamCommits.length, 9);
      assert.ok(
        shared.upstreamCommits.every((sha) =>
          dossier.upstreamCommits.some(({ commit }) => commit === sha),
        ),
      );
      assert.equal(summary.split("    upstream ").length - 1, 6); // Five for shared.txt; one for deleted.txt.
      assert.match(summary, /4 more upstream commits in JSON/u);
      assert.match(summary, /\[truncated\]/u);
      assert.ok(Buffer.byteLength(summary) <= 64 * 1024);
    } finally {
      cleanup();
    }
  });

  it("labels rename stages as conflicts rather than add/add", () => {
    const { repo, cleanup } = initRepo();
    try {
      write(repo, "old.txt", "rename this content\n");
      const base = commit(repo, "old upstream");
      git(repo, ["mv", "old.txt", "carried.txt"]);
      const source = commit(repo, "carry rename", "Carry-Group: tooling");
      const compact = compileCarrySetSameBase({
        repo,
        worktree: repo,
        base,
        source,
        preparedPartition: { base, source, head: source },
      }).head;
      checkout(repo, "upstream", base);
      git(repo, ["mv", "old.txt", "upstream.txt"]);
      const onto = commit(repo, "upstream rename");
      checkout(repo, "replay", compact);
      let summaryPath: string | undefined;
      try {
        replayCarrySetOnto({ repo, worktree: repo, sourceBase: base, compactHead: compact, onto });
      } catch (error) {
        summaryPath = (error as Error & { conflictDossierPath?: string }).conflictDossierPath;
      }
      assert.ok(summaryPath);
      const dossier = dossierJson(summaryPath);
      assert.equal(dossier.stopped.files.length, 3);
      assert.ok(dossier.stopped.files.every(({ kind }) => kind === "conflict"));
    } finally {
      cleanup();
    }
  });

  it("keeps file-level owners when overlap ranking cannot read a source parent", () => {
    const { repo, cleanup } = initRepo();
    try {
      const fixture = prepareCrossBaseConflicts(repo);
      const input = {
        repo,
        worktree: repo,
        sourceBase: fixture.base,
        compactHead: fixture.compact,
        onto: fixture.onto,
      };
      assert.throws(() => replayCarrySetOnto(input));
      const groups = readCarryGroupChain(repo, fixture.compact, fixture.base).map((group, index) =>
        index === 0
          ? {
              ...group,
              contributions: [{ ...group.contributions[0]!, sourceCommit: fixture.base }],
            }
          : group,
      );
      const indexBefore = NodeFS.readFileSync(
        NodePath.join(git(repo, ["rev-parse", "--absolute-git-dir"]), "index"),
      );
      const dossierPath = writeCarryConflictDossier(input, groups);
      assert.ok(dossierPath);
      const dossier = JSON.parse(
        NodeFS.readFileSync(dossierPath.replace(/\.txt$/u, ".json"), "utf8"),
      ) as CarryConflictDossier;
      const shared = dossier.stopped.files.find(({ path }) => path === "shared.txt")!;
      assert.deepEqual(
        shared.ownership.candidates.map(({ sourceCommit }) => sourceCommit),
        [fixture.base],
      );
      assert.deepEqual(shared.ownership.candidates[0]!.observations, ["retain the first behavior"]);
      assert.equal(shared.ownership.candidates[0]!.overlapLines, null);
      assert.equal(shared.ownership.ranking, "file-only");
      assert.ok(dossier.warnings.length > 0);
      assert.deepEqual(
        dossier.forecast.groups
          .find(({ group }) => group === "tooling")!
          .files.map(({ path }) => path),
        ["later.txt", "shared.txt"],
      );
      assert.deepEqual(
        NodeFS.readFileSync(NodePath.join(git(repo, ["rev-parse", "--absolute-git-dir"]), "index")),
        indexBefore,
      );
    } finally {
      cleanup();
    }
  });

  it.each([false, true])(
    "retains cross-base recovery with dossier write failure=%s",
    (failDossier) => {
      const { repo, cleanup } = initRepo();
      try {
        const fixture = prepareCrossBaseConflicts(repo);
        const gitDirectory = git(repo, ["rev-parse", "--absolute-git-dir"]);
        const dossierPath = NodePath.join(gitDirectory, "lastcode-carry-conflict-dossier.txt");
        if (failDossier) NodeFS.mkdirSync(dossierPath);
        let failure: unknown;
        try {
          replayCarrySetOnto({
            repo,
            worktree: repo,
            sourceBase: fixture.base,
            compactHead: fixture.compact,
            onto: fixture.onto,
          });
        } catch (error) {
          failure = error;
        }
        assert.ok(failure instanceof Error);
        assert.match(failure.message, /could not apply/iu);
        const recordedPath = (failure as Error & { conflictDossierPath?: string })
          .conflictDossierPath;
        if (failDossier) {
          assert.equal(recordedPath, undefined);
        } else {
          assert.equal(recordedPath, dossierPath);
          const dossier = JSON.parse(
            NodeFS.readFileSync(dossierPath.replace(/\.txt$/u, ".json"), "utf8"),
          ) as CarryConflictDossier;
          assert.equal(dossier.stopped.group, "upstream-bugfixes");
          assert.deepEqual(
            dossier.stopped.files.map(({ path, kind }: { path: string; kind: string }) => ({
              path,
              kind,
            })),
            [
              { path: "deleted.txt", kind: "deleted upstream" },
              { path: "shared.txt", kind: "content" },
            ],
          );
          const shared = dossier.stopped.files.find(({ path }) => path === "shared.txt")!;
          assert.equal(shared.ownership.ambiguous, true);
          assert.deepEqual(
            shared.ownership.candidates.map(
              ({ sourceCommit }: { sourceCommit: string }) => sourceCommit,
            ),
            [fixture.first, fixture.second, fixture.distant],
          );
          assert.ok(shared.ownership.candidates[0]!.overlapLines! > 0);
          assert.ok(shared.ownership.candidates[1]!.overlapLines! > 0);
          assert.equal(shared.ownership.candidates[2]!.overlapLines, 0);
          assert.deepEqual(shared.ownership.candidates[0]!.observations, [
            "retain the first behavior",
          ]);
          assert.deepEqual(shared.ownership.candidates[0]!.sourceRefs, [fixture.sourceRef]);
          assert.equal(
            dossier.stopped.files.find(({ path }) => path === "deleted.txt")!.ownership.ambiguous,
            false,
          );
          assert.deepEqual(shared.upstreamCommits, [fixture.onto]);
          assert.equal(dossier.forecast.advisory, true);
          assert.deepEqual(
            dossier.forecast.groups
              .find(({ group }) => group === "tooling")!
              .files.map(({ path }) => path),
            ["later.txt", "shared.txt"],
          );
          assert.deepEqual(
            dossier.forecast.groups.find(({ group }) => group === "build-ci")!.files,
            [],
          );
          assert.ok(
            NodeFS.existsSync(NodePath.join(gitDirectory, "lastcode-carry-conflict-dossier.txt")),
          );
          const retained = [
            "index",
            "HEAD",
            "ORIG_HEAD",
            "REBASE_HEAD",
            ...NodeFS.readdirSync(NodePath.join(gitDirectory, "rebase-merge")).map(
              (name) => `rebase-merge/${name}`,
            ),
          ];
          const before = retained.map((path) =>
            NodeFS.readFileSync(NodePath.join(gitDirectory, path)),
          );
          writeCarryConflictDossier(
            {
              repo,
              worktree: repo,
              sourceBase: fixture.base,
              compactHead: fixture.compact,
              onto: fixture.onto,
            },
            readCarryGroupChain(repo, fixture.compact, fixture.base),
          );
          assert.deepEqual(
            retained.map((path) => NodeFS.readFileSync(NodePath.join(gitDirectory, path))),
            before,
          );
        }
        assert.equal(git(repo, ["rev-parse", "HEAD"]), fixture.onto);
        const groups = readCarryGroupChain(repo, fixture.compact, fixture.base);
        assert.equal(git(repo, ["rev-parse", "REBASE_HEAD"]), groups[0]?.commit);
        assert.equal(git(repo, ["rev-parse", "ORIG_HEAD"]), fixture.compact);
        assert.equal(readCarryReplayPlan(repo)?.status, "running");
        assert.equal(NodeFS.existsSync(NodePath.join(gitDirectory, "rebase-merge")), true);
        assert.deepEqual(git(repo, ["diff", "--name-only", "--diff-filter=U"]).split("\n"), [
          "deleted.txt",
          "shared.txt",
        ]);
        write(
          repo,
          "shared.txt",
          git(repo, ["show", `${groups[0]!.commit}:shared.txt`]).replace(
            "second carry",
            "resolved first group",
          ) + "\n",
        );
        git(repo, ["rm", "--quiet", "deleted.txt"]);
        git(repo, ["add", "shared.txt"]);
        assert.throws(() => git(repo, ["-c", "core.editor=true", "rebase", "--continue"]));
        assert.equal(git(repo, ["rev-parse", "REBASE_HEAD"]), groups[1]?.commit);
        if (failDossier) NodeFS.rmdirSync(dossierPath);
        const ours = git(repo, ["rev-parse", "HEAD"]);
        const later = dossierJson(
          writeCarryConflictDossier(
            {
              repo,
              worktree: repo,
              sourceBase: fixture.base,
              compactHead: fixture.compact,
              onto: fixture.onto,
            },
            groups,
          )!,
        );
        assert.equal(later.ours, ours);
        assert.notEqual(later.ours, fixture.onto);
        assert.equal(later.stopped.group, "tooling");
        assert.equal(
          later.forecast.groups.some(
            ({ group }) => group === "tooling" || group === "upstream-bugfixes",
          ),
          false,
        );
        // The earlier group's already-applied introduction is absent from the remaining delta.
        const laterOwners = later.stopped.files.find(({ path }) => path === "shared.txt")!.ownership
          .candidates;
        assert.equal(
          laterOwners.find(({ sourceCommit }) => sourceCommit === fixture.later)!.overlapLines,
          1,
        );
        assert.equal(
          laterOwners.find(({ sourceCommit }) => sourceCommit === fixture.source)!.overlapLines,
          0,
        );

        assert.deepEqual(git(repo, ["diff", "--name-only", "--diff-filter=U"]).split("\n"), [
          "later.txt",
          "shared.txt",
        ]);
      } finally {
        cleanup();
      }
    },
  );
});

describe("carry replay core", () => {
  it.each([false, true])(
    "consolidates an existing path from retained sources (unpromoted checkpoint=%s)",
    (unpromoted) => {
      const { repo, cleanup } = initRepo();
      try {
        const path = "shared.test.ts";
        const original = Array.from({ length: 20 }, (_, n) => `line ${n}\n`).join("");
        const intended = original.replace("line 6\n", "retained fixture\n");
        const observation = "Keep the fixture for the imported behavior.";
        write(repo, path, original);
        const base = commit(repo, "upstream A");
        write(repo, path, intended.replace("line 0\n", "first carry\n"));
        write(repo, "bugfix.txt", "unrelated bugfix\n");
        const originalFix = commit(
          repo,
          "import test fix",
          `Carry-Group: upstream-bugfixes\nCarry-Observation: ${observation}`,
        );
        write(repo, path, intended.replace("line 0\n", "build carry\n"));
        write(repo, "build.txt", "unrelated build fix\n");
        const partition = commit(repo, "adjust test fixtures", "Carry-Group: build-ci");
        const compact = compileCarrySetSameBase({
          repo,
          worktree: repo,
          base,
          source: partition,
          preparedPartition: { base, source: partition, head: partition },
        }).head;

        let checkpointBase = base;
        let checkpoint = compact;
        if (unpromoted) {
          checkout(repo, "upstream-b", base);
          write(repo, path, original.replace("line 19\n", "upstream B\n"));
          checkpointBase = commit(repo, "upstream B");
          checkout(repo, "compact-b", compact);
          checkpoint = replayCarrySetOnto({
            repo,
            worktree: repo,
            sourceBase: base,
            compactHead: compact,
            onto: checkpointBase,
          }).head;
        }

        checkout(repo, "repartition-pr", compact);
        write(repo, path, intended);
        write(repo, "fork.test.ts", "preserved fork suite\n");
        commit(repo, "move test coverage", "Carry-Group: incubator");
        const head = commitTree(
          repo,
          git(repo, ["rev-parse", "HEAD^{tree}"]),
          git(repo, ["rev-parse", "HEAD"]),
          `repartition test history\n\nCarry-Group: resumable-actions\nCarry-Repartition: ${path}\n`,
        );
        const ref = `refs/lastcode/carry-sources/pr-3/${head}`;
        git(repo, ["update-ref", ref, head]);
        const source = commitTree(
          repo,
          git(repo, ["rev-parse", `${head}^{tree}`]),
          compact,
          `reviewed source\n\nCarry-Source-Ref: ${ref}\nCarry-Source-Base: ${compact}\nCarry-Source-Head: ${head}\n`,
        );
        checkout(repo, "compile-repartition", source);
        const result = compileCarrySetSameBase({
          repo,
          worktree: repo,
          base: checkpointBase,
          source,
          previousCompactHead: checkpoint,
          representedSource: compact,
        });

        const groups = readCarryGroupChain(repo, result.head, checkpointBase);
        assert.deepEqual(
          groups
            .filter(({ commit }) =>
              git(repo, ["diff", "--name-only", `${commit}^`, commit, "--", path]),
            )
            .map(({ group }) => group),
          ["resumable-actions"],
        );
        for (const [group, otherPath] of [
          ["upstream-bugfixes", "bugfix.txt"],
          ["build-ci", "build.txt"],
        ]) {
          const entry = groups.find((item) => item.group === group)!;
          assert.equal(
            git(repo, ["diff", "--name-only", `${entry.commit}^`, entry.commit]),
            otherPath,
          );
          assert.equal(entry.contributions.length, 1);
        }
        assert.equal(git(repo, ["show", `${result.head}:fork.test.ts`]), "preserved fork suite");
        const declaration = groups
          .find(({ group }) => group === "resumable-actions")
          ?.contributions.at(-1);
        assert.deepEqual(declaration?.repartitionedPaths, [path]);
        if (!unpromoted) {
          assert.equal(
            git(repo, ["rev-parse", `${result.head}^{tree}`]),
            git(repo, ["rev-parse", `${source}^{tree}`]),
          );
        }
        const checkpointText = unpromoted
          ? intended.replace("line 19\n", "upstream B\n")
          : intended;
        assert.equal(NodeFS.readFileSync(NodePath.join(repo, path), "utf8"), checkpointText);

        checkout(repo, "upstream-next", checkpointBase);
        const upstreamText = NodeFS.readFileSync(NodePath.join(repo, path), "utf8");
        write(repo, path, upstreamText.replace("line 0\n", "upstream next\n"));
        const onto = commit(repo, "change line where the old carry conflicted");
        checkout(repo, "replay-repartition", result.head);
        replayCarrySetOnto({
          repo,
          worktree: repo,
          sourceBase: checkpointBase,
          compactHead: result.head,
          onto,
        });
        assert.equal(
          NodeFS.readFileSync(NodePath.join(repo, path), "utf8"),
          checkpointText.replace("line 0\n", "upstream next\n"),
        );

        if (!unpromoted) {
          checkout(repo, "later-source", result.head);
          write(repo, path, checkpointText.replace("line 14\n", "later fork edit\n"));
          const later = commit(
            repo,
            "unrelated follow-up in another group",
            "Carry-Group: legacy-sidebar",
          );
          const laterCompact = compileCarrySetSameBase({
            repo,
            worktree: repo,
            base: checkpointBase,
            source: later,
            previousCompactHead: result.head,
            partitionedTail: true,
          }).head;
          checkout(repo, "upstream-conflict", checkpointBase);
          write(repo, path, upstreamText.replace("line 6\n", "upstream fixture\n"));
          const conflict = commit(repo, "upstream fixture change");
          checkout(repo, "replay-repartition-conflict", laterCompact);
          assert.throws(() =>
            replayCarrySetOnto({
              repo,
              worktree: repo,
              sourceBase: checkpointBase,
              compactHead: laterCompact,
              onto: conflict,
            }),
          );
          const dossier = dossierJson(
            NodePath.join(repo, ".git", "lastcode-carry-conflict-dossier.txt"),
          );
          assert.equal(dossier.stopped.group, "resumable-actions");
          const candidates = dossier.stopped.files.find((file) => file.path === path)?.ownership
            .candidates;
          assert.deepEqual(
            candidates?.find((candidate) => candidate.sourceCommit === originalFix)?.observations,
            [observation],
          );
          assert.equal(
            candidates?.some((candidate) => candidate.sourceCommit === head),
            false,
          );
          assert.equal(
            candidates?.some((candidate) => candidate.sourceCommit === later),
            false,
          );
        }
      } finally {
        cleanup();
      }
    },
  );

  it("compiles large provenance without passing commit messages as process arguments", () => {
    const { repo, cleanup } = initRepo();
    try {
      write(repo, "upstream.txt", "upstream\n");
      const base = commit(repo, "upstream");
      write(repo, "feature.txt", "carried behavior\n");
      git(repo, ["add", "--all"]);
      const tree = git(repo, ["write-tree"]);
      const observation = "x".repeat(3 * 1024 * 1024);
      const source = commitTree(
        repo,
        tree,
        base,
        `large provenance\n\nCarry-Group: incubator\nCarry-Observation: ${observation}\n`,
      );
      git(repo, ["checkout", "--quiet", "--detach", source]);

      const child = gitWrapper(
        repo,
        'case " $* " in *" commit-tree "*" -F - "*) echo "stdin commit messages are disabled" >&2; exit 99;; esac',
        `
import { compileCarrySetSameBase } from ${JSON.stringify(new URL("./lastcode-carry-replay.ts", import.meta.url).href)};
console.log(JSON.stringify(compileCarrySetSameBase(${JSON.stringify({ repo, worktree: repo, base, source, preparedPartition: { base, source, head: source } })})));
`,
      );
      assert.equal(child.status, 0, child.stderr);
      const result = JSON.parse(child.stdout) as ReturnType<typeof compileCarrySetSameBase>;
      assert.equal(git(repo, ["rev-parse", `${result.head}^{tree}`]), tree);
      assert.equal(
        result.groups?.find((group) => group.group === "incubator")?.contributions[0]?.metadata[
          "Carry-Observation"
        ][0],
        observation,
      );
    } finally {
      cleanup();
    }
  });

  it.each([false, true])(
    "preserves later-group deletion with another source delta=%s",
    (anotherDelta) => {
      const { repo, cleanup } = initRepo();
      try {
        write(repo, "build.txt", "build\n");
        const base = commit(repo, "upstream");
        write(repo, "action-evidence.txt", "obsolete action evidence\n");
        const partition = commit(repo, "action evidence", "Carry-Group: resumable-actions");
        const historicalSource = commitTree(
          repo,
          git(repo, ["rev-parse", `${partition}^{tree}`]),
          base,
          "historical source",
        );
        checkout(repo, "compile-bootstrap", historicalSource);
        const compact = compileCarrySetSameBase({
          repo,
          worktree: repo,
          base,
          source: historicalSource,
          preparedPartition: {
            base,
            source: historicalSource,
            head: partition,
          },
        }).head;
        checkout(repo, "pr-source", compact);
        git(repo, ["rm", "--quiet", "action-evidence.txt"]);
        if (anotherDelta) write(repo, "build.txt", "build cleanup\n");
        const sourceHead = commit(repo, "remove obsolete fixture", "Carry-Group: build-ci");
        const sourceRef = `refs/lastcode/carry-sources/pr-3/${sourceHead}`;
        git(repo, ["update-ref", sourceRef, sourceHead]);
        const squash = commitTree(
          repo,
          git(repo, ["rev-parse", `${sourceHead}^{tree}`]),
          compact,
          [
            "remove obsolete fixture (#3)",
            "",
            `Carry-Source-Ref: ${sourceRef}`,
            `Carry-Source-Base: ${compact}`,
            `Carry-Source-Head: ${sourceHead}`,
          ].join("\n"),
        );
        checkout(repo, "compile-cleanup", squash);
        const result = compileCarrySetSameBase({
          repo,
          worktree: repo,
          base,
          source: squash,
          previousCompactHead: compact,
        });
        assert.equal(
          git(repo, ["rev-parse", `${result.head}^{tree}`]),
          git(repo, ["rev-parse", `${squash}^{tree}`]),
        );
        assert.equal(NodeFS.existsSync(NodePath.join(repo, "action-evidence.txt")), false);
        const groups = readCarryGroupChain(repo, result.head, base);
        assert.equal(groups.length, CARRY_REPLAY_GROUPS.length);
        assert.equal(
          groups.find(({ group }) => group === "build-ci")?.contributions.length,
          anotherDelta ? 1 : 0,
        );
        const deletion = groups
          .find(({ group }) => group === "resumable-actions")
          ?.contributions.find(({ sourceCommit }) => sourceCommit === sourceHead);
        assert.equal(deletion?.group, "resumable-actions");
        assert.match(deletion?.metadata["Carry-Supersedes"][0] ?? "", /action-evidence\.txt/u);
        assert.equal(
          git(repo, ["rev-parse", `${sourceHead}^{tree}`]),
          git(repo, ["rev-parse", `${squash}^{tree}`]),
        );
      } finally {
        cleanup();
      }
    },
  );

  it.each([false, true])(
    "retains later modification conflicts with carried introduction=%s",
    (carriedIntroduction) => {
      const { repo, cleanup } = initRepo();
      try {
        write(repo, carriedIntroduction ? "upstream.txt" : "shared.txt", "upstream\n");
        const base = commit(repo, "upstream");
        write(repo, "shared.txt", "action behavior\n");
        let partition = commit(repo, "action modification", "Carry-Group: resumable-actions");
        if (carriedIntroduction) {
          write(repo, "shared.txt", "incubator modification\n");
          partition = commit(repo, "later modification", "Carry-Group: incubator");
        }
        const historicalSource = commitTree(
          repo,
          git(repo, ["rev-parse", `${partition}^{tree}`]),
          base,
          "historical source",
        );
        checkout(repo, "compile-bootstrap", historicalSource);
        const compact = compileCarrySetSameBase({
          repo,
          worktree: repo,
          base,
          source: historicalSource,
          preparedPartition: { base, source: historicalSource, head: partition },
        }).head;
        checkout(repo, "pr-source", compact);
        git(repo, ["rm", "--quiet", "shared.txt"]);
        const sourceHead = commit(repo, "remove modified upstream path", "Carry-Group: build-ci");
        const sourceRef = `refs/lastcode/carry-sources/pr-3/${sourceHead}`;
        git(repo, ["update-ref", sourceRef, sourceHead]);
        const squash = commitTree(
          repo,
          git(repo, ["rev-parse", `${sourceHead}^{tree}`]),
          compact,
          [
            "remove modified upstream path (#3)",
            "",
            `Carry-Source-Ref: ${sourceRef}`,
            `Carry-Source-Base: ${compact}`,
            `Carry-Source-Head: ${sourceHead}`,
          ].join("\n"),
        );
        checkout(repo, "compile-cleanup", squash);
        assert.throws(
          () =>
            compileCarrySetSameBase({
              repo,
              worktree: repo,
              base,
              source: squash,
              previousCompactHead: compact,
            }),
          /rebase .* failed/u,
        );
        assert.equal(readCarryReplayPlan(repo)?.status, "running");
        assert.equal(
          readCarryReplayPlan(repo)?.expectedSourceTree,
          git(repo, ["rev-parse", `${squash}^{tree}`]),
        );
      } finally {
        cleanup();
      }
    },
  );

  it("retains all groups when conflict recovery empties a contribution", () => {
    const { repo, cleanup } = initRepo();
    try {
      write(repo, "x.txt", "upstream\n");
      write(repo, "unchanged.txt", "preserve upstream\n");
      const base = commit(repo, "upstream");
      write(repo, "x.txt", "incubator modification\n");
      const modification = commit(repo, "modify x", "Carry-Group: incubator");
      git(repo, ["rm", "--quiet", "x.txt"]);
      const partition = commit(repo, "delete x", "Carry-Group: build-ci");
      const historicalSource = commitTree(
        repo,
        git(repo, ["rev-parse", `${partition}^{tree}`]),
        base,
        "historical source",
      );
      checkout(repo, "compile-conflicts", historicalSource);
      assert.throws(
        () =>
          compileCarrySetSameBase({
            repo,
            worktree: repo,
            base,
            source: historicalSource,
            preparedPartition: { base, source: historicalSource, head: partition },
          }),
        /rebase .* failed/u,
      );
      const continueRebase = () =>
        git(repo, [
          "-c",
          "core.editor=true",
          "-c",
          "commit.gpgSign=false",
          "-c",
          "rerere.enabled=false",
          "rebase",
          "--continue",
        ]);
      assert.equal(git(repo, ["diff", "--name-only", "--diff-filter=U"]), "x.txt");
      git(repo, ["rm", "--quiet", "x.txt"]);
      assert.throws(continueRebase, /could not apply/u);
      assert.equal(git(repo, ["diff", "--name-only", "--diff-filter=U"]), "x.txt");
      git(repo, ["rm", "--quiet", "x.txt"]);
      continueRebase();
      const result = completeCarryReplay(repo);
      assert.equal(result.groups?.length, CARRY_REPLAY_GROUPS.length);
      assert.equal(
        git(repo, ["rev-parse", `${result.head}^{tree}`]),
        git(repo, ["rev-parse", `${historicalSource}^{tree}`]),
      );
      assert.equal(
        result.groups?.find(({ group }) => group === "incubator")?.contributions[0]?.sourceCommit,
        modification,
      );
      assert.equal(readCarryReplayPlan(repo)?.status, "complete");
    } finally {
      cleanup();
    }
  });

  it("compacts a frozen bootstrap partition plus a newer multi-group squash", () => {
    const { repo, cleanup } = initRepo();
    try {
      const bootstrap = prepareBootstrap(repo);
      const pr = makePartitionedSquash(repo, bootstrap.historicalSource, () => {
        write(repo, "post-bootstrap.txt", "included after the frozen bootstrap source\n");
      });
      checkout(repo, "compile-bootstrap", pr.squash);
      const result = compileCarrySetSameBase({
        repo,
        worktree: repo,
        base: bootstrap.base,
        source: pr.squash,
        preparedPartition: {
          base: bootstrap.base,
          source: bootstrap.historicalSource,
          head: bootstrap.partition,
        },
      });

      assert.equal(git(repo, ["branch", "--show-current"]), "compile-bootstrap");
      assert.equal(result.groups?.length, CARRY_REPLAY_GROUPS.length);
      assert.equal(
        git(repo, ["rev-parse", `${result.head}^{tree}`]),
        git(repo, ["rev-parse", `${pr.squash}^{tree}`]),
      );
      assert.equal(NodeFS.existsSync(NodePath.join(repo, "old-name.txt")), false);
      assert.equal(NodeFS.existsSync(NodePath.join(repo, "new-name.txt")), true);
      assert.equal(NodeFS.existsSync(NodePath.join(repo, "delete-me.txt")), false);
      assert.equal(
        NodeFS.readFileSync(NodePath.join(repo, "post-bootstrap.txt"), "utf8"),
        "included after the frozen bootstrap source\n",
      );
      const groups = readCarryGroupChain(repo, result.head, bootstrap.base);
      const actions = groups.find(({ group }) => group === "resumable-actions");
      const sidebar = groups.find(({ group }) => group === "legacy-sidebar");
      assert.equal(actions?.contributions.length, 2);
      assert.equal(sidebar?.contributions.length, 2);
      const originalActions = actions?.contributions[0];
      const originalSidebar = sidebar?.contributions[0];
      assert.ok(originalActions);
      assert.ok(originalSidebar);
      assert.equal(originalActions.metadata["Carry-Fix"][0], "lastcode#actions");
      assert.equal(originalActions.sourceCommit, bootstrap.partition);
      assert.deepStrictEqual(originalActions.metadata["Carry-Upstream"], [
        "https://redirect.github.com/example/upstream/pull/42",
      ]);
      assert.equal(originalActions.metadata["Carry-Supersedes"][0], "lastcode#older-actions");
      assert.equal(
        originalActions.metadata["Carry-Observation"][0],
        "recovery keeps the resolved action state",
      );
      assert.equal(originalSidebar.metadata["Carry-Fix"][0], "lastcode#sidebar");
      assert.equal(
        groups.find(({ group }) => group === "upstream-bugfixes")?.contributions.length,
        0,
      );
      const plan = readCarryReplayPlan(repo);
      assert.ok(plan);
      assert.equal(plan.status, "complete");
      assert.equal(plan.resultHead, result.head);
      assert.equal(completeCarryReplay(repo).head, result.head);
    } finally {
      cleanup();
    }
  });

  it.each([true, false])(
    "reselects only explicitly partitioned committed carry repairs (partitioned=%s)",
    (partitioned) => {
      const { repo, cleanup } = initRepo();
      try {
        const bootstrap = prepareBootstrap(repo);
        checkout(repo, "selected-repair", bootstrap.historicalSource);
        const initial = compileCarrySetSameBase({
          repo,
          worktree: repo,
          base: bootstrap.base,
          source: bootstrap.historicalSource,
          preparedPartition: {
            base: bootstrap.base,
            source: bootstrap.historicalSource,
            head: bootstrap.partition,
          },
        });
        write(repo, "committed-repair.txt", "preserve the operator's repair\n");
        const repaired = commit(
          repo,
          "repair the selected carry release",
          partitioned ? "Carry-Group: tooling\nCarry-Fix: fixture#committed-repair" : undefined,
        );
        const savedPlan = readCarryReplayPlan(repo);
        const repairedTree = git(repo, ["rev-parse", `${repaired}^{tree}`]);
        assert.throws(() => completeCarryReplay(repo), /Completed carry replay recorded/u);
        assert.deepStrictEqual(readCarryReplayPlan(repo), savedPlan);
        assert.equal(git(repo, ["rev-parse", "HEAD"]), repaired);
        if (!partitioned) {
          assert.throws(
            () => completeCarryReplay(repo, { reselect: true }),
            /missing Carry-Group/u,
          );
          assert.deepStrictEqual(readCarryReplayPlan(repo), savedPlan);
          assert.equal(git(repo, ["rev-parse", "HEAD"]), repaired);
          return;
        }
        const refreshed = completeCarryReplay(repo, { reselect: true });
        assert.equal(git(repo, ["rev-parse", `${refreshed.head}^{tree}`]), repairedTree);
        const groups = readCarryGroupChain(repo, refreshed.head, bootstrap.base);
        assert.equal(groups.length, CARRY_REPLAY_GROUPS.length);
        const repair = groups
          .find(({ group }) => group === "tooling")
          ?.contributions.find(({ sourceCommit }) => sourceCommit === repaired);
        assert.deepStrictEqual(repair?.metadata["Carry-Fix"], ["fixture#committed-repair"]);
        assert.equal(
          groups.find(({ group }) => group === "resumable-actions")?.contributions[0]?.sourceCommit,
          bootstrap.partition,
        );
        assert.equal(readCarryReplayPlan(repo)?.resultHead, refreshed.head);
        assert.equal(completeCarryReplay(repo).head, refreshed.head);
        assert.equal(git(repo, ["show", `${initial.head}:new-name.txt`]), "rename me");
      } finally {
        cleanup();
      }
    },
  );

  it("retains nested provenance when recompiling a prepared compact bootstrap", () => {
    const { repo, cleanup } = initRepo();
    try {
      const bootstrap = prepareBootstrap(repo);
      checkout(repo, "initial-compile", bootstrap.historicalSource);
      const initial = compileCarrySetSameBase({
        repo,
        worktree: repo,
        base: bootstrap.base,
        source: bootstrap.historicalSource,
        preparedPartition: {
          base: bootstrap.base,
          source: bootstrap.historicalSource,
          head: bootstrap.partition,
        },
      });
      const initialActions = readCarryGroupChain(repo, initial.head, bootstrap.base).find(
        ({ group }) => group === "resumable-actions",
      );
      assert.equal(initialActions?.contributions.length, 1);

      const pr = makePartitionedSquash(repo, initial.head, () => {
        write(repo, "second-generation.txt", "compiled bootstrap remains attributable\n");
      });
      checkout(repo, "recompile-bootstrap", pr.squash);
      const result = compileCarrySetSameBase({
        repo,
        worktree: repo,
        base: bootstrap.base,
        source: pr.squash,
        preparedPartition: {
          base: bootstrap.base,
          source: initial.head,
          head: initial.head,
        },
      });

      assert.equal(
        git(repo, ["rev-parse", `${result.head}^{tree}`]),
        git(repo, ["rev-parse", `${pr.squash}^{tree}`]),
      );
      const actions = readCarryGroupChain(repo, result.head, bootstrap.base).find(
        ({ group }) => group === "resumable-actions",
      );
      assert.equal(actions?.contributions.length, 2);
      const original = actions?.contributions.find(({ metadata }) =>
        metadata["Carry-Fix"].includes("lastcode#actions"),
      );
      assert.equal(original?.sourceCommit, bootstrap.partition);
      assert.equal(
        original?.metadata["Carry-Observation"][0],
        "recovery keeps the resolved action state",
      );
      assert.equal(original?.metadata["Carry-Supersedes"][0], "lastcode#older-actions");
      assert.equal(
        NodeFS.readFileSync(NodePath.join(repo, "second-generation.txt"), "utf8"),
        "compiled bootstrap remains attributable\n",
      );
    } finally {
      cleanup();
    }
  });

  it("keeps globally enabled rerere out of carry replay while retaining explicit conflict recovery", () => {
    const { repo, cleanup } = initRepo();
    try {
      git(repo, ["config", "rerere.enabled", "true"]);
      git(repo, ["config", "rerere.autoupdate", "true"]);
      const bootstrap = prepareBootstrap(repo);
      checkout(repo, "compile", bootstrap.historicalSource);
      const compact = compileCarrySetSameBase({
        repo,
        worktree: repo,
        base: bootstrap.base,
        source: bootstrap.historicalSource,
        preparedPartition: {
          base: bootstrap.base,
          source: bootstrap.historicalSource,
          head: bootstrap.partition,
        },
      }).head;

      checkout(repo, "upstream-adopts-actions", bootstrap.base);
      git(repo, ["read-tree", "--reset", "-u", bootstrap.historicalSource]);
      const adoptedUpstream = commit(repo, "upstream adopts the carried actions");
      checkout(repo, "replay-adopted", compact);
      const adopted = replayCarrySetOnto({
        repo,
        worktree: repo,
        sourceBase: bootstrap.base,
        compactHead: compact,
        onto: adoptedUpstream,
      });
      const adoptedActions = readCarryGroupChain(repo, adopted.head, adoptedUpstream).find(
        ({ group }) => group === "resumable-actions",
      );
      assert.equal(adoptedActions?.contributions[0]?.sourceCommit, bootstrap.partition);
      assert.equal(
        adoptedActions?.contributions[0]?.metadata["Carry-Supersedes"][0],
        "lastcode#older-actions",
      );

      checkout(repo, "upstream-b", bootstrap.base);
      write(repo, "upstream-only.txt", "from B\n");
      const upstreamB = commit(repo, "upstream B non-overlap");
      checkout(repo, "replay-b", compact);
      const replayed = replayCarrySetOnto({
        repo,
        worktree: repo,
        sourceBase: bootstrap.base,
        compactHead: compact,
        onto: upstreamB,
      });
      assert.equal(
        readCarryGroupChain(repo, replayed.head, upstreamB).length,
        CARRY_REPLAY_GROUPS.length,
      );
      assert.equal(
        NodeFS.readFileSync(NodePath.join(repo, "upstream-only.txt"), "utf8"),
        "from B\n",
      );
      assert.match(
        readCarryGroupChain(repo, replayed.head, upstreamB).find(
          ({ group }) => group === "resumable-actions",
        )?.contributions[0]?.metadata["Carry-Observation"][0] ?? "",
        /resolved action state/u,
      );

      checkout(repo, "upstream-conflict", bootstrap.base);
      write(
        repo,
        "shared.txt",
        NodeFS.readFileSync(NodePath.join(repo, "shared.txt"), "utf8").replace(
          /^actions=.*$/mu,
          "actions=upstream",
        ),
      );
      const conflictingUpstream = commit(repo, "upstream conflicts with actions");
      checkout(repo, "replay-conflict", compact);
      assert.throws(() =>
        replayCarrySetOnto({
          repo,
          worktree: repo,
          sourceBase: bootstrap.base,
          compactHead: compact,
          onto: conflictingUpstream,
        }),
      );
      assert.equal(readCarryReplayPlan(repo)?.phase, "replay");
      assert.equal(readCarryReplayPlan(repo)?.status, "running");
      const gitDirectory = git(repo, ["rev-parse", "--absolute-git-dir"]);
      assert.equal(NodeFS.existsSync(NodePath.join(gitDirectory, "rebase-merge")), true);
      assert.equal(NodeFS.existsSync(NodePath.join(gitDirectory, "MERGE_RR")), false);
      assert.equal(NodeFS.existsSync(NodePath.join(gitDirectory, "MERGE_RR.lock")), false);
      assert.throws(() => completeCarryReplay(repo), /unresolved rebase state/u);
      write(
        repo,
        "shared.txt",
        NodeFS.readFileSync(NodePath.join(repo, "shared.txt"), "utf8").replace(
          /^actions=.*$/mu,
          "actions=resumable",
        ),
      );
      git(repo, ["add", "shared.txt"]);
      git(repo, ["-c", "core.editor=true", "rebase", "--continue"]);
      const recovered = completeCarryReplay(repo);
      assert.equal(readCarryGroupChain(repo, recovered.head, conflictingUpstream).length, 6);
      assert.match(
        readCarryGroupChain(repo, recovered.head, conflictingUpstream).find(
          ({ group }) => group === "resumable-actions",
        )?.contributions[0]?.metadata["Carry-Observation"][0] ?? "",
        /resolved action state/u,
      );
    } finally {
      cleanup();
    }
  });

  it("verifies an A-based squash before folding it into an unpromoted B compact chain", () => {
    const { repo, cleanup } = initRepo();
    try {
      const bootstrap = prepareBootstrap(repo);
      checkout(repo, "compile-a", bootstrap.historicalSource);
      const compactA = compileCarrySetSameBase({
        repo,
        worktree: repo,
        base: bootstrap.base,
        source: bootstrap.historicalSource,
        preparedPartition: {
          base: bootstrap.base,
          source: bootstrap.historicalSource,
          head: bootstrap.partition,
        },
      }).head;

      checkout(repo, "upstream-b", bootstrap.base);
      write(repo, "upstream-only.txt", "preserve B\n");
      const upstreamB = commit(repo, "upstream B");
      checkout(repo, "compact-b", compactA);
      const compactB = replayCarrySetOnto({
        repo,
        worktree: repo,
        sourceBase: bootstrap.base,
        compactHead: compactA,
        onto: upstreamB,
      }).head;

      const pr = makePartitionedSquash(repo, compactA, () => {
        write(repo, "action-next.txt", "new action behavior\n");
      });
      checkout(repo, "compile-b-revision", pr.squash);
      const revision = compileCarrySetSameBase({
        repo,
        worktree: repo,
        base: upstreamB,
        source: pr.squash,
        previousCompactHead: compactB,
        representedSource: compactA,
      });
      assert.equal(
        readCarryGroupChain(repo, revision.head, upstreamB).length,
        CARRY_REPLAY_GROUPS.length,
      );
      assert.equal(
        NodeFS.readFileSync(NodePath.join(repo, "upstream-only.txt"), "utf8"),
        "preserve B\n",
      );
      assert.equal(
        NodeFS.readFileSync(NodePath.join(repo, "action-next.txt"), "utf8"),
        "new action behavior\n",
      );
      const groups = readCarryGroupChain(repo, revision.head, upstreamB);
      assert.equal(
        groups.find(({ group }) => group === "resumable-actions")?.contributions.length,
        2,
      );
      assert.equal(groups.find(({ group }) => group === "legacy-sidebar")?.contributions.length, 2);
    } finally {
      cleanup();
    }
  });

  it("accepts an exact carry squash after its base advances", () => {
    const { repo, cleanup } = initRepo();
    try {
      const bootstrap = prepareBootstrap(repo);
      checkout(repo, "compile-a", bootstrap.historicalSource);
      const compact = compileCarrySetSameBase({
        repo,
        worktree: repo,
        base: bootstrap.base,
        source: bootstrap.historicalSource,
        preparedPartition: {
          base: bootstrap.base,
          source: bootstrap.historicalSource,
          head: bootstrap.partition,
        },
      }).head;

      checkout(repo, "reviewed-source", compact);
      write(repo, "reviewed-source.txt", "reviewed carry delta\n");
      const sourceHead = commit(
        repo,
        "retain reviewed carry delta",
        "Carry-Group: tooling\nCarry-Observation: source metadata remains tied to the reviewed commit",
      );
      const sourceRef = `refs/lastcode/carry-sources/pr-3/${sourceHead}`;
      git(repo, ["update-ref", sourceRef, sourceHead]);

      checkout(repo, "advanced-base", compact);
      write(repo, "advanced-base.txt", "main advanced after final check\n");
      const advancedParent = commit(repo, "advance main after final check");
      const mergedTree = git(repo, [
        "merge-tree",
        "--write-tree",
        "--no-messages",
        `--merge-base=${compact}`,
        advancedParent,
        sourceHead,
      ]);
      const squashMessage = [
        "retain reviewed carry delta (#3)",
        "",
        `Carry-Source-Ref: ${sourceRef}`,
        `Carry-Source-Base: ${compact}`,
        `Carry-Source-Head: ${sourceHead}`,
      ].join("\n");
      const squash = commitTree(repo, mergedTree, advancedParent, squashMessage);

      const expanded = expandCarrySource({
        repo,
        base: bootstrap.base,
        source: squash,
        preparedPartition: {
          base: bootstrap.base,
          source: compact,
          head: compact,
        },
        representedSource: advancedParent,
      });
      assert.equal(expanded.contributions.tooling.length, 1);
      assert.equal(expanded.contributions.tooling[0]?.sourceCommit, sourceHead);
      assert.equal(
        expanded.contributions.tooling[0]?.metadata["Carry-Observation"][0],
        "source metadata remains tied to the reviewed commit",
      );

      checkout(repo, "changed-squash", advancedParent);
      write(repo, "unexpected-change.txt", "semantic change outside reviewed source\n");
      git(repo, ["add", "unexpected-change.txt"]);
      const changedSquash = commitTree(
        repo,
        git(repo, ["write-tree"]),
        advancedParent,
        squashMessage,
      );
      assert.throws(
        () =>
          expandCarrySource({
            repo,
            base: bootstrap.base,
            source: changedSquash,
            preparedPartition: {
              base: bootstrap.base,
              source: compact,
              head: compact,
            },
            representedSource: advancedParent,
          }),
        /does not equal squash tree/u,
      );
    } finally {
      cleanup();
    }
  });

  it("rejects a partition whose recorded base is not the squash parent", () => {
    const { repo, cleanup } = initRepo();
    try {
      const bootstrap = prepareBootstrap(repo);
      checkout(repo, "compile-a", bootstrap.historicalSource);
      const compact = compileCarrySetSameBase({
        repo,
        worktree: repo,
        base: bootstrap.base,
        source: bootstrap.historicalSource,
        preparedPartition: {
          base: bootstrap.base,
          source: bootstrap.historicalSource,
          head: bootstrap.partition,
        },
      }).head;
      const alternateBase = commitTree(
        repo,
        git(repo, ["rev-parse", `${compact}^{tree}`]),
        compact,
        "alternate merge base with the same tree",
      );
      checkout(repo, "wrong-base-source", alternateBase);
      write(repo, "wrong-base.txt", "partition delta\n");
      const sourceHead = commit(repo, "partition delta", "Carry-Group: tooling");
      const sourceRef = `refs/lastcode/carry-sources/pr-3/${sourceHead}`;
      git(repo, ["update-ref", sourceRef, sourceHead]);
      const squash = commitTree(
        repo,
        git(repo, ["rev-parse", `${sourceHead}^{tree}`]),
        compact,
        [
          "wrong-base squash (#3)",
          "",
          `Carry-Source-Ref: ${sourceRef}`,
          `Carry-Source-Base: ${alternateBase}`,
          `Carry-Source-Head: ${sourceHead}`,
        ].join("\n"),
      );
      assert.throws(
        () =>
          expandCarrySource({
            repo,
            base: bootstrap.base,
            source: squash,
            previousCompactHead: compact,
          }),
        /does not equal squash parent/u,
      );
    } finally {
      cleanup();
    }
  });

  it.each(["upstream-bugfixes", "incubator"] as const)(
    "checks carry retirement ownership for %s",
    (group) => {
      const { repo, cleanup } = initRepo();
      try {
        write(repo, "adopted.txt", "upstream already includes the fix\n");
        const base = commit(repo, "upstream");
        const adopted = commitTree(
          repo,
          git(repo, ["rev-parse", "HEAD^{tree}"]),
          base,
          "adopted fix\n\nCarry-Group: upstream-bugfixes",
        );
        checkout(repo, "original-source", adopted);
        write(repo, "retained.txt", "still a fork change\n");
        const retained = commit(repo, "retained fix", "Carry-Group: upstream-bugfixes");
        const previousCompactHead = compileCarrySetSameBase({
          repo,
          worktree: repo,
          base,
          source: retained,
          preparedPartition: { base, source: retained, head: retained },
        }).head;
        const tree = git(repo, ["rev-parse", "HEAD^{tree}"]);
        const retirement = commitTree(
          repo,
          tree,
          previousCompactHead,
          `retire adopted fix\n\nCarry-Group: ${group}\nCarry-Retires: ${adopted}`,
        );
        const ref = `refs/lastcode/carry-sources/pr-1/${retirement}`;
        git(repo, ["update-ref", ref, retirement]);
        const source = commitTree(
          repo,
          tree,
          previousCompactHead,
          [
            "retire adopted fix (#1)",
            "",
            `Carry-Source-Ref: ${ref}`,
            `Carry-Source-Base: ${previousCompactHead}`,
            `Carry-Source-Head: ${retirement}`,
          ].join("\n"),
        );
        checkout(repo, "compile-retirement", source);
        const compile = () =>
          compileCarrySetSameBase({ repo, worktree: repo, base, source, previousCompactHead });
        if (group === "incubator") {
          assert.throws(compile, /Carry-Retires.*not recorded in incubator/u);
          return;
        }
        const result = compile();
        assert.equal(git(repo, ["rev-parse", `${result.head}^{tree}`]), tree);
        assert.deepEqual(
          result.groups?.flatMap(({ contributions }) =>
            contributions.map(({ sourceCommit }) => sourceCommit),
          ),
          [retained],
        );
      } finally {
        cleanup();
      }
    },
  );

  it("historical rollback starts from the latest compact result and appends the current tail", () => {
    const { repo, cleanup } = initRepo();
    try {
      const bootstrap = prepareBootstrap(repo);
      checkout(repo, "compile-a", bootstrap.historicalSource);
      const compactA = compileCarrySetSameBase({
        repo,
        worktree: repo,
        base: bootstrap.base,
        source: bootstrap.historicalSource,
        preparedPartition: {
          base: bootstrap.base,
          source: bootstrap.historicalSource,
          head: bootstrap.partition,
        },
      }).head;
      checkout(repo, "upstream-b", bootstrap.base);
      write(repo, "resolved-on-b.txt", "semantic repair B\n");
      const upstreamB = commit(repo, "upstream B with resolution context");
      checkout(repo, "compact-b", compactA);
      const compactB = replayCarrySetOnto({
        repo,
        worktree: repo,
        sourceBase: bootstrap.base,
        compactHead: compactA,
        onto: upstreamB,
      }).head;

      const pr = makePartitionedSquash(repo, compactA, () => {
        write(repo, "after-compact.txt", "new PR while compact B is unpromoted\n");
      });
      const currentSource = pr.squash;
      checkout(repo, "upstream-c", upstreamB);
      write(repo, "upstream-c.txt", "from C\n");
      const upstreamC = commit(repo, "upstream C");
      checkout(repo, "historical-fallback", currentSource);
      const result = replayUngroupedOnto({
        repo,
        worktree: repo,
        sourceBase: upstreamB,
        currentSource,
        onto: upstreamC,
        representedCompactHead: compactB,
        representedSource: compactA,
      });
      assert.equal(result.phase, "historical");
      assert.equal(
        NodeFS.readFileSync(NodePath.join(repo, "resolved-on-b.txt"), "utf8"),
        "semantic repair B\n",
      );
      assert.equal(
        NodeFS.readFileSync(NodePath.join(repo, "after-compact.txt"), "utf8"),
        "new PR while compact B is unpromoted\n",
      );
      assert.equal(NodeFS.readFileSync(NodePath.join(repo, "upstream-c.txt"), "utf8"), "from C\n");
      assert.equal(readCarryReplayPlan(repo)?.source, currentSource);
    } finally {
      cleanup();
    }
  });
});
