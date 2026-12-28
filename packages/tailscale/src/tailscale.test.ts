import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";

import {
  disableTailscaleServe,
  ensureTailscaleServe,
  manageTailscaleServe,
  TailscaleServePortOccupiedError,
  parseTailscaleServeRootHolders,
  parseTailscaleServeRoutesTo,
  parseTailscaleStatus,
  probeTailscaleHttpsEndpoint,
  readTailscaleStatus,
  TailscaleCommandExitError,
} from "./tailscale.ts";

const encoder = new TextEncoder();

function assertCarriesNoSecret(error: object, secret: string): void {
  const seen = new WeakSet<object>();

  const walk = (value: unknown, path: string): void => {
    if (typeof value === "string") {
      assert.notInclude(value, secret, `${path} leaked stderr`);
      return;
    }
    if (typeof value !== "object" || value === null || seen.has(value)) {
      return;
    }
    seen.add(value);

    if (Array.isArray(value)) {
      value.forEach((entry, index) => walk(entry, `${path}[${String(index)}]`));
      return;
    }
    // `message` and `cause` are getters on Error subclasses, so they are not
    // own enumerable properties and Object.entries alone would skip them.
    walk((value as { message?: unknown }).message, `${path}.message`);
    walk((value as { cause?: unknown }).cause, `${path}.cause`);
    for (const [key, nested] of Object.entries(value)) {
      walk(nested, `${path}.${key}`);
    }
  };

  walk(error, "error");
}
const tailscaleStatusJson = `{"Self":{"DNSName":"desktop.tail.ts.net.","TailscaleIPs":["100.100.100.100","fd7a:115c:a1e0::1","192.168.1.20"]}}`;

const emptyServeStatusJson = `{"TCP":{},"Web":{}}`;
const serveStatusJson = (servePort: number, proxy: string) =>
  JSON.stringify({
    TCP: { [servePort]: { HTTPS: true } },
    Web: {
      [`desktop.tail.ts.net:${String(servePort)}`]: { Handlers: { "/": { Proxy: proxy } } },
    },
  });

