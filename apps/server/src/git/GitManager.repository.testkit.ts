import { describe, it, type Vitest } from "@effect/vitest";
// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Scope from "effect/Scope";
import { GitCommandError } from "@t3tools/contracts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as ServerConfig from "../config.ts";

export function makeTempDir(
  prefix: string,
): Effect.Effect<string, PlatformError.PlatformError, FileSystem.FileSystem | Scope.Scope> {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    return yield* fileSystem.makeTempDirectoryScoped({ prefix });
  });
}

export function removePath(
  targetPath: string,
): Effect.Effect<void, PlatformError.PlatformError, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    yield* fileSystem.remove(targetPath, { recursive: true, force: true });
  });
}

export function makeDirectory(
  dirPath: string,
): Effect.Effect<void, PlatformError.PlatformError, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    yield* fileSystem.makeDirectory(dirPath, { recursive: true });
  });
}

export function runGit(
  cwd: string,
  args: readonly string[],
  allowNonZeroExit = false,
): Effect.Effect<
  {
    readonly exitCode: GitVcsDriver.ExecuteGitResult["exitCode"];
    readonly stdout: string;
    readonly stderr: string;
  },
  GitCommandError,
  GitVcsDriver.GitVcsDriver
> {
  return Effect.gen(function* () {
    const git = yield* GitVcsDriver.GitVcsDriver;
    const result = yield* git.execute({
      operation: "GitManager.test.runGit",
      cwd,
      args,
      allowNonZeroExit,
    });
    return {
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
    };
  });
}

/** A committed repository and an empty bare remote, built once and copied into each test. */
class GitFixtureTemplates extends Context.Service<
  GitFixtureTemplates,
  { readonly repo: string; readonly bareRemote: string }
>()("t3/git/GitManager.repository.testkit/GitFixtureTemplates") {}

const layerGitFixtureTemplates = Layer.effect(
  GitFixtureTemplates,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const repo = yield* makeTempDir("t3code-git-template-");
    // An empty template skips copying git's sample hooks into every test repository.
    yield* runGit(repo, ["init", "--initial-branch=main", "--template="]);
    yield* fs.writeFileString(
      NodePath.join(repo, ".git", "config"),
      "\n[user]\n\temail = test@example.com\n\tname = Test User\n[core]\n\tautocrlf = false\n",
      { flag: "a" },
    );
    yield* fs.writeFileString(NodePath.join(repo, "README.md"), "hello\n");
    yield* runGit(repo, ["add", "README.md"]);
    yield* runGit(repo, ["commit", "-m", "Initial commit"]);
    const bareRemote = yield* makeTempDir("t3code-git-remote-template-");
    yield* runGit(bareRemote, ["init", "--bare", "--template="]);
    yield* fs.makeDirectory(NodePath.join(bareRemote, "hooks"), { recursive: true });
    return { repo, bareRemote };
  }),
);

export function initRepo(
  cwd: string,
): Effect.Effect<void, PlatformError.PlatformError, FileSystem.FileSystem | GitFixtureTemplates> {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const templates = yield* GitFixtureTemplates;
    for (const entry of [".git", "README.md"]) {
      yield* fs.copy(NodePath.join(templates.repo, entry), NodePath.join(cwd, entry));
    }
  });
}

export function createBareRemote(): Effect.Effect<
  string,
  PlatformError.PlatformError,
  FileSystem.FileSystem | Scope.Scope | GitFixtureTemplates
> {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const templates = yield* GitFixtureTemplates;
    const remoteDir = yield* makeTempDir("t3code-git-remote-");
    yield* fs.copy(templates.bareRemote, remoteDir, { overwrite: true });
    return remoteDir;
  });
}

export function configureRemote(
  cwd: string,
  remoteName: string,
  remotePath: string,
  fetchNamespace: string,
): Effect.Effect<void, GitCommandError, GitVcsDriver.GitVcsDriver> {
  return Effect.gen(function* () {
    yield* runGit(cwd, ["config", `remote.${remoteName}.url`, remotePath]);
    yield* runGit(cwd, [
      "config",
      "--replace-all",
      `remote.${remoteName}.fetch`,
      `+refs/heads/*:refs/remotes/${fetchNamespace}/*`,
    ]);
  });
}

export function configureVisibleRemoteUrlWithLocalRewrite(
  cwd: string,
  remoteName: string,
  visibleUrl: string,
  localRemotePath: string,
): Effect.Effect<void, GitCommandError, GitVcsDriver.GitVcsDriver> {
  return Effect.gen(function* () {
    yield* runGit(cwd, ["config", `remote.${remoteName}.url`, visibleUrl]);
    yield* runGit(cwd, ["config", `url.${localRemotePath}.insteadOf`, visibleUrl]);
  });
}

export function makeRepo(prefix = "t3code-git-manager-") {
  return Effect.gen(function* () {
    const cwd = yield* makeTempDir(prefix);
    yield* initRepo(cwd);
    return cwd;
  });
}

const layerGitManagerTest = layerGitFixtureTemplates.pipe(
  Layer.provideMerge(GitVcsDriver.layer),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-git-manager-test-" })),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

type GitManagerTestCase = (
  it: Vitest.MethodsNonLive<Layer.Success<typeof layerGitManagerTest>>,
) => void;

export function describeGitManager(
  suites: Readonly<Record<string, ReadonlyArray<GitManagerTestCase>>>,
) {
  it.layer(layerGitManagerTest)("GitManager", (it) => {
    for (const [name, cases] of Object.entries(suites)) {
      describe(name, () => {
        for (const register of cases) register(it);
      });
    }
  });
}
