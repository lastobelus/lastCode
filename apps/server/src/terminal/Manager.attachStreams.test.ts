import {
  DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
  DEFAULT_TERMINAL_ID,
  type TerminalAttachInput,
  TerminalAttachStreamEvent,
  type TerminalEvent,
  type TerminalObserveInput,
  type TerminalOpenInput,
  retainedTerminalHistory,
  terminalSequenceEnd,
  terminalSequenceStateAfter,
} from "@t3tools/contracts/terminal";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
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

const emitAndWaitForEvent = Effect.fnUntraced(function* (
  manager: TerminalManager.TerminalManager["Service"],
  matches: (event: TerminalEvent) => boolean,
  emit: () => void,
) {
  const seen = yield* Deferred.make<TerminalEvent>();
  const stop = yield* manager.subscribe((event) =>
    matches(event) ? Deferred.succeed(seen, event).pipe(Effect.asVoid) : Effect.void,
  );
  emit();
  return yield* Deferred.await(seen).pipe(Effect.ensuring(Effect.sync(stop)));
});

const emitOutputAndWait = Effect.fnUntraced(function* (
  manager: TerminalManager.TerminalManager["Service"],
  process: FakePtyProcess,
  data: string,
) {
  const event = yield* emitAndWaitForEvent(
    manager,
    (event) => event.type === "output" && event.data === data,
    () => process.emitData(data),
  );
  return event.sequence ?? 0;
});

type StreamSubscriber<Input, Error> = (
  input: Input,
  listener: (event: TerminalAttachStreamEvent) => Effect.Effect<void>,
) => Effect.Effect<() => void, Error>;

const recordStreamEvents = Effect.fnUntraced(function* <Input, Error>(
  subscribe: StreamSubscriber<Input, Error>,
  input: Input,
  onRecorded: (event: TerminalAttachStreamEvent) => Effect.Effect<void> = () => Effect.void,
) {
  const events: TerminalAttachStreamEvent[] = [];
  const stop = yield* subscribe(input, (event) =>
    Effect.sync(() => {
      events.push(event);
    }).pipe(Effect.andThen(() => onRecorded(event))),
  );
  yield* Effect.addFinalizer(() => Effect.sync(stop));
  return events;
});

const collectInitialEvents = <Input, Error>(
  subscribe: StreamSubscriber<Input, Error>,
  input: Input,
) => Effect.scoped(recordStreamEvents(subscribe, input));

const requireSnapshot = (
  event: TerminalAttachStreamEvent | undefined,
  message = "Expected snapshot",
) => {
  if (event?.type !== "snapshot") throw new Error(message);
  return event;
};

const readAttachSnapshot = Effect.fnUntraced(function* (
  manager: TerminalManager.TerminalManager["Service"],
  input: TerminalAttachInput,
) {
  const [first] = yield* collectInitialEvents(manager.attachStream, input);
  return requireSnapshot(first).snapshot;
});

// Publishes 9 MiB of output, past a stream's 8 MiB budget, while nothing pulls.
const publishPastOutputBudget = (
  manager: TerminalManager.TerminalManager["Service"],
  process: FakePtyProcess,
) =>
  emitAndWaitForEvent(
    manager,
    (event) => event.type === "output" && event.data === "last\n",
    () => {
      for (let index = 0; index < 9; index++) process.emitData("x".repeat(1024 * 1024));
      process.emitData("last\n");
    },
  ).pipe(Effect.asVoid);

