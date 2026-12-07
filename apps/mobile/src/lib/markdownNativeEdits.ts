import {
  absoluteFilePathMatches,
  inlineCodeFilePathCandidate,
  parseMarkdownFileLink,
} from "@t3tools/shared/markdownLinks";

import {
  applyMarkdownEdits,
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

// The native regex stops at whitespace; the shared classifier decides paths with spaces.
function isInlineCodeFileLink(code: string, fileLink: RegExp): boolean {
  return fileLink.test(code) || (/\s/.test(code) && inlineCodeFilePathCandidate(code) !== null);
}

export function markdownWithInlineFileLinks(markdown: string, fileLink: RegExp): string {
  return transformNativeMarkdown(markdown, fileLink, false);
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
  return transformNativeMarkdown(markdown, undefined, true);
}

function hasInlineCodeFileLink(markdown: string, fileLink: RegExp): boolean {
  for (const [, code] of markdown.matchAll(INLINE_CODE_SPAN)) {
    const candidate = code!.replace(INLINE_CODE_SOURCE_CONTINUATION, " ").trim();
    if (isInlineCodeFileLink(candidate, fileLink)) return true;
  }
  return false;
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
  addEdit: (edit: MarkdownEdit) => void,
): void {
  const start = node.position?.start.offset;
  if (start === undefined) return;
  const raw = source.slice(start, node.position?.end.offset);
  for (const { index, path } of absoluteFilePathMatches(raw)) {
    // Source offsets stay valid for paths whose own text needs no Markdown decoding.
    if (raw !== node.value && /[\\&]/.test(path)) continue;
    const escaped = path.replace(/[\\[\]&]/g, "\\$&");
    addEdit({
      start: start + index,
      end: start + index + path.length,
      content: `[${escaped}](<${escaped}>)`,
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
  markdown: string,
  fileLink: RegExp | undefined,
  tableBreaks: boolean,
): string {
  const breakTables = tableBreaks && mayHaveTableUnderText(markdown);
  const inlineFileLink =
    fileLink && hasInlineCodeFileLink(markdown, fileLink) ? fileLink : undefined;
  const linkProseFiles = fileLink !== undefined && absoluteFilePathMatches(markdown).length > 0;
  if (!inlineFileLink && !linkProseFiles && !breakTables) return markdown;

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

  function visitChildren(children: readonly MarkdownNode[]): void {
    let previous: MarkdownNode | undefined;
    for (const child of children) {
      const edit = breakTables ? tableBreakEdit(child, previous, source) : undefined;
      if (edit) edits.push(edit);
      visit(child);
      previous = child;
    }
  }

  function visit(node: MarkdownNode): void {
    switch (node.type) {
      case "inlineCode":
        visitInlineCode(node);
        return;
      case "text":
        if (linkProseFiles) visitProseFiles(node, source, addFileEdit);
        return;
      case "link":
      case "linkReference":
        return;
      default:
        if ("children" in node) visitChildren(node.children);
    }
  }

  visit(parseMarkdownForEdits(markdown));
  // Rewritten pipes can change table structure, so preserve the original pass ordering.
  if (breakTables && rewritesPipe)
    return markdownWithTableBreaks(applyMarkdownEdits(markdown, fileEdits));
  return applyMarkdownEdits(markdown, edits);
}
