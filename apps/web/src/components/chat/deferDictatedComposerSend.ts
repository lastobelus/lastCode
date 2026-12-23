import { msg, mSource, type M } from "gt-react";
import type { RefObject } from "react";
import type { ComposerDispatchMode } from "@t3tools/client-runtime/state/composer-dispatch";
import { resolveComposerDispatchMode } from "@t3tools/client-runtime/state/composer-dispatch";
import type { ComposerSubmissionIntent } from "../../composer-logic";
import { useComposerDraftStore, resolveLiveComposerDraftTarget } from "../../composerDraftStore";
import type { ChatComposerHandle, ChatComposerProps } from "./ChatComposer.types";
import { hasPendingKeys } from "./pendingKeys";
import { toastManager } from "../ui/toast";
import { pendingDraftWork } from "./pendingDraftWork";
import {
  composerAttachmentCancelGeneration,
  countPreparingComposerImages,
} from "./preparingComposerImages";
import { submitComposerDraft } from "./composerSubmission";

interface DictationSubmission {
  attachmentTargetKey: string;
  composerDraftTarget: ChatComposerProps["composerDraftTarget"];
  running: boolean;
  followUpBehavior: ChatComposerProps["settings"]["followUpBehavior"];
  canSteer: boolean;
  isQuestionDraft: boolean;
  captureDetachedSend: ChatComposerProps["captureDetachedSend"];
  composerRef: RefObject<Pick<ChatComposerHandle, "getSendContext"> | null>;
  composerMountedRef: RefObject<boolean>;
  attachmentTargetKeyRef: RefObject<string>;
  submissionTarget: "pending-user-input" | "provider-turn";
  submitAfterDictation: (callback: (text: string) => void) => void;
}

export function deferDictatedComposerSend(
  {
    attachmentTargetKey,
    composerDraftTarget,
    running,
    followUpBehavior,
    canSteer,
    isQuestionDraft,
    captureDetachedSend,
    composerRef,
    composerMountedRef,
    attachmentTargetKeyRef,
    submissionTarget,
    submitAfterDictation,
  }: DictationSubmission,
  dispatchMode: ComposerDispatchMode | undefined,
  submissionIntent: ComposerSubmissionIntent | undefined,
  retryLive: () => void,
  resolve: M = mSource,
) {
  const resolvedDispatchMode =
    dispatchMode ??
    resolveComposerDispatchMode({
      running,
      alternateModifier: false,
      activeTurnDefault: followUpBehavior,
      canSteer,
    });
  const capturedDetachedSend = !isQuestionDraft ? (captureDetachedSend?.() ?? null) : null;
  const capturedSendContext =
    capturedDetachedSend !== null ? (composerRef.current?.getSendContext() ?? null) : null;
  const cancelGeneration = composerAttachmentCancelGeneration(attachmentTargetKey);
  submitAfterDictation((transcribedText) => {
    if (composerAttachmentCancelGeneration(attachmentTargetKey) !== cancelGeneration) return;
    const stillLive =
      composerMountedRef.current && attachmentTargetKeyRef.current === attachmentTargetKey;
    if (stillLive) {
      retryLive();
      return;
    }
    if (!capturedDetachedSend || !capturedSendContext) return;
    if (hasPendingKeys(attachmentTargetKey)) {
      toastManager.add({
        type: "info",
        title: resolve(
          msg(
            "Dictation wasn’t sent. Secure or remove the keys in the original draft, then send again.",
          ),
        ),
      });
      return;
    }
    if (
      pendingDraftWork.has(attachmentTargetKey) ||
      countPreparingComposerImages(attachmentTargetKey) > 0
    )
      return;
    const liveTarget = resolveLiveComposerDraftTarget(composerDraftTarget);
    const latestDraft =
      liveTarget !== null ? useComposerDraftStore.getState().getComposerDraft(liveTarget) : null;
    submitComposerDraft({
      resolve,
      prompt: transcribedText,
      submissionTarget,
      event: undefined,
      onSend: (sendEvent) => {
        capturedDetachedSend(sendEvent, resolvedDispatchMode, submissionIntent, undefined, {
          prompt: transcribedText,
          sendContext: {
            ...capturedSendContext,
            ...(latestDraft
              ? {
                  images: latestDraft.images,
                  files: latestDraft.files,
                  terminalContexts: latestDraft.terminalContexts,
                  previewAnnotations: latestDraft.previewAnnotations,
                  reviewComments: latestDraft.reviewComments,
                  threadContexts: latestDraft.threadContexts,
                  environmentContexts: latestDraft.environmentContexts,
                }
              : {}),
            prompt: transcribedText,
          },
        });
        return true;
      },
    });
  });
}
