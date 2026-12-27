// oxlint-disable effecttsgo/node-builtin-import -- The Git reftable probe runs synchronously during test collection.
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodeSqlite from "node:sqlite";
import { expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import * as AgentSessionScanner from "./AgentSessionScanner.ts";
import {
  claudeSessionLine,
  codexRolloutLine,
  encodeTranscriptRecord,
  makeSessionHomes,
  makeTempDir,
  runRecentThreadOutcomes,
  runRecentThreads,
  runScan,
  writeCompressedTranscript,
  writeTranscript,
} from "./AgentSessionScanner.testHelpers.ts";

const claudeTranscript = (cwd: string, sessionId: string) =>
  `${JSON.stringify({
    type: "user",
    cwd,
    sessionId,
    timestamp: "2026-08-23T12:00:00.000Z",
    message: { role: "user", content: "Fix the project" },
  })}\n${JSON.stringify({
    type: "assistant",
    sessionId,
    timestamp: "2026-08-23T12:01:00.000Z",
    message: { role: "assistant", content: [{ type: "text", text: "Done" }] },
  })}\n`;

// Reftable needs Git 2.45+; older Git (Ubuntu 24.04 ships 2.43) rejects --ref-format.
const reftableSupported = (() => {
  const probe = NodeFS.mkdtempSync(NodeOS.tmpdir() + "/t3code-reftable-probe-");
  try {
    NodeChildProcess.execFileSync("git", ["init", "--ref-format=reftable", probe], {
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  } finally {
    NodeFS.rmSync(probe, { recursive: true, force: true });
  }
})();

it.layer(NodeServices.layer)("scan workspace identity", (it) => {
  it.effect("reads Claude project cwds from transcripts, newest first", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { claudeHomePath, codexHomePath } = yield* makeSessionHomes;
      const olderWorkspace = yield* makeTempDir("t3code-workspace-older-");
      const newerWorkspace = yield* makeTempDir("t3code-workspace-newer-");

      yield* writeTranscript({
        filePath: path.join(claudeHomePath, "projects", "-slug-older", "a.jsonl"),
        contents: claudeSessionLine(olderWorkspace),
        mtimeMs: Date.parse("2026-01-01T00:00:00.000Z"),
      });
      yield* writeTranscript({
        filePath: path.join(claudeHomePath, "projects", "-slug-older", "b.jsonl"),
        contents: claudeSessionLine(olderWorkspace),
        mtimeMs: Date.parse("2026-01-02T00:00:00.000Z"),
      });
      yield* writeTranscript({
        filePath: path.join(claudeHomePath, "projects", "-slug-newer", "c.jsonl"),
        contents: claudeSessionLine(newerWorkspace),
        mtimeMs: Date.parse("2026-03-01T00:00:00.000Z"),
      });

      const result = yield* runScan({ claudeHomePath, codexHomePath });

      expect(result.candidates).toEqual([
        {
          path: newerWorkspace,
          title: path.basename(newerWorkspace),
          sources: ["claudeAgent"],
          threadCount: 1,
          lastActiveAt: "2026-03-01T00:00:00.000Z",
          alreadyImported: false,
          git: null,
        },
        {
          path: olderWorkspace,
          title: path.basename(olderWorkspace),
          sources: ["claudeAgent"],
          threadCount: 2,
          lastActiveAt: "2026-01-02T00:00:00.000Z",
          alreadyImported: false,
          git: null,
        },
      ]);
    }),
  );

  it.effect("merges the same cwd seen by both agents and flags imported projects", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { claudeHomePath, codexHomePath } = yield* makeSessionHomes;
      const workspace = yield* makeTempDir("t3code-workspace-");

      yield* writeTranscript({
        filePath: path.join(claudeHomePath, "projects", "-slug", "a.jsonl"),
        contents: claudeSessionLine(workspace),
        mtimeMs: Date.parse("2026-01-01T00:00:00.000Z"),
      });
      yield* writeTranscript({
        filePath: path.join(
          codexHomePath,
          "sessions",
          "2026",
          "04",
          "01",
          "rollout-2026-04-01T09-00-00-aaa.jsonl",
        ),
        contents: codexRolloutLine(workspace),
        mtimeMs: Date.parse("2026-04-01T09:00:00.000Z"),
      });

      const result = yield* runScan({
        claudeHomePath,
        codexHomePath,
        importedWorkspaceRoots: [workspace],
      });

      expect(result.candidates).toEqual([
        {
          path: workspace,
          title: path.basename(workspace),
          projectId: ProjectId.make("project-1"),
          sources: ["claudeAgent", "codex"],
          threadCount: 2,
          lastActiveAt: "2026-04-01T09:00:00.000Z",
          alreadyImported: true,
          git: null,
        },
      ]);
    }),
  );

  it.effect("returns the imported project ID through a realpath alias", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fileSystem = yield* FileSystem.FileSystem;
      const { claudeHomePath, codexHomePath } = yield* makeSessionHomes;
      const workspace = yield* makeTempDir("t3code-workspace-");
      const linkParent = yield* makeTempDir("t3code-scanner-links-");
      const workspaceAlias = path.join(linkParent, "workspace-alias");
      yield* fileSystem.symlink(workspace, workspaceAlias);

      yield* writeTranscript({
        filePath: path.join(claudeHomePath, "projects", "-slug", "a.jsonl"),
        contents: claudeSessionLine(workspaceAlias),
        mtimeMs: Date.parse("2026-01-01T00:00:00.000Z"),
      });

      const result = yield* runScan({
        claudeHomePath,
        codexHomePath,
        importedWorkspaceRoots: [workspace],
      });

      expect(result.candidates[0]).toMatchObject({
        path: workspace,
        projectId: ProjectId.make("project-1"),
        alreadyImported: true,
        git: null,
      });
    }),
  );

  it.effect("merges case aliases and preserves the persisted project path", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fileSystem = yield* FileSystem.FileSystem;
      const { claudeHomePath, codexHomePath } = yield* makeSessionHomes;
      const workspace = yield* makeTempDir("t3code-workspace-");
      const workspaceAlias = path.join(
        path.dirname(workspace),
        path.basename(workspace).toUpperCase(),
      );

      yield* writeTranscript({
        filePath: path.join(claudeHomePath, "projects", "-slug", "a.jsonl"),
        contents: claudeSessionLine(workspaceAlias),
        mtimeMs: Date.parse("2026-01-01T00:00:00.000Z"),
      });
      yield* writeTranscript({
        filePath: path.join(codexHomePath, "sessions", "2026", "01", "02", "rollout-b.jsonl"),
        contents: codexRolloutLine(workspace),
        mtimeMs: Date.parse("2026-01-02T00:00:00.000Z"),
      });

      const simulatedFileSystem = FileSystem.FileSystem.of({
        ...fileSystem,
        stat: (filePath) => fileSystem.stat(filePath === workspaceAlias ? workspace : filePath),
      });
      const result = yield* runScan({
        claudeHomePath,
        codexHomePath,
        importedWorkspaceRoots: [workspace],
      }).pipe(Effect.provideService(FileSystem.FileSystem, simulatedFileSystem));

      expect(result.candidates).toEqual([
        {
          path: workspace,
          title: path.basename(workspace),
          projectId: ProjectId.make("project-1"),
          sources: ["claudeAgent", "codex"],
          threadCount: 2,
          lastActiveAt: "2026-01-02T00:00:00.000Z",
          alreadyImported: true,
          git: null,
        },
      ]);
    }),
  );

  it.effect("keeps case variants distinct when the filesystem identities differ", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fileSystem = yield* FileSystem.FileSystem;
      const { claudeHomePath, codexHomePath } = yield* makeSessionHomes;
      const backingUpper = yield* makeTempDir("t3code-backing-upper-");
      const backingLower = yield* makeTempDir("t3code-backing-lower-");
      const aliasParent = yield* makeTempDir("t3code-case-aliases-");
      const upperWorkspace = path.join(aliasParent, "Repo");
      const lowerWorkspace = path.join(aliasParent, "repo");

      yield* writeTranscript({
        filePath: path.join(claudeHomePath, "projects", "-upper", "a.jsonl"),
        contents: claudeSessionLine(upperWorkspace),
        mtimeMs: Date.parse("2026-01-02T00:00:00.000Z"),
      });
      yield* writeTranscript({
        filePath: path.join(claudeHomePath, "projects", "-lower", "b.jsonl"),
        contents: claudeSessionLine(lowerWorkspace),
        mtimeMs: Date.parse("2026-01-01T00:00:00.000Z"),
      });

      const simulatedFileSystem = FileSystem.FileSystem.of({
        ...fileSystem,
        stat: (filePath) =>
          fileSystem.stat(
            filePath === upperWorkspace
              ? backingUpper
              : filePath === lowerWorkspace
                ? backingLower
                : filePath,
          ),
      });
      const result = yield* runScan({ claudeHomePath, codexHomePath }).pipe(
        Effect.provideService(FileSystem.FileSystem, simulatedFileSystem),
      );

      expect(result.candidates.map((candidate) => candidate.path)).toEqual([
        upperWorkspace,
        lowerWorkspace,
      ]);
    }),
  );
});

