import { assert, it } from "@effect/vitest";
import {
  type ActionResumeState,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2Subagent,
  type RemoteDelegationAssociation,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  RunAttemptId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Tracer from "effect/Tracer";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ActionRunStore from "../actionResume/ActionRunStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import {
  isAutoSettlementCandidate,
  isSnoozed,
  resolveAutoSettlementAt,
} from "./ThreadSettlementService.ts";

const layerSql = Layer.mergeAll(ProjectionStore.layer, ActionRunStore.layer).pipe(
  Layer.provide(NodeCrypto.layerDigest),
  Layer.provideMerge(SqlitePersistence.layerMemory),
);
const now = DateTime.makeUnsafe("2026-09-04T12:00:00Z");
const old = DateTime.subtract(now, { days: 10 });
const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId: providerInstanceId, model: "test-model" };

const createThread = Effect.fn(function* (
  name: string,
  overrides: Partial<OrchestrationV2AppThread> = {},
) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const threadId = ThreadId.make(`thread:settlement:${name}`);
  const thread: OrchestrationV2AppThread = {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId: ProjectId.make("project:settlement"),
    title: name,
    providerInstanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: "feature",
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: old,
    updatedAt: old,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
    ...overrides,
  };
  yield* store.apply({
    id: EventId.make(`event:${threadId}`),
    type: "thread.created",
    threadId,
    occurredAt: old,
    payload: thread,
  });
  return threadId;
});

const createRun = Effect.fn(function* (
  threadId: ThreadId,
  status: OrchestrationV2Run["status"] = "completed",
  ordinal = 1,
  overrides: Partial<OrchestrationV2Run> = {},
) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const runId = RunId.make(`run:${threadId}:${ordinal}`);
  yield* store.apply({
    id: EventId.make(`event:${runId}`),
    type: "run.created",
    threadId,
    occurredAt: old,
    payload: {
      id: runId,
      threadId,
      ordinal,
      providerInstanceId,
      modelSelection,
      providerThreadId: null,
      userMessageId: MessageId.make(`message:${runId}`),
      rootNodeId: null,
      activeAttemptId: null,
      status,
      requestedAt: old,
      startedAt: status === "queued" ? null : old,
      completedAt: ["completed", "rolled_back", "failed"].includes(status) ? old : null,
      checkpointId: null,
      contextHandoffId: null,
      ...overrides,
    },
  });
  return runId;
});

const createItem = Effect.fn(function* (
  threadId: ThreadId,
  runId: RunId,
  status: "idle" | "running" | "completed",
  persistent = false,
) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  yield* store.apply({
    id: EventId.make(`event:item:${runId}`),
    type: "turn-item.updated",
    threadId,
    occurredAt: old,
    payload: {
      id: TurnItemId.make(`item:${runId}`),
      threadId,
      runId,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      type: "dynamic_tool",
      status,
      title: null,
      startedAt: old,
      completedAt: status === "completed" ? old : null,
      updatedAt: old,
      toolName: "background",
      input: persistent ? { persistent: true } : null,
      output: null,
    },
  });
});

