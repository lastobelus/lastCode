import { ProjectToolkit } from "../mcp/toolkits/project/tools.ts";
import * as ThreadMetadataMcpService from "../mcp/ThreadMetadataMcpService.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import { OrchestratorToolkit } from "../mcp/toolkits/orchestrator/tools.ts";
import * as OrchestratorHandlers from "../mcp/toolkits/orchestrator/handlers.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  EventId,
  GitCommandError,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2Run,
  type OrchestratorMcpThreadReadInput,
  type RemoteDelegationAssociation,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  type Project,
  type RepositoryIdentity,
  RunId,
  type ServerProvider,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as HandoffTestkit from "./handoff/ThreadHandoff.testkit.ts";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Tracer from "effect/Tracer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { McpSchema, McpServer } from "effect/ai";

import * as ActionResume from "../actionResume/ActionResume.ts";
import * as ThreadReadBroker from "../mcp/ThreadReadBroker.ts";
import * as ServerConfig from "../config.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import { layerUnusedForkPreparation } from "../mcp/toolkits/thread/LastCodeForkWorkspace.testkit.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import { makeLastCodeThreadPromotion } from "../orchestration-v2/LastCodeThreadPromotion.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadRecovery from "../orchestration-v2/ThreadRecoveryService.ts";
import * as ThreadRecoveryRepair from "../orchestration-v2/ThreadRecoveryRepairService.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as PeerForwarding from "./PeerForwarding.ts";
import * as PeerLinks from "./PeerLinks.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "./PeerLinks.testkit.ts";
import * as RemoteDelegation from "./RemoteDelegation.ts";
import * as PeerLinkRequests from "./PeerLinkRequests.ts";
import * as ThreadImportService from "../orchestration-v2/ThreadImportService.ts";

// The laptop's agent delegates a task to the box through a link. The box is
// its real /mcp behind real OAuth, with one thread the test finishes; the
// laptop is its real orchestrator and toolkits. The parent here wakes as it
// would for a local child.

const laptop = descriptorOf("environment-laptop", "Laptop");
const box = descriptorOf("environment-box", "Box");
const boxProject = ProjectId.make("project:box");
const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };
const parentCommit = "a".repeat(40);

type LaunchedWith = Pick<
  ThreadLaunch.ThreadLaunchInput,
  "modelSelection" | "runtimeMode" | "interactionMode"
>;

/** The thread the box launches for the task, which the test finishes. */
interface TimelineEntry {
  readonly id: TurnItemId;
  readonly runId: RunId;
  readonly text: string;
  readonly type: "assistant_message" | "error";
}

interface BoxThread {
  readonly timeline: Ref.Ref<ReadonlyArray<TimelineEntry> | null>;
  readonly pageSize: Ref.Ref<number>;
  readonly holdRefill: Ref.Ref<boolean>;
  readonly beforeTail: Ref.Ref<Effect.Effect<void>>;
  readonly preparedWorktreeBase: Ref.Ref<string | undefined>;
  readonly preparingWorktreeRun: Ref.Ref<RunId | undefined>;
  readonly launched: Ref.Ref<ThreadId | null>;
  /** The link session that launched it, as the box stamps it. */
  readonly linkOrigin: Ref.Ref<{ readonly sessionId: string; readonly label: string } | null>;
  /** The parent the launch names, so the thread there can link back to it. */
  readonly delegatedFrom: Ref.Ref<ThreadLaunch.ThreadLaunchInput["delegatedFrom"] | null>;
  readonly promoteWhenSettled: Ref.Ref<boolean>;
  readonly promoted: Ref.Ref<OrchestrationV2AppThread | null>;
  /** The model and modes it was launched with. */
  readonly launchedWith: Ref.Ref<LaunchedWith | null>;
  /** The first message the thread there was launched with. */
  readonly message: Ref.Ref<string | null>;
  readonly status: SubscriptionRef.SubscriptionRef<OrchestrationV2Run["status"]>;
  readonly reply: Ref.Ref<string | null>;
  readonly error: Ref.Ref<string | null>;
  readonly laterError: Ref.Ref<string | null>;
  /** A later run's reply, after the task's own, as a follow-up message would leave. */
  readonly laterReply: Ref.Ref<string | null>;
  /** The reply of a run queued there behind the later one; once set, the thread settles on it. */
  readonly queuedReply: Ref.Ref<string | null>;
  /** A run there restarted, which its continuation finished with this reply. */
  readonly restart: Ref.Ref<{ readonly of: RunId; readonly reply: string } | null>;
  /** The model the provider there reported running the task's run. */
  readonly executedModel: Ref.Ref<string | null>;
  /** The run each wait asked for, in order. */
  readonly waitedFor: Ref.Ref<ReadonlyArray<RunId | undefined>>;
  /** The thread's run ends with a task of its own still running, whose result wakes it again. */
  readonly nested: Ref.Ref<boolean>;
  /** Completed once a wait there blocks on that task. */
  readonly nestedWaiting: Deferred.Deferred<void>;
  /** That task settled and the run it woke answered, with `laterReply`. */
  readonly nestedSettled: Deferred.Deferred<void>;
  readonly question: Ref.Ref<string | null>;
  readonly emitProviderOutput: Ref.Ref<boolean>;
  readonly outputBurst: Deferred.Deferred<void>;
  readonly interactionReads: Ref.Ref<number>;
  readonly outputReadCounts: Ref.Ref<ReadonlyArray<number>>;
  readonly approval: Ref.Ref<boolean>;
  /** Waiting there fails with this, as a thread deleted there does. */
  readonly gone: Ref.Ref<boolean>;
  readonly interrupted: Ref.Ref<number>;
  /** What each interrupt or stop there did, once per command id. */
  readonly stops: Ref.Ref<ReadonlyArray<"interrupt" | "thread.stop" | "delegated-tasks">>;
  /** The launch starts no run, as one recorded before its run was kept. */
  readonly runless: Ref.Ref<boolean>;
  /** Completed on the first interrupt there. */
  readonly interruptedOnce: Deferred.Deferred<void>;
  readonly finished: Deferred.Deferred<void>;
  /** Ends the later run a message sent there started, for a wait pinned to it. */
  readonly laterFinished: Deferred.Deferred<void>;
  /** While set, reading the thread there waits: completed once a read starts, released by `releaseRead`. */
  readonly holdRead: Ref.Ref<boolean>;
  readonly readStarted: Deferred.Deferred<void>;
  readonly releaseRead: Deferred.Deferred<void>;
  readonly holdFirstStop: Ref.Ref<boolean>;
  readonly stopStarted: Deferred.Deferred<void>;
  readonly releaseStop: Deferred.Deferred<void>;
  /** Messages sent to the thread there after its launch, each starting a later run. */
  readonly sent: Ref.Ref<ReadonlyArray<string>>;
  /** Runs as the launch there is answered, before the laptop hears back. */
  readonly afterLaunch: Ref.Ref<Effect.Effect<void>>;
  /** Once set, the box's thread calls go to this real orchestration. */
  readonly real: Ref.Ref<ThreadManagement.ThreadManagementService["Service"] | null>;
  readonly afterActivate: Ref.Ref<Effect.Effect<void>>;
  readonly activationFailure: Ref.Ref<boolean>;
  readonly preparedWaitStarted: Deferred.Deferred<void>;
  readonly activationPrompts: Ref.Ref<ReadonlyArray<string>>;
}

const makeBoxThread = Effect.gen(function* () {
  return {
    timeline: yield* Ref.make<ReadonlyArray<TimelineEntry> | null>(null),
    pageSize: yield* Ref.make(1),
    holdRefill: yield* Ref.make(false),
    beforeTail: yield* Ref.make<Effect.Effect<void>>(Effect.void),
    preparedWorktreeBase: yield* Ref.make<string | undefined>(undefined),
    preparingWorktreeRun: yield* Ref.make<RunId | undefined>(undefined),
    launched: yield* Ref.make<ThreadId | null>(null),
    linkOrigin: yield* Ref.make<{ readonly sessionId: string; readonly label: string } | null>(
      null,
    ),
    delegatedFrom: yield* Ref.make<ThreadLaunch.ThreadLaunchInput["delegatedFrom"] | null>(null),
    promoteWhenSettled: yield* Ref.make(false),
    promoted: yield* Ref.make<OrchestrationV2AppThread | null>(null),
    launchedWith: yield* Ref.make<LaunchedWith | null>(null),
    message: yield* Ref.make<string | null>(null),
    status: yield* SubscriptionRef.make<OrchestrationV2Run["status"]>("running"),
    reply: yield* Ref.make<string | null>("Working…"),
    error: yield* Ref.make<string | null>(null),
    laterError: yield* Ref.make<string | null>(null),
    laterReply: yield* Ref.make<string | null>(null),
    queuedReply: yield* Ref.make<string | null>(null),
    restart: yield* Ref.make<{ readonly of: RunId; readonly reply: string } | null>(null),
    executedModel: yield* Ref.make<string | null>(null),
    waitedFor: yield* Ref.make<ReadonlyArray<RunId | undefined>>([]),
    nested: yield* Ref.make(false),
    nestedWaiting: yield* Deferred.make<void>(),
    nestedSettled: yield* Deferred.make<void>(),
    question: yield* Ref.make<string | null>(null),
    emitProviderOutput: yield* Ref.make(false),
    outputBurst: yield* Deferred.make<void>(),
    interactionReads: yield* Ref.make(0),
    outputReadCounts: yield* Ref.make<ReadonlyArray<number>>([]),
    approval: yield* Ref.make(false),
    gone: yield* Ref.make(false),
    interrupted: yield* Ref.make(0),
    stops: yield* Ref.make<ReadonlyArray<"interrupt" | "thread.stop" | "delegated-tasks">>([]),
    runless: yield* Ref.make(false),
    interruptedOnce: yield* Deferred.make<void>(),
    finished: yield* Deferred.make<void>(),
    laterFinished: yield* Deferred.make<void>(),
    holdRead: yield* Ref.make(false),
    readStarted: yield* Deferred.make<void>(),
    releaseRead: yield* Deferred.make<void>(),
    holdFirstStop: yield* Ref.make(false),
    stopStarted: yield* Deferred.make<void>(),
    releaseStop: yield* Deferred.make<void>(),
    sent: yield* Ref.make<ReadonlyArray<string>>([]),
    afterLaunch: yield* Ref.make<Effect.Effect<void>>(Effect.void),
    real: yield* Ref.make<ThreadManagement.ThreadManagementService["Service"] | null>(null),
    afterActivate: yield* Ref.make<Effect.Effect<void>>(Effect.void),
    activationFailure: yield* Ref.make(false),
    preparedWaitStarted: yield* Deferred.make<void>(),
    activationPrompts: yield* Ref.make<ReadonlyArray<string>>([]),
  } satisfies BoxThread;
});

