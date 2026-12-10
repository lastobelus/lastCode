import { msg } from "gt-react";
import {
  thrownErrorMessage,
  wasBootstrapThreadDeleted,
  wasLaunchThreadIdTaken,
} from "@t3tools/client-runtime/errors";
import { m } from "~/i18n/messages";
import type { ComposerContextRecord, EnvironmentId } from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { ChatMessage } from "../../types";
import type { ComposerSendSnapshot } from "../ChatView.logic";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { rememberCopiedComposerAttachments } from "~/lib/copiedComposerAttachments";
import {
  COMPOSER_CONTEXT_CLIPBOARD_MIME,
  encodeComposerContextFragment,
} from "@t3tools/shared/composerContextClipboard";
import { newThreadId } from "~/lib/utils";
import {
  clearBackgroundDraftSubmissionByRef,
  restoreFailedDraftThread,
  composerDraftHasUserContent,
} from "../../composerDraftStore";
import {
  collectInlineContextIds,
  formatInlineContextReference,
} from "../../lib/composerContextReferences";
import {
  asKnownContextRecord,
  copyableAttachmentContextRecord,
} from "../../lib/composerContextRecords";
import { readAttachmentUpload } from "../../lib/attachmentUploadQueue";
import { restoreComposerDraft } from "./chatViewSend";
import type { PreparedComposerTurn } from "./composerSendTypes";
import type { ComposerSendRuntime } from "./useComposerSendRuntime";

type SendFailure = Extract<AtomCommandResult<unknown, unknown>, { _tag: "Failure" }>;

function buildRecoveryClipboard(turn: PreparedComposerTurn, environmentId: EnvironmentId) {
  const { activeThread, sendSnapshot, outgoingMessageContext } = turn;
  const threadIdForSend = activeThread.id;
  const { attachments: composerAttachmentsSnapshot } = sendSnapshot;
  // Its attachments copy as context records, so pasting the message brings them back.
  const inlineContextIds = new Set(collectInlineContextIds(sendSnapshot.draftText));
  const failedRecords: ComposerContextRecord[] = [];
  const screenshotContextIds = new Set<string>();
  for (const candidate of outgoingMessageContext?.records ?? []) {
    const record = asKnownContextRecord(candidate);
    if (record?.kind === "image" || record?.kind === "file") continue;
    if (!inlineContextIds.has(candidate.contextId)) continue;
    failedRecords.push(candidate);
    if (record?.kind === "preview-annotation" && record.screenshotContextId) {
      screenshotContextIds.add(record.screenshotContextId);
    }
  }
  const failedFiles = new Map<string, File>();
  const standaloneReferences: string[] = [];
  for (const attachment of composerAttachmentsSnapshot) {
    const record = copyableAttachmentContextRecord(attachment, readAttachmentUpload(attachment.id));
    if (!record) continue;
    failedRecords.push(record);
    if (attachment.file) failedFiles.set(record.attachmentId, attachment.file);
    if (!inlineContextIds.has(record.contextId) && !screenshotContextIds.has(record.contextId)) {
      standaloneReferences.push(
        formatInlineContextReference({
          kind: record.kind,
          contextId: record.contextId,
          label: record.label,
        }),
      );
    }
  }
  // Attachments sent beside the text get a chip, so the copy carries every one of them.
  const failedText =
    standaloneReferences.length === 0
      ? sendSnapshot.draftText
      : `${sendSnapshot.draftText}\n${standaloneReferences.join(" ")}`;
  const failedFragment =
    failedRecords.length === 0
      ? null
      : encodeComposerContextFragment({
          version: 1,
          source: { environmentId, threadId: threadIdForSend },
          records: failedRecords,
        });
  return { failedFiles, failedText, failedFragment };
}

function copyFailedMessage(
  environmentId: EnvironmentId,
  { failedFiles, failedText, failedFragment }: ReturnType<typeof buildRecoveryClipboard>,
) {
  if (failedFragment) {
    rememberCopiedComposerAttachments(environmentId, failedFiles);
  }
  // Text alone would paste chips with no attachment behind them.
  void writeTextToClipboard(
    failedText,
    {
      target: "failed message",
      unavailableMessage: msg("Clipboard API is unavailable while copying failed message."),
      failureMessage: msg("Failed to copy failed message to the clipboard."),
    },
    failedFragment ? { [COMPOSER_CONTEXT_CLIPBOARD_MIME]: failedFragment } : undefined,
    { requireHtml: failedFragment !== null },
  ).catch((error: unknown) => {
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title:
          error instanceof Error
            ? error.message
            : m(msg("Failed to copy failed message to the clipboard.")),
      }),
    );
  });
}

function offerFailedMessage(
  runtime: ComposerSendRuntime,
  turn: PreparedComposerTurn,
  failure: SendFailure,
) {
  const { environmentId } = runtime.input;
  const { sendSnapshot } = turn;
  // A draft typed meanwhile keeps the composer, so the failed text stays reachable here.
  const hasText = sendSnapshot.draftText.trim().length > 0;
  const clipboard = buildRecoveryClipboard(turn, environmentId);
  // An image-only message has nothing to copy, but its failure still needs a notice.
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title: isAtomCommandInterrupted(failure)
        ? m(msg("Message may not have been sent"))
        : m(msg("Message not sent")),
      description: hasText
        ? m(msg("Your new draft was kept. Copy the failed message to send it again."))
        : m(msg("Your new draft was kept.")),
      // The toast holds the only trace of the failed message, so it stays until dismissed.
      timeout: 0,
      data: { hideCopyButton: true },
      ...(hasText
        ? {
            actionProps: {
              children: m(msg("Copy message")),
              onClick: () => copyFailedMessage(environmentId, clipboard),
            },
          }
        : {}),
    }),
  );
}

