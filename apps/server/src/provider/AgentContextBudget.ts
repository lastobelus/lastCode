import * as HomeWidgets from "../homeWidgets.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as PromptSnippets from "../promptSnippets/PromptSnippets.ts";
import { PreviewHosting } from "../preview/Hosting.ts";
import { ProjectStoreV2 } from "../orchestration-v2/ProjectStore.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { PullRequestSyncReactor } from "../orchestration-v2/PullRequestSyncReactor.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { McpProviderSessions } from "@t3tools/provider-core/server/McpProviderSessions";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as McpSchema from "effect/ai/McpSchema";
// oxlint-disable-next-line t3code/no-raw-mcp-registration -- Measurement only reads the registered tool list; it never serves requests.
import * as McpServer from "effect/ai/McpServer";

import { McpSignIn } from "../mcpApps/McpSignIn.ts";
import { WorkspaceFolders } from "../workspace/WorkspaceFolders.ts";
import { AssetSigner } from "../assets/AssetSigner.ts";
import { EnvironmentPause } from "../environment/EnvironmentPause.ts";
import { ThreadReadBroker } from "../mcp/ThreadReadBroker.ts";
import { ThreadRecoveryService } from "../orchestration-v2/ThreadRecoveryService.ts";
import { ThreadRecoveryRepairService } from "../orchestration-v2/ThreadRecoveryRepairService.ts";
import { PublishedDocumentPreview } from "../preview/PublishedDocumentPreview.ts";
import { HostResources } from "../resourceTelemetry/HostResources.ts";
import { TaskFolders } from "../workspace/TaskFolders.ts";
import { TerminalManager } from "../terminal/Manager.ts";
import { WorktreeSuspension } from "../workspace/WorktreeSuspension.ts";
import { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import { ServerConfig } from "../config.ts";
import { FeedbackStore } from "../feedback/FeedbackStore.ts";
import { DeviceService } from "../device/DeviceService.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { GitManager } from "../git/GitManager.ts";
import { GitWorkflowService } from "../git/GitWorkflowService.ts";
import { IssueService } from "../issue/IssueService.ts";
import { ThreadIssueService } from "../orchestration-v2/ThreadIssueService.ts";
import { LaunchNotices } from "../mcp/LaunchNoticeService.lastcode.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { PreviewAutomationBroker } from "../mcp/PreviewAutomationBroker.ts";
import {
  CLAUDE_PROVIDER,
  makeClaudeQueryOptions,
} from "../orchestration-v2/Adapters/ClaudeAdapter.ts";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import { ProviderAdapterRegistryV2 } from "../orchestration-v2/ProviderAdapterRegistry.ts";
import { ThreadLaunchService } from "../orchestration-v2/ThreadLaunchService.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadImportService from "../orchestration-v2/ThreadImportService.ts";
import * as ThreadViewers from "../orchestration-v2/ThreadViewers.ts";
import { ThreadSearch } from "../orchestration-v2/ThreadSearch.ts";
import * as HandoffImport from "../peer/handoff/HandoffImport.ts";
import * as ThreadHandoff from "../peer/handoff/ThreadHandoff.ts";
import { PeerForwarding } from "../peer/PeerForwarding.ts";
import { PeerLinkRequests } from "../peer/PeerLinkRequests.ts";
import { PeerLinks } from "../peer/PeerLinks.ts";
import { RemoteDelegation } from "../peer/RemoteDelegation.ts";
import { PreviewManager } from "../preview/Manager.ts";
import { PreviewBrowser } from "../preview/PreviewBrowser.ts";
import { ManagedProjectFolders } from "../project/ManagedProjectFolders.ts";
import { ProjectCloneTracker } from "../project/ProjectCloneTracker.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { ProjectSetupScriptRunner } from "../project/ProjectSetupScriptRunner.ts";
import { PullRequestReviewGuideService } from "../pullRequest/PullRequestReviewGuideService.ts";
import { PullRequestService } from "../pullRequest/PullRequestService.ts";
import { ScheduledTaskService } from "../scheduledTasks/ScheduledTaskService.ts";
import { SecretRequests } from "../secrets/SecretRequests.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { SourceControlRepositoryService } from "../sourceControl/SourceControlRepositoryService.ts";
import { GitVcsDriver } from "../vcs/GitVcsDriver.ts";
import { VcsStatusBroadcaster } from "../vcs/VcsStatusBroadcaster.ts";
import { AnalyticsService } from "../telemetry/AnalyticsService.ts";
import { Workflows } from "../workflows/Workflows.ts";
import { buildCodexAdditionalContext } from "./CodexDeveloperInstructions.ts";
import { DocumentText } from "./DocumentText.ts";
import { EnvironmentThemeService } from "../environmentTheme.ts";
import { ProviderRegistry } from "./ProviderRegistry.ts";
// Registration only stores tool definitions, so the handlers' services are never called.
const toolHandlerServices = Layer.mergeAll(
  Layer.mock(AssetSigner)({}),
  Layer.mock(HostResources)({}),
  Layer.mock(AnalyticsService)({}),
  Layer.mock(FeedbackStore)({}),
  Layer.mock(Workflows)({}),
  NodeSqliteClient.layer({ filename: ":memory:" }),
  Layer.mock(PromptSnippets.PromptSnippets)({}),
  Layer.mock(PreviewHosting)({}),
  Layer.mock(ProjectStoreV2)({}),
  Layer.mock(ProjectionStoreV2)({}),
  Layer.mock(PullRequestSyncReactor)({}),
  Layer.mock(EnvironmentPause)({}),
  Layer.mock(ThreadReadBroker)({
    forSession: () => ({ authorize: () => Effect.die("Registration only") }),
  }),
  Layer.mock(ThreadRecoveryService)({}),
  Layer.mock(ThreadRecoveryRepairService)({}),
  Layer.mock(PublishedDocumentPreview)({}),
  Layer.mock(McpSignIn)({}),
  Layer.mock(WorkspaceFolders)({}),
  Layer.mock(TaskFolders)({}),
  Layer.mock(TerminalManager)({}),
  Layer.mock(WorktreeSuspension)({}),
  Layer.mock(DeviceService)({}),
  Layer.mock(DocumentText)({}),
  Layer.mock(EnvironmentThemeService)({}),
  Layer.mock(HomeWidgets.HomeWidgetService)({}),
  Layer.mock(GitVcsDriver)({}),
  Layer.mock(GitManager)({}),
  Layer.mock(GitWorkflowService)({}),
  Layer.mock(IssueService)({}),
  Layer.mock(ThreadIssueService)({}),
  Layer.mock(ManagedProjectFolders)({ namedProjectsRoot: "" }),
  Layer.mock(McpProviderSessions)({}),
  Layer.mock(OrchestratorV2)({}),
  Layer.mock(LaunchNotices)({}),
  Layer.mock(PeerForwarding)({}),
  Layer.mock(PeerLinkRequests)({}),
  Layer.mock(PeerLinks)({}),
  Layer.mock(PreviewAutomationBroker)({}),
  Layer.mock(PreviewBrowser)({}),
  Layer.mock(PreviewManager)({}),
  Layer.mock(ProjectCloneTracker)({}),
  Layer.mock(ProjectService)({}),
  Layer.mock(ProjectSetupScriptRunner)({}),
  Layer.mock(ProviderAdapterRegistryV2)({}),
  Layer.mock(ProviderRegistry)({}),
  Layer.mock(PullRequestReviewGuideService)({}),
  Layer.mock(PullRequestService)({ pollsChecks: () => false }),
  Layer.mock(RemoteDelegation)({}),
  Layer.mock(ScheduledTaskService)({}),
  Layer.mock(SecretRequests)({}),
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-agent-context-budget-" }),
  Layer.mock(ServerEnvironment)({}),
  Layer.mock(ServerSecretStore)({}),
  Layer.mock(ServerSettingsService)({}),
  Layer.mock(SourceControlRepositoryService)({}),
  Layer.mock(ThreadLaunchService)({}),
  Layer.mock(ThreadImportService.ThreadImportService)({}),
  ThreadViewers.layer,
  Layer.mock(ThreadHandoff.ThreadHandoff)({}),
  Layer.mock(HandoffImport.HandoffImport)({}),
  Layer.mock(ThreadManagementService)({}),
  Layer.mock(ThreadSearch)({}),
  Layer.mock(VcsStatusBroadcaster)({}),
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const utf8Bytes = (text: string) => Buffer.byteLength(text, "utf8");

const claudeSystemAppend = () => {
  const { systemPrompt } = makeClaudeQueryOptions({
    modelSelection: {
      instanceId: ProviderInstanceId.make(CLAUDE_PROVIDER),
      model: "claude-opus-5-5",
    },
    nativeThreadId: "context-budget",
    resume: false,
    cwd: null,
    mcpServers: { "t3-code": { type: "http", url: "http://127.0.0.1/mcp" } },
    backgroundWaitEnabled: DEFAULT_SERVER_SETTINGS.lastcodeBackgroundWaitEnabled,
  });
  return typeof systemPrompt === "object" && "append" in systemPrompt ? systemPrompt.append : "";
};

const codexAdditionalContext = () =>
  Object.values(
    buildCodexAdditionalContext(
      { model: "gpt-6.1-sol", modelName: "GPT-6.1 Sol", reasoningEffort: "high" },
      {
        browser: true,
        device: true,
        backgroundWait: DEFAULT_SERVER_SETTINGS.lastcodeBackgroundWaitEnabled,
      },
    ),
  )
    .map((entry) => entry.value)
    .join("");

export const layerAdvertisedTools = McpHttpServer.layerTools.pipe(
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provide(toolHandlerServices),
);

export const measureAgentContextBudget = Effect.gen(function* () {
  const mcp = yield* McpServer.McpServer;
  const visible = mcp.tools.filter(
    ({ annotations }) =>
      Context.getOrUndefined(
        annotations,
        McpSchema.EnabledWhen,
      )?.({
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "t3-code", version: "0" },
      }) ?? true,
  );
  return {
    claudeSystemAppendBytes: utf8Bytes(claudeSystemAppend()),
    codexAdditionalContextBytes: utf8Bytes(codexAdditionalContext()),
    // The model sees these fields. outputSchema and annotations are protocol metadata.
    mcpToolListJsonBytes: utf8Bytes(
      // oxlint-disable-next-line effecttsgo/global-json-in-effect -- Measure the exact tool-list JSON serialization agents receive.
      JSON.stringify(
        visible.map(({ tool }) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
        })),
      ),
    ),
  };
}).pipe(
  Effect.provideService(McpInvocationContext.McpInvocationContext, {
    environmentId: EnvironmentId.make("context-budget"),
    thread: {
      threadId: ThreadId.make("context-budget"),
      providerSessionId: "context-budget",
      providerInstanceId: ProviderInstanceId.make(CLAUDE_PROVIDER),
    },
    client: undefined,
    issuedAt: 0,
    requestNamespace: "context-budget",
    capabilities: new Set<McpInvocationContext.McpCapability>([
      "orchestration",
      "preview",
      "worktree",
      "device",
      "pull-requests",
      "issues",
      "background-wait",
    ]),
  }),
  Effect.provide(layerAdvertisedTools),
);
