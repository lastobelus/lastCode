import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type ClientThemePreview,
  type OrchestrationV2StoredEvent,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import type { McpInvocationScope } from "../../McpInvocationContext.ts";
import { makeClientThemePreview } from "./ClientThemePreview.ts";

const threadId = ThreadId.make("theme-qa");
const runId = RunId.make("run");
const messageId = MessageId.make("input");
const providerInstanceId = ProviderInstanceId.make("provider");
const at = DateTime.makeUnsafe(0);
const scope: McpInvocationScope = {
  environmentId: EnvironmentId.make("example"),
  capabilities: new Set(),
  issuedAt: 0,
  requestNamespace: "test",
  client: undefined,
  thread: { threadId, providerSessionId: "credential", providerInstanceId },
};
const accepted: OrchestrationV2StoredEvent = {
  sequence: 1,
  commandId: null,
  event: {
    id: EventId.make("user-input"),
    type: "message.updated",
    threadId,
    occurredAt: at,
    payload: {
      id: messageId,
      threadId,
      runId,
      nodeId: null,
      role: "user",
      createdBy: "user",
      creationSource: "web",
      text: "Preview a button",
      attachments: [],
      streaming: false,
      createdAt: at,
      updatedAt: at,
    },
  },
};

const makeThemes = (steers: ReadonlyArray<MessageId | null> = []) => {
  let requestNumber = 0;
  return makeClientThemePreview(
    () => Effect.succeed({ threadId, runId, messageId, steers }),
    (_run, sessionId) => Effect.succeed(sessionId === "owner"),
    Effect.sync(() => String(++requestNumber)),
  );
};
const css = "[data-chat-header] { border-bottom: 1px solid currentColor }";

it.effect("reads and changes only the exact window that sent the accepted input", () =>
  Effect.gen(function* () {
    const themes = makeThemes();
    const sibling = yield* themes.watch("owner", { threadId, viewId: "sibling" });
    yield* Stream.runForEach(sibling, () => Effect.die("A sibling tab received the preview")).pipe(
      Effect.forkScoped,
    );
    expect(yield* themes.read(scope)).toEqual({ current: null, previewing: false });

    yield* themes.origin("owner", "sender", messageId)([accepted]);
    yield* Effect.scoped(
      Effect.gen(function* () {
        let applied: ClientThemePreview = null;
        const viewer = yield* themes.watch("owner", { threadId, viewId: "sender" });
        yield* Stream.runForEach(viewer, ({ requestId, operation }) =>
          Effect.suspend(() => {
            if (operation._tag === "set") applied = operation.css;
            return themes.respond("owner", {
              requestId,
              snapshot: { current: "ocean", previewing: applied !== null },
            });
          }),
        ).pipe(Effect.forkScoped);
        expect(yield* themes.read(scope)).toEqual({ current: "ocean", previewing: false });
        yield* themes.set(scope, css, Effect.void);
        expect(applied).toBe(css);
        expect(yield* themes.read(scope)).toEqual({ current: "ocean", previewing: true });
        yield* themes.set(scope, null, Effect.void);
        expect(applied).toBe(null);
      }),
    );
    const read = yield* themes.read(scope).pipe(Effect.forkScoped);
    const set = yield* Effect.flip(themes.set(scope, css, Effect.void)).pipe(Effect.forkScoped);
    yield* TestClock.adjust("5 seconds");
    expect(yield* Fiber.join(read)).toEqual({ current: null, previewing: false });
    const rejected = yield* Fiber.join(set);
    expect(rejected.code).toBe("capability_denied");
  }),
);

it.effect("withholds the palette and preview after a steer from a second window", () =>
  Effect.gen(function* () {
    const steerId = MessageId.make("steer");
    if (accepted.event.type !== "message.updated") throw new Error("Expected a message fixture");
    const steer = {
      ...accepted,
      event: { ...accepted.event, payload: { ...accepted.event.payload, id: steerId } },
    };
    const steers: Array<MessageId> = [];
    const themes = makeThemes(steers);
    yield* themes.origin("owner", "sender", messageId)([accepted]);
    const sender = yield* themes.watch("owner", { threadId, viewId: "sender" });
    yield* Stream.runForEach(sender, ({ requestId }) =>
      themes.respond("owner", { requestId, snapshot: { current: "ocean", previewing: false } }),
    ).pipe(Effect.forkScoped);
    const sibling = yield* themes.watch("owner", { threadId, viewId: "sibling" });
    yield* Stream.runForEach(sibling, () => Effect.die("A sibling window received a request")).pipe(
      Effect.forkScoped,
    );
    expect(yield* themes.read(scope)).toEqual({ current: "ocean", previewing: false });

    yield* themes.origin("owner", "sibling", steerId)([steer]);
    steers.push(steerId);
    expect(yield* themes.read(scope)).toEqual({ current: null, previewing: false });
    const rejected = yield* Effect.flip(themes.set(scope, css, Effect.void));
    expect(rejected.code).toBe("capability_denied");
  }),
);

it.effect("waits for the initiating window to show a newly started conversation", () =>
  Effect.gen(function* () {
    const themes = makeThemes();
    yield* themes.origin("owner", "sender", messageId)([accepted]);
    const applying = yield* Deferred.make<void>();
    const send = yield* themes
      .set(scope, css, Deferred.succeed(applying, undefined))
      .pipe(Effect.forkScoped);
    yield* Deferred.await(applying);
    yield* TestClock.adjust("1 second");

    const viewer = yield* themes.watch("owner", { threadId, viewId: "sender" });
    yield* Stream.runForEach(viewer, ({ requestId, operation }) =>
      Effect.suspend(() => {
        expect(operation).toEqual({ _tag: "set", css });
        return themes.respond("owner", {
          requestId,
          snapshot: { current: "ocean", previewing: true },
        });
      }),
    ).pipe(Effect.forkScoped);
    yield* Fiber.join(send);
  }),
);

it.effect("refuses fetches and associates only committed user input with a window", () =>
  Effect.gen(function* () {
    const themes = makeThemes();
    const rejected = yield* Effect.flip(
      themes.set(scope, "@import 'https://example.com';", Effect.void),
    );
    expect(rejected.code).toBe("invalid_request");
    yield* themes.origin("owner", "sender", messageId)([]);
    const viewer = yield* themes.watch("owner", { threadId, viewId: "sender" });
    yield* Stream.runForEach(viewer, () => Effect.die("An unaccepted input has no preview")).pipe(
      Effect.forkScoped,
    );
    expect(yield* themes.read(scope)).toEqual({ current: null, previewing: false });
  }),
);
