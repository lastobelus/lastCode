import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import { vi } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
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
import { seedParentWithTerminalTask } from "./DelegatedCompletionDelivery.fixtures.testkit.ts";
import { modelSelection } from "./DelegatedCompletionDelivery.layers.testkit.ts";

export const drainWatchDelivery = (childThreadId: ThreadId) =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const enqueue = outbox.enqueue;
    // These tests finish the wake by writing its run update. Keep real watch
    // delivery, with provider startup out of the fixture's nonexistent workspace.
    using _providerStart = vi
      .spyOn(outbox, "enqueue")
      .mockImplementation((effects) =>
        enqueue(
          effects.filter(
            (effect) =>
              effect.threadId !== childThreadId || effect.request.type !== "provider-turn.start",
          ),
        ),
      );
    yield* worker.drain();
  });

export const seedWatchContinuation = (name: string) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const parentThreadId = ThreadId.make(`watch-parent-${name}`);
    const parentRunId = RunId.make(`watch-parent-run-${name}`);
    const rootNodeId = NodeId.make(`watch-root-${name}`);
    const projectId = ProjectId.make(`watch-project-${name}`);
    yield* seedParentWithTerminalTask({
      threadId: parentThreadId,
      projectId,
      runId: parentRunId,
      rootNodeId,
      taskId: NodeId.make(`watch-seed-${name}`),
      deliveryState: "acknowledged",
      now,
    });
    yield* sink.write({
      events: [
        {
          id: EventId.make(`watch-root-${name}`),
          type: "node.updated",
          threadId: parentThreadId,
          runId: parentRunId,
          occurredAt: now,
          payload: {
            id: rootNodeId,
            threadId: parentThreadId,
            runId: parentRunId,
            parentNodeId: null,
            rootNodeId,
            kind: "root_turn",
            status: "running",
            countsForRun: true,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: now,
            completedAt: null,
          },
        },
      ],
    });
    yield* orchestrator.dispatch({
      type: "delegated_task.request",
      commandId: CommandId.make(`watch-delegate-${name}`),
      parentThreadId,
      parentRunId,
      parentNodeId: rootNodeId,
      task: "Finish the pull request",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      completionWake: "always",
      createdBy: "agent",
      creationSource: "mcp",
    });
    let task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
      (row) => row.childThreadId !== null,
    )!;
    const firstTaskId = task.id;
    const childThreadId = task.childThreadId!;
    let child = yield* orchestrator.getThreadProjection(childThreadId);
    if (name.startsWith("later-")) {
      yield* sink.write({
        events: [
          {
            id: EventId.make(`watch-first-finish-${name}`),
            type: "run.updated",
            threadId: childThreadId,
            runId: child.runs[0]!.id,
            occurredAt: now,
            payload: { ...child.runs[0]!, status: "completed", completedAt: now },
          },
        ],
      });
      yield* orchestrator.recoverDelegatedTasks;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`watch-later-${name}`),
        threadId: childThreadId,
        senderThreadId: parentThreadId,
        messageId: MessageId.make(`watch-later-${name}`),
        text: "Finish the next review round",
        attachments: [],
        createdBy: "agent",
        creationSource: "mcp",
        dispatchMode: { type: "start_immediately" },
      });
      child = yield* orchestrator.getThreadProjection(childThreadId);
      const next = child.runs.toSorted((a, b) => b.ordinal - a.ordinal)[0]!;
      task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
        (row) => row.id === next.delegatedTaskId,
      )!;
    }
    const source = {
      ...child.runs.toSorted((a, b) => b.ordinal - a.ordinal)[0]!,
      status: "running" as const,
      startedAt: now,
    };
    const attempt = child.attempts.find((row) => row.id === source.activeAttemptId)!;
    yield* sink.write({
      events: [
        {
          id: EventId.make(`watch-start-${name}`),
          type: "run.updated",
          threadId: childThreadId,
          runId: source.id,
          occurredAt: now,
          payload: source,
        },
        {
          id: EventId.make(`watch-attempt-${name}`),
          type: "run-attempt.updated",
          threadId: childThreadId,
          runId: source.id,
          occurredAt: now,
          payload: { ...attempt, status: "running", startedAt: now },
        },
      ],
    });
    const execution = { runId: source.id, attemptId: source.activeAttemptId! };
    const key = { host: "github.com", repository: "example/project", number: 1 };
    const register = (number: number, suffix: string) =>
      orchestrator
        .dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make(`watch-register-${name}-${suffix}`),
          threadId: childThreadId,
          ...key,
          number,
          watching: true,
          quietTimeoutMinutes: null,
          link: { url: `https://github.com/example/project/pull/${number}`, source: "agent" },
        })
        .pipe(Effect.provideService(Orchestrator.PullRequestWatchSourceAuthorization, execution));
    const finish = (run: OrchestrationV2Run, suffix: string) =>
      sink.write({
        events: [
          {
            id: EventId.make(`watch-finish-${name}-${suffix}`),
            type: "run.updated",
            threadId: childThreadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "completed", completedAt: now },
          },
        ],
      });
    return {
      orchestrator,
      sink,
      now,
      firstTaskId,
      projectId,
      parentThreadId,
      childThreadId,
      source,
      task,
      execution,
      key,
      register,
      finish,
    };
  });
