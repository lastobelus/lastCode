import type { Root } from "mdast";
import { unified, type Processor } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import { remarkKeepWindowsProsePaths } from "@t3tools/shared/markdownWindowsPaths";
import {
  isBareLink,
  remarkEndAutolinksAtScriptPunctuation,
} from "@t3tools/shared/markdownScriptPunctuationAutolinks";
import { isWindowsAbsolutePath } from "@t3tools/shared/path";
import { mathKind, mayContainMath, parseMarkdownWithMath } from "@t3tools/shared/markdownMath";
import { hasRightToLeftLetter, textDirection } from "@t3tools/shared/textDirection";

import { decodeHtmlEntities, markdownWithHtml } from "./markdownHtml";
import { markdownWithImageParagraphs } from "./markdownImages";
import { transformNativeMarkdown } from "./markdownNativeEdits";
import {
  applyMarkdownEdits,
  isMarkdownInlineBlock,
  markdownOffsets,
  markdownParser,
  parseMarkdownForEdits,
  splitLeadingBom,
  type MarkdownEdit,
  type MarkdownNode,
} from "./markdownSource";

export { decodeHtmlEntities, markdownHtmlContent, markdownWithHtml } from "./markdownHtml";
export { markdownHtmlTags } from "./markdownHtmlTags";
export { markdownWithFileEmbeds } from "./markdownImages";
export { markdownWithInlineFileLinks, markdownWithTableBreaks } from "./markdownNativeEdits";
export { splitLeadingBom, type MarkdownNode } from "./markdownSource";

/** Reference definitions as authored, one line each, so a Windows destination keeps its backslashes. */
export function markdownReferenceDefinitions(markdown: string): string[] {
  if (!markdown.includes("]:")) return [];
  // Flattened as the renderer does it: a raw HTML block hides the definitions inside it.
  const flattened = markdownWithHtml(markdown);
  const [, source] = splitLeadingBom(flattened);
  const definitions: string[] = [];
  const visit = (node: MarkdownNode, quotes: number) => {
    if (node.type === "definition") {
      // A wrapped definition drops its indent and the enclosing quotes' markers, not a literal ">".
      const wrap = new RegExp(`(?:\\r\\n|\\r|\\n)(?:[ \\t]*>){0,${quotes}}[ \\t]*`, "g");
      definitions.push(
        source.slice(node.position?.start.offset, node.position?.end.offset).replace(wrap, " "),
      );
    }
    if (!("children" in node)) return;
    for (const child of node.children) visit(child, quotes + (node.type === "blockquote" ? 1 : 0));
  };
  visit(parseMarkdownForEdits(flattened), 0);
  return definitions;
}

/**
 * A reply split into folds and cards renders each fragment as its own document, so each one
 * carries the reply's definitions. The first definition of a label wins, so the fragment's own
 * lead: the renderer then prefers them by its own label matching, with none reimplemented here.
 */
export function withReferenceDefinitions(
  fragment: string,
  replyDefinitions: ReadonlyArray<string>,
): string {
  if (replyDefinitions.length === 0 || !fragment.includes("[")) return fragment;
  const definitions = new Set([...markdownReferenceDefinitions(fragment), ...replyDefinitions]);
  return `${[...definitions].join("\n")}\n\n${fragment}`;
}

