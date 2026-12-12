import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import { EnvironmentId } from "@t3tools/contracts";
import { assert, it, vi } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  SourceControlProviderKind,
  PullRequestOperationError,
  type PullRequestDetail,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { makePausedEnvironment } from "./EnvironmentAutomation.testkit.ts";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Layer from "effect/Layer";
import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as PullRequestWatchReactor from "./PullRequestWatchReactor.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ProjectionReplay from "./testkit/ProjectionReplay.ts";
import * as Orchestrator from "./Orchestrator.ts";
import {
  seedWatchContinuation,
  drainWatchDelivery,
} from "./DelegatedCompletionDelivery.watch.testkit.ts";
import { layerTest } from "./DelegatedCompletionDelivery.layers.testkit.ts";

const replayTerminalWatchEventAfterRestart = () =>
  Effect.gen(function* () {
    const f = yield* seedWatchContinuation("recovery");
    yield* f.register(1, "one");
    const child = yield* f.orchestrator.getThreadProjection(f.childThreadId);
    const source = child.runs.find((row) => row.id === f.source.id)!;
    const watch = child.thread.pullRequests![0]!.watch!;
    yield* f.finish(source, "source");
    const eventId = MessageId.make("watch-stable-terminal-message");
    yield* f.orchestrator.dispatch({
      type: "thread.pull-request-watch.sync",
      commandId: CommandId.make("watch-reserve-terminal"),
      threadId: f.childThreadId,
      ...f.key,
      generation: watch.generation,
      startedAt: watch.startedAt,
      watch: null,
      wake: {
        messageId: eventId,
        text: "The host read failed; preserve this exact final payload.",
        notification: {
          source: { kind: "monitor" },
          outcome: "failed",
          summary: "Stopped after failed host reads",
        },
      },
    });
    const saved = (yield* f.orchestrator.getThreadProjection(f.childThreadId)).runs.find(
      (row) => row.id === source.id,
    )!.pullRequestWatchObligations![0]!;
    const commit = f.sink.commitCommand;
    {
      using _failure = vi.spyOn(f.sink, "commitCommand").mockImplementation((input) =>
        input.commandType === "thread.pull-request-watch.deliver"
          ? Effect.fail(
              new EventSink.EventSinkWriteError({
                eventCount: input.events.length,
                commandId: input.commandId,
                cause: "Simulated admission interruption",
              }),
            )
          : commit(input),
      );
      assert.equal(
        (yield* Effect.result(
          f.orchestrator
            .dispatch({
              type: "thread.pull-request-watch.deliver",
              commandId: CommandId.make("watch-first-failed-admission"),
              threadId: f.childThreadId,
              generation: watch.generation!,
              messageId: eventId,
            })
            .pipe(
              Effect.provideService(
                Orchestrator.PullRequestWatchDeliveryAuthorization,
                watch.generation!,
              ),
            ),
        ))._tag,
        "Failure",
      );
    }
    yield* f.orchestrator.recoverDelegatedTasks;
    assert.isNull(
      (yield* f.orchestrator.getThreadProjection(f.parentThreadId)).subagents.find(
        (row) => row.id === f.task.id,
      )?.result,
    );
    assert.deepEqual(
      (yield* f.orchestrator.getThreadProjection(f.childThreadId)).runs.find(
        (row) => row.id === source.id,
      )!.pullRequestWatchObligations![0],
      saved,
    );
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    yield* outbox.cancelUnsettled({
      threadId: f.childThreadId,
      effectTypes: ["pull-request-watch.deliver"],
      reason: "Simulated exhausted delivery before restart",
    });
    const replay = yield* ProjectionReplay.ProjectionReplay;
    assert.isTrue((yield* replay.rebuild).valid);
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    assert.deepEqual(
      (yield* projections.getPendingPullRequestWatchDeliveries).filter(
        (row) => row.threadId === f.childThreadId,
      ),
      [{ threadId: f.childThreadId, generation: watch.generation, messageId: eventId }],
    );
    const reactor = yield* PullRequestWatchReactor.make.pipe(
      Effect.provide(
        Layer.mock(PullRequestService.PullRequestService)({
          detail: () => Effect.die("Terminal replay must not reread the host"),
          activity: () => Effect.die("Terminal replay must not reread activity"),
        }),
      ),
    );
    yield* reactor.sweep;
    yield* reactor.sweep;
    const continued = yield* f.orchestrator.getThreadProjection(f.childThreadId);
    const wakes = continued.runs.filter((row) => row.userMessageId === eventId);
    assert.lengthOf(wakes, 1);
    assert.equal(wakes[0]!.delegatedTaskId, f.task.id);
    assert.equal(continued.messages.find((row) => row.id === eventId)?.text, saved.pending!.text);
    assert.isUndefined(
      continued.runs.find((row) => row.id === source.id)?.pullRequestWatchObligations?.[0]?.pending,
    );
    yield* f.finish(wakes[0]!, "wake");
    yield* f.orchestrator.recoverDelegatedTasks;
    assert.equal(
      (yield* f.orchestrator.getThreadProjection(f.parentThreadId)).subagents.find(
        (row) => row.id === f.task.id,
      )?.status,
      "completed",
    );
  });

