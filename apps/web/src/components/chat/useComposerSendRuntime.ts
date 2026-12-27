import { useMessages } from "gt-react";
import { useLayoutEffect, useRef } from "react";
import { useNavigate } from "@tanstack/react-router";
import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { composerTargetKey, useComposerDraftStore } from "../../composerDraftStore";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { startComposerTurn, threadEnvironment } from "../../state/threads";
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
  const m = useStableCallback(useMessages());
  const handleNewThread = useNewThreadHandler();
  const navigate = useNavigate();
  const clientSettingsHydrated = useClientSettingsHydrated();
  const startThreadTurn = useOrchestrationCommand(startComposerTurn, {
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
  // A send can finish while the composer shows another draft, a question, or a queued edit.
  const writeToEditor = (
    prompt: string,
    cursorState?: { readonly cursor: number; readonly detectTrigger: boolean },
  ) => {
    const composer = composerRef.current;
    if (composer?.getAttachmentTargetKey() !== composerTargetKey(composerDraftTarget)) return false;
    promptRef.current = prompt;
    composer.resetCursorState({ prompt, ...cursorState });
    return true;
  };
  const clearVisiblePrompt = () => writeToEditor("");
  const releaseSendDock = () =>
    setDockedDraftHeroThreadKey((current) => (current === activeThreadKey ? null : current));
  const runtime = {
    input,
    m,
    handleNewThread,
    navigate,
    clientSettingsHydrated,
    startThreadTurn,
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
    writeToEditor,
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
