import { CommandId, MessageId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  LastCodeOpenDocketAskId,
  LastCodeOpenDocketError,
  OPEN_DOCKET_NOTICE_ID_PREFIX,
  type LastCodeOpenDocketActInput,
  type LastCodeOpenDocketActResult,
  type LastCodeOpenDocketAgentInput,
  type LastCodeOpenDocketAgentResult,
  type LastCodeOpenDocketListedAsk,
  type LastCodeOpenDocketListing,
  type LastCodeOpenDocketOrigin,
  type LastCodeOpenDocketReadyUpdate,
  LastCodeOpenDocketRequestLink,
} from "@t3tools/contracts/lastcodeOpenDocket";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import { findOwnedRemoteTask, getThreadOwner } from "@t3tools/shared/threadOwnership";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Schedule from "effect/Schedule";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Stream from "effect/Stream";
import { loadMcpCaller } from "../mcp/McpCallerAttribution.ts";
import type { McpThreadCaller } from "../mcp/McpInvocationContext.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import { cancelledBeforeStart } from "../orchestration-v2/RestartBackgroundNote.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { forkParked } from "../serverActivation.ts";
import { observeLink, OpenDocketRequests } from "./OpenDocketRequests.ts";
import { closingItemText, normalizeClosingItem } from "./OpenDocketReportText.ts";
import {
  isOpen,
  makeStore,
  OPEN_LIMIT,
  summary,
  type Ask,
  type Change,
} from "./OpenDocketStore.ts";

type AgentEffect = Effect.Effect<LastCodeOpenDocketAgentResult, LastCodeOpenDocketError>;

interface DetectedAsk {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly messageId: MessageId;
  readonly item: string;
}

export class OpenDocket extends Context.Service<
  OpenDocket,
  {
    readonly open: (caller: McpThreadCaller, input: LastCodeOpenDocketAgentInput) => AgentEffect;
    readonly update: (caller: McpThreadCaller, input: LastCodeOpenDocketAgentInput) => AgentEffect;
    readonly resolve: (caller: McpThreadCaller, input: LastCodeOpenDocketAgentInput) => AgentEffect;
    readonly newDraftItems: (
      threadId: ThreadId,
      keys: readonly string[],
    ) => Effect.Effect<ReadonlySet<string>, LastCodeOpenDocketError>;
    readonly draft: (input: DetectedAsk) => Effect.Effect<void, LastCodeOpenDocketError>;
    readonly act: (
      input: LastCodeOpenDocketActInput,
    ) => Effect.Effect<LastCodeOpenDocketActResult, LastCodeOpenDocketError>;
    readonly listOpen: (
      threadId: ThreadId,
    ) => Effect.Effect<LastCodeOpenDocketListing, LastCodeOpenDocketError>;
    readonly listClosed: (
      threadId: ThreadId,
    ) => Effect.Effect<ReadonlyArray<LastCodeOpenDocketListedAsk>, LastCodeOpenDocketError>;
    readonly origin: (
      askId: LastCodeOpenDocketAskId,
    ) => Effect.Effect<LastCodeOpenDocketOrigin, LastCodeOpenDocketError>;
    readonly subscribe: (
      threadId: ThreadId,
    ) => Stream.Stream<LastCodeOpenDocketListing, LastCodeOpenDocketError>;
    readonly subscribeReady: () => Stream.Stream<
      LastCodeOpenDocketReadyUpdate,
      LastCodeOpenDocketError
    >;
  }
>()("t3/openDocket/OpenDocket") {}

const sameRequestLink = Schema.toEquivalence(Schema.NullOr(LastCodeOpenDocketRequestLink));
const titleBytes = 56;
const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));
const invalid = (message: string) => new LastCodeOpenDocketError({ message });
export const requireOpenDocket = Effect.serviceOption(OpenDocket).pipe(
  Effect.flatMap(
    Option.match({
      onNone: () => Effect.fail(invalid("Open asks are unavailable.")),
      onSome: Effect.succeed,
    }),
  ),
);
const isOpenDocketError = Schema.is(LastCodeOpenDocketError);
const encodeTitle = Schema.encodeEffect(Schema.fromJsonString(Schema.String));
const operationError = (cause: { readonly message: string }) =>
  isOpenDocketError(cause) ? cause : invalid(`Could not access open asks. ${cause.message}`);

function changesPendingReply(event: OrchestrationV2DomainEvent) {
  return (
    (event.type === "message.updated" &&
      event.payload.role === "user" &&
      event.payload.createdBy === "user") ||
    (event.type === "run.updated" &&
      (event.payload.status === "rolled_back" || cancelledBeforeStart(event.payload)))
  );
}