/** The box's projects: more than a page, with this repository's last. */
const boxProjects: ReadonlyArray<Project> = [
  ...Array.from({ length: 120 }, (_, index) => ({
    id: ProjectId.make(`project:box-other-${index}`),
    title: `other ${index}`,
    workspaceRoot: `/srv/other-${index}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    deletedAt: null,
  })),
  {
    id: boxProject,
    title: "app",
    workspaceRoot: "/srv/app",
    repositoryIdentity: {
      canonicalKey: "github.com/acme/app",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "git@github.com:acme/app.git",
      },
    },
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    deletedAt: null,
  },
];

const serveBox = (thread: BoxThread, owned = true, worktrees = true) =>
  servePeer(box, boxToolkitLayer(thread, owned, worktrees));

const boxRunId = RunId.make("run:box");
const boxLaterRunId = RunId.make("run:box-later");
const boxQueuedRunId = RunId.make("run:box-queued");
const continuationOf = (runId: RunId) => RunId.make(`${runId}:restarted`);

const boxToolkitLayer = (thread: BoxThread, owned: boolean, worktrees: boolean) => {
  const associations = new Map<string, RemoteDelegationAssociation>();
  const activations = new Map<string, OrchestrationV2Run>();
  let legacyRunStarted = false;
  const runId = boxRunId;
  const interrupts = new Set<string>();
  const shellOf = (threadId: ThreadId) =>
    Effect.gen(function* () {
      if ((yield* Ref.get(thread.launched)) !== threadId || (yield* Ref.get(thread.gone)))
        return null;
      const linkOrigin = yield* Ref.get(thread.linkOrigin);
      const modes = yield* Ref.get(thread.launchedWith);
      const delegatedFrom = yield* Ref.get(thread.delegatedFrom);
      const promoted = yield* Ref.get(thread.promoted);
      const shell = liveThreadShell(threadId, {
        runtimeMode: modes?.runtimeMode ?? "full-access",
        interactionMode: modes?.interactionMode ?? "default",
      });
      return {
        ...shell,
        projectId: boxProject,
        remoteDelegations: [...associations.values()],
        ...(delegatedFrom == null ? {} : { delegatedFrom }),
        ...promoted,
        ...(linkOrigin === null ? {} : { linkOrigin }),
      };
    });
  const runOf = (status: OrchestrationV2Run["status"]) =>
    ({
      id: runId,
      threadId: ThreadId.make("thread:box"),
      ordinal: 1,
      status,
      modelSelection,
      activeAttemptId: "attempt:box",
      requestedAt: DateTime.makeUnsafe(0),
      startedAt: DateTime.makeUnsafe(0),
      completedAt: null,
    }) as unknown as OrchestrationV2Run;
  const projectionOf = (threadId: ThreadId) =>
    Effect.gen(function* () {
      const shell = yield* shellOf(threadId);
      const status = yield* SubscriptionRef.get(thread.status);
      const model = yield* Ref.get(thread.executedModel);
      const runless = yield* Ref.get(thread.runless);
      const sent = yield* Ref.get(thread.sent);
      const laterEnded = yield* Deferred.isDone(thread.laterFinished);
      return shell === null
        ? (null as never)
        : {
            ...idleThreadProjection(shell),
            runs: [
              ...(activations.size > 0
                ? [...activations.values()].map((run) => ({ ...run, status }))
                : runless || !legacyRunStarted
                  ? []
                  : [runOf(status)]),
              ...(!runless && legacyRunStarted && sent.length > 0
                ? [
                    {
                      ...runOf(laterEnded ? "completed" : "running"),
                      id: boxLaterRunId,
                      ordinal: 2,
                    },
                  ]
                : []),
            ],
            providerTurns: (model === null
              ? []
              : [{ runAttemptId: "attempt:box", ordinal: 1, model }]) as never,
            nodes: [{ id: NodeId.make("node:box-approval"), runId: boxRunId }] as never,
            runtimeRequests:
              (yield* Ref.get(thread.question)) !== null
                ? ([
                    {
                      id: yield* Ref.get(thread.question),
                      nodeId: "node:box-approval",
                      kind: "user_input",
                      status: "pending",
                      responseCapability: { type: "live", providerSessionId: "session:box" },
                      createdAt: DateTime.makeUnsafe(0),
                    },
                  ] as never)
                : (yield* Ref.get(thread.approval))
                  ? ([
                      {
                        id: "request:box-approval",
                        nodeId: "node:box-approval",
                        kind: "command",
                        status: "pending",
                        responseCapability: { type: "live", providerSessionId: "session:box" },
                        createdAt: DateTime.makeUnsafe(0),
                      },
                    ] as never)
                  : [],
            subagents: [],
          };
    });
  // One record per command id, as its receipt replays a repeat.
  const recordStop = (commandId: string, kind: "interrupt" | "thread.stop" | "delegated-tasks") =>
    Effect.gen(function* () {
      if (interrupts.has(`${kind}:${commandId}`)) return;
      interrupts.add(`${kind}:${commandId}`);
      yield* Ref.update(thread.stops, (seen) => [...seen, kind]);
      if (kind !== "delegated-tasks") {
        yield* Ref.update(thread.interrupted, (count) => count + 1);
        yield* Deferred.succeed(thread.interruptedOnce, undefined);
      }
    });
  type Threads = ThreadManagement.ThreadManagementService["Service"];
  // Once `thread.real` is set, each call goes to that orchestration instead of the fakes below.
  const there = <A, E, B, F>(
    fake: Effect.Effect<A, E>,
    real: (threads: Threads) => Effect.Effect<B, F>,
  ) =>
    Ref.get(thread.real).pipe(
      Effect.flatMap((threads): Effect.Effect<A | B, E | F> =>
        threads === null ? fake : real(threads),
      ),
    );
  const mocked = {
    getThreadEventSequence: () =>
      Ref.update(thread.waitedFor, (seen) => [...seen, boxRunId]).pipe(Effect.as(0)),
    streamStoredEventsFrom: () =>
      SubscriptionRef.changes(thread.status).pipe(
        Stream.tap(() =>
          [...associations.values()].some((entry) => entry.stage === "prepared")
            ? Deferred.succeed(thread.preparedWaitStarted, undefined)
            : Effect.void,
        ),
        Stream.mapEffect((status) =>
          Effect.gen(function* () {
            if (["completed", "failed", "cancelled", "interrupted"].includes(status)) {
              yield* Deferred.await(thread.finished);
              if (yield* Ref.get(thread.nested)) {
                yield* Deferred.succeed(thread.nestedWaiting, undefined);
                yield* Deferred.await(thread.nestedSettled);
              }
            }
            return {
              event: {
                type: "run.updated",
                threadId: yield* Ref.get(thread.launched),
                payload: runOf(status),
              },
            } as never;
          }),
        ),
        Stream.flatMap((event) =>
          Stream.unwrap(
            Effect.gen(function* () {
              if (!(yield* Ref.get(thread.emitProviderOutput))) return Stream.succeed(event);
              const before = yield* Ref.get(thread.interactionReads);
              return Stream.concat(
                Stream.fromIterable(
                  Array.from(
                    { length: 8 },
                    () => ({ event: { type: "turn-item.updated" } }) as never,
                  ),
                ),
                Stream.fromEffect(
                  Ref.get(thread.interactionReads).pipe(
                    Effect.flatMap((count) =>
                      Ref.update(thread.outputReadCounts, (seen) => [...seen, count - before]),
                    ),
                    Effect.tap(() => Deferred.succeed(thread.outputBurst, undefined)),
                    Effect.as(event),
                  ),
                ),
              );
            }),
          ),
        ),
      ),
    getThreadShell: shellOf,
    getProjectThreadRecords: (input) => projectionOf(input.threadId),
    getThreadRecords: (threadId, includes) =>
      (includes.some((field) => field === "runtimeRequests")
        ? Ref.update(thread.interactionReads, (count) => count + 1)
        : Effect.void
      ).pipe(Effect.andThen(projectionOf(threadId))),
    getRunCount: (threadId) =>
      projectionOf(threadId).pipe(Effect.map((projection) => projection.runs.length)),
    waitForThread: (input) =>
      Effect.gen(function* () {
        yield* Ref.update(thread.waitedFor, (seen) => [...seen, input.runId]);
        // A thread with no run has nothing to wait for.
        if (yield* Ref.get(thread.runless)) {
          return { threadId: input.threadId, run: null, timedOut: false };
        }
        if (yield* Ref.get(thread.gone)) {
          return yield* new ThreadManagement.ThreadManagementThreadNotFoundError({
            projectId: boxProject,
            threadId: input.threadId,
          });
        }
        // The queued run's own task stays open while the follow-up ahead of it settles.
        if (input.runId === boxQueuedRunId) return yield* Effect.never;
        if (input.runId === boxLaterRunId) {
          const laterDone = yield* Deferred.await(thread.laterFinished).pipe(
            Effect.timeoutOption(input.timeoutMs),
          );
          // Settled, the thread's answer is the run queued behind it, once there is one.
          const queued =
            Option.isSome(laterDone) &&
            input.untilDelegatedWorkSettled === true &&
            (yield* Ref.get(thread.queuedReply)) !== null;
          // A restarted run is reported as its continuation, as the box follows the chain.
          const restarted = (yield* Ref.get(thread.restart))?.of;
          const latest = (runId: RunId) => (runId === restarted ? continuationOf(runId) : runId);
          return {
            threadId: input.threadId,
            run: {
              id: latest(boxLaterRunId),
              status: Option.isSome(laterDone) ? "completed" : "running",
            } as OrchestrationV2Run,
            timedOut: Option.isNone(laterDone),
            ...(queued
              ? {
                  resultRun: {
                    id: latest(boxQueuedRunId),
                    status: "completed",
                  } as OrchestrationV2Run,
                }
              : {}),
          };
        }
        const done = yield* Deferred.await(thread.finished).pipe(
          Effect.timeoutOption(input.timeoutMs),
        );
        // Only a waiter that asks waits past the run for the thread's own task.
        if (
          Option.isSome(done) &&
          input.untilDelegatedWorkSettled === true &&
          (yield* Ref.get(thread.nested))
        ) {
          yield* Deferred.succeed(thread.nestedWaiting, undefined);
          const settled = yield* Deferred.await(thread.nestedSettled).pipe(
            Effect.timeoutOption(input.timeoutMs),
          );
          return {
            threadId: input.threadId,
            run: {
              id: runId,
              status: yield* SubscriptionRef.get(thread.status),
            } as OrchestrationV2Run,
            timedOut: Option.isNone(settled),
            ...(Option.isSome(settled)
              ? { resultRun: { id: boxLaterRunId, status: "completed" } as OrchestrationV2Run }
              : {}),
          };
        }
        // Unpinned, a wait reports the latest run: a later one once there is one.
        const later = input.runId === undefined && (yield* Ref.get(thread.laterReply)) !== null;
        return {
          threadId: input.threadId,
          run: {
            id: later ? boxLaterRunId : runId,
            status: later ? "completed" : yield* SubscriptionRef.get(thread.status),
          } as OrchestrationV2Run,
          timedOut: Option.isNone(done),
        };
      }),
    getTimelinePage: (threadId, options) =>
      Effect.gen(function* () {
        if (options.afterPosition === 299 && options.itemId === undefined) {
          yield* Ref.getAndSet(thread.beforeTail, Effect.void).pipe(Effect.flatten);
        }
        if (
          (yield* Ref.get(thread.holdRead)) ||
          (options.itemId !== undefined && (yield* Ref.get(thread.holdRefill)))
        ) {
          yield* Deferred.succeed(thread.readStarted, undefined);
          yield* Deferred.await(thread.releaseRead);
        }
        const reply = yield* Ref.get(thread.reply);
        const later = yield* Ref.get(thread.laterReply);
        const queued = yield* Ref.get(thread.queuedReply);
        const error = yield* Ref.get(thread.error);
        const laterError = yield* Ref.get(thread.laterError);
        const restart = yield* Ref.get(thread.restart);
        // One item per page, with errors available only in the activity view.
        const replies = (
          (yield* Ref.get(thread.timeline)) ?? [
            ...(reply === null
              ? []
              : [
                  {
                    id: TurnItemId.make("item:reply"),
                    runId,
                    text: reply,
                    type: "assistant_message",
                  },
                ]),
            ...(error === null
              ? []
              : [{ id: TurnItemId.make("item:error"), runId, text: error, type: "error" }]),
            ...(later === null
              ? []
              : [
                  {
                    id: TurnItemId.make("item:later-reply"),
                    runId: boxLaterRunId,
                    text: later,
                    type: "assistant_message",
                  },
                ]),
            ...(laterError === null
              ? []
              : [
                  {
                    id: TurnItemId.make("item:later-error"),
                    runId: boxLaterRunId,
                    text: laterError,
                    type: "error",
                  },
                ]),
            ...(queued === null
              ? []
              : [
                  {
                    id: TurnItemId.make("item:queued-reply"),
                    runId: boxQueuedRunId,
                    text: queued,
                    type: "assistant_message",
                  },
                ]),
            ...(restart === null
              ? []
              : [
                  {
                    id: TurnItemId.make("item:restarted-reply"),
                    runId: continuationOf(restart.of),
                    text: restart.reply,
                    type: "assistant_message",
                  },
                ]),
          ]
        )
          // Position 0 is the task's prompt, which the follower reads past.
          .map((entry, index) => ({ ...entry, position: index + 1 }));
        const visible =
          options.itemId === undefined
            ? replies.filter(
                (entry) => options.view === "activity" || entry.type === "assistant_message",
              )
            : replies.filter((entry) => entry.id === options.itemId);
        const matching = visible
          .filter((entry) => entry.position > (options.afterPosition ?? -1))
          .slice(0, yield* Ref.get(thread.pageSize));
        return {
          items: matching.map(({ id, runId: itemRunId, text, position, type }) => ({
            position,
            visibility: "local" as const,
            sourceThreadId: threadId,
            sourceItemId: id,
            item: {
              id,
              threadId,
              runId: itemRunId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "completed" as const,
              title: null,
              startedAt: DateTime.makeUnsafe(0),
              completedAt: DateTime.makeUnsafe(0),
              updatedAt: DateTime.makeUnsafe(0),
              ...(type === "error"
                ? { type, failure: { message: text } }
                : {
                    type: "assistant_message" as const,
                    messageId: MessageId.make(`message:${id}`),
                    text,
                    streaming: false,
                  }),
            } as never,
          })),
          totalItems: replies.length + 1,
          hasMore:
            options.itemId === undefined &&
            matching.length > 0 &&
            visible.some((entry) => entry.position > matching.at(-1)!.position),
          hasEarlier: false,
        };
      }),
    interruptThread: (input) =>
      recordStop(input.commandId, "interrupt").pipe(
        Effect.as({ type: "interrupt_requested", run: runOf("running") } as never),
      ),
    dispatch: (command): ReturnType<Threads["dispatch"]> =>
      command.type === "remote_delegation.prepare"
        ? Effect.sync(() => {
            if (!associations.has(command.association.delegationId))
              associations.set(command.association.delegationId, command.association);
            return { sequence: 0, storedEvents: [] } as never;
          })
        : command.type === "remote_delegation.activate"
          ? Effect.gen(function* () {
              const entry = associations.get(command.delegation.delegationId)!;
              if (yield* Ref.getAndSet(thread.activationFailure, false)) {
                return yield* new Orchestrator.OrchestratorDispatchError({
                  commandId: command.commandId,
                  commandType: command.type,
                  cause: "Temporary activation failure.",
                });
              }
              if (!activations.has(command.commandId) && entry.stage !== "prepared") {
                return yield* new Orchestrator.OrchestratorDispatchError({
                  commandId: command.commandId,
                  commandType: command.type,
                  cause: "Remote delegation cannot be activated.",
                });
              }
              if (!activations.has(command.commandId)) {
                associations.set(entry.delegationId, { ...entry, stage: "active" });
                activations.set(command.commandId, {
                  ...runOf("running"),
                  id: activations.size === 0 ? boxRunId : boxLaterRunId,
                  userMessageId: command.messageId,
                  remoteDelegation: command.delegation,
                  ...(entry.worktreeBaseCommit === undefined
                    ? {}
                    : {
                        workspacePreparation: {
                          type: "worktree" as const,
                          baseRef: entry.worktreeBaseCommit,
                          startFromOrigin: false,
                        },
                      }),
                });
                yield* Ref.update(thread.activationPrompts, (seen) => [...seen, command.text]);
                if (activations.size === 1) yield* Ref.set(thread.message, command.text);
                else yield* Ref.update(thread.sent, (seen) => [...seen, command.text]);
              }
              yield* Effect.flatten(Ref.get(thread.afterActivate));
              return { sequence: 0, storedEvents: [] } as never;
            })
          : command.type === "remote_delegation.settle"
            ? Effect.gen(function* () {
                if (yield* Ref.get(thread.gone))
                  return yield* new Orchestrator.OrchestratorProjectionError({
                    threadId: command.threadId,
                  });
                const entry = associations.get(command.delegation.delegationId)!;
                const status = yield* SubscriptionRef.get(thread.status);
                const nested = yield* Ref.get(thread.nested);
                if (
                  entry.stage === "active" &&
                  ["completed", "failed", "cancelled", "interrupted"].includes(status) &&
                  (!nested || (yield* Deferred.isDone(thread.nestedSettled)))
                ) {
                  associations.set(entry.delegationId, {
                    ...entry,
                    stage: "settled",
                    finalRun: {
                      runId: nested
                        ? boxLaterRunId
                        : [...activations.values()].find(
                            (run) => run.remoteDelegation?.delegationId === entry.delegationId,
                          )!.id,
                      status: status as "completed" | "failed" | "cancelled" | "interrupted",
                    },
                  });
                  if (yield* Ref.get(thread.promoteWhenSettled)) {
                    const promotion = makeLastCodeThreadPromotion(
                      {
                        getThread: (id) =>
                          Effect.map(projectionOf(id), (projection) => projection.thread),
                        getThreadShell: shellOf,
                        getThreadRecords: (id) => projectionOf(id),
                      },
                      Effect.succeed(box.environmentId),
                    );
                    const event = yield* promotion
                      .plan(command.threadId, "promote")
                      .pipe(Effect.orDie);
                    yield* Ref.set(thread.promoted, event.payload);
                  }
                }
                return { sequence: 0, storedEvents: [] } as never;
              })
            : command.type === "remote_delegation.dispose"
              ? Effect.gen(function* () {
                  yield* recordStop(command.commandId, "thread.stop");
                  yield* recordStop(command.commandId, "delegated-tasks");
                  if (yield* Ref.getAndSet(thread.holdFirstStop, false)) {
                    yield* Deferred.succeed(thread.stopStarted, undefined);
                    yield* Deferred.await(thread.releaseStop);
                  }
                  const entry = associations.get(command.delegation.delegationId)!;
                  associations.set(entry.delegationId, { ...entry, stage: "disposed" });
                  return { sequence: 0, storedEvents: [] } as never;
                })
              : command.type === "thread.stop"
                ? recordStop(command.commandId, "thread.stop").pipe(
                    Effect.tap(() =>
                      Effect.sync(() => {
                        for (const [id, association] of associations)
                          associations.set(id, { ...association, stage: "disposed" });
                      }),
                    ),
                    Effect.tap(() =>
                      Effect.gen(function* () {
                        if (!(yield* Ref.getAndSet(thread.holdFirstStop, false))) return;
                        yield* Deferred.succeed(thread.stopStarted, undefined);
                        yield* Deferred.await(thread.releaseStop);
                      }),
                    ),
                    Effect.as({ sequence: 0, storedEvents: [] } as never),
                  )
                : Effect.die(`The box does not expect ${command.type}`),
    stopDelegatedTasks: (input) => recordStop(input.commandId, "delegated-tasks"),
    sendToThread: (input) =>
      Ref.update(thread.sent, (seen) => [...seen, input.text]).pipe(
        Effect.as(
          (input.mode === "queue"
            ? { run: { id: boxQueuedRunId, status: "queued" }, delivery: "queued" }
            : { run: { id: boxLaterRunId, status: "running" }, delivery: "started" }) as never,
        ),
      ),
  } satisfies Partial<Threads>;
  const layerBoxThreads = Layer.mock(ThreadManagement.ThreadManagementService)({
    getThreadEventSequence: (threadId) =>
      there(mocked.getThreadEventSequence(), (real) => real.getThreadEventSequence(threadId)),
    streamStoredEventsFrom: (options) =>
      Stream.unwrap(
        Ref.get(thread.real).pipe(
          Effect.map((real) =>
            real === null ? mocked.streamStoredEventsFrom() : real.streamStoredEventsFrom(options),
          ),
        ),
      ),
    getThreadShell: (threadId) =>
      there(mocked.getThreadShell(threadId), (real) => real.getThreadShell(threadId)),
    getProjectThreadRecords: ((...args: Parameters<Threads["getProjectThreadRecords"]>) =>
      there(mocked.getProjectThreadRecords(args[0]), (real) =>
        real.getProjectThreadRecords(...args),
      )) as never,
    getThreadRecords: ((...args: Parameters<Threads["getThreadRecords"]>) =>
      there(mocked.getThreadRecords(args[0], args[1]), (real) =>
        real.getThreadRecords(...args),
      )) as never,
    getRunCount: (threadId) =>
      there(mocked.getRunCount(threadId), (real) => real.getRunCount(threadId)),
    waitForThread: (input) =>
      there(mocked.waitForThread(input), (real) => real.waitForThread(input)),
    getTimelinePage: (threadId, options) =>
      there(mocked.getTimelinePage(threadId, options), (real) =>
        real.getTimelinePage(threadId, options),
      ),
    getMessagesById: (threadId, ids) =>
      there(Effect.succeed(new Map()), (real) => real.getMessagesById(threadId, ids)),
    interruptThread: (input) =>
      there(mocked.interruptThread(input), (real) => real.interruptThread(input)),
    dispatch: (command) =>
      there(mocked.dispatch(command), (real) =>
        recordStop(command.commandId, "thread.stop").pipe(
          Effect.when(Effect.succeed(command.type === "thread.stop")),
          Effect.andThen(real.dispatch(command)),
        ),
      ),
    stopDelegatedTasks: (input) =>
      there(mocked.stopDelegatedTasks(input), (real) =>
        recordStop(input.commandId, "delegated-tasks").pipe(
          Effect.andThen(real.stopDelegatedTasks(input)),
        ),
      ),
    sendToThread: (input) => there(mocked.sendToThread(input), (real) => real.sendToThread(input)),
  });
  const layerBoxLaunches = Layer.mock(ThreadLaunch.ThreadLaunchService)({
    prepareRun: ({ runId }) => Ref.set(thread.preparingWorktreeRun, runId),
    launch: (input) =>
      Effect.sync(() => {
        if (input.initialMessage?.messageId !== undefined) legacyRunStarted = true;
        if (
          input.remoteDelegation !== undefined &&
          !associations.has(input.remoteDelegation.delegationId)
        )
          associations.set(input.remoteDelegation.delegationId, input.remoteDelegation);
      }).pipe(
        Effect.andThen(
          Ref.set(thread.preparedWorktreeBase, input.remoteDelegation?.worktreeBaseCommit),
        ),
        Effect.andThen(Ref.get(thread.runless)),
        Effect.flatMap((runless) =>
          Ref.set(thread.launched, input.threadId!).pipe(
            Effect.andThen(Ref.set(thread.linkOrigin, input.linkOrigin ?? null)),
            Effect.andThen(Ref.set(thread.delegatedFrom, input.delegatedFrom ?? null)),
            Effect.andThen(Ref.set(thread.message, input.initialMessage?.text ?? null)),
            Effect.andThen(
              Ref.set(thread.launchedWith, {
                modelSelection: input.modelSelection,
                runtimeMode: input.runtimeMode,
                interactionMode: input.interactionMode,
              }),
            ),
            Effect.andThen(Effect.flatten(Ref.get(thread.afterLaunch))),
            Effect.as({
              threadId: input.threadId,
              projection: {
                thread: {
                  id: input.threadId,
                  projectId: input.projectId,
                  title: input.title,
                  modelSelection: input.modelSelection,
                  remoteDelegations: [...associations.values()],
                },
                runs:
                  input.initialMessage?.messageId && !runless
                    ? [
                        {
                          id: runId,
                          status: "running",
                          userMessageId: input.initialMessage.messageId,
                        },
                      ]
                    : [],
              },
              resumed: false,
            } as unknown as ThreadLaunch.ThreadLaunchResult),
          ),
        ),
      ),
  });
  return Layer.mergeAll(
    McpHttpServer.toolkitRegistration(OrchestratorToolkit, OrchestratorHandlers.layer).pipe(
      Layer.provide(ThreadMetadataMcpService.layer),
      Layer.provide(
        Layer.effect(
          OrchestratorMcpService.OrchestratorMcpService,
          Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            return {
              ...service,
              capabilities: (...args) =>
                service.capabilities(...args).pipe(
                  Effect.map((result) => {
                    const {
                      appOwnedActionContinuationVersion: _actionVersion,
                      remoteOwnedContinuationVersion: _remoteVersion,
                      remoteWorktreeIsolationVersion: _worktreeVersion,
                      ...features
                    } = result.features;
                    return {
                      ...result,
                      features: {
                        ...features,
                        ...(worktrees ? { remoteWorktreeIsolationVersion: 1 as const } : {}),
                        ...(owned
                          ? {
                              remoteOwnedContinuationVersion: 1 as const,
                              appOwnedActionContinuationVersion: 1 as const,
                            }
                          : {}),
                      },
                    };
                  }),
                ),
            };
          }),
        ).pipe(Layer.provide(OrchestratorMcpService.layer)),
      ),
    ),
    McpHttpServer.layerThreadToolkit,
    McpHttpServer.layerProjectRegistration,
  ).pipe(
    Layer.provide(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
    Layer.provide(
      Layer.mock(ActionResume.ActionResume)({ readLatestSummary: () => Effect.succeed(null) }),
    ),
    Layer.provide(
      Layer.mock(ThreadReadBroker.ThreadReadBroker)({
        forSession: () => ({ authorize: () => Effect.undefined }),
        inherit: () => Effect.succeed({ authorize: () => Effect.undefined }),
      }),
    ),
    Layer.provide(NodeCrypto.layer),
    Layer.provide(layerBoxThreads),
    Layer.provide(layerBoxLaunches),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ThreadRecovery.ThreadRecoveryService)({}),
        Layer.mock(ThreadRecoveryRepair.ThreadRecoveryRepairService)({}),
        Layer.mock(ThreadImportService.ThreadImportService)({}),
        HandoffTestkit.layerUnused,
        layerUnusedForkPreparation,
      ),
    ),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(PeerForwarding.PeerForwarding)({}),
        Layer.mock(PeerLinkRequests.PeerLinkRequests)({}),
        Layer.mock(PeerLinks.PeerLinks)({}),
      ),
    ),
    Layer.provide(
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/p",
        isScratchProject: () => Effect.succeed(false),
      }),
    ),
    Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
    Layer.provide(Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({})),
    Layer.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-remote-delegation-box-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
    Layer.provide(
      Layer.mock(ProviderRegistry.ProviderRegistry)({
        getProviders: Effect.succeed([boxClaude]),
      }),
    ),
    Layer.provide(
      Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
        list: () => Effect.succeed([boxClaude.instanceId]),
      }),
    ),
    Layer.provide(
      Layer.merge(
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        Layer.mock(ThreadSearch.ThreadSearch)({}),
      ),
    ),
    Layer.provide(
      Layer.mock(ProjectService.ProjectService)({
        getById: (id) =>
          Effect.succeed(Option.fromNullishOr(boxProjects.find((project) => project.id === id))),
        // More than a page, so finding the project with this repository pages.
        listPage: ({ cursor, limit }) =>
          Effect.succeed({
            projects: boxProjects.slice(cursor, cursor + limit),
            nextCursor: cursor + limit < boxProjects.length ? cursor + limit : null,
          }),
      }),
    ),
    Layer.provide(Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({})),
    Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(NodeServices.layer),
  );
};

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "remote-delegation", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "remote-delegation", version: "1" },
  },
  getClient: Effect.die("unused"),
});

/** The box's only provider: a Claude instance, under its own id. */
const boxClaude: ServerProvider = {
  instanceId: ProviderInstanceId.make("claude-box"),
  driver: ProviderDriverKind.make("claudeAgent"),
  enabled: true,
  installed: true,
  version: "test",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-09-13T00:00:00.000Z",
  models: [
    { slug: "claude-sonnet-4-6", name: "Claude Sonnet", isCustom: false, capabilities: null },
  ],
  slashCommands: [],
  skills: [],
};

const adapter = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

/**
 * The laptop: a real orchestrator (in-memory SQLite) whose parent thread has
 * a live run, the real orchestrator toolkit, and RemoteDelegation. Built in
 * its own scope so a test can tear it down and build it again on the same
 * database, as a restart does.
 */
const makeLaptop = (
  database: Context.Context<SqlClient.SqlClient>,
  offers: SubscriptionRef.SubscriptionRef<
    ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
  >,
  /** The laptop's links from before a restart, which keep their sessions there. */
  kept?: Context.Context<Layer.Success<ReturnType<typeof layerLinkingEnvironment>>>,
  /** Runs as each follow attempt here starts, on its follower's fiber. */
  beforeFollow: Effect.Effect<void, Orchestrator.OrchestratorV2Error> = Effect.void,
  waitForActivation = true,
) =>
  Effect.gen(function* () {
    const linking = kept ?? (yield* layerLinkingEnvironment(laptop).pipe(Layer.build));
    const layerDatabase = Layer.succeedContext(database);
    const layerOrchestrator = Layer.mergeAll(
      layerDatabase,
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer), Layer.provide(layerDatabase)),
      ProviderReplayHarness.layerWithRegistry(
        { name: "remote-delegation-laptop" },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        { databaseLayer: layerDatabase, runEffectWorker: false },
      ),
    ).pipe(
      Layer.provide(
        Layer.succeed(ProviderContinuationRequests.ProviderContinuationRequests, {
          offer: (request) => SubscriptionRef.update(offers, (seen) => [...seen, request]),
          take: Effect.never,
        }),
      ),
    );
    const layerThreads = ThreadManagement.layer.pipe(
      Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
      Layer.provideMerge(Layer.merge(layerOrchestrator, ServerSettings.layerTest())),
    );
    const layerHere = McpHttpServer.layerOrchestratorToolkit.pipe(
      Layer.provide(
        Layer.mock(ActionResume.ActionResume)({ readLatestSummary: () => Effect.succeed(null) }),
      ),
      Layer.provide(
        Layer.mock(ThreadReadBroker.ThreadReadBroker)({
          forSession: () => ({ authorize: () => Effect.undefined }),
          inherit: () => Effect.succeed({ authorize: () => Effect.undefined }),
        }),
      ),
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provideMerge(
        RemoteDelegation.layer.pipe(
          Layer.provide(
            Layer.effect(
              ThreadManagement.ThreadManagementService,
              Effect.gen(function* () {
                const threads = yield* ThreadManagement.ThreadManagementService;
                return {
                  ...threads,
                  getThreadEventSequence: (threadId: ThreadId) =>
                    beforeFollow.pipe(Effect.andThen(threads.getThreadEventSequence(threadId))),
                };
              }),
            ),
          ),
          Layer.provideMerge(PeerForwarding.layer),
          Layer.provide(
            Layer.mock(ProjectService.ProjectService)({
              // A cold enrichment cache: the project itself reports no identity yet.
              getById: () =>
                Effect.succeedSome({
                  workspaceRoot: "/home/me/app",
                  repositoryIdentity: null,
                } as never),
            }),
          ),
          Layer.provide(
            Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
              resolve: (cwd) =>
                Effect.succeed(
                  cwd === "/home/me/app"
                    ? ({ canonicalKey: "github.com/acme/app" } as RepositoryIdentity)
                    : null,
                ),
            }),
          ),
        ),
      ),
      Layer.provide(Layer.succeedContext(linking)),
      Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
      Layer.provide(
        Layer.merge(
          Layer.mock(ThreadImportService.ThreadImportService)({}),
          HandoffTestkit.layerUnused,
        ),
      ),
      Layer.provide(NodeCrypto.layer),
      Layer.provideMerge(layerThreads),
      Layer.provide(
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
      ),
      Layer.provide(Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({})),
      Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
      Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
      Layer.provide(Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({})),
      Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
      Layer.provide(Layer.mock(ThreadLaunch.ThreadLaunchService)({})),
      Layer.provide(
        Layer.mock(GitVcsDriver.GitVcsDriver)({
          resolveCommit: () => Effect.succeed({ commitSha: parentCommit }),
          resolvePrimaryRemoteName: (cwd) =>
            Effect.fail(
              new GitCommandError({
                operation: "git remote",
                command: "git remote",
                cwd,
                detail: "No Git remote is configured.",
              }),
            ),
        }),
      ),
      Layer.fresh,
    );
    const here = yield* Layer.build(layerHere);
    const server = Context.get(here, McpServer.McpServer);
    return {
      links: Context.get(linking, PeerLinks.PeerLinks),
      settings: Context.get(linking, ServerSettings.ServerSettingsService),
      orchestrator: Context.get(here, Orchestrator.OrchestratorV2),
      remote: Context.get(here, RemoteDelegation.RemoteDelegation),
      forwarding: Context.get(here, PeerForwarding.PeerForwarding),
      threads: Context.get(here, ThreadManagement.ThreadManagementService),
      projections: Context.get(here, ProjectionStore.ProjectionStoreV2),
      sink: Context.get(here, EventSink.EventSinkV2),
      call: (name: string, args: Record<string, unknown>, scope = parentScope) =>
        Effect.gen(function* () {
          const threads = Context.get(here, ThreadManagement.ThreadManagementService);
          const sequence =
            scope.thread === undefined
              ? 0
              : yield* threads.getThreadEventSequence(scope.thread.threadId);
          const result = yield* server.callTool({ name, arguments: args });
          if (name !== "delegate_task" || result.isError || result.structuredContent === undefined)
            return result;
          const taskId = (result.structuredContent as { taskId: NodeId }).taskId;
          const records = yield* threads.getThreadRecords(scope.thread!.threadId, ["subagents"]);
          if (
            !records.subagents.some(
              (task) =>
                task.id === taskId &&
                (task.remoteLaunch?.stage === "active" ||
                  (!waitForActivation && task.remoteLaunch?.stage === "prepared") ||
                  task.result !== null),
            )
          ) {
            yield* threads
              .streamStoredEventsFrom({
                threadId: scope.thread!.threadId,
                afterSequence: sequence,
                eventType: "subagent.updated",
              })
              .pipe(
                Stream.filter(
                  (stored) =>
                    stored.event.type === "subagent.updated" &&
                    stored.event.payload.id === taskId &&
                    (stored.event.payload.remoteLaunch?.stage === "active" ||
                      (!waitForActivation &&
                        stored.event.payload.remoteLaunch?.stage === "prepared") ||
                      stored.event.payload.result !== null),
                ),
                Stream.runHead,
              );
          }
          return yield* server.callTool({ name: "task_status", arguments: { taskId } });
        }).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          Effect.provideService(McpSchema.McpServerClient, mcpClient),
        ),
    };
  });

/** The box's own real orchestration (its own in-memory SQLite), with no provider process. */
const makeBoxState = Effect.gen(function* () {
  const boxAdapter = {
    ...adapter,
    openSession: (input) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        return {
          instanceId,
          driver,
          providerSessionId: input.providerSessionId,
          providerSession: {
            id: input.providerSessionId,
            driver,
            providerInstanceId: instanceId,
            status: "ready",
            cwd: input.runtimePolicy.cwd ?? process.cwd(),
            model: modelSelection.model,
            capabilities: CodexProviderCapabilitiesV2,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.never,
          ensureThread: () => Effect.die("unused"),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          startTurn: () => Effect.void,
          steerTurn: () => Effect.void,
          interruptTurn: () => Effect.void,
          respondToRuntimeRequest: () => Effect.void,
          readThreadSnapshot: () => Effect.die("unused"),
          rollbackThread: () => Effect.die("unused"),
          forkThread: () => Effect.die("unused"),
        };
      }),
  } satisfies ProviderAdapter.ProviderAdapterV2["Service"];
  const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
  const layerDatabase = Layer.succeedContext(database);
  const layerOrchestrator = Layer.mergeAll(
    layerDatabase,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer), Layer.provide(layerDatabase)),
    ProviderReplayHarness.layerWithRegistry(
      { name: "remote-delegation-box" },
      ProviderAdapterRegistry.layerFromAdapters([boxAdapter]),
      { databaseLayer: layerDatabase, runEffectWorker: false },
    ),
  ).pipe(
    Layer.provide(
      Layer.succeed(ProviderContinuationRequests.ProviderContinuationRequests, {
        offer: () => Effect.void,
        take: Effect.never,
      }),
    ),
  );
  const state = yield* ThreadManagement.layer.pipe(
    Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
    Layer.provideMerge(Layer.merge(layerOrchestrator, ServerSettings.layerTest())),
    Layer.fresh,
    Layer.build,
  );
  return {
    threads: Context.get(state, ThreadManagement.ThreadManagementService),
    orchestrator: Context.get(state, Orchestrator.OrchestratorV2),
    sink: Context.get(state, EventSink.EventSinkV2),
    sessions: Context.get(state, ProviderSessionManager.ProviderSessionManagerV2),
  };
});

const parentThreadId = ThreadId.make("thread:laptop-parent");
const parentRunId = RunId.make("run:laptop-parent");
const parentRootNode = NodeId.make("node:laptop-parent:root");
const parentScope: McpInvocationContext.McpInvocationScope = {
  environmentId: laptop.environmentId,
  requestNamespace: "provider-session:laptop-parent",
  thread: {
    threadId: parentThreadId,
    providerSessionId: "provider-session:laptop-parent",
    providerInstanceId: instanceId,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

/** The laptop's parent thread, mid-turn when its agent delegates. */
const seedParent = (
  laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>,
  parentModelSelection: ModelSelection = modelSelection,
) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const providerThreadId = ProviderThreadId.make("provider-thread:laptop-parent");
    yield* laptopEnv.orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make("command:create:laptop-parent"),
      threadId: parentThreadId,
      projectId: ProjectId.make("project:laptop"),
      title: "Laptop parent",
      modelSelection: parentModelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });
    yield* laptopEnv.sink.write({
      commandId: CommandId.make("command:seed:laptop-parent"),
      events: [
        {
          id: EventId.make("event:seed-provider-thread:laptop-parent"),
          type: "provider-thread.updated",
          threadId: parentThreadId,
          driver,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: providerThreadId,
            driver,
            providerInstanceId: instanceId,
            providerSessionId: null,
            appThreadId: parentThreadId,
            ownerNodeId: parentRootNode,
            nativeThreadRef: { driver, nativeId: "native:laptop-parent", strength: "strong" },
            nativeConversationHeadRef: null,
            status: "active",
            firstRunOrdinal: 1,
            lastRunOrdinal: 1,
            handoffIds: [],
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
          },
        },
        {
          id: EventId.make("event:seed-node:laptop-parent"),
          type: "node.updated",
          threadId: parentThreadId,
          runId: parentRunId,
          nodeId: parentRootNode,
          driver,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: parentRootNode,
            threadId: parentThreadId,
            runId: parentRunId,
            parentNodeId: null,
            rootNodeId: parentRootNode,
            kind: "root_turn",
            status: "running",
            countsForRun: true,
            providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: now,
            completedAt: null,
          },
        },
        {
          id: EventId.make("event:seed-run:laptop-parent"),
          type: "run.updated",
          threadId: parentThreadId,
          runId: parentRunId,
          nodeId: parentRootNode,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: parentRunId,
            threadId: parentThreadId,
            ordinal: 1,
            providerInstanceId: instanceId,
            modelSelection: parentModelSelection,
            providerThreadId,
            userMessageId: MessageId.make("message:seed-user:laptop-parent"),
            rootNodeId: parentRootNode,
            activeAttemptId: null,
            status: "running",
            requestedAt: now,
            startedAt: now,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
      ],
    });
  });

const delegateToBox = (laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>) =>
  laptopEnv
    .call("delegate_task", {
      task: "Run the full suite on the box.",
      target: {
        environmentId: box.environmentId,
        providerInstanceId: instanceId,
        model: "gpt-5.4",
      },
      mode: "async",
      clientRequestId: "suite-on-box",
    })
    .pipe(
      Effect.map((result) => {
        expect(result.isError, JSON.stringify(result.content)).toBe(false);
        return result.structuredContent as {
          taskId: NodeId;
          status: string;
          childThreadId: null;
          remoteChild: { environmentId: string; threadId: ThreadId; label: string };
          link?: string;
        };
      }),
    );

/** A pre-protocol record stays on its original follower path. */
const legacyDelegateToBox = (
  a: Effect.Success<ReturnType<typeof makeLaptop>>,
  startFollower = true,
  completionWake?: "always" | "settled_only",
) =>
  Effect.gen(function* () {
    const launched = yield* a.forwarding.call(
      parentScope,
      ProjectToolkit.tools.t3_thread_launch,
      box.environmentId,
      {
        projectId: boxProject,
        title: "Legacy task",
        modelSelection,
        message: "Legacy work",
        clientRequestId: "legacy",
      },
    );
    const result = yield* a.threads.dispatch({
      type: "delegated_task.remote.request",
      commandId: CommandId.make("legacy-delegate"),
      parentThreadId,
      parentRunId,
      parentNodeId: parentRootNode,
      task: "Legacy work",
      driver: ProviderDriverKind.make("remote"),
      modelSelection,
      remoteChild: { environmentId: box.environmentId, threadId: launched.threadId, label: "Box" },
      ...(completionWake === undefined ? {} : { completionWake }),
    });
    const event = result.storedEvents.find((stored) => stored.event.type === "subagent.updated")!;
    if (event.event.type !== "subagent.updated") return yield* Effect.die("Missing task");
    if (startFollower) yield* a.remote.start();
    return {
      taskId: event.event.payload.id,
      remoteChild: { environmentId: box.environmentId, threadId: launched.threadId, label: "Box" },
    };
  });

/** Waits until the task here has the result its thread there ended with. */
const taskResult = (laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>, taskId: NodeId) =>
  laptopEnv.orchestrator
    .streamStoredEventsFrom({
      threadId: parentThreadId,
      afterSequence: 0,
      eventType: "subagent.updated",
    })
    .pipe(
      Stream.filter(
        (stored) =>
          stored.event.type === "subagent.updated" &&
          stored.event.payload.id === taskId &&
          stored.event.payload.result !== null,
      ),
      Stream.runHead,
      Effect.map((stored) =>
        Option.isSome(stored) && stored.value.event.type === "subagent.updated"
          ? stored.value.event.payload
          : undefined,
      ),
    );

const captureThreadReads = (nativeFetch: typeof globalThis.fetch) => {
  const reads: Array<OrchestratorMcpThreadReadInput> = [];
  const fetch: typeof globalThis.fetch = (input, init) => {
    const body = init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : null;
    if (body?.startsWith("{")) {
      const rpc: {
        method?: string;
        params?: { name?: string; arguments?: OrchestratorMcpThreadReadInput };
      } = JSON.parse(body);
      if (
        rpc.method === "tools/call" &&
        rpc.params?.name === "t3_thread_read" &&
        rpc.params.arguments !== undefined
      ) {
        reads.push(rpc.params.arguments);
      }
    }
    return nativeFetch(input, init);
  };
  return { reads, fetch };
};

it.effect("does not rebind a captured remote delegation to a newer parent run", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const projection = yield* a.orchestrator.getThreadProjection(parentThreadId);
      const run = projection.runs.find((candidate) => candidate.id === parentRunId)!;
      const root = projection.nodes.find((candidate) => candidate.id === parentRootNode)!;
      const nextRunId = RunId.make("run:laptop-parent-next");
      const nextRootNode = NodeId.make("node:laptop-parent-next:root");
      const now = yield* DateTime.now;
      const delegate = a.remote.delegate;
      // MCP has validated A; replace it with B before the remote service reads the parent.
      using _delegate = vi.spyOn(a.remote, "delegate").mockImplementation((...args) =>
        a.sink
          .write({
            commandId: CommandId.make("command:replace-remote-delegation-parent"),
            events: [
              {
                id: EventId.make("event:remote-delegation-parent-completed"),
                type: "run.updated",
                threadId: parentThreadId,
                runId: parentRunId,
                nodeId: parentRootNode,
                providerInstanceId: instanceId,
                occurredAt: now,
                payload: { ...run, status: "completed", completedAt: now },
              },
              {
                id: EventId.make("event:remote-delegation-next-root"),
                type: "node.updated",
                threadId: parentThreadId,
                runId: nextRunId,
                nodeId: nextRootNode,
                providerInstanceId: instanceId,
                occurredAt: now,
                payload: {
                  ...root,
                  id: nextRootNode,
                  runId: nextRunId,
                  rootNodeId: nextRootNode,
                },
              },
              {
                id: EventId.make("event:remote-delegation-next-run"),
                type: "run.updated",
                threadId: parentThreadId,
                runId: nextRunId,
                nodeId: nextRootNode,
                providerInstanceId: instanceId,
                occurredAt: now,
                payload: {
                  ...run,
                  id: nextRunId,
                  ordinal: run.ordinal + 1,
                  userMessageId: MessageId.make("message:laptop-parent-next"),
                  rootNodeId: nextRootNode,
                },
              },
            ],
          })
          .pipe(Effect.orDie, Effect.andThen(delegate(...args))),
      );

      const result = yield* a.call("delegate_task", {
        task: "Work captured under the original run.",
        target: { environmentId: box.environmentId, projectId: boxProject },
        clientRequestId: "captured-parent-run",
      });
      const records = yield* a.threads.getThreadRecords(parentThreadId, ["runs", "subagents"]);
      expect(records.runs.find((candidate) => candidate.id === parentRunId)?.status).toBe(
        "completed",
      );
      expect(records.runs.find((candidate) => candidate.id === nextRunId)?.status).toBe("running");
      expect({
        isError: result.isError,
        taskRuns: records.subagents.map((task) => task.runId),
        launched: yield* Ref.get(thread.launched),
      }).toEqual({ isError: true, taskRuns: [], launched: null });
      expect(JSON.stringify(result.content)).toContain("parent_not_active");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task delegated to the box wakes the laptop's parent when it ends there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const delegated = yield* delegateToBox(a);
      expect(delegated).toMatchObject({
        status: "running",
        childThreadId: null,
        remoteChild: { environmentId: box.environmentId, label: "Box" },
      });
      // The box launched it in the project with the same repository.
      expect(yield* Ref.get(thread.launched)).toBe(delegated.remoteChild.threadId);
      // Its link opens the thread there, so the parent can mention it like any other.
      expect(delegated.link).toBe(
        `[Laptop parent](t3-thread://v2/${encodeURIComponent(box.environmentId)}/${encodeURIComponent(delegated.remoteChild.threadId)})`,
      );
      // ...naming the parent here, so the thread there links back to it.
      expect(yield* Ref.get(thread.delegatedFrom)).toEqual({
        environmentId: laptop.environmentId,
        threadId: parentThreadId,
        title: "Laptop parent",
      });
      // A retry with the same key launches nothing new and records nothing new.
      const retried = yield* delegateToBox(a);
      expect(retried.taskId).toBe(delegated.taskId);
      expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(1);

      // Its provider there has not started the turn yet.
      yield* SubscriptionRef.set(thread.status, "starting");
      const starting = yield* a.call("task_status", { taskId: delegated.taskId });
      expect(starting.structuredContent).toMatchObject({
        status: "starting",
        workState: "working",
      });
      yield* SubscriptionRef.set(thread.status, "running");

      const historyReads: Array<string> = [];
      const historyTracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (endTime, exit) => {
            end(endTime, exit);
            const query = span.attributes.get("db.query.text");
            if (
              typeof query === "string" &&
              /\bSELECT\s+payload_json\s+FROM orchestration_v2_projection_(?:runs|context_transfers)\b/i.test(
                query,
              )
            ) {
              historyReads.push(query);
            }
          };
          return span;
        },
      });
      const running = yield* a
        .call("task_status", { taskId: delegated.taskId })
        .pipe(Effect.withTracer(historyTracer));
      expect(running.structuredContent).toMatchObject({
        taskId: delegated.taskId,
        childThreadId: null,
        remoteChild: delegated.remoteChild,
        status: "running",
        workState: "working",
        summary: null,
        hasPendingQuestion: false,
        pendingApproval: null,
      });
      // A running task there needs its local row, not the parent's run or transfer history.
      expect(historyReads).toEqual([]);

      yield* Ref.set(thread.reply, "All 412 tests pass on the box.");
      yield* SubscriptionRef.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      const task = yield* taskResult(a, delegated.taskId);
      expect(task).toMatchObject({ status: "completed", result: "All 412 tests pass on the box." });
      // The parent's live run claims the result, as for a child here.
      const parentRun = (yield* a.orchestrator.getThreadProjection(parentThreadId)).runs.find(
        (run) => run.id === parentRunId,
      );
      expect(parentRun?.delegatedCompletion?.delivery?.taskIds).toEqual([delegated.taskId]);
      // The wake is offered after the result commits, so the result can be seen first.
      const offered = yield* SubscriptionRef.changes(offers).pipe(
        Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
        Stream.runHead,
      );
      expect(Option.isSome(offered)).toBe(true);

      const messageReads: Array<string> = [];
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (endTime, exit) => {
            end(endTime, exit);
            const query = span.attributes.get("db.query.text");
            if (
              typeof query === "string" &&
              /SELECT[\s\S]*FROM orchestration_v2_projection_messages/i.test(query)
            ) {
              messageReads.push(query);
            }
          };
          return span;
        },
      });
      const status = yield* a
        .call("task_status", { taskId: delegated.taskId })
        .pipe(Effect.withTracer(tracer));
      expect(status.structuredContent).toMatchObject({
        status: "completed",
        summary: "All 412 tests pass on the box.",
      });
      // Delivery validation still reads messages; choosing the observer does not need another read.
      expect(messageReads).toHaveLength(2);
      expect(messageReads.filter((query) => !/\bmessage_id\s+IN\b/i.test(query))).toHaveLength(1);
      const acknowledged = yield* a.projections.getThreadRecords(parentThreadId, ["subagents"], {
        subagentIds: [delegated.taskId],
      });
      expect(acknowledged.subagents[0]?.completionDelivery).toEqual({
        state: "acknowledged",
        observedByRunId: parentRunId,
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("retrieves and records a remote result after the destination thread is promoted", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      yield* Ref.set(thread.promoteWhenSettled, true);
      const destination = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const requester = yield* makeLaptop(database, offers);
      yield* linkTo(requester.links, destination, "full-access");
      yield* seedParent(requester);
      const delegated = yield* delegateToBox(requester);

      yield* Ref.set(thread.reply, "The requested work is complete.");
      yield* SubscriptionRef.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      const task = yield* taskResult(requester, delegated.taskId);
      const promoted = yield* Ref.get(thread.promoted);
      expect(promoted?.lineage.independent).toBe(true);
      expect(promoted?.groupedUnderThreadId).toBeNull();
      expect(promoted?.remoteDelegations?.[0]).toMatchObject({
        stage: "settled",
        finalRun: { runId: boxRunId, status: "completed" },
      });
      expect(task).toMatchObject({
        status: "completed",
        result: "The requested work is complete.",
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each(["no active parent run", "a newer run owned by another provider"] as const)(
  "preserves remote observation guards with %s",
  (observer) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const delegated = yield* delegateToBox(a);

        yield* Ref.set(thread.reply, "Remote result remains available.");
        yield* SubscriptionRef.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        yield* taskResult(a, delegated.taskId);
        yield* SubscriptionRef.changes(offers).pipe(
          Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
          Stream.runHead,
        );

        const parent = yield* a.projections.getThreadRecords(
          parentThreadId,
          ["runs", "subagents"],
          {
            subagentIds: [delegated.taskId],
          },
        );
        expect(parent.subagents[0]?.completionDelivery?.state).not.toBe("acknowledged");
        const parentRun = parent.runs.find((run) => run.id === parentRunId);
        if (parentRun === undefined) return yield* Effect.die("The parent run was not seeded.");
        const now = yield* DateTime.now;
        const otherInstanceId = ProviderInstanceId.make("codex-other");
        const observingRun: OrchestrationV2Run =
          observer === "no active parent run"
            ? { ...parentRun, status: "completed", completedAt: now }
            : {
                id: RunId.make("run:laptop-other-provider"),
                threadId: parentThreadId,
                ordinal: parentRun.ordinal + 1,
                providerInstanceId: otherInstanceId,
                modelSelection: { instanceId: otherInstanceId, model: "gpt-5.4" },
                providerThreadId: null,
                userMessageId: MessageId.make("message:laptop-other-provider"),
                rootNodeId: null,
                activeAttemptId: null,
                status: "preparing",
                requestedAt: now,
                startedAt: null,
                completedAt: null,
                checkpointId: null,
                contextHandoffId: null,
              };
        yield* a.sink.write({
          commandId: CommandId.make("command:change-remote-result-observer"),
          events: [
            {
              id: EventId.make("event:change-remote-result-observer"),
              type: "run.updated",
              threadId: parentThreadId,
              runId: observingRun.id,
              providerInstanceId: observingRun.providerInstanceId,
              occurredAt: now,
              payload: observingRun,
            },
          ],
        });

        const status = yield* a.call("task_status", { taskId: delegated.taskId });
        if (observer === "no active parent run") {
          expect(status.isError).toBe(true);
          expect(status.content).toEqual([
            {
              type: "text",
              text: JSON.stringify({
                _tag: "OrchestratorMcpFailure",
                code: "parent_not_active",
                message: "The calling provider no longer owns an active thread run.",
              }),
            },
          ]);
          const unacknowledged = yield* a.projections.getThreadRecords(
            parentThreadId,
            ["subagents"],
            { subagentIds: [delegated.taskId] },
          );
          expect(unacknowledged.subagents[0]?.result).toBe("Remote result remains available.");
          expect(unacknowledged.subagents[0]?.completionDelivery?.state).not.toBe("acknowledged");
          return;
        }
        expect(status.isError, JSON.stringify(status.content)).not.toBe(true);
        expect(status.structuredContent).toMatchObject({
          status: "completed",
          summary: "Remote result remains available.",
        });
        const acknowledged = yield* a.projections.getThreadRecords(parentThreadId, ["subagents"], {
          subagentIds: [delegated.taskId],
        });
        expect(acknowledged.subagents[0]?.completionDelivery).toEqual({
          state: "acknowledged",
          observedByRunId: parentRunId,
        });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "with the beta off here, a task already running there still ends, and no new one starts",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const delegated = yield* delegateToBox(a);

        yield* a.settings.updateSettings({ linkedEnvironmentsEnabled: false });
        const refused = yield* a.call("delegate_task", {
          task: "Run the linter on the box.",
          target: {
            environmentId: box.environmentId,
            providerInstanceId: instanceId,
            model: "gpt-5.4",
          },
          mode: "async",
          clientRequestId: "lint-on-box",
        });
        expect(refused.isError).toBe(true);
        expect(JSON.stringify(refused.content)).toContain(
          PeerForwarding.linkedEnvironmentsOff.message,
        );
        expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(
          1,
        );

        yield* Ref.set(thread.reply, "All 412 tests pass on the box.");
        yield* SubscriptionRef.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
          status: "completed",
          result: "All 412 tests pass on the box.",
        });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("remote approvals release task waits, clear after an answer, and keep following", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      yield* Ref.set(thread.approval, true);
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const firstWait = yield* a.call("delegate_task", {
        task: "Run the full suite on the box.",
        target: {
          environmentId: box.environmentId,
          providerInstanceId: instanceId,
          model: "gpt-5.4",
        },
        mode: "wait",
        clientRequestId: "suite-on-box",
      });
      const delegated = firstWait.structuredContent as { taskId: NodeId };
      yield* a.orchestrator
        .streamStoredEventsFrom({
          threadId: parentThreadId,
          afterSequence: 0,
          eventType: "subagent.updated",
        })
        .pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "subagent.updated" &&
              event.payload.id === delegated.taskId &&
              event.payload.remoteChild?.interaction?.pendingApproval != null,
          ),
          Stream.runHead,
        );
      const initial = yield* a.call("task_status", { taskId: delegated.taskId });
      expect(initial.structuredContent).toMatchObject({
        pendingApproval: { requestId: "request:box-approval" },
      });
      const blocked = yield* a.call("delegate_task", {
        task: "Run the full suite on the box.",
        target: {
          environmentId: box.environmentId,
          providerInstanceId: instanceId,
          model: "gpt-5.4",
        },
        mode: "wait",
        clientRequestId: "suite-on-box",
      });
      expect(blocked.isError, JSON.stringify(blocked.content)).toBe(false);
      expect(blocked.structuredContent).toMatchObject({
        status: "waiting",
        waitTimedOut: false,
        pendingApproval: { requestId: "request:box-approval", kind: "command", runId: boxRunId },
      });
      expect(
        (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents.find(
          (task) => task.id === delegated.taskId,
        )?.completionWake,
      ).toBe("always");
      const again = yield* a.call("task_status", { taskId: delegated.taskId });
      expect(again.structuredContent).toMatchObject({
        pendingApproval: { requestId: "request:box-approval" },
      });
      yield* Ref.set(thread.approval, false);
      yield* SubscriptionRef.set(thread.status, "running");
      yield* a.orchestrator
        .streamStoredEventsFrom({
          threadId: parentThreadId,
          afterSequence: 0,
          eventType: "subagent.updated",
        })
        .pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "subagent.updated" &&
              event.payload.id === delegated.taskId &&
              event.payload.remoteChild?.interaction?.pendingApproval === null,
          ),
          Stream.runHead,
        );
      const answered = yield* a.call("task_status", { taskId: delegated.taskId });
      expect(answered.structuredContent).toMatchObject({
        status: "running",
        pendingApproval: null,
      });
      const projection = yield* a.orchestrator.getThreadProjection(parentThreadId);
      expect(
        projection.messages.filter((message) => message.notification?.outcome === "updated"),
      ).toHaveLength(1);
      yield* Ref.set(thread.reply, "Approved work finished.");
      yield* SubscriptionRef.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
        status: "completed",
        result: "Approved work finished.",
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each(["question identity", "provider output reads"] as const)(
  "remote waits preserve %s across consecutive pending questions",
  (check) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        yield* Ref.set(thread.question, "question:first");
        yield* Ref.set(thread.emitProviderOutput, check === "provider output reads");
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const delegated = yield* delegateToBox(a);
        const waitForQuestion = (id?: string) =>
          a.orchestrator
            .streamStoredEventsFrom({
              threadId: parentThreadId,
              afterSequence: 0,
              eventType: "subagent.updated",
            })
            .pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "subagent.updated" &&
                  event.payload.id === delegated.taskId &&
                  event.payload.remoteChild?.interaction?.hasPendingQuestion === true &&
                  (id === undefined ||
                    event.payload.remoteChild.interaction.pendingQuestionIds?.some(
                      (questionId) => questionId === id,
                    ) === true),
              ),
              Stream.runHead,
            );
        const first = yield* waitForQuestion();
        if (check === "question identity") {
          expect(Option.getOrThrow(first).event.payload).toMatchObject({
            remoteChild: { interaction: { pendingQuestionIds: ["question:first"] } },
          });
          // No empty state is published between these two questions.
          yield* Ref.set(thread.question, "question:second");
          yield* SubscriptionRef.set(thread.status, "running");
          const second = yield* waitForQuestion("question:second");
          expect(Option.getOrThrow(second).event.payload).toMatchObject({
            remoteChild: { interaction: { pendingQuestionIds: ["question:second"] } },
          });
        } else {
          // The stream's initial output burst must not trigger interaction history reads.
          yield* Deferred.await(thread.outputBurst);
          const counts = yield* Ref.get(thread.outputReadCounts);
          expect(counts.length).toBeGreaterThan(0);
          expect(counts[0]).toBe(0);
        }
        yield* Ref.set(thread.question, null);
        yield* SubscriptionRef.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ status: "completed" });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task named only by environment inherits the parent's model, within the link", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      // The parent runs with full access; the link allows less.
      yield* linkTo(a.links, b, "auto-accept-edits");
      // An explicit Standard must survive, or a Daybreak default there would replace it.
      const parentModelSelection = {
        ...modelSelection,
        options: [
          { id: "reasoningEffort", value: "high" },
          { id: "cyberAccessProgram", value: "standard" },
        ],
      };
      yield* seedParent(a, parentModelSelection);

      const result = yield* a.call("delegate_task", {
        task: "Run the suite on the box.",
        target: { environmentId: box.environmentId },
      });
      expect(result.isError, JSON.stringify(result.content)).toBe(false);
      // The parent's model and options, and the link's modes rather than the parent's.
      expect(yield* Ref.get(thread.launchedWith)).toEqual({
        modelSelection: parentModelSelection,
        runtimeMode: "auto-accept-edits",
        interactionMode: "default",
      });

      // Asking for more than the link allows is still refused there.
      const broader = yield* a.call("delegate_task", {
        task: "Run the suite on the box.",
        target: { environmentId: box.environmentId },
        runtimeMode: "full-access",
        clientRequestId: "broader",
      });
      expect(broader.isError).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([
  { access: "auto-accept-edits", keepsMode: false },
  { access: "full-access", keepsMode: true },
] as const)(
  "a task inheriting over a $access link carries the parent's agent mode: $keepsMode",
  ({ access, keepsMode }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, access);
        const effort = { id: "reasoningEffort", value: "high" };
        const mode = { id: "_t3/session-mode", value: "yolo" };
        yield* seedParent(a, { ...modelSelection, options: [effort, mode] });

        const result = yield* a.call("delegate_task", {
          task: "Run the suite on the box.",
          target: { environmentId: box.environmentId },
        });
        expect(result.isError, JSON.stringify(result.content)).toBe(false);
        expect((yield* Ref.get(thread.launchedWith))?.modelSelection.options).toEqual(
          keepsMode ? [effort, mode] : [effort],
        );
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task naming another driver there never runs its model on the parent's instance", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const result = yield* a.call("delegate_task", {
        task: "Run the suite on the box.",
        target: {
          environmentId: box.environmentId,
          driverKind: "claudeAgent",
          model: "claude-sonnet-4-6",
        },
      });
      expect(result.isError).toBe(false);
      expect((yield* Ref.get(thread.launchedWith))?.modelSelection.instanceId).toBe(
        boxClaude.instanceId,
      );
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each(["available", "unfetchable", "older peer"] as const)(
  "handles isolated delegation for %s",
  (scenario) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        yield* SubscriptionRef.set(thread.status, "preparing");
        const b = yield* serveBox(thread, true, scenario !== "older peer");
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "auto");
        yield* seedParent(a);

        const result = yield* a.call("delegate_task", {
          task: "Run the suite on the box.",
          target: { environmentId: box.environmentId, projectId: boxProject },
          isolation: "worktree",
          mode: "async",
          clientRequestId: "isolated-suite",
        });
        if (scenario === "older peer") {
          expect(result.isError).toBe(true);
          expect(JSON.stringify(result.content)).toContain(
            "features.remoteWorktreeIsolationVersion: 1",
          );
          expect(JSON.stringify(result.content)).toContain("omit isolation");
          expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toEqual([]);
          expect(yield* Ref.get(thread.launched)).toBeNull();
          expect(yield* Ref.get(thread.preparingWorktreeRun)).toBeUndefined();
          return;
        }
        expect(result.isError, JSON.stringify(result.content)).toBe(false);
        const { taskId } = result.structuredContent as { taskId: NodeId };
        expect(yield* Ref.get(thread.preparedWorktreeBase)).toBe(parentCommit);
        expect(yield* Ref.get(thread.preparingWorktreeRun)).toBe(boxRunId);
        const pending = yield* a.orchestrator.getThreadProjection(parentThreadId);
        expect(pending.subagents.find((entry) => entry.id === taskId)?.result).toBeNull();

        const available = scenario === "available";
        const reply = available
          ? "Suite passed in the child worktree."
          : "Push the branch to a remote the destination project can fetch from, or omit isolation.";
        yield* Ref.set(available ? thread.reply : thread.error, reply);
        yield* SubscriptionRef.set(thread.status, available ? "completed" : "failed");
        yield* Deferred.succeed(thread.finished, undefined);
        expect(yield* taskResult(a, taskId)).toMatchObject({
          status: available ? "completed" : "failed",
          result: reply,
        });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("refuses worktree isolation for a task there before launching anything", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread, true, false);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "auto");
      yield* seedParent(a);

      const result = yield* a.call("delegate_task", {
        task: "Run the suite on the box.",
        target: { environmentId: box.environmentId },
        isolation: "worktree",
      });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain("isolation");
      expect(yield* Ref.get(thread.launched)).toBeNull();
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("follows an open task again after the laptop restarts", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
      // The laptop before the restart delegates, then goes away.
      const delegated = yield* Effect.scoped(
        Effect.gen(function* () {
          const before = yield* makeLaptop(database, offers, linking);
          yield* linkTo(before.links, b, "full-access");
          yield* seedParent(before);
          return yield* delegateToBox(before);
        }),
      );
      // The task finishes on the box while the laptop is down.
      yield* Ref.set(thread.reply, "Finished while you were away.");
      yield* SubscriptionRef.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);

      const after = yield* makeLaptop(database, offers, linking);
      // The persisted peer link retains the authenticated session across restart.
      yield* after.remote.start();
      const task = yield* taskResult(after, delegated.taskId);
      expect(task).toMatchObject({ status: "completed", result: "Finished while you were away." });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("fails the task when the box revokes the link, and cancel interrupts it there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const cancelled = yield* legacyDelegateToBox(a);
      const cancel = yield* a.call("task_cancel", {
        taskId: cancelled.taskId,
        reason: "Not needed",
      });
      expect(cancel.structuredContent).toEqual({
        taskId: cancelled.taskId,
        status: "cancel_requested",
      });
      // Cancelling stops the thread there as Stop does: its queue and its own tasks too.
      expect(yield* Ref.get(thread.stops)).toEqual(["thread.stop", "delegated-tasks"]);
      expect(yield* taskResult(a, cancelled.taskId)).toMatchObject({ status: "cancelled" });

      // Cancelling again, once the result is in, still stops what came after it there.
      const again = yield* a.call("task_cancel", {
        taskId: cancelled.taskId,
        clientRequestId: "cancel-again",
      });
      expect(again.structuredContent).toEqual({ taskId: cancelled.taskId, status: "cancelled" });
      expect(yield* Ref.get(thread.interrupted)).toBe(2);
      // ...and a retry of that cancel stops nothing new.
      yield* a.call("task_cancel", { taskId: cancelled.taskId, clientRequestId: "cancel-again" });
      expect(yield* Ref.get(thread.interrupted)).toBe(2);

      // A second task, then the box revokes the link before it ends.
      const revoked = yield* a
        .call("delegate_task", {
          task: "Another one.",
          target: {
            environmentId: box.environmentId,
            providerInstanceId: instanceId,
            model: "gpt-5.4",
          },
          clientRequestId: "second",
        })
        .pipe(Effect.map((result) => result.structuredContent as { taskId: NodeId }));
      const [session] = yield* b.linkedSessions;
      yield* b.auth.revokeSession(session!.sessionId);
      yield* SubscriptionRef.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      const failed = yield* taskResult(a, revoked.taskId);
      expect(failed?.status).toBe("failed");
      expect(failed?.result).toBe(
        "The linked environment no longer accepts this link. It may have been revoked there; link it again.",
      );
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task's result is its own run's whole last reply, not a later run's", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const result = yield* a.call("delegate_task", {
        task: "Review the diff.",
        role: "review",
        target: { environmentId: box.environmentId },
        clientRequestId: "review-on-box",
      });
      expect(result.isError, JSON.stringify(result.content)).toBe(false);
      const { taskId } = result.structuredContent as { taskId: NodeId };
      // The role reaches the thread there, as it does a child here.
      expect(yield* Ref.get(thread.message)).toBe(
        "Act as the review sub-agent for this task.\n\nReview the diff.",
      );

      // A reply longer than one read, then a later run's reply on the same thread.
      const long = "x".repeat(45_000);
      yield* Ref.set(thread.reply, long);
      yield* Ref.set(thread.laterReply, "Someone else asked a follow-up.");
      yield* Ref.set(thread.executedModel, "gpt-5.4-mini");
      yield* SubscriptionRef.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      const task = yield* taskResult(a, taskId);
      expect(task?.status).toBe("completed");
      expect(task?.result).toBe(
        `Requested model gpt-5.4; the provider reported running gpt-5.4-mini.\n\n${long}`,
      );
      const status = yield* a.call("task_status", { taskId });
      expect(status.structuredContent).toMatchObject({
        status: "completed",
        executedModel: "gpt-5.4-mini",
      });
      // Every wait was for the run the launch started.
      const waits = yield* Ref.get(thread.waitedFor);
      expect(waits.length).toBeGreaterThan(0);
      expect(waits.every((runId) => runId === boxRunId)).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task whose thread there waits on its own task ends with the answer after it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const delegated = yield* delegateToBox(a);

      // The task's run there ends after delegating a review of its own.
      yield* Ref.set(thread.executedModel, "gpt-5.4-mini");
      yield* Ref.set(thread.nested, true);
      yield* Ref.set(thread.reply, "Started a review; I will answer when it reports.");
      yield* SubscriptionRef.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      const first = yield* Effect.raceFirst(
        Deferred.await(thread.nestedWaiting).pipe(Effect.as("waiting there" as const)),
        taskResult(a, delegated.taskId).pipe(Effect.as("completed here" as const)),
      );
      expect(first).toBe("waiting there");

      // The review reports and wakes the thread there, whose next run answers.
      yield* Ref.set(thread.laterReply, "The review found two issues; both are fixed.");
      yield* Deferred.succeed(thread.nestedSettled, undefined);
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
        status: "completed",
        result: "The review found two issues; both are fixed.",
      });
      const status = yield* a.call("task_status", { taskId: delegated.taskId });
      expect(status.structuredContent).toMatchObject({
        status: "completed",
        executedModel: null,
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("the same key from another provider session is another task", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const first = yield* delegateToBox(a);
      const later = yield* a.call(
        "delegate_task",
        {
          task: "Run the full suite on the box.",
          target: { environmentId: box.environmentId },
          clientRequestId: "suite-on-box",
        },
        { ...parentScope, requestNamespace: "provider-session:laptop-parent-2" },
      );
      expect(later.isError, JSON.stringify(later.content)).toBe(false);
      const second = later.structuredContent as {
        taskId: NodeId;
        remoteChild: { threadId: ThreadId };
      };
      expect(second.taskId).not.toBe(first.taskId);
      expect(second.remoteChild.threadId).not.toBe(first.remoteChild.threadId);
      expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(2);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([
  { status: "failed" as const, reply: null },
  { status: "failed" as const, reply: "Working before the provider failed." },
  { status: "interrupted" as const, reply: "Waiting for the interrupted Action to resume." },
])(
  "reports the terminal remote outcome instead of its earlier reply ($status/$reply)",
  ({ status, reply }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const delegated = yield* delegateToBox(a);
        yield* Ref.set(thread.reply, reply);
        const error = "Provider failed: authentication expired on the destination.";
        yield* Ref.set(thread.error, error);
        yield* SubscriptionRef.set(thread.status, status);
        yield* Deferred.succeed(thread.finished, undefined);
        const expected =
          status === "interrupted" ? "Child task ended with status interrupted." : error;
        expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
          status,
          result: expected,
        });
        const observed = yield* a.call("task_status", { taskId: delegated.taskId });
        expect(observed.structuredContent).toMatchObject({
          status,
          summary: expected,
          latestTerminalSummary: expected,
        });
        const offered = yield* SubscriptionRef.changes(offers).pipe(
          Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
          Stream.runHead,
        );
        expect(Option.isSome(offered)).toBe(true);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([false, true])(
  "ignores later-run errors and reads the failed run's full error (ownError=%s)",
  (ownError) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const delegated = yield* delegateToBox(a);
        yield* Ref.set(thread.reply, null);
        const error = `Provider failed: ${"detail ".repeat(10_000)}end of error.`;
        if (ownError) yield* Ref.set(thread.error, error);
        yield* Ref.set(thread.laterReply, "A later user run answered.");
        yield* Ref.set(thread.laterError, "Another run's provider error.");
        yield* SubscriptionRef.set(thread.status, "failed");
        yield* Deferred.succeed(thread.finished, undefined);
        expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
          status: "failed",
          result: ownError
            ? error
            : "(The thread in the linked environment ended without a reply.)",
        });
        expect(yield* Ref.get(thread.waitedFor)).toEqual([boxRunId]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each(["tail-error", "middle-error", "reply-fallback", "cancel-refill"] as const)(
  "reads a failed task through full activity pages (%s)",
  (scenario) =>
    Effect.gen(function* () {
      const { reads, fetch } = captureThreadReads(yield* FetchHttpClient.Fetch);
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const thread = yield* makeBoxThread;
          const b = yield* serveBox(thread);
          const offers = yield* SubscriptionRef.make<
            ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
          >([]);
          const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
          const a = yield* makeLaptop(database, offers);
          yield* linkTo(a.links, b, "full-access");
          yield* seedParent(a);
          const delegated = yield* delegateToBox(a);
          const result = `Provider details: ${"detail ".repeat(8_000)}end.`;
          const middle = scenario !== "tail-error";
          const ownType = scenario === "reply-fallback" ? "assistant_message" : "error";
          const history = (count: number, runId: RunId, prefix: string): Array<TimelineEntry> =>
            Array.from({ length: count }, (_, index) => ({
              id: TurnItemId.make(`${prefix}:${index}`),
              runId,
              text: "discarded history ".repeat(120),
              type: "assistant_message",
            }));
          const timeline: Array<TimelineEntry> = [
            ...history(middle ? 150 : 300, boxRunId, "before"),
            { id: TurnItemId.make("selected"), runId: boxRunId, text: result, type: ownType },
            ...(middle ? history(200, boxLaterRunId, "later") : []),
            {
              id: TurnItemId.make("other-error"),
              runId: boxLaterRunId,
              text: "Wrong run",
              type: "error",
            },
          ];
          yield* Ref.set(thread.timeline, timeline);
          yield* Ref.set(thread.pageSize, 100);
          yield* SubscriptionRef.set(thread.status, "failed");
          if (scenario === "cancel-refill") yield* Ref.set(thread.holdRefill, true);
          yield* Deferred.succeed(thread.finished, undefined);
          if (scenario === "cancel-refill") {
            yield* Deferred.await(thread.readStarted);
            yield* a.threads.stopDelegatedTasks({
              threadId: parentThreadId,
              commandId: CommandId.make("command:stop:mid-refill"),
            });
            yield* Deferred.succeed(thread.releaseRead, undefined);
            expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ status: "interrupted" });
            yield* Deferred.await(thread.interruptedOnce);
            expect(yield* Ref.get(thread.stops)).toContain("thread.stop");
          } else {
            expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
              status: "failed",
              result,
            });
          }
          const pages = reads.filter((read) => read.itemId === undefined && read.limit === 100);
          // A page moves on by however many items the response budget left it.
          const remaining = (read: OrchestratorMcpThreadReadInput) =>
            timeline.length - (read.afterPosition ?? 0);
          expect(pages[0]).toMatchObject({
            view: "activity",
            limit: 100,
            maxCharsPerItem: 20_000,
          });
          expect(pages.slice(1).some((read) => remaining(read) > 100)).toBe(true);
          for (const read of pages.slice(1))
            expect(read.maxCharsPerItem).toBe(remaining(read) > 100 ? 1 : 20_000);
          const forwards = pages.slice(1).map((read) => read.afterPosition ?? -1);
          expect(forwards).toEqual([...forwards].sort((left, right) => left - right));
          expect(new Set(forwards).size).toBe(forwards.length);
          const refills = reads.filter((read) => read.itemId !== undefined);
          expect(refills[0]).toMatchObject({ itemId: "selected", textOffset: middle ? 1 : 20_000 });
          if (scenario !== "cancel-refill") expect(refills).toHaveLength(middle ? 3 : 2);
        }),
      ).pipe(
        Effect.provide(NodeHttpServer.layerTest),
        Effect.provideService(FetchHttpClient.Fetch, fetch),
      );
    }),
);

