import { msg, type M } from "gt-react";
import { isForkComposerCommand, parseSideChatCommand } from "@t3tools/shared/composerTrigger";
import { readUnavailableThreadReference } from "../../lib/composerThreadReferences";
import { isUsageLimitsCommand } from "@t3tools/shared/usageLimits";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { PreviewAnnotationPayload } from "@t3tools/contracts/ipc";
import type { ComposerSubmissionIntent } from "../../composer-logic";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  composerDraftHasUserContent,
  composerTargetKey,
  type ComposerImageAttachment,
  useComposerDraftStore,
  type ComposerThreadTarget,
} from "../../composerDraftStore";
import { loadBalancingSendWarning, referencedThreadContexts } from "./composerSend.logic";
import {
  applyComposerQueueConstraint,
  FORK_UNAVAILABLE,
  type ComposerDispatchMode,
} from "@t3tools/client-runtime/state/composer-dispatch";
import { countPreparingComposerImages, holdComposerSend } from "./preparingComposerImages";
import { readEnvironmentScope } from "../../state/session";
import type { ComposerHandleRef } from "../../composerHandleContext";
import type { ComposerSubmission } from "./composerSendTypes";
import type { ComposerSendRuntime } from "./useComposerSendRuntime";
import { sendComposerSideChat } from "./composerSendSideChat";
import { submitComposerDraft } from "./composerSendDraft";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { warnBeforeSendingFromAskView } from "~/lastcode/openDocket/OpenDocketReply";
import { askSendTarget } from "~/lastcode/openDocket/OpenDocketStrip.logic";
import {
  quickReplySendContext,
  type OpenDocketQuickReply,
} from "~/lastcode/openDocket/OpenDocketQuickReply";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentThreadDetails } from "~/state/threads";

const ENVIRONMENT_UNAVAILABLE_SEND_TOAST_TRAIL_SIZE = 3;

function draftHasNonPromptContent(target: ComposerThreadTarget) {
  const draft = useComposerDraftStore.getState().getComposerDraft(target);
  return draft ? composerDraftHasUserContent({ ...draft, prompt: "" }) : false;
}

function notifyDirectAnnotationAttached(
  directAnnotation: ComposerSubmission["directAnnotation"],
  m: M,
) {
  if (!directAnnotation) return;
  toastManager.add(
    stackedThreadToast({
      type: "info",
      title: m(msg("Annotation attached to draft")),
      description: m(
        msg("Sending is unavailable right now. Finish the current action, then send."),
      ),
    }),
  );
}

function handleUsageLimits(
  runtime: ComposerSendRuntime,
  promptAtSend: string,
  directAnnotation: ComposerSubmission["directAnnotation"],
) {
  const { composerDraftTarget, usageLimitsKey, usageLimitsOffered, openUsageLimits } =
    runtime.input;
  const { setComposerDraftPrompt, clearVisiblePrompt } = runtime;
  if (
    usageLimitsOffered &&
    usageLimitsKey !== null &&
    !directAnnotation &&
    !draftHasNonPromptContent(composerDraftTarget) &&
    countPreparingComposerImages(composerTargetKey(composerDraftTarget)) === 0 &&
    isUsageLimitsCommand(promptAtSend)
  ) {
    if (openUsageLimits()) {
      setComposerDraftPrompt(composerDraftTarget, "");
      clearVisiblePrompt();
    }
    return true;
  }
  return false;
}