const invalidState = (ask: Ask, action: string) =>
  new LastCodeOpenDocketError({
    message: `Cannot ${action} an ask in state "${ask.state}".`,
    current: summary(ask),
  });

const noticeId = (id: LastCodeOpenDocketAskId, version: number) =>
  `${OPEN_DOCKET_NOTICE_ID_PREFIX}${id}:${version}`;

function changeFor(
  ask: Ask,
  changes: Pick<Change, "actor" | "kind" | "previousState" | "messageId" | "note">,
): Change {
  return {
    askId: ask.id,
    version: ask.version,
    createdAt: ask.updatedAt,
    notification: null,
    notificationText: null,
    delivery: null,
    correctsVersion: null,
    ...changes,
  };
}

function detectorTitle(item: string) {
  const clean = item.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ").trim();
  let title = "";
  for (const character of clean) {
    if (Buffer.byteLength(title + character) > titleBytes) break;
    title += character;
  }
  return title.trimEnd();
}

function originMessage(message: OrchestrationV2ConversationMessage) {
  return { id: message.id, text: message.text, createdAt: DateTime.formatIso(message.createdAt) };
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const store = makeStore(sql);
  const threads = yield* ThreadManagement.ThreadManagementService;
  const environment = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironmentIdentity);
  const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
  const random = yield* SecureRandom.SecureRandom;
  const sink = yield* EventSink.EventSinkV2;
  const requests = yield* OpenDocketRequests;
  const changes = yield* PubSub.unbounded<ThreadId>();
  const notices = yield* KeyedLock.make<LastCodeOpenDocketAskId>();

  const getAsk = Effect.fn("OpenDocket.getAsk")(function* (
    id: LastCodeOpenDocketAskId,
    threadId?: ThreadId,
  ) {
    const ask = yield* store.get(id);
    if (ask === undefined || (threadId !== undefined && ask.threadId !== threadId)) {
      return yield* invalid("Ask not found in this thread.");
    }
    return ask;
  });

  const listOpen = Effect.fn("OpenDocket.listOpen")(
    (threadId: ThreadId) => store.listing(threadId, requests.environmentId),
    Effect.map((listing) => ({ ...listing, supportsAskReplies: true, supportsAskQuestions: true })),
    Effect.mapError(operationError),
  );

  const listClosed = Effect.fn("OpenDocket.listClosed")(
    (threadId: ThreadId) => store.listClosed(threadId),
    Effect.mapError(operationError),
  );

  const subscribe: OpenDocket["Service"]["subscribe"] = (threadId) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(changes);
        const afterSequence = yield* sink
          .latestSequence({ threadId })
          .pipe(Effect.mapError(operationError));
        const replyChanges = sink.stream({ threadId, afterSequence, bounded: true }).pipe(
          Stream.filter(({ event }) => changesPendingReply(event)),
          Stream.as(threadId),
          Stream.mapError(operationError),
        );
        return Stream.concat(
          Stream.fromEffect(listOpen(threadId)),
          Stream.merge(
            Stream.fromSubscription(subscription).pipe(
              Stream.filter((changedThread) => changedThread === threadId),
            ),
            replyChanges,
          ).pipe(Stream.mapEffect(() => listOpen(threadId))),
        );
      }),
    ).pipe(
      Stream.changesWith(
        (a, b) =>
          a.historyRevision === b.historyRevision &&
          a.asks.length === b.asks.length &&
          a.asks.every((ask, index) => {
            const other = b.asks[index];
            return (
              ask.id === other?.id &&
              ask.version === other.version &&
              ask.replyPending === other.replyPending &&
              ask.notificationFailed === other.notificationFailed &&
              sameRequestLink(ask.requestLink ?? null, other.requestLink ?? null)
            );
          }),
      ),
    );

  const subscribeReady: OpenDocket["Service"]["subscribeReady"] = () =>
    Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(changes);
        // The cursor covers writes committed while the live event reader is starting.
        const afterSequence = yield* sink.latestSequence();
        const notifications = yield* Queue.unbounded<ThreadId, EventSink.EventSinkV2Error>();
        const events = sink.stream({ afterSequence }).pipe(
          Stream.filter(
            ({ event }) =>
              changesPendingReply(event) ||
              event.type === "thread.archived" ||
              event.type === "thread.unarchived" ||
              event.type === "thread.deleted",
          ),
          Stream.map(({ event }) => event.threadId),
        );
        yield* Stream.merge(Stream.fromSubscription(subscription), events).pipe(
          Stream.runForEach((threadId) => Queue.offer(notifications, threadId)),
          Effect.catchCause((cause) => Queue.failCause(notifications, cause)),
          Effect.forkScoped({ startImmediately: true }),
        );
        const entries = yield* store.readyCounts(requests.environmentId);
        const counts = new Map(entries.map(({ threadId, readyCount }) => [threadId, readyCount]));
        const changesFor = Effect.fn("OpenDocket.readyReplacements")(function* () {
          const threadIds = new Set(yield* Queue.takeAll(notifications));
          const updates: LastCodeOpenDocketReadyUpdate[] = [];
          for (const threadId of threadIds) {
            const rows = yield* store.readyCounts(requests.environmentId, threadId);
            const readyCount = rows[0]?.readyCount ?? 0;
            if (readyCount === (counts.get(threadId) ?? 0)) continue;
            if (readyCount === 0) counts.delete(threadId);
            else counts.set(threadId, readyCount);
            updates.push({ _tag: "replacement", threadId, readyCount });
          }
          return updates;
        });
        return Stream.concat(
          Stream.succeed<LastCodeOpenDocketReadyUpdate>({ _tag: "snapshot", entries }),
          Stream.fromEffectRepeat(changesFor()).pipe(Stream.flatMap(Stream.fromIterable)),
        );
      }),
    ).pipe(Stream.mapError(operationError));

  const write = Effect.fn("OpenDocket.write")(function* (ask: Ask, change: Change) {
    yield* change.kind === "opened" ? store.insert(ask) : store.update(ask);
    yield* store.record(change);
  });

  const available = (threadId: ThreadId) =>
    store.listOpen(threadId).pipe(Effect.map((asks) => asks.length < OPEN_LIMIT));

  const create = Effect.fn("OpenDocket.create")(function* (
    input: Omit<Ask, "id" | "version" | "createdAt" | "updatedAt">,
    messageId: MessageId,
  ) {
    const createdAt = yield* now;
    const id = LastCodeOpenDocketAskId.make(
      Buffer.from(yield* random.randomBytes(12)).toString("base64url"),
    );
    const ask: Ask = { ...input, id, version: 1, createdAt, updatedAt: createdAt };
    yield* write(
      ask,
      changeFor(ask, {
        actor: ask.source,
        kind: "opened",
        previousState: null,
        messageId,
        note: null,
      }),
    );
  });

  const runFor = Effect.fn("OpenDocket.runFor")(function* (caller: McpThreadCaller) {
    const { invocationRun } = yield* loadMcpCaller(caller, threads.getThreadRecords);
    if (
      invocationRun !== undefined ||
      caller.execution !== undefined ||
      (caller.attribution !== undefined && caller.attribution !== "absent")
    )
      return invocationRun;
    const { runs } = yield* threads.getThreadRecords(caller.threadId, ["runs"], {
      latestRunLimit: 1,
    });
    return runs.at(-1);
  });

  const agentResult = (threadId: ThreadId) =>
    store.listOpen(threadId).pipe(
      Effect.map((asks) => ({
        asks: asks.map(({ id, state, title }) => ({ id, state, title })),
      })),
    );

  const validateTitle = (title: string) =>
    Buffer.byteLength(title) <= titleBytes
      ? Effect.void
      : Effect.fail(
          invalid(`An ask title must fit in ${titleBytes} UTF-8 bytes. Put the rest in detail.`),
        );

  const readLinkInput = Effect.fn("OpenDocket.readLinkInput")(function* (
    threadId: ThreadId,
    { action, requestThreadId, requestEnvironmentId, requestId }: LastCodeOpenDocketAgentInput,
  ) {
    if (
      requestThreadId === undefined &&
      requestEnvironmentId === undefined &&
      requestId === undefined
    )
      return undefined;
    if (
      action === "resolve" ||
      requestThreadId === undefined ||
      (requestThreadId === null &&
        (action !== "update" || requestEnvironmentId !== undefined || requestId !== undefined))
    ) {
      return yield* invalid(
        "To link, pass requestThreadId on open or update. To unlink, pass requestThreadId: null on update with no other request fields.",
      );
    }
    if (requestThreadId === null) return null;
    const environmentId =
      requestEnvironmentId === requests.environmentId ? null : (requestEnvironmentId ?? null);
    if (environmentId === null && requestThreadId === threadId)
      return yield* invalid(
        "Set requestThreadId to the thread with the pending request, not this one.",
      );
    const link: LastCodeOpenDocketRequestLink = {
      threadId: requestThreadId,
      environmentId,
      threadTitle: null,
      environmentLabel: null,
      requests:
        requestId === undefined ? null : [{ id: requestId, status: "unavailable", decision: null }],
    };
    const result = yield* requests.read(link);
    if (result !== null && result.threadTitle === null) {
      return yield* invalid(
        "That thread was not found or its environment is not linked. Check requestThreadId and requestEnvironmentId.",
      );
    }
    const observed = observeLink(link, result);
    if (
      result !== null &&
      (observed.requests?.length === 0 ||
        (requestId !== undefined && !result.requests.some(({ id }) => id === requestId)))
    ) {
      return yield* invalid(
        requestId === undefined
          ? "That thread has no pending approval to link."
          : "That request ID was not found in the target thread.",
      );
    }
    return observed;
  });

  const changeAgent = Effect.fn("OpenDocket.changeAgent")(function* (
    caller: McpThreadCaller,
    input: LastCodeOpenDocketAgentInput,
  ) {
    const { threadId } = caller;
    const { askId, title, detail, state, blocking, unblocks, waitsOn, asStated, note, outcome } =
      input;
    if (title !== undefined) yield* validateTitle(title);
    const run = yield* runFor(caller);
    const messageId = run?.userMessageId ?? null;
    const requestLink = yield* readLinkInput(threadId, input);
    const result = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          if (input.action === "open") {
            if (
              title === undefined ||
              detail === undefined ||
              state === undefined ||
              askId !== undefined ||
              outcome !== undefined ||
              note !== undefined
            ) {
              return yield* invalid(
                "Open takes a title, detail and state (ready or waiting), and no askId, note or outcome.",
              );
            }
            if (run === undefined)
              return yield* invalid("Could not identify the run opening this ask.");
            if (waitsOn != null && state !== "waiting")
              return yield* invalid('waitsOn requires state "waiting".');
            const shell = yield* threads.getThreadShell(threadId);
            if (shell === null || shell.deletedAt !== null)
              return yield* invalid("Thread not found.");
            if (!(yield* available(threadId))) {
              return yield* invalid(
                `This thread already has ${OPEN_LIMIT} open asks. Resolve one, or update one to cover this, before opening another.`,
              );
            }
            yield* create(
              {
                threadId,
                runId: run.id,
                state,
                title,
                detail,
                blocking: blocking ?? false,
                unblocks: unblocks ?? null,
                waitsOn: state === "waiting" ? (waitsOn ?? null) : null,
                asStated: asStated ?? null,
                detectedText: null,
                requestLink: requestLink ?? null,
                source: "agent",
              },
              run.userMessageId,
            );
          } else {
            if (askId === undefined) return yield* invalid("Update and resolve need an askId.");
            const before = yield* getAsk(askId, threadId);
            if (!isOpen(before.state)) return yield* invalidState(before, input.action);
            const version = before.version + 1;
            const updatedAt = yield* now;
            let ask: Ask;
            let kind: Change["kind"];
            if (input.action === "update") {
              if (outcome !== undefined || (before.state === "draft" && state === undefined)) {
                return yield* invalid(
                  "To keep a draft, update it with state ready or waiting. Only resolve takes an outcome.",
                );
              }
              if (
                [
                  title,
                  detail,
                  state,
                  blocking,
                  unblocks,
                  waitsOn,
                  asStated,
                  note,
                  requestLink,
                ].every((field) => field === undefined)
              ) {
                return yield* invalid("Update needs a change or a note.");
              }
              const nextState = state ?? before.state;
              if (waitsOn != null && nextState !== "waiting")
                return yield* invalid('waitsOn requires state "waiting".');
              ask = {
                ...before,
                version,
                updatedAt,
                state: nextState,
                title: title ?? before.title,
                detail: detail ?? before.detail,
                blocking: blocking ?? before.blocking,
                unblocks: unblocks === undefined ? before.unblocks : unblocks,
                waitsOn:
                  nextState === "waiting"
                    ? waitsOn === undefined
                      ? before.waitsOn
                      : waitsOn
                    : null,
                asStated: asStated === undefined ? before.asStated : asStated,
                requestLink: requestLink === undefined ? before.requestLink : requestLink,
              };
              kind = nextState === before.state || nextState === "draft" ? "updated" : nextState;
            } else {
              if (
                outcome === undefined ||
                title !== undefined ||
                detail !== undefined ||
                state !== undefined ||
                unblocks !== undefined ||
                waitsOn !== undefined ||
                asStated !== undefined ||
                blocking !== undefined
              ) {
                return yield* invalid(
                  "Resolve takes an outcome and an optional note, nothing else.",
                );
              }
              if (
                outcome === "drop-draft" &&
                (before.state !== "draft" || before.source !== "detector")
              ) {
                return yield* new LastCodeOpenDocketError({
                  message:
                    "Only a draft can be dropped. Resolve it as answered or no-longer-needed.",
                  current: summary(before),
                });
              }
              kind = outcome === "drop-draft" ? "dropped" : "resolved";
              ask = { ...before, version, updatedAt, state: kind };
            }
            yield* write(
              ask,
              changeFor(ask, {
                actor: "agent",
                kind,
                previousState: before.state,
                messageId,
                note: note ?? null,
              }),
            );
          }
          return yield* agentResult(threadId);
        }),
      )
      .pipe(
        Effect.tap(() => PubSub.publish(changes, threadId)),
        Effect.uninterruptible,
      );
    return result;
  }, Effect.mapError(operationError));

  const knownReportWording = (threadId: ThreadId) =>
    store
      .detectorMatches(threadId)
      .pipe(
        Effect.map(
          (asks) =>
            new Set(
              asks.flatMap((ask) => [
                normalizeClosingItem(ask.title),
                ...(ask.asStated === null ? [] : [normalizeClosingItem(ask.asStated)]),
                ...(ask.detectedText === null ? [] : [ask.detectedText]),
              ]),
            ),
        ),
      );

  const newDraftItems = Effect.fn("OpenDocket.newDraftItems")(
    function* (threadId: ThreadId, keys: readonly string[]) {
      if (!(yield* available(threadId))) return new Set<string>();
      const existing = yield* knownReportWording(threadId);
      return new Set(keys.filter((key) => !existing.has(key)));
    },
    NodeSqliteClient.readOnly,
    Effect.mapError(operationError),
  );

  const draft = Effect.fn("OpenDocket.draft")(function* (input: DetectedAsk) {
    const detectedText = normalizeClosingItem(input.item);
    const title = detectorTitle(closingItemText(input.item));
    if (detectedText === "" || title === "") return;
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const shell = yield* threads.getThreadShell(input.threadId);
          if (shell === null || shell.deletedAt !== null || !(yield* available(input.threadId)))
            return false;
          const existing = yield* knownReportWording(input.threadId);
          if (existing.has(detectedText)) return false;

          yield* create(
            {
              threadId: input.threadId,
              runId: input.runId,
              state: "draft",
              source: "detector",
              title,
              detail: input.item.slice(0, 4_000),
              blocking: false,
              unblocks: null,
              waitsOn: null,
              asStated: null,
              detectedText,
              requestLink: null,
            },
            input.messageId,
          );
          return true;
        }),
      )
      .pipe(
        Effect.tap((created) => (created ? PubSub.publish(changes, input.threadId) : Effect.void)),
        Effect.uninterruptible,
      );
  }, Effect.mapError(operationError));

  const triggerMessage = Effect.fn("OpenDocket.triggerMessage")(function* (
    threadId: ThreadId,
    message: OrchestrationV2ConversationMessage | undefined,
  ): Effect.fn.Return<LastCodeOpenDocketOrigin["trigger"]> {
    if (message === undefined) return null;
    const base = {
      ...originMessage(message),
      attachments: message.attachments.map(({ id, name }) => ({ id, name })),
      canJumpToMessage:
        message.notification === undefined && message.delegatedCompletion === undefined,
    };
    const source = message.notification?.source;
    const fromChild = source?.kind === "delegated_task" || source?.kind === "subagent";
    const { linkedSender } = message;
    if (linkedSender !== undefined) {
      const isChildThread =
        fromChild ||
        message.delegatedCompletion !== undefined ||
        (yield* threads.getThreadRecords(threadId, ["subagents"]).pipe(
          Effect.map(
            ({ subagents }) =>
              findOwnedRemoteTask(subagents, linkedSender.environmentId, linkedSender.threadId) !==
              undefined,
          ),
          Effect.orElseSucceed(() => false),
        ));
      return {
        ...base,
        sender: "child-callback",
        senderTitle: linkedSender.title || null,
        isChildThread,
      };
    }
    const senderThreadId = message.senderThreadId ?? (fromChild ? source.childThreadId : undefined);
    if (senderThreadId !== undefined) {
      const sender = yield* threads
        .getThreadShell(senderThreadId)
        .pipe(Effect.orElseSucceed(() => null));
      const environmentId = Option.isSome(environment)
        ? yield* environment.value.getEnvironmentId
        : null;
      const owner =
        sender !== null && environmentId !== null ? getThreadOwner(sender, environmentId) : null;
      return {
        ...base,
        sender: "child-callback",
        senderTitle: sender?.title ?? null,
        isChildThread:
          fromChild ||
          (owner !== null && owner.environmentId === environmentId && owner.threadId === threadId),
      };
    }
    if (message.delegatedCompletion !== undefined || fromChild) {
      return { ...base, sender: "child-callback", senderTitle: null, isChildThread: true };
    }
    if (message.scheduledTaskId !== undefined) {
      return { ...base, sender: "scheduled-task", senderTitle: null };
    }
    const owner =
      message.notification === undefined &&
      message.createdBy === "user" &&
      (message.creationSource === "web" || message.creationSource === "mobile");
    return { ...base, sender: owner ? "owner" : "system", senderTitle: null };
  });

  const origin = Effect.fn("OpenDocket.origin")(function* (askId: LastCodeOpenDocketAskId) {
    const ask = yield* getAsk(askId);
    const { threadId, runId } = ask;
    const { runs, messages, turnItems } = yield* threads.getThreadRecords(
      threadId,
      ["runs", "messages", "turnItems"],
      {
        runIds: [runId],
        messageRunIds: [runId],
        messageRoles: ["assistant"],
        turnItemRunIds: [runId],
        turnItemTypes: ["assistant_message"],
      },
    );
    const run = runs[0];
    const triggers =
      run === undefined || run.status === "rolled_back"
        ? []
        : (yield* threads.getThreadRecords(threadId, ["messages"], {
            messageIds: [run.userMessageId],
          })).messages;
    const trigger = yield* triggerMessage(threadId, triggers[0]);
    const finalAnswerIds = new Set(
      turnItems.flatMap((item) =>
        item.type === "assistant_message" && item.phase === "final_answer" && !item.streaming
          ? [item.messageId]
          : [],
      ),
    );
    const phasedIds = new Set(
      turnItems.flatMap((item) =>
        item.type === "assistant_message" && item.phase !== undefined ? [item.messageId] : [],
      ),
    );
    const settled = messages.filter((message) => !message.streaming);
    const finished = run === undefined || ThreadManagement.isTerminalRunStatus(run.status);
    const report =
      run?.status === "rolled_back"
        ? undefined
        : (settled.findLast((message) => finalAnswerIds.has(message.id)) ??
          (finished ? settled.findLast((message) => !phasedIds.has(message.id)) : undefined));
    const response = report === undefined ? null : originMessage(report);
    return {
      runId,
      askVersion: ask.version,
      detail: ask.detail,
      unblocks: ask.unblocks,
      waitsOn: ask.waitsOn,
      trigger,
      response,
      missingTrigger: trigger === null,
      missingResponse: finished && response === null,
      changes: (yield* store.changes(askId)).map(
        ({
          version,
          actor,
          kind,
          previousState,
          messageId,
          note,
          createdAt,
          notification,
          requestAnswers,
        }) => ({
          version,
          actor,
          kind,
          previousState,
          messageId,
          note,
          createdAt,
          notification,
          ...(requestAnswers === undefined ? {} : { requestAnswers }),
        }),
      ),
    };
  }, Effect.mapError(operationError));

  const flushAsk = Effect.fn("OpenDocket.flushAsk")(function* (id: LastCodeOpenDocketAskId) {
    yield* notices.withLock(
      id,
      Effect.gen(function* () {
        const pending = yield* store.owed(id);
        if (pending.length === 0) return;
        const ask = yield* store.get(id);
        if (ask === undefined) return;
        const target = yield* threads.getThreadShell(ask.threadId);
        if (target === null || target.deletedAt !== null || target.archivedAt !== null) return;

        for (const change of pending) {
          if (change.notificationText === null || change.messageId === null) continue;
          const original =
            change.correctsVersion === null
              ? undefined
              : yield* store.change(id, change.correctsVersion);
          if (original?.notification === "owed") return;
          if (original?.notification === "not-delivered") {
            yield* store.clearNotice(change);
            continue;
          }
          const commandId = CommandId.make(noticeId(id, change.version));
          const outcome = yield* threads
            .sendToThread({
              commandId,
              messageId: change.messageId,
              threadId: ask.threadId,
              projectId: target.projectId,
              text: change.notificationText,
              attachments: [],
              createdBy: "system",
              creationSource: "server",
              mode: original?.delivery === "queued" ? "queue" : "auto",
            })
            .pipe(Effect.timeout("10 seconds"), Effect.result);
          if (outcome._tag === "Success") {
            yield* store.finishNotice(change, outcome.success.delivery);
            yield* PubSub.publish(changes, ask.threadId);
            continue;
          }
          const receipt = yield* receipts.getByCommandId(commandId);
          if (Option.isSome(receipt) && receipt.value.status === "rejected") {
            yield* store.finishNotice(change, null);
            yield* PubSub.publish(changes, ask.threadId);
            continue;
          }
          yield* Effect.logWarning("Open ask notification remains owed.", {
            askId: id,
            version: change.version,
            cause: outcome.failure,
          });
          return;
        }
      }),
    );
  });

  const flush = Effect.fn("OpenDocket.flush")(
    function* (threadId: ThreadId | undefined, kind?: Change["kind"]) {
      const ids = yield* store.noticeIds(threadId, kind);
      yield* Effect.forEach(
        ids,
        ({ id }) =>
          flushAsk(id).pipe(
            Effect.catch((cause) =>
              Effect.logWarning("Could not retry open ask notification.", { askId: id, cause }),
            ),
          ),
        { discard: true, concurrency: 4 },
      );
    },
    Effect.catch((cause) =>
      Effect.logWarning("Could not read owed open ask notifications.", { cause }),
    ),
  );

  const act = Effect.fn("OpenDocket.act")(function* ({
    askId,
    action,
    expectedVersion,
  }: LastCodeOpenDocketActInput) {
    const kind = action === "undo" ? "undone" : action === "dismiss" ? "dismissed" : "done";
    const ask = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const before = yield* getAsk(askId);
          const latest = yield* store.change(askId, before.version);
          if (
            before.version === expectedVersion + 1 &&
            latest?.actor === "owner" &&
            latest.kind === kind
          )
            return before;
          if (before.version !== expectedVersion) {
            return yield* new LastCodeOpenDocketError({
              message: `This ask changed and is now "${before.state}".`,
              current: summary(before),
            });
          }

          let state: Ask["state"];
          if (action === "undo") {
            if (
              (before.state !== "done" && before.state !== "dismissed") ||
              latest?.previousState == null ||
              !isOpen(latest.previousState)
            ) {
              return yield* invalidState(before, "undo");
            }
            if (!(yield* available(before.threadId))) {
              return yield* invalid(
                `This thread already has ${OPEN_LIMIT} open asks. Close one before undoing.`,
              );
            }
            state = latest.previousState;
          } else {
            if (!isOpen(before.state)) return yield* invalidState(before, action);
            if (action === "done" && before.requestLink !== null)
              return yield* invalid("Answer the linked request or dismiss this ask.");
            state = action === "done" ? "done" : "dismissed";
          }

          const version = before.version + 1;
          const next: Ask = { ...before, version, state, updatedAt: yield* now };
          const change = changeFor(next, {
            actor: "owner",
            kind,
            previousState: before.state,
            messageId: null,
            note: null,
          });
          const doneNotice = action === "done" && before.blocking;
          const undoNotice =
            action === "undo" &&
            before.state === "done" &&
            (latest?.notification === "sent" || latest?.notification === "owed");
          const label = `${askId} ${yield* encodeTitle(before.title)}`;
          const text = doneNotice
            ? `[T3 Code: the owner marked blocking ask ${label} done in the open-asks strip. (change ${version})]`
            : undoNotice
              ? `[T3 Code: the owner undid Done on ask ${label}. It is open and blocking again. (change ${version})]`
              : null;
          yield* write(
            next,
            text === null
              ? change
              : {
                  ...change,
                  messageId: MessageId.make(noticeId(askId, version)),
                  notification: "owed",
                  notificationText: text,
                  correctsVersion: undoNotice ? before.version : null,
                },
          );
          return next;
        }),
      )
      .pipe(
        Effect.tap((current) => PubSub.publish(changes, current.threadId)),
        Effect.uninterruptible,
      );
    yield* flush(ask.threadId);
    const notification = yield* store.change(askId, ask.version).pipe(
      Effect.map((change) => change?.notification ?? null),
      Effect.orElseSucceed(() => null),
    );
    return { ask: summary(ask), notification };
  }, Effect.mapError(operationError));

  const refreshRequestLink = Effect.fn("OpenDocket.refreshRequestLink")(function* (ask: Ask) {
    const link = ask.requestLink;
    if (link === null) return;
    const previous = link.requests;
    const allAnswered = (rows: NonNullable<LastCodeOpenDocketRequestLink["requests"]>) =>
      rows.length > 0 && rows.every(({ status }) => status === "answered");
    if (
      previous !== null &&
      !allAnswered(previous) &&
      !previous.some(({ status }) => status === "pending" || status === "unavailable")
    )
      return;
    const nextLink = observeLink(link, yield* requests.read(link));
    const answers = nextLink.requests ?? [];
    const answered = allAnswered(answers);
    if (!answered && sameRequestLink(link, nextLink)) return;

    const previousAnswers = new Set(
      previous?.filter(({ status }) => status === "answered").map(({ id }) => id),
    );
    const newAnswers = answers.filter(
      ({ id, status }) => status === "answered" && !previousAnswers.has(id),
    );

    const updated = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const current = yield* store.get(ask.id);
          if (
            current === undefined ||
            !isOpen(current.state) ||
            current.version !== ask.version ||
            !sameRequestLink(current.requestLink, link)
          )
            return false;
          if (!answered && newAnswers.length === 0) {
            yield* store.updateLink(current, nextLink, yield* now);
            return true;
          }
          const next: Ask = {
            ...current,
            version: current.version + 1,
            state: answered ? "resolved" : current.state,
            updatedAt: yield* now,
            requestLink: nextLink,
          };
          const messageId =
            answered && current.blocking ? MessageId.make(noticeId(next.id, next.version)) : null;
          const change = changeFor(next, {
            actor: "system",
            kind: "request-answered",
            previousState: current.state,
            messageId,
            note: null,
          });
          const counts = new Map<string, number>();
          for (const { decision } of answers) {
            const label = decision ?? "answered";
            counts.set(label, (counts.get(label) ?? 0) + 1);
          }
          const decisions = Array.from(counts, ([label, count]) =>
            count === 1 ? label : `${count} ${label}`,
          ).join(", ");
          yield* write(next, {
            ...change,
            requestAnswers: answered && newAnswers.length === 0 ? answers : newAnswers,
            ...(messageId === null
              ? {}
              : {
                  notification: "owed" as const,
                  notificationText: `[T3 Code: the request linked to blocking ask ${next.id} ${yield* encodeTitle(next.title)} was answered (${decisions}), so the ask is closed. (change ${next.version})]`,
                }),
          });
          return true;
        }),
      )
      .pipe(
        Effect.tap((changed) => (changed ? PubSub.publish(changes, ask.threadId) : Effect.void)),
        Effect.uninterruptible,
      );
    if (updated && answered && ask.blocking) yield* flush(ask.threadId, "request-answered");
  });

  const refreshLinks = (threadId?: ThreadId) =>
    store.linkedOpen(threadId).pipe(
      Effect.flatMap((asks) =>
        Effect.forEach(
          asks,
          (ask) =>
            refreshRequestLink(ask).pipe(
              Effect.catch((cause) =>
                Effect.logWarning("Could not refresh a linked ask request.", {
                  askId: ask.id,
                  cause,
                }),
              ),
            ),
          { concurrency: 4, discard: true },
        ),
      ),
      Effect.catch((cause) =>
        Effect.logWarning("Could not refresh linked ask requests.", { cause }),
      ),
    );

  const latestSequence = yield* sink.latestSequence();
  yield* forkParked(Effect.suspend(() => flush(undefined)));
  yield* forkParked(
    Effect.repeat(
      flush(undefined, "request-answered").pipe(Effect.andThen(refreshLinks())),
      Schedule.spaced("15 seconds"),
    ),
  );
  let requestCursor = latestSequence;
  yield* forkParked(
    Effect.suspend(() =>
      sink.stream({ eventType: "runtime-request.updated", afterSequence: requestCursor }).pipe(
        Stream.runForEach(({ event, sequence }) =>
          refreshLinks(event.threadId).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                requestCursor = sequence;
              }),
            ),
          ),
        ),
      ),
    ).pipe(
      // oxlint-disable-next-line t3code/no-unbounded-retry -- The scoped watcher resumes from its last request sequence after storage recovers.
      Effect.retry({ schedule: Schedule.spaced("5 seconds") }),
    ),
  );
  let cursor = latestSequence;
  yield* forkParked(
    Effect.suspend(() =>
      store.cleanupDeleted.pipe(
        Effect.andThen(
          sink.stream({ eventType: "thread.deleted", afterSequence: cursor }).pipe(
            Stream.runForEach(({ event, sequence }) => {
              if (event.type !== "thread.deleted") return Effect.void;
              const { threadId } = event;
              return store.deleteThread(threadId).pipe(
                Effect.tap(() => PubSub.publish(changes, threadId)),
                Effect.tap(() =>
                  Effect.sync(() => {
                    cursor = sequence;
                  }),
                ),
              );
            }),
          ),
        ),
      ),
    ).pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("Could not remove deleted thread's open asks.", { cause }),
      ),
      // oxlint-disable-next-line t3code/no-unbounded-retry -- Keep watching for deleted threads until the owning scope closes.
      Effect.retry({ schedule: Schedule.spaced("5 seconds") }),
    ),
  );

  return OpenDocket.of({
    open: changeAgent,
    update: changeAgent,
    resolve: changeAgent,
    draft,
    newDraftItems,
    act,
    listOpen,
    listClosed,
    origin,
    subscribe,
    subscribeReady,
  });
});

export const layer = Layer.effect(OpenDocket, make).pipe(
  Layer.provide(CommandReceiptStore.layerFromApplicationReceipts),
);
