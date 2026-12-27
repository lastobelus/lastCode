import { msg, type M } from "gt-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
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
import { DEFAULT_MODEL } from "@t3tools/contracts/model";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { createModelSelection, modelSelectionsEqual } from "@t3tools/shared/model";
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
  composerDraftHasUserContent,
  composerTargetKey,
  finalizePromotedDraftThreadByRef,
  isFollowUpDraft,
  markPromotedDraftThreadByRef,
  checkoutPullRequestUrlToLink,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { releaseDraftAttachments } from "../../lib/attachmentUploadQueue";
import { draftSendGroup } from "../../lib/draftThreadGroup";
import { pendingDraftWork } from "./pendingDraftWork";
import { hasActiveVoiceInput } from "~/speech/voiceInputSession";
import { prepareTurnAttachments } from "./chatViewSend";
import type { PreparedComposerTurn } from "./composerSendTypes";
import type { ComposerSendRuntime } from "./useComposerSendRuntime";
import { liveAttachmentCapabilities } from "./composerSendAttachments";
import { recoverFailedTurn } from "./composerSendRecovery";
import { countPreparingComposerImages } from "./preparingComposerImages";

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

function showOptimisticTurn(
  runtime: ComposerSendRuntime,
  turn: PreparedComposerTurn,
  messageSent: Promise<void>,
) {
  const { m } = runtime;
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
    const toastCopy = buildExpiredTerminalContextToastCopy(
      expiredTerminalContextCount,
      "omitted",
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
  const sentDraftThreadRef = isLocalDraftThread
    ? scopeThreadRef(environmentId, threadIdForSend)
    : null;
  // Keep new-thread flows from reusing this draft while attachments and worktree setup settle.
  if (sentDraftThreadRef) markPromotedDraftThreadByRef(sentDraftThreadRef);
  const wasFollowUpDraft = !turn.quickReply && isFollowUpDraft(composerDraftTarget);
  if (!turn.quickReply) {
    clearComposerDraftContent(composerDraftTarget, { keepSavedUntil: messageSent });
    if (turn.retainedAskReply)
      useComposerDraftStore.getState().setReplyTo(composerDraftTarget, turn.retainedAskReply);
    // The prompt ref and cursor belong to the thread on screen, which may no longer be this one.
    clearVisiblePrompt();
  }
  return { optimisticMessage, sentDraftThreadRef, wasFollowUpDraft };
}

function buildWorktreeBootstrap(
  projectCwd: string,
  baseBranch: string | undefined,
  plainProjectBaseBranch: string,
  { startFromOrigin, worktreeRepositories }: ComposerSendRuntime["input"],
) {
  return {
    prepareWorktree: {
      projectCwd,
      ...(baseBranch !== undefined
        ? { baseBranch }
        : plainProjectBaseBranch && { plainProjectBaseBranch }),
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
): StartThreadTurnInput["bootstrap"] {
  const {
    activeThreadBranch,
    activeProjectDefaultModelSelection,
    draftThread,
    environmentId,
    isLocalDraftThread,
    runtimeMode,
  } = runtime.input;
  const { activeThread, activeProject, plan, sendCtx } = turn;
  const { baseBranchForWorktree } = plan;
  const sendGroup = draftSendGroup(draftThread?.group, environmentId);
  if (!isLocalDraftThread && baseBranchForWorktree === null) return undefined;
  const { selectedModelSelection, selectedModel } = sendCtx;
  const thread = isLocalDraftThread
    ? {
        createThread: {
          projectId: activeProject.id,
          title,
          modelSelection: createModelSelection(
            selectedModelSelection.instanceId,
            selectedModel || activeProjectDefaultModelSelection?.model || DEFAULT_MODEL,
            selectedModelSelection.options,
          ),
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
    ...(baseBranchForWorktree === null
      ? {}
      : buildWorktreeBootstrap(
          activeProject.workspaceRoot,
          baseBranchForWorktree,
          turn.plainProjectBaseBranch,
          runtime.input,
        )),
  };
}

interface ComposerTurnRequest {
  title: string;
  attachments: StartThreadTurnInput["message"]["attachments"];
  onSent: () => void;
}

function buildComposerTurnInput(
  turn: PreparedComposerTurn,
  runtimeMode: StartThreadTurnInput["runtimeMode"],
  { title, attachments, onSent }: ComposerTurnRequest,
  bootstrap: StartThreadTurnInput["bootstrap"],
): StartThreadTurnInput {
  const { buildOutgoingMessageContext } = turn;
  const modelSelection = turn.sendCtx.selectedModelSelection;
  const followsThreadSelection =
    !bootstrap &&
    turn.plan.turnDispatchMode === "queue" &&
    modelSelectionsEqual(modelSelection, turn.activeThread.modelSelection);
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
    ...(followsThreadSelection ? {} : { modelSelection }),
    titleSeed: title,
    runtimeMode,
    interactionMode: DEFAULT_INTERACTION_MODE,
    dispatchMode: turn.plan.turnDispatchMode,
    ...(turn.freshArm === undefined ? {} : { freshContext: true }),
    ...(bootstrap ? { bootstrap } : {}),
    createdAt: turn.messageCreatedAt,
    waitForSession: true,
    onSent,
  };
}

function startPreparedComposerTurn(
  runtime: ComposerSendRuntime,
  turn: PreparedComposerTurn,
  request: ComposerTurnRequest,
) {
  const { draftId, environmentId, isLocalDraftThread, runtimeMode } = runtime.input;
  const { startThreadTurn } = runtime;
  const bootstrap = buildTurnBootstrap(runtime, turn, request.title);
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
  const finishProjectCheck =
    turn.plan.baseBranchForWorktree === undefined &&
    !runtime.input.sendQueuesBehindSetup &&
    runtime.isCurrentRouteThread()
      ? runtime.input.beginWorktreeSetup({ environmentId, threadId: turn.activeThread.id }, true)
      : undefined;
  const launch = startThreadTurn({
    environmentId,
    input: buildComposerTurnInput(turn, runtimeMode, request, bootstrap),
  });
  const startPromise = finishProjectCheck ? launch.finally(finishProjectCheck) : launch;
  return { startPromise, backgroundThreadRef, checkoutPullRequestUrl };
}

async function openBackgroundDraft(
  runtime: ComposerSendRuntime,
  turn: PreparedComposerTurn,
  backgroundThreadRef: ScopedThreadRef,
) {
  const { m } = runtime;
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

interface StartedComposerTurn {
  sentDraftThreadRef: ScopedThreadRef | null;
  backgroundThreadRef: ScopedThreadRef | null;
  backgroundDraftOpened: boolean;
  checkoutPullRequestUrl: string | null;
  advanceToNextThread: (() => void) | null;
}

function applyStartedTurnEffects(
  runtime: ComposerSendRuntime,
  turn: PreparedComposerTurn,
  checkoutPullRequestUrl: string | null,
) {
  const {
    environmentId,
    routeThreadKey,
    clearUsageLimitsFor,
    setKeepFullHistory,
    keepFullHistory,
    acknowledgeActiveThreadWoke,
    linkCheckoutPullRequest,
  } = runtime.input;
  const { activeThread, activeProject, sendCtx, sendSnapshot, freshArm, trimmed } = turn;
  if (isSkillReloadCommand(trimmed)) {
    void runtime.refreshProviders({
      environmentId,
      input: {
        instanceId: sendCtx.selectedModelSelection.instanceId,
        cwd: activeThread.worktreePath ?? activeProject.workspaceRoot,
        fresh: true,
      },
    });
  }
  if (checkoutPullRequestUrl) {
    linkCheckoutPullRequest(scopeThreadRef(environmentId, activeThread.id), checkoutPullRequestUrl);
  }
  if (keepFullHistory) setKeepFullHistory(routeThreadKey, false);
  if (freshArm !== undefined) disarmFreshSession(routeThreadKey, freshArm);
  clearUsageLimitsFor(routeThreadKey);
  if (turn.turnUsesAttachmentUploads) {
    releaseDraftAttachments(sendSnapshot.attachments);
  }
  acknowledgeActiveThreadWoke();
}

function settleSentDraftThread(
  runtime: ComposerSendRuntime,
  sentDraftThreadRef: ScopedThreadRef,
  backgroundDraftOpened: boolean,
) {
  // A draft still on screen finalizes once its thread route takes over.
  if (backgroundDraftOpened || !runtime.isCurrentRouteThread()) {
    finalizePromotedDraftThreadByRef(sentDraftThreadRef);
  } else {
    clearBackgroundDraftSubmissionByRef(sentDraftThreadRef);
  }
}

function showStartedInBackgroundToast(
  runtime: ComposerSendRuntime,
  backgroundThreadRef: ScopedThreadRef,
) {
  const { m } = runtime;
  toastManager.add({
    type: "success",
    title: m(msg("Started in background")),
    timeout: 5_000,
    actionProps: {
      children: m(msg({ context: "verb, opens the background thread" })`Open`),
      onClick: () => {
        void runtime.navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(backgroundThreadRef),
        });
      },
    },
  });
}

function followStartedTurn(
  runtime: ComposerSendRuntime,
  turn: PreparedComposerTurn,
  { backgroundThreadRef, backgroundDraftOpened, advanceToNextThread }: StartedComposerTurn,
) {
  if (backgroundThreadRef) {
    if (backgroundDraftOpened) showStartedInBackgroundToast(runtime, backgroundThreadRef);
    return;
  }
  if (!runtime.isCurrentRouteThread()) return;
  if (turn.submissionIntent === "background") runtime.input.handleNewThreadInActiveProject();
  else advanceToNextThread?.();
}

function finishStartedTurn(
  runtime: ComposerSendRuntime,
  turn: PreparedComposerTurn,
  started: StartedComposerTurn,
) {
  applyStartedTurnEffects(runtime, turn, started.checkoutPullRequestUrl);
  if (turn.quickReply) {
    const target = runtime.input.composerDraftTarget;
    const draftKey = composerTargetKey(target);
    const store = useComposerDraftStore.getState();
    const draft = store.getComposerDraft(target);
    if (
      draft?.replyTo === turn.quickReply.selection &&
      !composerDraftHasUserContent(draft) &&
      !pendingDraftWork.has(draftKey) &&
      !hasActiveVoiceInput(draftKey) &&
      countPreparingComposerImages(draftKey) === 0
    )
      store.setReplyTo(target, null);
  }
  if (started.sentDraftThreadRef) {
    settleSentDraftThread(runtime, started.sentDraftThreadRef, started.backgroundDraftOpened);
  }
  followStartedTurn(runtime, turn, started);
  void recordPromptSent(runtime.input.environmentId);
}

function settleComposerTurnAttachments(
  environmentId: EnvironmentId,
  files: PreparedComposerTurn["sendSnapshot"]["files"],
  attachmentsPromise: ReturnType<typeof prepareTurnAttachments>,
  m: M,
) {
  return settlePromise(async () => {
    const attachments = await attachmentsPromise;
    const { fileBlockReason } = liveAttachmentCapabilities(environmentId, files, m);
    if (fileBlockReason !== null) {
      throw new Error(fileBlockReason);
    }
    return attachments;
  });
}

type DispatchFailure = Extract<AtomCommandResult<unknown, unknown>, { _tag: "Failure" }>;

interface DispatchOutcome {
  failure: DispatchFailure | null;
  backgroundDraftOpened: boolean;
}

function persistServerThreadSettings(runtime: ComposerSendRuntime, turn: PreparedComposerTurn) {
  const {
    isServerThread,
    runtimeMode,
    localCheckoutBranchMismatch,
    persistThreadSettingsForNextTurn,
  } = runtime.input;
  if (!isServerThread) return null;
  return persistThreadSettingsForNextTurn({
    threadId: turn.activeThread.id,
    createdAt: turn.messageCreatedAt,
    ...(localCheckoutBranchMismatch ? { branch: localCheckoutBranchMismatch.currentBranch } : {}),
    runtimeMode,
    interactionMode: DEFAULT_INTERACTION_MODE,
  });
}

async function settleDispatchAttachments(
  runtime: ComposerSendRuntime,
  turn: PreparedComposerTurn,
  turnAttachmentsPromise: ReturnType<typeof prepareTurnAttachments>,
) {
  const settingsResult = await persistServerThreadSettings(runtime, turn);
  const turnAttachmentsResult = await settleComposerTurnAttachments(
    runtime.input.environmentId,
    turn.sendSnapshot.files,
    turnAttachmentsPromise,
    runtime.m,
  );
  return settingsResult?._tag === "Failure" ? settingsResult : turnAttachmentsResult;
}

function planAdvanceAfterSend(runtime: ComposerSendRuntime, turn: PreparedComposerTurn) {
  const { environmentId, isLocalDraftThread, handleNewThreadInActiveProject } = runtime.input;
  if (turn.submissionIntent !== "next" || isLocalDraftThread) return null;
  return (
    planAdvanceToNextThread(scopeThreadRef(environmentId, turn.activeThread.id)) ??
    handleNewThreadInActiveProject
  );
}

async function compactBeforeSend(
  runtime: ComposerSendRuntime,
  turn: PreparedComposerTurn,
): Promise<DispatchFailure | null> {
  if (!turn.plan.compactBeforeSend) return null;
  const { environmentId, runtimeMode } = runtime.input;
  const compactResult = await runtime.startThreadTurn({
    environmentId,
    input: {
      threadId: turn.activeThread.id,
      message: {
        messageId: newMessageId(),
        role: "user",
        text: "/compact",
        attachments: [],
        idleCompaction: "onReturn",
      },
      modelSelection: turn.sendCtx.selectedModelSelection,
      runtimeMode,
      interactionMode: DEFAULT_INTERACTION_MODE,
      waitForSession: true,
    },
  });
  return compactResult._tag === "Failure" ? compactResult : null;
}

interface ComposerTurnLaunch extends ComposerTurnRequest {
  sentDraftThreadRef: ScopedThreadRef | null;
  advanceToNextThread: (() => void) | null;
}

async function launchComposerTurn(
  runtime: ComposerSendRuntime,
  turn: PreparedComposerTurn,
  launch: ComposerTurnLaunch,
): Promise<DispatchOutcome> {
  const compactFailure = await compactBeforeSend(runtime, turn);
  if (compactFailure) return { failure: compactFailure, backgroundDraftOpened: false };
  const { startPromise, backgroundThreadRef, checkoutPullRequestUrl } = startPreparedComposerTurn(
    runtime,
    turn,
    launch,
  );
  const backgroundDraftOpened = backgroundThreadRef
    ? await openBackgroundDraft(runtime, turn, backgroundThreadRef)
    : false;
  const startResult = await startPromise;
  if (startResult._tag === "Failure") return { failure: startResult, backgroundDraftOpened };
  finishStartedTurn(runtime, turn, {
    sentDraftThreadRef: launch.sentDraftThreadRef,
    backgroundThreadRef,
    backgroundDraftOpened,
    checkoutPullRequestUrl,
    advanceToNextThread: launch.advanceToNextThread,
  });
  return { failure: null, backgroundDraftOpened };
}

function settleComposerDispatch(
  runtime: ComposerSendRuntime,
  turn: PreparedComposerTurn,
  { optimisticMessage, wasFollowUpDraft }: ReturnType<typeof showOptimisticTurn>,
  { failure, backgroundDraftOpened }: DispatchOutcome,
) {
  const { activeThreadKey, sendQueuesBehindSetup, resetLocalDispatch, setSetupQueueSendThreadKey } =
    runtime.input;
  if (failure)
    recoverFailedTurn(
      runtime,
      turn,
      failure,
      optimisticMessage,
      backgroundDraftOpened,
      wasFollowUpDraft,
    );
  runtime.sendInFlightRef.current = false;
  setSetupQueueSendThreadKey((current) => (current === activeThreadKey ? null : current));
  if (!failure) return;
  runtime.releaseSendDock();
  if (!sendQueuesBehindSetup && runtime.isCurrentRouteThread()) resetLocalDispatch();
}

export async function dispatchComposerTurn(
  runtime: ComposerSendRuntime,
  turn: PreparedComposerTurn,
  turnAttachmentsPromise: ReturnType<typeof prepareTurnAttachments>,
) {
  let markMessageSent!: () => void;
  const messageSent = new Promise<void>((resolve) => {
    markMessageSent = resolve;
  });
  try {
    const optimistic = showOptimisticTurn(runtime, turn, messageSent);
    const title = deriveComposerSendTitle(turn.sendSnapshot, runtime.m);
    const attachmentsResult = await settleDispatchAttachments(
      runtime,
      turn,
      turnAttachmentsPromise,
    );
    // Starting the turn can move this thread in the list.
    const advanceToNextThread = planAdvanceAfterSend(runtime, turn);
    const outcome: DispatchOutcome =
      attachmentsResult._tag === "Failure"
        ? { failure: attachmentsResult, backgroundDraftOpened: false }
        : await launchComposerTurn(runtime, turn, {
            title,
            attachments: attachmentsResult.value,
            onSent: markMessageSent,
            sentDraftThreadRef: optimistic.sentDraftThreadRef,
            advanceToNextThread,
          });
    settleComposerDispatch(runtime, turn, optimistic, outcome);
  } finally {
    markMessageSent();
  }
}
