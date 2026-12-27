import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { threadContextRecord } from "@t3tools/shared/composerContextReferences";
import { expect, it, vi } from "vite-plus/test";

import { useComposerDraftStore, composerTargetKey } from "../../composerDraftStore";
import type { ChatComposerHandle } from "./ChatComposer.types";
import { deferDictatedComposerSend } from "./deferDictatedComposerSend";

const target = {
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("dictation-thread"),
};
function setup() {
  const captured: ReturnType<ChatComposerHandle["getSendContext"]> = {
    answeringPendingUserInput: false,
    prompt: "before dictation",
    images: [],
    files: [],
    terminalContexts: [],
    previewAnnotations: [],
    reviewComments: [],
    threadContexts: [],
    environmentContexts: [],
    selectedPromptEffort: null,
    selectedModelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "captured-model",
    },
    multipleModelSelections: null,
    providerAvailable: true,
    selectedProvider: ProviderDriverKind.make("codex"),
    selectedModel: "captured-model",
    selectedProviderModels: [],
    shownPendingApprovalIds: [],
  };
  const owner = composerTargetKey(target);
  const send = vi.fn();
  const queue = vi.fn<(callback: (text: string) => void) => void>();
  const composerMountedRef = { current: true };
  const input = {
    attachmentTargetKey: owner,
    composerDraftTarget: target,
    running: true,
    followUpBehavior: "queue",
    canSteer: true,
    isQuestionDraft: false,
    captureDetachedSend: vi.fn(() => send),
    composerRef: { current: { getSendContext: () => captured } },
    composerMountedRef,
    attachmentTargetKeyRef: { current: owner },
    submissionTarget: "provider-turn",
    submitAfterDictation: queue,
  } satisfies Parameters<typeof deferDictatedComposerSend>[0];
  return {
    input,
    send,
    retry: vi.fn(),
    transcribe: (text: string) => queue.mock.calls[0]![0](text),
  };
}

it("retries the current owner after transcription without sending the captured draft", () => {
  const { input, retry, send, transcribe } = setup();
  deferDictatedComposerSend(input, "steer", "alternate", retry);
  transcribe("spoken");
  expect(retry).toHaveBeenCalledOnce();
  expect(send).not.toHaveBeenCalled();
});

it("sends the original thread's latest attachments with the captured model after switching threads", () => {
  const { input, retry, send, transcribe } = setup();
  const store = useComposerDraftStore.getState();
  const record = threadContextRecord(target, "Added during dictation");
  try {
    deferDictatedComposerSend(input, undefined, undefined, retry);
    input.attachmentTargetKeyRef.current = "other-thread";
    store.setThreadContexts(target, [record]);
    transcribe("spoken");
    expect(send).toHaveBeenCalledWith(
      undefined,
      "queue",
      undefined,
      undefined,
      expect.objectContaining({
        prompt: "spoken",
        sendContext: expect.objectContaining({
          prompt: "spoken",
          threadContexts: [record],
          selectedModel: "captured-model",
        }),
      }),
    );
    expect(retry).not.toHaveBeenCalled();
  } finally {
    store.clearComposerContent(target);
  }
});

it("drops a detached question answer instead of starting a provider turn", () => {
  const { input, retry, send, transcribe } = setup();
  deferDictatedComposerSend(
    { ...input, isQuestionDraft: true, submissionTarget: "pending-user-input" },
    undefined,
    undefined,
    retry,
  );
  input.composerMountedRef.current = false;
  transcribe("answer");
  expect(input.captureDetachedSend).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
  expect(retry).not.toHaveBeenCalled();
});
