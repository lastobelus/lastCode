import { act, render as renderUi, fakeTimers } from "../../../test/render";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { CommandId, EnvironmentId, ThreadId, MessageId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ThreadAnnotation } from "@t3tools/contracts/threadMetadata";
import { DEFAULT_CLIENT_SETTINGS, type ClientSettings } from "@t3tools/contracts/settings";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useLayoutEffect } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({
  scopes: new Map<string, boolean>(),
  save: vi.fn<(value: unknown) => Promise<AtomCommandResult<void, Error>>>(),
  resolve: vi.fn<(value: unknown) => Promise<AtomCommandResult<void, Error>>>(),
  reopen: vi.fn<(value: unknown) => Promise<AtomCommandResult<void, Error>>>(),
  toast: vi.fn(),
  expandThreadAnnotations: true,
  hideUntilEnvironments: new Map<string, string>(),
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useServerConfigs: () =>
    new Map(
      [...state.hideUntilEnvironments].map(([id, serverVersion]) => [
        id,
        { environment: { serverVersion, capabilities: { threadAnnotationHideUntil: true } } },
      ]),
    ) as never,
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: (id, scope) =>
    scope === AuthOrchestrationOperateScope && state.scopes.get(id) === true,
  useEnvironmentScope: (id, scope) =>
    id !== null && scope === AuthOrchestrationOperateScope && state.scopes.get(id) === true,
}));
vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: ((command: unknown) => command) as never,
}));
vi.mock(import("../../state/threads"), async (original) => ({
  ...(await original()),
  threadEnvironment: {
    ...(await original()).threadEnvironment,
    upsertAnnotation: state.save,
    resolveAnnotation: state.resolve,
    reopenAnnotation: state.reopen,
  } as never,
}));
vi.mock(import("../ui/toast"), async (original) => ({
  ...(await original()),
  toastManager: { add: state.toast } as never,
}));

vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  useClientSettings: <T = ClientSettings,>(selector?: (settings: ClientSettings) => T): T => {
    const settings = {
      ...DEFAULT_CLIENT_SETTINGS,
      expandThreadAnnotations: state.expandThreadAnnotations,
    };
    return selector ? selector(settings) : (settings as T);
  },
}));

import { useChatThreadAnnotation } from "./useChatThreadAnnotation";
import { runThreadAnnotationBodySave } from "./ThreadAnnotation";
import { ComposerBannerStack } from "../chat/ComposerBannerStack";
import { useComposerDraftStore } from "../../composerDraftStore";
import { useUiStateStore } from "../../uiStateStore";
import { threadContextRecord } from "@t3tools/shared/composerContextReferences";