it.effect.each([
  "terminal",
  "long",
  "later-run",
  "sparse",
  "growing",
  "shrinking",
  "cancel",
  "no-run",
  "cancelled",
  "interrupted",
] as const)("reads a successful task with an aligned tail probe (%s)", (scenario) =>
  Effect.gen(function* () {
    const { reads, fetch } = captureThreadReads(yield* FetchHttpClient.Fetch);
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const result =
          scenario === "long"
            ? `Complete ${"detail ".repeat(12_000)}end.`
            : "Authoritative result.";
        const middle = scenario === "later-run" || scenario === "shrinking";
        const history = (count: number, runId: RunId, prefix: string): Array<TimelineEntry> =>
          Array.from({ length: count }, (_, index) => ({
            id: TurnItemId.make(`${prefix}:${index}`),
            runId,
            text: "History",
            type: scenario === "sparse" && index % 2 === 0 ? "error" : "assistant_message",
          }));
        const timeline: Array<TimelineEntry> = [
          ...history(middle ? 150 : 300, boxRunId, "before"),
          {
            id: TurnItemId.make("selected"),
            runId: scenario === "no-run" ? boxLaterRunId : boxRunId,
            text: result,
            type: "assistant_message",
          },
          ...(middle ? history(200, boxLaterRunId, "later") : []),
        ];
        yield* Ref.set(thread.timeline, timeline);
        yield* Ref.set(thread.pageSize, 100);
        if (scenario === "growing") {
          yield* Ref.set(
            thread.beforeTail,
            Ref.set(thread.timeline, [...timeline, ...history(101, boxLaterRunId, "growth")]),
          );
        }
        if (scenario === "shrinking") {
          yield* Ref.set(thread.beforeTail, Ref.set(thread.timeline, timeline.slice(0, 151)));
        }
        if (scenario === "cancel") {
          yield* Ref.set(
            thread.beforeTail,
            Effect.gen(function* () {
              yield* Deferred.succeed(thread.readStarted, undefined);
              yield* Deferred.await(thread.releaseRead);
            }),
          );
        }
        if (scenario === "no-run") yield* Ref.set(thread.runless, true);
        // Only a legacy task can reach the reply reader without an associated run.
        const delegated =
          scenario === "no-run" ? yield* legacyDelegateToBox(a) : yield* delegateToBox(a);
        const status =
          scenario === "cancelled" || scenario === "interrupted" ? scenario : "completed";
        const modelNote = scenario === "terminal" || scenario === "long";
        if (modelNote) yield* Ref.set(thread.executedModel, "gpt-5.4-mini");
        yield* SubscriptionRef.set(thread.status, status);
        yield* Deferred.succeed(thread.finished, undefined);
        if (scenario === "cancel") {
          yield* Deferred.await(thread.readStarted);
          yield* a.threads.stopDelegatedTasks({
            threadId: parentThreadId,
            commandId: CommandId.make("command:stop:tail-probe"),
          });
          yield* Deferred.succeed(thread.releaseRead, undefined);
          expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ status: "interrupted" });
          yield* Deferred.await(thread.interruptedOnce);
          expect(yield* Ref.get(thread.stops)).toContain("thread.stop");
        } else {
          expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
            status,
            result:
              scenario === "interrupted"
                ? "Child task ended with status interrupted."
                : modelNote
                  ? `Requested model gpt-5.4; the provider reported running gpt-5.4-mini.\n\n${result}`
                  : result,
          });
        }
        const pages = reads.filter((read) => read.itemId === undefined && read.limit === 100);
        if (scenario === "interrupted") {
          expect(pages).toHaveLength(0);
          expect(reads.filter((read) => read.itemId !== undefined)).toHaveLength(0);
          return;
        }
        // The thread's final page starts at its canonical 100-item boundary.
        const tailPosition = Math.floor(timeline.length / 100) * 100 - 1;
        // Starts after the prompt, a cursor every peer accepts.
        expect(pages.at(0)?.afterPosition).toBe(0);
        expect(
          pages.every(
            (read) =>
              read.view === "messages" && read.limit === 100 && read.maxCharsPerItem === 20_000,
          ),
        ).toBe(true);
        if (scenario === "cancelled") {
          // A cancelled run keeps the established scan, without the probe.
          expect(pages.map((read) => read.afterPosition)).not.toContain(tailPosition);
          const forwards = pages.slice(1).map((read) => read.afterPosition ?? -1);
          expect(forwards.length).toBeGreaterThan(0);
          expect(forwards).toEqual([...forwards].sort((left, right) => left - right));
        } else {
          expect(pages.at(1)?.afterPosition).toBe(tailPosition);
          const rest = pages.slice(2);
          if (scenario === "later-run" || scenario === "shrinking" || scenario === "growing") {
            // An inconclusive tail falls back to scanning from where the first page ended.
            expect(rest.length).toBeGreaterThan(0);
            const resumed = rest.map((read) => read.afterPosition ?? -1);
            expect(resumed[0]).toBeLessThan(tailPosition);
            expect(resumed).toEqual([...resumed].sort((left, right) => left - right));
          } else {
            // A terminal page holding the run's last reply ends the read there.
            expect(rest).toHaveLength(0);
          }
        }
        const refills = reads.filter((read) => read.itemId !== undefined);
        expect(refills).toHaveLength(scenario === "long" ? 4 : 0);
        if (scenario === "long")
          expect(refills.map((read) => read.textOffset)).toEqual([20_000, 40_000, 60_000, 80_000]);
      }),
    ).pipe(
      Effect.provide(NodeHttpServer.layerTest),
      Effect.provideService(FetchHttpClient.Fetch, fetch),
    );
  }),
);

