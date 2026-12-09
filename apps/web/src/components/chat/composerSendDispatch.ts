import { msg } from "gt-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { m } from "~/i18n/messages";
import { disarmFreshSession } from "./freshSessionArms";
import {
  resolveBackgroundDraftWorkspaceOptions,
  buildExpiredTerminalContextToastCopy,
  boundAttachmentIds,
  optimisticMessageAttachments,
  deriveComposerSendTitle,
  withMessageContext,
} from "../ChatView.logic";
import { isSkillReloadCommand } from "@t3tools/client-runtime/providerSkills";
import type { StartThreadTurnInput } from "@t3tools/client-runtime/operations";
import {
  DEFAULT_MODEL,
  type EnvironmentId,
  type ModelSelection,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { createModelSelection } from "@t3tools/shared/model";
import { settlePromise, type AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { type ChatMessage, DEFAULT_INTERACTION_MODE, type SessionPhase } from "../../types";
import { recordPromptSent } from "../GitHubStarPrompt";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { newMessageId } from "~/lib/utils";
import { buildThreadRouteParams } from "../../threadRoutes";
import { planAdvanceToNextThread } from "../../advanceToNextThread";
import {
  beginBackgroundDraftSubmissionByRef,
  clearBackgroundDraftSubmissionByRef,
  finalizePromotedDraftThreadByRef,
  markPromotedDraftThreadByRef,
  checkoutPullRequestUrlToLink,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { releaseDraftAttachments } from "../../lib/attachmentUploadQueue";
import { draftSendGroup } from "../../lib/draftThreadGroup";
import { prepareTurnAttachments } from "./chatViewSend";
import type { PreparedComposerTurn } from "./composerSendTypes";
import type { ComposerSendRuntime } from "./useComposerSendRuntime";
import { liveAttachmentCapabilities } from "./composerSendAttachments";
import { recoverFailedTurn } from "./composerSendRecovery";

function buildOptimisticTurnMessage(turn: PreparedComposerTurn, phase: SessionPhase): ChatMessage {
  const {
    dispatchMode,
    sendSnapshot,
    plan,
    messageCreatedAt,
    messageIdForSend,
    outgoingMessageText,
    outgoingMessageContext,
  } = turn;
  const optimisticAttachments = optimisticMessageAttachments(sendSnapshot.attachments);
  return {
    id: messageIdForSend,
    role: "user",
    text: outgoingMessageText,
    ...(optimisticAttachments.length > 0 ? { attachments: optimisticAttachments } : {}),
    ...(outgoingMessageContext !== undefined ? { context: outgoingMessageContext } : {}),
    runId: null,
    createdAt: messageCreatedAt,
    updatedAt: messageCreatedAt,
    streaming: false,
    ...(plan.shouldQueueBehindActiveRun
      ? { inputIntent: "queued_turn" as const }
      : phase === "running" && dispatchMode === "steer"
        ? { inputIntent: "steer" as const }
        : {}),
  };
}

function showOptimisticTurn(runtime: ComposerSendRuntime, turn: PreparedComposerTurn) {
  const {
    environmentId,
    isLocalDraftThread,
    phase,
    composerDraftTarget,
    setOptimisticUserMessages,
    optimisticBlobPreviews,
    setThreadError,
    anchorNewTurn,
  } = runtime.input;
  const { clearComposerDraftContent, isCurrentRouteThread, clearVisiblePrompt } = runtime;
  const { activeThread, expiredTerminalContextCount, plan } = turn;
  const threadIdForSend = activeThread.id;
  const optimisticMessage = buildOptimisticTurnMessage(turn, phase);
  if (!plan.shouldQueueBehindActiveRun) {
    anchorNewTurn(
      scopedThreadKey(scopeThreadRef(activeThread.environmentId, threadIdForSend)),
      optimisticMessage.id,
    );
  }
  // After leaving the thread during an upload, its previews were already released and the
  // message is never shown, so tracking them would keep them alive past the thread.
  if (isCurrentRouteThread()) {
    optimisticBlobPreviews.track(optimisticMessage);
  } else {
    optimisticBlobPreviews.release(optimisticMessage);
  }
  setOptimisticUserMessages((existing) => [...existing, optimisticMessage]);
  setThreadError(threadIdForSend, null);
  if (expiredTerminalContextCount > 0) {
    const toastCopy = buildExpiredTerminalContextToastCopy(expiredTerminalContextCount, "omitted");
    toastManager.add(
      stackedThreadToast({
        type: "warning",
        title: toastCopy.title,
        description: toastCopy.description,
      }),
    );
  }
  const sentDraftThreadRef = isLocalDraftThread
    ? scopeThreadRef(environmentId, threadIdForSend)
    : null;
  // Keep new-thread flows from reusing this draft while attachments and worktree setup settle.
  if (sentDraftThreadRef) markPromotedDraftThreadByRef(sentDraftThreadRef);
  clearComposerDraftContent(composerDraftTarget);
  // The prompt ref and cursor belong to the thread on screen, which may no longer be this one.
  clearVisiblePrompt();
  return { optimisticMessage, sentDraftThreadRef };
}

function buildWorktreeBootstrap(
  projectCwd: string,
  baseBranch: string,
  { startFromOrigin, worktreeRepositories }: ComposerSendRuntime["input"],
) {
  return {
    prepareWorktree: {
      projectCwd,
      baseBranch,
      ...(startFromOrigin ? { startFromOrigin: true } : {}),
      ...(worktreeRepositories ? { repositories: worktreeRepositories } : {}),
    },
    runSetupScript: true,
  };
}

function buildTurnBootstrap(
  runtime: ComposerSendRuntime,
  turn: PreparedComposerTurn,
  title: string,
  threadCreateModelSelection: ModelSelection,
): StartThreadTurnInput["bootstrap"] {
  const { activeThreadBranch, draftThread, environmentId, isLocalDraftThread, runtimeMode } =
    runtime.input;
  const { activeThread, activeProject, plan } = turn;
  const { baseBranchForWorktree } = plan;
  const sendGroup = draftSendGroup(draftThread?.group, environmentId);
  if (!isLocalDraftThread && !baseBranchForWorktree) return undefined;
  const thread = isLocalDraftThread
    ? {
        createThread: {
          projectId: activeProject.id,
          title,
          modelSelection: threadCreateModelSelection,
          runtimeMode,
          interactionMode: DEFAULT_INTERACTION_MODE,
          branch: activeThreadBranch,
          worktreePath: activeThread.worktreePath,
          createdAt: activeThread.createdAt,
          ...(sendGroup ? { group: sendGroup } : {}),
        },
      }
    : { existingThread: { projectId: activeProject.id, title: activeThread.title } };
  return {
    ...thread,
    ...(baseBranchForWorktree
      ? buildWorktreeBootstrap(activeProject.workspaceRoot, baseBranchForWorktree, runtime.input)
      : {}),
  };
}

function buildComposerTurnInput(
  turn: PreparedComposerTurn,
  runtimeMode: StartThreadTurnInput["runtimeMode"],
  title: string,
  attachments: StartThreadTurnInput["message"]["attachments"],
  bootstrap: StartThreadTurnInput["bootstrap"],
): StartThreadTurnInput {
  const { buildOutgoingMessageContext } = turn;
  return {
    threadId: turn.activeThread.id,
    message: {
      messageId: turn.messageIdForSend,
      role: "user",
      attachments,
      ...withMessageContext({
        text: turn.outgoingMessageText,
        context: buildOutgoingMessageContext(
          boundAttachmentIds(attachments, turn.sendSnapshot.attachments),
        ),
      }),
    },
    modelSelection: turn.sendCtx.selectedModelSelection,
    titleSeed: title,
    runtimeMode,
    interactionMode: DEFAULT_INTERACTION_MODE,
    dispatchMode: turn.plan.turnDispatchMode,
    ...(turn.freshArm === undefined ? {} : { freshContext: true }),
    ...(bootstrap ? { bootstrap } : {}),
    createdAt: turn.messageCreatedAt,
  };
}

function startPreparedComposerTurn(
  runtime: ComposerSendRuntime,
  turn: PreparedComposerTurn,
  title: string,
  threadCreateModelSelection: ModelSelection,
  attachments: StartThreadTurnInput["message"]["attachments"],
) {
  const { draftId, environmentId, isLocalDraftThread, runtimeMode } = runtime.input;
  const { startThreadTurn } = runtime;
  const bootstrap = buildTurnBootstrap(runtime, turn, title, threadCreateModelSelection);
  const backgroundThreadRef =
    turn.submissionIntent === "background" && isLocalDraftThread
      ? scopeThreadRef(environmentId, turn.activeThread.id)
      : null;
  // Read the live session, not the render snapshot: the draft is finalized away once the
  // thread exists.
  const checkoutPullRequestUrl = isLocalDraftThread
    ? checkoutPullRequestUrlToLink(
        draftId === null ? null : useComposerDraftStore.getState().getDraftSession(draftId),
      )
    : null;
  if (backgroundThreadRef) beginBackgroundDraftSubmissionByRef(backgroundThreadRef);
  const startPromise = startThreadTurn({
    environmentId,
    input: buildComposerTurnInput(turn, runtimeMode, title, attachments, bootstrap),
  });
  return { startPromise, backgroundThreadRef, checkoutPullRequestUrl };
}

async function openBackgroundDraft(
  runtime: ComposerSendRuntime,
  turn: PreparedComposerTurn,
  backgroundThreadRef: ScopedThreadRef,
) {
  const { canAutoBalance, draftThread, activeThreadBranch, sendEnvMode, startFromOrigin } =
    runtime.input;
  const { handleNewThread } = runtime;
  const { activeProject } = turn;
  try {
    return Boolean(
      await handleNewThread(
        scopeProjectRef(activeProject.environmentId, activeProject.id),
        resolveBackgroundDraftWorkspaceOptions({
          envMode: sendEnvMode,
          branch: activeThreadBranch,
          startFromOrigin,
          canAutoBalance,
          environmentSelection: draftThread?.environmentSelection,
        }),
      ),
    );
  } catch (error) {
    clearBackgroundDraftSubmissionByRef(backgroundThreadRef);
    toastManager.add(
      stackedThreadToast({
        type: "warning",
        title: m(msg("Could not open a fresh composer")),
        description: thrownErrorMessage(error, m) ?? undefined,
      }),
    );
  }
  return false;
}

function finishStartedTurn(
  runtime: ComposerSendRuntime,
  turn: PreparedComposerTurn,
  sentDraftThreadRef: ScopedThreadRef | null,
  backgroundThreadRef: ScopedThreadRef | null,
  backgroundDraftOpened: boolean,
  checkoutPullRequestUrl: string | null,
  advanceToNextThread: (() => void) | null,
) {
  const {
    environmentId,
    routeThreadKey,
    clearUsageLimitsFor,
    setKeepFullHistory,
    acknowledgeActiveThreadWoke,
    handleNewThreadInActiveProject,
    linkCheckoutPullRequest,
  } = runtime.input;
  const { navigate, refreshProviders, isCurrentRouteThread } = runtime;
  const {
    activeThread,
    activeProject,
    sendCtx,
    submissionIntent,
    sendSnapshot,
    freshArm,
    trimmed,
    turnUsesAttachmentUploads,
  } = turn;
  const threadIdForSend = activeThread.id;
  const { attachments: composerAttachmentsSnapshot } = sendSnapshot;
  const { selectedModelSelection: ctxSelectedModelSelection } = sendCtx;
  if (isSkillReloadCommand(trimmed)) {
    void refreshProviders({
      environmentId,
      input: {
        instanceId: ctxSelectedModelSelection.instanceId,
        cwd: activeThread.worktreePath ?? activeProject.workspaceRoot,
        fresh: true,
      },
    });
  }
  if (checkoutPullRequestUrl) {
    linkCheckoutPullRequest(scopeThreadRef(environmentId, threadIdForSend), checkoutPullRequestUrl);
  }
  setKeepFullHistory(routeThreadKey, false);
  if (freshArm !== undefined) disarmFreshSession(routeThreadKey, freshArm);
  clearUsageLimitsFor(routeThreadKey);
  if (turnUsesAttachmentUploads) {
    releaseDraftAttachments(composerAttachmentsSnapshot);
  }
  acknowledgeActiveThreadWoke();
  // A draft still on screen finalizes once its thread route takes over.
  if (sentDraftThreadRef) {
    if (backgroundDraftOpened || !isCurrentRouteThread()) {
      finalizePromotedDraftThreadByRef(sentDraftThreadRef);
    } else {
      clearBackgroundDraftSubmissionByRef(sentDraftThreadRef);
    }
  }
  if (backgroundThreadRef) {
    if (backgroundDraftOpened) {
      toastManager.add({
        type: "success",
        title: m(msg("Started in background")),
        timeout: 5_000,
        actionProps: {
          children: m(msg({ context: "verb, opens the background thread" })`Open`),
          onClick: () => {
            void navigate({
              to: "/$environmentId/$threadId",
              params: buildThreadRouteParams(backgroundThreadRef),
            });
          },
        },
      });
    }
  } else if (isCurrentRouteThread()) {
    if (submissionIntent === "background") handleNewThreadInActiveProject();
    else advanceToNextThread?.();
  }
  void recordPromptSent(environmentId);
}

function settleComposerTurnAttachments(
  environmentId: EnvironmentId,
  files: PreparedComposerTurn["sendSnapshot"]["files"],
  attachmentsPromise: ReturnType<typeof prepareTurnAttachments>,
) {
  return settlePromise(async () => {
    const attachments = await attachmentsPromise;
    const { fileBlockReason } = liveAttachmentCapabilities(environmentId, files);
    if (fileBlockReason !== null) {
      throw new Error(fileBlockReason);
    }
    return attachments;
  });
}

export async function dispatchComposerTurn(
  runtime: ComposerSendRuntime,
  turn: PreparedComposerTurn,
  turnAttachmentsPromise: ReturnType<typeof prepareTurnAttachments>,
) {
  const {
    environmentId,
    activeThreadKey,
    activeProjectDefaultModelSelection,
    isServerThread,
    isLocalDraftThread,
    runtimeMode,
    localCheckoutBranchMismatch,
    sendQueuesBehindSetup,
    resetLocalDispatch,
    setSetupQueueSendThreadKey,
    persistThreadSettingsForNextTurn,
  } = runtime.input;
  const { startThreadTurn, sendInFlightRef, isCurrentRouteThread, releaseSendDock } = runtime;
  const { activeThread, sendCtx, submissionIntent, sendSnapshot, plan, messageCreatedAt } = turn;
  const threadIdForSend = activeThread.id;
  const { compactBeforeSend } = plan;
  const { files } = sendSnapshot;
  const { selectedModelSelection: ctxSelectedModelSelection, selectedModel: ctxSelectedModel } =
    sendCtx;
  const { optimisticMessage, sentDraftThreadRef } = showOptimisticTurn(runtime, turn);
  const title = deriveComposerSendTitle(sendSnapshot);
  const threadCreateModelSelection = createModelSelection(
    ctxSelectedModelSelection.instanceId,
    ctxSelectedModel || activeProjectDefaultModelSelection?.model || DEFAULT_MODEL,
    ctxSelectedModelSelection.options,
  );

  let failure: AtomCommandResult<unknown, unknown> | null = null;

  if (isServerThread) {
    const settingsResult = await persistThreadSettingsForNextTurn({
      threadId: threadIdForSend,
      createdAt: messageCreatedAt,
      ...(localCheckoutBranchMismatch ? { branch: localCheckoutBranchMismatch.currentBranch } : {}),
      runtimeMode,
      interactionMode: DEFAULT_INTERACTION_MODE,
    });
    if (settingsResult._tag === "Failure") {
      failure = settingsResult;
    }
  }

  const turnAttachmentsResult = await settleComposerTurnAttachments(
    environmentId,
    files,
    turnAttachmentsPromise,
  );
  if (failure === null && turnAttachmentsResult._tag === "Failure") {
    failure = turnAttachmentsResult;
  }

  // Starting the turn can move this thread in the list.
  const advanceToNextThread =
    submissionIntent === "next" && !isLocalDraftThread
      ? (planAdvanceToNextThread(scopeThreadRef(environmentId, threadIdForSend)) ??
        runtime.input.handleNewThreadInActiveProject)
      : null;

  if (failure === null && compactBeforeSend) {
    const compactResult = await startThreadTurn({
      environmentId,
      input: {
        threadId: threadIdForSend,
        message: {
          messageId: newMessageId(),
          role: "user",
          text: "/compact",
          attachments: [],
          idleCompaction: "onReturn",
        },
        modelSelection: ctxSelectedModelSelection,
        runtimeMode,
        interactionMode: DEFAULT_INTERACTION_MODE,
      },
    });
    if (compactResult._tag === "Failure") {
      failure = compactResult;
    }
  }

  let backgroundDraftOpened = false;
  let turnStartSucceeded = false;
  if (failure === null && turnAttachmentsResult._tag === "Success") {
    const { startPromise, backgroundThreadRef, checkoutPullRequestUrl } = startPreparedComposerTurn(
      runtime,
      turn,
      title,
      threadCreateModelSelection,
      turnAttachmentsResult.value,
    );
    if (backgroundThreadRef) {
      backgroundDraftOpened = await openBackgroundDraft(runtime, turn, backgroundThreadRef);
    }
    const startResult = await startPromise;
    if (startResult._tag === "Failure") {
      failure = startResult;
    } else {
      turnStartSucceeded = true;
      finishStartedTurn(
        runtime,
        turn,
        sentDraftThreadRef,
        backgroundThreadRef,
        backgroundDraftOpened,
        checkoutPullRequestUrl,
        advanceToNextThread,
      );
    }
  }

  if (failure !== null) {
    recoverFailedTurn(runtime, turn, failure, optimisticMessage, backgroundDraftOpened);
  }
  sendInFlightRef.current = false;
  setSetupQueueSendThreadKey((current) => (current === activeThreadKey ? null : current));
  if (!turnStartSucceeded) {
    releaseSendDock();
    if (!sendQueuesBehindSetup && isCurrentRouteThread()) resetLocalDispatch();
  }
}