const a: ScopedThreadRef = {
  environmentId: EnvironmentId.make("annotation-environment-a"),
  threadId: ThreadId.make("annotation-thread-a"),
};
const b: ScopedThreadRef = {
  environmentId: EnvironmentId.make("annotation-environment-b"),
  threadId: ThreadId.make("annotation-thread-b"),
};
const note: ThreadAnnotation = {
  id: "chat-note",
  anchorMessageId: MessageId.make("anchor"),
  body: "# Follow up\n\n- [ ] Confirm the fix",
  createdAt: "2026-09-03T00:00:00.000Z",
  updatedAt: "2026-09-03T00:00:00.000Z",
  resolvedAt: null,
};
const success = () => AsyncResult.success(undefined);
function deferred() {
  let resolve!: (value: AtomCommandResult<void, Error>) => void;
  const promise = new Promise<AtomCommandResult<void, Error>>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
type Input = Parameters<typeof useChatThreadAnnotation>[0];
const defaults: Input = {
  routeThreadRef: a,
  threadRef: a,
  annotation: note,
  supported: true,
  hasUserMessage: () => true,
  cwd: null,
};
async function setup() {
  await using stack = new AsyncDisposableStack();
  const previousDrafts = useComposerDraftStore.getState();
  const previousExpanded = useUiStateStore.getState().threadAnnotationExpansionById;
  stack.defer(() => {
    useComposerDraftStore.setState({
      draftsByThreadKey: previousDrafts.draftsByThreadKey,
      draftThreadsByThreadKey: previousDrafts.draftThreadsByThreadKey,
    });
    useUiStateStore.setState({ threadAnnotationExpansionById: previousExpanded });
  });
  state.scopes.set(a.environmentId, true);
  state.scopes.set(b.environmentId, true);
  for (const command of [state.save, state.resolve, state.reopen])
    command.mockReset().mockResolvedValue(success());
  state.toast.mockReset();
  state.expandThreadAnnotations = true;
  state.hideUntilEnvironments.clear();
  useComposerDraftStore.setState({ draftsByThreadKey: {}, draftThreadsByThreadKey: {} });
  useUiStateStore.setState({ threadAnnotationExpansionById: {} });
  const screen = stack.use(await renderUi(null));
  const { container, rerender } = screen;
  let controls: ReturnType<typeof useChatThreadAnnotation>;
  function Probe({ input }: { input: Input }) {
    const value = useChatThreadAnnotation(input);
    useLayoutEffect(() => {
      controls = value;
    });
    return (
      <>
        <button onClick={value.openEditor}>Open annotation</button>
        <ComposerBannerStack items={value.banner ? [value.banner] : []} />
        {value.editor}
      </>
    );
  }
  async function render(overrides: Partial<Input> = {}) {
    await rerender(<Probe input={{ ...defaults, ...overrides }} />);
  }
  function button(label: string) {
    const result = [...document.querySelectorAll("button")].find(
      (node) => node.textContent === label || node.getAttribute("aria-label") === label,
    );
    if (!result) throw new Error(`Missing button: ${label}`);
    return result;
  }
  async function click(label: string) {
    await act(async () => button(label).click());
  }
  function editor() {
    return document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Thread annotation"]');
  }
  async function enter(value: string) {
    const textarea = editor();
    if (!textarea) throw new Error("Missing editor");
    await userEvent.fill(textarea, value);
  }
  async function submit(
    prompt: string,
    overrides: Partial<Parameters<typeof controls.interceptSubmission>[0]> = {},
  ) {
    let handled = false;
    await act(async () => {
      handled = await controls.interceptSubmission({
        target: a,
        prompt,
        directAnnotation: false,
        onDraftConsumed: vi.fn(),
        ...overrides,
      });
    });
    return handled;
  }
  const owner = stack.move();
  return {
    container,
    render,
    button,
    click,
    editor,
    enter,
    submit,
    get controls() {
      return controls;
    },
    [Symbol.asyncDispose]: () => owner.disposeAsync(),
  };
}

describe("chat annotation ownership", () => {
  it("shows a hidden banner and reveals without submitting its body", async () => {
    await using fixture = await setup();
    const serverVersion = "0.1.11-nightly.20261120.4979.1";
    state.hideUntilEnvironments.set(a.environmentId, serverVersion);
    state.expandThreadAnnotations = false;
    const trigger = {
      id: CommandId.make("armed-trigger"),
      kind: "checkpoints",
      count: 1,
      baselineVersion: serverVersion,
      seenBuilds: [],
      hiddenAt: note.updatedAt,
    } as const;
    const hidden = {
      ...note,
      body: "Generated fallback",
      bodyGenerated: true as const,
      hideUntil: trigger,
    };
    await fixture.render({ annotation: hidden });
    expect(fixture.controls.banner?.title).toBe("HIDDEN:");
    expect(fixture.container.textContent).toContain("until the next checkpoint is installed");
    expect(fixture.container.textContent).not.toMatch(/auto-validation on/i);
    expect(fixture.container.textContent).not.toContain("Generated fallback");

    const validationTrigger = { ...trigger, validateOnReveal: true } as const;
    await fixture.render({ annotation: { ...hidden, hideUntil: validationTrigger } });
    expect(fixture.container.textContent).toMatch(/auto-validation on/i);
    await fixture.click("Expand annotation");
    expect(fixture.container.textContent).toContain(
      "Hidden until the next checkpoint is installed, with auto-validation on",
    );

    await fixture.click("Show now");
    expect(state.save).toHaveBeenCalledExactlyOnceWith({
      environmentId: a.environmentId,
      input: {
        threadId: a.threadId,
        annotationId: note.id,
        hideUntil: null,
        expectedHideTriggerId: trigger.id,
      },
    });

    const { hideUntil: _hidden, ...visible } = hidden;
    await fixture.render({
      annotation: {
        ...visible,
        reveal: { by: "manual", at: note.updatedAt, trigger: validationTrigger },
      },
    });
    expect(fixture.container.textContent).toContain("Shown manually");
    expect(fixture.container.textContent).not.toContain("Generated fallback");
  });

  it.each([true, false])(
    "uses expansion setting %s until manually toggled or edited",
    async (enabled) => {
      await using fixture = await setup();
      const { render, button, click } = fixture;
      state.expandThreadAnnotations = enabled;
      await render();
      expect(button(enabled ? "Collapse annotation" : "Expand annotation")).toBeDefined();
      if (!enabled) await click("Expand annotation");
      await click("Collapse annotation");
      await render({ routeThreadRef: b, threadRef: b });
      await render();
      expect(button("Expand annotation")).toBeDefined();
      state.expandThreadAnnotations = !enabled;
      await render();
      expect(button("Expand annotation")).toBeDefined();
      state.expandThreadAnnotations = enabled;
      await render({
        annotation: { ...note, body: "Edited note", updatedAt: "2026-09-04T00:00:00.000Z" },
      });
      expect(button(enabled ? "Collapse annotation" : "Expand annotation")).toBeDefined();
      if (enabled) await click("Collapse annotation");
      await click("Expand annotation");
      await render({ routeThreadRef: b, threadRef: b });
      await render({
        annotation: { ...note, body: "Edited note", updatedAt: "2026-09-04T00:00:00.000Z" },
      });
      expect(button("Collapse annotation")).toBeDefined();
    },
  );
  it("edits and saves Markdown through the destination command", async () => {
    await using fixture = await setup();
    const { render, click, editor, enter } = fixture;

    await render();
    await click("Edit");
    expect(editor()?.value).toBe(note.body);
    await enter("  New note  ");
    await click("Save");
    expect(state.save).toHaveBeenCalledExactlyOnceWith({
      environmentId: a.environmentId,
      input: { threadId: a.threadId, body: "New note", annotationId: note.id },
    });
    await expect.poll(editor).toBeNull();
  });
  it("resolves from the banner and reopens from the timeline", async () => {
    await using fixture = await setup();
    const { render, click } = fixture;

    await render();
    await click("Resolve");
    expect(state.resolve).toHaveBeenCalledOnce();
    await render({ annotation: { ...note, resolvedAt: note.updatedAt } });
    expect(fixture.controls.banner).toBeNull();
    await act(async () => fixture.controls.timeline.onAnnotationReopen?.());
    expect(state.reopen).toHaveBeenCalledExactlyOnceWith({
      environmentId: a.environmentId,
      input: { threadId: a.threadId, annotationId: note.id },
    });
  });
  it("separates new annotations from explicit edits of the resolved note", async () => {
    await using fixture = await setup();
    const { render, click, editor, enter, submit } = fixture;
    await render({ annotation: { ...note, resolvedAt: note.updatedAt } });
    await click("Open annotation");
    expect(editor()?.value).toBe("");
    await enter("Next follow-up");
    await click("Add annotation");
    expect(state.save).toHaveBeenLastCalledWith({
      environmentId: a.environmentId,
      input: { threadId: a.threadId, body: "Next follow-up", createNew: true },
    });

    await act(() => fixture.controls.timeline.onAnnotationEdit?.());
    expect(editor()?.value).toBe(note.body);
    await enter("Corrected resolved note");
    await click("Save");
    expect(state.save).toHaveBeenLastCalledWith({
      environmentId: a.environmentId,
      input: { threadId: a.threadId, body: "Corrected resolved note", annotationId: note.id },
    });

    useComposerDraftStore.getState().setPrompt(a, "/annotate Another follow-up");
    expect(await submit("/annotate Another follow-up")).toBe(true);
    expect(state.save).toHaveBeenLastCalledWith({
      environmentId: a.environmentId,
      input: { threadId: a.threadId, body: "Another follow-up", createNew: true },
    });
  });
  it("targets an older map annotation while another note is unresolved", async () => {
    await using fixture = await setup();
    const older = {
      ...note,
      id: "older-note",
      body: "Original resolved note",
      resolvedAt: note.updatedAt,
    };
    await fixture.render({ annotation: { ...note, otherAnnotations: [older] } });
    await act(() => fixture.controls.timeline.onAnnotationEdit?.(older.id));
    expect(fixture.editor()?.value).toBe(older.body);
    await fixture.enter("Corrected old note");
    await fixture.click("Save");
    expect(state.save).toHaveBeenLastCalledWith({
      environmentId: a.environmentId,
      input: { threadId: a.threadId, body: "Corrected old note", annotationId: older.id },
    });
    await act(() => fixture.controls.timeline.onAnnotationReopen?.(older.id));
    expect(state.reopen).toHaveBeenLastCalledWith({
      environmentId: a.environmentId,
      input: { threadId: a.threadId, annotationId: older.id },
    });
    await act(() => fixture.controls.timeline.onAnnotationResolve?.(older.id));
    expect(state.resolve).toHaveBeenLastCalledWith({
      environmentId: a.environmentId,
      input: { threadId: a.threadId, annotationId: older.id },
    });
  });
  it("dismisses only the current version and resets on navigation", async () => {
    await using fixture = await setup();
    const { render, click } = fixture;

    using _timers = fakeTimers();
    await render();
    await click("Dismiss thread annotation");
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(fixture.controls.banner).toBeNull();
    await render({ annotation: { ...note, updatedAt: "2026-09-04T00:00:00.000Z" } });
    expect(fixture.controls.banner).not.toBeNull();
    await click("Dismiss thread annotation");
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    await render({ routeThreadRef: b, threadRef: b });
    await render();
    expect(fixture.controls.banner).not.toBeNull();
  });
  it("retains expansion in read-only mode without edit or body commands", async () => {
    await using fixture = await setup();
    const { container, render, button, click } = fixture;

    state.scopes.set(a.environmentId, false);
    await render();
    expect(fixture.controls.canAnnotate).toBe(false);
    expect(fixture.controls.timeline.onAnnotationBodyChange).toBeUndefined();
    expect(container.textContent).not.toContain("Resolve");
    await click("Collapse annotation");
    await click("Expand annotation");
    expect(button("Collapse annotation")).toBeDefined();
  });
  it("keeps older-server notes readable without offering unsupported mutations", async () => {
    await using fixture = await setup();
    const { render, button, click, editor, submit } = fixture;

    await render({ supported: false });
    const actionLabels = [...fixture.container.querySelectorAll("button")].map(
      (button) => button.textContent,
    );
    expect(actionLabels).not.toContain("Edit");
    expect(actionLabels).not.toContain("Resolve");
    expect(editor()).toBeNull();
    expect(state.resolve).not.toHaveBeenCalled();
    await click("Collapse annotation");
    await click("Expand annotation");
    expect(button("Collapse annotation")).toBeDefined();
    await submit("/annotate note");
    expect(state.toast).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: "Annotations unavailable" }),
    );
  });
  it.each([
    { threadRef: null, annotation: null, hasUserMessage: () => false, expected: false },
    { annotation: null, hasUserMessage: () => false, expected: false },
    { annotation: null, hasUserMessage: () => true, expected: true },
    { annotation: note, hasUserMessage: () => false, expected: true },
    { supported: false, expected: false },
  ])(
    "applies persisted-thread, first-message and capability eligibility %j",
    async ({ expected, ...input }) => {
      await using fixture = await setup();
      const { render } = fixture;

      await render(input);
      expect(fixture.controls.canAnnotate).toBe(expected);
    },
  );
  it("rechecks the destination grant for retained save/resolve/reopen callbacks", async () => {
    await using fixture = await setup();
    const { render } = fixture;

    await render();
    const retained = fixture.controls.timeline;
    state.scopes.set(a.environmentId, false);
    await act(async () => {
      expect(await retained.onAnnotationBodyChange?.("Denied")).toBe(false);
      retained.onAnnotationResolve?.();
      retained.onAnnotationReopen?.();
    });
    expect(state.save).not.toHaveBeenCalled();
    expect(state.resolve).not.toHaveBeenCalled();
    expect(state.reopen).not.toHaveBeenCalled();
    state.scopes.set(a.environmentId, true);
    await act(async () => {
      await retained.onAnnotationBodyChange?.("Allowed");
    });
    expect(state.save).toHaveBeenCalledOnce();
  });
  it("evaluates the first-message fact only when annotation creation is eligible", async () => {
    await using fixture = await setup();
    const { render } = fixture;

    const hasUserMessage = vi.fn(() => true);
    await render({ hasUserMessage });
    await render({ hasUserMessage, supported: false, annotation: null });
    await render({ hasUserMessage, threadRef: null, annotation: null });
    state.scopes.set(a.environmentId, false);
    await render({ hasUserMessage, annotation: null });
    expect(hasUserMessage).not.toHaveBeenCalled();
    state.scopes.set(a.environmentId, true);
    await render({ hasUserMessage, annotation: null });
    expect(hasUserMessage).toHaveBeenCalledOnce();
  });
  it("keeps resolution pending until its receipt and reports only real failures", async () => {
    await using fixture = await setup();
    const { render, button, click } = fixture;

    const pending = deferred();
    state.resolve.mockReturnValueOnce(pending.promise);
    await render();
    await click("Resolve");
    expect(button("Resolve").disabled).toBe(true);
    await act(async () => {
      pending.resolve(AsyncResult.failure(Cause.fail(new Error("Resolve failed"))));
      await pending.promise;
    });
    expect(button("Resolve").disabled).toBe(false);
    expect(state.toast).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: "Failed to resolve annotation" }),
    );
    state.toast.mockClear();
    state.reopen.mockResolvedValueOnce(AsyncResult.failure(Cause.interrupt(1)));
    await act(async () => fixture.controls.timeline.onAnnotationReopen?.());
    expect(state.toast).not.toHaveBeenCalled();
  });
  it("shares chat's pending body save with a later sidebar save", async () => {
    await using fixture = await setup();
    const { render } = fixture;

    const pending = deferred();
    state.save.mockReturnValueOnce(pending.promise);
    await render();
    let chat!: Promise<boolean>;
    await act(async () => {
      chat = fixture.controls.timeline.onAnnotationBodyChange!("Chat update");
    });
    const sidebar = vi.fn(async () => true);
    expect(await runThreadAnnotationBodySave(a, sidebar)).toBe(false);
    expect(sidebar).not.toHaveBeenCalled();
    await act(async () => {
      pending.resolve(success());
      await chat;
    });
    expect(await runThreadAnnotationBodySave(a, sidebar)).toBe(true);
  });
  it("shows pending controls, preserves failed editor drafts and silences interruption", async () => {
    await using fixture = await setup();
    const { render, button, click, editor, enter } = fixture;

    const pending = deferred();
    state.save.mockReturnValueOnce(pending.promise);
    await render();
    await click("Edit");
    await enter("Keep this draft");
    await click("Save");
    expect(button("Saving…").disabled).toBe(true);
    await act(async () => {
      pending.resolve(AsyncResult.failure(Cause.fail(new Error("Offline"))));
      await pending.promise;
    });
    expect(editor()?.value).toBe("Keep this draft");
    expect(state.toast).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: "Failed to save annotation", description: "Offline" }),
    );
    state.toast.mockClear();
    state.save.mockResolvedValueOnce(AsyncResult.failure(Cause.interrupt(1)));
    await click("Save");
    expect(editor()?.value).toBe("Keep this draft");
    expect(state.toast).not.toHaveBeenCalled();
  });
  it("keeps B's editor open when A's deferred save completes", async () => {
    await using fixture = await setup();
    const { render, click, editor, enter } = fixture;

    const pending = deferred();
    state.save.mockReturnValueOnce(pending.promise);
    await render();
    await click("Edit");
    await click("Save");
    await render({ routeThreadRef: b, threadRef: b, annotation: { ...note, body: "B note" } });
    await click("Edit");
    await enter("B unsaved");
    await act(async () => {
      pending.resolve(success());
      await pending.promise;
    });
    expect(editor()?.value).toBe("B unsaved");
    expect(state.save.mock.calls[0]?.[0]).toEqual({
      environmentId: a.environmentId,
      input: { threadId: a.threadId, body: note.body, annotationId: note.id },
    });
  });
  it("keeps a newer editor session on A after cancel/reopen during a save", async () => {
    await using fixture = await setup();
    const { render, click, editor, enter } = fixture;

    const pending = deferred();
    state.save.mockReturnValueOnce(pending.promise);
    await render();
    await click("Edit");
    await click("Save");
    await click("Cancel");
    await click("Open annotation");
    await enter("New A draft");
    await act(async () => {
      pending.resolve(success());
      await pending.promise;
    });
    expect(editor()?.value).toBe("New A draft");
  });
  it("shares body-save exclusion with sidebar saves and banner checkboxes", async () => {
    await using fixture = await setup();
    const { container, render } = fixture;

    await render();
    let release!: (value: boolean) => void;
    const sidebar = runThreadAnnotationBodySave(
      a,
      () =>
        new Promise<boolean>((done) => {
          release = done;
        }),
    );
    await act(async () => {
      expect(await fixture.controls.timeline.onAnnotationBodyChange?.("Overlapping")).toBe(false);
    });
    expect(state.save).not.toHaveBeenCalled();
    await act(async () => {
      release(true);
      await sidebar;
    });
    const checkbox = container.querySelector<HTMLInputElement>('input[type="checkbox"]');
    expect(checkbox).not.toBeNull();
    await act(async () => checkbox?.click());
    expect(state.save).toHaveBeenCalledExactlyOnceWith({
      environmentId: a.environmentId,
      input: {
        threadId: a.threadId,
        body: "# Follow up\n\n- [x] Confirm the fix",
        annotationId: note.id,
      },
    });
  });
});

