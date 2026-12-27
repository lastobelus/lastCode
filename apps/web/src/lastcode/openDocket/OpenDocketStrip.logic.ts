import type {
  LastCodeOpenDocketAskId,
  LastCodeOpenDocketSummary,
} from "@t3tools/contracts/lastcodeOpenDocket";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import type { ResponseContextRecord } from "@t3tools/contracts/composerContext";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  sanitizeComposerContextLabel,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import { isElementOfAnyWindow } from "~/lib/ownerWindow";
import type { ChatMessage } from "~/types";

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
        const reply = draftOpenAsk(thread, record);
        if (reply) keys.add(`${reply.ask.askId}:${reply.ask.askVersion}`);
      }
    }
  }
  return keys;
}

export type AskResponse = Extract<ResponseContextRecord, { ask: unknown }>;

export function openDocketPanelAskId(
  showingHistory: boolean,
  viewOnlyAskId: LastCodeOpenDocketAskId | null,
  draftReply: AskResponse | null,
) {
  return showingHistory ? null : (viewOnlyAskId ?? draftReply?.ask.askId ?? null);
}

export function openDocketReply(
  thread: ScopedThreadRef,
  ask: Pick<LastCodeOpenDocketSummary, "id" | "version" | "title">,
): AskResponse {
  return {
    kind: "response",
    version: 1,
    contextId: toKindScopedComposerContextId(
      "response",
      `ask:${thread.environmentId}:${thread.threadId}:${ask.id}:${ask.version}`,
    ),
    label: sanitizeComposerContextLabel(ask.title, "response"),
    ask: {
      askId: ask.id,
      askVersion: ask.version,
      environmentId: thread.environmentId,
      threadId: thread.threadId,
    },
  };
}

export function draftOpenAsk(
  thread: ScopedThreadRef,
  reply: ResponseContextRecord | null | undefined,
): AskResponse | null {
  return reply &&
    "ask" in reply &&
    reply.ask.question === undefined &&
    reply.ask.threadId === thread.threadId &&
    reply.ask.environmentId === thread.environmentId
    ? reply
    : null;
}

export function followOpenAsk(
  thread: ScopedThreadRef,
  reply: AskResponse,
  liveAsk: LastCodeOpenDocketSummary | undefined,
  hasContent: boolean,
): AskResponse | null {
  if (hasContent) return reply;
  if (!liveAsk) return null;
  return liveAsk.version === reply.ask.askVersion ? reply : openDocketReply(thread, liveAsk);
}

export type AskQuestionDetail =
  | { kind: "ready"; version: number; title: string; detail: string; detailVersion?: number }
  | { kind: "older-server" }
  | { kind: "unavailable" };

export function askSendTarget(
  thread: ScopedThreadRef,
  reply: ResponseContextRecord | null,
  mode: "reply" | "queued-edit" | "provider-answer" | "side-chat",
  detail?: AskQuestionDetail,
) {
  if (mode === "provider-answer") return { kind: "provider-answer" } as const;
  const ask = mode === "side-chat" ? draftOpenAsk(thread, reply) : null;
  if (!ask) return { kind: "send", replyTo: reply } as const;
  if (!detail) return { kind: "loading", ask } as const;
  if (detail.kind !== "ready") return detail;
  return {
    kind: "send",
    replyTo: {
      ...ask,
      label: sanitizeComposerContextLabel(detail.title, "response"),
      contextId: toKindScopedComposerContextId(
        "response",
        `question:${thread.environmentId}:${thread.threadId}:${ask.ask.askId}:${detail.version}`,
      ),
      ask: {
        ...ask.ask,
        askVersion: detail.version,
        question: {
          ...(detail.detail ? { detail: detail.detail } : {}),
          ...(detail.detail &&
          detail.detailVersion !== undefined &&
          detail.detailVersion !== detail.version
            ? { detailVersion: detail.detailVersion }
            : {}),
        },
      },
    },
  } as const;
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
