import {
  OPEN_DOCKET_RPC_METHODS,
  type EnvironmentId,
  type LastCodeOpenDocketListedAsk,
  type LastCodeOpenDocketSummary,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import * as Option from "effect/Option";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { request } from "../rpc/client.ts";
import {
  createEnvironmentQueryAtomFamily,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

type OriginKey = Pick<LastCodeOpenDocketListedAsk, "id" | "version" | "notificationFailed">;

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
  const originQuery = createEnvironmentQueryAtomFamily(runtime, {
    label: "open-asks:origin",
    execute: ({ id }: OriginKey) => request(OPEN_DOCKET_RPC_METHODS.origin, { askId: id }),
    idleTtlMs: 0,
    refreshIntervalMs: 2_000,
    isFinal: (origin) => origin.response !== null || origin.missingResponse,
  });
  const act = createEnvironmentRpcCommand(runtime, {
    label: "open-asks:act",
    tag: OPEN_DOCKET_RPC_METHODS.act,
  });
  return {
    open,
    history,
    origin: ({ environmentId, ask }: { environmentId: EnvironmentId; ask: OriginKey }) =>
      originQuery({
        environmentId,
        input: { id: ask.id, version: ask.version, notificationFailed: ask.notificationFailed },
      }),
    act,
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
