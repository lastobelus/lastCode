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
  let itemIndent: number | null = null;
  for (const line of lines) {
    const [, marker, info] = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line) ?? [];
    if (fence !== null) {
      if (
        marker !== undefined &&
        marker[0] === fence[0] &&
        marker.length >= fence.length &&
        info?.trim() === ""
      )
        fence = null;
      continue;
    }
    if (marker !== undefined && (marker[0] !== "`" || !info?.includes("`"))) {
      fence = marker;
      itemIndent = null;
      continue;
    }
    if (
      section !== null &&
      itemIndent !== null &&
      /^ +\S/u.test(line) &&
      line.length - line.trimStart().length >= itemIndent
    ) {
      section[section.length - 1] += ` ${line.trim()}`;
      continue;
    }
    if (
      /^ {0,3}#{1,6}\s+\S|^ {0,3}(?:\*\*(?:(?!\*\*).)+\*\*|__(?:(?!__).)+__):?\s*$/u.test(line) ||
      /^ {0,3}(?:\*\*[^*\n]+(?::\*\*|\*\*:)|__[^_\n]+(?::__|__:))(?:\s|$)/u.test(line)
    ) {
      section = [];
      itemIndent = null;
      continue;
    }
    if (section === null) continue;
    const item = /^( {0,3}(?:[-*+]|\d+[.)])\s+)(.+?)\s*$/u.exec(line);
    if (item?.[1] !== undefined && item[2] !== undefined) section.push(item[2]);
    itemIndent = item?.[1]?.length ?? null;
  }
  return section ?? [];
}
