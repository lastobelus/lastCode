// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import { expect } from "vite-plus/test";
import type { GitActionProgressEvent } from "@t3tools/contracts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import {
  runGit,
  createBareRemote,
  configureVisibleRemoteUrlWithLocalRewrite,
  makeRepo,
  describeGitManager,
} from "./GitManager.repository.testkit.ts";
import { created, createFakeSourceControlProvider } from "./GitManager.provider.testkit.ts";
import { runStackedAction, makeManager } from "./GitManager.testkit.ts";

describeGitManager({
  "fork identity for new requests": [
    (it) =>
      it.effect(
        "creates a new PR instead of reusing an unrelated fork PR with the same head branch",
        () =>
          Effect.gen(function* () {
            const repoDir = yield* makeRepo();
            yield* runGit(repoDir, ["checkout", "-b", "feature/no-fork-match"]);
            const remoteDir = yield* createBareRemote();
            yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
            NodeFS.writeFileSync(NodePath.join(repoDir, "changes.txt"), "change\n");
            yield* runGit(repoDir, ["add", "changes.txt"]);
            yield* runGit(repoDir, ["commit", "-m", "Feature commit"]);
            yield* runGit(repoDir, ["push", "-u", "origin", "feature/no-fork-match"]);

            const { manager, providerCalls } = yield* makeManager({
              providerScenario: {
                prListSequence: [
                  [
                    {
                      number: 1661,
                      title: "Fork PR with same branch name",
                      url: "https://github.com/pingdotgg/t3code/pull/1661",
                      baseRefName: "main",
                      headRefName: "feature/no-fork-match",
                      state: "open",
                      isCrossRepository: true,
                      headRepositoryNameWithOwner: "lnieuwenhuis/t3code",
                      headRepositoryOwnerLogin: "lnieuwenhuis",
                    },
                  ],
                  [
                    {
                      number: 188,
                      title: "Add stacked git actions",
                      url: "https://github.com/pingdotgg/codething-mvp/pull/188",
                      baseRefName: "main",
                      headRefName: "feature/no-fork-match",
                      state: "open",
                      isCrossRepository: false,
                    },
                  ],
                ],
              },
            });
            const result = yield* runStackedAction(manager, {
              cwd: repoDir,
              action: "commit_push_pr",
            });

            expect(result.pr.status).toBe("created");
            expect(result.pr.number).toBe(188);
            expect(result.toast).toEqual({
              title: "Created PR #188",
              description: "Add stacked git actions",
              cta: {
                kind: "open_pr",
                label: "View PR",
                url: "https://github.com/pingdotgg/codething-mvp/pull/188",
              },
            });
            expect(
              created(providerCalls).some(
                (call) =>
                  call.baseRefName === "main" && call.headSelector === "feature/no-fork-match",
              ),
            ).toBe(true);
          }),
      ),

    (it) =>
      it.effect.each(["github", "gitlab", "bitbucket"] as const)(
        "creates fork requests with provider-specific source identity (%s)",
        (kind) =>
          Effect.gen(function* () {
            const sourceRepository =
              kind === "gitlab" ? "octocat/subgroup/renamed-fork" : "octocat/renamed-fork";
            const repoDir = yield* makeRepo();
            const forkDir = yield* createBareRemote();
            yield* runGit(repoDir, ["remote", "add", "fork-seed", forkDir]);
            // A lone remote would be treated as the base repository.
            yield* runGit(repoDir, [
              "remote",
              "add",
              "origin",
              `git@${kind}.com:pingdotgg/codething-mvp.git`,
            ]);
            yield* runGit(repoDir, ["checkout", "-b", "statemachine"]);
            NodeFS.writeFileSync(NodePath.join(repoDir, "changes.txt"), "change\n");
            yield* runGit(repoDir, ["add", "changes.txt"]);
            yield* runGit(repoDir, ["commit", "-m", "Feature commit"]);
            yield* runGit(repoDir, ["push", "-u", "fork-seed", "statemachine"]);
            yield* runGit(repoDir, ["checkout", "-b", "t3code/pr-91/statemachine"]);
            yield* runGit(repoDir, ["branch", "--set-upstream-to", "fork-seed/statemachine"]);
            yield* configureVisibleRemoteUrlWithLocalRewrite(
              repoDir,
              "fork-seed",
              `git@${kind}.com:${sourceRepository}.git`,
              forkDir,
            );

            const { manager, providerCalls } = yield* makeManager({
              providerScenario: {
                kind,
                prListSequenceByHeadSelector: {
                  statemachine: [
                    [],
                    [
                      {
                        number: 188,
                        title: "Add stacked git actions",
                        url: "https://github.com/pingdotgg/codething-mvp/pull/188",
                        baseRefName: "main",
                        headRefName: "statemachine",
                        state: "open",
                        isCrossRepository: true,
                        headRepositoryNameWithOwner: sourceRepository,
                        headRepositoryOwnerLogin: "octocat",
                      },
                    ],
                  ],
                },
              },
            });

            const result = yield* runStackedAction(manager, {
              cwd: repoDir,
              action: "commit_push_pr",
            });

            expect(result.pr.status).toBe("created");
            expect(result.pr.number).toBe(188);
            expect(
              providerCalls.find((call) => call.operation === "createChangeRequest"),
            ).toMatchObject({
              source:
                kind === "gitlab"
                  ? { repository: sourceRepository, refName: "statemachine" }
                  : undefined,
            });
            expect(
              created(providerCalls).some(
                (call) =>
                  call.baseRefName === "main" && call.headSelector === "octocat:statemachine",
              ),
            ).toBe(true);
            expect(
              created(providerCalls).some(
                (call) =>
                  call.baseRefName === "statemachine" &&
                  call.headSelector === "octocat:statemachine",
              ),
            ).toBe(false);
          }),
      ),

    (it) =>
      it.effect("creates a fork PR from origin into the upstream remote the provider targets", () =>
        Effect.gen(function* () {
          const repoDir = yield* makeRepo();
          const forkDir = yield* createBareRemote();
          yield* runGit(repoDir, ["remote", "add", "origin", forkDir]);
          yield* runGit(repoDir, [
            "remote",
            "add",
            "upstream",
            "git@github.com:pingdotgg/codething-mvp.git",
          ]);
          yield* runGit(repoDir, ["config", "remote.upstream.gh-resolved", "base"]);
          yield* runGit(repoDir, ["checkout", "-b", "feature/fork-only"]);
          NodeFS.writeFileSync(NodePath.join(repoDir, "fork-only.txt"), "fork only\n");
          yield* runGit(repoDir, ["add", "fork-only.txt"]);
          yield* runGit(repoDir, ["commit", "-m", "Fork-only commit"]);
          yield* runGit(repoDir, ["push", "-u", "origin", "feature/fork-only"]);
          yield* configureVisibleRemoteUrlWithLocalRewrite(
            repoDir,
            "origin",
            "git@github.com:octocat/codething-mvp.git",
            forkDir,
          );

          const { service, calls } = createFakeSourceControlProvider({ prListSequence: [[], []] });
          const { manager } = yield* makeManager({
            sourceControlProvider: {
              ...service,
              createsChangeRequestsIn: ({ repository }) =>
                Effect.succeed(repository === "pingdotgg/codething-mvp"),
            },
          });
          const result = yield* runStackedAction(manager, { cwd: repoDir, action: "create_pr" });

          expect(result.pr.status).toBe("created");
          expect(created(calls)).toEqual([
            { baseRefName: "main", headSelector: "octocat:feature/fork-only" },
          ]);
        }),
      ),
  ],

  "fork push targets": [
    (it) =>
      it.effect("commit_push_pr publishes the default branch to the push remote's fork", () =>
        Effect.gen(function* () {
          const repoDir = yield* makeRepo();
          const originDir = yield* createBareRemote();
          const forkDir = yield* createBareRemote();
          yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
          yield* runGit(repoDir, ["push", "origin", "main"]);
          yield* runGit(repoDir, ["remote", "add", "fork", forkDir]);
          yield* runGit(repoDir, ["push", "fork", "main"]);
          yield* runGit(repoDir, ["config", "remote.pushDefault", "fork"]);
          yield* configureVisibleRemoteUrlWithLocalRewrite(
            repoDir,
            "origin",
            "git@github.com:pingdotgg/codething-mvp.git",
            originDir,
          );
          yield* configureVisibleRemoteUrlWithLocalRewrite(
            repoDir,
            "fork",
            "git@github.com:octocat/codething-mvp.git",
            forkDir,
          );
          const readOriginMain = runGit(repoDir, ["ls-remote", "origin", "refs/heads/main"]).pipe(
            Effect.map((output) => output.stdout),
          );
          const originBefore = yield* readOriginMain;
          NodeFS.writeFileSync(NodePath.join(repoDir, "change.txt"), "change\n");

          const { manager, providerCalls } = yield* makeManager({
            providerScenario: {
              defaultBranch: "main",
              prListSequenceByHeadSelector: {
                "octocat:main": [
                  [],
                  [
                    {
                      number: 189,
                      title: "Contribute from main",
                      url: "https://github.com/pingdotgg/codething-mvp/pull/189",
                      baseRefName: "main",
                      headRefName: "main",
                      state: "open",
                      isCrossRepository: true,
                      headRepositoryNameWithOwner: "octocat/codething-mvp",
                      headRepositoryOwnerLogin: "octocat",
                    },
                  ],
                ],
              },
            },
          });

          const result = yield* runStackedAction(manager, {
            cwd: repoDir,
            action: "commit_push_pr",
          });

          expect(result.pr.status).toBe("created");
          expect(yield* readOriginMain).toBe(originBefore);
          expect(
            created(providerCalls).some(
              (call) => call.baseRefName === "main" && call.headSelector === "octocat:main",
            ),
          ).toBe(true);
        }),
      ),

    (it) =>
      it.effect(
        "create_pr publishes to the push remote when the tracked upstream already has HEAD",
        () =>
          Effect.gen(function* () {
            const repoDir = yield* makeRepo();
            const originDir = yield* createBareRemote();
            const forkDir = yield* createBareRemote();
            yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
            yield* runGit(repoDir, ["remote", "add", "fork", forkDir]);
            yield* runGit(repoDir, ["checkout", "-b", "topic"]);
            NodeFS.writeFileSync(NodePath.join(repoDir, "changes.txt"), "change\n");
            yield* runGit(repoDir, ["add", "changes.txt"]);
            yield* runGit(repoDir, ["commit", "-m", "Topic change"]);
            yield* runGit(repoDir, ["push", "-u", "origin", "topic"]);
            yield* configureVisibleRemoteUrlWithLocalRewrite(
              repoDir,
              "origin",
              "git@github.com:pingdotgg/codething-mvp.git",
              originDir,
            );
            yield* configureVisibleRemoteUrlWithLocalRewrite(
              repoDir,
              "fork",
              "git@github.com:octocat/codething-mvp.git",
              forkDir,
            );
            yield* runGit(repoDir, ["config", "remote.pushDefault", "fork"]);

            const { manager, providerCalls } = yield* makeManager();
            const result = yield* runStackedAction(manager, {
              cwd: repoDir,
              action: "create_pr",
            });

            expect(result.push).toMatchObject({ status: "pushed", upstreamBranch: "fork/topic" });
            expect(result.pr.status).toBe("created");
            expect(
              yield* runGit(forkDir, ["--git-dir=.", "log", "-1", "--pretty=%s", "topic"]),
            ).toMatchObject({
              stdout: "Topic change\n",
            });
            expect(created(providerCalls)).toEqual([
              { baseRefName: "main", headSelector: "octocat:topic" },
            ]);
            expect(
              yield* runGit(repoDir, ["rev-parse", "--abbrev-ref", "@{upstream}"]),
            ).toMatchObject({
              stdout: "origin/topic\n",
            });
          }),
      ),

    (it) =>
      it.effect("rejects push/pr actions from detached HEAD", () =>
        Effect.gen(function* () {
          const repoDir = yield* makeRepo();
          yield* runGit(repoDir, ["checkout", "--detach", "HEAD"]);

          const { manager } = yield* makeManager();
          const errorMessage = yield* runStackedAction(manager, {
            cwd: repoDir,
            action: "commit_push",
          }).pipe(
            Effect.flip,
            Effect.map((error) => error.message),
          );
          expect(errorMessage).toContain("detached HEAD");
        }),
      ),
  ],

  "preserving dirty work": [
    (it) =>
      it.effect("create_pr preserves dirty work on an already pushed branch", () =>
        Effect.gen(function* () {
          const repoDir = yield* makeRepo();
          yield* runGit(repoDir, ["checkout", "-b", "feature/pr-only-follow-up"]);
          const remoteDir = yield* createBareRemote();
          yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
          NodeFS.writeFileSync(NodePath.join(repoDir, "pr-only.txt"), "pr only\n");
          yield* runGit(repoDir, ["add", "pr-only.txt"]);
          yield* runGit(repoDir, ["commit", "-m", "PR only branch"]);
          yield* runGit(repoDir, ["push", "-u", "origin", "feature/pr-only-follow-up"]);
          const headBefore = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout;
          NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "staged readme\n");
          yield* runGit(repoDir, ["add", "README.md"]);
          NodeFS.writeFileSync(NodePath.join(repoDir, "pr-only.txt"), "unstaged feature work\n");
          NodeFS.writeFileSync(NodePath.join(repoDir, "untracked.txt"), "untracked work\n");
          const statusBefore = (yield* runGit(repoDir, ["status", "--porcelain"])).stdout;
          const stagedBefore = (yield* runGit(repoDir, ["diff", "--cached"])).stdout;
          let generatedContent: TextGeneration.PrContentGenerationInput | undefined;

          const { manager } = yield* makeManager({
            textGeneration: {
              generatePrContent: (input) => {
                generatedContent = input;
                return Effect.succeed({ title: "PR only branch", body: "Committed feature work" });
              },
            },
            providerScenario: {
              prListSequence: [
                [],
                [
                  {
                    number: 201,
                    title: "PR only branch",
                    url: "https://github.com/pingdotgg/codething-mvp/pull/201",
                    baseRefName: "main",
                    headRefName: "feature/pr-only-follow-up",
                    state: "open",
                    isCrossRepository: false,
                  },
                ],
              ],
            },
          });
          const events: GitActionProgressEvent[] = [];

          const result = yield* runStackedAction(
            manager,
            {
              cwd: repoDir,
              action: "create_pr",
            },
            {
              actionId: "action-pr-only",
              progressReporter: {
                publish: (event) =>
                  Effect.sync(() => {
                    events.push(event);
                  }),
              },
            },
          );

          expect(result.commit.status).toBe("skipped_not_requested");
          expect(result.push.status).toBe("skipped_not_requested");
          expect(result.pr.status).toBe("created");
          expect(generatedContent?.diffPatch).toContain("+pr only");
          expect(generatedContent?.diffPatch).not.toContain("staged readme");
          expect(generatedContent?.diffPatch).not.toContain("unstaged feature work");
          expect((yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout).toBe(headBefore);
          expect((yield* runGit(repoDir, ["status", "--porcelain"])).stdout).toBe(statusBefore);
          expect((yield* runGit(repoDir, ["diff", "--cached"])).stdout).toBe(stagedBefore);
          expect(
            events.filter(
              (event): event is Extract<GitActionProgressEvent, { kind: "phase_started" }> =>
                event.kind === "phase_started",
            ),
          ).toEqual([
            expect.objectContaining({
              kind: "phase_started",
              phase: "pr",
              label: "Preparing PR...",
            }),
            expect.objectContaining({
              kind: "phase_started",
              phase: "pr",
              label: "Generating PR content...",
            }),
            expect.objectContaining({
              kind: "phase_started",
              phase: "pr",
              label: "Creating pull request...",
            }),
          ]);
        }),
      ),
  ],
});
