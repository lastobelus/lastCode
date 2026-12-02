import { deriveProviderInstanceConfigMap } from "../provider/providerInstanceConfig.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
  DEFAULT_TERMINAL_ID,
  TERMINAL_BRACKETED_PASTE_START,
  TERMINAL_BRACKETED_PASTE_END,
  type TerminalWriteInput,
  ProjectId,
  ThreadId,
  TerminalCwdNotFoundError,
  TerminalAttachStreamEvent,
  type TerminalEvent,
  type TerminalMetadataStreamEvent,
  type TerminalOpenInput,
  type TerminalSummary,
  ProviderDriverKind,
  ProviderInstanceId,
  retainedTerminalHistory,
  terminalSequenceEnd,
  terminalSequenceStateAfter,
  TerminalProviderInstanceNotFoundError,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as NodePtyAdapter from "./NodePtyAdapter.ts";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Ref from "effect/Ref";
import * as Queue from "effect/Queue";
import * as Scheduler from "effect/Scheduler";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SynchronizedRef from "effect/SynchronizedRef";
import * as TestClock from "effect/testing/TestClock";
import { expect, vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as TerminalManager from "./Manager.ts";
import { terminalOutputStream } from "./OutputProtocol.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import { makePrepareTerminalLaunch } from "../workspace/restoreMissingWorktree.ts";
import { layerNoTaskFolders } from "../orchestration-v2/ProviderTurnStartService.testkit.ts";
import * as UpdateDrainAdmission from "../updateDrain/UpdateDrainAdmission.ts";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import packageJson from "../../package.json" with { type: "json" };
import * as WorkspaceAcquisitionTestkit from "../workspace/WorkspaceAcquisition.testkit.ts";
import * as WorkspaceAcquisition from "../workspace/WorkspaceAcquisition.ts";
import { registerWorkspaceLeaseRoot, withWorkspaceLease } from "../workspace/workspaceLease.ts";

vi.mock("effect/SynchronizedRef", async (importOriginal) => {
  const original = await importOriginal<typeof SynchronizedRef>();
  return { ...original, make: vi.fn(original.make) };
});

// The server omits DOM types, which include TypeScript's WebAssembly declarations.

const POWERSHELL_ARGS = [
  "-NoLogo",
  "-NoExit",
  "-Command",
  "[Console]::OutputEncoding = $OutputEncoding = [System.Text.UTF8Encoding]::new()",
];
const encodeUnknownJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

class FakePtyProcess implements PtyAdapter.PtyProcess {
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

class FakePtyAdapter {
  readonly spawnInputs: PtyAdapter.PtySpawnInput[] = [];
  readonly processes: FakePtyProcess[] = [];
  readonly spawnFailures: Error[] = [];
  private readonly mode: "sync" | "async";
  private nextPid = 9000;
  exitOnSubscribe: PtyAdapter.PtyExitEvent | undefined;

  constructor(mode: "sync" | "async" = "sync") {
    this.mode = mode;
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

// Publishes 9 MiB of output, past a stream's 8 MiB budget, while nothing pulls.
const publishPastOutputBudget = (
  manager: TerminalManager.TerminalManager["Service"],
  process: FakePtyProcess,
) =>
  Effect.gen(function* () {
    const published = yield* Deferred.make<void>();
    const unsubscribe = yield* manager.subscribe((event) =>
      event.type === "output" && event.data === "last\n"
        ? Deferred.succeed(published, undefined).pipe(Effect.asVoid)
        : Effect.void,
    );
    for (let index = 0; index < 9; index++) process.emitData("x".repeat(1024 * 1024));
    process.emitData("last\n");
    yield* Deferred.await(published);
    unsubscribe();
  });

// Holds the next spawn, and with it the thread lock, until `release` succeeds.
class GatedPtyAdapter extends FakePtyAdapter {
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

function openInput(overrides: Partial<TerminalOpenInput> = {}): TerminalOpenInput {
  return {
    threadId: "thread-1",
    terminalId: DEFAULT_TERMINAL_ID,
    cwd: process.cwd(),
    cols: 100,
    rows: 24,
    ...overrides,
  };
}

const historyLogPath = (logsDir: string, threadId = "thread-1") =>
  Effect.service(Path.Path).pipe(
    Effect.map(({ join }) => join(logsDir, `terminal_${Base64Url.encode(threadId)}.log`)),
  );

const multiTerminalHistoryLogPath = (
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

interface CreateManagerOptions {
  workspaceAcquisition?: WorkspaceAcquisition.WorkspaceAcquisition["Service"]["acquire"];
  logsDir?: string;
  shellResolver?: () => string;
  env?: NodeJS.ProcessEnv;
  localCiSettingsPath?: string;
  subprocessInspector?: (
    terminalPid: number,
    spawnedShellName: string | null,
  ) => Effect.Effect<{
    readonly hasRunningSubprocess: boolean;
    readonly childCommand: string | null;
    readonly processIds: ReadonlyArray<number>;
  }>;
  processTable?: Effect.Effect<
    ReadonlyArray<{ readonly pid: number; readonly ppid: number; readonly name: string }>,
    never
  >;
  foregroundProcessGroup?: (terminalPid: number) => Effect.Effect<number | null>;
  canonicalInput?: (process: PtyAdapter.PtyProcess) => Effect.Effect<boolean | undefined>;
  subprocessPollIntervalMs?: number;
  processKillGraceMs?: number;
  processExitWaitMs?: number;
  maxRetainedInactiveSessions?: number;
  historyByteLimit?: number;
  ptyAdapter?: FakePtyAdapter;
  resolveProviderInstanceEnvironment?: Parameters<
    typeof TerminalManager.makeWithOptions
  >[0]["resolveProviderInstanceEnvironment"];
  managedBinaryCacheDir?: string;
  managedBinaryToolsDir?: string;
  registerTerminalProcesses?: Parameters<
    typeof TerminalManager.makeWithOptions
  >[0]["registerTerminalProcesses"];
  unregisterTerminal?: Parameters<typeof TerminalManager.makeWithOptions>[0]["unregisterTerminal"];
}

interface ManagerFixture {
  readonly baseDir: string;
  readonly logsDir: string;
  readonly ptyAdapter: FakePtyAdapter;
  readonly manager: TerminalManager.TerminalManager["Service"];
  readonly getEvents: Effect.Effect<ReadonlyArray<TerminalEvent>>;
}

const createManager = (
  historyLineLimit = 5,
  options: CreateManagerOptions = {},
): Effect.Effect<
  ManagerFixture,
  PlatformError.PlatformError,
  FileSystem.FileSystem | Path.Path | Scope.Scope | ProcessRunner.ProcessRunner
> =>
  Effect.flatMap(Effect.service(FileSystem.FileSystem), (fs) =>
    Effect.gen(function* () {
      const { join } = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-terminal-" });
      const logsDir = options.logsDir ?? join(baseDir, "userdata", "logs", "terminals");
      const ptyAdapter = options.ptyAdapter ?? new FakePtyAdapter();

      const manager = yield* TerminalManager.makeWithOptions({
        logsDir,
        historyLineLimit,
        ptyAdapter,
        ...(options.historyByteLimit !== undefined
          ? { historyByteLimit: options.historyByteLimit }
          : {}),
        ...(options.shellResolver !== undefined ? { shellResolver: options.shellResolver } : {}),
        ...(options.env !== undefined ? { env: options.env } : {}),
        ...(options.localCiSettingsPath !== undefined
          ? { localCiSettingsPath: options.localCiSettingsPath }
          : {}),
        ...(options.subprocessInspector !== undefined
          ? { subprocessInspector: options.subprocessInspector }
          : {}),
        ...(options.processTable !== undefined ? { processTable: options.processTable } : {}),
        // Fixture pids are not real processes; default to a shell idle at its prompt.
        foregroundProcessGroup: options.foregroundProcessGroup ?? ((pid) => Effect.succeed(pid)),
        ...(options.canonicalInput !== undefined ? { canonicalInput: options.canonicalInput } : {}),
        ...(options.subprocessPollIntervalMs !== undefined
          ? { subprocessPollIntervalMs: options.subprocessPollIntervalMs }
          : {}),
        processKillGraceMs: options.processKillGraceMs ?? 1,
        processExitWaitMs: options.processExitWaitMs ?? 10,
        ...(options.maxRetainedInactiveSessions !== undefined
          ? { maxRetainedInactiveSessions: options.maxRetainedInactiveSessions }
          : {}),
        ...(options.resolveProviderInstanceEnvironment !== undefined
          ? { resolveProviderInstanceEnvironment: options.resolveProviderInstanceEnvironment }
          : {}),
        ...(options.managedBinaryCacheDir === undefined
          ? {}
          : {
              managedBinaryCacheDir: options.managedBinaryCacheDir,
              managedBinaryToolsDir: options.managedBinaryToolsDir,
            }),
        ...(options.unregisterTerminal === undefined
          ? {}
          : { unregisterTerminal: options.unregisterTerminal }),
        ...(options.registerTerminalProcesses === undefined
          ? {}
          : { registerTerminalProcesses: options.registerTerminalProcesses }),
      }).pipe(
        Effect.provideService(SpawnExecutableResolution, (command) => command),
        Effect.provide(
          options.workspaceAcquisition === undefined
            ? WorkspaceAcquisitionTestkit.layer
            : WorkspaceAcquisitionTestkit.layerWith(options.workspaceAcquisition),
        ),
      );
      const eventsRef = yield* Ref.make<ReadonlyArray<TerminalEvent>>([]);
      const unsubscribe = yield* manager.subscribe((event) =>
        Ref.update(eventsRef, (events) => [...events, event]),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));

      return {
        baseDir,
        logsDir,
        join,
        ptyAdapter,
        manager,
        getEvents: Ref.get(eventsRef),
      };
    }),
  );

const layerWithHostPlatform = (platform: NodeJS.Platform) =>
  Layer.succeed(HostProcess.Platform, platform);

const expectedKillSignals = (...signals: ReadonlyArray<"SIGTERM" | "SIGKILL">) =>
  HostProcess.Platform.pipe(
    Effect.map((platform) =>
      signals.flatMap((signal) =>
        platform !== "win32" && signal === "SIGTERM" ? ["SIGHUP", signal] : [signal],
      ),
    ),
  );

function retainedHistory(text: string, maxLines: number, maxBytes = Infinity): string {
  const terminated = text.endsWith("\n");
  const lines = text.split("\n");
  if (terminated) lines.pop();
  const retained = lines.slice(Math.max(0, lines.length - maxLines)).join("\n");
  const capped = terminated ? `${retained}\n` : retained;
  const points = Array.from(capped);
  let start = points.length;
  let bytes = 0;
  while (start > 0) {
    const next = Buffer.byteLength(points[start - 1]!);
    if (bytes + next > maxBytes) break;
    bytes += next;
    start -= 1;
  }
  const kept = points.slice(start).join("");
  if (maxLines <= 0 || maxBytes <= 0) return kept;
  // A cut inside a control sequence drops the rest of that sequence too.
  const state = terminalSequenceStateAfter(0, text, 0, text.length - kept.length);
  return kept.slice(terminalSequenceEnd(state, kept));
}

it("preserves line and byte limits across arbitrary chunks, Unicode, ANSI sequences, and clear", () => {
  let randomSeed = 0x20260904;
  const fragments = [
    "",
    "a",
    "\n",
    "\n\n",
    "\r",
    "\r\n",
    "café",
    "名",
    "🚀",
    "\u001b[31m",
    "\u001b[0m",
    "\u001b]8;;url\u0007",
    "\u001b]0;",
    "\u001bP",
    "\u0007",
    "\u001b\\",
    "\ud83d",
    "\ude80",
  ];
  const nextFragment = () => {
    randomSeed = (Math.imul(randomSeed, 1_664_525) + 1_013_904_223) >>> 0;
    return fragments[randomSeed % fragments.length]!;
  };

  for (const maxBytes of [0, 3, 8, 64, Infinity]) {
    for (const maxLines of [0, 1, 3, 5, 5_000]) {
      let full = "before\ninitial\n";
      let expected = retainedHistory(full, maxLines, maxBytes);
      const history = new TerminalManager.BoundedTerminalHistory(
        maxLines,
        "before\ninitial\n",
        maxBytes,
      );
      expect(history.value()).toBe(expected);

      for (let step = 0; step < 300; step += 1) {
        if (step % 73 === 0) {
          history.clear();
          full = "";
          expect(history.value()).toBe("");
        }
        const chunk = nextFragment() + nextFragment();
        history.append(chunk);
        full += chunk;
        expected = retainedHistory(full, maxLines, maxBytes);
        expect(history.value()).toBe(expected);
      }
    }
  }
});

it("does not retain the tail of a control sequence whose introducer was trimmed", () => {
  for (const [text, maxBytes, retained] of [
    ["prefix\u001b[31mOK", 6, "OK"],
    ["prefix\u001b]0;HIDDEN\u0007OK", 10, "OK"],
    ["prefix\u001b]0;🙂HIDDEN\u0007OK", 9, "OK"],
    // libghostty leaves every string but OSC at the emoji's second byte, so HELLO was visible.
    ["prefix\u001bP🙂HELLO\u001b\\OK", 9, "HELLO\u001b\\OK"],
  ] as const) {
    expect(new TerminalManager.BoundedTerminalHistory(5_000, text, maxBytes).value()).toBe(
      retained,
    );
  }
});

it("bounds long partial lines and joins surrogate pairs across chunk boundaries", () => {
  const maxBytes = 65_539;
  let expected = "";
  const history = new TerminalManager.BoundedTerminalHistory(5_000, "", maxBytes);
  const writes = [
    "a".repeat(16_383) + "😀" + "b".repeat(70_000),
    "\r" + "c".repeat(70_000) + "\ud83d",
    "\ude80" + "d".repeat(100),
    "\uFEFF" + "名".repeat(30_000),
  ];
  for (const text of writes) {
    history.append(text);
    expected = retainedHistory(expected + text, 5_000, maxBytes);
    expect(history.value()).toBe(expected);
    expect(Buffer.byteLength(history.value())).toBeLessThanOrEqual(maxBytes);
  }
});

it("restores bounded history across append compaction, clears and split Unicode", () => {
  const maxBytes = 64;
  const history = new TerminalManager.BoundedTerminalHistory(3, "", maxBytes);
  let cursor: ReturnType<typeof history.persistenceUpdate>["cursor"] | undefined;
  let persisted = "";
  let compactions = 0;
  const flush = () => {
    const update = history.persistenceUpdate(cursor);
    if (!update.append) compactions += 1;
    const encoded = Buffer.from(update.data).toString();
    persisted = update.append ? persisted + encoded : encoded;
    cursor = update.cursor;
    expect(Buffer.byteLength(persisted)).toBeLessThanOrEqual(maxBytes * 2);
    expect(retainedHistory(persisted, 3, maxBytes)).toBe(Buffer.from(history.value()).toString());
  };
  for (let index = 0; index < 100; index += 1) {
    history.append(`line ${index} 名\n`);
    flush();
  }
  expect(compactions).toBeGreaterThan(1);
  expect(compactions).toBeLessThan(50);
  history.clear();
  flush();
  expect(persisted).toBe("");
  history.append("\ud83d");
  flush();
  history.append("\ude80");
  flush();
  expect(persisted).toBe("🚀");
  // More output than the retained window between flushes must replace the file.
  history.append("z".repeat(maxBytes * 3));
  flush();
  expect(persisted).toBe("z".repeat(maxBytes));
});

it("stops holding a control sequence that outgrows its limit", () => {
  const limit = DEFAULT_MAX_TERMINAL_BUFFER_BYTES;
  // No final byte for a CSI and no terminator for a string.
  const filler = "0123456789 123\r\n".repeat(64);
  const fed = filler.repeat(Math.ceil(limit / filler.length) + 2);
  // The terminal runs the line breaks inside a CSI while it waits for the final byte.
  const lineBreaks = fed.replaceAll(/[^\r\n]/g, "");
  for (const { name, open, end, history } of [
    { name: "OSC, BEL", open: ["\u001b]0;"], end: ["\u0007"], history: "\u001b\\" },
    {
      name: "OSC, split ST",
      open: ["\u001b]0;"],
      end: ["\u001b", "\\\u001b[31m"],
      history: "\u001b\\\u001b[31m",
    },
    // The last UTF-8 byte of U+20805 is 0x85, NEL, which ends the DCS and replays as ESC E.
    {
      name: "DCS, split code point",
      open: ["\u001bPstuck"],
      end: ["\ud842", "\udc05"],
      history: "\u001b\\\u001bE",
    },
    // The dropped CSI's ESC ended the title, so history ends it too. Its final byte would have
    // made it a query that the replay answers.
    {
      name: "CSI after a title its ESC cuts short",
      open: ["\u001b]0;title", "\u001b["],
      end: ["\n6n"],
      history: `\u001b]0;title\u001b\\${lineBreaks}\n`,
    },
    {
      name: "CSI, ESC",
      open: ["\u001b["],
      end: ["\n\u001b[31m"],
      history: `\u001b\\${lineBreaks}\n\u001b[31m`,
    },
  ]) {
    let held = "";
    let visible = "";
    const feed = (data: string) => {
      const sanitized = TerminalManager.sanitizeTerminalHistoryChunk(held, data);
      held = sanitized.pendingControlSequence;
      visible += sanitized.visibleText;
    };

    feed("before\n");
    for (const data of open) feed(data);
    for (let offset = 0; offset < fed.length; offset += filler.length) {
      feed(fed.slice(offset, offset + filler.length));
    }
    expect(held.length, name).toBeLessThanOrEqual(3);

    for (const data of end) feed(data);
    feed("after\n");
    expect(held, name).toBe("");
    expect(visible, name).toBe(`before\n${history}after\n`);
  }

  // Held text of exactly the limit stays held, and a sequence that ends in the chunk where it
  // passes the limit is kept whole.
  for (const atLimit of ["\u001b]".padEnd(limit, "0"), "\u001b[".padEnd(limit, "0")]) {
    expect(TerminalManager.sanitizeTerminalHistoryChunk("", atLimit)).toEqual({
      visibleText: "",
      pendingControlSequence: atLimit,
    });
    const ended = `${atLimit}0${atLimit[1] === "]" ? "\u0007" : "m"}`;
    expect(TerminalManager.sanitizeTerminalHistoryChunk("", ended)).toEqual({
      visibleText: ended,
      pendingControlSequence: "",
    });
  }

  // An escape sequence keeps its first four intermediates, the only ones libghostty reads.
  const escape = '\u001b!"#$';
  expect(TerminalManager.sanitizeTerminalHistoryChunk(escape, "%&")).toEqual({
    visibleText: "",
    pendingControlSequence: escape,
  });
  expect(TerminalManager.sanitizeTerminalHistoryChunk(escape, "%&B")).toEqual({
    visibleText: `${escape}%&B`,
    pendingControlSequence: "",
  });

  // A completed escape sequence stays when another ESC follows it at once.
  for (const kept of ["OLD\u001bc\u001b[31mNEW", "abc\u001b7\u001b[2;5HB\u001b8Z"]) {
    expect(TerminalManager.sanitizeTerminalHistoryChunk("", kept)).toEqual({
      visibleText: kept,
      pendingControlSequence: "",
    });
  }
});

it.layer(
  Layer.mergeAll(
    NodeServices.layer,
    NodeCrypto.layer,
    ProcessRunner.layer.pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  ),
  { excludeTestServices: true },
)("TerminalManager", (it) => {
  it.effect.each([
    { method: "open", location: "managed" },
    { method: "attach", location: "managed" },
    { method: "open", location: "subdirectory" },
    { method: "open", location: "unmanaged" },
    { method: "open", location: "no-worktree" },
  ] as const)(
    "recovers $method with a $location cwd without a cleanup gap",
    ({ method, location }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { manager, ptyAdapter, baseDir } = yield* createManager();
        const worktreesDir = path.join(baseDir, "worktrees");
        const worktreePath =
          location === "unmanaged"
            ? path.join(baseDir, "missing")
            : path.join(worktreesDir, "project", "feature");
        const cwd = location === "subdirectory" ? path.join(worktreePath, "src") : worktreePath;
        const cleanupQueued = yield* Deferred.make<Fiber.Fiber<void>>();
        let creations = 0;
        const prepareLaunch = yield* makePrepareTerminalLaunch(() =>
          Effect.succeed({
            id: ThreadId.make("thread-1"),
            projectId: ProjectId.make("project-1"),
            worktreePath: location === "no-worktree" ? null : worktreePath,
            branch: "feature",
          }),
        ).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.mock(ServerConfig.ServerConfig)({
                worktreesDir,
              } as ServerConfig.ServerConfig["Service"]),
              ServerSettings.layerTest(),
              Layer.mock(ProjectService.ProjectService)({
                getById: () => Effect.succeedSome({ workspaceRoot: baseDir } as never),
              }),
              layerNoTaskFolders,
              Layer.mock(GitWorkflowService.GitWorkflowService)({
                pruneWorktrees: () => Effect.void,
                listLocalBranchNames: () => Effect.succeed(["feature"]),
                createWorktree: () =>
                  Effect.gen(function* () {
                    creations++;
                    yield* fs.makeDirectory(cwd, { recursive: true }).pipe(Effect.orDie);
                    const cleanup = yield* withWorkspaceLease(
                      worktreePath,
                      Effect.sync(() => {
                        assert.equal(ptyAdapter.spawnInputs.length, 1);
                      }),
                    ).pipe(Effect.forkChild({ startImmediately: true }));
                    yield* Deferred.succeed(cleanupQueued, cleanup);
                    return {} as never;
                  }),
              }),
            ),
          ),
        );
        const input = openInput({
          cwd,
          worktreePath: location === "subdirectory" ? null : worktreePath,
        });
        const launch = prepareLaunch(input).pipe(
          Effect.flatMap(({ input, recover }) =>
            (method === "attach"
              ? manager.attachStream(input, () => Effect.void).pipe(Effect.asVoid)
              : manager.open(input).pipe(Effect.asVoid)
            ).pipe(Effect.provideService(TerminalManager.TerminalCwdRecovery, recover)),
          ),
        );
        if (location === "unmanaged" || location === "no-worktree") {
          const error = yield* launch.pipe(Effect.flip);
          assert.deepEqual(error, new TerminalCwdNotFoundError({ cwd }));
          assert.equal(creations, 0);
          assert.equal(ptyAdapter.spawnInputs.length, 0);
          return;
        }
        yield* launch;
        yield* Fiber.join(yield* Deferred.await(cleanupQueued));
        assert.equal(creations, 1);
        assert.equal(ptyAdapter.spawnInputs.length, 1);
        assert.isTrue(yield* fs.exists(cwd));
      }),
  );

  it.effect("opens a restored checkout using its new cwd and Action environment", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const restored = yield* fs.makeTempDirectoryScoped({ prefix: "terminal-restored-" });
      yield* fs.makeDirectory(path.join(restored, "nested"));
      const original = path.join(restored, "absent-original");
      const { manager, ptyAdapter } = yield* createManager(5, {
        workspaceAcquisition: () =>
          Effect.succeed({ path: restored, branch: "recovered", restored: true }),
      });
      const terminal = yield* manager.open(
        openInput({
          cwd: path.join(original, "nested"),
          worktreePath: original,
          env: { T3CODE_WORKTREE_PATH: original },
        }),
      );
      assert.equal(terminal.cwd, path.join(restored, "nested"));
      assert.equal(ptyAdapter.spawnInputs[0]?.cwd, path.join(restored, "nested"));
      assert.equal(ptyAdapter.spawnInputs[0]?.env?.T3CODE_WORKTREE_PATH, restored);
    }),
  );

  it.effect("starts no shell when saved-workspace acquisition blocks open or reopen", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5, {
        workspaceAcquisition: () =>
          Effect.fail(
            new WorkspaceAcquisition.WorkspaceUnavailableError({ reason: "snapshot-unavailable" }),
          ),
      });
      for (const operation of [
        manager.open(openInput()),
        manager.close(openInput()).pipe(Effect.andThen(manager.open(openInput()))),
      ])
        assert.equal((yield* Effect.result(operation))._tag, "Failure");
      assert.deepEqual(ptyAdapter.spawnInputs, []);
    }),
  );

  it.effect.each(
    (["open", "reopen", "attach"] as const).flatMap((operation) =>
      [false, true].map((restored) => ({ operation, restored })),
    ),
  )(
    "completes setup and concurrent terminal $operation (restored: $restored) without reversing workspace/thread locks",
    ({ operation, restored }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const original = yield* fs.makeTempDirectoryScoped({ prefix: "terminal-original-" });
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "terminal-restored-" });
        const { manager, ptyAdapter } = yield* createManager(5, {
          workspaceAcquisition: (input) =>
            Effect.succeed({
              path: input.path === original ? baseDir : input.path,
              branch: null,
              restored: input.path === original,
            }),
        });
        const scope = yield* Scope.Scope;
        yield* registerWorkspaceLeaseRoot(baseDir);
        yield* registerWorkspaceLeaseRoot(original);
        const competing =
          yield* Deferred.make<Fiber.Fiber<unknown, TerminalManager.TerminalError>>();
        let launched = false;
        const competingPath = restored ? original : baseDir;
        const input = openInput({ cwd: competingPath, worktreePath: competingPath });
        const runnerLayer = ProjectSetupScriptRunner.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(TerminalManager.TerminalManager, {
                ...manager,
                subscribe: (listener, registerCleanup) =>
                  Effect.gen(function* () {
                    if (!launched) {
                      launched = true;
                      const launch: Effect.Effect<unknown, TerminalManager.TerminalError> =
                        operation === "open"
                          ? manager.open(input)
                          : operation === "reopen"
                            ? manager.close(input).pipe(Effect.andThen(manager.open(input)))
                            : manager.attachStream(input, () => Effect.void);
                      const fiber = yield* launch.pipe(
                        Effect.provideService(Scheduler.PreventSchedulerYield, true),
                        Effect.forkIn(scope, { startImmediately: true }),
                      );
                      yield* Deferred.succeed(competing, fiber);
                    }
                    return yield* manager.subscribe(listener, registerCleanup);
                  }),
              }),
              Layer.mock(ProjectService.ProjectService)({}),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getThreadShell: () => Effect.succeed(null),
              }),
              Layer.mock(UpdateDrainAdmission.UpdateDrainAdmission)({
                admit: (_kind, effect) => effect,
              }),
              ServerSettings.layerTest(),
              NodeCrypto.layer,
              WorkspaceAcquisitionTestkit.layer,
            ),
          ),
        );
        yield* Effect.gen(function* () {
          const runner = yield* ProjectSetupScriptRunner.ProjectSetupScriptRunner;
          const result = yield* runner.runForThread({
            threadId: input.threadId,
            worktreePath: baseDir,
            project: {
              id: ProjectId.make("setup-lock-order"),
              workspaceRoot: baseDir,
              scripts: [
                {
                  id: "setup",
                  name: "Setup",
                  command: "prepare-worktree",
                  icon: "configure",
                  runOnWorktreeCreate: true,
                },
              ],
            },
          });
          expect(result.status).toBe("started");
          const joined = yield* Fiber.join(yield* Deferred.await(competing));
          if (typeof joined === "function") joined();
          expect(ptyAdapter.spawnInputs).toHaveLength(2);
          expect(ptyAdapter.spawnInputs.map(({ cwd }) => cwd)).toEqual([baseDir, baseDir]);
        }).pipe(Effect.provide(runnerLayer));
      }),
  );

  it.effect.each(["open", "reopen", "attach"] as const)(
    "allows close and cancellation while terminal %s waits for a workspace lease",
    (operation) =>
      Effect.gen(function* () {
        const { manager, ptyAdapter, baseDir } = yield* createManager();
        yield* registerWorkspaceLeaseRoot(baseDir);
        const input = openInput({ cwd: baseDir, worktreePath: baseDir });
        yield* manager.open(input);
        ptyAdapter.processes[0]!.exitOnKill = "SIGTERM";
        yield* withWorkspaceLease(
          baseDir,
          Effect.gen(function* () {
            const next = { ...input, terminalId: "competing" };
            const launch: Effect.Effect<unknown, TerminalManager.TerminalError> =
              operation === "open"
                ? manager.open(next)
                : operation === "reopen"
                  ? manager.close(next).pipe(Effect.andThen(manager.open(next)))
                  : manager.attachStream(next, () => Effect.void);
            const competing = yield* launch.pipe(
              Effect.provideService(Scheduler.PreventSchedulerYield, true),
              Effect.forkScoped({ startImmediately: true }),
            );
            yield* manager.close(input);
            yield* Fiber.interrupt(competing);
            expect(Exit.isFailure(yield* Fiber.await(competing))).toBe(true);
          }),
        );
        expect(ptyAdapter.spawnInputs).toHaveLength(1);
        expect(ptyAdapter.processes[0]!.killed).toBe(true);
      }),
  );

  it.effect("attaches to a running shell without reacquiring an unavailable workspace", () =>
    Effect.gen(function* () {
      let unavailable = false;
      const { manager, ptyAdapter } = yield* createManager(5, {
        workspaceAcquisition: (input) =>
          unavailable
            ? Effect.fail(new WorkspaceAcquisition.WorkspaceUnavailableError({ reason: "busy" }))
            : Effect.succeed({ path: input.path, branch: null, restored: false }),
      });
      const input = openInput();
      yield* manager.open(input);
      unavailable = true;
      const events: TerminalAttachStreamEvent[] = [];
      const stop = yield* manager.attachStream(input, (event) =>
        Effect.sync(() => {
          events.push(event);
        }),
      );
      stop();
      expect(events).toMatchObject([{ type: "snapshot", snapshot: { status: "running" } }]);
      expect(ptyAdapter.spawnInputs).toHaveLength(1);
    }),
  );

  it.effect("spawns lazily and reuses running terminal per thread", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const [first, second] = yield* Effect.all(
        [manager.open(openInput()), manager.open(openInput())],
        { concurrency: "unbounded" },
      );
      const third = yield* manager.open(openInput());

      assert.equal(first.threadId, "thread-1");
      assert.equal(first.terminalId, DEFAULT_TERMINAL_ID);
      assert.equal(second.threadId, "thread-1");
      assert.equal(third.threadId, "thread-1");
      expect(ptyAdapter.spawnInputs).toHaveLength(1);
    }),
  );

  it.effect(
    "retains Action profile intent in metadata and attached snapshots, clearing it on ordinary reuse",
    () =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager();
        const action = yield* manager.open(openInput({ terminalLinkProfileName: "Work account" }));
        assert.equal(action.terminalLinkProfileName, "Work account");
        const metadata = yield* Ref.make<ReadonlyArray<TerminalSummary>>([]);
        const stopMetadata = yield* manager.subscribeMetadata((event) =>
          event.type === "snapshot" ? Ref.set(metadata, event.terminals) : Effect.void,
        );
        yield* Effect.addFinalizer(() => Effect.sync(stopMetadata));
        assert.equal((yield* Ref.get(metadata))[0]?.terminalLinkProfileName, "Work account");
        const snapshots = yield* Ref.make<ReadonlyArray<TerminalAttachStreamEvent>>([]);
        const stopAttach = yield* manager.attachStream(
          { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID },
          (event) => Ref.update(snapshots, (events) => [...events, event]),
          undefined,
          undefined,
          false,
        );
        yield* Effect.addFinalizer(() => Effect.sync(stopAttach));
        const attached = (yield* Ref.get(snapshots)).find((event) => event.type === "snapshot");
        assert.equal(
          attached?.type === "snapshot" ? attached.snapshot.terminalLinkProfileName : undefined,
          "Work account",
        );
        expect(ptyAdapter.spawnInputs).toHaveLength(1);
        const exited = yield* Deferred.make<void>();
        const stopExit = yield* manager.subscribe((event) =>
          event.type === "exited"
            ? Deferred.succeed(exited, undefined).pipe(Effect.asVoid)
            : Effect.void,
        );
        yield* Effect.addFinalizer(() => Effect.sync(stopExit));
        yield* Effect.sync(() => ptyAdapter.processes[0]!.emitExit({ exitCode: 0, signal: null }));
        yield* Deferred.await(exited);
        const stopCompleted = yield* manager.observeStream(
          { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID },
          (event) => Ref.update(snapshots, (events) => [...events, event]),
        );
        yield* Effect.addFinalizer(() => Effect.sync(stopCompleted));
        const completed = (yield* Ref.get(snapshots)).findLast(
          (event) => event.type === "snapshot",
        );
        assert.equal(
          completed?.type === "snapshot" ? completed.snapshot.status : undefined,
          "exited",
        );
        assert.equal(
          completed?.type === "snapshot" ? completed.snapshot.terminalLinkProfileName : undefined,
          "Work account",
        );
        const ordinary = yield* manager.open(openInput({ terminalLinkProfileName: null }));
        assert.notProperty(ordinary, "terminalLinkProfileName");
        const ordinaryAttached = (yield* Ref.get(snapshots)).findLast(
          (event) => event.type === "snapshot",
        );
        assert.isDefined(ordinaryAttached);
        if (ordinaryAttached?.type === "snapshot")
          assert.notProperty(ordinaryAttached.snapshot, "terminalLinkProfileName");
        expect(ptyAdapter.spawnInputs).toHaveLength(2);
        const named = yield* manager.open(openInput({ terminalLinkProfileName: "Work account" }));
        assert.equal(named.terminalLinkProfileName, "Work account");
        const reopened = yield* manager.open(
          openInput({ cols: 80, rows: 24, terminalLinkProfileName: null }),
        );
        assert.notProperty(reopened, "terminalLinkProfileName");
      }),
  );

  it.effect.each(["close", "eviction", "fresh-manager", "retained-id", "retained-prefix"] as const)(
    "restores named Action links with retained output after %s without launch intent",
    (mode) =>
      Effect.gen(function* () {
        const fixture = yield* createManager(5, { maxRetainedInactiveSessions: 1 });
        let manager = fixture.manager;
        const terminalId = "term-action-a";
        const target = { threadId: "thread-1", terminalId };
        yield* manager.open(openInput({ terminalId, terminalLinkProfileName: "Work account" }));
        const output = yield* Deferred.make<void>();
        const exited = yield* Deferred.make<void>();
        const stop = yield* manager.subscribe((event) => {
          if (event.terminalId !== terminalId) return Effect.void;
          return event.type === "output"
            ? Deferred.succeed(output, undefined).pipe(Effect.asVoid)
            : event.type === "exited"
              ? Deferred.succeed(exited, undefined).pipe(Effect.asVoid)
              : Effect.void;
        });
        yield* Effect.addFinalizer(() => Effect.sync(stop));
        yield* Effect.sync(() =>
          fixture.ptyAdapter.processes[0]!.emitData("https://example.com/docs\n"),
        );
        yield* Deferred.await(output);
        assert.equal(yield* manager.history(target), "https://example.com/docs\n");
        if (mode === "eviction") {
          yield* Effect.sync(() =>
            fixture.ptyAdapter.processes[0]!.emitExit({ exitCode: 0, signal: null }),
          );
          yield* Deferred.await(exited);
          yield* manager.open(openInput({ terminalId: "term-action-z" }));
          const evicted = yield* Deferred.make<void>();
          const stopMetadata = yield* manager.subscribeMetadata((event) =>
            event.type === "remove" &&
            event.threadId === target.threadId &&
            event.terminalId === terminalId
              ? Deferred.succeed(evicted, undefined).pipe(Effect.asVoid)
              : Effect.void,
          );
          yield* Effect.addFinalizer(() => Effect.sync(stopMetadata));
          yield* Effect.sync(() =>
            fixture.ptyAdapter.processes[1]!.emitExit({ exitCode: 0, signal: null }),
          );
          yield* Deferred.await(evicted);
          expect(
            (yield* manager.refreshMetadata).some((entry) => entry.terminalId === terminalId),
          ).toBe(false);
        } else {
          yield* manager.close(target);
          // Close removes the session before its process exits. Restoration starts afterward.
          yield* manager.waitForThreadShutdown(target.threadId);
          if (mode === "retained-id" || mode === "retained-prefix") {
            yield* manager.closeThreadExcept(
              "thread-1",
              mode === "retained-id" ? [terminalId] : [],
              mode === "retained-prefix" ? ["term-action-"] : [],
            );
          }
          if (mode === "fresh-manager")
            manager = (yield* createManager(5, { logsDir: fixture.logsDir })).manager;
        }
        const attached = yield* Ref.make<ReadonlyArray<TerminalAttachStreamEvent>>([]);
        const stopAttach = yield* manager.attachStream(
          { ...target, cwd: openInput().cwd },
          (event) => Ref.update(attached, (events) => [...events, event]),
        );
        yield* Effect.addFinalizer(() => Effect.sync(stopAttach));
        const restored = (yield* Ref.get(attached)).find((event) => event.type === "snapshot");
        assert.equal(
          restored?.type === "snapshot" ? restored.snapshot.history : undefined,
          "https://example.com/docs\n",
        );
        assert.equal(
          restored?.type === "snapshot" ? restored.snapshot.terminalLinkProfileName : undefined,
          "Work account",
        );
        assert.equal(
          (yield* manager.refreshMetadata).find((entry) => entry.terminalId === terminalId)
            ?.terminalLinkProfileName,
          "Work account",
        );
        yield* manager.close({ ...target, deleteHistory: true });
        const ordinary = yield* manager.open(openInput({ terminalId }));
        assert.equal(ordinary.history, "");
        assert.notProperty(ordinary, "terminalLinkProfileName");
      }),
  );

  it.effect("an explicit ordinary launch clears retained Action output and profile together", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const terminalId = "term-action-a";
      const target = { threadId: "thread-1", terminalId };
      yield* manager.open(openInput({ terminalId, terminalLinkProfileName: "Work account" }));
      const output = yield* Deferred.make<void>();
      const stop = yield* manager.subscribe((event) =>
        event.type === "output"
          ? Deferred.succeed(output, undefined).pipe(Effect.asVoid)
          : Effect.void,
      );
      yield* Effect.addFinalizer(() => Effect.sync(stop));
      yield* Effect.sync(() => ptyAdapter.processes[0]!.emitData("https://example.com/docs\n"));
      yield* Deferred.await(output);
      yield* manager.close(target);
      const ordinary = yield* manager.open(
        openInput({ terminalId, terminalLinkProfileName: null }),
      );
      assert.equal(ordinary.history, "");
      assert.notProperty(ordinary, "terminalLinkProfileName");
      yield* manager.close(target);
      const reopened = yield* manager.open(openInput({ terminalId }));
      assert.equal(reopened.history, "");
      assert.notProperty(reopened, "terminalLinkProfileName");
    }),
  );

  it.effect.each([null, "Work account"])(
    "keeps retained output when explicit %s matches readable intent",
    (profileName) =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager();
        const terminalId = "term-action-a";
        const input = openInput({ terminalId, terminalLinkProfileName: profileName });
        const target = { threadId: input.threadId, terminalId };
        yield* manager.open(input);
        const output = yield* Deferred.make<void>();
        const stop = yield* manager.subscribe((event) =>
          event.type === "output"
            ? Deferred.succeed(output, undefined).pipe(Effect.asVoid)
            : Effect.void,
        );
        yield* Effect.addFinalizer(() => Effect.sync(stop));
        yield* Effect.sync(() => ptyAdapter.processes[0]!.emitData("retained output\n"));
        yield* Deferred.await(output);
        yield* manager.close(target);
        const reopened = yield* manager.open(input);
        assert.equal(reopened.history, "retained output\n");
        assert.equal(reopened.terminalLinkProfileName, profileName ?? undefined);
        assert.equal(yield* manager.history(target), "retained output\n");
      }),
  );

  it.effect.each(["invalid metadata", '{"terminalLinkProfileName":'])(
    "rejects unreadable retained Action intent %s before starting another process",
    (raw) =>
      Effect.gen(function* () {
        const { manager, ptyAdapter, logsDir } = yield* createManager();
        const terminalId = "term-action-a";
        yield* manager.open(openInput({ terminalId, terminalLinkProfileName: "Work account" }));
        yield* manager.close({ threadId: "thread-1", terminalId });
        const fs = yield* FileSystem.FileSystem;
        const logPath = yield* multiTerminalHistoryLogPath(logsDir, "thread-1", terminalId);
        yield* fs.writeFileString(logPath, "retained output\n");
        yield* fs.writeFileString(`${logPath}.profile.json`, raw);
        const reopened = yield* manager.open(openInput({ terminalId })).pipe(Effect.result);
        assert.equal(reopened._tag, "Failure");
        if (reopened._tag === "Failure")
          assert.equal(reopened.failure._tag, "TerminalHistoryError");
        expect(ptyAdapter.spawnInputs).toHaveLength(1);
        assert.equal(yield* fs.readFileString(logPath), "retained output\n");
        assert.equal(yield* fs.readFileString(`${logPath}.profile.json`), raw);
      }),
  );

  it.effect.each([
    { profileName: null, raw: "invalid metadata" },
    { profileName: "Other account", raw: "invalid metadata" },
    { profileName: null, raw: '{"terminalLinkProfileName":' },
    { profileName: "Other account", raw: '{"terminalLinkProfileName":' },
  ])(
    "replaces corrupt retained Action intent with explicit $profileName ($raw)",
    ({ profileName, raw }) =>
      Effect.gen(function* () {
        const { manager, ptyAdapter, logsDir } = yield* createManager();
        const terminalId = "term-action-a";
        const target = { threadId: "thread-1", terminalId };
        const unrelated = { threadId: "thread-1", terminalId: "term-action-b" };
        yield* manager.open(openInput({ terminalId, terminalLinkProfileName: "Work account" }));
        yield* manager.open(
          openInput({ terminalId: unrelated.terminalId, terminalLinkProfileName: "Work account" }),
        );
        const output = yield* Queue.unbounded<string>();
        const stop = yield* manager.subscribe((event) =>
          event.type === "output"
            ? Queue.offer(output, event.terminalId).pipe(Effect.asVoid)
            : Effect.void,
        );
        yield* Effect.addFinalizer(() => Effect.sync(stop));
        yield* Effect.sync(() => ptyAdapter.processes[0]!.emitData("stale Action output\n"));
        assert.equal(yield* Queue.take(output), terminalId);
        yield* Effect.sync(() => ptyAdapter.processes[1]!.emitData("unrelated output\n"));
        assert.equal(yield* Queue.take(output), unrelated.terminalId);
        assert.equal(yield* manager.history(unrelated), "unrelated output\n");
        yield* manager.close(target);
        const fs = yield* FileSystem.FileSystem;
        const logPath = yield* multiTerminalHistoryLogPath(logsDir, target.threadId, terminalId);
        assert.equal(yield* fs.readFileString(logPath), "stale Action output\n");
        yield* fs.writeFileString(`${logPath}.profile.json`, raw);

        const replaced = yield* manager.open(
          openInput({ terminalId, terminalLinkProfileName: profileName }),
        );
        assert.equal(replaced.history, "");
        assert.equal(replaced.terminalLinkProfileName, profileName ?? undefined);
        assert.equal(yield* fs.readFileString(logPath), "");
        if (profileName === null) {
          assert.equal(yield* fs.exists(`${logPath}.profile.json`), false);
        } else {
          assert.equal(
            yield* fs.readFileString(`${logPath}.profile.json`),
            encodeUnknownJson({ terminalLinkProfileName: profileName }),
          );
        }
        expect(ptyAdapter.spawnInputs).toHaveLength(3);
        const unrelatedSnapshot = yield* manager.open(
          openInput({ terminalId: unrelated.terminalId }),
        );
        assert.equal(unrelatedSnapshot.history, "unrelated output\n");
        assert.equal(unrelatedSnapshot.terminalLinkProfileName, "Work account");
        assert.equal(yield* manager.history(unrelated), "unrelated output\n");
        assert.equal(ptyAdapter.processes[1]!.killed, false);
        expect(ptyAdapter.spawnInputs).toHaveLength(3);
        yield* manager.close(target);
        const reopened = yield* manager.open(openInput({ terminalId }));
        assert.equal(reopened.history, "");
        assert.equal(reopened.terminalLinkProfileName, profileName ?? undefined);
      }),
  );

  it.effect.each([{ profileName: null }, { profileName: "Other account" }])(
    "blocks explicit Action intent $profileName when retained transcript clearing fails",
    ({ profileName }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const deniedLogs = new Set<string>();
        const failingFs = FileSystem.FileSystem.of({
          ...fs,
          writeFileString: (file, content, options) =>
            deniedLogs.has(file)
              ? Effect.fail(
                  PlatformError.systemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "writeFileString",
                  }),
                )
              : fs.writeFileString(file, content, options),
        });
        const { manager, ptyAdapter, logsDir } = yield* createManager().pipe(
          Effect.provideService(FileSystem.FileSystem, failingFs),
        );
        const terminalId = "term-action-a";
        const target = { threadId: "thread-1", terminalId };
        const unrelated = { threadId: "thread-1", terminalId: "term-action-b" };
        yield* manager.open(
          openInput({ terminalId: unrelated.terminalId, terminalLinkProfileName: "Work account" }),
        );
        const output = yield* Queue.unbounded<string>();
        const stop = yield* manager.subscribe((event) =>
          event.type === "output"
            ? Queue.offer(output, event.terminalId).pipe(Effect.asVoid)
            : Effect.void,
        );
        yield* Effect.addFinalizer(() => Effect.sync(stop));
        yield* Effect.sync(() => ptyAdapter.processes[0]!.emitData("unrelated output\n"));
        assert.equal(yield* Queue.take(output), unrelated.terminalId);
        assert.equal(yield* manager.history(unrelated), "unrelated output\n");
        const logPath = yield* multiTerminalHistoryLogPath(logsDir, target.threadId, terminalId);
        yield* fs.writeFileString(logPath, "stale Action output\n");
        yield* fs.writeFileString(`${logPath}.profile.json`, "invalid metadata");
        deniedLogs.add(logPath);

        const result = yield* manager
          .open(openInput({ terminalId, terminalLinkProfileName: profileName }))
          .pipe(Effect.result);
        assert.equal(result._tag, "Failure");
        if (result._tag === "Failure") {
          assert.equal(result.failure._tag, "TerminalHistoryError");
          if (result.failure._tag === "TerminalHistoryError")
            assert.equal(result.failure.operation, "write");
        }
        expect(ptyAdapter.spawnInputs).toHaveLength(1);
        assert.equal(yield* fs.readFileString(logPath), "stale Action output\n");
        assert.equal(yield* fs.readFileString(`${logPath}.profile.json`), "invalid metadata");
        const omitted = yield* manager.open(openInput({ terminalId })).pipe(Effect.result);
        assert.equal(omitted._tag, "Failure");
        if (omitted._tag === "Failure" && omitted.failure._tag === "TerminalHistoryError")
          assert.equal(omitted.failure.operation, "read");
        expect((yield* manager.refreshMetadata).map((entry) => entry.terminalId)).toEqual([
          unrelated.terminalId,
        ]);
        const unrelatedSnapshot = yield* manager.open(
          openInput({ terminalId: unrelated.terminalId }),
        );
        assert.equal(unrelatedSnapshot.history, "unrelated output\n");
        assert.equal(unrelatedSnapshot.terminalLinkProfileName, "Work account");
        assert.equal(ptyAdapter.processes[0]!.killed, false);

        // Ordinary output remains best effort even when its transcript cannot be written.
        const unrelatedLog = yield* multiTerminalHistoryLogPath(
          logsDir,
          unrelated.threadId,
          unrelated.terminalId,
        );
        deniedLogs.add(unrelatedLog);
        yield* Effect.sync(() => ptyAdapter.processes[0]!.emitData("more output\n"));
        assert.equal(yield* Queue.take(output), unrelated.terminalId);
        assert.equal(yield* manager.history(unrelated), "unrelated output\n");
        const live = yield* manager.open(openInput({ terminalId: unrelated.terminalId }));
        assert.equal(live.history, "unrelated output\nmore output\n");
        assert.equal(live.status, "running");
        assert.equal(ptyAdapter.processes[0]!.killed, false);
        expect(ptyAdapter.spawnInputs).toHaveLength(1);

        deniedLogs.clear();
        const replaced = yield* manager.open(
          openInput({ terminalId, terminalLinkProfileName: profileName }),
        );
        assert.equal(replaced.history, "");
        assert.equal(replaced.terminalLinkProfileName, profileName ?? undefined);
        yield* manager.close(target);
        const reopened = yield* manager.open(openInput({ terminalId }));
        assert.equal(reopened.terminalLinkProfileName, profileName ?? undefined);
        assert.equal(reopened.history, "");
      }),
  );

  it.effect("does not retain a failed Action launch or disturb other terminal opens", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const deniedProfiles = new Set<string>();
      const failingFs = FileSystem.FileSystem.of({
        ...fs,
        writeFileString: (file, content, options) =>
          deniedProfiles.has(file)
            ? Effect.fail(
                PlatformError.systemError({
                  _tag: "PermissionDenied",
                  module: "FileSystem",
                  method: "writeFileString",
                }),
              )
            : fs.writeFileString(file, content, options),
      });
      const { manager, ptyAdapter, logsDir } = yield* createManager().pipe(
        Effect.provideService(FileSystem.FileSystem, failingFs),
      );
      const unrelated = yield* manager.open(
        openInput({ terminalId: "term-action-b", terminalLinkProfileName: "Other account" }),
      );
      const input = openInput({
        terminalId: "term-action-a",
        terminalLinkProfileName: "Work account",
      });
      const logPath = yield* multiTerminalHistoryLogPath(logsDir, input.threadId, input.terminalId);
      deniedProfiles.add(`${logPath}.profile.json`);
      const [result, pending] = yield* Effect.all(
        [
          manager.open(input).pipe(Effect.result),
          manager.open(openInput({ terminalId: "term-pending" })),
        ],
        { concurrency: "unbounded" },
      );
      assert.equal(result._tag, "Failure");
      if (result._tag === "Failure") {
        assert.equal(result.failure._tag, "TerminalHistoryError");
        if (result.failure._tag === "TerminalHistoryError")
          assert.equal(result.failure.operation, "write");
      }
      assert.equal(pending.status, "running");
      expect(ptyAdapter.spawnInputs).toHaveLength(2);
      expect((yield* manager.refreshMetadata).map((entry) => entry.terminalId).sort()).toEqual([
        unrelated.terminalId,
        pending.terminalId,
      ]);
      const retained = yield* manager.open(openInput({ terminalId: unrelated.terminalId }));
      assert.equal(retained.status, "running");
      assert.equal(retained.pid, unrelated.pid);
      assert.equal(retained.terminalLinkProfileName, "Other account");
      assert.equal(ptyAdapter.processes[0]!.killed, false);

      deniedProfiles.clear();
      const retried = yield* manager.open(input);
      assert.equal(retried.status, "running");
      assert.equal(retried.terminalLinkProfileName, "Work account");
      assert.equal(
        yield* fs.readFileString(`${logPath}.profile.json`),
        encodeUnknownJson({ terminalLinkProfileName: "Work account" }),
      );
      const reused = yield* manager.open(input);
      assert.equal(reused.pid, retried.pid);
      expect(ptyAdapter.spawnInputs).toHaveLength(3);
    }),
  );

  it.effect("keeps independent Action commands, profiles, and output in separate terminals", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const inputs = [
        openInput({ terminalId: "term-client-a", terminalLinkProfileName: "Work account" }),
        openInput({ terminalId: "term-client-b", terminalLinkProfileName: "Other account" }),
      ];
      const opened = yield* Effect.forEach(inputs, (input) => manager.open(input), {
        concurrency: "unbounded",
      });
      expect(new Set(opened.map((entry) => entry.terminalId)).size).toBe(2);
      expect(opened.map((entry) => entry.terminalLinkProfileName)).toEqual([
        "Work account",
        "Other account",
      ]);
      yield* Effect.forEach(
        inputs,
        (input, index) =>
          manager.write({
            threadId: input.threadId,
            terminalId: input.terminalId,
            data: `echo client-${index}\r`,
          }),
        { concurrency: "unbounded" },
      );
      expect(ptyAdapter.processes[0]?.writes).toContain("echo client-0\r");
      expect(ptyAdapter.processes[1]?.writes).toContain("echo client-1\r");
      const output = yield* Queue.unbounded<string>();
      const stop = yield* manager.subscribe((event) =>
        event.type === "output"
          ? Queue.offer(output, event.terminalId).pipe(Effect.asVoid)
          : Effect.void,
      );
      yield* Effect.addFinalizer(() => Effect.sync(stop));
      for (let index = 0; index < inputs.length; index++) {
        yield* Effect.sync(() => ptyAdapter.processes[index]!.emitData(`client-${index} output\n`));
        assert.equal(yield* Queue.take(output), inputs[index]!.terminalId);
      }
      expect(yield* manager.history(inputs[0]!)).toBe("client-0 output\n");
      expect(yield* manager.history(inputs[1]!)).toBe("client-1 output\n");
      expect(ptyAdapter.processes.map((process) => process.killed)).toEqual([false, false]);
      expect(ptyAdapter.spawnInputs).toHaveLength(2);
    }),
  );

  it.effect("refuses to create a missing terminal for read-only attach", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const result = yield* manager
        .attachStream(openInput(), () => Effect.void, undefined, undefined, false)
        .pipe(Effect.result);

      assert.equal(result._tag, "Failure");
      assert.equal(
        result._tag === "Failure" ? result.failure._tag : null,
        "TerminalSessionLookupError",
      );
      expect(ptyAdapter.spawnInputs).toHaveLength(0);
    }),
  );

  it.effect.each(["awaiting-exit", "metadata-removed"] as const)(
    "rejects attachment queued during shutdown when %s and permits a fresh attachment afterward",
    (phase) =>
      Effect.gen(function* () {
        const forceKillSent = yield* Deferred.make<void>();
        const removalStarted = yield* Deferred.make<void>();
        const closeStarted = yield* Deferred.make<void>();
        const releaseClose = yield* Deferred.make<void>();
        const { manager, ptyAdapter } = yield* createManager(5, {
          processKillGraceMs: 0,
          processExitWaitMs: 100,
        });
        yield* manager.open(openInput());
        const process = ptyAdapter.processes[0]!;
        process.exitOnKill = undefined;
        process.onKill = (signal) => {
          if (signal === "SIGKILL") Deferred.doneUnsafe(forceKillSent, Effect.void);
        };
        const unsubscribeMetadata = yield* manager.subscribeMetadata((event) =>
          event.type === "remove"
            ? Deferred.succeed(removalStarted, undefined).pipe(Effect.asVoid)
            : Effect.void,
        );
        yield* Effect.addFinalizer(() => Effect.sync(unsubscribeMetadata));
        const unsubscribeEvents = yield* manager.subscribe((event) =>
          phase === "metadata-removed" && event.type === "closed"
            ? Deferred.succeed(closeStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseClose)),
              )
            : Effect.void,
        );
        yield* Effect.addFinalizer(() => Effect.sync(unsubscribeEvents));
        const stopping = yield* manager.shutdownThread("thread-1").pipe(Effect.forkScoped);
        yield* Deferred.await(forceKillSent);
        if (phase === "metadata-removed") {
          // Close owns the thread lock while delivering this event, so a slow
          // event consumer pins Stop independently of the exit observers.
          yield* Deferred.await(closeStarted);
          process.emitExit({ exitCode: 0, signal: 9 });
          yield* Deferred.await(removalStarted);
          expect(yield* manager.metadata).toEqual([]);
        }
        const rejectedEvents: TerminalAttachStreamEvent[] = [];
        const attaching = yield* manager
          .attachStream(openInput(), (event) =>
            Effect.sync(() => {
              rejectedEvents.push(event);
            }),
          )
          .pipe(Effect.result, Effect.forkScoped({ startImmediately: true }));
        expect(attaching.pollUnsafe()).toBeUndefined();
        expect(stopping.pollUnsafe()).toBeUndefined();
        expect(ptyAdapter.spawnInputs).toHaveLength(1);

        if (phase === "awaiting-exit") process.emitExit({ exitCode: 0, signal: 9 });
        else yield* Deferred.succeed(releaseClose, undefined);
        yield* Fiber.join(stopping);
        const result = yield* Fiber.join(attaching);
        expect(result._tag === "Failure" ? result.failure._tag : null).toBe(
          "TerminalNotRunningError",
        );
        expect(ptyAdapter.spawnInputs).toHaveLength(1);
        expect(rejectedEvents).toEqual([]);
        expect(yield* manager.metadata).toEqual([]);

        const unsubscribe = yield* manager.attachStream(openInput(), () => Effect.void);
        yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
        expect(ptyAdapter.spawnInputs).toHaveLength(2);
        expect(rejectedEvents).toEqual([]);
        ptyAdapter.processes[1]!.exitOnKill = "SIGTERM";
        yield* manager.shutdownThread("thread-1");
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("does not auto-open an attachment queued behind a committed idle close", () =>
    Effect.gen(function* () {
      const removing = yield* Deferred.make<void>();
      const finishRemoval = yield* Deferred.make<void>();
      const { manager, ptyAdapter } = yield* createManager(5, {
        processKillGraceMs: 0,
        subprocessInspector: () =>
          Effect.succeed({ hasRunningSubprocess: false, childCommand: null, processIds: [] }),
        unregisterTerminal: () =>
          Deferred.succeed(removing, undefined).pipe(Effect.andThen(Deferred.await(finishRemoval))),
      });
      yield* manager.open(openInput());
      ptyAdapter.processes[0]!.exitOnKill = "SIGTERM";
      const closing = yield* manager.closeIdle({ threadId: "thread-1" }).pipe(Effect.forkScoped);
      // Inspection releases the thread lock. Hold actual closure before it
      // removes the observed session, so attachment queues behind that close.
      yield* Deferred.await(removing);
      const attaching = yield* manager
        .attachStream(openInput(), () => Effect.void)
        .pipe(Effect.result, Effect.forkScoped({ startImmediately: true }));
      const attachmentWhileClosing = attaching.pollUnsafe();
      const signalsWhileClosing = [...ptyAdapter.processes[0]!.killSignals];

      yield* Deferred.succeed(finishRemoval, undefined);
      yield* Fiber.join(closing);
      yield* manager.waitForThreadShutdown("thread-1");
      const result = yield* Fiber.join(attaching);
      expect(attachmentWhileClosing).toBeUndefined();
      expect(signalsWhileClosing).toEqual([]);
      expect(result._tag === "Failure" ? result.failure._tag : null).toBe(
        "TerminalNotRunningError",
      );
      expect(ptyAdapter.spawnInputs).toHaveLength(1);
      expect(yield* manager.metadata).toEqual([]);

      const unsubscribe = yield* manager.attachStream(openInput(), () => Effect.void);
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      expect(ptyAdapter.spawnInputs).toHaveLength(2);
      ptyAdapter.processes[1]!.exitOnKill = "SIGTERM";
      yield* manager.shutdownThread("thread-1");
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "keeps concurrent shutdown protected after interruption and clears it after completion",
    () =>
      Effect.gen(function* () {
        const firstCleanup = yield* Deferred.make<void>();
        const secondCleanup = yield* Deferred.make<void>();
        const releaseFirst = yield* Deferred.make<void>();
        const releaseSecond = yield* Deferred.make<void>();
        const gates = [
          { started: firstCleanup, release: releaseFirst },
          { started: secondCleanup, release: releaseSecond },
        ];
        const { manager, ptyAdapter } = yield* createManager(5, {
          processKillGraceMs: 0,
          unregisterTerminal: ({ threadId }) =>
            Effect.suspend(() => {
              const gate = threadId === "thread-1" ? gates.shift() : undefined;
              return gate === undefined
                ? Effect.void
                : Deferred.succeed(gate.started, undefined).pipe(
                    Effect.andThen(Deferred.await(gate.release)),
                  );
            }),
        });
        yield* manager.open(openInput());
        const first = yield* manager.shutdownThread("thread-1").pipe(Effect.forkScoped);
        yield* Deferred.await(firstCleanup);
        const second = yield* manager
          .shutdownThread("thread-1")
          .pipe(Effect.forkScoped({ startImmediately: true }));
        yield* Fiber.interrupt(first);
        yield* Deferred.await(secondCleanup);
        const attaching = yield* manager
          .attachStream(openInput({ terminalId: "new-terminal" }), () => Effect.void)
          .pipe(Effect.result, Effect.forkScoped({ startImmediately: true }));
        expect(attaching.pollUnsafe()).toBeUndefined();
        const unsubscribeOther = yield* manager.attachStream(
          openInput({ threadId: "thread-2" }),
          () => Effect.void,
        );
        yield* Effect.addFinalizer(() => Effect.sync(unsubscribeOther));
        expect(ptyAdapter.spawnInputs).toHaveLength(2);

        yield* Deferred.succeed(releaseSecond, undefined);
        yield* Fiber.join(second);
        const result = yield* Fiber.join(attaching);
        expect(result._tag === "Failure" ? result.failure._tag : null).toBe(
          "TerminalNotRunningError",
        );
        expect(ptyAdapter.spawnInputs).toHaveLength(2);
        const unsubscribe = yield* manager.attachStream(
          openInput({ terminalId: "new-terminal" }),
          () => Effect.void,
        );
        yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
        expect(ptyAdapter.spawnInputs).toHaveLength(3);
        yield* manager.shutdownThread("thread-1");
        yield* manager.shutdownThread("thread-2");
      }),
  );

  it.effect("does not recreate a detached terminal from metadata during normal kill grace", () =>
    Effect.gen(function* () {
      const termSent = yield* Deferred.make<void>();
      const removed = yield* Deferred.make<void>();
      let environmentResolutions = 0;
      const { manager, ptyAdapter, logsDir } = yield* createManager(5, {
        processKillGraceMs: 10,
        resolveProviderInstanceEnvironment: () =>
          Effect.sync(() => {
            environmentResolutions += 1;
            return {};
          }),
      });
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0]!;
      process.onKill = (signal) => {
        if (signal === "SIGTERM") Deferred.doneUnsafe(termSent, Effect.void);
      };
      const unsubscribeMetadata = yield* manager.subscribeMetadata((event) =>
        event.type === "remove"
          ? Deferred.succeed(removed, undefined).pipe(Effect.asVoid)
          : Effect.void,
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribeMetadata));

      yield* manager.close({ threadId: "thread-1", deleteHistory: true });
      yield* Deferred.await(termSent);
      const retainedMetadata = yield* manager.metadata;
      const historyPath = yield* historyLogPath(logsDir);
      expect(yield* pathExists(historyPath)).toBe(false);
      const rejectedEvents: TerminalAttachStreamEvent[] = [];
      const error = yield* manager
        .attachStream(
          {
            ...openInput({ cwd: "/missing-terminal-directory" }),
            providerInstanceId: ProviderInstanceId.make("test-provider"),
            restartIfNotRunning: true,
          },
          (event) =>
            Effect.sync(() => {
              rejectedEvents.push(event);
            }),
        )
        .pipe(Effect.flip);

      expect(error._tag).toBe("TerminalNotRunningError");
      expect(environmentResolutions).toBe(0);
      expect(ptyAdapter.spawnInputs).toHaveLength(1);
      expect(process.killSignals).toEqual(yield* expectedKillSignals("SIGTERM"));
      expect(yield* manager.metadata).toEqual(retainedMetadata);
      expect(yield* pathExists(historyPath)).toBe(false);

      yield* TestClock.adjust("10 millis");
      yield* Deferred.await(removed);
      yield* manager.waitForThreadShutdown("thread-1");
      const snapshots: TerminalAttachStreamEvent[] = [];
      const unsubscribe = yield* manager.attachStream(openInput(), (event) =>
        Effect.sync(() => {
          snapshots.push(event);
        }),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));

      expect(ptyAdapter.spawnInputs).toHaveLength(2);
      expect(snapshots).toEqual([
        expect.objectContaining({
          type: "snapshot",
          snapshot: expect.objectContaining({
            status: "running",
            pid: ptyAdapter.processes[1]?.pid,
          }),
        }),
      ]);
      expect(rejectedEvents).toEqual([]);
      ptyAdapter.processes[1]!.exitOnKill = "SIGTERM";
      yield* manager.shutdownThread("thread-1");
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "keeps failed retained terminals visible without respawning on repeated attachment",
    () =>
      Effect.gen(function* () {
        const removed = yield* Deferred.make<void>();
        const { manager, ptyAdapter } = yield* createManager(5, { processKillGraceMs: 0 });
        yield* manager.open(openInput());
        const process = ptyAdapter.processes[0]!;
        process.killFailure = new Error("signal failure");
        const unsubscribeMetadata = yield* manager.subscribeMetadata((event) =>
          event.type === "remove" && event.threadId === "thread-1"
            ? Deferred.succeed(removed, undefined).pipe(Effect.asVoid)
            : Effect.void,
        );
        yield* Effect.addFinalizer(() => Effect.sync(unsubscribeMetadata));
        expect((yield* manager.shutdownThread("thread-1").pipe(Effect.result))._tag).toBe(
          "Failure",
        );
        const retainedMetadata = yield* manager.metadata;
        const rejectedEvents: TerminalAttachStreamEvent[] = [];
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const error = yield* manager
            .attachStream(openInput(), (event) =>
              Effect.sync(() => {
                rejectedEvents.push(event);
              }),
            )
            .pipe(Effect.flip);
          expect(error._tag).toBe("TerminalNotRunningError");
          expect(yield* manager.metadata).toEqual(retainedMetadata);
        }
        expect(ptyAdapter.spawnInputs).toHaveLength(1);
        expect(process.killSignals).toEqual(yield* expectedKillSignals("SIGTERM"));
        expect(retainedMetadata).toEqual([
          expect.objectContaining({
            threadId: "thread-1",
            pid: process.pid,
            status: "running",
            hasRunningSubprocess: true,
          }),
        ]);

        const unsubscribeOtherThread = yield* manager.attachStream(
          openInput({ threadId: "thread-2" }),
          () => Effect.void,
        );
        const unsubscribeOtherId = yield* manager.attachStream(
          openInput({ terminalId: "other-terminal" }),
          () => Effect.void,
        );
        yield* Effect.addFinalizer(() => Effect.sync(unsubscribeOtherThread));
        yield* Effect.addFinalizer(() => Effect.sync(unsubscribeOtherId));
        expect(ptyAdapter.spawnInputs).toHaveLength(3);
        expect(process.killSignals).toEqual(yield* expectedKillSignals("SIGTERM"));

        process.emitExit({ exitCode: 0, signal: null });
        yield* Deferred.await(removed);
        yield* manager.waitForThreadShutdown("thread-1");
        const unsubscribe = yield* manager.attachStream(openInput(), () => Effect.void);
        yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));

        expect(ptyAdapter.spawnInputs).toHaveLength(4);
        expect(process.killSignals).toEqual(yield* expectedKillSignals("SIGTERM"));
        expect(rejectedEvents).toEqual([]);
        yield* manager.shutdownThread("thread-1");
        yield* manager.shutdownThread("thread-2");
      }),
  );

  it.effect(
    "blocks processless session attachment but attaches to an explicit live replacement",
    () =>
      Effect.gen(function* () {
        const replacementVisible = yield* Deferred.make<void>();
        const { manager, ptyAdapter } = yield* createManager(5, { processKillGraceMs: 0 });
        yield* manager.open(openInput());
        const original = ptyAdapter.processes[0]!;
        original.killFailure = new Error("signal failure");
        ptyAdapter.spawnFailures.push(new Error("replacement spawn failed"));
        const failedReplacement = yield* manager.open(
          openInput({ env: { TERMINAL_CONTEXT: "replacement" } }),
        );
        expect(failedReplacement.status).toBe("error");
        expect((yield* manager.waitForThreadShutdown("thread-1").pipe(Effect.result))._tag).toBe(
          "Failure",
        );
        const retainedMetadata = yield* manager.metadata;
        const rejectedEvents: TerminalAttachStreamEvent[] = [];
        const error = yield* manager
          .attachStream({ ...openInput(), restartIfNotRunning: true }, (event) =>
            Effect.sync(() => {
              rejectedEvents.push(event);
            }),
          )
          .pipe(Effect.flip);

        expect(error._tag).toBe("TerminalNotRunningError");
        expect(ptyAdapter.spawnInputs).toHaveLength(2);
        expect(ptyAdapter.processes).toHaveLength(1);
        expect(yield* manager.metadata).toEqual(retainedMetadata);
        expect(original.killSignals).toEqual(yield* expectedKillSignals("SIGTERM"));

        const replacement = yield* manager.open(
          openInput({ env: { TERMINAL_CONTEXT: "replacement" } }),
        );
        const { shellFamily: _shellFamily, ...replacementSnapshot } = replacement;
        const attachedEvents: TerminalAttachStreamEvent[] = [];
        const unsubscribe = yield* manager.attachStream(
          { ...openInput(), restartIfNotRunning: true },
          (event) =>
            Effect.sync(() => {
              attachedEvents.push(event);
            }),
        );
        yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
        expect(ptyAdapter.spawnInputs).toHaveLength(3);
        expect(attachedEvents).toEqual([
          expect.objectContaining({ type: "snapshot", snapshot: replacementSnapshot }),
        ]);
        expect(original.killSignals).toEqual(yield* expectedKillSignals("SIGTERM"));
        const unsubscribeMetadata = yield* manager.subscribeMetadata((event) =>
          event.type === "upsert" && event.terminal.pid === replacement.pid
            ? Deferred.succeed(replacementVisible, undefined).pipe(Effect.asVoid)
            : Effect.void,
        );
        yield* Effect.addFinalizer(() => Effect.sync(unsubscribeMetadata));

        original.emitExit({ exitCode: 0, signal: null });
        yield* Deferred.await(replacementVisible);
        expect(yield* manager.metadata).toEqual([
          expect.objectContaining({ status: "running", pid: replacement.pid }),
        ]);
        expect(rejectedEvents).toEqual([]);
        yield* manager.shutdownThread("thread-1");
      }),
  );

  it.effect("delivers failed replacement metadata when the retained process exits", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      yield* manager.open(openInput());
      const original = ptyAdapter.processes[0]!;
      original.killFailure = new Error("signal failure");
      ptyAdapter.spawnFailures.push(new Error("replacement spawn failed"));
      const replacement = yield* manager.open(
        openInput({ env: { TERMINAL_CONTEXT: "replacement" } }),
      );
      expect(replacement.status).toBe("error");

      const updated = yield* Deferred.make<TerminalMetadataStreamEvent>();
      const unsubscribe = yield* manager.subscribeMetadata((event) =>
        event.type === "snapshot"
          ? Effect.void
          : Deferred.succeed(updated, event).pipe(Effect.asVoid),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));

      original.emitExit({ exitCode: 0, signal: null });
      expect(yield* Deferred.await(updated)).toEqual({
        type: "upsert",
        terminal: expect.objectContaining({ status: "error", pid: null }),
      });
    }),
  );

  it.effect("keeps attach streams live when a terminal id is closed and reopened", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const attachEvents = yield* Ref.make<ReadonlyArray<TerminalAttachStreamEvent>>([]);
      const unsubscribe = yield* manager.attachStream(openInput(), (event) =>
        Ref.update(attachEvents, (events) => [...events, event]),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));

      yield* manager.close({
        threadId: "thread-1",
        terminalId: DEFAULT_TERMINAL_ID,
        deleteHistory: true,
      });
      yield* manager.open(openInput());

      const events = yield* Ref.get(attachEvents);
      expect(events.map((event) => event.type)).toEqual(["snapshot", "closed", "snapshot"]);
      expect(
        events.filter((event) => event.type === "snapshot").map((event) => event.snapshot.status),
      ).toEqual(["running", "running"]);
      expect(ptyAdapter.spawnInputs).toHaveLength(2);
    }),
  );

  // Which client owns the shared PTY size is left open by the issue, so this only asserts
  // that every attached renderer is told the grid the PTY actually has.
  it.effect("tells every attached stream the shared PTY size when attaches disagree", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const wideEvents: TerminalAttachStreamEvent[] = [];
      const narrowEvents: TerminalAttachStreamEvent[] = [];
      const stopWide = yield* manager.attachStream(openInput({ cols: 130, rows: 15 }), (event) =>
        Effect.sync(() => {
          wideEvents.push(event);
        }),
      );
      yield* Effect.addFinalizer(() => Effect.sync(stopWide));
      const stopNarrow = yield* manager.attachStream(openInput({ cols: 54, rows: 15 }), (event) =>
        Effect.sync(() => {
          narrowEvents.push(event);
        }),
      );
      yield* Effect.addFinalizer(() => Effect.sync(stopNarrow));

      const spawned = ptyAdapter.spawnInputs[0]!;
      const ptySize = ptyAdapter.processes[0]!.resizeCalls.at(-1) ?? {
        cols: spawned.cols,
        rows: spawned.rows,
      };
      const lastReportedSize = (events: ReadonlyArray<TerminalAttachStreamEvent>) => {
        for (const event of events.toReversed()) {
          const source: Record<string, unknown> =
            event.type === "snapshot" ? event.snapshot : event;
          if (typeof source.cols === "number" && typeof source.rows === "number") {
            return { cols: source.cols, rows: source.rows };
          }
        }
        return null;
      };

      expect({
        wide: lastReportedSize(wideEvents),
        narrow: lastReportedSize(narrowEvents),
      }).toEqual({ wide: ptySize, narrow: ptySize });
    }),
  );

  it.effect("gives the PTY back to the remaining viewer when the narrowest one detaches", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const restored = yield* Deferred.make<void>();
      const stopWide = yield* manager.attachStream(
        openInput({ cols: 130, rows: 15 }),
        (event) =>
          event.type === "activity" && event.cols === 130 && event.rows === 15
            ? Deferred.succeed(restored, undefined).pipe(Effect.asVoid)
            : Effect.void,
        undefined,
        "wide",
      );
      yield* Effect.addFinalizer(() => Effect.sync(stopWide));
      const stopNarrow = yield* manager.attachStream(
        openInput({ cols: 54, rows: 15 }),
        () => Effect.void,
        undefined,
        "narrow",
      );
      const process = ptyAdapter.processes[0]!;

      yield* manager.resize(
        { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID, cols: 80, rows: 12 },
        "narrow",
      );
      // A resize from a client with no attached stream cannot override attached viewers.
      yield* manager.resize({
        threadId: "thread-1",
        terminalId: DEFAULT_TERMINAL_ID,
        cols: 200,
        rows: 50,
      });
      expect(process.resizeCalls.at(-1)).toEqual({ cols: 80, rows: 12 });

      stopNarrow();
      yield* Deferred.await(restored);
      expect(process.resizeCalls.at(-1)).toEqual({ cols: 130, rows: 15 });
    }),
  );

  // Client retries resend the first attach's size, which a later resize may have replaced.
  it.effect("keeps a viewer's resized grid when the same viewer attaches again", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const restored = yield* Deferred.make<void>();
      const stopWide = yield* manager.attachStream(
        openInput({ cols: 130, rows: 15 }),
        (event) =>
          event.type === "activity" && event.cols === 130 && event.rows === 15
            ? Deferred.succeed(restored, undefined).pipe(Effect.asVoid)
            : Effect.void,
        undefined,
        "wide",
      );
      yield* Effect.addFinalizer(() => Effect.sync(stopWide));
      const stopFirst = yield* manager.attachStream(
        openInput({ cols: 54, rows: 15 }),
        () => Effect.void,
        undefined,
        "phone",
      );
      const process = ptyAdapter.processes[0]!;
      yield* manager.resize(
        { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID, cols: 100, rows: 15 },
        "phone",
      );

      const stopRetry = yield* manager.attachStream(
        { ...openInput({ cols: 54, rows: 15 }), resume: true },
        () => Effect.void,
        undefined,
        "phone",
      );
      expect(process.resizeCalls.at(-1)).toEqual({ cols: 100, rows: 15 });

      stopRetry();
      stopFirst();
      yield* Deferred.await(restored);
      expect(process.resizeCalls.at(-1)).toEqual({ cols: 130, rows: 15 });
      expect(ptyAdapter.spawnInputs).toHaveLength(1);
    }),
  );

  // Every attached renderer answers the same query; a second DECRQM answer breaks Vim's input.
  it.effect("lets one attached viewer answer terminal queries on a shared PTY", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const attach = (terminalId: string, viewerId: string) =>
        manager.attachStream(openInput({ terminalId }), () => Effect.void, undefined, viewerId);
      const stopFirst = yield* attach(DEFAULT_TERMINAL_ID, "first");
      const stopSecond = yield* attach(DEFAULT_TERMINAL_ID, "second");
      const stopOther = yield* attach("other", "second");
      yield* Effect.addFinalizer(() => Effect.sync(() => (stopSecond(), stopOther())));
      const [shared, other] = ptyAdapter.processes;
      const modeReply = "\x1b[?12;2$y";
      const write = (terminalId: string, viewerId: string, data: string, reply?: boolean) =>
        manager.write(
          { threadId: "thread-1", terminalId, data, ...(reply ? { reply } : {}) },
          viewerId,
        );

      yield* write(DEFAULT_TERMINAL_ID, "first", modeReply, true);
      yield* write(DEFAULT_TERMINAL_ID, "second", modeReply, true);
      yield* write(DEFAULT_TERMINAL_ID, "second", "iHELLO");
      yield* write("other", "second", modeReply, true);
      expect(shared!.writes).toEqual([modeReply, "iHELLO"]);
      expect(other!.writes).toEqual([modeReply]);

      stopFirst();
      yield* write(DEFAULT_TERMINAL_ID, "first", modeReply, true);
      yield* write(DEFAULT_TERMINAL_ID, "second", modeReply, true);
      yield* write(DEFAULT_TERMINAL_ID, "first", modeReply, true);
      expect(shared!.writes).toEqual([modeReply, "iHELLO", modeReply]);
    }),
  );

  const createPasteManager = () =>
    createManager(5, {
      subprocessInspector: () =>
        Effect.succeed({ hasRunningSubprocess: false, childCommand: null, processIds: [] }),
    });

  it.effect.each(["complete", "abort", "timeout", "close"] as const)(
    "releases pending terminal input after paste %s",
    (interruption) =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createPasteManager();
        yield* manager.open(openInput());
        const target = { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID };
        const process = ptyAdapter.processes[0]!;
        process.onKill = () => process.emitExit({ exitCode: 0, signal: 0 });
        const endPrefix = TERMINAL_BRACKETED_PASTE_END.slice(0, -1);
        const endSuffix = TERMINAL_BRACKETED_PASTE_END.slice(-1);
        const begin = TERMINAL_BRACKETED_PASTE_START + "partial";
        const writePaste = (data: string, bracketedPaste: TerminalWriteInput["bracketedPaste"]) =>
          manager.write({ ...target, data, ...(bracketedPaste && { bracketedPaste }) }, "paste");
        yield* writePaste(begin, "start");
        const pending = yield* manager
          .write({ ...target, data: "next" }, "typing")
          .pipe(Effect.forkScoped({ startImmediately: true }));
        expect(process.writes).toEqual([begin]);

        if (interruption === "complete") {
          const badEnd = yield* writePaste("incomplete end", "end").pipe(Effect.flip);
          expect(badEnd._tag).toBe("TerminalWriteError");
          expect(process.writes).toEqual([begin]);
          yield* writePaste(endPrefix, "continue");
          yield* writePaste(endSuffix, "end");
        } else if (interruption === "abort") {
          yield* writePaste(TERMINAL_BRACKETED_PASTE_END, "abort");
        } else if (interruption === "timeout") {
          yield* TestClock.adjust("15 seconds");
        } else {
          yield* manager.close(target);
          yield* manager.open(openInput());
          const reopened = ptyAdapter.processes[1]!;
          reopened.onKill = () => reopened.emitExit({ exitCode: 0, signal: 0 });
          expect(reopened.writes).toEqual([]);
        }
        if (interruption === "close") {
          const error = yield* Fiber.join(pending).pipe(Effect.flip);
          expect(error._tag).toBe("TerminalNotRunningError");
          expect(process.writes).toEqual([begin]);
          expect(ptyAdapter.processes[1]!.writes).toEqual([]);
        } else {
          yield* Fiber.join(pending);
          expect(process.writes).toEqual(
            interruption === "complete"
              ? [begin, endPrefix, endSuffix, "next"]
              : [begin, TERMINAL_BRACKETED_PASTE_END, "next"],
          );
        }
        const lateEnd = yield* writePaste(TERMINAL_BRACKETED_PASTE_END, "end").pipe(Effect.exit);
        expect(Exit.isFailure(lateEnd)).toBe(true);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(["end", "abort", "timeout"] as const)(
    "releases input after a plain split write ends by %s without adding a bracket",
    (finish) =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createPasteManager();
        yield* manager.open(openInput());
        const target = { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID };
        const process = ptyAdapter.processes[0]!;
        process.onKill = () => process.emitExit({ exitCode: 0, signal: 0 });
        yield* manager.write({ ...target, data: "first", plainWrite: "start" }, "paste");
        const pending = yield* manager
          .write({ ...target, data: "typing" }, "other")
          .pipe(Effect.forkScoped({ startImmediately: true }));
        expect(process.writes).toEqual(["first"]);
        if (finish === "timeout") {
          yield* TestClock.adjust("15 seconds");
        } else {
          yield* manager.write(
            { ...target, data: finish === "end" ? "last" : "", plainWrite: finish },
            "paste",
          );
        }
        yield* Fiber.join(pending);
        expect(process.writes).toEqual(
          finish === "end" ? ["first", "last", "typing"] : ["first", "typing"],
        );
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(["raw", "close", "deadline"] as const)(
    "holds a new shell's overlong command until its terminal leaves canonical mode (%s)",
    (outcome) =>
      Effect.gen(function* () {
        const probes = yield* Queue.unbounded<Deferred.Deferred<boolean>>();
        const { manager, ptyAdapter } = yield* createManager(5, {
          shellResolver: () => "/bin/zsh",
          processTable: Effect.succeed([{ pid: 9000, ppid: 1, name: "zsh" }]),
          canonicalInput: () =>
            Effect.gen(function* () {
              const probe = yield* Deferred.make<boolean>();
              yield* Queue.offer(probes, probe);
              return yield* Deferred.await(probe);
            }),
        });
        yield* manager.open(openInput());
        const target = { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID };
        const process = ptyAdapter.processes[0]!;
        process.onKill = () => process.emitExit({ exitCode: 0, signal: 0 });
        const answerProbe = (canonical: boolean) =>
          Queue.take(probes).pipe(Effect.flatMap((probe) => Deferred.succeed(probe, canonical)));
        const first = `echo ${"x".repeat(5_000)}\r`;
        const second = `echo ${"y".repeat(5_000)}\r`;

        const pending = yield* Effect.all(
          [manager.write({ ...target, data: first }), manager.write({ ...target, data: second })],
          { concurrency: "unbounded" },
        ).pipe(Effect.forkScoped({ startImmediately: true }));
        yield* answerProbe(true);
        process.emitData("Starting shell\n");
        yield* answerProbe(true);
        yield* TestClock.adjust("10 seconds");
        yield* answerProbe(true);
        yield* manager.write({ ...target, data: "y\r" });
        expect(process.writes).toEqual(["y\r"]);

        if (outcome === "close") {
          yield* manager.close(target);
          const error = yield* Fiber.join(pending).pipe(Effect.flip);
          expect(error._tag).toBe("TerminalNotRunningError");
          expect(process.writes).toEqual(["y\r"]);
          return;
        }
        if (outcome === "deadline") {
          // A shell with no line editor never reads raw: the write fails rather than being cut.
          yield* TestClock.adjust("60 seconds");
          const error = yield* Fiber.join(pending).pipe(Effect.flip);
          expect(error._tag).toBe("TerminalWriteError");
          expect(process.writes).toEqual(["y\r"]);
          // The probe cut off at the deadline was the last one.
          yield* Queue.take(probes);
          yield* TestClock.adjust("10 seconds");
          expect(yield* Queue.size(probes)).toBe(0);
          return;
        }
        process.emitData("$ ");
        yield* answerProbe(false);
        yield* Fiber.join(pending);
        expect(process.writes).toEqual(["y\r", first, second]);
        // Past startup, a program reading canonical input gets what it is sent.
        yield* manager.write({ ...target, data: first });
        expect(process.writes).toEqual(["y\r", first, second, first]);
        expect(yield* Queue.size(probes)).toBe(0);
      }).pipe(Effect.provide([TestClock.layer(), layerWithHostPlatform("linux")])),
  );

  it.effect("does not reserve the terminal when writing a paste start fails", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createPasteManager();
      yield* manager.open(openInput());
      const target = { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID };
      const process = ptyAdapter.processes[0]!;
      process.onKill = () => process.emitExit({ exitCode: 0, signal: 0 });
      process.writeFailure = new Error("write failed");
      const error = yield* manager
        .write(
          {
            ...target,
            data: TERMINAL_BRACKETED_PASTE_START + "paste",
            bracketedPaste: "start",
          },
          "paste",
        )
        .pipe(Effect.flip);
      expect(error._tag).toBe("TerminalWriteError");

      process.writeFailure = undefined;
      yield* manager.write(
        {
          ...target,
          data: TERMINAL_BRACKETED_PASTE_END,
          bracketedPaste: "abort",
        },
        "paste",
      );
      yield* manager.write({ ...target, data: "next" }, "typing");
      expect(process.writes).toEqual(["next"]);
    }),
  );

  it.effect("resumed attaches after close never respawn until the terminal is reopened", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      yield* manager.open(openInput());
      yield* manager.close({ threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID });

      const attachEvents = yield* Ref.make<ReadonlyArray<TerminalAttachStreamEvent>>([]);
      const unsubscribe = yield* manager.attachStream(
        { ...openInput(), restartIfNotRunning: true, resume: true },
        (event) => Ref.update(attachEvents, (events) => [...events, event]),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      expect((yield* Ref.get(attachEvents)).map((event) => event.type)).toEqual(["closed"]);
      expect(ptyAdapter.spawnInputs).toHaveLength(1);

      yield* manager.open(openInput());
      const events = yield* Ref.get(attachEvents);
      expect(events.map((event) => event.type)).toEqual(["closed", "snapshot"]);
      expect(ptyAdapter.spawnInputs).toHaveLength(2);
    }),
  );

  it.effect("resumed attaches respect closes before this server has seen a terminal", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      yield* manager.close({ threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID });

      const attachEvents = yield* Ref.make<ReadonlyArray<TerminalAttachStreamEvent>>([]);
      const unsubscribe = yield* manager.attachStream(
        { ...openInput(), restartIfNotRunning: true, resume: true },
        (event) => Ref.update(attachEvents, (events) => [...events, event]),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      expect((yield* Ref.get(attachEvents)).map((event) => event.type)).toEqual(["closed"]);
      expect(ptyAdapter.spawnInputs).toHaveLength(0);
    }),
  );

  it.effect("resumed attaches leave exited and evicted terminals stopped", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5, {
        maxRetainedInactiveSessions: 1,
      });
      const exited = yield* Deferred.make<void>();
      const unsubscribeEvents = yield* manager.subscribe((event) =>
        event.type === "exited"
          ? Deferred.succeed(exited, undefined).pipe(Effect.asVoid)
          : Effect.void,
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribeEvents));
      yield* manager.open(openInput());
      ptyAdapter.processes[0]?.emitExit({ exitCode: 0, signal: 0 });
      yield* Deferred.await(exited);

      const attachEvents = yield* Ref.make<ReadonlyArray<TerminalAttachStreamEvent>>([]);
      const unsubscribe = yield* manager.attachStream(
        { ...openInput(), restartIfNotRunning: true, resume: true },
        (event) => Ref.update(attachEvents, (events) => [...events, event]),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      expect(yield* Ref.get(attachEvents)).toEqual([
        { type: "snapshot", snapshot: expect.objectContaining({ status: "exited" }) },
      ]);
      expect(ptyAdapter.spawnInputs).toHaveLength(1);

      // A failed startup adds a second inactive session before the next resumed attach.
      ptyAdapter.spawnFailures.push(new Error("forkpty(3) failed."));
      expect((yield* manager.open(openInput({ threadId: "thread-2" }))).status).toBe("error");
      const unsubscribeEvicted = yield* manager.attachStream(
        { ...openInput(), restartIfNotRunning: true, resume: true },
        (event) => Ref.update(attachEvents, (events) => [...events, event]),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribeEvicted));
      expect((yield* Ref.get(attachEvents)).map((event) => event.type)).toEqual([
        "snapshot",
        "closed",
      ]);
      expect(ptyAdapter.spawnInputs).toHaveLength(2);
    }),
  );

  it.effect("resumed attaches recreate terminals this server has never seen", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const attachEvents = yield* Ref.make<ReadonlyArray<TerminalAttachStreamEvent>>([]);
      const unsubscribe = yield* manager.attachStream({ ...openInput(), resume: true }, (event) =>
        Ref.update(attachEvents, (events) => [...events, event]),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      expect(yield* Ref.get(attachEvents)).toEqual([
        { type: "snapshot", snapshot: expect.objectContaining({ status: "running" }) },
      ]);
      expect(ptyAdapter.spawnInputs).toHaveLength(1);
    }),
  );

  const pathExists = (filePath: string) =>
    Effect.flatMap(Effect.service(FileSystem.FileSystem), (fs) => fs.exists(filePath));

  const readFileString = (filePath: string) =>
    Effect.flatMap(Effect.service(FileSystem.FileSystem), (fs) => fs.readFileString(filePath));

  const writeFileString = (filePath: string, contents: string) =>
    Effect.flatMap(Effect.service(FileSystem.FileSystem), (fs) =>
      fs.writeFileString(filePath, contents),
    );

  it.effect("handles an exit replayed during subscription after publishing startup", () =>
    Effect.gen(function* () {
      const ptyAdapter = new FakePtyAdapter();
      ptyAdapter.exitOnSubscribe = { exitCode: 7, signal: null };
      const { manager, getEvents } = yield* createManager(5, { ptyAdapter });
      const exited = yield* Deferred.make<void>();
      const unsubscribe = yield* manager.subscribe((event) =>
        event.type === "exited"
          ? Deferred.succeed(exited, undefined).pipe(Effect.asVoid)
          : Effect.void,
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      yield* manager.open(openInput());
      yield* Deferred.await(exited);
      const events = yield* getEvents;
      expect(events.map((event) => event.type)).toEqual(["started", "exited"]);
      expect(events[1]).toMatchObject({ exitCode: 7 });
      const attached: TerminalAttachStreamEvent[] = [];
      const stopAttach = yield* manager.attachStream(openInput(), (event) =>
        Effect.sync(() => {
          attached.push(event);
        }),
      );
      yield* Effect.addFinalizer(() => Effect.sync(stopAttach));
      expect(attached.find((event) => event.type === "snapshot")).toMatchObject({
        snapshot: { status: "exited", exitCode: 7 },
      });
    }),
  );

  it.effect("rejects conditional paste chunks when the process has gone", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const input = openInput();
      const original = yield* manager.open(input);
      if (original.pid === null) throw new Error("Expected a running terminal");
      expect(original.supportsConditionalWrites).toBe(true);
      const pasteChunk = {
        threadId: input.threadId,
        terminalId: original.terminalId,
        data: "\x1b[200~paste",
        expectedPid: original.pid,
      };
      yield* manager.write(pasteChunk);
      yield* manager.close({ threadId: input.threadId, terminalId: original.terminalId });
      expect(yield* manager.write(pasteChunk).pipe(Effect.flip)).toMatchObject({
        _tag: "TerminalProcessChangedError",
      });
      yield* manager.open(input);
      expect(yield* manager.write(pasteChunk).pipe(Effect.flip)).toMatchObject({
        _tag: "TerminalProcessChangedError",
      });
      yield* manager.write({
        threadId: input.threadId,
        terminalId: original.terminalId,
        data: "after",
      });
      expect(ptyAdapter.processes.map(({ writes }) => writes)).toEqual([
        [pasteChunk.data],
        ["after"],
      ]);
    }),
  );

  it.effect("supports multiple terminals per thread independently", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      yield* manager.open(openInput({ terminalId: "default" }));
      yield* manager.open(openInput({ terminalId: "term-2" }));

      const first = ptyAdapter.processes[0];
      const second = ptyAdapter.processes[1];
      expect(first).toBeDefined();
      expect(second).toBeDefined();
      if (!first || !second) return;

      yield* manager.write({ threadId: "thread-1", terminalId: "default", data: "pwd\n" });
      yield* manager.write({ threadId: "thread-1", terminalId: "term-2", data: "ls\n" });
      yield* manager.write({
        threadId: "thread-1",
        terminalId: "term-2",
        data: "\x1b[M \x80(",
        binary: true,
      });

      expect(first.writes).toEqual(["pwd\n"]);
      expect(second.writes).toEqual(["ls\n", Buffer.from([0x1b, 0x5b, 0x4d, 0x20, 0x80, 0x28])]);
      expect(ptyAdapter.spawnInputs).toHaveLength(2);
    }),
  );

  const exitSnapshotTestProcesses = Effect.fnUntraced(function* (
    manager: ManagerFixture["manager"],
    ptyAdapter: FakePtyAdapter,
    terminals: ReadonlyArray<Pick<TerminalOpenInput, "threadId" | "terminalId">>,
  ) {
    const remainingTerminals = new Set(
      terminals.map(({ threadId, terminalId }) => JSON.stringify([threadId, terminalId])),
    );
    const exited = yield* Deferred.make<void>();
    const unsubscribe = yield* manager.subscribe((event) =>
      Effect.gen(function* () {
        if (
          event.type === "exited" &&
          remainingTerminals.delete(JSON.stringify([event.threadId, event.terminalId])) &&
          remainingTerminals.size === 0
        ) {
          yield* Deferred.succeed(exited, undefined);
        }
      }),
    );
    // Restarted processes have no live manager listener; wait for one exit
    // per current terminal rather than counting every historical fake process.
    for (const process of ptyAdapter.processes) process.emitExit({ exitCode: 0, signal: null });
    yield* Deferred.await(exited);
    unsubscribe();
  });

  const createSnapshotBoundaryManager = (
    source: "native" | "fallback",
    ptyAdapter: FakePtyAdapter,
    processTable: NonNullable<CreateManagerOptions["processTable"]>,
    options: CreateManagerOptions = {},
  ) => {
    const processRunner: ProcessRunner.ProcessRunner["Service"] = {
      run: (input) =>
        processTable.pipe(
          Effect.map((entries) => {
            expect(input.args).toEqual(["-eo", "pid=,ppid=,comm="]);
            return {
              stdout: entries.map(({ pid, ppid, name }) => `${pid} ${ppid} ${name}`).join("\n"),
              stderr: "",
              code: ChildProcessSpawner.ExitCode(0),
              timedOut: false,
              stdoutTruncated: false,
              stderrTruncated: false,
              stdoutInvalidUtf8: false,
              stderrInvalidUtf8: false,
            };
          }),
        ),
    };
    return createManager(5, {
      ptyAdapter,
      shellResolver: () => "/opt/tools/my-shell",
      subprocessPollIntervalMs: 60_000,
      ...options,
      ...(source === "native" ? { processTable } : {}),
    }).pipe(
      Effect.provideService(ProcessRunner.ProcessRunner, processRunner),
      Effect.provide(layerWithHostPlatform("linux")),
    );
  };

  it.effect.each(["native", "fallback"] as const)(
    "forwards first input at 100 ms while the same thread's %s idle snapshot is stalled",
    (source) =>
      Effect.gen(function* () {
        const inspectionEntered = yield* Deferred.make<void>();
        const finishInspection = yield* Deferred.make<void>();
        const ptyAdapter = new FakePtyAdapter();
        let holdNextSnapshot = false;
        const processTable = Effect.gen(function* () {
          const entries = ptyAdapter.processes.map((process) => ({
            pid: process.pid,
            ppid: 1,
            name: process.writes.includes("exec node\r") ? "node" : "zsh",
          }));
          if (holdNextSnapshot) {
            holdNextSnapshot = false;
            yield* Deferred.succeed(inspectionEntered, undefined);
            yield* Deferred.await(finishInspection);
          }
          return entries;
        });
        const { manager } = yield* createSnapshotBoundaryManager(source, ptyAdapter, processTable);
        yield* TestClock.adjust(0);
        const terminal = openInput();
        yield* manager.open(terminal);
        const process = ptyAdapter.processes[0]!;
        process.exitOnKill = "SIGTERM";
        holdNextSnapshot = true;
        const closing = yield* manager.closeIdle(terminal).pipe(Effect.forkScoped);
        yield* Deferred.await(inspectionEntered);
        const writing = yield* manager
          .write({ ...terminal, data: "exec node\r" })
          .pipe(Effect.forkScoped);
        yield* TestClock.adjust("100 millis");
        const writesAtDeadline = [...process.writes];
        const writerFinishedAtDeadline = writing.pollUnsafe() !== undefined;
        const cleanupStillPending = closing.pollUnsafe() === undefined;
        // Release and retire every fake before assertions, including when the
        // old locking behavior prevents input from reaching the PTY on time.
        yield* Deferred.succeed(finishInspection, undefined);
        yield* Fiber.join(writing);
        yield* Fiber.join(closing);
        const killedByStaleCleanup = process.killed;
        yield* manager.closeIdle(terminal);
        const killedByFreshCleanup = process.killed;
        if (!process.killed) yield* exitSnapshotTestProcesses(manager, ptyAdapter, [terminal]);

        expect(writesAtDeadline).toEqual(["exec node\r"]);
        expect(writerFinishedAtDeadline).toBe(true);
        expect(cleanupStillPending).toBe(true);
        expect(killedByStaleCleanup).toBe(false);
        expect(killedByFreshCleanup).toBe(false);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(["native", "fallback", "custom"] as const)(
    "keeps newly active input after a same-thread %s idle inspection returns its stale result",
    (source) =>
      Effect.gen(function* () {
        const inspectionEntered = yield* Deferred.make<void>();
        const finishInspection = yield* Deferred.make<void>();
        const ptyAdapter = new FakePtyAdapter();
        let holdNextInspection = false;
        const gateInspection = Effect.gen(function* () {
          if (holdNextInspection) {
            holdNextInspection = false;
            yield* Deferred.succeed(inspectionEntered, undefined);
            yield* Deferred.await(finishInspection);
          }
        });
        const processTable = Effect.gen(function* () {
          const entries = ptyAdapter.processes.map((process) => ({
            pid: process.pid,
            ppid: 1,
            name: process.writes.includes("exec node\r") ? "node" : "zsh",
          }));
          yield* gateInspection;
          return entries;
        });
        const { manager } = yield* source === "custom"
          ? createManager(5, {
              ptyAdapter,
              subprocessPollIntervalMs: 60_000,
              subprocessInspector: () =>
                gateInspection.pipe(
                  Effect.as({ hasRunningSubprocess: false, childCommand: null, processIds: [] }),
                ),
            })
          : createSnapshotBoundaryManager(source, ptyAdapter, processTable);
        yield* TestClock.adjust(0);
        const terminal = openInput();
        yield* manager.open(terminal);
        const process = ptyAdapter.processes[0]!;
        process.exitOnKill = "SIGTERM";
        // Capture the actual shell before the scan, so its stale idle result
        // really would close this PTY unless successful input invalidates it.
        yield* manager.write({ ...terminal, data: "prepare\r" });
        holdNextInspection = true;
        const closing = yield* manager.closeIdle(terminal).pipe(Effect.forkScoped);
        yield* Deferred.await(inspectionEntered);
        yield* manager.write({ ...terminal, data: "exec node\r" });
        yield* Deferred.succeed(finishInspection, undefined);
        yield* Fiber.join(closing);
        const killSignals = [...process.killSignals];
        if (!process.killed) yield* exitSnapshotTestProcesses(manager, ptyAdapter, [terminal]);
        expect(process.writes).toEqual(["prepare\r", "exec node\r"]);
        expect(killSignals).toEqual([]);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each([
    { source: "native", replacement: "context-changing open" },
    { source: "fallback", replacement: "context-changing open" },
    { source: "custom", replacement: "context-changing open" },
    { source: "native", replacement: "close and reopen" },
    { source: "fallback", replacement: "close and reopen" },
    { source: "custom", replacement: "close and reopen" },
  ] as const)(
    "keeps the replacement PTY after $replacement during a same-thread $source idle inspection",
    ({ source, replacement }) =>
      Effect.gen(function* () {
        const inspectionEntered = yield* Deferred.make<void>();
        const finishInspection = yield* Deferred.make<void>();
        const ptyAdapter = new FakePtyAdapter();
        let holdNextInspection = false;
        const gateInspection = Effect.gen(function* () {
          if (holdNextInspection) {
            holdNextInspection = false;
            yield* Deferred.succeed(inspectionEntered, undefined);
            yield* Deferred.await(finishInspection);
          }
        });
        const processTable = Effect.gen(function* () {
          const entries = ptyAdapter.processes.map((process) => ({
            pid: process.pid,
            ppid: 1,
            name: "zsh",
          }));
          yield* gateInspection;
          return entries;
        });
        const fs = yield* FileSystem.FileSystem;
        const cwdStat = yield* fs.stat(process.cwd());
        // Replacement should suspend only on the held inspection, rather
        // than real filesystem promises outside TestClock's scheduler.
        const replacementFileSystem = {
          ...fs,
          stat: (path: string) =>
            path === process.cwd() ? Effect.succeed(cwdStat) : fs.stat(path),
          exists: () => Effect.succeed(false),
          remove: () => Effect.void,
          writeFileString: () => Effect.void,
        };
        const { manager } = yield* (
          source === "custom"
            ? createManager(5, {
                ptyAdapter,
                subprocessPollIntervalMs: 60_000,
                subprocessInspector: () =>
                  gateInspection.pipe(
                    Effect.as({ hasRunningSubprocess: false, childCommand: null, processIds: [] }),
                  ),
              })
            : createSnapshotBoundaryManager(source, ptyAdapter, processTable)
        ).pipe(Effect.provideService(FileSystem.FileSystem, replacementFileSystem));
        yield* TestClock.adjust(0);
        const terminal = openInput();
        yield* manager.open(terminal);
        ptyAdapter.processes[0]!.exitOnKill = "SIGTERM";
        yield* manager.write({ ...terminal, data: "prepare\r" });
        holdNextInspection = true;
        const closing = yield* manager.closeIdle(terminal).pipe(Effect.forkScoped);
        yield* Deferred.await(inspectionEntered);
        const replacing = yield* (
          replacement === "context-changing open"
            ? manager.open(openInput({ env: { TERMINAL_CONTEXT: "replacement" } }))
            : manager.close(terminal).pipe(Effect.andThen(manager.open(terminal)))
        ).pipe(Effect.forkScoped({ startImmediately: true }));
        yield* TestClock.adjust("100 millis");
        const replacedWhileInspectionPending = ptyAdapter.processes.length === 2;
        yield* Deferred.succeed(finishInspection, undefined);
        yield* Fiber.join(replacing);
        yield* Fiber.join(closing);
        const replacementProcess = ptyAdapter.processes[1]!;
        const replacementKillSignals = [...replacementProcess.killSignals];
        if (!replacementProcess.killed) {
          yield* exitSnapshotTestProcesses(manager, ptyAdapter, [terminal]);
        }
        expect(replacedWhileInspectionPending).toBe(true);
        expect(replacementKillSignals).toEqual([]);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  const readIdleInspectionMetadata = Effect.fnUntraced(function* (
    manager: ManagerFixture["manager"],
  ) {
    const events: TerminalMetadataStreamEvent[] = [];
    const unsubscribe = yield* manager.subscribeMetadata((event) =>
      Effect.sync(() => {
        events.push(event);
      }),
    );
    unsubscribe();
    const initial = events[0];
    return initial?.type === "snapshot" ? initial.terminals : [];
  });

  it.effect.each([
    { source: "native", operation: "open" },
    { source: "fallback", operation: "open" },
    { source: "custom", operation: "open" },
    { source: "native", operation: "attach" },
    { source: "fallback", operation: "attach" },
    { source: "custom", operation: "attach" },
  ] as const)(
    "keeps the existing PTY after active $operation during a same-thread $source idle inspection",
    ({ source, operation }) =>
      Effect.gen(function* () {
        const inspectionEntered = yield* Deferred.make<void>();
        const finishInspection = yield* Deferred.make<void>();
        const ptyAdapter = new FakePtyAdapter();
        let holdNextInspection = false;
        const gateInspection = Effect.gen(function* () {
          if (holdNextInspection) {
            holdNextInspection = false;
            yield* Deferred.succeed(inspectionEntered, undefined);
            yield* Deferred.await(finishInspection);
          }
        });
        const processTable = gateInspection.pipe(Effect.as([{ pid: 9000, ppid: 1, name: "zsh" }]));
        const fs = yield* FileSystem.FileSystem;
        const cwdStat = yield* fs.stat(process.cwd());
        const activeOpenFileSystem = {
          ...fs,
          stat: (path: string) =>
            path === process.cwd() ? Effect.succeed(cwdStat) : fs.stat(path),
        };
        const { manager } = yield* (
          source === "custom"
            ? createManager(5, {
                ptyAdapter,
                subprocessPollIntervalMs: 60_000,
                subprocessInspector: () =>
                  gateInspection.pipe(
                    Effect.as({ hasRunningSubprocess: false, childCommand: null, processIds: [] }),
                  ),
              })
            : createSnapshotBoundaryManager(source, ptyAdapter, processTable)
        ).pipe(Effect.provideService(FileSystem.FileSystem, activeOpenFileSystem));
        yield* TestClock.adjust(0);
        const terminal = openInput();
        yield* manager.open(terminal);
        const originalProcess = ptyAdapter.processes[0]!;
        originalProcess.exitOnKill = "SIGTERM";
        yield* manager.write({ ...terminal, data: "prepare\r" });
        const originalMetadata = yield* readIdleInspectionMetadata(manager);
        holdNextInspection = true;
        const closing = yield* manager.closeIdle(terminal).pipe(Effect.forkScoped);
        yield* Deferred.await(inspectionEntered);
        let returnedPid: number | null = null;
        const listener = (event: TerminalAttachStreamEvent) =>
          Effect.sync(() => {
            if (event.type === "snapshot") returnedPid = event.snapshot.pid;
          });
        const activeOpening = yield* (
          operation === "open"
            ? manager.open(terminal).pipe(
                Effect.tap((snapshot) =>
                  Effect.sync(() => {
                    returnedPid = snapshot.pid;
                  }),
                ),
                Effect.asVoid,
              )
            : manager
                .attachStream(terminal, listener)
                .pipe(
                  Effect.flatMap((unsubscribe) =>
                    Effect.addFinalizer(() => Effect.sync(unsubscribe)),
                  ),
                )
        ).pipe(Effect.forkScoped({ startImmediately: true }));
        yield* TestClock.adjust("100 millis");
        const completedBeforeInspection = activeOpening.pollUnsafe() !== undefined;
        const pidBeforeInspection = returnedPid;
        const spawnCountBeforeInspection = ptyAdapter.processes.length;
        const cleanupStillPending = closing.pollUnsafe() === undefined;
        yield* Deferred.succeed(finishInspection, undefined);
        yield* Fiber.join(activeOpening);
        yield* Fiber.join(closing);
        const staleKillSignals = [...originalProcess.killSignals];
        const metadataAfterStaleInspection = yield* readIdleInspectionMetadata(manager);
        // A successful open/attach invalidates this scan only; it must not
        // permanently protect a shell from the next explicit idle cleanup.
        for (const process of ptyAdapter.processes) process.exitOnKill = "SIGTERM";
        yield* manager.closeIdle(terminal);
        const metadataAfterFreshInspection = yield* readIdleInspectionMetadata(manager);
        if (metadataAfterFreshInspection.some((terminal) => terminal.status === "running")) {
          yield* exitSnapshotTestProcesses(manager, ptyAdapter, [terminal]);
        }
        expect(completedBeforeInspection).toBe(true);
        expect(pidBeforeInspection).toBe(originalProcess.pid);
        expect(spawnCountBeforeInspection).toBe(1);
        expect(cleanupStillPending).toBe(true);
        expect(staleKillSignals).toEqual([]);
        expect(metadataAfterStaleInspection).toEqual(originalMetadata);
        expect(originalProcess.killSignals).toEqual(yield* expectedKillSignals("SIGTERM"));
        expect(metadataAfterFreshInspection).toEqual([]);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(["native", "fallback", "custom"] as const)(
    "closes an idle PTY after passive observation and metadata reads during its %s inspection",
    (source) =>
      Effect.gen(function* () {
        const inspectionEntered = yield* Deferred.make<void>();
        const finishInspection = yield* Deferred.make<void>();
        const ptyAdapter = new FakePtyAdapter();
        let holdNextInspection = false;
        const gateInspection = Effect.gen(function* () {
          if (holdNextInspection) {
            holdNextInspection = false;
            yield* Deferred.succeed(inspectionEntered, undefined);
            yield* Deferred.await(finishInspection);
          }
        });
        const processTable = gateInspection.pipe(Effect.as([{ pid: 9000, ppid: 1, name: "zsh" }]));
        const { manager } = yield* source === "custom"
          ? createManager(5, {
              ptyAdapter,
              subprocessPollIntervalMs: 60_000,
              subprocessInspector: () =>
                gateInspection.pipe(
                  Effect.as({ hasRunningSubprocess: false, childCommand: null, processIds: [] }),
                ),
            })
          : createSnapshotBoundaryManager(source, ptyAdapter, processTable);
        yield* TestClock.adjust(0);
        const terminal = openInput();
        yield* manager.open(terminal);
        const process = ptyAdapter.processes[0]!;
        process.exitOnKill = "SIGTERM";
        yield* manager.write({ ...terminal, data: "prepare\r" });
        holdNextInspection = true;
        const closing = yield* manager.closeIdle(terminal).pipe(Effect.forkScoped);
        yield* Deferred.await(inspectionEntered);
        const observedEvents: TerminalAttachStreamEvent[] = [];
        const observing = yield* manager
          .observeStream(terminal, (event) =>
            Effect.sync(() => {
              observedEvents.push(event);
            }),
          )
          .pipe(
            Effect.flatMap((unsubscribe) => Effect.addFinalizer(() => Effect.sync(unsubscribe))),
            Effect.result,
            Effect.forkScoped({ startImmediately: true }),
          );
        yield* TestClock.adjust("100 millis");
        const metadataDuringInspection = yield* readIdleInspectionMetadata(manager);
        yield* Deferred.succeed(finishInspection, undefined);
        yield* Fiber.join(observing);
        yield* Fiber.join(closing);
        const metadataAfterInspection = yield* readIdleInspectionMetadata(manager);
        const killSignals = [...process.killSignals];
        if (!process.killed) yield* exitSnapshotTestProcesses(manager, ptyAdapter, [terminal]);
        expect(metadataDuringInspection).toEqual([
          expect.objectContaining({ pid: process.pid, status: "running" }),
        ]);
        expect(observedEvents[0]).toEqual(
          expect.objectContaining({
            type: "snapshot",
            snapshot: expect.objectContaining({ pid: process.pid }),
          }),
        );
        expect(killSignals).toEqual(yield* expectedKillSignals("SIGTERM"));
        expect(metadataAfterInspection).toEqual([]);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each([
    { source: "native", boundary: "open" },
    { source: "fallback", boundary: "open" },
    { source: "native", boundary: "close and reopen" },
    { source: "fallback", boundary: "close and reopen" },
  ] as const)(
    "captures the actual wrapper shell after $boundary during an older $source snapshot",
    ({ source, boundary }) =>
      Effect.gen(function* () {
        const staleSnapshotStarted = yield* Deferred.make<void>();
        const releaseStaleSnapshot = yield* Deferred.make<void>();
        const ptyAdapter = new FakePtyAdapter();
        let holdNextSnapshot = false;
        const processTable = Effect.gen(function* () {
          // Freeze the table before suspending so a newly spawned PID is absent.
          const entries = ptyAdapter.processes
            .filter((process) => !process.killed)
            .map((process) => ({
              pid: process.pid,
              ppid: 1,
              name: process.writes.includes("exec command\r") ? "node" : "zsh",
            }));
          if (holdNextSnapshot) {
            holdNextSnapshot = false;
            yield* Deferred.succeed(staleSnapshotStarted, undefined);
            yield* Deferred.await(releaseStaleSnapshot);
          }
          return entries;
        });
        const { manager } = yield* createSnapshotBoundaryManager(source, ptyAdapter, processTable);
        yield* TestClock.adjust(0);
        const holder = { threadId: "snapshot-holder", terminalId: "idle" };
        const idle = { threadId: "thread-1", terminalId: "idle" };
        const exec = { threadId: "thread-1", terminalId: "exec" };
        yield* manager.open(openInput(holder));
        ptyAdapter.processes.at(-1)!.exitOnKill = "SIGTERM";
        yield* manager.open(openInput(exec));
        yield* manager.write({ ...exec, data: "exec command\r" });
        const execProcess = ptyAdapter.processes.at(-1)!;
        if (boundary === "close and reopen") {
          yield* manager.open(openInput(idle));
          ptyAdapter.processes.at(-1)!.exitOnKill = "SIGTERM";
        }
        holdNextSnapshot = true;
        const checkingHolder = yield* manager.closeIdle(holder).pipe(Effect.forkScoped);
        yield* Deferred.await(staleSnapshotStarted);

        if (boundary === "close and reopen") {
          yield* manager.close(idle);
          yield* manager.open(openInput(idle));
        } else yield* manager.open(openInput(idle));
        const idleProcess = ptyAdapter.processes.at(-1)!;
        idleProcess.exitOnKill = "SIGTERM";
        const writing = yield* manager.write({ ...idle, data: "noop\r" }).pipe(Effect.forkScoped);
        yield* TestClock.adjust(0);
        yield* Deferred.succeed(releaseStaleSnapshot, undefined);
        yield* Fiber.join(writing);
        yield* Fiber.join(checkingHolder);
        yield* manager.closeIdle({ threadId: "thread-1" });

        const remaining = [
          { terminal: idle, process: idleProcess },
          { terminal: exec, process: execProcess },
        ]
          .filter(({ process }) => !process.killed)
          .map(({ terminal }) => terminal);
        if (remaining.length > 0) {
          yield* exitSnapshotTestProcesses(manager, ptyAdapter, remaining);
        }
        expect(idleProcess.writes).toEqual(["noop\r"]);
        expect(idleProcess.killSignals).toEqual(yield* expectedKillSignals("SIGTERM"));
        expect(execProcess.killSignals).toEqual([]);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(["native", "fallback"] as const)(
    "retains a childless exec after input succeeds during an older %s snapshot",
    (source) =>
      Effect.gen(function* () {
        const staleSnapshotStarted = yield* Deferred.make<void>();
        const releaseStaleSnapshot = yield* Deferred.make<void>();
        const ptyAdapter = new FakePtyAdapter();
        let holdNextSnapshot = false;
        const processTable = Effect.gen(function* () {
          // The held scan observes an idle shell before its next successful write.
          const entries = ptyAdapter.processes
            .filter((process) => !process.killed)
            .map((process) => ({
              pid: process.pid,
              ppid: 1,
              name: process.writes.includes("exec command\r") ? "node" : "zsh",
            }));
          if (holdNextSnapshot) {
            holdNextSnapshot = false;
            yield* Deferred.succeed(staleSnapshotStarted, undefined);
            yield* Deferred.await(releaseStaleSnapshot);
          }
          return entries;
        });
        const { manager } = yield* createSnapshotBoundaryManager(source, ptyAdapter, processTable);
        yield* TestClock.adjust(0);
        const holder = { threadId: "snapshot-holder", terminalId: "idle" };
        const exec = { threadId: "thread-1", terminalId: "exec" };
        const idle = { threadId: "thread-1", terminalId: "idle" };
        yield* manager.open(openInput(holder));
        ptyAdapter.processes.at(-1)!.exitOnKill = "SIGTERM";
        yield* manager.open(openInput(exec));
        const execProcess = ptyAdapter.processes.at(-1)!;
        yield* manager.open(openInput(idle));
        const idleProcess = ptyAdapter.processes.at(-1)!;
        execProcess.exitOnKill = "SIGTERM";
        idleProcess.exitOnKill = "SIGTERM";
        // Finish identity capture before starting the stale scan, so the next
        // write forwards immediately while the old process table is pending.
        yield* manager.write({ ...exec, data: "prepare\r" });
        holdNextSnapshot = true;
        const checkingHolder = yield* manager.closeIdle(holder).pipe(Effect.forkScoped);
        yield* Deferred.await(staleSnapshotStarted);
        yield* manager.write({ ...exec, data: "exec command\r" });
        expect(execProcess.writes).toEqual(["prepare\r", "exec command\r"]);

        const checkingThread = yield* manager
          .closeIdle({ threadId: "thread-1" })
          .pipe(Effect.forkScoped);
        yield* TestClock.adjust(0);
        yield* Deferred.succeed(releaseStaleSnapshot, undefined);
        yield* Fiber.join(checkingThread);
        yield* Fiber.join(checkingHolder);

        const remaining = [
          { terminal: idle, process: idleProcess },
          { terminal: exec, process: execProcess },
        ]
          .filter(({ process }) => !process.killed)
          .map(({ terminal }) => terminal);
        if (remaining.length > 0) {
          yield* exitSnapshotTestProcesses(manager, ptyAdapter, remaining);
        }
        expect(execProcess.killSignals).toEqual([]);
        expect(idleProcess.killSignals).toEqual(yield* expectedKillSignals("SIGTERM"));
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(["native", "fallback"] as const)(
    "retains exec roots and child commands after output invalidates a held post-write %s poll",
    (source) =>
      Effect.gen(function* () {
        const staleSnapshotStarted = yield* Deferred.make<void>();
        const releaseStaleSnapshot = yield* Deferred.make<void>();
        const outputsProcessed = yield* Deferred.make<void>();
        const ptyAdapter = new FakePtyAdapter();
        let holdNextSnapshot = false;
        let commandsStarted = false;
        let snapshotCalls = 0;
        const processTable = Effect.gen(function* () {
          snapshotCalls += 1;
          // The poll sees the submitted commands before either shell runs them.
          const entries = [
            { pid: 9000, ppid: 1, name: commandsStarted ? "node" : "zsh" },
            { pid: 9001, ppid: 1, name: "zsh" },
            ...(commandsStarted ? [{ pid: 9100, ppid: 9001, name: "node" }] : []),
          ];
          if (holdNextSnapshot) {
            holdNextSnapshot = false;
            yield* Deferred.succeed(staleSnapshotStarted, undefined);
            yield* Deferred.await(releaseStaleSnapshot);
          }
          return entries;
        });
        const { manager } = yield* createSnapshotBoundaryManager(source, ptyAdapter, processTable);
        yield* TestClock.adjust(0);
        const terminals = ["exec", "child"].map((terminalId) => ({
          threadId: "thread-1",
          terminalId,
        }));
        yield* Effect.forEach(terminals, (terminal) => manager.open(openInput(terminal)));
        for (const process of ptyAdapter.processes) process.exitOnKill = "SIGTERM";
        yield* manager.write({ ...terminals[0]!, data: "exec node\r" });
        yield* manager.write({ ...terminals[1]!, data: "node child\r" });
        holdNextSnapshot = true;
        yield* TestClock.adjust("60 seconds");
        yield* Deferred.await(staleSnapshotStarted);
        const callsBeforeOutput = snapshotCalls;
        const pendingOutputs = new Set(terminals.map(({ terminalId }) => terminalId));
        const unsubscribe = yield* manager.subscribe((event) =>
          event.type === "output" &&
          pendingOutputs.delete(event.terminalId) &&
          pendingOutputs.size === 0
            ? Deferred.succeed(outputsProcessed, undefined).pipe(Effect.asVoid)
            : Effect.void,
        );
        yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
        commandsStarted = true;
        for (const process of ptyAdapter.processes) process.emitData("command started\n");
        // Await the drained output, including its activity counter update,
        // before closeIdle captures candidates. Its counter guard alone can
        // no longer reject the old table at this point.
        yield* Deferred.await(outputsProcessed);
        const closing = yield* manager
          .closeIdle({ threadId: "thread-1" })
          .pipe(Effect.forkScoped({ startImmediately: true }));
        yield* TestClock.adjust("100 millis");
        const finishedBeforeStaleRelease = closing.pollUnsafe() !== undefined;
        const callsAfterOutput = snapshotCalls;
        yield* Deferred.succeed(releaseStaleSnapshot, undefined);
        yield* Fiber.join(closing);
        const killSignals = ptyAdapter.processes.map((process) => [...process.killSignals]);
        const remainingPids = (yield* readIdleInspectionMetadata(manager))
          .map(({ pid }) => pid)
          .sort();
        const remaining = terminals.filter((_, index) => !ptyAdapter.processes[index]!.killed);
        if (remaining.length > 0) yield* exitSnapshotTestProcesses(manager, ptyAdapter, remaining);
        expect(finishedBeforeStaleRelease).toBe(true);
        expect(callsAfterOutput).toBe(callsBeforeOutput + 1);
        expect(killSignals).toEqual([[], []]);
        expect(remainingPids).toEqual([9000, 9001]);
        expect(ptyAdapter.spawnInputs).toHaveLength(2);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(
    (["native", "fallback"] as const).flatMap((source) =>
      (["output", "write", "spawn"] as const).map((boundary) => ({ source, boundary })),
    ),
  )(
    "preserves fresh exec ownership and activity after $boundary invalidates an older $source poll",
    ({ source, boundary }) =>
      Effect.gen(function* () {
        const staleSnapshotStarted = yield* Deferred.make<void>();
        const releaseStaleSnapshot = yield* Deferred.make<void>();
        const outputProcessed = yield* Deferred.make<void>();
        const ptyAdapter = new FakePtyAdapter();
        let holdNextSnapshot = false;
        let commandStarted = false;
        let ownedProcessIds: ReadonlyArray<number> = [];
        const ownershipUpdates: Array<ReadonlyArray<number>> = [];
        const processTable = Effect.gen(function* () {
          // Freeze the idle shell table before the same PID execs its command.
          const entries = ptyAdapter.processes.map((process) => ({
            pid: process.pid,
            ppid: 1,
            name: process.pid === 9000 && commandStarted ? "node" : "zsh",
          }));
          if (holdNextSnapshot) {
            holdNextSnapshot = false;
            yield* Deferred.succeed(staleSnapshotStarted, undefined);
            yield* Deferred.await(releaseStaleSnapshot);
          }
          return entries;
        });
        const terminal = openInput();
        const { manager } = yield* createSnapshotBoundaryManager(source, ptyAdapter, processTable, {
          registerTerminalProcesses: ({ threadId, terminalId, processIds }) =>
            Effect.sync(() => {
              if (threadId !== terminal.threadId || terminalId !== terminal.terminalId) return;
              ownedProcessIds = [...processIds];
              ownershipUpdates.push(ownedProcessIds);
            }),
        });
        yield* TestClock.adjust(0);
        yield* manager.open(terminal);
        const process = ptyAdapter.processes[0]!;
        // Capture the startup shell identity before the held poll, so later
        // input does not need to wait for that snapshot before forwarding.
        yield* manager.write({ ...terminal, data: "prepare\r" });
        holdNextSnapshot = true;
        const oldPoll = yield* manager.refreshMetadata.pipe(Effect.forkScoped);
        yield* Deferred.await(staleSnapshotStarted);

        const terminals = [terminal];
        commandStarted = true;
        if (boundary === "output") {
          const unsubscribe = yield* manager.subscribe((event) =>
            event.type === "output"
              ? Deferred.succeed(outputProcessed, undefined).pipe(Effect.asVoid)
              : Effect.void,
          );
          yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
          process.emitData("command started\n");
          yield* Deferred.await(outputProcessed);
        } else if (boundary === "write") {
          yield* manager.write({ ...terminal, data: "exec node\r" });
        } else {
          const spawned = openInput({ threadId: "spawn-boundary" });
          yield* manager.open(spawned);
          terminals.push(spawned);
        }

        // Explicit refresh uses a fresh table with the background worker's
        // ownership and activity logic. Apply it before the held old result.
        const freshMetadata = yield* manager.refreshMetadata;
        const freshOwnedProcessIds = [...ownedProcessIds];
        const updatesBeforeOldCompletion = ownershipUpdates.length;
        yield* Deferred.succeed(releaseStaleSnapshot, undefined);
        yield* Fiber.join(oldPoll);
        const metadataAfterOldCompletion = yield* readIdleInspectionMetadata(manager);
        const ownershipAfterOldCompletion = [...ownedProcessIds];
        const updatesAfterOldCompletion = ownershipUpdates.slice(updatesBeforeOldCompletion);
        yield* exitSnapshotTestProcesses(manager, ptyAdapter, terminals);
        expect(freshOwnedProcessIds).toEqual([process.pid]);
        expect(freshMetadata).toContainEqual(
          expect.objectContaining({
            pid: process.pid,
            status: "running",
            hasRunningSubprocess: true,
            label: "node",
          }),
        );
        expect({
          processIds: ownershipAfterOldCompletion,
          metadata: metadataAfterOldCompletion,
        }).toEqual({ processIds: [process.pid], metadata: freshMetadata });
        expect(
          updatesAfterOldCompletion.every((processIds) => processIds.includes(process.pid)),
        ).toBe(true);
        expect(process.killSignals).toEqual([]);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(
    (["native", "fallback"] as const).flatMap((source) =>
      (["exec", "descendant"] as const).map((command) => ({ source, command })),
    ),
  )(
    "records $command ownership despite output during every $source refresh",
    ({ source, command }) =>
      Effect.gen(function* () {
        const ptyAdapter = new FakePtyAdapter();
        let commandStarted = false;
        let heldScan:
          | { started: Deferred.Deferred<void>; release: Deferred.Deferred<void> }
          | undefined;
        let outputProcessed: Deferred.Deferred<void> | undefined;
        let ownedProcessIds: ReadonlyArray<number> = [];
        const processTable = Effect.gen(function* () {
          const entries = [
            { pid: 9000, ppid: 1, name: commandStarted && command === "exec" ? "node" : "zsh" },
            ...(commandStarted && command === "descendant"
              ? [{ pid: 100, ppid: 9000, name: "node" }]
              : []),
          ];
          const scan = heldScan;
          if (scan !== undefined) {
            heldScan = undefined;
            yield* Deferred.succeed(scan.started, undefined);
            yield* Deferred.await(scan.release);
          }
          return entries;
        });
        const terminal = openInput();
        const { manager } = yield* createSnapshotBoundaryManager(source, ptyAdapter, processTable, {
          registerTerminalProcesses: ({ processIds }) =>
            Effect.sync(() => {
              ownedProcessIds = [...processIds];
            }),
        });
        yield* TestClock.adjust(0);
        yield* manager.open(terminal);
        yield* manager.write({ ...terminal, data: "prepare\r" });
        const unsubscribe = yield* manager.subscribe((event) =>
          event.type === "output" && outputProcessed !== undefined
            ? Deferred.succeed(outputProcessed, undefined).pipe(Effect.asVoid)
            : Effect.void,
        );
        yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
        commandStarted = true;
        const observations = [];
        // Every scan is invalidated before completion. No quiet scan repairs
        // ownership or activity between these observations.
        for (let index = 0; index < 3; index += 1) {
          const started = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          outputProcessed = yield* Deferred.make<void>();
          heldScan = { started, release };
          const poll = yield* manager.refreshMetadata.pipe(Effect.forkScoped);
          yield* Deferred.await(started);
          ptyAdapter.processes[0]!.emitData(`output ${index}\n`);
          yield* Deferred.await(outputProcessed);
          yield* Deferred.succeed(release, undefined);
          const metadata = yield* Fiber.join(poll);
          observations.push({ processIds: [...ownedProcessIds], metadata });
        }
        yield* exitSnapshotTestProcesses(manager, ptyAdapter, [terminal]);
        for (const observation of observations) {
          expect(observation.processIds).toEqual(command === "exec" ? [9000] : [9000, 100]);
          expect(observation.metadata).toContainEqual(
            expect.objectContaining({ pid: 9000, hasRunningSubprocess: true, label: "node" }),
          );
        }
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(["native", "fallback"] as const)(
    "prunes exited children while preserving activity through output-invalidated %s scans",
    (source) =>
      Effect.gen(function* () {
        const ptyAdapter = new FakePtyAdapter();
        let entries = [{ pid: 9000, ppid: 1, name: "zsh" }];
        let heldScan:
          | { started: Deferred.Deferred<void>; release: Deferred.Deferred<void> }
          | undefined;
        let outputProcessed: Deferred.Deferred<void> | undefined;
        let ownedProcessIds: ReadonlyArray<number> = [];
        const processTable = Effect.gen(function* () {
          const sampled = entries;
          const scan = heldScan;
          if (scan !== undefined) {
            heldScan = undefined;
            yield* Deferred.succeed(scan.started, undefined);
            yield* Deferred.await(scan.release);
          }
          return sampled;
        });
        const terminal = openInput();
        const { manager } = yield* createSnapshotBoundaryManager(source, ptyAdapter, processTable, {
          registerTerminalProcesses: ({ processIds }) =>
            Effect.sync(() => {
              ownedProcessIds = [...processIds];
            }),
        });
        yield* TestClock.adjust(0);
        yield* manager.open(terminal);
        yield* manager.write({ ...terminal, data: "prepare\r" });
        entries = [
          { pid: 9000, ppid: 1, name: "zsh" },
          { pid: 100, ppid: 9000, name: "node" },
          { pid: 101, ppid: 100, name: "worker" },
        ];
        yield* manager.refreshMetadata;
        const unsubscribe = yield* manager.subscribe((event) =>
          event.type === "output" && outputProcessed !== undefined
            ? Deferred.succeed(outputProcessed, undefined).pipe(Effect.asVoid)
            : Effect.void,
        );
        yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
        const observations = [];
        for (const sampled of [
          [
            { pid: 9000, ppid: 1, name: "zsh" },
            { pid: 100, ppid: 9000, name: "sleep" },
          ],
          [
            { pid: 9000, ppid: 1, name: "zsh" },
            { pid: 101, ppid: 1, name: "unrelated-server" },
            { pid: 102, ppid: 9000, name: "worker" },
          ],
          [{ pid: 9000, ppid: 1, name: "zsh" }],
        ]) {
          entries = sampled;
          const started = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          outputProcessed = yield* Deferred.make<void>();
          heldScan = { started, release };
          const poll = yield* manager.refreshMetadata.pipe(Effect.forkScoped);
          yield* Deferred.await(started);
          ptyAdapter.processes[0]!.emitData("still producing output\n");
          yield* Deferred.await(outputProcessed);
          yield* Deferred.succeed(release, undefined);
          const metadata = yield* Fiber.join(poll);
          observations.push({ processIds: [...ownedProcessIds], metadata });
        }
        // Output keeps the activity indicator stable, but never retains a PID
        // absent from the current command tree, including a reused child PID.
        const quietMetadata = yield* manager.refreshMetadata;
        const quietOwnership = [...ownedProcessIds];
        yield* exitSnapshotTestProcesses(manager, ptyAdapter, [terminal]);
        expect(observations.map((observation) => observation.processIds)).toEqual([
          [9000, 100],
          [9000, 102],
          [],
        ]);
        for (const observation of observations) {
          expect(observation.metadata).toContainEqual(
            expect.objectContaining({ pid: 9000, hasRunningSubprocess: true, label: "node" }),
          );
        }
        expect(quietOwnership).toEqual([]);
        expect(quietMetadata).toContainEqual(
          expect.objectContaining({ pid: 9000, hasRunningSubprocess: false, label: "Terminal 1" }),
        );
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(
    (["native", "fallback"] as const).flatMap((source) =>
      (["output", "write"] as const).map((boundary) => ({ source, boundary })),
    ),
  )(
    "reconciles ownership when $boundary invalidates a $source scan during registration",
    ({ source, boundary }) =>
      Effect.gen(function* () {
        const registrationStarted = yield* Deferred.make<void>();
        const releaseRegistration = yield* Deferred.make<void>();
        const outputProcessed = yield* Deferred.make<void>();
        const ptyAdapter = new FakePtyAdapter();
        let commandStarted = false;
        let holdNextRegistration = false;
        let ownedProcessIds: ReadonlyArray<number> = [];
        const processTable = Effect.sync(() => [
          { pid: 9000, ppid: 1, name: commandStarted ? "node" : "zsh" },
        ]);
        const terminal = openInput();
        const { manager } = yield* createSnapshotBoundaryManager(source, ptyAdapter, processTable, {
          registerTerminalProcesses: ({ processIds }) =>
            Effect.gen(function* () {
              if (holdNextRegistration) {
                holdNextRegistration = false;
                yield* Deferred.succeed(registrationStarted, undefined);
                yield* Deferred.await(releaseRegistration);
              }
              ownedProcessIds = [...processIds];
            }),
        });
        yield* TestClock.adjust(0);
        yield* manager.open(terminal);
        yield* manager.write({ ...terminal, data: "prepare\r" });
        commandStarted = true;
        yield* manager.refreshMetadata;
        commandStarted = false;
        holdNextRegistration = true;
        const poll = yield* manager.refreshMetadata.pipe(Effect.forkScoped);
        yield* Deferred.await(registrationStarted);
        if (boundary === "output") {
          const unsubscribe = yield* manager.subscribe((event) =>
            event.type === "output"
              ? Deferred.succeed(outputProcessed, undefined).pipe(Effect.asVoid)
              : Effect.void,
          );
          yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
          ptyAdapter.processes[0]!.emitData("still running\n");
          yield* Deferred.await(outputProcessed);
        } else {
          yield* manager.write({ ...terminal, data: "next command\r" });
        }
        yield* Deferred.succeed(releaseRegistration, undefined);
        const metadata = yield* Fiber.join(poll);
        const ownership = [...ownedProcessIds];
        yield* exitSnapshotTestProcesses(manager, ptyAdapter, [terminal]);
        expect(ownership).toEqual(boundary === "write" ? [9000] : []);
        expect(metadata).toContainEqual(
          expect.objectContaining({ pid: 9000, hasRunningSubprocess: true, label: "node" }),
        );
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(["native", "fallback"] as const)(
    "keeps a quiet terminal's exec ownership and activity when another terminal invalidates a held %s poll",
    (source) =>
      Effect.gen(function* () {
        const snapshotStarted = yield* Deferred.make<void>();
        const releaseSnapshot = yield* Deferred.make<void>();
        const outputProcessed = yield* Deferred.make<void>();
        const ptyAdapter = new FakePtyAdapter();
        let holdNextSnapshot = false;
        let commandStarted = false;
        let quietOwnedProcessIds: ReadonlyArray<number> = [];
        const quiet = openInput({ terminalId: "quiet" });
        const noisy = openInput({ terminalId: "noisy" });
        const processTable = Effect.gen(function* () {
          const entries = ptyAdapter.processes.map((process) => ({
            pid: process.pid,
            ppid: 1,
            name: process.pid === 9000 && commandStarted ? "node" : "zsh",
          }));
          if (holdNextSnapshot) {
            holdNextSnapshot = false;
            yield* Deferred.succeed(snapshotStarted, undefined);
            yield* Deferred.await(releaseSnapshot);
          }
          return entries;
        });
        const { manager } = yield* createSnapshotBoundaryManager(source, ptyAdapter, processTable, {
          registerTerminalProcesses: ({ terminalId, processIds }) =>
            Effect.sync(() => {
              if (terminalId === quiet.terminalId) quietOwnedProcessIds = [...processIds];
            }),
        });
        yield* TestClock.adjust(0);
        yield* manager.open(quiet);
        yield* manager.open(noisy);
        yield* manager.write({ ...quiet, data: "exec node\r" });
        commandStarted = true;
        holdNextSnapshot = true;
        const oldPoll = yield* manager.refreshMetadata.pipe(Effect.forkScoped);
        yield* Deferred.await(snapshotStarted);
        const unsubscribe = yield* manager.subscribe((event) =>
          event.type === "output" && event.terminalId === noisy.terminalId
            ? Deferred.succeed(outputProcessed, undefined).pipe(Effect.asVoid)
            : Effect.void,
        );
        yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
        ptyAdapter.processes[1]!.emitData("background output\n");
        yield* Deferred.await(outputProcessed);
        // No replacement scan runs: the held table still contains a valid
        // observation of the quiet terminal's same-PID exec.
        yield* Deferred.succeed(releaseSnapshot, undefined);
        yield* Fiber.join(oldPoll);
        const metadata = yield* readIdleInspectionMetadata(manager);
        const processIds = [...quietOwnedProcessIds];
        yield* exitSnapshotTestProcesses(manager, ptyAdapter, [quiet, noisy]);
        expect(processIds).toEqual([ptyAdapter.processes[0]!.pid]);
        expect(metadata).toContainEqual(
          expect.objectContaining({
            terminalId: quiet.terminalId,
            pid: ptyAdapter.processes[0]!.pid,
            status: "running",
            hasRunningSubprocess: true,
            label: "node",
          }),
        );
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(
    (["native", "fallback"] as const).flatMap((source) =>
      (["quiet exec", "idle shell"] as const).map((state) => ({ source, state })),
    ),
  )(
    "takes independent fresh $source cleanup snapshots after an older idle poll before $state",
    ({ source, state }) =>
      Effect.gen(function* () {
        const oldPollStarted = yield* Deferred.make<void>();
        const releaseOldPoll = yield* Deferred.make<void>();
        const freshScanStarted = yield* Deferred.make<void>();
        const releaseFreshScans = yield* Deferred.make<void>();
        const ptyAdapter = new FakePtyAdapter();
        let nextScan: "startup" | "old poll" | "cleanup" = "startup";
        let commandStarted = false;
        let snapshotCalls = 0;
        const freshNames: string[] = [];
        const processTable = Effect.gen(function* () {
          snapshotCalls += 1;
          // Freeze this scan's table before the quiet command begins.
          const name = commandStarted ? "sleep" : "zsh";
          const entries = [{ pid: 9000, ppid: 1, name }];
          if (nextScan === "old poll") {
            nextScan = "cleanup";
            yield* Deferred.succeed(oldPollStarted, undefined);
            yield* Deferred.await(releaseOldPoll);
          } else if (nextScan === "cleanup") {
            freshNames.push(name);
            yield* Deferred.succeed(freshScanStarted, undefined);
            yield* Deferred.await(releaseFreshScans);
          }
          return entries;
        });
        const { manager } = yield* createSnapshotBoundaryManager(source, ptyAdapter, processTable);
        yield* TestClock.adjust(0);
        const terminal = openInput();
        yield* manager.open(terminal);
        const process = ptyAdapter.processes[0]!;
        process.exitOnKill = "SIGTERM";
        yield* manager.write({ ...terminal, data: "exec sleep 60\r" });
        nextScan = "old poll";
        yield* TestClock.adjust("60 seconds");
        yield* Deferred.await(oldPollStarted);
        const callsBeforeCleanup = snapshotCalls;
        // No further input or PTY output invalidates the idle table. Cleanup
        // must inspect after its own candidates were collected nevertheless.
        commandStarted = state === "quiet exec";
        const callers = yield* Effect.forEach([1, 2, 3], () =>
          manager.closeIdle(terminal).pipe(Effect.forkScoped({ startImmediately: true })),
        );
        yield* TestClock.adjust(0);
        const freshStarted = yield* Deferred.isDone(freshScanStarted);
        const freshCalls = snapshotCalls - callsBeforeCleanup;
        const callersPending = callers.every((caller) => caller.pollUnsafe() === undefined);
        // Open both gates even if the published implementation reused the
        // older poll, so the negative run ends with observable assertions.
        yield* Deferred.succeed(releaseFreshScans, undefined);
        yield* Deferred.succeed(releaseOldPoll, undefined);
        yield* Effect.forEach(callers, Fiber.join);
        yield* TestClock.adjust("1 millis");
        const metadata = yield* readIdleInspectionMetadata(manager);
        const killSignals = [...process.killSignals];
        if (!process.killed) yield* exitSnapshotTestProcesses(manager, ptyAdapter, [terminal]);
        expect(process.writes).toEqual(["exec sleep 60\r"]);
        if (commandStarted) {
          expect(killSignals).toEqual([]);
          expect(metadata).toEqual([
            expect.objectContaining({ pid: process.pid, status: "running" }),
          ]);
        } else {
          expect(killSignals).toContain("SIGTERM");
          expect(metadata).toEqual([]);
        }
        expect(freshStarted).toBe(true);
        expect(freshCalls).toBe(3);
        expect(freshNames).toEqual(
          Array.from({ length: 3 }, () => (commandStarted ? "sleep" : "zsh")),
        );
        expect(callersPending).toBe(true);
        expect(ptyAdapter.spawnInputs).toHaveLength(1);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(["native", "fallback"] as const)(
    "gives overlapping cleanup callers independent fresh %s snapshots after drained output invalidates a held poll",
    (source) =>
      Effect.gen(function* () {
        const staleSnapshotStarted = yield* Deferred.make<void>();
        const releaseStaleSnapshot = yield* Deferred.make<void>();
        const freshSnapshotStarted = yield* Deferred.make<void>();
        const releaseFreshSnapshot = yield* Deferred.make<void>();
        const outputProcessed = yield* Deferred.make<void>();
        const ptyAdapter = new FakePtyAdapter();
        let holdNextStaleSnapshot = false;
        let holdNextFreshSnapshot = false;
        let commandStarted = false;
        let snapshotCalls = 0;
        const processTable = Effect.gen(function* () {
          snapshotCalls += 1;
          const entries = [{ pid: 9000, ppid: 1, name: commandStarted ? "node" : "zsh" }];
          if (holdNextStaleSnapshot) {
            holdNextStaleSnapshot = false;
            yield* Deferred.succeed(staleSnapshotStarted, undefined);
            yield* Deferred.await(releaseStaleSnapshot);
          } else if (holdNextFreshSnapshot) {
            yield* Deferred.succeed(freshSnapshotStarted, undefined);
            yield* Deferred.await(releaseFreshSnapshot);
          }
          return entries;
        });
        const { manager } = yield* createSnapshotBoundaryManager(source, ptyAdapter, processTable);
        yield* TestClock.adjust(0);
        const terminal = openInput();
        yield* manager.open(terminal);
        const process = ptyAdapter.processes[0]!;
        process.exitOnKill = "SIGTERM";
        yield* manager.write({ ...terminal, data: "exec node\r" });
        holdNextStaleSnapshot = true;
        yield* TestClock.adjust("60 seconds");
        yield* Deferred.await(staleSnapshotStarted);
        const callsBeforeOutput = snapshotCalls;
        const unsubscribe = yield* manager.subscribe((event) =>
          event.type === "output"
            ? Deferred.succeed(outputProcessed, undefined).pipe(Effect.asVoid)
            : Effect.void,
        );
        yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
        commandStarted = true;
        process.emitData("command started\n");
        yield* Deferred.await(outputProcessed);
        holdNextFreshSnapshot = true;
        const callers = yield* Effect.forEach([1, 2, 3], () =>
          manager.closeIdle(terminal).pipe(Effect.forkScoped({ startImmediately: true })),
        );
        yield* TestClock.adjust("100 millis");
        const freshStarted = yield* Deferred.isDone(freshSnapshotStarted);
        const callsWhileBothSnapshotsPending = snapshotCalls;
        const callersStillPending = callers.every((caller) => caller.pollUnsafe() === undefined);
        // Release both sources even when old code never starts a fresh scan,
        // so negative controls reach assertions instead of hanging on a gate.
        yield* Deferred.succeed(releaseFreshSnapshot, undefined);
        yield* Deferred.succeed(releaseStaleSnapshot, undefined);
        yield* Effect.forEach(callers, Fiber.join);
        const killSignals = [...process.killSignals];
        if (!process.killed) yield* exitSnapshotTestProcesses(manager, ptyAdapter, [terminal]);
        expect(freshStarted).toBe(true);
        expect(callsWhileBothSnapshotsPending).toBe(callsBeforeOutput + 3);
        expect(snapshotCalls).toBe(callsBeforeOutput + 3);
        expect(callersStillPending).toBe(true);
        expect(killSignals).toEqual([]);
        expect(ptyAdapter.spawnInputs).toHaveLength(1);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(["native", "fallback"] as const)(
    "revalidates a queued %s shell snapshot when the first writer acquires its thread lock",
    (source) =>
      Effect.gen(function* () {
        const holderEntered = yield* Deferred.make<void>();
        const releaseHolder = yield* Deferred.make<void>();
        const prefetchStarted = yield* Deferred.make<void>();
        const execPollCompleted = yield* Deferred.make<void>();
        const releaseExecWitness = yield* Deferred.make<void>();
        let execPollCalls = 0;
        let witnessExecPoll = false;
        let ownedProcessIds: ReadonlyArray<number> = [];
        const ptyAdapter = new FakePtyAdapter();
        let rootName = "bash";
        let snapshotCalls = 0;
        const sampledNames: string[] = [];
        const processTable = Effect.gen(function* () {
          if (witnessExecPoll && ++execPollCalls === 2) {
            yield* Deferred.succeed(execPollCompleted, undefined);
            yield* Deferred.await(releaseExecWitness);
          }
          snapshotCalls += 1;
          sampledNames.push(rootName);
          if (snapshotCalls === 1) yield* Deferred.succeed(prefetchStarted, undefined);
          return ptyAdapter.processes.map(({ pid }) => ({ pid, ppid: 1, name: rootName }));
        });
        const { manager } = yield* createSnapshotBoundaryManager(source, ptyAdapter, processTable, {
          shellResolver: () => "/opt/tools/bash",
          registerTerminalProcesses: ({ threadId, terminalId, processIds }) =>
            Effect.sync(() => {
              if (threadId === "thread-1" && terminalId === DEFAULT_TERMINAL_ID)
                ownedProcessIds = [...processIds];
            }),
        });
        yield* TestClock.adjust(0);
        const terminal = openInput();
        yield* manager.open(terminal);
        const process = ptyAdapter.processes[0]!;
        process.exitOnKill = "SIGTERM";
        const holderTerminal = openInput({ terminalId: "holder" });
        const unsubscribe = yield* manager.subscribe((event) =>
          event.type === "started" && event.snapshot.terminalId === "holder"
            ? Deferred.succeed(holderEntered, undefined).pipe(
                Effect.andThen(Deferred.await(releaseHolder)),
              )
            : Effect.void,
        );
        yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
        const opening = yield* manager.open(holderTerminal).pipe(Effect.forkScoped);
        yield* Deferred.await(holderEntered);
        const writing = yield* manager
          .write({ ...terminal, data: "noop\r" })
          .pipe(Effect.forkScoped({ startImmediately: true }));
        yield* Deferred.await(prefetchStarted);
        yield* TestClock.adjust(0);
        const writesWhileQueued = [...process.writes];
        const samplesBeforeRelease = [...sampledNames];
        rootName = "zsh";
        yield* Deferred.succeed(releaseHolder, undefined);
        yield* Fiber.join(opening);
        yield* TestClock.adjust("100 millis");
        yield* Fiber.join(writing);
        const samplesAtForwarding = [...sampledNames];
        // Once input has been forwarded, an exec is activity rather than a
        // replacement baseline. Returning to the settled shell is idle.
        rootName = "node";
        witnessExecPoll = true;
        yield* TestClock.adjust("3 minutes");
        yield* Deferred.await(execPollCompleted);
        yield* Deferred.succeed(releaseExecWitness, undefined);
        yield* manager.closeIdle(terminal);
        const metadataDuringExec = yield* readIdleInspectionMetadata(manager);
        const signalsDuringExec = [...process.killSignals];
        const ownershipDuringExec = [...ownedProcessIds];
        rootName = "zsh";
        yield* manager.closeIdle(terminal);
        yield* TestClock.adjust("1 millis");
        const remainingMetadata = yield* readIdleInspectionMetadata(manager);
        const signalsAfterIdle = [...process.killSignals];
        yield* exitSnapshotTestProcesses(manager, ptyAdapter, [
          holderTerminal,
          ...(!process.killed ? [terminal] : []),
        ]);
        expect(signalsAfterIdle).toContain("SIGTERM");
        expect(samplesBeforeRelease).toEqual(["bash"]);
        expect(writesWhileQueued).toEqual([]);
        expect(process.writes).toEqual(["noop\r"]);
        expect(samplesAtForwarding.slice(-2)).toEqual(["zsh", "zsh"]);
        expect(signalsDuringExec).toEqual([]);
        expect(ownershipDuringExec).toEqual([process.pid]);
        expect(metadataDuringExec).toContainEqual(
          expect.objectContaining({ pid: process.pid, hasRunningSubprocess: true, label: "node" }),
        );
        expect(remainingMetadata.some(({ pid }) => pid === process.pid)).toBe(false);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(["native", "fallback"] as const)(
    "keeps overlapping %s shell scans shared while an unrelated terminal drains output",
    (source) =>
      Effect.gen(function* () {
        const initialStarted = yield* Deferred.make<void>();
        const releaseInitial = yield* Deferred.make<void>();
        const confirmationStarted = yield* Deferred.make<void>();
        const releaseConfirmation = yield* Deferred.make<void>();
        const initialOutputProcessed = yield* Deferred.make<void>();
        const confirmationOutputProcessed = yield* Deferred.make<void>();
        const outputPollCompleted = yield* Deferred.make<void>();
        const releaseOutputWitness = yield* Deferred.make<void>();
        let outputPollCalls = 0;
        let witnessOutputPoll = false;
        let noisyOwnership: ReadonlyArray<number> = [];
        const ptyAdapter = new FakePtyAdapter();
        let snapshotCalls = 0;
        let releasedConfirmation = false;
        const processTable = Effect.gen(function* () {
          if (witnessOutputPoll && ++outputPollCalls === 2) {
            yield* Deferred.succeed(outputPollCompleted, undefined);
            yield* Deferred.await(releaseOutputWitness);
          }
          snapshotCalls += 1;
          const entries = [
            ...ptyAdapter.processes.map(({ pid }) => ({ pid, ppid: 1, name: "zsh" })),
            { pid: 100, ppid: ptyAdapter.processes[3]!.pid, name: "node" },
          ];
          if (snapshotCalls === 1) {
            yield* Deferred.succeed(initialStarted, undefined);
            yield* Deferred.await(releaseInitial);
          } else if (!releasedConfirmation) {
            yield* Deferred.succeed(confirmationStarted, undefined);
            yield* Deferred.await(releaseConfirmation);
          }
          return entries;
        });
        const { manager } = yield* createSnapshotBoundaryManager(source, ptyAdapter, processTable, {
          registerTerminalProcesses: ({ threadId, processIds }) =>
            Effect.sync(() => {
              if (threadId === "thread-output") noisyOwnership = [...processIds];
            }),
        });
        yield* TestClock.adjust(0);
        const terminals = [1, 2, 3].map((index) => openInput({ threadId: `thread-${index}` }));
        const noisyTerminal = openInput({ threadId: "thread-output" });
        yield* Effect.forEach([...terminals, noisyTerminal], (terminal) => manager.open(terminal));
        const noisyProcess = ptyAdapter.processes[3]!;
        const unsubscribe = yield* manager.subscribe((event) => {
          if (event.type !== "output" || event.threadId !== noisyTerminal.threadId)
            return Effect.void;
          return Deferred.succeed(
            event.data === "initial output\n"
              ? initialOutputProcessed
              : confirmationOutputProcessed,
            undefined,
          ).pipe(Effect.asVoid);
        });
        yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
        const write = (terminal: TerminalOpenInput) =>
          manager
            .write({ ...terminal, data: "noop\r" })
            .pipe(Effect.forkScoped({ startImmediately: true }));
        const first = yield* write(terminals[0]!);
        yield* Deferred.await(initialStarted);
        noisyProcess.emitData("initial output\n");
        yield* Deferred.await(initialOutputProcessed);
        const second = yield* write(terminals[1]!);
        yield* TestClock.adjust(0);
        const callsDuringInitial = snapshotCalls;
        const writesDuringInitial = ptyAdapter.processes.map(({ writes }) => [...writes]);
        yield* Deferred.succeed(releaseInitial, undefined);
        yield* Deferred.await(confirmationStarted);
        noisyProcess.emitData("confirmation output\n");
        yield* Deferred.await(confirmationOutputProcessed);
        const third = yield* write(terminals[2]!);
        yield* TestClock.adjust("10 millis");
        const callsDuringConfirmation = snapshotCalls;
        const writesDuringConfirmation = ptyAdapter.processes.map(({ writes }) => [...writes]);
        releasedConfirmation = true;
        yield* Deferred.succeed(releaseConfirmation, undefined);
        yield* TestClock.adjust("100 millis");
        yield* Effect.forEach([first, second, third], Fiber.join);
        const writesAfterConfirmation = ptyAdapter.processes.map(({ writes }) => [...writes]);
        // The output-producing command still owns its active descendant,
        // while its output does not evict scans other terminals can share.
        witnessOutputPoll = true;
        yield* TestClock.adjust("3 minutes");
        yield* Deferred.await(outputPollCompleted);
        yield* Deferred.succeed(releaseOutputWitness, undefined);
        yield* manager.closeIdle(noisyTerminal);
        const noisySignals = [...noisyProcess.killSignals];
        const outputMetadata = yield* readIdleInspectionMetadata(manager);
        const outputOwnership = [...noisyOwnership];
        yield* exitSnapshotTestProcesses(manager, ptyAdapter, [...terminals, noisyTerminal]);
        expect(callsDuringInitial).toBe(1);
        expect(writesDuringInitial).toEqual([[], [], [], []]);
        expect(callsDuringConfirmation).toBe(2);
        expect(writesDuringConfirmation).toEqual([[], [], [], []]);
        expect(writesAfterConfirmation).toEqual([["noop\r"], ["noop\r"], ["noop\r"], []]);
        expect(outputMetadata).toContainEqual(
          expect.objectContaining({ pid: noisyProcess.pid, hasRunningSubprocess: true }),
        );
        expect(noisySignals).toEqual([]);
        expect(outputOwnership).toEqual([noisyProcess.pid, 100]);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(
    (["native", "fallback"] as const).flatMap((source) =>
      ([false, true] as const).map((confirmed) => ({ source, confirmed })),
    ),
  )(
    "requires consecutive pre-input $source shell observations before failed capture fallback when confirmed=$confirmed",
    ({ source, confirmed }) =>
      Effect.gen(function* () {
        const captureStarted = yield* Deferred.make<void>();
        const releaseCapture = yield* Deferred.make<void>();
        const recoveredPollCompleted = yield* Deferred.make<void>();
        const releaseRecoveredWitness = yield* Deferred.make<void>();
        const ptyAdapter = new FakePtyAdapter();
        let phase: "pre-input" | "capture" | "recovered" = "pre-input";
        let preInputCalls = 0;
        let recoveredCalls = 0;
        let rootName = "bash";
        let ownedProcessIds: ReadonlyArray<number> = [];
        const processTable = Effect.gen(function* () {
          const name = rootName;
          if (phase === "pre-input" && ++preInputCalls > (confirmed ? 2 : 1)) phase = "capture";
          if (phase === "capture") {
            yield* Deferred.succeed(captureStarted, undefined);
            yield* Deferred.await(releaseCapture);
          } else if (phase === "recovered" && ++recoveredCalls === 2) {
            yield* Deferred.succeed(recoveredPollCompleted, undefined);
            yield* Deferred.await(releaseRecoveredWitness);
          }
          return [{ pid: 9000, ppid: 1, name }];
        });
        const { manager } = yield* createSnapshotBoundaryManager(source, ptyAdapter, processTable, {
          registerTerminalProcesses: ({ processIds }) =>
            Effect.sync(() => {
              ownedProcessIds = [...processIds];
            }),
        });
        yield* TestClock.adjust(0);
        const terminal = openInput();
        yield* manager.open(terminal);
        const process = ptyAdapter.processes[0]!;
        process.exitOnKill = "SIGTERM";
        // Two idle observations switch the background monitor to its 30-tick quiet cadence.
        yield* TestClock.adjust(confirmed ? "32 minutes" : "2 minutes");
        // This next held poll proves the preceding one or two observations
        // were applied before any first-input capture starts.
        yield* Deferred.await(captureStarted);
        const writing = yield* manager
          .write({ ...terminal, data: "noop\r" })
          .pipe(Effect.forkScoped({ startImmediately: true }));
        yield* TestClock.adjust("100 millis");
        yield* Fiber.join(writing);
        rootName = confirmed ? "node" : "bash";
        phase = "recovered";
        yield* Deferred.succeed(releaseCapture, undefined);
        yield* TestClock.adjust("3 minutes");
        yield* Deferred.await(recoveredPollCompleted);
        const metadataAfterExec = yield* readIdleInspectionMetadata(manager);
        const ownershipAfterExec = [...ownedProcessIds];
        yield* Deferred.succeed(releaseRecoveredWitness, undefined);
        yield* manager.closeIdle(terminal);
        const signalsAfterExec = [...process.killSignals];
        rootName = "bash";
        yield* manager.closeIdle(terminal);
        yield* TestClock.adjust("1 millis");
        const finalMetadata = yield* readIdleInspectionMetadata(manager);
        const finalSignals = [...process.killSignals];
        if (!process.killed) yield* exitSnapshotTestProcesses(manager, ptyAdapter, [terminal]);
        expect(process.writes).toEqual(["noop\r"]);
        expect(ownershipAfterExec).toEqual([process.pid]);
        expect(metadataAfterExec).toEqual([
          expect.objectContaining({
            pid: process.pid,
            hasRunningSubprocess: true,
            label: confirmed ? "node" : "bash",
          }),
        ]);
        expect(signalsAfterExec).toEqual([]);
        if (confirmed) {
          expect(finalSignals).toContain("SIGTERM");
          expect(finalMetadata).toEqual([]);
        } else {
          expect(finalSignals).toEqual([]);
          expect(finalMetadata).toEqual(metadataAfterExec);
        }
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(["native", "fallback"] as const)(
    "restarts %s shell confirmation when this terminal outputs between accepted samples",
    (source) =>
      Effect.gen(function* () {
        const secondSampleStarted = yield* Deferred.make<void>();
        const releaseSecondSample = yield* Deferred.make<void>();
        const outputProcessed = yield* Deferred.make<void>();
        const execPollCompleted = yield* Deferred.make<void>();
        const releaseExecWitness = yield* Deferred.make<void>();
        const ptyAdapter = new FakePtyAdapter();
        let phase: "capture" | "exec" | "idle" = "capture";
        let captureCalls = 0;
        let execCalls = 0;
        let ownedProcessIds: ReadonlyArray<number> = [];
        const captureNames: string[] = [];
        const processTable = Effect.gen(function* () {
          let name: string;
          if (phase === "capture") {
            captureCalls += 1;
            // Prefetch is first. The next bash sample is accepted by capture,
            // and output makes its held confirmation and prior pair stale.
            name = captureCalls <= 4 ? "bash" : "zsh";
            captureNames.push(name);
            if (captureCalls === 3) {
              yield* Deferred.succeed(secondSampleStarted, undefined);
              yield* Deferred.await(releaseSecondSample);
            }
          } else {
            name = phase === "exec" ? "node" : "zsh";
            if (phase === "exec" && ++execCalls === 2) {
              yield* Deferred.succeed(execPollCompleted, undefined);
              yield* Deferred.await(releaseExecWitness);
            }
          }
          return [{ pid: 9000, ppid: 1, name }];
        });
        const { manager } = yield* createSnapshotBoundaryManager(source, ptyAdapter, processTable, {
          shellResolver: () => "/opt/tools/bash",
          registerTerminalProcesses: ({ processIds }) =>
            Effect.sync(() => {
              ownedProcessIds = [...processIds];
            }),
        });
        yield* TestClock.adjust(0);
        const terminal = openInput();
        yield* manager.open(terminal);
        const process = ptyAdapter.processes[0]!;
        process.exitOnKill = "SIGTERM";
        const unsubscribe = yield* manager.subscribe((event) =>
          event.type === "output"
            ? Deferred.succeed(outputProcessed, undefined).pipe(Effect.asVoid)
            : Effect.void,
        );
        yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
        const writing = yield* manager
          .write({ ...terminal, data: "noop\r" })
          .pipe(Effect.forkScoped({ startImmediately: true }));
        yield* Deferred.await(secondSampleStarted);
        const writesBeforeOutput = [...process.writes];
        process.emitData("wrapper startup\n");
        yield* Deferred.await(outputProcessed);
        yield* Deferred.succeed(releaseSecondSample, undefined);
        yield* TestClock.adjust("100 millis");
        yield* Fiber.join(writing);
        const sampledAtForwarding = [...captureNames];
        phase = "exec";
        yield* TestClock.adjust("3 minutes");
        yield* Deferred.await(execPollCompleted);
        const metadataDuringExec = yield* readIdleInspectionMetadata(manager);
        const ownershipDuringExec = [...ownedProcessIds];
        yield* Deferred.succeed(releaseExecWitness, undefined);
        yield* manager.closeIdle(terminal);
        const signalsDuringExec = [...process.killSignals];
        phase = "idle";
        yield* manager.closeIdle(terminal);
        yield* TestClock.adjust("1 millis");
        const metadataAfterIdle = yield* readIdleInspectionMetadata(manager);
        const signalsAfterIdle = [...process.killSignals];
        if (!process.killed) yield* exitSnapshotTestProcesses(manager, ptyAdapter, [terminal]);
        expect(signalsAfterIdle).toContain("SIGTERM");
        expect(writesBeforeOutput).toEqual([]);
        expect(process.writes).toEqual(["noop\r"]);
        expect(sampledAtForwarding.slice(-2)).toEqual(["zsh", "zsh"]);
        expect(ownershipDuringExec).toEqual([process.pid]);
        expect(metadataDuringExec).toEqual([
          expect.objectContaining({ pid: process.pid, hasRunningSubprocess: true, label: "node" }),
        ]);
        expect(signalsDuringExec).toEqual([]);
        expect(metadataAfterIdle).toEqual([]);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(
    (["native", "fallback"] as const).flatMap((source) =>
      (["threads", "terminals"] as const).map((grouping) => ({ source, grouping })),
    ),
  )(
    "shares a held fresh $source wrapper confirmation round across $grouping",
    ({ source, grouping }) =>
      Effect.gen(function* () {
        const initialStarted = yield* Deferred.make<void>();
        const releaseInitial = yield* Deferred.make<void>();
        const confirmationStarted = yield* Deferred.make<void>();
        const releaseConfirmation = yield* Deferred.make<void>();
        const laterStarted = yield* Deferred.make<void>();
        const releaseLater = yield* Deferred.make<void>();
        const ptyAdapter = new FakePtyAdapter();
        let snapshotCalls = 0;
        let holdLater = false;
        let confirmationReleased = false;
        let laterSnapshotPids: ReadonlyArray<number> = [];
        const processTable = Effect.gen(function* () {
          snapshotCalls += 1;
          const entries = ptyAdapter.processes.map((process) => ({
            pid: process.pid,
            ppid: 1,
            name: "zsh",
          }));
          if (snapshotCalls === 1) {
            yield* Deferred.succeed(initialStarted, undefined);
            yield* Deferred.await(releaseInitial);
          } else if (!confirmationReleased) {
            yield* Deferred.succeed(confirmationStarted, undefined);
            yield* Deferred.await(releaseConfirmation);
          } else if (holdLater) {
            holdLater = false;
            laterSnapshotPids = entries.map(({ pid }) => pid);
            yield* Deferred.succeed(laterStarted, undefined);
            yield* Deferred.await(releaseLater);
          }
          return entries;
        });
        const { manager } = yield* createSnapshotBoundaryManager(source, ptyAdapter, processTable);
        yield* TestClock.adjust(0);
        const terminals = [1, 2, 3].map((index) =>
          openInput({
            threadId: grouping === "threads" ? `thread-${index}` : "thread-1",
            terminalId: grouping === "threads" ? DEFAULT_TERMINAL_ID : `terminal-${index}`,
          }),
        );
        yield* Effect.forEach(terminals, (terminal) => manager.open(terminal));
        for (const process of ptyAdapter.processes) process.exitOnKill = "SIGTERM";
        const writing = yield* Effect.forEach(
          terminals,
          (terminal) => manager.write({ ...terminal, data: "noop\r" }),
          { concurrency: "unbounded" },
        ).pipe(Effect.forkScoped({ startImmediately: true }));
        yield* Deferred.await(initialStarted);
        yield* TestClock.adjust(0);
        const initialCalls = snapshotCalls;
        const writesDuringInitial = ptyAdapter.processes.map((process) => [...process.writes]);
        yield* Deferred.succeed(releaseInitial, undefined);
        yield* Deferred.await(confirmationStarted);
        yield* TestClock.adjust("10 millis");
        const callsDuringConfirmation = snapshotCalls;
        const writesDuringConfirmation = ptyAdapter.processes.map((process) => [...process.writes]);
        const firstWritersPending = writing.pollUnsafe() === undefined;
        confirmationReleased = true;
        yield* Deferred.succeed(releaseConfirmation, undefined);
        yield* Fiber.join(writing);
        const callsAfterFirstWrites = snapshotCalls;
        const laterTerminal = openInput({
          threadId: grouping === "threads" ? "thread-4" : "thread-1",
          terminalId: grouping === "threads" ? DEFAULT_TERMINAL_ID : "terminal-4",
        });
        yield* manager.open(laterTerminal);
        const laterProcess = ptyAdapter.processes[3]!;
        laterProcess.exitOnKill = "SIGTERM";
        holdLater = true;
        const laterWriting = yield* manager
          .write({ ...laterTerminal, data: "later noop\r" })
          .pipe(Effect.forkScoped({ startImmediately: true }));
        yield* Deferred.await(laterStarted);
        const callsDuringLaterSample = snapshotCalls;
        const laterWritesBeforeSample = [...laterProcess.writes];
        yield* Deferred.succeed(releaseLater, undefined);
        yield* Fiber.join(laterWriting);
        const callsAfterLaterWrite = snapshotCalls;
        const writesAfterConfirmation = ptyAdapter.processes.map((process) => [...process.writes]);
        yield* Effect.forEach([...terminals, laterTerminal], (terminal) =>
          manager.closeIdle(terminal),
        );
        yield* TestClock.adjust("1 millis");
        const metadataAfterCleanup = yield* readIdleInspectionMetadata(manager);
        const killSignals = ptyAdapter.processes.map((process) => [...process.killSignals]);
        const remaining = [...terminals, laterTerminal].filter(
          (_, index) => !ptyAdapter.processes[index]!.killed,
        );
        if (remaining.length > 0) yield* exitSnapshotTestProcesses(manager, ptyAdapter, remaining);
        expect(initialCalls).toBe(1);
        expect(writesDuringInitial).toEqual([[], [], []]);
        expect(callsDuringConfirmation).toBe(2);
        expect(writesDuringConfirmation).toEqual([[], [], []]);
        expect(firstWritersPending).toBe(true);
        expect(callsAfterFirstWrites).toBe(grouping === "threads" ? 2 : 6);
        expect(callsDuringLaterSample).toBe(grouping === "threads" ? 3 : 7);
        expect(laterWritesBeforeSample).toEqual([]);
        expect(laterSnapshotPids).toContain(laterProcess.pid);
        expect(callsAfterLaterWrite).toBe(grouping === "threads" ? 4 : 8);
        expect(writesAfterConfirmation).toEqual([
          ["noop\r"],
          ["noop\r"],
          ["noop\r"],
          ["later noop\r"],
        ]);
        expect(metadataAfterCleanup).toEqual([]);
        for (const signals of killSignals) expect(signals).toContain("SIGTERM");
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each([
    { source: "native", grouping: "threads" },
    { source: "fallback", grouping: "threads" },
    { source: "native", grouping: "terminals" },
    { source: "fallback", grouping: "terminals" },
  ] as const)(
    "shares overlapping first-input $source snapshots across $grouping and refreshes later shells",
    ({ source, grouping }) =>
      Effect.gen(function* () {
        const requestStarted = yield* Deferred.make<void>();
        const releaseRequest = yield* Deferred.make<void>();
        const ptyAdapter = new FakePtyAdapter();
        let snapshotCalls = 0;
        const processTable = Effect.gen(function* () {
          snapshotCalls += 1;
          const entries = ptyAdapter.processes.map((process) => ({
            pid: process.pid,
            ppid: 1,
            name: "zsh",
          }));
          yield* Deferred.succeed(requestStarted, undefined);
          yield* Deferred.await(releaseRequest);
          return entries;
        });
        const processRunner: ProcessRunner.ProcessRunner["Service"] = {
          run: (input) =>
            processTable.pipe(
              Effect.map((entries) => {
                expect(input.args).toEqual(["-eo", "pid=,ppid=,comm="]);
                return {
                  stdout: entries.map(({ pid, ppid, name }) => `${pid} ${ppid} ${name}`).join("\n"),
                  stderr: "",
                  code: ChildProcessSpawner.ExitCode(0),
                  timedOut: false,
                  stdoutTruncated: false,
                  stderrTruncated: false,
                  stdoutInvalidUtf8: false,
                  stderrInvalidUtf8: false,
                };
              }),
            ),
        };
        const { manager } = yield* createManager(5, {
          ptyAdapter,
          shellResolver: () => "/opt/tools/my-shell",
          subprocessPollIntervalMs: 60_000,
          ...(source === "native" ? { processTable } : {}),
        }).pipe(
          Effect.provideService(ProcessRunner.ProcessRunner, processRunner),
          Effect.provide(layerWithHostPlatform("linux")),
        );
        // Let the empty-session poll park before opening any terminals.
        yield* TestClock.adjust(0);
        const terminals = [1, 2, 3].map((index) => ({
          threadId: grouping === "threads" ? `thread-${index}` : "thread-1",
          terminalId: grouping === "threads" ? DEFAULT_TERMINAL_ID : `terminal-${index}`,
        }));
        yield* Effect.forEach(terminals, (terminal) => manager.open(openInput(terminal)));
        const write = (terminal: (typeof terminals)[number]) =>
          manager.write({ ...terminal, data: "command\r" });
        const writing = yield* Effect.forEach(terminals, write, {
          concurrency: "unbounded",
        }).pipe(Effect.forkScoped);
        yield* Deferred.await(requestStarted);
        yield* TestClock.adjust(0);
        expect(snapshotCalls).toBe(1);
        expect(ptyAdapter.processes.map((process) => process.writes)).toEqual([[], [], []]);
        yield* Deferred.succeed(releaseRequest, undefined);
        yield* Fiber.join(writing);
        expect(ptyAdapter.processes.map((process) => process.writes)).toEqual([
          ["command\r"],
          ["command\r"],
          ["command\r"],
        ]);

        const laterTerminal = {
          threadId: grouping === "threads" ? "thread-4" : "thread-1",
          terminalId: grouping === "threads" ? DEFAULT_TERMINAL_ID : "terminal-4",
        };
        yield* manager.open(openInput(laterTerminal));
        yield* write(laterTerminal);
        const callsAfterLaterTerminal = snapshotCalls;
        ptyAdapter.processes[0]!.exitOnKill = "SIGTERM";
        yield* manager.open(
          openInput({ ...terminals[0]!, env: { TERMINAL_CONTEXT: "replacement" } }),
        );
        yield* write(terminals[0]!);
        const callsAfterReplacement = snapshotCalls;
        yield* exitSnapshotTestProcesses(manager, ptyAdapter, [...terminals, laterTerminal]);
        expect(callsAfterLaterTerminal).toBe(grouping === "threads" ? 7 : 9);
        expect(callsAfterReplacement).toBe(grouping === "threads" ? 10 : 12);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each([
    { source: "native", outcome: "cancel", grouping: "threads" },
    { source: "native", outcome: "timeout", grouping: "threads" },
    { source: "fallback", outcome: "cancel", grouping: "threads" },
    { source: "fallback", outcome: "timeout", grouping: "threads" },
    { source: "native", outcome: "cancel", grouping: "terminals" },
    { source: "native", outcome: "timeout", grouping: "terminals" },
    { source: "fallback", outcome: "cancel", grouping: "terminals" },
    { source: "fallback", outcome: "timeout", grouping: "terminals" },
  ] as const)(
    "abandons a shared $source snapshot across $grouping after its last waiter leaves via $outcome",
    ({ source, outcome, grouping }) =>
      Effect.gen(function* () {
        const requestStarted = yield* Deferred.make<void>();
        const releaseRequest = yield* Deferred.make<void>();
        const requestStopped = yield* Deferred.make<void>();
        const ptyAdapter = new FakePtyAdapter();
        let snapshotCalls = 0;
        let activeRequests = 0;
        const processTable = Effect.gen(function* () {
          snapshotCalls += 1;
          activeRequests += 1;
          if (snapshotCalls === 1) {
            yield* Deferred.succeed(requestStarted, undefined);
            yield* Deferred.await(releaseRequest);
          }
          return ptyAdapter.processes.map((process) => ({
            pid: process.pid,
            ppid: 1,
            name: "zsh",
          }));
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              activeRequests -= 1;
            }).pipe(Effect.andThen(Deferred.succeed(requestStopped, undefined))),
          ),
        );
        const processRunner: ProcessRunner.ProcessRunner["Service"] = {
          run: () =>
            processTable.pipe(
              Effect.map((entries) => ({
                stdout: entries.map(({ pid, ppid, name }) => `${pid} ${ppid} ${name}`).join("\n"),
                stderr: "",
                code: ChildProcessSpawner.ExitCode(0),
                timedOut: false,
                stdoutTruncated: false,
                stderrTruncated: false,
                stdoutInvalidUtf8: false,
                stderrInvalidUtf8: false,
              })),
            ),
        };
        const { manager } = yield* createManager(5, {
          ptyAdapter,
          shellResolver: () => "/bin/zsh",
          subprocessPollIntervalMs: 60_000,
          ...(source === "native" ? { processTable } : {}),
        }).pipe(
          Effect.provideService(ProcessRunner.ProcessRunner, processRunner),
          Effect.provide(layerWithHostPlatform("linux")),
        );
        yield* TestClock.adjust(0);
        const terminals = [1, 2].map((index) => ({
          threadId: grouping === "threads" ? `thread-${index}` : "thread-1",
          terminalId: grouping === "threads" ? DEFAULT_TERMINAL_ID : `terminal-${index}`,
        }));
        yield* Effect.forEach(terminals, (terminal) => manager.open(openInput(terminal)));
        const write = (terminal: (typeof terminals)[number]) =>
          manager.write({ ...terminal, data: "command\r" });
        const writers = yield* Effect.forEach(terminals, (terminal) =>
          write(terminal).pipe(Effect.forkScoped),
        );
        yield* Deferred.await(requestStarted);
        yield* TestClock.adjust(0);
        expect(snapshotCalls).toBe(1);
        if (outcome === "cancel") {
          yield* Fiber.interrupt(writers[0]!);
          expect(activeRequests).toBe(1);
          yield* Fiber.interrupt(writers[1]!);
        } else {
          yield* TestClock.adjust("100 millis");
          if (grouping === "terminals") {
            yield* Fiber.join(writers[0]!);
            yield* TestClock.adjust("100 millis");
          }
          yield* Effect.forEach(writers, Fiber.join);
        }
        yield* Deferred.await(requestStopped);
        expect(snapshotCalls).toBe(outcome === "timeout" && grouping === "terminals" ? 3 : 1);
        expect(activeRequests).toBe(0);
        expect(ptyAdapter.processes.map((process) => process.writes)).toEqual(
          outcome === "cancel" ? [[], []] : [["command\r"], ["command\r"]],
        );
        // Releasing an abandoned source cannot publish a reusable result.
        yield* Deferred.succeed(releaseRequest, undefined);
        const nextTerminal =
          outcome === "cancel"
            ? terminals[0]!
            : {
                threadId: grouping === "threads" ? "thread-3" : "thread-1",
                terminalId: grouping === "threads" ? DEFAULT_TERMINAL_ID : "terminal-3",
              };
        if (outcome === "timeout") yield* manager.open(openInput(nextTerminal));
        yield* write(nextTerminal);
        const callsAfterNewWrite = snapshotCalls;
        const activeRequestsAfterNewWrite = activeRequests;
        yield* exitSnapshotTestProcesses(
          manager,
          ptyAdapter,
          outcome === "timeout" ? [...terminals, nextTerminal] : terminals,
        );
        expect(callsAfterNewWrite).toBe(outcome === "timeout" && grouping === "terminals" ? 6 : 4);
        expect(activeRequestsAfterNewWrite).toBe(0);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(
    (["native", "fallback"] as const).flatMap((source) =>
      (["-zsh", "zsh"] as const).map((childName) => ({ source, childName })),
    ),
  )(
    "keeps the real $source child basename $childName distinct from its login-shell root",
    ({ source, childName }) =>
      Effect.gen(function* () {
        const captureStarted = yield* Deferred.make<void>();
        const ownershipRegistered = yield* Deferred.make<ReadonlyArray<number>>();
        const ptyAdapter = new FakePtyAdapter();
        const processTable = Effect.gen(function* () {
          yield* Deferred.succeed(captureStarted, undefined);
          return [
            { pid: 9000, ppid: 1, name: "-zsh" },
            { pid: 100, ppid: 9000, name: childName },
          ];
        });
        const { manager } = yield* createSnapshotBoundaryManager(source, ptyAdapter, processTable, {
          shellResolver: () => "/bin/zsh",
          registerTerminalProcesses: ({ processIds }) =>
            Deferred.succeed(ownershipRegistered, processIds).pipe(Effect.asVoid),
        });
        yield* TestClock.adjust(0);
        const terminal = openInput();
        yield* manager.open(terminal);
        const process = ptyAdapter.processes[0]!;
        process.exitOnKill = "SIGTERM";
        const writing = yield* manager
          .write({ ...terminal, data: "run child\r" })
          .pipe(Effect.forkScoped({ startImmediately: true }));
        yield* Deferred.await(captureStarted);
        yield* TestClock.adjust("100 millis");
        yield* Fiber.join(writing);
        yield* TestClock.adjust("60 seconds");
        const processIds = yield* Deferred.await(ownershipRegistered);
        const metadata = yield* readIdleInspectionMetadata(manager);
        yield* manager.closeIdle(terminal);
        yield* TestClock.adjust("1 millis");
        const metadataAfterCleanup = yield* readIdleInspectionMetadata(manager);
        const killSignals = [...process.killSignals];
        if (!process.killed) yield* exitSnapshotTestProcesses(manager, ptyAdapter, [terminal]);
        const active = childName === "-zsh";
        expect(process.writes).toEqual(["run child\r"]);
        expect(processIds).toEqual(active ? [9000, 100] : []);
        expect(metadata).toEqual([
          expect.objectContaining({
            pid: process.pid,
            status: "running",
            hasRunningSubprocess: active,
            ...(active ? { label: "-zsh" } : {}),
          }),
        ]);
        expect(metadataAfterCleanup).toEqual(active ? metadata : []);
        if (active) expect(killSignals).toEqual([]);
        else expect(killSignals).toContain("SIGTERM");
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "closes idle shells and opted-in actions on settlement without stopping other commands",
    () =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager(5, {
          shellResolver: () => "/bin/zsh",
          processTable: Effect.succeed([
            { pid: 9000, ppid: 1, name: "zsh" },
            { pid: 100, ppid: 9000, name: "zsh" },
            { pid: 9001, ppid: 1, name: "zsh" },
            { pid: 200, ppid: 9001, name: "node" },
            { pid: 9002, ppid: 1, name: "zsh" },
            { pid: 300, ppid: 9002, name: "zsh" },
            { pid: 301, ppid: 300, name: "sleep" },
            { pid: 9003, ppid: 1, name: "zsh" },
            { pid: 9004, ppid: 1, name: "zsh" },
            { pid: 400, ppid: 9004, name: "node" },
          ]),
        }).pipe(Effect.provide(layerWithHostPlatform("linux")));
        yield* manager.open(openInput({ terminalId: "idle" }));
        yield* manager.open(openInput({ terminalId: "dev-server" }));
        yield* manager.open(openInput({ terminalId: "subshell" }));
        yield* manager.open(openInput({ threadId: "thread-2", stopOnSettle: true }));
        yield* manager.open(openInput({ terminalId: "managed-dev", stopOnSettle: true }));

        yield* manager.closeIdle({ threadId: "thread-1" });

        expect(ptyAdapter.processes.map((process) => process.killed)).toEqual([
          true,
          false,
          false,
          false,
          false,
        ]);
        yield* manager.open(openInput({ terminalId: "managed-dev", stopOnSettle: false }));
        yield* manager.closeOnSettle({ threadId: "thread-1" });
        expect(ptyAdapter.processes[4]?.killed).toBe(false);
        yield* manager.open(openInput({ terminalId: "managed-dev", stopOnSettle: true }));
        yield* manager.closeOnSettle({ threadId: "thread-1" });
        expect(ptyAdapter.processes.map((process) => process.killed)).toEqual([
          true,
          false,
          false,
          false,
          true,
        ]);
      }),
  );

  it.effect("reports whether any terminal session for a thread has an active subprocess", () =>
    Effect.gen(function* () {
      const { manager } = yield* createManager(5, {
        processTable: Effect.succeed([
          { pid: 9000, ppid: 1, name: "zsh" },
          { pid: 100, ppid: 9000, name: "zsh" },
          { pid: 9001, ppid: 1, name: "zsh" },
          { pid: 200, ppid: 9001, name: "node" },
          { pid: 9002, ppid: 1, name: "zsh" },
          { pid: 300, ppid: 9002, name: "node" },
        ]),
      }).pipe(Effect.provide(layerWithHostPlatform("linux")));
      yield* manager.open(openInput({ terminalId: "idle", threadId: "thread-idle" }));
      yield* manager.open(openInput({ terminalId: "dev-server", threadId: "thread-active" }));
      yield* manager.open(
        openInput({ terminalId: "managed-dev", threadId: "thread-managed", stopOnSettle: true }),
      );

      expect(yield* manager.hasActiveSubprocess({ threadId: "thread-none" })).toBe(false);
      expect(yield* manager.hasActiveSubprocess({ threadId: "thread-managed" })).toBe(false);
      expect(yield* manager.hasActiveSubprocess({ threadId: "thread-idle" })).toBe(false);
      expect(yield* manager.hasActiveSubprocess({ threadId: "thread-active" })).toBe(true);
    }),
  );

  it.effect.each([true, false])(
    "attaching with stopOnSettle %s overrides the open value",
    (stopOnSettle) =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager(5, {
          processTable: Effect.succeed([
            { pid: 9000, ppid: 1, name: "zsh" },
            { pid: 100, ppid: 9000, name: "node" },
          ]),
        }).pipe(Effect.provide(layerWithHostPlatform("linux")));
        yield* manager.open(openInput({ stopOnSettle: !stopOnSettle }));
        const stop = yield* manager.attachStream(openInput({ stopOnSettle }), () => Effect.void);
        yield* Effect.addFinalizer(() => Effect.sync(stop));

        expect(yield* manager.hasActiveSubprocess({ threadId: "thread-1" })).toBe(!stopOnSettle);
        yield* manager.closeOnSettle({ threadId: "thread-1" });
        expect(ptyAdapter.processes[0]?.killed).toBe(stopOnSettle);
      }),
  );

  it.effect("resuming an attachment preserves a later stop-on-settle opt-out", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5, {
        processTable: Effect.succeed([
          { pid: 9000, ppid: 1, name: "zsh" },
          { pid: 100, ppid: 9000, name: "node" },
        ]),
      }).pipe(Effect.provide(layerWithHostPlatform("linux")));
      const input = openInput({ stopOnSettle: true });
      const stop = yield* manager.attachStream(input, () => Effect.void);
      stop();

      yield* manager.open({ ...input, stopOnSettle: false });
      const stopResumed = yield* manager.attachStream(
        { ...input, resume: true },
        () => Effect.void,
      );
      yield* Effect.addFinalizer(() => Effect.sync(stopResumed));

      yield* manager.closeOnSettle({ threadId: input.threadId });
      expect(ptyAdapter.processes[0]?.killed).toBe(false);
    }),
  );

  it.effect.each([
    ["linux", ["SIGHUP", "SIGTERM"]],
    ["win32", ["SIGTERM"]],
  ] as const)("closing a %s terminal hangs up the shell's jobs", ([platform, signals]) =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5).pipe(
        Effect.provide(layerWithHostPlatform(platform)),
      );
      yield* manager.open(openInput());
      const shell = ptyAdapter.processes[0]!;
      const terminated = yield* Deferred.make<void>();
      shell.onKill = (signal) => {
        if (signal === "SIGTERM") Deferred.doneUnsafe(terminated, Effect.void);
      };

      yield* manager.close({ threadId: "thread-1" });
      yield* Deferred.await(terminated);

      expect(shell.killSignals).toEqual(signals);
      shell.emitExit({ exitCode: 0, signal: 0 });
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("keeps a terminal whose shell was replaced by exec open on settlement", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5, {
        shellResolver: () => "/bin/bash",
        processTable: Effect.succeed([{ pid: 9000, ppid: 1, name: "node" }]),
      }).pipe(Effect.provide(layerWithHostPlatform("linux")));
      yield* manager.open(openInput());

      yield* manager.closeOnSettle({ threadId: "thread-1" });

      expect(ptyAdapter.processes[0]?.killed).toBe(false);
    }),
  );

  it.effect.each([
    { label: "idle prompt", platform: "linux", foregroundProcessGroup: 9000, killed: true },
    { label: "foreground job", platform: "linux", foregroundProcessGroup: 100, killed: false },
    {
      label: "unknown foreground group",
      platform: "linux",
      foregroundProcessGroup: null,
      killed: false,
    },
    { label: "idle prompt", platform: "darwin", foregroundProcessGroup: 9000, killed: true },
    { label: "foreground job", platform: "darwin", foregroundProcessGroup: 100, killed: false },
  ] as const)(
    "settles a shell with a childless shell-named child by its foreground group: $label ($platform)",
    ({ platform, foregroundProcessGroup, killed }) =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager(5, {
          shellResolver: () => "/bin/bash",
          processTable: Effect.succeed([
            { pid: 9000, ppid: 1, name: "bash" },
            { pid: 100, ppid: 9000, name: "bash" },
          ]),
          foregroundProcessGroup: () => Effect.succeed(foregroundProcessGroup),
        }).pipe(Effect.provide(layerWithHostPlatform(platform)));
        yield* manager.open(openInput());

        yield* manager.closeOnSettle({ threadId: "thread-1" });

        expect(ptyAdapter.processes[0]?.killed).toBe(killed);
      }),
  );

  it.effect.each([
    {
      label: "spaces included",
      processName: "Google Chrome",
      expectedLabel: "Google Chrome",
    },
    {
      label: "surrogate-safe truncation",
      processName: "a".repeat(127) + "😀tail",
      expectedLabel: "a".repeat(127),
    },
  ] as const)(
    "labels a running command by its process name ($label)",
    ({ processName, expectedLabel }) =>
      Effect.gen(function* () {
        const { manager } = yield* createManager(5, {
          subprocessPollIntervalMs: 1_000,
          processKillGraceMs: 0,
          processTable: Effect.succeed([
            { pid: 9000, ppid: 1, name: "zsh" },
            { pid: 200, ppid: 9000, name: processName },
          ]),
        }).pipe(Effect.provide(layerWithHostPlatform("darwin")));
        const label = yield* Deferred.make<string>();
        const unsubscribe = yield* manager.subscribe((event) =>
          event.type === "activity"
            ? Deferred.succeed(label, event.label).pipe(Effect.asVoid)
            : Effect.void,
        );
        yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
        yield* manager.open(openInput());
        yield* TestClock.adjust("1 second");

        expect(yield* Deferred.await(label)).toBe(expectedLabel);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("backs off polling a steady command and still sees it exit within five seconds", () =>
    Effect.gen(function* () {
      const shell = { pid: 9000, ppid: 1, name: "zsh" };
      let table = [shell, { pid: 200, ppid: 9000, name: "node" }];
      let queries = 0;
      const { manager, ptyAdapter, getEvents } = yield* createManager(5, {
        subprocessPollIntervalMs: 1_000,
        processKillGraceMs: 0,
        processTable: Effect.sync(() => {
          queries += 1;
          return table;
        }),
      }).pipe(Effect.provide(layerWithHostPlatform("linux")));
      const activity = Effect.map(getEvents, (events) =>
        events.flatMap((event) =>
          event.type === "activity" ? [event.hasRunningSubprocess ? event.label : null] : [],
        ),
      );
      yield* manager.open(openInput());

      yield* TestClock.adjust("10 minutes");
      expect(yield* activity).toEqual(["node"]);
      expect(queries).toBeGreaterThanOrEqual(115);
      expect(queries).toBeLessThanOrEqual(125);

      table = [...table, { pid: 201, ppid: 200, name: "esbuild" }];
      ptyAdapter.processes[0]!.emitData("rebuilt\r\n");
      queries = 0;
      yield* TestClock.adjust("1 second");
      expect(queries).toBe(1);

      yield* TestClock.adjust("1 minute");
      table = [shell];
      yield* TestClock.adjust("5 seconds");
      expect(yield* activity).toEqual(["node", null]);
      yield* manager.close({ threadId: "thread-1" });
    }).pipe(Effect.provide(TestClock.layer())),
  );

  // Answers process-table queries after `queryDuration`, honoring the caller's
  // timeout the way ProcessRunner's `timedOutResult` mode does.
  const slowProcessTable = (
    platform: "linux" | "win32",
    queryDuration: Duration.Input,
    queries: Array<{ start: number; end?: number }>,
    started: ReadonlyArray<Deferred.Deferred<void>>,
  ): ProcessRunner.ProcessRunner["Service"] => ({
    run: (input) =>
      Effect.gen(function* () {
        const query: { start: number; end?: number } = { start: yield* Clock.currentTimeMillis };
        queries.push(query);
        const deferred = started[queries.length - 1];
        if (deferred) yield* Deferred.succeed(deferred, undefined);
        const completed = yield* Effect.sleep(queryDuration).pipe(
          Effect.timeoutOption(input.timeout ?? "1 hour"),
        );
        query.end = yield* Clock.currentTimeMillis;
        return {
          stdout: Option.isNone(completed)
            ? ""
            : platform === "win32"
              ? "100|9000|node.exe\n"
              : "  100  9000 node\n",
          stderr: "",
          code: Option.isSome(completed) ? ChildProcessSpawner.ExitCode(0) : null,
          timedOut: Option.isNone(completed),
          stdoutTruncated: false,
          stderrTruncated: false,
          stdoutInvalidUtf8: false,
          stderrInvalidUtf8: false,
        };
      }),
  });

  const createFallbackManager = (
    platform: "linux" | "win32",
    runner: ProcessRunner.ProcessRunner["Service"],
  ) =>
    createManager(5, { subprocessPollIntervalMs: 1_000, processKillGraceMs: 0 }).pipe(
      Effect.provideService(ProcessRunner.ProcessRunner, runner),
      Effect.provide(layerWithHostPlatform(platform)),
    );

  it.effect.each(["linux", "win32"] as const)(
    "reports activity from a slow but successful %s process-table query",
    (platform) =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const queries: Array<{ start: number; end?: number }> = [];
        const { manager, getEvents } = yield* createFallbackManager(
          platform,
          slowProcessTable(platform, "5 seconds", queries, [started]),
        );

        yield* manager.open(openInput());
        yield* TestClock.adjust("1 second");
        yield* Deferred.await(started);
        yield* TestClock.adjust("5 seconds");

        expect(
          (yield* getEvents).some(
            (event) =>
              event.type === "activity" && event.hasRunningSubprocess && event.label === "node",
          ),
        ).toBe(true);
        yield* manager.close({ threadId: "thread-1" });
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("idles at least as long as a slow process-table query took before the next", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const queries: Array<{ start: number; end?: number }> = [];
      const { manager } = yield* createFallbackManager(
        "linux",
        slowProcessTable("linux", "5 seconds", queries, [started]),
      );

      yield* manager.open(openInput());
      yield* TestClock.adjust("1 second");
      yield* Deferred.await(started);
      yield* TestClock.adjust("5 seconds");
      yield* TestClock.adjust(Duration.millis(19_999));

      expect(queries).toHaveLength(1);
      yield* TestClock.adjust("1 millis");
      const [slow, next] = queries;
      expect(next?.start).toBe(slow!.end! + 20_000);
      yield* manager.close({ threadId: "thread-1" });
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("ends a hung process-table query and paces the retry", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const queries: Array<{ start: number; end?: number }> = [];
      const { manager } = yield* createFallbackManager(
        "win32",
        slowProcessTable("win32", "1 day", queries, [started]),
      );

      yield* manager.open(openInput());
      yield* TestClock.adjust("1 second");
      yield* Deferred.await(started);
      yield* TestClock.adjust("2 minutes");
      yield* TestClock.adjust("2 minutes");

      const [hung, next] = queries;
      expect(hung!.end! - hung!.start).toBe(15_000);
      expect(next!.start - hung!.end!).toBe(60_000);
      yield* manager.close({ threadId: "thread-1" });
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each([
    ["linux", 1_000],
    ["win32", 1_500],
  ] as const)(
    "bounds closeIdle's %s query so other operations on the thread still run",
    ([platform, budgetMs]) =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const queries: Array<{ start: number; end?: number }> = [];
        const { manager, ptyAdapter } = yield* createFallbackManager(
          platform,
          slowProcessTable(platform, "1 day", queries, [started]),
        );
        yield* manager.open(openInput());

        const closing = yield* manager
          .closeIdle({ threadId: "thread-1" })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(started);
        const resizing = yield* manager
          .resize({ threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID, cols: 80, rows: 30 })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* TestClock.adjust(Duration.millis(budgetMs));

        expect(closing.pollUnsafe()).toBeDefined();
        expect(resizing.pollUnsafe()).toBeDefined();
        expect(queries[0]!.end! - queries[0]!.start).toBe(budgetMs);
        expect(ptyAdapter.processes[0]!.resizeCalls).toEqual([{ cols: 80, rows: 30 }]);
        expect(ptyAdapter.processes[0]!.killed).toBe(false);
        yield* manager.close({ threadId: "thread-1" });
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("batches idle checks while excluding managed preview terminals", () =>
    Effect.gen(function* () {
      let snapshotCalls = 0;
      const ptyAdapter = new FakePtyAdapter();
      const { manager } = yield* createManager(5, {
        ptyAdapter,
        shellResolver: () => "/bin/zsh",
        subprocessPollIntervalMs: 60_000,
        processTable: Effect.sync(() => {
          snapshotCalls += 1;
          return ptyAdapter.processes.map((process) => ({
            pid: process.pid,
            ppid: 1,
            name: "zsh",
          }));
        }),
      }).pipe(Effect.provide(layerWithHostPlatform("linux")));
      yield* manager.open(openInput({ terminalId: "idle-one" }));
      yield* manager.open(openInput({ terminalId: "preview-managed" }));
      yield* manager.open(openInput({ terminalId: "idle-two" }));
      // Ignore any initial monitor tick triggered while opening the sessions.
      snapshotCalls = 0;
      yield* manager.closeIdle({
        threadId: "thread-1",
        excludedTerminalIds: ["preview-managed"],
      });

      expect(ptyAdapter.processes.map((process) => process.killed)).toEqual([true, false, true]);
      expect(snapshotCalls).toBe(1);
    }),
  );

  it.effect.each(["darwin", "linux"] as const)(
    "keeps a childless exec command while closing idle shells on %s",
    (platform) =>
      Effect.gen(function* () {
        let commandsStarted = false;
        const { manager, ptyAdapter } = yield* createManager(5, {
          shellResolver: () => "/bin/zsh",
          subprocessPollIntervalMs: 60_000,
          processTable: Effect.sync(() =>
            [
              { pid: 9000, ppid: 1, name: "node" },
              { pid: 9001, ppid: 1, name: "/bin/zsh" },
              { pid: 9002, ppid: 1, name: "-zsh" },
              // A login shell's async prompt helper is still idle.
              { pid: 100, ppid: 9002, name: "zsh" },
              { pid: 9003, ppid: 1, name: "zsh" },
              { pid: 200, ppid: 9003, name: "node" },
              { pid: 9004, ppid: 1, name: "zsh" },
              { pid: 300, ppid: 9004, name: "zsh" },
              { pid: 301, ppid: 300, name: "sleep" },
              // A missing process name alone is not evidence of exec.
              { pid: 9005, ppid: 1, name: "" },
            ].map((entry) =>
              entry.ppid === 1 && !commandsStarted ? { ...entry, name: "zsh" } : entry,
            ),
          ),
        }).pipe(Effect.provide(layerWithHostPlatform(platform)));
        for (const terminalId of ["exec", "idle", "login", "child", "subshell", "unknown"]) {
          yield* manager.open(openInput({ terminalId }));
          yield* manager.write({ threadId: "thread-1", terminalId, data: "exec command\r" });
        }

        commandsStarted = true;
        yield* manager.closeIdle({ threadId: "thread-1" });

        expect(ptyAdapter.processes.map((process) => process.killed)).toEqual([
          false,
          true,
          true,
          false,
          false,
          true,
        ]);
      }),
  );

  it.effect("attributes exec roots and descendants during preview metadata refresh", () =>
    Effect.gen(function* () {
      let commandsStarted = false;
      const registered = new Map<string, ReadonlyArray<number>>();
      const { manager } = yield* createManager(5, {
        shellResolver: () => "/bin/zsh",
        subprocessPollIntervalMs: 60_000,
        processTable: Effect.sync(() =>
          [
            { pid: 9000, ppid: 1, name: "/usr/bin/node" },
            { pid: 9001, ppid: 1, name: "zsh" },
            { pid: 100, ppid: 9001, name: "node" },
            { pid: 101, ppid: 100, name: "sleep" },
            { pid: 9002, ppid: 1, name: "-zsh" },
            { pid: 200, ppid: 9002, name: "zsh" },
          ].map((entry) =>
            entry.ppid === 1 && !commandsStarted ? { ...entry, name: "zsh" } : entry,
          ),
        ),
        registerTerminalProcesses: ({ terminalId, processIds }) =>
          Effect.sync(() => {
            registered.set(terminalId, processIds);
          }),
      }).pipe(Effect.provide(layerWithHostPlatform("darwin")));
      for (const terminalId of ["exec", "child", "idle"]) {
        yield* manager.open(openInput({ terminalId }));
        yield* manager.write({ threadId: "thread-1", terminalId, data: "exec command\r" });
      }

      commandsStarted = true;
      const summaries = yield* manager.refreshMetadata;

      expect(summaries.find((summary) => summary.terminalId === "exec")).toEqual(
        expect.objectContaining({ hasRunningSubprocess: true, label: "node" }),
      );
      expect(registered.get("exec")).toEqual([9000]);
      expect(registered.get("child")).toEqual([9001, 100, 101]);
      expect(registered.get("idle")).toEqual([]);
    }),
  );

  it.effect("reports the command that replaced the shell through terminal activity", () =>
    Effect.gen(function* () {
      let commandsStarted = false;
      const activity = yield* Deferred.make<TerminalEvent>();
      const { manager } = yield* createManager(5, {
        shellResolver: () => "/bin/zsh",
        processTable: Effect.sync(() => [
          { pid: 9000, ppid: 1, name: commandsStarted ? "/usr/bin/node" : "zsh" },
        ]),
      }).pipe(Effect.provide(layerWithHostPlatform("linux")));
      const unsubscribe = yield* manager.subscribe((event) =>
        event.type === "activity"
          ? Deferred.succeed(activity, event).pipe(Effect.asVoid)
          : Effect.void,
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      yield* manager.open(openInput());
      yield* manager.write({
        threadId: "thread-1",
        terminalId: DEFAULT_TERMINAL_ID,
        data: "exec node\r",
      });
      commandsStarted = true;

      expect(yield* Deferred.await(activity)).toEqual(
        expect.objectContaining({ type: "activity", hasRunningSubprocess: true, label: "node" }),
      );
    }),
  );

  it.effect("uses the successful fallback shell identity when checking idle terminals", () =>
    Effect.gen(function* () {
      const ptyAdapter = new FakePtyAdapter();
      ptyAdapter.spawnFailures.push(new Error("posix_spawnp failed."));
      const { manager } = yield* createManager(5, {
        ptyAdapter,
        shellResolver: () => "/missing/preferred-shell",
        env: { SHELL: "/bin/zsh" },
        subprocessPollIntervalMs: 60_000,
        processTable: Effect.succeed([{ pid: 9000, ppid: 1, name: "zsh" }]),
      }).pipe(Effect.provide(layerWithHostPlatform("linux")));
      yield* manager.open(openInput());
      expect(ptyAdapter.spawnInputs.map((input) => input.shell)).toEqual([
        "/missing/preferred-shell",
        "/bin/zsh",
      ]);
      // zsh's spawn arguments must not be included in its captured identity.
      expect(ptyAdapter.spawnInputs[1]?.args).toEqual(["-o", "nopromptsp"]);

      yield* manager.closeIdle({ threadId: "thread-1" });

      expect(ptyAdapter.processes[0]?.killed).toBe(true);
    }),
  );

  it.effect("recognizes an idle custom shell without a shell-name allowlist", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5, {
        shellResolver: () => "/opt/tools/custom-shell",
        subprocessPollIntervalMs: 60_000,
        processTable: Effect.succeed([
          { pid: 9000, ppid: 1, name: "custom-shell" },
          { pid: 100, ppid: 9000, name: "custom-shell" },
        ]),
      }).pipe(Effect.provide(layerWithHostPlatform("linux")));
      yield* manager.open(openInput());

      yield* manager.closeIdle({ threadId: "thread-1" });

      expect(ptyAdapter.processes[0]?.killed).toBe(true);
    }),
  );

  it.effect.each([
    { shellName: "custom-login-shell", commName: "custom-login-sh" },
    { shellName: "custom-é-shell-name", commName: "custom-é-shell" },
  ])(
    "closes full custom shells before input and protects ambiguous or changed roots after input for $shellName",
    ({ shellName, commName }) =>
      Effect.gen(function* () {
        let commandsStarted = false;
        const { manager, ptyAdapter } = yield* createManager(5, {
          shellResolver: () => `/opt/tools/${shellName}`,
          subprocessPollIntervalMs: 60_000,
          processTable: Effect.sync(() =>
            [
              { pid: 9000, ppid: 1, name: `-${shellName}` },
              { pid: 100, ppid: 9000, name: shellName },
              { pid: 9001, ppid: 1, name: commName },
              { pid: 200, ppid: 9001, name: commName },
              { pid: 9002, ppid: 1, name: "node" },
              // Neither a shorter prefix nor a different full name is the shell.
              { pid: 9003, ppid: 1, name: "custom" },
              { pid: 9004, ppid: 1, name: `${shellName}-worker` },
            ].map((entry) =>
              entry.ppid === 1 && !commandsStarted ? { ...entry, name: shellName } : entry,
            ),
          ),
        }).pipe(Effect.provide(layerWithHostPlatform("linux")));
        for (const terminalId of ["full", "comm", "exec", "short-prefix", "different-full"]) {
          yield* manager.open(openInput({ terminalId }));
          if (terminalId !== "full") {
            yield* manager.write({ threadId: "thread-1", terminalId, data: "exec command\r" });
          }
        }

        commandsStarted = true;
        yield* manager.closeIdle({ threadId: "thread-1" });

        expect(ptyAdapter.processes.map((process) => process.killed)).toEqual([
          true,
          false,
          false,
          false,
          false,
        ]);
      }),
  );

  it.effect.each(
    (["native", "fallback"] as const).flatMap((source) =>
      (
        [
          {
            scenario: "truncated ASCII name",
            shellName: "custom-login-shell",
            startupName: "-custom-login-s",
            commandName: "custom-login-s",
            active: true,
          },
          {
            scenario: "truncated UTF-8 name",
            shellName: "custom-é-login-shell",
            startupName: "-custom-é-logi",
            commandName: "custom-é-logi",
            active: true,
          },
          {
            scenario: "full short name",
            shellName: "zsh",
            startupName: "-zsh",
            commandName: "-zsh",
            active: false,
          },
        ] as const
      ).map((scenario) => ({ source, ...scenario })),
    ),
  )(
    "Linux login-shell $scenario stays safe through $source first input and cleanup",
    ({ source, shellName, startupName, commandName, active }) =>
      Effect.gen(function* () {
        const registered = yield* Deferred.make<ReadonlyArray<number>>();
        const ptyAdapter = new FakePtyAdapter();
        let observedName: string = startupName;
        let ownershipReleases = 0;
        const { manager } = yield* createSnapshotBoundaryManager(
          source,
          ptyAdapter,
          Effect.sync(() => [{ pid: 9000, ppid: 1, name: observedName }]),
          {
            shellResolver: () => `/opt/tools/${shellName}`,
            registerTerminalProcesses: ({ processIds }) =>
              Deferred.succeed(registered, processIds).pipe(Effect.asVoid),
            unregisterTerminal: () =>
              Effect.sync(() => {
                ownershipReleases += 1;
              }),
          },
        );
        yield* TestClock.adjust(0);
        const terminal = openInput();
        yield* manager.open(terminal);
        const process = ptyAdapter.processes[0]!;
        process.exitOnKill = "SIGTERM";
        const writing = yield* manager
          .write({ ...terminal, data: active ? `exec ${commandName}\r` : "noop\r" })
          .pipe(Effect.forkScoped({ startImmediately: true }));
        yield* TestClock.adjust("100 millis");
        yield* Fiber.join(writing);
        // These long login-shell comm values are 15 UTF-8 bytes before the
        // leading dash is removed; their normalized names are only 14 bytes.
        // A childless exec can use that shorter full name, keeping its PID.
        observedName = commandName;
        yield* TestClock.adjust("60 seconds");
        const processIds = yield* Deferred.await(registered);
        const metadataBeforeCleanup = yield* readIdleInspectionMetadata(manager);
        yield* manager.closeIdle(terminal);
        yield* TestClock.adjust("1 millis");
        const metadataAfterCleanup = yield* readIdleInspectionMetadata(manager);
        const killedByCleanup = process.killed;
        const ownershipReleasedByCleanup = ownershipReleases;
        if (!process.killed) yield* exitSnapshotTestProcesses(manager, ptyAdapter, [terminal]);
        expect(processIds).toEqual(active ? [process.pid] : []);
        expect(metadataBeforeCleanup).toEqual([
          expect.objectContaining({
            pid: process.pid,
            status: "running",
            hasRunningSubprocess: active,
            ...(active ? { label: commandName } : {}),
          }),
        ]);
        expect(killedByCleanup).toBe(!active);
        if (active) {
          expect(metadataAfterCleanup).toEqual(metadataBeforeCleanup);
          expect(ownershipReleasedByCleanup).toBe(0);
        } else {
          expect(metadataAfterCleanup).toEqual([]);
          expect(ownershipReleasedByCleanup).toBeGreaterThan(0);
        }
        expect(ptyAdapter.spawnInputs).toHaveLength(1);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(["custom-login-shell", "my-shell", "custom-login-sh"])(
    "retains a childless matching-prefix exec and ownership when configured shell is %s",
    (shellName) =>
      Effect.gen(function* () {
        const ownedProcessIds = yield* Deferred.make<ReadonlyArray<number>>();
        const { manager, ptyAdapter } = yield* createManager(5, {
          shellResolver: () => `/opt/tools/${shellName}`,
          // custom-login-shell-worker has the same 15-byte comm as the shell.
          processTable: Effect.succeed([{ pid: 9000, ppid: 1, name: "custom-login-sh" }]),
          registerTerminalProcesses: ({ processIds }) =>
            processIds.length > 0
              ? Deferred.succeed(ownedProcessIds, processIds).pipe(Effect.asVoid)
              : Effect.void,
        }).pipe(Effect.provide(layerWithHostPlatform("linux")));
        yield* manager.open(openInput());

        expect(yield* Deferred.await(ownedProcessIds)).toEqual([9000]);
        yield* manager.write({
          threadId: "thread-1",
          terminalId: DEFAULT_TERMINAL_ID,
          data: "exec custom-login-shell-worker\r",
        });
        yield* manager.closeIdle({ threadId: "thread-1" });

        expect(ptyAdapter.processes[0]?.killed).toBe(false);
      }),
  );

  it.effect.each(
    (["native", "fallback"] as const).flatMap((source) =>
      (
        [
          {
            scenario: "timeout after an idle startup observation",
            capture: "timeout",
            priorObservation: true,
            observedName: "zsh",
            active: false,
          },
          {
            scenario: "error after an idle startup observation",
            capture: "error",
            priorObservation: true,
            observedName: "zsh",
            active: false,
          },
          {
            scenario: "error before an exec matching the configured wrapper",
            capture: "error",
            priorObservation: true,
            observedName: "my-shell",
            active: true,
          },
          {
            scenario: "error before an unobserved childless exec",
            capture: "error",
            priorObservation: false,
            observedName: "node",
            active: true,
          },
          {
            scenario: "error before a later snapshot missing the root",
            capture: "error",
            priorObservation: false,
            observedName: "",
            active: true,
          },
          {
            scenario: "missing root before an unobserved idle wrapper",
            capture: "missing",
            priorObservation: false,
            observedName: "zsh",
            active: true,
          },
        ] as const
      ).map((scenario) => ({ source, ...scenario })),
    ),
  )(
    "uses only pre-input wrapper identity after $source capture $scenario",
    ({ source, capture, priorObservation, observedName, active }) =>
      Effect.gen(function* () {
        const captureEntered = yield* Deferred.make<void>();
        const releaseCapture = yield* Deferred.make<void>();
        const recoveredPollCompleted = yield* Deferred.make<void>();
        const releaseCompletionWitness = yield* Deferred.make<void>();
        const ptyAdapter = new FakePtyAdapter();
        let phase: "pre-input" | "capture" | "recovered" = priorObservation
          ? "pre-input"
          : "capture";
        let preInputSnapshots = 0;
        let recoveredSnapshots = 0;
        let ownedProcessIds: ReadonlyArray<number> = [];
        const readSnapshot = Effect.gen(function* () {
          if (phase === "pre-input") {
            preInputSnapshots += 1;
            if (preInputSnapshots <= 2) {
              return { entries: [{ pid: 9000, ppid: 1, name: "zsh" }], failed: false };
            }
            // Beginning the next background scan proves the earlier startup
            // observation was applied before first input can be forwarded.
            phase = "capture";
          }
          if (phase === "capture") {
            const entries = capture === "missing" ? [] : [{ pid: 9000, ppid: 1, name: "zsh" }];
            yield* Deferred.succeed(captureEntered, undefined);
            yield* Deferred.await(releaseCapture);
            return { entries, failed: capture === "error" };
          }
          recoveredSnapshots += 1;
          if (recoveredSnapshots === 2) {
            yield* Deferred.succeed(recoveredPollCompleted, undefined);
            yield* Deferred.await(releaseCompletionWitness);
          }
          return {
            entries: observedName ? [{ pid: 9000, ppid: 1, name: observedName }] : [],
            failed: false,
          };
        });
        const processTable = readSnapshot.pipe(
          Effect.flatMap(({ entries, failed }) =>
            failed
              ? Effect.fail("sidecar unavailable").pipe(Effect.mapError((cause) => cause as never))
              : Effect.succeed(entries),
          ),
        );
        const processRunner: ProcessRunner.ProcessRunner["Service"] = {
          run: (input) =>
            readSnapshot.pipe(
              Effect.map(({ entries, failed }) => {
                expect(input.args).toEqual(["-eo", "pid=,ppid=,comm="]);
                return {
                  stdout: entries.map(({ pid, ppid, name }) => `${pid} ${ppid} ${name}`).join("\n"),
                  stderr: "",
                  code: ChildProcessSpawner.ExitCode(failed ? 1 : 0),
                  timedOut: false,
                  stdoutTruncated: false,
                  stderrTruncated: false,
                  stdoutInvalidUtf8: false,
                  stderrInvalidUtf8: false,
                };
              }),
            ),
        };
        const { manager } = yield* createManager(5, {
          ptyAdapter,
          shellResolver: () => "/opt/tools/my-shell",
          subprocessPollIntervalMs: 60_000,
          registerTerminalProcesses: ({ processIds }) =>
            Effect.sync(() => {
              ownedProcessIds = [...processIds];
            }),
          ...(source === "native" ? { processTable } : {}),
        }).pipe(
          Effect.provideService(ProcessRunner.ProcessRunner, processRunner),
          Effect.provide(layerWithHostPlatform("linux")),
        );
        yield* TestClock.adjust(0);
        const terminal = openInput();
        yield* manager.open(terminal);
        const process = ptyAdapter.processes[0]!;
        process.exitOnKill = "SIGTERM";
        if (priorObservation) {
          // Two idle startup observations put the third scan on the quiet cadence.
          yield* TestClock.adjust("32 minutes");
          yield* Deferred.await(captureEntered);
        }
        const writing = yield* manager
          .write({ ...terminal, data: "noop\r" })
          .pipe(Effect.forkScoped({ startImmediately: true }));
        yield* Deferred.await(captureEntered);
        if (capture === "timeout") yield* TestClock.adjust("100 millis");
        else yield* Deferred.succeed(releaseCapture, undefined);
        if (capture === "missing") yield* TestClock.adjust("100 millis");
        yield* Fiber.join(writing);
        phase = "recovered";
        yield* Deferred.succeed(releaseCapture, undefined);
        yield* TestClock.adjust("3 minutes");
        // Hold a second recovered scan so the metadata and ownership below
        // can only have come from the completed first recovered poll.
        yield* Deferred.await(recoveredPollCompleted);
        const metadataBeforeCleanup = yield* readIdleInspectionMetadata(manager);
        const processIdsBeforeCleanup = [...ownedProcessIds];
        yield* Deferred.succeed(releaseCompletionWitness, undefined);
        yield* manager.closeIdle(terminal);
        yield* TestClock.adjust("1 millis");
        const metadataAfterCleanup = yield* readIdleInspectionMetadata(manager);
        const killSignals = [...process.killSignals];
        if (!process.killed) yield* exitSnapshotTestProcesses(manager, ptyAdapter, [terminal]);
        expect(process.writes).toEqual(["noop\r"]);
        expect(processIdsBeforeCleanup).toEqual(active ? [process.pid] : []);
        expect(metadataBeforeCleanup).toEqual([
          expect.objectContaining({
            pid: process.pid,
            status: "running",
            hasRunningSubprocess: active,
            ...(active && observedName ? { label: observedName } : {}),
          }),
        ]);
        expect(metadataAfterCleanup).toEqual(active ? metadataBeforeCleanup : []);
        if (active) expect(killSignals).toEqual([]);
        else expect(killSignals).toContain("SIGTERM");
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(
    (["native", "fallback"] as const).flatMap((source) =>
      [
        { scenario: "complete idle shell", startupName: "zsh", nextName: "zsh", active: false },
        {
          scenario: "ambiguous truncated login shell",
          startupName: "-custom-login-s",
          nextName: "custom-login-s",
          active: true,
        },
      ].map((scenario) => ({ source, ...scenario })),
    ),
  )(
    "uses a late pre-input $source observation while the first writer queues: $scenario",
    ({ source, startupName, nextName, active }) =>
      Effect.gen(function* () {
        const holderEntered = yield* Deferred.make<void>();
        const releaseHolder = yield* Deferred.make<void>();
        const captureEntered = yield* Deferred.make<void>();
        const releaseCapture = yield* Deferred.make<void>();
        const lateObservationApplied = yield* Deferred.make<void>();
        const releaseLateWitness = yield* Deferred.make<void>();
        const recoveredPollCompleted = yield* Deferred.make<void>();
        const releaseRecoveredWitness = yield* Deferred.make<void>();
        const ptyAdapter = new FakePtyAdapter();
        let phase: "capture" | "late" | "recovered" = "capture";
        let lateScans = 0;
        let recoveredScans = 0;
        let ownedProcessIds: ReadonlyArray<number> = [];
        const processTable = Effect.gen(function* () {
          if (phase === "capture") {
            yield* Deferred.succeed(captureEntered, undefined);
            yield* Deferred.await(releaseCapture);
            return [];
          }
          const name = phase === "late" ? startupName : nextName;
          if (phase === "late" && ++lateScans === 3) {
            // The poller cannot begin this scan until it has applied the
            // previous pre-input observation while the writer was queued.
            yield* Deferred.succeed(lateObservationApplied, undefined);
            yield* Deferred.await(releaseLateWitness);
          } else if (phase === "recovered" && ++recoveredScans === 2) {
            yield* Deferred.succeed(recoveredPollCompleted, undefined);
            yield* Deferred.await(releaseRecoveredWitness);
          }
          return [{ pid: 9000, ppid: 1, name }];
        });
        const { manager } = yield* createSnapshotBoundaryManager(source, ptyAdapter, processTable, {
          registerTerminalProcesses: ({ processIds }) =>
            Effect.sync(() => {
              ownedProcessIds = [...processIds];
            }),
        });
        yield* TestClock.adjust(0);
        const terminal = openInput();
        yield* manager.open(terminal);
        const process = ptyAdapter.processes[0]!;
        process.exitOnKill = "SIGTERM";
        // Clear publishes under the thread lock; its queued history save does not hold it.
        const unsubscribeHolder = yield* manager.subscribe((event) =>
          event.type === "cleared" &&
          event.threadId === terminal.threadId &&
          event.terminalId === terminal.terminalId
            ? Deferred.succeed(holderEntered, undefined).pipe(
                Effect.andThen(Deferred.await(releaseHolder)),
              )
            : Effect.void,
        );
        const holder = yield* manager.clear(terminal).pipe(Effect.forkScoped);
        yield* Deferred.await(holderEntered);
        const writing = yield* manager
          .write({ ...terminal, data: "noop\r" })
          .pipe(Effect.forkScoped({ startImmediately: true }));
        yield* Deferred.await(captureEntered);
        yield* TestClock.adjust("100 millis");
        phase = "late";
        yield* Deferred.succeed(releaseCapture, undefined);
        yield* TestClock.adjust("3 minutes");
        yield* Deferred.await(lateObservationApplied);
        const writesWhileQueued = [...process.writes];
        yield* Deferred.succeed(releaseLateWitness, undefined);
        yield* Deferred.succeed(releaseHolder, undefined);
        yield* Fiber.join(holder);
        unsubscribeHolder();
        yield* TestClock.adjust("100 millis");
        yield* Fiber.join(writing);
        phase = "recovered";
        yield* Deferred.succeed(releaseLateWitness, undefined);
        yield* TestClock.adjust("3 minutes");
        yield* Deferred.await(recoveredPollCompleted);
        const metadata = yield* readIdleInspectionMetadata(manager);
        const processIds = [...ownedProcessIds];
        yield* Deferred.succeed(releaseRecoveredWitness, undefined);
        yield* manager.closeIdle(terminal);
        yield* TestClock.adjust("1 millis");
        const metadataAfterCleanup = yield* readIdleInspectionMetadata(manager);
        const killSignals = [...process.killSignals];
        if (!process.killed) yield* exitSnapshotTestProcesses(manager, ptyAdapter, [terminal]);
        expect(writesWhileQueued).toEqual([]);
        expect(process.writes).toEqual(["noop\r"]);
        expect(processIds).toEqual(active ? [process.pid] : []);
        expect(metadata).toEqual([
          expect.objectContaining({
            pid: process.pid,
            status: "running",
            hasRunningSubprocess: active,
            ...(active ? { label: nextName } : {}),
          }),
        ]);
        expect(metadataAfterCleanup).toEqual(active ? metadata : []);
        if (active) expect(killSignals).toEqual([]);
        else expect(killSignals).toContain("SIGTERM");
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(
    (["native", "fallback"] as const).flatMap((source) =>
      [
        { startupName: "my-shell", configuredName: "my-shell" },
        { startupName: "bash", configuredName: "my-shell" },
        { startupName: "bash", configuredName: "bash" },
      ].flatMap(({ startupName, configuredName }) =>
        ([true, false] as const).map((resolves) => ({
          source,
          startupName,
          configuredName,
          resolves,
        })),
      ),
    ),
  )(
    "settles $source wrapper identity from $startupName configured as $configuredName before forwarding when resolved=$resolves",
    ({ source, startupName, configuredName, resolves }) =>
      Effect.gen(function* () {
        const firstSampleStarted = yield* Deferred.make<void>();
        const releaseFirstSample = yield* Deferred.make<void>();
        const releaseUnsettledSample = yield* Deferred.make<void>();
        const firstPollCompleted = yield* Deferred.make<void>();
        const releaseFirstPollWitness = yield* Deferred.make<void>();
        const ptyAdapter = new FakePtyAdapter();
        let phase: "capture" | "poll" | "exec" = "capture";
        let captureSamples = 0;
        let pollSamples = 0;
        let rootName: string = startupName;
        let ownedProcessIds: ReadonlyArray<number> = [];
        const processTable = Effect.gen(function* () {
          const name = rootName;
          if (phase === "capture") {
            captureSamples += 1;
            if (captureSamples === 1) {
              // This table was taken while the configured wrapper or its
              // interpreter was still the root, before the real shell began.
              yield* Deferred.succeed(firstSampleStarted, undefined);
              yield* Deferred.await(releaseFirstSample);
            } else if (!resolves) {
              yield* Deferred.await(releaseUnsettledSample);
            }
          } else if (phase === "poll" && ++pollSamples === 2) {
            yield* Deferred.succeed(firstPollCompleted, undefined);
            yield* Deferred.await(releaseFirstPollWitness);
          }
          return [{ pid: 9000, ppid: 1, name }];
        });
        const { manager } = yield* createSnapshotBoundaryManager(source, ptyAdapter, processTable, {
          shellResolver: () => `/opt/tools/${configuredName}`,
          registerTerminalProcesses: ({ processIds }) =>
            Effect.sync(() => {
              ownedProcessIds = [...processIds];
            }),
        });
        yield* TestClock.adjust(0);
        const terminal = openInput();
        yield* manager.open(terminal);
        const process = ptyAdapter.processes[0]!;
        process.exitOnKill = "SIGTERM";
        const writing = yield* manager
          .write({ ...terminal, data: "noop\r" })
          .pipe(Effect.forkScoped({ startImmediately: true }));
        yield* Deferred.await(firstSampleStarted);
        const writesBeforeSample = [...process.writes];
        if (resolves) rootName = "zsh";
        yield* Deferred.succeed(releaseFirstSample, undefined);
        // Exercise the real typing deadline. An unsettled confirmation must
        // not hold input longer, or freeze a wrapper as the permanent shell.
        yield* TestClock.adjust("100 millis");
        yield* Fiber.join(writing);
        phase = "poll";
        yield* Deferred.succeed(releaseUnsettledSample, undefined);
        yield* TestClock.adjust("3 minutes");
        yield* Deferred.await(firstPollCompleted);
        const initialMetadata = yield* readIdleInspectionMetadata(manager);
        const initialOwnership = [...ownedProcessIds];
        yield* Deferred.succeed(releaseFirstPollWitness, undefined);
        yield* manager.closeIdle(terminal);
        yield* TestClock.adjust("1 millis");
        const initialKillSignals = [...process.killSignals];
        const metadataAfterInitialCleanup = yield* readIdleInspectionMetadata(manager);
        let execMetadata = metadataAfterInitialCleanup;
        let execOwnership: ReadonlyArray<number> = [];
        if (!resolves && !process.killed) {
          // A later childless exec is evidence of activity, never a new shell
          // identity learned after the first bytes were forwarded.
          phase = "exec";
          rootName = "node";
          yield* TestClock.adjust("3 minutes");
          execMetadata = yield* manager.refreshMetadata;
          execOwnership = [...ownedProcessIds];
          yield* manager.closeIdle(terminal);
        }
        const finalKillSignals = [...process.killSignals];
        if (!process.killed) yield* exitSnapshotTestProcesses(manager, ptyAdapter, [terminal]);
        expect(writesBeforeSample).toEqual([]);
        expect(process.writes).toEqual(["noop\r"]);
        expect(initialOwnership).toEqual(resolves ? [] : [process.pid]);
        expect(initialMetadata).toEqual([
          expect.objectContaining({
            pid: process.pid,
            status: "running",
            hasRunningSubprocess: !resolves,
            ...(!resolves ? { label: startupName } : {}),
          }),
        ]);
        if (resolves) {
          expect(initialKillSignals).toContain("SIGTERM");
          expect(metadataAfterInitialCleanup).toEqual([]);
        } else {
          expect(initialKillSignals).toEqual([]);
          expect(metadataAfterInitialCleanup).toEqual(initialMetadata);
          expect(execOwnership).toEqual([process.pid]);
          expect(execMetadata).toEqual([
            expect.objectContaining({
              pid: process.pid,
              status: "running",
              hasRunningSubprocess: true,
              label: "node",
            }),
          ]);
          expect(finalKillSignals).toEqual([]);
        }
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("closes an idle shell started through a differently named wrapper", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5, {
        shellResolver: () => "/opt/tools/my-shell",
        processTable: Effect.succeed([{ pid: 9000, ppid: 1, name: "zsh" }]),
      }).pipe(Effect.provide(layerWithHostPlatform("linux")));
      yield* manager.open(openInput());
      expect((yield* manager.refreshMetadata)[0]?.hasRunningSubprocess).toBe(false);
      yield* manager.closeIdle({ threadId: "thread-1" });
      expect(ptyAdapter.processes[0]?.killed).toBe(true);
    }),
  );

  it.effect("keeps later input behind the first PTY write after capture completes", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5, {
        shellResolver: () => "/bin/zsh",
        subprocessPollIntervalMs: 60_000,
        processTable: Effect.succeed([{ pid: 9000, ppid: 1, name: "zsh" }]),
      }).pipe(Effect.provide(layerWithHostPlatform("linux")));
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0]!;
      const originalWrite = process.write.bind(process);
      const startLaterWrite = yield* Deferred.make<void>();
      const laterWrite = yield* Deferred.await(startLaterWrite).pipe(
        Effect.andThen(
          manager.write({
            threadId: "thread-1",
            terminalId: DEFAULT_TERMINAL_ID,
            data: "later input\r",
          }),
        ),
        Effect.forkScoped({ startImmediately: true }),
      );
      process.write = (data) => {
        if (data === "first input\r") {
          // Start the next chunk synchronously at the forwarding boundary.
          // It must still queue even though the cached capture has completed.
          Deferred.doneUnsafe(startLaterWrite, Effect.void);
        }
        originalWrite(data);
      };

      yield* manager.write({
        threadId: "thread-1",
        terminalId: DEFAULT_TERMINAL_ID,
        data: "first input\r",
      });
      yield* Fiber.join(laterWrite);
      expect(process.writes).toEqual(["first input\r", "later input\r"]);
    }),
  );

  it.effect.each(["close and reopen", "context-changing open"] as const)(
    "rejects queued input from the original process after %s",
    (operation) =>
      Effect.gen(function* () {
        const captureEntered = yield* Deferred.make<void>();
        const finishCapture = yield* Deferred.make<void>();
        const replacementStarted = yield* Deferred.make<void>();
        const finishReplacement = yield* Deferred.make<void>();
        const resumedInput: Array<() => void> = [];
        let pauseInput = false;
        const defaultDispatcher = (yield* Scheduler.Scheduler).makeDispatcher();
        const inputScheduler: Scheduler.Scheduler = {
          executionMode: "async",
          shouldYield: () => pauseInput,
          makeDispatcher: () => ({
            scheduleTask: (task, priority) => {
              if (pauseInput) resumedInput.push(task);
              else defaultDispatcher.scheduleTask(task, priority);
            },
            flush: () => {},
          }),
        };
        const resumeInput = () => {
          pauseInput = false;
          for (const task of resumedInput.splice(0)) task();
        };
        const ptyAdapter = new FakePtyAdapter();
        const { manager } = yield* createManager(5, {
          ptyAdapter,
          shellResolver: () => "/bin/zsh",
          subprocessPollIntervalMs: 60_000,
          processTable: Effect.gen(function* () {
            yield* Deferred.succeed(captureEntered, undefined);
            yield* Deferred.await(finishCapture);
            return ptyAdapter.processes
              .filter((process) => !process.killed)
              .map(({ pid }) => ({ pid, ppid: 1, name: "zsh" }));
          }),
        }).pipe(Effect.provide(layerWithHostPlatform("linux")));
        yield* manager.open(openInput());
        const original = ptyAdapter.processes[0]!;
        original.exitOnKill = "SIGTERM";
        const write = (data: string) =>
          manager.write({ threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID, data });
        const first = yield* write("first\r").pipe(Effect.forkScoped({ startImmediately: true }));
        yield* Deferred.await(captureEntered);
        yield* TestClock.adjust(0);
        const second = yield* write("stale second\r").pipe(
          Effect.provideService(Scheduler.Scheduler, inputScheduler),
          Effect.result,
          Effect.forkScoped({ startImmediately: true }),
        );
        const third = yield* write("stale third\r").pipe(
          Effect.provideService(Scheduler.Scheduler, inputScheduler),
          Effect.result,
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* TestClock.adjust(0);
        expect(original.writes).toEqual([]);
        expect(second.pollUnsafe()).toBeUndefined();
        expect(third.pollUnsafe()).toBeUndefined();

        const unsubscribe = yield* manager.subscribe((event) =>
          (event.type === "started" || event.type === "restarted") &&
          event.snapshot.pid !== original.pid
            ? Deferred.succeed(replacementStarted, undefined).pipe(
                Effect.andThen(Deferred.await(finishReplacement)),
              )
            : Effect.void,
        );
        yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
        // Hold later writers' Deferred resumptions until the replacement owns
        // the thread lock; lock wakeups need not outrun newly runnable input.
        const replacing = yield* (
          operation === "close and reopen"
            ? manager.close(openInput()).pipe(Effect.andThen(manager.open(openInput())))
            : manager.open(openInput({ env: { TERMINAL_CONTEXT: "replacement" } }))
        ).pipe(Effect.forkScoped({ startImmediately: true }));
        yield* Effect.addFinalizer(() => Effect.sync(resumeInput));
        yield* TestClock.adjust(0);
        expect(replacing.pollUnsafe()).toBeUndefined();
        pauseInput = true;
        yield* Deferred.succeed(finishCapture, undefined);
        yield* Deferred.await(replacementStarted);
        yield* Fiber.join(first);
        const replacement = ptyAdapter.processes[1]!;
        replacement.exitOnKill = "SIGTERM";
        expect(original.killed).toBe(true);
        expect(original.writes).toEqual(["first\r"]);
        expect(replacement.writes).toEqual([]);
        expect(second.pollUnsafe()).toBeUndefined();
        expect(third.pollUnsafe()).toBeUndefined();

        resumeInput();
        yield* TestClock.adjust(0);
        yield* Deferred.succeed(finishReplacement, undefined);
        yield* Fiber.join(replacing);
        const queuedResults = yield* Effect.forEach([second, third], Fiber.join);
        yield* write("fresh input\r");
        yield* exitSnapshotTestProcesses(manager, ptyAdapter, [openInput()]);
        for (const result of queuedResults) {
          expect(result._tag === "Failure" ? result.failure._tag : null).toBe(
            "TerminalNotRunningError",
          );
        }
        expect(replacement.writes).toEqual(["fresh input\r"]);
        expect(original.writes).toEqual(["first\r"]);
        expect(ptyAdapter.processes).toHaveLength(2);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(["deliver", "cancel", "fail"] as const)(
    "preserves three-chunk input order when the queued middle chunk must %s",
    (outcome) =>
      Effect.gen(function* () {
        const captureEntered = yield* Deferred.make<void>();
        const finishCapture = yield* Deferred.make<void>();
        const startThird = yield* Deferred.make<void>();
        const { manager, ptyAdapter } = yield* createManager(5, {
          shellResolver: () => "/bin/zsh",
          subprocessPollIntervalMs: 60_000,
          processTable: Effect.gen(function* () {
            yield* Deferred.succeed(captureEntered, undefined);
            yield* Deferred.await(finishCapture);
            return [{ pid: 9000, ppid: 1, name: "zsh" }];
          }),
        }).pipe(Effect.provide(layerWithHostPlatform("linux")));
        yield* manager.open(openInput());
        const process = ptyAdapter.processes[0]!;
        const originalWrite = process.write.bind(process);
        process.write = (data) => {
          if (outcome === "fail" && data === "middle\r") throw new Error("middle write failed");
          originalWrite(data);
        };
        const write = (data: string) =>
          manager.write({ threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID, data });
        const third = yield* Deferred.await(startThird).pipe(
          Effect.andThen(write("third\r")),
          Effect.forkScoped({ startImmediately: true }),
        );
        const first = yield* write("first\r").pipe(
          // This continuation runs after successful forwarding clears the
          // first-input gate, while the earlier middle request is queued.
          Effect.andThen(Deferred.succeed(startThird, undefined)),
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* Deferred.await(captureEntered);
        const middle = yield* write("middle\r").pipe(
          Effect.result,
          Effect.forkScoped({ startImmediately: true }),
        );
        expect(middle.pollUnsafe()).toBeUndefined();
        if (outcome === "cancel") yield* Fiber.interrupt(middle);
        expect(process.writes).toEqual([]);
        yield* Deferred.succeed(finishCapture, undefined);
        yield* Fiber.join(first);
        if (outcome !== "cancel") {
          expect((yield* Fiber.join(middle))._tag).toBe(
            outcome === "deliver" ? "Success" : "Failure",
          );
        }
        yield* Fiber.join(third);
        expect(process.writes).toEqual(
          outcome === "deliver" ? ["first\r", "middle\r", "third\r"] : ["first\r", "third\r"],
        );
        yield* exitSnapshotTestProcesses(manager, ptyAdapter, [openInput()]);
      }),
  );

  it.effect("keeps forwarded exec active when its writer is canceled before resuming", () =>
    Effect.gen(function* () {
      const captureEntered = yield* Deferred.make<void>();
      const finishCapture = yield* Deferred.make<void>();
      let commandName = "zsh";
      const { manager, ptyAdapter } = yield* createManager(5, {
        shellResolver: () => "/bin/zsh",
        subprocessPollIntervalMs: 60_000,
        processTable: Effect.gen(function* () {
          const name = commandName;
          yield* Deferred.succeed(captureEntered, undefined);
          yield* Deferred.await(finishCapture);
          return [{ pid: 9000, ppid: 1, name }];
        }),
      }).pipe(Effect.provide(layerWithHostPlatform("linux")));
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0]!;
      const originalWrite = process.write.bind(process);
      let interruptWriter = () => {};
      process.write = (data) => {
        originalWrite(data);
        commandName = "node";
        interruptWriter();
      };
      const writing = yield* manager
        .write({ threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID, data: "exec node\r" })
        .pipe(Effect.forkScoped({ startImmediately: true }));
      interruptWriter = () => writing.interruptUnsafe();
      yield* Deferred.await(captureEntered);
      yield* Deferred.succeed(finishCapture, undefined);
      expect(Exit.isFailure(yield* Fiber.await(writing))).toBe(true);
      expect(process.writes).toEqual(["exec node\r"]);

      yield* manager.closeIdle({ threadId: "thread-1" });
      expect(process.killed).toBe(false);
      expect((yield* manager.refreshMetadata)[0]?.hasRunningSubprocess).toBe(true);
    }),
  );

  it.effect.each(["close", "context-changing open"] as const)(
    "freezes wrapper identity while first input and %s overlap",
    (operation) =>
      Effect.gen(function* () {
        const captureEntered = yield* Deferred.make<void>();
        const releaseCapture = yield* Deferred.make<void>();
        const secondStarted = yield* Deferred.make<void>();
        const closeStarted = yield* Deferred.make<void>();
        let commandName = "zsh";
        let snapshotCalls = 0;
        let capturing = false;
        const { manager, ptyAdapter } = yield* createManager(5, {
          shellResolver: () => "/opt/tools/my-shell",
          subprocessPollIntervalMs: 60_000,
          processTable: Effect.gen(function* () {
            snapshotCalls += 1;
            const name = commandName;
            if (capturing) {
              yield* Deferred.succeed(captureEntered, undefined);
              yield* Deferred.await(releaseCapture);
            }
            return [
              { pid: 9000, ppid: 1, name },
              { pid: 9001, ppid: 1, name },
            ];
          }),
        }).pipe(Effect.provide(layerWithHostPlatform("linux")));
        yield* manager.open(openInput());
        const process = ptyAdapter.processes[0]!;
        const originalWrite = process.write.bind(process);
        process.write = (data) => {
          originalWrite(data);
          commandName = "node";
        };
        capturing = true;
        const first = yield* manager
          .write({ threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID, data: "exec node\r" })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(captureEntered);
        const second = yield* Deferred.succeed(secondStarted, undefined).pipe(
          Effect.andThen(
            operation === "close"
              ? manager.write({
                  threadId: "thread-1",
                  terminalId: DEFAULT_TERMINAL_ID,
                  data: "second input\r",
                })
              : Effect.void,
          ),
          Effect.forkScoped,
        );
        yield* Deferred.await(secondStarted);
        const close = yield* Deferred.succeed(closeStarted, undefined).pipe(
          Effect.andThen(
            operation === "close"
              ? manager.closeIdle({ threadId: "thread-1" })
              : manager.open(openInput({ env: { TERMINAL_CONTEXT: "replacement" } })),
          ),
          Effect.forkScoped,
        );
        yield* Deferred.await(closeStarted);
        expect(process.killed).toBe(false);
        expect(process.writes).toEqual([]);
        yield* Deferred.succeed(releaseCapture, undefined);
        yield* Fiber.join(first);
        yield* Fiber.join(second);
        expect(snapshotCalls).toBeLessThanOrEqual(3);
        capturing = false;
        yield* Fiber.join(close);
        expect(process.writes).toEqual(
          operation === "close" ? ["exec node\r", "second input\r"] : ["exec node\r"],
        );
        expect(process.killed).toBe(operation === "context-changing open");
        if (operation === "context-changing open") {
          // Replacement must capture the new shell, rather than retaining old identity.
          commandName = "zsh";
          yield* manager.write({
            threadId: "thread-1",
            terminalId: DEFAULT_TERMINAL_ID,
            data: "exec node\r",
          });
          commandName = "node";
          yield* manager.closeIdle({ threadId: "thread-1" });
          expect(ptyAdapter.processes[1]?.killed).toBe(false);
          expect(ptyAdapter.processes[1]?.writes).toEqual(["exec node\r"]);
        }
      }),
  );

  it.effect.each(["native", "fallback"] as const)(
    "skips reserved first input when %s idle cleanup queues before its writer",
    (source) =>
      Effect.gen(function* () {
        const holderEntered = yield* Deferred.make<void>();
        const releaseHolder = yield* Deferred.make<void>();
        const captureEntered = yield* Deferred.make<void>();
        const releaseCapture = yield* Deferred.make<void>();
        let holdNextHistoryWrite = false;
        const fs = yield* FileSystem.FileSystem;
        const holderFileSystem = {
          ...fs,
          writeFileString: () =>
            Effect.gen(function* () {
              if (holdNextHistoryWrite) {
                holdNextHistoryWrite = false;
                yield* Deferred.succeed(holderEntered, undefined);
                yield* Deferred.await(releaseHolder);
              }
            }),
        };
        let pauseCleanup = false;
        const resumedCleanup: Array<() => void> = [];
        const defaultDispatcher = (yield* Scheduler.Scheduler).makeDispatcher();
        const cleanupScheduler: Scheduler.Scheduler = {
          executionMode: "async",
          shouldYield: () => pauseCleanup,
          makeDispatcher: () => ({
            scheduleTask: (task, priority) => {
              if (pauseCleanup) resumedCleanup.push(task);
              else defaultDispatcher.scheduleTask(task, priority);
            },
            flush: () => {},
          }),
        };
        const resumeCleanup = () => {
          pauseCleanup = false;
          for (const task of resumedCleanup.splice(0)) task();
        };
        yield* Effect.addFinalizer(() => Effect.sync(resumeCleanup));
        const ptyAdapter = new FakePtyAdapter();
        let holdNextSnapshot = true;
        let ownershipReleases = 0;
        const processTable = Effect.gen(function* () {
          if (holdNextSnapshot) {
            holdNextSnapshot = false;
            yield* Deferred.succeed(captureEntered, undefined);
            yield* Deferred.await(releaseCapture);
          }
          return [{ pid: 9000, ppid: 1, name: "zsh" }];
        });
        const { manager } = yield* createSnapshotBoundaryManager(source, ptyAdapter, processTable, {
          shellResolver: () => "/bin/zsh",
          unregisterTerminal: () =>
            Effect.sync(() => {
              ownershipReleases += 1;
            }),
        }).pipe(Effect.provideService(FileSystem.FileSystem, holderFileSystem));
        yield* TestClock.adjust(0);
        const terminal = openInput();
        yield* manager.open(terminal);
        const process = ptyAdapter.processes[0]!;
        process.exitOnKill = "SIGTERM";
        holdNextHistoryWrite = true;
        const holder = yield* manager.clear(terminal).pipe(Effect.forkScoped);
        yield* Deferred.await(holderEntered);
        const closing = yield* manager
          .closeIdle(terminal)
          .pipe(
            Effect.provideService(Scheduler.Scheduler, cleanupScheduler),
            Effect.forkScoped({ startImmediately: true }),
          );
        const writing = yield* manager
          .write({ ...terminal, data: "noop\r" })
          .pipe(Effect.forkScoped({ startImmediately: true }));
        yield* Deferred.await(captureEntered);
        yield* TestClock.adjust(0);
        yield* Deferred.succeed(releaseHolder, undefined);
        yield* Fiber.join(holder);
        yield* TestClock.adjust(0);
        // Cleanup was queued first, so its candidate capture happens after
        // reservation but before forwarding. Hold its scan resumption until
        // the writer has also released its pending-input reservation.
        pauseCleanup = true;
        yield* Deferred.succeed(releaseCapture, undefined);
        yield* Fiber.join(writing);
        resumeCleanup();
        yield* Fiber.join(closing);
        const staleKillSignals = [...process.killSignals];
        const staleOwnershipReleases = ownershipReleases;
        const metadataAfterQueuedCleanup = yield* readIdleInspectionMetadata(manager);
        // The submitted no-op is now idle; skipping one reserved candidate
        // must not keep the shell immune to a later cleanup.
        yield* manager.closeIdle(terminal);
        yield* TestClock.adjust("1 millis");
        const metadataAfterFreshCleanup = yield* readIdleInspectionMetadata(manager);
        const freshKillSignals = [...process.killSignals];
        if (metadataAfterFreshCleanup.some(({ status }) => status === "running")) {
          yield* exitSnapshotTestProcesses(manager, ptyAdapter, [terminal]);
        }
        expect(process.writes).toEqual(["noop\r"]);
        expect(staleKillSignals).toEqual([]);
        expect(staleOwnershipReleases).toBe(0);
        expect(metadataAfterQueuedCleanup).toEqual([
          expect.objectContaining({ pid: process.pid, status: "running" }),
        ]);
        expect(freshKillSignals).toContain("SIGTERM");
        expect(metadataAfterFreshCleanup).toEqual([]);
        expect(ptyAdapter.spawnInputs).toHaveLength(1);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(["deliver", "cancel", "fail"] as const)(
    "protects first input queued behind idle cleanup and releases pending input after %s",
    (outcome) =>
      Effect.gen(function* () {
        const inspectionEntered = yield* Deferred.make<void>();
        const finishInspection = yield* Deferred.make<void>();
        let checking = false;
        const { manager, ptyAdapter } = yield* createManager(5, {
          shellResolver: () => "/bin/zsh",
          subprocessPollIntervalMs: 60_000,
          processKillGraceMs: 0,
          processTable: Effect.gen(function* () {
            if (checking) {
              yield* Deferred.succeed(inspectionEntered, undefined);
              yield* Deferred.await(finishInspection);
            }
            return [{ pid: 9000, ppid: 1, name: "zsh" }];
          }),
        }).pipe(Effect.provide(layerWithHostPlatform("linux")));
        yield* manager.open(openInput());
        const process = ptyAdapter.processes[0]!;
        process.exitOnKill = "SIGTERM";
        if (outcome === "fail") process.writeFailure = new Error("write failed");
        checking = true;
        const closing = yield* manager
          .closeIdle({ threadId: "thread-1" })
          .pipe(Effect.forkScoped({ startImmediately: true }));
        yield* Deferred.await(inspectionEntered);
        const writing = yield* manager
          .write({ threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID, data: "command\r" })
          .pipe(Effect.result, Effect.forkScoped({ startImmediately: true }));
        expect(writing.pollUnsafe()).toBeUndefined();
        if (outcome === "cancel") yield* Fiber.interrupt(writing);
        checking = false;
        yield* Deferred.succeed(finishInspection, undefined);
        yield* Fiber.join(closing);
        if (outcome !== "cancel") {
          expect((yield* Fiber.join(writing))._tag).toBe(
            outcome === "deliver" ? "Success" : "Failure",
          );
        }
        expect(process.killed).toBe(false);
        expect(process.writes).toEqual(outcome === "deliver" ? ["command\r"] : []);
        // Failed/canceled requests must not leave a permanent cleanup blocker.
        yield* manager.closeIdle({ threadId: "thread-1" });
        expect(process.killed).toBe(true);
      }),
  );

  it.effect(
    "bounds first input when the process monitor stalls without adopting the later exec",
    () =>
      Effect.gen(function* () {
        const captureEntered = yield* Deferred.make<void>();
        const stalledMonitor = yield* Deferred.make<void>();
        const ownedProcessIds = yield* Deferred.make<ReadonlyArray<number>>();
        const exited = yield* Deferred.make<void>();
        let stalled = true;
        const { manager, ptyAdapter } = yield* createManager(5, {
          shellResolver: () => "/bin/zsh",
          subprocessPollIntervalMs: 60_000,
          processTable: Effect.gen(function* () {
            if (stalled) {
              yield* Deferred.succeed(captureEntered, undefined);
              yield* Deferred.await(stalledMonitor);
            }
            return [{ pid: 9000, ppid: 1, name: "node" }];
          }),
          registerTerminalProcesses: ({ processIds }) =>
            processIds.length > 0
              ? Deferred.succeed(ownedProcessIds, processIds).pipe(Effect.asVoid)
              : Effect.void,
        }).pipe(Effect.provide(layerWithHostPlatform("linux")));
        const unsubscribe = yield* manager.subscribe((event) =>
          event.type === "exited"
            ? Deferred.succeed(exited, undefined).pipe(Effect.asVoid)
            : Effect.void,
        );
        yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
        yield* manager.open(openInput());
        const process = ptyAdapter.processes[0]!;
        process.exitOnKill = "SIGTERM";
        const writing = yield* manager
          .write({ threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID, data: "exec node\r" })
          .pipe(Effect.forkScoped({ startImmediately: true }));
        yield* Deferred.await(captureEntered);
        expect(process.writes).toEqual([]);
        yield* TestClock.adjust("100 millis");
        yield* Fiber.join(writing);
        expect(process.writes).toEqual(["exec node\r"]);
        stalled = false;
        yield* Deferred.succeed(stalledMonitor, undefined);
        yield* manager.closeIdle({ threadId: "thread-1" });
        expect(process.killed).toBe(false);
        yield* TestClock.adjust("60 seconds");
        expect(yield* Deferred.await(ownedProcessIds)).toEqual([9000]);
        process.emitExit({ exitCode: 0, signal: null });
        yield* Deferred.await(exited);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("keeps Windows root detection based on child processes", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5, {
        shellResolver: () => "pwsh.exe",
        subprocessPollIntervalMs: 60_000,
        processTable: Effect.succeed([
          { pid: 9000, ppid: 1, name: "node.exe" },
          { pid: 9001, ppid: 1, name: "pwsh.exe" },
          { pid: 100, ppid: 9001, name: "node.exe" },
        ]),
      }).pipe(Effect.provide(layerWithHostPlatform("win32")));
      yield* manager.open(openInput({ terminalId: "root" }));
      yield* manager.open(openInput({ terminalId: "child" }));

      yield* manager.closeIdle({ threadId: "thread-1" });

      expect(ptyAdapter.processes.map((process) => process.killed)).toEqual([true, false]);
    }),
  );

  it.effect("keeps terminals that get input or output while closeIdle checks them", () =>
    Effect.gen(function* () {
      const ptyAdapter = new FakePtyAdapter();
      let duringCheck: (pid: number) => Effect.Effect<void> = () => Effect.void;
      const { manager } = yield* createManager(5, {
        ptyAdapter,
        subprocessPollIntervalMs: 60_000,
        subprocessInspector: (pid) =>
          duringCheck(pid).pipe(
            Effect.as({ hasRunningSubprocess: false, childCommand: null, processIds: [] }),
          ),
      });
      const outputSeen = yield* Deferred.make<void>();
      const unsubscribeOutput = yield* manager.subscribe((event) =>
        event.type === "output"
          ? Deferred.succeed(outputSeen, undefined).pipe(Effect.asVoid)
          : Effect.void,
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribeOutput));
      yield* manager.open(openInput({ terminalId: "typed" }));
      yield* manager.open(openInput({ terminalId: "echoed" }));
      const [typed, echoed] = ptyAdapter.processes;
      duringCheck = (pid) =>
        pid === typed!.pid
          ? manager
              .write({ threadId: "thread-1", terminalId: "typed", data: "make build\r" })
              .pipe(Effect.orDie)
          : Effect.gen(function* () {
              echoed!.emitData("make build\r\n");
              yield* Deferred.await(outputSeen);
            }).pipe(Effect.orDie);

      yield* manager.closeIdle({ threadId: "thread-1" });

      expect(ptyAdapter.processes.map((process) => process.killed)).toEqual([false, false]);
    }),
  );

  it.effect.each([
    ["zsh", "\r\x1b[0m\x1b[27m\x1b[24m\x1b[J% \x1b[K", "\x1b[?1h\x1b=\x1b[?2004h"],
    ["bash", "\x1b[?2004h", "$ "],
    ["bash with a colored prompt", "\x1b[?2004h\x1b[0", "m$ "],
    ["bash with a window title", "\x1b[?2004h\x1b]0;~", "\x07$ "],
  ] as const)(
    "closes a successful %s setup shell whose prompt redraw ends in a separate write",
    ([, firstWrite, lastWrite]) =>
      Effect.gen(function* () {
        // An idle check that starts before the last write sees it arrive during the check.
        let duringCheck: Effect.Effect<void> = Effect.void;
        const { manager, ptyAdapter, baseDir } = yield* createManager(5, {
          shellResolver: () => "/bin/zsh",
          subprocessPollIntervalMs: 60_000,
          subprocessInspector: () =>
            Effect.suspend(() => duringCheck).pipe(
              Effect.as({ hasRunningSubprocess: false, childCommand: null, processIds: [] }),
            ),
        }).pipe(Effect.provide(layerWithHostPlatform("linux")));
        const written = yield* Deferred.make<void>();
        const redrawSeen = yield* Deferred.make<void>();
        const unsubscribe = yield* manager.subscribe((event) =>
          event.type === "output" && event.data === lastWrite
            ? Deferred.succeed(redrawSeen, undefined).pipe(Effect.asVoid)
            : Effect.void,
        );
        yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
        const runner = yield* ProjectSetupScriptRunner.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(
                TerminalManager.TerminalManager,
                TerminalManager.TerminalManager.of({
                  ...manager,
                  write: (input) =>
                    manager
                      .write(input)
                      .pipe(Effect.tap(() => Deferred.succeed(written, undefined))),
                }),
              ),
              WorkspaceAcquisitionTestkit.layer,
              Layer.mock(UpdateDrainAdmission.UpdateDrainAdmission)({
                admit: (_kind, effect) => effect,
              }),
              Layer.mock(ProjectService.ProjectService)({}),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getThreadShell: () => Effect.succeed(null),
              }),
              ServerSettings.layerTest(),
            ),
          ),
        );
        const result = yield* runner.runForThread({
          threadId: "thread-1",
          worktreePath: baseDir,
          project: {
            id: ProjectId.make("project-setup"),
            workspaceRoot: baseDir,
            scripts: [
              {
                id: "setup",
                name: "Setup",
                command: "echo setup-ready",
                icon: "play",
                runOnWorktreeCreate: true,
              },
            ],
          },
          observeCompletion: {},
        });
        if (result.status !== "started" || !result.completion) {
          return yield* Effect.die("setup did not start an observed run");
        }
        const shell = ptyAdapter.processes[0]!;
        shell.onKill = () => shell.emitExit({ exitCode: 0, signal: 0 });
        shell.emitData(`${firstWrite}${lastWrite}`);
        yield* Deferred.await(written);
        const sentinel = String(shell.writes[0]).match(/__T3_SETUP_DONE___[a-f0-9]+:/)?.[0];
        let redrawEnded = false;
        const endRedraw = Effect.suspend(() => {
          if (redrawEnded) return Effect.void;
          redrawEnded = true;
          shell.emitData(lastWrite);
          return Deferred.await(redrawSeen);
        });
        duringCheck = endRedraw;
        shell.emitData(`\x1b[?2004l\r\n\r\n${sentinel}0\r\n`);
        shell.emitData(firstWrite);
        const done = yield* result.completion.pipe(Effect.forkChild({ startImmediately: true }));
        yield* TestClock.adjust("500 millis");
        yield* endRedraw;
        // Closing flushes history, which waits out its debounce; this stays inside the 1 s prompt wait.
        yield* TestClock.adjust("250 millis");

        expect(yield* Fiber.join(done)).toMatchObject({ exitCode: 0 });
        expect(shell.killed).toBe(true);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("caps incrementally appended history without losing partial or empty lines", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(3);
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0];
      expect(process).toBeDefined();
      if (!process) return;

      process.emitData("line1\n");
      process.emitData("\n");
      process.emitData("line3");
      process.emitData("-continued\nline4");
      yield* manager.close({ threadId: "thread-1" });

      const reopened = yield* manager.open(openInput());
      expect(reopened.history).toBe("\nline3-continued\nline4");
    }),
  );

  it.effect("bounds persisted and attached history without truncating live output", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter, logsDir } = yield* createManager(5, { historyByteLimit: 10 });
      const attachEvents = yield* Ref.make<ReadonlyArray<TerminalAttachStreamEvent>>([]);
      const unsubscribe = yield* manager.attachStream(openInput(), (event) =>
        Ref.update(attachEvents, (events) => [...events, event]),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      const writes = ["a".repeat(32), "😀\rEND"];
      const process = ptyAdapter.processes[0]!;
      for (const text of writes) process.emitData(text);
      yield* manager.close({ threadId: "thread-1" });
      expect(yield* readFileString(yield* historyLogPath(logsDir))).toBe("aa😀\rEND");

      const reopened = yield* manager.open(openInput());
      const events = yield* Ref.get(attachEvents);
      expect(events.filter((event) => event.type === "output").map((event) => event.data)).toEqual(
        writes,
      );
      const snapshot = events.filter((event) => event.type === "snapshot").at(-1)?.snapshot;
      expect(snapshot?.history).toBe("aa😀\rEND");
      expect(snapshot?.sequence).toBe(reopened.sequence);
    }),
  );

  it.effect("clears a terminal that keeps printing while its history is saved", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      let printWhileSaving = Effect.void;
      const printing = FileSystem.FileSystem.of({
        ...fs,
        writeFileString: (filePath, data, options) =>
          printWhileSaving.pipe(Effect.andThen(fs.writeFileString(filePath, data, options))),
      });
      const { manager, ptyAdapter, getEvents } = yield* createManager().pipe(
        Effect.provideService(FileSystem.FileSystem, printing),
      );
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0]!;
      // Each save sees fresh output, so the history worker never goes idle.
      printWhileSaving = Effect.gen(function* () {
        const printed = yield* Deferred.make<void>();
        const unsubscribe = yield* manager.subscribe((event) =>
          event.type === "output" ? Deferred.succeed(printed, undefined) : Effect.void,
        );
        process.emitData("tick\n");
        yield* Deferred.await(printed);
        unsubscribe();
      });

      yield* manager.clear({ threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID });

      expect((yield* getEvents).map((event) => event.type)).toContain("cleared");
    }),
  );

  it.effect("restores a log tail that starts inside a control sequence without its remainder", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      for (const [persisted, restored] of [
        ["\u001b]0;x\u0007ABCD", "ABCD"],
        ["名\u001b]0;名\u0007ABCD", "ABCD"],
        ["\u001b]0;x\u0007\u001b[31mABCD", "ABCD"],
      ] as const) {
        const { manager, logsDir } = yield* createManager(5, { historyByteLimit: 8 });
        const path = yield* historyLogPath(logsDir);
        yield* fs.makeDirectory(logsDir, { recursive: true });
        yield* fs.writeFileString(path, persisted);
        expect((yield* manager.open(openInput())).history).toBe(restored);
        expect(yield* fs.readFileString(path)).toBe(restored);
      }
    }),
  );

  it.effect("persists small terminal updates without rewriting the retained history", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const writes = yield* Queue.unbounded<number>();
      const maxBytes = 64 * 1024;
      const { manager, ptyAdapter, logsDir } = yield* createManager(5_000, {
        historyByteLimit: maxBytes,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          writeFileString: (path, data, options) =>
            fs
              .writeFileString(path, data, options)
              .pipe(
                Effect.tap(() =>
                  data.length > 0 ? Queue.offer(writes, Buffer.byteLength(data)) : Effect.void,
                ),
              ),
        }),
      );
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0]!;
      process.emitData("a".repeat(maxBytes));
      let written = yield* Queue.take(writes);
      for (let index = 0; index < 16; index += 1) {
        process.emitData("b".repeat(1024));
        written += yield* Queue.take(writes);
      }
      expect(written).toBeLessThan(maxBytes * 2);
      const expected = "a".repeat(maxBytes - 16 * 1024) + "b".repeat(16 * 1024);
      const persisted = yield* fs.readFileString(yield* historyLogPath(logsDir));
      expect(Buffer.byteLength(persisted)).toBe(maxBytes + 16 * 1024);
      for (const failure of [undefined, "write", "rename"] as const) {
        let failed = false;
        const fail = () => {
          failed = true;
          return Effect.fail(
            PlatformError.systemError({
              _tag: "Unknown",
              module: "FileSystem",
              method: failure === "write" ? "writeFileString" : "rename",
              cause: { code: "ENOSPC" },
            }),
          );
        };
        const recovered = yield* createManager(5_000, { historyByteLimit: maxBytes }).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            writeFileString: (file, data, options) =>
              failure === "write" && !failed && data === expected
                ? fs.writeFileString(file, "partial", options).pipe(Effect.andThen(fail))
                : fs.writeFileString(file, data, options),
            rename: (from, to) => (failure === "rename" && !failed ? fail() : fs.rename(from, to)),
          }),
        );
        const recoveredPath = yield* historyLogPath(recovered.logsDir);
        yield* fs.makeDirectory(recovered.logsDir, { recursive: true });
        yield* fs.writeFileString(recoveredPath, persisted);
        const snapshot = yield* recovered.manager.open(openInput());
        expect(snapshot.status).toBe("running");
        expect(snapshot.history).toBe(expected);
        expect(failed).toBe(failure !== undefined);
        expect(yield* fs.readFileString(recoveredPath)).toBe(
          failure === undefined ? expected : persisted,
        );
        expect(yield* fs.readDirectory(recovered.logsDir)).toHaveLength(1);
      }
      yield* manager.close({ threadId: "thread-1" });
      expect((yield* manager.open(openInput())).history).toBe(expected);
      expect(yield* fs.readFileString(yield* historyLogPath(logsDir))).toBe(expected);
    }),
  );

  it.effect("rewrites history after an append fails partway through", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const writes = yield* Queue.unbounded<void>();
      let failAppend = false;
      const { manager, ptyAdapter, logsDir } = yield* createManager().pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          writeFileString: (path, data, options) => {
            if (options?.flag === "a" && failAppend) {
              failAppend = false;
              return fs.writeFileString(path, data.slice(0, 1), options).pipe(
                // The file cannot also be a parent directory: fail after the partial append.
                Effect.andThen(fs.writeFileString(`${path}/missing`, data)),
                Effect.ensuring(Queue.offer(writes, undefined)),
              );
            }
            return fs
              .writeFileString(path, data, options)
              .pipe(
                Effect.tap(() => (data.length > 0 ? Queue.offer(writes, undefined) : Effect.void)),
              );
          },
        }),
      );
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0]!;
      process.emitData("start:");
      yield* Queue.take(writes);
      failAppend = true;
      process.emitData("middle");
      yield* Queue.take(writes);
      expect(failAppend).toBe(false);
      process.emitData(":end");
      yield* Queue.take(writes);
      expect(yield* fs.readFileString(yield* historyLogPath(logsDir))).toBe("start:middle:end");
      yield* manager.close({ threadId: "thread-1" });
    }),
  );

  it.effect("releases delivered output while the process queue stays busy", () =>
    Effect.gen(function* () {
      // Observe retained payloads, since delivery and bounded history alone cannot detect a leak.
      let readState: Effect.Effect<unknown> = Effect.void;
      const makeRef = vi.mocked(SynchronizedRef.make).getMockImplementation()!;
      using _capture = vi.spyOn(SynchronizedRef, "make").mockImplementation(<A>(value: A) =>
        makeRef(value).pipe(
          Effect.tap((ref) =>
            Effect.sync(() => {
              if (typeof value === "object" && value !== null && "sessions" in value) {
                readState = SynchronizedRef.get(ref);
              }
            }),
          ),
        ),
      );
      const { manager, ptyAdapter } = yield* createManager(5, { historyByteLimit: 1024 });
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0]!;
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const measured = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      const drained = yield* Deferred.make<void>();
      yield* Effect.addFinalizer(() => Deferred.succeed(finish, undefined));
      yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined));
      const chunkBytes = 64 * 1024;
      const chunkCount = 256;
      let delivered = 0;
      const unsubscribe = yield* manager.subscribe((event) =>
        Effect.gen(function* () {
          if (event.type !== "output") return;
          delivered += 1;
          expect(event.data).toBe(
            delivered === 1
              ? "start"
              : (delivered === 2
                  ? "queued-a"
                  : delivered === 3
                    ? "queued-b"
                    : `${delivered - 3}`
                ).padEnd(chunkBytes, "x"),
          );
          if (delivered === 1) {
            yield* Deferred.succeed(entered, undefined);
            yield* Deferred.await(release);
          }
          if (delivered === chunkCount) {
            yield* Deferred.succeed(measured, undefined);
            yield* Deferred.await(finish);
          } else if (delivered < chunkCount) {
            process.emitData(`${delivered}`.padEnd(chunkBytes, "x"));
          } else if (delivered === chunkCount + 2) {
            yield* Deferred.succeed(drained, undefined);
          }
        }),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      process.emitData("start");
      yield* Deferred.await(entered);
      process.emitData("queued-a".padEnd(chunkBytes, "x"));
      process.emitData("queued-b".padEnd(chunkBytes, "x"));
      yield* Deferred.succeed(release, undefined);
      yield* Deferred.await(measured);

      const state = (yield* readState) as {
        sessions: ReadonlyMap<
          string,
          { pendingProcessEvents: ReadonlyArray<{ data?: string } | undefined> }
        >;
      };
      const retained = [...state.sessions.values()].flatMap(
        (session) => session.pendingProcessEvents,
      );
      const retainedBytes = retained.reduce(
        (bytes, event) => bytes + (event?.data?.length ?? 0),
        0,
      );
      expect(delivered).toBe(chunkCount);
      expect(retainedBytes).toBeLessThanOrEqual(2 * chunkBytes);
      expect(retained.length).toBeLessThanOrEqual(4);
      yield* Deferred.succeed(finish, undefined);
      yield* Deferred.await(drained);
    }),
  );

  it.effect("retains plain Unicode and control characters around a split query", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0]!;
      // Mojibake like "â€\u009d" (for ”) carries C1 code points that libghostty prints as text.
      const before = "café\t界🙂\u0007\u009c\u0085 â€\u009d Ð\u0090 \u009e\u009f\u009b6n";
      const after = "e\u0301\r\n";

      process.emitData(before);
      process.emitData("\u001b[5");
      process.emitData(`n${after}`);
      yield* manager.close({ threadId: "thread-1" });

      expect((yield* manager.open(openInput())).history).toBe(before + after);
    }),
  );

  it.effect("flushes pending terminal output before reading persisted history", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0];
      expect(process).toBeDefined();
      if (!process) return;

      process.emitData("fresh output\n");
      assert.equal(
        yield* manager.history({ threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID }),
        "fresh output\n",
      );
    }),
  );

  it.effect("strips replay-unsafe terminal query and reply sequences from persisted history", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0];
      expect(process).toBeDefined();
      if (!process) return;

      process.emitData("prompt ");
      process.emitData("\u001b[32mok\u001b[0m ");
      process.emitData("\u001b]11;rgb:ffff/ffff/ffff\u0007");
      process.emitData("\u001b]777;T3ActionEvent;run-1;token;payload\u0007");
      process.emitData("\u001b[1;1R");
      process.emitData("done\n");

      yield* manager.close({ threadId: "thread-1" });

      const reopened = yield* manager.open(openInput());
      expect(reopened.history.startsWith("prompt \u001b[32mok\u001b[0m done\n")).toBe(true);
    }),
  );

  it.effect("strips replayable CSI, DCS and OSC traffic while preserving setters", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0];
      expect(process).toBeDefined();
      if (!process) return;

      process.emitData("prompt ");
      process.emitData("\u001b[?2026$p\u001b[?2026;2$y\u001b[>q\u001b[?u\u001b[?31u");
      process.emitData("\u001b[=c\u001b[=0c\u001bZ");
      process.emitData("\u001bP$q m\u001b\\\u001bP1$r0m\u001b\\");
      process.emitData("\u001bP+q544e\u001b\\\u001bP1+r544e=1b\u001b\\");
      // BEL is DCS payload, not a terminator: only ST ends the string.
      process.emitData("\u001bP$qm\u0007hidden\u001b\\\u001bP+q544e\u0007hidden\u001b\\");
      process.emitData('\u001b[!p\u001b["p\u001b[4 q\u001b[u');
      process.emitData("\u001b]11;rgb:44/55/66\u0007\u001b]12;rgb:A/BC/def\u001b\\");
      process.emitData("\u001b]11;rgb:ffff/ffff/ffff\u0007\u001b]10;rgb:1/2/3\n;?\u0007");
      // Ghostty sets a colour beside a query, skips an LF, an empty field and a last index with no
      // colour in an OSC, and runs an OSC that CAN ends or that the next ESC cuts short.
      process.emitData("\u001b]4;1;red;2;?\u0007\u001b]0;t\u001b]\n4;1;?;;2;?;3\u0018\u001b]4;3;?");
      process.emitData("\u001b]0;x\u001b\u001b[?2026$p");
      // A long setter split across chunks is kept whole.
      process.emitData(`\u001b[${"0".repeat(5000)}`);
      process.emitData("31mX");
      process.emitData("done\n");

      yield* manager.close({ threadId: "thread-1" });

      const reopened = yield* manager.open(openInput());
      expect(
        reopened.history.startsWith(
          'prompt \u001b[!p\u001b["p\u001b[4 q\u001b[u' +
            "\u001b]11;rgb:44/55/66\u0007\u001b]12;rgb:A/BC/def\u001b\\" +
            "\u001b]4;1;red;2;?\u0007\u001b]0;t\u001b\\\u001b]4;3;?\u001b]0;x\u001b" +
            `\u001b[${"0".repeat(5000)}31mXdone\n`,
        ),
      ).toBe(true);
    }),
  );

  // Ghostty executes 0x00-0x0F inside a CSI and ignores DEL and 0x10-0x1F; none change the query.
  it.effect.each([
    { name: "NUL in DA", data: "A\u001b[0\u0000cB", history: "AB" },
    { name: "DEL in DA", data: "A\u001b[0\u007fcB", history: "AB" },
    { name: "NUL in DECRQM", data: "A\u001b[?2026\u0000$pB", history: "AB" },
    { name: "CR in DSR", data: "AB\u001b[5\rnC", history: "AB\rC" },
    { name: "DLE in DSR", data: "AB\u001b[5\u0010nC", history: "ABC" },
    // Ghostty reads non-ASCII there as UTF-8 bytes: it drops é and runs 0x80-0x9F as C1 controls.
    { name: "é in DA", data: "A\u001b[0écB", history: "AB" },
    { name: "DECID byte in a CSI", data: "A\u001b[嚠B", history: "A\ufffdB" },
    {
      name: "C1 DCS then C1 CSI in DSR",
      data: "A\u001b[\u0090\u009b6nB",
      history: "A\u001bP\u009cB",
    },
    { name: "ESC in DSR", data: "A\u001b[5\u001b[6nB", history: "AB" },
  ])(
    "strips a query with an embedded control but keeps what the terminal ran ($name)",
    ({ data, history }) =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager();
        yield* manager.open(openInput());
        ptyAdapter.processes[0]!.emitData(data);
        yield* manager.close({ threadId: "thread-1" });

        const reopened = yield* manager.open(openInput());
        const restored = reopened.history.replaceAll("\u0000", "");
        expect(restored.split("\u001b[?1049h")[0]).toBe(history);
      }),
  );

  // Ghostty aborts a CSI at a non-ASCII code point and prints it and what follows.
  it.effect("keeps a CSI interrupted by non-ASCII text in history", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      yield* manager.open(openInput());
      ptyAdapter.processes[0]!.emitData("A\u001b[界nB");
      yield* manager.close({ threadId: "thread-1" });

      const reopened = yield* manager.open(openInput());
      expect(reopened.history.split("\u001b[?1049h")[0]).toBe("A\u001b[界nB");
    }),
  );

  it.effect.each([
    { name: "OSC", sequence: "\u001b]0;unfinished" },
    { name: "DCS", sequence: "\u001bPunfinished" },
    { name: "PM", sequence: "\u001b^unfinished" },
    { name: "APC", sequence: "\u001b_unfinished" },
    { name: "CSI", sequence: "\u001b[5" },
  ])("keeps output after a cancelled $name sequence in history", ({ sequence }) =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(10);
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0]!;
      // A new escape sequence also aborts one, as in xterm.js; keep it last so CAN cannot end it.
      for (const cancel of ["\u0018", "\u001a", "\u001b[0m"]) {
        process.emitData(sequence);
        process.emitData(cancel);
        process.emitData("next line\n");
        process.emitData(`${sequence}${cancel}next line\n`);
      }
      yield* manager.close({ threadId: "thread-1" });

      const reopened = yield* manager.open(openInput());
      expect(reopened.history.match(/next line/g)).toHaveLength(6);
    }),
  );

  it.effect("handles CSI and DCS query sequences split across output chunks", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0];
      expect(process).toBeDefined();
      if (!process) return;

      process.emitData("before ");
      process.emitData("\u001b[?2026$");
      process.emitData("pafter ");
      process.emitData("\u001bP$q ");
      process.emitData("m\u001b");
      process.emitData("\\after ");
      process.emitData("\u001b[?3");
      process.emitData("1uafter ");
      process.emitData("\u001bP+q544e");
      process.emitData("\u001b\\after\n");

      yield* manager.close({ threadId: "thread-1" });

      const reopened = yield* manager.open(openInput());
      assert.equal(reopened.history, "before after after after after\n");
    }),
  );

  it.effect("keeps a decoded U+009C inside a stripped OSC query out of history", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0]!;
      // libghostty receives UTF-8 (c2 9c), which is OSC payload; only ESC \ ends this string.
      process.emitData("A\u001b]11;?\u009cHIDDEN\u001b\\B\n");
      // A DCS string does end at U+009C there, so the text after it stays visible.
      process.emitData("C\u001bP$qm\u009cSHOWN\u001b\\D\n");
      yield* manager.close({ threadId: "thread-1" });

      expect((yield* manager.open(openInput())).history).toMatch(/^AB\nCSHOWN\u001b\\D\n/);
    }),
  );

  it.effect("starts a snapshot inside the sequence the terminal has not finished", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter, logsDir } = yield* createManager();
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0]!;
      const outputs = yield* Queue.unbounded<void>();
      const unsubscribe = yield* manager.subscribe((event) =>
        event.type === "output" ? Queue.offer(outputs, undefined).pipe(Effect.asVoid) : Effect.void,
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      const historyAfter = Effect.fnUntraced(function* (data: string) {
        process.emitData(data);
        yield* Queue.take(outputs);
        return (yield* manager.open(openInput())).history;
      });

      expect(yield* historyAfter("A\u001b]0;ti")).toBe("A\u001b]0;ti");
      // A long string would push history out of the client's budget, so its payload is left out.
      expect(yield* historyAfter("x".repeat(4_096))).toBe("A\u001b]");
      // Past the limit only the introducer is left to replay.
      expect(yield* historyAfter("x".repeat(DEFAULT_MAX_TERMINAL_BUFFER_BYTES))).toBe(
        "A\u001b\\\u001b]",
      );
      expect(yield* historyAfter("\u0007B")).toBe("A\u001b\\B");

      // Saved history has no live output to finish the sequence.
      process.emitData("\u001b]0;open");
      yield* Queue.take(outputs);
      yield* manager.close({ threadId: "thread-1" });
      expect(yield* readFileString(yield* historyLogPath(logsDir))).toBe("A\u001b\\B");
    }),
  );

  it.effect.each([
    { name: "NUL padding", body: "31" + "\u0000".repeat(4_096) + "\r", replay: "31\r" },
    { name: "DEL padding", body: "31" + "\u007f".repeat(4_096) + "\r", replay: "31\r" },
    { name: "non-ASCII padding", body: "31" + "é".repeat(4_096) + "\r", replay: "31\r" },
    { name: "over-budget parameters", body: "1".repeat(5_000) + "\r", replay: "\r" },
    {
      name: "parameters filling the budget",
      body: "1".repeat(4_094) + "\r",
      replay: "1".repeat(4_094),
    },
    { name: "repeated carriage returns", body: "31" + "\r".repeat(4_094), replay: "31\r" },
    {
      name: "over-budget line feeds",
      body: "31" + "\n".repeat(4_094),
      replay: "31" + "\n".repeat(4_092),
    },
  ])("replays an unfinished CSI with $name on attach", ({ body, replay }) =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const input = openInput();
      const live = yield* Stream.toPull(manager.attachOutputStream(input, "live"));
      yield* live;
      const process = ptyAdapter.processes[0]!;
      process.emitData("prompt\u001b[" + body);
      yield* live;

      const joining = yield* Stream.toPull(manager.attachOutputStream(input, "joining"));
      const [event] = yield* joining;
      if (event?.type !== "snapshot") throw new Error("Expected a terminal snapshot");
      process.emitData("mX");
      const [output] = yield* joining;
      if (output?.type !== "output") throw new Error("Expected live terminal output");

      expect(event.snapshot.history + output.data).toBe("prompt\u001b[" + replay + "mX");
    }),
  );

  it.effect("preserves large chunked OSC 52 and DCS strings across reopen", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter, logsDir } = yield* createManager();
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0]!;
      const outputSeen = yield* Deferred.make<void>();
      const unsubscribe = yield* manager.subscribe((event) =>
        event.type === "output" && event.data === "done\n"
          ? Deferred.succeed(outputSeen, undefined).pipe(Effect.asVoid)
          : Effect.void,
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      const sequences = [
        { prefix: `\u001b]52;c;${"YWJj".repeat(16_384)}\u001b`, terminator: "\\" },
        { prefix: `\u001bPq${"?".repeat(65_536)}`, terminator: "\u001b\\" },
      ];
      const stripped = "\u001b]11;?\u0007\u001bP$q m\u001b\\";
      const preserved = "\u001b[31m\u001b]52;c;YWJj\u0007";
      const expected =
        sequences.map(({ prefix, terminator }) => prefix + terminator + preserved).join("") +
        "done\n";

      // Counts reads of strings larger than one emitted chunk, so rescanning the
      // pending prefix on every chunk shows up as quadratic work.
      const charCodeAt = String.prototype.charCodeAt;
      let largeStringReads = 0;
      yield* Effect.gen(function* () {
        // eslint-disable-next-line no-extend-native -- Count reads without retaining millions of spy call records.
        String.prototype.charCodeAt = function (this: string, index: number) {
          if (this.length > 4_096) largeStringReads += 1;
          return charCodeAt.call(this, index);
        };
        for (const { prefix, terminator } of sequences) {
          for (let offset = 0; offset < prefix.length; offset += 4_096) {
            process.emitData(prefix.slice(offset, offset + 4_096));
          }
          process.emitData(terminator + stripped + preserved);
        }
        process.emitData("done\n");
        yield* Deferred.await(outputSeen);
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            // eslint-disable-next-line no-extend-native -- Restore the counting hook even when the test fails.
            String.prototype.charCodeAt = charCodeAt;
          }),
        ),
      );
      yield* manager.close({ threadId: "thread-1" });

      expect(largeStringReads).toBeLessThan(2 * expected.length);
      expect(yield* readFileString(yield* historyLogPath(logsDir))).toBe(expected);
      expect((yield* manager.open(openInput())).history.startsWith(expected)).toBe(true);
    }),
  );

  it.effect(
    "preserves chunk-split ESC sequences with intermediate bytes without leaking final bytes",
    () =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager();
        yield* manager.open(openInput());
        const process = ptyAdapter.processes[0];
        expect(process).toBeDefined();
        if (!process) return;

        process.emitData("before ");
        process.emitData("\u001b(");
        process.emitData("Bafter\n");

        yield* manager.close({ threadId: "thread-1" });

        const reopened = yield* manager.open(openInput());
        expect(reopened.history.startsWith("before \u001b(Bafter\n")).toBe(true);
      }),
  );

  it.effect.each([
    {
      label: "subagent",
      threadId:
        "thread:provider:claudeAgent:native-thread:provider-thread%3Aprovider%3AclaudeAgent%3Anative-thread%3Apending%253Arun%253Athread%253A9175fb53-52d7-4d4d-9be7-25a76cf84b91%253Aordinal%253A7%3Aad899ae84c7a131b0",
    },
    // Also too long for the legacy `<sanitized id>.log` lookup.
    { label: "300-character", threadId: "x".repeat(300) },
  ])("persists history for a $label thread id too long to encode into a filename", ({ threadId }) =>
    Effect.gen(function* () {
      const terminalId = "t".repeat(128);
      const { manager, ptyAdapter, logsDir } = yield* createManager();
      const fs = yield* FileSystem.FileSystem;
      yield* manager.open(openInput({ threadId }));
      yield* manager.open(openInput({ threadId, terminalId }));
      ptyAdapter.processes[0]!.emitData("default\n");
      ptyAdapter.processes[1]!.emitData("long\n");
      yield* manager.close({ threadId });

      expect((yield* manager.open(openInput({ threadId }))).history).toBe("default\n");
      expect((yield* manager.open(openInput({ threadId, terminalId }))).history).toBe("long\n");

      yield* manager.close({ threadId, deleteHistory: true });
      expect(yield* fs.readDirectory(logsDir)).toEqual([]);
    }),
  );

  // Case-insensitive filesystems resolve "Terminal_YQ.log" to thread "a"'s "terminal_YQ.log",
  // so the mixed-case file stands in for that alias on case-sensitive hosts.
  it.effect.each(["terminal_", "Terminal_"])(
    "never resolves a %s legacy history name to another thread's history file",
    (prefix) =>
      Effect.gen(function* () {
        const { manager, logsDir } = yield* createManager();
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const threadId = `${prefix}${Base64Url.encode("a")}`;
        const otherThreadPath = path.join(logsDir, `${threadId}.log`);
        yield* fs.makeDirectory(logsDir, { recursive: true });
        yield* fs.writeFileString(otherThreadPath, "thread a\n");

        expect((yield* manager.open(openInput({ threadId }))).history).toBe("");
        yield* manager.close({ threadId, terminalId: DEFAULT_TERMINAL_ID, deleteHistory: true });
        yield* manager.close({ threadId, deleteHistory: true });

        expect(yield* fs.readFileString(otherThreadPath)).toBe("thread a\n");
      }),
  );

  it.effect("keeps reading and deleting history at an encoded path that already fit", () =>
    Effect.gen(function* () {
      const threadId = "x".repeat(48);
      const { manager, logsDir } = yield* createManager();
      const fs = yield* FileSystem.FileSystem;
      const logPath = yield* historyLogPath(logsDir, threadId);
      yield* fs.makeDirectory(logsDir, { recursive: true });
      yield* fs.writeFileString(logPath, "before upgrade\n");

      expect((yield* manager.open(openInput({ threadId }))).history).toBe("before upgrade\n");
      // A long terminal id pushes only this terminal's name past the limit, so the thread's
      // history is split across both forms and deleting the thread must remove both.
      yield* manager.open(openInput({ threadId, terminalId: "t".repeat(128) }));

      yield* manager.close({ threadId, deleteHistory: true });
      expect(yield* fs.exists(logPath)).toBe(false);
      expect(yield* fs.readDirectory(logsDir)).toEqual([]);
    }),
  );

  it.effect.each([
    {
      label: "delegated setup",
      threadId:
        "thread:delegated-task:command%3Amcp%3A00000000-0000-4000-8000-000000000000%3Adelegate-task%3Aexample-r4-workspace-prepare-engine3",
      terminalId: "setup-setup-worktree-2",
    },
    { label: "long thread", threadId: "t".repeat(400), terminalId: DEFAULT_TERMINAL_ID },
    { label: "Unicode thread", threadId: "项目😀".repeat(60), terminalId: "setup" },
    { label: "long terminal", threadId: "short", terminalId: "t".repeat(128) },
    { label: "142-byte boundary", threadId: "t".repeat(48), terminalId: "s".repeat(48) },
    { label: "144-byte boundary", threadId: "t".repeat(49), terminalId: "s".repeat(48) },
  ])("persists $label history with a 143-byte filename limit", ({ threadId, terminalId }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const check = (filePath: string) =>
        Buffer.byteLength(path.basename(filePath)) <= 143
          ? Effect.void
          : Effect.fail(
              PlatformError.systemError({
                _tag: "Unknown",
                module: "FileSystem",
                method: "access",
                pathOrDescriptor: filePath,
                cause: { code: "ENAMETOOLONG" },
              }),
            );
      const limited = FileSystem.FileSystem.of({
        ...fs,
        exists: (filePath) => Effect.andThen(check(filePath), fs.exists(filePath)),
        open: (filePath, options) => Effect.andThen(check(filePath), fs.open(filePath, options)),
        writeFileString: (filePath, data, options) =>
          Effect.andThen(check(filePath), fs.writeFileString(filePath, data, options)),
        remove: (filePath, options) =>
          Effect.andThen(check(filePath), fs.remove(filePath, options)),
      });
      const { manager, ptyAdapter, logsDir } = yield* createManager().pipe(
        Effect.provideService(FileSystem.FileSystem, limited),
      );
      yield* manager.open(openInput({ threadId, terminalId }));
      ptyAdapter.processes[0]!.emitData("setup output\n");
      yield* manager.close({ threadId, terminalId });
      const names = yield* fs.readDirectory(logsDir);
      expect(names).toHaveLength(1);
      expect(Buffer.byteLength(names[0]!)).toBeLessThanOrEqual(143);
      expect((yield* manager.open(openInput({ threadId, terminalId }))).history).toBe(
        "setup output\n",
      );
      const otherThread = `${threadId}-other`;
      expect((yield* manager.open(openInput({ threadId: otherThread, terminalId }))).history).toBe(
        "",
      );
      ptyAdapter.processes[2]!.emitData("other output\n");
      yield* manager.close({ threadId: otherThread, terminalId });
      expect(yield* fs.readDirectory(logsDir)).toHaveLength(2);
      yield* manager.close({ threadId, terminalId, deleteHistory: true });
      expect(yield* fs.readDirectory(logsDir)).toHaveLength(1);
      yield* manager.close({ threadId: otherThread, deleteHistory: true });
      expect(yield* fs.readDirectory(logsDir)).toEqual([]);
    }),
  );

  it.effect.each([
    { source: "encoded", terminalId: DEFAULT_TERMINAL_ID },
    { source: "encoded", terminalId: "setup-setup-worktree-2" },
    { source: "sanitized", terminalId: DEFAULT_TERMINAL_ID },
  ])("migrates oversized $source history for $terminalId", ({ source, terminalId }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { manager, logsDir } = yield* createManager();
      const threadId = "m".repeat(100);
      const oldPath =
        source === "encoded"
          ? path.join(
              logsDir,
              `terminal_${Base64Url.encode(threadId)}${terminalId === DEFAULT_TERMINAL_ID ? "" : `_${Base64Url.encode(terminalId)}`}.log`,
            )
          : path.join(logsDir, `${threadId}.log`);
      yield* fs.writeFileString(oldPath, "old output\n");
      expect((yield* manager.open(openInput({ threadId, terminalId }))).history).toBe(
        "old output\n",
      );
      const names = yield* fs.readDirectory(logsDir);
      expect(names).toHaveLength(1);
      expect(Buffer.byteLength(names[0]!)).toBeLessThanOrEqual(143);
      expect(yield* fs.exists(oldPath)).toBe(false);
      expect(yield* fs.readFileString(path.join(logsDir, names[0]!))).toBe("old output\n");
      yield* manager.close({ threadId, terminalId, deleteHistory: true });
      expect(yield* fs.readDirectory(logsDir)).toEqual([]);
    }),
  );

  it.effect.each(["terminal", "thread"] as const)(
    "deletes compact and older encoded history when closing a %s",
    (scope) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { manager, logsDir } = yield* createManager();
        const threadId = "d".repeat(100);
        const terminalId = "setup-setup-worktree-2";
        yield* manager.open(openInput({ threadId, terminalId }));
        yield* manager.close({ threadId, terminalId });
        const oldPath = path.join(
          logsDir,
          `terminal_${Base64Url.encode(threadId)}_${Base64Url.encode(terminalId)}.log`,
        );
        yield* fs.writeFileString(oldPath, "stale copy\n");
        yield* fs.writeFileString(path.join(logsDir, "unrelated.log"), "keep\n");
        if (scope === "terminal") {
          yield* manager.close({ threadId, terminalId, deleteHistory: true });
        } else {
          yield* manager.close({ threadId, deleteHistory: true });
        }
        expect(yield* fs.readDirectory(logsDir)).toEqual(["unrelated.log"]);
      }),
  );

  it.effect("prefers bounded history over a stale encoded copy", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter, logsDir } = yield* createManager();
      const fs = yield* FileSystem.FileSystem;
      const threadId = "p".repeat(100);
      yield* manager.open(openInput({ threadId }));
      ptyAdapter.processes[0]!.emitData("current\n");
      yield* manager.close({ threadId });
      const oldPath = yield* historyLogPath(logsDir, threadId);
      yield* fs.writeFileString(oldPath, "stale\n");

      expect((yield* manager.open(openInput({ threadId }))).history).toBe("current\n");
      yield* manager.close({ threadId, terminalId: DEFAULT_TERMINAL_ID, deleteHistory: true });
      expect(yield* fs.readDirectory(logsDir)).toEqual([]);
    }),
  );

  it.effect("retains encoded history if migration cannot write the bounded file", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      let failNextWrite = true;
      const limited = FileSystem.FileSystem.of({
        ...fs,
        writeFileString: (filePath, data, options) => {
          if (!failNextWrite) return fs.writeFileString(filePath, data, options);
          failNextWrite = false;
          return fs.writeFileString(filePath, "partial").pipe(
            Effect.andThen(
              Effect.fail(
                PlatformError.systemError({
                  _tag: "Unknown",
                  module: "FileSystem",
                  method: "writeFileString",
                  cause: { code: "ENOSPC" },
                }),
              ),
            ),
          );
        },
      });
      const { manager, logsDir } = yield* createManager().pipe(
        Effect.provideService(FileSystem.FileSystem, limited),
      );
      const threadId = "f".repeat(100);
      const oldPath = yield* historyLogPath(logsDir, threadId);
      yield* fs.writeFileString(oldPath, "preserve me\n");

      expect(Exit.isFailure(yield* Effect.exit(manager.open(openInput({ threadId }))))).toBe(true);
      expect(yield* fs.readFileString(oldPath)).toBe("preserve me\n");
      expect(yield* fs.readDirectory(logsDir)).toHaveLength(1);
      expect((yield* manager.open(openInput({ threadId }))).history).toBe("preserve me\n");
    }),
  );

  it.effect("archives a thread without deleting retained preview history", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter, logsDir } = yield* createManager();
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const retainedHistoryPath = yield* multiTerminalHistoryLogPath(
        logsDir,
        "thread-1",
        "preview-orphan",
      );
      const ordinaryOrphanHistoryPath = yield* multiTerminalHistoryLogPath(
        logsDir,
        "thread-1",
        "shell-orphan",
      );
      const defaultHistoryPath = yield* multiTerminalHistoryLogPath(logsDir, "thread-1");
      const legacyHistoryPath = path.join(logsDir, "thread-1.log");
      const otherThreadHistoryPath = yield* multiTerminalHistoryLogPath(
        logsDir,
        "thread-2",
        "other-terminal",
      );
      yield* fs.writeFileString(retainedHistoryPath, "keep orphan preview output");
      yield* fs.writeFileString(ordinaryOrphanHistoryPath, "remove orphan shell output");
      yield* fs.writeFileString(defaultHistoryPath, "remove default output");
      yield* fs.writeFileString(legacyHistoryPath, "remove legacy default output");
      yield* fs.writeFileString(otherThreadHistoryPath, "keep other thread output");

      const livePreviewHistoryPath = yield* multiTerminalHistoryLogPath(
        logsDir,
        "thread-1",
        "preview-live",
      );
      yield* fs.writeFileString(livePreviewHistoryPath, "keep live preview output\n");
      yield* manager.open(openInput({ terminalId: "preview-live" }));
      yield* manager.open(openInput({ terminalId: "shell-live" }));
      const livePreviewProcess = ptyAdapter.processes[0];
      const liveShellProcess = ptyAdapter.processes[1];
      expect(livePreviewProcess).toBeDefined();
      expect(liveShellProcess).toBeDefined();
      if (!livePreviewProcess || !liveShellProcess) return;
      yield* manager.closeThreadExcept("thread-1", ["preview-live", "preview-orphan"]);

      assert.equal(livePreviewProcess.killed, false);
      assert.equal(liveShellProcess.killed, true);
      assert.equal(yield* fs.exists(retainedHistoryPath), true);
      assert.equal(yield* fs.exists(ordinaryOrphanHistoryPath), false);
      assert.equal(yield* fs.exists(defaultHistoryPath), false);
      assert.equal(yield* fs.exists(legacyHistoryPath), false);
      assert.equal(yield* fs.exists(otherThreadHistoryPath), true);
      assert.equal(yield* fs.exists(livePreviewHistoryPath), true);
    }),
  );

  it.effect(
    "archives ordinary terminals while conservatively retaining unknown preview ownership",
    () =>
      Effect.gen(function* () {
        const { manager, ptyAdapter, logsDir } = yield* createManager();
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const retainedHistoryPath = yield* multiTerminalHistoryLogPath(
          logsDir,
          "thread-1",
          "preview-orphan",
        );
        const ordinaryOrphanHistoryPath = yield* multiTerminalHistoryLogPath(
          logsDir,
          "thread-1",
          "shell-orphan",
        );
        const defaultHistoryPath = yield* multiTerminalHistoryLogPath(logsDir, "thread-1");
        const legacyHistoryPath = path.join(logsDir, "thread-1.log");
        const otherThreadHistoryPath = yield* multiTerminalHistoryLogPath(
          logsDir,
          "thread-2",
          "other-terminal",
        );
        yield* fs.writeFileString(retainedHistoryPath, "keep orphan preview output");
        yield* fs.writeFileString(ordinaryOrphanHistoryPath, "remove orphan shell output");
        yield* fs.writeFileString(defaultHistoryPath, "remove default output");
        yield* fs.writeFileString(legacyHistoryPath, "remove legacy default output");
        yield* fs.writeFileString(otherThreadHistoryPath, "keep other thread output");

        const livePreviewHistoryPath = yield* multiTerminalHistoryLogPath(
          logsDir,
          "thread-1",
          "preview-live",
        );
        yield* fs.writeFileString(livePreviewHistoryPath, "keep live preview output\n");
        yield* manager.open(openInput({ terminalId: "preview-live" }));
        yield* manager.open(openInput({ terminalId: "shell-live" }));
        const livePreviewProcess = ptyAdapter.processes[0];
        const liveShellProcess = ptyAdapter.processes[1];
        expect(livePreviewProcess).toBeDefined();
        expect(liveShellProcess).toBeDefined();
        if (!livePreviewProcess || !liveShellProcess) return;
        yield* manager.closeThreadExcept("thread-1", [], ["preview-"]);

        assert.equal(livePreviewProcess.killed, false);
        assert.equal(liveShellProcess.killed, true);
        assert.equal(yield* fs.exists(retainedHistoryPath), true);
        assert.equal(yield* fs.exists(ordinaryOrphanHistoryPath), false);
        assert.equal(yield* fs.exists(defaultHistoryPath), false);
        assert.equal(yield* fs.exists(legacyHistoryPath), false);
        assert.equal(yield* fs.exists(otherThreadHistoryPath), true);
        assert.equal(yield* fs.exists(livePreviewHistoryPath), true);
      }),
  );

  it.effect("keeps a closing terminal in blocker metadata until kill escalation finishes", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5, { processKillGraceMs: 10 });
      yield* manager.open(openInput());

      const closeFiber = yield* manager.close({ threadId: "thread-1" }).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;

      expect(yield* manager.refreshMetadata).toEqual([
        expect.objectContaining({
          threadId: "thread-1",
          terminalId: DEFAULT_TERMINAL_ID,
          status: "running",
          hasRunningSubprocess: true,
        }),
      ]);
      expect(yield* manager.metadata).toEqual(yield* manager.refreshMetadata);
      yield* manager.close({ threadId: "thread-1" });
      expect(ptyAdapter.processes[0]?.killSignals).toEqual(yield* expectedKillSignals("SIGTERM"));

      yield* TestClock.adjust("10 millis");
      yield* Fiber.join(closeFiber);
      yield* Effect.yieldNow;

      expect(yield* manager.metadata).toEqual([]);
      expect(yield* manager.refreshMetadata).toEqual([]);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("accepts an exit replayed while detaching a terminal without sending signals", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5, { processKillGraceMs: 0 });
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0]!;
      process.exitOnSubscribe = { exitCode: 0, signal: null };

      yield* manager.shutdownThread("thread-1");

      expect(process.killSignals).toEqual([]);
      expect(process.exitListenerCount).toBe(0);
      expect(yield* manager.metadata).toEqual([]);
    }),
  );

  it.effect.each(["SIGTERM", "SIGKILL"])(
    "accepts synchronous %s exit confirmation and releases its subscription",
    (signal) =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager(5, { processKillGraceMs: 0 });
        yield* manager.open(openInput());
        const process = ptyAdapter.processes[0]!;
        process.exitOnKill = signal;

        yield* manager.shutdownThread("thread-1");

        expect(process.killSignals).toEqual(
          signal === "SIGTERM"
            ? yield* expectedKillSignals("SIGTERM")
            : yield* expectedKillSignals("SIGTERM", "SIGKILL"),
        );
        expect(process.exitListenerCount).toBe(0);
        expect(yield* manager.metadata).toEqual([]);
      }),
  );

  it.effect("holds shutdown until delayed SIGKILL exit while keeping other threads usable", () =>
    Effect.gen(function* () {
      const forceKillSent = yield* Deferred.make<void>();
      const { manager, ptyAdapter } = yield* createManager(5, {
        processKillGraceMs: 0,
        processExitWaitMs: 100,
      });
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0]!;
      process.exitOnKill = undefined;
      process.onKill = (signal) => {
        if (signal === "SIGKILL") Deferred.doneUnsafe(forceKillSent, Effect.void);
      };
      const stopping = yield* manager.shutdownThread("thread-1").pipe(Effect.forkScoped);
      yield* Deferred.await(forceKillSent);
      expect(process.killSignals).toEqual(yield* expectedKillSignals("SIGTERM", "SIGKILL"));
      expect(process.exitListenerCount).toBe(1);
      const opening = yield* manager
        .open(openInput({ terminalId: "new-terminal" }))
        .pipe(Effect.forkScoped);
      const reopening = yield* manager.open(openInput()).pipe(Effect.forkScoped);
      yield* manager.open(openInput({ threadId: "thread-2" }));

      expect(stopping.pollUnsafe()).toBeUndefined();
      expect(opening.pollUnsafe()).toBeUndefined();
      expect(reopening.pollUnsafe()).toBeUndefined();
      expect(process.killSignals).toEqual(yield* expectedKillSignals("SIGTERM", "SIGKILL"));
      expect(ptyAdapter.processes).toHaveLength(2);
      expect(ptyAdapter.processes[1]?.killSignals).toEqual([]);
      expect(yield* manager.metadata).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ threadId: "thread-1", pid: process.pid, status: "running" }),
          expect.objectContaining({ threadId: "thread-2", status: "running" }),
        ]),
      );

      process.emitExit({ exitCode: 0, signal: 9 });
      yield* Fiber.join(stopping);
      yield* Fiber.join(opening);
      yield* Fiber.join(reopening);
      expect(process.exitListenerCount).toBe(0);
      expect(ptyAdapter.processes[1]?.killSignals).toEqual([]);
      yield* manager.shutdownThread("thread-1");
      yield* manager.shutdownThread("thread-2");
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("times out unconfirmed exit and retries only the selected retained process", () =>
    Effect.gen(function* () {
      const forceKillSent = yield* Deferred.make<void>();
      const { manager, ptyAdapter } = yield* createManager(5, {
        processKillGraceMs: 0,
        processExitWaitMs: 10,
      });
      yield* manager.open(openInput());
      yield* manager.open(openInput({ threadId: "thread-2" }));
      const original = (yield* manager.metadata).find(
        (terminal) => terminal.threadId === "thread-1",
      );
      const process = ptyAdapter.processes[0]!;
      process.exitOnKill = undefined;
      process.onKill = (signal) => {
        if (signal === "SIGKILL") Deferred.doneUnsafe(forceKillSent, Effect.void);
      };
      const stopping = yield* manager
        .shutdownThread("thread-1")
        .pipe(Effect.result, Effect.forkScoped);
      yield* Deferred.await(forceKillSent);
      expect(stopping.pollUnsafe()).toBeUndefined();

      yield* TestClock.adjust("10 millis");
      const result = yield* Fiber.join(stopping);
      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") {
        expect(result.failure._tag).toBe("TerminalShutdownError");
        if (result.failure._tag === "TerminalShutdownError") {
          expect(result.failure.terminalIds).toEqual([DEFAULT_TERMINAL_ID]);
        }
      }
      expect(process.exitListenerCount).toBe(1);
      expect(yield* manager.metadata).toContainEqual(
        expect.objectContaining({
          threadId: "thread-1",
          pid: process.pid,
          cwd: original?.cwd,
          label: original?.label,
          status: "running",
          hasRunningSubprocess: true,
        }),
      );

      process.exitOnKill = "SIGKILL";
      yield* manager.shutdownThread("thread-1");

      expect(process.killSignals).toEqual(
        yield* expectedKillSignals("SIGTERM", "SIGKILL", "SIGTERM", "SIGKILL"),
      );
      expect(process.exitListenerCount).toBe(0);
      expect(ptyAdapter.processes[1]?.killSignals).toEqual([]);
      expect(yield* manager.metadata).toEqual([
        expect.objectContaining({ threadId: "thread-2", status: "running" }),
      ]);
      yield* manager.shutdownThread("thread-2");
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "removes retained metadata when actual exit arrives after the confirmation timeout",
    () =>
      Effect.gen(function* () {
        const forceKillSent = yield* Deferred.make<void>();
        const removed = yield* Deferred.make<void>();
        const { manager, ptyAdapter } = yield* createManager(5, {
          processKillGraceMs: 0,
          processExitWaitMs: 10,
        });
        yield* manager.open(openInput());
        const process = ptyAdapter.processes[0]!;
        process.exitOnKill = undefined;
        process.onKill = (signal) => {
          if (signal === "SIGKILL") Deferred.doneUnsafe(forceKillSent, Effect.void);
        };
        const unsubscribe = yield* manager.subscribeMetadata((event) =>
          event.type === "remove"
            ? Deferred.succeed(removed, undefined).pipe(Effect.asVoid)
            : Effect.void,
        );
        yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
        const stopping = yield* manager
          .shutdownThread("thread-1")
          .pipe(Effect.result, Effect.forkScoped);
        yield* Deferred.await(forceKillSent);
        yield* TestClock.adjust("10 millis");
        expect((yield* Fiber.join(stopping))._tag).toBe("Failure");
        expect(yield* manager.metadata).toHaveLength(1);
        expect(process.exitListenerCount).toBe(1);

        process.emitExit({ exitCode: 0, signal: 9 });
        yield* Deferred.await(removed);
        yield* manager.waitForThreadShutdown("thread-1");

        expect(yield* manager.metadata).toEqual([]);
        expect(process.killSignals).toEqual(yield* expectedKillSignals("SIGTERM", "SIGKILL"));
        expect(process.exitListenerCount).toBe(0);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("releases a retained exit subscription when the manager scope closes", () =>
    Effect.gen(function* () {
      const ptyAdapter = new FakePtyAdapter();
      yield* Effect.scoped(
        Effect.gen(function* () {
          const { manager } = yield* createManager(5, { ptyAdapter });
          yield* manager.open(openInput());
          ptyAdapter.processes[0]!.killFailure = new Error("signal failure");
          expect((yield* manager.shutdownThread("thread-1").pipe(Effect.result))._tag).toBe(
            "Failure",
          );
          expect(ptyAdapter.processes[0]?.exitListenerCount).toBe(1);
        }),
      );
      expect(ptyAdapter.processes[0]?.exitListenerCount).toBe(0);
    }),
  );

  it.effect("keeps a closing terminal blocked when process signaling fails", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      yield* manager.open(openInput());
      const original = (yield* manager.metadata)[0];
      const metadataEvents = yield* Ref.make<ReadonlyArray<TerminalMetadataStreamEvent>>([]);
      const retainedUpsert = yield* Deferred.make<void>();
      const unsubscribe = yield* manager.subscribeMetadata((event) =>
        Effect.gen(function* () {
          yield* Ref.update(metadataEvents, (events) => [...events, event]);
          if (
            event.type === "upsert" &&
            event.terminal.pid === original?.pid &&
            event.terminal.hasRunningSubprocess
          ) {
            yield* Deferred.succeed(retainedUpsert, undefined);
          }
        }),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      const process = ptyAdapter.processes[0];
      expect(process).toBeDefined();
      if (!process) return;
      process.killFailure = new Error("simulated signal failure");

      yield* manager.close({ threadId: "thread-1" });

      expect(process.killSignals).toEqual(yield* expectedKillSignals("SIGTERM"));
      const metadata = yield* manager.metadata;
      expect(metadata).toEqual([
        expect.objectContaining({
          threadId: "thread-1",
          terminalId: DEFAULT_TERMINAL_ID,
          status: "running",
          hasRunningSubprocess: true,
          pid: process.pid,
          cwd: original?.cwd,
          worktreePath: original?.worktreePath,
          label: original?.label,
        }),
      ]);
      yield* Deferred.await(retainedUpsert);
      expect((yield* Ref.get(metadataEvents)).at(-1)).toEqual({
        type: "upsert",
        terminal: metadata[0],
      });
      const snapshots: TerminalMetadataStreamEvent[] = [];
      const unsubscribeSnapshot = yield* manager.subscribeMetadata((event) =>
        Effect.sync(() => {
          snapshots.push(event);
        }),
      );
      unsubscribeSnapshot();
      const initialSnapshot = (yield* Ref.get(metadataEvents)).find(
        (event) => event.type === "snapshot",
      );
      expect(initialSnapshot?.managerId).toEqual(expect.any(String));
      expect(snapshots).toEqual([
        { type: "snapshot", terminals: metadata, managerId: initialSnapshot?.managerId },
      ]);
      expect(yield* manager.refreshMetadata).toEqual([
        expect.objectContaining({
          threadId: "thread-1",
          terminalId: DEFAULT_TERMINAL_ID,
          status: "running",
          hasRunningSubprocess: true,
        }),
      ]);
    }),
  );

  it.effect("retries only failed handles for the selected thread without duplicating cleanup", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5, { processKillGraceMs: 0 });
      yield* manager.open(openInput());
      yield* manager.open(openInput({ threadId: "thread-2" }));
      const first = ptyAdapter.processes[0]!;
      const second = ptyAdapter.processes[1]!;
      first.killFailure = new Error("simulated signal failure");
      second.killFailure = new Error("another thread's signal failure");
      yield* manager.close({ threadId: "thread-1" });
      yield* manager.close({ threadId: "thread-2" });
      expect((yield* manager.waitForThreadShutdown("thread-1").pipe(Effect.result))._tag).toBe(
        "Failure",
      );
      expect((yield* manager.waitForThreadShutdown("thread-2").pipe(Effect.result))._tag).toBe(
        "Failure",
      );

      first.killFailure = undefined;
      yield* manager.close({ threadId: "thread-1" });
      yield* manager.close({ threadId: "thread-1" });
      yield* manager.waitForThreadShutdown("thread-1");

      expect(first.killSignals).toEqual(
        yield* expectedKillSignals("SIGTERM", "SIGTERM", "SIGKILL"),
      );
      expect(second.killSignals).toEqual(yield* expectedKillSignals("SIGTERM"));
      expect(yield* manager.metadata).toEqual([
        expect.objectContaining({ threadId: "thread-2", hasRunningSubprocess: true }),
      ]);
    }),
  );

  it.effect("delivers successful cleanup after an in-flight retained metadata update", () =>
    Effect.gen(function* () {
      const { manager } = yield* createManager(5, { processKillGraceMs: 10 });
      yield* manager.open(openInput());
      const upsertStarted = yield* Deferred.make<void>();
      const releaseUpsert = yield* Deferred.make<void>();
      const removed = yield* Deferred.make<void>();
      const events: TerminalMetadataStreamEvent[] = [];
      const unsubscribe = yield* manager.subscribeMetadata((event) =>
        Effect.gen(function* () {
          if (event.type === "upsert") {
            yield* Deferred.succeed(upsertStarted, undefined);
            yield* Deferred.await(releaseUpsert);
          }
          events.push(event);
          if (event.type === "remove") yield* Deferred.succeed(removed, undefined);
        }),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      const closing = yield* manager.close({ threadId: "thread-1" }).pipe(Effect.forkScoped);
      yield* Deferred.await(upsertStarted);
      yield* TestClock.adjust("10 millis");
      expect(yield* manager.metadata).toEqual([]);
      yield* Deferred.succeed(releaseUpsert, undefined);
      yield* Fiber.join(closing);
      yield* manager.waitForThreadShutdown("thread-1");
      yield* Deferred.await(removed);

      expect(events.map((event) => event.type)).toEqual(["snapshot", "upsert", "remove"]);
      expect(events.at(-1)).toEqual({
        type: "remove",
        threadId: "thread-1",
        terminalId: DEFAULT_TERMINAL_ID,
      });
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("keeps opens and reopens outside the selected thread's shutdown interval", () =>
    Effect.gen(function* () {
      const cleanupStarted = yield* Deferred.make<void>();
      const finishCleanup = yield* Deferred.make<void>();
      let blockCleanup = true;
      const { manager, ptyAdapter } = yield* createManager(5, {
        processKillGraceMs: 0,
        unregisterTerminal: (terminal) =>
          terminal.threadId === "thread-1" && blockCleanup
            ? Deferred.succeed(cleanupStarted, undefined).pipe(
                Effect.andThen(Deferred.await(finishCleanup)),
              )
            : Effect.void,
      });
      yield* manager.open(openInput());
      const stopping = yield* manager.shutdownThread("thread-1").pipe(Effect.forkScoped);
      yield* Deferred.await(cleanupStarted);
      const opening = yield* manager
        .open(openInput({ terminalId: "new-terminal" }))
        .pipe(Effect.forkScoped);
      const reopening = yield* manager.open(openInput()).pipe(Effect.forkScoped);

      yield* manager.open(openInput({ threadId: "thread-2" }));
      expect(stopping.pollUnsafe()).toBeUndefined();
      expect(opening.pollUnsafe()).toBeUndefined();
      expect(reopening.pollUnsafe()).toBeUndefined();
      expect(ptyAdapter.processes).toHaveLength(2);
      expect(ptyAdapter.processes[0]?.killSignals).toEqual([]);
      expect(ptyAdapter.processes[1]?.killSignals).toEqual([]);

      blockCleanup = false;
      yield* Deferred.succeed(finishCleanup, undefined);
      yield* Fiber.join(stopping);
      yield* Fiber.join(opening);
      yield* Fiber.join(reopening);
      expect(ptyAdapter.processes[0]?.killSignals).toEqual(
        yield* expectedKillSignals("SIGTERM", "SIGKILL"),
      );
      expect(ptyAdapter.processes[1]?.killSignals).toEqual([]);
      expect(ptyAdapter.processes).toHaveLength(4);
      yield* manager.shutdownThread("thread-1");
      yield* manager.shutdownThread("thread-2");
    }),
  );

  it.effect("waits for the selected thread's cleanup without waiting for another thread", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5, { processKillGraceMs: 10 });
      yield* manager.open(openInput());
      yield* manager.open(openInput({ threadId: "thread-2" }));
      yield* manager.close({ threadId: "thread-1" });
      expect(ptyAdapter.processes[0]?.killSignals).toEqual(yield* expectedKillSignals("SIGTERM"));

      const waiting = yield* manager.waitForThreadShutdown("thread-1").pipe(Effect.forkScoped);
      yield* TestClock.adjust("5 millis");
      expect(waiting.pollUnsafe()).toBeUndefined();
      yield* manager.close({ threadId: "thread-2" });
      yield* TestClock.adjust("5 millis");
      yield* Fiber.join(waiting);

      expect(ptyAdapter.processes[0]?.killSignals).toEqual(
        yield* expectedKillSignals("SIGTERM", "SIGKILL"),
      );
      expect(ptyAdapter.processes[1]?.killSignals).toEqual(yield* expectedKillSignals("SIGTERM"));
      expect(yield* manager.refreshMetadata).toEqual([
        expect.objectContaining({ threadId: "thread-2" }),
      ]);
      yield* TestClock.adjust("5 millis");
      yield* manager.waitForThreadShutdown("thread-2");
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("reports failed termination after the asynchronous close has returned", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0]!;
      process.killFailure = new Error("simulated signal failure");
      yield* manager.close({ threadId: "thread-1" });

      const result = yield* manager.waitForThreadShutdown("thread-1").pipe(Effect.result);
      assert.equal(result._tag, "Failure");
      if (result._tag === "Failure") {
        assert.equal(result.failure._tag, "TerminalShutdownError");
        assert.equal(result.failure.threadId, "thread-1");
        assert.deepEqual(result.failure.terminalIds, [DEFAULT_TERMINAL_ID]);
      }
      yield* manager.waitForThreadShutdown("thread-2");
    }),
  );

  it.effect("publishes closed events when terminals are explicitly closed", () =>
    Effect.gen(function* () {
      const { manager, getEvents } = yield* createManager();
      yield* manager.open(openInput({ terminalId: "default" }));
      yield* manager.open(openInput({ terminalId: "sidecar" }));

      yield* manager.close({
        threadId: "thread-1",
        terminalId: "default",
        deleteHistory: true,
      });
      yield* manager.close({ threadId: "thread-1" });

      const closedEvents = (yield* getEvents).filter(
        (event): event is Extract<TerminalEvent, { type: "closed" }> => event.type === "closed",
      );
      expect(closedEvents.map((event) => event.terminalId).sort()).toEqual(["default", "sidecar"]);
      expect(closedEvents.find((event) => event.terminalId === "default")?.deleteHistory).toBe(
        true,
      );
      expect(closedEvents.find((event) => event.terminalId === "sidecar")?.deleteHistory).toBe(
        false,
      );
    }),
  );

  it.effect("migrates legacy transcript filenames to terminal-scoped history path on open", () =>
    Effect.gen(function* () {
      const { manager, logsDir } = yield* createManager();
      const path = yield* Path.Path;
      const legacyPath = path.join(logsDir, "thread-1.log");
      const nextPath = yield* historyLogPath(logsDir);
      yield* writeFileString(legacyPath, "legacy-line\n");

      const snapshot = yield* manager.open(openInput());

      assert.equal(snapshot.history, "legacy-line\n");
      expect(yield* pathExists(nextPath)).toBe(true);
      expect(yield* readFileString(nextPath)).toBe("legacy-line\n");
      expect(yield* pathExists(legacyPath)).toBe(false);
    }),
  );

  it.effect("keeps a startup failure in the snapshot every later attachment receives", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      ptyAdapter.spawnFailures.push(new Error("forkpty(3) failed."));
      const startupFailure = {
        type: "snapshot",
        snapshot: {
          status: "error",
          error: expect.stringContaining("Failed to spawn PTY process"),
        },
      };
      const record = (events: TerminalAttachStreamEvent[]) => (event: TerminalAttachStreamEvent) =>
        Effect.sync(() => events.push(event));

      const creating: TerminalAttachStreamEvent[] = [];
      (yield* manager.attachStream(openInput(), record(creating)))();
      const resumed: TerminalAttachStreamEvent[] = [];
      (yield* manager.attachStream({ ...openInput(), resume: true }, record(resumed)))();
      const observed: TerminalAttachStreamEvent[] = [];
      (yield* manager.observeStream(
        { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID },
        record(observed),
      ))();
      expect([creating, resumed, observed]).toMatchObject([
        [startupFailure],
        [startupFailure],
        [startupFailure],
      ]);

      const restarted = yield* manager.open(openInput());
      expect(restarted.status).toBe("running");
      expect(restarted).not.toHaveProperty("error");
    }),
  );

  it.effect("retries with fallback shells when preferred shell spawn fails", () =>
    Effect.gen(function* () {
      const platform = yield* HostProcess.Platform;
      const missingShell =
        platform === "win32" ? "C:\\definitely\\missing-shell.exe" : "/definitely/missing-shell -l";
      const { manager, ptyAdapter } = yield* createManager(5, {
        shellResolver: () => missingShell,
      });
      ptyAdapter.spawnFailures.push(new Error("posix_spawnp failed."));

      const snapshot = yield* manager.open(openInput());

      assert.equal(snapshot.status, "running");
      expect(ptyAdapter.spawnInputs.length).toBeGreaterThanOrEqual(2);
      expect(ptyAdapter.spawnInputs[0]?.shell).toBe(
        platform === "win32" ? missingShell : "/definitely/missing-shell",
      );

      if (platform === "win32") {
        expect(
          ptyAdapter.spawnInputs.some(
            (input) =>
              input.shell === "pwsh.exe" ||
              input.shell === "powershell.exe" ||
              input.shell === "cmd.exe",
          ),
        ).toBe(true);
      } else {
        expect(
          ptyAdapter.spawnInputs
            .slice(1)
            .some((input) => input.shell !== "/definitely/missing-shell"),
        ).toBe(true);
      }
    }),
  );

  it.effect("starts an existing $SHELL whose path contains spaces before a dash", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { join } = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-shell-path-" });
      const bin = join(root, "Jane -Doe Smith", ".local", "bin");
      yield* fs.makeDirectory(bin, { recursive: true });
      yield* fs.writeFileString(join(bin, "fish"), "");
      // Temp dirs are not POSIX-absolute on Windows, so stat maps a fixed POSIX prefix onto them.
      const fixtureFs = FileSystem.FileSystem.of({
        ...fs,
        stat: (filePath) =>
          fs.stat(
            filePath.startsWith("/shell-fixture/")
              ? join(root, filePath.slice("/shell-fixture/".length))
              : filePath,
          ),
      });
      const { manager, ptyAdapter } = yield* createManager(5, {
        env: { SHELL: "/shell-fixture/Jane -Doe Smith/.local/bin/fish -l" },
      }).pipe(
        Effect.provide(layerWithHostPlatform("darwin")),
        Effect.provideService(FileSystem.FileSystem, fixtureFs),
      );

      yield* manager.open(openInput());

      expect(ptyAdapter.spawnInputs.map((input) => input.shell)).toEqual([
        "/shell-fixture/Jane -Doe Smith/.local/bin/fish",
      ]);
    }),
  );

  it.effect("keeps missing or quoted $SHELL paths that contain spaces", () =>
    Effect.gen(function* () {
      for (const [shell, expected] of [
        ["/Users/Jane Doe/.local/bin/fish", "/Users/Jane Doe/.local/bin/fish"],
        ['"/opt/my -shell/fish" -l', "/opt/my -shell/fish"],
      ]) {
        const { manager, ptyAdapter } = yield* createManager(5, {
          env: { SHELL: shell },
        }).pipe(Effect.provide(layerWithHostPlatform("darwin")));

        yield* manager.open(openInput());

        expect(
          ptyAdapter.spawnInputs.map((input) => input.shell),
          shell,
        ).toEqual([expected]);
      }
    }),
  );

  it.effect(
    "writes completion syntax for the fallback shell instead of the configured fish shell",
    () =>
      Effect.gen(function* () {
        const env = { SHELL: "/missing/fish" };
        const { manager, ptyAdapter, baseDir } = yield* createManager(5, { env }).pipe(
          Effect.provide(layerWithHostPlatform("linux")),
        );
        ptyAdapter.spawnFailures.push(new Error("spawn fish ENOENT"));
        const written = yield* Deferred.make<void>();
        const terminals = TerminalManager.TerminalManager.of({
          ...manager,
          write: (input) =>
            manager.write(input).pipe(Effect.tap(() => Deferred.succeed(written, undefined))),
        });
        const runner = yield* ProjectSetupScriptRunner.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(TerminalManager.TerminalManager, terminals),
              WorkspaceAcquisitionTestkit.layer,
              Layer.mock(UpdateDrainAdmission.UpdateDrainAdmission)({
                admit: (_kind, effect) => effect,
              }),
              Layer.mock(ProjectService.ProjectService)({}),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getThreadShell: () => Effect.succeed(null),
              }),
              ServerSettings.layerTest(),
              Layer.succeed(HostProcess.Platform, "linux"),
              Layer.succeed(HostProcess.Environment, env),
            ),
          ),
        );
        yield* runner.runForThread({
          threadId: "thread-setup-fallback",
          worktreePath: baseDir,
          project: {
            id: ProjectId.make("project-setup-fallback"),
            workspaceRoot: baseDir,
            scripts: [
              {
                id: "setup",
                name: "Setup",
                command: "echo setup-ready",
                icon: "play",
                runOnWorktreeCreate: true,
              },
            ],
          },
          observeCompletion: {},
        });
        const process = ptyAdapter.processes[0]!;
        process.emitData("\x1b[?2004h");
        yield* Deferred.await(written);
        const command = process.writes[0]!;
        expect(command).toContain('"$?"');
      }),
  );

  it.effect.each([
    { platform: "win32", shell: String.raw`C:\Program Files\Git\bin\bash.exe` },
    { platform: "linux", shell: "/opt/custom shell/bin/bash" },
  ] as const)("prefers the configured terminal shell on $platform: $shell", ({ platform, shell }) =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5, {
        env: { T3CODE_TERMINAL_SHELL: ` ${shell} `, SHELL: "/bin/zsh" },
      }).pipe(Effect.provide(layerWithHostPlatform(platform)));

      yield* manager.open(openInput());

      expect(ptyAdapter.spawnInputs[0]?.shell).toBe(shell);
    }),
  );

  it.effect("lets script terminals keep the default shell without changing other terminals", () =>
    Effect.gen(function* () {
      const gitBash = String.raw`C:\Program Files\Git\bin\bash.exe`;
      const { manager, ptyAdapter } = yield* createManager(5, {
        env: { T3CODE_TERMINAL_SHELL: gitBash },
      }).pipe(Effect.provide(layerWithHostPlatform("win32")));

      yield* manager.open(openInput({ env: { T3CODE_TERMINAL_SHELL: "" } }));
      yield* manager.open(openInput({ terminalId: "interactive" }));

      expect(ptyAdapter.spawnInputs.map((input) => input.shell)).toEqual(["pwsh.exe", gitBash]);
    }),
  );

  // POSIX exec failures are asynchronous in node-pty; ConPTY has a separate readiness protocol.
  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "resolves configured shells and falls back from invalid paths with the real PTY adapter",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-real-shell-" });
        const nonExecutable = path.join(baseDir, "not-executable");
        yield* fs.writeFileString(nonExecutable, "#!/bin/sh\nexit 0\n");
        yield* fs.chmod(nonExecutable, 0o644);
        const ptyAdapter = yield* PtyAdapter.PtyAdapter.pipe(Effect.provide(NodePtyAdapter.layer));
        const toolsDir = path.join(baseDir, "tools");
        const customShell = path.join(toolsDir, "custom-shell");
        yield* fs.makeDirectory(toolsDir);
        yield* fs.writeFileString(customShell, "#!/bin/sh\nexec /bin/sh\n");
        yield* fs.chmod(customShell, 0o755);
        const spacedDir = path.join(baseDir, "shells ");
        const spacedShell = path.join(spacedDir, "custom-shell");
        yield* fs.makeDirectory(spacedDir);
        yield* fs.writeFileString(spacedShell, "#!/bin/sh\nexec /bin/sh\n");
        yield* fs.chmod(spacedShell, 0o755);
        for (const { shell, searchPath, cwd, expectedShell } of [
          { shell: path.join(baseDir, "missing"), searchPath: "/bin", expectedShell: "/bin/sh" },
          { shell: nonExecutable, searchPath: "/bin", expectedShell: "/bin/sh" },
          { shell: "custom-shell", searchPath: "./tools", expectedShell: customShell },
          { shell: "custom-shell", searchPath: toolsDir, expectedShell: customShell },
          { shell: "custom-shell", searchPath: '"./tools"', expectedShell: customShell },
          { shell: "custom-shell", searchPath: ":/bin", cwd: toolsDir, expectedShell: customShell },
          { shell: "custom-shell", searchPath: `${spacedDir}:/bin`, expectedShell: spacedShell },
        ] as ReadonlyArray<{
          shell: string;
          searchPath: string;
          cwd?: string;
          expectedShell: string;
        }>) {
          const spawnedShells: string[] = [];
          const manager = yield* TerminalManager.makeWithOptions({
            logsDir: path.join(baseDir, "logs"),
            ptyAdapter: {
              spawn: (input) => {
                spawnedShells.push(input.shell);
                return ptyAdapter.spawn(input);
              },
            },
            shellResolver: () => "/bin/sh",
            env: { ...process.env, T3CODE_TERMINAL_SHELL: shell, PATH: searchPath },
          });
          const snapshot = yield* manager.open(openInput({ cwd: cwd ?? baseDir }));
          expect(spawnedShells).toEqual([expectedShell]);
          expect(snapshot.status).toBe("running");
          yield* manager.close({ threadId: "thread-1" });
        }
      }).pipe(Effect.provide(WorkspaceAcquisitionTestkit.layer)),
  );

  it.effect("preserves Windows Path casing when appending managed ACP binaries", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cacheDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-terminal-acp-path-",
      });
      const installBin = path.join(
        cacheDir,
        "tools",
        "example-agent",
        "1.2.3",
        "windows-x86_64",
        "bin",
      );
      yield* fileSystem.makeDirectory(installBin, { recursive: true });
      yield* fileSystem.makeDirectory(path.join(cacheDir, "acp-registry"), { recursive: true });
      yield* fileSystem.writeFileString(
        path.join(cacheDir, "acp-registry", "registry.json"),
        encodeUnknownJson({
          version: "1.0.0",
          agents: [
            {
              id: "example-agent",
              name: "Example Agent",
              version: "1.2.3",
              description: "ACP Registry test agent",
              distribution: {
                binary: {
                  "windows-x86_64": {
                    archive: "https://registry.test/example-agent.zip",
                    cmd: "bin/example-agent.exe",
                  },
                },
              },
            },
          ],
        }),
      );
      const { manager, ptyAdapter } = yield* createManager(5, {
        managedBinaryCacheDir: cacheDir,
        managedBinaryToolsDir: path.join(cacheDir, "tools"),
        env: {
          ComSpec: "C:\\Windows\\System32\\cmd.exe",
          Path: "C:\\Windows\\System32",
          SystemRoot: "C:\\Windows",
        },
      }).pipe(
        Effect.provide(
          Layer.merge(
            layerWithHostPlatform("win32"),
            Layer.succeed(HostProcess.Architecture, "x64"),
          ),
        ),
      );

      yield* manager.open(openInput());

      const spawnEnv = ptyAdapter.spawnInputs[0]?.env;
      expect(spawnEnv?.PATH).toBeUndefined();
      expect(spawnEnv?.Path).toBe(`C:\\Windows\\System32;${installBin}`);
    }),
  );

  it.effect("falls back to built-in PowerShell by absolute path on Windows", () =>
    Effect.gen(function* () {
      const ptyAdapter = new FakePtyAdapter();
      const { manager } = yield* createManager(5, {
        ptyAdapter,
        env: {
          T3CODE_TERMINAL_SHELL: "C:\\missing\\custom-shell.exe",
          ComSpec: "C:\\Windows\\System32\\cmd.exe",
          PATH: "C:\\Windows\\System32",
          SystemRoot: "C:\\Windows",
        },
      }).pipe(Effect.provide(layerWithHostPlatform("win32")));
      ptyAdapter.spawnFailures.push(
        new Error("spawn custom-shell.exe ENOENT"),
        new Error("spawn pwsh.exe ENOENT"),
      );

      yield* manager.open(openInput());

      expect(ptyAdapter.spawnInputs.map((input) => input.shell)).toEqual([
        "C:\\missing\\custom-shell.exe",
        "pwsh.exe",
        "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      ]);
      expect(ptyAdapter.spawnInputs[1]?.args).toEqual(POWERSHELL_ARGS);
      expect(ptyAdapter.spawnInputs[2]?.args).toEqual(POWERSHELL_ARGS);
    }),
  );

  it.effect("closes an idle cmd fallback before rejecting its completion wrapper", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter, baseDir } = yield* createManager(5, {
        env: { SystemRoot: "C:\\Windows" },
        subprocessInspector: () =>
          Effect.succeed({
            hasRunningSubprocess: false,
            childCommand: null,
            processIds: [],
          }),
      }).pipe(Effect.provide(layerWithHostPlatform("win32")));
      ptyAdapter.spawnFailures.push(
        new Error("spawn pwsh ENOENT"),
        new Error("spawn WindowsPowerShell ENOENT"),
        new Error("spawn powershell ENOENT"),
      );
      const runner = yield* ProjectSetupScriptRunner.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(TerminalManager.TerminalManager, manager),
            WorkspaceAcquisitionTestkit.layer,
            Layer.mock(UpdateDrainAdmission.UpdateDrainAdmission)({
              admit: (_kind, effect) => effect,
            }),
            Layer.mock(ProjectService.ProjectService)({}),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThreadShell: () => Effect.succeed(null),
            }),
            ServerSettings.layerTest(),
          ),
        ),
      );
      const error = yield* runner
        .runForThread({
          threadId: "thread-cmd-fallback",
          worktreePath: baseDir,
          project: {
            id: ProjectId.make("project-cmd-fallback"),
            workspaceRoot: baseDir,
            scripts: [
              {
                id: "setup",
                name: "Setup",
                command: "echo setup-ready",
                icon: "play",
                runOnWorktreeCreate: true,
              },
            ],
          },
          observeCompletion: {},
        })
        .pipe(Effect.flip);

      expect(error._tag).toBe("ProjectSetupScriptUnsupportedShellError");
      expect(ptyAdapter.spawnInputs.at(-1)?.shell).toBe("C:\\Windows\\System32\\cmd.exe");
      expect(ptyAdapter.processes[0]?.writes).toEqual([]);
      expect(ptyAdapter.processes[0]?.killed).toBe(true);
    }),
  );

  it.effect("turns off fish terminal queries unless the user chose query-term", () =>
    Effect.gen(function* () {
      for (const [platform, env, runtimeEnv, expected] of [
        ["linux", {}, {}, { fish_features: "no-query-term" }],
        [
          "linux",
          { fish_features: "qmark-noglob" },
          {},
          { fish_features: "qmark-noglob,no-query-term" },
        ],
        [
          "linux",
          { fish_features: "qmark-noglob,query-term" },
          {},
          { fish_features: "qmark-noglob,query-term" },
        ],
        [
          "linux",
          { fish_features: "qmark-noglob,no-query-term" },
          {},
          { fish_features: "qmark-noglob,no-query-term" },
        ],
        [
          "linux",
          { fish_features: "query-term" },
          { fish_features: "qmark-noglob" },
          { fish_features: "qmark-noglob,no-query-term" },
        ],
        [
          "win32",
          { FISH_FEATURES: "qmark-noglob" },
          {},
          { FISH_FEATURES: "qmark-noglob,no-query-term" },
        ],
        [
          "win32",
          { Fish_Features: "qmark-noglob,query-term" },
          {},
          { Fish_Features: "qmark-noglob,query-term" },
        ],
        [
          "win32",
          { FISH_FEATURES: "qmark-noglob,no-query-term" },
          {},
          { FISH_FEATURES: "qmark-noglob,no-query-term" },
        ],
        [
          "win32",
          { Fish_Features: "query-term" },
          { fish_features: "qmark-noglob" },
          { Fish_Features: "qmark-noglob,no-query-term" },
        ],
        [
          "win32",
          { FISH_FEATURES: "no-query-term" },
          { fish_features: "qmark-noglob,query-term" },
          { FISH_FEATURES: "qmark-noglob,query-term" },
        ],
      ] as const) {
        const { manager, ptyAdapter } = yield* createManager(5, {
          env,
        }).pipe(Effect.provide(layerWithHostPlatform(platform)));
        yield* manager.open(openInput({ env: runtimeEnv }));
        const fishFeatures = Object.fromEntries(
          Object.entries(ptyAdapter.spawnInputs[0]!.env).filter(
            ([key]) => key.toLowerCase() === "fish_features",
          ),
        );
        expect.soft(fishFeatures, JSON.stringify({ platform, env, runtimeEnv })).toEqual(expected);
      }
    }),
  );

  it.effect.each([
    {
      platform: "linux",
      parentEnv: { TERM_PROGRAM: "Apple_Terminal", TERM_PROGRAM_VERSION: "455" },
      runtimeEnv: { TERM_PROGRAM: "", TERM_PROGRAM_VERSION: "custom-version" },
    },
    {
      platform: "win32",
      parentEnv: { term_program: "Apple_Terminal", Term_Program_Version: "455" },
      runtimeEnv: { Term_Program: "", term_program_version: "custom-version" },
    },
  ] as const)(
    "identifies as T3 Code unless the terminal env overrides it on $platform",
    ({ platform, parentEnv, runtimeEnv }) =>
      Effect.gen(function* () {
        const originalEnv = { ...parentEnv };
        const env = Object.freeze(parentEnv);
        const { manager, ptyAdapter } = yield* createManager(5, { env }).pipe(
          Effect.provide(layerWithHostPlatform(platform)),
        );

        yield* manager.open(openInput());
        yield* manager.open(openInput({ terminalId: "override", env: runtimeEnv }));

        expect(ptyAdapter.spawnInputs).toHaveLength(2);
        for (const [index, expected] of [
          { TERM_PROGRAM: "t3code", TERM_PROGRAM_VERSION: packageJson.version },
          { TERM_PROGRAM: "", TERM_PROGRAM_VERSION: "custom-version" },
        ].entries()) {
          const spawnEnv = ptyAdapter.spawnInputs[index]!.env;
          for (const [key, value] of Object.entries(expected)) {
            expect
              .soft(
                Object.entries(spawnEnv)
                  .filter(([candidate]) => candidate.toUpperCase() === key)
                  .map(([, entryValue]) => entryValue),
                `${index === 0 ? "default" : "override"} ${key}`,
              )
              .toEqual([value]);
          }
        }
        expect(env).toEqual(originalEnv);
      }),
  );

  it.effect("binds action terminals to the server settings path over shell overrides", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5, {
        env: {
          T3CODE_LOCAL_CI_SETTINGS_PATH: "/inherited/settings.json",
          T3CODE_PR_WATCH_SETTINGS_PATH: "/inherited/watch-settings.json",
        },
        localCiSettingsPath: "/server/custom-state/settings.json",
      });
      yield* manager.open(
        openInput({
          env: {
            T3CODE_LOCAL_CI_SETTINGS_PATH: "/client/settings.json",
            T3CODE_PR_WATCH_SETTINGS_PATH: "/client/watch-settings.json",
          },
        }),
      );
      expect(ptyAdapter.spawnInputs[0]?.env.T3CODE_LOCAL_CI_SETTINGS_PATH).toBe(
        "/server/custom-state/settings.json",
      );
      expect(ptyAdapter.spawnInputs[0]?.env.T3CODE_PR_WATCH_SETTINGS_PATH).toBe(
        "/server/custom-state/settings.json",
      );
    }),
  );

  it.effect("filters app runtime env variables from terminal sessions", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5, {
        env: {
          PORT: "5173",
          T3CODE_PORT: "3773",
          T3CODE_THREAD_ID: "server-thread",
          VITE_DEV_SERVER_URL: "http://localhost:5173",
          TEST_TERMINAL_KEEP: "keep-me",
          TMUX: "/tmp/tmux-1000/default,1234,0",
          TMUX_PANE: "%3",
          ZELLIJ_SESSION_NAME: "work",
          ZELLIJ_CONFIG_DIR: "/home/user/.config/zellij",
        },
      });
      yield* manager.open(openInput());
      yield* manager.open(
        openInput({
          terminalId: "explicit",
          env: { TMUX_PANE: "%9", T3CODE_THREAD_ID: "client-thread" },
        }),
      );
      const spawnInput = ptyAdapter.spawnInputs[0];
      expect(spawnInput).toBeDefined();
      if (!spawnInput) return;

      expect(spawnInput.env.PORT).toBeUndefined();
      expect(spawnInput.env.T3CODE_PORT).toBeUndefined();
      expect(spawnInput.env.T3CODE_THREAD_ID).toBe("thread-1");
      expect(ptyAdapter.spawnInputs[1]?.env.T3CODE_THREAD_ID).toBe("thread-1");
      expect(spawnInput.env.VITE_DEV_SERVER_URL).toBeUndefined();
      expect(spawnInput.env.TEST_TERMINAL_KEEP).toBe("keep-me");
      expect(spawnInput.env.TMUX).toBeUndefined();
      expect(spawnInput.env.TMUX_PANE).toBeUndefined();
      expect(spawnInput.env.ZELLIJ_SESSION_NAME).toBeUndefined();
      expect(spawnInput.env.ZELLIJ_CONFIG_DIR).toBe("/home/user/.config/zellij");
      expect(ptyAdapter.spawnInputs[1]?.env.TMUX_PANE).toBe("%9");
    }),
  );

  it.effect("strips AppImage runtime env from terminal sessions", () =>
    Effect.gen(function* () {
      const appDir = "/tmp/.mount_T3Codeabc123";
      const { manager, ptyAdapter } = yield* createManager(5, {
        env: {
          APPIMAGE: "/home/user/T3-Code.AppImage",
          APPDIR: appDir,
          ARGV0: "/home/user/T3-Code.AppImage",
          OWD: "/home/user/project",
          PATH: `${appDir}/usr/bin:${appDir}:/usr/local/bin:/usr/bin:/bin`,
          LD_LIBRARY_PATH: `${appDir}/usr/lib:/home/user/.local/lib`,
          XDG_DATA_DIRS: `${appDir}/usr/share:/usr/local/share:/usr/share`,
          GSETTINGS_SCHEMA_DIR: `${appDir}/usr/share/glib-2.0/schemas`,
          TEST_TERMINAL_KEEP: "keep-me",
        },
      });
      yield* manager.open(openInput());
      const spawnInput = ptyAdapter.spawnInputs[0];
      expect(spawnInput).toBeDefined();
      if (!spawnInput) return;

      expect(spawnInput.env.APPIMAGE).toBeUndefined();
      expect(spawnInput.env.APPDIR).toBeUndefined();
      expect(spawnInput.env.ARGV0).toBeUndefined();
      expect(spawnInput.env.OWD).toBeUndefined();
      expect(spawnInput.env.PATH).toBe("/usr/local/bin:/usr/bin:/bin");
      expect(spawnInput.env.LD_LIBRARY_PATH).toBe("/home/user/.local/lib");
      expect(spawnInput.env.XDG_DATA_DIRS).toBe("/usr/local/share:/usr/share");
      expect(spawnInput.env.GSETTINGS_SCHEMA_DIR).toBeUndefined();
      expect(spawnInput.env.TEST_TERMINAL_KEEP).toBe("keep-me");
    }),
  );

  it.effect("resolves a provider instance environment before spawning", () =>
    Effect.gen(function* () {
      const providerInstanceId = ProviderInstanceId.make("codex_work");
      const { manager, ptyAdapter } = yield* createManager(5, {
        env: { T3CODE_SECRET: "server-only" },
        resolveProviderInstanceEnvironment: (requestedId, env) =>
          Effect.succeed({
            ...env,
            PROVIDER_SECRET: requestedId === providerInstanceId ? "secret-value" : "wrong",
            CODEX_HOME: "/accounts/codex-work",
          }),
      });

      const snapshot = yield* manager.open(
        openInput({ providerInstanceId, env: { CLIENT_FLAG: "1" } }),
      );

      expect(ptyAdapter.spawnInputs[0]?.env.PROVIDER_SECRET).toBe("secret-value");
      expect(ptyAdapter.spawnInputs[0]?.env.CODEX_HOME).toBe("/accounts/codex-work");
      expect(ptyAdapter.spawnInputs[0]?.env.CLIENT_FLAG).toBe("1");
      expect(ptyAdapter.spawnInputs[0]?.env.T3CODE_SECRET).toBeUndefined();
      expect(snapshot).not.toHaveProperty("env");
      expect(snapshot).not.toHaveProperty("providerInstanceId");
    }),
  );

  it.effect("expands a provider home named in any case on Windows", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const home = yield* HostProcess.HomeDirectory;
      const { manager, ptyAdapter } = yield* createManager(5, {
        env: { GROK_HOME: "C:\\inherited-grok" },
      });

      yield* manager.open(openInput({ env: { grok_home: "~/.grok-work" } }));

      expect(ptyAdapter.spawnInputs[0]?.env.GROK_HOME).toBe(path.join(home, ".grok-work"));
    }).pipe(Effect.provide(layerWithHostPlatform("win32"))),
  );

  it.effect("fails closed when a provider instance is missing", () =>
    Effect.gen(function* () {
      const providerInstanceId = ProviderInstanceId.make("deleted_instance");
      const { manager, ptyAdapter } = yield* createManager(5, {
        resolveProviderInstanceEnvironment: (requestedId) =>
          Effect.fail(
            new TerminalProviderInstanceNotFoundError({
              providerInstanceId: ProviderInstanceId.make(requestedId),
            }),
          ),
      });

      const error = yield* manager.open(openInput({ providerInstanceId })).pipe(Effect.flip);

      assert.deepStrictEqual(
        error,
        new TerminalProviderInstanceNotFoundError({ providerInstanceId }),
      );
      expect(ptyAdapter.spawnInputs).toHaveLength(0);
    }),
  );

  it.effect.each([
    {
      name: "Codex home",
      driver: "codex",
      variable: "CODEX_HOME",
      config: { homePath: "/configured/codex" },
      expectedHome: "/configured/codex",
    },
    {
      name: "Codex shadow home",
      driver: "codex",
      variable: "CODEX_HOME",
      config: { homePath: "/configured/codex", shadowHomePath: "/configured/codex-shadow" },
      expectedHome: "/configured/codex-shadow",
    },
    {
      name: "Claude home",
      driver: "claudeAgent",
      variable: "CLAUDE_CONFIG_DIR",
      config: { homePath: "/configured/claude" },
      expectedHome: "/configured/claude",
    },
  ])("prefers $name over the instance environment", ({ driver, variable, config, expectedHome }) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const serverSettings = yield* ServerSettings.ServerSettingsService;
      const environment = yield* TerminalManager.resolveProviderInstanceTerminalEnvironment({
        deriveProviderInstanceConfigMap,
        serverSettings,
        path,
        rawProviderInstanceId: "configured_home",
        env: undefined,
      });

      expect(environment[variable]).toBe(path.resolve(expectedHome));
    }).pipe(
      Effect.provide(
        ServerSettings.layerTest({
          providerInstances: {
            [ProviderInstanceId.make("configured_home")]: {
              driver: ProviderDriverKind.make(driver),
              environment: [{ name: variable, value: "~/.environment-account", sensitive: false }],
              config,
            },
          },
        }),
      ),
    ),
  );

  it.effect("restarts a running terminal when the resolved provider environment changes", () =>
    Effect.gen(function* () {
      const providerInstanceId = ProviderInstanceId.make("codex_work");
      let providerSecret = "first-secret";
      const { manager, ptyAdapter } = yield* createManager(5, {
        resolveProviderInstanceEnvironment: () =>
          Effect.succeed({ PROVIDER_SECRET: providerSecret }),
      });

      yield* manager.open(openInput({ providerInstanceId }));
      providerSecret = "second-secret";
      yield* manager.open(openInput({ providerInstanceId }));

      expect(ptyAdapter.processes[0]?.killed).toBe(true);
      expect(ptyAdapter.spawnInputs).toHaveLength(2);
      expect(ptyAdapter.spawnInputs[1]?.env.PROVIDER_SECRET).toBe("second-secret");
    }),
  );

  it.effect("force-kills a closed terminal that ignores SIGTERM when the manager shuts down", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const { manager, ptyAdapter } = yield* createManager(5, {
        processKillGraceMs: 1_000,
      }).pipe(Effect.provideService(Scope.Scope, scope));
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0]!;
      const sigterm = yield* Deferred.make<void>();
      process.onKill = (signal) => {
        if (signal === "SIGTERM") Deferred.doneUnsafe(sigterm, Effect.void);
      };
      yield* manager.close({ threadId: "thread-1" });
      yield* Deferred.await(sigterm);

      const shutdown = yield* Scope.close(scope, Exit.void).pipe(Effect.forkChild);
      yield* TestClock.adjust("1 second");
      yield* Fiber.join(shutdown);

      const platform = yield* HostProcess.Platform;
      expect(process.killSignals).toEqual(
        platform === "win32" ? ["SIGTERM", "SIGKILL"] : ["SIGHUP", "SIGTERM", "SIGKILL"],
      );
      expect(process.exitListenerCount).toBe(0);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("attaches to a running provider terminal without resolving the provider again", () =>
    Effect.gen(function* () {
      const providerInstanceId = ProviderInstanceId.make("codex_work");
      let providerAvailable = true;
      const { manager, ptyAdapter } = yield* createManager(5, {
        resolveProviderInstanceEnvironment: (requestedId) =>
          providerAvailable
            ? Effect.succeed({ PROVIDER_SECRET: "secret-value" })
            : Effect.fail(
                new TerminalProviderInstanceNotFoundError({
                  providerInstanceId: ProviderInstanceId.make(requestedId),
                }),
              ),
      });
      yield* manager.open(openInput({ providerInstanceId }));
      providerAvailable = false;
      const events: TerminalAttachStreamEvent[] = [];

      const unsubscribe = yield* manager.attachStream(
        { ...openInput({ providerInstanceId }), restartIfNotRunning: true },
        (event) => Effect.sync(() => events.push(event)),
      );
      unsubscribe();

      expect(events[0]?.type).toBe("snapshot");
      expect(ptyAdapter.spawnInputs).toHaveLength(1);
      expect(ptyAdapter.processes[0]?.killed).toBe(false);
    }),
  );

  it.effect("starts bash as a login shell on macOS and Windows", () =>
    Effect.gen(function* () {
      for (const [platform, shell, args] of [
        ["darwin", "/bin/bash", ["-l"]],
        ["darwin", "/opt/homebrew/bin/bash", ["-l"]],
        ["linux", "/bin/bash", undefined],
        ["win32", "C:\\Program Files\\Git\\bin\\bash.exe", ["--login", "-i"]],
        ["win32", "C:/Program Files/Git/bin/bash.exe", ["--login", "-i"]],
        ["darwin", "/bin/zsh", ["-o", "nopromptsp"]],
        ["linux", "/bin/zsh", ["-o", "nopromptsp"]],
        ["linux", "/opt/team\\zsh", undefined],
        ["win32", "pwsh.exe", POWERSHELL_ARGS],
      ] as const) {
        const { manager, ptyAdapter } = yield* createManager(5, {
          shellResolver: () => shell,
        }).pipe(Effect.provide(layerWithHostPlatform(platform)));
        yield* manager.open(openInput());
        expect.soft(ptyAdapter.spawnInputs[0]?.args, `${platform} ${shell}`).toEqual(args);
      }
    }),
  );
  it.effect("removes evicted terminals from an existing metadata subscription", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5, {
        maxRetainedInactiveSessions: 1,
      });
      const first = openInput({ threadId: "first" });
      const second = openInput({ threadId: "second" });
      const exited = yield* Deferred.make<void>();
      const closed = yield* Deferred.make<void>();
      const liveIds = new Set<string>();
      const unsubscribe = yield* manager.subscribeMetadata((event) =>
        Effect.gen(function* () {
          if (event.type === "snapshot") {
            liveIds.clear();
            for (const terminal of event.terminals) liveIds.add(terminal.threadId);
          } else if (event.type === "upsert") {
            liveIds.add(event.terminal.threadId);
            if (event.terminal.threadId === first.threadId && event.terminal.status === "exited") {
              yield* Deferred.succeed(exited, undefined);
            }
          } else {
            liveIds.delete(event.threadId);
            if (event.threadId === second.threadId) yield* Deferred.succeed(closed, undefined);
          }
        }),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      yield* manager.open(first);
      yield* manager.open(second);
      ptyAdapter.processes[0]!.emitExit({ exitCode: 0, signal: null });
      yield* Deferred.await(exited);
      expect(liveIds.has(first.threadId)).toBe(true);

      yield* manager.close(second);
      yield* Deferred.await(closed);

      const freshIds: string[] = [];
      const stop = yield* manager.subscribeMetadata((event) =>
        Effect.sync(() => {
          if (event.type === "snapshot") {
            freshIds.push(...event.terminals.map((terminal) => terminal.threadId));
          }
        }),
      );
      stop();
      expect(freshIds).toEqual([]);
      expect(liveIds.has(first.threadId)).toBe(false);
    }),
  );

  it.effect("keeps a slow terminal available for reattachment after another terminal starts", () =>
    Effect.gen(function* () {
      const ptyAdapter = new GatedPtyAdapter();
      const { manager, baseDir } = yield* createManager(5, {
        ptyAdapter,
        maxRetainedInactiveSessions: 1,
      });
      const slow = openInput({ threadId: "first", cwd: baseDir });
      const gate = {
        spawning: yield* Deferred.make<void>(),
        release: yield* Deferred.make<void>(),
      };
      yield* Effect.addFinalizer(() => Deferred.succeed(gate.release, undefined));
      ptyAdapter.gate = gate;
      const opening = yield* manager.open(slow).pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(gate.spawning);
      yield* Effect.gen(function* () {
        yield* manager.open(openInput({ threadId: "second" }));
        ptyAdapter.spawnFailures.push(new Error("forkpty(3) failed."));
        expect((yield* manager.open(openInput({ threadId: "third" }))).status).toBe("error");
      }).pipe(Effect.ensuring(Deferred.succeed(gate.release, undefined)));
      expect((yield* Fiber.join(opening)).status).toBe("running");

      const events: TerminalAttachStreamEvent[] = [];
      const stop = yield* manager.attachStream({ ...slow, resume: true }, (event) =>
        Effect.sync(() => events.push(event)),
      );
      stop();
      expect(events[0]?.type).toBe("snapshot");
    }),
  );

  it.effect("removes terminal metadata subscriptions when initial delivery fails", () =>
    Effect.gen(function* () {
      const { manager } = yield* createManager();
      yield* manager.open(openInput({ threadId: "existing-thread" }));

      const leakedLiveEvents = yield* Ref.make(0);
      const exit = yield* Effect.exit(
        manager.subscribeMetadata((event) =>
          event.type === "snapshot"
            ? Effect.die("snapshot listener failed")
            : Ref.update(leakedLiveEvents, (count) => count + 1),
        ),
      );

      expect(Exit.isFailure(exit)).toBe(true);

      yield* manager.open(openInput({ threadId: "new-thread" }));
      expect(yield* Ref.get(leakedLiveEvents)).toBe(0);
    }),
  );

  it.effect("finishes shell startup when its creating attachment is cancelled", () =>
    Effect.gen(function* () {
      const ptyAdapter = new GatedPtyAdapter();
      const { manager } = yield* createManager(5, { ptyAdapter });
      const input = openInput();
      const gate = {
        spawning: yield* Deferred.make<void>(),
        release: yield* Deferred.make<void>(),
      };
      ptyAdapter.gate = gate;
      const consumer = yield* Stream.runDrain(
        manager.attachOutputStream(input, "startup-viewer"),
      ).pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(gate.spawning);
      const cancelled = yield* Fiber.interrupt(consumer).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Deferred.succeed(gate.release, undefined);
      yield* Fiber.join(cancelled);

      const snapshots: TerminalAttachStreamEvent[] = [];
      const stop = yield* manager.attachStream(input, (event) =>
        Effect.sync(() => {
          snapshots.push(event);
        }),
      );
      stop();
      expect(snapshots).toMatchObject([
        { type: "snapshot", snapshot: { status: "running", pid: ptyAdapter.processes[0]?.pid } },
      ]);
      expect(ptyAdapter.processes).toHaveLength(1);
    }),
  );

  it.effect("attaches to a working shell after the original open is interrupted", () =>
    Effect.gen(function* () {
      const ptyAdapter = new GatedPtyAdapter();
      const { manager } = yield* createManager(5, { ptyAdapter });
      const input = openInput();
      const gate = {
        spawning: yield* Deferred.make<void>(),
        release: yield* Deferred.make<void>(),
      };
      ptyAdapter.gate = gate;
      const opening = yield* manager.open(input).pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(gate.spawning);
      const cancelled = yield* Fiber.interrupt(opening).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Deferred.succeed(gate.release, undefined);
      yield* Fiber.join(cancelled);

      const events: TerminalAttachStreamEvent[] = [];
      const stop = yield* manager.attachStream(input, (event) =>
        Effect.sync(() => {
          events.push(event);
        }),
      );
      stop();
      const first = events[0];
      expect(first?.type === "snapshot" ? first.snapshot.status : first?.type).toBe("running");
    }),
  );

  it.effect("resyncs bounded history and follows close/reopen across a stalled stream", () =>
    Effect.gen(function* () {
      const ptyAdapter = new GatedPtyAdapter();
      const historyByteLimit = 64 * 1024;
      const { manager, baseDir } = yield* createManager(5, { ptyAdapter, historyByteLimit });
      const input = openInput();
      const pull = yield* Stream.toPull(manager.attachOutputStream(input, "stalled-viewer"));
      expect(yield* pull).toMatchObject([{ type: "snapshot", snapshot: { history: "" } }]);
      const process = ptyAdapter.processes[0]!;
      yield* publishPastOutputBudget(manager, process);

      const resumed = yield* pull;
      expect(resumed).toHaveLength(1);
      expect(resumed[0]?.type).toBe("snapshot");
      if (resumed[0]?.type !== "snapshot") throw new Error("Expected a recovery snapshot");
      expect(Buffer.byteLength(resumed[0].snapshot.history)).toBeLessThanOrEqual(historyByteLimit);
      expect(resumed[0].snapshot.history.endsWith("last\n")).toBe(true);
      process.emitData("after recovery\n");
      expect(yield* pull).toMatchObject([{ type: "output", data: "after recovery\n" }]);
      expect(ptyAdapter.spawnInputs).toHaveLength(1);

      yield* publishPastOutputBudget(manager, process);
      yield* manager.close(input);
      expect(yield* pull).toEqual([
        {
          type: "closed",
          threadId: input.threadId,
          terminalId: input.terminalId,
          deleteHistory: false,
        },
      ]);
      expect(ptyAdapter.spawnInputs).toHaveLength(1);
      yield* manager.open(input);
      expect(yield* pull).toMatchObject([
        { type: "snapshot", snapshot: { status: "running", pid: ptyAdapter.processes[1]!.pid } },
      ]);
      const reopenedProcess = ptyAdapter.processes[1]!;
      reopenedProcess.emitData("after reopen\n");
      expect(yield* pull).toMatchObject([{ type: "output", data: "after reopen\n" }]);

      yield* publishPastOutputBudget(manager, reopenedProcess);
      // Another workspace's spawn holds the thread lock without blocking reopen's workspace lease.
      const gate = {
        spawning: yield* Deferred.make<void>(),
        release: yield* Deferred.make<void>(),
      };
      ptyAdapter.gate = gate;
      const holder = yield* manager
        .open(openInput({ terminalId: "other", cwd: baseDir, worktreePath: baseDir }))
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(gate.spawning);
      const closed = yield* manager.close(input).pipe(Effect.forkChild({ startImmediately: true }));
      const reopened = yield* manager
        .open(input)
        .pipe(Effect.forkChild({ startImmediately: true }));
      const recovery = yield* pull.pipe(Effect.forkChild({ startImmediately: true }));
      reopenedProcess.emitData("old session\n");
      yield* Deferred.succeed(gate.release, undefined);
      yield* Fiber.join(holder);
      yield* Fiber.join(closed);
      yield* Fiber.join(reopened);

      const batch = yield* Fiber.join(recovery);
      expect(batch).toHaveLength(1);
      expect(batch[0]).toMatchObject({
        type: "snapshot",
        snapshot: { status: "running", pid: ptyAdapter.processes.at(-1)!.pid },
      });
      ptyAdapter.processes.at(-1)!.emitData("new session only\n");
      expect(yield* pull).toMatchObject([{ type: "output", data: "new session only\n" }]);
      expect(ptyAdapter.spawnInputs).toHaveLength(4);
    }),
  );

  it.effect.each([
    { recovered: true, label: "after recovery" },
    { recovered: false, label: "when cancelled before recovery" },
  ])("keeps a stalled viewer's size until its attach stream ends ($label)", ({ recovered }) =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const restored = yield* Deferred.make<void>();
      const stopWide = yield* manager.attachStream(
        openInput({ cols: 130, rows: 15 }),
        (event) =>
          event.type === "activity" && event.cols === 130 && event.rows === 15
            ? Deferred.succeed(restored, undefined).pipe(Effect.asVoid)
            : Effect.void,
        undefined,
        "wide",
      );
      yield* Effect.addFinalizer(() => Effect.sync(stopWide));
      const process = ptyAdapter.processes[0]!;

      yield* Effect.gen(function* () {
        const pull = yield* Stream.toPull(
          manager.attachOutputStream(openInput({ cols: 54, rows: 15 }), "narrow"),
        );
        expect(yield* pull).toMatchObject([{ type: "snapshot" }]);
        expect(process.resizeCalls.at(-1)).toEqual({ cols: 54, rows: 15 });
        // Overflow releases the inner subscription before any recovery pull.
        yield* publishPastOutputBudget(manager, process);
        yield* manager.resize(
          { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID, cols: 50, rows: 12 },
          "narrow",
        );
        expect(process.resizeCalls.at(-1)).toEqual({ cols: 50, rows: 12 });
        if (!recovered) return;

        expect(yield* pull).toMatchObject([{ type: "snapshot" }]);
        yield* manager.resize(
          { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID, cols: 48, rows: 12 },
          "narrow",
        );
        expect(process.resizeCalls.at(-1)).toEqual({ cols: 48, rows: 12 });
      }).pipe(Effect.scoped);

      yield* Deferred.await(restored);
      expect(process.resizeCalls.at(-1)).toEqual({ cols: 130, rows: 15 });
    }),
  );

  it.effect("sends bounded attach streams only the history the client retains", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const maxHistoryBytes = 9;
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0]!;
      const published = yield* Deferred.make<void>();
      const unsubscribe = yield* manager.subscribe((event) =>
        event.type === "output" && event.data === "yz\n"
          ? Deferred.succeed(published, undefined).pipe(Effect.asVoid)
          : Effect.void,
      );
      process.emitData("aaaa\nx名😀");
      process.emitData("yz\n");
      yield* Deferred.await(published);
      unsubscribe();

      const full = yield* Stream.toPull(manager.attachOutputStream(openInput(), "full"));
      const bounded = yield* Stream.toPull(
        manager.attachOutputStream({ ...openInput(), maxHistoryBytes }, "bounded"),
      );
      const expectRetained = Effect.fnUntraced(function* () {
        const [fullEvents, boundedEvents] = [yield* full, yield* bounded];
        const fullSnapshot = fullEvents.at(-1);
        if (fullSnapshot?.type !== "snapshot") throw new Error("Expected a full snapshot");
        expect(boundedEvents.at(-1)).toEqual({
          ...fullSnapshot,
          snapshot: {
            ...fullSnapshot.snapshot,
            history: retainedTerminalHistory(fullSnapshot.snapshot.history, maxHistoryBytes),
          },
        });
        return fullSnapshot.snapshot.history;
      });

      expect(yield* expectRetained()).toBe("aaaa\nx名😀yz\n");
      // The cap starts inside 名, so the tail begins at the next code point.
      expect(retainedTerminalHistory("aaaa\nx名😀yz\n", maxHistoryBytes)).toBe("😀yz\n");
      process.emitData("after\n");
      expect(yield* full).toEqual(yield* bounded);

      yield* publishPastOutputBudget(manager, process);
      expect(yield* expectRetained()).toMatch(/last\n$/);

      process.emitExit({ exitCode: 0, signal: 0 });
      expect(yield* full).toEqual(yield* bounded);
      yield* manager.attachStream({ ...openInput(), restartIfNotRunning: true }, () => Effect.void);
      yield* expectRetained();
    }),
  );

  it.effect(
    "keeps a title update hidden when the history limit cuts through the previous title",
    () =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager();
        const input = openInput();
        const live = yield* Stream.toPull(manager.attachOutputStream(input, "live"));
        yield* live;
        const process = ptyAdapter.processes[0]!;
        // UTF-8 exceeds the wire history budget while the string fits the parser's held text limit.
        process.emitData("\u001b]0;");
        yield* live;
        const titleChunk = "界".repeat(8_192);
        for (let index = 0; index < 24; index += 1) {
          process.emitData(titleChunk);
          yield* live;
        }
        // The second OSC's escape ends the first title without a separate terminator.
        process.emitData("\u001b]0;Build ");
        yield* live;

        const joining = yield* Stream.toPull(
          manager.attachOutputStream(
            { ...input, maxHistoryBytes: DEFAULT_MAX_TERMINAL_BUFFER_BYTES },
            "joining",
          ),
        );
        const [event] = yield* joining;
        if (event?.type !== "snapshot") throw new Error("Expected a terminal snapshot");
        process.emitData("progress\u0007ready\r\n");
        const [output] = yield* joining;
        if (output?.type !== "output") throw new Error("Expected live terminal output");

        const state = terminalSequenceStateAfter(0, event.snapshot.history);
        const firstVisible = terminalSequenceEnd(state, output.data);
        expect(output.data.slice(firstVisible)).toBe("ready\r\n");
      }),
  );

  it.effect.each([
    {
      name: "title with no history budget",
      pending: "\u001b]0;Build ",
      tail: "progress\u0007",
      budget: 0,
      history: "",
      viewer: "attach",
      supportsSnapshotSequenceState: true,
    },
    {
      name: "title beyond the pending prefix limit",
      pending: "\u001b]0;" + "x".repeat(4_096),
      tail: "progress\u0007",
      budget: DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
      history: "before\r\n",
      viewer: "attach",
      supportsSnapshotSequenceState: true,
    },
    ...(["attach", "observe", "resync"] as const).map((viewer) => ({
      name: `long title for a legacy ${viewer} viewer`,
      pending: "\u001b]0;" + "x".repeat(4_096),
      tail: "progress\u0007",
      budget: DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
      history: "before\r\n\u001b]",
      viewer,
      supportsSnapshotSequenceState: false,
    })),
  ] as const)(
    "keeps a snapshot's $name out of visible output",
    ({ pending, tail, budget, history, viewer, supportsSnapshotSequenceState }) =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager();
        const input = openInput();
        const live = yield* Stream.toPull(manager.attachOutputStream(input, "live"));
        yield* live;
        const process = ptyAdapter.processes[0]!;
        process.emitData("before\r\n" + pending);
        yield* live;

        const viewerInput = { ...input, supportsSnapshotSequenceState };
        const joining = yield* Stream.toPull(
          viewer === "attach"
            ? manager.attachOutputStream({ ...viewerInput, maxHistoryBytes: budget }, "joining")
            : terminalOutputStream((listener, cleanup) =>
                viewer === "observe"
                  ? manager.observeStream(viewerInput, listener, cleanup)
                  : manager.resyncStream(viewerInput, listener, cleanup),
              ),
        );
        const [event] = yield* joining;
        if (event?.type !== "snapshot") throw new Error("Expected a terminal snapshot");
        // The parser state must survive the wire schema's bounds check.
        const wireEvent = Schema.fromJsonString(TerminalAttachStreamEvent);
        const decoded = yield* Schema.decodeEffect(wireEvent)(
          yield* Schema.encodeEffect(wireEvent)(event),
        );
        if (decoded.type !== "snapshot") throw new Error("Expected a terminal snapshot");
        expect(decoded.snapshot.history).toBe(history);
        const omitted = decoded.snapshot.historySequenceState;
        expect(omitted !== undefined).toBe(supportsSnapshotSequenceState);
        const state = omitted ?? terminalSequenceStateAfter(0, decoded.snapshot.history);

        process.emitData(tail + "ready");
        const [output] = yield* joining;
        if (output?.type !== "output") throw new Error("Expected terminal output");
        expect(output.data.slice(terminalSequenceEnd(state, output.data))).toBe("ready");
      }),
  );

  it.effect("does not replay in-flight output already included in an observer snapshot", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const input = openInput();
      yield* manager.open(input);
      const reached = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const delivered = yield* Deferred.make<void>();
      // The snapshot sees history before this earlier fanout listener releases it.
      const unsubscribe = yield* manager.subscribe((event) =>
        event.type === "output" && event.data === "in flight\n"
          ? Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(release)))
          : Effect.void,
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      ptyAdapter.processes[0]!.emitData("in flight\n");
      yield* Deferred.await(reached);
      const observed: TerminalAttachStreamEvent[] = [];
      const stopObserving = yield* manager.observeStream(input, (event) =>
        Effect.gen(function* () {
          observed.push(event);
          if (event.type === "output" && event.data === "after\n") {
            yield* Deferred.succeed(delivered, undefined);
          }
        }),
      );
      yield* Effect.addFinalizer(() => Effect.sync(stopObserving));
      expect(observed).toMatchObject([{ type: "snapshot", snapshot: { history: "in flight\n" } }]);
      yield* Deferred.succeed(release, undefined);
      ptyAdapter.processes[0]!.emitData("after\n");
      yield* Deferred.await(delivered);
      expect(observed.filter((event) => event.type === "output")).toMatchObject([
        { data: "after\n" },
      ]);
    }),
  );

  it.effect("observes terminal history and live output without changing the process", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const opened = yield* manager.open(openInput({ env: { OBSERVER_TEST: "original" } }));
      const process = ptyAdapter.processes[0]!;
      const historyReceived = yield* Deferred.make<void>();
      const unsubscribeHistory = yield* manager.subscribe((event) =>
        event.type === "output"
          ? Deferred.succeed(historyReceived, undefined).pipe(Effect.asVoid)
          : Effect.void,
      );
      process.emitData("existing history\n");
      yield* Deferred.await(historyReceived);
      unsubscribeHistory();

      const observed = yield* Ref.make<ReadonlyArray<TerminalAttachStreamEvent>>([]);
      const liveReceived = yield* Deferred.make<void>();
      const unsubscribe = yield* manager.observeStream(
        { threadId: opened.threadId, terminalId: opened.terminalId },
        (event) =>
          Ref.update(observed, (events) => [...events, event]).pipe(
            Effect.andThen(
              event.type === "output"
                ? Deferred.succeed(liveReceived, undefined).pipe(Effect.asVoid)
                : Effect.void,
            ),
          ),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      process.emitData("live output\n");
      yield* Deferred.await(liveReceived);

      expect(yield* Ref.get(observed)).toMatchObject([
        {
          type: "snapshot",
          snapshot: {
            cwd: opened.cwd,
            worktreePath: opened.worktreePath,
            pid: opened.pid,
            history: "existing history\n",
          },
        },
        { type: "output", data: "live output\n" },
      ]);
      expect(ptyAdapter.spawnInputs).toHaveLength(1);
      expect(ptyAdapter.spawnInputs[0]?.env.OBSERVER_TEST).toBe("original");
      expect(process.resizeCalls).toEqual([]);
      expect(process.writes).toEqual([]);
      expect(process.killSignals).toEqual([]);
    }),
  );

  it.effect("observes exited terminals without restarting and rejects missing sessions", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const missingEvents: TerminalAttachStreamEvent[] = [];
      const missing = yield* manager
        .observeStream({ threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID }, (event) =>
          Effect.sync(() => {
            missingEvents.push(event);
          }),
        )
        .pipe(Effect.flip);
      expect(missing._tag).toBe("TerminalSessionLookupError");
      expect(ptyAdapter.spawnInputs).toEqual([]);

      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0]!;
      const exited = yield* Deferred.make<void>();
      const unsubscribeExit = yield* manager.subscribe((event) =>
        event.type === "exited"
          ? Deferred.succeed(exited, undefined).pipe(Effect.asVoid)
          : Effect.void,
      );
      process.emitExit({ exitCode: 7, signal: 0 });
      yield* Deferred.await(exited);
      unsubscribeExit();

      const events: TerminalAttachStreamEvent[] = [];
      const unsubscribe = yield* manager.observeStream(
        { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID },
        (event) =>
          Effect.sync(() => {
            events.push(event);
          }),
      );
      unsubscribe();
      expect(events).toMatchObject([
        { type: "snapshot", snapshot: { status: "exited", exitCode: 7, pid: null } },
      ]);
      expect(ptyAdapter.spawnInputs).toHaveLength(1);
      expect(process.resizeCalls).toEqual([]);
      expect(process.writes).toEqual([]);
      expect(process.killSignals).toEqual([]);
      expect(missingEvents).toEqual([]);
    }),
  );
});