it.effect("keeps a successful remote reply despite an error item in the run's activity", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const delegated = yield* delegateToBox(a);
      yield* Ref.set(thread.reply, "Recovered and completed the task.");
      yield* Ref.set(thread.error, "A recoverable tool error.");
      yield* SubscriptionRef.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
        status: "completed",
        result: "Recovered and completed the task.",
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("fails the task when its thread there is gone, or the link here is", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      yield* Ref.set(thread.gone, true);
      const gone = yield* delegateToBox(a);
      const failed = yield* taskResult(a, gone.taskId);
      expect(failed?.status).toBe("failed");
      expect(failed?.result).toContain("was not found");

      // The link is forgotten here while the task runs there.
      yield* Ref.set(thread.gone, false);
      const forgotten = yield* a
        .call("delegate_task", {
          task: "Another one.",
          target: { environmentId: box.environmentId },
          clientRequestId: "forgotten",
        })
        .pipe(Effect.map((result) => result.structuredContent as { taskId: NodeId }));
      yield* a.links.unlink(box.environmentId);
      yield* SubscriptionRef.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      const unlinked = yield* taskResult(a, forgotten.taskId);
      expect(unlinked?.status).toBe("failed");
      expect(unlinked?.result).toContain("not linked to");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("cancel ends the task here even when the link is gone", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const delegated = yield* legacyDelegateToBox(a, false);
      yield* a.links.unlink(box.environmentId);
      const cancel = yield* a.call("task_cancel", { taskId: delegated.taskId });
      expect(cancel.structuredContent).toEqual({
        taskId: delegated.taskId,
        status: "cancel_requested",
      });
      const task = yield* taskResult(a, delegated.taskId);
      expect(task?.status).toBe("cancelled");
      expect(task?.result).toContain("could not be stopped in Box");
      expect(yield* Ref.get(thread.interrupted)).toBe(0);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a parent stopped while the task's result is read still stops its thread there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const delegated = yield* delegateToBox(a);

      // The task's run ends there, and while the follower reads its reply,
      // the parent here is stopped: more work may follow that run there.
      yield* Ref.set(thread.holdRead, true);
      yield* Ref.set(thread.reply, "Done there.");
      yield* SubscriptionRef.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      yield* Deferred.await(thread.readStarted);
      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent-mid-read"),
      });
      yield* Deferred.succeed(thread.releaseRead, undefined);

      // The Stop's result stands, and the thread there is still stopped.
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ status: "interrupted" });
      yield* Deferred.await(thread.interruptedOnce);
      expect(yield* Ref.get(thread.stops)).toContain("thread.stop");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a stop the box refuses because the parent was lowered ends instead of retrying", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const delegated = yield* delegateToBox(a);

      // The parent is lowered below the full-access thread there, then stopped.
      yield* a.orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("command:lower:laptop-parent"),
        threadId: parentThreadId,
        runtimeMode: "approval-required",
      });
      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent-lowered"),
      });

      // The box refuses that stop; the follower records it as settled and
      // stops, so nothing retries it, now or after a restart.
      const settled = yield* a.orchestrator
        .streamStoredEventsFrom({
          threadId: parentThreadId,
          afterSequence: 0,
          eventType: "subagent.updated",
        })
        .pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "subagent.updated" &&
              stored.event.payload.id === delegated.taskId &&
              stored.event.payload.remoteChild?.stoppedThere === true,
          ),
          Stream.runHead,
        );
      expect(Option.isSome(settled)).toBe(true);
      expect(yield* Ref.get(thread.stops)).toEqual([]);
      expect(yield* a.projections.getOpenRemoteDelegatedTasks).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("stopping the parent stops its task there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const delegated = yield* delegateToBox(a);
      // What the delegated-tasks.stop effect runs once the parent's Stop commits.
      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent"),
        reason: "User stopped",
      });
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
        status: "interrupted",
        result: "Stopped with its parent: User stopped",
      });
      // The follower sees it ended here and stops it there.
      yield* Deferred.await(thread.interruptedOnce);
      expect(yield* Ref.get(thread.interrupted)).toBe(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("the parent's Stop queues stopping a task that runs only there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      yield* delegateToBox(a);
      yield* a.orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("command:thread-stop:remote-only"),
        threadId: parentThreadId,
        reason: "User stopped",
      });
      const sql = Context.get(database, SqlClient.SqlClient);
      const outbox = yield* sql<{ readonly effect_type: string }>`
        SELECT effect_type
        FROM orchestration_v2_effect_outbox
        WHERE thread_id = ${parentThreadId}
      `;
      expect(outbox.some((row) => row.effect_type === "delegated-tasks.stop")).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** A follower retry schedule the test steps: each failed attempt is offered, then waits for `retry`. */