it.layer(NodeServices.layer)("scan provider homes", (it) => {
  it.effect("scans each distinct home across multiple instances once", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { claudeHomePath, codexHomePath } = yield* makeSessionHomes;
      const otherCodexHome = yield* makeTempDir("t3code-codex-other-");
      const workspace = yield* makeTempDir("t3code-workspace-");
      const otherWorkspace = yield* makeTempDir("t3code-workspace-other-");

      for (const [home, cwd] of [
        [codexHomePath, workspace],
        [otherCodexHome, otherWorkspace],
      ] as const) {
        yield* writeTranscript({
          filePath: path.join(home, "sessions", "2026", "01", "01", "rollout-session.jsonl"),
          contents: codexRolloutLine(cwd),
          mtimeMs: Date.parse("2026-01-01T00:00:00.000Z"),
        });
      }

      const result = yield* runScan({
        claudeHomePath,
        codexHomePath,
        providerInstances: {
          [ProviderInstanceId.make("codex-personal")]: {
            driver: ProviderDriverKind.make("codex"),
            config: { homePath: codexHomePath },
          },
          [ProviderInstanceId.make("codex-work")]: {
            driver: ProviderDriverKind.make("codex"),
            config: { homePath: otherCodexHome },
          },
        },
      });

      expect(result.candidates).toHaveLength(2);
      expect(result.candidates.map((candidate) => candidate.threadCount)).toEqual([1, 1]);
      expect(result.candidates.map((candidate) => candidate.path).sort()).toEqual(
        [workspace, otherWorkspace].sort(),
      );
    }),
  );

  it.effect.each(["environment", "settings"] as const)(
    "discovers Pi projects with an absolute sessionDir from global %s",
    (source) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const agent = yield* makeTempDir("pi-agent-");
        const sessionDir = yield* makeTempDir("pi-history-");
        const cwd = yield* makeTempDir("pi-project-");
        yield* fs.writeFileString(
          path.join(agent, "settings.json"),
          JSON.stringify({
            sessionDir: source === "settings" ? sessionDir : yield* makeTempDir("pi-unused-"),
          }),
        );
        yield* writeTranscript({
          filePath: path.join(sessionDir, "2026-01-03_pi.jsonl"),
          contents: encodeTranscriptRecord({ type: "session", version: 3, id: "pi", cwd }) + "\n",
          mtimeMs: Date.parse("2026-01-03T00:00:00Z"),
        });
        const result = yield* runScan({
          claudeHomePath: yield* makeTempDir("claude-"),
          codexHomePath: yield* makeTempDir("codex-"),
          providerInstances: {
            [ProviderInstanceId.make("pi")]: {
              driver: ProviderDriverKind.make("pi"),
              enabled: true,
              environment: [
                { name: "PI_CODING_AGENT_DIR", value: agent, sensitive: false },
                {
                  name: "PI_CODING_AGENT_SESSION_DIR",
                  value: source === "environment" ? sessionDir : "",
                  sensitive: false,
                },
              ],
            },
          },
        });
        expect(result.candidates).toHaveLength(1);
        expect(result.candidates[0]?.path).toBe(cwd);
      }),
  );

  it.effect("honors provider instance home directory environment variables", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const claudeHomePath = yield* makeTempDir("t3code-claude-legacy-");
      const codexHomePath = yield* makeTempDir("t3code-codex-legacy-");
      const claudeEnvironmentHome = yield* makeTempDir("t3code-claude-env-");
      const codexEnvironmentHome = yield* makeTempDir("t3code-codex-env-");
      const piAgentDir = yield* makeTempDir("t3code-pi-agent-");
      const piSessionDir = yield* makeTempDir("t3code-pi-sessions-");
      const claudeWorkspace = yield* makeTempDir("t3code-workspace-claude-");
      const codexWorkspace = yield* makeTempDir("t3code-workspace-codex-");
      const piWorkspace = yield* makeTempDir("t3code-workspace-pi-");
      const piFlatWorkspace = yield* makeTempDir("t3code-workspace-pi-flat-");
      const piInstanceHome = yield* makeTempDir("t3code-pi-instance-home-");
      const piHomeWorkspace = yield* makeTempDir("t3code-workspace-pi-home-");

      // Pi nests sessions per cwd by default and keeps a custom session directory flat.
      for (const [filePath, cwd, mtime] of [
        [
          path.join(piAgentDir, "sessions", "--slug--", "2026-01-03_pi.jsonl"),
          piWorkspace,
          "2026-01-03T00:00:00.000Z",
        ],
        [
          path.join(piSessionDir, "2026-01-04_pi-flat.jsonl"),
          piFlatWorkspace,
          "2026-01-04T00:00:00.000Z",
        ],
        [
          path.join(piInstanceHome, "custom-pi", "sessions", "--slug--", "2026-01-05_pi.jsonl"),
          piHomeWorkspace,
          "2026-01-05T00:00:00.000Z",
        ],
      ] as const) {
        yield* writeTranscript({
          filePath,
          contents: `${encodeTranscriptRecord({ type: "session", version: 3, id: "pi", cwd })}\n`,
          mtimeMs: Date.parse(mtime),
        });
      }
      yield* writeTranscript({
        filePath: path.join(claudeEnvironmentHome, "projects", "-actual", "session.jsonl"),
        contents: claudeSessionLine(claudeWorkspace),
        mtimeMs: Date.parse("2026-01-01T00:00:00.000Z"),
      });
      yield* writeTranscript({
        filePath: path.join(
          codexEnvironmentHome,
          "sessions",
          "2026",
          "01",
          "01",
          "rollout-session.jsonl",
        ),
        contents: codexRolloutLine(codexWorkspace),
        mtimeMs: Date.parse("2026-01-02T00:00:00.000Z"),
      });

      const result = yield* runScan({
        claudeHomePath,
        codexHomePath,
        providerInstances: {
          [ProviderInstanceId.make("claudeAgent")]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            environment: [
              { name: "CLAUDE_CONFIG_DIR", value: claudeEnvironmentHome, sensitive: false },
            ],
            config: {},
          },
          [ProviderInstanceId.make("codex")]: {
            driver: ProviderDriverKind.make("codex"),
            environment: [{ name: "CODEX_HOME", value: codexEnvironmentHome, sensitive: false }],
            config: {},
          },
          [ProviderInstanceId.make("pi")]: {
            driver: ProviderDriverKind.make("pi"),
            enabled: true,
            environment: [
              { name: "PI_CODING_AGENT_DIR", value: piAgentDir, sensitive: false },
              { name: "PI_CODING_AGENT_SESSION_DIR", value: "", sensitive: false },
            ],
            config: {},
          },
          [ProviderInstanceId.make("pi-flat")]: {
            driver: ProviderDriverKind.make("pi"),
            enabled: true,
            environment: [
              { name: "PI_CODING_AGENT_SESSION_DIR", value: piSessionDir, sensitive: false },
            ],
            config: {},
          },
          [ProviderInstanceId.make("pi-home")]: {
            driver: ProviderDriverKind.make("pi"),
            enabled: true,
            environment: [
              { name: "HOME", value: piInstanceHome, sensitive: false },
              { name: "USERPROFILE", value: piInstanceHome, sensitive: false },
              { name: "PI_CODING_AGENT_DIR", value: "~/custom-pi", sensitive: false },
              { name: "PI_CODING_AGENT_SESSION_DIR", value: "", sensitive: false },
            ],
            config: {},
          },
        },
      });

      expect(result.candidates.map((candidate) => [candidate.path, candidate.sources])).toEqual([
        [piHomeWorkspace, ["pi"]],
        [piFlatWorkspace, ["pi"]],
        [piWorkspace, ["pi"]],
        [codexWorkspace, ["codex"]],
        [claudeWorkspace, ["claudeAgent"]],
      ]);
    }),
  );

  it.effect("does not scan provider instances disabled by the envelope or config", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { claudeHomePath, codexHomePath } = yield* makeSessionHomes;
      const envelopeDisabledHome = yield* makeTempDir("t3code-codex-disabled-envelope-");
      const configDisabledHome = yield* makeTempDir("t3code-codex-disabled-config-");
      const envelopeWorkspace = yield* makeTempDir("t3code-workspace-disabled-envelope-");
      const configWorkspace = yield* makeTempDir("t3code-workspace-disabled-config-");

      for (const [home, workspace, session] of [
        [envelopeDisabledHome, envelopeWorkspace, "envelope-disabled"],
        [configDisabledHome, configWorkspace, "config-disabled"],
      ] as const) {
        yield* writeTranscript({
          filePath: path.join(home, "sessions", "2026", "08", "24", `rollout-${session}.jsonl`),
          contents: codexRolloutLine(workspace),
          mtimeMs: Date.parse("2026-08-24T12:00:00.000Z"),
        });
      }

      const result = yield* runScan({
        claudeHomePath,
        codexHomePath,
        providerInstances: {
          [ProviderInstanceId.make("codex-envelope-disabled")]: {
            driver: ProviderDriverKind.make("codex"),
            enabled: false,
            config: { homePath: envelopeDisabledHome },
          },
          [ProviderInstanceId.make("codex-config-disabled")]: {
            driver: ProviderDriverKind.make("codex"),
            config: { enabled: false, homePath: configDisabledHome },
          },
        },
      });

      expect(result.candidates).toEqual([]);
    }),
  );
});

