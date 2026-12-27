// oxlint-disable-next-line effecttsgo/node-builtin-import -- FileSystem has no statfs/free-space query.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import type { CapacityMeasurements, CapacityMemoryPressure } from "@t3tools/contracts/capacity";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

export interface CapacitySource {
  readonly read: Effect.Effect<CapacityMeasurements, Error>;
}

export function parsePhysicalCores(text: string): number | null {
  if (!/^\d+$/.test(text.trim())) return null;
  const cores = Number(text.trim());
  return Number.isSafeInteger(cores) && cores > 0 ? cores : null;
}

export function parseLinuxTopology(
  entries: ReadonlyArray<{
    readonly packageId: string;
    readonly coreId: string;
  }>,
): number | null {
  if (entries.length === 0) return null;
  const cores = new Set<string>();
  for (const entry of entries) {
    if (!/^\d+$/.test(entry.packageId.trim()) || !/^\d+$/.test(entry.coreId.trim())) return null;
    cores.add(`${Number(entry.packageId.trim())}:${Number(entry.coreId.trim())}`);
  }
  return cores.size;
}

export function parseDarwinMemoryPressure(text: string): CapacityMemoryPressure {
  switch (text.trim()) {
    case "1":
      return "normal";
    case "2":
      return "warning";
    case "4":
      return "critical";
    default:
      return "unknown";
  }
}

export function parseDarwinSwapUsed(text: string): number | null {
  const match = /\bused\s*=\s*(\d+(?:\.\d+)?)\s*([KMGT]?)\b/i.exec(text);
  if (!match) return null;
  const power = "KMGT".indexOf((match[2] ?? "").toUpperCase()) + 1;
  const bytes = Number(match[1]) * 1024 ** (match[2] ? power : 0);
  return Number.isFinite(bytes) && bytes >= 0 ? bytes : null;
}

// `sysctl -n` prints one line per readable name and skips a failed one, so match by content.
export function parseDarwinLiveValues(text: string): {
  readonly memoryPressure: CapacityMemoryPressure;
  readonly swapUsedBytes: number | null;
} {
  const lines = text.split("\n");
  return {
    memoryPressure: parseDarwinMemoryPressure(lines.find((line) => /^\s*\d+\s*$/.test(line)) ?? ""),
    swapUsedBytes: parseDarwinSwapUsed(lines.find((line) => /\bused\s*=/.test(line)) ?? ""),
  };
}

export function parseLinuxSwapUsed(text: string): number | null {
  const total = /^SwapTotal:\s*(\d+)\s+kB\s*$/m.exec(text)?.[1];
  const free = /^SwapFree:\s*(\d+)\s+kB\s*$/m.exec(text)?.[1];
  if (total === undefined || free === undefined || Number(free) > Number(total)) return null;
  const bytes = (Number(total) - Number(free)) * 1024;
  return Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : null;
}

export interface VolumeReading {
  readonly freeBytes: number | null;
  readonly device: number | null;
}

async function volumeReading(
  directory: string,
  dirname: (path: string) => string,
): Promise<VolumeReading> {
  try {
    const [space, info] = await Promise.all([NodeFSP.statfs(directory), NodeFSP.stat(directory)]);
    const bytes = space.bavail * space.bsize;
    return {
      freeBytes: Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : null,
      device: info.dev,
    };
  } catch (error) {
    // Before the first worktree exists, measure the volume of its nearest existing parent.
    if (isMissing(error) && dirname(directory) !== directory) {
      return volumeReading(dirname(directory), dirname);
    }
    return { freeBytes: null, device: null };
  }
}

