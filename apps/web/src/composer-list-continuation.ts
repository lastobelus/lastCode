import { collectMarkdownSourceRanges } from "@t3tools/shared/lastcodeMarkdownSourceRanges";
import { splitPromptIntoComposerSegments } from "@t3tools/client-runtime/composer-editor/mentions";

/**
 * Shared source edits keep continuation and indentation identical in both composer modes.
 * Shift+Enter continues or exits lists/quotes; Tab indents literal Markdown.
 */

export interface ComposerListEdit {
  /** Expanded (plain string) offsets into the prompt. */
  start: number;
  end: number;
  replacement: string;
  /** Expanded caret offset after the edit is applied. */
  cursorAfter: number;
}

type ListMarker =
  | {
      kind: "ordered";
      indent: string;
      numberText: string;
      delimiter: "." | ")";
      space: string;
      task: boolean;
    }
  | { kind: "task"; indent: string; bullet: string; space: string }
  | { kind: "bullet"; indent: string; bullet: string; space: string };

interface ParsedListMarker {
  marker: ListMarker;
  markerEnd: number;
  /** Column a nested item must reach to belong to this item. */
  contentColumn: number;
}

const TASK_CHECKBOX = /^\[[ xX]\]((?:[ \t]+)|\s*$)/;

function parseListMarker(line: string): ParsedListMarker | null {
  const indent = line.match(/^[ \t]*/)?.[0] ?? "";
  const rest = line.slice(indent.length);
  const ordered = rest.match(/^(\d{1,9})([.)])((?:[ \t]+)|\s*$)/);
  if (ordered && ordered[1] !== undefined && ordered[2] !== undefined) {
    const space = ordered[3] ?? "";
    const checkbox = space === "" ? null : rest.slice(ordered[0].length).match(TASK_CHECKBOX);
    return {
      marker: {
        kind: "ordered",
        indent,
        numberText: ordered[1],
        delimiter: ordered[2] === ")" ? ")" : ".",
        space: checkbox ? (checkbox[1] ?? "") : space,
        task: checkbox !== null,
      },
      markerEnd: indent.length + ordered[0].length + (checkbox?.[0].length ?? 0),
      contentColumn: contentColumn(indent, ordered[1].length + 1, space),
    };
  }
  const bullet = rest.match(/^([-*+])((?:[ \t]+)|\s*$)/);
  if (!bullet || bullet[1] === undefined) return null;
  const space = bullet[2] ?? "";
  const checkbox = space === "" ? null : rest.slice(bullet[0].length).match(TASK_CHECKBOX);
  const task = checkbox !== null && indentWidth(space, indentWidth(indent) + 1) <= 4;
  return {
    marker: {
      kind: task ? "task" : "bullet",
      indent,
      bullet: bullet[1],
      space: task ? (checkbox[1] ?? "") : space,
    },
    markerEnd: indent.length + bullet[0].length + (task ? checkbox[0].length : 0),
    // The checkbox is item content, so a task's content starts after its bullet.
    contentColumn: contentColumn(indent, 1, space),
  };
}

// CommonMark content follows 1-4 columns of padding; wider padding is code, so the content
// column sits one column past the marker.
export function contentColumn(indent: string, markerWidth: number, padding: string): number {
  const markerEnd = indentWidth(indent) + markerWidth;
  const space = indentWidth(padding, markerEnd);
  return markerEnd + (space >= 1 && space <= 4 ? space : 1);
}

// CommonMark ordered markers allow at most nine digits.
const MAX_ORDERED_MARKER = 999_999_999;

/** Keep every typed quote marker and its spacing, including nested prefixes. */
function quotePrefix(line: string): string | null {
  return /^ {0,3}(?:>[ \t]*)+/.exec(line)?.[0] ?? null;
}

/**
 * The ordered marker that follows `3.` or `09)`: one higher, same delimiter,
 * zero padding kept, and the marker repeated if advancing would exceed nine digits. Shared
 * with the rich editor's native split so both modes count the same way.
 */
export function nextOrderedMarkerText(marker: string): string {
  const numberText = marker.slice(0, -1);
  const delimiter = marker.slice(-1);
  const next = String(Number.parseInt(numberText, 10) + 1).padStart(numberText.length, "0");
  return `${next.length <= 9 ? next : numberText}${delimiter}`;
}

