import { AuthOrchestrationReadScope, sessionGrantsScope } from "@t3tools/contracts/auth";
import {
  OPEN_DOCKET_RPC_METHODS,
  type LastCodeOpenDocketAskId,
  type LastCodeOpenDocketListedAsk,
  type LastCodeOpenDocketOrigin,
  type LastCodeOpenDocketReadyUpdate,
  type LastCodeOpenDocketSummary,
} from "@t3tools/contracts/lastcodeOpenDocket";
import type { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { parseScopedThreadKey, scopedThreadKey } from "../environment/index.ts";
import { request, subscribe, subscribeDynamicWithSession } from "../rpc/client.ts";
import type { RpcSession } from "../rpc/session.ts";
import type { ThreadStructureVisibleTurnItem } from "./models.ts";
import {
  createEnvironmentQueryAtomFamily,
  createEnvironmentCommand,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
  createEnvironmentSubscriptionAtomFamily,
  environmentConnectionAtom,
} from "./runtime.ts";
import { createEnvironmentSessionAtoms } from "./session.ts";

type ReadyCounts = ReadonlyMap<ThreadId, number>;

function applyReadyUpdate(previous: ReadyCounts | null, update: LastCodeOpenDocketReadyUpdate) {
  if (update._tag === "snapshot") {
    return new Map(update.entries.map(({ threadId, readyCount }) => [threadId, readyCount]));
  }
  if (previous === null || (previous.get(update.threadId) ?? 0) === update.readyCount)
    return previous;
  const next = new Map(previous);
  if (update.readyCount === 0) next.delete(update.threadId);
  else next.set(update.threadId, update.readyCount);
  return next;
}

export function isAskReadyForOwner(
  ask: Pick<LastCodeOpenDocketListedAsk, "state" | "replyPending">,
) {
  return ask.state === "ready" && ask.replyPending !== true;
}

export function createOpenDocketAtoms<R, E>(runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>) {
  const session = createEnvironmentSessionAtoms(runtime);
  const readyStream = createEnvironmentSubscriptionAtomFamily(runtime, {
    label: "open-asks:ready",
    idleTtlMs: 0,
    subscribe: (_input: Record<string, never>) =>
      subscribeDynamicWithSession(OPEN_DOCKET_RPC_METHODS.subscribeReady, () =>
        Effect.succeed({}),
      ).pipe(
        Stream.scan(
          (): { readonly session: RpcSession | null; readonly counts: ReadyCounts | null } => ({
            session: null,
            counts: null,
          }),
          (previous, [session, update]) => ({
            session,
            counts: applyReadyUpdate(previous.session === session ? previous.counts : null, update),
          }),
        ),
      ),
  });
  const ready = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const access = get(session.sessionStateAtom(environmentId));
      if (
        !AsyncResult.isSuccess(access) ||
        !sessionGrantsScope(access.value, AuthOrchestrationReadScope)
      )
        return null;
      const connection = AsyncResult.getOrElse(
        get(environmentConnectionAtom(runtime, environmentId)),
        () => null,
      );
      if (connection?.[0].phase !== "connected" || Option.isNone(connection[1])) return null;
      const result = get(readyStream({ environmentId, input: {} }));
      return AsyncResult.isSuccess(result) && result.value.session === connection[1].value
        ? result.value.counts
        : null;
    }).pipe(Atom.setIdleTTL(0)),
  );
  const readyCount = Atom.family((key: string) =>
    Atom.make((get) => {
      const ref = parseScopedThreadKey(key);
      if (ref === null) return null;
      const counts = get(ready(ref.environmentId));
      return counts === null ? null : (counts.get(ref.threadId) ?? 0);
    }).pipe(Atom.setIdleTTL(0)),
  );
  const open = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "open-asks:open",
    tag: OPEN_DOCKET_RPC_METHODS.subscribe,
    idleTtlMs: 0,
  });
  const readOpen = createEnvironmentCommand(runtime, {
    label: "open-asks:verify-reply",
    execute: (input: { threadId: ThreadId }) =>
      subscribe(OPEN_DOCKET_RPC_METHODS.subscribe, input).pipe(
        Stream.runHead,
        Effect.timeout("5 seconds"),
        Effect.map(Option.getOrNull),
      ),
  });
  const refreshOpen = createEnvironmentCommand(runtime, {
    label: "open-asks:refresh-after-reply",
    execute: (input: { threadId: ThreadId }, registry, environmentId) =>
      Effect.suspend(() => {
        const atom = open({ environmentId, input });
        const previous = Option.getOrNull(AsyncResult.value(registry.get(atom)));
        registry.refresh(atom);
        return AtomRegistry.toStream(registry, atom).pipe(
          // A refreshed subscription retains its previous value until its own snapshot arrives.
          Stream.filter(
            (result) =>
              result._tag === "Failure" || (result._tag === "Success" && result.value !== previous),
          ),
          Stream.mapEffect(AsyncResult.toExit),
          Stream.runHead,
          Effect.timeout("5 seconds"),
          Effect.map(Option.getOrNull),
        );
      }),
  });
  const history = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "open-asks:history",
    tag: OPEN_DOCKET_RPC_METHODS.history,
    idleTtlMs: 0,
    staleTimeMs: 0,
    refreshTrigger: ({ environmentId, input }) =>
      Atom.make((get) =>
        AsyncResult.value(get(open({ environmentId, input }))).pipe(
          Option.map((listing) => listing.historyRevision),
          Option.getOrNull,
        ),
      ),
  });
  const origin = createEnvironmentQueryAtomFamily(runtime, {
    label: "open-asks:origin",
    execute: ({ askId }: { askId: LastCodeOpenDocketAskId; historyRevision: string }) =>
      request(OPEN_DOCKET_RPC_METHODS.origin, { askId }),
    idleTtlMs: 0,
    refreshIntervalMs: 2_000,
    isFinal: (origin) => origin.response !== null || origin.missingResponse,
  });
  const act = createEnvironmentRpcCommand(runtime, {
    label: "open-asks:act",
    tag: OPEN_DOCKET_RPC_METHODS.act,
  });
  const sidebarOrigin = createEnvironmentQueryAtomFamily(runtime, {
    label: "open-asks:sidebar-reason",
    execute: ({ askId }: { askId: LastCodeOpenDocketAskId; version: number }) =>
      request(OPEN_DOCKET_RPC_METHODS.origin, { askId }),
    idleTtlMs: 0,
    staleTimeMs: Number.POSITIVE_INFINITY,
  });
  return {
    open,
    readOpen,
    refreshOpen,
    history,
    origin,
    sidebarOrigin,
    act,
    ready,
    readyCount: (thread: Parameters<typeof scopedThreadKey>[0]) =>
      readyCount(scopedThreadKey(thread)),
  };
}

