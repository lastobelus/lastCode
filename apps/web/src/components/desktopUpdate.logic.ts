import { desktopTrackMismatchText } from "@t3tools/client-runtime/state/server";
import type {
  DesktopBridge,
  DesktopLocalBuildFailure,
  DesktopUpdateActionResult,
  DesktopUpdateReleaseNote,
  DesktopUpdateState,
} from "@t3tools/contracts/ipc";
import { desktopUpdateChannelOf } from "@t3tools/shared/cliRelease";
import { mSource, msg } from "gt-react";

import type { MessageResolver } from "../i18n/messages";
import { channelSwitchLabel } from "./sidebar/updateEverything.logic";

export type DesktopUpdateButtonAction = "download" | "install" | "none";

const DEFAULT_DESKTOP_RELEASE_REPOSITORY = "pingdotgg/t3code";
const GITHUB_REPOSITORY_SEGMENT = /^[A-Za-z0-9._-]+$/u;

function isValidRepositorySegment(value: string | undefined): value is string {
  return (
    value !== undefined && value !== "." && value !== ".." && GITHUB_REPOSITORY_SEGMENT.test(value)
  );
}

function desktopReleaseRepositoryUrl(repository: string | undefined): string {
  const configuredRepository = repository?.trim() ?? "";
  const [owner, name, ...extra] = configuredRepository.split("/");
  const releaseRepository =
    isValidRepositorySegment(owner) && isValidRepositorySegment(name) && extra.length === 0
      ? configuredRepository
      : DEFAULT_DESKTOP_RELEASE_REPOSITORY;
  return `https://github.com/${releaseRepository}/releases`;
}

export const MAX_LOCAL_BUILD_DIAGNOSTIC_LENGTH = 40_000;

function stripTerminalEscapeSequences(value: string): string {
  let plain = "";
  for (let index = 0; index < value.length; index += 1) {
    if (value.charCodeAt(index) !== 27) {
      plain += value[index];
      continue;
    }

    const introducer = value[index + 1];
    index += 1;
    if (introducer === "[") {
      while (index + 1 < value.length) {
        index += 1;
        const code = value.charCodeAt(index);
        if (code >= 64 && code <= 126) break;
      }
    } else if (introducer === "]") {
      while (index + 1 < value.length) {
        index += 1;
        if (value.charCodeAt(index) === 7) break;
        if (value.charCodeAt(index) === 27 && value[index + 1] === "\\") {
          index += 1;
          break;
        }
      }
    }
  }
  return plain;
}

function sanitizeLocalBuildDiagnosticValue(
  value: string,
  maxLength: number,
  preserveLines = false,
): string {
  const withoutAnsi = stripTerminalEscapeSequences(value);
  let sanitized = "";
  for (const character of withoutAnsi) {
    const codePoint = character.codePointAt(0) ?? 0;
    if (codePoint < 32 || (codePoint >= 127 && codePoint <= 159)) {
      if (preserveLines && (character === "\n" || character === "\t")) sanitized += character;
      continue;
    }
    sanitized += character;
    if (sanitized.length >= maxLength) break;
  }
  return sanitized.trim();
}

export function formatLocalBuildFailureError(error: string): string {
  return sanitizeLocalBuildDiagnosticValue(error, 32_000, true);
}

export function formatLocalBuildFailureDetails(failure: DesktopLocalBuildFailure): string {
  const context = failure.errorKind === "packaging" ? "Packaging" : "Build";
  return [
    "[lastcode:local-update] Local LastCode build failed",
    `Installed version: ${sanitizeLocalBuildDiagnosticValue(failure.currentVersion, 200)}`,
    `Target version: ${sanitizeLocalBuildDiagnosticValue(failure.targetVersion, 200)}`,
    `Checkpoint: ${sanitizeLocalBuildDiagnosticValue(failure.checkpointTag, 500)}`,
    `Last phase: ${sanitizeLocalBuildDiagnosticValue(failure.phase, 100)} · ${failure.percent}% est.`,
    `Failure context: ${context}`,
    `Error: ${formatLocalBuildFailureError(failure.error)}`,
    `Build log: ${sanitizeLocalBuildDiagnosticValue(failure.logPath, 4_096)}`,
  ]
    .join("\n")
    .slice(0, MAX_LOCAL_BUILD_DIAGNOSTIC_LENGTH);
}

