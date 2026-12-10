import { createOpenDocketAtoms } from "@t3tools/client-runtime/state/lastcode-open-docket";
import { createEnvironmentRpcCommand, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  OPEN_DOCKET_REPLY_CHANGED_DETAIL,
  OPEN_DOCKET_RPC_METHODS,
  OrchestrationV2DispatchCommandError,
} from "@t3tools/contracts";
import type {
  LastCodeOpenDocketSummary,
  ResponseContextRecord,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { Schema } from "effect";
import {
  sanitizeComposerContextLabel,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import { msg, useMessages } from "gt-react";
import { ReplyIcon } from "lucide-react";
import { composerDraftContentChanged } from "~/components/chat/composerSend.logic";
import type { ComposerBannerStackItem } from "~/components/chat/ComposerBannerStack";
import type { ComposerSendRuntime } from "~/components/chat/useComposerSendRuntime";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { useComposerDraftStore } from "~/composerDraftStore";
import { connectionAtomRuntime } from "~/connection/runtime";
import { m, type MessageResolver } from "~/i18n/messages";
import { isSameComposerContextPayload } from "~/lib/composerContextRecords";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { openDocketCopy } from "./OpenDocketCopy";

export const openDocketAtoms = createOpenDocketAtoms(connectionAtomRuntime);
const readReplyStatus = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "open-asks:reply-status",
  tag: OPEN_DOCKET_RPC_METHODS.replyStatus,
});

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

const isOrchestrationDispatchError = Schema.is(OrchestrationV2DispatchCommandError);

export function askReplyRejectionMessage(error: unknown): string | undefined {
  if (isOrchestrationDispatchError(error) && error.detail === OPEN_DOCKET_REPLY_CHANGED_DETAIL)
    return m(openDocketCopy.replyChanged);
}

export function blockConflictingAskRestore(
  reply: ResponseContextRecord | undefined,
  target: ScopedThreadRef | string,
  current: ResponseContextRecord | null | undefined,
): boolean {
  if (!reply || (!("ask" in reply) && (!current || !("ask" in current)))) return false;
  const wrongThread = typeof target === "string" || !replyContextMatchesThread(reply, target);
  if (
    !wrongThread &&
    (!current ||
      (current.contextId === reply.contextId && isSameComposerContextPayload(current, reply)))
  )
    return false;
  toastManager.add(
    stackedThreadToast({
      type: "info",
      title: m(wrongThread ? openDocketCopy.stashWrongThread : openDocketCopy.stashOtherReply),
      description: m(
        wrongThread ? openDocketCopy.stashWrongThreadDetail : openDocketCopy.stashOtherReplyDetail,
      ),
    }),
  );
  return true;
}

const warnedAtVersion = new WeakMap<ResponseContextRecord, number | null>();

export function prepareOpenDocketReply(
  thread: ScopedThreadRef,
  runtime: ComposerSendRuntime,
): Promise<boolean> | null {
  const draft = runtime.readDraft();
  const reply = draft?.replyTo;
  if (!reply || !("ask" in reply)) return null;
  const original = runtime.input.queuedRunEdit.originalReply;
  if (
    original?.contextId === reply.contextId &&
    "ask" in original &&
    isSameComposerContextPayload(original, reply)
  )
    return null;

  const check = async () => {
    if (!replyContextMatchesThread(reply, thread)) {
      warnAboutReply(false);
      return false;
    }
    const result = await runAtomCommand(
      appAtomRegistry,
      readReplyStatus,
      {
        environmentId: thread.environmentId,
        input: { threadId: thread.threadId, askId: reply.ask.askId },
      },
      { reportFailure: false },
    );
    if (composerDraftContentChanged(draft, runtime.readDraft())) {
      toastManager.add(
        stackedThreadToast({
          type: "info",
          title: m(msg("Your message changed, so it wasn't sent.")),
        }),
      );
      return false;
    }
    if (result._tag !== "Success") {
      warnAboutReply(false);
      return false;
    }
    const { version, open } = result.value;
    if ((open && version === reply.ask.askVersion) || version === reply.ask.confirmedVersion)
      return true;
    if (warnedAtVersion.get(reply) === version) {
      useComposerDraftStore.getState().setReplyTo(runtime.input.composerDraftTarget, {
        ...reply,
        ask: { ...reply.ask, confirmedVersion: version },
      });
      return true;
    }
    warnedAtVersion.set(reply, version);
    warnAboutReply(true);
    return false;
  };
  runtime.sendInFlightRef.current = true;
  return check().finally(() => {
    runtime.sendInFlightRef.current = false;
  });
}

function warnAboutReply(verified: boolean) {
  toastManager.add(
    stackedThreadToast({
      type: "warning",
      title: m(verified ? openDocketCopy.replyChanged : openDocketCopy.replyUnverified),
      ...(verified ? { description: m(openDocketCopy.replySendAgain) } : {}),
    }),
  );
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