terminalManagerTests("TerminalManager shared attachments", (it) => {
  it.effect("clips read-only observe snapshots to maxHistoryBytes while keeping full history", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const { threadId, terminalId } = yield* manager.open(openInput());
      const terminal = { threadId, terminalId };
      const process = ptyAdapter.processes[0]!;
      const history = `${"a".repeat(200)}END`;
      yield* emitAndWaitForEvent(
        manager,
        (event) => event.type === "output" && event.data.includes("END"),
        () => process.emitData(history),
      );

      const clipped = yield* collectInitialEvents(manager.observeStream, {
        ...terminal,
        maxHistoryBytes: 16,
        supportsSnapshotSequenceState: true,
      });
      const clippedHistory = `${"a".repeat(13)}END`;
      expect(clipped).toMatchObject([{ type: "snapshot", snapshot: { history: clippedHistory } }]);

      const full = yield* collectInitialEvents(manager.observeStream, terminal);
      expect(full).toMatchObject([{ type: "snapshot", snapshot: { history } }]);
    }),
  );

  it.effect("keeps attach streams live when a terminal id is closed and reopened", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const events = yield* recordStreamEvents(manager.attachStream, openInput());

      yield* manager.close({
        threadId: "thread-1",
        terminalId: DEFAULT_TERMINAL_ID,
        deleteHistory: true,
      });
      yield* manager.open(openInput());

      expect(events.map((event) => event.type)).toEqual(["snapshot", "closed", "snapshot"]);
      expect(
        events.filter((event) => event.type === "snapshot").map((event) => event.snapshot.status),
      ).toEqual(["running", "running"]);
      expect(ptyAdapter.spawnInputs).toHaveLength(2);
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
      const sharedSession = { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID };
      const replyToQuery = (viewerId: string, terminalId = sharedSession.terminalId) =>
        manager.write({ ...sharedSession, terminalId, data: modeReply, reply: true }, viewerId);

      yield* replyToQuery("first");
      yield* replyToQuery("second");
      yield* manager.write({ ...sharedSession, data: "iHELLO" }, "second");
      yield* replyToQuery("second", "other");
      expect(shared!.writes).toEqual([modeReply, "iHELLO"]);
      expect(other!.writes).toEqual([modeReply]);

      stopFirst();
      yield* replyToQuery("first");
      yield* replyToQuery("second");
      yield* replyToQuery("first");
      expect(shared!.writes).toEqual([modeReply, "iHELLO", modeReply]);
    }),
  );
});

const lastReportedPtySize = (events: ReadonlyArray<TerminalAttachStreamEvent>) => {
  const report = events
    .map<Record<string, unknown>>((event) => (event.type === "snapshot" ? event.snapshot : event))
    .findLast(
      (event): event is { cols: number; rows: number } =>
        typeof event.cols === "number" && typeof event.rows === "number",
    );
  return report ? { cols: report.cols, rows: report.rows } : null;
};

const wideViewerSize = { cols: 130, rows: 15 } as const;
const narrowViewerSize = { ...wideViewerSize, cols: 54 } as const;

terminalManagerTests("TerminalManager shared PTY sizing", (it) => {
  // Which client owns the shared PTY size is left open by the issue, so this only asserts
  // that every attached renderer is told the grid the PTY actually has.
  it.effect("tells every attached stream the shared PTY size when attaches disagree", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const wideEvents = yield* recordStreamEvents(manager.attachStream, openInput(wideViewerSize));
      const narrowEvents = yield* recordStreamEvents(
        manager.attachStream,
        openInput(narrowViewerSize),
      );

      const spawned = ptyAdapter.spawnInputs[0]!;
      const ptySize = ptyAdapter.processes[0]!.resizeCalls.at(-1) ?? {
        cols: spawned.cols,
        rows: spawned.rows,
      };
      expect({
        wide: lastReportedPtySize(wideEvents),
        narrow: lastReportedPtySize(narrowEvents),
      }).toEqual({ wide: ptySize, narrow: ptySize });
    }),
  );

  it.effect("gives the PTY back to the remaining viewer when the narrowest one detaches", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const restored = yield* Deferred.make<void>();
      const stopWide = yield* manager.attachStream(
        openInput(wideViewerSize),
        (event) =>
          event.type === "activity" &&
          event.cols === wideViewerSize.cols &&
          event.rows === wideViewerSize.rows
            ? Deferred.succeed(restored, undefined).pipe(Effect.asVoid)
            : Effect.void,
        undefined,
        "wide",
      );
      yield* Effect.addFinalizer(() => Effect.sync(stopWide));
      const stopNarrow = yield* manager.attachStream(
        openInput(narrowViewerSize),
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
      expect(process.resizeCalls.at(-1)).toEqual(wideViewerSize);
    }),
  );
});

