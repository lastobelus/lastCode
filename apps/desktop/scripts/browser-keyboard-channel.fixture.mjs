// Exercise the production broker, server, channel and native root together.
import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as BrowserRootWindow from "../src/preview/BrowserRootWindow.ts";
import { resolvePartitionScope } from "../src/preview/BrowserProfileScope.ts";
import * as ServerConfig from "../../server/src/config.ts";
import * as ServerSecretStore from "../../server/src/auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../../server/src/environment/ServerEnvironment.ts";
import * as Broker from "../../server/src/mcp/PreviewAutomationBroker.ts";
import * as Channel from "../../server/src/preview/DesktopBrowserChannel.ts";
import * as Manager from "../../server/src/preview/Manager.ts";
import * as Hosting from "../../server/src/preview/Hosting.ts";
import * as PreviewBrowser from "../../server/src/preview/PreviewBrowser.ts";
import * as PreviewAgentActivity from "../../server/src/preview/PreviewAgentActivity.ts";
import * as ServerBrowser from "../../server/src/preview/ServerBrowser.ts";

export async function runNativeKeyboardChannelFixture({
  scratch,
  fixtureOrigin,
  hostWindow,
  host,
  browserSessions,
  environmentId,
}) {
  const desktopHostId = "keyboard-channel-host";
  const owner = "keyboard-channel-owner";
  const roots = [];
  const commands = [];
  const steps = [];
  const scope = {
    environmentId: EnvironmentId.make(environmentId),
    thread: {
      threadId: ThreadId.make("keyboard-channel-thread"),
      providerSessionId: "keyboard-channel-agent",
      providerInstanceId: ProviderInstanceId.make("codex"),
    },
    client: undefined,
    requestNamespace: "keyboard-channel-fixture",
    capabilities: new Set(["preview"]),
    issuedAt: 1,
  };
  const hostState = () => hostWindow.webContents.executeJavaScript("surfaceSmokeKeyboardState()");
  const initialWindow = { visible: hostWindow.isVisible(), focused: hostWindow.isFocused() };
  const expectedHost = await hostWindow.webContents.executeJavaScript(
    "surfaceSmokeWatchHostOwnership()",
  );
  const assertHost = async () => {
    const state = await hostState();
    NodeAssert.equal(state.activeElement, "host-sentinel");
    for (const field of ["value", "selectionStart", "selectionEnd", "selectionDirection"])
      NodeAssert.equal(state[field], expectedHost[field], `host retains ${field}`);
    NodeAssert.deepEqual(state.events, [], "host receives no keyboard events");
    for (const event of state.ownershipEvents) {
      NodeAssert.equal(event.type, "selectionchange", "host focus does not change");
      NodeAssert.equal(event.activeElement, "host-sentinel");
      for (const field of ["value", "selectionStart", "selectionEnd", "selectionDirection"])
        NodeAssert.equal(event[field], expectedHost[field]);
    }
    NodeAssert.equal(hostWindow.isVisible(), initialWindow.visible);
    NodeAssert.equal(hostWindow.isFocused(), initialWindow.focused);
    return state;
  };
  await Effect.runPromise(
    host.bindEnvironment(desktopHostId, environmentId, (profileId) =>
      Effect.succeed(resolvePartitionScope(environmentId, profileId, environmentId)),
    ),
  );
  host.setRootFactory((input) =>
    BrowserRootWindow.create(browserSessions, input, input.partition).pipe(
      Effect.tap((window) => Effect.sync(() => roots.push(window))),
    ),
  );

  let completed = false;
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const configContext = yield* Layer.build(
            ServerConfig.layerTest(process.cwd(), NodePath.join(scratch, "keyboard-channel-state")),
          );
          const configLayer = Layer.succeed(
            ServerConfig.ServerConfig,
            Context.get(configContext, ServerConfig.ServerConfig),
          );
          const channelContext = yield* Layer.build(Channel.layer.pipe(Layer.provide(configLayer)));
          const channel = Context.get(channelContext, Channel.DesktopBrowserChannel);
          // Only replace the renderer IPC delivery: the channel's CDP WebSocket
          // endpoint, request acknowledgments and native debugger relay stay real.
          yield* host.remoteEvents.pipe(
            Stream.runForEach(({ desktopHostId: sender, event }) =>
              sender === desktopHostId
                ? channel.receiveEvent(owner, desktopHostId, event)
                : Effect.void,
            ),
            Effect.forkScoped,
          );
          yield* Effect.yieldNow;
          const announced = yield* Deferred.make();
          yield* channel.subscribeCommands(owner, desktopHostId).pipe(
            Stream.runForEach((command) => {
              commands.push(
                command.type === "cdp" ? JSON.parse(command.message).method : command.type,
              );
              if (command.type === "resolveUrl")
                return channel.receiveEvent(owner, desktopHostId, {
                  type: "resolvedUrl",
                  requestId: command.requestId,
                  url: command.url,
                });
              return host
                .handleRemoteCommand({ desktopHostId, command })
                .pipe(
                  Effect.andThen(
                    command.type === "announce"
                      ? Deferred.succeed(announced, undefined)
                      : Effect.void,
                  ),
                );
            }),
            Effect.forkScoped,
          );
          yield* Deferred.await(announced);
          const dependencies = Layer.mergeAll(
            PreviewAgentActivity.layer,
            Broker.layer,
            Manager.layer.pipe(Layer.provide(configLayer)),
            configLayer,
            Layer.mock(ServerSecretStore.ServerSecretStore)({
              getOrCreateRandom: (_name, bytes) => Effect.succeed(new Uint8Array(bytes).fill(7)),
            }),
            Layer.mock(Hosting.PreviewHosting)({
              setActivity: () => Effect.void,
              list: () => Effect.succeed([]),
              prepareNavigation: () => Effect.succeed({ managed: false }),
            }),
            Layer.succeed(Channel.DesktopBrowserChannel, channel),
            Layer.succeed(ServerEnvironment.ServerEnvironment, {
              getEnvironmentId: Effect.succeed(scope.environmentId),
              getDescriptor: Effect.die(
                "Native keyboard fixture does not need an environment descriptor",
              ),
            }),
            Layer.succeed(PreviewBrowser.PreviewBrowser, {
              executable: Effect.die("Native keyboard fixture must not launch headless Chromium"),
              installed: Effect.die("Native keyboard fixture must not inspect installed Chromium"),
            }),
          );
          const services = yield* Layer.build(
            ServerBrowser.layer.pipe(Layer.provideMerge(dependencies)),
          );
          const broker = Context.get(services, Broker.PreviewAutomationBroker);
          const manager = Context.get(services, Manager.PreviewManager);
          const browser = Context.get(services, ServerBrowser.ServerBrowser);
          yield* Effect.yieldNow;
          const opened = yield* broker.invoke({
            scope,
            operation: "open",
            input: {
              url: `${fixtureOrigin}/keyboard-channel`,
              reuseExistingTab: false,
              show: false,
            },
            timeoutMs: 15_000,
          });
          NodeAssert.ok(opened.tabId, "broker returns the native automation tab");
          const tabId = opened.tabId;
          const sessions = yield* manager.list({ threadId: scope.thread.threadId });
          NodeAssert.equal(
            sessions.sessions.find((tab) => tab.tabId === tabId)?.backingPage,
            "desktop-root",
          );
          NodeAssert.equal(roots.length, 1);
          NodeAssert.equal(roots[0].webContents.hostWebContents, null);
          NodeAssert.equal(roots[0].isVisible(), false);
          NodeAssert.equal(roots[0].isFocusable(), false);
          const invoke = (operation, input) =>
            broker.invoke({ scope, tabId, operation, input, timeoutMs: 10_000 });
          yield* invoke("type", { selector: "#draft", text: "channel keyboard α", clear: true });
          steps.push({ operation: "type", host: yield* Effect.promise(assertHost) });
          yield* invoke("press", { key: "q" });
          steps.push({ operation: "press", host: yield* Effect.promise(assertHost) });
          const actual = yield* invoke("evaluate", {
            expression: "document.querySelector('#draft').value",
          });
          NodeAssert.equal(actual, "channel keyboard αq");
          const keyboardEvents = yield* invoke("evaluate", { expression: "window.keyboardEvents" });
          NodeAssert.ok(keyboardEvents.some((event) => event.type === "input"));
          NodeAssert.ok(
            keyboardEvents.some((event) => event.type === "keydown" && event.key === "q"),
          );
          NodeAssert.ok(
            keyboardEvents.every((event) => event.trusted && event.target === "draft"),
            "the native target receives trusted keyboard events",
          );
          NodeAssert.ok(commands.includes("Input.insertText"));
          NodeAssert.ok(commands.includes("Input.dispatchKeyEvent"));
          const navigations = [];
          roots[0].webContents.on("did-start-navigation", (_event, url) => navigations.push(url));
          for (const [index, url] of ["", "about:blank"].entries()) {
            const created = new Promise((resolve) =>
              roots[0].webContents.once("did-create-window", resolve),
            );
            const popup = yield* invoke("evaluate", {
              expression: `window.authPopup = window.open(${JSON.stringify(url)}, 'auth-${index}', 'width=500,height=600'); window.authPopup !== null`,
            });
            NodeAssert.equal(popup, true, "blank popup returns a usable child window");
            const child = yield* Effect.promise(() => created);
            NodeAssert.equal(child.isVisible(), false);
            NodeAssert.equal(child.isFocusable(), false);
            NodeAssert.equal(child.webContents.session, roots[0].webContents.session);
            NodeAssert.equal(
              child.webContents.debugger.isAttached(),
              true,
              "native host registers the child",
            );
            const authUrl = `${fixtureOrigin}/keyboard-channel-popup-${index}`;
            const loaded = new Promise((resolve) => {
              const finished = () => {
                if (child.webContents.getURL() !== authUrl) return;
                child.webContents.off("did-finish-load", finished);
                resolve();
              };
              child.webContents.on("did-finish-load", finished);
            });
            // Obtain and assign the destination after window.open has returned to its caller.
            yield* invoke("evaluate", {
              expression: `window.authPopup.location = ${JSON.stringify(authUrl)}; true`,
            });
            yield* Effect.promise(() => loaded);
            NodeAssert.equal(child.webContents.getURL(), authUrl);
            NodeAssert.equal(
              yield* Effect.promise(() =>
                child.webContents.executeJavaScript(`
                window.opener.authCompleted = ${JSON.stringify(index)};
                window.opener.document.querySelector('#draft').value
              `),
              ),
              "channel keyboard αq",
              "navigated child retains its usable JavaScript opener",
            );
            NodeAssert.equal(
              yield* invoke("evaluate", { expression: "window.authCompleted" }),
              index,
              "authentication result returns through the opener",
            );
            NodeAssert.equal(roots[0].webContents.getURL(), `${fixtureOrigin}/keyboard-channel`);
            NodeAssert.equal(
              yield* invoke("evaluate", { expression: "document.querySelector('#draft').value" }),
              "channel keyboard αq",
              "blank child navigation preserves its opener document",
            );
            NodeAssert.equal(child.isVisible(), false);
            NodeAssert.equal(child.isFocused(), false);
            const closed = new Promise((resolve) => child.once("closed", resolve));
            child.close();
            yield* Effect.promise(() => closed);
          }
          NodeAssert.deepEqual(navigations, [], "blank popup requests never navigate the opener");
          steps.push({ operation: "blank popups", host: yield* Effect.promise(assertHost) });
          const linkUrl = `${fixtureOrigin}/keyboard-channel-link`;
          const openedLink = yield* Deferred.make();
          yield* manager.events.pipe(
            Stream.filter(
              (event) => event.type === "opened" && event.snapshot.backingPage === "desktop-popup",
            ),
            Stream.take(1),
            Stream.runForEach((event) => Deferred.succeed(openedLink, event.snapshot)),
            Effect.forkScoped({ startImmediately: true }),
          );
          const linkChild = new Promise((resolve) =>
            roots[0].webContents.once("did-create-window", resolve),
          );
          yield* invoke("evaluate", {
            expression: `const link = document.createElement('a'); link.id = 'new-tab-link'; link.href = ${JSON.stringify(linkUrl)}; link.target = '_blank'; link.textContent = 'Open another tab'; document.body.prepend(link); true`,
          });
          yield* invoke("click", { selector: "#new-tab-link" });
          const linkSnapshot = yield* Deferred.await(openedLink).pipe(Effect.timeout(10_000));
          const child = yield* Effect.promise(() => linkChild);
          NodeAssert.notEqual(linkSnapshot.tabId, tabId);
          NodeAssert.equal(linkSnapshot.backingPage, "desktop-popup");
          NodeAssert.equal(
            linkSnapshot.profileId,
            sessions.sessions.find((tab) => tab.tabId === tabId).profileId,
          );
          NodeAssert.equal(child.webContents.session, roots[0].webContents.session);
          NodeAssert.equal(child.isVisible(), false);
          NodeAssert.equal(child.isFocused(), false);
          NodeAssert.equal(child.isFocusable(), false);
          NodeAssert.equal(roots[0].webContents.getURL(), `${fixtureOrigin}/keyboard-channel`);
          NodeAssert.equal(
            yield* invoke("evaluate", { expression: "document.querySelector('#draft').value" }),
            "channel keyboard αq",
            "new-tab link preserves the opener document",
          );
          NodeAssert.deepEqual(navigations, [], "new-tab link never navigates the opener");
          const childText = yield* broker.invoke({
            scope,
            tabId: linkSnapshot.tabId,
            operation: "evaluate",
            input: { expression: "document.querySelector('h1').textContent" },
            timeoutMs: 10_000,
          });
          NodeAssert.equal(childText, "Native surface fixture");
          const nestedChildCreated = new Promise((resolve) =>
            child.webContents.once("did-create-window", resolve),
          );
          const nestedOpened = yield* broker.invoke({
            scope,
            tabId: linkSnapshot.tabId,
            operation: "evaluate",
            input: {
              expression:
                "window.signIn = window.open('about:blank', 'child-sign-in', 'width=500,height=600'); window.signIn !== null",
            },
            timeoutMs: 10_000,
          });
          NodeAssert.equal(nestedOpened, true, "new tab supports its own sign-in popup");
          const nestedChild = yield* Effect.promise(() => nestedChildCreated);
          NodeAssert.equal(nestedChild.isVisible(), false);
          NodeAssert.equal(nestedChild.isFocused(), false);
          NodeAssert.equal(nestedChild.isFocusable(), false);
          NodeAssert.equal(nestedChild.webContents.session, child.webContents.session);
          NodeAssert.equal(
            yield* Effect.promise(() =>
              nestedChild.webContents.executeJavaScript("window.opener !== null"),
            ),
            true,
          );
          const nestedClosed = new Promise((resolve) => nestedChild.once("closed", resolve));
          nestedChild.close();
          yield* Effect.promise(() => nestedClosed);
          const linkClosed = new Promise((resolve) => child.once("closed", resolve));
          yield* broker.invoke({
            scope,
            tabId: linkSnapshot.tabId,
            operation: "close",
            input: {},
            timeoutMs: 10_000,
          });
          yield* Effect.promise(() => linkClosed);
          NodeAssert.equal(child.isDestroyed(), true);
          steps.push({ operation: "new-tab link", host: yield* Effect.promise(assertHost) });
          yield* invoke("click", { selector: "#draft" });
          NodeAssert.equal(
            host.humanStartedDownload(roots[0].webContents),
            false,
            "recent agent input keeps agent downloads out of the human Downloads folder",
          );
          const viewer = yield* browser.attachViewer({
            threadId: scope.thread.threadId,
            tabId,
            canOperate: true,
            maxWidth: 720,
            maxHeight: 480,
            quality: 70,
          });
          yield* host.handleRemoteCommand({
            desktopHostId,
            command: { type: "turn", threadId: scope.thread.threadId, active: false },
          });
          const point = yield* Effect.promise(() =>
            roots[0].webContents.executeJavaScript(`(() => {
              const field = document.querySelector('#draft');
              field.blur();
              window.viewerClicks = [];
              field.addEventListener('click', event => window.viewerClicks.push(event.isTrusted));
              const rect = field.getBoundingClientRect();
              return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
            })()`),
          );
          yield* viewer.input({ type: "takeControl" });
          for (const action of ["down", "up"])
            yield* viewer.input({
              type: "mouse",
              action,
              ...point,
              button: "left",
              buttons: action === "down" ? 1 : 0,
              clickCount: 1,
            });
          for (const action of ["down", "up"])
            yield* viewer.input({
              type: "key",
              action,
              key: "h",
              code: "KeyH",
              keyCode: 72,
              ...(action === "down" ? { text: "h" } : {}),
            });
          yield* viewer.input({ type: "text", text: "viewer attribution" });
          NodeAssert.equal(
            host.humanStartedDownload(roots[0].webContents),
            true,
            "production viewer input immediately restores human download attribution",
          );
          const viewerState = yield* Effect.promise(() =>
            roots[0].webContents.executeJavaScript(`({
              text: document.querySelector('#draft').value,
              active: document.activeElement.id,
              clicks: window.viewerClicks,
              input: window.keyboardEvents.at(-1)
            })`),
          );
          NodeAssert.ok(viewerState.text.includes("hviewer attribution"));
          NodeAssert.equal(viewerState.active, "draft");
          NodeAssert.deepEqual(viewerState.clicks, [true]);
          NodeAssert.equal(viewerState.input.type, "input");
          NodeAssert.equal(viewerState.input.target, "draft");
          NodeAssert.equal(viewerState.input.trusted, true);
          steps.push({
            operation: "viewer click, keys and text after agent turn ends",
            host: yield* Effect.promise(assertHost),
          });
          yield* viewer.input({ type: "releaseControl" });
          yield* invoke("press", { key: "v" });
          NodeAssert.equal(
            host.humanStartedDownload(roots[0].webContents),
            false,
            "later agent input restores agent download attribution",
          );
          steps.push({ operation: "agent attribution", host: yield* Effect.promise(assertHost) });
          yield* invoke("close", {});
          NodeAssert.equal(
            roots[0].isDestroyed(),
            true,
            "production close destroys the native root",
          );
          NodeAssert.equal(
            yield* channel.isAttached({ threadId: scope.thread.threadId, tabId, desktopHostId }),
            false,
          );
          steps.push({ operation: "close", host: yield* Effect.promise(assertHost) });
          completed = true;
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    );
    return "production broker/viewer → server → channel CDP endpoint → independent native root: trusted typing, viewer/agent download attribution, preserved blank-popup and new-tab link openers, unchanged host ownership and confirmed close";
  } finally {
    await Effect.runPromise(
      host.handleRemoteCommand({ desktopHostId, command: { type: "disconnect" } }),
    );
    for (const window of roots) if (!window.isDestroyed()) window.destroy();
    await hostWindow.webContents.executeJavaScript("surfaceSmokeStopWatchingHostOwnership()");
    await NodeFSP.writeFile(
      NodePath.join(scratch, "keyboard-channel-result.json"),
      JSON.stringify({ passed: completed, initialWindow, steps, commands }, null, 2),
    );
  }
}
