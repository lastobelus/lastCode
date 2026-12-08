import { ProjectId, TerminalAttachStreamEvent } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { expect } from "vite-plus/test";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as TerminalManager from "./Manager.ts";
import * as UpdateDrainAdmission from "../updateDrain/UpdateDrainAdmission.ts";
import * as WorkspaceAcquisitionTestkit from "../workspace/WorkspaceAcquisition.testkit.ts";
import {
  FakePtyAdapter,
  type FakePtyProcess,
  type CreateManagerOptions,
  openInput,
  createManager,
  layerWithHostPlatform,
  expectedKillSignals,
  terminalManagerTests,
} from "./Manager.testkit.ts";
import {
  exitSnapshotTestProcesses,
  createSnapshotBoundaryManager,
  readIdleInspectionMetadata,
} from "./Manager.processes.testkit.ts";

const snapshotSources = ["native", "fallback"] as const;
const inspectionSources = [...snapshotSources, "custom"] as const;

const makeSnapshotLatch = Effect.gen(function* () {
  const started = yield* Deferred.make<void>();
  const released = yield* Deferred.make<void>();
  return {
    hold: Effect.gen(function* () {
      yield* Deferred.succeed(started, undefined);
      yield* Deferred.await(released);
    }),
    awaitStarted: Deferred.await(started),
    hasStarted: Deferred.isDone(started),
    release: Deferred.succeed(released, undefined),
  };
});

const makeInspectionGate = Effect.gen(function* () {
  const snapshot = yield* makeSnapshotLatch;
  let armed = false;

  return {
    startPausedCleanup: Effect.fnUntraced(function* (
      manager: TerminalManager.TerminalManager["Service"],
      terminal: ReturnType<typeof openInput>,
    ) {
      armed = true;
      const closing = yield* manager.closeIdle(terminal).pipe(Effect.forkScoped);
      yield* snapshot.awaitStarted;
      return closing;
    }),
    pauseIfArmed: Effect.gen(function* () {
      if (armed) {
        armed = false;
        yield* snapshot.hold;
      }
    }),
    release: snapshot.release,
  };
});

const snapshotPtyProcessTable = Effect.fnUntraced(function* (
  ptyAdapter: FakePtyAdapter,
  pauseInspection: Effect.Effect<void>,
  processName: (process: FakePtyProcess) => string,
) {
  const entries = ptyAdapter.processes.map((process) => ({
    pid: process.pid,
    ppid: 1,
    name: processName(process),
  }));
  yield* pauseInspection;
  return entries;
});

const createIdleInspectionManager = (
  source: (typeof inspectionSources)[number],
  ptyAdapter: FakePtyAdapter,
  processTable: NonNullable<CreateManagerOptions["processTable"]>,
  pauseInspection: Effect.Effect<void>,
) =>
  source === "custom"
    ? createManager(5, {
        ptyAdapter,
        subprocessPollIntervalMs: 60_000,
        subprocessInspector: () =>
          pauseInspection.pipe(
            Effect.as({ hasRunningSubprocess: false, childCommand: null, processIds: [] }),
          ),
      })
    : createSnapshotBoundaryManager(source, ptyAdapter, processTable);

const openIdleTestTerminal = Effect.fnUntraced(function* (
  manager: TerminalManager.TerminalManager["Service"],
  ptyAdapter: FakePtyAdapter,
) {
  yield* TestClock.adjust(0);
  const terminal = openInput();
  yield* manager.open(terminal);
  const process = ptyAdapter.processes[0]!;
  process.exitOnKill = "SIGTERM";
  return { terminal, process };
});

const exitSurvivingTestPty = Effect.fnUntraced(function* (
  manager: TerminalManager.TerminalManager["Service"],
  ptyAdapter: FakePtyAdapter,
  terminal: ReturnType<typeof openInput>,
  process: FakePtyProcess,
) {
  if (!process.killed) {
    yield* exitSnapshotTestProcesses(manager, ptyAdapter, [terminal]);
  }
});

const fileSystemWithCachedCwdStat = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const cwdStat = yield* fs.stat(process.cwd());
  return {
    ...fs,
    stat: (path: string) => (path === process.cwd() ? Effect.succeed(cwdStat) : fs.stat(path)),
  };
});

