import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import {
  DEFAULT_TERMINAL_ID,
  type TerminalEvent,
  type TerminalOpenInput,
} from "@t3tools/contracts/terminal";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as ProcessRunner from "../processRunner.ts";
import * as WorkspaceAcquisitionTestkit from "../workspace/WorkspaceAcquisition.testkit.ts";
import * as WorkspaceAcquisition from "../workspace/WorkspaceAcquisition.ts";
import * as TerminalManager from "./Manager.ts";

export const terminalManagerTests = it.layer(
  Layer.mergeAll(
    NodeServices.layer,
    NodeCrypto.layer,
    ProcessRunner.layer.pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  ),
  { excludeTestServices: true },
);

export const encodeUnknownJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

export class FakePtyProcess implements PtyAdapter.PtyProcess {
  readonly writes: Array<string | Buffer> = [];
  readonly resizeCalls: Array<{ cols: number; rows: number }> = [];
  readonly killSignals: Array<string | undefined> = [];
  readonly pid: number;
  writeFailure: unknown | undefined;
  resizeFailure: unknown | undefined;
  killFailure: unknown | undefined;
  private readonly dataListeners = new Set<(data: string) => void>();
  private readonly exitListeners = new Set<(event: PtyAdapter.PtyExitEvent) => void>();
  private exitEvent: PtyAdapter.PtyExitEvent | undefined;
  killed = false;
  exitOnSubscribe: PtyAdapter.PtyExitEvent | undefined;
  exitOnKill: string | undefined = "SIGKILL";
  onKill: ((signal: string | undefined) => void) | undefined;

  constructor(pid: number) {
    this.pid = pid;
  }

  write(data: string | Buffer): void {
    if (this.writeFailure !== undefined) {
      throw this.writeFailure;
    }
    this.writes.push(data);
  }

  resize(cols: number, rows: number): void {
    if (this.resizeFailure !== undefined) {
      throw this.resizeFailure;
    }
    this.resizeCalls.push({ cols, rows });
  }

  kill(signal?: string): void {
    this.killed = true;
    this.killSignals.push(signal);
    if (this.killFailure !== undefined) {
      throw this.killFailure;
    }
    this.onKill?.(signal);
    if (this.exitOnKill !== undefined && signal === this.exitOnKill) {
      this.emitExit({ exitCode: 0, signal: signal === "SIGKILL" ? 9 : null });
    }
  }

  onData(callback: (data: string) => void): () => void {
    this.dataListeners.add(callback);
    return () => {
      this.dataListeners.delete(callback);
    };
  }

  onExit(callback: (event: PtyAdapter.PtyExitEvent) => void): () => void {
    const exited = this.exitEvent ?? this.exitOnSubscribe;
    if (exited !== undefined) {
      callback(exited);
      return () => {};
    }
    this.exitListeners.add(callback);
    return () => {
      this.exitListeners.delete(callback);
    };
  }

  emitData(data: string): void {
    for (const listener of this.dataListeners) {
      listener(data);
    }
  }

  get exitListenerCount(): number {
    return this.exitListeners.size;
  }

  emitExit(event: PtyAdapter.PtyExitEvent): void {
    if (this.exitEvent !== undefined) return;
    this.exitEvent = event;
    for (const listener of this.exitListeners) {
      listener(event);
    }
    this.exitListeners.clear();
  }
}

export class FakePtyAdapter {
  readonly spawnInputs: PtyAdapter.PtySpawnInput[] = [];
  readonly processes: FakePtyProcess[] = [];
  readonly spawnFailures: Error[] = [];
  private readonly mode: "sync" | "async";
  private nextPid = 9000;
  exitOnSubscribe: PtyAdapter.PtyExitEvent | undefined;

  constructor(mode: "sync" | "async" = "sync", initialPid = 9000) {
    this.mode = mode;
    this.nextPid = initialPid;
  }

  spawn(
    input: PtyAdapter.PtySpawnInput,
  ): Effect.Effect<PtyAdapter.PtyProcess, PtyAdapter.PtySpawnError> {
    this.spawnInputs.push(input);
    const failure = this.spawnFailures.shift();
    if (failure) {
      return Effect.fail(
        new PtyAdapter.PtySpawnError({
          adapter: "fake",
          shell: input.shell,
          cause: failure,
        }),
      );
    }
    const process = new FakePtyProcess(this.nextPid++);
    process.exitOnSubscribe = this.exitOnSubscribe;
    this.processes.push(process);
    if (this.mode === "async") {
      return Effect.tryPromise({
        try: async () => process,
        catch: (cause) =>
          new PtyAdapter.PtySpawnError({
            adapter: "fake",
            shell: input.shell,
            cause,
          }),
      });
    }
    return Effect.succeed(process);
  }
}

// Holds the next spawn, and with it the thread lock, until `release` succeeds.
export class GatedPtyAdapter extends FakePtyAdapter {
  gate: {
    readonly spawning: Deferred.Deferred<void>;
    readonly release: Deferred.Deferred<void>;
  } | null = null;