it.effect.each([["sql", layerSql]] as const)(
  "%s: pending approvals wake a snoozed question even with older creation times",
  ([, testLayer]) =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = yield* createThread("snoozed-question-approval", {
        snoozedAt: now,
        snoozedUntil: DateTime.add(now, { days: 1 }),
      });
      const question: OrchestrationV2RuntimeRequest = {
        id: RuntimeRequestId.make("question"),
        nodeId: NodeId.make("node:question"),
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input",
        status: "pending",
        responseCapability: { type: "message" },
        createdAt: DateTime.subtract(now, { hours: 1 }),
        resolvedAt: null,
      };
      const approval: OrchestrationV2RuntimeRequest = {
        ...question,
        id: RuntimeRequestId.make("approval"),
        kind: "command",
        createdAt: old,
      };
      const newerApproval = {
        ...approval,
        id: RuntimeRequestId.make("newer-approval"),
        createdAt: DateTime.add(old, { hours: 1 }),
      };
      const setRequest = (request: OrchestrationV2RuntimeRequest) =>
        store.apply({
          id: EventId.make(`event:${request.id}:${request.status}`),
          type: "runtime-request.updated",
          threadId,
          occurredAt: now,
          payload: request,
        });
      const assertPending = (expected: RuntimeRequestId, snoozed: boolean) =>
        Effect.gen(function* () {
          const snapshot = yield* store.getShellSnapshot();
          const shell = snapshot.threads.find((thread) => thread.id === threadId)!;
          const projection = yield* store.getThreadProjection(threadId);
          for (const candidate of [shell, ProjectionStore.threadShellFromProjection(projection)]) {
            assert.equal(candidate.pendingRuntimeRequest?.id, expected);
            assert.equal(isSnoozed(candidate, DateTime.toEpochMillis(now)), snoozed);
          }
        });
      yield* setRequest({
        ...question,
        id: RuntimeRequestId.make("older-question"),
        createdAt: old,
      });
      yield* setRequest(question);
      yield* assertPending(question.id, true);

      // A request becoming pending can retain a creation time older than the snooze.
      yield* setRequest(approval);
      yield* assertPending(approval.id, false);
      yield* setRequest(newerApproval);
      yield* assertPending(newerApproval.id, false);
      yield* setRequest({ ...newerApproval, status: "resolved", resolvedAt: now });
      yield* assertPending(approval.id, false);
      yield* setRequest({ ...approval, status: "resolved", resolvedAt: now });
      yield* assertPending(question.id, true);
    }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "sql: discovers settlement work with the same activity and background semantics as the shell",
  () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const idle = yield* createThread("idle");
      const completed = yield* createThread("completed");
      yield* createRun(completed);
      for (const [name, overrides] of [
        ["archived", { archivedAt: old }],
        ["deleted", { deletedAt: old }],
        ["settled", { settledOverride: "settled" }],
        ["unsettled", { settledOverride: "active" }],
        ["pinned", { pinnedAt: old }],
        ["auto-settle-disabled", { autoSettleDisabledAt: old }],
      ] satisfies ReadonlyArray<readonly [string, Partial<OrchestrationV2AppThread>]>) {
        yield* createRun(yield* createThread(name, overrides));
      }
      for (const status of ["preparing", "starting", "running", "waiting"] as const) {
        yield* createRun(yield* createThread(status), status);
      }
      const queued = yield* createThread("queued");
      yield* createRun(queued, "queued");
      const blocked = yield* createThread("blocked");
      yield* store.apply({
        id: EventId.make("event:settlement:request"),
        type: "runtime-request.updated",
        threadId: blocked,
        occurredAt: old,
        payload: {
          id: RuntimeRequestId.make("request:settlement"),
          nodeId: NodeId.make("node:settlement"),
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input",
          status: "pending",
          responseCapability: { type: "not_resumable", reason: "Process stopped" },
          createdAt: old,
          resolvedAt: null,
        },
      });
      const recent = yield* createThread("recent-message");
      yield* createRun(recent);
      yield* store.apply({
        id: EventId.make("event:settlement:message"),
        type: "message.updated",
        threadId: recent,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: MessageId.make("message:settlement:recent"),
          threadId: recent,
          runId: null,
          nodeId: null,
          role: "user",
          text: "Next turn",
          attachments: [],
          streaming: false,
          createdAt: now,
          updatedAt: now,
        },
      });
      const snoozed = yield* createThread("snoozed", {
        snoozedUntil: DateTime.add(now, { days: 1 }),
        snoozedAt: now,
      });
      yield* createRun(snoozed);
      const woke = yield* createThread("woke", {
        snoozedUntil: DateTime.add(now, { days: 1 }),
        snoozedAt: DateTime.subtract(old, { days: 1 }),
      });
      yield* createRun(woke, "failed");
      const background = yield* createThread("idle-background");
      yield* createItem(background, yield* createRun(background), "idle");
      const persistent = yield* createThread("persistent-monitor");
      yield* createItem(persistent, yield* createRun(persistent), "running", true);
      const rolledBack = yield* createThread("rolled-back-background");
      yield* createItem(rolledBack, yield* createRun(rolledBack, "rolled_back"), "running");
      yield* createRun(rolledBack, "completed", 2);
      const roster = yield* createThread("provider-roster");
      yield* createRun(roster);
      yield* store.apply({
        id: EventId.make("event:settlement:roster"),
        type: "provider-thread.updated",
        threadId: roster,
        occurredAt: old,
        payload: {
          id: ProviderThreadId.make("provider-thread:settlement"),
          appThreadId: roster,
          ownerNodeId: null,
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId,
          providerSessionId: null,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          status: "idle",
          firstRunOrdinal: null,
          lastRunOrdinal: null,
          handoffIds: [],
          forkedFrom: null,
          createdAt: old,
          updatedAt: old,
          pendingBackgroundTasks: [{ taskId: "running-task", kind: "subagent" }],
        },
      });
      const candidates = yield* store.getSettlementCandidates();
      const shell = yield* store.getShellSnapshot({ location: "active" });
      const eligible = candidates.filter((thread) =>
        isAutoSettlementCandidate(thread, DateTime.toEpochMillis(now)),
      );
      assert.deepEqual(
        new Set(eligible.map((thread) => thread.id)),
        new Set([idle, completed, queued, snoozed, woke, background, persistent, rolledBack]),
      );
      assert.deepEqual(
        new Set(eligible.map((thread) => thread.id)),
        new Set(
          shell.threads
            .filter((thread) => isAutoSettlementCandidate(thread, DateTime.toEpochMillis(now)))
            .map((thread) => thread.id),
        ),
      );
      for (const candidate of candidates) {
        const expected = shell.threads.find((thread) => thread.id === candidate.id)!;
        assert.deepEqual(candidate.pendingBackgroundTasks, expected.pendingBackgroundTasks);
        const settings = {
          pullRequest: null,
          nowMs: DateTime.toEpochMillis(now),
          autoSettleAfterDays: 7,
          autoSettleOnMerge: false,
        };
        assert.deepEqual(
          resolveAutoSettlementAt({ ...settings, thread: candidate }),
          resolveAutoSettlementAt({
            ...settings,
            thread: {
              ...expected,
              latestResumingMessageAt: candidate.latestResumingMessageAt,
            },
          }),
        );
      }
      assert.equal(
        DateTime.formatIso((yield* store.getThread(completed)).createdAt),
        DateTime.formatIso(old),
      );
      assert.equal(
        (yield* store.getThread(ThreadId.make("missing")).pipe(Effect.flip))._tag,
        "ProjectionStoreThreadNotFoundError",
      );

      const parent = yield* createThread("parent-owes-child-result");
      const child = yield* createThread("child-awaits-action", {
        lineage: { parentThreadId: parent, relationshipToParent: "subagent", rootThreadId: parent },
      });
      yield* createRun(parent);
      yield* createRun(child);
      const task: OrchestrationV2Subagent = {
        id: NodeId.make("task:settlement:action-wait"),
        threadId: parent,
        runId: null,
        parentNodeId: NodeId.make("node:settlement:parent"),
        origin: "app_owned",
        createdBy: "agent",
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId,
        providerThreadId: null,
        childThreadId: child,
        nativeTaskRef: null,
        prompt: "Finish the delegated work after its Action returns.",
        title: "Action wait",
        model: "test-model",
        status: "waiting",
        result: null,
        startedAt: old,
        completedAt: null,
        updatedAt: old,
      };
      const updateTask = (payload: OrchestrationV2Subagent, suffix: string) =>
        store.apply({
          id: EventId.make(`event:settlement:action-wait:${suffix}`),
          type: "subagent.updated",
          threadId: parent,
          occurredAt: now,
          payload,
        });
      yield* updateTask(task, "waiting");
      assert.deepEqual(yield* store.getSettlementCandidates(parent), []);
      assert.deepEqual(yield* store.getSettlementCandidates(child), []);
      assert.isTrue(yield* store.hasOutstandingOwnedWork(parent));
      assert.isTrue(yield* store.hasOutstandingOwnedWork(child));
      yield* updateTask({ ...task, ownershipReleased: true }, "released");
      assert.isFalse(yield* store.hasOutstandingOwnedWork(parent));
      assert.isFalse(yield* store.hasOutstandingOwnedWork(child));

      const watchThread = yield* createThread("watch-without-polling-link");
      const watchRunId = RunId.make(`run:${watchThread}:1`);
      const watchOwner = {
        parentEnvironmentId: EnvironmentId.make("watch-parent"),
        parentThreadId: parent,
        taskId: task.id,
        sourceRunId: watchRunId,
      };
      const watch = {
        generation: "settlement-watch",
        key: { host: "github.com", repository: "example/project", number: 1 },
        owner: watchOwner,
        sourceAttemptId: RunAttemptId.make("watch-source-attempt"),
        state: "terminal-pending" as const,
        pending: {
          messageId: MessageId.make("settlement-watch-event"),
          text: "PR merged",
          notification: {
            source: { kind: "monitor" as const },
            outcome: "updated" as const,
            summary: "Merged",
          },
        },
      };
      yield* createRun(watchThread, "completed", 1, { pullRequestWatchObligations: [watch] });
      assert.isTrue(yield* store.hasOutstandingOwnedWork(watchThread));
      assert.deepEqual(yield* store.getSettlementCandidates(watchThread), []);
      assert.deepEqual(
        (yield* store.getPendingPullRequestWatchDeliveries).filter(
          (row) => row.threadId === watchThread,
        ),
        [
          {
            threadId: watchThread,
            generation: watch.generation,
            messageId: watch.pending.messageId,
          },
        ],
      );
      yield* createRun(watchThread, "completed", 1, {
        pullRequestWatchObligations: [{ ...watch, state: "ended" }],
      });
      yield* createRun(watchThread, "queued", 2, {
        queueHeld: true,
        pullRequestWatchContinuation: {
          generation: watch.generation,
          owner: watchOwner,
          messageId: MessageId.make(`message:run:${watchThread}:2`),
        },
      });
      assert.isTrue(yield* store.hasOutstandingOwnedWork(watchThread));
      yield* createRun(watchThread, "cancelled", 2, {
        pullRequestWatchContinuation: {
          generation: watch.generation,
          owner: watchOwner,
          messageId: MessageId.make(`message:run:${watchThread}:2`),
        },
      });
      assert.isFalse(yield* store.hasOutstandingOwnedWork(watchThread));

      const actionRuns = yield* ActionRunStore.ActionRunStore;
      const actionState = (
        threadId: ThreadId,
        runId: string,
        delivery: ActionResumeState["delivery"],
      ): ActionResumeState => ({
        runId,
        threadId,
        projectId: ProjectId.make("project:settlement"),
        actionId: "qa",
        actionName: "QA",
        terminalId: `action-${runId}`,
        outcome: delivery === "armed" ? "running" : "succeeded",
        delivery,
        startedAt: DateTime.formatIso(old),
        finishedAt: delivery === "armed" ? null : DateTime.formatIso(old),
        exitCode: delivery === "armed" ? null : 0,
        exitSignal: null,
      });
      const publishAction = Effect.fn("test.publishAction")(function* (state: ActionResumeState) {
        const thread = yield* store.getThread(state.threadId);
        yield* store.apply({
          id: EventId.make(`event:action:${state.runId}`),
          type: "thread.metadata-updated",
          threadId: state.threadId,
          occurredAt: old,
          payload: { ...thread, actionResume: state },
        });
      });
      for (const source of ["shell", "ledger", "stale-shell"] as const) {
        for (const delivery of [
          "armed",
          "pending",
          "available",
          "delivered",
          "disposed",
        ] as const) {
          const threadId = yield* createThread(`ordinary-action-${source}-${delivery}`);
          yield* createRun(threadId);
          const state = actionState(threadId, `${source}-${delivery}`, delivery);
          if (source !== "ledger") {
            yield* publishAction(
              source === "stale-shell"
                ? { ...state, delivery: delivery === "disposed" ? "armed" : "disposed" }
                : state,
            );
          }
          if (source !== "shell") yield* actionRuns.save(state);
          const held = delivery !== "disposed";
          assert.equal(
            yield* store.hasOutstandingOwnedWork(threadId),
            held,
            `${source}:${delivery}`,
          );
          assert.equal((yield* store.getSettlementCandidates(threadId)).length, held ? 0 : 1);
        }
      }
      const copied = yield* createThread("copied-action", {
        actionResume: actionState(parent, "parent-action", "armed"),
      });
      assert.isFalse(yield* store.hasOutstandingOwnedWork(copied));
      assert.equal((yield* store.getSettlementCandidates(copied)).length, 1);

      for (const status of [
        "queued",
        "preparing",
        "starting",
        "running",
        "waiting",
        "completed",
        "failed",
        "interrupted",
        "cancelled",
        "rolled_back",
      ] as const) {
        const threadId = yield* createThread(`retained-action-${status}`);
        const state = actionState(threadId, `retained-${status}`, "delivered");
        yield* actionRuns.save(state);
        const messageId = MessageId.make(`action-resume:${state.runId}:follow-up`);
        const runId = yield* createRun(threadId, status, 1, {
          userMessageId: messageId,
          queueHeld: true,
        });
        yield* store.apply({
          id: EventId.make(`event:${messageId}`),
          type: "message.updated",
          threadId,
          occurredAt: old,
          payload: {
            id: messageId,
            threadId,
            runId,
            nodeId: null,
            role: "user",
            text: "Action result",
            attachments: [],
            streaming: false,
            createdBy: "system",
            creationSource: "server",
            createdAt: old,
            updatedAt: old,
          },
        });
        yield* createRun(threadId, "completed", 2);
        const newer = actionState(threadId, `newer-${status}`, "disposed");
        yield* actionRuns.save(newer);
        yield* publishAction(newer);
        const held = ["queued", "preparing", "starting", "running", "waiting"].includes(status);
        assert.equal(yield* store.hasOutstandingOwnedWork(threadId), held, `retained:${status}`);
        assert.equal((yield* store.getSettlementCandidates(threadId)).length, held ? 0 : 1);
        if (status === "queued") {
          yield* actionRuns.save({ ...state, delivery: "disposed", revision: 1 });
          assert.isFalse(yield* store.hasOutstandingOwnedWork(threadId));
          assert.equal((yield* store.getSettlementCandidates(threadId)).length, 1);
        }
      }

      const sql = yield* SqlClient.SqlClient;
      for (const legacyState of [
        "unknown",
        "pending",
        "started",
        "completed",
        "error",
        "interrupted",
      ] as const) {
        const threadId = yield* createThread(`legacy-action-${legacyState}`);
        const state = actionState(threadId, `legacy-${legacyState}`, "delivered");
        yield* actionRuns.save(state);
        const messageId = MessageId.make(`action-resume:${state.runId}:follow-up`);
        // Imported V1 messages retain their IDs but have no V2 run association.
        yield* store.apply({
          id: EventId.make(`event:${messageId}`),
          type: "message.updated",
          threadId,
          occurredAt: old,
          payload: {
            id: messageId,
            threadId,
            runId: null,
            nodeId: null,
            role: "user",
            text: "Imported Action result",
            attachments: [],
            streaming: false,
            createdBy: "system",
            creationSource: "server",
            createdAt: old,
            updatedAt: old,
          },
        });
        yield* createRun(threadId, "completed", 2);
        const newer = actionState(threadId, `newer-legacy-${legacyState}`, "disposed");
        yield* actionRuns.save(newer);
        yield* publishAction(newer);
        assert.isTrue(yield* store.hasOutstandingOwnedWork(threadId));
        if (legacyState !== "unknown") {
          yield* sql`
            INSERT INTO projection_turn_request_correlations
              (thread_id, message_id, turn_id, state, requested_at, resolved_at)
            VALUES (${threadId}, ${messageId}, 'legacy-turn',
              ${legacyState === "completed" ? "started" : legacyState},
              ${DateTime.formatIso(old)}, ${legacyState === "pending" ? null : DateTime.formatIso(old)})
          `;
        }
        if (legacyState === "completed") {
          yield* sql`
            INSERT INTO projection_turn_assistant_finalizations (thread_id, turn_id, finalized_at)
            VALUES ('unrelated-thread', 'legacy-turn', ${DateTime.formatIso(old)}),
              (${threadId}, 'unrelated-turn', ${DateTime.formatIso(old)})
          `;
          assert.isTrue(yield* store.hasOutstandingOwnedWork(threadId));
          yield* sql`
            INSERT INTO projection_turn_assistant_finalizations (thread_id, turn_id, finalized_at)
            VALUES (${threadId}, 'legacy-turn', ${DateTime.formatIso(old)})
          `;
        }
        const held = ["unknown", "pending", "started"].includes(legacyState);
        assert.equal(yield* store.hasOutstandingOwnedWork(threadId), held, `legacy:${legacyState}`);
        assert.equal((yield* store.getSettlementCandidates(threadId)).length, held ? 0 : 1);
        if (legacyState === "completed") {
          // A new native continuation takes precedence over historical completion evidence.
          const runId = yield* createRun(threadId, "queued", 3, {
            userMessageId: messageId,
            queueHeld: true,
          });
          assert.isTrue(yield* store.hasOutstandingOwnedWork(threadId));
          yield* store.apply({
            id: EventId.make(`event:native:${messageId}`),
            type: "message.updated",
            threadId,
            occurredAt: old,
            payload: {
              id: messageId,
              threadId,
              runId,
              nodeId: null,
              role: "user",
              text: "Retained Action result",
              attachments: [],
              streaming: false,
              createdBy: "system",
              creationSource: "server",
              createdAt: old,
              updatedAt: old,
            },
          });
          assert.isTrue(yield* store.hasOutstandingOwnedWork(threadId));
          assert.equal((yield* store.getSettlementCandidates(threadId)).length, 0);
        }
      }

      for (const stage of ["prepared", "active", "disposed", "settled"] as const) {
        const remote = yield* createThread(`remote-${stage}`, {
          remoteDelegations: [
            {
              parentEnvironmentId: EnvironmentId.make("environment:remote-parent"),
              parentThreadId: ThreadId.make("thread:remote-parent"),
              sourceTaskId: NodeId.make("task:remote-parent"),
              delegationId: "delegation:remote-parent",
              linkSessionId: "link:remote-parent",
              stage,
            } satisfies RemoteDelegationAssociation,
          ],
        });
        yield* createRun(remote);
        const unfinished = stage === "prepared" || stage === "active";
        assert.equal(yield* store.hasOutstandingOwnedWork(remote), unfinished);
        assert.equal((yield* store.getSettlementCandidates(remote)).length, unfinished ? 0 : 1);
      }

      const finished: OrchestrationV2Subagent = {
        ...task,
        status: "completed",
        result: "The actual delegated work is finished.",
        completedAt: now,
        completionDelivery: { state: "pending", observedByRunId: null },
      };
      yield* updateTask(finished, "pending-delivery");
      assert.deepEqual(yield* store.getSettlementCandidates(parent), []);
      assert.isTrue(yield* store.hasOutstandingOwnedWork(parent));
      yield* updateTask(
        { ...finished, completionDelivery: { state: "delivered", observedByRunId: null } },
        "delivered",
      );
      assert.equal((yield* store.getSettlementCandidates(parent)).length, 1);
      yield* store.apply({
        id: EventId.make("event:settlement:parent-after-delivery"),
        type: "thread.settled",
        threadId: parent,
        occurredAt: now,
        payload: {
          ...(yield* store.getThread(parent)),
          settledOverride: "settled",
          settledAt: now,
          updatedAt: now,
        },
      });
      assert.equal((yield* store.getSettlementCandidates(child)).length, 1);
      assert.isFalse(yield* store.hasOutstandingOwnedWork(parent));
      assert.isFalse(yield* store.hasOutstandingOwnedWork(child));
    }).pipe(Effect.provide(layerSql)),
);