// `>` covers a destination continued on a blockquote line.
const WINDOWS_DESTINATION = /\](?:\(|:)[\s>]*<?(?:[A-Za-z]:[\\/]|\\\\)/;

interface DestinationToken {
  readonly start: { readonly offset: number };
  readonly end: { readonly offset: number };
}

/**
 * Markdown reads `C:\work\.t3` as `C:\work.t3`. Web keeps authored Windows destinations
 * literally (see `remarkKeepWindowsPaths` in shared), so escape their backslashes to give
 * both parsers here the same path.
 * Expects authored Markdown: already escaped output would be escaped twice.
 */
function markdownWithWindowsPathDestinations(markdown: string): string {
  // Skips the extra parse for the common message that has no Windows destination.
  if (!WINDOWS_DESTINATION.test(markdown)) return markdown;
  const [, source] = splitLeadingBom(markdown);
  const edits: MarkdownEdit[] = [];
  function record(
    this: { resume(): string; sliceSerialize(token: DestinationToken): string },
    token: DestinationToken,
  ) {
    this.resume();
    const authored = this.sliceSerialize(token);
    if (!isWindowsAbsolutePath(authored) || !authored.includes("\\") || /[<>]/.test(authored))
      return;
    const start = token.start.offset;
    const end = token.end.offset;
    const escaped = authored.replaceAll("\\", "\\\\");
    // A bare destination ends at an unescaped `)`, so wrap it to keep `\)` inside.
    const angled = source[start - 1] === "<";
    edits.push({ start, end, content: angled ? escaped : `<${escaped}>` });
  }
  unified()
    .use(remarkParse)
    .use(remarkGfm)
    .use(function (this: Processor) {
      (this.data().fromMarkdownExtensions ??= []).push({
        exit: { resourceDestinationString: record, definitionDestinationString: record },
      });
    })
    .parse(markdown);
  return applyMarkdownEdits(markdown, edits);
}

// HTML wrappers can expose Markdown that wasn't in the first AST, so normalize them first.
function normalizedMarkdown(markdown: string): string {
  return markdownWithWindowsPathDestinations(markdownWithHtml(markdown));
}

const autolinkParser = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkKeepWindowsProsePaths)
  .use(remarkEndAutolinksAtScriptPunctuation);

// md4c links a bare URL only between whitespace and ASCII punctuation; ASCII neighbors it already handles.
const blocksNativeAutolink = (character: string | undefined) =>
  character !== undefined && /[^\0-\x7f\s]/u.test(character);

function mayNeedNativeAutolinks(markdown: string): boolean {
  if (!/[^\0-\x7f]/u.test(markdown)) return false;
  // A bare URL matches its source and contains no whitespace. Let the parser decide
  // where it ends if any non-ASCII text follows the scheme before the next space.
  for (const match of markdown.matchAll(/https?:\/\/\S*/gi)) {
    if (blocksNativeAutolink(markdown[match.index - 1]) || blocksNativeAutolink(match[0])) {
      return true;
    }
  }
  return false;
}

function hasBareHttpLabel(node: Extract<MarkdownNode, { type: "link" }>): boolean {
  const label = node.children.length === 1 ? node.children[0] : undefined;
  return (
    label?.type === "text" && label.value === node.url && /^https?:\/\/[^\s<>\\]+$/i.test(node.url)
  );
}

function nativeAutolinkEdit(
  node: Extract<MarkdownNode, { type: "link" }>,
  source: string,
): MarkdownEdit | undefined {
  if (!hasBareHttpLabel(node)) return undefined;
  const range = markdownOffsets(node);
  if (!range || !isBareLink(node, source)) return undefined;
  const needsWrapping =
    blocksNativeAutolink(source[range.start - 1]) || blocksNativeAutolink(source[range.end]);
  return needsWrapping ? { ...range, content: `<${node.url}>` } : undefined;
}

