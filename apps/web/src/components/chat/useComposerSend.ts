import * as Equal from "effect/Equal";
import { msg } from "gt-react";
import { useComposerDraftStore } from "../../composerDraftStore";
import { readPendingWorkspaceDefault } from "../../lib/draftWorkspaceDefaults";
import { useStableCallback } from "../../hooks/useStableCallback";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { watchComposerSendEdits } from "./preparingComposerImages";
import { draftFanoutSelectionsAtom } from "./chatViewSend";
import type { ComposerSendInput } from "./composerSendTypes";
import { useComposerSendRuntime, type ComposerSendRuntime } from "./useComposerSendRuntime";
import { createComposerSend } from "./composerSendRequest";

function draftNotSentToastId(draftId: ComposerSendInput["draftId"]) {
  return `chat-send-draft-not-sent:${draftId}`;
}

function isComposerRouteOpen(runtime: ComposerSendRuntime) {
  // Auto balance can move a draft to another machine while it stays open.
  return runtime.input.currentRouteThreadKeyRef.current !== null;
}

function reportDraftChangedBeforeSend(runtime: ComposerSendRuntime) {
  const { m, navigate } = runtime;
  const { activeThread, draftId, setThreadError } = runtime.input;
  const draft = draftId && useComposerDraftStore.getState().getDraftSession(draftId);
  // A second send can start the thread while the first one still waits.
  if (!draftId || !draft || draft.promotedTo) return;
  if (!isComposerRouteOpen(runtime) || !activeThread) {
    toastManager.add({
      ...stackedThreadToast({
        type: "warning",
        title: m(msg("Message not sent")),
        description: m(msg("Your new draft was kept.")),
        timeout: 0,
        actionProps: {
          children: m(msg("Open draft")),
          onClick: () => {
            void navigate({ to: "/draft/$draftId", params: { draftId } });
          },
        },
      }),
      id: draftNotSentToastId(draftId),
    });
    return;
  }
  setThreadError(
    activeThread.id,
    m(msg("Draft changed while preparing this message. Review it and send again.")),
  );
}
async function waitBeforeSend<T>(runtime: ComposerSendRuntime, pending: Promise<T>) {
  const { composerDraftTarget, routeThreadKey } = runtime.input;
  const { sendInFlightRef, isCurrentRouteThread } = runtime;
  const finishWatching = watchComposerSendEdits(composerDraftTarget);
  const fanoutSelectionsAtom = draftFanoutSelectionsAtom(routeThreadKey);
  const fanoutSelections = appAtomRegistry.get(fanoutSelectionsAtom);
  sendInFlightRef.current = true;
  const result = await pending
    .catch((error: unknown) => {
      finishWatching();
      return Promise.reject(error);
    })
    .finally(() => {
      sendInFlightRef.current = false;
    });
  const watchedStatus = finishWatching();
  const draftStatus =
    watchedStatus === "ready" &&
    !Equal.equals(fanoutSelections, appAtomRegistry.get(fanoutSelectionsAtom))
      ? "edited"
      : watchedStatus;
  const sameRoute = isCurrentRouteThread();
  if (draftStatus === "edited") reportDraftChangedBeforeSend(runtime);
  return { result, draftReady: draftStatus === "ready", sameRoute };
}

/**
 * Everything the composer's send button can start: a turn on this thread or a new one,
 * a multiple-model start, a queued or steering message, a plan follow-up or implementation
 * thread, a feedback upload, and resuming an interrupted run. Each path restores the draft
 * when it fails.
 */
export function useComposerSend(input: ComposerSendInput) {
  const runtime = useComposerSendRuntime(input);
  const onSend = createComposerSend(runtime);
  const { draftId, isGitRepo, refreshBeforeSend, readPendingEnvironmentChange } = input;
  const { sendInFlightRef } = runtime;
  const onSendLatest = useStableCallback(onSend);
  const sendWithEnvironmentRefresh = async (...args: Parameters<typeof onSend>) => {
    const refresh =
      args[3] || sendInFlightRef.current || readPendingEnvironmentChange() !== null
        ? null
        : refreshBeforeSend(isGitRepo);
    if (refresh === null) return onSend(...args);
    const { result, draftReady } = await waitBeforeSend(runtime, refresh);
    if (!draftReady) return;
    if (result === "changed" || !isComposerRouteOpen(runtime))
      return reportDraftChangedBeforeSend(runtime);
    if (result) return onSendLatest(...args);
  };
  const sendWithEnvironmentRefreshLatest = useStableCallback(sendWithEnvironmentRefresh);
  const onSendWithRouting = async (...args: Parameters<typeof onSend>) => {
    args[0]?.preventDefault();
    toastManager.close(draftNotSentToastId(draftId));
    const workspaceDefault =
      draftId && !sendInFlightRef.current ? readPendingWorkspaceDefault(draftId) : null;
    if (workspaceDefault === null) return sendWithEnvironmentRefresh(...args);
    const { result, draftReady, sameRoute } = await waitBeforeSend(runtime, workspaceDefault);
    if (result === "moved") reportDraftChangedBeforeSend(runtime);
    if (result === false || result === "moved" || !draftReady) return;
    if (!sameRoute) return reportDraftChangedBeforeSend(runtime);
    return sendWithEnvironmentRefreshLatest(...args);
  };
  // No load-balancing refresh: it bails once the draft is no longer displayed, which is the
  // only time a detached send runs, so the draft keeps the environment it was dictated for.
  const captureDetachedSend = useStableCallback(() => onSend);
  return { onSend: onSendWithRouting, captureDetachedSend };
}
