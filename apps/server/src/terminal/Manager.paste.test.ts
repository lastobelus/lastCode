import {
  DEFAULT_TERMINAL_ID,
  TERMINAL_BRACKETED_PASTE_START,
  TERMINAL_BRACKETED_PASTE_END,
  type TerminalWriteInput,
} from "@t3tools/contracts/terminal";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";
import { expect } from "vite-plus/test";
import {
  openInput,
  createManager,
  layerWithHostPlatform,
  terminalManagerTests,
} from "./Manager.testkit.ts";

const createPasteManager = () =>
  createManager(5, {
    subprocessInspector: () =>
      Effect.succeed({ hasRunningSubprocess: false, childCommand: null, processIds: [] }),
  });

terminalManagerTests("TerminalManager paste and split writes", (it) => {
  it.effect("checks permission for a write after a pending paste finishes", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createPasteManager();
      const target = { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID };
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0]!;
      process.onKill = () => process.emitExit({ exitCode: 0, signal: 0 });
      yield* manager.write({ ...target, data: "first", plainWrite: "start" }, "paste");
      let permitted = true;
      const canWrite = Effect.sync(() => permitted);
      const pending = yield* manager
        .writeAuthorized({ ...target, data: "guarded" }, canWrite)
        .pipe(Effect.forkScoped({ startImmediately: true }));
      expect(process.writes).toEqual(["first"]);

      permitted = false;
      yield* manager.write({ ...target, data: "last", plainWrite: "end" }, "paste");

      expect(yield* Fiber.join(pending)).toBe(false);
      expect(process.writes).toEqual(["first", "last"]);

      permitted = true;
      expect(yield* manager.writeAuthorized({ ...target, data: "guarded" }, canWrite)).toBe(true);
      expect(process.writes).toEqual(["first", "last", "guarded"]);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(["complete", "abort", "timeout", "close"] as const)(
    "releases pending terminal input after paste %s",
    (interruption) =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createPasteManager();
        yield* manager.open(openInput());
        const target = { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID };
        const process = ptyAdapter.processes[0]!;
        process.onKill = () => process.emitExit({ exitCode: 0, signal: 0 });
        const endPrefix = TERMINAL_BRACKETED_PASTE_END.slice(0, -1);
        const endSuffix = TERMINAL_BRACKETED_PASTE_END.slice(-1);
        const begin = TERMINAL_BRACKETED_PASTE_START + "partial";
        const writePaste = (data: string, bracketedPaste: TerminalWriteInput["bracketedPaste"]) =>
          manager.write({ ...target, data, ...(bracketedPaste && { bracketedPaste }) }, "paste");
        yield* writePaste(begin, "start");
        const pending = yield* manager
          .write({ ...target, data: "next" }, "typing")
          .pipe(Effect.forkScoped({ startImmediately: true }));
        expect(process.writes).toEqual([begin]);

        if (interruption === "complete") {
          const badEnd = yield* writePaste("incomplete end", "end").pipe(Effect.flip);
          expect(badEnd._tag).toBe("TerminalWriteError");
          expect(process.writes).toEqual([begin]);
          yield* writePaste(endPrefix, "continue");
          yield* writePaste(endSuffix, "end");
        } else if (interruption === "abort") {
          yield* writePaste(TERMINAL_BRACKETED_PASTE_END, "abort");
        } else if (interruption === "timeout") {
          yield* TestClock.adjust("15 seconds");
        } else {
          yield* manager.close(target);
          yield* manager.open(openInput());
          const reopened = ptyAdapter.processes[1]!;
          reopened.onKill = () => reopened.emitExit({ exitCode: 0, signal: 0 });
          expect(reopened.writes).toEqual([]);
        }
        if (interruption === "close") {
          const error = yield* Fiber.join(pending).pipe(Effect.flip);
          expect(error._tag).toBe("TerminalNotRunningError");
          expect(process.writes).toEqual([begin]);
          expect(ptyAdapter.processes[1]!.writes).toEqual([]);
        } else {
          yield* Fiber.join(pending);
          expect(process.writes).toEqual(
            interruption === "complete"
              ? [begin, endPrefix, endSuffix, "next"]
              : [begin, TERMINAL_BRACKETED_PASTE_END, "next"],
          );
        }
        const lateEnd = yield* writePaste(TERMINAL_BRACKETED_PASTE_END, "end").pipe(Effect.exit);
        expect(Exit.isFailure(lateEnd)).toBe(true);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(["end", "abort", "timeout"] as const)(
    "releases input after a plain split write ends by %s without adding a bracket",
    (finish) =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createPasteManager();
        yield* manager.open(openInput());
        const target = { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID };
        const process = ptyAdapter.processes[0]!;
        process.onKill = () => process.emitExit({ exitCode: 0, signal: 0 });
        yield* manager.write({ ...target, data: "first", plainWrite: "start" }, "paste");
        const pending = yield* manager
          .write({ ...target, data: "typing" }, "other")
          .pipe(Effect.forkScoped({ startImmediately: true }));
        expect(process.writes).toEqual(["first"]);
        if (finish === "timeout") {
          yield* TestClock.adjust("15 seconds");
        } else {
          yield* manager.write(
            { ...target, data: finish === "end" ? "last" : "", plainWrite: finish },
            "paste",
          );
        }
        yield* Fiber.join(pending);
        expect(process.writes).toEqual(
          finish === "end" ? ["first", "last", "typing"] : ["first", "typing"],
        );
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(["raw", "close", "deadline"] as const)(
    "holds a new shell's overlong command until its terminal leaves canonical mode (%s)",
    (outcome) =>
      Effect.gen(function* () {
        const probes = yield* Queue.unbounded<Deferred.Deferred<boolean>>();
        const { manager, ptyAdapter } = yield* createManager(5, {
          shellResolver: () => "/bin/zsh",
          processTable: Effect.succeed([{ pid: 9000, ppid: 1, name: "zsh" }]),
          canonicalInput: () =>
            Effect.gen(function* () {
              const probe = yield* Deferred.make<boolean>();
              yield* Queue.offer(probes, probe);
              return yield* Deferred.await(probe);
            }),
        });
        yield* manager.open(openInput());
        const target = { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID };
        const process = ptyAdapter.processes[0]!;
        process.onKill = () => process.emitExit({ exitCode: 0, signal: 0 });
        const answerProbe = (canonical: boolean) =>
          Queue.take(probes).pipe(Effect.flatMap((probe) => Deferred.succeed(probe, canonical)));
        const first = `echo ${"x".repeat(5_000)}\r`;
        const second = `echo ${"y".repeat(5_000)}\r`;

        const pending = yield* Effect.all(
          [manager.write({ ...target, data: first }), manager.write({ ...target, data: second })],
          { concurrency: "unbounded" },
        ).pipe(Effect.forkScoped({ startImmediately: true }));
        yield* answerProbe(true);
        process.emitData("Starting shell\n");
        yield* TestClock.adjust("250 millis");
        yield* answerProbe(true);
        yield* TestClock.adjust("10 seconds");
        yield* answerProbe(true);
        const answerStartup = yield* manager
          .write({ ...target, data: "y\r" })
          .pipe(Effect.forkScoped({ startImmediately: true }));
        // This first write still confirms the shell identity before sending the answer.
        yield* TestClock.adjust("100 millis");
        yield* Fiber.join(answerStartup);
        expect(process.writes).toEqual(["y\r"]);

        if (outcome === "close") {
          yield* manager.close(target);
          const error = yield* Fiber.join(pending).pipe(Effect.flip);
          expect(error._tag).toBe("TerminalNotRunningError");
          expect(process.writes).toEqual(["y\r"]);
          return;
        }
        if (outcome === "deadline") {
          // A shell with no line editor never reads raw: the write fails rather than being cut.
          yield* TestClock.adjust("60 seconds");
          const error = yield* Fiber.join(pending).pipe(Effect.flip);
          expect(error._tag).toBe("TerminalWriteError");
          expect(process.writes).toEqual(["y\r"]);
          // The probe cut off at the deadline was the last one.
          yield* Queue.take(probes);
          yield* TestClock.adjust("10 seconds");
          expect(yield* Queue.size(probes)).toBe(0);
          return;
        }
        process.emitData("$ ");
        yield* TestClock.adjust("250 millis");
        yield* answerProbe(false);
        yield* Fiber.join(pending);
        expect(process.writes).toEqual(["y\r", first, second]);
        // Past startup, a program reading canonical input gets what it is sent.
        yield* manager.write({ ...target, data: first });
        expect(process.writes).toEqual(["y\r", first, second, first]);
        expect(yield* Queue.size(probes)).toBe(0);
      }).pipe(Effect.provide([TestClock.layer(), layerWithHostPlatform("linux")])),
  );

  it.effect("does not reserve the terminal when writing a paste start fails", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createPasteManager();
      yield* manager.open(openInput());
      const target = { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID };
      const process = ptyAdapter.processes[0]!;
      process.onKill = () => process.emitExit({ exitCode: 0, signal: 0 });
      process.writeFailure = new Error("write failed");
      const error = yield* manager
        .write(
          {
            ...target,
            data: TERMINAL_BRACKETED_PASTE_START + "paste",
            bracketedPaste: "start",
          },
          "paste",
        )
        .pipe(Effect.flip);
      expect(error._tag).toBe("TerminalWriteError");

      process.writeFailure = undefined;
      yield* manager.write(
        {
          ...target,
          data: TERMINAL_BRACKETED_PASTE_END,
          bracketedPaste: "abort",
        },
        "paste",
      );
      yield* manager.write({ ...target, data: "next" }, "typing");
      expect(process.writes).toEqual(["next"]);
    }),
  );

  it.effect("rejects conditional paste chunks when the process has gone", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const input = openInput();
      const original = yield* manager.open(input);
      if (original.pid === null) throw new Error("Expected a running terminal");
      expect(original.supportsConditionalWrites).toBe(true);
      const pasteChunk = {
        threadId: input.threadId,
        terminalId: original.terminalId,
        data: "\x1b[200~paste",
        expectedPid: original.pid,
      };
      yield* manager.write(pasteChunk);
      yield* manager.close({ threadId: input.threadId, terminalId: original.terminalId });
      expect(yield* manager.write(pasteChunk).pipe(Effect.flip)).toMatchObject({
        _tag: "TerminalProcessChangedError",
      });
      yield* manager.open(input);
      expect(yield* manager.write(pasteChunk).pipe(Effect.flip)).toMatchObject({
        _tag: "TerminalProcessChangedError",
      });
      yield* manager.write({
        threadId: input.threadId,
        terminalId: original.terminalId,
        data: "after",
      });
      expect(ptyAdapter.processes.map(({ writes }) => writes)).toEqual([
        [pasteChunk.data],
        ["after"],
      ]);
    }),
  );
});
