import { expect, it } from "@effect/vitest";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  PEER_USAGE_ROUTE,
  PEER_USAGE_VERSION,
  type PeerUsageAccount,
  type PeerUsageObservation,
} from "@t3tools/contracts/peerUsage";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { PeerLink } from "@t3tools/contracts/peerLink";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";
import {
  recordLocalUsageProbe,
  usageAccountKey,
} from "@t3tools/provider-core/server/usageLimitObservations";
import { applyUsageLimitsUpdate } from "@t3tools/provider-core/server/usageLimits";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerTestKit from "../peer/PeerLinks.testkit.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as PeerUsageExchange from "./PeerUsageExchange.ts";
import * as ProviderUsageCache from "./ProviderUsageCache.ts";
import * as ProviderUsageChecks from "./ProviderUsageChecks.ts";

const minute = 60_000;
const id = ProviderInstanceId.make("claude");
const driver = ProviderDriverKind.make("claudeAgent");
const email = "shared@example.com";
const accountKey = usageAccountKey(driver, { email })!;
const account = { driver: "claudeAgent", accountKey } satisfies PeerUsageAccount;
const iso = (time: number) => DateTime.formatIso(DateTime.makeUnsafe(time));
const usage = (time: number, usedPercent: number): ServerProviderUsageLimits => ({
  accountKey,
  checkedAt: iso(time),
  windows: [
    {
      id: "five_hour",
      kind: "session",
      label: "Session",
      usedPercent,
      windowDurationMins: 300,
      resetsAt: iso(time + 300 * minute),
    },
  ],
});
const provider = (limits: ServerProviderUsageLimits): ServerProvider => ({
  instanceId: id,
  driver,
  installed: true,
  enabled: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated", email },
  models: [
    {
      slug: "claude-test",
      name: "Claude test model",
      isCustom: false,
      isDefault: true,
      capabilities: null,
    },
  ],
  skills: [],
  slashCommands: [],
  checkedAt: limits.checkedAt,
  usageLimits: limits,
});

const makeRegistry = Effect.fnUntraced(function* (initial: ServerProvider) {
  const providers = yield* Ref.make<readonly ServerProvider[]>([initial]);
  const changes = yield* PubSub.unbounded<readonly ServerProvider[]>();
  const hits = yield* Ref.make(0);
  const replace = (next: ServerProvider) =>
    Ref.set(providers, [next]).pipe(Effect.andThen(PubSub.publish(changes, [next])));
  const layer = Layer.effect(
    ProviderRegistry.ProviderRegistry,
    Effect.map(ProviderRegistry.ProviderRegistry, (mock) => ({
      ...mock,
      getProviders: Ref.get(providers),
      streamChanges: Stream.fromPubSub(changes),
      refreshUsageLimits: () =>
        Ref.update(hits, (count) => count + 1).pipe(
          Effect.andThen(Clock.currentTimeMillis),
          Effect.flatMap((now) =>
            replace(provider(recordLocalUsageProbe(usage(now, 5), accountKey))),
          ),
          Effect.asVoid,
        ),
    })),
  ).pipe(Layer.provide(ProviderRegistryMock.layer()));
  return { layer, hits, replace };
});

const checksLayer = ProviderUsageChecks.layer.pipe(
  Layer.provide(PeerUsageExchange.layer),
  Layer.provideMerge(ProviderUsageCache.layer),
);

