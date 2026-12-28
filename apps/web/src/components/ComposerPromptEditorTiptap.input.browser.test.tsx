import type { ComposerFileAttachment } from "../composerDraftStore";
import { formatInlineContextReference } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import { fileContextReference } from "../lib/composerContextRecords";
import {
  reconcileAttachmentContextReferences,
  type RetainedContextPayloads,
  useRetainedContextPayloads,
} from "./chat/composerContextUndo";
import {
  clearAllComposerDraftHistory,
  forgetComposerDraftEditorState,
  getOrCreateComposerDraftPayloads,
} from "@t3tools/client-runtime/composer-editor/draft-history-cache";

import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ServerProviderSkill } from "@t3tools/contracts/server";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import { collectComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import type { Editor } from "@tiptap/core";
import { closeHistory, undoDepth } from "@tiptap/pm/history";
import { AllSelection, NodeSelection, TextSelection } from "@tiptap/pm/state";
import { createElement, createRef, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { LegendListRef } from "@legendapp/list/react";
import { useTimelineFollow } from "./chat/useTimelineFollow";
import { attachTimelineViewport } from "./chat/timelineViewport";
import { describe, expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { OwnerWindowContext } from "~/lib/ownerWindow";
import { act, fakeTimers, render } from "../../test/render";

import { serializeEditorDoc } from "~/lastcodeComposerSourceDoc";
import { resolveComposerSourcePosition } from "~/lastcodeComposerSourceHooks";
import { isMacPlatform } from "~/lib/utils";
import { registerCommands } from "~/shortcuts/dispatcher";
import { useDictationShortcut } from "~/speech/useDictationShortcut";
import {
  ComposerPromptEditorTiptap as ComposerPromptEditor,
  type ComposerPromptEditorHandle,
  type ComposerPromptEditorProps,
} from "./ComposerPromptEditorTiptap";

vi.mock(import("../state/server"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig, DEFAULT_KEYBINDINGS } =
    await import("@t3tools/shared/keybindings");
  return {
    ...(await original()),
    primaryServerKeybindingsAtom: Atom.make(
      compileResolvedKeybindingsConfig([
        ...DEFAULT_KEYBINDINGS,
        { key: "mod+arrowup", command: "thread.previous" },
        { key: "mod+arrowdown", command: "thread.next" },
      ]),
    ),
  };
});

vi.mock(import("@t3tools/shared/composerContextReferences"), async (original) => {
  const module = await original();
  return {
    ...module,
    collectComposerContextReferences: vi.fn(module.collectComposerContextReferences),
  };
});

const babysit: ServerProviderSkill = {
  name: "babysit",
  path: "/skills/babysit/SKILL.md",
  enabled: true,
};

function Composer({
  value,
  richTextEnabled,
  skills,
  onChange,
  onCommandKeyDown = () => false,
  importContextFragment,
  literalText = false,
  disabled = false,
  editorRef = createRef<ComposerPromptEditorHandle>(),
  placeholder = "",
  placeholderSuffix,
}: {
  value: string;
  richTextEnabled: boolean;
  skills: ReadonlyArray<ServerProviderSkill>;
  onChange?: ComposerPromptEditorProps["onChange"] | undefined;
  onCommandKeyDown?: ComposerPromptEditorProps["onCommandKeyDown"] | undefined;
  importContextFragment?: ComposerPromptEditorProps["importContextFragment"];
  literalText?: boolean;
  disabled?: boolean;
  editorRef?: ComposerPromptEditorProps["editorRef"];
  placeholder?: string;
  placeholderSuffix?: ComposerPromptEditorProps["placeholderSuffix"];
}) {
  const [prompt, setPrompt] = useState({ value, cursor: value.length });
  return (
    <ComposerPromptEditor
      editorRef={editorRef}
      value={prompt.value}
      cursor={prompt.cursor}
      richTextEnabled={richTextEnabled}
      contextRecords={new Map()}
      skills={skills}
      disabled={disabled}
      placeholder={placeholder}
      placeholderSuffix={placeholderSuffix}
      onChange={(...args) => {
        setPrompt({ value: args[0], cursor: args[2] });
        onChange?.(...args);
      }}
      onPaste={() => {}}
      onCommandKeyDown={onCommandKeyDown}
      importContextFragment={importContextFragment}
      literalText={literalText}
    />
  );
}

function composer(
  value: string,
  richTextEnabled = true,
  skills: ReadonlyArray<ServerProviderSkill> = [],
  onChange?: ComposerPromptEditorProps["onChange"],
  onCommandKeyDown?: ComposerPromptEditorProps["onCommandKeyDown"],
) {
  return (
    <Composer
      value={value}
      richTextEnabled={richTextEnabled}
      skills={skills}
      onChange={onChange}
      onCommandKeyDown={onCommandKeyDown}
    />
  );
}

function editorIn(container: HTMLElement) {
  const element = container.querySelector<HTMLElement & { editor: Editor }>(".tiptap");
  if (!element) throw new Error("Composer did not mount");
  return element.editor;
}

async function mountEditor(...props: Parameters<typeof composer>) {
  await using stack = new AsyncDisposableStack();
  const screen = stack.use(await render(composer(...props)));
  const editor = editorIn(screen.container);
  const environment = stack.move();
  return Object.assign(screen, {
    [Symbol.asyncDispose]: () => environment.disposeAsync(),
    editor,
    /** Rerenders the same composer with new props, as a parent would. */
    update: async (...next: Parameters<typeof composer>) => {
      await screen.rerender(composer(...next));
      return editorIn(screen.container);
    },
  });
}

async function replaceDomText(editor: Editor, text: string, isComposing = false) {
  await act(async () => {
    const node = editor.view.dom.querySelector("p")?.firstChild;
    if (!(node instanceof Text)) throw new Error("Composition text is missing");
    node.data = text;
    window.getSelection()?.collapse(node, text.length);
    if (isComposing) {
      editor.view.dom.dispatchEvent(new CompositionEvent("compositionupdate", { data: text }));
    }
    editor.view.dom.dispatchEvent(
      new InputEvent("input", {
        inputType: isComposing ? "insertCompositionText" : "insertText",
        data: text,
        isComposing,
      }),
    );
  });
}

function typeText(editor: Editor, from: number, to: number, text: string) {
  const insert = () => editor.state.tr.insertText(text, from, to);
  if (
    !editor.view.someProp("handleTextInput", (handler) =>
      handler(editor.view, from, to, text, insert),
    )
  ) {
    editor.view.dispatch(insert());
  }
}

function textWithMark(editor: Editor, name: string) {
  const text: string[] = [];
  editor.state.doc.descendants((node) => {
    if (node.isText && node.marks.some((mark) => mark.type.name === name)) {
      text.push(node.textContent);
    }
  });
  return text;
}

function styledText(editor: Editor, name: "bold" | "italic" | "code") {
  const className = {
    bold: "composer-md-strong",
    italic: "composer-md-em",
    code: "composer-md-code",
  }[name];
  return Array.from(editor.view.dom.querySelectorAll(`.${className}`), (element) => {
    if (element.classList.contains("composer-md-syntax")) return "";
    const content = element.cloneNode(true) as HTMLElement;
    for (const syntax of content.querySelectorAll(".composer-md-syntax")) syntax.remove();
    return content.textContent ?? "";
  }).filter(Boolean);
}

function FollowingTimeline({
  value,
  threadKey = "page-scroll-test",
}: {
  value: string;
  threadKey?: string;
}) {
  const nodeRef = useRef<HTMLDivElement | null>(null);
  const legendListRef = useRef<LegendListRef | null>({
    getState: () => ({
      data: [{}],
      scroll: nodeRef.current?.scrollTop ?? 0,
      scrollLength: 300,
      contentLength: 2000,
      positionAtIndex: () => 0,
      sizeAtIndex: () => 2000,
    }),
    cancelScroll: () => {},
    scrollToItem: () => {},
    getScrollableNode: () => nodeRef.current,
  } as unknown as LegendListRef);
  const follow = useTimelineFollow({
    legendListRef,
    composerTimelineInset: 0,
    routeThreadKey: threadKey,
    activeThreadKey: threadKey,
    isServerThread: false,
    detailLoaded: false,
    conversationRows: [],
    workRows: [],
    threadStatus: "live",
    activeActivityRun: null,
    activeRunningTurnId: null,
    timelineEntries: [],
    timelineAnchorMessageId: null,
    setTimelineAnchor: () => {},
  });
  // The real list reattaches its viewport when following changes.
  const attach = (node: HTMLDivElement | null) => {
    if (!node) return;
    if (nodeRef.current !== node) node.scrollTop = 1700;
    nodeRef.current = node;
    const viewport = attachTimelineViewport(node);
    const detach = follow.attachTimelineViewport(viewport);
    return () => {
      detach();
      viewport.dispose();
    };
  };
  return (
    <>
      <div data-testid="timeline" style={{ height: 300, overflow: "auto" }} ref={attach}>
        <div style={{ height: 2000 }} />
      </div>
      <ComposerPromptEditor
        editorRef={createRef<ComposerPromptEditorHandle>()}
        value={value}
        cursor={0}
        contextRecords={new Map()}
        skills={[]}
        disabled={false}
        placeholder=""
        onChange={() => {}}
        onPaste={() => {}}
        onPageScrollKeyDown={follow.onComposerPageScrollKeyDownStable}
        onPageScrollKeyUp={follow.onComposerPageScrollKeyUpStable}
      />
    </>
  );
}

it.each([
  { name: "empty", value: "" },
  { name: "short", value: "short prompt" },
  {
    name: "overflowing at its top",
    value: Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n"),
  },
])(
  "scrolls on the first PageUp from a $name composer while releasing follow",
  async ({ value }) => {
    await using screen = await render(<FollowingTimeline value={value} />);
    const editor = editorIn(screen.container);
    await act(() => editor.commands.focus("start"));
    await vi.waitFor(() => expect(document.activeElement).toBe(editor.view.dom));
    editor.view.dom.scrollTop = 0;
    const timeline = screen.container.querySelector<HTMLElement>('[data-testid="timeline"]')!;
    await userEvent.keyboard("{PageUp}");
    await vi.waitFor(() => expect(timeline.scrollTop).toBeLessThan(1600));
  },
);

it("cancels a page animation when another thread reuses the viewport", async () => {
  await using screen = await render(<FollowingTimeline value="" />);
  const editor = editorIn(screen.container);
  await act(() => editor.commands.focus("start"));
  const timeline = screen.container.querySelector<HTMLElement>('[data-testid="timeline"]')!;
  using _timers = fakeTimers();
  await act(() => {
    editor.view.dom.dispatchEvent(
      new KeyboardEvent("keydown", { key: "PageUp", bubbles: true, cancelable: true }),
    );
  });
  await screen.rerender(<FollowingTimeline value="" threadKey="another-thread" />);
  timeline.scrollTop = 900;
  await act(() => vi.advanceTimersByTime(500));
  expect(timeline.scrollTop).toBe(900);
});

it.each([
  ["a software keyboard", "Unidentified", ""],
  ["a hardware keyboard", "Enter", "Enter"],
])("gives ProseMirror's replayed Enter the key code of %s's real keydown", async (_, key, code) => {
  const seen: string[] = [];
  await using screen = await mountEditor("first", true, [], undefined, (commandKey, event) => {
    if (commandKey === "Enter") seen.push(event.code);
    return true;
  });
  const { view } = screen.editor;
  // Chrome on Android: ProseMirror ignores the real keydown and replays Enter from the DOM change.
  const replayed = Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), {
    key: "Enter",
    code: "Enter",
    keyCode: 13,
  });

  await act(async () => {
    view.dom.dispatchEvent(new KeyboardEvent("keydown", { key, code, bubbles: true }));
    view.someProp("handleKeyDown", (handler) => handler(view, replayed as KeyboardEvent));
  });

  expect(seen.at(-1)).toBe(code);
});