function nextMarkerText(marker: ListMarker): string {
  if (marker.kind === "ordered") {
    const next = nextOrderedMarkerText(`${marker.numberText}${marker.delimiter}`);
    return `${marker.indent}${next} ${marker.task ? "[ ] " : ""}`;
  }
  if (marker.kind === "task") {
    return `${marker.indent}${marker.bullet} [ ] `;
  }
  return `${marker.indent}${marker.bullet} `;
}

// Markdown tabs advance to the next four-column stop.
export function indentWidth(line: string, fromColumn = 0): number {
  let column = fromColumn;
  for (const char of line) {
    if (char === " ") column += 1;
    else if (char === "\t") column += 4 - (column % 4);
    else break;
  }
  return column - fromColumn;
}

interface RenumberedItems {
  end: number;
  text: string;
}

function renumberFollowingItems(
  value: string,
  afterLineEnd: number,
  marker: Extract<ListMarker, { kind: "ordered" }>,
  tokens: ReturnType<typeof inlineTokenRanges>,
  quote: string,
  startExpected = Number.parseInt(marker.numberText, 10) + 2,
): RenumberedItems | null {
  const baseWidth = indentWidth(marker.indent);
  const parts: string[] = [];
  // Track the original content columns: a tab after a marker can absorb a width change.
  const parents: Array<{ column: number; shift: number }> = [];
  let expected = startExpected;
  let position = afterLineEnd;
  let copiedUntil = afterLineEnd;
  let tokenIndex = 0;
  while (position < value.length && expected <= MAX_ORDERED_MARKER) {
    const lineStart = position + 1;
    const nextBreak = value.indexOf("\n", lineStart);
    const lineEnd = nextBreak === -1 ? value.length : nextBreak;
    position = lineEnd;
    let token = tokens[tokenIndex];
    while (token && token.end <= lineStart) {
      tokenIndex += 1;
      token = tokens[tokenIndex];
    }
    // A newline inside a chip does not start a list item.
    if (token && token.start < lineStart) continue;

    const sourceLine = value.slice(lineStart, lineEnd);
    if ((quotePrefix(sourceLine) ?? "") !== quote) break;
    const line = sourceLine.slice(quote.length);
    const width = indentWidth(line);
    if (line.trim() === "" || width < baseWidth) break;
    while (parents.length && parents[parents.length - 1]!.column > width) parents.pop();
    if (width > baseWidth) {
      const parent = parents.at(-1);
      if (!parent?.shift) continue;
      const indent = line.match(/^[ \t]*/)?.[0] ?? "";
      const moved = " ".repeat(width + parent.shift);
      parts.push(value.slice(copiedUntil, lineStart), moved);
      copiedUntil = lineStart + indent.length;
      const child = parseListMarker(line);
      if (child) {
        const after = parseListMarker(moved + line.slice(indent.length))!;
        parents.push({
          column: child.contentColumn,
          shift: after.contentColumn - child.contentColumn,
        });
      }
      continue;
    }
    const parsed = parseListMarker(line);
    if (parsed?.marker.kind !== "ordered" || parsed.marker.delimiter !== marker.delimiter) break;

    const current = parsed.marker;
    const numberStart = lineStart + quote.length + current.indent.length;
    const numberEnd = numberStart + current.numberText.length;
    const replacement = current.numberText.startsWith("0")
      ? String(expected).padStart(current.numberText.length, "0")
      : String(expected);
    if (replacement !== current.numberText) {
      parts.push(value.slice(copiedUntil, numberStart), replacement);
      copiedUntil = numberEnd;
      if (replacement.length !== current.numberText.length) {
        const after = parseListMarker(
          current.indent + replacement + value.slice(numberEnd, lineEnd),
        )!;
        parents.push({
          column: parsed.contentColumn,
          shift: after.contentColumn - parsed.contentColumn,
        });
      }
    }
    expected += 1;
  }
  return parts.length === 0 ? null : { end: copiedUntil, text: parts.join("") };
}

function includeRenumberedItems(
  value: string,
  lineEnd: number,
  edit: ComposerListEdit,
  following: RenumberedItems | null,
): ComposerListEdit {
  if (!following) return edit;
  return {
    ...edit,
    end: following.end,
    replacement: edit.replacement + value.slice(edit.end, lineEnd) + following.text,
  };
}

