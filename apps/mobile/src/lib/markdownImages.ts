import {
  applyMarkdownEdits,
  markdownOffsets,
  parseMarkdownForEdits,
  splitLeadingBom,
  type MarkdownEdit,
  type MarkdownNode,
} from "./markdownSource";

type Paragraph = Extract<MarkdownNode, { type: "paragraph" }>;
type MarkdownImage = Extract<MarkdownNode, { type: "image" | "imageReference" }>;

function isImage(node: MarkdownNode): node is MarkdownImage {
  return node.type === "image" || node.type === "imageReference";
}

function isSpace(node: MarkdownNode): boolean {
  return node.type === "break" || (node.type === "text" && node.value.trim() === "");
}

function trailingImageStart(children: Paragraph["children"]): number {
  let start = children.length;
  for (let index = children.length - 1; index >= 0; index -= 1) {
    const child = children[index]!;
    if (isImage(child)) start = index;
    else if (!isSpace(child)) break;
  }
  return start;
}

function ownsSourceLine(before: string, after: string): boolean {
  return /(?:^|\r|\n)[ \t]*$/.test(before) && /^[ \t]*\\?(?:\r\n?|\n|$)/.test(after);
}

function imageParagraphBreaks(
  block: Paragraph,
  source: string,
  edits: Map<number, MarkdownEdit>,
): void {
  const blockRange = markdownOffsets(block);
  if (!blockRange) return;
  const trailingStart = trailingImageStart(block.children);

  function split(start: number, gap: string): void {
    const ending = /\r\n?|\n/.exec(gap)?.[0] ?? "\n";
    edits.set(start, { start, end: start + gap.length, content: ending.repeat(2) });
  }

  block.children.forEach((child, index) => {
    if (!isImage(child)) return;
    const range = markdownOffsets(child);
    if (!range) return;
    const before = source.slice(blockRange.start, range.start);
    const after = source.slice(range.end, blockRange.end);
    const ownsLine = ownsSourceLine(before, after);
    const startsParagraph = ownsLine || index >= trailingStart;
    if (startsParagraph && before.trim()) {
      const gap = /[ \t]*(?:\\?(?:\r\n?|\n)[ \t]*)?$/.exec(before)![0];
      split(range.start - gap.length, gap);
    }
    if (ownsLine && after.trim()) {
      const gap = /^[ \t]*\\?(?:\r\n?|\n)[ \t]*/.exec(after)![0];
      split(range.end, gap);
    }
  });
}

/**
 * Native Markdown sizes an image as a block only when it starts its paragraph. Start
 * a new paragraph for images alone on a line or trailing a paragraph's text.
 */
export function markdownWithImageParagraphs(markdown: string): string {
  if (!markdown.includes("![")) return markdown;
  const [, source] = splitLeadingBom(markdown);
  const edits = new Map<number, MarkdownEdit>();
  for (const block of parseMarkdownForEdits(markdown).children) {
    if (block.type === "paragraph") imageParagraphBreaks(block, source, edits);
  }
  return applyMarkdownEdits(
    markdown,
    [...edits.values()].sort((a, b) => a.start - b.start),
  );
}

function collectDefinitions(root: MarkdownNode): Map<string, string> {
  const definitions = new Map<string, string>();
  function visit(node: MarkdownNode): void {
    if (node.type === "definition") {
      const identifier = node.identifier.toUpperCase();
      if (!definitions.has(identifier)) definitions.set(identifier, node.url);
    }
    if ("children" in node) node.children.forEach(visit);
  }
  visit(root);
  return definitions;
}

function fileEmbedContent(href: string, label: string, insideLink: boolean): string {
  const text = label.replace(/[\\[\]`*_~|&<>]/g, "\\$&");
  if (insideLink) return text;
  const url = href.replace(/[\\&]/g, "\\$&").replace(/</g, "%3C").replace(/>/g, "%3E");
  return `[${text}](<${url}>)`;
}

/** Native media slots only cover standalone images; nested file embeds must become links. */
export function markdownWithFileEmbeds(
  markdown: string,
  label: (href: string, standalone: boolean) => string | null,
): { markdown: string; fileHrefs: ReadonlySet<string> } {
  const fileHrefs = new Set<string>();
  if (!markdown.includes("![")) return { markdown, fileHrefs };
  const root = parseMarkdownForEdits(markdown);
  const topLevelBlocks = new Set<MarkdownNode>(root.children);
  const definitions = collectDefinitions(root);
  const edits: MarkdownEdit[] = [];

  function visitImage(node: MarkdownImage, standalone: boolean, insideLink: boolean): void {
    const href = node.type === "image" ? node.url : definitions.get(node.identifier.toUpperCase());
    if (href === undefined) return;
    const name = label(href, standalone);
    const range = markdownOffsets(node);
    if (name === null || !range) return;

    edits.push({ ...range, content: fileEmbedContent(href, name, insideLink) });
    fileHrefs.add(href);
  }

  function visit(node: MarkdownNode, standalone: boolean, insideLink: boolean): void {
    if (isImage(node)) visitImage(node, standalone, insideLink);
    if (!("children" in node)) return;

    const hasStandaloneImage =
      node.type === "paragraph" && node.children.length === 1 && topLevelBlocks.has(node);
    const childInsideLink = insideLink || node.type === "link" || node.type === "linkReference";
    for (const child of node.children) visit(child, hasStandaloneImage, childInsideLink);
  }

  visit(root, false, false);
  return { markdown: applyMarkdownEdits(markdown, edits), fileHrefs };
}
