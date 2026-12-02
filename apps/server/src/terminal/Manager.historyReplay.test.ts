import { assert } from "@effect/vitest";
import { DEFAULT_MAX_TERMINAL_BUFFER_BYTES, DEFAULT_TERMINAL_ID } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { expect } from "vite-plus/test";
import {
  openInput,
  historyLogPath,
  createManager,
  readFileString,
  terminalManagerTests,
} from "./Manager.testkit.ts";

terminalManagerTests("TerminalManager terminal history replay", (it) => {
  it.effect("retains plain Unicode and control characters around a split query", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0]!;
      // Mojibake like "â€\u009d" (for ”) carries C1 code points that libghostty prints as text.
      const before = "café\t界🙂\u0007\u009c\u0085 â€\u009d Ð\u0090 \u009e\u009f\u009b6n";
      const after = "e\u0301\r\n";

      process.emitData(before);
      process.emitData("\u001b[5");
      process.emitData(`n${after}`);
      yield* manager.close({ threadId: "thread-1" });

      expect((yield* manager.open(openInput())).history).toBe(before + after);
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

  // Ghostty executes 0x00-0x0F inside a CSI and ignores DEL and 0x10-0x1F; none change the query.
  it.effect.each([
    { name: "NUL in DA", data: "A\u001b[0\u0000cB", history: "AB" },
    { name: "DEL in DA", data: "A\u001b[0\u007fcB", history: "AB" },
    { name: "NUL in DECRQM", data: "A\u001b[?2026\u0000$pB", history: "AB" },
    { name: "CR in DSR", data: "AB\u001b[5\rnC", history: "AB\rC" },
    { name: "DLE in DSR", data: "AB\u001b[5\u0010nC", history: "ABC" },
    // Ghostty reads non-ASCII there as UTF-8 bytes: it drops é and runs 0x80-0x9F as C1 controls.
    { name: "é in DA", data: "A\u001b[0écB", history: "AB" },
    { name: "DECID byte in a CSI", data: "A\u001b[嚠B", history: "A\ufffdB" },
    {
      name: "C1 DCS then C1 CSI in DSR",
      data: "A\u001b[\u0090\u009b6nB",
      history: "A\u001bP\u009cB",
    },
    { name: "ESC in DSR", data: "A\u001b[5\u001b[6nB", history: "AB" },
  ])(
    "strips a query with an embedded control but keeps what the terminal ran ($name)",
    ({ data, history }) =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager();
        yield* manager.open(openInput());
        ptyAdapter.processes[0]!.emitData(data);
        yield* manager.close({ threadId: "thread-1" });

        const reopened = yield* manager.open(openInput());
        const restored = reopened.history.replaceAll("\u0000", "");
        expect(restored.split("\u001b[?1049h")[0]).toBe(history);
      }),
  );

  // Ghostty aborts a CSI at a non-ASCII code point and prints it and what follows.
  it.effect("keeps a CSI interrupted by non-ASCII text in history", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      yield* manager.open(openInput());
      ptyAdapter.processes[0]!.emitData("A\u001b[界nB");
      yield* manager.close({ threadId: "thread-1" });

      const reopened = yield* manager.open(openInput());
      expect(reopened.history.split("\u001b[?1049h")[0]).toBe("A\u001b[界nB");
    }),
  );

  it.effect.each([
    { name: "OSC", sequence: "\u001b]0;unfinished" },
    { name: "DCS", sequence: "\u001bPunfinished" },
    { name: "PM", sequence: "\u001b^unfinished" },
    { name: "APC", sequence: "\u001b_unfinished" },
    { name: "CSI", sequence: "\u001b[5" },
  ])("keeps output after a cancelled $name sequence in history", ({ sequence }) =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(10);
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0]!;
      // A new escape sequence also aborts one, as in xterm.js; keep it last so CAN cannot end it.
      for (const cancel of ["\u0018", "\u001a", "\u001b[0m"]) {
        process.emitData(sequence);
        process.emitData(cancel);
        process.emitData("next line\n");
        process.emitData(`${sequence}${cancel}next line\n`);
      }
      yield* manager.close({ threadId: "thread-1" });

      const reopened = yield* manager.open(openInput());
      expect(reopened.history.match(/next line/g)).toHaveLength(6);
    }),
  );
});

