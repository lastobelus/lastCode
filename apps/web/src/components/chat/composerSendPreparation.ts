import { msg } from "gt-react";
import { shouldDockDraftHeroForSubmission, formatOutgoingPrompt } from "../ChatView.logic";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { newMessageId } from "~/lib/utils";
import { buildMessageContext } from "../../lib/composerContextRecords";
import { runMobileComposerTransition } from "./draftHeroTransition";
import { composerDraftContentChanged } from "./composerSend.logic";
import {
  getUploadedAttachments,
  refreshExpiredAttachmentUploads,
} from "../../lib/attachmentUploadQueue";
import { readEnvironmentScope } from "../../state/session";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";
import {
  type MultipleModelTarget,
  resolveMultipleModelTargets,
  prepareTurnAttachments,
} from "./chatViewSend";
import type { PlannedComposerTurn, PreparedComposerTurn } from "./composerSendTypes";
import type { ComposerSendRuntime } from "./useComposerSendRuntime";
import {
  readEnvironmentPresentation,
  liveAttachmentCapabilities,
  startDraftAttachmentUploads,
  warnUnavailableThreadReference,
} from "./composerSendAttachments";
import { resolveComposerApprovals } from "./composerSendApprovals";
import { dispatchComposerTurn } from "./composerSendDispatch";

function buildTurnMessage(turn: PlannedComposerTurn) {
  const { sendCtx, sendSnapshot } = turn;
  const { attachments: composerAttachmentsSnapshot, messageText: messageTextForSend } =
    sendSnapshot;
  const {
    selectedModel: ctxSelectedModel,
    selectedProvider: ctxSelectedProvider,
    selectedProviderModels: ctxSelectedProviderModels,
    selectedPromptEffort: ctxSelectedPromptEffort,
  } = sendCtx;
  const buildOutgoingMessageContext = (attachmentIds: ReadonlyArray<string>) =>
    buildMessageContext({
      ...sendSnapshot,
      attachments: sendSnapshot.attachments.map((attachment, index) => ({
        attachment,
        attachmentId: attachmentIds[index] ?? attachment.id,
      })),
    });
  const outgoingMessageContext = buildOutgoingMessageContext(
    composerAttachmentsSnapshot.map((attachment) => attachment.id),
  );
  const messageIdForSend = newMessageId();
  const messageCreatedAt = new Date().toISOString();
  const outgoingMessageText = formatOutgoingPrompt({
    provider: ctxSelectedProvider,
    model: ctxSelectedModel,
    models: ctxSelectedProviderModels,
    effort: ctxSelectedPromptEffort,
    text: messageTextForSend || ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
  });
  return {
    buildOutgoingMessageContext,
    outgoingMessageContext,
    messageIdForSend,
    messageCreatedAt,
    outgoingMessageText,
  };
}

function resolveSendTargets(runtime: ComposerSendRuntime, turn: PlannedComposerTurn) {
  const { m } = runtime;
  const { providerInstanceEntries, composerRef, setThreadError } = runtime.input;
  const { isCurrentRouteThread } = runtime;
  const { activeThread, sendCtx, sendSnapshot } = turn;
  const threadIdForSend = activeThread.id;
  const { messageText: messageTextForSend } = sendSnapshot;
  const { multipleModelSelections } = sendCtx;
  const multipleTargets: MultipleModelTarget[] = [];
  for (const resolved of resolveMultipleModelTargets(
    {
      selections: multipleModelSelections ?? [],
      providerInstanceEntries,
      messageText: messageTextForSend,
    },
    m,
  )) {
    if ("error" in resolved) {
      setThreadError(threadIdForSend, resolved.error);
      return;
    }
    if (
      isCurrentRouteThread() &&
      composerRef.current?.validateProviderInput(resolved.text) === false
    )
      return;
    multipleTargets.push(resolved);
  }

  return multipleTargets;
}

function watchDraftDuringPreparation(
  runtime: ComposerSendRuntime,
  quickReply: PlannedComposerTurn["quickReply"],
) {
  const { composerRef } = runtime.input;
  const { isCurrentRouteThread, readDraft } = runtime;
  if (quickReply) return () => readDraft()?.replyTo !== quickReply.selection;
  const draftBeforePreparation = readDraft();
  const draftChangedDuringPreparation = () => {
    if (isCurrentRouteThread() && composerRef.current?.hasPendingAttachments() === true)
      return true;
    const draft = readDraft();
    return composerDraftContentChanged(draftBeforePreparation, draft);
  };
  return draftChangedDuringPreparation;
}

