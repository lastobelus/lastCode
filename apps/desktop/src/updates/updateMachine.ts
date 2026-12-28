import type {
  DesktopLocalBuildFailure,
  DesktopLocalBuildProgress,
  DesktopRuntimeInfo,
  DesktopUpdateChannel,
  DesktopUpdateReleaseNote,
  DesktopUpdateState,
} from "@t3tools/contracts/ipc";

function nextStatusAfterDownloadFailure(
  currentState: DesktopUpdateState,
): DesktopUpdateState["status"] {
  return currentState.availableVersion ? "available" : "error";
}

// A mismatch describes only the check that found it.
function withoutTrackMismatch({
  trackMismatch: _trackMismatch,
  ...state
}: DesktopUpdateState): DesktopUpdateState {
  return state;
}

function getCanRetryAfterDownloadFailure(currentState: DesktopUpdateState): boolean {
  return currentState.availableVersion !== null;
}

export function createInitialDesktopUpdateState(
  currentVersion: string,
  runtimeInfo: DesktopRuntimeInfo,
  channel: DesktopUpdateChannel,
): DesktopUpdateState {
  return {
    enabled: false,
    source: "hosted",
    status: "disabled",
    channel,
    currentVersion,
    hostArch: runtimeInfo.hostArch,
    appArch: runtimeInfo.appArch,
    runningUnderArm64Translation: runtimeInfo.runningUnderArm64Translation,
    availableVersion: null,
    downloadedVersion: null,
    releaseNotes: [],
    omittedReleaseCount: 0,
    downloadPercent: null,
    localBuildProgress: null,
    localBuildFailure: null,
    checkedAt: null,
    message: null,
    errorContext: null,
    canRetry: false,
  };
}

/** A check that reached its source; clears any earlier refresh failure. */
export function recordSuccessfulDesktopUpdateCheck(
  state: DesktopUpdateState,
  checkedAt: string,
): DesktopUpdateState {
  const { refreshFailure: _resolved, ...next } = state;
  return { ...next, checkedAt, checkSucceededAt: checkedAt };
}

export function reduceDesktopUpdateStateOnCheckStart(
  state: DesktopUpdateState,
  checkedAt: string,
): DesktopUpdateState {
  const hasDownloadedUpdate = state.downloadedVersion !== null;
  return {
    ...withoutTrackMismatch(state),
    status: "checking",
    checkedAt,
    releaseNotes: hasDownloadedUpdate ? state.releaseNotes : [],
    omittedReleaseCount: hasDownloadedUpdate ? state.omittedReleaseCount : 0,
    message: null,
    downloadPercent: hasDownloadedUpdate ? 100 : null,
    localBuildProgress: null,
    localBuildFailure: null,
    errorContext: null,
    canRetry: false,
  };
}

export function reduceDesktopUpdateStateOnCheckFailure(
  state: DesktopUpdateState,
  message: string,
  checkedAt: string,
  trackMismatch?: DesktopUpdateState["trackMismatch"],
): DesktopUpdateState {
  if (state.downloadedVersion !== null) {
    return {
      ...withoutTrackMismatch(state),
      status: "downloaded",
      message: null,
      checkedAt,
      refreshFailure: message,
      downloadPercent: 100,
      errorContext: null,
      canRetry: true,
    };
  }

  const { refreshFailure: _shownAsError, ...rest } = state;
  return {
    ...withoutTrackMismatch(rest),
    status: "error",
    message,
    checkedAt,
    downloadPercent: null,
    localBuildProgress: null,
    localBuildFailure: null,
    errorContext: "check",
    canRetry: true,
    ...(trackMismatch === undefined ? {} : { trackMismatch }),
  };
}

export function reduceDesktopUpdateStateOnUpdateAvailable(
  state: DesktopUpdateState,
  version: string,
  checkedAt: string,
  releaseNotes: ReadonlyArray<DesktopUpdateReleaseNote> = [],
  omittedReleaseCount = 0,
): DesktopUpdateState {
  const isDownloadedVersion = state.downloadedVersion === version;
  const preserveReleaseNotes = isDownloadedVersion && releaseNotes.length === 0;
  return {
    ...recordSuccessfulDesktopUpdateCheck(withoutTrackMismatch(state), checkedAt),
    status: isDownloadedVersion ? "downloaded" : "available",
    availableVersion: version,
    downloadedVersion: isDownloadedVersion ? version : null,
    releaseNotes: preserveReleaseNotes ? state.releaseNotes : releaseNotes,
    omittedReleaseCount: preserveReleaseNotes ? state.omittedReleaseCount : omittedReleaseCount,
    downloadPercent: isDownloadedVersion ? 100 : null,
    localBuildProgress: null,
    localBuildFailure: null,
    checkedAt,
    message: null,
    errorContext: null,
    canRetry: isDownloadedVersion,
  };
}