it.layer(NodeServices.layer)("scan excluded directories", (it) => {
  it.effect("drops candidates whose directory no longer exists", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { claudeHomePath, codexHomePath } = yield* makeSessionHomes;

      yield* writeTranscript({
        filePath: path.join(claudeHomePath, "projects", "-slug", "a.jsonl"),
        contents: claudeSessionLine(path.join(claudeHomePath, "does-not-exist")),
        mtimeMs: Date.parse("2026-01-01T00:00:00.000Z"),
      });

      const result = yield* runScan({ claudeHomePath, codexHomePath });

      expect(result.candidates).toEqual([]);
    }),
  );

  it.effect("excludes home, tmp, and T3 data dir until home is added as a project", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { claudeHomePath, codexHomePath } = yield* makeSessionHomes;
      const configBaseDir = yield* makeTempDir("t3code-scanner-base-");
      const workspace = yield* makeTempDir("t3code-workspace-");

      for (const [index, cwd] of [
        NodeOS.homedir(),
        NodeOS.tmpdir(),
        configBaseDir,
        workspace,
      ].entries()) {
        yield* writeTranscript({
          filePath: path.join(claudeHomePath, "projects", `-slug-${index}`, "session.jsonl"),
          contents: claudeTranscript(cwd, `00000000-0000-4000-8000-00000000000${index}`),
          mtimeMs: Date.parse("2026-01-01T00:00:00.000Z") + index,
        });
      }

      const result = yield* runScan({ claudeHomePath, codexHomePath, configBaseDir });

      expect(result.candidates.map((candidate) => candidate.path)).toEqual([workspace]);

      yield* TestClock.setTime(Date.parse("2026-01-02T00:00:00.000Z"));
      const explicitHome = {
        claudeHomePath,
        codexHomePath,
        configBaseDir,
        importedWorkspaceRoots: [NodeOS.homedir()],
      };
      const explicitResult = yield* runScan(explicitHome);
      expect(
        explicitResult.candidates.map((candidate) => [candidate.path, candidate.alreadyImported]),
      ).toEqual([
        [workspace, false],
        [NodeOS.homedir(), true],
      ]);
      const threads = yield* runRecentThreads({
        ...explicitHome,
        workspaceRoot: NodeOS.homedir(),
      });
      expect(threads.map((thread) => thread.providerSessionId)).toEqual([
        "00000000-0000-4000-8000-000000000000",
      ]);
    }),
  );

  it.effect("excludes T3-managed worktree sandboxes", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { claudeHomePath, codexHomePath } = yield* makeSessionHomes;
      const fileSystem = yield* FileSystem.FileSystem;

      const worktreeCwd = path.join(claudeHomePath, ".t3", "worktrees", "t3code", "wt-1");
      yield* fileSystem.makeDirectory(worktreeCwd, { recursive: true });
      yield* writeTranscript({
        filePath: path.join(claudeHomePath, "projects", "-slug", "a.jsonl"),
        contents: claudeSessionLine(worktreeCwd),
        mtimeMs: Date.parse("2026-01-01T00:00:00.000Z"),
      });

      const result = yield* runScan({ claudeHomePath, codexHomePath });

      expect(result.candidates).toEqual([]);
    }),
  );
});

