import { assert, it } from "@effect/vitest";
import {
  type ActionResumeState,
  CommandId,
  EventId,
  MessageId,
  OrchestrationV2Command,
  OrchestrationV2DomainEventJson,
  OrchestrationV2AppThreadJson,
  OrchestrationV2ThreadShellJson,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  UpdateDrainAdmissionError,
  UpdateDrainRequestId,
  UpdateDrainTargetVersion,
} from "@t3tools/contracts";
import {
  isThreadAnnotationRevealUnseen,
  threadAnnotationAuthoredBody,
  threadAnnotationEntries,
  threadAnnotationId,
} from "@t3tools/shared/threadAnnotation";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ActionRunStore from "../actionResume/ActionRunStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as UpdateDrainAdmission from "../updateDrain/UpdateDrainAdmission.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import { applyAnnotationEdit, applyAnnotationTriggerCommand } from "./LastCodeAnnotationHide.ts";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import * as ProjectionReplay from "./testkit/ProjectionReplay.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import type { ProviderAdapterV2 } from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import { shellStreamItemFromThreadShell } from "./ShellStream.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

vi.mock("../../package.json", () => ({ default: { version: "0.0.1-nightly.20261120.4980" } }));

const instanceId = ProviderInstanceId.make("codex");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("Metadata does not launch a provider"),
} as ProviderAdapterV2["Service"];
const database = SqlitePersistence.layerMemory;
const settingsLayer = ServerSettings.layerTest();
const alternateInstanceId = ProviderInstanceId.make("alternate-codex");
const metadataRegistry = ProviderAdapterRegistry.layerFromAdapters([
  adapter,
  { ...adapter, instanceId: alternateInstanceId },
]);
const testLayer = Layer.mergeAll(
  database,
  settingsLayer,
  ProjectionStore.layer.pipe(Layer.provide([database, NodeCrypto.layerDigest])),
  ActionRunStore.layer.pipe(Layer.provide(database)),
  ProviderReplayHarness.layerWithRegistry({ name: "lastcode-metadata" }, metadataRegistry, {
    databaseLayer: database,
    runEffectWorker: false,
    serverSettingsLayer: settingsLayer,
  }),
);
const ceilingTestLayer = Layer.mergeAll(
  database,
  settingsLayer,
  ProjectionStore.layer.pipe(Layer.provide([database, NodeCrypto.layerDigest])),
  ProviderReplayHarness.layerWithRegistry(
    { name: "checkpoint-validation-ceiling" },
    metadataRegistry,
    {
      databaseLayer: database,
      runEffectWorker: false,
      managedPolicy: {
        schemaVersion: 1,
        organization: "Example Corp",
        limits: { maxRuntimeMode: "auto-accept-edits" },
      },
    },
  ),
);

const annotationTestLayer = Layer.mergeAll(
  testLayer,
  Layer.mergeAll(ProjectionMaintenance.layer, ProjectionReplay.layer).pipe(
    Layer.provide(Layer.mergeAll(testLayer, EventStore.layer.pipe(Layer.provide(database)))),
  ),
);

const create = (threadId: ThreadId, projectId: ProjectId) => ({
  type: "thread.create" as const,
  commandId: CommandId.make(`create:${threadId}`),
  threadId,
  projectId,
  title: "Metadata thread",
  modelSelection: { instanceId, model: "gpt-6" },
  runtimeMode: "full-access" as const,
  interactionMode: "default" as const,
  branch: null,
  worktreePath: null,
  createdBy: "user" as const,
  creationSource: "web" as const,
});

const decodeCommand = Schema.decodeUnknownSync(OrchestrationV2Command);
const decodeEventJson = Schema.decodeUnknownEffect(OrchestrationV2DomainEventJson);
const encodeThreadJson = Schema.encodeEffect(OrchestrationV2AppThreadJson);
const decodeStoredThread = Schema.decodeEffect(Schema.fromJsonString(OrchestrationV2AppThreadJson));

const annotationFixture = Effect.fn("lastcodeMetadata.annotationFixture")(function* (
  runtimeMode: "full-access" | "auto-accept-edits" = "full-access",
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const sink = yield* EventSink.EventSinkV2;
  const threadId = ThreadId.make("hidden:carrier");
  const projectId = ProjectId.make("hidden:project");
  yield* orchestrator.dispatch({ ...create(threadId, projectId), runtimeMode });
  const now = yield* DateTime.now;
  const anchorMessageId = MessageId.make("hide:anchor");
  yield* sink.write({
    events: [
      {
        id: EventId.make("hidden:message-event"),
        type: "message.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: anchorMessageId,
          threadId,
          runId: null,
          nodeId: null,
          role: "user",
          text: "An anchor for the annotation",
          attachments: [],
          streaming: false,
          createdAt: now,
          updatedAt: now,
          createdBy: "user",
          creationSource: "web",
        },
      },
    ],
  });
  const command = (id: string) => ({ commandId: CommandId.make(id), threadId });
  const read = projections.getThread(threadId);
  return { orchestrator, projections, sink, threadId, projectId, anchorMessageId, read, command };
});

const LegacyNote = Schema.Struct({
  id: Schema.optional(Schema.String),
  body: Schema.String.check(Schema.makeFilter((body) => body.trim().length > 0)),
  anchorMessageId: MessageId,
  createdAt: Schema.String,
  updatedAt: Schema.String,
  resolvedAt: Schema.NullOr(Schema.String),
});
const LegacyAnnotation = Schema.Struct({
  ...LegacyNote.fields,
  otherAnnotations: Schema.optional(Schema.Array(LegacyNote)),
});
const LegacyDetail = OrchestrationV2AppThreadJson.mapFields((fields) => ({
  ...fields,
  annotation: Schema.optional(Schema.NullOr(LegacyAnnotation)),
}));
const LegacyShell = OrchestrationV2ThreadShellJson.mapFields((fields) => ({
  ...fields,
  annotation: Schema.optional(Schema.NullOr(LegacyAnnotation)),
}));
const encodeShellJson = Schema.encodeEffect(OrchestrationV2ThreadShellJson);
const decodeLegacyDetail = Schema.decodeUnknownEffect(LegacyDetail);
const decodeLegacyShell = Schema.decodeUnknownEffect(LegacyShell);

