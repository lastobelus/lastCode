import * as DelegateLaunches from "./DelegateLaunches.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ThreadTitleRegenerationService from "./ThreadTitleRegenerationService.ts";
import * as RuntimeRequestService from "./RuntimeRequestService.ts";
import * as ProviderTurnControlService from "./ProviderTurnControlService.ts";
import * as CheckpointRollbackService from "./CheckpointRollbackService.ts";
import * as RunFinalizationService from "./RunFinalizationService.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as Cause from "effect/Cause";
// oxlint-disable t3code/no-mock-soup-in-tests -- The carried cleanup race observes the workspace lease and the published session before it releases.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeChildProcessSpawner from "@effect/platform-node/NodeChildProcessSpawner";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it, vi } from "vite-plus/test";
import { it as effectIt } from "@effect/vitest";
import {
  CheckpointScopeId,
  CommandId,
  ContextHandoffId,
  ContextTransferId,
  MessageId,
  NodeId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
  ProjectId,
} from "@t3tools/contracts/baseSchemas";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { GitCommandError } from "@t3tools/contracts/git";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import {
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";

import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Stream from "effect/Stream";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import * as PreviewAgentActivity from "../preview/PreviewAgentActivity.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";

import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import {
  registerWorkspaceLeaseRoot,
  withGitActionLease,
  withWorkspaceLease,
} from "../workspace/workspaceLease.ts";
import * as WorkspaceAcquisitionTestkit from "../workspace/WorkspaceAcquisition.testkit.ts";
import * as WorkspaceAcquisition from "../workspace/WorkspaceAcquisition.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import { ThreadWorktreeRestore } from "../workspace/restoreMissingWorktree.ts";

import { layerNoTaskFolders } from "../../testkit/ProviderTurnStartFixtures.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ProviderAuthService from "../provider/ProviderAuthService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ContextHandoffService from "./ContextHandoffService.ts";

import * as EventSink from "./EventSink.ts";

import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as BackgroundCompactionService from "./BackgroundCompactionService.ts";

import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Ref from "effect/Ref";
import * as PauseStore from "../environment/EnvironmentPauseStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderTurnStart from "./ProviderTurnStartService.ts";
import * as ThreadViewers from "./ThreadViewers.ts";
import * as RunExecutionService from "./RunExecutionService.ts";
import * as ProviderUsageAnalytics from "../telemetry/ProviderUsageAnalytics.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";
import * as ResourceCleanupService from "./ResourceCleanupService.ts";
import * as IncomingMessageSummaryService from "./IncomingMessageSummaryService.ts";

const layerIdAllocator = IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom));

const isDomainEvent = Schema.is(OrchestrationV2DomainEvent);

const managedWorktreesDir = "/tmp/provider-turn-start-worktrees";

const layerWorktreeLocation = (worktreesDir = managedWorktreesDir) =>
  Layer.mergeAll(
    Path.layer,
    NodeCrypto.layer,
    Layer.mock(ServerConfig.ServerConfig)({
      worktreesDir,
      stateDir: "/tmp/provider-turn-start-state",
    } as ServerConfig.ServerConfig["Service"]),
    ServerSettings.layerTest(),
  );

const normalize = (target: string) => {
  const parts: Array<string> = [];
  for (const part of target.split("/")) {
    if (part === "..") parts.pop();
    else if (part !== "" && part !== ".") parts.push(part);
  }
  return `/${parts.join("/")}`;
};

function startWithMissingWorktree(
  worktreePath: string,
  realPaths: Record<string, string> = {
    [managedWorktreesDir]: managedWorktreesDir,
    [`${managedWorktreesDir}/project`]: `${managedWorktreesDir}/project`,
  },
  createWorktreeFailure?: GitCommandError,
  acquire?: WorkspaceAcquisition.WorkspaceAcquisition["Service"]["acquire"],
) {
  const threadId = ThreadId.make("thread_provider_turn_start_projection_failure");
  const runId = RunId.make("run_provider_turn_start_projection_failure");
  const attemptId = RunAttemptId.make("attempt_provider_turn_start_projection_failure");
  const rootNodeId = NodeId.make("node_provider_turn_start_projection_failure");
  const providerThreadId = ProviderThreadId.make(
    "provider_thread_provider_turn_start_projection_failure",
  );
  const providerSessionId = ProviderSessionId.make(
    "provider_session_provider_turn_start_projection_failure",
  );
  const messageId = MessageId.make("message_provider_turn_start_projection_failure");
  const checkpointScopeId = CheckpointScopeId.make(
    "checkpoint_scope_provider_turn_start_projection_failure",
  );
  const projection = {
    thread: {
      id: threadId,
      projectId: ProjectId.make("project_provider_turn_start_projection_failure"),
      branch: "feature/restore",
      worktreePath,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    },
    runs: [
      {
        id: runId,
        status: "starting",
        rootNodeId,
        activeAttemptId: attemptId,
        providerThreadId,
        userMessageId: messageId,
        ordinal: 2,
      },
    ],
    nodes: [{ id: rootNodeId, checkpointScopeId }],
    attempts: [{ id: attemptId }],
    providerThreads: [{ id: providerThreadId, providerSessionId }],
    messages: [{ id: messageId, text: "Continue", attachments: [] }],
    providerTurns: [],
    checkpointScopes: [{ id: checkpointScopeId }],
    contextHandoffs: [],
    contextTransfers: [],
    turnItems: [],
  } as unknown as OrchestrationV2ThreadProjection;
  let projectionReadCount = 0;
  const writeIfRunCurrent = vi.fn(() =>
    Effect.succeed({ committed: true, storedEvents: [] } as never),
  );
  const startRootRun = vi.fn(() => Effect.void);
  const pruneWorktrees = vi.fn(() => Effect.void);
  let worktreeExists = false;
  const createWorktree = vi.fn(() =>
    createWorktreeFailure === undefined
      ? Effect.sync(() => {
          worktreeExists = true;
          return {} as never;
        })
      : Effect.fail(createWorktreeFailure),
  );
  const listLocalBranchNames = vi.fn(() => Effect.succeed(["feature/restore"]));
  const layer = ProviderTurnStart.layer.pipe(
    Layer.provide(DelegateLaunches.layer.pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty))),
    Layer.provide(
      acquire === undefined
        ? WorkspaceAcquisitionTestkit.layer
        : WorkspaceAcquisitionTestkit.layerWith(acquire),
    ),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
          runForThread: () => Effect.succeed({ status: "no-script" }),
        }),
        Layer.mock(ThreadWorktreeRestore)({
          markSetupPending: () => Effect.void,
          pendingSetup: () => Effect.undefined,
          setupDone: () => Effect.void,
          runSetupOnce: (_worktreePath, setup) => setup,
        }),
        Layer.mock(ContextHandoffService.ContextHandoffServiceV2)({}),
        Layer.mock(EventSink.EventSinkV2)({ writeIfRunCurrent }),
        layerIdAllocator,
        Layer.mock(TurnItemPositionStore.TurnItemPositionStoreV2)({}),
        FileSystem.layerNoop({
          exists: () => Effect.succeed(worktreeExists),
          realPath: (target: string) => {
            const resolved = realPaths[normalize(target)];
            return resolved === undefined
              ? Effect.fail(
                  PlatformError.systemError({
                    _tag: "NotFound",
                    module: "FileSystem",
                    method: "realPath",
                    pathOrDescriptor: target,
                  }),
                )
              : Effect.succeed(resolved);
          },
        }),
        layerWorktreeLocation(),
        layerNoTaskFolders,
        BackgroundCompactionService.layer,
        Layer.mock(GitWorkflow.GitWorkflowService)({
          pruneWorktrees,
          createWorktree,
          listLocalBranchNames,
        }),
        Layer.mock(ProjectService.ProjectService)({
          getById: () =>
            Effect.succeedSome({ workspaceRoot: "/tmp/provider-turn-start-project" } as never),
        }),
        Layer.mock(ProjectStore.ProjectStoreV2)({ get: () => Effect.succeedNone }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getForkSourceRunIds: () => Effect.succeed(projection.runs.map((run) => run.id)),
          getThreadRecords: () => {
            projectionReadCount += 1;
            return Effect.succeed(projection);
          },
          getTurnStartContext: () => {
            projectionReadCount += 1;
            return Effect.succeed({
              ...projection,
              routableSubagents: (projection.subagents ?? [])
                .filter(
                  (subagent) =>
                    subagent.origin === "provider_native" && subagent.status === "completed",
                )
                .map(({ childThreadId, providerThreadId }) => ({
                  childThreadId,
                  providerThreadId,
                })),
              omittedCompletedRuns: false,
              hasConversation: projection.messages.some(
                (m) =>
                  m.role === "user" &&
                  (m.text.trim().toLowerCase() !== "/compact" || m.attachments.length > 0),
              ),
            });
          },
          getInheritedBackgroundTurnItems: () => {
            projectionReadCount += 1;
            return Effect.fail(
              new ProjectionStore.ProjectionStoreReadError({
                threadId,
                cause: "simulated inherited-background projection failure",
              }),
            );
          },
          getThread: () => Effect.succeed(projection.thread),
        }),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({}),
        Layer.mock(ProviderAuthService.ProviderAuthService)({
          tryHandlePromptCommand: () => Effect.succeed(false),
        }),
        Layer.mock(RunExecutionService.RunExecutionServiceV2)({ startRootRun }),
        Layer.mock(RuntimePolicy.RuntimePolicyV2)({}),
      ),
    ),
  );

  const start = Effect.gen(function* () {
    return yield* (yield* ProviderTurnStart.ProviderTurnStartServiceV2)
      .start({ threadId, runId, willRetry: true })
      .pipe(Effect.flip);
  }).pipe(Effect.provide(layer), Effect.runPromise);
  const startOnce = Effect.gen(function* () {
    return yield* (yield* ProviderTurnStart.ProviderTurnStartServiceV2).start({ threadId, runId });
  }).pipe(Effect.provide(layer), Effect.runPromiseExit);
  return {
    start,
    startOnce,
    pruneWorktrees,
    createWorktree,
    writeIfRunCurrent,
    startRootRun,
    projectionReads: () => projectionReadCount,
  };
}

