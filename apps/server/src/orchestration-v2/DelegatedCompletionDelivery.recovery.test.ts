import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { assert, it, vi } from "@effect/vitest";
import {
  CheckpointId,
  CommandId,
  EventId,
  NodeId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import {
  seedParentWithTerminalTask,
  seedRestartCancelledChild,
} from "./DelegatedCompletionDelivery.fixtures.testkit.ts";
import { layerFollowupTest } from "./DelegatedCompletionDelivery.layers.testkit.ts";

const keepOwnershipThroughNestedCheckpointWakeCases = [
  "local",
  "remote",
  "remote-disposed",
] as const;

const keepOwnershipThroughNestedCheckpointWake = (
  ownership: (typeof keepOwnershipThroughNestedCheckpointWakeCases)[number],
) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
    const takeWake = requests.take.pipe(
      Effect.map(({ request, release }) => {
        release();
        return request;
      }),
    );
    const now = yield* DateTime.now;
    const threadId = ThreadId.make(`thread:completion-capture-race-${ownership}`);
    const projectId = ProjectId.make(`project:completion-capture-race-${ownership}`);
    const runId = RunId.make(`run:completion-capture-race-${ownership}`);
    const rootNodeId = NodeId.make(`node:completion-capture-race-${ownership}`);
    const checkpointId = CheckpointId.make(`checkpoint:completion-capture-race-${ownership}`);
    yield* seedParentWithTerminalTask({
      threadId,
      projectId,
      runId,
      rootNodeId,
      taskId: NodeId.make(`node:completion-capture-seed-${ownership}`),
      deliveryState: "acknowledged",
      now,
    });
    const parent = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
    const selector = {
      parentEnvironmentId: EnvironmentId.make("environment:remote-parent"),
      parentThreadId: ThreadId.make("thread:remote-parent"),
      sourceTaskId: NodeId.make(`remote-task-${ownership}`),
      delegationId: `remote-delegation-${ownership}`,
    };
    const waiting = {
      ...parent,
      status: "waiting" as const,
      ...(ownership === "local"
        ? { delegatedTaskId: NodeId.make("outer-local-task") }
        : { remoteDelegation: selector }),
    };
    if (ownership !== "local") {
      const thread = (yield* orchestrator.getThreadProjection(threadId)).thread;
      yield* sink.write({
        events: [
          {
            id: EventId.make(`remote-owner-${ownership}`),
            type: "thread.metadata-updated",
            threadId,
            occurredAt: now,
            payload: {
              ...thread,
              linkOrigin: { sessionId: "remote-session", label: "Peer" },
              remoteDelegations: [
                { ...selector, linkSessionId: "remote-session", stage: "active" },
              ],
            },
          },
        ],
      });
    }
    yield* sink.write({
      events: [
        {
          id: EventId.make(`event:completion-capture-waiting-${ownership}`),
          type: "run.updated",
          threadId,
          runId,
          occurredAt: now,
          payload: waiting,
        },
      ],
    });
    const child = yield* seedRestartCancelledChild({
      parentThreadId: threadId,
      projectId,
      parentRunId: runId,
      rootNodeId,
      name: `completion-capture-child-${ownership}`,
      completionWake: "always",
      continuationPending: false,
      runStatus: "completed",
      now,
    });
    const write = sink.writeWithEffects;
    let captured = false;
    const committedParentRuns: Array<OrchestrationV2Run> = [];
    yield* Effect.acquireUseRelease(
      Effect.sync(() =>
        vi.spyOn(sink, "writeWithEffects").mockImplementation((input) =>
          Effect.gen(function* () {
            if (
              !captured &&
              input.events.some(
                (event) =>
                  event.type === "run.updated" &&
                  event.payload.id === runId &&
                  event.payload.delegatedCompletion?.delivery != null,
              )
            ) {
              captured = true;
              // Commit capture after finalize planned its stale waiting snapshot.
              const { delegatedCompletion: _cohort, ...captureRun } = waiting;
              yield* sink.commitCommand({
                commandId: CommandId.make(`command:completion-capture-race-${ownership}`),
                threadId,
                commandType: "checkpoint.capture",
                acceptedAt: now,
                effects: [],
                events: [
                  {
                    id: EventId.make(`event:completion-capture-completed-${ownership}`),
                    type: "run.updated",
                    threadId,
                    runId,
                    occurredAt: now,
                    payload: {
                      ...captureRun,
                      status: "completed",
                      completedAt: now,
                      checkpointId,
                    },
                  },
                ],
              });
            }
            const stored = yield* write(input);
            for (const { event } of stored) {
              if (event.type === "run.updated" && event.payload.id === runId) {
                committedParentRuns.push(event.payload);
              }
            }
            return stored;
          }),
        ),
      ),
      () => orchestrator.recoverDelegatedTasks,
      (spy) => Effect.sync(() => spy.mockRestore()),
    );
    assert.isTrue(captured);
    assert.equal(committedParentRuns.length, 1);
    const committedParentRun = committedParentRuns[0];
    assert.equal(committedParentRun?.status, "completed");
    assert.deepEqual(committedParentRun?.completedAt, now);
    assert.equal(committedParentRun?.checkpointId, checkpointId);
    assert.deepEqual(committedParentRun?.delegatedCompletion?.delivery?.taskIds, [child.taskId]);
    const finished = yield* orchestrator.getThreadProjection(threadId);
    const completed = finished.runs.find((run) => run.id === runId)!;
    assert.equal(completed.status, "completed");
    assert.deepEqual(completed.completedAt, now);
    assert.equal(completed.checkpointId, checkpointId);
    assert.deepEqual(completed.delegatedCompletion?.delivery?.taskIds, [child.taskId]);
    let wake = yield* takeWake;
    while (wake.delegatedCompletion?.parentRunId !== runId) wake = yield* takeWake;
    assert.equal(wake.delegatedCompletion?.parentRunId, runId);
    const delivery = completed.delegatedCompletion!.delivery!;
    if (ownership === "remote-disposed") {
      const thread = (yield* orchestrator.getThreadProjection(threadId)).thread;
      yield* sink.write({
        events: [
          {
            id: EventId.make("dispose-nested-owner"),
            type: "thread.metadata-updated",
            threadId,
            occurredAt: now,
            payload: {
              ...thread,
              remoteDelegations: thread.remoteDelegations!.map((row) => ({
                ...row,
                stage: "disposed" as const,
              })),
            },
          },
        ],
      });
    }
    const sent = yield* Effect.result(
      orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "agent",
        creationSource: "server",
        commandId: CommandId.make(`command:completion-capture-delivery-${ownership}`),
        threadId,
        messageId: delivery.messageId,
        text: "Child finished",
        attachments: [],
        delegatedCompletion: {
          parentRunId: runId,
          generation: delivery.generation,
          taskIds: delivery.taskIds,
        },
        dispatchMode: { type: "queue_after_active" },
      }),
    );
    if (ownership === "remote-disposed") {
      assert.equal(sent._tag, "Failure");
      assert.isFalse(
        (yield* orchestrator.getThreadProjection(threadId)).runs.some(
          (run) => run.userMessageId === delivery.messageId,
        ),
      );
      return;
    }
    assert.equal(sent._tag, "Success");
    const delivered = yield* orchestrator.getThreadProjection(threadId);
    const deliveryRun = delivered.runs.find((run) => run.userMessageId === delivery.messageId);
    assert.isDefined(deliveryRun);
    assert.notEqual(deliveryRun?.status, "queued");
    if (ownership === "local") assert.equal(deliveryRun?.delegatedTaskId, waiting.delegatedTaskId);
    else {
      assert.deepEqual(deliveryRun?.remoteDelegation, selector);
      assert.isUndefined(deliveryRun?.delegatedTaskId);
    }
  });

it.layer(layerFollowupTest)("subagent follow-ups", (it) => {
  it.effect.each(keepOwnershipThroughNestedCheckpointWakeCases)(
    "keeps checkpoint completion and %s ownership through a nested wake",
    keepOwnershipThroughNestedCheckpointWake,
  );
});