function dockComposerForSend(runtime: ComposerSendRuntime, turn: PlannedComposerTurn) {
  const {
    activeThreadKey,
    isDraftHeroState,
    panelAnimationsActive,
    panelAnimationDurationMs,
    captureDraftHeroComposerRect,
    setDockedDraftHeroThreadKey,
  } = runtime.input;
  const { isCurrentRouteThread } = runtime;
  const { sendCtx, submissionIntent } = turn;
  const { multipleModelSelections } = sendCtx;
  if (
    isCurrentRouteThread() &&
    multipleModelSelections === null &&
    shouldDockDraftHeroForSubmission({ isDraftHeroState, activeThreadKey, submissionIntent }) &&
    activeThreadKey
  ) {
    const docking = runMobileComposerTransition(
      () => {
        captureDraftHeroComposerRect();
        setDockedDraftHeroThreadKey(activeThreadKey);
      },
      {
        active: panelAnimationsActive,
        durationMs: panelAnimationDurationMs,
      },
    );
    // Awaiting only a real transition keeps an inline dock in the same render as the send.
    return docking;
  }
}

export async function prepareComposerTurn(runtime: ComposerSendRuntime, turn: PlannedComposerTurn) {
  const { m } = runtime;
  const { environmentId, composerRef, composerDraftTarget, setThreadError } = runtime.input;
  const {
    sendInFlightRef,
    composerSendGenerationRef,
    pendingApprovalsRef,
    isCurrentRouteThread,
    releaseSendDock,
  } = runtime;
  const { activeThread, sendCtx, sendSnapshot, approvalFeedbackTarget } = turn;
  const threadIdForSend = activeThread.id;
  const { files: composerFilesSnapshot, attachments: composerAttachmentsSnapshot } = sendSnapshot;
  const message = buildTurnMessage(turn);
  if (
    isCurrentRouteThread() &&
    composerRef.current?.validateProviderInput(message.outgoingMessageText) === false
  )
    return;
  const readLiveAttachmentCapabilities = () =>
    liveAttachmentCapabilities(environmentId, composerFilesSnapshot, m);
  const multipleTargets = resolveSendTargets(runtime, turn);
  if (!multipleTargets) return;
  const draftChangedDuringPreparation = watchDraftDuringPreparation(runtime, turn.quickReply);
  sendInFlightRef.current = true;
  const sendGeneration = ++composerSendGenerationRef.current;
  const attachmentCapabilitiesBeforeUpload = readLiveAttachmentCapabilities();
  if (attachmentCapabilitiesBeforeUpload.fileBlockReason !== null) {
    sendInFlightRef.current = false;
    setThreadError(threadIdForSend, attachmentCapabilitiesBeforeUpload.fileBlockReason);
    return;
  }
  const turnUsesAttachmentUploads =
    composerFilesSnapshot.length > 0
      ? attachmentCapabilitiesBeforeUpload.supportsAttachmentUploads
      : (readEnvironmentPresentation(environmentId)?.serverConfig ?? null) !== null;
  // Uploads finish after the message shows as sending; the turn starts once they land.
  if (turnUsesAttachmentUploads) startDraftAttachmentUploads(runtime, composerAttachmentsSnapshot);

  const docking = dockComposerForSend(runtime, turn);
  if (docking) await docking;
  const rejectSend = (reason: string) => {
    sendInFlightRef.current = false;
    setThreadError(threadIdForSend, reason);
    releaseSendDock();
  };
  if (
    warnUnavailableThreadReference(environmentId, turn.promptForSend, sendCtx.threadContexts, m)
  ) {
    sendInFlightRef.current = false;
    releaseSendDock();
    return;
  }
  const attachmentCapabilitiesBeforeDispatch = readLiveAttachmentCapabilities();
  if (draftChangedDuringPreparation()) {
    return rejectSend(
      m(msg("Draft changed while preparing this message. Review it and send again.")),
    );
  }
  if (
    !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope) ||
    attachmentCapabilitiesBeforeDispatch.fileBlockReason !== null
  ) {
    return rejectSend(
      attachmentCapabilitiesBeforeDispatch.fileBlockReason ??
        m(msg("This connection cannot change threads.")),
    );
  }
  // Declining is irreversible, so a redirect waits for its uploads instead of failing after.
  if (
    turnUsesAttachmentUploads &&
    composerAttachmentsSnapshot.length > 0 &&
    sendCtx.shownPendingApprovalIds.length > 0
  ) {
    await refreshExpiredAttachmentUploads({
      environmentId,
      images: composerAttachmentsSnapshot,
      draftTarget: composerDraftTarget,
    });
    if (draftChangedDuringPreparation()) {
      return rejectSend(
        m(msg("Draft changed while preparing this message. Review it and send again.")),
      );
    }
    const uploadBlockReason =
      readLiveAttachmentCapabilities().fileBlockReason ??
      (getUploadedAttachments({ environmentId, images: composerAttachmentsSnapshot }) === null
        ? m(msg("Retry or remove failed uploads before sending."))
        : null);
    if (uploadBlockReason !== null) {
      return rejectSend(uploadBlockReason);
    }
  }

  const prepared = { ...turn, ...message, turnUsesAttachmentUploads };
  const approvalsToDecline = isCurrentRouteThread()
    ? pendingApprovalsRef.current.filter((approval) =>
        sendCtx.shownPendingApprovalIds.includes(approval.requestId),
      )
    : [];
  const dispatch = () =>
    dispatchPreparedTurn(
      runtime,
      prepared,
      multipleTargets,
      sendGeneration,
      draftChangedDuringPreparation,
    );
  if (approvalsToDecline.length > 0 || approvalFeedbackTarget !== undefined) {
    return resolveComposerApprovals(runtime, prepared, approvalsToDecline, dispatch);
  }
  return dispatch();
}

