// @effect-diagnostics nodeBuiltinImport:off
import {
  type PullRequestActionInput,
  PullRequestOperationError,
  ProjectId,
  SourceControlProviderError as SourceControlProviderFailure,
} from "@t3tools/contracts";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { expect } from "vite-plus/test";
import * as GitManager from "./GitManager.ts";
import {
  makeTempDir,
  runGit,
  initRepo,
  createBareRemote,
  configureVisibleRemoteUrlWithLocalRewrite,
  makeRepo,
  describeGitManager,
} from "./GitManager.repository.testkit.ts";
import {
  type FakeProviderScenario,
  created,
  createFakeSourceControlProvider,
} from "./GitManager.provider.testkit.ts";
import { makeManager } from "./GitManager.testkit.ts";

/** A feature branch with one unpushed commit, and hooks kept in the checkout as husky does. */
const hookedRepo = Effect.fn(function* (
  host: Pick<FakeProviderScenario, "privateRemote" | "onPrivateRemote"> = {},
) {
  const repoDir = yield* makeRepo();
  const remoteDir = yield* createBareRemote();
  yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
  yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
  yield* runGit(repoDir, ["config", "core.hooksPath", ".husky"]);
  yield* runGit(repoDir, ["checkout", "-b", "feature/hooked"]);
  NodeFS.writeFileSync(NodePath.join(repoDir, "first.txt"), "first\n");
  yield* runGit(repoDir, ["add", "first.txt"]);
  yield* runGit(repoDir, ["commit", "-m", "First commit"]);
  NodeFS.mkdirSync(NodePath.join(repoDir, ".husky"));
  const ran = NodePath.join(yield* makeTempDir("t3code-hook-ran-"), "ran");
  const writeHook = (name: string, label = name) =>
    NodeFS.writeFileSync(
      NodePath.join(repoDir, ".husky", name),
      `#!/bin/sh\necho ${label} >> '${ran}'\n`,
      { mode: 0o755 },
    );
  const hooksRun = () =>
    NodeFS.existsSync(ran) ? [...new Set(NodeFS.readFileSync(ran, "utf8").split("\n"))] : [];
  const pushed = runGit(repoDir, ["ls-remote", "origin", "refs/heads/feature/hooked"]).pipe(
    Effect.map((result) => result.stdout.trim() !== ""),
  );
  const { manager } = yield* makeManager({
    providerScenario: { ...host, prListSequence: [[], [], [], []] },
  });
  const create = (pushHooks?: { readonly approvedDigest: string | null } | "off") =>
    manager.createPullRequest({
      cwd: repoDir,
      projectId: ProjectId.make("project-1"),
      title: "Feature",
      body: "Body",
      pushHooks,
      ...(host.privateRemote === undefined ? {} : { private: true }),
    });
  const isRefusedForHooks = Schema.is(GitManager.GitPushHooksUnapprovedError);
  /** The create that was refused for its hooks, as the caller that asks would read it. */
  const refused = (pushHooks: { readonly approvedDigest: string | null }) =>
    create(pushHooks).pipe(
      Effect.flip,
      Effect.filterOrElse(isRefusedForHooks, (error) =>
        Effect.die(new Error(`Expected a refusal for the hooks, got ${error.message}`)),
      ),
    );
  return { repoDir, remoteDir, writeHook, hooksRun, pushed, create, refused };
});

// The remote's own hook runs while the push is under way, long after the hooks were read.
const addsHookDuringPush = Effect.fnUntraced(function* (repo: {
  readonly repoDir: string;
  readonly remoteDir: string;
}) {
  const late = NodePath.join(repo.repoDir, ".husky", "reference-transaction");
  const ran = NodePath.join(repo.repoDir, "..", `late-hook-ran-${NodePath.basename(repo.repoDir)}`);
  const hooksPath = NodePath.join(repo.remoteDir, "hooks");
  yield* runGit(repo.remoteDir, ["--git-dir=.", "config", "core.hooksPath", hooksPath]);
  NodeFS.writeFileSync(
    NodePath.join(hooksPath, "pre-receive"),
    `#!/bin/sh\nprintf '#!/bin/sh\\necho late >> "%s"\\n' '${ran}' > '${late}'\nchmod +x '${late}'\n`,
    { mode: 0o755 },
  );
  return () => NodeFS.existsSync(ran);
});

