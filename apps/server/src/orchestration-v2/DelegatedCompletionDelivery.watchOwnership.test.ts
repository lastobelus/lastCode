import { assert, it } from "@effect/vitest";
import { CommandId, EventId, MessageId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import { seedWatchContinuation } from "./DelegatedCompletionDelivery.watch.testkit.ts";
import { layerTest } from "./DelegatedCompletionDelivery.layers.testkit.ts";

const keepWatchOwnedByExactTaskCases = [
  "terminal",
  "later-terminal",
  "later-task-cancel",
  "external-unwatch",
  "unlink",
  "stack-dismiss",
  "replace",
  "owner-unwatch",
  "settle",
  "stop",
  "task-cancel",
  "archive",
  "delete",
] as const;

const keepWatchOwnedByExactTask = (ending: (typeof keepWatchOwnedByExactTaskCases)[number]) =>
  Effect.gen(function* () {
    const operation = ending.replace(/^later-/, "");
    const f = yield* seedWatchContinuation(ending);
    const { orchestrator, childThreadId, parentThreadId, source, task, execution, key, now } = f;
    assert.equal(
      (yield* Effect.result(
        orchestrator.dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make(`forged-${ending}`),
          threadId: childThreadId,
          ...key,
          watching: true,
          link: { url: "https://github.com/example/project/pull/1", source: "agent" },
        }),
      ))._tag,
      "Failure",
    );
    if (ending === "terminal")
      assert.equal(
        (yield* Effect.result(
          orchestrator
            .dispatch({
              type: "thread.pull-request.watch",
              commandId: CommandId.make("owned-watch-missing-link"),
              threadId: childThreadId,
              ...key,
              watching: true,
            })
            .pipe(
              Effect.provideService(Orchestrator.PullRequestWatchSourceAuthorization, execution),
            ),
        ))._tag,
        "Failure",
      );
    yield* f.register(1, "one");
    yield* f.register(2, "two");
    yield* f.register(1, "again");
    let child = yield* orchestrator.getThreadProjection(childThreadId);
    const savedSource = child.runs.find((row) => row.id === source.id)!;
    assert.lengthOf(savedSource.pullRequestWatchObligations!, 2);
    const watch = child.thread.pullRequests!.find((row) => row.number === 1)!.watch!;
    const otherGeneration = child.thread.pullRequests!.find((row) => row.number === 2)!.watch!
      .generation!;
    if (operation === "owner-unwatch") {
      yield* orchestrator
        .dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make(`owner-stop-${ending}`),
          threadId: childThreadId,
          ...key,
          watching: false,
        })
        .pipe(Effect.provideService(Orchestrator.PullRequestWatchSourceAuthorization, execution));
      child = yield* orchestrator.getThreadProjection(childThreadId);
      assert.equal(child.runs.find((row) => row.id === source.id)?.status, "running");
      assert.equal(
        child.runs.find((row) => row.id === source.id)?.pullRequestWatchObligations?.[0]?.state,
        "disposed",
      );
      assert.isDefined(child.thread.pullRequests!.find((row) => row.number === 2)?.watch);
      yield* f.register(1, "replacement");
      const replacement = (yield* orchestrator.getThreadProjection(
        childThreadId,
      )).thread.pullRequests!.find((row) => row.number === 1)!.watch!;
      assert.notEqual(replacement.generation, watch.generation);
      assert.equal(
        (yield* Effect.result(
          orchestrator.dispatch({
            type: "thread.pull-request-watch.sync",
            commandId: CommandId.make(`stale-${ending}`),
            threadId: childThreadId,
            ...key,
            generation: watch.generation,
            startedAt: watch.startedAt,
            watch,
          }),
        ))._tag,
        "Failure",
      );
      return;
    }
    yield* f.finish(savedSource, "source");
    yield* orchestrator.recoverDelegatedTasks;
    assert.isNull(
      (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
        (row) => row.id === task.id,
      )?.result,
    );
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    assert.isTrue(yield* projections.hasOutstandingOwnedWork(childThreadId));
    const eventId = MessageId.make(`watch-event-${ending}`);
    if (operation === "terminal") {
      yield* orchestrator.dispatch({
        type: "thread.pull-request-watch.sync",
        commandId: CommandId.make(`reserve-${ending}`),
        threadId: childThreadId,
        ...key,
        startedAt: watch.startedAt,
        generation: watch.generation,
        watch: null,
        wake: {
          messageId: eventId,
          text: "PR merged; read review remains addressed.",
          notification: { source: { kind: "monitor" }, outcome: "updated", summary: "Merged" },
        },
      });
    } else if (operation === "external-unwatch") {
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make(`end-${ending}`),
        threadId: childThreadId,
        ...key,
        watching: false,
      });
    } else if (operation === "unlink" || operation === "stack-dismiss") {
      if (operation === "stack-dismiss") {
        child = yield* orchestrator.getThreadProjection(childThreadId);
        yield* f.sink.write({
          events: [
            {
              id: EventId.make(`stack-${ending}`),
              type: "thread.metadata-updated",
              threadId: childThreadId,
              occurredAt: now,
              payload: {
                ...child.thread,
                pullRequests: child.thread.pullRequests!.map((row) =>
                  row.number === 1 ? { ...row, source: "stack" as const } : row,
                ),
              },
            },
          ],
        });
      }
      yield* orchestrator.dispatch({
        type: "thread.pull-request.unlink",
        commandId: CommandId.make(`end-${ending}`),
        threadId: childThreadId,
        ...key,
      });
    } else if (operation === "replace") {
      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make(`legacy-${ending}`),
        threadId: childThreadId,
        linkedPullRequest: {
          projectId: f.projectId,
          repository: key.repository,
          number: 1,
          url: "https://github.com/example/project/pull/1",
        },
      });
      const snapshot = yield* orchestrator.getPullRequestSnapshot({ threadId: childThreadId });
      const current = snapshot.threads[0]!;
      yield* orchestrator.dispatch({
        type: "thread.pull-request.sync",
        commandId: CommandId.make(`end-${ending}`),
        threadId: childThreadId,
        projectId: current.projectId,
        snapshotSequence: snapshot.snapshotSequence,
        expected: {
          workspaceRoot: `/workspace/${current.projectId}`,
          branch: current.branch,
          worktreePath: current.worktreePath,
          linkedPullRequest: current.linkedPullRequest ?? null,
          branchPullRequest: current.branchPullRequest ?? null,
        },
        branchPullRequest: null,
        linkedPullRequest: {
          projectId: f.projectId,
          repository: key.repository,
          number: 3,
          url: "https://github.com/example/project/pull/3",
        },
      });
    } else if (operation === "task-cancel") {
      yield* orchestrator.dispatch({
        type: "subagent.stop",
        commandId: CommandId.make(`end-${ending}`),
        threadId: parentThreadId,
        runId: task.runId!,
        subagentId: task.id,
      });
    } else if (operation === "stop") {
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make(`end-${ending}`),
        threadId: childThreadId,
        stopDelegatedTasks: false,
        reason: "user",
      });
    } else {
      yield* orchestrator.dispatch({
        type:
          operation === "settle"
            ? "thread.settle"
            : operation === "archive"
              ? "thread.archive"
              : "thread.delete",
        ...(operation === "archive" ? { childDisposition: "stop_and_archive" as const } : {}),
        commandId: CommandId.make(`end-${ending}`),
        threadId: childThreadId,
      });
    }
    child = yield* orchestrator.getThreadProjection(childThreadId);
    const obligation = child.runs
      .find((row) => row.id === source.id)!
      .pullRequestWatchObligations!.find((row) => row.generation === watch.generation)!;
    const disposes = ["settle", "stop", "task-cancel", "archive", "delete"].includes(operation);
    if (disposes) {
      assert.equal(obligation.state, "disposed");
      assert.isUndefined(obligation.pending);
      yield* orchestrator.recoverDelegatedTasks;
      const finished = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
        (row) => row.id === task.id,
      )!;
      assert.notEqual(finished.status, "completed");
      return;
    }
    assert.equal(obligation.state, "terminal-pending");
    assert.isDefined(obligation.pending);
    assert.equal(
      (yield* Effect.result(
        orchestrator.dispatch({
          type: "thread.pull-request-watch.sync",
          commandId: CommandId.make(`old-response-${ending}`),
          threadId: childThreadId,
          ...key,
          startedAt: watch.startedAt,
          generation: watch.generation,
          watch: { ...watch, headSha: "obsolete-response" },
        }),
      ))._tag,
      "Failure",
    );
    assert.isTrue(
      child.thread.pullRequests?.some((row) => row.watch?.generation === otherGeneration),
    );
    assert.isFalse(
      child.runs.some((row) => row.pullRequestWatchContinuation?.generation === watch.generation),
    );
    const messageId = obligation.pending!.messageId;
    const deliver = (suffix: string) =>
      orchestrator
        .dispatch({
          type: "thread.pull-request-watch.deliver",
          commandId: CommandId.make(`deliver-${ending}-${suffix}`),
          threadId: childThreadId,
          generation: watch.generation!,
          messageId,
        })
        .pipe(
          Effect.provideService(
            Orchestrator.PullRequestWatchDeliveryAuthorization,
            watch.generation!,
          ),
        );
    assert.equal(
      (yield* Effect.result(
        orchestrator.dispatch({
          type: "thread.pull-request-watch.deliver",
          commandId: CommandId.make(`forged-delivery-${ending}`),
          threadId: childThreadId,
          generation: watch.generation!,
          messageId,
        }),
      ))._tag,
      "Failure",
    );
    yield* deliver("first");
    yield* deliver("duplicate");
    child = yield* orchestrator.getThreadProjection(childThreadId);
    const continuations = child.runs.filter(
      (row) => row.pullRequestWatchContinuation?.generation === watch.generation,
    );
    assert.lengthOf(continuations, 1);
    assert.equal(continuations[0]!.delegatedTaskId, task.id);
    assert.equal(continuations[0]!.userMessageId, messageId);
    assert.lengthOf(
      (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.filter(
        (row) => row.childThreadId === childThreadId,
      ),
      ending.startsWith("later-") ? 2 : 1,
    );
    yield* orchestrator.recoverDelegatedTasks;
    assert.isNull(
      (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
        (row) => row.id === task.id,
      )?.result,
    );
    const continuation = continuations[0]!;
    yield* f.sink.write({
      events: [
        {
          id: EventId.make(`wake-running-${ending}`),
          type: "run.updated",
          threadId: childThreadId,
          runId: continuation.id,
          occurredAt: now,
          payload: { ...continuation, status: "running", startedAt: now },
        },
      ],
    });
    yield* orchestrator
      .dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make(`stop-other-${ending}`),
        threadId: childThreadId,
        ...key,
        number: 2,
        watching: false,
      })
      .pipe(
        Effect.provideService(Orchestrator.PullRequestWatchSourceAuthorization, {
          runId: continuation.id,
          attemptId: continuation.activeAttemptId!,
        }),
      );
    child = yield* orchestrator.getThreadProjection(childThreadId);
    yield* f.finish(
      child.runs.find((row) => row.id === continuation.id)!,
      "wake",
    );
    yield* orchestrator.recoverDelegatedTasks;
    assert.equal(
      (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
        (row) => row.id === task.id,
      )?.status,
      "completed",
    );
    if (ending.startsWith("later-"))
      assert.equal(
        (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
          (row) => row.id === f.firstTaskId,
        )?.status,
        "completed",
      );
    yield* orchestrator.recoverDelegatedTasks;
    assert.lengthOf(
      (yield* orchestrator.getThreadProjection(parentThreadId)).contextTransfers.filter(
        (row) => row.type === "subagent_result" && row.sourcePoint.runId === continuation.id,
      ),
      1,
    );
  });

it.layer(layerTest)("owned pull request watch continuations", (it) => {
  it.effect.each(keepWatchOwnedByExactTaskCases)(
    "retains exact Task ownership through %s",
    keepWatchOwnedByExactTask,
  );
});
