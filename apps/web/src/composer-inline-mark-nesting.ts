import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import type { RichTextMark } from "./composer-rich-text";

export const MARK_NESTING_ORDER: RichTextMark[] = ["strike", "bold", "italic", "code"];

const TIPTAP_TO_MARK: Record<string, RichTextMark> = {
  bold: "bold",
  italic: "italic",
  strike: "strike",
  code: "code",
};

function hasMark(child: ProseMirrorNode, mark: RichTextMark): boolean {
  return child.marks.some((item) => item.type.name === mark);
}

function splitEdgeWhitespace(container: ProseMirrorNode): ProseMirrorNode[] {
  const children: ProseMirrorNode[] = [];
  container.forEach((child) => {
    if (!child.isText || hasMark(child, "code")) {
      children.push(child);
      return;
    }
    const text = child.text!;
    const start = text.length - text.trimStart().length;
    const end = Math.max(start, text.trimEnd().length);
    let offset = 0;
    for (const boundary of [start, end, text.length]) {
      if (boundary > offset) children.push(child.cut(offset, boundary));
      offset = boundary;
    }
  });
  return children;
}

function trimMarkAtEdge(children: ProseMirrorNode[], mark: RichTextMark, direction: 1 | -1): void {
  let hasContent = false;
  const start = direction === 1 ? 0 : children.length - 1;
  for (let index = start; index >= 0 && index < children.length; index += direction) {
    const child = children[index]!;
    if (child.type.name === "hardBreak" || !hasMark(child, mark)) {
      hasContent = false;
      continue;
    }
    if (!child.isText || hasMark(child, "code") || !/^\s+$/.test(child.text!)) {
      hasContent = true;
      continue;
    }
    if (!hasContent)
      children[index] = child.mark(child.marks.filter((item) => item.type.name !== mark));
  }
}

export function inlineChildrenForMarkdown(container: ProseMirrorNode): ProseMirrorNode[] {
  const children = splitEdgeWhitespace(container);
  for (const mark of MARK_NESTING_ORDER) {
    if (mark === "code") continue;
    trimMarkAtEdge(children, mark, 1);
    trimMarkAtEdge(children, mark, -1);
  }
  return children;
}

function marksForChild(child: ProseMirrorNode): RichTextMark[] {
  if (child.type.name === "hardBreak") return [];
  return child.marks
    .map((mark) => TIPTAP_TO_MARK[mark.type.name])
    .filter((mark): mark is RichTextMark => Boolean(mark));
}

function marksByExtent(children: ProseMirrorNode[]): RichTextMark[][] {
  const markEnds = new Map<RichTextMark, number>();
  const orderedMarks: RichTextMark[][] = [];
  for (let index = children.length - 1; index >= 0; index -= 1) {
    const marks = marksForChild(children[index]!);
    for (const mark of MARK_NESTING_ORDER) {
      if (!marks.includes(mark)) markEnds.delete(mark);
      else if (!markEnds.has(mark)) markEnds.set(mark, index);
    }
    orderedMarks[index] = marks.sort(
      (a, b) =>
        markEnds.get(b)! - markEnds.get(a)! ||
        MARK_NESTING_ORDER.indexOf(a) - MARK_NESTING_ORDER.indexOf(b),
    );
  }
  return orderedMarks;
}

export function nestedInlineMarks(children: ProseMirrorNode[]): RichTextMark[][] {
  const orderedMarks = marksByExtent(children);
  for (let index = 1; index < orderedMarks.length; index += 1) {
    const marks = orderedMarks[index]!;
    const retained: RichTextMark[] = [];
    for (const mark of orderedMarks[index - 1]!) {
      if (!marks.includes(mark)) break;
      retained.push(mark);
    }
    orderedMarks[index] = [...retained, ...marks.filter((mark) => !retained.includes(mark))];
  }
  return orderedMarks;
}