const holdNextPtySpawn = Effect.fnUntraced(function* (ptyAdapter: GatedPtyAdapter) {
  const spawning = yield* Deferred.make<void>();
  const release = yield* Deferred.make<void>();
  ptyAdapter.gate = { spawning, release };
  return { started: Deferred.await(spawning), release: Deferred.succeed(release, undefined) };
});

type AttachEventPull<Error, Requirements> = Effect.Effect<
  ReadonlyArray<TerminalAttachStreamEvent>,
  Error,
  Requirements
>;

const emitAndExpectOutput = Effect.fnUntraced(function* <Error, Requirements>(
  process: FakePtyProcess,
  pull: AttachEventPull<Error, Requirements>,
  data: string,
) {
  process.emitData(data);
  expect(yield* pull).toMatchObject([{ type: "output", data }]);
});

const pullDuringConcurrentReopen = Effect.fnUntraced(function* <Error, Requirements>(options: {
  manager: TerminalManager.TerminalManager["Service"];
  ptyAdapter: GatedPtyAdapter;
  input: TerminalOpenInput;
  otherWorkspaceDir: string;
  oldProcess: FakePtyProcess;
  pull: AttachEventPull<Error, Requirements>;
}) {
  const { manager, ptyAdapter, input, otherWorkspaceDir, oldProcess, pull } = options;
  // Another workspace's spawn holds the thread lock without blocking reopen's workspace lease.
  const holderSpawn = yield* holdNextPtySpawn(ptyAdapter);
  const holder = yield* manager
    .open(
      openInput({ terminalId: "other", cwd: otherWorkspaceDir, worktreePath: otherWorkspaceDir }),
    )
    .pipe(Effect.forkChild({ startImmediately: true }));
  yield* holderSpawn.started;
  const reopenSpawn = yield* holdNextPtySpawn(ptyAdapter);
  const closed = yield* manager.close(input).pipe(Effect.forkChild({ startImmediately: true }));
  const reopened = yield* manager.open(input).pipe(Effect.forkChild({ startImmediately: true }));
  oldProcess.emitData("old session\n");
  yield* holderSpawn.release;

  // Reopen acquires its workspace before the thread lock. Wait until its spawn holds the lock.
  yield* reopenSpawn.started;
  const recovery = yield* pull.pipe(Effect.forkChild({ startImmediately: true }));
  yield* reopenSpawn.release;
  yield* Fiber.join(holder);
  yield* Fiber.join(closed);
  yield* Fiber.join(reopened);
  return yield* Fiber.join(recovery);
});

const expectBoundedRecoverySnapshot = (
  events: ReadonlyArray<TerminalAttachStreamEvent>,
  historyByteLimit: number,
) => {
  expect(events).toHaveLength(1);
  expect(events[0]?.type).toBe("snapshot");
  const { history } = requireSnapshot(events[0], "Expected a recovery snapshot").snapshot;
  expect(Buffer.byteLength(history)).toBeLessThanOrEqual(historyByteLimit);
  expect(history.endsWith("last\n")).toBe(true);
};

const expectRunningSnapshot = (
  events: ReadonlyArray<TerminalAttachStreamEvent>,
  process: FakePtyProcess,
) => {
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({
    type: "snapshot",
    snapshot: { status: "running", pid: process.pid },
  });
};

const closeAndReopenOnStream = Effect.fnUntraced(function* <Error, Requirements>(
  manager: TerminalManager.TerminalManager["Service"],
  ptyAdapter: GatedPtyAdapter,
  input: TerminalOpenInput,
  pull: AttachEventPull<Error, Requirements>,
) {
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
  const reopenedEvents = yield* pull;
  const reopenedProcess = ptyAdapter.processes[1]!;
  expectRunningSnapshot(reopenedEvents, reopenedProcess);
  return reopenedProcess;
});