it.each([
  { value: "clean _build and node", code: [] },
  { value: "clean `_build` and `node", code: ["_build"] },
])("keeps a typed underscore literal after $value", async ({ value, code }) => {
  await using screen = await mountEditor(value);
  const { editor } = screen;
  await act(async () => {
    editor.commands.focus("end");
    const { from, to } = editor.state.selection;
    typeText(editor, from, to, "_");
  });
  expect(serializeEditorDoc(editor.state.doc).value).toBe(`${value}_`);
  expect(textWithMark(editor, "italic")).toEqual([]);
  expect(textWithMark(editor, "code")).toEqual([]);
  if (code.length > 0) {
    expect(
      Array.from(
        screen.container.querySelectorAll(".composer-md-code"),
        (node) => node.textContent,
      ).join(""),
    ).toBe("`_build`");
  }
});

it.each([
  { mark: "bold", key: "b", marker: "**" },
  { mark: "italic", key: "i", marker: "*" },
] as const)("toggles $mark with Mod+$key at a collapsed cursor", async ({ mark, key, marker }) => {
  await using screen = await mountEditor("ship it");
  const { editor } = screen;
  const mod = isMacPlatform(navigator.platform) ? "Meta" : "Control";
  const chord = `{${mod}>}${key}{/${mod}}`;
  await act(async () => {
    editor.commands.focus("end");
  });
  await vi.waitFor(() => expect(document.activeElement).toBe(editor.view.dom));
  await userEvent.keyboard(" ");
  await userEvent.keyboard(chord);
  await userEvent.keyboard("now");
  await userEvent.keyboard(chord);
  await userEvent.keyboard(" done");
  await vi.waitFor(() =>
    expect(serializeEditorDoc(editor.state.doc).value).toBe(`ship it ${marker}now${marker} done`),
  );
  expect(styledText(editor, mark)).toEqual(["now"]);
});

it.each([
  { word: "ship", prefix: "", source: ["**ship**"] },
  { word: "path\\", prefix: "", source: [], literal: true },
  { word: "2*3", prefix: "", source: [] },
  { word: "b", prefix: "*", source: [] },
  { word: "word", prefix: "\\\\*", source: [] },
  { word: "word", prefix: "\\\\**", source: [] },
  { word: "word", prefix: "\\", source: [], literal: true },
  { word: "word", prefix: "\\\\", source: ["**word**"] },
  { word: "word", prefix: "\\\\\\", source: [], literal: true },
  {
    word: "word",
    prefix: "`path\\`",
    prefixText: "path\\",
    source: ["**word**"],
    code: ["path\\"],
  },
])(
  "bolds $word after '$prefix' with Mod+B over a selection",
  async ({ word, prefix, code = [], literal = false }) => {
    const value = `${prefix}${word} it`;
    await using screen = await mountEditor(value);
    const { editor } = screen;
    const modB = isMacPlatform(navigator.platform) ? "{Meta>}b{/Meta}" : "{Control>}b{/Control}";
    await act(async () => {
      editor.commands.focus("end");
    });
    await vi.waitFor(() => expect(document.activeElement).toBe(editor.view.dom));
    await act(async () => {
      editor.commands.setTextSelection({
        from: prefix.length + 1,
        to: prefix.length + word.length + 1,
      });
    });
    await userEvent.keyboard(modB);
    await vi.waitFor(() =>
      expect(serializeEditorDoc(editor.state.doc).value).toBe(`${prefix}**${word}** it`),
    );
    expect(editor.state.doc.textContent).toBe(`${prefix}**${word}** it`);
    const depth = undoDepth(editor.state);
    await userEvent.keyboard("{End}");
    expect(serializeEditorDoc(editor.state.doc).value).toBe(`${prefix}**${word}** it`);
    expect(styledText(editor, "bold")).toEqual(literal ? [] : [word]);
    expect(styledText(editor, "code")).toEqual(code);
    expect(undoDepth(editor.state)).toBe(depth);
    await act(async () => {
      editor.commands.setTextSelection({
        from: prefix.length + 3,
        to: prefix.length + word.length + 3,
      });
    });

    if (literal) {
      // Escaped stars are literal source, so only parser-proven formatting can toggle off.
      await userEvent.keyboard(modB);
      expect(serializeEditorDoc(editor.state.doc).value).toBe(`${prefix}****${word}**** it`);
      await act(async () => {
        editor.commands.undo();
      });
      expect(serializeEditorDoc(editor.state.doc).value).toBe(`${prefix}**${word}** it`);
    } else {
      await userEvent.keyboard(modB);
      await vi.waitFor(() => expect(serializeEditorDoc(editor.state.doc).value).toBe(value));
      await act(async () => {
        editor.commands.undo();
      });
      expect(serializeEditorDoc(editor.state.doc).value).toBe(`${prefix}**${word}** it`);
    }
    await act(async () => {
      editor.commands.undo();
    });
    expect(serializeEditorDoc(editor.state.doc).value).toBe(value);
    await act(async () => {
      editor.commands.redo();
    });
    expect(serializeEditorDoc(editor.state.doc).value).toBe(`${prefix}**${word}** it`);
  },
);

// The mocked server keybindings bind Command-Up and Command-Down to thread navigation.

it.each([
  ["e", false, false],
  ["i", false, false],
  ["e", true, false],
  ["e", false, true],
])(
  "leaves Mod+%s to an app command bound to it instead of formatting (composer command: %s, declined capture command: %s)",
  async (key, composerClaimsKey, declinedCapture) => {
    const openUsage = vi.fn((event: KeyboardEvent) => {
      if (declinedCapture) return false;
      event.preventDefault();
    });
    using _commands = {
      [Symbol.dispose]: registerCommands(
        { "usage.open": openUsage },
        {
          keybindings: () => [
            {
              command: "usage.open",
              shortcut: {
                key,
                metaKey: false,
                ctrlKey: false,
                shiftKey: false,
                altKey: false,
                modKey: true,
              },
            },
          ],
          capture: declinedCapture,
        },
      ),
    };
    const composerCommand = vi.fn(() => composerClaimsKey);
    await using screen = await mountEditor("word", true, [], undefined, composerCommand);
    const { editor } = screen;
    await act(async () => {
      editor.commands.focus();
      editor.commands.setTextSelection({ from: 1, to: 5 });
    });
    await vi.waitFor(() => expect(document.activeElement).toBe(editor.view.dom));
    const modifier = isMacPlatform(navigator.platform) ? "Meta" : "Control";
    await userEvent.keyboard(`{${modifier}>}${key}{/${modifier}}`);
    expect(composerCommand).toHaveBeenCalled();
    expect(openUsage).toHaveBeenCalledTimes(composerClaimsKey ? 0 : 1);
    expect(serializeEditorDoc(editor.state.doc).value).toBe(declinedCapture ? "`word`" : "word");
  },
);

