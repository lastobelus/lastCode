import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";

import type { TerminalProcessSnapshotState } from "./lastcodeTerminalProcessInspection.ts";

const FIRST_INPUT_TIMEOUT = "100 millis";

export interface TerminalInputState {
  /** Queued or executing writes keep automatic cleanup away from the terminal. */
  pendingInputCount: number;
  /** Reservations preserve input order independently of thread-lock scheduling. */
  inputWaiters: Array<Deferred.Deferred<void>>;
  /** Consecutively confirmed root identity observed before input reached the PTY. */
  observedShellName: string | null;
  observedShellSample: { readonly name: string; readonly generation: number } | null;
}

interface TerminalShellState extends TerminalInputState {
  spawnedShellName: string | null;
  captureShellIdentity: Effect.Effect<void> | null;
}

export function makeTerminalInputState(): TerminalInputState {
  return {
    pendingInputCount: 0,
    inputWaiters: [],
    observedShellName: null,
    observedShellSample: null,
  };
}

export function isRecognizedPosixShell(name: string | null): name is string {
  return (
    name !== null &&
    /^(?:sh|ash|dash|bash|zsh|ksh|mksh|pdksh|fish|csh|tcsh|yash|nu|pwsh)$/.test(name)
  );
}

export function clearObservedShellIdentity(session: TerminalInputState): void {
  session.observedShellName = null;
  session.observedShellSample = null;
}

export function observeShellIdentity(
  session: TerminalShellState & TerminalProcessSnapshotState,
  name: string | null | undefined,
  generation: number | undefined,
): void {
  if (session.captureShellIdentity === null) return;
  if (
    generation === undefined ||
    generation < session.processOutputGeneration ||
    name === undefined ||
    !isRecognizedPosixShell(name)
  ) {
    clearObservedShellIdentity(session);
    return;
  }

  const previous = session.observedShellSample;
  if (previous !== null && previous.name === name) {
    if (generation > previous.generation) session.observedShellName = name;
  } else {
    session.observedShellName = null;
  }
  session.observedShellSample = { name, generation };
}

interface ShellIdentitySample {
  readonly identity: string | null;
  readonly generation: number;
}

export function captureTerminalShellIdentity<E>(
  session: TerminalShellState & TerminalProcessSnapshotState,
  readIdentity: Effect.Effect<ShellIdentitySample, E>,
  isCurrentProcess: () => boolean,
): Effect.Effect<void> {
  const isStale = ({ generation }: ShellIdentitySample) =>
    generation < session.processSnapshotGeneration || generation < session.processOutputGeneration;

  return Effect.gen(function* () {
    let previous: ShellIdentitySample | undefined;
    while (true) {
      const next = yield* readIdentity;
      if (previous !== undefined && isStale(previous)) previous = undefined;
      // Output from this terminal can make a shared pending table too old
      // without discarding it for other callers.
      if (isStale(next) || (previous !== undefined && next.generation <= previous.generation)) {
        continue;
      }
      if (
        previous !== undefined &&
        next.identity === previous.identity &&
        isRecognizedPosixShell(next.identity)
      ) {
        return next.identity;
      }
      const hadPrevious = previous !== undefined;
      previous = next;
      if (hadPrevious) yield* Effect.sleep("10 millis");
    }
  }).pipe(
    // Keep one typing bound, after acquiring the lifecycle lock.
    Effect.timeoutOption(FIRST_INPUT_TIMEOUT),
    Effect.map(Option.getOrElse(() => session.observedShellName)),
    Effect.orElseSucceed(() => session.observedShellName),
    Effect.flatMap((identity) =>
      Effect.sync(() => {
        if (isCurrentProcess()) session.spawnedShellName = identity ?? session.observedShellName;
      }),
    ),
  );
}

export function forwardTerminalInput(session: TerminalShellState, forward: () => void): void {
  // A timed-out capture can use only confirmed pre-input observations.
  if (session.captureShellIdentity !== null && session.spawnedShellName === null) {
    session.spawnedShellName = session.observedShellName;
  }
  forward();
  // Forwarding and clearing the first-input gate must be synchronous.
  session.captureShellIdentity = null;
}

export function withTerminalInputReservation<E>(
  session: TerminalShellState & { inputCount: number },
  options: {
    /** The owner must be able to finish while other input waits behind the paste. */
    readonly continuesPaste: boolean;
    readonly forward: Effect.Effect<void, E>;
    readonly prefetchSnapshot: Effect.Effect<unknown>;
    readonly withLifecycleLock: (forward: Effect.Effect<void, E>) => Effect.Effect<void, E>;
  },
): Effect.Effect<void, E> {
  const { continuesPaste, forward, prefetchSnapshot, withLifecycleLock } = options;
  return Effect.acquireUseRelease(
    Effect.sync(() => {
      session.inputCount += 1;
      session.pendingInputCount += 1;
      if (continuesPaste) return null;
      const waiter = Deferred.makeUnsafe<void>();
      session.inputWaiters.push(waiter);
      if (session.inputWaiters.length === 1) Deferred.doneUnsafe(waiter, Effect.void);
      return waiter;
    }),
    (waiter) =>
      Effect.gen(function* () {
        if (waiter === null) return yield* forward;
        if (session.captureShellIdentity === null) {
          yield* Deferred.await(waiter);
          return yield* forward;
        }

        // Overlapping first writes can share the pending scan. Confirm the
        // identity under the lifecycle lock, immediately before forwarding.
        const prefetchFiber = yield* prefetchSnapshot.pipe(
          Effect.ignore,
          Effect.timeoutOption(FIRST_INPUT_TIMEOUT),
          Effect.forkChild({ startImmediately: true }),
        );
        return yield* Deferred.await(waiter).pipe(
          Effect.andThen(
            Effect.suspend(() =>
              // An earlier write may have captured the shell and started a paste.
              // Waiting for that paste must leave the lifecycle lock free.
              session.captureShellIdentity === null ? forward : withLifecycleLock(forward),
            ),
          ),
          Effect.ensuring(Fiber.interrupt(prefetchFiber)),
        );
      }),
    (waiter) =>
      Effect.sync(() => {
        session.pendingInputCount -= 1;
        if (waiter === null) return;
        const index = session.inputWaiters.indexOf(waiter);
        session.inputWaiters.splice(index, 1);
        if (index === 0 && session.inputWaiters[0] !== undefined) {
          Deferred.doneUnsafe(session.inputWaiters[0], Effect.void);
        }
      }),
  );
}
