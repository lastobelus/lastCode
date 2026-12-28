import { DEFAULT_TERMINAL_ID, type TerminalOpenInput } from "@t3tools/contracts/terminal";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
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

terminalManagerTests("TerminalManager queued and overlapping shell snapshots", (it) => {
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
});

terminalManagerTests("TerminalManager shell confirmation", (it) => {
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
});

terminalManagerTests("TerminalManager shared first-input snapshots", (it) => {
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
          processTable: source === "native" ? processTable : null,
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
          processTable: source === "native" ? processTable : null,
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
});
