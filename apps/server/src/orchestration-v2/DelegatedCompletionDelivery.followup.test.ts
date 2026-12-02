import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2Run,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import {
  seedParentWithTerminalTask,
  seedRestartCancelledChild,
  delegateChild,
  reconcileCommandId,
  runEvent,
} from "./DelegatedCompletionDelivery.fixtures.testkit.ts";
import {
  driver,
  modelSelection,
  layerFollowupTest,
} from "./DelegatedCompletionDelivery.layers.testkit.ts";

const seedCompletedFollowupChild = (name: string) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const parentThreadId = ThreadId.make(`thread:${name}-parent`);
    const projectId = ProjectId.make(`project:${name}`);
    const parentRunId = RunId.make(`run:${name}-parent`);
    const rootNodeId = NodeId.make(`node:${name}-parent`);
    yield* seedParentWithTerminalTask({
      threadId: parentThreadId,
      projectId,
      runId: parentRunId,
      rootNodeId,
      taskId: NodeId.make(`node:${name}-seed`),
      deliveryState: "acknowledged",
      now,
    });
    const child = yield* seedRestartCancelledChild({
      parentThreadId,
      projectId,
      parentRunId,
      rootNodeId,
      name: `${name}-child`,
      completionWake: "always",
      continuationPending: false,
      runStatus: "completed",
      now,
    });
    yield* orchestrator.recoverDelegatedTasks;
    return {
      orchestrator,
      eventSink,
      now,
      parentThreadId,
      projectId,
      parentRunId,
      rootNodeId,
      child,
    };
  });

const pauseAndResumeFollowupCards = () =>
  Effect.gen(function* () {
    const fixture = yield* seedCompletedFollowupChild("held-followup");
    const { orchestrator, eventSink, now, parentThreadId, child } = fixture;
    const { active, queued, waitForStatus } = yield* queueFollowupsForPause(fixture);
    const afterSequence = yield* eventSink.latestSequence();
    yield* orchestrator.dispatch({
      type: "thread.stop",
      threadId: child.childThreadId,
      commandId: CommandId.make("command:held-followup:stop"),
    });
    yield* waitForStatus(afterSequence, "idle");
    const paused = yield* orchestrator.getThreadProjection(parentThreadId);
    const task = paused.subagents.find((row) => row.id === queued.delegatedTaskId)!;
    assert.equal(task.status, "idle");
    assert.isNull(task.result);
    assert.equal(paused.nodes.find((row) => row.id === task.id)?.status, "idle");
    assert.equal(
      paused.turnItems.find((row) => row.type === "subagent" && row.subagentId === task.id)?.status,
      "idle",
    );
    yield* finishInterruptedActiveFollowup(fixture, active);
    const shell = (yield* orchestrator.getShellSnapshot()).threads.find(
      (row) => row.id === parentThreadId,
    )!;
    assert.isFalse((shell.pendingBackgroundTasks ?? []).some((row) => row.taskId === task.id));
    const resumeSequence = yield* eventSink.latestSequence();
    yield* orchestrator.dispatch({
      type: "queue.resume",
      threadId: child.childThreadId,
      commandId: CommandId.make("command:held-followup:resume"),
    });
    yield* waitForStatus(resumeSequence, "running");
    const resumed = yield* orchestrator.getThreadProjection(parentThreadId);
    assert.equal(resumed.subagents.find((row) => row.id === task.id)?.status, "running");
    assert.isNull(resumed.subagents.find((row) => row.id === task.id)?.result);

    const started = (yield* orchestrator.getThreadProjection(child.childThreadId)).runs.find(
      (run) => run.id === queued.id,
    )!;
    const waitingSequence = yield* eventSink.latestSequence();
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("event:held-followup-waiting"),
          type: "run.updated",
          threadId: child.childThreadId,
          runId: started.id,
          occurredAt: now,
          payload: { ...started, status: "waiting" },
        },
      ],
    });
    yield* waitForStatus(waitingSequence, "waiting");
    const waiting = yield* orchestrator.getThreadProjection(parentThreadId);
    assert.equal(waiting.subagents.find((row) => row.id === task.id)?.status, "waiting");
    assert.equal(waiting.nodes.find((row) => row.id === task.id)?.status, "waiting");
  });

