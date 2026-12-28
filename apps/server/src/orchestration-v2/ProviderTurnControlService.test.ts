// oxlint-disable t3code/no-mock-soup-in-tests -- The carried steering cases assert service-level error fields the Story API cannot observe.
import { assert, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2ProviderThread } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId, ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderTurnControlService from "./ProviderTurnControlService.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Ref from "effect/Ref";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EventStore from "./EventStore.ts";
import * as PauseStore from "../environment/EnvironmentPauseStore.ts";

const layerEventSink = EventSink.layer.pipe(
  Layer.provide(
    Layer.merge(
      EventStore.layer,
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
    ),
  ),
  Layer.provide(SqlitePersistence.layerMemory),
);

const driver = ProviderDriverKind.make("codex");
const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection = {
  instanceId: providerInstanceId,
  model: "gpt-5.4",
} satisfies ModelSelection;

it.effect("preserves steering rejection separately from turn completion", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:steer-rejected");
    const providerSessionId = ProviderSessionId.make("session:steer-rejected");
    const providerThreadId = ProviderThreadId.make("provider-thread:steer-rejected");
    const providerTurnId = ProviderTurnId.make("provider-turn:steer-rejected");
    const messageId = MessageId.make("environment-pause:fixture:thread:steer-rejected:pause:0");
    const runId = RunId.make("run:steer-rejected");
    const nodeId = NodeId.make("node:steer-rejected");
    const attemptId = RunAttemptId.make("attempt:steer-rejected");
    const providerThread: OrchestrationV2ProviderThread = {
      id: providerThreadId,
      driver,
      providerInstanceId,
      providerSessionId,
      appThreadId: threadId,
      ownerNodeId: null,
      nativeThreadRef: null,
      nativeConversationHeadRef: null,
      status: "active",
      firstRunOrdinal: 1,
      lastRunOrdinal: 1,
      handoffIds: [],
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
    };
    const receipts = yield* Ref.make<ReadonlyArray<boolean | "cancelled">>([]);
    for (const testCase of [
      {
        target: "cancelled-pause",
        status: "running",
        adapterRejected: undefined,
        deliveryRejected: undefined,
      },
      { target: "recorded", status: "running", adapterRejected: true, deliveryRejected: true },
      {
        target: "recorded",
        status: "running",
        adapterRejected: undefined,
        deliveryRejected: undefined,
      },
      {
        target: "recorded",
        status: "pending",
        adapterRejected: undefined,
        deliveryRejected: undefined,
      },
      ...(["completed", "interrupted", "failed", "cancelled"] as const).map((status) => ({
        target: "recorded" as const,
        status,
        adapterRejected: undefined,
        deliveryRejected: true,
      })),
      ...(["completed", "interrupted", "failed", "cancelled", "rolled_back"] as const).map(
        (runStatus) => ({
          target: "terminal-run" as const,
          status: "running" as const,
          runStatus,
          adapterRejected: undefined,
          deliveryRejected: true,
        }),
      ),
      ...(
        [
          "detached",
          "retargeted",
          "missing-thread",
          "missing-turn",
          "mismatched-thread",
          "missing-run",
          "missing-message",
        ] as const
      ).map((target) => ({
        target,
        status: "running" as const,
        adapterRejected: undefined,
        deliveryRejected: true,
      })),
      {
        target: "read-failure",
        status: "running",
        adapterRejected: undefined,
        deliveryRejected: undefined,
      },
      {
        target: "missing-run",
        status: "pending",
        adapterRejected: undefined,
        deliveryRejected: undefined,
      },
      ...(["missing-session", "session-read-failure"] as const).map((target) => ({
        target,
        status: "running" as const,
        adapterRejected: undefined,
        deliveryRejected: undefined,
      })),
    ] as const) {
      const runStatus = "runStatus" in testCase ? testCase.runStatus : "running";
      const context = {
        providerThread:
          testCase.target === "missing-thread"
            ? undefined
            : {
                ...providerThread,
                providerSessionId:
                  testCase.target === "detached"
                    ? null
                    : testCase.target === "retargeted"
                      ? ProviderSessionId.make("session:replacement")
                      : providerSessionId,
              },
        providerTurn:
          testCase.target === "missing-turn"
            ? undefined
            : {
                id: providerTurnId,
                providerThreadId:
                  testCase.target === "mismatched-thread"
                    ? ProviderThreadId.make("provider-thread:other")
                    : providerThreadId,
                status: testCase.status,
                nodeId,
                runAttemptId: attemptId,
                nativeTurnRef: null,
                ordinal: 1,
                startedAt: now,
                completedAt:
                  testCase.status === "running" || testCase.status === "pending" ? null : now,
              },
        attempt: undefined,
        message:
          testCase.target === "missing-message"
            ? undefined
            : {
                id: messageId,
                threadId,
                runId,
                nodeId,
                role: "user",
                text: "Pause after the current tool.",
                attachments: [],
                createdBy: "user",
                creationSource: "server",
                streaming: false,
                createdAt: now,
                updatedAt: now,
              },
        run:
          testCase.target === "missing-run"
            ? undefined
            : {
                id: runId,
                threadId,
                ordinal: 1,
                providerInstanceId,
                modelSelection,
                providerThreadId,
                userMessageId: messageId,
                rootNodeId: nodeId,
                activeAttemptId: testCase.status === "running" ? attemptId : null,
                status: runStatus,
                requestedAt: now,
                startedAt: now,
                completedAt: null,
                checkpointId: null,
                contextHandoffId: null,
              },
      } satisfies ProjectionStore.ProjectionProviderControlContext;
      const runtime = {
        instanceId: providerInstanceId,
        driver,
        providerSessionId,
        providerSession: {
          id: providerSessionId,
          driver,
          providerInstanceId,
          status: "running",
          cwd: "/workspace",
          model: modelSelection.model,
          capabilities: CodexProviderCapabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
        events: Stream.empty,
        ensureThread: () => Effect.die("unused ensureThread"),
        resumeThread: () => Effect.die("unused resumeThread"),
        startTurn: () => Effect.die("unused startTurn"),
        steerTurn: () =>
          testCase.target === "recorded" && testCase.status === "running"
            ? Effect.fail(
                new ProviderAdapter.ProviderAdapterSteerRunError({
                  driver,
                  providerThreadId,
                  providerTurnId,
                  ...(testCase.adapterRejected ? { deliveryRejected: true } : {}),
                }),
              )
            : Effect.die("Inactive provider turns must not receive steering"),
        interruptTurn: () => Effect.die("unused interruptTurn"),
        respondToRuntimeRequest: () => Effect.die("unused respondToRuntimeRequest"),
        readThreadSnapshot: () => Effect.die("unused readThreadSnapshot"),
        rollbackThread: () => Effect.die("unused rollbackThread"),
        forkThread: () => Effect.die("unused forkThread"),
      } satisfies ProviderAdapter.ProviderAdapterSessionRuntime;
      const layerControl = ProviderTurnControlService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            testCase.target === "cancelled-pause"
              ? Layer.mock(PauseStore.EnvironmentPauseStore)({
                  get: Effect.succeed(null),
                  recordDelivery: (_id, delivered) =>
                    Ref.update(receipts, (rows) => [...rows, delivered]),
                })
              : Layer.empty,
            layerEventSink,
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getProviderControlContext: () =>
                testCase.target === "read-failure"
                  ? Effect.fail(
                      new ProjectionStore.ProjectionStoreReadError({
                        threadId,
                        cause: "storage unavailable",
                      }),
                    )
                  : Effect.succeed(context),
            }),
            Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
              get: () =>
                testCase.target === "missing-session"
                  ? Effect.succeedNone
                  : testCase.target === "session-read-failure"
                    ? Effect.fail(
                        new ProviderSessionManager.ProviderSessionLookupError({
                          providerSessionId,
                          cause: "session unavailable",
                        }),
                      )
                    : testCase.target === "recorded" || testCase.target === "cancelled-pause"
                      ? Effect.succeedSome(runtime)
                      : Effect.die("Invalid targets must not reach a live provider session"),
            }),
            McpAppModelContext.layerEmpty,
          ),
        ),
      );
      const result = yield* Effect.gen(function* () {
        const control = yield* ProviderTurnControlService.ProviderTurnControlServiceV2;
        return yield* control
          .steer({
            threadId,
            providerSessionId,
            providerThreadId,
            providerTurnId,
            messageId,
          })
          .pipe(Effect.result);
      }).pipe(Effect.provide(layerControl));
      if (testCase.target === "cancelled-pause") {
        assert.equal(result._tag, "Success");
        assert.deepEqual(yield* Ref.get(receipts), ["cancelled"]);
        assert.equal(context.run?.status, "running");
        continue;
      }
      assert.equal(result._tag, "Failure");
      if (result._tag !== "Failure") return;
      const error = result.failure;
      assert.equal(
        error.turnCompleted,
        testCase.status === "pending"
          ? false
          : testCase.target === "recorded"
            ? testCase.status === "completed"
            : testCase.target === "terminal-run"
              ? runStatus === "completed"
              : undefined,
        testCase.target,
      );
      assert.equal(error.deliveryRejected, testCase.deliveryRejected, testCase.target);
      assert.equal(
        context.providerTurn?.status,
        testCase.target === "missing-turn" ? undefined : testCase.status,
      );
    }
  }),
);
