import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderTurnId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as EventStore from "./EventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import { OrchestrationEffectRequestV2 } from "./EffectOutbox.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { DispatchModeLimit } from "./DispatchModeLimit.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("Runs here never reach a provider"),
} as ProviderAdapter.ProviderAdapter["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = ThreadManagementService.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      layerDatabase,
      ProjectionStore.layer.pipe(
        Layer.provide(NodeCrypto.layerDigest),
        Layer.provide(layerDatabase),
      ),
      EventStore.layer.pipe(Layer.provide(layerDatabase)),
      EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
      ProviderReplayHarness.layerWithRegistry(
        { name: "thread-stop" },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        { databaseLayer: layerDatabase, runEffectWorker: false, runContinuationWorker: false },
      ),
    ),
  ),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
);
const decodeEffectRequest = Schema.decodeUnknownSync(
  Schema.fromJsonString(OrchestrationEffectRequestV2),
);

const pullRequest = (number: number) => ({
  host: "github.com",
  repository: "pingdotgg/t3code",
  number,
});

const createWatchingThread = (threadId: ThreadId, number: number) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId: ProjectId.make("project:thread-stop"),
      title: threadId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* watch(threadId, number);
  });

const watch = (threadId: ThreadId, number: number) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.pull-request.watch",
      commandId: CommandId.make(`watch:${threadId}:${number}`),
      threadId,
      ...pullRequest(number),
      watching: true,
      link: { url: `https://github.com/pingdotgg/t3code/pull/${number}`, source: "agent" },
    });
  });

const send = (threadId: ThreadId, text: string, type: "start_immediately" | "queue_after_active") =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`send:${threadId}:${text}`),
      threadId,
      messageId: MessageId.make(`message:${threadId}:${text}`),
      text,
      attachments: [],
      dispatchMode: { type },
      createdBy: "user",
      creationSource: "web",
    });
  });

const delegate = (parentThreadId: ThreadId, task: string) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs.at(-1)!;
    yield* orchestrator.dispatch({
      type: "delegated_task.request",
      commandId: CommandId.make(`delegate:${task}`),
      parentThreadId,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId!,
      task,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      completionWake: "always",
      createdBy: "agent",
      creationSource: "mcp",
    });
    const projection = yield* orchestrator.getThreadProjection(parentThreadId);
    return projection.subagents.find((candidate) => candidate.prompt === task)!.childThreadId!;
  });

const threadState = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projection = yield* orchestrator.getThreadProjection(threadId);
    return {
      runs: projection.runs.map((run) => `${run.status}${run.queueHeld === true ? ":held" : ""}`),
      watched: (projection.thread.pullRequests ?? [])
        .filter((link) => link.watch !== undefined)
        .map((link) => link.number),
    };
  });