  override spawn(
    input: PtyAdapter.PtySpawnInput,
  ): Effect.Effect<PtyAdapter.PtyProcess, PtyAdapter.PtySpawnError> {
    const gate = this.gate;
    this.gate = null;
    if (!gate) return super.spawn(input);
    return Deferred.succeed(gate.spawning, undefined).pipe(
      Effect.andThen(Deferred.await(gate.release)),
      Effect.andThen(super.spawn(input)),
    );
  }
}

export function openInput(overrides: Partial<TerminalOpenInput> = {}): TerminalOpenInput {
  return {
    threadId: "thread-1",
    terminalId: DEFAULT_TERMINAL_ID,
    cwd: process.cwd(),
    cols: 100,
    rows: 24,
    ...overrides,
  };
}

export const historyLogPath = (logsDir: string, threadId = "thread-1") =>
  Effect.service(Path.Path).pipe(
    Effect.map(({ join }) => join(logsDir, `terminal_${Base64Url.encode(threadId)}.log`)),
  );

export const multiTerminalHistoryLogPath = (
  logsDir: string,
  threadId = "thread-1",
  terminalId = DEFAULT_TERMINAL_ID,
) =>
  Effect.service(Path.Path).pipe(
    Effect.map(({ join }) => {
      const threadPart = `terminal_${Base64Url.encode(threadId)}`;
      return join(
        logsDir,
        terminalId === DEFAULT_TERMINAL_ID
          ? `${threadPart}.log`
          : `${threadPart}_${Base64Url.encode(terminalId)}.log`,
      );
    }),
  );

export type CreateManagerOptions = Omit<
  Partial<Parameters<typeof TerminalManager.makeWithOptions>[0]>,
  "historyLineLimit" | "processTable" | "ptyAdapter"
> & {
  workspaceAcquisition?: WorkspaceAcquisition.WorkspaceAcquisition["Service"]["acquire"];
  // `null` reads ps or WMI through the provided ProcessRunner.
  processTable?: Effect.Effect<
    ReadonlyArray<{ readonly pid: number; readonly ppid: number; readonly name: string }>
  > | null;
  ptyAdapter?: FakePtyAdapter;
};

export interface ManagerFixture {
  readonly baseDir: string;
  readonly logsDir: string;
  readonly ptyAdapter: FakePtyAdapter;
  readonly manager: TerminalManager.TerminalManager["Service"];
  readonly getEvents: Effect.Effect<ReadonlyArray<TerminalEvent>>;
}

export const createManager = (
  historyLineLimit = 5,
  options: CreateManagerOptions = {},
): Effect.Effect<
  ManagerFixture,
  PlatformError.PlatformError,
  FileSystem.FileSystem | Path.Path | Scope.Scope | ProcessRunner.ProcessRunner
> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { join } = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-terminal-" });
    const {
      workspaceAcquisition,
      logsDir = join(baseDir, "userdata", "logs", "terminals"),
      ptyAdapter = new FakePtyAdapter(),
      // Fixture pids are not real processes; default to a shell idle at its prompt.
      foregroundProcessGroup = (pid) => Effect.succeed(pid),
      processKillGraceMs = 1,
      processExitWaitMs = 10,
      processTable,
      ...managerOptions
    } = options;

    const manager = yield* TerminalManager.makeWithOptions({
      ...managerOptions,
      // Fixture pids can coincide with host processes, so only explicit fallback tests read the table.
      ...(processTable === null ? {} : { processTable: processTable ?? Effect.succeed([]) }),
      logsDir,
      historyLineLimit,
      ptyAdapter,
      foregroundProcessGroup,
      processKillGraceMs,
      processExitWaitMs,
    }).pipe(
      Effect.provideService(SpawnExecutableResolution, (command) => command),
      Effect.provide(
        workspaceAcquisition === undefined
          ? WorkspaceAcquisitionTestkit.layer
          : WorkspaceAcquisitionTestkit.layerWith(workspaceAcquisition),
      ),
    );
    const eventsRef = yield* Ref.make<ReadonlyArray<TerminalEvent>>([]);
    const unsubscribe = yield* manager.subscribe((event) =>
      Ref.update(eventsRef, (events) => [...events, event]),
    );
    yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));

    return { baseDir, logsDir, ptyAdapter, manager, getEvents: Ref.get(eventsRef) };
  });

export const layerWithHostPlatform = (platform: NodeJS.Platform) =>
  Layer.succeed(HostProcess.Platform, platform);

export const expectedKillSignals = (...signals: ReadonlyArray<"SIGTERM" | "SIGKILL">) =>
  HostProcess.Platform.pipe(
    Effect.map((platform) =>
      signals.flatMap((signal) =>
        platform !== "win32" && signal === "SIGTERM" ? ["SIGHUP", signal] : [signal],
      ),
    ),
  );

export const pathExists = (filePath: string) =>
  Effect.flatMap(Effect.service(FileSystem.FileSystem), (fs) => fs.exists(filePath));

export const readFileString = (filePath: string) =>
  Effect.flatMap(Effect.service(FileSystem.FileSystem), (fs) => fs.readFileString(filePath));