it.effect(
  "keeps trigger-only annotations compatible while distinguishing generated and authored text",
  () =>
    Effect.gen(function* () {
      const { orchestrator, projections, threadId, read, command } = yield* annotationFixture();
      const upsert = (id: string) => ({
        ...command(id),
        type: "thread.annotation.upsert" as const,
      });
      const resolve = (id: string) =>
        orchestrator.dispatch({ ...command(id), type: "thread.annotation.resolve" });
      const hideUntil = { kind: "date" as const, at: "2027-01-01T00:00:00.000Z" };
      assert.equal(
        (yield* Effect.exit(orchestrator.dispatch({ ...upsert("empty"), body: "  " })))._tag,
        "Failure",
      );
      yield* orchestrator.dispatch({ ...upsert("history"), body: "Previous annotation" });
      yield* resolve("resolve:history");
      const arm = { ...upsert("arm"), createNew: true, hideUntil };
      yield* orchestrator.dispatch(arm);
      const hidden = (yield* read).annotation!;
      assert.isTrue(hidden.bodyGenerated);
      assert.equal(threadAnnotationAuthoredBody(hidden), "");
      const verifyOldDecoders = Effect.gen(function* () {
        const detail = yield* encodeThreadJson(yield* read);
        const shell = yield* projections.getThreadShell(threadId);
        assert.isNotNull(shell);
        const wireShell = yield* encodeShellJson(shell!);
        assert.equal((yield* decodeLegacyDetail(detail)).annotation?.body, hidden.body);
        assert.equal((yield* decodeLegacyShell(wireShell)).annotation?.body, hidden.body);
      });
      yield* verifyOldDecoders;
      yield* orchestrator.dispatch({ ...upsert("legacy-echo"), body: hidden.body });
      assert.isTrue((yield* read).annotation?.bodyGenerated);
      yield* TestClock.adjust("1 second");
      const show = yield* orchestrator.dispatch({
        ...upsert("show-now"),
        hideUntil: null,
        expectedHideTriggerId: arm.commandId,
      });
      const shown = (yield* read).annotation!;
      assert.isUndefined(shown.hideUntil);
      assert.equal(shown.reveal?.by, "manual");
      const shell = yield* projections.getThreadShell(threadId);
      const delta = shellStreamItemFromThreadShell({ stored: show.storedEvents[0]!, shell });
      assert.equal(delta.kind, "thread.updated");
      if (delta.kind === "thread.updated") assert.deepEqual(delta.thread.annotation, shown);
      yield* verifyOldDecoders;
      yield* resolve("resolve:generated");
      const history = (yield* read).annotation!;
      assert.equal(history.body, "Previous annotation");
      assert.isUndefined(history.otherAnnotations);
      yield* orchestrator.dispatch({
        ...upsert("gone-show"),
        annotationId: hidden.id,
        hideUntil: null,
        expectedHideTriggerId: arm.commandId,
      });
      assert.deepEqual((yield* read).annotation, history);
      const armAgain = { ...upsert("arm-again"), createNew: true, hideUntil };
      yield* orchestrator.dispatch(armAgain);
      yield* orchestrator.dispatch({
        ...upsert("explicit-body"),
        body: hidden.body,
        bodyEdited: true,
      });
      assert.equal(threadAnnotationAuthoredBody((yield* read).annotation), hidden.body);
      yield* resolve("resolve:authored");
      const resolved = (yield* read).annotation!;
      assert.equal(resolved.body, hidden.body);
      assert.isUndefined(resolved.hideUntil);
      assert.isUndefined(resolved.reveal);
      assert.equal(resolved.otherAnnotations?.[0]?.body, history.body);
    }).pipe(Effect.provide(annotationTestLayer)),
);

it.effect(
  "guards reveals by trigger identity, preserves edits and broadcasts a reveal of an archived thread",
  () =>
    Effect.gen(function* () {
      const { orchestrator, projections, threadId, projectId, read, command } =
        yield* annotationFixture();
      const upsert = (id: string) => ({
        ...command(id),
        type: "thread.annotation.upsert" as const,
      });
      const archive = (id: ThreadId) =>
        orchestrator.dispatch({
          type: "thread.archive",
          threadId: id,
          commandId: CommandId.make(`archive:${id}`),
        });
      const targetId = ThreadId.make("hidden:target");
      yield* orchestrator.dispatch(create(targetId, projectId));
      yield* archive(targetId);
      const invalid = yield* Effect.exit(
        orchestrator.dispatch({
          ...upsert("already-archived"),
          hideUntil: { kind: "thread-archived", threadId: targetId },
        }),
      );
      assert.equal(invalid._tag, "Failure");
      const beforeInvalidDate = yield* read;
      const invalidDate = yield* Effect.exit(
        orchestrator.dispatch({
          ...upsert("malformed-date"),
          hideUntil: { kind: "date", at: "not a date" },
        }),
      );
      assert.equal(invalidDate._tag, "Failure");
      assert.deepEqual(yield* read, beforeInvalidDate);
      yield* orchestrator.dispatch({
        type: "thread.unarchive",
        threadId: targetId,
        commandId: CommandId.make("unarchive:target"),
      });
      yield* orchestrator.dispatch({
        ...upsert("archive-trigger"),
        hideUntil: { kind: "thread-archived", threadId: targetId },
      });
      const archiveTrigger = (yield* read).annotation?.hideUntil;
      assert.equal(archiveTrigger?.kind, "thread-archived");
      assert.equal(
        archiveTrigger?.kind === "thread-archived" && archiveTrigger.targetTitle,
        "Metadata thread",
      );

      const date = {
        kind: "date" as const,
        at: DateTime.formatIso(DateTime.add(yield* DateTime.now, { seconds: 5 })),
      };
      yield* orchestrator.dispatch({
        ...upsert("first-trigger"),
        hideUntil: date,
        body: "First body",
      });
      const first = (yield* read).annotation!;
      yield* orchestrator.dispatch({ ...upsert("body-edit"), body: "Concurrent edit" });
      yield* orchestrator.dispatch({
        ...upsert("manual-reveal"),
        hideUntil: null,
        expectedHideTriggerId: first.hideUntil!.id,
      });
      assert.equal((yield* read).annotation?.body, "Concurrent edit");
      assert.equal((yield* read).annotation?.reveal?.by, "manual");

      const arm = { ...upsert("replacement-trigger"), hideUntil: date };
      yield* orchestrator.dispatch(arm);
      yield* orchestrator.dispatch({
        ...upsert("stale-standalone"),
        hideUntil: null,
        expectedHideTriggerId: first.hideUntil!.id,
      });
      assert.equal((yield* read).annotation?.body, "Concurrent edit");
      yield* orchestrator.dispatch({
        ...upsert("stale-combined"),
        body: "Latest text",
        hideUntil: null,
        expectedHideTriggerId: first.hideUntil!.id,
      });
      assert.equal((yield* read).annotation?.body, "Latest text");
      assert.equal((yield* read).annotation?.hideUntil?.id, arm.commandId);
      assert.isUndefined((yield* read).annotation?.reveal);
      yield* archive(threadId);
      const archived = yield* read;
      yield* TestClock.adjust("5 seconds");
      const reveal = {
        type: "thread.annotation.reveal" as const,
        annotationId: first.id!,
        outcome: "due" as const,
      };
      yield* orchestrator.dispatch({
        ...reveal,
        ...command("late-reveal"),
        triggerId: first.hideUntil!.id,
      });
      assert.deepEqual(yield* read, archived);
      const storedCommand = { ...reveal, ...command("actual-reveal"), triggerId: arm.commandId };
      const result = yield* orchestrator.dispatch(storedCommand);
      const updated = yield* read;
      assert.deepEqual(updated.archivedAt, archived.archivedAt);
      assert.deepEqual(updated.lastVisitedAt, archived.lastVisitedAt);
      assert.equal(updated.annotation?.reveal?.at, DateTime.formatIso(updated.updatedAt));
      assert.isTrue(isThreadAnnotationRevealUnseen(updated.annotation));
      assert.equal((yield* projections.getThreadRecords(threadId, ["runs"])).runs.length, 0);
      const shell = yield* projections.getThreadShell(threadId);
      assert.deepEqual(shell?.annotation, updated.annotation);
      const event = result.storedEvents.find(
        (event) => event.event.type === "thread.annotation-upserted",
      );
      assert.isDefined(event);
      const delta = shellStreamItemFromThreadShell({ stored: event!, shell });
      assert.equal(delta.kind, "thread.removed");
      yield* orchestrator.dispatch(storedCommand);
      assert.deepEqual(yield* read, updated);
      assert.isTrue((yield* (yield* ProjectionReplay.ProjectionReplay).rebuild).valid);
      assert.deepEqual((yield* read).annotation, updated.annotation);
    }).pipe(Effect.provide(annotationTestLayer)),
);

