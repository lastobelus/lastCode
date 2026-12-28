import { msg } from "gt-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  composerDraftHasUserContent,
  isFollowUpDraft,
  markFollowUpDraft,
  useComposerDraftStore,
} from "~/composerDraftStore";
import { openDocketCopy } from "~/lastcode/openDocket/OpenDocketCopy";
import { loadAskQuestionDetail } from "~/lastcode/openDocket/OpenDocketReply";
import { askSendTarget } from "~/lastcode/openDocket/OpenDocketStrip.logic";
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
import { composerImageDedupKey } from "./composerAttachmentFiles";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { ComposerSendInput, SendContext } from "./composerSendTypes";
import type { ComposerSendRuntime } from "./useComposerSendRuntime";
import { offerFailedMessage } from "./composerSendRecovery";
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
  target: ReturnType<typeof askSendTarget>,
) {
  const { m } = runtime;
  const { environmentId, composerRef, composerDraftTarget, promptRef, setThreadError } =
    runtime.input;
  const {
    setComposerDraftPrompt,
    clearComposerDraftContent,
    sendInFlightRef,
    isCurrentRouteThread,
    readDraft,
    clearVisiblePrompt,
    writeToEditor,
  } = runtime;
  const imageCount = sendCtx.images.length + sendCtx.files.length;
  const elementContextCount =
    (target.kind === "send" && target.replyTo !== null ? 1 : 0) +
    sendCtx.previewAnnotations.length +
    sendCtx.reviewComments.length +
    sendCtx.threadContexts.length +
    sendCtx.environmentContexts.length;
  const { sendableTerminalContexts, hasSendableContent } = deriveComposerSendState({
    prompt: commandPrompt,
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
  if (target.kind === "loading" && !hasSendableContent) target = { kind: "send", replyTo: null };
  const parentReply = target.kind === "loading" ? target.ask : null;
  if (target.kind === "loading") {
    const draft = readDraft();
    const visiblePrompt = promptRef.current;
    sendInFlightRef.current = true;
    try {
      const thread = scopeThreadRef(environmentId, activeThread.id);
      const detail = await loadAskQuestionDetail(thread, target.ask);
      if (!isCurrentRouteThread() || readDraft() !== draft || promptRef.current !== visiblePrompt)
        return;
      target = askSendTarget(thread, target.ask, "side-chat", detail);
    } finally {
      sendInFlightRef.current = false;
    }
  }
  if (target.kind === "older-server" || target.kind === "unavailable") {
    toastManager.add(
      stackedThreadToast({
        type: "warning",
        title: m(msg("Side chat not started")),
        description: m(
          target.kind === "older-server"
            ? openDocketCopy.questionServerOutdated
            : openDocketCopy.questionDetailUnavailable,
        ),
        actionProps: {
          children: m(msg("Cancel reply")),
          onClick: () => {
            const store = useComposerDraftStore.getState();
            if (store.getComposerDraft(composerDraftTarget)?.replyTo === parentReply)
              store.setReplyTo(composerDraftTarget, null);
          },
        },
      }),
    );
    return;
  }
  if (target.kind !== "send") return;
  const replyTo = target.replyTo;
  const prompt = withReplyReference(commandPrompt, replyTo);
  if (warnUnavailableThreadReference(environmentId, prompt, sendCtx.threadContexts, m)) return;
  const snapshot = snapshotComposerSend({
    ...sendCtx,
    prompt,
    sendableTerminalContexts,
    replyTo,
  });
  const capabilities = liveAttachmentCapabilities(environmentId, snapshot.files, m);
  if (capabilities.fileBlockReason !== null) {
    setThreadError(activeThread.id, capabilities.fileBlockReason);
    return;
  }
  const sendsDraft = hasSendableContent && !sendCtx.answeringPendingUserInput;
  sendInFlightRef.current = true;
  if (capabilities.supportsAttachmentUploads)
    startDraftAttachmentUploads(runtime, snapshot.attachments);
  const wasFollowUpDraft = sendsDraft && isFollowUpDraft(composerDraftTarget);
  // Cleared at send, like a regular message, so nothing in it can change or vanish mid-start.
  if (sendsDraft) {
    clearComposerDraftContent(composerDraftTarget);
    if (parentReply) useComposerDraftStore.getState().setReplyTo(composerDraftTarget, parentReply);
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
    if (warnUnavailableThreadReference(environmentId, prompt, sendCtx.threadContexts, m))
      return false;
    const attachmentIds = boundAttachmentIds(attachments, snapshot.attachments);
    return onSideChat({
      attachments,
      // In-place image edits retain the draft id but change the cached byte fingerprint.
      draftAttachments: snapshot.attachments.map((attachment) =>
        attachment.type === "image" ? { id: composerImageDedupKey(attachment) } : attachment,
      ),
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
      titleSeed: deriveComposerSendTitle(snapshot, m),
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
    // A restore clones the images first, so the sent previews can go either way.
    let restored = false;
    if (!startedOk) {
      const failedSnapshot = {
        ...snapshot,
        replyTo: parentReply ?? snapshot.replyTo,
        draftText: promptAtSend,
      };
      const currentDraft = readDraft();
      const hadNewDraft = composerDraftHasUserContent(currentDraft);
      if (parentReply && (hadNewDraft || currentDraft?.replyTo !== parentReply)) {
        offerFailedMessage(
          environmentId,
          {
            activeThread,
            sendSnapshot: failedSnapshot,
            outgoingMessageContext: buildMessageContext({ ...snapshot, attachments: [] }),
          },
          started._tag === "Failure" && isAtomCommandInterrupted(started),
          m,
        );
      } else {
        restoreComposerDraft(composerDraftTarget, failedSnapshot);
        if (wasFollowUpDraft && !hadNewDraft) markFollowUpDraft(composerDraftTarget);
        restored = true;
      }
    }
    for (const image of snapshot.images) {
      if (image.previewUrl.startsWith("blob:")) URL.revokeObjectURL(image.previewUrl);
    }
    if (restored) writeToEditor(readDraft()?.prompt ?? promptAtSend);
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
