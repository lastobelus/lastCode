import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import type { SendContext } from "~/components/chat/composerSendTypes";
import type { AskResponse } from "./OpenDocketStrip.logic";

export type QuickReplyAnswer = "Yes" | "No";

export interface OpenDocketQuickReply {
  readonly answer: QuickReplyAnswer;
  readonly displayedReply: AskResponse;
  readonly selection: AskResponse;
}

export function quickReplySendContext(context: SendContext, answer: QuickReplyAnswer): SendContext {
  return {
    ...context,
    prompt: answer,
    images: [],
    files: [],
    terminalContexts: [],
    previewAnnotations: [],
    reviewComments: [],
    threadContexts: [],
    environmentContexts: [],
    multipleModelSelections: null,
    shownPendingApprovalIds: [],
  };
}

type Submit = (reply: OpenDocketQuickReply) => Promise<void>;
const composers = new Map<string, Set<Submit>>();

export function registerOpenDocketQuickReply(threadKey: string, submit: Submit) {
  const mounted = composers.get(threadKey) ?? new Set<Submit>();
  composers.set(threadKey, mounted);
  mounted.add(submit);
  return () => {
    mounted.delete(submit);
    if (mounted.size === 0) composers.delete(threadKey);
  };
}

export function submitOpenDocketQuickReply(thread: ScopedThreadRef, reply: OpenDocketQuickReply) {
  const mounted = composers.get(scopedThreadKey(thread));
  // During a route or pop-out transition two composers can briefly cover the same thread.
  if (mounted?.size === 1) return mounted.values().next().value?.(reply);
}