const trackUserFollowupAfterCompaction = () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const now = yield* DateTime.now;
    const parentThreadId = ThreadId.make("thread:followup-compact-parent");
    const projectId = ProjectId.make("project:followup-compact");
    const parentRunId = RunId.make("run:followup-compact-parent");
    const rootNodeId = NodeId.make("node:followup-compact-parent");
    yield* seedParentWithTerminalTask({
      threadId: parentThreadId,
      projectId,
      runId: parentRunId,
      rootNodeId,
      taskId: NodeId.make("node:followup-compact-seed"),
      deliveryState: "acknowledged",
      now,
    });
    const child = yield* seedRestartCancelledChild({
      parentThreadId,
      projectId,
      parentRunId,
      rootNodeId,
      name: "followup-compact-child",
      completionWake: "always",
      continuationPending: false,
      runStatus: "completed",
      now,
    });
    yield* orchestrator.recoverDelegatedTasks;
    const tasksBefore = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.length;

    const send = (name: string, text: string) =>
      orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`command:followup-compact-${name}`),
        threadId: child.childThreadId,
        messageId: MessageId.make(`message:followup-compact-${name}`),
        text,
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
      });
    yield* send("compact", "/compact");
    yield* send("ask", "Write the next packet.");

    const runs = (yield* orchestrator.getThreadProjection(child.childThreadId)).runs;
    const runOf = (name: string) =>
      runs.find((run) => run.userMessageId === `message:followup-compact-${name}`);
    assert.isDefined(runOf("compact"));
    assert.isUndefined(runOf("compact")?.delegatedTaskId);
    assert.isDefined(runOf("ask")?.delegatedTaskId);
    assert.equal(
      (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.length,
      tasksBefore + 1,
    );
  });

const trackSiblingSendOnFinishedChild = () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const now = yield* DateTime.now;
    const parentThreadId = ThreadId.make("thread:followup-sibling-parent");
    const projectId = ProjectId.make("project:followup-sibling");
    const parentRunId = RunId.make("run:followup-sibling-parent");
    const rootNodeId = NodeId.make("node:followup-sibling-parent");
    yield* seedParentWithTerminalTask({
      threadId: parentThreadId,
      projectId,
      runId: parentRunId,
      rootNodeId,
      taskId: NodeId.make("node:followup-sibling-seed"),
      deliveryState: "acknowledged",
      now,
    });
    const child = yield* seedRestartCancelledChild({
      parentThreadId,
      projectId,
      parentRunId,
      rootNodeId,
      name: "followup-sibling-child",
      completionWake: "always",
      continuationPending: false,
      runStatus: "completed",
      now,
    });
    yield* orchestrator.recoverDelegatedTasks;
    const sibling = yield* delegateChild({
      threadId: parentThreadId,
      projectId,
      runId: parentRunId,
      rootNodeId,
      name: "followup-sibling-other-child",
      now,
    });
    const tasksBefore = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.length;

    const messageId = MessageId.make("message:followup-sibling-send");
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      createdBy: "agent",
      creationSource: "mcp",
      commandId: CommandId.make("command:followup-sibling-send"),
      threadId: child.childThreadId,
      senderThreadId: sibling.childThreadId,
      messageId,
      text: "Sleep for a while, then report.",
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
    });

    const run = (yield* orchestrator.getThreadProjection(child.childThreadId)).runs.find(
      (row) => row.userMessageId === messageId,
    );
    assert.isDefined(run?.delegatedTaskId);
    const tasks = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents;
    assert.equal(tasks.length, tasksBefore + 1);
    assert.isNull(tasks.find((task) => task.id === run?.delegatedTaskId)?.result);
  });