it.effect("counts only strictly newer observed checkpoint builds", () =>
  Effect.gen(function* () {
    const { anchorMessageId, projections, sink, read, command } = yield* annotationFixture();
    const initial = yield* read;
    const now = yield* DateTime.now;
    const at = DateTime.formatIso(now);
    const annotationId = "checkpoint:annotation";
    const arm = {
      ...command(annotationId),
      type: "thread.annotation.upsert" as const,
      hideUntil: { kind: "checkpoints" as const, count: 2 },
    };
    const base = {
      id: annotationId,
      anchorMessageId,
      createdAt: at,
      updatedAt: at,
      resolvedAt: null,
    };
    const lookup = { latestSequence: sink.latestSequence, findThread: projections.findThread };
    const blocked = yield* Effect.exit(applyAnnotationEdit(arm, base, null, lookup, "0.0.1"));
    assert.equal(blocked._tag, "Failure");
    const annotation = yield* applyAnnotationEdit(
      arm,
      base,
      null,
      lookup,
      "0.0.1-nightly.20261120.4979",
    );
    const thread = { ...initial, annotation };
    const progress = {
      ...command("checkpoint:progress"),
      type: "thread.annotation.hide-progress" as const,
      annotationId,
      triggerId: arm.commandId,
    };
    const observe = (state: typeof initial, version: string) =>
      applyAnnotationTriggerCommand(state, progress, DateTime.add(now, { seconds: 1 }), version);
    const first = observe(thread, "0.0.1-nightly.20261120.4979.1")!;
    assert.deepEqual(
      first.annotation?.hideUntil?.kind === "checkpoints" && first.annotation.hideUntil.seenBuilds,
      ["20261120.4979.1"],
    );
    assert.deepEqual(first.updatedAt, thread.updatedAt);
    for (const version of [
      "0.0.1-nightly.20261120.4979.1",
      "0.0.1-nightly.20261120.4979",
      "0.0.1",
    ]) {
      assert.isNull(observe(first, version));
    }
    const finalVersion = "0.0.1-nightly.20261120.4980";
    const shown = observe(first, finalVersion)!;
    assert.isUndefined(shown.annotation?.hideUntil);
    assert.equal(shown.annotation?.reveal?.installedVersion, finalVersion);
    assert.equal(shown.annotation?.reveal?.outcome, "installed");
  }).pipe(Effect.provide(annotationTestLayer)),
);

it.effect.each([
  "validation",
  "unchecked",
  "manual",
  "archived",
  "provider disabled",
  "held queue",
  "queued provider switch",
  "missing provider",
  "runtime ceiling",
] as const)("handles a checkpoint validation wait (%s)", (scenario) =>
  Effect.gen(function* () {
    const { orchestrator, anchorMessageId, projections, sink, threadId, projectId, read, command } =
      yield* annotationFixture(
        scenario === "runtime ceiling" ? "auto-accept-edits" : "full-access",
      );
    const now = yield* DateTime.now;
    const at = DateTime.formatIso(now);
    const annotationId = "checkpoint-validation:note";
    const arm = {
      ...command("checkpoint-validation:arm"),
      type: "thread.annotation.upsert" as const,
      hideUntil: {
        kind: "checkpoints" as const,
        count: 2,
        ...(scenario !== "unchecked" && scenario !== "validation"
          ? { validateOnReveal: true as const }
          : {}),
      },
    };
    const annotation = yield* applyAnnotationEdit(
      arm,
      {
        id: annotationId,
        anchorMessageId,
        createdAt: at,
        updatedAt: at,
        resolvedAt: null,
      },
      null,
      { latestSequence: sink.latestSequence, findThread: projections.findThread },
      "0.0.1-nightly.20261120.4979",
    );
    const observation = {
      ...command("checkpoint-validation:earlier"),
      type: "thread.annotation.hide-progress" as const,
      annotationId,
      triggerId: arm.commandId,
    };
    const progress = applyAnnotationTriggerCommand(
      { ...(yield* read), annotation },
      observation,
      now,
      "0.0.1-nightly.20261120.4979.1",
    )!;
    yield* sink.write({
      events: [
        {
          id: EventId.make("checkpoint-validation:seed"),
          type: "thread.annotation-upserted",
          threadId,
          occurredAt: now,
          payload: progress,
        },
      ],
    });
    if (scenario === "archived") {
      yield* orchestrator.dispatch({
        ...command("checkpoint-validation:archive"),
        type: "thread.archive",
      });
    }
    if (scenario === "manual") {
      yield* orchestrator.dispatch({
        ...command("checkpoint-validation:show-now"),
        type: "thread.annotation.upsert",
        hideUntil: null,
        expectedHideTriggerId: arm.commandId,
      });
    }
    let triggerId = arm.commandId;
    if (scenario === "validation") {
      const enable = {
        ...arm,
        ...command("checkpoint-validation:enable"),
        hideUntil: { ...arm.hideUntil, validateOnReveal: true as const },
      };
      yield* orchestrator.dispatch(enable);
      triggerId = enable.commandId;
      const trigger = (yield* read).annotation?.hideUntil;
      assert.deepEqual(trigger?.kind === "checkpoints" && trigger.seenBuilds, ["20261120.4979.1"]);
    }
    if (scenario === "held queue" || scenario === "queued provider switch") {
      for (const type of ["start_immediately", "queue_after_active"] as const) {
        yield* orchestrator.dispatch({
          ...command(`checkpoint-validation:seed-${type}`),
          type: "message.dispatch",
          messageId: MessageId.make(`checkpoint-validation:seed-${type}`),
          text: "An earlier request",
          attachments: [],
          dispatchMode: { type },
          ...(scenario === "queued provider switch" && type === "queue_after_active"
            ? { modelSelection: { instanceId: alternateInstanceId, model: "gpt-6" } }
            : {}),
          createdBy: "user",
          creationSource: "web",
        });
      }
      if (scenario === "held queue") {
        yield* orchestrator.dispatch({
          ...command("checkpoint-validation:stop"),
          type: "thread.stop",
        });
      }
    }
    const settings = yield* ServerSettings.ServerSettingsService;
    const setProviderEnabled = (enabled: boolean) =>
      settings.updateSettings({
        projectSettingsOverrides: {
          [projectId]: {
            providerInstances: {
              [instanceId]: { enabled },
              [alternateInstanceId]: { enabled: true },
            },
          },
        },
      });
    if (scenario === "provider disabled" || scenario === "queued provider switch")
      yield* setProviderEnabled(false);
    if (scenario === "runtime ceiling" || scenario === "missing provider") {
      const thread = yield* read;
      const missingProvider = ProviderInstanceId.make("removed-codex");
      yield* sink.write({
        events: [
          {
            id: EventId.make("checkpoint-validation:seed-thread-settings"),
            type: "thread.metadata-updated",
            threadId,
            occurredAt: now,
            payload:
              scenario === "runtime ceiling"
                ? { ...thread, runtimeMode: "full-access" }
                : {
                    ...thread,
                    providerInstanceId: missingProvider,
                    modelSelection: { ...thread.modelSelection, instanceId: missingProvider },
                  },
          },
        ],
      });
      if (scenario === "missing provider") {
        yield* settings.updateSettings({
          projectSettingsOverrides: {
            [projectId]: { providerInstances: { [missingProvider]: { enabled: true } } },
          },
        });
      }
    }
    // Distinguish the earlier user messages from a notification requested in the same clock tick.
    if (scenario === "held queue" || scenario === "queued provider switch") {
      yield* TestClock.adjust(1);
    }
    const reveal = { ...observation, ...command("checkpoint-validation:reveal"), triggerId };
    yield* orchestrator.dispatch(reveal);
    yield* orchestrator.dispatch(reveal);
    yield* orchestrator.dispatch({ ...reveal, ...command("checkpoint-validation:repeat") });
    const observedVersion = (yield* read).annotation?.reveal?.installedVersion;
    assert.equal(
      observedVersion,
      scenario === "manual" ? undefined : "0.0.1-nightly.20261120.4980",
    );
    const { messages, runs } = yield* projections.getThreadRecords(threadId, ["messages", "runs"]);
    const validation = runs.filter(
      (run) => run.userMessageId === `checkpoint-validation:${triggerId}`,
    );
    const held = scenario === "provider disabled" || scenario === "held queue";
    assert.lengthOf(
      validation,
      scenario === "unchecked" || scenario === "archived" || scenario === "manual" ? 0 : 1,
    );
    if (validation.length === 0) return;
    const [run] = validation;
    const prompt = messages.find((message) => message.id === run!.userMessageId);
    assert.equal(prompt?.creationSource, "server");
    assert.include(prompt?.text ?? "", "0.0.1-nightly.20261120.4980");
    if (scenario === "validation") assert.equal(run!.status, "starting");
    const readValidationRun = () =>
      projections
        .getThreadRecords(threadId, ["runs"])
        .pipe(Effect.map(({ runs }) => runs.find((candidate) => candidate.id === run!.id)));
    if (scenario === "runtime ceiling") {
      assert.equal(run!.status, "queued");
      assert.notEqual(run!.queueHeld, true);
      yield* orchestrator.dispatch({
        ...command("checkpoint-validation:lower-mode"),
        type: "thread.runtime-mode.set",
        runtimeMode: "auto-accept-edits",
      });
      assert.equal((yield* readValidationRun())?.status, "starting");
    }
    if (scenario === "missing provider") {
      assert.equal(run!.status, "queued");
      yield* orchestrator.dispatch({
        ...command("checkpoint-validation:select-provider"),
        type: "thread.model-selection.set",
        modelSelection: { instanceId, model: "gpt-6" },
      });
      yield* orchestrator.dispatch({
        ...command("checkpoint-validation:resume"),
        type: "queue.resume",
      });
      const resumed = yield* readValidationRun();
      assert.equal(resumed?.status, "starting");
      assert.equal(resumed?.providerInstanceId, instanceId);
    }
    if (scenario === "queued provider switch") {
      assert.equal(run!.status, "queued");
      assert.notEqual(run!.queueHeld, true);
      const earlier = runs.filter((candidate) => candidate.id !== run!.id);
      assert.deepEqual(
        earlier.map((candidate) => candidate.status),
        ["starting", "queued"],
      );
      for (const [index, previous] of earlier.entries()) {
        const { runs } = yield* projections.getThreadRecords(threadId, ["runs"]);
        const current = runs.find((candidate) => candidate.id === previous.id)!;
        assert.equal(current.status, "starting");
        yield* sink.write({
          events: [
            {
              id: EventId.make(`checkpoint-validation:complete-${index}`),
              type: "run.updated",
              threadId,
              runId: current.id,
              occurredAt: now,
              payload: { ...current, status: "completed", completedAt: now },
            },
          ],
        });
        yield* orchestrator.resumeQueuedRuns;
      }
      const started = yield* readValidationRun();
      assert.equal(started?.status, "starting");
      assert.equal(started?.providerInstanceId, alternateInstanceId);
    }
    if (!held) return;
    assert.equal(run!.status, "queued");
    assert.isTrue(run!.queueHeld);
    if (scenario === "provider disabled") yield* setProviderEnabled(true);
    yield* orchestrator.dispatch({
      ...command("checkpoint-validation:resume"),
      type: "queue.resume",
    });
    const resumed = (yield* projections.getThreadRecords(threadId, ["runs"])).runs;
    const resumedValidation = resumed.find((candidate) => candidate.id === run!.id);
    assert.equal(resumedValidation?.status, scenario === "held queue" ? "queued" : "starting");
    assert.notEqual(resumedValidation?.queueHeld, true);
  }).pipe(Effect.provide(scenario === "runtime ceiling" ? ceilingTestLayer : annotationTestLayer)),
);

