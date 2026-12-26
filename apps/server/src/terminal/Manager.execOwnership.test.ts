import { DEFAULT_TERMINAL_ID, type TerminalEvent } from "@t3tools/contracts/terminal";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { expect } from "vite-plus/test";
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

terminalManagerTests("TerminalManager exec ownership across stale snapshots", (it) => {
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
});

terminalManagerTests("TerminalManager ownership during process refresh", (it) => {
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
});

terminalManagerTests("TerminalManager exec and child process reporting", (it) => {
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
});