const steppedRetries = Effect.gen(function* () {
  const failed = yield* Queue.unbounded<void>();
  const retry = yield* Queue.unbounded<void>();
  const schedule = Schedule.forever.pipe(
    Schedule.tap(() => Queue.offer(failed, undefined).pipe(Effect.andThen(Queue.take(retry)))),
  );
  return { failed, retry, schedule };
});

it.effect("a follower that keeps hitting defects fails the task and wakes the parent", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const retries = yield* steppedRetries;
      const attempts = yield* Ref.make(0);
      // The defect carries internal detail that the task's result must not.
      const beforeFollow = Ref.update(attempts, (count) => count + 1).pipe(
        Effect.andThen(Effect.die(new Error("A follow attempt hit a bug: defect-detail-4f1c9e"))),
      );
      const a = yield* makeLaptop(database, offers, undefined, beforeFollow).pipe(
        Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      yield* Queue.take(retries.failed).pipe(
        Effect.andThen(Queue.offer(retries.retry, undefined)),
        Effect.forever,
        Effect.forkScoped,
      );

      const delegated = yield* legacyDelegateToBox(a, true, "always");
      const task = yield* taskResult(a, delegated.taskId);
      expect(yield* Ref.get(attempts)).toBe(3);
      expect(task?.status).toBe("failed");
      expect(task?.result).toContain(delegated.remoteChild.threadId);
      expect(task?.result).not.toContain("defect-detail-4f1c9e");
      const offered = yield* SubscriptionRef.changes(offers).pipe(
        Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
        Stream.runHead,
      );
      expect(Option.isSome(offered)).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each(["a still-running wait", "a failed attempt"] as const)(
  "defects separated by %s do not add up to giving up",
  (between) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const retries = yield* steppedRetries;
        const attempts = yield* Ref.make(0);
        const defect = Effect.die(new Error("A follow attempt hit a bug."));
        const script = [
          defect,
          between === "a still-running wait"
            ? Effect.void
            : Effect.fail(
                new Orchestrator.OrchestratorProjectionError({ threadId: parentThreadId }),
              ),
          defect,
          between === "a still-running wait"
            ? Effect.void
            : Effect.fail(
                new Orchestrator.OrchestratorProjectionError({ threadId: parentThreadId }),
              ),
          defect,
        ];
        // Past the script, the run there has ended, so the next attempt completes the task.
        const beforeFollow = Ref.getAndUpdate(attempts, (count) => count + 1).pipe(
          Effect.flatMap(
            (count) =>
              script[count] ??
              Ref.set(thread.reply, "All green.").pipe(
                Effect.andThen(SubscriptionRef.set(thread.status, "completed")),
              ),
          ),
        );
        // Each wait there answers at once that its run is still running.
        yield* Deferred.succeed(thread.finished, undefined);
        const a = yield* makeLaptop(database, offers, undefined, beforeFollow).pipe(
          Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
        );
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        yield* Queue.take(retries.failed).pipe(
          Effect.andThen(Queue.offer(retries.retry, undefined)),
          Effect.forever,
          Effect.forkScoped,
        );

        const delegated = yield* legacyDelegateToBox(a, true, "always");
        expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
          status: "completed",
          result: "All green.",
        });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** Waits until the task here records that the `stopCount`th Stop after its result reached there. */
const stoppedThere = (
  laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>,
  taskId: NodeId,
  // `null` for a cancel's stop, which carries no count.
  stopCount: number | null = 1,
) =>
  laptopEnv.orchestrator
    .streamStoredEventsFrom({
      threadId: parentThreadId,
      afterSequence: 0,
      eventType: "subagent.updated",
    })
    .pipe(
      Stream.filter(
        (stored) =>
          stored.event.type === "subagent.updated" &&
          stored.event.payload.id === taskId &&
          stored.event.payload.remoteChild?.stoppedThere === true &&
          stored.event.payload.remoteChild.stopCount === (stopCount ?? undefined),
      ),
      Stream.runHead,
      Effect.map((stored) =>
        Option.isSome(stored) && stored.value.event.type === "subagent.updated"
          ? stored.value.event.payload
          : undefined,
      ),
    );

it.effect("a follower that keeps hitting defects leaves a stop it owes owed", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const retries = yield* steppedRetries;
      // Follow attempts hit a defect only once the task has its result.
      const broken = yield* Ref.make(false);
      const follower = yield* Deferred.make<Fiber.Fiber<unknown, unknown>>();
      const beforeFollow = Ref.get(broken).pipe(
        Effect.flatMap((isBroken) =>
          isBroken
            ? Effect.withFiber((fiber) => Deferred.succeed(follower, fiber)).pipe(
                Effect.andThen(Effect.die(new Error("A follow attempt hit a bug."))),
              )
            : Effect.void,
        ),
      );
      const a = yield* makeLaptop(database, offers, undefined, beforeFollow).pipe(
        Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
      );
      yield* a.remote.start();
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const delegated = yield* delegateToBox(a);
      yield* Ref.set(thread.reply, "All green.");
      yield* SubscriptionRef.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      yield* taskResult(a, delegated.taskId);
      yield* Ref.set(broken, true);
      yield* Queue.take(retries.failed).pipe(
        Effect.andThen(Queue.offer(retries.retry, undefined)),
        Effect.forever,
        Effect.forkScoped,
      );

      // The Stop owes one stop there, which every attempt to send fails on.
      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent-defective-follower"),
      });
      const owedAgain = a.orchestrator
        .streamStoredEventsFrom({
          threadId: parentThreadId,
          afterSequence: 0,
          eventType: "subagent.updated",
        })
        .pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "subagent.updated" &&
              stored.event.payload.id === delegated.taskId &&
              (stored.event.payload.remoteChild?.stopCount ?? 0) > 1,
          ),
          Stream.runHead,
          Effect.flatMap((owed) =>
            Option.isSome(owed) ? Effect.succeed("owed another stop" as const) : Effect.never,
          ),
        );
      const ended = yield* Deferred.await(follower).pipe(
        Effect.flatMap(Fiber.await),
        Effect.as("follower ended" as const),
        Effect.raceFirst(owedAgain),
      );
      expect(ended).toBe("follower ended");
      const { subagents } = yield* a.threads.getThreadRecords(parentThreadId, ["subagents"], {
        subagentIds: [delegated.taskId],
      });
      expect(subagents[0]).toMatchObject({
        status: "completed",
        result: "All green.",
        remoteChild: { stoppedThere: false, stopCount: 1 },
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("stopping the parent stops follow-up work on a task there that has its result", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* a.remote.start();
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const delegated = yield* legacyDelegateToBox(a);
      yield* Ref.set(thread.reply, "All green.");
      yield* SubscriptionRef.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
        status: "completed",
        result: "All green.",
      });

      // The parent sends the thread there a follow-up, which starts a run there as a new task.
      const sent = yield* a.call("t3_thread_send", {
        environmentId: box.environmentId,
        threadId: delegated.remoteChild.threadId,
        message: "Now run the slow suite too.",
      });
      expect(sent.isError, JSON.stringify(sent.content)).toBe(false);
      const followUpId = (sent.structuredContent as { taskId: NodeId }).taskId;
      expect(yield* Ref.get(thread.sent)).toEqual(["Now run the slow suite too."]);
      expect(yield* Ref.get(thread.interrupted)).toBe(0);

      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent-after-result"),
      });
      // The thread there is stopped as Stop does, for each task, and the first keeps its result.
      const task = yield* stoppedThere(a, delegated.taskId);
      expect(yield* stoppedThere(a, followUpId, null)).toMatchObject({ status: "interrupted" });
      expect((yield* Ref.get(thread.stops)).toSorted()).toEqual([
        "delegated-tasks",
        "delegated-tasks",
        "thread.stop",
        "thread.stop",
      ]);
      expect(task).toMatchObject({ status: "completed", result: "All green." });
      expect(yield* a.projections.getOpenRemoteDelegatedTasks).toEqual([]);

      // A second Stop owes a second stop there, not a replay of the first.
      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent-again"),
      });
      expect(yield* stoppedThere(a, delegated.taskId, 2)).toMatchObject({ status: "completed" });
      expect(yield* stoppedThere(a, followUpId, 1)).toMatchObject({ status: "interrupted" });
      expect(yield* Ref.get(thread.interrupted)).toBe(4);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([
  { order: "sent", queuedFirst: false },
  // Concurrent sends may be recorded here in the opposite order they run there.
  { order: "recorded out of order", queuedFirst: true },
])(
  "a follow-up there ends with its own reply, not one queued behind it ($order)",
  ({ queuedFirst }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        // Exercise run-pinned waits; owned peers settle through delegation associations instead.
        const b = yield* serveBox(thread, false);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* a.remote.start();
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const delegated = yield* legacyDelegateToBox(a);
        yield* Ref.set(thread.reply, "All green.");
        yield* SubscriptionRef.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        yield* taskResult(a, delegated.taskId);

        const sendFollowUp = a.call("t3_thread_send", {
          environmentId: box.environmentId,
          threadId: delegated.remoteChild.threadId,
          message: "Now run the slow suite too.",
        });
        const sendQueued = a.call("t3_thread_send", {
          environmentId: box.environmentId,
          threadId: delegated.remoteChild.threadId,
          message: "Then the flaky suite.",
          mode: "queue",
        });
        const [first, second] = queuedFirst
          ? [sendQueued, sendFollowUp]
          : [sendFollowUp, sendQueued];
        const firstSent = yield* first;
        yield* TestClock.adjust("1 second");
        const secondSent = yield* second;
        const [followUp, queued] = queuedFirst ? [secondSent, firstSent] : [firstSent, secondSent];
        const followUpId = (followUp.structuredContent as { taskId: NodeId }).taskId;
        expect((queued.structuredContent as { taskId?: NodeId }).taskId).toBeDefined();

        // The thread there settles on the queued run, after the follow-up's own run ended.
        yield* Ref.set(thread.laterReply, "The slow suite passes too.");
        yield* Ref.set(thread.queuedReply, "The flaky suite passes.");
        yield* Deferred.succeed(thread.laterFinished, undefined);
        expect(yield* taskResult(a, followUpId)).toMatchObject({
          status: "completed",
          result: "The slow suite passes too.",
        });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([
  {
    restarted: "follow-up",
    of: boxLaterRunId,
    laterReply: "Running the slow suite…",
    restartReply: "The slow suite passes too.",
    queuedReply: "The flaky suite passes.",
  },
  {
    restarted: "queued",
    of: boxQueuedRunId,
    laterReply: "The slow suite passes too.",
    restartReply: "The flaky suite passes.",
    queuedReply: "Running the flaky suite…",
  },
])(
  "a follow-up there ends with its own reply when the $restarted run is restarted",
  ({ of, laterReply, restartReply, queuedReply }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        // Exercise run-pinned waits; owned peers settle through delegation associations instead.
        const b = yield* serveBox(thread, false);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* a.remote.start();
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const delegated = yield* legacyDelegateToBox(a);
        yield* Ref.set(thread.reply, "All green.");
        yield* SubscriptionRef.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        yield* taskResult(a, delegated.taskId);

        const followUp = yield* a.call("t3_thread_send", {
          environmentId: box.environmentId,
          threadId: delegated.remoteChild.threadId,
          message: "Now run the slow suite too.",
        });
        yield* a.call("t3_thread_send", {
          environmentId: box.environmentId,
          threadId: delegated.remoteChild.threadId,
          message: "Then the flaky suite.",
          mode: "queue",
        });
        const followUpId = (followUp.structuredContent as { taskId: NodeId }).taskId;

        // The thread there settles on the queued run, after one of the two was restarted.
        yield* Ref.set(thread.laterReply, laterReply);
        yield* Ref.set(thread.queuedReply, queuedReply);
        yield* Ref.set(thread.restart, { of, reply: restartReply });
        yield* Deferred.succeed(thread.laterFinished, undefined);
        expect(yield* taskResult(a, followUpId)).toMatchObject({
          status: "completed",
          result: "The slow suite passes too.",
        });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a follow-up sent after the parent's own run ended is still a task", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* a.remote.start();
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const delegated = yield* delegateToBox(a);
      yield* Ref.set(thread.reply, "All green.");
      yield* SubscriptionRef.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      yield* taskResult(a, delegated.taskId);

      // The parent's turn ends, while a background agent of its own still holds its credential.
      const now = yield* DateTime.now;
      const projection = yield* a.orchestrator.getThreadProjection(parentThreadId);
      const run = projection.runs.find((candidate) => candidate.id === parentRunId)!;
      yield* a.sink.write({
        commandId: CommandId.make("command:seed:laptop-parent-ended"),
        events: [
          {
            id: EventId.make("event:seed-background-agent:laptop-parent"),
            type: "provider-thread.updated",
            threadId: parentThreadId,
            driver,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              ...projection.providerThreads[0]!,
              pendingBackgroundTasks: [{ taskId: "native-agent", kind: "subagent" }],
              updatedAt: now,
            },
          },
          {
            id: EventId.make("event:seed-run-ended:laptop-parent"),
            type: "run.updated",
            threadId: parentThreadId,
            runId: parentRunId,
            nodeId: parentRootNode,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: { ...run, status: "completed", completedAt: now },
          },
        ],
      });

      const sent = yield* a.call("t3_thread_send", {
        environmentId: box.environmentId,
        threadId: delegated.remoteChild.threadId,
        message: "Now run the slow suite too.",
      });
      expect(sent.isError, JSON.stringify(sent.content)).toBe(false);
      const followUp = sent.structuredContent as { taskId?: NodeId };
      expect(followUp.taskId, JSON.stringify(followUp)).toBeDefined();
      const tasks = (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents;
      expect(tasks.find((task) => task.id === followUp.taskId)).toMatchObject({
        runId: parentRunId,
        status: "running",
      });

      // Its run there ends with its own reply, and the parent wakes for it.
      const wakes = (
        seen: ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>,
      ) => seen.filter((offer) => offer.threadId === parentThreadId).length;
      const wokenBefore = wakes(yield* SubscriptionRef.get(offers));
      yield* Ref.set(thread.laterReply, "The slow suite passes too.");
      yield* Deferred.succeed(thread.laterFinished, undefined);
      expect(yield* taskResult(a, followUp.taskId!)).toMatchObject({
        status: "completed",
        result: "The slow suite passes too.",
      });
      const offered = yield* SubscriptionRef.changes(offers).pipe(
        Stream.filter((seen) => wakes(seen) > wokenBefore),
        Stream.runHead,
      );
      expect(Option.isSome(offered)).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a delayed Stop acknowledgement leaves a newer Stop owed", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* a.remote.start();
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const delegated = yield* legacyDelegateToBox(a);
      yield* Ref.set(thread.reply, "All green.");
      yield* SubscriptionRef.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      yield* taskResult(a, delegated.taskId);

      yield* Ref.set(thread.holdFirstStop, true);
      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:delayed-first"),
      });
      yield* Deferred.await(thread.stopStarted);
      // Work starts after the first Stop landed there, but before its acknowledgement returns.
      const sent = yield* a.call("t3_thread_send", {
        environmentId: box.environmentId,
        threadId: delegated.remoteChild.threadId,
        message: "Run another check.",
      });
      const followUpId = (sent.structuredContent as { taskId: NodeId }).taskId;
      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:delayed-second"),
      });
      const pending = yield* a.threads.getThreadRecords(parentThreadId, ["subagents"]);
      expect(
        pending.subagents.find((task) => task.id === delegated.taskId)?.remoteChild,
      ).toMatchObject({ stoppedThere: false, stopCount: 2 });
      yield* Deferred.succeed(thread.releaseStop, undefined);
      expect(yield* stoppedThere(a, delegated.taskId, 2)).toMatchObject({
        status: "completed",
        result: "All green.",
      });
      // The follow-up the work became is stopped there too, as its own task.
      expect(yield* stoppedThere(a, followUpId, null)).toMatchObject({ status: "interrupted" });
      expect(yield* Ref.get(thread.interrupted)).toBe(3);
      expect(yield* a.projections.getOpenRemoteDelegatedTasks).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a Stop on a task that has its result reaches there after a restart", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
      // The laptop records the Stop, then goes away before its follower sends it.
      const delegated = yield* Effect.scoped(
        Effect.gen(function* () {
          const before = yield* makeLaptop(database, offers, linking);
          yield* linkTo(before.links, b, "full-access");
          yield* seedParent(before);
          const task = yield* legacyDelegateToBox(before);
          yield* SubscriptionRef.set(thread.status, "completed");
          yield* Deferred.succeed(thread.finished, undefined);
          yield* taskResult(before, task.taskId);
          yield* before.threads.stopDelegatedTasks({
            threadId: parentThreadId,
            commandId: CommandId.make("command:stop:laptop-parent-before-restart"),
          });
          return task;
        }),
      );
      expect(yield* Ref.get(thread.interrupted)).toBe(0);

      const after = yield* makeLaptop(database, offers, linking);
      expect(yield* after.projections.getOpenRemoteDelegatedTasks).toEqual([
        { parentThreadId, taskId: delegated.taskId },
      ]);
      yield* after.remote.start();
      expect(yield* stoppedThere(after, delegated.taskId)).toMatchObject({ status: "completed" });
      expect(yield* Ref.get(thread.stops)).toEqual(["thread.stop", "delegated-tasks"]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a parent stopped while the box is unreachable still stops its task there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const retries = yield* steppedRetries;
      const a = yield* makeLaptop(database, offers, undefined, Effect.void, false).pipe(
        Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      // The box sleeps as soon as the task is there, so its follower's first attempt fails.
      yield* Ref.set(
        thread.afterLaunch,
        Ref.set(b.descriptor, descriptorOf("environment-elsewhere", "Elsewhere")),
      );
      const delegated = yield* delegateToBox(a);
      yield* Queue.take(retries.failed);
      // The parent is stopped meanwhile.
      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent-offline"),
      });
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ status: "interrupted" });

      // Once the box is back, the follower's next attempt stops the task there.
      yield* Ref.set(b.descriptor, box);
      yield* Queue.offer(retries.retry, undefined);
      yield* Deferred.await(thread.interruptedOnce);
      expect(yield* Ref.get(thread.interrupted)).toBe(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task cancelled while the box is unreachable is stopped there after a restart", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      // Its links outlive the restart, so the box knows it as the same link session.
      const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
      // The laptop cancels while the box sleeps, then restarts before it wakes.
      const delegated = yield* Effect.scoped(
        Effect.gen(function* () {
          const before = yield* makeLaptop(database, offers, linking);
          yield* linkTo(before.links, b, "full-access");
          yield* seedParent(before);
          const task = yield* delegateToBox(before);
          yield* Ref.set(b.descriptor, descriptorOf("environment-elsewhere", "Elsewhere"));
          yield* before.call("task_cancel", { taskId: task.taskId });
          expect(yield* taskResult(before, task.taskId)).toMatchObject({ status: "cancelled" });
          return task;
        }),
      );
      expect(yield* Ref.get(thread.interrupted)).toBe(0);

      yield* Ref.set(b.descriptor, box);
      const after = yield* makeLaptop(database, offers, linking);
      yield* after.remote.start();
      yield* Deferred.await(thread.interruptedOnce);
      // Once the stop is recorded, nothing is owed there any more.
      yield* stoppedThere(after, delegated.taskId, null);
      expect(yield* after.projections.getOpenRemoteDelegatedTasks).toEqual([]);
      expect(yield* Ref.get(thread.stops)).toEqual(["thread.stop", "delegated-tasks"]);
      // The result here is still the cancel's.
      expect(yield* taskResult(after, delegated.taskId)).toMatchObject({ status: "cancelled" });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task whose thread there has no run ends with its last reply", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      // As a task recorded before its run was kept, whose thread there is idle.
      yield* Ref.set(thread.runless, true);
      yield* Ref.set(thread.reply, "Done before it was followed.");

      const delegated = yield* legacyDelegateToBox(a);
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
        status: "completed",
        result: "Done before it was followed.",
      });
      // One look, not a loop.
      expect(yield* Ref.get(thread.waitedFor)).toEqual([undefined]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a local task runs in this thread's project", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* seedParent(a);

      const result = yield* a.call("delegate_task", {
        task: "Run it here.",
        target: { projectId: "project:elsewhere" },
      });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain("invalid_request");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("cancelling a queued follow-up task there cancels only its own run", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const box_ = yield* makeBoxState;
      const b = yield* serveBox(thread, false);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      // Legacy sends report the destination's delivery and track the follow-up by run ID.
      const delegated = yield* legacyDelegateToBox(a);
      yield* Ref.set(thread.reply, "All green.");
      yield* SubscriptionRef.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ status: "completed" });

      // The box's real orchestration takes over the thread, created as the launch recorded it.
      const remoteId = delegated.remoteChild.threadId;
      const launchedWith = (yield* Ref.get(thread.launchedWith))!;
      const linkOrigin = (yield* Ref.get(thread.linkOrigin))!;
      yield* box_.orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("command:box:create-task-thread"),
        threadId: remoteId,
        projectId: boxProject,
        title: "Run the full suite on the box.",
        modelSelection: launchedWith.modelSelection!,
        runtimeMode: launchedWith.runtimeMode!,
        interactionMode: launchedWith.interactionMode!,
        branch: null,
        worktreePath: null,
        linkOrigin: linkOrigin as never,
        createdBy: "agent",
        creationSource: "mcp",
      });
      yield* Ref.set(thread.real, box_.threads);

      type Sent = { taskId?: NodeId; runId: RunId; delivery: string };
      const busy = yield* a.call("t3_thread_send", {
        environmentId: box.environmentId,
        threadId: remoteId,
        message: "Now run the slow suite too.",
      });
      expect(busy.isError, JSON.stringify(busy.content)).toBe(false);
      const busySent = busy.structuredContent as Sent;
      expect(busySent.delivery).toBe("started");
      const busyThread = yield* box_.orchestrator.getThreadProjection(remoteId);
      expect(busyThread.runs.find((run) => run.id === busySent.runId)?.status).toBe("starting");

      const queued = yield* a.call("t3_thread_send", {
        environmentId: box.environmentId,
        threadId: remoteId,
        message: "Then the flaky suite.",
        mode: "queue",
      });
      expect(queued.isError, JSON.stringify(queued.content)).toBe(false);
      const queuedSent = queued.structuredContent as Sent;
      expect(queuedSent.delivery).toBe("queued");

      const { subagents } = yield* a.threads.getThreadRecords(parentThreadId, ["subagents"]);
      const queuedTask = subagents.find((task) => task.id === queuedSent.taskId)!;
      expect(queuedTask.remoteChild).toMatchObject({ threadId: remoteId, runId: queuedSent.runId });

      const runsOf = (projection: { runs: ReadonlyArray<OrchestrationV2Run> }) =>
        projection.runs.map(({ id, status, queueHeld }) => ({ id, status, queueHeld }));
      const before = runsOf(yield* box_.orchestrator.getThreadProjection(remoteId));
      expect(before.find((run) => run.id === queuedSent.runId)?.status).toBe("queued");

      yield* a.call("task_cancel", { taskId: queuedTask.id });
      expect(yield* taskResult(a, queuedTask.id)).toMatchObject({ status: "cancelled" });

      // Only the task's own queued run ends there; the other turn and the queue are untouched.
      expect(runsOf(yield* box_.orchestrator.getThreadProjection(remoteId))).toEqual(
        before.map((run) => (run.id === queuedSent.runId ? { ...run, status: "cancelled" } : run)),
      );
      expect(yield* Ref.get(thread.stops)).toEqual([]);

      // Resuming the queue there cannot start the cancelled task's run.
      yield* box_.orchestrator.dispatch({
        type: "queue.resume",
        commandId: CommandId.make("command:box:resume"),
        threadId: remoteId,
      });
      const resumed = yield* box_.orchestrator.getThreadProjection(remoteId);
      expect(resumed.runs.find((run) => run.id === queuedSent.runId)?.status).toBe("cancelled");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("records a remote launch intent before a destination exists", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const a = yield* makeLaptop(database, offers);
      yield* seedParent(a);
      const commandId = CommandId.make("remote-intent:first");
      yield* a.orchestrator.dispatch({
        type: "delegated_task.remote.request",
        commandId,
        parentThreadId,
        parentRunId,
        parentNodeId: parentRootNode,
        task: "Owned remote work",
        driver: ProviderDriverKind.make("remote"),
        modelSelection,
        remoteLaunch: {
          environmentId: box.environmentId,
          projectId: boxProject,
          requestNamespace: parentScope.requestNamespace,
          requestKey: "first",
          title: "Remote work",
          modelSelection,
          stage: "pending",
        },
      });
      const task = (yield* a.threads.getThreadRecords(parentThreadId, ["subagents"])).subagents[0]!;
      expect(task.remoteLaunch?.stage).toBe("pending");
      expect(task.remoteChild).toBeUndefined();
      expect(task.result).toBeNull();
      expect(task.status).toBe("pending");
      expect(yield* a.projections.getOpenRemoteDelegatedTasks).toEqual([
        { parentThreadId, taskId: task.id },
      ]);
      yield* a.orchestrator.dispatch({
        type: "delegated_task.remote.complete",
        commandId: CommandId.make("cancel-pending-intent"),
        parentThreadId,
        taskId: task.id,
        status: "cancelled",
        result: "Cancelled.",
      });
      expect(yield* a.projections.getOpenRemoteDelegatedTasks).toEqual([]);
      const secondCommand = CommandId.make("remote-intent:escaped");
      yield* a.orchestrator.dispatch({
        type: "delegated_task.remote.request",
        commandId: secondCommand,
        parentThreadId,
        parentRunId,
        parentNodeId: parentRootNode,
        task: "May have escaped",
        driver: ProviderDriverKind.make("remote"),
        modelSelection,
        remoteLaunch: { ...task.remoteLaunch!, requestKey: "escaped" },
      });
      const escaped = (yield* a.threads.getThreadRecords(parentThreadId, [
        "subagents",
      ])).subagents.find((entry) => entry.id !== task.id)!;
      yield* a.orchestrator.dispatch({
        type: "delegated_task.remote.begin",
        commandId: CommandId.make("begin-escaped"),
        parentThreadId,
        taskId: escaped.id,
      });
      yield* a.orchestrator.dispatch({
        type: "delegated_task.remote.complete",
        commandId: CommandId.make("cancel-escaped-intent"),
        parentThreadId,
        taskId: escaped.id,
        status: "cancelled",
        result: "Cancelled.",
      });
      expect(yield* a.projections.getOpenRemoteDelegatedTasks).toEqual([
        { parentThreadId, taskId: escaped.id },
      ]);
      const restarted = yield* makeLaptop(database, offers);
      expect(yield* restarted.projections.getOpenRemoteDelegatedTasks).toEqual([
        { parentThreadId, taskId: escaped.id },
      ]);
      yield* restarted.orchestrator.dispatch({
        type: "delegated_task.remote.stage",
        commandId: CommandId.make("escaped-prepared"),
        parentThreadId,
        taskId: escaped.id,
        stage: "prepared",
        remoteChild: {
          environmentId: box.environmentId,
          threadId: ThreadId.make("escaped-destination"),
          label: "Peer",
          delegation: {
            parentEnvironmentId: laptop.environmentId,
            parentThreadId,
            sourceTaskId: escaped.id,
            delegationId: "escaped-association",
          },
        },
      });
      yield* restarted.orchestrator.dispatch({
        type: "delegated_task.remote.complete",
        commandId: CommandId.make("escaped-disposed"),
        parentThreadId,
        taskId: escaped.id,
        status: "cancelled",
        result: "Cancelled.",
        stoppedThere: "stopped",
      });
      expect(yield* restarted.projections.getOpenRemoteDelegatedTasks).toEqual([]);
    }),
  ),
);

