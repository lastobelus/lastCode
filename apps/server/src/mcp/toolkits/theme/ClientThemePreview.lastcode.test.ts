import { expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ClientThemePreview,
  ClientThemePreviewOperation,
} from "@t3tools/contracts/clientThemePreview";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import type { McpInvocationScope } from "../../McpInvocationContext.ts";
import { makeClientThemePreview } from "./ClientThemePreview.ts";

const threadId = ThreadId.make("theme-qa");
const scope: McpInvocationScope = {
  environmentId: EnvironmentId.make("example"),
  capabilities: new Set(),
  issuedAt: 0,
  requestNamespace: "test",
  client: undefined,
  thread: {
    threadId,
    providerSessionId: "credential",
    providerInstanceId: ProviderInstanceId.make("provider"),
  },
};
const makeThemes = () => {
  let requestNumber = 0;
  return makeClientThemePreview(
    (_scope, connected) => Effect.succeed(connected.includes("owner") ? "owner" : undefined),
    Effect.sync(() => String(++requestNumber)),
  );
};
const css = "[data-chat-header] { border-bottom: 1px solid currentColor }";

it.effect("reads, previews, and clears only windows of the initiating session on this thread", () =>
  Effect.gen(function* () {
    const themes = makeThemes();
    const received = yield* Queue.unbounded<{
      view: string;
      operation: ClientThemePreviewOperation;
    }>();
    const connect = Effect.fnUntraced(function* (
      sessionId: string,
      viewId: string,
      target = threadId,
    ) {
      let applied: ClientThemePreview = null;
      const requests = yield* themes.watch(sessionId, { threadId: target, viewId });
      yield* Stream.runForEach(requests, ({ requestId, operation }) =>
        Effect.gen(function* () {
          if (operation._tag === "set") applied = operation.css;
          yield* Queue.offer(received, { view: viewId, operation });
          yield* themes.respond(sessionId, {
            requestId,
            snapshot: { current: "ocean", previewing: applied !== null },
          });
        }),
      ).pipe(Effect.forkScoped);
    });
    yield* connect("other-session", "unrelated");
    yield* connect("owner", "other-thread", ThreadId.make("another-thread"));
    expect(yield* themes.read(scope)).toEqual({ current: null, previewing: false });

    yield* connect("owner", "first");
    yield* connect("owner", "second");
    const expectBoth = (operation: ClientThemePreviewOperation) =>
      Effect.gen(function* () {
        const sent = yield* Queue.takeN(received, 2);
        expect(sent.toSorted((a, b) => a.view.localeCompare(b.view))).toEqual([
          { view: "first", operation },
          { view: "second", operation },
        ]);
      });

    expect(yield* themes.read(scope)).toEqual({ current: "ocean", previewing: false });
    yield* expectBoth({ _tag: "read" });
    yield* themes.set(scope, css, Effect.void);
    yield* expectBoth({ _tag: "set", css });
    expect(yield* themes.read(scope)).toEqual({ current: "ocean", previewing: true });
    yield* expectBoth({ _tag: "read" });
    yield* themes.set(scope, null, Effect.void);
    yield* expectBoth({ _tag: "set", css: null });
    expect(yield* themes.read(scope)).toEqual({ current: "ocean", previewing: false });
    yield* expectBoth({ _tag: "read" });
  }),
);

it.effect("refuses remote resources and rejects previews with no eligible window", () =>
  Effect.gen(function* () {
    const themes = makeThemes();
    const external = yield* Effect.flip(
      themes.set(scope, "@import 'https://example.com';", Effect.void),
    );
    expect(external.code).toBe("invalid_request");
    const unwatched = yield* Effect.flip(themes.set(scope, css, Effect.void));
    expect(unwatched.code).toBe("capability_denied");
  }),
);
