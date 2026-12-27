import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import type { Editor } from "@tiptap/core";
import { createRef, useState } from "react";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../test/render";
import { composerLivePreviewKey } from "~/lastcodeComposerLivePreviewTiptap";
import { isMacPlatform } from "~/lib/utils";
import {
  ComposerPromptEditorTiptap,
  type ComposerPromptEditorHandle,
  type ComposerPromptEditorProps,
} from "./ComposerPromptEditorTiptap";

// Source editing uses the fence decoration, but the picker mounts in its own React root.
vi.mock(import("./chat/ComposerCodeBlockLanguagePicker"), () => ({
  ComposerCodeBlockLanguagePicker: () => <span hidden />,
}));

async function setup() {
  let lastSuppressTrigger: boolean | undefined;
  const editorRef = createRef<ComposerPromptEditorHandle>();
  const screen = await render(null);
  function Composer({
    source,
    preview = true,
    onCommandKeyDown = () => false,
  }: {
    source: string;
    preview?: boolean;
    onCommandKeyDown?: ComposerPromptEditorProps["onCommandKeyDown"];
  }) {
    const [prompt, setPrompt] = useState({ value: source, cursor: source.length });
    return (
      <ComposerPromptEditorTiptap
        editorRef={editorRef}
        value={prompt.value}
        cursor={prompt.cursor}
        richTextEnabled={preview}
        contextRecords={new Map()}
        skills={[{ name: "review", path: "/skills/review/SKILL.md", enabled: true }]}
        disabled={false}
        placeholder=""
        onChange={(nextValue, _cursor, sourceCursor, suppressTrigger) => {
          lastSuppressTrigger = suppressTrigger;
          setPrompt({ value: nextValue, cursor: sourceCursor });
        }}
        onCommandKeyDown={onCommandKeyDown}
        onPaste={() => {}}
      />
    );
  }

  function editor() {
    const element = screen.container.querySelector<HTMLElement & { editor: Editor }>(".tiptap");
    if (!element) throw new Error("Composer did not mount");
    return element.editor;
  }

  function paste(text: string) {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", text);
    const event = new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true });
    return !editor().view.dom.dispatchEvent(event);
  }

  return {
    Composer,
    rerender: screen.rerender,
    editorRef,
    editor,
    paste,
    get lastSuppressTrigger() {
      return lastSuppressTrigger;
    },
    [Symbol.asyncDispose]: () => screen[Symbol.asyncDispose](),
  };
}