it.layer(NodeServices.layer)("scan git worktrees", (it) => {
  it.effect("folds linked git worktrees into their checkout and reports real origins", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fileSystem = yield* FileSystem.FileSystem;
      const { claudeHomePath, codexHomePath } = yield* makeSessionHomes;
      const repo = yield* makeTempDir("t3code-workspace-repo-");
      const worktree = yield* makeTempDir("t3code-workspace-worktree-");
      const plain = yield* makeTempDir("t3code-workspace-plain-");
      const noRemote = yield* makeTempDir("t3code-workspace-noremote-");
      const submodule = yield* makeTempDir("t3code-workspace-submodule-");

      yield* fileSystem.makeDirectory(path.join(repo, ".git"));
      yield* fileSystem.writeFileString(
        path.join(repo, ".git", "config"),
        '[core]\n\tbare = false\n[remote "origin"]\n\turl = git@github.com:pingdotgg/t3code.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n',
      );
      const worktreeGitDir = path.join(repo, ".git", "worktrees", "wt");
      yield* fileSystem.makeDirectory(worktreeGitDir, { recursive: true });
      yield* fileSystem.writeFileString(path.join(worktreeGitDir, "commondir"), "../..\n");
      yield* fileSystem.writeFileString(path.join(worktree, ".git"), `gitdir: ${worktreeGitDir}\n`);
      yield* fileSystem.makeDirectory(path.join(noRemote, ".git"));
      yield* fileSystem.writeFileString(path.join(noRemote, ".git", "config"), "[core]\n");
      const submoduleGitDir = path.join(repo, ".git", "modules", "vendor");
      yield* fileSystem.makeDirectory(submoduleGitDir, { recursive: true });
      yield* fileSystem.writeFileString(
        path.join(submoduleGitDir, "config"),
        '[remote "origin"]\n\turl = ssh://gitlab.com/pingdotgg/libs/vendor.git\n',
      );
      yield* fileSystem.writeFileString(
        path.join(submodule, ".git"),
        `gitdir: ${submoduleGitDir}\n`,
      );
      // A repository whose sessions all ran in a linked worktree is still offered.
      const worktreeOnly = yield* makeTempDir("t3code-workspace-worktree-only-");
      const worktreeOnlyCheckout = yield* makeTempDir("t3code-workspace-worktree-only-wt-");
      const worktreeOnlyGitDir = path.join(worktreeOnly, ".git", "worktrees", "wt");
      yield* fileSystem.makeDirectory(worktreeOnlyGitDir, { recursive: true });
      yield* fileSystem.writeFileString(
        path.join(worktreeOnly, ".git", "config"),
        '[remote "origin"]\n\turl = git@github.com:pingdotgg/other.git\n',
      );
      yield* fileSystem.writeFileString(path.join(worktreeOnlyGitDir, "commondir"), "../..\n");
      yield* fileSystem.writeFileString(
        path.join(worktreeOnlyCheckout, ".git"),
        `gitdir: ${worktreeOnlyGitDir}\n`,
      );

      // Not offered: the config is unreadable, so the repository could be bare; and
      // the main checkout is reached through a symlink into T3's own state.
      const configBaseDir = yield* fileSystem.realPath(yield* makeTempDir("t3code-scanner-base-"));
      const links = yield* makeTempDir("t3code-workspace-links-");
      const unknown = yield* makeTempDir("t3code-workspace-unknown-");
      yield* fileSystem.makeDirectory(path.join(configBaseDir, "state-repo"));
      yield* fileSystem.symlink(path.join(configBaseDir, "state-repo"), path.join(links, "repo"));
      const hiddenCheckouts: Array<string> = [];
      for (const [main, config] of [
        [unknown, null],
        [path.join(links, "repo"), "[core]\n"],
      ] as const) {
        const gitDir = path.join(main, ".git", "worktrees", "wt");
        yield* fileSystem.makeDirectory(gitDir, { recursive: true });
        if (config !== null) {
          yield* fileSystem.writeFileString(path.join(main, ".git", "config"), config);
        }
        yield* fileSystem.writeFileString(path.join(gitDir, "commondir"), "../..\n");
        const checkout = yield* makeTempDir("t3code-workspace-hidden-wt-");
        yield* fileSystem.writeFileString(path.join(checkout, ".git"), `gitdir: ${gitDir}\n`);
        hiddenCheckouts.push(checkout);
      }

      const sessionDirectories = [
        repo,
        worktree,
        plain,
        noRemote,
        submodule,
        worktreeOnlyCheckout,
        ...hiddenCheckouts,
      ];
      for (const [index, cwd] of sessionDirectories.entries()) {
        yield* writeTranscript({
          filePath: path.join(claudeHomePath, "projects", `-slug-${index}`, "a.jsonl"),
          contents: claudeSessionLine(cwd),
          mtimeMs: Date.parse(`2026-01-0${index + 1}T00:00:00.000Z`),
        });
      }

      const result = yield* runScan({ claudeHomePath, codexHomePath, configBaseDir });

      expect(
        result.candidates.map((candidate) => ({
          path: candidate.path,
          git: candidate.git,
          threadCount: candidate.threadCount,
        })),
      ).toEqual([
        {
          path: worktreeOnly,
          git: { remoteKey: "github.com/pingdotgg/other", repository: "pingdotgg/other" },
          threadCount: 1,
        },
        {
          path: submodule,
          git: {
            remoteKey: "gitlab.com/pingdotgg/libs/vendor",
            repository: "pingdotgg/libs/vendor",
          },
          threadCount: 1,
        },
        { path: noRemote, git: { remoteKey: null, repository: null }, threadCount: 1 },
        { path: plain, git: null, threadCount: 1 },
        {
          path: repo,
          git: { remoteKey: "github.com/pingdotgg/t3code", repository: "pingdotgg/t3code" },
          threadCount: 2,
        },
      ]);
    }),
  );

  it.effect("offers bare-repository worktrees separately and imports only their own sessions", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fileSystem = yield* FileSystem.FileSystem;
      const nowMs = Date.parse("2026-08-24T12:00:00.000Z");
      yield* TestClock.setTime(nowMs);
      const { claudeHomePath, codexHomePath } = yield* makeSessionHomes;
      const configBaseDir = yield* makeTempDir("t3code-scanner-base-");
      const bare = yield* makeTempDir("t3code-workspace-bare-");
      const bareGitDir = path.join(bare, ".git");
      yield* fileSystem.makeDirectory(bareGitDir);
      yield* fileSystem.writeFileString(
        path.join(bareGitDir, "config"),
        '[core] bare = "true" ; bare repository\n[remote "origin"]\nurl = git@github.com:pingdotgg/t3code.git\n',
      );
      const dev = path.join(bare, "dev");
      const prod = path.join(bare, "prod");
      const managed = path.join(configBaseDir, "worktrees", "t3code", "sandbox");
      for (const [index, cwd] of [bare, dev, prod, managed].entries()) {
        if (cwd !== bare) {
          const gitDir = path.join(bareGitDir, "worktrees", path.basename(cwd));
          yield* fileSystem.makeDirectory(gitDir, { recursive: true });
          yield* fileSystem.writeFileString(path.join(gitDir, "commondir"), "../..\n");
          yield* fileSystem.makeDirectory(cwd, { recursive: true });
          yield* fileSystem.writeFileString(path.join(cwd, ".git"), `gitdir: ${gitDir}\n`);
        }
        yield* writeTranscript({
          filePath: path.join(
            codexHomePath,
            "sessions",
            "2026",
            "08",
            "24",
            `rollout-${index}.jsonl`,
          ),
          contents: [
            encodeTranscriptRecord({
              type: "session_meta",
              payload: { id: `session-${index}`, cwd },
            }),
            encodeTranscriptRecord({
              type: "event_msg",
              payload: { type: "user_message", message: `Work in ${cwd}` },
            }),
          ].join("\n"),
          mtimeMs: nowMs - index * 1_000,
        });
      }

      const input = { claudeHomePath, codexHomePath, configBaseDir };
      const result = yield* runScan(input);
      const git = { remoteKey: "github.com/pingdotgg/t3code", repository: "pingdotgg/t3code" };
      expect(
        result.candidates.map((candidate) => ({ path: candidate.path, git: candidate.git })),
      ).toEqual([
        { path: bare, git },
        { path: dev, git },
        { path: prod, git },
      ]);
      const threads = yield* runRecentThreads({ ...input, workspaceRoot: dev });
      expect(threads.map((thread) => thread.providerSessionId)).toEqual(["session-1"]);
      const managedThreads = yield* runRecentThreads({ ...input, workspaceRoot: managed });
      expect(managedThreads).toEqual([]);
    }),
  );

  it.effect("imports a checkout's sessions from the linked worktrees the scan counts", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const nowMs = Date.parse("2026-08-24T12:00:00.000Z");
      yield* TestClock.setTime(nowMs);
      const { claudeHomePath, codexHomePath } = yield* makeSessionHomes;
      const repo = yield* makeTempDir("t3code-workspace-repo-");
      const branch = "feat\u00a0";
      const worktree = path.join(repo, ".claude", "worktrees", "feature\u2028tools");
      yield* Effect.sync(() => {
        const git = (...args: string[]) =>
          NodeChildProcess.execFileSync("git", ["-C", repo, ...args], { stdio: "ignore" });
        git("init");
        git(
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.com",
          "-c",
          "commit.gpgsign=false",
          "commit",
          "--allow-empty",
          "-m",
          "Initial commit",
        );
        git("worktree", "add", "-b", branch, worktree);
      });

      for (const [index, [cwd, sessionId]] of [
        [repo, "at-root"],
        [worktree, "in-worktree"],
      ].entries()) {
        yield* writeTranscript({
          filePath: path.join(claudeHomePath, "projects", `-slug-${index}`, `${sessionId}.jsonl`),
          contents: `${JSON.stringify({
            type: "user",
            cwd,
            sessionId,
            message: { role: "user", content: "Fix the project" },
          })}\n${JSON.stringify({
            type: "assistant",
            sessionId,
            message: { role: "assistant", content: [{ type: "text", text: "Done" }] },
          })}\n`,
          mtimeMs: nowMs - (index + 1) * 60 * 60 * 1000,
        });
      }

      const input = { claudeHomePath, codexHomePath };
      const { candidates } = yield* runScan(input);
      expect(candidates.map(({ path, threadCount }) => ({ path, threadCount }))).toEqual([
        { path: repo, threadCount: 2 },
      ]);
      const outcomes = yield* runRecentThreadOutcomes({ ...input, workspaceRoot: repo });
      expect(
        outcomes.flatMap((outcome) =>
          outcome._tag === "Importable"
            ? [{ sessionId: outcome.thread.providerSessionId, worktree: outcome.worktree }]
            : [],
        ),
      ).toEqual([
        { sessionId: "at-root", worktree: null },
        { sessionId: "in-worktree", worktree: { path: worktree, branch } },
      ]);
    }),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "imports a whitespace-ending worktree apart from its trimmed sibling",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const nowMs = Date.parse("2026-08-24T12:00:00.000Z");
        yield* TestClock.setTime(nowMs);
        const claudeHomePath = yield* makeTempDir("t3code-claude-home-");
        const codexHomePath = yield* makeTempDir("t3code-codex-home-");
        const repo = yield* fs.realPath(yield* makeTempDir("t3code-workspace-repo-"));
        const worktree = path.join(repo, ".claude", "worktrees", "feature");
        yield* Effect.sync(() => {
          const git = (...args: string[]) =>
            NodeChildProcess.execFileSync("git", ["-C", repo, ...args], { stdio: "ignore" });
          git("init");
          git(
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "-c",
            "commit.gpgsign=false",
            "commit",
            "--allow-empty",
            "-m",
            "Initial commit",
          );
          git("worktree", "add", "-b", "feature", worktree);
          git("worktree", "add", "-b", "feature-spaced", `${worktree} `);
        });

        for (const [index, [cwd, sessionId]] of [
          [worktree, "in-worktree"],
          [`${worktree} `, "in-spaced-worktree"],
        ].entries()) {
          yield* writeTranscript({
            filePath: path.join(claudeHomePath, "projects", `-slug-${index}`, `${sessionId}.jsonl`),
            contents: `${JSON.stringify({
              type: "user",
              cwd,
              sessionId,
              message: { role: "user", content: "Fix the project" },
            })}\n${JSON.stringify({
              type: "assistant",
              sessionId,
              message: { role: "assistant", content: [{ type: "text", text: "Done" }] },
            })}\n`,
            mtimeMs: nowMs - (index + 1) * 60 * 60 * 1000,
          });
        }

        const input = { claudeHomePath, codexHomePath };
        const { candidates } = yield* runScan(input);
        expect(candidates.map(({ path, threadCount }) => ({ path, threadCount }))).toEqual([
          { path: repo, threadCount: 2 },
        ]);
        const outcomes = yield* runRecentThreadOutcomes({ ...input, workspaceRoot: repo });
        expect(
          outcomes.flatMap((outcome) =>
            outcome._tag === "Importable"
              ? [{ sessionId: outcome.thread.providerSessionId, worktree: outcome.worktree }]
              : [],
          ),
        ).toEqual([
          { sessionId: "in-worktree", worktree: { path: worktree, branch: "feature" } },
          {
            sessionId: "in-spaced-worktree",
            worktree: { path: `${worktree} `, branch: "feature-spaced" },
          },
        ]);
      }),
  );

  it.effect.skipIf(!reftableSupported)(
    "imports a reftable worktree's sessions on its checked-out branch",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const nowMs = Date.parse("2026-08-24T12:00:00.000Z");
        yield* TestClock.setTime(nowMs);
        const { claudeHomePath, codexHomePath } = yield* makeSessionHomes;
        const repo = yield* makeTempDir("t3code-workspace-repo-");
        const worktree = path.join(repo, ".claude", "worktrees", "feature");
        yield* Effect.sync(() => {
          const git = (...args: string[]) =>
            NodeChildProcess.execFileSync("git", ["-C", repo, ...args], { stdio: "ignore" });
          git("init", "--ref-format=reftable");
          git(
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "-c",
            "commit.gpgsign=false",
            "commit",
            "--allow-empty",
            "-m",
            "Initial commit",
          );
          git("worktree", "add", "-b", "feature", worktree);
        });
        yield* writeTranscript({
          filePath: path.join(claudeHomePath, "projects", "-slug", "in-worktree.jsonl"),
          contents: `${JSON.stringify({
            type: "user",
            cwd: worktree,
            sessionId: "in-worktree",
            message: { role: "user", content: "Fix the project" },
          })}\n${JSON.stringify({
            type: "assistant",
            sessionId: "in-worktree",
            message: { role: "assistant", content: [{ type: "text", text: "Done" }] },
          })}\n`,
          mtimeMs: nowMs - 60 * 60 * 1000,
        });

        const outcomes = yield* runRecentThreadOutcomes({
          claudeHomePath,
          codexHomePath,
          workspaceRoot: repo,
        });
        expect(
          outcomes.flatMap((outcome) => (outcome._tag === "Importable" ? [outcome.worktree] : [])),
        ).toEqual([{ path: worktree, branch: "feature" }]);
      }),
  );
});

