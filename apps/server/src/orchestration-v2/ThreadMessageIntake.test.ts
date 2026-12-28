import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  GuestMessageId,
  GuestShareId,
  MessageId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  EnvironmentId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ChatAttachmentId } from "@t3tools/contracts/chatAttachment";
import type {
  OrchestrationV2Command,
  OrchestrationV2ServerCommand,
  OrchestrationV2StoredEvent,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import {
  createAttachmentId,
  createPendingAttachmentId,
  resolveAttachmentPath,
} from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as EventSink from "./EventSink.ts";
import {
  OrchestratorDispatchError,
  OrchestratorCommandPreviouslyRejectedError,
  OrchestratorThreadArchivingError,
} from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ThreadMessageIntake from "./ThreadMessageIntake.ts";
import {
  makeMessage,
  makeRun,
  makeThread,
  messageUpdatedEvent,
  runEvent,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { ComposerContextId } from "@t3tools/contracts/composerContext";
import {
  UpdateDrainAdmissionError,
  UpdateDrainError,
  UpdateDrainRequestId,
  UpdateDrainTargetVersion,
} from "@t3tools/contracts/updateDrain";
import type { UserInputAttachments } from "@t3tools/contracts/providerPolicy";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { ThreadReadAuthorization } from "./ThreadReadAuthorization.ts";

const dispatchCommand = (command: OrchestrationV2Command, sender = { managesProviders: true }) =>
  ThreadMessageIntake.dispatchCommand(command, sender);

const layerIntakeTest = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-question-intake-",
}).pipe(
  Layer.provideMerge(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
  Layer.provideMerge(ServerSettings.layerTest()),
);

function makeIntakeRuntime(captured: Array<OrchestrationV2ServerCommand>) {
  const baseRuntime = ProviderReplayHarness.layerWithRegistry(
    { name: "thread-message-intake" },
    ProviderAdapterRegistry.layerFromAdapters([]),
    { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
  );
  const decoratedThreads = Layer.effect(
    ThreadManagementService.ThreadManagementService,
    Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      return ThreadManagementService.ThreadManagementService.of({
        ...threads,
        dispatch: (command) => {
          captured.push(command);
          return Effect.fail(
            new OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause: "Stop after intake",
            }),
          );
        },
      });
    }),
  ).pipe(Layer.provide(baseRuntime));
  return Layer.merge(baseRuntime, decoratedThreads);
}

const layerFailingDispatchHandler =
  (captured: OrchestrationV2ServerCommand[]) => (command: OrchestrationV2ServerCommand) => {
    captured.push(command);
    return Effect.fail(
      new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "Stop after intake",
      }),
    );
  };

const noPendingRuntimeRequests: ThreadManagementService.ThreadManagementServiceShape["getThreadRecords"] =
  () =>
    Effect.succeed({ runtimeRequests: [] } as unknown as Effect.Success<
      ReturnType<ThreadManagementService.ThreadManagementServiceShape["getThreadRecords"]>
    >);

const layerFailingDispatch = (captured: OrchestrationV2ServerCommand[]) =>
  Layer.mock(ThreadManagementService.ThreadManagementService)({
    dispatch: layerFailingDispatchHandler(captured),
    getThreadRecords: noPendingRuntimeRequests,
  });