export function getDesktopUpdateProgressPercent(state: DesktopUpdateState): number | null {
  return state.source === "lastcode-local"
    ? (state.localBuildProgress?.percent ?? null)
    : state.downloadPercent;
}

/** The download RPC can beat the updater's downloadedVersion event; fall back to the requested version. */
export function getDesktopUpdateDownloadedVersion(state: DesktopUpdateState): string | null {
  return state.downloadedVersion ?? state.availableVersion;
}

export function getDesktopUpdateReleaseUrl(
  version: string | null,
  repository: string | undefined = import.meta.env.T3CODE_DESKTOP_UPDATE_REPOSITORY,
): string | null {
  const normalizedVersion = version?.trim();
  if (!normalizedVersion) return null;
  return `${desktopReleaseRepositoryUrl(repository)}/tag/v${encodeURIComponent(normalizedVersion)}`;
}

/** Links a group to the release that published it, not to a guess from its version. */
export function getDesktopUpdateReleaseNoteUrl(
  releaseNote: Pick<DesktopUpdateReleaseNote, "version" | "release">,
  repository: string | undefined = import.meta.env.T3CODE_DESKTOP_UPDATE_REPOSITORY,
): string | null {
  const release = releaseNote.release;
  if (release && "upstream" in release) {
    return getDesktopUpdateReleaseUrl(releaseNote.version, DEFAULT_DESKTOP_RELEASE_REPOSITORY);
  }
  if (release?.tag.trim()) {
    const tag = release.tag.trim().split("/").map(encodeURIComponent).join("/");
    return `${desktopReleaseRepositoryUrl(repository)}/tag/${tag}`;
  }
  return getDesktopUpdateReleaseUrl(releaseNote.version, repository);
}

export function getDesktopUpdateReleaseHistoryUrl(
  repository: string | undefined = import.meta.env.T3CODE_DESKTOP_UPDATE_REPOSITORY,
): string {
  return desktopReleaseRepositoryUrl(repository);
}

export function resolveDesktopUpdateButtonAction(
  state: DesktopUpdateState,
): DesktopUpdateButtonAction {
  if (
    state.downloadedVersion &&
    (state.status === "downloaded" ||
      (state.status === "error" &&
        (state.errorContext === null || state.errorContext === "install")))
  ) {
    return "install";
  }
  if (state.status === "available") {
    return "download";
  }
  if (state.status === "error") {
    if (state.errorContext === "download" && state.availableVersion) {
      return "download";
    }
  }
  return "none";
}

export function shouldShowArm64IntelBuildWarning(state: DesktopUpdateState | null): boolean {
  return state?.hostArch === "arm64" && state.appArch === "x64";
}

export function isDesktopUpdateButtonDisabled(state: DesktopUpdateState | null): boolean {
  return state?.status === "downloading";
}

export function getArm64IntelBuildWarningDescription(
  state: DesktopUpdateState,
  resolve: MessageResolver = mSource,
): string {
  if (!shouldShowArm64IntelBuildWarning(state)) {
    return resolve(msg("This install is using the correct architecture."));
  }

  const action = resolveDesktopUpdateButtonAction(state);
  if (action === "download") {
    return resolve(
      msg(
        "This Mac has Apple Silicon, but T3 Code is still running the Intel build under Rosetta. Download the available update to switch to the native Apple Silicon build.",
      ),
    );
  }
  if (action === "install") {
    return resolve(
      msg(
        "This Mac has Apple Silicon, but T3 Code is still running the Intel build under Rosetta. Restart to install the downloaded Apple Silicon build.",
      ),
    );
  }
  return resolve(
    msg(
      "This Mac has Apple Silicon, but T3 Code is still running the Intel build under Rosetta. The next app update will replace it with the native Apple Silicon build.",
    ),
  );
}

export const manualUpdateGuidance = msg(
  "This copy can’t install updates. Run the AppImage directly or install the .deb on Ubuntu or Debian.",
);

