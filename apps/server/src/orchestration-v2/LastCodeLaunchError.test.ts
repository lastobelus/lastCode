import { CommandId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationV2ThreadLaunchError } from "@t3tools/contracts/orchestrationV2";
import {
  UpdateDrainAdmissionError,
  UpdateDrainRequestId,
  UpdateDrainTargetVersion,
} from "@t3tools/contracts/updateDrain";
import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";
import { toLaunchRpcError } from "./LastCodeLaunchError.ts";
import { OrchestratorDispatchError } from "./Orchestrator.ts";
import { ThreadLaunchError } from "./ThreadLaunchService.ts";

const commandId = CommandId.make("launch");
const projectId = ProjectId.make("project");
const codec = Schema.toCodecJson(OrchestrationV2ThreadLaunchError);

function launchErrorOnWire(cause: unknown) {
  return Schema.encodeSync(codec)(
    toLaunchRpcError(
      new ThreadLaunchError({
        operation: "dispatch-message",
        commandId,
        projectId,
        cause: new OrchestratorDispatchError({ commandId, commandType: "message.dispatch", cause }),
      }),
    ),
  );
}

it("reports a pre-dispatch maintenance refusal over the launch RPC", () => {
  const refusal = new UpdateDrainAdmissionError({
    reason: "update_draining",
    requestId: UpdateDrainRequestId.make("maintenance"),
    targetVersion: UpdateDrainTargetVersion.make("tool-maintenance"),
    message: "Cannot start thread turn while LastCode is draining for update tool-maintenance.",
  });

  expect(launchErrorOnWire(refusal)).toMatchObject({
    _tag: "OrchestrationV2ThreadLaunchError",
    commandId,
    projectId,
    reason: "update_draining",
    message: refusal.message,
  });
  expect(launchErrorOnWire(new Error("The launch result could not be read."))).not.toHaveProperty(
    "reason",
  );
});