function sendIsBlocked(
  runtime: ComposerSendRuntime,
  dispatchMode: ComposerDispatchMode,
  promptAtSend: string,
  directAnnotation: ComposerSubmission["directAnnotation"],
) {
  const { m } = runtime;
  const {
    workspaceMissing,
    composerDraftTarget,
    environmentId,
    routeThreadKey,
    activeThread,
    logicalProjectEnvironments,
    feedbackUploadsInFlightRef,
    queuedRunEdit,
    isRevertingCheckpoint,
    threadDetailLoading,
    activeEnvironmentUnavailable,
    isSendBusy,
    sendQueuesBehindSetup,
    needsLoadBalancing,
    loadBalancing,
    readPendingEnvironmentChange,
  } = runtime.input;
  const {
    clientSettingsHydrated,
    sendInFlightRef,
    environmentUnavailableSendToastSlotRef,
    readDraft,
  } = runtime;
  if (
    !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope) ||
    !activeThread ||
    // Saving a queued edit is fine; steering or restarting with it starts a turn.
    (workspaceMissing &&
      (!queuedRunEdit.isEditing || dispatchMode === "steer" || dispatchMode === "restart")) ||
    isRevertingCheckpoint ||
    !clientSettingsHydrated ||
    threadDetailLoading ||
    readPendingEnvironmentChange() !== null ||
    feedbackUploadsInFlightRef.current.has(routeThreadKey)
  ) {
    notifyDirectAnnotationAttached(directAnnotation, m);
    return true;
  }
  if ((isSendBusy && !sendQueuesBehindSetup) || sendInFlightRef.current) {
    if (directAnnotation) {
      notifyDirectAnnotationAttached(directAnnotation, m);
    } else if (
      promptAtSend.trim().length > 0 ||
      draftHasNonPromptContent(composerDraftTarget) ||
      countPreparingComposerImages(composerTargetKey(composerDraftTarget)) > 0
    ) {
      toastManager.add(
        stackedThreadToast({
          type: "info",
          title: m(msg("Still sending your previous message.")),
          description: m(msg("Send again once it goes through or fails.")),
        }),
      );
    }
    return true;
  }
  if (needsLoadBalancing) {
    const draft = readDraft();
    toastManager.add({
      type: "warning",
      ...loadBalancingSendWarning(
        {
          pending: loadBalancing.pending,
          hasReadableReferenceDestination:
            !draft ||
            logicalProjectEnvironments.some(
              (candidate) =>
                readUnavailableThreadReference(
                  draft.prompt,
                  referencedThreadContexts(draft),
                  candidate.environmentId,
                ) === undefined,
            ),
        },
        m,
      ),
    });
    return true;
  }
  if (activeEnvironmentUnavailable) {
    const toastSlot = environmentUnavailableSendToastSlotRef.current;
    environmentUnavailableSendToastSlotRef.current =
      (toastSlot + 1) % ENVIRONMENT_UNAVAILABLE_SEND_TOAST_TRAIL_SIZE;
    toastManager.add({
      ...stackedThreadToast({
        type: "warning",
        title: m(msg("Not connected: message not sent")),
        description: m(msg("Reconnecting to the environment. Try again once it is connected.")),
      }),
      id: `chat-send-environment-unavailable:${toastSlot}`,
    });
    return true;
  }
  return false;
}