it.effect("sql: the resuming message time counts MCP sends and ignores agent notifications", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = yield* createThread("agent-woken");
    yield* createRun(threadId);
    const message = (
      id: string,
      createdBy: "user" | "agent",
      creationSource: "web" | "mcp" | "provider",
      at: DateTime.Utc,
    ) =>
      store.apply({
        id: EventId.make(`event:settlement:${id}`),
        type: "message.updated",
        threadId,
        occurredAt: at,
        payload: {
          createdBy,
          creationSource,
          id: MessageId.make(`message:settlement:${id}`),
          threadId,
          runId: null,
          nodeId: null,
          role: "user",
          text: id,
          attachments: [],
          streaming: false,
          createdAt: at,
          updatedAt: at,
        },
      });
    const written = DateTime.subtract(now, { hours: 2 });
    const sent = DateTime.subtract(now, { hours: 1 });
    yield* message("written", "user", "web", written);
    yield* message("sent", "agent", "mcp", sent);
    yield* message("notification", "agent", "provider", now);

    const [candidate] = yield* store.getSettlementCandidates(threadId);
    assert.isDefined(candidate);
    assert.equal(DateTime.formatIso(candidate.latestUserMessageAt!), DateTime.formatIso(now));
    assert.equal(DateTime.formatIso(candidate.latestResumingMessageAt!), DateTime.formatIso(sent));
    const shellThread = (yield* store.getShellSnapshot()).threads.find(
      (thread) => thread.id === threadId,
    );
    assert.equal(
      DateTime.formatIso(shellThread!.latestUserAuthoredMessageAt!),
      DateTime.formatIso(written),
    );
  }).pipe(Effect.provide(layerSql)),
);

