import { assert, it, vi } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import { limitRecoveryCommand } from "./UsageLimitRecoveryWorker.ts";
import {
  seedParentWithTerminalTask,
  seedRestartCancelledChild,
  reconcileCommandId,
} from "./DelegatedCompletionDelivery.fixtures.testkit.ts";
import { layerFollowupTest } from "./DelegatedCompletionDelivery.layers.testkit.ts";

const trackUsageLimitResumeAsFollowup = () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const parentThreadId = ThreadId.make("thread:limit-resume-parent");
    const projectId = ProjectId.make("project:limit-resume");
    const parentRunId = RunId.make("run:limit-resume-parent");
    const rootNodeId = NodeId.make("node:limit-resume-parent");
    yield* seedParentWithTerminalTask({
      threadId: parentThreadId,
      projectId,
      runId: parentRunId,
      rootNodeId,
      taskId: NodeId.make("node:limit-resume-seed"),
      deliveryState: "acknowledged",
      now,
    });
    const child = yield* seedRestartCancelledChild({
      parentThreadId,
      projectId,
      parentRunId,
      rootNodeId,
      name: "limit-resume-child",
      completionWake: "always",
      continuationPending: false,
      runStatus: "completed",
      now,
    });
    const childRun = (yield* orchestrator.getThreadProjection(child.childThreadId)).runs[0]!;
    yield* eventSink.write({
      commandId: reconcileCommandId("limit-resume-child-limited"),
      events: [
        {
          id: EventId.make("event:limit-resume-child-failed"),
          type: "run.updated",
          threadId: child.childThreadId,
          runId: childRun.id,
          occurredAt: now,
          payload: { ...childRun, status: "failed", completedAt: now },
        },
        {
          id: EventId.make("event:limit-resume-child-error"),
          type: "turn-item.updated",
          threadId: child.childThreadId,
          occurredAt: now,
          payload: {
            id: TurnItemId.make("turn-item:limit-resume-child-error"),
            type: "error",
            threadId: child.childThreadId,
            runId: childRun.id,
            nodeId: childRun.rootNodeId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "failed",
            title: "Usage limit reached",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            failure: {
              class: "usage_limit",
              message: "Plan limit reached.",
              code: "usageLimitExceeded",
              retryable: null,
              resetAt: DateTime.formatIso(DateTime.add(now, { minutes: 1 })),
            },
          },
        },
      ],
    });
    yield* orchestrator.recoverDelegatedTasks;
    const childShell = Effect.map(orchestrator.getShellSnapshot(), (snapshot) =>
      snapshot.threads.find((thread) => thread.id === child.childThreadId),
    );
    const arm = limitRecoveryCommand((yield* childShell)!, true, DateTime.toEpochMillis(now));
    assert(arm?.type === "thread.metadata.update" && arm.limitRecovery != null);
    yield* orchestrator.autoArmLimitRecovery({
      commandId: arm.commandId,
      threadId: arm.threadId,
      limitRecovery: arm.limitRecovery,
    });
    yield* TestClock.adjust("1 minute");
    const resume = limitRecoveryCommand(
      (yield* childShell)!,
      true,
      DateTime.toEpochMillis(yield* DateTime.now),
    );
    assert(resume?.type === "message.dispatch");
    yield* orchestrator.dispatch(resume);

    const resumed = (yield* orchestrator.getThreadProjection(child.childThreadId)).runs.find(
      (run) => run.userMessageId === resume.messageId,
    );
    assert.isDefined(resumed?.delegatedTaskId);
    const followup = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
      (task) => task.id === resumed?.delegatedTaskId,
    );
    assert.equal(followup?.childThreadId, child.childThreadId);
    assert.isNull(followup?.result);
  });

