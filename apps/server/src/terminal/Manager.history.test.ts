import { it } from "@effect/vitest";
import {
  DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
  DEFAULT_TERMINAL_ID,
  TerminalAttachStreamEvent,
  terminalSequenceEnd,
  terminalSequenceStateAfter,
} from "@t3tools/contracts/terminal";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as FileSystem from "effect/FileSystem";
import * as PlatformError from "effect/PlatformError";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Queue from "effect/Queue";
import * as SynchronizedRef from "effect/SynchronizedRef";
import { expect, vi } from "vite-plus/test";
import * as TerminalManager from "./Manager.ts";
import {
  openInput,
  historyLogPath,
  createManager,
  readFileString,
  terminalManagerTests,
} from "./Manager.testkit.ts";

vi.mock("effect/SynchronizedRef", async (importOriginal) => {
  const original = await importOriginal<typeof SynchronizedRef>();
  return { ...original, make: vi.fn(original.make) };
});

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

function checkRetainedHistory(maxLines: number, maxBytes: number, nextFragment: () => string) {
  let full = "before\ninitial\n";
  const initialExpected = retainedHistory(full, maxLines, maxBytes);
  const history = new TerminalManager.BoundedTerminalHistory(maxLines, full, maxBytes);
  expect(history.value()).toBe(initialExpected);

  for (let step = 0; step < 300; step += 1) {
    if (step % 73 === 0) {
      history.clear();
      full = "";
      expect(history.value()).toBe("");
    }
    const chunk = nextFragment() + nextFragment();
    history.append(chunk);
    full += chunk;
    const expected = retainedHistory(full, maxLines, maxBytes);
    expect(history.value()).toBe(expected);
  }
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
      checkRetainedHistory(maxLines, maxBytes, nextFragment);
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
});

