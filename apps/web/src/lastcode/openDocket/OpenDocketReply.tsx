import { createOpenDocketAtoms } from "@t3tools/client-runtime/state/lastcode-open-docket";
import type {
  ComposerContextRecord,
  LastCodeOpenDocketSummary,
  ResponseContextRecord,
  ScopedThreadRef,
} from "@t3tools/contracts";
import {
  sanitizeComposerContextLabel,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import { AsyncResult } from "effect/reactivity";
import { msg, useMessages } from "gt-react";
import { ReplyIcon } from "lucide-react";
import type { ComposerBannerStackItem } from "~/components/chat/ComposerBannerStack";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { connectionAtomRuntime } from "~/connection/runtime";
import { m, type MessageResolver } from "~/i18n/messages";
import { isSameComposerContextPayload } from "~/lib/composerContextRecords";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { openDocketCopy } from "./OpenDocketCopy";

export const openDocketAtoms = createOpenDocketAtoms(connectionAtomRuntime);

export function openDocketReply(
  thread: ScopedThreadRef,
  ask: LastCodeOpenDocketSummary,
): ResponseContextRecord {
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

export function replyContextMatchesThread(record: ResponseContextRecord, thread: ScopedThreadRef) {
  const source = "ask" in record ? record.ask : record.citation;
  return source.threadId === thread.threadId && source.environmentId === thread.environmentId;
}

const warnedAtVersion = new WeakMap<ResponseContextRecord, number | "closed" | "unknown">();

export function warnBeforeSendingAskReply(
  thread: ScopedThreadRef,
  reply: ResponseContextRecord | null,
  original: ComposerContextRecord | undefined,
): boolean {
  if (reply === null || !("ask" in reply) || !replyContextMatchesThread(reply, thread))
    return false;
  const listing = appAtomRegistry.get(
    openDocketAtoms.open({
      environmentId: thread.environmentId,
      input: { threadId: thread.threadId },
    }),
  );
  if (AsyncResult.isSuccess(listing) && !listing.value.supportsAskReplies) {
    toastManager.add(
      stackedThreadToast({
        type: "warning",
        title: m(msg("Message not sent")),
        description: m(msg("Update the server to enable it.")),
      }),
    );
    return true;
  }
  if (
    original?.contextId === reply.contextId &&
    "ask" in original &&
    isSameComposerContextPayload(original, reply)
  )
    return false;
  const current = AsyncResult.isSuccess(listing)
    ? (listing.value.asks.find((ask) => ask.id === reply.ask.askId)?.version ?? "closed")
    : "unknown";
  if (current === reply.ask.askVersion) return false;
  if (warnedAtVersion.get(reply) === current) {
    warnedAtVersion.delete(reply);
    return false;
  }
  warnedAtVersion.set(reply, current);
  toastManager.add(
    stackedThreadToast({
      type: "warning",
      title: m(
        current === "unknown" ? openDocketCopy.replyUnverified : openDocketCopy.replyChanged,
      ),
      description: m(openDocketCopy.replySendAgain),
    }),
  );
  return true;
}

export function openDocketReplyBanner(
  reply: ResponseContextRecord | null,
  m: MessageResolver,
  dismissLabel: string,
  onDismiss: () => void,
): readonly ComposerBannerStackItem[] {
  if (!reply || !("ask" in reply)) return [];
  return [
    {
      id: "reply-to",
      variant: "default",
      icon: <ReplyIcon />,
      title: m(openDocketCopy.replyingToAsk),
      description: reply.label,
      dismissLabel,
      onDismiss,
    },
  ];
}

export function OpenDocketReplyCard({
  label,
  copyMarkdown,
}: {
  label: string;
  copyMarkdown: string;
}) {
  const m = useMessages();
  return (
    <span
      className="block rounded-lg bg-muted px-2.5 py-1.5 text-sm text-muted-foreground"
      data-markdown-copy={copyMarkdown}
    >
      {m(openDocketCopy.replyToAsk)} · {label}
    </span>
  );
}