export function getDesktopUpdateButtonTooltip(
  state: DesktopUpdateState,
  resolve: MessageResolver = mSource,
): string {
  if (
    state.notAppliedVersion !== undefined &&
    (state.status === "available" || state.status === "downloaded") &&
    getDesktopUpdateDownloadedVersion(state) === state.notAppliedVersion
  ) {
    return resolve(
      msg`Update ${{ version: state.notAppliedVersion }} did not apply. Click to retry.`,
    );
  }
  const isLocal = state.source === "lastcode-local";
  if (
    (state.status === "available" || state.status === "error") &&
    state.errorContext === "download" &&
    state.availableVersion
  ) {
    return resolve(
      isLocal
        ? msg`Local build failed for ${{ version: state.availableVersion }}. Click to retry.`
        : msg`Download failed for ${{ version: state.availableVersion }}. Click to retry.`,
    );
  }
  if (state.status === "available") {
    if (isLocal) {
      return state.availableVersion === null
        ? resolve(msg("LastCode update ready to build"))
        : resolve(msg`LastCode ${{ version: state.availableVersion }} ready to build`);
    }
    return state.availableVersion === null
      ? resolve(msg("Update available ready to download"))
      : resolve(msg`Update ${{ version: state.availableVersion }} ready to download`);
  }
  if (state.status === "downloading") {
    if (isLocal && state.localBuildProgress) {
      const { phase, percent } = state.localBuildProgress;
      return resolve(msg`${{ phase }} · ${{ percent }}% est.`);
    }
    if (typeof state.downloadPercent !== "number") {
      return resolve(isLocal ? msg("Building local nightly") : msg("Downloading update"));
    }
    const percent = Math.floor(state.downloadPercent);
    return resolve(
      isLocal
        ? msg`Building local nightly (${{ percent }}%)`
        : msg`Downloading update (${{ percent }}%)`,
    );
  }
  if (state.status === "downloaded") {
    if (state.errorContext === "install" && state.downloadedVersion) {
      return resolve(
        msg`Install failed for ${{ version: state.downloadedVersion }}. Click to retry.`,
      );
    }
    const version = state.downloadedVersion ?? state.availableVersion;
    if (isLocal) {
      return version === null
        ? resolve(msg("LastCode nightly built. Click to restart and install."))
        : resolve(msg`LastCode ${{ version }} built. Click to restart and install.`);
    }
    return version === null
      ? resolve(msg("Update ready downloaded. Click to restart and install."))
      : resolve(msg`Update ${{ version }} downloaded. Click to restart and install.`);
  }
  if (state.status === "error") {
    if (state.errorContext === "install" && state.downloadedVersion) {
      return resolve(
        msg`Install failed for ${{ version: state.downloadedVersion }}. Click to retry.`,
      );
    }
    if (state.downloadedVersion) {
      return resolve(
        msg`Update ${{ version: state.downloadedVersion }} downloaded. Click to restart and install.`,
      );
    }
    if (state.trackMismatch !== undefined) {
      return resolve(
        desktopTrackMismatchText({
          buildChannel: state.trackMismatch.buildChannel,
          savedChannel: state.channel,
        }),
      );
    }
    return state.message ?? resolve(msg("Update failed"));
  }
  if (state.status === "manual") return resolve(msg("Manual update required"));
  const disabledReason = getDesktopUpdateDisabledReason(state, undefined, resolve);
  if (disabledReason) {
    return disabledReason;
  }
  // Automatic installs need a reviewed switch. Manual notices already follow the saved track.
  const buildChannel = desktopUpdateChannelOf(state.currentVersion);
  if (state.enabled && state.status === "up-to-date" && buildChannel !== state.channel) {
    return resolve(
      msg`This ${{ build: channelSwitchLabel(buildChannel, resolve) }} build ignores ${{ track: channelSwitchLabel(state.channel, resolve) }} releases. Review the update track in Settings to finish the switch.`,
    );
  }
  if (isLocal && state.status === "idle" && state.message) {
    const checkpointRequested = msg(
      "Checkpoint requested. Check again later to pick up the result.",
    );
    return state.message === checkpointRequested ? resolve(checkpointRequested) : state.message;
  }
  return resolve(msg("Up to date"));
}

