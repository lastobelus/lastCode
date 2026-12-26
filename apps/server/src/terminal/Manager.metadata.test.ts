import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_TERMINAL_ID, type TerminalSummary } from "@t3tools/contracts/terminal";
import type { PtyExitEvent } from "@t3tools/shared/PtyAdapter";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { expect } from "vite-plus/test";
import * as ProcessRunner from "../processRunner.ts";
import { makeWithOptions, type TerminalManager } from "./Manager.ts";
import * as WorkspaceAcquisitionTestkit from "../workspace/WorkspaceAcquisition.testkit.ts";

const node = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
const services = Layer.mergeAll(node, ProcessRunner.layer.pipe(Layer.provide(node)));

const createManager = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const cwd = yield* fs.makeTempDirectoryScoped();
  const exitByPid = new Map<number, (event: PtyExitEvent) => void>();
  let nextPid = 9000;
  const manager = yield* makeWithOptions({
    logsDir: cwd,
    maxRetainedInactiveSessions: 2,
    processKillGraceMs: 0,
    ptyAdapter: {
      spawn: () =>
        Effect.sync(() => {
          const pid = nextPid++;
          const listeners = new Set<(event: PtyExitEvent) => void>();
          let exitEvent: PtyExitEvent | undefined;
          const emitExit = (event: PtyExitEvent) => {
            if (exitEvent) return;
            exitEvent = event;
            exitByPid.delete(pid);
            for (const listener of listeners) listener(event);
            listeners.clear();
          };
          exitByPid.set(pid, emitExit);
          return {
            pid,
            write: () => {},
            resize: () => {},
            kill: () => emitExit({ exitCode: 0, signal: null }),
            onData: () => () => {},
            onExit: (listener: (event: PtyExitEvent) => void) => {
              if (exitEvent) {
                listener(exitEvent);
                return () => {};
              }
              listeners.add(listener);
              return () => listeners.delete(listener);
            },
          };
        }),
    },
    foregroundProcessGroup: (pid) => Effect.succeed(pid),
  }).pipe(
    Effect.provideService(SpawnExecutableResolution, (command) => command),
    Effect.provide(WorkspaceAcquisitionTestkit.layer),
  );

  const input = (threadId: string) => ({
    cwd,
    threadId: ThreadId.make(threadId),
    terminalId: DEFAULT_TERMINAL_ID,
  });
  return { manager, input, exitByPid };
});

function subscribeToMetadata(
  manager: TerminalManager["Service"],
  handlers: {
    readonly snapshot?: (terminals: ReadonlyArray<TerminalSummary>) => Effect.Effect<void>;
    readonly upsert: (terminal: TerminalSummary) => Effect.Effect<void>;
    readonly remove: (threadId: string) => Effect.Effect<void>;
  },
) {
  return Effect.acquireRelease(
    manager.subscribeMetadata((event) => {
      switch (event.type) {
        case "snapshot":
          return handlers.snapshot?.(event.terminals) ?? Effect.void;
        case "upsert":
          return handlers.upsert(event.terminal);
        case "remove":
          return handlers.remove(event.threadId);
      }
    }),
    (unsubscribe) => Effect.sync(unsubscribe),
  );
}

it.layer(services, { excludeTestServices: true })("terminal metadata", (it) => {
  it.effect("recovers a stalled metadata feed with a snapshot and later changes", () =>
    Effect.gen(exerciseStalledMetadataFeed),
  );
});

function* exerciseStalledMetadataFeed() {
  const { manager, input } = yield* createManager;
  const initial = input("initial");
  const churn = input("churn");
  const marker = input("marker");
  const later = input("later");
  const stalled = yield* Deferred.make<void>();
  const resume = yield* Deferred.make<void>();
  const observed = yield* Deferred.make<void>();
  const afterSnapshot = yield* Deferred.make<void>();
  let snapshots = 0;
  let ids = new Set<string>();

  const receiveSnapshot = (terminals: ReadonlyArray<TerminalSummary>) =>
    Effect.gen(function* () {
      snapshots += 1;
      ids = new Set(terminals.map(({ threadId }) => threadId));
      if (!ids.has(marker.threadId)) return;
      yield* manager.close(initial).pipe(Effect.orDie);
      yield* manager.waitForThreadShutdown(initial.threadId).pipe(Effect.orDie);
      yield* manager.open(later).pipe(Effect.orDie);
      yield* Deferred.succeed(observed, undefined);
    });

  yield* subscribeToMetadata(manager, {
    snapshot: receiveSnapshot,
    remove: (threadId) =>
      Effect.sync(() => {
        ids.delete(threadId);
      }),
    upsert: ({ threadId }) =>
      Effect.gen(function* () {
        ids.add(threadId);
        if (threadId === initial.threadId) {
          yield* Deferred.succeed(stalled, undefined);
          yield* Deferred.await(resume);
        }
        if (threadId === marker.threadId) yield* Deferred.succeed(observed, undefined);
        if (threadId === later.threadId) yield* Deferred.succeed(afterSnapshot, undefined);
      }),
  });

  yield* manager.open(initial);
  yield* Deferred.await(stalled);
  for (let index = 0; index < 160; index += 1) {
    yield* manager.open(churn);
    yield* manager.close(churn);
  }
  yield* manager.open(marker);
  yield* Deferred.succeed(resume, undefined);
  yield* Deferred.await(observed);
  expect(snapshots).toBe(2);
  yield* Deferred.await(afterSnapshot);
  expect([...ids]).toEqual([marker.threadId, later.threadId]);
}