it.each(["snapshot-unavailable", "discarded", "blocked"] as const)(
  "does not recreate from a branch when saved workspace acquisition is %s",
  async (reason) => {
    const fixture = startWithMissingWorktree(
      `${managedWorktreesDir}/project/saved`,
      undefined,
      undefined,
      () => Effect.fail(new WorkspaceAcquisition.WorkspaceUnavailableError({ reason })),
    );
    const error = await fixture.start;
    expect(error.cause).toBeInstanceOf(WorkspaceAcquisition.WorkspaceUnavailableError);
    expect(fixture.pruneWorktrees).not.toHaveBeenCalled();
    expect(fixture.createWorktree).not.toHaveBeenCalled();
    expect(fixture.startRootRun).not.toHaveBeenCalled();
  },
);

function makeLocalCommandHarness(input: {
  readonly text: string;
  readonly manualContinuation?: boolean;
  readonly nativeResumeUnsupported?: boolean;
  readonly steeringRestart?: boolean;
  readonly nativeGoals?: boolean;
  readonly canForkWhileSourceRunning?: boolean;
  readonly exposesNativeTurnId?: boolean;
  readonly goalDriver?: "opencode" | "antigravity";
  readonly branch?: string;
  readonly worktreePath?: string;
  readonly worktreesDir?: string;
  readonly workspaceRoot?: string;
  readonly gitWorkflow?: GitWorkflow.GitWorkflowService["Service"];
  readonly fileSystem?: FileSystem.FileSystem;
  readonly runSetup?: ProjectSetupScriptRunner.ProjectSetupScriptRunner["Service"]["runForThread"];
  readonly recreatedBeforeDispatch?: boolean;
  readonly previousNativeSession?: boolean;
  readonly previousMessages?: ReadonlyArray<string>;
  readonly threadId?: ThreadId;
  readonly createdBy?: "agent" | "system";
  readonly scheduledTaskId?: ScheduledTaskId;
  readonly logoutFailure?: string;
  readonly openFailure?: unknown;
  readonly ensureThreadFailure?: unknown;
  readonly historyReadFailureAfterFallback?: unknown;
  readonly resumeFailure?: ProviderAdapter.ProviderAdapterError;
  readonly interruptOpen?: boolean;
  readonly interruptRunBeforeOpenFailure?: boolean;
  readonly writeFailure?: unknown;
  readonly failReadsAfterRunning?: boolean;
  readonly missingProviderSession?: boolean;
  readonly recoveryReadFailure?: string;
  readonly previousTurn?: {
    readonly runStatus: "failed" | "completed" | "interrupted";
    readonly turnStatus: "running" | "completed" | "interrupted";
    readonly differentThread?: boolean;
    readonly liveSession?: boolean;
    readonly interruptFailure?: boolean;
    readonly interruptCurrentRun?: boolean;
    /** Puts the running turn on an attempt a steering restart superseded. */
    readonly supersededTurn?: boolean;
  };
  /**
   * Run 1 completed and run 2 was rolled back; rollback replaced the native session with a fresh
   * one holding none of the kept turns, and the provider cannot roll its conversation back.
   */
  readonly recoveryAfterRollback?: boolean;
  /**
   * A side chat whose context targets this run, an earlier run that failed or was cancelled before
   * the provider, or an earlier run that delivered it. `nativeForkFrom` plans a native fork of the
   * parent. `switchedProvider` puts the earlier run and its context on another provider thread.
   */
  readonly sideChat?: {
    readonly contextRun: "current" | "failed" | "cancelled" | "delivered";
    readonly unsentResume?: boolean;
    readonly repeatedResume?: boolean;
    readonly acceptedResume?: boolean;
    readonly restartedResume?: boolean;
    readonly nativeForkFrom?: "idle" | "busy";
    readonly sourceBoundary?: "native" | "synthetic";
    readonly sourceRolledBack?: boolean;
    readonly switchedProvider?: boolean;
    readonly threadRuntimeMode?: OrchestrationV2ThreadProjection["thread"]["runtimeMode"];
  };
  readonly nativeStart?: "accepted" | "ack-lost" | "handoff-failure";
  readonly direction?: "pause" | "resume";
  readonly retryThenContextFailure?: boolean;
  readonly initialRunStatus?: OrchestrationV2ThreadProjection["runs"][number]["status"];
  readonly skipStartAt?: "load" | "running-write" | "preparation" | "last-check" | "handoff";
  readonly failFinalization?: boolean;
  readonly beforeBaseline?: Effect.Effect<void>;
  readonly mockRunExecution?: boolean;
  readonly acquireWorkspace?: WorkspaceAcquisition.WorkspaceAcquisition["Service"]["acquire"];
  readonly onMessageDelivery?: (messageId: MessageId, delivered: boolean) => Effect.Effect<void>;
}) {
  const settledRuns: Array<string> = [];
  const now = DateTime.makeUnsafe("2026-09-04T12:00:00Z");
  const threadId = input.threadId ?? ThreadId.make("thread-native-account-command");
  const runId = RunId.make("run-native-account-command");
  const rootNodeId = NodeId.make("root-native-account-command");
  const attemptId = RunAttemptId.make("attempt-native-account-command");
  const providerThreadId = ProviderThreadId.make("new-provider-thread");
  const providerSessionId = ProviderSessionId.make("new-provider-session");
  const oldProviderThreadId = ProviderThreadId.make("existing-native-provider-thread");
  const oldInstanceId = ProviderInstanceId.make("antigravity-personal");
  const newInstanceId = ProviderInstanceId.make("codex-personal");
  const checkpointScopeId = CheckpointScopeId.make("scope-native-account-command");
  const messageId = MessageId.make(
    input.nativeStart === undefined
      ? "message-native-account-command"
      : `environment-pause:fixture:${threadId}:${input.direction ?? "pause"}:0`,
  );
  const run: OrchestrationV2ThreadProjection["runs"][number] = {
    ...(input.manualContinuation ? { manualContinuationOfRunId: RunId.make("stopped-run") } : {}),
    id: runId,
    threadId,
    ordinal: 2,
    providerInstanceId: newInstanceId,
    modelSelection: { instanceId: newInstanceId, model: "gpt-5.4" },
    providerThreadId,
    userMessageId: messageId,
    rootNodeId,
    activeAttemptId: attemptId,
    status: input.initialRunStatus ?? "starting",
    requestedAt: now,
    startedAt: null,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  };
  const providerThread: OrchestrationV2ThreadProjection["providerThreads"][number] = {
    id: providerThreadId,
    driver: ProviderDriverKind.make(
      input.nativeGoals === undefined ? "codex" : (input.goalDriver ?? "opencode"),
    ),
    providerInstanceId: newInstanceId,
    providerSessionId: input.missingProviderSession === true ? null : providerSessionId,
    appThreadId: threadId,
    ownerNodeId: null,
    nativeThreadRef: null,
    nativeConversationHeadRef: null,
    status: "not_loaded",
    firstRunOrdinal: 2,
    lastRunOrdinal: 2,
    handoffIds: [],
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
  };
  const message: OrchestrationV2ThreadProjection["messages"][number] = {
    id: messageId,
    threadId,
    runId,
    nodeId: rootNodeId,
    role: "user",
    text: input.text,
    attachments: [],
    streaming: false,
    createdBy: input.createdBy ?? "user",
    creationSource: input.createdBy === undefined ? "web" : "mcp",
    ...(input.scheduledTaskId === undefined ? {} : { scheduledTaskId: input.scheduledTaskId }),
    createdAt: now,
    updatedAt: now,
  };
  let projection: OrchestrationV2ThreadProjection = {
    thread: {
      id: threadId,
      projectId: ProjectId.make("project-native-account-command"),
      title: "Example thread",
      createdBy: "user",
      creationSource: "web",
      providerInstanceId: newInstanceId,
      modelSelection: run.modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      activeProviderThreadId: providerThreadId,
      branch: input.worktreePath === undefined ? null : (input.branch ?? "feature/restore"),
      worktreePath: input.worktreePath ?? null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      deletedAt: null,
      settledAt: null,
      settledOverride: null,
      lastVisitedAt: null,
    },
    runs: [
      ...(input.previousNativeSession
        ? [
            {
              ...run,
              id: RunId.make("previous-native-run"),
              ordinal: 1,
              status: "completed" as const,
              providerInstanceId: oldInstanceId,
              providerThreadId: oldProviderThreadId,
            },
          ]
        : []),
      run,
    ],
    attempts: [
      {
        id: attemptId,
        runId,
        rootNodeId,
        attemptOrdinal: 1,
        providerInstanceId: newInstanceId,
        providerThreadId,
        providerTurnId: null,
        reason: input.steeringRestart ? "steering_restart" : "initial",
        status: "pending",
        startedAt: null,
        completedAt: null,
      },
    ],
    nodes: [
      {
        id: rootNodeId,
        threadId,
        runId,
        parentNodeId: null,
        rootNodeId,
        kind: "root_turn",
        status: "pending",
        countsForRun: true,
        providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId,
        startedAt: null,
        completedAt: null,
      },
    ],
    providerThreads: [
      ...(input.previousNativeSession
        ? [
            {
              ...providerThread,
              id: oldProviderThreadId,
              providerInstanceId: oldInstanceId,
              driver: ProviderDriverKind.make("antigravity"),
              lastRunOrdinal: 1,
              nativeThreadRef: {
                driver: ProviderDriverKind.make("antigravity"),
                nativeId: "existing-session",
                strength: "strong" as const,
              },
            },
          ]
        : []),
      providerThread,
    ],
    messages: [
      ...(input.previousMessages ?? []).map((text, index) => ({
        ...message,
        id: MessageId.make(`previous-message-${index}`),
        text,
      })),
      message,
    ],
    checkpointScopes: [
      {
        id: checkpointScopeId,
        threadId,
        runId,
        nodeId: rootNodeId,
        parentScopeId: null,
        providerThreadId,
        kind: "root_run",
        ordinalWithinParent: 0,
        advancesAppRunCount: true,
        cwd: "/tmp/native-account-command",
        createdAt: now,
      },
    ],
    providerSessions: [],
    providerTurns: [],
    contextHandoffs: [],
    contextTransfers: [],
    turnItems: [],
    visibleTurnItems: [],
    runtimeRequests: [],
    subagents: [],
    plans: [],
    checkpoints: [],
    updatedAt: now,
  };
  const parentThreadId = ThreadId.make("side-chat-parent");
  const parentRunId = RunId.make("side-chat-parent-run");
  const parentProviderThread = {
    ...providerThread,
    id: ProviderThreadId.make("side-chat-parent-provider-thread"),
    appThreadId: parentThreadId,
    nativeThreadRef: {
      driver: providerThread.driver,
      nativeId: "side-chat-parent-native",
      strength: "strong" as const,
    },
  };
  const parentProviderTurn = (ordinal: number, attemptRunId: RunId) => ({
    attempt: {
      ...projection.attempts[0]!,
      id: RunAttemptId.make(`side-chat-parent-attempt-${ordinal}`),
      runId: attemptRunId,
      providerThreadId: parentProviderThread.id,
      status: "completed" as const,
    },
    turn: {
      id: ProviderTurnId.make(`side-chat-parent-turn-${ordinal}`),
      providerThreadId: parentProviderThread.id,
      nodeId: rootNodeId,
      runAttemptId: RunAttemptId.make(`side-chat-parent-attempt-${ordinal}`),
      nativeTurnRef:
        ordinal === 1 && input.sideChat?.sourceBoundary === "synthetic"
          ? null
          : {
              driver: providerThread.driver,
              nativeId: `side-chat-parent-native-turn-${ordinal}`,
              strength: "strong" as const,
            },
      ordinal,
      status: "completed" as const,
      startedAt: now,
      completedAt: now,
    },
  });
  const parentRolledBackRunId = RunId.make("side-chat-parent-rolled-back-run");
  const parentTurns = [
    parentProviderTurn(1, parentRunId),
    parentProviderTurn(2, parentRolledBackRunId),
  ];
  const parentRecords = {
    ...projection,
    thread: { ...projection.thread, id: parentThreadId },
    runs: [
      {
        ...run,
        id: parentRunId,
        threadId: parentThreadId,
        ordinal: 1,
        providerThreadId: parentProviderThread.id,
        activeAttemptId: parentTurns[0]!.attempt.id,
        status:
          input.sideChat?.sourceRolledBack === true
            ? ("rolled_back" as const)
            : ("completed" as const),
        completedAt: now,
      },
      {
        ...run,
        id: parentRolledBackRunId,
        threadId: parentThreadId,
        ordinal: 2,
        providerThreadId: parentProviderThread.id,
        activeAttemptId: parentTurns[1]!.attempt.id,
        status: "rolled_back" as const,
        completedAt: now,
      },
      ...(input.sideChat?.nativeForkFrom === "busy"
        ? [
            {
              ...run,
              id: RunId.make("side-chat-parent-busy-run"),
              threadId: parentThreadId,
              ordinal: 3,
              providerThreadId: parentProviderThread.id,
              status: "running" as const,
            },
          ]
        : []),
    ],
    providerThreads: [parentProviderThread],
    attempts: parentTurns.map(({ attempt }) => attempt),
    providerTurns: parentTurns.map(({ turn }) => turn),
    turnItems: [],
  };
  if (input.sideChat !== undefined) {
    const earlierRunId = RunId.make("side-chat-earlier-run");
    projection = {
      ...projection,
      thread: {
        ...projection.thread,
        runtimeMode: input.sideChat.threadRuntimeMode ?? "full-access",
        lineage: {
          parentThreadId,
          relationshipToParent: "fork",
          rootThreadId: parentThreadId,
          sideChat: true,
        },
      },
      runs:
        input.sideChat.contextRun === "current"
          ? projection.runs
          : [
              {
                ...run,
                id: earlierRunId,
                ordinal: 1,
                userMessageId: MessageId.make("side-chat-earlier-message"),
                activeAttemptId: RunAttemptId.make("side-chat-earlier-attempt"),
                ...(input.sideChat.switchedProvider
                  ? { providerThreadId: oldProviderThreadId }
                  : {}),
                status:
                  input.sideChat.contextRun === "delivered"
                    ? "completed"
                    : input.sideChat.contextRun,
                completedAt: now,
              },
              run,
            ],
      contextTransfers:
        input.sideChat.nativeForkFrom === undefined
          ? []
          : [
              {
                id: ContextTransferId.make("side-chat-fork"),
                type: "fork",
                sourceThreadId: parentThreadId,
                targetThreadId: threadId,
                sourcePoint: { threadId: parentThreadId, runId: parentRunId },
                basePoint: null,
                sourceProviderInstanceId: newInstanceId,
                targetProviderInstanceId: newInstanceId,
                targetRunId: runId,
                status: "pending",
                resolution: null,
                createdBy: "user",
                error: null,
                createdAt: now,
                updatedAt: now,
                consumedAt: null,
              },
            ],
      contextHandoffs: [
        {
          id: ContextHandoffId.make("side-chat-context"),
          transferId: ContextTransferId.make("side-chat-fork"),
          threadId,
          targetRunId: input.sideChat.contextRun === "current" ? runId : earlierRunId,
          fromProviderThreadIds: [],
          toProviderThreadId: input.sideChat.switchedProvider
            ? oldProviderThreadId
            : providerThreadId,
          coveredRunOrdinals: { from: 1, to: 1 },
          strategy: "manual_context",
          status: "ready",
          summaryMessageId: null,
          summaryText: "SIDE_CHAT_CONTEXT",
          createdByProviderInstanceId: null,
          createdAt: now,
          updatedAt: now,
          ...(input.sideChat.contextRun === "delivered"
            ? {
                delivery: {
                  nativeThreadId: "side-chat-native",
                  status: "inline" as const,
                  itemIds: [],
                },
              }
            : {}),
        },
      ],
    };
  }
  if (input.sideChat?.unsentResume) {
    const originalMessageId = MessageId.make("original-unsent-message");
    projection = {
      ...projection,
      runs: [
        {
          ...run,
          id: RunId.make("stopped-run"),
          manualContinuationOfRunId: undefined,
          userMessageId: originalMessageId,
          status: "interrupted",
          ordinal: 1,
        },
        ...projection.runs,
      ],
      messages: [
        { ...message, id: originalMessageId, text: "Original request" },
        ...projection.messages,
      ],
    };
  }
  if (input.sideChat?.repeatedResume) {
    const retry = RunId.make("stopped-resume");
    projection = {
      ...projection,
      runs: projection.runs
        .map((r) => (r.id === runId ? { ...r, manualContinuationOfRunId: retry } : r))
        .concat({
          ...run,
          id: retry,
          manualContinuationOfRunId: RunId.make("stopped-run"),
          status: "interrupted",
        }),
    };
  }
  if (input.sideChat?.acceptedResume) {
    const acceptedId = RunAttemptId.make("accepted-original");
    projection = {
      ...projection,
      attempts: [
        ...projection.attempts,
        {
          ...projection.attempts[0]!,
          id: acceptedId,
          runId: RunId.make("stopped-run"),
          providerThreadId: oldProviderThreadId,
          status: "interrupted",
        },
        ...(input.sideChat.restartedResume
          ? [
              {
                ...projection.attempts[0]!,
                id: RunAttemptId.make("unaccepted-replacement"),
                runId: RunId.make("stopped-run"),
                attemptOrdinal: 2,
                reason: "steering_restart" as const,
                status: "interrupted" as const,
              },
            ]
          : []),
      ],
      providerTurns: [
        ...projection.providerTurns,
        {
          id: ProviderTurnId.make("accepted-original-turn"),
          runAttemptId: acceptedId,
          providerThreadId: oldProviderThreadId,
          nodeId: rootNodeId,
          ordinal: 1,
          nativeTurnRef: null,
          status: "interrupted",
          startedAt: now,
          completedAt: now,
        },
      ],
    };
  }
  if ("historyReadFailureAfterFallback" in input || "resumeFailure" in input) {
    const nativeThreadRef = {
      driver: providerThread.driver,
      nativeId: "native-resume-thread",
      strength: "strong" as const,
    };
    projection = {
      ...projection,
      providerThreads: projection.providerThreads.map((candidate) =>
        candidate.id === providerThreadId ? { ...candidate, nativeThreadRef } : candidate,
      ),
    };
  }
  const previousTurnId = ProviderTurnId.make("previous-provider-turn");
  if (input.previousTurn !== undefined) {
    const previousRunId = RunId.make("previous-failed-run");
    const previousAttemptId = RunAttemptId.make("previous-failed-attempt");
    const steeredAttemptId = RunAttemptId.make("previous-steered-attempt");
    const previousProviderThreadId = input.previousTurn.differentThread
      ? oldProviderThreadId
      : providerThreadId;
    projection = {
      ...projection,
      attempts: [
        {
          id: previousAttemptId,
          runId: previousRunId,
          attemptOrdinal: 1,
          rootNodeId: NodeId.make("previous-root"),
          providerInstanceId: newInstanceId,
          providerThreadId: previousProviderThreadId,
          providerTurnId: null,
          reason: "initial",
          status: input.previousTurn.supersededTurn === true ? "superseded" : "interrupted",
          startedAt: now,
          completedAt: now,
        },
        ...(input.previousTurn.supersededTurn === true
          ? [
              {
                id: steeredAttemptId,
                runId: previousRunId,
                attemptOrdinal: 2,
                rootNodeId: NodeId.make("previous-steered-root"),
                providerInstanceId: newInstanceId,
                providerThreadId: previousProviderThreadId,
                providerTurnId: null,
                reason: "steering_restart" as const,
                status: "interrupted" as const,
                startedAt: null,
                completedAt: now,
              },
            ]
          : []),
        ...projection.attempts,
      ],
      runs: [
        {
          ...run,
          id: previousRunId,
          ordinal: 1,
          status: input.previousTurn.runStatus,
          rootNodeId:
            input.previousTurn.supersededTurn === true
              ? NodeId.make("previous-steered-root")
              : NodeId.make("previous-root"),
          activeAttemptId:
            input.previousTurn.supersededTurn === true ? steeredAttemptId : previousAttemptId,
          providerThreadId: previousProviderThreadId,
          completedAt: now,
        },
        run,
      ],
      providerThreads: [
        {
          ...providerThread,
          nativeThreadRef: {
            driver: providerThread.driver,
            nativeId: "existing-native-conversation",
            strength: "strong",
          },
        },
      ],
      providerTurns: [
        // The steered attempt reached the provider once; only the earlier attempt's
        // turn is still running when the run was interrupted.
        ...(input.previousTurn.supersededTurn === true
          ? [
              {
                id: ProviderTurnId.make("previous-steered-turn"),
                providerThreadId: previousProviderThreadId,
                nodeId: NodeId.make("previous-steered-root"),
                runAttemptId: steeredAttemptId,
                ordinal: 0,
                nativeTurnRef: null,
                status: "interrupted" as const,
                startedAt: now,
                completedAt: now,
              },
            ]
          : []),
        {
          id: previousTurnId,
          providerThreadId: previousProviderThreadId,
          nodeId: NodeId.make("previous-root"),
          runAttemptId: previousAttemptId,
          ordinal: 1,
          nativeTurnRef: null,
          status: input.previousTurn.turnStatus,
          startedAt: now,
          completedAt: input.previousTurn.turnStatus === "running" ? null : now,
        },
      ],
    };
  }
  let recoveryHistoryItems: Array<OrchestrationV2TurnItem> = [];
  if (input.recoveryAfterRollback === true) {
    const priorSpecs = [
      { ordinal: 1, status: "completed" as const },
      { ordinal: 2, status: "rolled_back" as const },
    ];
    const priors = priorSpecs.map((spec) => {
      const priorRunId = RunId.make(`recovery-run-${spec.ordinal}`);
      const priorAttemptId = RunAttemptId.make(`recovery-attempt-${spec.ordinal}`);
      const priorRootNodeId = NodeId.make(`recovery-root-${spec.ordinal}`);
      const priorMessageId = MessageId.make(`recovery-message-${spec.ordinal}`);
      const priorText =
        spec.status === "completed"
          ? `Kept request ${spec.ordinal}`
          : `Rolled back request ${spec.ordinal}`;
      return {
        run: {
          ...run,
          id: priorRunId,
          ordinal: spec.ordinal,
          userMessageId: priorMessageId,
          rootNodeId: priorRootNodeId,
          activeAttemptId: priorAttemptId,
          status: spec.status,
          startedAt: now,
          completedAt: now,
        },
        attempt: {
          ...projection.attempts[0]!,
          id: priorAttemptId,
          runId: priorRunId,
          rootNodeId: priorRootNodeId,
          attemptOrdinal: 1,
          providerTurnId: null,
          status: "completed" as const,
          nativeThreadId: "pre-rollback-native-session",
          startedAt: now,
          completedAt: now,
        },
        turn: {
          id: ProviderTurnId.make(`recovery-turn-${spec.ordinal}`),
          providerThreadId,
          nodeId: priorRootNodeId,
          runAttemptId: priorAttemptId,
          nativeTurnRef: {
            driver: providerThread.driver,
            nativeId: `pre-rollback-turn-${spec.ordinal}`,
            strength: "strong" as const,
          },
          ordinal: spec.ordinal,
          status: "completed" as const,
          startedAt: now,
          completedAt: now,
        },
        message: {
          ...message,
          id: priorMessageId,
          runId: priorRunId,
          nodeId: priorRootNodeId,
          text: priorText,
        },
        item: {
          id: TurnItemId.make(`recovery-item-${spec.ordinal}`),
          threadId,
          runId: priorRunId,
          nodeId: priorRootNodeId,
          providerThreadId,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: spec.ordinal * 1_000_000 + 1,
          status: "completed" as const,
          title: null,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          createdBy: "user" as const,
          creationSource: "server" as const,
          type: "user_message" as const,
          messageId: priorMessageId,
          inputIntent: "turn_start" as const,
          text: priorText,
          attachments: [],
        } satisfies OrchestrationV2TurnItem,
      };
    });
    recoveryHistoryItems = priors.map((prior) => prior.item);
    projection = {
      ...projection,
      runs: [...priors.map((prior) => prior.run), { ...run, ordinal: 3 }],
      messages: [...priors.map((prior) => prior.message), ...projection.messages],
      attempts: [...priors.map((prior) => prior.attempt), ...projection.attempts],
      providerThreads: [
        {
          ...providerThread,
          status: "idle" as const,
          firstRunOrdinal: 1,
          lastRunOrdinal: 1,
          nativeThreadRef: {
            driver: providerThread.driver,
            nativeId: "replacement-native-session",
            strength: "strong" as const,
          },
          nativeMetadata: { itemIdentityVersion: 2 },
        },
      ],
      providerTurns: priors.map((prior) => prior.turn),
      turnItems: recoveryHistoryItems,
    };
  }
  let providerBusy =
    (input.previousTurn?.runStatus === "failed" ||
      input.previousTurn?.runStatus === "interrupted") &&
    input.previousTurn.turnStatus === "running" &&
    !input.previousTurn.differentThread &&
    input.previousTurn.liveSession !== false;
  const interruptTurn = vi.fn((request: ProviderAdapter.ProviderAdapterInterruptInput) =>
    Effect.gen(function* () {
      expect(request.providerTurnId).toBe(previousTurnId);
      expect(request.providerThread.id).toBe(providerThreadId);
      if (input.previousTurn?.interruptFailure) {
        return yield* new ProviderAdapter.ProviderAdapterInterruptError({
          driver: providerThread.driver,
          providerThreadId,
          providerTurnId: request.providerTurnId,
          cause: "provider interrupt failed",
        });
      }
      providerBusy = false;
      if (input.previousTurn?.interruptCurrentRun) interruptRun();
    }),
  );
  if (input.nativeStart === "handoff-failure" || input.skipStartAt === "handoff") {
    projection = {
      ...projection,
      contextHandoffs: [
        {
          id: ContextHandoffId.make("handoff-fixture"),
          threadId,
          targetRunId: runId,
          fromProviderThreadIds: [providerThreadId],
          toProviderThreadId: providerThreadId,
          coveredRunOrdinals: { from: 1, to: 1 },
          strategy: "manual_context",
          status: "ready",
          summaryMessageId: null,
          summaryText: "Example previous context",
          createdByProviderInstanceId: newInstanceId,
          createdAt: now,
          updatedAt: now,
        },
      ],
    };
  }
  const nativePrompts: string[] = [];
  const nativeSession: ProviderAdapter.ProviderAdapterSessionRuntime = {
    instanceId: newInstanceId,
    driver: providerThread.driver,
    providerSessionId,
    providerSession: {
      id: providerSessionId,
      driver: providerThread.driver,
      providerInstanceId: newInstanceId,
      status: "ready",
      cwd: "/tmp/native-account-command",
      model: null,
      capabilities: CodexProviderCapabilities,
      createdAt: now,
      updatedAt: now,
      lastError: null,
    },
    events: Stream.never,
    ensureThread: () =>
      Effect.sync((): OrchestrationV2ThreadProjection["providerThreads"][number] => {
        if (input.skipStartAt === "load") interruptRun();
        return {
          ...providerThread,
          nativeThreadRef: {
            driver: providerThread.driver,
            nativeId: "native-fixture",
            strength: "strong",
          },
        };
      }),
    ...(input.skipStartAt === "last-check"
      ? {
          subscribeEvents: () =>
            Effect.sync(() => {
              interruptRun();
              return { events: Stream.never, close: Effect.void };
            }),
        }
      : {}),
    resumeThread: () => Effect.die("unused resume"),
    injectHistory: () =>
      input.skipStartAt === "handoff"
        ? Effect.sync(() => {
            interruptRun();
            return true;
          })
        : Effect.fail(
            new ProviderAdapter.ProviderAdapterEventStreamError({
              driver: providerThread.driver,
              providerSessionId,
              cause: "History preparation failed before prompt start",
            }),
          ),
    startTurn: (turn) =>
      Effect.sync(() => {
        nativePrompts.push(turn.message.text);
      }).pipe(
        Effect.andThen(
          input.nativeStart === "ack-lost"
            ? Effect.fail(
                new ProviderAdapter.ProviderAdapterTurnStartError({
                  driver: providerThread.driver,
                  threadId,
                  providerThreadId,
                  runId,
                  cause: "Native prompt received, acknowledgement lost",
                }),
              )
            : Effect.void,
        ),
      ),
    steerTurn: () => Effect.die("unused steer"),
    interruptTurn: () => Effect.die("unused interrupt"),
    respondToRuntimeRequest: () => Effect.die("unused response"),
    readThreadSnapshot: () => Effect.die("unused snapshot"),
    rollbackThread: () => Effect.die("unused rollback"),
    forkThread: () => Effect.die("unused fork"),
  };
  const events: Array<OrchestrationV2DomainEvent> = [];
  const interruptRun = () => {
    projection = {
      ...projection,
      runs: projection.runs.map((candidate) =>
        candidate.id === runId
          ? { ...candidate, status: "interrupted", completedAt: now }
          : candidate,
      ),
    };
  };
  const ensureThread = vi.fn(() =>
    Effect.sync(() => {
      if (input.interruptRunBeforeOpenFailure === true) interruptRun();
    }).pipe(
      Effect.andThen(
        Effect.fail(
          new ProviderAdapter.ProviderAdapterEventStreamError({
            driver: providerThread.driver,
            providerSessionId,
            cause: input.ensureThreadFailure,
          }),
        ),
      ),
    ),
  );
  const fallbackEnsureThread = vi.fn(() => Effect.succeed(providerThread));
  const providerSession = {
    id: providerSessionId,
    driver: providerThread.driver,
    providerInstanceId: newInstanceId,
    status: "ready",
    cwd: "/tmp/native-account-command",
    model: null,
    capabilities: {
      ...CodexProviderCapabilities,
      threads: {
        ...CodexProviderCapabilities.threads,
        canForkWhileSourceRunning:
          input.canForkWhileSourceRunning ??
          CodexProviderCapabilities.threads.canForkWhileSourceRunning,
      },
      turns: {
        ...CodexProviderCapabilities.turns,
        exposesNativeTurnId:
          input.exposesNativeTurnId ?? CodexProviderCapabilities.turns.exposesNativeTurnId,
        ...(input.nativeGoals === undefined ? {} : { supportsNativeGoals: input.nativeGoals }),
      },
      checkpointing: {
        ...CodexProviderCapabilities.checkpointing,
        providerCanRollbackConversation:
          input.recoveryAfterRollback === true
            ? false
            : CodexProviderCapabilities.checkpointing.providerCanRollbackConversation,
      },
    },
    createdAt: now,
    updatedAt: now,
    lastError: null,
  };
  const resumeFallbackSession = {
    driver: providerThread.driver,
    providerSession,
    resumeThread: () =>
      Effect.fail(
        input.resumeFailure ??
          new ProviderAdapter.ProviderAdapterEventStreamError({
            driver: providerThread.driver,
            providerSessionId,
            cause: "native thread is gone",
          }),
      ),
    ensureThread: fallbackEnsureThread,
  };
  const startTurn = vi.fn((_turn: ProviderAdapter.ProviderAdapterTurnInput) => Effect.void);
  const sideChatThread = {
    ...providerThread,
    nativeThreadRef: {
      driver: providerThread.driver,
      nativeId: "side-chat-native",
      strength: "strong" as const,
    },
  };
  const forkThread = vi.fn<ProviderAdapter.ProviderAdapterSessionRuntime["forkThread"]>(() =>
    Effect.succeed(sideChatThread),
  );
  const sideChatSession = {
    driver: providerThread.driver,
    providerSession,
    ensureThread: () => Effect.succeed(sideChatThread),
    resumeThread: () => Effect.succeed(sideChatThread),
    forkThread,
    startTurn,
    resumeTurn: input.nativeResumeUnsupported
      ? undefined
      : (input: ProviderAdapter.ProviderAdapterResumeTurnInput) =>
          startTurn(ProviderAdapter.resumeTurnInput(input)),
  };
  const open = vi.fn<ProviderSessionManager.ProviderSessionManagerV2Shape["open"]>(() =>
    input.sideChat !== undefined
      ? Effect.succeed(sideChatSession as never)
      : input.interruptOpen === true
        ? Effect.interrupt
        : "historyReadFailureAfterFallback" in input || "resumeFailure" in input
          ? Effect.succeed(resumeFallbackSession as never)
          : "ensureThreadFailure" in input
            ? Effect.succeed({ driver: providerThread.driver, ensureThread } as never)
            : "openFailure" in input
              ? Effect.sync(() => {
                  if (input.interruptRunBeforeOpenFailure === true) interruptRun();
                }).pipe(
                  Effect.andThen(
                    Effect.fail(
                      new ProviderSessionManager.ProviderSessionOpenError({
                        instanceId: newInstanceId,
                        providerSessionId,
                        cause: input.openFailure,
                      }),
                    ),
                  ),
                )
              : input.nativeStart !== undefined
                ? Effect.succeed(nativeSession)
                : input.failReadsAfterRunning === true || input.previousTurn !== undefined
                  ? Effect.succeed({
                      driver: providerThread.driver,
                      providerSession,
                      ensureThread: () => Effect.succeed(providerThread),
                      resumeThread: () => Effect.succeed(projection.providerThreads[0]),
                    } as never)
                  : input.recoveryAfterRollback === true
                    ? Effect.succeed({
                        driver: providerThread.driver,
                        providerSession,
                        ensureThread: () => Effect.succeed(projection.providerThreads[0]!),
                        resumeThread: () => Effect.succeed(projection.providerThreads[0]!),
                        startTurn,
                        resumeTurn: (resumeInput: ProviderAdapter.ProviderAdapterResumeTurnInput) =>
                          startTurn(ProviderAdapter.resumeTurnInput(resumeInput)),
                      } as never)
                    : Effect.die("A local command must not open a native session."),
  );
  const startRootRun = vi.fn<
    (
      input: RunExecutionService.RunExecutionServiceV2StartRootRunInput,
    ) => Effect.Effect<void, RunExecutionService.RunExecutionServiceV2Error>
  >((runInput) =>
    input.sideChat !== undefined || input.recoveryAfterRollback === true
      ? (runInput.resume
          ? runInput.session.resumeTurn!({
              ...runInput,
              messageId: runInput.message.messageId,
            } as never)
          : runInput.session.startTurn(runInput as never)
        ).pipe(Effect.orDie)
      : input.failReadsAfterRunning === true || input.previousTurn !== undefined
        ? Effect.suspend(() =>
            providerBusy ? Effect.die("The previous provider turn is still running.") : Effect.void,
          )
        : Effect.die("A local command must not start a native turn."),
  );
  const failReadIfRunning = Effect.suspend(() =>
    input.failReadsAfterRunning === true &&
    projection.runs.find((candidate) => candidate.id === runId)?.status === "running"
      ? Effect.fail(
          new ProjectionStore.ProjectionStoreReadError({ threadId, cause: "database unavailable" }),
        )
      : Effect.void,
  );
  const tryHandlePromptCommand = vi.fn(() =>
    input.logoutFailure === undefined
      ? Effect.succeed(true)
      : Effect.fail(
          new ProviderSetupError({
            instanceId: oldInstanceId,
            operation: "logout",
            detail: input.logoutFailure,
          }),
        ),
  );
  const writeIfRunCurrent = vi.fn<EventSink.EventSinkV2["Service"]["writeIfRunCurrent"]>(
    ({ events: incoming, activeAttemptId, expectedStatus }) =>
      "writeFailure" in input || (input.failFinalization === true && expectedStatus === "running")
        ? Effect.fail(
            new EventSink.EventSinkWriteError({
              eventCount: incoming.length,
              cause: input.writeFailure,
            }),
          )
        : Effect.sync(() => {
            if (input.skipStartAt === "running-write" && expectedStatus === "starting")
              interruptRun();
            const current = projection.runs.find((candidate) => candidate.id === runId);
            const committed =
              current !== undefined &&
              current.activeAttemptId === activeAttemptId &&
              current.status === expectedStatus;
            if (committed) {
              for (const event of incoming) {
                expect(isDomainEvent(event)).toBe(true);
                events.push(event);
                projection = ProjectionStore.applyToProjection(projection, event);
              }
            }
            return { committed, storedEvents: [] };
          }),
  );
  const resolveRuntimePolicy = vi.fn(
    ({ thread }: Parameters<RuntimePolicy.RuntimePolicyV2Shape["resolve"]>[0]) =>
      Effect.succeed({
        cwd: thread.worktreePath ?? "/tmp/native-account-command",
        runtimeMode: thread.runtimeMode,
      } as never),
  );
  const updateWorktreeSubmodules = vi.fn<
    GitWorkflow.GitWorkflowService["Service"]["updateWorktreeSubmodules"]
  >(() => Effect.void);
  const createWorktree = vi.fn<GitWorkflow.GitWorkflowService["Service"]["createWorktree"]>(() =>
    Effect.succeed({} as never),
  );
  const getThreadRecords = vi.fn<ProjectionStore.ProjectionStoreV2Shape["getThreadRecords"]>((id) =>
    Effect.succeed(id === parentThreadId ? parentRecords : projection),
  );
  const prepareProviderHandoff = vi.fn<
    ContextHandoffService.ContextHandoffServiceV2["Service"]["prepareProviderHandoff"]
  >((handoff) =>
    input.sideChat?.nativeForkFrom === undefined && input.recoveryAfterRollback !== true
      ? Effect.die("history read must fail first")
      : Effect.succeed({
          ...handoff,
          id: ContextHandoffId.make("side-chat-fork-context"),
          createdByProviderInstanceId: handoff.toProviderInstanceId,
          status: "ready",
          summaryMessageId: null,
          summaryText: "PARENT_HISTORY",
          updatedAt: handoff.createdAt,
        }),
  );
  const getTurnStartContext = vi.fn(() =>
    Effect.suspend(() => {
      return input.retryThenContextFailure && nativePrompts.length > 0
        ? Effect.fail(
            new ProjectionStore.ProjectionStoreReadError({
              threadId,
              cause: "Retry context read failed",
            }),
          )
        : Effect.succeed({
            ...projection,
            routableSubagents: (projection.subagents ?? [])
              .filter(
                (subagent) =>
                  subagent.origin === "provider_native" && subagent.status === "completed",
              )
              .map(({ childThreadId, providerThreadId }) => ({
                childThreadId,
                providerThreadId,
              })),
            omittedCompletedRuns: false,
            hasConversation: projection.messages.some(
              (m) =>
                m.role === "user" &&
                (m.text.trim().toLowerCase() !== "/compact" || m.attachments.length > 0),
            ),
          });
    }),
  );
  const getInheritedBackgroundTurnItems = vi.fn<
    ProjectionStore.ProjectionStoreV2Shape["getInheritedBackgroundTurnItems"]
  >((params) =>
    input.recoveryReadFailure !== undefined
      ? Effect.fail(
          new ProjectionStore.ProjectionStoreReadError({
            threadId,
            cause: input.recoveryReadFailure,
          }),
        )
      : Effect.as(
          failReadIfRunning,
          RunExecutionService.selectInheritedBackgroundTurnItems({
            threadId: params.threadId,
            currentProviderThreadId: params.currentProviderThreadId,
            currentRunOrdinal: params.currentRunOrdinal,
            runs: projection.runs,
            turnItems: projection.turnItems,
          }),
        ),
  );
  const getThread = vi.fn<ProjectionStore.ProjectionStoreV2Shape["getThread"]>(() =>
    Effect.as(failReadIfRunning, projection.thread),
  );
  const getRun = vi.fn<ProjectionStore.ProjectionStoreV2Shape["getRun"]>((_threadId, id) =>
    Effect.as(
      failReadIfRunning,
      projection.runs.find((candidate) => candidate.id === id),
    ),
  );
  const recreatedBeforeDispatch = { pending: input.recreatedBeforeDispatch === true };
  const markSetupPending = vi.fn(() => Effect.void);
  const setupDone = vi.fn<ThreadWorktreeRestore["Service"]["setupDone"]>(() => Effect.void);
  let allocatedPositionCount = 0;
  const layer = ProviderTurnStart.layer.pipe(
    Layer.provide(
      input.acquireWorkspace === undefined
        ? WorkspaceAcquisitionTestkit.layer
        : WorkspaceAcquisitionTestkit.layerWith(input.acquireWorkspace),
    ),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ContextHandoffService.ContextHandoffServiceV2)({
          prepareProviderHandoff,
        }),
        Layer.mock(EventSink.EventSinkV2)({
          writeIfRunCurrent,
          write: ({ events: incoming }) =>
            Effect.sync(() => {
              for (const event of incoming) {
                events.push(event);
                projection = ProjectionStore.applyToProjection(projection, event);
              }
              return [];
            }),
        }),
        layerIdAllocator,
        Layer.mock(TurnItemPositionStore.TurnItemPositionStoreV2)({
          allocate: () => Effect.sync(() => allocatedPositionCount++),
        }),
        Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
          runForThread: input.runSetup ?? (() => Effect.succeed({ status: "no-script" })),
        }),
        Layer.mock(ThreadWorktreeRestore)({
          markSetupPending,
          setupDone,
          runSetupOnce: (_worktreePath, setup) => setup,
          pendingSetup: () =>
            Effect.sync(() => {
              if (!recreatedBeforeDispatch.pending || input.worktreePath === undefined) return;
              recreatedBeforeDispatch.pending = false;
              return {
                project: {
                  workspaceRoot: input.workspaceRoot ?? "/tmp/native-account-project",
                } as never,
                worktreePath: input.worktreePath,
              };
            }),
        }),
        layerNoTaskFolders,
        BackgroundCompactionService.layer,
        input.gitWorkflow === undefined
          ? Layer.mock(GitWorkflow.GitWorkflowService)({
              repositoryRoot: () => Effect.succeed(null),
              pruneWorktrees: () => Effect.void,
              listLocalBranchNames: () => Effect.succeed(["feature/restore"]),
              createWorktree,
              updateWorktreeSubmodules,
            })
          : Layer.succeed(GitWorkflow.GitWorkflowService, input.gitWorkflow),
        Layer.mock(ProjectService.ProjectService)({
          getById: () =>
            Effect.succeedSome({
              workspaceRoot: input.workspaceRoot ?? "/tmp/native-account-project",
            } as never),
        }),
        Layer.mock(ProjectStore.ProjectStoreV2)({
          get: () =>
            Effect.succeedSome({
              projectId: projection.thread.projectId,
              title: "Provider turn test",
              hasCustomTitle: false,
              workspaceRoot: input.workspaceRoot ?? "/tmp/native-account-project",
              defaultModelSelection: null,
              defaultThreadEnvMode: null,
              autoPull: false,
              faviconPath: null,
              projectIcon: null,
              scripts: [],
              trackedFolders: [],
              pinnedAt: null,
              archivedAt: null,
              createdAt: DateTime.formatIso(now),
              updatedAt: DateTime.formatIso(now),
              deletedAt: null,
            }),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getForkSourceRunIds: () => Effect.succeed(parentRecords.runs.map((run) => run.id)),
          getThreadRecords,
          getTurnStartContext,
          getTurnItem: () => Effect.succeed(null),
          getInheritedBackgroundTurnItems,
          getThread,
          getRun,
          getProviderSwitchHistory: (_threadId, runIds) =>
            Effect.map(failReadIfRunning, () =>
              projection.turnItems.filter(
                (item) => runIds === undefined || runIds.includes(item.runId),
              ),
            ),
          getTurnStartHistory: () =>
            input.recoveryAfterRollback === true
              ? Effect.succeed(recoveryHistoryItems)
              : input.sideChat !== undefined || input.previousTurn !== undefined
                ? Effect.succeed([])
                : Effect.fail(
                    new ProjectionStore.ProjectionStoreReadError({
                      threadId,
                      cause: input.historyReadFailureAfterFallback,
                    }),
                  ),
        }),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
          open,
          holdForTurnStart: (_input, effect) => effect,
          get: () =>
            Effect.succeed(
              input.previousTurn?.liveSession === false
                ? Option.none()
                : Option.some({
                    driver: providerThread.driver,
                    providerSessionId,
                    interruptTurn,
                  } as unknown as ProviderAdapter.ProviderAdapterSessionRuntime),
            ),
        }),
        Layer.mock(ProviderAuthService.ProviderAuthService)({ tryHandlePromptCommand }),
        input.nativeStart === undefined || input.mockRunExecution === true
          ? Layer.mock(RunExecutionService.RunExecutionServiceV2)({
              startRootRun,
              forkBaseline: () => Effect.succeed(Effect.void),
            })
          : RunExecutionService.layer.pipe(
              Layer.provide(ThreadViewers.layer),
              Layer.provide(NodeChildProcessSpawner.layer),
              Layer.provide(
                Layer.mergeAll(
                  ThreadCommandExecutor.layer,
                  McpAppModelContext.layerEmpty,
                  PreviewAgentActivity.layer,
                  Layer.mock(TurnItemPositionStore.TurnItemPositionStoreV2)({
                    allocate: () => Effect.succeed(1),
                  }),
                  Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
                  Layer.mock(CheckpointService.CheckpointServiceV2)({
                    captureBaseline: () =>
                      (input.beforeBaseline ?? Effect.void).pipe(
                        Effect.andThen(
                          input.skipStartAt === "preparation"
                            ? Effect.sync(interruptRun)
                            : Effect.void,
                        ),
                      ),
                  }),
                  Layer.mock(EventSink.EventSinkV2)({
                    writeIfRunCurrent,
                    consumeProviderEvents: (source, process, after) =>
                      source.pipe(
                        Stream.mapEffect((event) => process(event).pipe(Effect.andThen(after))),
                        Stream.takeUntil(Boolean),
                        Stream.runDrain,
                      ),
                  }),
                  layerIdAllocator,
                  Layer.mock(ProviderEventIngestor.ProviderEventIngestorV2)({
                    ingestNormalized: () => Effect.succeed([]),
                  }),
                  ServerSettings.layerTest(),
                ),
              ),
            ),
        Layer.succeed(ProviderUsageAnalytics.ProviderTurnAnalytics, {
          runStarted: () => Effect.void,
          turnCompleted: () => Effect.void,
          runSettled: (report) => Effect.sync(() => void settledRuns.push(report.status)),
        }),
        Layer.mock(RuntimePolicy.RuntimePolicyV2)({
          resolve: resolveRuntimePolicy,
        }),
      ),
    ),
    Layer.provide(
      input.fileSystem === undefined
        ? FileSystem.layerNoop({ exists: () => Effect.succeed(true) })
        : Layer.succeed(FileSystem.FileSystem, input.fileSystem),
    ),
    Layer.provide(layerWorktreeLocation(input.worktreesDir)),
    Layer.provide(DelegateLaunches.layer.pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty))),
  );
  return {
    layer,
    interruptRun,
    settledRuns,
    getThreadRecords,
    getTurnStartContext,
    getInheritedBackgroundTurnItems,
    getThread,
    getRun,
    setProjection: (next: OrchestrationV2ThreadProjection) => {
      projection = next;
    },
    resolveRuntimePolicy,
    createWorktree,
    updateWorktreeSubmodules,
    markSetupPending,
    setupDone,
    open,
    fallbackEnsureThread,
    writeIfRunCurrent,
    startRootRun,
    startTurn,
    forkThread,
    prepareProviderHandoff,
    interruptTurn,
    tryHandlePromptCommand,
    events,
    oldInstanceId,
    newInstanceId,
    attemptId,
    threadId,
    runId,
    messageId,
    nativePrompts,
    projection: () => projection,
    start: Effect.gen(function* () {
      yield* (yield* ProviderTurnStart.ProviderTurnStartServiceV2).start({
        threadId,
        runId,
        ...(input.onMessageDelivery === undefined
          ? {}
          : { onMessageDelivery: input.onMessageDelivery }),
      });
    }).pipe(Effect.provide(layer)),
    startWithRetry: Effect.gen(function* () {
      yield* (yield* ProviderTurnStart.ProviderTurnStartServiceV2).start({
        threadId,
        runId,
        willRetry: true,
        ...(input.onMessageDelivery === undefined
          ? {}
          : { onMessageDelivery: input.onMessageDelivery }),
      });
    }).pipe(Effect.provide(layer)),
  };
}