function inlineTokenRanges(value: string): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = [];
  let offset = 0;
  for (const segment of splitPromptIntoComposerSegments(value)) {
    const end = offset + (segment.type === "text" ? segment.text : segment.source).length;
    if (segment.type !== "text") ranges.push({ start: offset, end });
    offset = end;
  }
  return ranges;
}

function isInsideInlineToken(
  tokens: ReturnType<typeof inlineTokenRanges>,
  cursor: number,
): boolean {
  return tokens.some((range) => cursor > range.start && cursor < range.end);
}

function currentLine(value: string, cursor: number): { start: number; end: number; text: string } {
  const start = value.lastIndexOf("\n", cursor - 1) + 1;
  const endIndex = value.indexOf("\n", cursor);
  const end = endIndex === -1 ? value.length : endIndex;
  return { start, end, text: value.slice(start, end) };
}

function* listMarkersAbove(
  value: string,
  lineStart: number,
  tokens: ReturnType<typeof inlineTokenRanges>,
  quote: string,
): Generator<ParsedListMarker> {
  let tokenIndex = tokens.length - 1;
  while (lineStart > 0) {
    const lineEnd = lineStart - 1;
    lineStart = value.lastIndexOf("\n", lineEnd - 1) + 1;
    // A newline inside a chip does not start a list item.
    for (let token = tokens[tokenIndex]; token; token = tokens[tokenIndex]) {
      if (token.start >= lineStart) tokenIndex -= 1;
      else if (token.end > lineStart) lineStart = value.lastIndexOf("\n", token.start - 1) + 1;
      else break;
    }
    const sourceLine = value.slice(lineStart, lineEnd);
    if ((quotePrefix(sourceLine) ?? "") !== quote) return;
    const parsed = parseListMarker(sourceLine.slice(quote.length));
    if (!parsed) return;
    yield parsed;
  }
}

function parentMarker(
  value: string,
  lineStart: number,
  marker: ListMarker,
  tokens: ReturnType<typeof inlineTokenRanges>,
  quote: string,
): ListMarker | null {
  const width = indentWidth(marker.indent);
  for (const above of listMarkersAbove(value, lineStart, tokens, quote)) {
    if (indentWidth(above.marker.indent) < width) return above.marker;
  }
  return null;
}

function nestedNumber(
  marker: ListMarker,
  previousChild: ListMarker | undefined,
): { replacedLength: number; text: string } {
  if (marker.kind !== "ordered") return { replacedLength: 0, text: "" };
  const continues =
    previousChild?.kind === "ordered" && previousChild.delimiter === marker.delimiter;
  return {
    replacedLength: marker.numberText.length,
    text: continues
      ? nextOrderedMarkerText(`${previousChild.numberText}${marker.delimiter}`).slice(0, -1)
      : "1",
  };
}

/**
 * Shift+Enter on a list or quote line: continue its marker, or remove the
 * marker when the line is empty. Carets inside markers or inline chips and
 * other lines fall through to a plain newline.
 */
export function listContinuationForEnter(value: string, cursor: number): ComposerListEdit | null {
  if (!Number.isInteger(cursor) || cursor < 0 || cursor > value.length) return null;
  const line = currentLine(value, cursor);
  const quote = quotePrefix(line.text) ?? "";
  const parsed = parseListMarker(line.text.slice(quote.length));
  if (quote === "" && (!parsed || parsed.marker.space === "")) return null;
  const markerStart = line.start + quote.length;
  const markerEnd = markerStart + (parsed?.markerEnd ?? 0);
  if (cursor < markerEnd) return null;
  const tokens = inlineTokenRanges(value);
  if (isInsideInlineToken(tokens, cursor)) return null;
  if (value.slice(markerEnd, line.end).trim() === "") {
    const editStart = parsed ? markerStart : line.start;
    const parent = parsed ? parentMarker(value, line.start, parsed.marker, tokens, quote) : null;
    const replacement = parent ? nextMarkerText(parent) : "";
    const cursorAfter = editStart + replacement.length;
    const end = Math.max(cursor, markerEnd);
    const renumbered =
      parent?.kind === "ordered"
        ? renumberFollowingItems(value, line.end, parent, tokens, quote)
        : null;
    return includeRenumberedItems(
      value,
      line.end,
      { start: editStart, end, replacement, cursorAfter },
      renumbered,
    );
  }
  const insertion = `\n${quote}${parsed ? nextMarkerText(parsed.marker) : ""}`;
  const cursorAfter = cursor + insertion.length;
  const marker = parsed?.marker;
  const renumbered =
    marker?.kind === "ordered"
      ? renumberFollowingItems(value, line.end, marker, tokens, quote)
      : null;
  return includeRenumberedItems(
    value,
    line.end,
    { start: cursor, end: cursor, replacement: insertion, cursorAfter },
    renumbered,
  );
}