it.effect("claims question uploads and passes readable paths through the V2 request command", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread-answer");
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    const id = ChatAttachmentId.make(createPendingAttachmentId()!);
    yield* fs.writeFile(paths.join(config.attachmentsDir, `${id}.png`), new Uint8Array([1, 2, 3]));
    const captured: Array<OrchestrationV2ServerCommand> = [];
    const authorized: Array<[ThreadId, MessageId]> = [];
    const reference = {
      version: 1 as const,
      contextId: ComposerContextId.make("answer-reference"),
      kind: "thread" as const,
      label: "Reference",
      title: "Reference",
      environmentId: EnvironmentId.make("source-environment"),
      threadId: ThreadId.make("source-reference"),
    };
    const stale = {
      ...reference,
      contextId: ComposerContextId.make("stale-reference"),
      threadId: ThreadId.make("stale-thread"),
    };
    yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      yield* sink.write({
        events: [threadCreatedEvent("intake:answer:thread", makeThread(threadId, now), now)],
      });
      yield* dispatchCommand({
        type: "runtime-request.respond",
        commandId: CommandId.make("answer-1"),
        threadId,
        requestId: RuntimeRequestId.make("request-1"),
        answers: {
          q: ["Selected option"],
          details: "See [Reference](t3-context://v1/thread/answer-reference)",
        },
        contextsByQuestionId: {
          q: { version: 1, records: [stale] },
          details: { version: 1, records: [reference, stale] },
        },
        attachmentsByQuestionId: {
          q: [{ type: "image", id, name: "screen.png", mimeType: "image/png", sizeBytes: 3 }],
        },
      }).pipe(Effect.result);
    }).pipe(
      Effect.provide(makeIntakeRuntime(captured)),
      Effect.provideService(ThreadReadAuthorization, {
        authorize: (threadId, messageId) =>
          Effect.sync(() => {
            authorized.push([threadId, messageId]);
          }),
      }),
    );
    expect(authorized).toEqual([[threadId, MessageId.make("answer-context:answer-1")]]);

    expect(captured).toHaveLength(1);
    const command = captured[0]!;
    expect(command.type).toBe("runtime-request.respond");
    if (command.type !== "runtime-request.respond") return;
    expect(command.contextsByQuestionId).toEqual({ details: { version: 1, records: [reference] } });
    expect(command.answers?.details).toBe(
      "See [Reference](t3-context://v1/thread/answer-reference)",
    );
    expect(command.answers?.details).not.toContain("<t3_context");
    expect(command.answers?.details).not.toContain("stale-thread");
    const attachment = command.attachmentsByQuestionId?.q?.[0];
    expect(attachment).toBeDefined();
    const path = resolveAttachmentPath({
      attachmentsDir: config.attachmentsDir,
      attachment: attachment!,
    });
    expect(path).not.toBeNull();
    expect(Buffer.from(yield* fs.readFile(path!))).toEqual(Buffer.from([1, 2, 3]));
    expect(command.answers?.q).toEqual([
      "Selected option",
      `Attached image "screen.png": ${JSON.stringify(path)}`,
    ]);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("retains claimed copies when dispatch failure may have been accepted", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread-ambiguous");
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    const pendingId = ChatAttachmentId.make(createPendingAttachmentId()!);
    yield* fs.writeFile(
      paths.join(config.attachmentsDir, `${pendingId}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const captured: Array<OrchestrationV2ServerCommand> = [];
    const result = yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      yield* sink.write({
        events: [threadCreatedEvent("intake:ambiguous:thread", makeThread(threadId, now), now)],
      });
      return yield* dispatchCommand({
        type: "runtime-request.respond",
        commandId: CommandId.make("answer-ambiguous"),
        threadId,
        requestId: RuntimeRequestId.make("request-ambiguous"),
        answers: { q: ["one"] },
        attachmentsByQuestionId: {
          q: [
            {
              type: "image",
              id: pendingId,
              name: "screen.png",
              mimeType: "image/png",
              sizeBytes: 3,
            },
          ],
        },
      }).pipe(Effect.result);
    }).pipe(Effect.provide(makeIntakeRuntime(captured)));

    expect(result._tag).toBe("Failure");
    expect(captured).toHaveLength(1);
    const threadFiles = (yield* fs.readDirectory(config.attachmentsDir)).filter((entry) =>
      entry.startsWith("thread-ambiguous-"),
    );
    expect(threadFiles).toHaveLength(1);
    expect(yield* fs.exists(paths.join(config.attachmentsDir, `${pendingId}.png`))).toBe(true);
  }).pipe(Effect.provide(layerIntakeTest)),
);

const NOW = DateTime.makeUnsafe("2026-09-13T00:00:00.000Z");

const answeredRespondEvents = (input: {
  readonly threadId: ThreadId;
  readonly requestId: string;
  readonly attachmentsByQuestionId: UserInputAttachments;
}): OrchestrationV2StoredEvent[] => [
  {
    sequence: 1,
    commandId: null,
    event: {
      id: EventId.make("evt-recorded-answer"),
      type: "turn-item.updated",
      threadId: input.threadId,
      occurredAt: NOW,
      payload: {
        id: TurnItemId.make("item-recorded-answer"),
        type: "user_input_request",
        threadId: input.threadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "completed",
        title: null,
        startedAt: null,
        completedAt: NOW,
        updatedAt: NOW,
        requestId: RuntimeRequestId.make(input.requestId),
        questions: [],
        questionAnswer: {
          requestId: input.requestId,
          answers: {},
          attachmentsByQuestionId: input.attachmentsByQuestionId,
        },
      },
    },
  },
];

it.effect.each([
  new UpdateDrainAdmissionError({
    reason: "update_draining",
    requestId: UpdateDrainRequestId.make("update-request"),
    targetVersion: UpdateDrainTargetVersion.make("test-version"),
    message: "Update intake is closed.",
  }),
  new UpdateDrainError({ reason: "internal_error", message: "Cannot read update admission." }),
  new OrchestratorThreadArchivingError({
    commandId: CommandId.make("message-draining"),
    commandType: "message.dispatch",
    threadId: ThreadId.make("thread-draining"),
  }),
])("releases claimed copies when intake fails with $_tag", (cause) =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    const pendingId = ChatAttachmentId.make(createPendingAttachmentId()!);
    yield* fs.writeFile(
      paths.join(config.attachmentsDir, `${pendingId}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const result = yield* dispatchCommand({
      type: "message.dispatch",
      commandId: CommandId.make("message-draining"),
      threadId: ThreadId.make("thread-draining"),
      messageId: MessageId.make("message-draining"),
      createdBy: "user",
      creationSource: "server",
      dispatchMode: { type: "defer_start" },
      text: "Read this attachment",
      attachments: [
        { type: "image", id: pendingId, name: "screen.png", mimeType: "image/png", sizeBytes: 3 },
      ],
    }).pipe(
      Effect.provide(
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          dispatch: (command) =>
            Effect.fail(
              cause._tag === "OrchestratorThreadArchivingError"
                ? cause
                : new OrchestratorDispatchError({
                    commandId: command.commandId,
                    commandType: command.type,
                    cause,
                  }),
            ),
        }),
      ),
      Effect.result,
    );
    expect(result._tag).toBe("Failure");
    expect(
      (yield* fs.readDirectory(config.attachmentsDir)).filter((entry) =>
        entry.startsWith("thread-draining-"),
      ),
    ).toEqual([]);
    // Preserve the original upload so the user can retry after admission opens.
    expect(yield* fs.exists(paths.join(config.attachmentsDir, `${pendingId}.png`))).toBe(true);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("releases claimed copies when the command was already rejected", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    const pendingId = ChatAttachmentId.make(createPendingAttachmentId()!);
    yield* fs.writeFile(
      paths.join(config.attachmentsDir, `${pendingId}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const result = yield* dispatchCommand({
      type: "runtime-request.respond",
      commandId: CommandId.make("answer-rejected"),
      threadId: ThreadId.make("thread-rejected"),
      requestId: RuntimeRequestId.make("request-rejected"),
      answers: { q: ["one"] },
      attachmentsByQuestionId: {
        q: [
          {
            type: "image",
            id: pendingId,
            name: "screen.png",
            mimeType: "image/png",
            sizeBytes: 3,
          },
        ],
      },
    }).pipe(
      Effect.provide(
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: noPendingRuntimeRequests,
          dispatch: (command) =>
            Effect.fail(
              new OrchestratorCommandPreviouslyRejectedError({
                commandId: command.commandId,
                commandType: command.type,
                detail: "rejected earlier",
              }),
            ),
        }),
      ),
      Effect.result,
    );
    expect(result._tag).toBe("Failure");
    expect(
      (yield* fs.readDirectory(config.attachmentsDir)).filter((entry) =>
        entry.startsWith("thread-rejected-"),
      ),
    ).toEqual([]);
    expect(yield* fs.exists(paths.join(config.attachmentsDir, `${pendingId}.png`))).toBe(true);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("releases claimed copies when dispatch replays an earlier accepted response", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    const threadId = ThreadId.make("thread-replay");
    const pendingId = ChatAttachmentId.make(createPendingAttachmentId()!);
    yield* fs.writeFile(
      paths.join(config.attachmentsDir, `${pendingId}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const earlierAttachment = {
      type: "image" as const,
      id: ChatAttachmentId.make("thread-replay-00000000-0000-4000-8000-0000000000aa"),
      name: "screen.png",
      mimeType: "image/png",
      sizeBytes: 3,
    };
    yield* fs.writeFile(
      paths.join(config.attachmentsDir, `${earlierAttachment.id}.png`),
      new Uint8Array([4, 4, 4]),
    );
    const storedEvents = answeredRespondEvents({
      threadId,
      requestId: "request-replay",
      attachmentsByQuestionId: { q: [earlierAttachment] },
    });
    const result = yield* dispatchCommand({
      type: "runtime-request.respond",
      commandId: CommandId.make("answer-replay"),
      threadId,
      requestId: RuntimeRequestId.make("request-replay"),
      answers: { q: ["one"] },
      attachmentsByQuestionId: {
        q: [
          {
            type: "image",
            id: pendingId,
            name: "screen.png",
            mimeType: "image/png",
            sizeBytes: 3,
          },
        ],
      },
    }).pipe(
      Effect.provide(
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: noPendingRuntimeRequests,
          dispatch: () => Effect.succeed({ sequence: 1, storedEvents }),
        }),
      ),
      Effect.result,
    );
    expect(result._tag).toBe("Success");
    expect(
      (yield* fs.readDirectory(config.attachmentsDir)).filter((entry) =>
        entry.startsWith("thread-replay-"),
      ),
    ).toEqual([`${earlierAttachment.id}.png`]);
    expect(
      Buffer.from(
        yield* fs.readFile(paths.join(config.attachmentsDir, `${earlierAttachment.id}.png`)),
      ),
    ).toEqual(Buffer.from([4, 4, 4]));
    expect(yield* fs.exists(paths.join(config.attachmentsDir, `${pendingId}.png`))).toBe(true);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("a retried response re-claims the preserved pending uploads", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    const threadId = ThreadId.make("thread-retry");
    const pendingId = ChatAttachmentId.make(createPendingAttachmentId()!);
    const lateId = ChatAttachmentId.make(createPendingAttachmentId()!);
    yield* fs.writeFile(
      paths.join(config.attachmentsDir, `${pendingId}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const command: OrchestrationV2Command = {
      type: "runtime-request.respond",
      commandId: CommandId.make("answer-retry"),
      threadId,
      requestId: RuntimeRequestId.make("request-retry"),
      answers: { q1: ["one"], q2: ["two"] },
      attachmentsByQuestionId: {
        q1: [
          {
            type: "image",
            id: pendingId,
            name: "screen.png",
            mimeType: "image/png",
            sizeBytes: 3,
          },
        ],
        q2: [
          {
            type: "image",
            id: lateId,
            name: "late.png",
            mimeType: "image/png",
            sizeBytes: 2,
          },
        ],
      },
    };
    const captured: OrchestrationV2ServerCommand[] = [];
    const first = yield* dispatchCommand(command).pipe(
      Effect.provide(layerFailingDispatch(captured)),
      Effect.result,
    );
    expect(first._tag).toBe("Failure");
    expect(captured).toHaveLength(0);

    yield* fs.writeFile(paths.join(config.attachmentsDir, `${lateId}.png`), new Uint8Array([7, 7]));
    const retry = yield* dispatchCommand(command).pipe(
      Effect.provide(
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: noPendingRuntimeRequests,
          dispatch: (dispatched) => {
            captured.push(dispatched);
            return Effect.succeed({ sequence: 1, storedEvents: [] });
          },
        }),
      ),
      Effect.result,
    );
    expect(retry._tag).toBe("Success");
    const dispatched = captured[0]!;
    expect(dispatched.type).toBe("runtime-request.respond");
    if (dispatched.type !== "runtime-request.respond") return;
    for (const attachment of [
      ...(dispatched.attachmentsByQuestionId?.q1 ?? []),
      ...(dispatched.attachmentsByQuestionId?.q2 ?? []),
    ]) {
      const path = resolveAttachmentPath({
        attachmentsDir: config.attachmentsDir,
        attachment,
      });
      expect(path).not.toBeNull();
      expect(yield* fs.exists(path!)).toBe(true);
    }
    expect(
      (yield* fs.readDirectory(config.attachmentsDir)).filter((entry) =>
        entry.startsWith("thread-retry-"),
      ),
    ).toHaveLength(2);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("sends a guest message with the guest's files, never ones the client names", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const now = yield* DateTime.now;
    const nowIso = DateTime.formatIso(now);
    const threadId = ThreadId.make("thread-guest");
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    const guestFile = {
      type: "image" as const,
      id: ChatAttachmentId.make(createAttachmentId("thread-guest")!),
      name: "screen.png",
      mimeType: "image/png",
      sizeBytes: 3,
    };
    yield* fs.writeFile(
      paths.join(config.attachmentsDir, `${guestFile.id}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const guestMessageId = GuestMessageId.make("guest-message:files");
    const captured: Array<OrchestrationV2ServerCommand> = [];
    const guestThread = makeThread(threadId, now, {
      guestShare: {
        id: GuestShareId.make("share:guest-files"),
        host: "guest.example.test",
        createdAt: nowIso,
        expiresAt: DateTime.formatIso(DateTime.add(now, { hours: 24 })),
        guestName: "Guest",
        messages: [
          {
            id: guestMessageId,
            text: "",
            status: "pending",
            submittedAt: nowIso,
            attachments: [guestFile],
          },
        ],
      },
    });

    yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      yield* sink.write({
        events: [threadCreatedEvent("intake:guest:thread", guestThread, now)],
      });
      const send = dispatchCommand({
        type: "message.dispatch",
        commandId: CommandId.make("send-guest-message"),
        threadId,
        messageId: MessageId.make("message-guest"),
        guestMessageId,
        text: "",
        attachments: [{ ...guestFile, id: ChatAttachmentId.make("thread-guest-owner-file") }],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      }).pipe(Effect.flip);

      yield* send;
      expect(captured).toMatchObject([{ type: "message.dispatch", attachments: [guestFile] }]);

      yield* sink.write({
        events: [
          {
            id: EventId.make("intake:guest:deleted"),
            type: "thread.deleted",
            threadId,
            occurredAt: now,
            payload: { ...guestThread, deletedAt: now },
          },
        ],
      });
      expect((yield* send)._tag).toBe("AttachmentClaimError");
      expect(captured).toHaveLength(1);
    }).pipe(Effect.provide(makeIntakeRuntime(captured)));
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("a queued /logout edit without provider management must keep an attachment", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread-sign-out-edit");
    const image = {
      type: "image" as const,
      id: ChatAttachmentId.make(createAttachmentId(threadId)!),
      name: "shot.png",
      mimeType: "image/png",
      sizeBytes: 3,
    };
    const config = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    yield* fs.writeFile(
      paths.join(config.attachmentsDir, `${image.id}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const captured: OrchestrationV2ServerCommand[] = [];
    yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const attachedRunId = RunId.make("attached");
      const bareRunId = RunId.make("bare");
      const attachedMessageId = MessageId.make("attached");
      const bareMessageId = MessageId.make("bare");
      const thread = makeThread(threadId, now);
      yield* sink.write({
        events: [
          threadCreatedEvent("intake:logout:thread", thread, now),
          messageUpdatedEvent(
            "intake:logout:msg:attached",
            makeMessage(threadId, attachedMessageId, now, {
              runId: attachedRunId,
              role: "user",
              text: "first",
              attachments: [image],
            }),
            now,
          ),
          messageUpdatedEvent(
            "intake:logout:msg:bare",
            makeMessage(threadId, bareMessageId, now, {
              runId: bareRunId,
              role: "user",
              text: "second",
              attachments: [],
            }),
            now,
          ),
          runEvent(
            "intake:logout:run:attached",
            "run.created",
            makeRun(threadId, attachedRunId, now, {
              ordinal: 1,
              userMessageId: attachedMessageId,
              status: "queued",
              startedAt: null,
              completedAt: null,
            }),
            now,
          ),
          runEvent(
            "intake:logout:run:bare",
            "run.created",
            makeRun(threadId, bareRunId, now, {
              ordinal: 2,
              userMessageId: bareMessageId,
              status: "queued",
              startedAt: null,
              completedAt: null,
            }),
            now,
          ),
        ],
      });
      // Record an accepted command receipt for a run that already left the queue.
      yield* sink.commitCommand({
        commandId: CommandId.make("edit-replayed-false"),
        commandType: "queued-run.edit",
        threadId,
        acceptedAt: now,
        effects: [],
        events: [
          {
            id: EventId.make("intake:logout:replayed-receipt"),
            type: "thread.metadata-updated",
            threadId,
            occurredAt: now,
            payload: thread,
          },
        ],
      });

      // The edit omits `attachments`, as an older client's does, so the queued ones stay.
      const edit = (run: string, managesProviders: boolean, dropAttachments = false) =>
        dispatchCommand(
          {
            type: "queued-run.edit",
            commandId: CommandId.make(`edit-${run}-${managesProviders}`),
            threadId,
            runId: RunId.make(run),
            text: " /LOGOUT ",
            ...(dropAttachments ? { attachments: [] } : {}),
          },
          { managesProviders },
        ).pipe(Effect.flip);

      expect((yield* edit("bare", false))._tag).toBe("EnvironmentAuthorizationError");
      expect((yield* edit("bare", false, true))._tag).toBe("EnvironmentAuthorizationError");
      expect((yield* edit("started", false))._tag).toBe("EnvironmentAuthorizationError");
      expect(captured).toEqual([]);
      yield* edit("attached", false);
      yield* edit("bare", true);
      // A retry of an accepted edit reaches its receipt after its run left the queue.
      yield* edit("replayed", false);
      // The kept files are pinned, so an edit racing this one cannot strip them afterwards.
      expect(captured).toMatchObject([
        { runId: "attached", attachments: [image] },
        { runId: "bare" },
        { runId: "replayed" },
      ]);
      expect(captured[1]).not.toHaveProperty("attachments");
      expect(captured[2]).not.toHaveProperty("attachments");
    }).pipe(Effect.provide(makeIntakeRuntime(captured)));
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect(
  "a retried attachment send reports the original rejection, not a request id conflict",
  () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const thread = makeThread(ThreadId.make("thread-rejected-send"), now);
      const commandId = CommandId.make("send-rejected");
      const result = yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        yield* sink.write({
          events: [threadCreatedEvent("intake:rejected-send:thread", thread, now)],
        });
        // The first attempt was refused by dispatch: a rejected receipt, no message and no run.
        yield* sink.commitRejectedCommand({
          commandId,
          threadId: thread.id,
          commandType: "message.dispatch",
          rejectedAt: now,
          error: "The original reason.",
        });
        const send = yield* ThreadMessageIntake.makeAttachmentSender;
        return yield* send({
          retryable: true,
          projectId: thread.projectId,
          threadId: thread.id,
          commandId,
          messageId: MessageId.make("message-rejected-send"),
          text: "",
          attachments: [],
          mode: "auto",
          createdBy: "agent",
          creationSource: "mcp",
        }).pipe(Effect.flip);
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            { name: "thread-message-intake-rejected-send" },
            ProviderAdapterRegistry.layerFromAdapters([]),
            { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
          ),
        ),
      );

      expect(result._tag).not.toBe("AttachmentSendConflictError");
      expect(result.message).toContain("The original reason.");
    }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("a cancelled replay keeps the accepted attachment and drops only its own copy", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread-replay");
    const messageId = MessageId.make("replayed");
    const commandId = CommandId.make("dispatch-replay");
    const id = ChatAttachmentId.make(createPendingAttachmentId());
    const upload = {
      type: "image" as const,
      id,
      name: "photo.png",
      mimeType: "image/png",
      sizeBytes: 3,
    };
    yield* fs.writeFile(path.join(config.attachmentsDir, `${id}.png`), new Uint8Array([1, 2, 3]));
    const stored = { ...upload, id: ChatAttachmentId.make(createAttachmentId(threadId)!) };
    const storedPath = path.join(config.attachmentsDir, `${stored.id}.png`);
    yield* fs.writeFile(storedPath, new Uint8Array([1, 2, 3]));
    yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      yield* sink.write({
        events: [threadCreatedEvent("replay:thread", makeThread(threadId, now), now)],
      });
      const command: OrchestrationV2Command = {
        type: "message.dispatch",
        commandId,
        threadId,
        messageId,
        text: "photo",
        attachments: [upload],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      };
      // Pause after the retry claimed its own copy, then commit the original.
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const claimed = yield* Deferred.make<void>();
      const retry = yield* dispatchCommand(command).pipe(
        Effect.provideService(ThreadManagementService.ThreadManagementService, {
          ...threads,
          dispatch: () => Deferred.succeed(claimed, undefined).pipe(Effect.andThen(Effect.never)),
        }),
        Effect.forkChild,
      );
      yield* Deferred.await(claimed);
      yield* sink.commitCommand({
        commandId,
        commandType: "message.dispatch",
        threadId,
        acceptedAt: now,
        effects: [],
        events: [
          messageUpdatedEvent(
            "replay:message",
            makeMessage(threadId, messageId, now, {
              role: "user",
              text: "photo",
              attachments: [stored],
            }),
            now,
          ),
        ],
      });
      yield* Fiber.interrupt(retry);
    }).pipe(Effect.provide(makeIntakeRuntime([])));
    expect(
      (yield* fs.readDirectory(config.attachmentsDir)).filter((file) =>
        file.startsWith("thread-replay-"),
      ),
    ).toEqual([path.basename(storedPath)]);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("replays an accepted queued-run.edit receipt even after its pending upload expires", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const thread = makeThread(ThreadId.make("thread-edit-replay"), now);
    const commandId = CommandId.make("edit-replay-pending");
    const pendingUpload = {
      type: "image" as const,
      id: ChatAttachmentId.make(createPendingAttachmentId()!),
      name: "expired.png",
      mimeType: "image/png",
      sizeBytes: 3,
    };
    const { replayed, missing } = yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      yield* sink.write({
        events: [threadCreatedEvent("intake:edit-replay:thread", thread, now)],
      });
      yield* sink.commitCommand({
        commandId,
        commandType: "queued-run.edit",
        threadId: thread.id,
        acceptedAt: now,
        effects: [],
        events: [
          {
            id: EventId.make("intake:edit-replay:event"),
            type: "thread.metadata-updated",
            threadId: thread.id,
            occurredAt: now,
            payload: thread,
          },
        ],
      });
      const edit = (id: CommandId) =>
        dispatchCommand({
          type: "queued-run.edit",
          commandId: id,
          threadId: thread.id,
          runId: RunId.make("queued-edit-replay"),
          text: "edited",
          attachments: [pendingUpload],
        });
      return {
        replayed: yield* edit(commandId),
        missing: yield* edit(CommandId.make("edit-missing-pending")).pipe(Effect.flip),
      };
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: "thread-message-intake-edit-replay" },
          ProviderAdapterRegistry.layerFromAdapters([]),
          { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
        ),
      ),
    );

    expect(replayed.replayed).toBe(true);
    expect(replayed.storedEvents.map((entry) => entry.event.id)).toEqual([
      EventId.make("intake:edit-replay:event"),
    ]);
    expect(missing._tag).toBe("AttachmentClaimError");
  }).pipe(Effect.provide(layerIntakeTest)),
);
