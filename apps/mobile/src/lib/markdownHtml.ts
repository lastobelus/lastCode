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

/** One replacement per tag, taken in order; a cursor because `shift` copies a large array. */
type TagReplacements = { readonly pending: readonly string[]; next: number };

function nextReplacement(replacements: TagReplacements): string {
  return replacements.pending[replacements.next++] ?? "";
}

/** Replacements for the anchor tags, how many emitted links are open, and whether the label's output ends a line. */
type AnchorState = TagReplacements & { open: number; lineEnd?: boolean };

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
  return { pending: replacements, next: 0, open: 0 };
}

const RUBY_TAG = /^<\/?(?:ruby|rt|rp)[\s/>]/i;

/**
 * Brackets each `<rt>` reading of a `<ruby>` that has no `<rp>` fallback, so the reading stays
 * apart from its base text. An `<rp>` already supplies its own brackets as kept text.
 */
function rubyMarkdown(tags: readonly string[]): TagReplacements {
  const replacements = tags.map(() => "");
  let ruby: { readings: number[]; fallback: boolean; reading?: number } | undefined;
  tags.forEach((tag, index) => {
    const name = /^<\/?([a-z]+)/i.exec(tag)![1]!.toLowerCase();
    const closing = tag[1] === "/";
    if (name === "ruby" && !closing) ruby = { readings: [], fallback: false };
    if (!ruby) return;
    if (name === "rp") ruby.fallback = true;
    if (name === "rt" && !closing) ruby.reading = index;
    // `</ruby>` also ends a reading whose `</rt>` was omitted.
    if (closing && name !== "rp" && ruby.reading !== undefined) {
      ruby.readings.push(ruby.reading, index);
      ruby.reading = undefined;
    }
    if (name !== "ruby" || !closing) return;
    if (!ruby.fallback)
      ruby.readings.forEach((tagIndex, position) => {
        replacements[tagIndex] = position % 2 ? ")" : " (";
      });
    ruby = undefined;
  });
  return { pending: replacements, next: 0 };
}

const RUBY_TAGS = /(?:<\/?(?:ruby|rt|rp)(?:[\s/][^>]*)?>)*/iy;

// A space before a closing `**`, `*` or `~~` would stop it closing, and so would `)` before
// a letter, so a zero-width space stands between them.
function readingEnd(text: string, index: number, following?: { text: string; index: number }) {
  RUBY_TAGS.lastIndex = index;
  RUBY_TAGS.test(text);
  if (RUBY_TAGS.lastIndex >= text.length && following)
    return readingEnd(following.text, following.index);
  const next = text[RUBY_TAGS.lastIndex];
  if (next === undefined || /\s/.test(next)) return ")";
  return /[*_~]/.test(next) ? ")\u200B" : ") ";
}

/**
 * Called only for parsed HTML nodes, so Markdown code examples keep their literal tags.
 * `anchors` is shared across sibling inline HTML nodes because each of those carries a single tag.
 */