it.layer(NodeServices.layer)("scan sandbox paths", (it) => {
  it.effect("excludes sandboxes under the configured worktrees dir without .t3 in the path", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { claudeHomePath, codexHomePath } = yield* makeSessionHomes;
      const configBaseDir = yield* makeTempDir("t3code-scanner-base-");
      const fileSystem = yield* FileSystem.FileSystem;

      const worktreeCwd = path.join(configBaseDir, "worktrees", "t3code", "wt-2");
      yield* fileSystem.makeDirectory(worktreeCwd, { recursive: true });
      yield* writeTranscript({
        filePath: path.join(claudeHomePath, "projects", "-slug", "a.jsonl"),
        contents: claudeSessionLine(worktreeCwd),
        mtimeMs: Date.parse("2026-01-01T00:00:00.000Z"),
      });

      const result = yield* runScan({ claudeHomePath, codexHomePath, configBaseDir });

      expect(result.candidates).toEqual([]);
    }),
  );

  it.effect("excludes sandboxes reached through a symlink into an aliased worktrees dir", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { claudeHomePath, codexHomePath } = yield* makeSessionHomes;
      const physicalBaseDir = yield* makeTempDir("t3code-scanner-base-");
      const linkParent = yield* makeTempDir("t3code-scanner-links-");
      const fileSystem = yield* FileSystem.FileSystem;
      const configBaseDir = path.join(linkParent, "config-alias");
      yield* fileSystem.symlink(physicalBaseDir, configBaseDir);

      const worktreeCwd = path.join(configBaseDir, "worktrees", "t3code", "wt-3");
      yield* fileSystem.makeDirectory(worktreeCwd, { recursive: true });
      const symlinkCwd = path.join(linkParent, "innocent-project");
      yield* fileSystem.symlink(worktreeCwd, symlinkCwd);
      yield* writeTranscript({
        filePath: path.join(claudeHomePath, "projects", "-slug", "a.jsonl"),
        contents: claudeSessionLine(symlinkCwd),
        mtimeMs: Date.parse("2026-01-01T00:00:00.000Z"),
      });

      const result = yield* runScan({ claudeHomePath, codexHomePath, configBaseDir });

      expect(result.candidates).toEqual([]);
    }),
  );

  it.effect("excludes sandboxes recorded by their real path when the base dir is a symlink", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fileSystem = yield* FileSystem.FileSystem;
      const { claudeHomePath, codexHomePath } = yield* makeSessionHomes;
      const realBaseDir = yield* fileSystem.realPath(yield* makeTempDir("t3code-scanner-base-"));
      const linkParent = yield* makeTempDir("t3code-scanner-links-");
      const configBaseDir = path.join(linkParent, "t3-home");
      yield* fileSystem.symlink(realBaseDir, configBaseDir);

      const worktreeCwd = path.join(realBaseDir, "worktrees", "t3code", "wt-4");
      yield* fileSystem.makeDirectory(worktreeCwd, { recursive: true });
      yield* writeTranscript({
        filePath: path.join(claudeHomePath, "projects", "-slug", "a.jsonl"),
        contents: claudeSessionLine(worktreeCwd),
        mtimeMs: Date.parse("2026-01-01T00:00:00.000Z"),
      });

      const result = yield* runScan({ claudeHomePath, codexHomePath, configBaseDir });

      expect(result.candidates).toEqual([]);
    }),
  );

  it.effect("offers an outside project reached through a link inside a symlinked base dir", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fileSystem = yield* FileSystem.FileSystem;
      const { claudeHomePath, codexHomePath } = yield* makeSessionHomes;
      const projectDir = yield* fileSystem.realPath(yield* makeTempDir("t3code-scanner-project-"));
      const realBaseDir = yield* fileSystem.realPath(yield* makeTempDir("t3code-scanner-base-"));
      const linkParent = yield* makeTempDir("t3code-scanner-links-");
      const configBaseDir = path.join(linkParent, "t3-home");
      yield* fileSystem.symlink(realBaseDir, configBaseDir);
      const projectLink = path.join(realBaseDir, "project-link");
      yield* fileSystem.symlink(projectDir, projectLink);
      yield* writeTranscript({
        filePath: path.join(claudeHomePath, "projects", "-slug", "a.jsonl"),
        contents: claudeSessionLine(projectLink),
        mtimeMs: Date.parse("2026-01-01T00:00:00.000Z"),
      });

      const result = yield* runScan({ claudeHomePath, codexHomePath, configBaseDir });

      expect(result.candidates.map(({ path, threadCount }) => ({ path, threadCount }))).toEqual([
        { path: projectLink, threadCount: 1 },
      ]);
    }),
  );
});