const seedBackgroundFollowup = (name: string) =>
  Effect.gen(function* () {
    const fixture = yield* seedCompletedFollowupChild(name);
    const { orchestrator, now, child, parentThreadId } = fixture;
    const parent = yield* orchestrator.getThreadProjection(parentThreadId);
    const childProviderThread = {
      ...parent.providerThreads[0]!,
      id: ProviderThreadId.make(`provider-thread:${name}-child`),
      appThreadId: child.childThreadId,
    };
    const roster = (label: string, runId: RunId, tasks: ReadonlyArray<string>) => ({
      id: EventId.make(`event:${name}-roster-${label}`),
      type: "provider-thread.updated" as const,
      threadId: child.childThreadId,
      runId,
      driver,
      providerInstanceId: modelSelection.instanceId,
      occurredAt: now,
      payload: {
        ...childProviderThread,
        pendingBackgroundTasks: tasks.map((taskId) => ({
          taskId,
          kind: "command" as const,
          awaited: true as const,
        })),
      },
    });
    const send = (label: string, text: string) =>
      Effect.gen(function* () {
        const messageId = MessageId.make(`message:${name}-send-${label}`);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "agent",
          creationSource: "mcp",
          commandId: CommandId.make(`command:${name}-send-${label}`),
          threadId: child.childThreadId,
          senderThreadId: parentThreadId,
          messageId,
          text,
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
        });
        return (yield* orchestrator.getThreadProjection(child.childThreadId)).runs.find(
          (run) => run.userMessageId === messageId,
        )!;
      });
    return { ...fixture, roster, send };
  });

const settleFollowupWhileOtherWorkRuns = () =>
  Effect.gen(function* () {
    const {
      orchestrator,
      eventSink,
      now,
      parentThreadId,
      projectId,
      parentRunId,
      rootNodeId,
      child,
      roster,
      send,
    } = yield* seedBackgroundFollowup("followup-own-work");
    const settledTask = (taskId: NodeId, afterSequence: number) =>
      eventSink.stream({ afterSequence, eventType: "subagent.updated" }).pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === "subagent.updated" &&
            stored.event.payload.id === taskId &&
            stored.event.payload.status === "completed",
        ),
        Stream.take(1),
        Stream.runDrain,
      );
    // Follow-up A starts awaited build a, answers and ends its turn.
    const runA = yield* send("a", "Start build a in the background and wait on it.");
    yield* eventSink.write({
      commandId: reconcileCommandId("followup-own-work-a-ended"),
      events: [
        roster("a", runA.id, ["a"]),
        {
          id: EventId.make("event:followup-own-work-a-answer"),
          type: "message.updated",
          threadId: child.childThreadId,
          runId: runA.id,
          occurredAt: now,
          payload: {
            id: MessageId.make("message:followup-own-work-a-answer"),
            threadId: child.childThreadId,
            runId: runA.id,
            nodeId: null,
            role: "assistant",
            text: "A-DONE",
            attachments: [],
            streaming: false,
            createdBy: "agent",
            creationSource: "server",
            createdAt: now,
            updatedAt: now,
          },
        },
        {
          id: EventId.make("event:followup-own-work-a-completed"),
          type: "run.updated",
          threadId: child.childThreadId,
          runId: runA.id,
          occurredAt: now,
          payload: { ...runA, status: "completed", startedAt: now, completedAt: now },
        },
      ],
    });
    yield* orchestrator.recoverDelegatedTasks;

    // Follow-up B starts awaited build b and is still running.
    const runB = yield* send("b", "Start build b in the background and wait on it.");
    yield* eventSink.write({
      commandId: reconcileCommandId("followup-own-work-b-started"),
      events: [
        {
          id: EventId.make("event:followup-own-work-b-running"),
          type: "run.updated",
          threadId: child.childThreadId,
          runId: runB.id,
          occurredAt: now,
          payload: { ...runB, status: "running", startedAt: now },
        },
        roster("ab", runB.id, ["a", "b"]),
      ],
    });
    // Run updates react in order, so the barrier settling means B's start was handled too.
    const barrier = yield* seedRestartCancelledChild({
      parentThreadId,
      projectId,
      parentRunId,
      rootNodeId,
      name: "followup-own-work-barrier",
      completionWake: "always",
      continuationPending: false,
      runStatus: "completed",
      now,
    });
    const beforeBarrier = yield* eventSink.latestSequence();
    yield* eventSink.write({
      events: [
        {
          ...runEvent({
            threadId: barrier.childThreadId,
            runId: barrier.childRunId,
            ordinal: 1,
            status: "completed",
            now,
          }),
          id: EventId.make("event:followup-own-work-barrier-ended"),
        },
      ],
    });
    yield* settledTask(barrier.taskId, beforeBarrier);
    assert.equal(
      (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
        (task) => task.id === runA.delegatedTaskId,
      )?.status,
      "running",
    );

    // Build a ends; the roster still holds b, and no run update follows.
    const beforeSettle = yield* eventSink.latestSequence();
    yield* eventSink.write({
      commandId: reconcileCommandId("followup-own-work-a-settled"),
      events: [roster("b", runB.id, ["b"])],
    });
    yield* settledTask(runA.delegatedTaskId!, beforeSettle);
    const tasks = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents;
    assert.equal(tasks.find((task) => task.id === runA.delegatedTaskId)?.result, "A-DONE");
    assert.equal(tasks.find((task) => task.id === runB.delegatedTaskId)?.status, "running");
  });

