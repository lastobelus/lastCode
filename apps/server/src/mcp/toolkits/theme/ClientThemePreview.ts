import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type {
  ClientThemePreview as PreviewCss,
  ClientThemePreviewOperation,
  ClientThemePreviewRequest,
  ClientThemePreviewResponse,
  ClientThemeSnapshot,
} from "@t3tools/contracts/clientThemePreview";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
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

interface Viewer {
  readonly sessionId: string;
  readonly queue: Queue.Queue<ClientThemePreviewRequest, Cause.Done>;
}

interface ClientThemePreviewService {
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
      "A theme preview needs a window of the client that started this turn with this thread open.",
  });

export class ClientThemePreview extends Context.Reference<ClientThemePreviewService>(
  "t3/mcp/toolkits/theme/ClientThemePreview",
  {
    defaultValue: () => ({
      watch: () => Effect.succeed(Stream.empty),
      respond: () => Effect.void,
      read: () => Effect.succeed({ current: null, previewing: false }),
      set: () => Effect.fail(previewUnavailable()),
    }),
  },
) {}

export function makeClientThemePreview(
  initiatingSession: (
    scope: McpInvocationScope,
    connected: ReadonlyArray<string>,
  ) => Effect.Effect<string | undefined>,
  requestId: Effect.Effect<string>,
): ClientThemePreviewService {
  const viewers = new Map<ThreadId, Set<Viewer>>();
  const pending = new Map<
    string,
    { readonly sessionId: string; readonly result: Deferred.Deferred<ClientThemeSnapshot> }
  >();

  const watch: ClientThemePreviewService["watch"] = Effect.fn("ClientThemePreview.watch")(
    function* (sessionId, { threadId }) {
      const queue = yield* Queue.unbounded<ClientThemePreviewRequest, Cause.Done>();
      const viewer = { sessionId, queue };
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const active = viewers.get(threadId) ?? new Set<Viewer>();
          active.add(viewer);
          viewers.set(threadId, active);
          return active;
        }),
        (active) =>
          Effect.gen(function* () {
            active.delete(viewer);
            if (active.size === 0) viewers.delete(threadId);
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
    if (snapshot !== null && entry?.sessionId === sessionId)
      yield* Deferred.succeed(entry.result, snapshot);
  });

  const request = Effect.fn("ClientThemePreview.request")(function* <R>(
    scope: McpInvocationScope,
    operation: ClientThemePreviewOperation,
    check: Effect.Effect<unknown, OrchestratorMcpFailure, R>,
  ) {
    if (scope.thread === undefined || scope.client !== undefined) return null;
    const { threadId } = scope.thread;
    const active = viewers.get(threadId);
    if (active === undefined) return null;
    const sessionId = yield* initiatingSession(
      scope,
      [...active].map((viewer) => viewer.sessionId),
    );
    if (sessionId === undefined) return null;
    yield* check;

    const targets = [...(viewers.get(threadId) ?? [])].filter(
      (viewer) => viewer.sessionId === sessionId,
    );
    if (targets.length === 0) return null;
    const id = yield* requestId;
    const result = yield* Deferred.make<ClientThemeSnapshot>();
    pending.set(id, { sessionId, result });
    return yield* Effect.forEach(targets, ({ queue }) =>
      Queue.offer(queue, { requestId: id, operation }),
    ).pipe(
      Effect.andThen(Deferred.await(result)),
      Effect.timeoutOrElse({ duration: "5 seconds", orElse: () => Effect.succeed(null) }),
      Effect.ensuring(
        Effect.sync(() => {
          pending.delete(id);
        }),
      ),
    );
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
  return { watch, respond, read, set };
}

export const layer = Layer.effect(
  ClientThemePreview,
  Effect.gen(function* () {
    const broker = yield* ThreadReadBroker.ThreadReadBroker;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const random = yield* SecureRandom.SecureRandom;
    return makeClientThemePreview(
      Effect.fn("ClientThemePreview.initiatingSession")(
        function* (scope, connected) {
          if (scope.thread === undefined) return undefined;
          const caller = yield* loadMcpCaller(scope.thread, threads.getThreadRecords);
          if (
            caller.invocationRun === undefined ||
            callerLinkOrigin({ scope, caller: caller.thread })
          )
            return undefined;
          return yield* broker.initiatingSession(
            caller.thread.id,
            caller.invocationRun.id,
            connected,
          );
        },
        Effect.orElseSucceed(() => undefined),
      ),
      random.uuidV4(),
    );
  }),
);
