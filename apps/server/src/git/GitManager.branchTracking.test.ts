// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import { expect } from "vite-plus/test";
import * as GitManager from "./GitManager.ts";
import {
  runGit,
  createBareRemote,
  configureRemote,
  configureVisibleRemoteUrlWithLocalRewrite,
  makeRepo,
  describeGitManager,
} from "./GitManager.repository.testkit.ts";
import {
  type FakeChangeRequest,
  listed,
  listedSelectors,
  createFakeSourceControlProvider,
} from "./GitManager.provider.testkit.ts";
import { makeManager } from "./GitManager.testkit.ts";

describeGitManager({
  "fork repository identity": [
    (it) =>
      it.each([
        [
          "https://github.example.com/team/repository/pull/42?tab=files",
          "github.example.com/team/repository",
        ],
        [
          "https://gitlab.example.com/group/subgroup/repository/-/merge_requests/42",
          "gitlab.example.com/group/subgroup/repository",
        ],
        ["https://bitbucket.org/team/repository/pull-requests/42", "bitbucket.org/team/repository"],
        ["https://codeberg.org/team/repository/pulls/42", "codeberg.org/team/repository"],
        [
          "http://code.example:3000/forgejo/team/repository/pulls/42/files",
          "code.example/forgejo/team/repository",
        ],
        [
          "https://dev.azure.com/org/project/_git/repository/pullrequest/42",
          "dev.azure.com/org/project/_git/repository",
        ],
        [
          "https://org.visualstudio.com/project/_git/repository/pullrequest/42",
          "org.visualstudio.com/project/_git/repository",
        ],
        [
          "https://gitlab.example/group/pull/123/repository/-/merge_requests/42",
          "gitlab.example/group/pull/123/repository",
        ],
        ["https://github.example.com/team/repository/issues/42", null],
      ] as const)("reads the repository from the returned PR URL %s", (url, expected) => {
        expect(GitManager.pullRequestRepositoryKey(url)).toBe(expected);
      }),

    (it) =>
      it.effect("distinguishes Enterprise forks with the same head branch", () =>
        Effect.gen(function* () {
          const repoDir = yield* makeRepo();
          const originDir = yield* createBareRemote();
          const forkDir = yield* createBareRemote();
          yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
          yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
          yield* runGit(repoDir, ["remote", "add", "fork", forkDir]);
          yield* runGit(repoDir, ["checkout", "-b", "feature"]);
          yield* runGit(repoDir, ["push", "-u", "fork", "feature"]);
          yield* configureVisibleRemoteUrlWithLocalRewrite(
            repoDir,
            "origin",
            "git@github.example.com:team/repository.git",
            originDir,
          );
          yield* configureVisibleRemoteUrlWithLocalRewrite(
            repoDir,
            "fork",
            "git@github.example.com:alice/repository.git",
            forkDir,
          );
          const output: FakeChangeRequest[] = [
            {
              number: 2,
              title: "Another fork",
              url: "https://github.example.com/team/repository/pull/2",
              baseRefName: "main",
              headRefName: "feature",
              state: "open",
              updatedAt: "2026-04-08T15:00:00Z",
              isCrossRepository: true,
              headRepositoryNameWithOwner: "bob/repository",
              headRepositoryOwnerLogin: "bob",
            },
            {
              number: 1,
              title: "This fork",
              url: "https://github.example.com/team/repository/pull/1",
              baseRefName: "main",
              headRefName: "feature",
              state: "open",
              updatedAt: "2026-04-07T15:00:00Z",
              isCrossRepository: true,
              headRepositoryNameWithOwner: "alice/repository",
              headRepositoryOwnerLogin: "alice",
            },
          ];
          const { manager } = yield* makeManager({
            providerScenario: {
              prListByHeadSelector: {
                feature: output,
              },
            },
          });
          expect(
            yield* manager.branchPullRequest({ cwd: repoDir, branch: "feature" }),
          ).toMatchObject({
            number: 1,
            repositoryKey: "github.example.com/team/repository",
          });
        }),
      ),

    (it) =>
      it.effect("finds a fork branch's open PR past a full page of other forks' PRs", () =>
        Effect.gen(function* () {
          const repoDir = yield* makeRepo();
          const originDir = yield* createBareRemote();
          const forkDir = yield* createBareRemote();
          yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
          yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
          yield* runGit(repoDir, ["remote", "add", "fork", forkDir]);
          yield* runGit(repoDir, ["checkout", "-b", "feature"]);
          yield* runGit(repoDir, ["push", "-u", "fork", "feature"]);
          yield* configureVisibleRemoteUrlWithLocalRewrite(
            repoDir,
            "origin",
            "git@github.com:team/repository.git",
            originDir,
          );
          yield* configureVisibleRemoteUrlWithLocalRewrite(
            repoDir,
            "fork",
            "git@github.com:alice/repository.git",
            forkDir,
          );
          const otherForks: FakeChangeRequest[] = Array.from({ length: 100 }, (_, index) => ({
            number: 200 - index,
            title: "Update docs",
            url: `https://github.com/team/repository/pull/${200 - index}`,
            baseRefName: "main",
            headRefName: "feature",
            state: "open",
            isCrossRepository: true,
            headRepositoryNameWithOwner: `fork-${index + 1}/repository`,
            headRepositoryOwnerLogin: `fork-${index + 1}`,
          }));
          const { manager, providerCalls } = yield* makeManager({
            providerScenario: {
              prListSequenceByHeadSelector: { feature: [otherForks, otherForks] },
              prListByHeadSelector: {
                "alice:feature": [
                  {
                    number: 1,
                    title: "This fork",
                    url: "https://github.com/team/repository/pull/1",
                    baseRefName: "main",
                    headRefName: "feature",
                    state: "open",
                    isCrossRepository: true,
                    headRepositoryNameWithOwner: "alice/repository",
                    headRepositoryOwnerLogin: "alice",
                  },
                ],
              },
            },
          });

          expect(
            yield* manager.branchPullRequest({ cwd: repoDir, branch: "feature" }),
          ).toMatchObject({
            number: 1,
            state: "open",
          });
          expect(listed(providerCalls).map((call) => [call.headSelector, call.state])).toEqual([
            ["feature", "all"],
            ["alice:feature", "open"],
          ]);
        }),
      ),

    (it) =>
      it.effect.each([
        { remoteUrl: "git@gitlab.com:Group/Subgroup/Fork.git", setUpstream: true },
        { remoteUrl: "git@gitlab.com:Group/Subgroup/Fork.git", setUpstream: false },
        { remoteUrl: "https://gitlab.com/Group/Subgroup/Fork.git", setUpstream: true },
        { remoteUrl: "https://gitlab.com/Group/Subgroup/Fork.git", setUpstream: false },
      ] as const)(
        "matches nested-group forks for $remoteUrl/$setUpstream",
        ({ remoteUrl, setUpstream }) =>
          Effect.gen(function* () {
            const repoDir = yield* makeRepo();
            const originDir = yield* createBareRemote();
            const forkDir = yield* createBareRemote();
            const branch = "feature/NestedGroups";
            yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
            yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
            yield* runGit(repoDir, ["remote", "add", "fork", forkDir]);
            yield* runGit(repoDir, ["checkout", "-b", branch]);
            yield* runGit(repoDir, ["push", ...(setUpstream ? ["-u"] : []), "fork", branch]);
            const upstream = yield* runGit(repoDir, [
              "for-each-ref",
              "--format=%(upstream:short)",
              `refs/heads/${branch}`,
            ]);
            expect(upstream.stdout.trim()).toBe(setUpstream ? `fork/${branch}` : "");
            yield* configureVisibleRemoteUrlWithLocalRewrite(
              repoDir,
              "origin",
              "git@gitlab.com:Group/Upstream/Repository.git",
              originDir,
            );
            yield* configureVisibleRemoteUrlWithLocalRewrite(repoDir, "fork", remoteUrl, forkDir);
            const { manager, providerCalls } = yield* makeManager({
              providerScenario: {
                kind: "gitlab",
                headBranchProbe: null,
                prListOtherwise: [
                  {
                    number: 2,
                    title: "Another subgroup's fork",
                    url: "https://gitlab.com/Group/Upstream/Repository/-/merge_requests/2",
                    baseRefName: "main",
                    headRefName: branch,
                    updatedAt: "2026-04-08T15:00:00Z",
                    isCrossRepository: true,
                    headRepositoryNameWithOwner: "Group/Other/Fork",
                    headRepositoryOwnerLogin: "Group",
                  },
                  {
                    number: 1,
                    title: "This subgroup's fork",
                    url: "https://gitlab.com/Group/Upstream/Repository/-/merge_requests/1",
                    baseRefName: "main",
                    headRefName: branch,
                    updatedAt: "2026-04-07T15:00:00Z",
                    isCrossRepository: true,
                    headRepositoryNameWithOwner: "Group/Subgroup/Fork",
                    headRepositoryOwnerLogin: "Group",
                  },
                ],
              },
            });

            expect(yield* manager.branchPullRequest({ cwd: repoDir, branch })).toMatchObject({
              number: 1,
              repositoryKey: "gitlab.com/group/upstream/repository",
            });
            expect(listed(providerCalls).length).toBeGreaterThan(0);
            for (const call of listed(providerCalls)) {
              expect(call.headSelector.endsWith(branch)).toBe(true);
              expect(call.state).toBe("all");
            }
          }),
      ),

    (it) =>
      it.effect("matches a GitCafe PR to its branch through a percent-escaped HTTPS origin", () =>
        Effect.gen(function* () {
          const repoDir = yield* makeRepo();
          const originDir = yield* createBareRemote();
          yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
          yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
          yield* runGit(repoDir, ["checkout", "-b", "feature"]);
          yield* runGit(repoDir, ["push", "-u", "origin", "feature"]);
          yield* configureVisibleRemoteUrlWithLocalRewrite(
            repoDir,
            "origin",
            "https://git.cafe/%74eam/project.git",
            originDir,
          );
          const fake = createFakeSourceControlProvider({
            kind: "gitcafe",
            headBranchProbe: null,
            prListOtherwise: [
              {
                number: 7,
                title: "Feature",
                url: "https://git.cafe/team/project/pulls/7",
                baseRefName: "main",
                headRefName: "feature",
                isCrossRepository: false,
                headRepositoryNameWithOwner: "team/project",
                headRepositoryOwnerLogin: "team",
              },
            ],
          });
          const { manager } = yield* makeManager({
            sourceControlProvider: {
              ...fake.service,
              repositoryNameFromRemoteUrl: (url) =>
                decodeURIComponent(url.replace(/^https:\/\/git\.cafe\/(.+)\.git$/u, "$1")),
            },
          });

          expect(
            yield* manager.branchPullRequest({ cwd: repoDir, branch: "feature" }),
          ).toMatchObject({
            number: 7,
          });
        }),
      ),

    (it) =>
      it.effect(
        "status ignores unrelated fork PRs when the current branch tracks the same repository",
        () =>
          Effect.gen(function* () {
            const repoDir = yield* makeRepo();
            const remoteDir = yield* createBareRemote();
            yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
            yield* runGit(repoDir, ["push", "-u", "origin", "main"]);

            const { manager } = yield* makeManager({
              providerScenario: {
                prListSequence: [
                  [
                    {
                      number: 1661,
                      title: "Fork PR from main",
                      url: "https://github.com/pingdotgg/t3code/pull/1661",
                      baseRefName: "main",
                      headRefName: "main",
                      state: "open",
                      updatedAt: "2026-04-01T15:00:00Z",
                      isCrossRepository: true,
                      headRepositoryNameWithOwner: "lnieuwenhuis/t3code",
                      headRepositoryOwnerLogin: "lnieuwenhuis",
                    },
                  ],
                ],
              },
            });

            const status = yield* manager.status({ cwd: repoDir });
            expect(status.refName).toBe("main");
            expect(status.pr).toBeNull();
          }),
      ),

    (it) =>
      it.effect("status detects cross-repo PRs from the upstream remote URL owner", () =>
        Effect.gen(function* () {
          const repoDir = yield* makeRepo();
          const forkDir = yield* createBareRemote();
          yield* runGit(repoDir, ["remote", "add", "fork-seed", forkDir]);
          // Origin is the base repository; a lone remote would be the base itself.
          yield* runGit(repoDir, [
            "remote",
            "add",
            "origin",
            "git@github.com:pingdotgg/codething-mvp.git",
          ]);
          yield* runGit(repoDir, ["checkout", "-b", "statemachine"]);
          NodeFS.writeFileSync(NodePath.join(repoDir, "fork-pr.txt"), "fork pr\n");
          yield* runGit(repoDir, ["add", "fork-pr.txt"]);
          yield* runGit(repoDir, ["commit", "-m", "Fork PR branch"]);
          yield* runGit(repoDir, ["push", "-u", "fork-seed", "statemachine"]);
          yield* runGit(repoDir, ["checkout", "-b", "t3code/pr-488/statemachine"]);
          yield* runGit(repoDir, ["branch", "--set-upstream-to", "fork-seed/statemachine"]);
          yield* configureVisibleRemoteUrlWithLocalRewrite(
            repoDir,
            "fork-seed",
            "git@github.com:jasonLaster/codething-mvp.git",
            forkDir,
          );

          const { manager, providerCalls } = yield* makeManager({
            providerScenario: {
              prListSequence: [
                [
                  {
                    number: 488,
                    title: "Rebase this PR on latest main",
                    url: "https://github.com/pingdotgg/codething-mvp/pull/488",
                    baseRefName: "main",
                    headRefName: "statemachine",
                    state: "open",
                    updatedAt: "2026-03-10T07:00:00Z",
                    isCrossRepository: true,
                    headRepositoryNameWithOwner: "jasonLaster/codething-mvp",
                    headRepositoryOwnerLogin: "jasonLaster",
                  },
                ],
              ],
            },
          });

          const status = yield* manager.status({ cwd: repoDir });
          expect(status.refName).toBe("t3code/pr-488/statemachine");
          expect(status.pr).toEqual({
            number: 488,
            title: "Rebase this PR on latest main",
            url: "https://github.com/pingdotgg/codething-mvp/pull/488",
            baseRef: "main",
            headRef: "statemachine",
            state: "open",
            updatedAt: "2026-03-10T07:00:00.000Z",
          });
          expect(providerCalls).toContainEqual({
            operation: "listChangeRequests",
            headSelector: "statemachine",
            state: "all",
            limit: 100,
          });
        }),
      ),

    (it) =>
      it.effect("status preserves a fork PR whose head is named after the default branch", () =>
        Effect.gen(function* () {
          const repoDir = yield* makeRepo();
          const originDir = yield* createBareRemote();
          const forkDir = yield* createBareRemote();
          yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
          yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
          yield* runGit(repoDir, ["remote", "set-head", "origin", "main"]);
          yield* runGit(repoDir, ["remote", "add", "fork-seed", forkDir]);
          yield* runGit(repoDir, ["push", "fork-seed", "main"]);
          yield* runGit(repoDir, ["checkout", "-b", "t3code/pr-777/main"]);
          yield* runGit(repoDir, ["branch", "--set-upstream-to", "fork-seed/main"]);
          yield* configureVisibleRemoteUrlWithLocalRewrite(
            repoDir,
            "fork-seed",
            "git@github.com:contributor/codething-mvp.git",
            forkDir,
          );

          const { manager, providerCalls } = yield* makeManager({
            providerScenario: {
              prListByHeadSelector: {
                "contributor:main": [
                  {
                    number: 777,
                    title: "Fork PR from main",
                    url: "https://github.com/pingdotgg/codething-mvp/pull/777",
                    baseRefName: "main",
                    headRefName: "main",
                    state: "open",
                    updatedAt: "2026-03-10T07:00:00Z",
                    isCrossRepository: true,
                    headRepositoryNameWithOwner: "contributor/codething-mvp",
                    headRepositoryOwnerLogin: "contributor",
                  },
                ],
              },
            },
          });

          const status = yield* manager.status({ cwd: repoDir });
          expect(status.refName).toBe("t3code/pr-777/main");
          expect(status.pr).toEqual({
            number: 777,
            title: "Fork PR from main",
            url: "https://github.com/pingdotgg/codething-mvp/pull/777",
            baseRef: "main",
            headRef: "main",
            state: "open",
            updatedAt: "2026-03-10T07:00:00.000Z",
          });
          expect(providerCalls).toContainEqual({
            operation: "listChangeRequests",
            headSelector: "contributor:main",
            state: "all",
            limit: 100,
          });
        }),
      ),
  ],

  "branch upstreams": [
    (it) =>
      it.effect(
        "status ignores synthetic local branch aliases when the upstream remote name contains slashes",
        () =>
          Effect.gen(function* () {
            const repoDir = yield* makeRepo();
            const originDir = yield* createBareRemote();
            const upstreamDir = yield* createBareRemote();
            yield* configureRemote(repoDir, "origin", originDir, "origin");
            yield* configureRemote(repoDir, "my-org/upstream", upstreamDir, "my-org/upstream");

            yield* runGit(repoDir, ["checkout", "-b", "effect-atom"]);
            yield* runGit(repoDir, ["push", "-u", "origin", "effect-atom"]);
            yield* runGit(repoDir, ["push", "-u", "my-org/upstream", "effect-atom"]);
            yield* configureVisibleRemoteUrlWithLocalRewrite(
              repoDir,
              "origin",
              "git@github.com:pingdotgg/codething-mvp.git",
              originDir,
            );
            yield* runGit(repoDir, ["config", "remote.origin.pushurl", originDir]);
            yield* configureVisibleRemoteUrlWithLocalRewrite(
              repoDir,
              "my-org/upstream",
              "ssh://git@github.com/pingdotgg/codething-mvp.git",
              upstreamDir,
            );
            yield* runGit(repoDir, ["config", "remote.my-org/upstream.pushurl", upstreamDir]);
            yield* runGit(repoDir, ["checkout", "main"]);
            yield* runGit(repoDir, ["branch", "-D", "effect-atom"]);
            yield* runGit(repoDir, ["checkout", "--track", "my-org/upstream/effect-atom"]);

            const { manager, providerCalls } = yield* makeManager({
              providerScenario: {
                prListByHeadSelector: {
                  "effect-atom": [
                    {
                      number: 1618,
                      title: "Correct PR",
                      url: "https://github.com/pingdotgg/t3code/pull/1618",
                      baseRefName: "main",
                      headRefName: "effect-atom",
                      state: "open",
                      updatedAt: "2026-03-01T10:00:00Z",
                    },
                  ],
                  "upstream/effect-atom": [
                    {
                      number: 1518,
                      title: "Wrong PR",
                      url: "https://github.com/pingdotgg/t3code/pull/1518",
                      baseRefName: "main",
                      headRefName: "upstream/effect-atom",
                      state: "open",
                      updatedAt: "2026-04-01T10:00:00Z",
                    },
                  ],
                },
              },
            });

            const status = yield* manager.status({ cwd: repoDir });
            expect(status.refName).toBe("upstream/effect-atom");
            expect(status.pr).toEqual({
              number: 1618,
              title: "Correct PR",
              url: "https://github.com/pingdotgg/t3code/pull/1618",
              baseRef: "main",
              headRef: "effect-atom",
              state: "open",
              updatedAt: "2026-03-01T10:00:00.000Z",
            });
            expect(listedSelectors(providerCalls).includes("upstream/effect-atom")).toBe(false);
            expect(listedSelectors(providerCalls).includes("pingdotgg:upstream/effect-atom")).toBe(
              false,
            );
            expect(
              listedSelectors(providerCalls).includes("my-org/upstream:upstream/effect-atom"),
            ).toBe(false);
          }),
      ),

    (it) =>
      it.effect("status hides merged PRs on the default branch", () =>
        Effect.gen(function* () {
          const repoDir = yield* makeRepo();

          const { manager } = yield* makeManager({
            providerScenario: {
              prListSequence: [
                [
                  {
                    number: 23,
                    title: "Merged PR",
                    url: "https://github.com/pingdotgg/codething-mvp/pull/23",
                    baseRefName: "feature/status-default-branch-target",
                    headRefName: "main",
                    state: "merged",
                    mergedAt: "2026-01-30T10:00:00Z",
                    updatedAt: "2026-01-30T10:00:00Z",
                  },
                ],
              ],
            },
          });

          const status = yield* manager.status({ cwd: repoDir });
          expect(status.refName).toBe("main");
          expect(status.pr).toBeNull();
        }),
      ),

    (it) =>
      it.effect(
        "status does not inherit a merged PR from a feature branch's default upstream",
        () =>
          Effect.gen(function* () {
            const repoDir = yield* makeRepo();
            const remoteDir = yield* createBareRemote();
            yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
            yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
            yield* runGit(repoDir, ["remote", "set-head", "origin", "main"]);
            yield* runGit(repoDir, ["checkout", "-b", "feature/from-main", "origin/main"]);

            const { manager, providerCalls } = yield* makeManager({
              providerScenario: {
                prListSequence: [
                  [
                    {
                      number: 54,
                      title: "Reverse merge from main",
                      url: "https://github.com/pingdotgg/codething-mvp/pull/54",
                      baseRefName: "je-filter-list",
                      headRefName: "main",
                      state: "merged",
                      mergedAt: "2023-09-28T03:21:10Z",
                      updatedAt: "2023-09-28T03:21:10Z",
                    },
                  ],
                ],
              },
            });

            const status = yield* manager.status({ cwd: repoDir });
            expect(status.refName).toBe("feature/from-main");
            expect(status.pr).toBeNull();
            expect(listed(providerCalls).length > 0).toBe(false);
          }),
      ),

    (it) =>
      it.effect("branch PR lookup in a fork checkout follows the branch's own published ref", () =>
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
          yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
          yield* runGit(repoDir, ["remote", "set-head", "origin", "main"]);
          // What a new worktree thread gets: its start point as upstream, nothing published.
          yield* runGit(repoDir, ["branch", "--track", "t3code/new-thread", "origin/main"]);
          yield* runGit(repoDir, ["branch", "--track", "feature/published", "origin/main"]);
          yield* runGit(repoDir, ["branch", "--track", "t3code/pr-300/main", "origin/main"]);
          yield* runGit(repoDir, ["branch", "--track", "feature/fork-merged", "origin/main"]);
          yield* runGit(repoDir, ["branch", "--track", "feature/fork-open", "origin/main"]);
          yield* runGit(repoDir, [
            "push",
            "origin",
            "feature/published",
            "feature/fork-merged",
            "feature/fork-open",
          ]);
          yield* configureVisibleRemoteUrlWithLocalRewrite(
            repoDir,
            "origin",
            "git@github.com:contributor/codething-mvp.git",
            forkDir,
          );

          const forkPullRequest = {
            baseRefName: "main",
            isCrossRepository: true,
            headRepositoryNameWithOwner: "contributor/codething-mvp",
            headRepositoryOwnerLogin: "contributor",
          } as const;
          const { service, calls } = createFakeSourceControlProvider({
            prListByRepository: {
              "contributor/codething-mvp": [
                {
                  number: 12,
                  title: "Merged inside the fork",
                  url: "https://github.com/contributor/codething-mvp/pull/12",
                  baseRefName: "main",
                  headRefName: "feature/fork-merged",
                  state: "merged",
                  isCrossRepository: false,
                  headRepositoryNameWithOwner: "contributor/codething-mvp",
                  headRepositoryOwnerLogin: "contributor",
                },
                {
                  number: 13,
                  title: "Open inside the fork",
                  url: "https://github.com/contributor/codething-mvp/pull/13",
                  baseRefName: "main",
                  headRefName: "feature/fork-open",
                  state: "open",
                  isCrossRepository: false,
                  headRepositoryNameWithOwner: "contributor/codething-mvp",
                  headRepositoryOwnerLogin: "contributor",
                },
              ],
            },
            prListByHeadSelector: {
              "contributor:main": [
                {
                  ...forkPullRequest,
                  number: 300,
                  title: "Fork main",
                  url: "https://github.com/pingdotgg/codething-mvp/pull/300",
                  headRefName: "main",
                  state: "merged",
                },
              ],
              "feature/published": [
                {
                  ...forkPullRequest,
                  number: 224,
                  title: "Fork feature",
                  url: "https://github.com/pingdotgg/codething-mvp/pull/224",
                  headRefName: "feature/published",
                  state: "open",
                },
              ],
            },
          });
          const { manager } = yield* makeManager({
            sourceControlProvider: {
              ...service,
              createsChangeRequestsIn: ({ repository }) =>
                Effect.succeed(repository === "pingdotgg/codething-mvp"),
            },
          });

          const unpublished = yield* manager.branchPullRequest({
            cwd: repoDir,
            branch: "t3code/new-thread",
          });
          expect(unpublished).toBeNull();
          expect(listedSelectors(calls)).toEqual([]);

          const published = yield* manager.branchPullRequest({
            cwd: repoDir,
            branch: "feature/published",
          });
          expect(published?.number).toBe(224);

          const pullRequestWorktree = yield* manager.branchPullRequest({
            cwd: repoDir,
            branch: "t3code/pr-300/main",
          });
          expect(pullRequestWorktree?.number).toBe(300);

          // Status keeps searching upstream only, so Create PR there stays available.
          expect(
            yield* manager.branchPullRequest({ cwd: repoDir, branch: "feature/fork-merged" }),
          ).toBeNull();
          // Cleanup also accepts a pull request merged inside the fork.
          const mergedInFork = yield* manager.branchPullRequest(
            { cwd: repoDir, branch: "feature/fork-merged" },
            { refresh: true, includeHeadRepository: true },
          );
          expect(mergedInFork).toMatchObject({
            number: 12,
            state: "merged",
            repositoryKey: "github.com/contributor/codething-mvp",
          });
          expect(
            yield* manager.branchPullRequest(
              { cwd: repoDir, branch: "feature/fork-open" },
              { refresh: true, includeHeadRepository: true },
            ),
          ).toBeNull();
        }),
      ),

    (it) =>
      it.effect("branch PR lookup ignores the PR of a local branch the branch tracks", () =>
        Effect.gen(function* () {
          const repoDir = yield* makeRepo();
          const remoteDir = yield* createBareRemote();
          yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
          yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
          yield* runGit(repoDir, ["remote", "set-head", "origin", "main"]);
          yield* runGit(repoDir, ["checkout", "-b", "develop"]);
          yield* runGit(repoDir, ["push", "-u", "origin", "develop"]);
          // `--track` from a local branch, or `branch.autoSetupMerge=always`, records remote ".".
          yield* runGit(repoDir, ["checkout", "-b", "feature/local-base", "--track", "develop"]);

          const { manager, providerCalls } = yield* makeManager({
            providerScenario: {
              prListByHeadSelector: {
                develop: [
                  {
                    number: 61,
                    title: "Release develop",
                    url: "https://github.com/pingdotgg/codething-mvp/pull/61",
                    baseRefName: "main",
                    headRefName: "develop",
                    state: "open",
                    updatedAt: "2026-05-01T10:00:00Z",
                  },
                ],
                // Someone else's branch of the same name; this one was never pushed.
                "feature/local-base": [
                  {
                    number: 62,
                    title: "Another local base",
                    url: "https://github.com/pingdotgg/codething-mvp/pull/62",
                    baseRefName: "main",
                    headRefName: "feature/local-base",
                    state: "open",
                    updatedAt: "2026-05-01T10:00:00Z",
                  },
                ],
              },
            },
          });

          const status = yield* manager.status({ cwd: repoDir });
          expect(status.refName).toBe("feature/local-base");
          expect(status.pr).toBeNull();
          expect(listedSelectors(providerCalls).includes("develop")).toBe(false);

          const branchPullRequest = yield* manager.branchPullRequest({
            cwd: repoDir,
            branch: "feature/local-base",
          });
          expect(branchPullRequest).toBeNull();
        }),
      ),

    (it) =>
      it.effect(
        "status does not inherit a release PR from a worktree's non-default base upstream",
        () =>
          Effect.gen(function* () {
            const repoDir = yield* makeRepo();
            const remoteDir = yield* createBareRemote();
            yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
            yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
            yield* runGit(repoDir, ["push", "origin", "main:dev"]);
            yield* runGit(repoDir, ["fetch", "origin"]);
            yield* runGit(repoDir, ["remote", "set-head", "origin", "main"]);
            yield* runGit(repoDir, ["checkout", "-b", "feature/from-dev", "origin/dev"]);
            yield* runGit(repoDir, ["config", "branch.feature/from-dev.t3-merge-base", "dev"]);

            const { manager, providerCalls } = yield* makeManager({
              providerScenario: {
                prListByHeadSelector: {
                  dev: [
                    {
                      number: 49,
                      title: "Release dev to main",
                      url: "https://github.com/pingdotgg/codething-mvp/pull/49",
                      baseRefName: "main",
                      headRefName: "dev",
                      state: "merged",
                      updatedAt: "2026-08-20T10:00:00Z",
                    },
                  ],
                },
              },
            });

            const status = yield* manager.status({ cwd: repoDir });
            expect(status.refName).toBe("feature/from-dev");
            expect(status.pr).toBeNull();
            expect(listedSelectors(providerCalls).includes("dev")).toBe(false);
          }),
      ),

    (it) =>
      it.effect(
        "status finds a PR pushed under the branch's own name despite a default upstream",
        () =>
          Effect.gen(function* () {
            const repoDir = yield* makeRepo();
            const remoteDir = yield* createBareRemote();
            yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
            yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
            yield* runGit(repoDir, ["remote", "set-head", "origin", "main"]);
            yield* runGit(repoDir, ["checkout", "-b", "feature/pushed-plain", "origin/main"]);
            yield* runGit(repoDir, ["push", "origin", "feature/pushed-plain"]);

            const { manager, providerCalls } = yield* makeManager({
              providerScenario: {
                prListByHeadSelector: {
                  "feature/pushed-plain": [
                    {
                      number: 88,
                      title: "Pushed without -u",
                      url: "https://github.com/pingdotgg/codething-mvp/pull/88",
                      baseRefName: "main",
                      headRefName: "feature/pushed-plain",
                      state: "open",
                      updatedAt: "2026-05-01T10:00:00Z",
                    },
                  ],
                },
              },
            });

            const status = yield* manager.status({ cwd: repoDir });
            expect(status.refName).toBe("feature/pushed-plain");
            expect(status.pr?.number).toBe(88);
            expect(listedSelectors(providerCalls).includes("main")).toBe(false);
          }),
      ),

    (it) =>
      it.effect(
        "status finds a fork PR pushed under the branch's own name despite a default upstream",
        () =>
          Effect.gen(function* () {
            const repoDir = yield* makeRepo();
            const originDir = yield* createBareRemote();
            const forkDir = yield* createBareRemote();
            yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
            yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
            yield* runGit(repoDir, ["remote", "set-head", "origin", "main"]);
            yield* configureRemote(repoDir, "team/fork", forkDir, "team/fork");
            yield* runGit(repoDir, ["checkout", "-b", "feature/fork-plain", "origin/main"]);
            yield* runGit(repoDir, ["push", "team/fork", "feature/fork-plain"]);
            yield* configureVisibleRemoteUrlWithLocalRewrite(
              repoDir,
              "origin",
              "git@github.com:pingdotgg/codething-mvp.git",
              originDir,
            );
            yield* configureVisibleRemoteUrlWithLocalRewrite(
              repoDir,
              "team/fork",
              "git@github.com:contributor/codething-mvp.git",
              forkDir,
            );

            const { manager, providerCalls } = yield* makeManager({
              providerScenario: {
                prListByHeadSelector: {
                  "feature/fork-plain": [
                    {
                      number: 89,
                      title: "Fork PR pushed without -u",
                      url: "https://github.com/pingdotgg/codething-mvp/pull/89",
                      baseRefName: "main",
                      headRefName: "feature/fork-plain",
                      state: "open",
                      updatedAt: "2026-05-01T10:00:00Z",
                      isCrossRepository: true,
                      headRepositoryNameWithOwner: "contributor/codething-mvp",
                      headRepositoryOwnerLogin: "contributor",
                    },
                  ],
                },
              },
            });

            const status = yield* manager.status({ cwd: repoDir });
            expect(status.pr?.number).toBe(89);
            expect(listedSelectors(providerCalls).includes("feature/fork-plain")).toBe(true);
            expect(
              listedSelectors(providerCalls).some((selector) =>
                selector.startsWith("contributor:"),
              ),
            ).toBe(false);
            expect(listedSelectors(providerCalls).includes("main")).toBe(false);
          }),
      ),
  ],
});
