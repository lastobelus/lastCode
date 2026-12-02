import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  type ModelSelection,
  NodeId,
  RunId,
  RunAttemptId,
  MessageId,
  EventId,
  TurnItemId,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  OrchestrationV2AppThread,
  ProjectId,
  ProviderInstanceId,
  ProviderThreadId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import {
  makeSubagentChildThread,
  delegatedTaskProgress,
  subagentResultForRun,
  makeSubagentConversationArtifacts,
  endOrphanedNativeSubagent,
  endRunlessRootTurns,
  PROVIDER_STOP_REASON_SIGNAL,
} from "@t3tools/provider-core/server/subagentProjection";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { resolveAutoSettlementAt } from "./ThreadSettlementService.ts";

const decodeAppThread = Schema.decodeUnknownSync(OrchestrationV2AppThread);

const parentThreadId = ThreadId.make("thread:subagent-snoozed-parent");
const childThreadId = ThreadId.make("thread:subagent-awake-child");
const parentProviderInstanceId = ProviderInstanceId.make("codex");
const childProviderInstanceId = ProviderInstanceId.make("claude");
const parentModelSelection = {
  instanceId: parentProviderInstanceId,
  model: "gpt-5.4",
} satisfies ModelSelection;
const childModelSelection = {
  instanceId: childProviderInstanceId,
  model: "claude-opus-4-1",
} satisfies ModelSelection;
const parentCreatedAt = DateTime.makeUnsafe("2026-07-24T09:00:00.000Z");
const snoozedAt = DateTime.makeUnsafe("2026-07-24T09:05:00.000Z");
const snoozedUntil = DateTime.makeUnsafe("2026-07-25T09:00:00.000Z");
const childCreatedAt = DateTime.makeUnsafe("2026-07-24T09:10:00.000Z");

function makeParentThread(): OrchestrationV2AppThread {
  return {
    createdBy: "user",
    creationSource: "web",
    id: parentThreadId,
    projectId: ProjectId.make("project:subagent-snooze"),
    title: "Snoozed parent",
    providerInstanceId: parentProviderInstanceId,
    modelSelection: parentModelSelection,
    runtimeMode: "full-access",
    interactionMode: "plan",
    branch: "feature/source",
    worktreePath: "/tmp/source-worktree",
    activeProviderThreadId: ProviderThreadId.make("provider-thread:subagent-snoozed-parent"),
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: parentThreadId,
    },
    forkedFrom: null,
    createdAt: parentCreatedAt,
    updatedAt: snoozedAt,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    snoozedUntil,
    snoozedAt,
    deletedAt: null,
    historyOrigin: "v1_import",
  };
}

it.each(["stopping", "failed"] as const)(
  "native child construction keeps a compact %s archive reference through nested children",
  (status) => {
    const parentThread = {
      ...makeParentThread(),
      archivePending: {
        threadId: parentThreadId,
        commandId: CommandId.make("subagent-pending-archive"),
        status,
        ...(status === "failed" ? { error: "Fixture shutdown refused" } : {}),
        childDisposition: "stop_and_archive" as const,
        childThreadIds: Array.from({ length: 128 }, (_, index) =>
          ThreadId.make(`family-child:${index}`),
        ),
        archiveThreadIds: [parentThreadId],
        promoteThreadIds: [],
        modeLimit: { runtimeMode: "approval-required" as const, interactionMode: "plan" as const },
      },
    };
    const makeChild = (parent: OrchestrationV2AppThread, id: ThreadId) =>
      makeSubagentChildThread({
        parentThread: parent,
        childThreadId: id,
        parentNodeId: NodeId.make("node:subagent-parent"),
        activeProviderThreadId: null,
        providerInstanceId: childProviderInstanceId,
        modelSelection: childModelSelection,
        title: "Late native child",
        now: childCreatedAt,
        createdBy: "agent",
        creationSource: "provider",
      });
    const child = makeChild(parentThread, childThreadId);
    const nested = makeChild(child, ThreadId.make("nested-late-native-child"));
    const expected = {
      threadId: parentThreadId,
      commandId: parentThread.archivePending.commandId,
      status,
      ...(status === "failed" ? { error: "Fixture shutdown refused" } : {}),
    };
    assert.deepEqual(child.archivePending, expected);
    assert.deepEqual(nested.archivePending, expected);
    assert.lengthOf(parentThread.archivePending.childThreadIds, 128);
    assert.deepEqual(parentThread.archivePending.modeLimit, {
      runtimeMode: "approval-required",
      interactionMode: "plan",
    });
  },
);