const deliverRecoveredChildAnswerBeforeFollowup = () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    // Participant locks sort by id; block on the parent before acquiring the child.
    const parentThreadId = ThreadId.make("thread:question-answer-0-parent");
    const projectId = ProjectId.make("project:question-answer");
    const parentRunId = RunId.make("run:question-answer-parent");
    const rootNodeId = NodeId.make("node:question-answer-parent");
    yield* seedParentWithTerminalTask({
      threadId: parentThreadId,
      projectId,
      runId: parentRunId,
      rootNodeId,
      taskId: NodeId.make("node:question-answer-seed"),
      deliveryState: "acknowledged",
      now,
    });
    const child = yield* seedRestartCancelledChild({
      parentThreadId,
      projectId,
      parentRunId,
      rootNodeId,
      name: "question-answer-child",
      completionWake: "always",
      continuationPending: false,
      now,
    });
    // The cancelled result is published before anyone answers the question.
    yield* orchestrator.recoverDelegatedTasks;
    assert.isNotNull(
      (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
        (task) => task.id === child.taskId,
      )?.result,
    );
    const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs.find(
      (run) => run.id === parentRunId,
    )!;
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("event:question-answer-parent-completed"),
          type: "run.updated",
          threadId: parentThreadId,
          runId: parentRunId,
          occurredAt: now,
          payload: { ...parentRun, status: "completed", completedAt: now },
        },
      ],
    });
    const requestId = RuntimeRequestId.make("request:question-answer");
    const nodeId = NodeId.make("node:question-answer-request");
    yield* eventSink.write({
      commandId: CommandId.make("command:seed-question-answer"),
      events: [
        {
          id: EventId.make("event:question-answer-request"),
          type: "runtime-request.updated",
          threadId: child.childThreadId,
          nodeId,
          occurredAt: now,
          payload: {
            id: requestId,
            nodeId,
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "user_input",
            status: "pending",
            responseCapability: { type: "message" },
            createdAt: now,
            resolvedAt: null,
          },
        },
        {
          id: EventId.make("event:question-answer-item"),
          type: "turn-item.updated",
          threadId: child.childThreadId,
          nodeId,
          occurredAt: now,
          payload: {
            id: TurnItemId.make("turn-item:question-answer"),
            type: "user_input_request",
            threadId: child.childThreadId,
            runId: child.childRunId,
            nodeId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 0,
            status: "waiting",
            title: null,
            startedAt: now,
            completedAt: null,
            updatedAt: now,
            requestId,
            questions: [{ id: "color", header: "Color", question: "Which color?", options: [] }],
          },
        },
      ],
    });

    const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
    const parentHeld = yield* Deferred.make<void>();
    const releaseParent = yield* Deferred.make<void>();
    const answerWaiting = yield* Deferred.make<void>();
    const withLock = executor.withLock;
    const parentMutation = yield* withLock(
      parentThreadId,
      Deferred.succeed(parentHeld, undefined).pipe(Effect.andThen(Deferred.await(releaseParent))),
    ).pipe(Effect.forkScoped({ startImmediately: true }));
    yield* Deferred.await(parentHeld);
    const observeLock: ThreadCommandExecutor.ThreadCommandExecutor["Service"]["withLock"] = (
      key,
      effect,
    ) =>
      key === parentThreadId
        ? Deferred.succeed(answerWaiting, undefined).pipe(Effect.andThen(withLock(key, effect)))
        : withLock(key, effect);
    const spy = vi.spyOn(executor, "withLock").mockImplementation(observeLock);
    yield* Effect.gen(function* () {
      const answer = yield* orchestrator
        .dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make("command:question-answer"),
          threadId: child.childThreadId,
          requestId,
          answers: { color: "Blue" },
        })
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Effect.raceFirst(Deferred.await(answerWaiting), Fiber.join(answer));
      const waiting = yield* orchestrator.getThreadProjection(child.childThreadId);
      assert.equal(waiting.runtimeRequests.find((row) => row.id === requestId)?.status, "pending");
      assert.isFalse((yield* executor.activeKeys).includes(child.childThreadId));
      yield* Deferred.succeed(releaseParent, undefined);
      yield* Fiber.join(parentMutation);
      yield* Fiber.join(answer);
    }).pipe(Effect.ensuring(Effect.sync(() => spy.mockRestore())));

    const answerRun = (yield* orchestrator.getThreadProjection(child.childThreadId)).runs.find(
      (run) => run.userMessageId === MessageId.make(`async-answer:${requestId}`),
    );
    assert.isDefined(answerRun?.delegatedTaskId);
    const followup = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
      (task) => task.id === answerRun?.delegatedTaskId,
    );
    assert.equal(followup?.childThreadId, child.childThreadId);
    assert.isNull(followup?.result);
    assert.isTrue(
      (yield* orchestrator.getThreadShell(parentThreadId))?.pendingBackgroundTasks?.some(
        (task) => task.kind === "subagent" && task.childThreadId === child.childThreadId,
      ),
    );
  });

it.layer(layerFollowupTest)("subagent follow-ups", (it) => {
  it.effect(
    "tracks a child's usage-limit auto-resume as a follow-up",
    trackUsageLimitResumeAsFollowup,
  );
  it.effect(
    "serializes a recovered child answer with its parent and tracks the follow-up",
    deliverRecoveredChildAnswerBeforeFollowup,
  );
});