terminalManagerTests("TerminalManager history across partial sequences", (it) => {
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

  it.effect("keeps a decoded U+009C inside a stripped OSC query out of history", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0]!;
      // libghostty receives UTF-8 (c2 9c), which is OSC payload; only ESC \ ends this string.
      process.emitData("A\u001b]11;?\u009cHIDDEN\u001b\\B\n");
      // A DCS string does end at U+009C there, so the text after it stays visible.
      process.emitData("C\u001bP$qm\u009cSHOWN\u001b\\D\n");
      yield* manager.close({ threadId: "thread-1" });

      expect((yield* manager.open(openInput())).history).toMatch(/^AB\nCSHOWN\u001b\\D\n/);
    }),
  );

  it.effect("starts a snapshot inside the sequence the terminal has not finished", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter, logsDir } = yield* createManager();
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0]!;
      const outputs = yield* Queue.unbounded<void>();
      const unsubscribe = yield* manager.subscribe((event) =>
        event.type === "output" ? Queue.offer(outputs, undefined).pipe(Effect.asVoid) : Effect.void,
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      const historyAfter = Effect.fnUntraced(function* (data: string) {
        process.emitData(data);
        yield* Queue.take(outputs);
        return (yield* manager.open(openInput())).history;
      });

      expect(yield* historyAfter("A\u001b]0;ti")).toBe("A\u001b]0;ti");
      // A long string would push history out of the client's budget, so its payload is left out.
      expect(yield* historyAfter("x".repeat(4_096))).toBe("A\u001b]");
      // Past the limit only the introducer is left to replay.
      expect(yield* historyAfter("x".repeat(DEFAULT_MAX_TERMINAL_BUFFER_BYTES))).toBe(
        "A\u001b\\\u001b]",
      );
      expect(yield* historyAfter("\u0007B")).toBe("A\u001b\\B");

      // Saved history has no live output to finish the sequence.
      process.emitData("\u001b]0;open");
      yield* Queue.take(outputs);
      yield* manager.close({ threadId: "thread-1" });
      expect(yield* readFileString(yield* historyLogPath(logsDir))).toBe("A\u001b\\B");
    }),
  );

  it.effect.each([
    { name: "NUL padding", body: "31" + "\u0000".repeat(4_096) + "\r", replay: "31\r" },
    { name: "DEL padding", body: "31" + "\u007f".repeat(4_096) + "\r", replay: "31\r" },
    { name: "non-ASCII padding", body: "31" + "é".repeat(4_096) + "\r", replay: "31\r" },
    { name: "over-budget parameters", body: "1".repeat(5_000) + "\r", replay: "\r" },
    {
      name: "parameters filling the budget",
      body: "1".repeat(4_094) + "\r",
      replay: "1".repeat(4_094),
    },
    { name: "repeated carriage returns", body: "31" + "\r".repeat(4_094), replay: "31\r" },
    {
      name: "over-budget line feeds",
      body: "31" + "\n".repeat(4_094),
      replay: "31" + "\n".repeat(4_092),
    },
  ])("replays an unfinished CSI with $name on attach", ({ body, replay }) =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const input = openInput();
      const live = yield* Stream.toPull(manager.attachOutputStream(input, "live"));
      yield* live;
      const process = ptyAdapter.processes[0]!;
      process.emitData("prompt\u001b[" + body);
      yield* live;

      const joining = yield* Stream.toPull(manager.attachOutputStream(input, "joining"));
      const [event] = yield* joining;
      if (event?.type !== "snapshot") throw new Error("Expected a terminal snapshot");
      process.emitData("mX");
      const [output] = yield* joining;
      if (output?.type !== "output") throw new Error("Expected live terminal output");

      expect(event.snapshot.history + output.data).toBe("prompt\u001b[" + replay + "mX");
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
        // eslint-disable-next-line no-extend-native -- Count reads without retaining millions of spy call records.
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
            // eslint-disable-next-line no-extend-native -- Restore the counting hook even when the test fails.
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

  it.effect(
    "preserves chunk-split ESC sequences with intermediate bytes without leaking final bytes",
    () =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager();
        yield* manager.open(openInput());
        const process = ptyAdapter.processes[0];
        expect(process).toBeDefined();
        if (!process) return;

        process.emitData("before ");
        process.emitData("\u001b(");
        process.emitData("Bafter\n");

        yield* manager.close({ threadId: "thread-1" });

        const reopened = yield* manager.open(openInput());
        expect(reopened.history.startsWith("before \u001b(Bafter\n")).toBe(true);
      }),
  );
});