const assignWakeToWorkOwner = () =>
  Effect.gen(function* () {
    const fixture = yield* seedBackgroundFollowup("followup-wake-owner");
    const { orchestrator, eventSink, parentThreadId, child, roster, send } = fixture;
    const answerAndEnd = followupAnswerAndEnd(fixture);

    // Follow-up A starts an awaited build, replies with a progress note and ends its turn.
    const runA = yield* send("a", "Start the build in the background and report when done.");
    yield* eventSink.write({
      commandId: reconcileCommandId("followup-wake-owner-a-ended"),
      events: [roster("a", runA.id, ["build"]), ...answerAndEnd("a", runA, "STARTED")],
    });
    yield* orchestrator.recoverDelegatedTasks;

    // Follow-up B answers while A's build still runs.
    const runB = yield* send("b", "Reply with exactly NOTED.");
    yield* eventSink.write({
      commandId: reconcileCommandId("followup-wake-owner-b-ended"),
      events: [roster("b", runB.id, ["build"]), ...answerAndEnd("b", runB, "NOTED")],
    });
    yield* orchestrator.recoverDelegatedTasks;
    const beforeWake = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents;
    assert.equal(beforeWake.find((task) => task.id === runB.delegatedTaskId)?.result, "NOTED");
    assert.equal(beforeWake.find((task) => task.id === runA.delegatedTaskId)?.status, "running");

    // The build finishes and wakes the child, which writes A's final report.
    const wakeMessageId = MessageId.make("message:followup-wake-owner-wake");
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      createdBy: "agent",
      creationSource: "server",
      commandId: CommandId.make("command:followup-wake-owner-wake"),
      threadId: child.childThreadId,
      messageId: wakeMessageId,
      text: "Background activity updated",
      notification: {
        source: { kind: "command" },
        outcome: "completed",
        summary: 'Command "sleep 120" finished',
      },
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
    });
    const wakeRun = (yield* orchestrator.getThreadProjection(child.childThreadId)).runs.find(
      (run) => run.userMessageId === wakeMessageId,
    )!;
    assert.equal(wakeRun.delegatedTaskId, runA.delegatedTaskId);
    yield* eventSink.write({
      commandId: reconcileCommandId("followup-wake-owner-wake-ended"),
      events: [
        roster("settled", wakeRun.id, []),
        ...answerAndEnd("wake", wakeRun, "FINAL REPORT: BUILD-DONE"),
      ],
    });
    yield* orchestrator.recoverDelegatedTasks;

    const childTasks = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.filter(
      (task) => task.childThreadId === child.childThreadId,
    );
    assert.deepEqual(
      childTasks.map((task) => task.id).toSorted(),
      [child.taskId, runA.delegatedTaskId!, runB.delegatedTaskId!].toSorted(),
    );
    const followupA = childTasks.find((task) => task.id === runA.delegatedTaskId);
    assert.equal(followupA?.result, "FINAL REPORT: BUILD-DONE");
  });

