import type {
  BackgroundActivityProfile,
  BackgroundActivitySettings,
  ProviderInstanceConfig,
  PreviewViewportSetting,
  ProviderInstanceId,
  ServerSettings,
  SidebarProjectGroupingMode,
  UnifiedSettings,
} from "@t3tools/contracts";
import {
  DEFAULT_UNIFIED_SETTINGS,
  MAX_SIDEBAR_AUTO_SETTLE_AFTER_DAYS,
  MIN_SIDEBAR_AUTO_SETTLE_AFTER_DAYS,
} from "@t3tools/contracts/settings";
import {
  getBackgroundActivityBaseProfile,
  normalizeBackgroundActivitySettings,
  normalizeServerBackgroundActivitySettings,
  resolveServerBackgroundActivitySettings,
} from "@t3tools/shared/backgroundActivitySettings";
import * as Duration from "effect/Duration";
import * as Equal from "effect/Equal";
import * as Struct from "effect/Struct";
import { mSource, msg, type Msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";

export function isProjectGroupingEnabled(mode: SidebarProjectGroupingMode): boolean {
  return mode !== "separate";
}

export function projectGroupingModeFromToggle(
  enabled: boolean,
  lastEnabledMode: SidebarProjectGroupingMode = "repository",
): SidebarProjectGroupingMode {
  if (!enabled) return "separate";
  return lastEnabledMode === "repository_path" ? "repository_path" : "repository";
}

const LAST_ENABLED_PROJECT_GROUPING_MODE_KEY = "t3code:last-enabled-project-grouping-mode";

export function readLastEnabledProjectGroupingMode(): SidebarProjectGroupingMode {
  try {
    return localStorage.getItem(LAST_ENABLED_PROJECT_GROUPING_MODE_KEY) === "repository_path"
      ? "repository_path"
      : "repository";
  } catch {
    return "repository";
  }
}

export function rememberEnabledProjectGroupingMode(mode: SidebarProjectGroupingMode): void {
  if (mode === "separate") return;
  try {
    localStorage.setItem(LAST_ENABLED_PROJECT_GROUPING_MODE_KEY, mode);
  } catch {}
}

function hasChangedBackgroundActivitySettings(
  settings: Pick<
    UnifiedSettings,
    | "backgroundActivity"
    | "backgroundActivityProfile"
    | "automaticGitFetchInterval"
    | "providerHealthRefreshInterval"
  >,
): boolean {
  return (
    !Equal.equals(settings.backgroundActivity, DEFAULT_UNIFIED_SETTINGS.backgroundActivity) ||
    settings.backgroundActivityProfile !== DEFAULT_UNIFIED_SETTINGS.backgroundActivityProfile ||
    !Equal.equals(
      settings.automaticGitFetchInterval,
      DEFAULT_UNIFIED_SETTINGS.automaticGitFetchInterval,
    ) ||
    !Equal.equals(
      settings.providerHealthRefreshInterval,
      DEFAULT_UNIFIED_SETTINGS.providerHealthRefreshInterval,
    )
  );
}

export function hasChangedTextGenerationModelSelection(
  settings: Pick<UnifiedSettings, "textGenerationModelSelection">,
): boolean {
  return !Equal.equals(
    settings.textGenerationModelSelection ?? null,
    DEFAULT_UNIFIED_SETTINGS.textGenerationModelSelection ?? null,
  );
}

function isSamePreviewViewport(
  left: PreviewViewportSetting,
  right: PreviewViewportSetting,
): boolean {
  if (left._tag !== right._tag) return false;
  if (left._tag === "fill" || right._tag === "fill") return true;
  if (left.width !== right.width || left.height !== right.height) return false;
  return left._tag === "preset" && right._tag === "preset"
    ? left.presetId === right.presetId
    : true;
}

type RestorableSetting = readonly [
  label: string | Msg,
  keys: readonly (keyof UnifiedSettings)[],
  hasChanged?: (settings: UnifiedSettings) => boolean,
];

const restorableSettings = [
  [msg("Contrast"), ["appearanceContrast"]],
  [msg("Glass opacity"), ["glassOpacity"]],
  [msg("Diff colors"), ["diffColorScheme"]],
  [msg("Chat width"), ["chatWidth"]],
  [msg("HTML preview width"), ["htmlPreviewWidth"]],
  [msg("Effort display"), ["effortDisplay"]],
  [msg("Render math"), ["mathRenderingEnabled"]],
  [msg("Panel animations"), ["panelAnimationDurationMs"]],
  [msg("Environment identification"), ["environmentIdentificationMode"]],
  [msg("Language"), ["language"]],
  [msg("Show usage consumed"), ["usageLimitsShowUsed"]],
  [msg("Time format"), ["timestampFormat"]],
  [msg("Thread notifications"), ["notificationMode"]],
  [msg("Only when a thread needs you"), ["notificationsOnlyWhenNeeded"]],
  [msg("In-app notifications"), ["inAppNotificationsEnabled"]],
  [msg("Finished thread alerts"), ["finishedThreadAlerts"]],
  [msg("Project Grouping"), ["sidebarProjectGroupingMode"]],
  [msg("Project order"), ["sidebarProjectSortOrder"]],
  [msg("Working section"), ["sidebarWorkingShelfEnabled"]],
  [msg("Auto-settle inactive threads"), ["sidebarAutoSettleAfterDays"]],
  [msg("Keep threads with a PR"), ["sidebarAutoSettleKeepPullRequests"]],
  [msg("Auto-settle merged threads"), ["sidebarAutoSettleOnMerge"]],
  [msg("Resume after usage limits"), ["autoResumeLimitedThreads"]],
  [msg("Assumed usage pace"), ["usageLimitPaceMultiplier"]],
  [msg("Snooze until limits reset"), ["snoozeLimitedThreads"]],
  [
    msg("Snooze options"),
    ["snoozePresets"],
    ({ snoozePresets }) => !Equal.equals(snoozePresets, DEFAULT_UNIFIED_SETTINGS.snoozePresets),
  ],
  [msg("Word wrap"), ["wordWrap"]],
  [msg("Composer context"), ["persistComposerContextStrip"]],
  [msg("Shared panel width"), ["sharedPanelWidth"]],
  [msg("Interface font"), ["fontFamilySans", "fontSizeInterface"]],
  [msg("Prompt font"), ["fontFamilyComposer", "fontSizePrompt"]],
  [msg("Code font"), ["fontFamilyCode", "fontSizeCode"]],
  [msg("Terminal font"), ["fontFamilyTerminal", "fontSizeTerminal"]],
  [msg("Font smoothing"), ["fontSmoothing"]],
  [msg("Default diff file state"), ["diffFilesCollapsed"]],
  [msg("Diff whitespace changes"), ["diffIgnoreWhitespace"]],
  [msg("Diff layout"), ["diffLayout"]],
  [
    msg("Open subagents, pull requests, and changes panels proactively"),
    ["proactivePanelsEnabled"],
  ],
  [msg("Show skills in slash menu"), ["showSkillsInSlashMenu"]],
  [msg("Rich text composer"), ["composerRichTextEnabled"]],
  [msg("Send shortcut"), ["sendShortcut"]],
  [msg("Follow-up behavior"), ["followUpBehavior"]],
  [msg("Open threads at your last message"), ["openThreadsAtLastUserMessage"]],
  [msg("Open subagents and side chats in"), ["sideThreadOpenTarget"]],
  [msg("Open file links in"), ["fileLinkOpenTarget"]],
  [msg("Tool calls in chat"), ["toolCallVisibility"]],
  [msg("Screen reader announcements"), ["screenReaderAnnouncements"]],
  [msg("Screen reader window title"), ["screenReaderWindowTitle"]],
  [msg("Response streaming"), ["responseStreamingMode"]],
  [msg("Provider update checks"), ["enableProviderUpdateChecks"]],
  [msg("Continue threads after restarts"), ["continueThreadsAfterServerUpdate"]],
  [
    msg("Background activity"),
    [
      "backgroundActivity",
      "backgroundActivityProfile",
      "automaticGitFetchInterval",
      "providerHealthRefreshInterval",
    ],
    hasChangedBackgroundActivitySettings,
  ],
  [msg("Keep awake while agents work"), ["keepAwakeWhileAgentsWork"]],
  [msg("New thread mode"), ["defaultThreadEnvMode"]],
  [msg("New worktrees start from remote"), ["newWorktreesStartFromOrigin"]],
  [msg("Add project base directory"), ["addProjectBaseDirectory"]],
  [msg("Clone into host folders"), ["ghqCloneLayout"]],
  [msg("Unpin confirmation"), ["confirmThreadUnpin"]],
  [msg("Archive confirmation"), ["confirmThreadArchive"]],
  [msg("Terminal close confirmation"), ["confirmTerminalClose"]],
  [msg("Delete confirmation"), ["confirmThreadDelete"]],
  [msg("Quit shortcut"), ["confirmQuit"]],
  [
    msg("Text generation model"),
    ["textGenerationModelSelection"],
    hasChangedTextGenerationModelSelection,
  ],
  [msg("Thread title instructions"), ["threadTitleInstructions"]],
  [
    msg("Browser viewport"),
    ["browserDefaultViewport"],
    ({ browserDefaultViewport }) =>
      !isSamePreviewViewport(
        browserDefaultViewport,
        DEFAULT_UNIFIED_SETTINGS.browserDefaultViewport,
      ),
  ],
  [msg("Browser zoom"), ["browserDefaultZoomFactor"]],
  [msg("Browser appearance"), ["browserDefaultAppearance"]],
  [msg("Recording frame rate"), ["browserRecordingFrameRate"]],
  [
    msg("Recording key presses"),
    ["browserRecordingShowKeyPresses"],
    ({ browserRecordingShowKeyPresses }) => browserRecordingShowKeyPresses,
  ],
  [
    msg("Recording mouse presses"),
    ["browserRecordingShowMousePresses"],
    ({ browserRecordingShowMousePresses }) => browserRecordingShowMousePresses,
  ],
  [msg("Open links in"), ["browserLinkTarget"]],
  [msg("Search engine"), ["browserSearchEngine", "browserCustomSearchUrl"]],
  [msg("Floating preview"), ["browserAutoShowFloatingPreview"]],
  [msg("Open pull requests in T3 Code"), ["pullRequestLinksOpenInApp"]],
  [msg("Agent browser access"), ["enableAgentBrowserAccess"]],
] as const satisfies readonly RestorableSetting[];

type RestorableSettingKey = (typeof restorableSettings)[number][1][number];
const restorableSettingKeys = restorableSettings.flatMap<RestorableSettingKey>(([, keys]) => keys);

export function buildRestoreDefaultsPatch() {
  return Struct.pick(DEFAULT_UNIFIED_SETTINGS, restorableSettingKeys);
}

export function getChangedRestorableSettingLabels(
  settings: UnifiedSettings,
  resolve: MessageResolver = mSource,
): string[] {
  return restorableSettings.flatMap(([label, keys, hasChanged]: RestorableSetting) => {
    const changed = hasChanged
      ? hasChanged(settings)
      : keys.some((key) => settings[key] !== DEFAULT_UNIFIED_SETTINGS[key]);
    return changed ? [resolve(label)] : [];
  });
}

export function resolveBackgroundActivityProfileOption(
  settings: ServerSettings,
): BackgroundActivityProfile | "advanced" {
  const resolved = resolveServerBackgroundActivitySettings(settings);
  const normalized = normalizeBackgroundActivitySettings({
    schemaVersion: 1,
    profile: "custom",
    baseProfile: resolved.profile,
    overrides: {
      automaticGitFetchInterval: resolved.automaticGitFetchInterval,
      providerHealthRefreshInterval: resolved.providerHealthRefreshInterval,
      hostPowerMonitorActiveInterval: resolved.hostPowerMonitorActiveInterval,
      hostPowerMonitorIdleInterval: resolved.hostPowerMonitorIdleInterval,
      pauseWhenHostLocked: resolved.pauseWhenHostLocked,
      pauseWhenHostLowPower: resolved.pauseWhenHostLowPower,
      pauseWhenClientLowPower: resolved.pauseWhenClientLowPower,
      pauseWhenOnBattery: resolved.pauseWhenOnBattery,
    },
  });
  return normalized.profile === "custom" ? "advanced" : normalized.profile;
}

export function backgroundActivitySharedPolicySettings(
  settings: ServerSettings,
  profile: BackgroundActivityProfile,
): BackgroundActivitySettings {
  const normalized = normalizeServerBackgroundActivitySettings(settings);
  return {
    schemaVersion: 1,
    profile: "custom",
    baseProfile: profile,
    overrides: normalized.profile === "custom" ? normalized.overrides : {},
  };
}

export function buildProviderInstanceUpdatePatch(input: {
  readonly settings: Pick<ServerSettings, "providerInstances">;
  readonly instanceId: ProviderInstanceId;
  readonly instance: ProviderInstanceConfig;
  readonly textGenerationModelSelection?:
    | ServerSettings["textGenerationModelSelection"]
    | undefined;
}) {
  return {
    providerInstances: {
      ...input.settings.providerInstances,
      [input.instanceId]: input.instance,
    },
    ...(input.textGenerationModelSelection !== undefined
      ? { textGenerationModelSelection: input.textGenerationModelSelection }
      : {}),
  };
}

export const PROVIDER_HEALTH_INTERVAL_STEP_SECONDS = 30;

type BackgroundActivityOverridePatch = Partial<{
  [K in keyof BackgroundActivitySettings["overrides"]]:
    | BackgroundActivitySettings["overrides"][K]
    | undefined;
}>;

export function durationToSeconds(duration: Duration.Duration): number {
  return Math.round(Duration.toMillis(duration) / 1_000);
}

export function normalizeIntervalSeconds(value: number | null, minimum = 0): number {
  if (value === null || !Number.isFinite(value)) {
    return minimum;
  }
  return Math.max(minimum, Math.round(value));
}

export function backgroundActivityOverrideSettings(
  current: BackgroundActivitySettings,
  resolved: ReturnType<typeof resolveServerBackgroundActivitySettings>,
  overrides: BackgroundActivityOverridePatch,
) {
  const nextOverrides: BackgroundActivityOverridePatch = {
    automaticGitFetchInterval: resolved.automaticGitFetchInterval,
    providerHealthRefreshInterval: resolved.providerHealthRefreshInterval,
    hostPowerMonitorActiveInterval: resolved.hostPowerMonitorActiveInterval,
    hostPowerMonitorIdleInterval: resolved.hostPowerMonitorIdleInterval,
    pauseWhenHostLocked: resolved.pauseWhenHostLocked,
    pauseWhenHostLowPower: resolved.pauseWhenHostLowPower,
    pauseWhenClientLowPower: resolved.pauseWhenClientLowPower,
    pauseWhenOnBattery: resolved.pauseWhenOnBattery,
    ...overrides,
  };
  for (const [key, value] of Object.entries(nextOverrides)) {
    if (value === undefined) {
      delete nextOverrides[key as keyof typeof nextOverrides];
    }
  }
  return {
    backgroundActivity: {
      schemaVersion: 1 as const,
      profile: "custom" as const,
      baseProfile: getBackgroundActivityBaseProfile(current),
      overrides: nextOverrides as BackgroundActivitySettings["overrides"],
    },
  };
}

/**
 * Saving a shorter age settles threads at once, so typing stays in `draft` until the edit is
 * finished. `pending` is the submission in flight; `saved` is the only value a draft falls back to.
 */
export interface AutoSettleDaysField {
  readonly saved: number;
  readonly draft: string;
  readonly dirty: boolean;
  readonly pending: number | null;
  readonly revision: number;
}

export function autoSettleDaysField(saved: number): AutoSettleDaysField {
  return { saved, draft: String(saved), dirty: false, pending: null, revision: 0 };
}

export function syncAutoSettleDaysField(
  field: AutoSettleDaysField,
  saved: number,
): AutoSettleDaysField {
  // An earlier save can be confirmed while a later one is still in flight.
  const pending = field.pending === saved ? null : field.pending;
  if (field.saved === saved && pending === field.pending) return field;
  return {
    ...field,
    saved,
    pending,
    draft: field.dirty ? field.draft : String(pending ?? saved),
  };
}

export function editAutoSettleDaysField(
  field: AutoSettleDaysField,
  draft: string,
): AutoSettleDaysField {
  return { ...field, draft, dirty: true };
}

export function cancelAutoSettleDaysField(field: AutoSettleDaysField): AutoSettleDaysField {
  return { ...field, draft: String(field.pending ?? field.saved), dirty: false };
}

export function commitAutoSettleDaysField(field: AutoSettleDaysField): {
  readonly field: AutoSettleDaysField;
  readonly submit: number | null;
} {
  const current = field.pending ?? field.saved;
  const days = field.draft.trim() === "" ? Number.NaN : Number(field.draft);
  if (
    !Number.isInteger(days) ||
    days < MIN_SIDEBAR_AUTO_SETTLE_AFTER_DAYS ||
    days > MAX_SIDEBAR_AUTO_SETTLE_AFTER_DAYS
  ) {
    return { field: { ...field, draft: String(current), dirty: false }, submit: null };
  }
  const settled = { ...field, draft: String(days), dirty: false };
  // An edit ending on the saved value is sent again: a save can land on the shown environment
  // and fail on another, and retyping the number is how it is retried.
  if (!field.dirty || days === field.pending) return { field: settled, submit: null };
  return { field: { ...settled, pending: days, revision: field.revision + 1 }, submit: days };
}

export function failAutoSettleDaysField(
  field: AutoSettleDaysField,
  revision: number,
): AutoSettleDaysField {
  if (field.revision !== revision) return field;
  return { ...field, pending: null, draft: field.dirty ? field.draft : String(field.saved) };
}
