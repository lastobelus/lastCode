import { isWindowsAbsolutePath } from "@t3tools/shared/path";
import { characterEntities } from "character-entities";

import { markdownHtmlTags } from "./markdownHtmlTags";
import {
  applyMarkdownEdits,
  markdownOffsets,
  parseMarkdownForEdits,
  splitLeadingBom,
  type MarkdownEdit,
  type MarkdownNode,
} from "./markdownSource";

function decodeCodePoint(codePoint: number, entity: string): string {
  if (!Number.isInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff) {
    return entity;
  }
  return String.fromCodePoint(codePoint);
}

export function decodeHtmlEntities(value: string): string {
  return value.replace(
    /&(?:#(\d+)|#[xX]([0-9a-fA-F]+)|([a-zA-Z][a-zA-Z0-9]+));/g,
    (
      entity,
      decimal: string | undefined,
      hexadecimal: string | undefined,
      named: string | undefined,
    ) => {
      if (decimal) return decodeCodePoint(Number.parseInt(decimal, 10), entity);
      if (hexadecimal) return decodeCodePoint(Number.parseInt(hexadecimal, 16), entity);
      return named && Object.hasOwn(characterEntities, named) ? characterEntities[named]! : entity;
    },
  );
}

function attribute(tag: string, name: string): string | null {
  const attributes = /([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g;
  for (const match of tag.matchAll(attributes)) {
    if (match[1]?.toLowerCase() === name) {
      return decodeHtmlEntities(match[2] ?? match[3] ?? match[4] ?? "");
    }
  }
  return null;
}

function markdownDestination(url: string): string {
  const normalized = url.replace(/[\r\n]/g, "");
  const escaped = normalized.replace(/&/g, isWindowsAbsolutePath(normalized) ? "&amp;" : "\\&");
  return `<${escaped.replace(/</g, "%3C").replace(/>/g, "%3E").replace(/\|/g, "%7C")}>`;
}

const ANCHOR_TAG = /^<\/?a[\s/>]/i;

/** Replacements for the anchor tags still ahead, and how many emitted links are open. */
type AnchorState = { readonly pending: string[]; open: number; lineEnd?: boolean };

// Code spans keep their text; an odd trailing backslash would escape the closing "]".
function escapeLinkLabel(text: string): string {
  return text
    .replace(/(`+)[\s\S]*?\1|\\*[[\]]/g, (match) =>
      match.startsWith("`") || match.length % 2 === 0
        ? match
        : `${match.slice(0, -1)}\\${match.slice(-1)}`,
    )
    .replace(/\\+$/, (slashes) => (slashes.length % 2 ? `${slashes}\\` : slashes));
}

// A blank line inside a link label would end the paragraph before its "]", so after a line end
// the label drops the whitespace and writes a `<br>` as a `\` break, which is not blank.
function labelOutput(output: string, anchors: AnchorState): string {
  const label = anchors.lineEnd ? output.replace(/^[ \t\r\n]+$|^(?:[ \t]*[\r\n])+/, "") : output;
  if (label) anchors.lineEnd = /[\r\n][ \t]*$/.test(label);
  return label;
}

// An unescaped "!" before the inserted "[" would turn the link into an image.
function bangBefore(text: string, index: number): boolean {
  if (text[index - 1] !== "!") return false;
  let backslashes = 0;
  while (text[index - 2 - backslashes] === "\\") backslashes += 1;
  return backslashes % 2 === 0;
}

/**
 * Pairs `<a>` tags in order. Only a closed anchor with an http(s) or mailto href becomes a
 * Markdown link; any other anchor keeps its text unlinked.
 */
function anchorMarkdown(tags: readonly string[]): AnchorState {
  const replacements = tags.map(() => "");
  const open: Array<{ index: number; href: string | undefined }> = [];
  tags.forEach((tag, index) => {
    if (tag[1] !== "/") {
      const href = attribute(tag, "href")?.trim();
      open.push({ index, href: href && /^(?:https?|mailto):/i.test(href) ? href : undefined });
      return;
    }
    const opening = open.pop();
    if (!opening?.href) return;
    replacements[opening.index] = "[";
    replacements[index] = `](${markdownDestination(opening.href)})`;
  });
  return { pending: replacements, open: 0 };
}

/**
 * Called only for parsed HTML nodes, so Markdown code examples keep their literal tags.
 * `anchors` is shared across sibling inline HTML nodes because each of those carries a single tag.
 */
export function markdownHtmlContent(
  content: string,
  options: { readonly anchors?: AnchorState; readonly inTableCell?: boolean } = {},
): string {
  const tags = markdownHtmlTags(content);
  const anchors =
    options.anchors ??
    anchorMarkdown(tags.map((tag) => tag[0]).filter((tag) => ANCHOR_TAG.test(tag)));
  let result = "";
  let end = 0;
  for (const match of tags) {
    const text = content.slice(end, match.index);
    result += anchors.open > 0 ? labelOutput(escapeLinkLabel(text), anchors) : text;
    const replacement = htmlTagMarkdown(match[0], anchors, options);
    if (replacement === "[" && bangBefore(result, result.length))
      result = `${result.slice(0, -1)}\\!`;
    result +=
      anchors.open > 0
        ? labelOutput(
            /[\s[]/.test(result.at(-1) ?? "") ? replacement.replace(/^ (?! )/, "") : replacement,
            anchors,
          )
        : replacement;
    end = match.index + match[0].length;
  }
  const text = content.slice(end);
  return result + (anchors.open > 0 ? labelOutput(escapeLinkLabel(text), anchors) : text);
}

function htmlAnchorMarkdown(anchors: AnchorState): string {
  const replacement = anchors.pending.shift() ?? "";
  if (replacement === "[") anchors.open += 1;
  else if (replacement) anchors.open -= 1;
  return replacement;
}

function htmlImageMarkdown(tag: string): string {
  const src = attribute(tag, "src");
  if (!src) return "";
  const alt = (attribute(tag, "alt") ?? "").replace(/[\\[\]&]/g, "\\$&");
  return `![${alt}](${markdownDestination(src)})`;
}

function htmlTagMarkdown(
  tag: string,
  anchors: AnchorState,
  options: { readonly inTableCell?: boolean },
): string {
  if (tag.startsWith("<!--")) return "";
  if (ANCHOR_TAG.test(tag)) return htmlAnchorMarkdown(anchors);
  if (/^<img\b/i.test(tag)) return htmlImageMarkdown(tag);
  return htmlBreakMarkdown(tag, anchors, options);
}

function htmlBreakMarkdown(
  tag: string,
  anchors: AnchorState,
  options: { readonly inTableCell?: boolean },
): string {
  // A raw newline would end the table row; both parsers decode this reference inside the cell.
  const cellBreak = "&#10;";
  // A blank line inside an open link label would end the paragraph before its "]".
  const blockBreak = anchors.open > 0 ? " " : options.inTableCell ? cellBreak : "\n\n";
  if (/^<summary\b/i.test(tag)) return `${blockBreak}**`;
  if (/^<\/summary\s*>/i.test(tag)) return `**${blockBreak}`;
  // An HTML parser reads </br> as <br>.
  if (/^<\/?br[\s/>]/i.test(tag))
    return options.inTableCell ? cellBreak : anchors.open > 0 && anchors.lineEnd ? "\\\n" : "  \n";
  if (/^<\/?(?:p|div|details)\b/i.test(tag)) return blockBreak;
  return "";
}

function siblingAnchors(
  parent: Extract<MarkdownNode, { children: unknown }>,
): AnchorState | undefined {
  switch (parent.type) {
    case "root":
    case "blockquote":
    case "listItem":
      return undefined;
  }
  // Inline HTML arrives one tag per node, so anchors pair across phrasing siblings.
  return anchorMarkdown(
    parent.children.flatMap((child) => {
      if (child.type !== "html") return [];
      return markdownHtmlTags(child.value)
        .map((tag) => tag[0])
        .filter((tag) => ANCHOR_TAG.test(tag));
    }),
  );
}

interface HtmlEdits {
  readonly source: string;
  readonly edits: MarkdownEdit[];
}

interface HtmlContext {
  readonly anchors?: AnchorState;
  readonly inTableCell: boolean;
  readonly linkLabel: boolean;
}

function escapeHtmlLinkLabel(
  node: MarkdownNode,
  linkLabel: boolean,
  anchors: AnchorState | undefined,
  { source, edits }: HtmlEdits,
): void {
  if (!linkLabel) return;
  const range = markdownOffsets(node);
  if (!range) return;
  const authored = source.slice(range.start, range.end);
  const escaped = escapeLinkLabel(authored);
  const content = anchors?.open ? labelOutput(escaped, anchors) : escaped;
  if (content !== authored) edits.push({ ...range, content });
}

function editsForHtml(
  node: Extract<MarkdownNode, { type: "html" }>,
  context: HtmlContext,
  { source, edits }: HtmlEdits,
): void {
  const content = markdownHtmlContent(node.value, context);
  const range = markdownOffsets(node);
  if (!range) return;
  // Text before an outermost link is never edited, so this edit cannot overlap another.
  const startsOuterLink = !context.linkLabel && content.startsWith("[");
  if (startsOuterLink && bangBefore(source, range.start))
    edits.push({ start: range.start - 1, end: range.start, content: "\\!" });
  edits.push({ ...range, content });
}

function visitHtmlChildren(node: MarkdownNode, context: HtmlContext, document: HtmlEdits): void {
  if (!("children" in node)) return;
  const inTableCell = context.inTableCell || node.type === "tableCell";
  const anchors = siblingAnchors(node);
  for (const child of node.children) {
    const linkLabel = context.linkLabel || (anchors?.open ?? 0) > 0;
    switch (child.type) {
      case "html":
        editsForHtml(child, { anchors, inTableCell, linkLabel }, document);
        break;
      case "text":
        escapeHtmlLinkLabel(child, linkLabel, anchors, document);
        break;
      default:
        if (anchors) anchors.lineEnd = child.type === "break";
        visitHtmlChildren(child, { inTableCell, linkLabel }, document);
    }
  }
}

export function markdownWithHtml(markdown: string): string {
  if (!/<(?:!--|\/?[a-z])/i.test(markdown)) return markdown;
  const [, source] = splitLeadingBom(markdown);
  const edits: MarkdownEdit[] = [];
  visitHtmlChildren(
    parseMarkdownForEdits(markdown),
    { inTableCell: false, linkLabel: false },
    { source, edits },
  );
  return applyMarkdownEdits(markdown, edits);
}
