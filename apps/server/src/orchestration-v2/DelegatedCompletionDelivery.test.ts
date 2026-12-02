import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Tracer from "effect/Tracer";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import {
  seedParentWithTerminalTask,
  runEvent,
} from "./DelegatedCompletionDelivery.fixtures.testkit.ts";
import { layerTest } from "./DelegatedCompletionDelivery.layers.testkit.ts";

const batchPendingSiblingsOnAcceptance = () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("mailbox-batch");
    const runId = RunId.make("mailbox-parent");
    const taskId = NodeId.make("mailbox-first");
    const messageId = MessageId.make(`message:delegated-delivery:${threadId}`);
    yield* seedParentWithTerminalTask({
      threadId,
      runId,
      projectId: ProjectId.make("mailbox-project"),
      rootNodeId: NodeId.make("mailbox-root"),
      taskId,
      deliveryState: "claimed",
      completionWake: "always",
      deliveryTaskIds: [taskId],
      now,
    });
    const projection = yield* orchestrator.getThreadProjection(threadId);
    const task = projection.subagents[0]!;
    const pendingIds = [NodeId.make("mailbox-second"), NodeId.make("mailbox-third")];
    yield* sink.write({
      events: [
        {
          id: EventId.make("mailbox-message"),
          type: "message.updated",
          threadId,
          runId,
          occurredAt: now,
          payload: {
            id: messageId,
            threadId,
            runId,
            nodeId: task.parentNodeId,
            role: "user",
            text: "Background task finished",
            attachments: [],
            streaming: false,
            createdBy: "agent",
            creationSource: "server",
            createdAt: now,
            updatedAt: now,
            delegatedCompletion: { parentRunId: runId, generation: 1, taskIds: [taskId] },
          },
        },
        ...pendingIds.map((id) => ({
          id: EventId.make(`event:${id}`),
          type: "subagent.updated" as const,
          threadId,
          runId,
          nodeId: id,
          occurredAt: now,
          payload: {
            ...task,
            id,
            completionDelivery: { state: "pending" as const, observedByRunId: null },
          },
        })),
      ],
    });
    // The dispatch also offers the next wake after its commit; only the acceptance's own reads count.
    const acceptReads: string[] = [];
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        const end = span.end.bind(span);
        span.end = (time, exit) => {
          end(time, exit);
          const query = span.attributes.get("db.query.text");
          let parent = Option.getOrUndefined(span.parent);
          while (
            parent?._tag === "Span" &&
            parent.name !== "orchestrationV2.notificationAccepted"
          ) {
            parent = Option.getOrUndefined(parent.parent);
          }
          if (typeof query === "string" && parent !== undefined) acceptReads.push(query);
        };
        return span;
      },
    });
    yield* orchestrator
      .dispatch({
        type: "notification.delivery.accept",
        commandId: CommandId.make("accept-first"),
        threadId,
        messageId,
      })
      .pipe(Effect.withTracer(tracer));
    const projectionReads = acceptReads.filter((query) =>
      query.includes("FROM orchestration_v2_projection_"),
    );
    assert.isNotEmpty(projectionReads);
    for (const query of projectionReads) {
      assert.notMatch(query, /FROM orchestration_v2_projection_(nodes|turn_items|run_attempts)\b/);
      if (query.includes("FROM orchestration_v2_projection_messages")) {
        assert.isTrue(query.includes("message_id IN") || query.includes("COUNT(*)"), query);
      }
      if (/SELECT payload_json\s+FROM orchestration_v2_projection_runs\b/.test(query)) {
        assert.include(query, "run_id IN");
      }
    }
    const accepted = yield* orchestrator.getThreadProjection(threadId);
    assert.equal(
      accepted.subagents.find((row) => row.id === taskId)?.completionDelivery?.state,
      "delivered",
    );
    const cohort = accepted.runs.find((row) => row.id === runId)?.delegatedCompletion;
    assert.deepEqual(cohort?.delivery?.taskIds, pendingIds);
    assert.equal(cohort?.delivery?.generation, 2);
    for (const id of pendingIds) {
      assert.deepEqual(accepted.subagents.find((row) => row.id === id)?.completionDelivery, {
        state: "claimed",
        observedByRunId: null,
      });
    }
    yield* orchestrator.dispatch({
      type: "notification.delivery.accept",
      commandId: CommandId.make("repeat-old-acceptance"),
      threadId,
      messageId,
    });
    const duplicate = yield* orchestrator.getThreadProjection(threadId);
    assert.deepEqual(duplicate.runs.find((row) => row.id === runId)?.delegatedCompletion, cohort);
  });

