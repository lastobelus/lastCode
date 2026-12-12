import { msg } from "gt-react";
import { m } from "~/i18n/messages";
import { readWorktreeBaseBranch } from "../../worktreeRepositoryChoiceStore";
import { planComposerTurn } from "../ChatView.logic";
import { composerDraftContentChanged } from "./composerSend.logic";
import { ensureWorktreeLayoutApproved } from "../../worktreeLayoutApproval";
import type { ComposerTurnDraft } from "./composerSendTypes";
import type { ComposerSendRuntime } from "./useComposerSendRuntime";
import { prepareComposerTurn } from "./composerSendPreparation";

export async function planDraftTurn(runtime: ComposerSendRuntime, draft: ComposerTurnDraft) {
  const {
    forceQueueFollowUps,
    environmentId,
    activeThreadBranch,
    activeProjectIsScratch,
    activeMessageCount,
    isServerThread,
    isLocalDraftThread,
    knownIsGitRepo,
    phase,
    sendEnvMode,
    sendQueuesBehindSetup,
    keepFullHistory,
    resumeCompactionTokens,
    beginLocalDispatch,
    resetLocalDispatch,
    setThreadError,
  } = runtime.input;
  const { refreshLocalStatus, sendInFlightRef, isCurrentRouteThread, readDraft } = runtime;
  const {
    activeThread,
    activeProject,
    sendCtx,
    dispatchMode,
    submissionIntent,
    sendSnapshot,
    freshArm,
  } = draft;
  const threadIdForSend = activeThread.id;

  const { messageText: messageTextForSend } = sendSnapshot;
  const { multipleModelSelections } = sendCtx;
  // Until Git status loads the folder counts as a repository, which would refuse a plain
  // folder's worktree send for want of a base branch, so ask once before deciding.
  let projectIsGitRepo = knownIsGitRepo ?? true;
  if (
    knownIsGitRepo === undefined &&
    sendEnvMode === "worktree" &&
    !activeThreadBranch &&
    !activeThread.worktreePath &&
    !activeProjectIsScratch
  ) {
    const draftBeforeStatus = readDraft();
    sendInFlightRef.current = true;
    const status = await refreshLocalStatus({
      environmentId,
      input: { cwd: activeProject.workspaceRoot, omitResult: false },
    }).finally(() => {
      sendInFlightRef.current = false;
    });
    if (status._tag === "Success" && !("omitted" in status.value) && !status.value.isRepo) {
      projectIsGitRepo = false;
    }
    if (composerDraftContentChanged(draftBeforeStatus, readDraft())) {
      setThreadError(
        threadIdForSend,
        m(msg("Draft changed while preparing this message. Review it and send again.")),
      );
      return;
    }
  }
  const plan = planComposerTurn({
    messageText: messageTextForSend,
    sendQueuesBehindSetup,
    isServerThread,
    activeMessageCount,
    sendEnvMode,
    worktreePath: activeThread.worktreePath,
    activeThreadBranch,
    projectIsGitRepo,
    plainProjectBaseBranch: readWorktreeBaseBranch(activeProject),
    isScratchProject: activeProjectIsScratch,
    resumeCompactionTokens,
    keepFullHistory,
    phase,
    dispatchMode,
    freshContext: freshArm !== undefined,
  });
  const { missingWorktreeBaseBranch, baseBranchForWorktree } = plan;
  if (missingWorktreeBaseBranch) {
    setThreadError(
      threadIdForSend,
      m(msg("Select a base branch before sending in New worktree mode.")),
    );
    return;
  }
  // A project may set its worktrees up with its own commands, which run only once a person
  // has approved their text. Asking takes as long as the user does, so the draft is compared
  // across it like any other wait before a send.
  if (baseBranchForWorktree || multipleModelSelections !== null) {
    const draftBeforeApproval = readDraft();
    sendInFlightRef.current = true;
    // The commands are read as they are now, which takes a round trip, so the send shows as sending.
    const showsWait = isCurrentRouteThread();
    if (showsWait) {
      beginLocalDispatch({
        preparingWorktree: true,
        submissionIntent:
          submissionIntent === "background" && !isLocalDraftThread
            ? "foreground"
            : submissionIntent,
      });
    }
    const layoutApproval = await ensureWorktreeLayoutApproved({
      environmentId,
      projectId: activeProject.id,
      projectTitle: activeProject.title,
    }).finally(() => {
      sendInFlightRef.current = false;
      if (showsWait && isCurrentRouteThread()) resetLocalDispatch();
    });
    if (layoutApproval.status === "cancelled") return;
    if (layoutApproval.status === "blocked") {
      setThreadError(threadIdForSend, layoutApproval.message);
      return;
    }
    if (composerDraftContentChanged(draftBeforeApproval, readDraft())) {
      setThreadError(
        threadIdForSend,
        m(msg("Draft changed while preparing this message. Review it and send again.")),
      );
      return;
    }
  }
  return prepareComposerTurn(runtime, {
    ...draft,
    plan: {
      ...plan,
      shouldQueueBehindActiveRun:
        plan.shouldQueueBehindActiveRun || (forceQueueFollowUps && dispatchMode === "queue"),
    },
  });
}
