import { EventId } from "@t3tools/contracts/baseSchemas";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as T3ProjectFileLoader from "../project/T3ProjectFileLoader.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as VcsProjectConfig from "../vcs/VcsProjectConfig.ts";
import * as LayoutCommandApprovals from "../workspace/LayoutCommandApprovals.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as UpdateDrainAdmissionTestkit from "../updateDrain/UpdateDrainAdmission.testkit.ts";
import * as SuspensionRegistryTestkit from "../workspace/WorktreeSuspensionRegistry.testkit.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { TerminalCwdNotFoundError, TerminalAttachStreamEvent } from "@t3tools/contracts/terminal";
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
import * as UpdateDrainAdmission from "../updateDrain/UpdateDrainAdmission.ts";
import * as WorkspaceAcquisitionTestkit from "../workspace/WorkspaceAcquisition.testkit.ts";
import * as WorkspaceAcquisition from "../workspace/WorkspaceAcquisition.ts";
import { registerWorkspaceLeaseRoot, withWorkspaceLease } from "../workspace/workspaceLease.ts";
import { openInput, createManager, terminalManagerTests } from "./Manager.testkit.ts";

const layerProjectMetadata = ProjectEnrichmentService.layer.pipe(
  Layer.provide(RepositoryIdentityResolver.layer),
  Layer.provide(ProjectFaviconResolver.layer.pipe(Layer.provide(T3ProjectFileLoader.layer))),
  Layer.provideMerge(WorkspacePaths.layer),
);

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
        const cleanupQueued = yield* Deferred.make<Fiber.Fiber<void>>();
        let creations = 0;

        const layerGitOnly = Layer.effect(
          GitWorkflowService.GitWorkflowService,
          Effect.map(GitWorkflowService.GitWorkflowService, (gitWorkflow) =>
            GitWorkflowService.GitWorkflowService.of({
              ...gitWorkflow,
              createWorktree: (input, options) =>
                gitWorkflow.createWorktree(input, options).pipe(
                  Effect.tap(({ worktree }) =>
                    Effect.gen(function* () {
                      creations++;
                      const cleanup = yield* withWorkspaceLease(
                        worktree.path,
                        Effect.sync(() => {
                          assert.equal(ptyAdapter.spawnInputs.length, 1);
                        }),
                      ).pipe(Effect.forkChild({ startImmediately: true }));
                      yield* Deferred.succeed(cleanupQueued, cleanup);
                    }),
                  ),
                ),
            }),
          ),
        ).pipe(
          Layer.provide(GitWorkflowService.layerGitOnly),
          Layer.provide(VcsDriverRegistry.layer.pipe(Layer.provide(VcsProjectConfig.layer))),
          Layer.provideMerge(GitVcsDriver.layer),
          Layer.provideMerge(VcsProcess.layer),
        );
        const layerRestore = layerThreadWorktreeRestore.pipe(
          Layer.provideMerge(
            RuntimeLayer.layerProjectService.pipe(Layer.provide(layerProjectMetadata)),
          ),
          Layer.provideMerge(
            TaskFolders.layer.pipe(
              Layer.provide(
                Layer.mergeAll(
                  TaskFolderStore.layer,
                  ProjectionStore.layer,
                  LayoutCommandApprovals.layer,
                ),
              ),
              Layer.provide(ManagedPolicy.layerTest()),
            ),
          ),
          Layer.provideMerge(ProjectStore.layer),
          Layer.provideMerge(ProjectionStore.layer),
          Layer.provideMerge(UpdateDrainAdmissionTestkit.layerOpen),
          Layer.provideMerge(layerGitOnly),
          Layer.provideMerge(WorkspaceAcquisitionTestkit.layer),
          Layer.provideMerge(SuspensionRegistryTestkit.layer),
          Layer.provideMerge(ServerSettings.layerTest()),
          Layer.provideMerge(ServerConfig.layerTest(baseDir, baseDir)),
          Layer.provideMerge(SqlitePersistence.layerMemory),
        );

        yield* Effect.gen(function* () {
          const { worktreesDir } = yield* ServerConfig.ServerConfig;
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const projects = yield* ProjectStore.ProjectStoreV2;
          const workspaceRoot = path.join(baseDir, "repo");
          const worktreePath =
            location === "unmanaged"
              ? path.join(baseDir, "missing")
              : path.join(worktreesDir, "project", "feature");
          const cwd = location === "subdirectory" ? path.join(worktreePath, "src") : worktreePath;

          const git = (gitCwd: string, args: ReadonlyArray<string>) =>
            driver.execute({ operation: "test.terminalWorktreeRestore", cwd: gitCwd, args });
          yield* fs.makeDirectory(path.join(workspaceRoot, "src"), { recursive: true });
          yield* fs.writeFileString(path.join(workspaceRoot, "src", "keep.txt"), "keep\n");
          yield* git(workspaceRoot, ["init", "-b", "main"]);
          yield* git(workspaceRoot, ["config", "user.name", "Test"]);
          yield* git(workspaceRoot, ["config", "user.email", "test@example.com"]);
          yield* git(workspaceRoot, ["add", "."]);
          yield* git(workspaceRoot, ["commit", "-m", "base"]);
          yield* git(workspaceRoot, ["branch", "feature"]);

          const projectId = ProjectId.make("project-1");
          const at = "2026-03-24T00:00:00.000Z";
          yield* projects.apply({
            aggregateKind: "project",
            aggregateId: projectId,
            sequence: 1,
            occurredAt: at,
            eventId: EventId.make(`project:${projectId}`),
            commandId: null,
            causationEventId: null,
            correlationId: null,
            metadata: {},
            type: "project.created",
            payload: {
              projectId,
              title: "Workspace",
              workspaceRoot,
              defaultModelSelection: null,
              scripts: [],
              createdAt: at,
              updatedAt: at,
            },
          });

          const prepareLaunch = yield* makePrepareTerminalLaunch(() =>
            Effect.succeed({
              id: ThreadId.make("thread-1"),
              projectId,
              worktreePath: location === "no-worktree" ? null : worktreePath,
              branch: "feature",
            }),
          );
          const { pendingSetup } = yield* ThreadWorktreeRestore;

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
          expect(yield* pendingSetup({ projectId, worktreePath })).toMatchObject({ worktreePath });
          assert.equal(ptyAdapter.spawnInputs.length, 1);
          assert.isTrue(yield* fs.exists(cwd));
        }).pipe(Effect.provide(layerRestore));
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