const expectRetainedAttachHistory = Effect.fnUntraced(function* <Error, Requirements>(
  full: AttachEventPull<Error, Requirements>,
  bounded: AttachEventPull<Error, Requirements>,
  maxHistoryBytes: number,
) {
  const [fullEvents, boundedEvents] = [yield* full, yield* bounded];
  const fullSnapshot = requireSnapshot(fullEvents.at(-1), "Expected a full snapshot");
  const { history } = fullSnapshot.snapshot;
  expect(boundedEvents.at(-1)).toEqual({
    ...fullSnapshot,
    snapshot: {
      ...fullSnapshot.snapshot,
      history: retainedTerminalHistory(history, maxHistoryBytes),
    },
  });
  return history;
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

      expectBoundedRecoverySnapshot(yield* pull, historyByteLimit);
      yield* emitAndExpectOutput(process, pull, "after recovery\n");
      expect(ptyAdapter.spawnInputs).toHaveLength(1);

      yield* publishPastOutputBudget(manager, process);
      const reopenedProcess = yield* closeAndReopenOnStream(manager, ptyAdapter, input, pull);
      yield* emitAndExpectOutput(reopenedProcess, pull, "after reopen\n");

      yield* publishPastOutputBudget(manager, reopenedProcess);
      const batch = yield* pullDuringConcurrentReopen({
        manager,
        ptyAdapter,
        input,
        otherWorkspaceDir: baseDir,
        oldProcess: reopenedProcess,
        pull,
      });
      const latestProcess = ptyAdapter.processes.at(-1)!;
      expectRunningSnapshot(batch, latestProcess);
      yield* emitAndExpectOutput(latestProcess, pull, "new session only\n");
      expect(ptyAdapter.spawnInputs).toHaveLength(4);
    }),
  );

  it.effect("sends bounded attach streams only the history the client retains", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const maxHistoryBytes = 9;
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0]!;
      yield* emitAndWaitForEvent(
        manager,
        (event) => event.type === "output" && event.data === "yz\n",
        () => {
          process.emitData("aaaa\nx名😀");
          process.emitData("yz\n");
        },
      );

      const full = yield* Stream.toPull(manager.attachOutputStream(openInput(), "full"));
      const bounded = yield* Stream.toPull(
        manager.attachOutputStream({ ...openInput(), maxHistoryBytes }, "bounded"),
      );

      const initialHistory = yield* expectRetainedAttachHistory(full, bounded, maxHistoryBytes);
      expect(initialHistory).toBe("aaaa\nx名😀yz\n");
      // The cap starts inside 名, so the tail begins at the next code point.
      expect(retainedTerminalHistory("aaaa\nx名😀yz\n", maxHistoryBytes)).toBe("😀yz\n");
      process.emitData("after\n");
      expect(yield* full).toEqual(yield* bounded);

      yield* publishPastOutputBudget(manager, process);
      const recoveredHistory = yield* expectRetainedAttachHistory(full, bounded, maxHistoryBytes);
      expect(recoveredHistory).toMatch(/last\n$/);

      process.emitExit({ exitCode: 0, signal: 0 });
      expect(yield* full).toEqual(yield* bounded);
      yield* manager.attachStream({ ...openInput(), restartIfNotRunning: true }, () => Effect.void);
      yield* expectRetainedAttachHistory(full, bounded, maxHistoryBytes);
    }),
  );
});

const expectPtyUntouched = (process: FakePtyProcess) => {
  expect(process.resizeCalls).toEqual([]);
  expect(process.writes).toEqual([]);
  expect(process.killSignals).toEqual([]);
};

