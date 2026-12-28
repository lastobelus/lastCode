import "./composer-markdown-math";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import { serializeComposerFileLink } from "@t3tools/shared/composerTrigger";
import { Schema } from "@tiptap/pm/model";
import { splitPromptIntoComposerSegments } from "@t3tools/client-runtime/composer-editor/mentions";
import {
  buildDocJson as sourceBuildDocJson,
  expandedMarkdownToFlat as sourceExpandedMarkdownToFlat,
  flatToMarkdown as sourceFlatToMarkdown,
  flatToPm as sourceFlatToPm,
  pmToFlat as sourcePmToFlat,
  serializeEditorDoc as sourceSerializeEditorDoc,
  serializeSelection as sourceSerializeSelection,
  skillChipReplacements as sourceSkillChipReplacements,
} from "./lastcodeComposerSourceDoc";
import { Editor, getSchemaByResolvedExtensions, Node, resolveExtensions } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { TaskList } from "@tiptap/extension-task-list";
import { history, redo, undo, undoDepth } from "@tiptap/pm/history";
import { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { EditorState, TextSelection } from "@tiptap/pm/state";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { collectComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { insertInlineContextReference } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import { collapseExpandedComposerCursor, pastedPathQueryLength } from "./composer-logic";

import {
  buildDocJson,
  buildTiptapContent,
  caretTakesMarksBefore,
  ComposerBlockExtensions,
  ComposerCodeBlockExtension,
  ComposerListExtensions,
  ComposerBoldExtension,
  ComposerCodeExtension,
  ComposerItalicExtension,
  ComposerStrikeExtension,
  ComposerTaskItemExtension,
  flatToMarkdown,
  flatToPm,
  markdownToFlat,
  pmToFlat,
  serializeEditorDoc,
  serializeSelection,
  skillChipReplacements,
  stepCaretAcrossStyledEdge,
  surroundSelectionWithMark,
} from "@t3tools/client-runtime/composer-editor/rich-text-doc";

function stubAtom(name: string, attrs: Record<string, { default: unknown }>) {
  return Node.create({
    name,
    group: "inline",
    inline: true,
    atom: true,
    addAttributes: () => attrs,
  });
}

const schema = getSchemaByResolvedExtensions(
  resolveExtensions([
    StarterKit.configure({
      blockquote: false,
      bulletList: false,
      codeBlock: false,
      heading: false,
      horizontalRule: false,
      listItem: false,
      orderedList: false,
      dropcursor: false,
      gapcursor: false,
      trailingNode: false,
      code: false,
    }),
    ComposerCodeExtension,
    stubAtom("composer-mention", { path: { default: "" }, source: { default: "" } }),
    stubAtom("composer-skill", {
      skillName: { default: "" },
      skillLabel: { default: "" },
      skillDescription: { default: null },
    }),
    stubAtom("composer-model", {
      instanceId: { default: "" },
      model: { default: "" },
      source: { default: "" },
    }),
    stubAtom("composer-citation", {
      citation: { default: null },
      source: { default: "" },
      citeKey: { default: "" },
    }),
    stubAtom("composer-context-reference", {
      kind: { default: "" },
      contextId: { default: "" },
      label: { default: "" },
      source: { default: "" },
    }),
    TaskList,
    ComposerTaskItemExtension,
    ComposerCodeBlockExtension,
    ...ComposerListExtensions,
    ...ComposerBlockExtensions,
  ]),
);

function roundTrip(value: string) {
  const json = buildDocJson(value, (name) => ({ label: name, description: null }));
  const doc = ProseMirrorNode.fromJSON(schema, json);
  // `insertContent` validates every node against the schema; `fromJSON` does not.
  doc.check();
  return serializeEditorDoc(doc);
}

describe("editable math source", () => {
  it.each(["Area $x_i^2$ after"])("keeps TeX editable and round trips its source: %s", (source) => {
    const map = roundTrip(source);
    expect(map.value).toBe(source);
    expect(map.runs.some((run) => run.nodeName === "composer-math")).toBe(false);
    const doc = schema.nodeFromJSON(
      buildDocJson(source, (name) => ({ label: name, description: null })),
    );
    expect(serializeSelection(doc, 1, doc.content.size - 1)).toBe(source);
  });
});

// Plain mode: the same engine with the mark extensions off. Markers stay
// literal characters and task lines stay paragraphs.
const plainSchema = getSchemaByResolvedExtensions(
  resolveExtensions([
    StarterKit.configure({
      blockquote: false,
      bulletList: false,
      codeBlock: false,
      heading: false,
      horizontalRule: false,
      listItem: false,
      orderedList: false,
      dropcursor: false,
      gapcursor: false,
      trailingNode: false,
      bold: false,
      italic: false,
      strike: false,
      code: false,
    }),
    stubAtom("composer-mention", { path: { default: "" }, source: { default: "" } }),
    stubAtom("composer-skill", {
      skillName: { default: "" },
      skillLabel: { default: "" },
      skillDescription: { default: null },
    }),
    stubAtom("composer-model", {
      instanceId: { default: "" },
      model: { default: "" },
      source: { default: "" },
    }),
    stubAtom("composer-citation", {
      citation: { default: null },
      source: { default: "" },
      citeKey: { default: "" },
    }),
    stubAtom("composer-context-reference", {
      kind: { default: "" },
      contextId: { default: "" },
      label: { default: "" },
      source: { default: "" },
    }),
    TaskList,
    ComposerTaskItemExtension,
  ]),
);

function roundTripPlain(value: string) {
  const json = buildDocJson(value, (name) => ({ label: name, description: null }), {
    styling: false,
  });
  const doc = ProseMirrorNode.fromJSON(plainSchema, json);
  return serializeEditorDoc(doc);
}

describe("literal editor answers", () => {
  const makeDoc = (value: string) =>
    ProseMirrorNode.fromJSON(
      plainSchema,
      buildDocJson(value, (name) => ({ label: name, description: null }), {
        literalText: true,
      }),
    );

  it.each(["  - [X] done\n\n**keep** €my-skill @README.md  \n"])(
    "preserves the complete answer through selection and serialization",
    (value) => {
      const doc = makeDoc(value);
      doc.check();
      const serialized = serializeEditorDoc(doc);
      expect(serialized.value).toBe(value);
      expect(serialized.contextIds).toEqual([]);
      expect(serializeSelection(doc, 1, doc.content.size - 1)).toBe(value);
      for (let offset = 0; offset <= value.length; offset += 1) {
        expect(
          collapseExpandedComposerCursor(value, flatToMarkdown(serialized, offset), true),
        ).toBe(offset);
      }
    },
  );
});

describe("composer rich text document model", () => {
  it("maps cursors from the serialized doc's own context references", () => {
    const chip = (id: string) => `[${id}](t3-context://v1/thread/${id})`;
    const source = [
      `Intro ${chip("a")} @src/a.ts $skill`,
      "```ts",
      `const link = "${chip("in-fence")}";`,
      "```",
      `Between ${chip("b")} ${chip("a")} [${chip("c")}]`,
      "~~~",
      "still code",
      "~~~",
      `After ${chip("d")}`,
      "```",
      `unfinished ${chip("e")}`,
    ].join("\n");
    const doc = ProseMirrorNode.fromJSON(
      schema,
      buildDocJson(source, (name) => ({ label: name, description: null })),
    );
    const map = serializeEditorDoc(doc);
    expect(map.contextReferences).toEqual(collectComposerContextReferences(map.value));
    expect(map.contextIds).toEqual(["a", "b", "c", "d", "e"]);
    for (let offset = 0; offset <= map.value.length; offset += 1) {
      expect(collapseExpandedComposerCursor(map.value, offset, false, map.contextReferences)).toBe(
        collapseExpandedComposerCursor(map.value, offset),
      );
    }
  });

  it("rebases reused marked runs and chips when editing preceding text", () => {
    const source = "First line\n> **review** $check and *iterative* notes\n\nNext line";
    const docFrom = (value: string) =>
      ProseMirrorNode.fromJSON(
        schema,
        buildDocJson(value, (name) => ({ label: name, description: null })),
      );
    const doc = docFrom(source);
    serializeEditorDoc(doc);
    const editor = EditorState.create({ schema, doc });
    const changed = editor.apply(editor.tr.insertText("Extra ", 1)).doc;
    expect(changed.child(1)).toBe(doc.child(1));
    expect(serializeEditorDoc(changed)).toEqual(serializeEditorDoc(docFrom("Extra " + source)));
  });

  it("rebuilds every skill chip when one sits inside italic or strikethrough", () => {
    for (const value of [
      "Plain $review ok, italic *$review is new*, strike $review end",
      "Plain $review ok, italic $review is new, strike ~~$review~~ end",
    ]) {
      const map = roundTrip(value);
      expect(map.value).toBe(value);
      expect(map.runs.filter((run) => run.nodeName === "composer-skill")).toHaveLength(3);
    }
  });

  it.each(["€"])("canonicalizes %s skill aliases while preserving amounts", (prefix) => {
    const value = `Use ${prefix}my-skill for ${prefix}20 please`;
    const expected = `Use $my-skill for ${prefix}20 please`;
    expect(roundTrip(value).value).toBe(expected);
    expect(roundTripPlain(value).value).toBe(expected);
  });

  it.each([
    "plain text",
    "hello **bold** world",
    "a *italic* word and `code` here",
    "struck ~~out~~ now",
    "**a `code` c**",
    "line one\nline two",
    "trailing newline\n",
    "1. foo\n2. asdf\n",
    "- [x] done\n- [ ] next",
    "- [ ] parent\n  - [ ] child\n  - [ ] sibling\n- [ ] uncle",
    "para\n- [ ] task\n\npara",
    '@"docs/My File.md" and $my-skill please',
    "snake_case stays literal",
    "@@ -20,3 +20,3 @@\n function cn() {\n-  return a;\n+  return b;\n }",
    "**bold** then @README.md then *italic*",
  ])("round-trips %s through a real ProseMirror document", (value) => {
    expect(roundTrip(value).value).toBe(value);
  });

  it.each(["text\n\n", "para\n- [ ] task\npara", "**before @README.md after**"])(
    "maps editable positions in %s",
    (value) => {
      const doc = ProseMirrorNode.fromJSON(
        schema,
        buildDocJson(value, (name) => ({ label: name, description: null })),
      );
      const map = serializeEditorDoc(doc);
      for (let flat = 0; flat <= map.docLength; flat += 1) {
        const position = flatToPm(map, flat);
        expect(doc.resolve(position).parent.isTextblock).toBe(true);
        expect(pmToFlat(map, position)).toBe(flat);
        expect(markdownToFlat(map, flatToMarkdown(map, flat))).toBe(flat);
      }
    },
  );

  it.each([
    { parts: [{ text: "hello ", marks: ["bold"] }], expected: "**hello** " },
    { parts: [{ text: " hello ", marks: ["code"] }], expected: "` hello `" },
  ])("keeps boundary whitespace outside emphasis in $expected", ({ parts, expected }) => {
    const doc = schema.node("doc", null, [
      schema.node(
        "paragraph",
        null,
        parts.map(({ text, marks }) =>
          schema.text(
            text,
            marks.map((name) => schema.mark(name)),
          ),
        ),
      ),
    ]);
    const map = serializeEditorDoc(doc);
    expect(map.value).toBe(expected);
    const rebuilt = ProseMirrorNode.fromJSON(
      schema,
      buildDocJson(map.value, (name) => ({ label: name, description: null })),
    );
    expect(rebuilt.textContent).toBe(doc.textContent);
    expect(serializeEditorDoc(rebuilt).value).toBe(map.value);
    for (let flat = 0; flat <= map.docLength; flat += 1) {
      expect(pmToFlat(map, flatToPm(map, flat))).toBe(flat);
      expect(markdownToFlat(map, flatToMarkdown(map, flat))).toBe(flat);
      if (flat < map.docLength && !/\s/.test(doc.textContent[flat]!)) {
        expect(rebuilt.resolve(flat + 1).nodeAfter!.marks.map((mark) => mark.type.name)).toEqual(
          doc.resolve(flat + 1).nodeAfter!.marks.map((mark) => mark.type.name),
        );
      }
    }
  });

  it.each([
    "hello **bold** stays literal",
    "- [ ] stays a paragraph",
    "**bold** then @README.md then *italic*",
  ])("round-trips %s byte-identically in plain mode", (value) => {
    expect(roundTripPlain(value).value).toBe(value);
  });

  it.each([
    "- one\n- two",
    "* star\n* star two",
    "1. first\n2. second",
    "3. starts at three\n4. four",
    "- parent\n  - child\n  - sibling\n- uncle",
    "1. ordered\n   - bullet child\n2. next",
    "- [ ] task\n- bullet after",
    "para\n- item\n\npara",
    "para\n\n\n2. after an extra blank",
    "- item\n\n- after a blank",
    "- item one\n```ts\ncode\n```\n- item two",
  ])("round-trips the list %s through a real ProseMirror document", (value) => {
    expect(roundTrip(value).value).toBe(value);
  });

  it("keeps a ten-digit number at line start as a paragraph, not an ordered list", () => {
    const json = buildDocJson("1234567890. call me", () => null);
    expect(json.content?.[0]?.type).toBe("paragraph");
  });

  it.each([
    "> line one\n> line two",
    "> **bold** and @README.md inside",
    "before\n> quoted",
    "> quoted\n\ncomment",
  ])("round-trips the quote %s through a real ProseMirror document", (value) => {
    expect(roundTrip(value).value).toBe(value);
  });

  describe("a paragraph after a quote", () => {
    const paragraph = (text?: string) => ({
      type: "paragraph",
      ...(text ? { content: [{ type: "text", text }] } : {}),
    });
    const quote = (...lines: string[]) => ({
      type: "blockquote",
      attrs: { prefix: "> " },
      content: lines.map((line) => paragraph(line)),
    });
    const serialize = (...content: object[]) => {
      const doc = ProseMirrorNode.fromJSON(schema, { type: "doc", content });
      doc.check();
      return { doc, map: serializeEditorDoc(doc) };
    };

    it("is written after a blank line, or Markdown folds it into the quote", () => {
      expect(serialize(quote("quoted"), paragraph("Comment to it")).map.value).toBe(
        "> quoted\n\nComment to it",
      );
      expect(serialize(quote("a", "b"), paragraph("comment")).map.value).toBe(
        "> a\n> b\n\ncomment",
      );
    });

    it("keeps every offset mapped through the blank line", () => {
      const { doc, map } = serialize(quote("quoted"), paragraph("Comment"));
      for (let flat = 0; flat <= map.docLength; flat += 1) {
        expect(markdownToFlat(map, flatToMarkdown(map, flat))).toBe(flat);
      }
      // The caret on the end of the quote stays on it, and the blank line is
      // not a place to type: it clamps to the start of the comment.
      expect(flatToMarkdown(map, "quoted".length)).toBe("> quoted".length);
      expect(markdownToFlat(map, "> quoted\n".length)).toBe("quoted".length + 1);
      expect(flatToMarkdown(map, "quoted".length + 1)).toBe("> quoted\n\n".length);
      expect(flatToPm(map, "quoted".length + 1)).toBe(doc.child(0).nodeSize + 1);
    });
  });

  it("resumes Markdown list separation immediately after a unified diff hunk", () => {
    const hunk = "@@ -1 +1 @@\n-  before\n+  after";
    expect(roundTrip(hunk + "\n- item\nprose").value).toBe(hunk + "\n- item\n\nprose");
  });

  describe("a paragraph after a list", () => {
    const skillLabelFor = (name: string) => ({ label: name, description: null });
    it.each([
      ["a numbered list", "1. a\n2. b\n3. c", 0],
      ["a task list", "- [ ] a", 0],
    ])(
      "is written after a blank line after %s, or Markdown folds it into the last item",
      (_kind, list, emptyLines) => {
        const listJson = buildDocJson(list, skillLabelFor);
        const doc = ProseMirrorNode.fromJSON(schema, {
          type: "doc",
          content: [
            ...listJson.content,
            ...Array.from({ length: emptyLines }, () => ({ type: "paragraph" })),
            { type: "paragraph", content: [{ type: "text", text: "d" }] },
          ],
        });
        doc.check();
        expect(doc.childCount).toBe(2 + emptyLines);
        const { value } = serializeEditorDoc(doc);
        expect(value).toBe(`${list}\n\n${"\n".repeat(emptyLines)}d`);
        const reopened = ProseMirrorNode.fromJSON(schema, buildDocJson(value, skillLabelFor));
        expect(reopened.toJSON()).toEqual(doc.toJSON());
      },
    );
  });

  it.each(["---", "text\n***\nmore"])(
    "round-trips the rule %s through a real ProseMirror document",
    (value) => {
      expect(roundTrip(value).value).toBe(value);
    },
  );

  it("keeps a rule when a chip is inserted on the empty line below it", () => {
    const skillLabelFor = (name: string) => ({ label: name, description: null });
    const doc = ProseMirrorNode.fromJSON(schema, buildDocJson("---", skillLabelFor));
    const map = serializeEditorDoc(doc);
    const caret = flatToMarkdown(map, pmToFlat(map, TextSelection.atEnd(doc).from));
    const { prompt } = insertInlineContextReference(map.value, caret, {
      kind: "image",
      contextId: "image_1",
      label: "shot.png",
    });
    const blocks = buildDocJson(prompt, skillLabelFor).content.map((node) => node.type);
    expect(blocks).toEqual(["horizontalRule", "paragraph"]);
  });

  it.each([
    "# Heading",
    "#1234 is a pull request, not a heading",
    "text\n# Heading\ntext",
    "# Heading\n- item\n> quote\n---",
  ])("round-trips the heading %s through a real ProseMirror document", (value) => {
    expect(roundTrip(value).value).toBe(value);
  });

  it.each([
    "```ts\nconst a = 1;\n```",
    "before\n```ts\nconst a = 1;\n```\nafter",
    "```ts\n  indented\n    deeper\n```",
    "~~~py\ncode\n~~~",
    "````\n```\n````",
    "```ts\ncode without a closing fence",
    "```ts\n**not bold** and @README.md stay literal\n```",
  ])("round-trips the fenced block %s", (value) => {
    expect(roundTrip(value).value).toBe(value);
  });

  it("builds math fences as code blocks", () => {
    const value = "before\n```math\nx + y\n```\n\n~~~math\na + b\n~~~";
    const content = buildDocJson(value, () => ({ label: "", description: null })).content;
    expect(content.filter((node) => node.type === "codeBlock").map((node) => node.content)).toEqual(
      [[{ type: "text", text: "x + y" }], [{ type: "text", text: "a + b" }]],
    );
    expect(roundTrip(value).value).toBe(value);
  });

  it("writes code holding a closing fence inside a longer fence", () => {
    const doc = ProseMirrorNode.fromJSON(schema, {
      type: "doc",
      content: [
        {
          type: "codeBlock",
          attrs: { fence: "```", close: "\n```" },
          content: [{ type: "text", text: "initial\n```\nsecret" }],
        },
      ],
    });
    const stored = serializeEditorDoc(doc).value;
    expect(stored).toBe("````\ninitial\n```\nsecret\n````");
    expect(buildDocJson(stored, () => ({ label: "", description: null })).content).toHaveLength(1);
    expect(roundTrip(stored).value).toBe(stored);
  });

  it("keeps a chip's source in a fence as literal text", () => {
    const value = "```\nsee @b.md and $babysit now model:codex/gpt-6.1 ok\n```\nafter";
    const known = () => ({ label: "Babysit", description: null });
    const anyModel = () => true;
    const doc = ProseMirrorNode.fromJSON(
      schema,
      buildDocJson(value, known, { isKnownModel: anyModel }),
    );
    const map = serializeEditorDoc(doc);
    expect(map.value).toBe(value);
    expect(map.runs.filter((run) => run.kind === "token")).toEqual([]);
    for (let flat = 0; flat <= map.docLength; flat += 1) {
      expect(markdownToFlat(map, flatToMarkdown(map, flat))).toBe(flat);
    }
    // Reconciling against the provider's skills and models leaves the code alone too.
    expect(skillChipReplacements(doc, known, anyModel)).toEqual([]);
  });
});

describe("serializeSelection", () => {
  function copy(value: string, first: string, last: string) {
    const doc = ProseMirrorNode.fromJSON(
      schema,
      buildDocJson(value, (name) => ({ label: name, description: null })),
    );
    let from = -1;
    let to = -1;
    doc.descendants((node, pos) => {
      if (!node.isText) return true;
      const text = node.text ?? "";
      if (from < 0 && text.includes(first)) from = pos + text.indexOf(first);
      if (text.includes(last)) to = pos + text.lastIndexOf(last) + last.length;
      return false;
    });
    return serializeSelection(doc, from, to);
  }

  it("keeps the markers of the list items it spans", () => {
    expect(copy("- one\n- two\n- three", "one", "two")).toBe("- one\n- two");
    expect(copy("3) one\n4) two", "one", "two")).toBe("3) one\n4) two");
    expect(copy("- [ ] one\n- [x] two", "one", "two")).toBe("- [ ] one\n- [x] two");
  });

  it.each([
    ["- one\n  - two\n    - three\n  - four\n- five", "three", "    - three\n  - four\n- five"],
    ["- [x] one\n  - [ ] two\n- [ ] five", "two", "  - [ ] two\n- [ ] five"],
  ])("omits the marker of a parent item whose text is not selected: %j", (value, first, copied) => {
    expect(copy(value, first, "five")).toBe(copied);
  });
});

describe("model mention chips", () => {
  const skillLabelFor = (name: string) => ({ label: name, description: null });
  const isCodexModel = (instanceId: string, model: string) =>
    instanceId === "codex" && model === "gpt-6.1";
  const modelAttrs = (doc: ProseMirrorNode) => {
    const attrs: unknown[] = [];
    doc.descendants((node) => {
      if (node.type.name === "composer-model") attrs.push(node.attrs);
    });
    return attrs;
  };
  const chip = { instanceId: "codex", model: "gpt-6.1", source: "model:codex/gpt-6.1" };

  it.each([
    ["Ask model:codex/gpt-6.1 now", [chip]],
    // Still being typed: `gpt-6` must not chip on the way to `gpt-6.1`.
    ["Ask model:codex/gpt-6.1", []],
  ])("chips only a known reference followed by whitespace: %s", (value, expected) => {
    const doc = ProseMirrorNode.fromJSON(
      schema,
      buildDocJson(value, skillLabelFor, { isKnownModel: isCodexModel }),
    );
    doc.check();
    expect(modelAttrs(doc)).toEqual(expected);
    expect(serializeEditorDoc(doc).value).toBe(value);
  });
});

describe("pasting into a path query", () => {
  const skillLabelFor = (name: string) => ({ label: name, description: null });

  function paste(prompt: string | ProseMirrorNode, pasted: string, pathQueryActive = true) {
    const promptDoc =
      typeof prompt === "string"
        ? ProseMirrorNode.fromJSON(schema, buildDocJson(prompt, skillLabelFor))
        : prompt;
    const line = promptDoc.lastChild!;
    const lineBefore = line.textBetween(0, line.content.size, undefined, "\uFFFC");
    const literalLength = pastedPathQueryLength(lineBefore, pasted, pathQueryActive);
    const blocks = buildTiptapContent(pasted, skillLabelFor, { literalLength });
    const [first, ...rest] = blocks.map((block) => ProseMirrorNode.fromJSON(schema, block));
    const head = promptDoc.lastChild!.content.append(first!.content);
    const doc = schema.node("doc", null, [first!.copy(head), ...rest]);
    doc.check();
    return doc;
  }

  function boldText(doc: ProseMirrorNode) {
    const bold: string[] = [];
    doc.descendants((node) => {
      if (node.isText && node.marks.some((mark) => mark.type.name === "bold")) {
        bold.push(node.text!);
      }
    });
    return bold;
  }

  it.each(["src/__tests__/a.ts"])(
    "keeps %s literal after @ so file search can match it",
    (path) => {
      const doc = paste("Open @", path);
      expect(boldText(doc)).toEqual([]);
      expect(serializeEditorDoc(doc).value).toBe(`Open @${path}`);
    },
  );

  it("sends pasted double underscores as pasted", () => {
    const pasted = "#if defined(__i386__) || defined(__x86_64__)";
    expect(serializeEditorDoc(paste("", pasted, false)).value).toBe(pasted);
  });
});

describe("caret stops at styled edges", () => {
  function stateAt(value: string, pmPos: number) {
    const doc = ProseMirrorNode.fromJSON(
      schema,
      buildDocJson(value, (name) => ({ label: name, description: null })),
    );
    return EditorState.create({ doc, selection: TextSelection.create(doc, pmPos) });
  }

  function typed(state: EditorState, text: string) {
    return serializeEditorDoc(state.apply(state.tr.insertText(text)).doc).value;
  }

  function typeCharacters(state: EditorState, text: string) {
    for (const character of text) state = state.apply(state.tr.insertText(character));
    return state;
  }

  it("keeps typing plain after stepping outside pasted bold", () => {
    let state = stateAt("", 1);
    state = state.apply(
      state.tr
        .replaceSelectionWith(schema.text("bold", [schema.marks.bold!.create()]), false)
        .setMeta("uiEvent", "paste"),
    );
    state = state.apply(stepCaretAcrossStyledEdge(state, 1)!);
    state = typeCharacters(state, " plain");
    expect(serializeEditorDoc(state.doc).value).toBe("**bold** plain");
  });

  it("can step outside bold after cutting its trailing plain text", () => {
    let state = stateAt("**b** plain", 8);
    state = state.apply(
      state.tr
        .setSelection(TextSelection.create(state.doc, 2, 8))
        .deleteRange(2, 8)
        .setMeta("uiEvent", "cut"),
    );
    state = state.apply(stepCaretAcrossStyledEdge(state, 1)!);
    state = typeCharacters(state, " again");
    expect(serializeEditorDoc(state.doc).value).toBe("**b** again");
  });

  it("keeps caret steps out of history and can recover either stop after undo", () => {
    let state = stateAt("**b**", 2).reconfigure({ plugins: [history()] });
    state = state.apply(stepCaretAcrossStyledEdge(state, 1)!);
    expect(undoDepth(state)).toBe(0);
    state = typeCharacters(state, " plain");
    expect(undoDepth(state)).toBe(1);

    expect(
      undo(state, (transaction) => {
        state = state.apply(transaction);
      }),
    ).toBe(true);
    expect(serializeEditorDoc(state.doc).value).toBe("**b**");
    expect(state.selection.from).toBe(2);
    expect(undoDepth(state)).toBe(0);

    expect(
      redo(state, (transaction) => {
        state = state.apply(transaction);
      }),
    ).toBe(true);
    expect(serializeEditorDoc(state.doc).value).toBe("**b** plain");
    expect(state.selection.from).toBe(8);

    expect(
      undo(state, (transaction) => {
        state = state.apply(transaction);
      }),
    ).toBe(true);
    expect(typed(state, "x")).toBe("**bx**");
    state = state.apply(stepCaretAcrossStyledEdge(state, 1)!);
    expect(typed(state, "x")).toBe("**b**x");
  });

  it("sustains explicit formatting toggles across several characters", () => {
    let state = stateAt("**b**", 2);
    state = state.apply(stepCaretAcrossStyledEdge(state, 1)!);
    state = state.apply(state.tr.addStoredMark(schema.marks.bold!.create()));
    state = typeCharacters(state, "xy");
    expect(serializeEditorDoc(state.doc).value).toBe("**bxy**");
    state = state.apply(state.tr.removeStoredMark(schema.marks.bold!));
    state = typeCharacters(state, " plain");
    expect(serializeEditorDoc(state.doc).value).toBe("**bxy** plain");
  });

  it("lets the caret step out in front of bold that starts the line", () => {
    const inside = stateAt("**bold** tail", 1);
    expect(caretTakesMarksBefore(inside)).toBe(false);
    expect(typed(inside, "x")).toBe("**xbold** tail");

    const step = stepCaretAcrossStyledEdge(inside, -1);
    expect(step).not.toBeNull();
    const outside = inside.apply(step!);
    expect(caretTakesMarksBefore(outside)).toBe(true);
    expect(typed(outside, "x")).toBe("x**bold** tail");
    expect(stepCaretAcrossStyledEdge(outside, -1)).toBeNull();

    const back = outside.apply(stepCaretAcrossStyledEdge(outside, 1)!);
    expect(typed(back, "x")).toBe("**xbold** tail");
  });

  it("lets the caret step out after bold that ends the line", () => {
    const inside = stateAt("head **bold**", 10);
    expect(caretTakesMarksBefore(inside)).toBe(true);
    expect(typed(inside, "x")).toBe("head **boldx**");
    expect(stepCaretAcrossStyledEdge(inside, -1)).toBeNull();

    const outside = inside.apply(stepCaretAcrossStyledEdge(inside, 1)!);
    expect(caretTakesMarksBefore(outside)).toBe(false);
    expect(typed(outside, "x")).toBe("head **bold**x");
  });
});

describe("inline code entry", () => {
  function editorFor(block = "paragraph", mark?: string) {
    const editor = new Editor({
      element: null,
      extensions: [
        StarterKit.configure({
          bold: false,
          code: false,
          codeBlock: false,
          italic: false,
          strike: false,
          trailingNode: false,
        }),
        ComposerBoldExtension,
        ComposerItalicExtension,
        ComposerStrikeExtension,
        ComposerCodeExtension,
        ComposerCodeBlockExtension,
        stubAtom("composer-mention", { path: { default: "" }, source: { default: "" } }),
      ],
      content: { type: "doc", content: [{ type: block }] },
    });
    // Unmounted editors need the same plugins that Tiptap installs on mount.
    editor.view.updateState(editor.state.reconfigure({ plugins: editor.extensionManager.plugins }));
    if (mark) editor.commands.setMark(mark);
    onTestFinished(() => editor.destroy());
    return editor;
  }

  function type(editor: Editor, text: string) {
    for (const ch of text) {
      const { from, to } = editor.state.selection;
      const insert = () => editor.state.tr.insertText(ch, from, to);
      const handled = editor.state.plugins.some((plugin) =>
        plugin.props.handleTextInput?.call(plugin, editor.view, from, to, ch, insert),
      );
      if (!handled) editor.view.dispatch(insert());
    }
  }

  it.each(["prefix "])(
    "formats a filled pair after %j, leaves following text plain, and keeps the normal input rule",
    (prefix) => {
      const editor = editorFor();
      if (prefix === "@README.md") {
        editor.commands.insertContent({
          type: "composer-mention",
          attrs: { path: "README.md", source: prefix },
        });
      } else {
        type(editor, prefix);
      }
      const offset = editor.state.selection.from - 1;
      type(editor, "``");
      editor.commands.setTextSelection(offset + 2);
      type(editor, "hello world");
      expect(serializeEditorDoc(editor.state.doc).value).toBe(`${prefix}\`hello world\``);
      expect(editor.state.doc.firstChild?.lastChild?.marks).toEqual([]);

      editor.commands.setTextSelection(offset + 14);
      expect(editor.state.doc.textContent).toBe(
        `${prefix === "@README.md" ? "" : prefix}hello world`,
      );
      expect(serializeEditorDoc(editor.state.doc).value).toBe(`${prefix}\`hello world\``);
      type(editor, " next `typed`");
      expect(serializeEditorDoc(editor.state.doc).value).toBe(
        `${prefix}\`hello world\` next \`typed\``,
      );
      const formatted = editor.state.doc.toJSON();
      let undos = 0;
      while (editor.commands.undo()) undos += 1;
      expect(undos).toBeGreaterThan(0);
      expect(serializeEditorDoc(editor.state.doc).value).toBe("");
      for (let i = 0; i < undos; i += 1) expect(editor.commands.redo()).toBe(true);
      expect(editor.state.doc.toJSON()).toEqual(formatted);
    },
  );

  it.each([
    [
      "formats a pair",
      "do ",
      [
        { type: "text", text: "do " },
        { type: "text", marks: [{ type: "code" }], text: "xyz" },
      ],
    ],
  ])("%s whose backticks came from a dead key", (_name, prefix, content) => {
    const editor = editorFor();
    type(editor, prefix);
    editor.view.dispatch(editor.state.tr.insertText("`").setMeta("composition", 1));
    editor.view.dispatch(editor.state.tr.insertText("`").setMeta("composition", 2));
    editor.commands.setTextSelection(prefix.length + 2);
    type(editor, "xyz");
    expect(editor.state.doc.textContent).toBe(`${prefix}\`xyz\``);

    editor.commands.setTextSelection(prefix.length + 6);
    expect(editor.state.doc.firstChild?.toJSON().content).toEqual(content);
  });

  function marked(editor: Editor, name: string) {
    const text: string[] = [];
    editor.state.doc.descendants((node) => {
      if (node.isText && node.marks.some((mark) => mark.type.name === name)) {
        text.push(node.text ?? "");
      }
    });
    return text;
  }

  /** Types `text` into a backtick pair and steps the caret out so it formats. */
  function typeCode(editor: Editor, text: string) {
    const offset = editor.state.selection.from;
    type(editor, "``");
    editor.commands.setTextSelection(offset + 1);
    type(editor, text);
    editor.commands.setTextSelection(offset + text.length + 2);
    expect(marked(editor, "code")).toContain(text);
  }

  it.each([{ mark: "bold", open: "**" }])(
    "keeps a $mark delimiter inside an earlier code span literal",
    ({ mark, open }) => {
      const editor = editorFor();
      typeCode(editor, `${open}foo`);
      type(editor, ` bar \`${open}`);
      expect(serializeEditorDoc(editor.state.doc).value).toBe(`\`${open}foo\` bar \`${open}`);
      expect(marked(editor, mark)).toEqual([]);
      expect(marked(editor, "code")).toEqual([`${open}foo`]);
    },
  );

  it.each(["use __dirname and __filename", "open __init__.py now"])(
    "keeps typed double underscores literal in %j",
    (input) => {
      const editor = editorFor();
      type(editor, input);
      expect(serializeEditorDoc(editor.state.doc).value).toBe(input);
      expect(marked(editor, "bold")).toEqual([]);
    },
  );

  it.each(["re: *.ts and *.tsx x", "2 * 3 * 4", "**kwargs and **opts", "x ~~ y ~~ z", "*a *b"])(
    "keeps typed delimiters beside spaces literal in %j",
    (input) => {
      const editor = editorFor();
      type(editor, input);
      expect(serializeEditorDoc(editor.state.doc).value).toBe(input);
    },
  );

  it.each([
    ["a *b* c", "italic", "b"],
    ["**two words**", "bold", "two words"],
    ["~~gone~~", "strike", "gone"],
  ])("still formats typed %j", (input, mark, text) => {
    const editor = editorFor();
    type(editor, input);
    expect(marked(editor, mark)).toEqual([text]);
  });
});

describe("surroundSelectionWithMark", () => {
  it.each([
    ["`", "hello", "say `hello` now"],
    ["*", "hello", "say *hello* now"],
  ])("formats a selection with %s like typed markers (%j)", (marker, selected, expected) => {
    const doc = schema.node("doc", null, [
      schema.node("paragraph", null, schema.text(`say ${selected} now`)),
    ]);
    const to = 5 + selected.length;
    const state = EditorState.create({ doc, selection: TextSelection.create(doc, 5, to) });
    const tr = surroundSelectionWithMark(state, 5, to, marker);
    expect(tr).not.toBeNull();
    const formatted = state.apply(tr!);
    const typed = ProseMirrorNode.fromJSON(
      schema,
      buildDocJson(expected, (name) => ({
        label: name,
        description: null,
      })),
    );
    expect(formatted.doc.eq(typed)).toBe(true);
    expect(serializeEditorDoc(formatted.doc).value).toBe(expected);
    expect(formatted.doc.textBetween(formatted.selection.from, formatted.selection.to)).toBe(
      selected,
    );
  });
});

describe("literal Markdown source", () => {
  const buildDocJson = sourceBuildDocJson;
  const expandedMarkdownToFlat = sourceExpandedMarkdownToFlat;
  const flatToMarkdown = sourceFlatToMarkdown;
  const flatToPm = sourceFlatToPm;
  const pmToFlat = sourcePmToFlat;
  const serializeEditorDoc = sourceSerializeEditorDoc;
  const serializeSelection = sourceSerializeSelection;
  const skillChipReplacements = sourceSkillChipReplacements;
  const schema = new Schema({
    nodes: {
      doc: { content: "paragraph+" },
      paragraph: { content: "inline*", group: "block" },
      text: { group: "inline" },
      "composer-mention": {
        inline: true,
        group: "inline",
        atom: true,
        attrs: { path: { default: "" }, source: { default: "" } },
      },
      "composer-skill": {
        inline: true,
        group: "inline",
        atom: true,
        attrs: {
          skillName: { default: "" },
          skillLabel: { default: "" },
          skillDescription: { default: null },
        },
      },
      "composer-citation": {
        inline: true,
        group: "inline",
        atom: true,
        attrs: { citation: { default: null }, source: { default: "" }, citeKey: { default: "" } },
      },
      "composer-context-reference": {
        inline: true,
        group: "inline",
        atom: true,
        attrs: {
          kind: { default: "" },
          contextId: { default: "" },
          label: { default: "" },
          source: { default: "" },
        },
      },
    },
  });
  const skillLabelFor = (name: string) => ({ label: `Skill ${name}`, description: "A skill" });
  const citation: AssistantCitation = {
    version: 1,
    environmentId: EnvironmentId.make("test-environment"),
    threadId: ThreadId.make("test-thread"),
    messageId: MessageId.make("test-message"),
    text: "Use **literal** source 雪",
    start: 0,
    end: 24,
    prefix: "",
    suffix: "",
  };
  const citationSource = serializeAssistantCitation(citation);
  const contextSource = "[Terminal lines](t3-context://v1/terminal/terminal_1)";

  function makeDoc(value: string, options?: Parameters<typeof buildDocJson>[2]) {
    const doc = ProseMirrorNode.fromJSON(schema, buildDocJson(value, skillLabelFor, options));
    doc.check();
    return doc;
  }
  function atoms(doc: ProseMirrorNode) {
    const result: ProseMirrorNode[] = [];
    doc.descendants((node) => {
      if (node.isAtom && !node.isText) result.push(node);
    });
    return result;
  }

  function assertMappingRoundTrip(doc: ProseMirrorNode) {
    const map = serializeEditorDoc(doc);
    for (let offset = 0; offset <= map.docLength; offset++) {
      const pm = flatToPm(map, offset);
      expect(doc.resolve(pm).parent.type.name).toBe("paragraph");
      expect(pmToFlat(map, pm)).toBe(offset);
      expect(expandedMarkdownToFlat(map, flatToMarkdown(map, offset))).toBe(offset);
    }
  }

  describe("plain source document", () => {
    it.each(["app/routes/posts.$postId.tsx", "pages/posts/[id].tsx"])(
      "keeps a mentioned file whose name looks like TeX as a chip: %s",
      (path) => {
        const source = `fix ${serializeComposerFileLink(path)} please`;
        const doc = makeDoc(source);
        expect(serializeEditorDoc(doc).value).toBe(source);
        expect(atoms(doc).map((node) => node.type.name)).toEqual(["composer-mention"]);
        assertMappingRoundTrip(doc);
      },
    );

    it.each([
      "before $x + @README.md$ after",
      "before \\(x + @README.md\\) after",
      "\\[x + @README.md\\] after",
    ])("keeps a mention that ends a formula inside the formula: %s", (source) => {
      const doc = makeDoc(source);
      expect(serializeEditorDoc(doc).value).toBe(source);
      expect(atoms(doc)).toEqual([]);
      assertMappingRoundTrip(doc);
    });

    it.each([
      "",
      "\n\n",
      "clean _build and node_",
      "clean _build and node_modules",
      "clean `_build` and `node_modules`",
      "***nested*** _other_ __same spelling__ ~~strike~~ ` **literal** `",
      "# title\n> > quote\n\n- [X]\tTask\n  3) item\n---\n",
      "```ts meta\n\ncode\n```\n\n~~~\nopen fence\n",
      "heading\n======\n\nheading two\n------",
      "line one\r\nline two\r\n",
    ])("preserves every Markdown source character in %j", (value) => {
      const doc = makeDoc(value);
      expect(doc.childCount).toBe(value.split("\n").length);
      doc.forEach((paragraph) => {
        expect(paragraph.type.name).toBe("paragraph");
        paragraph.forEach((node) => expect(node.marks).toEqual([]));
      });
      expect(serializeEditorDoc(doc).value).toBe(value);
      expect(serializeSelection(doc, 1, doc.content.size - 1)).toBe(value);
      assertMappingRoundTrip(doc);
    });

    it("preserves source through delimiter edits and paragraph splits", () => {
      const doc = makeDoc("clean _build and node_modules");
      let state = EditorState.create({ doc, selection: TextSelection.create(doc, 7) });
      state = state.apply(state.tr.insertText("`"));
      expect(serializeEditorDoc(state.doc).value).toBe("clean `_build and node_modules");
      state = state.apply(state.tr.delete(7, 8));
      expect(serializeEditorDoc(state.doc).value).toBe("clean _build and node_modules");
      state = state.apply(state.tr.split(13));
      expect(serializeEditorDoc(state.doc).value).toBe("clean _build\n and node_modules");
      assertMappingRoundTrip(state.doc);
    });

    it("bypasses every atom for literal answers while retaining exact source", () => {
      const value = `**keep** @README.md $review ${citationSource} ${contextSource}\r\n\n`;
      const doc = makeDoc(value, { literalText: true, styling: true });
      expect(atoms(doc)).toEqual([]);
      expect(serializeEditorDoc(doc).value).toBe(value);
      expect(serializeSelection(doc, 1, doc.content.size - 1)).toBe(value);
      assertMappingRoundTrip(doc);
    });

    it("keeps a leading literal paste slice across newlines without disabling later atoms", () => {
      const literal = "@README.md \n$review ";
      const value = `${literal}@AGENTS.md later`;
      const doc = makeDoc(value, { literalLength: literal.length });
      expect(atoms(doc).map((node) => node.attrs.path)).toEqual(["AGENTS.md"]);
      expect(serializeEditorDoc(doc).value).toBe(value);
      expect(doc.childCount).toBe(2);
      assertMappingRoundTrip(doc);
    });

    it("does not confuse literal U+FFFC characters with actual atoms", () => {
      const value = "\uFFFC @README.md \uFFFC $review\n";
      const doc = makeDoc(value);
      expect(atoms(doc).map((node) => node.type.name)).toEqual([
        "composer-mention",
        "composer-skill",
      ]);
      expect(serializeEditorDoc(doc).value).toBe(value);
      assertMappingRoundTrip(doc);
    });
  });

  describe("composer atom fidelity", () => {
    it("retains all four atom attributes and their serialized source", () => {
      const mention = "[config#draft?.json](config%23draft%3F.json)";
      const value = `${mention} $review ${citationSource}${contextSource}`;
      const doc = makeDoc(value);
      const [file, skill, quote, context] = atoms(doc);
      expect(file?.attrs).toEqual({ path: "config#draft?.json", source: mention });
      expect(skill?.attrs).toEqual({
        skillName: "review",
        skillLabel: "Skill review",
        skillDescription: "A skill",
      });
      expect(quote?.attrs).toMatchObject({ citation, source: citationSource });
      expect(quote?.attrs.citeKey).toMatch(/^tiptap-/);
      expect(context?.attrs).toEqual({
        kind: "terminal",
        contextId: "terminal_1",
        label: "Terminal lines",
        source: contextSource,
      });
      expect(serializeEditorDoc(doc).value).toBe(value);
      expect(serializeEditorDoc(doc).contextIds).toEqual(["terminal_1"]);
      assertMappingRoundTrip(doc);
    });

    it("preserves adjacent citations and context atoms at the document edges", () => {
      const source = `${citationSource}${contextSource}${citationSource}`;
      const doc = makeDoc(source);
      expect(atoms(doc)).toHaveLength(3);
      const map = serializeEditorDoc(doc);
      expect(map.docLength).toBe(3);
      expect([0, 1, 2, 3].map((offset) => flatToMarkdown(map, offset))).toEqual([
        0,
        citationSource.length,
        citationSource.length + contextSource.length,
        source.length,
      ]);
      expect(serializeSelection(doc, 1, 2)).toBe(citationSource);
      expect(serializeSelection(doc, 2, 3)).toBe(contextSource);
      expect(serializeSelection(doc, 1, 4)).toBe(source);
      assertMappingRoundTrip(doc);
    });

    it("keeps context IDs unique and in source order, including literal fence references", () => {
      const second = "[Other](t3-context://v1/file/file_2)";
      const source = `${contextSource}${second}${contextSource}\n\`\`\`\n${second}\n\`\`\``;
      const map = serializeEditorDoc(makeDoc(source, { styling: true }));
      expect(map.value).toBe(source);
      expect(map.contextIds).toEqual(["terminal_1", "file_2"]);
    });

    it("rebuilds a wrapped file link as a chip and preserves its surrounding source", () => {
      const mentionSource = "[package.json](package.json)";
      const source = `**${mentionSource}** `;
      expect(splitPromptIntoComposerSegments(source)).toEqual([
        { type: "text", text: "**" },
        { type: "mention", path: "package.json", source: mentionSource },
        { type: "text", text: "** " },
      ]);
      const rebuilt = makeDoc(source);
      expect(atoms(rebuilt).map((node) => node.attrs)).toEqual([
        { path: "package.json", source: mentionSource },
      ]);
      expect(serializeEditorDoc(rebuilt).value).toBe(source);
    });

    it("retains an existing file atom when source delimiters are typed around it", () => {
      const mentionSource = "[package.json](package.json)";
      const original = makeDoc(`${mentionSource} `);
      expect(atoms(original)).toHaveLength(1);
      let state = EditorState.create({ doc: original });
      state = state.apply(state.tr.insertText("**", 1));
      state = state.apply(state.tr.insertText("**", 4));
      expect(atoms(state.doc)).toHaveLength(1);
      expect(serializeEditorDoc(state.doc).value).toBe(`**${mentionSource}** `);
      expect(serializeSelection(state.doc, 1, 6)).toBe(`**${mentionSource}**`);
      assertMappingRoundTrip(state.doc);
    });
  });

  describe("literal fence regions", () => {
    it("keeps token sources literal in the opener and body while preserving atoms outside", () => {
      const source = `@README.md before\n\`\`\`ts $review\n@decorator ${citationSource}${contextSource}\n\`\`\`\n@AGENTS.md after`;
      const doc = makeDoc(source, { styling: true });
      expect(atoms(doc).map((node) => node.attrs.path)).toEqual(["README.md", "AGENTS.md"]);
      expect(serializeEditorDoc(doc).value).toBe(source);
      expect(doc.childCount).toBe(source.split("\n").length);
      assertMappingRoundTrip(doc);
    });

    it("keeps unclosed and nested tilde fences literal without building semantic nodes", () => {
      const source = "> - ~~~\n>   @README.md $review \n>   @AGENTS.md ";
      const doc = makeDoc(source, { styling: true });
      expect(atoms(doc)).toEqual([]);
      expect(serializeEditorDoc(doc).value).toBe(source);
      expect(doc.childCount).toBe(3);
      assertMappingRoundTrip(doc);
    });

    it.each([undefined, false, true])("keeps fences literal with styling %s", (styling) => {
      const source = "[outside.ts](outside.ts)\n```\n@README.md $review \n```";
      const doc = makeDoc(source, styling === undefined ? undefined : { styling });
      expect(atoms(doc).map((node) => node.attrs.source)).toEqual(["[outside.ts](outside.ts)"]);
      expect(serializeEditorDoc(doc).value).toBe(source);
      assertMappingRoundTrip(doc);
    });
  });

  describe("source and ProseMirror offset maps", () => {
    it("places source-requested edits inside literal fence token text at the requested character", () => {
      const source = "```\n[package.json](package.json) \n```";
      const doc = makeDoc(source, { styling: true });
      const map = serializeEditorDoc(doc);
      expect(atoms(doc)).toEqual([]);
      for (const cursor of [6, 15, 22, source.length]) {
        const state = EditorState.create({
          doc,
          selection: TextSelection.create(doc, flatToPm(map, expandedMarkdownToFlat(map, cursor))),
        });
        expect(serializeEditorDoc(state.apply(state.tr.insertText("X")).doc).value).toBe(
          source.slice(0, cursor) + "X" + source.slice(cursor),
        );
      }
    });

    it("clamps expanded source offsets inside actual atoms to their leading edges", () => {
      const source = `a${citationSource}${contextSource}\nb`;
      const map = serializeEditorDoc(makeDoc(source));
      const firstEnd = 1 + citationSource.length;
      const secondEnd = firstEnd + contextSource.length;
      expect(
        [
          0,
          1,
          2,
          firstEnd - 1,
          firstEnd,
          firstEnd + 1,
          secondEnd,
          secondEnd + 1,
          source.length,
        ].map((offset) => expandedMarkdownToFlat(map, offset)),
      ).toEqual([0, 1, 1, 1, 2, 2, 3, 4, 5]);
      expect(expandedMarkdownToFlat(map, -100)).toBe(0);
      expect(expandedMarkdownToFlat(map, source.length + 100)).toBe(5);
      assertMappingRoundTrip(makeDoc(source));
    });

    it("maps empty paragraphs and newlines onto real editable positions", () => {
      const doc = makeDoc("a\n\nb\n");
      const map = serializeEditorDoc(doc);
      const positions = [1, 2, 4, 6, 7, 9];
      expect(positions.map((_, offset) => flatToPm(map, offset))).toEqual(positions);
      expect(positions.map((position) => pmToFlat(map, position))).toEqual([0, 1, 2, 3, 4, 5]);
      expect([3, 5, 8].map((position) => pmToFlat(map, position))).toEqual([2, 3, 5]);
      expect(serializeSelection(doc, 2, 6)).toBe("\n\n");
      expect(serializeSelection(doc, 7, 9)).toBe("\n");
      assertMappingRoundTrip(doc);
    });

    it("preserves all selection slices across adjacent atoms and empty paragraphs", () => {
      const first = "[a.ts](a.ts)";
      const second = contextSource;
      const doc = schema.node("doc", null, [
        schema.node("paragraph", null, [
          schema.text("a"),
          schema.nodes["composer-mention"]!.create({ path: "a.ts", source: first }),
          schema.nodes["composer-context-reference"]!.create({
            kind: "terminal",
            contextId: "terminal_1",
            label: "Terminal lines",
            source: second,
          }),
          schema.text("b"),
        ]),
        schema.node("paragraph"),
        schema.node("paragraph", null, [schema.text("c")]),
      ]);
      doc.check();
      const source = `a${first}${second}b\n\nc`;
      const map = serializeEditorDoc(doc);
      const pmPositions = [1, 2, 3, 4, 5, 7, 9, 10];
      const expanded = [0, 1, 1 + first.length, 1 + first.length + second.length];
      expanded.push(...[2, 3, 4, 5].map((offset) => offset + first.length + second.length));
      expect(map.value).toBe(source);
      expect(pmPositions.map((_, offset) => flatToPm(map, offset))).toEqual(pmPositions);
      expect(expanded.map((_, offset) => flatToMarkdown(map, offset))).toEqual(expanded);
      for (let start = 0; start < pmPositions.length; start++) {
        for (let end = start; end < pmPositions.length; end++) {
          expect(serializeSelection(doc, pmPositions[start]!, pmPositions[end]!)).toBe(
            source.slice(expanded[start], expanded[end]),
          );
        }
      }
      assertMappingRoundTrip(doc);
    });

    it("clamps source offsets and ProseMirror positions to the actual document edges", () => {
      const doc = makeDoc("\n@README.md \n");
      const map = serializeEditorDoc(doc);
      expect(flatToPm(map, -1)).toBe(1);
      expect(flatToPm(map, 1000)).toBe(doc.content.size - 1);
      expect(pmToFlat(map, -1)).toBe(0);
      expect(pmToFlat(map, doc.content.size + 10)).toBe(map.docLength);
      expect(flatToMarkdown(map, -10)).toBe(0);
      expect(flatToMarkdown(map, 1000)).toBe(map.value.length);
    });
  });

  describe("provider skill chips in source paragraphs", () => {
    it("leaves unavailable skills editable and converts them when skills load", () => {
      const value = "before $browser then $review and @README.md ";
      const doc = schema.nodeFromJSON(buildDocJson(value, () => null));
      expect(atoms(doc).map((node) => node.type.name)).toEqual(["composer-mention"]);
      const replacements = skillChipReplacements(doc, skillLabelFor);
      expect(replacements).toHaveLength(2);
      const state = EditorState.create({ doc });
      const tr = state.tr;
      for (const replacement of replacements) {
        tr.replaceWith(replacement.from, replacement.to, replacement.node);
      }
      const hydrated = state.apply(tr).doc;
      expect(atoms(hydrated).map((node) => node.type.name)).toEqual([
        "composer-skill",
        "composer-skill",
        "composer-mention",
      ]);
      expect(serializeEditorDoc(hydrated).value).toBe(value);
      assertMappingRoundTrip(hydrated);
    });

    it("removes stale skills while preserving citation node identity and source", () => {
      const value = `$browser ${citationSource} then $review`;
      const doc = makeDoc(value);
      const citationNode = atoms(doc).find((node) => node.type.name === "composer-citation");
      const state = EditorState.create({ doc });
      const tr = state.tr;
      for (const replacement of skillChipReplacements(doc, () => null)) {
        tr.replaceWith(replacement.from, replacement.to, replacement.node);
      }
      const next = state.apply(tr).doc;
      expect(atoms(next)).toEqual([citationNode]);
      expect(atoms(next)[0]).toBe(citationNode);
      expect(serializeEditorDoc(next).value).toBe(value);
      assertMappingRoundTrip(next);
    });

    it.each([
      "```ts\n$browser and @README.md\n```",
      "\\[\\text{use $browser and @README.md}\\]",
      "$$x_i^2 + $browser$$",
    ])("keeps tokens literal inside code and math source: %s", (value) => {
      const doc = makeDoc(value);
      expect(atoms(doc)).toEqual([]);
      expect(skillChipReplacements(doc, skillLabelFor)).toEqual([]);
      expect(serializeEditorDoc(doc).value).toBe(value);
      assertMappingRoundTrip(doc);
    });
  });
});

it.each([
  { word: "path\\", prefix: "" },
  { word: "word", prefix: "\\" },
  { word: "word", prefix: "\\\\\\" },
])("retains structured bold where serialized delimiters collide: %j", ({ word, prefix }) => {
  const bold = schema.marks.bold!.create();
  const doc = schema.nodes.doc!.create(
    null,
    schema.nodes.paragraph!.create(null, [
      ...(prefix ? [schema.text(prefix)] : []),
      schema.text(word, [bold]),
      schema.text(" it"),
    ]),
  );
  expect(serializeEditorDoc(doc).value).toBe(`${prefix}**${word}** it`);
  expect(doc.firstChild!.child(prefix ? 1 : 0).marks).toEqual([bold]);
  expect(doc.firstChild!.child(prefix ? 1 : 0).textContent).toBe(word);
});
