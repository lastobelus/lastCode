// oxlint-disable effecttsgo/node-builtin-import -- lease wrappers do not require FileSystem/Path services
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as PlatformNodePath from "@effect/platform-node/NodePath";
import * as Quiescence from "@t3tools/shared/Quiescence";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";

const EXCLUSIVE = Number.MAX_SAFE_INTEGER;
const registeredRoots = new Map<string, string>();
const platformLayer = Layer.merge(PlatformNodePath.layer, NodeFileSystem.layer);

export const registerWorkspaceLeaseRoot = Effect.fn("registerWorkspaceLeaseRoot")(function* (
  root: string,
  aliases: ReadonlyArray<string> = [],
) {
  const path = yield* Path.Path;
  // Registration before checkout creation must keep the lease already held by its caller.
  const canonicalRoot = yield* leaseKey(root);
  for (const alias of [root, canonicalRoot, ...aliases])
    registeredRoots.set(path.resolve(alias), canonicalRoot);
}, Effect.provide(platformLayer));

export const retireWorkspaceLeaseAliases = Effect.fn("retireWorkspaceLeaseAliases")(function* (
  root: string,
  aliases: ReadonlyArray<string>,
) {
  const path = yield* Path.Path;
  const lexicalRoot = path.resolve(root);
  const canonicalRoot = yield* leaseKey(root);
  for (const alias of aliases) {
    const resolvedAlias = path.resolve(alias);
    if (
      resolvedAlias !== lexicalRoot &&
      resolvedAlias !== canonicalRoot &&
      registeredRoots.get(resolvedAlias) === canonicalRoot
    )
      registeredRoots.delete(resolvedAlias);
  }
}, Effect.provide(platformLayer));

export const resolveWorkspaceLeaseRoot = Effect.fn("resolveWorkspaceLeaseRoot")(function* (
  cwd: string,
) {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const lexical = path.resolve(cwd);
  const registered = (candidate: string) => {
    let match: { alias: string; root: string } | undefined;
    for (const [alias, root] of registeredRoots) {
      const relative = path.relative(alias, candidate);
      if (
        (relative === "" ||
          (!path.isAbsolute(relative) &&
            relative !== ".." &&
            !relative.startsWith(`..${path.sep}`))) &&
        (match === undefined || alias.length > match.alias.length)
      )
        match = { alias, root };
    }
    return match?.root;
  };
  const known = registered(lexical);
  if (known !== undefined) return known;
  const canonicalPath = yield* leaseKey(cwd);
  const canonical = (yield* HostProcess.isWindows) ? canonicalPath.toLowerCase() : canonicalPath;
  const canonicalKnown = registered(canonical);
  if (canonicalKnown !== undefined) return canonicalKnown;
  for (let candidate = canonical; ; candidate = path.dirname(candidate)) {
    const gitPath = path.join(candidate, ".git");
    const linked = yield* fs.readLink(gitPath).pipe(Effect.isSuccess);
    if (
      !linked &&
      (yield* fs.stat(gitPath).pipe(
        Effect.map((stat) => stat.type === "File" || stat.type === "Directory"),
        Effect.orElseSucceed(() => false),
      ))
    ) {
      registeredRoots.set(candidate, candidate);
      return candidate;
    }
    if (path.dirname(candidate) === candidate) return canonical;
  }
}, Effect.provide(platformLayer));

// Resolve symlinks on the nearest existing ancestor so symlinked parents and
// removed-then-recreated checkouts share one semaphore key across callers.
const canonicalizeLeaseKey = async (cwd: string) => {
  let candidate = cwd;
  const missingSuffix: Array<string> = [];
  let links = 0;
  while (true) {
    try {
      const ancestor = await NodeFSP.realpath(candidate);
      // After missing/.. the next component may be a symlink. Resolve it before any later "..".
      const up = missingSuffix.indexOf("..");
      const rest = up < 0 ? [] : missingSuffix.splice(up + 1);
      const resolved = NodePath.resolve(ancestor, ...missingSuffix);
      if (rest.length === 0) return resolved;
      candidate = [resolved, ...rest].join(NodePath.sep);
      missingSuffix.length = 0;
      continue;
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
        break;
      }
    }
    const linkPath = candidate.replace(NodePath.sep === "/" ? /\/+$/ : /[/\\]+$/, "");
    const parent = NodePath.dirname(linkPath);
    if (!linkPath || parent === linkPath) break;
    const target = await NodeFSP.readlink(linkPath).catch(() => undefined);
    if (target !== undefined) {
      if (++links > 40) break;
      // Let the filesystem follow symlinks before interpreting any ".." components.
      candidate = NodePath.isAbsolute(target) ? target : `${parent}${NodePath.sep}${target}`;
    } else {
      missingSuffix.unshift(NodePath.basename(linkPath));
      candidate = parent;
    }
  }
  return NodePath.resolve(cwd);
};

