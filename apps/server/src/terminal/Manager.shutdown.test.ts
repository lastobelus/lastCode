import * as FileSystem from "effect/FileSystem";
import { assert } from "@effect/vitest";
import {
  DEFAULT_TERMINAL_ID,
  type TerminalEvent,
  type TerminalMetadataStreamEvent,
} from "@t3tools/contracts/terminal";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import { expect } from "vite-plus/test";
import {
  FakePtyAdapter,
  type FakePtyProcess,
  openInput,
  createManager,
  expectedKillSignals,
  terminalManagerTests,
} from "./Manager.testkit.ts";

terminalManagerTests("TerminalManager terminal exit confirmation", (it) => {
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
});

terminalManagerTests("TerminalManager shutdown failures and retries", (it) => {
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
});

terminalManagerTests("TerminalManager thread shutdown isolation", (it) => {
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
});