it.effect.each([
  { label: "no background work", background: undefined },
  {
    label: "awaited command",
    background: { taskId: "native-command", kind: "command", awaited: true },
  },
  {
    label: "cancelled queued wake",
    background: { taskId: "native-command", kind: "command", awaited: true },
  },
  {
    label: "mixed report text wakes",
    background: { taskId: "native-command", kind: "command", awaited: true },
  },
  {
    label: "awaited monitor",
    background: { taskId: "native-monitor", kind: "monitor", awaited: true },
  },
  { label: "unawaited command", background: { taskId: "native-command", kind: "command" } },
  { label: "unawaited monitor", background: { taskId: "native-monitor", kind: "monitor" } },
] as const)(
  "prepares without a run and keeps one exact destination result across Action fences and later work ($label)",
  ({ background, label }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const a = yield* makeLaptop(database, offers);
        const threadId = ThreadId.make("remote-destination");
        const selector = {
          parentEnvironmentId: laptop.environmentId,
          parentThreadId,
          sourceTaskId: NodeId.make("foreign-task"),
          delegationId: "destination-association",
        };
        yield* a.orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("destination-create"),
          threadId,
          projectId: boxProject,
          title: "Destination",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          linkOrigin: { sessionId: "link-a", label: "Peer", access: "full-access" },
          createdBy: "agent",
          creationSource: "mcp",
        });
        yield* a.orchestrator.dispatch({
          type: "remote_delegation.prepare",
          commandId: CommandId.make("prepare"),
          threadId,
          association: { ...selector, linkSessionId: "link-a", stage: "prepared" },
        });
        expect((yield* a.threads.getThreadRecords(threadId, ["runs"])).runs).toEqual([]);
        const activation = {
          type: "remote_delegation.activate" as const,
          commandId: CommandId.make("activate"),
          threadId,
          delegation: selector,
          linkSessionId: "link-a",
          messageId: MessageId.make("activation-message"),
          text: "Do the work",
        };
        yield* a.orchestrator.dispatch(activation);
        yield* a.orchestrator.dispatch(activation);
        let records = yield* a.threads.getThreadRecords(threadId, ["runs"]);
        expect(records.runs).toHaveLength(1);
        const run = records.runs[0]!;
        expect(run.remoteDelegation).toEqual(selector);
        expect(run.delegatedTaskId).toBeUndefined();
        const now = yield* DateTime.now;
        const owner = {
          parentEnvironmentId: laptop.environmentId,
          parentThreadId,
          taskId: selector.sourceTaskId,
          sourceRunId: run.id,
          delegationId: selector.delegationId,
        };
        const writeRun = (suffix: string, value: OrchestrationV2Run) =>
          a.sink.write({
            commandId: CommandId.make(`write:${suffix}`),
            events: [
              {
                id: EventId.make(`event:${suffix}`),
                type: "run.updated",
                threadId,
                runId: value.id,
                occurredAt: now,
                payload: value,
              },
            ],
          });
        yield* writeRun("waiting", {
          ...run,
          status: "completed",
          startedAt: now,
          completedAt: now,
          actionObligations: [
            {
              actionRunId: "action-1",
              messageId: MessageId.make("action-message"),
              owner,
              state: "waiting",
            },
          ],
        });
        const settle = (key: string) =>
          a.orchestrator.dispatch({
            type: "remote_delegation.settle",
            commandId: CommandId.make(key),
            threadId,
            delegation: selector,
            linkSessionId: "link-a",
          });
        yield* settle("settle-waiting");
        records = yield* a.threads.getThreadRecords(threadId, ["runs"]);
        expect(records.thread.remoteDelegations?.[0]?.stage).toBe("active");
        const continuationId = RunId.make("owned-continuation");
        yield* writeRun("transfer", {
          ...records.runs[0]!,
          actionObligations: [
            {
              actionRunId: "action-1",
              messageId: MessageId.make("action-message"),
              owner,
              state: "transferred",
              continuationRunId: continuationId,
            },
          ],
        });
        yield* writeRun("held", {
          ...run,
          id: continuationId,
          ordinal: run.ordinal + 1,
          status: "queued",
          queueHeld: true,
        });
        yield* settle("settle-held");
        expect(
          (yield* a.threads.getThreadRecords(threadId, [])).thread.remoteDelegations?.[0]?.stage,
        ).toBe("active");
        const continuationProviderThread = (yield* a.threads.getThreadRecords(threadId, [
          "providerThreads",
        ])).providerThreads.find((thread) => thread.id === run.providerThreadId)!;
        const writeBackgroundRoster = (pending: boolean) =>
          a.sink.write({
            events: [
              {
                id: EventId.make(`action-background-roster:${pending}`),
                type: "provider-thread.updated",
                threadId,
                occurredAt: now,
                payload: {
                  ...continuationProviderThread,
                  pendingBackgroundTasks: pending && background !== undefined ? [background] : [],
                  owedBackgroundResults:
                    background !== undefined && "awaited" in background && background.awaited
                      ? [
                          { taskId: background.taskId, originRunId: continuationId },
                          ...(label === "mixed report text wakes"
                            ? [{ taskId: "other-origin-task", originRunId: run.id }]
                            : []),
                        ]
                      : [],
                },
              },
            ],
          });
        if (background !== undefined) yield* writeBackgroundRoster(true);
        yield* writeRun("final", {
          ...run,
          id: continuationId,
          ordinal: run.ordinal + 1,
          status: "completed",
          startedAt: now,
          completedAt: now,
        });
        yield* settle("settle-final");
        let finalResultId = continuationId;
        if (background !== undefined && "awaited" in background && background.awaited) {
          const waiting = (yield* a.threads.getThreadRecords(threadId, [])).thread
            .remoteDelegations?.[0];
          expect(waiting?.stage).toBe("active");
          expect(waiting?.finalRun).toBeUndefined();
          // The native roster clears before the result wake is admitted.
          // The Action continuation's terminal waiting response is not the result.
          yield* writeBackgroundRoster(false);
          yield* settle("settle-before-background-wake");
          const beforeWake = (yield* a.threads.getThreadRecords(threadId, [])).thread
            .remoteDelegations?.[0];
          expect(beforeWake?.stage).toBe("active");
          expect(beforeWake?.finalRun).toBeUndefined();
          const backgroundResultContinuation = {
            providerThreadId: continuationProviderThread.id,
            originRunId: continuationId,
            taskIds: [background.taskId],
          };
          const wake = {
            type: "message.dispatch" as const,
            commandId: CommandId.make("matching-background-wake"),
            threadId,
            messageId: MessageId.make("background-result-message"),
            text: "Background command completed",
            ...(background.kind === "monitor"
              ? {
                  notification: {
                    source: { kind: "monitor" as const },
                    outcome: "completed" as const,
                    summary: "Monitor finished",
                  },
                }
              : {}),
            attachments: [],
            dispatchMode: { type: "queue_after_active" as const },
            createdBy: "agent" as const,
            creationSource: "provider" as const,
            backgroundResultContinuation,
          };
          if (label !== "cancelled queued wake") {
            const forged = yield* a.orchestrator
              .dispatch({
                ...wake,
                createdBy: "user",
                commandId: CommandId.make("forged-user-wake"),
                messageId: MessageId.make("forged-user-wake"),
              })
              .pipe(Effect.exit);
            expect(Exit.isFailure(forged)).toBe(true);
          } else {
            yield* writeRun("unrelated-active", {
              ...run,
              remoteDelegation: undefined,
              id: RunId.make("unrelated-active"),
              ordinal: run.ordinal + 2,
              status: "running",
              startedAt: now,
              completedAt: null,
            });
          }
          const mismatched = yield* a.orchestrator
            .dispatch({
              ...wake,
              commandId: CommandId.make("mismatched-wake"),
              backgroundResultContinuation: {
                ...backgroundResultContinuation,
                originRunId: run.id,
              },
            })
            .pipe(Effect.exit);
          expect(Exit.isFailure(mismatched)).toBe(true);
          let otherWakeRun: OrchestrationV2Run | undefined;
          if (label === "mixed report text wakes") {
            yield* a.orchestrator.dispatch({
              ...wake,
              commandId: CommandId.make("other-origin-text-wake"),
              messageId: MessageId.make("other-origin-text-wake"),
              creationSource: "server",
              backgroundResultContinuation: {
                ...backgroundResultContinuation,
                originRunId: run.id,
                taskIds: ["other-origin-task"],
              },
            });
            otherWakeRun = (yield* a.threads.getThreadRecords(threadId, ["runs"])).runs.find(
              (entry) => entry.userMessageId === MessageId.make("other-origin-text-wake"),
            )!;
            expect(otherWakeRun.remoteDelegation).toEqual(selector);
          }
          yield* a.orchestrator.dispatch(
            label === "mixed report text wakes" ? { ...wake, creationSource: "server" } : wake,
          );
          const wakeRun = (yield* a.threads.getThreadRecords(threadId, ["runs"])).runs.find(
            (entry) => entry.userMessageId === wake.messageId,
          )!;
          expect(wakeRun.remoteDelegation).toEqual(selector);
          expect(wakeRun.backgroundResultContinuation).toEqual(backgroundResultContinuation);
          if (label === "cancelled queued wake") {
            expect(wakeRun.status).toBe("queued");
            const laterSelector = {
              ...selector,
              delegationId: "later-cancel-independent",
              sourceTaskId: NodeId.make("later-cancel-independent"),
            };
            yield* a.orchestrator.dispatch({
              type: "remote_delegation.prepare",
              commandId: CommandId.make("prepare-later-cancel-independent"),
              threadId,
              association: { ...laterSelector, linkSessionId: "link-a", stage: "prepared" },
            });
            yield* a.orchestrator.dispatch({
              ...activation,
              commandId: CommandId.make("activate-later-cancel-independent"),
              delegation: laterSelector,
              messageId: MessageId.make("later-cancel-independent"),
            });
            const laterRun = (yield* a.threads.getThreadRecords(threadId, ["runs"])).runs.find(
              (entry) => entry.remoteDelegation?.delegationId === laterSelector.delegationId,
            )!;
            yield* a.orchestrator.dispatch({
              type: "queued-run.cancel",
              commandId: CommandId.make("cancel-result-wake"),
              threadId,
              runId: wakeRun.id,
            });
            // The originating run's checkpoint can finish after its queued result is cancelled.
            yield* writeRun("late-origin-finalization", {
              ...run,
              id: continuationId,
              ordinal: run.ordinal + 1,
              status: "completed",
              startedAt: now,
              completedAt: DateTime.add(now, { seconds: 1 }),
            });
            yield* settle("settle-cancelled-result-wake");
            const cancelled = yield* a.threads.getThreadRecords(threadId, ["runs"]);
            expect(
              cancelled.thread.remoteDelegations?.find(
                (entry) => entry.delegationId === selector.delegationId,
              )?.finalRun,
            ).toEqual({
              runId: wakeRun.id,
              status: "cancelled",
            });
            expect(
              cancelled.runs.find((entry) => entry.id === RunId.make("unrelated-active"))?.status,
            ).toBe("running");
            expect(cancelled.runs.find((entry) => entry.id === laterRun.id)?.status).toBe(
              laterRun.status,
            );
            expect(
              cancelled.thread.remoteDelegations?.find(
                (entry) => entry.delegationId === laterSelector.delegationId,
              )?.stage,
            ).toBe("active");
            const replacement = yield* a.orchestrator
              .dispatch({
                ...wake,
                commandId: CommandId.make("replacement-after-cancel"),
                messageId: MessageId.make("replacement-after-cancel"),
              })
              .pipe(Effect.exit);
            expect(Exit.isFailure(replacement)).toBe(true);
            return;
          }
          yield* settle("settle-wake-running");
          expect(
            (yield* a.threads.getThreadRecords(threadId, [])).thread.remoteDelegations?.[0]?.stage,
          ).toBe("active");
          if (otherWakeRun !== undefined) {
            yield* writeRun("other-origin-final", {
              ...otherWakeRun,
              status: "completed",
              startedAt: now,
              completedAt: now,
            });
            yield* settle("settle-one-of-two-results");
            expect(
              (yield* a.threads.getThreadRecords(threadId, [])).thread.remoteDelegations?.[0]
                ?.stage,
            ).toBe("active");
          }
          yield* writeRun("background-final", {
            ...wakeRun,
            status: "completed",
            startedAt: now,
            completedAt: DateTime.add(now, { seconds: 1 }),
          });
          yield* settle("settle-background-final");
          const final = (yield* a.threads.getThreadRecords(threadId, [])).thread
            .remoteDelegations?.[0];
          expect(final?.stage).toBe("settled");
          expect(final?.finalRun?.runId).toBe(wakeRun.id);
          const duplicate = yield* a.orchestrator
            .dispatch({
              ...wake,
              commandId: CommandId.make("duplicate-wake"),
              messageId: MessageId.make("duplicate-wake"),
            })
            .pipe(Effect.exit);
          expect(Exit.isFailure(duplicate)).toBe(true);
          yield* settle("settle-background-again");
          expect(
            (yield* a.threads.getThreadRecords(threadId, [])).thread.remoteDelegations?.[0]
              ?.finalRun?.runId,
          ).toBe(wakeRun.id);
          finalResultId = wakeRun.id;
        }
        expect(
          (yield* a.threads.getThreadRecords(threadId, [])).thread.remoteDelegations?.[0]?.finalRun
            ?.runId,
        ).toBe(finalResultId);
        yield* writeRun("unrelated", {
          ...run,
          remoteDelegation: undefined,
          id: RunId.make("unrelated"),
          ordinal: run.ordinal + 5,
          status: "completed",
          startedAt: now,
          completedAt: now,
        });
        yield* settle("settle-again");
        expect(
          (yield* a.threads.getThreadRecords(threadId, [])).thread.remoteDelegations?.[0]?.finalRun
            ?.runId,
        ).toBe(finalResultId);
        const nextSelector = {
          ...selector,
          sourceTaskId: NodeId.make("foreign-task-next"),
          delegationId: "destination-next",
        };
        yield* a.orchestrator.dispatch({
          type: "remote_delegation.prepare",
          commandId: CommandId.make("prepare-next"),
          threadId,
          association: { ...nextSelector, linkSessionId: "link-a", stage: "prepared" },
        });
        yield* a.orchestrator.dispatch({
          ...activation,
          commandId: CommandId.make("activate-next"),
          delegation: nextSelector,
          messageId: MessageId.make("message-next"),
        });
        const nextRun = (yield* a.threads.getThreadRecords(threadId, ["runs"])).runs.find(
          (run) => run.remoteDelegation?.delegationId === nextSelector.delegationId,
        )!;
        expect(nextRun).toBeDefined();
        yield* a.orchestrator.dispatch({
          type: "remote_delegation.dispose",
          commandId: CommandId.make("stop-old"),
          threadId,
          delegation: selector,
          linkSessionId: "link-a",
        });
        const afterOldStop = yield* a.threads.getThreadRecords(threadId, ["runs"]);
        expect(
          afterOldStop.runs.find((entry) => entry.id === run.id)?.actionObligations?.[0]?.state,
        ).toBe("disposed");
        expect(afterOldStop.runs.find((run) => run.id === nextRun.id)?.status).toBe(nextRun.status);
        expect(
          afterOldStop.thread.remoteDelegations?.find(
            (entry) => entry.delegationId === nextSelector.delegationId,
          )?.stage,
        ).toBe("active");
        expect(
          afterOldStop.thread.remoteDelegations?.find(
            (entry) => entry.delegationId === selector.delegationId,
          )?.stage,
        ).toBe("disposed");
        yield* writeRun("next-held", { ...nextRun, status: "queued", queueHeld: true });
        const providerThread = (yield* a.threads.getThreadRecords(threadId, [
          "providerThreads",
        ])).providerThreads.find((thread) => thread.id === nextRun.providerThreadId)!;
        yield* a.sink.write({
          events: [
            {
              id: EventId.make("unrelated-provider-background"),
              type: "provider-thread.updated",
              threadId,
              occurredAt: now,
              payload: {
                ...providerThread,
                pendingBackgroundTasks: [{ taskId: "unrelated-background", kind: "command" }],
                owedBackgroundResults: [
                  { taskId: "late-disposed-result", originRunId: continuationId },
                ],
              },
            },
          ],
        });
        const lateDisposed = yield* a.orchestrator
          .dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("late-disposed-wake"),
            threadId,
            messageId: MessageId.make("late-disposed-wake"),
            text: "Late native result",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "provider",
            backgroundResultContinuation: {
              providerThreadId: providerThread.id,
              originRunId: continuationId,
              taskIds: ["late-disposed-result"],
            },
          })
          .pipe(Effect.exit);
        expect(Exit.isFailure(lateDisposed)).toBe(true);
        yield* a.orchestrator.dispatch({
          type: "queued-run.cancel",
          commandId: CommandId.make("cancel-next-before-start"),
          threadId,
          runId: nextRun.id,
        });
        expect(
          (yield* a.threads.getThreadRecords(threadId, ["runs"])).runs.find(
            (run) => run.id === nextRun.id,
          )?.startedAt,
        ).toBeNull();
        yield* a.orchestrator.dispatch({
          type: "remote_delegation.settle",
          commandId: CommandId.make("settle-cancelled-next"),
          threadId,
          delegation: nextSelector,
          linkSessionId: "link-a",
        });
        expect(
          (yield* a.threads.getThreadRecords(threadId, [])).thread.remoteDelegations?.find(
            (entry) => entry.delegationId === nextSelector.delegationId,
          ),
        ).toMatchObject({ stage: "settled", finalRun: { runId: nextRun.id, status: "cancelled" } });
        expect(
          (yield* a.threads.getThreadRecords(threadId, ["providerThreads"])).providerThreads.find(
            (thread) => thread.id === nextRun.providerThreadId,
          )?.pendingBackgroundTasks,
        ).toEqual([{ taskId: "unrelated-background", kind: "command" }]);
        yield* a.orchestrator.dispatch({
          type: "remote_delegation.dispose",
          commandId: CommandId.make("stop-next"),
          threadId,
          delegation: nextSelector,
          linkSessionId: "link-a",
        });
        expect(
          (yield* a.threads.getThreadRecords(threadId, ["runs"])).runs.find(
            (run) => run.id === nextRun.id,
          )?.status,
        ).toBe("cancelled");
        yield* writeRun("stale-queue-admission", { ...nextRun, status: "queued", queueHeld: true });
        yield* a.orchestrator.dispatch({
          type: "queue.resume",
          commandId: CommandId.make("resume-disposed"),
          threadId,
        });
        expect(
          (yield* a.threads.getThreadRecords(threadId, ["runs"])).runs.find(
            (run) => run.id === nextRun.id,
          )?.status,
        ).toBe("cancelled");
        // A different link cannot mutate even a full-access association.
        const refused = yield* a.orchestrator
          .dispatch({
            ...activation,
            commandId: CommandId.make("forged-activation"),
            linkSessionId: "link-b",
          })
          .pipe(Effect.flip);
        expect(refused).toBeDefined();
        if (label === "awaited command") {
          const retained = yield* a.threads.getThreadRecords(threadId, ["runs", "providerThreads"]);
          const fresh = {
            ...nextRun,
            id: RunId.make("independent-fresh-background-origin"),
            ordinal: Math.max(...retained.runs.map((row) => row.ordinal)) + 1,
            remoteDelegation: undefined,
            delegatedTaskId: undefined,
            actionObligations: [],
            queueHeld: undefined,
            status: "completed" as const,
            startedAt: now,
            completedAt: now,
          };
          yield* writeRun("independent-fresh-origin", fresh);
          yield* a.sink.write({
            events: [
              {
                id: EventId.make("retained-independent-thread"),
                type: "thread.metadata-updated",
                threadId,
                occurredAt: now,
                payload: {
                  ...retained.thread,
                  lineage: { ...retained.thread.lineage, independent: true },
                },
              },
              {
                id: EventId.make("independent-fresh-background-result"),
                type: "provider-thread.updated",
                threadId,
                occurredAt: now,
                payload: {
                  ...providerThread,
                  pendingBackgroundTasks: [],
                  owedBackgroundResults: [
                    { taskId: "fresh-independent-result", originRunId: fresh.id },
                    { taskId: "former-delegation-result", originRunId: continuationId },
                  ],
                },
              },
            ],
          });
          const resultWake = {
            type: "message.dispatch" as const,
            threadId,
            text: "Actual background result in the retained independent thread",
            attachments: [],
            createdBy: "agent" as const,
            creationSource: "provider" as const,
            dispatchMode: { type: "queue_after_active" as const },
            backgroundResultContinuation: {
              providerThreadId: providerThread.id,
              originRunId: fresh.id,
              taskIds: ["fresh-independent-result"],
            },
          };
          const former = yield* a.orchestrator
            .dispatch({
              ...resultWake,
              commandId: CommandId.make("former-independent-wake"),
              messageId: MessageId.make("former-independent-wake"),
              backgroundResultContinuation: {
                ...resultWake.backgroundResultContinuation,
                originRunId: continuationId,
                taskIds: ["former-delegation-result"],
              },
            })
            .pipe(Effect.exit);
          expect(Exit.isFailure(former)).toBe(true);
          yield* a.orchestrator.dispatch({
            ...resultWake,
            commandId: CommandId.make("fresh-independent-wake"),
            messageId: MessageId.make("fresh-independent-wake"),
          });
          const ordinary = (yield* a.threads.getThreadRecords(threadId, ["runs"])).runs.find(
            (entry) => entry.userMessageId === MessageId.make("fresh-independent-wake"),
          )!;
          expect(ordinary.backgroundResultContinuation).toEqual(
            resultWake.backgroundResultContinuation,
          );
          expect(ordinary.remoteDelegation).toBeUndefined();
          expect(ordinary.delegatedTaskId).toBeUndefined();
        }
      }),
    ),
);

