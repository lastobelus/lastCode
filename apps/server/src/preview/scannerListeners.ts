import { sameOwner } from "./scannerSnapshot.ts";
import { type ServerOwner, UNOWNED } from "./scannerState.ts";
import type { DiscoveredLocalServer } from "@t3tools/contracts/preview";
import { LSOF_LOCAL_HOST_TOKENS } from "@t3tools/shared/preview";

export const validPort = (port: number) => Number.isInteger(port) && port > 0 && port < 65536;
const parsePortFromLsofName = (name: string): number | null => {
  const trimmed = name.split(" ", 1)[0]?.trim() ?? "";
  if (trimmed.length === 0) return null;
  const lastColon = trimmed.lastIndexOf(":");
  if (lastColon < 0) return null;
  const hostPart = trimmed.slice(0, lastColon);
  const portPart = trimmed.slice(lastColon + 1);
  if (!LSOF_LOCAL_HOST_TOKENS.has(hostPart)) return null;
  const port = Number.parseInt(portPart, 10);
  return validPort(port) ? port : null;
};

/** Processes holding a loopback or wildcard listener in `lsof -F pcn` output. */
export const lsofProcessIds = (raw: string): ReadonlyArray<number> => {
  const pids = new Set<number>();
  let pid: number | null = null;
  for (const line of raw.split("\n")) {
    if (line.startsWith("p")) {
      const parsed = Number.parseInt(line.slice(1), 10);
      pid = Number.isFinite(parsed) && parsed > 0 ? parsed : null;
    } else if (
      line.startsWith("n") &&
      pid !== null &&
      parsePortFromLsofName(line.slice(1)) !== null
    ) {
      pids.add(pid);
    }
  }
  return [...pids];
};

interface PortListener {
  readonly processIds: Set<number>;
  readonly processNames: Set<string>;
  unattributed: boolean;
}
const newListener = (): PortListener => ({
  processIds: new Set(),
  processNames: new Set(),
  unattributed: false,
});
const listServers = (
  listeners: Map<number, PortListener>,
  owners: ReadonlyMap<number, ServerOwner>,
) => {
  return [...listeners]
    .map(([port, listener]): DiscoveredLocalServer => {
      const processIds = [...listener.processIds];
      const resolvedOwners = processIds.map((processId) => owners.get(processId));
      const firstOwner = resolvedOwners[0];
      const owner =
        !listener.unattributed &&
        firstOwner !== undefined &&
        resolvedOwners.every((candidate) => sameOwner(candidate, firstOwner))
          ? firstOwner
          : UNOWNED;
      return {
        host: "localhost",
        port,
        url: `http://localhost:${port}`,
        processName: listener.processNames.values().next().value ?? null,
        pid: processIds.length === 1 ? (processIds[0] ?? null) : null,
        ...owner,
      };
    })
    .toSorted((left, right) => left.port - right.port);
};

export const parseLsofOutput = (
  raw: string,
  owners: ReadonlyMap<number, ServerOwner> = new Map(),
): ReadonlyArray<DiscoveredLocalServer> => {
  const listeners = new Map<number, PortListener>();
  let pid: number | null = null;
  let processName: string | null = null;

  for (const line of raw.split("\n")) {
    if (line.length === 0) continue;
    const tag = line.charAt(0);
    const value = line.slice(1);
    if (tag === "p") {
      const parsed = Number.parseInt(value, 10);
      pid = Number.isFinite(parsed) && parsed > 0 ? parsed : null;
      processName = null;
      continue;
    }
    if (tag === "c") {
      processName = value.trim() || null;
      continue;
    }
    if (tag === "n") {
      const portMatch = parsePortFromLsofName(value);
      if (portMatch == null) continue;
      const entry = listeners.get(portMatch) ?? newListener();
      if (pid === null) entry.unattributed = true;
      else entry.processIds.add(pid);
      if (processName !== null) entry.processNames.add(processName);
      listeners.set(portMatch, entry);
    }
  }
  return listServers(listeners, owners);
};

export const readSsListeners = (raw: string) => {
  const listeners = new Map<number, PortListener>();
  for (const line of raw.split(/\r?\n/u)) {
    const fields = line.trim().split(/\s+/u);
    if (fields[0] !== "LISTEN") continue;
    const localAddress = fields[3];
    if (!localAddress) continue;
    const lastColon = localAddress.lastIndexOf(":");
    if (lastColon < 0) continue;
    const host = localAddress.slice(0, lastColon);
    const port = Number(localAddress.slice(lastColon + 1));
    if (!LSOF_LOCAL_HOST_TOKENS.has(host) || !validPort(port)) {
      continue;
    }

    const entry = listeners.get(port) ?? newListener();
    const processIds = [...line.matchAll(/pid=(\d+)/gu)]
      .map((match) => Number(match[1]))
      .filter((processId) => Number.isInteger(processId) && processId > 0);
    const processNames = [...line.matchAll(/\(\("([^"]+)"/gu)].map((match) => match[1]!);
    if (processIds.length === 0) entry.unattributed = true;
    for (const processId of processIds) entry.processIds.add(processId);
    for (const processName of processNames) entry.processNames.add(processName);
    listeners.set(port, entry);
  }
  return {
    processIds: [
      ...new Set([...listeners.values()].flatMap((listener) => [...listener.processIds])),
    ],
    servers: (owners: ReadonlyMap<number, ServerOwner>) => listServers(listeners, owners),
  };
};
