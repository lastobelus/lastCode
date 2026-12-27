import {
  ScheduledTaskId,
  TrimmedNonEmptyString,
  RuntimeRequestId,
  IsoDateTime,
  ThreadId,
  RunId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  CommandId,
} from "@t3tools/contracts/baseSchemas";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  OrchestrationV2ThreadForkSourcePoint,
  OrchestrationV2ContextTransfer,
  OrchestrationV2DispatchCommandResult,
  ThreadGroup,
  ThreadArchiveChildDisposition,
  OrchestrationV2ThreadPlacementResult,
} from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
  OrchestratorMcpModelSelection,
  clampedPositiveInt,
  OrchestratorMcpClientRequestId,
} from "@t3tools/contracts/orchestratorMcp";
import {
  RuntimeMode,
  ProviderInteractionMode,
  ProviderUserInputAnswers,
} from "@t3tools/contracts/providerPolicy";
import { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import {
  OrchestrationSearchThreadsInput,
  OrchestrationThreadSearchMatch,
} from "@t3tools/contracts/threadSearch";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as ThreadSearch from "../../../orchestration-v2/ThreadSearch.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../../../scheduledTasks/ScheduledTaskService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import {
  ThreadRecoveryInput,
  ThreadRecoveryResult,
  ThreadRepairResult,
} from "@t3tools/contracts/threadRecovery";
import * as ThreadRecovery from "../../../orchestration-v2/ThreadRecoveryService.ts";
import * as ThreadRecoveryRepair from "../../../orchestration-v2/ThreadRecoveryRepairService.ts";
import { ThreadArchiveTemporaryProjectSelection } from "@t3tools/contracts/threadArchive";
import * as LastCodeForkWorkspace from "./LastCodeForkWorkspace.ts";
import {
  ArchiveFamilyToolResult,
  ArchiveToolOperation,
  ArchiveToolSelectionInput,
} from "./LastCodeLinkedArchiveToolSchemas.ts";

const ThreadOrganizeTool = Tool.make("t3_thread_organize", {
  description:
    "Pin, snooze, settle, archive, restore, or mark a thread unread. promote releases ownership to make a top-level thread. If a delegated task still owes its result or holds a continuation, wait or cancel it first. return_to_owner restores ownership. Omit threadId for this thread. Omit snoozedUntil to snooze indefinitely. Settling this thread takes effect when your turn completes, returning settlesWhenTurnEnds=true; a turn that fails or is interrupted, or a queued message, leaves it active. Call t3_thread_archive_family first to decide archive readiness, who to ask, or whether they are available. Archiving a family requires childDisposition and its childThreadIds as expectedChildThreadIds. With archivePreview, set expectedArchiveThreadIds to preview threads excluding keptThreadIds. To include typed-in threads with user consent, exclude keptWithTypedInThreadIds instead, pass typedInThreadIds as includeTypedInThreadIds, and use archive_after_review or stop_and_archive. With user consent, pass each selected temporary project’s projectId and threadIds as expectedTemporaryProjects (requiresTypedIn only with typed-in consent). Deletion also removes their thread history, leaving folders on disk. Pass linkedArchiveSelection from preview. Include typed-in cohorts or stop linked work only with consent. archive_if_idle refuses active or unread family members; archive_after_review confirms unread replies but refuses newly active work; stop_and_archive confirms stopping active family members and archiving the selected family members. A plain self-archive can wait for your turn to end and returns archivesWhenTurnEnds=true. Otherwise, a childless active or unread thread also needs stop_and_archive or archive_after_review, respectively. archive with expectedArchiveCommandId retries only that exact failed attempt. unarchive restores an archived thread; with expectedArchiveCommandId it instead dismisses that exact failed archive on an active family, without stopping or restarting work. Failed participants resolve to the original owner and archive retries retain the observed failed attempt. This does not schedule a future action.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
    action: Schema.Literals([
      "pin",
      "unpin",
      "snooze",
      "unsnooze",
      "settle",
      "unsettle",
      "archive",
      "unarchive",
      "mark_unread",
      "promote",
      "return_to_owner",
    ]),
    snoozedUntil: Schema.optional(IsoDateTime),
    childDisposition: Schema.optional(ThreadArchiveChildDisposition),
    expectedChildThreadIds: Schema.optional(Schema.Array(ThreadId)),
    expectedArchiveThreadIds: Schema.optional(Schema.Array(ThreadId)),
    expectedTemporaryProjects: Schema.optional(
      Schema.Array(ThreadArchiveTemporaryProjectSelection),
    ),
    includeTypedInThreadIds: Schema.optional(Schema.Array(ThreadId)),
    linkedArchiveSelection: Schema.optional(ArchiveToolSelectionInput),
    expectedLinkedArchiveCommandId: Schema.optional(CommandId),
    expectedArchiveCommandId: Schema.optional(CommandId),
  }),
  success: Schema.Union([
    Schema.Struct({
      ...OrchestrationV2DispatchCommandResult.fields,
      ownerStateChecked: Schema.optional(Schema.Boolean),
      linkedArchiveOperations: Schema.optional(Schema.Array(ArchiveToolOperation)),
      linkedArchiveGuidance: Schema.optional(Schema.String),
    }),
    Schema.Struct({ settlesWhenTurnEnds: Schema.Literal(true) }),
    Schema.Struct({ archivesWhenTurnEnds: Schema.Literal(true) }),
  ]),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    SecureRandom.SecureRandom,
  ],
})
  .annotate(Tool.Title, "Organize a thread")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Destructive, true);

