import {
  absoluteFilePathMatches,
  inlineCodeFileLinkRegexFor,
  isInlineCodeFileLink,
  parseMarkdownFileLink,
} from "@t3tools/shared/markdownLinks";
import {
  markdownWithNativeAutolinks,
  mayHoldNativeMath,
  nativeAutolinkEdit,
  needsOwnAutolinkParse,
} from "@t3tools/shared/markdownNativeAutolinks";
import { isWindowsDrivePath } from "@t3tools/shared/path";

import {
  applyMarkdownEdits,
  hasCachedMarkdownParse,
  markdownOffsets,
  parseMarkdownForEdits,
  splitLeadingBom,
  type MarkdownEdit,
  type MarkdownNode,
} from "./markdownSource";

// Start only at the beginning of a backtick run to avoid retrying every suffix.
const INLINE_CODE_SPAN = /(?<!`)`+([^`]+)(?=`)/g;
const INLINE_CODE_LINE_ENDING = /\r\n|[\r\n]/g;
const INLINE_CODE_SOURCE_CONTINUATION = /(?:\r\n|[\r\n])(?:[ \t]*>[ \t]?)*/g;

/** Links file paths and writes bare URLs as explicit autolinks for md4c. */
export function markdownWithInlineFileLinks(
  markdown: string,
  fileLink: RegExp,
  documentChecks?: FileLinkChecks,
): string {
  return transformNativeMarkdown(markdown, fileLink, false, true, documentChecks);
}

// A delimiter row such as `|---|:--:|`, possibly inside a blockquote or list item.
function isTableDelimiterRow(line: string): boolean {
  if (!line.includes("-")) return false;
  const row = line.replace(/^[ \t>]+/, "").trim();
  return row
    .replace(/^\||\|$/g, "")
    .split("|")
    .every((cell) => /^:?-+:?$/.test(cell.trim()));
}

function mayHaveTableUnderText(markdown: string): boolean {
  if (!markdown.includes("|")) return false;
  const lines = markdown.split(/\r\n|\r|\n/);
  for (let index = 2; index < lines.length; index += 1) {
    if (isTableDelimiterRow(lines[index]!) && /[^\s>]/.test(lines[index - 2]!)) return true;
  }
  return false;
}

/** md4c starts tables only at paragraph starts; insert breaks to match GFM. */
export function markdownWithTableBreaks(markdown: string): string {
  return transformNativeMarkdown(markdown, undefined, true, false);
}

function hasInlineCodeFileLink(markdown: string, fileLink: RegExp): boolean {
  for (const [, code] of markdown.matchAll(INLINE_CODE_SPAN)) {
    const candidate = code!.replace(INLINE_CODE_SOURCE_CONTINUATION, " ").trim();
    if (isInlineCodeFileLink(candidate, fileLink)) return true;
  }
  return false;
}

/** Whether the native renderer needs to look for inline code or prose file links. */
export interface FileLinkChecks {
  readonly inlineCode: boolean;
  readonly prose: boolean;
}

/** Calculate checks for the whole document before preparing it in pieces. */
export function fileLinkChecks(markdown: string, fileLink: RegExp): FileLinkChecks {
  return {
    inlineCode: hasInlineCodeFileLink(markdown, fileLink),
    prose:
      absoluteFilePathMatches(markdown, fileLink !== inlineCodeFileLinkRegexFor(false)).length > 0,
  };
}

function isRenderableInlineFile(value: string, fileLink: RegExp): boolean {
  return (
    isInlineCodeFileLink(value, fileLink) &&
    parseMarkdownFileLink(value) !== null &&
    !/[<>]/.test(value)
  );
}

function inlineCodeFileEdit(
  node: Extract<MarkdownNode, { type: "inlineCode" }>,
  fileLink: RegExp,
): MarkdownEdit | undefined {
  const range = markdownOffsets(node);
  const code = node.value.replace(INLINE_CODE_LINE_ENDING, " ");
  if (!range || !isRenderableInlineFile(code, fileLink)) return undefined;
  const escaped = code.replace(/[\\[\]&|]/g, "\\$&");
  return { ...range, content: `[${escaped}](<${escaped}>)` };
}

function visitProseFiles(
  node: Extract<MarkdownNode, { type: "text" }>,
  source: string,
  drivePaths: boolean,
  addEdit: (edit: MarkdownEdit) => void,
): void {
  const start = node.position?.start.offset;
  if (start === undefined) return;
  const raw = source.slice(start, node.position?.end.offset);
  for (const { index, path } of absoluteFilePathMatches(raw, drivePaths)) {
    // Source offsets stay valid for paths whose own text needs no Markdown decoding.
    if (raw !== node.value && (isWindowsDrivePath(path) ? /&/ : /[\\&]/).test(path)) continue;
    const escaped = path.replace(/[\\[\]&]/g, "\\$&");
    addEdit({
      start: start + index,
      end: start + index + path.length,
      // A path in prose holds no escapes: `%20` in it is part of the file's name.
      content: `[${escaped}](<${escaped.replaceAll("%", "%25")}>)`,
    });
  }
}

function endsOnPreviousLine(node: MarkdownNode | undefined, line: number): boolean {
  return node?.type === "paragraph" && node.position?.end.line === line - 1;
}

function authoredLineStart(source: string, offset: number): number {
  let start = offset;
  while (start > 0 && !/[\r\n]/.test(source[start - 1]!)) start -= 1;
  return start;
}

function tableBreakEdit(
  child: MarkdownNode,
  previous: MarkdownNode | undefined,
  source: string,
): MarkdownEdit | undefined {
  if (child.type !== "table") return undefined;
  const start = child.position?.start;
  if (start?.offset === undefined || !endsOnPreviousLine(previous, start.line)) return undefined;

  const lineStart = authoredLineStart(source, start.offset);
  // Replace only the container prefix, leaving cell edits disjoint from the table break.
  const [, header = "", , ending = "\n", markers = ""] =
    /^([ \t>]*)([^\r\n]*)(\r\n|\r|\n)([ \t>]*)/.exec(source.slice(lineStart)) ?? [];
  return {
    start: lineStart,
    end: lineStart + header.length,
    content: `${markers.trimEnd()}${ending}${markers}`,
  };
}

export function transformNativeMarkdown(
  input: string,
  fileLink: RegExp | undefined,
  tableBreaks: boolean,
  autolinks: boolean,
  documentChecks?: FileLinkChecks,
): string {
  // Use a separate parse only when ending URLs at script punctuation changes the tree.
  const ownAutolinkParse = autolinks && needsOwnAutolinkParse(input);
  const markdown = ownAutolinkParse ? markdownWithNativeAutolinks(input) : input;
  const linkUrls = autolinks && !ownAutolinkParse && /https?:\/\//i.test(markdown);
  const breakTables = tableBreaks && mayHaveTableUnderText(markdown);
  const checks = fileLink === undefined ? undefined : fileLinkChecks(markdown, fileLink);
  const inlineFileLink = checks?.inlineCode || documentChecks?.inlineCode ? fileLink : undefined;
  const drivePaths = fileLink !== inlineCodeFileLinkRegexFor(false);
  const linkProseFiles = checks !== undefined && (checks.prose || documentChecks?.prose === true);
  if (!inlineFileLink && !linkProseFiles && !breakTables) {
    if (!linkUrls) return markdown;
    if (!hasCachedMarkdownParse(markdown)) return markdownWithNativeAutolinks(markdown);
  }

  const [, source] = splitLeadingBom(markdown);
  const edits: MarkdownEdit[] = [];
  const fileEdits: MarkdownEdit[] = [];
  let rewritesPipe = false;

  function addFileEdit(edit: MarkdownEdit): void {
    edits.push(edit);
    fileEdits.push(edit);
  }

  function visitInlineCode(node: Extract<MarkdownNode, { type: "inlineCode" }>): void {
    const edit = inlineFileLink && inlineCodeFileEdit(node, inlineFileLink);
    if (!edit) return;
    addFileEdit(edit);
    if (node.value.includes("|")) rewritesPipe = true;
  }

  function visitChildren(children: readonly MarkdownNode[], inMath: boolean): void {
    children.forEach((child, index) => {
      const edit = breakTables ? tableBreakEdit(child, children[index - 1], source) : undefined;
      if (edit) edits.push(edit);
      const next = children[index + 1];
      const urlEdit =
        linkUrls && !inMath && child.type === "link"
          ? nativeAutolinkEdit(child, next?.type === "root" ? undefined : next, source)
          : null;
      if (urlEdit) addFileEdit(urlEdit);
      visit(child, inMath);
    });
  }

  function visit(node: MarkdownNode, inMath = false): void {
    switch (node.type) {
      case "inlineCode":
        visitInlineCode(node);
        return;
      case "text":
        if (linkProseFiles) visitProseFiles(node, source, drivePaths, addFileEdit);
        return;
      case "link":
      case "linkReference":
        return;
      default:
        if ("children" in node)
          visitChildren(node.children, inMath || (linkUrls && mayHoldNativeMath(node, source)));
    }
  }

  visit(parseMarkdownForEdits(markdown));
  // Rewritten pipes can change table structure, so preserve the original pass ordering.
  if (breakTables && rewritesPipe)
    return markdownWithTableBreaks(applyMarkdownEdits(markdown, fileEdits));
  return applyMarkdownEdits(markdown, edits);
}