it("leaves an Escape the composer does not handle unclaimed for app commands", async () => {
  const reached: boolean[] = [];
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") reached.push(event.defaultPrevented);
  };
  window.addEventListener("keydown", onKeyDown);
  using _listener = { [Symbol.dispose]: () => window.removeEventListener("keydown", onKeyDown) };
  let composerClaims = false;
  await using screen = await mountEditor("", true, [], undefined, () => composerClaims);
  const { editor } = screen;
  await act(async () => {
    editor.commands.focus();
  });
  await vi.waitFor(() => expect(document.activeElement).toBe(editor.view.dom));
  await userEvent.keyboard("{Escape}");
  expect(reached).toEqual([false]);
  composerClaims = true;
  await userEvent.keyboard("{Escape}");
  expect(reached).toEqual([false]);
});

it("leaves an Escape to the input method while the editor is composing", async () => {
  const reached: boolean[] = [];
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") reached.push(event.defaultPrevented);
  };
  window.addEventListener("keydown", onKeyDown);
  using _listener = { [Symbol.dispose]: () => window.removeEventListener("keydown", onKeyDown) };
  let composerCalls = 0;
  await using screen = await mountEditor("", true, [], undefined, () => {
    composerCalls += 1;
    return false;
  });
  const { editor } = screen;
  await act(async () => {
    editor.view.focus();
    editor.view.dom.dispatchEvent(new CompositionEvent("compositionstart"));
  });
  expect(editor.view.composing).toBe(true);
  // Some browsers report isComposing false on an Escape the input method still owns.
  await act(async () => {
    editor.view.dom.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        code: "Escape",
        keyCode: 27,
        isComposing: false,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  expect(composerCalls).toBe(0);
  expect(reached.every((claimed) => claimed)).toBe(true);
});

function RecordingComposer({ cancel }: { cancel: () => void }) {
  useDictationShortcut({
    keybindings: [],
    speech: {
      available: true,
      state: { phase: "recording", error: null, errorAction: null },
      start: async () => {},
      stop: async () => {},
      bindRecording: () => ({ stop: async () => {}, cancel: () => {} }),
      cancel,
    },
    disabled: false,
    terminalOpen: false,
    modelPickerOpen: false,
  });
  return composer("");
}

it("keeps dictation recording on an Escape the composing editor holds", async () => {
  const cancel = vi.fn();
  await using screen = await render(<RecordingComposer cancel={cancel} />);
  const editor = editorIn(screen.container);
  const pressEscape = () =>
    act(async () => {
      editor.view.dom.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          code: "Escape",
          keyCode: 27,
          isComposing: false,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
  await act(async () => {
    editor.view.focus();
    editor.view.dom.dispatchEvent(new CompositionEvent("compositionstart"));
  });
  expect(editor.view.composing).toBe(true);
  await pressEscape();
  expect(cancel).not.toHaveBeenCalled();
  await act(async () => {
    editor.view.dom.dispatchEvent(new CompositionEvent("compositionend"));
  });
  await pressEscape();
  expect(cancel).toHaveBeenCalledOnce();
});

it.each([true])(
  "composes an umlaut without wrapping the preedit text (rich text: %s)",
  async (richTextEnabled) => {
    // The middle dot stands in for the provisional text shown by the Compose key.
    await using screen = await mountEditor("·", richTextEnabled);
    const { editor } = screen;
    await act(async () => {
      editor.view.focus();
      editor.view.dom.dispatchEvent(new CompositionEvent("compositionstart"));
    });
    await replaceDomText(editor, '"', true);
    expect(serializeEditorDoc(editor.state.doc).value).toBe('"');
    await replaceDomText(editor, "ö", true);
    await act(async () => {
      editor.view.dom.dispatchEvent(new CompositionEvent("compositionend", { data: "ö" }));
    });
    expect(serializeEditorDoc(editor.state.doc).value).toBe("ö");
  },
);

it.each([
  { richText: false, prefix: "", key: "a" },
  { richText: true, prefix: "---\n**bold** ", key: "Process" },
])(
  "selects the whole draft on the first composing Cmd+A (rich text: $richText)",
  async ({ richText, prefix, key: selectKey }) => {
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    await using screen = await mountEditor(prefix, richText);
    const { editor } = screen;
    const { dom } = editor.view;
    using _timers = fakeTimers();
    const chord = { code: "KeyA", metaKey: true, keyCode: 229, isComposing: true };
    const compose = async (data: string, key: string, release = false) => {
      await act(async () => {
        editor.view.focus();
        dom.dispatchEvent(new CompositionEvent("compositionstart"));
        const text = document.createTextNode(data);
        dom.querySelector(":scope > p:last-of-type")!.append(text);
        window.getSelection()?.collapse(text, 1);
      });
      await act(async () => {
        const press = new KeyboardEvent("keydown", { ...chord, key, cancelable: true });
        expect(dom.dispatchEvent(press)).toBe(true);
        if (release) dom.dispatchEvent(new KeyboardEvent("keyup", { key }));
        // Blink CommitText dispatches compositionupdate before compositionend.
        dom.dispatchEvent(new CompositionEvent("compositionupdate", { data }));
        dom.dispatchEvent(new CompositionEvent("compositionend", { data }));
      });
    };
    await compose("가", "q"); // Cmd+Q on AZERTY
    expect(editor.state.selection.empty).toBe(true);
    await compose("나", selectKey, true);
    expect(editor.state.selection.empty).toBe(true);
    await compose("다", selectKey);
    expect(serializeEditorDoc(editor.state.doc).value).toBe(`${prefix}가나다`);
    expect(editor.state.selection).toBeInstanceOf(AllSelection);
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    expect(editor.state.selection).toBeInstanceOf(AllSelection);
    await userEvent.keyboard("{Backspace}");
    expect(serializeEditorDoc(editor.state.doc).value).toBe("");
  },
);

it.each([
  { richText: true, composing: true, selectAll: false, text: '"', expected: '"' },
  { richText: true, composing: false, selectAll: false, text: "*", expected: "*word*" },
  { richText: true, composing: false, selectAll: true, text: "(", expected: "(word)" },
  { richText: false, composing: false, selectAll: false, text: "*", expected: "*" },
])(
  "replaces or surrounds selected text: %j",
  async ({ richText, composing, selectAll, text, expected }) => {
    await using screen = await mountEditor("word", richText);
    const { editor } = screen;
    await act(async () => {
      if (selectAll) editor.commands.selectAll();
      else editor.commands.setTextSelection({ from: 1, to: 5 });
      if (composing) editor.view.dom.dispatchEvent(new CompositionEvent("compositionstart"));
      const { from, to } = editor.state.selection;
      typeText(editor, from, to, text);
    });
    await vi.waitFor(() => expect(serializeEditorDoc(editor.state.doc).value).toBe(expected));
  },
);

it("collects a typed draft's context references once per keystroke", async () => {
  const chip = (id: string) => `[${id}](t3-context://v1/thread/${id})`;
  const value = [
    "```ts",
    "const a = 1;",
    "```",
    `Compare ${chip("a")} with @src/a.ts and ${chip("b")}`,
    "~~~",
    "still code",
    "~~~",
    `Then ${chip("c")}`,
  ].join("\n");
  await using screen = await mountEditor(value);
  const { editor } = screen;
  await act(async () => {
    editor.commands.focus("end");
  });
  const collect = vi.mocked(collectComposerContextReferences);
  collect.mockClear();
  await act(async () => {
    const { from, to } = editor.state.selection;
    typeText(editor, from, to, "!");
  });
  const next = `${value}!`;
  expect(serializeEditorDoc(editor.state.doc).value).toBe(next);
  expect(collect.mock.calls.filter(([text]) => text === next)).toHaveLength(1);
});

it.each(["Check why __init__ is called twice", "a _note_ here"])(
  "restores the typed underscores of the draft %j",
  async (value) => {
    await using screen = await mountEditor(value);
    expect(screen.editor.state.doc.textContent).toBe(value);
  },
);

it("keeps unknown dollar names editable when restoring and pasting a draft", async () => {
  const value = "echo $HOME $PATH $anything $notaskill $20 $20k $babysit ";
  await using screen = await mountEditor(value, true, [babysit]);
  const { editor } = screen;
  expect(editor.state.doc.textContent).toBe(value.replace("$babysit", ""));
  expect(serializeEditorDoc(editor.state.doc).value).toBe(value);
  await act(async () => {
    editor.commands.setTextSelection("echo $HO".length + 1);
    editor.commands.insertContent("X");
  });
  expect(serializeEditorDoc(editor.state.doc).value).toBe(value.replace("$HOME", "$HOXME"));
  await act(async () => {
    editor.commands.selectAll();
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", value);
    editor.view.dom.dispatchEvent(new ClipboardEvent("paste", { clipboardData, cancelable: true }));
  });
  expect(editor.state.doc.textContent).toBe(value.replace("$babysit", ""));
  expect(serializeEditorDoc(editor.state.doc).value).toBe(value);
});

// regression: #25180 Tiptap's paste rules styled the pasted text a second time
it.each([
  "Read https://example.com/_handle_/status/1 and open src/__test__.tsx",
  "see `**x**` now",
  "signal = (7 * 2**3 * 5)**4",
])("sends pasted %s as pasted", async (pasted) => {
  await using screen = await mountEditor("");
  const { editor } = screen;
  await act(async () => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", pasted);
    editor.view.dom.dispatchEvent(new ClipboardEvent("paste", { clipboardData, cancelable: true }));
  });
  expect(serializeEditorDoc(editor.state.doc).value).toBe(pasted);
});

// Markdown decorations leave the source positions unchanged for mouse and keyboard selections.
it.each([
  { place: "at the caret", from: 9, to: 9, expected: "run `fooone $babysit bar` out" },
  { place: "over a keyboard selection", from: 6, to: 9, expected: "run `one $babysit bar` out" },
  { place: "over a mouse selection", from: 6, to: 9, expected: "run `one $babysit bar` out" },
])("keeps a paste $place in inline code", async ({ place, from, to, expected }) => {
  const value = "run `foo bar` out";
  await using screen = await mountEditor(value, true, [babysit]);
  const { editor } = screen;
  await act(async () => {
    if (place.includes("mouse")) editor.view.dom.dispatchEvent(new MouseEvent("mousedown"));
    else editor.commands.setTextSelection(7);
    editor.commands.setTextSelection({ from, to });
  });
  await act(async () => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", "one\n$babysit");
    clipboardData.setData("text/html", 'one<br><a href="https://example.com/">$babysit</a>');
    editor.view.dom.dispatchEvent(new ClipboardEvent("paste", { clipboardData, cancelable: true }));
  });
  window.dispatchEvent(new MouseEvent("mouseup"));
  expect(serializeEditorDoc(editor.state.doc).value).toBe(expected);
  await act(async () => {
    editor.commands.undo();
  });
  expect(serializeEditorDoc(editor.state.doc).value).toBe(value);
});

// Pasted lines land as if typed: the first continues the caret's line, the last runs into the text after it.
it.each([
  {
    value: "Fix this error: ",
    caret: "Fix this error: ".length,
    expected: "Fix this error: foo\nbar",
  },
  { value: "before after", caret: "before ".length, expected: "before foo\nbarafter" },
])("pastes two lines into $value at $caret", async ({ value, caret, expected }) => {
  await using screen = await mountEditor(value);
  const { editor } = screen;
  await act(async () => {
    editor.commands.setTextSelection(caret + 1);
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", "foo\nbar");
    editor.view.dom.dispatchEvent(new ClipboardEvent("paste", { clipboardData, cancelable: true }));
  });
  expect(serializeEditorDoc(editor.state.doc).value).toBe(expected);
  await act(async () => {
    const { from, to } = editor.state.selection;
    typeText(editor, from, to, "!");
  });
  expect(serializeEditorDoc(editor.state.doc).value).toBe(expected.replace("bar", "bar!"));
});

// regression: #31079 paste rules restyled dropped text, and dropped Markdown skipped the composer's parser
it.each([
  // The source preview leaves arithmetic operators visible.
  ["signal = (7 * 2**3 * 5)**4", "signal = (7 * 2**3 * 5)**4"],
  ["a **bold** and *soft* word", "a bold and soft word"],
])("drops %s like a paste", async (dropped, shown) => {
  await using screen = await mountEditor("");
  const { editor } = screen;
  await act(async () => {
    const dataTransfer = new DataTransfer();
    dataTransfer.setData("text/plain", dropped);
    const { left, top } = editor.view.coordsAtPos(1);
    editor.view.dom.dispatchEvent(
      new DragEvent("drop", {
        dataTransfer,
        clientX: left,
        clientY: top + 1,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  expect(serializeEditorDoc(editor.state.doc).value).toBe(dropped);
  const shownContent = editor.view.dom.cloneNode(true) as HTMLElement;
  for (const syntax of shownContent.querySelectorAll(".composer-md-syntax")) syntax.remove();
  expect(shownContent.textContent).toBe(shown);
  expect(editor.view.hasFocus()).toBe(true);
});

it("keeps a pasted web link beside an imported thread chip", async () => {
  await using screen = await render(
    <Composer
      value=""
      richTextEnabled
      skills={[]}
      importContextFragment={(fragment) =>
        new Map(fragment.records.map((record) => [record.contextId, record.contextId]))
      }
    />,
  );
  const editor = editorIn(screen.container);
  await act(async () => {
    const clipboardData = new DataTransfer();
    const thread = "https://app.t3.codes/threads/env-1/thread-1";
    clipboardData.setData("text/plain", `${thread} and Setup guide`);
    clipboardData.setData(
      "text/html",
      `<p>${thread} and <a href="https://example.com/setup">Setup guide</a></p>`,
    );
    editor.view.dom.dispatchEvent(new ClipboardEvent("paste", { clipboardData, cancelable: true }));
  });
  expect(serializeEditorDoc(editor.state.doc).value).toMatch(
    /^\[Thread\]\(t3-context:\/\/v1\/thread\/[^)]+\) and \[Setup guide\]\(https:\/\/example\.com\/setup\)$/,
  );
});

async function focusAt(editor: Editor, position: number | "end") {
  // ProseMirror rewrites the DOM caret 20ms after focus. Run that now, or it
  // can undo the first key before ProseMirror reads the native move.
  using _timers = fakeTimers();
  await act(async () => {
    editor.commands.focus(position);
  });
  await vi.waitFor(() => expect(document.activeElement).toBe(editor.view.dom));
  vi.runOnlyPendingTimers();
}

describe("Markdown markers around styled text", () => {
  it.each([
    { keys: "{Backspace}", expected: "**** after" },
    { keys: "X", expected: "**X** after" },
  ])("keeps a styled chip selected for $keys when showing source", async ({ keys, expected }) => {
    await using screen = await mountEditor("$babysit after", true, [babysit]);
    const { editor } = screen;
    await focusAt(editor, "end");
    await act(async () => {
      editor.commands.setTextSelection({ from: 1, to: 2 });
    });
    await userEvent.keyboard(
      isMacPlatform(navigator.platform) ? "{Meta>}b{/Meta}" : "{Control>}b{/Control}",
    );
    expect(serializeEditorDoc(editor.state.doc).value).toBe("**$babysit** after");
    expect(editor.state.doc.nodeAt(3)?.type.name).toBe("composer-skill");
    await act(async () => {
      editor.commands.setNodeSelection(3);
    });
    expect(editor.state.selection).toBeInstanceOf(NodeSelection);
    expect((editor.state.selection as NodeSelection).node.type.name).toBe("composer-skill");
    await userEvent.keyboard(keys);
    await userEvent.keyboard("{End}");
    await vi.waitFor(() => expect(serializeEditorDoc(editor.state.doc).value).toBe(expected));
  });

  it.each([
    {
      name: "deleting the opening markers removes bold",
      value: "**bold** after",
      caret: 1,
      keys: "{Delete}{Delete}",
      expected: "bold** after",
      marks: {},
    },
    {
      name: "turning ** into * makes it italic",
      value: "**bold** after",
      caret: 1,
      keys: "{Delete}{ArrowRight}{ArrowRight}{ArrowRight}{ArrowRight}{ArrowRight}{Delete}",
      expected: "*bold* after",
      marks: { italic: ["bold"] },
    },
    {
      name: "backspacing from the closing edge keeps italic",
      value: "**bold** after",
      caret: 1,
      keys: async (editor: Editor) => {
        await userEvent.keyboard("{Delete}");
        await vi.waitFor(() => expect(editor.state.doc.textContent).toBe("*bold** after"));
        for (let position = 2; position <= 8; position += 1) {
          await userEvent.keyboard("{ArrowRight}");
          await vi.waitFor(() => expect(editor.state.selection.from).toBe(position));
        }
        await userEvent.keyboard("{Backspace}");
        await vi.waitFor(() =>
          expect(serializeEditorDoc(editor.state.doc).value).toBe("*bold* after"),
        );
      },
      expected: "*bold* after",
      marks: { italic: ["bold"] },
    },
    {
      name: "retyping deleted closing markers restores bold",
      value: "**bold** after",
      caret: 5,
      keys: "{ArrowRight}{ArrowRight}{Delete}{Delete}**",
      expected: "**bold** after",
      marks: { bold: ["bold"] },
    },
    {
      name: "deleting a backtick removes inline code",
      value: "`code` after",
      caret: 1,
      keys: "{Delete}",
      expected: "code` after",
      marks: {},
    },
    {
      name: "a line break inside bold keeps both halves bold",
      value: "**bold** after",
      caret: 5,
      keys: "{Shift>}{Enter}{/Shift}",
      expected: "**bo**\n**ld** after",
      marks: { bold: ["bo", "ld"] },
    },
    {
      name: "a line break after typed inline code leaves the next line plain",
      value: "",
      caret: 1,
      keys: "`Test`{Shift>}{Enter}{/Shift}f",
      expected: "`Test`\nf",
      marks: { code: ["Test"] },
    },
    {
      name: "a line break after typed bold leaves the next line plain",
      value: "",
      caret: 1,
      keys: "**Test**{Shift>}{Enter}{/Shift}f",
      expected: "**Test**\nf",
      marks: { bold: ["Test"] },
    },
    {
      name: "bold turned on after typed bold carries across a line break",
      value: "",
      caret: 1,
      keys: `**Test**${isMacPlatform(navigator.platform) ? "{Meta>}b{/Meta}" : "{Control>}b{/Control}"}{Shift>}{Enter}{/Shift}f`,
      expected: "**Test**\n**f**",
      // Source preview styles the carried bold span while showing its delimiters.
      marks: { bold: ["Test", "f"] },
    },
    {
      name: "splitting a list item inside bold keeps both halves bold",
      value: "- **bold** after",
      caret: 7,
      keys: "{Enter}",
      expected: "- **bo**\n- **ld** after",
      marks: { bold: ["bo", "ld"] },
    },
  ])("edits the markers as text: $name", async ({ value, caret, keys, expected, marks }) => {
    await using screen = await mountEditor(value);
    const { editor } = screen;
    // Positions include the literal Markdown markers in the source document.
    await focusAt(editor, caret);
    if (typeof keys === "string") await userEvent.keyboard(keys);
    else await keys(editor);
    await userEvent.keyboard("{End}");
    await vi.waitFor(() => expect(serializeEditorDoc(editor.state.doc).value).toBe(expected));
    for (const name of ["bold", "italic", "code"] as const) {
      expect(styledText(editor, name)).toEqual(marks[name as keyof typeof marks] ?? []);
    }
  });

  it("shows nested formatting as Markdown and restores it when the caret leaves", async () => {
    const value = "**a *b* c** d";
    await using screen = await mountEditor(value);
    const { editor } = screen;
    await focusAt(editor, "a b".length + 1);
    expect(editor.state.doc.textContent).toBe(value);
    expect(textWithMark(editor, "bold")).toEqual([]);
    await userEvent.keyboard("{End}");
    await vi.waitFor(() => {
      expect(editor.state.doc.textContent).toBe(value);
      const shownContent = editor.view.dom.cloneNode(true) as HTMLElement;
      for (const syntax of shownContent.querySelectorAll(".composer-md-syntax-hidden")) {
        syntax.remove();
      }
      expect(shownContent.textContent).toBe("a b c d");
    });
    expect(styledText(editor, "bold")).toEqual(["a ", "b", " c"]);
    expect(styledText(editor, "italic")).toEqual(["b"]);
    expect(serializeEditorDoc(editor.state.doc).value).toBe(value);
  });

  it("undoes a marker edit in one step without an extra step for showing markers", async () => {
    await using screen = await mountEditor("**bold** after");
    const { editor } = screen;
    await focusAt(editor, "end");
    await userEvent.keyboard("!");
    await act(async () => {
      editor.commands.setTextSelection(1);
    });
    await userEvent.keyboard("{Delete}{Delete}{End}");
    const value = () => serializeEditorDoc(editor.state.doc).value;
    await vi.waitFor(() => expect(value()).toBe("bold** after!"));
    await act(async () => {
      editor.commands.undo();
    });
    expect(value()).toBe("**bold** after!");
    expect(textWithMark(editor, "markdownSource")).toEqual([]);
    expect(
      editor.view.dom.querySelectorAll(".composer-md-syntax:not(.composer-md-syntax-hidden)")
        .length,
    ).toBe(2);
    const end = () => editor.state.doc.content.size - 1;
    // Undo restored the markers as text; leaving hides them without touching the text undo needs.
    await act(async () => {
      editor.commands.setTextSelection(end());
    });
    expect(value()).toBe("**bold** after!");
    const hidden = editor.view.dom.querySelectorAll(".composer-md-syntax-hidden");
    expect(Array.from(hidden, (marker) => marker.textContent)).toEqual(["**", "**"]);
    await act(async () => {
      editor.commands.undo();
    });
    expect(value()).toBe("**bold** after");
    // Moving the caret into styled text keeps redo, and adds no undo step after it.
    await act(async () => {
      editor.commands.setTextSelection(3);
    });
    expect(editor.state.doc.textContent).toBe("**bold** after");
    expect(textWithMark(editor, "markdownSource")).toEqual([]);
    expect(
      editor.view.dom.querySelectorAll(".composer-md-syntax:not(.composer-md-syntax-hidden)")
        .length,
    ).toBe(2);
    await act(async () => {
      editor.commands.redo();
    });
    expect(value()).toBe("**bold** after!");
    await act(async () => {
      editor.commands.setTextSelection(1);
    });
    await act(async () => {
      editor.commands.redo();
    });
    expect(value()).toBe("bold** after!");
    expect(styledText(editor, "bold")).toEqual([]);
    await act(async () => {
      editor.commands.undo();
      editor.commands.undo();
    });
    await act(async () => {
      editor.commands.redo();
    });
    await act(async () => {
      editor.commands.setTextSelection(editor.state.doc.content.size - 1);
    });
    await act(async () => {
      editor.commands.undo();
    });
    // Undo puts the caret back inside the styled text.
    expect(editor.state.doc.textContent).toBe("**bold** after");
    await act(async () => {
      editor.commands.setTextSelection(end());
    });
    expect(editor.state.doc.textContent).toBe("**bold** after");
    expect(styledText(editor, "bold")).toEqual(["bold"]);
    // After a completed redo, markers still follow the caret, and Delete edits the opening one.
    await userEvent.keyboard("?");
    await act(async () => {
      editor.commands.undo();
    });
    await act(async () => {
      editor.commands.redo();
    });
    expect(editor.state.doc.textContent).toBe("**bold** after?");
    await act(async () => {
      editor.commands.setTextSelection(1);
    });
    expect(editor.state.doc.textContent).toBe("**bold** after?");
    expect(textWithMark(editor, "markdownSource")).toEqual([]);
    expect(
      editor.view.dom.querySelectorAll(".composer-md-syntax:not(.composer-md-syntax-hidden)")
        .length,
    ).toBe(2);
    await act(async () => {
      editor.commands.setTextSelection(end());
    });
    expect(editor.state.doc.textContent).toBe("**bold** after?");
    expect(styledText(editor, "bold")).toEqual(["bold"]);
    await act(async () => {
      editor.commands.setTextSelection(1);
    });
    await userEvent.keyboard("{Delete}");
    expect(value()).toBe("*bold** after?");
    await act(async () => {
      editor.commands.undo();
    });
    expect(value()).toBe("**bold** after?");
    expect(textWithMark(editor, "markdownSource")).toEqual([]);
    expect(
      editor.view.dom.querySelectorAll(".composer-md-syntax:not(.composer-md-syntax-hidden)")
        .length,
    ).toBe(2);
    await act(async () => {
      editor.commands.setTextSelection(end());
    });
    expect(editor.state.doc.textContent).toBe("**bold** after?");
    expect(styledText(editor, "bold")).toEqual(["bold"]);
  });

  it("keeps text a mouse drag selects still, and shows markers for a click on release", async () => {
    const source = "start **bold words** end";
    await using screen = await mountEditor(source);
    const { editor } = screen;
    const frame = window.frameElement?.getBoundingClientRect() ?? { left: 0, top: 0 };
    const point = (pos: number) => {
      const { left, top, bottom } = editor.view.coordsAtPos(pos);
      return { x: frame.left + left, y: frame.top + (top + bottom) / 2 };
    };
    const mouse = (
      type: "mousePressed" | "mouseMoved" | "mouseReleased",
      { x, y }: { x: number; y: number },
    ) => cdp().send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
    const end = editor.state.doc.content.size - 1;
    const clickPosition = "start **bo".length + 1;
    const hiddenMarkerSelector = ".composer-md-syntax-hidden";
    const hiddenMarkers = () => editor.view.dom.querySelectorAll(hiddenMarkerSelector);
    // A press that focuses the editor starts ProseMirror's 20ms focus timer, which can
    // take the first drag move's selection as already read and never dispatch it.
    await focusAt(editor, "end");
    const endPoint = point(end);
    await mouse("mousePressed", endPoint);
    for (const pos of [end - 2, "start **bold wo".length + 1, clickPosition]) {
      await mouse("mouseMoved", point(pos));
      await vi.waitFor(() => expect(editor.state.selection.head).toBe(pos));
      expect(editor.state.doc.textContent).toBe(source);
      expect(hiddenMarkers()).toHaveLength(2);
      expect(point(end)).toEqual(endPoint);
    }
    const released = point(clickPosition);
    await mouse("mouseReleased", released);
    await vi.waitFor(() => expect(editor.state.selection.head).toBe(clickPosition));
    const { from, to } = editor.state.selection;
    expect(editor.state.doc.textBetween(from, to)).toBe("ld words** end");
    const selected = window.getSelection()!.getRangeAt(0).cloneContents();
    for (const marker of selected.querySelectorAll(hiddenMarkerSelector)) marker.remove();
    expect(selected.textContent).toBe("ld words end");
    expect(editor.state.doc.textContent).toBe(source);
    expect(hiddenMarkers()).toHaveLength(2);

    await mouse("mousePressed", released);
    expect(hiddenMarkers()).toHaveLength(2);
    await mouse("mouseReleased", released);
    await vi.waitFor(() => expect(hiddenMarkers()).toHaveLength(0));
    expect(editor.view.dom.querySelectorAll(".composer-md-syntax")).toHaveLength(2);
    expect(editor.state.doc.textContent).toBe(source);
    expect(editor.state.selection.empty).toBe(true);
  });
});

const file = {
  type: "file",
  id: "file-1",
  name: "notes.txt",
  mimeType: "text/plain",
  sizeBytes: 5,
  file: new File(["notes"], "notes.txt", { type: "text/plain" }),
} satisfies ComposerFileAttachment;

describe("composer context undo lifetime", () => {
  async function mountComposer(
    destinationValue = "",
    disabled = false,
    richTextEnabled = false,
    persistentDraft = true,
  ) {
    const initialValue = `Draft A ${formatInlineContextReference(fileContextReference(file))}`;
    const editorRef = createRef<ComposerPromptEditorHandle>();
    let current: { value: string; files: ComposerFileAttachment[] };
    let retained: RetainedContextPayloads;
    let setExternalDraft:
      | ((key: string, next: { value: string; files: ComposerFileAttachment[] }) => void)
      | null = null;

    function Composer({
      targetKey,
      mountKey,
    }: {
      targetKey: string;
      mountKey?: string | undefined;
    }) {
      const [drafts, setDrafts] = useState<
        Record<string, { value: string; files: ComposerFileAttachment[] }>
      >({
        a: { value: initialValue, files: [file] },
        b: { value: destinationValue, files: [] },
      });
      const draftKey = persistentDraft ? targetKey : "";
      const payloads = useRetainedContextPayloads(draftKey);
      const draft = drafts[targetKey]!;
      useEffect(() => {
        current = draft;
        retained = payloads;
        setExternalDraft = (key, next) =>
          setDrafts((previous) => ({
            ...previous,
            [key]: next,
          }));
      });
      const editorProps = {
        draftKey,
        editorRef,
        richTextEnabled,
        value: draft.value,
        cursor: 0,
        contextRecords: new Map(
          draft.files.map((entry) => [
            fileContextReference(entry).contextId,
            { kind: "file" as const, record: entry },
          ]),
        ),
        skills: [],
        disabled,
        placeholder: "",
        onChange: (value, _cursor, _expandedCursor, _adjacent, contextIds) => {
          const changes = reconcileAttachmentContextReferences({
            referencedContextIds: new Set(contextIds),
            files: draft.files,
            images: [],
            previewAnnotations: [],
            retained: payloads,
          });
          setDrafts((previous) => ({
            ...previous,
            [targetKey]: {
              value,
              files: [
                ...draft.files.filter((entry) => !changes.filesToRemove.includes(entry.id)),
                ...changes.filesToRestore,
              ],
            },
          }));
        },
        onPaste: () => {},
      } satisfies ComposerPromptEditorProps;
      // A new key remounts the composer, as moving between a new-thread draft and a thread does.
      return createElement(ComposerPromptEditor, { ...editorProps, key: mountKey });
    }

    await using stack = new AsyncDisposableStack();
    stack.defer(() => clearAllComposerDraftHistory());
    const screen = stack.use(await render(createElement(Composer, { targetKey: "a" })));
    const editor = () => editorIn(screen.container);
    const environment = stack.move();
    return Object.assign(screen, {
      [Symbol.asyncDispose]: () => environment.disposeAsync(),
      initialValue,
      show: (targetKey: string, mountKey?: string) =>
        screen.rerender(createElement(Composer, { targetKey, mountKey })),
      setExternalDraft: async (
        key: string,
        next: { value: string; files: ComposerFileAttachment[] },
      ) => {
        await act(async () => {
          setExternalDraft?.(key, next);
        });
      },
      editor,
      draft: () => current,
      retained: () => retained,
      deleteDraft: async () => {
        await act(async () => {
          const currentEditor = editor();
          currentEditor.view.dispatch(
            currentEditor.state.tr.delete(1, currentEditor.state.doc.content.size - 1),
          );
        });
      },
      insertText: async (text: string) => {
        await act(async () => {
          const currentEditor = editor();
          const end = currentEditor.state.doc.content.size - 1;
          currentEditor.view.dispatch(currentEditor.state.tr.insertText(text, end));
        });
      },
      undo: async () => {
        await act(async () => {
          editor().commands.undo();
        });
      },
      redo: async () => {
        await act(async () => {
          editor().commands.redo();
        });
      },
    });
  }

  it("restores a deleted chip and its file bytes on same-draft undo, including after the store clears the draft and other drafts fill the cache", async () => {
    await using composer = await mountComposer();
    await composer.deleteDraft();
    expect(composer.draft()).toEqual({ value: "", files: [] });
    const retained = composer.retained();
    expect(retained.files.get(fileContextReference(file).contextId)?.file).toBe(file.file);

    await composer.show("a");
    await composer.undo();
    expect(serializeEditorDoc(composer.editor().state.doc).value).toBe(composer.initialValue);
    expect(composer.draft()).toEqual({ value: composer.initialValue, files: [file] });
    expect(composer.draft().files[0]?.file).toBe(file.file);

    // Sending clears the draft in the store while this editor keeps its undo history.
    await composer.deleteDraft();
    forgetComposerDraftEditorState("a");
    // Drafts edited in other windows fill the shared cache past its limit meanwhile.
    for (let index = 0; index < 21; index += 1) {
      getOrCreateComposerDraftPayloads(
        `other-${index}`,
        () => new Set(),
        () => {},
      );
    }
    await composer.undo();
    expect(composer.draft()).toEqual({ value: composer.initialValue, files: [file] });
    expect(composer.draft().files[0]?.file).toBe(file.file);
  });

  it("releases a temporary draft's deleted chip and file bytes on unmount", async () => {
    await using composer = await mountComposer("", false, false, false);
    await composer.deleteDraft();
    expect(composer.draft()).toEqual({ value: "", files: [] });
    const retained = composer.retained();
    expect(retained.files.get(fileContextReference(file).contextId)?.file).toBe(file.file);

    await composer.show("a");
    await composer.undo();
    expect(serializeEditorDoc(composer.editor().state.doc).value).toBe(composer.initialValue);
    expect(composer.draft()).toEqual({ value: composer.initialValue, files: [file] });
    expect(composer.draft().files[0]?.file).toBe(file.file);

    await composer.deleteDraft();
    await composer.unmount();
    expect(retained.files.size).toBe(0);
  });

  it.each(["", "Draft B"])(
    "isolates undo in another chat and restores the original chat's undo, redo, and deleted chip after returning from %j",
    async (destinationValue) => {
      await using composer = await mountComposer(destinationValue);
      await composer.deleteDraft();
      expect(composer.draft()).toEqual({ value: "", files: [] });
      const retainedA = composer.retained();
      expect(retainedA.files.get(fileContextReference(file).contextId)?.file).toBe(file.file);

      const editorBeforeSwitch = composer.editor();
      await composer.show("b");
      // Thread switches swap the draft into the same editor rather than rebuilding it.
      expect(composer.editor()).toBe(editorBeforeSwitch);
      await composer.undo();
      expect(serializeEditorDoc(composer.editor().state.doc).value).toBe(destinationValue);
      expect(composer.draft()).toEqual({ value: destinationValue, files: [] });

      await composer.show("a");
      await composer.undo();
      expect(serializeEditorDoc(composer.editor().state.doc).value).toBe(composer.initialValue);
      expect(composer.draft()).toEqual({ value: composer.initialValue, files: [file] });
      expect(composer.draft().files[0]?.file).toBe(file.file);

      await composer.redo();
      expect(serializeEditorDoc(composer.editor().state.doc).value).toBe("");
      expect(composer.draft()).toEqual({ value: "", files: [] });
    },
  );

  it("keeps redo after remounting with the caret inside styled text", async () => {
    await using composer = await mountComposer("**bold** x", false, true);
    const placeCaret = (position: (editor: Editor) => number) =>
      act(async () => {
        const editor = composer.editor();
        const selection = TextSelection.create(editor.state.doc, position(editor));
        editor.view.dispatch(editor.state.tr.setSelection(selection));
      });
    const caretInsideBold = () => placeCaret(() => 3);
    await composer.show("b");
    await placeCaret((editor) => editor.state.doc.content.size - 1);
    await composer.insertText(" y");
    await act(async () => {
      composer.editor().view.dispatch(closeHistory(composer.editor().state.tr));
    });
    await composer.insertText(" z");
    await composer.undo();
    await caretInsideBold();

    // The remounted editor has a new schema, so the history is rebuilt rather than reused.
    await composer.show("a", "draft-a");
    await composer.show("b", "draft-b");
    await caretInsideBold();
    await composer.redo();
    expect(composer.draft().value).toBe("**bold** x y z");
  });

  it("rebuilds an undone select-all delete after remounting", async () => {
    await using composer = await mountComposer("Draft B");
    await composer.show("b");
    const selectAll = () =>
      act(async () => {
        const editor = composer.editor();
        editor.commands.setTextSelection({ from: 1, to: editor.state.doc.content.size - 1 });
      });
    await selectAll();
    await act(async () => {
      composer.editor().commands.deleteSelection();
    });
    await composer.undo();
    await selectAll();

    // Redoing that delete wakes Tiptap's clearDocument plugin of the saved editor,
    // which the remount destroys.
    using _timers = fakeTimers();
    const savedEditor = composer.editor();
    await composer.show("a", "draft-a");
    // Only the remount's scheduled destruction: background work can keep rescheduling timers.
    vi.runOnlyPendingTimers();
    expect(savedEditor.isDestroyed).toBe(true);
    await composer.show("b", "draft-b");
    await composer.redo();
    expect(composer.draft().value).toBe("");
  });

  it("discards stale undo history and releases deleted payloads when the draft changes externally while away", async () => {
    await using composer = await mountComposer("Draft B");
    await composer.deleteDraft();
    const retainedA = composer.retained();
    expect(retainedA.files.size).toBe(1);

    await composer.show("b");
    await composer.setExternalDraft("a", { value: "Externally updated", files: [] });

    await composer.show("a");
    expect(retainedA.files.size).toBe(0);
    await composer.undo();
    expect(composer.draft()).toEqual({ value: "Externally updated", files: [] });
  });
});

describe("an Arabic line", () => {
  async function focusEnd(editor: Editor) {
    // ProseMirror rewrites the DOM caret 20ms after focus. Run that now, or it
    // can undo the first arrow key before ProseMirror reads the native move.
    using _timers = fakeTimers();
    await act(async () => {
      editor.commands.focus("end");
    });
    await vi.waitFor(() => expect(document.activeElement).toBe(editor.view.dom));
    vi.runOnlyPendingTimers();
  }

  it("leaves inline code through its start with ArrowRight, which points back", async () => {
    const source = "اكتب `sumBy` الان";
    const inlineStart = source.indexOf("`") + 1;
    const codeStart = source.indexOf("sumBy") + 1;
    const codeEnd = codeStart + "sumBy".length;
    await using screen = await mountEditor(source);
    const { editor } = screen;
    await focusEnd(editor);
    // Inline code is decorated source text, so the caret retains the backticks.
    const caret = () => editor.state.selection.head;
    const visited = [caret()];
    while (visited.at(-1)! >= inlineStart) {
      const before = visited.at(-1)!;
      await userEvent.keyboard("{ArrowRight}");
      await vi.waitFor(() => expect(caret()).toBeLessThan(before));
      visited.push(caret());
    }
    expect(visited.some((head) => head > codeStart && head < codeEnd)).toBe(true);
    expect(serializeEditorDoc(editor.state.doc).value).toBe(source);
  });

  it("shows the backticks on either side of inline code it is editing", async () => {
    const source = "اكتب `sumBy` الان";
    const codeStart = source.indexOf("sumBy") + 1;
    await using screen = await mountEditor(source);
    const { editor } = screen;
    await act(async () => {
      editor.commands.setTextSelection(codeStart + 2);
    });
    await vi.waitFor(() => {
      const start = editor.view.domAtPos(codeStart);
      const end = editor.view.domAtPos(codeStart + "sumBy".length);
      const word = document.createRange();
      word.setStart(start.node, start.offset);
      word.setEnd(end.node, end.offset);
      const text = word.getBoundingClientRect();
      const markers = [...editor.view.dom.querySelectorAll(".composer-md-syntax")];
      expect(markers.map((marker) => marker.textContent)).toEqual(["`", "`"]);
      // Bidi can reorder the literal source spans; both backticks must flank the code.
      const [left, right] = markers
        .map((marker) => marker.getBoundingClientRect())
        .sort((a, b) => a.left - b.left);
      expect(text.width).toBeGreaterThan(0);
      expect(left!.width).toBeGreaterThan(0);
      expect(right!.width).toBeGreaterThan(0);
      expect(left!.right).toBeLessThanOrEqual(text.left + 1);
      expect(right!.left).toBeGreaterThanOrEqual(text.right - 1);
    });
  });

  it("starts the next line on the right", async () => {
    await using screen = await mountEditor("اكتب الدالة");
    const { editor } = screen;
    await focusEnd(editor);
    await userEvent.keyboard("{Shift>}{Enter}{/Shift}");
    await vi.waitFor(() => expect(editor.state.doc.childCount).toBe(2));
    const box = editor.view.dom.getBoundingClientRect();
    expect(editor.view.coordsAtPos(editor.state.selection.head).left).toBeGreaterThan(
      box.left + box.width / 2,
    );
  });
});

it.each([true, false])(
  "restores the caret after dictation unlocks the editor (rich text: %s)",
  async (richTextEnabled) => {
    const ui = (disabled: boolean) => (
      <Composer value="Draft" richTextEnabled={richTextEnabled} skills={[]} disabled={disabled} />
    );
    await using screen = await render(ui(false));
    const editor = editorIn(screen.container);
    await act(() => {
      editor.commands.setTextSelection(3);
      editor.view.focus();
    });
    await screen.rerender(ui(true));
    await screen.rerender(ui(false));
    await vi.waitFor(() => {
      expect(editor.view.hasFocus()).toBe(true);
      expect(editor.view.dom.contains(window.getSelection()?.anchorNode ?? null)).toBe(true);
    });
    await userEvent.keyboard("X");
    await vi.waitFor(() => expect(editor.getText()).toBe("DrXaft"));
  },
);

it("syncs the code block language picker with the composer editable state", async () => {
  // The source preview shows the picker when the caret is outside the fence.
  const value = "```ts\nconst x = 1\n```\n";
  const ui = (disabled: boolean) => (
    <Composer value={value} richTextEnabled skills={[]} disabled={disabled} />
  );
  await using screen = await render(ui(true));
  const editor = editorIn(screen.container);
  const picker = screen.getByRole("combobox", { name: /Code language:/ });
  await expect.element(picker).toBeDisabled();
  await screen.rerender(ui(false));
  await expect.element(picker).toBeEnabled();
  await screen.rerender(ui(true));
  await expect.element(picker).toBeDisabled();
  await screen.rerender(ui(false));
  await picker.click();
  const python = page.getByRole("option", { name: "Python" });
  await expect.element(python).toBeVisible();
  // Keep the already-open menu mounted while the editor becomes read-only.
  await act(() => editor.setEditable(false, false));
  await python.click();
  expect(serializeEditorDoc(editor.state.doc).value).toBe(value);
});

// regression: #55105 pasting lines into an empty item kept only the first pasted line in the list
it.each([
  ["- a\n- b\n- c", "- a\n- b\n- c"],
  ["- a\n- b\n", "- a\n- b\n- "],
  ["- a\n- b\n\n", "- a\n- b\n- \n- "],
  [
    "First example line.\nSecond example line.\nThird example line.\nFourth example line.",
    "- First example line.\n- Second example line.\n- Third example line.\n- Fourth example line.",
  ],
])("pastes %j into an empty list item as separate items", async (pasted, items) => {
  await using screen = await mountEditor("- test\n- test\n- \n- test");
  const { editor } = screen;
  let emptyItemAt = -1;
  editor.state.doc.descendants((node, pos) => {
    if (emptyItemAt === -1 && node.type.name === "paragraph" && node.textContent === "- ") {
      emptyItemAt = pos + 1 + node.content.size;
    }
  });
  expect(emptyItemAt).toBeGreaterThan(0);
  await act(async () => {
    editor.commands.setTextSelection(emptyItemAt);
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", pasted);
    editor.view.dom.dispatchEvent(new ClipboardEvent("paste", { clipboardData, cancelable: true }));
  });
  expect(serializeEditorDoc(editor.state.doc).value).toBe(`- test\n- test\n${items}\n- test`);
});

it.each([
  ["1. a\n2. b\n   - c", "8. x\n9. a\n10. b\n    - c\n11. y\n    - z"],
  ["1. a\n2. b\n   - c\n3. d", "8. x\n9. a\n10. b\n    - c\n11. d\n12. y\n    - z"],
])("pastes %j into item 9 with nested items kept under item 10", async (pasted, expected) => {
  const value = "8. x\n9. \n10. y\n    - z";
  await using screen = await mountEditor(value);
  const { editor } = screen;
  const emptyItemAt = resolveComposerSourcePosition(serializeEditorDoc(editor.state.doc), {
    source: value.indexOf("9. ") + "9. ".length,
  }).document;
  await act(async () => {
    editor.commands.setTextSelection(emptyItemAt);
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", pasted);
    editor.view.dom.dispatchEvent(new ClipboardEvent("paste", { clipboardData, cancelable: true }));
  });
  expect(serializeEditorDoc(editor.state.doc).value).toBe(expected);
});

it.each([
  ["- verbose\n- -help\n- version", "-help", "-", "- verbose\n- --help\n- version"],
  ["1. Intro\n2. May", "May", "2026. ", "1. Intro\n2. 2026. May"],
])(
  "pastes one line at the start of a list item as text",
  async (initial, target, pasted, result) => {
    await using screen = await mountEditor(initial);
    const { editor } = screen;
    let at = -1;
    editor.state.doc.descendants((node, pos) => {
      if (at === -1 && node.type.name === "paragraph" && node.textContent.endsWith(target)) {
        at = pos + 1 + node.textContent.length - target.length;
      }
    });
    expect(at).toBeGreaterThan(0);
    await act(async () => {
      editor.commands.setTextSelection(at);
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", pasted);
      editor.view.dom.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, cancelable: true }),
      );
    });
    expect(serializeEditorDoc(editor.state.doc).value).toBe(result);
  },
);

// `|` marks the caret before and after the paste.
it.each([
  ["1. a| b\n2. c", "```ts\nx\n```", "1. a\n```ts\nx\n```\n| b\n\n2. c"],
  ["1. a\n2. |b\n3. c", "```ts\nx\n```", "1. a\n```ts\nx\n```\n2. |b\n3. c"],
  ["1.|", "```ts\nx\n```", "1.\n```ts\nx\n```\n|"],
  ["> a|\n> b", "```ts\nx\n```", "> a\n```ts\nx\n```\n|\n> b"],
  ["- a\n- |b", "```ts\nx\n```\n```ts\ny", "- a\n- ```ts\nx\n```\n```ts\ny|b"],
])("pastes into %j the code %j", async (marked, pasted, expected) => {
  const initial = marked.replace("|", "");
  await using screen = await mountEditor(initial);
  const { editor } = screen;
  await act(async () => {
    const map = serializeEditorDoc(editor.state.doc);
    editor.commands.setTextSelection(
      resolveComposerSourcePosition(map, { source: marked.indexOf("|") }).document,
    );
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", pasted);
    editor.view.dom.dispatchEvent(new ClipboardEvent("paste", { clipboardData, cancelable: true }));
  });
  const map = serializeEditorDoc(editor.state.doc);
  const caret = resolveComposerSourcePosition(map, {
    document: editor.state.selection.from,
  }).source;
  expect(`${map.value.slice(0, caret)}|${map.value.slice(caret)}`).toBe(expected);
  await act(async () => {
    editor.commands.undo();
  });
  expect(serializeEditorDoc(editor.state.doc).value).toBe(initial);
});

it("detects visual start and end edges for prompt history in a thread pop-out", async () => {
  const popoutWindow = window.open("about:blank", "", "popup,width=480,height=320");
  if (popoutWindow === null) throw new Error("expected pop-out window to open");
  using _popout = { [Symbol.dispose]: () => popoutWindow.close() };
  const editorRef = createRef<ComposerPromptEditorHandle>();
  const wrapped = "alpha beta gamma delta epsilon zeta eta theta";
  await using _screen = await render(
    createPortal(
      <OwnerWindowContext value={popoutWindow}>
        <div style={{ width: "120px", font: "14px/20px sans-serif" }}>
          <Composer value={wrapped} richTextEnabled={false} skills={[]} editorRef={editorRef} />
        </div>
      </OwnerWindowContext>,
      popoutWindow.document.body,
    ),
  );
  const editorDom = popoutWindow.document.querySelector<HTMLElement>('[contenteditable="true"]');
  if (editorDom === null) throw new Error("expected pop-out composer editor");

  await act(async () => {
    editorRef.current!.focusAt(0);
  });
  await vi.waitFor(() =>
    expect(editorDom.contains(popoutWindow.document.getSelection()?.anchorNode ?? null)).toBe(true),
  );
  expect(editorRef.current!.isCaretOnVisualEdge("start")).toBe(true);
  expect(editorRef.current!.isCaretOnVisualEdge("end")).toBe(false);

  await act(async () => {
    editorRef.current!.focusAtEnd();
  });
  await vi.waitFor(() => {
    expect(editorDom.contains(popoutWindow.document.getSelection()?.anchorNode ?? null)).toBe(true);
    expect(editorRef.current!.isCaretOnVisualEdge("start")).toBe(false);
    expect(editorRef.current!.isCaretOnVisualEdge("end")).toBe(true);
  });
});

describe("Backspace at the start of a nested item", () => {
  it.each([
    ["9. a\n   - y\n   - z", "9. a\n10. y\n    - z"],
    ["9. a\n   - x\n   - y\n   - z\n     - deep", "9. a\n   - x\n10. y\n    - z\n      - deep"],
  ])("keeps the items after it nested when it becomes item 10 in %j", async (value, expected) => {
    await using screen = await mountEditor(value);
    const { editor } = screen;
    const caret = resolveComposerSourcePosition(serializeEditorDoc(editor.state.doc), {
      source: value.indexOf("y"),
    }).document;
    await focusAt(editor, caret);
    await userEvent.keyboard("{Backspace}");
    await vi.waitFor(() => expect(serializeEditorDoc(editor.state.doc).value).toBe(expected));
  });

  it("keeps skill chips in the lifted item", async () => {
    const value = "9. a\n   - y $babysit\n   - z";
    await using screen = await mountEditor(value, true, [babysit]);
    const { editor } = screen;
    const caret = resolveComposerSourcePosition(serializeEditorDoc(editor.state.doc), {
      source: value.indexOf("y"),
    }).document;
    await focusAt(editor, caret);
    await userEvent.keyboard("{Backspace}");
    expect(serializeEditorDoc(editor.state.doc).value).toBe("9. a\n10. y $babysit\n    - z");
    expect(editor.state.doc.textContent).not.toContain("$babysit");
  });
});

it("moves the caret to the line start and end with Home and End in a thread pop-out", async () => {
  const popoutWindow = window.open("about:blank", "", "popup,width=480,height=320");
  if (popoutWindow === null) throw new Error("expected pop-out window to open");
  using _popout = { [Symbol.dispose]: () => popoutWindow.close() };
  using _platform = vi.spyOn(popoutWindow.navigator, "platform", "get").mockReturnValue("MacIntel");
  const editorRef = createRef<ComposerPromptEditorHandle>();
  await using _screen = await render(
    createPortal(
      <OwnerWindowContext value={popoutWindow}>
        <Composer value="alpha beta" richTextEnabled={false} skills={[]} editorRef={editorRef} />
      </OwnerWindowContext>,
      popoutWindow.document.body,
    ),
  );
  await act(async () => {
    editorRef.current!.focusAt(5);
  });
  const press = (key: string) =>
    act(async () => {
      const PopoutKeyboardEvent = (popoutWindow as typeof window).KeyboardEvent;
      popoutWindow.document.activeElement?.dispatchEvent(
        new PopoutKeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
      );
    });

  await press("Home");
  expect(editorRef.current!.readSelectionRange()).toEqual({ start: 0, end: 0 });
  await press("End");
  expect(editorRef.current!.readSelectionRange()).toEqual({ start: 10, end: 10 });
});

it("applies a cursor-only update to a focused composer in a thread pop-out", async () => {
  const popoutWindow = window.open("about:blank", "", "popup,width=480,height=320");
  if (popoutWindow === null) throw new Error("expected pop-out window to open");
  using _popout = { [Symbol.dispose]: () => popoutWindow.close() };
  const editorRef = createRef<ComposerPromptEditorHandle>();
  const popoutComposer = (cursor: number) =>
    createPortal(
      <OwnerWindowContext value={popoutWindow}>
        <ComposerPromptEditor
          editorRef={editorRef}
          value="alpha beta"
          cursor={cursor}
          richTextEnabled={false}
          contextRecords={new Map()}
          skills={[]}
          disabled={false}
          placeholder=""
          onChange={() => {}}
          onPaste={() => {}}
          onCommandKeyDown={() => false}
        />
      </OwnerWindowContext>,
      popoutWindow.document.body,
    );
  await using screen = await render(popoutComposer(10));
  await act(async () => {
    editorRef.current!.focusAt(10);
  });
  await vi.waitFor(() =>
    expect(popoutWindow.document.activeElement?.getAttribute("contenteditable")).toBe("true"),
  );

  await screen.rerender(popoutComposer(3));

  expect(editorRef.current!.readSelectionRange()).toEqual({ start: 3, end: 3 });
});

it.each([
  ["", "{Meta>}{ArrowRight}{/Meta}", true],
  [" xyz", "{Meta>}{ArrowRight}{/Meta}", true],
  [" xyz", "{Shift>}{Meta>}{ArrowRight}{/Meta}{/Shift}", false],
])(
  "reaches the line end from before a leading citation chip (after: %j, keys: %s)",
  async (after, keys, collapsed) => {
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    const citation = serializeAssistantCitation({
      version: 1,
      environmentId: EnvironmentId.make("environment"),
      threadId: ThreadId.make("thread"),
      messageId: MessageId.make("source"),
      text: "hello",
      start: 0,
      end: 5,
      prefix: "",
      suffix: "",
    });
    await using screen = await mountEditor(`${citation}${after}`);
    const { editor } = screen;
    await focusAt(editor, 1);
    await userEvent.keyboard(keys);
    const end = TextSelection.atEnd(editor.state.doc).to;
    expect(editor.state.selection.head).toBe(end);
    expect(editor.state.selection.anchor).toBe(collapsed ? end : 1);
  },
);

it("focuses the composer while a voice typing edit is still unread", async () => {
  const editorRef = createRef<ComposerPromptEditorHandle>();
  await using screen = await render(
    <Composer value="hello send" richTextEnabled skills={[]} editorRef={editorRef} />,
  );
  const editor = editorIn(screen.container);
  await act(async () => editorRef.current!.focusAtEnd());
  const text = editor.view.dom.querySelector("p")!.firstChild!;

  await act(async () => {
    window.getSelection()!.setBaseAndExtent(text, 5, text, 10);
    // Voice typing takes a spoken command back out; ProseMirror reads the DOM only after this task.
    document.execCommand("delete");
    editorRef.current!.focusAtEnd();
  });

  await vi.waitFor(() => expect(editor.state.doc.textContent).toBe("hello"));
});
