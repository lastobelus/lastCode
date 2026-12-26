import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ProviderThread,
} from "@t3tools/contracts/orchestrationV2";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Continuations from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as CodexReplay from "effect-codex-app-server/replay";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as EffectWorker from "../EffectWorker.ts";
import * as Orchestrator from "../Orchestrator.ts";
import * as ProviderAdapterRegistry from "../ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "../ThreadManagementService.ts";
import { readReplayFixtureTranscript } from "../../../testkit/ProviderReplayFixtures.ts";
import { layerWithRegistry } from "../../../testkit/ProviderReplayHarness.ts";
import * as CodexTestkit from "./CodexAdapter.testkit.ts";
import { CODEX_DEFAULT_INSTANCE_ID } from "./CodexAdapterSupport.ts";

const title = "Replay fixture: simple";
const prompt = "Respond with the following text: fixture simple ok";
const threadId = ThreadId.make("thread-codex-background-wait");
const projectId = ProjectId.make("project-codex-background-wait");
const modelSelection = { instanceId: CODEX_DEFAULT_INSTANCE_ID, model: "gpt-6-luna" };
const taskId = "call-codex-bg-command";
const processId = "4242";
const command = "sleep 20 && echo CODEX_BG_WAKE_DONE";
const resultText = "CODEX_BG_WAKE_DONE";
const nextNativeTurnId = "native-codex-bg-next-turn";

const backgroundReplay = Effect.fnUntraced(function* (cwd: string, includeNextTurn: boolean) {
  const fixture = yield* readReplayFixtureTranscript(
    new URL("../../../testkit/fixtures/simple/codex_transcript.ndjson", import.meta.url),
  ).pipe(Effect.flatMap(CodexTestkit.CodexOrchestratorReplayHarness.decodeTranscript));
  const entries = fixture.entries.map((entry) => {
    if (entry.type === "runtime_exit" || !Predicate.isObject(entry.frame)) return entry;
    const params = entry.frame.params;
    return Predicate.isObject(params) && params.cwd === "<workspace>"
      ? { ...entry, frame: { ...entry.frame, params: { ...params, cwd } } }
      : entry;
  });
  const firstStart = entries.find(
    (entry) => entry.type === "expect_outbound" && entry.label === "turn/start",
  );
  const endIndex = entries.findIndex(
    (entry) => entry.type === "emit_inbound" && entry.label === "turn/completed",
  );
  const terminal = entries[endIndex];
  assert(
    terminal?.type === "emit_inbound" &&
      Predicate.isObject(terminal.frame) &&
      Predicate.isObject(terminal.frame.params) &&
      Predicate.isObject(terminal.frame.params.turn),
  );
  assert(
    firstStart?.type === "expect_outbound" &&
      Predicate.isObject(firstStart.frame) &&
      Predicate.isObject(firstStart.frame.params),
  );
  const nativeThreadId = terminal.frame.params.threadId;
  const nativeTurnId = terminal.frame.params.turn.id;
  const notify = (
    label: string,
    method: string,
    params: Record<string, unknown>,
  ): CodexReplay.CodexAppServerReplayEntry => ({
    type: "emit_inbound",
    label,
    frame: { method, params: { threadId: nativeThreadId, ...params } },
  });
  const commandUpdate = (completed: boolean) =>
    notify(
      completed ? "command finished" : "command started",
      completed ? "item/completed" : "item/started",
      {
        turnId: nativeTurnId,
        item: {
          type: "commandExecution",
          id: taskId,
          command,
          cwd,
          processId,
          source: "unifiedExecStartup",
          status: completed ? "completed" : "inProgress",
          commandActions: [{ type: "unknown", command }],
          aggregatedOutput: completed ? `${resultText}\n` : null,
          exitCode: completed ? 0 : null,
          durationMs: completed ? 25_000 : null,
        },
      },
    );
  const exchange = (id: number, method: string, params: Record<string, unknown>, result: unknown) =>
    [
      { type: "expect_outbound", label: method, frame: { id, method, params } },
      { type: "emit_inbound", label: method, frame: { id, result } },
    ] as const satisfies ReadonlyArray<CodexReplay.CodexAppServerReplayEntry>;

  const frames = [
    ...entries.slice(0, endIndex),
    commandUpdate(false),
    terminal,
    ...exchange(
      7,
      "thread/backgroundTerminals/list",
      { threadId: nativeThreadId },
      { data: [{ processId }], nextCursor: null },
    ),
  ];
  if (includeNextTurn) {
    const nextTurn = {
      ...terminal.frame.params.turn,
      id: nextNativeTurnId,
      status: "inProgress",
      completedAt: null,
      items: [],
      itemsView: "notLoaded",
    };
    const [start, response] = exchange(
      9,
      "turn/start",
      { ...firstStart.frame.params, input: [{ type: "text", text: "Continue" }] },
      { turn: nextTurn },
    );
    frames.push(
      ...exchange(8, "config/read", { cwd, includeLayers: false }, { config: {}, origins: {} }),
      start,
      commandUpdate(true),
      { ...response, label: "next turn response" },
      notify("next turn started", "turn/started", { turn: nextTurn }),
      notify("next turn registered", "thread/goal/updated", {
        turnId: nextNativeTurnId,
        goal: {
          threadId: nativeThreadId,
          objective: "Continue",
          status: "paused",
          tokenBudget: null,
          tokensUsed: 0,
          timeUsedSeconds: 0,
          createdAt: 1782622440,
          updatedAt: 1782622465,
        },
      }),
    );
  }
  return { ...fixture, scenario: "codex-background-wait", entries: frames };
});

