import {
  includeRenumberedItems,
  indentWidth,
  inlineTokenRanges,
  listContinuationForEnter as continueList,
  listIndentForTab as indentList,
  listOutdentForTab as outdentList,
  nextMarkerText,
  parentMarker,
  parseListMarker,
  readListLine,
  renumberFollowingItems,
  type ComposerListEdit,
} from "@t3tools/client-runtime/composer-editor/list-continuation";
import { collectMarkdownSourceRanges } from "@t3tools/shared/lastcodeMarkdownSourceRanges";

export type { ComposerListEdit };

/** Keep every typed quote marker and its spacing, including nested prefixes. */
function quotePrefix(line: string): string {
  return /^ {0,3}(?:>[ \t]*)+/.exec(line)?.[0] ?? "";
}

/** Shift+Enter continues or exits a list or quote in the source editor. */
export function listContinuationForEnter(value: string, cursor: number): ComposerListEdit | null {
  return continueList(value, cursor, quotePrefix);
}

// An indented quote starts a different block even when it reaches a list's content column.
function unquotedContentOffset(line: string): number | null {
  return quotePrefix(line) === "" ? 0 : null;
}

export function listIndentForTab(
  value: string,
  start: number,
  end: number,
): ComposerListEdit | null {
  return indentList(value, start, end, unquotedContentOffset);
}

export function listOutdentForTab(
  value: string,
  start: number,
  end: number,
): ComposerListEdit | null {
  return outdentList(value, start, end, unquotedContentOffset);
}

function formatListPaste(
  text: string,
  lines: readonly string[],
  target: NonNullable<ReturnType<typeof parseListMarker>>,
  quote: string,
): { replacement: string; itemCount: number } | null {
  const { marker } = target;
  const first = parseListMarker(lines[0]!);
  const sameKind = (candidate: typeof marker) =>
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
function listPasteAtContentStart(
  value: string,
  from: number,
  to: number,
  text: string,
): ComposerListEdit | null {
  const lines = text.split("\n");
  if (lines.length < 2) return null;
  const {
    line,
    prefix: quote,
    markerStart,
    parsed,
    contentOffset,
  } = readListLine(value, from, quotePrefix);
  if (!parsed || from !== markerStart + parsed.markerEnd || to > line.end) {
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
          Number.parseInt(marker.numberText, 10) + itemCount,
          contentOffset,
        )
      : null;
  return includeRenumberedItems(
    value,
    line.end,
    { start: from, end: to, replacement, cursorAfter },
    renumbered,
  );
}

/** Place a pasted block on its own lines so a list or quote marker cannot break its fences. */
function closedFencePasteInListOrQuote(
  value: string,
  from: number,
  to: number,
  text: string,
): ComposerListEdit | null {
  if (!/^(?:`{3,}|~{3,})/.test(text)) return null;
  const block = text.replace(/\r?\n$/, "");
  const { fences } = collectMarkdownSourceRanges(block);
  const fence = fences[0];
  if (!fence || fence.from !== 0 || fence.to !== block.length || fence.contentTo === fence.to) {
    return null;
  }

  const { line, prefix, markerStart, parsed } = readListLine(value, from, quotePrefix);
  if ((!prefix && !parsed) || to > line.end) return null;
  const contentStart = markerStart + (parsed?.markerEnd ?? 0);
  if (from < contentStart) return null;
  const container = collectMarkdownSourceRanges(value).lines.some(
    ({ lineFrom, line: kind }) =>
      lineFrom === line.start &&
      (kind.kind === "quote" ||
        kind.kind === "ordered" ||
        kind.kind === "bullet" ||
        kind.kind === "task"),
  );
  if (!container) return null;

  // A fence above the item keeps its marker and moves the caret to the remaining item text.
  if (from === contentStart && to < line.end) {
    const beforeItem = value.slice(line.start, from);
    const replacement = `${block}\n${beforeItem}`;
    return {
      start: line.start,
      end: to,
      replacement,
      cursorAfter: line.start + replacement.length,
    };
  }
  const insertion = `\n${block}\n`;
  const tail = value.slice(to, line.end);
  // An ordered item whose number is greater than one cannot interrupt the prose below the fence.
  const nextLine = line.end < value.length ? readListLine(value, line.end + 1, quotePrefix) : null;
  const nextMarker = nextLine?.parsed?.marker;
  const isolateTail =
    tail.trim() !== "" &&
    nextLine?.prefix === prefix &&
    nextMarker?.kind === "ordered" &&
    Number(nextMarker.numberText) !== 1;
  return {
    start: from,
    end: isolateTail ? line.end : to,
    replacement: isolateTail ? `${insertion}${tail}\n` : insertion,
    cursorAfter: from + insertion.length,
  };
}

export function planComposerListOrQuotePaste(
  value: string,
  from: number,
  to: number,
  text: string,
  allowFences: boolean,
): ComposerListEdit | null {
  return (
    (allowFences ? closedFencePasteInListOrQuote(value, from, to, text) : null) ??
    listPasteAtContentStart(value, from, to, text)
  );
}

/** Backspace at the content start lifts a nested item and adopts its later siblings. */
export function listLiftAtContentStart(value: string, cursor: number): ComposerListEdit | null {
  const {
    line,
    prefix: quote,
    markerStart: start,
    parsed,
    contentOffset,
  } = readListLine(value, cursor, quotePrefix);
  if (!parsed?.marker.indent || cursor !== start + parsed.markerEnd) return null;

  const tokens = inlineTokenRanges(value);
  const parent = parentMarker(value, line.start, parsed.marker, tokens, contentOffset);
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
    if (quotePrefix(following) !== quote || !content.trim() || width < nestedWidth) break;
    nestedLines.push(content);
    shallowest = Math.min(shallowest, width);
    end = lineEnd;
  }
  const shift = Math.max(0, contentStart - shallowest);
  const nested = nestedLines.map((content) => `\n${quote}${" ".repeat(shift)}${content}`).join("");
  const following =
    parent.kind === "ordered"
      ? renumberFollowingItems(value, end, parent, tokens, undefined, contentOffset)
      : null;
  return {
    start,
    end: following?.end ?? end,
    replacement: prefix + value.slice(cursor, line.end) + nested + (following?.text ?? ""),
    cursorAfter: start + prefix.length,
  };
}
