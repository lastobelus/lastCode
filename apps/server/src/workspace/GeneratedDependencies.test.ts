import {
  previewLegacyBuild,
  saveLegacyBuildSelection,
} from "@t3tools/shared/generatedBuildOwnership";
import {
  observeDependencyActivity,
  recordDependencyUse,
  dependencyActivitySnapshot,
} from "@t3tools/shared/dependencyActivity";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Path from "effect/Path";
import * as Context from "effect/Context";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as DateTime from "effect/DateTime";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as Tracer from "effect/Tracer";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as TestClock from "effect/testing/TestClock";
import {
  DEFAULT_SERVER_SETTINGS,
  type ServerSettings,
  type StorageCleanupReport,
} from "@t3tools/contracts/settings";
import { GitCommandError } from "@t3tools/contracts/git";
import {
  OrchestrationV2ThreadShell,
  OrchestrationV2AppThreadJson,
  OrchestrationV2ProviderSessionJson,
  OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { TerminalSummary } from "@t3tools/contracts/terminal";
import { assert, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
// oxlint-disable effecttsgo/node-builtin-import -- Observe native reads and lsof captures without a test-only service API.
import * as NodeFSP from "node:fs/promises";
import * as NodeChildProcess from "node:child_process";

import * as ServerConfig from "../config.ts";
import { PersistedServerRuntimeState } from "../serverRuntimeState.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as GeneratedDependencies from "./GeneratedDependencies.ts";
import * as DependencyMounts from "./DependencyMounts.ts";
import * as WorktreeConsumers from "./WorktreeConsumers.ts";
import * as ResourceMonitorBinary from "../resourceTelemetry/ResourceMonitorBinary.ts";
import * as PendingSettleScripts from "../orchestration-v2/PendingSettleScripts.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as WorktreeCleanup from "../orchestration-v2/WorktreeCleanupService.ts";
import * as StorageCleanup from "../storageCleanup.ts";
import { TimeMachineBackupStatus } from "../storageCleanupSchedule.ts";
import DeletedThreadWorktreeIndex from "../persistence/Migrations/171_DeletedThreadWorktreeIndex.ts";
import { STORAGE_CLEANUP_INVENTORY_ATTRIBUTE } from "../observability/StorageCleanupInventoryTrace.ts";
import * as SuspensionTestkit from "./WorktreeSuspension.testkit.ts";
import * as TaskFolders from "./TaskFolders.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as Settings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as PreviewHosting from "../preview/Hosting.ts";
import * as GitManager from "../git/GitManager.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as ServerActivation from "../serverActivation.ts";

vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof NodeFSP>();
  return { ...original, opendir: vi.fn(original.opendir), rm: vi.fn(original.rm) };
});
vi.mock("node:child_process", async (importOriginal) => {
  const original = await importOriginal<typeof NodeChildProcess>();
  return { ...original, execFile: vi.fn(original.execFile) };
});

const encodeRuntimeState = Schema.encodeSync(Schema.fromJsonString(PersistedServerRuntimeState));

const testLayer = (
  processCwds: Effect.Effect<ReadonlyArray<string> | null> = Effect.succeed([]),
  onDependencyInspection: () => void = () => undefined,
  mountPoints?: Effect.Effect<ReadonlyArray<string> | null>,
  failSharedProjectInventory = false,
  onDependencyObservation: (cwd: string) => void = () => undefined,
  processPaths: Effect.Effect<ReadonlyArray<string> | null> = Effect.succeed([]),
) => {
  const gitLayer = Layer.effect(
    GitVcsDriver.GitVcsDriver,
    Effect.gen(function* () {
      const git = yield* GitVcsDriver.GitVcsDriver;
      return {
        ...git,
        execute: (request: Parameters<typeof git.execute>[0]) =>
          Effect.gen(function* () {
            if (
              failSharedProjectInventory &&
              request.operation === "StorageCleanup.registeredDependencies" &&
              request.cwd.endsWith("/project-alias")
            )
              return yield* new GitCommandError({
                operation: request.operation,
                command: "git",
                cwd: request.cwd,
                detail: "Fixture inventory failure",
              });
            if (request.operation === "GeneratedDependencies.inspect") onDependencyInspection();
            if (request.operation === "GeneratedDependencies.observe")
              onDependencyObservation(request.cwd);
            return yield* git.execute(request);
          }),
      };
    }),
  ).pipe(Layer.provide(GitVcsDriver.layer));
  const dependencies = GeneratedDependencies.layer.pipe(
    Layer.provideMerge(gitLayer),
    Layer.provide(VcsProcess.layer),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-dependencies-test-" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.provideMerge(Layer.succeed(GeneratedDependencies.ProcessWorkingDirectories, processCwds)),
    Layer.provideMerge(Layer.succeed(WorktreeConsumers.ProcessPaths, processPaths)),
    Layer.provideMerge(
      Layer.succeed(DependencyMounts.MountPoints, mountPoints ?? Effect.succeed(["/"])),
    ),
  );
  return dependencies;
};

const fixture = Effect.fn("test.dependencyFixture")(function* (manager: "npm" | "pnpm" = "pnpm") {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const cleanup = yield* GeneratedDependencies.GeneratedDependencies;
  const remove = (
    inspection: Parameters<typeof cleanup.removeBatch>[0][number]["inspection"],
    canRemove: Effect.Effect<boolean>,
  ) =>
    cleanup
      .removeBatch([{ inspection, canRemove, isStillEligible: Effect.succeed(true) }])
      .pipe(Effect.map((removed) => removed[0] ?? null));
  const temporary = yield* fs.makeTempDirectoryScoped({ prefix: "t3-dependencies-" });
  // /tmp is itself a symlink on macOS; candidates must use the actual path.
  const root = yield* fs.realPath(temporary);
  const repository = path.join(root, "repository");
  const managedWorktreesRoot = path.join(root, "worktrees");
  const worktreePath = path.join(managedWorktreesRoot, "feature");
  yield* fs.makeDirectory(repository);
  yield* fs.makeDirectory(managedWorktreesRoot);
  const runGit = (cwd: string, args: ReadonlyArray<string>) =>
    git.execute({
      operation: "test.GeneratedDependencies",
      cwd,
      args,
    });
  yield* runGit(repository, ["init"]);
  yield* fs.writeFileString(
    path.join(repository, "package.json"),
    '{"name":"fixture","private":true}\n',
  );
  const lock = manager === "pnpm" ? "pnpm-lock.yaml" : "package-lock.json";
  const marker = manager === "pnpm" ? ".modules.yaml" : ".package-lock.json";
  yield* fs.writeFileString(
    path.join(repository, lock),
    manager === "pnpm" ? "lockfileVersion: 9\n" : "{}\n",
  );
  yield* fs.writeFileString(
    path.join(repository, ".gitignore"),
    "node_modules/\ntmp/\nresearch/\n.repos/\nbuild/\ndist/\nvendor/\n",
  );
  yield* fs.writeFileString(path.join(repository, "source.ts"), "export const value = 1;\n");
  yield* runGit(repository, ["add", "."]);
  yield* runGit(repository, [
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "-m",
    "fixture",
  ]);
  yield* runGit(repository, ["worktree", "add", "-b", "feature", worktreePath]);
  const dependencyPath = path.join(worktreePath, "node_modules");
  yield* fs.makeDirectory(path.join(dependencyPath, "package"), { recursive: true });
  yield* fs.writeFileString(
    path.join(dependencyPath, marker),
    manager === "pnpm" ? "layoutVersion: 5\n" : "{}\n",
  );
  yield* fs.writeFileString(
    path.join(dependencyPath, "package", "index.js"),
    "module.exports = 1;\n",
  );
  const input = { managedWorktreesRoot, repositoryRoot: repository, worktreePath };
  return {
    fs,
    path,
    cleanup: { ...cleanup, remove },
    root,
    repository,
    input,
    dependencyPath,
    marker,
    lock,
    runGit,
  };
});

it.effect.each(["pnpm", "npm"] as const)(
  "removes a recognized %s install while preserving dirty source and unrelated ignored files",
  (manager) =>
    Effect.gen(function* () {
      const { path, fs, cleanup, input, dependencyPath } = yield* fixture(manager);
      const protectedFiles = [
        "source.ts",
        "tmp/notes.md",
        "research/data.txt",
        ".repos/vendor.txt",
        "vendor/local.txt",
        "build/output.txt",
        "dist/output.txt",
        "nested/node_modules/user.txt",
      ];
      for (const relative of protectedFiles) {
        const target = path.join(input.worktreePath, relative);
        yield* fs.makeDirectory(path.dirname(target), { recursive: true });
        yield* fs.writeFileString(target, `preserve ${relative}`);
      }
      const inspected = yield* cleanup.inspect(input);
      assert.isNotNull(inspected);
      assert.equal(inspected!.packageManager, manager);
      assert.isAbove(inspected!.estimatedReclaimedBytes, 0);
      assert.isTrue(yield* fs.exists(dependencyPath));
      assert.isNotNull(yield* cleanup.remove(inspected!, Effect.succeed(true)));
      assert.isFalse(yield* fs.exists(dependencyPath));
      for (const relative of protectedFiles)
        assert.equal(
          yield* fs.readFileString(path.join(input.worktreePath, relative)),
          `preserve ${relative}`,
        );
      assert.isTrue(yield* fs.exists(path.join(input.worktreePath, ".git")));
    }).pipe(Effect.scoped, Effect.provide(testLayer())),
);

it.effect("never follows dependency links into outside files or a pnpm store", () =>
  Effect.gen(function* () {
    const { path, fs, cleanup, root, input, dependencyPath } = yield* fixture();
    const outside = path.join(root, "store");
    yield* fs.makeDirectory(outside);
    yield* fs.writeFileString(path.join(outside, "data"), "user data");
    yield* fs.symlink(outside, path.join(dependencyPath, "linked-package"));
    yield* fs.symlink(path.join(outside, "missing"), path.join(dependencyPath, "broken-link"));
    const inspected = yield* cleanup.inspect(input);
    assert.isNotNull(inspected);
    assert.isNotNull(yield* cleanup.remove(inspected!, Effect.succeed(true)));
    assert.equal(yield* fs.readFileString(path.join(outside, "data")), "user data");
  }).pipe(Effect.scoped, Effect.provide(testLayer())),
);

it.effect("retains a same-branch install belonging to another project repository", () =>
  Effect.gen(function* () {
    const candidate = yield* fixture();
    const expected = yield* fixture();
    assert.equal(
      (yield* candidate.runGit(candidate.input.worktreePath, ["branch", "--show-current"])).stdout,
      (yield* expected.runGit(expected.input.worktreePath, ["branch", "--show-current"])).stdout,
    );
    assert.isNull(
      yield* candidate.cleanup.inspect({ ...candidate.input, repositoryRoot: expected.repository }),
    );
    assert.isTrue(yield* candidate.fs.exists(candidate.dependencyPath));
  }).pipe(Effect.scoped, Effect.provide(testLayer())),
);

it.effect.each(["repository-subdirectory", "linked-worktree", "linked-subdirectory"] as const)(
  "recognizes the expected repository through %s",
  (location) =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const root = location === "repository-subdirectory" ? f.repository : f.input.worktreePath;
      const repositoryRoot = location === "linked-worktree" ? root : f.path.join(root, "nested");
      yield* f.fs.makeDirectory(repositoryRoot, { recursive: true });
      const inspected = yield* f.cleanup.inspect({ ...f.input, repositoryRoot });
      assert.isNotNull(inspected);
      assert.isNotNull(yield* f.cleanup.remove(inspected!, Effect.succeed(true)));
      assert.isFalse(yield* f.fs.exists(f.dependencyPath));
    }).pipe(Effect.scoped, Effect.provide(testLayer())),
);

it.effect("retains an install when the expected repository cannot be resolved", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    assert.isNull(yield* f.cleanup.inspect({ ...f.input, repositoryRoot: f.root }));
    assert.isTrue(yield* f.fs.exists(f.dependencyPath));
  }).pipe(Effect.scoped, Effect.provide(testLayer())),
);

it.effect.each(["stdoutTruncated", "stderrTruncated"] as const)(
  "retains an inspected install when expected repository metadata is truncated (%s)",
  (truncation) =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const inspected = yield* f.cleanup.inspect(f.input);
      assert.isNotNull(inspected);
      const git = yield* GitVcsDriver.GitVcsDriver;
      const execute = git.execute;
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          vi
            .spyOn(git, "execute")
            .mockImplementation((request) =>
              execute(request).pipe(
                Effect.map((result) =>
                  request.cwd === f.repository && request.args[1] === "--git-common-dir"
                    ? { ...result, [truncation]: true }
                    : result,
                ),
              ),
            ),
        ),
        (spy) => Effect.sync(() => spy.mockRestore()),
      );
      assert.isNull(yield* f.cleanup.remove(inspected!, Effect.succeed(true)));
      assert.isTrue(yield* f.fs.exists(f.dependencyPath));
    }).pipe(Effect.scoped, Effect.provide(testLayer())),
);

it.effect.each(["repository", "linked-worktree"] as const)(
  "rechecks repository association before removal (expected %s)",
  (location) =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const replacement = yield* fixture();
      const repositoryRoot = location === "repository" ? f.repository : f.input.worktreePath;
      const inspected = yield* f.cleanup.inspect({ ...f.input, repositoryRoot });
      assert.isNotNull(inspected);
      // Change only Git ownership, retaining the measured dependency directory's identity.
      const replacementGitFile = yield* f.fs.readFileString(
        f.path.join(replacement.input.worktreePath, ".git"),
      );
      yield* f.fs.writeFileString(f.path.join(f.input.worktreePath, ".git"), replacementGitFile);
      assert.isNull(yield* f.cleanup.remove(inspected!, Effect.succeed(true)));
      assert.isTrue(yield* f.fs.exists(f.path.join(f.dependencyPath, "package/index.js")));
    }).pipe(Effect.scoped, Effect.provide(testLayer())),
);

it.effect("measures an install once across inspection and removal", () =>
  Effect.gen(function* () {
    const { fs, cleanup, input, dependencyPath } = yield* fixture();
    const opendir = vi.mocked(NodeFSP.opendir);
    const rootReads = () =>
      opendir.mock.calls.filter(([target]) => target === dependencyPath).length;
    const inspected = yield* cleanup.inspect(input);
    assert.isNotNull(inspected);
    assert.equal(rootReads(), 1);
    const removed = yield* cleanup.remove(inspected!, Effect.succeed(true));
    assert.isNotNull(removed);
    assert.equal(removed!.estimatedReclaimedBytes, inspected!.estimatedReclaimedBytes);
    assert.equal(rootReads(), 1);
    assert.isFalse(yield* fs.exists(dependencyPath));
  }).pipe(Effect.scoped, Effect.provide(testLayer())),
);

const darwinCapture = WorktreeConsumers.ProcessPaths.defaultValue().pipe(
  Effect.provideService(HostProcess.Platform, "darwin"),
  Effect.provideService(HostProcess.UserId, 1000),
  Effect.provideService(ResourceMonitorBinary.ProcessCaptureBinary, Effect.succeed(null)),
);
// Each capture parses this lsof output afresh; a path that cannot be resolved by
// name makes every consumer query prove its captured vnode with a target walk.
const fakeLsof = (output: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const execFile = vi.mocked(NodeChildProcess.execFile);
      const previous = execFile.getMockImplementation();
      execFile.mockClear();
      execFile.mockImplementation(((_file, _args, _options, callback) => {
        (callback as (error: null, stdout: string, stderr: string) => void)(null, output, "");
        return {} as NodeChildProcess.ChildProcess;
      }) as typeof NodeChildProcess.execFile);
      return previous!;
    }),
    (previous) =>
      Effect.sync(() => vi.mocked(NodeChildProcess.execFile).mockImplementation(previous)),
  );