function formatListPaste(
  text: string,
  lines: readonly string[],
  target: ParsedListMarker,
  quote: string,
): { replacement: string; itemCount: number } | null {
  const { marker } = target;
  const first = parseListMarker(lines[0]!);
  const sameKind = (candidate: ListMarker) =>
    candidate.kind === marker.kind &&
    (candidate.kind !== "ordered" || (marker.kind === "ordered" && candidate.task === marker.task));
  const pastedList = first !== null && sameKind(first.marker);
  if (!pastedList && collectMarkdownSourceRanges(text).lines.length > 0) {
    return null;
  }

  let itemCount = 1;
  let previous = marker;
  let pastedContentColumn = first?.contentColumn;
  let targetContentColumn = target.contentColumn;
  const lastContentLine = lines.findLastIndex((part) => part.trim() !== "");
  let replacement = pastedList ? lines[0]!.slice(first.markerEnd) : lines[0]!;
  for (const [index, part] of lines.entries()) {
    if (index === 0) continue;
    const item = pastedList ? parseListMarker(part) : null;
    const trailingBlank = index > lastContentLine;
    if (pastedList && !trailingBlank && (!item || item.marker.indent !== first.marker.indent)) {
      const width = indentWidth(part);
      if (pastedContentColumn !== undefined && width >= pastedContentColumn && part.trim()) {
        const shift = targetContentColumn - pastedContentColumn;
        replacement += `\n${quote}${" ".repeat(width + shift)}${part.trimStart()}`;
        continue;
      }
      const content = part.startsWith(first.marker.indent)
        ? part.slice(first.marker.indent.length)
        : part;
      replacement += `\n${quote}${marker.indent}${content}`;
      continue;
    }
    if (item && !sameKind(item.marker)) return null;
    const next = nextMarkerText(previous);
    const checked = item && /\[[xX]\]/.exec(part.slice(0, item.markerEnd))?.[0];
    const prefix = checked ? next.replace("[ ]", checked) : next;
    replacement += `\n${quote}${prefix}${part.slice(item?.markerEnd ?? 0)}`;
    const nextItem = parseListMarker(next)!;
    previous = nextItem.marker;
    pastedContentColumn = item?.contentColumn;
    targetContentColumn = nextItem.contentColumn;
    itemCount++;
  }
  if (itemCount < 2) return null;
  return { replacement, itemCount };
}

/** Paste several lines at an item's content start, where this editor stores the markers as text. */
export function listPasteAtContentStart(
  value: string,
  from: number,
  to: number,
  text: string,
): ComposerListEdit | null {
  const lines = text.split("\n");
  if (lines.length < 2) return null;
  const line = currentLine(value, from);
  const quote = quotePrefix(line.text) ?? "";
  const parsed = parseListMarker(line.text.slice(quote.length));
  if (!parsed || from !== line.start + quote.length + parsed.markerEnd || to > line.end) {
    return null;
  }
  const { marker } = parsed;
  if (marker.space === "") return null;

  const paste = formatListPaste(text, lines, parsed, quote);
  if (!paste) return null;
  const { replacement, itemCount } = paste;
  const cursorAfter = from + replacement.length;
  const renumbered =
    marker.kind === "ordered"
      ? renumberFollowingItems(
          value,
          line.end,
          marker,
          inlineTokenRanges(value),
          quote,
          Number.parseInt(marker.numberText, 10) + itemCount,
        )
      : null;
  return includeRenumberedItems(
    value,
    line.end,
    { start: from, end: to, replacement, cursorAfter },
    renumbered,
  );
}