const pullRequestLink = (number: number) => ({
  host: "github.com",
  repository: "owner/repository",
  number,
  url: `https://github.com/owner/repository/pull/${number}`,
  source: "manual" as const,
  linkedAt: DateTime.formatIso(old),
  snapshot: null,
  stack: null,
});

it.effect("sql: lists only active threads with pull request links, oldest first", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    yield* createThread("no-links");
    yield* createThread("empty-links", { pullRequests: [] });
    const archived = yield* createThread("archived-link", {
      archivedAt: old,
      pullRequests: [pullRequestLink(1)],
    });
    const settled = yield* createThread("settled-link", {
      settledOverride: "settled",
      settledAt: old,
      updatedAt: DateTime.subtract(now, { days: 12 }),
      pullRequests: [pullRequestLink(2)],
    });
    const open = yield* createThread("open-link", {
      pullRequests: [pullRequestLink(3), pullRequestLink(4)],
    });

    const statements: Array<string> = [];
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        const end = span.end.bind(span);
        span.end = (endTime, exit) => {
          end(endTime, exit);
          const query = span.attributes.get("db.query.text");
          if (typeof query === "string") statements.push(query);
        };
        return span;
      },
    });
    const threads = yield* store.getThreadsWithPullRequests().pipe(Effect.withTracer(tracer));
    const withArchived = yield* store
      .getThreadsWithPullRequests(undefined, { includeArchived: true })
      .pipe(Effect.withTracer(tracer));
    const sweepQueries = statements.filter((statement) =>
      statement.includes("FROM orchestration_v2_projection_threads"),
    );
    assert.lengthOf(sweepQueries, 2);
    const sql = yield* SqlClient.SqlClient;
    // Both sweeps walk the pull request index in order instead of scanning and sorting every thread.
    for (const sweepQuery of sweepQueries) {
      const plan = (yield* sql.unsafe<{ readonly detail: string }>(
        `EXPLAIN QUERY PLAN ${sweepQuery}`,
      ))
        .map((row) => row.detail)
        .join("\n");
      assert.include(plan, "orchestration_v2_projection_threads_pull_requests_idx");
      assert.notInclude(plan, "TEMP B-TREE");
    }
    assert.deepEqual(
      threads.map((thread) => [thread.id, thread.settledOverride, thread.pullRequests?.length]),
      [
        [settled, "settled", 1],
        [open, null, 2],
      ],
    );
    assert.deepEqual(
      (yield* store.getThreadsWithPullRequests(open)).map((thread) => thread.id),
      [open],
    );
    assert.deepEqual(
      withArchived.map((thread) => thread.id),
      [settled, archived, open],
    );
  }).pipe(Effect.provide(layerSql)),
);