function mockHandle(result: { stdout?: string; stderr?: string; code?: number }) {
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(result.code ?? 0)),
    exitStatus: Effect.succeed({
      _tag: "Exited",
      code: ChildProcessSpawner.ExitCode(result.code ?? 0),
    }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.make(encoder.encode(result.stdout ?? "")),
    stderr: Stream.make(encoder.encode(result.stderr ?? "")),
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

// The executable name depends on the host platform (`tailscale.exe` on
// Windows), so pin it: these tests assert the posix spelling.
function layerSpawner(spawner: ChildProcessSpawner.ChildProcessSpawner["Service"]) {
  return Layer.merge(
    Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Layer.succeed(HostProcess.Platform, "linux"),
  );
}

function layerMockSpawner(
  handler: (
    command: string,
    args: ReadonlyArray<string>,
  ) => { stdout?: string; stderr?: string; code?: number },
) {
  return layerSpawner(
    ChildProcessSpawner.make((command) => {
      const childProcess = command as unknown as {
        readonly command: string;
        readonly args: ReadonlyArray<string>;
      };
      return Effect.succeed(mockHandle(handler(childProcess.command, childProcess.args)));
    }),
  );
}

describe("tailscale", () => {
  it.effect("tells this server from any other HTTPS answer on the Serve URL", () =>
    Effect.gen(function* () {
      const answerJson = (environmentId: string) =>
        HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({
                environmentId,
                label: "T3 server",
                platform: { os: "linux", arch: "x64" },
                serverVersion: "0.1.9",
                capabilities: { repositoryIdentity: true },
              }),
            ),
          ),
        );
      const probeWith = (client: HttpClient.HttpClient) =>
        probeTailscaleHttpsEndpoint({
          baseUrl: "https://desktop.example.ts.net",
          environmentId: "this-environment",
        }).pipe(Effect.provideService(HttpClient.HttpClient, client));

      assert.equal(yield* probeWith(answerJson("this-environment")), "matched");
      assert.equal(yield* probeWith(answerJson("another-environment")), "other-https");

      // Headers alone prove HTTPS owns the port, even when the body never arrives.
      const stalledBody = yield* Effect.forkScoped(
        probeWith(
          HttpClient.make((request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                new Response(new ReadableStream({ start() {} }), { status: 200 }),
              ),
            ),
          ),
        ),
      );
      yield* TestClock.adjust(Duration.seconds(3));
      assert.equal(yield* Fiber.join(stalledBody), "other-https");
    }),
  );

  it("finds the Serve routes that forward to the bound address, and only those", () => {
    const status = JSON.stringify({
      TCP: {
        "443": { HTTPS: true },
        "7000": { TCPForward: "127.0.0.1:3773" },
        "7001": { TCPForward: "127.0.0.2:3773" },
        "80": { TCPForward: "unix:/run/app.sock" },
      },
      Web: {
        "box.tailnet.ts.net:443": {
          Handlers: {
            "/t3": { Proxy: "http://127.0.0.1:3773" },
            "/dashboard": { Proxy: "http://127.0.0.1:9000" },
          },
        },
        "box.tailnet.ts.net:8443": { Handlers: { "/": { Proxy: "http://127.0.0.1:5173" } } },
        "box.tailnet.ts.net:10000": {
          Handlers: {
            // Another service on another loopback address, and one on the other family.
            "/a": { Proxy: "http://127.0.0.2:3773" },
            "/b": { Proxy: "http://[::1]:3773" },
            "/c": { Proxy: "http://192.168.1.5:3773" },
            "/d": { Proxy: "http://0.0.0.0:3773" },
            "/e": { Proxy: "http://[::ffff:127.0.0.1]:3773" },
            "/f": { Proxy: "http://localhost:3773" },
            // Shorthand Tailscale expands when it proxies.
            "/g": { Proxy: "3773" },
            "/h": { Proxy: "localhost:3773" },
            "/i": { Proxy: "http://[::]:3773" },
            // A name can resolve to any address, the bound one included.
            "/j": { Proxy: "http://ip6-localhost:3773" },
            // Go resolves these as names; a WHATWG URL rejects the first and rewrites the second.
            "/k": { Proxy: "http://box.1:3773" },
            "/l": { Proxy: "http://127.1:3773" },
            "/m": { Proxy: "unix:/run/app.sock" },
            // Credentials before the host, and IPv6 written out in full, still dial here.
            "/n": { Proxy: "http://user:pass@127.0.0.1:3773" },
            "/o": { Proxy: "http://[0:0:0:0:0:ffff:7f00:1]:3773" },
            "/p": { Proxy: "http://127.0.0.1:03773" },
          },
        },
      },
      Services: {
        "svc:t3": {
          Web: {
            "t3.tailnet.ts.net:443": { Handlers: { "/": { Proxy: "http://127.0.0.1:3773" } } },
          },
        },
      },
      Foreground: {
        session1: { TCP: { "9000": { TCPForward: "localhost:3773" } } },
      },
    });
    assert.deepEqual(parseTailscaleServeRoutesTo(status, { host: "127.0.0.1", port: 3773 }), [
      { servePort: 7000 },
      { servePort: 443, mount: "/t3", host: "box.tailnet.ts.net" },
      // `localhost` and `[::]` can dial either loopback, so they might be another service's.
      ...(
        [
          ["/d", undefined],
          ["/e", undefined],
          ["/f", "localhost"],
          ["/g", undefined],
          ["/h", "localhost"],
          ["/i", "[::]"],
          ["/j", "ip6-localhost"],
          ["/k", "box.1"],
          ["/l", "127.1"],
          ["/n", undefined],
          ["/o", undefined],
          ["/p", undefined],
        ] as const
      ).map(([mount, ambiguous]) => ({
        servePort: 10000,
        mount,
        host: "box.tailnet.ts.net",
        ...(ambiguous === undefined ? {} : { ambiguous }),
      })),
      { servePort: 443, mount: "/", host: "t3.tailnet.ts.net", owner: "svc:t3" },
      { servePort: 9000, ambiguous: "localhost", owner: "foreground" },
    ]);
    assert.deepEqual(
      parseTailscaleServeRoutesTo(
        JSON.stringify({
          Web: { "box:443": { Handlers: { "/": { Proxy: "http://127.0.0.1" } } } },
        }),
        { host: "127.0.0.1", port: 80 },
      ),
      [{ servePort: 443, mount: "/", host: "box" }],
    );
    assert.deepEqual(parseTailscaleServeRoutesTo("{}", { host: "127.0.0.1", port: 3773 }), []);
    assert.deepEqual(parseTailscaleServeRoutesTo("null", { host: "127.0.0.1", port: 3773 }), []);
    assert.isUndefined(parseTailscaleServeRoutesTo("not json", { host: "127.0.0.1", port: 3773 }));
  });

  it("finds what holds a Serve port's root", () => {
    const target = { host: "127.0.0.1", port: 3773 };
    const status = JSON.stringify({
      TCP: { "8443": { TCPForward: "127.0.0.1:22" } },
      Web: {
        "box.tailnet.ts.net:443": {
          Handlers: { "/": { Proxy: "http://127.0.0.1:3773" }, "/x": { Proxy: "9000" } },
        },
        "old.tailnet.ts.net:443": { Handlers: { "/": { Proxy: "http://[::1]:4000" } } },
        "box.tailnet.ts.net:10000": { Handlers: { "/": { Proxy: "http://127.0.0.1:4001" } } },
        "box.tailnet.ts.net:10001": { Handlers: { "/": { Proxy: "http://10.0.0.5:4002" } } },
        "box.tailnet.ts.net:10002": { Handlers: { "/": { Text: "hi" } } },
      },
      Services: {
        "svc:t3": {
          Web: { "t3.tailnet.ts.net:10000": { Handlers: { "/": { Proxy: "4003" } } } },
        },
      },
    });
    assert.deepEqual(parseTailscaleServeRootHolders(status, 443, target), [
      { ours: true },
      { ours: false, loopback: { host: "::1", port: 4000 } },
    ]);
    assert.deepEqual(parseTailscaleServeRootHolders(status, 10000, target), [
      { ours: false, loopback: { host: "127.0.0.1", port: 4001 } },
    ]);
    assert.deepEqual(parseTailscaleServeRootHolders(status, 10001, target), [{ ours: false }]);
    assert.deepEqual(parseTailscaleServeRootHolders(status, 10002, target), [{ ours: false }]);
    assert.deepEqual(parseTailscaleServeRootHolders(status, 8443, target), [{ ours: false }]);
    assert.deepEqual(parseTailscaleServeRootHolders("null", 443, target), []);
    assert.isUndefined(parseTailscaleServeRootHolders("not json", 443, target));
  });

  it.effect("parses status facts", () =>
    Effect.gen(function* () {
      const status = yield* parseTailscaleStatus(tailscaleStatusJson);
      assert.deepEqual(status, {
        running: null,
        stopped: false,
        magicDnsName: "desktop.tail.ts.net",
        tailnetIpv4Addresses: ["100.100.100.100"],
        httpsServeEnabled: null,
      });
    }),
  );

  it.effect("reads the HTTPS serve capability from the status capability map", () =>
    Effect.gen(function* () {
      const enabled = yield* parseTailscaleStatus(
        `{"Self":{"CapMap":{"https":null,"funnel":null}}}`,
      );
      assert.equal(enabled.httpsServeEnabled, true);

      const disabled = yield* parseTailscaleStatus(`{"Self":{"CapMap":{"funnel":null}}}`);
      assert.equal(disabled.httpsServeEnabled, false);
    }),
  );

  it.effect("keeps nonzero exit diagnostics structured", () => {
    const layer = layerMockSpawner(() => ({
      code: 7,
      stderr: "not logged in tskey-auth-secret-token-value",
    }));

    return Effect.gen(function* () {
      const error = yield* readTailscaleStatus.pipe(Effect.flip, Effect.provide(layer));

      assert.instanceOf(error, TailscaleCommandExitError);
      assert.equal(error.executable, "tailscale");
      assert.equal(error.subcommand, "status");
      assert.equal(error.argumentCount, 2);
      assert.equal(error.exitCode, 7);
      assert.equal(error.stdoutLength, 0);
      assert.equal(error.stderrLength, 43);
      assert.notProperty(error, "command");
      assert.notProperty(error, "stderr");
      assert.notInclude(error.message, "tskey-auth-secret-token-value");
      assert.equal(error.message, "tailscale status exited with code 7.");
      assert.equal(error.stderrDiagnostic, "not-logged-in");
      assertCarriesNoSecret(error, "tskey-auth-secret-token-value");
    });
  });

  // regression: #35510 - without the https capability `tailscale serve` prints an
  // enablement notice, writes no Serve config, and still exits 0.
  it.effect("fails serve when the tailnet has not enabled HTTPS", () => {
    const layer = layerMockSpawner((_command, args) => {
      if (args[0] === "status") {
        return {
          stdout:
            '{"BackendState":"Running","Self":{"DNSName":"desktop.tail.ts.net.","CapMap":{}}}',
        };
      }
      if (args[1] === "status") return { stdout: "{}\n" };
      return { stdout: "\nYou don't have permission to enable this feature.\n" };
    });

    return Effect.gen(function* () {
      const exit = yield* ensureTailscaleServe({ localPort: 3773 }).pipe(
        Effect.provide(layer),
        Effect.exit,
      );
      assert.isTrue(Exit.isFailure(exit), "no Serve route was configured");
    });
  });

  it.effect(
    "manageTailscaleServe preserves a live third-party route and takes over once that listener dies",
    () =>
      Effect.gen(function* () {
        let otherLive = true;
        let currentRoot: string | null = "http://127.0.0.1:9000";
        const calls: Array<ReadonlyArray<string>> = [];
        const layer = Layer.mergeAll(
          layerMockSpawner((_command, args) => {
            calls.push(args);
            if (args[0] === "status") return { stdout: tailscaleStatusJson };
            if (args[1] === "status") {
              return {
                stdout:
                  currentRoot === null
                    ? "{}"
                    : JSON.stringify({
                        TCP: { "8443": { HTTPS: true } },
                        Web: {
                          "desktop.tail.ts.net:8443": {
                            Handlers: { "/": { Proxy: currentRoot } },
                          },
                        },
                      }),
              };
            }
            if (args[args.length - 1] === "off") {
              currentRoot = null;
            } else {
              currentRoot = "http://127.0.0.1:3773";
            }
            return { stdout: "" };
          }),
          Layer.mock(NetService.NetService, {
            hasListenerOnHost: (port) => Effect.succeed(port === 9000 ? otherLive : port === 3773),
          }),
        );

        const scope = yield* Scope.make("sequential");
        yield* manageTailscaleServe({ localPort: 3773, servePort: 8443 }).pipe(
          Scope.provide(scope),
          Effect.provide(layer),
        );
        assert.equal(currentRoot, "http://127.0.0.1:9000");
        assert.isFalse(calls.some((args) => args.includes("--bg")));

        otherLive = false;
        yield* TestClock.adjust(Duration.seconds(30));
        assert.equal(currentRoot, "http://127.0.0.1:3773");

        yield* Scope.close(scope, Exit.void);
        assert.isNull(currentRoot);
      }),
  );

  // regression: #51110 - a clean restart leaves the Serve port empty, so a failed
  // startup read or configure must not leave it off for good.
  const layerEmptyServePort = (input: {
    readonly failServeStatus?: (call: number) => boolean;
    readonly failServeBg?: (call: number) => boolean;
    readonly serveStatusDelay?: Duration.Input;
  }) => {
    const state = {
      currentRoot: null as string | null,
      serveStatusCalls: 0,
      serveBgCalls: 0,
      shutdownStall: undefined as
        | { command: "status" | "off"; reached: Deferred.Deferred<void> }
        | undefined,
    };
    const layer = Layer.mergeAll(
      layerSpawner(
        ChildProcessSpawner.make((command) => {
          const { args } = command as unknown as { readonly args: ReadonlyArray<string> };
          if (args[0] === "status") {
            return Effect.succeed(mockHandle({ stdout: tailscaleStatusJson }));
          }
          if (args[1] === "status") {
            state.serveStatusCalls += 1;
            if (state.shutdownStall?.command === "status") {
              return Deferred.succeed(state.shutdownStall.reached, undefined).pipe(
                Effect.andThen(Effect.never),
              );
            }
            const handle = input.failServeStatus?.(state.serveStatusCalls)
              ? mockHandle({ code: 1 })
              : mockHandle({
                  stdout:
                    state.currentRoot === null
                      ? "{}"
                      : JSON.stringify({
                          TCP: { "8443": { HTTPS: true } },
                          Web: {
                            "desktop.tail.ts.net:8443": {
                              Handlers: { "/": { Proxy: state.currentRoot } },
                            },
                          },
                        }),
                });
            return state.serveStatusCalls === 1 && input.serveStatusDelay !== undefined
              ? Effect.succeed(handle).pipe(Effect.delay(input.serveStatusDelay))
              : Effect.succeed(handle);
          }
          if (args.includes("--bg")) {
            state.serveBgCalls += 1;
            if (input.failServeBg?.(state.serveBgCalls)) {
              return Effect.succeed(mockHandle({ code: 1, stderr: "connection refused" }));
            }
            state.currentRoot = "http://127.0.0.1:3773";
          }
          if (args[args.length - 1] === "off") {
            if (state.shutdownStall?.command === "off") {
              return Deferred.succeed(state.shutdownStall.reached, undefined).pipe(
                Effect.andThen(Effect.never),
              );
            }
            state.currentRoot = null;
          }
          return Effect.succeed(mockHandle({ stdout: "" }));
        }),
      ),
      Layer.mock(NetService.NetService, {
        hasListenerOnHost: (port) => Effect.succeed(port === 3773),
      }),
    );
    return { state, layer };
  };

  it.effect("skips shutdown probes when Serve was unreachable and never claimed", () =>
    Effect.gen(function* () {
      const { state, layer } = layerEmptyServePort({ failServeStatus: () => true });
      const scope = yield* Scope.make("sequential");
      yield* manageTailscaleServe({ localPort: 3773, servePort: 8443 }).pipe(
        Scope.provide(scope),
        Effect.provide(layer),
      );
      yield* TestClock.adjust("30 seconds");
      const checks = state.serveStatusCalls;
      yield* Scope.close(scope, Exit.void);
      assert.equal(state.serveStatusCalls, checks);
    }),
  );

  it.effect.each(["status", "off"] as const)(
    "macOS shutdown finishes if the daemon hangs during Serve %s",
    (stallOnShutdown) =>
      Effect.gen(function* () {
        const { state, layer } = layerEmptyServePort({});
        const scope = yield* Scope.make("sequential");
        const published = yield* manageTailscaleServe({ localPort: 3773, servePort: 8443 }).pipe(
          Scope.provide(scope),
          Effect.provideService(HostProcess.Platform, "darwin"),
          Effect.provide(layer),
        );
        assert.isTrue(published);
        const startupStatusCalls = state.serveStatusCalls;
        const reached = yield* Deferred.make<void>();
        state.shutdownStall = { command: stallOnShutdown, reached };

        const closing = yield* Scope.close(scope, Exit.void).pipe(Effect.forkChild);
        const stalled = yield* Effect.raceFirst(
          Deferred.await(reached).pipe(Effect.as(true)),
          Fiber.await(closing).pipe(Effect.as(false)),
        );
        assert.isTrue(stalled, `shutdown reached the hanging Serve ${stallOnShutdown} command`);
        yield* TestClock.adjust("1 second");
        assert.isDefined(closing.pollUnsafe());
        yield* Fiber.join(closing);
        assert.equal(
          state.serveStatusCalls - startupStatusCalls,
          stallOnShutdown === "status" ? 1 : 2,
        );
        assert.equal(state.currentRoot, "http://127.0.0.1:3773");
      }),
  );

  it.effect("manageTailscaleServe claims an empty Serve port after a failed startup read", () =>
    Effect.gen(function* () {
      const { state, layer } = layerEmptyServePort({ failServeStatus: (call) => call === 1 });
      const scope = yield* Scope.make("sequential");
      yield* manageTailscaleServe({ localPort: 3773, servePort: 8443 }).pipe(
        Scope.provide(scope),
        Effect.provide(layer),
      );
      assert.isNull(state.currentRoot);

      yield* TestClock.adjust(Duration.seconds(30));
      assert.equal(state.currentRoot, "http://127.0.0.1:3773");
      yield* Scope.close(scope, Exit.void);
      assert.isNull(state.currentRoot);
    }),
  );

  it.effect("manageTailscaleServe retries after a transient startup configure failure", () =>
    Effect.gen(function* () {
      const { state, layer } = layerEmptyServePort({ failServeBg: (call) => call === 1 });
      const scope = yield* Scope.make("sequential");
      const published = yield* manageTailscaleServe({ localPort: 3773, servePort: 8443 }).pipe(
        Scope.provide(scope),
        Effect.provide(layer),
      );
      assert.isFalse(published);
      assert.isNull(state.currentRoot);

      yield* TestClock.adjust(Duration.seconds(30));
      assert.equal(state.currentRoot, "http://127.0.0.1:3773");
      yield* Scope.close(scope, Exit.void);
    }),
  );

  // regression: #55136 - setting the route again can fail (no Tailscale operator, Tailscale
  // still connecting) although the route a previous run left already reaches this server.
  it.effect("manageTailscaleServe counts a route already reaching this server as published", () =>
    Effect.gen(function* () {
      const layer = Layer.mergeAll(
        layerMockSpawner((_command, args) => {
          if (args[0] === "status") return { stdout: tailscaleStatusJson };
          if (args[1] === "status") {
            return {
              stdout: JSON.stringify({
                TCP: { "8443": { HTTPS: true } },
                Web: {
                  "desktop.tail.ts.net:8443": {
                    Handlers: { "/": { Proxy: "http://127.0.0.1:3773" } },
                  },
                },
              }),
            };
          }
          return { code: 1, stderr: "Access denied: serve config denied" };
        }),
        Layer.mock(NetService.NetService, {
          hasListenerOnHost: (port) => Effect.succeed(port === 3773),
        }),
      );
      const scope = yield* Scope.make("sequential");
      const published = yield* manageTailscaleServe({ localPort: 3773, servePort: 8443 }).pipe(
        Scope.provide(scope),
        Effect.provide(layer),
      );
      assert.isTrue(published);
      yield* Scope.close(scope, Exit.void);
    }),
  );

  it.effect("manageTailscaleServe waits out a slow startup Serve status read", () =>
    Effect.gen(function* () {
      const { state, layer } = layerEmptyServePort({ serveStatusDelay: Duration.seconds(5) });
      const scope = yield* Scope.make("sequential");
      const fiber = yield* manageTailscaleServe({ localPort: 3773, servePort: 8443 }).pipe(
        Scope.provide(scope),
        Effect.provide(layer),
        Effect.forkChild,
      );
      yield* TestClock.adjust(Duration.seconds(5));
      assert.isTrue(yield* Fiber.join(fiber));
      assert.equal(state.currentRoot, "http://127.0.0.1:3773");
      yield* Scope.close(scope, Exit.void);
    }),
  );

  it.effect("configures tailscale serve through the process spawner service", () => {
    const commands: ReadonlyArray<string>[] = [];
    const layer = layerMockSpawner((command, args) => {
      assert.equal(command, "tailscale");
      commands.push(args);
      if (args[0] === "status") return { stdout: tailscaleStatusJson };
      if (args[1] === "status") {
        return { stdout: emptyServeStatusJson };
      }
      return {};
    });

    return Effect.gen(function* () {
      yield* ensureTailscaleServe({ localPort: 13773, servePort: 8443 }).pipe(
        Effect.provide(layer),
      );
      assert.deepEqual(commands, [
        ["status", "--json"],
        ["serve", "status", "--json"],
        ["serve", "--bg", "--https=8443", "http://127.0.0.1:13773"],
      ]);
    });
  });

  it.effect("treats a null first-time serve status as unconfigured", () => {
    const commands: ReadonlyArray<string>[] = [];
    const layer = layerMockSpawner((_command, args) => {
      commands.push(args);
      if (args[0] === "status") return { stdout: tailscaleStatusJson };
      return args[1] === "status" ? { stdout: "null" } : {};
    });

    return Effect.gen(function* () {
      yield* ensureTailscaleServe({ localPort: 13773, servePort: 8443 }).pipe(
        Effect.provide(layer),
      );
      assert.deepEqual(commands, [
        ["status", "--json"],
        ["serve", "status", "--json"],
        ["serve", "--bg", "--https=8443", "http://127.0.0.1:13773"],
      ]);
    });
  });

  it.effect("reuses only the exact existing handler", () => {
    const commands: ReadonlyArray<string>[] = [];
    const layer = layerMockSpawner((_command, args) => {
      commands.push(args);
      return { stdout: serveStatusJson(8443, "http://127.0.0.1:13773") };
    });

    return Effect.gen(function* () {
      yield* ensureTailscaleServe({ localPort: 13773, servePort: 8443 }).pipe(
        Effect.provide(layer),
      );
      assert.deepEqual(commands, [
        ["status", "--json"],
        ["serve", "status", "--json"],
      ]);
    });
  });

  it.effect("refuses to replace a configured port even when its backend differs", () => {
    const layer = layerMockSpawner(() => ({
      stdout: serveStatusJson(8443, "http://127.0.0.1:39831"),
    }));

    return Effect.gen(function* () {
      const error = yield* ensureTailscaleServe({ localPort: 13773, servePort: 8443 }).pipe(
        Effect.flip,
        Effect.provide(layer),
      );
      assert.instanceOf(error, TailscaleServePortOccupiedError);
      assert.equal(error.servePort, 8443);
    });
  });

  it.effect("replaces a handler only when its environment was already verified", () => {
    const commands: ReadonlyArray<string>[] = [];
    const layer = layerMockSpawner((_command, args) => {
      commands.push(args);
      return { stdout: serveStatusJson(8443, "http://127.0.0.1:13773") };
    });

    return Effect.gen(function* () {
      yield* ensureTailscaleServe({
        localPort: 5733,
        servePort: 8443,
        replaceVerifiedHandler: true,
      }).pipe(Effect.provide(layer));
      assert.deepEqual(commands, [
        ["status", "--json"],
        ["serve", "status", "--json"],
        ["serve", "--bg", "--https=8443", "http://127.0.0.1:5733"],
      ]);
    });
  });

  it.effect("refuses foreground claims on the selected port and allows unrelated ports", () =>
    Effect.gen(function* () {
      for (const foregroundPort of [8443, 9443]) {
        const commands: ReadonlyArray<string>[] = [];
        const layer = layerMockSpawner((_command, args) => {
          commands.push(args);
          const status = JSON.parse(serveStatusJson(8443, "http://127.0.0.1:13773"));
          status.Foreground = {
            "foreground-session": { TCP: { [foregroundPort]: { TCPForward: "127.0.0.1:39831" } } },
          };
          return { stdout: JSON.stringify(status) };
        });
        const result = yield* Effect.result(
          ensureTailscaleServe({
            localPort: 13773,
            servePort: 8443,
            replaceVerifiedHandler: true,
          }).pipe(Effect.provide(layer)),
        );
        assert.equal(result._tag, foregroundPort === 8443 ? "Failure" : "Success");
        assert.deepEqual(commands, [
          ["status", "--json"],
          ["serve", "status", "--json"],
        ]);
      }
    }),
  );

  it.effect("does not replace a complex handler after an environment probe", () => {
    const commands: ReadonlyArray<string>[] = [];
    const layer = layerMockSpawner((_command, args) => {
      commands.push(args);
      const status = JSON.parse(serveStatusJson(8443, "http://127.0.0.1:13773")) as {
        Web: Record<string, { Handlers: Record<string, unknown> }>;
      };
      const web = status.Web["desktop.tail.ts.net:8443"];
      assert.isDefined(web);
      web.Handlers["/api"] = { Proxy: "http://127.0.0.1:39831" };
      return { stdout: JSON.stringify(status) };
    });

    return Effect.gen(function* () {
      const error = yield* ensureTailscaleServe({
        localPort: 5733,
        servePort: 8443,
        replaceVerifiedHandler: true,
      }).pipe(Effect.flip, Effect.provide(layer));
      assert.instanceOf(error, TailscaleServePortOccupiedError);
      assert.deepEqual(commands, [
        ["status", "--json"],
        ["serve", "status", "--json"],
      ]);
    });
  });

  it.effect("treats a non-web listener on the selected port as occupied", () => {
    const layer = layerMockSpawner(() => ({
      stdout: JSON.stringify({ TCP: { 8443: { TCPForward: "127.0.0.1:39831" } }, Web: {} }),
    }));

    return Effect.gen(function* () {
      const error = yield* ensureTailscaleServe({ localPort: 13773, servePort: 8443 }).pipe(
        Effect.flip,
        Effect.provide(layer),
      );
      assert.instanceOf(error, TailscaleServePortOccupiedError);
    });
  });

  it.effect("refuses to reuse or disable a Funnel-enabled handler", () => {
    const commands: ReadonlyArray<string>[] = [];
    const layer = layerMockSpawner((_command, args) => {
      commands.push(args);
      const status = JSON.parse(serveStatusJson(8443, "http://127.0.0.1:13773")) as Record<
        string,
        unknown
      >;
      return {
        stdout: JSON.stringify({
          ...status,
          AllowFunnel: { "desktop.tail.ts.net:8443": true },
        }),
      };
    });

    return Effect.gen(function* () {
      const ensureError = yield* ensureTailscaleServe({
        localPort: 13773,
        servePort: 8443,
        replaceVerifiedHandler: true,
      }).pipe(Effect.flip, Effect.provide(layer));
      assert.instanceOf(ensureError, TailscaleServePortOccupiedError);

      const disableError = yield* disableTailscaleServe({
        localPort: 13773,
        servePort: 8443,
      }).pipe(Effect.flip, Effect.provide(layer));
      assert.instanceOf(disableError, TailscaleServePortOccupiedError);
      assert.deepEqual(commands, [
        ["status", "--json"],
        ["serve", "status", "--json"],
        ["serve", "status", "--json"],
      ]);
    });
  });

  it.effect("retains tailscale serve exit diagnostics", () => {
    const layer = layerMockSpawner((_command, args) => {
      if (args[0] === "status") return { stdout: tailscaleStatusJson };
      return args[1] === "status"
        ? { stdout: emptyServeStatusJson }
        : {
            code: 1,
            stderr: "serve permission denied tskey-auth-secret-token-value",
          };
    });

    return Effect.gen(function* () {
      const error = yield* ensureTailscaleServe({ localPort: 13773, servePort: 8443 }).pipe(
        Effect.flip,
        Effect.provide(layer),
      );

      assert.instanceOf(error, TailscaleCommandExitError);
      assert.equal(error.executable, "tailscale");
      assert.equal(error.subcommand, "serve");
      assert.equal(error.argumentCount, 4);
      assert.equal(error.exitCode, 1);
      assert.equal(error.stderrLength, 53);
      assert.notProperty(error, "command");
      assert.notProperty(error, "stderr");
      assert.notInclude(error.message, "tskey-auth-secret-token-value");
      assert.equal(error.stderrDiagnostic, "permission-denied");
      assertCarriesNoSecret(error, "tskey-auth-secret-token-value");
    });
  });

  it.effect("disables tailscale serve through the process spawner service", () => {
    const commands: {
      readonly command: string;
      readonly args: ReadonlyArray<string>;
    }[] = [];
    const layer = layerMockSpawner((command, args) => {
      commands.push({ command, args });
      assert.equal(command, "tailscale");
      if (args[1] === "status") {
        return { stdout: serveStatusJson(8443, "http://127.0.0.1:13773") };
      }
      return {};
    });

    return Effect.gen(function* () {
      yield* disableTailscaleServe({ localPort: 13773, servePort: 8443 }).pipe(
        Effect.provide(layer),
      );
      assert.deepEqual(commands, [
        { command: "tailscale", args: ["serve", "status", "--json"] },
        { command: "tailscale", args: ["serve", "--https=8443", "--set-path=/", "off"] },
      ]);
    });
  });

  it.effect("refuses to disable a handler owned by another service", () => {
    const commands: ReadonlyArray<string>[] = [];
    const layer = layerMockSpawner((_command, args) => {
      commands.push(args);
      return { stdout: serveStatusJson(8443, "http://127.0.0.1:39831") };
    });

    return Effect.gen(function* () {
      const error = yield* disableTailscaleServe({ localPort: 13773, servePort: 8443 }).pipe(
        Effect.flip,
        Effect.provide(layer),
      );
      assert.equal(error._tag, "TailscaleServePortOccupiedError");
      assert.deepEqual(commands, [["serve", "status", "--json"]]);
    });
  });
});
