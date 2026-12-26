import {
  PEER_USAGE_ROUTE,
  PEER_USAGE_VERSION,
  PeerUsageRequest,
  PeerUsageResponse,
  type PeerUsageAccount,
} from "@t3tools/contracts/peerUsage";
import type { PeerLink } from "@t3tools/contracts/peerLink";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as ByteSize from "effect/ByteSize";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { LINK_EXPIRES_AT_HEADER } from "../mcp/McpInvocationContext.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProviderUsageCache from "./ProviderUsageCache.ts";
import { localPeerObservation, sameUsageAccount } from "./peerUsageObservation.ts";

const PEER_DEADLINE = "1 second";
const maxBody = ByteSize.bytes(64 * 1024);
const noStore = { "cache-control": "no-store" };
const emptyResponse = (status: number) => HttpServerResponse.empty({ status, headers: noStore });
const decodeRequest = HttpServerRequest.schemaBodyJson(PeerUsageRequest);
const encodeRequest = HttpClientRequest.schemaBodyJson(PeerUsageRequest);
const decodeResponse = Schema.decodeUnknownEffect(PeerUsageResponse);
const encodeResponse = HttpServerResponse.schemaJson(PeerUsageResponse);

const readRequest = (account: PeerUsageAccount) =>
  ({ type: "read", version: PEER_USAGE_VERSION, account }) as const;

export const routeLayer = Layer.unwrap(
  Effect.gen(function* () {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const links = yield* PeerLinks.PeerLinks;
    const cache = yield* ProviderUsageCache.ProviderUsageCache;
    return HttpRouter.add(
      "POST",
      PEER_USAGE_ROUTE,
      Effect.fn("PeerUsageExchange.route")(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        if (request.headers.origin !== undefined) return emptyResponse(403);
        const caller = yield* auth.authenticateMcpClient(request).pipe(Effect.option);
        if (Option.isNone(caller)) return emptyResponse(401);
        if (!caller.value.peerLink || links.disabled !== undefined) return emptyResponse(403);

        const decoded = yield* decodeRequest.pipe(
          Effect.provideService(HttpIncomingMessage.MaxBodySize, maxBody),
          Effect.option,
        );
        if (Option.isNone(decoded)) return emptyResponse(400);
        const input = decoded.value;
        if (input.type === "publish" && caller.value.access === "read-only") {
          return emptyResponse(403);
        }
        const reading =
          input.type === "read"
            ? yield* cache.readForPeer(input.account)
            : yield* cache.receive(input.observation).pipe(Effect.as(null));
        const expiresAt = caller.value.linkExpiresAt;
        return yield* encodeResponse(reading, {
          headers: expiresAt
            ? { ...noStore, [LINK_EXPIRES_AT_HEADER]: DateTime.formatIso(expiresAt) }
            : noStore,
        }).pipe(Effect.orElseSucceed(() => emptyResponse(500)));
      }),
    );
  }),
);

export class PeerUsageExchange extends Context.Service<
  PeerUsageExchange,
  { readonly synchronize: (account: PeerUsageAccount) => Effect.Effect<void> }
>()("t3/usage/PeerUsageExchange") {}

