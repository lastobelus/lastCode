// oxlint-disable effecttsgo/node-builtin-import -- Disposable Git fixtures exercise host-side locking.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { githubCiRunTitle } from "./lastcode-github-ci.ts";
import { assertSupportedNodeVersion } from "./lastcode-local-ci.ts";

import {
  acquireMainWriteLock,
  githubRepositoryFromRemoteUrl,
  MAIN_WRITE_CANDIDATE_REF,
  MAIN_WRITE_LOCK_REF,
} from "./lastcode-main-write-lock.ts";

const directories: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0))
    NodeFS.rmSync(directory, { recursive: true, force: true });
});

function fixture() {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "lastcode-main-lock-"));
  directories.push(root);
  const git = (cwd: string, args: ReadonlyArray<string>) =>
    NodeChildProcess.execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  const remote = NodePath.join(root, "remote.git");
  const first = NodePath.join(root, "first");
  const second = NodePath.join(root, "second");
  git(root, ["init", "--bare", remote]);
  git(root, ["init", first]);
  git(first, [
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "--allow-empty",
    "-m",
    "source",
  ]);
  const source = git(first, ["rev-parse", "HEAD"]);
  git(first, ["remote", "add", "origin", remote]);
  git(first, ["push", "origin", "HEAD:refs/heads/lastcode/main"]);
  git(root, ["clone", "--branch", "lastcode/main", remote, second]);
  return {
    root,
    remote,
    first,
    second,
    source,
    git,
    owner: () => git(root, ["--git-dir", remote, "show-ref", "--hash", MAIN_WRITE_LOCK_REF]),
  };
}

