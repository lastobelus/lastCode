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

terminalManagerTests("TerminalManager same-thread idle inspections", (it) => {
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
});

terminalManagerTests("TerminalManager cleanup snapshots", (it) => {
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
});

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
});
