import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert } from "@effect/vitest";
import {
  ProjectId,
  ThreadId,
  TerminalCwdNotFoundError,
  TerminalAttachStreamEvent,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Scheduler from "effect/Scheduler";
import * as Scope from "effect/Scope";
import { expect } from "vite-plus/test";
import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as TerminalManager from "./Manager.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import {
  layerThreadWorktreeRestore,
  makePrepareTerminalLaunch,
  ThreadWorktreeRestore,
} from "../workspace/restoreMissingWorktree.ts";
import { layerNoTaskFolders } from "../orchestration-v2/ProviderTurnStartService.testkit.ts";
import * as UpdateDrainAdmission from "../updateDrain/UpdateDrainAdmission.ts";
import * as WorkspaceAcquisitionTestkit from "../workspace/WorkspaceAcquisition.testkit.ts";
import * as WorkspaceAcquisition from "../workspace/WorkspaceAcquisition.ts";
import { registerWorkspaceLeaseRoot, withWorkspaceLease } from "../workspace/workspaceLease.ts";
import { openInput, createManager, terminalManagerTests } from "./Manager.testkit.ts";

terminalManagerTests("TerminalManager workspace recovery and leases", (it) => {
  it.effect.each([
    { method: "open", location: "managed" },
    { method: "attach", location: "managed" },
    { method: "open", location: "subdirectory" },
    { method: "open", location: "unmanaged" },
    { method: "open", location: "no-worktree" },
  ] as const)(
    "recovers $method with a $location cwd without a cleanup gap",
    ({ method, location }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { manager, ptyAdapter, baseDir } = yield* createManager();
        const worktreesDir = path.join(baseDir, "worktrees");
        const worktreePath =
          location === "unmanaged"
            ? path.join(baseDir, "missing")
            : path.join(worktreesDir, "project", "feature");
        const cwd = location === "subdirectory" ? path.join(worktreePath, "src") : worktreePath;
        const cleanupQueued = yield* Deferred.make<Fiber.Fiber<void>>();
        let creations = 0;
        const { prepareLaunch, pendingSetup } = yield* Effect.all({
          prepareLaunch: makePrepareTerminalLaunch(() =>
            Effect.succeed({
              id: ThreadId.make("thread-1"),
              projectId: ProjectId.make("project-1"),
              worktreePath: location === "no-worktree" ? null : worktreePath,
              branch: "feature",
            }),
          ),
          pendingSetup: Effect.map(ThreadWorktreeRestore, (restore) => restore.pendingSetup),
        }).pipe(
          Effect.provide(
            Layer.provide(
              layerThreadWorktreeRestore,
              Layer.mergeAll(
                Layer.mock(ServerConfig.ServerConfig)({
                  worktreesDir,
                  stateDir: path.join(baseDir, "state"),
                } as ServerConfig.ServerConfig["Service"]),
                ServerSettings.layerTest(),
                Layer.mock(ProjectService.ProjectService)({
                  getById: () => Effect.succeedSome({ workspaceRoot: baseDir } as never),
                }),
                layerNoTaskFolders,
                Layer.mock(GitWorkflowService.GitWorkflowService)({
                  pruneWorktrees: () => Effect.void,
                  listLocalBranchNames: () => Effect.succeed(["feature"]),
                  createWorktree: () =>
                    Effect.gen(function* () {
                      creations++;
                      yield* fs.makeDirectory(cwd, { recursive: true }).pipe(Effect.orDie);
                      const cleanup = yield* withWorkspaceLease(
                        worktreePath,
                        Effect.sync(() => {
                          assert.equal(ptyAdapter.spawnInputs.length, 1);
                        }),
                      ).pipe(Effect.forkChild({ startImmediately: true }));
                      yield* Deferred.succeed(cleanupQueued, cleanup);
                      return {} as never;
                    }),
                }),
              ),
            ),
          ),
        );
        const input = openInput({
          cwd,
          worktreePath: location === "subdirectory" ? null : worktreePath,
        });
        const launch = prepareLaunch(input).pipe(
          Effect.flatMap(({ input, recover }) =>
            (method === "attach"
              ? manager.attachStream(input, () => Effect.void).pipe(Effect.asVoid)
              : manager.open(input).pipe(Effect.asVoid)
            ).pipe(Effect.provideService(TerminalManager.TerminalCwdRecovery, recover)),
          ),
        );
        if (location === "unmanaged" || location === "no-worktree") {
          const error = yield* launch.pipe(Effect.flip);
          assert.deepEqual(error, new TerminalCwdNotFoundError({ cwd }));
          assert.equal(creations, 0);
          assert.equal(ptyAdapter.spawnInputs.length, 0);
          return;
        }
        yield* launch;
        yield* Fiber.join(yield* Deferred.await(cleanupQueued));
        assert.equal(creations, 1);
        expect(
          yield* pendingSetup({ projectId: ProjectId.make("project-1"), worktreePath }),
        ).toMatchObject({ worktreePath });
        assert.equal(ptyAdapter.spawnInputs.length, 1);
        assert.isTrue(yield* fs.exists(cwd));
      }),
  );

  it.effect("opens a restored checkout using its new cwd and Action environment", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const restored = yield* fs.makeTempDirectoryScoped({ prefix: "terminal-restored-" });
      yield* fs.makeDirectory(path.join(restored, "nested"));
      const original = path.join(restored, "absent-original");
      const { manager, ptyAdapter } = yield* createManager(5, {
        workspaceAcquisition: () =>
          Effect.succeed({ path: restored, branch: "recovered", restored: true }),
      });
      const terminal = yield* manager.open(
        openInput({
          cwd: path.join(original, "nested"),
          worktreePath: original,
          env: { T3CODE_WORKTREE_PATH: original },
        }),
      );
      assert.equal(terminal.cwd, path.join(restored, "nested"));
      assert.equal(ptyAdapter.spawnInputs[0]?.cwd, path.join(restored, "nested"));
      assert.equal(ptyAdapter.spawnInputs[0]?.env?.T3CODE_WORKTREE_PATH, restored);
    }),
  );

  it.effect("starts no shell when saved-workspace acquisition blocks open or reopen", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5, {
        workspaceAcquisition: () =>
          Effect.fail(
            new WorkspaceAcquisition.WorkspaceUnavailableError({ reason: "snapshot-unavailable" }),
          ),
      });
      for (const operation of [
        manager.open(openInput()),
        manager.close(openInput()).pipe(Effect.andThen(manager.open(openInput()))),
      ])
        assert.equal((yield* Effect.result(operation))._tag, "Failure");
      assert.deepEqual(ptyAdapter.spawnInputs, []);
    }),
  );

  it.effect.each(
    (["open", "reopen", "attach"] as const).flatMap((operation) =>
      [false, true].map((restored) => ({ operation, restored })),
    ),
  )(
    "completes setup and concurrent terminal $operation (restored: $restored) without reversing workspace/thread locks",
    ({ operation, restored }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const original = yield* fs.makeTempDirectoryScoped({ prefix: "terminal-original-" });
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "terminal-restored-" });
        const { manager, ptyAdapter } = yield* createManager(5, {
          workspaceAcquisition: (input) =>
            Effect.succeed({
              path: input.path === original ? baseDir : input.path,
              branch: null,
              restored: input.path === original,
            }),
        });
        const scope = yield* Scope.Scope;
        yield* registerWorkspaceLeaseRoot(baseDir);
        yield* registerWorkspaceLeaseRoot(original);
        const competing =
          yield* Deferred.make<Fiber.Fiber<unknown, TerminalManager.TerminalError>>();
        let launched = false;
        const competingPath = restored ? original : baseDir;
        const input = openInput({ cwd: competingPath, worktreePath: competingPath });
        const runnerLayer = ProjectSetupScriptRunner.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(TerminalManager.TerminalManager, {
                ...manager,
                subscribe: (listener, registerCleanup) =>
                  Effect.gen(function* () {
                    if (!launched) {
                      launched = true;
                      const launch: Effect.Effect<unknown, TerminalManager.TerminalError> =
                        operation === "open"
                          ? manager.open(input)
                          : operation === "reopen"
                            ? manager.close(input).pipe(Effect.andThen(manager.open(input)))
                            : manager.attachStream(input, () => Effect.void);
                      const fiber = yield* launch.pipe(
                        Effect.provideService(Scheduler.PreventSchedulerYield, true),
                        Effect.forkIn(scope, { startImmediately: true }),
                      );
                      yield* Deferred.succeed(competing, fiber);
                    }
                    return yield* manager.subscribe(listener, registerCleanup);
                  }),
              }),
              Layer.mock(ProjectService.ProjectService)({}),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getThreadShell: () => Effect.succeed(null),
              }),
              Layer.mock(UpdateDrainAdmission.UpdateDrainAdmission)({
                admit: (_kind, effect) => effect,
              }),
              ServerSettings.layerTest(),
              NodeCrypto.layer,
              WorkspaceAcquisitionTestkit.layer,
            ),
          ),
        );
        yield* Effect.gen(function* () {
          const runner = yield* ProjectSetupScriptRunner.ProjectSetupScriptRunner;
          const result = yield* runner.runForThread({
            threadId: input.threadId,
            worktreePath: baseDir,
            project: {
              id: ProjectId.make("setup-lock-order"),
              workspaceRoot: baseDir,
              scripts: [
                {
                  id: "setup",
                  name: "Setup",
                  command: "prepare-worktree",
                  icon: "configure",
                  runOnWorktreeCreate: true,
                },
              ],
            },
          });
          expect(result.status).toBe("started");
          const joined = yield* Fiber.join(yield* Deferred.await(competing));
          if (typeof joined === "function") joined();
          expect(ptyAdapter.spawnInputs).toHaveLength(2);
          expect(ptyAdapter.spawnInputs.map(({ cwd }) => cwd)).toEqual([baseDir, baseDir]);
        }).pipe(Effect.provide(runnerLayer));
      }),
  );

  it.effect.each(["open", "reopen", "attach"] as const)(
    "allows close and cancellation while terminal %s waits for a workspace lease",
    (operation) =>
      Effect.gen(function* () {
        const { manager, ptyAdapter, baseDir } = yield* createManager();
        yield* registerWorkspaceLeaseRoot(baseDir);
        const input = openInput({ cwd: baseDir, worktreePath: baseDir });
        yield* manager.open(input);
        ptyAdapter.processes[0]!.exitOnKill = "SIGTERM";
        yield* withWorkspaceLease(
          baseDir,
          Effect.gen(function* () {
            const next = { ...input, terminalId: "competing" };
            const launch: Effect.Effect<unknown, TerminalManager.TerminalError> =
              operation === "open"
                ? manager.open(next)
                : operation === "reopen"
                  ? manager.close(next).pipe(Effect.andThen(manager.open(next)))
                  : manager.attachStream(next, () => Effect.void);
            const competing = yield* launch.pipe(
              Effect.provideService(Scheduler.PreventSchedulerYield, true),
              Effect.forkScoped({ startImmediately: true }),
            );
            yield* manager.close(input);
            yield* Fiber.interrupt(competing);
            expect(Exit.isFailure(yield* Fiber.await(competing))).toBe(true);
          }),
        );
        expect(ptyAdapter.spawnInputs).toHaveLength(1);
        expect(ptyAdapter.processes[0]!.killed).toBe(true);
      }),
  );

  it.effect("attaches to a running shell without reacquiring an unavailable workspace", () =>
    Effect.gen(function* () {
      let unavailable = false;
      const { manager, ptyAdapter } = yield* createManager(5, {
        workspaceAcquisition: (input) =>
          unavailable
            ? Effect.fail(new WorkspaceAcquisition.WorkspaceUnavailableError({ reason: "busy" }))
            : Effect.succeed({ path: input.path, branch: null, restored: false }),
      });
      const input = openInput();
      yield* manager.open(input);
      unavailable = true;
      const events: TerminalAttachStreamEvent[] = [];
      const stop = yield* manager.attachStream(input, (event) =>
        Effect.sync(() => {
          events.push(event);
        }),
      );
      stop();
      expect(events).toMatchObject([{ type: "snapshot", snapshot: { status: "running" } }]);
      expect(ptyAdapter.spawnInputs).toHaveLength(1);
    }),
  );
});