const expectMissingTerminalObservation = Effect.fnUntraced(function* (
  manager: TerminalManager.TerminalManager["Service"],
  input: TerminalObserveInput,
) {
  const events: TerminalAttachStreamEvent[] = [];
  const failure = yield* manager
    .observeStream(input, (event) =>
      Effect.sync(() => {
        events.push(event);
      }),
    )
    .pipe(Effect.flip);
  expect(failure._tag).toBe("TerminalSessionLookupError");
  return events;
});

terminalManagerTests("TerminalManager observer snapshots", (it) => {
  it.effect("observes terminal history and live output without changing the process", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const opened = yield* manager.open(openInput({ env: { OBSERVER_TEST: "original" } }));
      const process = ptyAdapter.processes[0]!;
      yield* emitAndWaitForEvent(
        manager,
        (event) => event.type === "output",
        () => process.emitData("existing history\n"),
      );

      const liveReceived = yield* Deferred.make<void>();
      const observed = yield* recordStreamEvents(
        manager.observeStream,
        { threadId: opened.threadId, terminalId: opened.terminalId },
        (event) =>
          event.type === "output"
            ? Deferred.succeed(liveReceived, undefined).pipe(Effect.asVoid)
            : Effect.void,
      );
      process.emitData("live output\n");
      yield* Deferred.await(liveReceived);

      expect(observed).toMatchObject([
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
      expectPtyUntouched(process);
    }),
  );

  it.effect("observes exited terminals without restarting and rejects missing sessions", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const terminal = { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID };
      const missingEvents = yield* expectMissingTerminalObservation(manager, terminal);
      expect(ptyAdapter.spawnInputs).toEqual([]);

      yield* manager.open(openInput(terminal));
      const process = ptyAdapter.processes[0]!;
      yield* emitAndWaitForEvent(
        manager,
        (event) => event.type === "exited",
        () => process.emitExit({ exitCode: 7, signal: 0 }),
      );

      const events = yield* collectInitialEvents(manager.observeStream, terminal);
      expect(events).toMatchObject([
        { type: "snapshot", snapshot: { status: "exited", exitCode: 7, pid: null } },
      ]);
      expect(ptyAdapter.spawnInputs).toHaveLength(1);
      expectPtyUntouched(process);
      expect(missingEvents).toEqual([]);
    }),
  );
});

const openReplayTerminal = Effect.fnUntraced(function* () {
  const { manager, ptyAdapter } = yield* createManager();
  const input = openInput();
  const { sessionGeneration } = yield* manager.open(input);
  return {
    manager,
    process: ptyAdapter.processes[0]!,
    replayInput: { ...input, sessionGeneration: sessionGeneration! },
  };
});

const expectIncrementalAttach = Effect.fnUntraced(function* (
  manager: TerminalManager.TerminalManager["Service"],
  input: TerminalAttachInput,
  history: string,
) {
  const snapshot = yield* readAttachSnapshot(manager, input);
  expect(snapshot.incremental).toBe(true);
  expect(snapshot.history).toBe(history);
  return snapshot;
});

const expectIncrementalAttachAndObserve = Effect.fnUntraced(function* (
  manager: TerminalManager.TerminalManager["Service"],
  replayInput: TerminalAttachInput,
  expected: { history: string; sequence: number },
) {
  const attached = yield* expectIncrementalAttach(manager, replayInput, expected.history);
  expect(attached.sequence).toBe(expected.sequence);

  const { threadId, terminalId, afterSequence, sessionGeneration } = replayInput;
  const [observed] = yield* collectInitialEvents(manager.observeStream, {
    threadId,
    terminalId,
    afterSequence,
    sessionGeneration,
  });
  expect(observed).toMatchObject({
    type: "snapshot",
    snapshot: { ...expected, incremental: true, sessionGeneration },
  });
});

