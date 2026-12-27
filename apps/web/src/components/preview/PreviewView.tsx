import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  settlePromise,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import {
  DEFAULT_BROWSER_PROFILE_ID,
  INCOGNITO_BROWSER_PROFILE_ID,
} from "@t3tools/contracts/browserProfile";
import { PROVIDER_SEND_TURN_MAX_FILE_BYTES } from "@t3tools/contracts/chatAttachment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  DesktopPreviewAnnotationVoiceConfig,
  DesktopPreviewScreenshotArtifact,
  PreviewAnnotationPayload,
} from "@t3tools/contracts/ipc";
import {
  FILL_PREVIEW_VIEWPORT,
  DEFAULT_PREVIEW_ZOOM_FACTOR,
  PREVIEW_ZOOM_LEVELS,
  type PreviewAdjustInput,
} from "@t3tools/contracts/preview";
import { previewStreamDownloadUrl } from "@t3tools/client-runtime/preview/server-browser-stream";
import {
  normalizePreviewUrl,
  isPreviewUrlNormalizationError,
  resolveAddressBarInput,
  previewPdfAssetUrl,
  resolveSearchUrlTemplate,
} from "@t3tools/shared/preview";
import { msg, T, useGT, useMessages, type M } from "gt-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import {
  BROWSER_HISTORY_MAX_ENTRIES_PER_PROJECT,
  recordVisitForThread,
  removeUrlForThread,
  useThreadRecentHistory,
} from "~/browserHistoryStore";
import { type ComposerImageAttachment, useComposerDraftStore } from "~/composerDraftStore";
import { capturePreviewAnnotationScreenshot } from "~/lib/previewAnnotation";
import { readComposerImageBytes } from "../chat/composerAttachmentFiles";
import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { getClientSettings } from "~/hooks/useSettings";
import { textDirection } from "~/textDirection";
import {
  previewNavStatus,
  rememberPreviewUrl,
  updatePreviewServerSnapshot,
  useThreadPreviewState,
  readThreadPreviewState,
} from "~/previewStateStore";
import {
  resolveDiscoveredServerUrl,
  resolveExternalServerUrl,
} from "~/browser/browserTargetResolver";
import { environmentCatalog } from "~/connection/catalog";
import { isElectron } from "~/env";
import { useEnvironmentSupportsServerBrowser } from "~/state/entities";
import {
  useEnvironmentHttpBaseUrl,
  useEnvironmentMachine,
  usePrimaryEnvironmentId,
} from "~/state/environments";
import { previewEnvironment } from "~/state/preview";
import { usePreviewStreamAccess } from "~/state/previewStream";
import { useAtomCommand } from "~/state/use-atom-command";
import { browserMiniPlayerSource, usePreviewMiniPlayerStore } from "~/previewMiniPlayerStore";
import { readEnvironmentScope, useEnvironmentScope } from "~/state/session";
import { startPanelOpen, useRightPanelStore } from "~/rightPanelStore";
import { effectiveShortcutsForCommand, shortcutLabelForCommand } from "~/keybindings";
import { randomUUID, cn } from "~/lib/utils";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { PreviewAnnotationSpeech } from "./PreviewAnnotationSpeech";
import { previewBridge } from "./previewBridge";
import { subscribePreviewAction } from "./previewActionBus";
import { isHiddenFromPanel } from "./agentOpenedPreviews";
import { closePreviewSession } from "./closePreviewSession";
import { openPreviewSession } from "./openPreviewSession";
import { showPreviewPopup } from "./showPreviewPopup";
import { PreviewChromeRow } from "./PreviewChromeRow";
import { PreviewEmptyState } from "./PreviewEmptyState";
import { PreviewMoreMenu, type PreviewMoreMenuActions } from "./PreviewMoreMenu";
import { commitBrowserViewportChange } from "~/browser/browserViewportActions";
import { browserResponsiveViewportForToggle, useBrowserDefaults } from "~/browser/browserDefaults";
import { BrowserDeviceToolbar } from "~/browser/BrowserDeviceToolbar";
import { lockedViewportAspectRatio } from "~/browser/browserDeviceToolbarState";
import { BROWSER_DEVICE_TOOLBAR_HEIGHT } from "~/browser/browserViewportLayout";
import { useBrowserLayoutZoomFactor } from "~/browser/useBrowserLayoutZoomFactor";
import { previewRuntimeTabId } from "~/browser/previewRuntimeTabId";
import { isBrowserSettingsReadError } from "~/browser/openFileInPreview";
import { PreviewFileNotShown, PreviewUnreachable } from "./PreviewUnreachable";
import type { MessageResolver } from "~/i18n/messages";
import { revealInFileExplorerLabel } from "./fileExplorerLabel";
import { EnvironmentMachineIcon } from "~/components/EnvironmentMachineIcon";
import { Badge } from "~/components/ui/badge";
import { BrowserSurfaceSlot } from "~/browser/BrowserSurfaceSlot";
import { toggleDesktopTabDevTools } from "~/browser/desktopTabLifetime";
import {
  alternatePreviewRuntime,
  rendersServerTabNatively,
  useDesktopLoadsLoopback,
  useRendersServerTabNatively,
} from "~/browser/previewRuntime";
import { ServerBrowserSurface, type ServerBrowserHandle } from "~/browser/ServerBrowserSurface";
import { useBrowserSurfaceStore } from "~/browser/browserSurfaceStore";
import { usePreviewSession } from "./usePreviewSession";
import { ZoomIndicator } from "./ZoomIndicator";
import { AgentBrowserCursor } from "./AgentBrowserCursor";
import { PreviewFindBar } from "./PreviewFindBar";
import {
  findActiveBrowserRecordingRuntimeTabId,
  isBrowserRecordingStartCancelledError,
  startBrowserRecording,
  stopBrowserRecording,
  type SavedBrowserRecording,
  useActiveBrowserRecordingTabIds,
} from "~/browser/browserRecording";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { useComposerHandleContext } from "~/composerHandleContext";
import {
  fileAttachmentTooLargeMessage,
  uploadTooLargeMessage,
} from "@t3tools/client-runtime/state/attachments";
import { observeResize } from "~/lib/observeResize";
import { isEditableFocused } from "~/lib/editableFocus";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import {
  hostedPreviewNavigationUrl,
  selectHostedPreview,
  type PreparedHostedPreview,
} from "@t3tools/client-runtime/preview-hosting";
import { openPreparedExternalUrl } from "~/browser/openPreparedExternalUrl";
import {
  completeHostedPreviewRefresh,
  useHostedPreviewRefresh,
} from "~/browser/hostedPreviewRefresh";
import { stripPreviewBootstrapTokenFromUrl } from "@t3tools/shared/remote";
import { useThreadPreviewLeases } from "~/state/previewHosting";
import { prepareHostedPreview } from "./previewHostingRecovery";
import {
  ensureDesktopBrowserTab,
  useDesktopBrowserDemandFailure,
} from "~/browser/desktopBrowserDemand";
import { preparedPreviewOpenTarget } from "~/browser/preparedPreviewOpenTarget";
import {
  clearPreviewRecoveryRequest,
  requestPreviewRecovery,
  usePreviewRecoveryRequest,
} from "./previewRecoveryRequest";

type SavedCaptureArtifact = Pick<
  DesktopPreviewScreenshotArtifact | SavedBrowserRecording,
  "id" | "path" | "mimeType" | "sizeBytes"
> &
  Pick<SavedBrowserRecording, "blob">;

function reportHostedPreviewFailure(cause: unknown, m: M) {
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title: m(msg("Unable to restore preview")),
      description: cause instanceof Error ? cause.message : String(cause),
    }),
  );
}

interface Props {
  threadRef: ScopedThreadRef;
  tabId?: string | null;
  configuredUrls?: ReadonlyArray<string> | undefined;
  visible: boolean;
  onSendAnnotation?: (
    annotation: PreviewAnnotationPayload,
    image: ComposerImageAttachment | null,
  ) => void;
}

function previewProfileName(
  profiles: ReadonlyArray<{ readonly id: string; readonly name: string }>,
  profileId: string,
  resolve: MessageResolver,
): string {
  return (
    profiles.find((profile) => profile.id === profileId)?.name ?? resolve(msg("Removed profile"))
  );
}

