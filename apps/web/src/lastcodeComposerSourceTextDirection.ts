import type { EditorState } from "@tiptap/pm/state";

import {
  ComposerTextDirectionExtension,
  caretLineDirection,
  createComposerTextDirectionResolver,
} from "@t3tools/client-runtime/composer-editor/text-direction";
import { collectMarkdownSourceRanges } from "@t3tools/shared/lastcodeMarkdownSourceRanges";
import { textDirection } from "@t3tools/shared/textDirection";
import { MAX_COMPOSER_LIVE_PREVIEW_LENGTH } from "~/lastcodeComposerLivePreview";

/** Source paragraphs share their list or quote direction; code stays left to right. */
export const composerSourceTextDirections = createComposerTextDirectionResolver((doc) => {
  const sourceLines: string[] = [];
  doc.forEach((block) => sourceLines.push(block.textBetween(0, block.content.size, "", "\uFFFC")));
  const source = sourceLines.join("\n");
  const ranges =
    source.length <= MAX_COMPOSER_LIVE_PREVIEW_LENGTH
      ? collectMarkdownSourceRanges(source)
      : { inline: [], lines: [], fences: [] };
  let prose = source;
  for (const inline of ranges.inline) {
    if (inline.kind !== "inlineCode") continue;
    prose =
      prose.slice(0, inline.from) + " ".repeat(inline.to - inline.from) + prose.slice(inline.to);
  }
  const containers = ranges.lines
    .filter(({ line }) => ["quote", "bullet", "ordered", "task"].includes(line.kind))
    .map(({ blockFrom, blockTo, line }) => ({
      from: blockFrom,
      to: blockTo,
      quote: line.kind === "quote",
    }))
    .sort((left, right) => left.from - right.from || right.to - left.to);
  const groups: Array<{ from: number; to: number; quote: boolean }> = [];
  for (const container of containers) {
    const previous = groups.at(-1);
    if (
      previous &&
      (container.from <= previous.to ||
        (!container.quote && !previous.quote && !source.slice(previous.to, container.from).trim()))
    ) {
      previous.to = Math.max(previous.to, container.to);
    } else {
      groups.push({ ...container });
    }
  }
  const groupDirections = groups.map((group) => ({
    ...group,
    dir: textDirection(prose.slice(group.from, group.to)) ?? null,
  }));
  const codeLines = new Set(
    ranges.lines
      .filter(({ line }) =>
        ["fenceOpen", "fenceBody", "fenceClose", "indentedCode"].includes(line.kind),
      )
      .map(({ lineFrom }) => lineFrom),
  );
  let sourceOffset = 0;
  let groupIndex = 0;
  return (_block, index) => {
    const line = sourceLines[index]!;
    const code = codeLines.has(sourceOffset);
    while (groupDirections[groupIndex] && sourceOffset >= groupDirections[groupIndex]!.to) {
      groupIndex++;
    }
    const group = groupDirections[groupIndex];
    const containerDirection = group && sourceOffset >= group.from ? group.dir : null;
    const dir = code
      ? "code"
      : (containerDirection ??
        textDirection(prose.slice(sourceOffset, sourceOffset + line.length)));
    sourceOffset += line.length + 1;
    return dir ?? null;
  };
}, true);

export function caretSourceLineDirection(state: EditorState) {
  return caretLineDirection(state, composerSourceTextDirections);
}

export const ComposerSourceTextDirectionExtension = ComposerTextDirectionExtension.configure({
  resolveDirections: composerSourceTextDirections,
});