it.effect("walks each consumer root at most once per native inventory during removal", () =>
  Effect.gen(function* () {
    const { fs, cleanup, input, dependencyPath } = yield* fixture();
    const inspected = yield* cleanup.inspect(input);
    assert.isNotNull(inspected);
    const opendir = vi.mocked(NodeFSP.opendir);
    opendir.mockClear();
    yield* fakeLsof("p123\0\nfcwd\0tDIR\0n/\0\nf8\0tREG\0D0x12\0i5\0n/t3-absent/vanished.js\0\n");
    assert.isNotNull(yield* cleanup.remove(inspected!, Effect.succeed(true)));
    assert.isFalse(yield* fs.exists(dependencyPath));
    const captures = vi.mocked(NodeChildProcess.execFile).mock.invocationCallOrder;
    const walks = opendir.mock.calls.flatMap(([target], index) =>
      target === input.worktreePath || target === dependencyPath
        ? [
            `${captures.filter((order) => order < opendir.mock.invocationCallOrder[index]!).length}:${String(target)}`,
          ]
        : [],
    );
    assert.isAbove(captures.length, 1);
    assert.isAbove(walks.length, 0);
    assert.deepEqual([...new Set(walks)], walks);
  }).pipe(
    Effect.scoped,
    Effect.provide(testLayer(undefined, undefined, undefined, false, undefined, darwinCapture)),
  ),
);

it.effect(
  "starts an unverified inactivity clock during inconclusive screening and keeps the used install at removal",
  () =>
    Effect.gen(function* () {
      const { fs, path, cleanup, input, dependencyPath, runGit } = yield* fixture();
      const inspected = yield* cleanup.inspect(input);
      assert.isNotNull(inspected);
      const gitDir = (yield* runGit(input.worktreePath, [
        "rev-parse",
        "--absolute-git-dir",
      ])).stdout.trim();
      const used = yield* Effect.promise(() =>
        NodeFSP.stat(path.join(dependencyPath, "package/index.js"), { bigint: true }),
      );
      yield* fakeLsof(
        "p123\0\nfcwd\0tDIR\0n/\0\n" +
          "f8\0tREG\0D0x" +
          used.dev.toString(16) +
          "\0i" +
          used.ino +
          "\0n/t3-absent/index.js\0\n",
      );
      const opendir = vi.mocked(NodeFSP.opendir);
      opendir.mockClear();
      const earlier = NOW - 30 * day;
      assert.deepEqual(yield* cleanup.observe(input, earlier), {
        lastUsedAt: earlier,
        renewed: true,
      });
      const record = JSON.parse(
        yield* fs.readFileString(path.join(gitDir, "t3-dependency-activity.json")),
      );
      assert.equal(record.lastUsedAt, earlier);
      assert.notProperty(record, "verifiedUseAt");

      const before = dependencyActivitySnapshot(input.worktreePath);
      assert.deepEqual(yield* cleanup.observe(input, NOW), { lastUsedAt: earlier, renewed: false });
      assert.equal(dependencyActivitySnapshot(input.worktreePath), before);
      expect(opendir).not.toHaveBeenCalled();

      const captures = vi.mocked(NodeChildProcess.execFile);
      captures.mockClear();
      assert.isNull(yield* cleanup.remove(inspected!, Effect.succeed(true)));
      assert.isTrue(yield* fs.exists(dependencyPath));
      expect(captures).toHaveBeenCalled();
      expect(opendir).toHaveBeenCalled();
    }).pipe(
      Effect.scoped,
      Effect.provide(testLayer(undefined, undefined, undefined, false, undefined, darwinCapture)),
    ),
);

it.effect("records dependency use even when the broader worktree proof cannot complete", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    const { fs, path, cleanup, input, dependencyPath } = yield* fixture();
    const inspected = yield* cleanup.inspect(input);
    assert.isNotNull(inspected);
    const used = yield* Effect.promise(() =>
      NodeFSP.stat(path.join(dependencyPath, "package/index.js"), { bigint: true }),
    );
    const unreadable = path.join(input.worktreePath, "unreadable");
    yield* fs.makeDirectory(unreadable);
    yield* Effect.acquireRelease(
      Effect.promise(() => NodeFSP.chmod(unreadable, 0o000)),
      () => Effect.promise(() => NodeFSP.chmod(unreadable, 0o700)),
    );
    const before = dependencyActivitySnapshot(input.worktreePath);
    yield* fakeLsof(
      "p123\0\nfcwd\0tDIR\0n/\0\n" +
        `f8\0tREG\0D0x${used.dev.toString(16)}\0i${used.ino}\0n/t3-absent/index.js\0\n`,
    );
    assert.isNull(yield* cleanup.remove(inspected!, Effect.succeed(true)));
    assert.isTrue(yield* fs.exists(dependencyPath));
    assert.notEqual(dependencyActivitySnapshot(input.worktreePath), before);
  }).pipe(
    Effect.scoped,
    Effect.provide(testLayer(undefined, undefined, undefined, false, undefined, darwinCapture)),
  ),
);

it.effect.each(["tracked-content", "untracked-lock", "unignored"] as const)(
  "retains an install when Git ownership changes after inspection (%s)",
  (change) =>
    Effect.gen(function* () {
      const { path, fs, cleanup, input, dependencyPath, runGit, lock } = yield* fixture();
      const inspected = yield* cleanup.inspect(input);
      assert.isNotNull(inspected);
      if (change === "tracked-content")
        yield* runGit(input.worktreePath, ["add", "-f", "node_modules/package/index.js"]);
      else if (change === "untracked-lock")
        yield* runGit(input.worktreePath, ["rm", "--cached", lock]);
      else
        yield* fs.writeFileString(path.join(input.worktreePath, ".gitignore"), "!node_modules/\n");
      assert.isNull(yield* cleanup.remove(inspected!, Effect.succeed(true)));
      assert.isTrue(yield* fs.exists(path.join(dependencyPath, "package/index.js")));
    }).pipe(Effect.scoped, Effect.provide(testLayer())),
);

it.effect("retains an install when the latest activity/policy guard changes", () =>
  Effect.gen(function* () {
    const { fs, cleanup, input, dependencyPath } = yield* fixture();
    const inspected = yield* cleanup.inspect(input);
    assert.isNotNull(inspected);
    assert.isNull(yield* cleanup.remove(inspected!, Effect.succeed(false)));
    assert.isTrue(yield* fs.exists(dependencyPath));
  }).pipe(Effect.scoped, Effect.provide(testLayer())),
);

it.effect("retains tracked content within an otherwise ignored dependency install", () =>
  Effect.gen(function* () {
    const { cleanup, input, runGit } = yield* fixture();
    yield* runGit(input.worktreePath, ["add", "-f", "node_modules/package/index.js"]);
    assert.isNull(yield* cleanup.inspect(input));
  }).pipe(Effect.scoped, Effect.provide(testLayer())),
);

it.effect("retains unrecognized and unignored directories", () =>
  Effect.gen(function* () {
    const { path, fs, cleanup, input, dependencyPath, marker } = yield* fixture();
    yield* fs.remove(path.join(dependencyPath, marker));
    assert.isNull(yield* cleanup.inspect(input));
    yield* fs.writeFileString(path.join(dependencyPath, marker), "layoutVersion: 5\n");
    yield* fs.writeFileString(path.join(input.worktreePath, ".gitignore"), "!node_modules/\n");
    assert.isNull(yield* cleanup.inspect(input));
  }).pipe(Effect.scoped, Effect.provide(testLayer())),
);

it.effect("requires a tracked regular manifest and lockfile", () =>
  Effect.gen(function* () {
    const { path, fs, cleanup, input, runGit, lock } = yield* fixture();
    yield* runGit(input.worktreePath, ["rm", "--cached", lock]);
    assert.isNull(yield* cleanup.inspect(input));
    yield* runGit(input.worktreePath, ["add", lock]);
    yield* fs.remove(path.join(input.worktreePath, "package.json"));
    yield* fs.symlink(lock, path.join(input.worktreePath, "package.json"));
    assert.isNull(yield* cleanup.inspect(input));
  }).pipe(Effect.scoped, Effect.provide(testLayer())),
);

it.effect("rejects a symlinked marker or dependency root", () =>
  Effect.gen(function* () {
    const { path, fs, cleanup, root, input, dependencyPath, marker } = yield* fixture();
    const markerPath = path.join(dependencyPath, marker);
    yield* fs.remove(markerPath);
    yield* fs.symlink(path.join(input.worktreePath, "pnpm-lock.yaml"), markerPath);
    assert.isNull(yield* cleanup.inspect(input));
    yield* fs.remove(markerPath);
    yield* fs.writeFileString(markerPath, "layoutVersion: 5\n");
    const moved = path.join(root, "moved-install");
    yield* fs.rename(dependencyPath, moved);
    yield* fs.symlink(moved, dependencyPath);
    assert.isNull(yield* cleanup.inspect(input));
    assert.isTrue(yield* fs.exists(path.join(moved, "package/index.js")));
  }).pipe(Effect.scoped, Effect.provide(testLayer())),
);

it.effect("rejects symlinked ancestors and checkout paths outside the managed root", () =>
  Effect.gen(function* () {
    const { path, fs, cleanup, root, input } = yield* fixture();
    const alias = path.join(root, "alias");
    yield* fs.symlink(input.managedWorktreesRoot, alias);
    assert.isNull(
      yield* cleanup.inspect({
        repositoryRoot: input.repositoryRoot,
        managedWorktreesRoot: alias,
        worktreePath: path.join(alias, "feature"),
      }),
    );
    assert.isNull(
      yield* cleanup.inspect({ ...input, managedWorktreesRoot: path.join(root, "elsewhere") }),
    );
  }).pipe(Effect.scoped, Effect.provide(testLayer())),
);

it.effect("revalidates markers and directory identity after inspection", () =>
  Effect.gen(function* () {
    const { path, fs, cleanup, input, dependencyPath, marker } = yield* fixture();
    const inspected = yield* cleanup.inspect(input);
    assert.isNotNull(inspected);
    yield* fs.remove(path.join(dependencyPath, marker));
    assert.isNull(yield* cleanup.remove(inspected!, Effect.succeed(true)));
    yield* fs.writeFileString(path.join(dependencyPath, marker), "layoutVersion: 5\n");
    const displaced = `${dependencyPath}-displaced`;
    yield* fs.rename(dependencyPath, displaced);
    yield* fs.makeDirectory(dependencyPath);
    yield* fs.writeFileString(path.join(dependencyPath, marker), "layoutVersion: 5\n");
    assert.isNull(yield* cleanup.remove(inspected!, Effect.succeed(true)));
    assert.isTrue(yield* fs.exists(displaced));
    assert.isTrue(yield* fs.exists(dependencyPath));
  }).pipe(Effect.scoped, Effect.provide(testLayer())),
);

it.effect("fails closed when dependency measurement exceeds its traversal bound", () =>
  Effect.gen(function* () {
    const { fs, path, cleanup, input, dependencyPath } = yield* fixture();
    const deep = path.join(dependencyPath, ...Array.from({ length: 66 }, () => "d"));
    yield* fs.makeDirectory(deep, { recursive: true });
    yield* fs.writeFileString(path.join(deep, "data"), "preserve");
    assert.isNull(yield* cleanup.inspect(input));
  }).pipe(Effect.scoped, Effect.provide(testLayer())),
);

it.effect("preserves a worktree's live dev runtime even when its process cwd is elsewhere", () =>
  Effect.gen(function* () {
    const { path, fs, cleanup, input, dependencyPath } = yield* fixture();
    const stateDir = path.join(input.worktreePath, ".t3", "userdata");
    yield* fs.makeDirectory(stateDir, { recursive: true });
    yield* fs.writeFileString(
      path.join(stateDir, "server-runtime.json"),
      encodeRuntimeState({
        version: 1,
        pid: process.pid,
        port: 12345,
        origin: "http://localhost:12345",
        startedAt: "2026-06-01T00:00:00.000Z",
      }),
    );
    const inspected = yield* cleanup.inspect(input);
    assert.isNotNull(inspected);
    assert.isNull(yield* cleanup.remove(inspected!, Effect.succeed(true)));
    assert.isTrue(yield* fs.exists(dependencyPath));
  }).pipe(Effect.scoped, Effect.provide(testLayer())),
);

it.effect.each(["executable", "open", "mapped", "canonical-alias"] as const)(
  "retains and renews an install consumed through an %s path while cwd is elsewhere",
  (consumer) => {
    let paths: ReadonlyArray<string> = [];
    return Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const f = yield* fixture();
      const original = yield* f.cleanup.observe(f.input, NOW - 20 * day);
      assert.equal(original!.lastUsedAt, NOW - 20 * day);
      const target = f.path.join(f.dependencyPath, "package", `${consumer}.js`);
      yield* f.fs.writeFileString(target, "module.exports = 1;\n");
      const reference =
        consumer === "canonical-alias" ? f.path.join(f.root, "consumer-alias.js") : target;
      if (consumer === "canonical-alias") yield* f.fs.symlink(target, reference);
      paths = [reference];
      const inspected = yield* f.cleanup.inspect(f.input);
      assert.isNotNull(inspected);
      assert.isNull(yield* f.cleanup.remove(inspected!, Effect.succeed(true)));
      assert.isTrue(yield* f.fs.exists(target));
      paths = [];
      assert.equal((yield* f.cleanup.observe(f.input, NOW + day, false, false))!.lastUsedAt, NOW);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        testLayer(
          Effect.succeed(["/workspace/elsewhere"]),
          undefined,
          undefined,
          false,
          undefined,
          Effect.sync(() => paths),
        ),
      ),
    );
  },
);

it.effect.each(["eligibility", "native"] as const)(
  "a late %s installed-file consumer renews age even when it exits before the last guard",
  (stage) => {
    let paths: ReadonlyArray<string> = [];
    let sawLateConsumer = false;
    return Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const f = yield* fixture();
      yield* f.cleanup.observe(f.input, NOW - 20 * day);
      const inspected = yield* f.cleanup.inspect(f.input);
      const target = f.path.join(f.dependencyPath, "package/index.js");
      const decisions: GeneratedDependencies.DependencyRemovalDecision[] = [];
      assert.isNotNull(inspected);
      assert.deepStrictEqual(
        yield* f.cleanup.removeBatch(
          [
            {
              inspection: inspected!,
              canRemove: Effect.sync(() => {
                if (stage === "eligibility") paths = [target];
                return true;
              }),
              isStillEligible: Effect.sync(() => {
                if (stage === "native") paths = [target];
                return true;
              }),
            },
          ],
          (_inspection, decision) =>
            Effect.sync(() => {
              decisions.push(decision);
            }),
        ),
        [],
      );
      assert.deepStrictEqual(decisions, [
        {
          outcome: "kept",
          reason:
            stage === "eligibility"
              ? "Dependency activity or identity changed before removal"
              : "A process is using a file or directory in the worktree.",
        },
      ]);
      assert.isTrue(sawLateConsumer);
      assert.deepStrictEqual(paths, []);
      assert.isTrue(yield* f.fs.exists(target));
      assert.equal((yield* f.cleanup.observe(f.input, NOW + day, false, false))!.lastUsedAt, NOW);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        testLayer(
          Effect.succeed(["/workspace/elsewhere"]),
          undefined,
          Effect.sync(() => {
            if (sawLateConsumer) paths = []; // The consumer exits after its positive observation.
            return ["/"];
          }),
          false,
          undefined,
          Effect.sync(() => {
            if (paths.length > 0) sawLateConsumer = true;
            return paths;
          }),
        ),
      ),
    );
  },
);

it.effect.each(["installed-file", "root", "unavailable", "none"] as const)(
  "checks fresh consumers after the last awaited eligibility callback: %s",
  (consumer) => {
    let paths: ReadonlyArray<string> | null = [];
    let finalGuardFinished = false;
    let observedAfterGuard = false;
    return Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const f = yield* fixture();
      yield* f.cleanup.observe(f.input, NOW - 20 * day);
      const before = yield* Effect.sync(() => dependencyActivitySnapshot(f.input.worktreePath));
      const inspected = yield* f.cleanup.inspect(f.input);
      assert.isNotNull(inspected);
      const target = f.path.join(f.dependencyPath, "package/index.js");
      const decisions: GeneratedDependencies.DependencyRemovalDecision[] = [];
      let guards = 0;
      const removed = yield* f.cleanup.removeBatch(
        [
          {
            inspection: inspected!,
            canRemove: Effect.succeed(true),
            isStillEligible: Effect.gen(function* () {
              if (++guards === 2) {
                // Await an external-style milestone without recording application usage.
                yield* f.fs.readFileString(target);
                paths =
                  consumer === "unavailable"
                    ? null
                    : consumer === "installed-file"
                      ? [target]
                      : consumer === "root"
                        ? [f.input.worktreePath]
                        : [];
                finalGuardFinished = true;
              }
              return true;
            }),
          },
        ],
        (_inspection, decision) => Effect.sync(() => decisions.push(decision)),
      );
      assert.equal(guards, 2);
      assert.isTrue(observedAfterGuard);
      assert.equal(removed.length, consumer === "none" ? 1 : 0);
      assert.equal(yield* f.fs.exists(f.dependencyPath), consumer !== "none");
      assert.equal(decisions[0]!.outcome, consumer === "none" ? "removed" : "kept");
      if (consumer === "unavailable")
        assert.equal(decisions[0]!.reason, "Process file-consumer inspection is unavailable");
      if (consumer === "root" || consumer === "installed-file")
        assert.equal(
          decisions[0]!.reason,
          "A process is using a file or directory in the worktree.",
        );
      if (consumer === "installed-file") {
        assert.notEqual(
          yield* Effect.sync(() => dependencyActivitySnapshot(f.input.worktreePath)),
          before,
        );
        paths = [];
        assert.equal((yield* f.cleanup.observe(f.input, NOW, false, false))!.lastUsedAt, NOW);
      } else if (consumer !== "none") {
        assert.equal(
          yield* Effect.sync(() => dependencyActivitySnapshot(f.input.worktreePath)),
          before,
        );
      }
    }).pipe(
      Effect.scoped,
      Effect.provide(
        testLayer(
          Effect.succeed(["/workspace/elsewhere"]),
          undefined,
          undefined,
          false,
          undefined,
          Effect.sync(() => {
            observedAfterGuard ||= finalGuardFinished;
            return paths;
          }),
        ),
      ),
    );
  },
);