it.effect.each([false, true])(
  "remote disposal stops terminal owned work without stopping a later round (later=%s)",
  (laterRound) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("thread:remote-nested-stop");
      const now = yield* DateTime.now;
      yield* createWatchingThread(threadId, 601);
      const thread = (yield* orchestrator.getThreadProjection(threadId)).thread;
      const selector = {
        parentEnvironmentId: EnvironmentId.make("environment:parent"),
        parentThreadId: ThreadId.make("foreign-parent"),
        sourceTaskId: NodeId.make("foreign-task"),
        delegationId: "remote-owned-round",
      };
      yield* projections.apply({
        id: EventId.make("remote-nested-association"),
        type: "thread.metadata-updated",
        threadId,
        occurredAt: now,
        payload: {
          ...thread,
          linkOrigin: { sessionId: "peer-session", label: "Peer" },
          remoteDelegations: [{ ...selector, linkSessionId: "peer-session", stage: "active" }],
        },
      });
      yield* send(threadId, "old run", "start_immediately");
      const ownedRun = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
      yield* projections.apply({
        id: EventId.make("remote-run-owner"),
        type: "run.updated",
        threadId,
        runId: ownedRun.id,
        occurredAt: now,
        payload: { ...ownedRun, remoteDelegation: selector },
      });
      const child = yield* delegate(threadId, "old owned nested task");
      const grandchild = yield* delegate(child, "owned grandchild");
      const ownedTask = (yield* orchestrator.getThreadProjection(threadId)).subagents.find(
        (task) => task.childThreadId === child,
      )!;
      yield* projections.apply({
        id: EventId.make("remote-run-ended"),
        type: "run.updated",
        threadId,
        runId: ownedRun.id,
        occurredAt: now,
        payload: {
          ...ownedRun,
          remoteDelegation: selector,
          status: "completed",
          startedAt: now,
          completedAt: now,
        },
      });
      const providerTurnId = ProviderTurnId.make("turn:remote-owned-background");
      yield* projections.apply({
        id: EventId.make("remote-owned-provider-turn"),
        type: "provider-turn.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: providerTurnId,
          providerThreadId: ownedRun.providerThreadId!,
          nodeId: ownedRun.rootNodeId!,
          runAttemptId: ownedRun.activeAttemptId!,
          nativeTurnRef: null,
          ordinal: 1,
          status: "completed",
          startedAt: now,
          completedAt: now,
        },
      });
      const backgroundId = TurnItemId.make("item:remote-owned-background");
      yield* projections.apply({
        id: EventId.make("remote-owned-background"),
        type: "turn-item.updated",
        threadId,
        runId: ownedRun.id,
        occurredAt: now,
        payload: {
          id: backgroundId,
          threadId,
          runId: ownedRun.id,
          nodeId: ownedRun.rootNodeId,
          providerThreadId: ownedRun.providerThreadId,
          providerTurnId,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 10,
          type: "command_execution",
          status: "running",
          title: "Owned background command",
          input: "node job.js",
          startedAt: now,
          completedAt: null,
          updatedAt: now,
        },
      });
      let unrelated: ThreadId | undefined;
      if (laterRound) {
        yield* send(threadId, "unrelated later run", "start_immediately");
        unrelated = yield* delegate(threadId, "unrelated nested task");
      }
      const before = unrelated === undefined ? undefined : yield* threadState(unrelated);
      const commandId = CommandId.make("dispose-remote-nested");
      yield* orchestrator.dispatch({
        type: "remote_delegation.dispose",
        commandId,
        threadId,
        delegation: selector,
        linkSessionId: "peer-session",
      });
      const effects = yield* sql<{
        readonly request_json: string;
      }>`SELECT payload_json AS request_json FROM orchestration_v2_effect_outbox WHERE command_id=${commandId} AND effect_type='delegated-tasks.stop'`;
      assert.lengthOf(effects, 1);
      const request = decodeEffectRequest(effects[0]!.request_json);
      assert.equal(request.type, "delegated-tasks.stop");
      if (request.type !== "delegated-tasks.stop") return;
      assert.deepEqual(request.taskIds, [ownedTask.id]);
      yield* threads.stopDelegatedTasks({ threadId, commandId, taskIds: request.taskIds! });
      assert.deepEqual((yield* threadState(child)).runs, ["interrupted"]);
      assert.deepEqual((yield* threadState(grandchild)).runs, ["interrupted"]);
      if (unrelated !== undefined) assert.deepEqual(yield* threadState(unrelated), before);
      const stopped = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(
        stopped.turnItems.find((item) => item.id === backgroundId)?.status,
        laterRound ? "running" : "interrupted",
      );
      assert.equal(
        stopped.turnItems.some(
          (item) => item.type === "run_interrupt_request" && item.runId === ownedRun.id,
        ),
        !laterRound,
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  "waiting",
  "transferred-active",
  "transferred-ended",
  "transferred-waiting-command",
  "transferred-waiting-native",
  "waiting-runtime-limit",
  "waiting-interaction-limit",
] as const)(
  "owned PR watch cancellation stops exact descendants without stopping another round (%s)",
  (state) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const parentThreadId = ThreadId.make("thread:watch-cancel-parent");
      yield* createWatchingThread(parentThreadId, 602);
      yield* send(parentThreadId, "parent", "start_immediately");
      const threadId = yield* delegate(parentThreadId, "owned PR watch task");
      const task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
        (row) => row.childThreadId === threadId,
      )!;
      const source = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      const sourceChild = yield* delegate(threadId, "source nested task");
      const grandchild = yield* delegate(sourceChild, "owned grandchild");
      const owner = {
        parentEnvironmentId: EnvironmentId.make("environment:local"),
        parentThreadId,
        taskId: task.id,
        sourceRunId: source.id,
      };
      const obligation = {
        generation: "owned-cancellation",
        key: { host: "github.com", repository: "example/project", number: 602 },
        sourceAttemptId: source.activeAttemptId!,
        owner,
        state: "active" as const,
      };
      yield* projections.apply({
        id: EventId.make("watch-cancel-source-ended"),
        type: "run.updated",
        threadId,
        runId: source.id,
        occurredAt: now,
        payload: {
          ...source,
          status: "completed",
          completedAt: now,
          pullRequestWatchObligations: [obligation],
        },
      });
      const ownedChildren = [sourceChild, grandchild];
      const hasBackground =
        state === "transferred-waiting-command" || state === "transferred-waiting-native";
      const backgroundId = TurnItemId.make("item:watch-continuation-background");
      if (state.startsWith("transferred")) {
        yield* send(threadId, "PR-watch continuation", "start_immediately");
        const continuation = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
        yield* projections.apply({
          id: EventId.make("watch-cancel-source-transferred"),
          type: "run.updated",
          threadId,
          runId: source.id,
          occurredAt: now,
          payload: {
            ...source,
            status: "completed",
            completedAt: now,
            pullRequestWatchObligations: [{ ...obligation, state: "ended" }],
          },
        });
        yield* projections.apply({
          id: EventId.make("watch-cancel-continuation-owner"),
          type: "run.updated",
          threadId,
          runId: continuation.id,
          occurredAt: now,
          payload: {
            ...continuation,
            delegatedTaskId: task.id,
            pullRequestWatchContinuation: {
              generation: obligation.generation,
              owner,
              messageId: continuation.userMessageId,
            },
          },
        });
        ownedChildren.push(yield* delegate(threadId, "continuation nested task"));
        if (hasBackground) {
          const providerTurnId = ProviderTurnId.make("turn:watch-continuation-background");
          yield* projections.apply({
            id: EventId.make("watch-continuation-background-turn"),
            type: "provider-turn.updated",
            threadId,
            occurredAt: now,
            payload: {
              id: providerTurnId,
              providerThreadId: continuation.providerThreadId!,
              nodeId: continuation.rootNodeId!,
              runAttemptId: continuation.activeAttemptId!,
              nativeTurnRef: null,
              ordinal: 1,
              status: "completed",
              startedAt: now,
              completedAt: now,
            },
          });
          const item =
            state === "transferred-waiting-native"
              ? (yield* orchestrator.getThreadProjection(threadId)).turnItems.find(
                  (row) => row.type === "subagent" && row.runId === continuation.id,
                )!
              : undefined;
          yield* projections.apply({
            id: EventId.make("watch-continuation-background-item"),
            type: "turn-item.updated",
            threadId,
            runId: continuation.id,
            occurredAt: now,
            payload: {
              ...(item?.type === "subagent"
                ? {
                    ...item,
                    origin: "provider_native" as const,
                    subagentId: NodeId.make("native-background-task"),
                    childThreadId: null,
                  }
                : { type: "command_execution" as const, input: "node task.js", ordinal: 50 }),
              id: backgroundId,
              threadId,
              runId: continuation.id,
              nodeId: continuation.rootNodeId,
              providerThreadId: continuation.providerThreadId,
              providerTurnId,
              nativeItemRef: null,
              parentItemId: null,
              status: "running",
              title: "Owned background work",
              startedAt: now,
              completedAt: null,
              updatedAt: now,
            },
          });
        }
        if (state === "transferred-ended" || hasBackground) {
          yield* projections.apply({
            id: EventId.make("watch-cancel-continuation-ended"),
            type: "run.updated",
            threadId,
            runId: continuation.id,
            occurredAt: now,
            payload: {
              ...continuation,
              delegatedTaskId: task.id,
              status: hasBackground ? "waiting" : "completed",
              startedAt: now,
              completedAt: hasBackground ? null : now,
            },
          });
        }
      }
      let unrelated: ThreadId | undefined;
      if (state !== "transferred-active" && !hasBackground) {
        yield* send(threadId, "unrelated round", "start_immediately");
        unrelated = yield* delegate(threadId, "unrelated nested task");
      }
      if (hasBackground) yield* send(threadId, "unrelated queued round", "queue_after_active");
      const before = yield* orchestrator.getThreadProjection(threadId);
      const unrelatedBefore = unrelated === undefined ? undefined : yield* threadState(unrelated);
      const ownedRunIds = new Set(
        before.runs.filter((run) => run.delegatedTaskId === task.id).map((run) => run.id),
      );
      const expectedTaskIds = before.subagents
        .filter((nested) => nested.runId !== null && ownedRunIds.has(nested.runId))
        .map((nested) => nested.id);
      const commandId = CommandId.make("cancel-owned-watch-descendants");
      const limit =
        state === "waiting-runtime-limit"
          ? { runtimeMode: "approval-required" as const, interactionMode: "default" as const }
          : state === "waiting-interaction-limit"
            ? { runtimeMode: "full-access" as const, interactionMode: "plan" as const }
            : undefined;
      if (limit !== undefined) {
        for (const target of [parentThreadId, threadId, ...ownedChildren]) {
          const thread = (yield* orchestrator.getThreadProjection(target)).thread;
          yield* projections.apply({
            id: EventId.make(`watch-cancel-modes:${target}`),
            type: "thread.metadata-updated",
            threadId: target,
            occurredAt: now,
            payload: { ...thread, ...limit },
          });
        }
      }
      yield* orchestrator
        .dispatch({
          type: "subagent.stop",
          commandId,
          threadId: parentThreadId,
          runId: task.runId!,
          subagentId: task.id,
        })
        .pipe(Effect.provideService(DispatchModeLimit, limit));
      const effects = yield* sql<{ readonly request_json: string }>`
        SELECT payload_json AS request_json FROM orchestration_v2_effect_outbox
        WHERE command_id=${commandId} AND effect_type='delegated-tasks.stop'
      `;
      assert.lengthOf(effects, 1);
      const request = decodeEffectRequest(effects[0]!.request_json);
      assert.equal(request.type, "delegated-tasks.stop");
      if (request.type !== "delegated-tasks.stop") return;
      assert.deepEqual(request.taskIds, expectedTaskIds);
      assert.deepEqual(request.modeLimit, limit);
      if (limit === undefined) {
        yield* threads.stopDelegatedTasks({ threadId, commandId, taskIds: request.taskIds! });
        for (const childThreadId of ownedChildren) {
          assert.deepEqual((yield* threadState(childThreadId)).runs, ["interrupted"]);
        }
      } else {
        const childBefore = yield* threadState(sourceChild);
        const grandchildBefore = yield* threadState(grandchild);
        const raised = (yield* orchestrator.getThreadProjection(sourceChild)).thread;
        yield* projections.apply({
          id: EventId.make("watch-cancel-descendant-raised"),
          type: "thread.metadata-updated",
          threadId: sourceChild,
          occurredAt: now,
          payload: {
            ...raised,
            ...(state === "waiting-runtime-limit"
              ? { runtimeMode: "full-access" as const }
              : { interactionMode: "default" as const }),
          },
        });
        // Execute the persisted cancellation alone, without starting fixture providers.
        yield* sql`DELETE FROM orchestration_v2_effect_outbox WHERE command_id <> ${commandId}`;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* worker.drain(1);
        assert.deepEqual(yield* threadState(sourceChild), childBefore);
        assert.deepEqual(yield* threadState(grandchild), grandchildBefore);
      }
      if (unrelated !== undefined) {
        assert.deepEqual(yield* threadState(unrelated), unrelatedBefore);
        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(after.runs.at(-1), before.runs.at(-1));
      }
      if (hasBackground) {
        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(after.turnItems.find((row) => row.id === backgroundId)?.status, "interrupted");
        assert.equal(before.runs.at(-1)?.status, "queued");
        assert.deepEqual(after.runs.at(-1), before.runs.at(-1));
      }
      assert.equal(
        (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
          (row) => row.id === task.id,
        )?.status,
        "cancelled",
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect("a repeated Stop that changes nothing still stops the delegated tasks", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const parentThreadId = ThreadId.make("thread:stop-again");
    yield* createWatchingThread(parentThreadId, 1);
    yield* send(parentThreadId, "first", "start_immediately");
    yield* delegate(parentThreadId, "stop-again child");
    const now = yield* DateTime.now;
    const run = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
    yield* projections.apply({
      id: EventId.make("event:stop-again:run-completed"),
      type: "run.updated",
      threadId: parentThreadId,
      runId: run.id,
      occurredAt: now,
      payload: { ...run, status: "completed", completedAt: now },
    });
    yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("stop-again:first"),
      threadId: parentThreadId,
    });

    // The first Stop already disposed the delivery and ended the watch, so this one writes no
    // events, like Stop on a thread an older server stopped without stopping its children.
    const again = yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("stop-again:second"),
      threadId: parentThreadId,
    });
    assert.lengthOf(again.storedEvents, 0);
    const walks = yield* sql<{ readonly command_id: string }>`
      SELECT command_id FROM orchestration_v2_effect_outbox
      WHERE effect_type = 'delegated-tasks.stop'
    `;
    assert.deepEqual(
      walks.map((row) => row.command_id),
      ["stop-again:first", "stop-again:second"],
    );
  }).pipe(Effect.provide(layerTest)),
);
