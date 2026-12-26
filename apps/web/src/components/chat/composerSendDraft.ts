import { msg } from "gt-react";
import {
  isClearComposerCommand,
  isSlashCommand,
  parseSideChatCommand,
} from "@t3tools/shared/composerTrigger";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { warnBeforeSendingAskReply } from "~/lastcode/openDocket/OpenDocketReply";
import { draftOpenAsk } from "~/lastcode/openDocket/OpenDocketStrip.logic";
import { armFreshSession, readFreshSessionArm } from "./freshSessionArms";
import {
  mergeDirectPreviewAnnotation,
  buildExpiredTerminalContextToastCopy,
  deriveComposerSendState,
  snapshotComposerSend,
} from "../ChatView.logic";
import type { ResponseContextRecord } from "@t3tools/contracts/composerContext";
import {
  parseCodexFeedbackCommand,
  submitCodexFeedback,
} from "@t3tools/client-runtime/state/threads";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { newMessageId } from "~/lib/utils";
import {
  isFollowUpDraft,
  markFollowUpDraft,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { ensureInlineContextReferences } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import { previewAnnotationContextReference } from "../../lib/composerContextRecords";
import { multipleModelSendBlock } from "./composerSend.logic";
import type { ComposerSubmission } from "./composerSendTypes";
import type { ComposerSendRuntime } from "./useComposerSendRuntime";
import {
  readEnvironmentPresentation,
  withReplyReference,
  warnUnavailableThreadReference,
} from "./composerSendAttachments";
import { planDraftTurn } from "./composerSendWorktree";

function readSubmissionContents(submission: ComposerSubmission) {
  const { sendCtx, promptAtSend, directAnnotation } = submission;

  const { files, terminalContexts, reviewComments, threadContexts, environmentContexts } = sendCtx;
  const { images, previewAnnotations } = mergeDirectPreviewAnnotation({
    images: sendCtx.images,
    fileCount: files.length,
    previewAnnotations: sendCtx.previewAnnotations,
    direct: directAnnotation,
  });
  // A direct "send annotation" writes the draft and sends in the same tick; the reference
  // must be in the text now, not after the next render.
  const draftPrompt = directAnnotation
    ? ensureInlineContextReferences(promptAtSend, [
        previewAnnotationContextReference(directAnnotation.annotation),
      ])
    : promptAtSend;
  return {
    prompt: draftPrompt,
    images,
    files,
    terminalContexts,
    previewAnnotations,
    reviewComments,
    threadContexts,
    environmentContexts,
  };
}

async function saveQueuedEdit(
  runtime: ComposerSendRuntime,
  submission: ComposerSubmission,
  contents: ReturnType<typeof readSubmissionContents> & { replyTo: ResponseContextRecord | null },
) {
  const { m } = runtime;
  const { queuedRunEdit, setThreadError } = runtime.input;
  const { sendCtx, dispatchMode, submissionIntent, promptAtSend, directAnnotation } = submission;
  // A queued message stays in its thread, so saving `/side` would send it to main.
  if (!directAnnotation && parseSideChatCommand(promptAtSend)) {
    toastManager.add(
      stackedThreadToast({
        type: "warning",
        title: m(msg("Queued message not updated")),
        description: m(
          msg("A queued message can't move to a side chat. Remove /side or /btw to save it."),
        ),
      }),
    );
    return;
  }
  // Edit mode repurposes the composer: sending saves the queued message
  // in place instead of dispatching a new turn.
  await queuedRunEdit.saveEdit(
    { ...contents, modelSelection: sendCtx.selectedModelSelection },
    setThreadError,
    { dispatchMode, submissionIntent },
  );
}

async function submitFeedback(
  runtime: ComposerSendRuntime,
  submission: ComposerSubmission,
  trimmed: string,
  feedbackCommand: NonNullable<ReturnType<typeof parseCodexFeedbackCommand>>,
  replyTo: ResponseContextRecord | null,
) {
  const { m } = runtime;
  const {
    routeThreadKey,
    isServerThread,
    composerDraftTarget,
    feedbackUploadsInFlightRef,
    setFeedbackSubmissionsByThreadKey,
  } = runtime.input;
  const { uploadThreadFeedback, clearComposerDraftContent, clearVisiblePrompt } = runtime;
  const { activeThread } = submission;
  if (!isServerThread || activeThread.activeProviderThreadId === null) {
    toastManager.add(
      stackedThreadToast({
        type: "warning",
        title: m(msg("Start a Codex thread first")),
        description: m(msg("Send a message before you submit feedback.")),
      }),
    );
    return;
  }
  feedbackUploadsInFlightRef.current.add(routeThreadKey);
  await submitCodexFeedback(
    {
      submission: {
        id: newMessageId(),
        command: trimmed,
        createdAt: new Date().toISOString(),
      },
      clearDraft: () => {
        const wasFollowUpDraft = isFollowUpDraft(composerDraftTarget);
        clearComposerDraftContent(composerDraftTarget);
        // The reply waits in the bar for the next message.
        if (replyTo) useComposerDraftStore.getState().setReplyTo(composerDraftTarget, replyTo);
        if (wasFollowUpDraft) markFollowUpDraft(composerDraftTarget);
        clearVisiblePrompt();
      },
      onUpdate: (submission) => {
        setFeedbackSubmissionsByThreadKey((current) => {
          const existing = current[routeThreadKey] ?? [];
          const found = existing.some((entry) => entry.id === submission.id);
          return {
            ...current,
            [routeThreadKey]: found
              ? existing.map((entry) => (entry.id === submission.id ? submission : entry))
              : [...existing, submission],
          };
        });
      },
      upload: () =>
        uploadThreadFeedback({
          environmentId: activeThread.environmentId,
          input: { threadId: activeThread.id, ...feedbackCommand },
        }),
    },
    m,
  ).finally(() => {
    feedbackUploadsInFlightRef.current.delete(routeThreadKey);
  });
}

function multipleModelsBlocked(runtime: ComposerSendRuntime, submission: ComposerSubmission) {
  const { m } = runtime;
  const { activeThreadBranch, isLocalDraftThread, isGitRepo, setThreadError } = runtime.input;
  const { activeThread, sendCtx } = submission;
  const { multipleModelSelections } = sendCtx;
  const multipleModelBlock =
    multipleModelSelections === null
      ? null
      : multipleModelSendBlock({
          selectionCount: multipleModelSelections.length,
          serverSupportsWorktreeBootstrap:
            readEnvironmentPresentation(activeThread.environmentId)?.serverConfig?.environment
              .capabilities.requiredWorktreeBootstrap === true,
          isLocalDraftThread,
          isGitRepo,
          branch: activeThreadBranch,
        });
  if (multipleModelBlock === "server-outdated") {
    setThreadError(activeThread.id, m(msg("Update this server before starting multiple models.")));
    return true;
  }
  if (multipleModelBlock === "needs-new-git-thread") {
    toastManager.add(
      stackedThreadToast({
        type: "warning",
        title: m(msg("Choose models and a base branch")),
        description: m(
          msg("Multiple models need a new thread in a Git project. Each gets its own worktree."),
        ),
      }),
    );
    return true;
  }
  return false;
}

export async function submitComposerDraft(
  runtime: ComposerSendRuntime,
  submission: ComposerSubmission,
  replyTo: ResponseContextRecord | null,
) {
  const { m } = runtime;
  const {
    environmentId,
    routeThreadKey,
    composerDraftTarget,
    queuedRunEdit,
    freshSessionAvailable,
  } = runtime.input;
  const { clearComposerDraftContent, pendingApprovalsRef, clearVisiblePrompt } = runtime;
  const { sendCtx } = submission;
  const { multipleModelSelections } = sendCtx;
  const { activeProject } = runtime.input;
  const approvalFeedbackTarget = pendingApprovalsRef.current.find(
    (approval) =>
      approval.supportsFeedback && approval.requestId === sendCtx.shownPendingApprovalIds[0],
  );
  if (multipleModelsBlocked(runtime, submission)) return;
  const contents = readSubmissionContents(submission);
  const thread = scopeThreadRef(environmentId, submission.activeThread.id);
  if (
    !queuedRunEdit.isEditing &&
    warnUnavailableThreadReference(environmentId, contents.prompt, contents.threadContexts, m)
  )
    return;
  if (queuedRunEdit.isEditing) {
    if (warnBeforeSendingAskReply(thread, replyTo, queuedRunEdit.originalReply)) return;
    return saveQueuedEdit(runtime, submission, {
      ...contents,
      prompt: withReplyReference(contents.prompt, replyTo),
      replyTo,
    });
  }
  const elementContextCount =
    contents.previewAnnotations.length +
    contents.reviewComments.length +
    contents.threadContexts.length +
    contents.environmentContexts.length;
  const imageCount = contents.images.length + contents.files.length;
  const {
    trimmedPrompt: trimmed,
    sendableTerminalContexts,
    expiredTerminalContextCount,
    hasSendableContent,
  } = deriveComposerSendState({
    prompt: contents.prompt,
    imageCount,
    terminalContexts: contents.terminalContexts,
    elementContextCount,
  });
  const onlyText =
    imageCount === 0 && elementContextCount === 0 && sendableTerminalContexts.length === 0;
  const feedbackCommand =
    sendCtx.selectedProvider === "codex" && onlyText ? parseCodexFeedbackCommand(trimmed) : null;
  if (feedbackCommand && multipleModelSelections === null)
    return submitFeedback(runtime, submission, trimmed, feedbackCommand, replyTo);
  if (
    freshSessionAvailable &&
    onlyText &&
    (replyTo === null || "ask" in replyTo) &&
    isClearComposerCommand(trimmed)
  ) {
    armFreshSession(routeThreadKey);
    clearComposerDraftContent(composerDraftTarget);
    if (replyTo) useComposerDraftStore.getState().setReplyTo(composerDraftTarget, replyTo);
    clearVisiblePrompt();
    return;
  }
  // Read once: an arm made while this send is in flight belongs to the next message.
  const freshArm = freshSessionAvailable ? readFreshSessionArm(routeThreadKey) : undefined;
  if (!hasSendableContent) {
    if (expiredTerminalContextCount > 0) {
      const toastCopy = buildExpiredTerminalContextToastCopy(
        expiredTerminalContextCount,
        "empty",
        m,
      );
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: toastCopy.title,
          description: toastCopy.description,
        }),
      );
    }
    return;
  }
  if (!activeProject) {
    toastManager.add(
      stackedThreadToast({
        type: "warning",
        title: m(msg("Choose a project first")),
        description: m(msg("This draft no longer points to an available project.")),
      }),
    );
    return;
  }
  const retainedAskReply =
    approvalFeedbackTarget !== undefined ||
    (onlyText && isSlashCommand({ text: trimmed, attachments: [] }))
      ? draftOpenAsk(thread, replyTo)
      : null;
  const sendReply = retainedAskReply === null ? replyTo : null;
  if (warnBeforeSendingAskReply(thread, sendReply, undefined)) return;
  const promptForSend = withReplyReference(contents.prompt, sendReply);
  const sendSnapshot = snapshotComposerSend({
    ...contents,
    prompt: promptForSend,
    replyTo: sendReply,
    sendableTerminalContexts,
  });
  return planDraftTurn(runtime, {
    ...submission,
    activeProject,
    promptForSend,
    sendSnapshot,
    trimmed,
    expiredTerminalContextCount,
    approvalFeedbackTarget,
    retainedAskReply,
    freshArm,
  });
}
