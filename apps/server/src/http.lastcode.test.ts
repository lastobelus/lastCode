import { expect, it, describe } from "@effect/vitest";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { assetFileResponse, layerBrowserApiCors } from "./http.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Context from "effect/Context";
import * as HttpRouter from "effect/http/HttpRouter";
import * as ServerConfig from "./config.ts";

const layerFileResponse = Layer.mergeAll(
  NodeHttpPlatform.layer,
  NodeServices.layer,
  NodeCrypto.layerDigest,
);

it.effect("keeps attachment media out of the cache once its signed URL expires", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-attachment-media-" });
    const filePath = path.join(directory, "audio.wav");
    yield* fs.writeFileString(filePath, "RIFF");
    const canonicalPath = yield* fs.realPath(filePath);
    const response = HttpServerResponse.toWeb(
      yield* assetFileResponse({ path: canonicalPath, mimeType: "audio/wav" }),
    );
    expect(response.headers.get("cache-control")).toBe("private, no-store, no-transform");
    expect(response.headers.get("accept-ranges")).toBe("bytes");
  }).pipe(Effect.provide(layerFileResponse)),
);

describe("desktop renderer CORS", () => {
  const makeDevHandler = () => {
    const configLayer = Layer.effect(
      ServerConfig.ServerConfig,
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        return { ...config, devUrl: new URL("http://localhost:5173") };
      }),
    ).pipe(
      Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "http-desktop-cors-test-" })),
    );
    const routeLayer = Layer.effectDiscard(
      Effect.gen(function* () {
        const router = yield* HttpRouter.HttpRouter;
        yield* router.add("GET", "/api/environment", HttpServerResponse.text("ok"));
      }),
    );
    return HttpRouter.toWebHandler(
      Layer.merge(routeLayer, layerBrowserApiCors).pipe(
        Layer.provide(configLayer),
        Layer.provide(NodeServices.layer),
      ),
      { disableLogger: true },
    );
  };

  it.each(["t3code://app", "t3code-dev://app", "lastcode://app", "lastcode-dev://app"])(
    "permits credentialed browser negotiation from %s",
    async (origin) => {
      const { handler, dispose } = makeDevHandler();
      try {
        const preflight = await handler(
          new Request("https://dev.example/api/environment", {
            method: "OPTIONS",
            headers: {
              origin,
              "access-control-request-method": "GET",
              "access-control-request-headers": "authorization, dpop",
            },
          }),
          Context.empty(),
        );
        expect(preflight.status).toBe(204);
        expect(preflight.headers.get("access-control-allow-origin")).toBe(origin);
        expect(preflight.headers.get("access-control-allow-credentials")).toBe("true");
        const response = await handler(
          new Request("https://dev.example/api/environment", { headers: { origin } }),
          Context.empty(),
        );
        expect(response.status).toBe(200);
        expect(response.headers.get("access-control-allow-origin")).toBe(origin);
        expect(response.headers.get("access-control-allow-credentials")).toBe("true");
      } finally {
        await dispose();
      }
    },
  );

  it.each([
    "https://hostile.example",
    "lastcode-dev://hostile",
    "lastcode://app.hostile.example",
    "t3code-dev://app.hostile.example",
  ])("does not grant browser access to %s", async (origin) => {
    const { handler, dispose } = makeDevHandler();
    try {
      for (const method of ["OPTIONS", "GET"]) {
        const response = await handler(
          new Request("https://dev.example/api/environment", {
            method,
            headers: {
              origin,
              ...(method === "OPTIONS" ? { "access-control-request-method": "GET" } : {}),
            },
          }),
          Context.empty(),
        );
        expect(response.headers.get("access-control-allow-origin")).toBeNull();
      }
    } finally {
      await dispose();
    }
  });
});
