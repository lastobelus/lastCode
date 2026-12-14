import { useLayoutEffect, useRef } from "react";
import { useNavigate } from "@tanstack/react-router";
import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { useComposerDraftStore } from "../../composerDraftStore";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { threadEnvironment } from "../../state/threads";
import { vcsEnvironment } from "../../state/vcs";
import { useClientSettingsHydrated } from "../../hooks/useSettings";
import { useMultipleModelSend } from "./useMultipleModelSend";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { draftSendState } from "./chatViewSend";
import type { ComposerSendInput } from "./composerSendTypes";
import { useStableCallback } from "../../hooks/useStableCallback";
import {
  registerOpenDocketQuickReply,
  type OpenDocketQuickReply,
} from "~/lastcode/openDocket/OpenDocketQuickReply";
import { createComposerSend } from "./composerSendRequest";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { themePreviewViewId } from "../../rpc/clientThemePreview";
import { useServerConfigs } from "../../state/entities";

export function useComposerSendRuntime(input: ComposerSendInput) {
  const {
    routeThreadKey,
    currentRouteThreadKeyRef,
    activeThreadKey,
    composerRef,
    composerDraftTarget,
    promptRef,
    pendingApprovals,
    respondingRequestIds,
    setDockedDraftHeroThreadKey,
  } = input;
  const handleNewThread = useNewThreadHandler();
  const navigate = useNavigate();
  const clientSettingsHydrated = useClientSettingsHydrated();
  const view = useOwnerWindow();
  const supportsThemePreview =
    useServerConfigs().get(input.environmentId)?.environment.capabilities.clientThemePreview ===
    true;
  const startThreadTurn = useOrchestrationCommand(threadEnvironment.startTurn, {
    reportFailure: false,
  });
  const uploadThreadFeedback = useOrchestrationCommand(threadEnvironment.uploadFeedback, {
    reportFailure: false,
  });
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const refreshLocalStatus = useAtomCommand(vcsEnvironment.refreshLocalStatusForPicker, {
    reportFailure: false,
  });
  const setComposerDraftPrompt = useComposerDraftStore((store) => store.setPrompt);
  const clearComposerDraftContent = useComposerDraftStore((store) => store.clearComposerContent);
  const sendToMultipleModels = useMultipleModelSend(input);
  const { sendInFlight: sendInFlightRef } = draftSendState(routeThreadKey);
  const composerSendGenerationRef = useRef(0);
  const environmentUnavailableSendToastSlotRef = useRef(0);
  // A send awaits uploads before it declines, so it reads the approvals pending by then.
  const pendingApprovalsRef = useRef(pendingApprovals);
  const respondingRequestIdsRef = useRef(respondingRequestIds);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors approvals into refs that an async send reads after awaiting uploads
  useLayoutEffect(() => {
    pendingApprovalsRef.current = pendingApprovals;
    respondingRequestIdsRef.current = respondingRequestIds;
  }, [pendingApprovals, respondingRequestIds]);
  const isCurrentRouteThread = () => currentRouteThreadKeyRef.current === routeThreadKey;
  const readDraft = () => useComposerDraftStore.getState().getComposerDraft(composerDraftTarget);
  const clearVisiblePrompt = () => {
    if (!isCurrentRouteThread()) return;
    promptRef.current = "";
    composerRef.current?.resetCursorState();
  };
  const releaseSendDock = () =>
    setDockedDraftHeroThreadKey((current) => (current === activeThreadKey ? null : current));
  const runtime = {
    input,
    handleNewThread,
    navigate,
    clientSettingsHydrated,
    startThreadTurn,
    getClientThemeViewId: () => (supportsThemePreview ? themePreviewViewId(view) : undefined),
    uploadThreadFeedback,
    refreshProviders,
    refreshLocalStatus,
    setComposerDraftPrompt,
    clearComposerDraftContent,
    sendToMultipleModels,
    sendInFlightRef,
    composerSendGenerationRef,
    environmentUnavailableSendToastSlotRef,
    pendingApprovalsRef,
    respondingRequestIdsRef,
    isCurrentRouteThread,
    readDraft,
    clearVisiblePrompt,
    releaseSendDock,
  };
  const quickReply = useStableCallback((reply: OpenDocketQuickReply) =>
    createComposerSend(runtime)(undefined, "queue", "foreground", undefined, undefined, reply),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Only mounted composers can submit a quick reply for their route.
  useLayoutEffect(
    () => registerOpenDocketQuickReply(routeThreadKey, quickReply),
    [quickReply, routeThreadKey],
  );
  return runtime;
}
export type ComposerSendRuntime = ReturnType<typeof useComposerSendRuntime>;
