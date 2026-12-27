import { Extension } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { type EditorState, Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";

import { textDirection, type TextDirection } from "@t3tools/shared/textDirection";

interface ComposerTextDirections {
  /** One entry per top-level block. */
  readonly blocks: ReadonlyArray<TextDirection | null>;
  readonly decorations: DecorationSet;
}

// Nodes are immutable and blocks are shared between documents, so a keystroke
// only recounts the block it changed, and every reader of one document shares
// one result.
const blockDirections = new WeakMap<ProseMirrorNode, TextDirection | null>();

function proseText(block: ProseMirrorNode): string {
  let text = "";
  block.descendants((node) => {
    if (node.isText) {
      text += node.marks.some((mark) => mark.type.spec.code) ? " " : node.text;
    } else if (node.isBlock || node.isAtom) {
      text += " ";
    }
  });
  return text;
}

function blockDirection(block: ProseMirrorNode): TextDirection | null {
  let direction = blockDirections.get(block);
  if (direction === undefined) {
    direction = textDirection(proseText(block)) ?? null;
    blockDirections.set(block, direction);
  }
  return direction;
}

export function createComposerTextDirectionResolver(
  readDocument: (
    doc: ProseMirrorNode,
  ) => (block: ProseMirrorNode, index: number) => TextDirection | "code" | null,
  decorateCodeBlocks = false,
) {
  // All readers of an immutable document share its directions.
  const docDirections = new WeakMap<ProseMirrorNode, ComposerTextDirections>();
  return (doc: ProseMirrorNode): ComposerTextDirections => {
    const cached = docDirections.get(doc);
    if (cached) return cached;
    const readBlock = readDocument(doc);
    const blocks: Array<TextDirection | null> = [];
    const decorations: Decoration[] = [];
    let previous: TextDirection | null = null;
    doc.forEach((block, offset, index) => {
      const detected = readBlock(block, index);
      const dir = detected === "code" ? "ltr" : (detected ?? previous);
      blocks.push(dir);
      if (dir && (detected !== "code" || decorateCodeBlocks)) {
        decorations.push(Decoration.node(offset, offset + block.nodeSize, { dir }));
      }
      if (detected !== "code") previous = dir;
    });
    const directions = { blocks, decorations: DecorationSet.create(doc, decorations) };
    docDirections.set(doc, directions);
    return directions;
  };
}

/**
 * Lines inside a list or quote follow the block around them, which keeps the
 * bullets and the quote rule on the same side as the text. A line without
 * letters yet continues the one above, so a new line after Arabic starts on
 * the right. Code blocks stay left to right.
 */
export const composerTextDirections = createComposerTextDirectionResolver(
  () => (block) => (block.type.spec.code ? "code" : blockDirection(block)),
);

export function caretLineDirection(
  state: EditorState,
  resolveDirections = composerTextDirections,
): TextDirection | null {
  return resolveDirections(state.doc).blocks[state.selection.$head.index(0)] ?? null;
}

export const ComposerTextDirectionExtension = Extension.create<{
  resolveDirections: typeof composerTextDirections;
}>({
  name: "composer-text-direction",
  addOptions() {
    return { resolveDirections: composerTextDirections };
  },
  addProseMirrorPlugins() {
    const { resolveDirections } = this.options;
    return [
      new Plugin({
        key: new PluginKey("composer-text-direction"),
        props: {
          decorations: (state) => resolveDirections(state.doc).decorations,
          // On Chrome, ProseMirror reads the arrow keys' direction from the
          // editor root, so the root follows the line holding the caret.
          attributes: (state): Record<string, string> => {
            const dir = caretLineDirection(state, resolveDirections);
            return dir ? { dir } : {};
          },
        },
      }),
    ];
  },
});
