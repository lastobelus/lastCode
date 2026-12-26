import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it, vi } from "@effect/vitest";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  CommandId,
  MessageId,
  ProjectId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { UpdateDrainRequestId, UpdateDrainTargetVersion } from "@t3tools/contracts/updateDrain";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ServerConfig from "../config.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as UpdateDrainRepository from "../persistence/UpdateDrainRepository.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as UpdateDrain from "../updateDrain/UpdateDrain.ts";
import * as UpdateDrainAdmission from "../updateDrain/UpdateDrainAdmission.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import {
  approveLayoutCommands,
  layerTaskFoldersWithGit,
  type TaskFoldersTestState,
} from "../workspace/TaskFolders.testkit.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as RuntimeLayer from "./runtimeLayer.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ThreadLaunch from "./ThreadLaunchService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { ThreadReadAuthorization } from "./ThreadReadAuthorization.ts";
import * as WorkspaceAcquisitionTestkit from "../workspace/WorkspaceAcquisition.testkit.ts";
import * as WorktreeSuspensionRegistryTestkit from "../workspace/WorktreeSuspensionRegistry.testkit.ts";

const isDispatchError = Schema.is(Orchestrator.OrchestratorDispatchError);
const isThreadLaunchError = Schema.is(ThreadLaunch.ThreadLaunchError);
const isProviderInstanceDisabled = Schema.is(
  ThreadManagement.ThreadManagementProviderInstanceDisabledError,
);
const projectId = ProjectId.make("project:launch-test");
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.1-codex",
} as const;

const codexAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
  instanceId: modelSelection.instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("provider execution is disabled in launch tests"),
};

interface LaunchFixtureOptions {
  readonly workspaceRoot: string;
  readonly withUpdateDrain?: boolean;
  readonly createWorktree?: GitWorkflow.GitWorkflowService["Service"]["createWorktree"];
  readonly renameBranch?: GitWorkflow.GitWorkflowService["Service"]["renameBranch"];
  readonly removeWorktree?: GitWorkflow.GitWorkflowService["Service"]["removeWorktree"];
  readonly runSetup?: ProjectSetupScriptRunner.ProjectSetupScriptRunner["Service"]["runForThread"];
  readonly taskFolders?: Layer.Layer<TaskFolders.TaskFolders>;
  readonly managedFolders?: Layer.Layer<ManagedProjectFolders.ManagedProjectFolders>;
  readonly generateBranchName?: TextGeneration.TextGeneration["Service"]["generateBranchName"];
  readonly serverSettings?: Parameters<typeof ServerSettings.layerTest>[0];
}

const makeLaunchFixture = (options: LaunchFixtureOptions) => {
  const project = {
    id: projectId,
    title: "Project",
    workspaceRoot: options.workspaceRoot,
    repositoryIdentity: null,
    faviconPath: null,
    defaultModelSelection: modelSelection,
    defaultThreadEnvMode: null,
    scripts: [],
    trackedFolders: [],
    pinnedAt: null,
    archivedAt: null,
    createdAt: "2026-06-20T00:00:00.000Z",
    updatedAt: "2026-06-20T00:00:00.000Z",
    deletedAt: null,
  } as const;

  const setupCalls: Array<ProjectSetupScriptRunner.ProjectSetupScriptRunnerInput> = [];
  const runSetup = vi.fn<
    ProjectSetupScriptRunner.ProjectSetupScriptRunner["Service"]["runForThread"]
  >(options.runSetup ?? (() => Effect.succeed({ status: "no-script" as const })));
  const layerDb = SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer));
  const renameBranch = vi.fn<GitWorkflow.GitWorkflowService["Service"]["renameBranch"]>(
    options.renameBranch ?? ((input) => Effect.succeed({ branch: input.newBranch })),
  );
  const removeWorktree = vi.fn<GitWorkflow.GitWorkflowService["Service"]["removeWorktree"]>(
    options.removeWorktree ?? (() => Effect.void),
  );
  const admissionLayer = UpdateDrainAdmission.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer)),
        EffectOutbox.layer,
        UpdateDrain.layer.pipe(Layer.provide(UpdateDrainRepository.layer)),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
          pendingExecution: Effect.succeed([]),
        }),
        Layer.mock(TerminalManager.TerminalManager)({ refreshMetadata: Effect.succeed([]) }),
      ),
    ),
    Layer.provide(layerDb),
    Layer.orDie,
  );
  const base = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "t3-launch-test-",
    name: "thread-launch",
    baseDir: options.workspaceRoot,
    databaseLayer: layerDb,
    ...(options.withUpdateDrain ? { admissionLayer } : {}),
    adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([codexAdapter]),
    ...(options.serverSettings === undefined ? {} : { settings: options.serverSettings }),
  });
  const overrides = Layer.mergeAll(
    options.withUpdateDrain
      ? Layer.effect(
          GitWorkflow.GitWorkflowService,
          Effect.map(GitWorkflow.GitWorkflowService, (workflow) => ({
            ...workflow,
            createWorktree:
              options.createWorktree ??
              ((input) =>
                Effect.succeed({
                  worktree: {
                    path: "/repo-worktrees/feature",
                    refName: input.newRefName ?? input.refName,
                    headSha: "abc",
                  },
                })),
            renameBranch,
            removeWorktree,
          })),
        )
      : Layer.empty,
    Layer.effect(
      ProjectService.ProjectService,
      Effect.map(ProjectService.ProjectService, (service) =>
        ProjectService.ProjectService.of({
          ...service,
          getById: (id) => Effect.succeed(id === projectId ? Option.some(project) : Option.none()),
          getByWorkspaceRoot: () => Effect.succeedSome(project),
        }),
      ),
    ),
    Layer.succeed(
      ProjectSetupScriptRunner.ProjectSetupScriptRunner,
      ProjectSetupScriptRunner.ProjectSetupScriptRunner.of({
        runForThread: (input) => {
          setupCalls.push(input);
          return runSetup(input);
        },
      }),
    ),
    Layer.effect(
      TextGeneration.TextGeneration,
      Effect.map(TextGeneration.TextGeneration, (service) =>
        TextGeneration.TextGeneration.of({
          ...service,
          generateThreadTitle: () => Effect.succeed({ title: "Generated title" }),
          generateBranchName:
            options.generateBranchName ?? (() => Effect.succeed({ branch: "generated-branch" })),
        }),
      ),
    ),
    options.taskFolders ??
      layerTaskFoldersWithGit({
        workspaceRoot: options.workspaceRoot,
        trackedFolders: [],
        thread: null,
      }).pipe(Layer.orDie),
    options.managedFolders ??
      Layer.effect(
        ManagedProjectFolders.ManagedProjectFolders,
        Effect.map(ManagedProjectFolders.ManagedProjectFolders, (service) =>
          ManagedProjectFolders.ManagedProjectFolders.of({
            ...service,
            scratchRoot: Effect.succeedNone,
            settledScratchRoot: Effect.succeedNone,
            isScratchProject: () => Effect.succeed(false),
            folderForThread: () => Effect.succeedNone,
            namedProjectsRoot: "/projects",
          }),
        ),
      ),
  ).pipe(
    Layer.provideMerge(base),
    Layer.provideMerge(
      Layer.merge(WorkspaceAcquisitionTestkit.layer, WorktreeSuspensionRegistryTestkit.layer),
    ),
  );
  const layerLaunch = Layer.merge(
    Layer.fresh(ThreadLaunch.layer),
    RuntimeLayer.layerEventSink,
  ).pipe(Layer.provideMerge(overrides));
  return {
    setupCalls,
    runSetup,
    admissionLayer,
    renameBranch,
    removeWorktree,
    layer: Layer.merge(layerLaunch, EffectOutbox.layer.pipe(Layer.provide(overrides))),
  };
};

const makeGitRepo = Effect.fn("launchTest.makeGitRepo")(function* (prefix: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const tmp = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix }));
  const repo = path.join(tmp, "repo");
  yield* fs.makeDirectory(repo);
  for (const args of [
    ["init", "-b", "main"],
    ["config", "user.email", "launch@example.test"],
    ["config", "user.name", "Launch"],
    ["commit", "--allow-empty", "-m", "initial"],
  ]) {
    yield* git.execute({ operation: "launch-test", cwd: repo, args });
  }
  return { tmp, repo, git };
});

const withGitRepo = <A, E>(
  prefix: string,
  run: (ctx: {
    readonly tmp: string;
    readonly repo: string;
    readonly git: GitVcsDriver.GitVcsDriver["Service"];
  }) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
) =>
  Effect.gen(function* () {
    const ctx = yield* makeGitRepo(prefix);
    return yield* run(ctx);
  }).pipe(
    Effect.provide(
      GitVcsDriver.layer.pipe(
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix })),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
    Effect.scoped,
  );

interface LaunchInputFixture {
  readonly command: string;
  readonly thread?: string;
  readonly message?: string;
  readonly workspace?: ThreadLaunch.ThreadLaunchInput["workspaceStrategy"];
}

function launchInput(
  options: LaunchInputFixture & { readonly thread: string },
): ThreadLaunch.ThreadLaunchInput & { readonly threadId: ThreadId };
function launchInput(options: LaunchInputFixture): ThreadLaunch.ThreadLaunchInput;
function launchInput(options: LaunchInputFixture): ThreadLaunch.ThreadLaunchInput {
  return {
    commandId: CommandId.make(options.command),
    ...(options.thread === undefined ? {} : { threadId: ThreadId.make(options.thread) }),
    projectId,
    title: "New thread",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    workspaceStrategy: options.workspace ?? { type: "root" },
    ...(options.message === undefined
      ? {}
      : {
          initialMessage: {
            messageId: MessageId.make(`${options.command}:message`),
            text: options.message,
            attachments: [],
          },
        }),
    createdBy: "user",
    creationSource: "web",
  };
}

const preparationSettled = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const initial = yield* threads.getThreadProjection(threadId);
    const initialStatus = initial.runs[0]?.status;
    if (
      initialStatus === "starting" ||
      initialStatus === "failed" ||
      initialStatus === "cancelled"
    ) {
      return initial;
    }
    yield* threads.streamStoredEventsFrom({ threadId }).pipe(
      Stream.filter((stored) => {
        if (stored.event.type !== "run.updated") return false;
        const status = stored.event.payload.status;
        return status === "starting" || status === "failed" || status === "cancelled";
      }),
      Stream.take(1),
      Stream.runDrain,
    );
    return yield* threads.getThreadProjection(threadId);
  });