/** Resolves stream access only while a server tab shows a file it downloaded. */
function ServerTabFileNotShown(props: {
  readonly threadRef: ScopedThreadRef;
  readonly tabId: string;
  readonly url: string;
  readonly download: { readonly id: string; readonly fileName: string };
}) {
  const access = usePreviewStreamAccess(props.threadRef.environmentId);
  return (
    <PreviewFileNotShown
      url={props.url}
      fileName={props.download.fileName}
      downloadUrl={
        access
          ? previewStreamDownloadUrl(
              { access, threadId: props.threadRef.threadId, tabId: props.tabId },
              props.download.id,
            )
          : null
      }
      onOpen={() =>
        void openPreparedExternalUrl(props.url, async () =>
          hostedPreviewNavigationUrl(await prepareHostedPreview(props.threadRef, props.url)),
        ).catch(() => undefined)
      }
    />
  );
}

function focusPreviewWebview(runtimeTabId: string) {
  document
    .querySelector<HTMLElement>(`[data-preview-viewport="${CSS.escape(runtimeTabId)}"] webview`)
    ?.focus();
}

function focusPreviewPage(runtimeTabId: string) {
  const active = document.activeElement;
  if (
    active &&
    active !== document.body &&
    !active.closest("[data-preview-panel-mode], [data-browser-surface-overlay]")
  ) {
    return;
  }
  focusPreviewWebview(runtimeTabId);
}

