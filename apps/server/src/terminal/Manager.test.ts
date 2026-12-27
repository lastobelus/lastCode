import { assert } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  DEFAULT_TERMINAL_ID,
  TerminalAttachStreamEvent,
  type TerminalMetadataStreamEvent,
} from "@t3tools/contracts/terminal";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import { expect } from "vite-plus/test";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { layerRealGit } from "../../testkit/ProviderTurnStartFixtures.ts";
import {
  GatedPtyAdapter,
  openInput,
  historyLogPath,
  createManager,
  expectedKillSignals,
  layerWithHostPlatform,
  pathExists,
  terminalManagerTests,
} from "./Manager.testkit.ts";

terminalManagerTests("TerminalManager startup and reuse", (it) => {
  it.effect("does not start a trace span for each output chunk", () =>
    Effect.gen(function* () {
      let spans = 0;
      const tracer = Tracer.make({
        span(options) {
          spans++;
          return new Tracer.NativeSpan(options);
        },
      });
      const { manager, ptyAdapter } = yield* createManager(5, { processKillGraceMs: 0 }).pipe(
        Effect.provideService(Tracer.Tracer, tracer),
      );
      const outputs = yield* Queue.unbounded<void>();
      const unsubscribe = yield* manager.subscribe((event) =>
        event.type === "output" ? Queue.offer(outputs, undefined).pipe(Effect.asVoid) : Effect.void,
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0]!;

      const chunks = 50;
      const before = spans;
      for (let index = 0; index < chunks; index++) {
        process.emitData(`line ${index}\n`);
        yield* Queue.take(outputs);
      }

      expect(spans - before).toBeLessThan(chunks);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("opens while a Git action runs in the same checkout", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { manager, baseDir } = yield* createManager();
      const repoDir = path.join(baseDir, "repo");
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();

      yield* Effect.gen(function* () {
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const workflow = yield* GitWorkflowService.GitWorkflowService;
        const git = (args: ReadonlyArray<string>) =>
          driver.execute({ operation: "test.terminalGitAction", cwd: repoDir, args });
        yield* fs.makeDirectory(repoDir, { recursive: true });
        yield* git(["init", "-b", "main"]);
        yield* git(["config", "user.name", "Test"]);
        yield* git(["config", "user.email", "test@example.com"]);
        yield* fs.writeFileString(path.join(repoDir, "README.md"), "base\n");
        yield* git(["add", "."]);
        yield* git(["commit", "-m", "base"]);
        yield* fs.writeFileString(path.join(repoDir, "change.txt"), "pending\n");

        const cwd = yield* fs.realPath(repoDir);
        const action = yield* workflow
          .runStackedAction(
            { actionId: "action-1", cwd, action: "commit", commitMessage: "test commit" },
            {
              progressReporter: {
                publish: (event) =>
                  event.kind === "action_started"
                    ? Deferred.succeed(started, undefined).pipe(
                        Effect.andThen(Deferred.await(release)),
                      )
                    : Effect.void,
              },
            },
          )
          .pipe(Effect.forkChild);
        yield* Deferred.await(started);

        const opened = yield* manager
          .open(openInput({ cwd }))
          .pipe(Effect.timeoutOption("5 seconds"));
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(action);

        assert.isTrue(Option.isSome(opened), "terminal.open waited for the Git action");
      }).pipe(Effect.provide(layerRealGit));
    }),
  );

  it.effect("spawns lazily and reuses running terminal per thread", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const [first, second] = yield* Effect.all(
        [manager.open(openInput()), manager.open(openInput())],
        { concurrency: "unbounded" },
      );
      const third = yield* manager.open(openInput());

      assert.equal(first.threadId, "thread-1");
      assert.equal(first.terminalId, DEFAULT_TERMINAL_ID);
      assert.equal(second.threadId, "thread-1");
      assert.equal(third.threadId, "thread-1");
      expect(ptyAdapter.spawnInputs).toHaveLength(1);
    }),
  );

  it.effect("supports multiple terminals per thread independently", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      yield* manager.open(openInput({ terminalId: "default" }));
      yield* manager.open(openInput({ terminalId: "term-2" }));

      const first = ptyAdapter.processes[0];
      const second = ptyAdapter.processes[1];
      expect(first).toBeDefined();
      expect(second).toBeDefined();
      if (!first || !second) return;

      yield* manager.write({ threadId: "thread-1", terminalId: "default", data: "pwd\n" });
      yield* manager.write({ threadId: "thread-1", terminalId: "term-2", data: "ls\n" });
      yield* manager.write({
        threadId: "thread-1",
        terminalId: "term-2",
        data: "\x1b[M \x80(",
        binary: true,
      });

      expect(first.writes).toEqual(["pwd\n"]);
      expect(second.writes).toEqual(["ls\n", Buffer.from([0x1b, 0x5b, 0x4d, 0x20, 0x80, 0x28])]);
      expect(ptyAdapter.spawnInputs).toHaveLength(2);
    }),
  );

  it.effect("keeps a startup failure in the snapshot every later attachment receives", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      ptyAdapter.spawnFailures.push(new Error("forkpty(3) failed."));
      const startupFailure = {
        type: "snapshot",
        snapshot: {
          status: "error",
          error: expect.stringContaining("Failed to spawn PTY process"),
        },
      };
      const record = (events: TerminalAttachStreamEvent[]) => (event: TerminalAttachStreamEvent) =>
        Effect.sync(() => events.push(event));

      const creating: TerminalAttachStreamEvent[] = [];
      (yield* manager.attachStream(openInput(), record(creating)))();
      const resumed: TerminalAttachStreamEvent[] = [];
      (yield* manager.attachStream({ ...openInput(), resume: true }, record(resumed)))();
      const observed: TerminalAttachStreamEvent[] = [];
      (yield* manager.observeStream(
        { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID },
        record(observed),
      ))();
      expect([creating, resumed, observed]).toMatchObject([
        [startupFailure],
        [startupFailure],
        [startupFailure],
      ]);

      const restarted = yield* manager.open(openInput());
      expect(restarted.status).toBe("running");
      expect(restarted).not.toHaveProperty("error");
    }),
  );

  it.effect("finishes shell startup when its creating attachment is cancelled", () =>
    Effect.gen(function* () {
      const ptyAdapter = new GatedPtyAdapter();
      const { manager } = yield* createManager(5, { ptyAdapter });
      const input = openInput();
      const gate = {
        spawning: yield* Deferred.make<void>(),
        release: yield* Deferred.make<void>(),
      };
      ptyAdapter.gate = gate;
      const consumer = yield* Stream.runDrain(
        manager.attachOutputStream(input, "startup-viewer"),
      ).pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(gate.spawning);
      const cancelled = yield* Fiber.interrupt(consumer).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Deferred.succeed(gate.release, undefined);
      yield* Fiber.join(cancelled);

      const snapshots: TerminalAttachStreamEvent[] = [];
      const stop = yield* manager.attachStream(input, (event) =>
        Effect.sync(() => {
          snapshots.push(event);
        }),
      );
      stop();
      expect(snapshots).toMatchObject([
        { type: "snapshot", snapshot: { status: "running", pid: ptyAdapter.processes[0]?.pid } },
      ]);
      expect(ptyAdapter.processes).toHaveLength(1);
    }),
  );

  it.effect.each([
    {
      name: "drops the npm prefix of the nvm Node that started T3",
      platform: "linux" as const,
      execPath: "/home/user/.nvm/versions/node/v22/bin/node",
      prefix: "/home/user/.nvm/versions/node/v22",
      kept: false,
    },
    {
      name: "drops the npm prefix of the Homebrew Node that started T3",
      platform: "darwin" as const,
      execPath: "/opt/homebrew/Cellar/node/26.15.1_2/bin/node",
      prefix: "/opt/homebrew",
      kept: false,
    },
    {
      name: "keeps an npm prefix the user set",
      platform: "linux" as const,
      execPath: "/home/user/.nvm/versions/node/v22/bin/node",
      prefix: "/home/user/custom-prefix",
      kept: true,
    },
  ])("$name", ({ platform, execPath, prefix, kept }) =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5, {
        env: { npm_node_execpath: execPath, npm_config_prefix: prefix },
      }).pipe(Effect.provide(layerWithHostPlatform(platform)));
      yield* manager.open(openInput());
      const env = ptyAdapter.spawnInputs[0]?.env;
      expect(env?.npm_config_prefix).toBe(kept ? prefix : undefined);
    }),
  );
});