// Share only in-flight lookups so a later turn cannot race a checkout to the
// same semaphore, and a subsequent operation can still observe a changed link.
const pendingKeys = new Map<string, Promise<string>>();
const leaseKey = (cwd: string) =>
  Effect.promise(() => {
    const pending = pendingKeys.get(cwd);
    if (pending) return pending;
    const key = canonicalizeLeaseKey(cwd).finally(() => pendingKeys.delete(cwd));
    pendingKeys.set(cwd, key);
    return key;
  });

const makeKeyedLease = () => {
  const leases = new Map<
    string,
    { semaphore: Semaphore.Semaphore; users: number; heldPermits: Map<number, number> }
  >();
  return <A, E, R>(
    workspacePath: string,
    permits: number,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> =>
    Effect.withFiber((fiber) => {
      const lease = leases.get(workspacePath) ?? {
        semaphore: Semaphore.makeUnsafe(EXCLUSIVE),
        users: 0,
        heldPermits: new Map<number, number>(),
      };
      // Nested calls can reuse the permits already held by this fiber.
      // A child fiber waits independently, even if it inherited the same context.
      if ((lease.heldPermits.get(fiber.id) ?? 0) >= permits) return effect;
      leases.set(workspacePath, lease);
      lease.users++;
      return lease.semaphore
        .withPermits(permits)(
          Effect.acquireUseRelease(
            Effect.sync(() => {
              lease.heldPermits.set(fiber.id, permits);
            }),
            () => effect,
            () =>
              Effect.sync(() => {
                lease.heldPermits.delete(fiber.id);
              }),
          ),
        )
        .pipe(
          Effect.ensuring(
            Effect.sync(() => {
              lease.users--;
              if (lease.users === 0) leases.delete(workspacePath);
            }),
          ),
        );
    });
};

const workspaceLease = makeKeyedLease();
const checkoutLease = makeKeyedLease();
const terminalLease = makeKeyedLease();
const turnStartLease = makeKeyedLease();

/** Exclusive over the folder: for work that removes, recreates or rewrites it. */
export const withWorkspaceLease = <A, E, R>(
  cwd: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.flatMap(resolveWorkspaceLeaseRoot(cwd), (workspacePath) =>
    workspaceLease(workspacePath, EXCLUSIVE, effect),
  );

/** Keep the resolved workspace protected while allowing other shared users. */
export const withSharedWorkspaceLease = <A, E, R>(
  cwd: string,
  use: (workspaceRoot: string) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.flatMap(resolveWorkspaceLeaseRoot(cwd), (root) => workspaceLease(root, 1, use(root)));

// Aliases can resolve to the same lease, and projects can list checkouts in opposite orders.
export const withTurnStartLeases = <A, E, R>(
  roots: ReadonlyArray<string>,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> => {
  if (roots.length === 1) return withTurnStartLease(roots[0]!, effect);
  return Effect.forEach(roots, (root) => resolveWorkspaceLeaseRoot(root), {
    concurrency: 8,
  }).pipe(
    Effect.flatMap((keys) =>
      [...new Set(keys)]
        .sort()
        .reduceRight(
          (next, key) => workspaceLease(key, 1, turnStartLease(key, EXCLUSIVE, next)),
          effect,
        ),
    ),
  );
};

// Each operation takes the workspace before its specialized lease so an
// exclusive workspace holder can nest operations on the same path.
// Turn startup can recreate the checkout. Keep it apart from terminal startup
// and local Git changes, but let it overlap publishing an already prepared branch.
export const withTurnStartLease = <A, E, R>(
  cwd: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.flatMap(resolveWorkspaceLeaseRoot(cwd), (workspacePath) =>
    workspaceLease(workspacePath, 1, turnStartLease(workspacePath, EXCLUSIVE, effect)),
  );

export type WithLocalChanges = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;

// Keep the branch stable and the directory alive through push and PR creation.
export const withGitActionLease = <A, E, R>(
  cwd: string,
  run: (local: WithLocalChanges) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.flatMap(resolveWorkspaceLeaseRoot(cwd), (workspacePath) =>
    workspaceLease(
      workspacePath,
      1,
      checkoutLease(
        workspacePath,
        EXCLUSIVE,
        Effect.suspend(() => run((effect) => turnStartLease(workspacePath, 1, effect))),
      ),
    ),
  );

// A branch switch may already have passed its idle check. Reserve it before
// waiting for a push, so a later turn cannot start on the outgoing branch.
export const withGitCheckoutLease = <A, E, R>(
  cwd: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.flatMap(resolveWorkspaceLeaseRoot(cwd), (workspacePath) =>
    workspaceLease(
      workspacePath,
      1,
      turnStartLease(workspacePath, 1, checkoutLease(workspacePath, EXCLUSIVE, effect)),
    ),
  );

// Terminal opens on one path exclude each other while allowing Git operations.
export const withTerminalLease = <A, E, R>(
  cwd: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.flatMap(resolveWorkspaceLeaseRoot(cwd), (workspacePath) =>
    workspaceLease(
      workspacePath,
      1,
      terminalLease(workspacePath, EXCLUSIVE, turnStartLease(workspacePath, 1, effect)),
    ),
  );

// A restore rewrites files under its directory, so it must exclude provider
// startup in any overlapping workspace: symlink aliases, parents, and children.
// Restores also call Git work that leases the project root.
interface Reservation {
  readonly cwd: string;
  readonly kind: "restore" | "turn-start";
}

const reservations = new Set<Reservation>();
let reservationReleased = Deferred.makeUnsafe<void>();

// path.relative folds win32 drive-letter case and treats a POSIX backslash as
// part of a name, unlike a raw prefix check.
const contains = (path: Path.Path, parent: string, child: string) => {
  const relative = path.relative(parent, child);
  return (
    relative === "" ||
    (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`))
  );
};

const conflicts = (path: Path.Path, a: Reservation, b: Reservation) =>
  (a.kind === "restore" || b.kind === "restore") &&
  (contains(path, a.cwd, b.cwd) || contains(path, b.cwd, a.cwd));

const reserve = (
  path: Path.Path,
  reservation: Reservation,
  tracker: Quiescence.QuiescenceTracker,
): Effect.Effect<void> =>
  Effect.suspend(() => {
    for (const held of reservations) {
      if (conflicts(path, held, reservation)) {
        return tracker
          .waiting(Deferred.await(reservationReleased))
          .pipe(Effect.andThen(reserve(path, reservation, tracker)));
      }
    }
    reservations.add(reservation);
    return Effect.void;
  });

const release = (reservation: Reservation) =>
  Effect.sync(() => {
    if (!reservations.delete(reservation)) return;
    const released = reservationReleased;
    reservationReleased = Deferred.makeUnsafe<void>();
    Deferred.doneUnsafe(released, Effect.void);
  });

// A worktree removed by storage cleanup is recreated inside the reserved
// section, so resolve its nearest existing ancestor: a symlink alias above it
// must still canonicalize the same on both sides. Walks at most the path depth.
const canonicalize = (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  target: string,
): Effect.Effect<string> =>
  fileSystem.realPath(target).pipe(
    Effect.catchReason("PlatformError", "NotFound", () => {
      const parent = path.dirname(target);
      return parent === target
        ? Effect.succeed(target)
        : canonicalize(fileSystem, path, parent).pipe(
            Effect.map((resolved) => path.join(resolved, path.basename(target))),
          );
    }),
    Effect.orElseSucceed(() => target),
  );

const withReservation =
  (kind: Reservation["kind"]) =>
  <A, E, R>(
    fileSystem: FileSystem.FileSystem,
    path: Path.Path,
    cwd: string,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> =>
    canonicalize(fileSystem, path, cwd).pipe(
      Effect.flatMap((canonical) => {
        const reservation: Reservation = { cwd: canonical, kind };
        return Quiescence.Quiescence.pipe(
          Effect.flatMap((tracker) => reserve(path, reservation, tracker)),
          Effect.andThen(effect),
          Effect.ensuring(release(reservation)),
        );
      }),
    );

/** Exclusive over every overlapping workspace while checkpoint files are restored. */
export const withCheckpointRestoreReservation = withReservation("restore");

/** Waits out overlapping restores; turn startups never wait on each other. */
export const withTurnStartReservation = withReservation("turn-start");
