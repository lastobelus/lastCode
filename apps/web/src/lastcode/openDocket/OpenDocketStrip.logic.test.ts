import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { orderOpenAsks } from "@t3tools/client-runtime/state/lastcode-open-docket";
import {
  ChatAttachmentId,
  EnvironmentId,
  LastCodeOpenDocketAskId,
  MessageId,
  ProviderDriverKind,
  ProviderInstanceId,
  RuntimeRequestId,
  ThreadId,
  type LastCodeOpenDocketSummary,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import type { SendContext } from "~/components/chat/composerSendTypes";
import { filterLinkedChildApprovals } from "./linkedChildApprovals";
import {
  quickReplySendContext,
  registerOpenDocketQuickReply,
  submitOpenDocketQuickReply,
} from "./OpenDocketQuickReply";
import {
  askSendTarget,
  draftOpenAsk,
  followOpenAsk,
  openDocketReply,
  pendingAskReplyKeys,
  undoRowVisible,
  type AskQuestionDetail,
} from "./OpenDocketStrip.logic";

const createdAt = "2026-01-01T12:00:00.000Z";
const sample = (
  id: string,
  state: LastCodeOpenDocketSummary["state"],
): LastCodeOpenDocketSummary => ({
  id: LastCodeOpenDocketAskId.make(id),
  state,
  version: 1,
  blocking: false,
  title: id,
  source: state === "draft" ? "detector" : "agent",
  createdAt,
  updatedAt: createdAt,
});

const thread = scopeThreadRef(EnvironmentId.make("home"), ThreadId.make("parent"));
const ask = sample("launch", "ready");
const reply = openDocketReply(thread, ask);

it("sends only the quick answer with the composer's effective model and leaves draft content out", () => {
  const model = {
    instanceId: ProviderInstanceId.make("available-provider"),
    model: "chosen-model",
  };
  const file = {
    type: "file",
    id: ChatAttachmentId.make("draft-file"),
    name: "notes.txt",
    mimeType: "text/plain",
    sizeBytes: 5,
    file: null,
  } as const;
  const context: SendContext = {
    answeringPendingUserInput: false,
    prompt: "Keep the text and notes",
    images: [],
    files: [file],
    terminalContexts: [],
    previewAnnotations: [],
    reviewComments: [],
    threadContexts: [],
    environmentContexts: [],
    selectedPromptEffort: null,
    selectedModelSelection: model,
    multipleModelSelections: null,
    providerAvailable: true,
    selectedProvider: ProviderDriverKind.make("acpRegistry"),
    selectedModel: model.model,
    selectedProviderModels: [],
    shownPendingApprovalIds: [RuntimeRequestId.make("approval")],
  };

  expect(quickReplySendContext(context, "Yes")).toMatchObject({
    prompt: "Yes",
    files: [],
    shownPendingApprovalIds: [],
    selectedModelSelection: model,
  });
  expect(context).toMatchObject({ prompt: "Keep the text and notes", files: [file] });
});

it("routes the displayed ask version only to its mounted composer", async () => {
  const target = scopeThreadRef(thread.environmentId, ThreadId.make("quick-reply"));
  const selection = openDocketReply(target, ask);
  const displayedReply = openDocketReply(target, { ...ask, version: 2 });
  const send = vi.fn(async () => {});
  const duplicate = vi.fn(async () => {});
  const request = { answer: "No", selection, displayedReply } as const;
  const unregister = registerOpenDocketQuickReply(scopedThreadKey(target), send);
  const unregisterDuplicate = registerOpenDocketQuickReply(scopedThreadKey(target), duplicate);

  expect(submitOpenDocketQuickReply(thread, request)).toBeUndefined();
  expect(submitOpenDocketQuickReply(target, request)).toBeUndefined();
  unregisterDuplicate();
  await submitOpenDocketQuickReply(target, request);
  unregister();
  expect(submitOpenDocketQuickReply(target, request)).toBeUndefined();
  expect(duplicate).not.toHaveBeenCalled();
  expect(send).toHaveBeenCalledExactlyOnceWith({
    answer: "No",
    selection: expect.objectContaining({ ask: expect.objectContaining({ askVersion: 1 }) }),
    displayedReply: expect.objectContaining({ ask: expect.objectContaining({ askVersion: 2 }) }),
  });
});

it("follows the live ask only while the draft is empty", () => {
  const changed = { ...ask, version: 2, title: "New launch date" };
  expect(followOpenAsk(thread, reply, changed, false)).toEqual(openDocketReply(thread, changed));
  expect(followOpenAsk(thread, reply, undefined, false)).toBeNull();
  expect(followOpenAsk(thread, reply, changed, true)).toBe(reply);
  expect(followOpenAsk(thread, reply, undefined, true)).toBe(reply);
});

it.each([
  { name: "normal send", mode: "reply", expected: { kind: "send", replyTo: reply } },
  { name: "queued edit", mode: "queued-edit", expected: { kind: "send", replyTo: reply } },
  { name: "provider answer", mode: "provider-answer", expected: { kind: "provider-answer" } },
  { name: "unloaded details", mode: "side-chat", expected: { kind: "loading", ask: reply } },
  {
    name: "older server",
    mode: "side-chat",
    detail: { kind: "older-server" },
    expected: { kind: "older-server" },
  },
  {
    name: "failed detail load",
    mode: "side-chat",
    detail: { kind: "unavailable" },
    expected: { kind: "unavailable" },
  },
  {
    name: "loaded details",
    mode: "side-chat",
    detail: { kind: "ready", version: 3, title: "Updated launch date", detail: "Which day works?" },
    expected: {
      kind: "send",
      replyTo: {
        label: "Updated launch date",
        ask: { ...reply.ask, askVersion: 3, question: { detail: "Which day works?" } },
      },
    },
  },
  {
    name: "newer detail shown for a closed ask",
    mode: "side-chat",
    detail: {
      kind: "ready",
      version: 1,
      title: "launch",
      detail: "Friday is available.",
      detailVersion: 3,
    },
    expected: {
      kind: "send",
      replyTo: {
        ask: { ...reply.ask, question: { detail: "Friday is available.", detailVersion: 3 } },
      },
    },
  },
] satisfies ReadonlyArray<{
  name: string;
  mode: Parameters<typeof askSendTarget>[2];
  detail?: AskQuestionDetail;
  expected: object;
}>)("chooses the ask reference for $name", ({ mode, detail, expected }) => {
  const target = askSendTarget(thread, reply, mode, detail);
  expect(target).toMatchObject(expected);
  if (mode === "side-chat" && target.kind === "send" && target.replyTo) {
    expect(target.replyTo.contextId).not.toBe(reply.contextId);
    expect(draftOpenAsk(thread, target.replyTo)).toBeNull();
    const message = {
      id: MessageId.make("sent-ask-message"),
      role: "user" as const,
      text: "Friday?",
      runId: null,
      createdAt,
      updatedAt: createdAt,
      streaming: false,
    };
    expect(
      pendingAskReplyKeys(thread, [
        {
          ...message,
          context: { version: 1, records: [target.replyTo] },
        },
      ]),
    ).toEqual(new Set());
    expect(
      pendingAskReplyKeys(thread, [
        {
          ...message,
          context: { version: 1, records: [reply] },
        },
      ]),
    ).toEqual(new Set([`${reply.ask.askId}:${reply.ask.askVersion}`]));
  }
});

it("orders ready, waiting, and detector drafts with stable ties", () => {
  const asks = [
    sample("f", "draft"),
    sample("c", "ready"),
    sample("a", "waiting"),
    sample("b", "ready"),
  ];
  expect(orderOpenAsks(asks).map(({ id }) => id)).toEqual(["b", "c", "a", "f"]);
});

it("keeps Undo for its own change and cannot revive it after reopening and closing again", () => {
  const beforeDone = 5;
  expect(undoRowVisible(5, beforeDone)).toBe(true);
  expect(undoRowVisible(6, beforeDone)).toBe(true);
  expect(undoRowVisible(7, beforeDone)).toBe(false);
  expect(undoRowVisible(8, beforeDone)).toBe(false);
});

it("hides only approvals represented by the strip in the exact target environment and thread", () => {
  const source = scopeThreadRef(EnvironmentId.make("home"), ThreadId.make("parent"));
  const child = scopeThreadRef(source.environmentId, ThreadId.make("child"));
  const peer = scopeThreadRef(EnvironmentId.make("peer"), child.threadId);
  const requestId = RuntimeRequestId.make("read");
  const entries = [child, peer].map((thread) => ({
    title: "Child",
    thread,
    approval: {
      requestId,
      requestKind: "file-read" as const,
      responseCapability: "live" as const,
      createdAt,
    },
  }));
  expect(filterLinkedChildApprovals(entries, null, source)).toEqual(entries);
  expect(
    filterLinkedChildApprovals(
      entries,
      {
        asks: [
          {
            ...sample("a", "ready"),
            notificationFailed: false,
            requestLink: {
              environmentId: null,
              threadId: child.threadId,
              environmentLabel: null,
              threadTitle: null,
              requests: [{ id: requestId, status: "pending", decision: null }],
            },
          },
        ],
        revision: 1,
        historyRevision: "1:0",
        closedCount: 0,
        hasUndeliveredNotice: false,
      },
      source,
    ),
  ).toEqual([entries[1]]);
});