terminalManagerTests("TerminalManager attachment during shutdown", (it) => {
  it.effect("refuses to create a missing terminal for read-only attach", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const result = yield* manager
        .attachStream(openInput(), () => Effect.void, undefined, undefined, false)
        .pipe(Effect.result);

      assert.equal(result._tag, "Failure");
      assert.equal(
        result._tag === "Failure" ? result.failure._tag : null,
        "TerminalSessionLookupError",
      );
      expect(ptyAdapter.spawnInputs).toHaveLength(0);
    }),
  );

  it.effect.each(["awaiting-exit", "metadata-removed"] as const)(
    "rejects attachment queued during shutdown when %s and permits a fresh attachment afterward",
    (phase) =>
      Effect.gen(function* () {
        const forceKillSent = yield* Deferred.make<void>();
        const removalStarted = yield* Deferred.make<void>();
        const closeStarted = yield* Deferred.make<void>();
        const releaseClose = yield* Deferred.make<void>();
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
        const unsubscribeMetadata = yield* manager.subscribeMetadata((event) =>
          event.type === "remove"
            ? Deferred.succeed(removalStarted, undefined).pipe(Effect.asVoid)
            : Effect.void,
        );
        yield* Effect.addFinalizer(() => Effect.sync(unsubscribeMetadata));
        const unsubscribeEvents = yield* manager.subscribe((event) =>
          phase === "metadata-removed" && event.type === "closed"
            ? Deferred.succeed(closeStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseClose)),
              )
            : Effect.void,
        );
        yield* Effect.addFinalizer(() => Effect.sync(unsubscribeEvents));
        const stopping = yield* manager.shutdownThread("thread-1").pipe(Effect.forkScoped);
        yield* Deferred.await(forceKillSent);
        if (phase === "metadata-removed") {
          // Close owns the thread lock while delivering this event, so a slow
          // event consumer pins Stop independently of the exit observers.
          yield* Deferred.await(closeStarted);
          process.emitExit({ exitCode: 0, signal: 9 });
          yield* Deferred.await(removalStarted);
          expect(yield* manager.metadata).toEqual([]);
        }
        const rejectedEvents: TerminalAttachStreamEvent[] = [];
        const attaching = yield* manager
          .attachStream(openInput(), (event) =>
            Effect.sync(() => {
              rejectedEvents.push(event);
            }),
          )
          .pipe(Effect.result, Effect.forkScoped({ startImmediately: true }));
        expect(attaching.pollUnsafe()).toBeUndefined();
        expect(stopping.pollUnsafe()).toBeUndefined();
        expect(ptyAdapter.spawnInputs).toHaveLength(1);

        if (phase === "awaiting-exit") process.emitExit({ exitCode: 0, signal: 9 });
        else yield* Deferred.succeed(releaseClose, undefined);
        yield* Fiber.join(stopping);
        const result = yield* Fiber.join(attaching);
        expect(result._tag === "Failure" ? result.failure._tag : null).toBe(
          "TerminalNotRunningError",
        );
        expect(ptyAdapter.spawnInputs).toHaveLength(1);
        expect(rejectedEvents).toEqual([]);
        expect(yield* manager.metadata).toEqual([]);

        const unsubscribe = yield* manager.attachStream(openInput(), () => Effect.void);
        yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
        expect(ptyAdapter.spawnInputs).toHaveLength(2);
        expect(rejectedEvents).toEqual([]);
        ptyAdapter.processes[1]!.exitOnKill = "SIGTERM";
        yield* manager.shutdownThread("thread-1");
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("does not auto-open an attachment queued behind a committed idle close", () =>
    Effect.gen(function* () {
      const removing = yield* Deferred.make<void>();
      const finishRemoval = yield* Deferred.make<void>();
      const { manager, ptyAdapter } = yield* createManager(5, {
        processKillGraceMs: 0,
        subprocessInspector: () =>
          Effect.succeed({ hasRunningSubprocess: false, childCommand: null, processIds: [] }),
        unregisterTerminal: () =>
          Deferred.succeed(removing, undefined).pipe(Effect.andThen(Deferred.await(finishRemoval))),
      });
      yield* manager.open(openInput());
      ptyAdapter.processes[0]!.exitOnKill = "SIGTERM";
      const closing = yield* manager.closeIdle({ threadId: "thread-1" }).pipe(Effect.forkScoped);
      // Inspection releases the thread lock. Hold actual closure before it
      // removes the observed session, so attachment queues behind that close.
      yield* Deferred.await(removing);
      const attaching = yield* manager
        .attachStream(openInput(), () => Effect.void)
        .pipe(Effect.result, Effect.forkScoped({ startImmediately: true }));
      const attachmentWhileClosing = attaching.pollUnsafe();
      const signalsWhileClosing = [...ptyAdapter.processes[0]!.killSignals];

      yield* Deferred.succeed(finishRemoval, undefined);
      yield* Fiber.join(closing);
      yield* manager.waitForThreadShutdown("thread-1");
      const result = yield* Fiber.join(attaching);
      expect(attachmentWhileClosing).toBeUndefined();
      expect(signalsWhileClosing).toEqual([]);
      expect(result._tag === "Failure" ? result.failure._tag : null).toBe(
        "TerminalNotRunningError",
      );
      expect(ptyAdapter.spawnInputs).toHaveLength(1);
      expect(yield* manager.metadata).toEqual([]);

      const unsubscribe = yield* manager.attachStream(openInput(), () => Effect.void);
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      expect(ptyAdapter.spawnInputs).toHaveLength(2);
      ptyAdapter.processes[1]!.exitOnKill = "SIGTERM";
      yield* manager.shutdownThread("thread-1");
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "keeps concurrent shutdown protected after interruption and clears it after completion",
    () =>
      Effect.gen(function* () {
        const firstCleanup = yield* Deferred.make<void>();
        const secondCleanup = yield* Deferred.make<void>();
        const releaseFirst = yield* Deferred.make<void>();
        const releaseSecond = yield* Deferred.make<void>();
        const gates = [
          { started: firstCleanup, release: releaseFirst },
          { started: secondCleanup, release: releaseSecond },
        ];
        const { manager, ptyAdapter } = yield* createManager(5, {
          processKillGraceMs: 0,
          unregisterTerminal: ({ threadId }) =>
            Effect.suspend(() => {
              const gate = threadId === "thread-1" ? gates.shift() : undefined;
              return gate === undefined
                ? Effect.void
                : Deferred.succeed(gate.started, undefined).pipe(
                    Effect.andThen(Deferred.await(gate.release)),
                  );
            }),
        });
        yield* manager.open(openInput());
        const first = yield* manager.shutdownThread("thread-1").pipe(Effect.forkScoped);
        yield* Deferred.await(firstCleanup);
        const second = yield* manager
          .shutdownThread("thread-1")
          .pipe(Effect.forkScoped({ startImmediately: true }));
        yield* Fiber.interrupt(first);
        yield* Deferred.await(secondCleanup);
        const attaching = yield* manager
          .attachStream(openInput({ terminalId: "new-terminal" }), () => Effect.void)
          .pipe(Effect.result, Effect.forkScoped({ startImmediately: true }));
        expect(attaching.pollUnsafe()).toBeUndefined();
        const unsubscribeOther = yield* manager.attachStream(
          openInput({ threadId: "thread-2" }),
          () => Effect.void,
        );
        yield* Effect.addFinalizer(() => Effect.sync(unsubscribeOther));
        expect(ptyAdapter.spawnInputs).toHaveLength(2);

        yield* Deferred.succeed(releaseSecond, undefined);
        yield* Fiber.join(second);
        const result = yield* Fiber.join(attaching);
        expect(result._tag === "Failure" ? result.failure._tag : null).toBe(
          "TerminalNotRunningError",
        );
        expect(ptyAdapter.spawnInputs).toHaveLength(2);
        const unsubscribe = yield* manager.attachStream(
          openInput({ terminalId: "new-terminal" }),
          () => Effect.void,
        );
        yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
        expect(ptyAdapter.spawnInputs).toHaveLength(3);
        yield* manager.shutdownThread("thread-1");
        yield* manager.shutdownThread("thread-2");
      }),
  );

  it.effect("does not recreate a detached terminal from metadata during normal kill grace", () =>
    Effect.gen(function* () {
      const termSent = yield* Deferred.make<void>();
      const removed = yield* Deferred.make<void>();
      let environmentResolutions = 0;
      const { manager, ptyAdapter, logsDir } = yield* createManager(5, {
        processKillGraceMs: 10,
        resolveProviderInstanceEnvironment: () =>
          Effect.sync(() => {
            environmentResolutions += 1;
            return { env: {}, unset: [] };
          }),
      });
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0]!;
      process.onKill = (signal) => {
        if (signal === "SIGTERM") Deferred.doneUnsafe(termSent, Effect.void);
      };
      const unsubscribeMetadata = yield* manager.subscribeMetadata((event) =>
        event.type === "remove"
          ? Deferred.succeed(removed, undefined).pipe(Effect.asVoid)
          : Effect.void,
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribeMetadata));

      yield* manager.close({ threadId: "thread-1", deleteHistory: true });
      yield* Deferred.await(termSent);
      const retainedMetadata = yield* manager.metadata;
      const historyPath = yield* historyLogPath(logsDir);
      expect(yield* pathExists(historyPath)).toBe(false);
      const rejectedEvents: TerminalAttachStreamEvent[] = [];
      const error = yield* manager
        .attachStream(
          {
            ...openInput({ cwd: "/missing-terminal-directory" }),
            providerInstanceId: ProviderInstanceId.make("test-provider"),
            restartIfNotRunning: true,
          },
          (event) =>
            Effect.sync(() => {
              rejectedEvents.push(event);
            }),
        )
        .pipe(Effect.flip);

      expect(error._tag).toBe("TerminalNotRunningError");
      expect(environmentResolutions).toBe(0);
      expect(ptyAdapter.spawnInputs).toHaveLength(1);
      expect(process.killSignals).toEqual(yield* expectedKillSignals("SIGTERM"));
      expect(yield* manager.metadata).toEqual(retainedMetadata);
      expect(yield* pathExists(historyPath)).toBe(false);

      yield* TestClock.adjust("10 millis");
      yield* Deferred.await(removed);
      yield* manager.waitForThreadShutdown("thread-1");
      const snapshots: TerminalAttachStreamEvent[] = [];
      const unsubscribe = yield* manager.attachStream(openInput(), (event) =>
        Effect.sync(() => {
          snapshots.push(event);
        }),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));

      expect(ptyAdapter.spawnInputs).toHaveLength(2);
      expect(snapshots).toEqual([
        expect.objectContaining({
          type: "snapshot",
          snapshot: expect.objectContaining({
            status: "running",
            pid: ptyAdapter.processes[1]?.pid,
          }),
        }),
      ]);
      expect(rejectedEvents).toEqual([]);
      ptyAdapter.processes[1]!.exitOnKill = "SIGTERM";
      yield* manager.shutdownThread("thread-1");
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "keeps failed retained terminals visible without respawning on repeated attachment",
    () =>
      Effect.gen(function* () {
        const removed = yield* Deferred.make<void>();
        const { manager, ptyAdapter } = yield* createManager(5, { processKillGraceMs: 0 });
        yield* manager.open(openInput());
        const process = ptyAdapter.processes[0]!;
        process.killFailure = new Error("signal failure");
        const unsubscribeMetadata = yield* manager.subscribeMetadata((event) =>
          event.type === "remove" && event.threadId === "thread-1"
            ? Deferred.succeed(removed, undefined).pipe(Effect.asVoid)
            : Effect.void,
        );
        yield* Effect.addFinalizer(() => Effect.sync(unsubscribeMetadata));
        expect((yield* manager.shutdownThread("thread-1").pipe(Effect.result))._tag).toBe(
          "Failure",
        );
        const retainedMetadata = yield* manager.metadata;
        const rejectedEvents: TerminalAttachStreamEvent[] = [];
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const error = yield* manager
            .attachStream(openInput(), (event) =>
              Effect.sync(() => {
                rejectedEvents.push(event);
              }),
            )
            .pipe(Effect.flip);
          expect(error._tag).toBe("TerminalNotRunningError");
          expect(yield* manager.metadata).toEqual(retainedMetadata);
        }
        expect(ptyAdapter.spawnInputs).toHaveLength(1);
        expect(process.killSignals).toEqual(yield* expectedKillSignals("SIGTERM"));
        expect(retainedMetadata).toEqual([
          expect.objectContaining({
            threadId: "thread-1",
            pid: process.pid,
            status: "running",
            hasRunningSubprocess: true,
          }),
        ]);

        const unsubscribeOtherThread = yield* manager.attachStream(
          openInput({ threadId: "thread-2" }),
          () => Effect.void,
        );
        const unsubscribeOtherId = yield* manager.attachStream(
          openInput({ terminalId: "other-terminal" }),
          () => Effect.void,
        );
        yield* Effect.addFinalizer(() => Effect.sync(unsubscribeOtherThread));
        yield* Effect.addFinalizer(() => Effect.sync(unsubscribeOtherId));
        expect(ptyAdapter.spawnInputs).toHaveLength(3);
        expect(process.killSignals).toEqual(yield* expectedKillSignals("SIGTERM"));

        process.emitExit({ exitCode: 0, signal: null });
        yield* Deferred.await(removed);
        yield* manager.waitForThreadShutdown("thread-1");
        const unsubscribe = yield* manager.attachStream(openInput(), () => Effect.void);
        yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));

        expect(ptyAdapter.spawnInputs).toHaveLength(4);
        expect(process.killSignals).toEqual(yield* expectedKillSignals("SIGTERM"));
        expect(rejectedEvents).toEqual([]);
        yield* manager.shutdownThread("thread-1");
        yield* manager.shutdownThread("thread-2");
      }),
  );

  it.effect(
    "blocks processless session attachment but attaches to an explicit live replacement",
    () =>
      Effect.gen(function* () {
        const replacementVisible = yield* Deferred.make<void>();
        const { manager, ptyAdapter } = yield* createManager(5, { processKillGraceMs: 0 });
        yield* manager.open(openInput());
        const original = ptyAdapter.processes[0]!;
        original.killFailure = new Error("signal failure");
        ptyAdapter.spawnFailures.push(new Error("replacement spawn failed"));
        const failedReplacement = yield* manager.open(
          openInput({ env: { TERMINAL_CONTEXT: "replacement" } }),
        );
        expect(failedReplacement.status).toBe("error");
        expect((yield* manager.waitForThreadShutdown("thread-1").pipe(Effect.result))._tag).toBe(
          "Failure",
        );
        const retainedMetadata = yield* manager.metadata;
        const rejectedEvents: TerminalAttachStreamEvent[] = [];
        const error = yield* manager
          .attachStream({ ...openInput(), restartIfNotRunning: true }, (event) =>
            Effect.sync(() => {
              rejectedEvents.push(event);
            }),
          )
          .pipe(Effect.flip);

        expect(error._tag).toBe("TerminalNotRunningError");
        expect(ptyAdapter.spawnInputs).toHaveLength(2);
        expect(ptyAdapter.processes).toHaveLength(1);
        expect(yield* manager.metadata).toEqual(retainedMetadata);
        expect(original.killSignals).toEqual(yield* expectedKillSignals("SIGTERM"));

        const replacement = yield* manager.open(
          openInput({ env: { TERMINAL_CONTEXT: "replacement" } }),
        );
        const { shellFamily: _shellFamily, ...replacementSnapshot } = replacement;
        const attachedEvents: TerminalAttachStreamEvent[] = [];
        const unsubscribe = yield* manager.attachStream(
          { ...openInput(), restartIfNotRunning: true },
          (event) =>
            Effect.sync(() => {
              attachedEvents.push(event);
            }),
        );
        yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
        expect(ptyAdapter.spawnInputs).toHaveLength(3);
        expect(attachedEvents).toEqual([
          expect.objectContaining({ type: "snapshot", snapshot: replacementSnapshot }),
        ]);
        expect(original.killSignals).toEqual(yield* expectedKillSignals("SIGTERM"));
        const unsubscribeMetadata = yield* manager.subscribeMetadata((event) =>
          event.type === "upsert" && event.terminal.pid === replacement.pid
            ? Deferred.succeed(replacementVisible, undefined).pipe(Effect.asVoid)
            : Effect.void,
        );
        yield* Effect.addFinalizer(() => Effect.sync(unsubscribeMetadata));

        original.emitExit({ exitCode: 0, signal: null });
        yield* Deferred.await(replacementVisible);
        expect(yield* manager.metadata).toEqual([
          expect.objectContaining({ status: "running", pid: replacement.pid }),
        ]);
        expect(rejectedEvents).toEqual([]);
        yield* manager.shutdownThread("thread-1");
      }),
  );

  it.effect("delivers failed replacement metadata when the retained process exits", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      yield* manager.open(openInput());
      const original = ptyAdapter.processes[0]!;
      original.killFailure = new Error("signal failure");
      ptyAdapter.spawnFailures.push(new Error("replacement spawn failed"));
      const replacement = yield* manager.open(
        openInput({ env: { TERMINAL_CONTEXT: "replacement" } }),
      );
      expect(replacement.status).toBe("error");

      const updated = yield* Deferred.make<TerminalMetadataStreamEvent>();
      const unsubscribe = yield* manager.subscribeMetadata((event) =>
        event.type === "snapshot"
          ? Effect.void
          : Deferred.succeed(updated, event).pipe(Effect.asVoid),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));

      original.emitExit({ exitCode: 0, signal: null });
      expect(yield* Deferred.await(updated)).toEqual({
        type: "upsert",
        terminal: expect.objectContaining({ status: "error", pid: null }),
      });
    }),
  );
});