const runtimePolicy = {
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: "/workspace",
} as const;

const makeTurn = Effect.fnUntraced(function* (
  providerThread: OrchestrationV2ProviderThread,
  text: string,
  ordinal: number,
): Effect.fn.Return<ProviderAdapter.ProviderAdapterTurnInput> {
  const now = yield* DateTime.now;
  return {
    appThread: {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId,
      title,
      providerInstanceId: modelSelection.instanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: providerThread.id,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
    threadId,
    runId: RunId.make(`run:codex-background-wait:${ordinal}`),
    runOrdinal: ordinal,
    providerTurnOrdinal: ordinal,
    attemptId: RunAttemptId.make(`attempt:codex-background-wait:${ordinal}`),
    rootNodeId: NodeId.make(`node:codex-background-wait:${ordinal}`),
    providerThread,
    message: {
      createdBy: "user",
      creationSource: "web",
      messageId: MessageId.make(`message:codex-background-wait:${ordinal}`),
      text,
      attachments: [],
    },
    modelSelection,
    runtimePolicy,
  };
});

it.effect.each(["dispatch", processId, taskId, "clear-running"])(
  "awaits only marked commands (%s)",
  (resolution) =>
    Effect.gen(function* () {
      const settle = yield* Deferred.make<void>();
      const complete = yield* Deferred.make<void>();
      const commandFinished = yield* Deferred.make<void>();
      const registered = yield* Deferred.make<void>();
      const requests = yield* Queue.unbounded<Continuations.ProviderContinuationRequest>();
      const layerRequests = Layer.succeed(Continuations.ProviderContinuationRequests, {
        offer: (request) => Queue.offer(requests, request).pipe(Effect.asVoid),
        take: Queue.take(requests).pipe(
          Effect.map((request) => ({ request, release: () => {}, settle: () => {} })),
        ),
      });
      const transcript = yield* backgroundReplay(runtimePolicy.cwd, true);
      const driver = yield* CodexReplay.makeReplayDriver(transcript, {
        beforeEmitInbound: (entry) => {
          switch (entry.label) {
            case "turn/completed":
              return Deferred.await(settle);
            case "command finished":
              return Deferred.await(complete);
            case "next turn response":
              return Deferred.await(commandFinished);
            case "next turn registered":
              return Deferred.await(registered);
            default:
              return Effect.void;
          }
        },
      });
      const registry = yield* Layer.build(
        CodexTestkit.layer({ transcript, driver }).pipe(
          Layer.provide(Layer.merge(layerRequests, McpProviderSessions.layer)),
        ),
      );
      const adapter = yield* Effect.provide(
        ProviderAdapterRegistry.ProviderAdapterRegistryV2.use((service) =>
          service.get(modelSelection.instanceId),
        ),
        registry,
      );
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("session-codex-background-wait"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const events: ProviderAdapter.ProviderAdapterEvent[] = [];
      const changes = yield* Queue.unbounded<void>();
      yield* runtime.events.pipe(
        Stream.runForEach((event) => {
          if (event.type === "events.barrier") return event.after;
          return Effect.gen(function* () {
            events.push(event);
            if (
              event.type === "turn_item.updated" &&
              event.turnItem.type === "command_execution" &&
              event.turnItem.status === "completed"
            ) {
              yield* Deferred.succeed(commandFinished, undefined);
            }
            yield* Queue.offer(changes, undefined);
          });
        }),
        Effect.forkScoped,
      );
      const until = (predicate: () => boolean) =>
        Effect.gen(function* () {
          while (!predicate()) yield* Queue.take(changes);
        });
      const firstTurn = yield* makeTurn(providerThread, prompt, 1);
      yield* runtime.startTurn(firstTurn);
      const commands = () =>
        events.flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "command_execution"
            ? [[event.turnItem.status, event.turnItem.completionWake]]
            : [],
        );
      const latestRoster = () =>
        events.findLast((event) => event.type === "provider_thread.updated");
      const tasks = () => latestRoster()?.providerThread.pendingBackgroundTasks ?? [];
      const wait = runtime.awaitBackgroundTasks;
      assert.isDefined(wait);
      const mark = (taskIds: ReadonlyArray<string>, awaited = true) =>
        wait!({ providerThread, taskIds, awaited });

      yield* until(() => commands().length === 1);
      assert.deepEqual(tasks(), []);
      assert.deepEqual(
        yield* wait!({
          providerThread: { ...providerThread, id: ProviderThreadId.make("foreign-thread") },
          taskIds: [processId],
          awaited: true,
        }),
        { matched: [] },
      );
      assert.deepEqual(yield* mark(["unknown"]), { matched: [] });
      assert.deepEqual(yield* mark([processId, processId, "unknown"]), { matched: [processId] });
      yield* until(() => tasks().length === 1);
      assert.deepEqual(tasks(), [
        { taskId, kind: "command", description: command, awaited: true, runId: firstTurn.runId },
      ]);

      yield* Deferred.succeed(settle, undefined);
      yield* until(() => events.some((event) => event.type === "turn.terminal"));
      assert.lengthOf(tasks(), 1);
      assert.deepEqual(yield* mark([processId], false), { matched: [processId] });
      yield* until(() => tasks().length === 0);
      assert.isTrue(latestRoster()?.backgroundRosterOnly);
      assert.isTrue(yield* runtime.hasPendingBackgroundWork!);
      if (resolution !== "clear-running") {
        yield* mark([processId]);
        yield* until(() => tasks().length === 1);
      }
      const nextTurn = yield* makeTurn(
        { ...providerThread, pendingBackgroundTasks: tasks() },
        "Continue",
        2,
      );
      const nextStart = yield* runtime.startTurn(nextTurn).pipe(Effect.forkScoped);
      yield* Deferred.succeed(complete, undefined);
      const wake = yield* Queue.take(requests);
      yield* until(() => commands().length === 2 && tasks().length === 0);
      assert.deepEqual(commands(), [
        ["running", "always"],
        ["completed", "always"],
      ]);
      assert.include(wake.detail, resultText);

      if (resolution === "clear-running") {
        assert.isUndefined(wake.backgroundResultContinuation);
        assert.deepEqual(latestRoster()?.providerThread.owedBackgroundResults, []);
        yield* Fiber.join(nextStart);
        yield* Deferred.succeed(registered, undefined);
        return;
      }
      const owedResult = { taskId, originRunId: firstTurn.runId };
      assert.deepEqual(latestRoster()?.providerThread.owedBackgroundResults, [owedResult]);
      assert.isTrue(latestRoster()?.sessionScoped);
      assert.isTrue(latestRoster()?.backgroundRosterOnly);
      assert.deepEqual(wake.backgroundResultContinuation, {
        providerThreadId: providerThread.id,
        originRunId: firstTurn.runId,
        taskIds: [taskId],
      });
      assert.isBelow(
        events.findLastIndex((event) => event.type === "provider_thread.updated"),
        events.findLastIndex(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "command_execution" &&
            event.turnItem.status === "completed",
        ),
      );
      assert.deepEqual(yield* mark([processId]), { matched: [] });

      yield* Fiber.join(nextStart);
      yield* Deferred.succeed(registered, undefined);
      yield* until(() =>
        events.some(
          (event) =>
            event.type === "provider_thread.updated" &&
            event.providerThread.goal?.objective === "Continue",
        ),
      );
      assert.deepEqual(tasks(), []);
      assert.deepEqual(latestRoster()?.providerThread.owedBackgroundResults, [owedResult]);

      if (resolution === "dispatch") {
        yield* wake.dispatchIfCurrent!(
          Effect.sync(() => {
            assert.deepEqual(latestRoster()?.providerThread.owedBackgroundResults, [owedResult]);
          }),
        );
      } else {
        assert.deepEqual(yield* mark([resolution], false), { matched: [resolution] });
        const skipped = yield* wake.dispatchIfCurrent!(
          Effect.die("cleared result woke the thread"),
        );
        assert.isTrue(Option.isNone(skipped));
      }
      yield* until(() => latestRoster()?.providerThread.owedBackgroundResults?.length === 0);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a session-scoped Codex wait survives the marking turn's completion", () =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("session-scoped-codex-wait");
    const transcript = yield* backgroundReplay(cwd, false);
    const settle = yield* Deferred.make<void>();
    const driver = yield* CodexReplay.makeReplayDriver(transcript, {
      beforeEmitInbound: (entry) =>
        entry.label === "turn/completed" ? Deferred.await(settle) : Effect.void,
    });
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-codex-background-wait"),
        threadId,
        projectId,
        title,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
        createdBy: "user",
        creationSource: "web",
      });
      const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
        orchestrator.streamDomainEvents.pipe(
          Stream.filter(predicate),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped({ startImmediately: true }),
        );
      const started = yield* watch(
        (event) =>
          event.type === "turn-item.updated" &&
          event.payload.type === "command_execution" &&
          event.payload.status === "running",
      );
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("start-codex-background-wait"),
        threadId,
        messageId: MessageId.make("message:codex-background-wait"),
        text: prompt,
        attachments: [],
        createdBy: "user",
        creationSource: "web",
        dispatchMode: { type: "start_immediately" },
      });
      yield* Fiber.join(started);
      const runId = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!.id;
      const marked = yield* watch(
        (event) =>
          event.type === "provider-thread.updated" &&
          event.payload.pendingBackgroundTasks?.some(
            (task) => task.taskId === taskId && task.awaited === true,
          ) === true,
      );
      const result = yield* threads.awaitBackgroundTasks({
        threadId,
        taskIds: [taskId],
        awaited: true,
      });
      assert.deepEqual(result, { matched: [taskId], unmatched: [] });
      yield* Fiber.join(marked);

      const settled = yield* watch(
        (event) =>
          event.type === "run.updated" &&
          event.payload.id === runId &&
          event.payload.status === "completed",
      );
      yield* Deferred.succeed(settle, undefined);
      yield* Fiber.join(settled);
      yield* worker.drain();
      const shell = yield* orchestrator.getThreadShell(threadId);
      assert.deepEqual(
        shell?.pendingBackgroundTasks?.filter((task) => task.awaited === true),
        [{ taskId, kind: "command", description: command, awaited: true, runId }],
      );
    }).pipe(
      Effect.provide(
        layerWithRegistry(
          { name: transcript.scenario, runtimePolicyOverride: { cwd } },
          CodexTestkit.layer({ transcript, driver }),
          { settings: { lastcodeBackgroundWaitEnabled: true } },
        ),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);
