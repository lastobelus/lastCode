import { OPEN_DOCKET_RPC_METHODS, WsRpcGroup } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as OpenDocket from "./OpenDocket.ts";

export const layer = Layer.unwrap(
  Effect.map(OpenDocket.OpenDocket, (docket) =>
    Layer.mergeAll(
      WsRpcGroup.toLayerHandler(OPEN_DOCKET_RPC_METHODS.subscribe, ({ threadId }) =>
        docket.subscribe(threadId),
      ),
      WsRpcGroup.toLayerHandler(OPEN_DOCKET_RPC_METHODS.history, ({ threadId }) =>
        docket.listClosed(threadId),
      ),
      WsRpcGroup.toLayerHandler(OPEN_DOCKET_RPC_METHODS.origin, ({ askId }) =>
        docket.origin(askId),
      ),
      WsRpcGroup.toLayerHandler(OPEN_DOCKET_RPC_METHODS.act, (input) => docket.act(input)),
    ),
  ),
);