effectIt.effect.each(["snapshot-unavailable", "discarded", "blocked"] as const)(
  "settles a final workspace acquisition failure before provider start: %s",
  (reason) =>
    Effect.gen(function* () {
      const delivery = vi.fn(() => Effect.void);
      const failure = new WorkspaceAcquisition.WorkspaceUnavailableError({ reason });
      const acquireWorkspace = vi.fn(() => Effect.fail(failure));
      acquireWorkspace.mockImplementationOnce(() => Effect.interrupt);
      const harness = makeLocalCommandHarness({
        text: "Continue",
        worktreePath: `${managedWorktreesDir}/project/saved`,
        acquireWorkspace,
        onMessageDelivery: delivery,
      });
      const interrupted = yield* Effect.exit(harness.start);
      expect(interrupted._tag).toBe("Failure");
      if (interrupted._tag === "Failure")
        expect(Cause.hasInterruptsOnly(interrupted.cause)).toBe(true);
      expect(harness.events).toEqual([]);
      const retry = yield* Effect.result(harness.startWithRetry);
      expect(retry).toMatchObject({ _tag: "Failure", failure: { cause: failure } });
      expect(harness.events).toEqual([]);
      expect(delivery).not.toHaveBeenCalled();
      expect(harness.projection().runs.at(-1)?.status).toBe("starting");

      yield* harness.start;
      expect(harness.projection().runs.at(-1)).toMatchObject({ status: "failed", startedAt: null });
      expect(harness.projection().attempts[0]).toMatchObject({ status: "failed", startedAt: null });
      expect(harness.projection().nodes[0]).toMatchObject({ status: "failed", startedAt: null });
      expect(harness.projection().turnItems.at(-1)).toMatchObject({
        type: "error",
        failure: { message: failure.message },
      });
      expect(delivery).toHaveBeenCalledExactlyOnceWith(harness.messageId, false);
      expect(harness.open).not.toHaveBeenCalled();
      expect(harness.createWorktree).not.toHaveBeenCalled();
      expect(harness.startRootRun).not.toHaveBeenCalled();
    }),
);