/** Backspace at the content start lifts a nested item and adopts its later siblings. */
export function listLiftAtContentStart(value: string, cursor: number): ComposerListEdit | null {
  const line = currentLine(value, cursor);
  const quote = quotePrefix(line.text) ?? "";
  const parsed = parseListMarker(line.text.slice(quote.length));
  const start = line.start + quote.length;
  if (!parsed?.marker.indent || cursor !== start + parsed.markerEnd) return null;

  const tokens = inlineTokenRanges(value);
  const parent = parentMarker(value, line.start, parsed.marker, tokens, quote);
  if (!parent) return null;
  const next = nextMarkerText(parent);
  const checked = /\[[xX]\]/.exec(value.slice(start, cursor))?.[0];
  const prefix = checked ? next.replace("[ ]", checked) : next;
  const contentStart = parseListMarker(prefix)!.contentColumn;
  const nestedWidth = indentWidth(parsed.marker.indent);
  const nestedLines: string[] = [];
  let end = line.end;
  let shallowest = Number.POSITIVE_INFINITY;
  while (end < value.length) {
    const lineStart = end + 1;
    const newline = value.indexOf("\n", lineStart);
    const lineEnd = newline < 0 ? value.length : newline;
    const following = value.slice(lineStart, lineEnd);
    const content = following.slice(quote.length);
    const width = indentWidth(content);
    if ((quotePrefix(following) ?? "") !== quote || !content.trim() || width < nestedWidth) break;
    nestedLines.push(content);
    shallowest = Math.min(shallowest, width);
    end = lineEnd;
  }
  const shift = Math.max(0, contentStart - shallowest);
  const nested = nestedLines.map((content) => `\n${quote}${" ".repeat(shift)}${content}`).join("");
  const following =
    parent.kind === "ordered" ? renumberFollowingItems(value, end, parent, tokens, quote) : null;
  return {
    start,
    end: following?.end ?? end,
    replacement: prefix + value.slice(cursor, line.end) + nested + (following?.text ?? ""),
    cursorAfter: start + prefix.length,
  };
}

function isValidRange(value: string, start: number, end: number): boolean {
  return (
    Number.isInteger(start) &&
    Number.isInteger(end) &&
    0 <= start &&
    start <= end &&
    end <= value.length
  );
}

function lineStartAt(value: string, index: number): number {
  let start = 0;
  for (let line = 0; line < index; line += 1) start = value.indexOf("\n", start) + 1;
  return start;
}

function scanSelectedListLines(
  value: string,
  start: number,
  end: number,
  tokens: ReturnType<typeof inlineTokenRanges>,
) {
  const roots: Array<{ index: number; width: number }> = [];
  const children: Array<{ index: number; width: number; parent: number; root: number }> = [];
  const open: Array<{ index: number; width: number; root: number }> = [];
  let flatBullets = true;
  let endLine = 0;
  let endFromLineEnd = 0;
  let endAtLineStart = false;
  for (let lineStart = 0, index = 0; lineStart <= value.length; index += 1) {
    const nextBreak = value.indexOf("\n", lineStart);
    const lineEnd = nextBreak === -1 ? value.length : nextBreak;
    if (lineStart <= end && end <= lineEnd) {
      endLine = index;
      endFromLineEnd = lineEnd - end;
      endAtLineStart = end === lineStart;
    }
    // A selection ending at the start of a line does not select that line.
    if (lineEnd >= start && lineStart < end) {
      const parsed = parseListMarker(value.slice(lineStart, lineEnd));
      if (parsed && (parsed.marker.indent || parsed.marker.kind === "ordered")) flatBullets = false;
      if (!parsed || isInsideInlineToken(tokens, lineStart)) {
        open.length = 0;
      } else {
        const width = indentWidth(parsed.marker.indent);
        while (open.length > 0 && open[open.length - 1]!.width >= width) open.pop();
        const parent = open[open.length - 1];
        if (parent) children.push({ index, width, parent: parent.index, root: parent.root });
        else roots.push({ index, width });
        open.push({ index, width, root: parent?.root ?? index });
      }
    }
    if (nextBreak === -1 || lineStart > end) break;
    lineStart = nextBreak + 1;
  }
  return { roots, children, flatBullets, endLine, endFromLineEnd, endAtLineStart };
}

