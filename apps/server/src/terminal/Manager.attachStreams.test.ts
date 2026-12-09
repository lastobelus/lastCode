import {
  DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
  DEFAULT_TERMINAL_ID,
  TerminalAttachStreamEvent,
  retainedTerminalHistory,
  terminalSequenceEnd,
  terminalSequenceStateAfter,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { expect } from "vite-plus/test";
import * as TerminalManager from "./Manager.ts";
import {
  type FakePtyProcess,
  GatedPtyAdapter,
  openInput,
  createManager,
  terminalManagerTests,
} from "./Manager.testkit.ts";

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

terminalManagerTests("TerminalManager shared attachments", (it) => {
  it.effect("clips read-only observe snapshots to maxHistoryBytes while keeping full history", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const opened = yield* manager.open(openInput());
      const process = ptyAdapter.processes[0]!;
      const done = yield* Deferred.make<void>();
      const unsub = yield* manager.subscribe((event) =>
        event.type === "output" && event.data.includes("END")
          ? Deferred.succeed(done, undefined).pipe(Effect.asVoid)
          : Effect.void,
      );
      process.emitData(`${"a".repeat(200)}END`);
      yield* Deferred.await(done);
      unsub();

      const observed: TerminalAttachStreamEvent[] = [];
      const stop = yield* manager.observeStream(
        {
          threadId: opened.threadId,
          terminalId: opened.terminalId,
          maxHistoryBytes: 16,
          supportsSnapshotSequenceState: true,
        },
        (event) =>
          Effect.sync(() => {
            observed.push(event);
          }),
      );
      stop();

      expect(observed).toMatchObject([
        {
          type: "snapshot",
          snapshot: {
            history: `${"a".repeat(13)}END`,
          },
        },
      ]);
      const full: TerminalAttachStreamEvent[] = [];
      const stopFull = yield* manager.observeStream(
        { threadId: opened.threadId, terminalId: opened.terminalId },
        (event) =>
          Effect.sync(() => {
            full.push(event);
          }),
      );
      stopFull();
      expect(full).toMatchObject([
        {
          type: "snapshot",
          snapshot: {
            history: `${"a".repeat(200)}END`,
          },
        },
      ]);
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
});

terminalManagerTests("TerminalManager attach stream backpressure", (it) => {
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
      const reopenGate = {
        spawning: yield* Deferred.make<void>(),
        release: yield* Deferred.make<void>(),
      };
      ptyAdapter.gate = reopenGate;
      const closed = yield* manager.close(input).pipe(Effect.forkChild({ startImmediately: true }));
      const reopened = yield* manager
        .open(input)
        .pipe(Effect.forkChild({ startImmediately: true }));
      reopenedProcess.emitData("old session\n");
      yield* Deferred.succeed(gate.release, undefined);
      // Reopen acquires its workspace before the thread lock. Wait until its spawn holds the lock.
      yield* Deferred.await(reopenGate.spawning);
      const recovery = yield* pull.pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.succeed(reopenGate.release, undefined);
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
});

terminalManagerTests("TerminalManager observer snapshots", (it) => {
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