/** The hover card prints the version on its own line, so the plain titles leave it out. */
export function getDesktopUpdateCardTitle(
  state: DesktopUpdateState,
  resolve: MessageResolver = mSource,
): string {
  if (
    state.errorContext === null &&
    state.notAppliedVersion !== getDesktopUpdateDownloadedVersion(state)
  ) {
    if (state.status === "available") return resolve(msg("Update ready to download"));
    if (state.status === "downloaded") return resolve(msg("Update ready to install"));
  }
  return getDesktopUpdateButtonTooltip(state, resolve);
}

/** Local nightlies read by checkpoint number (`4301`, or `3814.1` for a revision). */
function formatDesktopUpdateShortVersion(state: DesktopUpdateState, version: string): string {
  if (state.source !== "lastcode-local") return version;
  return /-nightly\.\d{8}\.(\d+(?:\.\d+)?)$/u.exec(version)?.[1] ?? version;
}

export interface DesktopUpdatePopoverHeader {
  readonly title: string;
  readonly readiness: string;
  readonly targetVersion: string;
}

/** Names the app's target and what clicking does, in every state that offers one. */
export function getDesktopUpdatePopoverHeader(
  state: DesktopUpdateState,
  appName: string,
  resolve: MessageResolver = mSource,
): DesktopUpdatePopoverHeader | null {
  const targetVersion = getDesktopUpdateDownloadedVersion(state);
  if (!targetVersion) return null;
  const action = resolveDesktopUpdateButtonAction(state);
  if (action === "none" && state.status !== "downloading") return null;
  const isLocal = state.source === "lastcode-local";
  // Failed installs stay "downloaded" and failed downloads stay "available"; errorContext marks them.
  const readiness = (() => {
    if (state.status === "downloading") {
      if (isLocal && state.localBuildProgress) {
        const { phase, percent } = state.localBuildProgress;
        return resolve(msg`${{ phase }} · ${{ percent }}% est.`);
      }
      if (typeof state.downloadPercent !== "number") {
        return isLocal ? resolve(msg("Building")) : resolve(msg("Downloading"));
      }
      const percent = Math.floor(state.downloadPercent);
      return isLocal
        ? resolve(msg`Building · ${{ percent }}%`)
        : resolve(msg`Downloading · ${{ percent }}%`);
    }
    if (action === "install" && state.errorContext === "install") {
      return resolve(msg("Install failed · click to retry"));
    }
    if (action === "download" && state.errorContext === "download") {
      return isLocal
        ? resolve(msg("Build failed · click to retry"))
        : resolve(msg("Download failed · click to retry"));
    }
    if (state.notAppliedVersion === targetVersion) {
      return resolve(msg("Did not apply last time · click to retry"));
    }
    if (action === "download") {
      return isLocal ? resolve(msg("Ready to build")) : resolve(msg("Ready to download"));
    }
    return isLocal
      ? resolve(msg("Built and ready to install · restart required"))
      : resolve(msg("Downloaded and ready to install · restart required"));
  })();
  return {
    title: `${appName} ${formatDesktopUpdateShortVersion(state, state.currentVersion)} → ${formatDesktopUpdateShortVersion(state, targetVersion)}`,
    readiness,
    targetVersion,
  };
}

export function getDesktopUpdateInstallConfirmationMessage(
  state: Pick<DesktopUpdateState, "availableVersion" | "downloadedVersion"> &
    Partial<Pick<DesktopUpdateState, "source">>,
  resolve: MessageResolver = mSource,
): string {
  const version = state.downloadedVersion ?? state.availableVersion;
  if (state.source === "lastcode-local") {
    return version
      ? resolve(
          msg`Install update ${{ version }} and restart LastCode?

Any running tasks will be interrupted. Make sure you're ready before continuing.`,
        )
      : resolve(
          msg(
            "Install update and restart LastCode?\n\nAny running tasks will be interrupted. Make sure you're ready before continuing.",
          ),
        );
  }
  return version
    ? resolve(
        msg`Install update ${{ version }} and restart T3 Code?

Any running tasks will be interrupted. Make sure you're ready before continuing.`,
      )
    : resolve(
        msg(
          "Install update and restart T3 Code?\n\nAny running tasks will be interrupted. Make sure you're ready before continuing.",
        ),
      );
}

