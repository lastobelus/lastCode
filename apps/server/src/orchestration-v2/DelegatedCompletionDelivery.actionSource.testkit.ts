import * as ActionRunStore from "../actionResume/ActionRunStore.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { EnvironmentId } from "@t3tools/contracts";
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
import * as ProjectService from "../project/ProjectService.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import { type ActionScenario } from "./DelegatedCompletionDelivery.actionScenarios.testkit.ts";
import { seedParentWithTerminalTask } from "./DelegatedCompletionDelivery.fixtures.testkit.ts";
import { modelSelection } from "./DelegatedCompletionDelivery.layers.testkit.ts";

export type ActionSource = Effect.Success<ReturnType<typeof startActionSource>>;
export type ActionProjectionError = Effect.Error<
  ReturnType<ActionSource["orchestrator"]["getThreadProjection"]>
>;
export type ActionRecoveryError = Effect.Error<
  ActionSource["orchestrator"]["recoverDelegatedTasks"]
>;
export type ActionEventWriteError = Effect.Error<ReturnType<ActionSource["sink"]["write"]>>;

export const startActionSource = (scenario: ActionScenario) =>
  Effect.gen(function* () {
    const round = scenario.name;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const store = yield* ActionRunStore.ActionRunStore;
    const projects = yield* ProjectService.ProjectService;
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const parentThreadId = ThreadId.make(`action-parent-${round}`);
    const threads = yield* ThreadManagement.ThreadManagementService;
    const projectId = ProjectId.make(`action-project-${round}`);
    const parentRunId = RunId.make(`action-parent-run-${round}`);
    const rootNodeId = NodeId.make(`action-root-${round}`);
    yield* seedParentWithTerminalTask({
      threadId: parentThreadId,
      projectId,
      runId: parentRunId,
      rootNodeId,
      taskId: NodeId.make(`action-seed-${round}`),
      deliveryState: "acknowledged",
      now,
    });
    yield* projects.update({
      commandId: CommandId.make(`action-project-update-${round}`),
      projectId,
      scripts: [
        {
          id: "check",
          name: "Check",
          command: "true",
          icon: "test",
          runOnWorktreeCreate: false,
          allowAgentResume: true,
        },
      ],
    });
    yield* sink.write({
      events: [
        {
          id: EventId.make(`action-parent-node-${round}`),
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
      createdBy: "agent",
      creationSource: "mcp",
      commandId: CommandId.make(`action-delegate-${round}`),
      parentThreadId,
      parentRunId,
      parentNodeId: rootNodeId,
      task: "Perform the check",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      completionWake: "always",
    });
    const first = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
      (task) => task.childThreadId !== null,
    )!;
    const childThreadId = first.childThreadId!;
    let child = yield* orchestrator.getThreadProjection(childThreadId);
    if (scenario.owner === "later")
      child = yield* startLaterActionRun(scenario, {
        orchestrator,
        sink,
        now,
        parentThreadId,
        childThreadId,
        child,
      });
    const remote = scenario.owner === "remote";
    const selector = {
      parentEnvironmentId: EnvironmentId.make("foreign-environment"),
      parentThreadId: ThreadId.make(`foreign-parent-${round}`),
      sourceTaskId: NodeId.make(`foreign-task-${round}`),
      delegationId: `delegation-${round}`,
    };
    if (remote)
      child = yield* moveActionSourceToRemoteOwner(scenario, {
        orchestrator,
        sink,
        now,
        parentThreadId,
        childThreadId,
        child,
        first,
        selector,
      });
    const { source, taskId } = yield* startActionAttempt(scenario, {
      sink,
      now,
      childThreadId,
      child,
      remote,
      selector,
    });
    return {
      scenario,
      round,
      orchestrator,
      store,
      sink,
      now,
      parentThreadId,
      threads,
      parentRunId,
      first,
      childThreadId,
      remote,
      selector,
      source,
      taskId,
    };
  });

type ActionChild = Effect.Success<
  ReturnType<Orchestrator.OrchestratorV2["Service"]["getThreadProjection"]>
>;
type ActionSourceSetup = {
  readonly orchestrator: Orchestrator.OrchestratorV2["Service"];
  readonly sink: EventSink.EventSinkV2["Service"];
  readonly now: DateTime.Utc;
  readonly parentThreadId: ThreadId;
  readonly childThreadId: ThreadId;
  readonly child: ActionChild;
};
type RemoteSelector = {
  readonly parentEnvironmentId: EnvironmentId;
  readonly parentThreadId: ThreadId;
  readonly sourceTaskId: NodeId;
  readonly delegationId: string;
};

const startLaterActionRun = (scenario: ActionScenario, input: ActionSourceSetup) =>
  Effect.gen(function* () {
    const round = scenario.name;
    const { orchestrator, sink, now, parentThreadId, childThreadId, child } = input;
    yield* sink.write({
      events: [
        {
          id: EventId.make(`action-first-end-${round}`),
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
      commandId: CommandId.make(`action-later-${round}`),
      threadId: childThreadId,
      senderThreadId: parentThreadId,
      messageId: MessageId.make(`action-later-${round}`),
      text: "Check again",
      attachments: [],
      createdBy: "agent",
      creationSource: "mcp",
      dispatchMode: { type: "start_immediately" },
    });
    return yield* orchestrator.getThreadProjection(childThreadId);
  });

const moveActionSourceToRemoteOwner = (
  scenario: ActionScenario,
  input: ActionSourceSetup & { first: ActionChild["subagents"][number] } & {
    selector: RemoteSelector;
  },
) =>
  Effect.gen(function* () {
    const round = scenario.name;
    const { orchestrator, sink, now, parentThreadId, childThreadId, child, first, selector } =
      input;
    yield* sink.write({
      events: [
        {
          id: EventId.make(`remote-child-${round}`),
          type: "thread.metadata-updated",
          threadId: childThreadId,
          occurredAt: now,
          payload: {
            ...child.thread,
            lineage: {
              parentThreadId: null,
              relationshipToParent: null,
              rootThreadId: childThreadId,
              ...(scenario.ending === "independent" ? { independent: true } : {}),
            },
            linkOrigin: { sessionId: "test-peer", label: "test peer", access: "full-access" },
            remoteDelegations: [
              {
                ...selector,
                linkSessionId: "test-peer",
                stage:
                  scenario.ending === "disposed"
                    ? "disposed"
                    : scenario.ending === "settled"
                      ? "settled"
                      : "active",
              },
            ],
          },
        },
        {
          id: EventId.make(`local-owner-release-${round}`),
          type: "subagent.updated",
          threadId: parentThreadId,
          occurredAt: now,
          payload: { ...first, ownershipReleased: true },
        },
      ],
    });
    return yield* orchestrator.getThreadProjection(childThreadId);
  });

const startActionAttempt = (
  scenario: ActionScenario,
  input: Pick<ActionSourceSetup, "sink" | "now" | "childThreadId" | "child"> & {
    remote: boolean;
    selector: RemoteSelector;
  },
) =>
  Effect.gen(function* () {
    const round = scenario.name;
    const { sink, now, childThreadId, child, remote, selector } = input;
    const source = {
      ...child.runs.toSorted((a, b) => b.ordinal - a.ordinal)[0]!,
      ...(remote ? { delegatedTaskId: undefined, remoteDelegation: selector } : {}),
      status: "running" as const,
      startedAt: now,
    };
    const attempt = child.attempts.find((row) => row.id === source.activeAttemptId)!;
    yield* sink.write({
      events: [
        {
          id: EventId.make(`action-source-start-${round}`),
          type: "run.updated",
          threadId: childThreadId,
          runId: source.id,
          occurredAt: now,
          payload: source,
        },
        {
          id: EventId.make(`action-attempt-start-${round}`),
          type: "run-attempt.updated",
          threadId: childThreadId,
          runId: source.id,
          occurredAt: now,
          payload: { ...attempt, status: "running", startedAt: now },
        },
      ],
    });
    const taskId = remote ? selector.sourceTaskId : source.delegatedTaskId!;
    return { source, taskId };
  });