it("resets a subagent child's snooze, title job and remote delegation but keeps its workspace and tools", () => {
  const parentThread: OrchestrationV2AppThread = {
    ...makeParentThread(),
    titleRegeneration: { requestId: CommandId.make("command:parent-title"), startedAt: snoozedAt },
    toolOverrides: { mcpServers: { github: true } },
    delegatedFrom: {
      environmentId: EnvironmentId.make("linked-environment"),
      threadId: ThreadId.make("linked-parent"),
      title: "Linked parent",
    },
  };
  const childProviderThreadId = ProviderThreadId.make("provider-thread:subagent-awake-child");
  const parentNodeId = NodeId.make("node:subagent-parent");
  const childThread = makeSubagentChildThread({
    parentThread,
    childThreadId,
    parentNodeId,
    activeProviderThreadId: childProviderThreadId,
    providerInstanceId: childProviderInstanceId,
    modelSelection: childModelSelection,
    title: "Awake child",
    now: childCreatedAt,
    createdBy: "agent",
    creationSource: "provider",
  });

  assert.isNull(childThread.snoozedUntil);
  assert.isNull(childThread.snoozedAt);
  assert.isNull(childThread.titleRegeneration);
  assert.isUndefined(childThread.delegatedFrom);
  assert.equal(childThread.projectId, parentThread.projectId);
  assert.equal(childThread.runtimeMode, parentThread.runtimeMode);
  assert.equal(childThread.interactionMode, parentThread.interactionMode);
  assert.equal(childThread.branch, parentThread.branch);
  assert.equal(childThread.worktreePath, parentThread.worktreePath);
  assert.deepEqual(childThread.toolOverrides, parentThread.toolOverrides);
  assert.equal(childThread.providerInstanceId, childProviderInstanceId);
  assert.deepEqual(childThread.modelSelection, childModelSelection);
  assert.equal(childThread.activeProviderThreadId, childProviderThreadId);
  assert.isUndefined(childThread.historyOrigin);
  assert.deepEqual(childThread.lineage, {
    parentThreadId,
    relationshipToParent: "subagent",
    rootThreadId: parentThreadId,
  });
  assert.deepEqual(childThread.forkedFrom, {
    type: "node",
    nodeId: parentNodeId,
  });
});

it.effect.each(["provider", "mcp"] as const)(
  "a %s child does not inherit parent settlement protections and settles once its parent settles",
  (creationSource) =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const parentThread = {
        ...makeParentThread(),
        pinnedAt: parentCreatedAt,
        pinOrderKey: "a0",
        autoSettleDisabledAt: parentCreatedAt,
      };
      const childThread = makeSubagentChildThread({
        parentThread,
        childThreadId,
        parentNodeId: NodeId.make("node:subagent-parent"),
        activeProviderThreadId: null,
        providerInstanceId: childProviderInstanceId,
        modelSelection: childModelSelection,
        title: "Child",
        now: childCreatedAt,
        createdBy: "agent",
        creationSource,
      });

      assert.equal(parentThread.pinnedAt, parentCreatedAt);
      assert.equal(parentThread.pinOrderKey, "a0");
      assert.isNull(childThread.pinnedAt);
      assert.isNull(childThread.pinOrderKey);
      assert.isNull(childThread.autoSettleDisabledAt);

      for (const thread of [parentThread, childThread]) {
        yield* store.apply({
          id: EventId.make(`event:${thread.id}`),
          type: "thread.created",
          threadId: thread.id,
          occurredAt: thread.createdAt,
          payload: thread,
        });
      }
      const savedParent = yield* store.getThread(parentThreadId);
      assert.deepEqual(savedParent.pinnedAt, parentCreatedAt);
      assert.equal(savedParent.pinOrderKey, "a0");
      assert.deepEqual(savedParent.autoSettleDisabledAt, parentCreatedAt);
      // A subagent child waits for its parent, so settle the pinned parent first.
      assert.deepEqual(yield* store.getSettlementCandidates(), []);
      yield* store.apply({
        id: EventId.make(`event:${parentThreadId}:settled`),
        type: "thread.settled",
        threadId: parentThreadId,
        occurredAt: childCreatedAt,
        payload: {
          ...savedParent,
          settledOverride: "settled",
          settledAt: childCreatedAt,
          pinnedAt: null,
          pinOrderKey: null,
        },
      });
      const candidates = yield* store.getSettlementCandidates();
      assert.deepEqual(
        candidates.map((candidate) => candidate.id),
        [childThreadId],
      );
      const settledAt = resolveAutoSettlementAt({
        thread: candidates[0]!,
        pullRequest: null,
        nowMs: DateTime.toEpochMillis(DateTime.add(childCreatedAt, { days: 4 })),
        autoSettleAfterDays: 3,
        autoSettleOnMerge: false,
      });
      assert.equal(settledAt && DateTime.formatIso(settledAt), DateTime.formatIso(childCreatedAt));
    }).pipe(
      Effect.provide(
        ProjectionStore.layer.pipe(
          Layer.provide(NodeCrypto.layerDigest),
          Layer.provideMerge(SqlitePersistence.layerMemory),
        ),
      ),
    ),
);

