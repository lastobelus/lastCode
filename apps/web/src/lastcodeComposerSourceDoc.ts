import type { Node as ProseMirrorNode } from "@tiptap/pm/model";

import { splitPromptIntoComposerSegments } from "@t3tools/client-runtime/composer-editor/mentions";
import {
  atomJsonForSegment,
  readAtomSource,
  skillChipReplacements as sharedSkillChipReplacements,
  type IsKnownModel,
  type SkillMeta,
} from "@t3tools/client-runtime/composer-editor/rich-text-doc";
import {
  collectComposerContextReferences,
  type ComposerContextReferenceOccurrence,
} from "@t3tools/shared/composerContextReferences";
import { composerMathRanges } from "@t3tools/shared/composerInlineTokens";
import { collectMarkdownSourceRanges } from "@t3tools/shared/lastcodeMarkdownSourceRanges";
import { markdownMathRanges } from "~/markdown/wordsHast";

const NO_MODELS: IsKnownModel = () => false;

function composerLiteralRanges(
  value: string,
  contextReferences: ReadonlyArray<ComposerContextReferenceOccurrence>,
) {
  return [
    ...collectMarkdownSourceRanges(value).fences.map(({ from, to }) => ({ start: from, end: to })),
    ...composerMathRanges(value, markdownMathRanges, undefined, contextReferences),
  ];
}

type SourceInlineJson = {
  type: string;
  text?: string;
  attrs?: Record<string, unknown>;
};
/** `styling` retains the upstream caller option; fence text stays literal in either preview mode. */
type SourceBuildOptions = {
  literalText?: boolean;
  literalLength?: number;
  styling?: boolean;
  isKnownModel?: IsKnownModel;
};

/** Source text stays literal; only recognized composer tokens become inline atoms. */
export function buildTiptapContent(
  value: string,
  skillLabelFor: (name: string) => SkillMeta | null,
  options?: SourceBuildOptions,
): Record<string, unknown>[] {
  const chips = { skill: skillLabelFor, model: options?.isKnownModel ?? NO_MODELS };
  const paragraphs: Array<{ type: "paragraph"; content: SourceInlineJson[] }> = [
    { type: "paragraph", content: [] },
  ];
  const appendText = (text: string) => {
    text.split("\n").forEach((piece, index) => {
      if (index > 0) paragraphs.push({ type: "paragraph", content: [] });
      if (!piece) return;
      const inline = paragraphs[paragraphs.length - 1]!.content;
      const previous = inline[inline.length - 1];
      if (previous?.type === "text") previous.text = (previous.text ?? "") + piece;
      else inline.push({ type: "text", text: piece });
    });
  };
  if (options?.literalText) {
    appendText(value);
    return paragraphs;
  }

  const contextReferences = collectComposerContextReferences(value);
  const literalRanges = composerLiteralRanges(value, contextReferences);
  const literalLength = Math.max(0, Math.min(options?.literalLength ?? 0, value.length));
  appendText(value.slice(0, literalLength));
  let offset = literalLength;
  const editableText = value.slice(literalLength);
  const editableReferences = literalLength === 0 ? contextReferences : undefined;
  for (const segment of splitPromptIntoComposerSegments(editableText, editableReferences)) {
    const source = segment.type === "text" ? segment.text : segment.source;
    const end = offset + source.length;
    if (
      segment.type === "text" ||
      literalRanges.some((range) => offset < range.end && end > range.start)
    ) {
      appendText(source);
    } else {
      const atom = atomJsonForSegment(segment, chips);
      if (atom) paragraphs[paragraphs.length - 1]!.content.push(atom);
      else appendText(source);
    }
    offset = end;
  }
  return paragraphs;
}

export function buildDocJson(
  value: string,
  skillLabelFor: (name: string) => SkillMeta | null,
  options?: SourceBuildOptions,
) {
  return { type: "doc", content: buildTiptapContent(value, skillLabelFor, options) };
}

export interface RichRun {
  kind: "text" | "token" | "break";
  /** Source characters count literally; an inline atom occupies one position. */
  flatStart: number;
  docLen: number;
  mdLen: number;
  pmPos: number;
  /** Paragraph boundaries span two ProseMirror positions and one source newline. */
  nextPmPos?: number;
  mdStart: number;
  nodeName?: string;
}

export interface RichDocMap {
  readonly value: string;
  readonly runs: ReadonlyArray<Readonly<RichRun>>;
  readonly docLength: number;
  readonly contextIds: ReadonlyArray<string>;
  readonly contextReferences: ReadonlyArray<ComposerContextReferenceOccurrence>;
}

