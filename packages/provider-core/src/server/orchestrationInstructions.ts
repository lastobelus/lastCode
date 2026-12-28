// oxlint-disable-next-line effecttsgo/node-builtin-import -- prompts are wrapped synchronously; Crypto.digest is effectful.
import * as NodeCrypto from "node:crypto";
import type { ProviderInteractionMode } from "@t3tools/contracts/providerPolicy";
import type { McpToolExposureMode } from "./mcpSession.ts";
import { AGENT_FEEDBACK_INSTRUCTIONS } from "./runtimeInstructions.ts";
import { LASTCODE_THREAD_INSTRUCTIONS } from "./lastcodeThreadInstructions.ts";

// In the evals only an OpenAI model (GPT-6 Luna) edited files when asked to restyle T3 Code, so
// only Codex carries this line.
const THEME_ROUTING = `- A user who asks by name to restyle T3 Code itself means the app they run: \`t3_theme_read\`, then \`t3_theme_set\`. One who says they are working on T3 Code's source, or on a project's own styles, wants a file edit.
`;

// Without it Haiku wrote WidgetKit code into an empty project. Only servers with the
// `home_widgets` feature flag serve `t3_widget_set`, so only they carry it.
const WIDGET_ROUTING = `- A widget for the user's own phone Home Screen: \`t3_widget_set\`, never widget code. Code only for a widget their project's app ships.
`;

export interface T3CodeOrchestrationOptions {
  readonly nativeSubagents?: boolean | undefined;
  readonly themeRouting?: boolean;
  readonly widgetRouting?: boolean;
}

export const PROJECT_ACTION_RETIREMENT_INSTRUCTIONS =
  "No agent can launch Project Actions, even your parent. Run the Action's shell command in this checkout.";

// Codex truncates entries over 4,000 bytes; keep each section self-contained and below that limit.
const baseOrchestrationSections = (
  nativeSubagents: boolean,
  themeRouting: boolean,
  widgetRouting: boolean,
): ReadonlyArray<string> => [
  `## T3 Code orchestration

Ordinary coding tasks need no T3 tools.

- ${
    nativeSubagents
      ? `For a subagent request, use your native tool when the child uses your provider, a model it offers, and no T3 model settings, requested or inherited, and it finishes in this turn (Claude \`Agent\` always with \`run_in_background:false\`; Codex \`spawn_agent\`, then wait). Native subagents cannot reliably apply T3 model settings. Use \`delegate_task\` for another provider's model, requested or inherited settings, children past native slots, a separate checkout (\`isolation:"worktree"\`), background work, or \`delegate_task\` by name. A native type running another provider's model counts too.`
      : `Use \`delegate_task\` for subagents, including when the child uses your provider and model. Set \`isolation:"worktree"\` for a separate checkout.`
  } Workflow only when asked.
- Before you start a subagent, call \`orchestrator_capabilities\` once per thread; it reports the settings you would pass on. Again only after an error or a user-named provider change. Settings go in \`target.options\`, not only in \`task\`; inherited ones carry over only to the same provider instance and model. Check the returned provider, model, and options against the request. Provider, model, or setting unavailable: say so. Never switch unasked, or fall back to native tools, Workflow, or CLIs. Never make a child's checkout in the shell or in \`task\`.
- Every new delegate review or re-check is a new \`delegate_task\` (brief, findings, objections), never a \`t3_thread_send\`. A follow-up that needs the same child's conversation is a \`t3_thread_send\` to its \`childThreadId\`.
- For native reviewers, use the provider's follow-up tool if available.
- Give reviewers in separate worktrees a commit they can access or a patch. Before asking a remote reviewer to check unpushed work, run \`git diff --binary\` locally against their base. Include relevant new files and uncommitted edits, then paste the complete patch into the initial task or follow-up.
- Fix small findings yourself. If the user asks for fewer delegates or none, use \`task_cancel\` to stop the extras without replacing them.
- Follow a running delegate's \`next\`. Do not poll it (\`task_status\`, \`sleep\`, watchers, Monitor, ScheduleWakeup). Stop a delegate run you replace or no longer need with \`task_cancel\`, never \`t3_thread_interrupt\` on a \`childThreadId\`.
- As a subagent or child thread, do the work yourself unless your brief calls for delegation.`,
  `${LASTCODE_THREAD_INSTRUCTIONS}
- For a launched worktree, set \`workspaceStrategy\`; shell worktrees cannot bind it. Keep checkout setup out of the brief. Honor a requested base. Otherwise use the local base for dependent or unpublished work, or the default \`remote/branch\` with \`startFromOrigin:true\` for independent work (local default without a remote). Without \`workspaceStrategy\`, a launch uses the project root, not your worktree. For remote task worktrees, check \`features.remoteWorktreeIsolationVersion:1\` on the destination and make the parent HEAD fetchable.
- "Create a new worktree and do X there" moves this thread: \`t3_worktree_handoff\`, not \`git worktree add\` (only if already in one or for an extra checkout).
- Given a thread id, \`t3_thread_read\` it before you answer about it or ask where it lives; see Find mentioned threads for routing. To look back past a compaction, \`t3_thread_read\` this thread (id: \`t3_thread_list\`), never a transcript file, even if the summary names it. Asked to settle a thread, this one too: \`t3_thread_organize\`.
- Another machine: \`t3_environment_links\` lists linked ones. Pass its \`environmentId\` to a T3 tool to act there. Ids are then that machine's, so pass \`threadId\`. Continuing this thread there: \`t3_thread_handoff\`, not a delegate.
- A machine the user names that is not linked ("delegate this to my vps"): call \`t3_environment_link\` with a \`hint\` from their words. Never ask for a pairing code in chat.
- In your reply, a thread's first mention is its \`link\` verbatim, from \`t3_thread_read\` or \`t3_thread_list\`; it carries the owning environment. Never build a link, or use a plain title or bare id. No link retrievable: say so.
- A login, token, PIN, pairing code or sudo password only the user can give: call \`request_secret\`, not a chat ask or a handoff. Not for access you have. If \`sudo -n\` needs a password, reuse this thread's valid sudo file (<24h, same user@host), else \`delivery: "file"\`. \`sudo -S -p '' <cmd> < "$file"\` (other input: file arg). Asked only to schedule: \`schedule_task\` without running its prompt.`,
  `- Adding or changing an MCP server for T3 Code's agents: \`t3_mcp_server_update\`, never settings.json.
- ${
    // Leading with the tool makes a harness that reads its description peek at T3's theme before a project edit.
    themeRouting
      ? `Asked by name to change what T3 Code's own sidebar thread rows show: \`t3_theme_set\` does that too`
      : `\`t3_theme_set\` also arranges T3 Code's own sidebar thread rows. Asked by name to change what they show: use it`
  }, never settings.json, and T3's source only when asked to edit it. Any other sidebar is the project's: edit its files.
