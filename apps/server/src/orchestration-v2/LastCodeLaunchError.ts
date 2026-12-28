import { OrchestrationV2ThreadLaunchError } from "@t3tools/contracts/orchestrationV2";
import { UpdateDrainAdmissionError } from "@t3tools/contracts/updateDrain";
import * as Schema from "effect/Schema";
import { OrchestratorDispatchError, OrchestratorThreadAlreadyExistsError } from "./Orchestrator.ts";
import type { ThreadLaunchError } from "./ThreadLaunchService.ts";

const isDispatchError = Schema.is(OrchestratorDispatchError);
const isAdmissionError = Schema.is(UpdateDrainAdmissionError);
const isThreadAlreadyExists = Schema.is(OrchestratorThreadAlreadyExistsError);

export function toLaunchRpcError(error: ThreadLaunchError): OrchestrationV2ThreadLaunchError {
  const dispatch = error.cause;
  const admission =
    isDispatchError(dispatch) && isAdmissionError(dispatch.cause) ? dispatch.cause : undefined;

  return new OrchestrationV2ThreadLaunchError({
    commandId: error.commandId,
    projectId: error.projectId,
    message: admission?.message ?? "Failed to launch thread",
    cause: error,
    ...(admission === undefined ? {} : { reason: admission.reason }),
    ...(isThreadAlreadyExists(dispatch) ? { threadIdTaken: true as const } : {}),
  });
}
