import { assert } from "@effect/vitest";
import {
  DEFAULT_TERMINAL_ID,
  TerminalAttachStreamEvent,
  type TerminalSummary,
} from "@t3tools/contracts/terminal";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";
import * as Queue from "effect/Queue";
import { expect } from "vite-plus/test";
import {
  encodeUnknownJson,
  openInput,
  multiTerminalHistoryLogPath,
  createManager,
  terminalManagerTests,
} from "./Manager.testkit.ts";

terminalManagerTests("TerminalManager retained Action profiles", (it) => {
  it.effect(
    "retains Action profile intent in metadata and attached snapshots, clearing it on ordinary reuse",
    () =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager();
        const action = yield* manager.open(openInput({ terminalLinkProfileName: "Work account" }));
        assert.equal(action.terminalLinkProfileName, "Work account");
        const metadata = yield* Ref.make<ReadonlyArray<TerminalSummary>>([]);
        const stopMetadata = yield* manager.subscribeMetadata((event) =>
          event.type === "snapshot" ? Ref.set(metadata, event.terminals) : Effect.void,
        );
        yield* Effect.addFinalizer(() => Effect.sync(stopMetadata));
        assert.equal((yield* Ref.get(metadata))[0]?.terminalLinkProfileName, "Work account");
        const snapshots = yield* Ref.make<ReadonlyArray<TerminalAttachStreamEvent>>([]);
        const stopAttach = yield* manager.attachStream(
          { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID },
          (event) => Ref.update(snapshots, (events) => [...events, event]),
          undefined,
          undefined,
          false,
        );
        yield* Effect.addFinalizer(() => Effect.sync(stopAttach));
        const attached = (yield* Ref.get(snapshots)).find((event) => event.type === "snapshot");
        assert.equal(
          attached?.type === "snapshot" ? attached.snapshot.terminalLinkProfileName : undefined,
          "Work account",
        );
        expect(ptyAdapter.spawnInputs).toHaveLength(1);
        const exited = yield* Deferred.make<void>();
        const stopExit = yield* manager.subscribe((event) =>
          event.type === "exited"
            ? Deferred.succeed(exited, undefined).pipe(Effect.asVoid)
            : Effect.void,
        );
        yield* Effect.addFinalizer(() => Effect.sync(stopExit));
        yield* Effect.sync(() => ptyAdapter.processes[0]!.emitExit({ exitCode: 0, signal: null }));
        yield* Deferred.await(exited);
        const stopCompleted = yield* manager.observeStream(
          { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID },
          (event) => Ref.update(snapshots, (events) => [...events, event]),
        );
        yield* Effect.addFinalizer(() => Effect.sync(stopCompleted));
        const completed = (yield* Ref.get(snapshots)).findLast(
          (event) => event.type === "snapshot",
        );
        assert.equal(
          completed?.type === "snapshot" ? completed.snapshot.status : undefined,
          "exited",
        );
        assert.equal(
          completed?.type === "snapshot" ? completed.snapshot.terminalLinkProfileName : undefined,
          "Work account",
        );
        const ordinary = yield* manager.open(openInput({ terminalLinkProfileName: null }));
        assert.notProperty(ordinary, "terminalLinkProfileName");
        const ordinaryAttached = (yield* Ref.get(snapshots)).findLast(
          (event) => event.type === "snapshot",
        );
        assert.isDefined(ordinaryAttached);
        if (ordinaryAttached?.type === "snapshot")
          assert.notProperty(ordinaryAttached.snapshot, "terminalLinkProfileName");
        expect(ptyAdapter.spawnInputs).toHaveLength(2);
        const named = yield* manager.open(openInput({ terminalLinkProfileName: "Work account" }));
        assert.equal(named.terminalLinkProfileName, "Work account");
        const reopened = yield* manager.open(
          openInput({ cols: 80, rows: 24, terminalLinkProfileName: null }),
        );
        assert.notProperty(reopened, "terminalLinkProfileName");
      }),
  );

  it.effect.each(["close", "eviction", "fresh-manager", "retained-id", "retained-prefix"] as const)(
    "restores named Action links with retained output after %s without launch intent",
    (mode) =>
      Effect.gen(function* () {
        const fixture = yield* createManager(5, { maxRetainedInactiveSessions: 1 });
        let manager = fixture.manager;
        const terminalId = "term-action-a";
        const target = { threadId: "thread-1", terminalId };
        yield* manager.open(openInput({ terminalId, terminalLinkProfileName: "Work account" }));
        const output = yield* Deferred.make<void>();
        const exited = yield* Deferred.make<void>();
        const stop = yield* manager.subscribe((event) => {
          if (event.terminalId !== terminalId) return Effect.void;
          return event.type === "output"
            ? Deferred.succeed(output, undefined).pipe(Effect.asVoid)
            : event.type === "exited"
              ? Deferred.succeed(exited, undefined).pipe(Effect.asVoid)
              : Effect.void;
        });
        yield* Effect.addFinalizer(() => Effect.sync(stop));
        yield* Effect.sync(() =>
          fixture.ptyAdapter.processes[0]!.emitData("https://example.com/docs\n"),
        );
        yield* Deferred.await(output);
        assert.equal(yield* manager.history(target), "https://example.com/docs\n");
        if (mode === "eviction") {
          yield* Effect.sync(() =>
            fixture.ptyAdapter.processes[0]!.emitExit({ exitCode: 0, signal: null }),
          );
          yield* Deferred.await(exited);
          yield* manager.open(openInput({ terminalId: "term-action-z" }));
          const evicted = yield* Deferred.make<void>();
          const stopMetadata = yield* manager.subscribeMetadata((event) =>
            event.type === "remove" &&
            event.threadId === target.threadId &&
            event.terminalId === terminalId
              ? Deferred.succeed(evicted, undefined).pipe(Effect.asVoid)
              : Effect.void,
          );
          yield* Effect.addFinalizer(() => Effect.sync(stopMetadata));
          yield* Effect.sync(() =>
            fixture.ptyAdapter.processes[1]!.emitExit({ exitCode: 0, signal: null }),
          );
          yield* Deferred.await(evicted);
          expect(
            (yield* manager.refreshMetadata).some((entry) => entry.terminalId === terminalId),
          ).toBe(false);
        } else {
          yield* manager.close(target);
          // Close removes the session before its process exits. Restoration starts afterward.
          yield* manager.waitForThreadShutdown(target.threadId);
          if (mode === "retained-id" || mode === "retained-prefix") {
            yield* manager.closeThreadExcept(
              "thread-1",
              mode === "retained-id" ? [terminalId] : [],
              mode === "retained-prefix" ? ["term-action-"] : [],
            );
          }
          if (mode === "fresh-manager")
            manager = (yield* createManager(5, { logsDir: fixture.logsDir })).manager;
        }
        const attached = yield* Ref.make<ReadonlyArray<TerminalAttachStreamEvent>>([]);
        const stopAttach = yield* manager.attachStream(
          { ...target, cwd: openInput().cwd },
          (event) => Ref.update(attached, (events) => [...events, event]),
        );
        yield* Effect.addFinalizer(() => Effect.sync(stopAttach));
        const restored = (yield* Ref.get(attached)).find((event) => event.type === "snapshot");
        assert.equal(
          restored?.type === "snapshot" ? restored.snapshot.history : undefined,
          "https://example.com/docs\n",
        );
        assert.equal(
          restored?.type === "snapshot" ? restored.snapshot.terminalLinkProfileName : undefined,
          "Work account",
        );
        assert.equal(
          (yield* manager.refreshMetadata).find((entry) => entry.terminalId === terminalId)
            ?.terminalLinkProfileName,
          "Work account",
        );
        yield* manager.close({ ...target, deleteHistory: true });
        const ordinary = yield* manager.open(openInput({ terminalId }));
        assert.equal(ordinary.history, "");
        assert.notProperty(ordinary, "terminalLinkProfileName");
      }),
  );

  it.effect("an explicit ordinary launch clears retained Action output and profile together", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const terminalId = "term-action-a";
      const target = { threadId: "thread-1", terminalId };
      yield* manager.open(openInput({ terminalId, terminalLinkProfileName: "Work account" }));
      const output = yield* Deferred.make<void>();
      const stop = yield* manager.subscribe((event) =>
        event.type === "output"
          ? Deferred.succeed(output, undefined).pipe(Effect.asVoid)
          : Effect.void,
      );
      yield* Effect.addFinalizer(() => Effect.sync(stop));
      yield* Effect.sync(() => ptyAdapter.processes[0]!.emitData("https://example.com/docs\n"));
      yield* Deferred.await(output);
      yield* manager.close(target);
      const ordinary = yield* manager.open(
        openInput({ terminalId, terminalLinkProfileName: null }),
      );
      assert.equal(ordinary.history, "");
      assert.notProperty(ordinary, "terminalLinkProfileName");
      yield* manager.close(target);
      const reopened = yield* manager.open(openInput({ terminalId }));
      assert.equal(reopened.history, "");
      assert.notProperty(reopened, "terminalLinkProfileName");
    }),
  );

  it.effect.each([null, "Work account"])(
    "keeps retained output when explicit %s matches readable intent",
    (profileName) =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager();
        const terminalId = "term-action-a";
        const input = openInput({ terminalId, terminalLinkProfileName: profileName });
        const target = { threadId: input.threadId, terminalId };
        yield* manager.open(input);
        const output = yield* Deferred.make<void>();
        const stop = yield* manager.subscribe((event) =>
          event.type === "output"
            ? Deferred.succeed(output, undefined).pipe(Effect.asVoid)
            : Effect.void,
        );
        yield* Effect.addFinalizer(() => Effect.sync(stop));
        yield* Effect.sync(() => ptyAdapter.processes[0]!.emitData("retained output\n"));
        yield* Deferred.await(output);
        yield* manager.close(target);
        const reopened = yield* manager.open(input);
        assert.equal(reopened.history, "retained output\n");
        assert.equal(reopened.terminalLinkProfileName, profileName ?? undefined);
        assert.equal(yield* manager.history(target), "retained output\n");
      }),
  );

  it.effect.each(["invalid metadata", '{"terminalLinkProfileName":'])(
    "rejects unreadable retained Action intent %s before starting another process",
    (raw) =>
      Effect.gen(function* () {
        const { manager, ptyAdapter, logsDir } = yield* createManager();
        const terminalId = "term-action-a";
        yield* manager.open(openInput({ terminalId, terminalLinkProfileName: "Work account" }));
        yield* manager.close({ threadId: "thread-1", terminalId });
        const fs = yield* FileSystem.FileSystem;
        const logPath = yield* multiTerminalHistoryLogPath(logsDir, "thread-1", terminalId);
        yield* fs.writeFileString(logPath, "retained output\n");
        yield* fs.writeFileString(`${logPath}.profile.json`, raw);
        const reopened = yield* manager.open(openInput({ terminalId })).pipe(Effect.result);
        assert.equal(reopened._tag, "Failure");
        if (reopened._tag === "Failure")
          assert.equal(reopened.failure._tag, "TerminalHistoryError");
        expect(ptyAdapter.spawnInputs).toHaveLength(1);
        assert.equal(yield* fs.readFileString(logPath), "retained output\n");
        assert.equal(yield* fs.readFileString(`${logPath}.profile.json`), raw);
      }),
  );

  it.effect.each([
    { profileName: null, raw: "invalid metadata" },
    { profileName: "Other account", raw: "invalid metadata" },
    { profileName: null, raw: '{"terminalLinkProfileName":' },
    { profileName: "Other account", raw: '{"terminalLinkProfileName":' },
  ])(
    "replaces corrupt retained Action intent with explicit $profileName ($raw)",
    ({ profileName, raw }) =>
      Effect.gen(function* () {
        const { manager, ptyAdapter, logsDir } = yield* createManager();
        const terminalId = "term-action-a";
        const target = { threadId: "thread-1", terminalId };
        const unrelated = { threadId: "thread-1", terminalId: "term-action-b" };
        yield* manager.open(openInput({ terminalId, terminalLinkProfileName: "Work account" }));
        yield* manager.open(
          openInput({ terminalId: unrelated.terminalId, terminalLinkProfileName: "Work account" }),
        );
        const output = yield* Queue.unbounded<string>();
        const stop = yield* manager.subscribe((event) =>
          event.type === "output"
            ? Queue.offer(output, event.terminalId).pipe(Effect.asVoid)
            : Effect.void,
        );
        yield* Effect.addFinalizer(() => Effect.sync(stop));
        yield* Effect.sync(() => ptyAdapter.processes[0]!.emitData("stale Action output\n"));
        assert.equal(yield* Queue.take(output), terminalId);
        yield* Effect.sync(() => ptyAdapter.processes[1]!.emitData("unrelated output\n"));
        assert.equal(yield* Queue.take(output), unrelated.terminalId);
        assert.equal(yield* manager.history(unrelated), "unrelated output\n");
        yield* manager.close(target);
        const fs = yield* FileSystem.FileSystem;
        const logPath = yield* multiTerminalHistoryLogPath(logsDir, target.threadId, terminalId);
        assert.equal(yield* fs.readFileString(logPath), "stale Action output\n");
        yield* fs.writeFileString(`${logPath}.profile.json`, raw);

        const replaced = yield* manager.open(
          openInput({ terminalId, terminalLinkProfileName: profileName }),
        );
        assert.equal(replaced.history, "");
        assert.equal(replaced.terminalLinkProfileName, profileName ?? undefined);
        assert.equal(yield* fs.readFileString(logPath), "");
        if (profileName === null) {
          assert.equal(yield* fs.exists(`${logPath}.profile.json`), false);
        } else {
          assert.equal(
            yield* fs.readFileString(`${logPath}.profile.json`),
            encodeUnknownJson({ terminalLinkProfileName: profileName }),
          );
        }
        expect(ptyAdapter.spawnInputs).toHaveLength(3);
        const unrelatedSnapshot = yield* manager.open(
          openInput({ terminalId: unrelated.terminalId }),
        );
        assert.equal(unrelatedSnapshot.history, "unrelated output\n");
        assert.equal(unrelatedSnapshot.terminalLinkProfileName, "Work account");
        assert.equal(yield* manager.history(unrelated), "unrelated output\n");
        assert.equal(ptyAdapter.processes[1]!.killed, false);
        expect(ptyAdapter.spawnInputs).toHaveLength(3);
        yield* manager.close(target);
        const reopened = yield* manager.open(openInput({ terminalId }));
        assert.equal(reopened.history, "");
        assert.equal(reopened.terminalLinkProfileName, profileName ?? undefined);
      }),
  );
});