it.effect("sql: pull request sweeps decode only threads written since the last read", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const unchanged = yield* createThread("sweep-unchanged", {
      pullRequests: [pullRequestLink(1)],
    });
    const changed = yield* createThread("sweep-changed", { pullRequests: [pullRequestLink(2)] });
    const archived = yield* createThread("sweep-archived", {
      archivedAt: old,
      pullRequests: [pullRequestLink(3)],
    });
    const byId = (threads: ReadonlyArray<ProjectionStore.ProjectionThreadPullRequests>) =>
      new Map(threads.map((thread) => [thread.id, thread]));

    const first = byId(yield* store.getThreadsWithPullRequests());
    const withArchived = byId(
      yield* store.getThreadsWithPullRequests(undefined, { includeArchived: true }),
    );
    // The other variant reuses rows it shares with the active read.
    assert.strictEqual(withArchived.get(unchanged), first.get(unchanged));
    assert.isDefined(withArchived.get(archived));

    yield* createThread("sweep-changed", {
      pullRequests: [pullRequestLink(2), pullRequestLink(4)],
    });
    const sweepSpans: Array<Tracer.NativeSpan> = [];
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        if (span.name === "ProjectionStore.getThreadsWithPullRequests") sweepSpans.push(span);
        return span;
      },
    });
    const second = byId(yield* store.getThreadsWithPullRequests().pipe(Effect.withTracer(tracer)));
    assert.deepEqual(
      [
        "orchestration_v2.projection_row_count",
        "orchestration_v2.decode_cache_hit_count",
        "orchestration_v2.decode_cache_miss_count",
      ].map((key) => sweepSpans[0]?.attributes.get(key)),
      [2, 1, 1],
    );
    assert.strictEqual(second.get(unchanged), first.get(unchanged));
    assert.notStrictEqual(second.get(changed), first.get(changed));
    assert.deepEqual(
      second.get(changed)?.pullRequests?.map((link) => link.number),
      [2, 4],
    );
  }).pipe(Effect.provide(layerSql)),
);