it.effect(
  "generic checkout cwd and source-file consumers protect while live without renewing dependency use",
  () => {
    let paths: ReadonlyArray<string> = [];
    return Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const f = yield* fixture();
      yield* f.cleanup.observe(f.input, NOW - 20 * day);
      const before = yield* Effect.sync(() => dependencyActivitySnapshot(f.input.worktreePath));
      const inspected = yield* f.cleanup.inspect(f.input);
      assert.isNotNull(inspected);
      for (const reference of [
        f.input.worktreePath,
        f.path.join(f.input.worktreePath, "source.ts"),
      ]) {
        paths = [reference];
        assert.isNull(yield* f.cleanup.remove(inspected!, Effect.succeed(true)));
        assert.equal(
          (yield* f.cleanup.observe(f.input, NOW, false, false))!.lastUsedAt,
          NOW - 20 * day,
        );
        assert.equal(
          yield* Effect.sync(() => dependencyActivitySnapshot(f.input.worktreePath)),
          before,
        );
      }
      paths = [];
      assert.isNotNull(yield* f.cleanup.remove(inspected!, Effect.succeed(true)));
      assert.isFalse(yield* f.fs.exists(f.dependencyPath));
    }).pipe(
      Effect.scoped,
      Effect.provide(
        testLayer(
          Effect.succeed([]),
          undefined,
          undefined,
          false,
          undefined,
          Effect.sync(() => paths),
        ),
      ),
    );
  },
);

it.effect(
  "read-only observation compares metadata without sampling or renewing unsaved installed-file use",
  () => {
    let paths: ReadonlyArray<string> = [];
    let inventoryReads = 0;
    return Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.cleanup.observe(f.input, NOW - 20 * day);
      const before = yield* Effect.sync(() => dependencyActivitySnapshot(f.input.worktreePath));
      paths = [f.path.join(f.dependencyPath, "package/index.js")];
      const readonly = yield* f.cleanup.observe(f.input, NOW, false, false);
      assert.equal(readonly!.lastUsedAt, NOW - 20 * day);
      assert.isFalse(readonly!.renewed);
      assert.equal(inventoryReads, 1);
      assert.equal(
        yield* Effect.sync(() => dependencyActivitySnapshot(f.input.worktreePath)),
        before,
      );
      paths = [];
      assert.equal(
        (yield* f.cleanup.observe(f.input, NOW + day, false, false))!.lastUsedAt,
        NOW - 20 * day,
      );
      assert.equal(inventoryReads, 1);
      paths = [f.path.join(f.dependencyPath, "package/index.js")];
      yield* f.cleanup.observe(f.input, NOW);
      paths = [];
      assert.equal((yield* f.cleanup.observe(f.input, NOW + day, false, false))!.lastUsedAt, NOW);
      assert.equal(inventoryReads, 2);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        testLayer(
          Effect.succeed([]),
          undefined,
          undefined,
          false,
          undefined,
          Effect.sync(() => {
            inventoryReads++;
            return paths;
          }),
        ),
      ),
    );
  },
);

it.effect(
  "keeps dependencies when the full process inventory is unknown, including at the final seam",
  () => {
    let paths: ReadonlyArray<string> | null = [];
    return Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.cleanup.observe(f.input, NOW - 20 * day);
      const before = yield* Effect.sync(() => dependencyActivitySnapshot(f.input.worktreePath));
      const inspected = yield* f.cleanup.inspect(f.input);
      assert.isNotNull(inspected);
      paths = null;
      assert.isNull(yield* f.cleanup.observe(f.input, NOW));
      assert.isNull(yield* f.cleanup.remove(inspected!, Effect.succeed(true)));
      paths = [];
      assert.isNull(
        yield* f.cleanup.remove(
          inspected!,
          Effect.sync(() => {
            paths = null;
            return true;
          }),
        ),
      );
      assert.isTrue(yield* f.fs.exists(f.dependencyPath));
      assert.equal(
        yield* Effect.sync(() => dependencyActivitySnapshot(f.input.worktreePath)),
        before,
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        testLayer(
          Effect.succeed([]),
          undefined,
          undefined,
          false,
          undefined,
          Effect.sync(() => paths),
        ),
      ),
    );
  },
);

it.effect.each(["initial", "eligibility", "native"] as const)(
  "reports the incomplete %s file-consumer inventory as a kept decision",
  (stage) => {
    let paths: ReadonlyArray<string> | null = [];
    return Effect.gen(function* () {
      const f = yield* fixture();
      const inspected = yield* f.cleanup.inspect(f.input);
      assert.isNotNull(inspected);
      const decisions: GeneratedDependencies.DependencyRemovalDecision[] = [];
      if (stage === "initial") paths = null;
      const removed = yield* f.cleanup.removeBatch(
        [
          {
            inspection: inspected!,
            canRemove: Effect.sync(() => {
              if (stage === "eligibility") paths = null;
              return true;
            }),
            isStillEligible: Effect.sync(() => {
              if (stage === "native") paths = null;
              return true;
            }),
          },
        ],
        (_inspection, decision) =>
          Effect.sync(() => {
            decisions.push(decision);
          }),
      );
      assert.deepStrictEqual(removed, []);
      assert.deepStrictEqual(decisions, [
        {
          outcome: "kept",
          reason: "Process file-consumer inspection is unavailable",
        },
      ]);
      assert.isTrue(yield* f.fs.exists(f.dependencyPath));
    }).pipe(
      Effect.scoped,
      Effect.provide(
        testLayer(
          Effect.succeed([]),
          undefined,
          undefined,
          false,
          undefined,
          Effect.sync(() => paths),
        ),
      ),
    );
  },
);

it.effect(
  "rechecks application eligibility after policy changes during the final file-consumer inventory",
  () => {
    let inventoryReads = 0;
    let eligible = true;
    let eligibilityChecks = 0;
    return Effect.gen(function* () {
      const f = yield* fixture();
      const inspected = yield* f.cleanup.inspect(f.input);
      assert.isNotNull(inspected);
      const removed = yield* f.cleanup.removeBatch([
        {
          inspection: inspected!,
          canRemove: Effect.succeed(true),
          isStillEligible: Effect.sync(() => {
            eligibilityChecks++;
            return eligible;
          }),
        },
      ]);
      assert.deepStrictEqual(removed, []);
      assert.equal(inventoryReads, 3);
      assert.equal(eligibilityChecks, 2);
      assert.isTrue(yield* f.fs.exists(f.dependencyPath));
    }).pipe(
      Effect.scoped,
      Effect.provide(
        testLayer(
          Effect.succeed([]),
          undefined,
          undefined,
          false,
          undefined,
          Effect.sync(() => {
            if (++inventoryReads === 3) eligible = false;
            return [];
          }),
        ),
      ),
    );
  },
);

it.effect(
  "malformed optional usage evidence keeps dependencies even with positively observed consumers",
  () => {
    let paths: ReadonlyArray<string> = [];
    return Effect.gen(function* () {
      const f = yield* fixture();
      const inspected = yield* f.cleanup.inspect(f.input);
      assert.isNotNull(inspected);
      const location = yield* f.runGit(f.input.worktreePath, ["rev-parse", "--absolute-git-dir"]);
      const record = f.path.join(location.stdout.trim(), "t3-dependency-activity.json");
      yield* f.fs.writeFileString(record, "invalid usage evidence");
      paths = [f.path.join(f.dependencyPath, "package/index.js")];
      const error = yield* f.cleanup.observe(f.input, NOW).pipe(Effect.flip);
      assert.equal(error._tag, "GeneratedDependenciesError");
      assert.isNull(yield* f.cleanup.remove(inspected!, Effect.succeed(true)));
      assert.equal(yield* f.fs.readFileString(record), "invalid usage evidence");
      assert.isTrue(yield* f.fs.exists(f.dependencyPath));
    }).pipe(
      Effect.scoped,
      Effect.provide(
        testLayer(
          Effect.succeed([]),
          undefined,
          undefined,
          false,
          undefined,
          Effect.sync(() => paths),
        ),
      ),
    );
  },
);

it.effect(
  "preserves shared pnpm store hardlinks and excludes them from estimated reclaimed bytes",
  () =>
    Effect.gen(function* () {
      const { path, fs, cleanup, root, input, dependencyPath } = yield* fixture();
      const storeFile = path.join(root, "store-file");
      yield* fs.writeFileString(storeFile, "x".repeat(128 * 1024));
      yield* fs.link(storeFile, path.join(dependencyPath, "shared-file"));
      const inspected = yield* cleanup.inspect(input);
      assert.isNotNull(inspected);
      assert.isBelow(inspected!.estimatedReclaimedBytes, 128 * 1024);
      assert.isNotNull(yield* cleanup.remove(inspected!, Effect.succeed(true)));
      assert.equal((yield* fs.readFileString(storeFile)).length, 128 * 1024);
    }).pipe(Effect.scoped, Effect.provide(testLayer())),
);

const inspectedBatchFixture = Effect.fn("test.inspectedBatchFixture")(function* () {
  const f = yield* fixture();
  yield* f.fs.makeDirectory(f.path.join(f.input.worktreePath, "tmp"));
  yield* f.fs.writeFileString(f.path.join(f.input.worktreePath, "tmp/notes.md"), "private notes");
  yield* f.fs.writeFileString(f.path.join(f.input.worktreePath, "source.ts"), "unfinished source");
  const inspection = yield* f.cleanup.inspect(f.input);
  assert.isNotNull(inspection);
  return { ...f, inspection: inspection! };
});

const assertBatchWorkspacePreserved = Effect.fn("test.assertBatchWorkspacePreserved")(function* (
  f: Effect.Success<ReturnType<typeof inspectedBatchFixture>>,
) {
  assert.equal(
    yield* f.fs.readFileString(f.path.join(f.input.worktreePath, "source.ts")),
    "unfinished source",
  );
  assert.equal(
    yield* f.fs.readFileString(f.path.join(f.input.worktreePath, "tmp/notes.md")),
    "private notes",
  );
  assert.isTrue(yield* f.fs.exists(f.path.join(f.input.worktreePath, ".git")));
});

it.effect(
  "a delayed dependency deletion lets its sibling finish its final guard and deletion",
  () =>
    Effect.gen(function* () {
      const first = yield* inspectedBatchFixture();
      const second = yield* inspectedBatchFixture();
      const delayedStarted = yield* Deferred.make<void>();
      const siblingFinished = yield* Deferred.make<void>();
      const releaseDeletion = yield* Deferred.make<void>();
      let releaseNativeDeletion = (): void => undefined;
      const nativeDeletionGate = new Promise<void>((resolve) => {
        releaseNativeDeletion = resolve;
      });
      const release = Deferred.succeed(releaseDeletion, undefined).pipe(
        Effect.andThen(Effect.sync(() => releaseNativeDeletion())),
      );
      let siblingGuarded = false;
      const rm = vi.mocked(NodeFSP.rm);
      const original = rm.getMockImplementation()!;
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          rm.mockImplementation(async (...args) => {
            if (args[0] === first.dependencyPath) {
              Deferred.doneUnsafe(delayedStarted, Effect.void);
              await nativeDeletionGate;
            }
            await original(...args);
            if (args[0] === second.dependencyPath)
              Deferred.doneUnsafe(siblingFinished, Effect.void);
          });
        }),
        () => Effect.sync(() => rm.mockImplementation(original)),
      );
      yield* Effect.gen(function* () {
        const removal = yield* first.cleanup
          .removeBatch([
            {
              inspection: first.inspection,
              canRemove: Effect.succeed(true),
              isStillEligible: Effect.succeed(true),
            },
            {
              inspection: second.inspection,
              canRemove: Effect.sync(() => {
                siblingGuarded = true;
                return true;
              }),
              isStillEligible: Effect.succeed(true),
            },
          ])
          .pipe(Effect.forkScoped);
        yield* Deferred.await(delayedStarted);
        yield* Deferred.await(siblingFinished);
        assert.isTrue(siblingGuarded);
        assert.isTrue(yield* first.fs.exists(first.dependencyPath));
        assert.isFalse(yield* second.fs.exists(second.dependencyPath));
        assert.isFalse(yield* Deferred.isDone(releaseDeletion));
        yield* release;
        assert.lengthOf(yield* Fiber.join(removal), 2);
        assert.isFalse(yield* first.fs.exists(first.dependencyPath));
      }).pipe(Effect.ensuring(release));
      yield* assertBatchWorkspacePreserved(first);
      yield* assertBatchWorkspacePreserved(second);
    }).pipe(Effect.scoped, Effect.provide(testLayer())),
);

it.effect("records a completed dependency deletion even when cancelled during removal", () =>
  Effect.gen(function* () {
    const f = yield* inspectedBatchFixture();
    const entered = yield* Deferred.make<void>();
    const release = Promise.withResolvers<void>();
    const rm = vi.mocked(NodeFSP.rm);
    const original = rm.getMockImplementation()!;
    let recorded = false;
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        rm.mockImplementation(async (...args) => {
          if (args[0] === f.dependencyPath) {
            Deferred.doneUnsafe(entered, Effect.void);
            await release.promise;
          }
          await original(...args);
        });
      }),
      () => Effect.sync(() => rm.mockImplementation(original)),
    );
    yield* Effect.gen(function* () {
      const removal = yield* f.cleanup
        .removeBatch(
          [
            {
              inspection: f.inspection,
              canRemove: Effect.succeed(true),
              isStillEligible: Effect.succeed(true),
            },
          ],
          (_inspection, decision) =>
            Effect.sync(() => {
              if (decision.outcome === "removed") recorded = true;
            }),
        )
        .pipe(Effect.forkScoped);
      yield* Deferred.await(entered);
      yield* Effect.sync(() => {
        removal.interruptUnsafe();
        release.resolve();
      });
      yield* Fiber.await(removal);
      assert.isFalse(yield* f.fs.exists(f.dependencyPath));
      assert.isTrue(recorded);
      yield* assertBatchWorkspacePreserved(f);
    }).pipe(Effect.ensuring(Effect.sync(() => release.resolve())));
  }).pipe(Effect.scoped, Effect.provide(testLayer())),
);

it.effect("one dependency removal error leaves its sibling eligible for deletion", () =>
  Effect.gen(function* () {
    const first = yield* inspectedBatchFixture();
    const second = yield* inspectedBatchFixture();
    const rm = vi.mocked(NodeFSP.rm);
    const original = rm.getMockImplementation()!;
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        rm.mockImplementation(async (...args) => {
          if (args[0] === first.dependencyPath) throw new Error("Fixture removal failure");
          return await original(...args);
        });
      }),
      () => Effect.sync(() => rm.mockImplementation(original)),
    );
    const decisions: Array<{ path: string; outcome: string; reason: string }> = [];
    const removed = yield* first.cleanup.removeBatch(
      [
        {
          inspection: first.inspection,
          canRemove: Effect.succeed(true),
          isStillEligible: Effect.succeed(true),
        },
        {
          inspection: second.inspection,
          canRemove: Effect.succeed(true),
          isStillEligible: Effect.succeed(true),
        },
      ],
      (inspection, decision) =>
        Effect.sync(() =>
          decisions.push({
            path: inspection.dependencyPath,
            outcome: decision.outcome,
            reason: decision.reason,
          }),
        ),
    );
    assert.deepStrictEqual(
      removed.map((entry) => entry.dependencyPath),
      [second.dependencyPath],
    );
    assert.isTrue(yield* first.fs.exists(first.dependencyPath));
    assert.isFalse(yield* second.fs.exists(second.dependencyPath));
    assert.sameDeepMembers(decisions, [
      {
        path: first.dependencyPath,
        outcome: "failed",
        reason: "Fixture removal failure",
      },
      {
        path: second.dependencyPath,
        outcome: "removed",
        reason: "Dependency install removed",
      },
    ]);
    yield* assertBatchWorkspacePreserved(first);
    yield* assertBatchWorkspacePreserved(second);
  }).pipe(Effect.scoped, Effect.provide(testLayer())),
);