effectIt.effect.each([
  { retry: false, text: "Replacement instruction", expected: "other" },
  { retry: true, text: "Original request", expected: "assignment" },
] as const)("marks the actual delegated prompt on retry=$retry", ({ retry, text, expected }) =>
  Effect.gen(function* () {
    const source = { commandId: CommandId.make("command:mcp:parent:delegate-task:retry") };
    const parentThreadId = ThreadId.make("parent-thread");
    const threadId = IdAllocator.derive.delegatedTaskThread(source);
    const taskId = IdAllocator.derive.delegatedTaskNode(source);
    const originalMessageId = IdAllocator.derive.delegatedTaskMessage(source);
    const originalRunId = RunId.make("stopped-run");
    const harness = makeLocalCommandHarness({
      threadId,
      text: retry ? "" : "Replacement instruction",
      manualContinuation: retry,
      steeringRestart: !retry,
      sideChat: { contextRun: "delivered", unsentResume: retry },
    });
    const projection = harness.projection();
    harness.setProjection({
      ...projection,
      thread: {
        ...projection.thread,
        lineage: { parentThreadId, relationshipToParent: "subagent", rootThreadId: parentThreadId },
        forkedFrom: { type: "node", nodeId: taskId },
      },
      runs: projection.runs.map((run) =>
        run.id === originalRunId
          ? { ...run, userMessageId: originalMessageId, delegatedTaskId: taskId }
          : retry
            ? run
            : { ...run, ordinal: 1, delegatedTaskId: taskId },
      ),
      messages: projection.messages.map((message) =>
        message.id === harness.messageId && retry
          ? message
          : {
              ...message,
              ...(retry ? { id: originalMessageId, runId: originalRunId } : {}),
              createdBy: "agent",
              creationSource: "mcp",
              senderThreadId: parentThreadId,
            },
      ),
    });
    yield* harness.start;
    const turn = harness.startTurn.mock.calls[0]?.[0];
    expect(turn?.message.text).toContain(text);
    expect(turn?.appOwnedTaskPrompt).toBe(expected);
  }),
);

