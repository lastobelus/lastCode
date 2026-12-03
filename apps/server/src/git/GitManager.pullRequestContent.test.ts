// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import { expect } from "vite-plus/test";
import {
  type ModelSelection,
  type ServerProvider,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import {
  fromRunner,
  decodeJsonReply,
} from "@t3tools/provider-core/server/textGenerationOperations";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import {
  makeTempDir,
  runGit,
  createBareRemote,
  makeRepo,
  describeGitManager,
} from "./GitManager.repository.testkit.ts";
import { created } from "./GitManager.provider.testkit.ts";
import { runStackedAction, makeManager } from "./GitManager.testkit.ts";

const claudeWorkProvider: ServerProvider = {
  instanceId: ProviderInstanceId.make("claude_work"),
  driver: ProviderDriverKind.make("claudeAgent"),
  displayName: "Work account",
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-09-27T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
};

const seedPrThread = Effect.fnUntraced(function* (input: {
  readonly threadId: ThreadId;
  readonly worktreePath: string;
  readonly forkedFrom?: { readonly threadId: ThreadId; readonly runId: RunId };
  readonly runs: ReadonlyArray<{
    readonly modelSelection: ModelSelection;
    readonly text: string;
    readonly status?: "rolled_back";
  }>;
}) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const { threadId } = input;
  const createdAt = DateTime.makeUnsafe("2026-09-27T00:00:00.000Z");
  const modelSelection = input.runs[0]!.modelSelection;
  yield* store.apply({
    id: EventId.make(`event:${threadId}:thread`),
    type: "thread.created",
    threadId,
    providerInstanceId: modelSelection.instanceId,
    occurredAt: createdAt,
    payload: {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId: ProjectId.make("project:pr-thread-model"),
      title: "PR thread model",
      providerInstanceId: modelSelection.instanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: input.worktreePath,
      activeProviderThreadId: null,
      lineage: input.forkedFrom
        ? {
            parentThreadId: input.forkedFrom.threadId,
            relationshipToParent: "fork",
            rootThreadId: input.forkedFrom.threadId,
          }
        : { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: input.forkedFrom ? { type: "run", ...input.forkedFrom } : null,
      createdAt,
      updatedAt: createdAt,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
  });
  for (const [index, spec] of input.runs.entries()) {
    const ordinal = index + 1;
    const runId = RunId.make(`run:${threadId}:${ordinal}`);
    const messageId = MessageId.make(`message:${threadId}:${ordinal}`);
    yield* store.apply({
      id: EventId.make(`event:${threadId}:run:${ordinal}`),
      type: "run.updated",
      threadId,
      runId,
      occurredAt: createdAt,
      payload: {
        id: runId,
        threadId,
        ordinal,
        providerInstanceId: spec.modelSelection.instanceId,
        modelSelection: spec.modelSelection,
        providerThreadId: null,
        userMessageId: messageId,
        rootNodeId: null,
        activeAttemptId: null,
        status: spec.status ?? "completed",
        requestedAt: createdAt,
        startedAt: createdAt,
        completedAt: createdAt,
        checkpointId: null,
        contextHandoffId: null,
      },
    });
    yield* store.apply({
      id: EventId.make(`event:${threadId}:item:${ordinal}`),
      type: "turn-item.updated",
      threadId,
      runId,
      occurredAt: createdAt,
      payload: {
        id: TurnItemId.make(`item:${threadId}:${ordinal}`),
        threadId,
        runId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal,
        status: "completed",
        title: null,
        startedAt: createdAt,
        completedAt: createdAt,
        updatedAt: createdAt,
        type: "user_message",
        messageId,
        createdBy: "user",
        creationSource: "web",
        inputIntent: "turn_start",
        text: spec.text,
        attachments: [],
      },
    });
  }
});

const createPrPrompt = Effect.fnUntraced(function* (
  seed: (
    worktreePath: string,
  ) => Effect.Effect<
    void,
    ProjectionStore.ProjectionStoreV2Error,
    ProjectionStore.ProjectionStoreV2
  >,
  threadId: ThreadId,
) {
  const repoDir = yield* makeRepo();
  yield* runGit(repoDir, ["checkout", "-b", "feature/thread-model"]);
  NodeFS.writeFileSync(NodePath.join(repoDir, "thread-model.txt"), "model\n");
  yield* runGit(repoDir, ["add", "thread-model.txt"]);
  yield* runGit(repoDir, ["commit", "-m", "Thread model"]);
  const remoteDir = yield* createBareRemote();
  yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
  let generatedPrompt = "";
  const writer = fromRunner("test", (request) => {
    generatedPrompt = request.prompt;
    return decodeJsonReply(request, "test", '{"title":"Thread model","body":"Body"}');
  });
  const { manager } = yield* makeManager({
    serverSettings: {
      textGenerationModelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-6.1-terra",
      },
    },
    textGeneration: { generatePrContent: writer.generatePrContent },
    providers: [claudeWorkProvider],
    seed: seed(repoDir),
  });
  yield* manager.runStackedAction({
    actionId: "test-action-id",
    cwd: repoDir,
    action: "create_pr",
    threadId,
  });
  return generatedPrompt;
});

describeGitManager({
  "checks and model attribution": [
    (it) =>
      it.effect("create_pr sends bounded checks to the model and omits rolled-back runs", () =>
        Effect.gen(function* () {
          const repoDir = yield* makeRepo();
          yield* runGit(repoDir, ["checkout", "-b", "feature/thread-context"]);
          NodeFS.writeFileSync(NodePath.join(repoDir, "thread-context.txt"), "context\n");
          yield* runGit(repoDir, ["add", "thread-context.txt"]);
          yield* runGit(repoDir, ["commit", "-m", "Thread context"]);
          const remoteDir = yield* createBareRemote();
          yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
          const threadId = ThreadId.make("thread:pr-thread-context");
          const providerInstanceId = ProviderInstanceId.make("codex");
          const createdAt = DateTime.makeUnsafe("2026-09-27T00:00:00.000Z");
          const run = (ordinal: number, status: "completed" | "rolled_back") => ({
            id: RunId.make(`run:pr-thread-context:${ordinal}`),
            threadId,
            ordinal,
            providerInstanceId,
            modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
            providerThreadId: null,
            userMessageId: MessageId.make(`message:pr-thread-context:${ordinal}`),
            rootNodeId: null,
            activeAttemptId: null,
            status,
            requestedAt: createdAt,
            startedAt: createdAt,
            completedAt: createdAt,
            checkpointId: null,
            contextHandoffId: null,
          });
          const itemBase = (ordinal: number, runId: RunId) => ({
            id: TurnItemId.make(`item:pr-thread-context:${ordinal}`),
            threadId,
            runId,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal,
            status: "completed" as const,
            title: null,
            startedAt: createdAt,
            completedAt: createdAt,
            updatedAt: createdAt,
          });
          let generatedThreadContext: string | undefined;
          let generatedPrompt = "";
          const writer = fromRunner("test", (request) => {
            generatedPrompt = request.prompt;
            return decodeJsonReply(request, "test", '{"title":"Thread context","body":"Body"}');
          });

          const { manager } = yield* makeManager({
            textGeneration: {
              generatePrContent: (input) => {
                generatedThreadContext = input.threadContext;
                return writer.generatePrContent(input);
              },
            },
            seed: Effect.gen(function* () {
              const store = yield* ProjectionStore.ProjectionStoreV2;
              const completedRun = run(1, "completed");
              const abandonedRun = run(2, "rolled_back");
              yield* store.apply({
                id: EventId.make("event:pr-thread-context:thread"),
                type: "thread.created",
                threadId,
                providerInstanceId,
                occurredAt: createdAt,
                payload: {
                  createdBy: "user",
                  creationSource: "web",
                  id: threadId,
                  projectId: ProjectId.make("project:pr-thread-context"),
                  title: "PR thread context",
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
              for (const payload of [completedRun, abandonedRun]) {
                yield* store.apply({
                  id: EventId.make(`event:pr-thread-context:run:${payload.ordinal}`),
                  type: "run.updated",
                  threadId,
                  runId: payload.id,
                  occurredAt: createdAt,
                  payload,
                });
              }
              const items = [
                {
                  ...itemBase(1, completedRun.id),
                  type: "user_message" as const,
                  messageId: completedRun.userMessageId,
                  createdBy: "user" as const,
                  creationSource: "web" as const,
                  inputIntent: "turn_start" as const,
                  text: "Make the PR writer see the thread",
                  attachments: [],
                },
                {
                  ...itemBase(3, completedRun.id),
                  type: "command_execution" as const,
                  input: "vp test run",
                  output: `${"collecting tests\n".repeat(4_000)}Tests 12 passed`,
                  exitCode: 0,
                },
                {
                  ...itemBase(4, completedRun.id),
                  type: "command_execution" as const,
                  input: "vp lint",
                  output: "2 lint errors",
                  exitCode: 1,
                },
                {
                  ...itemBase(6, completedRun.id),
                  type: "command_execution" as const,
                  input: "vp run split-tail",
                  output: `😀${"b".repeat(1_999)}`,
                  exitCode: 0,
                },
                {
                  ...itemBase(7, completedRun.id),
                  type: "command_execution" as const,
                  input: "vp run whole-tail",
                  output: `a😀${"c".repeat(1_998)}`,
                  exitCode: 0,
                },
                {
                  ...itemBase(5, abandonedRun.id),
                  type: "command_execution" as const,
                  input: "vp run abandoned",
                  output: "abandoned output",
                  exitCode: 0,
                },
              ];
              for (const payload of items) {
                yield* store.apply({
                  id: EventId.make(`event:pr-thread-context:${payload.id}`),
                  type: "turn-item.updated",
                  threadId,
                  runId: payload.runId,
                  occurredAt: createdAt,
                  payload,
                });
              }
            }),
          });

          yield* manager.runStackedAction({
            actionId: "test-action-id",
            cwd: repoDir,
            action: "create_pr",
            threadId,
          });

          expect(generatedPrompt).toContain("Command: vp test run\nExit code: 0");
          expect(generatedPrompt).toContain("Tests 12 passed");
          expect(generatedPrompt).toContain("Make the PR writer see the thread");
          expect(generatedPrompt).toContain("Command: vp lint\nExit code: 1");
          expect(generatedPrompt).toContain("2 lint errors");
          expect(generatedPrompt).toContain(`Exit code: 0\n[truncated]\n${"b".repeat(1_999)}`);
          expect(generatedPrompt).toContain(`Exit code: 0\n[truncated]\n😀${"c".repeat(1_998)}`);
          expect(generatedPrompt.isWellFormed()).toBe(true);
          expect(generatedPrompt).not.toContain("vp run abandoned");
          expect(generatedPrompt).not.toContain("abandoned output");
          expect(Buffer.byteLength(generatedThreadContext ?? "")).toBeLessThanOrEqual(16_000);
        }),
      ),

    (it) =>
      it.effect("create_pr tells the writer which model and harness made the change", () =>
        Effect.gen(function* () {
          const threadId = ThreadId.make("thread:pr-thread-model");
          const instanceId = claudeWorkProvider.instanceId;
          const prompt = yield* createPrPrompt(
            (worktreePath) =>
              seedPrThread({
                threadId,
                worktreePath,
                runs: [
                  {
                    modelSelection: { instanceId, model: "claude-opus-5-5" },
                    text: "Add the thread model file",
                  },
                  {
                    modelSelection: { instanceId, model: "claude-haiku-5-5" },
                    text: "Undo that",
                    status: "rolled_back",
                  },
                  {
                    modelSelection: {
                      instanceId: ProviderInstanceId.make("claude_removed"),
                      model: "claude-sonnet-5-5",
                    },
                    text: "Polish the file",
                  },
                ],
              }),
            threadId,
          );

          expect(prompt).toContain("Add the thread model file");
          expect(prompt).toContain('- model "claude-opus-5-5", harness Claude\n');
          expect(prompt).toContain('- model "claude-sonnet-5-5", harness unknown\n');
          expect(prompt).not.toContain("Work account");
          expect(prompt).not.toContain("claude_removed");
          expect(prompt).not.toContain("claude-haiku-5-5");
        }),
      ),

    (it) =>
      it.effect("create_pr credits the models a fork inherited its history from", () =>
        Effect.gen(function* () {
          const sourceThreadId = ThreadId.make("thread:pr-fork-source");
          const forkThreadId = ThreadId.make("thread:pr-fork");
          const prompt = yield* createPrPrompt(
            (worktreePath) =>
              Effect.gen(function* () {
                yield* seedPrThread({
                  threadId: sourceThreadId,
                  worktreePath,
                  runs: [
                    {
                      modelSelection: {
                        instanceId: claudeWorkProvider.instanceId,
                        model: "claude-opus-5-5",
                      },
                      text: "Implement the thread model file",
                    },
                  ],
                });
                yield* seedPrThread({
                  threadId: forkThreadId,
                  worktreePath,
                  forkedFrom: {
                    threadId: sourceThreadId,
                    runId: RunId.make(`run:${sourceThreadId}:1`),
                  },
                  runs: [
                    {
                      modelSelection: {
                        instanceId: ProviderInstanceId.make("codex"),
                        model: "gpt-6.2",
                      },
                      text: "Review the change",
                    },
                  ],
                });
                // Rolling the source back afterwards leaves the work the fork inherited in place.
                const store = yield* ProjectionStore.ProjectionStoreV2;
                const [sourceRun] = (yield* store.getThreadRecords(sourceThreadId, ["runs"])).runs;
                yield* store.apply({
                  id: EventId.make(`event:${sourceThreadId}:rollback`),
                  type: "run.updated",
                  threadId: sourceThreadId,
                  runId: sourceRun!.id,
                  occurredAt: sourceRun!.requestedAt,
                  payload: { ...sourceRun!, status: "rolled_back" },
                });
              }),
            forkThreadId,
          );

          expect(prompt).toContain("Implement the thread model file");
          expect(prompt).toContain('- model "claude-opus-5-5", harness Claude\n');
          expect(prompt).toContain('- model "gpt-6.2", harness Codex\n');
        }),
      ),
  ],

  "pull request base": [
    (it) =>
      it.effect.each(["commit", "short-commit", "tag", "revision"] as const)(
        "creates a PR against the default branch with a legacy %s base setting",
        (kind) =>
          Effect.gen(function* () {
            const repoDir = yield* makeRepo();
            yield* runGit(repoDir, ["branch", "-m", "main", "trunk"]);
            const remoteDir = yield* createBareRemote();
            yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
            yield* runGit(repoDir, ["push", "-u", "origin", "trunk"]);
            yield* runGit(repoDir, ["checkout", "-b", "feature/legacy-base"]);
            NodeFS.writeFileSync(NodePath.join(repoDir, "feature.txt"), "feature\n");
            yield* runGit(repoDir, ["add", "feature.txt"]);
            yield* runGit(repoDir, ["commit", "-m", "Feature commit"]);
            const commit = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
            yield* runGit(repoDir, ["tag", "v1"]);
            const baseRef =
              kind === "commit"
                ? commit
                : kind === "short-commit"
                  ? commit.slice(0, 12)
                  : kind === "tag"
                    ? "v1"
                    : "HEAD~0";
            yield* runGit(repoDir, ["config", "branch.feature/legacy-base.gh-merge-base", baseRef]);
            yield* runGit(repoDir, ["push", "-u", "origin", "feature/legacy-base"]);
            let generatedBase = "";
            let generatedSummary = "";
            const { manager, providerCalls } = yield* makeManager({
              providerScenario: { defaultBranch: "trunk", prListSequence: [[], []] },
              textGeneration: {
                generatePrContent: (input) => {
                  generatedBase = input.baseBranch;
                  generatedSummary = input.commitSummary;
                  return Effect.succeed({ title: "Feature PR", body: "Feature body" });
                },
              },
            });

            const result = yield* runStackedAction(manager, { cwd: repoDir, action: "create_pr" });

            expect(result.pr.status).toBe("created");
            expect(generatedBase).toBe("trunk");
            expect(generatedSummary).toContain("Feature commit");
            expect(
              created(providerCalls).some(
                (call) =>
                  call.baseRefName === "trunk" && call.headSelector === "feature/legacy-base",
              ),
            ).toBe(true);
          }),
      ),
  ],

  "worktree base and changes": [
    (it) =>
      it.effect("generates PR content from the created worktree's selected remote base", () =>
        Effect.gen(function* () {
          const repoDir = yield* makeRepo();
          const originDir = yield* createBareRemote();
          const upstreamDir = yield* createBareRemote();
          yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
          yield* runGit(repoDir, ["remote", "add", "upstream", upstreamDir]);
          yield* runGit(repoDir, ["checkout", "-b", "fork-release"]);
          NodeFS.writeFileSync(NodePath.join(repoDir, "fork.txt"), "fork-only work\n");
          NodeFS.mkdirSync(NodePath.join(repoDir, ".github"));
          NodeFS.writeFileSync(
            NodePath.join(repoDir, ".github/pull_request_template.md"),
            "Fork template",
          );
          yield* runGit(repoDir, ["add", "."]);
          yield* runGit(repoDir, ["commit", "-m", "Fork release commit"]);
          yield* runGit(repoDir, ["push", "origin", "HEAD:refs/heads/release"]);
          yield* runGit(repoDir, ["checkout", "-b", "stable", "main"]);
          NodeFS.writeFileSync(NodePath.join(repoDir, "upstream.txt"), "upstream-only work\n");
          NodeFS.mkdirSync(NodePath.join(repoDir, ".github"));
          NodeFS.writeFileSync(
            NodePath.join(repoDir, ".github/pull_request_template.md"),
            "Upstream template",
          );
          yield* runGit(repoDir, ["add", "."]);
          yield* runGit(repoDir, ["commit", "-m", "Upstream release commit"]);
          yield* runGit(repoDir, ["push", "-u", "upstream", "stable:release"]);
          yield* runGit(repoDir, ["branch", "upstream/release", "fork-release"]);

          const driver = yield* GitVcsDriver.GitVcsDriver;
          const fetched = yield* driver.fetchWorktreeBaseCommit({
            cwd: repoDir,
            refName: "stable",
          });
          expect(fetched).not.toBeNull();
          const worktreePath = NodePath.join(
            yield* makeTempDir("t3code-git-worktrees-"),
            "feature",
          );
          yield* driver.createWorktree({
            cwd: repoDir,
            path: worktreePath,
            refName: fetched!.commitSha,
            newRefName: "feature/from-upstream",
            baseRefName: `refs/remotes/${fetched!.remoteRefName}`,
          });
          NodeFS.writeFileSync(NodePath.join(worktreePath, "feature.txt"), "feature work\n");
          yield* runGit(worktreePath, ["add", "feature.txt"]);
          yield* runGit(worktreePath, ["commit", "-m", "Feature commit"]);
          yield* runGit(worktreePath, ["push", "-u", "origin", "feature/from-upstream"]);

          const generatedInputs: TextGeneration.PrContentGenerationInput[] = [];
          const { manager, providerCalls } = yield* makeManager({
            providerScenario: { prListSequence: [[], []] },
            textGeneration: {
              generatePrContent: (input) => {
                generatedInputs.push(input);
                return Effect.succeed({ title: "Feature PR", body: "Feature body" });
              },
            },
          });
          const result = yield* runStackedAction(manager, {
            cwd: worktreePath,
            action: "create_pr",
          });

          expect(result.pr.status).toBe("created");
          expect(generatedInputs).toHaveLength(1);
          const generated = generatedInputs[0]!;
          expect.soft(generated.commitSummary).toContain("Feature commit");
          expect.soft(generated.commitSummary).not.toContain("Upstream release commit");
          expect.soft(generated.commitSummary).not.toContain("Fork release commit");
          expect.soft(generated.diffSummary).toContain("feature.txt");
          expect.soft(generated.diffSummary).not.toContain("upstream.txt");
          expect.soft(generated.diffSummary).not.toContain("fork.txt");
          expect.soft(generated.diffPatch).toContain("+feature work");
          expect.soft(generated.diffPatch).not.toContain("upstream-only work");
          expect.soft(generated.diffPatch).not.toContain("fork-only work");
          expect.soft(generated.changeRequestTemplate).toBe("Upstream template");
          expect(
            created(providerCalls).some(
              (call) =>
                call.baseRefName === "release" && call.headSelector === "feature/from-upstream",
            ),
          ).toBe(true);
        }),
      ),

    (it) =>
      it.effect(
        "preserves a local worktree PR base that shadows a remote ref, including legacy bases",
        () =>
          Effect.gen(function* () {
            const repoDir = yield* makeRepo();
            const originDir = yield* createBareRemote();
            const upstreamDir = yield* createBareRemote();
            yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
            yield* runGit(repoDir, ["remote", "add", "upstream", upstreamDir]);
            yield* runGit(repoDir, ["checkout", "-b", "release"]);
            NodeFS.mkdirSync(NodePath.join(repoDir, ".github"));
            NodeFS.writeFileSync(NodePath.join(repoDir, "remote.txt"), "remote-only work\n");
            NodeFS.writeFileSync(
              NodePath.join(repoDir, ".github/pull_request_template.md"),
              "Remote release template",
            );
            yield* runGit(repoDir, ["add", "."]);
            yield* runGit(repoDir, ["commit", "-m", "Remote release commit"]);
            yield* runGit(repoDir, ["push", "upstream", "release"]);

            yield* runGit(repoDir, ["checkout", "-b", "upstream/release", "main"]);
            NodeFS.mkdirSync(NodePath.join(repoDir, ".github"));
            NodeFS.writeFileSync(NodePath.join(repoDir, "local.txt"), "local-base work\n");
            NodeFS.writeFileSync(
              NodePath.join(repoDir, ".github/pull_request_template.md"),
              "Local branch template",
            );
            yield* runGit(repoDir, ["add", "."]);
            yield* runGit(repoDir, ["commit", "-m", "Local base commit"]);
            yield* runGit(repoDir, ["push", "upstream", "refs/heads/upstream/release"]);
            yield* runGit(repoDir, ["push", "origin", "refs/heads/upstream/release"]);

            const driver = yield* GitVcsDriver.GitVcsDriver;
            const worktreePath = NodePath.join(
              yield* makeTempDir("t3code-git-worktrees-"),
              "feature",
            );
            yield* driver.createWorktree({
              cwd: repoDir,
              path: worktreePath,
              refName: "refs/heads/upstream/release",
              newRefName: "feature/from-local",
              baseRefName: "refs/heads/upstream/release",
            });
            NodeFS.writeFileSync(NodePath.join(worktreePath, "feature.txt"), "feature work\n");
            yield* runGit(worktreePath, ["add", "feature.txt"]);
            yield* runGit(worktreePath, ["commit", "-m", "Feature commit"]);
            yield* runGit(worktreePath, ["push", "-u", "origin", "feature/from-local"]);

            const generatedInputs: TextGeneration.PrContentGenerationInput[] = [];
            const { manager, providerCalls } = yield* makeManager({
              providerScenario: { prListSequence: [[], [], [], []] },
              textGeneration: {
                generatePrContent: (input) => {
                  generatedInputs.push(input);
                  return Effect.succeed({ title: "Feature PR", body: "Feature body" });
                },
              },
            });
            const result = yield* runStackedAction(manager, {
              cwd: worktreePath,
              action: "create_pr",
            });
            expect(result.pr.status).toBe("created");

            // A branch created outside T3 has only gh's legacy short base setting.
            yield* runGit(worktreePath, ["checkout", "-b", "feature/legacy-local-base"]);
            yield* runGit(worktreePath, [
              "config",
              "branch.feature/legacy-local-base.gh-merge-base",
              "upstream/release",
            ]);
            yield* runGit(worktreePath, ["push", "-u", "origin", "feature/legacy-local-base"]);
            const legacyResult = yield* runStackedAction(manager, {
              cwd: worktreePath,
              action: "create_pr",
            });
            expect(legacyResult.pr.status).toBe("created");
            expect(generatedInputs).toHaveLength(2);
            for (const generated of generatedInputs) {
              expect.soft(generated.baseBranch).toBe("upstream/release");
              expect.soft(generated.commitSummary.trim()).toMatch(/^[a-f0-9]+ Feature commit$/);
              expect.soft(generated.diffSummary).toContain("feature.txt");
              expect.soft(generated.diffSummary).toContain("1 file changed, 1 insertion(+)");
              expect.soft(generated.diffPatch).toContain("+feature work");
              expect.soft(generated.diffPatch).not.toContain("local-base work");
              expect.soft(generated.diffPatch).not.toContain("remote-only work");
              expect.soft(generated.diffPatch).not.toContain("pull_request_template.md");
              expect.soft(generated.changeRequestTemplate).toBe("Local branch template");
            }
            expect.soft(created(providerCalls)).toEqual([
              { baseRefName: "upstream/release", headSelector: "feature/from-local" },
              { baseRefName: "upstream/release", headSelector: "feature/legacy-local-base" },
            ]);
          }),
      ),

    (it) =>
      it.effect.each(["main", "release/1.2"])(
        "generates PR content from branch changes when the remote base advances (%s)",
        (baseBranch) =>
          Effect.gen(function* () {
            const repoDir = yield* makeRepo();
            yield* runGit(repoDir, ["branch", "-m", baseBranch]);
            const remoteDir = yield* createBareRemote();
            yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
            yield* runGit(repoDir, ["push", "-u", "origin", baseBranch]);
            yield* runGit(remoteDir, [
              "--git-dir=.",
              "symbolic-ref",
              "HEAD",
              `refs/heads/${baseBranch}`,
            ]);

            const driver = yield* GitVcsDriver.GitVcsDriver;
            const worktreePath = NodePath.join(
              yield* makeTempDir("t3code-git-worktrees-"),
              "feature",
            );
            yield* driver.createWorktree({
              cwd: repoDir,
              path: worktreePath,
              refName: baseBranch,
              newRefName: "feature/remote-base",
              baseRefName: baseBranch,
            });
            NodeFS.writeFileSync(NodePath.join(worktreePath, "feature.txt"), "feature\n");
            yield* runGit(worktreePath, ["add", "feature.txt"]);
            yield* runGit(worktreePath, ["commit", "-m", "Feature commit"]);

            const peerDir = yield* makeTempDir("t3code-git-peer-");
            yield* runGit(peerDir, ["clone", remoteDir, "."]);
            yield* runGit(peerDir, ["config", "user.email", "peer@example.com"]);
            yield* runGit(peerDir, ["config", "user.name", "Peer User"]);
            NodeFS.writeFileSync(NodePath.join(peerDir, "remote.txt"), "remote\n");
            NodeFS.mkdirSync(NodePath.join(peerDir, ".github"));
            NodeFS.writeFileSync(
              NodePath.join(peerDir, ".github/pull_request_template.md"),
              "Updated main template",
            );
            yield* runGit(peerDir, ["add", "."]);
            yield* runGit(peerDir, ["commit", "-m", "Remote base commit"]);
            yield* runGit(peerDir, ["push", "origin", baseBranch]);

            NodeFS.writeFileSync(NodePath.join(peerDir, "later-main.txt"), "unrelated\n");
            yield* runGit(peerDir, ["add", "later-main.txt"]);
            yield* runGit(peerDir, ["commit", "-m", "Later main commit"]);
            yield* runGit(peerDir, ["push", "origin", baseBranch]);
            yield* runGit(worktreePath, ["fetch", "origin"]);
            yield* runGit(worktreePath, ["rebase", `origin/${baseBranch}`]);

            const preview = yield* driver.getReviewDiffPreview({ cwd: worktreePath });
            const changes = preview.sources.find((source) => source.kind === "branch-range")!;
            expect.soft(changes.files).toEqual([
              {
                path: "feature.txt",
                previousPath: null,
                changeType: "new",
                additions: 1,
                deletions: 0,
              },
            ]);
            yield* runGit(worktreePath, ["push", "-u", "origin", "feature/remote-base"]);

            const generatedInputs: TextGeneration.PrContentGenerationInput[] = [];
            const { manager, providerCalls } = yield* makeManager({
              providerScenario: {
                prListSequence: [[], []],
              },
              textGeneration: {
                generatePrContent: (input) => {
                  generatedInputs.push(input);
                  return Effect.succeed({ title: "Feature PR", body: "Feature body" });
                },
              },
            });

            const result = yield* runStackedAction(manager, {
              cwd: worktreePath,
              action: "create_pr",
            });

            expect(result.pr.status).toBe("created");
            expect(generatedInputs).toHaveLength(1);
            const generated = generatedInputs[0]!;
            expect.soft(generated.baseBranch).toBe(baseBranch);
            expect.soft(generated.commitSummary.trim()).toMatch(/^[a-f0-9]+ Feature commit$/);
            expect.soft(generated.diffSummary).toContain("feature.txt");
            expect.soft(generated.diffSummary).toContain("1 file changed, 1 insertion(+)");
            expect.soft(generated.diffPatch).toContain("+feature");
            expect.soft(generated.diffPatch).not.toContain("remote.txt");
            expect.soft(generated.diffPatch).not.toContain("later-main.txt");
            expect.soft(generated.diffPatch).not.toContain("pull_request_template.md");
            expect.soft(generated.changeRequestTemplate).toBe("Updated main template");
            expect(
              created(providerCalls).some(
                (call) =>
                  call.baseRefName === baseBranch && call.headSelector === "feature/remote-base",
              ),
            ).toBe(true);
          }),
      ),
  ],
});