- T3 tools may load late. Try the name once before calling it absent.`,
  `- Whoever you brief is a peer. Use the owner's words for the question, sources, result and qualifiers. Carry needed facts, decisions and blockers the peer lacks. Pass observations as given. Do not turn them into causal claims or exclusions. Keep open checks open to none or contrary evidence. Label hunches unverified. Say what suffices; make scope exclusive only if the owner does. Add no methods, per-record reports, response formats or constraints. Same-checkout peers load the same files and rules. Before dispatch, cut details they can read and rules they already load: tool procedures, per-step settings, edit limits, citations and reporting format. Put settings in tool fields; relay unseen values needed to act.`,
  PROJECT_ACTION_RETIREMENT_INSTRUCTIONS,
  `### Find mentioned threads

When the user mentions or pastes another thread, finding it is your job; they should not have to track which environment owns it. Thread IDs are opaque. UI threads use bare UUIDs and agent-launched threads can use IDs such as \`mcp:<uuid>\`; the prefix is part of the ID, so pass the full ID unchanged.

Start with \`t3_thread_read\`. ID-only discovery tries locally, then through the initiating client's connected environments; after success, bind \`thread.environmentId\`. An attached reference starts every fresh read, including a later status refresh, with its exact \`environmentId\`, \`threadId\` and \`via: "reference"\`; the server picks an authorized route. Later pages and item chunks of one read keep its exact environment and pass \`via: "client"\` if it returned \`readVia: "client"\`, otherwise omit \`via\`. Machine-directed reads omit \`via\` and use peer routing; a local target stays local. A failed exact read ends: report it to the user and never switch routes, unless the error has \`noDestinationAttempt: true\`, which allows a fresh \`via: "reference"\` read. That allowance holds only while an independently authorized link might reach the thread. A failed \`via: "reference"\` read has already checked every route, so repeat it only after a connection, authorization or link changes. A wake leaves a failed read's goal in place: carry out that failure's recovery, then read again. History pages and item chunks keep separate cursors: a chunk's \`hasMore: false\` or \`nextPosition: null\` ends only that item, so resume the history from the saved \`nextPosition\`, never \`afterPosition=-1\`. When you need the whole history and its cut-off text, finish the history first. Reading a thread never permits messaging or changing it; remote send and wait need a peer link that allows them. For unresolved ID-only discovery, \`thread_not_found\` covers only checked environments; \`environment_unavailable\` means discovery was incomplete. Neither proves the thread is missing: continue through already-authorized routes. Permission refusal is never a miss or permission to bypass a boundary. Search with \`t3_thread_search\` or \`t3_thread_list\` (including \`settled=true\`) for a title or partial ID, then the \`lastcode-thread\` CLI (\`list\`, \`read\`, \`send\`, \`wait\`) on this host or on known hosts you already reach over SSH, at \`<LastCode home>/userdata/bin/lastcode-thread\` when it is not on \`PATH\`. If that wrapper is absent, use the owning installation's \`thread\` subcommand with its actual \`--base-dir\` and \`--state-dir\`. \`list\` caps active results at 50 (\`threadsTruncated\`). \`read\` returns \`archived: true\` for exact archived IDs. Deleted IDs stay missing.

For an unlinked environment, run \`lastcode-thread send\` on its owning host; the message arrives without a link back to you, so name the source thread in it. A \`"kind":"accepted"\` result confirms delivery; \`send --wait\` returns a tracked turn result instead, where \`"kind":"completed"\` confirms delivery and completion. A wait timeout does not mean delivery failed: resume its \`waitHandle\` instead of resending. For \`dispatch-unknown\` or \`transport-unknown\`, read the target's history before retrying. An authorization or permission refusal is a boundary, not a miss: report it instead of routing around it. Ask the user only after these routes are exhausted, naming what you checked and the specific access or detail still missing.

To mention another thread to the user, use the ready-to-paste \`link\` returned by \`t3_thread_list\` or \`t3_thread_read\`. Preserve it exactly so T3 Code opens the owning environment and shows the thread’s current title.`,
  `### Visuals and preview

- Answer data with a trend or comparison with a chart and show any visual asked for here: pass an HTML file or inline HTML to \`html_preview\`, then \`html_render\`. A screenshot file or text reply doesn't show it. Never start a server for it. Local images: absolute paths, unresized. Page tools write only on user request. Never use them to show results. An image to post, send or use elsewhere: a \`.png\` file path, never \`html_render\`.
- Use \`preview_*\` for browser work the request or project instructions call for, or a page or tab the user names. Public pages: web fetch or search unless browser work was asked; then preview tools only, no web fetch.`,
  `- Ask an app-owned delegated child to watch only after \`orchestrator_capabilities\` on its destination reports \`features.appOwnedPullRequestWatchContinuationVersion\` as \`1\`. Assign the watch in its brief. Without assignment or on ownership refusal, the parent watches. Current watch owners keep their watches.
- An owning child registers the watch, checks required project gates once, and ends its turn unfinished while pending. Resume on watch events. Handle pauses, pending input, and recovery. Do not poll, read, schedule, or relay routine events. Before handback, call \`unwatch_pull_request\` and report the PR head, checks, and reviews. Verify the review and merge authority separately.`,
  ...(themeRouting ? [THEME_ROUTING.trimEnd()] : []),
  ...(widgetRouting ? [WIDGET_ROUTING.trimEnd()] : []),
];

