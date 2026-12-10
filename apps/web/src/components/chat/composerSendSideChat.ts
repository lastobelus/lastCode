import { msg } from "gt-react";
import { m } from "~/i18n/messages";
import {
  deriveComposerSendState,
  boundAttachmentIds,
  deriveComposerSendTitle,
  snapshotComposerSend,
  withMessageContext,
} from "../ChatView.logic";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { buildMessageContext } from "../../lib/composerContextRecords";
import { releaseDraftAttachments } from "../../lib/attachmentUploadQueue";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";
import { prepareTurnAttachments, restoreComposerDraft } from "./chatViewSend";
import { recoverFailedAskReply } from "./composerSendRecovery";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { ComposerSendInput, SendContext } from "./composerSendTypes";
import type { ComposerSendRuntime } from "./useComposerSendRuntime";
import {
  liveAttachmentCapabilities,
  withReplyReference,
  startDraftAttachmentUploads,
  warnUnavailableThreadReference,
} from "./composerSendAttachments";

export async function sendComposerSideChat(
  runtime: ComposerSendRuntime,
  activeThread: EnvironmentThreadShell,
  sendCtx: SendContext,
  promptAtSend: string,
  commandPrompt: string,
  onSideChat: NonNullable<ComposerSendInput["onSideChat"]>,
) {
  const { environmentId, composerRef, composerDraftTarget, promptRef, setThreadError } =
    runtime.input;
  const {
    setComposerDraftPrompt,
    clearComposerDraftContent,
    sendInFlightRef,
    isCurrentRouteThread,
    readDraft,
    clearVisiblePrompt,
  } = runtime;
  const replyTo = readDraft()?.replyTo ?? null;
  const prompt = withReplyReference(commandPrompt, replyTo);
  const imageCount = sendCtx.images.length + sendCtx.files.length;
  const elementContextCount =
    (replyTo === null ? 0 : 1) +
    sendCtx.previewAnnotations.length +
    sendCtx.reviewComments.length +
    sendCtx.threadContexts.length +
    sendCtx.environmentContexts.length;
  const { sendableTerminalContexts, hasSendableContent } = deriveComposerSendState({
    prompt,
    imageCount,
    terminalContexts: sendCtx.terminalContexts,
    elementContextCount,
  });
  // An answer's text and attachments live in the question's draft, apart from this one.
  if (
    sendCtx.answeringPendingUserInput &&
    imageCount + elementContextCount + sendableTerminalContexts.length > 0
  ) {
    toastManager.add(
      stackedThreadToast({
        type: "warning",
        title: m(msg("Side chat not started")),
        description: m(msg("Remove the attachments and context, then send it again.")),
      }),
    );
    return;
  }
  if (warnUnavailableThreadReference(environmentId, prompt, sendCtx.threadContexts)) return;
  const snapshot = snapshotComposerSend({
    ...sendCtx,
    prompt,
    sendableTerminalContexts,
    replyTo,
  });
  const capabilities = liveAttachmentCapabilities(environmentId, snapshot.files);
  if (capabilities.fileBlockReason !== null) {
    setThreadError(activeThread.id, capabilities.fileBlockReason);
    return;
  }
  const sendsDraft = hasSendableContent && !sendCtx.answeringPendingUserInput;
  sendInFlightRef.current = true;
  if (capabilities.supportsAttachmentUploads)
    startDraftAttachmentUploads(runtime, snapshot.attachments);
  // Cleared at send, like a regular message, so nothing in it can change or vanish mid-start.
  if (sendsDraft) {
    clearComposerDraftContent(composerDraftTarget);
    clearVisiblePrompt();
  }
  const started = await settlePromise(async () => {
    if (!hasSendableContent) return onSideChat(undefined);
    const attachments = await prepareTurnAttachments({
      environmentId,
      attachments: snapshot.attachments,
      usesAttachmentUploads: capabilities.supportsAttachmentUploads,
      draftTarget: composerDraftTarget,
    });
    // `onSideChat` forks the thread on screen, which may have changed during the upload.
    if (!isCurrentRouteThread()) return false;
    if (warnUnavailableThreadReference(environmentId, prompt, sendCtx.threadContexts)) return false;
    const attachmentIds = boundAttachmentIds(attachments, snapshot.attachments);
    return onSideChat({
      attachments,
      ...withMessageContext({
        text: snapshot.messageText || ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
        context: buildMessageContext({
          ...snapshot,
          attachments: snapshot.attachments.map((attachment, index) => ({
            attachment,
            attachmentId: attachmentIds[index]!,
          })),
        }),
      }),
      titleSeed: deriveComposerSendTitle(snapshot),
    });
  }).finally(() => {
    sendInFlightRef.current = false;
  });
  const startedOk = started._tag === "Success" && started.value;
  if (started._tag === "Failure") {
    const error = squashAtomCommandFailure(started);
    setThreadError(
      activeThread.id,
      error instanceof Error ? error.message : m(msg("Could not start a side chat.")),
    );
  }
  if (sendsDraft) {
    if (startedOk && capabilities.supportsAttachmentUploads) {
      releaseDraftAttachments(snapshot.attachments);
    }
    const retrySnapshot = { ...snapshot, draftText: promptAtSend };
    const handledAskReplyFailure =
      !startedOk &&
      recoverFailedAskReply(
        runtime,
        retrySnapshot,
        started._tag === "Failure" && isAtomCommandInterrupted(started),
      );
    // Restoring a draft clones its images; the send's previews can now be released.
    if (!startedOk && !handledAskReplyFailure)
      restoreComposerDraft(composerDraftTarget, retrySnapshot);
    for (const image of snapshot.images) {
      if (image.previewUrl.startsWith("blob:")) URL.revokeObjectURL(image.previewUrl);
    }
    if (!startedOk && !handledAskReplyFailure && isCurrentRouteThread()) {
      const prompt = readDraft()?.prompt ?? promptAtSend;
      promptRef.current = prompt;
      composerRef.current?.resetCursorState({ prompt });
    }
    return;
  }
  // Answering a question, the composer shows the answer, which lives apart from this draft.
  if (startedOk && isCurrentRouteThread()) {
    if (!sendCtx.answeringPendingUserInput && promptRef.current === promptAtSend) {
      setComposerDraftPrompt(composerDraftTarget, "");
      promptRef.current = "";
    }
    composerRef.current?.resetCursorState();
  }
}