terminalManagerTests("TerminalManager failed and independent Action launches", (it) => {
  it.effect.each([{ profileName: null }, { profileName: "Other account" }])(
    "blocks explicit Action intent $profileName when retained transcript clearing fails",
    ({ profileName }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const deniedLogs = new Set<string>();
        const failingFs = FileSystem.FileSystem.of({
          ...fs,
          writeFileString: (file, content, options) =>
            deniedLogs.has(file)
              ? Effect.fail(
                  PlatformError.systemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "writeFileString",
                  }),
                )
              : fs.writeFileString(file, content, options),
        });
        const { manager, ptyAdapter, logsDir } = yield* createManager().pipe(
          Effect.provideService(FileSystem.FileSystem, failingFs),
        );
        const terminalId = "term-action-a";
        const target = { threadId: "thread-1", terminalId };
        const unrelated = { threadId: "thread-1", terminalId: "term-action-b" };
        yield* manager.open(
          openInput({ terminalId: unrelated.terminalId, terminalLinkProfileName: "Work account" }),
        );
        const output = yield* Queue.unbounded<string>();
        const stop = yield* manager.subscribe((event) =>
          event.type === "output"
            ? Queue.offer(output, event.terminalId).pipe(Effect.asVoid)
            : Effect.void,
        );
        yield* Effect.addFinalizer(() => Effect.sync(stop));
        yield* Effect.sync(() => ptyAdapter.processes[0]!.emitData("unrelated output\n"));
        assert.equal(yield* Queue.take(output), unrelated.terminalId);
        assert.equal(yield* manager.history(unrelated), "unrelated output\n");
        const logPath = yield* multiTerminalHistoryLogPath(logsDir, target.threadId, terminalId);
        yield* fs.writeFileString(logPath, "stale Action output\n");
        yield* fs.writeFileString(`${logPath}.profile.json`, "invalid metadata");
        deniedLogs.add(logPath);

        const result = yield* manager
          .open(openInput({ terminalId, terminalLinkProfileName: profileName }))
          .pipe(Effect.result);
        assert.equal(result._tag, "Failure");
        if (result._tag === "Failure") {
          assert.equal(result.failure._tag, "TerminalHistoryError");
          if (result.failure._tag === "TerminalHistoryError")
            assert.equal(result.failure.operation, "write");
        }
        expect(ptyAdapter.spawnInputs).toHaveLength(1);
        assert.equal(yield* fs.readFileString(logPath), "stale Action output\n");
        assert.equal(yield* fs.readFileString(`${logPath}.profile.json`), "invalid metadata");
        const omitted = yield* manager.open(openInput({ terminalId })).pipe(Effect.result);
        assert.equal(omitted._tag, "Failure");
        if (omitted._tag === "Failure" && omitted.failure._tag === "TerminalHistoryError")
          assert.equal(omitted.failure.operation, "read");
        expect((yield* manager.refreshMetadata).map((entry) => entry.terminalId)).toEqual([
          unrelated.terminalId,
        ]);
        const unrelatedSnapshot = yield* manager.open(
          openInput({ terminalId: unrelated.terminalId }),
        );
        assert.equal(unrelatedSnapshot.history, "unrelated output\n");
        assert.equal(unrelatedSnapshot.terminalLinkProfileName, "Work account");
        assert.equal(ptyAdapter.processes[0]!.killed, false);

        // Ordinary output remains best effort even when its transcript cannot be written.
        const unrelatedLog = yield* multiTerminalHistoryLogPath(
          logsDir,
          unrelated.threadId,
          unrelated.terminalId,
        );
        deniedLogs.add(unrelatedLog);
        yield* Effect.sync(() => ptyAdapter.processes[0]!.emitData("more output\n"));
        assert.equal(yield* Queue.take(output), unrelated.terminalId);
        assert.equal(yield* manager.history(unrelated), "unrelated output\n");
        const live = yield* manager.open(openInput({ terminalId: unrelated.terminalId }));
        assert.equal(live.history, "unrelated output\nmore output\n");
        assert.equal(live.status, "running");
        assert.equal(ptyAdapter.processes[0]!.killed, false);
        expect(ptyAdapter.spawnInputs).toHaveLength(1);

        deniedLogs.clear();
        const replaced = yield* manager.open(
          openInput({ terminalId, terminalLinkProfileName: profileName }),
        );
        assert.equal(replaced.history, "");
        assert.equal(replaced.terminalLinkProfileName, profileName ?? undefined);
        yield* manager.close(target);
        const reopened = yield* manager.open(openInput({ terminalId }));
        assert.equal(reopened.terminalLinkProfileName, profileName ?? undefined);
        assert.equal(reopened.history, "");
      }),
  );

  it.effect("does not retain a failed Action launch or disturb other terminal opens", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const deniedProfiles = new Set<string>();
      const failingFs = FileSystem.FileSystem.of({
        ...fs,
        writeFileString: (file, content, options) =>
          deniedProfiles.has(file)
            ? Effect.fail(
                PlatformError.systemError({
                  _tag: "PermissionDenied",
                  module: "FileSystem",
                  method: "writeFileString",
                }),
              )
            : fs.writeFileString(file, content, options),
      });
      const { manager, ptyAdapter, logsDir } = yield* createManager().pipe(
        Effect.provideService(FileSystem.FileSystem, failingFs),
      );
      const unrelated = yield* manager.open(
        openInput({ terminalId: "term-action-b", terminalLinkProfileName: "Other account" }),
      );
      const input = openInput({
        terminalId: "term-action-a",
        terminalLinkProfileName: "Work account",
      });
      const logPath = yield* multiTerminalHistoryLogPath(logsDir, input.threadId, input.terminalId);
      deniedProfiles.add(`${logPath}.profile.json`);
      const [result, pending] = yield* Effect.all(
        [
          manager.open(input).pipe(Effect.result),
          manager.open(openInput({ terminalId: "term-pending" })),
        ],
        { concurrency: "unbounded" },
      );
      assert.equal(result._tag, "Failure");
      if (result._tag === "Failure") {
        assert.equal(result.failure._tag, "TerminalHistoryError");
        if (result.failure._tag === "TerminalHistoryError")
          assert.equal(result.failure.operation, "write");
      }
      assert.equal(pending.status, "running");
      expect(ptyAdapter.spawnInputs).toHaveLength(2);
      expect((yield* manager.refreshMetadata).map((entry) => entry.terminalId).sort()).toEqual([
        unrelated.terminalId,
        pending.terminalId,
      ]);
      const retained = yield* manager.open(openInput({ terminalId: unrelated.terminalId }));
      assert.equal(retained.status, "running");
      assert.equal(retained.pid, unrelated.pid);
      assert.equal(retained.terminalLinkProfileName, "Other account");
      assert.equal(ptyAdapter.processes[0]!.killed, false);

      deniedProfiles.clear();
      const retried = yield* manager.open(input);
      assert.equal(retried.status, "running");
      assert.equal(retried.terminalLinkProfileName, "Work account");
      assert.equal(
        yield* fs.readFileString(`${logPath}.profile.json`),
        encodeUnknownJson({ terminalLinkProfileName: "Work account" }),
      );
      const reused = yield* manager.open(input);
      assert.equal(reused.pid, retried.pid);
      expect(ptyAdapter.spawnInputs).toHaveLength(3);
    }),
  );

  it.effect("keeps independent Action commands, profiles, and output in separate terminals", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const inputs = [
        openInput({ terminalId: "term-client-a", terminalLinkProfileName: "Work account" }),
        openInput({ terminalId: "term-client-b", terminalLinkProfileName: "Other account" }),
      ];
      const opened = yield* Effect.forEach(inputs, (input) => manager.open(input), {
        concurrency: "unbounded",
      });
      expect(new Set(opened.map((entry) => entry.terminalId)).size).toBe(2);
      expect(opened.map((entry) => entry.terminalLinkProfileName)).toEqual([
        "Work account",
        "Other account",
      ]);
      yield* Effect.forEach(
        inputs,
        (input, index) =>
          manager.write({
            threadId: input.threadId,
            terminalId: input.terminalId,
            data: `echo client-${index}\r`,
          }),
        { concurrency: "unbounded" },
      );
      expect(ptyAdapter.processes[0]?.writes).toContain("echo client-0\r");
      expect(ptyAdapter.processes[1]?.writes).toContain("echo client-1\r");
      const output = yield* Queue.unbounded<string>();
      const stop = yield* manager.subscribe((event) =>
        event.type === "output"
          ? Queue.offer(output, event.terminalId).pipe(Effect.asVoid)
          : Effect.void,
      );
      yield* Effect.addFinalizer(() => Effect.sync(stop));
      for (let index = 0; index < inputs.length; index++) {
        yield* Effect.sync(() => ptyAdapter.processes[index]!.emitData(`client-${index} output\n`));
        assert.equal(yield* Queue.take(output), inputs[index]!.terminalId);
      }
      expect(yield* manager.history(inputs[0]!)).toBe("client-0 output\n");
      expect(yield* manager.history(inputs[1]!)).toBe("client-1 output\n");
      expect(ptyAdapter.processes.map((process) => process.killed)).toEqual([false, false]);
      expect(ptyAdapter.spawnInputs).toHaveLength(2);
    }),
  );
});
