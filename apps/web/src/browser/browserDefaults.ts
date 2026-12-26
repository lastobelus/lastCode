import {
  DEFAULT_BROWSER_PROFILE_ID,
  resolveBrowserProfiles,
  type BrowserProfile,
} from "@t3tools/contracts/browserProfile";
import type { DesktopPreviewTabDefaults } from "@t3tools/contracts/ipc";
import type {
  PreviewAppearancePreference,
  PreviewViewportSetting,
  PreviewZoomFactor,
} from "@t3tools/contracts/preview";
import {
  PreviewAutomationProfileError,
  type PreviewAutomationOpenInput,
} from "@t3tools/contracts/previewAutomation";

import {
  ensureClientSettingsHydrated,
  getClientSettings,
  useClientSettings,
} from "~/hooks/useSettings";

import { resolveResponsiveBrowserViewportSize } from "./browserViewportLayout";

export interface BrowserDefaults {
  readonly viewport: PreviewViewportSetting;
  readonly zoomFactor: PreviewZoomFactor;
  readonly appearance: PreviewAppearancePreference;
  readonly autoShowFloatingPreview: boolean;
  readonly profiles: ReadonlyArray<BrowserProfile>;
  readonly profileId: string;
}

const toBrowserDefaults = (settings: {
  readonly browserDefaultViewport: PreviewViewportSetting;
  readonly browserDefaultZoomFactor: PreviewZoomFactor;
  readonly browserDefaultAppearance: PreviewAppearancePreference;
  readonly browserAutoShowFloatingPreview: boolean;
  readonly browserProfiles: ReadonlyArray<BrowserProfile>;
  readonly browserDefaultProfileId: string;
}): BrowserDefaults => {
  const profiles = resolveBrowserProfiles(settings.browserProfiles);
  return {
    viewport: settings.browserDefaultViewport,
    zoomFactor: settings.browserDefaultZoomFactor,
    appearance: settings.browserDefaultAppearance,
    autoShowFloatingPreview: settings.browserAutoShowFloatingPreview,
    profiles,
    profileId:
      profiles.find(
        (profile) =>
          profile.id === settings.browserDefaultProfileId && profile.kind !== "incognito",
      )?.id ?? DEFAULT_BROWSER_PROFILE_ID,
  };
};

export function getBrowserDefaults(): BrowserDefaults {
  return toBrowserDefaults(getClientSettings());
}

/** New tabs retain their initial defaults, so wait for settings hydration. Read failures reject. */
export async function resolveBrowserDefaults(): Promise<BrowserDefaults> {
  await ensureClientSettingsHydrated();
  return getBrowserDefaults();
}

export function useBrowserDefaults(): BrowserDefaults {
  return useClientSettings(toBrowserDefaults);
}

export function browserDefaultTabState(defaults: BrowserDefaults): DesktopPreviewTabDefaults {
  return { zoomFactor: defaults.zoomFactor, colorScheme: defaults.appearance };
}

/** Explicit selection must resolve to an existing identity, never the fallback default. */
export function resolveBrowserOpenProfileId(
  input: Pick<PreviewAutomationOpenInput, "profileId" | "profileName">,
  defaults: BrowserDefaults,
): string | undefined {
  if (input.profileId === undefined && input.profileName === undefined) return undefined;
  const matches = defaults.profiles.filter((profile) =>
    input.profileId !== undefined
      ? profile.id === input.profileId
      : profile.name === input.profileName,
  );
  if (matches.length === 0) {
    throw new PreviewAutomationProfileError({
      reason: "unknown",
      detail: `Browser profile ${JSON.stringify(input.profileId ?? input.profileName)} does not exist on this desktop. Call preview_profiles to list available profiles.`,
    });
  }
  if (matches.length > 1) {
    throw new PreviewAutomationProfileError({
      reason: "ambiguous",
      detail: `Browser profile name ${JSON.stringify(input.profileName)} matches multiple profiles. Use profileId: ${matches.map((profile) => JSON.stringify(profile.id)).join(", ")}.`,
    });
  }
  return matches[0]!.id;
}

const FALLBACK_RESPONSIVE_VIEWPORT_SIZE = { width: 1024, height: 768 } as const;

export function browserResponsiveViewportForToggle(input: {
  readonly defaults?: BrowserDefaults;
  readonly panelRect: { readonly width: number; readonly height: number } | null;
  readonly zoomFactor: number | undefined;
}): PreviewViewportSetting {
  const defaults = input.defaults ?? getBrowserDefaults();
  if (defaults.viewport._tag !== "fill") return defaults.viewport;
  const size = input.panelRect
    ? resolveResponsiveBrowserViewportSize(input.panelRect, input.zoomFactor)
    : FALLBACK_RESPONSIVE_VIEWPORT_SIZE;
  return { _tag: "freeform", ...size };
}
