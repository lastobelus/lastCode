import {
  LastCodeOpenDocketAgentInput,
  LastCodeOpenDocketAgentResult,
  LastCodeOpenDocketError,
} from "@t3tools/contracts/lastcodeOpenDocket";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as OpenDocket from "../../../openDocket/OpenDocket.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { assertNotLinked } from "../../linkOrigin.ts";
import { readCaller } from "../../threadAccess.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";

const Ask = Tool.make("t3_ask", {
  description:
    "An ask is a decision or action the owner owes you. Open one for each your report names, before sending it; a quick question for their next reply can stay in chat. Update an ask when it changes or becomes actionable, and give a draft a state to keep it. For an approval pending in another thread, however you learn of it, open one blocking ask with requestThreadId set to that thread: the owner answers it from the ask, which closes when T3 Code confirms the answer. Resolve an ask when it is answered or no longer needed, or drop a draft you do not want.",
  parameters: LastCodeOpenDocketAgentInput,
  success: LastCodeOpenDocketAgentResult,
  failure: Schema.Union([LastCodeOpenDocketError, OrchestratorMcpFailure]),
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagement.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Record or change an open ask")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const toolkit = Toolkit.make(Ask);

export const layer = McpToolAccess.toLayer(toolkit, {
  t3_ask: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const invocation = yield* McpInvocationContext.requireThreadScope(scope, "t3_ask");
      const remoteLink =
        input.requestEnvironmentId !== undefined &&
        input.requestEnvironmentId !== scope.environmentId;
      if (input.requestThreadId != null || remoteLink) {
        const caller = yield* readCaller();
        if (remoteLink) yield* assertNotLinked(caller, "link a request in another environment");
      }
      const docket = yield* OpenDocket.requireOpenDocket;
      return yield* docket[input.action](invocation.thread, input);
    }),
  ),
});
