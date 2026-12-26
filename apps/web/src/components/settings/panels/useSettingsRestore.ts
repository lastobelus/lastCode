import {
  DEFAULT_RESIZE_IMAGE_ATTACHMENTS,
  useResizeImageAttachments,
} from "../../../hooks/useResizeImageAttachments";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { localSidebarRowLayoutSetAt } from "../../../hooks/useDefaultTheme";
import { isElectron } from "../../../env";
import { useHiddenNavigationEntries } from "../../../hooks/useHiddenNavigationEntries";
import { useGT, useMessages } from "gt-react";
import {
  isDefaultThreadDetailsOrder,
  isDefaultThreadDetailsVisibility,
  resolveThreadDetailsOrder,
  resolveThreadDetailsVisibility,
  RESET_THREAD_DETAILS_ITEMS,
} from "../../chat/threadDetailsItems";
import { isDefaultSidebarRowLayout, resolveSidebarRowLayout } from "../../sidebar/sidebarRowLayout";
import { sameSnoozePresets } from "../SnoozePresetsSettings";
import {
  readAppearanceModePreference,
  readThemeHalves,
  readThemePreference,
  useTheme,
} from "../../../hooks/useTheme";
import { useScopedSettings, useUpdateScopedSettings } from "../useScopedSettings";
import { ensureLocalApi, readLocalApi } from "../../../localApi";
import { stackedThreadToast, toastManager } from "../../ui/toast";
import {
  buildRestoreDefaultsPatch,
  getChangedRestorableSettingLabels,
} from "../SettingsPanels.logic";

export function useSettingsRestore(onRestored?: () => void) {
  const messages = useMessages();
  const gt = useGT();
  const {
    theme,
    setTheme,
    followSystem,
    setFollowSystem,
    setThemeHalf,
    clearThemeHalves,
    themeHalves,
  } = useTheme();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const [hiddenNavigationEntries, setHiddenNavigationEntries] = useHiddenNavigationEntries();
  const [resizeImageAttachments, setResizeImageAttachments] = useResizeImageAttachments();

  const defaultSnoozePresets = DEFAULT_UNIFIED_SETTINGS.snoozePresets;
  const settingsForRestoreComparison = sameSnoozePresets(
    settings.snoozePresets,
    defaultSnoozePresets,
  )
    ? { ...settings, snoozePresets: defaultSnoozePresets }
    : settings;
  const changedSettingLabels = [
    ...(theme !== "system" ? [gt`Theme`] : []),
    ...(!followSystem ? [gt`Follow system`] : []),
    ...(themeHalves !== null ? [gt`Theme mix`] : []),
    ...getChangedRestorableSettingLabels(settingsForRestoreComparison, messages),
    ...(isElectron && !settings.hostRequestNotificationsEnabled
      ? [gt`T3 Connect join requests`]
      : []),
    ...(hiddenNavigationEntries.length > 0 ? [gt`Navigation entries`] : []),
    ...(resizeImageAttachments !== DEFAULT_RESIZE_IMAGE_ATTACHMENTS
      ? [gt`Resize image attachments`]
      : []),
    ...(!isDefaultSidebarRowLayout(resolveSidebarRowLayout(settings.sidebarRowLayout))
      ? [gt`Sidebar thread rows`]
      : []),
    ...(!isDefaultThreadDetailsVisibility(resolveThreadDetailsVisibility(settings)) ||
    !isDefaultThreadDetailsOrder(resolveThreadDetailsOrder(settings))
      ? [gt`Thread details`]
      : []),
  ];

  const restoreDefaults = async () => {
    if (changedSettingLabels.length === 0) return;
    const api = readLocalApi();
    const confirmed = await (api ?? ensureLocalApi()).dialogs.confirm(
      [
        gt`Restore default settings?`,
        gt`This will reset: ${{ settings: changedSettingLabels.join(", ") }}.`,
      ].join("\n"),
      { variant: "destructive" },
    );
    if (!confirmed) return;

    // Reset only dirty theme keys so storage failures cannot block other settings; re-read after confirmation
    // for safe rollback.
    let previousTheme = theme;
    try {
      previousTheme = readThemePreference();
    } catch {}
    const liveHalves = readThemeHalves();
    const needsThemeReset = previousTheme !== "system";
    const needsMixReset = liveHalves !== null;
    const needsFollowSystemReset = readAppearanceModePreference(previousTheme) !== "system";
    const notifyThemeRestoreFailure = () => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Couldn’t restore theme settings`,
          description: gt`Try again.`,
        }),
      );
    };
    // Restore the base preference before the mix because restoring the base clears the mix.
    const previousHalves = liveHalves;
    const rollbackThemeState = () => {
      if (needsThemeReset) setTheme(previousTheme);
      if (previousHalves?.light) setThemeHalf("light", previousHalves.light);
      if (previousHalves?.dark) setThemeHalf("dark", previousHalves.dark);
    };
    if (needsThemeReset && !setTheme("system")) {
      notifyThemeRestoreFailure();
      return;
    }
    if (needsMixReset && !clearThemeHalves()) {
      rollbackThemeState();
      notifyThemeRestoreFailure();
      return;
    }
    if (needsFollowSystemReset && !setFollowSystem(true)) {
      rollbackThemeState();
      notifyThemeRestoreFailure();
      return;
    }
    updateSettings({
      ...buildRestoreDefaultsPatch(),
      hostRequestNotificationsEnabled: DEFAULT_UNIFIED_SETTINGS.hostRequestNotificationsEnabled,
      sidebarRowLayout: DEFAULT_UNIFIED_SETTINGS.sidebarRowLayout,
      sidebarRowLayoutSetAt: localSidebarRowLayoutSetAt(),
      ...RESET_THREAD_DETAILS_ITEMS,
    });
    setHiddenNavigationEntries([]);
    setResizeImageAttachments(DEFAULT_RESIZE_IMAGE_ATTACHMENTS);
    onRestored?.();
  };

  return {
    changedSettingLabels,
    restoreDefaults,
  };
}
