import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { createModelSelection } from "@t3tools/shared/model";
import { msg } from "gt-react";
import type { SendContext } from "~/components/chat/composerSendTypes";
import type { MessageResolver } from "~/i18n/messages";
import type { AskResponse } from "./OpenDocketStrip.logic";

export type QuickReplyAnswer = "Yes" | "No";

export interface OpenDocketQuickReply {
  readonly answer: QuickReplyAnswer;
  readonly displayedReply: AskResponse;
  readonly selection: AskResponse;
}

export function quickReplyModelOverride(
  { instanceId, model, options }: ModelSelection,
  driver: ProviderDriverKind | undefined,
): ModelSelection | undefined {
  // Claude can also inject Ultrathink from the wire options before invoking the model.
  const promptOnlyEffort = (option: NonNullable<typeof options>[number]) =>
    option.id === "effort" && option.value === "ultrathink";
  return driver === "claudeAgent" && options?.some(promptOnlyEffort)
    ? createModelSelection(
        instanceId,
        model,
        options.filter((option) => !promptOnlyEffort(option)),
      )
    : undefined;
}

export function quickReplySendContext(context: SendContext, answer: QuickReplyAnswer): SendContext {
  const { selectedModelSelection, selectedProvider } = context;
  return {
    answeringPendingUserInput: false,
    prompt: answer,
    images: [],
    files: [],
    terminalContexts: [],
    previewAnnotations: [],
    reviewComments: [],
    threadContexts: [],
    environmentContexts: [],
    selectedPromptEffort: null,
    selectedModelSelection:
      quickReplyModelOverride(selectedModelSelection, selectedProvider) ?? selectedModelSelection,
    multipleModelSelections: null,
    providerAvailable: context.providerAvailable,
    selectedProvider,
    selectedModel: context.selectedModel,
    selectedProviderModels: context.selectedProviderModels,
    shownPendingApprovalIds: [],
  };
}

type Submit = (reply: OpenDocketQuickReply) => Promise<void>;
type ReadBlockReason = () => string | null;
const submissions = new Map<string, Set<Submit>>();
const composerGuards = new Map<string, Set<ReadBlockReason>>();

function register<T>(registrations: Map<string, Set<T>>, threadKey: string, value: T) {
  const mounted = registrations.get(threadKey) ?? new Set<T>();
  registrations.set(threadKey, mounted);
  mounted.add(value);
  return () => {
    mounted.delete(value);
    if (mounted.size === 0) registrations.delete(threadKey);
  };
}

export function registerOpenDocketQuickReply(threadKey: string, submit: Submit) {
  return register(submissions, threadKey, submit);
}

export function registerOpenDocketQuickReplyGuard(threadKey: string, readReason: ReadBlockReason) {
  return register(composerGuards, threadKey, readReason);
}

export function submitOpenDocketQuickReply(
  thread: ScopedThreadRef,
  reply: OpenDocketQuickReply,
  m: MessageResolver,
) {
  const key = scopedThreadKey(thread);
  const mounted = submissions.get(key);
  const guards = composerGuards.get(key);
  // During a route or pop-out transition two composers can briefly cover the same thread.
  const submit = mounted?.size === 1 ? mounted.values().next().value : undefined;
  const readReason = guards?.size === 1 ? guards.values().next().value : undefined;
  if (!submit || !readReason) return m(msg("Message not sent"));
  return readReason() ?? submit(reply);
}