it.effect(
  "reports an installed-file consumer as kept while removing its healthy batch sibling",
  () => {
    let paths: ReadonlyArray<string> = [];
    return Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const first = yield* inspectedBatchFixture();
      const healthy = yield* inspectedBatchFixture();
      yield* first.cleanup.observe(first.input, NOW - 20 * day);
      const target = first.path.join(first.dependencyPath, "package/index.js");
      const alias = first.path.join(first.root, "installed-consumer.js");
      yield* first.fs.symlink(target, alias);
      paths = [alias];
      const decisions: Array<{ path: string; outcome: string; reason: string }> = [];
      const removed = yield* first.cleanup.removeBatch(
        [
          {
            inspection: first.inspection,
            canRemove: Effect.succeed(true),
            isStillEligible: Effect.succeed(true),
          },
          {
            inspection: healthy.inspection,
            canRemove: Effect.succeed(true),
            isStillEligible: Effect.succeed(true),
          },
        ],
        (inspection, decision) =>
          Effect.sync(() => {
            decisions.push({ path: inspection.dependencyPath, ...decision });
          }),
      );
      assert.deepStrictEqual(
        removed.map((entry) => entry.dependencyPath),
        [healthy.dependencyPath],
      );
      assert.deepStrictEqual(decisions, [
        {
          path: first.dependencyPath,
          outcome: "kept",
          reason: "An active process owns the worktree",
        },
        { path: healthy.dependencyPath, outcome: "removed", reason: "Dependency install removed" },
      ]);
      assert.isTrue(yield* first.fs.exists(target));
      assert.isFalse(yield* healthy.fs.exists(healthy.dependencyPath));
      paths = [];
      assert.equal(
        (yield* first.cleanup.observe(first.input, NOW + day, false, false))!.lastUsedAt,
        NOW,
      );
      yield* assertBatchWorkspacePreserved(first);
      yield* assertBatchWorkspacePreserved(healthy);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        testLayer(
          Effect.succeed(["/workspace/elsewhere"]),
          undefined,
          undefined,
          false,
          undefined,
          Effect.sync(() => paths),
        ),
      ),
    );
  },
);

it.effect("reports typed eligibility failures and removes a healthy batch sibling", () =>
  Effect.gen(function* () {
    const first = yield* inspectedBatchFixture();
    const second = yield* inspectedBatchFixture();
    const healthy = yield* inspectedBatchFixture();
    const sqlFailure = (message: string) =>
      new SqlError.SqlError({
        reason: new SqlError.SqlSyntaxError({
          cause: new Error(message),
          message: "Failed to execute statement",
        }),
      });
    const decisions: Array<{ path: string; outcome: string; reason: string }> = [];
    const removed = yield* first.cleanup.removeBatch(
      [
        {
          inspection: first.inspection,
          canRemove: Effect.fail(sqlFailure("Fixture canRemove failure")),
          isStillEligible: Effect.succeed(true),
        },
        {
          inspection: second.inspection,
          canRemove: Effect.succeed(true),
          isStillEligible: Effect.fail(sqlFailure("Fixture revalidation failure")),
        },
        {
          inspection: healthy.inspection,
          canRemove: Effect.succeed(true),
          isStillEligible: Effect.succeed(true),
        },
      ],
      (inspection, decision) =>
        Effect.sync(() =>
          decisions.push({
            path: inspection.dependencyPath,
            outcome: decision.outcome,
            reason: decision.reason,
          }),
        ),
    );
    assert.deepStrictEqual(
      removed.map((entry) => entry.dependencyPath),
      [healthy.dependencyPath],
    );
    assert.isTrue(yield* first.fs.exists(first.dependencyPath));
    assert.isTrue(yield* second.fs.exists(second.dependencyPath));
    assert.isFalse(yield* healthy.fs.exists(healthy.dependencyPath));
    assert.sameDeepMembers(
      decisions.map(({ path, outcome }) => ({ path, outcome })),
      [
        { path: first.dependencyPath, outcome: "failed" },
        { path: second.dependencyPath, outcome: "failed" },
        { path: healthy.dependencyPath, outcome: "removed" },
      ],
    );
    assert.include(
      decisions.find(({ path }) => path === first.dependencyPath)!.reason,
      "Fixture canRemove failure",
    );
    assert.include(
      decisions.find(({ path }) => path === second.dependencyPath)!.reason,
      "Fixture revalidation failure",
    );
  }).pipe(Effect.scoped, Effect.provide(testLayer())),
);

const NOW = Date.parse("2026-06-10T12:00:00.000Z");
const day = 86_400_000;
const at = (daysAgo: number) => DateTime.makeUnsafe(NOW - daysAgo * day);
const projectId = ProjectId.make("cleanup-project");
const threadId = ThreadId.make("cleanup-thread");

const decodeShell = Schema.decodeUnknownSync(OrchestrationV2ThreadShell);
const decodeFullThread = Schema.decodeUnknownSync(OrchestrationV2AppThreadJson);
const encodeFullThread = Schema.encodeSync(Schema.fromJsonString(OrchestrationV2AppThreadJson));
const decodeSession = Schema.decodeUnknownSync(OrchestrationV2ProviderSessionJson);
const decodeDomainEvent = Schema.decodeUnknownSync(OrchestrationV2DomainEvent);
const encodeSession = Schema.encodeSync(Schema.fromJsonString(OrchestrationV2ProviderSessionJson));
const makeShell = (worktreePath: string) =>
  decodeShell({
    id: threadId,
    projectId,
    title: "Fixture",
    providerInstanceId: "codex",
    modelSelection: { instanceId: "codex", model: "fixture" },
    runtimeMode: "full-access",
    interactionMode: "default",
    worktreePath,
    branch: "feature",
    activeProviderThreadId: null,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    activeRunId: null,
    latestVisibleMessage: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    latestRunId: null,
    status: "idle",
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    latestUserMessageAt: null,
    createdAt: at(30),
    updatedAt: at(20),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
  });

type SweepCase =
  | "ownerless-eligible"
  | "ownerless-legacy"
  | "ownerless-reprepared"
  | "ownerless-regenerated"
  | "ownerless-off"
  | "ownerless-process"
  | "ownerless-preview"
  | "ownerless-history"
  | "ownerless-use-during-inspection"
  | "ownerless-project-off"
  | "ownerless-shared-project"
  | "ownerless-shared-project-failed-inventory"
  | "ownerless-non-git-project"
  | "eligible"
  | "archived"
  | "archived-status-only"
  | "archived-unknown-age"
  | "archived-reprepared"
  | "archived-off"
  | "archived-shared"
  | "archived-shared-active"
  | "archived-shared-off"
  | "archived-shared-unarchived"
  | "archived-shared-reopened"
  | "archived-shared-pending"
  | "archived-shared-policy-race"
  | "owned-use-recent"
  | "owned-custom-short"
  | "owned-custom-long"
  | "owned-inherited-use"
  | "owned-project-custom"
  | "whole-policy"
  | "whole-removal"
  | "whole-shared-deleted-visible-pending"
  | "whole-shared-session-live"
  | "whole-shared-session-stopped"
  | "whole-shared-session-stopped-live"
  | "whole-shared-session-detached"
  | "whole-shared-session-error-released"
  | "whole-shared-session-error-live"
  | "whole-shared-session-error-ownership-changed"
  | "disabled"
  | "recent"
  | "queued"
  | "background"
  | "delegated"
  | "shared"
  | "shared-archived"
  | "shared-deleted"
  | "terminal"
  | "preview"
  | "project-root"
  | "policy-changed"
  | "activity-changed"
  | "path-changed"
  | "ownership-changed"
  | "revision-changed"
  | "initial-revision-changed"
  | "unrelated-streaming"
  | "batch"
  | "batch-five"
  | "batch-process-started"
  | "batch-process-unknown"
  | "provider-history-batch"
  | "provider-binding-changed"
  | "provider-cwd-changed"
  | "provider-event-during-capture"
  | "session"
  | "session-stopped-live"
  | "session-error-released"
  | "session-error-live"
  | "shared-session-live"
  | "shared-session-stopped"
  | "shared-session-stopped-live"
  | "shared-session-stopped-ownership-changed"
  | "shared-session-detached"
  | "shared-session-error-released"
  | "shared-session-error-live"
  | "shared-session-error-ownership-changed"
  | "shared-session-error-ownership-during-capture"
  | "shared-session-error-with-live-sibling"
  | "shared-session-starting"
  | "shared-session-running"
  | "shared-session-waiting"
  | "deleted"
  | "deleted-recent"
  | "deleted-pending"
  | "deleted-visible-pending"
  | "deleted-shared-session-live"
  | "deleted-shared-session-stopped-live"
  | "deleted-shared-session-error-released"
  | "deleted-canonical-event"
  | "deleted-event-after-capture"
  | "deleted-out-of-order-event"
  | "deleted-unrelated-events"
  | "process"
  | "process-unknown"
  | "process-started"
  | "final-mount-unchanged"
  | "final-mount-policy-off"
  | "final-mount-queued-run"
  | "final-mount-candidate-event"
  | "final-mount-provider-ownership"
  | "final-mount-dependency-use"
  | "final-mount-late-dependency-use"
  | "worker-ready-burst"
  | "worker-terminal-burst"
  | "worker-settings-burst";