/** Preserve citation node identities when provider skills load or change. */
export function skillChipReplacements(
  doc: ProseMirrorNode,
  skillLabelFor: (name: string) => SkillMeta | null,
  isKnownModel: IsKnownModel = NO_MODELS,
) {
  return sharedSkillChipReplacements(doc, skillLabelFor, isKnownModel, {
    serialize: serializeEditorDoc,
    literalRanges: composerLiteralRanges,
  });
}

const serializedDocs = new WeakMap<ProseMirrorNode, RichDocMap>();

export function serializeEditorDoc(doc: ProseMirrorNode): RichDocMap {
  let map = serializedDocs.get(doc);
  if (!map) {
    map = serializeDoc(doc);
    serializedDocs.set(doc, map);
  }
  return map;
}

/** Serialize plain paragraphs and atoms while retaining each editable empty line. */
function serializeDoc(doc: ProseMirrorNode): RichDocMap {
  const runs: RichRun[] = [];
  let value = "";
  let flat = 0;
  let previousEnd = 1;
  const append = (
    kind: RichRun["kind"],
    source: string,
    docLen: number,
    pmPos: number,
    extra: Pick<RichRun, "nextPmPos" | "nodeName"> = {},
  ) => {
    runs.push({
      kind,
      flatStart: flat,
      docLen,
      mdLen: source.length,
      pmPos,
      mdStart: value.length,
      ...extra,
    });
    value += source;
    flat += docLen;
  };
  doc.forEach((paragraph, blockPos, index) => {
    const contentStart = blockPos + 1;
    if (index > 0) append("break", "\n", 1, previousEnd, { nextPmPos: contentStart });
    if (paragraph.childCount === 0) append("text", "", 0, contentStart);
    paragraph.forEach((node, inlinePos) => {
      const source = node.isText ? (node.text ?? "") : readAtomSource(node);
      append(
        node.isText ? "text" : "token",
        source,
        node.nodeSize,
        contentStart + inlinePos,
        node.isText ? {} : { nodeName: node.type.name },
      );
    });
    previousEnd = contentStart + paragraph.content.size;
  });
  const contextReferences = collectComposerContextReferences(value);
  return {
    value,
    runs,
    docLength: flat,
    contextIds: Array.from(new Set(contextReferences.map((reference) => reference.contextId))),
    contextReferences,
  };
}

/** Expand atoms at their edges; source text and paragraph newlines map one-to-one. */
export function flatToMarkdown(map: RichDocMap, flatOffset: number): number {
  const bounded = Math.max(0, Math.min(flatOffset, map.docLength));
  for (const run of map.runs) {
    if (bounded <= run.flatStart + run.docLen) {
      const within = bounded - run.flatStart;
      return run.mdStart + (run.kind === "token" && within > 0 ? run.mdLen : within);
    }
  }
  return map.value.length;
}

/** Source offsets inside an atom clamp to its leading edge; its source end maps after it. */
export function expandedMarkdownToFlat(map: RichDocMap, offset: number): number {
  const bounded = Math.max(0, Math.min(offset, map.value.length));
  for (const run of map.runs) {
    if (bounded <= run.mdStart + run.mdLen) {
      const within = bounded - run.mdStart;
      if (run.kind === "token") {
        return run.flatStart + (within === run.mdLen ? run.docLen : 0);
      }
      return run.flatStart + within;
    }
  }
  return map.docLength;
}

export function flatToPm(map: RichDocMap, flatOffset: number): number {
  const bounded = Math.max(0, Math.min(flatOffset, map.docLength));
  for (const run of map.runs) {
    if (bounded <= run.flatStart + run.docLen) {
      const within = bounded - run.flatStart;
      if (run.kind === "break") return within === 0 ? run.pmPos : run.nextPmPos!;
      return run.pmPos + within;
    }
  }
  const last = map.runs[map.runs.length - 1];
  return last ? last.pmPos + last.docLen : 1;
}

export function pmToFlat(map: RichDocMap, pmPos: number): number {
  for (const run of map.runs) {
    if (pmPos < run.pmPos) return run.flatStart;
    if (run.kind === "break") {
      if (pmPos <= run.nextPmPos!) return run.flatStart + (pmPos > run.pmPos ? 1 : 0);
    } else if (pmPos <= run.pmPos + run.docLen) {
      return run.flatStart + (pmPos - run.pmPos);
    }
  }
  return map.docLength;
}

/** Copy and cut preserve the exact source, including delimiter text and whole atom sources. */
export function serializeSelection(doc: ProseMirrorNode, from: number, to: number): string {
  const map = serializeEditorDoc(doc);
  return map.value.slice(
    flatToMarkdown(map, pmToFlat(map, from)),
    flatToMarkdown(map, pmToFlat(map, to)),
  );
}
