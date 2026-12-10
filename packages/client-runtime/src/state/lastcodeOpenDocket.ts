import { OPEN_DOCKET_RPC_METHODS } from "@t3tools/contracts";
import type { Atom } from "effect/reactivity";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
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
  });
  const origin = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "open-asks:origin",
    tag: OPEN_DOCKET_RPC_METHODS.origin,
    idleTtlMs: 0,
    staleTimeMs: 0,
  });
  const act = createEnvironmentRpcCommand(runtime, {
    label: "open-asks:act",
    tag: OPEN_DOCKET_RPC_METHODS.act,
  });
  return { open, history, origin, act };
}