const integrationFixture = Effect.fn("test.dependencySweep")(function* (
  mode: SweepCase,
  setProcessReader: (reader: () => ReadonlyArray<string> | null) => void,
  dependencyInspections: () => number,
  workerControl: {
    readonly initialInventoryEntered: Deferred.Deferred<void>;
    readonly releaseInitialInventory: Deferred.Deferred<void>;
  },
  setMountReader: (reader: Effect.Effect<ReadonlyArray<string> | null>) => void,
  setObservationHook: (hook: (cwd: string) => void) => void,
) {
  yield* TestClock.setTime(NOW);
  const f = yield* fixture();
  const sql = yield* SqlClient.SqlClient;
  const config = yield* ServerConfig.ServerConfig;
  for (const query of [
    "CREATE TABLE orchestration_events (sequence INTEGER PRIMARY KEY, aggregate_kind TEXT, stream_id TEXT, event_type TEXT, occurred_at TEXT, application_event_version INTEGER NOT NULL DEFAULT 1, payload_json TEXT NOT NULL)",
    "CREATE INDEX idx_orchestration_events_agent_stream_sequence ON orchestration_events(stream_id, sequence) WHERE application_event_version = 2 AND aggregate_kind = 'thread'",
    "CREATE TABLE projection_projects (project_id TEXT, workspace_root TEXT)",
    "CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, project_id TEXT, payload_json TEXT, deleted_at TEXT)",
    // Migrated legacy events remain empty while canonical events receive new activity.
    "CREATE TABLE orchestration_v2_events (thread_id TEXT, occurred_at TEXT)",
    "CREATE TABLE orchestration_v2_projection_runs (thread_id TEXT, status TEXT)",
    "CREATE TABLE orchestration_v2_projection_subagents (thread_id TEXT, child_thread_id TEXT, status TEXT)",
    "CREATE TABLE orchestration_v2_projection_runtime_requests (thread_id TEXT, status TEXT)",
    "CREATE TABLE orchestration_v2_projection_provider_threads (thread_id TEXT, status TEXT, payload_json TEXT)",
    "CREATE TABLE orchestration_v2_projection_provider_sessions (provider_session_id TEXT, status TEXT, payload_json TEXT, provider_instance_id TEXT)",
    "CREATE INDEX orchestration_v2_projection_provider_sessions_instance_status_idx ON orchestration_v2_projection_provider_sessions(provider_instance_id, status)",
    "CREATE TABLE orchestration_v2_projection_provider_session_bindings (provider_session_id TEXT, thread_id TEXT)",
    "CREATE TABLE orchestration_v2_effect_outbox (thread_id TEXT, status TEXT)",
  ])
    yield* sql.unsafe(query);
  yield* DeletedThreadWorktreeIndex;
  let thread = makeShell(f.input.worktreePath);
  const ownerless = mode.startsWith("ownerless-");
  const workerLifecycle = mode.startsWith("worker-");
  const batch =
    mode === "batch" ||
    mode === "batch-five" ||
    mode === "batch-process-started" ||
    mode === "batch-process-unknown" ||
    mode === "provider-history-batch";
  const additionalThreads: Array<typeof thread> = [];
  for (let index = 0; index < (mode === "batch-five" ? 4 : batch ? 1 : 0); index++) {
    const branch = index === 0 ? "second-feature" : `feature-${index + 2}`;
    const secondPath = f.path.join(f.input.managedWorktreesRoot, branch);
    yield* f.runGit(f.repository, ["worktree", "add", "-b", branch, secondPath]);
    const secondInstall = f.path.join(secondPath, "node_modules");
    yield* f.fs.makeDirectory(f.path.join(secondInstall, "package"), { recursive: true });
    yield* f.fs.writeFileString(f.path.join(secondInstall, f.marker), "layoutVersion: 5\n");
    yield* f.fs.writeFileString(
      f.path.join(secondInstall, "package/index.js"),
      "module.exports = 1;\n",
    );
    additionalThreads.push({
      ...makeShell(secondPath),
      id: ThreadId.make(`batch-${index + 2}`),
      branch,
    });
  }
  const secondThread = additionalThreads[0] ?? null;
  const unrelatedHistory =
    mode === "batch"
      ? Array.from({ length: 40 }, (_, index) => ({
          ...thread,
          id: ThreadId.make(`unrelated-history-${index}`),
          worktreePath: null,
          archivedAt: at(15),
        }))
      : [];
  const wholeSharedDeleted = mode === "whole-shared-deleted-visible-pending";
  const sharedSession = mode.includes("shared-session");
  const wholeSession = mode.startsWith("whole-shared-session");
  const stoppedSession = mode.includes("session-stopped");
  const liveStoppedSession = mode.endsWith("-stopped-live");
  const detachedSession = mode.endsWith("-detached");
  const releasedErrorSession = mode.endsWith("-error-released");
  const liveErrorSession = mode.endsWith("-error-live");
  const managerOwnershipCase =
    mode === "whole-shared-session-error-ownership-changed" ||
    mode === "shared-session-error-ownership-changed" ||
    mode === "shared-session-stopped-ownership-changed" ||
    mode === "shared-session-error-ownership-during-capture";
  let managerOwnsSession = liveErrorSession || liveStoppedSession;
  let ownershipRevision = 0;
  const acquireManagerOwnership = () => {
    managerOwnsSession = true;
    ownershipRevision++;
  };
  const visibleDeletedThread = wholeSharedDeleted
    ? {
        ...thread,
        id: ThreadId.make("deleted-other"),
        deletedAt: at(15),
        worktreeCleanup: {
          repositoryRoot: f.repository,
          worktreePath: f.input.worktreePath,
          status: "queued" as const,
          queuedAt: DateTime.formatIso(at(15)),
          blockedByThreadId: threadId,
        },
      }
    : null;
  const archivedShared = mode.startsWith("archived-shared");
  if (mode === "archived" || mode.startsWith("archived-"))
    thread = { ...thread, archivedAt: at(15) };
  if (mode === "archived-status-only" || mode === "recent")
    thread = {
      ...thread,
      latestUserMessageAt: at(1),
      latestRunRequestedAt: at(1),
      latestRunStartedAt: at(1),
      latestRunCompletedAt: at(1),
    };
  let sharedSibling = archivedShared
    ? {
        ...thread,
        id: ThreadId.make("archived-sibling"),
        projectId:
          mode === "archived-shared-off" || mode === "archived-shared-policy-race"
            ? ProjectId.make("sibling-project")
            : thread.projectId,
        archivedAt: mode === "archived-shared-unarchived" ? null : at(15),
        status: mode === "archived-shared-active" ? ("queued" as const) : ("idle" as const),
      }
    : null;
  if (mode === "archived-shared-pending")
    yield* sql`INSERT INTO orchestration_v2_projection_runs VALUES (${sharedSibling!.id}, 'queued')`;
  if (mode === "deleted-visible-pending")
    thread = {
      ...thread,
      deletedAt: at(15),
      worktreeCleanup: {
        repositoryRoot: f.repository,
        worktreePath: f.input.worktreePath,
        status: "queued",
        queuedAt: DateTime.formatIso(at(15)),
        blockedByThreadId: ThreadId.make("blocking-thread"),
      },
    };
  let settings: ServerSettings = {
    ...DEFAULT_SERVER_SETTINGS,
    storageCleanup: {
      ...DEFAULT_SERVER_SETTINGS.storageCleanup,
      // This case preserves ignored research while reclaiming only generated installs.
      worktreeKeepWhen:
        mode === "whole-policy"
          ? "any-local-files"
          : DEFAULT_SERVER_SETTINGS.storageCleanup.worktreeKeepWhen,
      worktreeDependenciesAfterDays:
        mode === "disabled" || mode === "ownerless-off" || mode === "archived-off"
          ? null
          : mode === "owned-custom-short"
            ? 3
            : mode === "owned-custom-long" || mode === "owned-inherited-use"
              ? 14
              : 7,
      worktreeAfterDays:
        wholeSharedDeleted || wholeSession
          ? 7
          : mode === "whole-policy" || mode === "whole-removal"
            ? 1
            : null,
      worktreeOnDelete: false,
      worktreeOnMerge: false,
      worktreeUnchanged: false,
    },
  };
  if (mode === "ownerless-project-off")
    settings = {
      ...settings,
      projectSettingsOverrides: { [projectId]: { worktreeCleanup: { mode: "off" } } },
    };
  if (mode === "archived-shared-off")
    settings = {
      ...settings,
      projectSettingsOverrides: {
        [sharedSibling!.projectId]: { worktreeCleanup: { mode: "off" } },
      },
    };
  if (mode === "owned-inherited-use")
    settings = {
      ...settings,
      projectSettingsOverrides: { [projectId]: { worktreeCleanup: null } },
    };
  if (mode === "owned-project-custom")
    settings = {
      ...settings,
      projectSettingsOverrides: {
        [projectId]: {
          worktreeCleanup: {
            mode: "custom",
            rules: { ...settings.storageCleanup, worktreeDependenciesAfterDays: 14 },
          },
        },
      },
    };
  const siblingProjectRoot = f.path.join(f.root, "sibling-project");
  if (mode === "archived-shared-policy-race") {
    yield* f.fs.symlink(f.repository, siblingProjectRoot);
    setObservationHook((cwd) => {
      if (cwd === siblingProjectRoot)
        settings = {
          ...settings,
          projectSettingsOverrides: {
            [sharedSibling!.projectId]: { worktreeCleanup: { mode: "off" } },
          },
        };
    });
  }
  let mountReads = 0;
  setMountReader(
    Effect.gen(function* () {
      mountReads++;
      if (mountReads === 2) {
        if (mode === "final-mount-policy-off")
          settings = {
            ...settings,
            storageCleanup: { ...settings.storageCleanup, worktreeDependenciesAfterDays: null },
          };
        if (mode === "final-mount-queued-run")
          yield* sql`INSERT INTO orchestration_v2_projection_runs VALUES (${threadId}, 'queued')`;
        if (mode === "final-mount-candidate-event")
          yield* sql`INSERT INTO orchestration_events (aggregate_kind, stream_id, event_type, occurred_at, application_event_version, payload_json) VALUES ('thread', ${threadId}, 'turn-item.updated', ${DateTime.formatIso(at(0))}, 2, '{}')`;
        if (mode === "final-mount-provider-ownership") acquireManagerOwnership();
        if (mode === "final-mount-dependency-use") yield* f.cleanup.observe(f.input, NOW, true);
      }
      if (mountReads === 3 && mode === "final-mount-late-dependency-use")
        yield* f.cleanup.observe(f.input, NOW, true);
      return ["/"];
    }).pipe(Effect.orDie),
  );
  if (mode === "recent") thread = { ...thread, latestRunCompletedAt: at(1) };
  if (mode === "queued") thread = { ...thread, status: "queued" };
  if (mode === "background")
    thread = { ...thread, pendingBackgroundTasks: [{ taskId: "dev", kind: "command" }] };
  if (mode === "delegated")
    yield* sql`INSERT INTO orchestration_v2_projection_subagents VALUES (${threadId}, NULL, 'running')`;
  const deleted = mode.startsWith("deleted");
  if (deleted || mode === "shared-deleted" || wholeSharedDeleted) {
    const deletedThreadId =
      mode === "shared-deleted" || wholeSharedDeleted ? ThreadId.make("deleted-other") : threadId;
    const full = decodeFullThread({
      ...(visibleDeletedThread ?? thread),
      id: deletedThreadId,
      createdAt: DateTime.formatIso(at(30)),
      updatedAt: DateTime.formatIso(at(20)),
      deletedAt: DateTime.formatIso(at(mode === "deleted-recent" ? 1 : 15)),
    });
    const payload = encodeFullThread(full);
    yield* sql`INSERT INTO projection_projects VALUES (${projectId}, ${f.repository})`;
    yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES (${deletedThreadId}, ${projectId}, ${payload}, 'deleted')`;
    if (mode === "deleted-pending" || mode === "deleted-visible-pending" || wholeSharedDeleted)
      yield* sql`INSERT INTO orchestration_v2_effect_outbox VALUES (${deletedThreadId}, 'running')`;
    if (mode === "deleted-canonical-event" || mode === "deleted-out-of-order-event") {
      yield* sql`INSERT INTO orchestration_events (aggregate_kind, stream_id, event_type, occurred_at, application_event_version, payload_json) VALUES ('thread', ${threadId}, 'turn-item.updated', ${DateTime.formatIso(at(1))}, 2, '{}')`;
      if (mode === "deleted-out-of-order-event")
        yield* sql`INSERT INTO orchestration_events (aggregate_kind, stream_id, event_type, occurred_at, application_event_version, payload_json) VALUES ('thread', ${threadId}, 'turn-item.updated', ${DateTime.formatIso(at(20))}, 2, '{}')`;
    }
    if (mode === "deleted-unrelated-events") {
      yield* sql`INSERT INTO orchestration_events (aggregate_kind, stream_id, event_type, occurred_at, application_event_version, payload_json) VALUES ('thread', ${threadId}, 'turn-item.updated', ${DateTime.formatIso(at(20))}, 2, '{}')`;
      yield* sql`INSERT INTO orchestration_events (aggregate_kind, stream_id, event_type, occurred_at, application_event_version, payload_json) VALUES ('thread', 'unrelated-thread', 'turn-item.updated', ${DateTime.formatIso(at(1))}, 2, '{}')`;
      yield* sql`INSERT INTO orchestration_events (aggregate_kind, stream_id, event_type, occurred_at, application_event_version, payload_json) VALUES ('project', ${threadId}, 'project.updated', ${DateTime.formatIso(at(1))}, 2, '{}')`;
      yield* sql`INSERT INTO orchestration_events (aggregate_kind, stream_id, event_type, occurred_at, application_event_version, payload_json) VALUES ('thread', ${threadId}, 'turn-item.updated', ${DateTime.formatIso(at(1))}, 1, '{}')`;
    }
  }
  if (mode.startsWith("session") || sharedSession) {
    const sessionStatus = mode.includes("session-error")
      ? "error"
      : stoppedSession
        ? "stopped"
        : mode.endsWith("-starting")
          ? "starting"
          : mode.endsWith("-running")
            ? "running"
            : mode.endsWith("-waiting")
              ? "waiting"
              : "ready";
    const session = decodeSession({
      id: "session",
      driver: "codex",
      providerInstanceId: "codex",
      status: sessionStatus,
      cwd: sharedSession ? f.repository : f.input.worktreePath,
      model: null,
      capabilities: CodexProviderCapabilities,
      settings: {},
      createdAt: DateTime.formatIso(at(30)),
      updatedAt: DateTime.formatIso(at(20)),
      lastError: sessionStatus === "error" ? "Fixture provider error" : null,
    });
    const payload = encodeSession(session);
    yield* sql`INSERT INTO orchestration_v2_projection_provider_sessions VALUES ('session', ${sessionStatus}, ${payload}, 'codex')`;
    if (sharedSession && !detachedSession)
      yield* sql`INSERT INTO orchestration_v2_projection_provider_session_bindings VALUES ('session', ${threadId})`;
    if (mode === "shared-session-error-with-live-sibling") {
      const siblingPayload = encodeSession(
        decodeSession({
          ...session,
          id: "sibling-session",
          status: "ready",
          createdAt: DateTime.formatIso(session.createdAt),
          updatedAt: DateTime.formatIso(session.updatedAt),
          lastError: null,
        }),
      );
      yield* sql`INSERT INTO orchestration_v2_projection_provider_sessions VALUES ('sibling-session', 'ready', ${siblingPayload}, 'codex')`;
      yield* sql`INSERT INTO orchestration_v2_projection_provider_session_bindings VALUES ('sibling-session', ${threadId})`;
    }
  }
  const providerPayload = (
    id: string,
    status: OrchestrationV2ProviderSessionJson["status"],
    cwd: string,
  ) =>
    encodeSession(
      decodeSession({
        id,
        driver: "codex",
        providerInstanceId: "codex",
        status,
        cwd,
        model: null,
        capabilities: CodexProviderCapabilities,
        createdAt: DateTime.formatIso(at(30)),
        updatedAt: DateTime.formatIso(at(20)),
        lastError: status === "error" ? "Fixture provider error" : null,
      }),
    );
  if (mode === "provider-history-batch") {
    for (let index = 0; index < 40; index++) {
      const sessionId = `released-session-${index}`;
      const payload = providerPayload(sessionId, "error", f.repository);
      yield* sql`INSERT INTO orchestration_v2_projection_provider_sessions VALUES (${sessionId}, 'error', ${payload}, 'codex')`;
      for (const candidateId of [threadId, secondThread!.id])
        yield* sql`INSERT INTO orchestration_v2_projection_provider_session_bindings VALUES (${sessionId}, ${candidateId})`;
    }
  }
  if (mode === "provider-cwd-changed" || mode === "provider-event-during-capture") {
    const status = mode === "provider-cwd-changed" ? "ready" : "error";
    const payload = providerPayload("changed-session", status, f.repository);
    yield* sql`INSERT INTO orchestration_v2_projection_provider_sessions VALUES ('changed-session', ${status}, ${payload}, 'codex')`;
  }
  if (mode === "batch") {
    yield* sql`INSERT INTO projection_projects VALUES (${projectId}, ${f.repository})`;
    for (const history of unrelatedHistory.slice(0, 8)) {
      const deletedHistoryId = ThreadId.make(`${history.id}-deleted`);
      const payload = encodeFullThread(
        decodeFullThread({
          ...history,
          id: deletedHistoryId,
          createdAt: DateTime.formatIso(at(30)),
          updatedAt: DateTime.formatIso(at(20)),
          archivedAt: DateTime.formatIso(at(15)),
          deletedAt: DateTime.formatIso(at(15)),
        }),
      );
      yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES (${deletedHistoryId}, ${projectId}, ${payload}, 'deleted')`;
    }
  }
  // These existing guard cases start with a positively observed old installation.
  if (mode !== "ownerless-legacy" && mode !== "archived-unknown-age")
    for (const candidate of [thread, ...additionalThreads])
      yield* f.cleanup.observe(
        { ...f.input, worktreePath: candidate.worktreePath! },
        NOW - 30 * day,
      );
  if (mode === "ownerless-reprepared") yield* f.cleanup.observe(f.input, NOW - day, true);
  if (mode === "archived-reprepared" || mode === "owned-use-recent")
    yield* Effect.sync(() => recordDependencyUse(f.input.worktreePath, NOW - day));
  if (
    mode === "owned-custom-short" ||
    mode === "owned-custom-long" ||
    mode === "owned-inherited-use" ||
    mode === "owned-project-custom"
  )
    yield* Effect.sync(() => recordDependencyUse(f.input.worktreePath, NOW - 10 * day));
  if (mode === "ownerless-regenerated") {
    yield* f.fs.remove(f.dependencyPath, { recursive: true });
    yield* f.fs.makeDirectory(f.path.join(f.dependencyPath, "package"), { recursive: true });
    yield* f.fs.writeFileString(f.path.join(f.dependencyPath, f.marker), "layoutVersion: 5\n");
    yield* f.fs.writeFileString(
      f.path.join(f.dependencyPath, "package/index.js"),
      "module.exports = 2;\n",
    );
  }
  if (mode === "ownerless-history") {
    yield* sql`CREATE TABLE projection_threads (thread_id TEXT, worktree_path TEXT, branch TEXT, project_id TEXT)`;
    yield* sql`INSERT INTO projection_threads VALUES ('legacy-owner', ${f.input.worktreePath}, 'feature', ${projectId})`;
  }
  const project = {
    id: projectId,
    workspaceRoot: mode === "project-root" ? f.input.worktreePath : f.repository,
    title: "Fixture",
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-05-01T00:00:00.000Z",
    updatedAt: "2026-05-01T00:00:00.000Z",
  };
  const otherProjectRoot = f.path.join(f.root, "project-alias");
  if (mode === "ownerless-shared-project-failed-inventory")
    yield* f.fs.symlink(f.repository, otherProjectRoot);
  if (mode === "ownerless-non-git-project") yield* f.fs.makeDirectory(otherProjectRoot);
  let reads = 0;
  let deletedEventInserted = false;
  const sessionLookups = new Map<string, number>();
  let providerEventInserted = false;
  const targetedReads: ThreadId[] = [];
  let processReads = 0;
  let processStartedDuringInspection = false;
  setProcessReader(() => {
    processReads++;
    if (mode === "ownerless-process") return [f.input.worktreePath];
    if (mode === "ownerless-use-during-inspection" && dependencyInspections() > 0)
      return [f.path.join(f.dependencyPath, "package")];
    if (mode === "process-unknown" || (mode === "batch-process-unknown" && processReads > 1))
      return null;
    if (mode === "batch-process-started" && dependencyInspections() > 0) {
      processStartedDuringInspection = true;
      return [f.path.join(f.dependencyPath, "package")];
    }
    return mode === "process" || (mode === "process-started" && processReads > 1)
      ? [f.path.join(f.dependencyPath, "package")]
      : [];
  });
  const terminals: TerminalSummary[] =
    mode === "terminal"
      ? [
          {
            threadId,
            terminalId: "terminal",
            cwd: f.input.worktreePath,
            worktreePath: f.input.worktreePath,
            status: "running",
            pid: 123,
            exitCode: null,
            exitSignal: null,
            hasRunningSubprocess: false,
            label: "fixture",
            updatedAt: "2026-06-01T00:00:00.000Z",
          },
        ]
      : [];
  const publishBurst = yield* Deferred.make<void>();
  const eventsConsumed = yield* Deferred.make<void>();
  const settingsConsumed = yield* Deferred.make<void>();
  const burstEvents = workerLifecycle
    ? Array.from({ length: 12 }, (_, index) =>
        decodeDomainEvent({
          id: `burst-event-${index}`,
          threadId: "unrelated-thread",
          occurredAt: at(0),
          type: "provider-session.updated",
          payload: decodeSession(
            JSON.parse(
              providerPayload(
                "burst-session",
                mode === "worker-ready-burst"
                  ? index % 2 === 0
                    ? "ready"
                    : "running"
                  : index % 2 === 0
                    ? "stopped"
                    : "error",
                f.repository,
              ),
            ),
          ),
        }),
      )
    : [];
  if (mode === "worker-settings-burst")
    burstEvents.push(
      decodeDomainEvent({
        id: "deleted-event",
        threadId: "unrelated-thread",
        occurredAt: at(0),
        type: "thread.deleted",
        payload: decodeFullThread({
          ...thread,
          id: "unrelated-thread",
          worktreePath: null,
          createdAt: DateTime.formatIso(at(30)),
          updatedAt: DateTime.formatIso(at(20)),
          deletedAt: DateTime.formatIso(at(0)),
        }),
      }),
    );
  const events = workerLifecycle
    ? Stream.fromEffect(Deferred.await(publishBurst)).pipe(
        Stream.flatMap(() => Stream.fromIterable(burstEvents)),
        Stream.concat(
          Stream.fromEffect(Deferred.succeed(eventsConsumed, undefined)).pipe(Stream.drain),
        ),
      )
    : Stream.empty;
  const changes =
    mode === "worker-settings-burst"
      ? Stream.fromEffect(Deferred.await(publishBurst)).pipe(
          Stream.flatMap(() =>
            Stream.fromIterable(
              [8, 9, 30].map((days) => ({
                ...settings,
                storageCleanup: { ...settings.storageCleanup, worktreeDependenciesAfterDays: days },
              })),
            ),
          ),
          Stream.tap((next) =>
            Effect.sync(() => {
              settings = next;
            }),
          ),
          Stream.concat(
            Stream.fromEffect(Deferred.succeed(settingsConsumed, undefined)).pipe(Stream.drain),
          ),
        )
      : Stream.empty;
  let projects =
    mode === "ownerless-shared-project" ||
    mode === "ownerless-shared-project-failed-inventory" ||
    mode === "ownerless-non-git-project"
      ? [
          project,
          {
            ...project,
            id: ProjectId.make("other-project"),
            workspaceRoot: mode === "ownerless-shared-project" ? f.repository : otherProjectRoot,
          },
        ]
      : mode === "archived-shared-off" || mode === "archived-shared-policy-race"
        ? [
            project,
            {
              ...project,
              id: sharedSibling!.projectId,
              workspaceRoot:
                mode === "archived-shared-policy-race" ? siblingProjectRoot : f.repository,
            },
          ]
        : [project];
  let projectRows = projects.map(({ id, ...entry }) => ({
    ...entry,
    projectId: id,
    hasCustomTitle: false,
    trackedFolders: [],
    pinnedAt: null,
    archivedAt: null,
    defaultThreadEnvMode: null,
    autoPull: false,
    faviconPath: null,
    projectIcon: null,
    deletedAt: null,
  }));
  const dependencies = Layer.mergeAll(
    Layer.mock(WorktreeCleanup.WorktreeCleanupService)({
      historicalWorktreeOwners: Effect.succeed(
        mode === "ownerless-history"
          ? [
              {
                threadId: "legacy-owner",
                worktreePath: f.input.worktreePath,
                branch: "feature",
                projectId,
              },
            ]
          : [],
      ),
    }),
    Layer.succeed(ServerConfig.ServerConfig, {
      ...config,
      worktreesDir: f.input.managedWorktreesRoot,
    }),
    Layer.mock(TaskFolders.TaskFolders)({ find: () => Effect.succeed(null) }),
    Layer.mock(ProjectStore.ProjectStoreV2)({
      listShells: () => Effect.succeed(projects),
      list: (options) =>
        Effect.succeed(
          projectRows.filter(
            (entry) =>
              options?.projectIds === undefined || options.projectIds.includes(entry.projectId),
          ),
        ),
    }),
    Layer.mock(ProjectionStore.ProjectionStoreV2)({
      getThreadWorktreePaths: () =>
        Effect.sync(() =>
          [thread, ...additionalThreads, ...(sharedSibling === null ? [] : [sharedSibling])]
            .filter((candidate) => candidate.archivedAt === null && candidate.deletedAt === null)
            .flatMap((candidate) =>
              candidate.worktreePath === null
                ? []
                : [{ threadId: candidate.id, worktreePath: candidate.worktreePath }],
            ),
        ),
      getShellSnapshot: (options) =>
        Effect.gen(function* () {
          reads++;
          const snapshotThread = thread;
          if (reads === 1 && mode === "initial-revision-changed") {
            thread = { ...thread, projectId: ProjectId.make("changed-project") };
            const payload = encodeFullThread(
              decodeFullThread({
                ...thread,
                createdAt: DateTime.formatIso(thread.createdAt),
                updatedAt: DateTime.formatIso(thread.updatedAt),
              }),
            );
            yield* sql`INSERT INTO orchestration_events (sequence, aggregate_kind, stream_id, event_type, application_event_version, payload_json) VALUES (1, 'thread', ${threadId}, 'thread.metadata-updated', 2, ${payload})`;
          }
          const threads =
            ownerless ||
            options?.location === "archive" ||
            (deleted && mode !== "deleted-visible-pending") ||
            mode === "archived"
              ? []
              : secondThread !== null
                ? [thread, ...additionalThreads]
                : visibleDeletedThread !== null
                  ? [thread, visibleDeletedThread]
                  : mode === "shared"
                    ? [thread, { ...thread, id: ThreadId.make("other") }]
                    : [snapshotThread];
          return {
            schemaVersion: 1 as const,
            snapshotSequence: 0,
            projects: [project],
            threads: archivedShared
              ? sharedSibling!.archivedAt === null
                ? [sharedSibling!]
                : []
              : mode.startsWith("archived-")
                ? []
                : threads,
            archivedThreads: archivedShared
              ? [thread, ...(sharedSibling!.archivedAt !== null ? [sharedSibling!] : [])]
              : mode.startsWith("archived-")
                ? [thread]
                : mode === "batch"
                  ? unrelatedHistory
                  : mode === "archived"
                    ? [thread]
                    : mode === "shared-archived"
                      ? [{ ...thread, id: ThreadId.make("archived-other"), archivedAt: at(15) }]
                      : [],
          };
        }).pipe(Effect.orDie),
      getThreadShell: (requestedId) =>
        Effect.gen(function* () {
          targetedReads.push(requestedId);
          if (targetedReads.length === 1 && mode === "deleted-event-after-capture") {
            yield* sql`INSERT INTO orchestration_events (aggregate_kind, stream_id, event_type, occurred_at, application_event_version, payload_json) VALUES ('thread', ${threadId}, 'turn-item.updated', ${DateTime.formatIso(at(1))}, 2, '{}')`;
            deletedEventInserted = true;
          }
          if (
            targetedReads.length === 1 &&
            (mode === "whole-shared-session-error-ownership-changed" ||
              mode === "shared-session-error-ownership-changed" ||
              mode === "shared-session-stopped-ownership-changed")
          )
            acquireManagerOwnership();
          if (targetedReads.length > 2 && mode === "policy-changed")
            settings = {
              ...settings,
              storageCleanup: { ...settings.storageCleanup, worktreeDependenciesAfterDays: null },
            };
          if (targetedReads.length > 2 && mode === "activity-changed")
            thread = { ...thread, latestRunCompletedAt: at(0) };
          if (targetedReads.length > 1 && mode === "path-changed")
            thread = {
              ...thread,
              worktreePath: f.path.join(f.input.managedWorktreesRoot, "moved"),
            };
          if (targetedReads.length > 1 && mode === "ownership-changed")
            thread = { ...thread, projectId: ProjectId.make("changed-project") };
          if (targetedReads.length === 1 && mode === "revision-changed") {
            const addedProject = { ...project, id: ProjectId.make("new-project") };
            projects = [...projects, addedProject];
            projectRows = [...projectRows, { ...projectRows[0]!, projectId: addedProject.id }];
            yield* sql`INSERT INTO projection_projects VALUES (${addedProject.id}, ${f.repository})`;
            yield* sql`INSERT INTO orchestration_events (sequence, aggregate_kind, stream_id, event_type, application_event_version, payload_json) VALUES (1, 'project', ${addedProject.id}, 'project.updated', 2, ${JSON.stringify(addedProject)})`;
          }
          if (targetedReads.length === 1 && mode === "unrelated-streaming")
            yield* sql`INSERT INTO orchestration_events (sequence, aggregate_kind, stream_id, event_type, application_event_version, payload_json) VALUES (1, 'thread', 'unrelated-stream-thread', 'turn-item.updated', 2, '{}')`;
          if (targetedReads.length === 1 && mode === "provider-binding-changed") {
            const payload = providerPayload("changed-session", "error", f.repository);
            yield* sql.withTransaction(
              Effect.gen(function* () {
                yield* sql`INSERT INTO orchestration_v2_projection_provider_sessions VALUES ('changed-session', 'error', ${payload}, 'codex')`;
                yield* sql`INSERT INTO orchestration_v2_projection_provider_session_bindings VALUES ('changed-session', ${threadId})`;
                yield* sql`INSERT INTO orchestration_events (sequence, aggregate_kind, stream_id, event_type, application_event_version, payload_json) VALUES (1, 'thread', ${threadId}, 'provider-session.attached', 2, '{}')`;
              }),
            );
            providerEventInserted = true;
          }
          if (targetedReads.length === 1 && mode === "provider-cwd-changed") {
            const payload = providerPayload("changed-session", "ready", f.input.worktreePath);
            yield* sql.withTransaction(
              Effect.gen(function* () {
                yield* sql`UPDATE orchestration_v2_projection_provider_sessions SET payload_json = ${payload} WHERE provider_session_id = 'changed-session'`;
                yield* sql`INSERT INTO orchestration_events (sequence, aggregate_kind, stream_id, event_type, application_event_version, payload_json) VALUES (1, 'thread', ${threadId}, 'provider-session.updated', 2, '{}')`;
              }),
            );
            providerEventInserted = true;
          }
          if (requestedId === sharedSibling?.id) {
            if (mode === "archived-shared-reopened")
              sharedSibling = { ...sharedSibling, archivedAt: null };
            return sharedSibling;
          }
          const additionalThread = additionalThreads.find(
            (candidate) => candidate.id === requestedId,
          );
          if (additionalThread !== undefined) return additionalThread;
          if (requestedId === visibleDeletedThread?.id) return visibleDeletedThread;
          if (requestedId !== thread.id || (deleted && mode !== "deleted-visible-pending"))
            return null;
          return thread;
        }).pipe(Effect.orDie),
    }),
    Layer.mock(Orchestrator.OrchestratorV2)({ streamReactorEvents: () => events }),
    Layer.mock(ThreadManagement.ThreadManagementService)({
      getShellSnapshot: (options) =>
        Effect.sync(() => {
          const candidates = ownerless
            ? []
            : [thread, ...additionalThreads, ...(sharedSibling === null ? [] : [sharedSibling])]
                .filter((candidate) => candidate.deletedAt === null)
                .filter((candidate) => options?.threadIds?.includes(candidate.id) ?? true);
          return {
            schemaVersion: 1 as const,
            snapshotSequence: 0,
            projects,
            threads: candidates.filter((candidate) => candidate.archivedAt === null),
            archivedThreads: candidates.filter((candidate) => candidate.archivedAt !== null),
          };
        }),
      dispatch: (command) =>
        Effect.sync(() => {
          if (command.type === "thread.metadata.update" && command.branch !== undefined) {
            const branch = command.branch;
            const updateBranch = <T extends OrchestrationV2ThreadShell>(candidate: T) =>
              candidate.id === command.threadId &&
              candidate.branch === command.expectedBranch &&
              candidate.worktreePath === command.expectedWorktreePath
                ? { ...candidate, branch }
                : candidate;
            thread = updateBranch(thread);
            if (sharedSibling !== null) sharedSibling = updateBranch(sharedSibling);
            additionalThreads.forEach((candidate, index) => {
              additionalThreads[index] = updateBranch(candidate);
            });
          }
          return { sequence: 0, storedEvents: [] };
        }),
    }),
    Layer.mock(GitWorkflowService.GitWorkflowService)({
      currentBranch: (cwd) =>
        f
          .runGit(cwd, ["branch", "--show-current"])
          .pipe(Effect.map((result) => result.stdout.trim() || null)),
    }),
    Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
      ownershipRevision: Effect.sync(() => ownershipRevision),
      workspaceOwnership: Effect.sync(() =>
        managerOwnsSession
          ? [
              {
                cwd: f.input.worktreePath,
                threadIds: [threadId],
              },
            ]
          : [],
      ),
      isLive: (sessionId) =>
        Effect.gen(function* () {
          sessionLookups.set(sessionId, (sessionLookups.get(sessionId) ?? 0) + 1);
          const live =
            managerOwnsSession ||
            mode === "provider-binding-changed" ||
            mode === "provider-cwd-changed" ||
            sessionId === "sibling-session" ||
            (sessionId === "session" && !mode.includes("session-error") && !stoppedSession);
          if (
            mode === "shared-session-error-ownership-during-capture" &&
            sessionLookups.get(sessionId) === 1
          )
            acquireManagerOwnership();
          if (mode === "provider-event-during-capture" && sessionLookups.get(sessionId) === 1) {
            const payload = providerPayload(sessionId, "ready", f.input.worktreePath);
            yield* sql.withTransaction(
              Effect.gen(function* () {
                yield* sql`UPDATE orchestration_v2_projection_provider_sessions SET status = 'ready', payload_json = ${payload} WHERE provider_session_id = ${sessionId}`;
                yield* sql`INSERT INTO orchestration_events (sequence, aggregate_kind, stream_id, event_type, application_event_version, payload_json) VALUES (1, 'thread', ${threadId}, 'provider-session.updated', 2, '{}')`;
              }),
            );
            providerEventInserted = true;
          }
          return live;
        }).pipe(Effect.orDie),
    }),
    Layer.mock(Settings.ServerSettingsService)({
      getSettings: Effect.sync(() => settings),
      subscribeChanges: Effect.succeed(changes),
    }),
    Layer.mock(GitManager.GitManager)({ invalidateStatus: () => Effect.void }),
    Layer.mock(TerminalManager.TerminalManager)({
      listMetadata: Effect.succeed(terminals),
    }),
    Layer.mock(PreviewHosting.PreviewHosting)({
      protectedWorkspacePaths: () =>
        Effect.succeed(
          mode === "preview" || mode === "ownerless-preview" ? [f.input.worktreePath] : [],
        ),
    }),
  );
  const cleanupContext = yield* Layer.build(StorageCleanup.layer).pipe(
    Effect.provide(
      Layer.mergeAll(
        SuspensionTestkit.layer,
        dependencies,
        PendingSettleScripts.layer,
        ThreadCommandExecutor.layer,
      ),
    ),
    Effect.provideService(
      ServerActivation.ServerActivation,
      workerLifecycle ? Effect.void : Effect.never,
    ),
    // Worker lifecycle cases exercise bursts during the first automatic sweep.
    Effect.provideService(StorageCleanup.FirstAutomaticSweepDelay, Duration.zero),
  );
  const worker = Context.get(cleanupContext, StorageCleanup.StorageCleanup);
  // Clean worktrees exercise removal or shared-owner protection without research guards.
  const preserveResearch = mode !== "whole-removal" && !wholeSharedDeleted && !wholeSession;
  if (preserveResearch) {
    yield* f.fs.makeDirectory(f.path.join(f.input.worktreePath, "research"));
    yield* f.fs.writeFileString(
      f.path.join(f.input.worktreePath, "research", "notes.md"),
      "private research",
    );
  }
  const cleanSource =
    mode === "whole-policy" || mode === "whole-removal" || wholeSharedDeleted || wholeSession;
  const source = cleanSource ? "export const value = 1;\n" : "unfinished source";
  if (!cleanSource)
    yield* f.fs.writeFileString(f.path.join(f.input.worktreePath, "source.ts"), source);
  if (batch || workerLifecycle || (stoppedSession && !wholeSession))
    for (const candidate of [thread, ...additionalThreads]) {
      yield* f.fs.makeDirectory(f.path.join(candidate.worktreePath!, "tmp"));
      yield* f.fs.writeFileString(
        f.path.join(candidate.worktreePath!, "tmp/notes.md"),
        "private notes",
      );
    }
  if (workerLifecycle) {
    yield* Effect.gen(function* () {
      yield* Deferred.await(workerControl.initialInventoryEntered);
      yield* Deferred.succeed(publishBurst, undefined);
      yield* Deferred.await(eventsConsumed);
      if (mode === "worker-settings-burst") yield* Deferred.await(settingsConsumed);
      yield* Deferred.succeed(workerControl.releaseInitialInventory, undefined);
      yield* worker.drain;
    }).pipe(Effect.ensuring(Deferred.succeed(workerControl.releaseInitialInventory, undefined)));
    // Each sweep inventories dependency and build owners, then refreshes ownership for the audit.
    assert.equal(reads, mode === "worker-settings-burst" ? 6 : 3);
    assert.equal(processReads, mode === "worker-settings-burst" ? 4 : 3);
    assert.equal(
      yield* f.fs.readFileString(f.path.join(f.input.worktreePath, "tmp/notes.md")),
      "private notes",
    );
    if (mode === "worker-settings-burst")
      assert.equal(settings.storageCleanup.worktreeDependenciesAfterDays, 30);
  } else yield* worker.runNow;
  if (ownerless) {
    const report = yield* worker.latestReport;
    const removed = mode === "ownerless-eligible" || mode === "ownerless-non-git-project";
    assert.equal(yield* f.fs.exists(f.dependencyPath), !removed);
    assert.equal(
      yield* f.fs.readFileString(f.path.join(f.input.worktreePath, "source.ts")),
      source,
    );
    assert.equal(
      yield* f.fs.readFileString(f.path.join(f.input.worktreePath, "research/notes.md")),
      "private research",
    );
    if (removed) {
      assert.isAtLeast(report!.bytesFreed, 0);
      assert.isTrue(
        report!.entries.some((entry) => entry.outcome === "removed" && entry.threadId === null),
      );
    }
    if (mode === "ownerless-legacy") {
      assert.isTrue(
        report!.entries.some((entry) => entry.reason.includes("full inactivity period")),
      );
      yield* TestClock.setTime(NOW + 8 * day);
      yield* worker.runNow;
      assert.isFalse(yield* f.fs.exists(f.dependencyPath));
    }
    if (mode === "ownerless-use-during-inspection") {
      assert.equal(report!.bytesFreed, 0);
      setProcessReader(() => []);
      yield* TestClock.setTime(NOW + day);
      yield* worker.runNow;
      assert.isTrue(yield* f.fs.exists(f.dependencyPath));
      yield* TestClock.setTime(NOW + 8 * day);
      yield* worker.runNow;
      assert.isFalse(yield* f.fs.exists(f.dependencyPath));
    }
    if (mode === "ownerless-process") {
      setProcessReader(() => []);
      yield* TestClock.setTime(NOW + day);
      yield* worker.runNow;
      assert.isFalse(yield* f.fs.exists(f.dependencyPath));
    }
    if (mode === "ownerless-reprepared") {
      yield* TestClock.setTime(NOW + 8 * day);
      yield* worker.runNow;
      assert.isFalse(yield* f.fs.exists(f.dependencyPath));
    }
    return;
  }
  if (
    mode === "whole-removal" ||
    (wholeSession &&
      ((stoppedSession && !liveStoppedSession) || detachedSession || releasedErrorSession))
  ) {
    assert.isFalse(yield* f.fs.exists(f.input.worktreePath));
    // The lifecycle removes dependencies before attempting the source checkout.
    // One recognition plus one removal revalidation each make four Git checks.
    assert.equal(dependencyInspections(), 8);
    return;
  }
  const expectedRemoval =
    mode === "eligible" ||
    mode === "final-mount-unchanged" ||
    mode === "archived" ||
    mode === "archived-status-only" ||
    mode === "archived-unknown-age" ||
    mode === "archived-reprepared" ||
    mode === "archived-shared" ||
    mode === "recent" ||
    mode === "owned-custom-short" ||
    mode === "deleted" ||
    mode === "deleted-recent" ||
    mode === "deleted-canonical-event" ||
    mode === "deleted-out-of-order-event" ||
    mode === "deleted-unrelated-events" ||
    mode === "whole-policy" ||
    releasedErrorSession ||
    mode === "shared-session-stopped" ||
    mode === "shared-session-detached" ||
    mode === "unrelated-streaming" ||
    mode === "worker-ready-burst" ||
    mode === "worker-terminal-burst" ||
    (batch && mode !== "batch-process-started" && mode !== "batch-process-unknown");
  if (batch) {
    assert.equal(reads, 3);
    assert.equal(processReads, mode === "batch-five" ? 4 : 3);
    assert.include(targetedReads, threadId);
    for (const candidate of additionalThreads) {
      assert.include(targetedReads, candidate.id);
      assert.equal(
        yield* f.fs.exists(f.path.join(candidate.worktreePath!, "node_modules")),
        mode === "batch-process-unknown",
      );
      assert.equal(
        yield* f.fs.readFileString(f.path.join(candidate.worktreePath!, "source.ts")),
        "export const value = 1;\n",
      );
      assert.isTrue(yield* f.fs.exists(f.path.join(candidate.worktreePath!, ".git")));
    }
    for (const candidate of [thread, ...additionalThreads])
      assert.equal(
        yield* f.fs.readFileString(f.path.join(candidate.worktreePath!, "tmp/notes.md")),
        "private notes",
      );
    if (mode === "batch-process-started") assert.isTrue(processStartedDuringInspection);
  }
  if (mode === "provider-history-batch") {
    assert.equal(sessionLookups.size, 40);
    // Dependency and build cleanup each cache shared historical-session reads.
    for (const count of sessionLookups.values()) assert.equal(count, 2);
  }
  if (managerOwnershipCase) {
    assert.equal(ownershipRevision, 1);
    assert.isTrue(managerOwnsSession);
    assert.isFalse(providerEventInserted);
    assert.deepStrictEqual(yield* sql`SELECT sequence FROM orchestration_events`, []);
  }
  if (
    mode === "provider-binding-changed" ||
    mode === "provider-cwd-changed" ||
    mode === "provider-event-during-capture"
  )
    assert.isTrue(providerEventInserted);
  if (mode === "initial-revision-changed") {
    assert.equal(targetedReads.length, 0);
    assert.equal(dependencyInspections(), 0);
  }
  if (mode === "revision-changed") {
    assert.equal(reads, 3);
    const report = yield* worker.latestReport;
    assert.isTrue(
      report!.entries.some(
        (entry) => entry.worktreeResource === "dependencies" && entry.outcome === "kept",
      ),
    );
    assert.equal(report!.counts.failed, 0);
    assert.deepStrictEqual(
      yield* sql`SELECT project_id FROM projection_projects WHERE project_id = 'new-project'`,
      [{ project_id: "new-project" }],
    );
  }
  if (mode === "deleted-event-after-capture") assert.isTrue(deletedEventInserted);
  if (mode.startsWith("final-mount-")) {
    // The mutation occurs after both complete eligibility checks. Only the
    // unchanged candidate reaches the additional post-callback consumer proof.
    assert.equal(
      mountReads,
      mode === "final-mount-unchanged" ? 5 : mode === "final-mount-late-dependency-use" ? 4 : 2,
    );
    // Preparation and canRemove each read the owner once after Git. Any
    // callback that reaches isStillEligible still rechecks the owner.
    assert.equal(
      targetedReads.length,
      mode === "final-mount-unchanged"
        ? 4
        : mode === "final-mount-queued-run" ||
            mode === "final-mount-candidate-event" ||
            mode === "final-mount-late-dependency-use"
          ? 3
          : 2,
    );
    assert.equal(processReads, 3);
    assert.equal(reads, 3);
    if (mode === "final-mount-policy-off")
      assert.isNull(settings.storageCleanup.worktreeDependenciesAfterDays);
    if (mode === "final-mount-queued-run")
      assert.deepStrictEqual(
        yield* sql`SELECT thread_id, status FROM orchestration_v2_projection_runs`,
        [{ thread_id: threadId, status: "queued" }],
      );
    if (mode === "final-mount-candidate-event")
      assert.deepStrictEqual(yield* sql`SELECT stream_id, event_type FROM orchestration_events`, [
        { stream_id: threadId, event_type: "turn-item.updated" },
      ]);
    else assert.deepStrictEqual(yield* sql`SELECT sequence FROM orchestration_events`, []);
    if (mode === "final-mount-provider-ownership") {
      assert.equal(ownershipRevision, 1);
      assert.isTrue(managerOwnsSession);
    }
  }
  assert.isTrue(yield* f.fs.exists(f.input.worktreePath));
  assert.equal(yield* f.fs.exists(f.dependencyPath), !expectedRemoval);
  if (stoppedSession && !wholeSession)
    assert.equal(
      yield* f.fs.readFileString(f.path.join(f.input.worktreePath, "tmp/notes.md")),
      "private notes",
    );
  if (preserveResearch)
    assert.equal(
      yield* f.fs.readFileString(f.path.join(f.input.worktreePath, "research", "notes.md")),
      "private research",
    );
  assert.equal(yield* f.fs.readFileString(f.path.join(f.input.worktreePath, "source.ts")), source);
  assert.isTrue(yield* f.fs.exists(f.path.join(f.input.worktreePath, ".git")));
});

