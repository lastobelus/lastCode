import * as Layer from "effect/Layer";

import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadRecovery from "../../../orchestration-v2/ThreadRecoveryService.ts";
import * as ThreadRecoveryRepair from "../../../orchestration-v2/ThreadRecoveryRepairService.ts";

export const layer = ThreadRecoveryRepair.layer.pipe(
  Layer.provideMerge(ThreadRecovery.layer.pipe(Layer.provide(ThreadCommandExecutor.layer))),
);