const retainPendingWatchUpdateAndRacingFinalEvent = () =>
  Effect.gen(function* () {
    const f = yield* seedWatchContinuation("pending-race");
    yield* f.register(1, "one");
    const child = yield* f.orchestrator.getThreadProjection(f.childThreadId);
    const source = child.runs.find((row) => row.id === f.source.id)!;
    const watch = child.thread.pullRequests![0]!.watch!;
    yield* f.finish(source, "source");
    const first = MessageId.make("watch-pending-update");
    yield* f.orchestrator.dispatch({
      type: "thread.pull-request-watch.sync",
      commandId: CommandId.make("watch-pending-sync"),
      threadId: f.childThreadId,
      ...f.key,
      generation: watch.generation,
      startedAt: watch.startedAt,
      watch: { ...watch, headSha: "changed-head" },
      wake: {
        messageId: first,
        text: "Head changed; checks pending.",
        notification: {
          source: { kind: "monitor" },
          outcome: "updated",
          summary: "Head changed",
        },
      },
    });
    yield* f.orchestrator.dispatch({
      type: "thread.pull-request.watch",
      commandId: CommandId.make("watch-pending-end"),
      threadId: f.childThreadId,
      ...f.key,
      watching: false,
    });
    let retained = (yield* f.orchestrator.getThreadProjection(f.childThreadId)).runs.find(
      (row) => row.id === source.id,
    )!.pullRequestWatchObligations![0]!;
    assert.equal(retained.pending?.messageId, first);
    assert.isDefined(retained.terminalEvent);
    const final = retained.terminalEvent!.messageId;
    const deliver = (id: MessageId, suffix: string) =>
      f.orchestrator
        .dispatch({
          type: "thread.pull-request-watch.deliver",
          commandId: CommandId.make(`watch-pending-deliver-${suffix}`),
          threadId: f.childThreadId,
          generation: watch.generation!,
          messageId: id,
        })
        .pipe(
          Effect.provideService(
            Orchestrator.PullRequestWatchDeliveryAuthorization,
            watch.generation!,
          ),
        );
    yield* deliver(first, "update");
    retained = (yield* f.orchestrator.getThreadProjection(f.childThreadId)).runs.find(
      (row) => row.id === source.id,
    )!.pullRequestWatchObligations![0]!;
    assert.equal(retained.pending?.messageId, final);
    assert.isUndefined(retained.terminalEvent);
    yield* deliver(final, "final");
    let after = yield* f.orchestrator.getThreadProjection(f.childThreadId);
    const last = after.runs.find((row) => row.userMessageId === final)!;
    assert.equal(last.status, "queued");
    yield* f.orchestrator.dispatch({
      type: "queued-run.cancel",
      commandId: CommandId.make("watch-pending-cancel-final"),
      threadId: f.childThreadId,
      runId: last.id,
    });
    after = yield* f.orchestrator.getThreadProjection(f.childThreadId);
    const firstRun = after.runs.find((row) => row.userMessageId === first)!;
    yield* f.finish(firstRun, "late-checkpoint");
    yield* f.orchestrator.recoverDelegatedTasks;
    const parent = yield* f.orchestrator.getThreadProjection(f.parentThreadId);
    assert.equal(parent.subagents.find((row) => row.id === f.task.id)?.status, "cancelled");
    assert.notEqual(
      parent.subagents.find((row) => row.id === f.task.id)?.result,
      "Head changed; checks pending.",
    );
  });

