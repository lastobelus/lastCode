import * as NodeWorkerThreads from "node:worker_threads";

import { rawAsset } from "../rawAsset.ts";
import { validPort } from "./scannerListeners.ts";
import { type ScannerResources, type ServerOwner, UNOWNED } from "./scannerState.ts";
import type { DiscoveredLocalServer } from "@t3tools/contracts/preview";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as RcRef from "effect/RcRef";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

const PROC_FD_WALK_LIMIT = 50_000;
const SOCKET_OWNER_ATTEMPTS = 3;

// Larger process tables are walked in a worker; small ones keep the Effect walk.
const PROC_FD_WORKER_MIN_PIDS = 128;
const PROC_FD_WORKER_IDLE = Duration.minutes(1);

const ProcFdWalk = Schema.Struct({
  owners: Schema.Array(
    Schema.Tuple([
      Schema.String,
      Schema.Struct({ pid: Schema.Number, processName: Schema.NullOr(Schema.String) }),
    ]),
  ),
  budget: Schema.Number,
});
const decodeProcFdWalk = Schema.decodeUnknownOption(ProcFdWalk);

class ProcFdWorkerStartError extends Schema.TaggedError<ProcFdWorkerStartError>()(
  "ProcFdWorkerStartError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Failed to start the socket owner worker.";
  }
}

const PROC_TCP_LISTEN = "0A";

/** Each 32-bit word of the hex address is little-endian. */
const procLocalAddress = (hex: string): boolean => {
  if (hex.length === 8) {
    return hex === "00000000" || hex === "0100007F";
  }
  if (hex.length !== 32) return false;
  if (hex === "0".repeat(32) || hex === `${"0".repeat(24)}01000000`) return true;
  return hex.startsWith(`${"0".repeat(16)}FFFF0000`) && procLocalAddress(hex.slice(24));
};

const parseProcNetTcp = (
  raw: string,
): ReadonlyArray<{ readonly port: number; readonly inode: string }> => {
  const listeners: Array<{ port: number; inode: string }> = [];
  for (const line of raw.split("\n").slice(1)) {
    const fields = line.trim().split(/\s+/);
    const [address, portHex] = fields[1]?.split(":") ?? [];
    if (fields[3] !== PROC_TCP_LISTEN || !address || !portHex) continue;
    if (!procLocalAddress(address.toUpperCase())) continue;
    const port = Number.parseInt(portHex, 16);
    const inode = fields[9];
    if (!validPort(port) || !inode) continue;
    listeners.push({ port, inode });
  }
  return listeners;
};

