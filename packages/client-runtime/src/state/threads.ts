import type {
  EnvironmentId as EnvironmentIdType,
  ThreadId as ThreadIdType,
} from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { parseThreadKey, threadKey } from "./entities.ts";
import * as EnvironmentThreads from "./environmentThreads.ts";
import type * as EnvironmentRegistry from "../connection/registry.ts";
import { createLastUserMessageTargetAtoms } from "./lastUserMessageTarget.ts";
import { EMPTY_ENVIRONMENT_THREAD_STATE } from "./threadState.ts";

export function createEnvironmentThreadStateAtoms<R, E>(
  runtime: Atom.AtomRuntime<
    EnvironmentThreads.EnvironmentThreads | EnvironmentRegistry.EnvironmentRegistry | R,
    E
  >,
  threadExistsAtom?: (ref: ScopedThreadRef) => Atom.Atom<boolean>,
) {
  const family = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    const exists = threadExistsAtom?.(ref);
    return runtime
      .atom(
        (get) =>
          Stream.unwrap(
            Effect.map(EnvironmentThreads.EnvironmentThreads, (threads) =>
              threads.changes(
                ref,
                exists === undefined
                  ? undefined
                  : {
                      threadCreated: AtomRegistry.toStream(get.registry, exists).pipe(
                        Stream.changes,
                        Stream.drop(1),
                        Stream.filter((present) => present),
                        Stream.map(() => undefined),
                      ),
                    },
              ),
            ),
          ),
        { initialValue: EMPTY_ENVIRONMENT_THREAD_STATE },
      )
      .pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-thread-state:${key}`));
  });

  const stateAtom = (environmentId: EnvironmentIdType, threadId: ThreadIdType) =>
    family(threadKey({ environmentId, threadId }));
  return {
    stateAtom,
    lastUserMessageTargetAtom: createLastUserMessageTargetAtoms(runtime, (ref) =>
      stateAtom(ref.environmentId, ref.threadId),
    ),
  };
}

export { threadErrorText } from "./environmentThreads.ts";
export * as EnvironmentThreads from "./environmentThreads.ts";
export * as ThreadCommandQueue from "./threadCommandQueue.ts";
export * as ThreadShellUpdates from "./threadShellUpdates.ts";
export * from "./archivedThreads.ts";
export * from "./checkpointDiff.ts";
export * as BoundedThreadSnapshotLoader from "./boundedThreadSnapshotHttp.ts";
export * as ThreadHistoryController from "./threadHistoryController.ts";
export type { ThreadHistoryLoadEarlierResult } from "./threadHistoryController.ts";
export * from "./threadHistoryAutoLoad.ts";
export * from "./threadHistoryMerge.ts";
export * from "./threadSnapshotHttp.ts";
export * from "./composerPathSearch.ts";
export * from "./threadCommands.ts";
export type { RepairThreadNotLoadedError } from "./threadShellAvailability.ts";
export * from "./threadFeedback.ts";
export * from "./threadDetail.ts";
export * from "./threadFamilies.ts";
export * from "./olderSettledThreads.ts";
export * from "./threadShell.ts";
export * from "./threadState.ts";
export * from "./threadTagFilter.ts";
export * from "./idleThreadPages.ts";