effectIt.effect.each(["before preparation", "before native prompt"] as const)(
  "cancels an undelivered Pause after Resume $stage",
  (stage) =>
    Effect.gen(function* () {
      const resuming = yield* Ref.make(stage === "before preparation");
      const harness = makeLocalCommandHarness({
        text: "pause to go offline",
        nativeStart: "accepted",
        beforeBaseline: Ref.set(resuming, true),
      });
      const target = {
        threadId: harness.threadId,
        projectId: harness.projection().thread.projectId,
        title: "Example",
        pause: "pending" as const,
        resume: "pending" as const,
        pauseAttempt: 0,
        resumeAttempt: 0,
        pauseAccepted: true,
        resumeAccepted: false,
        error: null,
      };
      const receipts = yield* Ref.make<ReadonlyArray<boolean | "cancelled">>([]);
      const store = Layer.mock(PauseStore.EnvironmentPauseStore)({
        get: Ref.get(resuming).pipe(
          Effect.map((value) => ({
            id: "fixture",
            createdAt: "2026-09-04T12:00:00.000Z",
            phase: value ? ("resuming" as const) : ("pausing" as const),
            targets: [target],
          })),
        ),
        recordDelivery: (_id, delivery) => Ref.update(receipts, (rows) => [...rows, delivery]),
      });
      yield* Effect.gen(function* () {
        const service = yield* ProviderTurnStart.ProviderTurnStartServiceV2;
        yield* service.start({ threadId: harness.threadId, runId: harness.runId });
      }).pipe(Effect.provide(harness.layer.pipe(Layer.provide(store))));
      expect(harness.nativePrompts).toEqual([]);
      expect(harness.projection().runs.at(-1)?.status).toBe("cancelled");
      expect(yield* Ref.get(receipts)).toEqual(["cancelled"]);
    }),
);