it("starts native and app-owned subagents without the parent's protection or annotation", () => {
  for (const creationSource of ["provider", "mcp"] as const) {
    const parentThread = {
      ...makeParentThread(),
      persistent: true,
      annotation: {
        body: "Parent note",
        anchorMessageId: MessageId.make("message:parent-note"),
        createdAt: DateTime.formatIso(parentCreatedAt),
        updatedAt: DateTime.formatIso(parentCreatedAt),
        resolvedAt: null,
      },
    } satisfies OrchestrationV2AppThread;
    const childThread = makeSubagentChildThread({
      parentThread,
      childThreadId,
      parentNodeId: NodeId.make("node:subagent-parent"),
      activeProviderThreadId: null,
      providerInstanceId: childProviderInstanceId,
      modelSelection: childModelSelection,
      title: "Independent helper",
      now: childCreatedAt,
      createdBy: "agent",
      creationSource,
    });
    assert.isFalse(childThread.persistent);
    assert.isNull(childThread.annotation);
    assert.isTrue(parentThread.persistent);
    assert.equal(parentThread.annotation.body, "Parent note");
  }
});

it("does not inherit the parent's ordinary creator history or placement for either subagent kind", () => {
  for (const creationSource of ["provider", "mcp"] as const) {
    const parentThread = {
      ...makeParentThread(),
      createdBy: "agent" as const,
      creationSource: "mcp" as const,
      creatorThreadId: ThreadId.make("thread:ordinary-creator"),
      creatorOrigin: {
        kind: "thread_launch" as const,
        environmentId: EnvironmentId.make("origin"),
        threadId: ThreadId.make("thread:ordinary-creator"),
      },
      creatorGrouping: "grouped" as const,
    };
    const childThread = makeSubagentChildThread({
      parentThread,
      childThreadId,
      parentNodeId: NodeId.make("node:subagent-parent"),
      activeProviderThreadId: null,
      providerInstanceId: childProviderInstanceId,
      modelSelection: childModelSelection,
      title: "Review helper",
      now: childCreatedAt,
      createdBy: "agent",
      creationSource,
    });
    assert.isFalse("creatorThreadId" in childThread);
    assert.isFalse("creatorOrigin" in childThread);
    assert.isFalse("creatorGrouping" in childThread);
    assert.equal(childThread.lineage.parentThreadId, parentThread.id);
    assert.equal(childThread.lineage.relationshipToParent, "subagent");
    assert.equal(childThread.creationSource, creationSource);
    assert.equal(parentThread.creatorThreadId, "thread:ordinary-creator");
    assert.equal(parentThread.creatorGrouping, "grouped");
  }
});

it("omits retired dashboard requests from both subagent kinds", () => {
  for (const creationSource of ["provider", "mcp"] as const) {
    const request = {
      id: "parent-qa",
      title: "Check the parent result",
      body: "Verify the parent thread's work.",
      kind: "qa" as const,
      status: "open" as const,
      priority: "normal" as const,
      effort: "focused" as const,
      requiresComputer: true,
      createdAt: DateTime.formatIso(parentCreatedAt),
      updatedAt: DateTime.formatIso(snoozedAt),
    };
    const storedParent = { ...makeParentThread(), dashboardItems: [request] };
    const parentThread = decodeAppThread(storedParent);
    const childThread = makeSubagentChildThread({
      parentThread,
      childThreadId,
      parentNodeId: NodeId.make("node:subagent-parent"),
      activeProviderThreadId: null,
      providerInstanceId: childProviderInstanceId,
      modelSelection: childModelSelection,
      title: "Review helper",
      now: childCreatedAt,
      createdBy: "agent",
      creationSource,
    });

    assert.notProperty(childThread, "dashboardItems");
    assert.deepEqual(storedParent.dashboardItems, [request]);
  }
});