function fakeGh(f: ReturnType<typeof fixture>, script: string) {
  const bin = NodePath.join(f.root, "bin");
  NodeFS.mkdirSync(bin);
  NodeFS.writeFileSync(NodePath.join(bin, "gh"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  vi.stubEnv("PATH", `${bin}${NodePath.delimiter}${process.env.PATH ?? ""}`);
}

function mergeArgs(head: string) {
  return ["pr", "merge", "1", "--repo", "example/repository", "--match-head-commit", head];
}

function fixtureNodeExecutable(): string {
  // Vite+ may host tests on a newer Node than the runtime required by the merge CLI.
  const candidates = [
    process.execPath,
    ...(process.env.PATH?.split(NodePath.delimiter).map((directory) =>
      NodePath.join(directory, "node"),
    ) ?? []),
  ];
  for (const node of new Set(candidates)) {
    if (!NodeFS.existsSync(node)) continue;
    const version = NodeChildProcess.spawnSync(node, ["-p", "process.versions.node"], {
      encoding: "utf8",
    });
    if (version.status !== 0) continue;
    try {
      assertSupportedNodeVersion(version.stdout.trim());
      return node;
    } catch {
      // Ignore an unrelated runtime on PATH.
    }
  }
  throw new Error("Merge lifecycle fixture requires the supported project Node on PATH.");
}

describe("main write lock", () => {
  it.each(["merge", "confirmation"])(
    "reports primary and retained-lock failures after %s fails",
    (phase) => {
      const f = fixture();
      f.git(f.first, ["checkout", "-b", "feature"]);
      const node = fixtureNodeExecutable();
      const log = NodePath.join(f.root, "gh-commands");
      const statusLog = NodePath.join(f.root, "guard-statuses");
      const pr = {
        number: 1,
        body: "Fixture",
        url: "https://github.com/example/repository/pull/1",
        state: "OPEN",
        isDraft: false,
        headRefOid: f.source,
        baseRefOid: f.source,
        baseRefName: "lastcode/main",
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
      };
      fakeGh(
        f,
        `exec "${node}" --input-type=commonjs - "$@" <<'JS'
const fs = require('node:fs');
const args = process.argv.slice(2);
const pr = ${JSON.stringify(pr)};
const log = ${JSON.stringify(log)};
const endpoint = args.find(arg => arg.startsWith('repos/'));
let result;
if (endpoint?.includes('/statuses/')) {
  const state = args.find(arg => arg.startsWith('state='));
  fs.appendFileSync(${JSON.stringify(statusLog)}, state + '\\n');
  if (state === 'state=failure') {
    process.stderr.write('fixture status failure\\n');
    process.exit(3);
  }
  result = {};
} else if (args[0] === 'pr' && args[1] === 'merge') {
  fs.appendFileSync(log, 'merge\\n');
  if ('${phase}' === 'merge') {
    process.stderr.write('fixture merge failure\\n');
    process.exit(7);
  }
} else if (args[0] === 'pr' && args[1] === 'view') {
  if (fs.existsSync(log)) {
    fs.appendFileSync(log, 'confirmation\\n');
    process.stderr.write('fixture confirmation failure\\n');
    process.exit(9);
  }
  result = pr;
} else if (args[0] === 'api' && args[1] === 'graphql') {
  result = [{data: {repository: {pullRequest: {reviewThreads: {nodes: [], pageInfo: {hasNextPage: false}}}}}}];
} else if (endpoint?.endsWith('/pulls/1/reviews?per_page=100')) {
  result = [[{id: 1, user: {login: 'chatgpt-codex-connector[bot]'}, state: 'APPROVED', commit_id: pr.headRefOid, submitted_at: '2026-10-01T00:00:00Z'}]];
} else if (endpoint?.endsWith('/comments?per_page=100')) result = [[]];
else if (args[0] === 'api' && args[1].includes('/rules/branches/')) {
  result = [{type: 'required_status_checks', parameters: {required_status_checks: [{context: 'CI Gate'}]}}];
} else if (args[0] === 'api' && args[1].includes('/runs?')) {
  result = {workflow_runs: [{id: 1, display_title: ${JSON.stringify(githubCiRunTitle({ pullRequestNumber: 1, headSha: f.source, baseSha: f.source, mergeSha: f.source }))}, event: 'pull_request', head_sha: pr.headRefOid, status: 'completed', conclusion: 'success'}]};
} else if (args[0] === 'api' && args[1].includes('/jobs?')) {
  result = {jobs: [{name: 'CI Gate', status: 'completed', conclusion: 'success'}]};
} else if (args[0] === 'api' && args[1].endsWith('/actions/workflows/ci.yml')) result = {state: 'active'};
else throw new Error('Unexpected gh command: ' + args.join(' '));
if (result !== undefined) process.stdout.write(JSON.stringify(result));
JS`,
      );
      const result = NodeChildProcess.spawnSync(
        node,
        [NodePath.join(import.meta.dirname, "lastcode-merge.ts")],
        {
          cwd: f.first,
          encoding: "utf8",
          env: { ...process.env, LASTCODE_GITHUB_REPOSITORY: "example/repository" },
        },
      );
      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain(`fixture ${phase} failure`);
      expect(result.stderr).toContain("Retained main write lock");
      const owner = f.owner();
      expect(result.stderr).toContain(`owner ${owner}`);
      expect(f.git(f.first, ["rev-parse", `${owner}^`])).toBe(f.source);
      expect(f.git(f.root, ["--git-dir", f.remote, "rev-parse", "refs/heads/lastcode/main"])).toBe(
        f.source,
      );
      expect(NodeFS.readFileSync(log, "utf8")).toBe(
        phase === "merge" ? "merge\n" : "merge\nconfirmation\n",
      );
      expect(result.stdout).not.toContain("Merge complete");
      // A merge that may not have landed must not leave the head approved for an unguarded merge.
      expect(NodeFS.readFileSync(statusLog, "utf8")).toBe("state=success\nstate=failure\n");
      expect(result.stderr).toContain("set it to failure by hand");
      if (phase === "confirmation") expect(result.stderr).toContain("exit code 9");
    },
  );

  it("acquires the lock without resending already published source objects", () => {
    const f = fixture();
    NodeFS.writeFileSync(NodePath.join(f.first, "source.txt"), "already published source\n");
    f.git(f.first, ["add", "source.txt"]);
    f.git(f.first, [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-m",
      "publish source content",
    ]);
    const source = f.git(f.first, ["rev-parse", "HEAD"]);
    f.git(f.first, ["push", "origin", "HEAD:refs/heads/lastcode/main"]);
    const lock = acquireMainWriteLock(f.first, "origin", source, "merge");
    const owner = f.owner();
    const transmittedObjects = f.git(f.first, ["rev-list", "--objects", owner, `^${source}`]);
    expect(transmittedObjects).toBe(owner);
    lock.release();
  });

  it("releases after a confirmed successful main push", () => {
    const f = fixture();
    const lock = acquireMainWriteLock(f.first, "origin", f.source, "checkpoint");
    lock.push([
      "push",
      "--no-verify",
      `--force-with-lease=refs/heads/lastcode/main:${f.source}`,
      "origin",
      `${f.source}:refs/heads/lastcode/main`,
    ]);
    lock.release();
    const next = acquireMainWriteLock(f.second, "origin", f.source, "merge");
    next.release();
  });

  it("retains ownership after an ambiguous PR merge failure", () => {
    const f = fixture();
    const bin = NodePath.join(f.root, "bin");
    NodeFS.mkdirSync(bin);
    NodeFS.writeFileSync(NodePath.join(bin, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    vi.stubEnv("PATH", `${bin}${NodePath.delimiter}${process.env.PATH ?? ""}`);
    const lock = acquireMainWriteLock(f.first, "origin", f.source, "merge");
    const owner = f.owner();
    expect(() => lock.merge(["pr", "merge", "1"])).toThrow("PR merge outcome is uncertain");
    expect(() => lock.release()).toThrow("Retained main write lock");
    expect(f.owner()).toBe(owner);
  });

  it.each(["OPEN", "MERGED"])(
    "requires terminal merge confirmation before releasing (%s)",
    (state) => {
      const f = fixture();
      const bin = NodePath.join(f.root, "bin");
      NodeFS.mkdirSync(bin);
      NodeFS.writeFileSync(
        NodePath.join(bin, "gh"),
        `#!/bin/sh\nif [ "$2" = view ]; then echo '{"state":"${state}","headRefOid":"${f.source}"}'; fi\nexit 0\n`,
        { mode: 0o755 },
      );
      vi.stubEnv("PATH", `${bin}${NodePath.delimiter}${process.env.PATH ?? ""}`);
      const lock = acquireMainWriteLock(f.first, "origin", f.source, "merge");
      const args = [
        "pr",
        "merge",
        "1",
        "--repo",
        "example/repository",
        "--match-head-commit",
        f.source,
      ];
      if (state === "MERGED") {
        lock.merge(args);
        lock.release();
        acquireMainWriteLock(f.second, "origin", f.source, "checkpoint").release();
      } else {
        const owner = f.owner();
        expect(() => lock.merge(args)).toThrow("has not completed");
        expect(() => lock.release()).toThrow("Retained main write lock");
        expect(f.owner()).toBe(owner);
      }
    },
  );

  it("excludes another checkout and allows it after release", () => {
    const f = fixture();
    const first = acquireMainWriteLock(f.first, "origin", f.source, "checkpoint");
    const owner = f.owner();
    expect(() => acquireMainWriteLock(f.second, "origin", f.source, "merge")).toThrow(
      "Could not acquire",
    );
    expect(f.owner()).toBe(owner);
    first.release();
    const second = acquireMainWriteLock(f.second, "origin", f.source, "merge");
    expect(f.owner()).not.toBe(owner);
    second.release();
  });

  it("cannot release a replacement owner's lock", () => {
    const f = fixture();
    const first = acquireMainWriteLock(f.first, "origin", f.source, "checkpoint");
    f.git(f.root, ["--git-dir", f.remote, "update-ref", MAIN_WRITE_LOCK_REF, f.source]);
    expect(() => first.release()).toThrow("Could not release");
    expect(f.owner()).toBe(f.source);
  });

  it("preserves a concurrent main update through the source lease and releases after rejection", () => {
    const f = fixture();
    const first = acquireMainWriteLock(f.first, "origin", f.source, "checkpoint");
    f.git(f.second, [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "--allow-empty",
      "-m",
      "merged work",
    ]);
    const merged = f.git(f.second, ["rev-parse", "HEAD"]);
    f.git(f.second, ["push", "origin", "HEAD:refs/heads/lastcode/main"]);
    expect(() =>
      first.push([
        "push",
        "--no-verify",
        `--force-with-lease=refs/heads/lastcode/main:${f.source}`,
        "origin",
        `${f.source}:refs/heads/lastcode/main`,
      ]),
    ).toThrow("Checkpoint push failed");
    expect(f.git(f.root, ["--git-dir", f.remote, "rev-parse", "refs/heads/lastcode/main"])).toBe(
      merged,
    );
    first.release();
  });

  it("retains ownership when a push transport fails ambiguously", () => {
    const f = fixture();
    const first = acquireMainWriteLock(f.first, "origin", f.source, "checkpoint");
    const owner = f.owner();
    expect(() =>
      first.push([
        "push",
        "--no-verify",
        NodePath.join(f.root, "missing.git"),
        `${f.source}:refs/heads/lastcode/main`,
      ]),
    ).toThrow("Checkpoint push failed");
    expect(() => first.release()).toThrow("Retained main write lock");
    expect(f.owner()).toBe(owner);
    expect(() => first.push(["push", "origin", `${f.source}:refs/heads/lastcode/main`])).toThrow(
      "Main write lock is not available",
    );
    expect(() => acquireMainWriteLock(f.second, "origin", f.source, "merge")).toThrow(
      "Could not acquire",
    );
  });

  it.each(["rejected", "unreported", "signaled"] as const)(
    "releases only proven local hook rejection: %s",
    (outcome) => {
      const f = fixture();
      const lock = acquireMainWriteLock(f.first, "origin", f.source, "checkpoint");
      const owner = f.owner();
      f.git(f.first, [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "--allow-empty",
        "-m",
        "candidate",
      ]);
      const candidate = f.git(f.first, ["rev-parse", "HEAD"]);
      const bin = NodePath.join(f.root, "bin");
      NodeFS.mkdirSync(bin);
      NodeFS.writeFileSync(
        NodePath.join(bin, "vp"),
        "#!/bin/sh\necho fixture local validation rejected >&2\nexit 1\n",
        { mode: 0o755 },
      );
      const realGit = NodeChildProcess.execFileSync("which", ["git"], { encoding: "utf8" }).trim();
      vi.stubEnv("FIXTURE_REAL_GIT", realGit);
      vi.stubEnv("PATH", `${bin}${NodePath.delimiter}${process.env.PATH ?? ""}`);
      const hooks = NodePath.join(f.first, ".git", "hooks");
      f.git(f.first, ["config", "core.hooksPath", hooks]);
      NodeFS.copyFileSync(
        NodePath.join(import.meta.dirname, "..", ".vite-hooks", "pre-push"),
        NodePath.join(hooks, "lastcode-pre-push"),
      );
      // The installed Vite+ wrapper invokes the hook with errexit enabled.
      NodeFS.writeFileSync(
        NodePath.join(hooks, "pre-push"),
        '#!/bin/sh\nexec /bin/sh -e "$(dirname "$0")/lastcode-pre-push" "$@"\n',
        { mode: 0o755 },
      );
      if (outcome === "unreported") {
        NodeFS.writeFileSync(NodePath.join(hooks, "pre-push"), "#!/bin/sh\nexit 1\n", {
          mode: 0o755,
        });
      } else if (outcome === "signaled") {
        NodeFS.writeFileSync(
          NodePath.join(bin, "git"),
          '#!/bin/sh\nif [ "$1" = push ]; then printf "rejected\\n" > "$LASTCODE_MAIN_WRITE_HOOK_RECEIPT"; kill -TERM $$; fi\nexec "$FIXTURE_REAL_GIT" "$@"\n',
          { mode: 0o755 },
        );
      }
      expect(() => lock.push(["push", "origin", `${candidate}:refs/heads/lastcode/main`])).toThrow(
        "Checkpoint push failed",
      );
      expect(f.git(f.root, ["--git-dir", f.remote, "rev-parse", "refs/heads/lastcode/main"])).toBe(
        f.source,
      );
      expect(
        NodeFS.readdirSync(NodePath.join(f.first, ".git")).filter((name) =>
          name.startsWith("lastcode-main-write-hook-"),
        ),
      ).toEqual([]);
      if (outcome === "rejected") {
        lock.release();
        acquireMainWriteLock(f.second, "origin", f.source, "merge").release();
      } else {
        expect(() => lock.release()).toThrow("Retained main write lock");
        expect(f.owner()).toBe(owner);
      }
    },
  );
  it.each([
    ["malformed JSON", "echo invalid", "Unexpected token"],
    ["missing head", `echo '{"state":"MERGED"}'`, "has not completed"],
    ["wrong head", `echo '{"state":"MERGED","headRefOid":"wrong"}'`, "has not completed"],
    [
      "failed confirmation",
      "echo fixture confirmation diagnostic >&2; exit 9",
      /Cannot confirm[^]*exit code 9[^]*fixture confirmation diagnostic/u,
    ],
    ["signalled confirmation", "kill -TERM $$", /Cannot confirm[^]*SIGTERM/u],
  ])("retains exact ownership after %s", (_name, script, error) => {
    const f = fixture();
    fakeGh(f, `if [ "$2" = view ]; then ${script}; fi`);
    const lock = acquireMainWriteLock(f.first, "origin", f.source, "merge");
    const owner = f.owner();
    expect(() => lock.merge(mergeArgs(f.source))).toThrow(error);
    expect(() => lock.release()).toThrow("Retained main write lock");
    expect(() => lock.merge(mergeArgs(f.source))).toThrow("not available");
    expect(f.owner()).toBe(owner);
  });

  it("executes merge before rejecting unusable confirmation metadata", () => {
    const f = fixture();
    const log = NodePath.join(f.root, "commands");
    fakeGh(f, `echo "$*" >> "${log}"`);
    const lock = acquireMainWriteLock(f.first, "origin", f.source, "merge");
    expect(() => lock.merge(["pr", "merge"])).toThrow("Cannot confirm");
    expect(NodeFS.readFileSync(log, "utf8")).toBe("pr merge\n");
    expect(() => lock.release()).toThrow("Retained main write lock");
  });

  it("keeps the existing missing-option interpretation and exact confirmation arguments", () => {
    const f = fixture();
    const log = NodePath.join(f.root, "commands");
    fakeGh(
      f,
      `echo "$*" >> "${log}"\nif [ "$2" = view ]; then echo '{"state":"MERGED","headRefOid":"pr"}'; fi`,
    );
    const lock = acquireMainWriteLock(f.first, "origin", f.source, "merge");
    lock.merge(["pr", "merge", "1"]);
    expect(NodeFS.readFileSync(log, "utf8")).toBe(
      "pr merge 1\npr view 1 --repo pr --json state,headRefOid\n",
    );
    lock.release();
    lock.release();
    expect(() => lock.merge(mergeArgs(f.source))).toThrow("not available");
  });

  it.each(["exit 127", "kill -TERM $$"])(
    "retains ownership after merge child failure: %s",
    (script) => {
      const f = fixture();
      fakeGh(f, script);
      const lock = acquireMainWriteLock(f.first, "origin", f.source, "merge");
      const owner = f.owner();
      expect(() => lock.merge(mergeArgs(f.source))).toThrow("outcome is uncertain");
      expect(() => lock.release()).toThrow("Retained main write lock");
      expect(f.owner()).toBe(owner);
    },
  );

  it.each([
    ["only rejected", "!\tHEAD:refs/heads/lastcode/main\t[rejected]", 1, true],
    ["remote rejected", "!\tHEAD:refs/heads/lastcode/main\t[remote rejected]", 1, true],
    ["other rejected ref", "!\tHEAD:refs/heads/other\t[rejected]", 1, true],
    [
      "unchanged and rejected",
      "=\tHEAD:refs/heads/other\t[up to date]\n!\tHEAD:refs/heads/lastcode/main\t[rejected]",
      1,
      true,
    ],
    [
      "updated and rejected",
      "*\tHEAD:refs/heads/other\t[new branch]\n!\tHEAD:refs/heads/lastcode/main\t[rejected]",
      1,
      false,
    ],
    ["no report", "", 1, false],
    ["transport status with rejection", "!\tHEAD:refs/heads/lastcode/main\t[rejected]", 2, false],
  ] as const)("requires definitive rejected-only evidence: %s", (_name, stdout, status, safe) => {
    const f = fixture();
    const lock = acquireMainWriteLock(f.first, "origin", f.source, "checkpoint");
    const owner = f.owner();
    const bin = NodePath.join(f.root, "bin");
    NodeFS.mkdirSync(bin);
    NodeFS.writeFileSync(
      NodePath.join(bin, "git"),
      `#!/bin/sh\nprintf '%s\\n' '${stdout}'\nexit ${status}\n`,
      { mode: 0o755 },
    );
    const originalPath = process.env.PATH ?? "";
    vi.stubEnv("PATH", bin);
    expect(() =>
      lock.push(["push", "--no-verify", "origin", "HEAD:refs/heads/lastcode/main"]),
    ).toThrow("Checkpoint push failed");
    vi.stubEnv("PATH", originalPath);
    if (safe) {
      lock.release();
      acquireMainWriteLock(f.second, "origin", f.source, "checkpoint").release();
    } else {
      expect(() => lock.release()).toThrow("Retained main write lock");
      expect(f.owner()).toBe(owner);
    }
  });

  it.each(["push", "merge"])("retains ownership when %s cannot spawn", (operation) => {
    const f = fixture();
    const lock = acquireMainWriteLock(f.first, "origin", f.source, "checkpoint");
    const owner = f.owner();
    const originalPath = process.env.PATH ?? "";
    vi.stubEnv("PATH", f.root);
    expect(() =>
      operation === "push"
        ? lock.push(["push", "--no-verify", "origin"])
        : lock.merge(mergeArgs(f.source)),
    ).toThrow(operation === "push" ? TypeError : /ENOENT/u);
    expect(() => lock.release()).toThrow("Retained main write lock");
    vi.stubEnv("PATH", originalPath);
    expect(f.owner()).toBe(owner);
  });

  it("does not reuse a rejected write's certainty for a later unknown push", () => {
    const f = fixture();
    const lock = acquireMainWriteLock(f.first, "origin", f.source, "checkpoint");
    const owner = f.owner();
    f.git(f.first, [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "--allow-empty",
      "-m",
      "next main",
    ]);
    const candidate = f.git(f.first, ["rev-parse", "HEAD"]);

    expect(() =>
      lock.push([
        "push",
        "--no-verify",
        `--force-with-lease=refs/heads/lastcode/main:${"0".repeat(40)}`,
        "origin",
        `${candidate}:refs/heads/lastcode/main`,
      ]),
    ).toThrow("Checkpoint push failed");
    expect(() =>
      lock.push([
        "push",
        "--no-verify",
        NodePath.join(f.root, "missing.git"),
        `${candidate}:refs/heads/lastcode/main`,
      ]),
    ).toThrow("Checkpoint push failed");
    expect(() => lock.release()).toThrow("Retained main write lock");
    expect(f.owner()).toBe(owner);
  });

  it.each([
    ["https://github.com/example/repository.git", "example/repository"],
    ["https://token@github.com/example/repository", "example/repository"],
    ["git@github.com:example/repository.git", "example/repository"],
    ["ssh://git@github.com/example/repository.git", "example/repository"],
    ["https://git.example.com/example/repository.git", null],
    ["/tmp/remote.git", null],
  ])("finds the GitHub repository of %s", (url, repository) => {
    expect(githubRepositoryFromRemoteUrl(url)).toBe(repository);
  });

  it("approves a promoted commit for GitHub only after GitHub has it", () => {
    const f = fixture();
    const statusLog = NodePath.join(f.root, "gh-commands");
    fakeGh(f, `printf '%s\\n' "$*" >> "${statusLog}"`);
    const local = acquireMainWriteLock(f.first, "origin", f.source, "checkpoint");
    expect(local.approvePush(f.source)).toBeNull();
    local.release();
    expect(NodeFS.existsSync(statusLog)).toBe(false);

    // Route the GitHub push URL to the local remote so no network is involved.
    const ssh = NodePath.join(f.root, "bin", "ssh");
    NodeFS.writeFileSync(
      ssh,
      `#!/bin/sh\nfor last; do :; done\ncase "$last" in git-receive-pack*) exec git receive-pack "${f.remote}";; git-upload-pack*) exec git upload-pack "${f.remote}";; esac\nexit 1\n`,
      { mode: 0o755 },
    );
    vi.stubEnv("GIT_SSH_COMMAND", ssh);
    f.git(f.first, [
      "remote",
      "set-url",
      "--push",
      "origin",
      "git@github.com:example/repository.git",
    ]);
    f.git(f.first, [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "--allow-empty",
      "-m",
      "promoted",
    ]);
    const candidate = f.git(f.first, ["rev-parse", "HEAD"]);
    const lock = acquireMainWriteLock(f.first, "origin", f.source, "checkpoint");
    expect(lock.approvePush(candidate)).toBe("example/repository");
    lock.release();
    expect(f.git(f.root, ["--git-dir", f.remote, "rev-parse", MAIN_WRITE_CANDIDATE_REF])).toBe(
      candidate,
    );
    expect(NodeFS.readFileSync(statusLog, "utf8")).toContain(
      `api --method POST repos/example/repository/statuses/${candidate} -f state=success -f context=lastcode:merge`,
    );
  });
});