it.live("bounds concurrent first launches to one thread per command and replays idempotently", () =>
  withGitRepo("launch-concurrent-", ({ repo }) =>
    Effect.gen(function* () {
      const setupEntered = yield* Deferred.make<void>();
      const allowSetup = yield* Deferred.make<void>();
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        runSetup: () =>
          Deferred.succeed(setupEntered, undefined).pipe(
            Effect.andThen(Deferred.await(allowSetup)),
            Effect.as({ status: "no-script" as const }),
          ),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const reviewPullRequest = {
          host: "github.com",
          repository: "acme/app",
          number: 42,
          url: "https://github.com/acme/app/pull/42",
        };
        const request = {
          reviewPullRequest,
          ...launchInput({
            command: "command:launch:concurrent",
            message: "Race me",
            workspace: { type: "worktree", baseRef: "main" },
          }),
        };
        const results = yield* Effect.all(
          [launches.launch(request).pipe(Effect.exit), launches.launch(request).pipe(Effect.exit)],
          { concurrency: "unbounded" },
        );
        const winner = results.find(Exit.isSuccess);
        assert.isDefined(winner);
        const threadId = winner!.value.threadId;
        for (const result of results) {
          if (Exit.isSuccess(result)) {
            assert.equal(result.value.threadId, threadId);
            continue;
          }
          const error = Cause.findErrorOption(result.cause).pipe(Option.getOrThrow);
          assert.equal(error._tag, "ThreadLaunchError");
          const retried = yield* launches.launch(request);
          assert.equal(retried.threadId, threadId);
        }

        const replayed = yield* launches.launch(request);
        assert.equal(replayed.threadId, threadId);

        const listed = yield* threads.listProjectThreads({
          projectId,
          includeSubagents: false,
        });
        assert.equal(listed.length, 1);
        const projection = yield* threads.getThreadProjection(threadId);
        assert.deepEqual(projection.thread.pullRequests, [
          {
            ...reviewPullRequest,
            source: "agent",
            reviewTarget: true,
            linkedAt: DateTime.formatIso(projection.thread.createdAt),
            snapshot: null,
            stack: null,
          },
        ]);
        assert.equal(projection.messages.length, 1);
        assert.equal(projection.runs.length, 1);
        yield* Deferred.await(setupEntered);
        assert.equal(fixture.setupCalls.length, 1);
        yield* Deferred.succeed(allowSetup, undefined);
        const settled = yield* preparationSettled(threadId);
        assert.equal(settled.runs[0]?.status, "starting");
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live(
  "a client without a base can launch in a plain folder but must choose a branch in a Git repository",
  () =>
    withGitRepo("launch-check-project-", ({ tmp, repo }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const plain = (yield* Path.Path).join(tmp, "plain");
        yield* fs.makeDirectory(plain);
        const request = { projectId, workspaceStrategy: { type: "worktree" } } as const;
        const resolve = Effect.flatMap(ThreadLaunch.ThreadLaunchService, (launches) =>
          launches.resolveClientWorkspaceStrategy(request),
        );
        assert.deepEqual(
          yield* resolve.pipe(Effect.provide(makeLaunchFixture({ workspaceRoot: plain }).layer)),
          { type: "root" },
        );
        const error = yield* resolve.pipe(
          Effect.provide(makeLaunchFixture({ workspaceRoot: repo }).layer),
          Effect.flip,
        );
        assert.instanceOf(error, ThreadLaunch.ThreadLaunchBaseRefRequiredError);
        const selected = yield* Effect.flatMap(ThreadLaunch.ThreadLaunchService, (launches) =>
          launches.resolveClientWorkspaceStrategy({
            projectId,
            workspaceStrategy: {
              type: "worktree",
              plainProjectBaseRef: "release",
              repositories: [{ path: repo }],
            },
          }),
        ).pipe(Effect.provide(makeLaunchFixture({ workspaceRoot: tmp }).layer));
        assert.deepEqual(selected, {
          type: "worktree",
          baseRef: "release",
          repositories: [{ path: repo }],
        });
      }),
    ),
);

it.live("an agent's launch never starts work above the modes it asks for", () =>
  withGitRepo("launch-mode-ceiling-", ({ repo }) => {
    const fixture = makeLaunchFixture({ workspaceRoot: repo });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const created = yield* launches.launch(
        launchInput({ command: "command:launch:narrowed-retry", thread: "thread:narrowed" }),
      );
      const failed = yield* launches
        .launch({
          ...launchInput({
            command: "command:launch:narrowed-retry",
            thread: "thread:narrowed",
            message: "Run this",
          }),
          runtimeMode: "approval-required",
          interactionMode: "plan",
          createdBy: "agent",
          creationSource: "mcp",
        })
        .pipe(Effect.flip);
      assert.equal(failed._tag, "ThreadLaunchError");
      if (failed._tag === "ThreadLaunchError") {
        assert.equal(failed.operation, "dispatch-message");
      }
      const projection = yield* threads.getThreadProjection(created.threadId);
      assert.equal(projection.runs.length, 0);
      assert.equal(projection.messages.length, 0);
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.live("a run asked for a result stores what its agent submits once it fits the schema", () =>
  withGitRepo("launch-output-schema-", ({ repo }) => {
    const fixture = makeLaunchFixture({ workspaceRoot: repo, runSetup: () => Effect.never });
    const outputSchema = {
      type: "object",
      properties: { verdict: { enum: ["merge", "fix-first"] } },
      required: ["verdict"],
    };
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const input = launchInput({
        command: "command:output:launch",
        thread: "thread:output",
        message: "Review it",
        workspace: { type: "worktree", baseRef: "main" },
      });
      const launched = yield* launches.launch({
        ...input,
        initialMessage: { ...input.initialMessage!, outputSchema },
      });
      const submit = (command: string, json: string) =>
        threads.submitRunOutput({
          threadId: launched.threadId,
          commandId: CommandId.make(command),
          json,
        });

      const rejected = yield* submit("command:output:bad", '{"verdict":"maybe"}').pipe(Effect.flip);
      assert.equal(rejected._tag, "ThreadManagementRunOutputRejectedError");
      const unparsed = yield* submit("command:output:text", "merge").pipe(Effect.flip);
      assert.include(unparsed.message, "not valid JSON");

      const accepted = yield* submit("command:output:good", '{"verdict":"merge","note":"kept"}');
      const stored = (yield* threads.getThreadProjection(launched.threadId)).runs.find(
        (run) => run.id === accepted.runId,
      );
      assert.deepStrictEqual(stored?.outputSchema, outputSchema);
      assert.deepStrictEqual(stored?.output?.value, { verdict: "merge", note: "kept" });

      // Asking for a structured result queues instead of steering into an active run.
      const next = yield* threads.sendToThread({
        projectId,
        commandId: CommandId.make("command:output:next"),
        threadId: launched.threadId,
        messageId: MessageId.make("message:output:next"),
        text: "Review it again",
        attachments: [],
        mode: "steer",
        outputSchema,
        createdBy: "agent",
        creationSource: "mcp",
      });
      assert.equal(next.delivery, "queued");
      assert.deepStrictEqual(next.run.outputSchema, outputSchema);
      assert.isUndefined(next.run.output);

      const unusable = yield* threads
        .sendToThread({
          projectId,
          commandId: CommandId.make("command:output:unusable"),
          threadId: launched.threadId,
          messageId: MessageId.make("message:output:unusable"),
          text: "Review it again",
          attachments: [],
          mode: "queue",
          outputSchema: { $ref: "#/$defs/Missing" },
          createdBy: "agent",
          creationSource: "mcp",
        })
        .pipe(Effect.result);
      assert.isTrue(Result.isFailure(unusable));
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.live(
  "a worktree launch runs setup scripts and layout commands only with full-access permission",
  () =>
    withGitRepo("launch-layout-auth-", ({ tmp, repo }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const ran = path.join(tmp, "ran");
        yield* fs.writeFileString(
          path.join(repo, "t3.json"),
          JSON.stringify({
            worktreeLayout: {
              create: `echo create >> "${ran}" && git worktree add -q -b "$T3_WORKTREE_BRANCH" "$T3_WORKTREE_PROJECT_PATH"`,
            },
          }),
        );
        const state: TaskFoldersTestState = {
          workspaceRoot: repo,
          trackedFolders: [],
          thread: null,
        };
        const layerGit = GitVcsDriver.layer.pipe(
          Layer.provideMerge(ServerConfig.layerTest(repo, { prefix: "t3-launch-layout-" })),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const layerTaskFolders = layerTaskFoldersWithGit(state).pipe(
          Layer.provide(layerGit),
          Layer.provide(
            Layer.merge(WorkspaceAcquisitionTestkit.layer, WorktreeSuspensionRegistryTestkit.layer),
          ),
          Layer.orDie,
        );
        const readRan = fs.readFileString(ran).pipe(Effect.orElseSucceed(() => ""));

        yield* Effect.gen(function* () {
          yield* approveLayoutCommands;
          const fixture = makeLaunchFixture({
            workspaceRoot: repo,
            taskFolders: Layer.succeed(TaskFolders.TaskFolders, yield* TaskFolders.TaskFolders),
          });
          yield* Effect.gen(function* () {
            const launches = yield* ThreadLaunch.ThreadLaunchService;
            const threads = yield* ThreadManagement.ThreadManagementService;

            // Link below full access is refused before running the layout command.
            const limitedLink = yield* launches.launch({
              ...launchInput({
                command: "launch:limited-link",
                thread: "thread:limited-link",
                message: "Start",
                workspace: { type: "worktree", baseRef: "main", branch: "feature/limited-link" },
              }),
              createdBy: "agent",
              creationSource: "mcp",
              linkOrigin: {
                sessionId: "mcp-session:linked",
                label: "Linked laptop",
                access: "auto-accept-edits",
              },
            });
            const limitedResult = yield* preparationSettled(limitedLink.threadId);
            assert.equal(limitedResult.runs[0]?.status, "failed");
            assert.isNull(limitedResult.thread.worktreePath);
            assert.equal(yield* readRan, "");

            // Agent asker below full access is also refused even when requesting full-access child.
            const askerId = ThreadId.make("thread:asker-auto");
            yield* threads.dispatch({
              type: "thread.create",
              commandId: CommandId.make("asker:auto"),
              threadId: askerId,
              projectId,
              title: "Asker",
              modelSelection,
              runtimeMode: "auto",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdBy: "user",
              creationSource: "web",
            });
            const belowInput = launchInput({
              command: "launch:below-asker",
              thread: "thread:below-asker",
              message: "Start",
              workspace: { type: "worktree", baseRef: "main", branch: "feature/below-asker" },
            });
            const below = yield* launches.launch({
              ...belowInput,
              initialMessage: { ...belowInput.initialMessage!, senderThreadId: askerId },
              createdBy: "agent",
              creationSource: "mcp",
            });
            assert.equal((yield* preparationSettled(below.threadId)).runs[0]?.status, "failed");
            assert.equal(yield* readRan, "");

            // Full-access link runs both the approved layout command and setup script.
            const full = yield* launches.launch({
              ...launchInput({
                command: "launch:full",
                thread: "thread:full",
                message: "Start",
                workspace: { type: "worktree", baseRef: "main", branch: "feature/full" },
              }),
              createdBy: "agent",
              creationSource: "mcp",
              linkOrigin: {
                sessionId: "mcp-session:linked",
                label: "Linked laptop",
                access: "full-access",
              },
            });
            const fullSettled = yield* preparationSettled(full.threadId);
            assert.equal(fullSettled.runs[0]?.status, "starting");
            assert.equal(yield* readRan, "create\n");
            assert.equal(fixture.setupCalls.length, 1);
          }).pipe(Effect.provide(fixture.layer));
        }).pipe(Effect.provide(layerTaskFolders));
      }),
    ),
);

it.live("a plain worktree checkout skips project setup scripts for links below full access", () =>
  withGitRepo("launch-plain-setup-auth-", ({ repo }) => {
    const fixture = makeLaunchFixture({ workspaceRoot: repo });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const limited = yield* launches.launch({
        ...launchInput({
          command: "launch:plain-limited",
          thread: "thread:plain-limited",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main", branch: "feature/plain-limited" },
        }),
        createdBy: "agent",
        creationSource: "mcp",
        linkOrigin: {
          sessionId: "mcp-session:linked",
          label: "Linked laptop",
          access: "auto-accept-edits",
        },
      });
      assert.equal((yield* preparationSettled(limited.threadId)).runs[0]?.status, "starting");
      assert.equal(fixture.setupCalls.length, 0);

      const full = yield* launches.launch({
        ...launchInput({
          command: "launch:plain-full",
          thread: "thread:plain-full",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main", branch: "feature/plain-full" },
        }),
        createdBy: "agent",
        creationSource: "mcp",
        linkOrigin: {
          sessionId: "mcp-session:linked",
          label: "Linked laptop",
          access: "full-access",
        },
      });
      assert.equal((yield* preparationSettled(full.threadId)).runs[0]?.status, "starting");
      assert.equal(fixture.setupCalls.length, 1);
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.live(
  "cancels tracked worktree setup before provider work is released and cleans up the worktree",
  () =>
    withGitRepo("launch-cancel-setup-", ({ repo, git }) =>
      Effect.gen(function* () {
        const setupEntered = yield* Deferred.make<void>();
        const fixture = makeLaunchFixture({
          workspaceRoot: repo,
          runSetup: () =>
            Deferred.succeed(setupEntered, undefined).pipe(Effect.andThen(Effect.never)),
        });
        yield* Effect.gen(function* () {
          const launches = yield* ThreadLaunch.ThreadLaunchService;
          const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
          const threads = yield* ThreadManagement.ThreadManagementService;
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const input = launchInput({
            command: "command:launch:cancel-setup",
            thread: "thread:cancel-setup",
            message: "Start",
            workspace: { type: "worktree", baseRef: "main" },
          });
          const launched = yield* launches.launch(input);
          yield* Deferred.await(setupEntered);
          assert.equal((yield* tracker.get(launched.threadId))?.phase, "running");
          assert.isTrue(yield* tracker.cancel(launched.threadId));
          assert.equal((yield* tracker.get(launched.threadId))?.phase, "cancelled");
          const projection = yield* threads.getThreadProjection(launched.threadId);
          assert.equal(projection.runs[0]?.status, "failed");
          assert.isNull(projection.thread.worktreePath);
          assert.isEmpty(
            yield* outbox.listByCommandId(CommandId.make(`${input.commandId}:release`)),
          );
          assert.notInclude(yield* git.listLocalBranchNames(repo), "generated-branch");
        }).pipe(Effect.provide(fixture.layer));
      }),
    ),
);

it.live.each([
  // The agent already works in the worktree, so its packages must still finish installing.
  {
    name: "leaves a background setup script running",
    holdsAgent: false,
    expected: { phase: "done", script: "done", keepsWorktree: true },
  },
  {
    name: "cancels a setup script the agent waits for",
    holdsAgent: true,
    expected: { phase: "cancelled", script: "skipped", keepsWorktree: false },
  },
])("Stop $name", ({ holdsAgent, expected }) =>
  withGitRepo("launch-stop-setup-", ({ repo }) =>
    Effect.gen(function* () {
      const scriptStarted = yield* Deferred.make<void>();
      const scriptExited = yield* Deferred.make<void>();
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        runSetup: ({ worktreePath }) =>
          Effect.succeed({
            status: "started" as const,
            scriptId: "install",
            scriptName: "Install",
            scriptCommand: "npm install",
            terminalId: "setup-install",
            cwd: worktreePath,
            async: !holdsAgent,
            completion: Deferred.succeed(scriptStarted, undefined).pipe(
              Effect.andThen(Deferred.await(scriptExited)),
              Effect.as({ exitCode: 0, durationMs: 0 }),
            ),
          }),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const { threadId, projection } = yield* launches.launch(
          launchInput({
            command: "command:launch:stop-setup",
            thread: "thread:stop-setup",
            message: "Start",
            workspace: { type: "worktree", baseRef: "main" },
          }),
        );
        yield* Deferred.await(scriptStarted);
        if (!holdsAgent) {
          assert.equal((yield* preparationSettled(threadId)).runs[0]?.status, "starting");
        }
        yield* threads.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("command:stop-setup"),
          threadId,
          runId: projection.runs[0]!.id,
        });
        yield* threads.streamStoredEventsFrom({ threadId }).pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "run.updated" &&
              (event.payload.status === "interrupted" || event.payload.status === "cancelled"),
          ),
          Stream.runHead,
        );
        if (!holdsAgent) yield* Deferred.succeed(scriptExited, undefined);
        const setup = yield* tracker.stream({ threadId }).pipe(
          Stream.filter((snapshot) => snapshot !== null && snapshot.phase !== "running"),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        yield* tracker.awaitWorkspaceRelease(threadId);
        const { thread } = yield* threads.getThreadProjection(threadId);
        assert.deepEqual(
          {
            phase: setup!.phase,
            script: setup!.stages.find((stage) => stage.id === "setup-script")!.status,
            keepsWorktree: thread.worktreePath !== null,
          },
          expected,
        );
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

const launchInExistingTaskFolder = <E>(
  prefix: string,
  run: (folder: {
    readonly projectPath: string;
    readonly api: string;
    readonly branch: string;
    readonly current: (cwd: string) => Effect.Effect<string>;
  }) => Effect.Effect<
    void,
    E,
    ThreadLaunch.ThreadLaunchService | ThreadManagement.ThreadManagementService
  >,
) =>
  withGitRepo(prefix, ({ repo, git }) =>
    Effect.gen(function* () {
      yield* git.execute({ operation: "launch-test", cwd: repo, args: ["clone", repo, "api"] });
      const fixture = makeLaunchFixture({ workspaceRoot: repo });
      yield* Effect.gen(function* () {
        const folders = yield* TaskFolders.TaskFolders;
        const branch = "t3/aaaa1111";
        const plan = yield* folders.plan({ projectId });
        assert(plan !== null);
        const { taskFolder } = yield* folders.create({
          plan,
          branch,
          projectStart: { refName: "main", baseRefName: "main" },
          startFromOrigin: false,
          projectCommands: "permitted",
        });
        const current = (cwd: string) =>
          git.execute({ operation: "launch-test", cwd, args: ["branch", "--show-current"] }).pipe(
            Effect.map(({ stdout }) => stdout.trim()),
            Effect.orDie,
          );
        yield* run({
          projectPath: taskFolder.projectPath,
          api: taskFolder.repositories[0]!.worktreePath,
          branch,
          current,
        });
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

it.live("an existing task folder moves every checkout and its threads to the new branch", () =>
  launchInExistingTaskFolder("launch-existing-folder-", ({ projectPath, api, branch, current }) =>
    Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const siblingId = ThreadId.make("thread:api-sibling");
      yield* threads.dispatch({
        type: "thread.create",
        commandId: CommandId.make("sibling:create"),
        threadId: siblingId,
        projectId,
        title: "API",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch,
        worktreePath: api,
        createdBy: "user",
        creationSource: "web",
      });
      const launched = yield* launches.launch(
        launchInput({
          command: "launch:existing-folder",
          message: "Start",
          workspace: { type: "existing_worktree", worktreePath: projectPath, branch },
        }),
      );
      const settled = yield* preparationSettled(launched.threadId);
      assert.equal(settled.thread.branch, "generated-branch");
      assert.equal(yield* current(projectPath), "generated-branch");
      assert.equal(yield* current(api), "generated-branch");
      assert.equal(
        (yield* threads.getThreadProjection(siblingId)).thread.branch,
        "generated-branch",
      );
    }),
  ),
);

it.live("a thread on one checkout of a task folder renames only that checkout", () =>
  launchInExistingTaskFolder("launch-existing-nested-", ({ projectPath, api, branch, current }) =>
    Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const launched = yield* launches.launch(
        launchInput({
          command: "launch:existing-nested",
          message: "Start",
          workspace: { type: "existing_worktree", worktreePath: api, branch },
        }),
      );
      const settled = yield* preparationSettled(launched.threadId);
      assert.equal(settled.thread.branch, "generated-branch");
      assert.equal(yield* current(api), "generated-branch");
      assert.equal(yield* current(projectPath), branch);
    }),
  ),
);

it.live("a chosen thread or task title names the branch without asking a model", () =>
  withGitRepo("launch-title-branch-", ({ repo }) =>
    Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const workspace = { type: "worktree", baseRef: "main" } as const;
      const launch = Effect.fnUntraced(function* (name: string, title: string) {
        const launched = yield* launches.launch({
          ...launchInput({
            command: `command:launch:${name}`,
            thread: `thread:${name}`,
            message: "Fix the login redirect",
            workspace,
          }),
          title,
          titleRenamed: true,
        });
        return yield* preparationSettled(launched.threadId);
      });
      const parent = yield* launch("first", "Expired sessions");
      assert.equal(parent.thread.branch, "t3/expired-sessions");
      assert.equal(
        (yield* launch("second", "Expired sessions")).thread.branch,
        "t3/expired-sessions-1",
      );
      // The start of the prompt was not chosen, so the model still names it.
      assert.equal((yield* launch("prompt", "Fix the login")).thread.branch, "generated-branch");

      const delegate = Effect.fnUntraced(function* (name: string, title?: string) {
        const run = parent.runs[0]!;
        const commandId = CommandId.make(`command:delegate:${name}`);
        const { storedEvents } = yield* threads.dispatch({
          type: "delegated_task.request",
          commandId,
          parentThreadId: parent.thread.id,
          parentRunId: run.id,
          parentNodeId: run.rootNodeId!,
          task: "Check how long a session lasts",
          ...(title === undefined ? {} : { title }),
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          workspaceStrategy: workspace,
          createdBy: "agent",
          creationSource: "mcp",
        });
        const child = storedEvents.flatMap(({ event }) =>
          event.type === "run.created" ? [event.payload] : [],
        )[0]!;
        yield* launches.prepareRun({ commandId, threadId: child.threadId, runId: child.id });
        return (yield* preparationSettled(child.threadId)).thread.branch;
      });
      assert.equal(yield* delegate("titled", "Session length"), "t3/session-length");
      assert.equal(yield* delegate("untitled"), "generated-branch-1");
    }).pipe(Effect.provide(makeLaunchFixture({ workspaceRoot: repo }).layer)),
  ),
);

it.live("a custom generated branch name that is taken gets a free suffix", () =>
  withGitRepo("launch-custom-taken-", ({ repo, git }) =>
    Effect.gen(function* () {
      yield* git.execute({
        operation: "launch-test",
        cwd: repo,
        args: ["branch", "generated-branch"],
      });
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        serverSettings: { branchNamingMode: "custom" },
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const launched = yield* launches.launch(
          launchInput({
            command: "command:launch:custom-taken",
            message: "Start",
            workspace: { type: "worktree", baseRef: "main" },
          }),
        );
        const settled = yield* preparationSettled(launched.threadId);
        assert.equal(settled.runs[0]?.status, "starting");
        assert.equal(settled.thread.branch, "generated-branch-1");
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live("refuses a new worktree whose explicit branch already exists", () =>
  withGitRepo("launch-branch-exists-", ({ tmp, repo, git }) =>
    Effect.gen(function* () {
      const temporaryBranch = "t3code/0b5e7a1c-3f2d-4e8a-9b6c-1d2e3f4a5b6c";
      const command = (args: ReadonlyArray<string>) =>
        git.execute({ operation: "launch-test", cwd: repo, args });
      yield* command(["branch", "feature/idle"]);
      yield* command(["branch", temporaryBranch]);
      yield* command(["tag", "refs/heads/feature/tagged"]);
      yield* command(["worktree", "add", "-b", "feature/taken", `${tmp}/taken`]);

      const fixture = makeLaunchFixture({ workspaceRoot: repo });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const check = (branch: string, baseRef = "main") =>
          launches
            .checkWorktreeBase({
              projectId,
              workspaceStrategy: { type: "worktree", baseRef, branch },
            })
            .pipe(
              Effect.match({
                onSuccess: () => [branch, "accepted"],
                onFailure: (error) => [branch, error._tag],
              }),
            );
        assert.deepEqual(
          yield* Effect.forEach(
            ["feature/idle", "feature/taken", temporaryBranch, "feature/fresh", "feature/tagged"],
            (branch) => check(branch),
          ),
          [
            ["feature/idle", "ThreadLaunchBranchExistsError"],
            ["feature/taken", "ThreadLaunchBranchExistsError"],
            [temporaryBranch, "ThreadLaunchBranchExistsError"],
            ["feature/fresh", "accepted"],
            ["feature/tagged", "accepted"],
          ],
        );
        assert.deepEqual(yield* check("feature/taken", ":/initial"), [
          "feature/taken",
          "ThreadLaunchBranchExistsError",
        ]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live(
  "a worktree child of a thread at the root of a plain folder with more than 8 repositories gets a checkout",
  () =>
    withGitRepo("launch-child-many-repos-", ({ tmp, git }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const umbrella = path.join(tmp, "umbrella");
        const repositories = Array.from({ length: 9 }, (_, index) =>
          path.join(umbrella, `repo${index + 1}`),
        );
        for (const repository of repositories) {
          yield* fs.makeDirectory(repository, { recursive: true });
          for (const args of [
            ["init", "-b", "main"],
            ["config", "user.email", "launch@example.test"],
            ["config", "user.name", "Launch"],
            ["commit", "--allow-empty", "-m", "initial"],
          ]) {
            yield* git.execute({ operation: "launch-test", cwd: repository, args });
          }
        }
        const state: TaskFoldersTestState = {
          workspaceRoot: umbrella,
          trackedFolders: repositories.map((repository) => ({
            path: repository,
            name: path.basename(repository),
          })),
          thread: null,
        };
        const layerGit = GitVcsDriver.layer.pipe(
          Layer.provideMerge(ServerConfig.layerTest(umbrella, { prefix: "t3-launch-many-" })),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const layerTaskFolders = layerTaskFoldersWithGit(state).pipe(
          Layer.provide(layerGit),
          Layer.orDie,
        );

        yield* Effect.gen(function* () {
          const fixture = makeLaunchFixture({
            workspaceRoot: umbrella,
            taskFolders: Layer.succeed(TaskFolders.TaskFolders, yield* TaskFolders.TaskFolders),
          });
          yield* Effect.gen(function* () {
            const launches = yield* ThreadLaunch.ThreadLaunchService;
            // delegate_task has no way to name repositories, so a parent at the project root
            // must still get a worktree child that holds some of them.
            const exit = yield* Effect.exit(
              launches.childWorktreeRepositories({ projectId, parentWorktreePath: null }),
            );
            assert.isTrue(Exit.isSuccess(exit), String(exit));
            assert.deepStrictEqual(
              Exit.isSuccess(exit) ? exit.value?.map((repository) => repository.path) : null,
              repositories,
            );
            // A layout command chooses its own checkouts from an empty selection.
            yield* fs.writeFileString(
              path.join(umbrella, "t3.json"),
              JSON.stringify({ worktreeLayout: { create: "true" } }),
            );
            assert.isUndefined(
              yield* launches.childWorktreeRepositories({ projectId, parentWorktreePath: null }),
            );
          }).pipe(Effect.provide(fixture.layer));
        }).pipe(Effect.provide(layerTaskFolders));
      }),
    ),
);

it.live(
  "a worktree child of a root thread with more than 8 discovered repositories skips a broken one",
  () =>
    withGitRepo("launch-child-broken-", ({ tmp, git }) =>
      Effect.gen(function* () {
        const count = 9;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const umbrella = path.join(tmp, "umbrella");
        const repositories = Array.from({ length: count }, (_, index) =>
          path.join(umbrella, `repo${index + 1}`),
        );
        for (const repository of repositories) {
          yield* fs.makeDirectory(repository, { recursive: true });
          for (const args of [
            ["init", "-b", "main"],
            ["config", "user.email", "launch@example.test"],
            ["config", "user.name", "Launch"],
            ["commit", "--allow-empty", "-m", "initial"],
          ]) {
            yield* git.execute({ operation: "launch-test", cwd: repository, args });
          }
        }
        // Make one auto-discovered nested repository unable to create a worktree.
        yield* fs.writeFileString(path.join(repositories.at(-1)!, ".git", "worktrees"), "");
        const state: TaskFoldersTestState = {
          workspaceRoot: umbrella,
          trackedFolders: [],
          thread: null,
        };
        const layerGit = GitVcsDriver.layer.pipe(
          Layer.provideMerge(ServerConfig.layerTest(umbrella, { prefix: "t3-launch-broken-" })),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const layerTaskFolders = layerTaskFoldersWithGit(state).pipe(
          Layer.provide(layerGit),
          Layer.orDie,
        );

        yield* Effect.gen(function* () {
          const taskFolders = yield* TaskFolders.TaskFolders;
          const fixture = makeLaunchFixture({
            workspaceRoot: umbrella,
            taskFolders: Layer.succeed(TaskFolders.TaskFolders, taskFolders),
          });
          yield* Effect.gen(function* () {
            const launches = yield* ThreadLaunch.ThreadLaunchService;
            const childRepositories = yield* launches.childWorktreeRepositories({
              projectId,
              parentWorktreePath: null,
            });
            const launched = yield* launches.launch({
              ...launchInput({
                command: "launch:child-broken",
                thread: "thread:child-broken",
                message: "Start",
                workspace: {
                  type: "worktree",
                  baseRef: "HEAD",
                  // As delegate_task passes them for a parent at the project root.
                  ...(childRepositories === undefined
                    ? {}
                    : { repositories: childRepositories, discoveredOptional: true }),
                },
              }),
              createdBy: "agent",
              creationSource: "mcp",
            });
            const settled = yield* preparationSettled(launched.threadId);
            assert.equal(settled.runs[0]?.status, "starting");
            const worktreePath = settled.thread.worktreePath;
            assert(worktreePath !== null);
            const createdFolder = yield* taskFolders.find(worktreePath);
            assert.lengthOf(createdFolder?.repositories ?? [], count - 1);
          }).pipe(Effect.provide(fixture.layer));
        }).pipe(Effect.provide(layerTaskFolders));
      }),
    ),
);

function useSeparateInitialMessage(threads: ThreadManagement.ThreadManagementService["Service"]) {
  const dispatchLaunch = threads.dispatchLaunch;
  return vi.spyOn(threads, "dispatchLaunch").mockImplementation((input) => {
    if (input.claim.type !== "thread.create") return dispatchLaunch(input);
    const { initialMessage: _initialMessage, ...claim } = input.claim;
    return dispatchLaunch({ ...input, claim });
  });
}

it.effect.each([false, true])(
  "rejects an archived launch sender before claiming a target (reuse: %s)",
  (reuseExistingThread) => {
    const harness = makeLaunchFixture({ workspaceRoot: "/tmp", runSetup: () => Effect.never });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const senderThreadId = ThreadId.make("thread:launch-sender");
      yield* launches.launch(launchInput({ command: "create-sender", thread: senderThreadId }));
      yield* threads.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("archive-sender"),
        threadId: senderThreadId,
      });
      const original = reuseExistingThread
        ? (yield* launches.launch(
            launchInput({ command: "create-target", thread: "thread:launch-target" }),
          )).projection
        : null;
      const input = {
        ...launchInput({ command: "launch-from-sender", thread: "thread:launch-target" }),
        reuseExistingThread,
        initialMessage: {
          messageId: MessageId.make("message:launch-from-sender"),
          text: "Start the delegated work",
          attachments: [],
          senderThreadId,
        },
        createdBy: "agent" as const,
        creationSource: "mcp" as const,
      };
      const failed = yield* launches.launch(input).pipe(Effect.flip);
      assert.ok(isThreadLaunchError(failed));
      assert.equal(failed.operation, "dispatch-message");
      assert.ok(isDispatchError(failed.cause));
      assert.include(String(failed.cause.cause), "not active");
      if (original === null) {
        assert.isNull(yield* threads.getThreadShell(input.threadId));
      } else {
        assert.deepEqual(yield* threads.getThreadProjection(input.threadId), original);
      }
      for (const commandId of [
        input.commandId,
        CommandId.make(`${input.commandId}:initial-message`),
      ]) {
        assert.isTrue(Option.isNone(yield* receipts.getByCommandId(commandId)));
        assert.isEmpty(yield* outbox.listByCommandId(commandId));
      }
      yield* threads.dispatch({
        type: "thread.unarchive",
        commandId: CommandId.make("unarchive-sender"),
        threadId: senderThreadId,
      });
      const retried = yield* launches.launch(input);
      assert.lengthOf(retried.projection.messages, 1);
      assert.equal(retried.projection.messages[0]?.senderThreadId, senderThreadId);
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect.each(["archive", "delete"] as const)(
  "rejects a reused launch target that changes after preflight (%s)",
  (change) => {
    const harness = makeLaunchFixture({ workspaceRoot: "/tmp", runSetup: () => Effect.never });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const input = {
        ...launchInput({
          command: "launch-reused-target-race",
          thread: "thread:reused-target-race",
          message: "Start work",
        }),
        reuseExistingThread: true,
      };
      yield* launches.launch(
        launchInput({ command: "create-reused-target-race", thread: input.threadId }),
      );
      const preflightDone = yield* Deferred.make<void>();
      const allowDispatch = yield* Deferred.make<void>();
      const dispatchLaunch = threads.dispatchLaunch;
      const dispatchSpy = vi
        .spyOn(threads, "dispatchLaunch")
        .mockImplementation((command) =>
          Deferred.succeed(preflightDone, undefined).pipe(
            Effect.andThen(Deferred.await(allowDispatch)),
            Effect.andThen(dispatchLaunch(command)),
          ),
        );
      yield* Effect.gen(function* () {
        const launchFiber = yield* launches.launch(input).pipe(Effect.forkChild());
        yield* Deferred.await(preflightDone);
        yield* threads.dispatch({
          type: change === "archive" ? "thread.archive" : "thread.delete",
          commandId: CommandId.make("change-reused-target-race"),
          threadId: input.threadId,
        });
        yield* Deferred.succeed(allowDispatch, undefined);
        const failed = yield* Fiber.join(launchFiber).pipe(Effect.flip);
        assert.ok(isThreadLaunchError(failed));
        assert.equal(failed.operation, "dispatch-message");
        assert.ok(isDispatchError(failed.cause));
        assert.include(String(failed.cause.cause), "not active");
        for (const commandId of [
          input.commandId,
          CommandId.make(`${input.commandId}:initial-message`),
        ]) {
          assert.isTrue(Option.isNone(yield* receipts.getByCommandId(commandId)));
          assert.isEmpty(yield* outbox.listByCommandId(commandId));
        }
        if (change === "archive") {
          yield* threads.dispatch({
            type: "thread.unarchive",
            commandId: CommandId.make("unarchive-reused-target-race"),
            threadId: input.threadId,
          });
          const retried = yield* launches.launch(input);
          assert.lengthOf(retried.projection.messages, 1);
          yield* threads.dispatch({
            type: "thread.stop",
            commandId: CommandId.make("stop-reused-target-race"),
            threadId: input.threadId,
          });
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const archiveCommandId = CommandId.make("rearchive-reused-target-race");
          yield* orchestrator.dispatch({
            type: "thread.archive",
            commandId: archiveCommandId,
            threadId: input.threadId,
          });
          assert.equal(
            (yield* threads.getThreadProjection(input.threadId)).thread.archivePending?.status,
            "stopping",
          );
          const pendingReplay = yield* launches.launch(input);
          assert.isTrue(pendingReplay.resumed);
          assert.lengthOf(pendingReplay.projection.messages, 1);
          // This harness disables the effect worker, so finish the archive's
          // provider teardown explicitly before checking the archived replay.
          yield* threads.executeArchive({ threadId: input.threadId, requestId: archiveCommandId });
          assert.isNotNull((yield* threads.getThreadProjection(input.threadId)).thread.archivedAt);
          const replayed = yield* launches.launch(input);
          assert.isTrue(replayed.resumed);
          assert.lengthOf(replayed.projection.messages, 1);
        }
      }).pipe(
        Effect.ensuring(Deferred.succeed(allowDispatch, undefined)),
        Effect.ensuring(Effect.sync(() => dispatchSpy.mockRestore())),
      );
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect.each(["target", "sender"] as const)(
  "preserves an interrupted launch's initial message retry while its %s is archived",
  (inactive) => {
    const harness = makeLaunchFixture({ workspaceRoot: "/tmp", runSetup: () => Effect.never });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const senderThreadId =
        inactive === "sender" ? ThreadId.make("thread:interrupted-launch-sender") : undefined;
      if (senderThreadId !== undefined) {
        yield* launches.launch(
          launchInput({
            command: "create-interrupted-launch-sender",
            thread: senderThreadId,
            workspace: { type: "existing_worktree", worktreePath: "/existing-worktree" },
          }),
        );
      }
      const { threadId: _unusedThreadId, ...baseInput } = launchInput({
        command: "launch-interrupted-after-create",
        thread: "unused",
        message: "Deliver after reopening",
      });
      const input = {
        ...baseInput,
        initialMessage: {
          ...baseInput.initialMessage!,
          ...(senderThreadId === undefined ? {} : { senderThreadId }),
        },
      };
      const created = yield* Deferred.make<void>();
      const commitCommand = eventSink.commitCommand;
      const dispatchSpy = useSeparateInitialMessage(threads);
      const commitSpy = vi.spyOn(eventSink, "commitCommand").mockImplementation((command) =>
        command.commandId === input.commandId
          ? commitCommand(command).pipe(
              Effect.tap(() => Deferred.succeed(created, undefined)),
              // Interrupt the synthetic gap after the claim, before any message commits.
              Effect.andThen(Effect.interruptible(Effect.never)),
            )
          : commitCommand(command),
      );
      yield* Effect.gen(function* () {
        const launchFiber = yield* launches.launch(input).pipe(Effect.forkChild());
        yield* Deferred.await(created);
        yield* Fiber.interrupt(launchFiber);
        const claimReceipt = Option.getOrThrow(yield* receipts.getByCommandId(input.commandId));
        assert.equal(claimReceipt.status, "accepted");
        const threadId = claimReceipt.threadId;
        assert.isEmpty((yield* threads.getThreadProjection(threadId)).messages);
        yield* threads.dispatch({
          type: "thread.archive",
          commandId: CommandId.make("archive-interrupted-launch"),
          threadId: senderThreadId ?? threadId,
        });
        const failed = yield* launches.launch(input).pipe(Effect.flip);
        assert.ok(isThreadLaunchError(failed));
        assert.equal(failed.operation, "dispatch-message");
        assert.ok(isDispatchError(failed.cause));
        assert.include(String(failed.cause.cause), "not active");
        const messageCommandId = CommandId.make(`${input.commandId}:initial-message`);
        assert.isTrue(Option.isNone(yield* receipts.getByCommandId(messageCommandId)));
        assert.isEmpty(yield* outbox.listByCommandId(messageCommandId));
        yield* threads.dispatch({
          type: "thread.unarchive",
          commandId: CommandId.make("unarchive-interrupted-launch"),
          threadId: senderThreadId ?? threadId,
        });
        const retried = yield* launches.launch(input);
        assert.equal(retried.threadId, threadId);
        assert.isTrue(retried.resumed);
        assert.lengthOf(retried.projection.messages, 1);
        assert.lengthOf(retried.projection.runs, 1);
        assert.equal(
          Option.getOrThrow(yield* receipts.getByCommandId(messageCommandId)).status,
          "accepted",
        );
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            commitSpy.mockRestore();
            dispatchSpy.mockRestore();
          }),
        ),
      );
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect("holds the sender through launch acceptance and replays after it archives", () => {
  const harness = makeLaunchFixture({ workspaceRoot: "/tmp" });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const eventSink = yield* EventSink.EventSinkV2;
    const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
    const senderThreadId = ThreadId.make("thread:z-launch-sender");
    yield* threads.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-race-sender"),
      projectId,
      threadId: senderThreadId,
      title: "Sender",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    const input = {
      ...launchInput({ command: "launch-race", thread: "thread:a-launch-target" }),
      initialMessage: {
        messageId: MessageId.make("message:launch-race"),
        text: "Start the delegated work",
        attachments: [],
        senderThreadId,
      },
      createdBy: "agent" as const,
      creationSource: "mcp" as const,
    };
    const created = yield* Deferred.make<void>();
    const allowMessage = yield* Deferred.make<void>();
    const archiveQueued = yield* Deferred.make<void>();
    const commitCommand = eventSink.commitCommand;
    const withPersistenceLock = executor.withPersistenceLock;
    let archiveStarted = false;
    const dispatchSpy = useSeparateInitialMessage(threads);
    const commitSpy = vi.spyOn(eventSink, "commitCommand").mockImplementation((command) =>
      command.commandId === input.commandId
        ? commitCommand(command).pipe(
            Effect.tap(() => Deferred.succeed(created, undefined)),
            Effect.tap(() => Deferred.await(allowMessage)),
          )
        : commitCommand(command),
    );
    const observeLock: ThreadCommandExecutor.ThreadCommandExecutor["Service"]["withPersistenceLock"] =
      (effect) =>
        archiveStarted
          ? Deferred.succeed(archiveQueued, undefined).pipe(
              Effect.andThen(withPersistenceLock(effect)),
            )
          : withPersistenceLock(effect);
    const lockSpy = vi.spyOn(executor, "withPersistenceLock").mockImplementation(observeLock);
    yield* Effect.gen(function* () {
      const launchFiber = yield* launches
        .launch(input)
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Effect.raceFirst(
        Deferred.await(created),
        Fiber.join(launchFiber).pipe(
          Effect.andThen(Effect.die("Launch missed the creation barrier.")),
        ),
      );
      archiveStarted = true;
      const archiveFiber = yield* threads
        .dispatch({
          type: "thread.archive",
          commandId: CommandId.make("archive-race-sender"),
          threadId: senderThreadId,
        })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Effect.raceFirst(
        Deferred.await(archiveQueued),
        Fiber.join(archiveFiber).pipe(
          Effect.andThen(Effect.die("Archive bypassed launch acceptance.")),
        ),
      );
      assert.isNull((yield* threads.getThreadProjection(senderThreadId)).thread.archivedAt);
      assert.isEmpty((yield* threads.getThreadProjection(input.threadId)).messages);
      yield* Deferred.succeed(allowMessage, undefined);
      const launched = yield* Fiber.join(launchFiber);
      yield* Fiber.join(archiveFiber);
      assert.isNotNull((yield* threads.getThreadProjection(senderThreadId)).thread.archivedAt);
      assert.lengthOf(launched.projection.messages, 1);
      assert.equal(launched.projection.messages[0]?.senderThreadId, senderThreadId);
      const replayed = yield* launches.launch(input);
      assert.isTrue(replayed.resumed);
      assert.equal(replayed.threadId, launched.threadId);
      assert.lengthOf(replayed.projection.messages, 1);
    }).pipe(
      Effect.ensuring(Deferred.succeed(allowMessage, undefined)),
      Effect.ensuring(
        Effect.sync(() => {
          commitSpy.mockRestore();
          lockSpy.mockRestore();
          dispatchSpy.mockRestore();
        }),
      ),
    );
  }).pipe(Effect.provide(harness.layer));
});

it.effect("authorizes an allocated first message before its run is committed", () => {
  const harness = makeLaunchFixture({ workspaceRoot: "/tmp" });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const { threadId: suppliedThreadId, ...input } = launchInput({
      command: "authorize-generated-first-message",
      thread: "unused-supplied-thread",
    });
    let authorized: { threadId: ThreadId; messageId: MessageId } | undefined;
    const launched = yield* launches
      .launch({
        ...input,
        initialMessage: { text: "First message", attachments: [] },
      })
      .pipe(
        Effect.provideService(ThreadReadAuthorization, {
          authorize: (threadId, messageId) =>
            Effect.gen(function* () {
              const shell = yield* threads.getThreadShell(threadId);
              const before =
                shell === null ? { runs: [] } : yield* threads.getThreadRecords(threadId, ["runs"]);
              assert.isFalse(before.runs.some((run) => run.userMessageId === messageId));
              authorized = { threadId, messageId };
            }).pipe(Effect.orDie),
        }),
      );
    assert.isDefined(authorized);
    assert.notEqual(launched.threadId, suppliedThreadId);
    assert.equal(authorized?.threadId, launched.threadId);
    assert.equal(launched.projection.runs[0]?.userMessageId, authorized?.messageId);
  }).pipe(Effect.provide(harness.layer));
});

it.effect.each(["archive", "delete", "missing", "stopping"] as const)(
  "does not allocate a Scratch folder for an inactive sender (%s)",
  (inactive) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const scratchRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-launch-scratch-" });
      let folderCount = 0;
      const harness = makeLaunchFixture({
        workspaceRoot: scratchRoot,
        runSetup: () => Effect.never,
        managedFolders: Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: scratchRoot,
          folderForThread: () =>
            Effect.gen(function* () {
              const path = `${scratchRoot}/folder-${++folderCount}`;
              yield* fs.makeDirectory(path).pipe(Effect.orDie);
              return Option.some(path);
            }),
        }),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
        const senderThreadId = ThreadId.make("thread:scratch-sender");
        if (inactive !== "missing") {
          yield* launches.launch(
            launchInput({
              command: "create-scratch-sender",
              thread: senderThreadId,
              ...(inactive === "stopping" ? { message: "Start sender" } : {}),
              workspace: { type: "existing_worktree", worktreePath: "/existing-worktree" },
            }),
          );
          if (inactive === "stopping") {
            yield* threads.dispatch({
              type: "thread.stop",
              commandId: CommandId.make("stop-scratch-sender"),
              threadId: senderThreadId,
            });
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            yield* orchestrator.dispatch({
              type: "thread.archive",
              commandId: CommandId.make("deactivate-scratch-sender"),
              threadId: senderThreadId,
            });
            assert.equal(
              (yield* threads.getThreadShell(senderThreadId))?.archivePending?.status,
              "stopping",
            );
          } else {
            yield* threads.dispatch({
              type: inactive === "archive" ? "thread.archive" : "thread.delete",
              commandId: CommandId.make("deactivate-scratch-sender"),
              threadId: senderThreadId,
            });
          }
        }
        const input = {
          ...launchInput({ command: "scratch-from-sender", thread: "thread:scratch-target" }),
          initialMessage: { text: "Start work", attachments: [], senderThreadId },
          createdBy: "agent" as const,
          creationSource: "mcp" as const,
        };
        const failed = yield* launches.launch(input).pipe(Effect.flip);
        assert.ok(isThreadLaunchError(failed));
        assert.equal(failed.operation, "dispatch-message");
        assert.isEmpty(yield* fs.readDirectory(scratchRoot));
        assert.ok(isDispatchError(failed.cause));
        assert.include(String(failed.cause.cause), "not active");
        assert.isNull(yield* threads.getThreadShell(input.threadId));
        for (const commandId of [
          input.commandId,
          CommandId.make(`${input.commandId}:initial-message`),
        ]) {
          assert.isTrue(Option.isNone(yield* receipts.getByCommandId(commandId)));
        }
        if (inactive === "archive") {
          yield* threads.dispatch({
            type: "thread.unarchive",
            commandId: CommandId.make("reopen-scratch-sender"),
            threadId: senderThreadId,
          });
          const launched = yield* launches.launch(input);
          assert.lengthOf(launched.projection.messages, 1);
          assert.deepEqual(yield* fs.readDirectory(scratchRoot), ["folder-1"]);
          yield* threads.dispatch({
            type: "thread.archive",
            commandId: CommandId.make("rearchive-scratch-sender"),
            threadId: senderThreadId,
          });
          const replayed = yield* launches.launch(input);
          assert.isTrue(replayed.resumed);
          assert.lengthOf(replayed.projection.messages, 1);
          assert.equal(
            replayed.projection.thread.worktreePath,
            launched.projection.thread.worktreePath,
          );
          assert.deepEqual(yield* fs.readDirectory(scratchRoot), ["folder-1"]);
        }
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("keeps a losing allocated launch from rejecting the winner's initial message", () => {
  const harness = makeLaunchFixture({ workspaceRoot: "/tmp", runSetup: () => Effect.never });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
    const { threadId: _unusedThreadId, ...input } = launchInput({
      command: "command:launch:claim-race",
      thread: "unused",
      message: "Race the initial message",
    });
    const contenderPlanned = yield* Deferred.make<void>();
    const allowContender = yield* Deferred.make<void>();
    const dispatchLaunch = threads.dispatchLaunch;
    const dispatchSpy = vi
      .spyOn(threads, "dispatchLaunch")
      .mockImplementation((command) =>
        Deferred.succeed(contenderPlanned, undefined).pipe(
          Effect.andThen(Deferred.await(allowContender)),
          Effect.andThen(dispatchLaunch(command)),
        ),
      );
    yield* Effect.gen(function* () {
      const losingLaunch = yield* launches.launch(input).pipe(Effect.flip, Effect.forkChild());
      yield* Effect.raceFirst(
        Deferred.await(contenderPlanned),
        Fiber.join(losingLaunch).pipe(
          Effect.andThen(Effect.die("Launch missed the claim barrier.")),
        ),
      );
      // A launch from before atomic acceptance can have an accepted claim alone.
      const { initialMessage: _pendingMessage, ...claimInput } = input;
      const claimed = yield* launches.launch(claimInput);
      assert.isEmpty(claimed.projection.messages);
      yield* Deferred.succeed(allowContender, undefined);
      const loser = yield* Fiber.join(losingLaunch);
      assert.ok(isThreadLaunchError(loser));
      assert.equal(loser.operation, "create-thread");
      assert.include(String(loser.cause), "cannot be replayed");
      const messageCommandId = CommandId.make(`${input.commandId}:initial-message`);
      assert.isTrue(Option.isNone(yield* receipts.getByCommandId(messageCommandId)));
      const launched = yield* launches.launch(input);
      assert.equal(launched.threadId, claimed.threadId);
      assert.lengthOf(launched.projection.messages, 1);
      const replayed = yield* launches.launch(input);
      assert.equal(replayed.threadId, launched.threadId);
      assert.isTrue(replayed.resumed);
      assert.lengthOf(replayed.projection.messages, 1);
      assert.lengthOf(replayed.projection.runs, 1);
      assert.lengthOf(yield* threads.listProjectThreads({ projectId, includeSubagents: false }), 1);
      assert.equal(
        Option.getOrThrow(yield* receipts.getByCommandId(messageCommandId)).status,
        "accepted",
      );
    }).pipe(
      Effect.ensuring(Deferred.succeed(allowContender, undefined)),
      Effect.ensuring(Effect.sync(() => dispatchSpy.mockRestore())),
    );
  }).pipe(Effect.provide(harness.layer));
});

it.live("prepares a launch whose caller goes away after its first message commits", () =>
  withGitRepo("launch-caller-gone-", ({ repo }) =>
    Effect.gen(function* () {
      const messageCommitted = yield* Deferred.make<void>();
      const finishDispatch = yield* Deferred.make<void>();
      const setupEntered = yield* Deferred.make<void>();
      const harness = makeLaunchFixture({
        workspaceRoot: repo,
        runSetup: () =>
          Deferred.succeed(setupEntered, undefined).pipe(
            Effect.as({ status: "no-script" as const }),
          ),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const dispatchLaunch = threads.dispatchLaunch;
        const dispatchSpy = vi
          .spyOn(threads, "dispatchLaunch")
          .mockImplementation((input) =>
            dispatchLaunch(input).pipe(
              Effect.tap(({ initialMessage }) =>
                initialMessage.storedEvents.some((stored) => stored.event.type === "run.created")
                  ? Deferred.succeed(messageCommitted, undefined).pipe(
                      Effect.andThen(Deferred.await(finishDispatch)),
                    )
                  : Effect.void,
              ),
            ),
          );
        yield* Effect.gen(function* () {
          const launch = yield* Effect.forkChild(
            launches.launch(
              launchInput({
                command: "command:launch:caller-gone",
                thread: "thread:launch:caller-gone",
                message: "Prepare without the caller",
                workspace: { type: "worktree", baseRef: "main" },
              }),
            ),
          );
          yield* Deferred.await(messageCommitted);
          yield* Effect.sync(() => launch.interruptUnsafe());
          yield* Deferred.succeed(finishDispatch, undefined);
          yield* Fiber.await(launch);
          yield* Deferred.await(setupEntered);
        }).pipe(
          Effect.ensuring(
            Deferred.succeed(finishDispatch, undefined).pipe(
              Effect.andThen(Effect.sync(() => dispatchSpy.mockRestore())),
            ),
          ),
        );
      }).pipe(Effect.provide(harness.layer));
    }),
  ),
);

it.live("retains automation and sender attribution while a message waits in the queue", () =>
  withGitRepo("launch-attribution-", ({ repo }) => {
    const harness = makeLaunchFixture({ workspaceRoot: repo, runSetup: () => Effect.never });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const launched = yield* launches.launch(
        launchInput({
          command: "command:automation:queue",
          thread: "thread:automation:queue",
          message: "First message",
          workspace: { type: "worktree", baseRef: "main" },
        }),
      );
      const scheduledTaskId = ScheduledTaskId.make("scheduled-task:queued");
      const senderThreadId = ThreadId.make("thread:agent-sender");
      yield* threads.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create:agent-sender"),
        threadId: senderThreadId,
        projectId,
        title: "Agent sender",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      const queued = yield* threads.sendToThread({
        projectId,
        commandId: CommandId.make("command:automation:queued"),
        threadId: launched.threadId,
        messageId: MessageId.make("message:automation:queued"),
        scheduledTaskId,
        senderThreadId,
        text: "Run the audit",
        attachments: [],
        mode: "queue",
        createdBy: "agent",
        creationSource: "mcp",
      });
      assert.equal(queued.delivery, "queued");
      const projection = yield* threads.getThreadProjection(launched.threadId);
      const message = projection.messages.find((item) => item.id === queued.message.id);
      assert.equal(message?.scheduledTaskId, scheduledTaskId);
      assert.equal(message?.senderThreadId, senderThreadId);
      assert.equal(message?.text, "Run the audit");
      // A fresh send queues instead of steering, so it needs no steerable run.
      const fresh = yield* threads.sendToThread({
        projectId,
        commandId: CommandId.make("command:automation:queued-fresh"),
        threadId: launched.threadId,
        messageId: MessageId.make("message:automation:queued-fresh"),
        text: "Start over",
        attachments: [],
        mode: "steer",
        freshContext: true,
        createdBy: "agent",
        creationSource: "mcp",
      });
      assert.equal(fresh.delivery, "queued");
      assert.isTrue(fresh.run.freshContext);
    }).pipe(Effect.provide(harness.layer));
  }),
);

const launchDrainId = UpdateDrainRequestId.make("launch:drain");
const startLaunchDrain = Effect.gen(function* () {
  const admission = yield* UpdateDrainAdmission.UpdateDrainAdmission;
  yield* admission.dispatch({
    type: "update-drain.start",
    commandId: CommandId.make("launch:start-drain"),
    requestId: launchDrainId,
    targetVersion: UpdateDrainTargetVersion.make("1.2.3"),
    createdAt: DateTime.formatIso(yield* DateTime.now),
  });
});
const awaitLaunchCommand = (commandId: CommandId) =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    yield* threads.streamStoredEvents.pipe(
      Stream.filter((stored) => stored.commandId === commandId),
      Stream.take(1),
      Stream.runDrain,
    );
  });

it.live(
  "finishes accepted workspace preparation during drain without reopening user rebinding",
  () =>
    withGitRepo("launch-drain-accepted-", ({ repo }) =>
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const harness = makeLaunchFixture({
          workspaceRoot: repo,
          withUpdateDrain: true,
          createWorktree: (input) =>
            Deferred.succeed(entered, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.as({
                worktree: {
                  path: "/repo-worktrees/accepted",
                  refName: input.newRefName ?? input.refName,
                },
              } as never),
            ),
        });
        yield* Effect.gen(function* () {
          const launches = yield* ThreadLaunch.ThreadLaunchService;
          const threads = yield* ThreadManagement.ThreadManagementService;
          const admission = yield* UpdateDrainAdmission.UpdateDrainAdmission;
          const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
          const input = launchInput({
            command: "launch:accepted",
            thread: "thread:accepted",
            message: "Prepare",
            workspace: { type: "worktree", baseRef: "main", branch: "feature" },
          });
          yield* launches.launch(input);
          yield* Deferred.await(entered);
          yield* startLaunchDrain;
          assert.equal(
            (yield* admission.claimActivation({ requestId: launchDrainId }).pipe(Effect.result))
              ._tag,
            "Failure",
          );
          const rebind = {
            type: "thread.metadata.update" as const,
            commandId: CommandId.make("launch:user-rebind"),
            threadId: input.threadId,
            worktreePath: "/other-worktree",
          };
          assert.equal((yield* threads.dispatch(rebind).pipe(Effect.result))._tag, "Failure");
          assert.isTrue(Option.isNone(yield* receipts.getByCommandId(rebind.commandId)));
          yield* Deferred.succeed(release, undefined);
          yield* awaitLaunchCommand(CommandId.make(`${input.commandId}:release`));
          const projection = yield* threads.getThreadProjection(input.threadId);
          assert.equal(projection.thread.worktreePath, "/repo-worktrees/accepted");
          assert.equal(projection.runs[0]?.status, "starting");
          assert.lengthOf(harness.removeWorktree.mock.calls, 0);
          assert.isTrue(
            Option.isSome(
              yield* receipts.getByCommandId(CommandId.make(`${input.commandId}:workspace`)),
            ),
          );
        }).pipe(
          Effect.ensuring(Deferred.succeed(release, undefined)),
          Effect.provide(Layer.merge(harness.layer, harness.admissionLayer)),
        );
      }),
    ),
);

it.live("finishes an in-flight generated branch rename after the update claims activation", () =>
  withGitRepo("launch-drain-rename-", ({ repo }) =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const renameObserved = yield* Deferred.make<void>();
      const harness = makeLaunchFixture({
        workspaceRoot: repo,
        withUpdateDrain: true,
        generateBranchName: () => Effect.succeed({ branch: "renamed" }),
        renameBranch: ({ newBranch }) =>
          Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as({ branch: newBranch }),
          ),
        // Stop can remove the new worktree once the in-flight rename finishes.
        removeWorktree: () => Deferred.await(renameObserved),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const admission = yield* UpdateDrainAdmission.UpdateDrainAdmission;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const input = launchInput({
          command: "launch:rename",
          thread: "thread:rename",
          message: "Prepare",
          workspace: { type: "worktree", baseRef: "main", branch: "t3/abcd1234" },
        });
        yield* launches.launch(input);
        // The run waits for the new branch, so stop the preparing run with the rename in flight.
        yield* Deferred.await(entered);
        yield* threads.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("launch:stop"),
          threadId: input.threadId,
        });
        yield* startLaunchDrain;
        yield* admission.claimActivation({ requestId: launchDrainId });
        const rebind = {
          type: "thread.metadata.update" as const,
          commandId: CommandId.make("launch:claimed-user-rebind"),
          threadId: input.threadId,
          worktreePath: "/repo-worktrees/feature",
        };
        assert.equal((yield* threads.dispatch(rebind).pipe(Effect.result))._tag, "Failure");
        yield* Deferred.succeed(release, undefined);
        const renamedId = CommandId.make(`${input.commandId}:branch-rename`);
        yield* awaitLaunchCommand(renamedId);
        assert.equal((yield* threads.getThreadProjection(input.threadId)).thread.branch, "renamed");
        assert.deepEqual(yield* outbox.listByCommandId(renamedId), []);
        assert.equal(harness.renameBranch.mock.calls[0]?.[0]?.newBranch, "renamed");
      }).pipe(
        Effect.ensuring(
          Deferred.succeed(release, undefined).pipe(
            Effect.andThen(Deferred.succeed(renameObserved, undefined)),
          ),
        ),
        Effect.provide(Layer.merge(harness.layer, harness.admissionLayer)),
      );
    }),
  ),
);

it.live(
  "records an accepted branch rename after claim only when its plan schedules no cleanup",
  () =>
    withGitRepo("launch-drain-rename-", ({ repo }) =>
      Effect.gen(function* () {
        const harness = makeLaunchFixture({ workspaceRoot: repo, withUpdateDrain: true });
        yield* Effect.gen(function* () {
          const launches = yield* ThreadLaunch.ThreadLaunchService;
          const threads = yield* ThreadManagement.ThreadManagementService;
          const admission = yield* UpdateDrainAdmission.UpdateDrainAdmission;
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const git = yield* GitWorkflow.GitWorkflowService;
          const oldBranch = "feature";
          const worktreePath = "/repo-worktrees/feature";
          const input = launchInput({
            command: "launch:rename",
            thread: "thread:rename",
            message: "Prepare",
            workspace: { type: "worktree", baseRef: "main", branch: oldBranch },
          });
          const launched = yield* launches.launch(input);
          const runId = launched.projection.runs[0]!.id;
          yield* awaitLaunchCommand(CommandId.make(`${input.commandId}:release`));
          yield* threads.dispatch({
            type: "thread.stop",
            commandId: CommandId.make("launch:stop"),
            threadId: input.threadId,
          });
          yield* startLaunchDrain;
          yield* admission.claimActivation({ requestId: launchDrainId });
          const rebind = {
            type: "thread.metadata.update" as const,
            commandId: CommandId.make("launch:claimed-user-rebind"),
            threadId: input.threadId,
            worktreePath,
          };
          assert.equal((yield* threads.dispatch(rebind).pipe(Effect.result))._tag, "Failure");

          // A rename started by an accepted preparation can finish after activation.
          const renamed = yield* git.renameBranch({
            cwd: worktreePath,
            oldBranch,
            newBranch: "renamed",
          });
          const renamedId = CommandId.make(`${input.commandId}:branch-rename`);
          yield* threads.dispatch({
            type: "thread.workspace.complete",
            commandId: renamedId,
            threadId: input.threadId,
            requestId: input.commandId,
            runId,
            branch: renamed.branch,
            worktreePath,
            expectedBranch: oldBranch,
            expectedWorktreePath: worktreePath,
          });
          assert.equal(
            (yield* threads.getThreadProjection(input.threadId)).thread.branch,
            "renamed",
          );
          assert.deepEqual(yield* outbox.listByCommandId(renamedId), []);
          assert.equal(harness.renameBranch.mock.calls[0]?.[0]?.newBranch, "renamed");
        }).pipe(Effect.provide(Layer.merge(harness.layer, harness.admissionLayer)));
      }),
    ),
);

it.live.each(["source", "run", "workspace", "cancel", "archive", "deleted"] as const)(
  "refuses an accepted preparation completion with stale %s ownership",
  (stale) =>
    withGitRepo("launch-drain-stale-", ({ repo }) =>
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const harness = makeLaunchFixture({
          workspaceRoot: repo,
          withUpdateDrain: true,
          createWorktree: () =>
            Deferred.succeed(entered, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.andThen(Effect.die("test keeps provisioning held")),
            ),
        });
        yield* Effect.gen(function* () {
          const launches = yield* ThreadLaunch.ThreadLaunchService;
          const threads = yield* ThreadManagement.ThreadManagementService;
          const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
          const input = launchInput({
            command: "launch:stale",
            thread: "thread:stale",
            message: "Prepare",
            workspace: { type: "worktree", baseRef: "main", branch: "feature" },
          });
          yield* launches.launch(input);
          yield* Deferred.await(entered);
          const runId = (yield* threads.getThreadProjection(input.threadId)).runs[0]!.id;
          if (stale === "cancel")
            yield* threads.dispatch({
              type: "thread.stop",
              commandId: CommandId.make("launch:cancel"),
              threadId: input.threadId,
            });
          if (stale === "deleted")
            yield* threads.dispatch({
              type: "thread.delete",
              commandId: CommandId.make("launch:delete"),
              threadId: input.threadId,
            });
          if (stale === "archive") {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            yield* orchestrator.dispatch({
              type: "thread.stop",
              commandId: CommandId.make("launch:archive-stop"),
              threadId: input.threadId,
            });
            const archived = yield* orchestrator.dispatch({
              type: "thread.archive",
              commandId: CommandId.make("launch:archive"),
              threadId: input.threadId,
              childDisposition: "stop_and_archive",
              expectedChildThreadIds: [],
            });
            assert.isTrue(
              archived.storedEvents.some(
                (stored) =>
                  stored.commandId === CommandId.make("launch:archive") &&
                  stored.event.type === "thread.metadata-updated" &&
                  stored.event.payload.archivePending?.commandId ===
                    CommandId.make("launch:archive") &&
                  stored.event.payload.archivePending.status === "stopping",
              ),
            );
            assert.equal(
              (yield* threads.getThreadProjection(input.threadId)).thread.archivePending?.status,
              "stopping",
            );
            assert.equal(
              Option.getOrThrow(yield* receipts.getByCommandId(CommandId.make("launch:archive")))
                .status,
              "accepted",
            );
          }
          yield* startLaunchDrain;
          const completion = {
            type: "thread.workspace.complete" as const,
            commandId: CommandId.make("launch:stale-completion"),
            threadId: input.threadId,
            requestId:
              stale === "source"
                ? CommandId.make("unaccepted:source")
                : CommandId.make(`${input.commandId}:initial-message`),
            runId: stale === "run" ? RunId.make("wrong:run") : runId,
            expectedWorktreePath: stale === "workspace" ? "/wrong-worktree" : null,
            worktreePath: "/repo-worktrees/stale",
            branch: "feature",
          };
          const result = yield* threads.dispatch(completion).pipe(Effect.result);
          assert.equal(result._tag, "Failure");
          if (stale === "archive") {
            if (result._tag === "Failure")
              assert.equal(result.failure._tag, "OrchestratorThreadArchivingError");
            assert.isTrue(Option.isNone(yield* receipts.getByCommandId(completion.commandId)));
          }
          assert.isNull((yield* threads.getThreadProjection(input.threadId)).thread.worktreePath);
          yield* Deferred.succeed(release, undefined);
        }).pipe(
          Effect.ensuring(Deferred.succeed(release, undefined)),
          Effect.provide(Layer.merge(harness.layer, harness.admissionLayer)),
        );
      }),
    ),
);

it.live(
  "refuses an empty-thread workspace binding after claim and cleans the abandoned worktree",
  () =>
    withGitRepo("launch-drain-empty-", ({ repo }) =>
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const removed = yield* Deferred.make<void>();
        const harness = makeLaunchFixture({
          workspaceRoot: repo,
          withUpdateDrain: true,
          createWorktree: (input) =>
            Deferred.succeed(entered, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.as({
                worktree: {
                  path: "/repo-worktrees/abandoned",
                  refName: input.newRefName ?? input.refName,
                },
              } as never),
            ),
          removeWorktree: () => Deferred.succeed(removed, undefined).pipe(Effect.asVoid),
        });
        yield* Effect.gen(function* () {
          const launches = yield* ThreadLaunch.ThreadLaunchService;
          const threads = yield* ThreadManagement.ThreadManagementService;
          const admission = yield* UpdateDrainAdmission.UpdateDrainAdmission;
          const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const input = launchInput({
            command: "launch:empty",
            thread: "thread:empty",
            workspace: { type: "worktree", baseRef: "main", branch: "feature" },
          });
          yield* launches.launch(input);
          yield* Deferred.await(entered);
          yield* startLaunchDrain;
          yield* admission.claimActivation({ requestId: launchDrainId });
          yield* Deferred.succeed(release, undefined);
          yield* Deferred.await(removed);
          const completionId = CommandId.make(`${input.commandId}:workspace`);
          assert.isNull((yield* threads.getThreadProjection(input.threadId)).thread.worktreePath);
          assert.isTrue(Option.isNone(yield* receipts.getByCommandId(completionId)));
          assert.deepEqual(yield* outbox.listByCommandId(completionId), []);
          assert.equal(
            harness.removeWorktree.mock.calls[0]?.[0]?.path,
            "/repo-worktrees/abandoned",
          );
        }).pipe(
          Effect.ensuring(Deferred.succeed(release, undefined)),
          Effect.provide(Layer.merge(harness.layer, harness.admissionLayer)),
        );
      }),
    ),
);

it.effect(
  "refuses a pending initial message after an accepted claim's instance is disabled",
  () => {
    const harness = makeLaunchFixture({ workspaceRoot: "/tmp" });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const settings = yield* ServerSettings.ServerSettingsService;
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      const input = launchInput({
        command: "command:launch:partial-claim-after-disable",
        thread: "thread:launch:partial-claim-after-disable",
        message: "Pending initial message",
      });
      const messageCommandId = CommandId.make(`${input.commandId}:initial-message`);
      // Model an interrupted launch whose create committed before message acceptance.
      yield* threads.dispatch({
        type: "thread.create",
        commandId: input.commandId,
        threadId: input.threadId,
        projectId,
        title: input.title,
        modelSelection,
        runtimeMode: input.runtimeMode,
        interactionMode: input.interactionMode,
        branch: null,
        worktreePath: null,
        createdBy: input.createdBy,
        creationSource: input.creationSource,
      });
      assert.equal(
        Option.getOrThrow(yield* receipts.getByCommandId(input.commandId)).status,
        "accepted",
      );
      assert.isTrue(Option.isNone(yield* receipts.getByCommandId(messageCommandId)));
      yield* settings.updateSettings({
        projectSettingsOverrides: {
          [projectId]: { providerInstances: { [modelSelection.instanceId]: { enabled: false } } },
        },
      });

      const failed = yield* launches.launch(input).pipe(Effect.flip);
      if (failed._tag !== "ThreadLaunchError") {
        assert.fail(`expected ThreadLaunchError, got ${failed._tag}`);
      }
      assert.equal(failed.operation, "dispatch-message");
      assert.isTrue(isProviderInstanceDisabled(failed.cause));
      assert.isTrue(Option.isNone(yield* receipts.getByCommandId(messageCommandId)));
      const projection = yield* threads.getThreadProjection(input.threadId);
      assert.lengthOf(projection.messages, 0);
      assert.lengthOf(projection.runs, 0);
      assert.equal(harness.setupCalls.length, 0);
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect("rejects a server-allocated launch replay with a mismatching thread id", () => {
  const harness = makeLaunchFixture({ workspaceRoot: "/tmp" });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const { threadId: _unusedThreadId, ...rest } = launchInput({
      command: "command:launch:allocated-mismatch",
      thread: "unused",
      message: "Mismatch",
    });
    const first = yield* launches.launch(rest);
    const failed = yield* launches
      .launch({
        ...rest,
        threadId: ThreadId.make("thread:launch:allocated-mismatch"),
      })
      .pipe(Effect.flip);
    assert.notEqual(first.threadId, ThreadId.make("thread:launch:allocated-mismatch"));
    if (failed._tag !== "ThreadLaunchError") {
      assert.fail(`expected ThreadLaunchError, got ${failed._tag}`);
    }
    assert.equal(failed.operation, "create-thread");
    assert.include(String(failed.cause), "cannot be replayed");
  }).pipe(Effect.provide(harness.layer));
});

it.effect("does not treat an unrelated accepted command receipt as a launch", () => {
  const harness = makeLaunchFixture({ workspaceRoot: "/tmp" });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const threadId = ThreadId.make("thread:launch:unrelated-receipt");
    yield* threads.dispatch({
      type: "thread.create",
      commandId: CommandId.make("command:launch:unrelated-receipt:create"),
      threadId,
      projectId,
      title: "Existing",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* threads.dispatch({
      type: "thread.metadata.update",
      commandId: CommandId.make("command:launch:unrelated-receipt"),
      threadId,
      expectedEmpty: true,
    });
    const { threadId: _unusedThreadId, ...rest } = launchInput({
      command: "command:launch:unrelated-receipt",
      thread: "unused",
      message: "Should not become a launch",
    });
    const failed = yield* launches.launch(rest).pipe(Effect.flip);
    if (failed._tag !== "ThreadLaunchError") {
      assert.fail(`expected ThreadLaunchError, got ${failed._tag}`);
    }
    assert.equal(failed.operation, "create-thread");
    assert.include(String(failed.cause), "cannot be replayed");
    const projection = yield* threads.getThreadProjection(threadId);
    assert.equal(projection.messages.length, 0);
    assert.equal(projection.runs.length, 0);
  }).pipe(Effect.provide(harness.layer));
});

it.effect(
  "records creator provenance without an opening message and preserves it when reusing a thread",
  () => {
    const harness = makeLaunchFixture({ workspaceRoot: "/tmp" });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const creator = yield* launches.launch(
        launchInput({ command: "creator:create-origin", thread: "creator:origin" }),
      );
      const input = {
        ...launchInput({ command: "creator:create-ordinary", thread: "creator:ordinary" }),
        createdBy: "agent" as const,
        creationSource: "mcp" as const,
        creatorThreadId: creator.threadId,
      };
      const launched = yield* launches.launch(input);
      assert.equal(launched.projection.thread.creatorThreadId, creator.threadId);
      assert.equal(launched.projection.thread.creatorGrouping, "grouped");
      assert.equal(launched.projection.messages.length, 0);
      assert.equal(launched.projection.thread.lineage.parentThreadId, null);
      const retry = yield* launches.launch(input);
      assert.equal(retry.projection.thread.creatorThreadId, creator.threadId);
      const reused = yield* launches.launch({
        ...input,
        commandId: CommandId.make("creator:reuse"),
        reuseExistingThread: true,
        creatorThreadId: ThreadId.make("creator:unrelated"),
      });
      assert.equal(reused.projection.thread.creatorThreadId, creator.threadId);
      assert.equal(
        (yield* threads.getThreadShell(launched.threadId))?.creatorThreadId,
        creator.threadId,
      );
    }).pipe(Effect.provide(harness.layer));
  },
);
