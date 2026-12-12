// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- Host-side CI owns these subprocesses and cancellation timers.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import type * as NodeStream from "node:stream";

export interface CiProcessOptions {
  readonly cwd: string;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env?: NodeJS.ProcessEnv;
  readonly signal: AbortSignal;
  readonly failureHelp?: string;
  readonly onOutput?: (output: string) => void;
  readonly output?: NodeStream.Writable;
  readonly onSpawn?: (pid: number) => void;
  readonly terminationGraceMs?: number;
}

/** An ordinary check failure; cancellation and process-ownership failures stay fatal. */
// oxlint-disable-next-line effecttsgo/extends-native-error -- Promise CI sentinel; callers use instanceof.
export class CiCommandFailure extends Error {}

/** Waits for an owned command and its cancellation cleanup before releasing CI capacity. */
export function runCiProcess(options: CiProcessOptions): Promise<void> {
  options.signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn(
      process.execPath,
      [NodePath.join(import.meta.dirname, "lastcode-ci-worker.mjs")],
      {
        cwd: options.cwd,
        env: options.env,
        detached: true,
        stdio:
          options.onOutput || options.output
            ? ["ignore", "pipe", "pipe", "ipc"]
            : ["inherit", "inherit", "inherit", "ipc"],
      },
    );
    let closed = false;
    let groupExitPending = false;
    let cancelled = false;
    let cancellationFinished = false;
    let outputFinished = options.output === undefined;
    let exitCode: number | null = null;
    let spawnError: Error | undefined;
    let cleanupError: Error | undefined;

    const finish = () => {
      if (
        !closed ||
        groupExitPending ||
        (cancelled && !cancellationFinished) ||
        (!cancelled && !outputFinished)
      )
        return;
      options.signal.removeEventListener("abort", abort);
      options.output?.off("error", outputFailed);
      if (spawnError) return reject(spawnError);
      if (cleanupError) return reject(cleanupError);
      if (cancelled) return reject(options.signal.reason ?? new Error("Local CI cancelled."));
      if (exitCode === null)
        return reject(new Error("CI command terminated without an exit code."));
      if (exitCode !== 0) {
        return reject(
          new CiCommandFailure(
            [
              `${options.command} ${options.args.join(" ")} failed with exit code ${exitCode ?? "unknown"}.`,
              options.failureHelp,
            ]
              .filter(Boolean)
              .join("\n"),
          ),
        );
      }
      resolve();
    };

    const signalGroup = (signal: NodeJS.Signals) => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, signal);
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) {
          cleanupError = error instanceof Error ? error : new Error("CI cleanup failed.");
        }
      }
    };

    const groupStillExists = () => {
      if (child.pid === undefined) return false;
      try {
        process.kill(-child.pid, 0);
        return true;
      } catch (error) {
        return !(error instanceof Error && "code" in error && error.code === "ESRCH");
      }
    };

    const abort = () => {
      if (cancelled) return;
      cancelled = true;
      if (options.output) {
        child.stdout?.unpipe(options.output);
        child.stderr?.unpipe(options.output);
      }
      // A blocked consumer must not prevent closing the owned child's pipes.
      child.stdout?.resume();
      child.stderr?.resume();
      signalGroup("SIGTERM");
      // The launcher may exit before a resistant descendant. Keep the lease
      // until the final group signal even if the launcher's close arrived first.
      setTimeout(() => {
        signalGroup("SIGKILL");
        cancellationFinished = true;
        finish();
      }, options.terminationGraceMs ?? 2_000);
    };

    const outputFailed = (error: Error) => {
      spawnError = error;
      abort();
    };
    const forwardOutput = (data: Buffer) => {
      if (cancelled) return;
      try {
        options.onOutput?.(data.toString());
      } catch (error) {
        spawnError = error instanceof Error ? error : new Error("Could not retain CI output.");
        abort();
      }
    };
    child.stdout?.on("data", forwardOutput);
    child.stderr?.on("data", forwardOutput);
    if (options.output) {
      options.output.on("error", outputFailed);
      child.stdout?.pipe(options.output, { end: false });
      child.stderr?.pipe(options.output, { end: false });
    }

    child.once("error", (error) => {
      spawnError = error;
    });
    child.once("exit", (code) => {
      exitCode = code;
      if (!cancelled && groupStillExists()) {
        groupExitPending = true;
        // Exited descendants can remain in the group until their adopter reaps them.
        // Keep ownership through that transition before classifying the group as leaked.
        setTimeout(() => {
          groupExitPending = false;
          if (!cancelled && groupStillExists()) {
            cleanupError = new Error("CI launcher exited before its owned descendants stopped.");
            abort();
          }
          finish();
        }, options.terminationGraceMs ?? 2_000);
      }
    });
    child.once("close", (code) => {
      closed = true;
      exitCode = code;
      if (options.output && !cancelled) {
        // A final callback waits for queued output even below the drain threshold.
        try {
          options.output.write("", (error) => {
            outputFinished = true;
            if (error) outputFailed(error);
            finish();
          });
        } catch (error) {
          outputFailed(error instanceof Error ? error : new Error("Could not forward CI output."));
        }
      }
      finish();
    });
    options.signal.addEventListener("abort", abort, { once: true });
    if (child.pid !== undefined) {
      try {
        options.onSpawn?.(child.pid);
      } catch (error) {
        spawnError =
          error instanceof Error ? error : new Error("Could not record CI process ownership.");
        abort();
      }
    }
    if (options.signal.aborted) abort();
    if (!cancelled) {
      child.send({ command: options.command, args: [...options.args] }, (error) => {
        if (error) {
          spawnError = error;
          abort();
        }
      });
    }
  });
}
