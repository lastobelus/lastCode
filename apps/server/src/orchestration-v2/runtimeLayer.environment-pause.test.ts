import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { CommandId, EventId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { PullRequestDetail } from "@t3tools/contracts/pullRequest";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as EnvironmentPause from "../environment/EnvironmentPause.ts";
import * as McpSessionRegistryTestkit from "../mcp/McpSessionRegistry.testkit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ModelManifest from "../provider/ModelManifest.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import { makePausedEnvironment } from "./EnvironmentAutomation.testkit.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderRuntimeRecoveryService from "./ProviderRuntimeRecoveryService.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderTurnStartServiceTestkit from "../../testkit/ProviderTurnStartFixtures.ts";
import * as PullRequestWatchReactor from "./PullRequestWatchReactor.ts";
import * as AgentPullRequestEnds from "./AgentPullRequestEnds.ts";
import * as RuntimeLayer from "./runtimeLayer.ts";
import * as LastCodeRuntimeTestkit from "./runtimeLayer.lastcode.testkit.ts";

const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;

const driver = ProviderDriverKind.make("codex");
const orchestrationAdapter = {
  instanceId: modelSelection.instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("pause tests do not launch providers"),
} as ProviderAdapter.ProviderAdapter["Service"];
const providerInstance = {
  instanceId: modelSelection.instanceId,
  driverKind: driver,
  continuationIdentity: {
    driverKind: driver,
    continuationKey: "codex:test",
  },
  displayName: "Codex test",
  enabled: true,
  snapshot: { getSnapshot: Effect.succeed({}) } as unknown as ProviderInstance["snapshot"],
  orchestrationAdapter,
  textGeneration: {} as ProviderInstance["textGeneration"],
} satisfies ProviderInstance;

const layerProviders = Layer.merge(
  ModelManifest.layerTest,
  Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
    getInstance: (id) =>
      Effect.succeed(id === providerInstance.instanceId ? providerInstance : undefined),
    listInstances: Effect.succeed([providerInstance]),
    listUnavailable: Effect.succeed([]),
    streamChanges: Stream.empty,
    subscribeChanges: Effect.never,
  }),
);

const layerTest = Layer.mergeAll(
  RuntimeLayer.layer,
  ProjectStore.layer,
  EffectOutbox.layer,
  AgentPullRequestEnds.layer,
).pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provide(
    Layer.mergeAll(
      LastCodeRuntimeTestkit.layerDependencies,
      McpProviderSessions.layer,
      McpSessionRegistryTestkit.layer,
      Layer.mock(CheckpointStore.CheckpointStore)({}),
      Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
        resolveLink: () => Effect.die("unused title link"),
      }),
      ProviderTurnStartServiceTestkit.layer,
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-runtime-layer-pause-" }),
      ServerSettings.layerTest(),
      layerProviders,
    ),
  ),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer)),
);

const watchedPullRequestDetail = (input: {
  readonly projectId: ProjectId;
  readonly number: number;
  readonly at: string;
}): PullRequestDetail => ({
  provider: SourceControlProviderKind.make("github"),
  capabilities: {
    diff: true,
    comment: true,
    actions: [],
    mergeMethods: [],
    search: false,
    checksAlwaysReport: true,
    review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
    reviewers: { request: false, listCandidates: false },
  },
  viewerPermissions: {
    actions: [],
    comment: true,
    resolve: true,
    verdicts: [],
    requestReviewers: false,
  },
  projectId: input.projectId,
  projectTitle: "Watch wake",
  workspaceRoot: "/workspace/watch",
  repository: "pingdotgg/t3code",
  number: input.number,
  title: "Watched pull request",
  body: "",
  url: `https://github.com/pingdotgg/t3code/pull/${input.number}`,
  author: { login: "agent-user", name: null, avatarUrl: null },
  state: "open",
  isDraft: false,
  mergeability: "mergeable",
  additions: 1,
  deletions: 0,
  changedFiles: 1,
  headBranch: "feature",
  headSha: "abc1234def",
  baseBranch: "main",
  createdAt: input.at,
  updatedAt: input.at,
  mergedAt: null,
  closedAt: null,
  reviewers: [],
  labels: [],
  checks: [{ name: "lint", status: "failure", description: null, url: null }],
  mergeCapabilities: { merge: true, squash: true, rebase: true },
  viewer: "agent-user",
});

const seedProject = (input: {
  readonly projectId: ProjectId;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly defaultModelSelection: ModelSelection | null;
  readonly createdAt: string;
}) =>
  Effect.flatMap(ProjectStore.ProjectStoreV2, (projects) =>
    projects.apply({
      sequence: 0,
      eventId: EventId.make(`seed:${input.projectId}`),
      aggregateKind: "project",
      aggregateId: input.projectId,
      occurredAt: input.createdAt,
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId: input.projectId,
        title: input.title,
        workspaceRoot: input.workspaceRoot,
        defaultModelSelection: input.defaultModelSelection,
        scripts: [],
        createdAt: input.createdAt,
        updatedAt: input.createdAt,
      },
    }),
  );

