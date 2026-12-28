// oxlint-disable effecttsgo/node-builtin-import -- This test exercises the host runtime using real Node fixture APIs.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import { expect } from "vite-plus/test";
import {
  runGit,
  createBareRemote,
  makeRepo,
  describeGitManager,
} from "./GitManager.repository.testkit.ts";
import { preparePullRequestThread, makeManager, asThreadId } from "./GitManager.testkit.ts";

describeGitManager({
  "fork pull request worktrees": [
    (it) =>
      it.effect("leaves origin refs untouched when preparing a fork PR worktree", () =>
        Effect.gen(function* () {
          const repoDir = yield* makeRepo();
          const originDir = yield* createBareRemote();
          const forkDir = yield* createBareRemote();
          yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
          yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
          yield* runGit(repoDir, ["remote", "add", "fork-seed", forkDir]);
          yield* runGit(repoDir, ["checkout", "-b", "fork-main-collision"]);
          NodeFS.writeFileSync(NodePath.join(repoDir, "contributor.txt"), "contributor\n");
          yield* runGit(repoDir, ["add", "contributor.txt"]);
          yield* runGit(repoDir, ["commit", "-m", "Contributor commit on the fork main"]);
          yield* runGit(repoDir, ["push", "-u", "fork-seed", "fork-main-collision:main"]);
          yield* runGit(repoDir, ["checkout", "-b", "feature/root-work", "main"]);
          const mainWorktreePath = NodePath.join(
            repoDir,
            "..",
            `local-main-${NodePath.basename(repoDir)}`,
          );
          yield* runGit(repoDir, ["worktree", "add", mainWorktreePath, "main"]);
          // Preparing the fork PR can refresh the fork's refs. The base remote must stay put.
          const originRefs = runGit(repoDir, [
            "for-each-ref",
            "--format=%(refname) %(objectname)",
            "refs/remotes/origin",
          ]).pipe(Effect.map((result) => result.stdout));
          const originRefsBefore = yield* originRefs;
          const { manager } = yield* makeManager({
            providerScenario: {
              pullRequest: {
                number: 94,
                title: "Fork main collision PR",
                url: "https://github.com/pingdotgg/codething-mvp/pull/94",
                baseRefName: "main",
                headRefName: "main",
                state: "open",
                isCrossRepository: true,
                headRepositoryNameWithOwner: "octocat/codething-mvp",
                headRepositoryOwnerLogin: "octocat",
              },
              repositoryCloneUrls: {
                "octocat/codething-mvp": {
                  url: forkDir,
                  sshUrl: forkDir,
                },
              },
            },
          });

          const result = yield* preparePullRequestThread(manager, {
            cwd: repoDir,
            reference: "94",
            mode: "worktree",
            threadId: asThreadId("thread-pr-fork-main-collision"),
          });

          expect(result.isOnPullRequestHead).toBe(true);
          expect(yield* originRefs).toBe(originRefsBefore);
        }),
      ),
  ],
});
