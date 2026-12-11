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
  let fence: { marker: string; indent: number } | null = null;
  let section: string[] | null = null;
  let itemIndent: number | null = null;
  for (const line of lines) {
    if (line.trim() === "") continue;
    const indent = line.length - line.trimStart().length;
    if (fence !== null && indent < fence.indent) fence = null;
    const continuationIndent: number = itemIndent !== null && indent >= itemIndent ? itemIndent : 0;
    const containerIndent: number = fence?.indent ?? continuationIndent;
    const [, marker, info] = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line.slice(containerIndent)) ?? [];
    if (fence !== null) {
      if (
        marker !== undefined &&
        marker[0] === fence.marker[0] &&
        marker.length >= fence.marker.length &&
        info?.trim() === ""
      )
        fence = null;
      continue;
    }
    if (marker !== undefined && (marker[0] !== "`" || !info?.includes("`"))) {
      fence = { marker, indent: containerIndent };
      if (continuationIndent === 0) itemIndent = null;
      continue;
    }
    if (section !== null && continuationIndent > 0) {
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