terminalManagerTests("TerminalManager resumed attachments and metadata subscriptions", (it) => {
  it.effect("resumed attaches after close never respawn until the terminal is reopened", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      yield* manager.open(openInput());
      yield* manager.close({ threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID });

      const attachEvents = yield* Ref.make<ReadonlyArray<TerminalAttachStreamEvent>>([]);
      const unsubscribe = yield* manager.attachStream(
        { ...openInput(), restartIfNotRunning: true, resume: true },
        (event) => Ref.update(attachEvents, (events) => [...events, event]),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      expect((yield* Ref.get(attachEvents)).map((event) => event.type)).toEqual(["closed"]);
      expect(ptyAdapter.spawnInputs).toHaveLength(1);

      yield* manager.open(openInput());
      const events = yield* Ref.get(attachEvents);
      expect(events.map((event) => event.type)).toEqual(["closed", "snapshot"]);
      expect(ptyAdapter.spawnInputs).toHaveLength(2);
    }),
  );

  it.effect("resumed attaches leave exited and evicted terminals stopped", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5, {
        maxRetainedInactiveSessions: 1,
      });
      const exited = yield* Deferred.make<void>();
      const unsubscribeEvents = yield* manager.subscribe((event) =>
        event.type === "exited"
          ? Deferred.succeed(exited, undefined).pipe(Effect.asVoid)
          : Effect.void,
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribeEvents));
      yield* manager.open(openInput());
      ptyAdapter.processes[0]?.emitExit({ exitCode: 0, signal: 0 });
      yield* Deferred.await(exited);

      const attachEvents = yield* Ref.make<ReadonlyArray<TerminalAttachStreamEvent>>([]);
      const unsubscribe = yield* manager.attachStream(
        { ...openInput(), restartIfNotRunning: true, resume: true },
        (event) => Ref.update(attachEvents, (events) => [...events, event]),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      expect(yield* Ref.get(attachEvents)).toEqual([
        { type: "snapshot", snapshot: expect.objectContaining({ status: "exited" }) },
      ]);
      expect(ptyAdapter.spawnInputs).toHaveLength(1);

      // A failed startup adds a second inactive session before the next resumed attach.
      ptyAdapter.spawnFailures.push(new Error("forkpty(3) failed."));
      expect((yield* manager.open(openInput({ threadId: "thread-2" }))).status).toBe("error");
      const unsubscribeEvicted = yield* manager.attachStream(
        { ...openInput(), restartIfNotRunning: true, resume: true },
        (event) => Ref.update(attachEvents, (events) => [...events, event]),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribeEvicted));
      expect((yield* Ref.get(attachEvents)).map((event) => event.type)).toEqual([
        "snapshot",
        "closed",
      ]);
      expect(ptyAdapter.spawnInputs).toHaveLength(2);
    }),
  );

  it.effect("resumed attaches recreate terminals this server has never seen", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const attachEvents = yield* Ref.make<ReadonlyArray<TerminalAttachStreamEvent>>([]);
      const unsubscribe = yield* manager.attachStream({ ...openInput(), resume: true }, (event) =>
        Ref.update(attachEvents, (events) => [...events, event]),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      expect(yield* Ref.get(attachEvents)).toEqual([
        { type: "snapshot", snapshot: expect.objectContaining({ status: "running" }) },
      ]);
      expect(ptyAdapter.spawnInputs).toHaveLength(1);
    }),
  );
});