const openOrAttachTestTerminal = (
  manager: TerminalManager.TerminalManager["Service"],
  terminal: ReturnType<typeof openInput>,
  operation: "open" | "attach",
  recordPid: (pid: number | null) => void,
) => {
  if (operation === "open") {
    return manager.open(terminal).pipe(
      Effect.tap((snapshot) => Effect.sync(() => recordPid(snapshot.pid))),
      Effect.asVoid,
    );
  }

  return manager
    .attachStream(terminal, (event) =>
      Effect.sync(() => {
        if (event.type === "snapshot") recordPid(event.snapshot.pid);
      }),
    )
    .pipe(Effect.flatMap((unsubscribe) => Effect.addFinalizer(() => Effect.sync(unsubscribe))));
};

const signalOnTerminalOutput = Effect.fnUntraced(function* (
  manager: TerminalManager.TerminalManager["Service"],
  signal: Deferred.Deferred<void>,
  matchesOutput: (data: string) => boolean = () => true,
) {
  const unsubscribe = yield* manager.subscribe((event) =>
    event.type === "output" && matchesOutput(event.data)
      ? Deferred.succeed(signal, undefined).pipe(Effect.asVoid)
      : Effect.void,
  );
  yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
});

terminalManagerTests("TerminalManager same-thread idle inspections", (it) => {
  it.effect.each(snapshotSources)(
    "forwards first input at 100 ms while the same thread's %s idle snapshot is stalled",
    (source) =>
      Effect.gen(function* () {
        const inspection = yield* makeInspectionGate;
        const ptyAdapter = new FakePtyAdapter();
        const processTable = snapshotPtyProcessTable(
          ptyAdapter,
          inspection.pauseIfArmed,
          (process) => (process.writes.includes("exec node\r") ? "node" : "zsh"),
        );
        const { manager } = yield* createSnapshotBoundaryManager(source, ptyAdapter, processTable);
        const { terminal, process } = yield* openIdleTestTerminal(manager, ptyAdapter);
        const closing = yield* inspection.startPausedCleanup(manager, terminal);
        const writing = yield* manager
          .write({ ...terminal, data: "exec node\r" })
          .pipe(Effect.forkScoped);
        yield* TestClock.adjust("100 millis");
        const writesAtDeadline = [...process.writes];
        const writerFinishedAtDeadline = writing.pollUnsafe() !== undefined;
        const cleanupStillPending = closing.pollUnsafe() === undefined;
        // Release and retire every fake before assertions, including when the
        // old locking behavior prevents input from reaching the PTY on time.
        yield* inspection.release;
        yield* Fiber.join(writing);
        yield* Fiber.join(closing);
        const killedByStaleCleanup = process.killed;
        yield* manager.closeIdle(terminal);
        const killedByFreshCleanup = process.killed;
        yield* exitSurvivingTestPty(manager, ptyAdapter, terminal, process);

        expect(writesAtDeadline).toEqual(["exec node\r"]);
        expect(writerFinishedAtDeadline).toBe(true);
        expect(cleanupStillPending).toBe(true);
        expect(killedByStaleCleanup).toBe(false);
        expect(killedByFreshCleanup).toBe(false);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(inspectionSources)(
    "keeps newly active input after a same-thread %s idle inspection returns its stale result",
    (source) =>
      Effect.gen(function* () {
        const inspection = yield* makeInspectionGate;
        const ptyAdapter = new FakePtyAdapter();
        const processTable = snapshotPtyProcessTable(
          ptyAdapter,
          inspection.pauseIfArmed,
          (process) => (process.writes.includes("exec node\r") ? "node" : "zsh"),
        );
        const { manager } = yield* createIdleInspectionManager(
          source,
          ptyAdapter,
          processTable,
          inspection.pauseIfArmed,
        );
        const { terminal, process } = yield* openIdleTestTerminal(manager, ptyAdapter);
        // Capture the actual shell before the scan, so its stale idle result
        // really would close this PTY unless successful input invalidates it.
        yield* manager.write({ ...terminal, data: "prepare\r" });
        const closing = yield* inspection.startPausedCleanup(manager, terminal);
        yield* manager.write({ ...terminal, data: "exec node\r" });
        yield* inspection.release;
        yield* Fiber.join(closing);
        const killSignals = [...process.killSignals];
        yield* exitSurvivingTestPty(manager, ptyAdapter, terminal, process);
        expect(process.writes).toEqual(["prepare\r", "exec node\r"]);
        expect(killSignals).toEqual([]);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(
    (["context-changing open", "close and reopen"] as const).flatMap((replacement) =>
      inspectionSources.map((source) => ({ source, replacement })),
    ),
  )(
    "keeps the replacement PTY after $replacement during a same-thread $source idle inspection",
    ({ source, replacement }) =>
      Effect.gen(function* () {
        const inspection = yield* makeInspectionGate;
        const ptyAdapter = new FakePtyAdapter();
        const processTable = snapshotPtyProcessTable(
          ptyAdapter,
          inspection.pauseIfArmed,
          () => "zsh",
        );
        const fs = yield* fileSystemWithCachedCwdStat;
        // Replacement should suspend only on the held inspection, rather
        // than real filesystem promises outside TestClock's scheduler.
        const replacementFileSystem = {
          ...fs,
          exists: () => Effect.succeed(false),
          remove: () => Effect.void,
          writeFileString: () => Effect.void,
        };
        const { manager } = yield* createIdleInspectionManager(
          source,
          ptyAdapter,
          processTable,
          inspection.pauseIfArmed,
        ).pipe(Effect.provideService(FileSystem.FileSystem, replacementFileSystem));
        const { terminal } = yield* openIdleTestTerminal(manager, ptyAdapter);
        yield* manager.write({ ...terminal, data: "prepare\r" });
        const closing = yield* inspection.startPausedCleanup(manager, terminal);
        const replacing = yield* (
          replacement === "context-changing open"
            ? manager.open(openInput({ env: { TERMINAL_CONTEXT: "replacement" } }))
            : manager.close(terminal).pipe(Effect.andThen(manager.open(terminal)))
        ).pipe(Effect.forkScoped({ startImmediately: true }));
        yield* TestClock.adjust("100 millis");
        const replacedWhileInspectionPending = ptyAdapter.processes.length === 2;
        yield* inspection.release;
        yield* Fiber.join(replacing);
        yield* Fiber.join(closing);
        const replacementProcess = ptyAdapter.processes[1]!;
        const replacementKillSignals = [...replacementProcess.killSignals];
        yield* exitSurvivingTestPty(manager, ptyAdapter, terminal, replacementProcess);
        expect(replacedWhileInspectionPending).toBe(true);
        expect(replacementKillSignals).toEqual([]);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(
    (["open", "attach"] as const).flatMap((operation) =>
      inspectionSources.map((source) => ({ source, operation })),
    ),
  )(
    "keeps the existing PTY after active $operation during a same-thread $source idle inspection",
    ({ source, operation }) =>
      Effect.gen(function* () {
        const inspection = yield* makeInspectionGate;
        const ptyAdapter = new FakePtyAdapter();
        const processTable = inspection.pauseIfArmed.pipe(
          Effect.as([{ pid: 9000, ppid: 1, name: "zsh" }]),
        );
        const activeOpenFileSystem = yield* fileSystemWithCachedCwdStat;
        const { manager } = yield* createIdleInspectionManager(
          source,
          ptyAdapter,
          processTable,
          inspection.pauseIfArmed,
        ).pipe(Effect.provideService(FileSystem.FileSystem, activeOpenFileSystem));
        const { terminal, process: originalProcess } = yield* openIdleTestTerminal(
          manager,
          ptyAdapter,
        );
        yield* manager.write({ ...terminal, data: "prepare\r" });
        const originalMetadata = yield* readIdleInspectionMetadata(manager);
        const closing = yield* inspection.startPausedCleanup(manager, terminal);
        let returnedPid: number | null = null;
        const activeOpening = yield* openOrAttachTestTerminal(
          manager,
          terminal,
          operation,
          (pid) => {
            returnedPid = pid;
          },
        ).pipe(Effect.forkScoped({ startImmediately: true }));
        yield* TestClock.adjust("100 millis");
        const completedBeforeInspection = activeOpening.pollUnsafe() !== undefined;
        const pidBeforeInspection = returnedPid;
        const spawnCountBeforeInspection = ptyAdapter.processes.length;
        const cleanupStillPending = closing.pollUnsafe() === undefined;
        yield* inspection.release;
        yield* Fiber.join(activeOpening);
        yield* Fiber.join(closing);
        const staleKillSignals = [...originalProcess.killSignals];
        const metadataAfterStaleInspection = yield* readIdleInspectionMetadata(manager);
        // A successful open/attach invalidates this scan only; it must not
        // permanently protect a shell from the next explicit idle cleanup.
        for (const process of ptyAdapter.processes) process.exitOnKill = "SIGTERM";
        yield* manager.closeIdle(terminal);
        yield* manager.waitForThreadShutdown(terminal.threadId);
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

  it.effect.each(inspectionSources)(
    "closes an idle PTY after passive observation and metadata reads during its %s inspection",
    (source) =>
      Effect.gen(function* () {
        const inspection = yield* makeInspectionGate;
        const ptyAdapter = new FakePtyAdapter();
        const processTable = inspection.pauseIfArmed.pipe(
          Effect.as([{ pid: 9000, ppid: 1, name: "zsh" }]),
        );
        const { manager } = yield* createIdleInspectionManager(
          source,
          ptyAdapter,
          processTable,
          inspection.pauseIfArmed,
        );
        const { terminal, process } = yield* openIdleTestTerminal(manager, ptyAdapter);
        yield* manager.write({ ...terminal, data: "prepare\r" });
        const closing = yield* inspection.startPausedCleanup(manager, terminal);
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
        yield* inspection.release;
        yield* Fiber.join(observing);
        yield* Fiber.join(closing);
        yield* manager.waitForThreadShutdown(terminal.threadId);
        const metadataAfterInspection = yield* readIdleInspectionMetadata(manager);
        const killSignals = [...process.killSignals];
        yield* exitSurvivingTestPty(manager, ptyAdapter, terminal, process);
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
});

const overlappingCleanupCount = 3;

const startOverlappingCleanups = (
  manager: TerminalManager.TerminalManager["Service"],
  terminal: ReturnType<typeof openInput>,
) =>
  Effect.forEach(Array.from({ length: overlappingCleanupCount }), () =>
    manager.closeIdle(terminal).pipe(Effect.forkScoped({ startImmediately: true })),
  );

terminalManagerTests("TerminalManager cleanup snapshots", (it) => {
  it.effect.each(
    snapshotSources.flatMap((source) =>
      (["quiet exec", "idle shell"] as const).map((state) => ({ source, state })),
    ),
  )(
    "takes independent fresh $source cleanup snapshots after an older idle poll before $state",
    ({ source, state }) =>
      Effect.gen(function* () {
        const oldPoll = yield* makeSnapshotLatch;
        const freshScan = yield* makeSnapshotLatch;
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
            yield* oldPoll.hold;
          } else if (nextScan === "cleanup") {
            freshNames.push(name);
            yield* freshScan.hold;
          }
          return entries;
        });
        const { manager } = yield* createSnapshotBoundaryManager(source, ptyAdapter, processTable);
        const { terminal, process } = yield* openIdleTestTerminal(manager, ptyAdapter);
        yield* manager.write({ ...terminal, data: "exec sleep 60\r" });
        nextScan = "old poll";
        yield* TestClock.adjust("60 seconds");
        yield* oldPoll.awaitStarted;
        const callsBeforeCleanup = snapshotCalls;
        // No further input or PTY output invalidates the idle table. Cleanup
        // must inspect after its own candidates were collected nevertheless.
        commandStarted = state === "quiet exec";
        const callers = yield* startOverlappingCleanups(manager, terminal);
        yield* TestClock.adjust(0);
        const freshStarted = yield* freshScan.hasStarted;
        const freshCalls = snapshotCalls - callsBeforeCleanup;
        const callersPending = callers.every((caller) => caller.pollUnsafe() === undefined);
        // Open both gates even if the published implementation reused the
        // older poll, so the negative run ends with observable assertions.
        yield* freshScan.release;
        yield* oldPoll.release;
        yield* Effect.forEach(callers, Fiber.join);
        yield* TestClock.adjust("1 millis");
        const metadata = yield* readIdleInspectionMetadata(manager);
        const killSignals = [...process.killSignals];
        yield* exitSurvivingTestPty(manager, ptyAdapter, terminal, process);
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
        expect(freshCalls).toBe(overlappingCleanupCount);
        expect(freshNames).toEqual(
          Array.from({ length: overlappingCleanupCount }, () => (commandStarted ? "sleep" : "zsh")),
        );
        expect(callersPending).toBe(true);
        expect(ptyAdapter.spawnInputs).toHaveLength(1);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(snapshotSources)(
    "gives overlapping cleanup callers independent fresh %s snapshots after drained output invalidates a held poll",
    (source) =>
      Effect.gen(function* () {
        const staleSnapshot = yield* makeSnapshotLatch;
        const freshSnapshot = yield* makeSnapshotLatch;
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
            yield* staleSnapshot.hold;
          } else if (holdNextFreshSnapshot) {
            yield* freshSnapshot.hold;
          }
          return entries;
        });
        const { manager } = yield* createSnapshotBoundaryManager(source, ptyAdapter, processTable);
        const { terminal, process } = yield* openIdleTestTerminal(manager, ptyAdapter);
        yield* manager.write({ ...terminal, data: "exec node\r" });
        holdNextStaleSnapshot = true;
        yield* TestClock.adjust("60 seconds");
        yield* staleSnapshot.awaitStarted;
        const callsBeforeOutput = snapshotCalls;
        yield* signalOnTerminalOutput(manager, outputProcessed);
        commandStarted = true;
        process.emitData("command started\n");
        yield* Deferred.await(outputProcessed);
        holdNextFreshSnapshot = true;
        const callers = yield* startOverlappingCleanups(manager, terminal);
        yield* TestClock.adjust("100 millis");
        const freshStarted = yield* freshSnapshot.hasStarted;
        const callsWhileBothSnapshotsPending = snapshotCalls;
        const callersStillPending = callers.every((caller) => caller.pollUnsafe() === undefined);
        // Release both sources even when old code never starts a fresh scan,
        // so negative controls reach assertions instead of hanging on a gate.
        yield* freshSnapshot.release;
        yield* staleSnapshot.release;
        yield* Effect.forEach(callers, Fiber.join);
        const killSignals = [...process.killSignals];
        yield* exitSurvivingTestPty(manager, ptyAdapter, terminal, process);
        expect(freshStarted).toBe(true);
        expect(callsWhileBothSnapshotsPending).toBe(callsBeforeOutput + overlappingCleanupCount);
        expect(snapshotCalls).toBe(callsBeforeOutput + overlappingCleanupCount);
        expect(callersStillPending).toBe(true);
        expect(killSignals).toEqual([]);
        expect(ptyAdapter.spawnInputs).toHaveLength(1);
      }).pipe(Effect.provide(TestClock.layer())),
  );
});

const startObservedProjectSetup = Effect.fnUntraced(function* (
  manager: TerminalManager.TerminalManager["Service"],
  baseDir: string,
  written: Deferred.Deferred<void>,
) {
  const runner = yield* ProjectSetupScriptRunner.make.pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.succeed(
          TerminalManager.TerminalManager,
          TerminalManager.TerminalManager.of({
            ...manager,
            write: (input) =>
              manager.write(input).pipe(Effect.tap(() => Deferred.succeed(written, undefined))),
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
  return result.completion;
});

const idleShellCases = [
  {
    terminalId: "exec",
    killed: false,
    processes: [{ pid: 9000, ppid: 1, name: "node" }],
  },
  {
    terminalId: "idle",
    killed: true,
    processes: [{ pid: 9001, ppid: 1, name: "/bin/zsh" }],
  },
  {
    terminalId: "login",
    killed: true,
    processes: [
      { pid: 9002, ppid: 1, name: "-zsh" },
      // A login shell's async prompt helper is still idle.
      { pid: 100, ppid: 9002, name: "zsh" },
    ],
  },
  {
    terminalId: "child",
    killed: false,
    processes: [
      { pid: 9003, ppid: 1, name: "zsh" },
      { pid: 200, ppid: 9003, name: "node" },
    ],
  },
  {
    terminalId: "subshell",
    killed: false,
    processes: [
      { pid: 9004, ppid: 1, name: "zsh" },
      { pid: 300, ppid: 9004, name: "zsh" },
      { pid: 301, ppid: 300, name: "sleep" },
    ],
  },
  {
    terminalId: "unknown",
    killed: true,
    // A missing process name alone is not evidence of exec.
    processes: [{ pid: 9005, ppid: 1, name: "" }],
  },
];

terminalManagerTests("TerminalManager idle cleanup", (it) => {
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
            idleShellCases.flatMap(({ processes }) =>
              processes.map((entry) => ({
                ...entry,
                name: entry.ppid === 1 && !commandsStarted ? "zsh" : entry.name,
              })),
            ),
          ),
        }).pipe(Effect.provide(layerWithHostPlatform(platform)));
        for (const { terminalId } of idleShellCases) {
          yield* manager.open(openInput({ terminalId }));
          yield* manager.write({ threadId: "thread-1", terminalId, data: "exec command\r" });
        }

        commandsStarted = true;
        yield* manager.closeIdle({ threadId: "thread-1" });

        expect(ptyAdapter.processes.map((process) => process.killed)).toEqual(
          idleShellCases.map(({ killed }) => killed),
        );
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
        yield* signalOnTerminalOutput(manager, redrawSeen, (data) => data === lastWrite);
        const completion = yield* startObservedProjectSetup(manager, baseDir, written);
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
        const done = yield* completion.pipe(Effect.forkChild({ startImmediately: true }));
        yield* TestClock.adjust("500 millis");
        yield* endRedraw;
        // Closing flushes history, which waits out its debounce; this stays inside the 1 s prompt wait.
        yield* TestClock.adjust("250 millis");

        expect(yield* Fiber.join(done)).toMatchObject({ exitCode: 0 });
        expect(shell.killed).toBe(true);
      }).pipe(Effect.provide(TestClock.layer())),
  );
});
