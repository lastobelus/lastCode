// oxlint-disable effecttsgo/node-builtin-import -- exercises the dependency-free Node helper against real files and Git worktrees.
import { assert, describe, it } from "@effect/vitest";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";

import { acquirePortableLock } from "./lastcode-lock.mjs";
import {
  acquireBuildLock,
  boundedLocalBuildDiagnostic,
  compareNightlyVersions,
  deliverLocalBuildFailure,
  inspect as inspectLocalUpdate,
  isReusableCheckpointCiStamp,
  localBuildFailureFingerprint,
  localBuildFailureMessage,
  parseNightlyVersion,
  parseOptions,
  prepareBuildWorktree,
  quarantineIncompleteBuild,
  resolveDeterministicBuildEnvironment,
  resolveExistingBuild,
  resolveLatestInstallableTag,
  resolveLocalBuildEnvironment,
  resolveMiseNodeExecutable,
  rotateBuildLog,
} from "./lastcode-local-update.mjs";
import { checkpointServiceRunNowPaths } from "./lib/lastcode-checkpoint-service-run-now.mjs";

// oxlint-disable-next-line t3code/no-global-process-runtime -- This integration test exercises a macOS-only kernel lock.
const itMacOnly = it.runIf(process.platform === "darwin");

function runGit(cwd: string, args: ReadonlyArray<string>): string {
  return NodeChildProcess.execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function commitFile(repo: string, path: string, contents: string, subject: string): string {
  NodeFS.writeFileSync(NodePath.join(repo, path), contents);
  runGit(repo, ["add", path]);
  runGit(repo, ["commit", "-m", subject]);
  return runGit(repo, ["rev-parse", "HEAD"]);
}

function tagInstallable(repo: string, tag: string, sourceCommit: string): void {
  runGit(repo, [
    "tag",
    "--annotate",
    tag,
    "--message",
    `LastCode test installable\n\nSource-Commit: ${sourceCommit}`,
  ]);
}

function inspectRepository(
  repo: string,
  root: string,
  currentVersion: string,
  grouped: boolean,
  requestCheckpoint = false,
  trackSelection = false,
): unknown {
  const output = NodeChildProcess.execFileSync(
    process.execPath,
    [
      NodePath.join(import.meta.dirname, "lastcode-local-update.mjs"),
      "inspect",
      "--repo",
      repo,
      "--home",
      root,
      "--current-version",
      currentVersion,
      ...(grouped ? ["--release-notes-format", "grouped-v1"] : []),
      ...(requestCheckpoint ? ["--request-checkpoint"] : []),
    ],
    {
      encoding: "utf8",
      env: { ...process.env, LASTCODE_TRACK_UPDATE_SELECTION: trackSelection ? "1" : "0" },
    },
  );
  const resultLine = output
    .split(/\r?\n/)
    .find((line) => line.startsWith("LASTCODE_LOCAL_UPDATE_RESULT="));
  assert.ok(resultLine);
  return JSON.parse(resultLine.slice("LASTCODE_LOCAL_UPDATE_RESULT=".length));
}

function checkpointInspectionFixture(serviceInstalled = true, daily = true) {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "lastcode-inspect-service-"));
  const repo = NodePath.join(root, "repo");
  NodeFS.mkdirSync(repo);
  runGit(repo, ["init"]);
  runGit(repo, ["config", "user.name", "LastCode Test"]);
  runGit(repo, ["config", "user.email", "test@lastcode.invalid"]);
  const nightly = "v0.0.34-nightly.20260816.1105";
  const checkpointTag = `lastcode/checkpoint/${nightly}`;
  const revisionTag = `lastcode/revision/${nightly}.1`;
  const checkpoint = commitFile(repo, "tracked.txt", "checkpoint\n", "upstream base");
  runGit(repo, ["tag", nightly]);
  tagInstallable(repo, checkpointTag, checkpoint);
  const revision = commitFile(repo, "tracked.txt", "revision\n", "local revision");
  tagInstallable(repo, revisionTag, revision);

  const servicePaths = checkpointServiceRunNowPaths(root);
  const { plistPath } = servicePaths;
  const requestPath = daily ? servicePaths.requestPath : servicePaths.serviceRequestPath;
  if (serviceInstalled) {
    NodeFS.mkdirSync(NodePath.dirname(plistPath), { recursive: true });
    NodeFS.writeFileSync(
      plistPath,
      daily
        ? "<string>lastcode-checkpoint-schedule.mjs</string>"
        : "<string>lastcode-checkpoint-supervisor.mjs</string>",
    );
  }
  const launchctlCalls: Array<Array<string>> = [];
  return {
    root,
    repo,
    nightly,
    checkpointTag,
    revisionTag,
    requestPath,
    launchctlCalls,
    options: {
      command: "inspect" as const,
      repoRoot: repo,
      home: root,
      currentVersion: nightly.slice(1),
    },
    overrides: {
      platform: "darwin" as const,
      uid: 501,
      runLaunchctl: (args: string[]) => {
        assert.isTrue(NodeFS.existsSync(requestPath), "persist the request before launchctl");
        launchctlCalls.push([...args]);
      },
    },
  };
}

