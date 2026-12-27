import type { Editor } from "@tiptap/core";

import { captureComposerAttachmentInsertion } from "@t3tools/client-runtime/composer-editor/attachment-insertion";
import { collectMarkdownSourceRanges } from "@t3tools/shared/lastcodeMarkdownSourceRanges";
import {
  expandedMarkdownToFlat,
  flatToMarkdown,
  flatToPm,
  pmToFlat,
  serializeEditorDoc,
} from "./lastcodeComposerSourceDoc";

export function captureComposerSourceAttachmentInsertion(
  editor: Editor,
  readDraftKey: () => string,
) {
  return captureComposerAttachmentInsertion(editor, readDraftKey, {
    mapDocument(doc) {
      const map = serializeEditorDoc(doc);
      return {
        value: map.value,
        pmToMarkdown: (pos) => flatToMarkdown(map, pmToFlat(map, pos)),
        markdownToPm: (offset) => flatToPm(map, expandedMarkdownToFlat(map, offset)),
      };
    },
    allowsReference(value, start, end) {
      return !collectMarkdownSourceRanges(value).fences.some(
        ({ contentFrom, contentTo }) => start >= contentFrom && end <= contentTo,
      );
    },
  });
}
