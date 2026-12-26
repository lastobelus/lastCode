import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { assert, it } from "@effect/vitest";
import { NodeId, RunAttemptId, RunId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as ProviderUsageAnalytics from "../telemetry/ProviderUsageAnalytics.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import { UsageLimitResetFallback } from "../usage/UsageLimitSources.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import type { ServerProvider } from "@t3tools/contracts/server";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import {
  layerTestEventSink,
  makeLayerTest,
  layerTest,
  modelSelection,
  CODEX_DRIVER,
  makeIngestorFixture,
} from "./ProviderEventIngestor.testkit.ts";

it.effect("takes a hub's reset for an unreset usage_limit, then refreshes the snapshot", () =>
  Effect.gen(function* () {
    const refreshed = yield* Deferred.make<void>();
    const adapter = yield* ProviderAdapter.ProviderAdapter.pipe(
      Effect.provide(
        Layer.mock(ProviderAdapter.ProviderAdapter)({
          instanceId: ProviderInstanceId.make("cursor-work"),
          driver: ProviderDriverKind.make("cursor"),
        }),
      ),
    );
    const instance: ProviderInstance = {
      instanceId: ProviderInstanceId.make("cursor-work"),
      driverKind: ProviderDriverKind.make("cursor"),
      continuationIdentity: {
        driverKind: ProviderDriverKind.make("cursor"),
        continuationKey: "work",
      },
      enabled: true,
      displayName: undefined,
      orchestrationAdapter: adapter,
      textGeneration: {
        generatePromptSnippets: () => Effect.die("unused"),
        generateIncomingMessageSummary: () => Effect.die("unused"),
        generateBranchName: () => Effect.die("unused"),
        generateCommitMessage: () => Effect.die("unused"),
        generatePrContent: () => Effect.die("unused"),
        generateThreadTitle: () => Effect.die("unused"),
        generateReviewGuide: () => Effect.die("unused"),
        generateTranscriptionPostProcessing: () => Effect.die("unused"),
      },
      snapshot: {
        refreshUsage: () => Deferred.succeed(refreshed, undefined).pipe(Effect.asVoid),
        getSnapshot: Effect.succeed({
          auth: { status: "authenticated", endpoint: "http://hub.test:8317" },
        } as ServerProvider),
        refresh: Effect.die("unused"),
        resolveMaintenance: () => Effect.die("unused"),
        applyUsageLimits: () => Effect.die("unused"),
        streamChanges: Stream.empty,
      },
    };
    const lookups: ProviderInstanceId[] = [];
    const hubLookups: Array<[string, string, string | null]> = [];
    const instances = Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
      getInstance: (id) =>
        Effect.sync(() => {
          lookups.push(id);
          return id === instance.instanceId ? instance : undefined;
        }),
    });
    yield* Effect.gen(function* () {
      const { eventSink, ingestor, idAllocator, threadEvent } = yield* makeIngestorFixture;
      yield* eventSink.write({ events: [threadEvent] });
      const input = {
        providerSessionId: yield* idAllocator.allocate.providerSession({
          providerInstanceId: instance.instanceId,
          threadId: threadEvent.threadId,
        }),
        providerInstanceId: instance.instanceId,
        threadId: threadEvent.threadId,
      };
      for (const failureClass of ["validation_error", "usage_limit"] as const) {
        const stored = yield* ingestor.ingestNormalized({
          ...input,
          event: {
            type: "turn.terminal",
            driver: instance.driverKind,
            providerThreadId: idAllocator.derive.providerThread({
              driver: instance.driverKind,
              nativeThreadId: "limited",
            }),
            providerTurnId: idAllocator.derive.providerTurn({
              driver: instance.driverKind,
              nativeTurnId: failureClass,
            }),
            runOrdinal: 1,
            failureItemOrdinal: 1,
            status: "failed",
            failure: makeProviderFailure({
              class: failureClass,
              message: "Provider rejected turn.",
            }),
            threadDisposition: "reusable",
          },
        });
        assert.equal(stored.length, 1);
        if (failureClass === "validation_error") assert.deepEqual(lookups, []);
        else {
          const event = stored[0]?.event;
          assert.equal(
            event?.type === "turn-item.updated" && event.payload.type === "error"
              ? event.payload.failure.resetAt
              : undefined,
            "2026-11-13T18:00:00.000Z",
          );
        }
      }
      assert.deepEqual(lookups, [instance.instanceId, instance.instanceId]);
      assert.deepEqual(hubLookups, [["cursor", "http://hub.test:8317", "gpt-5.4"]]);
      yield* Deferred.await(refreshed);
    }).pipe(
      Effect.provide(makeLayerTest(layerTestEventSink, instances)),
      Effect.provideService(UsageLimitResetFallback, {
        resetAt: (driver, endpoint, model) =>
          Effect.sync(() => {
            hubLookups.push([driver, endpoint, model]);
            return "2026-11-13T18:00:00.000Z";
          }),
      }),
    );
  }),
);

