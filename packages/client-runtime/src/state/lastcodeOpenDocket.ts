import {
  OPEN_DOCKET_RPC_METHODS,
  type LastCodeOpenDocketAskId,
  type LastCodeOpenDocketOrigin,
  type LastCodeOpenDocketSummary,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import * as Option from "effect/Option";
import { msg } from "gt-i18n";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { request } from "../rpc/client.ts";
import {
  createEnvironmentQueryAtomFamily,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

export function createOpenDocketAtoms<R, E>(runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>) {
  const open = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "open-asks:open",
    tag: OPEN_DOCKET_RPC_METHODS.subscribe,
    idleTtlMs: 0,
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
  return { open, history, origin, act };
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
