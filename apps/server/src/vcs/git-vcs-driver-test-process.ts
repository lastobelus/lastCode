import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Ref from "effect/Ref";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { makeGitVcsDriverCore } from "./GitVcsDriverCore.ts";
import { layerServerConfig } from "./git-vcs-driver-test-repository.ts";

const completedHandle = ({
  exitCode,
  stdout = Stream.empty,
  stderr = Stream.empty,
}: {
  exitCode: number;
  stdout?: Stream.Stream<Uint8Array>;
  stderr?: Stream.Stream<Uint8Array>;
}) =>
  ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exitCode)),
    exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(exitCode) }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout,
    stderr,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });

export const makeNonRepositoryHandle = () =>
  completedHandle({
    exitCode: 128,
    stderr: Stream.encodeText(Stream.make("fatal: not a git repository")),
  });

export const makeSuccessfulHandle = (stdout: string) =>
  completedHandle({ exitCode: 0, stdout: Stream.encodeText(Stream.make(stdout)) });

export const makeFailedHandle = (stderr: string) =>
  completedHandle({ exitCode: 1, stderr: Stream.encodeText(Stream.make(stderr)) });

export function isSubmoduleUpdate(command: ChildProcess.Command): boolean {
  if (!ChildProcess.isStandardCommand(command)) return false;
  const [group, action] = command.args;
  return group === "submodule" && action === "update";
}

// Releases the lock as soon as a matching git command fails on it, before the driver retries.
export const makeDriverReleasingLock = Effect.fn("GitVcsDriverTest.makeDriverReleasingLock")(
  function* (matches: (args: ReadonlyArray<string>) => boolean, lockPath: string) {
    const failures = yield* Ref.make(0);
    const fileSystem = yield* FileSystem.FileSystem;
    const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        const handle = yield* delegate.spawn(command);
        if (!ChildProcess.isStandardCommand(command) || !matches(command.args.map(String)))
          return handle;
        return ChildProcessSpawner.makeHandle({
          ...handle,
          exitCode: handle.exitCode.pipe(
            Effect.tap((exitCode) =>
              exitCode === 0
                ? Effect.void
                : Ref.update(failures, (count) => count + 1).pipe(
                    Effect.andThen(fileSystem.remove(lockPath, { force: true })),
                    Effect.orDie,
                  ),
            ),
          ),
        });
      }),
    );
    const driver = yield* makeGitVcsDriverCore().pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provide(layerServerConfig),
    );
    return { driver, failures };
  },
);
