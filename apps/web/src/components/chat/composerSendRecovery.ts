import { msg, type M } from "gt-react";
import {
  thrownErrorMessage,
  wasBootstrapThreadDeleted,
  wasLaunchThreadIdTaken,
} from "@t3tools/client-runtime/errors";
import type { ComposerContextRecord } from "@t3tools/contracts/composerContext";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { ChatMessage } from "../../types";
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
  markFollowUpDraft,
  composerDraftHasUserContent,
} from "../../composerDraftStore";
import {
  collectInlineContextIds,
  formatInlineContextReference,
} from "@t3tools/client-runtime/composer-editor/inline-context-references";
import {
  asKnownContextRecord,
  copyableAttachmentContextRecord,
} from "../../lib/composerContextRecords";
import { readAttachmentUpload } from "../../lib/attachmentUploadQueue";
import { restoreComposerDraft } from "./chatViewSend";
import { readEnvironmentPresentation } from "./composerSendAttachments";
import { collapseExpandedComposerCursor } from "../../composer-logic";
import type { PreparedComposerTurn } from "./composerSendTypes";
import type { ComposerSendRuntime } from "./useComposerSendRuntime";

type SendFailure = Extract<AtomCommandResult<unknown, unknown>, { _tag: "Failure" }>;
type FailedComposerMessage = Pick<
  PreparedComposerTurn,
  "activeThread" | "sendSnapshot" | "outgoingMessageContext" | "quickReply"
>;

function buildRecoveryClipboard(turn: FailedComposerMessage, environmentId: EnvironmentId) {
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
  m: M,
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

export function offerFailedMessage(
  environmentId: EnvironmentId,
  turn: FailedComposerMessage,
  interrupted: boolean,
  m: M,
) {
  const { sendSnapshot, quickReply } = turn;
  // A draft typed meanwhile keeps the composer, so the failed text stays reachable here.
  const hasText = sendSnapshot.draftText.trim().length > 0;
  const clipboard = buildRecoveryClipboard(turn, environmentId);
  // An image-only message has nothing to copy, but its failure still needs a notice.
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title: interrupted ? m(msg("Message may not have been sent")) : m(msg("Message not sent")),
      ...(quickReply
        ? {}
        : {
            description: hasText
              ? m(msg("Your new draft was kept. Copy the failed message to send it again."))
              : m(msg("Your new draft was kept.")),
          }),
      // The toast holds the only trace of the failed message, so it stays until dismissed.
      timeout: 0,
      data: { hideCopyButton: true },
      ...(hasText
        ? {
            actionProps: {
              children: m(msg("Copy message")),
              onClick: () => copyFailedMessage(environmentId, clipboard, m),
            },
          }
        : {}),
    }),
  );
}

function restoreDraftForRetry(
  runtime: ComposerSendRuntime,
  turn: PreparedComposerTurn,
  wasFollowUpDraft: boolean,
) {
  const { composerDraftTarget, composerImagesRef, composerFilesRef, composerTerminalContextsRef } =
    runtime.input;
  const { writeToEditor } = runtime;
  const { sendSnapshot } = turn;
  const { files: composerFilesSnapshot, terminalContexts: composerTerminalContextsSnapshot } =
    sendSnapshot;
  const retryComposerImages = restoreComposerDraft(composerDraftTarget, sendSnapshot);
  if (wasFollowUpDraft) markFollowUpDraft(composerDraftTarget);
  const cursor = collapseExpandedComposerCursor(
    sendSnapshot.draftText,
    sendSnapshot.draftText.length,
  );
  if (writeToEditor(sendSnapshot.draftText, { cursor, detectTrigger: true })) {
    composerImagesRef.current = retryComposerImages;
    composerFilesRef.current = composerFilesSnapshot;
    composerTerminalContextsRef.current = composerTerminalContextsSnapshot;
  }
}

function reportSendFailure(
  runtime: ComposerSendRuntime,
  turn: PreparedComposerTurn,
  failure: SendFailure,
  backgroundDraftOpened: boolean,
) {
  const { m } = runtime;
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
  wasFollowUpDraft: boolean,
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
  const serverRemoved = readEnvironmentPresentation(environmentId) === undefined;
  if (!serverRemoved && isLocalDraftThread && draftId && draftThread) {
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
  // Removing an environment clears its drafts while a send may still be waiting to reconnect.
  if (serverRemoved) return;
  const draft = readDraft();
  if (
    turn.quickReply ||
    composerDraftHasUserContent(draft) ||
    (draft?.replyTo && draft.replyTo !== turn.retainedAskReply)
  ) {
    offerFailedMessage(environmentId, turn, isAtomCommandInterrupted(failure), runtime.m);
  } else {
    restoreDraftForRetry(runtime, turn, wasFollowUpDraft);
  }
  reportSendFailure(runtime, turn, failure, backgroundDraftOpened);
}
