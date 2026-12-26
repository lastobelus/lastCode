import type { TerminalMetadataStreamEvent, TerminalOpenInput } from "@t3tools/contracts/terminal";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { expect } from "vite-plus/test";
import * as ProcessRunner from "../processRunner.ts";
import {
  type FakePtyAdapter,
  type CreateManagerOptions,
  type ManagerFixture,
  createManager,
  encodeUnknownJson,
  layerWithHostPlatform,
} from "./Manager.testkit.ts";

export const exitSnapshotTestProcesses = Effect.fnUntraced(function* (
  manager: ManagerFixture["manager"],
  ptyAdapter: FakePtyAdapter,
  terminals: ReadonlyArray<Pick<TerminalOpenInput, "threadId" | "terminalId">>,
) {
  const remainingTerminals = new Set(
    terminals.map(({ threadId, terminalId }) => encodeUnknownJson([threadId, terminalId])),
  );
  const exited = yield* Deferred.make<void>();
  const unsubscribe = yield* manager.subscribe((event) =>
    Effect.gen(function* () {
      if (event.type !== "exited") return;
      if (!remainingTerminals.delete(encodeUnknownJson([event.threadId, event.terminalId]))) return;
      if (remainingTerminals.size === 0) {
        yield* Deferred.succeed(exited, undefined);
      }
    }),
  );
  // Restarted processes have no live manager listener; wait for one exit
  // per current terminal rather than counting every historical fake process.
  for (const process of ptyAdapter.processes) process.emitExit({ exitCode: 0, signal: null });
  yield* Deferred.await(exited);
  unsubscribe();
});

export const createSnapshotBoundaryManager = (
  source: "native" | "fallback",
  ptyAdapter: FakePtyAdapter,
  processTable: NonNullable<CreateManagerOptions["processTable"]>,
  options: CreateManagerOptions = {},
) => {
  const processRunner: ProcessRunner.ProcessRunner["Service"] = {
    run: (input) =>
      processTable.pipe(
        Effect.map((entries) => {
          expect(input.args).toEqual(["-eo", "pid=,ppid=,comm="]);
          return {
            stdout: entries.map(({ pid, ppid, name }) => `${pid} ${ppid} ${name}`).join("\n"),
            stderr: "",
            code: ChildProcessSpawner.ExitCode(0),
            timedOut: false,
            stdoutTruncated: false,
            stderrTruncated: false,
            stdoutInvalidUtf8: false,
            stderrInvalidUtf8: false,
          };
        }),
      ),
  };
  return createManager(5, {
    ptyAdapter,
    shellResolver: () => "/opt/tools/my-shell",
    subprocessPollIntervalMs: 60_000,
    ...options,
    processTable: source === "native" ? processTable : null,
  }).pipe(
    Effect.provideService(ProcessRunner.ProcessRunner, processRunner),
    Effect.provide(layerWithHostPlatform("linux")),
  );
};

export const readIdleInspectionMetadata = Effect.fnUntraced(function* (
  manager: ManagerFixture["manager"],
) {
  const events: TerminalMetadataStreamEvent[] = [];
  const unsubscribe = yield* manager.subscribeMetadata((event) =>
    Effect.sync(() => {
      events.push(event);
    }),
  );
  unsubscribe();
  const initial = events[0];
  return initial?.type === "snapshot" ? initial.terminals : [];
});
