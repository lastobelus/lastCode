import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import type { McpInvocationScope } from "../../McpInvocationContext.ts";
import { makeClientThemePreview } from "./ClientThemePreview.ts";

const threadId = ThreadId.make("theme-qa");
const providerInstanceId = ProviderInstanceId.make("provider");
const scope: McpInvocationScope = {
  environmentId: EnvironmentId.make("example"),
  capabilities: new Set(),
  issuedAt: 0,
  requestNamespace: "test",
  client: undefined,
  thread: { threadId, providerSessionId: "credential", providerInstanceId },
};
const makeThemes = () =>
  makeClientThemePreview((_scope, connected) =>
    Effect.succeed(connected.filter((id) => id === "owner")),
  );

it.effect("reports the initiating client's palette and clears only its preview", () =>
  Effect.gen(function* () {
    const themes = makeThemes();
    const css = "[data-chat-header] { border-bottom: 1px solid currentColor }";
    const other = yield* Stream.toPull(
      themes.watch("another-client", { threadId, current: "iris" }),
    );
    expect(yield* other).toEqual([{ css: null }]);
    expect(yield* themes.read(scope)).toEqual({ current: null, previewing: false });
    yield* Effect.scoped(
      Effect.gen(function* () {
        const owner = yield* Stream.toPull(themes.watch("owner", { threadId, current: "ocean" }));
        expect(yield* owner).toEqual([{ css: null }]);
        expect(yield* themes.read(scope)).toEqual({ current: "ocean", previewing: false });
        yield* themes.set(scope, css, Effect.void);
        expect(yield* owner).toEqual([{ css }]);
        expect(yield* themes.read(scope)).toEqual({ current: "ocean", previewing: true });
        yield* themes.set(scope, null, Effect.void);
        expect(yield* owner).toEqual([{ css: null }]);
        expect(yield* themes.read(scope)).toEqual({ current: "ocean", previewing: false });
      }),
    );
    expect(yield* themes.read(scope)).toEqual({ current: null, previewing: false });
  }),
);

it.effect("refuses ambiguous views and CSS that fetches files", () =>
  Effect.gen(function* () {
    const themes = makeThemes();
    const owner = yield* Stream.toPull(themes.watch("owner", { threadId, current: "ocean" }));
    expect(yield* owner).toEqual([{ css: null }]);
    const rejected = yield* Effect.flip(
      themes.set(scope, "@import 'https://example.com';", Effect.void),
    );
    expect(rejected.code).toBe("invalid_request");
    const secondTab = yield* Stream.toPull(themes.watch("owner", { threadId, current: "ocean" }));
    expect(yield* secondTab).toEqual([{ css: null }]);
    const ambiguous = yield* Effect.flip(themes.set(scope, "body { color: inherit }", Effect.void));
    expect(ambiguous.code).toBe("capability_denied");
    expect(yield* themes.read(scope)).toEqual({ current: null, previewing: false });
  }),
);