it.effect("refuses an old peer before preparing or launching provider work", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread, false);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const refused = yield* a.call("delegate_task", {
        task: "Owned work",
        target: { environmentId: box.environmentId, projectId: boxProject },
        clientRequestId: "old-peer",
      });
      expect(refused.isError).toBe(true);
      expect(JSON.stringify(refused.content)).toContain(
        "does not support owned remote continuations",
      );
      expect(yield* Ref.get(thread.launched)).toBeNull();
      expect((yield* a.threads.getThreadRecords(parentThreadId, ["subagents"])).subagents).toEqual(
        [],
      );
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([
  { stage: "prepare", cancelled: false, destinationStopped: false, activationTransient: false },
  { stage: "activate", cancelled: false, destinationStopped: false, activationTransient: false },
  { stage: "prepare", cancelled: true, destinationStopped: false, activationTransient: false },
  { stage: "activate", cancelled: true, destinationStopped: false, activationTransient: false },
  { stage: "prepare", cancelled: false, destinationStopped: true, activationTransient: false },
  { stage: "prepare", cancelled: false, destinationStopped: false, activationTransient: true },
] as const)(
  "recovers a lost $stage reply after source restart (cancelled=$cancelled, destinationStopped=$destinationStopped, activationTransient=$activationTransient)",
  ({ stage, cancelled, destinationStopped, activationTransient }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
        const escaped = yield* Deferred.make<void>();
        yield* Ref.set(
          stage === "prepare" ? thread.afterLaunch : thread.afterActivate,
          Deferred.succeed(escaped, undefined).pipe(Effect.andThen(Effect.never)),
        );
        const original = yield* Effect.scoped(
          Effect.gen(function* () {
            const a = yield* makeLaptop(database, offers, linking);
            // Real HTTP setup must let its transient probe retry advance.
            yield* linkTo(a.links, b, "full-access").pipe(TestClock.withLive);
            yield* seedParent(a);
            const receipt = yield* a.remote.delegate(
              parentScope as McpInvocationContext.McpThreadInvocationScope,
              {
                task: "Crash-safe work",
                target: { environmentId: box.environmentId, projectId: boxProject },
                clientRequestId: "lost-reply",
              },
              { parentRunId },
            );
            yield* Deferred.await(escaped);
            const task = (yield* a.threads.getThreadRecords(parentThreadId, ["subagents"]))
              .subagents[0]!;
            expect(task.id).toBe(receipt.taskId);
            expect(task.remoteLaunch?.stage).toBe(stage === "prepare" ? "preparing" : "prepared");
            expect(task.result).toBeNull();
            if (stage === "prepare") expect(yield* Ref.get(thread.message)).toBeNull();
            if (destinationStopped) {
              const destinationThreadId = yield* Ref.get(thread.launched);
              expect(destinationThreadId).not.toBeNull();
              yield* a.forwarding.interruptThread(parentScope, box.environmentId, {
                threadId: destinationThreadId!,
                stop: true,
                clientRequestId: "stop-prepared-destination",
              });
            }
            if (cancelled)
              yield* a.remote.cancel(
                parentScope as McpInvocationContext.McpThreadInvocationScope,
                task,
                { reason: "Cancelled before restart" },
              );

            return { taskId: receipt.taskId, threadId: yield* Ref.get(thread.launched) };
          }),
        );
        yield* Ref.set(thread.afterLaunch, Effect.void);
        yield* Ref.set(thread.afterActivate, Effect.void);
        yield* Ref.set(thread.activationFailure, activationTransient);
        const retries = yield* steppedRetries;
        const a = yield* makeLaptop(database, offers, linking).pipe(
          Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
        );
        yield* a.remote.start();
        if (destinationStopped) {
          const outcome = yield* Effect.raceFirst(
            taskResult(a, original.taskId).pipe(
              Effect.map((task) => ({ kind: "final" as const, task })),
            ),
            Queue.take(retries.failed).pipe(Effect.as({ kind: "retry" as const })),
          );
          expect(outcome.kind).toBe("final");
          if (outcome.kind !== "final") return;
          expect(outcome.task).toMatchObject({
            status: "cancelled",
            remoteChild: { stoppedThere: true },
          });
          expect(yield* Ref.get(thread.activationPrompts)).toEqual([]);
          expect(yield* a.projections.getOpenRemoteDelegatedTasks).toEqual([]);
          return;
        }
        if (activationTransient) {
          yield* Deferred.await(thread.preparedWaitStarted);
          yield* TestClock.adjust("1 millis");
          yield* Queue.take(retries.failed);
          const pending = (yield* a.threads.getThreadRecords(parentThreadId, ["subagents"]))
            .subagents[0]!;
          expect(pending.remoteLaunch?.stage).toBe("prepared");
          expect(pending.result).toBeNull();
          expect(yield* Ref.get(thread.activationPrompts)).toEqual([]);
          yield* Queue.offer(retries.retry, undefined);
        }
        if (cancelled) {
          const stopped = yield* stoppedThere(a, original.taskId, null);
          expect(stopped).toMatchObject({
            status: "cancelled",
            result: "Cancelled: Cancelled before restart",
          });
          expect(yield* Ref.get(thread.activationPrompts)).toEqual(
            stage === "prepare" ? [] : ["Crash-safe work"],
          );
          expect(yield* a.projections.getOpenRemoteDelegatedTasks).toEqual([]);
          return;
        }

        yield* a.threads
          .streamStoredEventsFrom({
            threadId: parentThreadId,
            afterSequence: 0,
            eventType: "subagent.updated",
          })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "subagent.updated" &&
                stored.event.payload.id === original.taskId &&
                stored.event.payload.remoteLaunch?.stage === "active",
            ),
            Stream.runHead,
          );
        const task = (yield* a.threads.getThreadRecords(parentThreadId, ["subagents"]))
          .subagents[0]!;
        expect(task.remoteChild?.threadId).toBe(original.threadId);
        expect(yield* Ref.get(thread.activationPrompts)).toEqual(["Crash-safe work"]);
        expect(task.result).toBeNull();
        yield* Ref.set(thread.reply, "Actual final answer.");
        yield* SubscriptionRef.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        expect(yield* taskResult(a, task.id)).toMatchObject({
          id: original.taskId,
          status: "completed",
          result: "Actual final answer.",
        });
        expect(yield* a.projections.getOpenRemoteDelegatedTasks).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each(["stop", "archive"] as const)(
  "a local %s tombstones remote ownership",
  (operation) =>
    Effect.scoped(
      Effect.gen(function* () {
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const a = yield* makeLaptop(database, offers);
        const threadId = ThreadId.make(`local-${operation}`);
        const selector = {
          parentEnvironmentId: laptop.environmentId,
          parentThreadId,
          sourceTaskId: NodeId.make(`task-${operation}`),
          delegationId: `association-${operation}`,
        };
        yield* a.orchestrator.dispatch({
          type: "remote_delegation.prepare",
          commandId: CommandId.make(`prepare-${operation}`),
          threadId,
          association: { ...selector, linkSessionId: "peer-a", stage: "prepared" },
          creation: {
            projectId: boxProject,
            title: "Remote work",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            linkOrigin: { sessionId: "peer-a", label: "Peer", access: "full-access" },
            createdBy: "agent",
            creationSource: "mcp",
          },
        });
        const commandId = CommandId.make(`local-${operation}`);
        yield* a.orchestrator.dispatch({
          type: operation === "stop" ? "thread.stop" : "thread.archive",
          commandId,
          threadId,
        });
        if (operation === "archive")
          yield* a.orchestrator.dispatch({
            type: "thread.archive.complete",
            commandId: CommandId.make("archive-complete"),
            threadId,
            requestId: commandId,
          });
        expect(
          (yield* a.threads.getThreadRecords(threadId, [])).thread.remoteDelegations?.[0]?.stage,
        ).toBe("disposed");
        const refused = yield* a.orchestrator
          .dispatch({
            type: "remote_delegation.activate",
            commandId: CommandId.make(`late-${operation}`),
            threadId,
            delegation: selector,
            linkSessionId: "peer-a",
            messageId: MessageId.make("late"),
            text: "Stale prompt",
          })
          .pipe(Effect.flip);
        expect(refused).toBeDefined();
        expect((yield* a.threads.getThreadRecords(threadId, ["runs"])).runs).toEqual([]);
        const waited = yield* a.call(
          "t3_thread_wait",
          { threadId, delegation: selector, timeoutMs: 1 },
          {
            ...parentScope,
            thread: undefined,
            client: { sessionId: "peer-a", label: "Peer", access: "full-access", linked: true },
          },
        );
        expect(waited.isError, JSON.stringify(waited.content)).toBe(false);
        expect(waited.structuredContent).toMatchObject({
          delegationOutcome: "disposed",
          timedOut: false,
        });
      }),
    ),
);