it.effect.each([
  "ownerless-eligible",
  "ownerless-legacy",
  "ownerless-reprepared",
  "ownerless-regenerated",
  "ownerless-off",
  "ownerless-process",
  "ownerless-preview",
  "ownerless-history",
  "ownerless-use-during-inspection",
  "ownerless-project-off",
  "ownerless-shared-project",
  "ownerless-shared-project-failed-inventory",
  "ownerless-non-git-project",
  "eligible",
  "archived",
  "archived-status-only",
  "archived-unknown-age",
  "archived-reprepared",
  "archived-off",
  "archived-shared",
  "archived-shared-active",
  "archived-shared-off",
  "archived-shared-unarchived",
  "archived-shared-reopened",
  "archived-shared-pending",
  "archived-shared-policy-race",
  "owned-use-recent",
  "owned-custom-short",
  "owned-custom-long",
  "owned-inherited-use",
  "owned-project-custom",
  "whole-policy",
  "whole-removal",
  "whole-shared-deleted-visible-pending",
  "whole-shared-session-live",
  "whole-shared-session-stopped",
  "whole-shared-session-stopped-live",
  "whole-shared-session-detached",
  "whole-shared-session-error-released",
  "whole-shared-session-error-live",
  "whole-shared-session-error-ownership-changed",
  "disabled",
  "recent",
  "queued",
  "background",
  "delegated",
  "shared",
  "shared-archived",
  "shared-deleted",
  "terminal",
  "preview",
  "project-root",
  "policy-changed",
  "activity-changed",
  "path-changed",
  "ownership-changed",
  "revision-changed",
  "initial-revision-changed",
  "unrelated-streaming",
  "batch",
  "batch-five",
  "batch-process-started",
  "batch-process-unknown",
  "provider-history-batch",
  "provider-binding-changed",
  "provider-cwd-changed",
  "provider-event-during-capture",
  "session",
  "session-stopped-live",
  "session-error-released",
  "session-error-live",
  "shared-session-live",
  "shared-session-stopped",
  "shared-session-stopped-live",
  "shared-session-stopped-ownership-changed",
  "shared-session-detached",
  "shared-session-error-released",
  "shared-session-error-live",
  "shared-session-error-ownership-changed",
  "shared-session-error-ownership-during-capture",
  "shared-session-error-with-live-sibling",
  "shared-session-starting",
  "shared-session-running",
  "shared-session-waiting",
  "deleted",
  "deleted-recent",
  "deleted-pending",
  "deleted-visible-pending",
  "deleted-shared-session-live",
  "deleted-shared-session-stopped-live",
  "deleted-shared-session-error-released",
  "deleted-canonical-event",
  "deleted-event-after-capture",
  "deleted-out-of-order-event",
  "deleted-unrelated-events",
  "process",
  "process-unknown",
  "process-started",
  "final-mount-unchanged",
  "final-mount-policy-off",
  "final-mount-queued-run",
  "final-mount-candidate-event",
  "final-mount-provider-ownership",
  "final-mount-dependency-use",
  "final-mount-late-dependency-use",
  "worker-ready-burst",
  "worker-terminal-burst",
  "worker-settings-burst",
] as const)("sweep respects %s retention and protection rules", (mode) => {
  return Effect.gen(function* () {
    let readProcesses: () => ReadonlyArray<string> | null = () => [];
    let dependencyInspections = 0;
    let processEffectReads = 0;
    let readMounts: Effect.Effect<ReadonlyArray<string> | null> = Effect.succeed(["/"]);
    let observationHook: (cwd: string) => void = () => undefined;
    const initialInventoryEntered = yield* Deferred.make<void>();
    const releaseInitialInventory = yield* Deferred.make<void>();
    const processes = Effect.gen(function* () {
      processEffectReads++;
      if (mode.startsWith("worker-") && processEffectReads === 1) {
        yield* Deferred.succeed(initialInventoryEntered, undefined);
        yield* Deferred.await(releaseInitialInventory);
      }
      return readProcesses();
    });
    return yield* integrationFixture(
      mode,
      (reader) => {
        readProcesses = reader;
      },
      () => dependencyInspections,
      { initialInventoryEntered, releaseInitialInventory },
      (reader) => {
        readMounts = reader;
      },
      (hook) => {
        observationHook = hook;
      },
    ).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.merge(
          testLayer(
            processes,
            () => dependencyInspections++,
            Effect.suspend(() => readMounts),
            mode === "ownerless-shared-project-failed-inventory",
            (cwd) => observationHook(cwd),
          ),
          NodeSqliteClient.layer({ filename: ":memory:" }).pipe(Layer.provide(NodeServices.layer)),
        ),
      ),
    );
  });
});