it("keeps the first four pending intermediates and preserves consecutive escape sequences", () => {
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

type HistoryRecoveryFailure = "writeFileString" | "rename";

const checkHistoryRecovery = Effect.fnUntraced(function* (
  historyByteLimit: number,
  persisted: string,
  expected: string,
  failure?: HistoryRecoveryFailure,
) {
  const fs = yield* FileSystem.FileSystem;
  let failed = false;
  const shouldFail = (method: HistoryRecoveryFailure) => failure === method && !failed;
  const fail = (method: HistoryRecoveryFailure) => {
    failed = true;
    return Effect.fail(
      PlatformError.systemError({
        _tag: "Unknown",
        module: "FileSystem",
        method,
        cause: { code: "ENOSPC" },
      }),
    );
  };
  const recovered = yield* createManager(5_000, { historyByteLimit }).pipe(
    Effect.provideService(FileSystem.FileSystem, {
      ...fs,
      writeFileString: (file, data, options) =>
        shouldFail("writeFileString") && data === expected
          ? fs
              .writeFileString(file, "partial", options)
              .pipe(Effect.andThen(() => fail("writeFileString")))
          : fs.writeFileString(file, data, options),
      rename: (from, to) => (shouldFail("rename") ? fail("rename") : fs.rename(from, to)),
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
});

terminalManagerTests("TerminalManager bounded history persistence", (it) => {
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
});

terminalManagerTests("TerminalManager history writes", (it) => {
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
      for (const failure of [undefined, "writeFileString", "rename"] as const) {
        yield* checkHistoryRecovery(maxBytes, persisted, expected, failure);
      }
      yield* manager.close({ threadId: "thread-1" });
      expect((yield* manager.open(openInput())).history).toBe(expected);
      expect(yield* fs.readFileString(yield* historyLogPath(logsDir))).toBe(expected);
    }),
  );
});

function observeProcessQueue() {
  let readState: Effect.Effect<unknown> = Effect.void;
  const makeRef = vi.mocked(SynchronizedRef.make).getMockImplementation()!;
  const capture = vi.spyOn(SynchronizedRef, "make").mockImplementation(<A>(value: A) =>
    makeRef(value).pipe(
      Effect.tap((ref) =>
        Effect.sync(() => {
          if (Predicate.isObjectOrArray(value) && "sessions" in value) {
            readState = SynchronizedRef.get(ref);
          }
        }),
      ),
    ),
  );
  const pendingEvents = Effect.suspend(() => readState).pipe(
    Effect.map((value) => {
      const state = value as {
        sessions: ReadonlyMap<
          string,
          { pendingProcessEvents: ReadonlyArray<{ data?: string } | undefined> }
        >;
      };
      return [...state.sessions.values()].flatMap((session) => session.pendingProcessEvents);
    }),
  );
  return {
    pendingEvents,
    [Symbol.dispose]() {
      capture.mockRestore();
    },
  };
}

terminalManagerTests("TerminalManager output queue retention", (it) => {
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

  it.effect("releases delivered output while the process queue stays busy", () =>
    Effect.gen(function* () {
      // Observe retained payloads, since delivery and bounded history alone cannot detect a leak.
      using processQueue = observeProcessQueue();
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
      const firstChunk = "start";
      const queuedChunks = ["queued-a", "queued-b"].map((chunk) => chunk.padEnd(chunkBytes, "x"));
      const initialChunks = [firstChunk, ...queuedChunks];
      const deliveryMilestones = new Map([
        [1, Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)))],
        [
          chunkCount,
          Deferred.succeed(measured, undefined).pipe(Effect.andThen(Deferred.await(finish))),
        ],
        [
          chunkCount + queuedChunks.length,
          Deferred.succeed(drained, undefined).pipe(Effect.asVoid),
        ],
      ]);
      let delivered = 0;
      const unsubscribe = yield* manager.subscribe((event) =>
        Effect.gen(function* () {
          if (event.type !== "output") return;
          delivered += 1;
          expect(event.data).toBe(
            initialChunks[delivered - 1] ??
              `${delivered - initialChunks.length}`.padEnd(chunkBytes, "x"),
          );
          const milestone = deliveryMilestones.get(delivered);
          if (milestone) yield* milestone;
          if (delivered < chunkCount) {
            process.emitData(`${delivered}`.padEnd(chunkBytes, "x"));
          }
        }),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      process.emitData(firstChunk);
      yield* Deferred.await(entered);
      for (const chunk of queuedChunks) process.emitData(chunk);
      yield* Deferred.succeed(release, undefined);
      yield* Deferred.await(measured);

      const retained = yield* processQueue.pendingEvents;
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
});

const openQueryReplayTerminal = Effect.gen(function* () {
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
  return { manager, input, emitAndWait };
});

const pullAttachEventsUntil = Effect.fnUntraced(function* <E>(
  pull: Effect.Effect<ReadonlyArray<TerminalAttachStreamEvent>, E>,
  matches: (event: TerminalAttachStreamEvent) => boolean,
) {
  const events: TerminalAttachStreamEvent[] = [];
  while (!events.some(matches)) events.push(...(yield* pull));
  return events;
});

terminalManagerTests("TerminalManager query replay", (it) => {
  // Native mobile terminals answer queries with ordinary writes, not marked replies.
  it.effect("does not resend a query another viewer answered with an unmarked write", () =>
    Effect.gen(function* () {
      const { manager, input, emitAndWait } = yield* openQueryReplayTerminal;
      const query = "\u001b]11;?\u001b\\";
      const output = (text: string) => (event: TerminalAttachStreamEvent) =>
        event.type === "output" && event.data.includes(text);

      const mobile = yield* Stream.toPull(manager.attachOutputStream(input, "mobile"));
      const web = yield* Stream.toPull(
        manager.attachOutputStream({ ...input, maxHistoryBytes: 1024 }, "web"),
      );
      const snapshot = (event: TerminalAttachStreamEvent) => event.type === "snapshot";
      yield* pullAttachEventsUntil(mobile, snapshot);
      yield* pullAttachEventsUntil(web, snapshot);
      yield* emitAndWait("hello\n");
      yield* pullAttachEventsUntil(mobile, output("hello"));
      yield* pullAttachEventsUntil(web, output("hello"));

      yield* emitAndWait(query);
      yield* pullAttachEventsUntil(mobile, output(query));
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

      const recovered = yield* pullAttachEventsUntil(web, snapshot);
      yield* emitAndWait("done");
      recovered.push(...(yield* pullAttachEventsUntil(web, output("done"))));
      expect(recovered.some(output(query))).toBe(false);
    }),
  );

  it.effect("does not resend queries a viewer missed while detached", () =>
    Effect.gen(function* () {
      const { manager, input, emitAndWait } = yield* openQueryReplayTerminal;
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
});