it("keeps a running Project Action on its parent for both subagent kinds", () => {
  const parentThread = {
    ...makeParentThread(),
    actionResume: {
      runId: "action:parent-ci",
      threadId: parentThreadId,
      projectId: makeParentThread().projectId,
      actionId: "quick-ci",
      actionName: "Run Quick CI",
      terminalId: "terminal:parent-ci",
      outcome: "running" as const,
      delivery: "armed" as const,
      startedAt: DateTime.formatIso(snoozedAt),
      finishedAt: null,
      exitCode: null,
      exitSignal: null,
    },
  };
  for (const creationSource of ["provider", "mcp"] as const) {
    const child = makeSubagentChildThread({
      parentThread,
      childThreadId,
      parentNodeId: NodeId.make("node:subagent-parent"),
      activeProviderThreadId: null,
      providerInstanceId: childProviderInstanceId,
      modelSelection: childModelSelection,
      title: "Review helper",
      now: childCreatedAt,
      createdBy: "agent",
      creationSource,
    });
    assert.isNull(child.actionResume);
    assert.equal(parentThread.actionResume.outcome, "running");
    assert.equal(parentThread.actionResume.threadId, parentThreadId);
  }
});

function taskFixture() {
  const projection = ProjectionStore.emptyProjection({
    type: "thread.created",
    id: EventId.make("task-fixture"),
    threadId: parentThreadId,
    occurredAt: parentCreatedAt,
    payload: makeParentThread(),
  });
  const run: OrchestrationV2Run = {
    id: RunId.make("initial"),
    threadId: parentThreadId,
    ordinal: 1,
    providerInstanceId: parentProviderInstanceId,
    modelSelection: parentModelSelection,
    providerThreadId: null,
    userMessageId: MessageId.make("prompt"),
    rootNodeId: NodeId.make("root"),
    activeAttemptId: RunAttemptId.make("attempt"),
    status: "completed",
    requestedAt: parentCreatedAt,
    startedAt: parentCreatedAt,
    completedAt: childCreatedAt,
    checkpointId: null,
    contextHandoffId: null,
  };
  return { projection: { ...projection, runs: [run] }, run };
}

it("reports the run that ended last, not the highest ordinal", () => {
  const { projection, run } = taskFixture();
  const ended = (ordinal: number, completedAt: string): OrchestrationV2Run => ({
    ...run,
    id: RunId.make(`run:${ordinal}`),
    ordinal,
    completedAt: DateTime.makeUnsafe(completedAt),
  });
  const progress = delegatedTaskProgress({
    ...projection,
    runs: [
      { ...run, status: "cancelled" },
      ended(4, "2026-07-24T10:00:00.000Z"),
      ended(2, "2026-07-24T10:05:00.000Z"),
      ended(3, "2026-07-24T10:10:00.000Z"),
    ],
  });
  assert.equal(progress.state, "result_available");
  assert.equal(progress.resultRun?.ordinal, 3);
});