const billedProviderTurn = (
  now: DateTime.Utc,
  idAllocator: IdAllocator.IdAllocatorV2["Service"],
) => {
  const providerThreadId = idAllocator.derive.providerThread({
    driver: CODEX_DRIVER,
    nativeThreadId: "billing-thread",
  });
  return {
    id: idAllocator.derive.providerTurn({ driver: CODEX_DRIVER, nativeTurnId: "billing-turn" }),
    providerThreadId,
    nodeId: NodeId.make("node:billing-turn"),
    runAttemptId: null,
    nativeTurnRef: null,
    ordinal: 1,
    status: "completed" as const,
    startedAt: now,
    completedAt: DateTime.makeUnsafe(DateTime.toEpochMillis(now) + 120),
    tokenUsage: {
      inputTokens: 4000,
      cachedInputTokens: 3000,
      outputTokens: 100,
      usedTokens: 4100,
      updatedAt: DateTime.formatIso(now),
    },
    turnTokenUsage: {
      usageStatus: "complete" as const,
      usageScope: "main_agent" as const,
      hasSubagents: false,
      inputTokens: 40,
      cachedInputTokens: 30,
      outputTokens: 10,
    },
  };
};

it.effect("records accepted billed turn usage once without billing the context window", () => {
  const recorded: Array<ProviderUsageAnalytics.ProviderTurnReport> = [];
  const layerAnalytics = Layer.succeed(ProviderUsageAnalytics.ProviderTurnAnalytics, {
    runStarted: () => Effect.void,
    turnCompleted: (report) =>
      Effect.sync(() => {
        recorded.push(report);
      }),
    runSettled: () => Effect.void,
  });
  return Effect.gen(function* () {
    const { now, eventSink, ingestor, idAllocator, threadEvent, allocateSession } =
      yield* makeIngestorFixture;
    yield* eventSink.write({ events: [threadEvent] });
    const providerSessionId = yield* allocateSession;
    const providerTurn = billedProviderTurn(now, idAllocator);
    const input = {
      providerSessionId,
      providerInstanceId: modelSelection.instanceId,
      threadId: threadEvent.threadId,
      analyticsContext: {
        modelSelection,
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        origin: {
          createdBy: "agent" as const,
          creationSource: "provider" as const,
          scheduled: false,
          subagent: true,
        },
      },
      event: { type: "provider_turn.updated" as const, driver: CODEX_DRIVER, providerTurn },
    };
    yield* ingestor.ingestNormalized(input);
    yield* ingestor.ingestNormalized(input);
    const ignored = yield* ingestor.ingestNormalized({
      ...input,
      event: {
        ...input.event,
        providerTurn: {
          ...providerTurn,
          id: idAllocator.derive.providerTurn({
            driver: CODEX_DRIVER,
            nativeTurnId: "stale-billing-turn",
          }),
        },
      },
      writeIfRunCurrent: {
        runId: RunId.make("missing-run"),
        activeAttemptId: RunAttemptId.make("stale-attempt"),
        expectedStatus: "running",
      },
    });
    assert.isEmpty(ignored);
    assert.lengthOf(recorded, 1);
    assert.deepEqual(recorded[0], {
      driver: CODEX_DRIVER,
      providerTurn,
      context: input.analyticsContext,
      toolCounts: {},
      toolNameCounts: {},
    });
  }).pipe(Effect.provide(layerTest.pipe(Layer.provide(layerAnalytics))));
});
