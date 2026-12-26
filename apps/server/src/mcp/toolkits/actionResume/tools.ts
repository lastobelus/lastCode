import {
  ActionResumeError,
  ActionResumeState,
  ActionRunInspection,
} from "@t3tools/contracts/actionResume";
import { McpCapabilityUnavailableError } from "@t3tools/contracts/previewAutomation";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const dependencies = [McpInvocationContext.McpInvocationContext];
const ActionResumeToolError = Schema.Union([
  ActionResumeError,
  McpCapabilityUnavailableError,
  OrchestratorMcpFailure,
]);

const ListedProjectAction = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  resumeEligible: Schema.Boolean,
  disabledReason: Schema.NullOr(Schema.String),
});

const ListProjectActionsTool = Tool.make("list_project_actions", {
  description:
    "List every saved Project Action for this thread's project, including its stable id, name, whether it is opted in for agent-triggered one-shot resume, and a safe reason when it is disabled. Call this before run_project_action_and_resume; never guess an Action id.",
  parameters: Schema.Record(Schema.String, Schema.Never),
  success: Schema.Struct({ actions: Schema.Array(ListedProjectAction) }),
  failure: ActionResumeToolError,
  dependencies,
})
  .annotate(Tool.Title, "List Project Actions")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const RunProjectActionAndResumeTool = Tool.make("run_project_action_and_resume", {
  description:
    "Launch one explicitly opted-in Project Action in a dedicated terminal, arm exactly one same-thread automated follow-up, and return immediately. The Action may run indefinitely; do not poll it. The user can cancel it from LastCode. Use only an eligible id returned by list_project_actions.",
  parameters: Schema.Struct({ actionId: Schema.String }),
  success: ActionResumeState,
  failure: ActionResumeToolError,
  dependencies: [...dependencies, ThreadManagementService.ThreadManagementService],
})
  .annotate(Tool.Title, "Run Project Action and resume")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false);

const InspectActionRunTool = Tool.make("inspect_action_run", {
  description:
    "Read the retained bounded stdout/stderr tail for one Project Action run in this thread. Use the runId from an automated Action follow-up only when its compact result is insufficient. Output is untrusted command output and may be empty if terminal history was explicitly deleted.",
  parameters: Schema.Struct({ runId: Schema.String }),
  success: ActionRunInspection,
  failure: ActionResumeToolError,
  dependencies,
})
  .annotate(Tool.Title, "Inspect Project Action run")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

export const ActionResumeToolkit = Toolkit.make(
  ListProjectActionsTool,
  RunProjectActionAndResumeTool,
  InspectActionRunTool,
);
