import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { orderOpenAsks } from "@t3tools/client-runtime/state/lastcode-open-docket";
import { ChatAttachmentId } from "@t3tools/contracts/chatAttachment";
import {
  EnvironmentId,
  MessageId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  LastCodeOpenDocketAskId,
  type LastCodeOpenDocketSummary,
} from "@t3tools/contracts/lastcodeOpenDocket";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { OrchestrationV2ThreadFamily } from "@t3tools/contracts/orchestrationV2";
import {
  formatComposerContextReference,
  projectComposerContextForProvider,
} from "@t3tools/shared/composerContextReferences";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { expect, it, vi } from "vite-plus/test";
import type { SendContext } from "~/components/chat/composerSendTypes";
import { projectLastCodeProjectThreads } from "~/components/sidebar/lastcodeProjectThreads";
import { useComposerDraftStore } from "~/composerDraftStore";
import { makeThreadFixture } from "~/test-fixtures";
import { formatOutgoingPrompt } from "~/components/ChatView.logic";
import { filterLinkedChildApprovals } from "./linkedChildApprovals";
import { quickReplySendContext } from "./OpenDocketQuickReply";
import { registerSidebarAskView, sidebarAskViewConflicts } from "./sidebar/sidebarAskIntent";
import { verifySidebarAskReply } from "./sidebar/sidebarAskReply";
import {
  collectReadyFamilies,
  collectReadyFamilyEnvironments,
  readyAsksAreComplete,
} from "./sidebar/readyAsks";
import {
  askSendTarget,
  draftOpenAsk,
  followOpenAsk,
  openDocketPanelAskId,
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

it("reveals a ready child omitted by the settled shelf as soon as its shell is available", () => {
  const owner = makeThreadFixture({ environmentId: thread.environmentId, id: thread.threadId });
  const child = makeThreadFixture({
    environmentId: owner.environmentId,
    id: ThreadId.make("child"),
    settledAt: createdAt,
    creatorOrigin: {
      kind: "thread_launch",
      environmentId: owner.environmentId,
      threadId: owner.id,
      owned: true,
    },
  });
  const ref = scopeThreadRef(child.environmentId, child.id);
  const match = scopedThreadKey(ref);
  const ownerKey = scopedThreadKey(thread);
  const project = (shells: readonly (typeof owner)[]) =>
    projectLastCodeProjectThreads(
      shells,
      "created_at",
      {
        activeThreadKey: null,
        collapsedByKey: { [ownerKey]: true },
        projectExpanded: false,
        previewCount: 1,
        listExpanded: false,
        ownership: { projectKey: "work", byThreadKey: new Map([[ownerKey, owner]]) },
      },
      new Set([match]),
    ).familyProjection.orderedThreadKeys;

  expect(project([owner])).toEqual([]);
  expect(readyAsksAreComplete(true, [ref], () => null)).toBe(false);
  expect(readyAsksAreComplete(false, [ref], () => child)).toBe(false);
  expect(project([owner, child])).toEqual([match]);
  expect(readyAsksAreComplete(true, [ref], () => child)).toBe(true);
});

it("shows a hidden ready thread only while the ready filter is active", () => {
  const fixture = makeThreadFixture({ environmentId: thread.environmentId, id: thread.threadId });
  const row = { ...fixture, source: { ...fixture.source, tags: ["private"] } };
  const key = scopedThreadKey(thread);
  const projection = (matches: ReadonlySet<string> | null) =>
    projectLastCodeProjectThreads(
      [row],
      "created_at",
      {
        activeThreadKey: null,
        collapsedByKey: {},
        projectExpanded: true,
        previewCount: 6,
        listExpanded: true,
        ownership: {
          projectKey: "project",
          byThreadKey: new Map([[key, row]]),
          hiddenThreadKeys: new Set([key]),
        },
      },
      matches,
    ).familyProjection.orderedThreadKeys;
  expect(projection(null)).toEqual([]);
  expect(projection(new Set([key]))).toEqual([key]);
});

it("reads unloaded ready families serially and skips siblings covered by a completed read", () => {
  const row = (id: string) => makeThreadFixture({ id: ThreadId.make(id) }).source;
  const first = row("first");
  const sibling = row("sibling");
  const independent = row("independent");
  const ids = [first.id, sibling.id, independent.id];
  const read = vi.fn((_id: ThreadId): AsyncResult.AsyncResult<OrchestrationV2ThreadFamily, Error> =>
    AsyncResult.initial(true),
  );
  const started = collectReadyFamilies(ids, new Set(), read);
  expect(read.mock.calls).toEqual([[first.id]]);

  const family = { snapshotSequence: 3, threads: [first, sibling, row("unrequested")] };
  read.mockClear();
  read.mockImplementation((id) =>
    id === first.id ? AsyncResult.success(family) : AsyncResult.fail(new Error("disconnected")),
  );
  const stopped = collectReadyFamilies(ids, started.queried, read);
  expect(read.mock.calls).toEqual([[first.id], [independent.id]]);
  expect(stopped.rows).toEqual([{ snapshotSequence: 3, threads: [first, sibling] }]);
  expect(stopped.failed).toEqual([independent.id]);

  read.mockImplementation((id) =>
    AsyncResult.success(
      id === first.id
        ? family
        : {
            snapshotSequence: 4,
            threads: [independent],
          },
    ),
  );
  const recovered = collectReadyFamilies(ids, stopped.queried, read);
  expect(recovered.failed).toEqual([]);
  expect(recovered.rows.flatMap(({ threads }) => threads.map(({ id }) => id))).toEqual(ids);
});

it("limits unloaded family reads across environments and fills a slot when a read settles", () => {
  const ids = Array.from({ length: 6 }, (_, index) => EnvironmentId.make(`environment-${index}`));
  const environments = new Map(ids.map((id) => [id, { generation: 1, ids: [thread.threadId] }]));
  const settled = new Set<EnvironmentId>();
  const read = vi.fn((id: EnvironmentId) =>
    settled.has(id)
      ? AsyncResult.success({
          snapshotSequence: 3,
          threads: [makeThreadFixture({ id: thread.threadId }).source],
        })
      : AsyncResult.initial<OrchestrationV2ThreadFamily>(true),
  );
  const first = collectReadyFamilyEnvironments(environments, new Map(), read);
  expect(first.pending).toBe(4);
  expect(read.mock.calls.map(([environmentId]) => environmentId)).toEqual(ids.slice(0, 4));
  settled.add(ids[0]!);
  read.mockClear();
  const next = collectReadyFamilyEnvironments(environments, first.results, read);
  expect(next.pending).toBe(4);
  expect(read.mock.calls.map(([environmentId]) => environmentId)).toEqual(ids.slice(0, 5));
});

it("retains the draft while browsing another ask but blocks sending it to the old target", () => {
  const sidebarAsk = { ...sample("sidebar-ask", "ready"), version: 2 };
  const sidebarReply = openDocketReply(thread, sidebarAsk);
  const composer = {};
  const anotherComposer = {};
  const threadKey = scopedThreadKey(thread);
  const closeView = registerSidebarAskView(composer, threadKey, sidebarReply.ask);
  const drafts = useComposerDraftStore.getState();
  drafts.setPrompt(thread, "A reply I’m still writing");
  drafts.setReplyTo(thread, reply);
  try {
    expect(openDocketPanelAskId(false, sidebarAsk.id, reply)).toBe(sidebarAsk.id);
    expect(sidebarAskViewConflicts(composer, thread, reply)).toBe(true);
    expect(sidebarAskViewConflicts(composer, thread, null)).toBe(true);
    expect(sidebarAskViewConflicts(composer, thread, sidebarReply)).toBe(false);
    expect(
      sidebarAskViewConflicts(
        composer,
        thread,
        openDocketReply(thread, { ...sidebarAsk, version: 1 }),
      ),
    ).toBe(true);
    expect(
      sidebarAskViewConflicts(
        composer,
        scopeThreadRef(EnvironmentId.make("other"), thread.threadId),
        reply,
      ),
    ).toBe(false);

    const closeAnotherView = registerSidebarAskView(anotherComposer, threadKey, reply.ask);
    expect(sidebarAskViewConflicts(anotherComposer, thread, reply)).toBe(false);
    closeAnotherView();
    expect(sidebarAskViewConflicts(composer, thread, reply)).toBe(true);

    expect(openDocketPanelAskId(true, sidebarAsk.id, reply)).toBeNull();
    expect(useComposerDraftStore.getState().getComposerDraft(thread)).toMatchObject({
      prompt: "A reply I’m still writing",
      replyTo: reply,
    });
    expect(openDocketPanelAskId(false, sidebarAsk.id, reply)).toBe(sidebarAsk.id);
  } finally {
    closeView();
    drafts.setPrompt(thread, "");
    drafts.setReplyTo(thread, null);
  }
  expect(sidebarAskViewConflicts(composer, thread, reply)).toBe(false);
});

it("queues the displayed ask version without needing or consuming a composer", () => {
  const displayed = { ...ask, version: 3, notificationFailed: false };
  const listing = {
    supportsAskReplies: true,
    asks: [displayed],
    closedCount: 0,
    revision: 3,
    historyRevision: "3:0",
    hasUndeliveredNotice: false,
  };
  const shell = {
    runtimeMode: "approval-required",
    interactionMode: "default",
    hasPendingUserInput: false,
    modelSelection: makeThreadFixture().modelSelection,
  } as const;
  const drafts = useComposerDraftStore.getState();
  drafts.setPrompt(thread, "Work in progress");
  drafts.setReplyTo(thread, reply);
  try {
    const record = openDocketReply(thread, displayed);
    const result = verifySidebarAskReply(thread, displayed, "Yes", listing, shell, true);
    if (result.kind !== "send") throw new Error(`Expected a queued reply, got ${result.kind}`);
    expect(result.input).toMatchObject({
      dispatchMode: "queue",
      threadId: thread.threadId,
      message: {
        attachments: [],
        context: { records: [record] },
      },
    });
    const { message } = result.input;
    const prompt = projectComposerContextForProvider({
      text: message.text,
      records: message.context?.records ?? [],
    });
    expect(prompt).toContain(`[Response: launch; ref=${record.contextId}] Yes`);
    expect(prompt).toContain(
      `<t3_context version="1">\n<context kind="response" id="${record.contextId}">`,
    );
    expect(prompt).toContain('"askId":"launch","askVersion":3');
    expect(result.input.modelSelection).toBeUndefined();
    const claude = {
      ...shell,
      modelSelection: {
        instanceId: ProviderInstanceId.make("custom-claude"),
        model: "claude-sonnet-4-6",
        options: [
          { id: "effort", value: "ultrathink" },
          { id: "thinking", value: true },
        ],
      },
    };
    expect(
      verifySidebarAskReply(
        thread,
        displayed,
        "No",
        listing,
        claude,
        true,
        ProviderDriverKind.make("claudeAgent"),
      ),
    ).toMatchObject({
      kind: "send",
      input: {
        modelSelection: { ...claude.modelSelection, options: [{ id: "thinking", value: true }] },
        message: { text: `${formatComposerContextReference(record)} No` },
      },
    });
    const other = verifySidebarAskReply(
      thread,
      displayed,
      "No",
      listing,
      claude,
      true,
      ProviderDriverKind.make("codex"),
    );
    expect(other.kind === "send" && other.input.modelSelection).toBeUndefined();
    expect(
      verifySidebarAskReply(
        thread,
        displayed,
        "No",
        { ...listing, asks: [{ ...displayed, version: 4 }] },
        shell,
        true,
      ),
    ).toEqual({ kind: "changed" });
    expect(verifySidebarAskReply(thread, displayed, "No", null, shell, true)).toEqual({
      kind: "unverified",
    });
    expect(verifySidebarAskReply(thread, displayed, "No", listing, shell, false)).toEqual({
      kind: "denied",
    });
    expect(
      verifySidebarAskReply(
        thread,
        displayed,
        "No",
        listing,
        { ...shell, hasPendingUserInput: true },
        true,
      ),
    ).toEqual({ kind: "pending-input" });
    expect(useComposerDraftStore.getState().getComposerDraft(thread)).toMatchObject({
      prompt: "Work in progress",
      replyTo: reply,
    });
  } finally {
    drafts.setPrompt(thread, "");
    drafts.setReplyTo(thread, null);
  }
});

it("sends the literal answer without draft content or prompt-only effort", () => {
  const model = {
    instanceId: ProviderInstanceId.make("available-provider"),
    model: "claude-sonnet-4-6",
    options: [
      { id: "effort", value: "ultrathink" },
      { id: "thinking", value: true },
    ],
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
    selectedPromptEffort: "ultrathink",
    selectedModelSelection: model,
    multipleModelSelections: null,
    providerAvailable: true,
    selectedProvider: ProviderDriverKind.make("claudeAgent"),
    selectedModel: model.model,
    selectedProviderModels: [],
    shownPendingApprovalIds: [RuntimeRequestId.make("approval")],
  };

  const answer = quickReplySendContext(context, "Yes");
  expect(answer).toMatchObject({
    prompt: "Yes",
    files: [],
    shownPendingApprovalIds: [],
    selectedPromptEffort: null,
    selectedModelSelection: {
      ...model,
      options: [{ id: "thinking", value: true }],
    },
  });
  expect(
    formatOutgoingPrompt({
      text: answer.prompt,
      model: answer.selectedModel,
      models: answer.selectedProviderModels,
      provider: answer.selectedProvider,
      effort: answer.selectedPromptEffort,
    }),
  ).toBe("Yes");
  expect(context).toMatchObject({ prompt: "Keep the text and notes", files: [file] });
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