it("waits for nested work and retains the report across monitor acknowledgements", () => {
  const { projection, run } = taskFixture();
  assert.equal(
    delegatedTaskProgress({ ...projection, subagents: [{ status: "running" }] }).state,
    "waiting_for_children",
  );
  assert.equal(
    delegatedTaskProgress({ ...projection, subagents: [{ status: "completed" }] }).state,
    "result_available",
  );
  assert.equal(
    delegatedTaskProgress({ ...projection, subagents: [{ status: "idle" }] }).state,
    "result_available",
  );
  for (const state of ["pending", "claimed"] as const) {
    assert.equal(
      delegatedTaskProgress({
        ...projection,
        subagents: [{ status: "idle", completionDelivery: { state, observedByRunId: null } }],
      }).state,
      "result_available",
    );
    assert.equal(
      delegatedTaskProgress({
        ...projection,
        subagents: [{ status: "completed", completionDelivery: { state, observedByRunId: null } }],
      }).state,
      "waiting_for_children",
    );
  }
  for (const state of ["acknowledged", "delivered", "disposed"] as const) {
    assert.equal(
      delegatedTaskProgress({
        ...projection,
        subagents: [{ status: "completed", completionDelivery: { state, observedByRunId: null } }],
      }).state,
      "result_available",
    );
  }
  for (const [awaited, state] of [
    [true, "waiting_for_children"],
    [false, "result_available"],
  ] as const) {
    assert.equal(
      delegatedTaskProgress({
        ...projection,
        providerThreads: [
          {
            pendingBackgroundTasks: [
              { taskId: "background-audit", kind: "command", ...(awaited ? { awaited } : {}) },
              { taskId: "log-watcher", kind: "monitor" },
            ],
          },
        ],
      }).state,
      state,
    );
  }
  const pending = {
    ...run,
    id: RunId.make("followup"),
    ordinal: 2,
    status: "queued" as const,
    startedAt: null,
  };
  assert.equal(delegatedTaskProgress({ ...projection, runs: [run, pending] }).state, "working");
  const cancelled = { ...run, status: "cancelled" as const };
  const held = delegatedTaskProgress({
    ...projection,
    runs: [cancelled, { ...pending, queueHeld: true }],
  });
  assert.equal(held.state, "result_available");
  assert.equal(held.resultRun?.id, cancelled.id);
  const obligation = {
    actionRunId: "owned-action",
    messageId: pending.userMessageId,
    owner: {
      parentEnvironmentId: EnvironmentId.make("parent-environment"),
      parentThreadId,
      taskId: NodeId.make("owned-task"),
      sourceRunId: run.id,
    },
    state: "transferred" as const,
    continuationRunId: pending.id,
  };
  assert.equal(
    delegatedTaskProgress({
      ...projection,
      runs: [
        { ...run, actionObligations: [obligation] },
        { ...pending, queueHeld: true },
      ],
    }).state,
    "working",
  );
  const watchOwner = obligation.owner;
  const watch = {
    generation: "watch-generation",
    key: { host: "github.com", repository: "example/project", number: 1 },
    owner: watchOwner,
    sourceAttemptId: RunAttemptId.make("watch-attempt"),
    state: "active" as const,
  };
  assert.equal(
    delegatedTaskProgress({
      ...projection,
      runs: [{ ...run, pullRequestWatchObligations: [watch] }],
    }).state,
    "working",
  );
  const watchContinuation = {
    generation: watch.generation,
    owner: watchOwner,
    messageId: pending.userMessageId,
  };
  const wake = { ...pending, queueHeld: true, pullRequestWatchContinuation: watchContinuation };
  assert.equal(
    delegatedTaskProgress({
      ...projection,
      runs: [
        { ...run, pullRequestWatchObligations: [{ ...watch, state: "ended" as const }] },
        wake,
      ],
      messages: [
        {
          runId: wake.id,
          createdBy: "system",
          notification: { source: { kind: "monitor" }, outcome: "updated", summary: "PR changed" },
        },
      ],
    }).state,
    "working",
  );
  const report = { ...pending, status: "completed" as const, startedAt: parentCreatedAt };
  const monitor = { ...report, id: RunId.make("monitor"), ordinal: 3 };
  const artifacts = makeSubagentConversationArtifacts({
    messageId: MessageId.make("monitor-message"),
    turnItemId: TurnItemId.make("monitor-item"),
    threadId: parentThreadId,
    rootNodeId: NodeId.make("root"),
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    role: "user",
    text: "Monitor update",
    ordinal: 3,
    now: childCreatedAt,
  });
  const update = {
    ...artifacts.message,
    runId: monitor.id,
    notification: {
      source: { kind: "monitor" as const },
      outcome: "updated" as const,
      summary: "Monitor update",
    },
  };
  const progress = delegatedTaskProgress({
    ...projection,
    runs: [run, report, monitor],
    messages: [update],
  });
  assert.equal(progress.state, "result_available");
  assert.equal(progress.resultRun?.id, report.id);
  // A task still waiting when the wake ran gets that run's outcome, not its earlier report.
  assert.equal(
    delegatedTaskProgress(
      { ...projection, runs: [run, report, monitor], messages: [update] },
      { unsettled: true },
    ).resultRun?.id,
    monitor.id,
  );
  // A monitor-woken run can stop the awaited work itself, so it holds the task until it ends.
  const executing = { ...monitor, status: "running" as const, completedAt: null };
  assert.equal(
    delegatedTaskProgress({ ...projection, runs: [run, report, executing], messages: [update] })
      .state,
    "working",
  );
  const failed = delegatedTaskProgress({
    ...projection,
    runs: [run, report, { ...monitor, status: "failed" }],
    messages: [update],
  });
  assert.equal(failed.state, "result_available");
  assert.equal(failed.resultRun?.id, monitor.id);
  // A usage limit leaves later wakes queued without a hold, so a queued update holds nothing.
  const queuedUpdate = {
    ...monitor,
    status: "queued" as const,
    startedAt: null,
    completedAt: null,
  };
  assert.equal(
    delegatedTaskProgress({
      ...projection,
      runs: [run, { ...report, status: "failed" }, queuedUpdate],
      messages: [update],
    }).state,
    "result_available",
  );
  const ended = { ...report, id: RunId.make("monitor-ended"), ordinal: 4 };
  const afterMonitorEnded = delegatedTaskProgress({
    ...projection,
    runs: [run, report, monitor, ended],
    messages: [
      update,
      {
        ...artifacts.message,
        runId: ended.id,
        notification: {
          source: { kind: "monitor" },
          outcome: "completed",
          summary: 'Monitor "ticks" finished',
        },
      },
    ],
  });
  assert.equal(afterMonitorEnded.resultRun?.id, ended.id);
});