const keepWatchWakePendingBehindBarrierCases = ["paused", "held"] as const;

const keepWatchWakePendingBehindBarrier = (
  barrier: (typeof keepWatchWakePendingBehindBarrierCases)[number],
) =>
  Effect.gen(function* () {
    const pause = yield* makePausedEnvironment;
    if (barrier === "held") yield* Ref.set(pause.state, null);
    yield* Effect.gen(function* () {
      const f = yield* seedWatchContinuation(`barrier-${barrier}`);
      yield* f.register(1, "one");
      const before = yield* f.orchestrator.getThreadProjection(f.childThreadId);
      const source = before.runs.find((row) => row.id === f.source.id)!;
      const watch = before.thread.pullRequests![0]!.watch!;
      yield* f.finish(source, "source");
      const {
        delegatedTaskId: _task,
        pullRequestWatchObligations: _watches,
        ...unrelatedSource
      } = source;
      const held = {
        ...unrelatedSource,
        id: RunId.make(`unrelated-held-${barrier}`),
        ordinal: 2,
        status: "queued" as const,
        queueHeld: true,
        userMessageId: MessageId.make(`unrelated-held-${barrier}`),
        startedAt: null,
      };
      if (barrier === "held")
        yield* f.sink.write({
          events: [
            {
              id: EventId.make(`unrelated-held-${barrier}`),
              type: "run.updated",
              threadId: f.childThreadId,
              runId: held.id,
              occurredAt: f.now,
              payload: held,
            },
          ],
        });
      const messageId = MessageId.make(`barrier-final-${barrier}`);
      yield* f.orchestrator.dispatch({
        type: "thread.pull-request-watch.sync",
        commandId: CommandId.make(`barrier-reserve-${barrier}`),
        threadId: f.childThreadId,
        ...f.key,
        generation: watch.generation,
        startedAt: watch.startedAt,
        watch: null,
        wake: {
          messageId,
          text: "PR closed without merge.",
          notification: { source: { kind: "monitor" }, outcome: "updated", summary: "Closed" },
        },
      });
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      yield* worker.drain();
      const continued = yield* f.orchestrator.getThreadProjection(f.childThreadId);
      const wake = continued.runs.find((row) => row.userMessageId === messageId)!;
      assert.equal(wake.status, "queued");
      assert.isNull(wake.startedAt);
      assert.equal(wake.delegatedTaskId, f.task.id);
      if (barrier === "held") assert.isTrue(wake.queueHeld);
      yield* f.orchestrator.recoverDelegatedTasks;
      assert.isNull(
        (yield* f.orchestrator.getThreadProjection(f.parentThreadId)).subagents.find(
          (row) => row.id === f.task.id,
        )?.result,
      );
      yield* f.orchestrator.dispatch({
        type: "subagent.stop",
        commandId: CommandId.make(`barrier-cancel-${barrier}`),
        threadId: f.parentThreadId,
        runId: f.task.runId!,
        subagentId: f.task.id,
      });
      const ended = yield* f.orchestrator.getThreadProjection(f.childThreadId);
      assert.include(
        ["cancelled", "interrupted"],
        ended.runs.find((row) => row.id === wake.id)?.status,
      );
      if (barrier === "held")
        assert.deepEqual(
          ended.runs.find((row) => row.id === held.id),
          held,
        );
      yield* worker.drain();
      assert.lengthOf(
        (yield* f.orchestrator.getThreadProjection(f.childThreadId)).runs.filter(
          (row) => row.userMessageId === messageId,
        ),
        1,
      );
    }).pipe(Effect.provide(Layer.fresh(layerTest).pipe(Layer.provide(pause.layer))));
  });

const keepRemoteWatchSourceTaskAssociationCases = ["complete", "disposed"] as const;