it.live("shares only full probes over a real link and reuses them before probing", () =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const originalAt = now - minute;
    const original = recordLocalUsageProbe(
      {
        ...usage(originalAt, 20),
        resetCredits: { availableCount: 1 },
        credentialFingerprint: "private",
      },
      accountKey,
    );
    const partial = applyUsageLimitsUpdate({
      previous: original,
      checkedAt: iso(now),
      update: { windows: [{ ...original.windows[0]!, usedPercent: 95 }] },
    })!;
    const destination = yield* makeRegistry(provider(partial));
    const destinationContext = yield* Layer.build(
      ProviderUsageCache.layer.pipe(Layer.provide(destination.layer)),
    );
    const remoteCache = Context.get(destinationContext, ProviderUsageCache.ProviderUsageCache);
    const peer = yield* PeerTestKit.servePeer(
      PeerTestKit.descriptorOf("destination", "Destination", {
        linkUsageObservationsVersion: PEER_USAGE_VERSION,
      }),
      Layer.empty,
      PeerUsageExchange.routeLayer.pipe(
        Layer.provide(Layer.succeedContext(destinationContext)),
        Layer.provide(Layer.mock(PeerLinks.PeerLinks)({ disabled: undefined })),
      ),
    );
    const source = yield* makeRegistry(provider(usage(now - 20 * minute, 95)));
    // The original local window is past its reset, so neither its utilization nor its age answers.
    yield* source.replace(
      provider({
        ...usage(now - 20 * minute, 95),
        windows: [{ ...original.windows[0]!, usedPercent: 95, resetsAt: iso(now - minute) }],
      }),
    );
    const sourceContext = yield* Layer.build(
      checksLayer.pipe(
        Layer.provideMerge(
          PeerTestKit.layerLinkingEnvironment(PeerTestKit.descriptorOf("source", "Source")),
        ),
        Layer.provide(source.layer),
        Layer.provide(FetchHttpClient.layer),
      ),
    );
    const links = Context.get(sourceContext, PeerLinks.PeerLinks);
    yield* PeerTestKit.linkTo(links, peer);
    const checks = Context.get(sourceContext, ProviderUsageChecks.ProviderUsageChecks);
    const localCache = Context.get(sourceContext, ProviderUsageCache.ProviderUsageCache);
    const ask = { instanceId: id, minimumRemainingPercent: 25 };

    const bearerCount = (yield* Ref.get(peer.bearers)).length;
    yield* checks.cached(id);
    expect((yield* Ref.get(peer.bearers)).length).toBe(bearerCount);
    expect(yield* checks.check(ask, 3)).toMatchObject({
      answer: "yes",
      checkedAt: iso(originalAt),
      window: { usedPercent: 20 },
    });
    expect(yield* Ref.get(source.hits)).toBe(0);
    expect(yield* Ref.get(destination.hits)).toBe(0);
    expect((yield* localCache.readForPeer(account))?.observation).toBeNull();
    expect((yield* localCache.read(id))?.limits).not.toHaveProperty("resetCredits");
    expect((yield* localCache.read(id))?.limits).not.toHaveProperty("credentialFingerprint");

    const updated = yield* remoteCache.streamChanges.pipe(
      Stream.runHead,
      Effect.forkChild({ startImmediately: true }),
    );
    const checked = yield* checks.check({ ...ask, minimumRemainingPercent: 80 }, 3);
    expect(checked).toMatchObject({ answer: "yes", window: { usedPercent: 5 } });
    expect(yield* Ref.get(source.hits)).toBe(1);
    expect(yield* Ref.get(destination.hits)).toBe(0);
    yield* Fiber.join(updated);
    expect((yield* remoteCache.read(id))?.limits?.checkedAt).toBe(checked.checkedAt);
    expect((yield* remoteCache.readForPeer(account))?.observation?.checkedAt).toBe(iso(originalAt));

    const read = { type: "read", account, version: PEER_USAGE_VERSION };
    const send = Effect.fnUntraced(
      function* (token: string, body: unknown) {
        const client = yield* HttpClient.HttpClient;
        const response = yield* client.execute(
          HttpClientRequest.post(new URL(PEER_USAGE_ROUTE, peer.url)).pipe(
            HttpClientRequest.bearerToken(token),
            HttpClientRequest.bodyJsonUnsafe(body),
          ),
        );
        return { status: response.status, body: yield* response.text };
      },
      Effect.scoped,
      Effect.provide(FetchHttpClient.layer),
    );
    const session = (access: "read-only" | "auto", peerLink: boolean) =>
      peer.auth.issueMcpClientSession({
        label: "fixture",
        access,
        peerLink,
        client: { deviceType: "unknown" },
      });
    const ordinary = yield* session("auto", false);
    const readOnly = yield* session("read-only", true);
    expect((yield* send(ordinary.token, read)).status).toBe(403);
    expect((yield* send(readOnly.token, read)).status).toBe(200);
    expect(
      (yield* send(readOnly.token, {
        type: "publish",
        observation: (yield* localCache.readForPeer(account))?.observation,
      })).status,
    ).toBe(403);
    expect((yield* send(readOnly.token, { ...read, version: 2 })).status).toBe(400);
    yield* destination.replace({
      ...provider(partial),
      auth: { status: "unauthenticated" },
    });
    const signedOut = yield* send(readOnly.token, read);
    expect(JSON.parse(signedOut.body)).toBeNull();
  }).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "falls back to one local probe for stale, unrelated, refused and timed-out readings",
  () =>
    Effect.gen(function* () {
      const now = 1_790_000_000_000;
      yield* TestClock.setTime(now);
      const local = usage(now - 20 * minute, 70);
      const expectedProbe = usage(now, 5);
      const stale: PeerUsageObservation = {
        version: PEER_USAGE_VERSION,
        account,
        checkedAt: iso(now - 30 * minute),
        windows: usage(now, 1).windows,
      };
      const unrelated = {
        ...stale,
        account: { ...account, accountKey: "0".repeat(64) },
        checkedAt: iso(now - minute),
      };
      for (const miss of ["stale", "unrelated", "refused", "older", "timeout", "pushed"] as const) {
        yield* Effect.scoped(
          Effect.gen(function* () {
            const source = yield* makeRegistry(provider(local));
            const peer: PeerLink = {
              environmentId: EnvironmentId.make("destination"),
              label: "Destination",
              urls: ["https://peer.example"],
              linkedAt: DateTime.makeUnsafe(now - minute),
              expiresAt: DateTime.makeUnsafe(now + minute),
              access: "read-only",
              lastError: null,
              lastReachedAt: null,
            };
            const started = yield* Deferred.make<void>();
            const hits = yield* Ref.make(0);
            const context = yield* Layer.build(
              checksLayer.pipe(
                Layer.provide(source.layer),
                Layer.provide(
                  Layer.mock(PeerLinks.PeerLinks)({
                    disabled: undefined,
                    listStored: Effect.succeed([peer]),
                    resolve: () =>
                      Effect.succeed({
                        link: peer,
                        url: peer.urls[0]!,
                        token: "fixture",
                        capabilities: {
                          repositoryIdentity: true,
                          ...(miss === "older"
                            ? {}
                            : { linkUsageObservationsVersion: PEER_USAGE_VERSION }),
                        },
                      }),
                    recordExpiry: () => Effect.void,
                  }),
                ),
                Layer.provide(
                  Layer.succeed(
                    HttpClient.HttpClient,
                    HttpClient.make((request) =>
                      Ref.update(hits, (count) => count + 1).pipe(
                        Effect.andThen(Deferred.succeed(started, undefined)),
                        Effect.andThen(
                          miss === "timeout" || miss === "pushed"
                            ? Effect.never
                            : Effect.sync(() =>
                                HttpClientResponse.fromWeb(
                                  request,
                                  miss === "refused"
                                    ? new Response(null, { status: 403 })
                                    : Response.json({
                                        version: PEER_USAGE_VERSION,
                                        account,
                                        observation: miss === "stale" ? stale : unrelated,
                                      }),
                                ),
                              ),
                        ),
                      ),
                    ),
                  ),
                ),
              ),
            );
            const checks = Context.get(context, ProviderUsageChecks.ProviderUsageChecks);
            const cache = Context.get(context, ProviderUsageCache.ProviderUsageCache);
            const refresh = yield* (
              miss === "stale"
                ? checks
                    .check({ instanceId: id, minimumRemainingPercent: 15 }, 3)
                    .pipe(Effect.asVoid)
                : checks.refresh(id)
            ).pipe(Effect.forkChild);
            if (miss === "timeout" || miss === "pushed") {
              yield* Deferred.await(started);
              expect(yield* Ref.get(source.hits)).toBe(0);
              if (miss === "pushed") {
                yield* cache.receive({ ...stale, checkedAt: iso(now - minute) });
              }
              yield* TestClock.adjust("1 second");
            }
            yield* Fiber.join(refresh);
            expect(yield* Ref.get(hits)).toBe(miss === "older" ? 0 : 1);
            expect(yield* Ref.get(source.hits)).toBe(miss === "pushed" ? 0 : 1);
            expect((yield* cache.read(id))?.limits?.windows[0]?.usedPercent).toBe(
              miss === "pushed"
                ? stale.windows[0]?.usedPercent
                : expectedProbe.windows[0]?.usedPercent,
            );
          }),
        );
      }
    }),
);