const expectBoundedReplayFallbacks = Effect.fnUntraced(function* (
  manager: TerminalManager.TerminalManager["Service"],
  replayInput: TerminalAttachInput,
  options: { maxHistoryBytes: number; history: string; latestSequence: number },
) {
  const { threadId, terminalId, afterSequence, sessionGeneration } = replayInput;
  const { maxHistoryBytes, history, latestSequence } = options;
  const expected = { type: "snapshot", snapshot: { history } };

  const pull = yield* Stream.toPull(
    manager.attachOutputStream({ ...replayInput, maxHistoryBytes }, "bounded-inc"),
  );
  const [attached] = yield* pull;
  expect(attached).toMatchObject(expected);
  expect(requireSnapshot(attached).snapshot.incremental).toBeUndefined();

  const observeInput = { threadId, terminalId, afterSequence, sessionGeneration, maxHistoryBytes };
  const [observed] = yield* collectInitialEvents(manager.observeStream, observeInput);
  expect(observed).toMatchObject(expected);
  expect(requireSnapshot(observed).snapshot.incremental).toBeUndefined();

  // Resync sends a bounded full snapshot even when the cursor is caught up.
  const [resynced] = yield* collectInitialEvents(manager.resyncStream, {
    ...observeInput,
    afterSequence: latestSequence,
  });
  expect(resynced).toMatchObject({
    type: "snapshot",
    snapshot: { history, sequence: latestSequence, sessionGeneration },
  });
  expect(requireSnapshot(resynced).snapshot.incremental).toBeUndefined();
});

const expectReplayAfterEvictionAndClear = Effect.fnUntraced(function* (
  manager: TerminalManager.TerminalManager["Service"],
  process: FakePtyProcess,
  replayInput: TerminalAttachInput,
) {
  // Both writes together exceed the 64-byte replay buffer.
  yield* emitOutputAndWait(manager, process, "x".repeat(40));
  const lastOutput = "y".repeat(40);
  const seqAfterOverflow = yield* emitOutputAndWait(manager, process, lastOutput);
  const evicted = yield* readAttachSnapshot(manager, replayInput);
  expect(evicted.incremental).toBeUndefined();
  expect(evicted.history.endsWith(lastOutput)).toBe(true);

  const caughtUpInput = { ...replayInput, afterSequence: seqAfterOverflow };
  yield* expectIncrementalAttach(manager, caughtUpInput, "");

  // Clear rotates the generation and invalidates the previously caught-up cursor.
  const { threadId, terminalId, sessionGeneration } = replayInput;
  yield* manager.clear({ threadId, terminalId });
  yield* emitOutputAndWait(manager, process, "after-clear\n");
  const afterClear = yield* readAttachSnapshot(manager, caughtUpInput);
  expect(afterClear.incremental).toBeUndefined();
  expect(afterClear.history).toBe("after-clear\n");
  expect(afterClear.sessionGeneration).not.toBe(sessionGeneration);
});