it.effect("sql: pull request sweeps evict threads that leave both variants", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const leaving = yield* createThread("sweep-leaving", { pullRequests: [pullRequestLink(1)] });
    const readBoth = Effect.gen(function* () {
      const active = yield* store.getThreadsWithPullRequests();
      yield* store.getThreadsWithPullRequests(undefined, { includeArchived: true });
      return active.find((thread) => thread.id === leaving);
    });

    const first = yield* readBoth;
    assert.isDefined(first);
    yield* createThread("sweep-leaving", { pullRequests: [] });
    assert.isUndefined(yield* readBoth);

    // The identical payload returns, so only an evicted entry decodes afresh.
    yield* createThread("sweep-leaving", { pullRequests: [pullRequestLink(1)] });
    const restored = yield* readBoth;
    assert.deepEqual(restored, first);
    assert.notStrictEqual(restored, first);
  }).pipe(Effect.provide(layerSql)),
);

it.effect("sql: an unsettled-only shell read skips settled threads", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const open = yield* createThread("unsettled-open");
    const reopened = yield* createThread("unsettled-reopened", { settledOverride: "active" });
    yield* createThread("unsettled-manual", { settledOverride: "settled", settledAt: old });
    yield* createThread("unsettled-auto", { settledAt: old });
    yield* createThread("unsettled-archived", { archivedAt: old });

    const shell = yield* store.getShellSnapshot({ location: "active", unsettledOnly: true });
    assert.deepEqual(new Set(shell.threads.map((thread) => thread.id)), new Set([open, reopened]));
    assert.equal(shell.archivedThreads.length, 0);
    const all = yield* store.getShellSnapshot({ location: "active" });
    assert.equal(all.threads.length, 4);
  }).pipe(Effect.provide(layerSql)),
);

