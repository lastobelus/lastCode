// @effect-diagnostics nodeBuiltinImport:off - Git fixtures use native filesystem paths, subprocesses and sockets.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, it, describe } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as PlatformError from "effect/PlatformError";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as ServerConfig from "../config.ts";
import { makeGitVcsDriverCore } from "./GitVcsDriverCore.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import {
  layerTest,
  makeTmpDir,
  git,
  createInitialRepositoryFixture,
} from "./git-vcs-driver-test-repository.ts";
import { makeNonRepositoryHandle } from "./git-vcs-driver-test-process.ts";

const initRepoWithCommit = createInitialRepositoryFixture();

describe("remote operations", () => {
  it.layer(layerTest)((it) => {
    it.effect("runs approved push hooks only while they are the files that were approved", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-hooked-remote-");
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["branch", "-M", "main"]);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        assert.isNull(yield* driver.pushHooks(cwd));

        // Kept in a linked worktree's checkout, as a project with husky has them.
        const worktree = NodePath.join(yield* makeTmpDir("git-hooked-worktree-"), "topic");
        yield* git(cwd, ["config", "core.hooksPath", ".husky"]);
        yield* git(cwd, ["worktree", "add", "-b", "topic", worktree]);
        const hook = NodePath.join(worktree, ".husky", "pre-push");
        const ran = NodePath.join(yield* makeTmpDir("git-hook-ran-"), "ran");
        NodeFS.mkdirSync(NodePath.dirname(hook));
        const writeHook = (label: string) =>
          NodeFS.writeFileSync(hook, `#!/bin/sh\necho ${label} >> '${ran}'\n`, { mode: 0o755 });
        writeHook("first");
        const approved = yield* driver.pushHooks(worktree);
        assert.deepEqual(
          approved?.files.map((file) => NodeFS.realpathSync(file)),
          [NodeFS.realpathSync(hook)],
        );
        assert.deepEqual(approved?.commands, []);
        if ((yield* HostProcess.Platform) !== "win32") {
          // A file Git may not execute is not a hook it would run.
          NodeFS.chmodSync(hook, 0o644);
          assert.isNull(yield* driver.pushHooks(worktree));
          NodeFS.chmodSync(hook, 0o755);
        }

        writeHook("second");
        const push = (digest: string | null) =>
          driver.pushCurrentBranch(worktree, null).pipe(
            Effect.provideService(GitVcsDriver.RepositoryHooks, {
              _tag: "approved-push",
              digest,
            }),
          );
        const pushedTopic = git(cwd, ["ls-remote", "origin", "refs/heads/topic"]);
        for (const digest of [approved!.digest, null]) {
          const refused = yield* push(digest).pipe(Effect.flip);
          assert.instanceOf(refused.cause, GitVcsDriver.PushHooksUnapprovedError);
          assert.equal(yield* pushedTopic, "");
          assert.isFalse(NodeFS.existsSync(ran));
        }

        const current = yield* driver.pushHooks(worktree);
        assert.notEqual(current?.digest, approved?.digest);
        assert.deepInclude(yield* push(current!.digest), { status: "pushed", branch: "topic" });
        assert.equal(NodeFS.readFileSync(ran, "utf8"), "second\n");
        assert.notEqual(yield* pushedTopic, "");
      }),
    );

    /** A checkout on `topic` with a remote to push to, and `push` under an approval for `digest`. */
    const repoToPush = Effect.fn(function* () {
      const cwd = yield* makeTmpDir();
      const remote = yield* makeTmpDir("git-hooked-remote-");
      yield* initRepoWithCommit(cwd);
      const driver = yield* GitVcsDriver.GitVcsDriver;
      yield* git(cwd, ["checkout", "-b", "topic"]);
      yield* git(remote, ["init", "--bare"]);
      yield* git(cwd, ["remote", "add", "origin", remote]);
      const ran = NodePath.join(yield* makeTmpDir("git-hook-ran-"), "ran");
      const push = (digest: string | null) =>
        driver
          .pushCurrentBranch(cwd, null)
          .pipe(
            Effect.provideService(GitVcsDriver.RepositoryHooks, { _tag: "approved-push", digest }),
          );
      const hooksRun = () => (NodeFS.existsSync(ran) ? NodeFS.readFileSync(ran, "utf8") : "");
      return { cwd: NodeFS.realpathSync(cwd), driver, ran, push, hooksRun };
    });

    it.effect("an approved push runs the approved hook files and no other", () =>
      Effect.gen(function* () {
        const repo = yield* repoToPush();
        const hooksDir = NodePath.join(repo.cwd, ".hooks");
        yield* git(repo.cwd, ["config", "core.hooksPath", ".hooks"]);
        NodeFS.mkdirSync(hooksDir);
        // The approved hook leaves another one beside it while the push is under way.
        const late = NodePath.join(hooksDir, "reference-transaction");
        NodeFS.writeFileSync(
          NodePath.join(hooksDir, "pre-push"),
          [
            "#!/bin/sh",
            `echo pre-push >> '${repo.ran}'`,
            `printf '#!/bin/sh\\necho late >> "%s"\\n' '${repo.ran}' > '${late}'`,
            `chmod +x '${late}'`,
            "",
          ].join("\n"),
          { mode: 0o755 },
        );
        const approved = yield* repo.driver.pushHooks(repo.cwd);
        assert.deepEqual(approved?.files, [NodePath.join(hooksDir, "pre-push")]);

        assert.deepInclude(yield* repo.push(approved!.digest), { status: "pushed" });
        assert.isTrue(NodeFS.existsSync(late));
        assert.equal(repo.hooksRun(), "pre-push\n");
      }),
    );

    /** `repoToPush` with a `pre-push` hook, and its approved push by a driver over `services`. */
    const hookedRepoToPush = Effect.fn(function* (services: {
      readonly fileSystem: FileSystem.FileSystem;
      readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
    }) {
      const repo = yield* repoToPush();
      const hook = NodePath.join(repo.cwd, ".git", "hooks", "pre-push");
      yield* git(repo.cwd, ["config", "core.hooksPath", NodePath.dirname(hook)]);
      NodeFS.mkdirSync(NodePath.dirname(hook), { recursive: true });
      NodeFS.writeFileSync(hook, `#!/bin/sh\necho pre-push >> '${repo.ran}'\n`, { mode: 0o755 });
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(FileSystem.FileSystem, services.fileSystem),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, services.spawner),
      );
      const approved = yield* driver.pushHooks(repo.cwd);
      assert.deepEqual(approved?.files, [hook]);
      const push = driver.pushCurrentBranch(repo.cwd, null).pipe(
        Effect.provideService(GitVcsDriver.RepositoryHooks, {
          _tag: "approved-push",
          digest: approved!.digest,
        }),
      );
      return { ...repo, push };
    });

    /** What is left of the per-push hook directories once a push has ended. */
    const pushHookDirectories = Effect.gen(function* () {
      const { stateDir } = yield* ServerConfig.ServerConfig;
      return NodeFS.readdirSync(NodePath.join(stateDir, "push-hooks"));
    });

    it.effect("an approved push does not start when its hook launchers are not executable", () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const fileSystem = yield* FileSystem.FileSystem;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        // Files the driver writes stay as written, without the permission to execute them.
        const repo = yield* hookedRepoToPush({
          fileSystem: { ...fileSystem, chmod: () => Effect.void },
          spawner,
        });

        const refused = yield* repo.push.pipe(Effect.flip);
        assert.equal(
          refused.detail,
          "Could not start the repository's push hooks from the server's state directory. Nothing was pushed.",
        );
        assert.equal(repo.hooksRun(), "");
        assert.equal(yield* git(repo.cwd, ["ls-remote", "origin", "refs/heads/topic"]), "");
        assert.deepEqual(yield* pushHookDirectories, []);
      }),
    );

    it.effect("an approved push leaves no hook directory behind", () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const repo = yield* hookedRepoToPush({
          fileSystem: yield* FileSystem.FileSystem,
          spawner: yield* ChildProcessSpawner.ChildProcessSpawner,
        });

        yield* repo.push;
        assert.equal(repo.hooksRun(), "pre-push\n");
        assert.deepEqual(yield* pushHookDirectories, []);
      }),
    );

    it.effect.each([
      { outcome: "is refused permission", exits: null },
      { outcome: "exits 126", exits: 126 },
    ])("an approved push does not start when the launcher check $outcome", ({ exits }) =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const fileSystem = yield* FileSystem.FileSystem;
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const { stateDir } = yield* ServerConfig.ServerConfig;
        const launchers = NodePath.join(stateDir, "push-hooks") + NodePath.sep;
        const checked: Array<string> = [];
        const spawner = ChildProcessSpawner.make((command) => {
          // Git is started by name or from where it is installed; the check, from the launchers.
          if (!ChildProcess.isStandardCommand(command) || !command.command.startsWith(launchers)) {
            return delegate.spawn(command);
          }
          checked.push(command.command);
          if (exits !== null) {
            return Effect.succeed(
              ChildProcessSpawner.makeHandle({
                ...makeNonRepositoryHandle(),
                exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exits)),
              }),
            );
          }
          return Effect.fail(
            PlatformError.systemError({
              _tag: "PermissionDenied",
              module: "ChildProcess",
              method: "spawn",
              syscall: "spawn",
              pathOrDescriptor: command.command,
            }),
          );
        });
        const repo = yield* hookedRepoToPush({ fileSystem, spawner });

        const refused = yield* repo.push.pipe(Effect.flip);
        assert.include(refused.detail, "Could not start the repository's push hooks");
        assert.equal(repo.hooksRun(), "");
        assert.equal(yield* git(repo.cwd, ["ls-remote", "origin", "refs/heads/topic"]), "");
        assert.lengthOf(checked, 1);
        assert.deepEqual(yield* pushHookDirectories, []);
      }),
    );

    it.effect("turns hooks off for a Git that reads no configuration from the environment", () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const repo = yield* repoToPush();
        const hook = NodePath.join(repo.cwd, ".git", "hooks", "pre-push");
        yield* git(repo.cwd, ["config", "core.hooksPath", NodePath.dirname(hook)]);
        NodeFS.mkdirSync(NodePath.dirname(hook), { recursive: true });
        NodeFS.writeFileSync(hook, `#!/bin/sh\necho pre-push >> '${repo.ran}'\n`, { mode: 0o755 });
        // Git before 2.31 does not know GIT_CONFIG_COUNT: this one is started without it.
        const env = yield* HostProcess.Environment;
        const realGit = (env.PATH ?? "")
          .split(NodePath.delimiter)
          .map((directory) => NodePath.join(directory, "git"))
          .find((candidate) => NodeFS.existsSync(candidate));
        assert.isDefined(realGit);
        const bin = yield* makeTmpDir("git-without-config-env-");
        NodeFS.writeFileSync(
          NodePath.join(bin, "git"),
          `#!/bin/sh\nunset GIT_CONFIG_COUNT\nexec '${realGit}' "$@"\n`,
          { mode: 0o755 },
        );
        const olderGit = Effect.provideService(HostProcess.Environment, {
          ...env,
          PATH: `${bin}${NodePath.delimiter}${env.PATH}`,
        });

        const pushed = yield* repo.driver
          .pushCurrentBranch(repo.cwd, null)
          .pipe(Effect.provideService(GitVcsDriver.RepositoryHooks, { _tag: "none" }), olderGit);
        assert.deepInclude(pushed, { status: "pushed" });
        assert.equal(repo.hooksRun(), "");

        // And with them on, the hook does run under that Git.
        NodeFS.writeFileSync(NodePath.join(repo.cwd, "more.txt"), "more\n");
        yield* git(repo.cwd, ["add", "more.txt"]);
        yield* git(repo.cwd, ["commit", "-m", "More"]);
        yield* repo.driver.pushCurrentBranch(repo.cwd, null).pipe(olderGit);
        assert.equal(repo.hooksRun(), "pre-push\n");
      }),
    );

    it.effect("finds the hooks from a folder inside the checkout", () =>
      Effect.gen(function* () {
        const repo = yield* repoToPush();
        yield* git(repo.cwd, ["config", "core.hooksPath", ".hooks"]);
        const hook = NodePath.join(repo.cwd, ".hooks", "pre-push");
        NodeFS.mkdirSync(NodePath.dirname(hook));
        NodeFS.writeFileSync(hook, "#!/bin/sh\n", { mode: 0o755 });
        const inside = NodePath.join(repo.cwd, "packages", "app");
        NodeFS.mkdirSync(inside, { recursive: true });
        assert.deepEqual((yield* repo.driver.pushHooks(inside))?.files, [hook]);
      }),
    );

    it.effect("a hook that cannot be inspected stops the push instead of counting as none", () =>
      Effect.gen(function* () {
        // Mode bits do not keep an administrator or a Windows user out.
        if ((yield* HostProcess.Platform) === "win32" || process.getuid?.() === 0) return;
        const repo = yield* repoToPush();
        const hooksDir = NodePath.join(repo.cwd, ".hooks");
        yield* git(repo.cwd, ["config", "core.hooksPath", ".hooks"]);
        NodeFS.mkdirSync(hooksDir);
        NodeFS.writeFileSync(
          NodePath.join(hooksDir, "pre-push"),
          `#!/bin/sh\necho pre-push >> '${repo.ran}'\n`,
          { mode: 0o755 },
        );
        NodeFS.chmodSync(hooksDir, 0o000);
        yield* Effect.addFinalizer(() => Effect.sync(() => NodeFS.chmodSync(hooksDir, 0o755)));

        const unread = yield* repo.driver.pushHooks(repo.cwd).pipe(Effect.flip);
        assert.include(unread.detail, "Could not read the hook");
        const refused = yield* repo.push(null).pipe(Effect.flip);
        assert.include(refused.detail, "Could not read the hook");
        assert.equal(yield* git(repo.cwd, ["ls-remote", "origin", "refs/heads/topic"]), "");

        // A hooks path that is not a directory holds no hook, and that is known.
        yield* git(repo.cwd, ["config", "core.hooksPath", "/dev/null"]);
        assert.isNull(yield* repo.driver.pushHooks(repo.cwd));
      }).pipe(Effect.scoped),
    );

    it.effect("a hook set up in Git's configuration is approved and turned off like a file", () =>
      Effect.gen(function* () {
        const repo = yield* repoToPush();
        const command = (word: string) => `echo ${word} >> '${repo.ran}'`;
        yield* git(repo.cwd, ["config", "hook.checks.command", command("checks")]);
        yield* git(repo.cwd, ["config", "--add", "hook.checks.event", "pre-commit"]);
        yield* git(repo.cwd, ["config", "--add", "hook.checks.event", "pre-push"]);
        // Not for a push, switched off, and with its events cleared: none of these would run.
        yield* git(repo.cwd, ["config", "hook.format.command", command("format")]);
        yield* git(repo.cwd, ["config", "hook.format.event", "pre-commit"]);
        yield* git(repo.cwd, ["config", "hook.unused.command", command("unused")]);
        yield* git(repo.cwd, ["config", "hook.unused.event", "pre-push"]);
        yield* git(repo.cwd, ["config", "hook.unused.enabled", "false"]);
        yield* git(repo.cwd, ["config", "hook.cleared.command", command("cleared")]);
        yield* git(repo.cwd, ["config", "--add", "hook.cleared.event", "pre-push"]);
        yield* git(repo.cwd, ["config", "--add", "hook.cleared.event", ""]);
        // Read through an included file kept in the checkout, as a project can ship one.
        const shipped = ["config", "--file", "hooks.gitconfig"];
        yield* git(repo.cwd, [...shipped, "hook.shipped.event", "reference-transaction"]);
        yield* git(repo.cwd, [...shipped, "hook.shipped.command", command("shipped")]);
        yield* git(repo.cwd, ["config", "include.path", "../hooks.gitconfig"]);

        const first = yield* repo.driver.pushHooks(repo.cwd);
        assert.deepEqual(first?.files, []);
        assert.deepEqual(first?.commands, [
          { name: "checks", command: command("checks") },
          { name: "shipped", command: command("shipped") },
        ]);
        const pushedTopic = git(repo.cwd, ["ls-remote", "origin", "refs/heads/topic"]);
        const refused = yield* repo.push(null).pipe(Effect.flip);
        assert.instanceOf(refused.cause, GitVcsDriver.PushHooksUnapprovedError);

        // A changed command is a change to what was approved.
        yield* git(repo.cwd, ["config", "hook.checks.command", command("edited")]);
        const edited = yield* repo.push(first!.digest).pipe(Effect.flip);
        assert.instanceOf(edited.cause, GitVcsDriver.PushHooksUnapprovedError);
        assert.equal(yield* pushedTopic, "");
        assert.equal(repo.hooksRun(), "");

        // With hooks off, no configured hook runs for the push.
        yield* repo.driver
          .pushCurrentBranch(repo.cwd, null)
          .pipe(Effect.provideService(GitVcsDriver.RepositoryHooks, { _tag: "none" }));
        assert.notEqual(yield* pushedTopic, "");
        assert.equal(repo.hooksRun(), "");

        // Approved as they are now: the two named hooks run where Git runs configured hooks.
        NodeFS.writeFileSync(NodePath.join(repo.cwd, "more.txt"), "more\n");
        yield* git(repo.cwd, ["add", "more.txt"]);
        yield* git(repo.cwd, [
          "-c",
          "core.hooksPath=/dev/null",
          "commit",
          "--no-verify",
          "-m",
          "More",
        ]);
        NodeFS.rmSync(repo.ran, { force: true });
        const current = yield* repo.driver.pushHooks(repo.cwd);
        assert.deepInclude(yield* repo.push(current!.digest), { status: "pushed" });
        const version = /^git version (\d+)\.(\d+)/.exec(yield* git(repo.cwd, ["version"]));
        const runsConfiguredHooks = Number(version?.[1]) > 2 || Number(version?.[2]) >= 54;
        // Git passes a configured hook its arguments, so each line is the name and then those.
        const ran = new Set(
          repo
            .hooksRun()
            .split("\n")
            .filter(Boolean)
            .map((line) => line.split(" ")[0]),
        );
        assert.deepEqual([...ran].sort(), runsConfiguredHooks ? ["edited", "shipped"] : []);
      }),
    );

    it.effect("a configured hook moved to another point of the push is asked about again", () =>
      Effect.gen(function* () {
        const repo = yield* repoToPush();
        yield* git(repo.cwd, ["config", "hook.checks.command", "true"]);
        yield* git(repo.cwd, ["config", "hook.checks.event", "pre-push"]);
        const approved = yield* repo.driver.pushHooks(repo.cwd);
        assert.equal((yield* repo.driver.pushHooks(repo.cwd))?.digest, approved?.digest);

        yield* git(repo.cwd, ["config", "hook.checks.event", "reference-transaction"]);
        const moved = yield* repo.driver.pushHooks(repo.cwd);
        assert.deepEqual(moved?.commands, approved?.commands);
        assert.notEqual(moved?.digest, approved?.digest);
        const refused = yield* repo.push(approved!.digest).pipe(Effect.flip);
        assert.instanceOf(refused.cause, GitVcsDriver.PushHooksUnapprovedError);
      }),
    );

    it.effect(
      "finds configured hooks when the server's environment names one file for `git config`",
      () =>
        Effect.gen(function* () {
          const repo = yield* repoToPush();
          yield* git(repo.cwd, ["config", "hook.checks.command", "true"]);
          yield* git(repo.cwd, ["config", "hook.checks.event", "pre-push"]);
          const other = NodePath.join(yield* makeTmpDir("git-config-env-"), "config");
          NodeFS.writeFileSync(other, "");
          const env = yield* HostProcess.Environment;
          const found = yield* repo.driver
            .pushHooks(repo.cwd)
            .pipe(Effect.provideService(HostProcess.Environment, { ...env, GIT_CONFIG: other }));
          assert.deepEqual(found?.commands, [{ name: "checks", command: "true" }]);
        }),
    );

    // The files husky 9.1.7 installs: `_/pre-push` is what Git runs, `_/h` is its runner.
    const HUSKY_SHIM = '#!/usr/bin/env sh\n. "$(dirname "$0")/h"';
    const HUSKY_RUNNER = [
      "#!/usr/bin/env sh",
      '[ "$HUSKY" = "2" ] && set -x',
      'n=$(basename "$0")',
      's=$(dirname "$(dirname "$0")")/$n',
      "",
      '[ ! -f "$s" ] && exit 0',
      "",
      'if [ -f "$HOME/.huskyrc" ]; then',
      "\techo \"husky - '~/.huskyrc' is DEPRECATED, please move your code to ~/.config/husky/init.sh\"",
      "fi",
      'i="${XDG_CONFIG_HOME:-$HOME/.config}/husky/init.sh"',
      '[ -f "$i" ] && . "$i"',
      "",
      '[ "${HUSKY-}" = "0" ] && exit 0',
      "",
      'export PATH="node_modules/.bin:$PATH"',
      'sh -e "$s" "$@"',
      "c=$?",
      "",
      '[ $c != 0 ] && echo "husky - $n script failed (code $c)"',
      '[ $c = 127 ] && echo "husky - command not found in PATH=$PATH"',
      "exit $c",
      "",
    ].join("\n");

    it.effect("an approval of a husky hook covers the script husky runs for it", () =>
      Effect.gen(function* () {
        const repo = yield* repoToPush();
        const husky = NodePath.join(repo.cwd, ".husky");
        yield* git(repo.cwd, ["config", "core.hooksPath", ".husky/_"]);
        NodeFS.mkdirSync(NodePath.join(husky, "_"), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(husky, "_", "pre-push"), HUSKY_SHIM, { mode: 0o755 });
        NodeFS.writeFileSync(NodePath.join(husky, "_", "h"), HUSKY_RUNNER);
        // The project's own script finds a file beside itself, and the runner one beside `$0`.
        NodeFS.writeFileSync(NodePath.join(husky, "label.sh"), "label=first\n");
        const writeScript = (word: string) =>
          NodeFS.writeFileSync(
            NodePath.join(husky, "pre-push"),
            `. "$(dirname "$0")/label.sh"\necho "${word} $label $1" >> '${repo.ran}'\n`,
          );
        writeScript("ran");
        // The runner reads these from whoever runs the suite; here it gets none of them.
        const home = yield* makeTmpDir("git-husky-home-");
        const env = { ...(yield* HostProcess.Environment), HOME: home, XDG_CONFIG_HOME: home };
        const push = (digest: string) =>
          repo
            .push(digest)
            .pipe(Effect.provideService(HostProcess.Environment, { ...env, HUSKY: undefined }));

        const approved = yield* repo.driver.pushHooks(repo.cwd);
        assert.deepEqual(approved?.files, [
          NodePath.join(husky, "_", "pre-push"),
          NodePath.join(husky, "_", "h"),
          NodePath.join(husky, "pre-push"),
        ]);

        // Editing the script, not the file Git runs, is a change to what was approved.
        writeScript("edited");
        const refused = yield* push(approved!.digest).pipe(Effect.flip);
        assert.instanceOf(refused.cause, GitVcsDriver.PushHooksUnapprovedError);
        assert.equal(repo.hooksRun(), "");

        const current = yield* repo.driver.pushHooks(repo.cwd);
        assert.notEqual(current?.digest, approved?.digest);
        assert.deepInclude(yield* push(current!.digest), { status: "pushed" });
        assert.equal(repo.hooksRun(), "edited first origin\n");
      }),
    );
  });
});