effectIt.effect(
  "preserves a delivered Pause when Resume arrives before the provider ownership recheck",
  () =>
    Effect.gen(function* () {
      const resuming = yield* Ref.make(false);
      const receipts = yield* Ref.make<ReadonlyArray<boolean | "cancelled">>([]);
      const harness = makeLocalCommandHarness({
        text: "pause to go offline",
        nativeStart: "accepted",
        mockRunExecution: true,
      });
      const store = Layer.mock(PauseStore.EnvironmentPauseStore)({
        get: Ref.get(resuming).pipe(
          Effect.map((value) => ({
            id: "fixture",
            createdAt: "2026-09-04T12:00:00.000Z",
            phase: value ? ("resuming" as const) : ("pausing" as const),
            targets: [
              {
                threadId: harness.threadId,
                projectId: harness.projection().thread.projectId,
                title: "Example",
                pause: "pending" as const,
                resume: "pending" as const,
                pauseAttempt: 0,
                resumeAttempt: 0,
                pauseAccepted: true,
                resumeAccepted: false,
                error: null,
              },
            ],
          })),
        ),
        recordDelivery: (_id, delivery) => Ref.update(receipts, (rows) => [...rows, delivery]),
      });
      harness.startRootRun.mockImplementation((runInput) =>
        Effect.gen(function* () {
          expect(yield* runInput.shouldStartProviderTurn!().pipe(Effect.orDie)).toBe(true);
          yield* runInput.session.startTurn(runInput as never).pipe(Effect.orDie);
          yield* Ref.set(resuming, true);
          // RunExecution rechecks ownership after ingesting the first native turn event.
          expect(yield* runInput.shouldStartProviderTurn!().pipe(Effect.orDie)).toBe(true);
        }),
      );
      yield* Effect.gen(function* () {
        const service = yield* ProviderTurnStart.ProviderTurnStartServiceV2;
        yield* service.start({
          threadId: harness.threadId,
          runId: harness.runId,
          onMessageDelivery: (_id, delivery) => Ref.update(receipts, (rows) => [...rows, delivery]),
        });
      }).pipe(Effect.provide(harness.layer.pipe(Layer.provide(store))));
      expect(harness.nativePrompts).toEqual(["pause to go offline"]);
      expect(harness.projection().runs.at(-1)?.status).toBe("running");
      expect(yield* Ref.get(receipts)).toEqual([true]);
    }),
);

