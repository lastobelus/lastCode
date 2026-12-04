import { DEFAULT_TERMINAL_ID } from "@t3tools/contracts";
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

terminalManagerTests("TerminalManager thread settlement", (it) => {
  it.effect(
    "closes idle shells and opted-in actions on settlement without stopping other commands",
    () =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager(5, {
          shellResolver: () => "/bin/zsh",
          processTable: Effect.succeed([
            { pid: 9000, ppid: 1, name: "zsh" },
            { pid: 100, ppid: 9000, name: "zsh" },
            { pid: 9001, ppid: 1, name: "zsh" },
            { pid: 200, ppid: 9001, name: "node" },
            { pid: 9002, ppid: 1, name: "zsh" },
            { pid: 300, ppid: 9002, name: "zsh" },
            { pid: 301, ppid: 300, name: "sleep" },
            { pid: 9003, ppid: 1, name: "zsh" },
            { pid: 9004, ppid: 1, name: "zsh" },
            { pid: 400, ppid: 9004, name: "node" },
          ]),
        }).pipe(Effect.provide(layerWithHostPlatform("linux")));
        yield* manager.open(openInput({ terminalId: "idle" }));
        yield* manager.open(openInput({ terminalId: "dev-server" }));
        yield* manager.open(openInput({ terminalId: "subshell" }));
        yield* manager.open(openInput({ threadId: "thread-2", stopOnSettle: true }));
        yield* manager.open(openInput({ terminalId: "managed-dev", stopOnSettle: true }));

        yield* manager.closeIdle({ threadId: "thread-1" });

        expect(ptyAdapter.processes.map((process) => process.killed)).toEqual([
          true,
          false,
          false,
          false,
          false,
        ]);
        yield* manager.open(openInput({ terminalId: "managed-dev", stopOnSettle: false }));
        yield* manager.closeOnSettle({ threadId: "thread-1" });
        expect(ptyAdapter.processes[4]?.killed).toBe(false);
        yield* manager.open(openInput({ terminalId: "managed-dev", stopOnSettle: true }));
        yield* manager.closeOnSettle({ threadId: "thread-1" });
        expect(ptyAdapter.processes.map((process) => process.killed)).toEqual([
          true,
          false,
          false,
          false,
          true,
        ]);
      }),
  );

  it.effect.each([true, false])(
    "attaching with stopOnSettle %s overrides the open value",
    (stopOnSettle) =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager(5, {
          processTable: Effect.succeed([
            { pid: 9000, ppid: 1, name: "zsh" },
            { pid: 100, ppid: 9000, name: "node" },
          ]),
        }).pipe(Effect.provide(layerWithHostPlatform("linux")));
        yield* manager.open(openInput({ stopOnSettle: !stopOnSettle }));
        const stop = yield* manager.attachStream(openInput({ stopOnSettle }), () => Effect.void);
        yield* Effect.addFinalizer(() => Effect.sync(stop));

        expect(yield* manager.hasActiveSubprocess({ threadId: "thread-1" })).toBe(!stopOnSettle);
        yield* manager.closeOnSettle({ threadId: "thread-1" });
        expect(ptyAdapter.processes[0]?.killed).toBe(stopOnSettle);
      }),
  );

  it.effect("resuming an attachment preserves a later stop-on-settle opt-out", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5, {
        processTable: Effect.succeed([
          { pid: 9000, ppid: 1, name: "zsh" },
          { pid: 100, ppid: 9000, name: "node" },
        ]),
      }).pipe(Effect.provide(layerWithHostPlatform("linux")));
      const input = openInput({ stopOnSettle: true });
      const stop = yield* manager.attachStream(input, () => Effect.void);
      stop();

      yield* manager.open({ ...input, stopOnSettle: false });
      const stopResumed = yield* manager.attachStream(
        { ...input, resume: true },
        () => Effect.void,
      );
      yield* Effect.addFinalizer(() => Effect.sync(stopResumed));

      yield* manager.closeOnSettle({ threadId: input.threadId });
      expect(ptyAdapter.processes[0]?.killed).toBe(false);
    }),
  );

  it.effect.each([
    ["linux", ["SIGHUP", "SIGTERM"]],
    ["win32", ["SIGTERM"]],
  ] as const)("closing a %s terminal hangs up the shell's jobs", ([platform, signals]) =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5).pipe(
        Effect.provide(layerWithHostPlatform(platform)),
      );
      yield* manager.open(openInput());
      const shell = ptyAdapter.processes[0]!;
      const terminated = yield* Deferred.make<void>();
      shell.onKill = (signal) => {
        if (signal === "SIGTERM") Deferred.doneUnsafe(terminated, Effect.void);
      };

      yield* manager.close({ threadId: "thread-1" });
      yield* Deferred.await(terminated);

      expect(shell.killSignals).toEqual(signals);
      shell.emitExit({ exitCode: 0, signal: 0 });
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("keeps a terminal whose shell was replaced by exec open on settlement", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5, {
        shellResolver: () => "/bin/bash",
        processTable: Effect.succeed([{ pid: 9000, ppid: 1, name: "node" }]),
      }).pipe(Effect.provide(layerWithHostPlatform("linux")));
      yield* manager.open(openInput());

      yield* manager.closeOnSettle({ threadId: "thread-1" });

      expect(ptyAdapter.processes[0]?.killed).toBe(false);
    }),
  );

  it.effect.each([
    { label: "idle prompt", platform: "linux", foregroundProcessGroup: 9000, killed: true },
    { label: "foreground job", platform: "linux", foregroundProcessGroup: 100, killed: false },
    {
      label: "unknown foreground group",
      platform: "linux",
      foregroundProcessGroup: null,
      killed: false,
    },
    { label: "idle prompt", platform: "darwin", foregroundProcessGroup: 9000, killed: true },
    { label: "foreground job", platform: "darwin", foregroundProcessGroup: 100, killed: false },
  ] as const)(
    "settles a shell with a childless shell-named child by its foreground group: $label ($platform)",
    ({ platform, foregroundProcessGroup, killed }) =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager(5, {
          shellResolver: () => "/bin/bash",
          processTable: Effect.succeed([
            { pid: 9000, ppid: 1, name: "bash" },
            { pid: 100, ppid: 9000, name: "bash" },
          ]),
          foregroundProcessGroup: () => Effect.succeed(foregroundProcessGroup),
        }).pipe(Effect.provide(layerWithHostPlatform(platform)));
        yield* manager.open(openInput());

        yield* manager.closeOnSettle({ threadId: "thread-1" });

        expect(ptyAdapter.processes[0]?.killed).toBe(killed);
      }),
  );
});

