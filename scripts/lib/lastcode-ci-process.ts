// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- Host-side CI owns these subprocesses and cancellation timers.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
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
  readonly idleTimeoutMs?: number;
}

/** An ordinary check failure; cancellation and process-ownership failures stay fatal. */
// oxlint-disable-next-line effecttsgo/extends-native-error -- Promise CI sentinel; callers use instanceof.
export class CiCommandFailure extends Error {
  readonly exitCode: number | undefined;

  constructor(message: string, options?: ErrorOptions & { readonly exitCode?: number }) {
    super(message, options);
    this.exitCode = options?.exitCode;
  }
}

// macOS ps accepts -S but does not include exited children in its time column.
// Read the two child CPU counters from sys/resource.h's rusage_info_v1.
const MACOS_CHILD_CPU_SCRIPT = `
import ctypes
import sys

read_usage = ctypes.CDLL("/usr/lib/libproc.dylib").proc_pid_rusage
read_usage.argtypes = (ctypes.c_int, ctypes.c_int, ctypes.c_void_p)
# rusage_info_v1 starts with a 16-byte UUID followed by 16 uint64 counters.
usage = (ctypes.c_uint64 * 18)()
for pid in sys.argv[1:]:
    if read_usage(int(pid), 1, ctypes.byref(usage)) != 0:
        sys.exit(1)
    print(usage[12] + usage[13])
`;

function readLinuxCpu(pid: number, group: number) {
  try {
    const stat = NodeFS.readFileSync(`/proc/${pid}/stat`, "utf8");
    // Skip comm, which may contain spaces and parentheses. Starting at state
    // (field 3), pgrp is index 2 and the CPU fields utime through cstime start at 11.
    const fields = stat
      .slice(stat.lastIndexOf(")") + 1)
      .trim()
      .split(/\s+/u);
    const ticks = fields.slice(11, 15);
    if (
      fields[2] !== String(group) ||
      ticks.length !== 4 ||
      !ticks.every((n) => /^\d+$/u.test(n))
    ) {
      return undefined;
    }
    return {
      cpuTime: String(BigInt(ticks[0]!) + BigInt(ticks[1]!)),
      childCpu: String(BigInt(ticks[2]!) + BigInt(ticks[3]!)),
    };
  } catch {
    // A process that exited between ps and this read makes the sample incomplete.
    return undefined;
  }
}

export function readOwnedGroupCpu(group: number) {
  const macos = NodeProcess.platform === "darwin";
  const probeOptions = {
    encoding: "utf8",
    timeout: 5_000,
    killSignal: "SIGKILL",
  } as const;
  const result = NodeChildProcess.spawnSync(
    "/bin/ps",
    ["-A", "-o", "pid=,pgid=,time=,stat=,comm="],
    { ...probeOptions, env: { LC_ALL: "C" } },
  );
  if (result.error || result.status !== 0) return undefined;
  const members = new Map<
    number,
    { cpuTime: string; childCpu?: string; state: string; command: string }
  >();
  for (const line of result.stdout.split("\n")) {
    const row = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.+)$/u.exec(line);
    if (row && Number(row[2]) === group) {
      members.set(Number(row[1]), {
        cpuTime: row[3]!,
        state: row[4]!,
        command: NodePath.basename(row[5]!),
      });
    }
  }
  // Only use a complete, successful sample that still sees our launcher.
  const launcher = members.get(group);
  if (!launcher || launcher.state.startsWith("Z")) return undefined;
  if (!macos) {
    // ps rounds TIME to seconds on Linux. Keep the kernel's ticks, including
    // CPU charged to the parent when a short-lived child is reaped.
    for (const [pid, member] of members) {
      const cpu = readLinuxCpu(pid, group);
      if (!cpu) return undefined;
      member.cpuTime = cpu.cpuTime;
      member.childCpu = cpu.childCpu;
    }
    return members;
  }
  const living = [...members].filter(([, member]) => !member.state.startsWith("Z"));
  const childCpu = NodeChildProcess.spawnSync(
    "/usr/bin/python3",
    ["-I", "-c", MACOS_CHILD_CPU_SCRIPT, ...living.map(([pid]) => String(pid))],
    probeOptions,
  );
  if (childCpu.error || childCpu.status !== 0) return undefined;
  const counters = childCpu.stdout.trim().split("\n");
  if (counters.length !== living.length || !counters.every((value) => /^\d+$/u.test(value))) {
    return undefined;
  }
  for (const [index, [, member]] of living.entries()) {
    member.childCpu = counters[index]!;
  }
  return members;
}