const make = Effect.gen(function* () {
  const links = yield* PeerLinks.PeerLinks;
  const cache = yield* ProviderUsageCache.ProviderUsageCache;
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const http = yield* HttpClient.HttpClient;
  const scope = yield* Effect.scope;
  const pending = yield* Ref.make(new Map<string, Deferred.Deferred<void>>());
  const published = yield* Ref.make(new Map<string, number>());

  const requestUsage = Effect.fn("PeerUsageExchange.requestUsage")(function* (
    peer: PeerLinks.ResolvedPeerLink,
    input: PeerUsageRequest,
  ) {
    const request = yield* HttpClientRequest.post(new URL(PEER_USAGE_ROUTE, peer.url)).pipe(
      HttpClientRequest.bearerToken(peer.token),
      encodeRequest(input),
    );
    const response = yield* http
      .execute(request)
      .pipe(Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }));
    if (response.status !== 200) return null;
    const reading = yield* response.json.pipe(
      Effect.provideService(HttpIncomingMessage.MaxBodySize, maxBody),
      Effect.flatMap(decodeResponse),
    );
    const expiresAt = DateTime.make(response.headers[LINK_EXPIRES_AT_HEADER] ?? "");
    if (Option.isSome(expiresAt))
      yield* links.recordExpiry(peer.link.environmentId, expiresAt.value);
    return reading;
  }, Effect.scoped);

  const exchange = Effect.fn("PeerUsageExchange.exchange")(function* (
    stored: PeerLink,
    input: PeerUsageRequest,
  ) {
    const peer = yield* links.resolve(stored.environmentId, { refreshLabel: false });
    if (
      peer.capabilities.linkUsageObservationsVersion !== PEER_USAGE_VERSION ||
      (input.type === "publish" && peer.link.access === "read-only")
    ) {
      return;
    }
    const account = input.type === "read" ? input.account : input.observation.account;
    const reading = yield* requestUsage(peer, readRequest(account));
    if (!reading || !sameUsageAccount(account, reading.account)) return;
    if (input.type === "read") {
      const observation = reading.observation;
      if (observation && sameUsageAccount(account, observation.account)) {
        yield* cache.receive(observation);
      }
      return;
    }
    // A peer must confirm the account before we send windows. Recheck our login after the round trip.
    const local = (yield* cache.readForPeer(account))?.observation;
    if (local?.checkedAt === input.observation.checkedAt) {
      yield* requestUsage(peer, { type: "publish", observation: local });
    }
  });

  const exchangeWithPeers = Effect.fn("PeerUsageExchange.exchangeWithPeers")(
    function* (input: PeerUsageRequest) {
      if (!links.listStored || links.disabled !== undefined) return;
      const peers = yield* links.listStored;
      yield* Effect.forEach(
        peers,
        (peer) =>
          input.type === "publish" && peer.access === "read-only"
            ? Effect.void
            : exchange(peer, input).pipe(Effect.ignore),
        { concurrency: "unbounded", discard: true },
      );
    },
    (effect) => effect.pipe(Effect.timeout(PEER_DEADLINE), Effect.ignore),
  );

  const synchronize = Effect.fn("PeerUsageExchange.synchronize")(function* (
    account: PeerUsageAccount,
  ) {
    yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const { completion, start } = yield* Ref.modify(
          pending,
          (
            current,
          ): readonly [
            { readonly completion: Deferred.Deferred<void>; readonly start: boolean },
            Map<string, Deferred.Deferred<void>>,
          ] => {
            const existing = current.get(account.accountKey);
            if (existing) return [{ completion: existing, start: false }, current];
            const completion = Deferred.makeUnsafe<void>();
            return [
              { completion, start: true },
              new Map(current).set(account.accountKey, completion),
            ];
          },
        );
        if (start) {
          yield* restore(exchangeWithPeers(readRequest(account))).pipe(
            Effect.onExit((exit) =>
              Ref.update(pending, (current) => {
                const next = new Map(current);
                next.delete(account.accountKey);
                return next;
              }).pipe(Effect.andThen(Deferred.done(completion, exit))),
            ),
            Effect.forkIn(scope, { startImmediately: true }),
          );
        }
        yield* restore(Deferred.await(completion));
      }),
    );
  });

  const publishProbes = Effect.fn("PeerUsageExchange.publishProbes")(function* (
    providers: ReadonlyArray<ServerProvider>,
  ) {
    const now = yield* Clock.currentTimeMillis;
    for (const provider of providers) {
      const observation = localPeerObservation(provider, now);
      if (!observation) continue;
      const key = observation.account.accountKey;
      const time = Date.parse(observation.checkedAt);
      const fresh = yield* Ref.modify(published, (current) =>
        time > (current.get(key) ?? -Infinity)
          ? ([true, new Map(current).set(key, time)] as const)
          : ([false, current] as const),
      );
      if (fresh) {
        yield* exchangeWithPeers({ type: "publish", observation }).pipe(Effect.forkIn(scope));
      }
    }
  });
  yield* registry.streamChanges.pipe(
    Stream.runForEach(publishProbes),
    Effect.forkScoped({ startImmediately: true }),
  );
  yield* registry.getProviders.pipe(Effect.flatMap(publishProbes));

  return PeerUsageExchange.of({ synchronize });
});

export const layer = Layer.effect(PeerUsageExchange, make);