export function createComposerSend(runtime: ComposerSendRuntime) {
  const { m } = runtime;
  const {
    forceQueueFollowUps,
    chatAnnotation,
    environmentId,
    activeThread,
    isServerThread,
    composerRef,
    composerDraftTarget,
    promptRef,
    queuedRunEdit,
    activePendingUserInput,
    onAdvanceActivePendingUserInput,
    onSideChat,
    sideChatDisabledReason,
    pendingApprovals,
    onForkLatest,
  } = runtime.input;
  const { isCurrentRouteThread, readDraft } = runtime;
  return async (
    e?: { preventDefault: () => void },
    rawDispatchMode: ComposerDispatchMode = "auto",
    submissionIntent: ComposerSubmissionIntent = "foreground",
    directAnnotation?: {
      annotation: PreviewAnnotationPayload;
      image: ComposerImageAttachment | null;
    },
    detachedOverride?: {
      readonly prompt: string;
      readonly sendContext: ReturnType<NonNullable<ComposerHandleRef["current"]>["getSendContext"]>;
    },
    quickReply?: OpenDocketQuickReply,
  ) => {
    e?.preventDefault();
    if (quickReply) {
      if (
        !activeThread ||
        !isServerThread ||
        !isCurrentRouteThread() ||
        activePendingUserInput !== null ||
        queuedRunEdit.isEditing ||
        readDraft()?.replyTo !== quickReply.selection
      )
        return;
      const thread = scopeThreadRef(environmentId, activeThread.id);
      const pending = appAtomRegistry.get(environmentThreadDetails.pendingRequestsAtom(thread));
      if (pending && pending.userInputs.length > 0) return;
    }
    const dispatchMode = applyComposerQueueConstraint(rawDispatchMode, forceQueueFollowUps);
    // What the user pressed send on; uploads below can take a while, and a redirect must not
    // decline approvals for a draft that changed meanwhile.
    let promptAtSend = quickReply?.answer ?? detachedOverride?.prompt ?? promptRef.current;
    if (
      !quickReply &&
      !detachedOverride &&
      !directAnnotation &&
      !queuedRunEdit.isEditing &&
      !activePendingUserInput &&
      pendingApprovals.length === 0 &&
      isForkComposerCommand(promptAtSend) &&
      !draftHasNonPromptContent(composerDraftTarget) &&
      countPreparingComposerImages(composerTargetKey(composerDraftTarget)) === 0
    ) {
      if (!isCurrentRouteThread() || !onForkLatest) {
        toastManager.add({ type: "info", title: m(FORK_UNAVAILABLE) });
        return;
      }
      await onForkLatest(() => {
        if (
          promptRef.current !== promptAtSend ||
          draftHasNonPromptContent(composerDraftTarget) ||
          countPreparingComposerImages(composerTargetKey(composerDraftTarget)) > 0
        )
          return false;
        runtime.setComposerDraftPrompt(composerDraftTarget, "");
        runtime.clearVisiblePrompt();
        return true;
      });
      return;
    }
    if (handleUsageLimits(runtime, promptAtSend, directAnnotation)) return;
    // Read before any wait; the composer on screen may belong to another thread after it.
    let sendCtx = detachedOverride
      ? detachedOverride.sendContext
      : composerRef.current?.getSendContext();
    if (quickReply) {
      if (!sendCtx || sendCtx.answeringPendingUserInput) return;
      sendCtx = quickReplySendContext(sendCtx, quickReply.answer);
    }
    // `/side` beats an open question and a plan follow-up, which would send the text to main.
    const sideChatCommand =
      sendCtx && !directAnnotation && !queuedRunEdit.isEditing
        ? parseSideChatCommand(promptAtSend)
        : null;
    const answeringQuestion =
      Boolean(activePendingUserInput) && sendCtx?.answeringPendingUserInput !== false;
    const startsSideChat =
      onSideChat !== undefined && sideChatCommand !== null && sideChatDisabledReason === null;
    // An answer responds to the open request rather than starting a turn, so the new-message
    // guards below (loading, busy, provider) must not swallow it.
    if (answeringQuestion && !startsSideChat && !directAnnotation) {
      if (readEnvironmentScope(environmentId, AuthOrchestrationOperateScope) && activeThread) {
        onAdvanceActivePendingUserInput();
      }
      return;
    }
    if (sendIsBlocked(runtime, dispatchMode, promptAtSend, directAnnotation) || !activeThread)
      return;
    const thread = scopeThreadRef(environmentId, activeThread.id);
    const opensEmptySideChat = () =>
      startsSideChat &&
      sideChatCommand.prompt === "" &&
      !detachedOverride &&
      !draftHasNonPromptContent(composerDraftTarget) &&
      countPreparingComposerImages(composerTargetKey(composerDraftTarget)) === 0;
    const blockedByAskView = () =>
      !quickReply &&
      !queuedRunEdit.isEditing &&
      !opensEmptySideChat() &&
      warnBeforeSendingFromAskView(promptRef, thread, readDraft()?.replyTo, m);
    if (blockedByAskView()) return;
    // Where side chats are unavailable, `/side` text can still be a literal answer.
    if (sideChatDisabledReason !== null && sideChatCommand && !answeringQuestion) {
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: m(msg("Side chat not started")),
          description: sideChatDisabledReason,
        }),
      );
      return;
    }
    const heldForImages =
      directAnnotation || quickReply ? null : holdComposerSend(composerDraftTarget);
    if (heldForImages) {
      if ((await heldForImages).status === "cancelled") return;
      if (blockedByAskView()) return;
      const draftAfterHold = readDraft();
      if (!draftAfterHold) return;
      // A dictation sent after leaving the thread carries its transcript outside the draft.
      promptAtSend = detachedOverride ? detachedOverride.prompt : draftAfterHold.prompt;
      if (sendCtx) {
        sendCtx = {
          ...sendCtx,
          prompt: promptAtSend,
          images: draftAfterHold.images,
          files: draftAfterHold.files,
          terminalContexts: draftAfterHold.terminalContexts,
          previewAnnotations: draftAfterHold.previewAnnotations,
          reviewComments: draftAfterHold.reviewComments,
          threadContexts: draftAfterHold.threadContexts,
          environmentContexts: draftAfterHold.environmentContexts,
        };
      }
    }
    const askTarget = askSendTarget(
      thread,
      quickReply?.displayedReply ?? readDraft()?.replyTo ?? null,
      startsSideChat
        ? "side-chat"
        : answeringQuestion
          ? "provider-answer"
          : queuedRunEdit.isEditing
            ? "queued-edit"
            : "reply",
    );
    if (onSideChat && sendCtx && sideChatCommand && sideChatDisabledReason === null) {
      return sendComposerSideChat(
        runtime,
        activeThread,
        sendCtx,
        promptAtSend,
        sideChatCommand.prompt,
        onSideChat,
        askTarget,
      );
    }
    if (askTarget.kind === "provider-answer") {
      if (directAnnotation) {
        notifyDirectAnnotationAttached(directAnnotation, m);
        return;
      }
      onAdvanceActivePendingUserInput();
      return;
    }
    if (!sendCtx || askTarget.kind !== "send") {
      notifyDirectAnnotationAttached(directAnnotation, m);
      return;
    }
    const submittedAnnotationPrompt = promptRef.current;
    const annotationSubmission = quickReply
      ? null
      : chatAnnotation.interceptSubmission({
          target: composerDraftTarget,
          prompt: submittedAnnotationPrompt,
          directAnnotation: directAnnotation !== undefined,
          onDraftConsumed: () => {
            if (!isCurrentRouteThread() || promptRef.current !== submittedAnnotationPrompt) return;
            promptRef.current = "";
            composerRef.current?.resetCursorState();
          },
        });
    if (annotationSubmission) {
      await annotationSubmission;
      return;
    }
    if (!sendCtx.providerAvailable) {
      notifyDirectAnnotationAttached(directAnnotation, m);
      return;
    }
    return submitComposerDraft(
      runtime,
      {
        activeThread,
        sendCtx,
        promptAtSend,
        directAnnotation,
        dispatchMode,
        submissionIntent,
        ...(quickReply ? { quickReply } : {}),
      },
      askTarget.replyTo,
    );
  };
}
