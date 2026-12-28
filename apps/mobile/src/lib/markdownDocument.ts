import type { Root } from "mdast";
import { unified, type Processor } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import { isWindowsAbsolutePath } from "@t3tools/shared/path";
import { mayContainMath } from "@t3tools/shared/markdownDisplayMath";
import { mathKind, parseMarkdownWithMath } from "@t3tools/shared/markdownMath";
import { DIRECTION_MARK, hasRightToLeftLetter, textDirection } from "@t3tools/shared/textDirection";
import { decodeHtmlEntities, markdownWithHtml } from "./markdownHtml";
import { markdownWithImageParagraphs } from "./markdownImages";
import { transformNativeMarkdown, type FileLinkChecks } from "./markdownNativeEdits";
import {
  applyMarkdownEdits,
  isMarkdownInlineBlock,
  markdownParser,
  parseMarkdownForEdits,
  splitLeadingBom,
  type MarkdownEdit,
  type MarkdownNode,
} from "./markdownSource";

export { markdownWithNativeAutolinks } from "@t3tools/shared/markdownNativeAutolinks";
export {
  decodeHtmlEntities,
  markdownHasHtml,
  markdownHtmlContent,
  markdownWithHtml,
} from "./markdownHtml";
export { markdownHtmlTags } from "./markdownHtmlTags";
export { markdownWithFileEmbeds } from "./markdownImages";
export {
  fileLinkChecks,
  markdownWithInlineFileLinks,
  markdownWithTableBreaks,
  type FileLinkChecks,
} from "./markdownNativeEdits";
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

export function markdownForNativeParsing(markdown: string): string {
  return markdownWithImageParagraphs(normalizedMarkdown(markdown));
}

export function parseMarkdownDocument(markdown: string): Root {
  return markdownParser.parse(normalizedMarkdown(markdown));
}

export function markdownForNativeRendering(
  markdown: string,
  fileLink: RegExp | undefined,
  documentChecks?: FileLinkChecks,
): string {
  return transformNativeMarkdown(
    markdownForNativeParsing(markdown),
    fileLink,
    true,
    true,
    documentChecks,
  );
}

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