it.effect("sql: a subagent thread becomes a candidate once its parent is done", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const parent = yield* createThread("subagent-parent");
    const child = yield* createThread("subagent-child", {
      lineage: { parentThreadId: parent, relationshipToParent: "subagent", rootThreadId: parent },
    });
    const ids = () =>
      store.getSettlementCandidates().pipe(Effect.map((rows) => rows.map((row) => row.id)));
    assert.deepEqual(yield* ids(), [parent]);

    const parentThread = yield* store.getThread(parent);
    for (const [type, overrides] of [
      ["thread.settled", { settledOverride: "settled", settledAt: now }],
      ["thread.archived", { archivedAt: now }],
      ["thread.deleted", { deletedAt: now }],
    ] satisfies ReadonlyArray<
      readonly [
        "thread.settled" | "thread.archived" | "thread.deleted",
        Partial<OrchestrationV2AppThread>,
      ]
    >) {
      yield* store.apply({
        id: EventId.make(`event:settlement:subagent-parent:${type}`),
        type,
        threadId: parent,
        occurredAt: now,
        payload: { ...parentThread, ...overrides, updatedAt: now },
      });
      assert.deepEqual(yield* ids(), [child]);
    }
    const orphan = yield* createThread("orphan", {
      lineage: {
        parentThreadId: ThreadId.make("missing-parent"),
        relationshipToParent: "subagent",
        rootThreadId: parent,
      },
    });
    assert.deepEqual(new Set(yield* ids()), new Set([child, orphan]));
  }).pipe(Effect.provide(layerSql)),
);

