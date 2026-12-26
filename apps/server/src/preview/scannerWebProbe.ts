import {
  type WebProbeGroup,
  type WebProbeSnapshot,
  localServerKey,
  urlPort,
  webProbeCacheKey,
} from "./scannerSnapshot.ts";
import { type ScannerResources, isOwned } from "./scannerState.ts";
import type { DiscoveredLocalServer } from "@t3tools/contracts/preview";
import { isLoopbackHost } from "@t3tools/shared/preview";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

const WEB_PROBE_TIMEOUT = Duration.seconds(1);
const WEB_PROBE_CACHE_TTL_MS = Duration.toMillis(Duration.seconds(15));

const WEB_PROBE_CONCURRENCY = 16;
const NAVIGATION_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const makeWebProbeGroups = (
  servers: ReadonlyArray<DiscoveredLocalServer>,
  configuredUrls: ReadonlyArray<string>,
): ReadonlyArray<WebProbeGroup> => {
  const serversByKey = new Map(
    servers.map((server) => [localServerKey(server.host, server.port), server] as const),
  );
  const groups: WebProbeGroup[] = [];
  const configuredResources = new Set<string>();

  for (const raw of configuredUrls) {
    const url = new URL(raw);
    const port = urlPort(url);
    const key = localServerKey(url.hostname, port);
    const resourceKey = webProbeCacheKey(raw);
    if (configuredResources.has(resourceKey)) continue;
    configuredResources.add(resourceKey);
    groups.push({
      server: serversByKey.get(key) ?? {
        host: url.hostname,
        port,
        url: raw,
        processName: null,
        pid: null,
        terminal: null,
      },
      url: raw,
      configuredKey: resourceKey,
    });
  }

  return groups;
};

export const makeWebProbe = ({
  httpClient,
  loopbackHttpsClient,
  webProbeCacheRef,
}: ScannerResources) => {
  const probeWebUrl = Effect.fn("PortDiscovery.probeWebUrl")((url: string) =>
    httpClient.get(url).pipe(
      Effect.catch((error) => {
        const target = new URL(url);
        // Readiness for local dev certificates never relaxes remote TLS or follows redirects.
        return target.protocol === "https:" && isLoopbackHost(target.hostname)
          ? loopbackHttpsClient.get(url)
          : Effect.fail(error);
      }),
      Effect.map((response) => {
        const location = response.headers.location?.trim();
        if (NAVIGATION_REDIRECT_STATUSES.has(response.status) && location) return { isWeb: true };
        if (response.status < 200 || response.status >= 300) return null;
        if (response.status === 204 || response.status === 205) return null;
        const contentType = response.headers["content-type"]
          ?.split(";", 1)[0]
          ?.trim()
          .toLowerCase();
        const isWeb = contentType === "text/html" || contentType === "application/xhtml+xml";
        return isWeb ||
          contentType === "application/pdf" ||
          /^(image|audio|video)\//.test(contentType ?? "")
          ? { isWeb }
          : null;
      }),
      Effect.scoped,
      Effect.timeoutOption(WEB_PROBE_TIMEOUT),
      Effect.map(Option.getOrNull),
      Effect.orElseSucceed(() => null),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
    ),
  );
  // Only configured URLs are requested. Owned listeners are listed as plain HTTP without a
  // request: owning a process says nothing about its protocol, and HTTP or TLS bytes break
  // binary ones such as Unity's test runner or Steam's IPC.
  // Idle polls omit this span; requested scans and uncached probes retain their own spans.
  const probeWebServers = Effect.fnUntraced(function* (
    servers: ReadonlyArray<DiscoveredLocalServer>,
    configuredUrls: ReadonlyArray<string>,
  ) {
    const nowMillis = yield* Clock.currentTimeMillis;
    const cached = yield* Ref.get(webProbeCacheRef);
    const groups = makeWebProbeGroups(servers, configuredUrls);
    const probed = yield* Effect.forEach(
      groups,
      (group) => {
        const { pid } = group.server;
        const cachedProbe = cached.get(group.configuredKey);
        return cachedProbe?.pid === pid &&
          cachedProbe.expiresAtMillis > nowMillis &&
          cachedProbe.isResource
          ? Effect.succeed({ group, probe: cachedProbe, fresh: false })
          : probeWebUrl(group.url).pipe(
              Effect.map((result) => ({
                group,
                probe: {
                  pid,
                  isWeb: result?.isWeb ?? false,
                  isResource: result !== null,
                  expiresAtMillis: 0,
                },
                fresh: true,
              })),
            );
      },
      { concurrency: WEB_PROBE_CONCURRENCY },
    );
    const completedAtMillis = yield* Clock.currentTimeMillis;
    const nextCache = new Map(
      [...cached].filter(([, probe]) => probe.expiresAtMillis > completedAtMillis),
    );
    const configured = new Map<string, DiscoveredLocalServer>();
    for (const { group, probe, fresh } of probed) {
      nextCache.set(
        group.configuredKey,
        fresh ? { ...probe, expiresAtMillis: completedAtMillis + WEB_PROBE_CACHE_TTL_MS } : probe,
      );
      if (probe.isResource)
        configured.set(group.configuredKey, { ...group.server, url: group.url });
    }
    yield* Ref.set(webProbeCacheRef, nextCache);
    return { discovered: servers.filter(isOwned), configured } satisfies WebProbeSnapshot;
  });

  return probeWebServers;
};
