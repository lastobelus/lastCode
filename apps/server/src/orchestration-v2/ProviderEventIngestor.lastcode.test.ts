import { assert, it } from "@effect/vitest";
import { ProviderSessionId, RunId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProviderThread } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";

import {
  CODEX_DRIVER,
  layerTest,
  makeIngestorFixture,
  modelSelection,
} from "./ProviderEventIngestor.testkit.ts";

it.effect("applies a same-session roster clear without rewinding the active turn", () =>
  Effect.gen(function* () {
    const { now, eventSink, projectionStore, ingestor, idAllocator, threadEvent, allocateSession } =
      yield* makeIngestorFixture;
    const providerSessionId = yield* allocateSession;
    yield* eventSink.write({ events: [threadEvent] });

    const providerThread: OrchestrationV2ProviderThread = {
      id: idAllocator.derive.providerThread({
        driver: CODEX_DRIVER,
        nativeThreadId: "native-thread",
      }),
      driver: CODEX_DRIVER,
      providerInstanceId: modelSelection.instanceId,
      providerSessionId,
      appThreadId: threadEvent.threadId,
      ownerNodeId: null,
      nativeThreadRef: {
        driver: CODEX_DRIVER,
        nativeId: "native-thread",
        strength: "strong",
      },
      nativeConversationHeadRef: null,
      status: "idle",
      firstRunOrdinal: null,
      lastRunOrdinal: null,
      handoffIds: [],
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
    };

    // A wake can be admitted before the session's adapter has registered its turn.
    const current = {
      ...providerThread,
      status: "active" as const,
      firstRunOrdinal: 1,
      lastRunOrdinal: 2,
      pendingBackgroundTasks: [
        { taskId: "stopped", kind: "command" as const, awaited: true as const },
      ],
      owedBackgroundResults: [{ taskId: "command", originRunId: RunId.make("run:origin") }],
    };
    const input = {
      providerSessionId,
      providerInstanceId: modelSelection.instanceId,
      threadId: threadEvent.threadId,
    };
    yield* ingestor.ingestNormalized({
      ...input,
      event: { type: "provider_thread.updated", driver: CODEX_DRIVER, providerThread: current },
    });
    const clearedRoster = {
      type: "provider_thread.updated" as const,
      driver: CODEX_DRIVER,
      sessionScoped: true,
      backgroundRosterOnly: true as const,
      providerThread: {
        ...providerThread,
        lastRunOrdinal: 1,
        pendingBackgroundTasks: [],
        owedBackgroundResults: [],
      },
    };
    const cleared = yield* ingestor.ingestNormalized({
      ...input,
      event: clearedRoster,
    });
    assert.lengthOf(cleared, 1);
    const [saved] = (yield* projectionStore.getThreadProjection(threadEvent.threadId))
      .providerThreads;
    assert.equal(saved?.lastRunOrdinal, 2);
    assert.equal(saved?.status, "active");
    assert.deepEqual(saved?.pendingBackgroundTasks, []);
    assert.deepEqual(saved?.owedBackgroundResults, []);

    const replacedSession = ProviderSessionId.make("provider-session:replaced");
    const discarded = yield* ingestor.ingestNormalized({
      ...input,
      providerSessionId: replacedSession,
      event: {
        ...clearedRoster,
        providerThread: { ...current, providerSessionId: replacedSession },
      },
    });
    assert.isEmpty(discarded);
  }).pipe(Effect.provide(layerTest)),
);