describe("annotation slash interception", () => {
  it("opens the editor and consumes the text-only draft", async () => {
    await using fixture = await setup();
    const { render, editor, submit } = fixture;

    useComposerDraftStore.getState().setPrompt(a, "/annotate");
    await render();
    const consumed = vi.fn();
    expect(await submit("/annotate", { onDraftConsumed: consumed })).toBe(true);
    expect(consumed).toHaveBeenCalledOnce();
    expect(editor()).not.toBeNull();
    expect(useComposerDraftStore.getState().getComposerDraft(a)?.prompt ?? "").toBe("");
  });
  it("declines ordinary prompts synchronously without changing their draft", async () => {
    await using fixture = await setup();
    const { render } = fixture;

    const store = useComposerDraftStore.getState();
    store.setPrompt(a, "Ordinary prompt");
    await render();
    const draft = store.getComposerDraft(a);
    expect(
      fixture.controls.interceptSubmission({
        target: a,
        prompt: "Ordinary prompt",
        directAnnotation: false,
        onDraftConsumed: vi.fn(),
      }),
    ).toBe(false);
    expect(store.getComposerDraft(a)).toBe(draft);
  });
  it("keeps a slash draft and explains the first-message requirement", async () => {
    await using fixture = await setup();
    const { render, submit } = fixture;

    const store = useComposerDraftStore.getState();
    store.setPrompt(a, "/annotate Details");
    await render({ annotation: null, hasUserMessage: () => false });
    expect(await submit("/annotate Details")).toBe(true);
    expect(state.save).not.toHaveBeenCalled();
    expect(state.toast).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: "Send a message first" }),
    );
    expect(store.getComposerDraft(a)?.prompt).toBe("/annotate Details");
  });
  it("saves metadata independently of provider availability", async () => {
    await using fixture = await setup();
    const { render, submit } = fixture;

    useComposerDraftStore.getState().setPrompt(a, "/annotate Details");
    await render();
    expect(await submit("/annotate Details")).toBe(true);
    expect(state.save).toHaveBeenCalledOnce();
  });
  it.each(["file", "context", "direct"] as const)(
    "leaves %s-bearing commands on the ordinary-send path",
    async (kind) => {
      await using fixture = await setup();
      const { render, submit } = fixture;

      const store = useComposerDraftStore.getState();
      store.setPrompt(a, "/annotate Details");
      if (kind === "file")
        store.addFiles(a, [
          {
            type: "file",
            id: "file",
            name: "notes.pdf",
            mimeType: "application/pdf",
            sizeBytes: 12,
            file: null,
          },
        ]);
      if (kind === "context") store.setThreadContexts(a, [threadContextRecord(b, "Related")]);
      await render();
      expect(await submit("/annotate Details", { directAnnotation: kind === "direct" })).toBe(
        false,
      );
      expect(state.save).not.toHaveBeenCalled();
      expect(store.getComposerDraft(a)?.prompt).toContain("/annotate Details");
    },
  );
  it.each(["prompt", "file", "context"] as const)(
    "keeps newer A %s and B's draft during a deferred slash save",
    async (kind) => {
      await using fixture = await setup();
      const { render } = fixture;

      const store = useComposerDraftStore.getState();
      store.setPrompt(a, "/annotate Details");
      const pending = deferred();
      state.save.mockReturnValueOnce(pending.promise);
      await render();
      const consumed = vi.fn();
      let save!: boolean | Promise<boolean>;
      await act(async () => {
        save = fixture.controls.interceptSubmission({
          target: a,
          prompt: "/annotate Details",
          directAnnotation: false,
          onDraftConsumed: consumed,
        });
      });
      if (kind === "prompt") store.setPrompt(a, "New A prompt");
      if (kind === "file")
        store.addFiles(a, [
          {
            type: "file",
            id: "file",
            name: "notes.pdf",
            mimeType: "application/pdf",
            sizeBytes: 12,
            file: null,
          },
        ]);
      if (kind === "context") store.setThreadContexts(a, [threadContextRecord(b, "Related")]);
      const newer = store.getComposerDraft(a);
      store.setPrompt(b, "B prompt");
      await render({ routeThreadRef: b, threadRef: b });
      await act(async () => {
        pending.resolve(success());
        await save;
      });
      expect(store.getComposerDraft(a)).toBe(newer);
      expect(store.getComposerDraft(b)?.prompt).toBe("B prompt");
      expect(consumed).not.toHaveBeenCalled();
    },
  );
});