const commandTool = {
  success: OrchestrationV2DispatchCommandResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    SecureRandom.SecureRandom,
  ],
};
const ThreadGroupTool = Tool.make("t3_thread_group", {
  ...commandTool,
  description:
    "Move existing interactive threads under another thread, or clear their placement with groupedUnderThreadId:null. A moved thread's descendants move with it. Thread and parent must share this environment and project. Delegated children their task still owns, and provider-native children, cannot move. Moving changes placement only. Ownership and result routing stay the same. Up to 200 distinct threads, applied in order; the first rejection stops the batch and leaves later items not_attempted. Use a new clientRequestId per request and reuse it only to retry: accepted items return their original result instead of moving again. Each result gives previous and new placement, so you can move it back. List direct children with t3_thread_list underThreadId. For an empty group thread, use t3_thread_launch without message or create_threads without prompt. With Labs → Thread groups on, use action group or ungroup to put a thread in a related group or take it out. Omit `threadId` for this thread. The group action needs `group` {id, name, icon?}: threads that share an id form one group across projects and machines. Reuse a group by passing its id, name and icon exactly as `t3_thread_list` shows them, or use a new UUID and a short topic name. For a new group, set `icon` {kind: \"lucide\", name, color}: the Lucide name that best fits the work (any name on lucide.dev, such as credit-card, flask-conical or rocket) and a color other groups do not use. Changing a group's name or icon updates one thread: apply it to every member. To organize loose threads, list with `allProjects` and group only threads that have no group. A thread in another group needs `ungroup` first.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: Schema.optional(ProjectId),
    clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
    items: Schema.optional(
      Schema.Array(
        Schema.Struct({
          threadId: ThreadId,
          groupedUnderThreadId: Schema.NullOr(ThreadId),
        }),
      ).check(Schema.isMinLength(1), Schema.isMaxLength(200)),
    ),
    threadId: Schema.optional(ThreadId),
    action: Schema.optional(Schema.Literals(["group", "ungroup"])),
    group: Schema.optional(ThreadGroup),
  }).check(
    Schema.makeFilter((input) => {
      if (input.action !== undefined) {
        if (
          input.items !== undefined ||
          input.clientRequestId !== undefined ||
          input.projectId !== undefined
        )
          return "Group actions cannot include placement fields.";
      } else {
        if (input.threadId !== undefined || input.group !== undefined)
          return "Placement cannot include group action fields.";
        if (input.items === undefined || input.clientRequestId === undefined)
          return "Placement requires items and clientRequestId.";
      }
    }),
  ),
  success: Schema.Union([
    Schema.Struct({
      items: Schema.Array(OrchestrationV2ThreadPlacementResult),
      atomic: Schema.Literal(false),
    }),
    OrchestrationV2DispatchCommandResult,
  ]),
})
  .annotate(Tool.Title, "Group a thread")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Destructive, true);