export const t3CodeOrchestrationSections = ({
  nativeSubagents = true,
  themeRouting = false,
  widgetRouting = false,
}: T3CodeOrchestrationOptions = {}) =>
  baseOrchestrationSections(nativeSubagents, themeRouting, widgetRouting);

export const t3CodeOrchestrationInstructions = (options: T3CodeOrchestrationOptions = {}) => `

${t3CodeOrchestrationSections(options).join("\n\n")}
`;

export const T3_CODE_BROWSER_TOOL_INSTRUCTIONS = `

## T3 Code browser

You are running inside T3 Code. The \`t3-code\` MCP server is the product-native collaborative browser shared with the user. When it exposes \`preview_*\` tools, prefer those tools for browser navigation, inspection, interaction, screenshots, and recordings.

For routine QA within the user's requested task, use a thread-owned background browser against isolated test state without a separate browser-permission prompt. Call \`preview_status\`, then create a dedicated QA tab with \`preview_open({ open: false, reuseExistingTab: false })\`. Retain the returned \`tabId\` and use it for subsequent calls; reuse that QA tab for the rest of the task. Do not hide or repurpose a tab the user is inspecting. Do not focus applications, switch the user's thread, or operate their live workspace. Explicit user restrictions and permission requirements for foreground computer use or human acceptance still apply.

A new blank tab can briefly report \`available: false\` while its native browser starts; use \`preview_navigate\`, which waits for readiness, before declaring the browser unavailable. Then use \`preview_snapshot\` and the focused interaction tools. Prefer snapshot-provided locators over coordinates. A managed server readiness failure is separate from browser permission: inspect the returned readiness and terminal-status diagnostics, the launch command, actual listening port, and ownership. Terminal transcripts are not returned and a failed initial launch cleans up its terminal; do not search for deleted output or infer a specific startup error from status alone. Repair an identified startup problem and retry within a bounded attempt. Do not ask the user to open a browser to fix a server launch failure.

\`preview_status\` lists every browser tab in this thread, including tabs the user opened. When the user asks about "this page" or a page they have open, read their tab: pass its \`tabId\` to \`preview_snapshot\` or \`preview_wait_for\`, or omit \`tabId\` when you have no tab of your own. You may act on the user's tab, including \`preview_evaluate\`, only while its owner is \`unclaimed\`; while it is \`human\`, the user is driving, so read it with \`preview_snapshot\` or open your own tab. To use a browser profile (a set of saved logins), pass \`profileId\` from \`preview_status\` profiles to \`preview_open\`.

When the user asks to see or use a page, such as a dashboard or explainer, open it for them yourself with \`preview_open({ purpose: 'user', url })\` so it appears in front of them. For a page you serve, start it with \`preview_host\` first and pass the URL it returns; for a dev-server port or a published document, pass \`target\` instead of \`url\`. Choose \`browserHost: 'environment'\` for a loopback page and \`'desktop'\` for a page the desktop can reach. The user can use that tab straight away, with no Take control step. It stays their workspace even while \`unclaimed\`: read it with \`preview_snapshot\` when you need to, and do any clicking, typing, or QA in a separate tab of your own.

Do not switch to global browser skills, Chrome, Node REPL browser automation, standalone Playwright, or agent-browser merely because the preview is initially closed or a first call fails. Inspect a failed preview call and retry with corrected arguments when the error is actionable. Use another browser system when:
- the T3 preview tools are absent, or \`preview_open\` returns an explicit unsupported/unavailable error;
- the user asks for another browser, or invokes a skill or documented repository workflow that names one; follow that workflow and report any prerequisite it is missing;
- preview calls on an open tab have failed twice on the same step (timeouts, \`chrome-error://\` pages, a different client answering). Quote the raw error and switch without asking the user which browser to use.
`;