export function markdownHtmlContent(
  content: string,
  options: {
    readonly anchors?: AnchorState;
    readonly ruby?: TagReplacements;
    /** Where the source continues after `content`. */
    readonly following?: { text: string; index: number };
    readonly inTableCell?: boolean;
    /** `markdownHtmlTags(content)`, when the caller already has it. */
    readonly tags?: readonly RegExpExecArray[] | undefined;
  } = {},
): string {
  const tags = options.tags ?? markdownHtmlTags(content);
  const anchors =
    options.anchors ??
    anchorMarkdown(tags.map((tag) => tag[0]).filter((tag) => ANCHOR_TAG.test(tag)));
  const ruby =
    options.ruby ?? rubyMarkdown(tags.map((tag) => tag[0]).filter((tag) => RUBY_TAG.test(tag)));
  // Kept as non-empty parts: reading the end of a `+=`-built string makes V8 copy all of it.
  const result: string[] = [];
  const append = (part: string) => {
    if (part) result.push(part);
  };
  let end = 0;
  for (const match of tags) {
    const text = content.slice(end, match.index);
    append(anchors.open > 0 ? labelOutput(escapeLinkLabel(text), anchors) : text);
    let replacement = htmlTagMarkdown(match[0], anchors, ruby, options);
    if (replacement === ")" && RUBY_TAG.test(match[0]))
      replacement = readingEnd(content, match.index + match[0].length, options.following);
    if (replacement === "[" && partsEndInBang(result))
      result[result.length - 1] = `${result.at(-1)!.slice(0, -1)}\\!`;
    append(
      anchors.open > 0
        ? labelOutput(
            // A block tag's lone space is dropped here, but a `<br>` needs both spaces of "  \n".
            /[\s[]/.test(result.at(-1)?.at(-1) ?? "")
              ? replacement.replace(/^ (?! )/, "")
              : replacement,
            anchors,
          )
        : replacement,
    );
    end = match.index + match[0].length;
  }
  const text = content.slice(end);
  append(anchors.open > 0 ? labelOutput(escapeLinkLabel(text), anchors) : text);
  return result.join("");
}

/** `bangBefore` at the end of the joined parts, without joining them. */
function partsEndInBang(parts: readonly string[]): boolean {
  if (parts.at(-1)?.at(-1) !== "!") return false;
  let backslashes = 0;
  for (let index = parts.length - 1; index >= 0; index -= 1) {
    const part = parts[index]!;
    let position = part.length - (index === parts.length - 1 ? 2 : 1);
    while (position >= 0 && part[position] === "\\") {
      backslashes += 1;
      position -= 1;
    }
    if (position >= 0) break;
  }
  return backslashes % 2 === 0;
}

function htmlAnchorMarkdown(anchors: AnchorState): string {
  const replacement = nextReplacement(anchors);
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
  ruby: TagReplacements,
  options: { readonly inTableCell?: boolean },
): string {
  if (tag.startsWith("<!--")) return "";
  if (RUBY_TAG.test(tag)) return nextReplacement(ruby);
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

function siblingHtmlTags(
  parent: Extract<MarkdownNode, { children: unknown }>,
  childTags: Map<MarkdownNode, RegExpExecArray[]>,
) {
  switch (parent.type) {
    case "root":
    case "blockquote":
    case "listItem":
      return undefined;
  }
  // Inline HTML arrives one tag per node, so these tags pair across phrasing siblings.
  return parent.children.flatMap((child) => {
    if (child.type !== "html") return [];
    const tags = markdownHtmlTags(child.value);
    childTags.set(child, tags);
    return tags.map((tag) => tag[0]);
  });
}

interface HtmlEdits {
  readonly source: string;
  readonly edits: MarkdownEdit[];
}

interface HtmlContext {
  readonly anchors?: AnchorState;
  readonly ruby?: TagReplacements;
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
  tags: readonly RegExpExecArray[] | undefined,
  { source, edits }: HtmlEdits,
): void {
  const range = markdownOffsets(node);
  const content = markdownHtmlContent(node.value, {
    ...context,
    tags,
    following: range ? { text: source, index: range.end } : undefined,
  });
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
  const childTags = new Map<MarkdownNode, RegExpExecArray[]>();
  const tags = siblingHtmlTags(node, childTags);
  const anchors = tags ? anchorMarkdown(tags.filter((tag) => ANCHOR_TAG.test(tag))) : undefined;
  const ruby = tags ? rubyMarkdown(tags.filter((tag) => RUBY_TAG.test(tag))) : undefined;
  for (const child of node.children) {
    const linkLabel = context.linkLabel || (anchors?.open ?? 0) > 0;
    switch (child.type) {
      case "html":
        editsForHtml(
          child,
          { anchors, ruby, inTableCell, linkLabel },
          childTags.get(child),
          document,
        );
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

const MAY_HOLD_HTML = /<(?:!--|\/?[a-z])/i;

/** Whether the HTML pass has a tag or comment outside code to rewrite. */
export function markdownHasHtml(markdown: string): boolean {
  if (!MAY_HOLD_HTML.test(markdown)) return false;
  const holdsHtml = (node: MarkdownNode): boolean =>
    node.type === "html" || ("children" in node && node.children.some(holdsHtml));
  return holdsHtml(parseMarkdownForEdits(markdown));
}

export function markdownWithHtml(markdown: string): string {
  if (!MAY_HOLD_HTML.test(markdown)) return markdown;
  const [, source] = splitLeadingBom(markdown);
  const edits: MarkdownEdit[] = [];
  visitHtmlChildren(
    parseMarkdownForEdits(markdown),
    { inTableCell: false, linkLabel: false },
    { source, edits },
  );
  return applyMarkdownEdits(markdown, edits);
}
