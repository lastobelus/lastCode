import { deriveProviderInstanceConfigMap } from "../provider/ProviderInstanceRegistryHydration.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EventId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import {
  DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
  DEFAULT_TERMINAL_ID,
  TERMINAL_BRACKETED_PASTE_START,
  TERMINAL_BRACKETED_PASTE_END,
  TerminalCwdNotFoundError,
  TerminalAttachStreamEvent,
  type TerminalMetadataStreamEvent,
  retainedTerminalHistory,
  terminalSequenceEnd,
  terminalSequenceStateAfter,
  type TerminalWriteInput,
  type TerminalEvent,
  type TerminalOpenInput,
  type TerminalSummary,
} from "@t3tools/contracts/terminal";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as FfiRs from "ffi-rs";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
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
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import { expect } from "vite-plus/test";
import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as WindowsProcessTable from "../process/windowsProcessTable.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as T3ProjectFileLoader from "../project/T3ProjectFileLoader.ts";
import * as TerminalManager from "./Manager.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as VcsProjectConfig from "../vcs/VcsProjectConfig.ts";
import * as LayoutCommandApprovals from "../workspace/LayoutCommandApprovals.ts";
import {
  layerThreadWorktreeRestore,
  makePrepareTerminalLaunch,
  ThreadWorktreeRestore,
} from "../workspace/restoreMissingWorktree.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { layerRealGit } from "../../testkit/ProviderTurnStartFixtures.ts";
import { withWorkspaceLease } from "../workspace/workspaceLease.ts";
import { terminalOutputStream } from "./OutputProtocol.ts";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";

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
    if (this.writeFailure !== undefined) throw this.writeFailure;
    this.writes.push(data);
  }

  resize(cols: number, rows: number): void {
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
  private nextPid = 9000;

  constructor(initialPid = 9000) {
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
    this.processes.push(process);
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

const historyLogPath = (logsDir: string, threadId = "thread-1") =>
  multiTerminalHistoryLogPath(logsDir, threadId);

interface CreateManagerOptions {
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
  // `null` reads ps or WMI through the provided ProcessRunner.
  processTable?: Effect.Effect<
    ReadonlyArray<{ readonly pid: number; readonly ppid: number; readonly name: string }>,
    never
  > | null;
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
  browserCommand?: string;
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
        // Fixture pids can be real host processes (pid 9000 often is on CI); never read the host table.
        ...(options.processTable === null
          ? {}
          : { processTable: options.processTable ?? Effect.succeed([]) }),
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
        ...(options.browserCommand === undefined ? {} : { browserCommand: options.browserCommand }),
        ...(options.unregisterTerminal === undefined
          ? {}
          : { unregisterTerminal: options.unregisterTerminal }),
        ...(options.registerTerminalProcesses === undefined
          ? {}
          : { registerTerminalProcesses: options.registerTerminalProcesses }),
      }).pipe(Effect.provideService(SpawnExecutableResolution, (command) => command));
      const eventsRef = yield* Ref.make<ReadonlyArray<TerminalEvent>>([]);
      const unsubscribe = yield* manager.subscribe((event) =>
        Ref.update(eventsRef, (events) => [...events, event]),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));

      return {
        baseDir,
        logsDir,
        ptyAdapter,
        manager,
        getEvents: Ref.get(eventsRef),
      };
    }),
  );

const layerProjectMetadata = ProjectEnrichmentService.layer.pipe(
  Layer.provide(RepositoryIdentityResolver.layer),
  Layer.provide(ProjectFaviconResolver.layer.pipe(Layer.provide(T3ProjectFileLoader.layer))),
  Layer.provideMerge(WorkspacePaths.layer),
);