it.effect(
  "holds automatic settlement for a ledger-only Action and preserves explicit settlement",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const actions = yield* ActionRunStore.ActionRunStore;
      const threadId = ThreadId.make("action-settlement:ledger");
      const projectId = ProjectId.make("action-settlement:project");
      yield* orchestrator.dispatch(create(threadId, projectId));
      const snapshotAt = (yield* projections.getThread(threadId)).updatedAt;
      const state: ActionResumeState = {
        runId: "action-settlement:run",
        threadId,
        projectId,
        actionId: "qa",
        actionName: "QA",
        terminalId: "action-settlement:terminal",
        outcome: "succeeded",
        delivery: "pending",
        startedAt: DateTime.formatIso(snapshotAt),
        finishedAt: DateTime.formatIso(snapshotAt),
        exitCode: 0,
        exitSignal: null,
      };
      // The ledger commits before shell publication, so the sweep's timestamp is still current.
      yield* actions.save(state);
      assert.isNull((yield* projections.getThread(threadId)).actionResume ?? null);
      assert.equal(
        (yield* Effect.exit(
          orchestrator.dispatch({
            type: "thread.auto-settle",
            commandId: CommandId.make("action-settlement:auto-held"),
            threadId,
            snapshotAt,
          }),
        ))._tag,
        "Failure",
      );
      assert.isNull((yield* projections.getThread(threadId)).settledOverride);
      yield* actions.save({ ...state, delivery: "disposed", revision: 1 });
      yield* orchestrator.dispatch({
        type: "thread.auto-settle",
        commandId: CommandId.make("action-settlement:auto-released"),
        threadId,
        snapshotAt,
      });
      assert.equal((yield* projections.getThread(threadId)).settledOverride, "settled");

      for (const delivery of ["pending", "delivered"] as const) {
        const manualId = ThreadId.make(`action-settlement:manual:${delivery}`);
        yield* orchestrator.dispatch(create(manualId, projectId));
        yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(`action-settlement:publish:${delivery}`),
          threadId: manualId,
          actionResume: {
            ...state,
            runId: `action-settlement:manual-run:${delivery}`,
            threadId: manualId,
            delivery,
          },
        });
        yield* orchestrator.dispatch({
          type: "thread.settle",
          commandId: CommandId.make(`action-settlement:manual-settle:${delivery}`),
          threadId: manualId,
        });
        assert.equal((yield* projections.getThread(manualId)).settledOverride, "settled");
      }
    }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "reads retired attention history without restoring question state or blocking settlement",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sink = yield* EventSink.EventSinkV2;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("retired-metadata:thread");
      yield* orchestrator.dispatch(create(threadId, ProjectId.make("retired-metadata:project")));
      const thread = yield* projections.getThread(threadId);
      const retired = { kind: "question", raisedAt: DateTime.formatIso(thread.updatedAt) };
      for (const type of ["thread.attention-set", "thread.attention-cleared"] as const) {
        const event = yield* decodeEventJson({
          id: EventId.make(`retired-metadata:${type}`),
          type,
          threadId,
          occurredAt: DateTime.formatIso(thread.updatedAt),
          payload: {
            ...(yield* encodeThreadJson(thread)),
            attention: type === "thread.attention-set" ? retired : null,
          },
        });
        assert.isFalse("attention" in event.payload);
        yield* sink.write({ events: [event] });
        assert.isFalse("attention" in (yield* projections.getThread(threadId)));
      }
      // A saved projection can predate retirement without an event replay or migration.
      yield* sql`UPDATE orchestration_v2_projection_threads
      SET payload_json = json_set(payload_json, '$.attention', json(${JSON.stringify(retired)}))
      WHERE thread_id = ${threadId}`;
      assert.isFalse("attention" in (yield* projections.getThread(threadId)));
      assert.isFalse("attention" in (yield* projections.getThreadShell(threadId))!);
      assert.equal((yield* projections.getSettlementCandidates(threadId)).length, 1);
      yield* orchestrator.dispatch({
        type: "thread.snooze",
        commandId: CommandId.make("retired-metadata:snooze"),
        threadId,
        snoozedUntil: "2099-01-01T00:00:00.000Z",
      });
      yield* orchestrator.dispatch({
        type: "thread.auto-settle",
        commandId: CommandId.make("retired-metadata:settle"),
        threadId,
        snapshotAt: yield* DateTime.now,
      });
      assert.equal((yield* projections.getThread(threadId)).settledOverride, "settled");
      for (const type of ["thread.attention.set", "thread.attention.clear"]) {
        assert.throws(() =>
          decodeCommand({
            type,
            commandId: "retired-metadata:rejected",
            threadId,
            attention: retired,
          }),
        );
      }
    }).pipe(Effect.provide(testLayer)),
);