const batchSettledOnlySiblingAfterRunEnds = () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("mailbox-mixed");
    const runId = RunId.make("mailbox-mixed-parent");
    const taskId = NodeId.make("mailbox-mixed-always");
    const siblingId = NodeId.make("mailbox-mixed-settled-only");
    const messageId = MessageId.make(`message:delegated-delivery:${threadId}`);
    yield* seedParentWithTerminalTask({
      threadId,
      runId,
      projectId: ProjectId.make("mailbox-mixed-project"),
      rootNodeId: NodeId.make("mailbox-mixed-root"),
      taskId,
      deliveryState: "claimed",
      completionWake: "always",
      deliveryTaskIds: [taskId],
      now,
    });
    const projection = yield* orchestrator.getThreadProjection(threadId);
    const task = projection.subagents[0]!;
    const spawningRun = projection.runs.find((row) => row.id === runId)!;
    yield* sink.write({
      events: [
        {
          ...runEvent({ threadId, runId, ordinal: 1, status: "cancelled", now }),
          payload: { ...spawningRun, status: "cancelled" as const, completedAt: now },
        },
        runEvent({
          threadId,
          runId: RunId.make("mailbox-mixed-continuation"),
          ordinal: 2,
          status: "running",
          now,
        }),
        {
          id: EventId.make("mailbox-mixed-message"),
          type: "message.updated",
          threadId,
          runId,
          occurredAt: now,
          payload: {
            id: messageId,
            threadId,
            runId,
            nodeId: task.parentNodeId,
            role: "user",
            text: "Background task finished",
            attachments: [],
            streaming: false,
            createdBy: "agent",
            creationSource: "server",
            createdAt: now,
            updatedAt: now,
            delegatedCompletion: { parentRunId: runId, generation: 1, taskIds: [taskId] },
          },
        },
        {
          id: EventId.make(`event:${siblingId}`),
          type: "subagent.updated" as const,
          threadId,
          runId,
          nodeId: siblingId,
          occurredAt: now,
          payload: {
            ...task,
            id: siblingId,
            completionWake: "settled_only" as const,
            completionDelivery: { state: "pending" as const, observedByRunId: null },
          },
        },
      ],
    });
    yield* orchestrator.dispatch({
      type: "notification.delivery.accept",
      commandId: CommandId.make("accept-mixed"),
      threadId,
      messageId,
    });
    const accepted = yield* orchestrator.getThreadProjection(threadId);
    const cohort = accepted.runs.find((row) => row.id === runId)?.delegatedCompletion;
    assert.deepEqual(cohort?.delivery?.taskIds, [siblingId]);
    assert.equal(
      accepted.subagents.find((row) => row.id === siblingId)?.completionDelivery?.state,
      "claimed",
    );
  });

const buildNoticeFromLiveCohort = () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:delegated-delivery-live-cohort");
    const projectId = ProjectId.make("project:delegated-delivery-live-cohort");
    const runId = RunId.make("run:delegated-delivery-live-cohort");
    const rootNodeId = NodeId.make("node:delegated-delivery-live-cohort-root");
    const firstTaskId = NodeId.make("node:delegated-delivery-live-cohort-first");
    const secondTaskId = NodeId.make("node:delegated-delivery-live-cohort-second");
    const messageId = MessageId.make(`message:delegated-delivery:${threadId}`);

    yield* seedParentWithTerminalTask({
      threadId,
      projectId,
      runId,
      rootNodeId,
      taskId: firstTaskId,
      deliveryState: "claimed",
      completionWake: "always",
      deliveryTaskIds: [firstTaskId, secondTaskId],
      now,
    });

    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("command:delegated-delivery-live-cohort"),
      threadId,
      messageId,
      text: `Delegated task ${firstTaskId} reached a terminal state.`,
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
      delegatedCompletion: {
        parentRunId: runId,
        generation: 1,
        taskIds: [firstTaskId],
      },
    });

    const projection = yield* orchestrator.getThreadProjection(threadId);
    const message = projection.messages.find((candidate) => candidate.id === messageId);
    assert.deepEqual(message?.delegatedCompletion?.taskIds, [firstTaskId, secondTaskId]);
    assert.include(message?.text ?? "", String(firstTaskId));
    assert.include(message?.text ?? "", String(secondTaskId));
    assert.include(message?.text ?? "", "task_status");
    assert.include(message?.text ?? "", "child finished");
  });

