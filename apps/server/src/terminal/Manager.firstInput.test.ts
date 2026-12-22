import { DEFAULT_TERMINAL_ID } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Scheduler from "effect/Scheduler";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";
import { expect } from "vite-plus/test";
import * as ProcessRunner from "../processRunner.ts";
import {
  FakePtyAdapter,
  openInput,
  createManager,
  layerWithHostPlatform,
  terminalManagerTests,
} from "./Manager.testkit.ts";
import {
  exitSnapshotTestProcesses,
  createSnapshotBoundaryManager,
  readIdleInspectionMetadata,
} from "./Manager.processes.testkit.ts";

terminalManagerTests("TerminalManager first-input ordering", (it) => {
  it.effect.each([
    { label: "idle setup prompt", root: "zsh", children: [], probeSucceeds: true, active: false },
    { label: "childless exec", root: "node", children: [], probeSucceeds: true, active: true },
    {
      label: "background job",
      root: "zsh",
      children: [{ pid: 102, ppid: 9000, name: "node" }],
      probeSucceeds: true,
      active: true,
    },
    { label: "unconfirmed root", root: "zsh", children: [], probeSucceeds: false, active: true },
  ])(
    "identifies the first macOS zsh input independently of a slow census: $label",
    ({ root, children, probeSucceeds, active }) =>
      Effect.gen(function* () {
        const releaseCensus = yield* Deferred.make<void>();
        const cancellationStarted = yield* Deferred.make<void>();
        const releaseCancellation = yield* Deferred.make<void>();
        const processRunner: ProcessRunner.ProcessRunner["Service"] = {
          run: ({ args }) => {
            expect(args).toEqual(["-p", "9000", "-o", "comm="]);
            return probeSucceeds
              ? Effect.succeed({
                  stdout: "/bin/zsh\n",
                  stderr: "",
                  code: ChildProcessSpawner.ExitCode(0),
                  timedOut: false,
                  stdoutTruncated: false,
                  stderrTruncated: false,
                  stdoutInvalidUtf8: false,
                  stderrInvalidUtf8: false,
                })
              : Effect.never.pipe(
                  Effect.ensuring(
                    Deferred.succeed(cancellationStarted, undefined).pipe(
                      Effect.andThen(Deferred.await(releaseCancellation)),
                    ),
                  ),
                );
          },
        };
        const { manager, ptyAdapter } = yield* createManager(5, {
          shellResolver: () => "/bin/zsh",
          subprocessPollIntervalMs: 60_000,
          processTable: Deferred.await(releaseCensus).pipe(
            Effect.as([
              { pid: 9000, ppid: 1, name: root },
              { pid: 100, ppid: 1, name: "zsh" },
              { pid: 101, ppid: 100, name: "gitstatusd" },
              ...children,
            ]),
          ),
        }).pipe(
          Effect.provideService(ProcessRunner.ProcessRunner, processRunner),
          Effect.provide(layerWithHostPlatform("darwin")),
        );
        const terminal = openInput({ terminalId: "setup-worktree" });
        yield* manager.open(terminal);
        const process = ptyAdapter.processes[0]!;
        process.exitOnKill = "SIGTERM";
        const writing = yield* manager
          .write({ ...terminal, expectedPid: process.pid, data: "prepare\r" })
          .pipe(Effect.forkScoped({ startImmediately: true }));
        yield* TestClock.adjust("100 millis");
        if (!probeSucceeds) {
          yield* Deferred.await(cancellationStarted);
          const writesBeforeProcessCleanup = [...process.writes];
          yield* Deferred.succeed(releaseCancellation, undefined);
          expect(writesBeforeProcessCleanup).toEqual(["prepare\r"]);
        }
        yield* Fiber.join(writing);
        yield* Deferred.succeed(releaseCensus, undefined);

        const metadata = yield* manager.refreshMetadata;
        yield* manager.closeIdle({ ...terminal, expectedPid: process.pid });
        const killed = process.killed;
        if (!killed) yield* exitSnapshotTestProcesses(manager, ptyAdapter, [terminal]);
        expect(metadata[0]?.hasRunningSubprocess).toBe(active);
        expect(killed).toBe(!active);
      }).pipe(Effect.provide(TestClock.layer())),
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
});

terminalManagerTests("TerminalManager first-input cleanup and timeouts", (it) => {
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
        yield* manager.waitForThreadShutdown("thread-1");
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
});