it.effect("preserves definite pre-commit projection failures across intake admission", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const failure = yield* Effect.flip(
      orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("intake:missing-thread"),
        threadId: ThreadId.make("missing:intake-thread"),
        messageId: MessageId.make("missing:intake-message"),
        text: "Cannot dispatch",
        attachments: [],
        createdBy: "user",
        creationSource: "web",
        dispatchMode: { type: "queue_after_active" },
      }),
    );
    assert.equal(failure._tag, "OrchestratorProjectionError");
  }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "keeps failed cleanup visible through Retry and Keep Worktree, then removes its shell",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sink = yield* EventSink.EventSinkV2;
      for (const archived of [false, true]) {
        const threadId = ThreadId.make(`cleanup:visibility:${archived}`);
        yield* orchestrator.dispatch(
          create(threadId, ProjectId.make("cleanup:visibility-project")),
        );
        if (archived) {
          yield* orchestrator.dispatch({
            type: "thread.archive",
            commandId: CommandId.make(`cleanup:archive:${threadId}`),
            threadId,
          });
          const archive = yield* projections.getShellSnapshot({ location: "archive" });
          assert.include(
            archive.archivedThreads.map(({ id }) => id),
            threadId,
          );
        }
        const now = yield* DateTime.now;
        const deleting = {
          status: "deleting" as const,
          repositoryRoot: "/example/repository",
          worktreePath: "/example/worktree",
          startedAt: DateTime.formatIso(now),
        };
        const [deleted] = yield* sink.write({
          events: [
            {
              id: EventId.make(`cleanup:visibility:deleted:${archived}`),
              type: "thread.deleted",
              threadId,
              occurredAt: now,
              payload: {
                ...(yield* projections.getThread(threadId)),
                deletedAt: now,
                archivedAt: archived ? now : null,
                worktreeCleanup: deleting,
              },
            },
          ],
        });
        assert.isDefined(deleted);
        let shell = yield* projections.getThreadShell(threadId);
        assert.equal(shell?.worktreeCleanup?.status, "deleting");
        assert.equal(
          shellStreamItemFromThreadShell({ stored: deleted, shell }).kind,
          "thread.updated",
        );
        if (archived) {
          assert.deepStrictEqual(shell?.archivedAt, now);
          const archive = yield* projections.getShellSnapshot({ location: "archive" });
          assert.notInclude(
            archive.archivedThreads.map(({ id }) => id),
            threadId,
          );
        }
        const markFailed = (commandId: string) =>
          Effect.gen(function* () {
            const cleanup = (yield* projections.getThread(threadId)).worktreeCleanup;
            assert.ok(cleanup?.status === "deleting");
            yield* orchestrator.dispatch({
              type: "thread.worktree-cleanup.update",
              commandId: CommandId.make(commandId),
              threadId,
              expectedCleanup: cleanup,
              cleanup: {
                ...cleanup,
                status: "failed",
                failedAt: DateTime.formatIso(now),
                error: "Worktree is busy",
              },
            });
          });
        yield* markFailed(`cleanup:fail:${archived}`);
        shell = yield* projections.getThreadShell(threadId);
        assert.equal(shell?.worktreeCleanup?.status, "failed");
        const snapshot = yield* projections.getShellSnapshot({ location: "active" });
        assert.include(
          snapshot.threads.map(({ id }) => id),
          threadId,
        );
        const archive = yield* projections.getShellSnapshot({ location: "archive" });
        assert.notInclude(
          archive.archivedThreads.map(({ id }) => id),
          threadId,
        );
        yield* orchestrator.dispatch({
          type: "thread.worktree-cleanup.retry",
          commandId: CommandId.make(`cleanup:retry:${archived}`),
          threadId,
        });
        assert.equal(
          (yield* projections.getThreadShell(threadId))?.worktreeCleanup?.status,
          "deleting",
        );
        yield* markFailed(`cleanup:fail-again:${archived}`);
        const abandoned = yield* orchestrator.dispatch({
          type: "thread.worktree-cleanup.abandon",
          commandId: CommandId.make(`cleanup:keep:${archived}`),
          threadId,
        });
        shell = yield* projections.getThreadShell(threadId);
        assert.isNull(shell);
        const cleared = yield* projections.getShellSnapshot();
        assert.notInclude(
          [...cleared.threads, ...cleared.archivedThreads].map(({ id }) => id),
          threadId,
        );
        const stored = abandoned.storedEvents[0];
        assert.isDefined(stored);
        assert.equal(shellStreamItemFromThreadShell({ stored, shell }).kind, "thread.removed");
        assert.deepStrictEqual(
          (yield* projections.getThread(threadId)).archivedAt,
          archived ? now : null,
        );
      }
    }).pipe(Effect.provide(testLayer)),
);

