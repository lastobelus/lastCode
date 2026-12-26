import { filePreviewDelimiter } from "@t3tools/shared/delimitedPreview";
import * as Schema from "effect/Schema";
import { useState } from "react";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import {
  isMarkdownPreviewFile,
  RENDER_MARKDOWN_IN_DIALOG_STORAGE_KEY,
  RENDER_MARKDOWN_STORAGE_KEY,
} from "../filePreviewMode";
import { FULL_TEXT_MAX_BYTES } from "../largeTextProtocol";
import type { FilePreviewFile } from "./useFilePreviewFile";

export type RenderedPreviewMode = "markdown" | "mermaid" | "html" | "table";

function renderedModeFor({
  isMermaid,
  isMarkdown,
  hasTable,
  isHtml,
}: {
  isMermaid: boolean;
  isMarkdown: boolean;
  hasTable: boolean;
  isHtml: boolean;
}): RenderedPreviewMode | null {
  if (isMermaid) return "mermaid";
  if (isMarkdown) return "markdown";
  if (hasTable) return "table";
  return isHtml ? "html" : null;
}

export function useRenderedPreview(
  preview: FilePreviewFile,
  attachmentOpen: boolean,
  revealLine: number | null,
  revealRequestId: number,
  dialog: boolean,
) {
  const { previewPath, relativePath, file, kind } = preview;
  // Reading Markdown rendered is a preference shared across files and threads.
  const [renderMarkdownPreferred, setRenderMarkdownPreferred] = useLocalStorage(
    dialog ? RENDER_MARKDOWN_IN_DIALOG_STORAGE_KEY : RENDER_MARKDOWN_STORAGE_KEY,
    dialog,
    Schema.Boolean,
  );
  const [renderBrowserFilePreferred, setRenderBrowserFilePreferred] = useLocalStorage(
    "t3code.renderBrowserFile",
    true,
    Schema.Boolean,
  );
  const [renderTablePreferred, setRenderTablePreferred] = useLocalStorage(
    "t3code.renderTable",
    true,
    Schema.Boolean,
  );
  // Reveal ids restart per file, so dismissal must also remember the path.
  const [handledReveal, setHandledReveal] = useState<{ path: string; requestId: number } | null>(
    null,
  );
  const [renderMermaidPreferred, setRenderMermaidPreferred] = useLocalStorage(
    "t3code.renderMermaid",
    true,
    Schema.Boolean,
  );
  const isMarkdown = Boolean(previewPath && isMarkdownPreviewFile(previewPath));
  const isMermaid = previewPath !== null && /\.(mmd|mermaid)$/i.test(previewPath);
  const tableDelimiter =
    previewPath && !attachmentOpen ? filePreviewDelimiter({ name: previewPath }) : null;
  const hasTable = tableDelimiter !== null;
  const matchesDismissal =
    handledReveal?.path === relativePath && handledReveal.requestId === revealRequestId;
  const revealHandled = revealLine === null || matchesDismissal;
  const markdownRenderable = isMarkdown && (file.data?.byteLength ?? 0) <= FULL_TEXT_MAX_BYTES;
  const renderMarkdown = markdownRenderable && renderMarkdownPreferred && revealHandled;
  const renderMermaid = isMermaid && renderMermaidPreferred && revealHandled;
  const renderBrowserFile =
    kind.isPdf || (kind.isHtml && renderBrowserFilePreferred && revealHandled);
  const renderTable = hasTable && renderTablePreferred && revealHandled;

  const mode = renderedModeFor({ isMermaid, isMarkdown, hasTable, isHtml: kind.isHtml });
  const renderedByMode = {
    mermaid: renderMermaid,
    markdown: renderMarkdown,
    table: renderTable,
    html: renderBrowserFile,
  };
  const setPreferenceByMode = {
    mermaid: setRenderMermaidPreferred,
    markdown: setRenderMarkdownPreferred,
    table: setRenderTablePreferred,
    html: setRenderBrowserFilePreferred,
  };
  const rendersDocumentPreview =
    !kind.isMedia &&
    !renderBrowserFile &&
    (kind.isDocument || file.readError?.failure === "binary_file");
  const canToggleRendered =
    previewPath !== null &&
    !attachmentOpen &&
    (kind.isHtml || !rendersDocumentPreview) &&
    (!isMarkdown || markdownRenderable);
  const toggle =
    canToggleRendered && mode !== null
      ? {
          mode,
          pressed: renderedByMode[mode],
          onPress: () => {
            const pressed = !renderedByMode[mode];
            setPreferenceByMode[mode](pressed);
            setHandledReveal(
              pressed && relativePath !== null
                ? { path: relativePath, requestId: revealRequestId }
                : null,
            );
          },
        }
      : null;
  return {
    renderMarkdown,
    renderMermaid,
    renderBrowserFile,
    renderTable,
    tableDelimiter,
    toggle,
    preferMarkdown: () => setRenderMarkdownPreferred(true),
  };
}

export type RenderedPreview = ReturnType<typeof useRenderedPreview>;

export function filePreviewDisplay(
  { previewPath, file, kind, canWriteFiles, isHostFile }: FilePreviewFile,
  rendered: RenderedPreview,
  attachmentOpen: boolean,
) {
  const hasPreviewPath = previewPath !== null;
  const rendersAsset = kind.isMedia || kind.isDocument || rendered.renderBrowserFile;
  const rendersText = hasPreviewPath && !rendersAsset && !rendered.renderMermaid;
  const rendersSource = rendersText && !rendered.renderMarkdown && !rendered.renderTable;
  const canEditPath = !isHostFile && canWriteFiles;
  const canEditData = !file.data?.truncated && !file.data?.readOnly;
  const mayOpenEditor = rendersSource && canEditPath && file.error === null && canEditData;
  const showsRawText = rendersSource && file.data !== null;
  const showsLargeText = rendersText && !attachmentOpen && file.data?.truncated === true;
  const hasCopyableData = file.data && !file.data.truncated && file.data.contents.length > 0;
  const canCopy = hasPreviewPath && !kind.isMedia && !kind.isDocument && !kind.isPdf;
  const copyableContents = canCopy && hasCopyableData ? file.data.contents : null;
  return { mayOpenEditor, showsRawText, showsLargeText, copyableContents };
}