it.effect("sql: a finished subagent waits for its active parent to hold the result", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const parent = yield* createThread("result-parent");
    const child = yield* createThread("result-child", {
      lineage: { parentThreadId: parent, relationshipToParent: "subagent", rootThreadId: parent },
    });
    const ids = () =>
      store.getSettlementCandidates().pipe(Effect.map((rows) => rows.map((row) => row.id)));
    assert.deepEqual(yield* ids(), [parent]);

    const taskId = NodeId.make("node:result-task");
    for (const state of ["pending", "delivered"] as const) {
      yield* store.apply({
        id: EventId.make(`event:settlement:result-task:${state}`),
        type: "subagent.updated",
        threadId: parent,
        nodeId: taskId,
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId,
        occurredAt: now,
        payload: {
          id: taskId,
          threadId: parent,
          runId: null,
          parentNodeId: NodeId.make("node:result-parent"),
          origin: "app_owned",
          createdBy: "agent",
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId,
          providerThreadId: null,
          childThreadId: child,
          nativeTaskRef: null,
          prompt: "Reply PONG",
          title: null,
          model: null,
          completionDelivery: { state, observedByRunId: null },
          status: "completed",
          result: "PONG",
          startedAt: old,
          completedAt: old,
          updatedAt: now,
        },
      });
      if (state === "pending") {
        yield* createRun(child, "completed");
        // The pending result also holds the parent open until delivery.
        assert.deepEqual(yield* ids(), []);
      }
    }
    assert.deepEqual(new Set(yield* ids()), new Set([parent, child]));
  }).pipe(Effect.provide(layerSql)),
);

it.effect("sql: a provider-native subagent with no run settles once its task ends", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const parent = yield* createThread("native-parent");
    const child = yield* createThread("native-child", {
      lineage: { parentThreadId: parent, relationshipToParent: "subagent", rootThreadId: parent },
    });
    const ids = () =>
      store.getSettlementCandidates().pipe(Effect.map((rows) => rows.map((row) => row.id)));
    const taskId = NodeId.make("node:native-task");
    for (const status of ["running", "completed"] as const) {
      yield* store.apply({
        id: EventId.make(`event:settlement:native-task:${status}`),
        type: "subagent.updated",
        threadId: parent,
        nodeId: taskId,
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId,
        occurredAt: now,
        payload: {
          id: taskId,
          threadId: parent,
          runId: null,
          parentNodeId: NodeId.make("node:native-parent"),
          origin: "provider_native",
          createdBy: "agent",
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId,
          providerThreadId: null,
          childThreadId: child,
          nativeTaskRef: null,
          prompt: "Explore",
          title: null,
          model: null,
          status,
          result: status === "completed" ? "Done" : null,
          startedAt: old,
          completedAt: status === "completed" ? old : null,
          updatedAt: now,
        },
      });
      if (status === "running") assert.deepEqual(yield* ids(), [parent]);
    }
    assert.deepEqual(new Set(yield* ids()), new Set([parent, child]));
  }).pipe(Effect.provide(layerSql)),
);
