function stripEmphasis(text: string): string {
  return text
    .replace(/(\*{1,3})(?=\S)(.+?)(?<!\s)\1/gu, "$2")
    .replace(/(?<![\p{L}\p{N}_])(_{1,3})(?=\S)(.+?)(?<!\s)\1(?![\p{L}\p{N}_])/gu, "$2");
}

export function closingItemText(item: string): string {
  return stripEmphasis(item.replace(/\[([^\]]+)\]\((?:[^()]|\([^()]*\))*\)/gu, "$1"))
    .replaceAll(/\s+/gu, " ")
    .trim();
}

export function normalizeClosingItem(item: string): string {
  return closingItemText(item).toLowerCase();
}

export function closingItems(report: string): ReadonlyArray<string> {
  const lines = report.split(/\r?\n/u);
  let fence: string | null = null;
  let section: string[] | null = null;
  let inItem = false;
  for (const line of lines) {
    const marker = /^\s*(`{3,}|~{3,})/u.exec(line)?.[1];
    if (marker !== undefined) {
      if (fence === null) fence = marker;
      else if (marker[0] === fence[0] && marker.length >= fence.length) fence = null;
      inItem = false;
      continue;
    }
    if (fence !== null) continue;
    if (
      /^ {0,3}#{1,6}\s+\S|^\s*(?:\*\*.+\*\*|__.+__):?\s*$/u.test(line) ||
      /^\s*(?:\*\*[^*\n]+(?::\*\*|\*\*:)|__[^_\n]+(?::__|__:))(?:\s|$)/u.test(line)
    ) {
      section = [];
      inItem = false;
      continue;
    }
    if (section === null) continue;
    const item = /^ {0,3}(?:[-*+]|\d+[.)])\s+(.+?)\s*$/u.exec(line)?.[1];
    if (item !== undefined) {
      section.push(item);
      inItem = true;
    } else if (inItem && /^ {2,}\S/u.test(line)) {
      const last = section.length - 1;
      section[last] += ` ${line.trim()}`;
    } else {
      inItem = false;
    }
  }
  return section ?? [];
}
