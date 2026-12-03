const HTML_TAG = /<!--[\s\S]*?-->|<\/?[a-z](?:[^>"']|"[^"]*"|'[^']*')*>/gi;

function codeDelimiters(source: string, tags: RegExpExecArray[]): RegExpExecArray[] {
  let tagIndex = 0;
  return [...source.matchAll(/`+|~{3,}/g)].filter((delimiter) => {
    while (tags[tagIndex] && tags[tagIndex]!.index + tags[tagIndex]![0].length <= delimiter.index)
      tagIndex += 1;
    const tag = tags[tagIndex];
    return !tag || delimiter.index < tag.index;
  });
}

function hasFenceIndent(source: string, offset: number): boolean {
  const start = source.lastIndexOf("\n", offset - 1) + 1;
  return /^ {0,3}$/.test(source.slice(start, offset));
}

function isClosingFence(source: string, opening: string, closing: RegExpExecArray): boolean {
  const run = closing[0];
  if (run[0] !== opening[0] || run.length < opening.length) return false;
  if (!hasFenceIndent(source, closing.index)) return false;
  const nextLine = source.indexOf("\n", closing.index);
  const end = nextLine === -1 ? source.length : nextLine;
  return /^\s*$/.test(source.slice(closing.index + run.length, end));
}

function closingDelimiterIndex(
  source: string,
  delimiters: RegExpExecArray[],
  openingIndex: number,
  fenced: boolean,
): number {
  const opening = delimiters[openingIndex]![0];
  for (let index = openingIndex + 1; index < delimiters.length; index += 1) {
    const closing = delimiters[index]!;
    if (fenced ? isClosingFence(source, opening, closing) : closing[0] === opening) return index;
  }
  return -1;
}

function codeRanges(source: string, delimiters: RegExpExecArray[]) {
  const ranges: Array<{ start: number; end: number }> = [];
  for (let index = 0; index < delimiters.length; index += 1) {
    const opening = delimiters[index]!;
    const fenced = opening[0].length >= 3 && hasFenceIndent(source, opening.index);
    if (!fenced && opening[0][0] === "~") continue;

    const closingIndex = closingDelimiterIndex(source, delimiters, index, fenced);
    if (closingIndex === -1 && fenced) {
      // An unclosed fence runs to the end of the content.
      ranges.push({ start: opening.index, end: source.length });
      break;
    }
    if (closingIndex === -1) continue;
    const closing = delimiters[closingIndex]!;
    ranges.push({ start: opening.index, end: closing.index + closing[0].length });
    index = closingIndex;
  }
  return ranges;
}

export function markdownHtmlTags(content: string): RegExpExecArray[] {
  // An HTML block such as <details> can also contain Markdown fences and code spans.
  const tags = [...content.matchAll(HTML_TAG)];
  const ranges = codeRanges(content, codeDelimiters(content, tags));
  return tags.filter(
    (tag) => !ranges.some((range) => tag.index >= range.start && tag.index < range.end),
  );
}