describe("lastcode-local-update", () => {
  itMacOnly("serializes manual and in-app builds and releases the kernel lock", () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "lastcode-build-lock-"));
    try {
      const release = acquireBuildLock(root);
      assert.throws(() => acquireBuildLock(root), /already running/);
      release();

      const lockPath = NodePath.join(root, "build.lock");
      assert.deepInclude(JSON.parse(NodeFS.readFileSync(lockPath, "utf8")), {
        schemaVersion: 2,
        pid: process.pid,
      });
      const releaseAgain = acquireBuildLock(root);
      releaseAgain();
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });

  it("uses a deterministic locale for checkpoint validation and packaging", () => {
    assert.deepInclude(resolveDeterministicBuildEnvironment({ PATH: "/bin" }), {
      PATH: "/bin",
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
    });
    assert.match(
      resolveLocalBuildEnvironment("/tmp/build tree", { PATH: "/bin" }, "/mise/node/bin/node")
        .PATH ?? "",
      /^\/tmp\/build tree\/node_modules\/\.bin:\/mise\/node\/bin:\/bin$/,
    );
  });

  it("resolves the pinned Node executable without relying on PATH ordering", () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "lastcode-mise-node-"));
    const executable = NodePath.join(root, "bin", "node");
    try {
      NodeFS.mkdirSync(NodePath.dirname(executable), { recursive: true });
      NodeFS.writeFileSync(executable, "");
      for (const version of ["26.14.0", "24.13.1"]) {
        NodeFS.writeFileSync(
          NodePath.join(root, "package.json"),
          JSON.stringify({
            engines: { node: "26.14.0" },
            scripts: {
              "lastcode:ci": `MISE_ACTIVATE_AGGRESSIVE=1 mise exec node@${version} -- node scripts/lastcode-local-ci.ts --full`,
            },
          }),
        );
        assert.equal(
          resolveMiseNodeExecutable(root, "/mise", (cwd, command, args) => {
            assert.equal(cwd, root);
            assert.equal(command, "/mise");
            assert.deepEqual(args, ["where", `node@${version}`]);
            return root;
          }),
          executable,
        );
      }
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });

  it("bounds and redacts local build diagnostics", () => {
    const diagnostic = boundedLocalBuildDiagnostic(
      `${"prefix\n".repeat(300)}token=secret-value\u001b[31m final failure`,
    );
    assert.isAtMost(diagnostic.length, 1_200);
    assert.notInclude(diagnostic, "secret-value");
    assert.notInclude(diagnostic, "\u001b");
    assert.include(diagnostic, "token=<redacted>");
    assert.include(diagnostic, "final failure");
  });

  it("posts a bounded build failure to the checkpoint maintenance thread", () => {
    const home = "/Users/example";
    const checkpointTag = "lastcode/checkpoint/v0.0.39-nightly.20260902.1257";
    let delivery: { readonly threadId: string; readonly message: string } | undefined;
    const result = deliverLocalBuildFailure(
      { command: "build", repoRoot: "/repo", home, checkpointTag },
      new Error("full CI failed"),
      {
        readConfig: () => ({
          schemaVersion: 1,
          recoveryThreadId: "thread-maintenance",
        }),
        readLogTail: () => "ProjectionPipeline.test.ts failed",
        sendThread: (threadId, message) => {
          delivery = { threadId, message };
        },
      },
    );

    assert.equal(result.status, "sent");
    assert.equal(delivery?.threadId, "thread-maintenance");
    assert.include(delivery?.message ?? "", checkpointTag);
    assert.include(delivery?.message ?? "", "Error: full CI failed");
    assert.include(delivery?.message ?? "", "ProjectionPipeline.test.ts failed");
    assert.include(
      delivery?.message ?? "",
      "/Users/example/.lastcode/local-updates/build-worktree",
    );
    assert.include(delivery?.message ?? "", "Use this persistent maintenance thread");

    const failure = {
      checkpointTag,
      diagnostic: "ProjectionPipeline.test.ts failed",
      error: "full CI failed",
      logPath: "/Users/example/.lastcode/local-updates/build.log",
      worktreePath: "/Users/example/.lastcode/local-updates/build-worktree",
    };
    const fingerprint = localBuildFailureFingerprint(failure);
    assert.equal(fingerprint.length, 64);
    assert.include(localBuildFailureMessage(failure, fingerprint), fingerprint.slice(0, 12));
  });

  it("does not post when the checkpoint maintenance thread is not configured", () => {
    let sent = false;
    const result = deliverLocalBuildFailure(
      {
        command: "build",
        repoRoot: "/repo",
        home: "/Users/example",
        checkpointTag: "lastcode/checkpoint/v0.0.39-nightly.20260902.1257",
      },
      new Error("build failed"),
      {
        readConfig: () => ({ schemaVersion: 1 }),
        readLogTail: () => "failure",
        sendThread: () => {
          sent = true;
        },
      },
    );

    assert.deepEqual(result, { status: "not-configured" });
    assert.isFalse(sent);
  });

  it("falls back to the build error when the build log is unavailable", () => {
    let message = "";
    const result = deliverLocalBuildFailure(
      {
        command: "build",
        repoRoot: "/repo",
        home: "/Users/example",
        checkpointTag: "lastcode/checkpoint/v0.0.39-nightly.20260902.1257",
      },
      new Error("checkpoint lookup failed"),
      {
        readConfig: () => ({
          schemaVersion: 1,
          recoveryThreadId: "thread-maintenance",
        }),
        readLogTail: () => {
          throw new Error("build.log does not exist");
        },
        sendThread: (_threadId, threadMessage) => {
          message = threadMessage;
        },
      },
    );

    assert.equal(result.status, "sent");
    assert.include(message, "checkpoint lookup failed");
  });

  it("posts acquisition failures before a build log exists", () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "lastcode-lock-alert-"));
    const lastCodeRoot = NodePath.join(root, ".lastcode");
    const capturePath = NodePath.join(root, "thread-message.json");
    const threadToolPath = NodePath.join(lastCodeRoot, "bin", "t3");
    try {
      NodeFS.mkdirSync(NodePath.dirname(threadToolPath), { recursive: true });
      NodeFS.mkdirSync(NodePath.join(lastCodeRoot, "automation"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(lastCodeRoot, "automation", "checkpoint-supervisor.json"),
        JSON.stringify({ schemaVersion: 1, recoveryThreadId: "thread-maintenance" }),
      );
      NodeFS.writeFileSync(
        threadToolPath,
        [
          "#!/usr/bin/env node",
          'const fs = require("node:fs");',
          "fs.writeFileSync(process.env.LASTCODE_TEST_THREAD_MESSAGE_PATH, JSON.stringify(process.argv.slice(2)));",
        ].join("\n"),
        { mode: 0o700 },
      );
      NodeFS.writeFileSync(NodePath.join(lastCodeRoot, "local-updates"), "not a directory");

      const result = NodeChildProcess.spawnSync(
        process.execPath,
        [
          NodePath.join(import.meta.dirname, "lastcode-local-update.mjs"),
          "build",
          "--repo",
          root,
          "--checkpoint",
          "lastcode/checkpoint/v0.0.39-nightly.20260902.1257",
          "--home",
          root,
        ],
        {
          encoding: "utf8",
          env: { ...process.env, LASTCODE_TEST_THREAD_MESSAGE_PATH: capturePath },
        },
      );

      assert.equal(result.status, 1);
      const args = JSON.parse(NodeFS.readFileSync(capturePath, "utf8")) as Array<string>;
      assert.deepEqual(args.slice(0, 7), [
        "thread",
        "send",
        "--base-dir",
        lastCodeRoot,
        "--state-dir",
        NodePath.join(lastCodeRoot, "userdata"),
        "thread-maintenance",
      ]);
      assert.include(args[8] ?? "", "Automated LastCode local update build alert");
      assert.include(args[8] ?? "", "EEXIST");
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });

  it("only reuses a full CI stamp for the exact checkpoint context", () => {
    const stamp = {
      schemaVersion: 2,
      commit: "checkpoint-commit",
      context: {
        kind: "checkpoint",
        checkpointTag: "lastcode/checkpoint/v0.0.34-nightly.20260814.1090",
        upstreamCommit: "upstream-commit",
      },
    };
    assert.isTrue(
      isReusableCheckpointCiStamp(
        stamp,
        "lastcode/checkpoint/v0.0.34-nightly.20260814.1090",
        "checkpoint-commit",
        "upstream-commit",
      ),
    );
    assert.isFalse(
      isReusableCheckpointCiStamp(
        stamp,
        "lastcode/checkpoint/v0.0.34-nightly.20260814.1091",
        "checkpoint-commit",
        "upstream-commit",
      ),
    );
  });

  it("rotates an oversized build log and keeps the previous one", () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "lastcode-build-log-"));
    try {
      const logPath = NodePath.join(root, "build.log");
      NodeFS.writeFileSync(logPath, "small\n");
      rotateBuildLog(logPath, 16);
      assert.equal(NodeFS.readFileSync(logPath, "utf8"), "small\n");

      NodeFS.writeFileSync(logPath, "x".repeat(17));
      rotateBuildLog(logPath, 16);
      assert.isFalse(NodeFS.existsSync(logPath));
      assert.equal(NodeFS.readFileSync(`${logPath}.1`, "utf8"), "x".repeat(17));

      rotateBuildLog(logPath, 16);
      assert.isFalse(NodeFS.existsSync(logPath));
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });

  it("orders checkpoints and LastCode revisions", () => {
    assert.deepEqual(
      parseNightlyVersion("0.0.34-nightly.20260814.1089")?.parts,
      [0, 0, 34, 20260814, 1089, 0],
    );
    assert.isAbove(
      compareNightlyVersions("0.0.34-nightly.20260814.1089", "0.0.34-nightly.20260813.1088"),
      0,
    );
    assert.equal(
      resolveLatestInstallableTag([
        "unrelated",
        "lastcode/checkpoint/v0.0.34-nightly.20260813.1088",
        "lastcode/checkpoint/v0.0.34-nightly.20260814.1089",
        "lastcode/revision/v0.0.34-nightly.20260814.1089.2",
      ]),
      "lastcode/revision/v0.0.34-nightly.20260814.1089.2",
    );
    assert.isAbove(
      compareNightlyVersions("0.0.34-nightly.20260814.1089.2", "0.0.34-nightly.20260814.1089"),
      0,
    );
    assert.isAbove(
      compareNightlyVersions("0.0.34-nightly.20260814.1090", "0.0.34-nightly.20260814.1089.99"),
      0,
    );
  });

  it("reports a revision after the installed checkpoint as available", () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "lastcode-inspect-revision-"));
    try {
      const repo = NodePath.join(root, "repo");
      NodeFS.mkdirSync(repo);
      NodeChildProcess.execFileSync("git", ["init"], { cwd: repo });
      NodeChildProcess.execFileSync("git", ["config", "user.name", "LastCode Test"], {
        cwd: repo,
      });
      NodeChildProcess.execFileSync("git", ["config", "user.email", "test@lastcode.invalid"], {
        cwd: repo,
      });
      NodeFS.writeFileSync(NodePath.join(repo, "tracked.txt"), "checkpoint\n");
      NodeChildProcess.execFileSync("git", ["add", "tracked.txt"], { cwd: repo });
      NodeChildProcess.execFileSync("git", ["commit", "-m", "checkpoint"], { cwd: repo });
      const nightly = "v0.0.34-nightly.20260816.1105";
      NodeChildProcess.execFileSync("git", ["tag", nightly], { cwd: repo });
      NodeChildProcess.execFileSync("git", ["tag", `lastcode/checkpoint/${nightly}`], {
        cwd: repo,
      });
      NodeFS.writeFileSync(NodePath.join(repo, "tracked.txt"), "revision\n");
      NodeChildProcess.execFileSync("git", ["commit", "-am", "ship local revision"], { cwd: repo });
      NodeChildProcess.execFileSync("git", ["tag", `lastcode/revision/${nightly}.1`], {
        cwd: repo,
      });
      const blob = NodeChildProcess.execFileSync("git", ["hash-object", "-w", "tracked.txt"], {
        cwd: repo,
        encoding: "utf8",
      }).trim();
      NodeChildProcess.execFileSync("git", ["tag", "lastcode/checkpoint/notes", blob], {
        cwd: repo,
      });

      const output = NodeChildProcess.execFileSync(
        process.execPath,
        [
          NodePath.join(import.meta.dirname, "lastcode-local-update.mjs"),
          "inspect",
          "--repo",
          repo,
          "--home",
          root,
          "--current-version",
          nightly.slice(1),
        ],
        { encoding: "utf8" },
      );
      const resultLine = output
        .split(/\r?\n/)
        .find((line) => line.startsWith("LASTCODE_LOCAL_UPDATE_RESULT="));
      assert.ok(resultLine);
      assert.deepInclude(JSON.parse(resultLine.slice("LASTCODE_LOCAL_UPDATE_RESULT=".length)), {
        status: "available",
        checkpointTag: `lastcode/revision/${nightly}.1`,
        availableVersion: `${nightly.slice(1)}.1`,
        releaseNotes: ["ship local revision"],
      });
      assert.deepEqual(inspectRepository(repo, root, nightly.slice(1), true), {
        schemaVersion: 2,
        status: "available",
        checkpointRequested: false,
        checkpointTag: `lastcode/revision/${nightly}.1`,
        availableVersion: `${nightly.slice(1)}.1`,
        releaseNotes: {
          lastCode: { status: "unavailable" },
          upstream: { groups: [], omittedGroups: 0 },
        },
      });
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });

  it("groups missed upstream nightlies and excludes replayed or upstreamed LastCode patches", () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "lastcode-grouped-notes-"));
    const repo = NodePath.join(root, "repo");
    try {
      NodeFS.mkdirSync(repo);
      runGit(repo, ["init"]);
      runGit(repo, ["config", "user.name", "LastCode Test"]);
      runGit(repo, ["config", "user.email", "test@lastcode.invalid"]);

      const nightly1 = "v0.0.34-nightly.20260816.1105";
      const nightly2 = "v0.0.34-nightly.20260816.1106";
      const nightly3 = "v0.0.34-nightly.20260816.1107";
      const upstream1 = commitFile(repo, "base.txt", "base\n", "upstream one");
      runGit(repo, ["tag", nightly1, upstream1]);

      runGit(repo, ["switch", "-c", "lastcode-one", upstream1]);
      const checkpoint1 = commitFile(repo, "old.txt", "old\n", "lastcode old");
      tagInstallable(repo, `lastcode/checkpoint/${nightly1}`, checkpoint1);

      runGit(repo, ["switch", "-c", "upstream-two", upstream1]);
      const upstream2 = commitFile(repo, "upstream-two.txt", "two\n", "upstream two");
      runGit(repo, ["tag", nightly2, upstream2]);

      runGit(repo, ["switch", "-c", "lastcode-two", checkpoint1]);
      runGit(repo, ["rebase", "--onto", upstream2, upstream1]);
      const checkpoint2 = runGit(repo, ["rev-parse", "HEAD"]);
      tagInstallable(repo, `lastcode/checkpoint/${nightly2}`, checkpoint1);

      const adoptedSource = commitFile(repo, "adopted.txt", "adopted\n", "lastcode adopted");
      const source3 = commitFile(repo, "new.txt", "new\n", "lastcode new");

      runGit(repo, ["switch", "-c", "upstream-three", upstream2]);
      commitFile(repo, "adopted.txt", "adopted\n", "upstream adopts patch");
      const upstream3 = runGit(repo, ["rev-parse", "HEAD"]);
      runGit(repo, ["tag", nightly3, upstream3]);

      runGit(repo, ["switch", "-c", "lastcode-three", source3]);
      runGit(repo, ["rebase", "--onto", upstream3, upstream2]);
      tagInstallable(repo, `lastcode/checkpoint/${nightly3}`, source3);

      assert.notEqual(checkpoint1, checkpoint2);
      assert.equal(
        runGit(repo, ["cherry", nightly3, source3, checkpoint2]),
        [`- ${adoptedSource}`, `+ ${source3}`].join("\n"),
      );
      assert.deepEqual(inspectRepository(repo, root, nightly1.slice(1), true), {
        schemaVersion: 2,
        status: "available",
        checkpointRequested: false,
        checkpointTag: `lastcode/checkpoint/${nightly3}`,
        availableVersion: nightly3.slice(1),
        releaseNotes: {
          lastCode: {
            status: "known",
            items: ["lastcode new"],
            omittedItems: 0,
          },
          upstream: {
            groups: [
              {
                version: nightly3.slice(1),
                isTarget: true,
                items: ["upstream adopts patch"],
                omittedItems: 0,
              },
              {
                version: nightly2.slice(1),
                isTarget: false,
                items: ["upstream two"],
                omittedItems: 0,
              },
            ],
            omittedGroups: 0,
          },
        },
      });

      // Without the target's upstream tag, both note groups degrade and the offer stays.
      runGit(repo, ["tag", "--delete", nightly3]);
      assert.deepNestedInclude(inspectRepository(repo, root, nightly1.slice(1), true), {
        status: "available",
        "releaseNotes.lastCode": { status: "unavailable" },
        "releaseNotes.upstream": { groups: [], omittedGroups: 0 },
      });
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps upstream groups when installed provenance is missing, invalid, or unrelated", () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "lastcode-unavailable-notes-"));
    const repo = NodePath.join(root, "repo");
    try {
      NodeFS.mkdirSync(repo);
      runGit(repo, ["init"]);
      runGit(repo, ["config", "user.name", "LastCode Test"]);
      runGit(repo, ["config", "user.email", "test@lastcode.invalid"]);
      const nightly1 = "v0.0.34-nightly.20260816.1105";
      const nightly2 = "v0.0.34-nightly.20260816.1106";
      const upstream1 = commitFile(repo, "base.txt", "base\n", "upstream one");
      runGit(repo, ["tag", nightly1, upstream1]);
      const upstream2 = commitFile(repo, "upstream-two.txt", "two\n", "upstream two");
      runGit(repo, ["tag", nightly2, upstream2]);
      tagInstallable(repo, `lastcode/checkpoint/${nightly2}`, upstream2);

      const expectedUpstream = {
        groups: [
          {
            version: nightly2.slice(1),
            isTarget: true,
            items: ["upstream two"],
            omittedItems: 0,
          },
        ],
        omittedGroups: 0,
      };
      assert.deepInclude(inspectRepository(repo, root, nightly1.slice(1), true), {
        releaseNotes: {
          lastCode: { status: "unavailable" },
          upstream: expectedUpstream,
        },
      });

      runGit(repo, ["switch", "--detach", upstream1]);
      tagInstallable(repo, `lastcode/checkpoint/${nightly1}`, "0".repeat(40));
      assert.deepInclude(inspectRepository(repo, root, nightly1.slice(1), true), {
        releaseNotes: {
          lastCode: { status: "unavailable" },
          upstream: expectedUpstream,
        },
      });
      runGit(repo, ["tag", "--delete", `lastcode/checkpoint/${nightly1}`]);

      runGit(repo, ["switch", "--orphan", "unrelated"]);
      const unrelatedSource = commitFile(repo, "unrelated.txt", "unrelated\n", "unrelated source");
      tagInstallable(repo, `lastcode/checkpoint/${nightly1}`, unrelatedSource);
      assert.deepInclude(inspectRepository(repo, root, nightly1.slice(1), true), {
        releaseNotes: {
          lastCode: { status: "unavailable" },
          upstream: expectedUpstream,
        },
      });

      // A checkout without the installed upstream nightly tag still offers the update.
      runGit(repo, ["tag", "--delete", nightly1]);
      assert.deepNestedInclude(inspectRepository(repo, root, nightly1.slice(1), true), {
        status: "available",
        "releaseNotes.upstream": { groups: [], omittedGroups: 0 },
      });
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });

  it("bounds same-nightly LastCode revision subjects with an explicit omitted count", () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "lastcode-revision-notes-"));
    const repo = NodePath.join(root, "repo");
    try {
      NodeFS.mkdirSync(repo);
      runGit(repo, ["init"]);
      runGit(repo, ["config", "user.name", "LastCode Test"]);
      runGit(repo, ["config", "user.email", "test@lastcode.invalid"]);
      const nightly = "v0.0.34-nightly.20260816.1105";
      const checkpoint = commitFile(repo, "base.txt", "base\n", "upstream base");
      runGit(repo, ["tag", nightly, checkpoint]);
      tagInstallable(repo, `lastcode/checkpoint/${nightly}`, checkpoint);

      for (let index = 1; index <= 10; index += 1) {
        commitFile(repo, `lastcode-${index}.txt`, `${index}\n`, `lastcode change ${index}`);
      }
      const sourceCommit = runGit(repo, ["rev-parse", "HEAD"]);
      tagInstallable(repo, `lastcode/revision/${nightly}.1`, sourceCommit);

      assert.deepEqual(inspectRepository(repo, root, nightly.slice(1), true), {
        schemaVersion: 2,
        status: "available",
        checkpointRequested: false,
        checkpointTag: `lastcode/revision/${nightly}.1`,
        availableVersion: `${nightly.slice(1)}.1`,
        releaseNotes: {
          lastCode: {
            status: "known",
            items: Array.from({ length: 8 }, (_, index) => `lastcode change ${10 - index}`),
            omittedItems: 2,
          },
          upstream: { groups: [], omittedGroups: 0 },
        },
      });
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });

  it("omits empty nightly groups before bounding upstream history", () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "lastcode-upstream-notes-"));
    const repo = NodePath.join(root, "repo");
    try {
      NodeFS.mkdirSync(repo);
      runGit(repo, ["init"]);
      runGit(repo, ["config", "user.name", "LastCode Test"]);
      runGit(repo, ["config", "user.email", "test@lastcode.invalid"]);
      const nightlies = Array.from(
        { length: 9 },
        (_, index) => `v0.0.34-nightly.20260816.${1105 + index}`,
      );
      const sourceCommit = commitFile(repo, "base.txt", "base\n", "upstream base");
      runGit(repo, ["tag", nightlies[0]!, sourceCommit]);
      tagInstallable(repo, `lastcode/checkpoint/${nightlies[0]}`, sourceCommit);

      runGit(repo, ["tag", nightlies[1]!, sourceCommit]);
      tagInstallable(repo, `lastcode/checkpoint/${nightlies[1]}`, sourceCommit);
      for (let nightlyIndex = 2; nightlyIndex < nightlies.length; nightlyIndex += 1) {
        const commitCount = nightlyIndex === nightlies.length - 1 ? 10 : 1;
        for (let commitIndex = 1; commitIndex <= commitCount; commitIndex += 1) {
          commitFile(
            repo,
            `upstream-${nightlyIndex}-${commitIndex}.txt`,
            `${nightlyIndex}-${commitIndex}\n`,
            `upstream ${nightlyIndex} change ${commitIndex}`,
          );
        }
        runGit(repo, ["tag", nightlies[nightlyIndex]!]);
        tagInstallable(repo, `lastcode/checkpoint/${nightlies[nightlyIndex]}`, sourceCommit);
      }

      const result = inspectRepository(repo, root, nightlies[0]!.slice(1), true) as {
        releaseNotes: {
          lastCode: unknown;
          upstream: {
            groups: ReadonlyArray<{
              version: string;
              items: ReadonlyArray<string>;
              omittedItems: number;
            }>;
            omittedGroups: number;
          };
        };
      };
      assert.deepEqual(result.releaseNotes.lastCode, {
        status: "known",
        items: [],
        omittedItems: 0,
      });
      assert.lengthOf(result.releaseNotes.upstream.groups, 6);
      assert.equal(result.releaseNotes.upstream.omittedGroups, 1);
      assert.equal(result.releaseNotes.upstream.groups[0]?.items.length, 8);
      assert.equal(result.releaseNotes.upstream.groups[0]?.omittedItems, 2);
      assert.notInclude(
        result.releaseNotes.upstream.groups.map(({ version }) => version),
        nightlies[1]!.slice(1),
      );
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });

  it("limits checkpoint requests to explicit inspections", () => {
    const inspection = [
      "inspect",
      "--repo",
      "/repo",
      "--current-version",
      "1.2.3-nightly.20260814.1",
    ];
    assert.isFalse(parseOptions(inspection).requestCheckpoint);
    assert.isTrue(parseOptions([...inspection, "--request-checkpoint"]).requestCheckpoint);
    assert.throws(
      () =>
        parseOptions([
          "build",
          "--repo",
          "/repo",
          "--checkpoint",
          "lastcode/checkpoint/v1.2.3-nightly.20260814.1",
          "--request-checkpoint",
        ]),
      /only valid for inspect/,
    );
  });

  it.each(
    [
      {
        name: "passive",
        serviceInstalled: true,
        requestCheckpoint: false,
        checkpointRequested: false,
      },
      {
        name: "accepted request",
        serviceInstalled: true,
        requestCheckpoint: true,
        checkpointRequested: true,
      },
      {
        name: "absent service",
        serviceInstalled: false,
        requestCheckpoint: true,
        checkpointRequested: false,
      },
    ].flatMap((testCase) => [
      { ...testCase, grouped: true },
      { ...testCase, grouped: false },
    ]),
  )(
    "discovers ready releases during a $name inspection (grouped: $grouped)",
    ({ serviceInstalled, requestCheckpoint, checkpointRequested, grouped }) => {
      const fixture = checkpointInspectionFixture(serviceInstalled);
      try {
        const options = {
          ...fixture.options,
          requestCheckpoint,
          ...(grouped ? { releaseNotesFormat: "grouped-v1" as const } : {}),
        };
        assert.deepEqual(inspectLocalUpdate(options, fixture.overrides), {
          schemaVersion: grouped ? 2 : 1,
          status: "available",
          checkpointRequested,
          checkpointTag: fixture.revisionTag,
          availableVersion: `${fixture.nightly.slice(1)}.1`,
          releaseNotes: grouped
            ? {
                lastCode: { status: "known", items: ["local revision"], omittedItems: 0 },
                upstream: { groups: [], omittedGroups: 0 },
              }
            : ["local revision"],
        });
        assert.deepEqual(
          inspectLocalUpdate(
            { ...options, currentVersion: `${fixture.nightly.slice(1)}.1` },
            fixture.overrides,
          ),
          {
            schemaVersion: grouped ? 2 : 1,
            status: "up-to-date",
            checkpointRequested,
            checkpointTag: fixture.revisionTag,
            availableVersion: `${fixture.nightly.slice(1)}.1`,
          },
        );
        assert.deepEqual(
          fixture.launchctlCalls,
          checkpointRequested
            ? Array.from({ length: 2 }, () => [
                "kickstart",
                "gui/501/codes.lastobelus.lastcode-nightly-checkpoint",
              ])
            : [],
        );
        assert.equal(NodeFS.existsSync(fixture.requestPath), checkpointRequested);
        if (checkpointRequested) {
          const request = JSON.parse(NodeFS.readFileSync(fixture.requestPath, "utf8"));
          assert.isFalse(Number.isNaN(Date.parse(request.requestedAt)));
        }
      } finally {
        NodeFS.rmSync(fixture.root, { recursive: true, force: true });
      }
    },
  );

  it("queues an interval request while still discovering a ready release", () => {
    const fixture = checkpointInspectionFixture(true, false);
    try {
      assert.deepInclude(
        inspectLocalUpdate(
          { ...fixture.options, requestCheckpoint: true, releaseNotesFormat: "grouped-v1" },
          fixture.overrides,
        ),
        { status: "available", checkpointRequested: true, checkpointTag: fixture.revisionTag },
      );
      assert.isTrue(NodeFS.existsSync(fixture.requestPath));
      assert.isFalse(NodeFS.existsSync(checkpointServiceRunNowPaths(fixture.root).requestPath));
      assert.deepEqual(fixture.launchctlCalls, [
        ["kickstart", "gui/501/codes.lastobelus.lastcode-nightly-checkpoint"],
      ]);
    } finally {
      NodeFS.rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it.each([true, false])(
    "reports an accepted request only when no installable tags exist (grouped: %s)",
    (grouped) => {
      const fixture = checkpointInspectionFixture();
      try {
        runGit(fixture.repo, ["tag", "--delete", fixture.checkpointTag, fixture.revisionTag]);
        runGit(fixture.repo, ["tag", "lastcode/checkpoint/not-installable"]);
        assert.deepEqual(
          inspectLocalUpdate(
            {
              ...fixture.options,
              requestCheckpoint: true,
              ...(grouped ? { releaseNotesFormat: "grouped-v1" as const } : {}),
            },
            fixture.overrides,
          ),
          { schemaVersion: 2, status: "checkpoint-requested" },
        );
        assert.deepEqual(fixture.launchctlCalls, [
          ["kickstart", "gui/501/codes.lastobelus.lastcode-nightly-checkpoint"],
        ]);
      } finally {
        NodeFS.rmSync(fixture.root, { recursive: true, force: true });
      }
    },
  );

  it.each([
    { name: "passive inspection", serviceInstalled: true, requestCheckpoint: false },
    { name: "absent service", serviceInstalled: false, requestCheckpoint: true },
  ])("reports missing installable tags for a $name", ({ serviceInstalled, requestCheckpoint }) => {
    const fixture = checkpointInspectionFixture(serviceInstalled);
    try {
      runGit(fixture.repo, ["tag", "--delete", fixture.checkpointTag, fixture.revisionTag]);
      assert.throws(
        () => inspectLocalUpdate({ ...fixture.options, requestCheckpoint }, fixture.overrides),
        /No local LastCode installable tags were found/,
      );
      assert.deepEqual(fixture.launchctlCalls, []);
      assert.isFalse(NodeFS.existsSync(fixture.requestPath));
    } finally {
      NodeFS.rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it("surfaces checkpoint launch failures even when a release is ready", () => {
    const fixture = checkpointInspectionFixture();
    try {
      assert.throws(
        () =>
          inspectLocalUpdate(
            { ...fixture.options, requestCheckpoint: true, releaseNotesFormat: "grouped-v1" },
            {
              ...fixture.overrides,
              runLaunchctl: () => {
                throw new Error("launchctl kickstart failed: service is not loaded");
              },
            },
          ),
        /launchctl kickstart failed: service is not loaded/,
      );
      assert.isTrue(NodeFS.existsSync(fixture.requestPath));
    } finally {
      NodeFS.rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it("keeps release discovery passive when launchd is unsupported", () => {
    const fixture = checkpointInspectionFixture();
    try {
      assert.deepInclude(
        inspectLocalUpdate(
          { ...fixture.options, requestCheckpoint: true, releaseNotesFormat: "grouped-v1" },
          { ...fixture.overrides, platform: "linux" },
        ),
        { schemaVersion: 2, status: "available", checkpointRequested: false },
      );
      assert.deepEqual(fixture.launchctlCalls, []);
      assert.isFalse(NodeFS.existsSync(fixture.requestPath));
    } finally {
      NodeFS.rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it("parses explicit inspect and build inputs", () => {
    assert.deepInclude(
      parseOptions(["inspect", "--repo", "/repo", "--current-version", "1.2.3-nightly.20260814.1"]),
      { command: "inspect", repoRoot: "/repo", currentVersion: "1.2.3-nightly.20260814.1" },
    );
    assert.deepInclude(
      parseOptions([
        "build",
        "--repo",
        "/repo",
        "--checkpoint",
        "lastcode/checkpoint/v1.2.3-nightly.20260814.1",
      ]),
      {
        command: "build",
        repoRoot: "/repo",
        checkpointTag: "lastcode/checkpoint/v1.2.3-nightly.20260814.1",
      },
    );
    assert.deepInclude(
      parseOptions([
        "inspect",
        "--repo",
        "/repo",
        "--current-version",
        "1.2.3-nightly.20260814.1",
        "--release-notes-format",
        "grouped-v1",
      ]),
      { releaseNotesFormat: "grouped-v1" },
    );
    assert.throws(
      () =>
        parseOptions([
          "build",
          "--repo",
          "/repo",
          "--checkpoint",
          "lastcode/checkpoint/v1.2.3-nightly.20260814.1",
          "--release-notes-format",
          "grouped-v1",
        ]),
      /only valid for inspect/,
    );
  });

  it("detects verified external builds without hiding updates when artifacts are unusable", () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "lastcode-detect-build-"));
    const repo = NodePath.join(root, "repo");
    try {
      NodeFS.mkdirSync(repo);
      runGit(repo, ["init"]);
      runGit(repo, ["config", "user.name", "LastCode Test"]);
      runGit(repo, ["config", "user.email", "test@lastcode.invalid"]);
      const commit = commitFile(repo, "tracked.txt", "test", "test build");
      const nightly = "v0.0.34-nightly.20260814.1089";
      const checkpointTag = `lastcode/checkpoint/${nightly}`;
      const buildTag = `lastcode/build/${nightly}.1`;
      runGit(repo, ["tag", "v0.0.34-nightly.20260813.1088", commit]);
      runGit(repo, ["tag", nightly, commit]);
      tagInstallable(repo, checkpointTag, commit);
      runGit(repo, ["tag", "--annotate", buildTag, "-m", "built"]);
      const { plistPath, requestPath } = checkpointServiceRunNowPaths(root);
      NodeFS.mkdirSync(NodePath.dirname(plistPath), { recursive: true });
      NodeFS.writeFileSync(plistPath, "<string>lastcode-checkpoint-schedule.mjs</string>");
      const inspect = () =>
        inspectLocalUpdate(
          {
            command: "inspect",
            repoRoot: repo,
            home: root,
            currentVersion: "0.0.34-nightly.20260813.1088",
            releaseNotesFormat: "grouped-v1",
            requestCheckpoint: true,
          },
          {
            platform: "darwin",
            uid: 501,
            runLaunchctl: (args) => {
              assert.isTrue(NodeFS.existsSync(requestPath));
              assert.deepEqual(args, [
                "kickstart",
                "gui/501/codes.lastobelus.lastcode-nightly-checkpoint",
              ]);
            },
          },
        );
      const available = inspect();
      assert.propertyVal(available, "status", "available");
      assert.propertyVal(available, "checkpointRequested", true);
      assert.notProperty(available, "build");
      const outputDir = NodePath.join(
        root,
        ".lastcode",
        "local-updates",
        "artifacts",
        nightly,
        commit.slice(0, 10),
      );
      NodeFS.mkdirSync(outputDir, { recursive: true });
      const dmgSha256 = NodeCrypto.createHash("sha256").update("dmg").digest("hex");
      const manifestPath = NodePath.join(outputDir, "build-manifest.json");
      const dmgPath = NodePath.join(outputDir, "LastCode.dmg");
      const manifest = {
        schemaVersion: 1,
        checkpointTag,
        lastCodeCommit: commit,
        buildTag,
        artifacts: [{ path: "LastCode.dmg", sha256: dmgSha256 }],
      };
      NodeFS.writeFileSync(manifestPath, JSON.stringify(manifest));
      for (const name of ["nightly-mac.yml", "SHA256SUMS", "LastCode.zip"]) {
        NodeFS.writeFileSync(NodePath.join(outputDir, name), "test");
      }
      NodeFS.writeFileSync(dmgPath, "dmg");
      assert.deepInclude(inspect(), {
        build: {
          schemaVersion: 1,
          status: "built",
          checkpointTag,
          outputDir,
          manifestPath,
          dmgPath,
          dmgSha256,
        },
      });
      assert.notProperty(
        inspectRepository(repo, root, "0.0.34-nightly.20260813.1088", false),
        "build",
      );
      const updateRoot = NodePath.join(root, ".lastcode", "local-updates");
      const trackedInspect = () =>
        inspectRepository(repo, root, "0.0.34-nightly.20260813.1088", true, false, true);
      const releaseInstall = acquirePortableLock(updateRoot, "install.lock", "install");
      try {
        assert.nestedPropertyVal(trackedInspect(), "build.dmgPath", dmgPath);
        const selectionPath = NodePath.join(
          updateRoot,
          "package-selections",
          `${process.pid}.json`,
        );
        assert.deepEqual(JSON.parse(NodeFS.readFileSync(selectionPath, "utf8")), { outputDir });
        const releaseBuild = acquireBuildLock(updateRoot);
        try {
          const busy = trackedInspect();
          assert.propertyVal(busy, "status", "available");
          assert.notProperty(busy, "build");
          assert.deepEqual(JSON.parse(NodeFS.readFileSync(selectionPath, "utf8")), { outputDir });
        } finally {
          releaseBuild();
        }
      } finally {
        releaseInstall();
      }
      const cachePath = NodePath.join(outputDir, ".dmg-verification.json");
      const verifiedCache = NodeFS.readFileSync(cachePath, "utf8");
      const cacheMtime = NodeFS.statSync(cachePath, { bigint: true }).mtimeNs;
      assert.property(inspect(), "build");
      assert.equal(NodeFS.statSync(cachePath, { bigint: true }).mtimeNs, cacheMtime);
      NodeFS.writeFileSync(dmgPath, "bad");
      assert.deepEqual(inspect(), available);
      assert.notEqual(NodeFS.readFileSync(cachePath, "utf8"), verifiedCache);
      assert.throws(
        () =>
          resolveExistingBuild({
            repoRoot: repo,
            outputRoot: NodePath.join(root, ".lastcode", "local-updates", "artifacts"),
            checkpointTag,
            checkpointCommit: commit,
          }),
        /checksum does not match/,
      );
      NodeFS.writeFileSync(dmgPath, "dmg");
      assert.property(inspect(), "build");
      NodeFS.writeFileSync(
        manifestPath,
        JSON.stringify({ ...manifest, lastCodeCommit: "0".repeat(40) }),
      );
      assert.deepEqual(inspect(), available);
      NodeFS.writeFileSync(manifestPath, JSON.stringify(manifest));
      NodeFS.unlinkSync(NodePath.join(outputDir, "LastCode.zip"));
      assert.deepEqual(inspect(), available);
      NodeFS.writeFileSync(manifestPath, "invalid json");
      assert.deepEqual(inspect(), available);
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });

  it("only reuses complete matching build outputs", () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "lastcode-local-update-"));
    try {
      const checkpoint = "lastcode/checkpoint/v0.0.34-nightly.20260814.1089";
      const repo = NodePath.join(root, "repo");
      NodeFS.mkdirSync(repo);
      NodeChildProcess.execFileSync("git", ["init"], { cwd: repo });
      NodeChildProcess.execFileSync("git", ["config", "user.name", "LastCode Test"], { cwd: repo });
      NodeChildProcess.execFileSync("git", ["config", "user.email", "test@lastcode.invalid"], {
        cwd: repo,
      });
      NodeFS.writeFileSync(NodePath.join(repo, "tracked.txt"), "complete\n");
      NodeChildProcess.execFileSync("git", ["add", "tracked.txt"], { cwd: repo });
      NodeChildProcess.execFileSync("git", ["commit", "-m", "complete build"], { cwd: repo });
      const commit = NodeChildProcess.execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: repo,
        encoding: "utf8",
      }).trim();
      const output = NodePath.join(root, "v0.0.34-nightly.20260814.1089", commit.slice(0, 10));
      const buildTag = "lastcode/build/v0.0.34-nightly.20260814.1089.1";
      NodeChildProcess.execFileSync("git", ["tag", "--annotate", buildTag, "-m", "complete"], {
        cwd: repo,
      });
      NodeFS.mkdirSync(output, { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(output, "build-manifest.json"),
        JSON.stringify({
          schemaVersion: 1,
          checkpointTag: checkpoint,
          lastCodeCommit: commit,
          buildTag,
          artifacts: [
            {
              path: "LastCode.dmg",
              sha256: NodeCrypto.createHash("sha256").update("dmg").digest("hex"),
            },
          ],
        }),
      );
      NodeFS.writeFileSync(NodePath.join(output, "nightly-mac.yml"), "version: test\n");
      NodeFS.writeFileSync(NodePath.join(output, "SHA256SUMS"), "test\n");
      NodeFS.writeFileSync(NodePath.join(output, "LastCode.dmg"), "dmg");
      NodeFS.writeFileSync(NodePath.join(output, "LastCode.zip"), "zip");

      const buildOptions = {
        repoRoot: repo,
        outputRoot: root,
        checkpointTag: checkpoint,
        checkpointCommit: commit,
      };
      assert.deepInclude(resolveExistingBuild(buildOptions), {
        outputDir: output,
        dmgPath: NodePath.join(output, "LastCode.dmg"),
        dmgSha256: NodeCrypto.createHash("sha256").update("dmg").digest("hex"),
      });
      NodeFS.unlinkSync(NodePath.join(output, "LastCode.zip"));
      assert.throws(() => resolveExistingBuild(buildOptions), /missing \.zip/);
      NodeFS.writeFileSync(NodePath.join(output, "LastCode.zip"), "zip");
      NodeFS.unlinkSync(NodePath.join(output, "SHA256SUMS"));
      assert.throws(() => resolveExistingBuild(buildOptions), /missing SHA256SUMS/);
      NodeFS.writeFileSync(NodePath.join(output, "SHA256SUMS"), "test\n");
      NodeChildProcess.execFileSync("git", ["tag", "--delete", buildTag], { cwd: repo });
      assert.throws(() => resolveExistingBuild(buildOptions));
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });

  it("quarantines incomplete output so a local build can be retried", () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "lastcode-local-update-"));
    try {
      const checkpoint = "lastcode/checkpoint/v0.0.34-nightly.20260814.1089";
      const commit = "0123456789abcdef";
      const output = NodePath.join(root, "v0.0.34-nightly.20260814.1089", "0123456789");
      NodeFS.mkdirSync(output, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(output, "partial.dmg"), "partial");

      const quarantine = quarantineIncompleteBuild(root, checkpoint, commit, "test");

      assert.equal(quarantine, `${output}.incomplete-test`);
      assert.isFalse(NodeFS.existsSync(output));
      assert.equal(
        NodeFS.readFileSync(NodePath.join(quarantine!, "partial.dmg"), "utf8"),
        "partial",
      );
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses to discard changes in the dedicated build worktree", () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "lastcode-update-worktree-"));
    const repo = NodePath.join(root, "repo");
    const worktree = NodePath.join(root, "build-worktree");
    const runGit = (cwd: string, args: ReadonlyArray<string>) =>
      NodeChildProcess.execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    try {
      NodeFS.mkdirSync(repo);
      runGit(repo, ["init"]);
      runGit(repo, ["config", "user.name", "LastCode Test"]);
      runGit(repo, ["config", "user.email", "test@lastcode.invalid"]);
      NodeFS.writeFileSync(NodePath.join(repo, "tracked.txt"), "original\n");
      runGit(repo, ["add", "tracked.txt"]);
      runGit(repo, ["commit", "-m", "initial"]);
      runGit(repo, ["tag", "lastcode/checkpoint/v0.0.1-nightly.20260814.1"]);
      runGit(repo, [
        "worktree",
        "add",
        "--detach",
        worktree,
        "lastcode/checkpoint/v0.0.1-nightly.20260814.1",
      ]);
      NodeFS.writeFileSync(NodePath.join(worktree, "tracked.txt"), "do not discard\n");

      assert.throws(
        () =>
          prepareBuildWorktree(
            repo,
            worktree,
            "lastcode/checkpoint/v0.0.1-nightly.20260814.1",
            undefined,
          ),
        /is not clean/,
      );
      assert.equal(
        NodeFS.readFileSync(NodePath.join(worktree, "tracked.txt"), "utf8"),
        "do not discard\n",
      );
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });
});
