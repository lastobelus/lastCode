import * as OrchestratorMcp from "../mcp/OrchestratorMcpService.ts";
import * as ThreadReadBroker from "../mcp/ThreadReadBroker.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as ThreadLaunch from "./ThreadLaunchService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ActionResume from "../actionResume/ActionResume.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { EnvironmentId } from "@t3tools/contracts";
import { assert } from "@effect/vitest";
import { CommandId, MessageId, RunId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Layer from "effect/Layer";
import {
  type ActionSource,
  type ActionProjectionError,
  type ActionEventWriteError,
} from "./DelegatedCompletionDelivery.actionSource.testkit.ts";
import { type ActionTerminal } from "./DelegatedCompletionDelivery.actionTerminal.testkit.ts";
import {
  type ActionService,
  type ActionState,
} from "./DelegatedCompletionDelivery.actionLaunch.testkit.ts";
import { runEvent } from "./DelegatedCompletionDelivery.fixtures.testkit.ts";
import { modelSelection } from "./DelegatedCompletionDelivery.layers.testkit.ts";

export const cancelActionTask = (
  fixture: ActionSource,
  terminal: ActionTerminal,
  actions: ActionService,
  action: ActionState,
) =>
  Effect.gen(function* () {
    const {
      scenario,
      round,
      orchestrator,
      sink,
      now,
      childThreadId,
      source,
      parentThreadId,
      parentRunId,
      taskId,
      first,
      store,
    } = fixture;
    const { emitTerminal } = terminal;
    const unrelatedId = RunId.make(`unrelated-${round}`);
    const beforeRead = scenario.cancelRace?.timing === "before-read";
    const race = scenario.cancelRace !== undefined;
    const seedUnrelated = sink.write({
      events: [
        runEvent({
          threadId: childThreadId,
          runId: unrelatedId,
          ordinal: source.ordinal + 10,
          status: "running",
          now,
          providerThreadId: source.providerThreadId!,
        }),
      ],
    });
    if (!race) yield* seedUnrelated;
    let before = yield* orchestrator.getThreadProjection(childThreadId);
    const parentBefore = yield* orchestrator.getThreadProjection(parentThreadId);
    const stop = {
      type: "subagent.stop" as const,
      commandId: CommandId.make(`task-cancel-${round}`),
      threadId: parentThreadId,
      runId: parentRunId,
      subagentId: taskId,
    };
    if (race) {
      const transfer = transferActionBeforeCancellation(
        fixture,
        terminal,
        actions,
        action,
        seedUnrelated,
      );
      if (beforeRead) before = yield* transfer;
      yield* cancelTaskThroughMcp(
        fixture,
        actions,
        beforeRead
          ? Effect.void
          : Effect.tap(transfer, (updated) =>
              Effect.sync(() => {
                before = updated;
              }),
            ),
      );
    } else yield* orchestrator.dispatch(stop);
    const cancelled = yield* orchestrator.getThreadProjection(parentThreadId);
    const task = cancelled.subagents.find((row) => row.id === taskId)!;
    assert.equal(task.status, "cancelled");
    assert.equal(task.result, "Child task ended with status cancelled.");
    assert.equal(task.completionDelivery?.state, "disposed");
    const ended = yield* orchestrator.getThreadProjection(childThreadId);
    assert.equal(
      ended.runs.find((run) => run.id === source.id)?.actionObligations?.[0]?.state,
      "disposed",
    );
    assert.equal(ended.runs.find((run) => run.id === source.id)?.status, "cancelled");
    assert.deepEqual(
      ended.runs.find((run) => run.id === unrelatedId),
      before.runs.find((run) => run.id === unrelatedId),
    );
    if (scenario.owner === "later") {
      assert.deepEqual(
        cancelled.subagents.find((row) => row.id === first.id),
        parentBefore.subagents.find((row) => row.id === first.id),
      );
    }
    yield* emitTerminal({
      type: "exited",
      threadId: childThreadId,
      terminalId: action.terminalId,
      exitCode: 0,
      exitSignal: null,
    });
    yield* actions.retryPendingFollowUps;
    yield* orchestrator.recoverDelegatedTasks;
    const recovered = yield* orchestrator.getThreadProjection(parentThreadId);
    assert.deepEqual(
      recovered.subagents.find((row) => row.id === taskId),
      task,
    );
    assert.equal(
      (yield* orchestrator.getThreadProjection(childThreadId)).runs.some(
        (run) => run.userMessageId === MessageId.make(`action-resume:${action.runId}:follow-up`),
      ),
      race,
    );
    if (race) {
      const continuation = ended.runs.find(
        (run) => run.userMessageId === MessageId.make(`action-resume:${action.runId}:follow-up`),
      )!;
      assert.include(["cancelled", "interrupted"], continuation.status);
    }
    assert.equal(
      Option.getOrThrow(yield* store.get(childThreadId, action.runId)).state.delivery,
      race ? "delivered" : "disposed",
    );
  });

const transferActionBeforeCancellation = (
  fixture: ActionSource,
  terminal: ActionTerminal,
  actions: ActionService,
  action: ActionState,
  seedUnrelated: ReturnType<ActionSource["sink"]["write"]>,
) =>
  Effect.gen(function* () {
    const { scenario, orchestrator, childThreadId, source, taskId } = fixture;
    const { emitTerminal } = terminal;
    assert.equal(
      (yield* orchestrator.getThreadProjection(childThreadId)).runs.find(
        (run) => run.id === source.id,
      )?.actionObligations?.[0]?.state,
      "waiting",
    );
    if (scenario.cancelRace?.continuation === "queued") yield* seedUnrelated;
    yield* emitTerminal({
      type: "exited",
      threadId: childThreadId,
      terminalId: action.terminalId,
      exitCode: 0,
      exitSignal: null,
    });
    yield* actions.retryPendingFollowUps;
    const transferred = yield* orchestrator.getThreadProjection(childThreadId);
    const continuation = transferred.runs.find(
      (run) => run.userMessageId === MessageId.make(`action-resume:${action.runId}:follow-up`),
    )!;
    assert.equal(
      continuation.status,
      scenario.cancelRace?.continuation === "queued" ? "queued" : "starting",
    );
    assert.equal(continuation.delegatedTaskId, taskId);
    if (scenario.cancelRace?.continuation === "starting") yield* seedUnrelated;
    return yield* orchestrator.getThreadProjection(childThreadId);
  });

const cancelTaskThroughMcp = (
  fixture: ActionSource,
  actions: ActionService,
  transfer: Effect.Effect<unknown, ActionProjectionError | ActionEventWriteError>,
) =>
  Effect.gen(function* () {
    const { round, orchestrator, parentThreadId, taskId } = fixture;
    const mcpThreads = Layer.mock(ThreadManagement.ThreadManagementService)({
      listAppOwnedChildThreadIds: orchestrator.listAppOwnedChildThreadIds,
      getThreadShell: orchestrator.getThreadShell,
      getThreadRecords: orchestrator.getThreadRecords,
      delegatedTaskResultPending: orchestrator.delegatedTaskResultPending,
      dispatch: (command) =>
        Effect.gen(function* () {
          assert.notEqual(
            command.type,
            "thread.stop",
            "Task-specific cancellation must not stop the whole child.",
          );
          if (command.type === "subagent.stop") yield* transfer;
          return yield* orchestrator.dispatch(command);
        }).pipe(Effect.orDie),
    });
    yield* Effect.gen(function* () {
      const mcp = yield* OrchestratorMcp.OrchestratorMcpService;
      const result = yield* mcp.cancelTask(
        {
          environmentId: EnvironmentId.make("test-environment"),
          requestNamespace: `cancel-${round}`,
          thread: {
            threadId: parentThreadId,
            providerSessionId: "test-session",
            providerInstanceId: modelSelection.instanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        },
        { taskId, clientRequestId: `cancel-${round}` },
      );
      assert.equal(result.status, "cancel_requested");
      const repeated = yield* mcp.cancelTask(
        {
          environmentId: EnvironmentId.make("test-environment"),
          requestNamespace: `cancel-${round}`,
          thread: {
            threadId: parentThreadId,
            providerSessionId: "test-session",
            providerInstanceId: modelSelection.instanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        },
        { taskId, clientRequestId: `cancel-${round}` },
      );
      assert.equal(repeated.status, "cancelled");
    }).pipe(
      Effect.provide(
        OrchestratorMcp.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              mcpThreads,
              Layer.succeed(ActionResume.ActionResume, actions),
              Layer.mock(ThreadReadBroker.ThreadReadBroker)({
                forSession: () => ({ authorize: () => Effect.undefined }),
              }),
              Layer.mock(PeerForwarding.PeerForwarding)({}),
              Layer.mock(PeerLinks.PeerLinks)({ get: () => Effect.succeedNone }),
              Layer.mock(RemoteDelegation.RemoteDelegation)({}),
              Layer.mock(ThreadLaunch.ThreadLaunchService)({}),
              Layer.mock(GitVcsDriver.GitVcsDriver)({}),
              Layer.mock(ProviderRegistry.ProviderRegistry)({}),
              Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({}),
              Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
              Layer.mock(SecretRequests.SecretRequests)({}),
            ),
          ),
        ),
      ),
    );
  });
