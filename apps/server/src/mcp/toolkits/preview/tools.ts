import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  BrowserNavigationTarget,
  PreviewAutomationActInput,
  PreviewAutomationDialogInput,
  PreviewAutomationError,
  PreviewAutomationEvaluateInput,
  PreviewAutomationNavigateInput,
  PreviewAutomationOpenInput,
  PreviewAutomationRecordingArtifact,
  PreviewAutomationRecordingStatus,
  PreviewAutomationResizeInput,
  PreviewAutomationResizeResult,
  PreviewAutomationSelectResult,
  PreviewAutomationSetColorSchemeInput,
  PreviewAutomationSetColorSchemeResult,
  PreviewAutomationSnapshot,
  PreviewAutomationSnapshotMetadata,
  PreviewAutomationStatus,
  PreviewAutomationTabTargetInput,
  PreviewAutomationWaitForInput,
  PreviewAutomationMcpOpenInput,
  PreviewAutomationProfiles,
  PreviewAutomationPublishedDocumentError,
  PreviewAutomationUnavailableError,
} from "@t3tools/contracts/previewAutomation";
import { ToolActivityIcon } from "@t3tools/contracts/providerRuntime";
import * as Schema from "effect/Schema";
import * as FileSystem from "effect/FileSystem";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as PreviewAutomationBroker from "../../PreviewAutomationBroker.ts";
import * as ServerConfig from "../../../config.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import {
  PreviewHostingError,
  PreviewHostingLaunchInput,
  PreviewHostingLeaseSummary,
} from "@t3tools/contracts/previewHosting";
import * as PublishedDocumentPreview from "../../../preview/PublishedDocumentPreview.ts";
import * as PreviewHosting from "../../../preview/Hosting.ts";
import { PreviewRemoteUnavailableFailure } from "./errors.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  PreviewAutomationBroker.PreviewAutomationBroker,
];

/** What a browser action fails with, including the access gate's refusal. */
const PreviewToolFailure = Schema.Union([
  PreviewAutomationError,
  PreviewRemoteUnavailableFailure,
  OrchestratorMcpFailure,
]);

const presentationFields = { toolIcon: Schema.optional(ToolActivityIcon) };

const PreviewActionResult = Schema.Struct(presentationFields);

const browserTool = <T extends Tool.Any>(tool: T): T =>
  tool
    .annotate(Tool.OpenWorld, true)
    .annotate(Tool.Destructive, true)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients) as T;

const safeBrowserTool = <T extends Tool.Any>(tool: T): T =>
  tool
    .annotate(Tool.OpenWorld, true)
    .annotate(Tool.Destructive, false)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients) as T;

const readonlyBrowserTool = <T extends Tool.Any>(tool: T): T =>
  safeBrowserTool(tool).annotate(Tool.Readonly, true).annotate(Tool.Idempotent, true) as T;