function watchCiProcessIdle(
  group: number,
  timeoutMs: number,
  outputBlocked: () => boolean,
  onIdle: (evidence: string) => void,
) {
  const intervalMs = Math.min(30_000, Math.ceil(timeoutMs / 4));
  let previous: ReturnType<typeof readOwnedGroupCpu>;
  let idleMs = 0;
  const noteOutput = () => {
    idleMs = 0;
    previous = undefined;
  };
  const timer = setInterval(() => {
    if (outputBlocked()) {
      noteOutput();
      return;
    }
    const current = readOwnedGroupCpu(group);
    const unchanged =
      current !== undefined &&
      previous?.size === current.size &&
      [...current].every(([pid, { cpuTime, childCpu }]) => {
        const before = previous?.get(pid);
        return before?.cpuTime === cpuTime && before?.childCpu === childCpu;
      });
    previous = current;
    // Missing samples reset the window. Count sampled intervals so a sleeping
    // controller cannot wake up and infer an entire idle window from one probe.
    idleMs = unchanged ? idleMs + intervalMs : 0;
    if (current && idleMs >= timeoutMs) {
      const members = [...current];
      const sample = members.slice(0, 16).map(([pid, { cpuTime, childCpu, state, command }]) => {
        const cpu = NodeProcess.platform === "linux" ? `${cpuTime}+${childCpu} ticks` : cpuTime;
        return `${pid} ${state} ${cpu} ${command}`;
      });
      onIdle(
        `No output or CPU progress for ${idleMs / 1_000}s in owned process group ${group}. ` +
          `Last sample (PID, state, cumulative CPU, executable, up to 16 of ${members.length}): ${sample.join("; ")}.`,
      );
    }
  }, intervalMs).unref();
  return { noteOutput, stop: () => clearInterval(timer) };
}

function describeLeakedGroup(group: number): string {
  const result = NodeChildProcess.spawnSync(
    "/bin/ps",
    ["-Aww", "-o", "pid=,ppid=,pgid=,lstart=,stat=,args="],
    {
      encoding: "utf8",
      env: { LC_ALL: "C", TZ: "UTC" },
      timeout: 5_000,
      killSignal: "SIGKILL",
      maxBuffer: 8 * 1024 * 1024,
    },
  );
  if (result.error || result.status !== 0) return `Could not inspect process group ${group}.`;

  const memberLimit = 16;
  const commandLimit = 512;
  const members: string[] = [];
  let total = 0;
  for (const line of result.stdout.split("\n")) {
    // With the C locale, lstart has five fields. The command may contain spaces.
    const row = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+((?:\S+\s+){4}\S+)\s+(\S+)\s*(.*)$/u.exec(line);
    if (!row || Number(row[3]) !== group) continue;
    total++;
    if (members.length >= memberLimit) continue;
    const command = row[6]!;
    const displayCommand =
      command.length > commandLimit ? `${command.slice(0, commandLimit)}…` : command;
    members.push(
      `PID ${row[1]}, PPID ${row[2]}, started ${row[4]} UTC, state ${row[5]}, command ${displayCommand}`,
    );
  }
  if (total === 0) return `No members of process group ${group} remained visible to ps.`;
  return [
    `Process group ${group} before cleanup (showing ${members.length} of ${total}):`,
    ...members,
  ].join("\n");
}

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
          options.onOutput || options.output || options.idleTimeoutMs !== undefined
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
    let idleFailure: CiCommandFailure | undefined;
    let watchdog: ReturnType<typeof watchCiProcessIdle> | undefined;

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
      if (cancelled) {
        return reject(options.signal.reason ?? idleFailure ?? new Error("Local CI cancelled."));
      }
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
            { exitCode },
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

    const groupStillExists = (group: number) => {
      try {
        process.kill(-group, 0);
        return true;
      } catch (error) {
        return !(error instanceof Error && "code" in error && error.code === "ESRCH");
      }
    };

    const abort = () => {
      if (cancelled) return;
      cancelled = true;
      watchdog?.stop();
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
      watchdog?.noteOutput();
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
      watchdog?.stop();
      const group = child.pid;
      if (group !== undefined && !cancelled && groupStillExists(group)) {
        groupExitPending = true;
        // Exited descendants can remain in the group until their adopter reaps them.
        // Keep ownership through that transition before classifying the group as leaked.
        setTimeout(() => {
          groupExitPending = false;
          if (!cancelled && groupStillExists(group)) {
            cleanupError = new Error(
              `CI launcher exited before its owned descendants stopped.\n${describeLeakedGroup(group)}`,
            );
            abort();
          }
          finish();
        }, options.terminationGraceMs ?? 2_000);
      }
    });
    child.once("close", (code) => {
      closed = true;
      exitCode = code;
      watchdog?.stop();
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
      if (child.pid !== undefined && options.idleTimeoutMs !== undefined) {
        watchdog = watchCiProcessIdle(
          child.pid,
          options.idleTimeoutMs,
          () => options.output?.writableNeedDrain === true,
          (evidence) => {
            idleFailure = new CiCommandFailure(
              `${options.command} ${options.args.join(" ")} stalled. ${evidence}`,
            );
            abort();
          },
        );
      }
      child.send({ command: options.command, args: [...options.args] }, (error) => {
        if (error) {
          spawnError = error;
          abort();
        }
      });
    }
  });
}