function minimalListEdit(value: string, next: string, cursorAfter: number): ComposerListEdit {
  const shorterLength = Math.min(value.length, next.length);
  let prefix = 0;
  while (prefix < shorterLength && value[prefix] === next[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < shorterLength - prefix &&
    value[value.length - 1 - suffix] === next[next.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  return {
    start: prefix,
    end: value.length - suffix,
    replacement: next.slice(prefix, next.length - suffix),
    cursorAfter,
  };
}

// Applies a one-line edit to every list line the selection touches, as a single edit. A line
// whose parent is also selected moves by its parent's shift, keeping nesting inside the
// selection. The other lines are edited shallowest first: a deeper one can only sit above a
// shallower one, so each still finds its original siblings and parent above it.
function editSelectedLines(
  value: string,
  start: number,
  end: number,
  editLine: (value: string, cursor: number) => ComposerListEdit | null,
): ComposerListEdit | null {
  const tokens = inlineTokenRanges(value);
  const { roots, children, flatBullets, endLine, endFromLineEnd, endAtLineStart } =
    scanSelectedListLines(value, start, end, tokens);
  let next = value;
  const shifts = new Map<number, number>();
  // Children follow their parent's content column, which moves further than its indent when
  // renumbering widens or narrows the marker (9. -> 10.).
  const contentColumnAt = (text: string, lineStart: number) =>
    parseListMarker(currentLine(text, lineStart).text)?.contentColumn ?? 0;
  // Shifts are measured from the original text, where children's widths were recorded, because
  // an earlier edit can already have moved a line by renumbering its siblings.
  const shiftAt = (index: number) =>
    contentColumnAt(next, lineStartAt(next, index)) -
    contentColumnAt(value, lineStartAt(value, index));
  const editAt = (index: number) => {
    const lineStart = lineStartAt(next, index);
    const edit = editLine(next, lineStart);
    if (!edit) return;
    next = next.slice(0, edit.start) + edit.replacement + next.slice(edit.end);
    shifts.set(index, shiftAt(index));
  };
  const moveChild = (child: (typeof children)[number]) => {
    const shift = shifts.get(child.parent);
    if (shift === undefined) {
      editAt(child.index);
      return;
    }
    if (shift === 0) {
      shifts.set(child.index, 0);
      return;
    }
    const lineStart = lineStartAt(next, child.index);
    const indentEnd = lineStart + (next.slice(lineStart).match(/^[ \t]*/)?.[0].length ?? 0);
    next =
      next.slice(0, lineStart) +
      " ".repeat(Math.max(0, child.width + shift)) +
      next.slice(indentEnd);
    // Tab padding after the marker can widen or narrow as the line moves, so descendants
    // follow this line's own content column rather than its parent's shift.
    shifts.set(child.index, shiftAt(child.index));
  };
  // Children follow a root moved deeper at once, so a later sibling does not take one for
  // its previous sibling; after a root moves shallower they wait, so none looks like a parent.
  const movedDeeper = (root: number) => (shifts.get(root) ?? 0) > 0;
  // Each later top-level bullet finds the one above it already moved and takes its indent;
  // after a non-list line it finds no sibling and takes two spaces. Only the first needs a scan.
  const first = roots[0];
  if (editLine === indentListLine && tokens.length === 0 && flatBullets && first) {
    editAt(first.index);
    const lines = next.split("\n");
    let indent = lines[first.index]!.match(/^[ \t]*/)![0];
    for (let root = 1; root < roots.length; root += 1) {
      const { index } = roots[root]!;
      if (index !== roots[root - 1]!.index + 1) indent = "  ";
      lines[index] = indent + lines[index];
    }
    next = lines.join("\n");
  } else {
    roots.sort((left, right) => left.width - right.width || left.index - right.index);
    for (const root of roots) {
      editAt(root.index);
      if (!movedDeeper(root.index)) continue;
      for (const child of children) if (child.root === root.index) moveChild(child);
    }
    for (const child of children) if (!movedDeeper(child.root)) moveChild(child);
  }
  if (next === value) return null;
  const endLineStart = lineStartAt(next, endLine);
  const endLineBreak = next.indexOf("\n", endLineStart);
  const endLineEnd = endLineBreak === -1 ? next.length : endLineBreak;
  const cursorAfter = endAtLineStart
    ? endLineStart
    : Math.max(endLineStart, endLineEnd - endFromLineEnd);
  return minimalListEdit(value, next, cursorAfter);
}

export function listIndentForTab(
  value: string,
  start: number,
  end: number,
): ComposerListEdit | null {
  if (!isValidRange(value, start, end)) return null;
  if (start !== end) return editSelectedLines(value, start, end, indentListLine);
  return indentListLine(value, start);
}

export function listOutdentForTab(
  value: string,
  start: number,
  end: number,
): ComposerListEdit | null {
  if (!isValidRange(value, start, end)) return null;
  if (start !== end) return editSelectedLines(value, start, end, outdentListLine);
  return outdentListLine(value, start);
}

function listIndentEdit(
  lineStart: number,
  cursor: number,
  oldIndent: string,
  indent: string,
  number: ReturnType<typeof nestedNumber>,
): ComposerListEdit {
  const end = lineStart + oldIndent.length + number.replacedLength;
  const replacement = indent + number.text;
  const cursorAfter =
    cursor < end ? lineStart + indent.length : cursor - end + lineStart + replacement.length;
  return { start: lineStart, end, replacement, cursorAfter };
}

function indentListLine(value: string, start: number): ComposerListEdit | null {
  const line = currentLine(value, start);
  const parsed = parseListMarker(line.text);
  if (!parsed) return null;
  const tokens = inlineTokenRanges(value);
  if (isInsideInlineToken(tokens, start)) return null;
  const { marker } = parsed;
  const width = indentWidth(marker.indent);
  let previousChild: ListMarker | undefined;
  for (const above of listMarkersAbove(value, line.start, tokens, "")) {
    const aboveWidth = indentWidth(above.marker.indent);
    if (aboveWidth < width) break;
    if (aboveWidth > width) {
      if (!previousChild || aboveWidth < indentWidth(previousChild.indent)) {
        previousChild = above.marker;
      }
      continue;
    }
    const indent =
      previousChild?.indent ?? above.marker.indent + " ".repeat(above.contentColumn - aboveWidth);
    const number = nestedNumber(marker, previousChild);
    const edit = listIndentEdit(line.start, start, marker.indent, indent, number);
    const renumbered =
      marker.kind === "ordered"
        ? renumberFollowingItems(
            value,
            line.end,
            marker,
            tokens,
            "",
            Number.parseInt(marker.numberText, 10),
          )
        : null;
    return includeRenumberedItems(value, line.end, edit, renumbered);
  }
  return { start: line.start, end: line.start, replacement: "  ", cursorAfter: start + 2 };
}

function outdentListLine(value: string, start: number): ComposerListEdit | null {
  const line = currentLine(value, start);
  const parsed = parseListMarker(line.text);
  if (!parsed?.marker.indent) return null;
  const tokens = inlineTokenRanges(value);
  if (isInsideInlineToken(tokens, start)) return null;
  const { marker } = parsed;
  const parent = parentMarker(value, line.start, marker, tokens, "");
  // With no parent above, undo one step of Tab's two-space fallback.
  const indent = parent?.indent ?? marker.indent.replace(/^(?:\t| {1,2})/, "");
  const continues =
    parent?.kind === "ordered" &&
    marker.kind === "ordered" &&
    parent.delimiter === marker.delimiter;
  const number = continues ? nestedNumber(marker, parent) : { replacedLength: 0, text: "" };
  const edit = listIndentEdit(line.start, start, marker.indent, indent, number);
  const renumbered = continues ? renumberFollowingItems(value, line.end, parent, tokens, "") : null;
  // The lifted item's later siblings now nest under it and restart at 1.
  const leftBehind = continues
    ? renumberFollowingItems(value, line.end, marker, tokens, "", 1)
    : null;
  const following =
    leftBehind && renumbered
      ? {
          end: renumbered.end,
          text: leftBehind.text + renumbered.text.slice(leftBehind.end - line.end),
        }
      : (leftBehind ?? renumbered);
  return includeRenumberedItems(value, line.end, edit, following);
}