const finishInterruptedActiveFollowup = (
  fixture: Effect.Success<ReturnType<typeof seedCompletedFollowupChild>>,
  active: OrchestrationV2Run,
) =>
  Effect.gen(function* () {
    const { eventSink, orchestrator, child, now, parentThreadId } = fixture;
    const endedSequence = yield* eventSink.latestSequence();
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("event:held-followup-active-ended"),
          type: "run.updated",
          threadId: child.childThreadId,
          runId: active.id,
          occurredAt: now,
          payload: { ...active, status: "interrupted", startedAt: now, completedAt: now },
        },
      ],
    });
    const activeTask = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
      (row) => row.id === active.delegatedTaskId,
    )!;
    if (activeTask.result === null) {
      yield* eventSink.stream({ afterSequence: endedSequence, eventType: "subagent.updated" }).pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === "subagent.updated" &&
            stored.event.payload.id === active.delegatedTaskId &&
            stored.event.payload.status === "interrupted",
        ),
        Stream.take(1),
        Stream.runHead,
      );
    }
  });

const followupAnswerAndEnd = ({
  child,
  now,
}: Effect.Success<ReturnType<typeof seedBackgroundFollowup>>) => {
  return (name: string, run: OrchestrationV2Run, text: string) => [
    {
      id: EventId.make(`event:followup-wake-owner-answer-${name}`),
      type: "message.updated" as const,
      threadId: child.childThreadId,
      runId: run.id,
      occurredAt: now,
      payload: {
        id: MessageId.make(`message:followup-wake-owner-answer-${name}`),
        threadId: child.childThreadId,
        runId: run.id,
        nodeId: null,
        role: "assistant" as const,
        text,
        attachments: [],
        streaming: false,
        createdBy: "agent" as const,
        creationSource: "server" as const,
        createdAt: now,
        updatedAt: now,
      },
    },
    {
      id: EventId.make(`event:followup-wake-owner-completed-${name}`),
      type: "run.updated" as const,
      threadId: child.childThreadId,
      runId: run.id,
      occurredAt: now,
      payload: { ...run, status: "completed" as const, startedAt: now, completedAt: now },
    },
  ];
};

const queueFollowupsForPause = (
  fixture: Effect.Success<ReturnType<typeof seedCompletedFollowupChild>>,
) =>
  Effect.gen(function* () {
    const { orchestrator, child, parentThreadId, eventSink } = fixture;
    const send = (name: string) =>
      orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "agent",
        creationSource: "mcp",
        commandId: CommandId.make(`command:held-followup:${name}`),
        threadId: child.childThreadId,
        senderThreadId: parentThreadId,
        messageId: MessageId.make(`message:held-followup:${name}`),
        text: name,
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
      });
    yield* send("active");
    yield* send("queued");
    const before = yield* orchestrator.getThreadProjection(child.childThreadId);
    const active = before.runs.find((run) => run.ordinal === 2)!;
    const queued = before.runs.find((run) => run.ordinal === 3)!;
    assert.equal(queued.status, "queued");
    const waitForStatus = (afterSequence: number, status: string) =>
      eventSink.stream({ afterSequence, eventType: "subagent.updated" }).pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === "subagent.updated" &&
            stored.event.payload.id === queued.delegatedTaskId &&
            stored.event.payload.status === status,
        ),
        Stream.take(1),
        Stream.runHead,
      );

    return { active, queued, waitForStatus };
  });

it.layer(layerFollowupTest)("subagent follow-ups", (it) => {
  it.effect("pauses queued follow-up cards and resumes them", pauseAndResumeFollowupCards);
  it.effect(
    "tracks a user's follow-up but not the compaction sent ahead of it",
    trackUserFollowupAfterCompaction,
  );
  it.effect(
    "tracks a run a sibling's send starts on a finished child as the parent's work",
    trackSiblingSendOnFinishedChild,
  );
  it.effect(
    "settles a follow-up when its own work ends while another's still runs",
    settleFollowupWhileOtherWorkRuns,
  );
  it.effect(
    "gives a wake to the follow-up whose run started the work, not a later one",
    assignWakeToWorkOwner,
  );
});