it.effect(
  "supplied dependency observations renew actual use without evaluating default inventory",
  () => {
    let defaultReads = 0;
    return Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.cleanup.observe(f.input, NOW - 20 * day, false, true, Effect.succeed([]));
      let suppliedReads = 0;
      const supplied = Effect.sync(() => {
        suppliedReads++;
        return [f.path.join(f.dependencyPath, "package/index.js")];
      });
      assert.deepEqual(yield* f.cleanup.observe(f.input, NOW, false, true, supplied), {
        lastUsedAt: NOW,
        renewed: true,
      });
      assert.equal(suppliedReads, 1);
      assert.equal(defaultReads, 0);
      assert.isNull(
        yield* f.cleanup.observe(f.input, NOW + day, false, true, Effect.succeed(null)),
      );
      assert.equal((yield* f.cleanup.observe(f.input, NOW + day, false, false))!.lastUsedAt, NOW);
      assert.equal(defaultReads, 0);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        testLayer(
          undefined,
          undefined,
          undefined,
          false,
          undefined,
          Effect.sync(() => {
            defaultReads++;
            return null;
          }),
        ),
      ),
    );
  },
);

it.effect(
  "dependency observations skip inventory for read-only, invalid and missing installs",
  () => {
    let reads = 0;
    return Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.cleanup.observe(f.input, NOW - 20 * day);
      assert.equal(reads, 1);
      assert.equal(
        (yield* f.cleanup.observe(f.input, NOW, false, false))!.lastUsedAt,
        NOW - 20 * day,
      );
      const supplied = Effect.sync(() => {
        reads++;
        return [] as readonly string[];
      });
      yield* f.cleanup.observe(f.input, NOW, false, false, supplied);
      assert.equal(reads, 1);
      yield* f.fs.remove(f.path.join(f.dependencyPath, f.marker));
      assert.isNull(yield* f.cleanup.observe(f.input, NOW));
      assert.isNull(yield* f.cleanup.observe(f.input, NOW, false, true, supplied));
      yield* f.fs.remove(f.dependencyPath, { recursive: true });
      assert.isNull(yield* f.cleanup.observe(f.input, NOW));
      assert.equal(reads, 1);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        testLayer(
          undefined,
          undefined,
          undefined,
          false,
          undefined,
          Effect.sync(() => {
            reads++;
            return [];
          }),
        ),
      ),
    );
  },
);

it.effect(
  "cached empty dependency observation never authorizes removal after a new installed-file consumer",
  () => {
    let paths: readonly string[] = [];
    let freshReads = 0;
    return Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const f = yield* fixture();
      const observationTargets = WorktreeConsumers.createTargetObservation();
      let observationReads = 0;
      const cachedPaths = yield* Effect.cached(
        Effect.sync(() => {
          observationReads++;
          return [] as readonly string[];
        }),
      );
      yield* f.cleanup.observe(
        f.input,
        NOW - 20 * day,
        false,
        true,
        cachedPaths,
        observationTargets,
      );
      paths = [f.path.join(f.dependencyPath, "package/index.js")];
      assert.equal(
        (yield* f.cleanup.observe(f.input, NOW, false, true, cachedPaths, observationTargets))!
          .lastUsedAt,
        NOW - 20 * day,
      );
      assert.equal(observationReads, 1);
      assert.equal(freshReads, 0);
      const inspection = yield* f.cleanup.inspect(f.input);
      assert.isNotNull(inspection);
      assert.isNull(yield* f.cleanup.remove(inspection!, Effect.succeed(true)));
      assert.isAbove(freshReads, 0);
      assert.equal(observationReads, 1);
      assert.isTrue(yield* f.fs.exists(f.dependencyPath));
      paths = [];
      assert.equal((yield* f.cleanup.observe(f.input, NOW + day, false, false))!.lastUsedAt, NOW);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        testLayer(
          undefined,
          undefined,
          undefined,
          false,
          undefined,
          Effect.sync(() => {
            freshReads++;
            return paths;
          }),
        ),
      ),
    );
  },
);