terminalManagerTests("TerminalManager incremental replay", (it) => {
  it.effect(
    "replays only missed output for incremental attach and observe, falling back on reset or eviction",
    () =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager(50, { historyByteLimit: 64 });
        const input = openInput();
        yield* manager.open(input);
        const process = ptyAdapter.processes[0]!;

        const seqInitial = yield* emitOutputAndWait(manager, process, "initial-history\n");

        const full = yield* readAttachSnapshot(manager, input);
        expect(full.history).toBe("initial-history\n");
        expect(full.incremental).toBeUndefined();
        expect(full.sessionGeneration).toEqual(expect.any(String));
        expect(full.sequence).toBe(seqInitial);
        const gen1 = full.sessionGeneration!;
        const replayInput = { ...input, afterSequence: seqInitial, sessionGeneration: gen1 };

        // Caught up: 0 bytes replayed.
        const caughtUp = yield* expectIncrementalAttach(manager, replayInput, "");
        expect(caughtUp.sequence).toBe(seqInitial);

        // New output after cursor: replays only the delta for both attach and observe.
        yield* emitOutputAndWait(manager, process, "delta-1\n");
        const seqDelta = yield* emitOutputAndWait(manager, process, "delta-2\n");
        yield* expectIncrementalAttachAndObserve(manager, replayInput, {
          history: "delta-1\ndelta-2\n",
          sequence: seqDelta,
        });

        // Wrong generation falls back to full snapshot.
        const wrongGen = yield* readAttachSnapshot(manager, {
          ...replayInput,
          sessionGeneration: "stale-generation",
        });
        expect(wrongGen.incremental).toBeUndefined();
        expect(wrongGen.history).toBe("initial-history\ndelta-1\ndelta-2\n");

        // The missed output exceeds the history limit for attach and observe.
        yield* expectBoundedReplayFallbacks(manager, replayInput, {
          maxHistoryBytes: 4,
          history: "a-2\n",
          latestSequence: seqDelta,
        });

        yield* expectReplayAfterEvictionAndClear(manager, process, replayInput);
      }),
  );

  it.effect(
    "replays missed output when activity bumps eventSequence and returns empty incremental delta once caught up on output",
    () =>
      Effect.gen(function* () {
        const { manager, process, replayInput } = yield* openReplayTerminal();

        const seqBefore = yield* emitOutputAndWait(manager, process, "before\n");
        const seqOutput = yield* emitOutputAndWait(manager, process, "during-race\n");
        // Resize emits an activity event that advances session.eventSequence past seqOutput.
        yield* manager.resize({
          threadId: replayInput.threadId,
          terminalId: replayInput.terminalId,
          cols: 120,
          rows: 40,
        });

        // A client that kept afterSequence at seqBefore (ignoring activity) receives the missed output.
        const missed = yield* expectIncrementalAttach(
          manager,
          { ...replayInput, afterSequence: seqBefore },
          "during-race\n",
        );
        expect(missed.sequence).toBeGreaterThan(seqOutput);

        // A client that already received seqOutput (without advancing on activity) replays 0 bytes.
        const caughtUp = yield* expectIncrementalAttach(
          manager,
          { ...replayInput, afterSequence: seqOutput },
          "",
        );
        expect(caughtUp.sequence).toBe(missed.sequence);
      }),
  );
});

terminalManagerTests("TerminalManager snapshots across escape sequences", (it) => {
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
        const titleChunks = Array<string>(24).fill("界".repeat(8_192));
        // The second OSC's escape ends the first title without a separate terminator.
        for (const chunk of ["\u001b]0;", ...titleChunks, "\u001b]0;Build "]) {
          process.emitData(chunk);
          yield* live;
        }

        const joining = yield* Stream.toPull(
          manager.attachOutputStream(
            { ...input, maxHistoryBytes: DEFAULT_MAX_TERMINAL_BUFFER_BYTES },
            "joining",
          ),
        );
        const [event] = yield* joining;
        const { snapshot } = requireSnapshot(event, "Expected a terminal snapshot");
        process.emitData("progress\u0007ready\r\n");
        const [output] = yield* joining;
        if (output?.type !== "output") throw new Error("Expected live terminal output");

        const state = terminalSequenceStateAfter(0, snapshot.history);
        const firstVisible = terminalSequenceEnd(state, output.data);
        expect(output.data.slice(firstVisible)).toBe("ready\r\n");
      }),
  );

  it.effect(
    "falls back to a full snapshot when afterSequence lands inside an unfinished escape sequence",
    () =>
      Effect.gen(function* () {
        const { manager, process, replayInput } = yield* openReplayTerminal();

        yield* emitOutputAndWait(manager, process, "before");
        const seqPending = yield* emitOutputAndWait(manager, process, "\u001b[3");
        const seqDone = yield* emitOutputAndWait(manager, process, "1mred\n");

        const pending = yield* readAttachSnapshot(manager, {
          ...replayInput,
          afterSequence: seqPending,
        });
        expect(pending.history).toBe("before\u001b[31mred\n");
        expect(pending.incremental).toBeUndefined();

        const done = yield* expectIncrementalAttach(
          manager,
          { ...replayInput, afterSequence: seqDone },
          "",
        );
        expect(done.sequence).toBe(seqDone);
      }),
  );
});
