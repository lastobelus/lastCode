// oxlint-disable effecttsgo/node-builtin-import -- Scoped loopback fixture and optional test browser executable.
import * as NodeHttp from "node:http";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { PreviewTabId } from "@t3tools/contracts/preview";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  PreviewAutomationSnapshot,
  PreviewAutomationStatus,
} from "@t3tools/contracts/previewAutomation";
import * as Effect from "effect/Effect";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccessTestkit from "../mcp/McpToolAccess.testkit.ts";
import * as PublishedDocumentPreview from "./PublishedDocumentPreview.ts";
import * as Clock from "effect/Clock";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import { chromium } from "playwright-core";
import { afterEach, beforeEach, expect, vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Broker from "../mcp/PreviewAutomationBroker.ts";
import * as DesktopChannel from "./DesktopBrowserChannel.ts";
import * as Hosting from "./Hosting.ts";
import * as Manager from "./Manager.ts";
import * as PreviewAgentActivity from "./PreviewAgentActivity.ts";
import * as PreviewBrowser from "./PreviewBrowser.ts";
import * as ServerBrowser from "./ServerBrowser.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as AssetSigner from "../assets/AssetSigner.ts";

const scope = {
  environmentId: EnvironmentId.make("environment-browser-test"),
  thread: {
    threadId: ThreadId.make("environment-browser-thread"),
    providerSessionId: "agent-a",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  requestNamespace: "environment-browser-test",
  capabilities: new Set(["preview"] as const),
  issuedAt: 1,
};

const platform = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-environment-browser-",
}).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));
const desktop = Layer.effect(
  DesktopChannel.DesktopBrowserChannel,
  Effect.gen(function* () {
    const channel = yield* DesktopChannel.DesktopBrowserChannel;
    return {
      ...channel,
      available: true,
      // A connected desktop must not be consulted for this explicit server page.
      getProfiles: () => Effect.die("Unexpected desktop catalogue request"),
      resolveUrl: () => Effect.die("Unexpected desktop URL resolution"),
      createRoot: () => Effect.die("Unexpected native root creation"),
    };
  }),
).pipe(Layer.provide(DesktopChannel.layer.pipe(Layer.provide(platform))));
const executable = process.env.T3CODE_TEST_BROWSER_EXECUTABLE ?? chromium.executablePath();
const launch = chromium.launch.bind(chromium);
let hostingPreparation: Hosting.PreviewHosting["Service"]["prepareNavigation"] = () =>
  Effect.succeed({ managed: false });
beforeEach(() => {
  hostingPreparation = () => Effect.succeed({ managed: false });
  // Match the other real-Chromium fixtures: Playwright's test binary and
  // default test sandbox policy. Production sandbox requirements are unchanged.
  vi.spyOn(chromium, "launch").mockImplementation((options) => {
    const launchOptions = { ...options, chromiumSandbox: false };
    const testExecutable = process.env.T3CODE_TEST_BROWSER_EXECUTABLE;
    if (testExecutable) launchOptions.executablePath = testExecutable;
    else delete launchOptions.executablePath;
    return launch(launchOptions);
  });
});
afterEach(() => vi.restoreAllMocks());
const baseDependencies = Layer.mergeAll(
  Broker.layer,
  PreviewAgentActivity.layer,
  Manager.layer,
  Layer.mock(ServerSecretStore.ServerSecretStore)({
    getOrCreateRandom: () => Effect.succeed(new Uint8Array(32).fill(7)),
  }),
  desktop,
  Layer.mock(Hosting.PreviewHosting)({
    setActivity: () => Effect.void,
    list: () => Effect.succeed([]),
    prepareNavigation: (input) => Effect.suspend(() => hostingPreparation(input)),
  }),
  Layer.succeed(ServerEnvironment.ServerEnvironment, {
    getEnvironmentId: Effect.succeed(scope.environmentId),
    getDescriptor: Effect.die("Unused descriptor"),
  }),
  Layer.succeed(PreviewBrowser.PreviewBrowser, {
    executable: Effect.succeed(executable),
    installed: Effect.succeedSome(executable),
  }),
).pipe(Layer.provideMerge(platform));
const dependencies = AssetSigner.layer.pipe(Layer.provideMerge(baseDependencies));
const layer = ServerBrowser.layer.pipe(Layer.provideMerge(dependencies));