it.each([false, true])(
  "makes existing chips editable when a fence is typed around them with preview %s",
  async (preview) => {
    await using fixture = await setup();
    const { Composer, rerender, editorRef, editor } = fixture;

    const outside = "[outside.ts](src/outside.ts)\n";
    const citation = serializeAssistantCitation({
      version: 1,
      environmentId: EnvironmentId.make("test-environment"),
      threadId: ThreadId.make("test-thread"),
      messageId: MessageId.make("test-message"),
      text: "quoted text",
      start: 0,
      end: 11,
      prefix: "",
      suffix: "",
    });
    const body = `[example.ts](src/example.ts) $review [Trace](t3-context://v1/terminal/trace-1) ${citation}`;
    const source = outside + "\n" + body + "\n";
    await rerender(<Composer source={source} preview={preview} />);
    const atoms = () => {
      const names: string[] = [];
      editor().state.doc.descendants((node) => {
        if (node.isAtom && !node.isText) names.push(node.type.name);
      });
      return names;
    };
    expect(atoms()).toEqual([
      "composer-mention",
      "composer-mention",
      "composer-skill",
      "composer-context-reference",
      "composer-citation",
    ]);
    await act(async () => editorRef.current?.focusAt(outside.length));
    for (const character of "```text") {
      await act(async () => {
        editor().view.dispatch(editor().state.tr.insertText(character));
      });
    }
    const openFence = outside + "```text\n" + body + "\n";
    expect(editorRef.current?.readSnapshot()).toMatchObject({
      value: openFence,
      expandedCursor: outside.length + 7,
    });
    expect(atoms()).toEqual(["composer-mention"]);
    await act(async () => {
      expect(editor().commands.undo()).toBe(true);
    });
    expect(editorRef.current?.readSnapshot().value).toBe(source);
    expect(atoms()).toHaveLength(5);
    await act(async () => {
      expect(editor().commands.redo()).toBe(true);
    });
    expect(editorRef.current?.readSnapshot().value).toBe(openFence);
    expect(atoms()).toEqual(["composer-mention"]);
    await act(async () => editorRef.current?.focusAt(openFence.length));
    for (const character of "```") {
      await act(async () => {
        editor().view.dispatch(editor().state.tr.insertText(character));
      });
    }
    const fenced = openFence + "```";
    expect(editorRef.current?.readSnapshot().value).toBe(fenced);
    const offset = fenced.indexOf("example") + 3;
    await act(async () => editorRef.current?.focusAt(offset));
    expect(editorRef.current?.readSnapshot().expandedCursor).toBe(offset);
    await act(async () => {
      editor().view.dispatch(editor().state.tr.insertText("X"));
    });
    expect(editorRef.current?.readSnapshot().value).toBe(
      fenced.slice(0, offset) + "X" + fenced.slice(offset),
    );
    await act(async () => {
      expect(editor().commands.undo()).toBe(true);
    });
    expect(editorRef.current?.readSnapshot().value).toBe(fenced);
    expect(atoms()).toEqual(["composer-mention"]);
  },
);

it.each([
  { preview: false, composing: false },
  { preview: true, composing: false },
  { preview: false, composing: true },
  { preview: true, composing: true },
])(
  "suppresses fenced suggestions with preview $preview and composing $composing",
  async ({ preview, composing }) => {
    await using fixture = await setup();
    const { Composer, rerender, editorRef, editor } = fixture;

    const source = "```text\n\n```\n";
    await rerender(<Composer source={source} preview={preview} />);
    await act(async () => editorRef.current?.focusAt(source.indexOf("\n") + 1));
    await act(async () => {
      if (composing) {
        editor().view.dispatch(
          editor().state.tr.setMeta(composerLivePreviewKey, { composing: true }),
        );
      }
      editor().view.dispatch(editor().state.tr.insertText("@foobar"));
    });
    expect(fixture.lastSuppressTrigger).toBe(true);
    const changed = editorRef.current!.readSnapshot().value;
    await act(async () => editorRef.current?.focusAt(changed.length));
    await act(async () => {
      editor().view.dispatch(editor().state.tr.insertText("@foo"));
    });
    expect(fixture.lastSuppressTrigger).toBe(false);
  },
);

it.each([false, true])(
  "keeps fence paste literal with preview %s and restores source positions inside token-looking text",
  async (preview) => {
    await using fixture = await setup();
    const { Composer, rerender, editorRef, editor, paste } = fixture;

    const source = "```text\n[example.ts](src/example.ts)\n```";
    await rerender(<Composer source={source} preview={preview} />);
    const offset = source.indexOf("example") + 3;
    await act(async () => editorRef.current?.focusAt(offset));
    expect(editorRef.current?.readSnapshot().expandedCursor).toBe(offset);
    await act(async () => {
      expect(paste("**a**\n[pasted.ts](src/pasted.ts)")).toBe(true);
    });
    expect(editorRef.current?.readSnapshot().value).toBe(
      source.slice(0, offset) + "**a**\n[pasted.ts](src/pasted.ts)" + source.slice(offset),
    );
    expect(editor().state.doc.textContent).toContain("[exa**a**");
    const atoms: string[] = [];
    editor().state.doc.descendants((node) => {
      if (node.isAtom && !node.isText) atoms.push(node.type.name);
    });
    expect(atoms).toEqual([]);
    expect(editorRef.current?.readSnapshot().expandedCursor).toBe(
      offset + "**a**\n[pasted.ts](src/pasted.ts)".length,
    );
    await act(async () => {
      expect(editor().commands.undo()).toBe(true);
    });
    expect(editorRef.current?.readSnapshot().value).toBe(source);
  },
);

