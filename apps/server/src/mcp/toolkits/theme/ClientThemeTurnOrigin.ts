import type { OrchestrationV2StoredEvent } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

export type RecordClientThemeTurnOrigin = (
  events: ReadonlyArray<OrchestrationV2StoredEvent>,
) => Effect.Effect<void>;

export class ClientThemeTurnOrigin extends Context.Reference<RecordClientThemeTurnOrigin>(
  "t3/mcp/toolkits/theme/ClientThemeTurnOrigin",
  { defaultValue: () => () => Effect.void },
) {}