it.live(
  "a returned app with a fragment reloads the document after a different observer restarts it",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        let run = "first";
        let requests = 0;
        const server = yield* Effect.acquireRelease(
          Effect.promise(async () => {
            const server = NodeHttp.createServer((_request, response) => {
              requests += 1;
              response.setHeader("Content-Type", "text/html");
              response.setHeader("Cache-Control", "no-store");
              response.end(`<!doctype html><title>${run}</title><input id="note" value="${run}">`);
            });
            await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
            return server;
          }),
          (server) =>
            Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))),
        );
        const address = server.address();
        if (address === null || typeof address === "string") throw new Error("Missing test port");
        const url = `http://127.0.0.1:${address.port}/return?mode=fixture#preview`;
        hostingPreparation = () => Effect.succeed({ managed: true, runId: run });
        const browser = yield* ServerBrowser.ServerBrowser;
        const broker = yield* Broker.PreviewAutomationBroker;
        yield* Effect.yieldNow;
        const opened = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          operation: "open",
          input: { browserHost: "environment", url, open: false },
        });
        const tabId = PreviewTabId.make(opened.tabId!);
        const attach = Effect.scoped(
          browser.attachViewer({
            threadId: scope.thread.threadId,
            tabId,
            canOperate: false,
            maxWidth: 800,
            maxHeight: 600,
            quality: 70,
          }),
        );
        yield* broker.invoke({
          scope,
          tabId,
          operation: "evaluate",
          input: { expression: 'document.querySelector("#note").value = "retained"' },
        });
        const before = requests;
        yield* attach;
        expect(requests).toBe(before);
        run = "second";
        yield* attach;
        const rendered = yield* broker.invoke({
          scope,
          tabId,
          operation: "evaluate",
          input: {
            expression: '({title:document.title,value:document.querySelector("#note").value})',
          },
        });
        expect(rendered).toEqual({ title: "second", value: "second" });
        expect(requests).toBe(before + 1);
      }),
    ).pipe(Effect.provide(layer)),
);

// quarantine: #692 Intermittent real-Chromium idle-recovery timeout; blocked await is unlocalized.
it.live.skip(
  "an environment page renders loopback, accepts input, and resumes after idle release",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const server = yield* Effect.acquireRelease(
          Effect.promise(async () => {
            const server = NodeHttp.createServer((_request, response) => {
              response.setHeader("Content-Type", "text/html");
              response.end(
                '<!doctype html><title>Environment fixture</title><h1>environment-browser-ready</h1><label>Note <input id="note"></label>',
              );
            });
            await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
            return server;
          }),
          (server) =>
            Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))),
        );
        const address = server.address();
        if (address === null || typeof address === "string") throw new Error("Missing test port");
        const url = `http://127.0.0.1:${address.port}/`;
        const browser = yield* ServerBrowser.ServerBrowser;
        const broker = yield* Broker.PreviewAutomationBroker;
        yield* Effect.yieldNow;
        const opened = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          operation: "open",
          input: { browserHost: "environment", url, open: false, reuseExistingTab: false },
        });
        expect(opened).toMatchObject({
          browserHost: "environment",
          profileId: "incognito",
          url,
          nativePresented: false,
          control: { owner: "agent", ownedByCaller: true },
        });
        const tabId = PreviewTabId.make(opened.tabId!);
        const snapshot = yield* broker.invoke<PreviewAutomationSnapshot>({
          scope,
          tabId,
          operation: "snapshot",
          input: { includeImage: true },
        });
        expect(snapshot.visibleText).toContain("environment-browser-ready");
        expect(snapshot.screenshot?.data).toBeTruthy();
        yield* Effect.scoped(
          Effect.gen(function* () {
            const viewer = yield* browser.attachViewer({
              threadId: scope.thread.threadId,
              tabId,
              canOperate: true,
              maxWidth: 800,
              maxHeight: 600,
              quality: 70,
            });
            const frame = yield* Queue.take(viewer.output).pipe(
              Effect.repeat({ until: (output) => output._tag === "frame" }),
            );
            if (frame._tag !== "frame") throw new Error("Missing frame");
            expect(frame.data.byteLength).toBeGreaterThan(100);
            yield* frame.ack;
            yield* broker.invoke({
              scope,
              tabId,
              operation: "click",
              input: { selector: "#note" },
            });
            yield* viewer.input({ type: "takeControl" });
            yield* viewer.input({ type: "text", text: "viewer input" });
            yield* viewer.input({ type: "releaseControl" });
            const value = yield* broker.invoke({
              scope,
              tabId,
              operation: "evaluate",
              input: { expression: 'document.querySelector("#note").value' },
            });
            expect(value).toBe("viewer input");
          }),
        );
        const manager = yield* Manager.PreviewManager;
        const saved = (yield* manager.list({ threadId: scope.thread.threadId })).sessions[0]!;
        expect(saved.navStatus).toMatchObject({ _tag: "Success", url });
        const initial = yield* Clock.currentTimeMillis;
        const clock = vi.spyOn(Date, "now").mockReturnValue(initial + 23 * 60 * 60_000);
        yield* Effect.addFinalizer(() => Effect.sync(() => clock.mockRestore()));
        yield* broker.invoke({
          scope: { ...scope, thread: { ...scope.thread, providerSessionId: "warm-sweep-agent" } },
          operation: "open",
          input: { browserHost: "environment", open: false, reuseExistingTab: false },
        });
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* browser.attachViewer({
              threadId: scope.thread.threadId,
              tabId,
              canOperate: true,
              maxWidth: 800,
              maxHeight: 600,
              quality: 70,
            });
            const retainedInput = yield* broker.invoke({
              scope,
              tabId,
              operation: "evaluate",
              input: { expression: 'document.querySelector("#note").value' },
            });
            expect(retainedInput).toBe("viewer input");
          }),
        );
        clock.mockReturnValue(initial + 49 * 60 * 60_000);
        yield* broker.invoke({
          scope: { ...scope, thread: { ...scope.thread, providerSessionId: "sweep-agent" } },
          operation: "open",
          input: { browserHost: "environment", open: false, reuseExistingTab: false },
        });
        expect((yield* manager.list({ threadId: scope.thread.threadId })).sessions).toContainEqual(
          saved,
        );
        expect(
          yield* broker.invoke<PreviewAutomationStatus>({ scope, operation: "status", input: {} }),
        ).toMatchObject({ available: false, tabId, url, browserHost: "environment" });
        const resumedViewer = yield* browser.attachViewer({
          threadId: scope.thread.threadId,
          tabId,
          canOperate: true,
          maxWidth: 800,
          maxHeight: 600,
          quality: 70,
        });
        const resumedFrame = yield* Queue.take(resumedViewer.output).pipe(
          Effect.repeat({ until: (output) => output._tag === "frame" }),
        );
        if (resumedFrame._tag !== "frame") throw new Error("Missing resumed frame");
        expect(resumedFrame.data.byteLength).toBeGreaterThan(100);
        yield* resumedFrame.ack;
        const resumedSnapshot = yield* broker.invoke<PreviewAutomationSnapshot>({
          scope,
          operation: "snapshot",
          input: { includeImage: true },
        });
        expect(resumedSnapshot.url).toBe(url);
        expect(resumedSnapshot.visibleText).toContain("environment-browser-ready");
        expect(resumedSnapshot.screenshot?.data).toBeTruthy();
      }),
    ).pipe(Effect.provide(layer)),
);