export function reduceDesktopUpdateStateOnNoUpdate(
  current: DesktopUpdateState,
  checkedAt: string,
): DesktopUpdateState {
  const state = recordSuccessfulDesktopUpdateCheck(current, checkedAt);
  if (state.downloadedVersion !== null) {
    return {
      ...withoutTrackMismatch(state),
      status: "downloaded",
      availableVersion: state.downloadedVersion,
      downloadPercent: 100,
      checkedAt,
      message: null,
      errorContext: null,
      canRetry: true,
    };
  }

  return {
    ...withoutTrackMismatch(state),
    status: "up-to-date",
    availableVersion: null,
    downloadedVersion: null,
    releaseNotes: [],
    omittedReleaseCount: 0,
    downloadPercent: null,
    localBuildProgress: null,
    localBuildFailure: null,
    checkedAt,
    message: null,
    errorContext: null,
    canRetry: false,
  };
}

export function reduceDesktopUpdateStateOnDownloadStart(
  state: DesktopUpdateState,
  downloadPercent: number | null = 0,
): DesktopUpdateState {
  return {
    ...withoutTrackMismatch(state),
    status: "downloading",
    downloadPercent,
    localBuildProgress: null,
    localBuildFailure: null,
    message: null,
    errorContext: null,
    canRetry: false,
  };
}

export function reduceDesktopUpdateStateOnDownloadFailure(
  state: DesktopUpdateState,
  message: string,
): DesktopUpdateState {
  return {
    ...withoutTrackMismatch(state),
    status: nextStatusAfterDownloadFailure(state),
    message,
    downloadPercent: null,
    localBuildProgress: null,
    localBuildFailure: null,
    errorContext: "download",
    canRetry: getCanRetryAfterDownloadFailure(state),
  };
}

export function reduceDesktopUpdateStateOnDownloadProgress(
  state: DesktopUpdateState,
  percent: number,
): DesktopUpdateState {
  return {
    ...withoutTrackMismatch(state),
    status: "downloading",
    downloadPercent: percent,
    localBuildProgress: null,
    localBuildFailure: null,
    message: null,
    errorContext: null,
    canRetry: false,
  };
}

export function reduceDesktopUpdateStateOnDownloadComplete(
  state: DesktopUpdateState,
  version: string,
): DesktopUpdateState {
  return {
    ...withoutTrackMismatch(state),
    status: "downloaded",
    availableVersion: version,
    downloadedVersion: version,
    downloadPercent: 100,
    localBuildProgress: null,
    localBuildFailure: null,
    message: null,
    errorContext: null,
    canRetry: true,
  };
}

export function reduceDesktopUpdateStateOnDownloadLost(
  state: DesktopUpdateState,
): DesktopUpdateState {
  if (state.downloadedVersion === null) return state;
  return {
    ...withoutTrackMismatch(state),
    status: "available",
    availableVersion: state.downloadedVersion,
    downloadedVersion: null,
    downloadPercent: null,
    message: null,
    errorContext: null,
    canRetry: false,
  };
}

export function reduceDesktopUpdateStateOnLocalBuildStart(
  state: DesktopUpdateState,
  progress: DesktopLocalBuildProgress,
): DesktopUpdateState {
  return {
    ...state,
    status: "downloading",
    downloadPercent: null,
    localBuildProgress: progress,
    localBuildFailure: null,
    message: null,
    errorContext: null,
    canRetry: false,
  };
}

export function reduceDesktopUpdateStateOnLocalBuildProgress(
  state: DesktopUpdateState,
  progress: DesktopLocalBuildProgress,
): DesktopUpdateState {
  if (
    state.source !== "lastcode-local" ||
    state.status !== "downloading" ||
    state.localBuildProgress?.checkpointTag !== progress.checkpointTag ||
    progress.percent < state.localBuildProgress.percent
  ) {
    return state;
  }
  return {
    ...state,
    downloadPercent: null,
    localBuildProgress: progress,
  };
}

export function reduceDesktopUpdateStateOnLocalBuildFailure(
  state: DesktopUpdateState,
  failure: DesktopLocalBuildFailure,
): DesktopUpdateState {
  return {
    ...state,
    status: "error",
    downloadPercent: null,
    localBuildProgress: {
      checkpointTag: failure.checkpointTag,
      phase: failure.phase,
      percent: failure.percent,
      errorKind: failure.errorKind,
    },
    localBuildFailure: failure,
    message: failure.error,
    errorContext: "download",
    canRetry: true,
  };
}

export function reduceDesktopUpdateStateOnInstallFailure(
  state: DesktopUpdateState,
  message: string,
): DesktopUpdateState {
  return {
    ...withoutTrackMismatch(state),
    status: "downloaded",
    message,
    errorContext: "install",
    canRetry: true,
  };
}

export interface DesktopUpdateInstallRecord {
  readonly fromVersion: string;
  readonly targetVersion: string;
}

export function resolveNotAppliedInstallVersion(
  record: DesktopUpdateInstallRecord,
  appVersion: string,
): string | null {
  return record.fromVersion === appVersion && record.targetVersion !== appVersion
    ? record.targetVersion
    : null;
}