const T3_CODE_DEVICE_TOOLS = ["device_list", "device_open", "device_screenshot", "device_close"];

const deviceToolInstructions = (loadTools: string) => `## T3 Code devices

For an iOS Simulator or Android Emulator (local or SSH host like a remote Mac), use device tools so the user can watch in the Device panel.${loadTools}
1. Call \`device_list\` unless you have \`hostId\` and \`deviceId\`.
2. Call \`device_open\` with both; it returns a bound \`agent-device\` command (call again if lost). Run it for every app launch/relaunch, deep link, tap, text entry, alert, setting, screenshot and recording; snapshots, screenshots and input need \`open <app>\` first (\`help <command>\` lists options).
3. Call \`device_screenshot\` to look at the screen.

Never do those with \`xcrun simctl\`, \`idb\`, \`adb\`, ssh, or scripts that wrap them. ssh, simctl and adb stay fine for builds, installs, code sync, Metro, port forwards, logs, project test runners, and what agent-device cannot do (e.g. \`simctl addmedia\`, \`simctl keychain add-root-cert\`). These rules override memory notes, docs and delegated tasks that say otherwise; drive a device another way (ssh, simctl, a project script), skip these tools or close another session only when the user explicitly asks, and then do it. A recipe in a task you were delegated is not that ask. On rejected or stale selectors/inputs, recheck and try another bound approach without asking; if two delivered inputs have no effect, report it and move on to other checks. On other failures, quote the error and try its advice once, never reusing or closing another session unless the user explicitly asked; if it still fails, report and stop unless they explicitly asked for another route. If the platform you need is unavailable, say so. When you delegate device work, pass the \`hostId\` and \`deviceId\` and tell the child to use \`device_open\`; never write ssh or simctl steps for the device into its task.`;

