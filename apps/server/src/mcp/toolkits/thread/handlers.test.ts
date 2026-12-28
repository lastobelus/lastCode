import { expect, it } from "@effect/vitest";
import {
  MessageId,
  RunId,
  CheckpointId,
  CommandId,
  EnvironmentId,
  EventId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  RunAttemptId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ComposerContextId } from "@t3tools/contracts/composerContext";
import type {
  OrchestrationV2ThreadProjection,
  OrchestrationV2AppThread,
  OrchestrationV2ServerCommand,
} from "@t3tools/contracts/orchestrationV2";
import { layer as layerHandlers, normalizeAnswerKeys, queueEntry } from "./handlers.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ServerConfig from "../../../config.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../../../project/ProjectSetupScriptRunner.ts";
import * as TerminalManager from "../../../terminal/Manager.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import {
  layerTaskFoldersWithGit,
  type TaskFoldersTestState,
} from "../../../workspace/TaskFolders.testkit.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import { CodexProviderCapabilities } from "../../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as ProviderAdapterRegistry from "../../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../../../testkit/ProviderReplayHarness.ts";
import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import * as ProviderRegistryMock from "../../../provider/testUtils/providerRegistryMock.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadRecovery from "../../../orchestration-v2/ThreadRecoveryService.ts";
import * as ThreadRecoveryRepair from "../../../orchestration-v2/ThreadRecoveryRepairService.ts";
import * as ThreadSearch from "../../../orchestration-v2/ThreadSearch.ts";
import * as ScheduledTaskService from "../../../scheduledTasks/ScheduledTaskService.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { ThreadToolkit } from "./tools.ts";
import { layerUnusedForkPreparation } from "./LastCodeForkWorkspace.testkit.ts";
import * as WorkspaceAcquisitionTestkit from "../../../workspace/WorkspaceAcquisition.testkit.ts";
import * as WorktreeSuspensionRegistryTestkit from "../../../workspace/WorktreeSuspensionRegistry.testkit.ts";