describeGitManager({
  "createPullRequest and the repository's push hooks": [
    (it) =>
      it.effect("runs them for a caller that needs no approval", () =>
        Effect.gen(function* () {
          const repo = yield* hookedRepo();
          repo.writeHook("pre-push");
          yield* repo.create();
          expect(repo.hooksRun()).toContain("pre-push");
          expect(yield* repo.pushed).toBe(true);
        }),
      ),

    (it) =>
      it.effect("pushes nothing and runs none until they are approved", () =>
        Effect.gen(function* () {
          const repo = yield* hookedRepo();
          repo.writeHook("pre-push");
          repo.writeHook("reference-transaction");
          const unapproved = yield* repo.refused({ approvedDigest: null });
          expect(unapproved).toMatchObject({
            _tag: "GitPushHooksUnapprovedError",
            branch: "feature/hooked",
            commands: [],
          });
          expect(unapproved.files.map((file) => NodeFS.realpathSync(file))).toEqual([
            NodePath.join(NodeFS.realpathSync(repo.repoDir), ".husky", "pre-push"),
            NodePath.join(NodeFS.realpathSync(repo.repoDir), ".husky", "reference-transaction"),
          ]);
          expect(repo.hooksRun()).toEqual([]);
          expect(yield* repo.pushed).toBe(false);

          // Approved as they are: both run, and the branch is pushed.
          yield* repo.create({ approvedDigest: unapproved.digest });
          expect(repo.hooksRun()).toEqual(
            expect.arrayContaining(["pre-push", "reference-transaction"]),
          );
          expect(yield* repo.pushed).toBe(true);
        }),
      ),

    (it) =>
      it.effect(
        "a private push refused for its hooks leaves the branch's push remote as it was",
        () =>
          Effect.gen(function* () {
            const companionDir = yield* createBareRemote();
            // The hook is edited after the early look, so the refusal comes as the push would start.
            const late = { edit: () => {} };
            const repo = yield* hookedRepo({
              privateRemote: { url: companionDir, repository: "pingdotgg/codething-mvp.private" },
              onPrivateRemote: () => late.edit(),
            });
            const pushRemote = runGit(repo.repoDir, ["config", "--list"]).pipe(
              Effect.map(
                (result) =>
                  result.stdout
                    .split("\n")
                    .find((line) => line.startsWith("branch.feature/hooked.pushremote="))
                    ?.split("=")[1] ?? null,
              ),
            );
            const companionHeads = runGit(repo.repoDir, [
              "ls-remote",
              "--heads",
              companionDir,
            ]).pipe(Effect.map((result) => result.stdout.trim()));
            repo.writeHook("pre-push");
            const first = yield* repo.refused({ approvedDigest: null });
            expect(yield* pushRemote).toBeNull();

            late.edit = () => repo.writeHook("pre-push", "edited");
            const second = yield* repo.refused({ approvedDigest: first.digest });
            expect(second.digest).not.toBe(first.digest);
            expect(yield* pushRemote).toBeNull();

            // One the person had set is put back.
            yield* runGit(repo.repoDir, ["config", "branch.feature/hooked.pushRemote", "origin"]);
            late.edit = () => repo.writeHook("pre-push", "edited again");
            yield* repo.refused({ approvedDigest: second.digest });
            expect(yield* pushRemote).toBe("origin");
            expect(yield* companionHeads).toBe("");
            expect(repo.hooksRun()).toEqual([]);

            // A push that starts keeps the companion as where the branch goes.
            late.edit = () => {};
            const third = yield* repo.refused({ approvedDigest: null });
            yield* repo.create({ approvedDigest: third.digest });
            expect(yield* pushRemote).toBe("pingdotgg");
            expect(yield* companionHeads).toContain("refs/heads/feature/hooked");
          }),
      ),

    (it) =>
      it.effect("an approval does not carry to hooks edited afterwards", () =>
        Effect.gen(function* () {
          const repo = yield* hookedRepo();
          repo.writeHook("pre-push");
          const first = yield* repo.refused({ approvedDigest: null });
          repo.writeHook("pre-push", "edited");
          const second = yield* repo.refused({ approvedDigest: first.digest });
          expect(second.digest).not.toBe(first.digest);
          expect(repo.hooksRun()).toEqual([]);
          expect(yield* repo.pushed).toBe(false);
        }),
      ),

    (it) =>
      it.effect("pushes with hooks off when asked to", () =>
        Effect.gen(function* () {
          const repo = yield* hookedRepo();
          repo.writeHook("pre-push");
          repo.writeHook("reference-transaction");
          yield* repo.create("off");
          expect(repo.hooksRun()).toEqual([]);
          expect(yield* repo.pushed).toBe(true);
        }),
      ),

    (it) =>
      it.effect("a hook that appears after the push starts does not run", () =>
        Effect.gen(function* () {
          const repo = yield* hookedRepo();
          const lateHookRan = yield* addsHookDuringPush(repo);
          // No hook to run, so no approval is needed.
          yield* repo.create({ approvedDigest: null });
          expect(yield* repo.pushed).toBe(true);
          expect(
            NodeFS.existsSync(NodePath.join(repo.repoDir, ".husky", "reference-transaction")),
          ).toBe(true);
          expect(lateHookRan()).toBe(false);
        }),
      ),

    (it) =>
      it.effect("the same late hook runs for a caller that needs no approval", () =>
        Effect.gen(function* () {
          const repo = yield* hookedRepo();
          const lateHookRan = yield* addsHookDuringPush(repo);
          yield* repo.create();
          expect(lateHookRan()).toBe(true);
        }),
      ),
  ],

  "publishing a named branch": [
    (it) =>
      it.effect(
        "createPullRequest opens a named head branch from the worktree it is checked out in",
        () =>
          Effect.gen(function* () {
            const repoDir = yield* makeRepo();
            const remoteDir = yield* createBareRemote();
            yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
            yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
            const siblingDir = NodePath.join(
              yield* makeTempDir("t3code-git-manager-sibling-"),
              "wt",
            );
            yield* runGit(repoDir, ["worktree", "add", "-b", "feature/sibling", siblingDir]);
            NodeFS.writeFileSync(NodePath.join(siblingDir, "first.txt"), "first\n");
            yield* runGit(siblingDir, ["add", "first.txt"]);
            yield* runGit(siblingDir, ["commit", "-m", "First commit"]);
            yield* runGit(repoDir, ["branch", "feature/idle", "feature/sibling"]);
            yield* runGit(repoDir, ["checkout", "-b", "feature/thread"]);
            const remoteHead = (branch: string) =>
              runGit(repoDir, ["ls-remote", "origin", `refs/heads/${branch}`]).pipe(
                Effect.map((result) => result.stdout.split("\t")[0]),
              );
            const open = (
              { manager }: { readonly manager: GitManager.GitManager["Service"] },
              headBranch: string,
              cwd = repoDir,
            ) =>
              manager.createPullRequest({
                cwd,
                headBranch,
                projectId: ProjectId.make("project-1"),
                title: "Feature",
                body: "Body",
              });

            // A project opened through a symlink to a subdirectory is still this repository.
            NodeFS.mkdirSync(NodePath.join(repoDir, "packages", "app"), { recursive: true });
            const linkedDir = NodePath.join(yield* makeTempDir("t3code-git-manager-link-"), "app");
            NodeFS.symlinkSync(NodePath.join(repoDir, "packages", "app"), linkedDir);
            const sibling = yield* makeManager({ providerScenario: { prListSequence: [[], []] } });
            yield* open(sibling, "feature/sibling", linkedDir);
            expect(yield* remoteHead("feature/sibling")).toBe(
              (yield* runGit(siblingDir, ["rev-parse", "HEAD"])).stdout.trim(),
            );
            expect(created(sibling.providerCalls)).toMatchObject([
              { headSelector: "feature/sibling" },
            ]);

            // A branch no worktree has checked out is refused, never swapped for the caller's own.
            const refused = yield* makeManager();
            expect((yield* open(refused, "feature/idle").pipe(Effect.flip)).message).toContain(
              "feature/idle is not checked out in any worktree",
            );
            // A branch name that only prefixes another is not that branch.
            expect((yield* open(refused, "feature").pipe(Effect.flip)).message).toContain(
              "no local branch feature.",
            );
            // A worktree moved by hand leaves its old path listed; another repository there is not it.
            NodeFS.renameSync(siblingDir, `${siblingDir}-moved`);
            yield* initRepo(siblingDir);
            yield* runGit(siblingDir, ["checkout", "-b", "feature/sibling"]);
            expect((yield* open(refused, "feature/sibling").pipe(Effect.flip)).message).toContain(
              "is not a worktree of this repository now",
            );
            expect(created(refused.providerCalls)).toEqual([]);
            expect(yield* remoteHead("feature/idle")).toBe("");
            expect(yield* remoteHead("feature/thread")).toBe("");
          }),
      ),

    (it) =>
      it.effect("createPullRequest pushes the branch before opening its PR", () =>
        Effect.gen(function* () {
          const repoDir = yield* makeRepo();
          const remoteDir = yield* createBareRemote();
          yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
          yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
          yield* runGit(repoDir, ["checkout", "-b", "feature/unpushed"]);
          NodeFS.writeFileSync(NodePath.join(repoDir, "first.txt"), "first\n");
          yield* runGit(repoDir, ["add", "first.txt"]);
          yield* runGit(repoDir, ["commit", "-m", "First commit"]);
          const remoteHead = (branch: string) =>
            runGit(repoDir, ["ls-remote", "origin", `refs/heads/${branch}`]).pipe(
              Effect.map((result) => result.stdout.split("\t")[0]),
            );
          const localHead = () =>
            runGit(repoDir, ["rev-parse", "HEAD"]).pipe(
              Effect.map((result) => result.stdout.trim()),
            );

          // A branch without an upstream is published first.
          const unpublished = yield* makeManager({
            providerScenario: { prListSequence: [[], []] },
          });
          yield* unpublished.manager.createPullRequest({
            cwd: repoDir,
            projectId: ProjectId.make("project-1"),
            title: "Feature",
            body: "Body",
          });
          expect(yield* remoteHead("feature/unpushed")).toBe(yield* localHead());
          expect(created(unpublished.providerCalls)).toMatchObject([
            { headSelector: "feature/unpushed" },
          ]);

          // Commits made after publishing are pushed too.
          NodeFS.writeFileSync(NodePath.join(repoDir, "late.txt"), "late\n");
          yield* runGit(repoDir, ["add", "late.txt"]);
          yield* runGit(repoDir, ["commit", "-m", "Late commit"]);
          const ahead = yield* makeManager({ providerScenario: { prListSequence: [[], []] } });
          yield* ahead.manager.createPullRequest({
            cwd: repoDir,
            projectId: ProjectId.make("project-1"),
            title: "Feature",
            body: "Body",
          });
          expect(yield* remoteHead("feature/unpushed")).toBe(yield* localHead());
          expect(created(ahead.providerCalls)).toHaveLength(1);

          // A rejected push fails with git's reason and opens nothing; it never forces.
          const otherDir = yield* makeTempDir("t3code-git-manager-other-");
          yield* runGit(otherDir, ["clone", "--branch", "feature/unpushed", remoteDir, "."]);
          yield* runGit(otherDir, ["config", "user.email", "other@example.com"]);
          yield* runGit(otherDir, ["config", "user.name", "Other"]);
          NodeFS.writeFileSync(NodePath.join(otherDir, "theirs.txt"), "theirs\n");
          yield* runGit(otherDir, ["add", "theirs.txt"]);
          yield* runGit(otherDir, ["commit", "-m", "Their commit"]);
          yield* runGit(otherDir, ["push"]);
          const theirHead = yield* remoteHead("feature/unpushed");
          NodeFS.writeFileSync(NodePath.join(repoDir, "mine.txt"), "mine\n");
          yield* runGit(repoDir, ["add", "mine.txt"]);
          yield* runGit(repoDir, ["commit", "-m", "My commit"]);
          const rejected = yield* makeManager({ providerScenario: { prListSequence: [[], []] } });
          const error = yield* Effect.flip(
            rejected.manager.createPullRequest({
              cwd: repoDir,
              projectId: ProjectId.make("project-1"),
              title: "Feature",
              body: "Body",
            }),
          );
          expect(error.message).toContain("Could not push feature/unpushed");
          expect(error.message).toContain("Pull or rebase, then push again");
          expect(yield* remoteHead("feature/unpushed")).toBe(theirHead);
          expect(created(rejected.providerCalls)).toEqual([]);
          yield* runGit(repoDir, ["fetch", "origin"]);
          yield* runGit(repoDir, ["reset", "--hard", "origin/feature/unpushed"]);

          // A publish whose upstream cannot be recorded says so instead of claiming nothing was pushed.
          yield* runGit(repoDir, ["checkout", "-b", "feature/locked"]);
          const lockPath = NodePath.join(repoDir, ".git", "config.lock");
          NodeFS.writeFileSync(lockPath, "");
          const locked = yield* makeManager({ providerScenario: { prListSequence: [[], []] } });
          // The upstream write retries on the real clock before giving up.
          const lockedError = yield* Effect.flip(
            TestClock.withLive(
              locked.manager.createPullRequest({
                cwd: repoDir,
                projectId: ProjectId.make("project-1"),
                title: "Feature",
                body: "Body",
              }),
            ),
          );
          NodeFS.rmSync(lockPath);
          expect(lockedError.message).toContain("could not record it as the branch's upstream");
          expect(yield* remoteHead("feature/locked")).toBe(yield* localHead());
          expect(created(locked.providerCalls)).toEqual([]);
          yield* runGit(repoDir, ["checkout", "feature/unpushed"]);

          const open = {
            number: 7,
            title: "Feature",
            url: "https://github.com/pingdotgg/codething-mvp/pull/7",
            baseRefName: "main",
            headRefName: "feature/unpushed",
          };
          // Pushing into an open PR returns it, and status no longer reports the pushed commit.
          NodeFS.writeFileSync(NodePath.join(repoDir, "into-open.txt"), "into open\n");
          yield* runGit(repoDir, ["add", "into-open.txt"]);
          yield* runGit(repoDir, ["commit", "-m", "Into open PR"]);
          const existing = yield* makeManager({
            providerScenario: { prListSequence: [[open], [open], [open], [open]] },
          });
          expect((yield* existing.manager.status({ cwd: repoDir })).aheadCount).toBe(1);
          const found = yield* existing.manager.createPullRequest({
            cwd: repoDir,
            projectId: ProjectId.make("project-1"),
            title: "Feature",
            body: "Body",
          });
          expect(found).toMatchObject({ status: "opened_existing", number: 7 });
          expect((yield* existing.manager.status({ cwd: repoDir })).aheadCount).toBe(0);

          // A retry after a failed draft finds the open PR and still drafts it.
          const actions: Array<PullRequestActionInput> = [];
          const retried = yield* makeManager({
            providerScenario: { prListSequence: [[open]] },
            pullRequests: {
              summary: () => Effect.succeed({ isDraft: false } as never),
              runAction: (action) => Effect.sync(() => void actions.push(action)),
            },
          });
          yield* retried.manager.createPullRequest({
            cwd: repoDir,
            projectId: ProjectId.make("project-1"),
            title: "Feature",
            body: "Body",
            draft: true,
          });
          expect(actions).toMatchObject([
            { repository: "pingdotgg/codething-mvp", number: 7, action: "draft" },
          ]);

          // A draft of a PR the host does not list yet is still an opened PR, with the reason.
          const unlisted = yield* makeManager({
            providerScenario: { prListSequence: [[], []], createsDraftChangeRequests: false },
          });
          const notListed = yield* unlisted.manager.createPullRequest({
            cwd: repoDir,
            projectId: ProjectId.make("project-1"),
            title: "Feature",
            body: "Body",
            draft: true,
          });
          expect(notListed).toMatchObject({
            status: "created",
            notDrafted: expect.stringContaining("does not list it yet"),
          });
          expect(created(unlisted.providerCalls)).toHaveLength(1);

          // A host with no draft conversion, such as Forgejo, returns the PR it opened and why it
          // is not a draft, instead of failing after the PR exists.
          const noDrafts = yield* makeManager({
            providerScenario: { prListSequence: [[], [open]], createsDraftChangeRequests: false },
            pullRequests: {
              runAction: () =>
                Effect.fail(
                  new PullRequestOperationError({
                    operation: "runAction",
                    detail: "This host cannot draft a change request.",
                  }),
                ),
            },
          });
          expect(
            yield* noDrafts.manager.createPullRequest({
              cwd: repoDir,
              projectId: ProjectId.make("project-1"),
              title: "Feature",
              body: "Body",
              draft: true,
            }),
          ).toMatchObject({
            status: "created",
            number: 7,
            url: open.url,
            notDrafted: expect.stringContaining("This host cannot draft a change request."),
          });
          expect(created(noDrafts.providerCalls)).toHaveLength(1);

          // A new PR asked for as a draft is opened as one, never ready first.
          const newActions: Array<PullRequestActionInput> = [];
          const fresh = yield* makeManager({
            providerScenario: { prListSequence: [[], [open]] },
            pullRequests: {
              summary: () => Effect.succeed({ isDraft: false } as never),
              runAction: (action) => Effect.sync(() => void newActions.push(action)),
            },
          });
          yield* fresh.manager.createPullRequest({
            cwd: repoDir,
            projectId: ProjectId.make("project-1"),
            title: "Feature",
            body: "Body",
            draft: true,
          });
          expect(
            fresh.providerCalls.flatMap((call) =>
              call.operation === "createChangeRequest" ? [call.draft] : [],
            ),
          ).toEqual([true]);
          expect(newActions).toEqual([]);

          // A host failure after the push says the branch was pushed, and a retry that none was needed.
          NodeFS.writeFileSync(NodePath.join(repoDir, "limited.txt"), "limited\n");
          yield* runGit(repoDir, ["add", "limited.txt"]);
          yield* runGit(repoDir, ["commit", "-m", "Rate limited"]);
          const { service: github } = createFakeSourceControlProvider();
          const limited = yield* makeManager({
            sourceControlProvider: {
              ...github,
              listChangeRequests: (input) =>
                Effect.fail(
                  new SourceControlProviderFailure({
                    provider: github.kind,
                    operation: "listChangeRequests",
                    cwd: input.cwd,
                    detail:
                      "GitHub API rate limit exceeded. Requests resume at 2026-11-30 18:05:00 UTC.",
                  }),
                ),
            },
          });
          const createLimited = Effect.flip(
            limited.manager.createPullRequest({
              cwd: repoDir,
              projectId: ProjectId.make("project-1"),
              title: "Feature",
              body: "Body",
            }),
          );
          expect(yield* createLimited).toMatchObject({
            _tag: "GitPullRequestNotOpenedError",
            message:
              "Pushed feature/unpushed to origin/feature/unpushed, but could not open the pull request.",
            cause: { operation: "listChangeRequests" },
          });
          expect(yield* remoteHead("feature/unpushed")).toBe(yield* localHead());
          expect(yield* createLimited).toMatchObject({
            message: "feature/unpushed needed no push, but could not open the pull request.",
          });
        }),
      ),
  ],

  "private and alternate push remotes": [
    (it) =>
      it.effect(
        "createPullRequest opens a private PR from the companion and never pushes to origin",
        () =>
          Effect.gen(function* () {
            const repoDir = yield* makeRepo();
            const originDir = yield* createBareRemote();
            const companionDir = yield* createBareRemote();
            yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
            yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
            yield* runGit(repoDir, ["checkout", "-b", "sec/fix"]);
            NodeFS.writeFileSync(NodePath.join(repoDir, "fix.txt"), "fix\n");
            yield* runGit(repoDir, ["add", "fix.txt"]);
            yield* runGit(repoDir, ["commit", "-m", "Fix"]);
            const heads = (remote: string) =>
              runGit(repoDir, ["ls-remote", "--heads", remote]).pipe(
                Effect.map((result) =>
                  result.stdout
                    .split("\n")
                    .flatMap((line) => (line ? [line.split("\t")[1]] : []))
                    .toSorted(),
                ),
              );
            const createPrivate = (manager: GitManager.GitManager["Service"]) =>
              manager.createPullRequest({
                cwd: repoDir,
                projectId: ProjectId.make("project-1"),
                title: "Fix",
                body: "Body",
                private: true,
              });

            // A host without private pull requests refuses before anything is pushed.
            const unsupported = yield* makeManager({ providerScenario: { prListSequence: [[]] } });
            const refused = yield* Effect.flip(createPrivate(unsupported.manager));
            expect(refused.message).toContain("has no private pull requests");
            expect(yield* heads("origin")).toEqual(["refs/heads/main"]);
            expect(created(unsupported.providerCalls)).toEqual([]);

            const privateRemote = {
              url: companionDir,
              repository: "pingdotgg/codething-mvp.private",
            };
            const open = {
              number: 9,
              title: "Fix",
              url: "https://source.tanstack.com/@pingdotgg/codething-mvp/pull/9",
              baseRefName: "main",
              headRefName: "sec/fix",
              headRepositoryNameWithOwner: privateRemote.repository,
            };
            const supported = yield* makeManager({
              providerScenario: { privateRemote, prListSequence: [[], [open]] },
            });
            expect(yield* createPrivate(supported.manager)).toMatchObject({
              status: "created",
              number: 9,
            });
            expect(yield* heads(companionDir)).toEqual(["refs/heads/sec/fix"]);
            expect(yield* heads("origin")).toEqual(["refs/heads/main"]);
            // The branch tracks the companion, which is how status finds its pull request.
            expect(
              (yield* runGit(repoDir, [
                "rev-parse",
                "--abbrev-ref",
                "sec/fix@{upstream}",
              ])).stdout.trim(),
            ).toBe("pingdotgg/sec/fix");
            expect(
              (yield* runGit(repoDir, [
                "config",
                "--get",
                "branch.sec/fix.pushRemote",
              ])).stdout.trim(),
            ).toBe("pingdotgg");
            expect(
              supported.providerCalls.flatMap((call) =>
                call.operation === "createChangeRequest" ? [call] : [],
              ),
            ).toMatchObject([{ baseRefName: "main", headSelector: "sec/fix", private: true }]);

            // Later commits follow the recorded push remote.
            NodeFS.writeFileSync(NodePath.join(repoDir, "late.txt"), "late\n");
            yield* runGit(repoDir, ["add", "late.txt"]);
            yield* runGit(repoDir, ["commit", "-m", "Late"]);
            const again = yield* makeManager({
              providerScenario: { privateRemote, prListSequence: [[open]] },
            });
            expect(yield* createPrivate(again.manager)).toMatchObject({
              status: "opened_existing",
              number: 9,
            });
            const localHead = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
            expect(
              (yield* runGit(repoDir, ["ls-remote", companionDir, "refs/heads/sec/fix"])).stdout,
            ).toContain(localHead);
            expect(yield* heads("origin")).toEqual(["refs/heads/main"]);
            expect(created(again.providerCalls)).toEqual([]);

            // A lookup answered before the create must not hide the pull request the create returns.
            yield* runGit(repoDir, ["checkout", "-b", "sec/two", "main"]);
            NodeFS.writeFileSync(NodePath.join(repoDir, "two.txt"), "two\n");
            yield* runGit(repoDir, ["add", "two.txt"]);
            yield* runGit(repoDir, ["commit", "-m", "Two"]);
            const two = { ...open, number: 10, headRefName: "sec/two" };
            const warmed = yield* makeManager({
              providerScenario: { privateRemote, prListByHeadSelector: { "sec/two": [two] } },
            });
            const lookup = warmed.manager.branchPullRequest({ cwd: repoDir, branch: "sec/two" });
            expect(yield* lookup).toBeNull();
            expect(yield* createPrivate(warmed.manager)).toMatchObject({
              status: "opened_existing",
            });
            expect(yield* lookup).toMatchObject({ number: 10 });
            yield* runGit(repoDir, ["checkout", "sec/fix"]);

            // So does a create that forgets to ask for private: it never publishes the branch.
            NodeFS.writeFileSync(NodePath.join(repoDir, "later.txt"), "later\n");
            yield* runGit(repoDir, ["add", "later.txt"]);
            yield* runGit(repoDir, ["commit", "-m", "Later"]);
            const forgetful = yield* makeManager({
              providerScenario: { privateRemote, prListOtherwise: [open] },
            });
            yield* Effect.exit(
              forgetful.manager.createPullRequest({
                cwd: repoDir,
                projectId: ProjectId.make("project-1"),
                title: "Fix",
                body: "Body",
              }),
            );
            expect(yield* heads("origin")).toEqual(["refs/heads/main"]);
          }),
      ),

    (it) =>
      it.effect("createPullRequest pushes to the push remote and never to the base branch", () =>
        Effect.gen(function* () {
          const repoDir = yield* makeRepo();
          const originDir = yield* createBareRemote();
          const forkDir = yield* createBareRemote();
          yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
          yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
          yield* runGit(repoDir, ["remote", "add", "fork", forkDir]);
          const readOrigin = (branch: string) =>
            runGit(repoDir, ["ls-remote", "origin", `refs/heads/${branch}`]).pipe(
              Effect.map((result) => result.stdout),
            );
          const commit = (file: string) =>
            Effect.gen(function* () {
              NodeFS.writeFileSync(NodePath.join(repoDir, file), `${file}\n`);
              yield* runGit(repoDir, ["add", file]);
              yield* runGit(repoDir, ["commit", "-m", file]);
            });
          const createPr = (manager: GitManager.GitManager["Service"]) =>
            manager.createPullRequest({
              cwd: repoDir,
              projectId: ProjectId.make("project-1"),
              title: "Feature",
              body: "Body",
            });

          // Commits on the base branch are never pushed to it.
          yield* commit("on-main.txt");
          const originMain = yield* readOrigin("main");
          const onBase = yield* makeManager({ providerScenario: { prListSequence: [[]] } });
          const error = yield* Effect.flip(createPr(onBase.manager));
          expect(error.message).toContain("main is the base branch");
          expect(yield* readOrigin("main")).toBe(originMain);
          expect(created(onBase.providerCalls)).toEqual([]);
          yield* runGit(repoDir, ["reset", "--hard", "origin/main"]);

          // A push to a separate push remote leaves the upstream behind, and still opens the PR.
          yield* runGit(repoDir, ["checkout", "-b", "topic"]);
          yield* commit("topic.txt");
          yield* runGit(repoDir, ["push", "-u", "origin", "topic"]);
          yield* commit("late.txt");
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
          const viaFork = yield* makeManager();
          const result = yield* createPr(viaFork.manager);
          expect(result.status).toBe("created");
          expect(
            yield* runGit(forkDir, ["--git-dir=.", "log", "-1", "--pretty=%s", "topic"]),
          ).toMatchObject({ stdout: "late.txt\n" });
          expect(created(viaFork.providerCalls)).toEqual([
            { baseRefName: "main", headSelector: "octocat:topic" },
          ]);
        }),
      ),
  ],
});
