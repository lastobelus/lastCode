import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type * as Result from "effect/Result";
import type * as Scope from "effect/Scope";

import * as ProcessRunner from "../processRunner.ts";

export interface TerminalProcessSnapshotState {
  processSnapshotGeneration: number;
  processOutputGeneration: number;
}

export function makeTerminalProcessSnapshotState(): TerminalProcessSnapshotState {
  return { processSnapshotGeneration: 0, processOutputGeneration: 0 };
}

export function makeTerminalProcessSnapshots<Snapshot extends object>(
  read: (timeout: Duration.Input) => Effect.Effect<Snapshot>,
  pollTimeout: Duration.Input,
) {
  let processTableGeneration = 0;
  const withGeneration = <A>(sample: Effect.Effect<A>) =>
    Effect.suspend(() => {
      const generation = ++processTableGeneration;
      return sample.pipe(Effect.map((result) => ({ ...result, generation })));
    });
  const fresh = (timeout: Duration.Input) => withGeneration(read(timeout));
  let sharedSnapshot: ReturnType<typeof fresh> | undefined;

  // Spawn and input require a new table. Output invalidates only its session
  // so unrelated terminals can still share pending inspection. A completed
  // zero-TTL table expires before the next call.
  const invalidate = (session: TerminalProcessSnapshotState, outputOnly: boolean) => {
    processTableGeneration += 1;
    if (outputOnly) {
      session.processOutputGeneration = processTableGeneration;
    } else {
      session.processSnapshotGeneration = processTableGeneration;
      sharedSnapshot = undefined;
    }
  };

  const shared = Effect.suspend(() => {
    if (sharedSnapshot !== undefined) return sharedSnapshot;
    const generation = processTableGeneration;
    return Effect.cachedWithTTL(fresh(pollTimeout), 0).pipe(
      Effect.flatMap((cached) => {
        if (generation === processTableGeneration) sharedSnapshot = cached;
        return cached;
      }),
    );
  });

  return { fresh, shared, invalidate, withGeneration };
}

export const readDarwinStartupShellIdentity = Effect.fn("terminal.readDarwinStartupShellIdentity")(
  function* (
    psCommand: string,
    terminalPid: number,
    normalizeRootCommandName: (raw: string, platform: NodeJS.Platform) => string | null,
    workerScope: Scope.Scope,
  ) {
    const processRunner = yield* ProcessRunner.ProcessRunner;
    const probe = processRunner.run({
      command: psCommand,
      args: ["-p", String(terminalPid), "-o", "comm="],
      timeoutBehavior: "timedOutResult",
    });
    // Cancel the probe without making the input deadline wait for process reaping.
    return yield* Effect.acquireUseRelease(
      probe.pipe(Effect.forkIn(workerScope)),
      Fiber.join,
      (fiber) => Effect.sync(() => fiber.interruptUnsafe()),
    ).pipe(
      Effect.map((result) =>
        result.code === 0 &&
        !result.timedOut &&
        !result.stdoutTruncated &&
        !result.stdoutInvalidUtf8
          ? normalizeRootCommandName(result.stdout.trim(), "darwin")
          : null,
      ),
      Effect.orElseSucceed(() => null),
      // Unavailable PID evidence must leave the shared census in the race.
      Effect.flatMap((identity) =>
        identity === null ? Effect.never : Effect.succeed({ identity }),
      ),
    );
  },
);

export function isCurrentProcessTableSnapshot(
  session: TerminalProcessSnapshotState,
  generation: number | undefined,
): boolean {
  return generation === undefined || generation >= session.processSnapshotGeneration;
}

function startupShellIdentity(
  rawObservedName: string,
  observedName: string | null,
  spawnedShellName: string | null,
  platform: NodeJS.Platform,
): string | null {
  if (observedName === null) return null;
  // A truncated Linux name cannot distinguish a long shell from another
  // executable with the same prefix. Count bytes before stripping a login
  // shell's dash, which occupies one of the 15 comm bytes.
  if (
    platform === "linux" &&
    observedName !== spawnedShellName &&
    (Buffer.byteLength(rawObservedName.trim()) === 15 ||
      Buffer.byteLength(observedName) === 15 ||
      (spawnedShellName !== null &&
        Buffer.byteLength(spawnedShellName) > 15 &&
        observedName === Buffer.from(spawnedShellName).subarray(0, 15).toString("utf8")))
  ) {
    return spawnedShellName;
  }
  return observedName;
}

export function readStartupShellIdentity<E>(
  processSnapshot: Effect.Effect<{
    readonly snapshot: Result.Result<{ readonly commandById: ReadonlyMap<number, string> }, E>;
    readonly generation: number;
  }>,
  terminalPid: number,
  spawnedShellName: string | null,
  platform: NodeJS.Platform,
  normalizeRootCommandName: (raw: string, platform: NodeJS.Platform) => string | null,
) {
  return processSnapshot.pipe(
    Effect.flatMap(({ snapshot, generation }) =>
      Effect.fromResult(snapshot).pipe(
        Effect.map((table) => {
          const rawName = table.commandById.get(terminalPid) ?? "";
          return {
            identity: startupShellIdentity(
              rawName,
              normalizeRootCommandName(rawName, platform),
              spawnedShellName,
              platform,
            ),
            generation,
          };
        }),
      ),
    ),
  );
}

export function inspectTerminalRoot(
  rawShellName: string,
  shellName: string | null,
  spawnedShellName: string | null,
  platform: NodeJS.Platform,
  beforeFirstInput: boolean,
  interactiveShells: ReadonlySet<string>,
) {
  // POSIX exec replaces the shell while retaining the PTY root PID. It can
  // run real work without any child processes. Linux comm can truncate names
  // to 15 bytes, so matching a long shell's truncated prefix cannot prove it
  // is still the shell. Keep ambiguous roots active until a full name matches.
  const shellIdentity = beforeFirstInput
    ? startupShellIdentity(rawShellName, shellName, spawnedShellName, platform)
    : spawnedShellName;
  // Without a pre-input observation, an idle wrapper and a childless exec
  // cannot be distinguished. Keep the root owned instead of closing it,
  // including when a later snapshot omits its name.
  const rootIsCommand =
    spawnedShellName !== null &&
    shellName !== null &&
    shellName !== spawnedShellName &&
    !interactiveShells.has(shellName);
  const rootIsActive =
    platform !== "win32" &&
    (rootIsCommand ||
      (!beforeFirstInput && shellIdentity === null) ||
      (shellName !== null &&
        (shellName !== shellIdentity ||
          (platform === "linux" &&
            (Buffer.byteLength(rawShellName.trim()) === 15 ||
              Buffer.byteLength(shellName) === 15)))));

  return {
    rootIsActive,
    startupIdentity: beforeFirstInput ? { startupShellName: shellIdentity } : {},
  };
}