export function recoverFailedReply(
  runtime: ComposerSendRuntime,
  sendSnapshot: ComposerSendSnapshot,
  outcomeUnknown: boolean,
): boolean {
  const { replyTo } = sendSnapshot;
  const current = runtime.readDraft();
  const currentReply = current?.replyTo;
  const sentAsk = replyTo !== null && "ask" in replyTo;
  const draftingAsk = currentReply != null && "ask" in currentReply;
  if (!sentAsk && !draftingAsk) return false;
  if (!composerDraftHasUserContent(current)) {
    restoreDraftForRetry(runtime, sendSnapshot);
    return true;
  }

  const recoveryToastId = toastManager.add(
    stackedThreadToast({
      type: "error",
      title: outcomeUnknown ? m(msg("Message may not have been sent")) : m(msg("Message not sent")),
      description: m(
        msg(
          "Your newer draft is unchanged. Restore the failed prompt when this composer is empty.",
        ),
      ),
      timeout: 0,
      data: { hideCopyButton: true },
      actionProps: {
        children: m(msg("Restore prompt")),
        onClick: () => {
          if (runtime.sendInFlightRef.current || composerDraftHasUserContent(runtime.readDraft())) {
            toastManager.update(recoveryToastId, {
              description: m(
                msg(
                  "Return to the original draft and send or clear its current prompt before restoring.",
                ),
              ),
            });
            return;
          }
          restoreDraftForRetry(runtime, sendSnapshot);
          toastManager.close(recoveryToastId);
        },
      },
    }),
  );
  return true;
}

function restoreDraftForRetry(runtime: ComposerSendRuntime, sendSnapshot: ComposerSendSnapshot) {
  const {
    composerRef,
    composerDraftTarget,
    promptRef,
    composerImagesRef,
    composerFilesRef,
    composerTerminalContextsRef,
  } = runtime.input;
  const { files: composerFilesSnapshot, terminalContexts: composerTerminalContextsSnapshot } =
    sendSnapshot;
  const retryComposerImages = restoreComposerDraft(composerDraftTarget, sendSnapshot);
  if (runtime.isCurrentDraftTarget()) {
    promptRef.current = sendSnapshot.draftText;
    composerImagesRef.current = retryComposerImages;
    composerFilesRef.current = composerFilesSnapshot;
    composerTerminalContextsRef.current = composerTerminalContextsSnapshot;
    composerRef.current?.resetCursorState({
      cursor: sendSnapshot.draftText.length,
      prompt: sendSnapshot.draftText,
      detectTrigger: true,
    });
  }
}

function reportSendFailure(
  runtime: ComposerSendRuntime,
  turn: PreparedComposerTurn,
  failure: SendFailure,
  backgroundDraftOpened: boolean,
) {
  const { draftId, setThreadError } = runtime.input;
  const { navigate, isCurrentRouteThread } = runtime;
  const { activeThread, submissionIntent } = turn;
  const threadIdForSend = activeThread.id;
  if (!isAtomCommandInterrupted(failure)) {
    const error = squashAtomCommandFailure(failure);
    setThreadError(
      threadIdForSend,
      thrownErrorMessage(error, m) ?? m(msg("Failed to send message.")),
    );
    if (draftId && (backgroundDraftOpened || !isCurrentRouteThread())) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title:
            submissionIntent === "background"
              ? m(msg("Background task failed"))
              : m(msg("Could not start thread")),
          description: thrownErrorMessage(error, m) ?? m(msg("Failed to send message.")),
          actionProps: {
            children: m(msg("Open draft")),
            onClick: () => {
              void navigate({ to: "/draft/$draftId", params: { draftId } });
            },
          },
        }),
      );
    }
  }
}

export function recoverFailedTurn(
  runtime: ComposerSendRuntime,
  turn: PreparedComposerTurn,
  failure: SendFailure,
  optimisticMessage: ChatMessage,
  backgroundDraftOpened: boolean,
) {
  const {
    environmentId,
    draftId,
    draftThread,
    isLocalDraftThread,
    setOptimisticUserMessages,
    optimisticBlobPreviews,
  } = runtime.input;
  const { readDraft } = runtime;
  const { activeThread, messageIdForSend } = turn;
  const threadIdForSend = activeThread.id;
  if (isLocalDraftThread && draftId && draftThread) {
    const failureError = squashAtomCommandFailure(failure);
    restoreFailedDraftThread(
      draftId,
      draftThread,
      wasBootstrapThreadDeleted(failureError) || wasLaunchThreadIdTaken(failureError)
        ? newThreadId()
        : threadIdForSend,
    );
    clearBackgroundDraftSubmissionByRef(scopeThreadRef(environmentId, threadIdForSend));
  }
  // Only an acknowledged send replaces its optimistic row, so a failed one leaves here.
  setOptimisticUserMessages((existing) => {
    const next = existing.filter((message) => message.id !== messageIdForSend);
    return next.length === existing.length ? existing : next;
  });
  // A restored draft clones its images, so the sent copies are no longer used.
  optimisticBlobPreviews.release(optimisticMessage);
  if (!recoverFailedReply(runtime, turn.sendSnapshot, isAtomCommandInterrupted(failure))) {
    if (composerDraftHasUserContent(readDraft())) offerFailedMessage(runtime, turn, failure);
    else restoreDraftForRetry(runtime, turn.sendSnapshot);
  }
  reportSendFailure(runtime, turn, failure, backgroundDraftOpened);
}