it("keeps the report when a run queued behind it ends without assistant text", () => {
  const { projection, run } = taskFixture();
  const report = makeSubagentConversationArtifacts({
    messageId: MessageId.make("report"),
    turnItemId: TurnItemId.make("report"),
    threadId: parentThreadId,
    rootNodeId: NodeId.make("root"),
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    role: "assistant",
    text: "REPORT-OK",
    ordinal: 1,
    now: childCreatedAt,
  });
  const queued: OrchestrationV2Run = {
    ...run,
    id: RunId.make("queued-after-report"),
    ordinal: 2,
    userMessageId: MessageId.make("queued-message"),
    startedAt: DateTime.makeUnsafe("2026-07-24T10:00:00.000Z"),
    completedAt: DateTime.makeUnsafe("2026-07-24T10:00:01.000Z"),
  };
  for (const notification of [
    undefined,
    {
      source: { kind: "command" as const },
      outcome: "completed" as const,
      summary: "1 command finished",
    },
  ]) {
    const child = {
      ...projection,
      runs: [run, queued],
      messages: [
        { ...report.message, runId: run.id },
        {
          ...report.message,
          id: MessageId.make("queued-message"),
          runId: queued.id,
          role: "user" as const,
          text: "ACK-SILENT",
          ...(notification ? { notification } : {}),
        },
      ],
      turnItems: [{ ...report.turnItem, runId: run.id }],
    };
    const progress = delegatedTaskProgress(child);
    assert.equal(progress.state, "result_available");
    assert.equal(subagentResultForRun(child, progress.resultRun!).text, "REPORT-OK");
    // Another task's run, or one that did not complete, keeps its own outcome.
    for (const other of [
      { ...queued, delegatedTaskId: NodeId.make("follow-up") },
      { ...queued, status: "interrupted" as const },
    ]) {
      assert.notInclude(
        subagentResultForRun({ ...child, runs: [run, other] }, other).text,
        "REPORT-OK",
      );
    }
  }
});

it("exposes the provider failure rather than a progress message from the failed run", () => {
  const { projection, run } = taskFixture();
  const failedRun = { ...run, status: "failed" as const };
  const artifacts = makeSubagentConversationArtifacts({
    messageId: MessageId.make("progress"),
    turnItemId: TurnItemId.make("error"),
    threadId: parentThreadId,
    rootNodeId: NodeId.make("root"),
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    role: "assistant",
    text: "Starting the audit.",
    ordinal: 1,
    now: childCreatedAt,
  });
  if (artifacts.turnItem.type !== "assistant_message") throw new Error("Expected assistant item");
  const failure = {
    class: "unknown" as const,
    message: "You've hit your usage limit. Try again Sep 14 at 7:20 PM.",
    code: null,
    retryable: false,
  };
  const result = subagentResultForRun(
    {
      ...projection,
      messages: [{ ...artifacts.message, runId: run.id }],
      turnItems: [{ ...artifacts.turnItem, type: "error", runId: run.id, failure }],
    },
    failedRun,
  );
  assert.equal(result.text, failure.message);
  assert.equal(result.turnItemId, artifacts.turnItem.id);
  assert.isNull(result.messageId);
});