it.each([false, true])("pastes a complete literal fence with preview %s", async (preview) => {
  await using fixture = await setup();
  const { Composer, rerender, editorRef, editor, paste } = fixture;

  const source = "```text\n[example.ts](src/example.ts)\n```";
  await rerender(<Composer source="" preview={preview} />);
  await act(async () => {
    expect(paste(source)).toBe(true);
  });
  expect(editorRef.current?.readSnapshot().value).toBe(source);
  const atoms: string[] = [];
  editor().state.doc.descendants((node) => {
    if (node.isAtom && !node.isText) atoms.push(node.type.name);
  });
  expect(atoms).toEqual([]);
  expect(editorRef.current?.readSnapshot().expandedCursor).toBe(source.length);
  await act(async () => {
    expect(editor().commands.undo()).toBe(true);
  });
  expect(editorRef.current?.readSnapshot().value).toBe("");
});

it("preserves real chips and context references when copying source through the wrapper", async () => {
  await using fixture = await setup();
  const { Composer, rerender, editorRef, editor } = fixture;

  const source = "**see** [example.ts](src/example.ts) [Trace](t3-context://v1/terminal/trace-1)";
  await rerender(<Composer source={source} />);
  const nodeNames: string[] = [];
  editor().state.doc.descendants((node) => {
    nodeNames.push(node.type.name);
  });
  expect(nodeNames).toContain("composer-mention");
  expect(nodeNames).toContain("composer-context-reference");
  expect(editorRef.current?.readSnapshot().contextIds).toEqual(["trace-1"]);
  await act(async () => {
    editor().commands.selectAll();
  });
  const clipboardData = new DataTransfer();
  const event = new ClipboardEvent("copy", { clipboardData, bubbles: true, cancelable: true });
  await act(async () => {
    editor().view.dom.dispatchEvent(event);
  });
  expect(clipboardData.getData("text/plain")).toBe(source);
});

it("retains the editor and its paste undo step when preview is toggled", async () => {
  await using fixture = await setup();
  const { Composer, rerender, editorRef, editor, paste } = fixture;

  await rerender(<Composer source="before " />);
  const mounted = editor();
  await act(async () => {
    expect(paste("**after**")).toBe(true);
  });
  expect(editorRef.current?.readSnapshot().value).toBe("before **after**");
  await rerender(<Composer source="before " preview={false} />);
  expect(editor()).toBe(mounted);
  await act(async () => {
    expect(editor().commands.undo()).toBe(true);
  });
  expect(editorRef.current?.readSnapshot().value).toBe("before ");
});

it("keeps fenced tokens literal across a preview toggle without losing source selection or undo", async () => {
  await using fixture = await setup();
  const { Composer, rerender, editorRef, editor } = fixture;

  const outside = "[outside.ts](src/outside.ts)";
  const source = `${outside}\n\`\`\`text\n[example.ts](src/example.ts)\n\`\`\``;
  await rerender(<Composer source={source} preview={false} />);
  const mounted = editor();
  const atomSources = () => {
    const sources: string[] = [];
    editor().state.doc.descendants((node) => {
      if (node.isAtom && !node.isText) sources.push(node.attrs.source);
    });
    return sources;
  };
  expect(atomSources()).toEqual([outside]);
  const offset = source.indexOf("example") + 3;
  await act(async () => editorRef.current?.focusAt(offset));
  expect(editorRef.current?.readSnapshot().expandedCursor).toBe(offset);
  await act(async () => {
    editor().view.dispatch(editor().state.tr.insertText("X"));
  });
  const editedSource = source.slice(0, offset) + "X" + source.slice(offset);
  expect(editorRef.current?.readSnapshot().value).toBe(editedSource);

  await rerender(<Composer source={source} preview />);
  expect(editor()).toBe(mounted);
  expect(atomSources()).toEqual([outside]);
  expect(editorRef.current?.readSnapshot()).toMatchObject({
    value: editedSource,
    expandedCursor: offset + 1,
  });
  await act(async () => {
    expect(editor().commands.undo()).toBe(true);
  });
  expect(editorRef.current?.readSnapshot().value).toBe(source);
  expect(atomSources()).toEqual([outside]);
});

