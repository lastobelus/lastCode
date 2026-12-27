import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { StartThreadTurnInput } from "@t3tools/client-runtime/operations";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type {
  LastCodeOpenDocketListedAsk,
  LastCodeOpenDocketListing,
} from "@t3tools/contracts/lastcodeOpenDocket";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import { msg, useMessages } from "gt-react";
import { useState } from "react";
import { create } from "zustand";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import type { MessageResolver } from "~/i18n/messages";
import { newMessageId } from "~/lib/utils";
import { readThreadShell } from "~/state/entities";
import { readEnvironmentProviders } from "~/state/environments";
import { readEnvironmentScope } from "~/state/session";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { openDocketCopy } from "../OpenDocketCopy";
import { openDocketAtoms } from "../openDocketAtoms";
import { quickReplyModelOverride, type QuickReplyAnswer } from "../OpenDocketQuickReply";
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
    "runtimeMode" | "interactionMode" | "hasPendingUserInput" | "modelSelection"
  > | null,
  canOperate: boolean,
  driver?: ProviderDriverKind,
): ReplyCheck {
  if (!canOperate) return { kind: "denied" };
  if (!listing?.supportsAskReplies || shell === null) return { kind: "unverified" };
  if (shell.hasPendingUserInput) return { kind: "pending-input" };
  const current = listing.asks.find((ask) => ask.id === displayed.id);
  if (current?.version !== displayed.version || current.requestLink || current.replyPending) {
    return { kind: "changed" };
  }
  const record = openDocketReply(thread, displayed);
  const modelOverride = quickReplyModelOverride(shell.modelSelection, driver);
  return {
    kind: "send",
    input: {
      threadId: thread.threadId,
      runtimeMode: shell.runtimeMode,
      interactionMode: shell.interactionMode,
      dispatchMode: "queue",
      ...(modelOverride && { modelSelection: modelOverride }),
      message: {
        messageId: newMessageId(),
        role: "user",
        text: `${formatComposerContextReference(record)} ${answer}`,
        attachments: [],
        context: { version: 1, records: [record] },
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

export async function performSidebarReply({
  threadTitle,
  m,
  verify,
  send,
  refresh,
}: {
  readonly threadTitle: string;
  readonly m: MessageResolver;
  readonly verify: () => Promise<ReplyCheck>;
  readonly send: (input: StartThreadTurnInput) => Promise<AtomCommandResult<unknown, unknown>>;
  readonly refresh: () => Promise<boolean>;
}) {
  const notify = (type: "error" | "warning", title: string, failure?: unknown) => {
    toastManager.add(
      stackedThreadToast({
        type,
        title,
        description: failure instanceof Error ? `${threadTitle} · ${failure.message}` : threadTitle,
      }),
    );
  };
  let submitted = false;
  try {
    const check = await verify();
    if (check.kind !== "send") {
      notify("warning", m(replyErrors[check.kind]));
      return;
    }
    const result = await send(check.input);
    if (result._tag === "Success") {
      submitted = true;
      if (!(await refresh())) notify("warning", m(openDocketCopy.replyUnverified));
    } else if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      notify("error", m(sendingFailed), squashAtomCommandFailure(result));
    }
  } catch (error) {
    if (submitted) notify("warning", m(openDocketCopy.replyUnverified));
    else notify("error", m(sendingFailed), error);
  }
}

export function useSidebarAskReply(thread: ScopedThreadRef, ask: LastCodeOpenDocketListedAsk) {
  const m = useMessages();
  const read = useAtomCommand(openDocketAtoms.readOpen, { reportFailure: false });
  const refresh = useAtomCommand(openDocketAtoms.refreshOpen, { reportFailure: false });
  const send = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  const key = JSON.stringify([scopedThreadKey(thread), ask.id]);
  const target = { environmentId: thread.environmentId, input: { threadId: thread.threadId } };
  const sending = useSendingSidebarReplies((replies) => replies.has(key));
  const [submittedVersion, setSubmittedVersion] = useState<number | null>(null);
  async function readCurrent() {
    if (!readEnvironmentScope(thread.environmentId, AuthOrchestrationReadScope)) return null;
    const result = await read(target);
    return result._tag === "Success" ? result.value : null;
  }
  const verify = async (answer: QuickReplyAnswer) => {
    const current = await readCurrent();
    const shell = readThreadShell(thread);
    const instanceId = shell?.modelSelection.instanceId;
    const driver =
      readEnvironmentProviders(thread.environmentId)?.find(
        (provider) => provider.instanceId === instanceId,
      )?.driver ??
      (instanceId === "claudeAgent" ? ProviderDriverKind.make("claudeAgent") : undefined);
    return verifySidebarAskReply(
      thread,
      ask,
      answer,
      current,
      shell,
      readEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope),
      driver,
    );
  };
  const reply = async (answer: QuickReplyAnswer) => {
    if (useSendingSidebarReplies.getState().has(key)) return;
    useSendingSidebarReplies.setState(new Set(useSendingSidebarReplies.getState()).add(key), true);
    await performSidebarReply({
      threadTitle: readThreadShell(thread)?.title ?? ask.title,
      m,
      verify: () => verify(answer),
      send: (input) => send({ environmentId: thread.environmentId, input }),
      refresh: async () => {
        setSubmittedVersion(ask.version);
        // A separate read can see a reply that was cancelled before the live stream observed it.
        const updated = await refresh(target);
        return updated._tag === "Success" && updated.value !== null;
      },
    }).finally(() => {
      setSubmittedVersion(null);
      const next = new Set(useSendingSidebarReplies.getState());
      next.delete(key);
      useSendingSidebarReplies.setState(next, true);
    });
  };
  return { sending, pending: submittedVersion === ask.version, reply };
}
