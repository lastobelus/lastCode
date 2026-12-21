import { msg } from "gt-react";
import { useComposerDraftStore } from "~/composerDraftStore";
import {
  declinePendingApprovals,
  sendApprovalFeedback,
} from "@t3tools/client-runtime/state/thread-requests";
import { toastManager } from "../ui/toast";
import { approvalRedirectNotice } from "./composerSend.logic";
import type { ComposerSendInput, PreparedComposerTurn } from "./composerSendTypes";
import type { ComposerSendRuntime } from "./useComposerSendRuntime";

function watchApprovalDraft(runtime: ComposerSendRuntime, turn: PreparedComposerTurn) {
  const { composerRef, promptRef } = runtime.input;
  const { isCurrentRouteThread, readDraft } = runtime;
  const { promptAtSend, directAnnotation, sendSnapshot } = turn;
  const { attachments: composerAttachmentsSnapshot, replyTo } = sendSnapshot;
  // A draft edited since send, or a paste still landing in it, is no longer the message
  // the user sent.
  const attachmentIdsAtSend = composerAttachmentsSnapshot.map((attachment) => attachment.id);
  // A direct annotation send writes its image and reference into the draft as it sends,
  // so the live draft may still lack them; anything else differing is a real edit.
  const annotationImageId = directAnnotation?.image?.id;
  const attachmentIdsBeforeAnnotation = attachmentIdsAtSend.filter(
    (id) => id !== annotationImageId,
  );
  const sameIds = (left: ReadonlyArray<string>, right: ReadonlyArray<string>) =>
    left.length === right.length && left.every((id, index) => id === right[index]);
  const draftChangedSinceSend = () => {
    const liveDraft = readDraft();
    const onCurrentThread = isCurrentRouteThread();
    if (onCurrentThread && composerRef.current?.hasPendingAttachments() === true) return true;
    const sendContext = onCurrentThread ? composerRef.current?.getSendContext() : undefined;
    const attachmentIds = sendContext
      ? [...sendContext.images, ...sendContext.files].map((attachment) => attachment.id)
      : liveDraft
        ? [...liveDraft.images, ...liveDraft.files].map((attachment) => attachment.id)
        : attachmentIdsAtSend;
    const livePrompt = onCurrentThread ? promptRef.current : (liveDraft?.prompt ?? promptAtSend);
    const promptUnchanged = livePrompt === promptAtSend || livePrompt === turn.promptForSend;
    const attachmentsUnchanged =
      sameIds(attachmentIds, attachmentIdsAtSend) ||
      (annotationImageId !== undefined && sameIds(attachmentIds, attachmentIdsBeforeAnnotation));
    // The reply is not in the prompt, so cancelling or changing it is checked on its own.
    const liveReply = liveDraft?.replyTo ?? null;
    return (
      !promptUnchanged || !attachmentsUnchanged || liveReply !== (turn.retainedAskReply ?? replyTo)
    );
  };
  return draftChangedSinceSend;
}

export async function resolveComposerApprovals(
  runtime: ComposerSendRuntime,
  turn: PreparedComposerTurn,
  approvalsToDecline: ComposerSendInput["pendingApprovals"],
  dispatch: () => Promise<void>,
) {
  const { m } = runtime;
  const { composerRef, composerDraftTarget, promptRef, onRespondToApproval, setThreadError } =
    runtime.input;
  const {
    clearComposerDraftContent,
    sendInFlightRef,
    pendingApprovalsRef,
    respondingRequestIdsRef,
    isCurrentRouteThread,
    readDraft,
    releaseSendDock,
  } = runtime;
  const { activeThread, sendSnapshot, approvalFeedbackTarget, outgoingMessageContext } = turn;
  const threadIdForSend = activeThread.id;
  const { attachments: composerAttachmentsSnapshot, messageText: messageTextForSend } =
    sendSnapshot;
  const draftChangedSinceSend = watchApprovalDraft(runtime, turn);
  const draftBeforeDecline = readDraft();
  const changedBeforeDecline = draftChangedSinceSend();
  const pendingIdsBeforeDecline = pendingApprovalsRef.current.map((approval) => approval.requestId);
  const approvalResponding = approvalsToDecline.some((approval) =>
    respondingRequestIdsRef.current.includes(approval.requestId),
  );
  if (approvalFeedbackTarget !== undefined) {
    if (composerAttachmentsSnapshot.length > 0 || outgoingMessageContext !== undefined) {
      setThreadError(
        threadIdForSend,
        m(msg("Send approval feedback without attachments or added context.")),
      );
      sendInFlightRef.current = false;
      return;
    }
    if (changedBeforeDecline || approvalResponding || !isCurrentRouteThread()) {
      sendInFlightRef.current = false;
      return;
    }
    const sent = await sendApprovalFeedback(
      approvalFeedbackTarget,
      messageTextForSend,
      onRespondToApproval,
    ).catch(() => false);
    sendInFlightRef.current = false;
    if (
      sent &&
      !draftChangedSinceSend() &&
      isCurrentRouteThread() &&
      readDraft() === draftBeforeDecline
    ) {
      promptRef.current = "";
      clearComposerDraftContent(composerDraftTarget);
      if (turn.retainedAskReply)
        useComposerDraftStore.getState().setReplyTo(composerDraftTarget, turn.retainedAskReply);
      composerRef.current?.resetCursorState();
    }
    return;
  }
  const declined =
    !changedBeforeDecline &&
    !approvalResponding &&
    (await declinePendingApprovals(approvalsToDecline, onRespondToApproval).catch(() => false));
  const draftChanged =
    changedBeforeDecline || draftChangedSinceSend() || readDraft() !== draftBeforeDecline;
  // An approval that arrived during the decline would block the redirect; keep the draft so
  // the next send declines it too.
  const approvalArrived = pendingApprovalsRef.current.some(
    (approval) => !pendingIdsBeforeDecline.includes(approval.requestId),
  );
  if (!declined || draftChanged || approvalArrived || !isCurrentRouteThread()) {
    sendInFlightRef.current = false;
    releaseSendDock();
    const notice = approvalRedirectNotice(
      {
        draftChanged,
        declined,
        approvalResponding,
        approvalArrived,
      },
      m,
    );
    if (notice !== null) {
      toastManager.add({
        type: "info",
        title: notice,
        description: m(msg("Send again when it's ready.")),
      });
    }
    return;
  }
  return dispatch();
}