it.effect.each(
  (["queued", "starting"] as const).flatMap((scenario) =>
    (["notification", "restart", "usage-limit"] as const).map((wake) => ({ scenario, wake })),
  ),
)(
  "holds a $scenario $wake automatic wake through server recovery and releases it once after Resume",
  ({ scenario, wake }) =>
    Effect.gen(function* () {
      const pause = yield* makePausedEnvironment;
      if (scenario === "starting") yield* Ref.set(pause.state, null);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const id = ThreadId.make(`environment-pause-${scenario}-${wake}`);
        const messageId = MessageId.make(
          wake === "restart"
            ? `message:restart-continuation:${id}`
            : wake === "usage-limit"
              ? `limit-resume:${id}:request`
              : `${id}:notification`,
        );
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`${id}:create`),
          threadId: id,
          projectId: ProjectId.make(`${id}:project`),
          title: "Paused notification",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: process.cwd(),
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`${id}:notification`),
          threadId: id,
          messageId,
          text: "Checks finished",
          attachments: [],
          createdBy: "agent",
          creationSource: "server",
          dispatchMode: { type: "queue_after_active" },
          notification: {
            source: { kind: "monitor" },
            outcome: "updated",
            summary: "Checks finished",
          },
        });
        if (wake !== "notification") {
          const sql = yield* SqlClient.SqlClient;
          // Restore the durable message shape emitted by these automatic sources,
          // independently of the effect that may already have admitted its run.
          yield* sql`UPDATE orchestration_v2_projection_messages
            SET payload_json = json_set(json_remove(payload_json, '$.notification'),
              '$.createdBy', ${wake === "restart" ? "agent" : "user"})
            WHERE thread_id = ${id} AND message_id = ${messageId}`;
        }
        yield* pause.pause;
        yield* orchestrator.dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make(`${id}:watch`),
          threadId: id,
          host: "github.com",
          repository: "pingdotgg/t3code",
          number: 9,
          watching: true,
          quietTimeoutMinutes: null,
          link: { url: "https://github.com/pingdotgg/t3code/pull/9", source: "agent" },
        });
        yield* orchestrator.dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make(`${id}:unwatch`),
          threadId: id,
          host: "github.com",
          repository: "pingdotgg/t3code",
          number: 9,
          watching: false,
        });
        assert.isUndefined((yield* orchestrator.getThreadShell(id))?.pullRequests?.[0]?.watch);
        const before = yield* orchestrator.getThreadProjection(id);
        const run = before.runs[0]!;
        assert.equal(run.status, scenario);
        assert.deepEqual(yield* outbox.deferredAutomaticExecution, [
          { threadId: id, runId: run.id },
        ]);
        if (scenario === "starting") {
          // A pause committed while the SQL claim was in flight must win before
          // execution, without consuming a delivery attempt.
          yield* pause.resume;
          const claimed = Option.getOrThrow(
            yield* outbox.claimNext({ workerId: "claim-race-fixture" }),
          );
          yield* pause.pause;
          assert.isTrue(
            yield* outbox.deferIfEnvironmentPaused({
              effectId: claimed.id,
              workerId: "claim-race-fixture",
            }),
          );
          yield* outbox.clearCancellation(claimed.id);
          const held = Option.getOrThrow(yield* outbox.get(claimed.id));
          assert.equal(held.status, "pending");
          assert.equal(held.attemptCount, 0);
        }
        if (scenario === "queued") {
          yield* orchestrator.resumeQueuedRuns;
          assert.equal((yield* orchestrator.getThreadProjection(id)).runs[0]?.status, "queued");
          assert.equal(before.turnItems.length, 0);
        }
        const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
        yield* recovery.prepareForShutdown;
        yield* recovery.reconcile("shutdown");
        yield* recovery.recover;
        const recoveredRun = (yield* orchestrator.getThreadProjection(id)).runs[0]!;
        assert.equal(recoveredRun.status, scenario);
        assert.notEqual(recoveredRun.queueHeld, true);
        assert.deepEqual(yield* outbox.deferredAutomaticExecution, [
          { threadId: id, runId: run.id },
        ]);
        const executions: EffectOutbox.OrchestrationEffectV2[] = [];
        const workerLayer = EffectWorker.layerWithOptions({
          workerId: "pause-fixture-worker",
        }).pipe(
          Layer.provide(
            Layer.merge(
              Layer.succeed(EffectOutbox.EffectOutboxV2, outbox),
              Layer.succeed(EffectWorker.OrchestrationEffectExecutorV2, {
                execute: (effect) =>
                  Effect.sync(() => {
                    executions.push(effect);
                  }),
              }),
            ),
          ),
          Layer.provide(pause.layer),
        );
        yield* outbox.enqueue([
          {
            id: `${id}:cleanup`,
            commandId: CommandId.make(`${id}:cleanup`),
            threadId: id,
            request: { type: "terminal.cleanup" },
          },
        ]);
        yield* Effect.gen(function* () {
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          yield* worker.drain();
          assert.deepEqual(
            executions.map((effect) => effect.request.type),
            ["terminal.cleanup"],
          );
          assert.deepEqual(yield* outbox.pendingExecution, []);
          const automatic = yield* outbox.listByCommandId(CommandId.make(`${id}:notification`));
          assert.isTrue(
            automatic.every((effect) => effect.status === "pending" && effect.attemptCount === 0),
          );
          assert.isTrue(Option.isNone(yield* outbox.nextClaimableAt()));
          yield* pause.resume;
          yield* orchestrator.resumeQueuedRuns;
          yield* orchestrator.resumeQueuedRuns;
          yield* worker.drain();
          yield* worker.drain();
          assert.equal(
            executions.filter((effect) => effect.request.type === "provider-turn.start").length,
            1,
          );
          const after = yield* orchestrator.getThreadProjection(id);
          assert.equal(after.runs.length, 1);
          assert.equal(after.messages.length, 1);
          assert.equal(after.messages[0]?.id, messageId);
        }).pipe(Effect.provide(workerLayer));
      }).pipe(Effect.provide(layerTest.pipe(Layer.provide(pause.layer))));
    }),
);