function dispatchPreparedTurn(
  runtime: ComposerSendRuntime,
  turn: PreparedComposerTurn,
  multipleTargets: MultipleModelTarget[],
  sendGeneration: number,
  draftChangedDuringPreparation: () => boolean,
) {
  const {
    environmentId,
    activeThreadKey,
    activeThreadBranch,
    isLocalDraftThread,
    composerDraftTarget,
    sendQueuesBehindSetup,
    beginLocalDispatch,
    beginWorktreeSetup,
    setSetupQueueSendThreadKey,
  } = runtime.input;
  const { sendToMultipleModels, composerSendGenerationRef, isCurrentRouteThread } = runtime;
  const {
    activeThread,
    activeProject,
    sendCtx,
    submissionIntent,
    sendSnapshot,
    plan,
    turnUsesAttachmentUploads,
  } = turn;
  const prepareWorktree = plan.baseBranchForWorktree !== null;
  const { attachments: composerAttachmentsSnapshot } = sendSnapshot;
  const { selectedModelSelection: ctxSelectedModelSelection, multipleModelSelections } = sendCtx;
  const threadIdForSend = activeThread.id;
  if (sendQueuesBehindSetup) {
    setSetupQueueSendThreadKey(activeThreadKey);
  } else if (isCurrentRouteThread()) {
    beginLocalDispatch({
      providerInstanceId: ctxSelectedModelSelection.instanceId,
      preparingWorktree: multipleModelSelections !== null || prepareWorktree,
      submissionIntent:
        submissionIntent === "background" && !isLocalDraftThread ? "foreground" : submissionIntent,
    });
    beginWorktreeSetup(
      multipleModelSelections === null && prepareWorktree
        ? { environmentId, threadId: threadIdForSend }
        : null,
    );
  }

  const turnAttachmentsPromise = prepareTurnAttachments({
    environmentId,
    attachments: composerAttachmentsSnapshot,
    usesAttachmentUploads: turnUsesAttachmentUploads,
    draftTarget: composerDraftTarget,
  });
  if (multipleModelSelections !== null) {
    return sendToMultipleModels({
      threadId: threadIdForSend,
      project: activeProject,
      branch: activeThreadBranch!,
      selections: multipleModelSelections,
      targets: multipleTargets,
      sendSnapshot,
      createdAt: turn.messageCreatedAt,
      attachmentsPromise: turnAttachmentsPromise,
      usesAttachmentUploads: turnUsesAttachmentUploads,
      readFileBlockReason: () =>
        liveAttachmentCapabilities(environmentId, sendSnapshot.files, runtime.m).fileBlockReason,
      buildOutgoingMessageContext: turn.buildOutgoingMessageContext,
      isCurrentSend: () => composerSendGenerationRef.current === sendGeneration,
      draftChangedDuringPreparation,
    });
  }
  return dispatchComposerTurn(runtime, turn, turnAttachmentsPromise);
}