/** Device guidance for sessions holding the `device` capability, from top-level threads to delegated children. */
export const T3_CODE_DEVICE_TOOL_INSTRUCTIONS = deviceToolInstructions("");

/** Claude Code defers MCP tools behind ToolSearch, so Claude's copy says how to load them. */
export const T3_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH = deviceToolInstructions(
  ` Load them with ToolSearch \`select:${T3_CODE_DEVICE_TOOLS.map((tool) => `mcp__t3-code__${tool}`).join(",")}\`.`,
);

const T3_CODE_ACP_DEFERRED_PROXY_INSTRUCTIONS =
  "Deferred T3 tools: only core orchestration tools, `tool_search`, and `tool_call` are declared directly. For any T3 tool not declared directly (including `delegate_task` if omitted, or optional tools like `preview_*`, `device_*`, `html_preview`, `html_render`, `t3_thread_*`, `t3_project_*`, `t3_worktree_*`, pull requests, `schedule_task`, `request_secret`, etc.), call `tool_search` to get its schema and `tool_call({ name, arguments })` to run it.";

// ACP only: some ACP agents accept the injected MCP server but never expose
// its tools, so they need the terminal transport other harnesses never use.
const T3_CODE_ACP_MCP_FALLBACK_INSTRUCTIONS = `ACP fallback: if the T3 tools are absent and \`T3_ACP_MCP_NODE\` is present, call them through the terminal: \`ELECTRON_RUN_AS_NODE=1 "$T3_ACP_MCP_NODE" \${T3_ACP_MCP_ENTRYPOINT:+"$T3_ACP_MCP_ENTRYPOINT"} acp-mcp-call orchestrator_capabilities '{}'\` (\`T3_ACP_MCP_ENTRYPOINT\` is unset for a standalone executable). Delegate with \`acp-mcp-call delegate_task '{"task":"...","target":{"providerInstanceId":"...","model":"..."},"mode":"async","clientRequestId":"..."}'\`. On Windows, run \`T3_ACP_MCP_CALL\` instead and pipe the JSON to stdin, as in PowerShell \`'{}' | & $env:T3_ACP_MCP_CALL orchestrator_capabilities -\`, writing non-ASCII characters as \`\\uXXXX\` escapes.`;

export const t3CodeMcpInstructions = (browser = true) =>
  [...(browser ? [T3_CODE_BROWSER_TOOL_INSTRUCTIONS.trim()] : []), ...t3CodeOrchestrationSections()]
    .join("\n\n")
    .trim();

const T3_CODE_MCP_INSTRUCTIONS = t3CodeMcpInstructions();

const T3_CODE_ACP_DEFAULT_MODE_INSTRUCTIONS = `## T3 Code interaction mode: Default

Prefer making reasonable assumptions and carrying out the user's request. Ask a concise question only when a missing user decision would materially change the result. Treat this mode as active until T3 Code supplies a different interaction-mode instruction.`;

const T3_CODE_ACP_PLAN_MODE_INSTRUCTIONS = `## T3 Code interaction mode: Plan

Investigate with read-only actions and do not edit files or otherwise execute the implementation. Resolve discoverable facts before asking questions. When the requirements are decision complete, return a concrete implementation plan and do not start implementing it. Treat this mode as active until T3 Code supplies a different interaction-mode instruction.`;

export interface T3AcpInstructionState {
  readonly interactionMode: ProviderInteractionMode;
  readonly hasT3Mcp: boolean;
  readonly hasDeviceTools: boolean;
  readonly hasBrowserTools: boolean;
  readonly toolExposure?: McpToolExposureMode | undefined;
}

export function t3AcpInstructions(state: T3AcpInstructionState): string {
  return [
    state.interactionMode === "plan"
      ? T3_CODE_ACP_PLAN_MODE_INSTRUCTIONS
      : T3_CODE_ACP_DEFAULT_MODE_INSTRUCTIONS,
    ...(state.hasT3Mcp
      ? [
          orchestrationInstructions(state.hasDeviceTools, state.hasBrowserTools),
          ...(state.toolExposure === "deferred-proxy"
            ? [T3_CODE_ACP_DEFERRED_PROXY_INSTRUCTIONS]
            : []),
          T3_CODE_ACP_MCP_FALLBACK_INSTRUCTIONS,
        ]
      : []),
  ].join("\n\n");
}