// A volume mounted or linked in under the same path has unrelated free space; reporting it
// unreadable once restarts the disk-rate window instead of turning the swap into a rate.
export function freeBytesOnSameVolume(
  previousDevice: number | null,
  reading: VolumeReading,
): number | null {
  return previousDevice !== null && reading.device !== null && reading.device !== previousDevice
    ? null
    : reading.freeBytes;
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

export const nativeSource = Effect.fn("capacity.nativeSource")(function* (worktreesDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  const sysctl = (...names: ReadonlyArray<string>) =>
    spawner
      .string(
        ChildProcess.make("/usr/sbin/sysctl", ["-n", ...names], {
          stdin: "ignore",
          stderr: "ignore",
        }),
      )
      .pipe(Effect.timeout("1 second"));
  const linuxCores = Effect.gen(function* () {
    const cpus = (yield* fs.readDirectory("/sys/devices/system/cpu")).filter((entry) =>
      /^cpu\d+$/.test(entry),
    );
    const entries = yield* Effect.forEach(
      cpus,
      (cpu) => {
        const base = `/sys/devices/system/cpu/${cpu}/topology`;
        return Effect.all({
          packageId: fs.readFileString(`${base}/physical_package_id`),
          coreId: fs.readFileString(`${base}/core_id`),
        });
      },
      { concurrency: 16 },
    );
    return parseLinuxTopology(entries);
  });
  const directoryNames = (directory: string) =>
    fs.readDirectory(directory).pipe(
      Effect.flatMap((entries) =>
        Effect.forEach(
          entries,
          (name) =>
            fs
              .lstat(path.join(directory, name))
              .pipe(Effect.map((stat) => ({ name, directory: stat.type === "Directory" }))),
          { concurrency: 16 },
        ),
      ),
      Effect.map((entries) =>
        entries.filter((entry) => entry.directory).map((entry) => entry.name),
      ),
    );
  const folders = directoryNames(worktreesDir).pipe(
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed([] as string[])),
    Effect.flatMap((projects) =>
      Effect.forEach(
        projects,
        (project) =>
          directoryNames(path.join(worktreesDir, project)).pipe(
            Effect.map((entries) => [project, entries.length] as const),
          ),
        { concurrency: 4 },
      ),
    ),
    Effect.map(Object.fromEntries),
    // Folder counts are informational; a slow volume must not delay the rule signals.
    Effect.timeout("1 second"),
    Effect.orElseSucceed(() => null),
  );
  // The core count never changes, so read it until it is known and then reuse it.
  const knownCores = yield* Ref.make<number | null>(null);
  const physicalCores = Effect.gen(function* () {
    const known = yield* Ref.get(knownCores);
    if (known !== null) return known;
    const cores = yield* (
      platform === "darwin"
        ? sysctl("hw.physicalcpu").pipe(Effect.map(parsePhysicalCores))
        : platform === "linux"
          ? linuxCores
          : Effect.succeed(null)
    ).pipe(Effect.orElseSucceed(() => null));
    yield* Ref.set(knownCores, cores);
    return cores;
  });
  const lastDevice = yield* Ref.make<number | null>(null);
  const worktreesFreeBytes = Effect.promise(() => volumeReading(worktreesDir, path.dirname)).pipe(
    Effect.flatMap((reading) =>
      Ref.getAndSet(lastDevice, reading.device).pipe(
        Effect.map((previous) => freeBytesOnSameVolume(previous, reading)),
      ),
    ),
  );
  const unknownLive = { memoryPressure: "unknown", swapUsedBytes: null } as const;
  // Build the command on each read: a spawned command's output is fixed once created.
  const live =
    platform === "darwin"
      ? Effect.suspend(() => sysctl("kern.memorystatus_vm_pressure_level", "vm.swapusage")).pipe(
          Effect.map(parseDarwinLiveValues),
          Effect.orElseSucceed(() => unknownLive),
        )
      : platform === "linux"
        ? fs.readFileString("/proc/meminfo").pipe(
            Effect.map((text) => ({
              memoryPressure: "unknown" as const,
              swapUsedBytes: parseLinuxSwapUsed(text),
            })),
            Effect.orElseSucceed(() => unknownLive),
          )
        : Effect.succeed(unknownLive);
  return {
    read: Effect.gen(function* () {
      // Timestamp the beginning: slow or stalled reads never acquire a fresh timestamp on completion.
      const sampledAt = yield* Clock.currentTimeMillis;
      const { live: liveValues, ...values } = yield* Effect.all(
        {
          physicalCores,
          live,
          worktreesFreeBytes,
          worktreeFoldersByProject: folders,
        },
        { concurrency: "unbounded" },
      );
      const [load1, load5] = NodeOS.loadavg();
      return {
        sampledAt,
        ...values,
        ...liveValues,
        load1: load1 !== undefined && Number.isFinite(load1) && load1 >= 0 ? load1 : null,
        load5: load5 !== undefined && Number.isFinite(load5) && load5 >= 0 ? load5 : null,
      };
    }),
  } satisfies CapacitySource;
});