it.effect("ignores cleanup planted in generic metadata when deleting with the worktree kept", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("cleanup:planted");
    yield* orchestrator.dispatch({
      ...create(threadId, ProjectId.make("cleanup:project")),
      worktreePath: "/example/shared-worktree",
    });
    const command = {
      type: "thread.metadata.update" as const,
      commandId: CommandId.make("cleanup:plant"),
      threadId,
      title: "Keep this worktree",
      worktreeCleanup: {
        status: "queued" as const,
        repositoryRoot: "/example/repository",
        worktreePath: "/example/shared-worktree",
        queuedAt: "2026-01-01T00:00:00.000Z",
        blockedByThreadId: ThreadId.make("cleanup:owner"),
      },
    };
    assert.notProperty(decodeCommand(command), "worktreeCleanup");
    // Internal callers also cannot bypass the specialized cleanup policy.
    yield* orchestrator.dispatch(command);
    assert.isNull((yield* projections.getThread(threadId)).worktreeCleanup ?? null);
    yield* orchestrator.dispatch({
      type: "thread.delete",
      commandId: CommandId.make("cleanup:keep"),
      threadId,
      deleteWorktree: false,
    });
    assert.isNull((yield* projections.getThread(threadId)).worktreeCleanup ?? null);
    assert.deepStrictEqual(yield* projections.getWorktreeCleanupThreads, []);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("atomically replaces the global persistent owner and rejects destructive commands", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const first = ThreadId.make("persistent:first");
    const second = ThreadId.make("persistent:second");
    yield* orchestrator.dispatch(create(first, ProjectId.make("project:first")));
    yield* orchestrator.dispatch(create(second, ProjectId.make("project:second")));
    yield* orchestrator.dispatch({
      type: "thread.persistence.set",
      commandId: CommandId.make("protect:first"),
      threadId: first,
      persistent: true,
    });
    const before = yield* sql`SELECT * FROM orchestration_v2_effect_outbox ORDER BY effect_id`;
    for (const type of ["thread.archive", "thread.delete"] as const) {
      assert.equal(
        (yield* Effect.exit(
          orchestrator.dispatch({ type, commandId: CommandId.make(type), threadId: first }),
        ))._tag,
        "Failure",
      );
    }
    assert.deepStrictEqual(
      yield* sql`SELECT * FROM orchestration_v2_effect_outbox ORDER BY effect_id`,
      before,
    );
    const replacement = yield* orchestrator.dispatch({
      type: "thread.persistence.set",
      commandId: CommandId.make("protect:second"),
      threadId: second,
      persistent: true,
    });
    assert.deepStrictEqual(
      replacement.storedEvents.map(({ event }) => event.threadId),
      [first, second],
    );
    assert.isFalse((yield* projections.getThread(first)).persistent);
    assert.isTrue((yield* projections.getThread(second)).persistent);
    assert.deepStrictEqual(
      (yield* projections.getPersistentThreads).map(({ id }) => id),
      [second],
    );
    yield* Effect.all(
      [
        orchestrator.dispatch({
          type: "thread.persistence.set",
          commandId: CommandId.make("protect:first:again"),
          threadId: first,
          persistent: true,
        }),
        orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("rename:second"),
          threadId: second,
          title: "Keep concurrent title",
        }),
      ],
      { concurrency: "unbounded" },
    );
    assert.equal((yield* projections.getPersistentThreads).length, 1);
    assert.equal((yield* projections.getThread(second)).title, "Keep concurrent title");
  }).pipe(Effect.provide(testLayer)),
);

it.effect("retains note anchors and resolution through edits and settlement", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sink = yield* EventSink.EventSinkV2;
    const threadId = ThreadId.make("notes:thread");
    yield* orchestrator.dispatch(create(threadId, ProjectId.make("notes:project")));
    const firstAt = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
    const addMessage = (id: string, at: DateTime.Utc) =>
      sink.write({
        events: [
          {
            id: EventId.make(`event:${id}`),
            type: "message.updated",
            threadId,
            occurredAt: at,
            payload: {
              id: MessageId.make(id),
              threadId,
              runId: null,
              nodeId: null,
              role: "user",
              text: "A user message",
              attachments: [],
              streaming: false,
              createdAt: at,
              updatedAt: at,
              createdBy: "user",
              creationSource: "web",
            },
          },
        ],
      });
    yield* addMessage("note:first", firstAt);
    yield* orchestrator.dispatch({
      type: "thread.annotation.upsert",
      commandId: CommandId.make("note:create"),
      threadId,
      body: "Saved note",
    });
    yield* addMessage("note:second", DateTime.add(firstAt, { seconds: 1 }));
    assert.equal(
      (yield* projections.getThread(threadId)).annotation?.anchorMessageId,
      "note:first",
    );
    yield* orchestrator.dispatch({
      type: "thread.annotation.resolve",
      commandId: CommandId.make("note:resolve"),
      threadId,
    });
    const resolved = (yield* projections.getThread(threadId)).annotation;
    assert.equal(resolved?.anchorMessageId, "note:second");
    assert.isNotNull(resolved?.resolvedAt);
    yield* orchestrator.dispatch({
      type: "thread.annotation.upsert",
      commandId: CommandId.make("note:edit"),
      threadId,
      body: "Edited resolved note",
    });
    assert.equal(
      (yield* projections.getThread(threadId)).annotation?.resolvedAt,
      resolved?.resolvedAt,
    );
    yield* addMessage("note:third", DateTime.add(firstAt, { seconds: 2 }));
    yield* orchestrator.dispatch({
      type: "thread.annotation.upsert",
      commandId: CommandId.make("note:anchored-edit"),
      threadId,
      body: "Resolved edit stays at its anchor",
    });
    const old = (yield* projections.getThread(threadId)).annotation!;
    assert.equal(old.anchorMessageId, "note:second");
    assert.isDefined(old.id);
    yield* TestClock.adjust("1 second");
    yield* orchestrator.dispatch(
      decodeCommand({
        type: "thread.annotation.upsert",
        commandId: "note:new",
        threadId,
        body: "New note",
        createNew: true,
      }),
    );
    const fresh = (yield* projections.getThread(threadId)).annotation!;
    assert.isNull(fresh.resolvedAt);
    assert.equal(fresh.anchorMessageId, "note:third");
    assert.notEqual(fresh.id, old.id);
    assert.notEqual(fresh.createdAt, old.createdAt);
    assert.equal(fresh.createdAt, fresh.updatedAt);
    assert.deepEqual(fresh.otherAnnotations, [old]);
    assert.equal(
      (yield* Effect.exit(
        orchestrator.dispatch(
          decodeCommand({
            type: "thread.annotation.reopen",
            commandId: "note:reopen-old",
            threadId,
            annotationId: old.id,
          }),
        ),
      ))._tag,
      "Failure",
    );
    assert.deepEqual((yield* projections.getThread(threadId)).annotation, fresh);
    assert.equal(
      (yield* Effect.exit(
        orchestrator.dispatch(
          decodeCommand({
            type: "thread.annotation.upsert",
            commandId: "note:stale-new",
            threadId,
            body: "Must not replace the active note",
            createNew: true,
          }),
        ),
      ))._tag,
      "Failure",
    );
    assert.deepEqual((yield* projections.getThread(threadId)).annotation, fresh);
    yield* orchestrator.dispatch({
      type: "thread.annotation.resolve",
      commandId: CommandId.make("note:resolve-fresh"),
      threadId,
      annotationId: fresh.id,
    });
    yield* orchestrator.dispatch({
      type: "thread.annotation.reopen",
      commandId: CommandId.make("note:reopen-old-after-resolve"),
      threadId,
      annotationId: old.id,
    });
    let state = (yield* projections.getThread(threadId)).annotation!;
    assert.equal(state.id, old.id);
    assert.isNull(state.resolvedAt);
    assert.isNotNull(state.otherAnnotations![0]!.resolvedAt);
    assert.equal(state.anchorMessageId, "note:second");
    yield* addMessage("note:fourth", DateTime.add(firstAt, { seconds: 3 }));
    yield* orchestrator.dispatch(
      decodeCommand({
        type: "thread.annotation.resolve",
        commandId: "note:resolve-old",
        threadId,
        annotationId: old.id,
      }),
    );
    state = (yield* projections.getThread(threadId)).annotation!;
    assert.equal(state.anchorMessageId, "note:fourth");
    assert.isNotNull(state.resolvedAt);
    assert.equal(state.otherAnnotations![0]!.anchorMessageId, "note:third");
    const resolvedOld = state;
    yield* addMessage("note:fifth", DateTime.add(firstAt, { seconds: 4 }));
    yield* orchestrator.dispatch(
      decodeCommand({
        type: "thread.annotation.upsert",
        commandId: "note:edit-old",
        threadId,
        annotationId: old.id,
        body: "Edited old note",
      }),
    );
    state = (yield* projections.getThread(threadId)).annotation!;
    assert.equal(state.anchorMessageId, "note:fourth");
    assert.equal(state.resolvedAt, resolvedOld.resolvedAt);
    assert.equal(state.createdAt, old.createdAt);
    assert.equal(state.body, "Edited old note");
    assert.equal(state.otherAnnotations![0]!.body, fresh.body);
    // Starting another note preserves both resolved entries.
    yield* orchestrator.dispatch(
      decodeCommand({
        type: "thread.annotation.upsert",
        commandId: "note:third-note",
        threadId,
        body: "Third note",
        createNew: true,
      }),
    );
    const expected = (yield* projections.getThread(threadId)).annotation!;
    const { otherAnnotations: _others, ...oldEntry } = state;
    assert.deepEqual(expected.otherAnnotations, [oldEntry, state.otherAnnotations![0]!]);
    assert.equal(
      (yield* Effect.exit(
        orchestrator.dispatch(
          decodeCommand({
            type: "thread.annotation.resolve",
            commandId: "note:unknown",
            threadId,
            annotationId: "missing-note",
          }),
        ),
      ))._tag,
      "Failure",
    );
    assert.deepEqual((yield* projections.getThread(threadId)).annotation, expected);
    assert.deepEqual((yield* projections.getThreadShell(threadId))?.annotation, expected);
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    assert.isTrue((yield* (yield* ProjectionReplay.ProjectionReplay).rebuild).valid);
    assert.equal((yield* maintenance.pruneEventStore()).deletedEventCount, 0);
    yield* TestClock.adjust("1 day");
    assert.isAbove((yield* maintenance.pruneEventStore()).deletedEventCount, 0);
    assert.deepEqual((yield* projections.getThread(threadId)).annotation, expected);
    assert.deepEqual((yield* projections.getThreadShell(threadId))?.annotation, expected);
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ payload_json: string }>`SELECT payload_json
      FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}`;
    assert.deepEqual((yield* decodeStoredThread(rows[0]!.payload_json)).annotation, expected);
    const reloaded = yield* Effect.gen(function* () {
      const freshProjections = yield* ProjectionStore.ProjectionStoreV2;
      return yield* freshProjections.getThread(threadId);
    }).pipe(
      Effect.provide(ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest))),
      Effect.provideService(SqlClient.SqlClient, sql),
    );
    assert.deepEqual(reloaded.annotation, expected);
  }).pipe(Effect.provide(annotationTestLayer)),
);