it.layer(NodeServices.layer)("discover transcript workspaces", (it) => {
  it.effect.each([".codex-global-state.json", ".codex-global-state.sqlite"])(
    "imports scratch Codex chats that Codex Desktop assigned to a local project in %s",
    (globalState) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const nowMs = Date.parse("2026-11-08T12:00:00.000Z");
        yield* TestClock.setTime(nowMs);
        const claudeHomePath = yield* makeTempDir("t3code-claude-home-");
        const codexHomePath = yield* makeTempDir("t3code-codex-home-");
        const homeDir = yield* makeTempDir("t3code-home-");
        const projectDir = path.join(homeDir, "code", "my-project");
        const scratchDir = path.join(homeDir, "Documents", "Codex", "2026-11-08", "new-chat");
        yield* fileSystem.makeDirectory(projectDir, { recursive: true });
        yield* fileSystem.makeDirectory(scratchDir, { recursive: true });

        const projectId = "local-project-1";
        const assignedId = "019a5f00-0000-7000-8000-00000000001a";
        const chats = [
          { id: assignedId, message: "Moved into the project" },
          { id: "019a5f00-0000-7000-8000-00000000001b", message: "Still has no project" },
        ];
        const rolloutPaths: Array<string> = [];
        for (const [index, chat] of chats.entries()) {
          const filePath = path.join(
            codexHomePath,
            "sessions",
            "2026",
            "11",
            "08",
            `rollout-2026-11-08T08-0${index}-00-${chat.id}.jsonl`,
          );
          rolloutPaths.push(filePath);
          yield* writeTranscript({
            filePath,
            contents: [
              encodeTranscriptRecord({
                type: "session_meta",
                payload: { id: chat.id, cwd: scratchDir },
              }),
              encodeTranscriptRecord({ type: "turn_context", payload: { cwd: scratchDir } }),
              encodeTranscriptRecord({
                type: "event_msg",
                payload: { type: "user_message", message: chat.message },
              }),
            ].join("\n"),
            mtimeMs: nowMs - 60_000 + index,
          });
        }
        // Codex Desktop keeps the assignment only in its global state, a JSON file until it moved to
        // SQLite; threads.project_id stays NULL.
        const settings = {
          "thread-project-assignments": { [assignedId]: { projectKind: "local", projectId } },
          "local-projects": { [projectId]: { rootPaths: [projectDir] } },
        };
        const globalStatePath = path.join(codexHomePath, globalState);
        if (globalState.endsWith(".json")) {
          yield* fileSystem.writeFileString(globalStatePath, JSON.stringify(settings));
        } else {
          // The JSON file stays behind after the move to SQLite and must not count any more.
          yield* fileSystem.writeFileString(
            path.join(codexHomePath, ".codex-global-state.json"),
            JSON.stringify({
              ...settings,
              "thread-project-assignments": {
                [chats[1]!.id]: { projectKind: "local", projectId },
              },
            }),
          );
          yield* Effect.sync(() => {
            const db = new NodeSqlite.DatabaseSync(globalStatePath);
            try {
              db.exec(`
              CREATE TABLE settings (
                scope TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL,
                PRIMARY KEY (scope, key)
              ) WITHOUT ROWID;
            `);
              const insert = db.prepare("INSERT INTO settings VALUES ('global', ?, ?)");
              for (const [key, value] of Object.entries(settings)) {
                insert.run(key, JSON.stringify(value));
              }
            } finally {
              db.close();
            }
          });
        }
        yield* Effect.sync(() => {
          const db = new NodeSqlite.DatabaseSync(path.join(codexHomePath, "state_5.sqlite"));
          try {
            db.exec(`
            CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL);
            CREATE TABLE project_roots (
              project_id TEXT NOT NULL,
              position INTEGER NOT NULL,
              path TEXT NOT NULL,
              PRIMARY KEY (project_id, position)
            );
            CREATE TABLE threads (
              id TEXT PRIMARY KEY,
              rollout_path TEXT NOT NULL,
              cwd TEXT NOT NULL,
              project_id TEXT
            );
          `);
            const insertThread = db.prepare("INSERT INTO threads VALUES (?, ?, ?, NULL)");
            for (const [index, chat] of chats.entries()) {
              insertThread.run(chat.id, rolloutPaths[index]!, scratchDir);
            }
          } finally {
            db.close();
          }
        });

        const result = yield* runScan({ claudeHomePath, codexHomePath }).pipe(
          Effect.provideService(HostProcess.HomeDirectory, homeDir),
        );
        expect(result.candidates.map(({ path, threadCount }) => ({ path, threadCount }))).toEqual([
          { path: projectDir, threadCount: 1 },
        ]);
        expect(result.candidates[0]?.lastActiveAt).toBe(
          DateTime.formatIso(DateTime.makeUnsafe(nowMs - 60_000)),
        );

        if (globalState.endsWith(".sqlite")) {
          // A store that exists but cannot be read must not bring the stale JSON file back.
          yield* Effect.acquireRelease(
            Effect.sync(() => {
              const db = new NodeSqlite.DatabaseSync(globalStatePath);
              db.exec("BEGIN EXCLUSIVE");
              return db;
            }),
            (db) => Effect.sync(() => db.close()),
          );
          const lockedResult = yield* runScan({ claudeHomePath, codexHomePath }).pipe(
            Effect.provideService(HostProcess.HomeDirectory, homeDir),
          );
          expect(lockedResult.candidates).toEqual([]);
        }
      }),
  );

  it.effect("finds the cwd on a later line when the first records carry none", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { claudeHomePath, codexHomePath } = yield* makeSessionHomes;
      const workspace = yield* makeTempDir("t3code-workspace-");

      const contents = `{"type":"file-history-snapshot","messageId":"m1"}\n{"type":"queue-operation","operation":"enqueue"}\n${claudeSessionLine(workspace)}`;
      yield* writeTranscript({
        filePath: path.join(claudeHomePath, "projects", "-slug", "a.jsonl"),
        contents,
        mtimeMs: Date.parse("2026-01-01T00:00:00.000Z"),
      });

      const result = yield* runScan({ claudeHomePath, codexHomePath });

      expect(result.candidates.map((candidate) => candidate.path)).toEqual([workspace]);
    }),
  );

  it.effect("attributes a Pi session only to its complete header workspace", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const nowMs = Date.parse("2026-01-01T00:00:00.000Z");
      yield* TestClock.setTime(nowMs);
      const { claudeHomePath, codexHomePath } = yield* makeSessionHomes;
      const piAgentDir = yield* makeTempDir("t3code-pi-agent-");
      const projects = yield* makeTempDir("t3code-projects-");
      const workspace = path.join(projects, "session-workspace");
      const otherWorkspace = path.join(projects, "other-workspace");
      yield* fileSystem.makeDirectory(workspace);
      yield* fileSystem.makeDirectory(otherWorkspace);
      const header = { type: "session", version: 3, id: "pi-session" };

      yield* writeTranscript({
        filePath: path.join(piAgentDir, "sessions", "--workspace--", "pi-session.jsonl"),
        contents: [
          encodeTranscriptRecord({ ...header, cwd: otherWorkspace }).slice(0, -1),
          encodeTranscriptRecord({
            type: "message",
            id: "prompt",
            parentId: null,
            cwd: otherWorkspace,
            timestamp: "2026-01-01T00:00:00.000Z",
            message: { role: "user", content: "Review this project" },
          }),
          // An invalid timestamp fails record decoding but must not hide the workspace.
          encodeTranscriptRecord({ ...header, cwd: workspace, timestamp: null }),
        ].join("\n"),
        mtimeMs: nowMs,
      });

      const result = yield* runScan({ claudeHomePath, codexHomePath, piAgentDir });
      const threads = yield* runRecentThreads({
        claudeHomePath,
        codexHomePath,
        piAgentDir,
        workspaceRoot: workspace,
      });

      expect(result.candidates.map((candidate) => path.relative(projects, candidate.path))).toEqual(
        ["session-workspace"],
      );
      expect(threads).toMatchObject([{ providerSessionId: "pi-session" }]);
    }),
  );

  it.effect("reads a complete transcript record at the exact chunk boundary", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { claudeHomePath, codexHomePath } = yield* makeSessionHomes;
      const workspace = yield* makeTempDir("t3code-workspace-");
      const record = claudeSessionLine(workspace).split("\n")[0]!;
      const prefix = '{"padding":"';
      const suffix = `",${record.slice(1)}`;
      const contents = `${prefix}${"x".repeat(32 * 1024 - prefix.length - suffix.length)}${suffix}`;

      yield* writeTranscript({
        filePath: path.join(claudeHomePath, "projects", "-exact", "session.jsonl"),
        contents,
        mtimeMs: Date.parse("2026-01-01T00:00:00.000Z"),
      });

      const result = yield* runScan({ claudeHomePath, codexHomePath });

      expect(contents).toHaveLength(32 * 1024);
      expect(result.candidates.map((candidate) => candidate.path)).toEqual([workspace]);
    }),
  );

  it.effect("reads cwds from short records exactly as the streaming reader does", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const claudeHomePath = yield* makeTempDir("t3code-claude-home-");
      const codexHomePath = yield* makeTempDir("t3code-codex-home-");
      const prefix = "t3code-workspace-";
      const { firstKey, lastKey, noisy, budgeted, overBudget } = yield* Effect.all({
        firstKey: makeTempDir(prefix),
        lastKey: makeTempDir(prefix),
        noisy: makeTempDir(prefix),
        budgeted: makeTempDir(prefix),
        overBudget: makeTempDir(prefix),
      });
      const transcripts = {
        duplicate: `{"cwd":${JSON.stringify(firstKey)},"cwd":${JSON.stringify(lastKey)}}\n`,
        noisy: `\nnot json\n{"type":"summary"}\r\n${claudeSessionLine(noisy)}`,
        // Blank lines count toward the 1,000 records read from one transcript.
        budgeted: `${"{}\n\n".repeat(499)}{}\n${claudeSessionLine(budgeted)}`,
        overBudget: `${"{}\n\n".repeat(500)}${claudeSessionLine(overBudget)}`,
      };
      for (const [name, contents] of Object.entries(transcripts)) {
        yield* writeTranscript({
          filePath: path.join(claudeHomePath, "projects", `-${name}`, "a.jsonl"),
          contents,
          mtimeMs: Date.parse("2026-01-01T00:00:00.000Z"),
        });
      }

      const result = yield* runScan({ claudeHomePath, codexHomePath });

      expect(result.candidates.map((candidate) => candidate.path).toSorted()).toEqual(
        [firstKey, noisy, budgeted].toSorted(),
      );
      expect(result.truncated).toBe(true);
    }),
  );

  it.effect("skips malformed transcripts without failing the scan", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { claudeHomePath, codexHomePath } = yield* makeSessionHomes;
      const workspace = yield* makeTempDir("t3code-workspace-");

      yield* writeTranscript({
        filePath: path.join(claudeHomePath, "projects", "-broken", "a.jsonl"),
        contents: "not json at all\n",
        mtimeMs: Date.parse("2026-05-01T00:00:00.000Z"),
      });
      yield* writeTranscript({
        filePath: path.join(claudeHomePath, "projects", "-no-cwd", "a.jsonl"),
        contents: `{"type":"summary"}\n`,
        mtimeMs: Date.parse("2026-05-02T00:00:00.000Z"),
      });
      yield* writeTranscript({
        filePath: path.join(claudeHomePath, "projects", "-good", "a.jsonl"),
        contents: claudeSessionLine(workspace),
        mtimeMs: Date.parse("2026-05-03T00:00:00.000Z"),
      });

      const result = yield* runScan({ claudeHomePath, codexHomePath });

      expect(result.candidates).toEqual([
        {
          path: workspace,
          title: path.basename(workspace),
          sources: ["claudeAgent"],
          threadCount: 1,
          lastActiveAt: "2026-05-03T00:00:00.000Z",
          alreadyImported: false,
          git: null,
        },
      ]);
    }),
  );

  it.effect("keeps Codex rollout cwds when the Codex state database is unreadable", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { claudeHomePath, codexHomePath } = yield* makeSessionHomes;
      const workspace = yield* makeTempDir("t3code-workspace-");
      yield* writeTranscript({
        filePath: path.join(
          codexHomePath,
          "sessions",
          "2026",
          "05",
          "03",
          "rollout-2026-05-03T00-00-00-019a5f00-0000-7000-8000-00000000000a.jsonl",
        ),
        contents: codexRolloutLine(workspace),
        mtimeMs: Date.parse("2026-05-03T00:00:00.000Z"),
      });
      yield* fileSystem.writeFileString(
        path.join(codexHomePath, "state_5.sqlite"),
        "not a database",
      );

      const result = yield* runScan({ claudeHomePath, codexHomePath });

      expect(result.candidates.map(({ path, threadCount }) => ({ path, threadCount }))).toEqual([
        { path: workspace, threadCount: 1 },
      ]);
    }),
  );
  it.effect("discovers projects whose Codex rollouts are zstd-compressed", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { claudeHomePath, codexHomePath } = yield* makeSessionHomes;
      const workspace = yield* makeTempDir("t3code-workspace-");
      yield* writeCompressedTranscript({
        filePath: path.join(
          codexHomePath,
          "sessions",
          "2026",
          "05",
          "03",
          "rollout-2026-05-03T00-00-00-019a5f00-0000-7000-8000-00000000000b.jsonl.zst",
        ),
        contents: codexRolloutLine(workspace),
        mtimeMs: Date.parse("2026-05-03T00:00:00.000Z"),
      });

      const result = yield* runScan({ claudeHomePath, codexHomePath });

      expect(result.candidates.map(({ path, threadCount }) => ({ path, threadCount }))).toEqual([
        { path: workspace, threadCount: 1 },
      ]);
    }),
  );
});

