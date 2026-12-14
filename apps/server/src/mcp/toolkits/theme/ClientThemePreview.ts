import {
  OrchestratorMcpFailure,
  type ClientThemePreview as PreviewCss,
  type ClientThemePreviewOperation,
  type ClientThemePreviewRequest,
  type ClientThemePreviewResponse,
  type ClientThemeSnapshot,
  type MessageId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import { themeCssLoadsRemoteFiles } from "@t3tools/shared/themeCss";
import type * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import { callerLinkOrigin } from "../../linkOrigin.ts";
import { loadMcpCaller } from "../../McpCallerAttribution.ts";
import type { McpInvocationScope } from "../../McpInvocationContext.ts";
import * as ThreadReadBroker from "../../ThreadReadBroker.ts";
import type { RecordClientThemeTurnOrigin } from "./ClientThemeTurnOrigin.ts";

interface Origin {
  readonly sessionId: string;
  readonly viewId: string;
}

interface AcceptedRun {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly messageId: MessageId;
  readonly steers: ReadonlyArray<MessageId | null>;
}

interface Viewer extends Origin {
  readonly queue: Queue.Queue<ClientThemePreviewRequest, Cause.Done>;
}

interface ClientThemePreviewService {
  readonly origin: (
    sessionId: string,
    viewId: string | undefined,
    messageId: MessageId | undefined,
  ) => RecordClientThemeTurnOrigin;
  readonly watch: (
    sessionId: string,
    input: { threadId: ThreadId; viewId: string },
  ) => Effect.Effect<Stream.Stream<ClientThemePreviewRequest>, never, Scope.Scope>;
  readonly respond: (
    sessionId: string,
    response: ClientThemePreviewResponse,
  ) => Effect.Effect<void>;
  readonly read: (
    scope: McpInvocationScope,
  ) => Effect.Effect<{ current: string | null; previewing: boolean }>;
  readonly set: <R>(
    scope: McpInvocationScope,
    css: PreviewCss,
    check: Effect.Effect<unknown, OrchestratorMcpFailure, R>,
  ) => Effect.Effect<void, OrchestratorMcpFailure, R>;
}

const previewUnavailable = () =>
  new OrchestratorMcpFailure({
    code: "capability_denied",
    message:
      "A theme preview needs exactly one web or desktop window for this turn's input, with the thread still open in that window.",
  });

export class ClientThemePreview extends Context.Reference<ClientThemePreviewService>(
  "t3/mcp/toolkits/theme/ClientThemePreview",
  {
    defaultValue: () => ({
      origin: () => () => Effect.void,
      watch: () => Effect.succeed(Stream.empty),
      respond: () => Effect.void,
      read: () => Effect.succeed({ current: null, previewing: false }),
      set: () => Effect.fail(previewUnavailable()),
    }),
  },
) {}

const originKey = (threadId: ThreadId, messageId: MessageId) =>
  JSON.stringify([threadId, messageId]);
const viewerKey = (threadId: ThreadId, origin: Origin) =>
  JSON.stringify([threadId, origin.sessionId, origin.viewId]);

export function makeClientThemePreview(
  loadRun: (scope: McpInvocationScope) => Effect.Effect<AcceptedRun | undefined>,
  canUseSession: (run: AcceptedRun, sessionId: string) => Effect.Effect<boolean>,
  requestId: Effect.Effect<string>,
): ClientThemePreviewService {
  const origins = new Map<string, Origin>();
  const viewers = new Map<string, Viewer>();
  const viewerWaiters = new Map<string, Set<(viewer: Viewer) => void>>();
  const pending = new Map<
    string,
    {
      readonly viewer: Viewer;
      readonly result: Deferred.Deferred<ClientThemeSnapshot | null>;
    }
  >();

  const origin: ClientThemePreviewService["origin"] = (sessionId, viewId, messageId) => (events) =>
    Effect.sync(() => {
      if (viewId === undefined || messageId === undefined) return;
      const message = events.find(
        ({ event }) =>
          event.type === "message.updated" &&
          event.payload.id === messageId &&
          event.payload.role === "user",
      );
      if (message === undefined) return;
      const key = originKey(message.event.threadId, messageId);
      if (origins.has(key)) return;
      // Only recent inputs can have a window still waiting to show their preview.
      const oldest = origins.keys().next();
      if (origins.size >= 1024 && !oldest.done) origins.delete(oldest.value);
      origins.set(key, { sessionId, viewId });
    });

  const watch: ClientThemePreviewService["watch"] = Effect.fn("ClientThemePreview.watch")(
    function* (sessionId, { threadId, viewId }) {
      const queue = yield* Queue.unbounded<ClientThemePreviewRequest, Cause.Done>();
      const viewer = { sessionId, viewId, queue };
      const key = viewerKey(threadId, viewer);
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          viewers.set(key, viewer);
          const waiters = viewerWaiters.get(key);
          viewerWaiters.delete(key);
          for (const ready of waiters ?? []) ready(viewer);
        }),
        () =>
          Effect.gen(function* () {
            if (viewers.get(key) === viewer) viewers.delete(key);
            for (const entry of pending.values()) {
              if (entry.viewer === viewer) yield* Deferred.succeed(entry.result, null);
            }
            yield* Queue.end(queue);
          }),
      );
      return Stream.fromQueue(queue);
    },
  );

  const respond = Effect.fn("ClientThemePreview.respond")(function* (
    sessionId: string,
    { requestId, snapshot }: ClientThemePreviewResponse,
  ) {
    const entry = pending.get(requestId);
    if (entry?.viewer.sessionId === sessionId) yield* Deferred.succeed(entry.result, snapshot);
  });

  // The initial side-chat turn is accepted before its pane can mount.
  const awaitViewer = (key: string) =>
    Effect.callback<Viewer>((resume) => {
      const existing = viewers.get(key);
      if (existing !== undefined) {
        resume(Effect.succeed(existing));
        return;
      }
      const waiters = viewerWaiters.get(key) ?? new Set<(viewer: Viewer) => void>();
      const ready = (viewer: Viewer) => resume(Effect.succeed(viewer));
      waiters.add(ready);
      viewerWaiters.set(key, waiters);
      return Effect.sync(() => {
        waiters.delete(ready);
        if (waiters.size === 0 && viewerWaiters.get(key) === waiters) viewerWaiters.delete(key);
      });
    });

  const request = Effect.fn("ClientThemePreview.request")(function* <R>(
    scope: McpInvocationScope,
    operation: ClientThemePreviewOperation,
    check: Effect.Effect<unknown, OrchestratorMcpFailure, R>,
  ) {
    const run = yield* loadRun(scope);
    const origin =
      run === undefined ? undefined : origins.get(originKey(run.threadId, run.messageId));
    if (run === undefined || origin === undefined || !(yield* canUseSession(run, origin.sessionId)))
      return null;
    // An accepted steer can still be waiting for delivery. Only act when every user input
    // in the run points to the same window, regardless of which input the model saw.
    if (
      run.steers.some((messageId) => {
        const steer =
          messageId === null ? undefined : origins.get(originKey(run.threadId, messageId));
        return steer?.viewId !== origin.viewId || steer.sessionId !== origin.sessionId;
      })
    )
      return null;
    yield* check;
    return yield* Effect.gen(function* () {
      const viewer = yield* awaitViewer(viewerKey(run.threadId, origin));
      const id = yield* requestId;
      const result = yield* Deferred.make<ClientThemeSnapshot | null>();
      pending.set(id, { viewer, result });
      return yield* Queue.offer(viewer.queue, { requestId: id, operation }).pipe(
        Effect.andThen(Deferred.await(result)),
        Effect.ensuring(
          Effect.sync(() => {
            pending.delete(id);
          }),
        ),
      );
    }).pipe(Effect.timeoutOrElse({ duration: "5 seconds", orElse: () => Effect.succeed(null) }));
  });

  const read = Effect.fn("ClientThemePreview.read")(function* (scope: McpInvocationScope) {
    const snapshot = yield* request(scope, { _tag: "read" }, Effect.void).pipe(
      Effect.orElseSucceed(() => null),
    );
    return snapshot ?? { current: null, previewing: false };
  });

  const set = Effect.fn("ClientThemePreview.set")(function* <R>(
    scope: McpInvocationScope,
    css: PreviewCss,
    check: Effect.Effect<unknown, OrchestratorMcpFailure, R>,
  ) {
    if (css !== null && themeCssLoadsRemoteFiles(css)) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "Theme preview CSS cannot load remote files.",
      });
    }
    if ((yield* request(scope, { _tag: "set", css }, check)) === null) {
      return yield* previewUnavailable();
    }
  });
  return { origin, watch, respond, read, set };
}

