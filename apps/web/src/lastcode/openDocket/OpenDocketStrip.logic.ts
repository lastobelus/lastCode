import type { OrchestrationV2ThreadProjection, ScopedThreadRef } from "@t3tools/contracts";
import type { ChatMessage } from "~/types";
import { isElementOfAnyWindow } from "~/lib/ownerWindow";

// The chat can acknowledge a send before the ask subscription sees it.
export function pendingAskReplyKeys(
  thread: ScopedThreadRef,
  optimisticMessages: ReadonlyArray<ChatMessage>,
  projectedMessages: OrchestrationV2ThreadProjection["messages"] = [],
  projectedRuns: OrchestrationV2ThreadProjection["runs"] = [],
) {
  const replyRuns = new Set(
    projectedRuns
      .filter(
        (run) =>
          run.status !== "rolled_back" &&
          (run.status !== "cancelled" ||
            run.startedAt !== null ||
            run.restartContinuationOfRunId !== undefined),
      )
      .map((run) => run.id),
  );
  const keys = new Set<string>();
  for (const messages of [optimisticMessages, projectedMessages]) {
    for (const message of messages) {
      if (
        message.role !== "user" ||
        (message.createdBy !== undefined && message.createdBy !== "user")
      )
        continue;
      if (message.runId !== null && !replyRuns.has(message.runId)) continue;
      for (const record of message.context?.records ?? []) {
        if (record.kind !== "response" || !("ask" in record)) continue;
        const reply = record.ask;
        if (reply.threadId === thread.threadId && reply.environmentId === thread.environmentId) {
          keys.add(`${reply.askId}:${reply.askVersion}`);
        }
      }
    }
  }
  return keys;
}

export function undoRowVisible(revision: number, before: number) {
  return revision === before || revision === before + 1;
}

export function isOpenAskEscapeTarget(panel: HTMLElement, target: EventTarget | null): boolean {
  const doc = panel.ownerDocument;
  if (target === doc.body)
    return doc !== document || panel.closest("[data-side-chat-pane]") === null;
  if (!isElementOfAnyWindow(target)) return false;
  const chat = panel.closest("[data-chat-column]");
  return (
    panel.closest('[data-chat-composer-stack="true"]')?.contains(target) === true ||
    (chat !== null &&
      target.closest("[data-chat-column]") === chat &&
      target.closest("[data-chat-conversation]") !== null)
  );
}

export function openAskPanelHandlesEscape(doc: Document, target: EventTarget | null): boolean {
  return Array.from(doc.querySelectorAll<HTMLElement>("[data-open-ask-panel]")).some((panel) =>
    isOpenAskEscapeTarget(panel, target),
  );
}

export function allowOpenAskEscape(doc: Document, event: KeyboardEvent): boolean {
  return (
    event.key === "Escape" &&
    !event.isComposing &&
    event.keyCode !== 229 &&
    openAskPanelHandlesEscape(doc, event.target)
  );
}
