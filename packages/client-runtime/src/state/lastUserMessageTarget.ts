import type {
  OrchestrationV2LastUserMessageTarget,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { isLastUserMessageCandidate } from "@t3tools/shared/lastUserMessage";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as HttpClient from "effect/http/HttpClient";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { parseThreadKey, threadKey } from "./entities.ts";
import { followStreamInEnvironment } from "./environmentStreams.ts";
import {
  executeConnectedEnvironmentHttpRequest,
  withOrchestrationProtocolHeader,
} from "./environmentHttpAuth.ts";
import { getProjectionArrayReplacementIndex } from "./orchestrationV2Projection.ts";
import type { ThreadHistoryMeta } from "./threadHistoryMerge.ts";
import type { EnvironmentThreadState } from "./threadState.ts";

type Target = OrchestrationV2LastUserMessageTarget;
type Row = OrchestrationV2ThreadProjection["visibleTurnItems"][number];

function affectsTarget(row: Row | undefined): boolean {
  return row?.item.type === "user_message" || row?.item.type === "user_input_request";
}

/** undefined means that a missing interval prevents answering from the local rows. */
export function loadedLastUserMessage(
  projection: Pick<OrchestrationV2ThreadProjection, "visibleTurnItems" | "runtimeRequests">,
  history: Pick<ThreadHistoryMeta, "hasMoreHistory" | "gaps">,
): Target | null | undefined {
  const lastGap = history.gaps?.at(-1);
  const partial = history.hasMoreHistory || lastGap !== undefined;
  for (let index = projection.visibleTurnItems.length - 1; index >= 0; index -= 1) {
    const row = projection.visibleTurnItems[index]!;
    if (row.visibility !== "local") break;
    const item = row.item;
    if (lastGap !== undefined && item.ordinal < lastGap.ordinal) return undefined;
    if (item.type !== "user_message" || !isLastUserMessageCandidate(item)) continue;

    if (item.messageId.startsWith("async-answer:")) {
      const requestId = item.messageId.slice("async-answer:".length);
      const question = projection.visibleTurnItems.find(
        ({ item: request }) =>
          request.type === "user_input_request" && request.requestId === requestId,
      )?.item;
      const request = projection.runtimeRequests.find((request) => request.id === requestId);
      if (question?.type === "user_input_request" && question.runId === item.runId) {
        if (question.questionAnswer || (request?.status === "resolved" && request.answers)) {
          continue;
        }
      } else if (
        question === undefined &&
        partial &&
        item.runId !== null &&
        !projection.visibleTurnItems.some(
          ({ item: rowItem, visibility }) =>
            visibility === "local" &&
            (lastGap === undefined || rowItem.ordinal >= lastGap.ordinal) &&
            rowItem.type === "user_message" &&
            rowItem.runId === item.runId &&
            (rowItem.inputIntent === "turn_start" || rowItem.inputIntent === "queued_turn"),
        )
      ) {
        return undefined;
      }
    }
    return { messageId: item.messageId, sourceItemId: row.sourceItemId, ordinal: item.ordinal };
  }
  return partial ? undefined : null;
}

function sameTarget(left: Target | null | undefined, right: Target | null | undefined) {
  return (
    left === right ||
    (left != null &&
      right != null &&
      left.messageId === right.messageId &&
      left.sourceItemId === right.sourceItemId &&
      left.ordinal === right.ordinal)
  );
}

const readTarget = Effect.fn("LastUserMessageTarget.read")(function* (ref: ScopedThreadRef) {
  const httpClient = yield* Effect.serviceOption(HttpClient.HttpClient);
  if (Option.isNone(httpClient)) return null;
  const endpoint = { params: { threadId: ref.threadId } };
  return yield* executeConnectedEnvironmentHttpRequest({
    group: "orchestration",
    method: "GET",
    url: (urls) => urls.threadLastUserMessageTarget(endpoint),
    timeoutMs: 6_000,
    request: ({ client, headers }) =>
      client.threadLastUserMessageTarget({
        ...endpoint,
        headers: withOrchestrationProtocolHeader(headers),
      }),
  }).pipe(
    Effect.retry({
      times: 1,
      while: (error) =>
        error._tag === "RemoteEnvironmentAuthTimeoutError" ||
        error._tag === "RemoteEnvironmentAuthFetchError" ||
        error._tag === "EnvironmentInternalError" ||
        (error._tag === "RemoteEnvironmentAuthUndeclaredStatusError" &&
          (error.status === 502 || error.status === 503 || error.status === 504)),
    }),
    Effect.orElseSucceed(() => null),
    Effect.provideService(HttpClient.HttpClient, httpClient.value),
  );
});

function followTarget(ref: ScopedThreadRef, key: string) {
  return followStreamInEnvironment(
    ref.environmentId,
    Stream.unwrap(
      Effect.gen(function* () {
        const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
        return SubscriptionRef.changes(supervisor.session).pipe(
          Stream.map(Option.getOrNull),
          Stream.changes,
          Stream.switchMap((session) =>
            session === null
              ? Stream.succeed({ key, target: null })
              : Stream.concat(
                  Stream.succeed({ key, target: null }),
                  Stream.fromEffect(
                    readTarget(ref).pipe(Effect.map((target) => ({ key, target }))),
                  ),
                ),
          ),
        );
      }),
    ),
  );
}

export function createLastUserMessageTargetAtoms<R, E, StateError>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>,
  stateAtom: (
    ref: ScopedThreadRef,
  ) => Atom.Atom<AsyncResult.AsyncResult<EnvironmentThreadState, StateError>>,
) {
  const targets = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    const state = stateAtom(ref);
    const readState = (get: Atom.AtomContext) => Option.getOrNull(AsyncResult.value(get(state)));
    let previous: Pick<
      OrchestrationV2ThreadProjection,
      "visibleTurnItems" | "runtimeRequests"
    > | null = null;
    let previousHistory: ThreadHistoryMeta | undefined;
    let local: Target | null | undefined = null;
    const localAtom = Atom.make((get) => {
      const current = readState(get);
      const projection = current === null ? null : Option.getOrNull(current.data);
      if (projection === null || current === null || current.status === "deleted") {
        previous = null;
        local = null;
        return local;
      }
      if (
        projection.runtimeRequests === previous?.runtimeRequests &&
        current.history.hasMoreHistory === previousHistory?.hasMoreHistory &&
        current.history.gaps === previousHistory?.gaps
      ) {
        const before = previous.visibleTurnItems;
        const after = projection.visibleTurnItems;
        previous = projection;
        previousHistory = current.history;
        if (before === after) return local;
        const replaced = getProjectionArrayReplacementIndex(before, after);
        if (
          replaced !== undefined &&
          !affectsTarget(before[replaced]) &&
          !affectsTarget(after[replaced])
        ) {
          return local;
        }
      }
      previous = projection;
      previousHistory = current.history;
      const next = loadedLastUserMessage(projection, current.history);
      if (!sameTarget(local, next)) local = next;
      return local;
    });
    const lookupKey = Atom.make((get) => {
      if (get(localAtom) !== undefined) return null;
      const current = readState(get);
      if (current?.status !== "live" || Option.isNone(current.data)) return null;
      return JSON.stringify(
        current.data.value.runs.filter((run) => run.status === "rolled_back").map((run) => run.id),
      );
    });
    const remoteAtom = runtime.atom((get) => {
      const lookup = get(lookupKey);
      return lookup === null ? Stream.empty : followTarget(ref, lookup);
    });
    let published: Target | null = null;
    return Atom.make((get) => {
      const loaded = get(localAtom);
      const lookup = loaded === undefined ? get(lookupKey) : null;
      const remote = lookup === null ? null : Option.getOrNull(AsyncResult.value(get(remoteAtom)));
      const target = loaded ?? (remote !== null && remote.key === lookup ? remote.target : null);
      if (!sameTarget(published, target)) published = target;
      return published;
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`thread-last-user-message:${key}`));
  });
  return (ref: ScopedThreadRef) => targets(threadKey(ref));
}
