import type { Root, RootContent } from "mdast";
import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import { remarkKeepWindowsProsePaths } from "@t3tools/shared/markdownWindowsPaths";

export const markdownParser = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkKeepWindowsProsePaths);

export type MarkdownNode = Root | RootContent;

interface MarkdownRange {
  readonly start: number;
  readonly end: number;
}

export interface MarkdownEdit extends MarkdownRange {
  readonly content: string;
}

export function markdownOffsets(node: MarkdownNode): MarkdownRange | undefined {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  return start === undefined || end === undefined ? undefined : { start, end };
}

export function isMarkdownInlineBlock(node: MarkdownNode): boolean {
  return node.type === "paragraph" || node.type === "heading" || node.type === "tableCell";
}

/** remark-parse omits one initial BOM from its source offsets, so they index the text after it. */
export function splitLeadingBom(markdown: string): readonly [bom: string, source: string] {
  return markdown.startsWith("\uFEFF") ? ["\uFEFF", markdown.slice(1)] : ["", markdown];
}

export function applyMarkdownEdits(markdown: string, edits: MarkdownEdit[]): string {
  if (edits.length === 0) return markdown;
  const [bom, source] = splitLeadingBom(markdown);
  const parts: string[] = [bom];
  let offset = 0;
  // AST traversal emits disjoint edits in source order.
  for (const edit of edits) {
    parts.push(source.slice(offset, edit.start), edit.content);
    offset = edit.end;
  }
  parts.push(source.slice(offset));
  return parts.join("");
}

// A message usually reaches native unchanged by the HTML pass, so the file link pass after it
// would parse the same text again (~20 ms for a long reply on Android). These passes only read
// the tree; parseMarkdownDocument hands its tree out, so it parses its own.
let lastParse: { readonly markdown: string; readonly root: Root } | null = null;
export function hasCachedMarkdownParse(markdown: string): boolean {
  return lastParse?.markdown === markdown;
}

export function parseMarkdownForEdits(markdown: string): Root {
  if (lastParse?.markdown !== markdown)
    lastParse = { markdown, root: markdownParser.parse(markdown) };
  return lastParse.root;
}
