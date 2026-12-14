import {
  OrchestratorMcpFailure,
  type ClientThemePreview as PreviewCss,
  type ThreadId,
} from "@t3tools/contracts";
import { themeCssLoadsRemoteFiles } from "@t3tools/shared/themeCss";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import { callerLinkOrigin } from "../../linkOrigin.ts";
import { loadMcpCaller } from "../../McpCallerAttribution.ts";
import type { McpInvocationScope } from "../../McpInvocationContext.ts";
import * as ThreadReadBroker from "../../ThreadReadBroker.ts";

interface Viewer {
  readonly sessionId: string;
  readonly current: string;
  readonly preview: SubscriptionRef.SubscriptionRef<PreviewCss>;
}

interface ClientThemePreviewService {
  readonly watch: (
    sessionId: string,
    input: { threadId: ThreadId; current: string },
  ) => Stream.Stream<{ css: PreviewCss }>;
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
      "A theme preview needs this thread open in one tab of the web or desktop client that started the turn.",
  });

export class ClientThemePreview extends Context.Reference<ClientThemePreviewService>(
  "t3/mcp/toolkits/theme/ClientThemePreview",
  {
    defaultValue: () => ({
      watch: () => Stream.succeed({ css: null }),
      read: () => Effect.succeed({ current: null, previewing: false }),
      set: () => Effect.fail(previewUnavailable()),
    }),
  },
) {}

export function makeClientThemePreview(
  initiatingSessions: (
    scope: McpInvocationScope,
    connected: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyArray<string>, OrchestratorMcpFailure>,
): ClientThemePreviewService {
  const viewers = new Map<ThreadId, Set<Viewer>>();

  const watch: ClientThemePreviewService["watch"] = (sessionId, { threadId, current }) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const preview = yield* SubscriptionRef.make<PreviewCss>(null);
        const viewer = { sessionId, current, preview };
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            const active = viewers.get(threadId) ?? new Set<Viewer>();
            active.add(viewer);
            viewers.set(threadId, active);
          }),
          () =>
            Effect.sync(() => {
              const active = viewers.get(threadId);
              active?.delete(viewer);
              if (active?.size === 0) viewers.delete(threadId);
            }),
        );
        return SubscriptionRef.changes(preview).pipe(Stream.map((css) => ({ css })));
      }),
    );

  const find = Effect.fn("ClientThemePreview.find")(
    function* (scope: McpInvocationScope) {
      if (scope.thread === undefined || scope.client !== undefined) return undefined;
      const active = viewers.get(scope.thread.threadId);
      if (active === undefined || active.size === 0) return undefined;
      const sessionIds = yield* initiatingSessions(
        scope,
        [...active].map((viewer) => viewer.sessionId),
      );
      const eligible = [...(viewers.get(scope.thread.threadId) ?? [])].filter((viewer) =>
        sessionIds.includes(viewer.sessionId),
      );
      // A session open in multiple tabs needs an unambiguous target.
      return eligible.length === 1 ? eligible[0] : undefined;
    },
    Effect.orElseSucceed(() => undefined),
  );

  const read = Effect.fn("ClientThemePreview.read")(function* (scope: McpInvocationScope) {
    const viewer = yield* find(scope);
    if (viewer === undefined) return { current: null, previewing: false };
    return {
      current: viewer.current,
      previewing: (yield* SubscriptionRef.get(viewer.preview)) !== null,
    };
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
    const viewer = yield* find(scope);
    yield* check;
    if (
      scope.thread === undefined ||
      viewer === undefined ||
      !viewers.get(scope.thread.threadId)?.has(viewer)
    ) {
      return yield* previewUnavailable();
    }
    yield* SubscriptionRef.set(viewer.preview, css);
  });

  return { watch, read, set };
}

export const layer = Layer.effect(
  ClientThemePreview,
  Effect.gen(function* () {
    const broker = yield* ThreadReadBroker.ThreadReadBroker;
    const threads = yield* ThreadManagement.ThreadManagementService;
    return makeClientThemePreview(
      Effect.fn("ClientThemePreview.initiatingSessions")(
        function* (scope, connected) {
          if (scope.thread === undefined) return [];
          const caller = yield* loadMcpCaller(scope.thread, threads.getThreadRecords);
          if (
            caller.invocationRun === undefined ||
            callerLinkOrigin({ scope, caller: caller.thread })
          )
            return [];
          return yield* broker.initiatingSessions(
            caller.thread.id,
            caller.invocationRun.id,
            connected,
          );
        },
        Effect.orElseSucceed(() => []),
      ),
    );
  }),
);
