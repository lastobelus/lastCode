import * as Equal from "effect/Equal";
import { msg } from "gt-react";
import { readPendingWorkspaceDefault } from "../../lib/draftWorkspaceDefaults";
import { useStableCallback } from "../../hooks/useStableCallback";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { watchComposerSendEdits } from "./preparingComposerImages";
import { draftFanoutSelectionsAtom } from "./chatViewSend";
import type { ComposerSendInput } from "./composerSendTypes";
import { useComposerSendRuntime, type ComposerSendRuntime } from "./useComposerSendRuntime";
import { createComposerSend } from "./composerSendRequest";

function reportDraftChangedBeforeSend(runtime: ComposerSendRuntime) {
  const { m } = runtime;
  const { activeThread, setThreadError } = runtime.input;
  const { isCurrentRouteThread } = runtime;
  if (!isCurrentRouteThread() || !activeThread) return;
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
    if (result === "changed") return reportDraftChangedBeforeSend(runtime);
    if (result) return onSendLatest(...args);
  };
  const sendWithEnvironmentRefreshLatest = useStableCallback(sendWithEnvironmentRefresh);
  const onSendWithRouting = async (...args: Parameters<typeof onSend>) => {
    args[0]?.preventDefault();
    const workspaceDefault =
      draftId && !sendInFlightRef.current ? readPendingWorkspaceDefault(draftId) : null;
    if (workspaceDefault === null) return sendWithEnvironmentRefresh(...args);
    const { result, draftReady, sameRoute } = await waitBeforeSend(runtime, workspaceDefault);
    if (result === "moved") reportDraftChangedBeforeSend(runtime);
    if (result === false || result === "moved" || !draftReady || !sameRoute) return;
    return sendWithEnvironmentRefreshLatest(...args);
  };
  // No load-balancing refresh: it bails once the draft is no longer displayed, which is the
  // only time a detached send runs, so the draft keeps the environment it was dictated for.
  const captureDetachedSend = useStableCallback(() => onSend);
  return { onSend: onSendWithRouting, captureDetachedSend };
}