const layerProjectServices = RuntimeLayer.layerProjectService.pipe(
  Layer.provide(layerProjectMetadata),
  Layer.provideMerge(ProjectStore.layer),
  Layer.provideMerge(ProjectionStore.layer),
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

const layerWithHostPlatform = (platform: NodeJS.Platform) =>
  Layer.succeed(HostProcess.Platform, platform);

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

it("resends a stripped query without the controls history already ran", () => {
  const omitted: string[] = [];
  expect(TerminalManager.sanitizeTerminalHistoryChunk("", "a\u001b[6\nnb", omitted)).toEqual({
    visibleText: "a\nb",
    pendingControlSequence: "",
  });
  expect(omitted).toEqual(["\u001b[6n"]);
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
    let held: TerminalManager.PendingHistorySequence = "";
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
        const cleanupQueued = yield* Deferred.make<Fiber.Fiber<void>>();
        let creations = 0;

        const layerGitOnly = Layer.effect(
          GitWorkflowService.GitWorkflowService,
          Effect.map(GitWorkflowService.GitWorkflowService, (gitWorkflow) =>
            GitWorkflowService.GitWorkflowService.of({
              ...gitWorkflow,
              createWorktree: (input, options) =>
                gitWorkflow.createWorktree(input, options).pipe(
                  Effect.tap(({ worktree }) =>
                    Effect.gen(function* () {
                      creations++;
                      const cleanup = yield* withWorkspaceLease(
                        worktree.path,
                        Effect.sync(() => {
                          assert.equal(ptyAdapter.spawnInputs.length, 1);
                        }),
                      ).pipe(Effect.forkChild({ startImmediately: true }));
                      yield* Deferred.succeed(cleanupQueued, cleanup);
                    }),
                  ),
                ),
            }),
          ),
        ).pipe(
          Layer.provide(GitWorkflowService.layerGitOnly),
          Layer.provide(VcsDriverRegistry.layer.pipe(Layer.provide(VcsProjectConfig.layer))),
          Layer.provideMerge(GitVcsDriver.layer),
          Layer.provideMerge(VcsProcess.layer),
        );
        const layerRestore = layerThreadWorktreeRestore.pipe(
          Layer.provideMerge(
            RuntimeLayer.layerProjectService.pipe(Layer.provide(layerProjectMetadata)),
          ),
          Layer.provideMerge(
            TaskFolders.layer.pipe(
              Layer.provide(
                Layer.mergeAll(
                  TaskFolderStore.layer,
                  ProjectionStore.layer,
                  LayoutCommandApprovals.layer,
                ),
              ),
              Layer.provide(ManagedPolicy.layerTest()),
            ),
          ),
          Layer.provideMerge(ProjectStore.layer),
          Layer.provideMerge(layerGitOnly),
          Layer.provideMerge(ServerSettings.layerTest()),
          Layer.provideMerge(ServerConfig.layerTest(baseDir, baseDir)),
          Layer.provideMerge(SqlitePersistence.layerMemory),
        );

        yield* Effect.gen(function* () {
          const { worktreesDir } = yield* ServerConfig.ServerConfig;
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const projects = yield* ProjectStore.ProjectStoreV2;
          const workspaceRoot = path.join(baseDir, "repo");
          const worktreePath =
            location === "unmanaged"
              ? path.join(baseDir, "missing")
              : path.join(worktreesDir, "project", "feature");
          const cwd = location === "subdirectory" ? path.join(worktreePath, "src") : worktreePath;

          const git = (gitCwd: string, args: ReadonlyArray<string>) =>
            driver.execute({ operation: "test.terminalWorktreeRestore", cwd: gitCwd, args });
          yield* fs.makeDirectory(path.join(workspaceRoot, "src"), { recursive: true });
          yield* fs.writeFileString(path.join(workspaceRoot, "src", "keep.txt"), "keep\n");
          yield* git(workspaceRoot, ["init", "-b", "main"]);
          yield* git(workspaceRoot, ["config", "user.name", "Test"]);
          yield* git(workspaceRoot, ["config", "user.email", "test@example.com"]);
          yield* git(workspaceRoot, ["add", "."]);
          yield* git(workspaceRoot, ["commit", "-m", "base"]);
          yield* git(workspaceRoot, ["branch", "feature"]);

          const projectId = ProjectId.make("project-1");
          const at = "2026-03-24T00:00:00.000Z";
          yield* projects.apply({
            aggregateKind: "project",
            aggregateId: projectId,
            sequence: 1,
            occurredAt: at,
            eventId: EventId.make(`project:${projectId}`),
            commandId: null,
            causationEventId: null,
            correlationId: null,
            metadata: {},
            type: "project.created",
            payload: {
              projectId,
              title: "Workspace",
              workspaceRoot,
              defaultModelSelection: null,
              scripts: [],
              createdAt: at,
              updatedAt: at,
            },
          });

          const prepareLaunch = yield* makePrepareTerminalLaunch(() =>
            Effect.succeed({
              id: ThreadId.make("thread-1"),
              projectId,
              worktreePath: location === "no-worktree" ? null : worktreePath,
              branch: "feature",
            }),
          );
          const { pendingSetup } = yield* ThreadWorktreeRestore;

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
          expect(yield* pendingSetup({ projectId, worktreePath })).toMatchObject({ worktreePath });
          assert.equal(ptyAdapter.spawnInputs.length, 1);
          assert.isTrue(yield* fs.exists(cwd));
        }).pipe(Effect.provide(layerRestore));
      }),
  );

  it.effect("opens while a Git action runs in the same checkout", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { manager, baseDir } = yield* createManager();
      const repoDir = path.join(baseDir, "repo");
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();

      yield* Effect.gen(function* () {
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const workflow = yield* GitWorkflowService.GitWorkflowService;
        const git = (args: ReadonlyArray<string>) =>
          driver.execute({ operation: "test.terminalGitAction", cwd: repoDir, args });
        yield* fs.makeDirectory(repoDir, { recursive: true });
        yield* git(["init", "-b", "main"]);
        yield* git(["config", "user.name", "Test"]);
        yield* git(["config", "user.email", "test@example.com"]);
        yield* fs.writeFileString(path.join(repoDir, "README.md"), "base\n");
        yield* git(["add", "."]);
        yield* git(["commit", "-m", "base"]);
        yield* fs.writeFileString(path.join(repoDir, "change.txt"), "pending\n");

        const cwd = yield* fs.realPath(repoDir);
        const action = yield* workflow
          .runStackedAction(
            { actionId: "action-1", cwd, action: "commit", commitMessage: "test commit" },
            {
              progressReporter: {
                publish: (event) =>
                  event.kind === "action_started"
                    ? Deferred.succeed(started, undefined).pipe(
                        Effect.andThen(Deferred.await(release)),
                      )
                    : Effect.void,
              },
            },
          )
          .pipe(Effect.forkChild);
        yield* Deferred.await(started);

        const opened = yield* manager
          .open(openInput({ cwd }))
          .pipe(Effect.timeoutOption("5 seconds"));
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(action);

        assert.isTrue(Option.isSome(opened), "terminal.open waited for the Git action");
      }).pipe(Effect.provide(layerRealGit));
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
      const opened = yield* Effect.all(
        inputs.map((input) => manager.open(input)),
        { concurrency: "unbounded" },
      );
      expect(new Set(opened.map((entry) => entry.terminalId)).size).toBe(2);
      expect(opened.map((entry) => entry.terminalLinkProfileName)).toEqual([
        "Work account",
        "Other account",
      ]);
      yield* Effect.all(
        inputs.map((input, index) =>
          manager.write({
            threadId: input.threadId,
            terminalId: input.terminalId,
            data: `echo client-${index}\r`,
          }),
        ),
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
      expect(process.killSignals).toEqual(["SIGTERM"]);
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
        expect(process.killSignals).toEqual(["SIGTERM"]);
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
        expect(process.killSignals).toEqual(["SIGTERM"]);

        process.emitExit({ exitCode: 0, signal: null });
        yield* Deferred.await(removed);
        yield* manager.waitForThreadShutdown("thread-1");
        const unsubscribe = yield* manager.attachStream(openInput(), () => Effect.void);
        yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));

        expect(ptyAdapter.spawnInputs).toHaveLength(4);
        expect(process.killSignals).toEqual(["SIGTERM"]);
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
        expect(original.killSignals).toEqual(["SIGTERM"]);

        const replacement = yield* manager.open(
          openInput({ env: { TERMINAL_CONTEXT: "replacement" } }),
        );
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
          expect.objectContaining({ type: "snapshot", snapshot: replacement }),
        ]);
        expect(original.killSignals).toEqual(["SIGTERM"]);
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

  it.effect.each(["complete", "abort", "timeout", "close"] as const)(
    "releases pending terminal input after paste %s",
    (interruption) =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager();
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
        const { manager, ptyAdapter } = yield* createManager();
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

  it.effect("checks permission for a write after a pending paste finishes", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const target = { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID };
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0]!;
      process.onKill = () => process.emitExit({ exitCode: 0, signal: 0 });
      yield* manager.write({ ...target, data: "first", plainWrite: "start" }, "paste");
      let permitted = true;
      const canWrite = Effect.sync(() => permitted);
      const pending = yield* manager
        .writeAuthorized({ ...target, data: "guarded" }, canWrite)
        .pipe(Effect.forkScoped({ startImmediately: true }));
      expect(process.writes).toEqual(["first"]);

      permitted = false;
      yield* manager.write({ ...target, data: "last", plainWrite: "end" }, "paste");

      expect(yield* Fiber.join(pending)).toBe(false);
      expect(process.writes).toEqual(["first", "last"]);

      permitted = true;
      expect(yield* manager.writeAuthorized({ ...target, data: "guarded" }, canWrite)).toBe(true);
      expect(process.writes).toEqual(["first", "last", "guarded"]);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(["raw", "close", "deadline"] as const)(
    "holds a new shell's overlong command until its terminal leaves canonical mode (%s)",
    (outcome) =>
      Effect.gen(function* () {
        const probes = yield* Queue.unbounded<Deferred.Deferred<boolean>>();
        const { manager, ptyAdapter } = yield* createManager(5, {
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
        yield* TestClock.adjust("250 millis");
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
        yield* TestClock.adjust("250 millis");
        yield* answerProbe(false);
        yield* Fiber.join(pending);
        expect(process.writes).toEqual(["y\r", first, second]);
        // Past startup, a program reading canonical input gets what it is sent.
        yield* manager.write({ ...target, data: first });
        expect(process.writes).toEqual(["y\r", first, second, first]);
        expect(yield* Queue.size(probes)).toBe(0);
      }).pipe(Effect.provide([TestClock.layer(), layerWithHostPlatform("linux")])),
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

  const readFileString = (filePath: string) =>
    Effect.flatMap(Effect.service(FileSystem.FileSystem), (fs) => fs.readFileString(filePath));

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
        // Restart/reopen should suspend only on the held inspection, rather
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
        expect(originalProcess.killSignals).toEqual(["SIGTERM"]);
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
        expect(killSignals).toEqual(["SIGTERM"]);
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
        expect(idleProcess.killSignals).toEqual(["SIGTERM"]);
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
        expect(idleProcess.killSignals).toEqual(["SIGTERM"]);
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

  it.effect("keeps a shell with a childless shell-named foreground job running on settle", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5, {
        shellResolver: () => "/bin/bash",
        processTable: Effect.succeed([
          { pid: 9000, ppid: 1, name: "bash" },
          { pid: 100, ppid: 9000, name: "bash" },
        ]),
        foregroundProcessGroup: () => Effect.succeed(100),
      }).pipe(Effect.provide(layerWithHostPlatform("linux")));
      yield* manager.open(openInput());

      yield* manager.closeOnSettle({ threadId: "thread-1" });

      expect(ptyAdapter.processes[0]?.killed).toBe(false);
    }),
  );

  it.effect("keeps a nested PowerShell running when its thread settles", () =>
    Effect.gen(function* () {
      const { manager } = yield* createManager(5, {
        shellResolver: () => "powershell.exe",
        processTable: Effect.succeed([
          { pid: 9000, ppid: 1, name: "powershell.exe" },
          { pid: 100, ppid: 9000, name: "powershell.exe" },
        ]),
      }).pipe(Effect.provide(layerWithHostPlatform("win32")));
      const input = openInput();
      yield* manager.open(input);

      yield* manager.closeOnSettle({ threadId: input.threadId });

      expect((yield* manager.listMetadata).map((terminal) => terminal.status)).toEqual(["running"]);
    }),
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

  const nativeWindowsHost =
    HostProcess.Platform.defaultValue() === "win32" &&
    ["x64", "arm64"].includes(HostProcess.Architecture.defaultValue());

  it.effect.skipIf(!nativeWindowsHost)(
    "reads the Windows process table via FFI without spawning PowerShell",
    () =>
      Effect.gen(function* () {
        const processes = yield* WindowsProcessTable.readWindowsProcessTableNative();
        expect(processes).not.toBeNull();
        const self = processes!.find((entry) => entry.pid === process.pid);
        expect(self).toBeDefined();
        expect(self?.ppid).toBe(process.ppid);
        expect(self?.name.toLowerCase()).toBe(process.execPath.split(/[\\/]/).pop()!.toLowerCase());

        let runnerCalls = 0;
        const { manager } = yield* createManager(5, {
          processTable: null,
          ptyAdapter: new FakePtyAdapter(process.ppid),
          subprocessPollIntervalMs: 60_000,
        }).pipe(
          Effect.provideService(ProcessRunner.ProcessRunner, {
            run: () =>
              Effect.sync(() => {
                runnerCalls += 1;
                throw new Error("native FFI is available; PowerShell must not run");
              }),
          }),
          Effect.provide(layerWithHostPlatform("win32")),
        );
        yield* manager.open(openInput());
        // `process.pid` is a live child of `process.ppid`, so native enumeration must detect it.
        expect(yield* manager.hasActiveSubprocess({ threadId: "thread-1" })).toBe(true);
        expect(runnerCalls).toBe(0);
        yield* manager.close({ threadId: "thread-1" });
      }),
  );

  it.effect("falls back to PowerShell when the native Windows process walk fails midway", () =>
    Effect.gen(function* () {
      // The walk yields the shell, then fails with ERROR_ACCESS_DENIED before reaching its child.
      function fakeLoad<
        T extends FfiRs.FieldType,
        E = undefined,
        R extends boolean | undefined = undefined,
      >(call: FfiRs.FFIParams<T, E, R>): ReturnType<typeof FfiRs.load<T, E, R>>;
      function fakeLoad(
        call: FfiRs.FFIParams<FfiRs.FieldType, boolean | undefined, boolean | undefined>,
      ): bigint | number | { value: number; errnoCode: number; errnoMessage: string } {
        const result = (value: number, errnoCode: number) =>
          call.errno ? { value, errnoCode, errnoMessage: "" } : value;
        if (call.funcName === "CreateToolhelp32Snapshot") return 1n;
        if (call.funcName === "Process32FirstW") {
          const entry = call.paramsValue[1];
          if (Buffer.isBuffer(entry)) {
            entry.writeUInt32LE(9000, 8);
            entry.writeUInt32LE(1, 32);
            entry.write("pwsh.exe\0", 44, "utf16le");
          }
          return result(1, 0);
        }
        if (call.funcName === "Process32NextW") return result(0, 5);
        return 1;
      }
      const binding: typeof FfiRs = { ...FfiRs, load: fakeLoad };
      let runnerCalls = 0;
      const { manager } = yield* createManager(5, {
        processTable: null,
        subprocessPollIntervalMs: 60_000,
      }).pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, {
          run: () =>
            Effect.sync(() => {
              runnerCalls += 1;
              return {
                stdout: "100|9000|node.exe\n",
                stderr: "",
                code: ChildProcessSpawner.ExitCode(0),
                timedOut: false,
                stdoutTruncated: false,
                stderrTruncated: false,
                stdoutInvalidUtf8: false,
                stderrInvalidUtf8: false,
              };
            }),
        }),
        Effect.provide(layerWithHostPlatform("win32")),
      );
      yield* manager.open(openInput());
      // The process table is read in the caller's context, as in production.
      const busy = yield* manager
        .hasActiveSubprocess({ threadId: "thread-1" })
        .pipe(
          Effect.provideService(WindowsProcessTable.NativeBinding, binding),
          Effect.provideService(HostProcess.Architecture, "x64"),
          Effect.provide(layerWithHostPlatform("win32")),
        );
      expect(busy).toBe(true);
      expect(runnerCalls).toBe(1);
      yield* manager.close({ threadId: "thread-1" });
    }),
  );

  it.effect("bounds closeIdle's linux query so other operations on the thread still run", () =>
    Effect.gen(function* () {
      const budgetMs = 1_000;
      const started = yield* Deferred.make<void>();
      const queries: Array<{ start: number; end?: number }> = [];
      const runner: ProcessRunner.ProcessRunner["Service"] = {
        run: (input) =>
          Effect.gen(function* () {
            const query: { start: number; end?: number } = {
              start: yield* Clock.currentTimeMillis,
            };
            queries.push(query);
            yield* Deferred.succeed(started, undefined);
            yield* Effect.never.pipe(Effect.timeoutOption(input.timeout ?? "1 hour"));
            query.end = yield* Clock.currentTimeMillis;
            return {
              stdout: "",
              stderr: "",
              code: null,
              timedOut: true,
              stdoutTruncated: false,
              stderrTruncated: false,
              stdoutInvalidUtf8: false,
              stderrInvalidUtf8: false,
            };
          }),
      };
      const { manager, ptyAdapter } = yield* createManager(5, {
        processTable: null,
        subprocessPollIntervalMs: 1_000,
        processKillGraceMs: 0,
      }).pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, runner),
        Effect.provide(layerWithHostPlatform("linux")),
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
        }).pipe(Effect.provideService(FileSystem.FileSystem, holderFileSystem));
        yield* TestClock.adjust(0);
        const terminal = openInput();
        yield* manager.open(terminal);
        const process = ptyAdapter.processes[0]!;
        process.exitOnKill = "SIGTERM";
        holdNextHistoryWrite = true;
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
        const execPollCompleted = yield* Deferred.make<void>();
        const releaseExecPollWitness = yield* Deferred.make<void>();
        const ptyAdapter = new FakePtyAdapter();
        let phase: "capture" | "poll" | "exec" = "capture";
        let captureSamples = 0;
        let pollSamples = 0;
        let execSamples = 0;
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
          } else if (phase === "exec" && ++execSamples === 2) {
            yield* Deferred.succeed(execPollCompleted, undefined);
            yield* Deferred.await(releaseExecPollWitness);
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
          yield* Deferred.await(execPollCompleted);
          execMetadata = yield* readIdleInspectionMetadata(manager);
          execOwnership = [...ownedProcessIds];
          yield* Deferred.succeed(releaseExecPollWitness, undefined);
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

  it.effect(
    "closes a successful zsh setup shell whose prompt redraw ends in a separate write",
    () =>
      Effect.gen(function* () {
        const firstWrite = "\r\x1b[0m\x1b[27m\x1b[24m\x1b[J% \x1b[K";
        const lastWrite = "\x1b[?1h\x1b=\x1b[?2004h";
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
        const runnerContext = yield* Layer.build(
          Layer.mergeAll(
            Layer.succeed(
              TerminalManager.TerminalManager,
              TerminalManager.TerminalManager.of({
                ...manager,
                write: (input) =>
                  manager.write(input).pipe(Effect.tap(() => Deferred.succeed(written, undefined))),
              }),
            ),
            layerProjectServices.pipe(
              Layer.provide(GitVcsDriver.layer.pipe(Layer.provide(VcsProcess.layer))),
              Layer.provide(ServerSettings.layerTest()),
              Layer.provide(ServerConfig.layerTest(baseDir, baseDir)),
            ),
            ServerSettings.layerTest(),
          ),
        );
        const runner = yield* ProjectSetupScriptRunner.make.pipe(
          Effect.provideContext(runnerContext),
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
        const killed = yield* Deferred.make<void>();
        shell.onKill = () => {
          shell.emitExit({ exitCode: 0, signal: 0 });
          Deferred.doneUnsafe(killed, Effect.void);
        };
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

        expect(yield* Fiber.join(done)).toMatchObject({ exitCode: 0 });
        yield* Deferred.await(killed);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("does not start a trace span for each output chunk", () =>
    Effect.gen(function* () {
      let spans = 0;
      const tracer = Tracer.make({
        span(options) {
          spans++;
          return new Tracer.NativeSpan(options);
        },
      });
      const { manager, ptyAdapter } = yield* createManager(5, { processKillGraceMs: 0 }).pipe(
        Effect.provideService(Tracer.Tracer, tracer),
      );
      const outputs = yield* Queue.unbounded<void>();
      const unsubscribe = yield* manager.subscribe((event) =>
        event.type === "output" ? Queue.offer(outputs, undefined).pipe(Effect.asVoid) : Effect.void,
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0]!;

      const chunks = 50;
      const before = spans;
      for (let index = 0; index < chunks; index++) {
        process.emitData(`line ${index}\n`);
        yield* Queue.take(outputs);
      }

      expect(spans - before).toBeLessThan(chunks);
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

  it.effect(
    "delivers queued output in order and bounds retained history while the process queue stays busy",
    () =>
      Effect.gen(function* () {
        const historyByteLimit = 256;
        const { manager, ptyAdapter } = yield* createManager(5, { historyByteLimit });
        yield* manager.open(openInput());
        const process = ptyAdapter.processes[0]!;
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const drained = yield* Deferred.make<void>();
        yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined));
        const chunkBytes = 128;
        const chunkCount = 64;
        let delivered = 0;
        const expectedChunk = (index: number) =>
          index === 1
            ? "start"
            : (index === 2 ? "queued-a" : index === 3 ? "queued-b" : `${index - 3}`).padEnd(
                chunkBytes,
                "x",
              );
        const unsubscribe = yield* manager.subscribe((event) =>
          Effect.gen(function* () {
            if (event.type !== "output") return;
            delivered += 1;
            expect(event.data).toBe(expectedChunk(delivered));
            if (delivered === 1) {
              yield* Deferred.succeed(entered, undefined);
              yield* Deferred.await(release);
            }
            if (delivered < chunkCount) {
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
        yield* Deferred.await(drained);

        expect(delivered).toBe(chunkCount + 2);
        const observed: TerminalAttachStreamEvent[] = [];
        const stop = yield* manager.observeStream(
          { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID },
          (event) => Effect.sync(() => observed.push(event)),
        );
        stop();
        const first = observed[0];
        if (first?.type !== "snapshot") throw new Error("Expected snapshot");
        expect(Buffer.byteLength(first.snapshot.history)).toBeLessThanOrEqual(historyByteLimit);
        expect(first.snapshot.history.endsWith(expectedChunk(chunkCount + 2))).toBe(true);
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

  it.effect("persists history for a subagent thread id too long to encode into a filename", () =>
    Effect.gen(function* () {
      const threadId =
        "thread:provider:claudeAgent:native-thread:provider-thread%3Aprovider%3AclaudeAgent%3Anative-thread%3Apending%253Arun%253Athread%253A9175fb53-52d7-4d4d-9be7-25a76cf84b91%253Aordinal%253A7%3Aad899ae84c7a131b0";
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
      expect(ptyAdapter.processes[0]?.killSignals).toEqual(["SIGTERM"]);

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
          signal === "SIGTERM" ? ["SIGTERM"] : ["SIGTERM", "SIGKILL"],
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
      expect(process.killSignals).toEqual(["SIGTERM", "SIGKILL"]);
      expect(process.exitListenerCount).toBe(1);
      const opening = yield* manager
        .open(openInput({ terminalId: "new-terminal" }))
        .pipe(Effect.forkScoped);
      const reopening = yield* manager.open(openInput()).pipe(Effect.forkScoped);
      yield* manager.open(openInput({ threadId: "thread-2" }));

      expect(stopping.pollUnsafe()).toBeUndefined();
      expect(opening.pollUnsafe()).toBeUndefined();
      expect(reopening.pollUnsafe()).toBeUndefined();
      expect(process.killSignals).toEqual(["SIGTERM", "SIGKILL"]);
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

      expect(process.killSignals).toEqual(["SIGTERM", "SIGKILL", "SIGTERM", "SIGKILL"]);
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
        expect(process.killSignals).toEqual(["SIGTERM", "SIGKILL"]);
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
      const unsubscribe = yield* manager.subscribeMetadata((event) =>
        Ref.update(metadataEvents, (events) => [...events, event]),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      const process = ptyAdapter.processes[0];
      expect(process).toBeDefined();
      if (!process) return;
      process.killFailure = new Error("simulated signal failure");

      yield* manager.close({ threadId: "thread-1" });

      expect(process.killSignals).toEqual(["SIGTERM"]);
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
      expect(snapshots).toEqual([{ type: "snapshot", terminals: metadata }]);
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

      expect(first.killSignals).toEqual(["SIGTERM", "SIGTERM", "SIGKILL"]);
      expect(second.killSignals).toEqual(["SIGTERM"]);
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
      expect(ptyAdapter.processes[0]?.killSignals).toEqual(["SIGTERM", "SIGKILL"]);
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
      expect(ptyAdapter.processes[0]?.killSignals).toEqual(["SIGTERM"]);

      const waiting = yield* manager.waitForThreadShutdown("thread-1").pipe(Effect.forkScoped);
      yield* TestClock.adjust("5 millis");
      expect(waiting.pollUnsafe()).toBeUndefined();
      yield* manager.close({ threadId: "thread-2" });
      yield* TestClock.adjust("5 millis");
      yield* Fiber.join(waiting);

      expect(ptyAdapter.processes[0]?.killSignals).toEqual(["SIGTERM", "SIGKILL"]);
      expect(ptyAdapter.processes[1]?.killSignals).toEqual(["SIGTERM"]);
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

  it.effect("prefers the configured terminal shell on win32", () =>
    Effect.gen(function* () {
      const shell = String.raw`C:\Program Files\Git\bin\bash.exe`;
      const { manager, ptyAdapter } = yield* createManager(5, {
        env: { T3CODE_TERMINAL_SHELL: ` ${shell} `, SHELL: "/bin/zsh" },
      }).pipe(Effect.provide(layerWithHostPlatform("win32")));

      yield* manager.open(openInput());

      expect(ptyAdapter.spawnInputs[0]?.shell).toBe(shell);
    }),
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

  it.effect("opens pages in T3's browser unless BROWSER is already set", () =>
    Effect.gen(function* () {
      const browserCommand = "/home/me/.t3/userdata/bin/t3-browser";
      const parentEnv = { BROWSER: "firefox" };
      for (const [env, terminalEnv, providerUnset, expected] of [
        [{}, undefined, undefined, browserCommand],
        [parentEnv, undefined, undefined, "firefox"],
        [{}, { BROWSER: "" }, undefined, ""],
        [parentEnv, undefined, ["BROWSER"], undefined],
      ] as const) {
        const { manager, ptyAdapter } = yield* createManager(5, {
          env,
          browserCommand,
          ...(providerUnset === undefined
            ? {}
            : {
                resolveProviderInstanceEnvironment: () =>
                  Effect.succeed({ env: {}, unset: providerUnset }),
              }),
        }).pipe(Effect.provide(layerWithHostPlatform("linux")));
        yield* manager.open(
          openInput({
            ...(terminalEnv === undefined ? {} : { env: terminalEnv }),
            ...(providerUnset === undefined
              ? {}
              : { providerInstanceId: ProviderInstanceId.make("codex_work") }),
          }),
        );
        expect
          .soft(
            ptyAdapter.spawnInputs[0]!.env.BROWSER,
            JSON.stringify({ env, terminalEnv, providerUnset }),
          )
          .toBe(expected);
      }
    }),
  );

  it.effect("binds action terminals to the server settings path over shell overrides", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5, {
        env: { T3CODE_LOCAL_CI_SETTINGS_PATH: "/inherited/settings.json" },
        localCiSettingsPath: "/server/custom-state/settings.json",
      });
      yield* manager.open(
        openInput({
          env: { T3CODE_LOCAL_CI_SETTINGS_PATH: "/client/settings.json" },
        }),
      );
      expect(ptyAdapter.spawnInputs[0]?.env.T3CODE_LOCAL_CI_SETTINGS_PATH).toBe(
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

  it.effect.each([
    {
      name: "drops the npm prefix of the nvm Node that started T3",
      platform: "linux" as const,
      execPath: "/home/user/.nvm/versions/node/v22/bin/node",
      prefix: "/home/user/.nvm/versions/node/v22",
      kept: false,
    },
    {
      name: "drops the npm prefix of the Homebrew Node that started T3",
      platform: "darwin" as const,
      execPath: "/opt/homebrew/Cellar/node/26.15.1_2/bin/node",
      prefix: "/opt/homebrew",
      kept: false,
    },
    {
      name: "keeps an npm prefix the user set",
      platform: "linux" as const,
      execPath: "/home/user/.nvm/versions/node/v22/bin/node",
      prefix: "/home/user/custom-prefix",
      kept: true,
    },
  ])("$name", ({ platform, execPath, prefix, kept }) =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5, {
        env: { npm_node_execpath: execPath, npm_config_prefix: prefix },
      }).pipe(Effect.provide(layerWithHostPlatform(platform)));
      yield* manager.open(openInput());
      const env = ptyAdapter.spawnInputs[0]?.env;
      expect(env?.npm_config_prefix).toBe(kept ? prefix : undefined);
    }),
  );

  it.effect("gives terminal shells a UTF-8 character locale when the server has none", () =>
    Effect.gen(function* () {
      // launchd and systemd start the background service with no LANG or LC_*.
      const { manager, ptyAdapter } = yield* createManager(5, {
        env: { PATH: "/usr/bin:/bin", TEST_TERMINAL_KEEP: "keep-me" },
      });
      yield* manager.open(openInput());
      const env = ptyAdapter.spawnInputs[0]?.env;
      expect(env).toBeDefined();
      if (!env) return;

      const characterLocale = env.LC_ALL || env.LC_CTYPE || env.LANG;
      expect(characterLocale).toMatch(/UTF-?8/i);
    }).pipe(Effect.provide(layerWithHostPlatform("darwin"))),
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

      for (const key of ["APPIMAGE", "APPDIR", "ARGV0", "OWD", "GSETTINGS_SCHEMA_DIR"]) {
        expect(spawnInput.env).not.toHaveProperty(key);
      }
      expect(spawnInput.env.PATH).toBe("/usr/local/bin:/usr/bin:/bin");
      expect(spawnInput.env.LD_LIBRARY_PATH).toBe("/home/user/.local/lib");
      expect(spawnInput.env.XDG_DATA_DIRS).toBe("/usr/local/share:/usr/share");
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
            env: {
              ...env,
              PROVIDER_SECRET: requestedId === providerInstanceId ? "secret-value" : "wrong",
              CODEX_HOME: "/accounts/codex-work",
            },
            unset: [],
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

  it.effect("keeps an inherited value out of a provider secret that did not resolve", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const serverSettings = yield* ServerSettings.ServerSettingsService;
      const { manager, ptyAdapter } = yield* createManager(5, {
        env: { OPENAI_API_KEY: "host-value", TEST_TERMINAL_KEEP: "keep-me" },
        resolveProviderInstanceEnvironment: (rawProviderInstanceId, env) =>
          TerminalManager.resolveProviderInstanceTerminalEnvironment({
            deriveProviderInstanceConfigMap,
            serverSettings,
            path,
            rawProviderInstanceId,
            env,
          }),
      });

      yield* manager.open(openInput({ providerInstanceId: ProviderInstanceId.make("codex_work") }));

      expect(ptyAdapter.spawnInputs[0]?.env).not.toHaveProperty("OPENAI_API_KEY");
      expect(ptyAdapter.spawnInputs[0]?.env.TEST_TERMINAL_KEEP).toBe("keep-me");
    }).pipe(
      Effect.provide(
        ServerSettings.layerTest({
          providerInstances: {
            [ProviderInstanceId.make("codex_work")]: {
              driver: ProviderDriverKind.make("codex"),
              environment: [
                {
                  name: "OPENAI_API_KEY",
                  value: {
                    provider: SecretProviderId.make("personal"),
                    reference: "op://Private/OpenAI/credential",
                  },
                  sensitive: true,
                },
              ],
            },
          },
        }),
      ),
    ),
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

      expect(environment.env[variable]).toBe(path.resolve(expectedHome));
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

  it.effect.each([
    { name: "keeps an inherited SQLite home", host: { CODEX_SQLITE_HOME: "/db" }, expected: "/db" },
    { name: "points a shadow home at the shared databases", host: {}, expected: "shared" },
  ])("$name in a Codex shadow terminal", ({ host, expected }) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const serverSettings = yield* ServerSettings.ServerSettingsService;
      const { manager, ptyAdapter } = yield* createManager(5, {
        env: host,
        resolveProviderInstanceEnvironment: (rawProviderInstanceId, env) =>
          TerminalManager.resolveProviderInstanceTerminalEnvironment({
            deriveProviderInstanceConfigMap,
            serverSettings,
            path,
            rawProviderInstanceId,
            env,
          }).pipe(Effect.provideService(HostProcess.Environment, host)),
      });

      yield* manager.open(
        openInput({ providerInstanceId: ProviderInstanceId.make("codex_shadow") }),
      );

      const env = ptyAdapter.spawnInputs[0]?.env;
      expect(env?.CODEX_HOME).toBe(path.resolve("/shadow"));
      expect(env?.CODEX_SQLITE_HOME).toBe(
        expected === "shared" ? path.resolve("/shared") : expected,
      );
    }).pipe(
      Effect.provide(
        ServerSettings.layerTest({
          providerInstances: {
            [ProviderInstanceId.make("codex_shadow")]: {
              driver: ProviderDriverKind.make("codex"),
              config: { homePath: "/shared", shadowHomePath: "/shadow" },
            },
          },
        }),
      ),
    ),
  );

  it.effect("passes an inherited relative CODEX_HOME through to a direct Codex terminal", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const serverSettings = yield* ServerSettings.ServerSettingsService;
      const host = { CODEX_HOME: "./.codex" };
      const { manager, ptyAdapter } = yield* createManager(5, {
        env: host,
        resolveProviderInstanceEnvironment: (rawProviderInstanceId, env) =>
          TerminalManager.resolveProviderInstanceTerminalEnvironment({
            deriveProviderInstanceConfigMap,
            serverSettings,
            path,
            rawProviderInstanceId,
            env,
          }).pipe(Effect.provideService(HostProcess.Environment, host)),
      });

      yield* manager.open(
        openInput({ providerInstanceId: ProviderInstanceId.make("codex_direct") }),
      );

      expect(ptyAdapter.spawnInputs[0]?.env.CODEX_HOME).toBe("./.codex");
      expect(ptyAdapter.spawnInputs[0]?.env).not.toHaveProperty("CODEX_SQLITE_HOME");
    }).pipe(
      Effect.provide(
        ServerSettings.layerTest({
          providerInstances: {
            [ProviderInstanceId.make("codex_direct")]: {
              driver: ProviderDriverKind.make("codex"),
              config: {},
            },
          },
        }),
      ),
    ),
  );

  it.effect(
    "keeps a running terminal when only the order of unset provider variables changes",
    () =>
      Effect.gen(function* () {
        const providerInstanceId = ProviderInstanceId.make("codex_work");
        let unset = ["OPENAI_API_KEY", "ANTHROPIC_API_KEY"];
        const { manager, ptyAdapter } = yield* createManager(5, {
          resolveProviderInstanceEnvironment: () => Effect.succeed({ env: {}, unset }),
        });

        yield* manager.open(openInput({ providerInstanceId }));
        unset = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY"];
        yield* manager.open(openInput({ providerInstanceId }));

        expect(ptyAdapter.processes[0]?.killed).toBe(false);
        expect(ptyAdapter.spawnInputs).toHaveLength(1);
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

  it.effect("starts bash as a login shell on macOS and Windows", () =>
    Effect.gen(function* () {
      for (const [platform, shell, args] of [
        ["darwin", "/bin/bash", ["-l"]],
        ["darwin", "/opt/homebrew/bin/bash", ["-l"]],
        ["linux", "/bin/bash", undefined],
        ["win32", "C:\\Program Files\\Git\\bin\\bash.exe", ["--login", "-i"]],
        ["win32", "C:/Program Files/Git/bin/bash.exe", ["--login", "-i"]],
        ["darwin", "/bin/zsh", ["-l", "-o", "nopromptsp"]],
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

  it.effect("starts zsh as a login shell on macOS so ~/.zprofile is read", () =>
    Effect.gen(function* () {
      for (const shell of ["/bin/zsh", "/opt/homebrew/bin/zsh"]) {
        const { manager, ptyAdapter } = yield* createManager(5, {
          shellResolver: () => shell,
        }).pipe(Effect.provide(layerWithHostPlatform("darwin")));
        yield* manager.open(openInput());
        const args = ptyAdapter.spawnInputs[0]?.args ?? [];
        expect.soft(args, shell).toContain("-l");
        expect.soft(args, shell).toEqual(expect.arrayContaining(["-o", "nopromptsp"]));
      }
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
        terminalOutputStream(
          (listener, registerCleanup) => manager.attachStream(input, listener, registerCleanup),
          (listener, registerCleanup) => manager.resyncStream(input, listener, registerCleanup),
        ),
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

  it.effect("resyncs bounded history and follows close/reopen across a stalled stream", () =>
    Effect.gen(function* () {
      const ptyAdapter = new GatedPtyAdapter();
      const historyByteLimit = 64 * 1024;
      const { manager } = yield* createManager(5, { ptyAdapter, historyByteLimit });
      const input = openInput();
      const pull = yield* Stream.toPull(
        terminalOutputStream(
          (listener, registerCleanup) => manager.attachStream(input, listener, registerCleanup),
          (listener, registerCleanup) => manager.resyncStream(input, listener, registerCleanup),
        ),
      );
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
      // Queue close/reopen ahead of recovery while another spawn owns the thread lock.
      const gate = {
        spawning: yield* Deferred.make<void>(),
        release: yield* Deferred.make<void>(),
      };
      ptyAdapter.gate = gate;
      const holder = yield* manager
        .open(openInput({ terminalId: "other" }))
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

  it.effect("drains pending saves of evicted terminals before thread-wide history erase", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5, { maxRetainedInactiveSessions: 0 });
      yield* manager.open(openInput({ terminalId: "term-evicted" }));
      const firstProcess = ptyAdapter.processes[0]!;
      const outputSeen = yield* Deferred.make<void>();
      const unsub = yield* manager.subscribe((event) =>
        event.type === "output"
          ? Deferred.succeed(outputSeen, undefined).pipe(Effect.asVoid)
          : Effect.void,
      );
      firstProcess.emitData("stale-secret");
      yield* Deferred.await(outputSeen);
      unsub();

      const exited = yield* Deferred.make<void>();
      const unsubExit = yield* manager.subscribe((event) =>
        event.type === "exited"
          ? Deferred.succeed(exited, undefined).pipe(Effect.asVoid)
          : Effect.void,
      );
      firstProcess.emitExit({ exitCode: 0, signal: 0 });
      yield* Deferred.await(exited);
      unsubExit();

      // The exited session was evicted. Its last save may still be in flight.
      yield* manager.open(openInput({ threadId: "thread-other", terminalId: "term-other" }));

      // Close thread-1 with deleteHistory; the evicted terminal's pending save must drain before erase.
      yield* manager.close({ threadId: "thread-1", deleteHistory: true });

      // Reopening term-evicted must not resurrect erased text.
      const reopened = yield* manager.open(openInput({ terminalId: "term-evicted" }));
      expect(reopened.history).toBe("");
    }),
  );

  it.effect(
    "keeps persisting terminal output when close is interrupted before removing the session",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const writeStarted = yield* Deferred.make<void>();
        const releaseWrite = yield* Deferred.make<void>();
        yield* Effect.addFinalizer(() => Deferred.succeed(releaseWrite, undefined));
        let blockClosePersist = false;
        const { manager, ptyAdapter } = yield* createManager().pipe(
          Effect.provideService(
            FileSystem.FileSystem,
            FileSystem.FileSystem.of({
              ...fs,
              writeFileString: (filePath, data, options) =>
                Effect.gen(function* () {
                  if (blockClosePersist) {
                    blockClosePersist = false;
                    yield* Deferred.succeed(writeStarted, undefined);
                    yield* Deferred.await(releaseWrite);
                  }
                  return yield* fs.writeFileString(filePath, data, options);
                }),
            }),
          ),
        );
        const exitOnKill = (process: FakePtyProcess) => {
          process.onKill = () => process.emitExit({ exitCode: 0, signal: 0 });
        };
        yield* manager.open(openInput());
        const process = ptyAdapter.processes[0]!;
        exitOnKill(process);
        const oldSeen = yield* Deferred.make<void>();
        const unsubOld = yield* manager.subscribe((event) =>
          event.type === "output" && event.data.includes("OLD")
            ? Deferred.succeed(oldSeen, undefined).pipe(Effect.asVoid)
            : Effect.void,
        );
        process.emitData("OLD");
        yield* Deferred.await(oldSeen);
        unsubOld();

        blockClosePersist = true;
        const closing = yield* manager
          .close({ threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(writeStarted);
        const interrupting = yield* Fiber.interrupt(closing).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Deferred.succeed(releaseWrite, undefined);
        yield* Fiber.join(interrupting);
        expect(Exit.hasInterrupts(yield* Fiber.await(closing))).toBe(true);

        // The session is still registered as exited, so reopening reuses its history with a new PTY.
        yield* manager.open(openInput());
        const reopenedProcess = ptyAdapter.processes[1]!;
        exitOnKill(reopenedProcess);
        const newSeen = yield* Deferred.make<void>();
        const unsubNew = yield* manager.subscribe((event) =>
          event.type === "output" && event.data.includes("NEW")
            ? Deferred.succeed(newSeen, undefined).pipe(Effect.asVoid)
            : Effect.void,
        );
        reopenedProcess.emitData("NEW");
        yield* Deferred.await(newSeen);
        unsubNew();

        yield* manager.close({ threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID });
        const reopened = yield* manager.open(openInput());
        exitOnKill(ptyAdapter.processes[2]!);
        expect(reopened.history).toBe("NEW");
      }).pipe(Effect.provide(TestClock.layer())),
  );

  // Native mobile terminals answer queries with ordinary writes, not marked replies.
  it.effect("does not resend a query another viewer answered with an unmarked write", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const input = openInput();
      yield* manager.open(input);
      const process = ptyAdapter.processes[0]!;
      const query = "\u001b]11;?\u001b\\";
      const emitAndWait = Effect.fnUntraced(function* (data: string) {
        const seen = yield* Deferred.make<void>();
        const stop = yield* manager.subscribe((event) =>
          event.type === "output" && event.data === data
            ? Deferred.succeed(seen, undefined).pipe(Effect.asVoid)
            : Effect.void,
        );
        process.emitData(data);
        yield* Deferred.await(seen).pipe(Effect.ensuring(Effect.sync(stop)));
      });
      const pullUntil = Effect.fnUntraced(function* <E>(
        pull: Effect.Effect<ReadonlyArray<TerminalAttachStreamEvent>, E>,
        done: (event: TerminalAttachStreamEvent) => boolean,
      ) {
        const events: TerminalAttachStreamEvent[] = [];
        while (!events.some(done)) events.push(...(yield* pull));
        return events;
      });
      const output = (text: string) => (event: TerminalAttachStreamEvent) =>
        event.type === "output" && event.data.includes(text);

      const mobile = yield* Stream.toPull(manager.attachOutputStream(input, "mobile"));
      const web = yield* Stream.toPull(
        manager.attachOutputStream({ ...input, maxHistoryBytes: 1024 }, "web"),
      );
      const snapshot = (event: TerminalAttachStreamEvent) => event.type === "snapshot";
      yield* pullUntil(mobile, snapshot);
      yield* pullUntil(web, snapshot);
      yield* emitAndWait("hello\n");
      yield* pullUntil(mobile, output("hello"));
      yield* pullUntil(web, output("hello"));

      yield* emitAndWait(query);
      yield* pullUntil(mobile, output(query));
      yield* manager.write(
        {
          threadId: input.threadId,
          terminalId: input.terminalId,
          data: "\u001b]11;rgb:0/0/0\u001b\\",
        },
        "mobile",
      );
      const flood = "x".repeat(1024 * 1024);
      for (let chunk = 0; chunk < 9; chunk += 1) yield* emitAndWait(`${chunk}${flood}`);

      const recovered = yield* pullUntil(web, snapshot);
      yield* emitAndWait("done");
      recovered.push(...(yield* pullUntil(web, output("done"))));
      expect(recovered.some(output(query))).toBe(false);
    }),
  );

  it.effect("does not resend queries a viewer missed while detached", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const input = openInput();
      yield* manager.open(input);
      const process = ptyAdapter.processes[0]!;
      const emitAndWait = Effect.fnUntraced(function* (data: string) {
        const seen = yield* Deferred.make<void>();
        const stop = yield* manager.subscribe((event) =>
          event.type === "output" && event.data === data
            ? Deferred.succeed(seen, undefined).pipe(Effect.asVoid)
            : Effect.void,
        );
        process.emitData(data);
        yield* Deferred.await(seen).pipe(Effect.ensuring(Effect.sync(stop)));
      });
      const attach = Effect.fnUntraced(function* (
        extra: { readonly afterSequence?: number; readonly sessionGeneration?: string } = {},
      ) {
        const events: TerminalAttachStreamEvent[] = [];
        const stop = yield* manager.attachStream(
          { ...input, ...extra },
          (event) => Effect.sync(() => events.push(event)),
          undefined,
          "viewer",
        );
        stop();
        return events;
      });

      yield* emitAndWait("hello\n");
      const [first] = yield* attach();
      if (first?.type !== "snapshot") throw new Error("Expected snapshot");
      yield* emitAndWait("\u001b]11;?\u001b\\$ prompt");

      const events = yield* attach({
        afterSequence: first.snapshot.sequence!,
        sessionGeneration: first.snapshot.sessionGeneration!,
      });
      expect(events.map((event) => event.type)).toEqual(["snapshot"]);
    }),
  );

  it.effect(
    "replays only missed output for incremental attach and observe, falling back on reset or eviction",
    () =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager(50, { historyByteLimit: 64 });
        const input = openInput();
        yield* manager.open(input);
        const process = ptyAdapter.processes[0]!;
        const emitAndWait = Effect.fnUntraced(function* (data: string) {
          const seen = yield* Deferred.make<number>();
          const stop = yield* manager.subscribe((event) =>
            event.type === "output" && event.data === data
              ? Deferred.succeed(seen, event.sequence ?? 0).pipe(Effect.asVoid)
              : Effect.void,
          );
          process.emitData(data);
          return yield* Deferred.await(seen).pipe(Effect.ensuring(Effect.sync(stop)));
        });

        const seqInitial = yield* emitAndWait("initial-history\n");

        const attachOnce = Effect.fnUntraced(function* (
          extra: {
            readonly afterSequence?: number;
            readonly sessionGeneration?: string;
          } = {},
        ) {
          const events: TerminalAttachStreamEvent[] = [];
          const stop = yield* manager.attachStream({ ...input, ...extra }, (event) =>
            Effect.sync(() => {
              events.push(event);
            }),
          );
          stop();
          const first = events[0];
          if (first?.type !== "snapshot") throw new Error("Expected snapshot");
          return first.snapshot;
        });

        const full = yield* attachOnce();
        expect(full.history).toBe("initial-history\n");
        expect(full.incremental).toBeUndefined();
        expect(full.sessionGeneration).toEqual(expect.any(String));
        expect(full.sequence).toBe(seqInitial);
        const gen1 = full.sessionGeneration!;

        // Caught up: 0 bytes replayed.
        const caughtUp = yield* attachOnce({
          afterSequence: seqInitial,
          sessionGeneration: gen1,
        });
        expect(caughtUp.incremental).toBe(true);
        expect(caughtUp.history).toBe("");
        expect(caughtUp.sequence).toBe(seqInitial);

        // New output after cursor: replays only the delta for both attach and observe.
        yield* emitAndWait("delta-1\n");
        const seqDelta = yield* emitAndWait("delta-2\n");
        const incremental = yield* attachOnce({
          afterSequence: seqInitial,
          sessionGeneration: gen1,
        });
        expect(incremental.incremental).toBe(true);
        expect(incremental.history).toBe("delta-1\ndelta-2\n");
        expect(incremental.sequence).toBe(seqDelta);

        const observedEvents: TerminalAttachStreamEvent[] = [];
        const stopObserve = yield* manager.observeStream(
          {
            threadId: input.threadId,
            terminalId: input.terminalId,
            afterSequence: seqInitial,
            sessionGeneration: gen1,
          },
          (event) => Effect.sync(() => observedEvents.push(event)),
        );
        stopObserve();
        expect(observedEvents[0]).toMatchObject({
          type: "snapshot",
          snapshot: {
            incremental: true,
            history: "delta-1\ndelta-2\n",
            sequence: seqDelta,
            sessionGeneration: gen1,
          },
        });

        // Wrong generation falls back to full snapshot.
        const wrongGen = yield* attachOnce({
          afterSequence: seqInitial,
          sessionGeneration: "stale-generation",
        });
        expect(wrongGen.incremental).toBeUndefined();
        expect(wrongGen.history).toBe("initial-history\ndelta-1\ndelta-2\n");

        // Delta exceeding maxHistoryBytes falls back to bounded full snapshot in both attach and observe.
        const boundedPull = yield* Stream.toPull(
          manager.attachOutputStream(
            { ...input, afterSequence: seqInitial, sessionGeneration: gen1, maxHistoryBytes: 4 },
            "bounded-inc",
          ),
        );
        const [boundedEvent] = yield* boundedPull;
        expect(boundedEvent).toMatchObject({
          type: "snapshot",
          snapshot: { history: "a-2\n" },
        });
        if (boundedEvent?.type === "snapshot") {
          expect(boundedEvent.snapshot.incremental).toBeUndefined();
        }

        const boundedObserved: TerminalAttachStreamEvent[] = [];
        const stopBoundedObserve = yield* manager.observeStream(
          {
            threadId: input.threadId,
            terminalId: input.terminalId,
            afterSequence: seqInitial,
            sessionGeneration: gen1,
            maxHistoryBytes: 4,
          },
          (event) => Effect.sync(() => boundedObserved.push(event)),
        );
        stopBoundedObserve();
        expect(boundedObserved[0]).toMatchObject({
          type: "snapshot",
          snapshot: { history: "a-2\n" },
        });
        if (boundedObserved[0]?.type === "snapshot") {
          expect(boundedObserved[0].snapshot.incremental).toBeUndefined();
        }

        // Overflow recovery (resyncStream) always sends a non-incremental snapshot bounded by maxHistoryBytes.
        const resyncEvents: TerminalAttachStreamEvent[] = [];
        const stopResync = yield* manager.resyncStream(
          {
            threadId: input.threadId,
            terminalId: input.terminalId,
            afterSequence: seqDelta,
            sessionGeneration: gen1,
            maxHistoryBytes: 4,
          },
          (event) => Effect.sync(() => resyncEvents.push(event)),
        );
        stopResync();
        expect(resyncEvents[0]).toMatchObject({
          type: "snapshot",
          snapshot: { history: "a-2\n", sequence: seqDelta, sessionGeneration: gen1 },
        });
        if (resyncEvents[0]?.type === "snapshot") {
          expect(resyncEvents[0].snapshot.incremental).toBeUndefined();
        }

        // Eviction past the 64-byte delta ring falls back to full snapshot.
        yield* emitAndWait("x".repeat(40));
        const seqAfterOverflow = yield* emitAndWait("y".repeat(40));
        const evicted = yield* attachOnce({
          afterSequence: seqInitial,
          sessionGeneration: gen1,
        });
        expect(evicted.incremental).toBeUndefined();
        expect(evicted.history.endsWith("y".repeat(40))).toBe(true);
        const caughtUpAfterOverflow = yield* attachOnce({
          afterSequence: seqAfterOverflow,
          sessionGeneration: gen1,
        });
        expect(caughtUpAfterOverflow.incremental).toBe(true);
        expect(caughtUpAfterOverflow.history).toBe("");

        // Clear rotates sessionGeneration so stale cursors always receive a clean full reset.
        yield* manager.clear({ threadId: input.threadId, terminalId: input.terminalId });
        yield* emitAndWait("after-clear\n");
        const afterClear = yield* attachOnce({
          afterSequence: seqAfterOverflow,
          sessionGeneration: gen1,
        });
        expect(afterClear.incremental).toBeUndefined();
        expect(afterClear.history).toBe("after-clear\n");
        expect(afterClear.sessionGeneration).not.toBe(gen1);
      }),
  );

  it.effect(
    "falls back to a full snapshot when afterSequence lands inside an unfinished escape sequence",
    () =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager();
        const input = openInput();
        const opened = yield* manager.open(input);
        const gen = opened.sessionGeneration!;
        const process = ptyAdapter.processes[0]!;
        const emitAndWait = Effect.fnUntraced(function* (data: string) {
          const seen = yield* Deferred.make<number>();
          const stop = yield* manager.subscribe((event) =>
            event.type === "output" && event.data === data
              ? Deferred.succeed(seen, event.sequence ?? 0).pipe(Effect.asVoid)
              : Effect.void,
          );
          process.emitData(data);
          return yield* Deferred.await(seen).pipe(Effect.ensuring(Effect.sync(stop)));
        });

        yield* emitAndWait("before");
        const seqPending = yield* emitAndWait("\u001b[3");
        const seqDone = yield* emitAndWait("1mred\n");

        const eventsPending: TerminalAttachStreamEvent[] = [];
        const stopPending = yield* manager.attachStream(
          { ...input, afterSequence: seqPending, sessionGeneration: gen },
          (event) => Effect.sync(() => eventsPending.push(event)),
        );
        stopPending();
        expect(eventsPending[0]).toMatchObject({
          type: "snapshot",
          snapshot: { history: "before\u001b[31mred\n" },
        });
        if (eventsPending[0]?.type === "snapshot") {
          expect(eventsPending[0].snapshot.incremental).toBeUndefined();
        }

        const eventsDone: TerminalAttachStreamEvent[] = [];
        const stopDone = yield* manager.attachStream(
          { ...input, afterSequence: seqDone, sessionGeneration: gen },
          (event) => Effect.sync(() => eventsDone.push(event)),
        );
        stopDone();
        expect(eventsDone[0]).toMatchObject({
          type: "snapshot",
          snapshot: { history: "", incremental: true, sequence: seqDone },
        });
      }),
  );

  it.effect(
    "replays missed output when activity bumps eventSequence and returns empty incremental delta once caught up on output",
    () =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager();
        const input = openInput();
        const opened = yield* manager.open(input);
        const gen = opened.sessionGeneration!;
        const process = ptyAdapter.processes[0]!;
        const emitAndWait = Effect.fnUntraced(function* (data: string) {
          const seen = yield* Deferred.make<number>();
          const stop = yield* manager.subscribe((event) =>
            event.type === "output" && event.data === data
              ? Deferred.succeed(seen, event.sequence ?? 0).pipe(Effect.asVoid)
              : Effect.void,
          );
          process.emitData(data);
          return yield* Deferred.await(seen).pipe(Effect.ensuring(Effect.sync(stop)));
        });
        const attachOnce = Effect.fnUntraced(function* (afterSequence: number) {
          const events: TerminalAttachStreamEvent[] = [];
          const stop = yield* manager.attachStream(
            { ...input, afterSequence, sessionGeneration: gen },
            (event) => Effect.sync(() => events.push(event)),
          );
          stop();
          const first = events[0];
          if (first?.type !== "snapshot") throw new Error("Expected snapshot");
          return first.snapshot;
        });

        const seqBefore = yield* emitAndWait("before\n");
        const seqOutput = yield* emitAndWait("during-race\n");
        // Resize emits an activity event that advances session.eventSequence past seqOutput.
        yield* manager.resize({
          threadId: input.threadId,
          terminalId: input.terminalId,
          cols: 120,
          rows: 40,
        });

        // A client that kept afterSequence at seqBefore (ignoring activity) receives the missed output.
        const missed = yield* attachOnce(seqBefore);
        expect(missed.incremental).toBe(true);
        expect(missed.history).toBe("during-race\n");
        expect(missed.sequence).toBeGreaterThan(seqOutput);

        // A client that already received seqOutput (without advancing on activity) replays 0 bytes.
        const caughtUp = yield* attachOnce(seqOutput);
        expect(caughtUp.incremental).toBe(true);
        expect(caughtUp.history).toBe("");
        expect(caughtUp.sequence).toBe(missed.sequence);
      }),
  );
});