const keepRemoteWatchSourceTaskAssociation = (
  ending: (typeof keepRemoteWatchSourceTaskAssociationCases)[number],
) =>
  Effect.gen(function* () {
    const f = yield* seedWatchContinuation(`remote-${ending}`);
    const child = yield* f.orchestrator.getThreadProjection(f.childThreadId);
    const selector = {
      parentEnvironmentId: EnvironmentId.make("remote-parent-environment"),
      parentThreadId: ThreadId.make(`remote-parent-${ending}`),
      sourceTaskId: NodeId.make(`remote-task-${ending}`),
      delegationId: `remote-watch-${ending}`,
    };
    const { delegatedTaskId: _task, ...sourceFields } = child.runs.find(
      (row) => row.id === f.source.id,
    )!;
    const source = { ...sourceFields, remoteDelegation: selector };
    yield* f.sink.write({
      events: [
        {
          id: EventId.make(`remote-thread-${ending}`),
          type: "thread.metadata-updated",
          threadId: f.childThreadId,
          occurredAt: f.now,
          payload: {
            ...child.thread,
            lineage: {
              parentThreadId: null,
              relationshipToParent: null,
              rootThreadId: f.childThreadId,
            },
            linkOrigin: {
              sessionId: "remote-watch-peer",
              label: "Remote peer",
              access: "full-access",
            },
            remoteDelegations: [
              { ...selector, linkSessionId: "remote-watch-peer", stage: "active" },
            ],
          },
        },
        {
          id: EventId.make(`remote-source-${ending}`),
          type: "run.updated",
          threadId: f.childThreadId,
          runId: source.id,
          occurredAt: f.now,
          payload: source,
        },
        {
          id: EventId.make(`remote-release-${ending}`),
          type: "subagent.updated",
          threadId: f.parentThreadId,
          occurredAt: f.now,
          payload: { ...f.task, ownershipReleased: true },
        },
      ],
    });
    yield* f.register(1, "one");
    const registered = yield* f.orchestrator.getThreadProjection(f.childThreadId);
    const watch = registered.thread.pullRequests![0]!.watch!;
    if (ending === "disposed")
      yield* f.orchestrator.reserveActionObligation({
        threadId: f.childThreadId,
        source: f.execution,
        actionRunId: "remote-mixed-action",
        persistOwner: () => Effect.void,
      });
    yield* f.finish(
      (yield* f.orchestrator.getThreadProjection(f.childThreadId)).runs.find(
        (row) => row.id === source.id,
      )!,
      "source",
    );
    if (ending === "disposed") {
      yield* f.orchestrator.dispatch({
        type: "remote_delegation.dispose",
        commandId: CommandId.make("remote-watch-dispose"),
        threadId: f.childThreadId,
        delegation: selector,
        linkSessionId: "remote-watch-peer",
      });
      const disposed = yield* f.orchestrator.getThreadProjection(f.childThreadId);
      assert.equal(
        disposed.runs.find((row) => row.id === source.id)?.pullRequestWatchObligations?.[0]?.state,
        "disposed",
      );
      assert.equal(
        disposed.runs.find((row) => row.id === source.id)?.actionObligations?.[0]?.state,
        "disposed",
      );
      assert.isUndefined(disposed.thread.pullRequests![0]!.watch);
      return;
    }
    const messageId = MessageId.make("remote-watch-final");
    yield* f.orchestrator.dispatch({
      type: "thread.pull-request-watch.sync",
      commandId: CommandId.make("remote-watch-reserve"),
      threadId: f.childThreadId,
      ...f.key,
      generation: watch.generation,
      startedAt: watch.startedAt,
      watch: null,
      wake: {
        messageId,
        text: "Remote PR merged.",
        notification: { source: { kind: "monitor" }, outcome: "updated", summary: "Merged" },
      },
    });
    yield* drainWatchDelivery(f.childThreadId);
    const continued = yield* f.orchestrator.getThreadProjection(f.childThreadId);
    const wake = continued.runs.find((row) => row.userMessageId === messageId)!;
    assert.deepEqual(wake.remoteDelegation, selector);
    assert.isUndefined(wake.delegatedTaskId);
    yield* f.orchestrator.dispatch({
      type: "remote_delegation.settle",
      commandId: CommandId.make("remote-watch-early-settle"),
      threadId: f.childThreadId,
      delegation: selector,
      linkSessionId: "remote-watch-peer",
    });
    assert.equal(
      (yield* f.orchestrator.getThreadProjection(f.childThreadId)).thread.remoteDelegations?.[0]
        ?.stage,
      "active",
    );
    yield* f.finish(wake, "wake");
    yield* f.orchestrator.dispatch({
      type: "remote_delegation.settle",
      commandId: CommandId.make("remote-watch-final-settle"),
      threadId: f.childThreadId,
      delegation: selector,
      linkSessionId: "remote-watch-peer",
    });
    const final = (yield* f.orchestrator.getThreadProjection(f.childThreadId)).thread
      .remoteDelegations?.[0];
    assert.equal(final?.stage, "settled");
    assert.equal(final?.finalRun?.runId, wake.id);
  });

