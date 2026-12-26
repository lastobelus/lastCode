import type { ServerOwner } from "./scannerState.ts";
import {
  CONFIGURED_LOCAL_SERVER_URLS_MAX_ITEMS,
  type DiscoveredLocalServer,
  PREVIEW_URL_MAX_LENGTH,
} from "@t3tools/contracts/preview";
import { isLoopbackHost } from "@t3tools/shared/preview";

export interface WebProbeGroup {
  readonly server: DiscoveredLocalServer;
  readonly url: string;
  readonly configuredKey: string;
}

export interface WebProbeSnapshot {
  readonly discovered: ReadonlyArray<DiscoveredLocalServer>;
  readonly configured: ReadonlyMap<string, DiscoveredLocalServer>;
}

const parseConfiguredUrl = (raw: string): URL | null => {
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (!isLoopbackHost(url.hostname)) return null;
    return url;
  } catch {
    return null;
  }
};

export const localServerKey = (host: string, port: number): string =>
  `${isLoopbackHost(host) ? "loopback" : host.toLowerCase()}:${port}`;

export const urlPort = (url: URL): number =>
  url.port.length > 0 ? Number.parseInt(url.port, 10) : url.protocol === "http:" ? 80 : 443;

export const webProbeCacheKey = (raw: string): string => {
  const url = new URL(raw);
  url.hash = "";
  return url.href;
};

export const normalizeConfiguredUrls = (urls: ReadonlyArray<string>): ReadonlyArray<string> => [
  ...new Set(
    urls
      .slice(0, CONFIGURED_LOCAL_SERVER_URLS_MAX_ITEMS)
      .filter((raw) => raw.length <= PREVIEW_URL_MAX_LENGTH)
      .map(parseConfiguredUrl)
      .filter((url): url is URL => url !== null && url.href.length <= PREVIEW_URL_MAX_LENGTH)
      .map((url) => {
        if (url.hostname === "0.0.0.0") url.hostname = "localhost";
        return url.href;
      })
      .filter((url) => url.length <= PREVIEW_URL_MAX_LENGTH),
  ),
];

const configuredSnapshot = (snapshot: WebProbeSnapshot, configuredUrls: ReadonlyArray<string>) => {
  const visibleByServer = new Map<string, DiscoveredLocalServer>();
  const firstConfiguredByServer = new Map<string, string>();
  for (const raw of normalizeConfiguredUrls(configuredUrls)) {
    const url = new URL(raw);
    const port = urlPort(url);
    const serverKey = localServerKey(url.hostname, port);
    if (!firstConfiguredByServer.has(serverKey)) firstConfiguredByServer.set(serverKey, raw);
    if (visibleByServer.has(serverKey)) continue;
    const configured = snapshot.configured.get(webProbeCacheKey(raw));
    if (configured) visibleByServer.set(serverKey, { ...configured, url: raw });
  }

  return { visibleByServer, firstConfiguredByServer };
};

export const projectWebProbeSnapshot = (
  snapshot: WebProbeSnapshot,
  configuredUrls: ReadonlyArray<string>,
): ReadonlyArray<DiscoveredLocalServer> => {
  const { visibleByServer, firstConfiguredByServer } = configuredSnapshot(snapshot, configuredUrls);
  // An owned listener whose configured check failed still opens at this caller's configured URL.
  for (const server of snapshot.discovered) {
    const key = localServerKey(server.host, server.port);
    if (visibleByServer.has(key)) continue;
    const configuredUrl = firstConfiguredByServer.get(key);
    visibleByServer.set(key, configuredUrl ? { ...server, url: configuredUrl } : server);
  }
  return [...visibleByServer.values()].toSorted((left, right) => left.port - right.port);
};

export const sameOwner = (a: ServerOwner | undefined, b: ServerOwner): boolean =>
  a !== undefined &&
  a.terminal?.threadId === b.terminal?.threadId &&
  a.terminal?.terminalId === b.terminal?.terminalId &&
  a.agent?.threadId === b.agent?.threadId;

const sameAddress = (a: DiscoveredLocalServer, b: DiscoveredLocalServer) =>
  a.host === b.host && a.port === b.port && a.url === b.url;

const sameServer = (a: DiscoveredLocalServer, b: DiscoveredLocalServer) =>
  sameAddress(a, b) && a.processName === b.processName && a.pid === b.pid && sameOwner(a, b);

export const serversEqual = (
  left: ReadonlyArray<DiscoveredLocalServer>,
  right: ReadonlyArray<DiscoveredLocalServer>,
): boolean => {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i];
    const b = right[i];
    if (!a || !b) return false;
    if (!sameServer(a, b)) return false;
  }
  return true;
};
