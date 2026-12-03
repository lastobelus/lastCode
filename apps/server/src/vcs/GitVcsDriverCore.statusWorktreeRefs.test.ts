// @effect-diagnostics nodeBuiltinImport:off - Git fixtures use native filesystem paths, subprocesses and sockets.
import * as NodeURL from "node:url";
import { assert, it, describe } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import {
  layerTest,
  makeTmpDir,
  writeTextFile,
  git,
  gitHasReftable,
  commitInitialRepo,
  createInitialRepositoryFixture,
} from "./git-vcs-driver-test-repository.ts";

const initRepoWithCommit = createInitialRepositoryFixture();

describe("repository status", () => {
  it.layer(layerTest)("polls worktree branches and backing refs", (it) => {
    it.effect("a ref snapshot detects which branches are checked out in other worktrees", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const worktree = (yield* Path.Path).join(cwd, "linked checkout");
        yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["branch", "feature"]);
        yield* git(cwd, ["branch", "same-commit"]);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const snapshot = driver.readRefSnapshot(cwd);
        const initial = yield* snapshot;
        assert.isNotNull(initial);

        yield* git(cwd, ["worktree", "add", "--detach", worktree]);
        assert.equal(yield* snapshot, initial);
        yield* git(worktree, ["checkout", "feature"]);
        const attached = yield* snapshot;
        assert.isNotNull(attached);
        assert.notEqual(attached, initial);
        assert.equal(yield* snapshot, attached);
        yield* git(worktree, ["checkout", "same-commit"]);
        const switched = yield* snapshot;
        assert.isNotNull(switched);
        assert.notEqual(switched, attached);
        assert.notEqual(switched, initial);
        yield* git(cwd, ["worktree", "remove", worktree]);
        assert.equal(yield* snapshot, initial);
      }),
    );

    it.effect.each([{ reftable: false }, { reftable: gitHasReftable }])(
      "scopes linked worktree poll inputs and matches Git after ref moves (reftable: $reftable)",
      ({ reftable }) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const linked = yield* makeTmpDir();
          const sibling = yield* makeTmpDir();
          yield* commitInitialRepo(cwd, [
            "--initial-branch=main",
            ...(reftable ? ["--ref-format=reftable"] : []),
          ]);
          yield* git(cwd, ["remote", "add", "origin", cwd]);
          const initial = yield* git(cwd, ["rev-parse", "HEAD"]);
          yield* git(cwd, ["commit", "--allow-empty", "-m", "next"]);
          const next = yield* git(cwd, ["rev-parse", "HEAD"]);
          yield* git(cwd, ["update-ref", "refs/remotes/origin/main", initial]);
          yield* git(cwd, ["update-ref", "refs/remotes/origin/trunk", next]);
          yield* git(cwd, ["update-ref", "refs/remotes/origin/feature", initial]);
          yield* git(cwd, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
          yield* git(cwd, ["worktree", "add", "-b", "feature", linked, next]);
          yield* git(cwd, ["worktree", "add", "-b", "sibling", sibling, initial]);
          yield* git(linked, ["branch", "--set-upstream-to=origin/feature"]);
          yield* git(cwd, ["config", "extensions.worktreeConfig", "true"]);

          const driver = yield* GitVcsDriver.GitVcsDriver;
          const readPoll = Effect.fnUntraced(function* () {
            const head = yield* driver.execute({
              operation: "GitVcsDriver.test.head",
              cwd: linked,
              args: ["symbolic-ref", "--quiet", "--short", "HEAD"],
              allowNonZeroExit: true,
            });
            const branch = head.exitCode === 0 ? head.stdout.trim() : null;
            const poll = yield* driver.readStatusPoll(linked, branch, false);
            if (poll === null) return assert.fail("Expected a bounded poll read");
            const defaultRef = yield* git(linked, [
              "rev-parse",
              "--verify",
              "--symbolic-full-name",
              "refs/remotes/origin/HEAD",
            ]);
            const upstream = yield* driver.execute({
              operation: "GitVcsDriver.test.upstream",
              cwd: linked,
              args: ["rev-parse", "--symbolic-full-name", "@{upstream}"],
              allowNonZeroExit: true,
            });
            const hasUpstream = upstream.exitCode === 0;
            const configured = yield* driver.execute({
              operation: "GitVcsDriver.test.base",
              cwd: linked,
              args: ["config", "--get", "branch.feature.t3-merge-base-ref"],
              allowNonZeroExit: true,
            });
            const base = configured.exitCode === 0 ? configured.stdout.trim() : defaultRef;
            const aheadOfBase =
              branch === null
                ? 0
                : Number(yield* git(linked, ["rev-list", "--count", `${base}..HEAD`]));
            const [ahead = 0, behind = 0] = hasUpstream
              ? (yield* git(linked, ["rev-list", "--left-right", "--count", "HEAD...@{upstream}"]))
                  .split(/\s+/)
                  .map(Number)
              : [aheadOfBase, 0];
            assert.deepStrictEqual(poll.details, {
              isRepo: true,
              branch,
              defaultBranch: defaultRef.replace("refs/remotes/origin/", ""),
              hasPrimaryRemote: true,
              isDefaultBranch: false,
              upstreamRef: hasUpstream
                ? upstream.stdout.trim().replace(/^refs\/remotes\//, "")
                : null,
              hasUpstream,
              aheadCount: ahead,
              behindCount: behind,
              aheadOfDefaultCount: aheadOfBase,
            });
            return poll.inputStamp;
          });

          let snapshot = yield* readPoll();
          const digest = yield* driver.readRefSnapshot(linked);
          yield* git(cwd, ["update-ref", "refs/t3/checkpoints/thread/turn", next]);
          assert.notEqual(yield* driver.readRefSnapshot(linked), digest);
          assert.equal(yield* readPoll(), snapshot);
          assert.notEqual(
            (yield* driver.readStatusPoll(sibling, "sibling", false))?.inputStamp,
            snapshot,
          );

          yield* git(sibling, ["update-ref", "refs/heads/sibling", next]);
          yield* git(cwd, ["update-ref", "refs/remotes/origin/unrelated", next]);
          yield* git(cwd, ["pack-refs", "--all"]);
          assert.equal(yield* readPoll(), snapshot);
          // Divergence comes from the poll itself; readPoll checks it against Git.
          yield* git(cwd, ["update-ref", "refs/remotes/origin/feature", next]);
          snapshot = yield* readPoll();

          yield* git(cwd, [
            "symbolic-ref",
            "refs/remotes/origin/HEAD",
            "refs/remotes/origin/trunk",
          ]);
          const movedHead = yield* readPoll();
          assert.notEqual(movedHead, snapshot);
          yield* git(cwd, ["update-ref", "refs/remotes/origin/trunk", initial]);
          const movedBase = yield* readPoll();
          assert.notEqual(movedBase, movedHead);
          yield* git(linked, [
            "config",
            "--worktree",
            "branch.feature.t3-merge-base-ref",
            "refs/remotes/origin/main",
          ]);
          const configuredBase = yield* readPoll();
          assert.notEqual(configuredBase, movedBase);
          assert.equal(
            (yield* driver.statusDetailsLocal(linked, { includeBranchChanges: true })).branchChanges
              ?.baseRef,
            "origin/main",
          );
          yield* git(linked, ["branch", "--unset-upstream"]);
          yield* readPoll();
          yield* git(linked, ["checkout", "--detach", "HEAD"]);
          const detached = yield* readPoll();
          assert.notEqual(detached, configuredBase);
          yield* git(linked, ["checkout", "feature"]);
          assert.notEqual(yield* readPoll(), detached);

          yield* git(cwd, ["branch", "local-base", initial]);
          const localWorktree = yield* makeTmpDir();
          yield* driver.createWorktree({
            cwd,
            path: localWorktree,
            refName: "refs/heads/local-base",
            baseRefName: "refs/heads/local-base",
            newRefName: "local-feature",
          });
          assert.equal(
            yield* git(localWorktree, ["config", "--get", "branch.local-feature.t3-merge-base"]),
            "local-base",
          );
          yield* git(localWorktree, ["commit", "--allow-empty", "-m", "local feature"]);
          const pollLocal = driver.readStatusPoll(localWorktree, "local-feature", false);
          const local = yield* pollLocal;
          assert.isNotNull(local);
          assert.equal(local?.details.aheadCount, 1);
          yield* git(cwd, ["update-ref", "refs/t3/checkpoints/thread/unrelated", initial]);
          assert.equal((yield* pollLocal)?.inputStamp, local?.inputStamp);
          const featureHead = yield* git(localWorktree, ["rev-parse", "HEAD"]);
          yield* git(cwd, ["update-ref", "refs/heads/local-base", featureHead]);
          const advanced = yield* pollLocal;
          assert.isNotNull(advanced);
          assert.notEqual(advanced?.inputStamp, local?.inputStamp);
          assert.equal(advanced?.details.aheadCount, 0);
        }),
    );

    it.effect("uses Git's exact fallback ref lookup for differently cased loose refs", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* commitInitialRepo(cwd, ["--initial-branch=Main"]);
        yield* git(cwd, ["checkout", "-b", "feature"]);
        yield* git(cwd, ["commit", "--allow-empty", "-m", "feature work"]);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const poll = driver.readStatusPoll(cwd, "feature", false);
        const before = yield* poll;
        assert.isNotNull(before);
        const direct = yield* driver.statusDetailsRemote(cwd, { refreshUpstream: false });
        assert.deepStrictEqual(before?.details, direct);
        yield* git(cwd, ["update-ref", "refs/heads/Main", "HEAD"]);
        const after = yield* poll;
        assert.isNotNull(after);
        assert.deepStrictEqual(
          after?.details,
          yield* driver.statusDetailsRemote(cwd, { refreshUpstream: false }),
        );
        // With loose refs, the filesystem decides whether Main also resolves as main.
        if (direct.aheadCount > 0) assert.notEqual(after?.inputStamp, before?.inputStamp);
      }),
    );

    it.effect("polls an unborn worktree and declines unproven ref dependencies", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* git(cwd, ["init", "--initial-branch=main"]);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const poll = driver.readStatusPoll(cwd, "main", false);
        const unborn = yield* poll;
        assert.isNotNull(unborn);
        assert.equal((yield* poll)?.inputStamp, unborn?.inputStamp);
        assert.equal(unborn?.details.branch, "main");
        assert.isFalse(unborn?.details.hasUpstream);
        yield* commitInitialRepo(cwd);
        const born = yield* poll;
        assert.isNotNull(born);
        assert.notEqual(born?.inputStamp, unborn?.inputStamp);
        yield* git(cwd, ["commit", "--allow-empty", "-m", "replacement"]);
        yield* git(cwd, ["replace", "HEAD^", "HEAD"]);
        assert.isNull(yield* poll);
      }),
    );

    it.effect("a ref snapshot detects branch identity, ref and ancestry changes", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-vcs-driver-remote-");
        const updater = yield* makeTmpDir("git-vcs-driver-updater-");
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "-u", "origin", initialBranch]);
        yield* git(updater, ["clone", remote, "."]);
        yield* git(updater, ["config", "user.email", "test@test.com"]);
        yield* git(updater, ["config", "user.name", "Test"]);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const snapshot = driver.readRefSnapshot(cwd);

        // Newer Git can create origin/HEAD on the first fetch.
        yield* git(cwd, ["fetch", "origin"]);
        const initial = yield* snapshot;
        assert.isNotNull(initial);
        yield* git(cwd, ["fetch", "origin"]);
        assert.equal(yield* snapshot, initial);

        yield* git(cwd, ["branch", "same-commit"]);
        const beforeCheckout = yield* snapshot;
        const refsBeforeCheckout = yield* git(cwd, ["show-ref", "--head"]);
        yield* git(cwd, ["checkout", "same-commit"]);
        assert.equal(yield* git(cwd, ["show-ref", "--head"]), refsBeforeCheckout);
        const afterCheckout = yield* snapshot;
        assert.isNotNull(afterCheckout);
        assert.notEqual(afterCheckout, beforeCheckout);
        yield* git(cwd, ["checkout", "--detach"]);
        assert.equal(yield* git(cwd, ["show-ref", "--head"]), refsBeforeCheckout);
        const detached = yield* snapshot;
        assert.isNotNull(detached);
        assert.notEqual(detached, beforeCheckout);
        assert.notEqual(detached, afterCheckout);
        assert.equal(yield* snapshot, detached);
        yield* git(cwd, ["checkout", initialBranch]);
        assert.equal(yield* snapshot, beforeCheckout);
        yield* git(cwd, ["branch", "-d", "same-commit"]);

        yield* writeTextFile(updater, "remote.txt", "remote\n");
        yield* git(updater, ["add", "remote.txt"]);
        yield* git(updater, ["commit", "-m", "remote commit"]);
        yield* git(updater, ["push", "origin", initialBranch]);
        assert.equal(yield* snapshot, initial);
        yield* git(cwd, ["fetch", "origin"]);
        const fetched = yield* snapshot;
        assert.notEqual(fetched, initial);

        const shallow = yield* makeTmpDir("git-vcs-driver-shallow-");
        yield* git(shallow, ["clone", "--depth=1", NodeURL.pathToFileURL(remote).href, "."]);
        const shallowRefs = yield* git(shallow, ["show-ref", "--head"]);
        const shallowSnapshot = yield* driver.readRefSnapshot(shallow);
        assert.isNotNull(shallowSnapshot);
        const shallowBranch = yield* git(shallow, ["symbolic-ref", "--short", "HEAD"]);
        const shallowInputs = yield* driver.readStatusPoll(shallow, shallowBranch, false);
        assert.isNotNull(shallowInputs);
        const shallowWorktree = yield* makeTmpDir("git-vcs-driver-shallow-worktree-");
        yield* git(shallow, ["worktree", "add", "--detach", shallowWorktree]);
        const worktreeSnapshot = yield* driver.readRefSnapshot(shallowWorktree);
        assert.isNotNull(worktreeSnapshot);
        const worktreeInputs = yield* driver.readStatusPoll(shallowWorktree, null, false);
        assert.isNotNull(worktreeInputs);
        yield* git(shallow, ["fetch", "--unshallow", "origin"]);
        assert.equal(yield* git(shallow, ["show-ref", "--head"]), shallowRefs);
        const unshallowSnapshot = yield* driver.readRefSnapshot(shallow);
        const unshallowWorktreeSnapshot = yield* driver.readRefSnapshot(shallowWorktree);
        assert.isNotNull(unshallowSnapshot);
        assert.isNotNull(unshallowWorktreeSnapshot);
        assert.notEqual(unshallowSnapshot, shallowSnapshot);
        assert.notEqual(unshallowWorktreeSnapshot, worktreeSnapshot);
        const deepened = yield* driver.readStatusPoll(shallow, shallowBranch, false);
        const deepenedWorktree = yield* driver.readStatusPoll(shallowWorktree, null, false);
        assert.isNotNull(deepened);
        assert.isNotNull(deepenedWorktree);
        assert.notEqual(deepened?.inputStamp, shallowInputs?.inputStamp);
        assert.notEqual(deepenedWorktree?.inputStamp, worktreeInputs?.inputStamp);

        yield* git(cwd, ["checkout", "--detach"]);
        yield* git(cwd, ["commit", "--allow-empty", "-m", "detached"]);
        assert.notEqual(yield* snapshot, fetched);

        const head = yield* git(cwd, ["rev-parse", "HEAD"]);
        yield* driver.execute({
          operation: "GitVcsDriver.test.git",
          cwd,
          args: ["update-ref", "--stdin"],
          stdin: Array.from(
            { length: 16_000 },
            (_, index) => `create refs/heads/snapshot-${String(index).padStart(5, "0")} ${head}\n`,
          ).join(""),
        });
        yield* git(cwd, ["pack-refs", "--all"]);
        const large = yield* snapshot;
        assert.isNotNull(large);
        assert.isAbove(Buffer.byteLength(large ?? "", "utf8"), 1_000_000);
        assert.equal(yield* snapshot, large);
        yield* git(cwd, ["update-ref", "refs/heads/snapshot-00000", "HEAD~1"]);
        assert.notEqual(yield* snapshot, large);

        assert.isNull(yield* driver.readRefSnapshot(yield* makeTmpDir()));
      }),
    );
  });
});