it.effect("keeps legacy singleton IDs stable through targeted edits and replay", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sink = yield* EventSink.EventSinkV2;
    const threadId = ThreadId.make("notes:legacy");
    yield* orchestrator.dispatch(create(threadId, ProjectId.make("notes:project")));
    const thread = yield* projections.getThread(threadId);
    const now = yield* DateTime.now;
    const timestamp = DateTime.formatIso(now);
    const legacy = {
      body: "Legacy note",
      anchorMessageId: MessageId.make("legacy:anchor"),
      createdAt: timestamp,
      updatedAt: timestamp,
      resolvedAt: timestamp,
    };
    const event = yield* decodeEventJson({
      id: "legacy:event",
      type: "thread.metadata-updated",
      threadId,
      occurredAt: timestamp,
      payload: { ...(yield* encodeThreadJson(thread)), annotation: legacy },
    });
    yield* sink.write({ events: [event] });
    const id = threadAnnotationId(legacy);
    assert.equal(threadAnnotationId((yield* projections.getThread(threadId)).annotation!), id);
    yield* orchestrator.dispatch({
      type: "thread.annotation.upsert",
      commandId: CommandId.make("legacy:edit"),
      threadId,
      annotationId: id,
      body: "Edited legacy note",
    });
    const saved = (yield* projections.getThread(threadId)).annotation!;
    assert.equal(saved.id, id);
    assert.equal(saved.anchorMessageId, legacy.anchorMessageId);
    yield* orchestrator.dispatch({
      type: "thread.annotation.reopen",
      commandId: CommandId.make("legacy:reopen"),
      threadId,
      annotationId: id,
    });
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    assert.isTrue((yield* (yield* ProjectionReplay.ProjectionReplay).rebuild).valid);
    assert.equal((yield* maintenance.pruneEventStore()).deletedEventCount, 0);
    yield* TestClock.adjust("1 day");
    assert.isAbove((yield* maintenance.pruneEventStore()).deletedEventCount, 0);
    const entries = threadAnnotationEntries((yield* projections.getThread(threadId)).annotation!);
    assert.equal(entries.length, 1);
    assert.equal(entries[0]!.id, id);
    assert.equal(entries[0]!.body, "Edited legacy note");
    assert.equal(entries[0]!.anchorMessageId, legacy.anchorMessageId);
    assert.isNull(entries[0]!.resolvedAt);
  }).pipe(Effect.provide(annotationTestLayer)),
);

it.effect("starts child notes independently of historical copied and resolved parent notes", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sink = yield* EventSink.EventSinkV2;
    const projectId = ProjectId.make("notes:project");
    const parentId = ThreadId.make("notes:parent");
    yield* orchestrator.dispatch(create(parentId, projectId));
    for (const kind of ["ordinary", "subagent"] as const) {
      const threadId = ThreadId.make(`notes:${kind}`);
      yield* orchestrator.dispatch(create(threadId, projectId));
      const thread = yield* projections.getThread(threadId);
      const now = yield* DateTime.now;
      const copiedAt = DateTime.formatIso(DateTime.add(now, { hours: -1 }));
      yield* sink.write({
        events: [
          {
            id: EventId.make(`event:${kind}:copied-note`),
            type: "thread.metadata-updated",
            threadId,
            occurredAt: now,
            payload: {
              ...thread,
              ...(kind === "ordinary"
                ? { creatorThreadId: parentId, creatorGrouping: "grouped" as const }
                : {
                    lineage: {
                      rootThreadId: parentId,
                      parentThreadId: parentId,
                      relationshipToParent: "subagent" as const,
                    },
                  }),
              annotation: {
                body: "Copied parent note",
                anchorMessageId: MessageId.make("notes:parent-message"),
                createdAt: copiedAt,
                updatedAt: copiedAt,
                resolvedAt: copiedAt,
                otherAnnotations: [
                  {
                    id: "copied:other-note",
                    body: "Copied active parent note",
                    anchorMessageId: MessageId.make("notes:parent-message"),
                    createdAt: copiedAt,
                    updatedAt: copiedAt,
                    resolvedAt: null,
                  },
                ],
              },
            },
          },
          {
            id: EventId.make(`event:${kind}:own-message`),
            type: "message.updated",
            threadId,
            occurredAt: now,
            payload: {
              id: MessageId.make(`notes:${kind}:message`),
              threadId,
              runId: null,
              nodeId: null,
              role: "user",
              text: "Own child message",
              attachments: [],
              streaming: false,
              createdAt: now,
              updatedAt: now,
              createdBy: "user",
              creationSource: "web",
            },
          },
        ],
      });
      for (const type of ["thread.annotation.resolve", "thread.annotation.reopen"] as const) {
        assert.equal(
          (yield* Effect.exit(
            orchestrator.dispatch({ type, threadId, commandId: CommandId.make(`${kind}:${type}`) }),
          ))._tag,
          "Failure",
        );
      }
      yield* orchestrator.dispatch({
        type: "thread.annotation.upsert",
        commandId: CommandId.make(`notes:${kind}:create`),
        threadId,
        body: "Own child note",
        createNew: true,
      });
      const independent = (yield* projections.getThread(threadId)).annotation;
      assert.equal(independent?.body, "Own child note");
      assert.equal(independent?.anchorMessageId, `notes:${kind}:message`);
      assert.equal(independent?.createdAt, DateTime.formatIso(now));
      assert.isNull(independent?.resolvedAt);
      assert.isUndefined(independent?.otherAnnotations);
      yield* orchestrator.dispatch({
        type: "thread.annotation.resolve",
        commandId: CommandId.make(`notes:${kind}:resolve`),
        threadId,
      });
      const resolved = (yield* projections.getThread(threadId)).annotation;
      yield* orchestrator.dispatch({
        type: "thread.annotation.upsert",
        commandId: CommandId.make(`notes:${kind}:edit`),
        threadId,
        body: "Edited child note",
      });
      const edited = (yield* projections.getThread(threadId)).annotation;
      assert.equal(edited?.createdAt, independent?.createdAt);
      assert.isNotNull(resolved?.resolvedAt);
      assert.equal(edited?.resolvedAt, resolved?.resolvedAt);
    }
  }).pipe(Effect.provide(testLayer)),
);