export const makeProcScan = Effect.fnUntraced(function* (resources: ScannerResources) {
  const { fileSystem, hostPlatform, lsofMissingRef, socketOwnersRef, socketOwnerMissesRef } =
    resources;

  const walkProcFds = Effect.fnUntraced(function* (
    pids: ReadonlyArray<string>,
    inodes: ReadonlySet<string>,
  ) {
    const owners = new Map<string, { pid: number; processName: string | null }>();
    let budget = PROC_FD_WALK_LIMIT;
    for (const pidText of pids) {
      if (owners.size === inodes.size || budget <= 0) break;
      const fds = yield* fileSystem
        .readDirectory(`/proc/${pidText}/fd`)
        .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
      const walked = fds.slice(0, budget);
      budget -= walked.length;
      const links = yield* Effect.forEach(
        walked,
        (fd) =>
          fileSystem.readLink(`/proc/${pidText}/fd/${fd}`).pipe(Effect.orElseSucceed(() => "")),
        { concurrency: 16 },
      );
      const held = links.flatMap((link) => /^socket:\[(\d+)\]$/.exec(link)?.[1] ?? []);
      const matched = held.filter((inode) => inodes.has(inode) && !owners.has(inode));
      if (matched.length === 0) continue;
      const processName = yield* fileSystem.readFileString(`/proc/${pidText}/comm`).pipe(
        Effect.map((name) => name.trim() || null),
        Effect.orElseSucceed(() => null),
      );
      for (const inode of matched) owners.set(inode, { pid: Number(pidText), processName });
    }
    return { owners, budget };
  });

  const procFdWorkerRef = yield* RcRef.make({
    acquire: Effect.acquireRelease(
      Effect.try({
        try: () => {
          const worker = new NodeWorkerThreads.Worker(
            rawAsset("preview/procSocketOwners.raw.cjs"),
            {
              eval: true,
            },
          );
          // A worker can die between walks, when no walk is listening for it.
          const exited = Deferred.makeUnsafe<null>();
          worker.on("error", () => {});
          worker.once("exit", () => Deferred.doneUnsafe(exited, Effect.succeed(null)));
          worker.unref();
          return { worker, exited };
        },
        catch: (cause) => new ProcFdWorkerStartError({ cause }),
      }),
      ({ worker }) =>
        Effect.sync(() => {
          void worker.terminate().catch(() => {});
        }),
    ),
    idleTimeToLive: PROC_FD_WORKER_IDLE,
  });

  // Null when the worker failed. Scans are serialized, so a worker has one walk at a time.
  const walkProcFdsInWorker = Effect.fnUntraced(
    function* (pids: ReadonlyArray<string>, inodes: ReadonlySet<string>) {
      const { worker, exited } = yield* RcRef.get(procFdWorkerRef);
      const walk = yield* Effect.callback<typeof ProcFdWalk.Type | null>((resume) => {
        worker.once("message", (reply) =>
          resume(Effect.succeed(Option.getOrNull(decodeProcFdWalk(reply)))),
        );
        worker.postMessage({ pids, inodes, budget: PROC_FD_WALK_LIMIT }, []);
      }).pipe(
        Effect.raceFirst(Deferred.await(exited)),
        // A walk cannot be cancelled; drop its worker so the next walk never reads a late reply.
        Effect.onInterrupt(() => RcRef.invalidate(procFdWorkerRef)),
      );
      if (walk === null) {
        yield* RcRef.invalidate(procFdWorkerRef);
        return null;
      }
      return { owners: new Map(walk.owners), budget: walk.budget };
    },
    Effect.scoped,
    Effect.catchTags({ ProcFdWorkerStartError: () => Effect.succeed(null) }),
  );

  const findSocketOwners = Effect.fn("PortDiscovery.findSocketOwners")(function* (
    inodes: ReadonlySet<string>,
  ) {
    const entries = yield* fileSystem.readDirectory("/proc").pipe(Effect.option);
    if (Option.isNone(entries)) return null;
    const pids = entries.value.filter((entry) => /^\d+$/.test(entry));
    const { owners, budget } =
      (pids.length >= PROC_FD_WORKER_MIN_PIDS ? yield* walkProcFdsInWorker(pids, inodes) : null) ??
      (yield* walkProcFds(pids, inodes));
    const lsofMissing = yield* Ref.get(lsofMissingRef);
    return budget <= 0 && owners.size < inodes.size && !lsofMissing ? null : owners;
  });

  /**
   * Linux listeners from `/proc/net/tcp{,6}`, for hosts without `lsof`. Null
   * when neither file is readable, so discovery tries the next listener source.
   */
  const scanProcListeners = Effect.fn("PortDiscovery.scanProcListeners")(function* (
    resolveOwners: (pids: ReadonlyArray<number>) => Effect.Effect<ReadonlyMap<number, ServerOwner>>,
  ) {
    if (hostPlatform !== "linux") return null;
    const tables = yield* Effect.forEach(["/proc/net/tcp", "/proc/net/tcp6"], (path) =>
      fileSystem.readFileString(path).pipe(
        // Kernels without IPv6 omit tcp6; a denied table can hide listeners on a shared port.
        Effect.catchIf(
          (error) => error.reason._tag === "NotFound",
          () => Effect.succeed(null),
        ),
        Effect.option,
      ),
    );
    if (tables.some(Option.isNone)) return null;
    const readable = tables.flatMap((table) =>
      Option.isSome(table) && table.value !== null ? [table.value] : [],
    );
    if (
      readable.length === 0 ||
      readable.some(
        (table) => !/^\s*sl\s+local_address\s+(?:rem|remote)_address\s+st\s/.test(table),
      )
    )
      return null;
    const listeners = readable.flatMap(parseProcNetTcp);
    const known = yield* Ref.get(socketOwnersRef);
    const knownMisses = yield* Ref.get(socketOwnerMissesRef);
    const inodes = new Set(listeners.map((listener) => listener.inode));
    // Walk fds only for unowned sockets; stop after repeated misses for inaccessible or exited processes.
    const unseen = new Set(
      [...inodes].filter(
        (inode) => !known.has(inode) && (knownMisses.get(inode) ?? 0) < SOCKET_OWNER_ATTEMPTS,
      ),
    );
    const found = unseen.size === 0 ? new Map() : yield* findSocketOwners(unseen);
    if (found === null) return null;
    const owners = new Map([...known, ...found].filter(([inode]) => inodes.has(inode)));
    const misses = new Map([...knownMisses].filter(([inode]) => inodes.has(inode)));
    for (const inode of unseen) {
      if (!found.has(inode)) misses.set(inode, (misses.get(inode) ?? 0) + 1);
    }
    yield* Ref.set(socketOwnersRef, owners);
    yield* Ref.set(socketOwnerMissesRef, misses);
    const serverOwners = yield* resolveOwners([
      ...new Set([...owners.values()].map(({ pid }) => pid)),
    ]);
    const seen = new Map<number, DiscoveredLocalServer>();
    for (const { port, inode } of listeners) {
      const socketOwner = owners.get(inode) ?? null;
      const owner = socketOwner === null ? undefined : serverOwners.get(socketOwner.pid);
      const existing = seen.get(port);
      if (existing && (existing.pid !== null || socketOwner === null)) {
        if (owner === undefined) seen.set(port, { ...existing, ...UNOWNED });
        continue;
      }
      seen.set(port, {
        host: "localhost",
        port,
        url: `http://localhost:${port}`,
        processName: socketOwner?.processName ?? null,
        pid: socketOwner?.pid ?? null,
        ...(existing ? UNOWNED : (owner ?? UNOWNED)),
      });
    }
    return {
      listeners: [...seen.values()].toSorted((left, right) => left.port - right.port),
      owners: serverOwners,
    };
  });

  return scanProcListeners;
});
