import * as HostProcess from "@t3tools/shared/HostProcess";
import * as FfiRs from "ffi-rs";
import * as WindowsProcessTable from "../process/windowsProcessTable.ts";
import { DEFAULT_TERMINAL_ID } from "@t3tools/contracts/terminal";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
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

// Answers process-table queries after `queryDuration`, honoring the caller's
// timeout the way ProcessRunner's `timedOutResult` mode does.
const slowProcessTable = (
  platform: "linux" | "win32",
  queryDuration: Duration.Input,
  queries: Array<{ start: number; end?: number }>,
  started: ReadonlyArray<Deferred.Deferred<void>>,
): ProcessRunner.ProcessRunner["Service"] => ({
  run: (input) =>
    Effect.gen(function* () {
      const query: { start: number; end?: number } = { start: yield* Clock.currentTimeMillis };
      queries.push(query);
      const deferred = started[queries.length - 1];
      if (deferred) yield* Deferred.succeed(deferred, undefined);
      const completed = yield* Effect.sleep(queryDuration).pipe(
        Effect.timeoutOption(input.timeout ?? "1 hour"),
      );
      query.end = yield* Clock.currentTimeMillis;
      return {
        stdout: Option.isNone(completed)
          ? ""
          : platform === "win32"
            ? "100|9000|node.exe\n"
            : "  100  9000 node\n",
        stderr: "",
        code: Option.isSome(completed) ? ChildProcessSpawner.ExitCode(0) : null,
        timedOut: Option.isNone(completed),
        stdoutTruncated: false,
        stderrTruncated: false,
        stdoutInvalidUtf8: false,
        stderrInvalidUtf8: false,
      };
    }),
});

const createFallbackManager = (
  platform: "linux" | "win32",
  runner: ProcessRunner.ProcessRunner["Service"],
) =>
  createManager(5, {
    processTable: null,
    subprocessPollIntervalMs: 1_000,
    processKillGraceMs: 0,
  }).pipe(
    Effect.provideService(ProcessRunner.ProcessRunner, runner),
    Effect.provide(layerWithHostPlatform(platform)),
  );

const nativeWindowsHost = HostProcess.Platform.defaultValue() === "win32";