const processOwnedWatchReactorEventCases = [
  "merged",
  "closed",
  "comment-limit",
  "quiet",
  "unreadable-merged",
] as const;

const processOwnedWatchReactorEvent = (
  ending: (typeof processOwnedWatchReactorEventCases)[number],
) =>
  Effect.gen(function* () {
    const f = yield* seedWatchContinuation(`reactor-${ending}`);
    yield* f.register(1, "one");
    let child = yield* f.orchestrator.getThreadProjection(f.childThreadId);
    const initial = child.thread.pullRequests![0]!.watch!;
    const watch = {
      ...initial,
      headSha: "current-head",
      passed: true,
      passedChecks: ["lint"],
      wakes: ending === "comment-limit" ? 9 : 0,
      ...(ending === "quiet"
        ? {
            quietDeadline: {
              timeoutMinutes: 1,
              dueAt: DateTime.formatIso(DateTime.subtract(f.now, { minutes: 1 })),
            },
          }
        : {}),
    };
    yield* f.orchestrator.dispatch({
      type: "thread.pull-request-watch.sync",
      commandId: CommandId.make(`reactor-baseline-${ending}`),
      threadId: f.childThreadId,
      ...f.key,
      generation: watch.generation,
      startedAt: watch.startedAt,
      watch,
    });
    if (ending === "merged" || ending === "unreadable-merged")
      yield* f.orchestrator.dispatch({
        type: "thread.pull-request-link.sync",
        commandId: CommandId.make(`reactor-snapshot-${ending}`),
        threadId: f.childThreadId,
        ...f.key,
        snapshot: {
          state: "merged",
          title: "Watched PR",
          headBranch: "feature",
          baseBranch: "main",
          isDraft: false,
          updatedAt: null,
          syncedAt: DateTime.formatIso(f.now),
        },
        stack: null,
      });
    child = yield* f.orchestrator.getThreadProjection(f.childThreadId);
    yield* f.finish(
      child.runs.find((row) => row.id === f.source.id)!,
      "source",
    );
    const detail: PullRequestDetail = {
      provider: SourceControlProviderKind.make("github"),
      capabilities: {
        diff: true,
        comment: true,
        actions: [],
        mergeMethods: [],
        search: false,
        checksAlwaysReport: true,
        review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
        reviewers: { request: false, listCandidates: false },
      },
      viewerPermissions: {
        actions: [],
        comment: true,
        resolve: true,
        verdicts: [],
        requestReviewers: false,
      },
      projectId: f.projectId,
      projectTitle: "Watch",
      workspaceRoot: "/workspace/example",
      repository: f.key.repository,
      number: 1,
      title: "Watched PR",
      body: "",
      url: "https://github.com/example/project/pull/1",
      author: { login: "author", name: null, avatarUrl: null },
      state: ending === "merged" ? "merged" : ending === "closed" ? "closed" : "open",
      isDraft: false,
      mergeability: "mergeable",
      additions: 1,
      deletions: 0,
      changedFiles: 1,
      headBranch: "feature",
      headSha: "current-head",
      baseBranch: "main",
      createdAt: DateTime.formatIso(f.now),
      updatedAt: DateTime.formatIso(f.now),
      mergedAt: null,
      closedAt: null,
      reviewers: [],
      labels: [],
      checks: [{ name: "lint", status: "success", description: null, url: null }],
      mergeCapabilities: { merge: true, squash: true, rebase: true },
      viewer: "author",
    };
    let reads = 0;
    const reactor = yield* PullRequestWatchReactor.make.pipe(
      Effect.provide(
        Layer.mock(PullRequestService.PullRequestService)({
          watchFingerprint: () => Effect.succeed(null),
          detail: () => {
            reads += 1;
            return ending === "unreadable-merged"
              ? Effect.fail(
                  new PullRequestOperationError({
                    operation: "getChangeRequest",
                    detail: "Host read failed",
                  }),
                )
              : Effect.succeed(detail);
          },
          activity: () =>
            Effect.succeed({
              comments:
                ending === "quiet" || ending === "unreadable-merged"
                  ? []
                  : [
                      {
                        id: "actual-review",
                        kind: "issue-comment",
                        author: { login: "reviewer", name: null, avatarUrl: null },
                        body: "Read this actual terminal review",
                        createdAt: DateTime.formatIso(DateTime.add(f.now, { seconds: 1 })),
                        url: null,
                        path: null,
                        reviewState: null,
                      },
                    ],
              commentCount: 1,
              commentsTruncated: false,
              reviewThreads: [],
              commits: [],
            }),
        }),
      ),
    );
    for (let pass = 0; pass < (ending === "unreadable-merged" ? 8 : 1); pass++)
      yield* reactor.sweep;
    const reserved = yield* f.orchestrator.getThreadProjection(f.childThreadId);
    const obligation = reserved.runs.find((row) => row.id === f.source.id)!
      .pullRequestWatchObligations![0]!;
    assert.equal(obligation.state, ending === "quiet" ? "active" : "terminal-pending");
    assert.isDefined(obligation.pending);
    if (ending === "merged" || ending === "closed" || ending === "comment-limit")
      assert.include(obligation.pending!.text, "Read this actual terminal review");
    if (ending === "merged" || ending === "closed") {
      assert.include(obligation.pending!.text, "stopped watching");
      assert.notInclude(obligation.pending!.text, "stays linked and watched");
      assert.notInclude(obligation.pending!.text, "is watching for you");
      assert.notInclude(obligation.pending!.text, "wakes you on the next change");
    }
    if (ending === "unreadable-merged") {
      assert.include(obligation.pending!.text, "merged");
      assert.include(obligation.pending!.text, "latest comments and reviews were not read");
    }
    assert.equal(reads, ending === "unreadable-merged" ? 8 : 1);
    yield* f.orchestrator.recoverDelegatedTasks;
    assert.isNull(
      (yield* f.orchestrator.getThreadProjection(f.parentThreadId)).subagents.find(
        (row) => row.id === f.task.id,
      )?.result,
    );
    yield* drainWatchDelivery(f.childThreadId);
    const continued = yield* f.orchestrator.getThreadProjection(f.childThreadId);
    const wake = continued.runs.find((row) => row.userMessageId === obligation.pending!.messageId)!;
    assert.equal(wake.delegatedTaskId, f.task.id);
    if (ending === "quiet") {
      assert.equal(continued.thread.pullRequests![0]!.watch?.generation, initial.generation);
      yield* f.orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("reactor-stop-quiet"),
        threadId: f.childThreadId,
        stopDelegatedTasks: false,
      });
    } else {
      assert.isUndefined(continued.thread.pullRequests![0]!.watch);
      yield* f.finish(wake, "wake");
      yield* f.orchestrator.recoverDelegatedTasks;
      assert.equal(
        (yield* f.orchestrator.getThreadProjection(f.parentThreadId)).subagents.find(
          (row) => row.id === f.task.id,
        )?.status,
        "completed",
      );
    }
  }).pipe(Effect.provide(Layer.fresh(layerTest)));

it.layer(layerTest)("owned pull request watch continuations", (it) => {
  it.effect(
    "replays the saved terminal event after rejected admission and a reactor restart without reading the host",
    replayTerminalWatchEventAfterRestart,
  );
  it.effect(
    "retains an earlier pending update and a racing final event, including cancellation before the final wake starts",
    retainPendingWatchUpdateAndRacingFinalEvent,
  );
  it.effect.each(keepWatchWakePendingBehindBarrierCases)(
    "keeps a %s automatic watch wake outstanding without starting it",
    keepWatchWakePendingBehindBarrier,
  );
  it.effect.each(keepRemoteWatchSourceTaskAssociationCases)(
    "preserves remote source-task association until %s",
    keepRemoteWatchSourceTaskAssociation,
  );
  it.effect.each(processOwnedWatchReactorEventCases)(
    "processes an owned reactor %s event",
    processOwnedWatchReactorEvent,
  );
});
