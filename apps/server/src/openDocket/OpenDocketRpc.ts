import { OPEN_DOCKET_RPC_METHODS, OPEN_DOCKET_RPCS } from "@t3tools/contracts/lastcodeOpenDocket";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as RpcGroup from "effect/rpc/RpcGroup";
import { requireOpenDocket } from "./OpenDocket.ts";

export const group = RpcGroup.make(...OPEN_DOCKET_RPCS);

export const handlers = group.of({
  [OPEN_DOCKET_RPC_METHODS.subscribe]: ({ threadId }) =>
    Stream.unwrap(Effect.map(requireOpenDocket, (docket) => docket.subscribe(threadId))),
  [OPEN_DOCKET_RPC_METHODS.subscribeReady]: () =>
    Stream.unwrap(Effect.map(requireOpenDocket, (docket) => docket.subscribeReady())),
  [OPEN_DOCKET_RPC_METHODS.history]: ({ threadId }) =>
    Effect.flatMap(requireOpenDocket, (docket) => docket.listClosed(threadId)),
  [OPEN_DOCKET_RPC_METHODS.origin]: ({ askId }) =>
    Effect.flatMap(requireOpenDocket, (docket) => docket.origin(askId)),
  [OPEN_DOCKET_RPC_METHODS.act]: (input) =>
    Effect.flatMap(requireOpenDocket, (docket) => docket.act(input)),
});