function blockMayContainMath(node: MarkdownNode, source: string): boolean {
  if (!isMarkdownInlineBlock(node)) return false;
  // md4c may read these delimiters as math, where URLs are not links.
  return /\$|\\[([]/.test(source.slice(node.position?.start.offset, node.position?.end.offset));
}

/**
 * Wraps bare URLs that touch CJK text or full-width punctuation as `<url>` so md4c links them,
 * ending each where web does.
 */
export function markdownWithNativeAutolinks(markdown: string): string {
  if (!mayNeedNativeAutolinks(markdown)) return markdown;
  const [, source] = splitLeadingBom(markdown);
  const edits: MarkdownEdit[] = [];

  function visit(node: MarkdownNode): void {
    if (node.type === "link") {
      const edit = nativeAutolinkEdit(node, source);
      if (edit) edits.push(edit);
      return;
    }
    if (node.type === "linkReference" || blockMayContainMath(node, source)) return;
    if ("children" in node) node.children.forEach(visit);
  }

  visit(autolinkParser.runSync(autolinkParser.parse(source), source));
  return applyMarkdownEdits(markdown, edits);
}

export function markdownForNativeParsing(markdown: string): string {
  return markdownWithImageParagraphs(markdownWithNativeAutolinks(normalizedMarkdown(markdown)));
}

export function parseMarkdownDocument(markdown: string): Root {
  return markdownParser.parse(normalizedMarkdown(markdown));
}

export function markdownForNativeRendering(markdown: string, fileLink: RegExp): string {
  return transformNativeMarkdown(markdownForNativeParsing(markdown), fileLink, true);
}

const DIRECTION_MARK = { ltr: "‎", rtl: "‏" } as const;

// Like web, an inline formula only counts when the prose around it gives no direction.
function proseText(node: MarkdownNode, skipMath: boolean): string {
  if (node.type === "text") return node.value;
  if (node.type === "inlineCode" || node.type === "code") return " ";
  if (node.type === "math") return ` ${node.value} `;
  if (node.type === "inlineMath") {
    const inline = mathKind(String(node.data?.hProperties?.className)) === "inline";
    return skipMath && inline ? " " : node.value;
  }
  if (!("children" in node)) return "";
  const text = node.children.map((child) => proseText(child, skipMath)).join("");
  return isMarkdownInlineBlock(node) ? ` ${text} ` : text;
}

// The native renderer scans inline code too when it picks a paragraph's direction.
function renderedText(node: MarkdownNode): string {
  if (node.type === "text" || node.type === "inlineCode") return node.value;
  if (!("children" in node)) return "";
  return node.children.map(renderedText).join("");
}

function isLinkNode(node: MarkdownNode): boolean {
  return node.type === "link" || node.type === "linkReference";
}

// A mark inside `[label]` or `<url>` would break the reference or autolink.
function firstLeafOffset(node: MarkdownNode): number | undefined {
  if ("children" in node && node.children.length > 0 && !isLinkNode(node))
    return firstLeafOffset(node.children[0]!);
  return node.position?.start.offset;
}

function hasRightToLeftProse(markdown: string): boolean {
  // The parser decodes numeric character references, which can spell right-to-left letters.
  return (
    hasRightToLeftLetter(markdown) ||
    (markdown.includes("&#") && hasRightToLeftLetter(decodeHtmlEntities(markdown)))
  );
}

function directionMarkEdit(
  node: MarkdownNode,
  direction: keyof typeof DIRECTION_MARK,
): MarkdownEdit | undefined {
  const offset = firstLeafOffset(node);
  const first = renderedText(node).match(/\p{L}/u)?.[0];
  if (offset === undefined || !first || textDirection(first) === direction) return undefined;
  return { start: offset, end: offset, content: DIRECTION_MARK[direction] };
}

function markBlockDirection(block: MarkdownNode, edits: MarkdownEdit[]): void {
  if (block.type === "code" || block.type === "html") return;
  const direction = textDirection(proseText(block, true)) ?? textDirection(proseText(block, false));
  if (!direction) return;

  const visit = (node: MarkdownNode): void => {
    if (isMarkdownInlineBlock(node)) {
      const edit = directionMarkEdit(node, direction);
      if (edit) edits.push(edit);
      return;
    }
    if ("children" in node) node.children.forEach(visit);
  };
  visit(block);
}

/**
 * The native renderer gives each paragraph the direction of its first letter, so an Arabic
 * line that opens with an English name renders left to right. Like the web's
 * `rehypeTextDirection`, each top-level block follows the majority of its words, and a
 * paragraph whose first letter disagrees gets a direction mark that the renderer reads first.
 */
export function markdownWithTextDirection(markdown: string, math = false): string {
  if (!hasRightToLeftProse(markdown)) return markdown;
  const edits: MarkdownEdit[] = [];
  const root =
    math && mayContainMath(markdown)
      ? parseMarkdownWithMath(markdown)
      : parseMarkdownForEdits(markdown);
  for (const block of root.children) markBlockDirection(block, edits);
  return applyMarkdownEdits(markdown, edits);
}