effectIt.effect.each(["cleanup-first", "startup-first"])(
  "coordinates provider startup with %s",
  (order) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-start-" });
      const worktreePath = path.join(workspaceRoot, "project", "worktree");
      yield* fileSystem.makeDirectory(path.join(worktreePath, ".git"), { recursive: true });
      yield* registerWorkspaceLeaseRoot(worktreePath);
      const release = yield* Deferred.make<void>();
      const openEntered = yield* Deferred.make<void>();
      const cleanupStarted = yield* Deferred.make<void>();
      const harness = makeLocalCommandHarness({
        text: "Continue",
        worktreePath,
        worktreesDir: workspaceRoot,
        fileSystem,
        failReadsAfterRunning: true,
      });
      harness.createWorktree.mockImplementation(() =>
        fileSystem
          .makeDirectory(path.join(worktreePath, ".git"), { recursive: true })
          .pipe(Effect.as({} as never), Effect.orDie),
      );
      const open = harness.open.getMockImplementation()!;
      harness.open.mockImplementation((input) =>
        Effect.gen(function* () {
          expect(yield* fileSystem.exists(worktreePath).pipe(Effect.orDie)).toBe(true);
          yield* Deferred.succeed(openEntered, undefined);
          if (order === "startup-first") yield* Deferred.await(release);
          return yield* open(input);
        }),
      );
      let cleanupEntered = false;
      const cleanupEffect = withWorkspaceLease(
        worktreePath,
        Effect.gen(function* () {
          cleanupEntered = true;
          yield* Deferred.succeed(cleanupStarted, undefined);
          if (order === "cleanup-first") yield* Deferred.await(release);
          else {
            expect(harness.projection().providerSessions).toHaveLength(1);
            expect(harness.projection().runs.at(-1)?.status).toBe("running");
          }
          yield* fileSystem.remove(worktreePath, { recursive: true, force: true });
        }),
      );
      const cleanup =
        order === "cleanup-first"
          ? yield* cleanupEffect.pipe(Effect.forkChild({ startImmediately: true }))
          : undefined;
      if (order === "cleanup-first") yield* Deferred.await(cleanupStarted);
      const startup = yield* harness.start.pipe(Effect.forkChild({ startImmediately: true }));
      if (order === "cleanup-first") expect(harness.open).not.toHaveBeenCalled();
      if (order === "startup-first") yield* Deferred.await(openEntered);
      const laterCleanup =
        order === "startup-first"
          ? yield* cleanupEffect.pipe(Effect.forkChild({ startImmediately: true }))
          : undefined;
      if (order === "startup-first") expect(cleanupEntered).toBe(false);
      yield* Deferred.succeed(release, undefined);
      if (cleanup !== undefined) yield* Fiber.join(cleanup);
      yield* Fiber.join(startup);
      if (laterCleanup !== undefined) yield* Fiber.join(laterCleanup);
      if (order === "cleanup-first") {
        expect(harness.createWorktree).toHaveBeenCalledWith(
          { cwd: "/tmp/native-account-project", refName: "feature/restore", path: worktreePath },
          expect.anything(),
        );
      }
      expect(harness.resolveRuntimePolicy).toHaveBeenCalledWith(
        expect.objectContaining({
          thread: expect.objectContaining({ worktreePath }),
        }),
      );
      expect(harness.open).toHaveBeenCalledWith(
        expect.objectContaining({
          runtimePolicy: expect.objectContaining({ cwd: worktreePath }),
        }),
      );
      expect(harness.startRootRun).toHaveBeenCalledWith(
        expect.objectContaining({
          appThread: expect.objectContaining({ worktreePath }),
          runtimePolicy: expect.objectContaining({ cwd: worktreePath }),
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

effectIt.effect("opens an active worktree session while Git is publishing", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const workspaceRoot = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-start-" });
    const worktreePath = path.join(workspaceRoot, "project", "worktree");
    yield* fileSystem.makeDirectory(path.join(worktreePath, ".git"), { recursive: true });
    yield* registerWorkspaceLeaseRoot(worktreePath);
    const publishing = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const publication = yield* withGitActionLease(worktreePath, () =>
      Deferred.succeed(publishing, undefined).pipe(Effect.andThen(Deferred.await(release))),
    ).pipe(Effect.forkScoped);
    yield* Deferred.await(publishing);

    const harness = makeLocalCommandHarness({
      text: "Continue",
      worktreePath,
      worktreesDir: workspaceRoot,
      fileSystem,
      failReadsAfterRunning: true,
    });
    yield* harness.start;
    expect(harness.open).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceLease: { requestedPath: worktreePath, acquiredPath: worktreePath },
      }),
    );
    expect(harness.createWorktree).not.toHaveBeenCalled();
    expect(harness.projection().runs.at(-1)?.status).toBe("running");

    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(publication);
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

effectIt.effect.each([
  {
    nativeStart: "accepted",
    failFinalization: false,
    expected: [true],
    prompts: 1,
    status: "running",
    fails: false,
  },
  {
    nativeStart: "ack-lost",
    failFinalization: false,
    expected: [],
    prompts: 1,
    status: "failed",
    fails: false,
  },
  {
    nativeStart: "ack-lost",
    failFinalization: true,
    expected: [],
    prompts: 1,
    status: "running",
    fails: true,
  },
  {
    nativeStart: "ack-lost",
    failFinalization: true,
    retryThenContextFailure: true,
    expected: [],
    prompts: 1,
    status: "running",
    fails: true,
  },
  {
    nativeStart: "accepted",
    initialRunStatus: "running",
    failFinalization: false,
    expected: [],
    prompts: 0,
    status: "running",
    fails: false,
  },
  ...(["load", "running-write", "preparation", "last-check", "handoff"] as const).map(
    (skipStartAt) => ({
      nativeStart: "accepted" as const,
      skipStartAt,
      failFinalization: false,
      expected: [false],
      prompts: 0,
      status: "interrupted",
      fails: false,
    }),
  ),
  {
    nativeStart: "ack-lost",
    direction: "resume",
    failFinalization: true,
    expected: [],
    prompts: 1,
    status: "running",
    fails: true,
  },
  {
    nativeStart: "handoff-failure",
    failFinalization: false,
    expected: [false],
    prompts: 0,
    status: "failed",
    fails: false,
  },
  {
    nativeStart: "handoff-failure",
    failFinalization: true,
    expected: [false],
    prompts: 0,
    status: "running",
    fails: true,
  },
  {
    nativeStart: "accepted",
    failFinalization: false,
    writeFailure: new Error("Pre-native write failed"),
    expected: [false],
    prompts: 0,
    status: "starting",
    fails: true,
  },
] as const)(
  "records safe Pause receipts through the worker for $nativeStart (finalization failure: $failFinalization)",
  (scenario) =>
    Effect.gen(function* () {
      const direction = "direction" in scenario ? scenario.direction : "pause";
      const harness = makeLocalCommandHarness({
        text: direction === "pause" ? "pause to go offline" : "resume",
        ...scenario,
      });
      const receipts = yield* Ref.make<ReadonlyArray<boolean | "cancelled">>([]);
      const session: PauseStore.StoredSession = {
        id: "fixture",
        createdAt: "2026-09-04T12:00:00.000Z",
        phase: direction === "pause" ? "pausing" : "resuming",
        targets: [
          {
            threadId: harness.threadId,
            projectId: harness.projection().thread.projectId,
            title: "Example thread",
            pause: direction === "pause" ? "pending" : "sent",
            resume: "pending",
            pauseAccepted: true,
            resumeAccepted: direction === "resume",
            pauseAttempt: 0,
            resumeAttempt: 0,
            error: null,
          },
        ],
      };
      const executorLayer = EffectWorker.layerExecutor.pipe(
        Layer.provide(
          Layer.mergeAll(
            harness.layer,
            Layer.mock(RunFinalizationService.RunFinalizationService)({}),
            Layer.mock(ResourceCleanupService.ResourceCleanupService)({}),
            Layer.mock(CheckpointRollbackService.CheckpointRollbackServiceV2)({}),
            Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({}),
            Layer.mock(ProviderTurnControlService.ProviderTurnControlServiceV2)({}),
            Layer.mock(RuntimeRequestService.RuntimeRequestServiceV2)({}),
            Layer.mock(ThreadTitleRegenerationService.ThreadTitleRegenerationService)({}),
            Layer.mock(IncomingMessageSummaryService.IncomingMessageSummaryService)({}),
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadRecords: () => Effect.succeed(harness.projection()),
            }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({ getRun: harness.getRun }),
            Layer.mock(ProjectionMaintenance.ProjectionMaintenanceV2)({}),
            Layer.mock(EffectOutbox.EffectOutboxV2)({
              enqueue: () => Effect.void,
              notifyAvailable: () => Effect.void,
            }),
            ServerSettings.layerTest(),
            Layer.mock(PauseStore.EnvironmentPauseStore)({
              get: Effect.succeed(session),
              recordDelivery: (id, delivered) =>
                Effect.gen(function* () {
                  expect(id).toBe(harness.messageId);
                  yield* Ref.update(receipts, (values) => [...values, delivered]);
                }),
            }),
          ),
        ),
      );
      const timestamp = session.createdAt;
      const effect: EffectOutbox.OrchestrationEffectV2 = {
        id: "effect-pause-start",
        commandId: CommandId.make("command-pause-start"),
        threadId: harness.threadId,
        request: { type: "provider-turn.start", runId: harness.runId },
        status: "running",
        attemptCount: 1,
        availableAt: timestamp,
        leaseOwner: "test-worker",
        createdAt: timestamp,
        updatedAt: timestamp,
        completedAt: null,
        lastError: null,
      };
      const result = yield* Effect.gen(function* () {
        const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
        if ("retryThenContextFailure" in scenario) {
          const first = yield* executor.execute(effect, { willRetry: true }).pipe(Effect.exit);
          expect(first._tag).toBe("Failure");
          expect(yield* Ref.get(receipts)).toEqual([]);
          expect(harness.nativePrompts).toHaveLength(1);
          return yield* executor
            .execute({ ...effect, attemptCount: 2 }, { willRetry: false })
            .pipe(Effect.exit);
        }
        return yield* executor.execute(effect).pipe(Effect.exit);
      }).pipe(Effect.provide(executorLayer));
      expect(result._tag).toBe(scenario.fails ? "Failure" : "Success");
      expect(yield* Ref.get(receipts)).toEqual(scenario.expected);
      expect(harness.nativePrompts).toHaveLength(scenario.prompts);
      expect(harness.projection().runs.at(-1)?.status).toBe(scenario.status);
    }),
);
effectIt.effect("refuses disposed remote ownership at the final provider-start check", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Continue",
      previousTurn: { runStatus: "completed", turnStatus: "completed" },
    });
    const initial = harness.projection();
    const selector = {
      parentEnvironmentId: EnvironmentId.make("source-environment"),
      parentThreadId: ThreadId.make("foreign-parent"),
      sourceTaskId: NodeId.make("foreign-task"),
      delegationId: "remote-start",
    };
    harness.setProjection({
      ...initial,
      thread: {
        ...initial.thread,
        linkOrigin: { sessionId: "peer-a", label: "Peer", access: "full-access" },
        remoteDelegations: [{ ...selector, linkSessionId: "peer-a", stage: "active" }],
      },
      runs: initial.runs.map((run) => ({ ...run, remoteDelegation: selector })),
    });
    yield* harness.start;
    const controls = harness.startRootRun.mock.calls[0]?.[0];
    expect(controls).toBeDefined();
    if (controls === undefined) return;
    expect(yield* controls.shouldStartProviderTurn!()).toBe(true);
    const running = harness.projection();
    harness.setProjection({
      ...running,
      thread: {
        ...running.thread,
        remoteDelegations: [{ ...selector, linkSessionId: "peer-a", stage: "disposed" }],
      },
    });
    expect(yield* controls.shouldStartProviderTurn!()).toBe(false);
    expect(harness.projection().runs.at(-1)?.status).toBe("running");
  }),
);