const PreviewStatusTool = Tool.make("preview_status", {
  description:
    "Report tab state: owner, dialog, URL, title, loading, viewport, size, and actual profileId/profileName when supported. No tab (`tabId:null`): try `preview_open`. `tabs`: thread tabs; `profiles`: logins. Read any tab; act on yours or unclaimed tabs without human control.",
  parameters: PreviewAutomationTabTargetInput,
  success: PreviewAutomationStatus,
  failure: PreviewToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Get preview status")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

// `url` already covers websites, so open only adds the dev-server target.
const EnvironmentPortTarget = BrowserNavigationTarget.members[1];

const PreviewProfilesTool = Tool.make("preview_profiles", {
  description:
    "List existing browser profiles (id, name, kind) and the configured defaultProfileId on this agent session's desktop host. Names may repeat; select a stable ID when they do. Named profiles share their sign-in across environments on that desktop; Default and Incognito remain environment-local. This tool does not create profiles, change the default, or open a tab.",
  success: PreviewAutomationProfiles,
  failure: PreviewToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "List browser profiles")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const PreviewHostTool = Tool.make("preview_host", {
  description:
    "Prepare a retained thread-owned local web preview in a managed terminal. Provide the exact shell command, working directory, and local HTTP URL. The command can serve a development app or static HTML files. Use this before sharing the returned link. Processes sleep after 24 hours, but the saved setup and source remain until explicit stop, thread archive or deletion, or automatic workspace suspension. Opening the in-thread link restores a stopped server automatically for another run window. For isolated T3 dev QA, set browserAuth: t3-dev and retain a fixed T3CODE_DEV_AUTH_TOKEN in env; emit only the clean URL.",
  parameters: PreviewHostingLaunchInput,
  success: PreviewHostingLeaseSummary,
  failure: Schema.Union([
    PreviewHostingError,
    PreviewAutomationUnavailableError,
    OrchestratorMcpFailure,
  ]),
  dependencies: [...dependencies, PreviewHosting.PreviewHosting],
})
  .annotate(Tool.Title, "Host a local preview")
  .annotate(Tool.OpenWorld, true)
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const PreviewStopThreadTool = Tool.make("preview_stop_thread", {
  description:
    "Permanently cancel every managed preview lease and stop all app-managed terminal processes in this agent's own thread. Stopped previews cannot restart when their old links are opened. Ordinary terminal history is preserved, and other threads and agent providers are untouched.",
  success: PreviewActionResult,
  failure: Schema.Union([
    PreviewHostingError,
    PreviewAutomationUnavailableError,
    OrchestratorMcpFailure,
  ]),
  dependencies: [...dependencies, PreviewHosting.PreviewHosting],
})
  .annotate(Tool.Title, "Stop thread previews and processes")
  .annotate(Tool.OpenWorld, true)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const PreviewOpenTool = browserTool(
  Tool.make("preview_open", {
    description:
      "Initialize a collaborative browser tab and open its thread-bound inline preview by default. Pass purpose='user' with url or target to show the user a page they will use, such as a dashboard: it always creates a new tab, navigates it, then reveals it, and the user can interact at once. A user tab stays theirs; read it, but automate in a separate tab. purpose='user' cannot be combined with tabId, reuseExistingTab=true, open=false, or show=false. Omit purpose for automation. Use target:{kind:'published-document',path:'report.html'} to open an exact file already published by an assistant in this calling thread, through signed HTTP in the environment browser. This target cannot be combined with url or desktop hosting; attachments are not supported. Set open=false for background-only automation. Choose browserHost='environment' for QA of this environment's loopback apps: the page runs on the server and streams into the same Browser panel, defaulting to isolated Incognito storage; explicitly selecting Default uses persistent storage in that environment. Choose browserHost='desktop' for desktop sign-ins such as Logged in Developer. Omit browserHost to retain the existing hosting policy. Pass tabId to reuse a specific existing tab, set reuseExistingTab=false to create another tab, or omit both to use this agent session's current tab. To select an existing cookie jar without changing the default, use exactly one of profileName (exact unique name) or profileId from preview_profiles for desktop hosting, or Default/Incognito for environment hosting. Existing tabs retain their host and profile; a mismatch creates a new tab unless an exact tabId was supplied, which fails. Unknown or ambiguous profiles fail. Another agent session's tabs can be read but not operated. Parallel subagents must each open with reuseExistingTab=false and pass the returned tabId on every call. For a dev server, pass `target` instead of `url`.",
    parameters: PreviewAutomationOpenInput.mapFields(
      (fields) => ({
        ...fields,
        target: Schema.optional(
          Schema.Union([
            Schema.required(PreviewAutomationMcpOpenInput.fields.target),
            EnvironmentPortTarget,
          ]),
        ),
      }),
      { unsafePreserveChecks: true },
    ).check(
      Schema.makeFilter(
        (input) =>
          input.target?.kind !== "published-document" ||
          (input.url === undefined && input.browserHost !== "desktop") ||
          "A published-document target cannot be combined with url or desktop hosting.",
      ),
    ),
    success: PreviewAutomationStatus,
    failure: Schema.Union([PreviewToolFailure, PreviewAutomationPublishedDocumentError]),
    dependencies: [...dependencies, PublishedDocumentPreview.PublishedDocumentPreview],
  })
    .annotate(Tool.Title, "Open browser preview")
    .annotate(Tool.Destructive, false),
);

const PreviewDialogTool = browserTool(
  Tool.make("preview_dialog", {
    description:
      "Answer `preview_status` dialogs with `promptText` for prompts. HTTP sign-in is user-only. Dismiss it with its `authChallengeId`.",
    parameters: PreviewAutomationDialogInput,
    success: PreviewAutomationStatus,
    failure: PreviewToolFailure,
    dependencies,
  }).annotate(Tool.Title, "Resolve browser dialog"),
);

const PreviewNavigateTool = safeBrowserTool(
  Tool.make("preview_navigate", {
    description:
      "Navigate the chosen tab. Pass `url` for a website, or `target:{kind:'environment-port',port}` for a dev server. Exactly one of `url` and `target`.",
    parameters: PreviewAutomationNavigateInput,
    success: PreviewAutomationStatus,
    failure: PreviewToolFailure,
    dependencies,
  }).annotate(Tool.Title, "Navigate browser preview"),
);

const PreviewResizeTool = safeBrowserTool(
  Tool.make("preview_resize", {
    description:
      "Resize the chosen tab: {mode:'fill'}, {mode:'freeform',width,height}, or {mode:'preset',preset,orientation}. Changes CSS size only, not the user agent.",
    parameters: PreviewAutomationResizeInput,
    success: Schema.Struct({ ...PreviewAutomationResizeResult.fields, ...presentationFields }),
    failure: PreviewToolFailure,
    dependencies,
  })
    .annotate(Tool.Title, "Resize browser viewport")
    .annotate(Tool.Idempotent, true),
);

const PreviewSetAppearanceTool = safeBrowserTool(
  Tool.make("preview_set_appearance", {
    description:
      "Set `prefers-color-scheme` for the chosen tab: 'dark', 'light', or 'system' to clear the override.",
    parameters: PreviewAutomationSetColorSchemeInput,
    success: Schema.Struct({
      ...PreviewAutomationSetColorSchemeResult.fields,
      ...presentationFields,
    }),
    failure: PreviewToolFailure,
    dependencies,
  })
    .annotate(Tool.Title, "Set preview appearance")
    .annotate(Tool.Idempotent, true),
);

// Not read-only: save=true writes the screenshot to disk.
export const PreviewSnapshotTool = safeBrowserTool(
  Tool.make("preview_snapshot", {
    description:
      "Use it only when the current request asks for browser work, including checking an edit in the browser. Never use it unasked to verify your own edit, or to repeat a snapshot from an earlier turn. Works on a tab the user is driving. Returns page state, elements, diagnostics, and screenshot size when captured. Server tabs capture a screenshot only with `includeImage=true` or `save=true`. Target one element with `locator='aria-ref=<ref>'` from `accessibilityTree`, even in frames. Refs die on navigation, a new snapshot, or handoff. Text caps near 20 KB; on your own or an unclaimed tab, `preview_evaluate` reads more. To show a screenshot when asked: `save=true`, then embed ![alt](screenshotPath).",
    parameters: Schema.Struct({
      ...PreviewAutomationTabTargetInput.fields,
      includeImage: Schema.optional(
        Schema.Boolean.annotate({
          description: "Default false. True only to see the page.",
        }),
      ),
      save: Schema.optional(
        Schema.Boolean.annotate({
          description: "Write PNG, return `screenshotPath`.",
        }),
      ),
    }),
    success: Schema.Union([PreviewAutomationSnapshot, PreviewAutomationSnapshotMetadata]),
    failure: PreviewToolFailure,
    dependencies,
  }).annotate(Tool.Title, "Inspect browser page"),
);

const PreviewActTool = browserTool(
  Tool.make("preview_act", {
    description:
      "Act on the chosen tab. Target with `locator='aria-ref=<ref>'` from `preview_snapshot`; `x` and `y` go together. `timeoutMs` defaults to 15000. click: `button`, `clickCount` 1 to 3. type: literal `text`, `clear=true` replaces it. hover: shows menus or tooltips. select: `values` in one native <select>, by value or label; for a custom dropdown, click it open, then click the option. drag: `source` onto `target`. upload: absolute `paths` answer the file picker `preview_status` reports, [] cancels it, or a `locator` sets an <input type=file>. press: one `key`, such as 'Enter', with `modifiers`, to the focused element; click a field first to focus it. scroll: the tab, or one container with a locator; positive `deltaY` scrolls down, positive `deltaX` right.",
    parameters: PreviewAutomationActInput,
    success: Schema.Union([
      Schema.Struct({ ...PreviewAutomationSelectResult.fields, ...presentationFields }),
      PreviewActionResult,
    ]),
    failure: PreviewToolFailure,
    dependencies,
  }).annotate(Tool.Title, "Act in preview page"),
);

/** Wrap non-objects: MCP requires object structuredContent, and Claude Code rejects invalid results entirely. */
export const PreviewEvaluateResult = Schema.Struct({
  ...presentationFields,
  value: Schema.Unknown.annotate({
    description: "The JSON-serializable value the expression produced, or null.",
  }),
});

const PreviewEvaluateTool = browserTool(
  Tool.make("preview_evaluate", {
    description:
      "Run JavaScript in the page. It can change page state. Returns `{value}`, up to 64 KB. Needs your tab, or an unclaimed one. To read a tab the user drives, use `preview_snapshot`. Page tools write only on user request. Show results with `html_render`, never page tools.",
    parameters: PreviewAutomationEvaluateInput,
    success: PreviewEvaluateResult,
    failure: PreviewToolFailure,
    dependencies,
  }).annotate(Tool.Title, "Evaluate JavaScript in preview"),
);

const PreviewWaitForTool = readonlyBrowserTool(
  Tool.make("preview_wait_for", {
    description:
      "Wait until all given locator, selector, text, and URL conditions match in the chosen tab.",
    parameters: PreviewAutomationWaitForInput,
    success: PreviewActionResult,
    failure: PreviewToolFailure,
    dependencies,
  }).annotate(Tool.Title, "Wait for preview page condition"),
);

const PreviewRecordingStartTool = safeBrowserTool(
  Tool.make("preview_recording_start", {
    description: "Start recording the chosen tab.",
    parameters: PreviewAutomationTabTargetInput,
    success: Schema.Struct({
      ...PreviewAutomationRecordingStatus.fields,
      maxSizeBytes: Schema.Int,
      ...presentationFields,
    }),
    failure: PreviewToolFailure,
    dependencies,
  }).annotate(Tool.Title, "Start browser recording"),
);

const PreviewRecordingStopTool = safeBrowserTool(
  Tool.make("preview_recording_stop", {
    description:
      "Stop recording the chosen tab. Returns a local path to the recording file (max 50 MiB).",
    parameters: PreviewAutomationTabTargetInput,
    success: Schema.Struct({ ...PreviewAutomationRecordingArtifact.fields, ...presentationFields }),
    failure: PreviewToolFailure,
    dependencies: [...dependencies, FileSystem.FileSystem, ServerConfig.ServerConfig],
  }).annotate(Tool.Title, "Stop browser recording"),
);

export const PreviewToolkit = Toolkit.make(
  PreviewDialogTool,
  PreviewHostTool,
  PreviewStopThreadTool,
  PreviewStatusTool,
  PreviewProfilesTool,
  PreviewOpenTool,
  PreviewNavigateTool,
  PreviewResizeTool,
  PreviewSetAppearanceTool,
  PreviewSnapshotTool,
  PreviewActTool,
  PreviewEvaluateTool,
  PreviewWaitForTool,
  PreviewRecordingStartTool,
  PreviewRecordingStopTool,
);

export const PreviewStandardToolkit = Toolkit.make(
  PreviewDialogTool,
  PreviewHostTool,
  PreviewStopThreadTool,
  PreviewStatusTool,
  PreviewProfilesTool,
  PreviewOpenTool,
  PreviewNavigateTool,
  PreviewResizeTool,
  PreviewSetAppearanceTool,
  PreviewActTool,
  PreviewEvaluateTool,
  PreviewWaitForTool,
  PreviewRecordingStartTool,
  PreviewRecordingStopTool,
);

export const PreviewSnapshotToolkit = Toolkit.make(PreviewSnapshotTool);