terminalManagerTests("TerminalManager configured and fallback shell identity", (it) => {
  it.effect("uses the successful fallback shell identity when checking idle terminals", () =>
    Effect.gen(function* () {
      const ptyAdapter = new FakePtyAdapter();
      ptyAdapter.spawnFailures.push(new Error("posix_spawnp failed."));
      const { manager } = yield* createManager(5, {
        ptyAdapter,
        shellResolver: () => "/missing/preferred-shell",
        env: { SHELL: "/bin/zsh" },
        subprocessPollIntervalMs: 60_000,
        processTable: Effect.succeed([{ pid: 9000, ppid: 1, name: "zsh" }]),
      }).pipe(Effect.provide(layerWithHostPlatform("linux")));
      yield* manager.open(openInput());
      expect(ptyAdapter.spawnInputs.map((input) => input.shell)).toEqual([
        "/missing/preferred-shell",
        "/bin/zsh",
      ]);
      // zsh's spawn arguments must not be included in its captured identity.
      expect(ptyAdapter.spawnInputs[1]?.args).toEqual(["-o", "nopromptsp"]);

      yield* manager.closeIdle({ threadId: "thread-1" });

      expect(ptyAdapter.processes[0]?.killed).toBe(true);
    }),
  );

  it.effect("recognizes an idle custom shell without a shell-name allowlist", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5, {
        shellResolver: () => "/opt/tools/custom-shell",
        subprocessPollIntervalMs: 60_000,
        processTable: Effect.succeed([
          { pid: 9000, ppid: 1, name: "custom-shell" },
          { pid: 100, ppid: 9000, name: "custom-shell" },
        ]),
      }).pipe(Effect.provide(layerWithHostPlatform("linux")));
      yield* manager.open(openInput());

      yield* manager.closeIdle({ threadId: "thread-1" });

      expect(ptyAdapter.processes[0]?.killed).toBe(true);
    }),
  );

  it.effect.each([
    { shellName: "custom-login-shell", commName: "custom-login-sh" },
    { shellName: "custom-é-shell-name", commName: "custom-é-shell" },
  ])(
    "closes full custom shells before input and protects ambiguous or changed roots after input for $shellName",
    ({ shellName, commName }) =>
      Effect.gen(function* () {
        let commandsStarted = false;
        const { manager, ptyAdapter } = yield* createManager(5, {
          shellResolver: () => `/opt/tools/${shellName}`,
          subprocessPollIntervalMs: 60_000,
          processTable: Effect.sync(() =>
            [
              { pid: 9000, ppid: 1, name: `-${shellName}` },
              { pid: 100, ppid: 9000, name: shellName },
              { pid: 9001, ppid: 1, name: commName },
              { pid: 200, ppid: 9001, name: commName },
              { pid: 9002, ppid: 1, name: "node" },
              // Neither a shorter prefix nor a different full name is the shell.
              { pid: 9003, ppid: 1, name: "custom" },
              { pid: 9004, ppid: 1, name: `${shellName}-worker` },
            ].map((entry) =>
              entry.ppid === 1 && !commandsStarted ? { ...entry, name: shellName } : entry,
            ),
          ),
        }).pipe(Effect.provide(layerWithHostPlatform("linux")));
        for (const terminalId of ["full", "comm", "exec", "short-prefix", "different-full"]) {
          yield* manager.open(openInput({ terminalId }));
          if (terminalId !== "full") {
            yield* manager.write({ threadId: "thread-1", terminalId, data: "exec command\r" });
          }
        }

        commandsStarted = true;
        yield* manager.closeIdle({ threadId: "thread-1" });

        expect(ptyAdapter.processes.map((process) => process.killed)).toEqual([
          true,
          false,
          false,
          false,
          false,
        ]);
      }),
  );

  it.effect.each(
    (["native", "fallback"] as const).flatMap((source) =>
      (
        [
          {
            scenario: "truncated ASCII name",
            shellName: "custom-login-shell",
            startupName: "-custom-login-s",
            commandName: "custom-login-s",
            active: true,
          },
          {
            scenario: "truncated UTF-8 name",
            shellName: "custom-é-login-shell",
            startupName: "-custom-é-logi",
            commandName: "custom-é-logi",
            active: true,
          },
          {
            scenario: "full short name",
            shellName: "zsh",
            startupName: "-zsh",
            commandName: "-zsh",
            active: false,
          },
        ] as const
      ).map((scenario) => ({ source, ...scenario })),
    ),
  )(
    "Linux login-shell $scenario stays safe through $source first input and cleanup",
    ({ source, shellName, startupName, commandName, active }) =>
      Effect.gen(function* () {
        const registered = yield* Deferred.make<ReadonlyArray<number>>();
        const ptyAdapter = new FakePtyAdapter();
        let observedName: string = startupName;
        let ownershipReleases = 0;
        const { manager } = yield* createSnapshotBoundaryManager(
          source,
          ptyAdapter,
          Effect.sync(() => [{ pid: 9000, ppid: 1, name: observedName }]),
          {
            shellResolver: () => `/opt/tools/${shellName}`,
            registerTerminalProcesses: ({ processIds }) =>
              Deferred.succeed(registered, processIds).pipe(Effect.asVoid),
            unregisterTerminal: () =>
              Effect.sync(() => {
                ownershipReleases += 1;
              }),
          },
        );
        yield* TestClock.adjust(0);
        const terminal = openInput();
        yield* manager.open(terminal);
        const process = ptyAdapter.processes[0]!;
        process.exitOnKill = "SIGTERM";
        const writing = yield* manager
          .write({ ...terminal, data: active ? `exec ${commandName}\r` : "noop\r" })
          .pipe(Effect.forkScoped({ startImmediately: true }));
        yield* TestClock.adjust("100 millis");
        yield* Fiber.join(writing);
        // These long login-shell comm values are 15 UTF-8 bytes before the
        // leading dash is removed; their normalized names are only 14 bytes.
        // A childless exec can use that shorter full name, keeping its PID.
        observedName = commandName;
        yield* TestClock.adjust("60 seconds");
        const processIds = yield* Deferred.await(registered);
        const metadataBeforeCleanup = yield* readIdleInspectionMetadata(manager);
        yield* manager.closeIdle(terminal);
        yield* TestClock.adjust("1 millis");
        const metadataAfterCleanup = yield* readIdleInspectionMetadata(manager);
        const killedByCleanup = process.killed;
        const ownershipReleasedByCleanup = ownershipReleases;
        if (!process.killed) yield* exitSnapshotTestProcesses(manager, ptyAdapter, [terminal]);
        expect(processIds).toEqual(active ? [process.pid] : []);
        expect(metadataBeforeCleanup).toEqual([
          expect.objectContaining({
            pid: process.pid,
            status: "running",
            hasRunningSubprocess: active,
            ...(active ? { label: commandName } : {}),
          }),
        ]);
        expect(killedByCleanup).toBe(!active);
        if (active) {
          expect(metadataAfterCleanup).toEqual(metadataBeforeCleanup);
          expect(ownershipReleasedByCleanup).toBe(0);
        } else {
          expect(metadataAfterCleanup).toEqual([]);
          expect(ownershipReleasedByCleanup).toBeGreaterThan(0);
        }
        expect(ptyAdapter.spawnInputs).toHaveLength(1);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(["custom-login-shell", "my-shell", "custom-login-sh"])(
    "retains a childless matching-prefix exec and ownership when configured shell is %s",
    (shellName) =>
      Effect.gen(function* () {
        const ownedProcessIds = yield* Deferred.make<ReadonlyArray<number>>();
        const { manager, ptyAdapter } = yield* createManager(5, {
          shellResolver: () => `/opt/tools/${shellName}`,
          // custom-login-shell-worker has the same 15-byte comm as the shell.
          processTable: Effect.succeed([{ pid: 9000, ppid: 1, name: "custom-login-sh" }]),
          registerTerminalProcesses: ({ processIds }) =>
            processIds.length > 0
              ? Deferred.succeed(ownedProcessIds, processIds).pipe(Effect.asVoid)
              : Effect.void,
        }).pipe(Effect.provide(layerWithHostPlatform("linux")));
        yield* manager.open(openInput());

        expect(yield* Deferred.await(ownedProcessIds)).toEqual([9000]);
        yield* manager.write({
          threadId: "thread-1",
          terminalId: DEFAULT_TERMINAL_ID,
          data: "exec custom-login-shell-worker\r",
        });
        yield* manager.closeIdle({ threadId: "thread-1" });

        expect(ptyAdapter.processes[0]?.killed).toBe(false);
      }),
  );
});

terminalManagerTests("TerminalManager wrapper shell identity", (it) => {
  it.effect.each(
    (["native", "fallback"] as const).flatMap((source) =>
      (
        [
          {
            scenario: "timeout after an idle startup observation",
            capture: "timeout",
            priorObservation: true,
            observedName: "zsh",
            active: false,
          },
          {
            scenario: "error after an idle startup observation",
            capture: "error",
            priorObservation: true,
            observedName: "zsh",
            active: false,
          },
          {
            scenario: "error before an exec matching the configured wrapper",
            capture: "error",
            priorObservation: true,
            observedName: "my-shell",
            active: true,
          },
          {
            scenario: "error before an unobserved childless exec",
            capture: "error",
            priorObservation: false,
            observedName: "node",
            active: true,
          },
          {
            scenario: "error before a later snapshot missing the root",
            capture: "error",
            priorObservation: false,
            observedName: "",
            active: true,
          },
          {
            scenario: "missing root before an unobserved idle wrapper",
            capture: "missing",
            priorObservation: false,
            observedName: "zsh",
            active: true,
          },
        ] as const
      ).map((scenario) => ({ source, ...scenario })),
    ),
  )(
    "uses only pre-input wrapper identity after $source capture $scenario",
    ({ source, capture, priorObservation, observedName, active }) =>
      Effect.gen(function* () {
        const captureEntered = yield* Deferred.make<void>();
        const releaseCapture = yield* Deferred.make<void>();
        const recoveredPollCompleted = yield* Deferred.make<void>();
        const releaseCompletionWitness = yield* Deferred.make<void>();
        const ptyAdapter = new FakePtyAdapter();
        let phase: "pre-input" | "capture" | "recovered" = priorObservation
          ? "pre-input"
          : "capture";
        let preInputSnapshots = 0;
        let recoveredSnapshots = 0;
        let ownedProcessIds: ReadonlyArray<number> = [];
        const readSnapshot = Effect.gen(function* () {
          if (phase === "pre-input") {
            preInputSnapshots += 1;
            if (preInputSnapshots <= 2) {
              return { entries: [{ pid: 9000, ppid: 1, name: "zsh" }], failed: false };
            }
            // Beginning the next background scan proves the earlier startup
            // observation was applied before first input can be forwarded.
            phase = "capture";
          }
          if (phase === "capture") {
            const entries = capture === "missing" ? [] : [{ pid: 9000, ppid: 1, name: "zsh" }];
            yield* Deferred.succeed(captureEntered, undefined);
            yield* Deferred.await(releaseCapture);
            return { entries, failed: capture === "error" };
          }
          recoveredSnapshots += 1;
          if (recoveredSnapshots === 2) {
            yield* Deferred.succeed(recoveredPollCompleted, undefined);
            yield* Deferred.await(releaseCompletionWitness);
          }
          return {
            entries: observedName ? [{ pid: 9000, ppid: 1, name: observedName }] : [],
            failed: false,
          };
        });
        const processTable = readSnapshot.pipe(
          Effect.flatMap(({ entries, failed }) =>
            failed
              ? Effect.fail("sidecar unavailable").pipe(Effect.mapError((cause) => cause as never))
              : Effect.succeed(entries),
          ),
        );
        const processRunner: ProcessRunner.ProcessRunner["Service"] = {
          run: (input) =>
            readSnapshot.pipe(
              Effect.map(({ entries, failed }) => {
                expect(input.args).toEqual(["-eo", "pid=,ppid=,comm="]);
                return {
                  stdout: entries.map(({ pid, ppid, name }) => `${pid} ${ppid} ${name}`).join("\n"),
                  stderr: "",
                  code: ChildProcessSpawner.ExitCode(failed ? 1 : 0),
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
          registerTerminalProcesses: ({ processIds }) =>
            Effect.sync(() => {
              ownedProcessIds = [...processIds];
            }),
          ...(source === "native" ? { processTable } : {}),
        }).pipe(
          Effect.provideService(ProcessRunner.ProcessRunner, processRunner),
          Effect.provide(layerWithHostPlatform("linux")),
        );
        yield* TestClock.adjust(0);
        const terminal = openInput();
        yield* manager.open(terminal);
        const process = ptyAdapter.processes[0]!;
        process.exitOnKill = "SIGTERM";
        if (priorObservation) {
          // Two idle startup observations put the third scan on the quiet cadence.
          yield* TestClock.adjust("32 minutes");
          yield* Deferred.await(captureEntered);
        }
        const writing = yield* manager
          .write({ ...terminal, data: "noop\r" })
          .pipe(Effect.forkScoped({ startImmediately: true }));
        yield* Deferred.await(captureEntered);
        if (capture === "timeout") yield* TestClock.adjust("100 millis");
        else yield* Deferred.succeed(releaseCapture, undefined);
        if (capture === "missing") yield* TestClock.adjust("100 millis");
        yield* Fiber.join(writing);
        phase = "recovered";
        yield* Deferred.succeed(releaseCapture, undefined);
        yield* TestClock.adjust("3 minutes");
        // Hold a second recovered scan so the metadata and ownership below
        // can only have come from the completed first recovered poll.
        yield* Deferred.await(recoveredPollCompleted);
        const metadataBeforeCleanup = yield* readIdleInspectionMetadata(manager);
        const processIdsBeforeCleanup = [...ownedProcessIds];
        yield* Deferred.succeed(releaseCompletionWitness, undefined);
        yield* manager.closeIdle(terminal);
        yield* TestClock.adjust("1 millis");
        const metadataAfterCleanup = yield* readIdleInspectionMetadata(manager);
        const killSignals = [...process.killSignals];
        if (!process.killed) yield* exitSnapshotTestProcesses(manager, ptyAdapter, [terminal]);
        expect(process.writes).toEqual(["noop\r"]);
        expect(processIdsBeforeCleanup).toEqual(active ? [process.pid] : []);
        expect(metadataBeforeCleanup).toEqual([
          expect.objectContaining({
            pid: process.pid,
            status: "running",
            hasRunningSubprocess: active,
            ...(active && observedName ? { label: observedName } : {}),
          }),
        ]);
        expect(metadataAfterCleanup).toEqual(active ? metadataBeforeCleanup : []);
        if (active) expect(killSignals).toEqual([]);
        else expect(killSignals).toContain("SIGTERM");
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(
    (["native", "fallback"] as const).flatMap((source) =>
      [
        { scenario: "complete idle shell", startupName: "zsh", nextName: "zsh", active: false },
        {
          scenario: "ambiguous truncated login shell",
          startupName: "-custom-login-s",
          nextName: "custom-login-s",
          active: true,
        },
      ].map((scenario) => ({ source, ...scenario })),
    ),
  )(
    "uses a late pre-input $source observation while the first writer queues: $scenario",
    ({ source, startupName, nextName, active }) =>
      Effect.gen(function* () {
        const holderEntered = yield* Deferred.make<void>();
        const releaseHolder = yield* Deferred.make<void>();
        const captureEntered = yield* Deferred.make<void>();
        const releaseCapture = yield* Deferred.make<void>();
        const lateObservationApplied = yield* Deferred.make<void>();
        const releaseLateWitness = yield* Deferred.make<void>();
        const recoveredPollCompleted = yield* Deferred.make<void>();
        const releaseRecoveredWitness = yield* Deferred.make<void>();
        const ptyAdapter = new FakePtyAdapter();
        let phase: "capture" | "late" | "recovered" = "capture";
        let lateScans = 0;
        let recoveredScans = 0;
        let ownedProcessIds: ReadonlyArray<number> = [];
        const processTable = Effect.gen(function* () {
          if (phase === "capture") {
            yield* Deferred.succeed(captureEntered, undefined);
            yield* Deferred.await(releaseCapture);
            return [];
          }
          const name = phase === "late" ? startupName : nextName;
          if (phase === "late" && ++lateScans === 3) {
            // The poller cannot begin this scan until it has applied the
            // previous pre-input observation while the writer was queued.
            yield* Deferred.succeed(lateObservationApplied, undefined);
            yield* Deferred.await(releaseLateWitness);
          } else if (phase === "recovered" && ++recoveredScans === 2) {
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
        // Clear publishes under the thread lock; its queued history save does not hold it.
        const unsubscribeHolder = yield* manager.subscribe((event) =>
          event.type === "cleared" &&
          event.threadId === terminal.threadId &&
          event.terminalId === terminal.terminalId
            ? Deferred.succeed(holderEntered, undefined).pipe(
                Effect.andThen(Deferred.await(releaseHolder)),
              )
            : Effect.void,
        );
        const holder = yield* manager.clear(terminal).pipe(Effect.forkScoped);
        yield* Deferred.await(holderEntered);
        const writing = yield* manager
          .write({ ...terminal, data: "noop\r" })
          .pipe(Effect.forkScoped({ startImmediately: true }));
        yield* Deferred.await(captureEntered);
        yield* TestClock.adjust("100 millis");
        phase = "late";
        yield* Deferred.succeed(releaseCapture, undefined);
        yield* TestClock.adjust("3 minutes");
        yield* Deferred.await(lateObservationApplied);
        const writesWhileQueued = [...process.writes];
        yield* Deferred.succeed(releaseLateWitness, undefined);
        yield* Deferred.succeed(releaseHolder, undefined);
        yield* Fiber.join(holder);
        unsubscribeHolder();
        yield* TestClock.adjust("100 millis");
        yield* Fiber.join(writing);
        phase = "recovered";
        yield* Deferred.succeed(releaseLateWitness, undefined);
        yield* TestClock.adjust("3 minutes");
        yield* Deferred.await(recoveredPollCompleted);
        const metadata = yield* readIdleInspectionMetadata(manager);
        const processIds = [...ownedProcessIds];
        yield* Deferred.succeed(releaseRecoveredWitness, undefined);
        yield* manager.closeIdle(terminal);
        yield* TestClock.adjust("1 millis");
        const metadataAfterCleanup = yield* readIdleInspectionMetadata(manager);
        const killSignals = [...process.killSignals];
        if (!process.killed) yield* exitSnapshotTestProcesses(manager, ptyAdapter, [terminal]);
        expect(writesWhileQueued).toEqual([]);
        expect(process.writes).toEqual(["noop\r"]);
        expect(processIds).toEqual(active ? [process.pid] : []);
        expect(metadata).toEqual([
          expect.objectContaining({
            pid: process.pid,
            status: "running",
            hasRunningSubprocess: active,
            ...(active ? { label: nextName } : {}),
          }),
        ]);
        expect(metadataAfterCleanup).toEqual(active ? metadata : []);
        if (active) expect(killSignals).toEqual([]);
        else expect(killSignals).toContain("SIGTERM");
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(
    (["native", "fallback"] as const).flatMap((source) =>
      [
        { startupName: "my-shell", configuredName: "my-shell" },
        { startupName: "bash", configuredName: "my-shell" },
        { startupName: "bash", configuredName: "bash" },
      ].flatMap(({ startupName, configuredName }) =>
        ([true, false] as const).map((resolves) => ({
          source,
          startupName,
          configuredName,
          resolves,
        })),
      ),
    ),
  )(
    "settles $source wrapper identity from $startupName configured as $configuredName before forwarding when resolved=$resolves",
    ({ source, startupName, configuredName, resolves }) =>
      Effect.gen(function* () {
        const firstSampleStarted = yield* Deferred.make<void>();
        const releaseFirstSample = yield* Deferred.make<void>();
        const releaseUnsettledSample = yield* Deferred.make<void>();
        const firstPollCompleted = yield* Deferred.make<void>();
        const releaseFirstPollWitness = yield* Deferred.make<void>();
        const ptyAdapter = new FakePtyAdapter();
        let phase: "capture" | "poll" | "exec" = "capture";
        let captureSamples = 0;
        let pollSamples = 0;
        let rootName: string = startupName;
        let ownedProcessIds: ReadonlyArray<number> = [];
        const processTable = Effect.gen(function* () {
          const name = rootName;
          if (phase === "capture") {
            captureSamples += 1;
            if (captureSamples === 1) {
              // This table was taken while the configured wrapper or its
              // interpreter was still the root, before the real shell began.
              yield* Deferred.succeed(firstSampleStarted, undefined);
              yield* Deferred.await(releaseFirstSample);
            } else if (!resolves) {
              yield* Deferred.await(releaseUnsettledSample);
            }
          } else if (phase === "poll" && ++pollSamples === 2) {
            yield* Deferred.succeed(firstPollCompleted, undefined);
            yield* Deferred.await(releaseFirstPollWitness);
          }
          return [{ pid: 9000, ppid: 1, name }];
        });
        const { manager } = yield* createSnapshotBoundaryManager(source, ptyAdapter, processTable, {
          shellResolver: () => `/opt/tools/${configuredName}`,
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
        const writing = yield* manager
          .write({ ...terminal, data: "noop\r" })
          .pipe(Effect.forkScoped({ startImmediately: true }));
        yield* Deferred.await(firstSampleStarted);
        const writesBeforeSample = [...process.writes];
        if (resolves) rootName = "zsh";
        yield* Deferred.succeed(releaseFirstSample, undefined);
        // Exercise the real typing deadline. An unsettled confirmation must
        // not hold input longer, or freeze a wrapper as the permanent shell.
        yield* TestClock.adjust("100 millis");
        yield* Fiber.join(writing);
        phase = "poll";
        yield* Deferred.succeed(releaseUnsettledSample, undefined);
        yield* TestClock.adjust("3 minutes");
        yield* Deferred.await(firstPollCompleted);
        const initialMetadata = yield* readIdleInspectionMetadata(manager);
        const initialOwnership = [...ownedProcessIds];
        yield* Deferred.succeed(releaseFirstPollWitness, undefined);
        yield* manager.closeIdle(terminal);
        yield* TestClock.adjust("1 millis");
        const initialKillSignals = [...process.killSignals];
        const metadataAfterInitialCleanup = yield* readIdleInspectionMetadata(manager);
        let execMetadata = metadataAfterInitialCleanup;
        let execOwnership: ReadonlyArray<number> = [];
        if (!resolves && !process.killed) {
          // A later childless exec is evidence of activity, never a new shell
          // identity learned after the first bytes were forwarded.
          phase = "exec";
          rootName = "node";
          yield* TestClock.adjust("3 minutes");
          execMetadata = yield* manager.refreshMetadata;
          execOwnership = [...ownedProcessIds];
          yield* manager.closeIdle(terminal);
        }
        const finalKillSignals = [...process.killSignals];
        if (!process.killed) yield* exitSnapshotTestProcesses(manager, ptyAdapter, [terminal]);
        expect(writesBeforeSample).toEqual([]);
        expect(process.writes).toEqual(["noop\r"]);
        expect(initialOwnership).toEqual(resolves ? [] : [process.pid]);
        expect(initialMetadata).toEqual([
          expect.objectContaining({
            pid: process.pid,
            status: "running",
            hasRunningSubprocess: !resolves,
            ...(!resolves ? { label: startupName } : {}),
          }),
        ]);
        if (resolves) {
          expect(initialKillSignals).toContain("SIGTERM");
          expect(metadataAfterInitialCleanup).toEqual([]);
        } else {
          expect(initialKillSignals).toEqual([]);
          expect(metadataAfterInitialCleanup).toEqual(initialMetadata);
          expect(execOwnership).toEqual([process.pid]);
          expect(execMetadata).toEqual([
            expect.objectContaining({
              pid: process.pid,
              status: "running",
              hasRunningSubprocess: true,
              label: "node",
            }),
          ]);
          expect(finalKillSignals).toEqual([]);
        }
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("closes an idle shell started through a differently named wrapper", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5, {
        shellResolver: () => "/opt/tools/my-shell",
        processTable: Effect.succeed([{ pid: 9000, ppid: 1, name: "zsh" }]),
      }).pipe(Effect.provide(layerWithHostPlatform("linux")));
      yield* manager.open(openInput());
      expect((yield* manager.refreshMetadata)[0]?.hasRunningSubprocess).toBe(false);
      yield* manager.closeIdle({ threadId: "thread-1" });
      expect(ptyAdapter.processes[0]?.killed).toBe(true);
    }),
  );
});