it("titles a Claude import after the prompt, not the IDE context sent with it", () => {
  const opened =
    "<ide_opened_file>The user opened the file /fixture/src/app.ts in the IDE. This may or may not be related to the current task.</ide_opened_file>";
  const selection =
    "<ide_selection>The user selected the lines 1 to 2 from /fixture/src/app.ts:\nconst a = 1;\n\nThis may or may not be related to the current task.</ide_selection>";
  const thread = AgentSessionScanner.parseAgentSessionTranscript({
    contents: [
      encodeTranscriptRecord({
        type: "user",
        sessionId: "claude-session",
        message: {
          role: "user",
          content: [
            { type: "text", text: opened },
            { type: "text", text: selection },
            { type: "text", text: "Rename the fixture constant." },
          ],
        },
      }),
      encodeTranscriptRecord({ type: "assistant", message: { content: "Fixture answer" } }),
    ].join("\n"),
    source: "claudeAgent",
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    fallbackSessionId: "fallback",
    lastActiveAtMs: Date.parse("2026-08-24T12:00:00.000Z"),
  });
  expect(thread?.title).toBe("Rename the fixture constant.");
});

it("uses the request as the Pi import title after expanded files or skills", () => {
  const skill =
    '<skill name="fixture-review" location="/fixture/skills/fixture-review/SKILL.md">\nReferences are relative to /fixture/skills/fixture-review.\n\nReview the fixture.\n</skill>';
  const parse = (prompt: string) =>
    AgentSessionScanner.parseAgentSessionTranscript({
      contents: [
        encodeTranscriptRecord({ type: "session", id: "pi-session" }),
        encodeTranscriptRecord({ type: "message", message: { role: "user", content: prompt } }),
        encodeTranscriptRecord({
          type: "message",
          message: { role: "assistant", content: [{ type: "text", text: "Fixture answer" }] },
        }),
      ].join("\n"),
      source: "pi",
      providerInstanceId: ProviderInstanceId.make("pi"),
      fallbackSessionId: "fallback",
      lastActiveAtMs: Date.parse("2026-08-24T12:00:00.000Z"),
    });
  expect(parse(`${skill}\n\nRename the fixture constant.`)?.title).toBe(
    "Rename the fixture constant.",
  );
  expect(parse(skill)?.title).toBe("/skill:fixture-review");

  const prompt = [
    '<file name="/demo/build.log">',
    "error TS2322 near <file>",
    "</file>",
    '<file name="/demo/shot.png"></file>',
    "Why did the build fail?",
    "<file>\nexample\n</file>",
  ].join("\n");
  const thread = parse(prompt);
  expect(thread?.title).toBe("Why did the build fail?");
  expect(thread?.messages[0]?.text).toBe(prompt);
});

