import { assert } from "@effect/vitest";
import type { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as UpdateDrainAdmissionTestkit from "../updateDrain/UpdateDrainAdmission.testkit.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

export const layerDependencies = Layer.merge(
  UpdateDrainAdmissionTestkit.layerOpen,
  ProviderInstallationGate.layer,
);

export const archiveWithoutDrainingOutbox = Effect.fn("test.archiveWithoutDrainingOutbox")(
  function* (threadId: ThreadId, requestId: CommandId) {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({ type: "thread.archive", commandId: requestId, threadId });
    const threads = yield* ThreadManagementService.ThreadManagementService;
    // Finish the durable archive request while the fixture's checkpoint capture stays pending.
    yield* threads.executeArchive({ threadId, requestId });
    assert.isNotNull((yield* orchestrator.getThreadProjection(threadId)).thread.archivedAt);
  },
);