export const layer = Layer.effect(
  ClientThemePreview,
  Effect.gen(function* () {
    const broker = yield* ThreadReadBroker.ThreadReadBroker;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const random = yield* SecureRandom.SecureRandom;
    return makeClientThemePreview(
      Effect.fn("ClientThemePreview.loadRun")(
        function* (scope) {
          if (scope.thread === undefined || scope.client !== undefined) return undefined;
          const caller = yield* loadMcpCaller(scope.thread, threads.getThreadRecords);
          const run = caller.invocationRun;
          if (run === undefined || callerLinkOrigin({ scope, caller: caller.thread }))
            return undefined;
          const { turnItems } = yield* threads.getThreadRecords(run.threadId, ["turnItems"], {
            turnItemRunId: run.id,
            turnItemTypes: ["user_message"],
          });
          const steers = turnItems.flatMap<MessageId | null>((item) => {
            if (item.type !== "user_message" || item.createdBy !== "user") return [];
            if (item.inputIntent === "promoted_queued_to_steer") return [null];
            return item.inputIntent === "steer" ? [item.messageId] : [];
          });
          return { threadId: run.threadId, runId: run.id, messageId: run.userMessageId, steers };
        },
        Effect.orElseSucceed(() => undefined),
      ),
      (run, sessionId) =>
        broker.initiatingSessions(run.threadId, run.runId, [sessionId]).pipe(
          Effect.map((sessions) => sessions.includes(sessionId)),
          Effect.orElseSucceed(() => false),
        ),
      random.uuidV4(),
    );
  }),
);