terminalManagerTests("TerminalManager subprocess activity", (it) => {
  it.effect.skipIf(!nativeWindowsHost)(
    "reads the Windows process table via FFI without spawning PowerShell",
    () =>
      Effect.gen(function* () {
        const processes = yield* WindowsProcessTable.readWindowsProcessTableNative();
        expect(processes).not.toBeNull();
        const self = processes!.find((entry) => entry.pid === process.pid);
        expect(self).toBeDefined();
        expect(self?.ppid).toBe(process.ppid);
        expect(self?.name.toLowerCase()).toBe(process.execPath.split(/[\\/]/).pop()!.toLowerCase());

        let runnerCalls = 0;
        const { manager } = yield* createManager(5, {
          processTable: null,
          ptyAdapter: new FakePtyAdapter("sync", process.ppid),
          subprocessPollIntervalMs: 60_000,
        }).pipe(
          Effect.provideService(ProcessRunner.ProcessRunner, {
            run: () =>
              Effect.sync(() => {
                runnerCalls += 1;
                throw new Error("native FFI is available; PowerShell must not run");
              }),
          }),
          Effect.provide(layerWithHostPlatform("win32")),
        );
        yield* manager.open(openInput());
        // `process.pid` is a live child of `process.ppid`, so native enumeration must detect it.
        expect(yield* manager.hasActiveSubprocess({ threadId: "thread-1" })).toBe(true);
        expect(runnerCalls).toBe(0);
        yield* manager.close({ threadId: "thread-1" });
      }),
  );

  it.effect("falls back to PowerShell when the native Windows process walk fails midway", () =>
    Effect.gen(function* () {
      // The walk yields the shell, then fails with ERROR_ACCESS_DENIED before reaching its child.
      function fakeLoad<
        T extends FfiRs.FieldType,
        E = undefined,
        R extends boolean | undefined = undefined,
      >(call: FfiRs.FFIParams<T, E, R>): ReturnType<typeof FfiRs.load<T, E, R>>;
      function fakeLoad(
        call: FfiRs.FFIParams<FfiRs.FieldType, boolean | undefined, boolean | undefined>,
      ): bigint | number | { value: number; errnoCode: number; errnoMessage: string } {
        const result = (value: number, errnoCode: number) =>
          call.errno ? { value, errnoCode, errnoMessage: "" } : value;
        if (call.funcName === "CreateToolhelp32Snapshot") return 1n;
        if (call.funcName === "Process32FirstW") {
          const entry = call.paramsValue[1];
          if (Buffer.isBuffer(entry)) {
            entry.writeUInt32LE(9000, 8);
            entry.writeUInt32LE(1, 32);
            entry.write("pwsh.exe\0", 44, "utf16le");
          }
          return result(1, 0);
        }
        if (call.funcName === "Process32NextW") return result(0, 5);
        return 1;
      }
      const binding: typeof FfiRs = { ...FfiRs, load: fakeLoad };
      let runnerCalls = 0;
      const { manager } = yield* createManager(5, {
        processTable: null,
        subprocessPollIntervalMs: 60_000,
      }).pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, {
          run: () =>
            Effect.sync(() => {
              runnerCalls += 1;
              return {
                stdout: "100|9000|node.exe\n",
                stderr: "",
                code: ChildProcessSpawner.ExitCode(0),
                timedOut: false,
                stdoutTruncated: false,
                stderrTruncated: false,
                stdoutInvalidUtf8: false,
                stderrInvalidUtf8: false,
              };
            }),
        }),
        Effect.provide(layerWithHostPlatform("win32")),
      );
      yield* manager.open(openInput());
      // The process table is read in the caller's context, as in production.
      const busy = yield* manager
        .hasActiveSubprocess({ threadId: "thread-1" })
        .pipe(
          Effect.provideService(WindowsProcessTable.NativeBinding, binding),
          Effect.provideService(HostProcess.Architecture, "x64"),
          Effect.provide(layerWithHostPlatform("win32")),
        );
      expect(busy).toBe(true);
      expect(runnerCalls).toBe(1);
      yield* manager.close({ threadId: "thread-1" });
    }),
  );

  it.effect("reports whether any terminal session for a thread has an active subprocess", () =>
    Effect.gen(function* () {
      const { manager } = yield* createManager(5, {
        processTable: Effect.succeed([
          { pid: 9000, ppid: 1, name: "zsh" },
          { pid: 100, ppid: 9000, name: "zsh" },
          { pid: 9001, ppid: 1, name: "zsh" },
          { pid: 200, ppid: 9001, name: "node" },
          { pid: 9002, ppid: 1, name: "zsh" },
          { pid: 300, ppid: 9002, name: "node" },
        ]),
      }).pipe(Effect.provide(layerWithHostPlatform("linux")));
      yield* manager.open(openInput({ terminalId: "idle", threadId: "thread-idle" }));
      yield* manager.open(openInput({ terminalId: "dev-server", threadId: "thread-active" }));
      yield* manager.open(
        openInput({ terminalId: "managed-dev", threadId: "thread-managed", stopOnSettle: true }),
      );

      expect(yield* manager.hasActiveSubprocess({ threadId: "thread-none" })).toBe(false);
      expect(yield* manager.hasActiveSubprocess({ threadId: "thread-managed" })).toBe(false);
      expect(yield* manager.hasActiveSubprocess({ threadId: "thread-idle" })).toBe(false);
      expect(yield* manager.hasActiveSubprocess({ threadId: "thread-active" })).toBe(true);
    }),
  );

  it.effect("backs off polling a steady command and still sees it exit within five seconds", () =>
    Effect.gen(function* () {
      const shell = { pid: 9000, ppid: 1, name: "zsh" };
      let table = [shell, { pid: 200, ppid: 9000, name: "node" }];
      let queries = 0;
      const { manager, ptyAdapter, getEvents } = yield* createManager(5, {
        subprocessPollIntervalMs: 1_000,
        processKillGraceMs: 0,
        processTable: Effect.sync(() => {
          queries += 1;
          return table;
        }),
      }).pipe(Effect.provide(layerWithHostPlatform("linux")));
      const activity = Effect.map(getEvents, (events) =>
        events.flatMap((event) =>
          event.type === "activity" ? [event.hasRunningSubprocess ? event.label : null] : [],
        ),
      );
      yield* manager.open(openInput());

      yield* TestClock.adjust("10 minutes");
      expect(yield* activity).toEqual(["node"]);
      expect(queries).toBeGreaterThanOrEqual(115);
      expect(queries).toBeLessThanOrEqual(125);

      table = [...table, { pid: 201, ppid: 200, name: "esbuild" }];
      ptyAdapter.processes[0]!.emitData("rebuilt\r\n");
      queries = 0;
      yield* TestClock.adjust("1 second");
      expect(queries).toBe(1);

      yield* TestClock.adjust("1 minute");
      table = [shell];
      yield* TestClock.adjust("5 seconds");
      expect(yield* activity).toEqual(["node", null]);
      yield* manager.close({ threadId: "thread-1" });
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("keeps Windows root detection based on child processes", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5, {
        shellResolver: () => "pwsh.exe",
        subprocessPollIntervalMs: 60_000,
        processTable: Effect.succeed([
          { pid: 9000, ppid: 1, name: "node.exe" },
          { pid: 9001, ppid: 1, name: "pwsh.exe" },
          { pid: 100, ppid: 9001, name: "node.exe" },
        ]),
      }).pipe(Effect.provide(layerWithHostPlatform("win32")));
      yield* manager.open(openInput({ terminalId: "root" }));
      yield* manager.open(openInput({ terminalId: "child" }));

      yield* manager.closeIdle({ threadId: "thread-1" });

      expect(ptyAdapter.processes.map((process) => process.killed)).toEqual([true, false]);
    }),
  );
});

terminalManagerTests("TerminalManager process-table query timeouts", (it) => {
  it.effect.each([
    ["linux", 1_000],
    ["win32", 1_500],
  ] as const)(
    "bounds closeIdle's %s query so other operations on the thread still run",
    ([platform, budgetMs]) =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const queries: Array<{ start: number; end?: number }> = [];
        const { manager, ptyAdapter } = yield* createFallbackManager(
          platform,
          slowProcessTable(platform, "1 day", queries, [started]),
        );
        yield* manager.open(openInput());

        const closing = yield* manager
          .closeIdle({ threadId: "thread-1" })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(started);
        const resizing = yield* manager
          .resize({ threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID, cols: 80, rows: 30 })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* TestClock.adjust(Duration.millis(budgetMs));

        expect(closing.pollUnsafe()).toBeDefined();
        expect(resizing.pollUnsafe()).toBeDefined();
        expect(queries[0]!.end! - queries[0]!.start).toBe(budgetMs);
        expect(ptyAdapter.processes[0]!.resizeCalls).toEqual([{ cols: 80, rows: 30 }]);
        expect(ptyAdapter.processes[0]!.killed).toBe(false);
        yield* manager.close({ threadId: "thread-1" });
      }).pipe(Effect.provide(TestClock.layer())),
  );
});