it.effect("rejects new message intake while update admission is closed", () => {
  const closed = Layer.mock(UpdateDrainAdmission.UpdateDrainAdmission)({
    admit: () =>
      Effect.fail(
        new UpdateDrainAdmissionError({
          message: "Update pending.",
          reason: "update_draining",
          requestId: UpdateDrainRequestId.make("update:request"),
          targetVersion: UpdateDrainTargetVersion.make("example-version"),
        }),
      ),
  });
  const layer = Layer.mergeAll(
    database,
    ProjectionStore.layer.pipe(Layer.provide([database, NodeCrypto.layerDigest])),
    ProviderReplayHarness.layerWithRegistry(
      { name: "closed-update-metadata" },
      ProviderAdapterRegistry.layerFromAdapters([adapter]),
      { databaseLayer: database, runEffectWorker: false, admissionLayer: closed },
    ),
  );
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const threadId = ThreadId.make("closed-update:thread");
    yield* orchestrator.dispatch(create(threadId, ProjectId.make("closed-update:project")));
    assert.equal(
      (yield* Effect.exit(
        orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("closed-update:send"),
          threadId,
          messageId: MessageId.make("closed-update:message"),
          text: "New work",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
          dispatchMode: { type: "queue_after_active" },
        }),
      ))._tag,
      "Failure",
    );
    assert.equal(
      (yield* projections.getThreadRecords(threadId, ["messages", "runs"])).messages.length,
      0,
    );
    assert.deepStrictEqual(
      yield* sql`SELECT * FROM orchestration_command_receipts WHERE command_id = 'closed-update:send'`,
      [],
    );
    yield* sql`INSERT INTO orchestration_command_receipts
      (command_id, aggregate_kind, aggregate_id, command_type, accepted_at, result_sequence, status, error)
      VALUES ('closed-update:already-accepted','thread',${threadId},'message.dispatch','2026-01-01T00:00:00.000Z',0,'accepted',NULL)`;
    const replay = yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("closed-update:already-accepted"),
      threadId,
      messageId: MessageId.make("closed-update:existing-message"),
      text: "Accepted work replay",
      attachments: [],
      createdBy: "user",
      creationSource: "web",
      dispatchMode: { type: "queue_after_active" },
    });
    assert.equal(replay.sequence, 0);
  }).pipe(Effect.provide(layer));
});

it.effect("allows admitted work to update metadata while a turn waits for intake", () =>
  Effect.gen(function* () {
    const mutex = yield* Semaphore.make(1);
    const setupEntered = yield* Deferred.make<void>();
    const turnWaiting = yield* Deferred.make<void>();
    const admission = Layer.mock(UpdateDrainAdmission.UpdateDrainAdmission)({
      admit: () =>
        Deferred.succeed(turnWaiting, undefined).pipe(
          Effect.andThen(
            mutex.withPermits(1)(
              Effect.fail(
                new UpdateDrainAdmissionError({
                  reason: "update_draining",
                  requestId: UpdateDrainRequestId.make("update:lock-order"),
                  targetVersion: UpdateDrainTargetVersion.make("example-version"),
                  message: "Update pending.",
                }),
              ),
            ),
          ),
        ),
    });
    const layer = Layer.mergeAll(
      database,
      ProjectionStore.layer.pipe(Layer.provide([database, NodeCrypto.layerDigest])),
      ProviderReplayHarness.layerWithRegistry(
        { name: "admission-lock-order" },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        { databaseLayer: database, runEffectWorker: false, admissionLayer: admission },
      ),
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("admission:lock-order");
      yield* orchestrator.dispatch(create(threadId, ProjectId.make("admission:project")));
      const setup = yield* Effect.forkChild(
        mutex.withPermits(1)(
          Effect.gen(function* () {
            yield* Deferred.succeed(setupEntered, undefined);
            yield* Deferred.await(turnWaiting);
            yield* orchestrator.dispatch({
              type: "thread.metadata.update",
              commandId: CommandId.make("admission:setup-metadata"),
              threadId,
              title: "Setup can finish",
            });
          }),
        ),
      );
      yield* Deferred.await(setupEntered);
      const turn = yield* Effect.forkChild(
        Effect.exit(
          orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("admission:queued-turn"),
            threadId,
            messageId: MessageId.make("admission:queued-message"),
            text: "Wait for setup",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
            dispatchMode: { type: "queue_after_active" },
          }),
        ),
      );
      yield* Fiber.join(setup);
      assert.equal((yield* projections.getThread(threadId)).title, "Setup can finish");
      assert.equal((yield* Fiber.join(turn))._tag, "Failure");
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("reads and replays older thread records with retired dashboard items", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const threadId = ThreadId.make("legacy-dashboard:thread");
    const commandId = CommandId.make("legacy-dashboard:metadata");
    const title = "Existing thread with a legacy card";

    yield* orchestrator.dispatch(create(threadId, ProjectId.make("legacy-dashboard:project")));
    yield* orchestrator.dispatch({ type: "thread.metadata.update", commandId, threadId, title });

    const timestamp = DateTime.formatIso(yield* DateTime.now);
    const items = JSON.stringify([
      {
        id: "old-question",
        title: "Review the result",
        body: "Is the report ready?",
        kind: "question",
        status: "open",
        priority: "normal",
        effort: "quick",
        requiresComputer: false,
        createdAt: timestamp,
        updatedAt: timestamp,
      },
    ]);

    yield* sql`UPDATE orchestration_events
      SET payload_json = json_set(payload_json, '$.dashboardItems', json(${items}))
      WHERE command_id = ${commandId} AND event_type = 'thread.metadata-updated'`;
    yield* sql`UPDATE orchestration_v2_projection_threads
      SET payload_json = json_set(payload_json, '$.dashboardItems', json(${items}))
      WHERE thread_id = ${threadId}`;

    const replay = yield* ProjectionReplay.ProjectionReplay;
    assert.deepEqual(
      (yield* projections.getSettlementCandidates(threadId)).map((thread) => thread.id),
      [threadId],
    );
    const shell = yield* projections.getThreadShell(threadId);
    assert.equal(shell?.title, title);
    assert.isFalse("dashboardItems" in shell!);

    assert.isTrue((yield* replay.rebuild).valid);
    const thread = yield* projections.getThread(threadId);
    assert.equal(thread.title, title);
    assert.isFalse("dashboardItems" in thread);

    const rows = yield* sql<{ readonly items: string }>`
      SELECT json_extract(payload_json, '$.dashboardItems') AS items
      FROM orchestration_events
      WHERE command_id = ${commandId} AND event_type = 'thread.metadata-updated'`;
    assert.equal(rows[0]?.items, items);
  }).pipe(Effect.provide(annotationTestLayer)),
);