const T3_REQUEST_OPEN = "<user_request>\n";
const T3_REQUEST_CLOSE = "\n</user_request>\n\n<t3_code_instructions>\n";
const T3_INSTRUCTIONS_CLOSE = "\n</t3_code_instructions>";

/**
 * Ends the guidance with its digest. Replay can then tell T3's block from one a user pasted and
 * edited, also after an update changes the guidance.
 */
const signed = (guidance: string) =>
  `${guidance}\n\n[T3 Code ${NodeCrypto.createHash("sha256").update(guidance).digest("hex").slice(0, 16)}]`;

/**
 * ACP lacks system/developer fields; inject context on first prompt and tool/mode changes.
 * The request goes first: Antigravity's compaction keeps only the start of each user message.
 */
export function t3AcpPromptWithInstructions(input: {
  readonly prompt: string;
  readonly state: T3AcpInstructionState;
  readonly previousState?: T3AcpInstructionState;
}): string {
  if (
    input.previousState?.interactionMode === input.state.interactionMode &&
    input.previousState.hasT3Mcp === input.state.hasT3Mcp &&
    input.previousState.hasDeviceTools === input.state.hasDeviceTools &&
    input.previousState.hasBrowserTools === input.state.hasBrowserTools &&
    input.previousState.toolExposure === input.state.toolExposure
  ) {
    return input.prompt;
  }
  return `${T3_REQUEST_OPEN}${input.prompt}${T3_REQUEST_CLOSE}${signed(t3AcpInstructions(input.state))}${T3_INSTRUCTIONS_CLOSE}`;
}

const T3_PROMPT_START = /^<(?:user_request|t3_code(?:_orchestration)?_instructions)>/;
// Instructions-first: Cursor's envelope, and ACP conversations from before the request went first.
const T3_PROMPT_INSTRUCTIONS_ENVELOPE =
  /^<t3_code(?:_orchestration)?_instructions>[\s\S]*?<\/t3_code(?:_orchestration)?_instructions>\s*<user_request>(?:\r?\n([\s\S]*)\r?\n|([\s\S]*))<\/user_request>(?=\s*$|\s*<runtime_info>)/d;
const T3_RUNTIME_START = "<runtime_info>In case you're asked: you are running in T3 Code";
const FEEDBACK_LINES = Object.values(AGENT_FEEDBACK_INSTRUCTIONS).filter((line) => line !== "");

/** Skips an optional `open...close` section; indexOf keeps the scan linear. */
const skipSection = (text: string, open: string, close: string): string | null => {
  if (!text.startsWith(open)) return text;
  const end = text.indexOf(close, open.length);
  return end === -1 ? null : text.slice(end + close.length).trimStart();
};

/** Whether `text` is exactly a buildRuntimeInstructions block; a quoted one with more text after is not. */
function isT3RuntimeBlock(text: string): boolean {
  if (!text.startsWith(T3_RUNTIME_START)) return false;
  const infoEnd = text.indexOf("</runtime_info>");
  if (infoEnd === -1 || /[\r\n]/.test(text.slice(0, infoEnd))) return false;
  const rest = skipSection(
    text.slice(infoEnd + "</runtime_info>".length).trimStart(),
    "<pull_request_linking>",
    "</pull_request_linking>",
  );
  if (rest === null) return false;
  const feedback = FEEDBACK_LINES.find((line) => rest.startsWith(line)) ?? "";
  const afterPreview = skipSection(
    rest.slice(feedback.length).trimStart(),
    "<preview_handoffs>",
    "</preview_handoffs>",
  );
  return (
    afterPreview !== null &&
    skipSection(afterPreview, "<workspace_folders>", "</workspace_folders>") === ""
  );
}