it.effect("a later owned remote round gets a new task and its own final answer", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const first = yield* delegateToBox(a);
      yield* Ref.set(thread.reply, "First answer.");
      yield* SubscriptionRef.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      expect((yield* taskResult(a, first.taskId))?.result).toBe("First answer.");
      yield* SubscriptionRef.set(thread.status, "running");
      const sent = yield* a.call("t3_thread_send", {
        environmentId: box.environmentId,
        threadId: first.remoteChild.threadId,
        message: "Next round",
        clientRequestId: "next-round",
      });
      expect(sent.isError, JSON.stringify(sent.content)).toBe(false);
      const receipt = sent.structuredContent as {
        taskId: NodeId;
        runId: RunId;
        messageId: MessageId;
      };
      expect(receipt.taskId).toBeDefined();
      expect(receipt.taskId).not.toBe(first.taskId);
      expect(receipt.runId).toBe(boxLaterRunId);
      const second = (yield* a.threads.getThreadRecords(parentThreadId, [
        "subagents",
      ])).subagents.find((task) => task.id === receipt.taskId)!;
      expect(second.result).toBeNull();
      expect(second.remoteChild?.delegation?.sourceTaskId).toBe(receipt.taskId);
      expect(second.remoteChild?.activationMessageId).toBe(receipt.messageId);
      yield* Ref.set(thread.laterReply, "Second answer.");
      yield* SubscriptionRef.set(thread.status, "completed");
      expect((yield* taskResult(a, receipt.taskId))?.result).toBe("Second answer.");
      const retry = yield* a.call("t3_thread_send", {
        environmentId: box.environmentId,
        threadId: first.remoteChild.threadId,
        message: "Next round",
        clientRequestId: "next-round",
      });
      expect(retry.structuredContent).toMatchObject({
        taskId: receipt.taskId,
        runId: receipt.runId,
        messageId: receipt.messageId,
      });
      expect(yield* Ref.get(thread.activationPrompts)).toEqual([
        "Run the full suite on the box.",
        "Next round",
      ]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