it.effect("suspends PR polling while paused without advancing its watch", () =>
  Effect.gen(function* () {
    const pause = yield* makePausedEnvironment;
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("environment-pause-pr-watch");
      const projectId = ProjectId.make("environment-pause-pr-watch-project");
      yield* seedProject({
        projectId,
        title: "Watch",
        workspaceRoot: "/workspace/watch",
        defaultModelSelection: null,
        createdAt: "2026-10-01T00:00:00.000Z",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`${threadId}:create`),
        threadId,
        projectId,
        title: "Paused PR watch",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: process.cwd(),
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make(`${threadId}:watch`),
        threadId,
        host: "github.com",
        repository: "pingdotgg/t3code",
        number: 9,
        watching: true,
        quietTimeoutMinutes: 45,
        link: { url: "https://github.com/pingdotgg/t3code/pull/9", source: "agent" },
      });
      const watchedShell = yield* orchestrator.getThreadShell(threadId);
      const before = watchedShell?.pullRequests;
      assert.deepEqual(watchedShell?.pendingBackgroundTasks, [
        {
          taskId: "pull-request-watch:github.com/pingdotgg/t3code#9",
          description: "Watching pull request #9",
          kind: "monitor",
          awaited: true,
        },
      ]);
      yield* Ref.set(pause.state, null);
      const environment = yield* Effect.gen(function* () {
        const environment = yield* EnvironmentPause.EnvironmentPause;
        assert.equal((yield* environment.status).activeThreadCount, 1);
        const paused = yield* environment.start;
        assert.isTrue(paused.quiet);
        assert.equal(paused.activeThreadCount, 0);
        assert.isEmpty(paused.blockers);
        assert.isEmpty(paused.session?.targets ?? []);
        assert.deepEqual((yield* orchestrator.getThreadShell(threadId))?.pullRequests, before);
        return environment;
      }).pipe(
        Effect.provide(
          EnvironmentPause.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                NodeServices.layer,
                NodeCrypto.layer,
                ServerSettings.layerTest({ environmentPauseEnabled: true }),
                Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
                  pendingExecution: Effect.succeed([]),
                }),
                Layer.mock(TerminalManager.TerminalManager)({
                  refreshMetadata: Effect.succeed([]),
                }),
                pause.layer,
              ),
            ),
          ),
        ),
      );
      let reads = 0;
      const detail = watchedPullRequestDetail({
        projectId,
        number: 9,
        at: "2026-10-01T00:00:00.000Z",
      });
      const reactor = yield* PullRequestWatchReactor.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            Layer.mock(PullRequestService.PullRequestService)({
              pollsChecks: () => false,
              withSharedProjectReads: (effect) => effect,
              watchFingerprint: () => Effect.succeed(null),
              detail: () =>
                Effect.sync(() => {
                  reads += 1;
                  return detail;
                }),
              activity: () =>
                Effect.succeed({
                  comments: [],
                  commentCount: 0,
                  commits: [],
                  reviewThreads: [],
                  commentsTruncated: false,
                  reviewThreadsTruncated: false,
                }),
            }),
            pause.layer,
          ),
        ),
      );
      yield* TestClock.adjust("1 hour");
      yield* reactor.sweep;
      yield* reactor.sweep;
      assert.equal(reads, 0);
      assert.deepEqual((yield* orchestrator.getThreadShell(threadId))?.pullRequests, before);
      assert.equal((yield* orchestrator.getThreadRecords(threadId, ["runs"])).runs.length, 0);
      yield* environment.resume;
      yield* reactor.sweep;
      assert.equal(reads, 1);
      assert.equal(
        (yield* orchestrator.getThreadRecords(threadId, ["messages"])).messages.length,
        1,
      );
      yield* reactor.sweep;
      assert.equal(
        (yield* orchestrator.getThreadRecords(threadId, ["messages"])).messages.length,
        1,
      );
    }).pipe(Effect.provide(layerTest.pipe(Layer.provide(pause.layer))));
  }),
);