it("normalizes HTML clipboard breaks through the active source editor", async () => {
  await using fixture = await setup();
  const { Composer, rerender, editorRef, editor } = fixture;

  await rerender(<Composer source="" />);
  await act(async () => {
    expect(
      editor().view.pasteHTML(
        "<p>first<br>second</p>",
        new Event("paste", { cancelable: true }) as ClipboardEvent,
      ),
    ).toBe(true);
  });
  expect(editorRef.current?.readSnapshot().value).toBe("first\nsecond");
});

it("formats source as one undo step through the editor keyboard handler", async () => {
  await using fixture = await setup();
  const { Composer, rerender, editorRef, editor } = fixture;

  await rerender(<Composer source="word" />);
  await act(async () => {
    editor().commands.setTextSelection({ from: 1, to: 5 });
  });
  const event = new KeyboardEvent("keydown", {
    key: "b",
    ...(isMacPlatform(navigator.platform) ? { metaKey: true } : { ctrlKey: true }),
    cancelable: true,
  });
  await act(async () => {
    expect(
      editor().view.someProp("handleKeyDown", (handler) => handler(editor().view, event)),
    ).toBe(true);
  });
  expect(editorRef.current?.readSnapshot().value).toBe("**word**");
  await act(async () => {
    expect(editor().commands.undo()).toBe(true);
  });
  expect(editorRef.current?.readSnapshot().value).toBe("word");
});

it.each([
  { prefix: "3. ", next: "4. " },
  { prefix: "- [x] ", next: "- [ ] " },
  { prefix: "> ", next: "> " },
])("preserves bold when Enter continues $prefix in the source editor", async ({ prefix, next }) => {
  await using fixture = await setup();
  const { Composer, editor, editorRef, rerender } = fixture;
  const source = `${prefix}**bold** after`;
  await rerender(<Composer source={source} />);
  await act(async () => editorRef.current?.focusAt(prefix.length + 4));
  await act(async () => {
    const event = new KeyboardEvent("keydown", { key: "Enter", cancelable: true });
    expect(
      editor().view.someProp("handleKeyDown", (handler) => handler(editor().view, event)),
    ).toBe(true);
  });
  expect(editorRef.current?.readSnapshot().value).toBe(`${prefix}**bo**\n${next}**ld** after`);
  expect(editorRef.current?.readSnapshot().expandedCursor).toBe(
    `${prefix}**bo**\n${next}**`.length,
  );
});

it("hands modified Enter to the composer without splitting the source", async () => {
  await using fixture = await setup();
  const { Composer, editor, editorRef, rerender } = fixture;
  const source = "3. **bold** after";
  const onCommandKeyDown = vi.fn(() => true);
  await rerender(<Composer source={source} onCommandKeyDown={onCommandKeyDown} />);
  await act(async () => editorRef.current?.focusAt("3. **bo".length));
  const event = new KeyboardEvent("keydown", {
    key: "Enter",
    ...(isMacPlatform(navigator.platform) ? { metaKey: true } : { ctrlKey: true }),
    cancelable: true,
  });
  await act(async () => {
    expect(
      editor().view.someProp("handleKeyDown", (handler) => handler(editor().view, event)),
    ).toBe(true);
  });
  expect(onCommandKeyDown).toHaveBeenCalledExactlyOnceWith("Enter", event);
  expect(editorRef.current?.readSnapshot().value).toBe(source);
});