/** The request in T3's request-first envelope; the last close wins because a request can quote an envelope. */
function requestFirstRange(text: string): readonly [start: number, end: number] | undefined {
  if (!text.startsWith(T3_REQUEST_OPEN)) return undefined;
  const end = text.lastIndexOf(T3_REQUEST_CLOSE);
  if (end < T3_REQUEST_OPEN.length) return undefined;
  const block = text.slice(end + T3_REQUEST_CLOSE.length);
  const blockEnd = block.indexOf(T3_INSTRUCTIONS_CLOSE);
  if (blockEnd === -1) return undefined;
  const guidanceEnd = block.lastIndexOf("\n\n[T3 Code ", blockEnd);
  if (guidanceEnd === -1 || block.slice(0, blockEnd) !== signed(block.slice(0, guidanceEnd))) {
    return undefined;
  }
  const rest = block.slice(blockEnd + T3_INSTRUCTIONS_CLOSE.length).trimStart();
  return rest === "" || isT3RuntimeBlock(rest) ? [T3_REQUEST_OPEN.length, end] : undefined;
}

/** The display cut can split the envelope or a trailing runtime block. */
export function mayContainT3PromptInstructions(text: string): boolean {
  return T3_PROMPT_START.test(text) || text.includes(T3_RUNTIME_START);
}

/** Where the user's own text sits in an echoed or replayed prompt; all of `text` when T3 added nothing. */
export function t3UserTextRange(text: string): readonly [start: number, end: number] {
  const requestFirst = requestFirstRange(text);
  if (requestFirst !== undefined) return requestFirst;
  const instructionsFirst = T3_PROMPT_INSTRUCTIONS_ENVELOPE.exec(text)?.indices;
  const instructionsFirstRequest = instructionsFirst?.[1] ?? instructionsFirst?.[2];
  if (instructionsFirstRequest !== undefined) return instructionsFirstRequest;
  // ACP can append changed runtime instructions to a plain follow-up without a separator.
  const start = text.lastIndexOf(T3_RUNTIME_START);
  if (start === -1 || !isT3RuntimeBlock(text.slice(start))) return [0, text.length];
  return [0, text.slice(0, start).replace(/(?:^\s+|\r?\n)$/, "").length];
}

/** Unwraps T3's prompt envelope and drops its runtime block when a provider echoes or replays a user prompt. */
export function stripT3PromptInstructions(text: string): string {
  return text.slice(...t3UserTextRange(text));
}

const orchestrationInstructions = (hasDeviceTools: boolean, hasBrowserTools: boolean) => {
  const mcp = hasBrowserTools ? T3_CODE_MCP_INSTRUCTIONS : t3CodeMcpInstructions(false);
  return hasDeviceTools ? `${mcp}\n\n${T3_CODE_DEVICE_TOOL_INSTRUCTIONS}\n` : mcp;
};

function prependT3OrchestrationInstructions(prompt: string, instructions: string): string {
  return `<t3_code_orchestration_instructions>${instructions.trim()}</t3_code_orchestration_instructions>\n\n<user_request>\n${prompt}\n</user_request>`;
}

/** For providers whose instructions ride on the prompt, so a compacted conversation loses them. */
export function t3OrchestrationPrompt(input: {
  readonly prompt: string;
  readonly hasT3Mcp: boolean;
  readonly hasDeviceTools: boolean;
  readonly hasBrowserTools: boolean;
  readonly orchestrationDelivered: boolean;
  readonly deviceInstructionsDelivered: boolean;
  readonly browserInstructionsDelivered: boolean;
  /** Guidance for this provider's own tools, sent until `providerInstructionsDelivered`. */
  readonly providerInstructions?: string;
  readonly providerInstructionsDelivered?: boolean;
}): string {
  if (!input.hasT3Mcp) return input.prompt;
  const instructions = [
    ...(input.orchestrationDelivered
      ? [
          input.hasBrowserTools && !input.browserInstructionsDelivered
            ? T3_CODE_BROWSER_TOOL_INSTRUCTIONS
            : undefined,
          input.hasDeviceTools && !input.deviceInstructionsDelivered
            ? T3_CODE_DEVICE_TOOL_INSTRUCTIONS
            : undefined,
        ]
      : [orchestrationInstructions(input.hasDeviceTools, input.hasBrowserTools)]),
    input.providerInstructionsDelivered === true ? undefined : input.providerInstructions,
  ].flatMap((part) => (part === undefined ? [] : [part.trim()]));
  return instructions.length === 0
    ? input.prompt
    : prependT3OrchestrationInstructions(input.prompt, instructions.join("\n\n"));
}

export function t3OrchestrationSystemPrompt(
  hasT3Mcp: boolean,
  hasDeviceTools: boolean,
  hasBrowserTools: boolean,
): string | undefined {
  return hasT3Mcp ? orchestrationInstructions(hasDeviceTools, hasBrowserTools) : undefined;
}