export function getDesktopUpdateActionError(
  result: DesktopUpdateActionResult,
  expectedVersion?: string,
  resolve: MessageResolver = mSource,
): string | null {
  if (!result.accepted) {
    return expectedVersion !== undefined && result.state.downloadedVersion !== expectedVersion
      ? getDesktopUpdateButtonTooltip(result.state, resolve)
      : null;
  }
  if (result.completed) return null;
  if (typeof result.state.message !== "string") return null;
  const message = result.state.message.trim();
  if (message.length === 0) return null;
  return result.state.source === "lastcode-local" && result.state.localBuildFailure
    ? formatLocalBuildFailureError(message)
    : message;
}

/** Why a confirmed install was refused: a different build replaced it, or it could not start yet. */
export function getDesktopUpdateInstallRefusal(
  result: DesktopUpdateActionResult,
  confirmedVersion: string | undefined,
  resolve: MessageResolver = mSource,
): string | null {
  if (result.accepted || confirmedVersion === undefined) return null;
  const current = result.state.downloadedVersion ?? result.state.availableVersion;
  if (current === confirmedVersion) {
    return resolve(
      msg`${{ confirmedVersion }} could not start installing yet, for example while an update check finishes. Try again in a moment.`,
    );
  }
  return current
    ? resolve(msg`${{ confirmedVersion }} was replaced by ${{ current }}. Review it and try again.`)
    : resolve(msg`${{ confirmedVersion }} is no longer ready to install.`);
}

export function shouldToastDesktopUpdateActionResult(result: DesktopUpdateActionResult): boolean {
  return getDesktopUpdateActionError(result) !== null;
}

/**
 * macOS can refuse the restart after installUpdate resolves; the desktop then reports it as a
 * later state with errorContext "install". Success quits the app, so this never resolves then.
 */
export async function installDesktopUpdate(
  bridge: Pick<DesktopBridge, "installUpdate" | "onUpdateState">,
  expectedVersion?: string,
): Promise<DesktopUpdateActionResult> {
  let awaitingFailure = false;
  let reportFailure: (state: DesktopUpdateState) => void = () => {};
  const failure = new Promise<DesktopUpdateState>((resolve) => {
    reportFailure = resolve;
  });
  const unsubscribe = bridge.onUpdateState((state) => {
    if (awaitingFailure && state.errorContext === "install") reportFailure(state);
  });
  try {
    const result = await bridge.installUpdate(expectedVersion);
    if (!result.accepted || result.completed || getDesktopUpdateActionError(result) !== null) {
      return result;
    }
    awaitingFailure = true;
    return { ...result, state: await failure };
  } finally {
    unsubscribe();
  }
}

export function shouldHighlightDesktopUpdateError(state: DesktopUpdateState | null): boolean {
  if (!state || state.status !== "error") return false;
  return state.errorContext === "download" || state.errorContext === "install";
}

export function canCheckForUpdate(state: DesktopUpdateState | null): boolean {
  if (!state) return false;
  return (
    state.status !== "checking" && state.status !== "downloading" && state.status !== "disabled"
  );
}

/** `managedDenial` is this machine's policy refusing updates (`managedUpdatesDenial`); it wins. */
export function getDesktopUpdateDisabledReason(
  state: Pick<DesktopUpdateState, "enabled" | "status" | "message"> | null,
  managedDenial?: string,
  resolve: MessageResolver = mSource,
): string | null {
  if (managedDenial !== undefined) return managedDenial;
  if (!state || state.status !== "disabled") return null;
  return (
    state.message?.trim() || resolve(msg("Automatic updates are not available in this build."))
  );
}

export function getDesktopUpdateIdleTooltip(
  state: DesktopUpdateState | null,
  managedDenial?: string,
  resolve: MessageResolver = mSource,
) {
  const disabledReason = getDesktopUpdateDisabledReason(state, managedDenial, resolve);
  if (disabledReason) {
    return { title: resolve(msg("Updates unavailable")), detail: disabledReason };
  }
  return {
    title: resolve(msg("Check for updates")),
    // A failed check leaves no offer to show, so the idle button says why.
    detail: state?.status === "error" ? getDesktopUpdateButtonTooltip(state, resolve) : null,
  };
}