const queueEntry = Schema.Struct({
  queuedRunId: RunId,
  text: Schema.String,
  truncated: Schema.Boolean,
});
const QUEUE_READ_ACTIONS = ["list", "read"] as const;
const QueueTool = Tool.make("t3_queue", {
  ...commandTool,
  description:
    "Manage a thread's queued messages. Omit `threadId` for this thread. list: send order, paged by `cursor` and `limit`. read: up to 16,000 chars of one. edit: replace its `text`; attachments stay. cancel. reorder: before `beforeRunId` (null: end). promote_to_steer: steer with it now. Writes fail after it leaves the queue.",
  parameters: Schema.Struct({
    action: Schema.Literals([
      ...QUEUE_READ_ACTIONS,
      "edit",
      "cancel",
      "reorder",
      "promote_to_steer",
    ]),
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
    queuedRunId: Schema.optional(RunId),
    text: Schema.optional(Schema.String.check(Schema.isMaxLength(100000))),
    beforeRunId: Schema.optional(Schema.NullOr(RunId)).annotateKey({ advertiseNull: true }),
    targetRunId: Schema.optional(RunId),
    cursor: Schema.optional(NonNegativeInt),
    limit: Schema.optional(clampedPositiveInt(100)),
  }),
  success: Schema.Union([
    Schema.Struct({ items: Schema.Array(queueEntry), nextCursor: Schema.NullOr(NonNegativeInt) }),
    queueEntry,
    OrchestrationV2DispatchCommandResult,
    Schema.Struct({ delivery: Schema.Literal("steered") }),
  ]),
}).annotate(Tool.Destructive, true);

const question = Schema.Struct({
  id: Schema.String,
  header: Schema.String,
  question: Schema.String,
  options: Schema.Array(
    Schema.Struct({
      label: Schema.String,
      description: Schema.String,
      value: Schema.optional(Schema.String),
      preview: Schema.optional(Schema.String),
    }),
  ),
  multiSelect: Schema.optional(Schema.Boolean),
  minSelections: Schema.optional(PositiveInt),
  allowCustomAnswer: Schema.optional(Schema.Boolean),
  initialAnswer: Schema.optional(Schema.String),
  required: Schema.optional(Schema.Boolean),
});
const PendingRequestTool = Tool.make("t3_pending_request", {
  ...commandTool,
  description:
    "Pending user questions in a thread. Omit `threadId` for this thread. list: their ids; approvals are not listed. read: one by `requestId`. respond: answer one with `answers`; this cannot approve a permission request.",
  parameters: Schema.Struct({
    action: Schema.Literals(["list", "read", "respond"]),
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
    requestId: Schema.optional(RuntimeRequestId),
    answers: Schema.optional(ProviderUserInputAnswers),
  }),
  success: Schema.Union([
    Schema.Struct({ requestIds: Schema.Array(RuntimeRequestId) }),
    Schema.Struct({ requestId: RuntimeRequestId, questions: Schema.Array(question) }),
    OrchestrationV2DispatchCommandResult,
  ]),
})
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

const ThreadArchiveFamilyTool = Tool.make("t3_thread_archive_family", {
  ...commandTool,
  description:
    "Inspect before deciding whether to stop or archive a family, who owns its work, or whether to ask them. Ask one consultationTargets owner without unavailableReason via t3_thread_send mode:'queue', never yourself or its work threads. Report unavailable owners. Answers grant no stop/archive authority. keptThreadIds stay open by default. Linked operations return retryArgs. Provider proof may repair exact ended turns; unknown work stays active. Omit threadId for this thread. Reinspect before archive; see t3_thread_organize.",
  parameters: Schema.Struct({ threadId: Schema.optional(ThreadId) }),
  success: ArchiveFamilyToolResult,
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false);

const threadConfiguration = Schema.Struct({
  threadId: ThreadId,
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
});
const ThreadConfigureTool = Tool.make("t3_thread_configure", {
  ...commandTool,
  description:
    "Read a thread's provider, model, and modes, or set its provider, model, and options with `modelSelection`. Omit `threadId` for this thread. Permission modes stay. Values from `orchestrator_capabilities`.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
    modelSelection: Schema.optional(OrchestratorMcpModelSelection),
  }),
  success: Schema.Union([threadConfiguration, OrchestrationV2DispatchCommandResult]),
  dependencies: [...commandTool.dependencies, ProviderRegistry.ProviderRegistry],
}).annotate(Tool.Destructive, true);

