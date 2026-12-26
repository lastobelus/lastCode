import type {
  ComposerContextRecord,
  ResponseContextRecord,
} from "@t3tools/contracts/composerContext";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { getMessages, msg, useMessages } from "gt-react";
import { ReplyIcon } from "lucide-react";
import type { ComposerBannerStackItem } from "~/components/chat/ComposerBannerStack";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import type { MessageResolver } from "~/i18n/messages";
import { isSameComposerContextPayload } from "~/lib/composerContextRecords";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { openDocketAtoms } from "./openDocketAtoms";
import { openDocketCopy } from "./OpenDocketCopy";
import { draftOpenAsk, type AskQuestionDetail, type AskResponse } from "./OpenDocketStrip.logic";
import { sidebarAskViewConflicts } from "./sidebar/sidebarAskIntent";

export async function loadAskQuestionDetail(
  thread: ScopedThreadRef,
  { ask, label }: AskResponse,
): Promise<AskQuestionDetail> {
  const listing = openDocketAtoms.open({
    environmentId: thread.environmentId,
    input: { threadId: thread.threadId },
  });
  return Effect.runPromise(
    Effect.gen(function* () {
      const current = yield* AtomRegistry.getResult(appAtomRegistry, listing);
      if (!current.supportsAskQuestions) return { kind: "older-server" } as const;
      const liveAsk = current.asks.find(({ id }) => id === ask.askId);
      const origin = yield* AtomRegistry.getResult(
        appAtomRegistry,
        openDocketAtoms.origin({
          environmentId: thread.environmentId,
          input: { askId: ask.askId, historyRevision: current.historyRevision },
        }),
      );
      if (liveAsk && origin.askVersion !== liveAsk.version) return { kind: "unavailable" } as const;
      return {
        kind: "ready",
        version: liveAsk?.version ?? ask.askVersion,
        title: liveAsk?.title ?? label,
        detail: origin.detail,
        ...(origin.askVersion === undefined ? {} : { detailVersion: origin.askVersion }),
      } as const;
    }).pipe(
      Effect.timeout("5 seconds"),
      Effect.orElseSucceed(() => ({ kind: "unavailable" }) as const),
    ),
  );
}

export function replyContextMatchesThread(record: ResponseContextRecord, thread: ScopedThreadRef) {
  if ("ask" in record) return draftOpenAsk(thread, record) !== null;
  return (
    record.citation.threadId === thread.threadId &&
    record.citation.environmentId === thread.environmentId
  );
}

const warnedAtVersion = new WeakMap<ResponseContextRecord, number | "closed" | "unknown">();

function showReplyWarning(
  title: Parameters<MessageResolver>[0],
  description: Parameters<MessageResolver>[0],
) {
  void getMessages().then((m) => {
    toastManager.add(
      stackedThreadToast({ type: "warning", title: m(title), description: m(description) }),
    );
  });
}

export function warnBeforeSendingAskReply(
  thread: ScopedThreadRef,
  record: ResponseContextRecord | null,
  original: ComposerContextRecord | undefined,
): boolean {
  const reply = draftOpenAsk(thread, record);
  if (!reply) return false;
  const listing = appAtomRegistry.get(
    openDocketAtoms.open({
      environmentId: thread.environmentId,
      input: { threadId: thread.threadId },
    }),
  );
  if (AsyncResult.isSuccess(listing) && !listing.value.supportsAskReplies) {
    showReplyWarning(msg("Message not sent"), msg("Update the server to enable it."));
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
  showReplyWarning(
    current === "unknown" ? openDocketCopy.replyUnverified : openDocketCopy.replyChanged,
    openDocketCopy.replySendAgain,
  );
  return true;
}

export function warnBeforeSendingFromAskView(
  composerScope: object,
  thread: ScopedThreadRef,
  reply: ResponseContextRecord | null | undefined,
  m: MessageResolver,
): boolean {
  if (!sidebarAskViewConflicts(composerScope, thread, draftOpenAsk(thread, reply))) return false;
  toastManager.add(
    stackedThreadToast({
      type: "warning",
      title: m(msg("Message not sent")),
      description: m(openDocketCopy.confirmViewedAskReply),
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
  record,
  copyMarkdown,
}: {
  record: AskResponse;
  copyMarkdown: string;
}) {
  const m = useMessages();
  return (
    <span
      className="block rounded-lg bg-muted px-2.5 py-1.5 text-sm text-muted-foreground"
      data-markdown-copy={copyMarkdown}
    >
      {m(
        record.ask.question === undefined
          ? openDocketCopy.replyToAsk
          : openDocketCopy.questionAboutAsk,
      )}{" "}
      · {record.label}
    </span>
  );
}