it.live.each([
  { target: "absent", timeoutMs: 1_000, budgetMax: 900 },
  { target: "disabled", timeoutMs: 1_000, budgetMax: 900 },
  { target: "absent", timeoutMs: undefined, budgetMax: 10_000 },
  { target: "hidden", timeoutMs: 30_000, budgetMax: 10_000 },
  { target: "ambiguous", timeoutMs: undefined, budgetMax: 10_000 },
])(
  "keeps the $target click diagnostic through the environment host (caller budget $timeoutMs)",
  ({ target, timeoutMs, budgetMax }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const server = yield* Effect.acquireRelease(
          Effect.promise(async () => {
            const server = NodeHttp.createServer((_request, response) => {
              response.setHeader("Content-Type", "text/html");
              response.end(
                target === "absent"
                  ? "<!doctype html><title>Missing target</title>"
                  : target === "ambiguous"
                    ? `<!doctype html>
                      <input type="password" value="fixture-dotted-secret">
                      <input type="password" value="AB">
                      <input value="fixture-field-value">
                      ${["A", "B", "C", "D", "E", "F", "G"]
                        .map(
                          (
                            row,
                          ) => `<div role="row" aria-label="Row ${row} fixture-dotted-secret key-AB1234">
                            <button class="submit" data-row="${row}" data-private="fixture-dom-attribute"
                              aria-label="${row === "D" ? "Archive " + "x".repeat(140) + " end-marker" : "Remove fixture-field-value"}"
                              onclick="this.dataset.clicked = 'yes'">Remove</button>
                          </div>`,
                        )
                        .join("")}
                      <button class="same" onclick="this.dataset.clicked = 'yes'">Remove</button>
                      <button class="same" onclick="this.dataset.clicked = 'yes'">Remove</button>`
                    : `<!doctype html><button class="submit" ${target === "hidden" ? "hidden" : "disabled"}>Submit</button>`,
              );
            });
            await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
            return server;
          }),
          (server) =>
            Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))),
        );
        const address = server.address();
        if (address === null || typeof address === "string") throw new Error("Missing test port");
        yield* ServerBrowser.ServerBrowser;
        const broker = yield* Broker.PreviewAutomationBroker;
        yield* Effect.yieldNow;
        const opened = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          operation: "open",
          input: {
            browserHost: "environment",
            url: `http://127.0.0.1:${address.port}/`,
            open: false,
            reuseExistingTab: false,
          },
        });
        const tabId = PreviewTabId.make(opened.tabId!);
        const before =
          target === "ambiguous"
            ? yield* broker.invoke<PreviewAutomationSnapshot>({
                scope,
                tabId,
                operation: "snapshot",
                input: { includeImage: false },
              })
            : undefined;
        const mcp = yield* McpServer.McpServer;
        const result = yield* mcp
          .callTool({
            name: "preview_act",
            arguments: {
              action: "click",
              tabId: opened.tabId,
              selector: ".submit",
              ...(timeoutMs === undefined ? {} : { timeoutMs }),
            },
          })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
            Effect.provideService(
              McpSchema.McpServerClient,
              McpSchema.McpServerClient.of({
                clientId: 1,
                clientCapabilities: {},
                clientInfo: { name: "test", version: "1" },
                protocolVersion: "2025-06-18",
                initializePayload: {
                  protocolVersion: "2025-06-18",
                  capabilities: {},
                  clientInfo: { name: "test", version: "1" },
                },
                getClient: Effect.die("unused"),
              }),
            ),
          );
        expect(result.isError).toBe(true);
        const text = result.content
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("\n");
        if (target === "ambiguous") {
          const indistinguishable = yield* broker
            .invoke<void>({
              scope,
              tabId,
              operation: "click",
              input: { selector: ".same" },
            })
            .pipe(Effect.flip);
          expect(indistinguishable._tag).toBe("PreviewAutomationExecutionError");
          expect(indistinguishable.message).toContain("matched 2 elements");
          expect(indistinguishable.message).toContain("fresh snapshot");
          expect(indistinguishable.message).not.toContain('button "Remove"');
          const clicked = yield* broker.invoke({
            scope,
            tabId,
            operation: "evaluate",
            input: { expression: 'document.querySelectorAll("[data-clicked]").length' },
          });
          expect(clicked).toBe(0);
          expect(text).toContain("7 elements");
          expect(text).toMatch(/Remove.*Row A/);
          expect(text).toMatch(/Remove.*Row B/);
          expect(text).toMatch(/Remove.*Row C/);
          expect(text).toMatch(/Archive.*Row D/);
          expect(text.match(/^- button /gm)).toHaveLength(4);
          expect(text).not.toMatch(
            /Row [EFG]|end-marker|AB1234|fixture-(?:dotted-secret|field-value|dom-attribute)|aria-ref=/,
          );
          expect(text).toContain("fresh snapshot");
          expect(text).toContain("scope the locator");
          const ref = String(before?.accessibilityTree ?? "").match(
            /button "Remove[^\n]+\[ref=([^\]]+)\]/,
          )?.[1];
          expect(ref).toBeTruthy();
          yield* broker.invoke({
            scope,
            tabId,
            operation: "click",
            input: { locator: `aria-ref=${ref}` },
          });
          expect(
            yield* broker.invoke({
              scope,
              tabId,
              operation: "evaluate",
              input: {
                expression:
                  'Array.from(document.querySelectorAll("[data-clicked]"), button => button.dataset.row)',
              },
            }),
          ).toEqual(["A"]);
        } else if (target !== "disabled") {
          expect(text).toContain("Click not attempted");
          expect(text).toContain("target layout");
          const budget = Number(text.match(/timed out after (\d+)ms/)?.[1]);
          expect(budget).toBeGreaterThan(0);
          // The host spends part of the caller's budget before waiting for layout.
          expect(budget).toBeLessThanOrEqual(budgetMax);
          expect(text).toContain(`within its ${budget}ms budget`);
        } else {
          expect(text).toContain("The click may have happened");
          expect(text).not.toContain("Click not attempted");
        }
      }),
    ).pipe(
      Effect.provide(
        McpHttpServer.layerPreviewToolkit.pipe(
          Layer.provide(Layer.mock(PublishedDocumentPreview.PublishedDocumentPreview)({})),
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
          Layer.provideMerge(McpToolAccessTestkit.liveThreadsLayer),
          Layer.provideMerge(layer),
        ),
      ),
    ),
);