const ThreadTransferTool = Tool.make("t3_thread_transfer", {
  ...commandTool,
  description:
    "fork: idle copy from sourcePoint (latest stable by default), sharing checkout unless worktree is set. merge_back: copy to related targetThreadId. status: list transfers.",
  parameters: Schema.Struct({
    action: Schema.Literals(["fork", "merge_back", "status"]),
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
    sourcePoint: Schema.optional(OrchestrationV2ThreadForkSourcePoint),
    targetThreadId: Schema.optional(ThreadId),
    title: Schema.optional(TrimmedNonEmptyString),
    worktree: Schema.optional(LastCodeForkWorkspace.ForkWorktree),
  }),
  dependencies: [...commandTool.dependencies, ...LastCodeForkWorkspace.dependencies],
  success: Schema.Union([
    Schema.Struct({ sequence: NonNegativeInt, targetThreadId: ThreadId }),
    Schema.Struct({
      transfers: Schema.Array(
        Schema.Struct({
          id: OrchestrationV2ContextTransfer.fields.id,
          sourceThreadId: OrchestrationV2ContextTransfer.fields.sourceThreadId,
          targetThreadId: OrchestrationV2ContextTransfer.fields.targetThreadId,
          status: OrchestrationV2ContextTransfer.fields.status,
        }),
      ),
    }),
  ]),
}).annotate(Tool.Destructive, true);
const ThreadSearchTool = Tool.make("t3_thread_search", {
  ...commandTool,
  description:
    "Search active non-subagent threads by title, branch, PR, project, then messages. `projectId`: one project, else yours, else all outside a thread. Not exhaustive.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    ...OrchestrationSearchThreadsInput.fields,
    projectId: Schema.optional(ProjectId),
  }),
  success: Schema.Struct({
    currentThreadId: Schema.optional(Schema.NullOr(ThreadId)),
    matches: Schema.Array(
      Schema.Struct({
        threadId: OrchestrationThreadSearchMatch.fields.threadId,
        projectId: OrchestrationThreadSearchMatch.fields.projectId,
        title: Schema.String,
        link: Schema.optional(Schema.String),
        source: Schema.Literals(["title", "user", "assistant"]),
        snippet: Schema.optional(OrchestrationThreadSearchMatch.fields.snippet),
        messageCreatedAt: Schema.optional(OrchestrationThreadSearchMatch.fields.messageCreatedAt),
      }),
    ),
  }),
  dependencies: [...commandTool.dependencies, ThreadSearch.ThreadSearch],
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const ScheduledTaskRunTool = Tool.make("run_scheduled_task_now", {
  ...commandTool,
  description:
    "Run one scheduled task now. Needs a full-access or default caller. Returns its thread, or null if not started. Success means started, not finished.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    taskId: ScheduledTaskId,
  }),
  success: Schema.Struct({
    taskId: ScheduledTaskId,
    threadId: ScheduledTask.fields.threadId,
    link: Schema.optional(Schema.String),
    lastRunStatus: ScheduledTask.fields.lastRunStatus,
    lastRunQueued: ScheduledTask.fields.lastRunQueued,
    lastRunError: ScheduledTask.fields.lastRunError,
    runCount: NonNegativeInt,
    nextRunAt: ScheduledTask.fields.nextRunAt,
  }),
  dependencies: [...commandTool.dependencies, ScheduledTaskService.ScheduledTaskService],
})
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

const SubmitOutputTool = Tool.make("t3_submit_output", {
  ...commandTool,
  description:
    "Return this turn's result as data, when the message asked for one. `json`: JSON text matching the schema it gave. A rejection says what did not fit; fix it and call again.",
  // Stored on the run, which every client of the thread holds.
  parameters: Schema.Struct({ json: Schema.String.check(Schema.isMaxLength(200000)) }),
  success: Schema.Struct({ runId: RunId }),
})
  // It writes only the caller's own run, so a read-only or plan-mode agent can still answer.
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const ThreadRecoverTool = Tool.make("t3_thread_recover", {
  ...commandTool,
  description:
    "Check and reconcile a detected stale run using bounded deterministic recovery. Requires exact incident IDs from t3_thread_read. Does not restart completed work or launch an agent.",
  parameters: ThreadRecoveryInput,
  success: ThreadRecoveryResult,
  dependencies: [...commandTool.dependencies, ThreadRecovery.ThreadRecoveryService],
}).annotate(Tool.Destructive, true);
const ThreadRepairTool = Tool.make("t3_thread_repair", {
  ...commandTool,
  description:
    "Only after explicit user authorization: open an ordinary repair-agent thread for an incident whose deterministic recovery failed. Uses project default provider/model. Repeated calls return the same repair thread; never use automatically.",
  parameters: ThreadRecoveryInput,
  success: ThreadRepairResult,
  dependencies: [...commandTool.dependencies, ThreadRecoveryRepair.ThreadRecoveryRepairService],
})
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);
export const ThreadToolkit = Toolkit.make(
  ThreadGroupTool,
  ThreadRecoverTool,
  ThreadRepairTool,
  ScheduledTaskRunTool,
  ThreadSearchTool,
  ThreadArchiveFamilyTool,
  ThreadConfigureTool,
  ThreadTransferTool,
  ThreadOrganizeTool,
  PendingRequestTool,
  QueueTool,
  SubmitOutputTool,
);