it("reports a provider's stop reason with and without assistant progress", () => {
  const { projection, run } = taskFixture();
  const notice = {
    id: IdAllocator.derive.runSignalTurnItem({
      runId: run.id,
      signal: PROVIDER_STOP_REASON_SIGNAL,
    }),
    threadId: parentThreadId,
    runId: run.id,
    nodeId: NodeId.make("root"),
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 98,
    status: "completed",
    title: "Stopped by the provider",
    startedAt: childCreatedAt,
    completedAt: childCreatedAt,
    updatedAt: childCreatedAt,
    type: "system_notice",
    level: "warning",
    message: "sessionStart hook (user): Plugin guard blocked this session.",
  } satisfies OrchestrationV2TurnItem;
  assert.equal(
    subagentResultForRun({ ...projection, turnItems: [notice] }, run).text,
    `Child task completed without an assistant result.\n\n${notice.message}`,
  );
  const progress = makeSubagentConversationArtifacts({
    messageId: MessageId.make("before-hook-stop"),
    turnItemId: TurnItemId.make("before-hook-stop"),
    threadId: parentThreadId,
    rootNodeId: NodeId.make("root"),
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    role: "assistant",
    text: "I am checking the remaining files.",
    ordinal: 1,
    now: childCreatedAt,
  });
  assert.equal(
    subagentResultForRun(
      {
        ...projection,
        messages: [{ ...progress.message, runId: run.id }],
        turnItems: [{ ...progress.turnItem, runId: run.id }, notice],
      },
      run,
    ).text,
    `${progress.message.text}\n\n${notice.message}`,
  );
  const interruptResult = {
    ...notice,
    id: IdAllocator.derive.runSignalTurnItem({ runId: run.id, signal: "interrupt-result" }),
    status: "interrupted",
    title: "Interrupted",
    type: "run_interrupt_result",
  } satisfies OrchestrationV2TurnItem;
  assert.equal(
    subagentResultForRun(
      {
        ...projection,
        messages: [{ ...progress.message, runId: run.id }],
        turnItems: [{ ...progress.turnItem, runId: run.id }, interruptResult],
      },
      { ...run, status: "interrupted" },
    ).text,
    `${progress.message.text}\n\n${notice.message}`,
  );
});

it("keeps the final report of a run that failed after its turn ended", () => {
  const { projection, run } = taskFixture();
  const failedRun = { ...run, status: "failed" as const };
  const artifacts = makeSubagentConversationArtifacts({
    messageId: MessageId.make("report"),
    turnItemId: TurnItemId.make("report"),
    threadId: parentThreadId,
    rootNodeId: NodeId.make("root"),
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    role: "assistant",
    text: "Review complete: no blocking issues.",
    ordinal: 1,
    now: childCreatedAt,
  });
  if (artifacts.turnItem.type !== "assistant_message") throw new Error("Expected assistant item");
  const failure = {
    class: "unknown" as const,
    message: "Connection failed repeatedly",
    code: null,
    retryable: false,
  };
  const result = subagentResultForRun(
    {
      ...projection,
      messages: [{ ...artifacts.message, runId: run.id }],
      turnItems: [
        { ...artifacts.turnItem, runId: run.id },
        {
          ...artifacts.turnItem,
          id: TurnItemId.make("error"),
          ordinal: 2,
          type: "error",
          runId: run.id,
          failure,
        },
      ],
    },
    failedRun,
  );
  assert.include(result.text, failure.message);
  assert.include(result.text, "Review complete: no blocking issues.");
});

