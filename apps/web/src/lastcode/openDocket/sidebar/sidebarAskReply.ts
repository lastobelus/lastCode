import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { StartThreadTurnInput } from "@t3tools/client-runtime/operations";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type LastCodeOpenDocketListedAsk,
  type LastCodeOpenDocketListing,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { msg, useMessages } from "gt-react";
import { useState } from "react";
import { create } from "zustand";
import { newMessageId } from "~/lib/utils";
import { readThreadShell } from "~/state/entities";
import { readEnvironmentScope } from "~/state/session";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { openDocketCopy } from "../OpenDocketCopy";
import { openDocketAtoms } from "../openDocketAtoms";
import type { QuickReplyAnswer } from "../OpenDocketQuickReply";
import { openDocketReply } from "../OpenDocketStrip.logic";

const useSendingSidebarReplies = create<ReadonlySet<string>>(() => new Set());

type ReplyCheck =
  | { readonly kind: "send"; readonly input: StartThreadTurnInput }
  | { readonly kind: "changed" | "unverified" | "pending-input" | "denied" };

export function verifySidebarAskReply(
  thread: ScopedThreadRef,
  displayed: LastCodeOpenDocketListedAsk,
  answer: QuickReplyAnswer,
  listing: LastCodeOpenDocketListing | null,
  shell: Pick<
    EnvironmentThreadShell,
    "runtimeMode" | "interactionMode" | "hasPendingUserInput"
  > | null,
  canOperate: boolean,
): ReplyCheck {
  if (!canOperate) return { kind: "denied" };
  if (!listing?.supportsAskReplies || shell === null) return { kind: "unverified" };
  if (shell.hasPendingUserInput) return { kind: "pending-input" };
  const current = listing.asks.find((ask) => ask.id === displayed.id);
  if (current?.version !== displayed.version || current.requestLink || current.replyPending) {
    return { kind: "changed" };
  }
  return {
    kind: "send",
    input: {
      threadId: thread.threadId,
      runtimeMode: shell.runtimeMode,
      interactionMode: shell.interactionMode,
      dispatchMode: "queue",
      message: {
        messageId: newMessageId(),
        role: "user",
        text: answer,
        attachments: [],
        context: { version: 1, records: [openDocketReply(thread, displayed)] },
      },
    },
  };
}

const replyErrors = {
  changed: openDocketCopy.replyChanged,
  unverified: openDocketCopy.replyUnverified,
  "pending-input": msg("Answer the agent’s pending question before replying to this ask."),
  denied: msg("This connection cannot change threads or projects."),
};
const sendingFailed = msg("Your reply wasn’t sent. Try again.");

export function useSidebarAskReply(thread: ScopedThreadRef, ask: LastCodeOpenDocketListedAsk) {
  const m = useMessages();
  const read = useAtomCommand(openDocketAtoms.readOpen, { reportFailure: false });
  const refresh = useAtomCommand(openDocketAtoms.refreshOpen, { reportFailure: false });
  const send = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  const key = JSON.stringify([scopedThreadKey(thread), ask.id]);
  const target = { environmentId: thread.environmentId, input: { threadId: thread.threadId } };
  const sending = useSendingSidebarReplies((replies) => replies.has(key));
  const [submittedVersion, setSubmittedVersion] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  async function readCurrent() {
    if (!readEnvironmentScope(thread.environmentId, AuthOrchestrationReadScope)) return null;
    const result = await read(target);
    return result._tag === "Success" ? result.value : null;
  }
  const sendVerifiedReply = async (answer: QuickReplyAnswer) => {
    const current = await readCurrent();
    const check = verifySidebarAskReply(
      thread,
      ask,
      answer,
      current,
      readThreadShell(thread),
      readEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope),
    );
    if (check.kind !== "send") {
      setError(m(replyErrors[check.kind]));
      return;
    }
    const result = await send({ environmentId: thread.environmentId, input: check.input });
    if (result._tag === "Success") {
      setSubmittedVersion(ask.version);
      // Refresh the live listing itself. A separate read can see a queued reply that
      // was cancelled before the live stream observed it, leaving that stream unchanged.
      const updated = await refresh(target);
      if (updated._tag !== "Success" || updated.value === null)
        setError(m(openDocketCopy.replyUnverified));
    } else if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(failure instanceof Error ? failure.message : m(sendingFailed));
    }
  };
  const reply = async (answer: QuickReplyAnswer) => {
    if (useSendingSidebarReplies.getState().has(key)) return;
    useSendingSidebarReplies.setState(new Set(useSendingSidebarReplies.getState()).add(key), true);
    setError(null);
    await sendVerifiedReply(answer)
      .catch((error: unknown) => {
        setError(error instanceof Error ? error.message : m(sendingFailed));
      })
      .finally(() => {
        setSubmittedVersion(null);
        const next = new Set(useSendingSidebarReplies.getState());
        next.delete(key);
        useSendingSidebarReplies.setState(next, true);
      });
  };
  return { sending, pending: submittedVersion === ask.version, error, reply };
}
