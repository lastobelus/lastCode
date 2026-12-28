import * as Effect from "effect/Effect";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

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
