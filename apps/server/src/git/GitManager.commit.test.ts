// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { expect } from "vite-plus/test";
import {
  type GitActionProgressEvent,
  type ModelSelection,
  DEFAULT_SERVER_SETTINGS,
  EventId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  TextGenerationError,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import {
  makeTempDir,
  runGit,
  makeRepo,
  describeGitManager,
} from "./GitManager.repository.testkit.ts";
import { runStackedAction, makeManager } from "./GitManager.testkit.ts";

describeGitManager({
  "commit and staging": [
    (it) =>
      it.effect("commits nothing when the checkout moves while the message is generated", () =>
        Effect.gen(function* () {
          const repoDir = yield* makeRepo();
          yield* runGit(repoDir, ["branch", "feature/moved"]);
          const tip = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
          NodeFS.writeFileSync(NodePath.join(repoDir, "moved.txt"), "moved\n");

          const { manager } = yield* makeManager({
            textGeneration: {
              generateCommitMessage: () =>
                Effect.sync(() => {
                  NodeChildProcess.execFileSync("git", ["switch", "--quiet", "feature/moved"], {
                    cwd: repoDir,
                  });
                  return { subject: "Moved change", body: "" };
                }),
            },
          });
          const error = yield* runStackedAction(manager, {
            cwd: repoDir,
            action: "commit_push",
            expectedBranch: "main",
          }).pipe(Effect.flip);

          expect(error.message).toContain(`main is no longer checked out at ${repoDir}.`);
          for (const branch of ["main", "feature/moved"]) {
            expect((yield* runGit(repoDir, ["rev-parse", branch])).stdout.trim()).toBe(tip);
          }
          expect((yield* runGit(repoDir, ["diff", "--cached", "--name-only"])).stdout.trim()).toBe(
            "",
          );
        }),
      ),

    (it) =>
      it.effect("creates a commit when working tree is dirty", () =>
        Effect.gen(function* () {
          const repoDir = yield* makeRepo();
          NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "hello\nworld\n");
          let generatedPolicy: TextGeneration.CommitMessageGenerationInput["policy"] = undefined;

          const { manager } = yield* makeManager({
            serverSettings: {
              sourceControlWritingStyle: {
                mode: "custom" as const,
                customInstructions: "Use a direct tone.",
              },
            },
            textGeneration: {
              generateCommitMessage: (input) => {
                generatedPolicy = input.policy;
                return Effect.succeed({ subject: "Implement stacked git actions", body: "" });
              },
            },
          });
          const result = yield* runStackedAction(manager, {
            cwd: repoDir,
            action: "commit",
          });

          expect(result.branch.status).toBe("skipped_not_requested");
          expect(result.commit.status).toBe("created");
          expect(result.push.status).toBe("skipped_not_requested");
          expect(result.pr.status).toBe("skipped_not_requested");
          expect(generatedPolicy).toMatchObject({ commitInstructions: "Use a direct tone." });
          expect(result.toast).toMatchObject({
            description: "Implement stacked git actions",
            cta: {
              kind: "run_action",
              label: "Push",
              action: {
                kind: "push",
              },
            },
          });
          expect(result.toast.title).toMatch(/^Committed [0-9a-f]{7}$/);
          expect(
            yield* runGit(repoDir, ["log", "-1", "--pretty=%s"]).pipe(
              Effect.map((result) => result.stdout.trim()),
            ),
          ).toBe("Implement stacked git actions");
        }),
      ),

    (it) =>
      it.effect("stages the worktree once for a typed commit message", () =>
        Effect.gen(function* () {
          const repoDir = yield* makeRepo();
          NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "typed\n");
          const gitCommands: string[] = [];
          const { manager } = yield* makeManager({ gitCommands });

          const created = yield* runStackedAction(manager, {
            cwd: repoDir,
            action: "commit",
            commitMessage: "Typed subject\n\nTyped body",
          });

          expect(created.commit).toMatchObject({ status: "created", subject: "Typed subject" });
          expect(gitCommands.filter((args) => args.endsWith("add -A"))).toHaveLength(1);
          expect((yield* runGit(repoDir, ["log", "-1", "--pretty=%B"])).stdout.trim()).toBe(
            "Typed subject\n\nTyped body",
          );

          // Status shows the staged change, but staging the reverted worktree leaves nothing.
          NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "staged\n");
          yield* runGit(repoDir, ["add", "README.md"]);
          NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "typed\n");
          const head = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout;

          const skipped = yield* runStackedAction(manager, {
            cwd: repoDir,
            action: "commit",
            commitMessage: "Nothing to commit",
          });

          expect(skipped.commit.status).toBe("skipped_no_changes");
          expect((yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout).toBe(head);
          expect((yield* runGit(repoDir, ["show", ":README.md"])).stdout).toBe("staged\n");

          // A generated message already checked a scratch index, so staging again stays at two.
          NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "generated\n");
          gitCommands.length = 0;
          const generated = yield* runStackedAction(manager, { cwd: repoDir, action: "commit" });
          expect(generated.commit.status).toBe("created");
          expect(gitCommands.filter((args) => args.endsWith("add -A"))).toHaveLength(2);
        }),
      ),
  ],

  "commit message formatting": [
    (it) =>
      it.effect(
        "truncates commit subjects, toast descriptions, and hook output without splitting an emoji",
        () =>
          Effect.gen(function* () {
            const repoDir = yield* makeRepo();
            yield* runGit(repoDir, ["config", "core.hooksPath", ".git/hooks"]);
            NodeFS.mkdirSync(NodePath.join(repoDir, ".git", "hooks"), { recursive: true });
            NodeFS.writeFileSync(
              NodePath.join(repoDir, ".git", "hooks", "pre-commit"),
              `#!/bin/sh\nprintf '%s\\n' '${"a".repeat(499)}😀bbbb'\n`,
              { mode: 0o755 },
            );
            NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "split emoji\n");
            const { manager } = yield* makeManager({
              textGeneration: {
                generateCommitMessage: () =>
                  Effect.succeed({ subject: `${"a".repeat(71)}😀bb`, body: "" }),
              },
            });
            const events: GitActionProgressEvent[] = [];

            const split = yield* runStackedAction(
              manager,
              {
                cwd: repoDir,
                action: "commit",
                commitMessage: `${"a".repeat(68)}😀bbbb`,
              },
              {
                actionId: "action-emoji-toast",
                progressReporter: {
                  publish: (event) =>
                    Effect.sync(() => {
                      events.push(event);
                    }),
                },
              },
            );

            expect(split.toast.description).toBe(`${"a".repeat(68)}...`);
            const hookLines = events
              .filter(
                (event): event is Extract<GitActionProgressEvent, { kind: "hook_output" }> =>
                  event.kind === "hook_output",
              )
              .map((event) => event.text);
            expect(hookLines).toContain("a".repeat(499));

            NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "whole emoji\n");
            const intact = yield* runStackedAction(manager, {
              cwd: repoDir,
              action: "commit",
              commitMessage: `${"a".repeat(67)}😀bbbb`,
            });

            expect(intact.toast.description).toBe(`${"a".repeat(67)}😀...`);

            NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "generated emoji\n");
            const generated = yield* runStackedAction(manager, { cwd: repoDir, action: "commit" });

            expect(generated.commit.subject).toBe("a".repeat(71));
            expect(generated.toast.description).toBe("a".repeat(71));
          }),
      ),

    (it) =>
      it.effect(
        "truncates toast descriptions and hook output without cutting a combining mark off its letter",
        () =>
          Effect.gen(function* () {
            const repoDir = yield* makeRepo();
            yield* runGit(repoDir, ["config", "core.hooksPath", ".git/hooks"]);
            NodeFS.mkdirSync(NodePath.join(repoDir, ".git", "hooks"), { recursive: true });
            NodeFS.writeFileSync(
              NodePath.join(repoDir, ".git", "hooks", "pre-commit"),
              `#!/bin/sh\nprintf '%s\\n' '${"a".repeat(499)}e\u0301bbbb'\n`,
              { mode: 0o755 },
            );
            NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "split mark\n");
            const { manager } = yield* makeManager();
            const events: GitActionProgressEvent[] = [];

            const result = yield* runStackedAction(
              manager,
              {
                cwd: repoDir,
                action: "commit",
                commitMessage: `${"a".repeat(68)}e\u0301bbbb`,
              },
              {
                actionId: "action-mark-toast",
                progressReporter: {
                  publish: (event) =>
                    Effect.sync(() => {
                      events.push(event);
                    }),
                },
              },
            );

            expect(result.toast.description).toBe(`${"a".repeat(68)}...`);
            const hookLines = events
              .filter(
                (event): event is Extract<GitActionProgressEvent, { kind: "hook_output" }> =>
                  event.kind === "hook_output",
              )
              .map((event) => event.text);
            expect(hookLines).toContain("a".repeat(499));

            // Myanmar KA plus vowel sign AA: Intl.Segmenter puts a boundary between them.
            NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "split spacing mark\n");
            const spacing = yield* runStackedAction(manager, {
              cwd: repoDir,
              action: "commit",
              commitMessage: `${"a".repeat(68)}\u1000\u102Bbbbb`,
            });

            expect(spacing.toast.description).toBe(`${"a".repeat(68)}...`);
          }),
      ),

    (it) =>
      it.effect(
        "truncates a typed commit subject without cutting a mark outside the BMP off its letter",
        () =>
          Effect.gen(function* () {
            // Chakma KAA plus vowel sign A: both letter and mark are two code units each.
            const syllable = "\u{11107}\u{11127}";
            const repoDir = yield* makeRepo();
            NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "astral mark\n");
            const { manager } = yield* makeManager();

            const result = yield* runStackedAction(manager, {
              cwd: repoDir,
              action: "commit",
              commitMessage: `${"a".repeat(67)}${syllable}bbbb`,
            });

            expect(result.toast.description).toBe(`${"a".repeat(67)}...`);
          }),
      ),

    (it) =>
      it.effect("truncates a typed commit subject and hook output without splitting a flag", () =>
        Effect.gen(function* () {
          const flag = "\uD83C\uDDEF\uD83C\uDDF5";
          const repoDir = yield* makeRepo();
          yield* runGit(repoDir, ["config", "core.hooksPath", ".git/hooks"]);
          NodeFS.mkdirSync(NodePath.join(repoDir, ".git", "hooks"), { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(repoDir, ".git", "hooks", "pre-commit"),
            `#!/bin/sh\nprintf '%s\\n' '${"a".repeat(498)}${flag}bbbb'\n`,
            { mode: 0o755 },
          );
          NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "split flag\n");
          const { manager } = yield* makeManager();
          const events: GitActionProgressEvent[] = [];

          const split = yield* runStackedAction(
            manager,
            {
              cwd: repoDir,
              action: "commit",
              commitMessage: `${"a".repeat(67)}${flag}bbbb`,
            },
            {
              actionId: "action-flag-toast",
              progressReporter: {
                publish: (event) =>
                  Effect.sync(() => {
                    events.push(event);
                  }),
              },
            },
          );

          expect(split.toast.description).toBe(`${"a".repeat(67)}...`);
          const hookLines = events
            .filter(
              (event): event is Extract<GitActionProgressEvent, { kind: "hook_output" }> =>
                event.kind === "hook_output",
            )
            .map((event) => event.text);
          expect(hookLines).toContain("a".repeat(498));

          NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "whole flag\n");
          const intact = yield* runStackedAction(manager, {
            cwd: repoDir,
            action: "commit",
            commitMessage: `${"a".repeat(65)}${flag}bbbb`,
          });

          expect(intact.toast.description).toBe(`${"a".repeat(65)}${flag}...`);
        }),
      ),

    (it) =>
      it.effect("truncates a typed commit subject without splitting a joined emoji", () =>
        Effect.gen(function* () {
          const technologist = "👩‍💻";
          const repoDir = yield* makeRepo();
          NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "split joined emoji\n");
          const { manager } = yield* makeManager();

          const split = yield* runStackedAction(manager, {
            cwd: repoDir,
            action: "commit",
            commitMessage: `${"a".repeat(67)}${technologist}bbbb`,
          });

          expect(split.toast.description).toBe(`${"a".repeat(67)}...`);

          NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "whole joined emoji\n");
          const intact = yield* runStackedAction(manager, {
            cwd: repoDir,
            action: "commit",
            commitMessage: `${"a".repeat(64)}${technologist}bbbb`,
          });

          expect(intact.toast.description).toBe(`${"a".repeat(64)}${technologist}...`);
        }),
      ),

    (it) =>
      it.effect("lowercases a capitalized Conventional Commits description", () =>
        Effect.gen(function* () {
          const repoDir = yield* makeRepo();
          const subjects = ["ci: Run E2E on pull requests", "feat(web)!: A new layout"];
          const queued = [...subjects];

          const { manager } = yield* makeManager({
            serverSettings: {
              sourceControlWritingStyle: { mode: "conventional_commits" as const },
            },
            textGeneration: {
              generateCommitMessage: () =>
                Effect.succeed({ subject: queued.shift() ?? "", body: "" }),
            },
          });

          const committed: Array<string> = [];
          for (const [index] of subjects.entries()) {
            NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), `change ${index}\n`);
            yield* runStackedAction(manager, { cwd: repoDir, action: "commit" });
            committed.push((yield* runGit(repoDir, ["log", "-1", "--pretty=%s"])).stdout.trim());
          }

          expect(committed).toEqual(["ci: run E2E on pull requests", "feat(web)!: a new layout"]);
        }),
      ),
  ],

  "commit message generation": [
    (it) =>
      it.effect("includes CLAUDE.md for Claude writers only when it differs from AGENTS.md", () =>
        Effect.gen(function* () {
          const repoDir = yield* makeRepo();
          NodeFS.writeFileSync(NodePath.join(repoDir, "AGENTS.md"), "Use imperative subjects.\n");
          NodeFS.copyFileSync(
            NodePath.join(repoDir, "AGENTS.md"),
            NodePath.join(repoDir, "CLAUDE.md"),
          );
          NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "hello\n");
          const commitInstructions: Array<string | undefined> = [];

          const { manager } = yield* makeManager({
            serverSettings: {
              textGenerationModelSelection: {
                instanceId: ProviderInstanceId.make("claudeAgent"),
                model: "claude-sonnet-4-5",
              },
            },
            textGeneration: {
              generateCommitMessage: (input) => {
                commitInstructions.push(input.policy?.commitInstructions);
                return Effect.succeed({ subject: "Update readme", body: "" });
              },
            },
          });

          yield* runStackedAction(manager, { cwd: repoDir, action: "commit" });

          NodeFS.writeFileSync(
            NodePath.join(repoDir, "CLAUDE.md"),
            "Mention the Claude provider.\n",
          );
          NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "hello again\n");
          yield* runStackedAction(manager, { cwd: repoDir, action: "commit" });

          expect(commitInstructions[0]).toContain("Local AGENTS.md:\nUse imperative subjects.");
          expect(commitInstructions[0]).not.toContain("Local CLAUDE.md:");
          expect(commitInstructions[1]).toContain("Local CLAUDE.md:\nMention the Claude provider.");
        }),
      ),

    (it) =>
      it.effect("keeps signature output out of recent commit subjects", () =>
        Effect.gen(function* () {
          const repoDir = yield* makeRepo();
          const signingKey = NodePath.join(yield* makeTempDir("t3code-git-signing-key-"), "key");
          NodeChildProcess.execFileSync("ssh-keygen", [
            "-q",
            "-t",
            "ed25519",
            "-N",
            "",
            "-f",
            signingKey,
          ]);
          yield* runGit(repoDir, ["config", "gpg.format", "ssh"]);
          // A global signer such as 1Password's cannot use the fixture's generated key.
          yield* runGit(repoDir, ["config", "gpg.ssh.program", "ssh-keygen"]);
          yield* runGit(repoDir, ["config", "user.signingkey", `${signingKey}.pub`]);
          yield* runGit(repoDir, ["config", "log.showSignature", "true"]);
          yield* runGit(repoDir, ["commit", "--amend", "-S", "--no-edit"]);
          NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "hello again\n");
          let commitInstructions: string | undefined;

          const { manager } = yield* makeManager({
            textGeneration: {
              generateCommitMessage: (input) => {
                commitInstructions = input.policy?.commitInstructions;
                return Effect.succeed({ subject: "Update readme", body: "" });
              },
            },
          });

          yield* runStackedAction(manager, { cwd: repoDir, action: "commit" });

          expect(commitInstructions).toMatch(
            /Recent commit subjects from this repository:\nInitial commit$/,
          );
        }),
      ),

    (it) =>
      it.effect("falls back when the dedicated source control writer is unavailable", () =>
        Effect.gen(function* () {
          const repoDir = yield* makeRepo();
          NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "hello\nworld\n");
          const missingInstanceId = ProviderInstanceId.make("missing_writer");
          let generatedModelSelection:
            | TextGeneration.CommitMessageGenerationInput["modelSelection"]
            | undefined;

          const { manager } = yield* makeManager({
            serverSettings: {
              providerInstances: {
                [missingInstanceId]: {
                  driver: ProviderDriverKind.make("missing-driver"),
                  config: {},
                },
              },
              sourceControlWriterModelSelection: {
                instanceId: missingInstanceId,
                model: "missing-model",
              },
            },
            textGeneration: {
              generateCommitMessage: (input) => {
                generatedModelSelection = input.modelSelection;
                return Effect.succeed({ subject: "Use the available writer", body: "" });
              },
            },
          });

          yield* runStackedAction(manager, {
            cwd: repoDir,
            action: "commit",
          });

          expect(generatedModelSelection).toEqual(
            DEFAULT_SERVER_SETTINGS.textGenerationModelSelection,
          );
        }),
      ),

    (it) =>
      it.effect("uses an explicit project's provider settings for generated commit text", () =>
        Effect.gen(function* () {
          const repoDir = yield* makeRepo();
          NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "hello\nproject\n");
          const projectId = ProjectId.make("project:git-action-settings");
          const disabledInstanceId =
            DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.instanceId;
          let generatedModelSelection:
            | TextGeneration.CommitMessageGenerationInput["modelSelection"]
            | undefined;

          const { manager } = yield* makeManager({
            serverSettings: {
              projectSettingsOverrides: {
                [projectId]: {
                  providerInstances: { [disabledInstanceId]: { enabled: false } },
                },
              },
            },
            textGeneration: {
              generateCommitMessage: (input) => {
                generatedModelSelection = input.modelSelection;
                return Effect.succeed({ subject: "Use the project writer", body: "" });
              },
            },
          });

          yield* manager.runStackedAction({
            actionId: "test-project-action-settings",
            cwd: repoDir,
            action: "commit",
            projectId,
          });

          expect(generatedModelSelection?.instanceId).toBe(ProviderInstanceId.make("claudeAgent"));
        }),
      ),

    (it) =>
      it.effect("prefers a V2-native thread's project settings over an explicit project", () =>
        Effect.gen(function* () {
          const repoDir = yield* makeRepo();
          NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "hello\nproject\n");
          const projectId = ProjectId.make("project:git-settings");
          const threadId = ThreadId.make("thread:git-settings");
          const projectModel: ModelSelection = {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-project-writer",
          };
          const providerInstanceId = ProviderInstanceId.make("codex");
          const createdAt = DateTime.makeUnsafe("2026-09-27T00:00:00.000Z");
          let generatedModelSelection:
            | TextGeneration.CommitMessageGenerationInput["modelSelection"]
            | undefined;

          const { manager } = yield* makeManager({
            serverSettings: {
              projectSettingsOverrides: {
                [projectId]: { textGenerationModelSelection: projectModel },
              },
            },
            textGeneration: {
              generateCommitMessage: (input) => {
                generatedModelSelection = input.modelSelection;
                return Effect.succeed({ subject: "Use the project writer", body: "" });
              },
            },
            seed: Effect.gen(function* () {
              yield* (yield* ProjectStore.ProjectStoreV2).apply({
                sequence: 1,
                eventId: EventId.make("event:git-settings:project"),
                aggregateKind: "project",
                aggregateId: projectId,
                occurredAt: DateTime.formatIso(createdAt),
                commandId: null,
                causationEventId: null,
                correlationId: null,
                metadata: {},
                type: "project.created",
                payload: {
                  projectId,
                  title: "Git settings",
                  workspaceRoot: "/elsewhere",
                  defaultModelSelection: null,
                  scripts: [],
                  createdAt: DateTime.formatIso(createdAt),
                  updatedAt: DateTime.formatIso(createdAt),
                },
              });
              yield* (yield* ProjectionStore.ProjectionStoreV2).apply({
                id: EventId.make("event:git-settings:thread"),
                type: "thread.created",
                threadId,
                providerInstanceId,
                occurredAt: createdAt,
                payload: {
                  createdBy: "user",
                  creationSource: "web",
                  id: threadId,
                  projectId,
                  title: "Git settings",
                  providerInstanceId,
                  modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
                  runtimeMode: "full-access",
                  interactionMode: "default",
                  branch: null,
                  worktreePath: repoDir,
                  activeProviderThreadId: null,
                  lineage: {
                    parentThreadId: null,
                    relationshipToParent: null,
                    rootThreadId: threadId,
                  },
                  forkedFrom: null,
                  createdAt,
                  updatedAt: createdAt,
                  archivedAt: null,
                  settledOverride: null,
                  settledAt: null,
                  lastVisitedAt: null,
                  deletedAt: null,
                },
              });
            }),
          });

          yield* manager.runStackedAction({
            actionId: "test-action-id",
            cwd: repoDir,
            action: "commit",
            threadId,
            projectId: ProjectId.make("project:other"),
          });

          expect(generatedModelSelection).toEqual(projectModel);
        }),
      ),
  ],

  "selected paths": [
    (it) =>
      it.effect.each([undefined, ["README.md"]])(
        "a failed generation preserves staging changed while generating (paths: %s)",
        (filePaths) =>
          Effect.gen(function* () {
            const repoDir = yield* makeRepo();
            NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "hello\nstaged\n");
            yield* runGit(repoDir, ["add", "README.md"]);
            NodeFS.appendFileSync(NodePath.join(repoDir, "README.md"), "unstaged\n");
            NodeFS.writeFileSync(NodePath.join(repoDir, "untracked.txt"), "untracked\n");
            const indexBefore = NodeFS.readFileSync(NodePath.join(repoDir, ".git/index"));
            const headBefore = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout;
            const gitDriver = yield* GitVcsDriver.GitVcsDriver;
            let indexDuring: Buffer | undefined;
            let indexAfterUserStage: Buffer | undefined;
            const { manager } = yield* makeManager({
              textGeneration: {
                generateCommitMessage: () =>
                  Effect.gen(function* () {
                    indexDuring = NodeFS.readFileSync(NodePath.join(repoDir, ".git/index"));
                    yield* runGit(repoDir, ["add", "untracked.txt"]).pipe(
                      Effect.provideService(GitVcsDriver.GitVcsDriver, gitDriver),
                      Effect.orDie,
                    );
                    indexAfterUserStage = NodeFS.readFileSync(NodePath.join(repoDir, ".git/index"));
                    return yield* new TextGenerationError({
                      operation: "generateCommitMessage",
                      detail: "Provider rejected generation",
                    });
                  }),
              },
            });
            const result = yield* runStackedAction(manager, {
              cwd: repoDir,
              action: "commit",
              ...(filePaths ? { filePaths } : {}),
            }).pipe(Effect.result);
            expect(Result.isFailure(result)).toBe(true);
            expect(indexDuring).toEqual(indexBefore);
            expect(NodeFS.readFileSync(NodePath.join(repoDir, ".git/index"))).toEqual(
              indexAfterUserStage,
            );
            expect((yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout).toBe(headBefore);
            expect((yield* runGit(repoDir, ["diff"])).stdout).toContain("+unstaged");
          }),
      ),

    (it) =>
      it.effect.each([{ indexLockedAfterCommit: false }, { indexLockedAfterCommit: true }])(
        "commits only selected files when filePaths is provided (index locked after commit: $indexLockedAfterCommit)",
        ({ indexLockedAfterCommit }) =>
          Effect.gen(function* () {
            const repoDir = yield* makeRepo();
            const lockPath = NodePath.join(repoDir, ".git/index.lock");
            if (indexLockedAfterCommit) {
              yield* runGit(repoDir, ["config", "core.hooksPath", ".git/hooks"]);
              NodeFS.mkdirSync(NodePath.join(repoDir, ".git/hooks"), { recursive: true });
              const hookPath = NodePath.join(repoDir, ".git/hooks/post-commit");
              NodeFS.writeFileSync(
                hookPath,
                '#!/bin/sh\n: > "$(git rev-parse --absolute-git-dir)/index.lock"\n',
              );
              NodeFS.chmodSync(hookPath, 0o755);
            }
            NodeFS.writeFileSync(NodePath.join(repoDir, "a.txt"), "file a\n");
            NodeFS.writeFileSync(NodePath.join(repoDir, "b.txt"), "file b\n");

            const { manager } = yield* makeManager();
            const result = yield* runStackedAction(manager, {
              cwd: repoDir,
              action: "commit",
              filePaths: ["a.txt"],
            });

            expect(result.commit.status).toBe("created");
            expect(result.commit).not.toHaveProperty("indexSyncFailed");
            expect(NodeFS.existsSync(lockPath)).toBe(indexLockedAfterCommit);
            if (indexLockedAfterCommit) {
              expect(result.toast.description).toBe(
                "Git could not update its index after the commit. Check git status before your next commit.",
              );
              NodeFS.rmSync(lockPath);
            } else {
              expect(result.toast.description).toBe(result.commit.subject);
            }

            const statusStdout = yield* runGit(repoDir, ["status", "--porcelain"]).pipe(
              Effect.map((r) => r.stdout),
            );
            expect(statusStdout).toContain("b.txt");
            expect(statusStdout).not.toContain("a.txt");
          }),
      ),
  ],
});