it("orders a task's assistant messages by turn item, not by timestamps", () => {
  const { projection, run } = taskFixture();
  const at = DateTime.makeUnsafe("2026-07-24T10:05:00.000Z");
  const message = (id: string, text: string, ordinal: number) => {
    const artifacts = makeSubagentConversationArtifacts({
      messageId: MessageId.make(id),
      turnItemId: TurnItemId.make(id),
      threadId: parentThreadId,
      rootNodeId: NodeId.make("root"),
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      role: "assistant",
      text,
      ordinal,
      now: at,
    });
    return {
      message: { ...artifacts.message, runId: run.id },
      turnItem: { ...artifacts.turnItem, runId: run.id },
    };
  };
  const progress = message("progress", "Starting step 0.", 1);
  const report = message("report", "All steps passed.", 2);
  const result = subagentResultForRun(
    {
      ...projection,
      messages: [progress.message, report.message],
      turnItems: [report.turnItem, progress.turnItem],
    },
    run,
  );
  assert.equal(result.text, "All steps passed.");
  assert.equal(result.messageId, report.message.id);
  assert.equal(result.turnItemId, report.turnItem.id);
  const reported = { runAttemptId: run.activeAttemptId, ordinal: 1, model: "gpt-5.4-mini" };
  assert.equal(
    subagentResultForRun(
      { ...projection, messages: [report.message], providerTurns: [reported as never] },
      run,
    ).text,
    "Requested model gpt-5.4; the provider reported running gpt-5.4-mini.\n\nAll steps passed.",
  );
  const discarded = subagentResultForRun(
    { ...projection, messages: [progress.message], turnItems: [progress.turnItem] },
    {
      ...run,
      status: "interrupted",
      actionObligations: [
        {
          actionRunId: "discarded",
          messageId: MessageId.make("discarded"),
          owner: {
            parentEnvironmentId: EnvironmentId.make("parent"),
            parentThreadId,
            taskId: NodeId.make("task"),
            sourceRunId: run.id,
          },
          state: "disposed",
        },
      ],
    },
  );
  assert.deepEqual(discarded, {
    text: "Child task ended with status interrupted.",
    messageId: null,
    turnItemId: null,
  });
  for (const status of ["cancelled", "interrupted"] as const) {
    const stoppedWatch = subagentResultForRun(
      { ...projection, messages: [progress.message], turnItems: [progress.turnItem] },
      {
        ...run,
        status,
        pullRequestWatchObligations: [
          {
            generation: "stopped-watch",
            key: { host: "github.com", repository: "example/project", number: 1 },
            sourceAttemptId: RunAttemptId.make("stopped-attempt"),
            owner: {
              parentEnvironmentId: EnvironmentId.make("parent"),
              parentThreadId,
              taskId: NodeId.make("task"),
              sourceRunId: run.id,
            },
            state: "disposed",
            disposalReason: "lifecycle",
          },
        ],
      },
    );
    assert.deepEqual(stoppedWatch, {
      text: `Child task ended with status ${status}.`,
      messageId: null,
      turnItemId: null,
    });
  }
});

it.effect("ends an orphaned native subagent's node when only its record already ended", () =>
  Effect.gen(function* () {
    const id = NodeId.make("node:orphaned-native-subagent");
    const subagent = { id, origin: "provider_native", status: "running", runId: null };
    const events = yield* endOrphanedNativeSubagent({
      projection: {
        subagents: [subagent],
        nodes: [{ id, status: "running", runId: null }],
        turnItems: [],
      } as never,
      subagentId: id,
      status: "cancelled",
      now: yield* DateTime.now,
      emitted: [
        { type: "subagent.updated", payload: { ...subagent, status: "cancelled" } },
      ] as never,
      allocateEventId: () => Effect.succeed(EventId.make("event:orphaned-native-subagent")),
    });
    assert.deepEqual(
      events.map((event) => [event.type, event.type === "node.updated" && event.payload.status]),
      [["node.updated", "cancelled"]],
    );
  }),
);

it.effect("ends a runless root turn's items when its node already ended", () =>
  Effect.gen(function* () {
    const root = {
      id: NodeId.make("node:runless-root"),
      kind: "root_turn",
      status: "running",
      runId: null,
    };
    const item = (id: string) => ({ id, nodeId: root.id, runId: null, status: "running" });
    const events = yield* endRunlessRootTurns({
      threadId: childThreadId,
      providerInstanceId: parentProviderInstanceId,
      projection: {
        nodes: [root],
        providerTurns: [],
        turnItems: [item("turn-item:command"), item("turn-item:reasoning")],
      } as never,
      status: "cancelled",
      now: yield* DateTime.now,
      emitted: [
        {
          type: "turn-item.updated",
          payload: { ...item("turn-item:command"), status: "cancelled" },
        },
        { type: "node.updated", payload: { ...root, status: "cancelled" } },
      ] as never,
      allocateEventId: () => Effect.succeed(EventId.make("event:runless-root")),
    });
    assert.deepEqual(
      events.map(
        (event) => `${event.type} ${event.type === "turn-item.updated" && event.payload.id}`,
      ),
      ["turn-item.updated turn-item:reasoning"],
    );
  }),
);