export function PreviewView({
  threadRef,
  tabId: requestedTabId,
  configuredUrls,
  visible,
  onSendAnnotation,
}: Props) {
  const gt = useGT();
  const messages = useMessages();
  const urlInputRef = useRef<HTMLInputElement | null>(null);
  const [find, setFind] = useState<{ tabId: string; requestId: number } | null>(null);
  const [pickActive, setPickActive] = useState(false);
  const canSendAnnotation =
    useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope) &&
    Boolean(onSendAnnotation);
  const activeRecordingTabIds = useActiveBrowserRecordingTabIds();
  const pickActiveRef = useRef<{ cancelled: boolean } | null>(null);
  const [annotationVoice, setAnnotationVoice] =
    useState<DesktopPreviewAnnotationVoiceConfig | null>(null);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const previewState = useThreadPreviewState(threadRef);
  const recentHistoryEntries = useThreadRecentHistory(
    threadRef,
    BROWSER_HISTORY_MAX_ENTRIES_PER_PROJECT,
  );
  const addPreviewAnnotation = useComposerDraftStore((store) => store.addPreviewAnnotation);
  const addImage = useComposerDraftStore((store) => store.addImage);
  const composerRef = useComposerHandleContext();
  const isMountedRef = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Pending browser recovery must not select or navigate a tab after unmount.
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);
  const environmentHttpBaseUrl = useEnvironmentHttpBaseUrl(threadRef.environmentId);
  const open = useAtomCommand(previewEnvironment.open);
  const closePreview = useAtomCommand(previewEnvironment.close, "preview close");
  const environmentLabel = useAtomValue(
    environmentCatalog.catalogValueAtom,
    (catalog) => catalog.entries.get(threadRef.environmentId)?.target.label ?? null,
  );
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const serverBrowser = useEnvironmentSupportsServerBrowser(threadRef.environmentId);
  const desktopLoadsLoopback = useDesktopLoadsLoopback(threadRef.environmentId);
  const adjust = useAtomCommand(previewEnvironment.adjust, "preview appearance or zoom");

  usePreviewSession(threadRef);

  const tabId = requestedTabId ?? previewState.activeTabId;
  const requestedHostedRefresh = useHostedPreviewRefresh(threadRef, tabId);
  const runtimeTabId = tabId
    ? previewRuntimeTabId(threadRef, previewState.serverEpoch, tabId)
    : null;
  if (find !== null && find.tabId !== runtimeTabId) setFind(null);
  const recordingRuntimeTabId =
    tabId && runtimeTabId
      ? activeRecordingTabIds.has(runtimeTabId)
        ? runtimeTabId
        : findActiveBrowserRecordingRuntimeTabId(threadRef, tabId)
      : null;
  const snapshot = tabId ? (previewState.sessions[tabId] ?? null) : null;
  // Server tabs stream unless this desktop owns their authoritative native backing page.
  const nativeServerTab = useRendersServerTabNatively(threadRef.environmentId, snapshot);
  const isServerTab = snapshot?.runtime === "server" && !nativeServerTab;
  const serverOwnsRendering = snapshot?.runtime === "server";
  const serverSurfaceRef = useRef<ServerBrowserHandle | null>(null);
  const serverSurfaceBoxRef = useRef<HTMLDivElement | null>(null);
  const [serverAspectRatio, setServerAspectRatio] = useState<number | null>(null);
  const [serverToolbarWidth, setServerToolbarWidth] = useState(0);
  const serverToolbarShown =
    snapshot?.runtime === "server" && (snapshot.viewport ?? FILL_PREVIEW_VIEWPORT)._tag !== "fill";
  const serverBodyRef = useRef<HTMLDivElement | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ResizeObserver on the server preview body sizes the viewport toolbar
  useEffect(() => {
    const element = serverBodyRef.current;
    if (!element || !serverToolbarShown) return;
    return observeResize(element, ([entry]) =>
      setServerToolbarWidth(Math.max(1, Math.round(entry?.contentRect.width ?? 0))),
    );
  }, [serverToolbarShown]);
  const [serverControlledTabId, setServerControlledTabId] = useState<string | null>(null);
  const serverInputDisabled = isServerTab && serverControlledTabId !== runtimeTabId;
  const [serverStreamSettledTabId, setServerStreamSettledTabId] = useState<string | null>(null);
  // A desktop page that mounted before its tab went headless leaves its stale state here.
  const desktopOverlay =
    tabId && !isServerTab ? (previewState.desktopByTabId[tabId] ?? null) : null;
  const layoutZoomFactor = useBrowserLayoutZoomFactor(desktopOverlay?.zoomFactor ?? 1);
  const canonicalNavStatus = previewNavStatus(snapshot, desktopOverlay);
  const nativeDemandFailure = useDesktopBrowserDemandFailure(isServerTab ? null : runtimeTabId);
  const navStatus =
    nativeDemandFailure !== null && canonicalNavStatus._tag !== "Idle"
      ? {
          _tag: "LoadFailed" as const,
          url: canonicalNavStatus.url,
          title: canonicalNavStatus.title,
          code: -1,
          description: nativeDemandFailure,
        }
      : canonicalNavStatus;
  const url = navStatus._tag === "Idle" ? "" : navStatus.url;
  const recoveryRequest = usePreviewRecoveryRequest(threadRef, url, tabId ?? undefined);
  const loading = desktopOverlay?.loading ?? navStatus._tag === "Loading";
  const canGoBack = desktopOverlay?.canGoBack ?? snapshot?.canGoBack ?? false;
  const canGoForward = desktopOverlay?.canGoForward ?? snapshot?.canGoForward ?? false;
  const refreshDisabled = navStatus._tag === "Idle";
  const isUnreachable = navStatus._tag === "LoadFailed";
  const showEmptyState = navStatus._tag === "Idle";
  const serverStreamPending =
    isServerTab && !showEmptyState && !isUnreachable && serverStreamSettledTabId !== runtimeTabId;
  const controller = desktopOverlay?.controller ?? "none";
  const viewport = snapshot?.viewport ?? FILL_PREVIEW_VIEWPORT;
  const serverLockedAspectRatio = lockedViewportAspectRatio(serverAspectRatio, viewport);
  if (viewport._tag !== "fill" && serverLockedAspectRatio !== serverAspectRatio) {
    setServerAspectRatio(serverLockedAspectRatio);
  }
  const browserDefaults = useBrowserDefaults();
  // IPC interprets undefined profile ids as all profiles.
  const activeProfileId = snapshot?.profileId ?? DEFAULT_BROWSER_PROFILE_ID;
  const activeProfileName = previewProfileName(browserDefaults.profiles, activeProfileId, messages);
  // Desktop and server browsers keep separate cookies under the same profile name.
  // Only the desktop app can show both.
  const hasTabInOtherBrowser =
    isElectron &&
    snapshot !== null &&
    Object.values(previewState.sessions).some(
      (session) =>
        !isHiddenFromPanel(session, previewState.closingTabIds) &&
        isServerTab !==
          (session.runtime === "server" &&
            !rendersServerTabNatively(threadRef.environmentId, primaryEnvironmentId, session)),
    );
  const environmentMachine = useEnvironmentMachine(threadRef.environmentId);
  const serverBrowserName =
    (threadRef.environmentId === primaryEnvironmentId ? null : environmentLabel) ??
    messages(msg("Server"));
  const profileLocation =
    !isElectron || snapshot === null
      ? null
      : isServerTab
        ? serverBrowserName
        : messages(msg("Desktop app"));
  const profileLabel = (
    <>
      <bdi>{activeProfileName}</bdi>
      {profileLocation === null ? null : (
        <>
          {" · "}
          <bdi>{profileLocation}</bdi>
        </>
      )}
    </>
  );
  const panelRect = useBrowserSurfaceStore((state) =>
    runtimeTabId ? (state.byTabId[runtimeTabId]?.rect ?? null) : null,
  );

  const failedUrlsByTab = useRef(new Map<string, string>());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Successful browser navigation clears the external recovery request registry.
  useEffect(() => {
    if (!runtimeTabId) return;
    if (navStatus._tag === "LoadFailed") {
      failedUrlsByTab.current.set(runtimeTabId, navStatus.url);
      return;
    }
    if (navStatus._tag !== "Success") return;
    const owner = { environmentId: threadRef.environmentId, threadId: threadRef.threadId };
    const failedUrl = failedUrlsByTab.current.get(runtimeTabId);
    // A restored URL can redirect; the final destination is not the request key.
    if (failedUrl) clearPreviewRecoveryRequest(owner, failedUrl);
    clearPreviewRecoveryRequest(owner, navStatus.url);
    failedUrlsByTab.current.delete(runtimeTabId);
  }, [navStatus, runtimeTabId, threadRef.environmentId, threadRef.threadId]);
  // Recovery must not override a newer address, tab, or environment.
  const navigationIdentity = JSON.stringify([runtimeTabId, url, environmentHttpBaseUrl, visible]);
  const navigationSequence = useRef({ identity: navigationIdentity, value: 0 });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Invalidate pending browser navigation when its destination changes or the panel unmounts.
  useEffect(() => {
    if (navigationSequence.current.identity !== navigationIdentity) {
      navigationSequence.current = {
        identity: navigationIdentity,
        value: navigationSequence.current.value + 1,
      };
    }
    return () => {
      navigationSequence.current.value += 1;
    };
  }, [navigationIdentity]);

  /** Resolves to the profile of the tab that loaded the URL, or null when nothing opened. */
  const navigateToResolvedUrl = async (resolvedUrl: string, keepEditableFocus = false) => {
    const sequence = ++navigationSequence.current.value;
    if (isServerTab && serverSurfaceRef.current) {
      if (serverInputDisabled) return null;
      const prepared = await prepareHostedPreview(threadRef, resolvedUrl);
      if (sequence !== navigationSequence.current.value) return null;
      serverSurfaceRef.current.navigate(hostedPreviewNavigationUrl(prepared, resolvedUrl));
      rememberPreviewUrl(threadRef, resolvedUrl);
      return activeProfileId;
    }
    if (runtimeTabId && previewBridge) {
      await ensureDesktopBrowserTab(runtimeTabId, resolvedUrl);
      if (sequence !== navigationSequence.current.value) return null;
      const prepared = await prepareHostedPreview(threadRef, resolvedUrl);
      if (sequence !== navigationSequence.current.value) return null;
      // The bridge mirrors the resolved URL back to the server.
      await previewBridge.navigate(runtimeTabId, hostedPreviewNavigationUrl(prepared));
      if (sequence !== navigationSequence.current.value) return null;
      rememberPreviewUrl(threadRef, prepared.url);
      // A clicked card unmounts and focus recovery lands in the address field, so there a
      // focused field does not mean the user is typing.
      if (!keepEditableFocus || !isEditableFocused()) focusPreviewPage(runtimeTabId);
      return activeProfileId;
    }
    const openPanel = startPanelOpen();
    const result = await openPreviewSession({ openPreview: open, threadRef, url: resolvedUrl });
    if (result._tag === "Success") {
      openPanel(() => useRightPanelStore.getState().openBrowser(threadRef, result.value.tabId));
    } else if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      if (isBrowserSettingsReadError(error)) {
        toastManager.add({
          type: "error",
          title: gt`Unable to open browser`,
          description: error.message,
        });
      }
    }
    return result._tag === "Success"
      ? (result.value.profileId ?? DEFAULT_BROWSER_PROFILE_ID)
      : null;
  };

  // Incognito visits stay out of the project's persisted history.
  const isHistoryProfile = (profileId: string | null) =>
    profileId !== null && profileId !== INCOGNITO_BROWSER_PROFILE_ID;

  const handleSubmitUrl = async (next: string) => {
    try {
      const resolved = resolveAddressBarInput(next, resolveSearchUrlTemplate(getClientSettings()));
      if (isHistoryProfile(await navigateToResolvedUrl(resolved, true))) {
        recordVisitForThread(threadRef, resolved);
      }
    } catch (error) {
      toastManager.add({
        type: "error",
        title: gt`Could not open this address`,
        description: isPreviewUrlNormalizationError(error)
          ? gt`Enter an http or https URL.`
          : (thrownErrorMessage(error, messages) ?? gt`An error occurred.`),
      });
    }
  };

  const handleOpenServerUrl = async (next: string) => {
    try {
      const resolved =
        isServerTab || !previewBridge
          ? normalizePreviewUrl(next)
          : resolveDiscoveredServerUrl(threadRef.environmentId, next);
      if (isHistoryProfile(await navigateToResolvedUrl(resolved))) {
        recordVisitForThread(threadRef, next);
      }
    } catch (error) {
      toastManager.add({
        type: "error",
        title: gt`Could not open this address`,
        description: isPreviewUrlNormalizationError(error)
          ? gt`Enter an http or https URL.`
          : (thrownErrorMessage(error, messages) ?? gt`An error occurred.`),
      });
    }
  };

  const handleStopLoading = () => {
    if (isServerTab) serverSurfaceRef.current?.stopLoading();
    else if (previewBridge && runtimeTabId) void previewBridge.stopLoading(runtimeTabId);
  };

  const adjustServerTab = async (change: Omit<PreviewAdjustInput, "threadId" | "tabId">) => {
    if (!tabId) return;
    const result = await adjust({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, tabId, ...change },
    });
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Unable to change the browser tab`,
        description: thrownErrorMessage(error, messages) ?? gt`An error occurred.`,
      });
      return;
    }
    updatePreviewServerSnapshot(threadRef, result.value);
  };

  const serverZoomFactor = snapshot?.zoomFactor ?? DEFAULT_PREVIEW_ZOOM_FACTOR;
  const stepServerZoom = (direction: -1 | 0 | 1) => {
    const index = PREVIEW_ZOOM_LEVELS.indexOf(serverZoomFactor);
    const next =
      direction === 0
        ? DEFAULT_PREVIEW_ZOOM_FACTOR
        : PREVIEW_ZOOM_LEVELS[
            Math.min(
              Math.max((index < 0 ? 7 : index) + direction, 0),
              PREVIEW_ZOOM_LEVELS.length - 1,
            )
          ]!;
    if (next !== serverZoomFactor) void adjustServerTab({ zoomFactor: next });
  };
  const hostedPreviews = useThreadPreviewLeases(threadRef);
  const managedHandoff = (() => {
    if (nativeDemandFailure !== null) return true;
    try {
      return selectHostedPreview(new URL(url), hostedPreviews) !== null;
    } catch {
      return false;
    }
  })();
  const hostingEnvironmentId = threadRef.environmentId;
  const hostingThreadId = threadRef.threadId;
  const refreshPreparedPreview = async (
    prepared: PreparedHostedPreview,
    panelRevision: number,
  ): Promise<boolean> => {
    const target = preparedPreviewOpenTarget(
      threadRef.environmentId,
      prepared,
      url,
      activeProfileId,
    );
    if (
      isUnreachable &&
      nativeDemandFailure === null &&
      visible &&
      tabId &&
      snapshot &&
      snapshot.backingPage !== "server" &&
      target.browserHost === "environment"
    ) {
      const sequence = navigationSequence.current.value;
      const panels = useRightPanelStore.getState();
      if (panels.getUserActionRevision(threadRef) !== panelRevision) return false;
      const result = await open({
        environmentId: threadRef.environmentId,
        input: {
          threadId: threadRef.threadId,
          ...target,
          viewport,
          profileId: activeProfileId,
          background: true,
        },
      });
      if (result._tag === "Failure") {
        if (isAtomCommandInterrupted(result)) return false;
        throw squashAtomCommandFailure(result);
      }
      updatePreviewServerSnapshot(threadRef, result.value, { consumeOpenFocus: true });
      const current = readThreadPreviewState(threadRef).sessions[tabId];
      if (
        !isMountedRef.current ||
        sequence !== navigationSequence.current.value ||
        useRightPanelStore.getState().getUserActionRevision(threadRef) !== panelRevision ||
        current?.navStatus._tag !== "LoadFailed" ||
        current.navStatus.url !== url
      ) {
        return true;
      }
      panels.openBrowser(threadRef, result.value.tabId);
      await closePreviewSession({ closePreview, snapshot, tabId, threadRef });
      return true;
    }
    const destination = hostedPreviewNavigationUrl(prepared);
    if (isServerTab) {
      if (serverControlledTabId !== runtimeTabId) return false;
      const surface = serverSurfaceRef.current;
      return surface
        ? destination !== url
          ? surface.navigate(destination)
          : surface.reload()
        : false;
    }
    if (!previewBridge || !runtimeTabId) return false;
    const sequence = navigationSequence.current.value;
    await ensureDesktopBrowserTab(runtimeTabId);
    const current = tabId ? readThreadPreviewState(threadRef).sessions[tabId] : null;
    if (
      !isMountedRef.current ||
      sequence !== navigationSequence.current.value ||
      useRightPanelStore.getState().getUserActionRevision(threadRef) !== panelRevision ||
      !current ||
      current.navStatus._tag === "Idle" ||
      current.navStatus.url !== url
    )
      return false;
    if (destination !== url) await previewBridge.navigate(runtimeTabId, destination);
    else await previewBridge.refresh(runtimeTabId);
    return true;
  };
  const refreshRecoveredPreview = useEffectEvent(refreshPreparedPreview);
  const reportRecoveryFailure = useEffectEvent((cause: unknown) =>
    reportHostedPreviewFailure(cause, messages),
  );
  const handleRefresh = () => {
    const sequence = ++navigationSequence.current.value;
    const panelRevision = useRightPanelStore.getState().getUserActionRevision({
      environmentId: hostingEnvironmentId,
      threadId: hostingThreadId,
    });
    void prepareHostedPreview(
      { environmentId: hostingEnvironmentId, threadId: hostingThreadId },
      url,
    )
      .then(async (prepared) => {
        if (sequence === navigationSequence.current.value)
          await refreshPreparedPreview(
            isServerTab ? { ...prepared, url } : prepared,
            panelRevision,
          );
      })
      .catch((cause: unknown) => {
        if (sequence === navigationSequence.current.value)
          reportHostedPreviewFailure(cause, messages);
      });
  };

  // The renderer owns ordinary return recovery. Repeating it here can reload
  // the restored page after the user has already started typing.
  const preparedVisibleTab = useRef<{
    key: string;
    recovery: Promise<PreparedHostedPreview>;
    navigation: Promise<PreparedHostedPreview> | null;
    dispatch: Promise<boolean> | null;
    completed: boolean;
  } | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Dispatch queued recovery to the browser control channel while its viewer is available.
  useEffect(() => {
    if (!requestedHostedRefresh) return;
    if (!visible) {
      if (preparedVisibleTab.current?.completed) preparedVisibleTab.current = null;
      return;
    }
    if (!runtimeTabId || !url || !environmentHttpBaseUrl) return;
    if (
      requestedHostedRefresh?.expectedUrl &&
      tabId &&
      stripPreviewBootstrapTokenFromUrl(new URL(url)).href !== requestedHostedRefresh.expectedUrl
    ) {
      completeHostedPreviewRefresh(
        { environmentId: hostingEnvironmentId, threadId: hostingThreadId },
        tabId,
        requestedHostedRefresh.id,
      );
      return;
    }
    const destination = requestedHostedRefresh?.url ?? url;
    const key = JSON.stringify([
      runtimeTabId,
      destination,
      hostingEnvironmentId,
      hostingThreadId,
      environmentHttpBaseUrl,
      requestedHostedRefresh?.id,
    ]);
    const previous = preparedVisibleTab.current;
    const attempt =
      previous?.key === key
        ? previous
        : {
            key,
            recovery: prepareHostedPreview(
              { environmentId: hostingEnvironmentId, threadId: hostingThreadId },
              destination,
              "resource",
            ),
            navigation: null,
            dispatch: null,
            completed: false,
          };
    preparedVisibleTab.current = attempt;
    if (attempt.completed) return;
    let cancelled = false;
    const sequence = navigationSequence.current.value;
    const panelRevision = useRightPanelStore.getState().getUserActionRevision({
      environmentId: hostingEnvironmentId,
      threadId: hostingThreadId,
    });
    void attempt.recovery
      .then(async () => {
        if (cancelled || sequence !== navigationSequence.current.value) return;
        // Preparation can finish before the streamed viewer attaches. Do not mint
        // or consume a one-use credential until that viewer confirms control.
        if (isServerTab && serverControlledTabId !== runtimeTabId) return;
        if (attempt.navigation === null) {
          attempt.navigation = prepareHostedPreview(
            { environmentId: hostingEnvironmentId, threadId: hostingThreadId },
            destination,
          );
        }
        const authenticated = await attempt.navigation;
        if (cancelled || sequence !== navigationSequence.current.value) return;
        if (attempt.dispatch === null) {
          attempt.dispatch = refreshRecoveredPreview(
            isServerTab ? { ...authenticated, url: destination } : authenticated,
            panelRevision,
          ).then((accepted) => {
            attempt.completed = accepted;
            if (accepted && requestedHostedRefresh && tabId) {
              completeHostedPreviewRefresh(
                { environmentId: hostingEnvironmentId, threadId: hostingThreadId },
                tabId,
                requestedHostedRefresh.id,
              );
            }
            if (!accepted) {
              attempt.navigation = null;
              attempt.dispatch = null;
            }
            return accepted;
          });
        }
        await attempt.dispatch;
      })
      .catch((cause: unknown) => {
        if (!cancelled && sequence === navigationSequence.current.value) {
          attempt.completed = true;
          reportRecoveryFailure(cause);
        }
      });
    return () => {
      cancelled = true;
      // The server stays prepared, but an unsent one-use credential must not
      // survive a hidden panel or a disconnected viewer indefinitely.
      if (!attempt.dispatch && !attempt.completed) attempt.navigation = null;
    };
  }, [
    visible,
    runtimeTabId,
    tabId,
    url,
    hostingEnvironmentId,
    hostingThreadId,
    environmentHttpBaseUrl,
    isServerTab,
    serverControlledTabId,
    requestedHostedRefresh,
  ]);

  const hostingAttemptedByTab = useRef(
    new Map<
      string,
      {
        url: string;
        environmentUrl: string | null;
        recovery: ReturnType<typeof prepareHostedPreview>;
        dispatch: Promise<boolean> | null;
        watching: boolean;
        completed: boolean;
      }
    >(),
  );
  const navKind = navStatus._tag;
  const recoveryIdentity = JSON.stringify([
    runtimeTabId,
    url,
    hostingEnvironmentId,
    hostingThreadId,
    environmentHttpBaseUrl,
    navKind,
  ]);
  const [hostedRecovery, setHostedRecovery] = useState({
    identity: recoveryIdentity,
    completed: false,
  });
  if (hostedRecovery.identity !== recoveryIdentity) {
    setHostedRecovery({ identity: recoveryIdentity, completed: false });
  }
  const restoringHostedPreview =
    visible &&
    runtimeTabId !== null &&
    environmentHttpBaseUrl !== null &&
    !requestedHostedRefresh &&
    navKind === "LoadFailed" &&
    (!isServerTab || serverControlledTabId === runtimeTabId) &&
    hostedRecovery.identity === recoveryIdentity &&
    !hostedRecovery.completed;
  const finishHostedRecovery = useEffectEvent((identity: string) => {
    setHostedRecovery((current) =>
      current.identity === identity ? { ...current, completed: true } : current,
    );
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Restore a failed browser page while its panel and control channel remain available.
  useEffect(() => {
    if (!visible || !runtimeTabId || !environmentHttpBaseUrl || requestedHostedRefresh) return;
    if (navKind !== "LoadFailed") {
      if (navKind === "Success") hostingAttemptedByTab.current.delete(runtimeTabId);
      return;
    }
    if (isServerTab && serverControlledTabId !== runtimeTabId) return;
    const previous = hostingAttemptedByTab.current.get(runtimeTabId);
    const sameDestination =
      previous?.url === url && previous.environmentUrl === environmentHttpBaseUrl;
    if (sameDestination && previous.completed) {
      void previous.recovery.then(
        () => finishHostedRecovery(recoveryIdentity),
        () => finishHostedRecovery(recoveryIdentity),
      );
      return;
    }
    // Effect replay reattaches to pending recovery; completed failures wait for a
    // deliberate reload or a successful navigation before trying again.
    const attempt = sameDestination
      ? previous
      : {
          url,
          environmentUrl: environmentHttpBaseUrl,
          recovery: prepareHostedPreview(
            { environmentId: hostingEnvironmentId, threadId: hostingThreadId },
            url,
          ),
          dispatch: null,
          watching: false,
          completed: false,
        };
    hostingAttemptedByTab.current.set(runtimeTabId, attempt);
    attempt.watching = true;
    let cancelled = false;
    const sequence = navigationSequence.current.value;
    const panelRevision = useRightPanelStore.getState().getUserActionRevision({
      environmentId: hostingEnvironmentId,
      threadId: hostingThreadId,
    });
    void attempt.recovery
      .then(async (prepared) => {
        if (cancelled || sequence !== navigationSequence.current.value) return;
        if (prepared.restored) {
          if (attempt.dispatch === null) {
            attempt.dispatch = refreshRecoveredPreview(
              isServerTab ? { ...prepared, url } : prepared,
              panelRevision,
            ).then((accepted) => {
              attempt.completed = accepted;
              if (!accepted) hostingAttemptedByTab.current.delete(runtimeTabId);
              return accepted;
            });
          }
          await attempt.dispatch;
        } else attempt.completed = true;
        if (!cancelled) finishHostedRecovery(recoveryIdentity);
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        attempt.completed = true;
        finishHostedRecovery(recoveryIdentity);
        if (sequence === navigationSequence.current.value) reportRecoveryFailure(cause);
      });
    return () => {
      cancelled = true;
      attempt.watching = false;
      // Immediate effect replay may rejoin this request. Once nobody observes
      // it, discard any credential that never reached the browser.
      queueMicrotask(() => {
        if (
          !attempt.watching &&
          !attempt.dispatch &&
          !attempt.completed &&
          hostingAttemptedByTab.current.get(runtimeTabId) === attempt
        )
          hostingAttemptedByTab.current.delete(runtimeTabId);
      });
    };
  }, [
    isServerTab,
    navKind,
    url,
    runtimeTabId,
    hostingEnvironmentId,
    hostingThreadId,
    environmentHttpBaseUrl,
    serverControlledTabId,
    requestedHostedRefresh,
    visible,
    recoveryIdentity,
  ]);

  const canFindInPage =
    previewBridge !== null &&
    runtimeTabId !== null &&
    desktopOverlay !== null &&
    !isServerTab &&
    !showEmptyState &&
    !isUnreachable;
  const handleFind = () => {
    if (!canFindInPage) {
      toastManager.add({ type: "info", title: gt`Find on page isn't available for this page` });
      return;
    }
    setFind((previous) => ({ tabId: runtimeTabId, requestId: (previous?.requestId ?? 0) + 1 }));
  };

  // Otherwise focus falls to the body and the next find shortcut misses the preview.
  const closeFind = () => {
    setFind(null);
    if (runtimeTabId) focusPreviewPage(runtimeTabId);
  };

  const handleZoomIn = () => {
    if (serverOwnsRendering) stepServerZoom(1);
    else if (previewBridge && runtimeTabId) void previewBridge.zoomIn(runtimeTabId);
  };

  const handleZoomOut = () => {
    if (serverOwnsRendering) stepServerZoom(-1);
    else if (previewBridge && runtimeTabId) void previewBridge.zoomOut(runtimeTabId);
  };

  const handleResetZoom = () => {
    if (serverOwnsRendering) stepServerZoom(0);
    else if (previewBridge && runtimeTabId) void previewBridge.resetZoom(runtimeTabId);
  };

  const handleToggleDeviceToolbar = () => {
    if (!runtimeTabId || !tabId) return;
    const target = { threadRef, tabId, runtimeTabId };
    if (viewport._tag !== "fill") {
      void commitBrowserViewportChange(target, FILL_PREVIEW_VIEWPORT).catch(() => undefined);
      return;
    }

    void commitBrowserViewportChange(
      target,
      browserResponsiveViewportForToggle({
        defaults: browserDefaults,
        // Only BrowserSurfaceSlot publishes a store rect; streamed tabs measure their own box.
        panelRect: isServerTab
          ? (serverSurfaceBoxRef.current?.getBoundingClientRect() ?? null)
          : panelRect,
        zoomFactor: isServerTab ? serverZoomFactor : layoutZoomFactor,
      }),
    ).catch(() => undefined);
  };

  const handleBack = () => {
    if (isServerTab) serverSurfaceRef.current?.history(-1);
    else if (previewBridge && runtimeTabId) void previewBridge.goBack(runtimeTabId);
  };

  const handleForward = () => {
    if (isServerTab) serverSurfaceRef.current?.history(1);
    else if (previewBridge && runtimeTabId) void previewBridge.goForward(runtimeTabId);
  };

  const handleOpenInBrowser = () => {
    if (!url) return;
    void openPreparedExternalUrl(url, async () => {
      const prepared = await prepareHostedPreview(threadRef, url);
      // The system browser needs its own route for an unmanaged desktop tab's loopback URL.
      const destination =
        isServerTab || prepared.managed || prepared.restored
          ? prepared.url
          : resolveExternalServerUrl(threadRef.environmentId, prepared.url);
      return hostedPreviewNavigationUrl(prepared, destination);
    }).catch(() => undefined);
  };

  const moveTarget = alternatePreviewRuntime(
    threadRef.environmentId,
    primaryEnvironmentId,
    serverBrowser,
    desktopLoadsLoopback,
    snapshot,
  );
  const moveLabel =
    moveTarget === "server"
      ? environmentLabel === null
        ? gt`Open in the environment's browser`
        : gt`Open in ${{ environment: environmentLabel }}'s browser`
      : gt`Open on this computer`;
  const handleMoveTab = async () => {
    if (!moveTarget || !tabId || !snapshot) return;
    const openPanel = startPanelOpen();
    const result = await openPreviewSession({
      openPreview: open,
      threadRef,
      ...(url
        ? {
            url:
              moveTarget === "desktop"
                ? resolveDiscoveredServerUrl(threadRef.environmentId, url)
                : url,
          }
        : {}),
      viewport,
      ...(snapshot.profileId === undefined ? {} : { profileId: snapshot.profileId }),
      runtime: moveTarget,
    });
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return;
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Unable to move the browser tab`,
        description: thrownErrorMessage(error, messages) ?? gt`An error occurred.`,
      });
      return;
    }
    openPanel(() => useRightPanelStore.getState().openBrowser(threadRef, result.value.tabId));
    await closePreviewSession({ closePreview, snapshot, tabId, threadRef });
  };

  const handlePictureInPicture = () => {
    if (!tabId) return;
    usePreviewMiniPlayerStore.getState().open(threadRef, browserMiniPlayerSource(tabId));
    useRightPanelStore.getState().close(threadRef);
  };

  const desktopCall = (op: ((tabId: string) => Promise<void>) | undefined) => () => {
    if (op && runtimeTabId)
      void ensureDesktopBrowserTab(runtimeTabId)
        .then(() => op(runtimeTabId))
        .catch(() => undefined);
  };
  const moreMenuActions: PreviewMoreMenuActions | null = serverOwnsRendering
    ? {
        // The desktop asks before leaving a page that blocks unload; the server asks only viewers.
        hardReload:
          nativeServerTab && previewBridge
            ? desktopCall(previewBridge.hardReload)
            : () => void adjustServerTab({ hardReload: true }),
        setColorScheme: (colorScheme) => void adjustServerTab({ colorScheme }),
        zoomIn: handleZoomIn,
        zoomOut: handleZoomOut,
        resetZoom: handleResetZoom,
        clearCookies: () => void adjustServerTab({ clear: "cookies" }),
        clearCache: () => void adjustServerTab({ clear: "cache" }),
        ...(nativeServerTab && previewBridge
          ? {
              openDevTools: desktopCall((id) => toggleDesktopTabDevTools(threadRef, id)),
              toggleNativePictureInPicture: () => handleNativePictureInPicture(),
              ...(canFindInPage ? { find: handleFind } : {}),
            }
          : {}),
      }
    : previewBridge
      ? {
          hardReload: desktopCall(previewBridge.hardReload),
          setColorScheme: (colorScheme) => {
            if (runtimeTabId)
              void previewBridge?.setColorScheme(runtimeTabId, colorScheme).catch(() => undefined);
          },
          zoomIn: handleZoomIn,
          zoomOut: handleZoomOut,
          resetZoom: handleResetZoom,
          clearCookies: () =>
            void previewBridge
              ?.clearCookies(threadRef.environmentId, activeProfileId)
              .catch(() => undefined),
          clearCache: () =>
            void previewBridge
              ?.clearCache(threadRef.environmentId, activeProfileId)
              .catch(() => undefined),
          openDevTools: desktopCall((id) => toggleDesktopTabDevTools(threadRef, id)),
          toggleNativePictureInPicture: () => handleNativePictureInPicture(),
          ...(canFindInPage ? { find: handleFind } : {}),
        }
      : null;

  const handleNativePictureInPicture = () => {
    if (!previewBridge || !runtimeTabId) return;
    const operation = desktopOverlay?.pictureInPicture
      ? previewBridge.pictureInPicture.close
      : previewBridge.pictureInPicture.open;
    void operation(runtimeTabId).catch((error) => {
      toastManager.add({
        type: "error",
        title: gt`Unable to update popped-out preview`,
        description: thrownErrorMessage(error, messages) ?? gt`An error occurred.`,
      });
    });
  };

  /** Resolves with null once the composer has the capture, or why it could not be staged. */
  const attachArtifactToChat = async (
    bridge: NonNullable<typeof previewBridge>,
    captureThreadRef: ScopedThreadRef,
    artifact: SavedCaptureArtifact,
  ): Promise<string | null> => {
    const wrongChat = gt`Open the chat this capture came from and try again.`;
    const name = artifact.path.split(/[\\/]/).pop() || "capture";
    const limit = composerRef?.current?.attachmentLimitFor(captureThreadRef, {
      name,
      type: artifact.mimeType,
    });
    if (!limit) return wrongChat;
    const maxBytes = "error" in limit ? 0 : limit.maxBytes;
    // Checked before reading so an oversized recording never crosses IPC, whatever the chat takes.
    const readableBytes = Math.min(maxBytes, PROVIDER_SEND_TURN_MAX_FILE_BYTES);
    let file: File;
    if (artifact.sizeBytes <= readableBytes) {
      const bytes = await bridge.readArtifact(artifact.id, readableBytes);
      file = new File([bytes as Uint8Array<ArrayBuffer>], name, { type: artifact.mimeType });
    } else {
      const draftKey = composerRef?.current?.getAttachmentTargetKey();
      // The capture is already a file on this machine, so an agent that may read it gets its path.
      const byPath = composerRef?.current?.attachLocalFilePathToThread(
        captureThreadRef,
        artifact.path,
      );
      if (!byPath) return wrongChat;
      if (await byPath) return null;
      // Any other agent gets an upload of the recorder's bytes, where the route takes the size.
      if (artifact.blob === undefined || artifact.sizeBytes > maxBytes) {
        if ("error" in limit) return limit.error;
        return artifact.blob
          ? uploadTooLargeMessage(
              { name, sizeBytes: artifact.sizeBytes },
              maxBytes,
              limit.indirectRoute,
              messages,
            )
          : fileAttachmentTooLargeMessage(name, readableBytes, messages);
      }
      if (composerRef?.current?.getAttachmentTargetKey() !== draftKey) return wrongChat;
      file = new File([artifact.blob], name, { type: artifact.mimeType });
    }
    const staging = composerRef?.current?.attachFilesToThread(captureThreadRef, [file]);
    if (!staging) return wrongChat;
    // The composer reports why its intake declined the file; this only keeps the toast honest.
    return (await staging) ? null : gt`The chat isn't ready to accept input right now.`;
  };

  const showSavedCaptureToast = (
    bridge: NonNullable<typeof previewBridge>,
    captureThreadRef: ScopedThreadRef,
    kind: "screenshot" | "recording",
    artifact: SavedCaptureArtifact,
  ) => {
    const savedTitle = kind === "screenshot" ? gt`Screenshot saved` : gt`Recording saved`;
    let attaching = false;
    let pathCopied = false;
    // Changed only by an outcome; the Copy path label resets without touching it.
    let status: { type: "success" | "error"; title: string; description?: string } = {
      type: "success",
      title: savedTitle,
    };
    let toastId: ReturnType<typeof toastManager.add>;

    const captureToast = () =>
      stackedThreadToast({
        type: status.type,
        title: status.title,
        description: status.description,
        actionProps: {
          children: gt`Attach to chat`,
          disabled: attaching,
          onClick: attachToChat,
        },
        data: {
          threadRef: captureThreadRef,
          additionalActions: [
            {
              id: "copy-path",
              props: {
                children: pathCopied ? gt`Copied!` : gt`Copy path`,
                disabled: pathCopied,
                onClick: copyPath,
              },
            },
          ],
          secondaryActionProps: {
            children: revealInFileExplorerLabel(navigator.platform, messages),
            onClick: () => void bridge.revealArtifact(artifact.path),
          },
          secondaryActionVariant: "outline",
        },
      });
    const renderCaptureToast = () => toastManager.update(toastId, captureToast());
    const setCaptureStatus = (
      type: "success" | "error",
      title = savedTitle,
      description?: string,
    ) => {
      status = description === undefined ? { type, title } : { type, title, description };
      renderCaptureToast();
    };
    const failureDescription = (error: unknown) =>
      thrownErrorMessage(error, messages) ?? gt`An error occurred.`;

    function attachToChat() {
      if (attaching) return;
      attaching = true;
      renderCaptureToast();
      void attachArtifactToChat(bridge, captureThreadRef, artifact).then(
        (failure) => {
          attaching = false;
          if (failure === null) setCaptureStatus("success");
          else setCaptureStatus("error", gt`Unable to add to chat`, failure);
        },
        (error) => {
          attaching = false;
          setCaptureStatus("error", gt`Unable to add to chat`, failureDescription(error));
        },
      );
    }

    function copyPath() {
      // A copy failure gets its own notice so it never replaces the attach result.
      const reportCopyFailure = (description: string) =>
        toastManager.add({
          type: "error",
          title:
            kind === "screenshot"
              ? gt`Unable to copy screenshot path`
              : gt`Unable to copy recording path`,
          description,
        });
      void writeTextToClipboard(artifact.path).then(
        (copied) => {
          if (!copied) return;
          pathCopied = true;
          renderCaptureToast();
          window.setTimeout(() => {
            pathCopied = false;
            renderCaptureToast();
          }, 2_000);
        },
        (error) => reportCopyFailure(failureDescription(error)),
      );
    }

    toastId = toastManager.add(captureToast());
  };

  const handleCapture = (record: boolean) => {
    if (!previewBridge || !runtimeTabId || !tabId) return;
    const bridge = previewBridge;
    const captureThreadRef = threadRef;
    if (recordingRuntimeTabId) {
      void stopBrowserRecording(recordingRuntimeTabId).then(
        (artifact) => {
          if (artifact) showSavedCaptureToast(bridge, captureThreadRef, "recording", artifact);
        },
        (error) => {
          toastManager.add({
            type: "error",
            title: gt`Unable to stop recording`,
            description: thrownErrorMessage(error, messages) ?? gt`An error occurred.`,
          });
        },
      );
      return;
    }
    if (record) {
      void startBrowserRecording(runtimeTabId, threadRef, tabId).catch((error) => {
        const description = thrownErrorMessage(error, messages) ?? gt`An error occurred.`;
        if (isBrowserRecordingStartCancelledError(error)) return;
        toastManager.add({
          type: "error",
          title: gt`Unable to start recording`,
          description,
        });
      });
      return;
    }
    void bridge.captureScreenshot(runtimeTabId).then(
      (artifact) => showSavedCaptureToast(bridge, captureThreadRef, "screenshot", artifact),
      (error) => {
        toastManager.add({
          type: "error",
          title: gt`Unable to capture screenshot`,
          description: thrownErrorMessage(error, messages) ?? gt`An error occurred.`,
        });
      },
    );
  };

  const handlePickElement = () => {
    if (!previewBridge || !runtimeTabId) return;
    if (pickActiveRef.current) {
      pickActiveRef.current.cancelled = true;
      void previewBridge.cancelPickElement(runtimeTabId).catch(() => undefined);
      return;
    }
    // Capture app focus before main moves it into guest webContents.
    const previouslyFocused =
      typeof document !== "undefined" ? (document.activeElement as HTMLElement | null) : null;
    const pickRequest = { cancelled: false };
    let submitted = false;
    pickActiveRef.current = pickRequest;
    setPickActive(true);
    // The guest learns only the dictation chords, never the whole keybinding config.
    const voice: DesktopPreviewAnnotationVoiceConfig = {
      sessionId: randomUUID(),
      shortcuts: effectiveShortcutsForCommand(keybindings, "composer.dictation", {
        context: { previewFocus: true, previewOpen: true, editableFocus: true },
      }),
    };
    setAnnotationVoice(voice);
    const finishPick = () => {
      const isCurrentPick = pickActiveRef.current === pickRequest;
      if (isCurrentPick) {
        pickActiveRef.current = null;
        setPickActive(false);
        setAnnotationVoice(null);
      }
      if (
        (isCurrentPick || submitted) &&
        previouslyFocused &&
        previouslyFocused.isConnected &&
        typeof previouslyFocused.focus === "function"
      ) {
        try {
          previouslyFocused.focus({ preventScroll: true });
        } catch {}
      }
    };
    const bridge = previewBridge;
    void settlePromise(async () => {
      await bridge.setAnnotationSendEnabled(
        runtimeTabId,
        Boolean(onSendAnnotation) &&
          readEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope),
      );
      if (pickRequest.cancelled) return;
      // Main's WebContents.focus() cannot move the embedder's DOM focus into a guest, so key
      // presses would stay in the app; only focusing the <webview> element hands them to the page.
      focusPreviewWebview(runtimeTabId);
      const result = await bridge.pickElement(runtimeTabId, voice);
      if (!result || pickRequest.cancelled) return;
      // The accepted pick must survive further clicks, tab changes, and unmount; stop cancellation here.
      if (pickActiveRef.current === pickRequest) {
        pickActiveRef.current = null;
        setPickActive(false);
        setAnnotationVoice(null);
        submitted = true;
      }
      const { annotation: picked, submission, screenshotFailed = false } = result;
      // Send annotations even if the optional crop fails or stalls; drop failed screenshots so prompts cannot
      // claim an attachment.
      const capture = await capturePreviewAnnotationScreenshot(picked);
      const cropDropped = screenshotFailed || capture.status === "failed";
      const annotation = capture.status === "failed" ? { ...picked, screenshot: null } : picked;
      if (capture.status === "captured") await readComposerImageBytes(capture.file);
      addPreviewAnnotation(threadRef, annotation);
      if (cropDropped) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not capture the picked element`,
            description: gt`The annotation was kept without the screenshot.`,
          }),
        );
      }
      const screenshotFile = capture.status === "captured" ? capture.file : null;
      const image =
        screenshotFile && annotation.screenshot
          ? ({
              type: "image",
              id: annotation.id,
              name: screenshotFile.name,
              mimeType: screenshotFile.type,
              sizeBytes: screenshotFile.size,
              previewUrl: annotation.screenshot.dataUrl,
              file: screenshotFile,
            } satisfies ComposerImageAttachment)
          : null;
      if (image) {
        addImage(threadRef, image);
      }
      if (
        submission === "send" &&
        readEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope)
      ) {
        onSendAnnotation?.(annotation, image);
      }
    }).then(finishPick);
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the preview bridge whether an element pick may send annotations
  useEffect(() => {
    if (!pickActive || !previewBridge || !runtimeTabId) return;
    void previewBridge
      .setAnnotationSendEnabled(runtimeTabId, canSendAnnotation)
      .catch(() => undefined);
  }, [canSendAnnotation, pickActive, runtimeTabId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels an in-progress element pick on the preview bridge when the tab changes or on unmount
  useEffect(() => {
    return () => {
      if (!pickActiveRef.current) return;
      pickActiveRef.current.cancelled = true;
      pickActiveRef.current = null;
      if (previewBridge && runtimeTabId) {
        void previewBridge.cancelPickElement(runtimeTabId).catch(() => undefined);
      }
      setPickActive(false);
      setAnnotationVoice(null);
    };
  }, [runtimeTabId]);

  // Subscribe only while visible; ChatView always owns URL-aware toggle-panel handling.
  const view = useOwnerWindow();
  const onPreviewAction = useEffectEvent(
    (action: Parameters<Parameters<typeof subscribePreviewAction>[0]>[0]) => {
      switch (action) {
        case "refresh":
          handleRefresh();
          return;
        case "back":
          handleBack();
          return;
        case "forward":
          handleForward();
          return;
        case "focus-url":
          urlInputRef.current?.focus();
          return;
        case "zoom-in":
          handleZoomIn();
          return;
        case "zoom-out":
          handleZoomOut();
          return;
        case "reset-zoom":
          handleResetZoom();
          return;
        case "find":
          handleFind();
          return;
        case "toggle-panel":
          return;
      }
    },
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to preview and desktop menu actions while the view is visible
  useEffect(() => {
    if (!visible) return;
    const unsubscribeAction = subscribePreviewAction((action) => onPreviewAction(action), view);
    // A focused page swallows its own keydowns, so the desktop forwards these
    // shortcuts from the guest as menu actions instead. The guest is in the main window.
    const unsubscribeMenu = (view === window ? window.desktopBridge : undefined)?.onMenuAction(
      (action) => {
        if (action === "preview.focusUrl") onPreviewAction("focus-url");
        if (action === "preview.zoomIn") onPreviewAction("zoom-in");
        if (action === "preview.zoomOut") onPreviewAction("zoom-out");
        if (action === "preview.resetZoom") onPreviewAction("reset-zoom");
        if (action === "preview.find") onPreviewAction("find");
      },
    );
    return () => {
      unsubscribeAction();
      unsubscribeMenu?.();
    };
  }, [visible, view]);

  const desktopSlotShown = Boolean(
    runtimeTabId && snapshot && !isServerTab && !showEmptyState && previewBridge,
  );
  const pageOverlays = (
    <>
      {runtimeTabId &&
      desktopOverlay &&
      !showEmptyState &&
      !isUnreachable &&
      !activeRecordingTabIds.has(runtimeTabId) ? (
        <AgentBrowserCursor
          tabId={runtimeTabId}
          zoomFactor={layoutZoomFactor}
          controller={controller}
        />
      ) : null}
      {find && canFindInPage && find.tabId === runtimeTabId ? (
        <PreviewFindBar
          key={find.tabId}
          tabId={find.tabId}
          focusRequestId={find.requestId}
          onClose={closeFind}
        />
      ) : null}
    </>
  );

  return (
    <div
      className="flex min-h-0 flex-1 flex-col bg-background"
      data-thread-key={scopedThreadKey(threadRef)}
      data-preview-view
    >
      {pickActive && runtimeTabId && annotationVoice ? (
        <PreviewAnnotationSpeech
          key={annotationVoice.sessionId}
          threadRef={threadRef}
          tabId={runtimeTabId}
          config={annotationVoice}
          keybindings={keybindings}
        />
      ) : null}
      <PreviewChromeRow
        url={url}
        loading={loading || serverStreamPending}
        canGoBack={canGoBack && !serverInputDisabled}
        canGoForward={canGoForward && !serverInputDisabled}
        refreshDisabled={refreshDisabled || serverInputDisabled}
        inputDisabled={serverInputDisabled}
        urlInputRef={urlInputRef}
        onBack={handleBack}
        onForward={handleForward}
        onRefresh={handleRefresh}
        onStopLoading={handleStopLoading}
        onSubmit={(next) => void handleSubmitUrl(next)}
        onOpenInBrowser={tabId ? handleOpenInBrowser : undefined}
        onCapture={previewBridge && tabId && !isServerTab ? handleCapture : undefined}
        captureDisabled={!desktopOverlay || isUnreachable}
        recording={recordingRuntimeTabId !== null}
        onPictureInPicture={
          tabId && (isServerTab || previewBridge) ? handlePictureInPicture : undefined
        }
        pictureInPictureDisabled={
          showEmptyState || isUnreachable || (!isServerTab && !desktopOverlay?.hasWebContents)
        }
        onPickElement={previewBridge && tabId && !isServerTab ? handlePickElement : undefined}
        pickActive={pickActive}
        pickDisabled={!tabId || isUnreachable}
        pickDisabledReason={
          isUnreachable
            ? gt`Page didn't load. Pick is unavailable until the page renders`
            : undefined
        }
        leadingActions={
          activeProfileId !== browserDefaults.profileId || hasTabInOtherBrowser ? (
            <SharedTooltipTrigger
              render={<Badge variant="outline" className="max-w-28 shrink-0" />}
              label={profileLabel}
            >
              <span className="truncate" dir={textDirection(activeProfileName)}>
                {activeProfileName}
              </span>
              {isElectron && isServerTab ? (
                <EnvironmentMachineIcon aria-hidden kind={environmentMachine} />
              ) : null}
              {profileLocation === null ? null : (
                <span className="sr-only">, {profileLocation}</span>
              )}
            </SharedTooltipTrigger>
          ) : null
        }
        trailingActions={
          moreMenuActions ? (
            <PreviewMoreMenu
              enabled={
                runtimeTabId !== null &&
                (serverOwnsRendering || (desktopOverlay?.hasWebContents ?? false))
              }
              actions={moreMenuActions}
              {...(moveTarget
                ? { move: { label: moveLabel, onMove: () => void handleMoveTab() } }
                : {})}
              profileLabel={profileLabel}
              findShortcutLabel={shortcutLabelForCommand(keybindings, "preview.find", {
                context: { previewFocus: true },
              })}
              zoomFactor={
                serverOwnsRendering ? serverZoomFactor : (desktopOverlay?.zoomFactor ?? 1)
              }
              colorScheme={
                serverOwnsRendering
                  ? (snapshot?.colorScheme ?? "system")
                  : (desktopOverlay?.colorScheme ?? "system")
              }
              deviceToolbarVisible={viewport._tag !== "fill"}
              onToggleDeviceToolbar={handleToggleDeviceToolbar}
              nativePictureInPicture={desktopOverlay?.pictureInPicture ?? false}
            />
          ) : null
        }
      />

      <div ref={serverBodyRef} className="relative min-h-0 flex-1 overflow-hidden">
        {runtimeTabId && snapshot && isServerTab ? (
          <>
            {viewport._tag !== "fill" && !showEmptyState && !isUnreachable ? (
              <div className="absolute inset-x-0 top-0 z-10">
                <BrowserDeviceToolbar
                  setting={viewport}
                  width={serverToolbarWidth}
                  aspectRatio={serverLockedAspectRatio}
                  onAspectRatioChange={setServerAspectRatio}
                  onChange={(setting) =>
                    commitBrowserViewportChange(
                      { threadRef, tabId: snapshot.tabId, runtimeTabId },
                      setting,
                    )
                  }
                />
              </div>
            ) : null}
            <div
              ref={serverSurfaceBoxRef}
              className={cn(
                "absolute inset-x-0 bottom-0",
                (showEmptyState || isUnreachable) && "invisible",
              )}
              style={{ top: viewport._tag !== "fill" ? BROWSER_DEVICE_TOOLBAR_HEIGHT : 0 }}
            >
              <ServerBrowserSurface
                key={runtimeTabId}
                ref={serverSurfaceRef}
                environmentId={threadRef.environmentId}
                threadId={threadRef.threadId}
                tabId={snapshot.tabId}
                pdfUrl={
                  navStatus._tag === "Success"
                    ? previewPdfAssetUrl(url, environmentHttpBaseUrl)
                    : null
                }
                visible={visible}
                onFirstFrame={() => setServerStreamSettledTabId(runtimeTabId)}
                onNoFrames={() => setServerStreamSettledTabId(runtimeTabId)}
                onControl={(control) =>
                  setServerControlledTabId(
                    control?.controller === "you" && control.canOperate ? runtimeTabId : null,
                  )
                }
                onPopup={(popupTabId) => showPreviewPopup(threadRef, popupTabId, "panel")}
                // Stays connected under the empty state so a URL picked there reaches the page.
                className="absolute inset-0 h-full w-full"
              />
            </div>
          </>
        ) : runtimeTabId && snapshot && !showEmptyState ? (
          previewBridge ? (
            <BrowserSurfaceSlot
              key={runtimeTabId}
              tabId={runtimeTabId}
              visible={visible && !isUnreachable}
              className="absolute inset-0 h-full w-full"
            >
              {pageOverlays}
            </BrowserSurfaceSlot>
          ) : (
            <div className="flex h-full items-center justify-center p-8 text-center">
              <p className="max-w-sm text-sm text-muted-foreground">
                <T>This tab is open in the T3 Code desktop app.</T>
              </p>
            </div>
          )
        ) : null}
        {showEmptyState ? (
          <PreviewEmptyState
            threadRef={threadRef}
            environmentId={threadRef.environmentId}
            configuredUrls={configuredUrls}
            recentEntries={recentHistoryEntries}
            onRemoveRecent={(url) => removeUrlForThread(threadRef, url)}
            onOpenUrl={(next) => void handleOpenServerUrl(next)}
          />
        ) : null}
        {snapshot && desktopOverlay ? (
          <ZoomIndicator zoomFactor={desktopOverlay.zoomFactor} />
        ) : null}
        {desktopSlotShown ? null : pageOverlays}
        {navStatus._tag === "LoadFailed" && navStatus.download ? (
          <div className="absolute inset-0 z-10 bg-background">
            <ServerTabFileNotShown
              threadRef={threadRef}
              tabId={snapshot?.tabId ?? ""}
              url={navStatus.url}
              download={navStatus.download}
            />
          </div>
        ) : navStatus._tag === "LoadFailed" ? (
          <div className="absolute inset-0 z-10 bg-background">
            <PreviewUnreachable
              managedHandoff={managedHandoff}
              url={navStatus.url}
              code={navStatus.code}
              description={navStatus.description}
              onReload={handleRefresh}
              {...(moveTarget === "server"
                ? { move: { label: moveLabel, onMove: () => void handleMoveTab() } }
                : {})}
              recoveryRequest={recoveryRequest}
              restoringHostedPreview={restoringHostedPreview}
              onRequestRecovery={() => {
                void requestPreviewRecovery({
                  threadRef,
                  url: navStatus.url,
                  code: navStatus.code,
                  description: navStatus.description,
                  title: navStatus.title,
                  ...(tabId ? { tabId } : {}),
                });
              }}
            />
          </div>
        ) : null}
      </div>
    </div>
  );
}