const countDeliveredSiblingsInNotice = () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:delegated-delivery-notice-count");
    const runId = RunId.make("run:delegated-delivery-notice-count");
    const firstTaskId = NodeId.make("node:delegated-delivery-notice-count-first");
    const secondTaskId = NodeId.make("node:delegated-delivery-notice-count-second");

    yield* seedParentWithTerminalTask({
      threadId,
      projectId: ProjectId.make("project:delegated-delivery-notice-count"),
      runId,
      rootNodeId: NodeId.make("node:delegated-delivery-notice-count-root"),
      taskId: firstTaskId,
      deliveryState: "claimed",
      completionWake: "always",
      deliveryTaskIds: [firstTaskId, secondTaskId],
      parentRunStatus: "completed",
      siblingTasks: [
        { id: secondTaskId, deliveryState: "claimed" },
        {
          id: NodeId.make("node:delegated-delivery-notice-count-earlier"),
          deliveryState: "delivered",
        },
      ],
      now,
    });

    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("command:delegated-delivery-notice-count"),
      threadId,
      messageId: MessageId.make(`message:delegated-delivery:${threadId}`),
      text: "Delegated tasks reached a terminal state.",
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
      delegatedCompletion: { parentRunId: runId, generation: 1, taskIds: [firstTaskId] },
    });

    const projection = yield* orchestrator.getThreadProjection(threadId);
    const notice = projection.turnItems.find((item) => item.type === "notification");
    assert.match(
      notice?.type === "notification" ? notice.summary : "",
      /^2 of 3 delegated tasks finished:/,
    );
  });

const referToOversizedInlineResultsCases = [
  {
    name: "oversized UTF-8 result",
    first: "界".repeat(6_000),
    second: "small result",
    inlineFirst: false,
    inlineSecond: true,
  },
  {
    name: "combined results",
    first: "a".repeat(10_000),
    second: "b".repeat(10_000),
    inlineFirst: true,
    inlineSecond: false,
  },
];

const referToOversizedInlineResults = (
  testCase: (typeof referToOversizedInlineResultsCases)[number],
) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make(`thread:inline-budget:${testCase.name}`);
    const runId = RunId.make(`run:inline-budget:${testCase.name}`);
    const firstTaskId = NodeId.make(`node:inline-first:${testCase.name}`);
    const secondTaskId = NodeId.make(`node:inline-second:${testCase.name}`);
    const messageId = MessageId.make(`message:delegated-delivery:${threadId}`);
    yield* seedParentWithTerminalTask({
      threadId,
      projectId: ProjectId.make(`project:inline-budget:${testCase.name}`),
      runId,
      rootNodeId: NodeId.make(`node:inline-budget:${testCase.name}`),
      taskId: firstTaskId,
      deliveryState: "claimed",
      completionWake: "always",
      deliveryTaskIds: [firstTaskId, secondTaskId],
      now,
    });
    const parent = yield* orchestrator.getThreadProjection(threadId);
    const task = parent.subagents[0]!;
    yield* sink.write({
      events: [
        { id: firstTaskId, result: testCase.first, status: "failed" as const },
        { id: secondTaskId, result: testCase.second, status: "cancelled" as const },
      ].map(({ id, result, status }) => ({
        id: EventId.make(`event:inline-budget:${id}`),
        type: "subagent.updated" as const,
        threadId,
        runId,
        nodeId: id,
        occurredAt: now,
        payload: {
          ...task,
          id,
          result,
          status,
          title: "Inspect regression",
          childThreadId: ThreadId.make(`thread:inline-budget-child:${id}`),
        },
      })),
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`command:inline-budget:${testCase.name}`),
      threadId,
      messageId,
      text: "Delegated tasks completed.",
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
      delegatedCompletion: {
        parentRunId: runId,
        generation: 1,
        taskIds: [firstTaskId, secondTaskId],
      },
    });
    const projection = yield* orchestrator.getThreadProjection(threadId);
    const message = projection.messages.find((candidate) => candidate.id === messageId)!;
    assert.equal(message.text.includes(testCase.first), testCase.inlineFirst);
    assert.equal(message.text.includes(testCase.second), testCase.inlineSecond);
    const deferredTaskId = testCase.inlineFirst ? secondTaskId : firstTaskId;
    assert.include(
      message.text,
      `Delegated task ${deferredTaskId} (Inspect regression) in child thread thread:inline-budget-child:${deferredTaskId} [${testCase.inlineFirst ? "cancelled" : "failed"}]`,
    );
    assert.include(message.text, `Use task_status with taskId ${deferredTaskId}`);
    assert.deepEqual(message.delegatedCompletion?.taskIds, [firstTaskId, secondTaskId]);
    assert.equal(
      projection.subagents.find((candidate) => candidate.id === deferredTaskId)?.result,
      testCase.inlineFirst ? testCase.second : testCase.first,
    );
  });

it.layer(layerTest)("delegated completion delivery repairs", (it) => {
  it.effect(
    "acceptance batches pending siblings without acknowledging their results",
    batchPendingSiblingsOnAcceptance,
  );
  it.effect(
    "acceptance batches a settled_only sibling once its spawning run ended",
    batchSettledOnlySiblingAfterRunEnds,
  );
  it.effect(
    "builds completion text and metadata from the same live cohort",
    buildNoticeFromLiveCohort,
  );
  it.effect(
    "counts already delivered siblings in the completion notice",
    countDeliveredSiblingsInNotice,
  );
  it.effect.each(referToOversizedInlineResultsCases)(
    "uses task_status for $name beyond the inline budget",
    referToOversizedInlineResults,
  );
});