const database = SqlitePersistence.layerMemory;
const threadsLayer = ThreadManagement.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      ProviderReplayHarness.layerWithRegistry(
        { name: "mcp-archive-family" },
        ProviderAdapterRegistry.layerFromAdapters([]),
        { databaseLayer: database },
      ),
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(database)),
    ),
  ),
);
// Archive tests register the full toolkit but do not call recovery, search, or scheduled-task tools.
const layerThreadToolkit = McpHttpServer.layerThreadToolkit.pipe(
  Layer.provide(Layer.mock(ProviderRegistry.ProviderRegistry)({})),
  Layer.provide(Layer.mock(ThreadRecovery.ThreadRecoveryService)({})),
  Layer.provide(Layer.mock(ThreadRecoveryRepair.ThreadRecoveryRepairService)({})),
  Layer.provide(Layer.mock(ThreadSearch.ThreadSearch)({})),
  Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
);
const layerWithoutWorktree = Layer.mergeAll(
  layerUnusedForkPreparation,
  Layer.mock(ServerSettings.ServerSettingsService)({}),
  Layer.mock(GitVcsDriver.GitVcsDriver)({}),
  Layer.mock(ProjectService.ProjectService)({}),
);
const testLayerWithWorktree = layerThreadToolkit.pipe(
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provideMerge(threadsLayer),
  Layer.provide(NodeCrypto.layer),
);
const testLayer = testLayerWithWorktree.pipe(Layer.provide(layerWithoutWorktree));
const rootId = ThreadId.make("archive-family:root");
const appId = ThreadId.make("archive-family:app");
const nestedId = ThreadId.make("archive-family:nested-native");
const nativeId = ThreadId.make("archive-family:native");
const forkId = ThreadId.make("archive-family:fork");
const independentId = ThreadId.make("archive-family:independent");
const instanceId = ProviderInstanceId.make("codex");
const scope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("archive-family:environment"),
  requestNamespace: "archive-family:session",
  thread: {
    threadId: rootId,
    providerSessionId: "archive-family:session",
    providerInstanceId: instanceId,
  },
  client: undefined,
  issuedAt: 0,
  capabilities: new Set(["orchestration"]),
};
const clientScope: McpInvocationContext.McpInvocationScope = {
  ...scope,
  thread: undefined,
  client: { sessionId: "archive-family:client", label: "Test client", access: "full-access" },
};
const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "archive-family", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "archive-family", version: "1" },
  },
  getClient: Effect.die("unused"),
});
const invoke = Effect.fnUntraced(function* (
  name: string,
  args: Record<string, unknown>,
  invocation = scope,
) {
  const server = yield* McpServer.McpServer;
  return yield* server
    .callTool({ name, arguments: args })
    .pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
      Effect.provideService(McpSchema.McpServerClient, client),
    );
});
const decodeFamily = Schema.decodeUnknownEffect(
  ThreadToolkit.tools.t3_thread_archive_family.successSchema,
);
const declaredFailure = (result: McpSchema.CallToolResult) => {
  const text = result.content[0];
  return result.isError === true && text?.type === "text" ? JSON.parse(text.text) : undefined;
};
const seedFamily = Effect.fnUntraced(function* () {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const root: OrchestrationV2AppThread = {
    id: rootId,
    projectId: ProjectId.make("archive-family:project"),
    title: "Planning task",
    createdBy: "user",
    creationSource: "web",
    providerInstanceId: instanceId,
    modelSelection: { instanceId, model: "example-model" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: rootId, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledAt: null,
    settledOverride: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
  const child = (id: ThreadId, parent: ThreadId): OrchestrationV2AppThread => ({
    ...root,
    id,
    createdBy: "agent",
    creationSource: "mcp",
    lineage: { ...root.lineage, parentThreadId: parent, relationshipToParent: "subagent" },
  });
  for (const thread of [
    root,
    child(appId, rootId),
    { ...child(nestedId, appId), creationSource: "provider" as const },
    { ...child(nativeId, rootId), creationSource: "provider" as const },
    {
      ...child(forkId, rootId),
      lineage: { ...root.lineage, parentThreadId: rootId, relationshipToParent: "fork" as const },
    },
    {
      ...child(independentId, rootId),
      lineage: { ...child(independentId, rootId).lineage, independent: true },
    },
  ])
    yield* store.apply({
      id: EventId.make(`create:${thread.id}`),
      type: "thread.created",
      threadId: thread.id,
      occurredAt: now,
      payload: thread,
    });
  return { store, now, child };
});

const seedLiveCaller = Effect.fnUntraced(function* () {
  const family = yield* seedFamily();
  const { store, now } = family;
  const root = yield* store.getThread(rootId);
  const providerThreadId = ProviderThreadId.make("archive-family:live-provider-thread");
  const runId = RunId.make("archive-family:live-caller-run");
  yield* store.apply({
    id: EventId.make("archive-family:live-provider-thread"),
    type: "provider-thread.updated",
    threadId: rootId,
    occurredAt: now,
    payload: {
      id: providerThreadId,
      driver: ProviderDriverKind.make("codex"),
      providerInstanceId: instanceId,
      providerSessionId: ProviderSessionId.make(scope.thread!.providerSessionId),
      appThreadId: rootId,
      ownerNodeId: null,
      nativeThreadRef: null,
      nativeConversationHeadRef: null,
      status: "active",
      firstRunOrdinal: 1,
      lastRunOrdinal: 1,
      handoffIds: [],
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
    },
  });
  yield* store.apply({
    id: EventId.make("archive-family:live-caller-owner"),
    type: "thread.metadata-updated",
    threadId: rootId,
    occurredAt: now,
    payload: { ...root, activeProviderThreadId: providerThreadId },
  });
  yield* store.apply({
    id: EventId.make("archive-family:live-caller-run"),
    type: "run.updated",
    threadId: rootId,
    runId,
    occurredAt: now,
    payload: {
      id: runId,
      threadId: rootId,
      ordinal: 1,
      providerInstanceId: instanceId,
      modelSelection: root.modelSelection,
      providerThreadId,
      userMessageId: MessageId.make("archive-family:live-caller-input"),
      rootNodeId: null,
      activeAttemptId: null,
      status: "running",
      requestedAt: now,
      startedAt: now,
      completedAt: null,
      checkpointId: null,
      contextHandoffId: null,
    },
  });
  return { ...family, runId };
});

it.live("forks a stable thread into a fresh Git branch without changing its source worktree", () =>
  Effect.gen(function* () {
    const git = yield* GitVcsDriver.GitVcsDriver;
    const fs = yield* FileSystem.FileSystem;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "thread-fork-workspace-" });
    const folders: TaskFoldersTestState = { workspaceRoot: cwd, trackedFolders: [], thread: null };
    const run = (directory: string, ...args: string[]) =>
      git.execute({ operation: "fork-workspace-test", cwd: directory, args });

    const initRepo = Effect.fnUntraced(function* (path: string) {
      yield* fs.makeDirectory(path, { recursive: true });
      yield* run(path, "init", "--initial-branch=main", "--template=");
      yield* run(path, "config", "user.name", "Test");
      yield* run(path, "config", "user.email", "test@example.test");
      yield* run(path, "config", "commit.gpgsign", "false");
      yield* run(path, "commit", "--allow-empty", "-m", "Initial commit");
    });
    yield* initRepo(cwd);
    const folderProject = `${cwd}/folder-project`;
    yield* fs.makeDirectory(folderProject);
    yield* fs.writeFileString(`${folderProject}/README.md`, "A project within the repository");
    yield* run(cwd, "add", "folder-project");
    yield* run(cwd, "commit", "-m", "Track the folder project");
    const sourcePath = `${cwd}/source`;
    yield* run(cwd, "worktree", "add", "-b", "implementer", sourcePath);
    yield* run(sourcePath, "commit", "--allow-empty", "-m", "Source commit");
    const sourceHead = yield* git.resolveCommit({ cwd: sourcePath, revision: "HEAD" });
    yield* fs.writeFileString(`${sourcePath}/local.txt`, "Source only");

    let projectReads = 0;
    const projects = Layer.mock(ProjectService.ProjectService)({
      getById: (id) =>
        Effect.sync(() => {
          projectReads += 1;
        }).pipe(
          Effect.andThen(
            Effect.succeedSome({
              id,
              title: "Fork workspace fixture",
              workspaceRoot: folders.workspaceRoot,
              defaultModelSelection: null,
              scripts: [],
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
              deletedAt: null,
            }),
          ),
        ),
    });
    const preparation = Layer.mergeAll(
      layerTaskFoldersWithGit(folders),
      Layer.mock(TerminalManager.TerminalManager)({ close: () => Effect.void }),
      Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
        runForThread: ({ worktreePath }) =>
          Effect.succeed({
            status: "started",
            scriptId: "fixture",
            scriptName: "Fixture setup",
            scriptCommand: "fixture-setup",
            terminalId: "setup-fixture",
            cwd: worktreePath,
            async: false,
            completion: fs
              .writeFileString(`${worktreePath}/setup.txt`, "Setup completed")
              .pipe(Effect.orDie, Effect.as({ exitCode: 0, durationMs: 0 })),
          }),
      }),
    );
    yield* Effect.gen(function* () {
      const { store, runId, now } = yield* seedLiveCaller();
      const source = {
        ...(yield* store.getThread(rootId)),
        branch: "implementer",
        worktreePath: sourcePath,
      };
      yield* store.apply({
        id: EventId.make("fork-workspace:source"),
        type: "thread.metadata-updated",
        threadId: rootId,
        occurredAt: now,
        payload: source,
      });
      const sourceRun = (yield* store.getThreadRecords(rootId, ["runs"])).runs[0]!;
      yield* store.apply({
        id: EventId.make("fork-workspace:stable-run"),
        type: "run.updated",
        threadId: rootId,
        runId,
        occurredAt: now,
        payload: {
          ...sourceRun,
          status: "completed",
          completedAt: now,
          checkpointId: CheckpointId.make("fork-workspace:source-checkpoint"),
        },
      });

      const worktreeScope = {
        ...clientScope,
        capabilities: new Set([...clientScope.capabilities, "worktree" as const]),
      };
      const fork = (worktree?: { baseRef: string; branch: string }, threadId = rootId) =>
        invoke(
          "t3_thread_transfer",
          {
            action: "fork",
            threadId,
            ...(worktree === undefined ? {} : { worktree }),
          },
          worktreeScope,
        );
      const decodeTarget = Schema.decodeUnknownEffect(Schema.Struct({ targetThreadId: ThreadId }));
      const strategy = { baseRef: "implementer", branch: "experiment/arm-a" };
      const isolated = yield* fork(strategy);
      expect(isolated.isError, JSON.stringify(isolated.content)).toBeFalsy();
      const { targetThreadId } = yield* decodeTarget(isolated.structuredContent);
      const target = yield* store.getThreadRecords(targetThreadId, ["runs", "contextTransfers"]);
      const targetPath = target.thread.worktreePath!;
      expect(target.thread).toMatchObject({
        branch: strategy.branch,
        forkedFrom: { type: "run", threadId: rootId, runId },
      });
      expect(targetPath).not.toBe(sourcePath);
      expect(target.runs).toEqual([]);
      expect(target.contextTransfers).toMatchObject([{ type: "fork", status: "pending" }]);
      expect(yield* git.resolveCommit({ cwd: targetPath, revision: "HEAD" })).toEqual(sourceHead);
      expect(yield* fs.exists(`${targetPath}/local.txt`)).toBe(false);
      expect(yield* fs.readFileString(`${targetPath}/setup.txt`)).toBe("Setup completed");

      const shared = yield* fork();
      const { targetThreadId: sharedId } = yield* decodeTarget(shared.structuredContent);
      expect(yield* store.getThread(sharedId)).toMatchObject({
        branch: source.branch,
        worktreePath: sourcePath,
      });
      expect(declaredFailure(yield* fork({ ...strategy, baseRef: "missing" }))).toMatchObject({
        code: "invalid_request",
      });
      expect(declaredFailure(yield* fork(strategy))).toMatchObject({
        code: "orchestration_error",
        message: expect.stringContaining("already exists"),
      });
      const readsBeforeRejectedFork = projectReads;
      const worktreesBeforeRejectedFork = yield* git.listWorktreePaths(cwd);
      expect(
        declaredFailure(yield* fork({ ...strategy, branch: "experiment/rejected" }, independentId)),
      ).toMatchObject({
        code: "orchestration_error",
        message: expect.stringContaining("No stable source run"),
      });
      expect(projectReads).toBe(readsBeforeRejectedFork);
      expect(yield* git.listWorktreePaths(cwd)).toEqual(worktreesBeforeRejectedFork);

      const tracked = `${cwd}/shared-library`;
      yield* initRepo(tracked);
      folders.trackedFolders = [{ name: "Shared library", path: tracked }];
      const taskFork = yield* fork({ ...strategy, branch: "experiment/with-library" });
      expect(taskFork.isError, JSON.stringify(taskFork.content)).toBeFalsy();
      const { targetThreadId: taskId } = yield* decodeTarget(taskFork.structuredContent);
      const task = yield* store.getThread(taskId);
      expect(
        yield* run(`${task.worktreePath}/shared-library`, "branch", "--show-current"),
      ).toMatchObject({ stdout: "experiment/with-library\n" });

      folders.workspaceRoot = folderProject;
      const worktreesBeforeFolderForks = yield* git.listWorktreePaths(cwd);
      expect(
        declaredFailure(yield* fork({ ...strategy, branch: "experiment/folder" })),
      ).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("at the source project's root"),
      });
      folders.trackedFolders = [];
      expect(
        declaredFailure(yield* fork({ ...strategy, branch: "experiment/nested-folder" })),
      ).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("at the source project's root"),
      });
      expect(yield* git.listWorktreePaths(cwd)).toEqual(worktreesBeforeFolderForks);

      expect((yield* git.listLocalBranchNames(cwd)).sort()).toEqual([
        "experiment/arm-a",
        "experiment/with-library",
        "implementer",
        "main",
      ]);
      expect(yield* store.getThread(rootId)).toEqual(source);
      expect(yield* git.resolveCommit({ cwd: sourcePath, revision: "HEAD" })).toEqual(sourceHead);
      expect(yield* fs.readFileString(`${sourcePath}/local.txt`)).toBe("Source only");

      folders.workspaceRoot = cwd;
      yield* store.apply({
        id: EventId.make("fork-workspace:limit-setup"),
        type: "thread.metadata-updated",
        threadId: rootId,
        occurredAt: now,
        payload: { ...source, runtimeMode: "approval-required" },
      });
      const limited = yield* fork({ ...strategy, branch: "experiment/limited" });
      const { targetThreadId: limitedId } = yield* decodeTarget(limited.structuredContent);
      const limitedThread = yield* store.getThread(limitedId);
      expect(limitedThread.runtimeMode).toBe("approval-required");
      expect(yield* fs.exists(`${limitedThread.worktreePath}/setup.txt`)).toBe(false);
    }).pipe(
      Effect.provide(testLayerWithWorktree.pipe(Layer.provide(Layer.merge(projects, preparation)))),
    );
  }).pipe(
    Effect.provide(
      GitVcsDriver.layer.pipe(
        Layer.provide(WorkspaceAcquisitionTestkit.layer),
        Layer.provide(WorktreeSuspensionRegistryTestkit.layer),
        Layer.provideMerge(
          ServerConfig.layerTest(process.cwd(), { prefix: "mcp-fork-workspace-" }),
        ),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);

it.effect("a full-access client discovers the idle recursive family before archive", () =>
  Effect.gen(function* () {
    yield* seedFamily();
    const threads = yield* ThreadManagement.ThreadManagementService;
    const result = yield* invoke("t3_thread_archive_family", { threadId: rootId }, clientScope);
    expect(result.isError, JSON.stringify(result.content)).toBe(false);
    const family = yield* decodeFamily(result.structuredContent);
    expect(family.childThreadIds.toSorted()).toEqual([appId, nestedId, nativeId].toSorted());
    expect(family.keptThreadIds).toEqual([]);
    expect(family.activeThreadIds).toEqual([]);
    expect(family.unreadThreadIds).toEqual([]);
    expect(family).toMatchObject({
      nativeStopCount: 2,
      requiresConfirmation: false,
      canStopAndArchive: true,
    });
    for (const id of [rootId, ...family.childThreadIds])
      expect((yield* threads.getThreadShell(id))?.archivedAt).toBeNull();
    const archived = yield* invoke(
      "t3_thread_organize",
      {
        threadId: rootId,
        action: "archive",
        childDisposition: "archive_if_idle",
        expectedChildThreadIds: family.childThreadIds,
      },
      clientScope,
    );
    expect(archived.isError).toBe(false);
    for (const id of [rootId, ...family.childThreadIds])
      expect((yield* threads.getThreadShell(id))?.archivedAt).not.toBeNull();
    for (const id of [forkId, independentId])
      expect((yield* threads.getThreadShell(id))?.archivedAt).toBeNull();
  }).pipe(Effect.provide(testLayer)),
);

it.effect("archive only accepts project removal from a caller with environment write access", () =>
  Effect.gen(function* () {
    const { store, now } = yield* seedFamily();
    const thread = yield* store.getThread(forkId);
    yield* store.apply({
      id: EventId.make("archive-family:limited-fork"),
      type: "thread.metadata-updated",
      threadId: forkId,
      occurredAt: now,
      payload: { ...thread, runtimeMode: "approval-required" },
    });
    const limited = {
      ...clientScope,
      client: { ...clientScope.client!, access: "approval-required" as const },
    };
    const archive = { threadId: forkId, action: "archive", expectedArchiveThreadIds: [forkId] };
    const refused = yield* invoke(
      "t3_thread_organize",
      {
        ...archive,
        expectedTemporaryProjects: [
          { projectId: ProjectId.make("archive-family:temporary"), threadIds: [] },
        ],
      },
      limited,
    );
    expect(declaredFailure(refused)).toMatchObject({ code: "capability_denied" });
    expect((yield* store.getThreadShell(forkId))?.archivedAt).toBeNull();

    const ordinary = yield* invoke(
      "t3_thread_organize",
      { ...archive, expectedTemporaryProjects: [] },
      limited,
    );
    expect(ordinary.isError, JSON.stringify(ordinary.content)).toBe(false);
    expect((yield* store.getThreadShell(forkId))?.archivedAt).not.toBeNull();
  }).pipe(Effect.provide(testLayer)),
);

it.effect("a live provider caller inspects its current family without an explicit target", () =>
  Effect.gen(function* () {
    const { store, runId } = yield* seedLiveCaller();
    const shell = yield* store.getThreadShell(rootId);
    expect(shell?.activeRunId).toBe(runId);
    expect(shell?.providerInstanceId).toBe(scope.thread!.providerInstanceId);
    const result = yield* invoke("t3_thread_archive_family", {}, scope);
    expect(result.isError, JSON.stringify(result.content)).toBe(false);
    const family = yield* decodeFamily(result.structuredContent);
    expect(family.childThreadIds.toSorted()).toEqual([appId, nestedId, nativeId].toSorted());
    expect(family.activeThreadIds).toEqual([rootId]);
    expect(family.activeChildThreadIds).toEqual([]);
    expect(family.unreadThreadIds).toEqual([]);
    expect(family.requiresConfirmation).toBe(true);
    expect((yield* store.getThread(rootId)).archivedAt).toBeNull();
  }).pipe(Effect.provide(testLayer)),
);

it.effect.each(["idle", "wrong-provider"] as const)(
  "refuses implicit family inspection from an %s provider caller",
  (state) =>
    Effect.gen(function* () {
      if (state === "idle") yield* seedFamily();
      else yield* seedLiveCaller();
      const invocation =
        state === "idle"
          ? scope
          : {
              ...scope,
              thread: {
                ...scope.thread!,
                providerInstanceId: ProviderInstanceId.make("another-provider"),
              },
            };
      const refused = yield* invoke("t3_thread_archive_family", {}, invocation);
      expect(declaredFailure(refused)).toMatchObject({ code: "parent_not_active" });
    }).pipe(Effect.provide(testLayer)),
);

it.effect("discovers mixed recursive creator groups and delegated ownership through MCP", () =>
  Effect.gen(function* () {
    const { store, now, child } = yield* seedFamily();
    const { thread: root } =
      yield* (yield* ThreadManagement.ThreadManagementService).getThreadRecords(rootId, []);
    const interactiveId = ThreadId.make("archive-family:interactive");
    const delegatedId = ThreadId.make("archive-family:interactive-delegated");
    const nestedInteractiveId = ThreadId.make("archive-family:nested-interactive");
    const separateId = ThreadId.make("archive-family:separate-conversation");
    const foreignId = ThreadId.make("archive-family:foreign-conversation");
    const grouped = (id: ThreadId, creatorThreadId: ThreadId): OrchestrationV2AppThread => ({
      ...root,
      id,
      createdBy: "agent",
      creationSource: "mcp",
      creatorThreadId,
      creatorGrouping: "grouped",
    });
    for (const thread of [
      grouped(interactiveId, rootId),
      child(delegatedId, interactiveId),
      grouped(nestedInteractiveId, delegatedId),
      { ...grouped(separateId, rootId), creatorGrouping: "independent" as const },
      child(ThreadId.make("archive-family:separate-descendant"), separateId),
      { ...grouped(foreignId, rootId), projectId: ProjectId.make("archive-family:other-project") },
    ])
      yield* store.apply({
        id: EventId.make(`create:${thread.id}`),
        type: "thread.created",
        threadId: thread.id,
        occurredAt: now,
        payload: thread,
      });
    const family = yield* decodeFamily(
      (yield* invoke("t3_thread_archive_family", { threadId: rootId }, clientScope))
        .structuredContent,
    );
    expect(family.childThreadIds.toSorted()).toEqual(
      [appId, nestedId, nativeId, interactiveId, delegatedId, nestedInteractiveId].toSorted(),
    );
    expect(family.keptThreadIds).toEqual([]);
    expect(family.activeThreadIds).toEqual([]);
    expect(family.unreadThreadIds).toEqual([]);
    expect(family.requiresConfirmation).toBe(false);
  }).pipe(Effect.provide(testLayer)),
);

it.effect.each(["active", "unread"] as const)(
  "reports %s responses without confusing review with consent to stop",
  (state) =>
    Effect.gen(function* () {
      const { store, now } = yield* seedFamily();
      const threads = yield* ThreadManagement.ThreadManagementService;
      if (state === "active") {
        const runId = RunId.make("archive-family:unknown-live-run");
        yield* store.apply({
          id: EventId.make("archive-family:unknown-live-run"),
          type: "run.updated",
          threadId: appId,
          runId,
          occurredAt: now,
          payload: {
            id: runId,
            threadId: appId,
            ordinal: 1,
            providerInstanceId: instanceId,
            modelSelection: { instanceId, model: "example-model" },
            providerThreadId: null,
            userMessageId: MessageId.make("archive-family:live-input"),
            rootNodeId: null,
            activeAttemptId: RunAttemptId.make("archive-family:unknown-attempt"),
            status: "running",
            requestedAt: now,
            startedAt: now,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        });
      } else {
        yield* store.apply({
          id: EventId.make("archive-family:unexamined-response"),
          type: "message.updated",
          threadId: appId,
          occurredAt: now,
          payload: {
            id: MessageId.make("archive-family:unexamined-response"),
            threadId: appId,
            runId: null,
            nodeId: null,
            role: "assistant",
            text: "Finished response",
            attachments: [],
            streaming: false,
            createdBy: "agent",
            creationSource: "provider",
            createdAt: now,
            updatedAt: now,
          },
        });
      }
      const family = yield* decodeFamily(
        (yield* invoke("t3_thread_archive_family", { threadId: rootId }, clientScope))
          .structuredContent,
      );
      expect(family.activeThreadIds).toEqual(state === "active" ? [appId] : []);
      expect(family.unreadThreadIds).toEqual(state === "unread" ? [appId] : []);
      expect(family.requiresConfirmation).toBe(true);
      const idle = yield* invoke(
        "t3_thread_organize",
        {
          threadId: rootId,
          action: "archive",
          childDisposition: "archive_if_idle",
          expectedChildThreadIds: family.childThreadIds,
        },
        clientScope,
      );
      expect(declaredFailure(idle)).toMatchObject({ code: "orchestration_error" });
      for (const id of [rootId, ...family.childThreadIds])
        expect((yield* threads.getThreadShell(id))?.archivedAt).toBeNull();
      const reviewed = yield* invoke(
        "t3_thread_organize",
        {
          threadId: rootId,
          action: "archive",
          childDisposition: "archive_after_review",
          expectedChildThreadIds: family.childThreadIds,
        },
        clientScope,
      );
      if (state === "active") {
        expect(declaredFailure(reviewed)).toMatchObject({ code: "orchestration_error" });
        expect((yield* threads.getThreadRecords(appId, ["runs"])).runs[0]?.status).toBe("running");
      } else {
        expect(reviewed.isError).toBe(false);
        for (const id of [rootId, ...family.childThreadIds])
          expect((yield* threads.getThreadShell(id))?.archivedAt).not.toBeNull();
        expect((yield* threads.getThreadShell(appId))?.lastVisitedAt).toBeNull();
      }
    }).pipe(Effect.provide(testLayer)),
);

it.effect.each([rootId, appId, nestedId])(
  "refuses archive when participant %s is protected",
  (protectedId) =>
    Effect.gen(function* () {
      const { store, now } = yield* seedFamily();
      const threads = yield* ThreadManagement.ThreadManagementService;
      const { thread: protectedThread } = yield* threads.getThreadRecords(protectedId, []);
      yield* store.apply({
        id: EventId.make("archive-family:protect-owner"),
        type: "thread.metadata-updated",
        threadId: protectedId,
        occurredAt: now,
        payload: { ...protectedThread, persistent: true },
      });
      const family = yield* decodeFamily(
        (yield* invoke("t3_thread_archive_family", { threadId: rootId }, clientScope))
          .structuredContent,
      );
      expect(family.childThreadIds).toHaveLength(3);
      expect(family.keptThreadIds).toEqual([]);
      expect(family.protectedChildThreadIds).toEqual(protectedId === rootId ? [] : [protectedId]);
      expect(family.canStopAndArchive).toBe(false);
      for (const childDisposition of [
        "archive_if_idle",
        "archive_after_review",
        "stop_and_archive",
      ])
        expect(
          declaredFailure(
            yield* invoke(
              "t3_thread_organize",
              {
                threadId: rootId,
                action: "archive",
                childDisposition,
                expectedChildThreadIds: family.childThreadIds,
              },
              clientScope,
            ),
          ),
        ).toMatchObject({ code: "orchestration_error" });
      for (const id of [rootId, ...family.childThreadIds]) {
        const shell = yield* threads.getThreadShell(id);
        expect(shell?.archivedAt).toBeNull();
        expect(shell?.lineage.independent).not.toBe(true);
      }
    }).pipe(Effect.provide(testLayer)),
);

it.effect.each([false, true])(
  "failed participants inspect and retry the full family (archived owner=%s)",
  (archivedOwner) =>
    Effect.gen(function* () {
      const { store, now } = yield* seedFamily();
      const threads = yield* ThreadManagement.ThreadManagementService;
      const oldCommandId = CommandId.make("archive-family:failed-operation");
      const participants = [rootId, appId, nestedId, nativeId];
      for (const id of participants) {
        const { thread } = yield* threads.getThreadRecords(id, []);
        const failed = { threadId: rootId, commandId: oldCommandId, status: "failed" as const };
        yield* store.apply({
          id: EventId.make(`failed-archive:${id}`),
          type: "thread.metadata-updated",
          threadId: id,
          occurredAt: now,
          payload: {
            ...thread,
            ...(id === appId ? { runtimeMode: "approval-required" as const } : {}),
            ...(id === rootId && archivedOwner
              ? { archivedAt: now, archivedWith: { threadId: rootId, commandId: oldCommandId } }
              : {}),
            archivePending:
              id === rootId
                ? {
                    ...failed,
                    childDisposition: "stop_and_archive",
                    childThreadIds: participants.slice(1),
                    archiveThreadIds: participants,
                    promoteThreadIds: [],
                  }
                : failed,
          },
        });
      }
      const family = yield* decodeFamily(
        (yield* invoke("t3_thread_archive_family", { threadId: appId }, clientScope))
          .structuredContent,
      );
      expect(family.childThreadIds.toSorted()).toEqual([appId, nestedId, nativeId].toSorted());
      const retry = {
        threadId: appId,
        action: "archive",
        childDisposition: "stop_and_archive",
        expectedChildThreadIds: family.childThreadIds,
      };
      const limited = {
        ...clientScope,
        client: { ...clientScope.client!, access: "approval-required" as const },
      };
      expect((yield* invoke("t3_thread_organize", retry, limited)).isError).toBe(true);
      expect((yield* threads.getThreadShell(rootId))?.archivePending?.commandId).toBe(oldCommandId);
      const accepted = yield* invoke("t3_thread_organize", retry, clientScope);
      expect(accepted.isError, JSON.stringify(accepted.content)).toBe(false);
      for (const id of participants) {
        const shell = yield* threads.getThreadShell(id);
        expect(shell?.archivedAt).not.toBeNull();
        expect(shell?.archivePending).toBeNull();
        expect(shell?.archivedWith?.threadId).toBe(rootId);
      }
      for (const id of [forkId, independentId])
        expect((yield* threads.getThreadShell(id))?.archivedAt).toBeNull();
    }).pipe(Effect.provide(testLayer)),
);

it.effect.each(["owner", "participant", "stale", "archived", "limited", "read-only"] as const)(
  "dismisses only the observed failed archive through MCP (%s)",
  (state) =>
    Effect.gen(function* () {
      const { store, now } = yield* seedFamily();
      const threads = yield* ThreadManagement.ThreadManagementService;
      const archiveCommandId = CommandId.make("archive-family:dismiss-attempt");
      const participants = [rootId, appId, nestedId, nativeId];
      for (const id of participants) {
        const { thread } = yield* threads.getThreadRecords(id, []);
        const failed = { threadId: rootId, commandId: archiveCommandId, status: "failed" as const };
        yield* store.apply({
          id: EventId.make(`dismiss-failed:${id}`),
          type: "thread.metadata-updated",
          threadId: id,
          occurredAt: now,
          payload: {
            ...thread,
            ...(state === "limited" && id === rootId
              ? { runtimeMode: "approval-required" as const }
              : {}),
            ...(state === "archived" && id === rootId
              ? { archivedAt: now, archivedWith: { threadId: rootId, commandId: archiveCommandId } }
              : {}),
            archivePending:
              id === rootId
                ? {
                    ...failed,
                    childDisposition: "stop_and_archive",
                    childThreadIds: participants.slice(1),
                    archiveThreadIds: participants,
                    promoteThreadIds: [],
                  }
                : failed,
          },
        });
      }
      const before = yield* Effect.forEach(participants, (id) => threads.getThreadRecords(id, []));
      const invocation =
        state === "limited" || state === "read-only"
          ? {
              ...clientScope,
              client: {
                ...clientScope.client!,
                access:
                  state === "limited" ? ("approval-required" as const) : ("read-only" as const),
              },
            }
          : clientScope;
      const result = yield* invoke(
        "t3_thread_organize",
        {
          threadId:
            state === "owner" || state === "limited" || state === "read-only" ? rootId : appId,
          action: "unarchive",
          expectedArchiveCommandId:
            state === "stale" ? CommandId.make("older-attempt") : archiveCommandId,
        },
        invocation,
      );
      if (state === "owner" || state === "participant") {
        expect(result.isError, JSON.stringify(result.content)).toBe(false);
        for (const previous of before) {
          const current = (yield* threads.getThreadRecords(previous.thread.id, [])).thread;
          expect(current).toEqual({
            ...previous.thread,
            archivePending: null,
            updatedAt: current.updatedAt,
          });
        }
      } else {
        expect(result.isError).toBe(true);
        expect(declaredFailure(result)).toMatchObject({
          code:
            state === "read-only"
              ? "capability_denied"
              : state === "limited"
                ? "runtime_mode_escalation_denied"
                : "orchestration_error",
        });
        if (state === "archived")
          expect(declaredFailure(result).message).toBe(
            "This thread family is already archived. Restore it from Settings > Archived threads.",
          );
        for (const previous of before)
          expect((yield* threads.getThreadRecords(previous.thread.id, [])).thread).toEqual(
            previous.thread,
          );
      }
      for (const id of [forkId, independentId]) {
        const shell = yield* threads.getThreadShell(id);
        expect(shell?.archivedAt).toBeNull();
        expect(shell?.archivePending ?? null).toBeNull();
      }
    }).pipe(Effect.provide(testLayer)),
);

it.effect.each(["dismissed", "newer-failed", "stopping", "explicit-stale"] as const)(
  "retains the participant's observed attempt when MCP retry sees %s on its owner",
  (state) =>
    Effect.gen(function* () {
      const { store, now } = yield* seedFamily();
      const threads = yield* ThreadManagement.ThreadManagementService;
      const attempt = CommandId.make("archive-family:observed-failure");
      const newerAttempt = CommandId.make("archive-family:newer-failure");
      const participants = [rootId, appId, nestedId, nativeId];
      for (const id of participants) {
        const { thread } = yield* threads.getThreadRecords(id, []);
        const failed = { threadId: rootId, commandId: attempt, status: "failed" as const };
        yield* store.apply({
          id: EventId.make(`retry-observed:${id}`),
          type: "thread.metadata-updated",
          threadId: id,
          occurredAt: now,
          payload: {
            ...thread,
            archivePending:
              id === rootId
                ? {
                    ...failed,
                    childDisposition: "stop_and_archive",
                    childThreadIds: participants.slice(1),
                    archiveThreadIds: participants,
                    promoteThreadIds: [],
                  }
                : failed,
          },
        });
      }
      let before = yield* Effect.forEach(participants, (id) => threads.getThreadRecords(id, []));
      let changed = false;
      let dispatched: OrchestrationV2ServerCommand | undefined;
      const retryThreads = ThreadManagement.ThreadManagementService.of({
        ...threads,
        getProjectThreadRecords: (input, fields, filter) =>
          Effect.gen(function* () {
            // The participant was already read. Another client changes the
            // owner before normalization finishes and archive is dispatched.
            if (input.threadId === rootId && !changed && state !== "explicit-stale") {
              changed = true;
              if (state === "dismissed")
                yield* threads.dispatch({
                  type: "thread.unarchive",
                  commandId: CommandId.make("archive-family:dismiss-before-retry"),
                  threadId: rootId,
                  expectedArchiveCommandId: attempt,
                });
              else {
                const { thread } = yield* threads.getThreadRecords(rootId, []);
                const plan = thread.archivePending;
                expect(plan !== null && plan !== undefined && "childThreadIds" in plan).toBe(true);
                yield* store.apply({
                  id: EventId.make(`retry-owner-changed:${state}`),
                  type: "thread.metadata-updated",
                  threadId: rootId,
                  occurredAt: now,
                  payload: {
                    ...thread,
                    archivePending: {
                      ...plan!,
                      commandId: state === "newer-failed" ? newerAttempt : attempt,
                      status: state === "stopping" ? "stopping" : "failed",
                    },
                  },
                });
              }
              before = yield* Effect.forEach(participants, (id) =>
                threads.getThreadRecords(id, []),
              );
            }
            return yield* threads.getProjectThreadRecords(input, fields, filter);
          }).pipe(Effect.orDie),
        dispatch: (command) => {
          dispatched = command;
          return threads.dispatch(command);
        },
      });
      const retryLayer = layerThreadToolkit.pipe(
        Layer.provide(layerWithoutWorktree),
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(Layer.succeed(ThreadManagement.ThreadManagementService, retryThreads)),
        Layer.provide(NodeCrypto.layer),
      );
      const result = yield* invoke(
        "t3_thread_organize",
        {
          threadId: appId,
          action: "archive",
          childDisposition: "stop_and_archive",
          expectedChildThreadIds: participants.slice(1),
          ...(state === "explicit-stale" ? { expectedArchiveCommandId: newerAttempt } : {}),
        },
        clientScope,
      ).pipe(
        Effect.provideService(ThreadManagement.ThreadManagementService, retryThreads),
        Effect.provide(retryLayer),
      );
      expect(result.isError).toBe(true);
      expect(declaredFailure(result)).toMatchObject({
        code: "orchestration_error",
        message:
          state === "stopping"
            ? "This conversation is stopping before it is archived. Wait for the archive to finish."
            : "This failed archive changed. Review the conversation before retrying it.",
      });
      expect(dispatched).toMatchObject({
        type: "thread.archive",
        threadId: rootId,
        expectedArchiveCommandId: state === "explicit-stale" ? newerAttempt : attempt,
      });
      for (const previous of before)
        expect((yield* threads.getThreadRecords(previous.thread.id, [])).thread).toEqual(
          previous.thread,
        );
    }).pipe(Effect.provide(threadsLayer)),
);

it.effect("requires fresh family inspection when a nested child is added", () =>
  Effect.gen(function* () {
    const { store, now, child } = yield* seedFamily();
    const first = yield* decodeFamily(
      (yield* invoke("t3_thread_archive_family", { threadId: rootId }, clientScope))
        .structuredContent,
    );
    const lateId = ThreadId.make("archive-family:late-child");
    yield* store.apply({
      id: EventId.make("create:late-child"),
      type: "thread.created",
      threadId: lateId,
      occurredAt: now,
      payload: child(lateId, appId),
    });
    const stale = yield* invoke(
      "t3_thread_organize",
      {
        threadId: rootId,
        action: "archive",
        childDisposition: "archive_if_idle",
        expectedChildThreadIds: first.childThreadIds,
      },
      clientScope,
    );
    expect(declaredFailure(stale)).toMatchObject({
      code: "orchestration_error",
      message: "The conversation family changed. Review the archive confirmation again.",
    });
    const fresh = yield* decodeFamily(
      (yield* invoke("t3_thread_archive_family", { threadId: rootId }, clientScope))
        .structuredContent,
    );
    expect(fresh.childThreadIds.toSorted()).toEqual([...first.childThreadIds, lateId].toSorted());
    const threads = yield* ThreadManagement.ThreadManagementService;
    for (const id of [rootId, ...fresh.childThreadIds])
      expect((yield* threads.getThreadShell(id))?.archivedAt).toBeNull();
    const accepted = yield* invoke(
      "t3_thread_organize",
      {
        threadId: rootId,
        action: "archive",
        childDisposition: "archive_if_idle",
        expectedChildThreadIds: fresh.childThreadIds,
      },
      clientScope,
    );
    expect(accepted.isError).toBe(false);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("refuses read-only family inspection before activity repair", () =>
  Effect.gen(function* () {
    yield* seedFamily();
    const readOnly = {
      ...clientScope,
      client: {
        sessionId: "archive-family:client",
        label: "Test client",
        access: "read-only" as const,
      },
    };
    for (const tool of ["t3_thread_archive_family", "t3_thread_organize"] as const) {
      const refused = yield* invoke(
        tool,
        tool === "t3_thread_archive_family"
          ? { threadId: rootId }
          : { threadId: rootId, action: "archive", childDisposition: "archive_if_idle" },
        readOnly,
      );
      expect(declaredFailure(refused)).toMatchObject({ code: "capability_denied" });
    }
    const threads = yield* ThreadManagement.ThreadManagementService;
    expect((yield* threads.getThreadShell(rootId))?.archivedAt).toBeNull();
  }).pipe(Effect.provide(testLayer)),
);

it.effect.each(["missing", "capability", "no-target"] as const)(
  "refuses an unavailable archive family (%s)",
  (kind) =>
    Effect.gen(function* () {
      yield* seedFamily();
      const invocation =
        kind === "capability" ? { ...clientScope, capabilities: new Set<never>() } : clientScope;
      const result = yield* invoke(
        "t3_thread_archive_family",
        kind === "missing"
          ? { threadId: ThreadId.make("archive-family:missing") }
          : kind === "capability"
            ? { threadId: rootId }
            : {},
        invocation,
      );
      expect(declaredFailure(result)).toMatchObject({
        code:
          kind === "missing"
            ? "thread_not_found"
            : kind === "capability"
              ? "capability_denied"
              : "target_required",
      });
    }).pipe(Effect.provide(testLayer)),
);

it("queueEntry cuts queued text at a whole grapheme", () => {
  const runId = RunId.make("run-1");
  const entry = (text: string) =>
    queueEntry(
      {
        runs: [{ id: runId, status: "queued", userMessageId: MessageId.make("message-1") }],
        messages: [{ id: MessageId.make("message-1"), text }],
      } as unknown as Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
      runId,
      1000,
    );

  expect(entry(`${"a".repeat(999)}🇺🇸`)).toMatchObject({ text: "a".repeat(999), truncated: true });
  expect(entry(`${"a".repeat(999)}ကါ`)).toMatchObject({ text: "a".repeat(999), truncated: true });
  expect(entry("a".repeat(1000))).toMatchObject({ text: "a".repeat(1000), truncated: false });
});

it("normalizeAnswerKeys unwraps a quoted key only when it uniquely matches a question id", () => {
  expect(normalizeAnswerKeys({ '"0"': "Allow" }, new Set(["0"]))).toEqual({ "0": "Allow" });

  const withQuotes = 'Should I update "fs_backend.py"?';
  expect(
    normalizeAnswerKeys({ [JSON.stringify(withQuotes)]: "Yes" }, new Set([withQuotes])),
  ).toEqual({ [withQuotes]: "Yes" });
  expect(normalizeAnswerKeys({ [`"${withQuotes}"`]: "Yes" }, new Set([withQuotes]))).toEqual({
    [withQuotes]: "Yes",
  });

  for (const [answers, ids] of [
    [{ '"0"': "Literal" }, ['"0"']],
    [{ "0": "Direct", '"0"': "Quoted" }, ["0"]],
    [{ '"a\\"b"': "First", '"a"b"': "Second" }, ['a"b']],
    [{ '"99"': "Unknown" }, ["0"]],
  ] as const) {
    expect(normalizeAnswerKeys(answers, new Set(ids))).toBe(answers);
  }
});

it.effect("t3_queue edit keeps the context a person attached to the waiting message", () => {
  const instanceId = ProviderInstanceId.make("codex");
  const model = "gpt-5";
  const adapter = McpToolkitSupport.makeScriptedProviderAdapter({
    instanceId,
    driver: ProviderDriverKind.make("codex"),
    model,
    cwd: process.cwd(),
    capabilities: CodexProviderCapabilities,
    turns: [],
  });
  const layerDependencies = Layer.mergeAll(
    McpToolkitSupport.makeMcpTestBaseLayer({
      name: "mcp-queue-edit",
      adapterRegistry: ProviderAdapterRegistry.layerSingle(adapter),
    }),
    ProviderRegistryMock.layer([]),
    Layer.succeed(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("env-local"),
      requestNamespace: "client:queue-edit",
      thread: undefined,
      client: { sessionId: "queue-edit", label: "Test", access: "full-access" as const },
      issuedAt: 0,
      capabilities: new Set(["orchestration" as const]),
    }),
  );
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const toolkit = yield* ThreadToolkit;
    const threadId = ThreadId.make("thread:queue-edit");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create"),
      threadId,
      projectId: ProjectId.make("project:queue-edit"),
      title: "Queue edit",
      modelSelection: { instanceId, model },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    const terminal = (id: string) =>
      ({
        version: 1,
        kind: "terminal",
        contextId: ComposerContextId.make(id),
        label: id,
        terminalId: id,
        terminalLabel: id,
        lineStart: 1,
        lineEnd: 1,
        text: `${id} failed`,
      }) as const;
    const [build, tests] = ["build", "tests"].map(
      (id) => `[${id}](t3-context://v1/terminal/${id})`,
    );
    for (const [id, text] of [
      ["active", "Work"],
      [
        "waiting",
        `Fix ${build} and ${tests} on [vps](t3-context://v1/environment/vps), then ${build} again`,
      ],
    ] as const) {
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`send:${id}`),
        threadId,
        messageId: MessageId.make(id),
        text,
        attachments: [],
        // A record whose link was already gone from the text stays out.
        context: {
          version: 1,
          records: [
            ...["build", "tests", "removed"].map(terminal),
            {
              version: 1,
              kind: "environment",
              contextId: ComposerContextId.make("vps"),
              label: "vps",
              environmentId: EnvironmentId.make("vps"),
            },
          ],
        },
        dispatchMode: { type: id === "active" ? "start_immediately" : "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
    }
    const { runs } = yield* orchestrator.getThreadProjection(threadId);
    const queuedRunId = runs.find((run) => run.userMessageId === "waiting")!.id;
    const edit = Effect.fnUntraced(function* (text: string) {
      yield* toolkit
        .handle("t3_queue", { action: "edit", threadId, queuedRunId, text })
        .pipe(Stream.unwrap, Stream.runDrain);
      const { messages } = yield* orchestrator.getThreadProjection(threadId);
      return messages.find((message) => message.id === "waiting")!.text;
    });

    // The machine is a word of the old sentence, so it stays out.
    expect(yield* edit("Run the tests")).toBe(`Run the tests\n\n${build} ${tests}`);
    expect(yield* edit(`Fix ${tests} first`)).toBe(`Fix ${tests} first\n\n${build}`);
    expect(yield* edit(`${build}, then ${tests}`)).toBe(`${build}, then ${tests}`);
    // An empty edit stays refused instead of sending the links alone.
    expect(yield* edit(" ")).toBe(`${build}, then ${tests}`);
    // Compaction runs only when the command is the whole text.
    expect(yield* edit("/compact")).toBe("/compact");
  }).pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(layerHandlers).pipe(Layer.provideMerge(layerDependencies)),
    ),
  );
});