it.effect("an unrelated empty build review keeps dependency cleanup independently eligible", () =>
  Effect.gen(function* () {
    const { cleanup, input, fs, dependencyPath } = yield* fixture();
    const root = "apps/web/dist";
    yield* fs.makeDirectory(`${input.worktreePath}/${root}`, { recursive: true });
    yield* fs.writeFileString(`${input.worktreePath}/${root}/notes.txt`, "retained build note");
    const preview = yield* Effect.promise(() =>
      previewLegacyBuild(input.worktreePath, root, NOW, "owner"),
    );
    yield* Effect.promise(() =>
      saveLegacyBuildSelection(input.worktreePath, root, NOW, "owner", preview.token, []),
    );
    const inspection = yield* cleanup.inspect(input);
    assert.isNotNull(inspection);
    assert.isNotNull(yield* cleanup.remove(inspection!, Effect.succeed(true)));
    assert.isFalse(yield* fs.exists(dependencyPath));
    assert.equal(
      yield* fs.readFileString(`${input.worktreePath}/${root}/notes.txt`),
      "retained build note",
    );
  }).pipe(Effect.scoped, Effect.provide(testLayer())),
);

it.effect(
  "an unreadable review appearing after final eligibility protects dependency removal",
  () =>
    Effect.gen(function* () {
      const { cleanup, input, fs, dependencyPath, runGit } = yield* fixture();
      const inspection = yield* cleanup.inspect(input);
      assert.isNotNull(inspection);
      const location = yield* runGit(input.worktreePath, ["rev-parse", "--absolute-git-dir"]);
      const marker = `${location.stdout.trim()}/t3-build-review-${"0".repeat(64)}.json`;
      const removed = yield* cleanup.removeBatch([
        {
          inspection: inspection!,
          canRemove: Effect.succeed(true),
          isStillEligible: fs.writeFileString(marker, "unreadable review").pipe(Effect.as(true)),
        },
      ]);
      assert.deepEqual(removed, []);
      assert.isTrue(yield* fs.exists(dependencyPath));
    }).pipe(Effect.scoped, Effect.provide(testLayer())),
);

it.effect(
  "automatic sweeps skip recent verified-use walks without advancing lastUsedAt while keeping manual and aged checks fresh",
  () => {
    const HOUR_MS = 3_600_000;
    const sweepSpans: Tracer.Span[] = [];
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        if (span.name === "StorageCleanup.sweep") sweepSpans.push(span);
        return span;
      },
    });
    return Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const f = yield* fixture();
      const sql = yield* SqlClient.SqlClient;
      const config = yield* ServerConfig.ServerConfig;
      const logsDir = f.path.join(f.root, "logs");
      yield* f.fs.makeDirectory(logsDir, { recursive: true });
      for (const query of [
        "CREATE TABLE orchestration_events (sequence INTEGER PRIMARY KEY, aggregate_kind TEXT, stream_id TEXT, event_type TEXT, occurred_at TEXT, application_event_version INTEGER NOT NULL DEFAULT 1, payload_json TEXT NOT NULL)",
        "CREATE TABLE projection_projects (project_id TEXT, workspace_root TEXT)",
        "CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, project_id TEXT, payload_json TEXT, deleted_at TEXT)",
        "CREATE TABLE orchestration_v2_events (thread_id TEXT, occurred_at TEXT)",
        "CREATE TABLE orchestration_v2_projection_runs (thread_id TEXT, status TEXT)",
        "CREATE TABLE orchestration_v2_projection_subagents (thread_id TEXT, child_thread_id TEXT, status TEXT)",
        "CREATE TABLE orchestration_v2_projection_runtime_requests (thread_id TEXT, status TEXT)",
        "CREATE TABLE orchestration_v2_projection_provider_threads (thread_id TEXT, status TEXT, payload_json TEXT)",
        "CREATE TABLE orchestration_v2_projection_provider_sessions (provider_session_id TEXT, status TEXT, payload_json TEXT)",
        "CREATE TABLE orchestration_v2_projection_provider_session_bindings (provider_session_id TEXT, thread_id TEXT)",
        "CREATE TABLE orchestration_v2_effect_outbox (thread_id TEXT, status TEXT)",
      ])
        yield* sql.unsafe(query);
      const addWorktree = Effect.fn("test.addWorktree")(function* (branch: string) {
        const worktreePath = f.path.join(f.input.managedWorktreesRoot, branch);
        yield* f.runGit(f.repository, ["worktree", "add", "-b", branch, worktreePath]);
        const dependencyPath = f.path.join(worktreePath, "node_modules");
        yield* f.fs.makeDirectory(f.path.join(dependencyPath, "package"), { recursive: true });
        yield* f.fs.writeFileString(f.path.join(dependencyPath, f.marker), "layoutVersion: 5\n");
        yield* f.fs.writeFileString(
          f.path.join(dependencyPath, "package/index.js"),
          "module.exports = 1;\n",
        );
        const location = yield* f.runGit(worktreePath, ["rev-parse", "--absolute-git-dir"]);
        return {
          worktreePath,
          dependencyPath,
          gitDir: location.stdout.trim(),
          input: { ...f.input, worktreePath },
        };
      });
      const recentLocation = yield* f.runGit(f.input.worktreePath, [
        "rev-parse",
        "--absolute-git-dir",
      ]);
      const recent = {
        worktreePath: f.input.worktreePath,
        dependencyPath: f.dependencyPath,
        gitDir: recentLocation.stdout.trim(),
        input: f.input,
      };
      const agedActive = yield* addWorktree("aged-active");
      const agedIdle = yield* addWorktree("aged-idle");
      observeDependencyActivity(recent.gitDir, recent.worktreePath, NOW - 23 * HOUR_MS, true);
      const agedStat = yield* Effect.promise(() =>
        NodeFSP.stat(f.path.join(agedActive.dependencyPath, "package/index.js"), { bigint: true }),
      );
      yield* fakeLsof(
        "p101\0cnode\0\nfcwd\0tDIR\0n/\0\n" +
          "f4\0tREG\0D0xdead\0i9007199254740993\0n/t3-absent/unresolved.js\0\n" +
          `f5\0tREG\0D0x${agedStat.dev.toString(16)}\0i${agedStat.ino}\0n/t3-absent/active.js\0\n` +
          "p102\0cpython\0\nfcwd\0tDIR\0n/\0\n" +
          "f6\0tunix\0n/t3-absent/vanished.sock\0\n",
      );
      for (const { input } of [agedActive, agedIdle]) {
        const firstSeenAt = NOW - 30 * day;
        assert.deepEqual(yield* f.cleanup.observe(input, firstSeenAt), {
          lastUsedAt: firstSeenAt,
          renewed: true,
        });
      }
      const threads = [recent, agedActive, agedIdle].map((entry, index) => ({
        ...makeShell(entry.worktreePath),
        id: ThreadId.make(`skip-thread-${index}`),
        branch: index === 0 ? "feature" : f.path.basename(entry.worktreePath),
      }));
      const project = {
        id: projectId,
        workspaceRoot: f.repository,
        title: "Fixture",
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-05-01T00:00:00.000Z",
        updatedAt: "2026-05-01T00:00:00.000Z",
      };
      const settings: ServerSettings = {
        ...DEFAULT_SERVER_SETTINGS,
        storageCleanup: {
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeDependenciesAfterDays: 7,
          worktreeAfterDays: null,
          worktreeOnDelete: false,
          worktreeOnMerge: false,
          worktreeUnchanged: false,
        },
        storageCleanupSchedule: {
          ...DEFAULT_SERVER_SETTINGS.storageCleanupSchedule,
          intervalMinutes: 30,
          deferDuringTimeMachine: false,
        },
      };
      const activation = yield* Deferred.make<void>();
      const dependencies = Layer.mergeAll(
        Layer.mock(WorktreeCleanup.WorktreeCleanupService)({
          historicalWorktreeOwners: Effect.succeed([]),
        }),
        Layer.succeed(ServerConfig.ServerConfig, {
          ...config,
          logsDir,
          worktreesDir: f.input.managedWorktreesRoot,
        }),
        Layer.mock(TaskFolders.TaskFolders)({ find: () => Effect.succeed(null) }),
        Layer.mock(ProjectStore.ProjectStoreV2)({
          listShells: () => Effect.succeed([project]),
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadWorktreePaths: () =>
            Effect.succeed(
              threads.map((thread) => ({
                threadId: thread.id,
                worktreePath: thread.worktreePath!,
              })),
            ),
          getShellSnapshot: () =>
            Effect.succeed({
              schemaVersion: 1 as const,
              snapshotSequence: 0,
              projects: [project],
              threads,
              archivedThreads: [],
            }),
          getThreadShell: (requestedId) =>
            Effect.succeed(threads.find((thread) => thread.id === requestedId) ?? null),
        }),
        Layer.mock(Orchestrator.OrchestratorV2)({ streamReactorEvents: () => Stream.empty }),
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getShellSnapshot: () =>
            Effect.succeed({
              schemaVersion: 1 as const,
              snapshotSequence: 0,
              projects: [project],
              threads,
              archivedThreads: [],
            }),
          dispatch: () => Effect.succeed({ sequence: 0, storedEvents: [] }),
        }),
        Layer.mock(GitWorkflowService.GitWorkflowService)({
          currentBranch: (cwd) =>
            f
              .runGit(cwd, ["branch", "--show-current"])
              .pipe(Effect.map((result) => result.stdout.trim() || null)),
        }),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
          ownershipRevision: Effect.succeed(0),
          workspaceOwnership: Effect.succeed([]),
          isLive: () => Effect.succeed(false),
        }),
        Layer.mock(Settings.ServerSettingsService)({
          getSettings: Effect.succeed(settings),
          subscribeChanges: Effect.succeed(Stream.empty),
        }),
        Layer.mock(GitManager.GitManager)({ invalidateStatus: () => Effect.void }),
        Layer.mock(TerminalManager.TerminalManager)({
          listMetadata: Effect.succeed([]),
        }),
        Layer.mock(PreviewHosting.PreviewHosting)({
          protectedWorkspacePaths: () => Effect.succeed([]),
        }),
        Layer.succeed(TimeMachineBackupStatus, Effect.succeed("idle" as const)),
      );
      const cleanupContext = yield* Layer.build(StorageCleanup.layer).pipe(
        Effect.provide(
          Layer.mergeAll(
            SuspensionTestkit.layer,
            dependencies,
            PendingSettleScripts.layer,
            ThreadCommandExecutor.layer,
          ),
        ),
        Effect.provideService(ServerActivation.ServerActivation, Deferred.await(activation)),
        Effect.provideService(StorageCleanup.FirstAutomaticSweepDelay, Duration.zero),
      );
      const worker = Context.get(cleanupContext, StorageCleanup.StorageCleanup);
      const reports = yield* Queue.unbounded<StorageCleanupReport>();
      yield* worker.reports.pipe(
        Stream.filter((report): report is StorageCleanupReport => report?.trigger === "automatic"),
        Stream.runForEach((report) => Queue.offer(reports, report)),
        Effect.forkScoped,
      );
      const opendir = vi.mocked(NodeFSP.opendir);
      const dependencyWalksFor = (dependencyPath: string) =>
        opendir.mock.calls.filter(([target]) => target === dependencyPath).length;
      opendir.mockClear();
      yield* Deferred.succeed(activation, undefined);
      yield* Queue.take(reports);
      yield* worker.drain;
      assert.equal(dependencyWalksFor(recent.dependencyPath), 0);
      assert.isTrue(yield* f.fs.exists(agedActive.dependencyPath));
      assert.isFalse(yield* f.fs.exists(agedIdle.dependencyPath));
      assert.equal(
        observeDependencyActivity(recent.gitDir, recent.worktreePath, NOW, false, false).lastUsedAt,
        NOW - 23 * HOUR_MS,
      );
      assert.equal(
        observeDependencyActivity(agedActive.gitDir, agedActive.worktreePath, NOW, false, false)
          .lastUsedAt,
        NOW,
      );
      const sweepOneAttr = sweepSpans[0]?.attributes.get(
        STORAGE_CLEANUP_INVENTORY_ATTRIBUTE,
      ) as Record<string, unknown>;
      assert.isDefined(sweepOneAttr);
      expect(sweepOneAttr).toMatchObject({
        skippedRecentUsageChecks: 1,
        inconclusiveScreeningChecks: 2,
        treeWalks: 0,
        walkTriggers: [],
      });
      expect(JSON.stringify(sweepOneAttr)).not.toContain("/t3-absent/");
      opendir.mockClear();
      yield* worker.runNow;
      yield* worker.drain;
      assert.equal(dependencyWalksFor(recent.dependencyPath), 0);
      assert.equal(
        observeDependencyActivity(recent.gitDir, recent.worktreePath, NOW, false, false).lastUsedAt,
        NOW - 23 * HOUR_MS,
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.merge(
          testLayer(undefined, undefined, undefined, false, undefined, darwinCapture),
          NodeSqliteClient.layer({ filename: ":memory:" }).pipe(Layer.provide(NodeServices.layer)),
        ),
      ),
      Effect.withTracer(tracer),
    );
  },
);

it.effect(
  "GeneratedDependencies.observe skips capture only within 24h of verified use when skipRecentWithinRetentionDays is set",
  () => {
    const HOUR_MS = 3_600_000;
    let captures = 0;
    const freshCapture = () =>
      Effect.sync(() => {
        captures++;
        return [] as readonly string[];
      });
    return Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const f = yield* fixture();
      const location = yield* f.runGit(f.input.worktreePath, ["rev-parse", "--absolute-git-dir"]);
      const gitDir = location.stdout.trim();
      const sweep = yield* WorktreeConsumers.makeSweepObservation(freshCapture());
      const usedAt = NOW - 2 * HOUR_MS;
      yield* f.cleanup.observe(f.input, usedAt, true, true, sweep.paths, sweep.targets, 7);
      assert.equal(captures, 1);

      // Independent effect proves capture is skipped rather than merely cached by sweep.paths.
      const skipped = yield* f.cleanup.observe(
        f.input,
        NOW,
        false,
        true,
        freshCapture(),
        sweep.targets,
        7,
      );
      assert.deepStrictEqual(skipped, { lastUsedAt: usedAt, renewed: false });
      assert.equal(captures, 1);

      // Manual sweeps (no skipRecentWithinRetentionDays) always capture fresh.
      yield* f.cleanup.observe(f.input, NOW, false, true, freshCapture(), sweep.targets);
      assert.equal(captures, 2);

      // Explicit verified execution bypasses the skip even with the window enabled.
      yield* f.cleanup.observe(f.input, NOW, true, true, freshCapture(), sweep.targets, 7);
      assert.equal(captures, 3);

      // Clock crossing the 24h boundary mid-sweep forces a fresh capture even with an older sweep `now`.
      yield* f.fs.writeFileString(
        f.path.join(f.dependencyPath, f.marker),
        "layoutVersion: 5\ncase: clock\n",
      );
      observeDependencyActivity(gitDir, f.input.worktreePath, NOW - (24 * HOUR_MS - 60_000), true);
      yield* TestClock.adjust("3 minutes");
      yield* f.cleanup.observe(f.input, NOW, false, true, freshCapture(), sweep.targets, 7);
      assert.equal(captures, 4);

      // Use recorded after sweep start `now` still skips without exceeding decision clock.
      const midSweepBase = NOW + 180_000;
      yield* TestClock.adjust("10 seconds");
      const midSweepUseAt = midSweepBase + 10_000;
      recordDependencyUse(f.input.worktreePath, midSweepUseAt);
      yield* TestClock.adjust("20 seconds");
      const midSweepSkipped = yield* f.cleanup.observe(
        f.input,
        midSweepBase,
        false,
        true,
        freshCapture(),
        sweep.targets,
        7,
      );
      assert.deepStrictEqual(midSweepSkipped, { lastUsedAt: midSweepUseAt, renewed: false });
      assert.equal(captures, 4);

      yield* sweep.annotate;
      expect(
        (yield* Effect.currentSpan).attributes.get(STORAGE_CLEANUP_INVENTORY_ATTRIBUTE),
      ).toMatchObject({ skippedRecentUsageChecks: 2 });
    }).pipe(Effect.withSpan("sweep fixture"), Effect.scoped, Effect.provide(testLayer()));
  },
);