it.layer(NodeServices.layer)("recent Codex rollouts", (it) => {
  it.effect(
    "imports a rewound Codex thread from its rewound rollout when both have the same mtime",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const nowMs = Date.parse("2026-08-24T12:00:00.000Z");
        yield* TestClock.setTime(nowMs);
        const claudeHomePath = yield* makeTempDir("t3code-claude-home-");
        const codexHomePath = yield* makeTempDir("t3code-codex-home-");
        const workspaceRoot = yield* makeTempDir("t3code-workspace-");
        const dir = path.join(codexHomePath, "sessions", "2026", "08", "24");
        const id = "019a0000-0000-7000-8000-000000000001";
        // A copy or a coarse-timestamp filesystem can give both rollouts the same mtime.
        for (const [name, message] of [
          [`rollout-2026-08-24T10-00-00-${id}.jsonl`, "Original prompt"],
          [
            `rollout-2026-08-24T11-00-00-${id}_019a0000-0000-7000-8000-000000000100.jsonl`,
            "Prompt after the rewind",
          ],
        ] as const) {
          yield* writeTranscript({
            filePath: path.join(dir, name),
            contents: [
              encodeTranscriptRecord({
                type: "session_meta",
                payload: { id, cwd: workspaceRoot },
              }),
              encodeTranscriptRecord({
                type: "event_msg",
                payload: { type: "user_message", message },
              }),
            ].join("\n"),
            mtimeMs: nowMs - 1000,
          });
        }

        const threads = yield* runRecentThreads({ claudeHomePath, codexHomePath, workspaceRoot });
        expect(threads.map((thread) => thread.messages.map((message) => message.text))).toEqual([
          ["Prompt after the rewind"],
        ]);
      }),
  );
});

it("titles a Codex session whose attached image could not be read after the prompt text", () => {
  const thread = AgentSessionScanner.parseAgentSessionTranscript({
    contents: [
      encodeTranscriptRecord({ type: "session_meta", payload: { id: "codex-session" } }),
      // `codex exec -i shot.png` with a missing file records the read error in place of the image.
      encodeTranscriptRecord({
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [
            {
              type: "input_text",
              text: "Codex could not read the local image at `/tmp/project/shot.png`: No such file or directory (os error 2)",
            },
            { type: "input_text", text: "Why is this button red?" },
          ],
        },
      }),
      encodeTranscriptRecord({
        type: "event_msg",
        payload: { type: "user_message", message: "Why is this button red?" },
      }),
    ].join("\n"),
    source: "codex",
    providerInstanceId: ProviderInstanceId.make("codex"),
    fallbackSessionId: "fallback",
    lastActiveAtMs: Date.parse("2026-08-25T08:00:00.000Z"),
  });

  expect(thread?.title).toBe("Why is this button red?");
});
