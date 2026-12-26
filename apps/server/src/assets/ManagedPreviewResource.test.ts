import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as PreviewHosting from "../preview/Hosting.ts";
import { managedPreviewResourceResponse } from "./ManagedPreviewResource.ts";

it.effect("returns the private, empty 502 response when the preview listener fails", () => {
  const lease: PreviewHosting.PreviewHostingLease = {
    id: "lease-media",
    threadId: "thread-1",
    terminalId: "terminal-media",
    command: "serve .",
    cwd: "/workspace",
    worktreePath: null,
    url: "http://127.0.0.1:5173/app",
    status: "sleeping",
    handedOffAt: "2026-10-01T00:00:00.000Z",
    expiresAt: "2026-10-02T00:00:00.000Z",
  };
  return Effect.gen(function* () {
    const response = HttpServerResponse.toWeb(
      yield* managedPreviewResourceResponse(
        { threadId: lease.threadId, leaseId: lease.id, url: new URL("/clip.mp4", lease.url).href },
        {},
      ),
    );
    expect(response.status).toBe(502);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(yield* Effect.promise(() => response.text())).toBe("");
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.mock(PreviewHosting.PreviewHosting)({
          list: () => Effect.succeed([lease]),
          setActivity: () => Effect.void,
          recover: () => Effect.succeed(lease),
        }),
        FetchHttpClient.layer,
      ),
    ),
    Effect.provideService(FetchHttpClient.Fetch, () =>
      Promise.reject(new Error("Listener closed")),
    ),
  );
});