const order = { ready: 0, waiting: 1, draft: 2, resolved: 3, done: 3, dismissed: 3, dropped: 3 };

export function orderOpenAsks<A extends LastCodeOpenDocketSummary>(asks: ReadonlyArray<A>) {
  return [...asks].sort(
    (a, b) =>
      order[a.state] - order[b.state] ||
      a.createdAt.localeCompare(b.createdAt) ||
      a.id.localeCompare(b.id),
  );
}

export const linkedRequestStatus = {
  pending: msg({ context: "linked request status" })`Pending`,
  answered: msg({ context: "linked request status" })`Answered`,
  expired: msg({ context: "linked request status" })`Expired`,
  cancelled: msg({ context: "linked request status" })`Cancelled`,
  unavailable: msg("Status unavailable"),
};

export const linkedRequestDecision = {
  accept: msg("Approved"),
  acceptForSession: msg("Allowed for this session"),
  acceptAlways: msg("Always allowed"),
  decline: msg("Declined"),
  cancel: msg({ context: "response to an approval request" })`Cancelled`,
};

export const openDocketExchangeCopy = {
  waitsOn: msg("Waiting for"),
  opened: msg("Turn where this ask was opened"),
  detected: msg("Earlier turn mentioning this ask"),
  turnStartedBy: msg("Turn started by"),
};

const triggerSenders = {
  owner: msg("Owner"),
  "child-callback": msg("Agent thread"),
  "scheduled-task": msg("Scheduled task"),
  system: msg("System"),
};

export function openDocketTriggerSender(trigger: NonNullable<LastCodeOpenDocketOrigin["trigger"]>) {
  return trigger.isChildThread ? msg("Child thread") : triggerSenders[trigger.sender];
}

export function openDocketResponseItem(
  items: ReadonlyArray<ThreadStructureVisibleTurnItem>,
  messageId: MessageId,
) {
  return items.find(
    ({ item }) => item.type === "assistant_message" && item.messageId === messageId,
  );
}
