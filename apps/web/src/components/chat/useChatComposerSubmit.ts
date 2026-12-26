import { useLayoutEffect, useRef, type RefObject } from "react";
import { useMessages } from "gt-react";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import {
  resolveComposerDispatchMode,
  type ComposerDispatchMode,
} from "@t3tools/client-runtime/state/composer-dispatch";
import { composerRequiresModifier } from "@t3tools/client-runtime/composer-shortcut-context";
import type { ComposerSubmissionIntent } from "../../composer-logic";
import { composerDraftHasUserContent, useComposerDraftStore } from "../../composerDraftStore";
import { useStableCallback } from "../../hooks/useStableCallback";
import { readEnvironmentScope } from "../../state/session";
import { isMacPlatform } from "~/lib/utils";
import type { ChatComposerProps } from "./ChatComposer.types";
import { submitComposerDraft } from "./composerSubmission";
import { deferDictatedComposerSend } from "./deferDictatedComposerSend";
import { notifyIfDraftWorkPending } from "./pendingDraftWork";
import { countPreparingComposerImages } from "./preparingComposerImages";

interface Submission extends Pick<
  ChatComposerProps,
  "onSend" | "environmentId" | "promptRef" | "onSteerNextQueuedMessage" | "onResume"
> {
  dictation: Parameters<typeof deferDictatedComposerSend>[0];
  sendShortcut: ChatComposerProps["settings"]["sendShortcut"];
  voiceInputActive: boolean;
  submissionBlocked: boolean;
  composerSendHeld: boolean;
  waitForQuestionImages: boolean;
  submitAfterPreparingImages: (retry: () => void) => boolean;
  isEditingQueuedMessage: boolean;
  showResumeAction: boolean;
  resumeBlocked: boolean;
  forceQueue: boolean;
  providerInputRejectedRef: RefObject<boolean>;
  setComposerSubmissionError: (message: string | null) => void;
  onSubmitted: () => void;
}

export function useChatComposerSubmit({
  dictation,
  voiceInputActive,
  submissionBlocked,
  environmentId,
  composerSendHeld,
  waitForQuestionImages,
  submitAfterPreparingImages,
  isEditingQueuedMessage,
  promptRef,
  sendShortcut,
  onSteerNextQueuedMessage,
  showResumeAction,
  resumeBlocked,
  onResume,
  providerInputRejectedRef,
  onSend,
  forceQueue,
  setComposerSubmissionError,
  onSubmitted,
}: Submission) {
  const m = useStableCallback(useMessages());
  const {
    attachmentTargetKey,
    composerDraftTarget,
    submissionTarget,
    running,
    followUpBehavior,
    canSteer,
  } = dictation;
  const submitComposerRef = useRef<
    (
      dispatchMode?: ComposerDispatchMode,
      submissionIntent?: ComposerSubmissionIntent,
      options?: { readonly afterDictation?: boolean },
    ) => void
  >(() => {});

  function steerQueuedMessage() {
    if (submissionTarget === "pending-user-input" || isEditingQueuedMessage) return false;
    if (
      promptRef.current.trim() ||
      composerDraftHasUserContent(
        useComposerDraftStore.getState().getComposerDraft(composerDraftTarget),
      )
    )
      return false;
    return countPreparingComposerImages(attachmentTargetKey) === 0 && onSteerNextQueuedMessage();
  }

  const dispatchDraft = (
    event: Parameters<ChatComposerProps["onSend"]>[0],
    dispatchMode?: ComposerDispatchMode,
    submissionIntent?: ComposerSubmissionIntent,
  ) => {
    const submission = submitComposerDraft({
      resolve: m,
      prompt: promptRef.current,
      submissionTarget,
      event,
      onSend: (sendEvent) => {
        providerInputRejectedRef.current = false;
        onSend(
          sendEvent,
          dispatchMode ??
            resolveComposerDispatchMode({
              running,
              alternateModifier: false,
              activeTurnDefault: followUpBehavior,
              canSteer,
              forceQueue,
            }),
          submissionIntent,
        );
        return !providerInputRejectedRef.current;
      },
    });
    setComposerSubmissionError(submission.validationMessage);
    if (!submission.didDispatch) return false;
    onSubmitted();
    return true;
  };
  const submitComposer = (
    event?: { preventDefault: () => void },
    dispatchMode?: ComposerDispatchMode,
    submissionIntent?: ComposerSubmissionIntent,
    options?: {
      readonly afterDictation?: boolean;
      readonly fromShortcut?: boolean;
      readonly ctrlEnter?: boolean;
      readonly sendsQueuedMessage?: boolean;
      readonly staysInThread?: boolean;
    },
  ) => {
    const sendIntent = options?.staysInThread ? "foreground" : submissionIntent;
    if (voiceInputActive && !options?.afterDictation) {
      event?.preventDefault();
      deferDictatedComposerSend(
        dictation,
        dispatchMode,
        sendIntent,
        () => submitComposerRef.current(dispatchMode, sendIntent, { afterDictation: true }),
        m,
      );
      return false;
    }
    const blocked =
      submissionBlocked ||
      !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope) ||
      composerSendHeld;
    if (blocked) {
      event?.preventDefault();
      return false;
    }
    if (
      waitForQuestionImages &&
      submitAfterPreparingImages(() => submitComposerRef.current(dispatchMode, sendIntent))
    ) {
      event?.preventDefault();
      return false;
    }
    if (notifyIfDraftWorkPending(attachmentTargetKey, m)) {
      event?.preventDefault();
      return false;
    }
    if (
      options?.sendsQueuedMessage &&
      submissionTarget !== "pending-user-input" &&
      !isEditingQueuedMessage &&
      onSteerNextQueuedMessage()
    ) {
      return true;
    }
    const legacyCtrlEnter = options?.ctrlEnter === true && !isMacPlatform(navigator.platform);
    const steerShortcut =
      options?.fromShortcut &&
      ((submissionIntent === "next" &&
        (composerRequiresModifier(sendShortcut, promptRef.current) || legacyCtrlEnter)) ||
        (submissionIntent === "alternate" && (dispatchMode === "steer" || legacyCtrlEnter)));
    if (steerShortcut && steerQueuedMessage()) return true;
    if (showResumeAction && submissionTarget === "provider-turn" && !promptRef.current.trim()) {
      event?.preventDefault();
      if (resumeBlocked) return false;
      onResume();
      return true;
    }
    return dispatchDraft(event, dispatchMode, sendIntent);
  };
  const submitComposerStable = useStableCallback(submitComposer);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the committed submission handler to the asynchronous dictation completion
  useLayoutEffect(() => {
    submitComposerRef.current = (mode, intent, options) =>
      submitComposerStable(undefined, mode, intent, options);
  }, [submitComposerStable]);
  return { submitComposer, submitComposerStable };
}
