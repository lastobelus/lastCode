const HTML_TAG = /<!--[\s\S]*?-->|<\/?[a-z](?:[^>"']|"[^"]*"|'[^']*')*>/gi;

const REST_OF_LINE_BLANK = /[^\S\r\n]*(?:\r|\n|$)/y;
const BACKTICK_FENCE_INFO = /[^`\r\n]*(?:\r|\n|$)/y;

function isLineStart(content: string, index: number): boolean {
  let pos = index;
  while (pos > 0 && content[pos - 1] === " " && index - pos < 3) pos -= 1;
  return pos === 0 || content[pos - 1] === "\n" || content[pos - 1] === "\r";
}

function isEscaped(content: string, index: number): boolean {
  let backslashes = 0;
  while (content[index - 1 - backslashes] === "\\") backslashes += 1;
  return backslashes % 2 === 1;
}

function isFenceOpening(content: string, opening: RegExpExecArray): boolean {
  if (opening[0].length < 3 || !isLineStart(content, opening.index)) return false;
  if (opening[0][0] === "~") return true;
  BACKTICK_FENCE_INFO.lastIndex = opening.index + opening[0].length;
  return BACKTICK_FENCE_INFO.test(content);
}

function isClosingFence(content: string, opener: string, closing: RegExpExecArray): boolean {
  const run = closing[0];
  if (run[0] !== opener[0] || run.length < opener.length) return false;
  REST_OF_LINE_BLANK.lastIndex = closing.index + run.length;
  return isLineStart(content, closing.index) && REST_OF_LINE_BLANK.test(content);
}

function closingDelimiterIndex(
  content: string,
  delimiters: RegExpExecArray[],
  openingIndex: number,
  opener: string,
  fenced: boolean,
): number {
  for (let index = openingIndex + 1; index < delimiters.length; index += 1) {
    const closing = delimiters[index]!;
    if (!fenced && isFenceOpening(content, closing)) break;
    if (fenced ? isClosingFence(content, opener, closing) : closing[0] === opener) return index;
  }
  return -1;
}

function codeRanges(content: string, tags: RegExpExecArray[]) {
  const ranges: Array<{ start: number; end: number }> = [];
  const delimiters = [...content.matchAll(/`+|~{3,}/g)];
  let tagIndex = 0;
  let lastCodeEnd = 0;
  for (let index = 0; index < delimiters.length; index += 1) {
    const opening = delimiters[index]!;
    while (
      tags[tagIndex] &&
      (tags[tagIndex]!.index + tags[tagIndex]![0].length <= opening.index ||
        tags[tagIndex]!.index < lastCodeEnd)
    ) {
      tagIndex += 1;
    }
    if (tags[tagIndex] && opening.index >= tags[tagIndex]!.index) continue;
    const fenced = isFenceOpening(content, opening);
    if (opening[0][0] === "~" && !fenced) continue;
    const escaped = !fenced && isEscaped(content, opening.index);
    const opener = escaped ? opening[0].slice(1) : opening[0];
    if (!opener) continue;
    const openerStart = opening.index + (escaped ? 1 : 0);
    const closingIndex = closingDelimiterIndex(content, delimiters, index, opener, fenced);
    if (closingIndex === -1 && fenced) {
      // An unclosed fence runs to the end of the content.
      ranges.push({ start: opening.index, end: content.length });
      break;
    }
    if (closingIndex === -1) continue;
    const closing = delimiters[closingIndex]!;
    lastCodeEnd = closing.index + closing[0].length;
    ranges.push({ start: openerStart, end: lastCodeEnd });
    index = closingIndex;
  }
  return ranges;
}

export function markdownHtmlTags(content: string): RegExpExecArray[] {
  // An HTML block such as <details> can also contain Markdown fences and code spans.
  const tags = [...content.matchAll(HTML_TAG)];
  const ranges = codeRanges(content, tags);
  // Tags and disjoint code ranges are in source order.
  let rangeIndex = 0;
  return tags.filter((tag) => {
    while (ranges[rangeIndex] && ranges[rangeIndex]!.end <= tag.index) rangeIndex += 1;
    return !(ranges[rangeIndex] && tag.index >= ranges[rangeIndex]!.start);
  });
}
